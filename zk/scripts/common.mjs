import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const zkRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const repoRoot = path.resolve(zkRoot, '..');
export const buildDir = path.join(zkRoot, 'build');
export const CIRCUITS = ['open', 'refresh', 'settle'];
export const vkeyDir = path.join(zkRoot, 'spec/vkeys');

export const snarkjsBin = path.join(zkRoot, 'node_modules/.bin/snarkjs');
export const circomBin = path.join(zkRoot, 'node_modules/.bin/circom2');

export function run(bin, args, opts = {}) {
  return execFileSync(bin, args, { stdio: ['ignore', 'inherit', 'inherit'], cwd: zkRoot, ...opts });
}
export const rd = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
export const tmpEntropy = () => os.hostname() + Date.now() + Math.random();
