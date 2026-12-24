import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { overBudget, missingRows, PROOF_BUDGET, DEFAULT_BUDGET } from "../scripts/check-compute-budgets.mjs";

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

const SESSION_ROWS = ["create_session", "request_open_session", "refresh_session", "request_close_session", "settle_session", "disable_session", "revoke_session"];

test("the session actions that verify a proof get the 400k budget, the rest the 200k default", () => {
  for (const a of ["request_open_session", "refresh_session", "settle_session"]) assert.deepEqual(overBudget({ rows: [row(a, PROOF_BUDGET)] }), [], a);
  for (const a of ["create_session", "request_close_session", "disable_session", "revoke_session"]) {
    assert.deepEqual(overBudget({ rows: [row(a, DEFAULT_BUDGET + 1)] }).map((r) => r.budget), [DEFAULT_BUDGET], a);
  }
});

test("a measurement without every session action fails the check", () => {
  assert.deepEqual(missingRows({ rows: SESSION_ROWS.map((a) => row(a, 1_000)) }), []);
  assert.deepEqual(missingRows({ rows: SESSION_ROWS.slice(1).map((a) => row(a, 1_000)) }), ["create_session"]);
  assert.deepEqual(missingRows({}), SESSION_ROWS);
});

test("the measurement records every session action", () => {
  const src = readFileSync(new URL("../scripts/measure-compute.mjs", import.meta.url), "utf8");
  for (const a of SESSION_ROWS) assert.ok(src.includes(`record("${a}",`), a);
});
