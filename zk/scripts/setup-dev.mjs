// DEV ONLY — single contributor, not for mainnet.
// Whoever runs this could keep the secrets and forge proofs. It is not a step of any ceremony: it refuses arguments
// and will not run once ceremony keys or a manifest are in place (docs/zk-ceremony.md).
// Compiles the circuits and runs a local Groth16 setup (powers of tau 2^14 on the curve in spec/curve.json + one
// phase-2 contribution per circuit)
// under zk/build/. Network-free. Also writes the verifying keys (public, committed) to zk/spec/vkeys/,
// pins them as development keys (spec/dev-vkeys.json) and records the r1cs each was made for.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { zkRoot, repoRoot, buildDir, vkeyDir, CIRCUITS, snarkjsBin, circomBin, run } from './common.mjs';
import { CURVE } from '../spec/curve.mjs';
import { paths, recordDevKeys } from './vk-common.mjs';

// Power 14 (16384 constraints) is ample: largest circuit (open) has ~6.1k. Power 17 took >30 min in prepare phase2 here.
const POWER = 14;
const LABEL = 'DEV — single contributor, not for mainnet';
const entropy = () => crypto.randomBytes(32).toString('hex');

const refuse = (why) => {
  console.error(`setup-dev refused: ${why}`);
  process.exit(1);
};
const { manifest, vkRs } = paths(repoRoot);
if (process.argv.length > 2) refuse('it takes no arguments; it only makes development keys');
if (fs.existsSync(manifest)) refuse('a ceremony manifest exists; this would overwrite ceremony keys');
if (fs.existsSync(vkRs) && /VK_IS_DEV: bool = false/.test(fs.readFileSync(vkRs, 'utf8'))) {
  refuse('vk.rs holds ceremony keys; this would overwrite them');
}

const NOTICE = 'DEVELOPMENT ONLY: single-contributor keys. Never use them, or these files, for mainnet or a ceremony.';
console.log(`setup-dev: ${NOTICE}`);
fs.mkdirSync(buildDir, { recursive: true });
fs.writeFileSync(path.join(buildDir, 'DEV-ONLY.txt'), `${NOTICE}\n`);
fs.mkdirSync(vkeyDir, { recursive: true });

// The file names carry the curve so a curve change never reuses the other curve's powers of tau.
const ptau0 = path.join(buildDir, `pot14_${CURVE.name}_0.ptau`);
const ptau1 = path.join(buildDir, `pot14_${CURVE.name}_1.ptau`);
const ptauFinal = path.join(buildDir, `pot14_${CURVE.name}_final.ptau`);
if (!fs.existsSync(ptauFinal)) {
  run(snarkjsBin, ['powersoftau', 'new', CURVE.snarkjs, String(POWER), ptau0]);
  run(snarkjsBin, ['powersoftau', 'contribute', ptau0, ptau1, `--name=${LABEL}`, `-e=${entropy()}`]);
  run(snarkjsBin, ['powersoftau', 'prepare', 'phase2', ptau1, ptauFinal]);
  fs.rmSync(ptau0); fs.rmSync(ptau1);
}

const r1csHashes = {};
for (const c of CIRCUITS) {
  run(circomBin, [`circuits/${c}.circom`, '--prime', CURVE.circomPrime, '--r1cs', '--wasm', '-o', buildDir, '-l', 'node_modules']);
  const r1cs = path.join(buildDir, `${c}.r1cs`);
  r1csHashes[c] = crypto.createHash('sha256').update(fs.readFileSync(r1cs)).digest('hex');
  const z0 = path.join(buildDir, `${c}_0.zkey`);
  const zf = path.join(buildDir, `${c}_final.zkey`);
  run(snarkjsBin, ['groth16', 'setup', r1cs, ptauFinal, z0]);
  run(snarkjsBin, ['zkey', 'contribute', z0, zf, `--name=${LABEL}`, `-e=${entropy()}`]);
  fs.rmSync(z0);
  run(snarkjsBin, ['zkey', 'export', 'verificationkey', zf, path.join(vkeyDir, `${c}_vkey.json`)]);
}
recordDevKeys(repoRoot, r1csHashes);
console.log(`setup-dev: done (${LABEL}, ${CURVE.name}); zkeys in ${path.relative(zkRoot, buildDir)}/`);
console.log(`setup-dev: vk.rs still holds the previous keys. New keys need a proof version of their own, which makes every open
position outdated once the program is upgraded. Next, in zk/:
  node scripts/new-proof-version.mjs "<what changed>"
  node scripts/export-vk.mjs`);
