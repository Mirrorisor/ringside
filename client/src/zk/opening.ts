/**
 * A position's opening: the values behind its on-chain commitment. The position secret comes from the master secret
 * and the account. The salt comes from the memo key, the account and the memo's 24-byte nonce, which is random at every
 * seal and stored on chain in the clear, so the salt is stored nowhere and the position secret says nothing about it.
 */
import { PublicKey } from "@solana/web3.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { commitment } from "./commit.js";
import { bytesToBigBE } from "./field.js";
import { memoKeyVersionOf, positionSecret, sameKeySet } from "./keys.js";
import { deriveSessionKeys, type SessionOpener } from "./sessionkeys.js";
import { MEMO_KEY_V1, MEMO_LEN, MEMO_NONCE_LEN, openMemo, sealMemo, type MemoKeyVersion, type MemoPlain } from "./memo.js";

const SALT_LABEL = new TextEncoder().encode("ringside-zk-salt v1");

/** The two secrets of one sign-in (or keyring) that openings come from. */
export interface OpeningKeys { masterSecret: bigint; memoKey: Uint8Array }

/**
 * HKDF-SHA256 of the memo key over (account, memo nonce), 248 bits, so below the field order. `memo` is the 64-byte memo
 * or its 24-byte nonce alone.
 */
export function commitSalt(memoKey: Uint8Array, account: PublicKey, memo: Uint8Array): bigint {
  if (memo.length !== MEMO_LEN && memo.length !== MEMO_NONCE_LEN) throw new Error("A salt needs the 64-byte memo or its 24-byte nonce.");
  const info = new Uint8Array(32 + MEMO_NONCE_LEN);
  info.set(account.toBytes(), 0);
  info.set(memo.subarray(0, MEMO_NONCE_LEN), 32);
  return bytesToBigBE(hkdf(sha256, memoKey, SALT_LABEL, info, 31));
}

/** The opening of an existing position, from the keys and the memo its account holds. Never log or transmit it. */
export async function positionOpening(keys: OpeningKeys, account: PublicKey, memo: Uint8Array): Promise<{ posSecret: bigint; salt: bigint }> {
  return { posSecret: await positionSecret(keys.masterSecret, account), salt: commitSalt(keys.memoKey, account, memo) };
}

/**
 * Everything a new position needs: the memo to store, the opening and the commitment. The memo is sealed first and then
 * reopened, and this throws unless it reads back as `plain`, so a bad memo stops the open before anything is proved or
 * signed. Keys of two different derivations are refused too, as is a `keyVersion` the memo key was not derived for (left out,
 * the key's own version is used). `seal` is for tests.
 */
export async function newOpening(
  keys: OpeningKeys, account: PublicKey, plain: MemoPlain, { seal = sealMemo, keyVersion }: { seal?: typeof sealMemo; keyVersion?: MemoKeyVersion } = {},
): Promise<{ memo: Uint8Array; posSecret: bigint; salt: bigint; commitment: bigint }> {
  if (!sameKeySet(keys.masterSecret, keys.memoKey)) throw new Error("The keys come from two different sign-ins. Nothing was sent; sign in again.");
  const own = memoKeyVersionOf(keys.memoKey);
  if (keyVersion !== undefined && own !== undefined && keyVersion !== own) throw new Error("The memo key version does not match these keys. Nothing was sent; sign in again.");
  const version = keyVersion ?? own ?? MEMO_KEY_V1;
  const memo = seal(keys.memoKey, account, plain, version);
  const back = openMemo(keys.memoKey, account, memo, version);
  if (!back || back.side !== plain.side || back.N !== plain.N || back.tierIndex !== plain.tierIndex || back.widthBps !== plain.widthBps) {
    throw new Error("The position memo did not read back as written. Nothing was sent; try again.");
  }
  const { posSecret, salt } = await positionOpening(keys, account, memo);
  return { memo, posSecret, salt, commitment: await commitment(posSecret, back.side, back.N, salt) };
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/**
 * For a position whose memo no longer decrypts but whose 24 nonce bytes are intact: rebuilds the position secret and salt
 * from the keys and tries each candidate side and size against the on-chain commitment (32 bytes). null if none matches,
 * as with a wrong key, account or nonce. For an account a session opened, pass its `session` (the account's opener fields): the keys
 * that session was given from these are tried first.
 */
export async function recoverOpening(
  keys: OpeningKeys, account: PublicKey, nonce: Uint8Array, stored: Uint8Array, candidates: Iterable<{ side: number; N: bigint }>,
  { session }: { session?: SessionOpener | null } = {},
): Promise<{ side: number; N: bigint; posSecret: bigint; salt: bigint } | null> {
  const all = [...candidates], want = hex(stored);
  for (const k of session ? [deriveSessionKeys(keys.masterSecret, session), keys] : [keys]) {
    const { posSecret, salt } = await positionOpening(k, account, nonce);
    for (const { side, N } of all) {
      if ((await commitment(posSecret, side, N, salt)).toString(16).padStart(64, "0") === want) return { side, N, posSecret, salt };
    }
  }
  return null;
}
