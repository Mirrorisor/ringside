// Appends an entry to zk/spec/proof-versions.json for the keys now in zk/spec/vkeys. Run it once after making new keys,
// before scripts/export-vk.mjs, which refuses keys the last entry does not name. Also run it when the public input
// encoding changes under the same keys. Positions opened under an earlier version cannot be settled after the program is
// upgraded: their owners get their collateral back. Drain first (docs/zk-bls12381-cutover.md).
import { repoRoot } from './common.mjs';
import { addProofVersion } from './vk-common.mjs';

const args = process.argv.slice(2);
if (args.length !== 1) {
  console.error('usage: new-proof-version.mjs "<what changed>"');
  process.exit(1);
}
const e = addProofVersion(repoRoot, args[0]);
console.log(`new-proof-version: version ${e.version} is ${e.sha256}. Now run node scripts/export-vk.mjs`);
