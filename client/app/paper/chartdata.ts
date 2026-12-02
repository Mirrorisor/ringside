// Pure chart data helpers shared by the Lightweight Charts view and the Advanced Charts datafeed. No imports, so unit tests can load it directly.

/** One OHLC bar. `time` is the bucket start in milliseconds (UTC). `volume` is only set when the data has real volume (our own price samples do not). */
export interface Bar { time: number; open: number; high: number; low: number; close: number; volume?: number }

/**
 * The server's candles `[tMs, o, h, l, c]` (prices as Q64 strings in the market's unit) as bars in the display unit.
 * `conv` turns one Q64 string into a display price; rows that are malformed or not positive are skipped. The result is sorted by time with one bar per time.
 */
export function parseCandles(cs: unknown, conv: (q: string) => number): Bar[] {
  const byTime = new Map<number, Bar>();
  if (!Array.isArray(cs)) return [];
  for (const c of cs) {
    if (!Array.isArray(c) || c.length < 5) continue;
    const time = Number(c[0]), open = conv(String(c[1])), high = conv(String(c[2])), low = conv(String(c[3])), close = conv(String(c[4]));
    if (!Number.isFinite(time) || ![open, high, low, close].every((v) => Number.isFinite(v) && v > 0)) continue;
    const v = c.length > 5 ? Number(c[5]) : NaN;
    byTime.set(time, { time, open, high: Math.max(high, open, close), low: Math.min(low, open, close), close, ...(Number.isFinite(v) && v > 0 ? { volume: v } : {}) });
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

/** Bucket start (ms) of `t` for buckets of `bucketMs` aligned to the Unix epoch (so 1 d buckets start at 00:00 UTC). */
export const bucketOf = (t: number, bucketMs: number): number => Math.floor(t / bucketMs) * bucketMs;

/** Merge sorted bars into coarser buckets: first open, max high, min low, last close, summed volume. Same-size input comes back unchanged. */
export function aggregate(bars: Bar[], bucketMs: number): Bar[] {
  const out: Bar[] = [];
  for (const b of bars) {
    const t = bucketOf(b.time, bucketMs), last = out[out.length - 1];
    if (last && last.time === t) {
      last.high = Math.max(last.high, b.high); last.low = Math.min(last.low, b.low); last.close = b.close;
      if (b.volume !== undefined) last.volume = (last.volume ?? 0) + b.volume;
    } else out.push({ ...b, time: t });
  }
  return out;
}

/**
 * Fold a live price into the last bar: a price inside the last bucket updates its high / low / close; a later bucket opens a new bar at the previous close.
 * Never goes back in time: a tick older than the last bar's bucket counts as inside it. Returns the changed bar (a copy), or null with no bars / a bad price.
 */
export function applyTick(bars: Bar[], price: number, nowMs: number, bucketMs: number): { bar: Bar; isNew: boolean } | null {
  const last = bars[bars.length - 1];
  if (!last || !Number.isFinite(price) || price <= 0) return null;
  const t = Math.max(bucketOf(nowMs, bucketMs), last.time);
  if (t === last.time) return { bar: { ...last, high: Math.max(last.high, price), low: Math.min(last.low, price), close: price }, isNew: false };
  return { bar: { time: t, open: last.close, high: Math.max(last.close, price), low: Math.min(last.close, price), close: price }, isNew: true };
}

/** Decimals that show a price with about 4 significant digits: 2 from 1,000 up, 4 from 1, else the leading zeros plus 3 (0.0042 -> 6, 4e-7 -> 10); at most 12. */
export function precisionFor(price: number): number {
  if (!Number.isFinite(price) || price <= 0) return 2;
  if (price >= 1000) return 2;
  if (price >= 1) return 4;
  return Math.min(12, Math.max(4, Math.ceil(-Math.log10(price)) + 3));
}
/** Lightweight Charts' `priceFormat` for prices of this magnitude (minMove = one unit of the last shown decimal). */
export function priceFormat(price: number): { type: "price"; precision: number; minMove: number } {
  const precision = precisionFor(price);
  return { type: "price", precision, minMove: Number((10 ** -precision).toFixed(precision)) };
}
/** Advanced Charts' `pricescale` (10^decimals) for prices of this magnitude. */
export const pricescaleFor = (price: number): number => 10 ** precisionFor(price);

/** The bucket size the market chart draws for each range chip: coarser candles for longer ranges, so a chart has roughly 100-170 bars. */
export const BUCKET_MS = { "5m": 60_000, "1h": 60_000, "6h": 300_000, "24h": 900_000, "7d": 3_600_000 } as const;
