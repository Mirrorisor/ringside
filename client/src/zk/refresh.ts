/** When the pilot page re-proves a live position's range (Global rule). Shared by the page and the end-to-end test. */
export const REFRESH_EDGE_FRACTION_BPS = 2500n; // 25% of the half-width
export const REFRESH_EXPIRY_SECS = 7200; // 2 h

export interface RefreshInput {
  mark: bigint;
  lo: bigint;
  hi: bigint;
  /** Unix seconds. */
  rangeExpiry: number;
  /** Unix seconds. */
  now: number;
  /** The account's `out_of_range_since` slot; 0 = in range. */
  outOfRangeSince?: bigint;
}

/** Refresh when the mark is within 25% of the half-width from either edge (or outside), the range expires in under 2 h, or the out-of-range clock has started. */
export function needsRefresh(p: RefreshInput): boolean {
  const margin = ((p.hi - p.lo) / 2n * REFRESH_EDGE_FRACTION_BPS) / 10_000n;
  if (p.mark - p.lo < margin || p.hi - p.mark < margin) return true;
  if (p.rangeExpiry - p.now < REFRESH_EXPIRY_SECS) return true;
  return (p.outOfRangeSince ?? 0n) !== 0n;
}
