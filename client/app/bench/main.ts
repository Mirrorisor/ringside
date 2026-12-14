/**
 * Ringside proving bench page (phone proving plan, PR 0). Times witness, prove and verify for the three circuits on this device, cold and
 * warm, and shows a report to copy into docs/zk-proving-bench.md. It proves the committed DEV fixtures (tests/fixtures/zk), never a real
 * position: nothing here is secret, and nothing is sent anywhere. Served by the dev server at /bench.html; no production build includes it.
 */
import "../polyfills";
import { BENCH_CIRCUITS, BENCH_FIXTURE, benchCircuit, benchInput, benchLadder, proverThreads, reportTable, startMemorySampler, type BenchFixture, type BenchReport, type DeviceInfo } from "../../src/zk/bench";
import { LADDER_RUNGS, PHONE_CLASSES, checkTargets, targetLines, type PhoneClass } from "../../src/zk/bench-targets";
import { terminateProver, type Circuit, type ProverFiles } from "../../src/zk/prove";
import openFx from "../../../tests/fixtures/zk/open_long_ok.json";
import refreshFx from "../../../tests/fixtures/zk/refresh_ok.json";
import settleFx from "../../../tests/fixtures/zk/settle_win.json";

const FIXTURES: Record<Circuit, BenchFixture> = { open: openFx, refresh: refreshFx, settle: settleFx };
for (const c of BENCH_CIRCUITS) if (FIXTURES[c].meta.circuit !== c) throw new Error(`bench fixture for ${c} is ${BENCH_FIXTURE[c]}, a ${FIXTURES[c].meta.circuit} fixture`);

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
const oneThread = el("input", { type: "checkbox", checked: params.get("threads") === "1" });
const CLASS_LABEL: Record<PhoneClass, string> = { mid: "Mid phone (Seeker-class Android, iPhone 13-class)", budget: "Budget Android (4 GB)" };
const phoneClass = el("select", {}, ...PHONE_CLASSES.map((c) => el("option", { value: c, textContent: CLASS_LABEL[c], selected: c === (params.get("class") ?? "mid") })));
const LADDERS = [0, 20, 160, LADDER_RUNGS];
const ladder = el("select", {}, ...LADDERS.map((n) => el("option", { value: String(n), textContent: n ? `${n} refresh proofs` : "No ladder", selected: n === Number(params.get("ladder") ?? 20) })));
const start = el("button", { className: "primary", textContent: "Run the bench" });
const status = el("p", { className: "muted", textContent: "Ready. Keep this tab in front while it runs; without a ladder a run takes under a minute on most phones, and a full ladder adds a few minutes." });
const results = el("div", { className: "card" });
results.hidden = true;

app.append(
  el("h1", { textContent: "Ringside proving bench" }),
  el("div", { className: "card" },
    el("p", { className: "muted", textContent: `This device reports ${cores || "an unknown number of"} cores${nav.deviceMemory ? ` and about ${nav.deviceMemory} GB of memory` : ""}. The page is ${crossOriginIsolated ? "" : "not "}cross-origin isolated.` }),
    el("label", { textContent: "Device label (shown in the report)" }), label,
    el("label", { textContent: "Warm runs per circuit" }), runs,
    el("label", { textContent: "Phone class to check against" }), phoneClass,
    el("label", { textContent: `Watchtower ladder (a full one is ${LADDER_RUNGS} proofs; shorter ones are projected)` }), ladder,
    el("label", { className: "check" }, oneThread, "One prover thread, like a wallet's in-app browser"),
    el("div", { className: "row" }, start),
    status,
  ),
  results,
);

async function download(c: Circuit): Promise<{ files: ProverFiles; ms: number }> {
  const t0 = performance.now();
  const get = async (n: string) => {
    const r = await fetch(`./zk/${n}`, { cache: "no-store" });
    if (!r.ok) throw new Error(`Proving file ${n} is missing on this server (run npm run zk:artifacts).`);
    return new Uint8Array(await r.arrayBuffer());
  };
  const [wasm, zkey] = await Promise.all([get(`${c}.wasm`), get(`${c}_final.zkey`)]);
  return { files: { wasm, zkey }, ms: performance.now() - t0 };
}

function showReport(r: BenchReport, cls: PhoneClass): void {
  const s = (ms: number) => (ms / 1000).toFixed(2);
  const table = el("table", {},
    el("thead", {}, el("tr", {}, ...["circuit", "cold s", "warm witness s", "warm prove s", "warm verify s", "warm total s", "download s"].map((h) => el("th", { textContent: h })))),
    el("tbody", {}, ...r.circuits.map((c) => el("tr", {}, ...[c.circuit, s(c.cold.totalMs), s(c.warmMedian.witnessMs), s(c.warmMedian.proveMs), s(c.warmMedian.verifyMs), s(c.warmMedian.totalMs), c.downloadMs == null ? "n/a" : s(c.downloadMs)].map((v) => el("td", { textContent: v })))))
  );
  const json = JSON.stringify(r, null, 2);
  const md = `${reportTable(r)}\n\nTargets:\n${targetLines(r, cls).join("\n")}`;
  const checks = checkTargets(r, cls);
  const copied = el("p", { className: "muted" });
  const copy = (text: string, what: string) => async () => {
    try { await navigator.clipboard.writeText(text); copied.textContent = `Copied the ${what}.`; }
    catch { copied.textContent = `This browser blocked copying: select the ${what} below and copy it by hand.`; }
  };
  results.replaceChildren(
    el("h2", { textContent: "Results" }),
    el("div", { className: "scroll" }, table),
    el("p", { className: "muted", textContent: `Warm figures are the median of ${r.warmRuns} run${r.warmRuns === 1 ? "" : "s"}. Every proof verified.` }),
    ...(r.ladder ? [el("p", { textContent: `Ladder: ${r.ladder.count} refresh proofs in ${s(r.ladder.totalMs)} s (median ${s(r.ladder.medianMs)} s, last ten ${s(r.ladder.lastTenMedianMs)} s).` })] : []),
    ...(r.peakMemoryMb != null ? [el("p", { className: "muted", textContent: `Peak JS heap: ${Math.round(r.peakMemoryMb)} MB. Proving memory outside the heap is not counted.` })] : []),
    el("h2", { textContent: `Against the ${cls} phone targets` }),
    el("ul", {}, ...checks.map((t) => el("li", { className: t.pass ? "" : "err", textContent: `${t.what}: ${t.measuredS.toFixed(2)} s, target under ${t.targetS} s, ${t.pass ? "meets it" : "misses it"}` }))),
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
  const singleThread = oneThread.checked;
  const device: DeviceInfo = {
    runtime: "browser", agent: navigator.userAgent, cores, proverThreads: proverThreads(cores, singleThread), singleThread,
    ...(nav.deviceMemory ? { deviceMemoryGb: nav.deviceMemory } : {}), crossOriginIsolated, ...(label.value.trim() ? { label: label.value.trim() } : {}),
  };
  const report: BenchReport = { version: 1, startedAt: new Date().toISOString(), device, warmRuns: Number(runs.value), circuits: [] };
  const cls = phoneClass.value as PhoneClass;
  const rungs = Number(ladder.value);
  // Chrome's JS heap figure; other browsers report none. wasm memory sits outside it.
  const heap = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
  const memory = startMemorySampler(() => heap?.usedJSHeapSize);
  // A screen that sleeps mid-run pauses the page and spoils the timing (and, on iPhone, can stop it).
  const lock = await (navigator as Navigator & { wakeLock?: { request(t: "screen"): Promise<{ release(): Promise<void> }> } }).wakeLock?.request("screen").catch(() => undefined);
  try {
    for (const c of BENCH_CIRCUITS) {
      status.textContent = `Downloading the ${c} files…`;
      const { files, ms } = await download(c);
      const res = await benchCircuit(c, benchInput(FIXTURES[c]), files, {
        warmRuns: report.warmRuns, singleThread,
        onProgress: (circuit, run, t) => { status.textContent = `${circuit}: ${run === "cold" ? "cold proof" : `warm run ${run} of ${report.warmRuns}`} took ${(t.totalMs / 1000).toFixed(2)} s`; },
      });
      report.circuits.push({ ...res, downloadMs: ms });
    }
    if (rungs > 0) {
      const { files } = await download("refresh");
      report.ladder = await benchLadder(benchInput(FIXTURES.refresh), files, {
        count: rungs, singleThread, onProgress: (done) => { status.textContent = `Ladder: ${done} of ${rungs} refresh proofs`; },
      });
    }
    const peak = memory.stop();
    if (peak != null) { report.peakMemoryMb = peak; report.memorySource = "js-heap"; }
    await terminateProver();
    status.textContent = "Done.";
    showReport(report, cls);
  } catch (e) {
    status.textContent = "";
    status.append(el("span", { className: "err", textContent: `The bench stopped: ${e instanceof Error ? e.message : String(e)}` }));
  } finally {
    memory.stop();
    await lock?.release().catch(() => undefined);
    start.disabled = false;
  }
};
