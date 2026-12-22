// The ceremony runs on the r1cs named in spec/build-hashes.json (docs/zk-ceremony.md). A circuit, compiler or
// library change that alters an r1cs or wasm must update that file on purpose, so it shows in review.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildHashes, hashesPath } from '../scripts/build-hashes.mjs';
import { zkRoot, CIRCUITS } from '../scripts/common.mjs';
import { load } from './helpers/tester.mjs';

test('pinned zk tool versions are exact', () => {
  const deps = JSON.parse(fs.readFileSync(path.join(zkRoot, 'package.json'), 'utf8')).dependencies;
  for (const [name, v] of Object.entries(deps)) assert.match(v, /^\d+\.\d+\.\d+$/, `${name} is pinned`);
});

test('circuits compile to the committed r1cs and wasm hashes', () => {
  const want = JSON.parse(fs.readFileSync(hashesPath, 'utf8'));
  assert.deepEqual(buildHashes(), want, 'run `npm run build-hashes` and commit spec/build-hashes.json if the change is intended');
});

// The constraint counts the ceremony documents quote. The domain tags add none.
test('constraint counts are unchanged', async () => {
  const counts = {};
  for (const c of CIRCUITS) {
    const t = await load(`../../circuits/${c}.circom`);
    await t.loadConstraints();
    counts[c] = t.constraints.length;
  }
  assert.deepEqual(counts, { open: 5635, refresh: 3365, settle: 2216 });
});
