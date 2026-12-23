/**
 * Keys for trading sessions. A session is given its own key set, derived from the owner's master secret and the session's
 * address, and nothing else of the owner's: it opens and reads the positions opened with it and no others. The owner
 * derives the same keys again at any time, also after the session is revoked, because every account a session opened
 * stores the session's address after its fields.
 *
 *   sessionMaster = HKDF-SHA256(ikm = masterSecret (32 bytes), salt = "ringside-zk-session v1", info = session address, 32)
 *   masterSecret  = HKDF(sessionMaster, same salt, "master", 64) mod p
 *   memoKey       = HKDF(sessionMaster, same salt, "memo", 32)
 *   viewSecret    = HKDF(sessionMaster, same salt, "view", 32)
 *
 * Memos use key version 2 whatever the owner's own keys are. A session client gets its keys from `newSessionGrant` and
 * opens with `newOpening`, so that the owner can recover what it opened.
 */
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { utils } from "@coral-xyz/anchor";
import { FIELD_P, bytesToBigBE } from "./field.js";
import { bindKeys, type ZkKeys } from "./keys.js";
import { MEMO_KEY_V2, type MemoKey } from "./memo.js";
import { OPEN_GATE_COPY, type OpenGate } from "./page/opengate.js";

export const SESSION_KEYS_LABEL = "ringside-zk-session v1";
const LABEL = new TextEncoder().encode(SESSION_KEYS_LABEL);

/** Account layout: the opener tail of a session-opened `ZkAccount`, and the leading fields of a `ZkSession`. */
const ACCOUNT_LEN = 451, SESSION_ACCOUNT_LEN = ACCOUNT_LEN + 40, ACCOUNT_OWNER_AT = 40;
const SESSION = { version: 1, versionAt: 8, ownerAt: 11, expiryAt: 115, maxOpensAt: 124, opensAt: 126 };
const SESSION_DISCRIMINATOR = sha256(new TextEncoder().encode("account:ZkSession")).slice(0, 8);

export const SESSION_LIVE_COPY = "A trading session is still live for this wallet. Disable or revoke it first. Nothing was changed.";

const be32 = (x: bigint): Uint8Array => {
  const out = new Uint8Array(32);
  for (let i = 31, v = x; i >= 0; i--, v >>= 8n) out[i] = Number(v & 0xffn);
  return out;
};

/** The key set of one session. Never log it; only the session's holder and the owner may have it. */
export function deriveSessionKeys(masterSecret: bigint, session: PublicKey): ZkKeys {
  const root = hkdf(sha256, be32(masterSecret), LABEL, session.toBytes(), 32);
  const sub = (info: string, len: number) => hkdf(sha256, root, LABEL, new TextEncoder().encode(info), len);
  const keys = { masterSecret: bytesToBigBE(sub("master", 64)) % FIELD_P, memoKey: sub("memo", 32), viewSecret: sub("view", 32) };
  root.fill(0);
  return bindKeys(keys, MEMO_KEY_V2);
}

export function sessionAddress(programId: PublicKey, owner: PublicKey, sessionKey: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([new TextEncoder().encode("zksess"), owner.toBytes(), sessionKey.toBytes()], programId)[0];
}

/**
 * Everything a new grant needs: a fresh random session key (never one used before), the session's address and its key set.
 * `gate` is the open rule (page/opengate.ts) applied to the owner's keys as for a normal open: what the session opens is
 * recoverable only if the keys it is derived from are.
 */
export function newSessionGrant(o: { programId: PublicKey; owner: PublicKey; masterSecret: bigint; gate: OpenGate }): { sessionKey: Keypair; session: PublicKey; keys: ZkKeys } {
  if (!o.gate.ok) throw new Error(OPEN_GATE_COPY[o.gate.reason]);
  const sessionKey = Keypair.generate();
  const session = sessionAddress(o.programId, o.owner, sessionKey.publicKey);
  return { sessionKey, session, keys: deriveSessionKeys(o.masterSecret, session) };
}

/** For each of the owner's key sets, in the same order, the set this session would have been given from it. */
export function sessionKeySets<T extends { keys: ZkKeys }>(sets: T[], session: PublicKey): { keys: ZkKeys; memo: MemoKey }[] {
  return sets.map((s) => {
    const keys = deriveSessionKeys(s.keys.masterSecret, session);
    return { keys, memo: { memoKey: keys.memoKey, keyVersion: MEMO_KEY_V2 } };
  });
}

/** The session that opened this account, from its raw data, or null. */
export function readOpenerSession(data: Uint8Array): PublicKey | null {
  if (data.length < SESSION_ACCOUNT_LEN) return null;
  const key = data.slice(ACCOUNT_LEN, ACCOUNT_LEN + 32);
  return key.some((b) => b !== 0) ? new PublicKey(key) : null;
}

/** The owner's accounts that a session opened: account address -> session address. */
export async function sessionOpeners(connection: Connection, programId: PublicKey, owner: PublicKey): Promise<Map<string, PublicKey>> {
  const found = await connection.getProgramAccounts(programId, {
    filters: [{ dataSize: SESSION_ACCOUNT_LEN }, { memcmp: { offset: ACCOUNT_OWNER_AT, bytes: owner.toBase58() } }],
    dataSlice: { offset: ACCOUNT_LEN, length: 32 },
  });
  return new Map(found.map(({ pubkey, account }) => [pubkey.toBase58(), new PublicKey(account.data)]));
}

/** The owner's sessions that can still open at `slot`. A session of a version this client cannot read counts as one. */
export async function liveSessions(connection: Connection, programId: PublicKey, owner: PublicKey, slot: number): Promise<PublicKey[]> {
  const found = await connection.getProgramAccounts(programId, {
    filters: [
      { memcmp: { offset: 0, bytes: utils.bytes.bs58.encode(SESSION_DISCRIMINATOR) } },
      { memcmp: { offset: SESSION.ownerAt, bytes: owner.toBase58() } },
    ],
  });
  return found.filter(({ account }) => {
    const d = account.data;
    if (d[SESSION.versionAt] !== SESSION.version) return true;
    const view = new DataView(d.buffer, d.byteOffset, d.byteLength);
    return view.getBigUint64(SESSION.expiryAt, true) > BigInt(slot) && view.getUint16(SESSION.opensAt, true) < view.getUint16(SESSION.maxOpensAt, true);
  }).map(({ pubkey }) => pubkey);
}
