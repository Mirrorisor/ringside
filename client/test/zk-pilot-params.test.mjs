import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PILOT_PARAMS as P, PILOT_MARKET_ID, PILOT_LP_USDC } from "../dist/zk/pilot-params.js";

// zk/spec/test-params.json is checked by the Rust tests against testing::test_params() and validate_params, so equality here means
// validate_params accepts the pilot parameters.
const tp = JSON.parse(readFileSync(new URL("../../zk/spec/test-params.json", import.meta.url)));
const b = (x) => BigInt(x);

test("pilot params equal the spec params that validate_params is tested with", () => {
  assert.equal(BigInt(PILOT_MARKET_ID), b(tp.marketId));
  const eq = (mine, k) => assert.equal(BigInt(mine), b(tp[k]), k);
  eq(P.maxMarkAgeSlots, "maxMarkAgeSlots"); eq(P.ratePerHour, "ratePerHour"); eq(P.maxRatePerHour, "maxRatePerHour");
  eq(P.rangeLifetimeSecs, "rangeLifetimeSecs"); eq(P.graceSlots, "graceSlots"); eq(P.fillDelaySlots, "fillDelaySlots");
  eq(P.claimWindowSecs, "claimWindowSecs"); eq(P.settleWindowSecs, "settleWindowSecs"); eq(P.bandBps, "bandBps"); eq(P.maintBps, "maintBps");
  eq(P.maxLev, "maxLev"); eq(P.maxNotional, "maxNotional"); eq(P.maxPayoutMult, "maxPayoutMult"); eq(P.openFee, "openFee");
  eq(P.closeFee, "closeFee"); eq(P.keeperReward, "keeperReward"); eq(P.forfeitPenaltyBps, "forfeitPenaltyBps");
  eq(P.minPrivatePositions, "minPrivatePositions"); eq(P.oiInsuranceMultBps, "oiInsuranceMultBps"); eq(P.refreshSlackSecs, "refreshSlackSecs");
  eq(P.openWindowSlots, "openWindowSlots");
  assert.deepEqual(P.rangeWidthsBps.map(String), tp.rangeWidthsBps);
  assert.deepEqual(P.tiers.map(String), tp.tiers);
  assert.equal(P.priceSource, "authority");
});

test("pilot LP seed covers the payout reserve of a full tier mix and the OI cap", () => {
  const lp = PILOT_LP_USDC * 1_000_000n;
  const maxTierTotal = lp / BigInt(P.maxPayoutMult); // reserve: tiers x maxPayoutMult <= LP
  assert.ok(maxTierTotal >= P.tiers[2] * 5n, "at least five of the largest tier");
  assert.ok(maxTierTotal * BigInt(P.maxLev) * 10_000n <= lp * BigInt(P.oiInsuranceMultBps), "the OI cap is not tighter than the reserve");
});

test("ZK_MARKETS entry label: default-safe format and validation", async () => {
  const { zkMarketsEntry, validCoinLabel } = await import("../dist/zk/pilot-params.js");
  assert.equal(zkMarketsEntry("Addr1", "SOL"), "Addr1:SOL");
  assert.equal(zkMarketsEntry("Addr1", "pepe-2.x_1"), "Addr1:pepe-2.x_1");
  for (const bad of ["", "a b", "A:B", "A,B", "x".repeat(17), "ü"]) assert.equal(validCoinLabel(bad), false, bad);
  assert.throws(() => zkMarketsEntry("Addr1", "A,B"));
});
