// A datafeed for TradingView's Advanced Charts widget (the proprietary library, loaded at runtime only when its files are on our origin: see chartpro.ts),
// over our own candles endpoint and price polling. The types below are minimal structural types written for this file, not the library's own.
//
// Resolutions: the server keeps 1-minute candles (24 h) and 15-minute candles (7 d). The widget's resolutions are built from those on the client:
//   "1" and "5"                 from the 1-minute candles (5 = 5 of them merged)
//   "15", "60", "240" and "1D"  from the 15-minute candles (merged 1, 4, 16 and 96 at a time; a day is 00:00-24:00 UTC)
// So an intraday chart reaches back 24 h at 1 / 5 minutes and 7 days at 15 minutes and up. Merging is `aggregate` in chartdata.ts.
import { aggregate, applyTick, pricescaleFor, type Bar } from "./chartdata";

export interface TvBar { time: number; open: number; high: number; low: number; close: number; volume?: number }
export interface TvSymbolInfo {
  name: string; ticker: string; description: string; type: string; session: string; timezone: string; exchange: string; listed_exchange: string; format: "price";
  pricescale: number; minmov: number; has_intraday: boolean; has_daily: boolean; has_weekly_and_monthly: boolean; supported_resolutions: string[];
  intraday_multipliers: string[]; daily_multipliers: string[]; visible_plots_set: string; data_status: "streaming"; has_empty_bars: boolean;
}
export interface TvPeriodParams { from: number; to: number; countBack: number; firstDataRequest: boolean }
export interface TvSearchHit { symbol: string; full_name: string; description: string; exchange: string; ticker: string; type: string }
export interface TvConfig { supported_resolutions: string[]; supports_marks: boolean; supports_timescale_marks: boolean; supports_time: boolean; exchanges: { value: string; name: string; desc: string }[]; symbols_types: { name: string; value: string }[] }
export interface TvDatafeed {
  onReady(cb: (c: TvConfig) => void): void;
  searchSymbols(input: string, exchange: string, type: string, cb: (r: TvSearchHit[]) => void): void;
  resolveSymbol(name: string, ok: (i: TvSymbolInfo) => void, fail: (r: string) => void): void;
  getBars(info: TvSymbolInfo, resolution: string, p: TvPeriodParams, ok: (b: TvBar[], meta: { noData: boolean }) => void, fail: (r: string) => void): void;
  subscribeBars(info: TvSymbolInfo, resolution: string, onTick: (b: TvBar) => void, guid: string, onReset: () => void): void;
  unsubscribeBars(guid: string): void;
}

/** Where the adapter gets its data (the market screen provides it). Prices are in the display unit (USD for Solana markets and Hyperliquid). */
export interface FeedSource {
  /** What the market is, or null when unknown. `price` (the last price) sets the price precision. */
  describe(ticker: string): { name: string; description: string; price: number } | null;
  search(input: string): { ticker: string; name: string; description: string }[];
  /** The server's candles of one base resolution, oldest first: 1 = 1-minute (24 h), 15 = 15-minute (7 d). */
  candles(ticker: string, base: 1 | 15): Promise<Bar[]>;
}

const MIN = 60_000;
/** Each supported resolution: the base candles it is built from and its bucket size. */
export const RESOLUTIONS: Record<string, { base: 1 | 15; ms: number }> = {
  "1": { base: 1, ms: MIN }, "5": { base: 1, ms: 5 * MIN },
  "15": { base: 15, ms: 15 * MIN }, "60": { base: 15, ms: 60 * MIN }, "240": { base: 15, ms: 240 * MIN }, "1D": { base: 15, ms: 1440 * MIN },
};
export const SUPPORTED_RESOLUTIONS = Object.keys(RESOLUTIONS);

const toTv = (b: Bar): TvBar => ({ time: b.time, open: b.open, high: b.high, low: b.low, close: b.close, ...(b.volume !== undefined ? { volume: b.volume } : {}) });
const same = (a: Bar, b: Bar) => a.time === b.time && a.open === b.open && a.high === b.high && a.low === b.low && a.close === b.close;

/** The bars of a resolution (merged from the base candles where needed). */
async function barsOf(src: FeedSource, ticker: string, resolution: string): Promise<Bar[]> {
  const r = RESOLUTIONS[resolution];
  if (!r) throw new Error(`unsupported resolution ${resolution}`);
  const base = await src.candles(ticker, r.base);
  return r.ms === r.base * MIN ? base : aggregate(base, r.ms);
}

interface Sub { ticker: string; resolution: string; onTick: (b: TvBar) => void; last: Bar | null; ready: boolean }

export function createDatafeed(src: FeedSource): { datafeed: TvDatafeed; /** Feed one live price (display unit) of a market, from the price polling. */ pushPrice(ticker: string, price: number, tMs: number): void; subscriptions(): number } {
  const subs = new Map<string, Sub>();
  const defer = (f: () => void) => { setTimeout(f, 0); };

  const datafeed: TvDatafeed = {
    onReady(cb) {
      defer(() => cb({ supported_resolutions: SUPPORTED_RESOLUTIONS, supports_marks: false, supports_timescale_marks: false, supports_time: false, exchanges: [{ value: "", name: "All", desc: "" }], symbols_types: [{ name: "All", value: "" }] }));
    },
    searchSymbols(input, _exchange, _type, cb) {
      defer(() => cb(src.search(input).map((s) => ({ symbol: s.name, full_name: s.name, description: s.description, exchange: "Ringside", ticker: s.ticker, type: "crypto" }))));
    },
    resolveSymbol(name, ok, fail) {
      defer(() => {
        const d = src.describe(name);
        if (!d) { fail("unknown_symbol"); return; }
        ok({
          name: d.name, ticker: name, description: d.description, type: "crypto", session: "24x7", timezone: "Etc/UTC", exchange: "Ringside", listed_exchange: "Ringside", format: "price",
          pricescale: pricescaleFor(d.price), minmov: 1, has_intraday: true, has_daily: true, has_weekly_and_monthly: false, supported_resolutions: SUPPORTED_RESOLUTIONS,
          intraday_multipliers: ["1", "5", "15", "60", "240"], daily_multipliers: ["1"], visible_plots_set: "ohlc", data_status: "streaming", has_empty_bars: false,
        });
      });
    },
    getBars(info, resolution, p, ok, fail) {
      barsOf(src, info.ticker, resolution).then((all) => {
        const from = p.from * 1000, to = p.to * 1000;
        let out = all.filter((b) => b.time >= from && b.time < to);
        // fewer than asked for: give the latest `countBack` bars before `to` (a later request has `to` at the oldest bar it got, so it gets none and the chart stops asking)
        if (out.length < p.countBack) out = all.filter((b) => b.time < to).slice(-Math.max(1, p.countBack));
        ok(out.map(toTv), { noData: out.length === 0 });
      }).catch((e) => fail(e instanceof Error ? e.message : String(e)));
    },
    subscribeBars(info, resolution, onTick, guid) {
      const s: Sub = { ticker: info.ticker, resolution, onTick, last: null, ready: false };
      subs.set(guid, s);
      barsOf(src, info.ticker, resolution).then((all) => { if (subs.get(guid) === s) { s.last = all[all.length - 1] ?? null; s.ready = true; } }).catch(() => {});
    },
    unsubscribeBars(guid) { subs.delete(guid); },
  };

  function pushPrice(ticker: string, price: number, tMs: number) {
    for (const s of subs.values()) {
      if (s.ticker !== ticker || !s.ready || !s.last) continue;
      const r = applyTick([s.last], price, tMs, RESOLUTIONS[s.resolution].ms);
      if (!r || r.bar.time < s.last.time || same(r.bar, s.last)) continue; // never an older bar, never the same bar twice
      s.last = r.bar; s.onTick(toTv(r.bar));
    }
  }
  return { datafeed, pushPrice, subscriptions: () => subs.size };
}
