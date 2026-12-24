// Checks a measure-compute.mjs result against the compute budgets the client sends: every action against the 400,000 ceiling of a
// proof action or the 200,000 default, and proof-verifying actions also against the measured limits of client/src/zk/program.ts
// (needs `npm run build`). Only the rows sent one per
// transaction count; batches set their own limit. Exits non-zero on any row over its budget or on a result with no rows.
//
//   node scripts/check-compute-budgets.mjs ../docs/measurements/zk-compute-local.json
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ATA_CREATE_CU, ZK_CU_LIMITS } from "../dist/zk/program.js";

export const PROOF_BUDGET = 400_000;
export const DEFAULT_BUDGET = 200_000;
export const PROOF_ACTIONS = new Set(["request_open", "refresh", "refresh_delegated", "settle", "settle + close_account",
  "request_open_session", "refresh_session", "settle_session"]);
/** Rows a measurement must hold, so that an action cannot drop out of the check unnoticed. */
export const REQUIRED_ACTIONS = ["create_session", "request_open_session", "refresh_session", "request_close_session", "settle_session", "disable_session", "revoke_session"];

/** The required actions `result` has no single-action row for. */
export const missingRows = (result) => REQUIRED_ACTIONS.filter((a) => !(result.rows ?? []).some((r) => r.action === a && r.actions === 1));

/** The rows of `result` that are over their budget, as { action, how, cu, budget }. */
export function overBudget(result) {
  const rows = (result.rows ?? []).filter((r) => r.actions === 1);
  if (rows.length === 0) throw new Error("no single-action rows in the measurement");
  return rows
    .map((r) => ({ action: r.action, how: r.how, cu: r.cu, budget: PROOF_ACTIONS.has(r.action) ? PROOF_BUDGET : DEFAULT_BUDGET }))
    .filter((r) => !(r.cu <= r.budget));
}

/** The client's own limit per proof action (src/zk/program.ts). The page creates the payout token account in front of a settle. */
const CLIENT = {
  request_open: [ZK_CU_LIMITS.requestOpen, 0],
  refresh: [ZK_CU_LIMITS.refresh, 0],
  refresh_delegated: [ZK_CU_LIMITS.refreshDelegated, 0],
  settle: [ZK_CU_LIMITS.settle, ATA_CREATE_CU],
  "settle + close_account": [ZK_CU_LIMITS.settleAndClose, ATA_CREATE_CU],
};

/** The single-action proof rows that would not fit the limit the client sends, as { action, how, cu, budget }. */
export function overClientLimits(result) {
  return (result.rows ?? [])
    .filter((r) => r.actions === 1 && CLIENT[r.action])
    .map((r) => ({ action: r.action, how: r.how, cu: r.cu, budget: CLIENT[r.action][0] - CLIENT[r.action][1] }))
    .filter((r) => !(r.cu <= r.budget));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = process.argv[2];
  if (!file) throw new Error("usage: check-compute-budgets.mjs <measurement.json>");
  const result = JSON.parse(readFileSync(file, "utf8"));
  const bad = [...overBudget(result), ...overClientLimits(result)];
  for (const r of result.rows.filter((x) => x.actions === 1)) console.info(`${r.action} [${r.how}]: ${r.cu} CU`);
  const missing = missingRows(result);
  if (missing.length) console.error(`not measured: ${missing.join(", ")}`);
  if (bad.length || missing.length) {
    for (const r of bad) console.error(`over budget: ${r.action} [${r.how}] used ${r.cu} of ${r.budget}`);
    process.exit(1);
  }
  console.info("every single-action row fits its compute budget");
}
