import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  deriveKeys, deriveKeysFromSeed, legacySeed, deriveKeysV2, passkeyPrfInput, passkeyEnvelopeId, deriveKek, sealEnvelope, parseEnvelope,
  openEnvelope, sealSecrets, openSecrets, unlock, keysFromPayload, migrationPayload, rotatePayload, waysIn, hasEnoughWaysIn,
  encodeRecoveryCode, newRecoveryCode, parseRecoveryCode, newRoot, newKeyringKey, newKeyringSalt, ENVELOPE_LEN, SECRET_BOX_LEN, PAYLOAD_LEN,
  FIELD_P,
} from "../dist/zk/index.js";

// Known-answer vectors, computed independently of this code (Python: hashlib, cryptography's HKDF and ChaCha20-Poly1305, and an
// HChaCha20 checked against the XChaCha20 draft's test vector). If one of these changes, every keyring already on chain stops opening.
// Master secrets are reduced mod the BLS12-381 scalar field (the BLS switch changed them from the BN254 values; recomputed in Python).
const V = {
  "v1": {
    "signature": "01080f161d242b323940474e555c636a71787f868d949ba2a9b0b7bec5ccd3dae1e8eff6fd040b121920272e353c434a51585f666d747b828990979ea5acb3ba",
    "seed": "66bd4633ed6f71c4ecfa4763bf7ba1c8ec7612de9aa6c0578a7b675207c71e0b",
    "master": "1970420989848142056287947038545138462624352281144228409984160563456198532116",
    "memo": "13a736c9e94ed2de108b24dd0f92c695fc44ef3c1e3e664b54734b4668d2988c",
    "view": "7729323a2abd99848174678a5b2e32dae372bb73532fd5c083ec56652fafcbe1"
  },
  "v2": {
    "root": "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20",
    "master": "39540402746196013758804034958037403994529564218698518845581007191143003899345",
    "memo": "9af7be574fd5daae48c2c4710661827712563881102a01ad9a442e44a1ca5a7d",
    "view": "1618b73333c21fe9aca47ab3f6397f34f0ea6bdea523106ad9e2a70ad8c26db3"
  },
  "keyringSalt": "404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f",
  "prfInput": "6557623a82dd858a24f876d456ab531d2f73818d48ec1cca0105be1e5f23b3c2",
  "prfOutput": "a0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebf",
  "recoverySecret": "101112131415161718191a1b1c1d1e1f",
  "walletSignature": "05080b0e1114171a1d202326292c2f3235383b3e4144474a4d505356595c5f6265686b6e7174777a7d808386898c8f9295989b9ea1a4a7aaadb0b3b6b9bcbfc2",
  "keks": {
    "passkey": "4560a3dff9f1cc655a3c781b7e58386629fdba8dee46329080f39d93696e126e",
    "recovery": "7a6d8e68337a2b6f27344471b0d436bf2e358b15c4295102b95ece2c9e6d5fce",
    "wallet": "6f9b4b2629ba66159f809d5f9325d1ed0c59772f2ac43de0446b9d6e0efc9c27"
  },
  "program": "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
  "owner": "202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f",
  "rawId": "63726564656e7469616c2d31",
  "passkeyId": "25c4cf0ea3186c73f8cfb9ef48ebea06efc504eaf8519fcc07bb7264ebb7c491",
  "keyringKey": "c0c1c2c3c4c5c6c7c8c9cacbcccdcecfd0d1d2d3d4d5d6d7d8d9dadbdcdddedf",
  "passkeyEnvelope": {
    "nonce": "808182838485868788898a8b8c8d8e8f9091929394959697",
    "bytes": "0125c4cf0ea3186c73f8cfb9ef48ebea06efc504eaf8519fcc07bb7264ebb7c491808182838485868788898a8b8c8d8e8f909192939495969790f16163a8ae3fc61d74ecafde9628dc5ec1a8a0be19abf403ab14739962ea8846cdbd1507f4646dcce1a9bcde95ff88"
  },
  "recoveryEnvelope": {
    "nonce": "909192939495969798999a9b9c9d9e9fa0a1a2a3a4a5a6a7",
    "bytes": "020000000000000000000000000000000000000000000000000000000000000000909192939495969798999a9b9c9d9e9fa0a1a2a3a4a5a6a742c82428b39f8d7e535323232ec4aa984edc3a7956bbd89a695653e97626ea31d9fa7e4c429545e49e31c3dac8836d08"
  },
  "secretBox": {
    "nonce": "b0b1b2b3b4b5b6b7b8b9babbbcbdbebfc0c1c2c3c4c5c6c7",
    "bytes": "b0b1b2b3b4b5b6b7b8b9babbbcbdbebfc0c1c2c3c4c5c6c7c04f33f13b16f0245ce2ab5a78ce869f40321ab3e9ddcf23fb2c0d47e3e03716bc56a650caec8789a7da82a4a1e6ff79f3b0c0d657cc545fd41469280168857c1096671dc628d5cd94f234a6bbc5d49f9c81"
  },
  "recoveryCode": "208H-44RM-2MB1-E60S-38DH-R78Y-3XQD"
};

const hex = (s) => Uint8Array.from(Buffer.from(s, "hex"));
const toHex = (b) => Buffer.from(b).toString("hex");
const ctx = { program: new PublicKey(hex(V.program)), cluster: "devnet", owner: new PublicKey(hex(V.owner)) };
const salt = hex(V.keyringSalt);
const R = hex(V.v2.root);
const seed = hex(V.v1.seed);
const K = hex(V.keyringKey);
const kek = (kind) => hex(V.keks[kind]);
const fresh = () => ({ program: ctx.program, cluster: "devnet", owner: Keypair.generate().publicKey });

test("v1 keys stay byte-identical (vector), and deriveKeys is deriveKeysFromSeed(legacySeed)", async () => {
  const sig = hex(V.v1.signature);
  assert.equal(toHex(legacySeed(sig)), V.v1.seed);
  for (const k of [await deriveKeys(sig), deriveKeysFromSeed(seed)]) {
    assert.equal(k.masterSecret, BigInt(V.v1.master));
    assert.equal(toHex(k.memoKey), V.v1.memo);
    assert.equal(toHex(k.viewSecret), V.v1.view);
  }
  assert.throws(() => deriveKeysFromSeed(new Uint8Array(31)));
});

test("v2 keys from a root (vector); master is in the field and differs from v1", () => {
  const k = deriveKeysV2(R);
  assert.equal(k.masterSecret, BigInt(V.v2.master));
  assert.equal(toHex(k.memoKey), V.v2.memo);
  assert.equal(toHex(k.viewSecret), V.v2.view);
  assert.ok(k.masterSecret < FIELD_P);
  assert.notEqual(k.masterSecret, deriveKeysFromSeed(R).masterSecret);
  assert.notDeepEqual(k.memoKey, deriveKeysFromSeed(R).memoKey);
  assert.throws(() => deriveKeysV2(new Uint8Array(32)), /all zero/);
  assert.throws(() => deriveKeysV2(new Uint8Array(16)));
});

test("PRF input, passkey id and KEKs (vectors); each way in gives its own KEK", () => {
  assert.equal(toHex(passkeyPrfInput(salt)), V.prfInput);
  assert.equal(toHex(passkeyEnvelopeId(hex(V.rawId))), V.passkeyId);
  assert.equal(toHex(deriveKek("passkey", hex(V.prfOutput), salt)), V.keks.passkey);
  assert.equal(toHex(deriveKek("recovery", hex(V.recoverySecret), salt)), V.keks.recovery);
  assert.equal(toHex(deriveKek("wallet", hex(V.walletSignature), salt)), V.keks.wallet);
  // A new keyring salt (rotation) changes every KEK.
  assert.notDeepEqual(deriveKek("passkey", hex(V.prfOutput), salt), deriveKek("passkey", hex(V.prfOutput), newKeyringSalt()));
  assert.throws(() => deriveKek("passkey", new Uint8Array(16), salt));
  assert.throws(() => deriveKek("recovery", new Uint8Array(32), salt));
  assert.throws(() => deriveKek("wallet", new Uint8Array(64), salt), /all zero/);
  assert.throws(() => deriveKek("passkey", hex(V.prfOutput), new Uint8Array(31)));
  assert.throws(() => deriveKek("toString", hex(V.prfOutput), salt), /unknown/);
  assert.throws(() => passkeyEnvelopeId(new Uint8Array(0)));
});

test("envelopes and the secret box seal to the exact vector bytes and open back", () => {
  const pk = sealEnvelope(ctx, "passkey", kek("passkey"), K, { id: hex(V.passkeyId), nonce: hex(V.passkeyEnvelope.nonce) });
  assert.equal(toHex(pk), V.passkeyEnvelope.bytes);
  const rc = sealEnvelope(ctx, "recovery", kek("recovery"), K, { nonce: hex(V.recoveryEnvelope.nonce) });
  assert.equal(toHex(rc), V.recoveryEnvelope.bytes);
  const box = sealSecrets(ctx, K, migrationPayload(R, seed), { nonce: hex(V.secretBox.nonce) });
  assert.equal(toHex(box), V.secretBox.bytes);
  assert.deepEqual([pk.length, ENVELOPE_LEN, box.length, SECRET_BOX_LEN, PAYLOAD_LEN], [105, 105, 106, 106, 66]);
  assert.deepEqual(openEnvelope(ctx, pk, kek("passkey")), K);
  assert.deepEqual(openEnvelope(ctx, rc, kek("recovery")), K);
  assert.deepEqual(openSecrets(ctx, box, K), { root: R, prev: { kind: "v1-seed", secret: seed } });
  assert.notDeepEqual(sealEnvelope(ctx, "passkey", kek("passkey"), K, { id: hex(V.passkeyId) }), pk); // random nonce
  assert.notDeepEqual(sealSecrets(ctx, K, migrationPayload(R, seed)), box);
});

test("an envelope does not open for another wallet, program, cluster, kind, id or KEK", () => {
  const env = hex(V.passkeyEnvelope.bytes);
  const other = Keypair.generate().publicKey;
  assert.equal(openEnvelope({ ...ctx, owner: other }, env, kek("passkey")), null);
  assert.equal(openEnvelope({ ...ctx, program: other }, env, kek("passkey")), null);
  assert.equal(openEnvelope({ ...ctx, cluster: "mainnet" }, env, kek("passkey")), null);
  assert.equal(openEnvelope(ctx, env, kek("recovery")), null);
  const relabelled = Uint8Array.from(env); relabelled[0] = 3; // a wallet envelope needs a zero id, so this does not even parse
  assert.equal(openEnvelope(ctx, relabelled, kek("passkey")), null);
  const otherId = Uint8Array.from(env); otherId[5] ^= 1;
  assert.equal(openEnvelope(ctx, otherId, kek("passkey")), null);
  const rc = hex(V.recoveryEnvelope.bytes);
  const asWallet = Uint8Array.from(rc); asWallet[0] = 3; // same zero id, different kind in the AAD
  assert.ok(parseEnvelope(asWallet));
  assert.equal(openEnvelope(ctx, asWallet, kek("recovery")), null);
});

test("the secret box does not open for another wallet, program, cluster or K", () => {
  const box = hex(V.secretBox.bytes);
  const other = Keypair.generate().publicKey;
  assert.equal(openSecrets({ ...ctx, owner: other }, box, K), null);
  assert.equal(openSecrets({ ...ctx, program: other }, box, K), null);
  assert.equal(openSecrets({ ...ctx, cluster: "mainnet" }, box, K), null);
  assert.equal(openSecrets(ctx, box, newKeyringKey()), null);
  assert.equal(openSecrets(ctx, box, kek("passkey")), null);
  for (const i of [0, 23, 24, 60, 89, 90, 105]) {
    const t = Uint8Array.from(box); t[i] ^= 1;
    assert.equal(openSecrets(ctx, t, K), null, `byte ${i}`);
  }
  assert.equal(openSecrets(ctx, box.slice(0, 105), K), null);
  assert.equal(openSecrets(ctx, box, K.slice(0, 31)), null);
});

test("tampered, truncated, empty-slot or malformed envelopes return null", () => {
  const env = hex(V.passkeyEnvelope.bytes);
  for (const i of [33, 56, 57, 80, 88, 104]) {
    const t = Uint8Array.from(env); t[i] ^= 1;
    assert.equal(openEnvelope(ctx, t, kek("passkey")), null, `byte ${i}`);
  }
  assert.equal(openEnvelope(ctx, env.slice(0, 104), kek("passkey")), null);
  assert.equal(openEnvelope(ctx, new Uint8Array(105), kek("passkey")), null);
  assert.equal(parseEnvelope(new Uint8Array(105)), null);
  const badKind = Uint8Array.from(env); badKind[0] = 9;
  assert.equal(parseEnvelope(badKind), null);
  assert.equal(openEnvelope(ctx, env, new Uint8Array(16)), null);
  assert.equal(openEnvelope(ctx, "not bytes", kek("passkey")), null);
});

test("inputs are checked strictly on seal", () => {
  const c = fresh(), k = deriveKek("recovery", newRecoveryCode().secret, salt), key = newKeyringKey();
  assert.throws(() => sealSecrets(c, key, { root: new Uint8Array(32), prev: null }), /all zero/);
  assert.throws(() => sealSecrets(c, key, { root: R, prev: { kind: "v1-seed", secret: new Uint8Array(32) } }), /all zero/);
  assert.throws(() => sealSecrets(c, key, { root: R, prev: { kind: "v3", secret: seed } }), /unknown/);
  assert.throws(() => sealSecrets(c, new Uint8Array(32), { root: R, prev: null }), /all zero/);
  assert.throws(() => sealSecrets(c, key, { root: R, prev: null }, { nonce: new Uint8Array(12) }));
  assert.throws(() => sealEnvelope(c, "recovery", k, key, { id: hex(V.passkeyId) }), /zero id/);
  assert.throws(() => sealEnvelope(c, "passkey", k, key), /credential id/);
  assert.throws(() => sealEnvelope(c, "recovery", k, new Uint8Array(32)), /all zero/);
  assert.throws(() => sealEnvelope(c, "recovery", k, key.slice(0, 16)));
  assert.throws(() => sealEnvelope(c, "toString", k, key), /unknown/);
  assert.throws(() => sealEnvelope({ ...c, cluster: "testnet" }, "recovery", k, key), /cluster/);
});

test("unlock picks the passkey by credential id, and the code or wallet envelope by kind", () => {
  const c = fresh();
  const s = newKeyringSalt(), key = newKeyringKey();
  const payload = migrationPayload(newRoot(), seed);
  const prfA = Uint8Array.from({ length: 32 }, (_, i) => i + 1), prfB = Uint8Array.from({ length: 32 }, (_, i) => 200 - i);
  const code = newRecoveryCode();
  const keyring = {
    envelopes: [
      sealEnvelope(c, "passkey", deriveKek("passkey", prfA, s), key, { id: passkeyEnvelopeId(Uint8Array.of(1, 2, 3)) }),
      sealEnvelope(c, "passkey", deriveKek("passkey", prfB, s), key, { id: passkeyEnvelopeId(Uint8Array.of(4, 5)) }),
      sealEnvelope(c, "recovery", deriveKek("recovery", code.secret, s), key),
    ],
    secrets: sealSecrets(c, key, payload),
  };
  const b = unlock(c, keyring, "passkey", deriveKek("passkey", prfB, s), Uint8Array.of(4, 5));
  assert.equal(b.index, 1);
  assert.deepEqual(b.payload, payload);
  assert.deepEqual(b.keyringKey, key);
  assert.equal(unlock(c, keyring, "passkey", deriveKek("passkey", prfA, s), Uint8Array.of(1, 2, 3)).index, 0);
  assert.equal(unlock(c, keyring, "passkey", deriveKek("passkey", prfA, s), Uint8Array.of(4, 5)), null); // right id, wrong passkey output
  assert.equal(unlock(c, keyring, "passkey", deriveKek("passkey", prfA, s), Uint8Array.of(9)), null);
  const parsed = parseRecoveryCode(code.code.toLowerCase());
  assert.ok(parsed.ok);
  const got = unlock(c, keyring, "recovery", deriveKek("recovery", parsed.secret, s));
  assert.equal(got.index, 2);
  assert.deepEqual(got.payload, payload);
  assert.equal(unlock(c, keyring, "wallet", deriveKek("recovery", parsed.secret, s)), null);
  assert.throws(() => unlock(c, keyring, "passkey", deriveKek("passkey", prfA, s)), /credential id/);
  assert.equal(unlock({ ...c, owner: Keypair.generate().publicKey }, keyring, "recovery", deriveKek("recovery", parsed.secret, s)), null);
  // A box sealed under another K: the envelope opens but the keyring does not unlock.
  assert.equal(unlock(c, { ...keyring, secrets: sealSecrets(c, newKeyringKey(), payload) }, "recovery", deriveKek("recovery", parsed.secret, s)), null);
});

test("rotating R or dropping the v1 seed rewrites only the secret box: every envelope still unlocks", () => {
  const c = fresh(), s = newKeyringSalt(), key = newKeyringKey();
  const prf = Uint8Array.from({ length: 32 }, (_, i) => i + 7), code = newRecoveryCode();
  const envelopes = [
    sealEnvelope(c, "passkey", deriveKek("passkey", prf, s), key, { id: passkeyEnvelopeId(Uint8Array.of(7)) }),
    sealEnvelope(c, "recovery", deriveKek("recovery", code.secret, s), key),
  ];
  const root = newRoot();
  // Unlock with the recovery code alone, drop the v1 seed (no old positions left), then rotate.
  const { payload, keyringKey } = unlock(c, { envelopes, secrets: sealSecrets(c, key, migrationPayload(root, seed)) }, "recovery", deriveKek("recovery", code.secret, s));
  const dropped = sealSecrets(c, keyringKey, { root: payload.root, prev: null });
  const rotated = sealSecrets(c, keyringKey, rotatePayload(openSecrets(c, dropped, keyringKey), newRoot()));
  for (const secrets of [dropped, rotated]) {
    assert.ok(unlock(c, { envelopes, secrets }, "passkey", deriveKek("passkey", prf, s), Uint8Array.of(7)));
    assert.ok(unlock(c, { envelopes, secrets }, "recovery", deriveKek("recovery", code.secret, s)));
  }
  const after = unlock(c, { envelopes, secrets: rotated }, "passkey", deriveKek("passkey", prf, s), Uint8Array.of(7)).payload;
  assert.deepEqual(after.prev, { kind: "v2-root", secret: root });
  assert.notDeepEqual(after.root, root);
});

test("a migrated payload opens both today's (v1) keys and the new (v2) keys", async () => {
  const sig = hex(V.v1.signature);
  const { current, previous } = keysFromPayload(migrationPayload(R, legacySeed(sig)));
  assert.deepEqual(current, deriveKeysV2(R));
  assert.deepEqual(previous, await deriveKeys(sig));
  assert.equal(keysFromPayload({ root: R, prev: null }).previous, null);
});

test("rotation keeps the old root as previous and refuses while a previous key is still carried", () => {
  const p = { root: R, prev: null };
  const next = newRoot();
  const r = rotatePayload(p, next);
  assert.deepEqual(r, { root: next, prev: { kind: "v2-root", secret: R } });
  assert.deepEqual(keysFromPayload(r).previous, deriveKeysV2(R));
  assert.throws(() => rotatePayload(r, newRoot()), /previous key/);
  assert.throws(() => rotatePayload(migrationPayload(R, seed), newRoot()), /previous key/);
  assert.throws(() => rotatePayload(p, Uint8Array.from(R)), /current root/);
});

test("ways in: a recovery code plus a passkey or wallet envelope is the minimum", () => {
  const pk = hex(V.passkeyEnvelope.bytes), rc = hex(V.recoveryEnvelope.bytes);
  const wallet = Uint8Array.from(rc); wallet[0] = 3;
  assert.deepEqual(waysIn([pk, rc, wallet, new Uint8Array(105)]), { passkey: 1, recovery: 1, wallet: 1 });
  assert.equal(hasEnoughWaysIn([pk, rc]), true);
  assert.equal(hasEnoughWaysIn([wallet, rc]), true);
  assert.equal(hasEnoughWaysIn([pk]), false);
  assert.equal(hasEnoughWaysIn([rc, rc]), false);
  assert.equal(hasEnoughWaysIn([pk, pk]), false);
  assert.equal(hasEnoughWaysIn([]), false);
});

test("recovery code: vector, round trip, forgiving input and typo detection", () => {
  assert.equal(encodeRecoveryCode(hex(V.recoverySecret)), V.recoveryCode);
  assert.match(V.recoveryCode, /^([0-9A-HJKMNP-TV-Z]{4}-){6}[0-9A-HJKMNP-TV-Z]{4}$/);
  const p = parseRecoveryCode(V.recoveryCode);
  assert.ok(p.ok);
  assert.equal(toHex(p.secret), V.recoverySecret);
  const loose = " " + V.recoveryCode.toLowerCase().replace(/-/g, " ").replace(/0/g, "o").replace(/1/g, "l") + "\n";
  assert.equal(toHex(parseRecoveryCode(loose).secret), V.recoverySecret);
  for (let i = 0; i < 200; i++) {
    const { code, secret } = newRecoveryCode();
    const back = parseRecoveryCode(code);
    assert.ok(back.ok);
    assert.deepEqual(back.secret, secret);
  }
  // Every one of the 868 single-character changes to the vector code is caught (checked in the Python that made the vector;
  // in general the 12-bit checksum misses about 1 in 4096).
  const plain = V.recoveryCode.replace(/-/g, "");
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let caught = 0, tried = 0;
  for (let i = 0; i < plain.length; i++) for (const ch of alphabet) {
    if (ch === plain[i]) continue;
    tried++;
    if (!parseRecoveryCode(plain.slice(0, i) + ch + plain.slice(i + 1)).ok) caught++;
  }
  assert.equal(tried, 868);
  assert.equal(caught, tried);
  const swapped = plain[1] + plain[0] + plain.slice(2);
  assert.notEqual(swapped, plain);
  assert.deepEqual(parseRecoveryCode(swapped), { ok: false, reason: "checksum" });
  assert.deepEqual(parseRecoveryCode(plain.slice(1)), { ok: false, reason: "length" });
  assert.deepEqual(parseRecoveryCode(plain + "0"), { ok: false, reason: "length" });
  assert.deepEqual(parseRecoveryCode(plain.slice(1) + "U"), { ok: false, reason: "character" });
  assert.throws(() => encodeRecoveryCode(new Uint8Array(15)));
});
