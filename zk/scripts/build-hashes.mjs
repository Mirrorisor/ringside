// Compiles every circuit for the proof curve into a temp folder and records the sha256 of each .r1cs and
// .wasm in spec/build-hashes.json. With --check, compares instead of writing and exits 1 on a mismatch.
// The ceremony (docs/zk-ceremony.md) runs on the r1cs these hashes name.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { zkRoot, CIRCUITS, circomBin, run } from './common.mjs';
import { CURVE } from '../spec/curve.mjs';

export const hashesPath = path.join(zkRoot, 'spec/build-hashes.json');
const sha256 = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

export function buildHashes() {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'zk-hashes-'));
  try {
    const circuits = {};
    for (const c of CIRCUITS) {
      run(circomBin, [`circuits/${c}.circom`, '--prime', CURVE.circomPrime, '--r1cs', '--wasm', '-o', out, '-l', 'node_modules'],
        { stdio: ['ignore', 'ignore', 'inherit'] });
      circuits[c] = {
        r1cs: sha256(path.join(out, `${c}.r1cs`)),
        wasm: sha256(path.join(out, `${c}_js`, `${c}.wasm`)),
      };
    }
    const pkg = JSON.parse(fs.readFileSync(path.join(zkRoot, 'package-lock.json'), 'utf8')).packages;
    const tools = Object.fromEntries(['circom2', 'circomlib', 'snarkjs'].map((n) => [n, pkg[`node_modules/${n}`].version]));
    return { curve: CURVE.name, tools, circuits };
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const now = buildHashes();
  if (process.argv.includes('--check')) {
    const want = JSON.parse(fs.readFileSync(hashesPath, 'utf8'));
    if (JSON.stringify(want) !== JSON.stringify(now)) {
      console.error('build hashes differ from spec/build-hashes.json:\n', JSON.stringify(now, null, 2));
      process.exit(1);
    }
    console.log('build hashes match');
  } else {
    fs.writeFileSync(hashesPath, JSON.stringify(now, null, 2) + '\n');
    console.log(`wrote ${path.relative(zkRoot, hashesPath)}`);
  }
}
