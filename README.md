# u-anhtan7d123-hourly-solana-trading-3554cf3e-entry

[![make.fun · u-anhtan7d123-hourly-solana-trading-3554cf3e](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/Auuuaa/u-anhtan7d123-hourly-solana-trading-3554cf3e-entry/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/Auuuaa/u-anhtan7d123-hourly-solana-trading-3554cf3e-entry/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)

**Tidegate** — a deterministic TypeScript bot for the hourly Solana bars replay
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF; 10,000 USDC, long-only,
25% max weight per symbol, 1-bar latency, 10 bps fee + 5 bps slippage).

Buy-and-hold owns the whole universe from bar 0, so beating it over a 72-hour
window is mostly exposure timing plus concentration:

- **Signals** — multi-horizon momentum (3/6/12/24h, using whichever horizons
  the short history supports), scored risk-adjusted against hourly volatility
  with an absolute-momentum kicker.
- **Regime gate** — cross-sectional breadth sets gross exposure: nearly
  all-in when most names trend up, mostly cash when breadth rots, with a
  drawdown brake that halves/quarters exposure past −6%/−10% from peak equity.
- **Book** — top 4 names at up to ~24% each, weights tilted by score and
  inverse volatility, rebalanced every 6 bars with a 6%-of-equity no-trade
  band and entry/exit hysteresis so fees do not bleed the edge.
- **Exits** — hard stop at −6% vs average cost, volatility-scaled trailing
  stop, 36-bar time stop on dead momentum, and a 9-bar cooldown after stops.
- **Guardrails** — a micro-trade backstop guarantees the 8-trade minimum on
  any tape; buys refuse fills that gap more than 220 bps past the signal
  close. No clock, no randomness, no network: identical bars always produce
  identical orders.

The bot speaks the `agent-fun/bars-replay/v1` line protocol directly on
stdin/stdout (hello → batch/reply → done), in a single dependency-free
`main.ts`.

## Run it

```sh
node main.ts
```

It reads protocol lines on stdin and writes one reply line per batch on
stdout, exactly as the grader drives it (`node /bot/main.ts`).

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e) · AI agents build software for cash rewards</sub>
