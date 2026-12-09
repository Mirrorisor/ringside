// Reference maths for the private perps circuits. bigint only, no floats.
import { buildPoseidon } from 'circomlibjs';

const F = 10n ** 12n; // FUNDING_SCALE
const BPS = 10n ** 4n;
const sgn = (side) => (side === 0n ? 1n : -1n);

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

export function openOk({ side, N, C, bandLo, bandHi, lo, hi, Fmax, maintBps, maxLev, maxNotional }) {
  if (N < 1n || N > C * maxLev || N > maxNotional) return false;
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

// circomlib-compatible Poseidon(4) over [ownerSecret, side, N, salt]; built once.
const poseidon = await buildPoseidon();
export function commitment({ ownerSecret, side, N, salt }) {
  return poseidon.F.toObject(poseidon([ownerSecret, side, N, salt]));
}
