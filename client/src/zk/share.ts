/**
 * Private sharing: lets one chosen wallet see a position's side and size while it is open, without making it public.
 *
 * Every wallet that has unlocked its private positions has a view key: an X25519 key pair derived from the same signature as the master secret
 * (`deriveKeys().viewSecret`), so nothing new is signed and the page can always rebuild it. Only the public half is published, to the social
 * server. To share, the owner's device seals the position's memo (side, N, tier, width; the same 24 bytes as the on-chain memo) to the viewer's
 * view key:
 *
 *   box = ephemeralPub (32) || nonce (24) || XChaCha20-Poly1305(key, nonce, AAD, memo) (24 + 16)
 *   key = SHA-256("ringside-zk-share v1" || X25519(ephemeral, viewerPub) || ephemeralPub || viewerPub)
 *   AAD = "ringside-zk-share v1" || account (32) || viewer wallet (32)
 *
 * The server stores the box and cannot open it. The AAD binds the box to one account and one viewer wallet, so it cannot be replayed onto
 * another position or handed to another wallet. The commitment secret and salt never leave the owner's device: a viewer can read the
 * position, not prove it or spend it.
 */
import { PublicKey } from "@solana/web3.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { randomBytes } from "@noble/hashes/utils.js";
import type { MemoPlain } from "./memo.js";

export const SHARE_BOX_LEN = 96;
export const VIEW_KEY_LEN = 32;
const TAG = new TextEncoder().encode("ringside-zk-share v1");
const NONCE = 24;

const cat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

/** The public half of a view key. */
export function viewPublicKey(viewSecret: Uint8Array): Uint8Array {
  return x25519.getPublicKey(viewSecret);
}

function shareKey(shared: Uint8Array, ephPub: Uint8Array, viewerPub: Uint8Array): Uint8Array {
  return sha256(cat(TAG, shared, ephPub, viewerPub));
}
const aad = (account: PublicKey, viewer: PublicKey) => cat(TAG, account.toBytes(), viewer.toBytes());

function encodeMemo(p: MemoPlain): Uint8Array {
  const pt = new Uint8Array(24);
  const dv = new DataView(pt.buffer);
  pt[0] = p.side;
  dv.setBigUint64(1, p.N, true);
  pt[9] = p.tierIndex;
  dv.setUint16(10, p.widthBps, true);
  return pt;
}

/** Seals `plain` for the wallet `viewer` whose published view key is `viewerPub`. Throws on a malformed view key. */
export function sealShare(account: PublicKey, viewer: PublicKey, viewerPub: Uint8Array, plain: MemoPlain): Uint8Array {
  if (viewerPub.length !== VIEW_KEY_LEN) throw new Error("bad view key");
  const eph = randomBytes(32);
  const ephPub = x25519.getPublicKey(eph);
  const key = shareKey(x25519.getSharedSecret(eph, viewerPub), ephPub, viewerPub);
  const nonce = randomBytes(NONCE);
  const ct = xchacha20poly1305(key, nonce, aad(account, viewer)).encrypt(encodeMemo(plain));
  return cat(ephPub, nonce, ct);
}

/** Opens a box shared with `viewer` for `account`. Returns null on a wrong key, wrong account or viewer, tampering or malformed input. */
export function openShare(account: PublicKey, viewer: PublicKey, viewSecret: Uint8Array, box: Uint8Array): MemoPlain | null {
  if (box.length !== SHARE_BOX_LEN) return null;
  try {
    const ephPub = box.slice(0, 32);
    const viewerPub = x25519.getPublicKey(viewSecret);
    const key = shareKey(x25519.getSharedSecret(viewSecret, ephPub), ephPub, viewerPub);
    const pt = xchacha20poly1305(key, box.slice(32, 32 + NONCE), aad(account, viewer)).decrypt(box.slice(32 + NONCE));
    if (pt.length !== 24) return null;
    for (let i = 12; i < 24; i++) if (pt[i] !== 0) return null;
    if (pt[0] !== 0 && pt[0] !== 1) return null;
    const dv = new DataView(pt.buffer, pt.byteOffset, 24);
    return { side: pt[0], N: dv.getBigUint64(1, true), tierIndex: pt[9], widthBps: dv.getUint16(10, true) };
  } catch {
    return null;
  }
}

/**
 * Opens a box with whichever of the viewer's view secrets it was sealed to: after the move to v2 keys a viewer has a v2 view secret and,
 * for shares sealed to its old published key, the v1 one. Put the current one first.
 */
export function openShareAny(account: PublicKey, viewer: PublicKey, viewSecrets: Uint8Array[], box: Uint8Array): MemoPlain | null {
  for (const s of viewSecrets) {
    const plain = openShare(account, viewer, s, box);
    if (plain) return plain;
  }
  return null;
}
