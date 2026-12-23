import { PublicKey } from "@solana/web3.js";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { randomBytes } from "@noble/hashes/utils.js";

export interface MemoPlain { side: number; N: bigint; tierIndex: number; widthBps: number }

export const MEMO_LEN = 64;
/** The memo starts with its random nonce, in the clear; the commitment salt is derived from it (opening.ts). */
export const MEMO_NONCE_LEN = 24;
const NONCE = MEMO_NONCE_LEN;

/** 24-byte nonce || ciphertext(24-byte plaintext) || 16-byte tag; AAD = account pubkey. */
export function sealMemo(memoKey: Uint8Array, account: PublicKey, plain: MemoPlain): Uint8Array {
  const pt = new Uint8Array(24);
  const dv = new DataView(pt.buffer);
  pt[0] = plain.side;
  dv.setBigUint64(1, plain.N, true);
  pt[9] = plain.tierIndex;
  dv.setUint16(10, plain.widthBps, true);
  const nonce = randomBytes(NONCE);
  const ct = xchacha20poly1305(memoKey, nonce, account.toBytes()).encrypt(pt);
  const out = new Uint8Array(MEMO_LEN);
  out.set(nonce, 0);
  out.set(ct, NONCE);
  return out;
}

/** Returns null on wrong key, wrong account, tampering or malformed input. */
export function openMemo(memoKey: Uint8Array, account: PublicKey, memo: Uint8Array): MemoPlain | null {
  if (memo.length !== MEMO_LEN) return null;
  try {
    const pt = xchacha20poly1305(memoKey, memo.slice(0, NONCE), account.toBytes()).decrypt(memo.slice(NONCE));
    if (pt.length !== 24) return null;
    for (let i = 12; i < 24; i++) if (pt[i] !== 0) return null;
    const dv = new DataView(pt.buffer, pt.byteOffset, 24);
    return { side: pt[0], N: dv.getBigUint64(1, true), tierIndex: pt[9], widthBps: dv.getUint16(10, true) };
  } catch {
    return null;
  }
}
