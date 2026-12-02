/**
 * EXTERNAL markets for PAPER perps: real, existing Solana memecoins priced from a real SOL-quoted pool on PumpSwap (pump.fun's AMM),
 * Raydium CP-Swap or AMM v4, Meteora DAMM v2 or Meteora DLMM (decoders for the last three: venues.ts), so paper traders have markets from day
 * one and not only Ringside launches.
 * Read-only: nothing here ever sends a transaction, and nothing is ever signed.
 *
 *   Pool selection   PAPER_EXTERNAL_POOLS (addresses) and, optionally, PAPER_EXTERNAL_DISCOVERY=1 (GeckoTerminal's free API names
 *                    WHICH pools; see `discoverExternalPools`). The API never supplies a price, a reserve or a decimals value.
 *   Price source     the pool account (which vaults and mints) and its two vault token accounts, read over the same RPC as everything
 *                    else with getMultipleAccounts: spot = SOL reserve / token reserve (Q64, lamports per base unit like the curve
 *                    and Raydium code in prices.ts), solReserve = the pool's SOL vault balance.
 *                    Meteora DAMM v2 and DLMM do not price from their vault balances: the pool's own sqrt price / active bin gives the spot
 *                    (`DecodedPool.spotQ64`), the SOL-side vault balance (less protocol fees) the liquidity. Raydium AMM v4 vaults are net of need_take_pnl.
 *   On demand        `addOnDemand` / `inspect` / `sampleNow`: coins a user searched for (resolve.ts) are tracked beside the discovered ones, pinned while
 *                    anyone has exposure and evicted after 24 h without trades.
 *   TWAP             these pools have no oracle, so the service keeps its own time-weighted average from its samples (`TwapRing`,
 *                    POOL_TWAP_SECONDS = 300 s like prices.ts). Until 300 s of samples exist the market is `warming`; a failed
 *                    read, or no sample for more than 2 crank intervals, throws the history away and it warms up again.
 *   Trust            an account is only believed when its owner is the venue's program (PumpSwap / Raydium CPMM), its discriminator
 *                    matches (PumpSwap and DAMM v2 share one: only the owner tells them apart), every decoded pubkey is a well-formed non-zero key, the quote mint is wrapped SOL, the vaults are token
 *                    accounts of the right mint, and the base mint's decimals could be read. Anything else is marked unavailable.
 *
 * Layouts (verify against the sources again before trusting a new program version):
 *   PumpSwap `Pool`: the Anchor IDL of @pump-fun/pump-swap-sdk 2.2.0 (src/idl/pump_amm.json, program pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA),
 *     account "Pool", discriminator [241,154,109,4,17,177,109,188], borsh fields in order:
 *       pool_bump u8 @8 | index u16 @9 | creator @11 | base_mint @43 | quote_mint @75 | lp_mint @107 |
 *       pool_base_token_account @139 | pool_quote_token_account @171 | lp_supply u64 @203 | coin_creator @211 |
 *       is_mayhem_mode bool @243 | is_cashback_coin bool @244 | virtual_quote_reserves i128 @245 | creator_fee_bps u64 @261 | ...
 *     (every pubkey is 32 bytes, no padding; the first 8 bytes are the Anchor discriminator). Older pools are shorter than 261
 *     bytes; PumpSwap prices on vault + `virtual_quote_reserves` and counts vault - protocol_fees - creator_fees as liquidity (pump-swap-sdk semantics).
 *   Raydium CP-Swap `PoolState` (raydium-cp-swap, the layout graduation.ts and perps/pool.ts already rely on): disc 8 | amm_config @8 |
 *     pool_creator @40 | token_0_vault @72 | token_1_vault @104 | lp_mint @136 | token_0_mint @168 | token_1_mint @200 |
 *     token_0_program @232 | token_1_program @264 | observation_key @296 | auth_bump @328 | status @329 | lp_mint_decimals @330 |
 *     mint_0_decimals @331 | mint_1_decimals @332 | lp_supply u64 @333 | protocol_fees_token_0/1 @341/@349 | fund_fees_token_0/1 @357/@365 |
 *     open_time @373 | recent_epoch @381 | creator_fee_on @389 | enable_creator_fee @390 | padding @391 | creator_fees_token_0/1 @397/@405 (413 bytes).
 *     Vault balances are taken net of the accrued fees, as `poolView` does. Status bit 2 set = swaps disabled.
 */
import { pickPools, PRODUCTION_DEXES, LISTING_RULES, listingProblem, readTx24, type ListingRules, type Tx24 } from "./poolpick.js";
import { SAFETY_RULES, SYSTEM_PROGRAM, decodeMintSafety, holderProblem, mintProblem, scanHolders, type MintSafety, type SafetyRules } from "./tokensafety.js";
export { pickPools, LISTING_RULES, listingProblem, SAFETY_RULES, decodeMintSafety, mintProblem, holderProblem, scanHolders };
export type { ListingRules, SafetyRules, MintSafety, Tx24 };
import { createHash } from "node:crypto";
import { poolFeeTotal, netOfFees } from "../perps/pool.js";
import { decodeRaydiumAmmV4Pool, decodeDammV2Pool, decodeDlmmPool, RAYDIUM_AMM_V4_PROGRAM, METEORA_DAMM_V2_PROGRAM, METEORA_DLMM_PROGRAM } from "./venues.js";
export { RAYDIUM_AMM_V4_PROGRAM, METEORA_DAMM_V2_PROGRAM, METEORA_DLMM_PROGRAM };
import { TwapRing, TWAP_WINDOW_MS as WINDOW_MS } from "./twap.js";
export { TwapRing };
import { VENUE_LABEL, PoolReject, WSOL, decodePubkey, isPoolAddress, keyAt, hasDisc, dv, type DecodedPool, type Venue } from "./poolbase.js";
export { PoolReject, decodePubkey, isPoolAddress, type DecodedPool };
import { RateLimiter, b58, type PaperRpc, type PriceSource, type SolUsd, type TokenQuote } from "./prices.js";
import type { PriceView } from "./engine.js";
import type { DelistNotice } from "./prices.js";
import type { Cluster } from "../cluster.js";

export type { Venue };
export { VENUE_LABEL };

export const PUMPSWAP_PROGRAM = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
/** Raydium CP-Swap (CPMM) on mainnet. External markets never run on devnet, so graduation.ts's per-network constant is not used. */
export const RAYDIUM_CPMM_MAINNET = "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C";
export { WSOL };
const TOKEN_PROGRAMS = new Set(["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"]);
const disc = (name: string) => new Uint8Array(createHash("sha256").update(`account:${name}`).digest().subarray(0, 8));
/** Anchor discriminators: PumpSwap's comes from the IDL (and equals sha256("account:Pool")[..8]); CP-Swap's is sha256("account:PoolState")[..8]. */
export const PUMPSWAP_POOL_DISC = new Uint8Array([241, 154, 109, 4, 17, 177, 109, 188]);
export const CPSWAP_POOL_DISC = disc("PoolState");

/** Hard bounds. */
export const MAX_POOLS = 200;
/**
 * DELISTING (docs/delisting.md). A listed pool that stops being a market worth trading against is delisted: the market leaves the list, orders on it are refused and
 * every open position on it is VOIDED (service.ts: zero PnL, margin and fees returned, no price used). Three reasons, each needing a SUSTAINED condition so one bad RPC read never delists:
 *   drained    real SOL liquidity under the floor (`minLiqLamports`; configured pools: a tenth of it) on every read for `lowLiqMs`, over at least `minReads` reads in a row
 *   broken     the pool cannot be priced (closed, emptied, swaps disabled, no longer the verified pool ...) on every read for `brokenMs`; RPC errors never count
 *   inactive   the pool's vault balances did not change at all (no swap) for `inactiveMs`
 * A good read (liquidity back over the floor, the pool readable) restarts the clock, so a pool hovering around the floor does not flap. A delisted pool is not listed again
 * for `blockMs`; after that it must pass the normal listing checks (floor, discovery filters) like any new pool.
 */
export interface DelistRules { lowLiqMs: number; brokenMs: number; inactiveMs: number; minReads: number; blockMs: number }
export const DELIST_RULES: DelistRules = { lowLiqMs: 10 * 60_000, brokenMs: 15 * 60_000, inactiveMs: 12 * 3_600_000, minReads: 3, blockMs: 24 * 3_600_000 };
/**
 * ADMISSION (docs/delisting.md): a pool is LISTED, and tradable, only after its real SOL has been at or over the floor on every read for `sustainMs` (3 reads at least): one good read
 * proves nothing. And a pool whose real SOL fell by `liqDropPct` percent or more from its peak within `liqDropWindowMs` (peak seen by this process) is treated as drained, however
 * much is left: that is a rug in progress. A pool somebody holds, and configured pools, are listed at once (they are not new to the platform), but still trade only once warm.
 */
export interface AdmitRules { sustainMs: number; liqDropPct: number; liqDropWindowMs: number }
export const ADMIT_RULES: AdmitRules = { sustainMs: 5 * 60_000, liqDropPct: 80, liqDropWindowMs: 6 * 3_600_000 };
/** A configured (operator-pinned) pool is exempt from the listing floor but not from draining: it is delisted under this fraction of the floor. */
export const CONFIGURED_DRAIN_FRACTION = 10n;
/** Pool-intrinsic reasons a read fails (the pool itself is wrong, not our connection): only these count towards `broken`. */
const BROKEN_CODES = new Set(["empty_pool", "vault_missing", "pool_missing", "pool_changed", "swap_disabled", "bad_vault", "vault_mismatch"]);
const RESOLVE_RETRY_MS = 5 * 60_000, MIN_SAMPLE_GAP_MS = 1_000, CHUNK_POOLS = 30, STALE_QUOTE_MS = 30_000;

// ---- decoders ----------------------------------------------------------------------------------------------------
export function decodePumpSwapPool(d: Uint8Array): DecodedPool {
  if (d.length < 203 || !hasDisc(d, PUMPSWAP_POOL_DISC)) throw new PoolReject("bad_pool_data", "not a PumpSwap pool account");
  const baseMint = keyAt(d, 43, "base_mint"), quoteMint = keyAt(d, 75, "quote_mint");
  const baseVault = keyAt(d, 139, "pool_base_token_account"), quoteVault = keyAt(d, 171, "pool_quote_token_account");
  // Layout (pump-swap-sdk 2.2.0 IDL): ... coin_creator @211 | is_mayhem_mode @243 | is_cashback_coin @244 | virtual_quote_reserves i128 @245 |
  // creator_fee_bps u64 @261 | can_edit_creator_fee @269 | is_holder_reward @270 | protocol_fees u64 @271 | creator_fees u64 @279. Older, shorter
  // accounts have zeros for the fields they lack.
  let virt = 0n, quoteFees = 0n;
  const v = dv(d);
  if (d.length >= 261) virt = v.getBigUint64(245, true) | (v.getBigInt64(245 + 8, true) << 64n); // i128 little endian
  if (d.length >= 287) quoteFees = v.getBigUint64(271, true) + v.getBigUint64(279, true);
  return { venue: "pumpswap", baseMint, quoteMint, baseVault, quoteVault, baseDecimals: null, quoteDecimals: null, baseFees: 0n, quoteFees, quotePriceAdjust: virt };
}
/** Decodes a CP-Swap pool and orients it so the wrapped-SOL side is the quote. */
export function decodeCpSwapPool(d: Uint8Array): DecodedPool {
  if (d.length < 413 || !hasDisc(d, CPSWAP_POOL_DISC)) throw new PoolReject("bad_pool_data", "not a Raydium CP-Swap pool account");
  const v0 = keyAt(d, 72, "token_0_vault"), v1 = keyAt(d, 104, "token_1_vault"), m0 = keyAt(d, 168, "token_0_mint"), m1 = keyAt(d, 200, "token_1_mint");
  if ((d[329] & 4) !== 0) throw new PoolReject("swap_disabled", "pool status disables swaps");
  const dec0 = d[331], dec1 = d[332];
  const f0 = poolFeeTotal(d, false), f1 = poolFeeTotal(d, true);
  if (m1 === WSOL && m0 !== WSOL) return { venue: "raydium-cpswap", baseMint: m0, quoteMint: m1, baseVault: v0, quoteVault: v1, baseDecimals: dec0, quoteDecimals: dec1, baseFees: f0, quoteFees: f1, quotePriceAdjust: 0n };
  if (m0 === WSOL && m1 !== WSOL) return { venue: "raydium-cpswap", baseMint: m1, quoteMint: m0, baseVault: v1, quoteVault: v0, baseDecimals: dec1, quoteDecimals: dec0, baseFees: f1, quoteFees: f0, quotePriceAdjust: 0n };
  throw new PoolReject("quote_not_sol", "neither side of the pool is wrapped SOL");
}
/** SPL token account (also Token-2022's base layout): mint @0, amount @64, state @108. */
export function decodeTokenAccount(d: Uint8Array): { mint: string; amount: bigint } {
  if (d.length < 165 || d[108] !== 1) throw new PoolReject("bad_vault", "not an initialised token account");
  return { mint: keyAt(d, 0, "vault mint"), amount: dv(d).getBigUint64(64, true) };
}
/** SPL mint: decimals @44, is_initialized @45. */
export function decodeMintDecimals(d: Uint8Array): number {
  if (d.length < 82 || d[45] !== 1) throw new PoolReject("no_decimals", "mint account is not initialised");
  const n = d[44];
  if (n > 18) throw new PoolReject("no_decimals", "implausible decimals");
  return n;
}

/**
 * Spot price and SOL reserve from the two vault balances: `sol << 64 / tokens`, Q64 lamports per base unit (decimals cancel: the engine
 * only needs a ratio, decimals matter for display, see `ExternalInfo.decimals`). Null when either side is empty.
 */
export function spotFromReserves(solReserve: bigint, tokenReserve: bigint): bigint | null {
  if (solReserve <= 0n || tokenReserve <= 0n) return null;
  const q = (solReserve << 64n) / tokenReserve;
  return q > 0n && q < 1n << 120n ? q : null;
}

// ---- config + discovery ------------------------------------------------------------------------------------------
export interface ExternalConfig { pools: string[]; discovery: boolean; minLiqUsd: number; max: number }
/** PAPER_EXTERNAL_POOLS (comma list), PAPER_EXTERNAL_DISCOVERY=1, PAPER_EXTERNAL_MIN_LIQ_USD (default 50000), PAPER_EXTERNAL_MAX (default 60, at most 200). */
export function externalConfigFromEnv(env: Record<string, string | undefined>, log: (m: string) => void = () => {}): ExternalConfig {
  const pools: string[] = [];
  for (const raw of (env.PAPER_EXTERNAL_POOLS ?? "").split(/[,\s]+/)) {
    const a = raw.trim();
    if (!a) continue;
    if (!isPoolAddress(a)) { log(`[paper] PAPER_EXTERNAL_POOLS: ignoring "${a.slice(0, 12)}…": not a valid address`); continue; }
    if (!pools.includes(a) && pools.length < MAX_POOLS) pools.push(a);
  }
  const num = (name: string, def: number, re: RegExp) => { const v = env[name]; if (v === undefined || v === "") return def; if (!re.test(v)) throw new Error(`${name} must be a non-negative number`); return Number(v); };
  const max = num("PAPER_EXTERNAL_MAX", 60, /^\d{1,6}$/);
  return { pools, discovery: env.PAPER_EXTERNAL_DISCOVERY === "1", minLiqUsd: num("PAPER_EXTERNAL_MIN_LIQ_USD", 50_000, /^\d{1,12}(\.\d{1,6})?$/), max: Math.min(Math.max(max, 1), MAX_POOLS) };
}
/** External markets are allowed only on an RPC proven to be mainnet by its genesis hash (fails closed on unknown). */
export function externalGate(cfg: ExternalConfig, detected: Cluster): { enabled: boolean; reason?: string } {
  if (!cfg.pools.length && !cfg.discovery) return { enabled: false };
  if (detected !== "mainnet") return { enabled: false, reason: `paper: external markets need an RPC proven to be mainnet by its genesis hash (this one is ${detected}); they stay disabled` };
  return { enabled: true };
}

export interface DiscoveredPool { pool: string; venue: Venue; mint: string; symbol: string; name: string; liquidityUsd: number; volume24hUsd: number; /** GeckoTerminal pool_created_at (ms), when given */ createdMs?: number; /** GeckoTerminal 24 h price change in percent, when given */ priceChange24hPct?: number; /** GeckoTerminal 24 h trade, buyer and seller counts, when given */ tx24?: Tx24; /** listed by GeckoTerminal's trending_pools */ trending?: boolean }
/**
 * GeckoTerminal dex ids, in order of preference; for a venue with several candidates the first that answers (not 404) is remembered.
 * GeckoTerminal has no separate id for CP-Swap or AMM v4 (its Solana list has "raydium", "raydium-clmm", "raydium-launchlab"): "raydium" mixes
 * AMM v4 and CP-Swap pools (the venue below is only a label; the on-chain owner check decides, and keeps those two, dropping the rest).
 * "meteora" is DLMM and "meteora-damm-v2" DAMM v2 as far as is known; the second candidates are guesses that only get asked when the first 404s.
 */
export const GECKO_DEXES: { dex: string[]; venue: Venue }[] = [
  { dex: [PRODUCTION_DEXES[0]], venue: "pumpswap" }, { dex: [PRODUCTION_DEXES[1]], venue: "raydium-cpswap" },
  { dex: ["meteora", "meteora-dlmm"], venue: "meteora-dlmm" }, { dex: ["meteora-damm-v2", "meteora-damm2"], venue: "meteora-damm2" },
];
const geckoDexFound = new Map<Venue, string>();
/** Dex ids that answered 404, logged once per process. */
const gecko404 = new Set<string>();
/** Forgets what discovery learned about dex ids (tests). */
export function resetGeckoDexMemory() { geckoDexFound.clear(); gecko404.clear(); }
/** The venue GeckoTerminal's dex id stands for (any candidate id), or null for a dex we do not read. */
export const venueOfDex = (dex: unknown): Venue | null => (typeof dex === "string" ? GECKO_DEXES.find((d) => d.dex.includes(dex))?.venue ?? null : null);
const clean = (s: unknown, max: number): string => (typeof s === "string" ? s.replace(/[^\p{L}\p{N} ._$-]/gu, "").trim().slice(0, max) : "");
const relId = (e: unknown, r: string): string | null => { const v = (e as { relationships?: Record<string, { data?: { id?: unknown } }> }).relationships?.[r]?.data?.id; return typeof v === "string" && v.startsWith("solana_") ? v.slice(7) : null; };
/** One GeckoTerminal pool entry as a discovered pool, or null (not SOL-quoted, malformed, under the known-liquidity floor). Untrusted input. */
function geckoEntry(e: unknown, venue: Venue, minLiqUsd: number): DiscoveredPool | null {
  const a = (e as { attributes?: Record<string, unknown> }).attributes ?? {};
  if (relId(e, "quote_token") !== WSOL) return null;
  const mint = relId(e, "base_token"), pool = a.address;
  if (!isPoolAddress(pool) || !isPoolAddress(mint) || mint === WSOL) return null;
  // GeckoTerminal reports reserve_in_usd = 0 for most busy PumpSwap pools (live data, 2 Dec 2026), so 0 / missing means UNKNOWN here: such a
  // pool is kept, and its real liquidity is checked on chain once it is read (ExternalOptions.minLiqLamports). A known figure under the floor is skipped.
  const liqRaw = Number(a.reserve_in_usd), liq = Number.isFinite(liqRaw) && liqRaw > 0 ? liqRaw : 0;
  if (liq > 0 && liq < minLiqUsd) return null;
  const base = typeof a.name === "string" ? a.name.split(" / ")[0] : ""; // "BONK / SOL" -> the base token's label
  const symbol = clean(base, 12) || (mint as string).slice(0, 4);
  const vol = Number((a.volume_usd as { h24?: unknown } | undefined)?.h24);
  const created = typeof a.pool_created_at === "string" ? Date.parse(a.pool_created_at) : NaN;
  const chg = Number((a.price_change_percentage as { h24?: unknown } | undefined)?.h24);
  return { pool: pool as string, venue, mint: mint as string, symbol, name: clean(base, 32) || symbol, liquidityUsd: liq, volume24hUsd: Number.isFinite(vol) && vol > 0 ? vol : 0, ...(Number.isFinite(created) && created > 0 ? { createdMs: created } : {}), ...(Number.isFinite(chg) ? { priceChange24hPct: chg } : {}), ...(readTx24(a) ? { tx24: readTx24(a)! } : {}) };
}
/**
 * Parses one GeckoTerminal v2 `/networks/solana/dexes/{dex}/pools` page. Keeps SOL-quoted pools of this dex with at least `minLiqUsd` of
 * liquidity (reserve_in_usd). Only names the pool and gives a label: the price always comes from the chain. Untrusted input: every
 * address is validated, text is stripped to plain characters, and at most 100 entries are read.
 */
export function parseGeckoPools(json: unknown, venue: Venue, minLiqUsd: number): DiscoveredPool[] {
  const data = (json as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return [];
  const dexIds = GECKO_DEXES.find((d) => d.venue === venue)!.dex;
  const out: DiscoveredPool[] = [];
  for (const e of data.slice(0, 100)) {
    try {
      const dex = (e as { relationships?: Record<string, { data?: { id?: unknown } }> }).relationships?.dex?.data?.id;
      if (typeof dex === "string" && !dexIds.includes(dex)) continue;
      const p = geckoEntry(e, venue, minLiqUsd);
      if (p) out.push(p);
    } catch { /* one malformed entry is skipped */ }
  }
  return out;
}
/** `/networks/solana/trending_pools` (same entry shape): the pools of the dexes we read, flagged `trending`. Each pool's venue label comes from its dex id. */
export function parseGeckoTrending(json: unknown, minLiqUsd: number): DiscoveredPool[] {
  const data = (json as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return [];
  const out: DiscoveredPool[] = [];
  for (const e of data.slice(0, 100)) {
    try {
      const dex = (e as { relationships?: Record<string, { data?: { id?: unknown } }> }).relationships?.dex?.data?.id;
      const venue = venueOfDex(dex);
      if (!venue) continue;
      const p = geckoEntry(e, venue, minLiqUsd);
      if (p) out.push({ ...p, trending: true });
    } catch { /* skipped */ }
  }
  return out;
}
export type FetchJson = (url: string) => Promise<unknown>;
/** Plain fetch with a timeout and a size cap; GeckoTerminal only. */
export const fetchJsonDefault: FetchJson = async (url) => {
  if (!url.startsWith("https://api.geckoterminal.com/api/v2/")) throw new Error("unexpected discovery URL");
  const res = await fetch(url, { headers: { accept: "application/json;version=20230302" }, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`GeckoTerminal answered ${res.status}`);
  const text = await res.text();
  if (text.length > 2_000_000) throw new Error("GeckoTerminal answer too large");
  return JSON.parse(text);
};
/** GeckoTerminal pages read per dex and of trending_pools (20 pools each) and the most requests one discovery makes (free tier: about 30 a minute, shared with token info). */
const DEX_PAGES = 2, TRENDING_PAGES = 2, MAX_GECKO_CALLS = 12;
/** Merges a pool listed twice (dex list + trending): the volume is the larger, trending sticks. */
function mergeDiscovered(all: DiscoveredPool[]): DiscoveredPool[] {
  const by = new Map<string, DiscoveredPool>();
  for (const p of all) {
    const o = by.get(p.pool);
    if (!o) { by.set(p.pool, { ...p }); continue; }
    o.trending = o.trending || p.trending || undefined; o.volume24hUsd = Math.max(o.volume24hUsd, p.volume24hUsd); o.liquidityUsd = Math.max(o.liquidityUsd, p.liquidityUsd);
  }
  return [...by.values()];
}
/**
 * The top SOL-quoted pools of every venue, merged with GeckoTerminal's trending pools, ranked by 24 h volume (trending first among pools of about
 * equal volume, see `pickPools`), one per mint and per symbol, at most 3 x `max`. Requests: DEX_PAGES per dex (4 dexes) + TRENDING_PAGES, never more
 * than MAX_GECKO_CALLS in total (an unknown dex id that 404s costs one call each), `gapMs` (2.1 s) apart. A failing dex is skipped (logged), never fatal.
 */
export async function discoverExternalPools(o: { minLiqUsd: number; max: number; minVolumeUsd?: number; rules?: ListingRules; nowMs?: () => number; fetchJson?: FetchJson; sleep?: (ms: number) => Promise<void>; gapMs?: number; log?: (m: string) => void }): Promise<DiscoveredPool[]> {
  const fetchJson = o.fetchJson ?? fetchJsonDefault, sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))), gap = o.gapMs ?? 2_100;
  const all: DiscoveredPool[] = [];
  let calls = 0;
  const get = async (url: string): Promise<unknown> => {
    if (calls >= MAX_GECKO_CALLS) throw new Error("GeckoTerminal request budget for one discovery is used up");
    if (calls++ > 0) await sleep(gap);
    return fetchJson(url);
  };
  for (const { dex, venue } of GECKO_DEXES) {
    const known = geckoDexFound.get(venue);
    for (const id of known ? [known] : dex) {
      try {
        for (let page = 1; page <= DEX_PAGES; page++) {
          const got = parseGeckoPools(await get(`https://api.geckoterminal.com/api/v2/networks/solana/dexes/${id}/pools?page=${page}&sort=h24_volume_usd_desc`), venue, o.minLiqUsd);
          all.push(...got);
          if (!got.length) break;
        }
        geckoDexFound.set(venue, id);
        break;
      } catch (e) {
        const msg = (e as Error).message;
        if (/\b404\b/.test(msg) && !known) {
          if (!gecko404.has(id)) { gecko404.add(id); o.log?.(`[paper] external discovery: GeckoTerminal has no dex id "${id}" (404)`); }
          if (id !== dex[dex.length - 1]) continue; // unknown id: try the next candidate
          break;
        }
        o.log?.(`[paper] external discovery (${id}) failed: ${msg}`);
        break;
      }
    }
  }
  try {
    for (let page = 1; page <= TRENDING_PAGES; page++) {
      const got = parseGeckoTrending(await get(`https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?page=${page}`), o.minLiqUsd);
      all.push(...got);
      if (!got.length) break;
    }
  } catch (e) { o.log?.(`[paper] external discovery (trending) failed: ${(e as Error).message}`); }
  return pickPools(mergeDiscovered(all), { max: Math.min(o.max * 3, MAX_POOLS), minVolumeUsd: o.minVolumeUsd, trendingFirst: true, rules: o.rules, nowMs: (o.nowMs ?? Date.now)() }); // 3x the slots: the source tracks at most `max` and refills from the rest as pools drop
}

// ---- the price source --------------------------------------------------------------------------------------------
type Acct = { data: Uint8Array; owner: string };
interface Meta { venue: Venue; baseMint: string; quoteMint: string; baseVault: string; quoteVault: string; decimals: number; /** the base mint's authorities and Token-2022 extensions as last read (tokensafety.ts) */ safety: MintSafety }
interface PoolState {
  pool: string; label?: { symbol: string; name: string }; createdMs?: number;
  meta?: Meta; rejected?: { code: string; atMs: number };
  ring: TwapRing;
  last?: { twap: bigint; spot: bigint; sol: bigint; tokens: bigint; tMs: number };
  /** The current run of unhealthy reads (see DelistRules): when it began and how many reads it has. A healthy read clears it. */
  bad?: { kind: "drained" | "broken"; t0: number; n: number };
  /** The current run of healthy reads (liquidity over the limit, pool readable): when it began and how many reads. Reset by an unhealthy read; admission needs `AdmitRules.sustainMs` of it. */
  healthy?: { t0: number; n: number };
  /** Real SOL per minute (the largest read of each minute), newest last, for `AdmitRules.liqDropWindowMs`. */
  liqHist?: [number, bigint][];
  /** The vault balances last seen and since when they have been the same (no swap). */
  activity?: { b: bigint; q: bigint; changedMs: number };
  /** Consecutive periodic mint re-reads that found the token unsafe (two delist the pool). */
  unsafe?: { n: number; detail: string };
  /** The holder scan ran (or was skipped or failed open): a discovered pool is not listed before it did. */
  holdersDone?: boolean;
  lastAttemptMs: number;
  status: { state: "pending" | "ok" | "warming" | "unavailable"; reason?: string };
}
export interface ExternalOptions {
  rpc: PaperRpc; limiter: RateLimiter; nowMs?: () => number;
  /** The crank interval in ms (default 5000): no sample for more than 2 of these resets the history. */
  crankMs?: number;
  /** Most pools tracked (discovery fills only up to this; configured pools always count). */
  max?: number;
  log?: (m: string) => void;
  /** Re-run discovery this often (default 6 h). */
  discover?: () => Promise<DiscoveredPool[]>; discoveryMs?: number;
  /** Smallest real SOL liquidity (lamports, read on chain) a pool may have to be listed AND to stay listed (a listed pool under it for `DelistRules.lowLiqMs` is delisted); configured pools are held to a tenth of it. 0 = no floor. */
  minLiqLamports?: bigint;
  /** A quote older than this is no longer served (default 30 s, like PriceCache.maxStaleMs). */
  staleMs?: number;
  /** Most on-demand pools (coins added by a user's search, see `addOnDemand`) at once (default 100); they do not use the `max` discovery slots. */
  onDemandMax?: number;
  /** An on-demand pool nobody is exposed to and nobody traded in for this long is evicted (default 24 h). */
  onDemandIdleMs?: number;
  /** The mints somebody is exposed to (open position, resting order or trigger): their pools are pinned and never dropped or evicted. */
  exposure?: () => Iterable<string>;
  /** Called (at most once a minute) with the on-demand pools when they changed, so they can be saved and restored after a restart. */
  onDemandChange?: (list: OnDemandRecord[]) => void;
  /** Delisting timings (see DelistRules); omitted fields use DELIST_RULES. */
  delist?: Partial<DelistRules>;
  /** Admission timings (see AdmitRules); omitted fields use ADMIT_RULES. */
  admit?: Partial<AdmitRules>;
  /** Token-safety thresholds (tokensafety.ts `SAFETY_RULES`, set from PAPER_EXTERNAL_* in setup.ts). */
  safety?: Partial<SafetyRules>;
}
export interface OnDemandRecord { pool: string; symbol?: string; name?: string; createdMs?: number; usedMs: number }
/** What `inspect` verified about a pool on chain. */
export interface PoolInspection { pool: string; venue: Venue; baseMint: string; decimals: number; solLamports: bigint; tokenUnits: bigint; spotQ64: bigint }
/** A discovered pool under the on-chain liquidity floor is not re-added for this long. */
const LOW_LIQ_RETRY_MS = 6 * 3_600_000;
const SWEEP_MS = 60_000;
const PERMANENT_REJECTS = new Set(["wrong_owner", "quote_not_sol", "bad_pool_data", "pool_missing", "duplicate_mint", "no_decimals", "swap_disabled", "unsafe_token"]);
export class ExternalPriceSource {
  private pools = new Map<string, PoolState>();
  /** Discovered pools dropped for good (not a venue we read, not SOL-quoted, ...): never re-added by later discoveries. */
  private dropped = new Set<string>();
  /** Discovered pools dropped for low on-chain liquidity, with when they may be re-added. */
  private lowLiq = new Map<string, number>();
  /** The last discovery's candidates, best first: a slot freed by a drop is refilled from here at once instead of at the next discovery. */
  private candidates: { pool: string; symbol?: string; name?: string; createdMs?: number }[] = [];
  private refill() { if (this.candidates.length) this.addPools(this.candidates); }
  private configured = new Set<string>();
  /** Delisted pools and when they may be listed again; and the notices not yet taken. */
  private blocked = new Map<string, number>();
  private delistedQ: DelistNotice[] = [];
  private get rules(): DelistRules { return { ...DELIST_RULES, ...this.o.delist }; }
  private get admit(): AdmitRules { return { ...ADMIT_RULES, ...this.o.admit }; }
  private get safety(): SafetyRules { return { ...SAFETY_RULES, ...this.o.safety }; }
  private lastRecheck = 0;
  private byMint = new Map<string, string>();
  private nowMs: () => number;
  private chain: Promise<unknown> = Promise.resolve();
  private lastDiscovery = -Infinity; private discovering = false;
  /** Pools a user's search added (pool -> state), the mints they dropped since the last `takeEvicted`, and housekeeping. */
  private onDemand = new Map<string, { usedMs: number }>();
  private evicted: string[] = [];
  private lastSweep = -Infinity; private onDemandDirty = false;
  constructor(private o: ExternalOptions) { this.nowMs = o.nowMs ?? Date.now; this.lastRecheck = this.nowMs(); }
  private get crankMs() { return this.o.crankMs ?? 5_000; }
  private log(m: string) { this.o.log?.(m); }

  /** Adds pools (validated, deduplicated, bounded). `force` skips the `max` cap (configured pools). Returns how many were added. */
  addPools(list: { pool: string; symbol?: string; name?: string; createdMs?: number }[], force = false, pinned = false): number {
    let n = 0;
    for (const p of list) {
      if (!isPoolAddress(p.pool) || this.pools.has(p.pool) || this.pools.size >= MAX_POOLS) continue;
      if (this.isBlocked(p.pool)) continue; // delisted: not even a configured or pinned pool comes back before its block ends
      if (!force && this.dropped.has(p.pool)) continue;
      if (!force && (this.lowLiq.get(p.pool) ?? 0) > this.nowMs()) continue;
      if (force && !pinned) this.configured.add(p.pool);
      if (!force && this.pools.size - this.onDemand.size >= (this.o.max ?? 50)) break;
      this.pools.set(p.pool, { pool: p.pool, label: p.symbol ? { symbol: clean(p.symbol, 12), name: clean(p.name ?? p.symbol, 32) } : undefined, ring: new TwapRing(), lastAttemptMs: -Infinity, status: { state: "pending" }, ...(p.createdMs ? { createdMs: p.createdMs } : {}) });
      n++;
    }
    return n;
  }
  /** Re-adds the pools somebody still holds a position, order or trigger in after a restart: outside the discovery cap, but NOT exempt from the liquidity floor (unlike configured pools). */
  addPinned(list: { pool: string; symbol?: string; name?: string; createdMs?: number }[]): number { return this.addPools(list, true, true); }
  has(mint: string): boolean { return this.byMint.has(mint); }
  /** True while a delisted pool is blocked from being listed again. */
  isBlocked(pool: string): boolean { const u = this.blocked.get(pool); if (u === undefined) return false; if (u > this.nowMs()) return true; this.blocked.delete(pool); return false; }
  /** Blocks pools delisted before a restart (saved by the service). */
  restoreBlocked(list: { pool: string; untilMs: number }[]) { for (const b of list.slice(0, 1_000)) if (isPoolAddress(b.pool) && Number.isFinite(b.untilMs)) this.blocked.set(b.pool, b.untilMs); }
  /** Markets delisted since the last call. */
  takeDelisted(): DelistNotice[] { const d = this.delistedQ; this.delistedQ = []; return d; }
  /**
   * Delists a listed pool: removes it (market, mint index, on-demand record), blocks it for `blockMs` and queues the notice the cache and the service act on.
   * The notice carries the last healthy price (if there ever was one in this process).
   */
  private delist(s: PoolState, reason: DelistNotice["reason"], detail: string, t: number) {
    const m = s.meta;
    this.drop(s.pool);
    this.blocked.set(s.pool, t + this.rules.blockMs);
    this.lowLiq.delete(s.pool);
    if (m) {
      const sym = s.label?.symbol || m.baseMint.slice(0, 4);
      this.delistedQ.push({ mint: m.baseMint, pool: s.pool, symbol: sym, name: s.label?.name || sym, decimals: m.decimals, reason, detail, atMs: t });
    }
    this.log(`[paper] external pool ${s.pool.slice(0, 8)}…: DELISTED (${reason}: ${detail})`);
    this.lastDiscovery = Math.min(this.lastDiscovery, t - (this.o.discoveryMs ?? 6 * 3_600_000) + 120_000);
    this.refill();
  }
  poolCount(): number { return this.pools.size; }
  /** Removes a pool and everything that points at it (market, mint index, on-demand record). */
  private drop(pool: string) {
    const s = this.pools.get(pool);
    this.pools.delete(pool);
    if (s?.meta && this.byMint.get(s.meta.baseMint) === pool) this.byMint.delete(s.meta.baseMint);
    if (this.onDemand.delete(pool)) this.onDemandDirty = true;
  }
  private exposedMints(): Set<string> { try { return new Set(this.o.exposure?.() ?? []); } catch { return new Set(); } }

  /** Runs `fn` after every earlier sampling run, so a crank and an API read never interleave their RPC reads. */
  private serial<T>(fn: () => Promise<T>): Promise<T> { const p = this.chain.then(fn, fn); this.chain = p.catch(() => undefined); return p; }

  private fail(s: PoolState, code: string, detail?: string) {
    s.ring.clear();
    if (s.status.state !== "unavailable" || s.status.reason !== code) this.log(`[paper] external pool ${s.pool.slice(0, 8)}…: unavailable (${code}${detail ? `: ${detail}` : ""})`);
    s.status = { state: "unavailable", reason: code };
  }

  /** Static facts of each pool (venue, vaults, mints, decimals), read once. Per-pool failures mark that pool only. */
  private async resolve(states: PoolState[]) {
    for (let i = 0; i < states.length; i += CHUNK_POOLS) {
      const chunk = states.slice(i, i + CHUNK_POOLS), now = this.nowMs();
      let infos: ({ data: Uint8Array; owner: string } | null)[];
      try { infos = await this.read(chunk.map((s) => s.pool)); } catch (e) { for (const s of chunk) this.reject(s, "rpc_error", now, (e as Error).message); continue; }
      const next: { s: PoolState; dp: DecodedPool }[] = [];
      chunk.forEach((s, k) => {
        try { next.push({ s, dp: this.decodeOwned(infos[k]) }); } catch (e) { this.reject(s, e instanceof PoolReject ? e.code : "bad_pool_data", now, (e as Error).message); }
      });
      if (!next.length) continue;
      let accts: ({ data: Uint8Array; owner: string } | null)[];
      try { accts = await this.read(next.flatMap(({ dp }) => [dp.baseVault, dp.quoteVault, dp.baseMint])); } catch (e) { for (const { s } of next) this.reject(s, "rpc_error", now, (e as Error).message); continue; }
      next.forEach(({ s, dp }, k) => {
        try {
          const { decimals, safety } = this.checkStatic(dp, accts[k * 3], accts[k * 3 + 1], accts[k * 3 + 2]);
          s.meta = { venue: dp.venue, baseMint: dp.baseMint, quoteMint: dp.quoteMint, baseVault: dp.baseVault, quoteVault: dp.quoteVault, decimals, safety };
          s.rejected = undefined;
          const owner = this.byMint.get(dp.baseMint);
          if (owner && owner !== s.pool) { s.meta = undefined; throw new PoolReject("duplicate_mint", `mint already served by pool ${owner.slice(0, 8)}…`); }
          this.byMint.set(dp.baseMint, s.pool);
          s.status = { state: "warming" };
        } catch (e) { this.reject(s, e instanceof PoolReject ? e.code : "bad_pool_data", now, (e as Error).message); }
      });
    }
  }
  /** The vaults and the base mint of a decoded pool, checked; returns the token's decimals and what its mint account says (refused when the token is unsafe). */
  private checkStatic(dp: DecodedPool, bv: Acct | null, qv: Acct | null, mint: Acct | null): { decimals: number; safety: MintSafety } {
    if (!bv || !qv || !mint) throw new PoolReject("vault_missing", "a vault or the base mint account does not exist");
    if (!TOKEN_PROGRAMS.has(mint.owner)) throw new PoolReject("no_decimals", "base mint is not owned by a token program");
    const decimals = decodeMintDecimals(mint.data);
    if (dp.baseDecimals !== null && dp.baseDecimals !== decimals) throw new PoolReject("no_decimals", "pool and mint disagree about decimals");
    this.checkVault(bv, dp.baseMint); this.checkVault(qv, dp.quoteMint);
    if (dp.baseMint === dp.quoteMint || dp.baseVault === dp.quoteVault) throw new PoolReject("bad_pool_data", "pool sides coincide");
    let safety: MintSafety;
    try { safety = decodeMintSafety(mint.data, mint.owner); } catch (e) { throw new PoolReject("unsafe_token", `the token's mint account cannot be decoded (${(e as Error).message})`); } // fail-closed
    const bad = mintProblem(safety, this.safety);
    if (bad) throw new PoolReject("unsafe_token", bad);
    return { decimals, safety };
  }
  /** What a decoded pool and its two vault balances say: real SOL liquidity, token reserve and the Q64 spot (lamports per raw token). */
  private readings(dp: DecodedPool, bBal: bigint, qBal: bigint): { sol: bigint; tokens: bigint; spot: bigint } {
    const tokens = netOfFees(bBal, dp.baseFees), sol = netOfFees(qBal, dp.quoteFees); // sol: real liquidity (caps)
    if (dp.spotQ64 !== undefined) { // Meteora DAMM v2 / DLMM: the pool's own price, not its vault ratio
      if (dp.spotQ64 <= 0n || sol <= 0n) throw new PoolReject("empty_pool", "the pool's price or SOL reserve is not positive");
      return { sol, tokens, spot: dp.spotQ64 };
    }
    const priceSol = dp.quotePriceAdjust === 0n ? sol : qBal + dp.quotePriceAdjust; // PumpSwap prices on vault + virtual_quote_reserves
    if (priceSol <= 0n) throw new PoolReject("empty_pool", "the pool's pricing reserve is not positive");
    const priceTokens = dp.basePriceAdjust ? bBal + dp.basePriceAdjust : tokens; // a reversed PumpSwap pool: virtual reserves on the token side
    if (priceTokens <= 0n) throw new PoolReject("empty_pool", "the pool's pricing reserve is not positive");
    const spot = spotFromReserves(priceSol, priceTokens);
    if (spot === null) throw new PoolReject("empty_pool", "a reserve is empty");
    return { sol, tokens, spot };
  }
  private reject(s: PoolState, code: string, now: number, detail?: string) {
    s.rejected = { code, atMs: now };
    // A discovered pool that can never work here (e.g. GeckoTerminal's "raydium" list mixes AMM v4 pools in with CP-Swap ones) is dropped, so it
    // does not hold one of the `max` slots. Configured pools stay and keep retrying; a pool that was never resolved has no market or positions.
    if (!s.meta && !this.configured.has(s.pool) && PERMANENT_REJECTS.has(code)) {
      this.drop(s.pool); this.dropped.add(s.pool);
      this.log(`[paper] external pool ${s.pool.slice(0, 8)}…: dropped (${code}${detail ? `: ${detail}` : ""})`);
      this.refill();
      return;
    }
    this.fail(s, code, detail);
  }
  private checkVault(a: { data: Uint8Array; owner: string }, mint: string) {
    if (!TOKEN_PROGRAMS.has(a.owner)) throw new PoolReject("bad_vault", "vault is not owned by a token program");
    if (decodeTokenAccount(a.data).mint !== mint) throw new PoolReject("vault_mismatch", "vault holds another mint");
  }
  /** Pool account bytes to a decoded pool, only when owned by the venue's program. */
  private decodeOwned(a: { data: Uint8Array; owner: string } | null): DecodedPool {
    if (!a) throw new PoolReject("pool_missing", "pool account does not exist");
    let dp: DecodedPool;
    if (a.owner === PUMPSWAP_PROGRAM) dp = decodePumpSwapPool(a.data);
    else if (a.owner === RAYDIUM_CPMM_MAINNET) dp = decodeCpSwapPool(a.data);
    else if (a.owner === RAYDIUM_AMM_V4_PROGRAM) dp = decodeRaydiumAmmV4Pool(a.data);
    else if (a.owner === METEORA_DAMM_V2_PROGRAM) dp = decodeDammV2Pool(a.data);
    else if (a.owner === METEORA_DLMM_PROGRAM) dp = decodeDlmmPool(a.data);
    else throw new PoolReject("wrong_owner", "account is not owned by a supported venue (PumpSwap, Raydium CP-Swap / AMM v4, Meteora DAMM v2 / DLMM)");
    // Some PumpSwap pools hold WSOL as the BASE and the token as the quote (GeckoTerminal still lists them as "X / SOL"; the busiest new coins on
    // 2 Dec 2026 were all like this). Normalise them so "base" is always the token and "quote" always WSOL; their virtual reserves and fees are on the
    // token side then (pump-swap-sdk: virtual_quote_reserves and protocol/creator fees are in quote units).
    if (dp.venue === "pumpswap" && dp.baseMint === WSOL && dp.quoteMint !== WSOL) {
      dp = { venue: dp.venue, baseMint: dp.quoteMint, quoteMint: WSOL, baseVault: dp.quoteVault, quoteVault: dp.baseVault, baseDecimals: dp.quoteDecimals, quoteDecimals: dp.baseDecimals,
        baseFees: dp.quoteFees, quoteFees: dp.baseFees, quotePriceAdjust: 0n, basePriceAdjust: dp.quotePriceAdjust };
    }
    if (dp.quoteMint !== WSOL) throw new PoolReject("quote_not_sol", "pool is not quoted in wrapped SOL");
    if (dp.baseMint === WSOL) throw new PoolReject("quote_not_sol", "base token is wrapped SOL");
    return dp;
  }
  private async read(keys: string[]): Promise<({ data: Uint8Array; owner: string } | null)[]> {
    const f = this.o.rpc.getMultipleInfo;
    if (!f) throw new Error("this RPC adapter cannot read account owners");
    const out: ({ data: Uint8Array; owner: string } | null)[] = [];
    for (let i = 0; i < keys.length; i += 99) out.push(...(await this.o.limiter.run(() => f.call(this.o.rpc, keys.slice(i, i + 99)))));
    if (out.length !== keys.length) throw new Error("RPC returned the wrong number of accounts");
    return out;
  }

  /** One sampling pass over `states` (those not sampled within the last second). Never throws for a bad pool. */
  private async sampleBatch(states: PoolState[]) {
    const now = this.nowMs();
    const due = states.filter((s) => now - s.lastAttemptMs >= MIN_SAMPLE_GAP_MS);
    for (const s of due) s.lastAttemptMs = now;
    const unresolved = due.filter((s) => !s.meta && (!s.rejected || now - s.rejected.atMs >= RESOLVE_RETRY_MS));
    if (unresolved.length) await this.resolve(unresolved);
    const ready = due.filter((s) => s.meta);
    for (let i = 0; i < ready.length; i += CHUNK_POOLS) {
      const chunk = ready.slice(i, i + CHUNK_POOLS), t = this.nowMs();
      const exposedNow = this.o.exposure ? this.exposedMints() : new Set<string>();
      let infos: ({ data: Uint8Array; owner: string } | null)[];
      try { infos = await this.read(chunk.flatMap((s) => [s.pool, s.meta!.baseVault, s.meta!.quoteVault])); } catch (e) { for (const s of chunk) this.fail(s, "rpc_error", (e as Error).message); continue; }
      chunk.forEach((s, k) => {
        try { this.sampleOne(s, infos[k * 3], infos[k * 3 + 1], infos[k * 3 + 2], t); } catch (e) { this.onSampleError(s, e, t, exposedNow); }
      });
      await this.scanNewlyListable(chunk);
    }
  }
  /**
   * Holder concentration of a token (tokensafety.ts `scanHolders`): its largest token accounts, their owners, and which owners are real wallets (system-owned accounts:
   * pool vaults, bonding curves and other programs' accounts are not holders). Throws PoolReject("concentrated_holders"); FAILS OPEN (returns) when the RPC adapter has
   * no `getTokenLargestAccounts`, the call errors, or the token has no holders to judge: an RPC hiccup must not turn good coins away, and the hard checks (authorities) are fail-closed.
   */
  private async holderCheck(mint: string, baseVault: string, supply: bigint): Promise<void> {
    const f = this.o.rpc.getTokenLargestAccounts, sr = this.safety;
    if (!f || (sr.maxTopHolderPct <= 0 && sr.maxTop10Pct <= 0)) return;
    let scan: ReturnType<typeof scanHolders>;
    try {
      const top = await this.o.limiter.run(() => f.call(this.o.rpc, mint));
      if (!top.length) return;
      const accts = await this.read(top.map((t) => t.address));
      const owners = accts.map((a) => (a && a.data.length >= 64 ? b58(a.data.slice(32, 64)) : ""));
      const uniq = [...new Set(owners.filter(Boolean))];
      const infos = uniq.length ? await this.read(uniq) : [];
      const wallets = new Set(uniq.filter((_, i) => infos[i]?.owner === SYSTEM_PROGRAM));
      scan = scanHolders(top.map((t, i) => ({ address: t.address, amount: t.amount, owner: owners[i] })), supply, (o) => wallets.has(o), new Set([baseVault]));
    } catch { return; }
    const bad = scan ? holderProblem(scan, sr) : null;
    if (bad) throw new PoolReject("concentrated_holders", bad);
  }
  /** Runs the holder scan once for each pool that has just earned its listing (liquidity sustained). A concentrated, unheld, unconfigured pool is dropped for good. */
  private async scanNewlyListable(ready: PoolState[]) {
    const t = this.nowMs();
    for (const s of ready) {
      if (s.holdersDone || !s.meta || !this.sustained(s, t)) continue;
      s.holdersDone = true;
      try { await this.holderCheck(s.meta.baseMint, s.meta.baseVault, s.meta.safety.supply); } catch (e) {
        if (!(e instanceof PoolReject)) continue;
        if (this.configured.has(s.pool) || this.onDemand.has(s.pool) || this.exposedMints().has(s.meta.baseMint)) { this.log(`[paper] external pool ${s.pool.slice(0, 8)}…: ${e.message} (kept: configured, searched or held)`); continue; }
        this.drop(s.pool); this.dropped.add(s.pool);
        this.log(`[paper] external pool ${s.pool.slice(0, 8)}…: not listed (${e.code}: ${e.message})`);
        this.refill();
      }
    }
  }
  /**
   * Reads the base mint of every pool again (once per `SafetyRules.recheckMs`): a token that turned dangerous (a freeze or mint authority appears, a hook, a delegate, a fee ...)
   * is delisted, its positions voided, after TWO such reads in a row (so one odd read never delists). RPC errors change nothing (fail-open).
   */
  private async recheckMints() {
    const sr = this.safety, now = this.nowMs();
    if (sr.recheckMs <= 0 || now - this.lastRecheck < sr.recheckMs) return;
    this.lastRecheck = now;
    const states = [...this.pools.values()].filter((s) => s.meta);
    for (let i = 0; i < states.length; i += CHUNK_POOLS) {
      const chunk = states.slice(i, i + CHUNK_POOLS);
      let infos: (Acct | null)[];
      try { infos = await this.read(chunk.map((s) => s.meta!.baseMint)); } catch { continue; }
      chunk.forEach((s, k) => {
        const a = infos[k];
        let bad: string | null;
        if (!a) bad = "the token's mint account no longer exists";
        else { try { s.meta!.safety = decodeMintSafety(a.data, a.owner); bad = mintProblem(s.meta!.safety, sr); } catch (e) { bad = `the token's mint account cannot be decoded (${(e as Error).message})`; } }
        if (!bad) { s.unsafe = undefined; return; }
        s.unsafe = { n: (s.unsafe?.n ?? 0) + 1, detail: bad };
        this.log(`[paper] external pool ${s.pool.slice(0, 8)}…: token looks unsafe (${bad}), read ${s.unsafe.n}`);
        if (s.unsafe.n >= 2) this.delist(s, "unsafe", bad, now);
      });
    }
  }
  /** What a failed read means (see DelistRules): a pool that was never listed and nobody holds is dropped at once; a listed or held one goes through the sustained-condition clock. */
  private onSampleError(s: PoolState, e: unknown, t: number, exposedNow: Set<string>) {
    const code = e instanceof PoolReject ? e.code : "bad_pool_data", msg = (e as Error).message;
    const kind: "drained" | "broken" | null = code === "low_liquidity" || code === "liquidity_collapse" ? "drained" : BROKEN_CODES.has(code) ? "broken" : null;
    if (kind === "drained" && !s.last && !this.configured.has(s.pool) && !exposedNow.has(s.meta?.baseMint ?? "")) {
      // Never listed (no price was ever served) and nobody is exposed: too thin to list. Free the slot, retry after LOW_LIQ_RETRY_MS, and run discovery again soon to fill it.
      this.drop(s.pool); this.lowLiq.set(s.pool, t + LOW_LIQ_RETRY_MS);
      this.lastDiscovery = Math.min(this.lastDiscovery, t - (this.o.discoveryMs ?? 6 * 3_600_000) + 120_000);
      this.log(`[paper] external pool ${s.pool.slice(0, 8)}…: not listed (${msg})`);
      this.refill();
      return;
    }
    this.fail(s, code, msg);
    if (kind) s.healthy = undefined; // an unhealthy read restarts the admission clock
    if (!kind) return; // an RPC error or unreadable data says nothing about the pool: the clock neither runs nor resets
    if (!s.bad || s.bad.kind !== kind) s.bad = { kind, t0: t, n: 0 };
    s.bad.n++;
    const r = this.rules, need = kind === "drained" ? r.lowLiqMs : r.brokenMs;
    if (t - s.bad.t0 >= need && s.bad.n >= r.minReads) this.delist(s, kind, msg, t);
  }
  private sampleOne(s: PoolState, pool: { data: Uint8Array; owner: string } | null, bv: { data: Uint8Array; owner: string } | null, qv: { data: Uint8Array; owner: string } | null, t: number) {
    const m = s.meta!;
    const dp = this.decodeOwned(pool);
    if (dp.venue !== m.venue || dp.baseMint !== m.baseMint || dp.baseVault !== m.baseVault || dp.quoteVault !== m.quoteVault) throw new PoolReject("pool_changed", "pool no longer matches what was verified");
    if (!bv || !qv) throw new PoolReject("vault_missing", "a vault account does not exist");
    this.checkVault(bv, m.baseMint); this.checkVault(qv, m.quoteMint);
    const qBal = decodeTokenAccount(qv.data).amount, bBal = decodeTokenAccount(bv.data).amount;
    const floor = this.o.minLiqLamports ?? 0n;
    const limit = this.configured.has(s.pool) ? floor / CONFIGURED_DRAIN_FRACTION : floor; // configured pools: exempt from the listing floor, not from draining
    const netSol = netOfFees(qBal, dp.quoteFees);
    if (limit > 0n && netSol < limit) throw new PoolReject("low_liquidity", `${Number(netSol / 1_000_000n) / 1000} SOL of real liquidity, under the ${Number(limit / 1_000_000n) / 1000} SOL floor`);
    const { sol, tokens, spot } = this.readings(dp, bBal, qBal);
    // A rug in progress: real SOL down by liqDropPct or more from its peak within the window (even when what is left is over the floor).
    const ar = this.admit, hist = (s.liqHist ??= []), minute = Math.floor(t / 60_000);
    while (hist.length && hist[0][0] < minute - Math.ceil(ar.liqDropWindowMs / 60_000)) hist.shift();
    let peak = sol;
    for (const [, v] of hist) if (v > peak) peak = v;
    if (ar.liqDropPct > 0 && peak > 0n && sol * 100n < peak * BigInt(100 - ar.liqDropPct)) {
      throw new PoolReject("liquidity_collapse", `real SOL fell from ${Number(peak / 1_000_000n) / 1000} to ${Number(sol / 1_000_000n) / 1000} SOL (more than ${ar.liqDropPct}% down) within ${Math.round(ar.liqDropWindowMs / 3_600_000)} h`);
    }
    if (hist.length && hist[hist.length - 1][0] === minute) { if (sol > hist[hist.length - 1][1]) hist[hist.length - 1][1] = sol; } else hist.push([minute, sol]);
    const last = s.ring.lastMs;
    if (last !== null && t - last > 2 * this.crankMs) s.ring.clear(); // a gap in the history: warm up again
    s.ring.add(t, spot);
    const tw = s.ring.twap() ?? [spot, 0];
    s.last = { twap: tw[0], spot, sol, tokens, tMs: t };
    s.status = { state: tw[1] >= WINDOW_MS ? "ok" : "warming" };
    // A healthy read: the unhealthy clock restarts.
    s.bad = undefined;
    s.healthy = s.healthy ? { t0: s.healthy.t0, n: s.healthy.n + 1 } : { t0: t, n: 1 };
    // No swap at all for `inactiveMs` (the vault balances are exactly the same): a dead pool, whatever it still holds.
    if (!s.activity || s.activity.b !== bBal || s.activity.q !== qBal) s.activity = { b: bBal, q: qBal, changedMs: t };
    else if (t - s.activity.changedMs >= this.rules.inactiveMs) this.delist(s, "inactive", `no swap for ${Math.round((t - s.activity.changedMs) / 3_600_000)} h`, t);
  }

  /** Real SOL at or over the limit on every read for `sustainMs`, over at least 3 reads (see AdmitRules). */
  private sustained(s: PoolState, now: number): boolean { return !!s.healthy && s.healthy.n >= 3 && now - s.healthy.t0 >= this.admit.sustainMs; }
  private quoteOf(s: PoolState, now: number, exposed: Set<string> = this.exposedMints()): TokenQuote | null {
    const m = s.meta, l = s.last;
    if (!m || !l || now - l.tMs > (this.o.staleMs ?? STALE_QUOTE_MS)) return null;
    // A DISCOVERED pool is not listed until its liquidity has held for `sustainMs` AND its holders were checked; searched, configured and held pools are listed at once (but trade only when warm, below).
    if (!(this.sustained(s, now) && s.holdersDone) && !this.configured.has(s.pool) && !this.onDemand.has(s.pool) && !exposed.has(m.baseMint)) return null;
    const tw = s.ring.twap();
    const age = now - l.tMs;
    // Warming until a full window of samples exists; also while the newest sample is over 2 crank intervals old or the last read failed.
    const warming = !tw || tw[1] < WINDOW_MS || age > 2 * this.crankMs || s.status.state === "unavailable" || !this.sustained(s, now);
    const view: PriceView = { twap: tw ? tw[0] : l.twap, spot: l.spot, solReserve: l.sol, warming };
    const sym = s.label?.symbol || m.baseMint.slice(0, 4), name = s.label?.name || sym;
    return {
      mint: m.baseMint, curve: s.pool, creator: "", name, symbol: sym, createdSlot: 0n, createdTs: 0n, complete: false, migrated: false,
      virtualSol: l.sol, virtualTokens: l.tokens, view, curveTwapQ64: view.twap, external: { venue: m.venue, pool: s.pool, decimals: m.decimals, ...(s.createdMs ? { createdMs: s.createdMs } : {}), ...(warming ? { warmEtaSec: this.etaSec(s) } : {}), ...(this.onDemand.has(s.pool) ? { onDemand: true } : {}) },
    };
  }

  /** Seconds until a pool's TWAP window is full (0 when it is). */
  private etaSec(s: PoolState): number {
    const tw = s.ring.twap(), now = this.nowMs();
    const sus = s.healthy ? Math.max(0, this.admit.sustainMs - (now - s.healthy.t0)) : this.admit.sustainMs;
    return Math.max(0, Math.ceil(Math.max(WINDOW_MS - (tw ? tw[1] : 0), sus) / 1000));
  }

  // ---- on-demand pools: coins a user searched for ----------------------------------------------------------------
  /**
   * Reads a pool once, with every check the tracked pools get, WITHOUT tracking it: the venue, the token, its decimals, the real SOL liquidity
   * (vault balance net of fees) and the spot. Throws PoolReject for anything that cannot be trusted. Used by the resolve endpoint.
   */
  inspect(pool: string): Promise<PoolInspection> {
    return this.serial(async () => {
      if (!isPoolAddress(pool)) throw new PoolReject("bad_pool_data", "not a pool address");
      const [pa] = await this.read([pool]);
      const dp = this.decodeOwned(pa);
      const [bv, qv, mint] = await this.read([dp.baseVault, dp.quoteVault, dp.baseMint]);
      const { decimals, safety } = this.checkStatic(dp, bv, qv, mint);
      const r = this.readings(dp, decodeTokenAccount(bv!.data).amount, decodeTokenAccount(qv!.data).amount);
      await this.holderCheck(dp.baseMint, dp.baseVault, safety.supply); // throws PoolReject("concentrated_holders"); fails open when the chain cannot say
      return { pool, venue: dp.venue, baseMint: dp.baseMint, decimals, solLamports: r.sol, tokenUnits: r.tokens, spotQ64: r.spot };
    });
  }
  /** On-demand pools right now. */
  onDemandCount(): number { return this.onDemand.size; }
  isOnDemand(mint: string): boolean { const p = this.byMint.get(mint); return !!p && this.onDemand.has(p); }
  /**
   * Starts tracking a pool a user asked for. "added": new; "exists": already tracked (an on-demand one is marked used now); "full": the cap of
   * on-demand pools is reached (nothing is evicted to make room). The pool is sampled by the next crank, or at once with `sampleNow`.
   */
  addOnDemand(p: { pool: string; symbol?: string; name?: string; createdMs?: number }, usedMs = this.nowMs()): "added" | "exists" | "full" | "delisted" {
    if (!isPoolAddress(p.pool)) return "full";
    if (this.isBlocked(p.pool)) return "delisted";
    const have = this.pools.get(p.pool);
    if (have) { const r = this.onDemand.get(p.pool); if (r) { r.usedMs = usedMs; this.onDemandDirty = true; } return "exists"; }
    if (this.onDemand.size >= (this.o.onDemandMax ?? 100) || this.pools.size >= MAX_POOLS + (this.o.onDemandMax ?? 100)) return "full";
    this.dropped.delete(p.pool); this.lowLiq.delete(p.pool);
    this.pools.set(p.pool, { pool: p.pool, label: p.symbol ? { symbol: clean(p.symbol, 12), name: clean(p.name ?? p.symbol, 32) } : undefined, ring: new TwapRing(), lastAttemptMs: -Infinity, status: { state: "pending" }, ...(p.createdMs ? { createdMs: p.createdMs } : {}) });
    this.onDemand.set(p.pool, { usedMs }); this.onDemandDirty = true;
    return "added";
  }
  /** Re-adds the on-demand pools saved before a restart (bounded, validated). */
  restoreOnDemand(list: OnDemandRecord[]): number {
    let n = 0;
    for (const r of list.slice(0, this.o.onDemandMax ?? 100)) if (r && typeof r.usedMs === "number" && this.addOnDemand(r, r.usedMs) === "added") n++;
    return n;
  }
  /** A trade or a search just used this market: it is not idle. */
  touch(mint: string) { const p = this.byMint.get(mint); const r = p ? this.onDemand.get(p) : undefined; if (r) { r.usedMs = this.nowMs(); this.onDemandDirty = true; } }
  /** Samples one pool now (resolving it first), like a crank would, and says where it stands. */
  async sampleNow(pool: string): Promise<{ state: PoolState["status"]["state"]; reason: string | null; etaSec: number } | null> {
    const s = this.pools.get(pool);
    if (!s) return null;
    s.lastAttemptMs = -Infinity;
    await this.serial(() => this.sampleBatch([s]));
    const live = this.pools.get(pool);
    return live ? { state: live.status.state, reason: live.status.reason ?? null, etaSec: this.etaSec(live) } : null;
  }
  /** Where a tracked market stands (null when no pool serves this mint). */
  stateOf(mint: string): { pool: string; state: PoolState["status"]["state"]; reason: string | null; etaSec: number; onDemand: boolean } | null {
    const p = this.byMint.get(mint), s = p ? this.pools.get(p) : undefined;
    return s ? { pool: s.pool, state: s.status.state, reason: s.status.reason ?? null, etaSec: this.etaSec(s), onDemand: this.onDemand.has(s.pool) } : null;
  }
  /** The mints of on-demand pools evicted since the last call (the price cache forgets them). */
  takeEvicted(): string[] { const e = this.evicted; this.evicted = []; return e; }
  /** Evicts idle on-demand pools and reports changes; once a minute. Pools with exposure are marked used, so they are never evicted. */
  private sweep() {
    const now = this.nowMs();
    if (now - this.lastSweep < SWEEP_MS) return;
    this.lastSweep = now;
    if (this.onDemand.size) {
      const exposed = this.exposedMints();
      for (const [pool, rec] of [...this.onDemand]) {
        const mint = this.pools.get(pool)?.meta?.baseMint;
        if (mint && exposed.has(mint)) { rec.usedMs = now; continue; }
        if (now - rec.usedMs > (this.o.onDemandIdleMs ?? 24 * 3_600_000)) {
          this.drop(pool);
          if (mint) this.evicted.push(mint);
          this.log(`[paper] external pool ${pool.slice(0, 8)}…: on-demand pool evicted after ${Math.round((now - rec.usedMs) / 3_600_000)} h without trades`);
        }
      }
    }
    if (this.onDemandDirty && this.o.onDemandChange) {
      this.onDemandDirty = false;
      try { this.o.onDemandChange([...this.onDemand].map(([pool, r]) => { const s = this.pools.get(pool); return { pool, usedMs: r.usedMs, ...(s?.label ? { symbol: s.label.symbol, name: s.label.name } : {}), ...(s?.createdMs ? { createdMs: s.createdMs } : {}) }; })); } catch (e) { this.log(`[paper] external: saving on-demand pools failed: ${(e as Error).message}`); }
    }
  }

  /** The pools that have a price now (as listed quotes). */
  discoverQuotes(): TokenQuote[] {
    const now = this.nowMs(), ex = this.exposedMints();
    return [...this.pools.values()].map((s) => this.quoteOf(s, now, ex)).filter((q): q is TokenQuote => q !== null);
  }
  /** Fresh quotes for the external pools among `mints`, sampled now (the caller supplies the slot). */
  async readAt(mints: string[]): Promise<TokenQuote[]> {
    const states = [...new Set(mints)].map((m) => this.byMint.get(m)).filter((p): p is string => !!p).map((p) => this.pools.get(p)!);
    if (states.length) await this.serial(() => this.sampleBatch(states));
    const now = this.nowMs();
    const ex = this.exposedMints();
    return states.map((s) => this.quoteOf(s, now, ex)).filter((q): q is TokenQuote => q !== null);
  }
  /** One crank's sampling of every pool, and discovery when due. Never throws. */
  async tick(): Promise<void> {
    this.maybeDiscover();
    this.sweep();
    await this.serial(() => this.recheckMints()).catch((e) => this.log(`[paper] external mint re-check failed: ${(e as Error).message}`));
    const states = [...this.pools.values()];
    if (states.length) await this.serial(() => this.sampleBatch(states)).catch((e) => this.log(`[paper] external sampling failed: ${(e as Error).message}`));
  }
  private maybeDiscover() {
    const now = this.nowMs();
    if (!this.o.discover || this.discovering || now - this.lastDiscovery < (this.o.discoveryMs ?? 6 * 3_600_000)) return;
    this.discovering = true; this.lastDiscovery = now;
    void this.o.discover().then((list) => {
      this.candidates = list.map((d) => ({ pool: d.pool, symbol: d.symbol, name: d.name, createdMs: d.createdMs }));
      const n = this.addPools(this.candidates);
      this.log(`[paper] external discovery: ${list.length} candidate pool(s), ${n} added (${this.pools.size} tracked)`);
    }).catch((e) => this.log(`[paper] external discovery failed: ${(e as Error).message}`)).finally(() => { this.discovering = false; });
  }
  /** JSON-safe health of every pool (bounded). */
  status() {
    const now = this.nowMs();
    return {
      enabled: true as const, pools: [...this.pools.values()].slice(0, MAX_POOLS).map((s) => {
        const cov = s.ring.twap();
        return { pool: s.pool, onDemand: this.onDemand.has(s.pool), venue: s.meta?.venue ?? null, mint: s.meta?.baseMint ?? null, symbol: s.label?.symbol ?? null, state: s.status.state, reason: s.status.reason ?? null,
          sampleAgeMs: s.last ? now - s.last.tMs : null, coveredSec: cov ? Math.floor(cov[1] / 1000) : 0,
          ...(s.bad ? { unhealthy: s.bad.kind, unhealthyForSec: Math.floor((now - s.bad.t0) / 1000) } : {}) };
      }),
      delistedBlocked: [...this.blocked.values()].filter((u) => u > now).length,
    };
  }
}

/**
 * Ringside's own source plus the external one. A mint that is a Ringside launch is always served by the Ringside source (an external pool
 * for the same mint is ignored). A failure of the external side never fails the Ringside side, and the other way round is the primary's
 * own behaviour (it throws as before).
 */
export class CompositePriceSource implements PriceSource {
  constructor(private primary: PriceSource, private ext: ExternalPriceSource, private log: (m: string) => void = () => {}) {}
  async discover(): Promise<TokenQuote[]> {
    const main = await this.primary.discover();
    const own = new Set(main.map((q) => q.mint));
    let extra: TokenQuote[] = [];
    try { extra = this.ext.discoverQuotes().filter((q) => !own.has(q.mint)); } catch (e) { this.log(`[paper] external discover failed: ${(e as Error).message}`); }
    return [...main, ...extra];
  }
  async read(mints: string[]): Promise<{ slot: bigint; quotes: TokenQuote[] }> {
    const r = await this.primary.read(mints);
    const have = new Set(r.quotes.map((q) => q.mint));
    let extra: TokenQuote[] = [];
    try { extra = (await this.ext.readAt(mints.filter((m) => !have.has(m)))).filter((q) => !have.has(q.mint)); } catch (e) { this.log(`[paper] external read failed: ${(e as Error).message}`); }
    return { slot: r.slot, quotes: [...r.quotes, ...extra] };
  }
  solUsd(): Promise<SolUsd | null> { return this.primary.solUsd(); }
  async tick(): Promise<void> { await this.ext.tick(); }
  status() { return this.ext.status(); }
  evicted(): string[] { return this.ext.takeEvicted(); }
  delisted(): DelistNotice[] { return this.ext.takeDelisted(); }
}
