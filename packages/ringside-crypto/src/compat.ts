// SPDX-License-Identifier: Apache-2.0
// Drop-in shapes for code written against @arcium-hq/client's documented RescueCipher API
// (constructor(sharedSecret); encrypt(bigint[], nonce) -> number[][]; decrypt(number[][], nonce) -> bigint[]).
// Written from the public API reference only.

import { RescueCtr } from './cipher.js';
import { bigIntToBytesLE, bytesToBigIntLE } from './field.js';

export class RescueCipher {
  readonly #ctr: RescueCtr;
  constructor(sharedSecret: Uint8Array) {
    this.#ctr = new RescueCtr(sharedSecret);
  }
  encrypt(plaintext: bigint[], nonce: Uint8Array): number[][] {
    return this.#ctr.encrypt(plaintext, nonce).map((c) => Array.from(c));
  }
  decrypt(ciphertext: number[][], nonce: Uint8Array): bigint[] {
    return this.#ctr.decrypt(ciphertext.map((c) => Uint8Array.from(c)), nonce, { nonCanonical: 'arcium-compat' });
  }
  dispose(): void {
    this.#ctr.dispose();
  }
}

/** Little-endian bytes -> bigint. */
export function deserializeLE(bytes: Uint8Array): bigint {
  return bytesToBigIntLE(bytes);
}

/** bigint -> little-endian bytes of the given length (throws if it does not fit). */
export function serializeLE(val: bigint, lengthInBytes: number): Uint8Array {
  return bigIntToBytesLE(val, lengthInBytes);
}
