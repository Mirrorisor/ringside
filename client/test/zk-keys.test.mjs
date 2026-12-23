import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  signInMessage, signInMessageV1, signInMessageV2, RINGSIDE_DOMAIN, deriveKeys, positionSecret, commitment, splitKey, openMemo, openMemoAny, openShareAny, sealShare,
  viewPublicKey, deriveKeysV2, MEMO_KEY_V1, MEMO_KEY_V2, FIELD_P,
} from "../dist/zk/index.js";
import { sealMemo } from "../dist/zk/memo.js";
import { splitKey as refSplit } from "../../zk/spec/encode.mjs";
import { poseidon as poseidonRef } from "../../zk/spec/poseidon.mjs";
import { poseidon } from "../dist/zk/field.js";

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

test("positionSecret differs per account, is deterministic and is tagged", async () => {
  const { masterSecret } = await deriveKeys(sig(1));
  const x = acct(), y = acct();
  const p1 = await positionSecret(masterSecret, x), p2 = await positionSecret(masterSecret, x), p3 = await positionSecret(masterSecret, y);
  assert.equal(p1, p2);
  assert.notEqual(p1, p3);
  assert.equal(p1, poseidonRef("ringside/zk/possecret/v1", [masterSecret, ...refSplit(x.toBytes())]));
});

test("poseidon: registry names give the known answers; an unknown name or wrong arity is refused", async () => {
  assert.equal(await poseidon("ringside/zk/possecret/v1", [1n, 2n, 3n]), 0x1d25f87e12c75a136f4cc86d61e4cce1f9b3450520e85b9d90ce918712c8de07n);
  assert.equal(await commitment(1n, 0, 3n, 4n), 0x153e01ac3c8ebf08660b9bd9572e94ba1141aaffdd0240a714ba60265960a48bn);
  await assert.rejects(poseidon("ringside/zk/nothing/v1", [1n]), /unknown domain/);
  await assert.rejects(poseidon("toString", [1n]), /unknown domain/);
  await assert.rejects(poseidon("ringside/zk/commit/v1", [1n, 2n, 3n]), /takes 4 inputs/);
  await assert.rejects(poseidon("ringside/zk/possecret/v1", [1n, 2n, 3n, 4n]), /takes 3 inputs/);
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

// ---- OC-03: the v2 unlock text ----
import { isWallet, base58Decode } from "../dist/social/siws.js";
const PID = new PublicKey("11111111111111111111111111111111");
const WALLET = "Vote111111111111111111111111111111111111111";
const td = (u) => new TextDecoder().decode(u);

test("OC-03: v2 unlock text is byte-exact for a fixture", () => {
  const expected = [
    "app.ringsideperps.com wants you to sign in with your Solana account:",
    "Vote111111111111111111111111111111111111111",
    "",
    "Unlock your Ringside private positions. Only sign this on app.ringsideperps.com.",
    "",
    "URI: https://app.ringsideperps.com",
    "Version: 1",
    "Chain ID: devnet",
    "Resources:",
    "- ringside:private-positions:v2",
    "- ringside:program:11111111111111111111111111111111",
  ].join("\n");
  assert.equal(RINGSIDE_DOMAIN, "app.ringsideperps.com");
  assert.equal(td(signInMessageV2(PID, "devnet", RINGSIDE_DOMAIN, WALLET)), expected);
  // A PublicKey works as the wallet too, and gives the same bytes.
  assert.deepEqual(signInMessageV2(PID, "devnet", RINGSIDE_DOMAIN, new PublicKey(WALLET)), signInMessageV2(PID, "devnet", RINGSIDE_DOMAIN, WALLET));
  assert.match(td(signInMessageV2(PID, "mainnet", RINGSIDE_DOMAIN, WALLET)), /\nChain ID: mainnet\n/);
});

test("OC-03: the domain, wallet, cluster and program are all in the text; no nonce or time (it must be deterministic)", () => {
  const m = td(signInMessageV2(PID, "devnet", "localhost:5173", WALLET));
  assert.ok(m.startsWith("localhost:5173 wants you to sign in with your Solana account:\n" + WALLET + "\n"));
  assert.ok(m.includes("Only sign this on localhost:5173.") && m.includes("URI: https://localhost:5173"));
  assert.ok(!/nonce|issued at|expiration/i.test(m));
  assert.deepEqual(signInMessageV2(PID, "devnet", "a.test", WALLET), signInMessageV2(PID, "devnet", "a.test", WALLET));
  assert.notDeepEqual(signInMessageV2(PID, "devnet", "a.test", WALLET), signInMessageV2(PID, "devnet", "b.test", WALLET), "another domain is another text");
  assert.notDeepEqual(signInMessageV2(PID, "devnet", "a.test", WALLET), signInMessageV2(PID, "devnet", "a.test", new PublicKey(PID).toBase58()), "another wallet");
});

test("OC-03: the v2 text parses as Sign-In-With-Solana (header, address, statement, URI, Version, Chain ID, Resources)", () => {
  const m = td(signInMessageV2(PID, "devnet", RINGSIDE_DOMAIN, WALLET));
  const lines = m.split("\n");
  const head = /^([^\s/]+) wants you to sign in with your Solana account:$/.exec(lines[0]);
  assert.ok(head, "header line");
  assert.equal(head[1], RINGSIDE_DOMAIN);
  assert.ok(isWallet(lines[1]) && base58Decode(lines[1]).length === 32, "the address is a 32-byte base58 wallet (the repo's own check)");
  assert.equal(lines[2], "", "blank line, then the statement, then a blank line");
  assert.ok(lines[3].length > 0 && lines[4] === "");
  const fields = Object.fromEntries(lines.slice(5).filter((l) => /^[A-Za-z ]+:/.test(l)).map((l) => [l.slice(0, l.indexOf(":")), l.slice(l.indexOf(":") + 1).trim()]));
  assert.equal(fields.URI, "https://" + RINGSIDE_DOMAIN);
  assert.equal(new URL(fields.URI).host, head[1], "URI host is the domain");
  assert.equal(fields.Version, "1");
  assert.equal(fields["Chain ID"], "devnet");
  assert.deepEqual(lines.slice(lines.indexOf("Resources:") + 1), ["- ringside:private-positions:v2", "- ringside:program:11111111111111111111111111111111"]);
  assert.ok(!m.includes("\r") && !m.endsWith("\n"));
});

test("OC-03: keys from the v2 signature differ from v1's, and the v1 path is unchanged", async () => {
  assert.equal(signInMessage, signInMessageV1);
  assert.equal(td(signInMessageV1(PID, "devnet")), "Ringside private positions v1\nprogram: 11111111111111111111111111111111\ncluster: devnet\nThis signature unlocks your private positions. Only sign it on a Ringside page.");
  assert.notEqual(td(signInMessageV1(PID, "devnet")), td(signInMessageV2(PID, "devnet", RINGSIDE_DOMAIN, WALLET)));
  // A real wallet signs each text (ed25519 is deterministic); the keys come from those signatures, so they differ.
  const { generateKeyPairSync, sign } = await import("node:crypto");
  const { privateKey } = generateKeyPairSync("ed25519");
  const s1 = new Uint8Array(sign(null, signInMessageV1(PID, "devnet"), privateKey));
  const m2 = signInMessageV2(PID, "devnet", RINGSIDE_DOMAIN, WALLET);
  const s2 = new Uint8Array(sign(null, m2, privateKey)), s2again = new Uint8Array(sign(null, m2, privateKey));
  assert.deepEqual(s2, s2again, "deterministic");
  const k1 = await deriveKeys(s1), k2 = await deriveKeys(s2), k2b = await deriveKeys(s2again);
  assert.notEqual(k1.masterSecret, k2.masterSecret);
  assert.notDeepEqual(k1.memoKey, k2.memoKey);
  assert.notDeepEqual(k1.viewSecret, k2.viewSecret);
  assert.equal(k2.masterSecret, k2b.masterSecret);
  assert.deepEqual(k2.memoKey, k2b.memoKey);
});
