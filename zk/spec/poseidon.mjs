// Poseidon for the configured curve (spec/curve.json). On BN254 this is circomlib's Poseidon
// (circomlibjs), the parameters the circuits use through circomlib/circuits/poseidon.circom.
import { CURVE } from './curve.mjs';
import { buildPoseidon } from 'circomlibjs';

let impl;
if (CURVE.name === 'bn254') {
  const p = await buildPoseidon();
  impl = (inputs) => p.F.toObject(p(inputs));
} else {
  throw new Error(`spec/poseidon.mjs: no Poseidon parameters for ${CURVE.name} yet`);
}

/** Poseidon(inputs) over the curve's scalar field; inputs.length = 1..4 is what Ringside uses. */
export function poseidon(inputs) {
  return impl(inputs.map((x) => BigInt(x)));
}
