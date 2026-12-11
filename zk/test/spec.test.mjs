import test from 'node:test';
import assert from 'node:assert/strict';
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
