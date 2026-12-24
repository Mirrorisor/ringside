// rekey.ts: replacing a keyring's keys (new root, keyring key, salt and recovery code, each kept way in sealed again).
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Keypair } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { startSetup, enrollPasskey, confirmRecoveryCode, finishSetup } from "../dist/zk/setup.js";
import { startRekey, rekeyPasskey, rekeyWallet, dropRekeyWallet, rekeyProgress, sealRekey, wipeRekey } from "../dist/zk/rekey.js";
import {
  unlockWithPasskey, unlockWithRecoveryCode, unlockWithWallet, addPasskey, addWalletWayIn, confirmNewRecoveryCode, countOpenedByPrevious, dropPrevious,
} from "../dist/zk/waysin.js";
import {
  parseEnvelope, passkeyEnvelopeId, waysIn, keysFromPayload, passkeyPrfInput, ROOT_LEN, ENVELOPE_LEN, SECRET_BOX_LEN, KEYRING_SALT_LEN,
} from "../dist/zk/keyring.js";
import { deriveSessionKeys, sessionKeySets } from "../dist/zk/sessionkeys.js";
import { sealMemo, MEMO_KEY_V2 } from "../dist/zk/memo.js";
import { walletKeyMessage } from "../dist/zk/siws.js";

const wallet = Keypair.generate();
const ctx = { program: Keypair.generate().publicKey, cluster: "devnet", owner: wallet.publicKey };
const RP = "ringside.example", DOMAIN = "ringside.example";
const authData = () => { const d = new Uint8Array(37); d[32] = 0x05; return d.buffer; };
const buf = (u) => u.slice().buffer;
const prfOf = (id, input) => createHash("sha256").update(id).update(input).digest();
const RAW_A = new Uint8Array(16).fill(0xaa), RAW_B = new Uint8Array(16).fill(0xbb), RAW_C = new Uint8Array(16).fill(0xcc);

/** A fake authenticator: `state.pick` is the passkey the user chooses; create() makes `state.makes`. */
function authenticator(state = {}) {
  const calls = { create: 0, get: [] };
  const cred = (id, input, create) => ({
    type: "public-key", rawId: buf(id),
    response: create ? { getAuthenticatorData: authData } : { authenticatorData: authData() },
    getClientExtensionResults: () => ({ prf: { enabled: true, results: { first: buf(new Uint8Array(prfOf(id, input))) } } }),
  });
  return {
    state, calls,
    create: async (o) => { calls.create++; return cred(state.makes, new Uint8Array(o.publicKey.extensions.prf.eval.first), true); },
    get: async (o) => {
      calls.get.push(o);
      const allow = o.publicKey.allowCredentials;
      return cred(allow.length ? new Uint8Array(allow[0].id) : state.pick, new Uint8Array(o.publicKey.extensions.prf.eval.first), false);
    },
  };
}
const signMessage = async (m) => ed25519.sign(m, wallet.secretKey.slice(0, 32));

/** A keyring with passkeys A and B (`two`), a recovery code and, with `withWallet`, a wallet signature; unlocked. */
async function setUp({ two = true, withWallet = false } = {}) {
  const d = startSetup(ctx);
  await enrollPasskey(d, { rpId: RP, credentials: authenticator({ makes: RAW_A }) });
  confirmRecoveryCode(d, d.recovery.code.split("-")[d.typeBackGroup]);
  const r = finishSetup(d);
  const k = { version: 7n, salt: r.onChain.salt, secrets: r.onChain.secrets, envelopes: [...r.onChain.envelopes] };
  const u = unlockWithRecoveryCode(ctx, k, d.recovery.code);
  if (two) k.envelopes.push((await addPasskey(ctx, k, u, { rpId: RP, credentials: authenticator({ makes: RAW_B }) })).envelope);
  if (withWallet) k.envelopes.push((await addWalletWayIn(ctx, k, u, { domain: DOMAIN, signMessage })).envelope);
  return { k, u, code: d.recovery.code };
}
const typed = (d) => { assert.equal(confirmNewRecoveryCode(d.code, d.code.code.split("-")[d.code.typeBackGroup]).ok, true); };
const code = (e) => e?.code;
const err = async (f) => { try { await f(); } catch (e) { return e; } assert.fail("expected an error"); };
const hex = (b) => Buffer.from(b).toString("hex");
/** What the chain holds once the rekey lands. */
const landed = (s) => ({ version: s.expectedVersion + 1n, salt: s.salt, secrets: s.secrets, envelopes: s.envelopes });

async function full({ two = true, withWallet = false, keepWallet = withWallet } = {}) {
  const w = await setUp({ two, withWallet });
  const d = startRekey(ctx, w.k, w.u);
  const auth = authenticator();
  for (const id of two ? [RAW_A, RAW_B] : [RAW_A]) { auth.state.pick = id; await rekeyPasskey(ctx, d, { rpId: RP, credentials: auth }); }
  if (keepWallet) await rekeyWallet(ctx, d, { domain: DOMAIN, signMessage });
  typed(d);
  return { ...w, d, sealed: sealRekey(ctx, d), auth };
}

test("a rekey makes a new root, keyring key, salt and recovery code, and every kept way in opens it", async () => {
  const { k, u, code: oldCode, sealed, auth } = await full({ withWallet: true });
  assert.equal(sealed.expectedVersion, 7n);
  assert.equal(sealed.salt.length, KEYRING_SALT_LEN);
  assert.notEqual(hex(sealed.salt), hex(k.salt));
  assert.equal(sealed.secrets.length, SECRET_BOX_LEN);
  assert.ok(sealed.envelopes.every((e) => e.length === ENVELOPE_LEN));
  assert.deepEqual(waysIn(sealed.envelopes), { passkey: 2, recovery: 1, wallet: 1 });
  assert.notEqual(sealed.code, oldCode);
  const next = landed(sealed);
  const byCode = unlockWithRecoveryCode(ctx, next, sealed.code);
  assert.notEqual(hex(byCode.payload.root), hex(u.payload.root), "a new root");
  assert.notEqual(hex(byCode.keyringKey), hex(u.keyringKey), "a new keyring key");
  assert.equal(byCode.payload.root.length, ROOT_LEN);
  assert.deepEqual({ kind: byCode.payload.prev.kind, secret: hex(byCode.payload.prev.secret) }, { kind: "v2-root", secret: hex(u.payload.root) });
  for (const id of [RAW_A, RAW_B]) {
    auth.state.pick = id;
    assert.equal(hex((await unlockWithPasskey(ctx, next, { rpId: RP, credentials: auth })).payload.root), hex(byCode.payload.root));
  }
  assert.equal(hex((await unlockWithWallet(ctx, next, { domain: DOMAIN, signMessage })).payload.root), hex(byCode.payload.root));
  assert.throws(() => unlockWithRecoveryCode(ctx, next, oldCode), (e) => code(e) === "wrong-code", "the old code does not open the new keyring");
});

test("starting a rekey changes nothing in the unlocked keyring or the one on chain", async () => {
  const w = await setUp();
  const before = JSON.stringify([hex(w.u.payload.root), hex(w.u.keyringKey), w.u.payload.prev, hex(w.k.salt), hex(w.k.secrets), w.k.envelopes.map(hex)]);
  const d = startRekey(ctx, w.k, w.u);
  const auth = authenticator({ pick: RAW_A });
  await rekeyPasskey(ctx, d, { rpId: RP, credentials: auth });
  wipeRekey(d);
  assert.equal(JSON.stringify([hex(w.u.payload.root), hex(w.u.keyringKey), w.u.payload.prev, hex(w.k.salt), hex(w.k.secrets), w.k.envelopes.map(hex)]), before);
});

test("a rekey is refused while a previous key is still held, and when the keyring changed since it was unlocked", async () => {
  const { sealed } = await full();
  const u = unlockWithRecoveryCode(ctx, landed(sealed), sealed.code);
  assert.throws(() => startRekey(ctx, landed(sealed), u), (e) => code(e) === "has-previous");
  const w = await setUp();
  assert.throws(() => startRekey(ctx, { ...w.k, secrets: sealed.secrets }, w.u), (e) => code(e) === "keyring-changed");
});

test("each passkey is tapped with the new salt; a stranger's passkey is refused, a repeat is refused", async () => {
  const w = await setUp();
  const d = startRekey(ctx, w.k, w.u);
  assert.deepEqual(rekeyProgress(d), { passkeys: { done: 0, total: 2 }, wallet: "none", enough: false });
  const auth = authenticator({ pick: RAW_C });
  assert.equal(code(await err(() => rekeyPasskey(ctx, d, { rpId: RP, credentials: auth }))), "not-in-keyring");
  auth.state.pick = RAW_A;
  await rekeyPasskey(ctx, d, { rpId: RP, credentials: auth });
  assert.equal(code(await err(() => rekeyPasskey(ctx, d, { rpId: RP, credentials: auth }))), "already-kept");
  assert.deepEqual(rekeyProgress(d), { passkeys: { done: 1, total: 2 }, wallet: "none", enough: true });
  assert.equal(auth.calls.create, 0, "no new passkey is made");
  const inputs = auth.calls.get.map((o) => hex(new Uint8Array(o.publicKey.extensions.prf.eval.first)));
  assert.ok(inputs.every((i) => i === hex(passkeyPrfInput(d.salt))), "the new salt's PRF input");
});

test("a passkey or wallet signature left out is not a way in to the new keyring", async () => {
  const w = await setUp({ withWallet: true });
  const d = startRekey(ctx, w.k, w.u);
  assert.equal(rekeyProgress(d).wallet, "offer", "a wallet way in is left out until it is asked for");
  const auth = authenticator({ pick: RAW_A });
  await rekeyPasskey(ctx, d, { rpId: RP, credentials: auth });
  await rekeyWallet(ctx, d, { domain: DOMAIN, signMessage });
  assert.equal(rekeyProgress(d).wallet, "kept");
  dropRekeyWallet(d);
  assert.equal(rekeyProgress(d).wallet, "offer");
  typed(d);
  const s = sealRekey(ctx, d);
  assert.deepEqual(waysIn(s.envelopes), { passkey: 1, recovery: 1, wallet: 0 });
  assert.deepEqual(s.envelopes.map(parseEnvelope).filter((e) => e.kind === "passkey").map((e) => hex(e.id)), [hex(passkeyEnvelopeId(RAW_A))]);
  auth.state.pick = RAW_B;
  assert.equal(code(await err(() => unlockWithPasskey(ctx, landed(s), { rpId: RP, credentials: auth }))), "not-in-keyring");
  assert.equal(code(await err(() => unlockWithWallet(ctx, landed(s), { domain: DOMAIN, signMessage }))), "wallet-none");
});

test("the wallet signature alone can stand beside the new code", async () => {
  const w = await setUp({ two: false, withWallet: true });
  const d = startRekey(ctx, w.k, w.u);
  await rekeyWallet(ctx, d, { domain: DOMAIN, signMessage });
  typed(d);
  assert.deepEqual(waysIn(sealRekey(ctx, d).envelopes), { passkey: 0, recovery: 1, wallet: 1 });
});

test("a wallet that signs differently the second time is not sealed", async () => {
  const w = await setUp({ withWallet: true });
  const d = startRekey(ctx, w.k, w.u);
  let n = 0;
  const other = Keypair.generate();
  const unstable = async (m) => (n++ ? ed25519.sign(m, other.secretKey.slice(0, 32)) : signMessage(m));
  assert.equal(code(await err(() => rekeyWallet(ctx, d, { domain: DOMAIN, signMessage: unstable }))), "wallet-unstable");
  assert.equal(rekeyProgress(d).wallet, "offer");
});

test("nothing is sealed without the code typed back and one other way in", async () => {
  const w = await setUp();
  const d = startRekey(ctx, w.k, w.u);
  typed(d);
  assert.throws(() => sealRekey(ctx, d), (e) => code(e) === "rekey-weak");
  await rekeyPasskey(ctx, d, { rpId: RP, credentials: authenticator({ pick: RAW_A }) });
  d.code.confirmed = false;
  assert.throws(() => sealRekey(ctx, d), (e) => e.code === "not-ready");
});

test("positions opened before the rekey, by the owner or a session, still open with the previous key", async () => {
  const { u, sealed } = await full();
  const next = unlockWithRecoveryCode(ctx, landed(sealed), sealed.code);
  const account = Keypair.generate().publicKey;
  const opener = { session: Keypair.generate().publicKey, createdSlot: 99n };
  const old = keysFromPayload(u.payload).current;
  assert.equal(next.keySets.length, 2);
  assert.equal(next.keySets[1].keys.masterSecret, old.masterSecret);
  const granted = deriveSessionKeys(old.masterSecret, opener);
  assert.equal(sessionKeySets(next.keySets, opener)[1].keys.masterSecret, granted.masterSecret);
  const plain = { side: 0, N: 5n, tierIndex: 0, widthBps: 100 };
  for (const [memoKey, session] of [[old.memoKey, null], [granted.memoKey, opener]]) {
    const memo = sealMemo(memoKey, account, plain, MEMO_KEY_V2);
    const accounts = [{ account, status: "open", memo, session }];
    assert.equal(countOpenedByPrevious(next.keySets, accounts), 1);
    assert.throws(() => dropPrevious(ctx, landed(sealed), next, countOpenedByPrevious(next.keySets, accounts)), /positions opened with the previous key/);
  }
});

test("a rekey draft is wiped: keys, root and recovery secret", async () => {
  const w = await setUp();
  const d = startRekey(ctx, w.k, w.u);
  const { keyringKey, payload, code: draftCode } = d;
  wipeRekey(d);
  for (const b of [keyringKey, payload.root, payload.prev.secret, draftCode.secret]) assert.ok(b.every((x) => x === 0));
  assert.ok(!w.u.payload.root.every((x) => x === 0), "the unlocked keyring is not touched");
});

// ---- the page's card and copy ----
import { readFileSync } from "node:fs";
import { reduceManage, initialManage, MANAGE_COPY } from "../dist/zk/page/manage.js";
import { KEYRING_COPY } from "../dist/zk/page/keyring.js";

test("the card walks ways in, then the new code, then the type-back; busy blocks moving on", () => {
  let p = reduceManage({ ...initialManage, busy: "Checking…" }, { type: "rekey", typeBackGroup: 3 });
  assert.deepEqual(p, { view: "rekey", step: "ways", typeBackGroup: 3, busy: null, error: null, sealed: false });
  assert.equal(reduceManage(p, { type: "code-saved" }), p);
  p = reduceManage(p, { type: "busy", label: "Waiting for your passkey…" });
  assert.equal(reduceManage(p, { type: "rekey-code" }), p);
  assert.equal(reduceManage(p, { type: "cancel" }), p);
  p = reduceManage(p, { type: "idle" });
  assert.equal(p.busy, null);
  p = reduceManage(p, { type: "rekey-code" });
  assert.equal(p.step, "show");
  assert.equal(reduceManage(p, { type: "back-to-ways" }).step, "ways");
  p = reduceManage(p, { type: "code-saved" });
  assert.equal(p.step, "type-back");
  assert.equal(reduceManage(p, { type: "back-to-code" }).step, "show");
  p = reduceManage(p, { type: "sealed" });
  p = reduceManage(p, { type: "back-to-code" });
  assert.equal(reduceManage(p, { type: "back-to-ways" }), p, "once sealed, the ways in can't change: the bytes are fixed");
  assert.deepEqual(reduceManage(p, { type: "cancel" }), initialManage);
});

test("the copy says what replacing the keys does not fix", () => {
  assert.match(MANAGE_COPY.rekeyLimits, /can still read/i);
  assert.match(MANAGE_COPY.rekeyLimits, /wallet itself is compromised/i);
  assert.match(MANAGE_COPY.rekeyWalletWarn, /signature from before won't open/i);
  assert.match(MANAGE_COPY.rekeyWalletWarn, /look-alike site/i);
  assert.match(MANAGE_COPY.rekeyUnsure, /one of the two codes unlocks/i);
  assert.doesNotMatch(MANAGE_COPY.rekeyUnsure, /either your passkey/i);
  assert.match(MANAGE_COPY.rekeyDone, /viewing key/i);
  assert.match(MANAGE_COPY.rekeyHasPrevious, /close and settle/i);
  assert.match(MANAGE_COPY.rekeyHasPrevious, /don't open new positions/i);
  assert.match(MANAGE_COPY.rekeyDone, /can still read/i);
  assert.match(MANAGE_COPY.rekeyUnsure, /keep the new code and your old one/i);
  assert.match(MANAGE_COPY.dropOldBodyRotated, /does not lock out/i);
  assert.doesNotMatch(MANAGE_COPY.dropOldBodyRotated + KEYRING_COPY.oldKeyBannerRotated, /sign-in/i);
  assert.match(KEYRING_COPY.leaked, /Replace my keys/);
  assert.doesNotMatch(KEYRING_COPY.leaked, /can't yet replace/);
});

const main = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
const between = (from, to) => {
  const a = main.indexOf(from), b = main.indexOf(to, a + from.length);
  assert.ok(a >= 0 && b > a, `${from} … ${to}`);
  return main.slice(a, b);
};
const before = (body, a, b) => assert.ok(body.indexOf(a) >= 0 && body.indexOf(b) > body.indexOf(a), `${a} comes before ${b}`);

test("the page's rekey guard: an unresolved change, then live sessions, then the keyring", () => {
  const guard = between("async function rekeyGuard(", "\n}");
  before(guard, "outcomeOf(pendingChange)", "sessionIsLive()");
  before(guard, "sessionIsLive()", "freshKeyring(");
  assert.match(between("async function manageRekey(", "\n}"), /rekeyGuard\(/);
  const save = between("async function manageRekeySave(", "\n}");
  assert.match(save, /rekeyGuard\(/);
  assert.match(save, /await rekeyKeyringIx\([\s\S]*expectedVersion: s\.expectedVersion/);
  assert.match(save, /await send\(ixs, check\)/);
  assert.match(between("async function sendChange(", "\n}"), /pendingChange = /);
});

test("the page never discards a new code whose save may have landed", () => {
  const cancel = between("async function manageCancelRekey(", "\n}");
  before(cancel, "outcomeOf(pendingRekey)", 'out === "unknown"');
  before(cancel, 'out === "unknown"', "rekeyNotLanded(");
  assert.doesNotMatch(cancel, /rekeyNotSaved|wipeRekeyDraft/, "nothing is said or discarded before the chain was asked");
  assert.match(between("function disconnect()", "\n}"), /wipeRekeyDraft\(\)/);
});

test("a scan that was running when the keys changed is run again, not shown", () => {
  const scan = between("async function scan(", "async function readMarkets(");
  assert.match(between("function adoptKeySets(", "\n}"), /keyGeneration\+\+/);
  before(scan, "const generation = keyGeneration", "findKeySet(");
  assert.match(scan, /const ck = `\$\{generation\}:/);
  before(scan, "if (generation !== keyGeneration) return scan();", "sessionKeysFor.set(");
});

// ---- review fixes ----
import { addPasskey as add } from "../dist/zk/waysin.js";
import { createViewKeyPublisher } from "../dist/zk/page/social.js";

/** An authenticator whose answer differs every time it is asked. */
function forgetful(pick) {
  let n = 0;
  const real = authenticator({ pick, makes: RAW_C });
  const wrap = (f) => async (o) => { const c = await f(o); const first = new Uint8Array(32).fill(++n); return { ...c, getClientExtensionResults: () => ({ prf: { enabled: true, results: { first: buf(first) } } }) }; };
  return { create: wrap(real.create), get: wrap(real.get), calls: real.calls, state: real.state };
}

test("a rekey asks of a passkey what adding one does: a second answer equal to the first, and an iOS that can be trusted", async () => {
  const w = await setUp();
  const d = startRekey(ctx, w.k, w.u);
  assert.equal(code(await err(() => add(ctx, w.k, w.u, { rpId: RP, credentials: forgetful() }))), "passkey-changed");
  assert.equal(code(await err(() => rekeyPasskey(ctx, d, { rpId: RP, credentials: forgetful(RAW_A) }))), "passkey-changed");
  assert.equal(rekeyProgress(d).passkeys.done, 0);
  const auth = authenticator({ pick: RAW_A });
  const ios = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) Mobile/15E148";
  assert.equal(code(await err(() => rekeyPasskey(ctx, d, { rpId: RP, userAgent: ios, credentials: auth }))), "old-ios");
  assert.equal(auth.calls.get.length, 0, "refused before any prompt");
  await rekeyPasskey(ctx, d, { rpId: RP, credentials: auth });
  assert.equal(auth.calls.get.length, 2);
  assert.equal(auth.calls.get[0].publicKey.allowCredentials.length, 0);
  assert.deepEqual(new Uint8Array(auth.calls.get[1].publicKey.allowCredentials[0].id), RAW_A, "the second read names the passkey of the first");
  assert.match(readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8"), /rekeyPasskey\(kctx\(\), d, \{ rpId, userAgent: navigator\.userAgent \}\)/);
});

test("after a rekey an old wallet signature opens nothing, also once the wallet way in is added again", async () => {
  const { k, sealed } = await full({ withWallet: true, keepWallet: false });
  const old = await signMessage(walletKeyMessage(ctx, DOMAIN, k.salt));
  const next = landed(sealed), u = unlockWithRecoveryCode(ctx, next, sealed.code);
  next.envelopes = [...next.envelopes, (await addWalletWayIn(ctx, next, u, { domain: DOMAIN, signMessage })).envelope];
  assert.equal(code(await err(() => unlockWithWallet(ctx, next, { domain: DOMAIN, signMessage: async () => old }))), "wallet-bad-signature");
});

test("the rekey instruction is built before anything counts as sent", () => {
  const save = between("async function manageRekeySave(", "\n}");
  before(save, "await rekeyKeyringIx(", "sending = true");
  before(save, "sending = true", "await send(");
});

test("another device's rekey is told on leaving, and locks this tab", () => {
  const left = between("async function rekeyNotLanded(", "\n}");
  before(left, "readKeyring()", "lockKeyring(MANAGE_COPY.rekeyByOther)");
  before(left, "lockKeyring(MANAGE_COPY.rekeyByOther)", "MANAGE_COPY.rekeyNotSaved");
  assert.match(between("async function manageCancelRekey(", "\n}"), /rekeyNotLanded\(/);
});

test("a settled position doesn't hide the removal of the previous key, and the removal waits out earlier opens", () => {
  assert.match(main, /const oldKeyCount = \(\) => state\.positions\.filter\(\(p\) => p\.oldKey && p\.chain\.status !== "done"\)/);
  const drop = between("async function manageDropOld(", "function manageCancel(");
  before(drop, "await waitOutEarlierOpens(", "zkAccount.all(");
  assert.match(between("async function waitOutEarlierOpens(", "\n}"), /blockHeight[\s\S]*\+ 150/);
  assert.match(drop, /minContextSlot|pinnedAt\(/);
});

test("after the keys land, a session that appeared meanwhile is told", () => {
  assert.match(between("async function rekeyDone(", "\n}"), /sessionIsLive\(\)/);
});

test("a stale scan is not returned, and a listed position without its key yet is refused", () => {
  const scan = between("async function scan(", "async function readMarkets(");
  assert.equal(scan.match(/if \(generation !== keyGeneration\) return scan\(\);/g).length, 2);
  assert.match(between("function matched(", "\n}"), /Still reading your positions/);
  assert.match(main, /const keysOf = [^\n]*sessionKeysFor\.get\(matched\(account\)\)/);
});

test("a sent and unconfirmed rekey is mentioned when the wallet goes", () => {
  assert.match(between("function disconnect()", "\n}"), /MANAGE_COPY\.rekeyLeft/);
  assert.match(MANAGE_COPY.rekeyLeft, /keep the new code and your old one/i);
});

test("a view key prompt answered after the keys changed does not leave the old key counted as ready", async () => {
  const ctxV = { domain: "a.example", programId: "p", cluster: "devnet", wallet: "w" };
  const oldKey = new Uint8Array(32).fill(1), newKey = new Uint8Array(32).fill(2);
  let held = null, release;
  const gate = new Promise((r) => (release = r));
  const p = createViewKeyPublisher({
    viewKeyOf: async () => (held ? { key: held, fingerprint: "f" } : null),
    publishViewKey: async (k) => { if (k[0] === 1) await gate; held = k.slice(); },
  });
  const first = p.ensure(oldKey, ctxV);
  p.reset();
  assert.equal(await p.ensure(newKey, ctxV), "ready");
  release(); await first;
  assert.notEqual(p.status, "ready", "the old key was posted last");
  assert.equal(await p.ensure(newKey, ctxV), "ready");
  assert.deepEqual(held, newKey);
});

test("the version of a keyring seen on this device is remembered, and an older one is warned about", () => {
  const f = between("function olderThanSeen(", "\n}");
  assert.match(f, /try \{/);
  assert.match(f, /version/);
  assert.doesNotMatch(f, /secrets|envelopes|salt/);
  assert.match(between("async function checkKeyring(", "\n}"), /olderThanSeen\(k\)/);
});

// ---- second review ----
import { resolveChange, lacksSol } from "../dist/zk/page/outcome.js";
import { firstSeenHeight } from "../dist/zk/page/seen.js";

test("a refusal for lack of SOL is recognised in the node's replies", () => {
  assert.equal(lacksSol({ message: "Simulation failed. \nMessage: x. ", transactionMessage: "Transaction simulation failed: Attempt to debit an account but found no record of a prior credit." }), true);
  assert.equal(lacksSol({ message: "Simulation failed.", transactionLogs: ["Transfer: insufficient lamports 10, need 20"] }), true);
  assert.equal(lacksSol(new Error("Transaction simulation failed: InsufficientFundsForRent")), true);
  assert.equal(lacksSol(new Error("User rejected the request")), false);
  assert.equal(lacksSol(undefined), false);
});

test("every change that may not have been saved says why, and the whole message is shown", () => {
  for (const [from, to] of [["async function setupSave(", "\n}"], ["async function sendChange(", "\n}"], ["async function manageSaveCode(", "\n}"], ["async function manageRekeySave(", "\n}"]]) {
    assert.match(between(from, to), /new Told\([^\n]*sendWhy\(e\)/, from);
  }
  assert.match(main, /const keyMsg = [^\n]*instanceof Told/, "not cut to one short line");
  assert.match(between("const sendWhy = ", ";\n"), /lacksSol\(e\) \? MANAGE_COPY\.noSol/);
  assert.match(MANAGE_COPY.noSol, /enough SOL/);
});

test("the wait before a removal starts when a version is first seen, and nothing but a new version restarts it", async () => {
  const stored = new Map(), store = { getItem: (n) => stored.get(n) ?? null, setItem: (n, v) => stored.set(n, v) };
  let version = 7n, now = 500, asked = [];
  const see = (o = {}) => firstSeenHeight({
    name: "k", version, memory: new Map(), store,
    read: async () => ({ version, slot: 42 }), height: async (slot) => { asked.push(slot); return now; }, ...o,
  });
  assert.equal(await see(), 500);
  assert.deepEqual(asked, [42], "a height no older than the keyring that was read");
  now = 900;
  assert.equal(await see(), 500, "seen before: the wait is not prolonged");
  version = 8n;
  assert.equal(await see(), 900, "a new version starts again");
  version = 9n;
  assert.equal(await see({ read: async () => ({ version: 8n, slot: 1 }) }), null, "not recorded until the finalized keyring shows it");
  assert.equal(await see({ read: async () => null }), null);
  assert.equal(await see(), 900);
});

test("broken or missing storage does no harm: the tab remembers", async () => {
  const boom = () => { throw new Error("blocked"); };
  for (const store of [null, { getItem: boom, setItem: boom }, { getItem: () => "{", setItem: boom }]) {
    const memory = new Map();
    let now = 100;
    const see = () => firstSeenHeight({ name: "k", version: 1n, memory, store, read: async () => ({ version: 1n, slot: 1 }), height: async () => now });
    assert.equal(await see(), 100);
    now = 400;
    assert.equal(await see(), 100);
  }
});

test("a removal asks the RPC for no history, and reads sessions as recently as the accounts", () => {
  assert.doesNotMatch(main, /getSignaturesForAddress\(keyringPda|\.getBlock\(/);
  assert.match(between("async function waitOutEarlierOpens(", "\n}"), /firstSeen\(/);
  assert.match(between("async function manageDropOld(", "function manageCancel("), /sessionIsLive\(at\.connection\)/);
  for (const from of ["async function checkKeyring(", "async function freshKeyring(", "async function changed(", "async function rekeyDone("]) {
    assert.match(between(from, "\n}"), /firstSeen\(|olderThanSeen\(/, from);
  }
  assert.match(between("function olderThanSeen(", "\n}"), /firstSeen\(k\.version\)/);
});

test("a failure before the wallet is asked is a plain failure: nothing is kept as possibly sent", () => {
  const save = between("async function setupSave(", "\n}");
  before(save, "await initKeyringIx(", "sending = true");
  before(save, "sending = true", "await send(");
  before(save, "if (sending)", "outcomeOf(pending)");
  const codeSave = between("async function manageSaveCode(", "\n}");
  before(codeSave, "await putKeyringEnvelopeIx(", "await send(ixs)");
  before(codeSave, "await putKeyringEnvelopeIx(", "try { await send(");
});

test("a closed keyring settles a pending change once its blockhash has expired", async () => {
  const gone = async () => null;
  const ask = (height) => resolveChange({ fate: { mayLand: true, lastValidBlockHeight: 100 }, expectedVersion: 7n, applied: () => false, read: gone, final: async () => ({ height, k: null }) });
  assert.equal(await ask(101), "not-landed");
  assert.equal(await ask(100), "unknown");
});

test("a scan that ends with no keys held is dropped", () => {
  assert.match(between("const dispatch = ", "\n"), /"scanned" && !keys\) return/);
});

test("no chain read is waited for between a tap and a passkey prompt that it can be moved past", () => {
  assert.match(between("async function layoutRefused(", "\n}"), /if \(!beforePrompt\) await read/);
  assert.match(between("async function setupBegin(", "\n}"), /layoutRefused\(true\)/);
  const unlock = between("async function unlockWith(", "\n}");
  before(unlock, "const layout = programConfirmed()", "await open(keyringData)");
  before(unlock, "await open(keyringData)", "await layout");
  const add = between("async function manageAddPasskey(", "\n}");
  assert.match(add, /freshKeyring\(same, true\)/);
  before(add, "await addPasskey(", "await layoutRefused()");
  before(add, "await layoutRefused()", "putKeyringEnvelopeIx(");
  assert.doesNotMatch(between("async function rekeyKeep(", "\n}"), /layoutRefused|programConfirmed|freshKeyring|readKeyring/);
});
