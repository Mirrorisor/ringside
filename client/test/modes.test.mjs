import test from "node:test";
import assert from "node:assert/strict";
import { flag, initPlan, keeperSteps, perpsEnabled } from "../dist/modes.js";

test("flag defaults and spellings", () => {
  assert.equal(flag(undefined, true), true);
  assert.equal(flag("", false), false);
  for (const v of ["0", "false", "No", " off "]) assert.equal(flag(v, true), false);
  for (const v of ["1", "true", "YES", "on"]) assert.equal(flag(v, false), true);
  assert.equal(flag("maybe", true), true);
});

test("init plan: default is the full perps init", () => {
  const p = initPlan({});
  assert.equal(p.launchOnly, false);
  assert.deepEqual(p.programs, ["launch", "perps"]);
  assert.equal(p.needsUsdc, true);
  for (const s of ["initialize_vault", "set_risk_params", "set_treasury", "seed_deposit", "propose_authority(perps)"]) assert.ok(p.steps.includes(s), s);
  assert.equal(initPlan({ LAUNCH_ONLY: "0" }).launchOnly, false);
});

test("init plan: LAUNCH_ONLY=1 touches only the launch program", () => {
  const p = initPlan({ LAUNCH_ONLY: "1" });
  assert.equal(p.label, "launch-only");
  assert.deepEqual(p.programs, ["launch"]);
  assert.equal(p.needsUsdc, false);
  assert.deepEqual(p.steps, ["initialize_global", "propose_authority(launch)"]);
});

test("perpsEnabled: env off, missing program, unknown check", () => {
  assert.equal(perpsEnabled(undefined, true).enabled, true);
  assert.equal(perpsEnabled(undefined, null).enabled, true, "an RPC error must not switch perps off");
  assert.equal(perpsEnabled("0", true).enabled, false);
  const m = perpsEnabled(undefined, false);
  assert.equal(m.enabled, false);
  assert.match(m.reason, /does not exist/);
});

test("keeper steps: perps on runs everything", () => {
  const s = keeperSteps({ perps: true });
  for (const k of ["pyth", "compound", "orders", "liquidate", "adl", "graduateMarket", "retire", "funding", "forfeitMarkets", "perpsAlerts", "migrate", "forfeitCurves", "opening", "baseAlerts"]) assert.ok(s.has(k), k);
});

test("keeper steps: perps off keeps only migrate, curve forfeit, the opening crank and base alerts", () => {
  assert.deepEqual([...keeperSteps({ perps: false })].sort(), ["baseAlerts", "forfeitCurves", "migrate", "opening"]);
});

test("keeper steps: OPENING_CRANK=0 turns the opening crank off", () => {
  assert.ok(!keeperSteps({ perps: true, openingEnv: "0" }).has("opening"));
});

test("keeper steps: existing switches keep their meaning", () => {
  const s = keeperSteps({ perps: true, compoundEnv: "0", forfeitEnv: "0" });
  assert.ok(!s.has("compound") && !s.has("forfeitCurves") && !s.has("forfeitMarkets"));
  assert.ok(s.has("orders") && s.has("migrate"));
  assert.ok(keeperSteps({ perps: false, forfeitEnv: "0" }).has("migrate"));
});
