import test from "node:test";
import assert from "node:assert/strict";
import { MAJOR_PARAMS, MEMECOIN_PARAMS, PILOT_PARAMS, TIER_PARAMS, TIER_LP_USDC, validateParams, mergeParams } from "../dist/zk/pilot-params.js";

test("MAJOR_PARAMS is the SOL pilot preset", () => {
  assert.equal(MAJOR_PARAMS, PILOT_PARAMS);
  assert.equal(TIER_PARAMS.major, MAJOR_PARAMS);
  assert.equal(TIER_PARAMS.memecoin, MEMECOIN_PARAMS);
  assert.equal(TIER_LP_USDC.major, 1_000_000n);
  assert.equal(TIER_LP_USDC.memecoin, 300_000n);
});

test("memecoin tier: exact globals, everything else as the pilot", () => {
  const M = MEMECOIN_PARAMS;
  assert.equal(M.maxLev, 3);
  assert.equal(M.maintBps, 1000);
  assert.deepEqual([...M.rangeWidthsBps], [1500, 2500, 4000]);
  assert.equal(M.bandBps, 200);
  assert.equal(M.graceSlots, 150n);
  assert.deepEqual([...M.tiers], [50_000_000n, 100_000_000n, 1_000_000_000n]);
  assert.equal(M.openFee, 500_000n);
  assert.equal(M.closeFee, 250_000n);
  assert.equal(M.keeperReward, 500_000n);
  assert.equal(M.maxNotional, 3_000_000_000n);
  assert.equal(M.maxPayoutMult, 10);
  for (const k of ["priceSource", "maxMarkAgeSlots", "ratePerHour", "maxRatePerHour", "rangeLifetimeSecs", "fillDelaySlots", "claimWindowSecs", "settleWindowSecs",
    "forfeitPenaltyBps", "minPrivatePositions", "oiInsuranceMultBps", "refreshSlackSecs", "openWindowSlots"]) assert.equal(M[k], PILOT_PARAMS[k], k);
});

test("both presets pass the mirror of validate_params; the LP seed covers the payout reserve", () => {
  validateParams(MAJOR_PARAMS);
  validateParams(MEMECOIN_PARAMS);
  const reserve = MEMECOIN_PARAMS.tiers.reduce((a, b) => a + b, 0n) * BigInt(MEMECOIN_PARAMS.maxPayoutMult);
  assert.ok(reserve <= TIER_LP_USDC.memecoin * 1_000_000n);
});

test("validateParams rejects what validate_params rejects", () => {
  const bad = (f, re) => assert.throws(() => validateParams(mergeParams(MEMECOIN_PARAMS, f)), re);
  bad({ rangeWidthsBps: [1500, 2500, 10_000] }, /range/i);
  bad({ rangeWidthsBps: [0, 2500, 4000] }, /range/i);
  bad({ bandBps: 0 }, /band/i);
  bad({ bandBps: 10_000 }, /band/i);
  bad({ maintBps: 0 }, /maint/i);
  bad({ maintBps: 16_384 }, /maint/i);
  bad({ maxLev: 0 }, /maxLev/);
  bad({ maxLev: 101 }, /maxLev/);
  bad({ maxNotional: 1n << 48n }, /maxNotional/);
  bad({ maxPayoutMult: 0 }, /maxPayoutMult/);
  bad({ tiers: [0n, 1n, 2n] }, /tier/i);
  bad({ tiers: [1n << 48n, 1n, 2n] }, /tier/i);
  bad({ openFee: 50_000_000n }, /fee/i); // = min tier
  bad({ keeperReward: 60_000_000n }, /fee|reward/i);
  bad({ keeperReward: MEMECOIN_PARAMS.openFee + 1n }, /keeperReward/);
  validateParams(mergeParams(MEMECOIN_PARAMS, { openFee: 0n, keeperReward: 0n }));
  bad({ forfeitPenaltyBps: 10_001 }, /forfeit/i);
  bad({ ratePerHour: 100_000_001n }, /rate/i);
  bad({ rangeLifetimeSecs: 0n }, /lifetime|secs/i);
  bad({ claimWindowSecs: 0n }, /secs/i);
  bad({ settleWindowSecs: 0n }, /secs/i);
  bad({ maxMarkAgeSlots: 0n }, /slots/i);
  bad({ refreshSlackSecs: 0n }, /slack/i);
  bad({ openWindowSlots: 0n }, /slots/i);
  bad({ oiInsuranceMultBps: 0 }, /oi/i);
  bad({ graceSlots: 0n }, /grace/i);
  bad({ fillDelaySlots: 0n }, /fill/i);
  bad({ maxRatePerHour: 1n << 100n }, /index|funding/i);
  bad({ priceSource: "perps" }, /priceSource/);
});

test("mergeParams parses a params-file JSON (strings for bigints) over a preset", () => {
  const p = mergeParams(MEMECOIN_PARAMS, { maxLev: 2, graceSlots: "200", tiers: ["50000000", "100000000", "500000000"] });
  assert.equal(p.maxLev, 2);
  assert.equal(p.graceSlots, 200n);
  assert.deepEqual(p.tiers, [50_000_000n, 100_000_000n, 500_000_000n]);
  assert.equal(p.bandBps, 200);
  assert.throws(() => mergeParams(MEMECOIN_PARAMS, { nope: 1 }), /unknown/i);
});

import { resolveTier } from "../dist/zk/pilot-params.js";
test("M3: --tier is required unless the coin is SOL, BTC or ETH (or no coin)", () => {
  assert.equal(resolveTier(undefined, undefined), "major");
  for (const c of ["SOL", "BTC", "ETH"]) assert.equal(resolveTier(c, undefined), "major");
  for (const c of ["WIF", "BONK", "sol"]) assert.throws(() => resolveTier(c, undefined), /--tier is required/);
  assert.equal(resolveTier("WIF", "memecoin"), "memecoin");
  assert.equal(resolveTier("BTC", "memecoin"), "memecoin");
  assert.equal(resolveTier("WIF", "major"), "major");
  assert.throws(() => resolveTier("WIF", "huge"), /major or memecoin/);
  assert.throws(() => resolveTier("SOL", "toString"), /major or memecoin/);
});
