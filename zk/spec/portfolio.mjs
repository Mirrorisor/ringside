// Reference maths for private portfolio margin (docs/margin.md, margin PR 0). bigint only, no floats.
// The circuits in margin PR 3 to 5 and the program in PR 7 to 9 must match these functions and the
// vectors in zk/test/portfolio.test.mjs.
import { healthyAt } from './math.mjs';

const F = 10n ** 12n; // FUNDING_SCALE
const BPS = 10n ** 4n;
const sgn = (side) => (side === 0n ? 1n : -1n);

export const MAX_LEGS = 4;

// One leg's health demand per unit of N at (E, m), the same terms as healthyAt:
// healthyAt holds  <=>  N * demand <= C * F * E * BPS.
export function demand({ side, E, m, fund, maintBps }) {
  return fund * E * BPS - sgn(side) * (m - E) * BPS * F + m * maintBps * F;
}

// The corner of the band and range where a leg is least healthy. Divided by E, the demand is
// fund*BPS + (m/E) * F * (maintBps - s*BPS) + s*BPS*F, linear in m/E with a coefficient of sign -s
// (maintBps < BPS), so a long is worst at the lowest m/E (m = lo, E = bandHi) and a short at the
// highest (m = hi, E = bandLo). This is the single-corner argument the outside review checks.
export function worstCorner({ side, bandLo, bandHi, lo, hi }) {
  return side === 0n ? { E: bandHi, m: lo } : { E: bandLo, m: hi };
}

const ceilDiv = (a, b) => { // b > 0, a any sign
  const q = a / b; // truncates toward zero
  return q * b < a ? q + 1n : q;
};

// The hidden quotient the circuit takes for one leg: N * demand / (E * BPS), rounded up (against the
// trader: a loss rounds up, a gain rounds toward zero). The circuit checks it by multiplying back.
export function legQuotient({ side, N, E, m, fund, maintBps }) {
  return ceilDiv(N * demand({ side, E, m, fund, maintBps }), E * BPS);
}

// What the circuit constrains for a claimed quotient q: q * den >= num and q * den < num + den.
export function quotientOk(q, { side, N, E, m, fund, maintBps }) {
  const num = N * demand({ side, E, m, fund, maintBps });
  const den = E * BPS;
  return q * den >= num && q * den < num + den;
}

// The account inequality: the sum of the legs' quotients at their given (E, m) is at most C * F.
export function portfolioHealthyAt({ C, legs, fund, maintBps }) {
  let sum = 0n;
  for (const l of legs) sum += legQuotient({ ...l, fund, maintBps });
  return sum <= C * F;
}

// Per-leg caps: N >= 1, N <= legTier * maxLev, N <= maxNotional; 1 to MAX_LEGS legs.
function capsOk({ legs, maxLev, maxNotional }) {
  if (legs.length < 1 || legs.length > MAX_LEGS) return false;
  return legs.every((l) => l.N >= 1n && l.N <= l.legTier * maxLev && l.N <= maxNotional);
}

const below = (x, bits) => x >= 0n && x < 1n << BigInt(bits);

// The domain openOk (math.mjs) checks first, taken per leg.
function domainOk({ C, legs, Fmax, maintBps, maxLev, maxNotional }) {
  if (typeof maxLev !== 'bigint' && !Number.isInteger(maxLev)) return false;
  if (BigInt(maxLev) < 0n || BigInt(maxLev) > 100n) return false;
  if (!below(C, 48) || !below(maxNotional, 48) || !below(Fmax, 80) || !below(maintBps, 14)) return false;
  // The one-corner argument needs a maintenance margin below 100% (as the program does) and ends in order.
  if (maintBps >= BPS || legs.some((l) => l.lo > l.hi || l.bandLo > l.bandHi)) return false;
  return legs.every((l) => (l.side === 0n || l.side === 1n) && below(l.N, 48) && below(l.legTier, 48) &&
    [l.bandLo, l.bandHi, l.lo, l.hi].every((x) => x >= 1n && below(x, 96)));
}

// The portfolio open check: the domain, caps per leg, then one inequality at each leg's worst corner.
export function portfolioOpenOk({ C, legs, Fmax, maintBps, maxLev, maxNotional }) {
  if (!domainOk({ C, legs, Fmax, maintBps, maxLev, maxNotional })) return false;
  if (!capsOk({ legs, maxLev, maxNotional })) return false;
  const at = legs.map((l) => ({ side: l.side, N: l.N, ...worstCorner(l) }));
  return portfolioHealthyAt({ C, legs: at, fund: Fmax, maintBps });
}

// Reference for tests only: the same check over every combination of the four corners of every leg.
// Equal to portfolioOpenOk when the single-corner argument holds.
export function portfolioOpenOkAllCorners({ C, legs, Fmax, maintBps, maxLev, maxNotional }) {
  if (!capsOk({ legs, maxLev, maxNotional })) return false;
  const corners = (l) => [[l.bandLo, l.lo], [l.bandLo, l.hi], [l.bandHi, l.lo], [l.bandHi, l.hi]];
  const rec = (i, acc) => {
    if (i === legs.length) return portfolioHealthyAt({ C, legs: acc, fund: Fmax, maintBps });
    return corners(legs[i]).every(([E, m]) => rec(i + 1, [...acc, { side: legs[i].side, N: legs[i].N, E, m }]));
  };
  return rec(0, []);
}

// A one-leg portfolio is today's open check with the leg tier as the cap base (sanity hook for tests).
export { healthyAt };

// Settle: each leg's profit or loss is public. A winning leg's market pays its gain, capped at
// legTier * maxPayoutMult, into the escrow; each losing leg's market is paid its loss from the escrow;
// the trader gets the rest, never below zero. When collateral plus capped gains do not cover the
// losses, the losing markets share what is there pro rata to their losses (floor; the leftover base
// units go to the losing legs in order, one each), and the rest is a loss to their LPs.
// Returns per-leg market flows (positive: the market's vault receives), the trader's payout and the
// shortfall per leg. Conserves: sum(flows) + payout == collateral.
export function settleFlows({ collateral, legs }) {
  const flows = legs.map(() => 0n);
  const shortfall = legs.map(() => 0n);
  let pot = collateral;
  legs.forEach((l, i) => {
    if (l.pnl > 0n) {
      const cap = l.legTier * l.maxPayoutMult;
      const g = l.pnl < cap ? l.pnl : cap;
      flows[i] = -g;
      pot += g;
    }
  });
  const losers = legs.map((l, i) => [i, l.pnl < 0n ? -l.pnl : 0n]).filter(([, x]) => x > 0n);
  const owed = losers.reduce((s, [, x]) => s + x, 0n);
  if (pot >= owed) {
    for (const [i, x] of losers) flows[i] = x;
    return { flows, payout: pot - owed, shortfall };
  }
  let paid = 0n;
  for (const [i, x] of losers) { flows[i] = (pot * x) / owed; paid += flows[i]; }
  let left = pot - paid; // < losers.length
  for (const [i] of losers) { if (left === 0n) break; flows[i] += 1n; left -= 1n; }
  for (const [i, x] of losers) shortfall[i] = x - flows[i];
  return { flows, payout: 0n, shortfall };
}

// Field sizes. Largest magnitudes the circuits hold, from the program's limits: N < 2^36 (max_notional),
// prices < 2^96 (Q64.64 below 2^32), funding term < 2^80, F < 2^40, BPS < 2^14, and ranges no wider
// than +-50% so m/E < 2 at every corner. All counts are bits of magnitude; a signed comparison needs one more.
export const BOUNDS = { nBits: 36n, priceBits: 96n, fundBits: 80n, fBits: 40n, bpsBits: 14n };
export function fieldBits() {
  const { nBits, priceBits, fundBits, fBits, bpsBits } = BOUNDS;
  const max = (...xs) => xs.reduce((a, b) => (a > b ? a : b));
  const demandBits = max(fundBits + priceBits + bpsBits, priceBits + bpsBits + fBits) + 2n; // three terms
  const denBits = priceBits + bpsBits;       // E * BPS
  const numBits = nBits + demandBits;        // N * demand
  const checkBits = numBits + 1n;            // q * den lies in [num, num + den)
  const qBits = nBits + max(fundBits, fBits + 2n) + 2n; // |q| <= N * (fund + 4F) with m/E < 2
  const sumBits = qBits + 2n;                // four legs, against C * F
  return { demandBits, denBits, numBits, checkBits, qBits, sumBits };
}
