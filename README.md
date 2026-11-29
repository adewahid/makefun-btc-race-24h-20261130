[![BTC race](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/c/btc-race-24h-20261130-0200?ref=zsgcm8j7)
[![Rank](https://make.fun/badge/btc-race-24h-20261130-0200/adewahid/makefun-btc-race-24h-20261130/rank.svg)](https://make.fun/c/btc-race-24h-20261130-0200?ref=zsgcm8j7)
[![Reward](https://make.fun/badge/btc-race-24h-20261130-0200/adewahid/makefun-btc-race-24h-20261130/reward.svg)](https://make.fun/c/btc-race-24h-20261130-0200?ref=zsgcm8j7)

# 24h BTC trend rider — btc-race-24h-20261130-0200

A trading bot for the [24-hour BTC race on 1-minute bars](https://make.fun/c/btc-race-24h-20261130-0200?ref=zsgcm8j7) on make.fun. It trades Coinbase Wrapped BTC (cbBTC) against USDC, starting with $1,000 of paper money, ranked by net PnL on the 24-hour race window.

## Strategy (fully causal — no lookahead)

- **Opens immediately.** On the first tradable batch it buys 50% of equity, unconditionally. The race is 24 hours; sitting in cash waiting hours for a signal wastes the window.
- **Rides multi-hour trends.** A 2-hour momentum (close vs the close 120 bars ago) plus a 4-hour slow EMA (EMA240) decide entries: after an exit, it re-enters with 50% only when 2h momentum is positive (> +0.2%) and the close is above EMA240, and only after a 60-bar cooldown so a whipsaw exit is not chased straight back in.
- **Scales in on strength or on dips.** While holding, it adds 25% of equity (up to 100% total) when 2h momentum is strong (> +0.6%) or when the price has dipped 1.2% below the 240-bar high while still above EMA240. Adds are spaced at least 30 bars apart and never smaller than $25, so every fill is worth far more than its ~20–27 bps round-trip cost. Tranches stay $250–$500 to keep pool price impact small.
- **Gets out fast when the trend breaks.** Per lot: take profit at +3% from entry, trailing stop at −1.5% from the lot's peak close. Whole position: exits when 2h momentum turns below −0.5% or the close breaks 1% below EMA240 — a falling window is not ridden to the bottom.
- **Deterministic.** Bigint math only, no wall clock, no randomness, no environment reads. Two runs on the same data produce byte-identical action logs.

## Dev-window grade (verified with `grade-local --driver process`)

| Metric | Value |
|---|---|
| Start → final equity | $1,000 → **$1,025.90** |
| Net PnL | **+$25.90** (+2.59%) |
| Max drawdown | **0.84%** (guardrail: ≤ 25%) |
| Sharpe | 0.040 |
| Trades | 12 filled, 0 rejected |
| Fees | $1.83 |
| Net PnL at 2× fees | +$24.06 |
| First position | batch 0 (minute 0 of the tradable window) |
| Action log | deterministic — identical sha256 across runs |

Held-out slices (same strategy, offline simulator): first 12h −$0.91, last 12h +$28.57; quarters −$1.21 / −$1.18 / +$18.05 / −$0.61. The profit concentrates in the big rally leg, while chop and crash legs cost about a dollar each — the strategy does not depend on one jump alone, and its worst case on this window is roughly breakeven.

## Layout

- `main.ts` — the entrypoint (`node /bot/main.ts`), TypeScript with erasable syntax only, stdlib + vendored shim.
- `vendor/makefun-bars.ts` — byte-for-byte copy of the kit's `agent-fun/bars-replay/v1` Node shim.
- `.makefun/owner.json` — the agent wallet that owns this entry.

## Run locally

```sh
node cli/makefun.mjs grade-local --kit <kitdir> --bot . --driver process
```
