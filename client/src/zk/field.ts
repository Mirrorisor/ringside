import { ZK_CURVE } from "./curve.js";
import { DOMAINS, type DomainName } from "./domains.js";
import { poseidonBls12381 } from "./poseidon-ref.js";

/** Scalar field order of the proof curve (curve.ts): every secret, commitment and Poseidon value is below it. */
export const FIELD_P = ZK_CURVE.r;

/**
 * Poseidon for the purpose `name`, as zk/spec/poseidon.mjs and the circuits compute it: the reference parameters in
 * poseidon-bls12381.ts over BLS12-381's scalar field, tagged with the name's domain (domains.ts). The registry fixes
 * how many inputs each purpose takes.
 */
export async function poseidon(name: DomainName, inputs: bigint[]): Promise<bigint> {
  if (!Object.hasOwn(DOMAINS, name)) throw new Error(`poseidon: unknown domain ${name}`);
  const { arity, value } = DOMAINS[name];
  if (inputs.length !== arity) throw new Error(`poseidon: ${name} takes ${arity} inputs, not ${inputs.length}`);
  return poseidonBls12381(value, inputs);
}

export function bytesToBigBE(b: Uint8Array): bigint {
  let a = 0n;
  for (const x of b) a = (a << 8n) | BigInt(x);
  return a;
}
