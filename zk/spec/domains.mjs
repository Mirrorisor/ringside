// Poseidon domain tags. spec/domains.json is the registry: one name per purpose and one arity per name, for ever (a
// changed meaning gets a new name, such as /v2). A name's tag is its ASCII bytes read as a big-endian integer; it goes
// in the capacity element, state[0]. Tag 0 is for the reference vectors and the verifier test sample only.
// A name marked "hash": "sha256" is not a Poseidon tag: its ASCII bytes start a SHA-256 preimage, and no circuit gets it.
// scripts/make-poseidon.mjs writes the same values for the circuits and the client.
import fs from 'node:fs';

const PREFIX = 'ringside/zk/';
const STATUSES = ['used', 'reserved'];

/** Throws unless every name is used once, is 1 to 31 printable ASCII bytes under the prefix, and has one arity. */
export function checkRegistry(list) {
  const seen = new Set();
  for (const { name, arity, status, hash } of list) {
    if (typeof name !== 'string' || !/^[\x21-\x7e]{1,31}$/.test(name) || !name.startsWith(PREFIX)) {
      throw new Error(`domains: bad name ${name}`);
    }
    if (seen.has(name)) throw new Error(`domains: ${name} is listed twice`);
    seen.add(name);
    if (!Number.isInteger(arity) || arity < 1 || arity > 4) throw new Error(`domains: ${name}: bad arity ${arity}`);
    if (!STATUSES.includes(status)) throw new Error(`domains: ${name}: bad status ${status}`);
    if (hash !== undefined && hash !== 'sha256') throw new Error(`domains: ${name}: bad hash ${hash}`);
  }
}

const REGISTRY = JSON.parse(fs.readFileSync(new URL('./domains.json', import.meta.url), 'utf8'));
checkRegistry(REGISTRY);
/** The Poseidon tags, and the SHA-256 ones: one registry, so no name serves both. */
export const DOMAINS = REGISTRY.filter((d) => !d.hash);
export const SHA256_DOMAINS = REGISTRY.filter((d) => d.hash === 'sha256');

export const domainValue = (name) => BigInt('0x' + Buffer.from(name, 'ascii').toString('hex'));

/** The tag for `name`, refusing a name that is not in the registry or a different number of inputs. */
export function lookupDomain(name, arity) {
  const entry = DOMAINS.find((d) => d.name === name);
  if (!entry) throw new Error(`poseidon: unknown domain ${name}`);
  if (entry.arity !== arity) throw new Error(`poseidon: ${name} takes ${entry.arity} inputs, not ${arity}`);
  return domainValue(name);
}
