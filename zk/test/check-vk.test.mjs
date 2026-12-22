// The cheap key check: no zkeys or powers of tau needed, so CI runs it on every change.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { repoRoot, CIRCUITS } from '../scripts/common.mjs';
import { tempTree, remove, readJson, writeJson, VK_RS } from './helpers/tree.mjs';

const load = () => import('../scripts/check-vk.mjs');
const keys = () => import('../scripts/vk-common.mjs');
const MANIFEST = 'zk/spec/ceremony-manifest.json';
const VERSIONS = 'zk/spec/proof-versions.json';

function withTree(fn) {
  return async () => {
    const root = tempTree();
    try { await fn(root); } finally { remove(root); }
  };
}

// Turns the tree into what landing ceremony keys would look like. The "ceremony" keys are the committed points
// shuffled (delta := gamma): valid points, different key bytes.
async function landSynthetic(root) {
  const { vkeyHash, addProofVersion } = await keys();
  const { vkRs } = await import('../scripts/export-vk.mjs');
  const hashes = readJson(root, 'zk/spec/build-hashes.json');
  const manifest = { round: 1, phase1: { file: 'phase1.ptau', blake2b: 'ab'.repeat(64) }, circuits: {} };
  const provenance = { circuits: {} };
  for (const c of CIRCUITS) {
    const rel = `zk/spec/vkeys/${c}_vkey.json`;
    const vk = readJson(root, rel);
    vk.vk_delta_2 = vk.vk_gamma_2;
    writeJson(root, rel, vk);
    const r1cs = hashes.circuits[c].r1cs;
    provenance.circuits[c] = { r1cs, vkey: vkeyHash(vk) };
    manifest.circuits[c] = {
      r1cs, beacon: { drandRound: 1, randomness: 'cd'.repeat(32), iterationsExp: 10 },
      final: { zkey: `${c}_final.zkey`, blake2b: 'ef'.repeat(64), vkeySha256: vkeyHash(vk) },
    };
  }
  writeJson(root, MANIFEST, manifest);
  writeJson(root, 'zk/spec/vkey-provenance.json', provenance);
  addProofVersion(root, 'synthetic ceremony');
  fs.writeFileSync(path.join(root, VK_RS), vkRs({ ceremony: true, vkeys: path.join(root, 'zk/spec/vkeys'), proofVersions: path.join(root, VERSIONS) }));
  return manifest;
}

test('the committed keys pass', async () => {
  const { checkVk } = await load();
  checkVk(repoRoot);
});

test('a valid synthetic ceremony manifest passes', withTree(async (root) => {
  const { checkVk } = await load();
  await landSynthetic(root);
  checkVk(root);
}));

test('VK_IS_DEV = false without a manifest is refused', withTree(async (root) => {
  const { checkVk } = await load();
  await landSynthetic(root);
  fs.rmSync(path.join(root, MANIFEST));
  assert.throws(() => checkVk(root), /ceremony-manifest\.json/);
}));

test('a manifest naming other vkeys is refused', withTree(async (root) => {
  const { checkVk } = await load();
  const m = await landSynthetic(root);
  m.circuits.refresh.final.vkeySha256 = '00'.repeat(32);
  writeJson(root, MANIFEST, m);
  assert.throws(() => checkVk(root), /refresh: vkey .*manifest/);
}));

test('a manifest naming another r1cs, or missing a field, is refused', withTree(async (root) => {
  const { checkVk } = await load();
  const m = await landSynthetic(root);
  const good = structuredClone(m);
  m.circuits.open.r1cs = '00'.repeat(32);
  writeJson(root, MANIFEST, m);
  assert.throws(() => checkVk(root), /open: r1cs/);
  for (const drop of [(x) => delete x.phase1.blake2b, (x) => delete x.circuits.settle.beacon,
    (x) => delete x.circuits.settle.final.blake2b, (x) => delete x.circuits.settle]) {
    const bad = structuredClone(good);
    drop(bad);
    writeJson(root, MANIFEST, bad);
    assert.throws(() => checkVk(root), /manifest/);
  }
}));

test('a pinned development key is refused even if the manifest names it', withTree(async (root) => {
  const { checkVk } = await load();
  const m = await landSynthetic(root);
  const pins = readJson(root, 'zk/spec/dev-vkeys.json');
  pins.sha256.push(m.circuits.settle.final.vkeySha256);
  writeJson(root, 'zk/spec/dev-vkeys.json', pins);
  assert.throws(() => checkVk(root), /development key/);
}));

test('relabelling the committed development keys is refused', withTree(async (root) => {
  const { checkVk } = await load();
  const src = fs.readFileSync(path.join(root, VK_RS), 'utf8').replace('VK_IS_DEV: bool = true', 'VK_IS_DEV: bool = false');
  fs.writeFileSync(path.join(root, VK_RS), src);
  assert.throws(() => checkVk(root));
  const { vkRs } = await import('../scripts/export-vk.mjs');
  assert.throws(() => vkRs({ ceremony: true }), /development key/);
}));

test('export-vk --ceremony on development keys is refused and leaves vk.rs alone', withTree(async (root) => {
  const before = fs.readFileSync(path.join(root, VK_RS), 'utf8');
  for (const args of [['--ceremony'], ['--ceremony', path.join(root, 'nowhere')], ['--cermony']]) {
    const r = spawnSync(process.execPath, [path.join(root, 'zk/scripts/export-vk.mjs'), ...args], { encoding: 'utf8' });
    assert.notEqual(r.status, 0, `${args.join(' ')} must fail`);
    assert.equal(fs.readFileSync(path.join(root, VK_RS), 'utf8'), before, `${args.join(' ')} must not write vk.rs`);
  }
}));

test('a changed circuit hash fails until the keys are regenerated', withTree(async (root) => {
  const { checkVk } = await load();
  const hashes = readJson(root, 'zk/spec/build-hashes.json');
  hashes.circuits.settle.r1cs = '11'.repeat(32);
  writeJson(root, 'zk/spec/build-hashes.json', hashes);
  assert.throws(() => checkVk(root), /settle: .*different r1cs/);
}));

test('a vkey that changed without its provenance record fails', withTree(async (root) => {
  const { checkVk } = await load();
  const rel = 'zk/spec/vkeys/open_vkey.json';
  const vk = readJson(root, rel);
  vk.vk_delta_2 = vk.vk_gamma_2;
  writeJson(root, rel, vk);
  const { vkRs } = await import('../scripts/export-vk.mjs');
  (await keys()).addProofVersion(root, 'changed key');
  fs.writeFileSync(path.join(root, VK_RS), vkRs({ vkeys: path.join(root, 'zk/spec/vkeys'), proofVersions: path.join(root, VERSIONS) }));
  assert.throws(() => checkVk(root), /open: vkey .*provenance/);
}));

test('a vk.rs that is not the export of the committed vkeys fails', withTree(async (root) => {
  const { checkVk } = await load();
  fs.appendFileSync(path.join(root, VK_RS), 'pub const EXTRA: u8 = 0;\n');
  assert.throws(() => checkVk(root), /vk\.rs/);
}));

test('the zk workflow runs for every file these checks read', () => {
  const yml = fs.readFileSync(path.join(repoRoot, '.github/workflows/zk.yml'), 'utf8');
  for (const p of [VK_RS, 'tests/fixtures/zk/**', 'tests/fixtures/zk-bls12381/**', 'client/src/zk/poseidon-*.ts']) {
    assert.equal(yml.split(`- '${p}'`).length - 1, 2, `${p} under both pull_request and push`);
  }
});
