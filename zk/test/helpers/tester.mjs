// Makes circom_tester's wasm tester work with the npm `circom2` compiler (wasm build of circom 2.x).
// circom_tester shells out to `circom`, so a tiny shim named `circom` is put first on PATH.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'circom-shim-'));
const cli = fs.realpathSync(path.join(root, 'node_modules/.bin/circom2'));
const shim = path.join(shimDir, 'circom');
fs.writeFileSync(shim, `#!/bin/sh\nexec node "${cli}" "$@"\n`, { mode: 0o755 });
process.env.PATH = `${shimDir}${path.delimiter}${process.env.PATH}`;
process.on('exit', () => fs.rmSync(shimDir, { recursive: true, force: true }));

const wasm_tester = require('circom_tester').wasm;
const circuitsDir = path.join(root, 'test/circuits');

export async function load(name) {
  return wasm_tester(path.join(circuitsDir, name), { include: [path.join(root, 'node_modules')] });
}
export const FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
