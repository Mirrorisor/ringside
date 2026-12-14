// Proving bench helpers (phone proving plan, PR 0). The timing itself runs in CI's zk-bench workflow, which needs the built circuits.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { BENCH_CIRCUITS, BENCH_FIXTURE, benchInput, median, medianTimes, proverThreads, reportTable } from "../dist/zk/bench.js";

const root = new URL("../../", import.meta.url);
const fixture = (name) => JSON.parse(readFileSync(new URL(`tests/fixtures/zk/${name}.json`, root), "utf8"));
/** `signal input` names declared in a circuit's main file. */
const signalInputs = (c) => [...readFileSync(new URL(`zk/circuits/${c}.circom`, root), "utf8").matchAll(/signal\s+input\s+(\w+)/g)].map((m) => m[1]).sort();

test("each bench fixture supplies exactly the circuit's inputs", () => {
  for (const c of BENCH_CIRCUITS) {
    const fx = fixture(BENCH_FIXTURE[c]);
    assert.equal(fx.meta.circuit, c);
    const input = benchInput(fx);
    assert.deepEqual(Object.keys(input).sort(), signalInputs(c), c);
    assert.ok(Object.values(input).every((v) => typeof v === "string" && /^\d+$/.test(v)), `${c} inputs are decimal strings`);
  }
});

test("median and per-stage medians", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.ok(Number.isNaN(median([])));
  const t = (w, p, v) => ({ witnessMs: w, proveMs: p, verifyMs: v, totalMs: w + p + v });
  assert.deepEqual(medianTimes([t(1, 10, 1), t(3, 30, 3), t(2, 20, 2)]), t(2, 20, 2));
});

test("prover thread count follows snarkjs", () => {
  assert.equal(proverThreads(8, false), 8);
  assert.equal(proverThreads(8, true), 1);
  assert.equal(proverThreads(0, false), 2);
  assert.equal(proverThreads(128, false), 64);
});

test("report table has one row per circuit, in seconds", () => {
  const t = { witnessMs: 50, proveMs: 300, verifyMs: 20, totalMs: 370 };
  const report = {
    version: 1, startedAt: "2026-12-14T00:00:00.000Z", warmRuns: 3,
    device: { runtime: "browser", agent: "test agent", cores: 8, proverThreads: 1, singleThread: true, deviceMemoryGb: 4, crossOriginIsolated: false, label: "Pixel 7" },
    circuits: BENCH_CIRCUITS.map((circuit) => ({ circuit, cold: { ...t, totalMs: 1234 }, warm: [t], warmMedian: t, verified: true, wasmBytes: 2_000_000, zkeyBytes: 3_200_000, downloadMs: 800 })),
  };
  const lines = reportTable(report).split("\n");
  assert.match(lines[0], /^Pixel 7, test agent; 8 cores, 1 prover thread, 4 GB, not cross-origin isolated\. Warm figures are the median of 3 runs\./);
  const rows = lines.filter((l) => /^\| (open|refresh|settle) \|/.test(l));
  assert.equal(rows.length, 3);
  assert.equal(rows[0], "| open | 1.23 | 0.05 | 0.30 | 0.02 | 0.37 | 2.0 + 3.2 | 0.80 |");
});
