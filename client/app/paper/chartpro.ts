// TradingView Advanced Charts, if its files are on our own origin. The library is proprietary and never part of this repository or the build:
// the operator copies it to /opt/ringside/charting_library on the server (deploy/README.md), where Caddy serves it at /charting_library/.
// With no files there (a 404, or anything that is not JavaScript) the market screen uses Lightweight Charts instead.
import type { TvDatafeed } from "./tvdatafeed";

export const PRO_LIB_PATH = "/charting_library/";
export const PRO_LIB_SCRIPT = `${PRO_LIB_PATH}charting_library.standalone.js`;
const PRO_KEY = "ringside.pro-chart";

/** Is the library on this origin? A HEAD request; the answer must be a JavaScript file (a single-page-app fallback answers 200 with HTML). */
export async function probePro(fetchFn: typeof fetch = fetch): Promise<boolean> {
  try {
    const r = await fetchFn(PRO_LIB_SCRIPT, { method: "HEAD", cache: "no-store", credentials: "omit" });
    return r.ok && /javascript|ecmascript/i.test(r.headers.get("content-type") ?? "");
  } catch { return false; }
}

/** The user's choice (localStorage, may be unavailable), else the default: on for a desktop, off for a phone where Lightweight Charts is lighter. */
export function proPreferred(isPhone: boolean): boolean {
  try { const v = localStorage.getItem(PRO_KEY); if (v === "1") return true; if (v === "0") return false; } catch { /* storage blocked */ }
  return !isPhone;
}
export function setProPreferred(on: boolean) { try { localStorage.setItem(PRO_KEY, on ? "1" : "0"); } catch { /* storage blocked */ } }

export interface ProWidget { remove(): void }
type WidgetCtor = new (opts: Record<string, unknown>) => ProWidget;
let loading: Promise<WidgetCtor> | null = null;

/** Adds the library's script tag once and resolves with its widget constructor. Rejects when the script fails to load or does not define it. */
export function loadProLibrary(): Promise<WidgetCtor> {
  const ready = () => (window as unknown as { TradingView?: { widget?: WidgetCtor } }).TradingView?.widget;
  if (ready()) return Promise.resolve(ready()!);
  loading ??= new Promise<WidgetCtor>((res, rej) => {
    const s = document.createElement("script");
    s.src = PRO_LIB_SCRIPT; s.async = true;
    s.onload = () => { const w = ready(); if (w) res(w); else { loading = null; rej(new Error("charting library did not define TradingView.widget")); } };
    s.onerror = () => { loading = null; s.remove(); rej(new Error("charting library failed to load")); };
    document.head.append(s);
  });
  return loading;
}

/**
 * The widget on a market: dark, UTC, the symbol is the market's address (our datafeed resolves it). Paper trading has no use for saving to the cloud, comparing,
 * or a symbol search of its own (the market screen's symbol button switches markets). The TradingView logo / attribution
 * stays visible (it is a condition of the free license): none of the logo-related features are disabled.
 */
export function createProWidget(Widget: WidgetCtor, host: HTMLElement, datafeed: TvDatafeed, symbol: string): ProWidget {
  return new Widget({
    container: host, datafeed, symbol, interval: "15", library_path: PRO_LIB_PATH, locale: "en", theme: "dark", timezone: "Etc/UTC", autosize: true, fullscreen: false,
    disabled_features: ["header_symbol_search", "symbol_search_hot_key", "header_compare", "header_saveload"],
    enabled_features: [],
    overrides: {
      "paneProperties.background": "#0b0d10", "paneProperties.backgroundType": "solid", "paneProperties.vertGridProperties.color": "rgba(255,255,255,.04)", "paneProperties.horzGridProperties.color": "rgba(255,255,255,.05)",
      "mainSeriesProperties.candleStyle.upColor": "#39ff88", "mainSeriesProperties.candleStyle.downColor": "#ff4d6d", "mainSeriesProperties.candleStyle.borderUpColor": "#39ff88", "mainSeriesProperties.candleStyle.borderDownColor": "#ff4d6d",
      "mainSeriesProperties.candleStyle.wickUpColor": "#39ff88", "mainSeriesProperties.candleStyle.wickDownColor": "#ff4d6d",
    },
    loading_screen: { backgroundColor: "#0b0d10" },
  });
}
