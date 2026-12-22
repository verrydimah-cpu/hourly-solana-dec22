// Hourly Solana trading bot — staged dip/momentum with a crash exit.
//
// Strategy (deterministic, no clock, no randomness, no network):
//   * Staged entry: buy ~35% of equity at the first tradable bar into a
//     beta-tilted basket, then add up to ~85% after 12 bars if the market
//     index is not in freefall (12h return above -1%). Revision: the
//     original 50% -> 97% after 6 bars committed nearly everything before
//     the window's regime was observable and left no reserve; a smaller
//     first tranche, a half-day wait, a stricter add condition, and a
//     permanent ~15% cash buffer cut dev-window losses materially while
//     keeping most of the upside participation. The add still doubles as
//     a dip-buy when the first hours sagged without breaking down.
//   * Basket weights favour the higher-beta, deeper-pool names
//     (FARTCOIN/WIF/POPCAT/RAY) over the low-beta legs (SOL/WETH) so a
//     rising window can outrun the equal-weight buy-and-hold baseline;
//     JITOSOL is skipped because it tracks SOL with a far shallower pool,
//     so its price impact is strictly worse for the same exposure.
//     Each add/re-entry tilts toward the symbols that lagged the index
//     over the last 12h (hourly crypto cross-sections mean-revert more
//     than they trend at this horizon), capped at 24% per symbol, safely
//     under the 25% weight cap.
//   * Crash exit: if the equal-weight market index draws down more than
//     6.5% from its peak since entry, or falls more than 4.5% in 12h,
//     sell down to a 25% stub. (A tighter 5.5%/3.8% trigger was tried
//     and rejected on the dev window: it whipsawed — 42 trades vs 24 —
//     and cost ~$348 more than it saved, so the looser trigger stands.)
//     Re-enter when momentum turns
//     (6h return above +1.5%, or a 3% recovery off the trough), or after
//     24h out at the latest, so a V-reversal is not missed entirely.
//     Sizing follows signal strength: a momentum-confirmed re-entry goes
//     straight to 95%, but a forced timeout re-entry — no turn actually
//     observed, just the clock — re-enters at only 60% and re-arms the
//     staged add, so full size is restored only if the following hours
//     confirm the market is no longer in freefall.
//   * Guardrails: an emergency exit if portfolio equity draws down 14%
//     from its peak; minimum $50 order size (well above the $1 minimum
//     notional, so fees/impact stay a small share); buys refuse to chase
//     a >4% gap up (max_slippage_bps), sells allow 20% so exits fill.
//
// The bot speaks agent-fun/bars-replay/v1 directly on stdin/stdout:
// hello, then one reply per batch echoing its seq. Orders decided on a
// bar fill at the next bar's open. Everything is a pure function of the
// bars received, so two runs produce byte-identical replies.

import { createInterface } from 'node:readline';

// ---- protocol types (agent-fun/bars-replay/v1) ----

interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
interface Bar { symbol: string; t: number; o: string; h: string; l: string; c: string; v: string | null; o_depth: string[]; c_depth: string[] }
interface Position { symbol: string; qty: string; cost_quote_units: string }
interface Account { cash_quote_units: string; positions: Position[]; equity_quote_units: string }
interface Hello {
  type: 'hello'; protocol: string; seed: string; symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string; first_close_ms: number;
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number; shorts: boolean; leverage: boolean };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number; warmup_bars?: number;
}
interface Batch { type: 'batch'; seq: number; t: number; bars: Bar[]; fills: unknown[]; account: Account }
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

// ---- strategy parameters ----

const BASE_WEIGHTS: Record<string, number> = {
  FARTCOIN: 0.20, POPCAT: 0.16, WIF: 0.18, RAY: 0.16, SOL: 0.18, WETH: 0.12, JITOSOL: 0.0,
};
const INIT_EXPOSURE = 0.35;      // first-bar buy, fraction of equity
const FULL_EXPOSURE = 0.85;      // after the staged add (keeps a cash buffer)
const OUT_EXPOSURE = 0.25;       // stub kept after a crash exit
const REENTER_EXPOSURE = 0.95;   // exposure on momentum-confirmed re-entry
const FORCED_REENTER_EXPOSURE = 0.60; // timeout re-entry: weaker signal, smaller size
const STAGE_AFTER_BARS = 12;     // bars before the staged add (half a day of regime evidence)
const STAGE_DEADLINE_BARS = 20;  // give up staging after this
const STAGE_MIN_R12 = -0.01;     // add only if 12h index return above this
const EXIT_DRAWDOWN = 0.065;     // index drawdown from peak since entry
const EXIT_R12 = -0.045;         // or 12h index return below this
const MIN_HOLD_BARS = 6;         // no crash exit before this (emergency aside)
const REENTER_R6 = 0.015;        // re-enter on 6h momentum above this
const REENTER_RECOVERY = 0.03;   // or recovery off the trough above this
const MAX_OUT_BARS = 24;         // re-enter anyway after this long out
const MIN_OUT_BARS = 3;          // stay out at least this long
const DIP_TILT = 1.2;            // lagging-symbol tilt strength (raised from 0.6: hourly
                                 // cross-sectional mean reversion was underweighted; the
                                 // 24% per-symbol cap still bounds concentration)
const MAX_SYMBOL_WEIGHT = 0.24;  // under the 25% harness cap
const MIN_ORDER_MICRO = 50_000_000n; // $50: impact/fees stay a small share
const EMERGENCY_DRAWDOWN = 0.14; // portfolio equity drawdown hard exit
const BUY_MAX_SLIPPAGE_BPS = 400;
const SELL_MAX_SLIPPAGE_BPS = 2000;

// ---- state ----

let hello: Hello | null = null;
let warmupBars = 0;
const scales = new Map<string, HelloSymbol>();
const closes = new Map<string, number[]>(); // per symbol, USDC price per bar seen
const indexLog: number[] = [];              // equal-weight market index, log level per batch
let cashMicro = 0n;
let equityMicro = 0n;
const heldQty = new Map<string, bigint>();
let peakEquityMicro = 0n;

let state: 'in' | 'out' = 'in';
let entryBar = 0;          // tradable-bar index of the current entry
let staged = false;        // staged add done (or given up)
let peakIndex = Number.NEGATIVE_INFINITY;
let troughIndex = Number.POSITIVE_INFINITY;
let outSinceBar = 0;
let orderCounter = 0;

function baseWeight(symbol: string): number {
  const w = BASE_WEIGHTS[symbol];
  if (w !== undefined) return w;
  return 1 / Math.max(1, scales.size); // unknown symbol: equal weight
}

function latestClose(symbol: string): number | null {
  const series = closes.get(symbol);
  return series && series.length > 0 ? series[series.length - 1]! : null;
}

function positionValueMicro(symbol: string): number {
  const qty = heldQty.get(symbol) ?? 0n;
  const price = latestClose(symbol);
  const meta = scales.get(symbol);
  if (qty === 0n || price === null || !meta) return 0;
  return (Number(qty) / 10 ** meta.qty_scale) * price * 1e6;
}

function indexReturn(barsBack: number): number {
  const n = indexLog.length;
  if (n === 0) return 0;
  const from = Math.max(0, n - 1 - barsBack);
  return indexLog[n - 1]! - indexLog[from]!;
}

// Dip-tilted target weights: lagging symbols get more, capped per symbol.
function tiltedWeights(): Map<string, number> {
  const r12 = indexReturn(12);
  const raw = new Map<string, number>();
  let total = 0;
  for (const symbol of scales.keys()) {
    const series = closes.get(symbol) ?? [];
    let rel = 0;
    if (series.length > 1) {
      const k = Math.min(12, series.length - 1);
      rel = Math.log(series[series.length - 1]! / series[series.length - 1 - k]!) - r12;
    }
    const tilt = Math.exp(Math.max(-0.5, Math.min(0.5, -DIP_TILT * rel * 10)));
    const w = baseWeight(symbol) * tilt;
    raw.set(symbol, w);
    total += w;
  }
  const weights = new Map<string, number>();
  for (const [symbol, w] of raw) {
    weights.set(symbol, total > 0 ? Math.min(MAX_SYMBOL_WEIGHT, w / total) : 0);
  }
  return weights;
}

function buyOrders(targetExposure: number): Order[] {
  const orders: Order[] = [];
  const weights = tiltedWeights();
  let cashLeft = cashMicro;
  const equity = Number(equityMicro);
  for (const symbol of scales.keys()) {
    const target = equity * targetExposure * (weights.get(symbol) ?? 0);
    const diff = target - positionValueMicro(symbol);
    if (diff <= Number(MIN_ORDER_MICRO) || cashLeft <= MIN_ORDER_MICRO) continue;
    let spend = BigInt(Math.floor(diff));
    const cap = (cashLeft * 995n) / 1000n;
    if (spend > cap) spend = cap;
    if (spend < MIN_ORDER_MICRO) continue;
    orders.push({
      side: 'buy', client_id: `o${++orderCounter}`, symbol,
      notional_quote_units: spend.toString(), max_slippage_bps: BUY_MAX_SLIPPAGE_BPS,
    });
    cashLeft -= spend;
  }
  return orders;
}

function sellOrders(targetExposure: number): Order[] {
  const orders: Order[] = [];
  const equity = Number(equityMicro);
  for (const symbol of scales.keys()) {
    const qty = heldQty.get(symbol) ?? 0n;
    const price = latestClose(symbol);
    const meta = scales.get(symbol);
    if (qty === 0n || price === null || !meta) continue;
    const value = positionValueMicro(symbol);
    const target = equity * targetExposure * baseWeight(symbol);
    const sellValue = value - target;
    if (sellValue <= Number(MIN_ORDER_MICRO)) continue;
    // qty units for sellValue micro-USDC at the latest close, capped at held.
    let sellQty = BigInt(Math.floor((sellValue / 1e6 / price) * 10 ** meta.qty_scale));
    if (sellQty > qty) sellQty = qty;
    if (sellQty <= 0n) continue;
    orders.push({
      side: 'sell', client_id: `o${++orderCounter}`, symbol,
      qty: sellQty.toString(), max_slippage_bps: SELL_MAX_SLIPPAGE_BPS,
    });
  }
  return orders;
}

function decide(bar: number): Order[] {
  const index = indexLog[indexLog.length - 1]!;
  const r6 = indexReturn(6);
  const r12 = indexReturn(12);

  if (bar === 0) {
    peakIndex = index;
    entryBar = 0;
    return buyOrders(INIT_EXPOSURE);
  }

  // Emergency guardrail: hard exit on a deep portfolio drawdown.
  const equityDrawdown = peakEquityMicro > 0n
    ? 1 - Number(equityMicro) / Number(peakEquityMicro)
    : 0;
  if (state === 'in' && equityDrawdown > EMERGENCY_DRAWDOWN) {
    state = 'out';
    outSinceBar = bar;
    troughIndex = index;
    return sellOrders(OUT_EXPOSURE);
  }

  if (state === 'in') {
    if (index > peakIndex) peakIndex = index;
    const indexDrawdown = peakIndex - index;
    const heldBars = bar - entryBar;

    if ((indexDrawdown > EXIT_DRAWDOWN || r12 < EXIT_R12) && heldBars >= MIN_HOLD_BARS) {
      state = 'out';
      outSinceBar = bar;
      troughIndex = index;
      return sellOrders(OUT_EXPOSURE);
    }
    if (!staged && heldBars >= STAGE_AFTER_BARS) {
      if (r12 > STAGE_MIN_R12) {
        staged = true;
        return buyOrders(FULL_EXPOSURE);
      }
      if (heldBars >= STAGE_DEADLINE_BARS) staged = true;
    }
    return [];
  }

  // state === 'out': watch for a turn back up.
  if (index < troughIndex) troughIndex = index;
  const recovery = index - troughIndex;
  const outBars = bar - outSinceBar;
  const momentumTurn = r6 > REENTER_R6 || recovery > REENTER_RECOVERY;
  if (outBars >= MIN_OUT_BARS && (momentumTurn || outBars >= MAX_OUT_BARS)) {
    state = 'in';
    entryBar = bar;
    peakIndex = index;
    if (momentumTurn) {
      staged = true; // confirmed turn: straight to full size
      return buyOrders(REENTER_EXPOSURE);
    }
    // Forced timeout re-entry: no turn observed, so size down and let
    // the staged-add rule (r12 above STAGE_MIN_R12 after STAGE_AFTER_BARS)
    // decide whether full exposure is earned back.
    staged = false;
    return buyOrders(FORCED_REENTER_EXPOSURE);
  }
  return [];
}

// ---- wire loop ----

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as { type?: string };
  if (msg.type === 'hello') {
    hello = msg as Hello;
    warmupBars = hello.warmup_bars ?? 0;
    for (const s of hello.symbols) {
      scales.set(s.symbol, s);
      closes.set(s.symbol, []);
    }
    cashMicro = BigInt(hello.capital.quote_units);
    equityMicro = cashMicro;
    peakEquityMicro = cashMicro;
  } else if (msg.type === 'batch') {
    const batch = msg as Batch;
    for (const bar of batch.bars) {
      const meta = scales.get(bar.symbol);
      if (!meta) continue;
      const price = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
      if (price > 0) closes.get(bar.symbol)!.push(price);
    }
    // Equal-weight log index over symbols that have printed a close.
    let sum = 0;
    let count = 0;
    for (const symbol of scales.keys()) {
      const price = latestClose(symbol);
      if (price !== null && price > 0) { sum += Math.log(price); count++; }
    }
    if (count > 0) indexLog.push(sum / count);

    cashMicro = BigInt(batch.account.cash_quote_units);
    equityMicro = BigInt(batch.account.equity_quote_units);
    if (equityMicro > peakEquityMicro) peakEquityMicro = equityMicro;
    heldQty.clear();
    for (const p of batch.account.positions) heldQty.set(p.symbol, BigInt(p.qty));

    const orders = batch.seq < warmupBars ? [] : decide(batch.seq - warmupBars);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
