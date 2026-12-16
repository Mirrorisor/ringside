/**
 * The text a wallet signs to publish its view key (OC-02), and the check a sharer makes before sealing to one. No node-only imports: the pilot
 * page uses this too. The social server holds no wallet key, so it cannot forge a signature over a key of its own choosing.
 */
import { PublicKey } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";

const enc = new TextEncoder();
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/** `domain` is the pinned Ringside domain (the same value as the v2 unlock text): a signature made for another site's page does not verify here. */
export function viewKeyMessage(domain: string, programId: PublicKey | string, cluster: "devnet" | "mainnet", wallet: string, viewKey: Uint8Array): string {
  const program = typeof programId === "string" ? programId : programId.toBase58();
  return `Ringside view key v1\ndomain: ${domain}\nprogram: ${program}\ncluster: ${cluster}\nwallet: ${wallet}\nkey: ${hex(viewKey)}`;
}

/** True only if `signature` is `wallet`'s ed25519 signature over the exact view-key text for `viewKey`. Never throws. */
export function verifyViewKey(o: { domain: string; programId: PublicKey | string; cluster: "devnet" | "mainnet"; wallet: string; viewKey: Uint8Array; signature: Uint8Array }): boolean {
  try {
    if (o.viewKey.length !== 32 || o.signature.length !== 64) return false;
    const pub = new PublicKey(o.wallet).toBytes();
    return ed25519.verify(o.signature, enc.encode(viewKeyMessage(o.domain, o.programId, o.cluster, o.wallet, o.viewKey)), pub, { zip215: false });
  } catch {
    return false;
  }
}

/** First 16 hex characters of SHA-256 over the view key: people compare these out of band. */
export const viewKeyFingerprint = (viewKey: Uint8Array): string => hex(sha256(viewKey)).slice(0, 16);
