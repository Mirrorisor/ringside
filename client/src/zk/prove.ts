import * as snarkjs from "snarkjs";
import type { Witness } from "./inputs.js";
import { ZK_CURVE } from "./curve.js";

export type Circuit = "open" | "refresh" | "settle";
/** Node: file paths or Uint8Arrays. Browser: Uint8Arrays (fetched from /zk/). */
export interface ProverFiles { wasm: Uint8Array | string; zkey: Uint8Array | string }
export interface ZkProofBytes { a: Uint8Array; b: Uint8Array; c: Uint8Array; publicSignals: string[] }

/** Base field of the proof curve (point coordinates). The 32-byte layout below is BN254's. */
const FQ = ZK_CURVE.q;

function be32(x: bigint | string): Uint8Array {
  let v = BigInt(x);
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0; i--) { out[i] = Number(v & 0xffn); v >>= 8n; }
  return out;
}
const cat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

/** Same encoding as zk/scripts/make-fixtures.mjs (groth16-solana): a is negated; G2 is x.c1||x.c0||y.c1||y.c0. */
export function encodeProof(proof: { pi_a: string[]; pi_b: string[][]; pi_c: string[] }): { a: Uint8Array; b: Uint8Array; c: Uint8Array } {
  const { pi_a: A, pi_b: Bq, pi_c: Cc } = proof;
  return {
    a: cat(be32(A[0]), be32((FQ - BigInt(A[1])) % FQ)),
    b: cat(be32(Bq[0][1]), be32(Bq[0][0]), be32(Bq[1][1]), be32(Bq[1][0])),
    c: cat(be32(Cc[0]), be32(Cc[1])),
  };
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
