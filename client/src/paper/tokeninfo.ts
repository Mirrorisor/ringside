/**
 * TOKEN INFO for PAPER markets (display only): the logo, description and links of a Solana token and its market cap / 24 h volume, from
 * GeckoTerminal's free API. Nothing here ever feeds a price, a cap or an order.
 *
 *   GET /api/v2/networks/solana/tokens/{mint}/info   JSON:API; attributes: name, symbol, image_url, description, websites[], twitter_handle,
 *                                                    telegram_handle, discord_url, gt_score
 *   GET /api/v2/networks/solana/tokens/{mint}        attributes: fdv_usd, market_cap_usd (often null), volume_usd.h24, total_supply, price_usd
 *
 * Budget   GeckoTerminal allows about 30 requests a minute without a key. ONE queue serves every request, one at a time, `gapMs` apart
 *          (2.5 s, 24 a minute, leaving room for pool discovery's own calls). A 429 pauses the queue for a minute.
 * Cache    info is kept 24 h, market data 10 min; a miss (404, bad answer) is remembered for 2 h / 10 min so a token GeckoTerminal does not know
 *          is not asked again at once. Entries live in memory (bounded) and in SQLite (paper_tokeninfo), so a restart serves the old answers.
 * Lazy     `touch(mints)` queues only what is missing or stale, in the order asked (`urgent` goes first: the market on screen). Nothing is
 *          fetched on start, so a restart cannot cause a burst; a market never waits for any of it (`peek` is a memory read).
 * Sanitise every string is treated as hostile (a token's creator writes it): text loses HTML, control and bidi characters and is capped; image and
 *          website URLs must be https with a host; the image URL is only ever put in an <img src> by the browser (the server never fetches it);
 *          handles must match [A-Za-z0-9_]{1,32}; the Discord link must be on discord.gg / discord.com.
 */
import { isWallet } from "../social/siws.js";

export const GT_BASE = "https://api.geckoterminal.com/api/v2/networks/solana/tokens/";
export const INFO_TTL_MS = 24 * 3_600_000, MARKET_TTL_MS = 10 * 60_000, INFO_MISS_TTL_MS = 2 * 3_600_000, MARKET_MISS_TTL_MS = 10 * 60_000;
export const DESCRIPTION_MAX = 600;

export interface TokenInfo {
  name: string; symbol: string; imageUrl: string | null; description: string; websites: string[];
  twitter: string | null; telegram: string | null; discord: string | null; gtScore: number | null;
}
export interface TokenMarket { fdvUsd: number | null; marketCapUsd: number | null; volume24hUsd: number | null; totalSupply: number | null; priceUsd: number | null }

// ---- sanitising ------------------------------------------------------------------------------------------------------
/** Plain text: tags, entities-as-markup, control and bidi / zero-width characters removed, whitespace collapsed, capped (with an ellipsis). */
export function cleanText(v: unknown, max: number): string {
  if (typeof v !== "string") return "";
  let s = v.slice(0, max * 8);
  for (let i = 0; i < 3 && /<[^>]*>/.test(s); i++) s = s.replace(/<[^>]*>/g, " "); // tags (repeated, so "<<b>script>" cannot reassemble)
  s = s.replace(/[<>]/g, "")
    .replace(/[\u0000-\u001F\u007F-\u009F\u00AD\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB]/g, " ")
    .replace(/\s+/g, " ").trim();
  const cps = [...s];
  return cps.length > max ? `${cps.slice(0, max - 1).join("").trimEnd()}…` : s;
}
/** An https URL with a host (no credentials, no port tricks, at most 300 chars), as the browser would write it; else null. */
export function httpsUrl(v: unknown): string | null {
  if (typeof v !== "string" || v.length > 300 || /[\u0000- \u007F-\u009F"'<>\\`]/.test(v)) return null;
  let u: URL;
  try { u = new URL(v); } catch { return null; }
  if (u.protocol !== "https:" || u.username || u.password || !u.hostname.includes(".") || (u.port && u.port !== "443")) return null;
  return u.href;
}
const HANDLE = /^[A-Za-z0-9_]{1,32}$/;
/** A social handle without the @, or null. */
export function cleanHandle(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const h = v.trim().replace(/^@/, "");
  return HANDLE.test(h) ? h : null;
}
const discordUrl = (v: unknown): string | null => { const u = httpsUrl(v); return u && /^(discord\.gg|discord\.com|www\.discord\.com)$/.test(new URL(u).hostname) ? u : null; };
const finite = (v: unknown, max = 1e18): number | null => { const n = typeof v === "string" || typeof v === "number" ? Number(v) : NaN; return Number.isFinite(n) && n >= 0 && n <= max ? n : null; };
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// ---- parsers (JSON:API fixtures in test/paper-tokeninfo.test.mjs) ------------------------------------------------------
/** The `/info` answer; null when it is not the document for this mint. */
export function parseTokenInfo(json: unknown, mint?: string): TokenInfo | null {
  const a = isObj(json) && isObj(json.data) && isObj(json.data.attributes) ? json.data.attributes : null;
  if (!a) return null;
  if (mint !== undefined && typeof a.address === "string" && a.address !== mint) return null;
  const image = httpsUrl(a.image_url);
  const websites: string[] = [];
  if (Array.isArray(a.websites)) for (const w of a.websites) { const u = httpsUrl(w); if (u && !websites.includes(u)) websites.push(u); if (websites.length >= 3) break; }
  return {
    name: cleanText(a.name, 64), symbol: cleanText(a.symbol, 24),
    imageUrl: image && !/missing\.png/i.test(image) ? image : null, description: cleanText(a.description, DESCRIPTION_MAX), websites,
    twitter: cleanHandle(a.twitter_handle), telegram: cleanHandle(a.telegram_handle), discord: discordUrl(a.discord_url), gtScore: finite(a.gt_score, 100),
  };
}
/** The token document (market data). */
export function parseTokenMarket(json: unknown, mint?: string): TokenMarket | null {
  const a = isObj(json) && isObj(json.data) && isObj(json.data.attributes) ? json.data.attributes : null;
  if (!a) return null;
  if (mint !== undefined && typeof a.address === "string" && a.address !== mint) return null;
  const vol = isObj(a.volume_usd) ? a.volume_usd : {};
  return { fdvUsd: finite(a.fdv_usd), marketCapUsd: finite(a.market_cap_usd), volume24hUsd: finite(vol.h24), totalSupply: finite(a.total_supply), priceUsd: finite(a.price_usd) };
}

// ---- Hyperliquid display names -------------------------------------------------------------------------------------------
/** Hyperliquid coins' display names (the venue only gives tickers). Anything not listed shows its ticker. */
export const HL_NAMES: Record<string, string> = {
  BTC: "Bitcoin", ETH: "Ethereum", SOL: "Solana", HYPE: "Hyperliquid", XRP: "XRP", DOGE: "Dogecoin", BNB: "BNB", AVAX: "Avalanche", LINK: "Chainlink", ADA: "Cardano", SUI: "Sui",
  TON: "Toncoin", TRX: "TRON", DOT: "Polkadot", LTC: "Litecoin", BCH: "Bitcoin Cash", NEAR: "NEAR Protocol", APT: "Aptos", ARB: "Arbitrum", OP: "Optimism", UNI: "Uniswap", AAVE: "Aave",
  ATOM: "Cosmos", TIA: "Celestia", INJ: "Injective", SEI: "Sei", WLD: "Worldcoin", ENA: "Ethena", JUP: "Jupiter", WIF: "dogwifhat", BONK: "Bonk", PEPE: "Pepe", JTO: "Jito",
  TRUMP: "Official Trump", FARTCOIN: "Fartcoin", PENGU: "Pudgy Penguins", POPCAT: "Popcat", MOODENG: "Moo Deng", PNUT: "Peanut the Squirrel", ONDO: "Ondo", PENDLE: "Pendle",
  kPEPE: "Pepe", kBONK: "Bonk", kSHIB: "Shiba Inu", kFLOKI: "Floki", kLUNC: "Terra Classic", kNEIRO: "Neiro", kDOGS: "Dogs",
};
/** Solana-native Hyperliquid coins: the mint whose GeckoTerminal info gives the logo. (Anything else shows a letter avatar.) */
export const HL_SOLANA_MINTS: Record<string, string> = {
  SOL: "So11111111111111111111111111111111111111112", JUP: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", BONK: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
  kBONK: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", WIF: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm", JTO: "jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL",
};
export const hlDisplayName = (ticker: string): string => HL_NAMES[ticker] ?? ticker;

// ---- the cached, rate-limited fetcher -------------------------------------------------------------------------------------
export interface Entry { info: TokenInfo | null; infoAt: number; mkt: TokenMarket | null; mktAt: number }
export interface TokenInfoStore { loadTokenInfo(): ({ mint: string } & Entry)[]; saveTokenInfo(mint: string, e: Entry): void }
export type GtFetch = (url: string) => Promise<unknown>;
export const gtFetchDefault: GtFetch = async (url) => {
  if (!url.startsWith(GT_BASE)) throw new Error("unexpected token info URL");
  const res = await fetch(url, { headers: { accept: "application/json;version=20230302" }, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw Object.assign(new Error(`GeckoTerminal answered ${res.status}`), { status: res.status });
  const text = await res.text();
  if (text.length > 500_000) throw new Error("GeckoTerminal answer too large");
  return JSON.parse(text);
};
export interface TokenInfoOptions {
  store?: TokenInfoStore; fetchJson?: GtFetch; sleep?: (ms: number) => Promise<void>; nowMs?: () => number; log?: (m: string) => void;
  /** ms between two requests (default 2500 = 24 a minute) */ gapMs?: number; /** most queued requests (default 400) */ maxQueue?: number; /** most cached tokens (default 1000) */ maxEntries?: number;
}
interface Job { mint: string; kind: "info" | "market" }

export class TokenInfoService {
  private cache = new Map<string, Entry>();
  private queue: Job[] = [];
  private queued = new Set<string>();
  private running = false; private flying = "";
  private idleWaiters: (() => void)[] = [];
  private nowMs: () => number; private sleep: (ms: number) => Promise<void>; private gap: number; private maxQueue: number; private maxEntries: number;
  /** Requests made (for tests and the status line). */ requests = 0;
  constructor(private o: TokenInfoOptions = {}) {
    this.nowMs = o.nowMs ?? Date.now; this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.gap = o.gapMs ?? 2_500; this.maxQueue = o.maxQueue ?? 400; this.maxEntries = o.maxEntries ?? 1_000;
    try { for (const { mint, ...e } of o.store?.loadTokenInfo() ?? []) this.cache.set(mint, e); } catch (e) { o.log?.(`[paper] token info not loaded: ${(e as Error).message}`); }
  }
  /** What is known now (possibly stale); never waits, never throws. */
  peek(mint: string): { info: TokenInfo | null; market: TokenMarket | null } | null {
    const e = this.cache.get(mint);
    return e ? { info: e.info, market: e.mkt } : null;
  }
  /** Queues whatever is missing or stale for these Solana mints (others are ignored). `urgent` puts them in front (the market on screen). */
  touch(mints: string[], urgent = false): void {
    const now = this.nowMs(), jobs: Job[] = [];
    for (const mint of mints) {
      if (!isWallet(mint)) continue; // only a Solana address: no hl: ids, nothing user-typed ever reaches a URL
      const e = this.cache.get(mint);
      if (!e || now - e.infoAt >= (e.info ? INFO_TTL_MS : INFO_MISS_TTL_MS)) jobs.push({ mint, kind: "info" });
      if (!e || now - e.mktAt >= (e.mkt ? MARKET_TTL_MS : MARKET_MISS_TTL_MS)) jobs.push({ mint, kind: "market" });
    }
    const key = (j: Job) => `${j.kind}|${j.mint}`;
    if (urgent) { // in front of everything waiting (a job already waiting is moved up, one in flight is left alone)
      const front = jobs.filter((j) => key(j) !== this.flying);
      const set = new Set(front.map(key));
      this.queue = [...front, ...this.queue.filter((j) => !set.has(key(j)))];
      for (const j of front) this.queued.add(key(j));
    } else for (const j of jobs) { if (this.queued.has(key(j))) continue; if (this.queue.length >= this.maxQueue) break; this.queued.add(key(j)); this.queue.push(j); }
    while (this.queue.length > this.maxQueue) { const d = this.queue.pop()!; this.queued.delete(`${d.kind}|${d.mint}`); }
    if (this.queue.length && !this.running) void this.pump();
  }
  /** Resolves when the queue is empty (tests). */
  idle(): Promise<void> { return this.running || this.queue.length ? new Promise((r) => this.idleWaiters.push(r)) : Promise.resolve(); }
  get pending(): number { return this.queue.length; }

  private async pump() {
    this.running = true;
    try {
      let first = true;
      while (this.queue.length) {
        if (!first) await this.sleep(this.gap);
        first = false;
        const job = this.queue.shift()!; // stays in `queued` while it is in flight, so a touch meanwhile does not queue it again
        this.flying = `${job.kind}|${job.mint}`;
        const again = await this.run(job);
        this.flying = "";
        if (!again) this.queued.delete(`${job.kind}|${job.mint}`);
      }
    } finally { this.running = false; for (const r of this.idleWaiters.splice(0)) r(); }
  }
  /** Runs one request; true when it was put back (rate limited). */
  private async run(job: Job): Promise<boolean> {
    const now = this.nowMs(), prev = this.cache.get(job.mint) ?? { info: null, infoAt: 0, mkt: null, mktAt: 0 };
    const e: Entry = { ...prev };
    try {
      this.requests++;
      const json = await (this.o.fetchJson ?? gtFetchDefault)(GT_BASE + job.mint + (job.kind === "info" ? "/info" : ""));
      if (job.kind === "info") { const v = parseTokenInfo(json, job.mint); if (v) e.info = v; e.infoAt = now; }
      else { const v = parseTokenMarket(json, job.mint); if (v) e.mkt = v; e.mktAt = now; }
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status === 429) { // over the limit: back off for a minute and try this one again
        this.o.log?.("[paper] token info: GeckoTerminal rate limit hit, pausing 60 s");
        this.queue.unshift(job);
        await this.sleep(60_000);
        return true;
      }
      if (job.kind === "info") e.infoAt = now; else e.mktAt = now; // remember the miss (404, bad answer, network) so it is not asked again at once
      if (status !== 404) this.o.log?.(`[paper] token info ${job.kind} ${job.mint.slice(0, 6)}… failed: ${(err as Error).message.slice(0, 100)}`);
    }
    this.cache.set(job.mint, e);
    if (this.cache.size > this.maxEntries) { // drop the entry fetched longest ago
      let oldest: string | null = null, at = Infinity;
      for (const [k, v] of this.cache) { const t = Math.max(v.infoAt, v.mktAt); if (t < at) { at = t; oldest = k; } }
      if (oldest) this.cache.delete(oldest);
    }
    try { this.o.store?.saveTokenInfo(job.mint, e); } catch { /* the cache still works from memory */ }
    return false;
  }
}
