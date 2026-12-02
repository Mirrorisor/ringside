/**
 * EXTERNAL markets for PAPER perps: real, existing Solana memecoins priced from a real SOL-quoted constant-product pool on
 * PumpSwap (pump.fun's AMM) or Raydium CP-Swap, so paper traders have markets from day one and not only Ringside launches.
 * Read-only: nothing here ever sends a transaction, and nothing is ever signed.
 *
 *   Pool selection   PAPER_EXTERNAL_POOLS (addresses) and, optionally, PAPER_EXTERNAL_DISCOVERY=1 (GeckoTerminal's free API names
 *                    WHICH pools; see `discoverExternalPools`). The API never supplies a price, a reserve or a decimals value.
 *   Price source     the pool account (which vaults and mints) and its two vault token accounts, read over the same RPC as everything
 *                    else with getMultipleAccounts: spot = SOL reserve / token reserve (Q64, lamports per base unit like the curve
 *                    and Raydium code in prices.ts), solReserve = the pool's SOL vault balance.
 *   TWAP             these pools have no oracle, so the service keeps its own time-weighted average from its samples (`TwapRing`,
 *                    POOL_TWAP_SECONDS = 300 s like prices.ts). Until 300 s of samples exist the market is `warming`; a failed
 *                    read, or no sample for more than 2 crank intervals, throws the history away and it warms up again.
 *   Trust            an account is only believed when its owner is the venue's program (PumpSwap / Raydium CPMM), its discriminator
 *                    matches, every decoded pubkey is a well-formed non-zero key, the quote mint is wrapped SOL, the vaults are token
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
import { pickPools, PRODUCTION_DEXES } from "./poolpick.js";
export { pickPools };
import { createHash } from "node:crypto";
import { poolFeeTotal, netOfFees } from "../perps/pool.js";
import { TwapRing, TWAP_WINDOW_MS as WINDOW_MS } from "./twap.js";
export { TwapRing };
import { RateLimiter, b58, type ExternalInfo, type PaperRpc, type PriceSource, type SolUsd, type TokenQuote } from "./prices.js";
import type { PriceView } from "./engine.js";
import type { Cluster } from "../cluster.js";

export type Venue = ExternalInfo["venue"];
export const VENUE_LABEL: Record<Venue, string> = { pumpswap: "PumpSwap", "raydium-cpswap": "Raydium CP-Swap" };

export const PUMPSWAP_PROGRAM = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
/** Raydium CP-Swap (CPMM) on mainnet. External markets never run on devnet, so graduation.ts's per-network constant is not used. */
export const RAYDIUM_CPMM_MAINNET = "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C";
export const WSOL = "So11111111111111111111111111111111111111112";
const TOKEN_PROGRAMS = new Set(["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"]);
const disc = (name: string) => new Uint8Array(createHash("sha256").update(`account:${name}`).digest().subarray(0, 8));
/** Anchor discriminators: PumpSwap's comes from the IDL (and equals sha256("account:Pool")[..8]); CP-Swap's is sha256("account:PoolState")[..8]. */
export const PUMPSWAP_POOL_DISC = new Uint8Array([241, 154, 109, 4, 17, 177, 109, 188]);
export const CPSWAP_POOL_DISC = disc("PoolState");

/** Hard bounds. */
export const MAX_POOLS = 200;
const RESOLVE_RETRY_MS = 5 * 60_000, MIN_SAMPLE_GAP_MS = 1_000, CHUNK_POOLS = 30, STALE_QUOTE_MS = 30_000;

export class PoolReject extends Error {
  constructor(public code: string, detail?: string) { super(detail ? `${code}: ${detail}` : code); }
}

// ---- base58 / key validation -------------------------------------------------------------------------------------
const ALPHA = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** 32 bytes, or null when `s` is not base58 of exactly 32 bytes. */
export function decodePubkey(s: unknown): Uint8Array | null {
  if (typeof s !== "string" || s.length < 32 || s.length > 44) return null;
  let n = 0n;
  for (const c of s) { const i = ALPHA.indexOf(c); if (i < 0) return null; n = n * 58n + BigInt(i); }
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0 && n > 0n; i--) { out[i] = Number(n & 0xffn); n >>= 8n; }
  if (n > 0n) return null;
  const zeros = s.length - s.replace(/^1+/, "").length;
  let lead = 0; while (lead < 32 && out[lead] === 0) lead++;
  return lead === zeros ? out : null; // the canonical encoding only (leading 1s match leading zero bytes)
}
export const isPoolAddress = (s: unknown): boolean => decodePubkey(s) !== null && s !== "11111111111111111111111111111111";
/** A decoded pubkey: 32 bytes, not the all-zero default key. */
function keyAt(d: Uint8Array, o: number, what: string): string {
  const b = d.subarray(o, o + 32);
  if (b.length !== 32 || b.every((x) => x === 0)) throw new PoolReject("bad_pool_data", `${what} is not a valid key`);
  const s = b58(b);
  if (!isPoolAddress(s)) throw new PoolReject("bad_pool_data", `${what} is not a valid key`);
  return s;
}
const hasDisc = (d: Uint8Array, p: Uint8Array) => d.length >= 8 && p.every((x, i) => d[i] === x);
const dv = (d: Uint8Array) => new DataView(d.buffer, d.byteOffset, d.byteLength);

// ---- decoders ----------------------------------------------------------------------------------------------------
export interface DecodedPool {
  venue: Venue;
  baseMint: string; quoteMint: string; baseVault: string; quoteVault: string;
  /** Decimals stored in the pool state itself (CP-Swap), null where the pool does not hold them (PumpSwap). */
  baseDecimals: number | null; quoteDecimals: number | null;
  /** Fees accrued inside each vault, subtracted from the balance to get the liquidity (CP-Swap: protocol + fund + creator fees; PumpSwap: protocol_fees + creator_fees). */
  baseFees: bigint; quoteFees: bigint;
  /**
   * Signed amount added to the quote vault balance to PRICE the pool (PumpSwap `virtual_quote_reserves`, i128; 0 for CP-Swap). Per pump.fun's
   * pump-swap-sdk (types/sdk.ts, Pool.protocolFees): "vault balance + virtualQuoteReserves still prices the pool, but only
   * vault balance - protocolFees - creatorFees is liquidity".
   */
  quotePriceAdjust: bigint;
  /** Signed amount added to the TOKEN vault balance to price the pool: a reversed PumpSwap pool (WSOL as base) carries its virtual reserves on the token side. */
  basePriceAdjust?: bigint;
}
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
/** PAPER_EXTERNAL_POOLS (comma list), PAPER_EXTERNAL_DISCOVERY=1, PAPER_EXTERNAL_MIN_LIQ_USD (default 50000), PAPER_EXTERNAL_MAX (default 50, at most 200). */
export function externalConfigFromEnv(env: Record<string, string | undefined>, log: (m: string) => void = () => {}): ExternalConfig {
  const pools: string[] = [];
  for (const raw of (env.PAPER_EXTERNAL_POOLS ?? "").split(/[,\s]+/)) {
    const a = raw.trim();
    if (!a) continue;
    if (!isPoolAddress(a)) { log(`[paper] PAPER_EXTERNAL_POOLS: ignoring "${a.slice(0, 12)}…": not a valid address`); continue; }
    if (!pools.includes(a) && pools.length < MAX_POOLS) pools.push(a);
  }
  const num = (name: string, def: number, re: RegExp) => { const v = env[name]; if (v === undefined || v === "") return def; if (!re.test(v)) throw new Error(`${name} must be a non-negative number`); return Number(v); };
  const max = num("PAPER_EXTERNAL_MAX", 50, /^\d{1,6}$/);
  return { pools, discovery: env.PAPER_EXTERNAL_DISCOVERY === "1", minLiqUsd: num("PAPER_EXTERNAL_MIN_LIQ_USD", 50_000, /^\d{1,12}(\.\d{1,6})?$/), max: Math.min(Math.max(max, 1), MAX_POOLS) };
}
/** External markets are allowed only on an RPC proven to be mainnet by its genesis hash (fails closed on unknown). */
export function externalGate(cfg: ExternalConfig, detected: Cluster): { enabled: boolean; reason?: string } {
  if (!cfg.pools.length && !cfg.discovery) return { enabled: false };
  if (detected !== "mainnet") return { enabled: false, reason: `paper: external markets need an RPC proven to be mainnet by its genesis hash (this one is ${detected}); they stay disabled` };
  return { enabled: true };
}

export interface DiscoveredPool { pool: string; venue: Venue; mint: string; symbol: string; name: string; liquidityUsd: number; volume24hUsd: number; /** GeckoTerminal pool_created_at (ms), when given */ createdMs?: number }
/**
 * GeckoTerminal dex ids, in order of preference; for a venue with several candidates the first that answers (not 404) is remembered.
 * GeckoTerminal has no separate CP-Swap id (its Solana list has "raydium", "raydium-clmm", "raydium-launchlab"): "raydium" mixes AMM v4
 * and CP-Swap pools, and the on-chain owner check keeps only CP-Swap ones (the rest are dropped).
 */
const GECKO_DEXES: { dex: string[]; venue: Venue }[] = [{ dex: [PRODUCTION_DEXES[0]], venue: "pumpswap" }, { dex: [PRODUCTION_DEXES[1]], venue: "raydium-cpswap" }];
const geckoDexFound = new Map<Venue, string>();
const clean = (s: unknown, max: number): string => (typeof s === "string" ? s.replace(/[^\p{L}\p{N} ._$-]/gu, "").trim().slice(0, max) : "");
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
      const a = (e as { attributes?: Record<string, unknown> }).attributes ?? {};
      const rel = (e as { relationships?: Record<string, { data?: { id?: unknown } }> }).relationships ?? {};
      const id = (r: string) => { const v = rel[r]?.data?.id; return typeof v === "string" && v.startsWith("solana_") ? v.slice(7) : null; };
      const dex = rel.dex?.data?.id;
      if (typeof dex === "string" && !dexIds.includes(dex)) continue;
      if (id("quote_token") !== WSOL) continue;
      const mint = id("base_token"), pool = a.address;
      if (!isPoolAddress(pool) || !isPoolAddress(mint) || mint === WSOL) continue;
      // GeckoTerminal reports reserve_in_usd = 0 for most busy PumpSwap pools (live data, 2 Dec 2026), so 0 / missing means UNKNOWN here: such a
      // pool is kept, and its real liquidity is checked on chain once it is read (ExternalOptions.minLiqLamports). A known figure under the floor is skipped.
      const liqRaw = Number(a.reserve_in_usd), liq = Number.isFinite(liqRaw) && liqRaw > 0 ? liqRaw : 0;
      if (liq > 0 && liq < minLiqUsd) continue;
      const base = typeof a.name === "string" ? a.name.split(" / ")[0] : ""; // "BONK / SOL" -> the base token's label
      const symbol = clean(base, 12) || (mint as string).slice(0, 4);
      const vol = Number((a.volume_usd as { h24?: unknown } | undefined)?.h24);
      const created = typeof a.pool_created_at === "string" ? Date.parse(a.pool_created_at) : NaN;
      out.push({ pool: pool as string, venue, mint: mint as string, symbol, name: clean(base, 32) || symbol, liquidityUsd: liq, volume24hUsd: Number.isFinite(vol) && vol > 0 ? vol : 0, ...(Number.isFinite(created) && created > 0 ? { createdMs: created } : {}) });
    } catch { /* one malformed entry is skipped */ }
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
/**
 * The top SOL-quoted pools of both venues, by liquidity, one per mint, at most `max`. GeckoTerminal's free tier allows about 30 requests a
 * minute: the two page-1 requests are spaced by `gapMs` (2.1 s). A failing dex is skipped (logged), never fatal.
 */
export async function discoverExternalPools(o: { minLiqUsd: number; max: number; minVolumeUsd?: number; fetchJson?: FetchJson; sleep?: (ms: number) => Promise<void>; gapMs?: number; log?: (m: string) => void }): Promise<DiscoveredPool[]> {
  const fetchJson = o.fetchJson ?? fetchJsonDefault, sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))), gap = o.gapMs ?? 2_100;
  const all: DiscoveredPool[] = [];
  let calls = 0;
  for (const { dex, venue } of GECKO_DEXES) {
    const known = geckoDexFound.get(venue);
    for (const id of known ? [known] : dex) {
      if (calls++ > 0) await sleep(gap);
      try {
        for (let page = 1; page <= DISCOVERY_PAGES; page++) {
          if (page > 1) await sleep(gap);
          const got = parseGeckoPools(await fetchJson(`https://api.geckoterminal.com/api/v2/networks/solana/dexes/${id}/pools?page=${page}&sort=h24_volume_usd_desc`), venue, o.minLiqUsd);
          all.push(...got);
          if (!got.length) break;
        }
        geckoDexFound.set(venue, id);
        break;
      } catch (e) {
        const msg = (e as Error).message;
        if (/\b404\b/.test(msg) && !known && id !== dex[dex.length - 1]) continue; // unknown id: try the next candidate
        o.log?.(`[paper] external discovery (${id}) failed: ${msg}`);
        break;
      }
    }
  }
  return pickPools(all, { max: Math.min(o.max * 3, MAX_POOLS), minVolumeUsd: o.minVolumeUsd }); // 3x the slots: the source tracks at most `max` and refills from the rest as pools drop
}

// ---- the price source --------------------------------------------------------------------------------------------
interface Meta { venue: Venue; baseMint: string; quoteMint: string; baseVault: string; quoteVault: string; decimals: number }
interface PoolState {
  pool: string; label?: { symbol: string; name: string }; createdMs?: number;
  meta?: Meta; rejected?: { code: string; atMs: number };
  ring: TwapRing;
  last?: { twap: bigint; spot: bigint; sol: bigint; tokens: bigint; tMs: number };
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
  /** Smallest real SOL liquidity (lamports, read on chain) a DISCOVERED pool may have; configured and pinned pools are exempt. 0 = no floor. */
  minLiqLamports?: bigint;
  /** A quote older than this is no longer served (default 30 s, like PriceCache.maxStaleMs). */
  staleMs?: number;
}
/** GeckoTerminal pages read per dex (20 pools each): copycats, wash-traded and illiquid pools are filtered out after, so one page is not enough. */
const DISCOVERY_PAGES = 3;
/** A discovered pool under the on-chain liquidity floor is not re-added for this long. */
const LOW_LIQ_RETRY_MS = 6 * 3_600_000;
const PERMANENT_REJECTS = new Set(["wrong_owner", "quote_not_sol", "bad_pool_data", "pool_missing", "duplicate_mint", "no_decimals"]);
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
  private byMint = new Map<string, string>();
  private nowMs: () => number;
  private chain: Promise<unknown> = Promise.resolve();
  private lastDiscovery = -Infinity; private discovering = false;
  constructor(private o: ExternalOptions) { this.nowMs = o.nowMs ?? Date.now; }
  private get crankMs() { return this.o.crankMs ?? 5_000; }
  private log(m: string) { this.o.log?.(m); }

  /** Adds pools (validated, deduplicated, bounded). `force` skips the `max` cap (configured pools). Returns how many were added. */
  addPools(list: { pool: string; symbol?: string; name?: string; createdMs?: number }[], force = false): number {
    let n = 0;
    for (const p of list) {
      if (!isPoolAddress(p.pool) || this.pools.has(p.pool) || this.pools.size >= MAX_POOLS) continue;
      if (!force && this.dropped.has(p.pool)) continue;
      if (!force && (this.lowLiq.get(p.pool) ?? 0) > this.nowMs()) continue;
      if (force) this.configured.add(p.pool);
      if (!force && this.pools.size >= (this.o.max ?? 50)) break;
      this.pools.set(p.pool, { pool: p.pool, label: p.symbol ? { symbol: clean(p.symbol, 12), name: clean(p.name ?? p.symbol, 32) } : undefined, ring: new TwapRing(), lastAttemptMs: -Infinity, status: { state: "pending" }, ...(p.createdMs ? { createdMs: p.createdMs } : {}) });
      n++;
    }
    return n;
  }
  has(mint: string): boolean { return this.byMint.has(mint); }
  poolCount(): number { return this.pools.size; }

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
          const [bv, qv, mint] = [accts[k * 3], accts[k * 3 + 1], accts[k * 3 + 2]];
          if (!bv || !qv || !mint) throw new PoolReject("vault_missing", "a vault or the base mint account does not exist");
          if (!TOKEN_PROGRAMS.has(mint.owner)) throw new PoolReject("no_decimals", "base mint is not owned by a token program");
          const decimals = decodeMintDecimals(mint.data);
          if (dp.baseDecimals !== null && dp.baseDecimals !== decimals) throw new PoolReject("no_decimals", "pool and mint disagree about decimals");
          this.checkVault(bv, dp.baseMint); this.checkVault(qv, dp.quoteMint);
          if (dp.baseMint === dp.quoteMint || dp.baseVault === dp.quoteVault) throw new PoolReject("bad_pool_data", "pool sides coincide");
          s.meta = { venue: dp.venue, baseMint: dp.baseMint, quoteMint: dp.quoteMint, baseVault: dp.baseVault, quoteVault: dp.quoteVault, decimals };
          s.rejected = undefined;
          const owner = this.byMint.get(dp.baseMint);
          if (owner && owner !== s.pool) { s.meta = undefined; throw new PoolReject("duplicate_mint", `mint already served by pool ${owner.slice(0, 8)}…`); }
          this.byMint.set(dp.baseMint, s.pool);
          s.status = { state: "warming" };
        } catch (e) { this.reject(s, e instanceof PoolReject ? e.code : "bad_pool_data", now, (e as Error).message); }
      });
    }
  }
  private reject(s: PoolState, code: string, now: number, detail?: string) {
    s.rejected = { code, atMs: now };
    // A discovered pool that can never work here (e.g. GeckoTerminal's "raydium" list mixes AMM v4 pools in with CP-Swap ones) is dropped, so it
    // does not hold one of the `max` slots. Configured pools stay and keep retrying; a pool that was never resolved has no market or positions.
    if (!s.meta && !this.configured.has(s.pool) && PERMANENT_REJECTS.has(code)) {
      this.pools.delete(s.pool); this.dropped.add(s.pool);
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
    else throw new PoolReject("wrong_owner", "account is not owned by PumpSwap or Raydium CP-Swap");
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
      let infos: ({ data: Uint8Array; owner: string } | null)[];
      try { infos = await this.read(chunk.flatMap((s) => [s.pool, s.meta!.baseVault, s.meta!.quoteVault])); } catch (e) { for (const s of chunk) this.fail(s, "rpc_error", (e as Error).message); continue; }
      chunk.forEach((s, k) => {
        try { this.sampleOne(s, infos[k * 3], infos[k * 3 + 1], infos[k * 3 + 2], t); } catch (e) {
          if (e instanceof PoolReject && e.code === "low_liquidity" && !this.configured.has(s.pool)) {
            // Too thin to trade against: free the slot, retry after LOW_LIQ_RETRY_MS, and run discovery again soon to fill it.
            this.pools.delete(s.pool); this.lowLiq.set(s.pool, t + LOW_LIQ_RETRY_MS);
            this.lastDiscovery = Math.min(this.lastDiscovery, t - (this.o.discoveryMs ?? 6 * 3_600_000) + 120_000);
            this.log(`[paper] external pool ${s.pool.slice(0, 8)}…: dropped for now (${e.message})`);
            this.refill();
            return;
          }
          this.fail(s, e instanceof PoolReject ? e.code : "bad_pool_data", (e as Error).message);
        }
      });
    }
  }
  private sampleOne(s: PoolState, pool: { data: Uint8Array; owner: string } | null, bv: { data: Uint8Array; owner: string } | null, qv: { data: Uint8Array; owner: string } | null, t: number) {
    const m = s.meta!;
    const dp = this.decodeOwned(pool);
    if (dp.venue !== m.venue || dp.baseMint !== m.baseMint || dp.baseVault !== m.baseVault || dp.quoteVault !== m.quoteVault) throw new PoolReject("pool_changed", "pool no longer matches what was verified");
    if (!bv || !qv) throw new PoolReject("vault_missing", "a vault account does not exist");
    this.checkVault(bv, m.baseMint); this.checkVault(qv, m.quoteMint);
    const qBal = decodeTokenAccount(qv.data).amount, bBal = decodeTokenAccount(bv.data).amount;
    const tokens = netOfFees(bBal, dp.baseFees), sol = netOfFees(qBal, dp.quoteFees); // sol: real liquidity (caps)
    const floor = this.o.minLiqLamports ?? 0n;
    if (floor > 0n && sol < floor && !this.configured.has(s.pool)) throw new PoolReject("low_liquidity", `${Number(sol / 1_000_000n) / 1000} SOL of real liquidity, under the ${Number(floor / 1_000_000n) / 1000} SOL floor`);
    const priceSol = dp.quotePriceAdjust === 0n ? sol : qBal + dp.quotePriceAdjust; // PumpSwap prices on vault + virtual_quote_reserves
    if (priceSol <= 0n) throw new PoolReject("empty_pool", "the pool's pricing reserve is not positive");
    const priceTokens = dp.basePriceAdjust ? bBal + dp.basePriceAdjust : tokens; // a reversed PumpSwap pool: virtual reserves on the token side
    if (priceTokens <= 0n) throw new PoolReject("empty_pool", "the pool's pricing reserve is not positive");
    const spot = spotFromReserves(priceSol, priceTokens);
    if (spot === null) throw new PoolReject("empty_pool", "a reserve is empty");
    const last = s.ring.lastMs;
    if (last !== null && t - last > 2 * this.crankMs) s.ring.clear(); // a gap in the history: warm up again
    s.ring.add(t, spot);
    const tw = s.ring.twap() ?? [spot, 0];
    s.last = { twap: tw[0], spot, sol, tokens, tMs: t };
    s.status = { state: tw[1] >= WINDOW_MS ? "ok" : "warming" };
  }

  private quoteOf(s: PoolState, now: number): TokenQuote | null {
    const m = s.meta, l = s.last;
    if (!m || !l || now - l.tMs > (this.o.staleMs ?? STALE_QUOTE_MS)) return null;
    const tw = s.ring.twap();
    const age = now - l.tMs;
    // Warming until a full window of samples exists; also while the newest sample is over 2 crank intervals old or the last read failed.
    const warming = !tw || tw[1] < WINDOW_MS || age > 2 * this.crankMs || s.status.state === "unavailable";
    const view: PriceView = { twap: tw ? tw[0] : l.twap, spot: l.spot, solReserve: l.sol, warming };
    const sym = s.label?.symbol || m.baseMint.slice(0, 4), name = s.label?.name || sym;
    return {
      mint: m.baseMint, curve: s.pool, creator: "", name, symbol: sym, createdSlot: 0n, createdTs: 0n, complete: false, migrated: false,
      virtualSol: l.sol, virtualTokens: l.tokens, view, curveTwapQ64: view.twap, external: { venue: m.venue, pool: s.pool, decimals: m.decimals, ...(s.createdMs ? { createdMs: s.createdMs } : {}) },
    };
  }

  /** The pools that have a price now (as listed quotes). */
  discoverQuotes(): TokenQuote[] {
    const now = this.nowMs();
    return [...this.pools.values()].map((s) => this.quoteOf(s, now)).filter((q): q is TokenQuote => q !== null);
  }
  /** Fresh quotes for the external pools among `mints`, sampled now (the caller supplies the slot). */
  async readAt(mints: string[]): Promise<TokenQuote[]> {
    const states = [...new Set(mints)].map((m) => this.byMint.get(m)).filter((p): p is string => !!p).map((p) => this.pools.get(p)!);
    if (states.length) await this.serial(() => this.sampleBatch(states));
    const now = this.nowMs();
    return states.map((s) => this.quoteOf(s, now)).filter((q): q is TokenQuote => q !== null);
  }
  /** One crank's sampling of every pool, and discovery when due. Never throws. */
  async tick(): Promise<void> {
    this.maybeDiscover();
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
        return { pool: s.pool, venue: s.meta?.venue ?? null, mint: s.meta?.baseMint ?? null, symbol: s.label?.symbol ?? null, state: s.status.state, reason: s.status.reason ?? null,
          sampleAgeMs: s.last ? now - s.last.tMs : null, coveredSec: cov ? Math.floor(cov[1] / 1000) : 0 };
      }),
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
}
