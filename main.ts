// SPDX-License-Identifier: MIT
// Solana 1H Bar Paper Sprint bot (paper money only, deterministic, no network).
//
// Strategy, shaped for a 72-bar final window that does not exist yet when
// entries close, against an equal-weight buy-and-hold baseline:
//   1. Enter immediately in two tranches (half at the first tradable bar,
//      half at the next) equal-weight across the universe, so the bot never
//      sits in cash while the baseline is invested, and entry impact is
//      split across two opens.
//   2. Every 24 bars from bar 12, rotate to the top 5 symbols by a
//      volatility-adjusted blend of 4/8/16/32-bar momentum with a small
//      mean-reversion tilt and a retention bonus for held names (turnover
//      is expensive: fee + slippage + pool impact on every rotation).
//   3. Scale total exposure between 60% and 100% with a market gate
//      (median 12-bar momentum and breadth), so downtrends are ridden
//      lighter than the baseline while uptrends stay near fully invested.
//   4. Only trade outside a 5%-of-equity band around target weights;
//      sells go first and buys follow on the next bar, because a sell's
//      proceeds never fund a buy in the same reply.
//   5. Drawdown circuit breakers: at 12% peak-to-trough, cut holdings to
//      40% of current weights and cap later exposure at 50%; at 18%, cut
//      to 15% and cap at 30%. This guards the 25% max-drawdown guardrail.
// With a warm-up of 12+ bars the bot skips the tranches and goes straight
// to the scored target on the first tradable bar.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const TOP_N = 5;
const FIRST_REBALANCE = 12;
const REBALANCE_EVERY = 24;
const BAND = 0.05; // fraction of equity
const GATE_FLOOR = 0.6;
const RETENTION_BONUS = 0.8;
const MAX_SLIPPAGE_BPS = 10_000;

/** Close history per symbol, oldest first, in USDC per unit. */
const history = new Map<string, number[]>();
/** Target weights whose buys wait for the next bar (after sells fill). */
let pendingBuys: Map<string, number> | null = null;
let peakEquity = 0;
let breakerStage = 0;
let exposureCap = 1;

function closes(state: BarsState, symbol: string): number[] {
  return history.get(symbol) ?? [];
}

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let e = values[0] ?? 0;
  for (const v of values) e = v * k + e * (1 - k);
  return e;
}

/** Hourly log-return volatility over the last `period` bars. */
function volatility(values: number[], period: number): number {
  const rets: number[] = [];
  for (let i = Math.max(1, values.length - period); i < values.length; i++) {
    const prev = values[i - 1]!;
    const cur = values[i]!;
    if (prev > 0 && cur > 0) rets.push(Math.log(cur / prev));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return Math.sqrt(variance);
}

function score(state: BarsState, symbol: string): number {
  const c = closes(state, symbol);
  const age = c.length - 1;
  const parts: number[] = [];
  for (const look of [4, 8, 16, 32]) {
    if (age >= look) parts.push((c[age]! / c[age - look]! - 1) / Math.sqrt(look / 8));
  }
  let s = parts.length > 0 ? parts.reduce((a, b) => a + b, 0) / parts.length : 0;
  const denom = volatility(c, 24) * 8 + 0.004;
  s /= denom;
  if (c.length >= 12 && c[age]! < ema(c, Math.min(24, c.length))) s -= 0.5;
  // Small mean-reversion tilt: recent losers bounce often enough to matter.
  if (age >= 6) s += (0.5 * (-(c[age]! / c[age - 6]! - 1)) / denom) * 0.3;
  if ((state.positions.get(symbol)?.qty ?? 0n) > 0n) s += RETENTION_BONUS;
  return s;
}

/** Exposure gate in [GATE_FLOOR, 1] from median 12-bar momentum + breadth. */
function gateExposure(state: BarsState): number {
  const moms: number[] = [];
  for (const { symbol } of state.hello.symbols) {
    const c = closes(state, symbol);
    if (c.length > 12) moms.push(c[c.length - 1]! / c[c.length - 13]! - 1);
  }
  if (moms.length === 0) return 1;
  const sorted = [...moms].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)]!;
  const breadth = moms.filter((m) => m > 0).length / moms.length;
  const f = Math.max(0, Math.min(1, (median + 0.03) / 0.06)) * (0.6 + 0.4 * breadth);
  return GATE_FLOOR + (1 - GATE_FLOOR) * f;
}

function scoredTarget(state: BarsState): Map<string, number> {
  const ranked = state.hello.symbols
    .map((s) => s.symbol)
    .filter((symbol) => state.close(symbol) !== null)
    .sort((a, b) => score(state, b) - score(state, a) || (a < b ? -1 : 1))
    .slice(0, TOP_N);
  const exposure = Math.min(gateExposure(state), exposureCap);
  const target = new Map<string, number>();
  for (const symbol of ranked) target.set(symbol, exposure / ranked.length);
  return target;
}

const QUOTE = 1_000_000; // micro-USDC per USDC

function equityUsd(state: BarsState): number {
  return Number(state.equity) / QUOTE;
}

function positionUsd(state: BarsState, symbol: string): number {
  const qty = state.positions.get(symbol)?.qty ?? 0n;
  return Number(state.value(symbol, qty)) / QUOTE;
}

/** Sell orders bringing every holding down to its target weight (band-aware). */
function sellOrders(state: BarsState, target: Map<string, number>, band: number): OrderInput[] {
  const equity = equityUsd(state);
  const orders: OrderInput[] = [];
  for (const [symbol, position] of state.positions) {
    if (position.qty === 0n) continue;
    const current = positionUsd(state, symbol);
    const wanted = (target.get(symbol) ?? 0) * equity;
    if (current <= wanted + Math.max(1, band * equity) && wanted > 0) continue;
    if (current <= 1) continue;
    const sellUsd = Math.min(current, current - wanted);
    if (sellUsd < 1) continue;
    const fraction = Math.min(1, sellUsd / current);
    const qty = (position.qty * BigInt(Math.round(fraction * 1_000_000))) / 1_000_000n;
    if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return orders;
}

/** Buy orders bringing target symbols up to their weights, cash permitting. */
function buyOrders(state: BarsState, target: Map<string, number>, band: number): OrderInput[] {
  const equity = equityUsd(state);
  const cash = Number(state.cash) / QUOTE;
  const maxWeight = state.hello.caps.max_weight_bps / 10_000;
  const wants: { symbol: string; spend: number }[] = [];
  for (const [symbol, weight] of target) {
    if (state.close(symbol) === null) continue;
    const wanted = Math.min(weight, maxWeight) * equity;
    const current = positionUsd(state, symbol);
    if (wanted > current + Math.max(1, band * equity)) wants.push({ symbol, spend: wanted - current });
  }
  const total = wants.reduce((a, w) => a + w.spend, 0);
  if (total <= 0 || cash < 1) return [];
  const scale = total > cash * 0.999 ? (cash * 0.999) / total : 1;
  const orders: OrderInput[] = [];
  for (const w of wants) {
    const spend = w.spend * scale;
    if (spend < 1) continue;
    orders.push({
      side: 'buy',
      symbol: w.symbol,
      notional_quote_units: BigInt(Math.floor(spend * QUOTE)),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }
  return orders;
}

/** Move toward `target`: sells now, buys next bar if anything was sold. */
function moveToTarget(state: BarsState, target: Map<string, number>, band: number): OrderInput[] {
  const sells = sellOrders(state, target, band);
  if (sells.length > 0) {
    pendingBuys = target;
    return sells;
  }
  return buyOrders(state, target, band);
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol, price_scale } of state.hello.symbols) {
      const close = state.close(symbol);
      const list = history.get(symbol) ?? [];
      if (close !== null) list.push(Number(close) / 10 ** price_scale);
      history.set(symbol, list);
    }
    if (state.warmingUp) return [];

    const age = batch.seq - state.warmupBars;
    const equity = equityUsd(state);
    if (peakEquity === 0) peakEquity = equity;
    peakEquity = Math.max(peakEquity, equity);
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    // Circuit breakers fire once per stage, ahead of any scheduled trade.
    if (breakerStage === 0 && drawdown >= 0.12 && age > 2) {
      breakerStage = 1;
      exposureCap = 0.5;
      const target = new Map<string, number>();
      for (const symbol of state.positions.keys()) {
        target.set(symbol, (positionUsd(state, symbol) / equity) * 0.4);
      }
      pendingBuys = null;
      return sellOrders(state, target, 0);
    }
    if (breakerStage === 1 && drawdown >= 0.18) {
      breakerStage = 2;
      exposureCap = 0.3;
      const target = new Map<string, number>();
      for (const symbol of state.positions.keys()) {
        target.set(symbol, (positionUsd(state, symbol) / equity) * 0.15);
      }
      pendingBuys = null;
      return sellOrders(state, target, 0);
    }

    if (pendingBuys !== null) {
      const target = pendingBuys;
      pendingBuys = null;
      return buyOrders(state, target, BAND);
    }

    const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
    if (priced.length === 0) return [];

    // With enough warm-up history, go straight to the scored target.
    if (state.warmupBars >= FIRST_REBALANCE) {
      if (age % REBALANCE_EVERY === 0) return moveToTarget(state, scoredTarget(state), BAND);
      return [];
    }
    // Two-tranche equal-weight entry, then scored rotations.
    if (age === 0 || age === 1) {
      const fraction = age === 0 ? 0.5 : 1;
      const target = new Map(priced.map((s) => [s, fraction / priced.length]));
      return buyOrders(state, target, 0);
    }
    if (age >= FIRST_REBALANCE && (age - FIRST_REBALANCE) % REBALANCE_EVERY === 0) {
      return moveToTarget(state, scoredTarget(state), BAND);
    }
    return [];
  },
});
