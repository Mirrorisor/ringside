/** GeckoTerminal fetch logic for scripts/memecoin-fetch.ts (see that file for the header: NOT TESTED against the live API). Network access is injected (`Http`) so test/memecoin-fetch.test.mjs drives it with a fake. */
import { DataError, mergeCandles, parseOhlcv, parsePool, parsePoolList, validateDataset, type Candle, type CoinData, type Dataset, type PoolInfo } from "./memecoin-data.js";

export { DataError, mergeCandles, parseOhlcv, parsePool, parsePoolList };

const BASE = "https://api.geckoterminal.com/api/v2";
export const CALL_GAP_MS = 2_100;

export interface Http { fetchFn: typeof fetch; sleep: (ms: number) => Promise<void>; log: (s: string) => void }
export const realHttp = (): Http => ({ fetchFn: fetch, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), log: (s) => console.error(s) });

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

export interface FetchOptions { dexes: string[]; pools: number; hours: number; mints: string[]; poolAddrs: string[]; nowSec: number }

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
  const perDex = Math.ceil(o.pools / o.dexes.length);
  for (const dex of o.dexes) {
    let got = 0;
    for (let page = 1; page <= 10 && got < perDex; page++) {
      const { pools, skipped } = parsePoolList(await get(`/networks/solana/dexes/${dex}/pools?page=${page}`), dex);
      for (const s of skipped) log(`  skip ${s.id}: ${s.reason}`);
      if (!pools.length && !skipped.length) break;
      for (const p of pools) if (got < perDex && add(p, dex)) got++;
    }
  }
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

export function parseArgs(argv: string[]): FetchOptions & { out: string } {
  const f = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) throw new Error(`unexpected argument ${a}`);
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`);
    f.set(a.slice(2), v); i++;
  }
  const known = new Set(["dex", "pools", "hours", "mint", "pool", "out"]);
  for (const k of f.keys()) if (!known.has(k)) throw new Error(`unknown flag --${k}`);
  const list = (k: string) => (f.get(k) ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const n = (k: string, d: number) => { const v = Number(f.get(k) ?? d); if (!Number.isFinite(v) || v <= 0) throw new Error(`--${k} must be a positive number`); return v; };
  const dexes = list("dex");
  return { dexes: dexes.length ? dexes : ["pumpswap", "pump-fun"], pools: n("pools", 30), hours: n("hours", 72), mints: list("mint"), poolAddrs: list("pool"), nowSec: Math.floor(Date.now() / 1000), out: f.get("out") ?? "memecoins.json" };
}

