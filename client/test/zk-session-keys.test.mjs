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
import { zkProgram, requestCloseIx, accountPda, marketPda } from "../dist/zk/program.js";
import { terminateProver } from "../dist/zk/prove.js";
import {
  SESSION_KEYS_LABEL, deriveSessionKeys, sessionAddress, newSessionGrant, sessionKeySets, readOpenerSession, sessionOpeners, liveSessions,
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

/** A position a session opened: the holder has only the grant's keys, and the chain holds the memo, the commitment and the session. */
async function sessionOpens(masterSecret) {
  const grant = newSessionGrant({ programId, owner, masterSecret, gate: ok });
  const accountId = BigInt(grant.session.toBytes()[0]) + 1n;
  const account = accountPda(programId, market, owner, accountId);
  const o = await newOpening(grant.keys, account, plain);
  return { grant, account, accountId, memo: o.memo, commitment: be32(o.commitment), opened: o };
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
  const own = sessionKeySets(keySets, chain.grant.session);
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
  const got = await recoverOpening(keySets[found.index].keys, chain.account, damaged.subarray(0, 24), chain.commitment, candidates(), { session: chain.grant.session });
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
  const close = await requestCloseIx(program, { owner, marketId: MARKET_ID, accountId: chain.accountId, remaining: [] });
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

test("the session keys are HKDF of the master secret under their own label and the session's address", async () => {
  assert.equal(SESSION_KEYS_LABEL, "ringside-zk-session v1");
  const master = (await deriveKeys(signature)).masterSecret;
  const session = Keypair.generate().publicKey;
  const label = new TextEncoder().encode(SESSION_KEYS_LABEL);
  const root = hkdf(sha256, be32(master), label, session.toBytes(), 32);
  const sub = (info, len) => hkdf(sha256, root, label, new TextEncoder().encode(info), len);
  const keys = deriveSessionKeys(master, session);
  assert.deepEqual(keys.memoKey, sub("memo", 32));
  assert.deepEqual(keys.viewSecret, sub("view", 32));
  const { FIELD_P } = await import("../dist/zk/field.js");
  assert.equal(keys.masterSecret, BigInt("0x" + Buffer.from(sub("master", 64)).toString("hex")) % FIELD_P);
  assert.equal(memoKeyVersionOf(keys.memoKey), MEMO_KEY_V2);
  assert.ok(sameKeySet(keys.masterSecret, keys.memoKey));
  assert.notDeepEqual(deriveSessionKeys(master, Keypair.generate().publicKey).memoKey, keys.memoKey);
  assert.notDeepEqual(deriveSessionKeys(master + 1n, session).memoKey, keys.memoKey);
});

test("each grant has a new random session key, and needs the open gate to pass", () => {
  const master = 12345n;
  const a = newSessionGrant({ programId, owner, masterSecret: master, gate: ok });
  const b = newSessionGrant({ programId, owner, masterSecret: master, gate: ok });
  assert.ok(!a.sessionKey.publicKey.equals(b.sessionKey.publicKey));
  assert.notDeepEqual(a.keys.memoKey, b.keys.memoKey);
  assert.ok(a.session.equals(PublicKey.findProgramAddressSync([Buffer.from("zksess"), owner.toBuffer(), a.sessionKey.publicKey.toBuffer()], programId)[0]));
  assert.ok(a.session.equals(sessionAddress(programId, owner, a.sessionKey.publicKey)));
  assert.deepEqual(a.keys.memoKey, deriveSessionKeys(master, a.session).memoKey);
  assert.throws(() => newSessionGrant({ programId, owner, masterSecret: master, gate: { ok: false, reason: "set-up-first" } }), /set up a passkey/);
});

test("the session's keys open and read none of the owner's other positions", async () => {
  const { r } = await setUp({ legacySeed: legacySeed(signature) });
  const wallet = await deriveKeys(signature);
  const grant = newSessionGrant({ programId, owner, masterSecret: r.keys.masterSecret, gate: ok });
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

test("the opener is read from bytes 451 to 483 of a session-opened account only", () => {
  const data = new Uint8Array(491);
  data.set(session.toBytes(), 451);
  assert.ok(readOpenerSession(data).equals(session));
  assert.equal(readOpenerSession(data.subarray(0, 451)), null);
  assert.equal(readOpenerSession(new Uint8Array(491)), null);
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

test("sessionOpeners lists the owner's session-opened accounts with their sessions", async () => {
  const zkAccount = (who, opener) => {
    const data = new Uint8Array(opener ? 491 : 451);
    data.set(who.toBytes(), 40);
    if (opener) data.set(opener.toBytes(), 451);
    return { pubkey: Keypair.generate().publicKey, data };
  };
  const mine = zkAccount(owner, session);
  const got = await sessionOpeners(chain([mine, zkAccount(owner), zkAccount(Keypair.generate().publicKey, session)]), programId, owner);
  assert.deepEqual([...got].map(([k, v]) => [k, v.toBase58()]), [[mine.pubkey.toBase58(), session.toBase58()]]);
});

function zkSession(who, { expiry = 1000n, opens = 0, max = 3, version = 1 } = {}) {
  const data = new Uint8Array(298);
  data.set(createHash("sha256").update("account:ZkSession").digest().subarray(0, 8), 0);
  data[8] = version;
  data.set(who.toBytes(), 11);
  const view = new DataView(data.buffer);
  view.setBigUint64(115, expiry, true);
  view.setUint16(124, max, true);
  view.setUint16(126, opens, true);
  return { pubkey: Keypair.generate().publicKey, data };
}

test("liveSessions lists the owner's sessions that can still open", async () => {
  const live = zkSession(owner);
  const all = [live, zkSession(owner, { expiry: 0n }), zkSession(owner, { expiry: 500n }), zkSession(owner, { opens: 3 }), zkSession(Keypair.generate().publicKey)];
  assert.deepEqual((await liveSessions(chain(all), programId, owner, 500)).map(String), [live.pubkey.toBase58()]);
  // A session of a version this client cannot read counts as live.
  const newer = zkSession(owner, { expiry: 0n, version: 2 });
  assert.deepEqual((await liveSessions(chain([newer]), programId, owner, 500)).map(String), [newer.pubkey.toBase58()]);
});

test("the previous key is not dropped while a session-opened position was opened with keys derived from it", async () => {
  const before = await sessionOpens((await deriveKeys(signature)).masterSecret);
  const { r, k, auth } = await setUp({ legacySeed: legacySeed(signature) });
  const u = await unlockWithPasskey(ctx, k, { rpId: RP, credentials: auth });
  const account = { account: before.account, status: "open", memo: before.memo };
  assert.equal(countOpenedByPrevious(u.keySets, [{ ...account, session: before.grant.session }]), 1);
  assert.equal(countOpenedByPrevious(u.keySets, [{ ...account, status: "done", session: before.grant.session }]), 0);
  const current = await sessionOpens(r.keys.masterSecret);
  assert.equal(countOpenedByPrevious(u.keySets, [{ account: current.account, status: "open", memo: current.memo, session: current.grant.session }]), 0);
});

// ---- the page ----

const main = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
const between = (a, b) => main.slice(main.indexOf(a), main.indexOf(b, main.indexOf(a)));

test("the page's scan tries the session's keys for an account a session opened", () => {
  const scan = between("async function scan(", "async function readMarkets(");
  assert.match(scan, /sessionOpeners\(/);
  assert.match(scan, /sessionKeySets\(keySets, /);
});

test("the page keeps the previous key, and seals the sign-in key, while a trading session is live", () => {
  assert.match(between("async function manageDropOld(", "function manageCancel("), /session: openers\.get\(/);
  assert.match(between("async function manageDropOld(", "function manageCancel("), /sessionIsLive\(\)/);
  assert.match(between("async function setupBlocker(", "class SetupBlocked"), /sessionIsLive\(\)/);
  assert.match(between("async function sessionIsLive(", "\n}"), /liveSessions\(/);
});
