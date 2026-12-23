import test from 'node:test';
import assert from 'node:assert/strict';
import { load } from './helpers/tester.mjs';
import { commitmentUnder, oldSalt, WRONG_DOMAINS } from './helpers/domains.mjs';
import { commitment, healthyOverRange } from '../spec/math.mjs';

const Q = 1n << 64n;
const fails = async (c, input) => {
  await assert.rejects(async () => { const w = await c.calculateWitness(input, true); await c.checkConstraints(w); });
};
const passes = async (c, input) => {
  const w = await c.calculateWitness(input, true);
  await c.checkConstraints(w);
  return w;
};
const ORDER = ['commitment', 'C', 'E', 'Isnap', 'Inow', 'Fmax', 'lo', 'hi', 'maintBps',
  'accountHi', 'accountLo', 'ownerHi', 'ownerLo', 'seq', 'paramsVersion'];

const mk = (o = {}) => {
  const p = {
    ownerSecret: 12345n, side: 0n, N: 3_000_000n, salt: 777n,
    C: 1_000_000n, E: Q, Isnap: 1_000_000_000n, Inow: 1_000_000_000n, Fmax: 10n ** 9n,
    lo: Q * 85n / 100n, hi: Q * 115n / 100n, maintBps: 500n,
    accountHi: 1n, accountLo: 2n, ownerHi: 3n, ownerLo: 4n, seq: 5n, paramsVersion: 6n, ...o,
  };
  if (!('commitment' in o)) p.commitment = commitment(p);
  return p;
};
const spec = (p) => healthyOverRange(p);

test('accepts a healthy position over a +-15% range', async () => {
  const c = await load('../../circuits/refresh.circom');
  const p = mk();
  assert.equal(spec(p), true);
  const w = await passes(c, p);
  ORDER.forEach((k, i) => assert.equal(w[1 + i], p[k], `public signal ${k}`));
});
test('rejects when funding since open makes it unhealthy', async () => {
  const c = await load('../../circuits/refresh.circom');
  assert.equal(spec(mk()), true);
  // 3x long: 0.2 of notional-scaled index growth (N*dI/1e12 = 0.9 C) leaves no margin.
  const p = mk({ Inow: 1_000_000_000n + 3n * 10n ** 11n });
  assert.equal(spec(p), false);
  await fails(c, p);
});
test('rejects Inow < Isnap', async () => {
  const c = await load('../../circuits/refresh.circom');
  const p = mk({ Inow: 999_999_999n });
  await fails(c, p);
  // would wrap to a huge dI otherwise; also a zero Inow with large Isnap
  await fails(c, mk({ Isnap: 5n, Inow: 0n }));
});
test('rejects lo > hi', async () => {
  const c = await load('../../circuits/refresh.circom');
  await fails(c, mk({ lo: Q * 110n / 100n, hi: Q * 90n / 100n }));
});
test('rejects a range healthy at lo but not hi for a short', async () => {
  const c = await load('../../circuits/refresh.circom');
  const p = mk({ side: 1n, lo: Q * 85n / 100n, hi: Q * 140n / 100n });
  assert.equal(spec(p), false);
  await fails(c, p);
  const ok = mk({ side: 1n, lo: Q * 85n / 100n, hi: Q * 115n / 100n });
  assert.equal(spec(ok), true);
  await passes(c, ok);
});
test('rejects wrong commitment and bound violations', async () => {
  const c = await load('../../circuits/refresh.circom');
  await fails(c, mk({ commitment: commitment(mk()) + 1n }));
  await fails(c, { ...mk(), salt: 778n });
  await fails(c, mk({ N: 0n }));
  await fails(c, mk({ N: 1n << 48n }));
  await fails(c, mk({ side: 2n }));
  await fails(c, mk({ C: 1n << 48n }));
  await fails(c, mk({ E: 0n }));
  await fails(c, mk({ hi: 1n << 96n }));
  await fails(c, mk({ Inow: 1n << 80n }));
  await fails(c, mk({ Fmax: 1n << 80n }));
});

function rng(seed) {
  let s = BigInt(seed);
  return (n) => {
    s = (s * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
    let r = s >> 11n;
    s = (s * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
    r = (r << 53n) | (s >> 11n);
    return r % n;
  };
}
test('property: 200 random cases agree with spec.healthyOverRange', async () => {
  const c = await load('../../circuits/refresh.circom');
  const r = rng(7);
  let acc = 0, rej = 0;
  for (let i = 0; i < 200; i++) {
    const C = 1_000_000n * (1n + r(10n));
    const N = 1n + r(C * 6n);
    const E = Q * (50n + r(100n)) / 100n;
    const rw = 1n + r(40n);
    const Isnap = r(10n ** 12n);
    const Inow = Isnap + r(10n ** 11n);
    const p = mk({
      C, N, E, side: r(2n), Isnap, Inow,
      lo: E * (100n - rw) / 100n, hi: E * (100n + rw) / 100n,
      Fmax: r(10n ** 10n), maintBps: 100n + r(2000n),
    });
    const ok = spec(p);
    ok ? acc++ : rej++;
    await (ok ? passes : fails)(c, p);
  }
  assert.ok(acc >= 20 && rej >= 20, `balanced: ${acc}/${rej}`);
});

test('a commitment made under another domain fails', async () => {
  const c = await load('../../circuits/refresh.circom');
  const p = mk();
  await passes(c, { ...p, commitment: commitmentUnder('ringside/zk/commit/v1', p) });
  for (const name of WRONG_DOMAINS) {
    await fails(c, { ...p, commitment: commitmentUnder(name, p) });
  }
});
test('a wrong salt fails', async () => {
  const c = await load('../../circuits/refresh.circom');
  const p = mk();
  for (const salt of [p.salt + 1n, p.salt - 1n, oldSalt(p.ownerSecret)]) await fails(c, { ...p, salt });
});
