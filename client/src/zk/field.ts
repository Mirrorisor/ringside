import { buildPoseidon } from "circomlibjs";
import { ZK_CURVE } from "./curve.js";
import { poseidonBls12381 } from "./poseidon-ref.js";

/** Scalar field order of the proof curve (curve.ts): every secret, commitment and Poseidon value is below it. */
export const FIELD_P = ZK_CURVE.r;

let poseidonP: ReturnType<typeof buildPoseidon> | null = null;

/**
 * Poseidon over the proof curve's scalar field (arity = inputs.length, 2..4 used). BN254: circomlib's parameters.
 * BLS12-381: the reference parameters in poseidon-bls12381.ts, as zk/spec/poseidon.mjs and the circuits use.
 */
export async function poseidon(inputs: bigint[]): Promise<bigint> {
  // Untagged, so not yet what the circuits compute: each caller still has to name its domain (domains.ts).
  if (ZK_CURVE.name === "bls12381") return poseidonBls12381(0n, inputs);
  poseidonP ??= buildPoseidon();
  const p = await poseidonP;
  return p.F.toObject(p(inputs));
}

export function bytesToBigBE(b: Uint8Array): bigint {
  let a = 0n;
  for (const x of b) a = (a << 8n) | BigInt(x);
  return a;
}
