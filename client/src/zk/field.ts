import { buildPoseidon } from "circomlibjs";

/** BN254 scalar field order. */
export const FIELD_P = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;

let poseidonP: ReturnType<typeof buildPoseidon> | null = null;

/** Poseidon (circomlib parameters; arity = inputs.length, 2..4 used). */
export async function poseidon(inputs: bigint[]): Promise<bigint> {
  poseidonP ??= buildPoseidon();
  const p = await poseidonP;
  return p.F.toObject(p(inputs));
}

export function bytesToBigBE(b: Uint8Array): bigint {
  let a = 0n;
  for (const x of b) a = (a << 8n) | BigInt(x);
  return a;
}
