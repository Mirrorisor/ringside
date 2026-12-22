// Reference maths for the private perps circuits. bigint only, no floats.
import { poseidon } from './poseidon.mjs';

const F = 10n ** 12n; // FUNDING_SCALE
const BPS = 10n ** 4n;
const sgn = (side) => (side === 0n ? 1n : -1n);
const below = (x, bits) => x >= 0n && x < 1n << BigInt(bits);

// +/- N*(M-E): PnL multiplied through by E.
export function pnlScaled({ side, N, E, M }) {
  return sgn(side) * N * (M - E);
}

// (C*1e12 - N*(Inow-Isnap+Fmax))*E*1e4 +/- N*(m-E)*1e4*1e12 >= N*m*maintBps*1e12
export function healthyAt({ side, N, C, E, m, Inow, Isnap, Fmax, maintBps }) {
  const lhs = (C * F - N * (Inow - Isnap + Fmax)) * E * BPS + sgn(side) * N * (m - E) * BPS * F;
  const rhs = N * m * maintBps * F;
  return lhs >= rhs;
}

// Linear in m: both ends suffice.
export function healthyOverRange(p) {
  const { lo, hi, ...rest } = p;
  return healthyAt({ ...rest, m: lo }) && healthyAt({ ...rest, m: hi });
}

// The open circuit's domain first (circuits/open.circom, HealthAt), then its size limits and health corners.
export function openOk({ side, N, C, bandLo, bandHi, lo, hi, Fmax, maintBps, maxLev, maxNotional }) {
  if (side !== 0n && side !== 1n) return false;
  if (typeof maxLev !== 'bigint' && !Number.isInteger(maxLev)) return false;
  const levCap = BigInt(maxLev);
  if (levCap < 0n || levCap > 100n) return false;
  if (!below(N, 48) || !below(C, 48) || !below(maxNotional, 48) || !below(Fmax, 80) || !below(maintBps, 14)) return false;
  if (![bandLo, bandHi, lo, hi].every((x) => x >= 1n && below(x, 96))) return false;
  if (N < 1n || N > C * levCap || N > maxNotional) return false;
  for (const E of [bandLo, bandHi]) {
    for (const m of [lo, hi]) {
      if (!healthyAt({ side, N, C, E, m, Inow: 0n, Isnap: 0n, Fmax, maintBps })) return false;
    }
  }
  return true;
}

export function payout({ side, N, C, E, M, Iclose, Isnap, maxPayoutMult }) {
  let num = (C * F - N * (Iclose - Isnap)) * E + sgn(side) * N * (M - E) * F;
  if (num < 0n) num = 0n;
  const p = num / (E * F);
  const cap = C * maxPayoutMult;
  return p > cap ? cap : p;
}

// Poseidon(4) over [ownerSecret, side, N, salt] in the commitment domain.
export function commitment({ ownerSecret, side, N, salt }) {
  return poseidon('ringside/zk/commit/v1', [ownerSecret, side, N, salt]);
}
