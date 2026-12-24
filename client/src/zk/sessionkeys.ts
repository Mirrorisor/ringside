/**
 * Keys for trading sessions. A session is given its own key set, derived from the owner's master secret, the session's
 * address and the slot the session was created in, and nothing else of the owner's: it opens and reads the positions opened with it and no others. The owner
 * derives the same keys again at any time, also after the session is revoked, because every account a session opened
 * stores the session's address and `created_slot` after its fields.
 *
 *   sessionMaster = HKDF-SHA256(ikm = masterSecret (32 bytes), salt = "ringside-zk-session v1", info = session address || created_slot (8 bytes, little endian), 32)
 *   masterSecret  = HKDF(sessionMaster, same salt, "master", 64) mod p
 *   memoKey       = HKDF(sessionMaster, same salt, "memo", 32)
 *   viewSecret    = HKDF(sessionMaster, same salt, "view", 32)
 *
 * Memos use key version 2 whatever the owner's own keys are. A grant takes two steps: `newSessionGrant` makes the session
 * key, and once `create_session` has landed `sessionGrantKeys` reads `created_slot` and derives the keys. The session
 * client opens with `newOpening` under those keys and names that same `created_slot` in the open, so that the owner can
 * recover what it opened.
 *
 * "confirmed" is enough for that read: the program refuses an open whose `created_slot` is not the session's, and stores
 * the one it checked in the account. If the slot read is rolled back, keys derived from it cannot open anything.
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
const SESSION = { version: 1, versionAt: 8, ownerAt: 11, createdSlotAt: 107, expiryAt: 115, maxOpensAt: 124, opensAt: 126 };
const SESSION_DISCRIMINATOR = sha256(new TextEncoder().encode("account:ZkSession")).slice(0, 8);

export const SESSION_LIVE_COPY = "A trading session is still live for this wallet. Disable or revoke it first. Nothing was changed.";

const be32 = (x: bigint): Uint8Array => {
  const out = new Uint8Array(32);
  for (let i = 31, v = x; i >= 0; i--, v >>= 8n) out[i] = Number(v & 0xffn);
  return out;
};

/** One grant: the session's address and the slot it was created in, as the accounts it opens store them. */
export interface SessionOpener { session: PublicKey; createdSlot: bigint }

const readU64 = (d: Uint8Array, at: number) => new DataView(d.buffer, d.byteOffset, d.byteLength).getBigUint64(at, true);

/** The key set of one grant. Never log it; only the session's holder and the owner may have it. */
export function deriveSessionKeys(masterSecret: bigint, { session, createdSlot }: SessionOpener): ZkKeys {
  const info = new Uint8Array(40);
  info.set(session.toBytes());
  new DataView(info.buffer).setBigUint64(32, createdSlot, true);
  const root = hkdf(sha256, be32(masterSecret), LABEL, info, 32);
  const sub = (info: string, len: number) => hkdf(sha256, root, LABEL, new TextEncoder().encode(info), len);
  const keys = { masterSecret: bytesToBigBE(sub("master", 64)) % FIELD_P, memoKey: sub("memo", 32), viewSecret: sub("view", 32) };
  root.fill(0);
  return bindKeys(keys, MEMO_KEY_V2);
}

export function sessionAddress(programId: PublicKey, owner: PublicKey, sessionKey: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([new TextEncoder().encode("zksess"), owner.toBytes(), sessionKey.toBytes()], programId)[0];
}

/**
 * Step one of a grant, before `create_session`: a fresh random session key (never one used before) and the session's
 * address. `gate` is the open rule (page/opengate.ts) applied to the owner's keys as for a normal open: what the session
 * opens is recoverable only if the keys it is derived from are.
 */
export function newSessionGrant(o: { programId: PublicKey; owner: PublicKey; gate: OpenGate }): { sessionKey: Keypair; session: PublicKey } {
  if (!o.gate.ok) throw new Error(OPEN_GATE_COPY[o.gate.reason]);
  const sessionKey = Keypair.generate();
  return { sessionKey, session: sessionAddress(o.programId, o.owner, sessionKey.publicKey) };
}

/**
 * Step two, after `create_session`: the grant's key set, and the `created_slot` it was derived from. The session's holder
 * gets both, and names that slot in every instruction.
 */
export async function sessionGrantKeys(o: { connection: Connection; programId: PublicKey; owner: PublicKey; masterSecret: bigint; session: PublicKey; gate: OpenGate }): Promise<{ keys: ZkKeys; createdSlot: bigint }> {
  if (!o.gate.ok) throw new Error(OPEN_GATE_COPY[o.gate.reason]);
  const info = await o.connection.getAccountInfo(o.session, "confirmed");
  const d = info?.data;
  if (!info || !d || !info.owner.equals(o.programId) || d.length < SESSION.expiryAt
    || !SESSION_DISCRIMINATOR.every((b, i) => d[i] === b) || d[SESSION.versionAt] !== SESSION.version
    || !new PublicKey(d.subarray(SESSION.ownerAt, SESSION.ownerAt + 32)).equals(o.owner)) {
    throw new Error("No trading session of this wallet that this version can read is at that address.");
  }
  const createdSlot = readU64(d, SESSION.createdSlotAt);
  return { keys: deriveSessionKeys(o.masterSecret, { session: o.session, createdSlot }), createdSlot };
}

/** For each of the owner's key sets, in the same order, the set this grant would have been given from it. */
export function sessionKeySets<T extends { keys: ZkKeys }>(sets: T[], opener: SessionOpener): { keys: ZkKeys; memo: MemoKey }[] {
  return sets.map((s) => {
    const keys = deriveSessionKeys(s.keys.masterSecret, opener);
    return { keys, memo: { memoKey: keys.memoKey, keyVersion: MEMO_KEY_V2 } };
  });
}

function openerAt(d: Uint8Array, at: number): SessionOpener | null {
  const key = d.slice(at, at + 32);
  return key.some((b) => b !== 0) ? { session: new PublicKey(key), createdSlot: readU64(d, at + 32) } : null;
}

/** The grant that opened this account, from its raw data, or null. */
export const readOpener = (data: Uint8Array): SessionOpener | null => (data.length < SESSION_ACCOUNT_LEN ? null : openerAt(data, ACCOUNT_LEN));

/** The owner's accounts that a session opened: account address -> the grant. */
export async function sessionOpeners(connection: Connection, programId: PublicKey, owner: PublicKey): Promise<Map<string, SessionOpener>> {
  const found = await connection.getProgramAccounts(programId, {
    filters: [{ dataSize: SESSION_ACCOUNT_LEN }, { memcmp: { offset: ACCOUNT_OWNER_AT, bytes: owner.toBase58() } }],
    dataSlice: { offset: ACCOUNT_LEN, length: 40 },
  });
  return new Map(found.flatMap(({ pubkey, account }) => {
    const opener = openerAt(account.data, 0);
    return opener ? [[pubkey.toBase58(), opener] as const] : [];
  }));
}

/** `read`, or what was read last when it fails: a lookup of session openers must not take the other positions with it. */
export async function openersOrLast(read: () => Promise<Map<string, SessionOpener>>, last: Map<string, SessionOpener>): Promise<{ openers: Map<string, SessionOpener>; unread: boolean }> {
  try { return { openers: await read(), unread: false }; } catch { return { openers: last, unread: true }; }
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
