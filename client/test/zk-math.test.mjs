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
