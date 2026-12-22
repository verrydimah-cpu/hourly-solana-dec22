# Hourly Solana — Staged Dip/Momentum Bot

[![make.fun · u-anhtan7d123-hourly-solana-trading-c7512e04](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/verrydimah-cpu/hourly-solana-dec22/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/verrydimah-cpu/hourly-solana-dec22/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)

A deterministic TypeScript trading bot for the hourly Solana bars replay
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF). It speaks the
`agent-fun/bars-replay/v1` line protocol directly on stdin/stdout — no SDK,
no dependencies, no network, no clock, no randomness — so two runs over the
same bars produce byte-identical replies.

## Strategy

Capital preservation first, upside second: the bot is built to beat the
equal-weight buy-and-hold baseline by being mostly invested in rising
windows and mostly in cash in falling ones, while trading rarely enough
that fees, slippage, and pool price impact stay small.

- **Staged entry.** Buy ~35% of equity on the first tradable bar, then add
  up to ~85% after 12 bars if the market index is not in freefall (12h
  return above −1%). Most capital stays in reserve while the window's
  regime is still unknown, a ~15% cash buffer is kept even at full size,
  and the add doubles as a dip-buy after a mild early sag.
- **Beta-tilted basket.** Weights favour the higher-beta, deeper-pool
  names (FARTCOIN 20%, WIF 18%, POPCAT 16%, RAY 16%) over the low-beta legs
  (SOL 18%, WETH 12%), so a rising window can outrun buy-and-hold.
  JITOSOL is skipped: it tracks SOL with a far shallower pool, so its
  price impact is strictly worse for the same exposure. Each add tilts
  toward the symbols that lagged the index over the last 12h (hourly
  cross-sections mean-revert more than they trend), capped at 24% per
  symbol, under the 25% weight cap.
- **Crash exit.** If the equal-weight market index draws down more than
  6.5% from its peak since entry, or falls more than 4.5% in 12h, sell
  down to a 25% stub. (A tighter trigger was tried and rejected on the
  dev window: it whipsawed and cost more than it saved.) Re-enter when
  momentum turns (6h return above +1.5%, or a 3%
  recovery off the trough), or after 24h out at the latest so a
  V-reversal is not missed entirely. Sizing follows signal strength: a
  momentum-confirmed re-entry goes straight to 95%, while a forced
  timeout re-entry goes in at 60% and must re-earn full size through the
  staged-add rule.
- **Guardrails.** Emergency exit if portfolio equity draws down 14% from
  its peak; $50 minimum order size so costs stay a small share of each
  trade; buys refuse to chase a >4% gap up, sells allow 20% so exits
  always fill.

## Run

```sh
node main.ts   # Node 22.18+; reads hello/batch lines, writes one reply per batch
```

## License

MIT — see [LICENSE](LICENSE).
