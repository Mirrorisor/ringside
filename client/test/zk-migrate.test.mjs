// Migration (passkey plan PR 8): a wallet with positions from wallet sign-in seals its old seed beside the new root, so one
// unlock opens both key sets; the old key is dropped only once no position needs it.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Keypair } from "@solana/web3.js";
import { startSetup, confirmRecoveryCode, enrollPasskey, finishSetup, wipeSetup, setupPrfInput } from "../dist/zk/setup.js";
import { unlockWithRecoveryCode, unlockWithPasskey, dropPrevious, changeKey, findKeySet, lock, countUnopened } from "../dist/zk/waysin.js";
import { readFileSync } from "node:fs";
import { openSecrets } from "../dist/zk/keyring.js";
import { deriveKeysFromSeed, legacySeed } from "../dist/zk/keys.js";
import { sealMemo, MEMO_KEY_V1, MEMO_KEY_V2 } from "../dist/zk/memo.js";

const owner = Keypair.generate().publicKey;
const ctx = { program: Keypair.generate().publicKey, cluster: "devnet", owner };
const RAW = new Uint8Array(16).fill(0xbb);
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
const signature = new Uint8Array(64).fill(7);
const seed = legacySeed(signature);
const v1 = deriveKeysFromSeed(seed);

async function migrated() {
  const d = startSetup(ctx, { legacySeed: seed });
  const auth = authenticator();
  await enrollPasskey(d, { rpId: "ringside.example", credentials: auth });
  assert.deepEqual(confirmRecoveryCode(d, d.recovery.code.split("-")[d.typeBackGroup]), { ok: true });
  const r = finishSetup(d);
  const k = { version: 0n, salt: r.onChain.salt, secrets: r.onChain.secrets, envelopes: r.onChain.envelopes };
  return { d, r, k, auth, code: d.recovery.code };
}

test("startSetup copies the legacy seed and refuses a wrong length", () => {
  const d = startSetup(ctx, { legacySeed: seed });
  assert.deepEqual(d.legacy, seed);
  assert.notEqual(d.legacy, seed, "a copy, so wiping the draft doesn't touch the caller's bytes");
  assert.equal(startSetup(ctx).legacy, null);
  assert.throws(() => startSetup(ctx, { legacySeed: new Uint8Array(31) }), /32 bytes/);
});

test("a migrated keyring gives the new key first and the wallet sign-in key second", async () => {
  const { r } = await migrated();
  assert.equal(r.keySets.length, 2);
  assert.equal(r.keySets[0].memo.keyVersion, MEMO_KEY_V2);
  assert.equal(r.keySets[1].memo.keyVersion, MEMO_KEY_V1);
  assert.deepEqual(r.keys, r.keySets[0].keys);
  assert.equal(r.keySets[1].keys.masterSecret, v1.masterSecret);
  assert.deepEqual(r.keySets[1].keys.memoKey, v1.memoKey);
  assert.notEqual(r.keySets[0].keys.masterSecret, v1.masterSecret);
});

test("both ways in open both key sets", async () => {
  const { r, k, auth, code, d } = await migrated();
  for (const u of [unlockWithRecoveryCode(ctx, k, code), await unlockWithPasskey(ctx, k, { rpId: "ringside.example", credentials: auth })]) {
    assert.equal(u.keySets.length, 2);
    assert.equal(u.keySets[0].keys.masterSecret, r.keys.masterSecret);
    assert.equal(u.keySets[1].keys.masterSecret, v1.masterSecret);
    assert.equal(u.payload.prev.kind, "v1-seed");
    assert.deepEqual(u.payload.prev.secret, seed);
  }
  assert.ok(setupPrfInput(d));
});

test("a new wallet's set-up still carries no previous key", async () => {
  const d = startSetup(ctx);
  await enrollPasskey(d, { rpId: "ringside.example", credentials: authenticator() });
  confirmRecoveryCode(d, d.recovery.code.split("-")[d.typeBackGroup]);
  const r = finishSetup(d);
  assert.equal(r.keySets.length, 1);
});

test("wipeSetup zeroes the draft's copy of the legacy seed", async () => {
  const d = startSetup(ctx, { legacySeed: seed });
  const held = d.legacy;
  wipeSetup(d);
  assert.ok(held.every((b) => b === 0));
  assert.equal(d.legacy, null);
  assert.ok(seed.some((b) => b !== 0), "the caller's seed is untouched");
});

test("findKeySet tells which key opened a position, and needs the commitment check to pass", async () => {
  const { r } = await migrated();
  const account = Keypair.generate().publicKey;
  const plain = { side: 1, N: 5n, tierIndex: 0, widthBps: 500 };
  const oldMemo = sealMemo(v1.memoKey, account, plain, MEMO_KEY_V1);
  const newMemo = sealMemo(r.keys.memoKey, account, plain, MEMO_KEY_V2);
  const ok = async () => true;
  assert.equal((await findKeySet(r.keySets, account, oldMemo, ok)).index, 1);
  assert.equal((await findKeySet(r.keySets, account, newMemo, ok)).index, 0);
  assert.equal((await findKeySet(r.keySets, account, newMemo, ok)).plain.N, 5n);
  assert.equal(await findKeySet(r.keySets, account, oldMemo, async () => false), null);
  assert.equal(await findKeySet(r.keySets, Keypair.generate().publicKey, newMemo, ok), null, "a memo is bound to its account");
  // The check is given the keys of the set that opened the memo.
  let seen = null;
  await findKeySet(r.keySets, account, oldMemo, async (keys) => { seen = keys.masterSecret; return true; });
  assert.equal(seen, v1.masterSecret);
});

test("dropPrevious: refused while old positions remain, then keeps the root and drops the seed", async () => {
  const { r, k, code } = await migrated();
  const u = unlockWithRecoveryCode(ctx, k, code);
  assert.throws(() => dropPrevious(ctx, k, u, 1), /close the positions/);
  const out = dropPrevious(ctx, { ...k, version: 4n }, u, 0);
  assert.equal(out.expectedVersion, 4n);
  const back = openSecrets(ctx, out.secrets, u.keyringKey);
  assert.equal(back.prev, null);
  assert.deepEqual(back.root, u.payload.root);
  const after = unlockWithRecoveryCode(ctx, { ...k, secrets: out.secrets }, code);
  assert.equal(after.keySets.length, 1);
  assert.equal(after.keySets[0].keys.masterSecret, r.keys.masterSecret);
  assert.throws(() => dropPrevious(ctx, k, after, 0), /no previous key/);
  lock(u); lock(after);
});

test("L-1: a secrets write is refused when the keyring was re-sealed elsewhere since the unlock", async () => {
  const { k, code } = await migrated();
  const u = unlockWithRecoveryCode(ctx, k, code);
  const own = dropPrevious(ctx, k, u, 0);
  const elsewhere = { ...k, version: 9n, secrets: own.secrets };
  assert.throws(() => dropPrevious(ctx, elsewhere, u, 0), (e) => e.code === "keyring-changed");
  // After its own write the page records what it wrote.
  u.payload = own.payload; u.secretsSeen = own.secrets;
  assert.equal(changeKey(ctx, elsewhere, u).expectedVersion, 9n);
  assert.throws(() => changeKey(ctx, { ...elsewhere, secrets: k.secrets }, u), (e) => e.code === "keyring-changed");
  const main = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  assert.match(main, /unlocked!\.payload = out\.payload;\s*unlocked!\.secretsSeen = out\.secrets;/);
  lock(u);
});

test("the old key is kept while any unfinished account opens with it, whatever list the page shows it in", async () => {
  const { countOpenedByPrevious } = await import("../dist/zk/waysin.js");
  const { r } = await migrated();
  const acct = () => Keypair.generate().publicKey;
  const plain = { side: 0, N: 5n, tierIndex: 0, widthBps: 1500 };
  const onOld = (status) => { const account = acct(); return { account, status, memo: sealMemo(v1.memoKey, account, plain, MEMO_KEY_V1) }; };
  const onNew = (status) => { const account = acct(); return { account, status, memo: sealMemo(r.keys.memoKey, account, plain, MEMO_KEY_V2) }; };
  assert.equal(countOpenedByPrevious(r.keySets, [onNew("open"), onOld("done")]), 0);
  // Open, pending, closed and forfeited accounts all still need their key, listed by the page or not.
  assert.equal(countOpenedByPrevious(r.keySets, ["pendingOpen", "open", "pendingClose", "closed", "forfeited"].map(onOld)), 5);
  assert.equal(countOpenedByPrevious(r.keySets.slice(0, 1), [onOld("open")]), 0, "no previous key, nothing to keep");
  // A live account that no known key opens can't be said not to need the previous one.
  const unknown = (status) => ({ account: acct(), status, memo: new Uint8Array(64) });
  assert.equal(countUnopened(r.keySets, [onNew("open"), onOld("open"), unknown("done")]), 0);
  assert.equal(countUnopened(r.keySets, [onNew("open"), unknown("open"), unknown("closed")]), 2);
  const main = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  const drop = main.slice(main.indexOf("async function manageDropOld("), main.indexOf("function manageCancel("));
  assert.match(drop, /zkAccount\.all\([\s\S]*?dropPrevious\(kctx\(\), keyringData!, unlocked!, countOpenedByPrevious\(keySets,/);
});
