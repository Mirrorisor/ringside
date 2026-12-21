// Times the client prover in Node for each circuit: witness from the committed fixture's inputs, then
// snarkjs groth16.fullProve with the dev keys in zk/build, as the page's prover does (prove() in src/zk/prove.ts).
//
//   npm run build && node scripts/measure-prover.mjs [--runs 5] [--out ../docs/measurements/zk-prover-<curve>-<date>.json]
//
// Needs the dev keys (cd zk && npm run setup:dev). Browsers run the same wasm prover, usually slower than Node.
import { readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import { PublicKey } from "@solana/web3.js";
import { openWitness, refreshWitness, settleWitness } from "../dist/zk/inputs.js";
import { prove, terminateProver } from "../dist/zk/prove.js";
import { ZK_CURVE } from "../dist/zk/curve.js";

const argv = process.argv.slice(2);
const opt = (name, dflt) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : dflt; };
const RUNS = Number(opt("runs", "5"));
const OUT = opt("out", "");

const build = new URL("../../zk/build/", import.meta.url).pathname;
const files = (c) => ({ wasm: `${build}${c}_js/${c}.wasm`, zkey: `${build}${c}_final.zkey` });
const fx = (n) => JSON.parse(readFileSync(new URL(`../../tests/fixtures/zk/${n}.json`, import.meta.url)));
const B = (x) => BigInt(x);
const pk = (s) => new PublicKey(s);

async function witness(name) {
  const m = fx(name).meta, i = m.inputs;
  const c = { posSecret: B(i.ownerSecret), salt: B(i.salt), side: B(i.side), N: B(i.N), C: B(i.C), account: pk(m.keys.account),
    owner: pk(m.keys.owner), seq: B(i.seq), paramsVersion: B(i.paramsVersion) };
  if (m.circuit === "open") return openWitness({ ...c, bandLo: B(i.bandLo), bandHi: B(i.bandHi), lo: B(i.lo), hi: B(i.hi), Fmax: B(i.Fmax),
    maintBps: B(i.maintBps), maxLev: B(i.maxLev), maxNotional: B(i.maxNotional) });
  if (m.circuit === "refresh") return refreshWitness({ ...c, E: B(i.E), Isnap: B(i.Isnap), Inow: B(i.Inow), Fmax: B(i.Fmax), lo: B(i.lo), hi: B(i.hi), maintBps: B(i.maintBps) });
  return settleWitness({ ...c, E: B(i.E), M: B(i.M), Isnap: B(i.Isnap), Iclose: B(i.Iclose), P: B(i.P), maxPayoutMult: B(i.maxPayoutMult), dest: pk(m.keys.dest) });
}

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const results = [];
for (const [circuit, name] of [["open", "open_long_ok"], ["refresh", "refresh_ok"], ["settle", "settle_win"]]) {
  const w = await witness(name);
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
