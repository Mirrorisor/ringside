// A throwaway copy of the repo's scripts, spec, vkeys and vk.rs, so tests can run the key scripts without writing
// into the checkout.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zkRoot, repoRoot } from '../../scripts/common.mjs';

export const VK_RS = 'programs/ringside_zk_perps/src/vk.rs';

export function tempTree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zk-tree-'));
  for (const d of ['scripts', 'spec']) fs.cpSync(path.join(zkRoot, d), path.join(root, 'zk', d), { recursive: true });
  for (const f of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(zkRoot, f), path.join(root, 'zk', f));
  fs.symlinkSync(path.join(zkRoot, 'node_modules'), path.join(root, 'zk/node_modules'));
  fs.mkdirSync(path.join(root, path.dirname(VK_RS)), { recursive: true });
  fs.copyFileSync(path.join(repoRoot, VK_RS), path.join(root, VK_RS));
  return root;
}

export const remove = (root) => fs.rmSync(root, { recursive: true, force: true });

export function commitAll(root) {
  const git = (...a) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@invalid', '-c', 'commit.gpgsign=false', ...a], { stdio: 'pipe' });
  if (!fs.existsSync(path.join(root, '.git'))) git('init', '-q');
  fs.writeFileSync(path.join(root, '.gitignore'), 'zk/node_modules\nceremony-files/\n');
  git('add', '-A');
  git('commit', '-q', '--allow-empty', '-m', 'test');
}

export const readJson = (root, rel) => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
export const writeJson = (root, rel, v) => fs.writeFileSync(path.join(root, rel), JSON.stringify(v, null, 2) + '\n');
