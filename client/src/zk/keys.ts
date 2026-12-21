import { PublicKey } from "@solana/web3.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { FIELD_P, bytesToBigBE, poseidon } from "./field.js";

const enc = new TextEncoder();

/** The production domain the v2 unlock text names. The page passes its own `location.host`; this is the value a production page shows. */
export const RINGSIDE_DOMAIN = "app.ringsideperps.com";

/**
 * v1 unlock text (fixed, no domain). Kept only so positions opened before 16 Dec can be recovered: the page signs it only when the user clicks the
 * recover button (OC-03). Do not use it for new sign-ins.
 */
export function signInMessageV1(programId: PublicKey, cluster: "devnet" | "mainnet"): Uint8Array {
  return enc.encode(
    `Ringside private positions v1\nprogram: ${programId.toBase58()}\ncluster: ${cluster}\n` +
      `This signature unlocks your private positions. Only sign it on a Ringside page.`,
  );
}
/** Same function as `signInMessageV1` (the original name, kept for the v1 recovery path and its tests). */
export const signInMessage = signInMessageV1;

/**
 * v2 unlock text (OC-03): Sign-In-With-Solana shaped so a wallet can show and check the domain. It must stay deterministic (the keys come from
 * its signature), so it has no nonce and no issued-at; the domain, wallet, cluster and program make it specific to one page and one user.
 */
export function signInMessageV2(programId: PublicKey, cluster: "devnet" | "mainnet", domain: string, wallet: PublicKey | string): Uint8Array {
  const address = typeof wallet === "string" ? wallet : wallet.toBase58();
  return enc.encode([
    `${domain} wants you to sign in with your Solana account:`,
    address,
    "",
    `Unlock your Ringside private positions. Only sign this on ${domain}.`,
    "",
    `URI: https://${domain}`,
    "Version: 1",
    `Chain ID: ${cluster}`,
    "Resources:",
    "- ringside:private-positions:v2",
    `- ringside:program:${programId.toBase58()}`,
  ].join("\n"));
}

function tagged(tag: string, seed: Uint8Array): Uint8Array {
  const t = enc.encode(tag);
  const buf = new Uint8Array(t.length + seed.length);
  buf.set(t, 0);
  buf.set(seed, t.length);
  return sha256(buf);
}

export interface ZkKeys { masterSecret: bigint; memoKey: Uint8Array; viewSecret: Uint8Array }

/** The v1 (legacy) seed: SHA-256 of the sign-in signature. The keyring (keyring.ts) carries it so a passkey can open positions made with v1 keys. Never log or transmit it. */
export function legacySeed(signature: Uint8Array): Uint8Array {
  return sha256(signature);
}

/** v1 keys from a legacy seed. `deriveKeys(sig)` is exactly `deriveKeysFromSeed(legacySeed(sig))`. */
export function deriveKeysFromSeed(seed: Uint8Array): ZkKeys {
  if (seed.length !== 32) throw new Error("legacy seed must be 32 bytes");
  return {
    masterSecret: bytesToBigBE(tagged("ringside-zk-master", seed)) % FIELD_P,
    memoKey: tagged("ringside-zk-memo", seed),
    viewSecret: tagged("ringside-zk-view", seed),
  };
}

/** Never log or transmit the result. */
/** `viewSecret` is the X25519 secret of the wallet's view key (see share.ts): positions shared with this wallet are sealed to its public half. */
export async function deriveKeys(signature: Uint8Array): Promise<ZkKeys> {
  return deriveKeysFromSeed(legacySeed(signature));
}

/** Same encoding as zk/spec/encode.mjs: big-endian 128-bit halves (hi = first 16 bytes). */
export function splitKey(key: PublicKey): [bigint, bigint] {
  const b = key.toBytes();
  return [bytesToBigBE(b.slice(0, 16)), bytesToBigBE(b.slice(16))];
}

export async function positionSecrets(masterSecret: bigint, account: PublicKey): Promise<{ posSecret: bigint; salt: bigint }> {
  const [hi, lo] = splitKey(account);
  const posSecret = await poseidon([masterSecret, hi, lo]);
  const salt = await poseidon([posSecret, 1n]);
  return { posSecret, salt };
}
