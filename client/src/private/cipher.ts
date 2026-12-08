/**
 * THE encryption interface of the private market. The UI, keys.ts and the stub client talk ONLY to `PrivateCipher`; they never import a
 * cipher library. Adapters (src/private/adapters/) implement it:
 *   - adapters/arcium-dev.ts  DEV/DEVNET adapter over @arcium-hq/client (GPL-3.0-only). devDependency; reachable only through loader.ts's
 *                             dynamic import, only from the private page build (VITE_PRIVATE_MARKET=1). Never in a shipped bundle:
 *                             scripts/check-no-gpl.mjs fails CI if it is.
 *   - adapters/mock.ts        MOCK, INSECURE (no encryption), for tests and `?cipher=mock`.
 *   - (planned) the permissively licensed clean-room client from grok/crypto-client. WAITING for its API: it drops in as a third adapter
 *                             and loader kind "ringside"; nothing else changes. This repo has no code from it and none of this
 *                             interface's code is a cipher.
 * Wire shape follows the program (INTERFACE.md): `Enc<Shared>` = x25519 key agreement + a field-element cipher over 32-byte blocks with
 * a 16-byte nonce. x25519 is symmetric, so one `encrypt`/`decrypt` serves client (secret = client, peer = MXE) and MXE/owner reveal
 * (secret = MXE, peer = view pubkey). No DOM or browser globals.
 */
import { bigIntToLe, leToBigInt } from "./payloads.js";
import { hkdfSha256 } from "./kdf.js";

export type CipherScheme = "arcium-rescue-x25519" | "mock-insecure" | "ringside-crypto";
export interface X25519Keypair { secretKey: Uint8Array; publicKey: Uint8Array }
export interface Sealed { scheme: CipherScheme; ciphertexts: number[][]; nonce: Uint8Array; nonceU128: bigint }

export const CIPHER_INTERFACE_VERSION = 1;

export interface PrivateCipher {
  /** Version of THIS interface the adapter implements (CIPHER_INTERFACE_VERSION). */
  readonly version: number;
  readonly scheme: CipherScheme;
  /** Human-readable adapter name for the UI and notes. */
  readonly adapter: string;
  /** true only for a real cipher; the UI shows a loud warning otherwise. */
  readonly real: boolean;
  randomKeypair(): X25519Keypair;
  publicKeyFor(secretKey: Uint8Array): Uint8Array;
  /** HKDF-SHA256(root, salt, info) -> a 32-byte secret -> its keypair. Same derivation for every adapter (see `deriveKeypair`). */
  deriveKey(root: Uint8Array, salt: Uint8Array, info: string): Promise<X25519Keypair>;
  encrypt(fields: readonly bigint[], mySecret: Uint8Array, peerPublic: Uint8Array, nonce?: Uint8Array): Sealed;
  decrypt(ct: { ciphertexts: number[][]; nonce: Uint8Array }, mySecret: Uint8Array, peerPublic: Uint8Array): bigint[];
}

export function randomBytes(n: number): Uint8Array { const b = new Uint8Array(n); globalThis.crypto.getRandomValues(b); return b; }
export const nonceBytes = (u128: bigint) => Uint8Array.from(bigIntToLe(u128, 16));
export const sealed = (scheme: CipherScheme, ciphertexts: number[][], nonce: Uint8Array): Sealed => ({ scheme, ciphertexts, nonce, nonceU128: leToBigInt(nonce) });

export function checkSealed(s: { ciphertexts: number[][]; nonce: Uint8Array }, count: number): void {
  if (s.ciphertexts.length !== count || s.ciphertexts.some((c) => c.length !== 32)) throw new Error(`bad ciphertext shape (want ${count} x 32 bytes)`);
  if (s.nonce.length !== 16) throw new Error("bad nonce");
}

/** Shared implementation of `deriveKey` for adapters: standard HKDF, then the adapter's own public-key function. */
export async function deriveKeypair(cipher: Pick<PrivateCipher, "publicKeyFor">, root: Uint8Array, salt: Uint8Array, info: string): Promise<X25519Keypair> {
  const secretKey = await hkdfSha256(root, salt, info, 32);
  return { secretKey, publicKey: cipher.publicKeyFor(secretKey) };
}
