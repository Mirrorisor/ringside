/**
 * VOLATILITY RISK OVERLAY for PAPER markets (prototype; the on-chain program is NOT changed, docs/vol-risk.md is the porting spec).
 *
 * When a coin moves fast the vault is exposed to shorts whose liquidation price is jumped inside one minute (bad debt) and to a
 * one-sided book that cannot be hedged. This module turns the recent mark history into a risk LEVEL 0-3 and the level into a
 * `RiskOverride` that the engine honours on OPENS and INCREASES only (engine.ts `PriceView.risk`): smaller caps, lower max leverage,
 * an open-fee surcharge, a higher maintenance floor for the new position and an earlier ADL clear. Closes, reduces, liquidations and
 * ADL are never blocked or charged.
 *
 * Pure and deterministic: no clock, no I/O, no randomness. Prices are Q64 bigints; every threshold test is an exact integer
 * comparison (ratios, never logarithms), the EWMA is fixed point. Floats are used only for the human text (`reasons`, `*Pct`).
 *
 * Inputs: `closes`, the 1-minute closes of the market's mark, oldest first, one per minute, forward-filled over gaps, the LAST one being
 * the live price of the current minute (so nothing after "now" is ever read: no look-ahead); the pool's age in minutes; the tier.
 *
 * Measures at minute t (all on `closes`):
 *   move15 / move60  the largest |ln(p_t / p_{t-k})| for k = 1..15 / 1..60, tested against a threshold T (a percent) as the exact
 *                    ratio test  p_t > (1+T) * min(window)  or  max(window) > (1+T) * p_t   (so "+20%" up or -16.7% down)
 *   ewma1m           EWMA of the 1-minute absolute log returns over the last 60 returns, half-life 10 minutes (alpha 4389/65536), seeded with the first return
 *
 * Raw level from the moves (pools; Solana external pools and Ringside markets):
 *   L1 move60 > 20% or ewma1m > 1.5%      L2 move60 > 50% or move15 > 25%      L3 move60 > 100% or move15 > 50%
 * Hyperliquid majors (tier 3): only on extreme moves, L2 move60 > 15%, L3 move60 > 30%; no age rule, no ewma rule.
 * Pool age (first seen) is a floor, not a move: younger than 24 h is at least L1, younger than 2 h at least L2 (pools only).
 *
 * Hysteresis: the level from MOVES rises at once and falls only after HOLD_MIN (30) minutes in a row in which the raw move level was below it:
 * level_t = max(raw move level over the 30 minutes t-29..t). Equivalent to "each level is held until 30 calm minutes have passed". The
 * age floor is applied on top, un-held (it must end exactly when the pool turns 2 h / 24 h old).
 */
import { BPS, FUNDING_MAX_PER_HOUR, mulBps } from "../perps/math.js";
import { paperTierParams, TIER_MAJORS } from "./tiers.js";
import type { LpCap, RiskOverride } from "./engine.js";

export type RiskLevel = 0 | 1 | 2 | 3;
export type RiskKind = "pool" | "majors";
export const HOLD_MIN = 30;
export const WINDOW15 = 15, WINDOW60 = 60, EWMA_RETURNS = 60;
/** The closes a caller has to supply: the EWMA's 60 returns plus the 30-minute hold look-back of the moves. */
export const HISTORY_MIN = WINDOW60 + HOLD_MIN + 1;
/** alpha = 1 - 2^(-1/10) = 0.06699 in 1/65536 (half-life 10 minutes). */
const EWMA_ALPHA_Q16 = 4389n;
const PPM = 1_000_000n;

/** Thresholds in percent of price (a +T% rise or the equal log move down). Documented in docs/vol-risk.md. */
export const POOL_THRESHOLDS = { l1Move60Pct: 20, l1EwmaPpm: 15_000n, l2Move60Pct: 50, l2Move15Pct: 25, l3Move60Pct: 100, l3Move15Pct: 50, newPoolL1Min: 24 * 60, newPoolL2Min: 2 * 60 } as const;
export const MAJORS_THRESHOLDS = { l2Move60Pct: 15, l3Move60Pct: 30 } as const;

export const RISK_LABELS = ["Normal", "Elevated", "Volatile", "Extreme"] as const;

/** Per-level parameters. `capBps` scales oiCap/sideCap/accountCap/skewCap; the rest are as in `RiskOverride`. */
interface LevelRow { capBps: bigint; maxLeverageCap: bigint; feeSurchargeBps: bigint; maintenanceAddBps: bigint; adlClearBps: bigint; fundingMult: bigint; fundingMaxPerHour: bigint }
const LP_CAP_CLEAR_BPS = 8_000n; // engine.ts LP_CAP_CLEAR_BPS
const ADL_CLEAR_DEFAULT = 8_000n; // engine.ts ADL_CLEAR_BPS; repeated here so this module has no runtime import of the engine
export const POOL_LEVELS: readonly LevelRow[] = [
  { capBps: 10_000n, maxLeverageCap: 1_000n, feeSurchargeBps: 0n, maintenanceAddBps: 0n, adlClearBps: ADL_CLEAR_DEFAULT, fundingMult: 1n, fundingMaxPerHour: FUNDING_MAX_PER_HOUR },
  { capBps: 6_000n, maxLeverageCap: 5n, feeSurchargeBps: 10n, maintenanceAddBps: 100n, adlClearBps: ADL_CLEAR_DEFAULT, fundingMult: 3n, fundingMaxPerHour: 6_000_000_000n },
  { capBps: 3_500n, maxLeverageCap: 3n, feeSurchargeBps: 30n, maintenanceAddBps: 250n, adlClearBps: ADL_CLEAR_DEFAULT, fundingMult: 8n, fundingMaxPerHour: 8_000_000_000n },
  { capBps: 1_500n, maxLeverageCap: 2n, feeSurchargeBps: 75n, maintenanceAddBps: 500n, adlClearBps: 6_000n, fundingMult: 20n, fundingMaxPerHour: 10_000_000_000n },
];
/** Hyperliquid majors: the same structure, milder (L1 does not exist for them). */
export const MAJORS_LEVELS: readonly LevelRow[] = [
  POOL_LEVELS[0],
  POOL_LEVELS[0],
  { capBps: 8_000n, maxLeverageCap: 10n, feeSurchargeBps: 5n, maintenanceAddBps: 50n, adlClearBps: ADL_CLEAR_DEFAULT, fundingMult: 3n, fundingMaxPerHour: 6_000_000_000n },
  { capBps: 5_000n, maxLeverageCap: 5n, feeSurchargeBps: 15n, maintenanceAddBps: 150n, adlClearBps: 7_000n, fundingMult: 6n, fundingMaxPerHour: 8_000_000_000n },
];

/** The engine override for `level` on a market of `tier`, or undefined at level 0 (the default path). */
export function riskOverride(level: RiskLevel, kind: RiskKind, tier: number): RiskOverride | undefined {
  if (level === 0) return undefined;
  const row = (kind === "majors" ? MAJORS_LEVELS : POOL_LEVELS)[level];
  const tp = paperTierParams(tier);
  const lev = tp.maxLeverage < row.maxLeverageCap ? tp.maxLeverage : row.maxLeverageCap;
  return { level, capBps: row.capBps, maxLeverage: lev, feeSurchargeBps: row.feeSurchargeBps, maintenanceFloorBps: tp.maintenanceBps + row.maintenanceAddBps, adlClearBps: row.adlClearBps, fundingMult: row.fundingMult, fundingMaxPerHour: row.fundingMaxPerHour };
}
/**
 * LP exposure cap per level (share of the LP value, bps): the LP's unrealised loss on ONE market may reach this before the market's crowded side goes
 * reduce-only and is ADL'd (engine.ts `checkLpCap`). Defaults: 8% at L0-L1, 5% at L2-L3 (pools); Hyperliquid majors 8% at L0-L2, 5% at L3 (their L2 is mild).
 * `low` / `high` override the two values; 0 turns the cap off.
 */
export const LP_CAP_DEFAULT = { low: 800, high: 500 } as const;
export interface LpCapConfig { low: number; high: number }
export function lpCapFor(level: RiskLevel, kind: RiskKind, cfg: LpCapConfig = LP_CAP_DEFAULT): LpCap | undefined {
  const highFrom = kind === "majors" ? 3 : 2;
  const bps = level >= highFrom ? cfg.high : cfg.low;
  return bps > 0 ? { capBps: BigInt(Math.round(bps)), clearBps: LP_CAP_CLEAR_BPS } : undefined;
}
/** Funding display for a level: the multiplier and the per-hour cap (percent of notional) the overlay applies (L0 = 1x, 0.5%/h). */
export function fundingParams(level: RiskLevel, kind: RiskKind): { mult: number; maxPerHourPct: number } {
  const row = (kind === "majors" ? MAJORS_LEVELS : POOL_LEVELS)[level];
  return { mult: Number(row.fundingMult), maxPerHourPct: Number(row.fundingMaxPerHour) / 1e10 };
}
/** The view the engine prices from: `view` with the assessment's override and LP cap (nothing at level 0 without a cap). */
export const viewWithRisk = <V extends object>(view: V, a: RiskAssessment | null | undefined): V => (a ? { ...view, ...(a.override ? { risk: a.override } : {}), ...(a.lpCap ? { lpCap: a.lpCap } : {}) } : view);

/** Which rule set a tier uses: Hyperliquid majors (tier 3) or pools. */
export const kindOfTier = (tier: number): RiskKind => (tier === TIER_MAJORS ? "majors" : "pool");

// ---- measures ----------------------------------------------------------------------------------------------------------
/** Window extremes of closes[idx-w .. idx-1] (clipped at 0). Null when idx = 0. */
function extremes(closes: bigint[], idx: number, w: number): [bigint, bigint] | null {
  const from = Math.max(0, idx - w);
  if (from >= idx) return null;
  let lo = closes[from], hi = closes[from];
  for (let j = from + 1; j < idx; j++) { const c = closes[j]; if (c < lo) lo = c; else if (c > hi) hi = c; }
  return [lo, hi];
}
/** Exact test: |ln(p / p_ref)| > ln(1 + T%) for some p_ref in the window. */
function exceeds(cur: bigint, ex: [bigint, bigint] | null, tPct: number): boolean {
  if (!ex) return false;
  const t = BigInt(Math.round(tPct * 100)); // percent -> bps
  return cur * BPS > ex[0] * (BPS + t) || ex[1] * BPS > cur * (BPS + t);
}
/** Signed percent move of the larger of the two log moves in the window (display only): +64 means up 64% from the window low, -39 down 39% from the high. */
function movePct(cur: bigint, ex: [bigint, bigint] | null): number {
  if (!ex) return 0;
  const up = Number(cur) / Number(ex[0]) - 1, down = 1 - Number(cur) / Number(ex[1]);
  // compare in log terms so up and down are on one scale
  const lu = Math.log1p(up), ld = -Math.log1p(-down);
  return lu >= ld ? up * 100 : -down * 100;
}
/** EWMA of the 1-minute absolute log returns (ppm) over the last EWMA_RETURNS returns ending at idx. |ln(b/a)| ~ 2|b-a|/(a+b) (error < 1e-3 relative at 5% moves; exact enough for a 1.5% threshold). */
export function ewmaPpm(closes: bigint[], idx: number): bigint {
  const from = Math.max(1, idx - EWMA_RETURNS + 1);
  let e = 0n, first = true;
  for (let j = from; j <= idx; j++) {
    const a = closes[j - 1], b = closes[j];
    const d = a > b ? a - b : b - a;
    const r = (2n * d * PPM) / (a + b);
    if (first) { e = r; first = false; } else e += ((r - e) * EWMA_ALPHA_Q16) / 65_536n;
  }
  return e;
}

export interface RawMoves { level: RiskLevel; move15Pct: number; move60Pct: number; ewmaPct: number; hit15: RiskLevel; hit60: RiskLevel; hitEwma: boolean }
/** The level the moves alone give at `idx` (no age, no hysteresis). */
export function rawMoves(closes: bigint[], idx: number, kind: RiskKind): RawMoves {
  const cur = closes[idx];
  const e60 = extremes(closes, idx, WINDOW60), e15 = extremes(closes, idx, WINDOW15);
  let hit60: RiskLevel = 0, hit15: RiskLevel = 0, hitEwma = false, ew = 0n;
  if (kind === "majors") {
    hit60 = exceeds(cur, e60, MAJORS_THRESHOLDS.l3Move60Pct) ? 3 : exceeds(cur, e60, MAJORS_THRESHOLDS.l2Move60Pct) ? 2 : 0;
  } else {
    const T = POOL_THRESHOLDS;
    hit60 = exceeds(cur, e60, T.l3Move60Pct) ? 3 : exceeds(cur, e60, T.l2Move60Pct) ? 2 : exceeds(cur, e60, T.l1Move60Pct) ? 1 : 0;
    hit15 = exceeds(cur, e15, T.l3Move15Pct) ? 3 : exceeds(cur, e15, T.l2Move15Pct) ? 2 : 0;
    ew = idx >= 1 ? ewmaPpm(closes, idx) : 0n;
    hitEwma = ew > T.l1EwmaPpm;
  }
  const level = Math.max(hit60, hit15, hitEwma ? 1 : 0) as RiskLevel;
  return { level, move15Pct: movePct(cur, e15), move60Pct: movePct(cur, e60), ewmaPct: Number(ew) / 10_000, hit15, hit60, hitEwma };
}
/** The age floor of a pool, minutes since first seen (null = unknown: no floor). */
export function ageFloor(ageMin: number | null, kind: RiskKind): RiskLevel {
  if (kind === "majors" || ageMin === null) return 0;
  return ageMin < POOL_THRESHOLDS.newPoolL2Min ? 2 : ageMin < POOL_THRESHOLDS.newPoolL1Min ? 1 : 0;
}

// ---- assessment --------------------------------------------------------------------------------------------------------
export interface RiskInput {
  /** 1-minute closes (Q64 > 0), oldest first, the last being the live price of the current minute. At least HISTORY_MIN for full fidelity; shorter is fine. */
  closes: bigint[];
  /** Minutes since the pool was first seen (null: unknown, no age floor). Always null for majors. */
  ageMin: number | null;
  tier: number;
  /** LP exposure cap shares (bps) by level; default LP_CAP_DEFAULT. */
  lpCap?: LpCapConfig;
}
export interface RiskAssessment {
  level: RiskLevel; label: string; kind: RiskKind;
  /** Level of the moves right now, before the 30-minute hold and the age floor. */
  rawLevel: RiskLevel;
  reasons: string[];
  move15Pct: number; move60Pct: number; ewmaPct: number; ageMin: number | null;
  /** Minutes the hold will keep the level if nothing worse happens (0 when not being held). */
  holdLeftMin: number;
  override: RiskOverride | undefined;
  /** The LP exposure cap for the level (undefined when switched off). */
  lpCap: LpCap | undefined;
  /** Funding multiplier and per-hour cap (percent) at this level. */
  fundingMult: number; fundingMaxPerHourPct: number;
  /** Summary of the override for display: max leverage, fee surcharge in bps, cap in bps. */
  maxLeverage: number | null; feeSurchargeBps: number; capBps: number;
}

const fmtPctSigned = (p: number) => `${p >= 0 ? "+" : "−"}${Math.abs(p) >= 100 ? Math.round(Math.abs(p)) : Math.abs(p) >= 10 ? Math.round(Math.abs(p)) : Math.abs(p).toFixed(1)}%`;
const fmtAge = (m: number) => (m < 60 ? `${Math.max(0, Math.floor(m))} min` : m < 48 * 60 ? `${Math.floor(m / 60)} h ${Math.floor(m % 60)} min`.replace(/ 0 min$/, "") : `${Math.floor(m / 1440)} d`);

/** Builds the full assessment from the per-minute move levels (`moveLevels[k]` = raw move level at minute t-k, k = 0..HOLD_MIN-1, k = 0 the live one). */
function finish(input: RiskInput, now: RawMoves, moveLevels: RiskLevel[]): RiskAssessment {
  const kind = kindOfTier(input.tier);
  const held = moveLevels.reduce<RiskLevel>((m, l) => (l > m ? l : m), 0);
  const floor = ageFloor(input.ageMin, kind);
  const level = (held > floor ? held : floor) as RiskLevel;
  // How long the hold has left: the minutes until the newest minute at the held level is HOLD_MIN old.
  let holdLeftMin = 0;
  if (held > now.level) { const k = moveLevels.findIndex((l) => l >= held); holdLeftMin = Math.max(0, HOLD_MIN - k); }
  const reasons: string[] = [];
  if (level > 0) {
    if (kind === "majors") {
      if (now.hit60 > 0) reasons.push(`${fmtPctSigned(now.move60Pct)} in the last hour`);
    } else {
      if (now.hit60 > 0) reasons.push(`${fmtPctSigned(now.move60Pct)} in the last hour`);
      if (now.hit15 > 0) reasons.push(`${fmtPctSigned(now.move15Pct)} in the last 15 min`);
      if (now.hitEwma) reasons.push(`fast price swings: ${now.ewmaPct.toFixed(1)}% a minute on average`);
    }
    if (held > now.level && held >= floor) reasons.push(`a fast move in the last ${HOLD_MIN} min; stays until ${HOLD_MIN} calm minutes pass (~${holdLeftMin} min left)`);
    if (floor > 0 && input.ageMin !== null) reasons.push(`pool is ${fmtAge(input.ageMin)} old (new pools are at level ${floor} or more until ${floor === 2 ? "2 h" : "24 h"} old)`);
  }
  const ov = riskOverride(level, kind, input.tier);
  return {
    level, label: RISK_LABELS[level], kind, rawLevel: now.level, reasons, move15Pct: now.move15Pct, move60Pct: now.move60Pct, ewmaPct: now.ewmaPct, ageMin: input.ageMin, holdLeftMin,
    override: ov, lpCap: lpCapFor(level, kind, input.lpCap), ...((f) => ({ fundingMult: f.mult, fundingMaxPerHourPct: f.maxPerHourPct }))(fundingParams(level, kind)), maxLeverage: ov ? Number(ov.maxLeverage) : null, feeSurchargeBps: ov ? Number(ov.feeSurchargeBps) : 0, capBps: ov ? Number(ov.capBps) : 10_000,
  };
}

/** Pure assessment, recomputing the 31 minute-levels every call. Correct but slower than `RiskTracker`, which caches the finished minutes. */
export function assessRisk(input: RiskInput): RiskAssessment {
  const { closes } = input, kind = kindOfTier(input.tier), last = closes.length - 1;
  if (last < 0) return finish(input, { level: 0, move15Pct: 0, move60Pct: 0, ewmaPct: 0, hit15: 0, hit60: 0, hitEwma: false }, [0]);
  const levels: RiskLevel[] = [];
  let now: RawMoves | null = null;
  for (let k = 0; k < HOLD_MIN && last - k >= 0; k++) {
    const r = rawMoves(closes, last - k, kind);
    if (k === 0) now = r;
    levels.push(r.level);
  }
  return finish(input, now!, levels);
}

/**
 * The same result as `assessRisk`, with the finished minutes' move levels cached per key (a market) so a call costs one minute's maths.
 * `nowMin` is the current unix minute: the cache is only valid for the minutes it was computed for, and the current minute (whose close is
 * still moving) is never cached. Deterministic for a given sequence of calls; feed the same closes and the result equals `assessRisk`.
 */
export class RiskTracker {
  private cache = new Map<string, { kind: RiskKind; levels: Map<number, RiskLevel> }>();
  assess(key: string, nowMin: number, input: RiskInput): RiskAssessment {
    const { closes } = input, kind = kindOfTier(input.tier), last = closes.length - 1;
    if (last < 0) return assessRisk(input);
    let e = this.cache.get(key);
    if (!e || e.kind !== kind) { e = { kind, levels: new Map() }; this.cache.set(key, e); }
    const now = rawMoves(closes, last, kind);
    const levels: RiskLevel[] = [now.level];
    for (let k = 1; k < HOLD_MIN && last - k >= 0; k++) {
      const m = nowMin - k;
      let l = e.levels.get(m);
      if (l === undefined) { l = rawMoves(closes, last - k, kind).level; e.levels.set(m, l); }
      levels.push(l);
    }
    for (const m of e.levels.keys()) if (m < nowMin - HOLD_MIN) e.levels.delete(m);
    return finish(input, now, levels);
  }
  forget(key: string) { this.cache.delete(key); }
}

/** Builds the minute grid (oldest first, forward-filled) of the last `spanMin + 1` minutes ending at `nowMin` from candles `[minute, close]`, ascending; the last element is `live` when given. */
export function gridFromCandles(candles: { min: number; close: bigint }[], nowMin: number, spanMin: number, live?: bigint): bigint[] {
  const from = nowMin - spanMin, out: bigint[] = [];
  let i = 0, last: bigint | null = null;
  while (i < candles.length && candles[i].min < from) { last = candles[i].close; i++; }
  for (let m = from; m <= nowMin; m++) {
    while (i < candles.length && candles[i].min <= m) { last = candles[i].close; i++; }
    if (last !== null) out.push(last);
  }
  if (live !== undefined && live > 0n && out.length) out[out.length - 1] = live;
  else if (live !== undefined && live > 0n) out.push(live);
  return out;
}

/** Fee of an open in base units including the surcharge (what the engine charges): size x (tier fee + surcharge). */
export const openFee = (sizeUsd: bigint, tier: number, risk?: RiskOverride): bigint => mulBps(sizeUsd, paperTierParams(tier).feeBps + (risk?.feeSurchargeBps ?? 0n));
