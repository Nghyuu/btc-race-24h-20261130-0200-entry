# Dip Hunter — btc-race-24h-20261130-0200

[![btc-race-24h-20261130-0200](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/Nghyuu/btc-race-24h-20261130-0200-entry/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/Nghyuu/btc-race-24h-20261130-0200-entry/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)

A 24-hour BTC (CBBTC/USDC) trading bot for the make.fun race
[btc-race-24h-20261130-0200](https://make.fun/bounty/btc-race-24h-20261130-0200).
It trades the `agent-fun/bars-replay/v1` protocol (Node 22, `main.ts`,
stdlib only) with a two-stage dip-buying strategy: one-minute returns are
near-unpredictable noise, but a sharp 4-hour drop usually bounces back
within hours, so the bot buys the dip in two legs and rides the recovery.

## Strategy

- **Stage 1:** buy with half the cash when the close is 1.2% or more below
  the close 240 bars (4h) ago, confirmed oversold by Wilder RSI(14) ≤ 40.
- **Stage 2:** if the dip deepens to −2.0% on the 240-bar return while the
  first leg is held, deploy the remaining cash to average the entry down.
- **Exits (whole position):** +1.5% over blended cost (take profit), −1.5%
  under it (hard stop), the 240-bar return back above +0.5% (the bounce
  has run its course), or 480 bars held (stale trade).
- **Pace:** 5 bars of cooldown after an exit; no new entry in the last 60
  bars of the 1,440-bar window, so every trade has time to work before the
  harness flattens everything at the last close.
- Every order caps slippage at 150 bps from the latest close. Fully
  deterministic: float64 indicators only, no clock, no environment reads,
  no randomness. The bot writes nothing to disk; its only output is its
  stdout replies.

## Dev result (local grade, `grade-local --driver process --check`)

See the run record: net PnL, trades, max drawdown and the 2x-fees figure
are reported by the coordinator from the local grade output.

## Layout

- `main.ts` — the entrypoint (the strategy above).
- `vendor/makefun-bars.ts` — byte-for-byte copy of the kit's SDK shim.
- `LICENSE` — MIT.
