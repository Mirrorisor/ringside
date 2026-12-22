// What the key scripts agree on: the hash that identifies a verifying key, and the committed records beside the
// keys (development-key pins, proof versions, vkey provenance, ceremony manifest). All paths hang off a repository root.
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
    proofVersions: path.join(spec, 'proof-versions.json'),
    manifest: path.join(spec, 'ceremony-manifest.json'),
    vkRs: path.join(root, 'programs/ringside_zk_perps/src/vk.rs'),
  };
};

/** The key bytes the program carries, in the order of its fields. */
function vkeyBytes(json) {
  const vk = vkToProgram(json);
  return Buffer.concat([vk.alpha_g1, vk.beta_g2, vk.gamma_g2, vk.delta_g2, ...vk.ic].map((b) => Buffer.from(b)));
}

/** sha256 of the key bytes the program carries, so reformatting the JSON does not change it. */
export function vkeyHash(json) {
  return crypto.createHash('sha256').update(vkeyBytes(json)).digest('hex');
}

/** sha256 of the three keys' bytes together (open, refresh, settle): what one proof version stands for. */
export function vkeySetHash(vkeys) {
  const hash = crypto.createHash('sha256');
  for (const c of CIRCUITS) hash.update(vkeyBytes(rd(path.join(vkeys, `${c}_vkey.json`))));
  return hash.digest('hex');
}

/**
 * spec/proof-versions.json: `[{version, sha256, note}]`, append-only, numbered 1, 2, 3, ... The last entry is the
 * current one. A position stores the version it was opened under in one byte, and 0 is never valid.
 */
export function readProofVersions(file) {
  const name = path.basename(file);
  if (!fs.existsSync(file)) throw new Error(`${name} is missing`);
  const all = rd(file);
  if (!Array.isArray(all) || all.length === 0 || all.length > 255) throw new Error(`${name}: expected 1 to 255 entries`);
  all.forEach((e, i) => {
    if (e?.version !== i + 1) throw new Error(`${name}: entry ${i + 1} must have version ${i + 1}`);
    if (typeof e.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(e.sha256)) throw new Error(`${name}: version ${e.version} has no sha256`);
    if (typeof e.note !== 'string' || e.note.trim() === '') throw new Error(`${name}: version ${e.version} has no note`);
  });
  return all;
}

/** The entry the keys in `vkeys` are released under: the last one, which must name exactly these keys. */
export function currentProofVersion(vkeys, file) {
  const last = readProofVersions(file).at(-1);
  if (vkeySetHash(vkeys) !== last.sha256) {
    throw new Error(`${path.basename(file)}: the verifying keys are not those of version ${last.version}. New keys need a new `
      + 'proof version, which makes every open position outdated: node scripts/new-proof-version.mjs "<what changed>"');
  }
  return last;
}

/**
 * Appends an entry for the keys now in spec/vkeys and returns it. Keys that already have an entry are refused unless
 * `sameKeys` says it is meant (the public input encoding changed): a second number for them would make every open
 * position outdated for nothing.
 */
export function addProofVersion(root, note, { sameKeys = false } = {}) {
  if (typeof note !== 'string' || note.trim() === '') throw new Error('a note saying what changed is required');
  const p = paths(root);
  const all = readProofVersions(p.proofVersions);
  const entry = { version: all.length + 1, sha256: vkeySetHash(p.vkeys), note };
  const earlier = all.find((e) => e.sha256 === entry.sha256);
  if (earlier && !sameKeys) {
    throw new Error(`these keys are already version ${earlier.version} and need no new one. If the public input encoding `
      + 'changed under the same keys, pass --same-keys');
  }
  if (entry.version > 255) throw new Error('proof versions are used up: the program stores one byte');
  fs.writeFileSync(p.proofVersions, JSON.stringify([...all, entry], null, 2) + '\n');
  return entry;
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
