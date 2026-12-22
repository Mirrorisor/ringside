/**
 * Whether a refresh ladder can cover a position (docs/watchtower.md section 5), with no prover and no secrets: the refresh circuit's
 * health check, and the widest band bucket in which every grid range passes it. Shared by the ladder builder (W PR1) and the trading
 * page, which warns before an open the watchtower could not cover. Kept apart from ladder-builder.ts so the page does not load the
 * witness code.
 */
import { BAND_BUCKETS_BPS, ladderRanges, maxStepBps, type BandBps } from "./ladder.js";

const F = 10n ** 12n; // FUNDING_SCALE
const BPS = 10_000n;
const TWO_96 = 1n << 96n;
const TWO_80 = 1n << 80n;

/** The refresh circuit's health inequality at one mark (refresh.circom `HealthAt`, zk/spec/math.mjs `healthyAt`). side 0 = long. */
export function healthyAt(p: { side: bigint; N: bigint; C: bigint; E: bigint; m: bigint; dI: bigint; Fmax: bigint; maintBps: bigint }): boolean {
  const sgn = p.side === 0n ? 1n : -1n;
  const lhs = (p.C * F - p.N * (p.dI + p.Fmax)) * p.E * BPS + sgn * p.N * (p.m - p.E) * BPS * F;
  return lhs >= p.N * p.m * p.maintBps * F;
}

/** Everything the refresh circuit checks for one range, without proving: bit widths, lo <= hi, and health at both ends. */
export function refreshProvable(p: { side: bigint; N: bigint; C: bigint; E: bigint; lo: bigint; hi: bigint; dI: bigint; Fmax: bigint; maintBps: bigint }): boolean {
  if (p.N < 1n || p.E < 1n || p.lo < 1n || p.lo > p.hi || p.hi >= TWO_96 || p.E >= TWO_96) return false;
  if (p.dI < 0n || p.dI >= TWO_80 || p.Fmax < 0n || p.Fmax >= TWO_80) return false;
  return healthyAt({ ...p, m: p.lo }) && healthyAt({ ...p, m: p.hi });
}

/**
 * The widest band bucket whose every grid range around `anchor` passes the refresh circuit for this position, or undefined. The page
 * uses it before an open (entry = anchor = mark, dI = 0) to say whether the watchtower could cover the position at all.
 */
export function coverBand(p: { side: bigint; N: bigint; C: bigint; E: bigint; anchor: bigint; widthBps: number; dI: bigint; Fmax: bigint; maintBps: bigint }): BandBps | undefined {
  if (p.anchor <= 0n) return undefined;
  const stepBps = maxStepBps(p.widthBps);
  for (const bandBps of [...BAND_BUCKETS_BPS].sort((a, b) => b - a)) {
    let ranges: { lo: bigint; hi: bigint }[];
    try { ranges = ladderRanges(p.anchor, p.widthBps, stepBps, bandBps); } catch { continue; }
    if (!ranges.length) continue; // a grid the format cannot hold
    if (ranges.every((r) => refreshProvable({ side: p.side, N: p.N, C: p.C, E: p.E, lo: r.lo, hi: r.hi, dI: p.dI, Fmax: p.Fmax, maintBps: p.maintBps }))) return bandBps;
  }
  return undefined;
}
