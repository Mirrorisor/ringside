// Proving bench (phone proving plan, PR 0). Times each circuit's proof through the private page's own proving code
// (page/proving.ts and the worker behind it), once cold and then warm, on whatever runs it: the bench page on a phone
// (app/bench.html) or Node (scripts/zk-bench.mjs, where the worker is in-process). Inputs are the committed DEV proof
// fixtures (tests/fixtures/zk), never a real position, so a report holds no secret and can be shared.
import * as snarkjs from "snarkjs";
import { bls12_381 } from "@noble/curves/bls12-381.js";
import { PublicKey } from "@solana/web3.js";
import { openWitness, refreshWitness, settleWitness, type Witness } from "./inputs.js";
import { prove, type Circuit, type ZkProofBytes } from "./prove.js";
import { makeProverHandler, type ProverRequest, type WorkerLike } from "./prover-worker-core.js";

export const BENCH_CIRCUITS: readonly Circuit[] = ["open", "refresh", "settle"];
/** Which committed fixture each circuit is timed with. */
export const BENCH_FIXTURE: Record<Circuit, string> = { open: "open_long_ok", refresh: "refresh_ok", settle: "settle_win" };

/** The part of a tests/fixtures/zk/*.json file the bench reads. */
export interface BenchFixture { meta: { circuit: string; inputs: Record<string, string>; keys: Record<string, string> } }

/** The fixture's inputs, built into a witness by the same functions the page uses (inputs.ts). */
export async function benchWitness({ meta: m }: BenchFixture): Promise<Witness> {
  const i = m.inputs, B = BigInt, pk = (s: string) => new PublicKey(s);
  const c = { posSecret: B(i.ownerSecret), salt: B(i.salt), side: B(i.side), N: B(i.N), C: B(i.C), account: pk(m.keys.account),
    owner: pk(m.keys.owner), seq: B(i.seq), paramsVersion: B(i.paramsVersion) };
  if (m.circuit === "open") return openWitness({ ...c, bandLo: B(i.bandLo), bandHi: B(i.bandHi), lo: B(i.lo), hi: B(i.hi), Fmax: B(i.Fmax),
    maintBps: B(i.maintBps), maxLev: B(i.maxLev), maxNotional: B(i.maxNotional) });
  if (m.circuit === "refresh") return refreshWitness({ ...c, E: B(i.E), Isnap: B(i.Isnap), Inow: B(i.Inow), Fmax: B(i.Fmax), lo: B(i.lo), hi: B(i.hi), maintBps: B(i.maintBps) });
  return settleWitness({ ...c, E: B(i.E), M: B(i.M), Isnap: B(i.Isnap), Iclose: B(i.Iclose), P: B(i.P), maxPayoutMult: B(i.maxPayoutMult), dest: pk(m.keys.dest) });
}

/** The program's wire proof back in the shape snarkjs verifies (the wire form holds -A: prove.ts). */
export function snarkProof(p: ZkProofBytes): unknown {
  const s = (x: bigint) => x.toString();
  const g1 = (b: Uint8Array, negate = false) => {
    const point = bls12_381.G1.Point.fromBytes(b);
    const q = (negate ? point.negate() : point).toAffine();
    return [s(q.x), s(q.y), "1"];
  };
  const q = bls12_381.G2.Point.fromBytes(p.b).toAffine();
  return { pi_a: g1(p.a, true), pi_b: [[s(q.x.c0), s(q.x.c1)], [s(q.y.c0), s(q.y.c1)], ["1", "0"]], pi_c: g1(p.c), protocol: "groth16", curve: "bls12381" };
}

/** Checks a proof against a verifying key (zk/spec/vkeys, the ones the program holds). */
export const verifyProof = (vkey: unknown, p: ZkProofBytes): Promise<boolean> => snarkjs.groth16.verify(vkey, p.publicSignals, snarkProof(p));

/**
 * Where there is no Web Worker (Node): the worker's own handler behind the Worker interface, so the page's prover sends
 * the same messages to the same code. Only the thread boundary is missing.
 */
export function inProcessWorker(): WorkerLike {
  const handle = makeProverHandler(prove);
  const w: WorkerLike = {
    onmessage: null,
    postMessage(msg) { void handle(structuredClone(msg) as ProverRequest).then((data) => w.onmessage?.({ data })); },
  };
  return w;
}

export interface BenchProver {
  prove(circuit: Circuit, witness: Witness): Promise<ZkProofBytes>;
  /** Stops the worker and the prover threads, so the next proof is a cold one. */
  reset(): Promise<void>;
}

export interface CircuitBench {
  circuit: Circuit;
  /** First proof after a reset: starting the worker, handing it the files and building the curve code. No download. */
  coldMs: number;
  warmMs: number[];
  warmMedianMs: number;
  /** Median time to check a proof on this device (not part of a proof on the page). */
  verifyMs: number;
  /** Every proof (cold and warm) verified against the program's verifying key. */
  verified: boolean;
  wasmBytes: number;
  zkeyBytes: number;
  /** Browser only: time the page's loader took to fetch and hash-check the two files (the browser's HTTP cache may serve them). */
  loadMs?: number;
}
export interface DeviceInfo {
  runtime: "browser" | "node";
  /** Browser user agent, or "node <version> <platform>/<arch>". */
  agent: string;
  /** Logical cores the runtime reports (navigator.hardwareConcurrency or os.cpus). */
  cores: number;
  /** Node only (--single-thread). The page proves as the private page does, which has no such switch. */
  singleThread: boolean;
  /** "page thread" means the worker could not be used and the page fell back, as the private page would. */
  provedOn: "worker" | "page thread";
  /** Browser only, where the browser reports it (Chrome): rounded RAM in GB. */
  deviceMemoryGb?: number;
  /** Free text the person running it adds, e.g. the phone model. */
  label?: string;
}
/** A watchtower-style ladder: many refresh proofs back to back on one warm prover (phone proving plan PR 1). */
export interface LadderBench {
  circuit: "refresh";
  count: number;
  /** Sum of the proving times. */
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
  /** Node only: the highest resident set size seen while proving. A page cannot measure the memory of the worker that proves. */
  peakMemoryMb?: number;
}

export const median = (xs: number[]): number => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** One proof, timed, then checked. Throws if it does not verify (a bench that times a failing proof would mislead). */
export async function timeProof(
  circuit: Circuit, witness: Witness, vkey: unknown, prover: BenchProver, verify = verifyProof,
): Promise<{ proveMs: number; verifyMs: number }> {
  const t0 = performance.now();
  const proof = await prover.prove(circuit, witness);
  const t1 = performance.now();
  if (!(await verify(vkey, proof))) throw new Error("bench proof did not verify");
  return { proveMs: t1 - t0, verifyMs: performance.now() - t1 };
}

export interface BenchOptions {
  warmRuns: number;
  wasmBytes?: number;
  zkeyBytes?: number;
  verify?: typeof verifyProof;
  /** Called after every proof, for a progress line. */
  onProgress?: (circuit: Circuit, run: "cold" | number, proveMs: number) => void;
}

/** A cold proof (after a reset), then warmRuns warm ones, for one circuit. */
export async function benchCircuit(circuit: Circuit, witness: Witness, vkey: unknown, prover: BenchProver, opts: BenchOptions): Promise<CircuitBench> {
  if (!(opts.warmRuns >= 1)) throw new Error("warmRuns must be at least 1");
  await prover.reset();
  const cold = await timeProof(circuit, witness, vkey, prover, opts.verify);
  opts.onProgress?.(circuit, "cold", cold.proveMs);
  const warm: number[] = [], checks = [cold.verifyMs];
  for (let i = 0; i < opts.warmRuns; i++) {
    const t = await timeProof(circuit, witness, vkey, prover, opts.verify);
    warm.push(t.proveMs);
    checks.push(t.verifyMs);
    opts.onProgress?.(circuit, i + 1, t.proveMs);
  }
  return {
    circuit, coldMs: cold.proveMs, warmMs: warm, warmMedianMs: median(warm), verifyMs: median(checks), verified: true,
    wasmBytes: opts.wasmBytes ?? 0, zkeyBytes: opts.zkeyBytes ?? 0,
  };
}

/**
 * count refresh proofs back to back, as a watchtower ladder is built (ladder-builder.ts). Every input is the same fixture: a real ladder
 * varies the price range per rung, which changes no constraint. Each proof is checked too, outside the timed part.
 */
export async function benchLadder(
  witness: Witness, vkey: unknown, prover: BenchProver, opts: { count: number; verify?: typeof verifyProof; onProgress?: (done: number) => void },
): Promise<LadderBench> {
  if (!(opts.count >= 1)) throw new Error("ladder count must be at least 1");
  const times: number[] = [];
  for (let i = 0; i < opts.count; i++) {
    times.push((await timeProof("refresh", witness, vkey, prover, opts.verify)).proveMs);
    opts.onProgress?.(i + 1);
  }
  return {
    circuit: "refresh", count: opts.count, totalMs: times.reduce((a, b) => a + b, 0), medianMs: median(times),
    firstTenMedianMs: median(times.slice(0, 10)), lastTenMedianMs: median(times.slice(-10)),
  };
}

/** Samples memory every intervalMs until stopped; returns the peak in MB. */
export function startMemorySampler(readBytes: () => number, intervalMs = 50): { stop: () => number } {
  let peak = readBytes();
  const take = () => { peak = Math.max(peak, readBytes()); };
  const timer = setInterval(take, intervalMs);
  return { stop: () => { clearInterval(timer); take(); return peak / 1_000_000; } };
}

const s = (ms: number): string => (ms / 1000).toFixed(ms < 10_000 ? 2 : 1);
const mb = (b: number): string => (b / 1_000_000).toFixed(1);

/** Markdown table of a report: one row per circuit, seconds. The same shape docs/zk-proving-bench.md uses. */
export function reportTable(r: BenchReport): string {
  const head = "| circuit | cold s | warm s | verify s | wasm + zkey MB | load s |";
  const rule = "|---|---|---|---|---|---|";
  const rows = r.circuits.map((c) => `| ${c.circuit} | ${s(c.coldMs)} | ${s(c.warmMedianMs)} | ${s(c.verifyMs)} | ${mb(c.wasmBytes)} + ${mb(c.zkeyBytes)} | ${c.loadMs == null ? "n/a" : s(c.loadMs)} |`);
  const d = r.device;
  const dev = `${d.label ? `${d.label}, ` : ""}${d.agent}; ${d.cores} cores${d.deviceMemoryGb ? `, ${d.deviceMemoryGb} GB` : ""}${d.singleThread ? ", one prover thread" : ""}, proofs made ${d.provedOn === "worker" ? "in the worker" : "on the page thread (no worker)"}`;
  const extra: string[] = [];
  if (r.ladder) {
    const l = r.ladder;
    extra.push("", `Ladder: ${l.count} refresh proofs in ${s(l.totalMs)} s, median ${s(l.medianMs)} s each (first ten ${s(l.firstTenMedianMs)} s, last ten ${s(l.lastTenMedianMs)} s).`);
  }
  if (r.peakMemoryMb != null) extra.push("", `Peak memory: ${Math.round(r.peakMemoryMb)} MB (Node resident set).`);
  return [`${dev}. Warm figures are the median of ${r.warmRuns} run${r.warmRuns === 1 ? "" : "s"}. Run ${r.startedAt}.`, "", head, rule, ...rows, ...extra].join("\n");
}
