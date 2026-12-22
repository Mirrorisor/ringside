import test from 'node:test';
import assert from 'node:assert/strict';
import { load } from './helpers/tester.mjs';
import { pnlScaled, healthyAt, healthyOverRange, openOk, payout, commitment } from '../spec/math.mjs';
import { splitKey, toBytes32BE } from '../spec/encode.mjs';

test('long gains when mark rises', () => {
  assert.equal(pnlScaled({ side: 0n, N: 1_000_000n, E: 100n, M: 110n }), 10_000_000n);
});
test('short mirrors long', () => {
  assert.equal(pnlScaled({ side: 1n, N: 1_000_000n, E: 100n, M: 110n }), -10_000_000n);
  assert.equal(pnlScaled({ side: 1n, N: 1_000_000n, E: 100n, M: 90n }), 10_000_000n);
});

const base = { side: 0n, N: 1000n, E: 100n, m: 100n, Inow: 0n, Isnap: 0n, Fmax: 0n, maintBps: 1000n };
test('healthy exactly at maintenance boundary', () => {
  assert.equal(healthyAt({ ...base, C: 100n }), true);
  assert.equal(healthyAt({ ...base, C: 99n }), false);
});
test('healthyOverRange checks both ends', () => {
  const p = { ...base, C: 100n };
  assert.equal(healthyOverRange({ ...p, lo: 100n, hi: 100n }), true);
  assert.equal(healthyOverRange({ ...p, lo: 90n, hi: 100n }), false); // long unhealthy at low end
  assert.equal(healthyOverRange({ ...p, lo: 100n, hi: 110n }), true);
  assert.equal(healthyOverRange({ ...p, side: 1n, lo: 100n, hi: 110n }), false); // short at high end
});
test('open rejects leverage above max', () => {
  const p = { side: 0n, C: 100n, bandLo: 100n, bandHi: 100n, lo: 100n, hi: 100n, Fmax: 0n, maintBps: 100n, maxLev: 10n, maxNotional: 10n ** 9n };
  assert.equal(openOk({ ...p, N: 1000n }), true);
  assert.equal(openOk({ ...p, N: 1001n }), false);
  assert.equal(openOk({ ...p, N: 1000n, maxNotional: 999n }), false);
});

const pp = { side: 0n, N: 1_000_000n, C: 100_000_000n, E: 100n, M: 100n, Iclose: 0n, Isnap: 0n, maxPayoutMult: 3n };
test('payout floors at zero', () => {
  assert.equal(payout({ ...pp, N: 1_000_000_000n, M: 1n }), 0n);
});
test('payout capped', () => {
  assert.equal(payout({ ...pp, M: 100_000n }), 300_000_000n);
  assert.equal(payout(pp), 100_000_000n);
});
test('funding reduces payout', () => {
  const d = payout(pp) - payout({ ...pp, Iclose: 10n ** 12n });
  assert.equal(d, 1_000_000n);
});
test('commitment is a deterministic field element', () => {
  const c = commitment({ ownerSecret: 1n, side: 0n, N: 5n, salt: 7n });
  assert.equal(typeof c, 'bigint');
  assert.equal(c, commitment({ ownerSecret: 1n, side: 0n, N: 5n, salt: 7n }));
  assert.notEqual(c, commitment({ ownerSecret: 1n, side: 1n, N: 5n, salt: 7n }));
});
test('splitKey round-trips 32 bytes', () => {
  const k = Uint8Array.from({ length: 32 }, (_, i) => i * 7 + 1);
  const [hi, lo] = splitKey(k);
  assert.equal(hi >> 128n, 0n);
  assert.equal(lo >> 128n, 0n);
  assert.deepEqual(toBytes32BE((hi << 128n) | lo), k);
  assert.equal(hi, BigInt('0x' + Buffer.from(k.slice(0, 16)).toString('hex')));
});

test('openOk refuses values outside the circuit domain, and agrees with the circuit on both sides of each limit', async () => {
  const c = await load('../../circuits/open.circom');
  const accepts = async (p) => {
    const input = { ...p, ownerSecret: 1n, salt: 2n, accountHi: 1n, accountLo: 2n, ownerHi: 3n, ownerLo: 4n, seq: 5n, paramsVersion: 6n };
    // A negative or fractional value has no commitment in the spec; the circuit is then given any one.
    try { input.commitment = commitment(input); } catch { input.commitment = 0n; }
    try { await c.checkConstraints(await c.calculateWitness(input, true)); return true; } catch { return false; }
  };
  const E = 1n << 32n;
  const ok = { side: 0n, N: 1n, C: 1_000_000n, bandLo: E, bandHi: E, lo: E, hi: E, Fmax: 0n, maintBps: 500n, maxLev: 5n, maxNotional: 10n ** 9n };
  const max = (bits) => (1n << bits) - 1n;
  const top = { N: max(48n), C: max(48n), maxLev: 100n, maxNotional: max(48n) };
  const prices = (v) => ({ bandLo: v, bandHi: v, lo: v, hi: v });
  const inside = [
    ok, { ...ok, side: 1n }, { ...ok, ...top }, { ...ok, ...prices(max(96n)) }, { ...ok, ...prices(1n) },
    { ...ok, C: max(48n), Fmax: max(80n) }, { ...ok, maintBps: max(14n) }, { ...ok, maxLev: 100n }, { ...ok, maxNotional: max(48n) },
  ];
  const outside = [
    { ...ok, side: 2n }, { ...ok, side: -1n },
    { ...ok, ...top, N: 1n << 48n, maxNotional: 1n << 48n },
    { ...ok, C: 1n << 48n },
    ...['bandLo', 'bandHi', 'lo', 'hi'].flatMap((k) => [{ ...ok, ...prices(max(96n)), [k]: 1n << 96n }, { ...ok, [k]: 0n }]),
    { ...ok, C: max(48n), Fmax: 1n << 80n }, { ...ok, Fmax: -1n },
    { ...ok, maintBps: 1n << 14n }, { ...ok, maintBps: -1n },
    { ...ok, maxLev: 101n }, { ...ok, maxNotional: 1n << 48n },
  ];
  for (const [want, cases] of [[true, inside], [false, outside]]) {
    for (const p of cases) {
      const show = JSON.stringify(p, (_, v) => (typeof v === 'bigint' ? v.toString() : v));
      assert.equal(openOk(p), want, `openOk ${show}`);
      assert.equal(await accepts(p), want, `circuit ${show}`);
    }
  }
});

test('openOk returns false, not an error, for a maxLev that is not a whole number', () => {
  const p = { side: 0n, N: 1n, C: 100n, bandLo: 100n, bandHi: 100n, lo: 100n, hi: 100n, Fmax: 0n, maintBps: 100n, maxNotional: 10n ** 9n };
  assert.equal(openOk({ ...p, maxLev: 2.5 }), false);
  assert.equal(openOk({ ...p, maxLev: 5 }), true);
});
