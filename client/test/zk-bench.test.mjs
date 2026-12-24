// Proving bench (phone proving plan, PR 0): the helpers, that the bench page is built only with its own flag and can touch
// nothing real, and, where the proving files are in zk/build, one real run through the page's proving code.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadConfigFromFile } from "vite";
import { BENCH_CIRCUITS, BENCH_FIXTURE, benchCircuit, benchWitness, inProcessWorker, median, reportTable } from "../dist/zk/bench.js";
import { createPageProver } from "../dist/zk/page/proving.js";
import { terminateProver } from "../dist/zk/prove.js";

const root = new URL("../../", import.meta.url);
const client = fileURLToPath(new URL("client/", root));
const read = (p) => readFileSync(new URL(p, root), "utf8");
const fixture = (c) => JSON.parse(read(`tests/fixtures/zk/${BENCH_FIXTURE[c]}.json`));
const vkey = (c) => JSON.parse(read(`zk/spec/vkeys/${c}_vkey.json`));
/** `signal input` names declared in a circuit's main file. */
const signalInputs = (c) => [...read(`zk/circuits/${c}.circom`).matchAll(/signal\s+input\s+(\w+)/g)].map((m) => m[1]).sort();

test("each bench witness comes from a committed fixture and supplies exactly the circuit's inputs", async () => {
  for (const c of BENCH_CIRCUITS) {
    const fx = fixture(c);
    assert.equal(fx.meta.circuit, c);
    assert.deepEqual(Object.keys(await benchWitness(fx)).sort(), signalInputs(c), c);
  }
});

test("median", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.ok(Number.isNaN(median([])));
});

const fakeProof = { a: new Uint8Array(48), b: new Uint8Array(96), c: new Uint8Array(48), publicSignals: [] };

test("the cold proof follows a reset, the warm ones don't, and a proof that does not verify stops the bench", async () => {
  const calls = [];
  const prover = { reset: async () => { calls.push("reset"); }, prove: async () => { calls.push("prove"); return fakeProof; } };
  const r = await benchCircuit("open", {}, {}, prover, { warmRuns: 2, verify: async () => { calls.push("verify"); return true; } });
  assert.deepEqual(calls, ["reset", "prove", "verify", "prove", "verify", "prove", "verify"]);
  assert.deepEqual([r.circuit, r.warmMs.length, r.verified], ["open", 2, true]);
  await assert.rejects(benchCircuit("open", {}, {}, prover, { warmRuns: 1, verify: async () => false }), /did not verify/);
  await assert.rejects(benchCircuit("open", {}, {}, prover, { warmRuns: 0, verify: async () => true }), /at least 1/);
});

test("the report table names the device and where proofs ran", () => {
  const t = reportTable({
    version: 1, startedAt: "2026-12-24T00:00:00.000Z", warmRuns: 3,
    device: { runtime: "browser", agent: "UA", cores: 8, singleThread: false, provedOn: "worker", label: "Test phone" },
    circuits: [{ circuit: "open", coldMs: 1500, warmMs: [500], warmMedianMs: 500, verifyMs: 20, verified: true, wasmBytes: 2_000_000, zkeyBytes: 4_500_000 }],
  });
  assert.match(t, /Test phone, UA; 8 cores, proofs made in the worker/);
  assert.match(t, /\| open \| 1\.50 \| 0\.50 \| 0\.02 \| 2\.0 \+ 4\.5 \| n\/a \|/);
});

/** vite.config.ts as a build would read it with these flags set. */
async function config(flags) {
  const names = ["VITE_ZK_BENCH", "VITE_ZK_PILOT", "VITE_PAPER_ONLY"];
  const before = names.map((n) => process.env[n]);
  for (const n of names) process.env[n] = flags[n] ?? "";
  try {
    return (await loadConfigFromFile({ command: "build", mode: "production" }, `${client}vite.config.ts`, client, "silent")).config;
  } finally {
    names.forEach((n, i) => { if (before[i] === undefined) delete process.env[n]; else process.env[n] = before[i]; });
  }
}
const entries = (c) => Object.keys(c.build.rollupOptions.input).sort();

test("the bench page is built only with VITE_ZK_BENCH, alone and apart from the app", async () => {
  assert.deepEqual(entries(await config({})), ["main"]);
  assert.deepEqual(entries(await config({ VITE_ZK_PILOT: "1", VITE_PAPER_ONLY: "1" })), ["main", "private"]);
  const bench = await config({ VITE_ZK_BENCH: "1" });
  assert.deepEqual(entries(bench), ["bench"]);
  assert.equal(bench.build.outDir, "../dist-bench");
  assert.equal(bench.build.copyPublicDir, false);
  await assert.rejects(config({ VITE_ZK_BENCH: "1", VITE_ZK_PILOT: "1" }), /alone/);
});

test("the bench page has no wallet, key derivation, storage or other origin", () => {
  const src = read("client/app/bench/main.ts") + read("client/src/zk/bench.ts");
  for (const no of [/wallet-standard/, /signMessage|signTransaction/, /signInMessage|deriveKeys|walletKey/, /localStorage|sessionStorage|indexedDB|caches\b/, /XMLHttpRequest|sendBeacon|WebSocket/, /https?:\/\//]) {
    assert.doesNotMatch(src, no);
  }
  assert.match(src, /fetchProvingFile/);
  assert.match(src, /prover-worker\?worker&inline/, "the page's own worker");
  assert.match(src, /createPageProver/);
  assert.match(read("client/app/bench.html"), /connect-src 'self'/);
});

const build = fileURLToPath(new URL("zk/build/", root));
const files = (c) => ({ wasm: `${build}${c}_js/${c}.wasm`, zkey: `${build}${c}_final.zkey` });
const haveFiles = BENCH_CIRCUITS.every((c) => Object.values(files(c)).every((p) => existsSync(p)));

test("real run: proofs made by the page's prover code verify against the program's keys", { skip: !haveFiles && "no proving files in zk/build", timeout: 180_000 }, async () => {
  const page = createPageProver({
    spawn: inProcessWorker,
    files: async (c) => ({ wasm: new Uint8Array(readFileSync(files(c).wasm)), zkey: new Uint8Array(readFileSync(files(c).zkey)) }),
    inThread: () => { throw new Error("the worker path was not used"); },
  });
  const prover = { prove: page.prove, reset: async () => { page.reset(); await terminateProver(); } };
  try {
    for (const c of BENCH_CIRCUITS) {
      const r = await benchCircuit(c, await benchWitness(fixture(c)), vkey(c), prover, {
        warmRuns: 1, wasmBytes: statSync(files(c).wasm).size, zkeyBytes: statSync(files(c).zkey).size,
      });
      assert.ok(r.verified && r.coldMs > 0 && r.warmMedianMs > 0 && r.zkeyBytes > 1e6, c);
    }
  } finally {
    await terminateProver();
  }
});
