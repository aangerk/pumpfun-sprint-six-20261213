// pumpfun-sprint-six-20261213
// Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid
// make.fun bounty u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c
//
// Momentum trend-follower for pump.fun bonding curves (pumpfun-replay/v2,
// 10 SOL paper, ranked by net PnL, 6h final window). It waits for a new
// curve to prove it is climbing on real buying — price up over ~20 slots,
// positive recent net flow, several distinct buyers, creator has not sold —
// then buys once (0.05 SOL), no adds. Exits: +20% take-profit, -8% stop,
// trailing stop once up 10%, 150-slot hold cap, immediate exit on creator
// sell or hard negative recent flow. Two risk guards sit on top of the
// entries (V4): at most 3 concurrent strategy positions, and a 300-slot
// entry pause after 3 consecutive stop-loss exits. Tiny 0.01 SOL probe
// round trips keep the 20-coin guardrail on pace.
//
// Protocol shim is the kit's sdk/ts/makefun-bot.ts vendored byte-for-byte
// in vendor/. Grader runs `node /bot/main.ts`. Deterministic: no clock,
// no randomness, no network, no I/O beyond the harness protocol; iteration
// only over insertion-ordered maps/sets, so the two graded executions
// produce byte-identical action logs.

import {
  BPS,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from "./vendor/makefun-bot.ts";

// ------------------------------------------------------------------ tuning
// V2 (after V1 dev grade -0.576 SOL, win 23.5%): tighter, smaller.
// V1's wide exits (+35%/-12%, 0.08 SOL stake, >=10% momentum) let losers
// run and winners give back too much; V2 cuts stake to 0.05 SOL, takes
// +20% / -8%, arms the trail at +10% with a 6% giveback, loosens momentum
// to >=6% (catch trends earlier, before the vertical part), caps run-up
// at +80% over create price, and requires >=0.05 SOL net flow over 15
// slots with >=2 recent buyers and >=4 total buyers.
// V4 (revision pass): same thresholds, two new risk guards on top —
// (a) at most 3 concurrent strategy positions, so a bad 20 minutes
//     cannot stack five correlated losers at once (the harness allows
//     5; the extra headroom is reserved for probe round trips);
// (b) a stop-out streak pause: after 3 consecutive stop-loss exits,
//     entries pause for 300 slots. In a choppy tape the bot's edge
//     entries keep firing into the same adverse regime; pausing lets
//     the regime pass instead of bleeding 0.05 SOL at a time. A
//     take-profit or trailing-stop exit resets the streak, because
//     those prove entries are still being rewarded.
const ENTRY_MIN_AGE = 6;
const ENTRY_MAX_AGE = 90;
const STAKE_LAMPORTS = 50_000_000n;
const MIN_BUY_LAMPORTS = 10_000_000n;
const MIN_REAL_SOL = 500_000_000n;
const MAX_REAL_SOL = 20_000_000_000n;
const MOMENTUM_MIN_BPS = 600n;
const MAX_RUNUP_BPS = 8000n;
const FLOW_WINDOW = 15;
const MIN_FLOW_LAMPORTS = 50_000_000n;
const MIN_RECENT_BUYERS = 2;
const MIN_BUYERS = 4;
const MAX_SELL_RATIO_BPS = 5000n;
const BUY_SLIPPAGE_BPS = 10_000;
const TP_BPS = 2000n;
const SL_BPS = 800n;
const TRAIL_ARM_BPS = 1000n;
const TRAIL_BPS = 600n;
const MAX_HOLD = 150;
const STALE_SLOTS = 120;
const EXIT_FLOW_LAMPORTS = 500_000_000n;
// Risk guards (V4). MAX_CONCURRENT_POSITIONS caps strategy exposure at
// 3 x 0.05 SOL = 0.15 SOL at risk, well inside the 50% drawdown
// guardrail even if every open trade stops out simultaneously.
// STOP_STREAK_LIMIT / PAUSE_SLOTS implement the entry pause described
// above: 3 straight stop-outs -> no new entries for 300 slots (~1-2
// minutes of chain time), which is long enough to skip a local chop
// regime but short enough not to miss a genuine trend restart.
const MAX_CONCURRENT_POSITIONS = 3;
const STOP_STREAK_LIMIT = 3;
const PAUSE_SLOTS = 300;
const TARGET_COINS = 24;
const WINDOW_SECONDS = 21_600;
const PROBE_LAMPORTS = 10_000_000n;
const MAX_PROBES = 1;
const FEE_BPS = 125n;

function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

function priceRatioBps(vq: bigint, vt: bigint, vq0: bigint, vt0: bigint): bigint {
  if (vt <= 0n || vq0 <= 0n || vt0 <= 0n) return 0n;
  return (vq * vt0 * BPS) / (vt * vq0);
}

interface Snap { slot: number; vq: bigint; vt: bigint }
interface Tick { slot: number; isBuy: boolean; sol: bigint; user: Pubkey }

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devSold: boolean;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  lastTradeSlot: number;
  snaps: Snap[];
  recent: Tick[];
  boughtOnce: boolean;
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  devSoldAtOpen: boolean;
}

const coins = new Map<Pubkey, Coin>();
const watch = new Set<Pubkey>();
const held = new Map<Pubkey, Held>();
const selling = new Set<Pubkey>();
const probes = new Map<Pubkey, boolean>();
const myCoins = new Set<Pubkey>();
let firstTime: number | null = null;
let lastTime: number | null = null;
// V4 risk-guard state. stopStreak counts consecutive stop-loss exits
// (reset by any profitable exit); pauseUntilSlot is the slot until
// which new entries are suspended after the streak limit trips.
let stopStreak = 0;
let pauseUntilSlot = -1;

function readEvents(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === "CreateEvent") {
      coins.set(e.mint, {
        mint: e.mint,
        createSlot: e.slot,
        creator: e.creator,
        vq0: BigInt(e.virtual_quote_reserves),
        vt0: BigInt(e.virtual_token_reserves),
        devSold: false,
        trades: 0,
        buyers: new Set(),
        bought: 0n,
        soldByOthers: 0n,
        lastTradeSlot: e.slot,
        snaps: [],
        recent: [],
        boughtOnce: false,
        done: false,
        complete: false,
      });
      watch.add(e.mint);
    } else if (e.event === "TradeEvent") {
      const c = coins.get(e.mint);
      if (c === undefined) continue;
      const sol = BigInt(e.sol_amount);
      c.trades += 1;
      c.lastTradeSlot = e.slot;
      c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
      const isDev = e.user === c.creator;
      if (e.is_buy) {
        c.bought += sol;
        if (!isDev) c.buyers.add(e.user);
      } else if (isDev) {
        c.devSold = true;
      } else {
        c.soldByOthers += sol;
      }
      const vq = BigInt(e.virtual_quote_reserves);
      const vt = BigInt(e.virtual_token_reserves);
      const last = c.snaps[c.snaps.length - 1];
      if (last !== undefined && last.slot === e.slot) {
        last.vq = vq; last.vt = vt;
      } else {
        c.snaps.push({ slot: e.slot, vq, vt });
      }
      while (c.snaps.length > 0 && c.snaps[0]!.slot <= e.slot - 40) c.snaps.shift();
    } else {
      const c = coins.get(e.mint);
      if (c !== undefined) {
        c.complete = true; c.done = true; watch.delete(e.mint);
      }
    }
  }
}

function flow(c: Coin, slot: number): { net: bigint; buyers: number } {
  const from = slot - FLOW_WINDOW;
  let drop = 0;
  while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
  if (drop > 0) c.recent.splice(0, drop);
  let net = 0n;
  const buyers = new Set<Pubkey>();
  for (const t of c.recent) {
    if (t.isBuy) {
      net += t.sol;
      if (t.user !== c.creator) buyers.add(t.user);
    } else {
      net -= t.sol;
    }
  }
  return { net, buyers: buyers.size };
}

function momentumBps(c: Coin, slot: number, vq: bigint, vt: bigint): bigint {
  let ref: Snap | undefined;
  for (const s of c.snaps) {
    if (s.slot > slot - 12) break;
    ref = s;
  }
  if (ref === undefined) return 0n;
  return priceRatioBps(vq, vt, ref.vq, ref.vt);
}

function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === "buy") return true;
  }
  return false;
}

function hasPendingSell(state: BotState, mint: Pubkey): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === "sell") return true;
  }
  return false;
}

await runBot({
  onBatch(state, batch) {
    readEvents(batch);
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
    }
    const traded: Pubkey[] = [];
    for (const e of batch.events) {
      if (e.event === "TradeEvent" && !traded.includes(e.mint)) traded.push(e.mint);
    }
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
    for (const m of batch.marks) {
      marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
    }

    for (const f of batch.fills) {
      if (f.client_id.startsWith("_")) {
        held.delete(f.mint); selling.delete(f.mint); probes.delete(f.mint);
        continue;
      }
      if (f.status === "filled") myCoins.add(f.mint);
      const h = held.get(f.mint);
      if (f.status !== "rejected" && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
      if (f.side === "buy" && f.status === "filled" && h === undefined) {
        held.set(f.mint, {
          openedSlot: f.slot,
          txPaid: BigInt(f.tx_fee_lamports),
          best: 0n,
          devSoldAtOpen: coins.get(f.mint)?.devSold ?? false,
        });
      }
    }
    for (const mint of [...selling]) {
      if (!hasPendingSell(state, mint)) selling.delete(mint);
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) {
        held.delete(mint);
      }
    }

    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      if (selling.has(mint)) continue;
      if (probes.has(mint)) continue;
      const c = coins.get(mint);
      let h = held.get(mint);
      if (h === undefined) {
        h = { openedSlot: state.slot, txPaid: tx, best: 0n, devSoldAtOpen: c?.devSold ?? false };
        held.set(mint, h);
      }
      let mk = marks.get(mint);
      if (mk === undefined) {
        const cv = state.curves.get(mint);
        if (cv === undefined) continue;
        mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
      }
      const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
      const basis = pos.cost_lamports + h.txPaid;
      if (value > h.best) h.best = value;
      // Exit reasons matter beyond this batch: the V4 streak guard
      // needs to know whether we left on a loss (stop), on a win
      // (take-profit / trailing stop), or for a structural reason
      // (creator sold, stale tape, hard negative flow, hold cap),
      // which says nothing about entry quality and leaves the
      // streak untouched.
      let exit = false;
      let hitStop = false;
      let hitWin = false;
      if (basis > 0n) {
        if (value * BPS >= basis * (BPS + TP_BPS)) { exit = true; hitWin = true; }
        if (value * BPS <= basis * (BPS - SL_BPS)) { exit = true; hitStop = true; }
        if (h.best * BPS >= basis * (BPS + TRAIL_ARM_BPS) && value * BPS <= h.best * (BPS - TRAIL_BPS)) { exit = true; hitWin = true; }
      }
      if (state.slot - h.openedSlot >= MAX_HOLD) exit = true;
      if (c !== undefined) {
        if (c.devSold && !h.devSoldAtOpen) exit = true;
        if (state.slot - c.lastTradeSlot >= STALE_SLOTS) exit = true;
        if (flow(c, state.slot).net < -EXIT_FLOW_LAMPORTS) exit = true;
      }
      if (!exit) continue;
      // A stop that also tripped a win condition in the same batch
      // (fast round trip through both bands) counts as a win: the
      // position proved it could move in our favor first.
      if (hitWin) {
        stopStreak = 0;
      } else if (hitStop) {
        stopStreak += 1;
        if (stopStreak >= STOP_STREAK_LIMIT) {
          pauseUntilSlot = state.slot + PAUSE_SLOTS;
          stopStreak = 0;
        }
      }
      orders.push({ side: "sell", mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      selling.add(mint);
      if (c !== undefined) { c.done = true; watch.delete(mint); }
    }

    for (const [mint, sellingProbe] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!hasPendingBuy(state, mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || hasPendingSell(state, mint) || hasPendingBuy(state, mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: "sell", mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      if (!sellingProbe) probes.set(mint, true);
    }

    let free = state.freeCashLamports() - tx * BigInt(orders.length);
    let open = state.committedPositionCount();
    for (const mint of [...watch]) {
      if (orders.length >= cap) break;
      const c = coins.get(mint);
      if (c === undefined) { watch.delete(mint); continue; }
      if (c.done || c.complete || c.boughtOnce) { watch.delete(mint); continue; }
      const age = state.slot - c.createSlot;
      if (age > ENTRY_MAX_AGE) { c.done = true; watch.delete(mint); continue; }
      if (age < ENTRY_MIN_AGE) continue;
      // V4 guards, checked before any per-coin work: the streak pause
      // suspends all entries while it runs (probes below are exempt —
      // they are guardrail plumbing, not directional bets), and the
      // concurrency cap keeps strategy exposure at 3 positions even
      // though the harness would allow more.
      if (state.slot < pauseUntilSlot) break;
      if (open >= MAX_CONCURRENT_POSITIONS) break;
      if (open >= state.hello.caps.max_open_positions) break;
      if (hasPendingBuy(state, mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (c.devSold) { c.done = true; watch.delete(mint); continue; }
      // Filter rationale (thresholds tuned on the dev window, V2->V3):
      // - Real reserve 0.5-20 SOL: below 0.5 SOL the curve is dust and
      //   our 0.05 SOL buy would move the price against itself; above
      //   20 SOL the coin has already graduated past the momentum
      //   phase this strategy rides.
      // - >=3 trades and >=4 distinct non-creator buyers: one wallet
      //   buying three times is not a crowd; we need evidence of
      //   distributed demand before trusting the trend.
      // - Sells by others <=50% of buys: a coin where half the buying
      //   is already being dumped is distribution, not accumulation.
      // - Momentum >=+6% over ~20 slots but <=+80% over create price:
      //   the lower bound confirms buyers are lifting the curve; the
      //   upper bound refuses vertical spikes where the easy move is
      //   already gone and we would be the exit liquidity.
      // - Recent net flow >=+0.05 SOL with >=2 distinct recent buyers:
      //   the trend must be alive *now*, not just in the tape history.
      const rq = curve.real_quote_reserves;
      if (rq < MIN_REAL_SOL || rq > MAX_REAL_SOL) continue;
      if (c.trades < 3 || c.buyers.size < MIN_BUYERS) continue;
      if (c.bought > 0n && c.soldByOthers * BPS > c.bought * MAX_SELL_RATIO_BPS) continue;
      const vq = curve.virtual_quote_reserves;
      const vt = curve.virtual_token_reserves;
      if (momentumBps(c, state.slot, vq, vt) < BPS + MOMENTUM_MIN_BPS) continue;
      if (priceRatioBps(vq, vt, c.vq0, c.vt0) > BPS + MAX_RUNUP_BPS) continue;
      const fl = flow(c, state.slot);
      if (fl.net < MIN_FLOW_LAMPORTS || fl.buyers < MIN_RECENT_BUYERS) continue;
      const maxBuy = state.maxBuyLamports(mint);
      const amount = STAKE_LAMPORTS < maxBuy ? STAKE_LAMPORTS : maxBuy;
      if (amount < MIN_BUY_LAMPORTS) continue;
      if (free < amount + tx) continue;
      orders.push({ side: "buy", mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= amount + tx;
      c.boughtOnce = true;
      watch.delete(mint);
      open += 1;
    }

    if (
      probes.size < MAX_PROBES &&
      firstTime !== null &&
      lastTime !== null &&
      state.committedPositionCount() < state.hello.caps.max_open_positions
    ) {
      const pace = Math.min(1, (lastTime - firstTime) / WINDOW_SECONDS);
      if (myCoins.size < Math.ceil(TARGET_COINS * pace)) {
        let bestMint: Pubkey | null = null;
        let bestRq = -1n;
        for (const mint of traded) {
          if (myCoins.has(mint)) continue;
          if (held.has(mint) || probes.has(mint) || hasPendingBuy(state, mint) || state.positions.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const cc = coins.get(mint);
          if (cc !== undefined && flow(cc, state.slot).net < 0n) continue;
          if (curve.real_quote_reserves > bestRq) {
            bestRq = curve.real_quote_reserves;
            bestMint = mint;
          }
        }
        if (bestMint !== null && orders.length < cap) {
          if (state.maxBuyLamports(bestMint) >= PROBE_LAMPORTS && free >= PROBE_LAMPORTS + tx) {
            orders.push({
              side: "buy",
              mint: bestMint,
              quote_lamports: PROBE_LAMPORTS,
              max_slippage_bps: BUY_SLIPPAGE_BPS,
            });
            probes.set(bestMint, false);
            free -= PROBE_LAMPORTS + tx;
          }
        }
      }
    }
    return orders;
  },
});
