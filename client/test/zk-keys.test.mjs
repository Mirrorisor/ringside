import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  signInMessage, deriveKeys, positionSecrets, commitment, splitKey, sealMemo, openMemo, openMemoAny, sealShare, openShareAny,
  viewPublicKey, deriveKeysV2, MEMO_KEY_V1, MEMO_KEY_V2, FIELD_P,
} from "../dist/zk/index.js";
import { splitKey as refSplit } from "../../zk/spec/encode.mjs";

const sig = (n) => Uint8Array.from({ length: 64 }, (_, i) => (i * 7 + n) & 255);
const acct = () => Keypair.generate().publicKey;

test("signInMessage is the exact UTF-8 text", () => {
  const pid = new PublicKey("11111111111111111111111111111111");
  const m = new TextDecoder().decode(signInMessage(pid, "devnet"));
  assert.equal(m, "Ringside private positions v1\nprogram: 11111111111111111111111111111111\ncluster: devnet\nThis signature unlocks your private positions. Only sign it on a Ringside page.");
});

test("deriveKeys is deterministic and domain-separated (master ≠ memo key)", async () => {
  const a = await deriveKeys(sig(1)), b = await deriveKeys(sig(1)), c = await deriveKeys(sig(2));
  assert.equal(a.masterSecret, b.masterSecret);
  assert.deepEqual(a.memoKey, b.memoKey);
  assert.notEqual(a.masterSecret, c.masterSecret);
  assert.equal(a.memoKey.length, 32);
  assert.ok(a.masterSecret < FIELD_P);
  const asBig = a.memoKey.reduce((x, y) => (x << 8n) | BigInt(y), 0n);
  assert.notEqual(asBig % FIELD_P, a.masterSecret);
});

test("positionSecrets differ per account and are deterministic", async () => {
  const { masterSecret } = await deriveKeys(sig(1));
  const x = acct(), y = acct();
  const p1 = await positionSecrets(masterSecret, x), p2 = await positionSecrets(masterSecret, x), p3 = await positionSecrets(masterSecret, y);
  assert.deepEqual(p1, p2);
  assert.notEqual(p1.posSecret, p3.posSecret);
  assert.notEqual(p1.salt, p3.salt);
  assert.notEqual(p1.posSecret, p1.salt);
});

test("splitKey equals zk/spec/encode.mjs", () => {
  const k = Keypair.generate().publicKey;
  assert.deepEqual(splitKey(k), refSplit(k.toBytes()));
});

test("commitment matches zk/spec/math.mjs for the fixture opening", async () => {
  const f = JSON.parse(readFileSync(new URL("../../tests/fixtures/zk/open_long_ok.json", import.meta.url), "utf8"));
  const i = f.meta.inputs;
  const c = await commitment(BigInt(i.ownerSecret), BigInt(i.side), BigInt(i.N), BigInt(i.salt));
  assert.equal(c, BigInt(i.commitment));
});

test("memo is exactly 64 bytes", async () => {
  const { memoKey } = await deriveKeys(sig(1));
  assert.equal(sealMemo(memoKey, acct(), { side: 0, N: 5n, tierIndex: 1, widthBps: 1500 }).length, 64);
});

test("memo round-trips; wrong key or wrong account returns null; tampered byte returns null", async () => {
  const { memoKey } = await deriveKeys(sig(1));
  const other = (await deriveKeys(sig(2))).memoKey;
  const a = acct();
  const plain = { side: 1, N: 2997000000n, tierIndex: 3, widthBps: 1500 };
  const m = sealMemo(memoKey, a, plain);
  assert.deepEqual(openMemo(memoKey, a, m), plain);
  assert.equal(openMemo(other, a, m), null);
  assert.equal(openMemo(memoKey, acct(), m), null);
  for (const idx of [0, 24, 47, 63]) {
    const t = Uint8Array.from(m); t[idx] ^= 1;
    assert.equal(openMemo(memoKey, a, t), null);
  }
  assert.equal(openMemo(memoKey, a, m.slice(0, 63)), null);
  assert.notDeepEqual(sealMemo(memoKey, a, plain), m); // random nonce
});

test("memo key version: a v1 memo opens only as v1, a v2 memo only as v2, and a v1-only reader rejects v2 memos", async () => {
  const v1 = (await deriveKeys(sig(1))).memoKey;
  const v2 = deriveKeysV2(Uint8Array.from({ length: 32 }, (_, i) => i + 1)).memoKey;
  const a = acct();
  const plain = { side: 0, N: 1234567n, tierIndex: 2, widthBps: 800 };
  const old = sealMemo(v1, a, plain);
  assert.deepEqual(openMemo(v1, a, old), plain);
  assert.deepEqual(openMemo(v1, a, old, MEMO_KEY_V1), plain);
  assert.equal(openMemo(v1, a, old, MEMO_KEY_V2), null);
  const neu = sealMemo(v2, a, plain, MEMO_KEY_V2);
  assert.equal(neu.length, 64);
  assert.deepEqual(openMemo(v2, a, neu, MEMO_KEY_V2), plain);
  assert.equal(openMemo(v2, a, neu), null); // today's reader: byte 12 is not zero
  assert.equal(openMemo(v1, a, neu, MEMO_KEY_V2), null);
  // A v1 key that writes version 1 is refused on open as v1, so a memo cannot claim the wrong key version and still open.
  assert.equal(openMemo(v1, a, sealMemo(v1, a, plain, MEMO_KEY_V2)), null);
  assert.throws(() => sealMemo(v2, a, plain, 2), /version/);
});

test("openMemoAny tries the v2 key first, then the v1 key, and says which opened", async () => {
  const v1 = (await deriveKeys(sig(1))).memoKey;
  const v2 = deriveKeysV2(Uint8Array.from({ length: 32 }, (_, i) => i + 1)).memoKey;
  const keys = [{ memoKey: v2, keyVersion: MEMO_KEY_V2 }, { memoKey: v1, keyVersion: MEMO_KEY_V1 }];
  const a = acct(), b = acct();
  const plain = { side: 1, N: 99n, tierIndex: 0, widthBps: 1500 };
  assert.deepEqual(openMemoAny(keys, a, sealMemo(v2, a, plain, MEMO_KEY_V2)), { plain, keyVersion: MEMO_KEY_V2 });
  assert.deepEqual(openMemoAny(keys, b, sealMemo(v1, b, plain)), { plain, keyVersion: MEMO_KEY_V1 });
  assert.equal(openMemoAny(keys, a, sealMemo(v1, b, plain)), null); // wrong account
  assert.equal(openMemoAny([{ memoKey: v2, keyVersion: MEMO_KEY_V2 }], b, sealMemo(v1, b, plain)), null);
  assert.equal(openMemoAny([], a, sealMemo(v2, a, plain, MEMO_KEY_V2)), null);
});

test("openShareAny opens a share sealed to either the v2 or the v1 view key", async () => {
  const v1 = (await deriveKeys(sig(3))).viewSecret;
  const v2 = deriveKeysV2(Uint8Array.from({ length: 32 }, (_, i) => 255 - i)).viewSecret;
  const a = acct(), viewer = acct();
  const plain = { side: 0, N: 5n, tierIndex: 1, widthBps: 1000 };
  const toOld = sealShare(a, viewer, viewPublicKey(v1), plain), toNew = sealShare(a, viewer, viewPublicKey(v2), plain);
  assert.deepEqual(openShareAny(a, viewer, [v2, v1], toOld), plain);
  assert.deepEqual(openShareAny(a, viewer, [v2, v1], toNew), plain);
  assert.equal(openShareAny(a, viewer, [v2], toOld), null);
  assert.equal(openShareAny(a, acct(), [v2, v1], toNew), null);
});
