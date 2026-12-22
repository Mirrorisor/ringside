import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openOk } from '../spec/math.mjs';
import { nmaxAtOpen, nmaxAtRefresh, liveBound, boundAtRequest } from '../spec/riskbound.mjs';

const P = JSON.parse(readFileSync(new URL('../spec/test-params.json', import.meta.url)));
const big = (s) => BigInt(s);
const ONE = 1n << 64n; // Q64 mark = 1.0
const base = {
  bandLo: big(P.bandLo), bandHi: big(P.bandHi), Fmax: big(P.Fmax), maintBps: big(P.maintBps),
  maxLev: big(P.maxLev), maxNotional: big(P.maxNotional),
};
const ranges = P.ranges.map((r) => ({ widthBps: big(r.widthBps), lo: big(r.lo), hi: big(r.hi) }));

// Deterministic pseudo-random bigints.
let seed = 0x2545f4914f6cdd1dn;
const rnd = (n) => { seed = (seed * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n); return seed % n; };

test('Nmax is exactly the largest N the open check accepts, both sides, pilot ranges and tiers', () => {
  for (const tier of P.tiers.map(big)) {
    const C = tier - big(P.openFee);
    for (const r of ranges) {
      for (const side of [0n, 1n]) {
        const p = { ...base, side, C, lo: r.lo, hi: r.hi };
        const n = nmaxAtOpen(p);
        assert.ok(n >= 1n);
        assert.equal(openOk({ ...p, N: n }), true, `side ${side} width ${r.widthBps}`);
        assert.equal(openOk({ ...p, N: n + 1n }), false, `side ${side} width ${r.widthBps}`);
      }
    }
  }
});

test('Nmax matches the open check on random parameters', () => {
  for (let i = 0; i < 2000; i++) {
    const E0 = ONE / 2n + rnd(ONE * 4n);
    const band = 1n + rnd(300n);            // bps
    const width = 100n + rnd(6000n);        // bps
    const p = {
      side: rnd(2n), C: 1_000_000n + rnd(10_000_000_000n),
      bandLo: E0 - (E0 * band) / 10_000n, bandHi: E0 + (E0 * band) / 10_000n,
      lo: E0 - (E0 * width) / 10_000n, hi: E0 + (E0 * width) / 10_000n,
      Fmax: rnd(10_000_000_000n), maintBps: 100n + rnd(2000n),
      maxLev: 1n + rnd(20n), maxNotional: 1_000_000_000n + rnd(100_000_000_000n),
    };
    const n = nmaxAtOpen(p);
    if (n >= 1n) assert.equal(openOk({ ...p, N: n }), true, JSON.stringify(p, (_, v) => String(v)));
    assert.equal(openOk({ ...p, N: n + 1n }), false, JSON.stringify(p, (_, v) => String(v)));
  }
});

test('refresh never raises Nmax', () => {
  const C = big(P.tiers[1]) - big(P.openFee);
  for (const r of ranges) {
    for (const side of [0n, 1n]) {
      const nmax = nmaxAtOpen({ ...base, side, C, lo: r.lo, hi: r.hi });
      for (const move of [-3000n, -1000n, 0n, 1000n, 3000n]) {
        const M = ONE + (ONE * move) / 10_000n;
        const lo = M - (M * r.widthBps) / 10_000n, hi = M + (M * r.widthBps) / 10_000n;
        const n2 = nmaxAtRefresh({ side, nmax, C, E: ONE, lo, hi, Inow: 0n, Isnap: 0n, Fmax: base.Fmax, maintBps: base.maintBps });
        assert.ok(n2 <= nmax);
      }
    }
  }
});

test('bound never exceeds the cap and is at least the collateral', () => {
  const tier = big(P.tiers[2]); const C = tier - big(P.openFee);
  for (const r of ranges) {
    const nl = nmaxAtOpen({ ...base, side: 0n, C, lo: r.lo, hi: r.hi });
    const ns = nmaxAtOpen({ ...base, side: 1n, C, lo: r.lo, hi: r.hi });
    for (const gBps of [0n, 500n, 1500n, 100_000n]) {
      const b = liveBound({ nmaxLong: nl, nmaxShort: ns, C, tier, E: ONE, lo: r.lo, hi: r.hi, gBps, maxPayoutMult: 10n });
      assert.ok(b >= C && b <= tier * 10n);
    }
  }
});

test('the bound covers every payout inside range plus g', () => {
  // payout before funding = C + s * N * (M - E) / E; check at M = far edge stretched by g.
  const tier = big(P.tiers[1]); const C = tier - big(P.openFee); const gBps = 500n;
  for (const r of ranges) {
    const nl = nmaxAtOpen({ ...base, side: 0n, C, lo: r.lo, hi: r.hi });
    const ns = nmaxAtOpen({ ...base, side: 1n, C, lo: r.lo, hi: r.hi });
    const E = ONE;
    const b = liveBound({ nmaxLong: nl, nmaxShort: ns, C, tier, E, lo: r.lo, hi: r.hi, gBps, maxPayoutMult: 10n });
    const Mup = r.hi + (E * gBps) / 10_000n, Mdn = r.lo - (E * gBps) / 10_000n;
    for (let N = 1n; N <= nl; N += nl / 7n + 1n) assert.ok(C + (N * (Mup - E)) / E <= b);
    for (let N = 1n; N <= ns; N += ns / 7n + 1n) assert.ok(C + (N * (E - Mdn)) / E <= b);
  }
});

test('worked numbers in docs/risk-total.md section 5', () => {
  const tier = big(P.tiers[1]); const C = tier - big(P.openFee);
  const x100 = (v) => Number((v * 100n) / C) / 100; // times collateral, 2 decimals
  const rows = ranges.map((r) => {
    const nl = nmaxAtOpen({ ...base, side: 0n, C, lo: r.lo, hi: r.hi });
    const ns = nmaxAtOpen({ ...base, side: 1n, C, lo: r.lo, hi: r.hi });
    const at = (move) => {
      // the range is re-centred on a mark that moved `move` bps from entry; entry stays 1.0
      const M = ONE + (ONE * move) / 10_000n;
      const lo = M - (M * r.widthBps) / 10_000n, hi = M + (M * r.widthBps) / 10_000n;
      return x100(liveBound({ nmaxLong: nl, nmaxShort: ns, C, tier, E: ONE, lo, hi, gBps: 500n, maxPayoutMult: 10n }));
    };
    const req = x100(boundAtRequest({ nmaxLong: nl, nmaxShort: ns, C, tier, bandLo: base.bandLo, bandHi: base.bandHi, lo: r.lo, hi: r.hi, gBps: 500n, maxPayoutMult: 10n }));
    return [Number(r.widthBps), x100(nl), x100(ns), req, at(0n), at(3000n)];
  });
  assert.deepEqual(rows, [
    [1500, 4.08, 3.56, 1.86, 1.81, 3.22],
    [2500, 2.99, 2.55, 1.93, 1.89, 3.02],
    [4000, 2.13, 1.79, 1.99, 1.96, 2.85],
  ]);
});
