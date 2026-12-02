/**
 * SEARCH ANY COIN: `POST /paper/markets/resolve {mint}`. Finds the best SOL-quoted pool of a Solana token on a venue we read, verifies it ON CHAIN
 * (the same checks every tracked pool gets, `ExternalPriceSource.inspect`) and, for a signed-in wallet, adds it as an ON-DEMAND external market.
 *
 *   Lookup       GeckoTerminal `GET /api/v2/networks/solana/tokens/{mint}/pools?page=1` only NAMES candidate pools (and their dex); nothing from it is
 *                a price or a reserve. When the pasted address is no token GeckoTerminal knows, `GET /networks/solana/pools/{address}` is tried once (a
 *                DexScreener link carries the pool address) and the pool's non-SOL token is used.
 *   Choice       candidates are the pools paired with wrapped SOL (either side) on a supported venue; up to 4 of them are read on chain and the one with
 *                the most real SOL wins. Under PAPER_EXTERNAL_MIN_LIQ_SOL (default 300) the answer is a refusal, as for the discovered markets.
 *   Limits       the whole list holds at most `maxTotal` on-demand pools (PAPER_EXTERNAL_ONDEMAND_MAX, default 100) and one wallet adds at most
 *                `perWalletPerHour` (5); lookups that add nothing are limited too, refusals are remembered for 10 minutes, and GeckoTerminal is asked
 *                one request at a time, 2.5 s apart. An anonymous caller gets a read-only PREVIEW (nothing is added) under a stricter per-IP limit.
 *   Life         an on-demand pool is pinned while anyone has a position, order or trigger there; otherwise it is evicted after 24 h without trades.
 */
import { PaperError } from "./errors.js";
import { PoolReject, WSOL, VENUE_LABEL, isPoolAddress } from "./poolbase.js";
import { LISTING_RULES, listingProblem, readTx24, type ListingRules, type Tx24 } from "./poolpick.js";
import { venueOfDex, type ExternalPriceSource, type FetchJson, type PoolInspection } from "./external.js";

export type ResolveState = "warming" | "ready" | "preview";
export interface ResolveResult {
  paper: true; mint: string; /** the market id to open (the mint) */ market: string; state: ResolveState;
  /** seconds until the market can be traded (0 when ready) */ etaSec: number;
  symbol: string; venue: string; venueLabel: string; pool: string; solLiquidity: string; decimals: number;
  /** true when this call added the market; false when it already existed or this was a preview */ added: boolean;
}
export interface ResolverOptions {
  ext: ExternalPriceSource;
  fetchJson: FetchJson;
  /** The real SOL a pool needs (lamports); default 300 SOL */ minLiqLamports?: bigint;
  /** Smallest 24 h volume (USD, from GeckoTerminal) a coin needs to be added; a coin with NO recent trading is a dead pool. Default 1000. A missing figure is not held against the coin. 0 = off. */ minVolumeUsd?: number;
  /** Listing sanity (pool age, volume / liquidity, 24 h crash); default LISTING_RULES. Each check needs GeckoTerminal's figure and is skipped without it. */ rules?: Partial<ListingRules>;
  maxPerWalletPerHour?: number; lookupsPerWalletPerHour?: number; anonPerMin?: number; anonGlobalPerMin?: number;
  nowMs?: () => number; sleep?: (ms: number) => Promise<void>; gapMs?: number; log?: (m: string) => void;
}
const HOUR = 3_600_000, MIN = 60_000;
const REFUSAL_TTL_MS = 10 * MIN, PREVIEW_TTL_MS = 60_000, MAX_QUEUE = 8, MAX_INSPECT = 4;
const GT = "https://api.geckoterminal.com/api/v2/networks/solana";

interface Cand { pool: string; dex: string; venue: ReturnType<typeof venueOfDex>; liq: number; vol: number; /** GeckoTerminal gave a 24 h volume (0 is then a real 0, not a missing figure) */ volKnown: boolean; /** GeckoTerminal 24 h price change, percent */ chg24?: number; /** GeckoTerminal 24 h trade, buyer and seller counts */ tx24?: Tx24; symbol: string; name: string; createdMs?: number }
const clean = (s: unknown, max: number): string => (typeof s === "string" ? s.replace(/[^\p{L}\p{N} ._$-]/gu, "").trim().slice(0, max) : "");
const rel = (e: unknown, r: string): string | null => { const v = (e as { relationships?: Record<string, { data?: { id?: unknown } }> }).relationships?.[r]?.data?.id; return typeof v === "string" ? v : null; };
const tokOf = (e: unknown, r: string): string | null => { const v = rel(e, r); return v && v.startsWith("solana_") ? v.slice(7) : null; };

/** The pools of `mint` that are paired with wrapped SOL, from a GeckoTerminal tokens/{mint}/pools (or pools/{x}) answer. Untrusted: validated and sanitised. */
export function parseTokenPools(json: unknown, mint: string): { sol: Cand[]; other: number } {
  const data = (json as { data?: unknown } | null)?.data;
  const list = Array.isArray(data) ? data : data && typeof data === "object" ? [data] : [];
  const sol: Cand[] = []; let other = 0;
  for (const e of list.slice(0, 40)) {
    try {
      const a = (e as { attributes?: Record<string, unknown> }).attributes ?? {};
      const b = tokOf(e, "base_token"), q = tokOf(e, "quote_token");
      const paired = (b === mint && q === WSOL) || (q === mint && b === WSOL);
      if (!paired || !isPoolAddress(a.address)) { other++; continue; }
      const dex = clean(rel(e, "dex") ?? "", 40);
      const liqRaw = Number(a.reserve_in_usd), volRaw = Number((a.volume_usd as { h24?: unknown } | undefined)?.h24);
      const created = typeof a.pool_created_at === "string" ? Date.parse(a.pool_created_at) : NaN;
      const sym = clean(typeof a.name === "string" ? a.name.split(" / ").find((x) => x.trim().toUpperCase() !== "SOL") ?? "" : "", 12);
      sol.push({ pool: a.address as string, dex, venue: venueOfDex(dex), liq: Number.isFinite(liqRaw) && liqRaw > 0 ? liqRaw : 0, vol: Number.isFinite(volRaw) && volRaw > 0 ? volRaw : 0, volKnown: Number.isFinite(volRaw), ...(Number.isFinite(Number((a.price_change_percentage as { h24?: unknown } | undefined)?.h24)) ? { chg24: Number((a.price_change_percentage as { h24?: unknown }).h24) } : {}), symbol: sym || mint.slice(0, 4), name: sym || mint.slice(0, 4), ...(Number.isFinite(created) && created > 0 ? { createdMs: created } : {}), ...(readTx24(a) ? { tx24: readTx24(a)! } : {}) });
    } catch { other++; }
  }
  return { sol, other };
}
/** A GeckoTerminal pool document's non-SOL token, when the pool is paired with wrapped SOL (the pasted address was a pool). */
export function tokenOfPoolDoc(json: unknown): string | null {
  const e = (json as { data?: unknown } | null)?.data;
  if (!e || typeof e !== "object" || Array.isArray(e)) return null;
  const b = tokOf(e, "base_token"), q = tokOf(e, "quote_token");
  if (b === WSOL && q && q !== WSOL && isPoolAddress(q)) return q;
  if (q === WSOL && b && b !== WSOL && isPoolAddress(b)) return b;
  return null;
}

/** A lookup's answer: the preview result and the chosen candidate (absent when the market was already tracked). */
interface Looked { r: ResolveResult; c?: Cand }
const refuse = (status: number, code: string, message: string) => new PaperError(status, code, message);
const solText = (lamports: bigint) => `${Number(lamports / 1_000_000n) / 1000}`;

export class MarketResolver {
  private nowMs: () => number; private sleep: (ms: number) => Promise<void>; private gap: number;
  private minVol: number; private rules: ListingRules;
  private minLiq: bigint; private perWallet: number; private lookups: number; private anonPerMin: number; private anonGlobal: number;
  private adds = new Map<string, number[]>(); private looks = new Map<string, number[]>(); private anon = new Map<string, number[]>(); private anonAll = new Map<string, number[]>();
  private refusals = new Map<string, { until: number; err: PaperError }>();
  private previews = new Map<string, { until: number; r: ResolveResult }>();
  private inflight = new Map<string, Promise<Looked>>();
  private queue: Promise<unknown> = Promise.resolve(); private queued = 0; private lastCall = -Infinity; private pausedUntil = 0;
  constructor(private o: ResolverOptions) {
    this.nowMs = o.nowMs ?? Date.now; this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))); this.gap = o.gapMs ?? 2_500;
    this.rules = { ...LISTING_RULES, ...o.rules }; this.minVol = o.minVolumeUsd ?? 1_000; this.minLiq = o.minLiqLamports ?? 300_000_000_000n; this.perWallet = o.maxPerWalletPerHour ?? 5; this.lookups = o.lookupsPerWalletPerHour ?? 30;
    this.anonPerMin = o.anonPerMin ?? 4; this.anonGlobal = o.anonGlobalPerMin ?? 20;
  }
  get minLiqSol(): number { return Number(this.minLiq / 1_000_000n) / 1000; }

  private hit(m: Map<string, number[]>, key: string, windowMs: number, max: number): boolean { // true when allowed (and counted)
    const now = this.nowMs(), a = (m.get(key) ?? []).filter((t) => now - t < windowMs);
    if (a.length >= max) { m.set(key, a); return false; }
    a.push(now); m.set(key, a);
    if (m.size > 5_000) for (const [k, v] of m) if (!v.some((t) => now - t < windowMs)) m.delete(k);
    return true;
  }
  /** One GeckoTerminal request at a time, `gap` apart; a 429 pauses everyone for a minute. */
  private gt(path: string): Promise<unknown> {
    if (this.queued >= MAX_QUEUE) return Promise.reject(refuse(503, "busy", "Too many lookups at the moment; try again in a minute."));
    this.queued++;
    const run = async (): Promise<unknown> => {
      try {
        const now = this.nowMs();
        if (this.pausedUntil > now) throw refuse(503, "busy", "The coin lookup is rate limited right now; try again in a minute.");
        const wait = this.lastCall + this.gap - now;
        if (wait > 0) await this.sleep(wait);
        this.lastCall = this.nowMs();
        try { return await this.o.fetchJson(`${GT}/${path}`); } catch (e) {
          const msg = (e as Error).message ?? "";
          if (/\b429\b/.test(msg)) this.pausedUntil = this.nowMs() + MIN;
          if (/\b404\b/.test(msg)) return null;
          throw refuse(502, "lookup_failed", "The coin lookup (GeckoTerminal) failed; try again shortly.");
        }
      } finally { this.queued--; }
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => undefined);
    return p;
  }

  private shape(i: PoolInspection, symbol: string, state: ResolveState, etaSec: number, added: boolean): ResolveResult {
    return { paper: true, mint: i.baseMint, market: i.baseMint, state, etaSec, symbol, venue: i.venue, venueLabel: VENUE_LABEL[i.venue], pool: i.pool, solLiquidity: solText(i.solLamports), decimals: i.decimals, added };
  }
  private existing(mint: string): ResolveResult | null {
    const st = this.o.ext.stateOf(mint);
    if (!st) return null;
    this.o.ext.touch(mint);
    const ready = st.state === "ok";
    return { paper: true, mint, market: mint, state: ready ? "ready" : "warming", etaSec: ready ? 0 : st.etaSec, symbol: "", venue: "", venueLabel: "", pool: st.pool, solLiquidity: "", decimals: 0, added: false };
  }

  /**
   * Resolves `mint`. `who` is the signed-in wallet, or `{ ip }` for an anonymous preview. Throws PaperError for every refusal (400 invalid_mint,
   * 422 no_sol_pool / unsupported_venue / low_liquidity / pool_unusable, 429 limits, 502 / 503 lookup trouble).
   */
  async resolve(mint: unknown, who: { wallet: string } | { ip: string }): Promise<ResolveResult> {
    if (typeof mint !== "string" || !isPoolAddress(mint) || mint === WSOL) throw refuse(400, "invalid_mint", "That is not a Solana token address.");
    const known = this.existing(mint);
    if (known) return known;
    const now = this.nowMs(), key = "wallet" in who ? who.wallet : `ip|${who.ip}`;
    const bad = this.refusals.get(mint);
    if (bad && bad.until > now) throw bad.err;
    if (!("wallet" in who)) {
      const pv = this.previews.get(mint);
      if (pv && pv.until > now) return pv.r;
      if (!this.hit(this.anon, key, MIN, this.anonPerMin) || !this.hit(this.anonAll, "all", MIN, this.anonGlobal)) throw refuse(429, "rate_limited", "Too many lookups; sign in to add coins, or try again in a minute.");
    } else if (!this.hit(this.looks, key, HOUR, this.lookups)) throw refuse(429, "rate_limited", `Too many coin lookups this hour (${this.lookups}); try again later.`);
    else if ((this.adds.get(key) ?? []).filter((t) => now - t < HOUR).length >= this.perWallet) throw refuse(429, "add_limit", `You can add ${this.perWallet} new coins per hour; try again later.`);
    let p = this.inflight.get(mint);
    const first = !p;
    if (!p) { p = this.lookup(mint).finally(() => this.inflight.delete(mint)); this.inflight.set(mint, p); }
    let got: Looked, found: ResolveResult;
    try { got = await p; found = got.r; } catch (e) {
      if (e instanceof PaperError && e.status === 422 && first) this.refusals.set(mint, { until: this.nowMs() + REFUSAL_TTL_MS, err: e });
      if (this.refusals.size > 500) this.refusals.delete(this.refusals.keys().next().value as string);
      throw e;
    }
    if (!("wallet" in who)) { this.previews.set(mint, { until: this.nowMs() + PREVIEW_TTL_MS, r: found }); if (this.previews.size > 200) this.previews.delete(this.previews.keys().next().value as string); return found; }
    // signed in: add it (a second caller that shared the lookup finds it tracked already)
    const again = this.existing(mint);
    if (again) return { ...again, symbol: found.symbol, venue: found.venue, venueLabel: found.venueLabel, solLiquidity: found.solLiquidity, decimals: found.decimals };
    if (!got.c) return found; // the lookup found the market already tracked
    const c = got.c;
    const r = this.o.ext.addOnDemand({ pool: found.pool, symbol: c.symbol, name: c.name, createdMs: c.createdMs });
    if (r === "delisted") throw refuse(422, "delisted", "This coin's pool was delisted (drained, broken or no trading) and is not listed again for now.");
    if (r === "full") throw refuse(503, "on_demand_full", "The list of added coins is full right now; try again later.");
    const a = (this.adds.get(key) ?? []).filter((t) => this.nowMs() - t < HOUR); a.push(this.nowMs()); this.adds.set(key, a);
    const st = await this.o.ext.sampleNow(found.pool);
    if (!st || st.state === "unavailable") throw refuse(422, "pool_unusable", `That pool cannot be priced safely${st?.reason ? ` (${st.reason.replace(/_/g, " ")})` : ""}.`);
    const ready = st.state === "ok";
    return { ...found, state: ready ? "ready" : "warming", etaSec: ready ? 0 : st.etaSec, added: r === "added" };
  }

  /** Finds and verifies the best pool for `mint` (no tracking). The answer carries the chosen candidate for the add. */
  private async lookup(mint: string): Promise<Looked> {
    let doc = await this.gt(`tokens/${mint}/pools?page=1`);
    let parsed = doc ? parseTokenPools(doc, mint) : { sol: [], other: 0 };
    let target = mint;
    if (!parsed.sol.length && !parsed.other) { // GeckoTerminal does not know this address as a token: maybe it is a pool (DexScreener links carry the pool)
      const pdoc = await this.gt(`pools/${mint}`);
      const tok = pdoc ? tokenOfPoolDoc(pdoc) : null;
      if (tok) {
        const known = this.existing(tok);
        if (known) return { r: known };
        target = tok; doc = await this.gt(`tokens/${tok}/pools?page=1`); parsed = doc ? parseTokenPools(doc, tok) : { sol: [], other: 0 };
      }
    }
    if (!parsed.sol.length) throw refuse(422, "no_sol_pool", "No SOL-quoted pool was found for this coin.");
    const supported = parsed.sol.filter((c) => c.venue !== null).sort((a, b) => b.liq - a.liq || b.vol - a.vol).slice(0, MAX_INSPECT);
    const unsupportedNames = [...new Set(parsed.sol.filter((c) => c.venue === null).map((c) => c.dex || "unknown"))].slice(0, 3);
    if (!supported.length) throw refuse(422, "unsupported_venue", `Unsupported venue: ${unsupportedNames.join(", ")}.`);
    let best: { i: PoolInspection; c: Cand } | null = null; let wrongOwner = false, lastReject = "", lastWhy = "";
    for (const c of supported) {
      if (this.o.ext.isBlocked(c.pool)) { lastReject = "delisted"; continue; } // delisted not long ago
      try {
        const i = await this.o.ext.inspect(c.pool);
        if (i.baseMint !== target) continue; // the pool is not about this token after all
        if (!best || i.solLamports > best.i.solLamports) best = { i, c };
      } catch (e) {
        if (e instanceof PoolReject) { if (e.code === "wrong_owner") { wrongOwner = true; unsupportedNames.unshift(c.dex || "unknown"); } else { lastReject = e.code; lastWhy = e.message.replace(/^[a-z_]+: /, ""); } }
        else throw refuse(502, "rpc_error", "The chain could not be read right now; try again shortly.");
      }
    }
    if (!best) {
      if (wrongOwner && !lastReject) throw refuse(422, "unsupported_venue", `Unsupported venue: ${[...new Set(unsupportedNames)].slice(0, 3).join(", ")}.`);
      if (lastReject === "unsafe_token" || lastReject === "concentrated_holders") throw refuse(422, lastReject, `This coin is not admitted (${lastWhy}).`); // a scam signature: say what it is
      throw refuse(422, "pool_unusable", `No pool of this coin can be priced safely${lastReject ? ` (${lastReject.replace(/_/g, " ")})` : ""}.`);
    }
    if (best.i.solLamports < this.minLiq) throw refuse(422, "low_liquidity", `No SOL pool with at least ${this.minLiqSol} SOL (the deepest has ${solText(best.i.solLamports)} SOL).`);
    if (this.minVol > 0 && best.c.volKnown && best.c.vol < this.minVol) throw refuse(422, "inactive", `This coin has almost no trading (about $${Math.round(best.c.vol)} in 24 h, the minimum is $${this.minVol}).`);
    const bad = listingProblem({ ...(best.c.createdMs !== undefined ? { createdMs: best.c.createdMs } : {}), ...(best.c.volKnown ? { volume24hUsd: best.c.vol } : {}), liquidityUsd: best.c.liq, ...(best.c.chg24 !== undefined ? { priceChange24hPct: best.c.chg24 } : {}), ...(best.c.tx24 ? { tx24: best.c.tx24 } : {}), mint: best.i.baseMint, symbol: best.c.symbol, name: best.c.name }, this.rules, this.nowMs());
    if (bad) { const [code, why] = bad.split(": "); throw refuse(422, code, `This coin is not admitted (${why}).`); }
    return { r: this.shape(best.i, best.c.symbol, "preview", 300, false), c: best.c };
  }
}
