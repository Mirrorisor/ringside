// AUDIT: edge-value differential fuzz. For open/refresh/settle, every accepted witness must satisfy the
// bounded spec (circuit domain bounds + math.mjs), and every in-domain spec-true input must be accepted.
// Values include 0, 1, 2^k-1, 2^k, p-1, p-2^k and random. Run: cd zk && node --test test/audit/domain_fuzz.audit.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { load, FIELD } from '../helpers/tester.mjs';
import { commitment, openOk, healthyOverRange, payout } from '../../spec/math.mjs';

let seed = 0xabcdefn;
const rnd = (b) => { const bits = BigInt(b); let r = 0n;
  for (let i = 0n; i < bits; i += 31n) { seed = (seed * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n); r = (r << 31n) | (seed >> 33n); }
  return r & ((1n << bits) - 1n); };
const pick = (a) => a[Number(rnd(16)) % a.length];
const Q = 1n << 64n;
const vals = (k, typical) => (rnd(8) < 215n ? typical : [0n, 1n, (1n << k) - 1n, 1n << k, FIELD - 1n, FIELD - (1n << k), rnd(k), ...typical]);
const lt = (x, k) => x >= 0n && x < (1n << k);
const accepts = async (c, input) => { try { await c.checkConstraints(await c.calculateWitness(input, true)); return true; } catch { return false; } };
const fresh = (o) => { o.commitment = commitment(o); return o; };
const base = { ownerSecret: 12345n, salt: 777n, accountHi: 1n, accountLo: 2n, ownerHi: 3n, ownerLo: 4n, seq: 5n, paramsVersion: 6n };

test('open: circuit accepts iff bounded openOk', async () => {
  const c = await load('../../circuits/open.circom');
  const bad = [];
  for (let i = 0; i < 1500; i++) {
    const typ = { C: [1_000_000n], N: [3_000_000n, 5_000_000n, 5_000_001n] };
    const p = fresh({ ...base,
      side: (rnd(8) < 240n ? rnd(1) : pick([2n, FIELD - 1n])),
      N: pick(vals(48n, [rnd(23) + 1n, 3_000_000n + rnd(22), 5_000_000n])), C: pick(vals(48n, typ.C.concat(typ.C, typ.C))),
      bandLo: pick(vals(96n, [Q * 95n / 100n, Q * 95n / 100n])), bandHi: pick(vals(96n, [Q * 105n / 100n, Q * 105n / 100n])),
      lo: pick(vals(96n, [Q * 90n / 100n, Q * 90n / 100n])), hi: pick(vals(96n, [Q * 110n / 100n, Q * 110n / 100n])),
      Fmax: pick(vals(80n, [10n ** 9n, 10n ** 9n])), maintBps: pick(vals(14n, [500n, 500n])),
      maxLev: (rnd(8) < 215n ? pick([5n, 10n, 100n]) : pick([0n, 1n, 100n, 101n, 127n, 128n, FIELD - 1n])), maxNotional: pick(vals(48n, [10n ** 10n, 10n ** 10n])) });
    const inDom = (p.side === 0n || p.side === 1n) && lt(p.N, 48n) && lt(p.C, 48n) && p.bandLo >= 1n && lt(p.bandLo, 96n)
      && p.bandHi >= 1n && lt(p.bandHi, 96n) && p.lo >= 1n && lt(p.lo, 96n) && p.hi >= 1n && lt(p.hi, 96n)
      && lt(p.Fmax, 80n) && lt(p.maintBps, 14n) && p.maxLev <= 100n && lt(p.maxNotional, 48n);
    const want = inDom && openOk(p);
    const got = await accepts(c, p);
    if (want) globalThis.__acc = (globalThis.__acc ?? 0) + 1; if (got !== want) bad.push({ i, got, want, ...p });
  }
  console.log("accepted-in-domain", globalThis.__acc); globalThis.__acc = 0;
  assert.deepEqual(bad, []);
});

test('refresh: circuit accepts iff bounded healthyOverRange', async () => {
  const c = await load('../../circuits/refresh.circom');
  const bad = [];
  for (let i = 0; i < 1500; i++) {
    const Isnap = pick(vals(80n, [10n ** 9n, 10n ** 9n]));
    const p = fresh({ ...base,
      side: (rnd(8) < 240n ? rnd(1) : pick([2n, FIELD - 1n])),
      N: pick(vals(48n, [rnd(25) + 1n, 3_000_000n])), C: pick(vals(48n, [1_000_000n, 1_000_000n])),
      E: pick(vals(96n, [Q, Q])), Isnap, Inow: pick([Isnap, Isnap + 1n, Isnap + 10n ** 9n, Isnap - 1n, (1n << 80n) - 1n, 1n << 80n, FIELD - 1n]),
      Fmax: pick(vals(80n, [10n ** 9n, 10n ** 9n])), lo: pick(vals(96n, [Q * 85n / 100n, Q * 85n / 100n])),
      hi: pick(vals(96n, [Q * 115n / 100n, Q * 115n / 100n])), maintBps: pick(vals(14n, [500n, 500n])) });
    const inDom = (p.side === 0n || p.side === 1n) && p.N >= 1n && lt(p.N, 48n) && lt(p.C, 48n) && p.E >= 1n && lt(p.E, 96n)
      && lt(p.Isnap, 80n) && lt(p.Inow, 80n) && p.Inow >= p.Isnap && lt(p.Fmax, 80n) && p.lo >= 1n && lt(p.lo, 96n)
      && lt(p.hi, 96n) && p.lo <= p.hi && lt(p.maintBps, 14n);
    const want = inDom && healthyOverRange(p);
    const got = await accepts(c, p);
    if (want) globalThis.__acc = (globalThis.__acc ?? 0) + 1; if (got !== want) bad.push({ i, got, want, ...p });
  }
  console.log("accepted-in-domain", globalThis.__acc); globalThis.__acc = 0;
  assert.deepEqual(bad, []);
});

test('settle: accepted P is exactly spec.payout, in-domain always provable', async () => {
  const c = await load('../../circuits/settle.circom');
  const bad = [];
  for (let i = 0; i < 1500; i++) {
    const Isnap = pick(vals(80n, [10n ** 9n, 10n ** 9n]));
    const p = fresh({ ...base, destHi: 9n, destLo: 10n,
      side: (rnd(8) < 240n ? rnd(1) : pick([2n, FIELD - 1n])),
      N: pick(vals(48n, [rnd(25) + 1n, 3_000_000n])), C: pick(vals(48n, [1_000_000n, 1_000_000n])),
      E: pick(vals(96n, [Q, Q])), M: pick(vals(96n, [Q * 110n / 100n, Q * 90n / 100n, Q * 300n / 100n])),
      Isnap, Iclose: pick([Isnap, Isnap + 1n, Isnap + 10n ** 9n, Isnap - 1n, (1n << 80n) - 1n, 1n << 80n, FIELD - 1n]),
      maxPayoutMult: pick(vals(16n, [5n, 5n])) });
    const inDom = (p.side === 0n || p.side === 1n) && p.N >= 1n && lt(p.N, 48n) && lt(p.C, 48n) && p.E >= 1n && lt(p.E, 96n)
      && p.M >= 1n && lt(p.M, 96n) && lt(p.Isnap, 80n) && lt(p.Iclose, 80n) && p.Iclose >= p.Isnap && lt(p.maxPayoutMult, 16n);
    const P0 = inDom ? payout(p) : null;
    for (const P of [P0 ?? 0n, (P0 ?? 0n) + 1n, P0 ? P0 - 1n : 1n, FIELD - 1n]) {
      const got = await accepts(c, { ...p, P });
      const want = inDom && P === P0;
      if (want) globalThis.__acc = (globalThis.__acc ?? 0) + 1; if (got !== want) bad.push({ i, P, P0, got, want, ...p });
    }
  }
  console.log("accepted-in-domain", globalThis.__acc); globalThis.__acc = 0;
  assert.deepEqual(bad, []);
});
