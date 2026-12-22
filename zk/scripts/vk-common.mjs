// What the key scripts agree on: the hash that identifies a verifying key, and the committed records beside the
// keys (development-key pins, vkey provenance, ceremony manifest). All paths hang off a repository root.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CIRCUITS, rd } from './common.mjs';
import { vkToProgram } from '../spec/bls12381.mjs';

export const paths = (root) => {
  const spec = path.join(root, 'zk/spec');
  return {
    vkeys: path.join(spec, 'vkeys'),
    buildHashes: path.join(spec, 'build-hashes.json'),
    provenance: path.join(spec, 'vkey-provenance.json'),
    devPins: path.join(spec, 'dev-vkeys.json'),
    manifest: path.join(spec, 'ceremony-manifest.json'),
    vkRs: path.join(root, 'programs/ringside_zk_perps/src/vk.rs'),
  };
};

/** sha256 of the key bytes the program carries, so reformatting the JSON does not change it. */
export function vkeyHash(json) {
  const vk = vkToProgram(json);
  const bytes = [vk.alpha_g1, vk.beta_g2, vk.gamma_g2, vk.delta_g2, ...vk.ic].map((b) => Buffer.from(b));
  return crypto.createHash('sha256').update(Buffer.concat(bytes)).digest('hex');
}

/** Hashes of every development key that has been committed. No list means no answer, so it must not be empty. */
export function readDevPins(file) {
  const pins = rd(file).sha256;
  if (!Array.isArray(pins) || pins.length === 0) throw new Error(`${path.basename(file)}: no pinned development keys`);
  return new Set(pins);
}

/** The ceremony manifest, with every field the checks rely on present and well formed. */
export function readManifest(file, circuits = CIRCUITS) {
  const name = path.basename(file);
  if (!fs.existsSync(file)) throw new Error(`${name} is missing: there is no ceremony to take keys from`);
  const m = rd(file);
  const need = (ok, field) => { if (!ok) throw new Error(`manifest ${name}: ${field} is missing or malformed`); };
  const hex = (v, chars) => typeof v === 'string' && new RegExp(`^[0-9a-f]{${chars}}$`).test(v);
  const fileName = (v) => typeof v === 'string' && v !== '' && v === path.basename(v);
  const positive = (v) => Number.isInteger(v) && v > 0;
  need(positive(m.round), 'round');
  need(fileName(m.phase1?.file), 'phase1.file');
  need(hex(m.phase1?.blake2b, 128), 'phase1.blake2b');
  for (const c of circuits) {
    const e = m.circuits?.[c];
    need(hex(e?.r1cs, 64), `circuits.${c}.r1cs`);
    need(positive(e.beacon?.drandRound), `circuits.${c}.beacon.drandRound`);
    need(hex(e.beacon?.randomness, 64), `circuits.${c}.beacon.randomness`);
    need(positive(e.beacon?.iterationsExp), `circuits.${c}.beacon.iterationsExp`);
    need(fileName(e.final?.zkey), `circuits.${c}.final.zkey`);
    need(hex(e.final?.blake2b, 128), `circuits.${c}.final.blake2b`);
    need(hex(e.final?.vkeySha256, 64), `circuits.${c}.final.vkeySha256`);
  }
  return m;
}

/** Records which r1cs each committed vkey was made for. */
export function writeProvenance(root, r1cs, madeBy, circuits = CIRCUITS) {
  const p = paths(root);
  const entry = (c) => [c, { r1cs: r1cs[c], vkey: vkeyHash(rd(path.join(p.vkeys, `${c}_vkey.json`))) }];
  const out = { madeBy, circuits: Object.fromEntries(circuits.map(entry)) };
  fs.writeFileSync(p.provenance, JSON.stringify(out, null, 2) + '\n');
}

/** After a development setup: pins the new keys as development keys and records their r1cs. */
export function recordDevKeys(root, r1cs) {
  const p = paths(root);
  const old = fs.existsSync(p.devPins) ? rd(p.devPins).sha256 : [];
  const now = CIRCUITS.map((c) => vkeyHash(rd(path.join(p.vkeys, `${c}_vkey.json`))));
  const out = {
    note: 'sha256 of the key bytes of every development (single-contributor) verifying key. Never remove an entry.',
    sha256: [...new Set([...old, ...now])],
  };
  fs.writeFileSync(p.devPins, JSON.stringify(out, null, 2) + '\n');
  writeProvenance(root, r1cs, 'setup-dev (development only)');
}
