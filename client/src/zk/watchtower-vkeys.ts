/**
 * The watchtower's copies of the three verifying keys, checked at start against the IDL's KEYS_FINGERPRINT: the first 8 bytes of the sha256
 * of the key bytes the program carries, open then refresh then settle, as zk/scripts/vk-common.mjs computes it (`vkeySetHash`).
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { ZK_CURVES } from "./curve.js";
import type { ProofId } from "./proofid.js";

const FQ_BYTES = 48;

/** An Fq element, 48 bytes big-endian. */
function fq(v: string): Buffer {
  const x = BigInt(v);
  if (x < 0n || x >= ZK_CURVES.bls12381.q) throw new Error("verifying key: coordinate out of range");
  return Buffer.from(x.toString(16).padStart(2 * FQ_BYTES, "0"), "hex");
}
const infinity = (bytes: number): Buffer => { const b = Buffer.alloc(bytes); b[0] = 0x40; return b; };
/** snarkjs G1 [x, y, z] as the program holds it: x || y. */
function g1(p: string[]): Buffer {
  if (BigInt(p[2]) === 0n) return infinity(2 * FQ_BYTES);
  if (BigInt(p[2]) !== 1n) throw new Error("verifying key: G1 point not affine");
  return Buffer.concat([fq(p[0]), fq(p[1])]);
}
/** snarkjs G2 [[x0, x1], [y0, y1], [z0, z1]] as the program holds it: x.c1 || x.c0 || y.c1 || y.c0. */
function g2(p: string[][]): Buffer {
  if (BigInt(p[2][0]) === 0n && BigInt(p[2][1]) === 0n) return infinity(4 * FQ_BYTES);
  if (BigInt(p[2][0]) !== 1n || BigInt(p[2][1]) !== 0n) throw new Error("verifying key: G2 point not affine");
  return Buffer.concat([fq(p[0][1]), fq(p[0][0]), fq(p[1][1]), fq(p[1][0])]);
}

interface Vkey { curve?: string; protocol?: string; vk_alpha_1: string[]; vk_beta_2: string[][]; vk_gamma_2: string[][]; vk_delta_2: string[][]; IC: string[][] }

/** The fingerprint of the three keys (snarkjs JSON): 16 lower-case hex digits, as `ProofId.fingerprint`. */
export function vkeySetFingerprint(open: unknown, refresh: unknown, settle: unknown): string {
  const hash = createHash("sha256");
  for (const k of [open, refresh, settle] as Vkey[]) {
    if (k?.curve !== "bls12381" || k.protocol !== "groth16") throw new Error("verifying key: need a BLS12-381 Groth16 key");
    for (const b of [g1(k.vk_alpha_1), g2(k.vk_beta_2), g2(k.vk_gamma_2), g2(k.vk_delta_2), ...k.IC.map(g1)]) hash.update(b);
  }
  return hash.digest("hex").slice(0, 16);
}

const read = (path: string): unknown => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`cannot read the verifying key ${basename(path)}`);
  }
};

/**
 * Reads the refresh key at `refreshPath` and `open_vkey.json` and `settle_vkey.json` beside it, and returns the refresh key. Throws unless
 * the three are the keys `proof` (from the IDL) names.
 */
export function loadRefreshVkey(refreshPath: string, proof: ProofId): unknown {
  const sibling = (c: string) => read(join(dirname(refreshPath), `${c}_vkey.json`));
  const refresh = read(refreshPath);
  const got = vkeySetFingerprint(sibling("open"), refresh, sibling("settle"));
  if (got !== proof.fingerprint) {
    throw new Error(`the verifying keys (fingerprint ${got}) are not the ones the IDL names (${proof.fingerprint}): rebuild the watchtower from one checkout`);
  }
  return refresh;
}
