/**
 * Memecoin backtest: replays minute candles through the PAPER perps engine (./engine.ts, which mirrors the on-chain program) with a
 * fresh vault per coin and a handful of simple trader strategies. Pure and deterministic given the data and `seed`: no I/O, no clock.
 * scripts/memecoin-backtest.ts is the CLI; test/memecoin-backtest.test.mjs checks the invariants.
 *
 * How the engine is fed (same spirit as prices.ts `poolView`):
 *   spot       the minute's close.
 *   twap       mean of the last 5 minute closes (the program's pool TWAP is 300 s). While the pool has no full window of history
 *              (the first 5 minutes) or its newest real observation (a minute that had a candle) is older than 300 s, the view is
 *              `warming`: opens are refused and the TWAP holds its last good value (the very first close before any).
 *   solReserve the pool's SOL, in lamports. The dataset has one number (at fetch time); `reserveModel: "sqrt"` (default) scales it with
 *              sqrt(price / last price), what a constant-product pool does with no flows; "flat" keeps it constant.
 *   clock      150 slots per minute, ts = the minute's unix time (so the 750-slot band window = 5 minutes).
 *   market     createMarket + graduateMarket at the first candle (tier 1 by default), the band anchor starts at the first close.
 * Each minute: refresh the vault's SOL price, crankMarket, liquidate what is under maintenance, ADL while in ADL mode (all as
 * service.ts `crankMarket` does), measure openRoom for a fresh account, then each trader exits or enters.
 *
 * Limits of the replay (all optimistic for traders unless noted): only closes are used, so intra-minute wicks never liquidate anyone;
 * fills are at the engine's worst-of(mark, spot) with no pool slippage or latency; the vault is per coin, so budgets are larger than a
 * vault shared by many markets would give; traders' own trades do not move the replayed price.
 */
import * as E from "./engine.js";
import { mulBps } from "./engine.js";
import { validateDataset, type CoinData, type Dataset } from "./memecoin-data.js";
import { RiskTracker, kindOfTier, lpCapFor, fundingParams, LP_CAP_DEFAULT, type LpCapConfig, type RiskLevel } from "./volrisk.js";

export type StrategyName = "momentum" | "dip" | "shorter" | "random" | "holder";
/** The default strategies (the earlier results and tests are built on exactly these four). */
export const STRATEGIES: StrategyName[] = ["momentum", "dip", "shorter", "random"];
/** Opt-in: `holder` opens a long early (minute 30 + 5k for trader k, before any pump) and holds it until the price falls 30% from its peak or 40 h pass: the longs that "ride" a pump. */
export const EXTRA_STRATEGIES: StrategyName[] = ["holder"];

export interface BacktestConfig {
  solUsd: number; vaultUsdc: number; capMult: number; tier: number;
  tradersPerStrategy: number; traderCashUsd: number; traderBudgetUsd: number; leverage: number;
  seed: number; reserveModel: "flat" | "sqrt"; slotsPerMinute: number; strategies: StrategyName[];
  /** The volatility risk overlay (volrisk.ts) on the replay, fed exactly as the live service feeds it (only data up to the current minute). Default true. */
  volRisk: boolean;
  /** Where a pool's age starts for the overlay's new-pool rule: "auto" (default) = at its first candle when that is later than the dataset's first candle (a pool born inside the window), else unknown/old; "fresh" = every coin at its first candle; "old" = never new. */
  poolAge: "auto" | "fresh" | "old";
  /** Risk-scaled funding (engine `fundingRate`: the skew rate x the level's multiplier, raised per-hour cap). Only with `volRisk` on (it needs the levels). Default true. */
  volFunding: boolean;
  /** Per-market LP exposure cap shares in bps (engine `checkLpCap`): `low` at L0-L1, `high` at L2-L3; 0 = off. Only with `volRisk` on. Default 800 / 500. */
  lpCap: LpCapConfig;
}
export const defaultConfig = (): BacktestConfig => ({
  solUsd: 150, vaultUsdc: 100_000, capMult: 1, tier: 1, tradersPerStrategy: 3, traderCashUsd: 50_000, traderBudgetUsd: 5_000, leverage: 3,
  seed: 1, reserveModel: "sqrt", slotsPerMinute: 150, strategies: [...STRATEGIES], volRisk: true, poolAge: "auto", volFunding: true, lpCap: { ...LP_CAP_DEFAULT },
});

// ---- deterministic randomness -----------------------------------------------------------------------------------------
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const gauss = (r: () => number) => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
const hash = (...n: number[]) => n.reduce((h, x) => Math.imul(h ^ (x + 0x9e3779b9), 0x85ebca6b) >>> 0, 0x1234567);

/** Pump-and-dump style series: GBM with jumps, a pump of 3-30x over 20-120 minutes, then a bleed to 5-30% of the peak. Some coins trade thinly (minutes without a candle). */
export function syntheticDataset(n: number, seed = 1, hours = 72): Dataset {
  const r = mulberry32(seed);
  const coins: CoinData[] = [];
  const t0 = 1_800_000_000 - hours * 3600;
  for (let k = 0; k < n; k++) {
    let p = 2.8e-8 * Math.exp(gauss(r) * 0.3);
    const pumpAt = Math.floor(20 + r() * 300), pumpLen = Math.floor(20 + r() * 100), mult = 3 + r() * 27;
    const dumpTo = 0.05 + r() * 0.25, dumpLen = Math.floor(60 + r() * 600), thin = r() < 0.4 ? 0.1 + r() * 0.3 : 0;
    const sigma = 0.008 + r() * 0.02, candles: CoinData["candles"] = [];
    let peakSeen = p;
    for (let i = 0; i < hours * 60; i++) {
      let drift = 0;
      if (i >= pumpAt && i < pumpAt + pumpLen) drift = Math.log(mult) / pumpLen;
      else if (i >= pumpAt + pumpLen && i < pumpAt + pumpLen + dumpLen) drift = Math.log(dumpTo) / dumpLen;
      let ret = drift + sigma * gauss(r) - sigma * sigma / 2;
      if (r() < 0.004) ret += (r() < 0.5 ? -1 : 1) * (0.1 + r() * 0.2);
      const o = p;
      p = Math.max(p * Math.exp(ret), 1e-12);
      peakSeen = Math.max(peakSeen, p);
      if (thin && r() < thin) continue;
      const hi = Math.max(o, p) * (1 + Math.abs(gauss(r)) * sigma / 2), lo = Math.min(o, p) * (1 - Math.abs(gauss(r)) * sigma / 2);
      candles.push([t0 + i * 60, o, hi, Math.max(lo, 1e-12), p, 1_000 + r() * 20_000]);
    }
    coins.push({ pool: `SYN${k}`.padEnd(8, "x"), mint: `SYNMINT${k}`, symbol: `SYN${k}`, dex: "synthetic", quote: "SOL", reserveSol: 40 + Math.exp(gauss(r) * 0.8 + 5), candles });
  }
  return validateDataset({ version: 1, source: "synthetic", fetchedAt: new Date(1_800_000_000_000).toISOString(), solUsd: null, coins });
}

/**
 * Deterministic scenario for the volatility overlay: `pumps` parabolic coins (x10 and x20 inside 3-6 hours, an accelerating ramp with violent
 * minutes at the top, then a crash to 10-30% of the peak within an hour or two) among `normals` ordinary coins (about 0.4% a minute, no trend,
 * the odd 3-6% jump). Every coin trades every minute; pools are older than the window (so the new-pool rule plays no part).
 */
export function parabolicDataset(seed = 1, hours = 72, pumps = 4, normals = 8): Dataset {
  const r = mulberry32(seed), coins: CoinData[] = [], t0 = 1_800_000_000 - hours * 3600, n = hours * 60;
  const mk = (k: number, kind: "pump" | "normal", mult: number): CoinData => {
    let p = 3e-8 * Math.exp(gauss(r) * 0.3);
    const pumpAt = 24 * 60 + Math.floor(r() * 12 * 60), pumpLen = Math.floor((3 + r() * 3) * 60), crashLen = Math.floor(60 + r() * 60), crashTo = 0.1 + r() * 0.2;
    const sigma = kind === "pump" ? 0.004 : 0.003 + r() * 0.002, candles: CoinData["candles"] = [];
    for (let i = 0; i < n; i++) {
      let drift = 0, sig = sigma;
      if (kind === "pump") {
        if (i >= pumpAt && i < pumpAt + pumpLen) { const u = (i - pumpAt) / pumpLen; drift = (Math.log(mult) * 3 * u * u) / pumpLen; sig = sigma + 0.03 * u * u; } // accelerating: x^2 ramp
        else if (i >= pumpAt + pumpLen && i < pumpAt + pumpLen + crashLen) { drift = Math.log(crashTo) / crashLen; sig = 0.03; }
      }
      let ret = drift + sig * gauss(r) - sig * sig / 2;
      if (kind === "normal" && r() < 0.002) ret += (r() < 0.5 ? -1 : 1) * (0.03 + r() * 0.03);
      if (kind === "pump" && i >= pumpAt + pumpLen * 0.6 && i < pumpAt + pumpLen && r() < 0.03) ret += 0.04 + r() * 0.08; // violent minutes at the top
      const o = p;
      p = Math.max(p * Math.exp(ret), 1e-12);
      const hi = Math.max(o, p) * (1 + Math.abs(gauss(r)) * sig / 2), lo = Math.min(o, p) * (1 - Math.abs(gauss(r)) * sig / 2);
      candles.push([t0 + i * 60, o, hi, Math.max(lo, 1e-12), p, 5_000 + r() * 20_000]);
    }
    const sym = kind === "pump" ? `PUMP${mult}x${k}` : `NORM${k}`;
    return { pool: sym.padEnd(8, "x"), mint: `PARMINT${k}`, symbol: sym, dex: "synthetic", quote: "SOL", reserveSol: 600 + r() * 600, candles };
  };
  for (let k = 0; k < pumps; k++) coins.push(mk(k, "pump", k % 2 === 0 ? 10 : 20));
  for (let k = 0; k < normals; k++) coins.push(mk(pumps + k, "normal", 1));
  return validateDataset({ version: 1, source: "synthetic-parabolic", fetchedAt: new Date(1_800_000_000_000).toISOString(), solUsd: null, coins });
}

/**
 * The "Grok AI" shape: ONE deep pool (65,775 SOL), calm for 24 h, then a x6.2 climb over 7 hours (a smooth, slightly accelerating trend with ordinary minute noise, no
 * crash: the damage is longs opened BEFORE the pump riding it) and 3 h of plateau. Pair with the `holder` strategy.
 */
export function grokDataset(seed = 1, mult = 6.2, pumpHours = 7): Dataset {
  const r = mulberry32(seed), t0 = 1_800_000_000 - 36 * 3600, n = 36 * 60, pumpAt = 24 * 60, pumpLen = pumpHours * 60, p0 = 4e-8;
  let p = p0;
  const raw: [number, number, number, number][] = [];
  for (let i = 0; i < n; i++) {
    let drift = 0;
    if (i >= pumpAt && i < pumpAt + pumpLen) { const u = (i - pumpAt) / pumpLen; drift = (Math.log(mult) * 1.5 * Math.sqrt(u)) / pumpLen; } // d/du u^1.5 = 1.5 sqrt(u)
    const sig = i >= pumpAt && i < pumpAt + pumpLen ? 0.006 : 0.002;
    const ret = drift + sig * gauss(r) - (sig * sig) / 2, o = p;
    p = Math.max(p * Math.exp(ret), 1e-12);
    raw.push([o, Math.max(o, p) * (1 + Math.abs(gauss(r)) * sig / 2), Math.min(o, p) * (1 - Math.abs(gauss(r)) * sig / 2), p]);
  }
  // A power transform in log space puts the highest close at exactly `mult` x the start (the noise would otherwise move it by +-10%); order and shape are kept.
  const k = Math.log(mult) / Math.log(Math.max(...raw.map((c) => c[3])) / p0), f = (x: number) => Math.max(p0 * Math.pow(x / p0, k), 1e-12);
  const candles: CoinData["candles"] = raw.map(([o, h, l, c], i) => [t0 + i * 60, f(o), f(h), f(l), f(c), 20_000 + r() * 20_000]);
  return validateDataset({ version: 1, source: "synthetic-grok", fetchedAt: new Date(1_800_000_000_000).toISOString(), solUsd: null, coins: [{ pool: "GROKAIxx", mint: "GROKMINT", symbol: "GROKAI", dex: "synthetic", quote: "SOL", reserveSol: 65_775, candles }] });
}

// ---- conversions ------------------------------------------------------------------------------------------------------
const usdc = (n: number): bigint => BigInt(Math.round(n * 1e6));
export const usdN = (b: bigint): number => Number(b) / 1e6;
/** SOL-per-token as the engine's Q64 price. The unit is irrelevant to the engine (PnL is a ratio); it only has to be consistent. */
const Q_SCALE = 10n ** 18n;
export const priceQ64 = (p: number): bigint => { const q = (BigInt(Math.round(p * 1e18)) << 64n) / Q_SCALE; return q > 0n ? q : 1n; };

// ---- results ----------------------------------------------------------------------------------------------------------
export interface OpenRecord { coin: string; minute: number; trader: string; side: 0 | 1; sizeUsd: bigint; room: bigint; limit: E.RoomLimit }
export interface CoinResult {
  symbol: string; pool: string; minutes: number; realMinutes: number; peakMultiple: number; endVsStart: number;
  reserveSolMedian: number;
  /** Per-minute max openable size (USDC base units -> USD) for a fresh account, the larger of long and short. */
  rooms: number[];
  roomMedian: number; roomP90: number; roomMax: number; pctOpenable: number;
  /** Minutes by the limit that bound the best side's room. */
  limitMinutes: Record<string, number>;
  pctClamped: number; pctReduceOnly: number; pctAdl: number; pctWarming: number; pctBlocked: number;
  opens: number; refused: Record<string, number>; downsized: Record<string, number>; openSizes: number[];
  /** Volatility overlay: minutes at risk level 0..3, the level at each minute, the open-fee surcharge charged (all of it, USD; the LPs get 60%), entries the overlay shrank or refused, and the refused ones. */
  riskMinutes: [number, number, number, number]; riskLevels: number[]; surchargeIncome: number; opensCut: number; opensRefusedByOverlay: number;
  closes: number; liquidations: number; adls: number; unclosed: number;
  /** ADL closes made by the LP exposure cap (inside `adls`), times the cap tripped, and the net funding the LP vault received (USD; funding the traders paid less what they received, incl. liquidated and ADL'd positions). */
  lpCapAdls: number; lpCapTrips: number; fundingIncome: number;
  traderPnl: number; pnlByStrategy: Record<string, number>; opensByStrategy: Record<string, number>;
  lpPnl: number; lpMtmMin: number; lpMaxDrawdown: number; lpMaxDrawdownPct: number; lpSeed: number;
  insuranceSpent: number; insuranceBalance: number; badDebt: number; feesLp: number; keeperPaid: number;
  /** Invariants checked at the end of the run. */
  checks: { moneyConserved: boolean; lpIdentity: boolean; collateralZero: boolean; reservedMatches: boolean };
  openLog: OpenRecord[];
}

interface Trader {
  id: string; strategy: StrategyName; k: number; cash: bigint; start: bigint; rng: () => number;
  pos: E.Position | null; entryMinute: number; entryPx: number; peak: number; holdFor: number; cooldownUntil: number; opens: number;
}

const refusalName: Record<E.RoomLimit, string> = { oi: "OiCap", account: "AccountCap", skew: "SkewCap", reduce_only: "ReduceOnly", paused: "Paused", warming: "Warmup", price: "StaleSolPrice", lp_cap: "LpCap" };
const q = (sorted: number[], f: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(f * sorted.length))] : 0);
const sortedCopy = (a: number[]) => [...a].sort((x, y) => x - y);
const bump = (m: Record<string, number>, k: string, by = 1) => { m[k] = (m[k] ?? 0) + by; };

/** Strategy rules on the minute closes `c` at minute `i`. Parameters widen with the trader index `k` so traders of one strategy differ. */
function entrySignal(t: Trader, c: number[], i: number): 0 | 1 | null {
  const k = t.k;
  switch (t.strategy) {
    case "momentum": { const N = 15; return i >= N && c[i] / c[i - N] - 1 >= 0.2 * (1 + 0.25 * k) ? 0 : null; }
    case "dip": { const W = 60, lo = Math.max(0, i - W); let hi = 0; for (let j = lo; j <= i; j++) hi = Math.max(hi, c[j]); return i >= 20 && c[i] <= hi * (1 - 0.3 * (1 + 0.2 * k)) ? 0 : null; }
    case "shorter": { const W = 30, lo = Math.max(0, i - W); let mn = Infinity; for (let j = lo; j <= i; j++) mn = Math.min(mn, c[j]); return i >= 10 && c[i] / mn - 1 >= 0.6 * (1 + 0.25 * k) ? 1 : null; }
    case "random": return t.rng() < 0.004 ? (t.rng() < 0.5 ? 0 : 1) : null;
    case "holder": return i === 30 + 5 * k ? 0 : null;
  }
}
function exitSignal(t: Trader, c: number[], i: number): boolean {
  const px = c[i], held = i - t.entryMinute, long = t.pos!.side === 0;
  t.peak = long ? Math.max(t.peak, px) : Math.min(t.peak, px);
  switch (t.strategy) {
    case "momentum": return px <= t.peak * 0.9 || held > 360;
    case "dip": return px >= t.entryPx * 1.15 || px <= t.entryPx * 0.85 || held > 240;
    case "shorter": return px <= t.entryPx * 0.8 || px >= t.entryPx * 1.25 || held > 180;
    case "random": return held >= t.holdFor;
    case "holder": return px <= t.peak * 0.7 || held > 2400;
  }
}

export function runCoin(coin: CoinData, cfg: BacktestConfig, coinIndex = 0, /** unix seconds the pool was first seen, for the overlay's new-pool rule; null/undefined = unknown (old) unless cfg.poolAge is "fresh" */ birthSec?: number | null): CoinResult {
  // ---- minute grid (forward filled; `real` marks minutes that had a candle)
  const t0 = Math.floor(coin.candles[0][0] / 60) * 60, tN = Math.floor(coin.candles[coin.candles.length - 1][0] / 60) * 60;
  const n = (tN - t0) / 60 + 1;
  const c = new Array<number>(n), real = new Array<boolean>(n).fill(false);
  { let ci = 0, last = coin.candles[0][4];
    for (let i = 0; i < n; i++) {
      const t = t0 + i * 60;
      while (ci < coin.candles.length && Math.floor(coin.candles[ci][0] / 60) * 60 <= t) { if (Math.floor(coin.candles[ci][0] / 60) * 60 === t) real[i] = true; last = coin.candles[ci][4]; ci++; }
      c[i] = last;
    } }
  const lastPrice = c[n - 1];
  const reserveLamports = (i: number): bigint => {
    const sol = cfg.reserveModel === "sqrt" ? coin.reserveSol * Math.sqrt(c[i] / lastPrice) : coin.reserveSol;
    return BigInt(Math.max(1, Math.round(sol * 1e9)));
  };
  let lastReal = -1000, lastTwap = priceQ64(c[0]);
  // ---- volatility overlay: closes[j] = the mark at the end of minute j (final), closes[i] = the live spot while minute i is being processed
  const riskCloses: bigint[] = [], tracker = new RiskTracker();
  const born = cfg.poolAge === "fresh" ? t0 : cfg.poolAge === "old" ? null : birthSec ?? null;
  let level: RiskLevel = 0;
  const viewAt = (i: number): E.PriceView => {
    if (real[i]) lastReal = i;
    const warming = i < 5 || i - lastReal > 5;
    if (!warming) { let s = 0; for (let j = i - 4; j <= i; j++) s += c[j]; lastTwap = priceQ64(s / 5); }
    return { twap: lastTwap, spot: priceQ64(c[i]), solReserve: reserveLamports(i), warming };
  };
  const useFunding = cfg.volRisk && cfg.volFunding, useCap = cfg.volRisk && (cfg.lpCap.low > 0 || cfg.lpCap.high > 0);
  const withRisk = (v: E.PriceView, i: number): E.PriceView => {
    if (!cfg.volRisk) return v;
    riskCloses[i] = v.spot;
    const a = tracker.assess(coin.pool, i, { closes: riskCloses, ageMin: born === null ? null : (t0 + i * 60 - born) / 60, tier: market.tier, lpCap: cfg.lpCap });
    level = a.level;
    let out: E.PriceView = a.override ? { ...v, risk: a.override } : v;
    if (out.risk && !useFunding) out = { ...out, risk: { ...out.risk, fundingMult: 1n, fundingMaxPerHour: undefined } };
    if (useCap && a.lpCap) out = { ...out, lpCap: a.lpCap };
    return out;
  };
  const clockAt = (i: number): E.Clock => ({ slot: 1_000_000n + BigInt(i * cfg.slotsPerMinute), ts: BigInt(t0 + i * 60) });

  // ---- world
  const capMult = BigInt(Math.max(1, Math.round(cfg.capMult)));
  const vault = E.newVault({ solUsdE6: usdc(cfg.solUsd), solUsdTs: BigInt(t0) });
  const lp: E.LpAccount = { owner: "treasury", shares: 0n };
  E.lpDeposit(vault, lp, usdc(cfg.vaultUsdc));
  const lpSeed = E.lpAssets(vault);
  const clock0 = clockAt(0);
  const market = E.createMarket({ mint: coin.mint, curve: coin.pool, creator: "creator", clock: clock0, anchorQ64: priceQ64(c[0]) });
  E.graduateMarket(market, BigInt(Math.max(1, Math.round(c[0] * 1e18))), Q_SCALE, clock0);
  if (cfg.tier > 1) market.tier = cfg.tier;

  const traders: Trader[] = [];
  cfg.strategies.forEach((s, si) => { for (let k = 0; k < cfg.tradersPerStrategy; k++) {
    traders.push({ id: `${s}-${k}`, strategy: s, k, cash: usdc(cfg.traderCashUsd), start: usdc(cfg.traderCashUsd), rng: mulberry32(hash(cfg.seed, coinIndex, si, k)), pos: null, entryMinute: 0, entryPx: 0, peak: 0, holdFor: 0, cooldownUntil: 0, opens: 0 });
  } });
  const byOwner = new Map(traders.map((t) => [t.id, t]));
  const traderStart = traders.reduce((a, t) => a + t.start, 0n);

  const res: CoinResult = {
    symbol: coin.symbol, pool: coin.pool, minutes: n, realMinutes: real.filter(Boolean).length, peakMultiple: Math.max(...c) / c[0], endVsStart: c[n - 1] / c[0],
    reserveSolMedian: 0, rooms: [], roomMedian: 0, roomP90: 0, roomMax: 0, pctOpenable: 0, limitMinutes: {}, pctClamped: 0, pctReduceOnly: 0, pctAdl: 0, pctWarming: 0, pctBlocked: 0,
    opens: 0, refused: {}, downsized: {}, openSizes: [], riskMinutes: [0, 0, 0, 0], riskLevels: [], surchargeIncome: 0, opensCut: 0, opensRefusedByOverlay: 0, closes: 0, liquidations: 0, adls: 0, unclosed: 0, lpCapAdls: 0, lpCapTrips: 0, fundingIncome: 0, traderPnl: 0, pnlByStrategy: {}, opensByStrategy: {},
    lpPnl: 0, lpMtmMin: 0, lpMaxDrawdown: 0, lpMaxDrawdownPct: 0, lpSeed: usdN(lpSeed), insuranceSpent: 0, insuranceBalance: 0, badDebt: 0, feesLp: 0, keeperPaid: 0,
    checks: { moneyConserved: false, lpIdentity: false, collateralZero: false, reservedMatches: false }, openLog: [],
  };
  const reserves: number[] = [];
  let clampedMin = 0, roMin = 0, adlMin = 0, warmMin = 0, blockedMin = 0, peakLp = usdN(lpSeed);
  const live = () => traders.filter((t) => t.pos && t.pos.sizeUsd > 0n);

  let fundingNet = 0n; // funding the traders paid net (what the LP vault received), booked when a position leaves
  const ctxFor = (p: E.Position, view: E.PriceView, clock: E.Clock): E.OrderCtx => ({ vault, market, pos: p, view, clock, capMult });
  const minSize = usdc(1);
  const closeTrader = (t: Trader, view: E.PriceView, clock: E.Clock, i: number): boolean => {
    const p = t.pos!;
    try {
      const fOwed = E.fundingOwed(p, market.fundingIndex);
      const r = E.closePosition(ctxFor(p, view, clock), { acceptablePriceQ64: p.side === 0 ? 1n : 1n << 120n });
      if (r.status !== "filled") return false;
      fundingNet += fOwed; t.cash += r.payout; t.pos = null; t.cooldownUntil = i + 30; return true;
    } catch (e) { if (e instanceof E.EngineError) { bump(res.refused, `close:${e.code}`); return false; } throw e; }
  };
  const tryOpen = (t: Trader, side: 0 | 1, view: E.PriceView, clock: E.Clock, i: number) => {
    const room = E.openRoom(vault, market, view, clock, side, 0n, { capMult });
    const reason = refusalName[room.limit];
    const want = usdc(cfg.traderBudgetUsd);
    // The trader's leverage and the fee come from the market as the engine will check them now (the overlay can lower the leverage and add a surcharge).
    const effMax = E.effectiveMaxLeverage(market.tier, view);
    const lev = BigInt(Math.max(1, Math.min(cfg.leverage, Number(effMax))));
    const feeBps = E.openFeeBps(market.tier, view);
    if (view.risk) { // what the same entry would have got without the overlay
      const plain = { ...view, risk: undefined } as E.PriceView, roomNo = E.openRoom(vault, market, plain, clock, side, 0n, { capMult });
      const levNo = BigInt(Math.max(1, Math.min(cfg.leverage, Number(E.effectiveMaxLeverage(market.tier, plain)))));
      const cut = (roomNo.maxSizeUsd < want ? roomNo.maxSizeUsd : want) > (room.maxSizeUsd < want ? room.maxSizeUsd : want) || levNo > lev;
      if (cut) { res.opensCut++; if (room.maxSizeUsd < minSize && roomNo.maxSizeUsd >= minSize) res.opensRefusedByOverlay++; }
    }
    if (room.maxSizeUsd < minSize) { bump(res.refused, reason); return; }
    let size = room.maxSizeUsd < want ? room.maxSizeUsd : want;
    if (room.maxSizeUsd < want) bump(res.downsized, reason);
    const collFor = (s: bigint) => (s + lev - 1n) / lev + mulBps(s, feeBps);
    if (collFor(size) > t.cash) {
      size = ((t.cash - 1n) * 10_000n * lev) / (10_000n + lev * feeBps);
      while (size > 0n && collFor(size) > t.cash) size -= size / 1000n + 1n;
      if (size < minSize) { bump(res.refused, "NoCash"); return; }
    }
    const collateral = collFor(size);
    const p = E.emptyPosition(t.id, coin.mint, side);
    try {
      const r = E.increasePosition(ctxFor(p, view, clock), { side, collateral, sizeUsd: size, acceptablePriceQ64: side === 0 ? 1n << 120n : 1n });
      if (r.status === "rejected") { bump(res.refused, r.reason === E.REJECT_WARMUP ? "Warmup" : "PriceBound"); return; }
      t.cash -= collateral; t.pos = p; t.entryMinute = i; t.entryPx = c[i]; t.peak = c[i]; t.holdFor = 10 + Math.floor(t.rng() * 110); t.opens++;
      res.opens++; res.openSizes.push(usdN(size)); bump(res.opensByStrategy, t.strategy);
      res.openLog.push({ coin: coin.symbol, minute: i, trader: t.id, side, sizeUsd: size, room: room.maxSizeUsd, limit: room.limit });
    } catch (e) { if (e instanceof E.EngineError) { bump(res.refused, e.code); return; } throw e; }
  };

  for (let i = 0; i < n; i++) {
    const view = withRisk(viewAt(i), i), clock = clockAt(i);
    res.riskMinutes[level]++; res.riskLevels.push(level);
    vault.solUsdTs = clock.ts; // the keeper refreshes the SOL price every minute
    reserves.push(Number(view.solReserve) / 1e9);
    E.crankMarket(vault, market, view, clock, capMult);
    // liquidations, then ADL (service.ts crankMarket)
    const mark0 = E.quote(vault, market, view, clock, capMult).mark;
    for (const t of live()) {
      if (!E.health(t.pos!, market, mark0).liquidatable) continue;
      try { const p0 = t.pos!, fOwed = E.fundingOwed(p0, market.fundingIndex); E.liquidate(ctxFor(p0, view, clock)); fundingNet += fOwed; t.pos = null; t.cooldownUntil = i + 30; } catch (e) { if (!(e instanceof E.EngineError && e.code === "Healthy")) throw e; }
    }
    for (let g = 0; g < 500 && market.adlMode; g++) {
      const ranked = E.adlRanking(live().map((t) => t.pos!), market, mark0);
      if (!ranked.length) break;
      const target = byOwner.get(ranked[0].owner)!;
      const fOwed0 = E.fundingOwed(target.pos!, market.fundingIndex);
      const f = E.autoDeleverage(ctxFor(target.pos!, view, clock), ranked.slice(1));
      if (!f) break;
      fundingNet += fOwed0;
      target.cash += f.payout; target.pos = null; target.cooldownUntil = i + 30;
    }
    // LP exposure cap: the crowded side goes reduce-only and its most profitable positions are ADL'd in steps until the loss is back under the cap.
    for (let g = 0; g < E.LP_CAP_MAX_STEPS + 1; g++) {
      const mk = E.quote(vault, market, view, clock, capMult).mark;
      const ps = live().map((t) => t.pos!);
      if (!E.checkLpCap(market, ps, mk, E.lpAssets(vault), view.lpCap) || g === E.LP_CAP_MAX_STEPS) break;
      const ranked = E.adlRanking(ps.filter((p) => p.side === market.lpCapSide), market, mk);
      if (!ranked.length) break;
      const target = byOwner.get(ranked[0].owner)!;
      const fOwed = E.fundingOwed(target.pos!, market.fundingIndex);
      const f = E.autoDeleverage(ctxFor(target.pos!, view, clock), ranked.slice(1));
      if (!f) break;
      fundingNet += fOwed;
      target.cash += f.payout; target.pos = null; target.cooldownUntil = i + 30;
    }
    // what a fresh account could open right now
    const qt = E.quote(vault, market, view, clock, capMult);
    const rl = E.openRoom(vault, market, view, clock, 0, 0n, { capMult }), rs = E.openRoom(vault, market, view, clock, 1, 0n, { capMult });
    const best = rl.maxSizeUsd >= rs.maxSizeUsd ? rl : rs;
    res.rooms.push(usdN(best.maxSizeUsd));
    bump(res.limitMinutes, best.maxSizeUsd > 0n ? best.limit : `blocked:${best.limit}`);
    if (qt.clamped) clampedMin++;
    if (market.reduceOnly) roMin++;
    if (market.adlMode) adlMin++;
    if (view.warming) warmMin++;
    if (best.maxSizeUsd < minSize) blockedMin++;
    // traders
    for (const t of traders) {
      if (t.pos && t.pos.sizeUsd > 0n) { if (exitSignal(t, c, i)) closeTrader(t, view, clock, i); continue; }
      if (i < t.cooldownUntil || i >= n - 1) continue;
      const side = entrySignal(t, c, i);
      if (side !== null) tryOpen(t, side, view, clock, i);
    }
    // LP value, marked to market: LP assets less what open positions would take out of the vault (losers floored at their collateral)
    const mark = E.quote(vault, market, view, clock, capMult).mark;
    let unreal = 0n;
    for (const t of live()) { const p = t.pos!; const u = E.pnl(p, mark) - E.fundingOwed(p, market.fundingIndex); unreal += u > -p.collateral ? u : -p.collateral; }
    const lpv = usdN(E.lpAssets(vault) - unreal);
    if (cfg.volRisk) riskCloses[i] = mark; // the minute's close is the mark (what history.ts records), final from here on
    peakLp = Math.max(peakLp, lpv);
    res.lpMtmMin = i === 0 ? lpv : Math.min(res.lpMtmMin, lpv);
    if (peakLp - lpv > res.lpMaxDrawdown) { res.lpMaxDrawdown = peakLp - lpv; res.lpMaxDrawdownPct = (100 * (peakLp - lpv)) / peakLp; }
  }

  // ---- close everything at the last minute, then settle the books
  const viewEnd = { ...viewAt(n - 1), risk: undefined, lpCap: undefined } as E.PriceView, clockEnd = clockAt(n - 1);
  for (const t of live()) { if (!closeTrader(t, viewEnd, clockEnd, n - 1)) res.unclosed++; }
  const L = market.ledger;
  res.closes = L.closes; res.liquidations = L.liquidations; res.adls = L.adls; res.lpCapAdls = L.lpCapAdls ?? 0; res.lpCapTrips = L.lpCapTrips ?? 0; res.fundingIncome = usdN(fundingNet);
  res.reserveSolMedian = q(sortedCopy(reserves), 0.5);
  const rs = sortedCopy(res.rooms);
  res.roomMedian = q(rs, 0.5); res.roomP90 = q(rs, 0.9); res.roomMax = rs[rs.length - 1] ?? 0;
  res.pctOpenable = (100 * res.rooms.filter((x) => x >= 1).length) / n;
  res.pctClamped = (100 * clampedMin) / n; res.pctReduceOnly = (100 * roMin) / n; res.pctAdl = (100 * adlMin) / n; res.pctWarming = (100 * warmMin) / n; res.pctBlocked = (100 * blockedMin) / n;
  for (const t of traders) bump(res.pnlByStrategy, t.strategy, usdN(t.cash - t.start));
  res.traderPnl = usdN(traders.reduce((a, t) => a + t.cash - t.start, 0n));
  res.lpPnl = usdN(E.lpAssets(vault) - lpSeed);
  res.insuranceSpent = usdN(L.insuranceSpent); res.insuranceBalance = usdN(market.insurance); res.badDebt = usdN(L.badDebt); res.feesLp = usdN(L.feesLp); res.surchargeIncome = usdN(L.feesSurcharge ?? 0n); res.keeperPaid = usdN(vault.keeperPaid);
  // Invariants. Paper money: trader cash + vault balance + keeper payouts is the seed plus the traders' starting cash, exactly.
  const cash = traders.reduce((a, t) => a + t.cash, 0n);
  res.checks.moneyConserved = res.unclosed > 0 ? true : cash + vault.balance + vault.keeperPaid === traderStart + usdc(cfg.vaultUsdc);
  res.checks.lpIdentity = res.unclosed > 0 ? true : E.lpAssets(vault) - lpSeed === L.feesLp + L.fundingOnIncrease - L.traderRealized + L.insuranceSpent;
  res.checks.collateralZero = res.unclosed > 0 ? true : vault.traderCollateral === 0n;
  res.checks.reservedMatches = vault.reserved === vault.protocolFees + market.creatorFees + market.creatorFeesLocked + market.insurance;
  return res;
}

// ---- totals and report ------------------------------------------------------------------------------------------------
export interface Totals {
  coins: number; minutes: number; roomMedian: number; roomP90: number; roomMax: number; pctOpenable: number;
  pctClamped: number; pctReduceOnly: number; pctAdl: number; pctWarming: number; pctBlocked: number;
  limitMinutes: Record<string, number>; opens: number; refused: Record<string, number>; downsized: Record<string, number>; openSizeMedian: number; openSizeMax: number;
  closes: number; liquidations: number; adls: number; unclosed: number; lpCapAdls: number; lpCapTrips: number; fundingIncome: number;
  traderPnl: number; pnlByStrategy: Record<string, number>; opensByStrategy: Record<string, number>;
  lpPnl: number; lpPnlMedian: number; lpWorstDrawdown: number; lpWorstDrawdownPct: number; lpWorstCoin: string; lpLosingCoins: number;
  insuranceSpent: number; badDebt: number; feesLp: number; allChecksPass: boolean;
  /** Volatility overlay: coin-minutes at risk level 0..3 (percent of all minutes), the surcharge charged, entries cut and refused by it. */
  riskPct: [number, number, number, number]; surchargeIncome: number; opensCut: number; opensRefusedByOverlay: number;
}
export function totals(rs: CoinResult[]): Totals {
  const sum = (f: (r: CoinResult) => number) => rs.reduce((a, r) => a + f(r), 0);
  const merge = (f: (r: CoinResult) => Record<string, number>) => { const m: Record<string, number> = {}; for (const r of rs) for (const [k, v] of Object.entries(f(r))) bump(m, k, v); return m; };
  const rooms = sortedCopy(rs.flatMap((r) => r.rooms)), sizes = sortedCopy(rs.flatMap((r) => r.openSizes));
  const minutes = sum((r) => r.minutes), w = (f: (r: CoinResult) => number) => (minutes ? rs.reduce((a, r) => a + f(r) * r.minutes, 0) / minutes : 0);
  const worst = rs.reduce<CoinResult | null>((b, r) => (!b || r.lpMaxDrawdown > b.lpMaxDrawdown ? r : b), null);
  return {
    coins: rs.length, minutes, roomMedian: q(rooms, 0.5), roomP90: q(rooms, 0.9), roomMax: rooms[rooms.length - 1] ?? 0, pctOpenable: w((r) => r.pctOpenable),
    pctClamped: w((r) => r.pctClamped), pctReduceOnly: w((r) => r.pctReduceOnly), pctAdl: w((r) => r.pctAdl), pctWarming: w((r) => r.pctWarming), pctBlocked: w((r) => r.pctBlocked),
    limitMinutes: merge((r) => r.limitMinutes), opens: sum((r) => r.opens), refused: merge((r) => r.refused), downsized: merge((r) => r.downsized), openSizeMedian: q(sizes, 0.5), openSizeMax: sizes[sizes.length - 1] ?? 0,
    closes: sum((r) => r.closes), liquidations: sum((r) => r.liquidations), adls: sum((r) => r.adls), unclosed: sum((r) => r.unclosed), lpCapAdls: sum((r) => r.lpCapAdls), lpCapTrips: sum((r) => r.lpCapTrips), fundingIncome: sum((r) => r.fundingIncome),
    traderPnl: sum((r) => r.traderPnl), pnlByStrategy: merge((r) => r.pnlByStrategy), opensByStrategy: merge((r) => r.opensByStrategy),
    lpPnl: sum((r) => r.lpPnl), lpPnlMedian: q(sortedCopy(rs.map((r) => r.lpPnl)), 0.5), lpWorstDrawdown: worst?.lpMaxDrawdown ?? 0, lpWorstDrawdownPct: worst?.lpMaxDrawdownPct ?? 0, lpWorstCoin: worst?.symbol ?? "-",
    lpLosingCoins: rs.filter((r) => r.lpPnl < 0).length, insuranceSpent: sum((r) => r.insuranceSpent), badDebt: sum((r) => r.badDebt), feesLp: sum((r) => r.feesLp),
    allChecksPass: rs.every((r) => Object.values(r.checks).every(Boolean)),
    riskPct: [0, 1, 2, 3].map((l) => (minutes ? (100 * sum((r) => r.riskMinutes[l])) / minutes : 0)) as [number, number, number, number],
    surchargeIncome: sum((r) => r.surchargeIncome), opensCut: sum((r) => r.opensCut), opensRefusedByOverlay: sum((r) => r.opensRefusedByOverlay),
  };
}

export function runBacktest(ds: Dataset, cfg: BacktestConfig, onCoin?: (r: CoinResult, i: number) => void): { results: CoinResult[]; totals: Totals } {
  // A pool born inside the window (its first candle after the dataset's first) has a known age for the overlay's new-pool rule; the others are older than the window.
  const first = ds.coins.map((c) => c.candles[0][0]), windowStart = first.length ? Math.min(...first) : 0;
  const results = ds.coins.map((c, i) => { const r = runCoin(c, cfg, i, c.candles[0][0] > windowStart + 1_800 ? c.candles[0][0] : null); onCoin?.(r, i); return r; });
  return { results, totals: totals(results) };
}

const money = (x: number) => (x < 0 ? "-" : "") + "$" + Math.abs(x).toLocaleString("en-US", { maximumFractionDigits: 0 });
const pc = (x: number) => x.toFixed(1) + "%";
const kv = (m: Record<string, number>, f = (x: number) => String(x)) => Object.entries(m).filter(([, v]) => v !== 0).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).map(([k, v]) => `${k} ${f(v)}`).join(", ") || "none";
const refusedTotal = (m: Record<string, number>) => Object.values(m).reduce((a, b) => a + b, 0);

const COLS = ["coin", "mins", "peak x", "res SOL", "room med", "room p90", "room max", "clamp%", "RO%", "warm%", "opens", "refused", "liq", "adl", "trader PnL", "LP PnL", "LP maxDD"];
const coinRow = (r: CoinResult) => [r.symbol, String(r.minutes), r.peakMultiple.toFixed(1), r.reserveSolMedian.toFixed(0), money(r.roomMedian), money(r.roomP90), money(r.roomMax), pc(r.pctClamped), pc(r.pctReduceOnly), pc(r.pctWarming),
  String(r.opens), String(refusedTotal(r.refused)), String(r.liquidations), String(r.adls), money(r.traderPnl), money(r.lpPnl), money(r.lpMaxDrawdown)];

export function renderReport(results: CoinResult[], t: Totals, cfg: BacktestConfig): { text: string; markdown: string } {
  const rows = results.map(coinRow);
  const widths = COLS.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (r: string[]) => r.map((x, i) => (i === 0 ? x.padEnd(widths[i]) : x.padStart(widths[i]))).join("  ");
  const params = `SOL/USD ${cfg.solUsd}, vault seed ${money(cfg.vaultUsdc)} per coin, cap-mult ${cfg.capMult}, tier ${cfg.tier}, ${cfg.tradersPerStrategy} traders x ${cfg.strategies.join("/")} with ${money(cfg.traderCashUsd)} cash and a ${money(cfg.traderBudgetUsd)} size budget, ${cfg.leverage}x, vol-risk overlay ${cfg.volRisk ? "on" : "off"}, reserve model ${cfg.reserveModel}, seed ${cfg.seed}`;
  const cfgOverlay = cfg.volRisk;
  const totalLines: [string, string][] = [
    ["Coins / minutes replayed", `${t.coins} / ${t.minutes.toLocaleString("en-US")}`],
    ["Max openable size, all coin-minutes (median / p90 / max)", `${money(t.roomMedian)} / ${money(t.roomP90)} / ${money(t.roomMax)}`],
    ["Minutes with at least $1 openable", pc(t.pctOpenable)],
    ["Minutes clamped by the +-15% band", pc(t.pctClamped)],
    ["Minutes reduce-only (market flag)", pc(t.pctReduceOnly)],
    ["Minutes in ADL mode", pc(t.pctAdl)],
    ["Minutes warming (opens refused)", pc(t.pctWarming)],
    ["Minutes nothing could be opened", pc(t.pctBlocked)],
    ["What bound the room (minutes)", kv(t.limitMinutes)],
    ["Trades opened", `${t.opens} (median size ${money(t.openSizeMedian)}, max ${money(t.openSizeMax)}; by strategy: ${kv(t.opensByStrategy)})`],
    ["Entries refused, by reason", `${refusedTotal(t.refused)} (${kv(t.refused)})`],
    ["Entries cut below the budget, by binding limit", `${refusedTotal(t.downsized)} (${kv(t.downsized)})`],
    ["Closes / liquidations / ADL events", `${t.closes} / ${t.liquidations} / ${t.adls}${t.unclosed ? ` (unclosed at end: ${t.unclosed})` : ""}`],
    ["Trader total PnL", `${money(t.traderPnl)} (${kv(t.pnlByStrategy, money)})`],
    ["LP vault PnL (sum over coins; median coin)", `${money(t.lpPnl)} (${money(t.lpPnlMedian)}); losing on ${t.lpLosingCoins} of ${t.coins} coins`],
    ["LP worst drawdown (mark-to-market)", `${money(t.lpWorstDrawdown)} = ${pc(t.lpWorstDrawdownPct)} of peak, on ${t.lpWorstCoin}`],
    ["Insurance spent / bad debt absorbed by LPs / LP fee income", `${money(t.insuranceSpent)} / ${money(t.badDebt)} / ${money(t.feesLp)}`],
    ["Volatility overlay (minutes at risk level 0 / 1 / 2 / 3)", cfgOverlay ? t.riskPct.map(pc).join(" / ") : "off"],
    ["Overlay: open-fee surcharge charged (LPs get 60%) / entries cut / entries refused by it", cfgOverlay ? `${money(t.surchargeIncome)} / ${t.opensCut} / ${t.opensRefusedByOverlay}` : "off"],
    ["Risk-scaled funding / LP exposure cap", cfg.volRisk ? `funding ${cfg.volFunding ? "on" : "off"}, cap ${cfg.lpCap.low}/${cfg.lpCap.high} bps; LP net funding income ${money(t.fundingIncome)}; cap tripped ${t.lpCapTrips}x, ${t.lpCapAdls} ADL closes` : "off"],
    ["Engine invariants (money conserved, LP identity, ...) on every coin", t.allChecksPass ? "pass" : "FAIL"],
  ];
  const kw = Math.max(...totalLines.map(([k]) => k.length));
  const text = [`Memecoin backtest: ${params}`, "", line(COLS), ...rows.map(line), "", "TOTALS", ...totalLines.map(([k, v]) => `${k.padEnd(kw)}  ${v}`)].join("\n");
  const md = [
    "# Memecoin backtest", "", `Parameters: ${params}.`, "",
    "Replay of minute candles through the paper perps engine. Vault per coin; traders do not move the price; only minute closes can liquidate. See the header of `client/src/paper/backtest.ts` for the exact modelling.", "",
    "## Totals", "", "| Measure | Value |", "|---|---|", ...totalLines.map(([k, v]) => `| ${k} | ${v.replace(/\|/g, "/")} |`), "",
    "## Per coin", "", `| ${COLS.join(" | ")} |`, `|${COLS.map((_, i) => (i === 0 ? "---" : "---:")).join("|")}|`, ...rows.map((r) => `| ${r.join(" | ")} |`), "",
    "Columns: room = max openable size for a fresh account (larger of long and short) per minute; clamp/RO/warm = share of minutes the band clamped the mark, the market was reduce-only, or the pool view was warming; LP maxDD is mark-to-market. In the engine a market that trips its budget stays reduce-only (only ADL mode clears itself; the paper engine has no admin reset), so reduce-only minutes run to the end of the coin.", "",
  ].join("\n");
  return { text, markdown: md };
}
