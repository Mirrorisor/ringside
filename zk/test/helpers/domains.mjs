// Commitments made with the wrong tag or salt, for the circuit tests.
import fs from 'node:fs';
import { loadParams, hash } from '../../spec/poseidon-ref.mjs';
import { domainValue } from '../../spec/domains.mjs';

const params = loadParams(JSON.parse(fs.readFileSync(new URL('../../spec/poseidon-bls12381.json', import.meta.url), 'utf8')));

/** The commitment of an opening under a registry name, or untagged for null. */
export const commitmentUnder = (name, { ownerSecret, side, N, salt }) =>
  hash([ownerSecret, side, N, salt], params, name === null ? 0n : domainValue(name));

export const WRONG_DOMAINS = ['ringside/zk/possecret/v1', 'ringside/zk/nullifier/v1', null];

/** The salt the client derived from the position secret alone, before salts became independent of it. */
export const oldSalt = (posSecret) => hash([posSecret, 1n], params, 0n);
