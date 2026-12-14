// Turns one or more measure-compute.mjs result files into the markdown tables of docs/zk-compute.md.
//   node scripts/measure-compute-report.mjs ../docs/measurements/zk-compute-local-*.json
// Limits are the largest measured whole-transaction compute plus 15% (cheaper positions plan, decision 7), rounded up to 1,000.
import { readFileSync } from "node:fs";

const files = process.argv.slice(2);
if (!files.length) { console.error("usage: node scripts/measure-compute-report.mjs result.json..."); process.exit(2); }
const runs = files.map((f) => JSON.parse(readFileSync(f, "utf8")));
const CU_MAX = 1_400_000, MARGIN = 1.15, BASE_FEE = 5000;
const fmt = (n) => Math.round(n).toLocaleString("en-US");
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const h = s.length >> 1; return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2; };
const limit = (cu) => Math.ceil((cu * MARGIN) / 1000) * 1000;

// early runs labelled the combined settle without its signer
const rows = runs.flatMap((r) => r.rows).map((r) => (r.how === "one legacy transaction (PR 1)" ? { ...r, how: "one legacy transaction (owner, 400k budget, PR 1)" } : r));
const groups = new Map();
for (const r of rows) {
  const k = `${r.action}\u0000${r.how}`;
  if (!groups.has(k)) groups.set(k, []);
  groups.get(k).push(r);
}

console.log(`Runs: ${runs.length} (${runs.map((r) => r.measured.slice(0, 16).replace("T", " ") + " UTC").join(", ")}), validator ${runs[0].validator["solana-core"]}, program e_flags ${runs[0].program.elfFlags}.\n`);

console.log("### One action per transaction, as sent today\n");
console.log("| Action | Signer | Samples | Compute units (min / median / max) | Bytes | Accounts | Limit (max + 15%) | Today |");
console.log("|---|---|---|---|---|---|---|---|");
for (const [k, list] of groups) {
  const [action, how] = k.split("\u0000");
  if (!how.startsWith("as sent today") && !how.startsWith("one legacy")) continue;
  const cu = list.map((r) => r.cu);
  const signer = (how.match(/\(([^,)]+)/) ?? [])[1] ?? "";
  const today = /400k/.test(how) ? "400,000" : "none (200,000 default)";
  const bytes = [...new Set(list.map((r) => r.bytes))].join(", ");
  console.log(`| ${action}${how.startsWith("one legacy") ? " (one transaction)" : ""} | ${signer} | ${list.length} | ${fmt(Math.min(...cu))} / ${fmt(median(cu))} / ${fmt(Math.max(...cu))} | ${bytes} | ${list[0].accounts} | ${fmt(limit(Math.max(...cu)))} | ${today} |`);
}

console.log("\n### Batches\n");
console.log("| Action | Transaction | Actions | Compute units | Per action | Bytes | Accounts |");
console.log("|---|---|---|---|---|---|---|");
for (const [k, list] of groups) {
  const [action, how] = k.split("\u0000");
  if (!how.startsWith("batch") && !how.startsWith("single, v1")) continue;
  for (const r of list) console.log(`| ${action} | ${how} | ${r.actions} | ${fmt(r.cu)} | ${fmt(r.cuPerAction)} | ${fmt(r.bytes)} | ${r.accounts} |`);
}

console.log("\n### How many fit in one transaction\n");
console.log("| Action | Compute per action (largest batch) | Legacy | v1 | v1 with the 15% margin | Signature fee per action, legacy / v1 |");
console.log("|---|---|---|---|---|---|");
const cap = runs[runs.length - 1].capacity;
for (const [action, c] of Object.entries(cap)) {
  const cuAll = Math.max(...runs.map((r) => r.capacity[action]?.cuPerAction ?? 0));
  const byCuMargin = Math.floor(CU_MAX / (cuAll * MARGIN));
  const v1m = Math.min(c.v1, byCuMargin);
  const legacyM = Math.min(c.legacy, byCuMargin);
  console.log(`| ${action} | ${fmt(cuAll)} | ${c.legacy} (${c.legacyLimit}) | ${c.v1} (${c.v1Limit}) | ${v1m} | ${fmt(BASE_FEE / legacyM)} / ${fmt(BASE_FEE / v1m)} lamports |`);
}
const rent = runs[0].rent;
console.log(`\nPosition account: ${rent.zkAccountBytes} bytes, ${fmt(rent.zkAccountLamports)} lamports of rent on this validator.`);
