// The program's BLS12-381 encodings (spec/bls12381.mjs) and the verifier's sample fixture.
// programs/ringside_zk_perps/src/verify_bls.rs verifies the same fixture with the validator's own BLS12-381 code.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as snarkjs from 'snarkjs';
import { buildBls12381 } from 'ffjavascript';
import { CURVES } from '../spec/curve.mjs';
import { g1Compressed, g1Uncompressed, g2Compressed, g2Uncompressed, negG1, proofToWire, vkToProgram, scalarBE } from '../spec/bls12381.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const sample = JSON.parse(fs.readFileSync(path.join(root, 'tests/fixtures/zk-bls12381/sample.json'), 'utf8'));
const hex = (b) => Buffer.from(b).toString('hex');
let curve;
after(async () => { await curve?.terminate(); await globalThis.curve_bls12381?.terminate?.(); });

test('sample proofs verify with snarkjs and their wire bytes are the encodings of the snarkjs proofs', async () => {
  for (const p of sample.proofs) {
    assert.equal(await snarkjs.groth16.verify(sample.snarkjs_vkey, p.snarkjs.publicSignals, p.snarkjs.proof), true);
    const w = proofToWire(p.snarkjs.proof);
    assert.deepEqual([hex(w.a), hex(w.b), hex(w.c)], [p.a, p.b, p.c]);
    assert.equal(w.a.length + w.b.length + w.c.length, 192);
    assert.deepEqual(p.public, p.snarkjs.publicSignals.map((s) => hex(scalarBE(s))));
  }
  const vk = vkToProgram(sample.snarkjs_vkey);
  assert.equal(hex(vk.alpha_g1), sample.vk.alpha_g1);
  assert.equal(hex(vk.delta_g2), sample.vk.delta_g2);
  assert.deepEqual(vk.ic.map(hex), sample.vk.ic);
  assert.equal(vk.ic.length, 4);
});

test('uncompressed encodings agree with ffjavascript; compressed = x with flags, sign bit flips under negation', async () => {
  curve = await buildBls12381();
  for (const { snarkjs: { proof } } of sample.proofs) {
    for (const [G, P, pt, comp, unc] of [
      [curve.G1, curve.G1.fromObject(proof.pi_a.map(BigInt)), proof.pi_a, g1Compressed, g1Uncompressed],
      [curve.G1, curve.G1.neg(curve.G1.fromObject(proof.pi_a.map(BigInt))), negG1(proof.pi_a), g1Compressed, g1Uncompressed],
      [curve.G2, curve.G2.fromObject(proof.pi_b.map((c) => c.map(BigInt))), proof.pi_b, g2Compressed, g2Uncompressed],
    ]) {
      const n = G === curve.G1 ? 48 : 96;
      const u = new Uint8Array(2 * n); G.toRprUncompressed(u, 0, P);
      assert.equal(hex(unc(pt)), hex(u));
      // ffjavascript's compressed form uses other flags, so it is not a reference here; blst (the validator's
      // code, in verify_bls.rs's tests) decompresses these bytes.
      const c = comp(pt);
      assert.equal(c[0] & 0x80, 0x80);
      assert.equal(hex(c.slice(1)), hex(u.slice(1, n)));
      assert.equal(c[0] & 0x1f, u[0] & 0x1f);
    }
    const a = g1Compressed(proof.pi_a), na = g1Compressed(negG1(proof.pi_a));
    assert.equal(hex(a.slice(1)), hex(na.slice(1)));
    assert.equal((a[0] ^ na[0]), 0x20);
  }
});

test('infinity and range checks', () => {
  assert.equal(hex(g1Uncompressed(['0', '1', '0'])), '40' + '00'.repeat(95));
  assert.equal(hex(g1Compressed(['0', '1', '0'])), 'c0' + '00'.repeat(47));
  assert.equal(hex(g2Compressed([['0', '0'], ['1', '0'], ['0', '0']])), 'c0' + '00'.repeat(95));
  assert.throws(() => scalarBE(CURVES.bls12381.r), /not below r/);
  assert.equal(hex(scalarBE(CURVES.bls12381.r - 1n)), (CURVES.bls12381.r - 1n).toString(16).padStart(64, '0'));
  assert.throws(() => g1Uncompressed([CURVES.bls12381.q.toString(), '1', '1']), /out of range/);
  assert.throws(() => vkToProgram({ ...sample.snarkjs_vkey, curve: 'bn128' }), /BLS12-381/);
});
