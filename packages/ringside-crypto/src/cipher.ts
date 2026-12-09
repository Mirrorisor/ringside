// SPDX-License-Identifier: Apache-2.0
// Shared-secret -> Rescue key derivation and Rescue in counter (CTR) mode, Arcium-compatible.

import { P, add, sub, bytesToBigIntLE, bigIntToBytesLE, wipe, wipeBig } from './field.js';
import { CIPHER_M, rescueEncryptBlock, rescueKeySchedule, rescuePrimeHash } from './rescue.js';

export const SHARED_SECRET_LENGTH = 32;
export const NONCE_LENGTH = 16;
export const CIPHERTEXT_ELEMENT_LENGTH = 32;

/**
 * Derive the 5-element Rescue key from a 32-byte X25519 shared secret.
 *
 * Arcium's docs say the key is a Rescue-Prime hash of the shared secret "as described in
 * NIST SP 800-56C Rev. 2, Section 4, Option 1" (H(counter || Z || FixedInfo)). The exact
 * field encoding was inferred from black-box behaviour: message = [1, Z, 5], where
 * Z = little-endian(sharedSecret) mod p, the counter is 1 and the fixed info is the
 * single element 5 (the key length in field elements).
 */
export function deriveRescueKey(sharedSecret: Uint8Array): bigint[] {
  if (!(sharedSecret instanceof Uint8Array) || sharedSecret.length !== SHARED_SECRET_LENGTH) {
    throw new RangeError(`sharedSecret must be ${SHARED_SECRET_LENGTH} bytes`);
  }
  const z = bytesToBigIntLE(sharedSecret) % P;
  const msg = [1n, z, BigInt(CIPHER_M)];
  const key = rescuePrimeHash(msg);
  wipeBig(msg);
  return key;
}

function checkNonce(nonce: Uint8Array): bigint {
  if (!(nonce instanceof Uint8Array) || nonce.length !== NONCE_LENGTH) {
    throw new RangeError(`nonce must be ${NONCE_LENGTH} bytes`);
  }
  return bytesToBigIntLE(nonce);
}

/**
 * Rescue-CTR keyed by a shared secret. Counter block i is [nonce, i, 0, 0, 0] (Arcium docs),
 * with the nonce read as a little-endian 128-bit integer; block i covers elements 5i..5i+4.
 * c_j = m_j + KS_j (mod p). There is NO authentication tag: a wrong key or nonce decrypts to
 * garbage without error, and ciphertexts are malleable (additive).
 */
export class RescueCtr {
  #roundKeys: bigint[][] | null;

  constructor(sharedSecret: Uint8Array) {
    const key = deriveRescueKey(sharedSecret);
    this.#roundKeys = rescueKeySchedule(key);
    wipeBig(key);
  }

  #keystream(nonce: Uint8Array, length: number): bigint[] {
    if (!this.#roundKeys) throw new Error('RescueCtr has been disposed');
    const n = checkNonce(nonce);
    const blocks = Math.ceil(length / CIPHER_M);
    const ks: bigint[] = [];
    for (let i = 0; i < blocks; i++) {
      const block = [n, BigInt(i), 0n, 0n, 0n];
      ks.push(...rescueEncryptBlock(this.#roundKeys, block));
    }
    return ks;
  }

  /** Encrypt field elements (each in [0, p)); returns one 32-byte little-endian ciphertext per element. */
  encrypt(plaintext: readonly bigint[], nonce: Uint8Array): Uint8Array[] {
    // Validate every element without exiting early on the first bad one.
    let bad = false;
    for (const x of plaintext) bad = (typeof x !== 'bigint' || x < 0n || x >= P) || bad;
    if (bad) throw new RangeError('plaintext elements must be bigints in [0, p)');
    const ks = this.#keystream(nonce, plaintext.length);
    const out = plaintext.map((x, i) => bigIntToBytesLE(add(x, ks[i]!), CIPHERTEXT_ELEMENT_LENGTH));
    wipeBig(ks);
    return out;
  }

  /**
   * Decrypt 32-byte little-endian ciphertext elements.
   *
   * `nonCanonical` controls ciphertext values >= p (never produced by an honest encryptor):
   *  - 'reject' (default): throw.
   *  - 'reduce': reduce the ciphertext mod p first; the result is always in [0, p).
   *  - 'arcium-compat': mirror the observed behaviour of @arcium-hq/client 0.16.0 (inferred from
   *    black-box vectors): result = c - KS, plus p if that is negative, with no further reduction,
   *    so a non-canonical ciphertext can decrypt to a value >= p. For canonical input all three agree.
   */
  decrypt(
    ciphertext: readonly Uint8Array[],
    nonce: Uint8Array,
    opts: { nonCanonical?: 'reject' | 'reduce' | 'arcium-compat' } = {},
  ): bigint[] {
    const mode = opts.nonCanonical ?? 'reject';
    const values: bigint[] = [];
    let nonCanonical = false;
    for (const c of ciphertext) {
      if (!(c instanceof Uint8Array) || c.length !== CIPHERTEXT_ELEMENT_LENGTH) {
        throw new RangeError(`each ciphertext element must be ${CIPHERTEXT_ELEMENT_LENGTH} bytes`);
      }
      const v = bytesToBigIntLE(c);
      nonCanonical = v >= P || nonCanonical;
      values.push(v);
    }
    // Ciphertexts are public, so branching on canonicity leaks nothing secret.
    if (nonCanonical && mode === 'reject') throw new RangeError('non-canonical ciphertext element (>= p)');
    const ks = this.#keystream(nonce, values.length);
    const out = values.map((v, i) => {
      if (mode === 'arcium-compat') {
        const d = v - ks[i]!;
        return d - (d >> 300n) * P; // adds p iff d < 0, without a data-dependent branch
      }
      return sub(v % P, ks[i]!);
    });
    wipeBig(ks);
    return out;
  }

  /** Best-effort erasure of the expanded key. The instance is unusable afterwards. */
  dispose(): void {
    if (this.#roundKeys) for (const k of this.#roundKeys) wipeBig(k);
    this.#roundKeys = null;
  }
}

/** Increment a 16-byte little-endian nonce by 1 (Arcium MXEs encrypt outputs under nonce + 1). Throws on overflow. */
export function nextNonce(nonce: Uint8Array): Uint8Array {
  const n = checkNonce(nonce) + 1n;
  if (n >> 128n) throw new RangeError('nonce overflow');
  return bigIntToBytesLE(n, NONCE_LENGTH);
}

/** The nonce as the u128 integer Arcium programs take on chain. */
export function nonceToU128(nonce: Uint8Array): bigint {
  return checkNonce(nonce);
}

export { wipe };
