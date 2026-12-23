// Reference maths for the keyless risk total (docs/risk-total.md). bigint only, no floats.
// Every bound here comes from public fields: the open proof's band and range, collateral,
// maintenance, funding headroom and the leverage caps. Nothing hidden is read.
import { healthyAt } from './math.mjs';

const F = 10n ** 12n; // FUNDING_SCALE
const BPS = 10n ** 4n;
const sgn = (side) => (side === 0n ? 1n : -1n);

// Per unit of N, how much the health check at (E, m) asks for beyond C * F * E * BPS.
// healthyAt(...) holds  <=>  N * D <= C * F * E * BPS, with the funding term (Inow - Isnap + Fmax) as `fund`.
export function demand({ side, E, m, fund, maintBps }) {
  return fund * E * BPS - sgn(side) * (m - E) * BPS * F + m * maintBps * F;
}

// The largest N for which the health check holds at (E, m); null when any N passes.
function nAt({ side, C, E, m, fund, maintBps }) {
  const D = demand({ side, E, m, fund, maintBps });
  if (D <= 0n) return null;
  return (C * F * E * BPS) / D;
}

// Nmax for one side at open: the largest N any valid open proof for that side could hide.
// Same corners and caps as openOk: E in {bandLo, bandHi}, m in {lo, hi}, N <= C * maxLev, N <= maxNotional.
// Returns 0n when no N >= 1 passes (that side cannot open with these numbers).
export function nmaxAtOpen({ side, C, bandLo, bandHi, lo, hi, Fmax, maintBps, maxLev, maxNotional }) {
  let n = C * maxLev < maxNotional ? C * maxLev : maxNotional;
  for (const E of [bandLo, bandHi]) {
    for (const m of [lo, hi]) {
      const k = nAt({ side, C, E, m, fund: Fmax, maintBps });
      if (k !== null && k < n) n = k;
    }
  }
  return n < 1n ? 0n : n;
}

// Optional tightening at refresh (open question 3 of the spec): the refresh proof shows health at the
// new range for the actual entry, so a side's Nmax can only go down.
export function nmaxAtRefresh({ side, nmax, C, E, lo, hi, Inow, Isnap, Fmax, maintBps }) {
  let n = nmax;
  for (const m of [lo, hi]) {
    const k = nAt({ side, C, E, m, fund: Inow - Isnap + Fmax, maintBps });
    if (k !== null && k < n) n = k;
  }
  return n;
}

// Most a position of this side and size could be paid while the mark stays within its range
// plus a margin of gBps of entry, before funding (funding only lowers payouts: the index never falls).
function sideBound({ side, n, C, E, lo, hi, gBps }) {
  if (n === 0n) return 0n;
  const far = side === 0n ? hi - E : E - lo;
  const dist = (far > 0n ? far : 0n) * BPS + gBps * E; // distance as a fraction of E, times E * BPS
  const den = E * BPS;
  return C + (n * dist + den - 1n) / den; // rounded up
}

// The live bound for one account: the larger of the two sides, capped at tier * maxPayoutMult.
export function liveBound({ nmaxLong, nmaxShort, C, tier, E, lo, hi, gBps, maxPayoutMult }) {
  const a = sideBound({ side: 0n, n: nmaxLong, C, E, lo, hi, gBps });
  const b = sideBound({ side: 1n, n: nmaxShort, C, E, lo, hi, gBps });
  const bound = a > b ? a : b;
  const cap = tier * maxPayoutMult;
  return bound < cap ? bound : cap;
}

// The bound reserved at request_open, before the fill: the worst entry in the band.
export function boundAtRequest(p) {
  const x = liveBound({ ...p, E: p.bandLo });
  const y = liveBound({ ...p, E: p.bandHi });
  return x > y ? x : y;
}

// Sanity hook for tests: healthyAt is the circuit's check.
export { healthyAt };
