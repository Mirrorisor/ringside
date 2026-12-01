/**
 * Memecoin backtest data format and GeckoTerminal response parsing (pure: no network, no clock).
 *
 * UNTESTED AGAINST THE LIVE API: the build environment has no internet access. The field names below follow
 * GeckoTerminal's documented public v2 JSON:API shape (data[].id / attributes / relationships, and
 * data.attributes.ohlcv_list). They are exercised only by a hand-written fixture in test/memecoin-fetch.test.mjs.
 * Every parser throws a `DataError` that names the missing field, so a changed API shape fails loudly instead of
 * silently producing an empty dataset.
 */

export const WSOL_MINT = "So11111111111111111111111111111111111111112";

/** [unix seconds (start of the minute), open, high, low, close (all in SOL per token), volume as reported by the API] */
export type Candle = [number, number, number, number, number, number];

export interface CoinData {
  pool: string; mint: string; symbol: string; dex?: string;
  /** Always "SOL": non-SOL-quoted pools are skipped by the fetcher. */
  quote: "SOL";
  /** SOL on the SOL side of the pool, at fetch time (reserve_in_usd / 2 / SOL price). */
  reserveSol: number;
  /** Ascending by time, one entry per minute that traded (GeckoTerminal omits empty minutes). */
  candles: Candle[];
}
export interface Dataset { version: 1; source: string; fetchedAt: string; solUsd: number | null; coins: CoinData[] }

export class DataError extends Error { constructor(msg: string) { super(msg); this.name = "DataError"; } }

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number | null => { const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN; return Number.isFinite(n) ? n : null; };
function at(v: unknown, path: string, what: string): unknown {
  let cur = v;
  for (const k of path.split(".")) {
    if (!isObj(cur) || !(k in cur)) throw new DataError(`${what}: missing field "${path}" (stopped at "${k}")`);
    cur = cur[k];
  }
  return cur;
}
/** JSON:API ids look like "solana_<address>". */
export const stripNetwork = (id: unknown): string => (typeof id === "string" ? id.replace(/^solana_/, "") : "");

export interface PoolInfo {
  pool: string; baseMint: string; quoteMint: string; symbol: string; name: string; dex: string;
  quoteIsSol: boolean; reserveUsd: number | null; solUsd: number | null; reserveSol: number | null;
  /** 24 h volume in USD (attributes.volume_usd.h24); 0 when the listing has none */ volume24hUsd: number;
}

/**
 * Parses `GET /networks/solana/dexes/{dex}/pools` (or any pool-list response with the same shape). Pools that do not parse are
 * reported in `skipped` with the reason; a response with no `data` array at all throws.
 */
export function parsePoolList(json: unknown, dexFallback = ""): { pools: PoolInfo[]; skipped: { id: string; reason: string }[] } {
  const data = at(json, "data", "pool list");
  if (!Array.isArray(data)) throw new DataError('pool list: "data" is not an array');
  const pools: PoolInfo[] = [], skipped: { id: string; reason: string }[] = [];
  for (const row of data) {
    const id = isObj(row) ? String(row.id ?? "?") : "?";
    try { pools.push(parsePool(row, dexFallback)); } catch (e) { if (e instanceof DataError) skipped.push({ id, reason: e.message }); else throw e; }
  }
  return { pools, skipped };
}
export function parsePool(row: unknown, dexFallback = ""): PoolInfo {
  const what = `pool ${isObj(row) ? String(row.id ?? "?") : "?"}`;
  const attrs = at(row, "attributes", what);
  const address = String(at(attrs, "address", what));
  const baseMint = stripNetwork(at(row, "relationships.base_token.data.id", what));
  const quoteMint = stripNetwork(at(row, "relationships.quote_token.data.id", what));
  if (!baseMint || !quoteMint) throw new DataError(`${what}: empty base or quote token id`);
  const name = String((attrs as Record<string, unknown>).name ?? "");
  const symbol = name.split("/")[0].trim() || baseMint.slice(0, 6);
  const reserveUsd = num((attrs as Record<string, unknown>).reserve_in_usd);
  const solUsd = num((attrs as Record<string, unknown>).quote_token_price_usd);
  const quoteIsSol = quoteMint === WSOL_MINT;
  const dexId = isObj(row) && isObj(row.relationships) && isObj(row.relationships.dex) && isObj(row.relationships.dex.data) ? String(row.relationships.dex.data.id ?? "") : "";
  // reserve_in_usd covers both sides of the pool; on a constant-product pool the SOL side is half of it.
  const reserveSol = quoteIsSol && reserveUsd !== null && solUsd !== null && solUsd > 0 ? reserveUsd / 2 / solUsd : null;
  const vol = isObj((attrs as Record<string, unknown>).volume_usd) ? num(((attrs as Record<string, unknown>).volume_usd as Record<string, unknown>).h24) : null;
  return { pool: address, baseMint, quoteMint, symbol, name, dex: dexId || dexFallback, quoteIsSol, reserveUsd, solUsd, reserveSol, volume24hUsd: vol !== null && vol > 0 ? vol : 0 };
}

/**
 * Parses `GET /networks/solana/pools/{pool}/ohlcv/minute?...&currency=token`: `data.attributes.ohlcv_list` is a list of
 * [ts, open, high, low, close, volume], newest first. Returns ascending candles; rows that are malformed or have a non-positive
 * price are dropped and counted.
 */
export function parseOhlcv(json: unknown): { candles: Candle[]; dropped: number } {
  const list = at(json, "data.attributes.ohlcv_list", "ohlcv");
  if (!Array.isArray(list)) throw new DataError('ohlcv: "ohlcv_list" is not an array');
  const out: Candle[] = [];
  let dropped = 0;
  for (const r of list) {
    if (!Array.isArray(r) || r.length < 6) { dropped++; continue; }
    const v = r.slice(0, 6).map(num);
    if (v.some((x) => x === null) || v[0]! <= 0 || v[1]! <= 0 || v[2]! <= 0 || v[3]! <= 0 || v[4]! <= 0) { dropped++; continue; }
    out.push(v as Candle);
  }
  out.sort((a, b) => a[0] - b[0]);
  return { candles: out, dropped };
}

/** Merges pages of candles into one ascending series, dropping duplicate timestamps. */
export function mergeCandles(pages: Candle[][]): Candle[] {
  const m = new Map<number, Candle>();
  for (const p of pages) for (const c of p) m.set(c[0], c);
  return [...m.values()].sort((a, b) => a[0] - b[0]);
}

/** Validates a dataset read from disk (or built by the fetcher) and returns it typed. Throws DataError naming the problem. */
export function validateDataset(j: unknown): Dataset {
  if (!isObj(j) || !Array.isArray(j.coins)) throw new DataError('dataset: expected an object with a "coins" array');
  j.coins.forEach((c, i) => {
    const w = `dataset coin #${i}`;
    if (!isObj(c)) throw new DataError(`${w}: not an object`);
    for (const k of ["pool", "mint", "symbol"]) if (typeof c[k] !== "string") throw new DataError(`${w}: "${k}" must be a string`);
    if (!(typeof c.reserveSol === "number" && c.reserveSol > 0)) throw new DataError(`${w} (${String(c.symbol)}): "reserveSol" must be a positive number`);
    if (!Array.isArray(c.candles)) throw new DataError(`${w}: "candles" must be an array`);
    let prev = 0;
    for (const r of c.candles as unknown[]) {
      if (!Array.isArray(r) || r.length < 6 || r.slice(0, 5).some((x) => typeof x !== "number" || !Number.isFinite(x)) || (r[4] as number) <= 0) throw new DataError(`${w} (${String(c.symbol)}): bad candle ${JSON.stringify(r)}`);
      if ((r[0] as number) <= prev) throw new DataError(`${w} (${String(c.symbol)}): candles must be strictly ascending by time`);
      prev = r[0] as number;
    }
  });
  return j as unknown as Dataset;
}
