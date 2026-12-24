// Per-session keys: the key set a session is given is derived from the owner's master secret and the session's address, so the
// owner can open again whatever it opened, and it can open nothing else of the owner's.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import anchor from "@coral-xyz/anchor";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import * as snarkjs from "snarkjs";
import { deriveKeys, legacySeed, positionSecret, sameKeySet, memoKeyVersionOf } from "../dist/zk/keys.js";
import { newOpening, positionOpening, recoverOpening } from "../dist/zk/opening.js";
import { openMemo, MEMO_KEY_V1, MEMO_KEY_V2 } from "../dist/zk/memo.js";
import { commitment } from "../dist/zk/commit.js";
import { startSetup, confirmRecoveryCode, enrollPasskey, finishSetup } from "../dist/zk/setup.js";
import { unlockWithPasskey, unlockWithRecoveryCode, findKeySet, countOpenedByPrevious } from "../dist/zk/waysin.js";
import { settleWitness, refreshWitness } from "../dist/zk/inputs.js";
import { payout } from "../dist/zk/math.js";
import { initialState, reduce, SESSIONS_UNREAD_COPY } from "../dist/zk/page/state.js";
import { zkProgram, requestCloseIx, accountPda, marketPda } from "../dist/zk/program.js";
import { terminateProver } from "../dist/zk/prove.js";
import {
  SESSION_KEYS_LABEL, deriveSessionKeys, sessionAddress, newSessionGrant, sessionGrantKeys, sessionKeySets, readOpener, openerOf, sessionOpeners, openersOrLast,
  liveSessions, openerFor,
} from "../dist/zk/sessionkeys.js";

const programId = Keypair.generate().publicKey;
const owner = Keypair.generate().publicKey;
const MARKET_ID = 1;
const market = marketPda(programId, MARKET_ID);
const ctx = { program: programId, cluster: "devnet", owner };
const RP = "ringside.example";
const RAW = new Uint8Array(16).fill(0xaa);
const authData = () => { const d = new Uint8Array(37); d[32] = 0x05; return d.buffer; };
const buf = (u) => u.slice().buffer;
function authenticator() {
  const cred = (input, create) => ({
    type: "public-key", rawId: buf(RAW),
    response: create ? { getAuthenticatorData: authData } : { authenticatorData: authData() },
    getClientExtensionResults: () => ({ prf: { enabled: true, results: { first: buf(new Uint8Array(createHash("sha256").update(RAW).update(input).digest())) } } }),
  });
  return {
    create: async (o) => cred(new Uint8Array(o.publicKey.extensions.prf.eval.first), true),
    get: async (o) => cred(new Uint8Array(o.publicKey.extensions.prf.eval.first), false),
  };
}
const signature = new Uint8Array(64).fill(9);
const be32 = (v) => Uint8Array.from(Buffer.from(v.toString(16).padStart(64, "0"), "hex"));
const plain = { side: 0, N: 3_000_000n, tierIndex: 0, widthBps: 1500 };
const candidates = () => [0, 1].flatMap((side) => [1_000_000n, 3_000_000n, 7_000_000n].map((N) => ({ side, N })));
const ok = { ok: true };

async function setUp(opts = {}) {
  const d = startSetup(ctx, opts);
  const auth = authenticator();
  await enrollPasskey(d, { rpId: RP, credentials: auth });
  assert.deepEqual(confirmRecoveryCode(d, d.recovery.code.split("-")[d.typeBackGroup]), { ok: true });
  const r = finishSetup(d);
  const k = { version: 1n, salt: r.onChain.salt, secrets: r.onChain.secrets, envelopes: r.onChain.envelopes };
  return { r, k, auth, code: d.recovery.code };
}
const setsOf = (keys, keyVersion) => [{ keys, memo: { memoKey: keys.memoKey, keyVersion } }];

const le64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(v); return Uint8Array.from(b); };
/** A position account's bytes: the owner at 40, the opener (session, created_slot) at 444, the account's creation slot at 484. */
function positionData(who, opener, accountSlot = 5_000n) {
  const data = new Uint8Array(563);
  data.set(createHash("sha256").update("account:ZkAccount").digest().subarray(0, 8), 0);
  data.set(who.toBytes(), 40);
  if (opener) { data.set(opener.session.toBytes(), 444); data.set(le64(opener.createdSlot), 476); }
  data.set(le64(accountSlot), 484);
  return data;
}
/** A ZkSession's leading fields, as the program lays them out. */
function sessionData(who, { sessionKey = Keypair.generate().publicKey, createdSlot = 77n, expiry = 1000n, opens = 0, max = 3, version = 1 } = {}) {
  const data = new Uint8Array(330);
  data.set(createHash("sha256").update("account:ZkSession").digest().subarray(0, 8), 0);
  data[8] = version;
  data.set(who.toBytes(), 11);
  data.set(sessionKey.toBytes(), 43);
  data.set(le64(createdSlot), 107);
  data.set(le64(expiry), 115);
  const view = new DataView(data.buffer);
  view.setUint16(124, max, true);
  view.setUint16(126, opens, true);
  return data;
}
const oneAccount = (data, programOwner = programId, slot = 500) => ({
  getAccountInfo: async () => (data ? { owner: programOwner, data: Buffer.from(data) } : null),
  getSlot: async () => slot,
});

/** A grant after its create_session has landed: the address first, then the keys from the slot the chain recorded. */
async function granted(masterSecret, createdSlot = 77n) {
  const grant = newSessionGrant({ programId, owner, gate: ok });
  const sessionKey = grant.sessionKey.publicKey;
  const got = await sessionGrantKeys({ connection: oneAccount(sessionData(owner, { sessionKey, createdSlot })), programId, owner, masterSecret, session: grant.session, sessionKey, gate: ok });
  return { ...grant, ...got };
}

/** A position a session opened: the holder has only the grant's keys, and the chain holds the memo, the commitment and the tail. */
async function sessionOpens(masterSecret, createdSlot) {
  const grant = await granted(masterSecret, createdSlot);
  const accountId = BigInt(grant.session.toBytes()[0]) + 1n;
  const account = accountPda(programId, market, owner, accountId);
  const o = await newOpening(grant.keys, account, plain);
  const data = positionData(owner, { session: grant.session, createdSlot: grant.createdSlot });
  return { grant, data, account, accountId, memo: o.memo, commitment: be32(o.commitment), opened: o };
}

const build = new URL("../../zk/build/", import.meta.url).pathname;
const noKeys = !existsSync(`${build}settle_final.zkey`) && "zk/build (proving keys) not present";
const vkey = (c) => JSON.parse(readFileSync(new URL(`../../zk/spec/vkeys/${c}_vkey.json`, import.meta.url)));
after(() => terminateProver());
const idl = JSON.parse(readFileSync(new URL("../../target/idl/ringside_zk_perps.json", import.meta.url), "utf8"));
const program = zkProgram({ connection: new Connection("http://127.0.0.1:1") }, programId, idl);

/**
 * The owner alone, from the chain's bytes and their key sets: finds the position, rebuilds the opening (also with the memo damaged),
 * and makes a refresh proof, the close request and a settle proof.
 */
async function ownerRecovers(keySets, chain) {
  // From the position account alone: the session account may be closed by now.
  const opener = readOpener(chain.data);
  const own = sessionKeySets(keySets, opener);
  const opens = async (keys, m) => {
    const o = await positionOpening(keys, chain.account, chain.memo);
    return Buffer.from(be32(await commitment(o.posSecret, m.side, m.N, o.salt))).equals(Buffer.from(chain.commitment));
  };
  assert.equal(await findKeySet(keySets, chain.account, chain.memo, opens), null, "the owner's own keys do not open it");
  const found = await findKeySet(own, chain.account, chain.memo, opens);
  assert.ok(found, "the session's keys, derived again, open it");
  assert.deepEqual(found.plain, plain);
  const damaged = chain.memo.slice();
  damaged[40] ^= 1;
  const got = await recoverOpening(keySets[found.index].keys, chain.account, damaged.subarray(0, 24), chain.commitment, candidates(), { session: opener });
  assert.deepEqual(got, { side: plain.side, N: plain.N, posSecret: chain.opened.posSecret, salt: chain.opened.salt });

  const C = 2_000_000n, E = 1n << 64n;
  const prove = async (circuit, w) => {
    const { proof, publicSignals } = await snarkjs.groth16.fullProve(w, `${build}${circuit}_js/${circuit}.wasm`, `${build}${circuit}_final.zkey`);
    assert.equal(await snarkjs.groth16.verify(vkey(circuit), publicSignals, proof), true, circuit);
    assert.equal(BigInt(publicSignals[0]), BigInt("0x" + Buffer.from(chain.commitment).toString("hex")), `${circuit} opens the stored commitment`);
  };
  await prove("refresh", await refreshWitness({
    posSecret: got.posSecret, salt: got.salt, side: got.side, N: got.N, C, E, Isnap: 0n, Inow: 0n, Fmax: 0n,
    lo: (E * 9n) / 10n, hi: (E * 11n) / 10n, maintBps: 500n, account: chain.account, owner, seq: 1n, paramsVersion: 1n,
  }));
  const close = await requestCloseIx(program, { owner, marketId: MARKET_ID, accountId: chain.accountId, accountCreatedSlot: 1n, remaining: [] });
  assert.ok(close[0].keys.some((k) => k.pubkey.equals(owner) && k.isSigner));
  assert.ok(close[0].keys.some((k) => k.pubkey.equals(chain.account)));
  assert.ok(!close[0].keys.some((k) => k.pubkey.equals(chain.grant.sessionKey.publicKey)));
  const money = { side: got.side, N: got.N, C, E, M: (E * 11n) / 10n, Iclose: 0n, Isnap: 0n, maxPayoutMult: 10n };
  await prove("settle", await settleWitness({ posSecret: got.posSecret, salt: got.salt, ...money, P: payout(money), account: chain.account, owner, dest: owner, seq: 2n, paramsVersion: 1n }));
}

test("full recovery of a session's position: a wallet-signature key", { skip: noKeys }, async () => {
  const keys = await deriveKeys(signature);
  const chain = await sessionOpens(keys.masterSecret);
  await ownerRecovers(setsOf(await deriveKeys(signature), MEMO_KEY_V1), chain);
});

test("full recovery of a session's position: a passkey key", { skip: noKeys }, async () => {
  const { r, k, auth } = await setUp();
  const chain = await sessionOpens(r.keys.masterSecret);
  await ownerRecovers((await unlockWithPasskey(ctx, k, { rpId: RP, credentials: auth })).keySets, chain);
});

test("full recovery of a session's position: a migrated wallet, granted before and after the move", { skip: noKeys }, async () => {
  const before = await sessionOpens((await deriveKeys(signature)).masterSecret);
  const { r, k, auth } = await setUp({ legacySeed: legacySeed(signature) });
  const later = await sessionOpens(r.keys.masterSecret);
  const u = await unlockWithPasskey(ctx, k, { rpId: RP, credentials: auth });
  await ownerRecovers(u.keySets, before);
  await ownerRecovers(u.keySets, later);
});

test("full recovery of a session's position: the recovery code alone", { skip: noKeys }, async () => {
  const { r, k, code } = await setUp();
  const chain = await sessionOpens(r.keys.masterSecret);
  await ownerRecovers(unlockWithRecoveryCode(ctx, k, code).keySets, chain);
});

test("the session keys are HKDF of the master secret under their own label, the session's address and its created_slot", async () => {
  assert.equal(SESSION_KEYS_LABEL, "ringside-zk-session v1");
  const master = (await deriveKeys(signature)).masterSecret;
  const session = Keypair.generate().publicKey;
  const createdSlot = 0x0102030405n;
  const label = new TextEncoder().encode(SESSION_KEYS_LABEL);
  const root = hkdf(sha256, be32(master), label, Uint8Array.from([...session.toBytes(), 5, 4, 3, 2, 1, 0, 0, 0]), 32);
  const sub = (info, len) => hkdf(sha256, root, label, new TextEncoder().encode(info), len);
  const keys = deriveSessionKeys(master, { session, createdSlot });
  assert.deepEqual(keys.memoKey, sub("memo", 32));
  assert.deepEqual(keys.viewSecret, sub("view", 32));
  const { FIELD_P } = await import("../dist/zk/field.js");
  assert.equal(keys.masterSecret, BigInt("0x" + Buffer.from(sub("master", 64)).toString("hex")) % FIELD_P);
  assert.equal(memoKeyVersionOf(keys.memoKey), MEMO_KEY_V2);
  assert.ok(sameKeySet(keys.masterSecret, keys.memoKey));
  assert.notDeepEqual(deriveSessionKeys(master, { session: Keypair.generate().publicKey, createdSlot }).memoKey, keys.memoKey);
  assert.notDeepEqual(deriveSessionKeys(master + 1n, { session, createdSlot }).memoKey, keys.memoKey);
});

test("a grant re-created at the same address gets new keys, which the old ones do not open", async () => {
  const master = (await deriveKeys(signature)).masterSecret;
  const session = Keypair.generate().publicKey;
  const old = deriveSessionKeys(master, { session, createdSlot: 100n });
  const later = deriveSessionKeys(master, { session, createdSlot: 101n });
  const account = Keypair.generate().publicKey;
  const o = await newOpening(later, account, plain);
  assert.equal(openMemo(old.memoKey, account, o.memo, MEMO_KEY_V2), null);
  assert.notEqual(await positionSecret(old.masterSecret, account), o.posSecret);
});

test("each grant has a new random session key, and needs the open gate to pass", () => {
  const a = newSessionGrant({ programId, owner, gate: ok });
  const b = newSessionGrant({ programId, owner, gate: ok });
  assert.ok(!a.sessionKey.publicKey.equals(b.sessionKey.publicKey));
  assert.ok(a.session.equals(PublicKey.findProgramAddressSync([Buffer.from("zksess"), owner.toBuffer(), a.sessionKey.publicKey.toBuffer()], programId)[0]));
  assert.ok(a.session.equals(sessionAddress(programId, owner, a.sessionKey.publicKey)));
  assert.equal(a.keys, undefined, "no keys before the session exists on chain");
  assert.throws(() => newSessionGrant({ programId, owner, gate: { ok: false, reason: "set-up-first" } }), /set up a passkey/);
});

test("the keys of a grant come from the created_slot on chain, read at confirmed", async () => {
  const sessionKey = Keypair.generate().publicKey;
  const session = sessionAddress(programId, owner, sessionKey);
  const asked = [];
  const data = () => Buffer.from(sessionData(owner, { sessionKey, createdSlot: 9_000n }));
  const connection = {
    getAccountInfo: async (k, c) => { asked.push([k.toBase58(), c]); return { owner: programId, data: data() }; },
    getSlot: async (c) => { asked.push(["slot", c]); return 999; },
  };
  const o = { connection, programId, owner, masterSecret: 5n, session, sessionKey, gate: ok };
  const got = await sessionGrantKeys(o);
  assert.equal(got.createdSlot, 9_000n);
  assert.deepEqual(got.keys.memoKey, deriveSessionKeys(5n, { session, createdSlot: 9_000n }).memoKey);
  assert.deepEqual(asked, [[session.toBase58(), "confirmed"], ["slot", "confirmed"]]);
  const refused = (data, programOwner) => assert.rejects(sessionGrantKeys({ ...o, connection: oneAccount(data, programOwner) }), /trading session/);
  await refused(null);
  await refused(sessionData(owner, { sessionKey }), Keypair.generate().publicKey);
  await refused(sessionData(Keypair.generate().publicKey, { sessionKey }));
  await refused(sessionData(owner, { sessionKey, version: 2 }));
  await refused(new Uint8Array(330));
  await refused(sessionData(owner, { sessionKey }).subarray(0, 127));
  await assert.rejects(sessionGrantKeys({ ...o, gate: { ok: false, reason: "set-up-first" } }), /set up a passkey/);
});

test("a grant's keys are derived only for the session of the expected session key", async () => {
  const sessionKey = Keypair.generate().publicKey, other = Keypair.generate().publicKey;
  const session = sessionAddress(programId, owner, sessionKey);
  const ask = (o) => sessionGrantKeys({ connection: oneAccount(sessionData(owner, { sessionKey })), programId, owner, masterSecret: 5n, session, sessionKey, gate: ok, ...o });
  await ask({});
  // The address is not the one of this owner and key.
  await assert.rejects(ask({ sessionKey: other }), /trading session/);
  await assert.rejects(ask({ sessionKey: other, connection: oneAccount(sessionData(owner, { sessionKey: other })) }), /trading session/);
  await assert.rejects(ask({ session: Keypair.generate().publicKey }), /trading session/);
  // The account names another key.
  await assert.rejects(ask({ connection: oneAccount(sessionData(owner, { sessionKey: other })) }), /trading session/);
});

test("an expired or disabled session gives no keys, and neither does an unread slot", async () => {
  const sessionKey = Keypair.generate().publicKey;
  const session = sessionAddress(programId, owner, sessionKey);
  const at = (expiry, slot) => sessionGrantKeys({ connection: oneAccount(sessionData(owner, { sessionKey, expiry }), programId, slot), programId, owner, masterSecret: 5n, session, sessionKey, gate: ok });
  await at(1000n, 999);
  await assert.rejects(at(1000n, 1000), /expired or was disabled/);
  await assert.rejects(at(1000n, 1001), /expired or was disabled/);
  await assert.rejects(at(0n, 999), /expired or was disabled/);
  for (const getSlot of [async () => { throw new Error("rpc"); }, async () => undefined, async () => NaN]) {
    const connection = { ...oneAccount(sessionData(owner, { sessionKey })), getSlot };
    await assert.rejects(sessionGrantKeys({ connection, programId, owner, masterSecret: 5n, session, sessionKey, gate: ok }), /current slot/);
  }
});

test("the session's keys open and read none of the owner's other positions", async () => {
  const { r } = await setUp({ legacySeed: legacySeed(signature) });
  const wallet = await deriveKeys(signature);
  const grant = await granted(r.keys.masterSecret);
  const otherSession = await sessionOpens(r.keys.masterSecret);
  const others = [];
  for (const keys of [r.keys, wallet]) {
    const account = Keypair.generate().publicKey;
    const o = await newOpening(keys, account, plain);
    others.push({ account, memo: o.memo, commitment: be32(o.commitment), posSecret: o.posSecret });
  }
  others.push({ account: otherSession.account, memo: otherSession.memo, commitment: otherSession.commitment, posSecret: otherSession.opened.posSecret });
  for (const p of others) {
    for (const v of [MEMO_KEY_V1, MEMO_KEY_V2]) assert.equal(openMemo(grant.keys.memoKey, p.account, p.memo, v), null);
    assert.equal(await recoverOpening(grant.keys, p.account, p.memo.subarray(0, 24), p.commitment, candidates()), null);
    assert.notEqual(await positionSecret(grant.keys.masterSecret, p.account), p.posSecret);
  }
});

// ---- what the chain's bytes say about sessions ----

const session = Keypair.generate().publicKey;
const opener = { session, createdSlot: 4_242n };

test("the opener is read from its fields; a zero opener is the owner's own", () => {
  assert.deepEqual(readOpener(positionData(owner, opener)), opener);
  assert.equal(readOpener(positionData(owner)), null);
  assert.equal(readOpener(positionData(owner, opener).subarray(0, 491)), null, "too short to be this layout");
});

test("a decoded account names its own opener; a zero opener is the owner's own", () => {
  const n = (x) => ({ toString: () => String(x) });
  assert.deepEqual(openerOf({ openerSession: opener.session, openerCreatedSlot: n(opener.createdSlot) }), opener);
  assert.equal(openerOf({ openerSession: PublicKey.default, openerCreatedSlot: n(0) }), null);
});

test("the offsets the client reads are the IDL's", async () => {
  const coder = program.coder.accounts;
  const bytes = await coder.encode("zkAccount", {
    ...coder.decode("zkAccount", Buffer.from(positionData(owner))),
    openerSession: session, openerCreatedSlot: new anchor.BN(4_242), createdSlot: new anchor.BN(9_999),
  });
  assert.equal(bytes.length, 563);
  assert.deepEqual(readOpener(bytes), opener);
  assert.equal(Buffer.from(bytes).readBigUInt64LE(484), 9_999n);
});

/** getProgramAccounts over fixed accounts, honouring the filters it is given. */
function chain(accounts) {
  const bs58 = anchor.utils.bytes.bs58;
  return {
    getProgramAccounts: async (_program, { filters = [], dataSlice } = {}) => accounts.filter((a) => filters.every((f) => (
      f.dataSize !== undefined ? a.data.length === f.dataSize
        : Buffer.from(a.data.subarray(f.memcmp.offset, f.memcmp.offset + bs58.decode(f.memcmp.bytes).length)).equals(Buffer.from(bs58.decode(f.memcmp.bytes)))
    ))).map((a) => ({ pubkey: a.pubkey, account: { data: Buffer.from(dataSlice ? a.data.subarray(dataSlice.offset, dataSlice.offset + dataSlice.length) : a.data) } })),
  };
}

test("sessionOpeners lists the owner's session-opened accounts with their sessions, slots and the account's own creation slot", async () => {
  const zkAccount = (who, o, slot) => ({ pubkey: Keypair.generate().publicKey, data: positionData(who, o, slot) });
  const mine = zkAccount(owner, opener, 6_000n);
  // Same size and same bytes at the owner's offset, but not a ZkAccount.
  const other = zkAccount(owner, opener);
  other.data.fill(0, 0, 8);
  const got = await sessionOpeners(chain([mine, other, zkAccount(owner), zkAccount(Keypair.generate().publicKey, opener)]), programId, owner);
  assert.deepEqual([...got], [[mine.pubkey.toBase58(), { ...opener, accountSlot: 6_000n }]]);
});

test("an opener applies only to the life of the account it was read from", () => {
  const openers = new Map([["a", { ...opener, accountSlot: 6_000n }]]);
  assert.deepEqual(openerFor(openers, "a", 6_000n), opener);
  assert.deepEqual(openerFor(openers, "a", new anchor.BN(6_000)), opener, "as anchor decodes it");
  assert.equal(openerFor(openers, "a", 6_001n), null);
  assert.equal(openerFor(openers, "b", 6_000n), null);
});

test("a failed session lookup keeps what was read before and says so, without failing the scan", async () => {
  const last = new Map([["a", opener]]);
  const fresh = new Map([["b", opener]]);
  assert.deepEqual(await openersOrLast(async () => fresh, last), { openers: fresh, unread: false });
  assert.deepEqual(await openersOrLast(async () => { throw new Error("rpc"); }, last), { openers: last, unread: true });
  const scanned = reduce(initialState({ ok: true }), { type: "scanned", entries: [], sessionsUnread: true });
  assert.equal(scanned.sessionsUnread, true);
  assert.equal(scanned.step, "ready");
  assert.equal(reduce(scanned, { type: "scanned", entries: [] }).sessionsUnread, false);
  assert.match(SESSIONS_UNREAD_COPY, /session/);
});

function zkSession(who, o = {}) {
  return { pubkey: Keypair.generate().publicKey, data: sessionData(who, o) };
}

test("liveSessions lists the owner's sessions that can still open", async () => {
  const live = zkSession(owner);
  const all = [live, zkSession(owner, { expiry: 0n }), zkSession(owner, { expiry: 500n }), zkSession(owner, { opens: 3 }), zkSession(Keypair.generate().publicKey)];
  assert.deepEqual((await liveSessions(chain(all), programId, owner, 500)).map(String), [live.pubkey.toBase58()]);
  // A session of a version this client cannot read counts as live.
  const newer = zkSession(owner, { expiry: 0n, version: 2 });
  assert.deepEqual((await liveSessions(chain([newer]), programId, owner, 500)).map(String), [newer.pubkey.toBase58()]);
  // Too short to be a session: skipped, whatever its bytes say.
  for (const version of [1, 2]) {
    const short = zkSession(owner, { version });
    short.data = short.data.subarray(0, 127);
    assert.deepEqual(await liveSessions(chain([short, live]), programId, owner, 500).then((l) => l.map(String)), [live.pubkey.toBase58()]);
  }
});

test("the previous key is not dropped while a session-opened position was opened with keys derived from it", async () => {
  const before = await sessionOpens((await deriveKeys(signature)).masterSecret);
  const { r, k, auth } = await setUp({ legacySeed: legacySeed(signature) });
  const u = await unlockWithPasskey(ctx, k, { rpId: RP, credentials: auth });
  const account = { account: before.account, status: "open", memo: before.memo };
  assert.equal(countOpenedByPrevious(u.keySets, [{ ...account, session: readOpener(before.data) }]), 1);
  assert.equal(countOpenedByPrevious(u.keySets, [{ ...account, status: "done", session: readOpener(before.data) }]), 0);
  const current = await sessionOpens(r.keys.masterSecret);
  assert.equal(countOpenedByPrevious(u.keySets, [{ account: current.account, status: "open", memo: current.memo, session: readOpener(current.data) }]), 0);
});

// ---- the page ----

const main = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
const between = (a, b) => main.slice(main.indexOf(a), main.indexOf(b, main.indexOf(a)));

test("the page's scan tries the session's keys for an account a session opened", () => {
  const scan = between("async function scan(", "async function readMarkets(");
  assert.match(scan, /sessionOpeners\(/);
  assert.match(scan, /sessionKeySets\(keySets, /);
  assert.match(scan, /openersOrLast\(/);
  assert.match(main, /type: "scanned", \.\.\.await scan\(\)/);
});

test("the page keeps the previous key, and seals the sign-in key, while a trading session is live", () => {
  // The opener comes from the account decoded for the decision, not from a second read.
  assert.match(between("async function manageDropOld(", "function manageCancel("), /session: openerOf\(account\)/);
  assert.doesNotMatch(between("async function manageDropOld(", "function manageCancel("), /sessionOpeners\(/);
  assert.match(between("async function manageDropOld(", "function manageCancel("), /sessionIsLive\(at\.connection\)/);
  assert.match(between("async function setupBlocker(", "class SetupBlocked"), /sessionIsLive\(\)/);
  assert.match(between("async function sessionIsLive(", "\n}"), /liveSessions\(/);
});

test("both guards check for a live session before they read the accounts", () => {
  const before = (body, a, b) => assert.ok(body.indexOf(a) >= 0 && body.indexOf(b) >= 0 && body.indexOf(a) < body.indexOf(b), `${a} comes before ${b}`);
  const drop = between("async function manageDropOld(", "function manageCancel(");
  before(drop, "sessionIsLive(at.connection)", "zkAccount.all(");
  before(between("async function setupBlocker(", "class SetupBlocked"), "sessionIsLive()", "accountsOf(");
});

test("settling a session's position uses the keys the scan chose for it, and closing it forgets them", () => {
  const settle = between("async function doSettle(", "async function feedFor(");
  assert.match(settle, /positionOpening\(keysOf\(pk\)/);
  assert.match(settle, /done === "closed"\) \{[^}]*sessionKeysFor\.delete\(account\)/);
});
