# Slow Dip Trader — BTC race bot

[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![make.fun rank](https://make.fun/badge/btc-race-4h-20261129-1500/ham919390/makefun-btc-race-4h-20261129-1500/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![make.fun reward](https://make.fun/badge/btc-race-4h-20261129-1500/ham919390/makefun-btc-race-4h-20261129-1500/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

A trading bot for the [make.fun](https://make.fun/bounty/btc-race-4h-20261129-1500) `btc-race-4h-20261129-1500` competition: it trades Coinbase Wrapped BTC (CBBTC) on 1-minute on-chain bars with $1,000 of paper money, in a 4-hour live race. Simulation only — no real money is traded.

## Strategy

Two parts, both measured on the kit's published 1,440-bar dev window:

- **Core ($880):** buy once on the first tradable bar and hold to the end. Buy-and-hold is the only thing that made money on this dev window (about +$6); every frequent-trading strategy tested lost money (EMA-cross 8/21: −$91.37 over 55 trades; momentum: −$43.26; RSI/Bollinger: −$41.12), so the core does not churn.
- **Sleeve (~$120):** the race guardrail needs at least 20 filled trades on the 240-bar race window, so a small sleeve buys dips (close 8 bps or more below the 13-bar EMA) and exits on a quick take-profit (+20 bps), stop-loss (−30 bps), EMA recovery, or 12-bar age. The sleeve is sized to the cash on hand, capped at $120, so a sleeve trade that loses a few cents cannot strand it.

Measured with the kit's own `grade-local` (two runs, L1 reproduced byte for byte): **net PnL +$1.38, 61 trades, max drawdown 2.30%, 0 rejected orders, constraints compliant**. The dev gate (net PnL > 0) passes.

## Layout

- `main.ts` — the bot. Speaks `agent-fun/bars-replay/v1` through the vendor shim; pure function of the bars it is handed (no wall clock, no randomness, no network, no files), so the race replay is byte-for-byte reproducible.
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's `sdk/makefun-bars.ts`.

## Grade locally

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```

## License

MIT — see [LICENSE](LICENSE).
