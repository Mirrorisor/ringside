import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openOk } from '../spec/math.mjs';
import {
  worstCorner, legQuotient, quotientOk, portfolioOpenOk, portfolioOpenOkAllCorners, settleFlows, fieldBits, MAX_LEGS,
} from '../spec/portfolio.mjs';

const P = JSON.parse(readFileSync(new URL('../spec/test-params.json', import.meta.url)));
const big = (s) => BigInt(s);
const base = { Fmax: big(P.Fmax), maintBps: big(P.maintBps), maxLev: big(P.maxLev), maxNotional: big(P.maxNotional) };
const band = { bandLo: big(P.bandLo), bandHi: big(P.bandHi) };
const ranges = P.ranges.map((r) => ({ lo: big(r.lo), hi: big(r.hi) }));
const legTiers = [big(P.tiers[1]), big(P.tiers[2])]; // 1,000 and 10,000 USDC

let seed = 0x9e3779b97f4a7c15n;
const rnd = (n) => { seed = (seed * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n); return (seed >> 11n) % n; };

// A random leg: pilot band scaled by a random price level, a pilot range, a side, a size.
function randomLeg() {
  const scale = 1n + rnd(200n); // mark between 1 and 200 in Q64
  const r = ranges[Number(rnd(3n))];
  const legTier = legTiers[Number(rnd(2n))];
  return {
    side: rnd(2n), legTier, N: 1n + rnd(legTier * base.maxLev),
    bandLo: band.bandLo * scale, bandHi: band.bandHi * scale, lo: r.lo * scale, hi: r.hi * scale,
  };
}

test('one leg: the portfolio check is today\'s open check', () => {
  for (let i = 0; i < 400; i++) {
    const l = randomLeg();
    const C = big(P.tiers[1]) * (1n + rnd(10n)) - big(P.openFee);
    const legs = [{ ...l, legTier: C }]; // today's cap base is the account's own collateral
    assert.equal(portfolioOpenOk({ ...base, C, legs }), openOk({ ...base, ...l, C }), `case ${i}`);
  }
});

test('worst corner: the one-corner check equals the all-corner check on random portfolios', () => {
  let accepted = 0;
  for (let i = 0; i < 300; i++) {
    const legs = Array.from({ length: 1 + Number(rnd(3n)) }, randomLeg);
    const C = 100_000_000n + rnd(20_000_000_000n);
    const a = portfolioOpenOk({ ...base, C, legs });
    assert.equal(a, portfolioOpenOkAllCorners({ ...base, C, legs }), `case ${i}`);
    if (a) accepted++;
  }
  assert.ok(accepted > 20 && accepted < 280, `accepted ${accepted} of 300: the cases should land on both sides`);
});

test('worst corner: each leg\'s quotient is largest at the corner worstCorner picks', () => {
  for (let i = 0; i < 300; i++) {
    const l = randomLeg();
    const w = worstCorner(l);
    const qw = legQuotient({ ...l, ...w, fund: base.Fmax, maintBps: base.maintBps });
    for (const E of [l.bandLo, l.bandHi]) for (const m of [l.lo, l.hi]) {
      assert.ok(legQuotient({ ...l, E, m, fund: base.Fmax, maintBps: base.maintBps }) <= qw);
    }
  }
});

test('quotients: the circuit\'s multiply-back check accepts exactly the rounded-up quotient', () => {
  for (let i = 0; i < 300; i++) {
    const l = { ...randomLeg(), fund: base.Fmax, maintBps: base.maintBps };
    const x = { ...l, ...worstCorner(l) };
    const q = legQuotient(x);
    assert.equal(quotientOk(q, x), true);
    assert.equal(quotientOk(q - 1n, x), false);
    assert.equal(quotientOk(q + 1n, x), false);
  }
});

test('caps: legs over leg tier times leverage, no legs, or more than four legs are refused', () => {
  const l = { ...randomLeg(), side: 0n, legTier: legTiers[1], N: 1_000_000n };
  const C = 10_000_000_000n;
  assert.equal(portfolioOpenOk({ ...base, C, legs: [l] }), true);
  assert.equal(portfolioOpenOk({ ...base, C, legs: [{ ...l, N: l.legTier * base.maxLev + 1n }] }), false);
  assert.equal(portfolioOpenOk({ ...base, C, legs: [] }), false);
  assert.equal(portfolioOpenOk({ ...base, C, legs: Array(MAX_LEGS + 1).fill(l) }), false);
});

test('a hedge needs no more collateral than the two legs held apart (no correlation credit, gains count)', () => {
  // Long and short of the same size on two markets: the sum of worst corners equals the sum of the
  // separate requirements, so the shared account needs at most the separate accounts together.
  for (let i = 0; i < 100; i++) {
    const a = randomLeg(); const b = { ...randomLeg(), side: 1n - a.side };
    const need = (legs) => { // smallest C accepted, by bisection
      let lo = 0n; let hi = 10n ** 13n;
      while (hi - lo > 1n) { const mid = (lo + hi) / 2n; if (portfolioOpenOk({ ...base, C: mid, legs })) hi = mid; else lo = mid; }
      return hi;
    };
    assert.ok(need([a, b]) <= need([a]) + need([b]) + 1n, `case ${i}`);
  }
});

test('settle: flows conserve the collateral and caps hold', () => {
  for (let i = 0; i < 500; i++) {
    const n = 1 + Number(rnd(4n));
    const legs = Array.from({ length: n }, () => ({
      pnl: rnd(40_000_000_000n) - 20_000_000_000n, legTier: legTiers[Number(rnd(2n))], maxPayoutMult: big(P.maxPayoutMult),
    }));
    const collateral = rnd(20_000_000_000n);
    const { flows, payout, shortfall } = settleFlows({ collateral, legs });
    assert.equal(flows.reduce((s, x) => s + x, 0n) + payout, collateral, `case ${i}`);
    assert.ok(payout >= 0n);
    legs.forEach((l, j) => {
      if (l.pnl > 0n) assert.ok(-flows[j] <= l.legTier * l.maxPayoutMult);
      if (l.pnl < 0n) { assert.ok(flows[j] >= 0n && flows[j] + shortfall[j] === -l.pnl); }
      else assert.equal(shortfall[j], 0n);
    });
    if (shortfall.some((x) => x > 0n)) assert.equal(payout, 0n);
  }
});

test('settle: a shortfall is shared pro rata among the losing markets', () => {
  const t = legTiers[0]; const mult = 10n;
  const { flows, payout, shortfall } = settleFlows({
    collateral: 1_000n,
    legs: [{ pnl: -3_000n, legTier: t, maxPayoutMult: mult }, { pnl: -1_000n, legTier: t, maxPayoutMult: mult }, { pnl: 1_000n, legTier: t, maxPayoutMult: mult }],
  });
  // pot = 1,000 + 1,000 gain = 2,000 against 4,000 owed: each losing market gets half its loss.
  assert.deepEqual(flows, [1_500n, 500n, -1_000n]);
  assert.deepEqual(shortfall, [1_500n, 500n, 0n]);
  assert.equal(payout, 0n);
});

test('field: every value the circuit compares fits BLS12-381\'s scalar field with a sign bit to spare', () => {
  const b = fieldBits();
  assert.ok(b.checkBits + 1n < 255n, `multiply-back check needs ${b.checkBits} bits`);
  assert.ok(b.sumBits + 1n < 255n);
});

test('one leg: inputs outside the open circuit\'s domain are refused, as by openOk', () => {
  const C = 999_000_000n;
  const l = { side: 0n, N: 1_000_000_000n, legTier: C, bandLo: band.bandLo, bandHi: band.bandHi, lo: ranges[0].lo, hi: ranges[0].hi };
  const cases = [
    {}, { side: 2n }, { lo: 0n }, { hi: 1n << 96n }, { bandLo: 0n }, { bandHi: 1n << 96n }, { N: 1n << 48n },
    { C: 1n << 48n }, { maxLev: 101n }, { maxLev: -1n }, { maxNotional: 1n << 48n }, { Fmax: 1n << 80n }, { Fmax: -1n }, { maintBps: 1n << 14n },
  ];
  for (const change of cases) {
    const p = { ...base, C, ...l, ...change };
    const leg = { side: p.side, N: p.N, legTier: p.C, bandLo: p.bandLo, bandHi: p.bandHi, lo: p.lo, hi: p.hi };
    const got = portfolioOpenOk({ Fmax: p.Fmax, maintBps: p.maintBps, maxLev: p.maxLev, maxNotional: p.maxNotional, C: p.C, legs: [leg] });
    const label = Object.keys(change).join() || 'unchanged';
    assert.equal(got, openOk(p), label);
    assert.equal(got, label === 'unchanged', label);
  }
});

test('a maintenance margin of 100% or more, or ends out of order, are refused', () => {
  const C = 999_000_000n;
  const l = { side: 0n, N: 1_000_000n, legTier: C, bandLo: band.bandLo, bandHi: band.bandHi, lo: ranges[0].lo, hi: ranges[0].hi };
  assert.equal(portfolioOpenOk({ ...base, C, legs: [l] }), true);
  assert.equal(portfolioOpenOk({ ...base, maintBps: 10_000n, C, legs: [l] }), false);
  assert.equal(portfolioOpenOk({ ...base, C, legs: [{ ...l, lo: l.hi, hi: l.lo }] }), false);
  assert.equal(portfolioOpenOk({ ...base, C, legs: [{ ...l, bandLo: l.bandHi, bandHi: l.bandLo }] }), false);
});
