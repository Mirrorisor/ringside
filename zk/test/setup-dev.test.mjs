// setup-dev.mjs makes single-party keys: it says so, records them as development keys and will not serve a ceremony.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CIRCUITS } from '../scripts/common.mjs';
import { tempTree, remove, readJson, writeJson } from './helpers/tree.mjs';

// The tree has no circuits and a stand-in powers of tau, so a run that is not refused stops at the first compile
// instead of doing a real setup.
function runSetup(root, args = []) {
  fs.mkdirSync(path.join(root, 'zk/build'), { recursive: true });
  fs.writeFileSync(path.join(root, 'zk/build/pot14_bls12381_final.ptau'), 'stand-in');
  return spawnSync(process.execPath, [path.join(root, 'zk/scripts/setup-dev.mjs'), ...args], { encoding: 'utf8', timeout: 60000 });
}

function withTree(fn) {
  return async () => {
    const root = tempTree();
    try { await fn(root); } finally { remove(root); }
  };
}

test('its output is labelled development-only', withTree((root) => {
  const r = runSetup(root);
  assert.match(r.stdout, /DEVELOPMENT ONLY/);
  assert.match(fs.readFileSync(path.join(root, 'zk/build/DEV-ONLY.txt'), 'utf8'), /DEVELOPMENT ONLY/);
}));

test('it takes no arguments', withTree((root) => {
  const r = runSetup(root, ['--ceremony']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /refused: .*development/i);
}));

test('it will not run once a ceremony manifest exists', withTree((root) => {
  writeJson(root, 'zk/spec/ceremony-manifest.json', {});
  const r = runSetup(root);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /refused: .*ceremony/i);
}));

test('it records the keys it makes as development keys, with their r1cs', withTree(async (root) => {
  const { recordDevKeys, vkeyHash } = await import('../scripts/vk-common.mjs');
  const pins = readJson(root, 'zk/spec/dev-vkeys.json');
  const rel = 'zk/spec/vkeys/open_vkey.json';
  const vk = readJson(root, rel);
  vk.vk_delta_2 = vk.vk_gamma_2;
  writeJson(root, rel, vk);
  const r1cs = Object.fromEntries(CIRCUITS.map((c) => [c, '22'.repeat(32)]));
  recordDevKeys(root, r1cs);
  const after = readJson(root, 'zk/spec/dev-vkeys.json').sha256;
  assert.ok(after.includes(vkeyHash(vk)), 'the new key is pinned');
  for (const h of pins.sha256) assert.ok(after.includes(h), 'earlier pins stay');
  assert.deepEqual(readJson(root, 'zk/spec/vkey-provenance.json').circuits.open, { r1cs: '22'.repeat(32), vkey: vkeyHash(vk) });
}));
