/// <reference types="vite/client" />
/**
 * Ringside proving bench page (phone proving plan, PR 0 and 1). Times a proof of each of the three circuits on this device, cold and warm,
 * and optionally a watchtower ladder, checks them against the phone targets and shows a report to copy into docs/zk-proving-bench.md. Proofs are made by the pilot page's own prover (the same worker, file loader and
 * time limits) from the committed DEV fixtures (tests/fixtures/zk), never a real position: nothing here is secret, nothing is stored and
 * nothing is sent anywhere. Built only with VITE_ZK_BENCH=1 (vite.config.ts).
 */
import "../polyfills";
import { BENCH_CIRCUITS, benchCircuit, benchLadder, benchWitness, reportTable, type BenchFixture, type BenchProver, type BenchReport, type DeviceInfo } from "../../src/zk/bench";
import { LADDER_RUNGS, PHONE_CLASSES, checkTargets, targetLines, type PhoneClass } from "../../src/zk/bench-targets";
import { createPageProver } from "../../src/zk/page/proving";
import { fetchProvingFile } from "../../src/zk/page/provingfiles";
import { prove, terminateProver, type Circuit } from "../../src/zk/prove";
import type { WorkerLike } from "../../src/zk/prover-worker-core";
import ProverWorker from "../../src/zk/prover-worker?worker&inline";
import openFx from "../../../tests/fixtures/zk/open_long_ok.json";
import refreshFx from "../../../tests/fixtures/zk/refresh_ok.json";
import settleFx from "../../../tests/fixtures/zk/settle_win.json";
import openVk from "../../../zk/spec/vkeys/open_vkey.json";
import refreshVk from "../../../zk/spec/vkeys/refresh_vkey.json";
import settleVk from "../../../zk/spec/vkeys/settle_vkey.json";

const FIXTURES: Record<Circuit, BenchFixture> = { open: openFx, refresh: refreshFx, settle: settleFx };
const VKEYS: Record<Circuit, unknown> = { open: openVk, refresh: refreshVk, settle: settleVk };

// ---- the pilot page's proving path (app/private/main.ts), with its file loader and no copy kept on the device ------------------
declare const __ZK_PROVING_HASHES__: Record<string, string>;
type Files = { wasm: Uint8Array; zkey: Uint8Array };
const loaded = new Map<Circuit, Files>();
async function files(c: Circuit): Promise<Files> {
  const hit = loaded.get(c);
  if (hit) return hit;
  const get = (n: string) => fetchProvingFile(n, __ZK_PROVING_HASHES__, (url, init) => fetch(url, init));
  const f = { wasm: await get(`${c}.wasm`), zkey: await get(`${c}_final.zkey`) };
  loaded.set(c, f);
  return f;
}
let onPageThread = false; // the prover falls back to the page thread where a worker does not work: the report says so
const pageProver = createPageProver({
  spawn: typeof Worker === "undefined" ? null : () => new ProverWorker() as unknown as WorkerLike,
  files,
  inThread: (c, w, f) => { onPageThread = true; return prove(c, w, f); },
  resetInThread: () => void terminateProver(),
});
if (typeof Worker === "undefined") onPageThread = true;
const prover: BenchProver = { prove: pageProver.prove, reset: async () => { pageProver.reset(); await terminateProver(); } };

// ---- the page -----------------------------------------------------------------------------------------------------------------
const app = document.getElementById("app")!;
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...kids: (Node | string)[]): HTMLElementTagNameMap[K] => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
};

const nav = navigator as Navigator & { deviceMemory?: number };
const cores = nav.hardwareConcurrency || 0;
const params = new URLSearchParams(location.search);

const label = el("input", { type: "text", placeholder: "Phone model and browser, e.g. Pixel 7, Chrome", value: params.get("label") ?? "" });
const runs = el("select", {}, ...[3, 5, 10].map((n) => el("option", { value: String(n), textContent: String(n), selected: n === Number(params.get("runs") ?? 5) })));
const CLASS_LABEL: Record<PhoneClass, string> = { mid: "Mid phone (Seeker-class Android, iPhone 13-class)", budget: "Budget Android (4 GB)" };
const phoneClass = el("select", {}, ...PHONE_CLASSES.map((c) => el("option", { value: c, textContent: CLASS_LABEL[c], selected: c === (params.get("class") ?? "mid") })));
const LADDERS = [0, 20, 160, LADDER_RUNGS, 480]; // 480 is the largest ladder the builder makes today (10 refreshes of 48 ranges)
const ladder = el("select", {}, ...LADDERS.map((n) => el("option", { value: String(n), textContent: n ? `${n} refresh proofs` : "No ladder", selected: n === Number(params.get("ladder") ?? 20) })));
const start = el("button", { className: "primary", textContent: "Run the bench" });
const status = el("p", { className: "muted", textContent: "Ready. Keep this tab in front while it runs. A full ladder takes several minutes." });
const results = el("div", { className: "card" });
results.hidden = true;

app.append(
  el("h1", { textContent: "Ringside proving bench" }),
  el("div", { className: "card" },
    el("p", { className: "muted", textContent: `This device reports ${cores || "an unknown number of"} cores${nav.deviceMemory ? ` and about ${nav.deviceMemory} GB of memory` : ""}. The bench proves test inputs only; it uses no wallet and no position.` }),
    el("label", { textContent: "Device label (shown in the report)" }), label,
    el("label", { textContent: "Warm runs per circuit" }), runs,
    el("label", { textContent: "Phone class to check against" }), phoneClass,
    el("label", { textContent: `Watchtower ladder (the target is for ${LADDER_RUNGS} proofs; other lengths are scaled to it)` }), ladder,
    el("div", { className: "row" }, start),
    status,
  ),
  results,
);

function showReport(r: BenchReport, cls: PhoneClass): void {
  const s = (ms: number) => (ms / 1000).toFixed(2);
  const table = el("table", {},
    el("thead", {}, el("tr", {}, ...["circuit", "cold s", "warm s", "verify s", "load s"].map((h) => el("th", { textContent: h })))),
    el("tbody", {}, ...r.circuits.map((c) => el("tr", {}, ...[c.circuit, s(c.coldMs), s(c.warmMedianMs), s(c.verifyMs), c.loadMs == null ? "n/a" : s(c.loadMs)].map((v) => el("td", { textContent: v }))))),
  );
  const json = JSON.stringify(r, null, 2);
  const md = `${reportTable(r)}\n\nTargets:\n${targetLines(r, cls).join("\n")}`;
  const copied = el("p", { className: "muted" });
  const copy = (text: string, what: string) => async () => {
    try { await navigator.clipboard.writeText(text); copied.textContent = `Copied the ${what}.`; }
    catch { copied.textContent = `This browser blocked copying: select the ${what} below and copy it by hand.`; }
  };
  results.replaceChildren(
    el("h2", { textContent: "Results" }),
    el("div", { className: "scroll" }, table),
    el("p", { className: "muted", textContent: `Warm figures are the median of ${r.warmRuns} run${r.warmRuns === 1 ? "" : "s"}. Every proof verified against the program's keys.` }),
    ...(r.ladder ? [el("p", { textContent: `Ladder: ${r.ladder.count} refresh proofs in ${s(r.ladder.totalMs)} s (median ${s(r.ladder.medianMs)} s, last ten ${s(r.ladder.lastTenMedianMs)} s).` })] : []),
    el("h2", { textContent: `Against the ${cls} phone targets` }),
    el("ul", {}, ...checkTargets(r, cls).map((t) => el("li", { className: t.pass ? "" : "err", textContent: `${t.what}: ${t.measuredS.toFixed(2)} s, target under ${t.targetS} s, ${t.pass ? "meets it" : "misses it"}` }))),
    el("div", { className: "row" },
      el("button", { textContent: "Copy report (JSON)", onclick: copy(json, "JSON report") }),
      el("button", { textContent: "Copy table", onclick: copy(md, "table") })),
    copied,
    el("pre", { textContent: md }),
    el("pre", { textContent: json }),
  );
  results.hidden = false;
}

start.onclick = async () => {
  start.disabled = true;
  results.hidden = true;
  const device: DeviceInfo = {
    runtime: "browser", agent: navigator.userAgent, cores, singleThread: false, provedOn: "worker",
    ...(nav.deviceMemory ? { deviceMemoryGb: nav.deviceMemory } : {}), ...(label.value.trim() ? { label: label.value.trim() } : {}),
  };
  const report: BenchReport = { version: 1, startedAt: new Date().toISOString(), device, warmRuns: Number(runs.value), circuits: [] };
  const cls = phoneClass.value as PhoneClass, rungs = Number(ladder.value);
  // A screen that sleeps mid-run pauses the page and spoils the timing (and, on iPhone, can stop it).
  const lock = await (navigator as Navigator & { wakeLock?: { request(t: "screen"): Promise<{ release(): Promise<void> }> } }).wakeLock?.request("screen").catch(() => undefined);
  try {
    for (const c of BENCH_CIRCUITS) {
      status.textContent = `Loading the ${c} files…`;
      const fresh = !loaded.has(c), t0 = performance.now();
      const f = await files(c);
      const loadMs = fresh ? performance.now() - t0 : undefined;
      const res = await benchCircuit(c, await benchWitness(FIXTURES[c]), VKEYS[c], prover, {
        warmRuns: report.warmRuns, wasmBytes: f.wasm.byteLength, zkeyBytes: f.zkey.byteLength,
        onProgress: (circuit, run, ms) => { status.textContent = `${circuit}: ${run === "cold" ? "cold proof" : `warm run ${run} of ${report.warmRuns}`} took ${(ms / 1000).toFixed(2)} s`; },
      });
      report.circuits.push({ ...res, ...(loadMs === undefined ? {} : { loadMs }) });
    }
    if (rungs > 0) {
      report.ladder = await benchLadder(await benchWitness(FIXTURES.refresh), VKEYS.refresh, prover, {
        count: rungs, onProgress: (done) => { status.textContent = `Ladder: ${done} of ${rungs} refresh proofs`; },
      });
    }
    device.provedOn = onPageThread ? "page thread" : "worker";
    status.textContent = "Done.";
    showReport(report, cls);
  } catch (e) {
    status.textContent = "";
    status.append(el("span", { className: "err", textContent: `The bench stopped: ${e instanceof Error ? e.message : String(e)}` }));
  } finally {
    await lock?.release().catch(() => undefined);
    start.disabled = false;
  }
};
