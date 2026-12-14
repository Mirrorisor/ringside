// Cheaper positions plan, PR 2: measured compute limits per proof transaction and an optional priority fee.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ComputeBudgetProgram } from "@solana/web3.js";
import { ZK_CU_LIMITS, PRICE_READ_CU, MAX_PRIORITY_MICROLAMPORTS, computeBudgetIxs, parsePriorityFee } from "../dist/zk/program.js";

const limitOf = (ix) => { assert.ok(ix.programId.equals(ComputeBudgetProgram.programId)); assert.equal(ix.data[0], 2); return ix.data.readUInt32LE(1); };
const priceOf = (ix) => { assert.ok(ix.programId.equals(ComputeBudgetProgram.programId)); assert.equal(ix.data[0], 3); return Number(ix.data.readBigUInt64LE(1)); };

test("limits are the measured maximum plus 15% (docs/zk-compute.md), never the old flat 400,000", () => {
  const measuredMax = { requestOpen: 173_531, refresh: 150_527, refreshDelegated: 152_765, settle: 158_677, settleAndClose: 161_941 };
  for (const [k, max] of Object.entries(measuredMax)) {
    assert.ok(ZK_CU_LIMITS[k] >= Math.ceil(max * 1.15), `${k} covers its measurement plus 15%`);
    assert.ok(ZK_CU_LIMITS[k] < Math.ceil(max * 1.15) + 1_000, `${k} is not padded beyond rounding`);
    assert.ok(ZK_CU_LIMITS[k] < 400_000);
  }
});

test("no priority fee by default: one limit instruction only", () => {
  const ixs = computeBudgetIxs("settle");
  assert.equal(ixs.length, 1);
  assert.equal(limitOf(ixs[0]), ZK_CU_LIMITS.settle);
});

test("a price account adds the price read allowance", () => {
  assert.equal(limitOf(computeBudgetIxs("refresh", 0, true)[0]), ZK_CU_LIMITS.refresh + PRICE_READ_CU);
  assert.ok(ZK_CU_LIMITS.requestOpen + PRICE_READ_CU < 400_000);
});

test("a priority fee adds one price instruction", () => {
  const ixs = computeBudgetIxs("requestOpen", 5_000);
  assert.equal(ixs.length, 2);
  assert.equal(limitOf(ixs[0]), ZK_CU_LIMITS.requestOpen);
  assert.equal(priceOf(ixs[1]), 5_000);
});

test("bad fees are refused by the builder and ignored by the page setting", () => {
  for (const bad of [-1, 1.5, MAX_PRIORITY_MICROLAMPORTS + 1, Number.NaN]) assert.throws(() => computeBudgetIxs("settle", bad));
  assert.equal(parsePriorityFee(undefined), 0);
  assert.equal(parsePriorityFee(""), 0);
  assert.equal(parsePriorityFee(" 2500 "), 2500);
  for (const bad of ["-5", "1e6", "0x10", "abc", "10000001", "1.5"]) assert.equal(parsePriorityFee(bad), 0, bad);
});
