/**
 * Thesis proofs: a thesis can be backed by one of the author's PRIVATE positions without revealing its side while it is open.
 *
 * At posting, the page sends `sealHash(account, side, nonce)` (and the account). The side stays hidden: the nonce is 32 random-looking bytes
 * only the owner's device can rebuild (`thesisNonce`, from the memo key). After the position has closed (when its side follows from the public
 * PnL and marks anyway), the owner can open the seal: the server checks the hash and checks the side against the on-chain commitment with the
 * position's opening, then shows which side backed the thesis. Shared by the pilot page and the social server, so both build the same bytes.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

const enc = new TextEncoder();
export const NONCE_HEX = /^[0-9a-f]{64}$/;
export const HASH_HEX = /^[0-9a-f]{64}$/;

/** Hex SHA-256 of `Ringside thesis side v1\naccount: <account>\nside: <0|1>\nnonce: <64 hex>`. */
export function sealHash(account: string, side: 0 | 1, nonceHex: string): string {
  return bytesToHex(sha256(enc.encode(`Ringside thesis side v1\naccount: ${account}\nside: ${side}\nnonce: ${nonceHex}`)));
}

/** The seal's nonce for `account`, rebuilt from the wallet's memo key (deriveKeys), so nothing needs to be stored. Never send it before close. */
export function thesisNonce(memoKey: Uint8Array, account: string): string {
  const t = enc.encode(`ringside-zk-thesis-nonce v1\n${account}\n`);
  const buf = new Uint8Array(t.length + memoKey.length);
  buf.set(t, 0);
  buf.set(memoKey, t.length);
  return bytesToHex(sha256(buf));
}
