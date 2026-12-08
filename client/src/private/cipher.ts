/**
 * Order encryption interface for the private market.
 *
 * The shape follows Arcium's client flow exactly (see /workspace/ringside-arcium/liqcheck/scripts/bench.ts):
 *   shared = x25519(clientSecret, mxePublicKey); cipher = new RescueCipher(shared);
 *   ciphertexts = cipher.encrypt(fields, nonce16)  -> five 32-byte blocks
 *   open_position(..., ciphertexts, clientPublicKey, deserializeLE(nonce))
 * Two implementations:
 *   - `arcium.ts`  ArciumOrderCipher: the real @arcium-hq/client RescueCipher + x25519 (REAL).
 *   - `MockOrderCipher` below: same shape, NO encryption, for UI work and tests only (MOCK, INSECURE).
 * Swap by passing a different OrderCipher; nothing else changes. No DOM or browser globals.
 */
import { encodePosition, decodePosition, POSITION_CT_COUNT, type PositionPlaintext } from "./fields.js";

export type CipherScheme = "arcium-rescue-x25519" | "mock-insecure";

export interface X25519Keypair { secretKey: Uint8Array; publicKey: Uint8Array }

/** Exactly what the program's open instruction takes for the encrypted part. */
export interface EncryptedOrder {
  scheme: CipherScheme;
  /** `ciphertexts: [[u8; 32]; 5]`, circuit field order (fields.ts). */
  ciphertexts: number[][];
  /** `pubkey: [u8; 32]`, the client's x25519 public key the MXE derives the shared secret with. */
  clientPubkey: Uint8Array;
  /** 16 random bytes; the instruction takes `nonce: u128` = little-endian value of these bytes. */
  nonce: Uint8Array;
  nonceU128: bigint;
}

export interface OrderCipher {
  readonly scheme: CipherScheme;
  /** True only for a real cipher. The UI shows a loud warning when false. */
  readonly real: boolean;
  randomKeypair(): X25519Keypair;
  publicKeyFor(secretKey: Uint8Array): Uint8Array;
  encryptPosition(p: PositionPlaintext, mxePublicKey: Uint8Array, client: X25519Keypair, nonce?: Uint8Array): EncryptedOrder;
  /** Decrypts ciphertext produced under the shared secret of (client, mxe). Used for the owner's own orders only. */
  decryptPosition(ct: { ciphertexts: number[][]; nonce: Uint8Array }, mxePublicKey: Uint8Array, client: X25519Keypair): PositionPlaintext;
}

export function randomBytes(n: number): Uint8Array {
  const b = new Uint8Array(n);
  globalThis.crypto.getRandomValues(b);
  return b;
}
/** Little-endian bytes -> bigint (Arcium's `deserializeLE`). */
export function leToBigInt(b: Uint8Array): bigint {
  let v = 0n;
  for (let i = b.length - 1; i >= 0; i--) v = (v << 8n) | BigInt(b[i]);
  return v;
}
export function bigIntToLe(v: bigint, len: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < len; i++) { out.push(Number(v & 0xffn)); v >>= 8n; }
  if (v !== 0n) throw new Error("value does not fit");
  return out;
}

export function checkShape(o: EncryptedOrder): void {
  if (o.ciphertexts.length !== POSITION_CT_COUNT || o.ciphertexts.some((c) => c.length !== 32)) throw new Error("bad ciphertext shape");
  if (o.clientPubkey.length !== 32) throw new Error("bad client pubkey");
  if (o.nonce.length !== 16 || leToBigInt(o.nonce) !== o.nonceU128) throw new Error("bad nonce");
}

/**
 * MOCK, INSECURE. Same interface, but the "ciphertext" is the plaintext field encoding. Lets the screen and the
 * e2e tests run where @arcium-hq/client is unavailable. Never use against a real cluster: the UI refuses to
 * submit with a cipher whose `real` is false unless the client is the in-memory stub.
 */
export class MockOrderCipher implements OrderCipher {
  readonly scheme = "mock-insecure" as const;
  readonly real = false;
  randomKeypair(): X25519Keypair { const secretKey = randomBytes(32); return { secretKey, publicKey: this.publicKeyFor(secretKey) }; }
  publicKeyFor(secretKey: Uint8Array): Uint8Array { return Uint8Array.from(secretKey).reverse(); }
  encryptPosition(p: PositionPlaintext, _mxe: Uint8Array, client: X25519Keypair, nonce = randomBytes(16)): EncryptedOrder {
    return { scheme: this.scheme, ciphertexts: encodePosition(p).map((f) => bigIntToLe(f, 32)), clientPubkey: client.publicKey, nonce, nonceU128: leToBigInt(nonce) };
  }
  decryptPosition(ct: { ciphertexts: number[][]; nonce: Uint8Array }): PositionPlaintext {
    return decodePosition(ct.ciphertexts.map((c) => leToBigInt(Uint8Array.from(c))));
  }
}
