// Hourly Solana bars strategy: volatility-scaled trend tilt under a breadth regime gate.
//
// Idea, in one paragraph: the final window is only 72 hourly bars with no warm-up, so the bot
// cannot wait a day for a classic lookback, and it must beat an equal-weight buy-and-hold that is
// fully invested from the first open. It therefore starts with a diversified probe basket (about
// 50% gross, equal slices, so a falling window hurts roughly three-fifths as much as buy-and-hold
// while a rising one still participates), then re-scores every symbol (first at bar 6, then every 12 bars) by 12h and 24h
// momentum divided by its own realised hourly volatility (so a quiet 2% climb in SOL outranks a
// noisy 2% jump in a memecoin), tilts gross exposure by market breadth (how many symbols rose
// over 12h and the median 12h return), concentrates into the best positive scores with a per-name
// cap, and lets losers go through three independent exits: a volatility-scaled stop-loss, a
// trailing stop off the peak close since entry, and a time stop for stale positions whose score
// has turned negative. A take-profit trim banks half of an outsized winner instead of round-
// tripping it. Rebalances only trade when the weight gap exceeds a 4.5% band, because each round trip
// pays the 10bp fee, 5bp modelled slippage and pool impact on both sides; churn is a cost, not
// a signal. Everything is decided from bars already seen (orders fill at the next open), with no
// clock, environment or randomness, so two runs produce identical action logs.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const PROBE_GROSS = 0.5; // initial basket weight before any signal exists
const REBALANCE_EVERY = 12; // bars between target-weight recomputations
const FIRST_REBALANCE = 6; // early de-risk/risk-up check, then every 12 bars
const MAX_NAME_WEIGHT = 0.24; // under the 25% harness cap, leaves room for price drift
const MIN_TRADE_WEIGHT = 0.045; // ignore weight gaps smaller than 4.5% of equity (fee band)
const BUY_SLIPPAGE_BPS = 250; // refuse to chase a >2.5% gap to the next open
const SELL_SLIPPAGE_BPS = 400; // exits are more urgent than entries
const COOLDOWN_BARS = 12; // no re-entry into a name stopped out within this many bars
const TIME_STOP_BARS = 48; // stale-position horizon (half the final window)

interface Series {
  closes: number[]; // close ratios only; the price scale cancels, so float is safe here
  ranges: number[]; // (high-low)/close per bar, an ATR-style volatility cross-check
}

const series = new Map<string, Series>();
const entrySeq = new Map<string, number>();
const peakClose = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const trimmed = new Set<string>(); // symbols whose take-profit trim already fired this holding
let probePlaced = false;
let pendingBuys: Map<string, number> | null = null; // target weights waiting on sell proceeds

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

function logReturn(closes: number[], back: number): number | null {
  const n = closes.length;
  if (n <= back) return null;
  const then = closes[n - 1 - back]!;
  const now = closes[n - 1]!;
  return then > 0 && now > 0 ? Math.log(now / then) : null;
}

/** Realised hourly volatility from the last up-to-18 log returns (floored, never zero). */
function hourlyVol(closes: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - 18); i < closes.length; i++) {
    rets.push(Math.log(closes[i]! / closes[i - 1]!));
  }
  if (rets.length < 3) return 0.008;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
  return clamp(sd, 0.0025, 0.03);
}

interface Scored {
  symbol: string;
  score: number;
  ret6: number;
  retShort: number;
  vol: number;
}

function scoreAll(state: BarsState): Scored[] {
  const out: Scored[] = [];
  for (const { symbol } of state.hello.symbols) {
    const s = series.get(symbol);
    if (!s || s.closes.length < 4) continue;
    const vol = hourlyVol(s.closes);
    const r6 = logReturn(s.closes, Math.min(6, s.closes.length - 1)) ?? 0;
    const r12 = logReturn(s.closes, Math.min(12, s.closes.length - 1)) ?? r6;
    const r24 = logReturn(s.closes, Math.min(24, s.closes.length - 1)) ?? r12;
    // EMA(4) vs EMA(10) gap, seeded from the first close, as a trend-shape cross-check.
    let fast = s.closes[0]!;
    let slow = s.closes[0]!;
    for (const c of s.closes) {
      fast += (2 / 5) * (c - fast);
      slow += (2 / 11) * (c - slow);
    }
    const trend = Math.log(fast / slow);
    const z12 = r12 / (vol * Math.sqrt(12));
    const z24 = r24 / (vol * Math.sqrt(24));
    const zTrend = trend / (vol * 2);
    // Shrink extreme z-scores: one vertical hour should tilt the book, not empty it into one name.
    // 12h/24h horizons, not 6h: at hourly frequency the shorter window mostly trades noise, and
    // every round trip pays fee + slippage + pool impact on both sides.
    const score = Math.tanh(0.45 * z12 + 0.4 * z24 + 0.3 * zTrend);
    out.push({ symbol, score, ret6: r12, retShort: r6, vol }); // breadth reads the 12h return
  }
  return out.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
}

/** Gross exposure from breadth: broad strength earns near-full investment, broad weakness cash. */
function regimeGross(scored: Scored[]): number {
  if (scored.length === 0) return 0;
  const up = scored.filter((s) => s.ret6 > 0).length / scored.length;
  const sorted = [...scored].map((s) => s.ret6).sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)]!;
  if (up >= 0.65 && median > 0) return 0.9;
  if (up >= 0.5 && median > -0.002) return 0.78;
  if (up >= 0.35) return 0.55;
  if (up >= 0.2) return 0.35;
  return 0.2;
}

/** Target weights: positive scores share the regime gross, capped per name; the rest stays cash. */
function targetWeights(state: BarsState, seq: number): Map<string, number> {
  const scored = scoreAll(state);
  const gross = regimeGross(scored);
  const eligible = scored.filter(
    (s) =>
      // Hysteresis: entering needs a strong score, holding only a positive one.
      s.score > (state.positions.has(s.symbol) ? 0.05 : 0.35) &&
      seq >= (cooldownUntil.get(s.symbol) ?? -1) &&
      // Anti-chase: a name already vertical over 6h is a pullback candidate, not a fresh entry;
      // existing holdings are exempt so winners are not sold for being strong.
      (state.positions.has(s.symbol) || s.retShort < 1.3 * s.vol * Math.sqrt(6)),
  );
  const targets = new Map<string, number>();
  if (eligible.length === 0) {
    // Nothing trends up: keep only the single least-bad name at probe size if it is merely flat,
    // otherwise sit in cash and let buy-and-hold carry the drawdown alone.
    const best = scored[0];
    if (best && best.score > -0.25 && seq >= (cooldownUntil.get(best.symbol) ?? -1)) {
      targets.set(best.symbol, Math.min(0.12, gross));
    }
    return targets;
  }
  const picked = eligible.slice(0, 4);
  // Breadth-scaled name cap: one eligible name is weak evidence, not a licence to concentrate
  // a quarter of the book in it; full size needs at least three names trending together.
  const nameCap = Math.min(MAX_NAME_WEIGHT, Math.max(0.12, gross / 3));
  const totalScore = picked.reduce((a, s) => a + s.score, 0);
  let assigned = 0;
  for (const s of picked) {
    // Mostly equal-weight with a mild score tilt: the score already normalises by volatility,
    // so full score-weighting would double-count quiet names and over-concentrate in them.
    const w = gross * (0.75 / picked.length + 0.25 * (s.score / totalScore));
    const capped = Math.min(w, nameCap);
    targets.set(s.symbol, capped);
    assigned += capped;
  }
  // Redistribute cap leftovers to names still under the cap, one pass, deterministically.
  let leftover = gross - assigned;
  for (const s of picked) {
    if (leftover <= 0.001) break;
    const room = nameCap - (targets.get(s.symbol) ?? 0);
    const add = Math.min(room, leftover);
    targets.set(s.symbol, (targets.get(s.symbol) ?? 0) + add);
    leftover -= add;
  }
  return targets;
}

function positionWeight(state: BarsState, symbol: string): number {
  const p = state.positions.get(symbol);
  if (!p || state.equity === 0n) return 0;
  return Number(state.value(symbol, p.qty)) / Number(state.equity);
}

/** Sell orders moving current weights down toward targets; returns true if anything was sold. */
function sellsToward(state: BarsState, targets: Map<string, number>, orders: OrderInput[]): boolean {
  let sold = false;
  for (const [symbol, p] of state.positions) {
    const target = targets.get(symbol) ?? 0;
    const current = positionWeight(state, symbol);
    if (current - target < MIN_TRADE_WEIGHT) continue;
    // Sell the excess fraction; a zero target exits fully.
    const fraction = target <= 0 ? 1 : clamp((current - target) / current, 0, 1);
    const qty = (p.qty * BigInt(Math.round(fraction * 10000))) / 10000n;
    if (qty <= 0n) continue;
    orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
    sold = true;
    if (target <= 0) {
      entrySeq.delete(symbol);
      peakClose.delete(symbol);
      trimmed.delete(symbol);
    }
  }
  return sold;
}

/** Buy orders moving current weights up toward targets, bounded by cash and the weight cap. */
function buysToward(state: BarsState, targets: Map<string, number>, orders: OrderInput[], stage = 1): void {
  let cashLeft = state.cash;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  for (const [symbol, target] of [...targets].sort((a, b) => b[1] - a[1])) {
    const gap = target - positionWeight(state, symbol);
    if (gap < MIN_TRADE_WEIGHT) continue;
    // Staged entries (stage < 1): buy part of the gap now, the rest only if the name is still
    // eligible at the next rebalance — confirmation before full size, not after.
    let notional = BigInt(Math.floor(gap * stage * Number(state.equity)));
    const room = state.weightRoom(symbol);
    if (notional > room) notional = room;
    if (notional > cashLeft) notional = cashLeft;
    if (notional < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS });
    cashLeft -= notional;
    if (!entrySeq.has(symbol)) entrySeq.set(symbol, state.seq);
  }
}

/** Per-bar risk exits, checked every bar rather than only at rebalances. */
function riskExits(state: BarsState, seq: number): OrderInput[] {
  const orders: OrderInput[] = [];
  const scored = new Map(scoreAll(state).map((s) => [s.symbol, s]));
  for (const [symbol, p] of state.positions) {
    const s = series.get(symbol);
    if (!s || s.closes.length === 0) continue;
    const close = s.closes[s.closes.length - 1]!;
    const peak = Math.max(peakClose.get(symbol) ?? close, close);
    peakClose.set(symbol, peak);
    const value = Number(state.value(symbol, p.qty));
    const cost = Number(p.cost);
    if (cost <= 0) continue;
    const pnl = value / cost - 1;
    const vol = scored.get(symbol)?.vol ?? hourlyVol(s.closes);
    const heldBars = seq - (entrySeq.get(symbol) ?? seq);
    const stopLoss = -clamp(3.4 * vol * Math.sqrt(Math.max(heldBars, 1)), 0.045, 0.085);
    const trailing = peak > 0 ? close / peak - 1 : 0;
    const trailBand = -clamp(4.5 * vol, 0.045, 0.08);

    let exit = false;
    let cool = false;
    if (pnl <= stopLoss) {
      exit = true;
      cool = true;
    } else if (pnl > 0.015 && trailing <= trailBand) {
      exit = true; // bank a winner that has rolled over from its peak
    } else if (heldBars >= TIME_STOP_BARS && (scored.get(symbol)?.score ?? 0) < 0) {
      exit = true; // stale and no longer trending: free the slot
    }
    if (exit) {
      orders.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      if (cool) cooldownUntil.set(symbol, seq + COOLDOWN_BARS);
      entrySeq.delete(symbol);
      peakClose.delete(symbol);
      trimmed.delete(symbol);
      continue;
    }
    // Take-profit trim: halve a position up strongly so one reversal cannot erase the trade.
    if (pnl >= 0.12 && !trimmed.has(symbol) && p.qty > 2n) {
      orders.push({ side: 'sell', symbol, qty: p.qty / 2n, max_slippage_bps: SELL_SLIPPAGE_BPS });
      trimmed.add(symbol);
    }
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    if (state.warmingUp) {
      for (const bar of batch.bars) record(bar.symbol, bar);
      return [];
    }
    for (const bar of batch.bars) record(bar.symbol, bar);
    // Track first appearance of each position for holding-period rules.
    for (const symbol of state.positions.keys()) {
      if (!entrySeq.has(symbol)) entrySeq.set(symbol, batch.seq);
    }

    // Probe basket on the first tradable bar: diversified participation before signals exist.
    if (!probePlaced && state.positions.size === 0) {
      const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
      if (priced.length > 0) {
        probePlaced = true;
        const each = PROBE_GROSS / priced.length;
        const targets = new Map(priced.map((s) => [s, each]));
        const orders: OrderInput[] = [];
        buysToward(state, targets, orders);
        return orders;
      }
      return [];
    }

    // Buys deferred from a rebalance whose sells filled at this bar's open.
    if (pendingBuys) {
      const targets = pendingBuys;
      pendingBuys = null;
      const orders: OrderInput[] = [];
      buysToward(state, targets, orders, 0.65);
      if (orders.length > 0) return orders;
    }

    const exits = riskExits(state, batch.seq);
    if (exits.length > 0) return exits;

    const isRebalance =
      batch.seq >= FIRST_REBALANCE && (batch.seq - FIRST_REBALANCE) % REBALANCE_EVERY === 0;
    if (!isRebalance) return [];

    const targets = targetWeights(state, batch.seq);
    const orders: OrderInput[] = [];
    const sold = sellsToward(state, targets, orders);
    if (sold) {
      // Sell proceeds land at the next open and cannot fund buys in this reply.
      pendingBuys = targets;
      return orders;
    }
    buysToward(state, targets, orders, 0.65);
    return orders;
  },
});

function record(symbol: string, bar: { c: string; h: string; l: string }): void {
  const close = Number(BigInt(bar.c));
  if (!(close > 0)) return;
  const s = series.get(symbol) ?? { closes: [], ranges: [] };
  s.closes.push(close);
  const high = Number(BigInt(bar.h));
  const low = Number(BigInt(bar.l));
  s.ranges.push(close > 0 ? (high - low) / close : 0);
  if (s.closes.length > 96) {
    s.closes.shift();
    s.ranges.shift();
  }
  series.set(symbol, s);
}
