// The cheap key check. Needs no zkeys or powers of tau, so CI runs it on every change (test/check-vk.test.mjs).
//  - vk.rs is exactly the export of zk/spec/vkeys, which are the keys of the last entry of proof-versions.json;
//  - each vkey is recorded as made for the r1cs that zk/spec/build-hashes.json names, so a circuit cannot change
//    under an old key;
//  - with VK_IS_DEV = true every key is a pinned development key; with false there is a ceremony manifest that
//    names these keys and circuits, and none of them is a development key.
// It does not prove that a key came from its r1cs or from a ceremony: `export-vk.mjs --ceremony` does that with the
// ceremony files.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoRoot, CIRCUITS, rd } from './common.mjs';
import { vkRs } from './export-vk.mjs';
import { paths, vkeyHash, readDevPins, readManifest } from './vk-common.mjs';

export function checkVk(root = repoRoot) {
  const p = paths(root);
  const src = fs.readFileSync(p.vkRs, 'utf8');
  const flags = [...src.matchAll(/^pub const VK_IS_DEV: bool = (true|false);$/gm)];
  if (flags.length !== 1) throw new Error('vk.rs: expected exactly one VK_IS_DEV declaration');
  const isDev = flags[0][1] === 'true';
  const manifest = isDev ? null : readManifest(p.manifest);
  const pins = readDevPins(p.devPins);
  if (src !== vkRs({ ceremony: !isDev, vkeys: p.vkeys, devPins: p.devPins, proofVersions: p.proofVersions })) {
    throw new Error('vk.rs is not the export of zk/spec/vkeys: run node scripts/export-vk.mjs');
  }

  const built = rd(p.buildHashes).circuits;
  const made = rd(p.provenance).circuits;
  for (const c of CIRCUITS) {
    const hash = vkeyHash(rd(path.join(p.vkeys, `${c}_vkey.json`)));
    if (!built[c]?.r1cs || made[c]?.r1cs !== built[c].r1cs) {
      throw new Error(`${c}: the vkey was made for a different r1cs than build-hashes.json names; the keys must be regenerated`);
    }
    if (made[c].vkey !== hash) throw new Error(`${c}: vkey differs from its provenance record (vkey-provenance.json)`);
    if (isDev) {
      if (!pins.has(hash)) throw new Error(`${c}: vk.rs says development, but this key is not in dev-vkeys.json`);
      continue;
    }
    if (pins.has(hash)) throw new Error(`${c}: this is a pinned development key`);
    if (manifest.circuits[c].final.vkeySha256 !== hash) throw new Error(`${c}: vkey hash differs from the ceremony manifest`);
    if (manifest.circuits[c].r1cs !== built[c].r1cs) throw new Error(`${c}: r1cs in the ceremony manifest differs from build-hashes.json`);
  }
  return { isDev };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { isDev } = checkVk();
  console.log(`check-vk: ok (${isDev ? 'DEVELOPMENT keys, not for mainnet' : 'ceremony keys'})`);
}
