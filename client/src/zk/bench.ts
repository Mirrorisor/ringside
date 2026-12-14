// Proving bench (phone proving plan, PR 0). Times the three stages of a proof (witness, prove, verify) for each circuit, once cold
// and then warm, on whatever runs it: the bench page on a phone (app/bench.html) or Node (scripts/zk-bench.mjs, also run in CI).
// Inputs are the committed DEV proof fixtures (tests/fixtures/zk), never a real position, so a report holds no secret and can be shared.
import * as snarkjs from "snarkjs";
import type { Circuit, ProverFiles } from "./prove.js";
import { terminateProver } from "./prove.js";

export const BENCH_CIRCUITS: readonly Circuit[] = ["open", "refresh", "settle"];
/** Which committed fixture each circuit is timed with. */
export const BENCH_FIXTURE: Record<Circuit, string> = { open: "open_long_ok", refresh: "refresh_ok", settle: "settle_win" };

/** The part of a tests/fixtures/zk/*.json file the bench reads. */
export interface BenchFixture { meta: { circuit: string; inputs: Record<string, string>; keyHalves: Record<string, string> } }

/** Circuit input from a fixture: every input it records plus the key halves, minus widthBps (bookkeeping, not a signal). */
export function benchInput(fx: BenchFixture): Record<string, string> {
  const { widthBps: _w, ...inputs } = fx.meta.inputs;
  void _w;
  return { ...inputs, ...fx.meta.keyHalves };
}

export interface StageTimes { witnessMs: number; proveMs: number; verifyMs: number; totalMs: number }
export interface CircuitBench {
  circuit: Circuit;
  /** First proof after the prover threads were stopped: includes starting them and compiling the curve code. */
  cold: StageTimes;
  warm: StageTimes[];
  /** Per-stage median of the warm runs. */
  warmMedian: StageTimes;
  /** Every proof (cold and warm) verified against the key's own verifying key. */
  verified: boolean;
  wasmBytes: number;
  zkeyBytes: number;
  /** Browser only: time to download the two files, bypassing the HTTP cache. */
  downloadMs?: number;
}
export interface DeviceInfo {
  runtime: "browser" | "node";
  /** Browser user agent, or "node <version> <platform>/<arch>". */
  agent: string;
  /** Logical cores the runtime reports (navigator.hardwareConcurrency or os.cpus). */
  cores: number;
  /** Prover threads snarkjs uses: 1 in single-thread mode, otherwise the core count (snarkjs caps it at 64). */
  proverThreads: number;
  singleThread: boolean;
  /** Browser only, where the browser reports it (Chrome on Android): rounded RAM in GB. */
  deviceMemoryGb?: number;
  /** Browser only: whether the page is cross-origin isolated (shared-memory threads possible). */
  crossOriginIsolated?: boolean;
  /** Free text the person running it adds, e.g. the phone model. */
  label?: string;
}
/** A watchtower-style ladder: many refresh proofs back to back on one warm prover (phone proving plan PR 1). */
export interface LadderBench {
  circuit: "refresh";
  count: number;
  totalMs: number;
  medianMs: number;
  /** Median of the first and last ten proofs: a phone that heats up slows down, which one proof never shows. */
  firstTenMedianMs: number;
  lastTenMedianMs: number;
}
export interface BenchReport {
  version: 1;
  startedAt: string;
  device: DeviceInfo;
  warmRuns: number;
  circuits: CircuitBench[];
  ladder?: LadderBench;
  /** Highest memory seen while proving: Node's resident set size, or the JS heap where the browser reports it (Chrome). */
  peakMemoryMb?: number;
  memorySource?: "node-rss" | "js-heap";
}

export const median = (xs: number[]): number => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
export const medianTimes = (runs: StageTimes[]): StageTimes => ({
  witnessMs: median(runs.map((r) => r.witnessMs)),
  proveMs: median(runs.map((r) => r.proveMs)),
  verifyMs: median(runs.map((r) => r.verifyMs)),
  totalMs: median(runs.map((r) => r.totalMs)),
});
export const proverThreads = (cores: number, singleThread: boolean): number => (singleThread ? 1 : Math.min(cores > 0 ? cores : 2, 64));

const now = (): number => performance.now();
const size = (x: Uint8Array | string, sizeOf?: (p: string) => number): number => (typeof x === "string" ? (sizeOf ? sizeOf(x) : 0) : x.byteLength);

/** One proof, stage by stage. Throws if the proof does not verify (a bench that times a failing proof would mislead). */
export async function timeProof(input: Record<string, string>, files: ProverFiles, vkey: unknown, singleThread: boolean): Promise<StageTimes> {
  const t0 = now();
  const wtns: { type: "mem"; data?: Uint8Array } = { type: "mem" };
  await snarkjs.wtns.calculate(input, files.wasm, wtns);
  const t1 = now();
  const { proof, publicSignals } = await snarkjs.groth16.prove(files.zkey, wtns, undefined, { singleThread });
  const t2 = now();
  const ok = await snarkjs.groth16.verify(vkey, publicSignals, proof);
  const t3 = now();
  if (!ok) throw new Error("bench proof did not verify");
  return { witnessMs: t1 - t0, proveMs: t2 - t1, verifyMs: t3 - t2, totalMs: t3 - t0 };
}

export interface BenchOptions {
  warmRuns: number;
  singleThread: boolean;
  /** Node: file size for a path. */
  sizeOf?: (path: string) => number;
  /** Called after every proof, for a progress line. */
  onProgress?: (circuit: Circuit, run: "cold" | number, t: StageTimes) => void;
}

/** Cold proof (prover threads stopped first), then warmRuns warm proofs, for one circuit. */
export async function benchCircuit(circuit: Circuit, input: Record<string, string>, files: ProverFiles, opts: BenchOptions): Promise<CircuitBench> {
  if (!(opts.warmRuns >= 1)) throw new Error("warmRuns must be at least 1");
  const vkey = await snarkjs.zKey.exportVerificationKey(files.zkey);
  await terminateProver();
  const cold = await timeProof(input, files, vkey, opts.singleThread);
  opts.onProgress?.(circuit, "cold", cold);
  const warm: StageTimes[] = [];
  for (let i = 0; i < opts.warmRuns; i++) {
    const t = await timeProof(input, files, vkey, opts.singleThread);
    warm.push(t);
    opts.onProgress?.(circuit, i + 1, t);
  }
  return {
    circuit, cold, warm, warmMedian: medianTimes(warm), verified: true,
    wasmBytes: size(files.wasm, opts.sizeOf), zkeyBytes: size(files.zkey, opts.sizeOf),
  };
}

/**
 * count refresh proofs back to back, as a watchtower ladder does (160 to 280 in phase 1). Every input is the same fixture: a real ladder
 * varies the price range per rung, which changes no constraint, so the cost per proof is the same.
 */
export async function benchLadder(input: Record<string, string>, files: ProverFiles, opts: { count: number; singleThread: boolean; onProgress?: (done: number, t: StageTimes) => void }): Promise<LadderBench> {
  if (!(opts.count >= 1)) throw new Error("ladder count must be at least 1");
  const vkey = await snarkjs.zKey.exportVerificationKey(files.zkey);
  const times: number[] = [];
  const t0 = now();
  for (let i = 0; i < opts.count; i++) {
    const t = await timeProof(input, files, vkey, opts.singleThread);
    times.push(t.totalMs);
    opts.onProgress?.(i + 1, t);
  }
  return {
    circuit: "refresh", count: opts.count, totalMs: now() - t0, medianMs: median(times),
    firstTenMedianMs: median(times.slice(0, 10)), lastTenMedianMs: median(times.slice(-10)),
  };
}

/** Samples memory every intervalMs until stopped; returns the peak in MB, or undefined where read() gives nothing. */
export function startMemorySampler(read: () => number | undefined, intervalMs = 50): { stop: () => number | undefined } {
  let peak: number | undefined;
  const take = () => { const v = read(); if (v != null && Number.isFinite(v)) peak = Math.max(peak ?? 0, v); };
  take();
  const timer = setInterval(take, intervalMs);
  return { stop: () => { clearInterval(timer); take(); return peak == null ? undefined : peak / 1_000_000; } };
}

const s = (ms: number): string => (ms / 1000).toFixed(ms < 10_000 ? 2 : 1);
const mb = (b: number): string => (b / 1_000_000).toFixed(1);

/** Markdown table of a report: one row per circuit, seconds. The same shape docs/zk-proving-bench.md uses. */
export function reportTable(r: BenchReport): string {
  const head = "| circuit | cold total s | warm witness s | warm prove s | warm verify s | warm total s | wasm + zkey MB | download s |";
  const rule = "|---|---|---|---|---|---|---|---|";
  const rows = r.circuits.map((c) => `| ${c.circuit} | ${s(c.cold.totalMs)} | ${s(c.warmMedian.witnessMs)} | ${s(c.warmMedian.proveMs)} | ${s(c.warmMedian.verifyMs)} | ${s(c.warmMedian.totalMs)} | ${mb(c.wasmBytes)} + ${mb(c.zkeyBytes)} | ${c.downloadMs == null ? "n/a" : s(c.downloadMs)} |`);
  const d = r.device;
  const dev = `${d.label ? `${d.label}, ` : ""}${d.agent}; ${d.cores} cores, ${d.proverThreads} prover thread${d.proverThreads === 1 ? "" : "s"}${d.deviceMemoryGb ? `, ${d.deviceMemoryGb} GB` : ""}${d.crossOriginIsolated == null ? "" : d.crossOriginIsolated ? ", cross-origin isolated" : ", not cross-origin isolated"}`;
  const extra: string[] = [];
  if (r.ladder) {
    const l = r.ladder;
    extra.push("", `Ladder: ${l.count} refresh proofs in ${s(l.totalMs)} s, median ${s(l.medianMs)} s each (first ten ${s(l.firstTenMedianMs)} s, last ten ${s(l.lastTenMedianMs)} s).`);
  }
  if (r.peakMemoryMb != null) extra.push("", `Peak memory: ${Math.round(r.peakMemoryMb)} MB (${r.memorySource === "node-rss" ? "Node resident set" : "JS heap as the browser reports it; proving memory outside the heap is not counted"}).`);
  return [`${dev}. Warm figures are the median of ${r.warmRuns} run${r.warmRuns === 1 ? "" : "s"}. Run ${r.startedAt}.`, "", head, rule, ...rows, ...extra].join("\n");
}
