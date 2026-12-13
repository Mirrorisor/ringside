// waysin.ts: unlocking a keyring and managing its ways in, against a fake authenticator.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Keypair } from "@solana/web3.js";
import { startSetup, enrollPasskey, confirmRecoveryCode, finishSetup, SetupError } from "../dist/zk/setup.js";
import {
  unlockOrder, unlockWithPasskey, unlockWithRecoveryCode, addPasskey, startNewRecoveryCode, confirmNewRecoveryCode, newRecoveryEnvelope,
  checkRemoval, changeKey, lock, readLastUse, recordUse, lastUseKey, UnlockError, ENVELOPE_KIND_BYTE,
} from "../dist/zk/waysin.js";
import {
  parseEnvelope, passkeyEnvelopeId, deriveKeysV2, sealEnvelope, sealSecrets, deriveKek, migrationPayload, newKeyringKey,
  newKeyringSalt, newRoot, waysIn, encodeRecoveryCode, ENVELOPE_LEN, SECRET_BOX_LEN,
} from "../dist/zk/keyring.js";
import { PasskeyError } from "../dist/zk/passkey.js";
import { deriveKeysFromSeed } from "../dist/zk/keys.js";
import { MEMO_KEY_V1, MEMO_KEY_V2 } from "../dist/zk/memo.js";

const owner = Keypair.generate().publicKey;
const ctx = { program: Keypair.generate().publicKey, cluster: "devnet", owner };
const RP = "ringside.example";
const authData = () => { const d = new Uint8Array(37); d[32] = 0x05; return d.buffer; };
const buf = (u) => u.slice().buffer;
const prfOf = (id, input) => createHash("sha256").update(id).update(input).digest();

/** A fake authenticator holding several passkeys; get() answers with `pick` (or the only allowed one). */
function authenticator({ makes = new Uint8Array(16).fill(0xaa), pick } = {}) {
  const calls = { create: [], get: [] };
  const cred = (id, input, create) => ({
    type: "public-key", rawId: buf(id),
    response: create ? { getAuthenticatorData: authData } : { authenticatorData: authData() },
    getClientExtensionResults: () => ({ prf: { enabled: true, results: { first: buf(new Uint8Array(prfOf(id, input))) } } }),
  });
  return {
    calls,
    create: async (o) => { calls.create.push(o); return cred(makes, new Uint8Array(o.publicKey.extensions.prf.eval.first), true); },
    get: async (o) => {
      calls.get.push(o);
      const allow = o.publicKey.allowCredentials;
      const id = allow.length ? new Uint8Array(allow[0].id) : pick;
      return cred(id, new Uint8Array(o.publicKey.extensions.prf.eval.first), false);
    },
  };
}

const RAW_A = new Uint8Array(16).fill(0xaa);
const RAW_B = new Uint8Array(16).fill(0xbb);

/** A wallet set up as setup.ts does it, as the chain would hold it. */
async function setUp() {
  const d = startSetup(ctx);
  await enrollPasskey(d, { rpId: RP, credentials: authenticator({ makes: RAW_A }) });
  confirmRecoveryCode(d, d.recovery.code.split("-")[d.typeBackGroup]);
  const r = finishSetup(d);
  return { k: { version: 1n, salt: r.onChain.salt, secrets: r.onChain.secrets, envelopes: r.onChain.envelopes }, code: d.recovery.code, root: d.root.slice() };
}
const err = async (p) => { try { await p; } catch (e) { return e; } assert.fail("expected an error"); };

test("unlockOrder follows the plan: passkey, wallet, recovery; only kinds that exist", async () => {
  const { k } = await setUp();
  assert.deepEqual(unlockOrder(k.envelopes), ["passkey", "recovery"]);
  const wallet = sealEnvelope(ctx, "wallet", new Uint8Array(32).fill(3), newKeyringKey());
  assert.deepEqual(unlockOrder([wallet, ...k.envelopes]), ["passkey", "wallet", "recovery"]);
  assert.deepEqual(unlockOrder([]), []);
});

test("unlock with the passkey: one discoverable prompt for the stored salt, v2 keys first", async () => {
  const { k, root } = await setUp();
  const auth = authenticator({ pick: RAW_A });
  const u = await unlockWithPasskey(ctx, k, { rpId: RP, credentials: auth });
  assert.equal(auth.calls.get.length, 1);
  assert.equal(auth.calls.get[0].publicKey.allowCredentials.length, 0, "any of the user's passkeys for the site");
  assert.deepEqual(u.payload.root, root);
  assert.equal(u.kind, "passkey");
  assert.deepEqual(u.id, passkeyEnvelopeId(RAW_A));
  assert.equal(u.keySets.length, 1);
  assert.deepEqual(u.keySets[0].keys.memoKey, deriveKeysV2(root).memoKey);
  assert.equal(u.keySets[0].memo.keyVersion, MEMO_KEY_V2);
});

test("a passkey that isn't in the keyring is named as such, not as a broken keyring", async () => {
  const { k } = await setUp();
  const e = await err(unlockWithPasskey(ctx, k, { rpId: RP, credentials: authenticator({ pick: RAW_B }) }));
  assert.ok(e instanceof UnlockError);
  assert.equal(e.code, "not-in-keyring");
  const other = { ...ctx, owner: Keypair.generate().publicKey };
  assert.equal((await err(unlockWithPasskey(other, k, { rpId: RP, credentials: authenticator({ pick: RAW_A }) }))).code, "damaged");
});

test("unlock with the recovery code, typed loosely; wrong codes say what is wrong", async () => {
  const { k, code, root } = await setUp();
  const u = unlockWithRecoveryCode(ctx, k, ` ${code.toLowerCase().replace(/-/g, " ")} `);
  assert.deepEqual(u.payload.root, root);
  assert.deepEqual(u.id, new Uint8Array(32));
  const code_ = (t) => { try { unlockWithRecoveryCode(ctx, k, t); } catch (e) { return e.code; } return "ok"; };
  assert.equal(code_(code.slice(0, -1)), "code-length");
  assert.equal(code_(code.replace(/^./, "U")), "code-character");
  const flip = code[0] === "0" ? "1" + code.slice(1) : "0" + code.slice(1);
  assert.equal(code_(flip), "code-checksum");
  // A well-formed code for another keyring.
  const { code: otherCode } = await setUp();
  assert.equal(code_(otherCode), "wrong-code");
});

test("a migrated keyring gives the v2 keys first and the v1 keys second, with their memo versions", () => {
  const salt = newKeyringSalt(), K = newKeyringKey(), root = newRoot(), seed = new Uint8Array(32).fill(9);
  const secret = new Uint8Array(16).fill(1);
  const env = sealEnvelope(ctx, "recovery", deriveKek("recovery", secret, salt), K);
  const k = { version: 1n, salt, secrets: sealSecrets(ctx, K, migrationPayload(root, seed)), envelopes: [env] };
  const u = unlockWithRecoveryCode(ctx, k, encodeRecoveryCode(secret));
  assert.deepEqual(u.keySets.map((s) => s.memo.keyVersion), [MEMO_KEY_V2, MEMO_KEY_V1]);
  assert.deepEqual(u.keySets[0].keys.memoKey, deriveKeysV2(root).memoKey);
  assert.deepEqual(u.keySets[1].keys.memoKey, deriveKeysFromSeed(seed).memoKey);
});

test("addPasskey adds a second passkey that then unlocks on its own", async () => {
  const { k, code, root } = await setUp();
  const u = unlockWithRecoveryCode(ctx, k, code);
  const auth = authenticator({ makes: RAW_B });
  const { envelope, replaces } = await addPasskey(ctx, k, u, { rpId: RP, credentials: auth });
  assert.equal(replaces, false);
  assert.equal(envelope.length, ENVELOPE_LEN);
  assert.equal(auth.calls.get.length, 1, "the unlock test");
  const after = { ...k, envelopes: [...k.envelopes, envelope] };
  const again = await unlockWithPasskey(ctx, after, { rpId: RP, credentials: authenticator({ pick: RAW_B }) });
  assert.deepEqual(again.payload.root, root);

  // The same credential again takes its own slot, even with the keyring full.
  const full = { ...k, envelopes: [...k.envelopes, envelope, ...[1, 2, 3].map((i) => sealEnvelope(ctx, "passkey", new Uint8Array(32).fill(i), u.keyringKey, { id: new Uint8Array(32).fill(i) }))] };
  assert.equal(full.envelopes.length, 6);
  assert.equal((await addPasskey(ctx, full, u, { rpId: RP, credentials: authenticator({ makes: RAW_B }) })).replaces, true);
  const e = await err(addPasskey(ctx, full, u, { rpId: RP, credentials: authenticator({ makes: new Uint8Array(16).fill(0xcc) }) }));
  assert.equal(e.code, "keyring-full");
});

test("addPasskey refuses old iOS before any prompt, and a passkey whose answers differ", async () => {
  const { k, code } = await setUp();
  const u = unlockWithRecoveryCode(ctx, k, code);
  const auth = authenticator();
  const ua = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
  const e = await err(addPasskey(ctx, k, u, { rpId: RP, credentials: auth, userAgent: ua }));
  assert.ok(e instanceof SetupError);
  assert.equal(e.code, "old-ios");
  assert.equal(auth.calls.create.length, 0);

  let n = 0;
  const flaky = authenticator();
  const realGet = flaky.get;
  flaky.get = async (o) => { const c = await realGet(o); const out = new Uint8Array(32).fill(++n); c.getClientExtensionResults = () => ({ prf: { enabled: true, results: { first: out.buffer } } }); return c; };
  assert.equal((await err(addPasskey(ctx, k, u, { rpId: RP, credentials: flaky }))).code, "passkey-changed");

  const wrong = authenticator({ makes: RAW_B });
  wrong.get = async () => ({ type: "public-key", rawId: buf(RAW_A), response: { authenticatorData: authData() }, getClientExtensionResults: () => ({ prf: { enabled: true, results: { first: buf(new Uint8Array(32).fill(1)) } } }) });
  assert.ok((await err(addPasskey(ctx, k, u, { rpId: RP, credentials: wrong }))) instanceof PasskeyError);
});

test("a new recovery code counts only after type-back, opens the same root, and the old one stops", async () => {
  const { k, code, root } = await setUp();
  const u = unlockWithRecoveryCode(ctx, k, code);
  const d = startNewRecoveryCode({ typeBackGroup: 4 });
  assert.throws(() => newRecoveryEnvelope(ctx, k, u, d), (e) => e.code === "not-ready");
  assert.deepEqual(confirmNewRecoveryCode(d, "zz"), { ok: false, reason: "length" });
  assert.deepEqual(confirmNewRecoveryCode(d, d.code.split("-")[4]), { ok: true });
  const env = newRecoveryEnvelope(ctx, k, u, d);
  assert.ok(d.secret.every((b) => b === 0), "secret zeroed");
  assert.deepEqual(parseEnvelope(env).id, new Uint8Array(32));
  // The program puts it in the recovery slot (same kind and zero id), so the keyring after the transaction is:
  const after = { ...k, envelopes: k.envelopes.map((e) => (parseEnvelope(e).kind === "recovery" ? env : e)) };
  assert.deepEqual(unlockWithRecoveryCode(ctx, after, d.code).payload.root, root);
  assert.equal((() => { try { unlockWithRecoveryCode(ctx, after, code); } catch (e) { return e.code; } })(), "wrong-code");
});

test("checkRemoval keeps a recovery code plus one other way in, and warns on the last passkey", async () => {
  const { k, code } = await setUp();
  const u = unlockWithRecoveryCode(ctx, k, code);
  const pk = parseEnvelope(k.envelopes[0]);
  assert.deepEqual(checkRemoval(k, "passkey", pk.id), { ok: false, code: "would-lock-out" });
  assert.deepEqual(checkRemoval(k, "recovery", new Uint8Array(32)), { ok: false, code: "would-lock-out" });
  assert.deepEqual(checkRemoval(k, "passkey", new Uint8Array(32).fill(5)), { ok: false, code: "not-found" });

  const { envelope } = await addPasskey(ctx, k, u, { rpId: RP, credentials: authenticator({ makes: RAW_B }) });
  const two = { ...k, envelopes: [...k.envelopes, envelope] };
  assert.deepEqual(checkRemoval(two, "passkey", pk.id), { ok: true, warn: false });
  const wallet = sealEnvelope(ctx, "wallet", new Uint8Array(32).fill(3), u.keyringKey);
  const withWallet = { ...k, envelopes: [...k.envelopes, wallet] };
  assert.deepEqual(checkRemoval(withWallet, "passkey", pk.id), { ok: true, warn: true });
  assert.deepEqual(waysIn(withWallet.envelopes), { passkey: 1, recovery: 1, wallet: 1 });
  assert.deepEqual(ENVELOPE_KIND_BYTE, { passkey: 1, recovery: 2, wallet: 3 });
});

test("changeKey: new root for new positions, old root kept as previous, same ways in still open it", async () => {
  const { k, code, root } = await setUp();
  const u = unlockWithRecoveryCode(ctx, k, code);
  const c = changeKey(ctx, { ...k, version: 4n }, u);
  assert.equal(c.expectedVersion, 4n);
  assert.equal(c.secrets.length, SECRET_BOX_LEN);
  const after = { ...k, secrets: c.secrets };
  const v = unlockWithRecoveryCode(ctx, after, code);
  assert.notDeepEqual(v.payload.root, root);
  assert.deepEqual(v.payload.prev, { kind: "v2-root", secret: root });
  assert.deepEqual(v.keySets.map((s) => s.memo.keyVersion), [MEMO_KEY_V2, MEMO_KEY_V2]);
  assert.deepEqual(v.keySets[1].keys.memoKey, deriveKeysV2(root).memoKey);
  assert.equal(((() => { try { changeKey(ctx, after, v); } catch (e) { return e.code; } })()), "has-previous");
});

test("lock zeroes what was unlocked", async () => {
  const { k, code } = await setUp();
  const u = unlockWithRecoveryCode(ctx, k, code);
  const key = u.keyringKey, root = u.payload.root, memo = u.keySets[0].keys.memoKey;
  lock(u);
  for (const b of [key, root, memo]) assert.ok(b.every((x) => x === 0));
  assert.deepEqual(u.keySets, []);
});

test("last-use times stay on this device, per wallet, and bad data reads as empty", () => {
  const mem = new Map();
  const store = { getItem: (key) => mem.get(key) ?? null, setItem: (key, v) => mem.set(key, v) };
  const id = new Uint8Array(32).fill(0xab);
  recordUse(store, ctx, { kind: "passkey", id }, 1000);
  recordUse(store, ctx, { kind: "recovery", id: new Uint8Array(32) }, 2000);
  assert.deepEqual(readLastUse(store, ctx), { [lastUseKey("passkey", id)]: 1000, [lastUseKey("recovery", new Uint8Array(32))]: 2000 });
  assert.deepEqual(readLastUse(store, { ...ctx, owner: Keypair.generate().publicKey }), {});
  const [key] = [...mem.keys()];
  mem.set(key, "not json");
  assert.deepEqual(readLastUse(store, ctx), {});
  mem.set(key, JSON.stringify({ "9:zz": 1, [lastUseKey("passkey", id)]: "x" }));
  assert.deepEqual(readLastUse(store, ctx), {});
  const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } };
  recordUse(broken, ctx, { kind: "passkey", id }, 1);
  assert.deepEqual(readLastUse(broken, ctx), {});
});
