// Keeper ADL ordering: highest profit ratio (PnL / collateral) first, losers excluded. No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { adlStops, forEachAdlTarget, rankForAdl, simulationReason } from "../dist/keeper.js";

const Q = 1n << 64n;
const pos = (key, o) => ({ key, owner: "o", market: "m", side: 0, collateral: 1_000_000n, sizeUsd: 2_000_000n, entryQ64: Q, ...o });

test("ranks by profit per unit of collateral, not by absolute profit", () => {
  const price = Q * 2n; // +100% for longs
  const big = pos("big", { sizeUsd: 10_000_000n, collateral: 10_000_000n }); // pnl 10, ratio 1.0
  const lev = pos("lev", { sizeUsd: 4_000_000n, collateral: 1_000_000n }); // pnl 4, ratio 4.0
  assert.deepEqual(rankForAdl([big, lev], price).map((p) => p.key), ["lev", "big"]);
});

test("positions that are not in profit are left out", () => {
  const price = Q * 2n;
  const short = pos("short", { side: 1 }); // loses when the price rises
  const flat = pos("flat", { entryQ64: price });
  assert.deepEqual(rankForAdl([short, flat], price), []);
});

// RT-02: one position that can't be deleveraged (say its owner closed their USDC account) used to `break` the keeper's
// ADL loop and stall ADL for the whole market. Only the market leaving ADL mode ends the pass now.
test("a failing ADL target is skipped and the next one is tried", async () => {
  const tried = [];
  await forEachAdlTarget(["a", "b", "c"], async (p) => { tried.push(p); return p === "a" ? "skip" : "done"; });
  assert.deepEqual(tried, ["a", "b", "c"]);
  tried.length = 0;
  await forEachAdlTarget(["a", "b", "c"], async (p) => { tried.push(p); if (p === "a") throw new Error("rpc down"); return "done"; });
  assert.deepEqual(tried, ["a", "b", "c"], "a throw is a skip too");
  tried.length = 0;
  await forEachAdlTarget(["a", "b", "c"], async (p) => { tried.push(p); return p === "b" ? "stop" : "done"; });
  assert.deepEqual(tried, ["a", "b"], "stop ends the pass");
});

test("only NotAdl stops an ADL pass", () => {
  const line = (code, n) => `Program log: AnchorError occurred. Error Code: ${code}. Error Number: ${n}. Error Message: x.`;
  assert.equal(adlStops(simulationReason([line("NotAdl", 6030)], {})), true);
  for (const code of ["NotProfitable", "AdlWrongTarget", "AdlIncomplete", "AccountNotInitialized", "NotAdlish"]) {
    assert.equal(adlStops(simulationReason([line(code, 1)], {})), false, code);
  }
  assert.equal(adlStops(simulationReason([], { InstructionError: [0, { Custom: 3012n }] })), false);
  assert.match(simulationReason([], { InstructionError: [0, { Custom: 3012n }] }), /3012/);
});
