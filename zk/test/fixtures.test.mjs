import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as snarkjs from 'snarkjs';
import { splitKey } from '../spec/encode.mjs';
import { CURVE } from '../spec/curve.mjs';
import { proofToWire } from '../spec/bls12381.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const fixDir = path.join(root, 'tests/fixtures/zk');
const vkDir = path.join(root, 'zk/spec/vkeys');
const rd = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const be = (bytes) => bytes.reduce((a, x) => (a << 8n) | BigInt(x), 0n);

// Public-signal order = the `public [...]` list in each circuit's `component main`.
const ORDER = {
  open: ['commitment', 'C', 'bandLo', 'bandHi', 'lo', 'hi', 'Fmax', 'maintBps', 'maxLev', 'maxNotional',
    'accountHi', 'accountLo', 'ownerHi', 'ownerLo', 'seq', 'paramsVersion'],
  refresh: ['commitment', 'C', 'E', 'Isnap', 'Inow', 'Fmax', 'lo', 'hi', 'maintBps',
    'accountHi', 'accountLo', 'ownerHi', 'ownerLo', 'seq', 'paramsVersion'],
  settle: ['commitment', 'C', 'E', 'M', 'Isnap', 'Iclose', 'P', 'maxPayoutMult',
    'accountHi', 'accountLo', 'ownerHi', 'ownerLo', 'destHi', 'destLo', 'seq', 'paramsVersion'],
};
const FIXTURES = {
  open_long_ok: 'open', open_short_ok: 'open', refresh_ok: 'refresh', settle_win: 'settle', settle_loss_zero: 'settle',
};


after(async () => { await globalThis[`curve_${CURVE.snarkjs}`]?.terminate?.(); });

for (const [name, circuit] of Object.entries(FIXTURES)) {
  test(`${name}: verifies with snarkjs against its vkey; public signals equal encode() of meta`, async () => {
    const f = rd(path.join(fixDir, `${name}.json`));
    assert.equal(CURVE.name, 'bls12381');
    assert.equal(f.proof_a.length, 48);
    assert.equal(f.proof_b.length, 96);
    assert.equal(f.proof_c.length, 48);
    const params = rd(path.join(root, 'zk/spec/test-params.json'));
    const inp = Object.fromEntries(Object.entries(f.meta.inputs).map(([k, v]) => [k, BigInt(v)]));

    // public signals == the meta inputs in circuit order, with keys split hi/lo
    const keys = f.meta.keys;
    const b58 = (await import('@solana/web3.js')).PublicKey;
    const key = (k) => new b58(keys[k]).toBytes();
    const [accountHi, accountLo] = splitKey(key('account'));
    const [ownerHi, ownerLo] = splitKey(key('owner'));
    const [destHi, destLo] = splitKey(key('dest'));
    const all = { ...inp, accountHi, accountLo, ownerHi, ownerLo, destHi, destLo };
    const expected = ORDER[circuit].map((k) => all[k]);
    assert.equal(f.public.length, expected.length);
    f.public.forEach((s, i) => { assert.equal(s.length, 32); assert.equal(be(s), expected[i], `public ${ORDER[circuit][i]}`); });
    assert.equal(keys.programId, params.programId);

    // The wire bytes are the program encoding of the snarkjs proof kept in meta (the Rust tests check that the
    // program accepts the bytes).
    const proof = f.meta.snarkjsProof;
    assert.equal(proof.curve, CURVE.snarkjs);
    const wire = proofToWire(proof);
    assert.deepEqual([Array.from(wire.a), Array.from(wire.b), Array.from(wire.c)], [f.proof_a, f.proof_b, f.proof_c]);
    const vk = rd(path.join(vkDir, `${circuit}_vkey.json`));
    assert.equal(await snarkjs.groth16.verify(vk, expected.map(String), proof), true);
    // a different signal must not verify
    const bad = expected.map(String); bad[bad.length - 1] = '99';
    assert.equal(await snarkjs.groth16.verify(vk, bad, proof), false);
  });
}

test('vk.rs matches the committed vkeys and exposes OPEN_VK, REFRESH_VK, SETTLE_VK, VK_LABEL', async () => {
  const src = fs.readFileSync(path.join(root, 'programs/ringside_zk_perps/src/vk.rs'), 'utf8');
  for (const n of ['OPEN_VK', 'REFRESH_VK', 'SETTLE_VK']) assert.match(src, new RegExp(`pub const ${n}: BlsVerifyingKey<'static>`));
  assert.match(src, /pub const VK_LABEL: &str = "DEV single-contributor";/);
  for (const [c, order] of Object.entries(ORDER)) {
    assert.match(src, new RegExp(`/// ${c}: ${order.length} public inputs.`));
  }
  const { vkRs } = await import('../scripts/export-vk.mjs');
  assert.equal(src, vkRs(), 'vk.rs is stale: run node scripts/export-vk.mjs');
});

test('vk.rs carries VK_IS_DEV = true for the dev keys, and a --ceremony export flips only that flag (CIR-1)', async () => {
  const { vkRs } = await import('../scripts/export-vk.mjs');
  const src = fs.readFileSync(path.join(root, 'programs/ringside_zk_perps/src/vk.rs'), 'utf8');
  assert.match(src, /pub const VK_IS_DEV: bool = true;/);
  assert.equal(vkRs(), src, 'the committed vk.rs is exactly what the dev export writes');
  const ceremony = vkRs({ ceremony: true });
  assert.match(ceremony, /pub const VK_IS_DEV: bool = false;/);
  const keys = (t) => t.slice(t.indexOf('#[rustfmt::skip]'));
  assert.equal(keys(ceremony), keys(src), 'key bytes are identical either way');
});
