// The gate in front of VK_IS_DEV = false (`export-vk.mjs --ceremony <dir>`). <dir> holds the phase-1 file and the
// final zkeys named by the committed zk/spec/ceremony-manifest.json. Anything missing or different throws.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as snarkjs from 'snarkjs';
import { CIRCUITS, rd, run } from './common.mjs';
import { CURVE } from '../spec/curve.mjs';
import { paths, vkeyHash, readDevPins, readManifest } from './vk-common.mjs';

function hashFile(file, algorithm) {
  const hash = crypto.createHash(algorithm);
  const buf = Buffer.alloc(1 << 20);
  const fd = fs.openSync(file, 'r');
  try {
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) hash.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function requireCommitted(file) {
  if (!fs.existsSync(file)) throw new Error(`${path.basename(file)} is missing`);
  const git = (...args) => execFileSync('git', ['-C', path.dirname(file), ...args], { stdio: 'pipe' });
  try {
    git('ls-files', '--error-unmatch', '--', path.basename(file));
    git('diff', '--quiet', 'HEAD', '--', path.basename(file));
  } catch {
    throw new Error(`${path.basename(file)} is not committed as it stands`);
  }
}

const collector = () => {
  const lines = [];
  const add = (m) => lines.push(String(m));
  return { lines, info: add, warn: add, error: add, debug: () => {} };
};

// The contributions as `zkey verify` reports them, newest first.
function contributions(lines) {
  const out = [];
  for (const line of lines) {
    const head = /^contribution #(\d+) ([^\n]*):/.exec(line);
    if (head) out.push({ index: Number(head[1]), name: head[2] });
    else if (line.startsWith('Beacon generator: ')) out.at(-1).randomness = line.slice('Beacon generator: '.length);
    else if (line.startsWith('Beacon iterations Exp: ')) out.at(-1).iterationsExp = Number(line.split(': ')[1]);
  }
  return out;
}

function compileR1cs(root) {
  const zk = path.join(root, 'zk');
  return async (circuit, outDir) => {
    run(path.join(zk, 'node_modules/.bin/circom2'),
      [`circuits/${circuit}.circom`, '--prime', CURVE.circomPrime, '--r1cs', '-o', outDir, '-l', 'node_modules'],
      { cwd: zk, stdio: ['ignore', 'ignore', 'inherit'] });
    return path.join(outDir, `${circuit}.r1cs`);
  };
}

/** Returns the r1cs sha256 of each circuit once everything has checked out. */
export async function verifyCeremony({ root, dir, circuits = CIRCUITS, compile = compileR1cs(root) }) {
  const p = paths(root);
  for (const f of [p.manifest, p.devPins, p.buildHashes, p.proofVersions]) requireCommitted(f);
  const manifest = readManifest(p.manifest, circuits);
  const pins = readDevPins(p.devPins);
  const built = rd(p.buildHashes).circuits;
  const present = (name) => {
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) throw new Error(`${name} is missing from ${dir}`);
    return file;
  };

  const ptau = present(manifest.phase1.file);
  if (hashFile(ptau, 'blake2b512') !== manifest.phase1.blake2b) throw new Error('phase-1 file hash differs from the manifest');
  const ptauLog = collector();
  if (await snarkjs.powersOfTau.verify(ptau, ptauLog) !== true) throw new Error('phase-1 file does not pass powersoftau verify');
  if (ptauLog.lines.some((l) => /^Contribution #\d+: .*\bDEV\b/.test(l))) {
    throw new Error('phase-1 file carries a development setup contribution');
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zk-ceremony-'));
  const out = {};
  try {
    for (const c of circuits) {
      const fail = (why) => { throw new Error(`${c}: ${why}`); };
      const entry = manifest.circuits[c];
      const r1cs = await compile(c, tmp);
      out[c] = hashFile(r1cs, 'sha256');
      if (entry.r1cs !== out[c]) fail('r1cs compiled from this checkout differs from the manifest');
      if (built[c]?.r1cs !== out[c]) fail('r1cs compiled from this checkout differs from build-hashes.json');

      const zkey = present(entry.final.zkey);
      if (hashFile(zkey, 'blake2b512') !== entry.final.blake2b) fail('final zkey hash differs from the manifest');
      const log = collector();
      if (await snarkjs.zKey.verifyFromR1cs(r1cs, ptau, zkey, log) !== true) fail('zkey verify failed against the r1cs and phase-1 file');

      const [last, ...earlier] = contributions(log.lines);
      const beacon = entry.beacon;
      if (last?.randomness !== beacon.randomness || last.iterationsExp !== beacon.iterationsExp) {
        fail('the last contribution is not the beacon the manifest names');
      }
      if (!earlier.some((x) => x.randomness === undefined)) fail('no contribution before the beacon');
      if (earlier.some((x) => /\bDEV\b/.test(x.name))) fail('the zkey carries a development setup contribution');

      const hash = vkeyHash(rd(path.join(p.vkeys, `${c}_vkey.json`)));
      if (entry.final.vkeySha256 !== hash) fail('vkey hash differs from the manifest');
      if (vkeyHash(await snarkjs.zKey.exportVerificationKey(zkey)) !== hash) fail('the committed vkey is not the one in the final zkey');
      if (pins.has(hash)) fail('this is a pinned development key');
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return out;
}
