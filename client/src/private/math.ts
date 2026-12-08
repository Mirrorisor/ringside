/**
 * Local-only maths on the owner's own decrypted position. Same integer semantics as ringside_perps
 * (i128, truncating division) and the spike's `check_liquidation`. Nothing here is sent anywhere.
 */
import type { PositionPlaintext } from "./fields.js";

export const BPS = 10_000n;
export const FUNDING_SCALE = 1_000_000_000_000n;
export const Q64 = 1n << 64n;

export function pnl(p: PositionPlaintext, markQ64: bigint): bigint {
  if (p.sizeUsd === 0n || p.entryPriceQ64 === 0n) return 0n;
  const change = ((markQ64 - p.entryPriceQ64) * p.sizeUsd) / p.entryPriceQ64;
  return p.side === 0 ? change : -change;
}
export function fundingOwed(p: PositionPlaintext, fundingIndex: bigint): bigint {
  const owed = (p.sizeUsd * (fundingIndex - p.fundingSnapshot)) / FUNDING_SCALE;
  return p.side === 0 ? owed : -owed;
}
export function equity(p: PositionPlaintext, markQ64: bigint, fundingIndex: bigint): bigint {
  return p.collateral + pnl(p, markQ64) - fundingOwed(p, fundingIndex);
}
export function isLiquidatable(p: PositionPlaintext, markQ64: bigint, fundingIndex: bigint, maintenanceBps: bigint): boolean {
  return p.sizeUsd > 0n && equity(p, markQ64, fundingIndex) < (p.sizeUsd * maintenanceBps) / BPS;
}
/**
 * The liquidation mark at the current funding index (Q64): for a long the highest mark that is liquidatable,
 * for a short the lowest. Null for a long that is not liquidatable even at a zero mark.
 */
export function liquidationMarkQ64(p: PositionPlaintext, fundingIndex: bigint, maintenanceBps: bigint): bigint | null {
  if (p.sizeUsd === 0n || p.entryPriceQ64 === 0n) return null;
  const maint = (p.sizeUsd * maintenanceBps) / BPS;
  const k = maint - p.collateral + fundingOwed(p, fundingIndex); // liquidatable iff pnl < k
  // long: (m - e) * s / e < k  -> m < e + k*e/s ; short: (e - m) * s / e < k -> m > e - k*e/s
  const d = (k * p.entryPriceQ64) / p.sizeUsd;
  const liq = (x: bigint) => isLiquidatable(p, x, fundingIndex, maintenanceBps);
  const abs = (x: bigint) => (x < 0n ? -x : x);
  // exact boundary by binary search (truncating division makes the closed form off by up to entry/size units)
  let lo = 0n, hi = p.entryPriceQ64 + 2n * abs(d) + 2n;
  if (p.side === 0) {
    if (!liq(0n)) return null;              // never liquidatable at any non-negative mark
    while (liq(hi)) hi *= 2n;
    while (hi - lo > 1n) { const mid = (lo + hi) / 2n; if (liq(mid)) lo = mid; else hi = mid; }
    return lo;                               // highest mark that is liquidatable
  }
  while (!liq(hi)) hi *= 2n;
  if (liq(0n)) return 0n;
  while (hi - lo > 1n) { const mid = (lo + hi) / 2n; if (liq(mid)) hi = mid; else lo = mid; }
  return hi;                                 // lowest mark that is liquidatable
}
export const q64ToNumber = (q: bigint) => Number(q / (1n << 32n)) / 2 ** 32;
export const numberToQ64 = (x: number) => BigInt(Math.round(x * 2 ** 32)) << 32n;
export const usdc = (base: bigint) => Number(base) / 1e6;
