// Byte-identical checks against black-box vectors produced by @arcium-hq/client@0.16.0
// (see test/vectors/README.md). The GPL library is NOT a dependency of this package.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { P, RescueCtr, RescueCipher, getPublicKey, getSharedSecret, rescuePrimeHash, sealV1, toArciumArgs } from '../dist/index.js';

const V = JSON.parse(readFileSync(new URL('./vectors/arcium-client-0.16.0.json', import.meta.url), 'utf8'));
const hex = (u) => Buffer.from(u).toString('hex');
const unhex = (h) => new Uint8Array(Buffer.from(h, 'hex'));
let count = 0;

for (const v of V.encrypt) {
  test(`encrypt ${v.name}`, () => {
    const sk = unhex(v.clientSecretKey);
    assert.equal(hex(getPublicKey(sk)), v.clientPublicKey);
    const ss = getSharedSecret(sk, unhex(v.mxePublicKey));
    assert.equal(hex(ss), v.sharedSecret);
    const pt = v.plaintext.map(BigInt);
    const ct = new RescueCtr(ss).encrypt(pt, unhex(v.nonce));
    assert.deepEqual(ct.map(hex), v.ciphertext);
    // compat class and high-level seal give the same bytes
    assert.deepEqual(new RescueCipher(ss).encrypt(pt, unhex(v.nonce)).map((c) => hex(Uint8Array.from(c))), v.ciphertext);
    const sealed = sealV1({ mxePublicKey: unhex(v.mxePublicKey), plaintext: pt, nonce: unhex(v.nonce), clientSecretKey: sk });
    const args = toArciumArgs(sealed);
    assert.deepEqual(args.ciphertexts.map((c) => hex(Uint8Array.from(c))), v.ciphertext);
    assert.equal(hex(Uint8Array.from(args.publicKey)), v.clientPublicKey);
    assert.deepEqual(new RescueCtr(ss).decrypt(ct, unhex(v.nonce)), pt);
    count++;
  });
}
for (const v of V.sharedSecretEdges) {
  test(`shared-secret edge ${v.name}`, () => {
    const ct = new RescueCtr(unhex(v.sharedSecret)).encrypt(v.plaintext.map(BigInt), unhex(v.nonce));
    assert.deepEqual(ct.map(hex), v.ciphertext);
    count++;
  });
}
for (const v of V.decrypt) {
  test(`decrypt ${v.name}`, () => {
    const pt = new RescueCtr(unhex(v.sharedSecret)).decrypt(v.ciphertext.map(unhex), unhex(v.nonce), { nonCanonical: 'arcium-compat' });
    assert.deepEqual(pt.map(String), v.plaintext);
    const pt2 = new RescueCipher(unhex(v.sharedSecret)).decrypt(v.ciphertext.map((h) => Array.from(unhex(h))), unhex(v.nonce));
    assert.deepEqual(pt2.map(String), v.plaintext);
    // 'reduce' mode always lands in [0, p) and agrees modulo p
    const pt3 = new RescueCtr(unhex(v.sharedSecret)).decrypt(v.ciphertext.map(unhex), unhex(v.nonce), { nonCanonical: 'reduce' });
    pt3.forEach((x, i) => { assert.ok(x < P); assert.equal(x, BigInt(v.plaintext[i]) % P); });
    count++;
  });
}
for (const v of V.rescuePrimeHash) {
  test(`rescue-prime hash ${v.name}`, () => {
    assert.deepEqual(rescuePrimeHash(v.message.map(BigInt)).map(String), v.digest);
    count++;
  });
}
test('vector count', { concurrency: false }, () => {
  const total = V.encrypt.length + V.sharedSecretEdges.length + V.decrypt.length + V.rescuePrimeHash.length;
  assert.ok(total >= 50, `need >= 50 vectors, have ${total}`);
});
process.on('exit', () => console.log(`# black-box vectors passed: ${count}`));
