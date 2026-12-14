import { buildPoseidon } from "circomlibjs";
import { ZK_CURVE } from "./curve.js";

/** Scalar field order of the proof curve (curve.ts): every secret, commitment and Poseidon value is below it. */
export const FIELD_P = ZK_CURVE.r;

let poseidonP: ReturnType<typeof buildPoseidon> | null = null;

/** Poseidon over the proof curve's scalar field (BN254: circomlib parameters; arity = inputs.length, 2..4 used). */
export async function poseidon(inputs: bigint[]): Promise<bigint> {
  if (ZK_CURVE.name !== "bn254") throw new Error(`poseidon: no parameters for ${ZK_CURVE.name} yet`);
  poseidonP ??= buildPoseidon();
  const p = await poseidonP;
  return p.F.toObject(p(inputs));
}

export function bytesToBigBE(b: Uint8Array): bigint {
  let a = 0n;
  for (const x of b) a = (a << 8n) | BigInt(x);
  return a;
}
