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
