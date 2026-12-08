/**
 * The owner's order-encryption key. PROPOSED, NOT YET SIGNED OFF by the crypto side.
 *
 * The spike uses a fresh random x25519 key per order, so the trader can never read their own order back.
 * To let the connected wallet (and only it) decrypt its own submitted orders on any device, this derives a
 * stable x25519 secret from one free wallet signature over a fixed, versioned message:
 *     secret = SHA-256(ed25519_signature(message))      (x25519 clamps it)
 * Ed25519 signatures are deterministic (RFC 8032), so the same wallet always gets the same key. The secret
 * lives in memory only; we store just its PUBLIC key per wallet to detect a non-deterministic wallet.
 * Trade-offs (open questions in the plan): any site that tricks the user into signing this exact message
 * learns the key; reusing one client pubkey across orders links them on chain (owner is public anyway in the
 * spike); a wallet that does not sign deterministically cannot use this and falls back to per-order keys.
 */
import type { OrderCipher, X25519Keypair } from "./cipher.js";

export const KEY_VERSION = 1;

export function keyMessage(wallet: string, cluster: string): string {
  return [
    "Ringside private market",
    `Sign to unlock your order-encryption key on ${cluster}.`,
    `Wallet: ${wallet}`,
    `Key version: ${KEY_VERSION}`,
    "This is free: it is not a transaction and moves no funds.",
    "Anyone holding this signature can read your private orders, so only sign it on Ringside.",
  ].join("\n");
}

export type SignMessage = (msg: Uint8Array) => Promise<Uint8Array>;
export interface KeyStore { get(k: string): string | null; set(k: string, v: string): void }

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

export async function deriveOwnerKey(sign: SignMessage, wallet: string, cluster: string, cipher: OrderCipher, store?: KeyStore): Promise<X25519Keypair> {
  const sig = await sign(new TextEncoder().encode(keyMessage(wallet, cluster)));
  if (!(sig instanceof Uint8Array) || sig.length !== 64) throw new Error("Wallet returned an unexpected signature.");
  const secretKey = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", Uint8Array.from(sig)));
  const publicKey = cipher.publicKeyFor(secretKey);
  if (store) {
    const k = `ringside.private.ownerkey.v${KEY_VERSION}.${cluster}.${wallet}`;
    const prev = store.get(k);
    if (prev && prev !== hex(publicKey)) throw new Error("This wallet produced a different key than last time (its signatures are not deterministic), so earlier private orders cannot be decrypted with it.");
    if (!prev) store.set(k, hex(publicKey));
  }
  return { secretKey, publicKey };
}
