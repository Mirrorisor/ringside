/**
 * HYPERLIQUID markets for PAPER perps: BTC, ETH, SOL and the liquid memecoins listed on Hyperliquid's main perp venue, priced from Hyperliquid's
 * public info API. Simulation only: nothing here trades on Hyperliquid, signs anything or sends a transaction. Read-only, server-side only.
 *
 *   Data      one `POST <HL_API_URL> {"type":"metaAndAssetCtxs"}` per crank interval (PAPER_HL_POLL_MS) covers every market. The answer is a
 *             2-element array: [meta { universe: [{ name, szDecimals, maxLeverage, isDelisted?, onlyIsolated? }] }, assetCtxs[]], the contexts
 *             aligned with the universe by index, every number a decimal STRING (markPx, midPx, oraclePx, openInterest in coins, dayNtlVlm,
 *             funding, prevDayPx). `parseMetaAndAssetCtxs` is written to exactly that shape and throws `HlParseError` for anything else; one
 *             malformed entry is skipped (reported), never believed.
 *   Trust     the prices are Hyperliquid's own, off-chain: trusted for paper only (there is no on-chain proof, unlike the pool markets).
 *   Id        `hl:<NAME>` with NAME validated as [A-Za-z0-9]{1,20}; it is only ever bound as a SQL parameter or set as a text node.
 *   Units     UNIT-AGNOSTIC ENGINE: PnL is notional x (mark / entry - 1), funding and the caps are in USDC, leverage and liquidation are ratios.
 *             So a Hyperliquid mark is stored as USD PER COIN in Q64 (markPx << 64, exact for the decimal string) and the market carries
 *             `quote: "usd"`; no SOL/USD conversion happens anywhere, so the USD PnL is exact (a 10% move is exactly 10% of the notional).
 *             Everything that turns a Q64 price into a number for people (API fields, UI, PnL card) must read the quote: SOL-quoted markets
 *             show SOL per token, usd-quoted ones show USD per coin (`*Usd` API fields).
 *   Spot/TWAP spot = markPx; the TWAP is the service's own 300 s time-weighted average of its samples (twap.ts, shared with external pools).
 *             Until 300 s of samples exist the market is `warming` (no new opens); a failed fetch, an unparseable asset, or a gap of more than
 *             2 poll intervals throws the history away and it warms up again; a quote older than 30 s is no longer served. Same rules as external.ts.
 *   Caps      per-side OI cap = Hyperliquid's openInterest x markPx x PAPER_HL_CAP_BPS_OF_OI / 10000 (default 10 bps), handed to the engine as
 *             `PriceView.capUsd` (the engine multiplies by capScale x PAPER_CAP_MULT as for every market, and is otherwise unchanged).
 *   Leverage  paper-only majors tier 3 (tiers.ts: max 20x, maintenance 2.5%, fee 0.05%), further limited to Hyperliquid's maxLeverage (`PriceView.maxLeverage`).
 *   Listing   always BTC, ETH, SOL; then the top coins by dayNtlVlm above PAPER_HL_MIN_VOLUME_USD, up to PAPER_HL_MAX in total. Markets are
 *             added and never dropped; a coin Hyperliquid marks isDelisted becomes reduce-only.
 */
import { TwapRing, TWAP_WINDOW_MS } from "./twap.js";
import type { DelistNotice, HlInfo, PriceSource, SolUsd, TokenQuote } from "./prices.js";

export const HL_DEFAULT_URL = "https://api.hyperliquid.xyz/info";
export const HL_ALWAYS = ["BTC", "ETH", "SOL"] as const;
export const HL_PREFIX = "hl:";
/** NAME as Hyperliquid spells it (BTC, ETH, kPEPE, 1000BONK ...). */
export const HL_NAME_RE = /^[A-Za-z0-9]{1,20}$/;
const HL_ID_RE = /^hl:[A-Za-z0-9]{1,20}$/;
export const isHlMint = (s: unknown): s is string => typeof s === "string" && HL_ID_RE.test(s);
export const hlMintOf = (name: string): string => `${HL_PREFIX}${name}`;
const MAX_UNIVERSE = 5_000, MAX_BODY = 8_000_000, FETCH_TIMEOUT_MS = 5_000, STALE_QUOTE_MS = 30_000, MAX_TRACKED = 200;

export class HlParseError extends Error {
  constructor(message: string) { super(`hyperliquid: ${message}`); this.name = "HlParseError"; }
}

// ---- decimal strings ---------------------------------------------------------------------------------------------
interface Dec { int: bigint; scale: number }
/** "65432.5" -> {int: 654325, scale: 1}. Plain decimals only (no sign, no exponent), at most 18 digits either side of the point. */
function parseDec(v: unknown): Dec | null {
  if (typeof v !== "string") return null;
  const m = /^(\d{1,18})(?:\.(\d{1,18}))?$/.exec(v);
  if (!m) return null;
  const frac = m[2] ?? "";
  return { int: BigInt(m[1] + frac), scale: frac.length };
}
/** Exact Q64 of a decimal: floor(value x 2^64). Null when zero or absurdly large. */
function decToQ64(d: Dec): bigint | null {
  const q = (d.int << 64n) / 10n ** BigInt(d.scale);
  return q > 0n && q < 1n << 120n ? q : null;
}
/** Q64 of a decimal string (exported for tests). */
export const decimalToQ64 = (s: string): bigint | null => { const d = parseDec(s); return d ? decToQ64(d) : null; };

// ---- the parser --------------------------------------------------------------------------------------------------
export interface HlAsset {
  name: string; index: number; szDecimals: number; maxLeverage: number; isDelisted: boolean; onlyIsolated: boolean;
  /** markPx / midPx / oraclePx / prevDayPx as USD per coin, Q64 (mid, oracle and prevDay are null when absent) */
  markPxQ64: bigint; midPxQ64: bigint | null; oraclePxQ64: bigint | null; prevDayPxQ64: bigint | null;
  /** openInterest, in coins, exactly as Hyperliquid wrote it */ openInterest: string;
  /** openInterest x markPx in USD, 6 dp base units */ oiUsd: bigint;
  /** 24 h notional volume, USD */ dayNtlVlm: number;
  /** funding as written (informational: paper funding is the engine's own) */ funding: string | null;
}
export interface HlParsed { assets: HlAsset[]; skipped: { index: number; name: string | null; reason: string }[] }

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Parses the `metaAndAssetCtxs` answer. Throws `HlParseError` when the whole shape is wrong (not a 2-element array, no universe, contexts
 * that do not line up with it). A single malformed entry is skipped with a reason, so one bad row cannot take the other markets down.
 */
export function parseMetaAndAssetCtxs(json: unknown): HlParsed {
  if (!Array.isArray(json) || json.length !== 2) throw new HlParseError("expected a 2-element array [meta, assetCtxs]");
  const [meta, ctxs] = json as [unknown, unknown];
  if (!isObj(meta) || !Array.isArray(meta.universe)) throw new HlParseError("meta.universe is missing or not an array");
  if (!Array.isArray(ctxs)) throw new HlParseError("assetCtxs is not an array");
  const universe = meta.universe as unknown[];
  if (universe.length !== ctxs.length) throw new HlParseError(`assetCtxs has ${ctxs.length} entries but the universe has ${universe.length}`);
  if (universe.length > MAX_UNIVERSE) throw new HlParseError(`implausible universe size ${universe.length}`);
  const out: HlParsed = { assets: [], skipped: [] };
  const seen = new Set<string>();
  universe.forEach((u, index) => {
    const skip = (name: unknown, reason: string) => out.skipped.push({ index, name: typeof name === "string" ? name.slice(0, 24) : null, reason });
    if (!isObj(u)) return skip(null, "universe entry is not an object");
    const name = u.name;
    if (typeof name !== "string" || !HL_NAME_RE.test(name)) return skip(name, "name is not [A-Za-z0-9]{1,20}");
    if (seen.has(name)) return skip(name, "duplicate name");
    const c = ctxs[index];
    if (!isObj(c)) return skip(name, "no asset context");
    const maxLeverage = u.maxLeverage, szDecimals = u.szDecimals;
    if (typeof maxLeverage !== "number" || !Number.isInteger(maxLeverage) || maxLeverage < 1 || maxLeverage > 1_000) return skip(name, "maxLeverage is not an integer from 1 to 1000");
    if (typeof szDecimals !== "number" || !Number.isInteger(szDecimals) || szDecimals < 0 || szDecimals > 18) return skip(name, "szDecimals is not an integer from 0 to 18");
    if (u.isDelisted !== undefined && typeof u.isDelisted !== "boolean") return skip(name, "isDelisted is not a boolean");
    if (u.onlyIsolated !== undefined && typeof u.onlyIsolated !== "boolean") return skip(name, "onlyIsolated is not a boolean");
    const mark = parseDec(c.markPx), oi = parseDec(c.openInterest), vlm = parseDec(c.dayNtlVlm);
    const markQ = mark ? decToQ64(mark) : null;
    if (!mark || markQ === null) return skip(name, "markPx is not a positive decimal string");
    if (!oi) return skip(name, "openInterest is not a decimal string");
    if (!vlm) return skip(name, "dayNtlVlm is not a decimal string");
    const opt = (v: unknown): bigint | null | undefined => { if (v === undefined || v === null) return null; const d = parseDec(v); return d ? decToQ64(d) : undefined; };
    const mid = opt(c.midPx), oracle = opt(c.oraclePx), prev = opt(c.prevDayPx);
    if (mid === undefined || oracle === undefined || prev === undefined) return skip(name, "midPx / oraclePx / prevDayPx is not a decimal string");
    seen.add(name);
    out.assets.push({
      name, index, szDecimals, maxLeverage, isDelisted: u.isDelisted === true, onlyIsolated: u.onlyIsolated === true,
      markPxQ64: markQ, midPxQ64: mid, oraclePxQ64: oracle, prevDayPxQ64: prev,
      openInterest: c.openInterest as string,
      oiUsd: (oi.int * mark.int * 1_000_000n) / 10n ** BigInt(oi.scale + mark.scale),
      dayNtlVlm: Number(vlm.int) / 10 ** vlm.scale, funding: typeof c.funding === "string" && /^-?\d{1,3}(\.\d{1,18})?$/.test(c.funding) ? c.funding : null,
    });
  });
  return out;
}

// ---- config --------------------------------------------------------------------------------------------------------
export interface HlConfig { enabled: boolean; apiUrl: string; pollMs: number; minVolumeUsd: number; max: number; capBpsOfOi: number }
/** PAPER_HYPERLIQUID (default on; 0 off), HL_API_URL, PAPER_HL_POLL_MS (1000-600000, 5000), PAPER_HL_MIN_VOLUME_USD (1000000), PAPER_HL_MAX (3-200, 30), PAPER_HL_CAP_BPS_OF_OI (1-10000, 10). A bad value throws at start. */
export function hlConfigFromEnv(env: Record<string, string | undefined>): HlConfig {
  const int = (name: string, def: number, min: number, max: number) => {
    const v = env[name];
    if (v === undefined || v === "") return def;
    if (!/^\d{1,9}$/.test(v) || Number(v) < min || Number(v) > max) throw new Error(`${name} must be an integer from ${min} to ${max}`);
    return Number(v);
  };
  let minVolumeUsd = 1_000_000;
  const mv = env.PAPER_HL_MIN_VOLUME_USD;
  if (mv !== undefined && mv !== "") { if (!/^\d{1,15}(\.\d{1,6})?$/.test(mv)) throw new Error("PAPER_HL_MIN_VOLUME_USD must be a non-negative number"); minVolumeUsd = Number(mv); }
  const apiUrl = env.HL_API_URL || HL_DEFAULT_URL;
  let u: URL;
  try { u = new URL(apiUrl); } catch { throw new Error("HL_API_URL must be a URL"); }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1"))) throw new Error("HL_API_URL must be https (http only for localhost)");
  return {
    enabled: env.PAPER_HYPERLIQUID !== "0", apiUrl, pollMs: int("PAPER_HL_POLL_MS", 5_000, 1_000, 600_000), minVolumeUsd,
    max: int("PAPER_HL_MAX", 30, HL_ALWAYS.length, MAX_TRACKED), capBpsOfOi: int("PAPER_HL_CAP_BPS_OF_OI", 10, 1, 10_000),
  };
}

// ---- fetching -------------------------------------------------------------------------------------------------------
export type HlFetch = (url: string, body: string, timeoutMs: number) => Promise<unknown>;
/** Plain fetch: POST JSON, short timeout, size cap. Throws on any failure. */
export const hlFetchDefault: HlFetch = async (url, body, timeoutMs) => {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`Hyperliquid answered ${res.status}`);
  const text = await res.text();
  if (text.length > MAX_BODY) throw new Error("Hyperliquid answer too large");
  return JSON.parse(text);
};

// ---- the source ------------------------------------------------------------------------------------------------------
interface HlState {
  name: string; ring: TwapRing; delisted: boolean;
  last?: { asset: HlAsset; tMs: number; twap: bigint; spot: bigint };
  status: { state: "pending" | "ok" | "warming" | "unavailable"; reason?: string };
}
export interface HlOptions { cfg: HlConfig; fetchJson?: HlFetch; nowMs?: () => number; log?: (m: string) => void; staleMs?: number }
const SLOT_MS = 400;

export class HyperliquidPriceSource {
  private markets = new Map<string, HlState>();
  private nowMs: () => number;
  private lastAttempt = -Infinity; private lastOkMs: number | null = null; private lastError: string | null = null;
  private inflight = false;
  constructor(private o: HlOptions) { this.nowMs = o.nowMs ?? Date.now; }
  private get pollMs() { return this.o.cfg.pollMs; }
  private log(m: string) { this.o.log?.(m); }
  has(mint: string): boolean { return isHlMint(mint) && this.markets.has(mint.slice(HL_PREFIX.length)); }
  count(): number { return this.markets.size; }

  /** One poll: a single request for every market. Never throws; a failure sends every market back to warming. Skipped when polled less than one interval ago. */
  async tick(): Promise<void> {
    const now = this.nowMs();
    if (this.inflight || now - this.lastAttempt < Math.max(1_000, this.pollMs - 500)) return;
    this.inflight = true; this.lastAttempt = now;
    try {
      let parsed: HlParsed;
      try {
        const json = await (this.o.fetchJson ?? hlFetchDefault)(this.o.cfg.apiUrl, JSON.stringify({ type: "metaAndAssetCtxs" }), Math.min(FETCH_TIMEOUT_MS, Math.max(1_000, this.pollMs)));
        parsed = parseMetaAndAssetCtxs(json);
      } catch (e) { this.failAll(e instanceof Error ? e.message : "fetch failed"); return; }
      this.apply(parsed, this.nowMs());
    } finally { this.inflight = false; }
  }
  private failAll(reason: string) {
    for (const s of this.markets.values()) { s.ring.clear(); s.status = { state: "unavailable", reason: "fetch_failed" }; }
    if (this.lastError !== reason) this.log(`[paper] hyperliquid: poll failed (${reason.slice(0, 120)}); markets are warming until it recovers`);
    this.lastError = reason;
  }
  private apply(p: HlParsed, t: number) {
    if (this.lastError !== null) this.log("[paper] hyperliquid: poll recovered");
    this.lastError = null; this.lastOkMs = t;
    const by = new Map(p.assets.map((a) => [a.name, a]));
    this.list(p);
    for (const s of this.markets.values()) {
      const a = by.get(s.name);
      if (!a) { s.ring.clear(); s.status = { state: "unavailable", reason: "not_in_response" }; continue; }
      if (a.isDelisted) s.delisted = true; // sticky: a market that was delisted stays reduce-only
      const last = s.ring.lastMs;
      if (last !== null && t - last > 2 * this.pollMs) s.ring.clear(); // a gap in the history: warm up again
      s.ring.add(t, a.markPxQ64);
      const tw = s.ring.twap() ?? [a.markPxQ64, 0];
      s.last = { asset: a, tMs: t, twap: tw[0], spot: a.markPxQ64 };
      s.status = { state: tw[1] >= TWAP_WINDOW_MS ? "ok" : "warming" };
    }
  }
  /** Adds new listings (never removes): BTC, ETH, SOL always, then the top by 24 h volume above the minimum while there is room. */
  private list(p: HlParsed) {
    const live = p.assets.filter((a) => !a.isDelisted && !this.markets.has(a.name));
    const add = (a: HlAsset) => { this.markets.set(a.name, { name: a.name, ring: new TwapRing(), delisted: false, status: { state: "pending" } }); };
    for (const n of HL_ALWAYS) { const a = live.find((x) => x.name === n); if (a) add(a); }
    const rest = live.filter((a) => !this.markets.has(a.name) && a.dayNtlVlm >= this.o.cfg.minVolumeUsd).sort((a, b) => b.dayNtlVlm - a.dayNtlVlm || (a.name < b.name ? -1 : 1));
    for (const a of rest) { if (this.markets.size >= this.o.cfg.max) break; add(a); }
  }

  private quoteOf(s: HlState, now: number): TokenQuote | null {
    const l = s.last;
    if (!l || now - l.tMs > (this.o.staleMs ?? STALE_QUOTE_MS)) return null;
    const tw = s.ring.twap(), age = now - l.tMs;
    // Warming until a full window of samples exists; also while the newest sample is over 2 poll intervals old or the last poll failed.
    const warming = !tw || tw[1] < TWAP_WINDOW_MS || age > 2 * this.pollMs || s.status.state === "unavailable";
    const a = l.asset, capUsd = (a.oiUsd * BigInt(this.o.cfg.capBpsOfOi)) / 10_000n;
    const twap = tw ? tw[0] : l.twap;
    const hl: HlInfo = { name: a.name, maxLeverage: a.maxLeverage, delisted: s.delisted, oiUsd: a.oiUsd, capUsd, dayNtlVlm: a.dayNtlVlm, prevDayPxQ64: a.prevDayPxQ64 };
    const mint = hlMintOf(a.name);
    return {
      mint, curve: mint, creator: "", name: a.name, symbol: a.name, createdSlot: 0n, createdTs: 0n, complete: false, migrated: false,
      virtualSol: 0n, virtualTokens: 0n, curveTwapQ64: twap, quote: "usd", hl, slot: BigInt(Math.floor(now / SLOT_MS)),
      view: { twap, spot: l.spot, solReserve: 0n, warming, capUsd, maxLeverage: BigInt(a.maxLeverage) },
    };
  }
  /** Every market that has a price now. */
  discoverQuotes(): TokenQuote[] {
    const now = this.nowMs();
    return [...this.markets.values()].map((s) => this.quoteOf(s, now)).filter((q): q is TokenQuote => q !== null);
  }
  /** The quotes for the Hyperliquid markets among `mints`, from the latest poll (no request: one call per interval is the budget). */
  readAt(mints: string[]): TokenQuote[] {
    const now = this.nowMs(), out: TokenQuote[] = [];
    for (const m of new Set(mints)) { const s = isHlMint(m) ? this.markets.get(m.slice(HL_PREFIX.length)) : undefined; const q = s ? this.quoteOf(s, now) : null; if (q) out.push(q); }
    return out;
  }
  /** JSON-safe health (bounded). */
  status() {
    const now = this.nowMs();
    return {
      enabled: true as const, pollMs: this.pollMs, lastOkAgeMs: this.lastOkMs === null ? null : now - this.lastOkMs, lastError: this.lastError,
      markets: [...this.markets.values()].slice(0, MAX_TRACKED).map((s) => {
        const cov = s.ring.twap();
        return { name: s.name, state: s.status.state, reason: s.status.reason ?? null, delisted: s.delisted, sampleAgeMs: s.last ? now - s.last.tMs : null, coveredSec: cov ? Math.floor(cov[1] / 1000) : 0 };
      }),
    };
  }
}

/**
 * Any source plus the Hyperliquid one. A Hyperliquid mint is only ever served by Hyperliquid (it can never be a Solana address, so there is
 * no clash). It does not depend on the Solana side: with no Solana mints asked for the primary is not called, and when the primary fails
 * while Hyperliquid mints are being read, the Hyperliquid quotes are still returned (the failure is logged).
 */
export class WithHyperliquid implements PriceSource {
  constructor(private primary: PriceSource, private hl: HyperliquidPriceSource, private log: (m: string) => void = () => {}) {}
  async discover(): Promise<TokenQuote[]> {
    const own = this.hl.discoverQuotes();
    let main: TokenQuote[] = [];
    try { main = await this.primary.discover(); } catch (e) { if (!own.length) throw e; this.log(`[paper] discover failed (hyperliquid markets carry on): ${(e as Error).message}`); }
    return [...main, ...own];
  }
  async read(mints: string[]): Promise<{ slot: bigint; quotes: TokenQuote[] }> {
    const hlMints = mints.filter((m) => isHlMint(m)), rest = mints.filter((m) => !isHlMint(m));
    const extra = this.hl.readAt(hlMints);
    if (!rest.length) return { slot: 0n, quotes: extra };
    try { const r = await this.primary.read(rest); return { slot: r.slot, quotes: [...r.quotes, ...extra] }; }
    catch (e) { if (!hlMints.length) throw e; this.log(`[paper] read failed (hyperliquid markets carry on): ${(e as Error).message}`); return { slot: 0n, quotes: extra }; }
  }
  solUsd(): Promise<SolUsd | null> { return this.primary.solUsd(); }
  async tick(): Promise<void> {
    await Promise.allSettled([this.primary.tick ? this.primary.tick() : Promise.resolve(), this.hl.tick()]);
  }
  status(): unknown { return this.primary.status ? this.primary.status() : null; }
  evicted(): string[] { return this.primary.evicted ? this.primary.evicted() : []; }
  delisted(): DelistNotice[] { return this.primary.delisted ? this.primary.delisted() : []; }
  hlStatus(): unknown { return this.hl.status(); }
}

/** Wraps `primary` with Hyperliquid markets unless PAPER_HYPERLIQUID=0. */
export function withHyperliquid(primary: PriceSource, env: Record<string, string | undefined>, log: (m: string) => void, o: Partial<HlOptions> = {}): PriceSource {
  const cfg = hlConfigFromEnv(env);
  if (!cfg.enabled) return primary;
  const hl = new HyperliquidPriceSource({ cfg, log, ...o });
  log(`[paper] HYPERLIQUID markets on (simulation, prices from Hyperliquid's API, off-chain and trusted for paper only): poll ${cfg.pollMs} ms, up to ${cfg.max} markets (BTC, ETH, SOL plus 24 h volume over $${cfg.minVolumeUsd}), cap ${cfg.capBpsOfOi} bps of open interest`);
  return new WithHyperliquid(primary, hl, log);
}
