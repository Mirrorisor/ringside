import * as snarkjs from "snarkjs";
import type { Witness } from "./inputs.js";
import { ZK_CURVE } from "./curve.js";
import { g1Compressed, g2Compressed } from "./bls12381.js";

export type Circuit = "open" | "refresh" | "settle";
/** Node: file paths or Uint8Arrays. Browser: Uint8Arrays (fetched from /zk/). */
export interface ProverFiles { wasm: Uint8Array | string; zkey: Uint8Array | string }
export interface ZkProofBytes { a: Uint8Array; b: Uint8Array; c: Uint8Array; publicSignals: string[] }

/**
 * The program's wire proof (BLS12-381, compressed, as zk/scripts/make-fixtures.mjs): a = -A (48 bytes),
 * b = B (96), c = C (48); 192 bytes in all.
 */
export function encodeProof(proof: { pi_a: string[]; pi_b: string[][]; pi_c: string[] }): { a: Uint8Array; b: Uint8Array; c: Uint8Array } {
  if (ZK_CURVE.name !== "bls12381") throw new Error(`encodeProof: the program verifies BLS12-381 proofs, not ${ZK_CURVE.name}`);
  return { a: g1Compressed(proof.pi_a, true), b: g2Compressed(proof.pi_b), c: g1Compressed(proof.pi_c) };
}

/** Proves on this device. The witness holds the position secret: never log or transmit it. */
export async function prove(circuit: Circuit, witness: Witness, files: ProverFiles): Promise<ZkProofBytes> {
  void circuit; // the wasm/zkey pair selects the circuit; kept in the signature for call-site clarity
  const { proof, publicSignals } = await snarkjs.groth16.fullProve(witness, files.wasm, files.zkey);
  return { ...encodeProof(proof), publicSignals };
}

/** snarkjs keeps wasm worker threads alive in node; call this when finished (tests, scripts). */
export async function terminateProver(): Promise<void> {
  const c = (globalThis as unknown as Record<string, { terminate?: () => Promise<void> } | undefined>)[`curve_${ZK_CURVE.snarkjs}`];
  await c?.terminate?.();
}
