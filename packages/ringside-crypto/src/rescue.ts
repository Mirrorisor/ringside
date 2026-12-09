// SPDX-License-Identifier: Apache-2.0
// Rescue (block cipher, m = 5) and Rescue-Prime (hash, m = 12) over F_{2^255-19}.
//
// Construction sources (see CLEANROOM.md for URLs and what was inferred):
//  - Aly, Ashur, Ben-Sasson, Dhooghe, Szepieniec, "Design of Symmetric-Key Primitives
//    for Advanced Cryptographic Protocols" (ePrint 2019/426, ToSC 2020/3): Rescue round
//    structure (inverse S-box first), key schedule, affine round-constant recurrence.
//  - Szepieniec, Ashur, Dhooghe, "Rescue-Prime: a Standard Specification (SoK)"
//    (ePrint 2020/1143): Rescue-Prime permutation (alpha S-box first), the "Rescue-XLIX"
//    SHAKE256 seed, the round-count formula, sponge padding (Algorithm 2).
//  - Arcium public docs: p = 2^255-19, m = 5 cipher with 10 rounds at 128-bit security,
//    hash rate 7 / capacity 5 / 5 output elements at 256-bit security.
//  - Inferred from black-box behaviour of the public API (not from any library source):
//    48-byte little-endian SHAKE chunks reduced mod p, the Cauchy MDS matrix
//    M[i][j] = 1/(i+j+2), the cipher constant seed and sampling order, and a zero
//    initial round constant in the hash permutation.

import { shake256 } from '@noble/hashes/sha3.js';
import { P, add, inv, invMod, matVec, powPublic, bytesToBigIntLE, wipeBig } from './field.js';

export const ALPHA = 5n;
/** 1/alpha mod (p-1): the inverse S-box exponent. */
export const ALPHA_INV: bigint = invMod(ALPHA, P - 1n);

const BYTES_PER_ELEMENT = 48;

/** Sample `count` field elements from SHAKE256(seed): 48-byte little-endian chunks, each reduced mod p. */
export function shakeElements(seed: string, count: number): bigint[] {
  const stream = shake256(new TextEncoder().encode(seed), { dkLen: BYTES_PER_ELEMENT * count });
  const out: bigint[] = [];
  for (let i = 0; i < count; i++) {
    out.push(bytesToBigIntLE(stream.subarray(BYTES_PER_ELEMENT * i, BYTES_PER_ELEMENT * (i + 1))) % P);
  }
  return out;
}

/** Cauchy MDS matrix M[i][j] = 1/(i + j + 2) (inferred from black-box behaviour). */
export function cauchyMds(m: number): bigint[][] {
  const out: bigint[][] = [];
  for (let i = 0; i < m; i++) {
    const row: bigint[] = [];
    for (let j = 0; j < m; j++) row.push(inv(BigInt(i + j + 2)));
    out.push(row);
  }
  return out;
}

function binomial(n: number, k: number): bigint {
  let r = 1n;
  for (let i = 1; i <= k; i++) r = (r * BigInt(n - k + i)) / BigInt(i);
  return r;
}

/** Rescue-Prime round count (ePrint 2020/1143, get_number_of_rounds). */
export function rescuePrimeRounds(m: number, capacity: number, securityLevel: number, alpha: number): number {
  const rate = m - capacity;
  const dcon = (n: number) => Math.floor(0.5 * (alpha - 1) * m * (n - 1) + 2);
  const v = (n: number) => m * (n - 1) + rate;
  const target = 1n << BigInt(securityLevel);
  let l1 = 1;
  for (; l1 < 25; l1++) {
    const b = binomial(v(l1) + dcon(l1), v(l1));
    if (b * b > target) break;
  }
  return Math.ceil(1.5 * Math.max(5, l1));
}

function sbox(state: bigint[], e: bigint): bigint[] {
  const out = new Array<bigint>(state.length);
  for (let i = 0; i < state.length; i++) out[i] = powPublic(state[i]!, e);
  return out;
}

function addVec(a: readonly bigint[], b: readonly bigint[]): bigint[] {
  const out = new Array<bigint>(a.length);
  for (let i = 0; i < a.length; i++) out[i] = add(a[i]!, b[i]!);
  return out;
}

// ---------------------------------------------------------------- hash (Rescue-Prime)

export const HASH_M = 12;
export const HASH_CAPACITY = 5;
export const HASH_RATE = HASH_M - HASH_CAPACITY; // 7
export const HASH_SECURITY = 256;
export const HASH_DIGEST_LENGTH = 5;

interface HashParams {
  rounds: number;
  mds: bigint[][];
  constants: bigint[][]; // 2N vectors of length m
}
let hashParams: HashParams | undefined;
function getHashParams(): HashParams {
  if (!hashParams) {
    const rounds = rescuePrimeRounds(HASH_M, HASH_CAPACITY, HASH_SECURITY, Number(ALPHA)); // = 8
    const seed = `Rescue-XLIX(${P},${HASH_M},${HASH_CAPACITY},${HASH_SECURITY})`;
    const flat = shakeElements(seed, 2 * HASH_M * rounds);
    const constants: bigint[][] = [];
    for (let r = 0; r < 2 * rounds; r++) constants.push(flat.slice(r * HASH_M, (r + 1) * HASH_M));
    hashParams = { rounds, mds: cauchyMds(HASH_M), constants };
  }
  return hashParams;
}

/** The Rescue-Prime permutation on a 12-element state (alpha S-box first, then 1/alpha). */
export function rescuePrimePermutation(state: readonly bigint[]): bigint[] {
  const { rounds, mds, constants } = getHashParams();
  if (state.length !== HASH_M) throw new RangeError(`state must have ${HASH_M} elements`);
  let s = state.slice();
  for (let r = 0; r < rounds; r++) {
    s = addVec(matVec(mds, sbox(s, ALPHA)), constants[2 * r]!);
    s = addVec(matVec(mds, sbox(s, ALPHA_INV)), constants[2 * r + 1]!);
  }
  return s;
}

/**
 * Rescue-Prime sponge hash (rate 7, capacity 5), padded per Algorithm 2 of ePrint
 * 2020/1143 (append 1, then zeros to a multiple of the rate), output truncated to 5.
 */
export function rescuePrimeHash(message: readonly bigint[]): bigint[] {
  for (const x of message) if (x < 0n || x >= P) throw new RangeError('message element out of field range');
  const padded = [...message, 1n];
  while (padded.length % HASH_RATE !== 0) padded.push(0n);
  let state = new Array<bigint>(HASH_M).fill(0n);
  for (let i = 0; i < padded.length; i += HASH_RATE) {
    for (let j = 0; j < HASH_RATE; j++) state[j] = add(state[j]!, padded[i + j]!);
    state = rescuePrimePermutation(state);
  }
  const out = state.slice(0, HASH_DIGEST_LENGTH);
  wipeBig(state);
  wipeBig(padded);
  return out;
}

// ---------------------------------------------------------------- block cipher (Rescue)

export const CIPHER_M = 5;
export const CIPHER_ROUNDS = 10;
/** SHAKE256 seed for the cipher's round-constant generator (inferred from black-box behaviour). */
export const CIPHER_CONSTANT_SEED = 'encrypt everything, compute anything';

interface CipherParams {
  mds: bigint[][];
  constants: bigint[][]; // 2N+1 vectors c_0..c_2N
}
let cipherParams: CipherParams | undefined;
function getCipherParams(): CipherParams {
  if (!cipherParams) {
    const m = CIPHER_M;
    // Rescue (ePrint 2019/426): c_0 and an affine map (A, b) are sampled, then c_{r} = A c_{r-1} + b.
    const s = shakeElements(CIPHER_CONSTANT_SEED, m * m + 2 * m);
    const A: bigint[][] = [];
    for (let i = 0; i < m; i++) A.push(s.slice(i * m, (i + 1) * m));
    let c = s.slice(m * m, m * m + m);
    const b = s.slice(m * m + m, m * m + 2 * m);
    const constants = [c];
    for (let r = 1; r <= 2 * CIPHER_ROUNDS; r++) {
      c = addVec(matVec(A, c), b);
      constants.push(c);
    }
    cipherParams = { mds: cauchyMds(m), constants };
  }
  return cipherParams;
}

/** Half-round exponent: odd half-rounds use 1/alpha, even use alpha (Rescue order). */
function halfRoundExp(r: number): bigint {
  return r % 2 === 1 ? ALPHA_INV : ALPHA;
}

/** Rescue key schedule: K_0 = key + c_0, K_r = M * sigma_r(K_{r-1}) + c_r. Returns 2N+1 round keys. */
export function rescueKeySchedule(key: readonly bigint[]): bigint[][] {
  if (key.length !== CIPHER_M) throw new RangeError(`key must have ${CIPHER_M} elements`);
  const { mds, constants } = getCipherParams();
  const rk: bigint[][] = [addVec(key, constants[0]!)];
  for (let r = 1; r <= 2 * CIPHER_ROUNDS; r++) {
    rk.push(addVec(matVec(mds, sbox(rk[r - 1]!, halfRoundExp(r))), constants[r]!));
  }
  return rk;
}

/** Rescue block encryption of one 5-element block under expanded round keys. */
export function rescueEncryptBlock(roundKeys: readonly (readonly bigint[])[], block: readonly bigint[]): bigint[] {
  const { mds } = getCipherParams();
  let s = addVec(block, roundKeys[0]!);
  for (let r = 1; r <= 2 * CIPHER_ROUNDS; r++) {
    s = addVec(matVec(mds, sbox(s, halfRoundExp(r))), roundKeys[r]!);
  }
  return s;
}
