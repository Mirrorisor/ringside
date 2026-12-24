// The Poseidon domain registry (spec/domains.json): one name per purpose, one arity per name, the value derived from
// the name, and every production hash tagged from it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DOMAINS, SHA256_DOMAINS, checkRegistry, domainValue, lookupDomain } from '../spec/domains.mjs';
import { poseidon } from '../spec/poseidon.mjs';
import { hash, loadParams } from '../spec/poseidon-ref.mjs';
import { CURVES } from '../spec/curve.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BLS = loadParams(JSON.parse(fs.readFileSync(path.join(root, 'spec/poseidon-bls12381.json'), 'utf8')));

// Pinned by hand: a change to any of these changes every commitment or secret made under it.
const FROZEN = [
  ['ringside/zk/possecret/v1', 3, 'used', 0x72696e67736964652f7a6b2f706f737365637265742f7631n],
  ['ringside/zk/commit/v1', 4, 'used', 0x72696e67736964652f7a6b2f636f6d6d69742f7631n],
  ['ringside/zk/nullifier/v1', 2, 'reserved', 0x72696e67736964652f7a6b2f6e756c6c69666965722f7631n],
  ['ringside/zk/approvedleaf/v1', 1, 'reserved', 0x72696e67736964652f7a6b2f617070726f7665646c6561662f7631n],
  ['ringside/zk/approvednode/v1', 2, 'reserved', 0x72696e67736964652f7a6b2f617070726f7665646e6f64652f7631n],
];

test('registry holds the frozen names, arities and values', () => {
  assert.deepEqual(DOMAINS.map((d) => [d.name, d.arity, d.status, domainValue(d.name)]), FROZEN);
});

test('registry is well formed', () => {
  checkRegistry(DOMAINS);
  assert.equal(new Set(DOMAINS.map((d) => d.name)).size, DOMAINS.length, 'names are unique');
  const values = DOMAINS.map((d) => domainValue(d.name));
  assert.equal(new Set(values).size, DOMAINS.length, 'values are distinct');
  for (const v of values) assert.ok(v > 0n && v < 1n << 248n && v < CURVES.bls12381.r);
});

test('checkRegistry refuses a shared name, a bad name, a bad arity or status', () => {
  const ok = { name: 'ringside/zk/a/v1', arity: 2, status: 'used' };
  const bad = [
    [[ok, { ...ok }], /twice/],
    [[ok, { ...ok, arity: 3 }], /twice/], // one name, two arities
    [[{ ...ok, name: 'other/zk/a/v1' }], /name/],
    [[{ ...ok, name: `ringside/zk/${'x'.repeat(20)}` }], /name/], // 32 bytes
    [[{ ...ok, name: 'ringside/zk/é/v1' }], /name/],
    [[{ ...ok, arity: 0 }], /arity/],
    [[{ ...ok, arity: 5 }], /arity/],
    [[{ ...ok, status: 'maybe' }], /status/],
  ];
  for (const [list, why] of bad) assert.throws(() => checkRegistry(list), why, JSON.stringify(list));
});

test('a name is used only with its own arity, and unknown names are refused', () => {
  for (const { name, arity } of DOMAINS) {
    const inputs = Array.from({ length: arity }, (_, i) => BigInt(i + 1));
    assert.equal(lookupDomain(name, arity), domainValue(name));
    assert.equal(poseidon(name, inputs), hash(inputs, BLS, domainValue(name)));
    assert.throws(() => poseidon(name, inputs.slice(1)), /takes/);
    assert.throws(() => poseidon(name, [...inputs, 9n]), /takes/);
  }
  assert.throws(() => poseidon('ringside/zk/nothing/v1', [1n]), /unknown domain/);
});

test('every name gives a result different from the untagged form and from every other name', () => {
  for (let n = 1; n <= 4; n++) {
    const inputs = Array.from({ length: n }, (_, i) => BigInt(i + 1));
    const outs = [0n, ...DOMAINS.map((d) => domainValue(d.name))].map((tag) => hash(inputs, BLS, tag));
    assert.equal(new Set(outs).size, DOMAINS.length + 1, `${n} inputs`);
  }
});

test('the spec hash requires a domain inside the field', () => {
  assert.throws(() => hash([1n], BLS), /domain/);
  assert.throws(() => hash([1n], BLS, -1n), /domain/);
  assert.throws(() => hash([1n], BLS, CURVES.bls12381.r), /domain/);
});

test('every production PoseidonRef takes a registry constant of its own arity', () => {
  const files = fs.readdirSync(path.join(root, 'circuits'), { recursive: true }).filter((f) => f.endsWith('.circom'));
  const constant = (name) => `DOMAIN_${name.split('/')[2].toUpperCase()}`; // v1 names only today
  let uses = 0;
  for (const f of files) {
    const src = fs.readFileSync(path.join(root, 'circuits', f), 'utf8').replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(src, /circomlib\/circuits\/poseidon/, f);
    for (const m of src.matchAll(/(template\s+)?\bPoseidonRef\s*\(([^;]*?)\)\s*[;{]/g)) {
      if (m[1]) continue; // the definition
      uses++;
      const [, arity, domain] = m[2].match(/^\s*(\d+)\s*,\s*(\w+)\(\)\s*$/) ?? [];
      assert.ok(domain, `${f}: PoseidonRef(${m[2]}) does not name a registry constant`);
      const entry = DOMAINS.find((d) => constant(d.name) === domain);
      assert.ok(entry, `${f}: ${domain} is not in the registry`);
      assert.equal(Number(arity), entry.arity, `${f}: ${domain}`);
    }
  }
  assert.equal(uses, 1, 'Commit is the only hash in the circuits');
});

// SHA-256 tags (sealed exits): the name's ASCII bytes start the preimage. They share the registry, and so the name space,
// with the Poseidon tags, but are not Poseidon tags.
test('sha256 tags are frozen, listed apart, and unusable as Poseidon tags', () => {
  assert.deepEqual(SHA256_DOMAINS.map((d) => [d.name, d.arity, d.status]),
    [['ringside/zk/exitleaf/v1', 4, 'reserved'], ['ringside/zk/exitcommit/v1', 2, 'reserved']]);
  checkRegistry([...DOMAINS, ...SHA256_DOMAINS]);
  const circom = fs.readFileSync(path.join(root, 'circuits/lib/domains.circom'), 'utf8');
  for (const { name, arity } of SHA256_DOMAINS) {
    assert.ok(!DOMAINS.some((d) => d.name === name) && !circom.includes(name), name);
    assert.throws(() => lookupDomain(name, arity), /unknown domain/, name);
  }
  assert.throws(() => checkRegistry([{ name: 'ringside/zk/a/v1', arity: 2, status: 'used', hash: 'md5' }]), /hash/);
});
