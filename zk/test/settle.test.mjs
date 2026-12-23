import test from 'node:test';
import assert from 'node:assert/strict';
import { load } from './helpers/tester.mjs';
import { commitmentUnder, oldSalt, WRONG_DOMAINS } from './helpers/domains.mjs';
import { commitment, payout } from '../spec/math.mjs';

const Q = 1n << 64n;
const fails = async (c, input) => {
  await assert.rejects(async () => { const w = await c.calculateWitness(input, true); await c.checkConstraints(w); });
};
const passes = async (c, input) => {
  const w = await c.calculateWitness(input, true);
  await c.checkConstraints(w);
  return w;
};
const ORDER = ['commitment', 'C', 'E', 'M', 'Isnap', 'Iclose', 'P', 'maxPayoutMult',
  'accountHi', 'accountLo', 'ownerHi', 'ownerLo', 'destHi', 'destLo', 'seq', 'paramsVersion'];
const PATH = '../../circuits/settle.circom';

// mk fills P from the spec unless overridden.
const mk = (o = {}) => {
  const p = {
    ownerSecret: 12345n, side: 0n, N: 3_000_000n, salt: 777n,
    C: 1_000_000n, E: Q, M: Q * 110n / 100n, Isnap: 1_000_000_000n, Iclose: 1_000_000_000n + 10n ** 9n,
    maxPayoutMult: 5n,
    accountHi: 1n, accountLo: 2n, ownerHi: 3n, ownerLo: 4n, destHi: 7n, destLo: 8n, seq: 5n, paramsVersion: 6n, ...o,
  };
  if (!('commitment' in o)) p.commitment = commitment(p);
  if (!('P' in o)) p.P = payout(p);
  return p;
};

test('accepts the exact spec.payout for a winning long', async () => {
  const c = await load(PATH);
  const p = mk();
  assert.ok(p.P > p.C, 'winning long');
  const w = await passes(c, p);
  ORDER.forEach((k, i) => assert.equal(w[1 + i], p[k], `public signal ${k}`));
});
test('accepts a winning short and a losing short/long', async () => {
  const c = await load(PATH);
  for (const o of [{ side: 1n, M: Q * 90n / 100n }, { side: 1n }, { side: 0n, M: Q * 95n / 100n }]) {
    await passes(c, mk(o));
  }
});
test('rejects P + 1 and P - 1 (floor is exact)', async () => {
  const c = await load(PATH);
  const p = mk();
  await fails(c, { ...p, P: p.P + 1n });
  await fails(c, { ...p, P: p.P - 1n });
});
test('accepts P = 0 for a deep loss and rejects P = 1 there', async () => {
  const c = await load(PATH);
  const p = mk({ M: Q * 50n / 100n });
  assert.equal(p.P, 0n);
  await passes(c, p);
  await fails(c, { ...p, P: 1n });
});
test('rejects P above C*maxPayoutMult; cap equals spec when floored value exceeds it', async () => {
  const c = await load(PATH);
  const p = mk({ M: Q * 300n / 100n });
  assert.equal(p.P, p.C * p.maxPayoutMult);
  await passes(c, p);
  await fails(c, { ...p, P: p.P + 1n });
  await fails(c, { ...p, P: p.P - 1n });
});
test('rejects Iclose < Isnap', async () => {
  const c = await load(PATH);
  await fails(c, mk({ Iclose: 999_999_999n, P: 1n }));
  await fails(c, mk({ Isnap: 5n, Iclose: 0n, P: 1n }));
});
test('rejects wrong commitment and bound violations', async () => {
  const c = await load(PATH);
  const base = mk();
  await fails(c, { ...base, commitment: base.commitment + 1n });
  await fails(c, { ...base, salt: 778n });
  await fails(c, mk({ N: 0n, P: 1n }));
  await fails(c, mk({ N: 1n << 48n }));
  await fails(c, mk({ side: 2n, P: 1n }));
  await fails(c, mk({ C: 1n << 48n }));
  await fails(c, mk({ E: 0n, P: 0n }));
  await fails(c, mk({ M: 0n, P: 0n }));
  await fails(c, mk({ M: 1n << 96n, P: 0n }));
  await fails(c, mk({ E: 1n << 96n, P: 0n }));
  await fails(c, mk({ Iclose: 1n << 80n, P: 0n }));
  await fails(c, mk({ maxPayoutMult: 1n << 16n }));
  await fails(c, { ...base, P: 1n << 64n });
});
test('extreme in-range values never give a bogus pass', async () => {
  const c = await load(PATH);
  const big = (1n << 96n) - 1n;
  for (const o of [
    { N: (1n << 48n) - 1n, E: 1n, M: big, C: (1n << 48n) - 1n, maxPayoutMult: (1n << 16n) - 1n },
    { N: (1n << 48n) - 1n, E: big, M: 1n, C: 0n, Iclose: (1n << 80n) - 1n, Isnap: 0n },
    { N: 1n, E: 1n, M: big, C: 1n, maxPayoutMult: 3n, side: 1n },
    { N: (1n << 48n) - 1n, E: 1n, M: big, C: (1n << 48n) - 1n, maxPayoutMult: 0n },
  ]) {
    const p = mk(o);
    await passes(c, p);
    if (p.P > 0n) await fails(c, { ...p, P: p.P - 1n });
    await fails(c, { ...p, P: p.P + 1n });
  }
});
test('binding fields (dest, seq, paramsVersion) do not affect the payout', async () => {
  const c = await load(PATH);
  await passes(c, mk({ destHi: 99n, destLo: 98n, seq: 1n, paramsVersion: 1n }));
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
test('property: 200 random cases, only spec.payout passes', async () => {
  const c = await load(PATH);
  const r = rng(11);
  let zero = 0, cap = 0, mid = 0;
  for (let i = 0; i < 200; i++) {
    const C = 1_000_000n * (1n + r(10n));
    const N = 1n + r(C * 6n);
    const E = Q * (50n + r(100n)) / 100n;
    const kind = r(4n);
    const M = kind === 0n ? E * (1n + r(30n)) / 100n          // deep move down
      : kind === 1n ? E * (200n + r(800n)) / 100n             // big move up
      : E * (60n + r(100n)) / 100n;
    const Isnap = r(10n ** 12n);
    const Iclose = Isnap + r(kind === 3n ? 10n ** 12n : 10n ** 10n);
    const p = mk({ C, N, E, M, Isnap, Iclose, side: r(2n), maxPayoutMult: 1n + r(6n), ownerSecret: r(10n ** 18n), salt: r(10n ** 18n) });
    if (p.P === 0n) zero++; else if (p.P === p.C * p.maxPayoutMult) cap++; else mid++;
    await passes(c, p);
    await fails(c, { ...p, P: p.P + 1n });
    if (p.P >= 1n) await fails(c, { ...p, P: p.P - 1n });
  }
  assert.ok(zero >= 10 && cap >= 10 && mid >= 10, `coverage zero/cap/mid ${zero}/${cap}/${mid}`);
});

test('a commitment made under another domain fails', async () => {
  const c = await load(PATH);
  const p = mk();
  await passes(c, { ...p, commitment: commitmentUnder('ringside/zk/commit/v1', p) });
  for (const name of WRONG_DOMAINS) {
    await fails(c, { ...p, commitment: commitmentUnder(name, p) });
  }
});
test('a wrong salt fails', async () => {
  const c = await load(PATH);
  const p = mk();
  for (const salt of [p.salt + 1n, p.salt - 1n, oldSalt(p.ownerSecret)]) await fails(c, { ...p, salt });
});
