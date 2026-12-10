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

/**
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
