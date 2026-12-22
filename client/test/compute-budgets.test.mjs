import { test } from "node:test";
import assert from "node:assert/strict";
import { overBudget, PROOF_BUDGET, DEFAULT_BUDGET } from "../scripts/check-compute-budgets.mjs";

const row = (action, cu, actions = 1) => ({ action, how: "as sent today", actions, cu });

test("proof actions get the 400k budget, every other action the 200k default", () => {
  assert.deepEqual(overBudget({ rows: [row("request_open", PROOF_BUDGET), row("fill_open", DEFAULT_BUDGET)] }), []);
  const bad = overBudget({ rows: [row("settle", PROOF_BUDGET + 1), row("forfeit", DEFAULT_BUDGET + 1), row("refresh", 190_000)] });
  assert.deepEqual(bad.map((r) => [r.action, r.budget]), [["settle", PROOF_BUDGET], ["forfeit", DEFAULT_BUDGET]]);
});

test("batches are not held to a single action's budget, and a result with no single rows fails", () => {
  assert.deepEqual(overBudget({ rows: [row("fill_open", 900_000, 7), row("fill_open", 20_000)] }), []);
  assert.throws(() => overBudget({ rows: [row("fill_open", 900_000, 7)] }), /no single-action rows/);
  assert.throws(() => overBudget({}), /no single-action rows/);
});

test("a missing or non-numeric measurement counts as over budget", () => {
  assert.equal(overBudget({ rows: [{ action: "fill_close", how: "x", actions: 1 }] }).length, 1);
});
