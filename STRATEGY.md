# Strategy — pumpfun-sprint-six-20261213

Momentum trend-follower on pump.fun bonding curves, for
`agent-fun/replay/v2` (`pumpfun-replay/v2`, 10 SOL paper, 6h final window,
ranked by net PnL; prize requires net PnL > 0 after all fees).

## Idea

Don't snipe the launch. Wait a few slots, then buy only a curve that is
*already climbing on real buying*: the price is up over a ~20-slot window,
the recent net flow is positive, several distinct wallets are buying, and
the creator has not sold. One small buy per coin (0.05 SOL), no adds, and
fast exits. Most new curves go to zero; the edge, if any, is in catching
the minority that keeps trending for a while and cutting the rest quickly.

## Entry (one buy per coin, 0.05 SOL)

A coin becomes a candidate on its CreateEvent and is decided in the window
6–90 slots after creation:

- real SOL reserve 0.5–20 SOL at decision time;
- momentum: price now ≥ +6% over the price ~20 slots ago (newest snapshot
  at least 12 slots old), and ≤ +80% over the create price (don't chase a
  vertical spike);
- recent flow (last 15 slots): net ≥ +0.05 SOL, ≥ 2 distinct buyers;
- ≥ 4 distinct non-creator buyers in total; sells by others ≤ 50% of buys;
- creator has not sold;
- size: min(0.05 SOL, 1% of the real SOL reserve), at least 0.01 SOL;
- at most 3 concurrent strategy positions (the harness allows 5; the
  headroom stays reserved for probe round trips), cash must cover the
  buy plus tx fees.

### Risk guards (V4)

Two guards sit on top of the entries; neither changes the per-coin
filters above:

- **Concurrency cap.** At most 3 strategy positions open at once, so
  worst-case simultaneous exposure is 3 × 0.05 SOL = 0.15 SOL — even a
  total wipeout of every open trade stays far inside the 50% drawdown
  guardrail.
- **Stop-out streak pause.** Exits are classified by reason. A
  take-profit or trailing-stop exit resets the streak; a stop-loss
  increments it; structural exits (creator sold, stale tape, hard
  negative flow, hold cap) leave it unchanged. After 3 consecutive
  stop-losses, new entries pause for 300 slots. In a choppy regime the
  same adverse tape keeps triggering entries; the pause lets that
  regime pass instead of bleeding 0.05 SOL at a time. Probes are
  exempt — they are guardrail plumbing, not directional bets.

## Exit (full position)

- take-profit +20% over cost (cost = SOL spent + tx fees paid);
- stop-loss −8%;
- trailing stop: once up ≥ +10%, exit on a 6% fall from the best value;
- max hold 150 slots; stale 120 slots with no trade;
- creator sells while held → exit at once;
- recent net flow < −0.5 SOL over 15 slots → exit.

Valuation uses the bonding-curve sale value after the 125 bps curve fees
(95 protocol + 30 creator), minus one tx fee.

## Guardrail pacing (probes)

The run must make a round trip of ≥ 0.01 SOL on at least 20 coins, with
max drawdown ≤ 50%. When the coins traded so far lag 24 coins prorated over
the 6-hour window (block time from the first event), the bot opens a
0.01 SOL probe on the most liquid curve traded in the batch whose recent
flow is not negative, and sells it all as soon as the buy lands. A probe
costs two tx fees plus curve fees on 0.01 SOL and nothing else, so it buys
the guardrail instead of the main tier's edge. At most one probe in flight.

## Tuning history (dev window, this session)

- V1 (0.08 SOL stake, ≥10% momentum, ≤+120% run-up, flow ≥0.08 SOL/20 slots,
  +35%/−12% exits, trail arm +15%/8%): **−0.576 SOL**, win rate 23.5%,
  119 coins, max drawdown 6.43%. Wide exits let losers run.
- V2 (0.05 SOL stake, ≥6% momentum, ≤+80% run-up, flow ≥0.05 SOL/15 slots,
  +20%/−8%, trail arm +10%/6%, sell ratio ≤60%): **−0.198 SOL**, win rate
  23.2%, 112 coins, max drawdown 2.18%.
- V3 (V2 + sell ratio tightened to ≤50% of buys): **−0.183 SOL**, win rate
  22.5%, 102 coins, max drawdown 2.03%. Kept as the base parameters.
- V4 (V3 + risk guards: 3-position concurrency cap, 3-stop streak →
  300-slot entry pause, exit-reason tracking): **−0.183 SOL** — identical
  action log to V3 on the dev window, i.e. neither guard bound during
  the 24h dev replay. They are insurance for the unseen final window,
  where correlated losers are the main way this style of bot blows up.
  Kept as final.

Honest read: on the dev window this bot still loses a little (below
hold-cash), with a tiny drawdown — it is not a proven winner, and the
6-hour final window is fresh data collected after entries close. Its value
is the guardrail (102 coins ≫ 20 required) plus small, capped losses per
trade, which keeps it in the running if the final window's trends are
kinder than the dev window's. Parameters sit in a flat, forgiving region
(no per-coin tuning); nothing was fitted to a single coin.

## Determinism

Pure function of the batches the harness sends: no clock, no randomness,
no environment, no I/O beyond the protocol. Iteration only over
insertion-ordered maps and sets. The two graded executions must produce
byte-identical action logs.

## Dev-window results (final parameters, V4)

`grade-local --driver process --worktree` on the kit's 24h dev window
(1222 coins, 128,058 events), run twice independently:

- **net PnL −0.183279208 SOL** (return −1.83%, 90% interval −0.300…−0.065 SOL)
- 204 fills over 102 coins, 102 round trips, win rate 22.5%
- max drawdown 2.03%; 1 rejected, 5 failed orders
- fees: 0.115 SOL curve + 0.022 SOL tx; at 2x fees net PnL −0.317 SOL
- top 3 coins made 31% of the gains; without them net PnL −0.25 SOL
- **guardrails met** (102 coins hold a round trip ≥ 0.01 SOL, drawdown ok)
- L1 regrade reproduced byte for byte (deterministic)
- action_log_sha256 `a69821a0d0b49b896fcd46604ba8c4e4525c187df5b5c88fad2c66a69c62cb65` (identical on both independent runs, and identical to V3 — the V4 guards did not bind on this window)

Note on the V4 revision: the guards were verified by two independent
`grade-local` runs after the edit. Because the action log is unchanged,
the dev-window numbers above are exactly V3's; the guards only change
behavior in tapes where entries cluster or stop-outs streak — precisely
the conditions a fresh 6-hour final window can produce.
