// The chart area of the market screen. Three renderers, one at a time:
//   Pro        TradingView Advanced Charts, when its files are on our origin and the user has it on (chartpro.ts, tvdatafeed.ts)
//   Lightweight  TradingView Lightweight Charts (lwchart.ts, loaded on demand: the chunk is only fetched when a market is first shown)
//   Canvas     the hand-drawn line chart, only if the Lightweight chunk fails to load
import type { Bar } from "./chartdata";
import { createDatafeed, type FeedSource } from "./tvdatafeed";
import type { ChartMode, LwChart } from "./lwchart";
import type { ProWidget } from "./chartpro";

type H = (tag: string, attrs?: Record<string, unknown> | null, ...kids: (Node | string | null | undefined)[]) => HTMLElement;
export interface ChartViewDeps {
  h: H;
  /** The card that holds the chart; it gets the class `pro` while Advanced Charts is showing (the range chips are hidden then). */
  card: HTMLElement;
  /** Draws the closes of the bars on the fallback canvas. */
  drawFallback(cv: HTMLCanvasElement, bars: Bar[]): void;
  /** Candles for the Advanced Charts datafeed (display unit), one base resolution of one market. */
  feed: FeedSource;
}
export interface ChartView {
  box: HTMLElement; controls: HTMLElement;
  /** New data (a market, range, unit or reload): `key` identifies it, so the same key again is a no-op. */
  setData(key: string, mint: string, bars: Bar[], bucketMs: number): void;
  /** The live price, from the polling. */
  live(mint: string, price: number, nowMs: number): void;
  /** Nothing to show yet (loading, or no market). */
  clear(): void;
  redraw(): void;
}

const MODE_KEY = "ringside.chart-mode";
const readMode = (): ChartMode => { try { return localStorage.getItem(MODE_KEY) === "line" ? "line" : "candles"; } catch { return "candles"; } };
const isPhone = () => window.matchMedia?.("(max-width: 700px), (pointer: coarse)").matches ?? false;

export function createChartView(d: ChartViewDeps): ChartView {
  const { h } = d;
  let mode = readMode();
  const lwHost = h("div", { class: "chart-lw" }), legend = h("div", { class: "chart-legend mono", "aria-live": "off" });
  const cv = h("canvas", { class: "chart-cv", role: "img", "aria-label": "Recent price chart", hidden: true }) as HTMLCanvasElement;
  const proHost = h("div", { class: "chart-pro", hidden: true });
  const box = h("div", { class: "chart-stage" }, lwHost, legend, cv, proHost);
  const candlesB = h("button", { class: "chip sm", "data-mode": "candles", onclick: () => setMode("candles") }, "Candles");
  const lineB = h("button", { class: "chip sm", "data-mode": "line", onclick: () => setMode("line") }, "Line");
  const modeBox = h("div", { class: "chips tight modes", role: "group", "aria-label": "Chart type" }, candlesB, lineB);
  const proB = h("button", { class: "chip sm", id: "pProBtn", hidden: true, "aria-pressed": "false", title: "TradingView Advanced Charts", onclick: () => { setProPreferred(!pro); void sync(); } }, "Pro chart");
  const controls = h("div", { class: "chart-ctl" }, modeBox, proB);
  const paintModes = () => { candlesB.setAttribute("aria-pressed", String(mode === "candles")); lineB.setAttribute("aria-pressed", String(mode === "line")); };
  paintModes();

  let current: { key: string; mint: string; bars: Bar[]; bucketMs: number } | null = null;
  let lw: LwChart | null = null, lwFailed = false, lwLoading: Promise<void> | null = null, lwKey = "";
  let proAvail: boolean | null = null, pro = false, proWidget: ProWidget | null = null, proMint = "", proBuilding = false;
  let setProPreferred: (on: boolean) => void = () => {};
  let proMod: typeof import("./chartpro") | null = null;
  const feed = createDatafeed(d.feed);

  function setMode(m: ChartMode) {
    mode = m; paintModes();
    try { localStorage.setItem(MODE_KEY, m); } catch { /* storage blocked */ }
    lw?.setMode(m);
  }

  async function ensureLw(): Promise<void> {
    if (lw || lwFailed) return;
    lwLoading ??= import("./lwchart").then((m) => { lw = m.createLwChart(lwHost, legend, mode); }).catch(() => { lwFailed = true; });
    await lwLoading;
  }
  function showFallback(on: boolean) { cv.hidden = !on; lwHost.hidden = on; legend.hidden = on; }

  async function paintLw() {
    if (!current) return;
    const snap = current;
    await ensureLw();
    if (current !== snap) return;
    if (lw) { showFallback(false); if (lwKey !== snap.key) { lw.setData(snap.bars, snap.bucketMs); lwKey = snap.key; } }
    else { showFallback(true); d.drawFallback(cv, snap.bars); }
  }

  /** Make the screen match: probe for Advanced Charts once, then show it (preferred and available) or Lightweight Charts. */
  async function sync() {
    if (!current) return;
    if (proAvail === null) {
      proMod = await import("./chartpro");
      setProPreferred = proMod.setProPreferred;
      proAvail = await proMod.probePro();
    }
    pro = proAvail && proMod!.proPreferred(isPhone());
    proB.hidden = !proAvail; proB.setAttribute("aria-pressed", String(pro));
    if (pro) {
      if (await mountPro()) { d.card.classList.add("pro"); lwHost.hidden = true; legend.hidden = true; cv.hidden = true; proHost.hidden = false; return; }
      proAvail = false; proB.hidden = true; pro = false; // the library would not start: stay on Lightweight Charts
    }
    unmountPro(); d.card.classList.remove("pro"); proHost.hidden = true; lwHost.hidden = false; legend.hidden = false;
    await paintLw();
  }
  async function mountPro(): Promise<boolean> {
    if (!current || proBuilding) return !!proWidget;
    if (proWidget && proMint === current.mint) return true;
    proBuilding = true;
    try {
      const Widget = await proMod!.loadProLibrary();
      unmountPro();
      proHost.replaceChildren();
      proWidget = proMod!.createProWidget(Widget, proHost, feed.datafeed, current.mint); proMint = current.mint;
      return true;
    } catch { return false; } finally { proBuilding = false; }
  }
  function unmountPro() { try { proWidget?.remove(); } catch { /* already gone */ } proWidget = null; proMint = ""; proHost.replaceChildren(); }

  return {
    box, controls,
    setData(key, mint, bars, bucketMs) {
      if (current && current.key === key) return;
      current = { key, mint, bars, bucketMs };
      void sync();
    },
    live(mint, price, nowMs) {
      if (!current || current.mint !== mint) return;
      feed.pushPrice(mint, price, nowMs);
      if (pro) return;
      if (lw && lwKey === current.key) lw.live(price, nowMs);
      else if (lwFailed) { const last = current.bars[current.bars.length - 1]; if (last) d.drawFallback(cv, [...current.bars, { time: Math.max(nowMs, last.time + 1), open: price, high: price, low: price, close: price }]); } // the line ends at the live price
    },
    clear() { current = null; if (lwKey) { lwKey = ""; lw?.setData([], 60_000); } if (lwFailed) d.drawFallback(cv, []); },
    redraw() { if (lwFailed && current) d.drawFallback(cv, current.bars); },
  };
}
