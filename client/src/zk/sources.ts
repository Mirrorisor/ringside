/**
 * Price sources for the ZK devnet keeper's mark-bot. PUBLIC DATA ONLY (Hyperliquid mids and the paper engine's public market rows).
 *
 *   ZK_MARKET_SOURCES=1:hl:SOL,2:hl:BTC,3:hl:ETH,4:paper:<mint>,...   market id : source kind : coin | mint
 *   An hl or paper entry may add a CHECK source, `id:kind:value|kind:value[~bps]` (OC-04): the mark-bot posts only while the two agree.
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
export type MarketSource =
  | { kind: "hl"; coin: string; check?: CheckSource; maxDevBps?: number }
  | { kind: "paper"; mint: string; check?: CheckSource; maxDevBps?: number }
  | { kind: "fixed"; usd: number }
  | { kind: "pyth"; feedId: string };

/**
 * A second, independent price for a posted market (OC-04). The bot posts the primary only while it is within the market's max deviation of this.
 * `pyth` is read from Hermes (needs PYTH_API_KEY), `jup` from Jupiter Price V3 (needs JUPITER_API_KEY), `hl` and `paper` as for a primary.
 */
export type CheckSource = { kind: "hl"; coin: string } | { kind: "paper"; mint: string } | { kind: "pyth"; feedId: string } | { kind: "jup"; mint: string };

/** Default largest primary/check gap (basis points): 2% for an hl primary, 5% for a (thinner) paper primary. */
export const DEFAULT_MAX_DEV_BPS = 200;
export const DEFAULT_MAX_DEV_BPS_PAPER = 500;
/** An `~bps` override is 1..1000 for an hl primary and 1..2000 for a (thinner, noisier) paper primary; the program's own per-update move cap is 2000. */
export const MAX_DEV_BPS_LIMIT = 1000;
export const MAX_DEV_BPS_LIMIT_PAPER = 2000;
export const maxDeviationBps = (s: MarketSource): number =>
  (s.kind === "hl" || s.kind === "paper") && s.maxDevBps !== undefined ? s.maxDevBps : s.kind === "paper" ? DEFAULT_MAX_DEV_BPS_PAPER : DEFAULT_MAX_DEV_BPS;

/** A paper quote this old (ms) or older is not posted. */
export const PAPER_FRESH_MS = 30_000;
export const HL_MID_COINS = ["SOL", "BTC", "ETH"] as const;

const ENV = "ZK_MARKET_SOURCES";
const fail = (why: string): never => { throw new Error(`${ENV}: ${why}`); };

type Parsed = MarketSource | CheckSource;
/** One `kind:value` (hl, paper, pyth, jup; fixed only as a primary). Used for both the primary and the check source, so they are validated alike. */
function parseOne(kind: string, value: string, allowed: readonly string[]): Parsed {
  if (!allowed.includes(kind)) return fail(`unknown source kind "${kind.slice(0, 20)}" (${allowed.join(", ")})`);
  const mintOk = (v: string): boolean => {
    let ok = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v);
    if (ok) { try { new PublicKey(v); } catch { ok = false; } }
    return ok;
  };
  if (kind === "hl") {
    if (!HL_NAME_RE.test(value)) return fail(`bad Hyperliquid coin "${value.slice(0, 24)}"`);
    return { kind: "hl", coin: value };
  }
  if (kind === "paper") {
    if (!mintOk(value)) return fail(`bad paper mint "${value.slice(0, 48)}"`);
    return { kind: "paper", mint: value };
  }
  if (kind === "jup") {
    if (!mintOk(value)) return fail(`bad Jupiter mint "${value.slice(0, 48)}"`);
    return { kind: "jup", mint: value };
  }
  if (kind === "fixed") {
    const usd = /^(\d+\.?\d*|\.\d+)([eE]-?\d+)?$/.test(value) ? Number(value) : NaN;
    let ok = Number.isFinite(usd) && usd > 0;
    if (ok) { try { usdToMarkQ64(usd); } catch { ok = false; } }
    if (!ok) return fail(`bad fixed price "${value.slice(0, 24)}" (a positive USD amount, e.g. 4:fixed:0.0031)`);
    return { kind: "fixed", usd };
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(value) || /^0x0{64}$/.test(value)) return fail(`bad Pyth feed id "${value.slice(0, 70)}" (0x and 64 hex digits)`);
  return { kind: "pyth", feedId: value.toLowerCase() };
}

/**
 * Parses `id:hl:COIN` / `id:paper:MINT` / `id:fixed:USD` / `id:pyth:FEEDID` entries (fixed = a held price for winding a dead market down). An hl or paper
 * entry may carry a check source, `id:hl:BTC|pyth:FEEDID` or `id:paper:MINT|jup:MINT`, and a deviation override in bps, `...|pyth:FEEDID~300` (OC-04). A check is never the primary itself, and never `paper` (its USD price is derived from the Hyperliquid SOL mid).
 * Throws on anything malformed (empty list, bad or duplicate id, unknown kind, bad coin or mint, a check on a fixed or pyth entry, `~` without a check).
 */
export function parseSources(env: string | undefined): Map<number, MarketSource> {
  if (typeof env !== "string" || env.trim() === "") return fail("is empty");
  const out = new Map<number, MarketSource>();
  for (const raw of env.split(",")) {
    const entry = raw.trim();
    const bad = (): never => fail(`bad source entry "${entry.slice(0, 80)}" (want id:kind:value[|kind:value[~bps]])`);
    const tilde = entry.split("~");
    if (tilde.length > 2) return bad();
    const [body, bpsS] = tilde;
    const sides = body.split("|");
    if (sides.length > 2) return bad();
    const parts = sides[0].split(":");
    if (parts.length !== 3) return bad();
    const [idS, kind, value] = parts;
    if (!/^\d{1,10}$/.test(idS) || Number(idS) > 0xffff_ffff) return fail(`bad market id "${idS.slice(0, 20)}" (a u32)`);
    const id = Number(idS);
    if (out.has(id)) return fail(`duplicate market id ${id}`);
    const primary = parseOne(kind, value, ["hl", "paper", "fixed", "pyth"]) as MarketSource;
    if (sides.length === 2) {
      if (primary.kind !== "hl" && primary.kind !== "paper") return fail(`market ${id}: a ${primary.kind} entry takes no check source (only hl and paper are posted against one)`);
      const cp = sides[1].split(":");
      if (cp.length !== 2) return bad();
      // `paper` is never a check: a paper USD price is the paper quote times the Hyperliquid SOL mid, so it is not independent of an hl or paper primary.
      const check = parseOne(cp[0], cp[1], ["hl", "pyth", "jup"]) as CheckSource;
      if (check.kind === "hl" && !(HL_MID_COINS as readonly string[]).includes(check.coin)) return fail(`market ${id}: bad check coin "${check.coin.slice(0, 24)}" (the keeper reads ${HL_MID_COINS.join(", ")})`);
      const same = primary.kind === "hl" && check.kind === "hl" && check.coin === primary.coin;
      if (same) return fail(`market ${id}: the check source is the primary itself`);
      primary.check = check;
      if (bpsS !== undefined) {
        const limit = primary.kind === "paper" ? MAX_DEV_BPS_LIMIT_PAPER : MAX_DEV_BPS_LIMIT;
        const bps = /^\d{1,5}$/.test(bpsS) ? Number(bpsS) : NaN;
        if (!(bps >= 1 && bps <= limit)) return fail(`bad deviation "~${bpsS.slice(0, 12)}" (whole basis points, 1 to ${limit})`);
        primary.maxDevBps = bps;
      }
    } else if (bpsS !== undefined) return fail(`market ${id}: "~bps" needs a check source (id:kind:value|kind:value~bps)`);
    out.set(id, primary);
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
