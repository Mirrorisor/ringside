/**
 * Price sources for the ZK devnet keeper's mark-bot. PUBLIC DATA ONLY (Hyperliquid mids and the paper engine's public market rows).
 *
 *   ZK_MARKET_SOURCES=1:hl:SOL,2:hl:BTC,3:hl:ETH,4:paper:<mint>,...   market id : source kind : coin | mint
 *
 * Mark units for EVERY market: `mark_q64 = round(usd x 2^64)`.
 * Memecoin USD (paper rows): `markQ64 / 2^64 x 10^(decimals - 9) x solUsd`; paper `markQ64` is Q64 LAMPORTS per BASE unit (`spotQ64` is never used).
 * A paper row is usable when `quoteAgeMs < 30000`, regardless of `tradable`; otherwise the market is skipped this pass (null).
 */
import { PublicKey } from "@solana/web3.js";
import { HL_DEFAULT_URL, HL_NAME_RE, hlFetchDefault, parseMetaAndAssetCtxs } from "../paper/hyperliquid.js";
import type { HlFetch } from "../paper/hyperliquid.js";

/**
 * Where a market's price comes from. hl, paper and fixed are posted by the mark-bot (`set_mark`, Authority markets). pyth is read on chain: the
 * market pins its Pyth feed account, and the value is the feed id ("0x" and 64 hex digits) the keeper checks against the market's own.
 */
export type MarketSource = { kind: "hl"; coin: string } | { kind: "paper"; mint: string } | { kind: "fixed"; usd: number } | { kind: "pyth"; feedId: string };

/** A paper quote this old (ms) or older is not posted. */
export const PAPER_FRESH_MS = 30_000;
export const HL_MID_COINS = ["SOL", "BTC", "ETH"] as const;

const ENV = "ZK_MARKET_SOURCES";
const fail = (why: string): never => { throw new Error(`${ENV}: ${why}`); };

/** Parses `id:hl:COIN` / `id:paper:MINT` / `id:fixed:USD` entries (fixed = a held price for winding a dead market down). Throws on anything malformed (empty list, bad or duplicate id, unknown kind, bad coin or mint). */
export function parseSources(env: string | undefined): Map<number, MarketSource> {
  if (typeof env !== "string" || env.trim() === "") return fail("is empty");
  const out = new Map<number, MarketSource>();
  for (const raw of env.split(",")) {
    const entry = raw.trim();
    const parts = entry.split(":");
    if (parts.length !== 3) return fail(`bad source entry "${entry.slice(0, 80)}" (want id:kind:value)`);
    const [idS, kind, value] = parts;
    if (!/^\d{1,10}$/.test(idS) || Number(idS) > 0xffff_ffff) return fail(`bad market id "${idS.slice(0, 20)}" (a u32)`);
    const id = Number(idS);
    if (out.has(id)) return fail(`duplicate market id ${id}`);
    if (kind === "hl") {
      if (!HL_NAME_RE.test(value)) return fail(`bad Hyperliquid coin "${value.slice(0, 24)}"`);
      out.set(id, { kind: "hl", coin: value });
    } else if (kind === "paper") {
      let ok = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value);
      if (ok) { try { new PublicKey(value); } catch { ok = false; } }
      if (!ok) return fail(`bad paper mint "${value.slice(0, 48)}"`);
      out.set(id, { kind: "paper", mint: value });
    } else if (kind === "fixed") {
      const usd = /^(\d+\.?\d*|\.\d+)([eE]-?\d+)?$/.test(value) ? Number(value) : NaN;
      let ok = Number.isFinite(usd) && usd > 0;
      if (ok) { try { usdToMarkQ64(usd); } catch { ok = false; } }
      if (!ok) return fail(`bad fixed price "${value.slice(0, 24)}" (a positive USD amount, e.g. 4:fixed:0.0031)`);
      out.set(id, { kind: "fixed", usd });
    } else if (kind === "pyth") {
      if (!/^0x[0-9a-fA-F]{64}$/.test(value) || /^0x0{64}$/.test(value)) return fail(`bad Pyth feed id "${value.slice(0, 70)}" (0x and 64 hex digits)`);
      out.set(id, { kind: "pyth", feedId: value.toLowerCase() });
    } else return fail(`unknown source kind "${kind.slice(0, 20)}" (hl, paper, fixed or pyth)`);
  }
  return out;
}

/**
 * USD price -> the market's Q64 mark units. PILOT CONVENTION: `mark_q64 = round(usd x 2^64)`. The program is unit-agnostic (it compares marks
 * with entries, ranges and bands and prices PnL as a ratio) as long as entry and mark share the unit. It requires 1 <= mark < 2^96, so usd must
 * be in [2^-64, 2^32). `usd` is a double, so the result carries the double's precision, far finer than any quote.
 */
export function usdToMarkQ64(usd: number): bigint {
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0) throw new Error(`invalid price: ${String(usd)}`);
  const q = BigInt(Math.round(usd * 2 ** 64));
  if (q < 1n || q >= 1n << 96n) throw new Error(`price out of range for a Q64 mark: ${usd}`);
  return q;
}

/** The fields of a paper market row the converter needs (all present in the anonymous public view). */
export interface PaperRow { markQ64: string; decimals: number; quoteAgeMs: number; mint?: string; tradable?: boolean }

/** Memecoin USD per whole token, or null when the quote is stale (>= 30 s) or anything is unusable (never 0, NaN, negative or infinite). */
export function paperUsd(row: { markQ64: string; decimals: number; quoteAgeMs: number }, solUsd: number): number | null {
  if (!row || typeof solUsd !== "number" || !Number.isFinite(solUsd) || solUsd <= 0) return null;
  const age = row.quoteAgeMs;
  if (typeof age !== "number" || !Number.isFinite(age) || age < 0 || age >= PAPER_FRESH_MS) return null;
  const dec = row.decimals;
  if (typeof dec !== "number" || !Number.isInteger(dec) || dec < 0 || dec > 30) return null;
  if (typeof row.markQ64 !== "string" || !/^\d{1,40}$/.test(row.markQ64)) return null;
  const q = BigInt(row.markQ64);
  if (q <= 0n) return null;
  // Split the Q64 into its integer and fractional parts so a huge or tiny markQ64 loses no more than double precision.
  const lamports = Number(q >> 64n) + Number(q & ((1n << 64n) - 1n)) / 2 ** 64;
  const usd = lamports * 10 ** (dec - 9) * solUsd;
  return Number.isFinite(usd) && usd > 0 ? usd : null;
}

type FetchFn = (url: string) => Promise<Response>;

/** One request to the paper engine's public `GET /paper/markets` (anonymous view). A row without `decimals` is a launch token: 6. Throws when the service is down. */
export async function fetchPaperMarkets(baseUrl: string, fetchFn: FetchFn = (u) => fetch(u, { signal: AbortSignal.timeout(5_000) })): Promise<Map<string, PaperRow>> {
  const res = await fetchFn(`${baseUrl.replace(/\/+$/, "")}/paper/markets?limit=500`);
  if (!res.ok) throw new Error(`paper markets answered ${res.status}`);
  const body = (await res.json()) as { markets?: unknown };
  if (!body || !Array.isArray(body.markets)) throw new Error("paper markets: no markets array");
  const out = new Map<string, PaperRow>();
  for (const r of body.markets as Record<string, unknown>[]) {
    if (!r || typeof r !== "object" || typeof r.mint !== "string") continue;
    out.set(r.mint, {
      mint: r.mint, markQ64: r.markQ64 as string, decimals: (r.decimals === undefined ? 6 : r.decimals) as number,
      quoteAgeMs: r.quoteAgeMs as number, tradable: r.tradable as boolean | undefined,
    });
  }
  return out;
}

/** SOL, BTC and ETH USD from ONE Hyperliquid `metaAndAssetCtxs` request (mid, falling back to the mark). A coin Hyperliquid does not list is absent. Throws when the request fails. */
export async function hlMids(fetchJson: HlFetch = hlFetchDefault, apiUrl: string = HL_DEFAULT_URL): Promise<Map<string, number>> {
  const json = await fetchJson(apiUrl, JSON.stringify({ type: "metaAndAssetCtxs" }), 5_000);
  const by = new Map(parseMetaAndAssetCtxs(json).assets.map((a) => [a.name, a]));
  const out = new Map<string, number>();
  for (const c of HL_MID_COINS) {
    const a = by.get(c);
    if (!a) continue;
    const usd = Number(a.midPxQ64 ?? a.markPxQ64) / 2 ** 64;
    if (Number.isFinite(usd) && usd > 0) out.set(c, usd);
  }
  return out;
}
