/**
 * Checks a ladder's refresh proofs off chain, exactly as `refresh_delegated` would (docs/watchtower.md section 8, step 10): the public
 * inputs are built from the chain, the ladder header and the grid, never from anything the uploader claims about the position.
 */
import * as snarkjs from "snarkjs";
import { bls12_381 } from "@noble/curves/bls12-381.js";
import type { PublicKey } from "@solana/web3.js";
import { g1Compressed, g2Compressed } from "./bls12381.js";
import type { ProofBytes } from "./program.js";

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

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Reverses `encodeProof` (compressed BLS12-381, `a` already negated) into snarkjs's proof object. Throws unless every part is the one
 * canonical encoding of a point of the right group: decompression checks curve and subgroup, and the point must encode back to the bytes.
 */
export function snarkProof(p: ProofBytes): { pi_a: string[]; pi_b: string[][]; pi_c: string[]; protocol: "groth16"; curve: "bls12381" } {
  if (p.a.length !== 48 || p.b.length !== 96 || p.c.length !== 48) throw new Error("proof parts must be 48, 96 and 48 bytes");
  const g1 = (b: Uint8Array): string[] => {
    const { x, y } = bls12_381.G1.Point.fromBytes(b).toAffine();
    return [x.toString(), y.toString(), "1"];
  };
  const negA = g1(p.a);
  const b = bls12_381.G2.Point.fromBytes(p.b).toAffine();
  const pi_b = [[b.x.c0.toString(), b.x.c1.toString()], [b.y.c0.toString(), b.y.c1.toString()], ["1", "0"]];
  const pi_c = g1(p.c);
  // Encoding with `negate` gives back the wire `a`, so these are the coordinates of A = -(-A).
  const q = bls12_381.fields.Fp.ORDER;
  const pi_a = [negA[0], ((q - BigInt(negA[1])) % q).toString(), "1"];
  if (!sameBytes(g1Compressed(pi_a, true), p.a) || !sameBytes(g2Compressed(pi_b), p.b) || !sameBytes(g1Compressed(pi_c), p.c)) {
    throw new Error("proof parts are not canonical");
  }
  return { pi_a, pi_b, pi_c, protocol: "groth16", curve: "bls12381" };
}

export type RefreshVerifier = (proof: ProofBytes, pub: RefreshPublic) => Promise<boolean>;

/** Checks a proof against public signals already in the circuit's order (a batch re-checking its own saved proofs). */
export function signalsVerifier(vkey: unknown): (proof: ProofBytes, signals: string[]) => Promise<boolean> {
  return async (proof, signals) => {
    try {
      return await snarkjs.groth16.verify(vkey as object, signals, snarkProof(proof));
    } catch {
      return false;
    }
  };
}

/**
 * A verifier for the refresh circuit's key (zk/spec/vkeys/refresh_vkey.json, the key the program embeds). Throws for a key that cannot be
 * that one (another curve, another number of public inputs); the verifier itself never throws: false on any error.
 */
export function refreshVerifier(vkey: unknown): RefreshVerifier {
  const k = vkey as { curve?: string; nPublic?: number };
  if (k?.curve !== "bls12381" || k.nPublic !== 15) throw new Error("the refresh verifying key must be a bls12381 key with 15 public inputs");
  return async (proof, pub) => {
    try {
      return await snarkjs.groth16.verify(vkey as object, refreshSignals(pub), snarkProof(proof));
    } catch {
      return false;
    }
  };
}
