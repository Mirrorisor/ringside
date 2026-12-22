// The proof version (vk::PROOF_VERSION) and the append-only record that ties it to the verifying keys. A position keeps
// the version it was opened under, so keys must never change without a new number.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { repoRoot } from '../scripts/common.mjs';
import { paths, vkeySetHash, readProofVersions, addProofVersion } from '../scripts/vk-common.mjs';
import { vkRs } from '../scripts/export-vk.mjs';
import { checkVk } from '../scripts/check-vk.mjs';
import { tempTree, remove, readJson, writeJson, VK_RS } from './helpers/tree.mjs';

const RECORD = 'zk/spec/proof-versions.json';

// Every entry that has been released, in order. Append here when a version is added; never edit a line.
const RELEASED = [
  [1, '42666e62b29aa9a452bd3fe1e1a805f7f6707bf24f4e540de1d5a48b7c0db5ef'],
];

function withTree(fn) {
  return async () => {
    const root = tempTree();
    try { await fn(root); } finally { remove(root); }
  };
}

function changeKeys(root) {
  const rel = 'zk/spec/vkeys/open_vkey.json';
  const vk = readJson(root, rel);
  vk.vk_delta_2 = vk.vk_gamma_2;
  writeJson(root, rel, vk);
}
const runExport = (root, args = []) =>
  spawnSync(process.execPath, [path.join(root, 'zk/scripts/export-vk.mjs'), ...args], { encoding: 'utf8' });
const vkSource = (root) => fs.readFileSync(path.join(root, VK_RS), 'utf8');

test('vk.rs carries the last recorded version, and that entry hashes the committed keys', () => {
  const last = readProofVersions(paths(repoRoot).proofVersions).at(-1);
  assert.equal(last.sha256, vkeySetHash(paths(repoRoot).vkeys));
  assert.match(vkSource(repoRoot), new RegExp(`^pub const PROOF_VERSION: u8 = ${last.version};$`, 'm'));
  const eight = Array.from(Buffer.from(last.sha256, 'hex').subarray(0, 8), (b) => `${b}u8`).join(', ');
  assert.ok(vkSource(repoRoot).includes(`\npub const KEYS_FINGERPRINT: [u8; 8] = [${eight}];\n`));
});

test('released entries are never edited, removed or reordered', () => {
  const all = readProofVersions(paths(repoRoot).proofVersions).map((e) => [e.version, e.sha256]);
  assert.deepEqual(all.slice(0, RELEASED.length), RELEASED);
  assert.equal(all.length, RELEASED.length, 'add the new entry to RELEASED in this test');
});

test('changed keys without a new entry are not exported', withTree((root) => {
  const before = vkSource(root);
  changeKeys(root);
  const r = runExport(root);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /proof-versions\.json/);
  assert.equal(vkSource(root), before, 'vk.rs is left alone');
  assert.throws(() => checkVk(root), /proof-versions\.json/);
}));

test('a new entry lets the changed keys out under the next version', withTree((root) => {
  changeKeys(root);
  const file = path.join(root, RECORD);
  const old = readProofVersions(file);
  const r = spawnSync(process.execPath, [path.join(root, 'zk/scripts/new-proof-version.mjs'), 'test keys'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const now = readProofVersions(file);
  assert.deepEqual(now.slice(0, -1), old, 'earlier entries are untouched');
  assert.deepEqual(now.at(-1), { version: old.length + 1, sha256: vkeySetHash(paths(root).vkeys), note: 'test keys' });
  const out = runExport(root);
  assert.equal(out.status, 0, out.stderr);
  assert.match(vkSource(root), new RegExp(`^pub const PROOF_VERSION: u8 = ${old.length + 1};$`, 'm'));
}));

test('going back to an earlier entry\'s keys needs a new version too', withTree((root) => {
  const original = readJson(root, 'zk/spec/vkeys/open_vkey.json');
  changeKeys(root);
  addProofVersion(root, 'other keys');
  writeJson(root, 'zk/spec/vkeys/open_vkey.json', original);
  assert.notEqual(runExport(root).status, 0);
}));

test('the same number for two key sets still gives two fingerprints', withTree((root) => {
  const line = (src) => /^pub const KEYS_FINGERPRINT.*$/m.exec(src)?.[0];
  const before = line(vkSource(root));
  changeKeys(root);
  // Another branch numbered its keys 1 as well.
  const e = readJson(root, RECORD)[0];
  writeJson(root, RECORD, [{ ...e, sha256: vkeySetHash(paths(root).vkeys) }]);
  assert.equal(runExport(root).status, 0);
  assert.match(vkSource(root), /PROOF_VERSION: u8 = 1;/);
  assert.ok(before && line(vkSource(root)) && line(vkSource(root)) !== before);
}));

test('keys that already have a version get another only when the caller says why', withTree((root) => {
  const cli = (...args) => spawnSync(process.execPath, [path.join(root, 'zk/scripts/new-proof-version.mjs'), ...args], { encoding: 'utf8' });
  const file = path.join(root, RECORD), before = fs.readFileSync(file, 'utf8');
  const r = cli('again');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /version 1 .*--same-keys/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(cli('--same-keys', 'the settle inputs changed').status, 0);
  assert.equal(readProofVersions(file).length, 2);
}));

test('setup:dev stops after the keys and names the next commands', withTree((root) => {
  const pkg = readJson(root, 'zk/package.json');
  assert.doesNotMatch(pkg.scripts['setup:dev'], /export-vk/, 'new keys have no version yet, so the export could only fail');
  const src = fs.readFileSync(path.join(root, 'zk/scripts/setup-dev.mjs'), 'utf8');
  const end = src.slice(src.indexOf('recordDevKeys(repoRoot'));
  assert.ok(end.indexOf('new-proof-version.mjs') > 0 && end.indexOf('new-proof-version.mjs') < end.indexOf('export-vk.mjs'));
}));

test('a vk.rs whose version is not the recorded one fails the check', withTree((root) => {
  fs.writeFileSync(path.join(root, VK_RS), vkSource(root).replace(/PROOF_VERSION: u8 = \d+/, 'PROOF_VERSION: u8 = 9'));
  assert.throws(() => checkVk(root), /vk\.rs/);
}));

test('a malformed record is refused', withTree((root) => {
  const file = path.join(root, RECORD);
  const good = readJson(root, RECORD);
  const e = good[0];
  const bad = [
    [], {}, [{ ...e, version: 0 }], [{ ...e, version: 2 }], [e, { ...e }], [e, { ...e, version: 3 }],
    [{ ...e, sha256: 'xyz' }], [{ ...e, note: '' }],
    Array.from({ length: 256 }, (_, i) => ({ ...e, version: i + 1 })),
  ];
  for (const v of bad) {
    writeJson(root, RECORD, v);
    assert.throws(() => readProofVersions(file), /proof-versions\.json/);
  }
  fs.rmSync(file);
  assert.throws(() => readProofVersions(file), /proof-versions\.json/);
  writeJson(root, RECORD, good);
  assert.throws(() => addProofVersion(root, ''), /note/);
  assert.throws(() => vkRs({ vkeys: paths(root).vkeys, proofVersions: path.join(root, 'none.json') }), /none\.json/);
}));
