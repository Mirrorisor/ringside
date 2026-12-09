import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  P, RescueCtr, generateKeyPair, getSharedSecret, sealV1, openV1, encodeEnvelope, decodeEnvelope, toArciumArgs,
  nextNonce, nonceToU128, toField, fromField, sealV2, UnsupportedEnvelopeError, ENVELOPE_V2_HYBRID_RESERVED, randomNonce,
} from '../dist/index.js';

const mxe = generateKeyPair();

test('seal/open roundtrip with ephemeral key, envelope roundtrip', () => {
  const pt = [toField.u64(2n ** 64n - 1n), toField.bool(true), toField.i64(-5n), toField.u128(2n ** 128n - 1n), P - 1n, 0n];
  const s = sealV1({ mxePublicKey: mxe.publicKey, plaintext: pt, keepSecretKey: true });
  assert.equal(s.ciphertexts.length, pt.length);
  const env = encodeEnvelope(s);
  assert.equal(env[0], 1);
  const d = decodeEnvelope(env);
  const back = openV1({ mxePublicKey: mxe.publicKey, clientSecretKey: s.clientSecretKey, nonce: d.nonce, ciphertexts: d.ciphertexts });
  assert.deepEqual(back, pt);
  assert.equal(fromField.i64(back[2]), -5n);
  assert.equal(fromField.bool(back[1]), true);
  const args = toArciumArgs(s);
  assert.equal(args.nonce, nonceToU128(s.nonce));
  assert.equal(args.publicKey.length, 32);
});

test('MXE side (same shared secret) decrypts; outputs under nonce+1 decrypt for the client', () => {
  const s = sealV1({ mxePublicKey: mxe.publicKey, plaintext: [7n, 8n], keepSecretKey: true });
  const ssM = getSharedSecret(mxe.secretKey, s.clientPublicKey);
  assert.deepEqual(new RescueCtr(ssM).decrypt(s.ciphertexts, s.nonce), [7n, 8n]);
  const out = new RescueCtr(ssM).encrypt([15n], nextNonce(s.nonce));
  assert.deepEqual(openV1({ mxePublicKey: mxe.publicKey, clientSecretKey: s.clientSecretKey, nonce: nextNonce(s.nonce), ciphertexts: out }), [15n]);
});

test('default seal wipes the ephemeral key and uses fresh keys and nonces', () => {
  const a = sealV1({ mxePublicKey: mxe.publicKey, plaintext: [1n] });
  const b = sealV1({ mxePublicKey: mxe.publicKey, plaintext: [1n] });
  assert.equal(a.clientSecretKey, undefined);
  assert.notDeepEqual(a.clientPublicKey, b.clientPublicKey);
  assert.notDeepEqual(a.nonce, b.nonce);
});

test('nextNonce increments little-endian and rejects overflow', () => {
  const n = new Uint8Array(16); n[0] = 0xff;
  assert.equal(nonceToU128(nextNonce(n)), 256n);
  assert.throws(() => nextNonce(new Uint8Array(16).fill(0xff)), RangeError);
});

// ---- negative tests
const ss = new Uint8Array(32).fill(9);
test('rejects out-of-range plaintext', () => {
  const c = new RescueCtr(ss);
  for (const bad of [P, P + 1n, -1n, 2n ** 256n]) assert.throws(() => c.encrypt([bad], new Uint8Array(16)), RangeError);
  assert.throws(() => c.encrypt([1], new Uint8Array(16)), RangeError);
});
test('rejects bad nonce / secret / ciphertext lengths', () => {
  assert.throws(() => new RescueCtr(new Uint8Array(31)), RangeError);
  const c = new RescueCtr(ss);
  assert.throws(() => c.encrypt([1n], new Uint8Array(15)), RangeError);
  assert.throws(() => c.encrypt([1n], new Uint8Array(17)), RangeError);
  assert.throws(() => c.decrypt([new Uint8Array(31)], new Uint8Array(16)), RangeError);
});
test('wrong key or nonce gives different plaintext (no authentication: garbage, no error)', () => {
  const n = randomNonce();
  const ct = new RescueCtr(ss).encrypt([42n], n);
  assert.notDeepEqual(new RescueCtr(new Uint8Array(32).fill(8)).decrypt(ct, n), [42n]);
  assert.notDeepEqual(new RescueCtr(ss).decrypt(ct, nextNonce(n)), [42n]);
});
test('ciphertexts are malleable (documented property, not a bug)', () => {
  const n = new Uint8Array(16);
  const ct = new RescueCtr(ss).encrypt([10n], n)[0];
  const v = (BigInt('0x' + Buffer.from(ct).reverse().toString('hex')) + 5n) % P;
  const forged = Uint8Array.from(Buffer.from(v.toString(16).padStart(64, '0'), 'hex').reverse());
  assert.deepEqual(new RescueCtr(ss).decrypt([forged], n), [15n]);
});
test('strict decrypt rejects non-canonical ciphertext by default', () => {
  assert.throws(() => new RescueCtr(ss).decrypt([new Uint8Array(32).fill(0xff)], new Uint8Array(16)), RangeError);
});
test('disposed cipher refuses to work', () => {
  const c = new RescueCtr(ss); c.dispose();
  assert.throws(() => c.encrypt([1n], new Uint8Array(16)));
});
test('low-order public key rejected', () => {
  assert.throws(() => getSharedSecret(mxe.secretKey, new Uint8Array(32)));
});
test('envelope: v2 reserved, unknown versions and truncation rejected', () => {
  assert.throws(() => decodeEnvelope(Uint8Array.of(ENVELOPE_V2_HYBRID_RESERVED, 2)), UnsupportedEnvelopeError);
  assert.throws(() => decodeEnvelope(Uint8Array.of(9, 1)), UnsupportedEnvelopeError);
  const env = encodeEnvelope(sealV1({ mxePublicKey: mxe.publicKey, plaintext: [1n, 2n] }));
  assert.throws(() => decodeEnvelope(env.slice(0, env.length - 1)), UnsupportedEnvelopeError);
  assert.throws(() => sealV2({ mxePublicKey: mxe.publicKey, plaintext: [1n], kem: {} }), UnsupportedEnvelopeError);
});
test('encoding range checks', () => {
  assert.throws(() => toField.u64(2n ** 64n), RangeError);
  assert.throws(() => toField.i8(128), RangeError);
  assert.equal(toField.i8(-1), P - 1n);
  assert.throws(() => fromField.u8(256n), RangeError);
  assert.throws(() => fromField.bool(2n), RangeError);
  assert.equal(fromField.i128(P - 2n ** 127n), -(2n ** 127n));
});
