/**
 * Per-position key derivation for the private market.
 *
 * GOAL: a fresh x25519 key for every position (account), so reading or compromising one position's key says nothing about another's,
 * and the wallet (and only it) can re-derive its own keys on any device.
 *
 * MAIN PATH (wallet signs deterministically, e.g. Phantom/Solflare/Backpack ed25519):
 *   1. The wallet signs a DOMAIN-SEPARATED message (`derivationMessage`) that names this site, cluster, wallet, market, account id and
 *      key version, and says in plain words that it is a message signature, not a transaction, and not to be signed anywhere else.
 *   2. root = the 64-byte ed25519 signature. Ed25519 (RFC 8032) is deterministic: same wallet + same message = same signature.
 *   3. keyMaterial = HKDF-SHA256(ikm = root, salt = positionNonce, info = "ringside/private/v1|<purpose>|…") -> 32 bytes -> x25519 secret.
 *      positionNonce = the account id (a random u64 the client picks, public on chain) as 16 bytes LE, so every position has its own nonce
 *      that can be recovered from chain on another device. purposes: "view" (the key registered as `view_pubkey`, which the MPC
 *      re-encrypts the position to) and "order/<seq>" (a fresh key for each order's Enc<Shared> ciphertext).
 *   The signature is only ever input to HKDF; nothing else is derived from it and the secret stays in memory.
 *
 * FALLBACK (wallet signs NON-deterministically, i.e. two signatures of one message differ): a one-time probe per wallet asks for the
 * same probe message twice and compares. If they differ, each position's root is a random 32-byte secret kept in LocalKeyVault
 * (AES-256-GCM, see vault.ts) and fed to the same HKDF. Same shape, different root.
 *
 * Both paths: the derived view pubkey is compared with the account's on-chain `view_pubkey` when one is known, so a wrong wallet, a
 * wallet whose behaviour changed, or a wrong vault never silently reveals garbage.
 *
 * PHISHING: whoever holds the signature from step 1 can recompute that one position's keys and read it. The message therefore names the
 * site and tells the user to sign only there; the UI shows the same warning. The signature never leaves the browser.
 */
import type { PrivateCipher, X25519Keypair } from "./cipher.js";
import { bigIntToLe } from "./payloads.js";
import type { LocalKeyVault, RecordStore } from "./vault.js";

export const KEY_DOMAIN = "ringside/private/v1";
export const KEY_VERSION = 1;
export type SignMessage = (msg: Uint8Array) => Promise<Uint8Array>;
export type RootSource = "wallet-signature" | "local-vault";

export interface PositionRef { cluster: string; wallet: string; market: string; accountId: bigint }
export const positionNonce = (accountId: bigint) => Uint8Array.from(bigIntToLe(accountId, 16));
export const positionId = (r: PositionRef) => `${r.cluster}.${r.wallet}.${r.market}.${r.accountId}`;

const WARNING = [
  "This is a message signature. It is NOT a transaction: it costs nothing and moves no funds.",
  "Anyone who gets this exact signature can read this one position. Sign it only on the site named below, never from a link, chat or another site.",
];
export function derivationMessage(r: PositionRef, site: string): string {
  return ["Ringside private market: unlock the key for ONE position", "", ...WARNING, "",
    `Site: ${site}`, `Cluster: ${r.cluster}`, `Wallet: ${r.wallet}`, `Market: ${r.market}`, `Account: ${r.accountId}`, `Key version: ${KEY_VERSION}`, `Domain: ${KEY_DOMAIN}`].join("\n");
}
export function probeMessage(wallet: string, cluster: string, site: string): string {
  return ["Ringside private market: wallet check", "", "This is a message signature. It is NOT a transaction and it unlocks nothing.",
    "Ringside asks twice and compares, to learn whether this wallet signs the same way every time.", "",
    `Site: ${site}`, `Cluster: ${cluster}`, `Wallet: ${wallet}`, `Domain: ${KEY_DOMAIN}/probe`].join("\n");
}

const utf8 = (s: string) => new TextEncoder().encode(s);

export class PositionKeys {
  constructor(readonly source: RootSource, private root: Uint8Array, private ref: PositionRef, private cipher: PrivateCipher) {}
  private async kp(purpose: string): Promise<X25519Keypair> {
    const info = [KEY_DOMAIN, purpose, this.ref.cluster, this.ref.wallet, this.ref.market, this.ref.accountId].join("|");
    return this.cipher.deriveKey(this.root, positionNonce(this.ref.accountId), info); // HKDF-SHA256 behind the cipher interface (kdf.ts)
  }
  /** The key whose public half is registered as `view_pubkey`. */
  view() { return this.kp("view"); }
  /** A fresh key for the order sent when the account's `seq` is `seq` (one `client_pubkey` per order). */
  order(seq: bigint) { return this.kp(`order/${seq}`); }
}

/** One-time per wallet: is this wallet's signature deterministic? Asks for two signatures of the probe message. Remembered in `store`. */
export async function walletIsDeterministic(sign: SignMessage, wallet: string, cluster: string, site: string, store: RecordStore): Promise<boolean> {
  const k = `ringside.private.det.v${KEY_VERSION}.${cluster}.${wallet}`;
  const seen = store.get(k);
  if (seen === "1" || seen === "0") return seen === "1";
  const m = utf8(probeMessage(wallet, cluster, site));
  const [a, b] = [await sign(m), await sign(m)];
  const same = a.length === 64 && b.length === 64 && a.every((x, i) => x === b[i]);
  store.set(k, same ? "1" : "0");
  return same;
}

export interface UnlockArgs {
  ref: PositionRef; site: string; sign: SignMessage; cipher: PrivateCipher; store: RecordStore; vault: LocalKeyVault;
  /** true when opening a NEW position (the vault may create a key); false for an existing one (the key must already exist). */
  create: boolean;
  /** The account's on-chain view_pubkey, when it exists: the derived key must match it. */
  expectViewPubkey?: Uint8Array;
}
export async function unlockPosition(a: UnlockArgs): Promise<PositionKeys> {
  const det = await walletIsDeterministic(a.sign, a.ref.wallet, a.ref.cluster, a.site, a.store);
  let keys: PositionKeys;
  if (det) {
    const sig = await a.sign(utf8(derivationMessage(a.ref, a.site)));
    if (!(sig instanceof Uint8Array) || sig.length !== 64) throw new Error("The wallet returned an unexpected signature.");
    keys = new PositionKeys("wallet-signature", sig, a.ref, a.cipher);
  } else {
    keys = new PositionKeys("local-vault", await a.vault.get(positionId(a.ref), a.create), a.ref, a.cipher);
  }
  if (a.expectViewPubkey) {
    const v = (await keys.view()).publicKey;
    if (v.length !== a.expectViewPubkey.length || v.some((x, i) => x !== a.expectViewPubkey![i])) throw new Error("The derived key does not match this position's on-chain view key (different wallet, or this wallet no longer signs the same way).");
  }
  return keys;
}
