/**
 * PRICE HISTORY for PAPER markets: candles of each market's mark price, kept server-side so the chart and the changes are there from the
 * first page load (not just since the page was opened).
 *
 *   Recording  once per crank, for every market that has a fresh quote (`record`). A candle is the bucket's open / high / low / close of the mark,
 *              in the same Q64 units as the mark itself (lamports per base unit, or USD per coin for `quote: "usd"` markets).
 *   Resolution 1-minute candles for the last 24 h (1,440 a market) and 15-minute candles for the last 7 d (672 a market); a range over 24 h reads
 *              the 15-minute ones. Hyperliquid markets are backfilled once from HL's candleSnapshot (`backfill`), so majors have a 7 d chart at once.
 *   Bounds     at most MAX_MARKETS (200) markets; a market over the limit evicts the one that was updated longest ago. Each market is two
 *              preallocated rings of typed arrays (72 bytes a candle, ~150 KB a market, ~30 MB at the very most), so nothing here grows or
 *              creates garbage per tick. Candles older than their ring's span are dropped.
 *   Storage    paper_candles in the paper SQLite store (HistoryStore): `flush` writes the candles that changed since the last flush at most every
 *              flushMs (default 60 s: the closed buckets plus the one still open), prunes rows past their span and deletes evicted markets;
 *              `load` reads them back on start, so a restart keeps the history.
 *   Change     `change(mint, windowMs, now, cur)`: (cur - price windowMs ago) / that price, as a decimal-fraction string ("0.012345"), or null
 *              when the history does not reach back that far yet (so the UI shows a dash, never a made-up 0%).
 *   Base       a Hyperliquid market carries prevDayPx (its price 24 h ago): `setBase` keeps it so a 24 h chart has a left edge before the
 *              server has recorded a full day.
 */
export const MINUTE_MS = 60_000;
export const DAY_MS = 86_400_000;
export const MAX_CANDLES = 1_440;
export const MIN15_MS = 15 * MINUTE_MS, WEEK_MS = 7 * DAY_MS, MAX_CANDLES_15 = 672;
/** Candle resolution in minutes. */
export type Res = 1 | 15;
export const MAX_MARKETS = 200;
export const FLUSH_MS = 60_000;

export interface Candle { t: number; o: bigint; h: bigint; l: bigint; c: bigint }
export interface StoredCandle { mint: string; res: Res; candle: Candle }
/** Where candles are kept between restarts (PaperStore implements it). */
export interface HistoryStore {
  /** Candles of resolution 1 from `since1Ms` and of resolution 15 from `since15Ms`, ordered by mint, res, t. */
  loadCandles(since1Ms: number, since15Ms: number): StoredCandle[];
  saveCandles(rows: StoredCandle[]): void;
  pruneCandles(before1Ms: number, before15Ms: number): void;
  dropCandleMints(mints: string[]): void;
}
export interface HistoryOptions { store?: HistoryStore; now?: () => number; flushMs?: number; maxMarkets?: number; maxCandles?: number; log?: (m: string) => void }

const MASK = (1n << 64n) - 1n;
const MAX_Q = (1n << 128n) - 1n;

/** A ring of candles on typed arrays: t (ms) and four prices as (hi, lo) 64-bit halves. */
class Ring {
  readonly t: Float64Array; readonly p: BigUint64Array;
  head = 0; len = 0;
  constructor(readonly cap: number) { this.t = new Float64Array(cap); this.p = new BigUint64Array(cap * 8); }
  private slot(i: number) { return (this.head + i) % this.cap; }
  get(i: number): Candle {
    const s = this.slot(i) * 8, p = this.p;
    return { t: this.t[this.slot(i)], o: (p[s] << 64n) | p[s + 1], h: (p[s + 2] << 64n) | p[s + 3], l: (p[s + 4] << 64n) | p[s + 5], c: (p[s + 6] << 64n) | p[s + 7] };
  }
  tAt(i: number): number { return this.t[this.slot(i)]; }
  set(i: number, c: Candle) {
    const k = this.slot(i), s = k * 8, p = this.p;
    this.t[k] = c.t;
    p[s] = c.o >> 64n; p[s + 1] = c.o & MASK; p[s + 2] = c.h >> 64n; p[s + 3] = c.h & MASK;
    p[s + 4] = c.l >> 64n; p[s + 5] = c.l & MASK; p[s + 6] = c.c >> 64n; p[s + 7] = c.c & MASK;
  }
  push(c: Candle) { if (this.len === this.cap) { this.head = (this.head + 1) % this.cap; this.len--; } this.len++; this.set(this.len - 1, c); }
  dropOldest() { if (this.len) { this.head = (this.head + 1) % this.cap; this.len--; } }
}
interface Lane { ring: Ring; bucket: number; span: number; flushedT: number }
interface Series { m1: Lane; m15: Lane; touched: number; tick: { tMs: number; mark: bigint } | null; base: bigint | null }
const lane = (bucket: number, span: number, cap: number): Lane => ({ ring: new Ring(cap), bucket, span, flushedT: 0 });
const laneOf = (s: Series, res: Res): Lane => (res === 1 ? s.m1 : s.m15);

export class PriceHistory {
  private series = new Map<string, Series>();
  private evicted = new Set<string>();
  private lastFlush = -Infinity;
  private now: () => number; private flushMs: number; private maxMarkets: number; private maxCandles: number;
  constructor(private o: HistoryOptions = {}) {
    this.now = o.now ?? Date.now; this.flushMs = o.flushMs ?? FLUSH_MS; this.maxMarkets = o.maxMarkets ?? MAX_MARKETS; this.maxCandles = o.maxCandles ?? MAX_CANDLES;
  }
  get size(): number { return this.series.size; }
  has(mint: string): boolean { return this.series.has(mint); }

  private get(mint: string, create: boolean): Series | undefined {
    let s = this.series.get(mint);
    if (s || !create) return s;
    if (this.series.size >= this.maxMarkets) { // the market that was updated longest ago makes room
      let oldest: string | null = null, at = Infinity;
      for (const [k, v] of this.series) if (v.touched < at) { at = v.touched; oldest = k; }
      if (oldest !== null) { this.series.delete(oldest); this.evicted.add(oldest); }
    }
    this.evicted.delete(mint);
    s = { m1: lane(MINUTE_MS, DAY_MS, this.maxCandles), m15: lane(MIN15_MS, WEEK_MS, MAX_CANDLES_15), touched: 0, tick: null, base: null };
    this.series.set(mint, s);
    return s;
  }

  /** Folds one mark (a positive Q64) at `tMs` into the market's current minute and 15-minute candle. A tick older than the newest candle is ignored. */
  record(mint: string, mark: bigint, tMs: number = this.now()): void {
    if (mark <= 0n || mark > MAX_Q || !Number.isFinite(tMs)) return;
    const s = this.get(mint, true)!;
    s.touched = tMs;
    if (!s.tick || tMs >= s.tick.tMs) s.tick = { tMs, mark };
    for (const l of [s.m1, s.m15]) {
      const r = l.ring, bucket = Math.floor(tMs / l.bucket) * l.bucket;
      if (r.len) {
        const lastT = r.tAt(r.len - 1);
        if (bucket < lastT) continue;
        if (bucket === lastT) {
          const c = r.get(r.len - 1);
          if (mark > c.h) c.h = mark;
          if (mark < c.l) c.l = mark;
          c.c = mark;
          r.set(r.len - 1, c);
          continue;
        }
      }
      r.push({ t: bucket, o: mark, h: mark, l: mark, c: mark });
      while (r.len && r.tAt(0) < tMs - l.span) r.dropOldest(); // nothing older than the lane's span
    }
  }
  /** The market's price 24 h ago as its venue states it (Hyperliquid prevDayPx), for a chart's left edge. Null clears it. */
  setBase(mint: string, px: bigint | null): void {
    const s = this.get(mint, px !== null);
    if (s) s.base = px !== null && px > 0n ? px : null;
  }
  /** The newest recorded mark and when. */
  latest(mint: string): { tMs: number; mark: bigint } | null { return this.series.get(mint)?.tick ?? null; }
  count(mint: string, res: Res = 1): number { const s = this.series.get(mint); return s ? laneOf(s, res).ring.len : 0; }
  /** When the oldest candle of a lane starts (ms), or null. */
  firstT(mint: string, res: Res = 1): number | null { const s = this.series.get(mint); return s && laneOf(s, res).ring.len ? laneOf(s, res).ring.tAt(0) : null; }

  /**
   * Adds older candles (a venue's own history) in front of what is recorded: a backfilled candle is used only where it starts before the first
   * recorded one. Returns how many were added.
   */
  backfill(mint: string, res: Res, cs: Candle[]): number {
    const s = this.get(mint, true)!, l = laneOf(s, res), r = l.ring, now = this.now();
    const first = r.len ? r.tAt(0) : Infinity;
    const older = cs.filter((c) => c.t < first && c.t >= now - l.span && c.o > 0n && c.h > 0n && c.l > 0n && c.c > 0n && c.h <= MAX_Q).sort((a, b) => a.t - b.t);
    const seen = new Set<number>(), add = older.filter((c) => (seen.has(c.t) ? false : (seen.add(c.t), true)));
    if (!add.length) return 0;
    const keep: Candle[] = []; for (let i = 0; i < r.len; i++) keep.push(r.get(i));
    const all = [...add, ...keep].slice(-l.ring.cap), nr = new Ring(l.ring.cap);
    for (const c of all) nr.push(c);
    l.ring = nr; l.flushedT = 0; // written out again by the next flush
    return add.length;
  }

  /**
   * The candles of the last `rangeMs` (oldest first): 1-minute ones up to 24 h, 15-minute ones beyond. A range of 24 h or more with a venue-supplied
   * base price and a history that starts later than the window gets one synthetic first candle at the window start, so the chart spans the day.
   */
  candles(mint: string, rangeMs: number, nowMs: number = this.now()): Candle[] {
    const s = this.series.get(mint);
    if (!s) return [];
    const l = rangeMs > DAY_MS ? s.m15 : s.m1, from = nowMs - rangeMs, r = l.ring, out: Candle[] = [];
    for (let i = 0; i < r.len; i++) if (r.tAt(i) + l.bucket > from) out.push(r.get(i));
    if (s.base !== null && rangeMs >= DAY_MS - MINUTE_MS && rangeMs <= DAY_MS && (!out.length || out[0].t > from + 2 * MINUTE_MS)) {
      out.unshift({ t: Math.floor(from / MINUTE_MS) * MINUTE_MS, o: s.base, h: s.base, l: s.base, c: s.base });
    }
    return out.length > this.maxCandles ? out.slice(out.length - this.maxCandles) : out;
  }

  /** (cur - price `windowMs` ago) / price `windowMs` ago as a decimal string, or null while the history is too short. Up to 24 h. */
  change(mint: string, windowMs: number, cur: bigint, nowMs: number = this.now()): string | null {
    const s = this.series.get(mint);
    if (!s || cur <= 0n) return null;
    const r = (windowMs > DAY_MS ? s.m15 : s.m1).ring;
    if (!r.len) return null;
    const target = nowMs - windowMs, tol = Math.max(2 * MINUTE_MS, windowMs * 0.05), gap = Math.max(5 * MINUTE_MS, windowMs * 0.1);
    let ref: bigint | null = null;
    for (let i = r.len - 1; i >= 0; i--) {
      const t = r.tAt(i);
      if (t <= target) { if (target - t <= gap) ref = r.get(i).c; break; } // the close of the candle at or just before the window start
    }
    if (ref === null && r.tAt(0) > target && r.tAt(0) <= target + tol) ref = r.get(0).o; // history starts within a hair of the window start
    return ref === null ? null : fraction(cur, ref);
  }

  // ---- persistence ----
  /** Reads the stored candles back (keeps the most recently updated markets). */
  load(): number {
    const st = this.o.store;
    if (!st) return 0;
    const t0 = this.now();
    const rows = st.loadCandles(t0 - DAY_MS, t0 - WEEK_MS), byMint = new Map<string, StoredCandle[]>();
    for (const r of rows) { const a = byMint.get(r.mint); if (a) a.push(r); else byMint.set(r.mint, [r]); }
    const newest = (a: StoredCandle[]) => a.reduce((m, r) => Math.max(m, r.candle.t), 0);
    const keep = [...byMint.entries()].sort((a, b) => newest(b[1]) - newest(a[1])).slice(0, this.maxMarkets);
    for (const [mint, cs] of keep) {
      const s = this.get(mint, true)!;
      for (const res of [15, 1] as const) {
        const l = laneOf(s, res), mine = cs.filter((c) => c.res === res).map((c) => c.candle).sort((a, b) => a.t - b.t);
        for (const c of mine.slice(-l.ring.cap)) l.ring.push(c);
        if (mine.length) l.flushedT = mine[mine.length - 1].t;
      }
      const last = s.m1.ring.len ? s.m1.ring.get(s.m1.ring.len - 1) : s.m15.ring.len ? s.m15.ring.get(s.m15.ring.len - 1) : null;
      if (last) { s.touched = last.t; s.tick = { tMs: last.t, mark: last.c }; }
    }
    return keep.length;
  }
  /** Writes what changed since the last flush (closed buckets and the open one), at most every flushMs unless `force`. */
  flush(nowMs: number = this.now(), force = false): boolean {
    const st = this.o.store;
    if (!st || (!force && nowMs - this.lastFlush < this.flushMs)) return false;
    this.lastFlush = nowMs;
    const rows: StoredCandle[] = [];
    for (const [mint, s] of this.series) {
      for (const res of [1, 15] as const) {
        const l = laneOf(s, res), r = l.ring;
        let i = r.len;
        while (i > 0 && r.tAt(i - 1) >= l.flushedT) i--;
        for (; i < r.len; i++) rows.push({ mint, res, candle: r.get(i) });
        if (r.len) l.flushedT = r.tAt(r.len - 1);
      }
    }
    if (rows.length) st.saveCandles(rows);
    st.pruneCandles(nowMs - DAY_MS, nowMs - WEEK_MS);
    if (this.evicted.size) { st.dropCandleMints([...this.evicted]); this.evicted.clear(); }
    return true;
  }
}

/** (cur - ref) / ref with 6 decimals, exact in bigint ("0.012345", "-0.500000"). */
export function fraction(cur: bigint, ref: bigint): string | null {
  if (ref <= 0n) return null;
  const d = ((cur - ref) * 1_000_000n) / ref, neg = d < 0n, a = neg ? -d : d;
  return `${neg ? "-" : ""}${a / 1_000_000n}.${(a % 1_000_000n).toString().padStart(6, "0")}`;
}
