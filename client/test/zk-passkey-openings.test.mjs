// Openings with passkey and keyring keys: the same derivation as wallet sign-in keys (memo key, account, memo nonce), and full
// recovery of a position, from nothing but the chain's bytes, by every way of getting the keys back.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { Keypair } from "@solana/web3.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import * as snarkjs from "snarkjs";
import { deriveKeys, legacySeed, positionSecret } from "../dist/zk/keys.js";
import { commitSalt, newOpening, positionOpening, recoverOpening } from "../dist/zk/opening.js";
import { openMemo, MEMO_KEY_V1, MEMO_KEY_V2 } from "../dist/zk/memo.js";
import { deriveKeysV2 } from "../dist/zk/keyring.js";
import { startSetup, confirmRecoveryCode, enrollPasskey, finishSetup } from "../dist/zk/setup.js";
import { unlockWithPasskey, unlockWithRecoveryCode, findKeySet } from "../dist/zk/waysin.js";
import { settleWitness } from "../dist/zk/inputs.js";
import { payout } from "../dist/zk/math.js";
import { terminateProver } from "../dist/zk/prove.js";

const owner = Keypair.generate().publicKey;
const ctx = { program: Keypair.generate().publicKey, cluster: "devnet", owner };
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
const signature = new Uint8Array(64).fill(7);
const be32 = (v) => Uint8Array.from(Buffer.from(v.toString(16).padStart(64, "0"), "hex"));
const plain = { side: 1, N: 7_000_000n, tierIndex: 0, widthBps: 1500 };
const candidates = () => [0, 1].flatMap((side) => [1_000_000n, 3_000_000n, 7_000_000n, 9_000_000n].map((N) => ({ side, N })));

async function setUp(opts = {}) {
  const d = startSetup(ctx, opts);
  const auth = authenticator();
  await enrollPasskey(d, { rpId: RP, credentials: auth });
  assert.deepEqual(confirmRecoveryCode(d, d.recovery.code.split("-")[d.typeBackGroup]), { ok: true });
  const r = finishSetup(d);
  const k = { version: 1n, salt: r.onChain.salt, secrets: r.onChain.secrets, envelopes: r.onChain.envelopes };
  return { r, k, auth, code: d.recovery.code };
}

/** What the chain holds for a position opened with these keys. */
async function open(keys, keyVersion) {
  const account = Keypair.generate().publicKey;
  const o = await newOpening(keys, account, plain, keyVersion === undefined ? {} : { keyVersion });
  return { account, memo: o.memo, commitment: be32(o.commitment), opened: o };
}

const build = new URL("../../zk/build/", import.meta.url).pathname;
const noKeys = !existsSync(`${build}settle_final.zkey`) && "zk/build (proving keys) not present";
const vk = () => JSON.parse(readFileSync(new URL("../../zk/spec/vkeys/settle_vkey.json", import.meta.url)));
after(() => terminateProver());

/** A settle proof for the on-chain commitment, made with a recovered opening and checked against the frozen key. */
async function settles(chain, got) {
  const money = { side: got.side, N: got.N, C: 2_000_000n, E: 1n << 64n, M: (1n << 64n) * 11n / 10n, Iclose: 0n, Isnap: 0n, maxPayoutMult: 10n };
  const w = await settleWitness({
    posSecret: got.posSecret, salt: got.salt, ...money, P: payout(money), account: chain.account, owner, dest: owner, seq: 0n, paramsVersion: 1n,
  });
  const { proof, publicSignals } = await snarkjs.groth16.fullProve(w, `${build}settle_js/settle.wasm`, `${build}settle_final.zkey`);
  assert.equal(await snarkjs.groth16.verify(vk(), publicSignals, proof), true);
  assert.equal(BigInt(publicSignals[0]), BigInt("0x" + Buffer.from(chain.commitment).toString("hex")), "the proof opens the stored commitment");
}

/** Everything from the chain's bytes and the key sets one way in gives back. */
async function recovers(keySets, chain, expectIndex) {
  const found = await findKeySet(keySets, chain.account, chain.memo, async (ks, m) => {
    const o = await positionOpening(ks, chain.account, chain.memo);
    const { commitment } = await import("../dist/zk/commit.js");
    return Buffer.from(be32(await commitment(o.posSecret, m.side, m.N, o.salt))).equals(Buffer.from(chain.commitment));
  });
  assert.equal(found?.index, expectIndex);
  assert.deepEqual(found.plain, plain);
  const keys = keySets[found.index].keys;
  const o = await positionOpening(keys, chain.account, chain.memo);
  assert.equal(o.posSecret, chain.opened.posSecret);
  assert.equal(o.salt, chain.opened.salt);
  // The same derivation for every kind of key: HKDF of the memo key over (account, memo nonce).
  const info = new Uint8Array([...chain.account.toBytes(), ...chain.memo.subarray(0, 24)]);
  const okm = hkdf(sha256, keys.memoKey, new TextEncoder().encode("ringside-zk-salt v1"), info, 31);
  assert.equal(o.salt, BigInt("0x" + Buffer.from(okm).toString("hex")));
  assert.equal(commitSalt(keys.memoKey, chain.account, chain.memo), o.salt);
  assert.equal(o.posSecret, await positionSecret(keys.masterSecret, chain.account));
  // With the memo's ciphertext damaged and its nonce intact, the opening is still rebuilt.
  const damaged = chain.memo.slice();
  damaged[40] ^= 1;
  for (const s of keySets) assert.equal(openMemo(s.memo.memoKey, chain.account, damaged, s.memo.keyVersion), null);
  const got = await recoverOpening(keys, chain.account, damaged.subarray(0, 24), chain.commitment, candidates());
  assert.deepEqual(got, { side: plain.side, N: plain.N, posSecret: chain.opened.posSecret, salt: chain.opened.salt });
  return got;
}

const walletSets = async () => {
  const keys = await deriveKeys(signature);
  return [{ keys, memo: { memoKey: keys.memoKey, keyVersion: MEMO_KEY_V1 } }];
};

test("full recovery: a wallet-signature key", { skip: noKeys }, async () => {
  const chain = await open(await deriveKeys(signature));
  await settles(chain, await recovers(await walletSets(), chain, 0));
});

test("full recovery: a passkey key", { skip: noKeys }, async () => {
  const { r, k, auth } = await setUp();
  const chain = await open(r.keys, MEMO_KEY_V2);
  const u = await unlockWithPasskey(ctx, k, { rpId: RP, credentials: auth });
  await settles(chain, await recovers(u.keySets, chain, 0));
});

test("full recovery: a migrated wallet, for a position opened before the move and one opened after", { skip: noKeys }, async () => {
  const before = await open(await deriveKeys(signature));
  const { r, k, auth } = await setUp({ legacySeed: legacySeed(signature) });
  const afterMove = await open(r.keys, MEMO_KEY_V2);
  const u = await unlockWithPasskey(ctx, k, { rpId: RP, credentials: auth });
  await settles(before, await recovers(u.keySets, before, 1));
  await settles(afterMove, await recovers(u.keySets, afterMove, 0));
});

test("full recovery: the recovery code alone", { skip: noKeys }, async () => {
  const before = await open(await deriveKeys(signature));
  const { r, k, code } = await setUp({ legacySeed: legacySeed(signature) });
  const afterMove = await open(r.keys, MEMO_KEY_V2);
  const u = unlockWithRecoveryCode(ctx, k, code);
  await settles(afterMove, await recovers(u.keySets, afterMove, 0));
  await settles(before, await recovers(u.keySets, before, 1));
});

test("newOpening seals with the version of the keys, and the memo opens only as that version", async () => {
  const { r } = await setUp();
  for (const opts of [{}, { keyVersion: MEMO_KEY_V2 }]) {
    const account = Keypair.generate().publicKey;
    const o = await newOpening(r.keys, account, plain, opts);
    assert.deepEqual(openMemo(r.keys.memoKey, account, o.memo, MEMO_KEY_V2), plain);
    assert.equal(openMemo(r.keys.memoKey, account, o.memo, MEMO_KEY_V1), null);
  }
  const wallet = await deriveKeys(signature);
  await assert.rejects(newOpening(wallet, Keypair.generate().publicKey, plain, { keyVersion: MEMO_KEY_V2 }), /key version/);
  await assert.rejects(newOpening(r.keys, Keypair.generate().publicKey, plain, { keyVersion: MEMO_KEY_V1 }), /key version/);
});

test("mixed keys are refused for keyring keys too: one set's memo key with another's master secret", async () => {
  const { r, k, code } = await setUp({ legacySeed: legacySeed(signature) });
  const u = unlockWithRecoveryCode(ctx, k, code);
  const wallet = await deriveKeys(signature);
  const account = Keypair.generate().publicKey;
  const mixes = [
    [r.keys, wallet], [wallet, r.keys],
    [u.keySets[0].keys, u.keySets[1].keys], [u.keySets[1].keys, u.keySets[0].keys],
    [deriveKeysV2(new Uint8Array(32).fill(1)), deriveKeysV2(new Uint8Array(32).fill(2))],
  ];
  for (const [a, b] of mixes) {
    await assert.rejects(newOpening({ masterSecret: a.masterSecret, memoKey: b.memoKey }, account, plain), /two different sign-ins/);
  }
});
