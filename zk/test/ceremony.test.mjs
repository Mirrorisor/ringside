// The --ceremony gate against a real, tiny ceremony: snarkjs phase 1, then phase 2 with a contribution and a beacon
// per circuit.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as snarkjs from 'snarkjs';
import { zkRoot, circomBin, run } from '../scripts/common.mjs';
import { CURVE } from '../spec/curve.mjs';
import { tempTree, remove, readJson, writeJson, commitAll } from './helpers/tree.mjs';

const CIRCUITS = ['first', 'second'];
const BEACON = 'cd'.repeat(32);
const sha256 = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const blake = (p) => crypto.createHash('blake2b512').update(fs.readFileSync(p)).digest('hex');
let root, dir, r1cs, curve, baseline;

const zk = (rel) => path.join(root, rel);
const compile = async () => r1cs;
const verify = async (extra = {}) => (await import('../scripts/ceremony.mjs')).verifyCeremony({ root, dir, circuits: CIRCUITS, compile, ...extra });

async function phase2(c, { name = 'alice', beacon = BEACON } = {}) {
  const z0 = path.join(dir, `${c}_0.zkey`);
  const z1 = path.join(dir, `${c}_1.zkey`);
  const zf = path.join(dir, `${c}_final.zkey`);
  await snarkjs.zKey.newZKey(r1cs, path.join(dir, 'phase1.ptau'), z0);
  await snarkjs.zKey.contribute(z0, beacon === null ? zf : z1, name, crypto.randomBytes(32).toString('hex'));
  if (beacon !== null) await snarkjs.zKey.beacon(z1, zf, 'beacon', beacon, 10);
  writeJson(root, `zk/spec/vkeys/${c}_vkey.json`, await snarkjs.zKey.exportVerificationKey(zf));
}

// Rewrites the manifest from the files as they are now.
async function writeManifest() {
  const { vkeyHash } = await import('../scripts/vk-common.mjs');
  const manifest = { round: 1, phase1: { file: 'phase1.ptau', blake2b: blake(path.join(dir, 'phase1.ptau')) }, circuits: {} };
  const hashes = { curve: CURVE.name, circuits: {} };
  for (const c of CIRCUITS) {
    hashes.circuits[c] = { r1cs: sha256(r1cs) };
    manifest.circuits[c] = {
      r1cs: sha256(r1cs), beacon: { drandRound: 1, randomness: BEACON, iterationsExp: 10 },
      final: { zkey: `${c}_final.zkey`, blake2b: blake(path.join(dir, `${c}_final.zkey`)), vkeySha256: vkeyHash(readJson(root, `zk/spec/vkeys/${c}_vkey.json`)) },
    };
  }
  writeJson(root, 'zk/spec/build-hashes.json', hashes);
  writeJson(root, 'zk/spec/ceremony-manifest.json', manifest);
  commitAll(root);
  return manifest;
}

before(async () => {
  root = tempTree();
  dir = zk('ceremony-files');
  fs.mkdirSync(dir);
  run(circomBin, ['test/circuits/t_Ceremony.circom', '--prime', CURVE.circomPrime, '--r1cs', '-o', dir], { cwd: zkRoot, stdio: 'ignore' });
  r1cs = path.join(dir, 't_Ceremony.r1cs');
  curve = await snarkjs.curves.getCurveFromName(CURVE.snarkjs);
  const p = (n) => path.join(dir, n);
  await snarkjs.powersOfTau.newAccumulator(curve, 4, p('p0.ptau'));
  await snarkjs.powersOfTau.contribute(p('p0.ptau'), p('p1.ptau'), 'alice', crypto.randomBytes(32).toString('hex'));
  await snarkjs.powersOfTau.preparePhase2(p('p1.ptau'), p('phase1.ptau'));
  for (const c of CIRCUITS) await phase2(c);
  await writeManifest();
  baseline = fs.mkdtempSync(path.join(os.tmpdir(), 'zk-baseline-'));
  fs.cpSync(dir, baseline, { recursive: true });
});

after(async () => {
  await curve?.terminate();
  await globalThis[`curve_${CURVE.snarkjs}`]?.terminate?.();
  if (root) remove(root);
  if (baseline) remove(baseline);
});

async function restore() {
  fs.cpSync(baseline, dir, { recursive: true });
  for (const c of CIRCUITS) writeJson(root, `zk/spec/vkeys/${c}_vkey.json`, await snarkjs.zKey.exportVerificationKey(path.join(dir, `${c}_final.zkey`)));
  return writeManifest();
}

test('a consistent ceremony passes', async () => {
  await restore();
  const out = await verify();
  assert.deepEqual(Object.keys(out), CIRCUITS);
});

test('a missing or uncommitted manifest is refused', async () => {
  const m = await restore();
  fs.rmSync(zk('zk/spec/ceremony-manifest.json'));
  await assert.rejects(verify(), /ceremony-manifest\.json/);
  writeJson(root, 'zk/spec/ceremony-manifest.json', { ...m, round: 2 });
  await assert.rejects(verify(), /not committed/);
});

test('an uncommitted proof version record is refused', async () => {
  await restore();
  const rel = 'zk/spec/proof-versions.json', good = readJson(root, rel);
  writeJson(root, rel, [...good, { version: good.length + 1, sha256: 'ab'.repeat(32), note: 'not committed' }]);
  await assert.rejects(verify(), /proof-versions\.json is not committed/);
  writeJson(root, rel, good);
});

test('missing phase-1 or zkey files are refused', async () => {
  for (const f of ['phase1.ptau', 'second_final.zkey']) {
    await restore();
    fs.rmSync(path.join(dir, f));
    await assert.rejects(verify(), new RegExp(f.replace('.', '\\.')));
  }
});

test('each hash is checked against the manifest', async () => {
  const wrong = [
    [(m) => { m.phase1.blake2b = '00'.repeat(64); }, /phase-1/],
    [(m) => { m.circuits.second.r1cs = '00'.repeat(32); }, /second: r1cs/],
    [(m) => { m.circuits.second.final.blake2b = '00'.repeat(64); }, /second: final zkey/],
    [(m) => { m.circuits.second.final.vkeySha256 = '00'.repeat(32); }, /second: vkey/],
    [(m) => { m.circuits.second.beacon.randomness = '00'.repeat(32); }, /second: .*beacon/],
    [(m) => { m.circuits.second.beacon.iterationsExp = 11; }, /second: .*beacon/],
  ];
  for (const [edit, want] of wrong) {
    const m = await restore();
    edit(m);
    writeJson(root, 'zk/spec/ceremony-manifest.json', m);
    commitAll(root);
    await assert.rejects(verify(), want);
  }
});

test('a committed vkey that is not the one in the final zkey is refused', async () => {
  const m = await restore();
  const vk = readJson(root, 'zk/spec/vkeys/first_vkey.json');
  vk.vk_delta_2 = vk.vk_gamma_2;
  writeJson(root, 'zk/spec/vkeys/first_vkey.json', vk);
  const { vkeyHash } = await import('../scripts/vk-common.mjs');
  m.circuits.first.final.vkeySha256 = vkeyHash(vk);
  writeJson(root, 'zk/spec/ceremony-manifest.json', m);
  commitAll(root);
  await assert.rejects(verify(), /first: .*zkey/);
});

test('a zkey that does not verify against the r1cs and phase-1 file is refused', async () => {
  await restore();
  // A phase 1 of someone else's: the zkeys were not built on it.
  const p = (n) => path.join(dir, n);
  await snarkjs.powersOfTau.newAccumulator(curve, 4, p('q0.ptau'));
  await snarkjs.powersOfTau.contribute(p('q0.ptau'), p('q1.ptau'), 'bob', crypto.randomBytes(32).toString('hex'));
  await snarkjs.powersOfTau.preparePhase2(p('q1.ptau'), p('phase1.ptau'));
  await writeManifest();
  await assert.rejects(verify(), /first: zkey verify failed/);
});

test('a zkey without a beacon, or with a development contribution, is refused', async () => {
  await restore();
  await phase2('second', { beacon: null });
  await writeManifest();
  await assert.rejects(verify(), /second: .*beacon/);
  await restore();
  await phase2('second', { name: 'DEV — single contributor, not for mainnet' });
  await writeManifest();
  await assert.rejects(verify(), /second: .*development/);
});

test("the development setup's phase-1 file is refused", async () => {
  await restore();
  const p = (n) => path.join(dir, n);
  await snarkjs.powersOfTau.newAccumulator(curve, 4, p('d0.ptau'));
  await snarkjs.powersOfTau.contribute(p('d0.ptau'), p('d1.ptau'), 'DEV — single contributor, not for mainnet', crypto.randomBytes(32).toString('hex'));
  await snarkjs.powersOfTau.preparePhase2(p('d1.ptau'), p('phase1.ptau'));
  for (const c of CIRCUITS) await phase2(c);
  await writeManifest();
  await assert.rejects(verify(), /phase-1 file carries a development/);
});

test('a pinned development key is refused even when everything else agrees', async () => {
  const m = await restore();
  const pins = readJson(root, 'zk/spec/dev-vkeys.json');
  pins.sha256.push(m.circuits.first.final.vkeySha256);
  writeJson(root, 'zk/spec/dev-vkeys.json', pins);
  commitAll(root);
  await assert.rejects(verify(), /first: .*development key/);
  pins.sha256.pop();
  writeJson(root, 'zk/spec/dev-vkeys.json', pins);
  commitAll(root);
});
