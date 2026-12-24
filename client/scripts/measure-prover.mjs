// Times the client prover in Node for each circuit: witness from the committed fixture's inputs, then
// snarkjs groth16.fullProve with the dev keys in zk/build, as the page's prover does (prove() in src/zk/prove.ts).
//
//   npm run build && node scripts/measure-prover.mjs [--runs 5] [--out ../docs/measurements/zk-prover-<curve>-<date>.json]
//
// Needs the dev keys (cd zk && npm run setup:dev). Browsers run the same wasm prover, usually slower than Node.
import { readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import { benchWitness } from "../dist/zk/bench.js";
import { prove, terminateProver } from "../dist/zk/prove.js";
import { ZK_CURVE } from "../dist/zk/curve.js";

const argv = process.argv.slice(2);
const opt = (name, dflt) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : dflt; };
const RUNS = Number(opt("runs", "5"));
const OUT = opt("out", "");

const build = new URL("../../zk/build/", import.meta.url).pathname;
const files = (c) => ({ wasm: `${build}${c}_js/${c}.wasm`, zkey: `${build}${c}_final.zkey` });
const fx = (n) => JSON.parse(readFileSync(new URL(`../../tests/fixtures/zk/${n}.json`, import.meta.url)));
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const results = [];
for (const [circuit, name] of [["open", "open_long_ok"], ["refresh", "refresh_ok"], ["settle", "settle_win"]]) {
  const w = await benchWitness(fx(name));
  await prove(circuit, w, files(circuit)); // warm-up: loads the curve's wasm and fills caches
  const ms = [];
  for (let r = 0; r < RUNS; r++) {
    const t = performance.now();
    const out = await prove(circuit, w, files(circuit));
    ms.push(Math.round(performance.now() - t));
    if (r === 0) console.info(`[prover] ${circuit}: proof ${out.a.length}/${out.b.length}/${out.c.length} bytes`);
  }
  const row = { circuit, runsMs: ms, medianMs: median(ms), zkeyBytes: statSync(files(circuit).zkey).size, wasmBytes: statSync(files(circuit).wasm).size };
  console.info(`[prover] ${circuit}: median ${row.medianMs} ms over ${RUNS} (${ms.join(", ")}), zkey ${(row.zkeyBytes / 1e6).toFixed(2)} MB`);
  results.push(row);
}
await terminateProver();

const report = { curve: ZK_CURVE.name, when: new Date().toISOString(), node: process.version, cpus: os.cpus().length, cpu: os.cpus()[0]?.model, results };
if (OUT) { writeFileSync(OUT, JSON.stringify(report, null, 2) + "\n"); console.info(`[prover] wrote ${OUT}`); }
