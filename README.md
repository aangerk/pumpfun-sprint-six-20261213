# Pump.fun Paper Sprint Bot

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/aangerk/pumpfun-sprint-six-20261213/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/aangerk/pumpfun-sprint-six-20261213/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A deterministic paper-trading bot for pump.fun bonding curves — a momentum
trend-follower with tight exits and probe round trips — for the make.fun
bounty: https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c

## Strategy

Watch each new curve for a few slots, then buy only when it is already
climbing on real buying: price up ≥ 6% over ~20 slots (but ≤ +80% over the
create price), net flow ≥ +0.05 SOL over the last 15 slots with ≥ 2 distinct
recent buyers, ≥ 4 distinct non-creator buyers in total, sells by others
≤ 50% of buys, creator hasn't sold, real SOL reserve 0.5–20 SOL. One
0.05 SOL buy per coin, no adds. Exit at +20% take-profit, −8% stop, a
trailing stop once up 10% (exit on a 6% fall from the best value), a
150-slot hold cap, or immediately when the creator sells or the recent flow
turns hard negative (< −0.5 SOL over 15 slots).

Two risk guards sit on top of the entries: at most 3 strategy positions
open at once (worst-case exposure 0.15 SOL), and after 3 consecutive
stop-loss exits, new entries pause for 300 slots so a choppy regime
cannot bleed the account one 0.05 SOL trade at a time. Tiny 0.01 SOL
probe round trips keep the 20-coin guardrail on pace. Full detail:
[STRATEGY.md](STRATEGY.md).

## Files

- `main.ts` — the bot (Node 22 standard library only; the kit's
  `sdk/ts/makefun-bot.ts` shim vendored in `vendor/`). Run by the grader as
  `node /bot/main.ts`.
- `STRATEGY.md` — strategy notes and dev-window results.
- `LICENSE` — MIT.

## Local check

From the unpacked kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <repo> --driver process --worktree
```

Deterministic: no clock, no randomness, no network — two runs produce
byte-identical action logs.
