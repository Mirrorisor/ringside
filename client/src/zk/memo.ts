import { PublicKey } from "@solana/web3.js";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { randomBytes } from "@noble/hashes/utils.js";

export interface MemoPlain { side: number; N: bigint; tierIndex: number; widthBps: number }

export const MEMO_LEN = 64;
/** The memo starts with its random nonce, in the clear; the commitment salt is derived from it (opening.ts). */
export const MEMO_NONCE_LEN = 24;
const NONCE = MEMO_NONCE_LEN;

/**
 * Plaintext byte 12 says which keys sealed the memo: 0 = v1 keys (today's signature-derived keys, and every memo already on chain),
 * 1 = v2 keys (keyring.ts). Bytes 13 to 23 stay zero. A client that only knows v1 rejects a v2 memo cleanly, and a memo only opens
 * with a key of the version it names.
 */
export const MEMO_KEY_V1 = 0;
export const MEMO_KEY_V2 = 1;
export type MemoKeyVersion = typeof MEMO_KEY_V1 | typeof MEMO_KEY_V2;

/** A memo key and the key version it belongs to, as tried by openMemoAny(). */
export interface MemoKey { memoKey: Uint8Array; keyVersion: MemoKeyVersion }

/** 24-byte nonce || ciphertext(24-byte plaintext) || 16-byte tag; AAD = account pubkey. */
export function sealMemo(memoKey: Uint8Array, account: PublicKey, plain: MemoPlain, keyVersion: MemoKeyVersion = MEMO_KEY_V1): Uint8Array {
  if (keyVersion !== MEMO_KEY_V1 && keyVersion !== MEMO_KEY_V2) throw new Error("unknown memo key version");
  const pt = new Uint8Array(24);
  const dv = new DataView(pt.buffer);
  pt[0] = plain.side;
  dv.setBigUint64(1, plain.N, true);
  pt[9] = plain.tierIndex;
  dv.setUint16(10, plain.widthBps, true);
  pt[12] = keyVersion;
  const nonce = randomBytes(NONCE);
  const ct = xchacha20poly1305(memoKey, nonce, account.toBytes()).encrypt(pt);
  const out = new Uint8Array(MEMO_LEN);
  out.set(nonce, 0);
  out.set(ct, NONCE);
  return out;
}

/** Returns null on wrong key, wrong account, a memo of another key version, tampering or malformed input. */
export function openMemo(memoKey: Uint8Array, account: PublicKey, memo: Uint8Array, keyVersion: MemoKeyVersion = MEMO_KEY_V1): MemoPlain | null {
  if (memo.length !== MEMO_LEN) return null;
  try {
    const pt = xchacha20poly1305(memoKey, memo.slice(0, NONCE), account.toBytes()).decrypt(memo.slice(NONCE));
    if (pt.length !== 24) return null;
    if (pt[12] !== keyVersion) return null;
    for (let i = 13; i < 24; i++) if (pt[i] !== 0) return null;
    const dv = new DataView(pt.buffer, pt.byteOffset, 24);
    return { side: pt[0], N: dv.getBigUint64(1, true), tierIndex: pt[9], widthBps: dv.getUint16(10, true) };
  } catch {
    return null;
  }
}

/**
 * Tries each key in order (put the current v2 key first, then the previous or v1 one) and returns the first memo that opens, with the
 * version of the key that opened it. The caller still checks the commitment, as scan() does today.
 */
export function openMemoAny(keys: MemoKey[], account: PublicKey, memo: Uint8Array): { plain: MemoPlain; keyVersion: MemoKeyVersion } | null {
  for (const k of keys) {
    const plain = openMemo(k.memoKey, account, memo, k.keyVersion);
    if (plain) return { plain, keyVersion: k.keyVersion };
  }
  return null;
}
