// Makes circom_tester's wasm tester work with the npm `circom2` compiler (wasm build of circom 2.x).
// circom_tester shells out to `circom`, so a tiny shim named `circom` is put first on PATH.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { CURVE } from '../../spec/curve.mjs';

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

/** Compile a test circuit (a name in test/circuits, or an absolute path); opts.prime overrides the curve's prime. */
export async function load(name, opts = {}) {
  const file = path.isAbsolute(name) ? name : path.join(circuitsDir, name);
  return wasm_tester(file, { include: [path.join(root, 'node_modules')], prime: opts.prime ?? CURVE.circomPrime });
}
export const FIELD = CURVE.r;
