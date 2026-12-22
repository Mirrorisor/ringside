// The Poseidon of the circuits: the reference Poseidon (spec/poseidon-ref.mjs) over BLS12-381's scalar field with
// spec/poseidon-bls12381.json, tagged by purpose (spec/domains.json). circuits/lib/poseidon_ref.circom computes the
// same with poseidon_constants_bls12381.circom and domains.circom.
import fs from 'node:fs';
import { CURVE } from './curve.mjs';
import { loadParams, hash } from './poseidon-ref.mjs';
import { lookupDomain } from './domains.mjs';

if (CURVE.name !== 'bls12381') throw new Error(`spec/poseidon.mjs: no Poseidon parameters for ${CURVE.name}`);
const params = loadParams(JSON.parse(fs.readFileSync(new URL('./poseidon-bls12381.json', import.meta.url), 'utf8')));

/** Poseidon(inputs) for the purpose `name`; the registry fixes how many inputs that purpose takes. */
export function poseidon(name, inputs) {
  return hash(inputs.map((x) => BigInt(x)), params, lookupDomain(name, inputs.length));
}
