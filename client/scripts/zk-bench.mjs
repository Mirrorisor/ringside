// Proving bench in Node (phone proving plan, PR 0): the timings of the bench page (app/bench.html) on this machine, through the same
// prover code, with the worker in-process.
//   npm run zk:bench                       three warm runs per circuit, table on stdout
//   npm run zk:bench -- --runs 10 --json out.json --single-thread --label "laptop"
// Needs the proving files that match vk.rs in zk/build (docs/zk-devnet.md step 3). Exits 1 if any proof fails to verify.
// measure-prover.mjs is the shorter measurement behind docs/measurements (warm fullProve only).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as snarkjs from "snarkjs";
import { BENCH_CIRCUITS, BENCH_FIXTURE, benchCircuit, benchWitness, inProcessWorker, reportTable } from "../dist/zk/bench.js";
import { createPageProver } from "../dist/zk/page/proving.js";
import { terminateProver } from "../dist/zk/prove.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const args = process.argv.slice(2);
const arg = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const warmRuns = Number(arg("--runs") ?? 3);
const singleThread = args.includes("--single-thread");
const build = path.resolve(arg("--build") ?? path.join(root, "zk/build"));
const out = arg("--json");
if (!Number.isInteger(warmRuns) || warmRuns < 1) { console.error("zk-bench: --runs must be a whole number, 1 or more"); process.exit(2); }

const files = (c) => ({ wasm: path.join(build, `${c}_js/${c}.wasm`), zkey: path.join(build, `${c}_final.zkey`) });
const missing = BENCH_CIRCUITS.flatMap((c) => Object.values(files(c))).filter((p) => !fs.existsSync(p));
if (missing.length) {
  console.error(`zk-bench: missing circuit files:\n  ${missing.join("\n  ")}\nCopy the kept proving files that match vk.rs into zk/build (docs/zk-devnet.md step 3), then rerun.`);
  process.exit(1);
}
const json = (p) => JSON.parse(fs.readFileSync(path.join(root, p), "utf8"));
const bytes = (p) => new Uint8Array(fs.readFileSync(p));
const page = createPageProver({
  spawn: inProcessWorker,
  files: async (c) => ({ wasm: bytes(files(c).wasm), zkey: bytes(files(c).zkey) }),
  inThread: () => Promise.reject(new Error("the in-process worker failed")),
});
const prover = {
  prove: page.prove,
  async reset() {
    page.reset();
    await terminateProver();
    // snarkjs reuses the curve it finds here, so building it single-threaded first holds every later proof to one thread.
    if (singleThread) globalThis.curve_bls12381 = await snarkjs.curves.getCurveFromName("bls12381", { singleThread: true });
  },
};

const device = {
  runtime: "node", agent: `node ${process.version} ${process.platform}/${process.arch} (${os.cpus()[0]?.model?.trim() ?? "unknown cpu"})`,
  cores: os.cpus().length, singleThread, provedOn: "worker", ...(arg("--label") ? { label: arg("--label") } : {}),
};
const report = { version: 1, startedAt: new Date().toISOString(), device, warmRuns, circuits: [] };
let failed = false;
for (const c of BENCH_CIRCUITS) {
  try {
    report.circuits.push(await benchCircuit(c, await benchWitness(json(`tests/fixtures/zk/${BENCH_FIXTURE[c]}.json`)), json(`zk/spec/vkeys/${c}_vkey.json`), prover, {
      warmRuns, wasmBytes: fs.statSync(files(c).wasm).size, zkeyBytes: fs.statSync(files(c).zkey).size,
      onProgress: (circuit, run, ms) => console.error(`zk-bench: ${circuit} ${run === "cold" ? "cold" : `warm ${run}`}: ${(ms / 1000).toFixed(3)} s`),
    }));
  } catch (e) {
    failed = true;
    console.error(`zk-bench: ${c} failed: ${e instanceof Error ? e.message : e}`);
  }
}
await terminateProver();
console.log(reportTable(report));
if (out) fs.writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
process.exit(failed ? 1 : 0); // snarkjs keeps its wasm worker threads alive
