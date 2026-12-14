// Proving bench in Node (phone proving plan, PR 0): the same timings as the bench page (app/bench.html), on this machine.
//   npm run zk:bench                       three warm runs per circuit, table on stdout
//   npm run zk:bench -- --runs 10 --json out.json --single-thread --label "CI runner"
//   npm run zk:bench -- --ladder 280 --class budget      also time a 280-proof refresh ladder, and check the budget-phone targets
// Needs the circuit files in zk/build (cd zk && npm run build:circuits). Exits 1 if any proof fails to verify.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BENCH_CIRCUITS, BENCH_FIXTURE, benchInput, benchCircuit, benchLadder, proverThreads, reportTable, startMemorySampler } from "../dist/zk/bench.js";
import { PHONE_CLASSES, targetLines } from "../dist/zk/bench-targets.js";
import { terminateProver } from "../dist/zk/prove.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const arg = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const warmRuns = Number(arg("--runs") ?? 3);
const singleThread = args.includes("--single-thread");
const build = path.resolve(arg("--build") ?? path.join(here, "../../zk/build"));
const fixtures = path.join(here, "../../tests/fixtures/zk");
const out = arg("--json");
const ladder = Number(arg("--ladder") ?? 0);
const cls = arg("--class") ?? "mid";
if (!Number.isInteger(warmRuns) || warmRuns < 1) { console.error("zk-bench: --runs must be a whole number, 1 or more"); process.exit(2); }
if (!Number.isInteger(ladder) || ladder < 0) { console.error("zk-bench: --ladder must be a whole number of proofs"); process.exit(2); }
if (!PHONE_CLASSES.includes(cls)) { console.error(`zk-bench: --class must be one of ${PHONE_CLASSES.join(", ")}`); process.exit(2); }

const files = (c) => ({ wasm: path.join(build, `${c}_js/${c}.wasm`), zkey: path.join(build, `${c}_final.zkey`) });
const missing = BENCH_CIRCUITS.flatMap((c) => Object.values(files(c))).filter((p) => !fs.existsSync(p));
if (missing.length) {
  console.error(`zk-bench: missing circuit files:\n  ${missing.join("\n  ")}\nBuild them first (cd zk && npm run build:circuits), then rerun.`);
  process.exit(1);
}

const cores = os.cpus().length;
const device = {
  runtime: "node", agent: `node ${process.version} ${process.platform}/${process.arch} (${os.cpus()[0]?.model?.trim() ?? "unknown cpu"})`,
  cores, proverThreads: proverThreads(cores, singleThread), singleThread, ...(arg("--label") ? { label: arg("--label") } : {}),
};
const report = { version: 1, startedAt: new Date().toISOString(), device, warmRuns, circuits: [] };
let failed = false;
const fixture = (c) => JSON.parse(fs.readFileSync(path.join(fixtures, `${BENCH_FIXTURE[c]}.json`), "utf8"));
const memory = startMemorySampler(() => process.memoryUsage().rss);
for (const c of BENCH_CIRCUITS) {
  const fx = fixture(c);
  try {
    report.circuits.push(await benchCircuit(c, benchInput(fx), files(c), {
      warmRuns, singleThread, sizeOf: (p) => fs.statSync(p).size,
      onProgress: (circuit, run, t) => console.error(`zk-bench: ${circuit} ${run === "cold" ? "cold" : `warm ${run}`}: ${(t.totalMs / 1000).toFixed(3)} s`),
    }));
  } catch (e) {
    failed = true;
    console.error(`zk-bench: ${c} failed: ${e instanceof Error ? e.message : e}`);
  }
}
if (ladder > 0 && !failed) {
  try {
    report.ladder = await benchLadder(benchInput(fixture("refresh")), files("refresh"), {
      count: ladder, singleThread, onProgress: (done) => { if (done % 20 === 0 || done === ladder) console.error(`zk-bench: ladder ${done} of ${ladder}`); },
    });
  } catch (e) {
    failed = true;
    console.error(`zk-bench: ladder failed: ${e instanceof Error ? e.message : e}`);
  }
}
report.peakMemoryMb = memory.stop();
report.memorySource = "node-rss";
await terminateProver();
console.log(reportTable(report));
console.log(`\nTargets for ${cls} phones (this machine is not a phone; see docs/zk-proving-bench.md):\n${targetLines(report, cls).join("\n")}`);
if (out) fs.writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
process.exit(failed ? 1 : 0); // snarkjs keeps its wasm worker threads alive
