// The market chart: TradingView Lightweight Charts (Apache-2.0, see NOTICE; the attribution logo stays on). This module is loaded on demand by chartview.ts.
import { createChart, CandlestickSeries, AreaSeries, HistogramSeries, ColorType, CrosshairMode, type IChartApi, type ISeriesApi, type UTCTimestamp } from "lightweight-charts";
import { applyTick, priceFormat, type Bar } from "./chartdata";

export type ChartMode = "candles" | "line";
export interface LwChart {
  /** Replace all data (a new market, range or reload). */
  setData(bars: Bar[], bucketMs: number): void;
  /** Fold the live price into the last bar (updates it, or opens the next one). */
  live(price: number, nowMs: number): void;
  setMode(m: ChartMode): void;
  destroy(): void;
}
const UP = "#39ff88", DOWN = "#ff4d6d", BG = "#0b0d10", TEXT = "#9aa3ad";
const sec = (ms: number) => Math.floor(ms / 1000) as UTCTimestamp;
const fmtN = (v: number, prec: number) => v.toFixed(prec);

export function createLwChart(host: HTMLElement, legend: HTMLElement, initial: ChartMode): LwChart {
  const chart: IChartApi = createChart(host, {
    autoSize: true, // follows the container (the library's own ResizeObserver)
    layout: { background: { type: ColorType.Solid, color: BG }, textColor: TEXT, fontFamily: "inherit", fontSize: 11, attributionLogo: true },
    grid: { vertLines: { color: "rgba(255,255,255,.04)" }, horzLines: { color: "rgba(255,255,255,.05)" } },
    crosshair: { mode: CrosshairMode.Normal },
    rightPriceScale: { borderColor: "rgba(255,255,255,.08)", scaleMargins: { top: 0.1, bottom: 0.08 } },
    timeScale: { borderColor: "rgba(255,255,255,.08)", timeVisible: true, secondsVisible: false, rightOffset: 2 },
    localization: { timeFormatter: (t: number) => new Date(t * 1000).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }) },
    handleScale: { axisPressedMouseMove: true }, kineticScroll: { touch: true, mouse: false },
  });
  let mode = initial, bars: Bar[] = [], bucketMs = 60_000, prec = 4;
  let price: ISeriesApi<"Candlestick"> | ISeriesApi<"Area"> | null = null, vol: ISeriesApi<"Histogram"> | null = null;
  let byTime = new Map<number, Bar>();

  const showLegend = (b: Bar | undefined) => {
    legend.replaceChildren();
    if (!b) return;
    const up = b.close >= b.open, col = up ? UP : DOWN, pct = b.open > 0 ? (b.close / b.open - 1) * 100 : 0;
    const part = (k: string, v: string) => { const s = document.createElement("span"); s.className = "lg-k"; s.textContent = k ? `${k} ` : ""; const n = document.createElement("span"); n.className = "lg-v"; n.style.color = col; n.textContent = `${v} `; legend.append(s, n); };
    part("O", fmtN(b.open, prec)); part("H", fmtN(b.high, prec)); part("L", fmtN(b.low, prec)); part("C", fmtN(b.close, prec));
    part("", `${pct >= 0 ? "+" : "−"}${Math.abs(pct).toFixed(2)}%`);
    if (b.volume !== undefined) part("V", b.volume.toLocaleString("en-US", { maximumFractionDigits: 0 }));
  };
  chart.subscribeCrosshairMove((p) => showLegend(p.time === undefined ? bars[bars.length - 1] : byTime.get(Number(p.time) * 1000)));

  function build() {
    if (price) { chart.removeSeries(price); price = null; }
    const fmt = priceFormat(bars.length ? Math.min(...bars.map((b) => b.low)) : 1); prec = fmt.precision;
    const up = bars.length ? bars[bars.length - 1].close >= bars[0].open : true, col = up ? UP : DOWN;
    if (mode === "candles") price = chart.addSeries(CandlestickSeries, { upColor: UP, downColor: DOWN, borderVisible: false, wickUpColor: UP, wickDownColor: DOWN, priceFormat: fmt, lastValueVisible: true });
    else price = chart.addSeries(AreaSeries, { lineColor: col, topColor: up ? "rgba(57,255,136,.28)" : "rgba(255,77,109,.28)", bottomColor: "rgba(0,0,0,0)", lineWidth: 2, priceFormat: fmt });
    const hasVol = bars.some((b) => (b.volume ?? 0) > 0);
    if (hasVol && !vol) { vol = chart.addSeries(HistogramSeries, { priceFormat: { type: "volume" }, priceScaleId: "" , lastValueVisible: false, priceLineVisible: false }); vol.priceScale().applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } }); }
    if (!hasVol && vol) { chart.removeSeries(vol); vol = null; } // our own price samples have no volume: nothing to show
  }
  const point = (b: Bar) => (mode === "candles" ? { time: sec(b.time), open: b.open, high: b.high, low: b.low, close: b.close } : { time: sec(b.time), value: b.close });
  const volPoint = (b: Bar) => ({ time: sec(b.time), value: b.volume ?? 0, color: b.close >= b.open ? "rgba(57,255,136,.35)" : "rgba(255,77,109,.35)" });
  function render() {
    build();
    byTime = new Map(bars.map((b) => [b.time, b]));
    (price as ISeriesApi<"Candlestick">).setData(bars.map(point) as never);
    vol?.setData(bars.map(volPoint));
    chart.timeScale().fitContent();
    showLegend(bars[bars.length - 1]);
  }
  return {
    setData(b, bm) { bars = b.map((x) => ({ ...x })); bucketMs = bm; render(); },
    live(p, nowMs) {
      const r = applyTick(bars, p, nowMs, bucketMs);
      if (!r || !price) return;
      if (r.isNew) bars.push(r.bar); else bars[bars.length - 1] = r.bar;
      byTime.set(r.bar.time, r.bar);
      (price as ISeriesApi<"Candlestick">).update(point(r.bar) as never);
      vol?.update(volPoint(r.bar));
      showLegend(r.bar);
    },
    setMode(m) { if (m === mode) return; mode = m; if (bars.length) render(); },
    destroy() { chart.remove(); legend.replaceChildren(); },
  };
}
