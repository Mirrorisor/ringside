// Migration (passkey plan PR 8): a wallet with positions from wallet sign-in seals its old seed beside the new root, so one
// unlock opens both key sets; the old key is dropped only once no position needs it.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Keypair } from "@solana/web3.js";
import { startSetup, confirmRecoveryCode, enrollPasskey, finishSetup, wipeSetup, setupPrfInput } from "../dist/zk/setup.js";
import { unlockWithRecoveryCode, unlockWithPasskey, dropPrevious, sealV1Seed, findKeySet, lock } from "../dist/zk/waysin.js";
import { initialState, reduce, showRecoverV1 } from "../dist/zk/page/state.js";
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

// ---- M-1: a keyring user who recovered v1 seals its seed into the keyring once ----------------------------------------------------
async function fresh() {
  const d = startSetup(ctx);
  const auth = authenticator();
  await enrollPasskey(d, { rpId: "ringside.example", credentials: auth });
  assert.deepEqual(confirmRecoveryCode(d, d.recovery.code.split("-")[d.typeBackGroup]), { ok: true });
  const r = finishSetup(d);
  return { r, k: { version: 3n, salt: r.onChain.salt, secrets: r.onChain.secrets, envelopes: r.onChain.envelopes }, code: d.recovery.code };
}
const v1Sig = new Uint8Array(64).fill(9);
const v1Seed = legacySeed(v1Sig);

test("M-1: the v1 seed seals into an empty slot, and every later unlock opens v1 positions with no v1 signature", async () => {
  const { r, k, code } = await fresh();
  const u = unlockWithRecoveryCode(ctx, k, code);
  assert.equal(u.payload.prev, null);
  const out = sealV1Seed(ctx, k, u, v1Seed, 0);
  assert.equal(out.expectedVersion, 3n);
  assert.deepEqual(out.payload.root, u.payload.root, "the root, and so every position opened with the keyring, is kept");
  const after = unlockWithRecoveryCode(ctx, { ...k, version: 4n, secrets: out.secrets }, code);
  assert.equal(after.keySets.length, 2);
  assert.equal(after.keySets[0].keys.masterSecret, r.keys.masterSecret);
  const v1Keys = deriveKeysFromSeed(v1Seed);
  assert.equal(after.keySets[1].keys.masterSecret, v1Keys.masterSecret);
  assert.equal(after.keySets[1].memo.keyVersion, MEMO_KEY_V1);
  // A position opened before 16 Dec (v1 keys, memo version 1) now opens from the keyring alone, so the scan has nothing unopened and the
  // page neither shows the recover card nor lets recoverV1 ask for the v1 text.
  const account = Keypair.generate().publicKey;
  const plain = { side: 1, N: 5n, tierIndex: 0, widthBps: 1500 };
  const found = await findKeySet(after.keySets, account, sealMemo(v1Keys.memoKey, account, plain, MEMO_KEY_V1), async () => true);
  assert.equal(found.index, 1);
  let s = reduce(initialState({ ok: true }), { type: "connected", address: "Trader1" });
  s = reduce(s, { type: "keys-ready" });
  const entry = (memo) => ({ chain: { account: account.toBase58(), accountId: 1n, status: "open" }, memo, oldKey: true });
  assert.equal(showRecoverV1(reduce(s, { type: "scanned", entries: [entry(null)] })), true, "before sealing: unopened, so the card shows");
  assert.equal(showRecoverV1(reduce(s, { type: "scanned", entries: [entry(found.plain)] })), false, "after sealing: no card, no v1 signature");
  lock(u); lock(after);
});

test("M-1: sealing never replaces a previous key that open positions still use, and replaces an unused one", async () => {
  const { k, code } = await migrated();
  const u = unlockWithRecoveryCode(ctx, k, code);
  assert.equal(u.payload.prev.kind, "v1-seed");
  assert.throws(() => sealV1Seed(ctx, k, u, v1Seed, 1), (e) => e.code === "slot-in-use");
  const out = sealV1Seed(ctx, k, u, v1Seed, 0);
  const after = unlockWithRecoveryCode(ctx, { ...k, secrets: out.secrets }, code);
  assert.equal(after.keySets[1].keys.masterSecret, deriveKeysFromSeed(v1Seed).masterSecret);
  lock(u); lock(after);
});

test("L-1: a secrets write is refused when the keyring was re-sealed elsewhere since the unlock", async () => {
  const { k, code } = await migrated();
  const u = unlockWithRecoveryCode(ctx, k, code);
  const elsewhere = { ...k, version: 9n, secrets: dropPrevious(ctx, k, u, 0).secrets };
  assert.throws(() => dropPrevious(ctx, elsewhere, u, 0), (e) => e.code === "keyring-changed");
  assert.throws(() => sealV1Seed(ctx, elsewhere, u, v1Seed, 0), (e) => e.code === "keyring-changed");
  // After its own write the page records what it wrote, and the next write goes through.
  const own = dropPrevious(ctx, k, u, 0);
  u.payload = own.payload; u.secretsSeen = own.secrets;
  assert.equal(sealV1Seed(ctx, { ...k, version: 5n, secrets: own.secrets }, u, v1Seed, 0).expectedVersion, 5n);
  lock(u);
});
