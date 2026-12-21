// DEV ONLY — single contributor, not for mainnet.
// Compiles the circuits and runs a local Groth16 setup (powers of tau 2^14 on the curve in spec/curve.json + one
// phase-2 contribution per circuit)
// under zk/build/. Network-free. Also writes the verifying keys (public, committed) to zk/spec/vkeys/.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { zkRoot, buildDir, vkeyDir, CIRCUITS, snarkjsBin, circomBin, run } from './common.mjs';
import { CURVE } from '../spec/curve.mjs';

// Power 14 (16384 constraints) is ample: largest circuit (open) has ~6.1k. Power 17 took >30 min in prepare phase2 here.
const POWER = 14;
const LABEL = 'DEV — single contributor, not for mainnet';
const entropy = () => crypto.randomBytes(32).toString('hex');
fs.mkdirSync(buildDir, { recursive: true });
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

for (const c of CIRCUITS) {
  run(circomBin, [`circuits/${c}.circom`, '--prime', CURVE.circomPrime, '--r1cs', '--wasm', '-o', buildDir, '-l', 'node_modules']);
  const r1cs = path.join(buildDir, `${c}.r1cs`);
  const z0 = path.join(buildDir, `${c}_0.zkey`);
  const zf = path.join(buildDir, `${c}_final.zkey`);
  run(snarkjsBin, ['groth16', 'setup', r1cs, ptauFinal, z0]);
  run(snarkjsBin, ['zkey', 'contribute', z0, zf, `--name=${LABEL}`, `-e=${entropy()}`]);
  fs.rmSync(z0);
  run(snarkjsBin, ['zkey', 'export', 'verificationkey', zf, path.join(vkeyDir, `${c}_vkey.json`)]);
}
console.log(`setup-dev: done (${LABEL}, ${CURVE.name}); zkeys in ${path.relative(zkRoot, buildDir)}/`);
