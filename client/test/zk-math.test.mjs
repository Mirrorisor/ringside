import test from "node:test";
import assert from "node:assert/strict";
import { payout, rangeAround } from "../dist/zk/math.js";
import { payout as refPayout } from "../../zk/spec/math.mjs";
import { readFileSync } from "node:fs";

const tp = JSON.parse(readFileSync(new URL("../../zk/spec/test-params.json", import.meta.url)));

test("payout matches zk/spec/math.mjs across sides, marks and caps", () => {
  const E = 18446744073709551616n;
  for (const side of [0n, 1n]) for (const M of [E / 2n, E * 9n / 10n, E, E * 11n / 10n, E * 3n, E * 100n]) for (const Iclose of [0n, 12345n, 5_000_000_000n]) {
    const a = { side, N: 400_000_000n, C: 99_000_000n, E, M, Iclose, Isnap: 0n, maxPayoutMult: 10n };
    assert.equal(payout(a), refPayout(a));
  }
});

test("rangeAround reproduces the fixture grid and band", () => {
  const mark = BigInt(tp.mark);
  for (const r of tp.ranges) assert.deepEqual(rangeAround(mark, r.widthBps), { lo: BigInt(r.lo), hi: BigInt(r.hi) });
  assert.deepEqual(rangeAround(mark, tp.bandBps), { lo: BigInt(tp.bandLo), hi: BigInt(tp.bandHi) });
});

import { maxLeverage } from "../dist/zk/math.js";
import { healthyOverRange } from "../../zk/spec/math.mjs";
import { MAJOR_PARAMS, MEMECOIN_PARAMS } from "../dist/zk/pilot-params.js";

// Exact-integer mark (divisible by 1e4) so rangeAround has no rounding and the boundary is the exact rational one.
const E = 10_000n * 10n ** 12n;
function healthy(side, widthBps, maint, L10, C) {
  const N = (C * BigInt(L10)) / 10n; // C is a multiple of 10 so N = C*L exactly
  const { lo, hi } = rangeAround(E, widthBps);
  return healthyOverRange({ side: BigInt(side), N, C, E, lo, hi, Inow: 0n, Isnap: 0n, Fmax: 0n, maintBps: BigInt(maint) });
}

test("maxLeverage is the largest tenth that healthyOverRange accepts, both sides, both tiers, maint 1000 and 1500", () => {
  const C = 100_000_000n; // 100 USDC, a multiple of 10
  for (const P of [MAJOR_PARAMS, MEMECOIN_PARAMS]) for (const w of P.rangeWidthsBps) for (const maint of [1000, 1500]) for (const side of ["long", "short"]) {
    const L = maxLeverage(w, side, maint, P.maxLev);
    const k = Math.round(L * 10);
    assert.ok(Math.abs(L * 10 - k) < 1e-9, "an integer tenth");
    assert.ok(L >= 1 && L <= P.maxLev);
    const s = side === "long" ? 0 : 1;
    assert.ok(healthy(s, w, maint, k, C), `L=${L} healthy (w ${w} ${side} maint ${maint})`);
    if (k < P.maxLev * 10) assert.ok(!healthy(s, w, maint, k + 1, C), `L+0.1 unhealthy (w ${w} ${side} maint ${maint})`);
  }
});

test("maxLeverage known values", () => {
  assert.equal(maxLeverage(1500, "long", 1000, 5), 4.2);
  assert.equal(maxLeverage(1500, "short", 1000, 5), 3.7);
  assert.equal(maxLeverage(4000, "long", 1000, 5), 2.1);
  assert.equal(maxLeverage(4000, "short", 1000, 5), 1.8);
  assert.equal(maxLeverage(1500, "long", 1000, 3), 3);
  assert.equal(maxLeverage(4000, "short", 1500, 3), 1.6);
});

// ---- I1: the page's open-circuit port and leverage cap --------------------------------------------------------------------------
import { openOk as portOpenOk, openLeverageCap, openSize } from "../dist/zk/math.js";
import { openOk as specOpenOk } from "../../zk/spec/math.mjs";

const Q64 = 2n ** 64n;
const MARKS = [Q64 / 100_000_000n, 3n * Q64 / 7n, 100n * Q64, 123_456_789n * Q64 + 12_345n];

test("I1: the bigint openOk port equals zk/spec/math.mjs openOk over a grid (sides, marks, widths, bands, sizes, Fmax, maint, limits)", () => {
  let n = 0, trues = 0;
  for (const mark of MARKS) for (const side of [0n, 1n]) for (const w of [500, 1500, 2500, 4000]) for (const band of [100, 200]) for (const maint of [250n, 1000n, 1500n]) for (const Fmax of [0n, 2_400_000_000n, 99_000_000_000n]) {
    const b = rangeAround(mark, band), r = rangeAround(mark, w);
    for (const C of [49_500_000n, 999_000_000n, 9_999_000_000n]) for (const tenths of [0n, 1n, 9n, 10n, 15n, 21n, 27n, 30n, 31n, 37n, 42n, 43n, 50n, 51n]) for (const [maxLev, maxNotional] of [[3n, 3_000_000_000n], [5n, 50_000_000_000n], [5n, 100_000_000n]]) {
      const p = { side, N: (C * tenths) / 10n, C, bandLo: b.lo, bandHi: b.hi, lo: r.lo, hi: r.hi, Fmax, maintBps: maint, maxLev, maxNotional };
      const got = portOpenOk(p), want = specOpenOk(p);
      assert.equal(got, want, JSON.stringify({ ...p, side: String(side) }, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
      n++; if (want) trues++;
    }
  }
  assert.ok(n > 10_000 && trues > 500 && trues < n - 500, `grid is informative: ${trues}/${n}`);
});

test("I1: the page cap equals the circuit's boundary for every width x side x param set x tier (openOk true at the cap, false one tenth above)", () => {
  let checked = 0, bound = 0;
  for (const P of [MAJOR_PARAMS, MEMECOIN_PARAMS]) for (const mark of [100n * Q64, MARKS[0], MARKS[3]]) for (const w of P.rangeWidthsBps) for (const side of [0, 1]) for (const tier of P.tiers) {
    const C = tier - P.openFee, b = rangeAround(mark, P.bandBps), r = rangeAround(mark, w);
    const Fmax = (P.maxRatePerHour * P.rangeLifetimeSecs) / 3600n;
    const cap = openLeverageCap({ side, mark, bandBps: P.bandBps, widthBps: w, C, Fmax, maintBps: P.maintBps, maxLev: P.maxLev, maxNotional: P.maxNotional });
    const at = (tenths) => ({ side: BigInt(side), N: openSize(C, tenths, P.maxNotional), C, bandLo: b.lo, bandHi: b.hi, lo: r.lo, hi: r.hi, Fmax, maintBps: BigInt(P.maintBps), maxLev: BigInt(P.maxLev), maxNotional: P.maxNotional });
    const k = Math.round(cap * 10);
    assert.ok(Math.abs(cap * 10 - k) < 1e-9 && k >= 1 && cap <= P.maxLev, `cap ${cap}`);
    assert.ok(specOpenOk(at(k)), `circuit accepts the cap: w${w} side${side} tier${tier} cap${cap}`);
    if (k < P.maxLev * 10) { bound++; assert.ok(!specOpenOk({ ...at(k + 1), N: (C * BigInt(k + 1)) / 10n }), `circuit rejects cap+0.1: w${w} side${side} tier${tier} cap${cap}`); }
    checked++;
  }
  assert.ok(checked >= 100 && bound > 20);
});

test("I1: known caps with the real pilot params (long/short) are the circuit's, not the optimistic entry = mark bound", () => {
  const cap = (P, w, side, tier = P.tiers[0]) => openLeverageCap({ side, mark: 100n * Q64, bandBps: P.bandBps, widthBps: w, C: tier - P.openFee, Fmax: (P.maxRatePerHour * P.rangeLifetimeSecs) / 3600n, maintBps: P.maintBps, maxLev: P.maxLev, maxNotional: P.maxNotional });
  assert.equal(cap(MAJOR_PARAMS, 1500, 0), 4.0);
  assert.equal(cap(MAJOR_PARAMS, 1500, 1), 3.5);
  assert.equal(cap(MEMECOIN_PARAMS, 2500, 1), 2.4);
  assert.equal(cap(MEMECOIN_PARAMS, 4000, 1), 1.7);
  assert.equal(openLeverageCap({ side: 0, mark: 100n * Q64, bandBps: 100, widthBps: 1500, C: 0n, Fmax: 0n, maintBps: 1000, maxLev: 5, maxNotional: 10n ** 12n }), 0);
});

// ---- band_near / range_on_grid mirrors (the program's rules for an open after a small price move) ----------------------------------
import { bandNear, rangeOnGrid } from "../dist/zk/math.js";

test("bandNear: the band of a price within half the band's half-width of the mark, exactly as the program's band_near", () => {
  for (const [anchor, b] of [[1n << 64n, 100], [150n << 64n, 100], [3n * (1n << 60n) + 12_345n, 200], [12_345_678_901n, 37]]) {
    const { lo, hi } = rangeAround(anchor, b);
    assert.ok(bandNear(b, lo, hi, anchor), "exact band at the mark");
    const tol = (anchor * BigInt(b)) / 20_000n;
    for (const mark of [anchor + tol, anchor - (tol * 99n) / 100n, anchor + tol / 3n]) assert.ok(bandNear(b, lo, hi, mark), `moved to ${mark}`);
    for (const mark of [anchor + tol + tol / 50n + 2n, anchor - tol - tol / 50n - 2n]) assert.ok(!bandNear(b, lo, hi, mark), `too far ${mark}`);
    assert.ok(!bandNear(b, hi, lo, anchor), "reversed");
    assert.ok(!bandNear(b + 1, lo, hi, anchor), "another width");
  }
  // brute force: exactly the anchors within tolerance are accepted
  const b = 100n, mark = (1n << 64n) + 987_654_321n, tol = (mark * b) / 20_000n;
  for (const base of [mark - tol, mark + tol, mark]) {
    for (let a = base - 40n; a <= base + 40n; a++) {
      const { lo, hi } = rangeAround(a, b);
      const off = a > mark ? a - mark : mark - a;
      assert.equal(bandNear(b, lo, hi, mark), off * 20_000n <= mark * b, `anchor ${a}`);
    }
  }
  const { lo, hi } = rangeAround(1n << 64n, 100);
  assert.ok(!bandNear(0, lo, hi, 1n << 64n));
  assert.ok(!bandNear(10_000, lo, hi, 1n << 64n));
  assert.ok(!bandNear(100, lo, 1n << 96n, 1n << 64n));
});

test("rangeOnGrid: grid widths, mark inside, centre within 5% of the half-width (the program's range_on_grid)", () => {
  const widths = [1500, 2500, 4000], mark = 1n << 64n;
  for (const w of widths) { const { lo, hi } = rangeAround(mark, w); assert.ok(rangeOnGrid(widths, lo, hi, mark), `${w}`); }
  const r = rangeAround(mark, 2000);
  assert.ok(!rangeOnGrid(widths, r.lo, r.hi, mark), "width not on grid");
  const { lo, hi } = rangeAround(mark, 1500);
  assert.ok(!rangeOnGrid(widths, hi, lo, mark));
  assert.ok(!rangeOnGrid(widths, lo, hi, hi + 1n));
  assert.ok(!rangeOnGrid(widths, lo, hi, lo + (hi - lo) / 20n));
  assert.ok(rangeOnGrid(widths, lo, hi, mark + (hi - lo) / 50n));
  assert.ok(!rangeOnGrid(widths, lo, hi, mark + (hi - lo) / 10n));
  assert.ok(!rangeOnGrid(widths, 0n, hi, mark));
});

test("accruedFundingIndex mirrors the program's accrue_funding (rate capped, floor, zero step, no time travel)", async () => {
  const { accruedFundingIndex } = await import("../dist/zk/math.js");
  assert.equal(accruedFundingIndex(1_000n, 100, 3_600n, 10_000n, 700), 1_600n, "600 s at 3600/h");
  assert.equal(accruedFundingIndex(1_000n, 100, 50_000n, 10_000n, 460), 2_000n, "rate capped at max_rate_per_hour");
  assert.equal(accruedFundingIndex(1_000n, 100, 7n, 10_000n, 101), 1_000n, "rounds down to a zero step");
  assert.equal(accruedFundingIndex(1_000n, 100, 0n, 10_000n, 10_000), 1_000n, "funding off");
  assert.equal(accruedFundingIndex(1_000n, 100, 3_600n, 10_000n, 50), 1_000n, "before the last accrual: unchanged");
});

// ---- CIR-3: the client's openOk refuses what is outside the circuit's domain, as the spec's does ---------------------------------
test("openOk agrees with zk/spec/math.mjs on both sides of every domain limit", () => {
  const Q = 1n << 64n;
  const p = { side: 0n, N: 1000n, C: 1000n, bandLo: Q, bandHi: Q, lo: Q, hi: Q, Fmax: 0n, maintBps: 1000n, maxLev: 5n, maxNotional: 1_000_000n };
  const big = { ...p, C: 1n << 40n, N: 1n << 40n, maxNotional: (1n << 48n) - 1n };
  const top = (1n << 96n) - 1n;
  const cases = [
    [{}, true], [{ side: 1n }, true], [{ side: 2n }, false], [{ side: -1n }, false],
    [{ N: 1n }, true], [{ N: 0n }, false],
    [{ ...big, N: (1n << 48n) - 1n, C: (1n << 48n) - 1n }, true], [{ ...big, N: 1n << 48n, C: 1n << 48n }, false],
    [{ ...big, C: 1n << 48n }, false], [{ maxNotional: (1n << 48n) - 1n }, true], [{ maxNotional: 1n << 48n }, false],
    [{ Fmax: -1n }, false], [{ Fmax: 1n << 80n }, false],
    [{ maintBps: (1n << 14n) - 1n }, false], [{ maintBps: 1n << 14n }, false], [{ maintBps: -1n }, false],
    [{ maxLev: 100n }, true], [{ maxLev: 101n }, false], [{ maxLev: -1n }, false], [{ maxLev: 2.5 }, false], [{ maxLev: 5 }, true],
    [{ bandLo: 0n }, false], [{ bandHi: 0n }, false], [{ lo: 0n }, false], [{ hi: 0n }, false],
    [{ bandLo: top, bandHi: top, lo: top, hi: top }, true], [{ bandHi: 1n << 96n }, false], [{ hi: 1n << 96n }, false],
  ];
  for (const [o, want] of cases) {
    const x = { ...p, ...o };
    const show = JSON.stringify(o, (_, v) => (typeof v === "bigint" ? String(v) : v));
    assert.equal(specOpenOk(x), want, `spec ${show}`);
    assert.equal(portOpenOk(x), want, `client ${show}`);
  }
});

test("openOk answers false, never throws, for a side or margin that is not a whole number", () => {
  const Q = 1n << 64n;
  const p = { side: 0, N: 1000n, C: 1000n, bandLo: Q, bandHi: Q, lo: Q, hi: Q, Fmax: 0n, maintBps: 1000, maxLev: 5, maxNotional: 1_000_000n };
  assert.equal(portOpenOk(p), true);
  for (const o of [{ side: 0.5 }, { maintBps: 2.5 }, { side: NaN }, { maintBps: NaN }]) assert.equal(portOpenOk({ ...p, ...o }), false, String(Object.keys(o)));
});
