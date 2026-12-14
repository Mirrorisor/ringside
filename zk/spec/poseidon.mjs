// Poseidon for the configured curve (spec/curve.json).
//   bn254:    circomlib's Poseidon (circomlibjs), what circomlib/circuits/poseidon.circom computes.
//   bls12381: the reference Poseidon (spec/poseidon-ref.mjs) with spec/poseidon-bls12381.json, what
//             circuits/lib/poseidon_ref.circom computes with poseidon_constants_bls12381.circom.
import fs from 'node:fs';
import { CURVE } from './curve.mjs';
import { loadParams, hash } from './poseidon-ref.mjs';

let impl;
if (CURVE.name === 'bn254') {
  const { buildPoseidon } = await import('circomlibjs');
  const p = await buildPoseidon();
  impl = (inputs) => p.F.toObject(p(inputs));
} else if (CURVE.name === 'bls12381') {
  const params = loadParams(JSON.parse(fs.readFileSync(new URL('./poseidon-bls12381.json', import.meta.url), 'utf8')));
  impl = (inputs) => hash(inputs, params);
} else {
  throw new Error(`spec/poseidon.mjs: no Poseidon parameters for ${CURVE.name}`);
}

/** Poseidon(inputs) over the curve's scalar field; inputs.length = 1..4 is what Ringside uses. */
export function poseidon(inputs) {
  return impl(inputs.map((x) => BigInt(x)));
}
