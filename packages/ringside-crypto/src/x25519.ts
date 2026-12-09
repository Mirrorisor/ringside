// SPDX-License-Identifier: Apache-2.0
// X25519 (RFC 7748) via @noble/curves (MIT), which uses a constant-time-minded Montgomery ladder.

import { x25519 as nobleX25519 } from '@noble/curves/ed25519.js';
import { randomBytes } from '@noble/hashes/utils.js';
import { bytesEqual } from './field.js';

export interface KeyPair {
  secretKey: Uint8Array;
  publicKey: Uint8Array;
}

export function generateKeyPair(): KeyPair {
  const secretKey = nobleX25519.utils.randomSecretKey();
  return { secretKey, publicKey: nobleX25519.getPublicKey(secretKey) };
}

export function getPublicKey(secretKey: Uint8Array): Uint8Array {
  return nobleX25519.getPublicKey(secretKey);
}

const ZERO32 = new Uint8Array(32);

/**
 * X25519 shared secret. Rejects an all-zero result (low-order peer key, RFC 7748 section 6.1)
 * with a constant-time comparison.
 */
export function getSharedSecret(secretKey: Uint8Array, peerPublicKey: Uint8Array): Uint8Array {
  if (peerPublicKey.length !== 32) throw new RangeError('public key must be 32 bytes');
  const ss = nobleX25519.getSharedSecret(secretKey, peerPublicKey);
  if (bytesEqual(ss, ZERO32)) throw new Error('X25519 produced an all-zero shared secret (low-order public key)');
  return ss;
}

/** 16 random bytes from the platform CSPRNG. */
export function randomNonce(): Uint8Array {
  return randomBytes(16);
}
