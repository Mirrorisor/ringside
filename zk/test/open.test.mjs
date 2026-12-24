import test from 'node:test';
import assert from 'node:assert/strict';
import { load } from './helpers/tester.mjs';
import { commitmentUnder, oldSalt, WRONG_DOMAINS } from './helpers/domains.mjs';
import { commitment, openOk } from '../spec/math.mjs';

const Q = 1n << 64n;
const fails = async (c, input) => {
  await assert.rejects(async () => { const w = await c.calculateWitness(input, true); await c.checkConstraints(w); });
};
const passes = async (c, input) => {
  const w = await c.calculateWitness(input, true);
  await c.checkConstraints(w);
  return w;
};
const ORDER = ['commitment', 'C', 'bandLo', 'bandHi', 'lo', 'hi', 'Fmax', 'maintBps', 'maxLev', 'maxNotional',
  'accountHi', 'accountLo', 'ownerHi', 'ownerLo', 'seq', 'paramsVersion'];

const mk = (o = {}) => {
  const p = {
    ownerSecret: 12345n, side: 0n, N: 3_000_000n, salt: 777n,
    C: 1_000_000n, bandLo: Q * 95n / 100n, bandHi: Q * 105n / 100n, lo: Q * 90n / 100n, hi: Q * 110n / 100n,
    Fmax: 10n ** 9n, maintBps: 500n, maxLev: 5n, maxNotional: 10_000_000_000n,
    accountHi: 1n, accountLo: 2n, ownerHi: 3n, ownerLo: 4n, seq: 5n, paramsVersion: 6n, ...o,
  };
  if (!('commitment' in o)) p.commitment = commitment(p);
  return p;
};
const spec = (p) => openOk(p);

test('accepts a 3x long that openOk accepts', async () => {
  const c = await load('../../circuits/open.circom');
  const p = mk();
  assert.equal(spec(p), true);
  const w = await passes(c, p);
  ORDER.forEach((k, i) => assert.equal(w[1 + i], p[k], `public signal ${k}`));
});
test('accepts a short', async () => {
  const c = await load('../../circuits/open.circom');
  const p = mk({ side: 1n });
  assert.equal(spec(p), true);
  await passes(c, p);
});
test('rejects leverage above maxLev', async () => {
  const c = await load('../../circuits/open.circom');
  const p = mk({ N: 5_000_001n });
  assert.equal(spec(p), false);
  await fails(c, p);
  await fails(c, mk({ maxLev: 101n, N: 101_000_000n, C: 1_000_000n, maxNotional: 1n << 40n }));
});
test('rejects N > maxNotional', async () => {
  const c = await load('../../circuits/open.circom');
  const p = mk({ maxNotional: 2_999_999n });
  assert.equal(spec(p), false);
  await fails(c, p);
});
test('rejects when unhealthy at range low for a long (corner E=bandHi, m=lo)', async () => {
  const c = await load('../../circuits/open.circom');
  // 3x long, 15% maint: an 80% low mark against a 105% entry is unhealthy.
  const p = mk({ maintBps: 1500n, lo: Q * 80n / 100n });
  assert.equal(spec(p), false);
  await fails(c, p);
  // only the low-mark corner is at fault: raising lo makes the same position pass
  const q = { ...p, lo: Q * 95n / 100n };
  q.commitment = commitment(q);
  assert.equal(spec(q), true);
  await passes(c, q);
});
test('rejects wrong commitment', async () => {
  const c = await load('../../circuits/open.circom');
  await fails(c, mk({ commitment: commitment(mk()) + 1n }));
  await fails(c, { ...mk(), salt: 778n });
});
test('rejects N = 0', async () => {
  const c = await load('../../circuits/open.circom');
  const p = mk({ N: 0n });
  assert.equal(spec(p), false);
  await fails(c, p);
});
test('rejects field-wrapping inputs (N = 2^48, bandHi = 2^96)', async () => {
  const c = await load('../../circuits/open.circom');
  await fails(c, mk({ N: 1n << 48n, C: (1n << 48n) - 1n, maxLev: 100n, maxNotional: (1n << 48n) - 1n }));
  await fails(c, mk({ bandHi: 1n << 96n }));
  await fails(c, mk({ C: 1n << 48n }));
  await fails(c, mk({ maxNotional: 1n << 48n }));
  await fails(c, mk({ side: 2n }));
});

function rng(seed) {
  let s = BigInt(seed);
  return (n) => { // uniform-ish in [0,n)
    s = (s * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
    let r = s >> 11n;
    s = (s * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
    r = (r << 53n) | (s >> 11n);
    return r % n;
  };
}
test('property: 200 random cases agree with spec.openOk', async () => {
  const c = await load('../../circuits/open.circom');
  const r = rng(42);
  let acc = 0, rej = 0;
  for (let i = 0; i < 200; i++) {
    const C = 1_000_000n * (1n + r(10n));
    const maxLev = 1n + r(10n);
    const N = r(4n) === 0n ? r(C * maxLev * 2n + 1n) : 1n + r(C * maxLev);
    const mid = Q * (50n + r(100n)) / 100n;
    const bw = 1n + r(10n), rw = bw + r(25n);
    const p = mk({
      C, N, side: r(2n), maxLev, maxNotional: r(5n) === 0n ? N - r(2n) : 1n << 40n,
      bandLo: mid * (100n - bw) / 100n, bandHi: mid * (100n + bw) / 100n,
      lo: mid * (100n - rw) / 100n, hi: mid * (100n + rw) / 100n,
      Fmax: r(10n ** 10n), maintBps: 100n + r(2000n),
    });
    const ok = spec(p);
    ok ? acc++ : rej++;
    await (ok ? passes : fails)(c, p);
  }
  assert.ok(acc >= 20 && rej >= 20, `balanced: ${acc}/${rej}`);
});

test('a commitment made under another domain fails', async () => {
  const c = await load('../../circuits/open.circom');
  const p = mk();
  await passes(c, { ...p, commitment: commitmentUnder('ringside/zk/commit/v1', p) });
  for (const name of WRONG_DOMAINS) {
    await fails(c, { ...p, commitment: commitmentUnder(name, p) });
  }
});
test('a wrong salt fails', async () => {
  const c = await load('../../circuits/open.circom');
  const p = mk();
  for (const salt of [p.salt + 1n, p.salt - 1n, oldSalt(p.ownerSecret)]) await fails(c, { ...p, salt });
});
