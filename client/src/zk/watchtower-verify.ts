/**
 * Checks a ladder's refresh proofs off chain, exactly as `refresh_delegated` would (docs/watchtower.md section 8, step 10): the public
 * inputs are built from the chain, the ladder header and the grid, never from anything the uploader claims about the position.
 */
import * as snarkjs from "snarkjs";
import type { PublicKey } from "@solana/web3.js";
import type { ProofBytes } from "./program.js";

const FQ = 21888242871839275222246405745257275088696311157297823662689037894645226208583n;

/** The public fields of `inputs::RefreshPublic` (programs/ringside_zk_perps/src/inputs.rs). */
export interface RefreshPublic {
  commitment: Uint8Array;
  /** Collateral C (u64). */
  c: bigint;
  /** Entry mark E (Q64). */
  e: bigint;
  iSnap: bigint;
  iNow: bigint;
  fmax: bigint;
  lo: bigint;
  hi: bigint;
  maintBps: number;
  account: PublicKey;
  owner: PublicKey;
  seq: bigint;
  paramsVersion: number;
}

const beInt = (b: Uint8Array): bigint => b.reduce((v, x) => (v << 8n) | BigInt(x), 0n);

/** A key as the program splits it: the first 16 bytes and the last 16, each as an integer (`split_key`). */
export function splitKey(k: PublicKey): [bigint, bigint] {
  const b = k.toBytes();
  return [beInt(b.subarray(0, 16)), beInt(b.subarray(16))];
}

/** The 15 public signals in the program's order, as decimal strings (snarkjs's form). */
export function refreshSignals(p: RefreshPublic): string[] {
  if (p.commitment.length !== 32) throw new Error("commitment must be 32 bytes");
  const [ah, al] = splitKey(p.account);
  const [oh, ol] = splitKey(p.owner);
  return [beInt(p.commitment), p.c, p.e, p.iSnap, p.iNow, p.fmax, p.lo, p.hi, BigInt(p.maintBps), ah, al, oh, ol, p.seq, BigInt(p.paramsVersion)].map(
    (v) => v.toString(),
  );
}

/** Reverses `encodeProof` (groth16-solana layout: a negated, G2 as x.c1 || x.c0 || y.c1 || y.c0) into snarkjs's proof object. */
export function snarkProof(p: ProofBytes): { pi_a: string[]; pi_b: string[][]; pi_c: string[]; protocol: "groth16"; curve: "bn128" } {
  if (p.a.length !== 64 || p.b.length !== 128 || p.c.length !== 64) throw new Error("proof parts must be 64, 128 and 64 bytes");
  const w = (b: Uint8Array, i: number): bigint => beInt(b.subarray(32 * i, 32 * i + 32));
  const ay = w(p.a, 1);
  return {
    pi_a: [w(p.a, 0).toString(), ((FQ - ay) % FQ).toString(), "1"],
    pi_b: [
      [w(p.b, 1).toString(), w(p.b, 0).toString()],
      [w(p.b, 3).toString(), w(p.b, 2).toString()],
      ["1", "0"],
    ],
    pi_c: [w(p.c, 0).toString(), w(p.c, 1).toString(), "1"],
    protocol: "groth16",
    curve: "bn128",
  };
}

export type RefreshVerifier = (proof: ProofBytes, pub: RefreshPublic) => Promise<boolean>;

/** A verifier for the refresh circuit's key (zk/spec/vkeys/refresh_vkey.json, the key the program embeds). Never throws: false on any error. */
export function refreshVerifier(vkey: unknown): RefreshVerifier {
  return async (proof, pub) => {
    try {
      return await snarkjs.groth16.verify(vkey, refreshSignals(pub), snarkProof(proof));
    } catch {
      return false;
    }
  };
}
