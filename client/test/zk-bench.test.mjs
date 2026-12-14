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

test("targets: warm proofs against each phone class", async () => {
  const { checkTargets, targetLines, WARM_TARGET_S } = await import("../dist/zk/bench-targets.js");
  const t = (ms) => ({ witnessMs: 0, proveMs: ms, verifyMs: 0, totalMs: ms });
  const report = {
    version: 1, startedAt: "x", warmRuns: 3, device: { runtime: "node", agent: "a", cores: 4, proverThreads: 4, singleThread: false },
    circuits: [["open", 400], ["refresh", 150], ["settle", 900]].map(([circuit, ms]) => ({ circuit, cold: t(ms), warm: [t(ms)], warmMedian: t(ms), verified: true, wasmBytes: 1, zkeyBytes: 1 })),
  };
  assert.deepEqual(checkTargets(report, "mid").map((c) => [c.what, c.pass]), [["open warm", false], ["refresh warm", true], ["settle warm", false]]);
  assert.deepEqual(checkTargets(report, "budget").map((c) => c.pass), [true, true, true]);
  assert.equal(WARM_TARGET_S.mid.open, 0.3);
  assert.match(targetLines(report, "mid")[0], /^- open warm: 0\.40 s against under 0\.30 s \(mid phones\): misses it$/);
});

test("targets: a full ladder is judged on its time, a short one projected from its slower end", async () => {
  const { checkTargets, LADDER_RUNGS } = await import("../dist/zk/bench-targets.js");
  const base = { version: 1, startedAt: "x", warmRuns: 1, device: { runtime: "node", agent: "a", cores: 4, proverThreads: 4, singleThread: false }, circuits: [] };
  const full = checkTargets({ ...base, ladder: { circuit: "refresh", count: LADDER_RUNGS, totalMs: 39_000, medianMs: 100, firstTenMedianMs: 100, lastTenMedianMs: 200 } }, "mid");
  assert.deepEqual([full[0].what, full[0].measuredS, full[0].pass], ["280-proof ladder", 39, true]);
  const short = checkTargets({ ...base, ladder: { circuit: "refresh", count: 20, totalMs: 2_000, medianMs: 100, firstTenMedianMs: 90, lastTenMedianMs: 150 } }, "mid");
  assert.equal(short[0].what, "280-proof ladder (projected from 20)");
  assert.equal(short[0].measuredS, 42); // 0.15 s, the last ten, times 280
  assert.equal(short[0].pass, false);
});

test("ladder and memory lines in the report table", () => {
  const report = {
    version: 1, startedAt: "x", warmRuns: 1, device: { runtime: "node", agent: "a", cores: 4, proverThreads: 4, singleThread: false }, circuits: [],
    ladder: { circuit: "refresh", count: 280, totalMs: 63_500, medianMs: 220, firstTenMedianMs: 240, lastTenMedianMs: 240 }, peakMemoryMb: 355.6, memorySource: "node-rss",
  };
  const text = reportTable(report);
  assert.match(text, /Ladder: 280 refresh proofs in 63\.5 s, median 0\.22 s each \(first ten 0\.24 s, last ten 0\.24 s\)\./);
  assert.match(text, /Peak memory: 356 MB \(Node resident set\)\./);
});

test("memory sampler keeps the peak", async () => {
  const { startMemorySampler } = await import("../dist/zk/bench.js");
  const values = [5_000_000, 9_000_000, 7_000_000];
  let i = 0;
  const m = startMemorySampler(() => values[Math.min(i++, values.length - 1)], 1);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(m.stop(), 9);
  assert.equal(startMemorySampler(() => undefined).stop(), undefined);
});
