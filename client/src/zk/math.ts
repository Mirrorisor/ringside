/** Payout and range maths, bigint only. Same formulas as zk/spec/math.mjs (`payout`) and the program's grid (`range_on_grid`, band). */
const F = 10n ** 12n; // FUNDING_SCALE

/** The payout the settle circuit proves: floor(max(0, (C*F - N*(Iclose-Isnap))*E + sgn*N*(M-E)*F) / (E*F)), capped at C*maxPayoutMult. side 0 = long. */
export function payout(p: { side: bigint | number; N: bigint; C: bigint; E: bigint; M: bigint; Iclose: bigint; Isnap: bigint; maxPayoutMult: bigint }): bigint {
  const sgn = BigInt(p.side) === 0n ? 1n : -1n;
  let num = (p.C * F - p.N * (p.Iclose - p.Isnap)) * p.E + sgn * p.N * (p.M - p.E) * F;
  if (num < 0n) num = 0n;
  const v = num / (p.E * F);
  const cap = p.C * p.maxPayoutMult;
  return v > cap ? cap : v;
}

/** `[floor(mark*(1e4-w)/1e4), floor(mark*(1e4+w)/1e4)]`: the program's grid range around a mark (also used for the band with band_bps). */
export function rangeAround(mark: bigint, widthBps: number | bigint): { lo: bigint; hi: bigint } {
  const w = BigInt(widthBps);
  return { lo: (mark * (10000n - w)) / 10000n, hi: (mark * (10000n + w)) / 10000n };
}

const PRICE_LIMIT = 1n << 96n;

/**
 * The program's `band_near`: `[lo, hi]` is exactly `rangeAround(a, bandBps)` for an anchor price `a` within half the band's half-width of
 * `mark` (`|a - mark| * 2e4 <= mark * bandBps`), and `mark` is inside. An open proved around one price still opens after a small move.
 */
export function bandNear(bandBps: number | bigint, lo: bigint, hi: bigint, mark: bigint): boolean {
  const b = BigInt(bandBps);
  if (b <= 0n || b >= 10000n || lo > hi || hi >= PRICE_LIMIT || mark < lo || mark > hi) return false;
  const up = 10000n + b, down = 10000n - b;
  const a = (hi * 10000n + up - 1n) / up; // the one anchor whose upper edge can be `hi`
  const off = a > mark ? a - mark : mark - a;
  return (a * up) / 10000n === hi && (a * down) / 10000n === lo && off * 20000n <= mark * b;
}

/** The program's `range_on_grid`: a grid width within 1 bps, `mark` inside, and the centre within 5% of the half-width of `mark`. */
export function rangeOnGrid(widthsBps: readonly (number | bigint)[], lo: bigint, hi: bigint, mark: bigint): boolean {
  if (lo < 1n || lo > hi || hi >= PRICE_LIMIT || mark < lo || mark > hi) return false;
  const ratio = (hi * 10000n) / lo;
  const okWidth = widthsBps.some((w0) => {
    const w = BigInt(w0);
    if (w >= 10000n) return false;
    const want = ((10000n + w) * 10000n) / (10000n - w);
    return (ratio > want ? ratio - want : want - ratio) <= 1n;
  });
  const twice = lo + hi, twiceMark = mark * 2n;
  const off = twice > twiceMark ? twice - twiceMark : twiceMark - twice;
  return okWidth && off * 20n <= hi - lo;
}

/**
 * OPTIMISTIC bound, not what the open circuit accepts: entry = mark, zero Fmax and no band. Only the calibration CLI uses it (it models a position
 * at the mark). The page uses `openLeverageCap`.
 * Largest leverage L (steps of 0.1, at most `maxLev`) at which a position opened at the mark is healthy over the whole range
 * [mark*(1-w), mark*(1+w)], per the circuit's inequality (zk/spec/math.mjs `healthyAt`) with entry = mark, zero funding and zero Fmax:
 *   C*E*1e4 + sgn*N*(m-E)*1e4 >= N*m*maintBps   at m = lo and m = hi, N = C*L.
 * Exact integer arithmetic with E = 1e4 and C = 10 (so N = the leverage in tenths); returns 0 if even 0.1x fails.
 */
export function maxLeverage(widthBps: number, side: "long" | "short", maintBps: number, maxLev: number): number {
  const E = 10_000n, C = 10n, BPS = 10_000n;
  const { lo, hi } = rangeAround(E, widthBps);
  const sgn = side === "long" ? 1n : -1n;
  const ok = (N: bigint) => [lo, hi].every((m) => C * E * BPS + sgn * N * (m - E) * BPS >= N * m * BigInt(maintBps));
  let best = 0n;
  for (let k = 1n; k <= BigInt(Math.round(maxLev * 10)); k++) if (ok(k)) best = k; else break;
  return Number(best) / 10;
}

const BPS = 10_000n;

/** The circuit's health inequality at one mark `m` (zk/spec/math.mjs `healthyAt`), funding terms with Inow = Isnap = 0. side 0 = long. */
function healthyAt(side: bigint, N: bigint, C: bigint, E: bigint, m: bigint, Fmax: bigint, maintBps: bigint): boolean {
  const sgn = side === 0n ? 1n : -1n;
  const lhs = (C * F - N * Fmax) * E * BPS + sgn * N * (m - E) * BPS * F;
  return lhs >= N * m * maintBps * F;
}

export interface OpenCheck {
  side: bigint | number; N: bigint; C: bigint; bandLo: bigint; bandHi: bigint; lo: bigint; hi: bigint; Fmax: bigint; maintBps: bigint | number; maxLev: bigint | number; maxNotional: bigint;
}

const below = (x: bigint, bits: number): boolean => x >= 0n && x < 1n << BigInt(bits);

/**
 * What the open circuit enforces (zk/spec/math.mjs `openOk`, open.circom): its domain, the size limits, then health at both band edges (entry)
 * x both range edges (mark). False, never a throw, outside the domain.
 */
export function openOk(p: OpenCheck): boolean {
  if ([p.side, p.maintBps].some((x) => typeof x !== "bigint" && !Number.isInteger(x))) return false;
  const side = BigInt(p.side), maintBps = BigInt(p.maintBps);
  if (side !== 0n && side !== 1n) return false;
  if (typeof p.maxLev !== "bigint" && !Number.isInteger(p.maxLev)) return false;
  const maxLev = BigInt(p.maxLev);
  if (maxLev < 0n || maxLev > 100n) return false;
  if (!below(p.N, 48) || !below(p.C, 48) || !below(p.maxNotional, 48) || !below(p.Fmax, 80) || !below(maintBps, 14)) return false;
  if (![p.bandLo, p.bandHi, p.lo, p.hi].every((x) => x >= 1n && below(x, 96))) return false;
  if (p.N < 1n || p.N > p.C * maxLev || p.N > p.maxNotional) return false;
  for (const E of [p.bandLo, p.bandHi]) for (const m of [p.lo, p.hi]) if (!healthyAt(side, p.N, p.C, E, m, p.Fmax, maintBps)) return false;
  return true;
}

/** The size the open form commits to at `tenths` of leverage: C x leverage, capped at the market's max notional (same rule as `openPreview`). */
export function openSize(C: bigint, tenths: number, maxNotional: bigint): bigint {
  const raw = (C * BigInt(tenths)) / 10n;
  return raw > maxNotional ? maxNotional : raw;
}

/**
 * The most leverage (steps of 0.1, at most `maxLev`) the open circuit accepts for this side, mark, band, range width and tier: the largest tenth for which
 * `openOk` holds with band = rangeAround(mark, bandBps), range = rangeAround(mark, widthBps), N = openSize(C, tenths), Fmax = funding headroom
 * (maxRatePerHour x rangeLifetimeSecs / 3600). Health only gets worse with size, so the first tenth that passes, scanning down, is the boundary.
 * 0 if even 0.1x fails or C <= 0.
 */
export function openLeverageCap(a: { side: 0 | 1; mark: bigint; bandBps: number; widthBps: number; C: bigint; Fmax: bigint; maintBps: number; maxLev: number; maxNotional: bigint }): number {
  if (a.C <= 0n) return 0;
  const band = rangeAround(a.mark, a.bandBps), range = rangeAround(a.mark, a.widthBps);
  for (let k = Math.round(a.maxLev * 10); k >= 1; k--) {
    const N = openSize(a.C, k, a.maxNotional);
    if (openOk({ side: a.side, N, C: a.C, bandLo: band.lo, bandHi: band.hi, lo: range.lo, hi: range.hi, Fmax: a.Fmax, maintBps: a.maintBps, maxLev: a.maxLev, maxNotional: a.maxNotional })) return k / 10;
  }
  return 0;
}

/**
 * The program's `accrue_funding`: the funding index a transaction at chain time `now` will see. A refresh proves against `i_proof`, which the
 * program accepts only if it is at most the accrued index and within `refresh_slack` of it, so the stored index (which only moves when someone
 * cranks or trades) can be too old once funding is on. Same rounding and zero-step rule as the program, so the result never exceeds what the
 * program computes at `now` or later.
 */
export function accruedFundingIndex(index: bigint, lastFundingTs: number | bigint, ratePerHour: bigint, maxRatePerHour: bigint, now: number | bigint): bigint {
  const dt = BigInt(now) - BigInt(lastFundingTs);
  if (dt <= 0n) return index;
  const rate = ratePerHour < maxRatePerHour ? ratePerHour : maxRatePerHour;
  return index + (rate * dt) / 3600n;
}
