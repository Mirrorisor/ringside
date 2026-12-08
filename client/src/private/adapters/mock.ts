/** MOCK, INSECURE adapter: the "ciphertext" is the plain field encoding. For tests and `?cipher=mock` only; never against a real cluster. */
import { CIPHER_INTERFACE_VERSION, deriveKeypair, randomBytes, sealed, type PrivateCipher, type Sealed, type X25519Keypair } from "../cipher.js";
import { bigIntToLe, leToBigInt } from "../payloads.js";

export class MockCipher implements PrivateCipher {
  readonly version = CIPHER_INTERFACE_VERSION;
  readonly scheme = "mock-insecure" as const;
  readonly adapter = "mock";
  readonly real = false;
  randomKeypair(): X25519Keypair { const secretKey = randomBytes(32); return { secretKey, publicKey: this.publicKeyFor(secretKey) }; }
  publicKeyFor(secretKey: Uint8Array): Uint8Array { return Uint8Array.from(secretKey).reverse(); }
  deriveKey(root: Uint8Array, salt: Uint8Array, info: string) { return deriveKeypair(this, root, salt, info); }
  encrypt(fields: readonly bigint[], _s: Uint8Array, _p: Uint8Array, nonce = randomBytes(16)): Sealed {
    return sealed(this.scheme, fields.map((f) => bigIntToLe(f, 32)), nonce);
  }
  decrypt(ct: { ciphertexts: number[][] }): bigint[] { return ct.ciphertexts.map((c) => leToBigInt(c)); }
}
