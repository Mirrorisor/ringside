/**
 * GeckoTerminal fetch logic for the memecoin backtest (CLI: cli/memecoin-fetch-cli.ts). Network access is injected (`Http`) so test/memecoin-fetch.test.mjs drives it with a fake.
 *
 * Which pools: the SAME selection production makes (external.ts `discoverExternalPools`, via poolpick.ts): each dex's pool list sorted by 24 h volume (`sort=h24_volume_usd_desc`),
 * SOL-quoted pools above the liquidity floor, merged and ranked by volume across dexes, one per symbol (copycat tokens reuse a popular ticker), mint and pool, with
 * production's default floors (liquidity $50,000, 24 h volume $100,000). `pickPools` is the shared function. Rate limit: every request waits 2.1 s after the previous
 * one (28 a minute, under GeckoTerminal's free ~30 a minute) and a 429 backs off and retries.
 */
import { pickPools, PRODUCTION_DEXES } from "./poolpick.js";
import { DataError, mergeCandles, parseOhlcv, parsePool, parsePoolList, validateDataset, type Candle, type CoinData, type Dataset, type PoolInfo } from "./memecoin-data.js";

export { DataError, mergeCandles, parseOhlcv, parsePool, parsePoolList };

const BASE = "https://api.geckoterminal.com/api/v2";
export const CALL_GAP_MS = 2_100;

export interface Http { fetchFn: typeof fetch; sleep: (ms: number) => Promise<void>; log: (s: string) => void }
export const REQUEST_TIMEOUT_MS = 30_000;
export const realHttp = (): Http => ({ fetchFn: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }), sleep: (ms) => new Promise((r) => setTimeout(r, ms)), log: (s) => console.error(s) });

/** GET JSON with a 2.1 s gap between calls and exponential backoff on 429 (and 5xx). Throws with the status and path, never with headers. */
export function makeClient(h: Http, gapMs = CALL_GAP_MS) {
  let last = 0;
  return async function get(path: string): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      const wait = last + gapMs - Date.now();
      if (wait > 0) await h.sleep(wait);
      last = Date.now();
      const res = await h.fetchFn(`${BASE}${path}`, { headers: { accept: "application/json;version=20230302" } });
      if (res.status === 429 || res.status >= 500) {
        if (attempt >= 6) throw new Error(`GET ${path}: HTTP ${res.status} after ${attempt + 1} tries`);
        const backoff = Math.min(60_000, 5_000 * 2 ** attempt);
        h.log(`  HTTP ${res.status} on ${path}; waiting ${backoff / 1000}s (try ${attempt + 1})`);
        await h.sleep(backoff);
        continue;
      }
      if (!res.ok) throw new Error(`GET ${path}: HTTP ${res.status}`);
      try { return await res.json(); } catch { throw new DataError(`GET ${path}: response is not JSON`); }
    }
  };
}

/** Production's defaults (PAPER_EXTERNAL_MIN_LIQ_USD / PAPER_EXTERNAL_MIN_VOLUME_USD). */
export const DEFAULT_MIN_LIQ_USD = 50_000, DEFAULT_MIN_VOLUME_USD = 100_000, DEFAULT_PAGES = 3;
export interface FetchOptions {
  dexes: string[]; pools: number; hours: number; mints: string[]; poolAddrs: string[]; nowSec: number;
  /** smallest pool liquidity (reserve_in_usd) listing accepts; unset: no floor */ minLiqUsd?: number;
  /** smallest 24 h volume; unset: no floor */ minVolumeUsd?: number;
  /** most list pages read per dex (20 pools a page, volume order; default 3) */ pages?: number;
}

/** Lists candidate SOL-quoted pools according to the options. */
export async function listPools(get: (p: string) => Promise<unknown>, o: FetchOptions, log: (s: string) => void): Promise<PoolInfo[]> {
  const out: PoolInfo[] = [];
  const add = (p: PoolInfo, why: string) => {
    if (!p.quoteIsSol) { log(`  skip ${p.symbol} (${p.pool.slice(0, 6)}): quote is not SOL`); return false; }
    if (p.reserveSol === null) { log(`  skip ${p.symbol} (${p.pool.slice(0, 6)}): no reserve_in_usd / SOL price in the listing`); return false; }
    if (out.some((x) => x.pool === p.pool)) return false;
    out.push(p); log(`  + ${p.symbol} ${p.pool.slice(0, 8)}... reserve ${p.reserveSol.toFixed(1)} SOL (${why})`); return true;
  };
  if (o.poolAddrs.length) {
    for (const a of o.poolAddrs) { const j = await get(`/networks/solana/pools/${a}`); add(parsePool((j as { data: unknown }).data), "--pool"); }
    return out;
  }
  if (o.mints.length) {
    for (const m of o.mints) {
      const { pools } = parsePoolList(await get(`/networks/solana/tokens/${m}/pools?page=1`));
      const best = pools.filter((p) => p.quoteIsSol && p.baseMint === m)[0];
      if (!best) log(`  no SOL-quoted pool found for mint ${m}`); else add(best, "--mint");
    }
    return out;
  }
  // Production's discovery: every dex's list in volume order, SOL-quoted pools above the floors, ranked by volume across dexes, one per symbol / mint / pool.
  const minLiq = o.minLiqUsd ?? 0, minVol = o.minVolumeUsd ?? 0, maxPages = Math.max(1, Math.floor(o.pages ?? DEFAULT_PAGES));
  type Cand = PoolInfo & { mint: string; liquidityUsd: number; volume24hUsd: number };
  const cands: Cand[] = [], done = new Set<string>();
  let picked: Cand[] = [];
  for (let page = 1; page <= maxPages && done.size < o.dexes.length; page++) {
    for (const dex of o.dexes) {
      if (done.has(dex)) continue;
      const { pools, skipped } = parsePoolList(await get(`/networks/solana/dexes/${dex}/pools?page=${page}&sort=h24_volume_usd_desc`), dex);
      for (const s of skipped) log(`  skip ${s.id}: ${s.reason}`);
      if (!pools.length && !skipped.length) { done.add(dex); continue; }
      for (const p of pools) {
        if (!p.quoteIsSol) { log(`  skip ${p.symbol} (${p.pool.slice(0, 6)}): quote is not SOL`); continue; }
        if (p.reserveSol === null || p.reserveUsd === null) { log(`  skip ${p.symbol} (${p.pool.slice(0, 6)}): no reserve_in_usd / SOL price in the listing`); continue; }
        if (p.reserveUsd < minLiq) continue;
        cands.push({ ...p, mint: p.baseMint, liquidityUsd: p.reserveUsd, volume24hUsd: p.volume24hUsd });
      }
      if (pools.length && Math.min(...pools.map((p) => p.volume24hUsd)) < minVol) done.add(dex); // volume order: the rest of this dex is below the floor
    }
    picked = pickPools(cands, { max: o.pools, minVolumeUsd: minVol });
    if (picked.length >= o.pools) break;
  }
  for (const p of picked) add(p, `${p.dex}, 24h volume $${Math.round(p.volume24hUsd).toLocaleString("en-US")}`);
  const dropped = cands.filter((c) => !picked.includes(c) && c.volume24hUsd >= minVol).length;
  if (dropped) log(`  ${dropped} more candidate pool(s) left out (copycat symbol, duplicate or beyond --pools)`);
  return out.slice(0, Math.max(o.pools, o.poolAddrs.length));
}

/** Pages 1-minute candles back from `nowSec` until `hours` are covered or the pool's history ends. */
export async function fetchCandles(get: (p: string) => Promise<unknown>, pool: string, hours: number, nowSec: number): Promise<Candle[]> {
  const cutoff = nowSec - hours * 3600;
  const pages: Candle[][] = [];
  let before = nowSec;
  for (let i = 0; i < 40; i++) {
    const { candles } = parseOhlcv(await get(`/networks/solana/pools/${pool}/ohlcv/minute?aggregate=1&limit=1000&before_timestamp=${before}&currency=token`));
    if (!candles.length) break;
    pages.push(candles);
    const oldest = candles[0][0];
    if (oldest <= cutoff || oldest >= before) break;
    before = oldest;
  }
  return mergeCandles(pages).filter((c) => c[0] >= cutoff);
}

export async function fetchDataset(o: FetchOptions, h: Http = realHttp()): Promise<Dataset> {
  const get = makeClient(h);
  h.log("Listing pools...");
  const pools = await listPools(get, o, h.log);
  if (!pools.length) throw new Error("no usable SOL-quoted pools found (see the skip lines above)");
  const coins: CoinData[] = [];
  for (const [i, p] of pools.entries()) {
    h.log(`[${i + 1}/${pools.length}] ${p.symbol} ${p.pool}`);
    try {
      const candles = await fetchCandles(get, p.pool, o.hours, o.nowSec);
      if (candles.length < 30) { h.log(`  skipped: only ${candles.length} candles`); continue; }
      coins.push({ pool: p.pool, mint: p.baseMint, symbol: p.symbol, dex: p.dex, quote: "SOL", reserveSol: p.reserveSol!, candles });
      h.log(`  ${candles.length} candles`);
    } catch (e) { h.log(`  FAILED: ${(e as Error).message}`); }
  }
  const solUsd = pools.find((p) => p.solUsd !== null)?.solUsd ?? null;
  return validateDataset({ version: 1, source: "geckoterminal v2", fetchedAt: new Date(o.nowSec * 1000).toISOString(), solUsd, coins });
}

export const FETCH_USAGE = `Usage: node dist/paper/cli/memecoin-fetch-cli.js [flags]   (tsx scripts/memecoin-fetch.ts takes the same flags)

Fetches real memecoin 1-minute candles from GeckoTerminal's free public API (no key) into a JSON file for the backtest.
Pool selection is production's: each dex's list sorted by 24 h volume, SOL-quoted pools only, one per symbol (copycat filter), floors on liquidity and volume.

  --pools N            pools in total (default 30)
  --hours H            history per pool, paged back from now (default 72)
  --out FILE           output file (default memecoins.json); its folder is created. On the droplet: /data/backtest/memecoins.json
  --dex a,b            GeckoTerminal dex ids to list (default ${PRODUCTION_DEXES.join(",")}, as production)
  --pages N            list pages read per dex, 20 pools a page (default ${DEFAULT_PAGES})
  --min-liq-usd X      smallest pool liquidity (default ${DEFAULT_MIN_LIQ_USD}, production's PAPER_EXTERNAL_MIN_LIQ_USD)
  --min-volume-usd X   smallest 24 h volume (default ${DEFAULT_MIN_VOLUME_USD}, production's PAPER_EXTERNAL_MIN_VOLUME_USD)
  --mint a,b           fetch these base-token mints' pools instead of listing
  --pool a,b           fetch these pool addresses instead of listing
  --help               this text

Rate limit: one request every 2.1 s (28 a minute; the free tier allows about 30) and a 429 backs off and retries. 30 pools x 72 h is about 150 requests, around 6 minutes.`;

export function parseArgs(argv: string[]): FetchOptions & { out: string; help: boolean } {
  const f = new Map<string, string>();
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") { help = true; continue; }
    if (!a.startsWith("--")) throw new Error(`unexpected argument ${a}`);
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`);
    f.set(a.slice(2), v); i++;
  }
  const known = new Set(["dex", "pools", "hours", "mint", "pool", "out", "pages", "min-liq-usd", "min-volume-usd"]);
  for (const k of f.keys()) if (!known.has(k)) throw new Error(`unknown flag --${k}`);
  const list = (k: string) => (f.get(k) ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const n = (k: string, d: number) => { const v = Number(f.get(k) ?? d); if (!Number.isFinite(v) || v <= 0) throw new Error(`--${k} must be a positive number`); return v; };
  const nz = (k: string, d: number) => { const v = Number(f.get(k) ?? d); if (!Number.isFinite(v) || v < 0) throw new Error(`--${k} must be a number, 0 or more`); return v; };
  const dexes = list("dex");
  return { dexes: dexes.length ? dexes : [...PRODUCTION_DEXES], pools: n("pools", 30), hours: n("hours", 72), mints: list("mint"), poolAddrs: list("pool"), nowSec: Math.floor(Date.now() / 1000), out: f.get("out") ?? "memecoins.json", help,
    pages: Math.floor(n("pages", DEFAULT_PAGES)), minLiqUsd: nz("min-liq-usd", DEFAULT_MIN_LIQ_USD), minVolumeUsd: nz("min-volume-usd", DEFAULT_MIN_VOLUME_USD) };
}
