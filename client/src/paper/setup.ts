/**
 * Wires the paper-perps service into the social process (loaded only when PAPER_ENABLED is not 0, so a disabled paper API reads no
 * paper environment and loads no Solana code).
 *
 *   PAPER_ENABLED            0 turns everything off: no routes (404), no crank, no tables touched. Default on.
 *   PAPER_START_USDC         paper USDC a new account starts with (default 10000); caps are scaled by start / 500 (x20 at 10000) so the balance keeps the real program's proportions
 *   PAPER_TOPUP_USDC         one daily top-up (default 1000), only while the account is worth less than PAPER_TOPUP_BELOW_USDC (default 1000); PAPER_TOPUP_MAX_TOTAL_USDC lifetime cap (default 20000)
 *   PAPER_VAULT_SEED_USDC    paper USDC the treasury puts into the LP vault at first start (default 100000)
 *   PAPER_MAX_POSITIONS      open positions per wallet (default 20); PAPER_MIN_SIZE_USDC smallest order (default 1)
 *   PAPER_TRIGGER_SLIPPAGE_BPS  slippage allowed around a stop-loss / take-profit price when it closes the position (integer 0-5000, default 300)
 *   PAPER_ORDER_EXPIRY_SEC   default life of a resting limit order (default 604800 = 7 days)
 *   PAPER_SEASON_START       ISO date (UTC) of season 0 (default 2026-01-05); PAPER_SEASON_DAYS season length in days (default 14). Seasons only scope the leaderboard
 *   PAPER_LEADERBOARD_DELAY_SEC  the public leaderboard counts trades closed at least this long ago (default 3600; 0 = live; at most 604800). Own rows stay live
 *   PAPER_PSEUDONYM_SECRET   key of the per-season leaderboard / PnL-card pseudonyms (32+ bytes; default: derived from SESSION_SECRET). Changing it renames everyone
 *   PAPER_VOL_RISK           0 turns the volatility risk overlay off (default on): caps, max leverage, open fees and margins tighten when a coin moves fast (volrisk.ts, docs/vol-risk.md)
 *   PAPER_CRANK_MS           crank interval (default 5000): marks, funding, liquidations, ADL
 *   PAPER_RPC_URL            Solana RPC the real curves and pools are read from (default: the public RPC of NETWORK; use a provider that allows getProgramAccounts)
 *   PAPER_RPC_URLS           comma list of several RPC providers (one account each; merged with PAPER_RPC_URL, deduplicated, https only): reads are spread round-robin,
 *                            a failing provider is parked in a cooldown, getProgramAccounts skips providers that refuse it (see multirpc.ts). Every provider must pass the genesis-hash check.
 *   PAPER_RPC_MAX_RPS        RPC calls per second at most, per provider (default 8): one number for all, or a comma list matching the URLs
 *   PAPER_FULL_REFRESH_MS    all tokens are re-read this often (default 60000); markets with positions every crank
 *   PAPER_DISCOVERY_MS       how long the token list (getProgramAccounts) is reused (default 60000)
 *   PAPER_SOL_USD            fallback SOL/USD when Pyth is unavailable (unset: no fallback, trading pauses until Pyth is fresh)
 *   PYTH_API_KEY / HERMES_URL   optional, as the keeper: Hermes as the second SOL/USD source
 *   PAPER_CAP_MULT           integer >= 1 (default 1): multiplies every market's OI cap in PAPER only, to test realistic sizes on devnet's tiny curves. Refused on mainnet.
 *   NETWORK                  mainnet | devnet (program IDs, launch price)
 *   PAPER_EXTERNAL_POOLS     comma list of pool addresses (PumpSwap, Raydium CP-Swap / AMM v4, Meteora DAMM v2 / DLMM): EXTERNAL markets on real memecoins, priced from the chain (see external.ts)
 *   PAPER_EXTERNAL_DISCOVERY 1: also list the top SOL-quoted pools from GeckoTerminal's free API (it only picks WHICH pools; prices always come from the RPC)
 *   PAPER_EXTERNAL_MIN_LIQ_USD  smallest pool liquidity discovery accepts (default 50000); PAPER_EXTERNAL_MIN_VOLUME_USD smallest 24h volume (default 100000); PAPER_EXTERNAL_MAX  most discovered pools (default 60, at most 200)
 *   PAPER_EXTERNAL_ONDEMAND_MAX  coins added by a user's search ("search any coin", resolve.ts) at once (default 100, 0 turns it off); PAPER_EXTERNAL_ONDEMAND_PER_WALLET_HOUR  new coins one wallet may add per hour (default 5)
 *   PAPER_DELIST_LOW_LIQ_MIN (10)  PAPER_DELIST_BROKEN_MIN (15)  PAPER_DELIST_INACTIVE_HOURS (12)  PAPER_DELIST_BLOCK_HOURS (24)  how long an external pool must stay under the liquidity floor / unreadable / without a swap
 *                            before it is delisted (its open positions voided: zero PnL, margin and fees returned), and how long it then stays off the list (docs/delisting.md)
 *   PAPER_EXTERNAL_ONDEMAND_MIN_VOLUME_USD  smallest 24 h volume a searched coin needs to be added (default 1000; 0 = off)
 *   PAPER_LIST_SUSTAIN_MIN (5)  a discovered pool is listed (and any pool tradable) only after its real SOL stayed at or over the floor on every read for this long (3 reads at least)
 *   PAPER_EXTERNAL_MAX_DROP_PCT (80)  PAPER_EXTERNAL_DROP_WINDOW_HOURS (6)  real SOL down this much from its peak within the window = a rug in progress (delisted as drained); also refuses pools whose 24 h price fell this much
 *   PAPER_EXTERNAL_MIN_POOL_AGE_HOURS (3)  PAPER_EXTERNAL_MAX_TURNOVER (100)  pools younger than this, or with 24 h volume over this many times their liquidity (GeckoTerminal's figures, when known), are not admitted (discovery and search)
 *   TOKEN SAFETY (docs/token-safety.md; every one: 0 turns the check off):
 *   PAPER_EXTERNAL_BLOCK_FREEZE (1)  PAPER_EXTERNAL_BLOCK_MINT_AUTH (1)  PAPER_EXTERNAL_BLOCK_TOKEN2022_RISK (1)  refuse a token whose mint has a freeze authority / a mint authority / a Token-2022 permanent delegate, transfer hook, non-transferable, default-frozen or pausable extension
 *   PAPER_EXTERNAL_MAX_TRANSFER_FEE_BPS (100)  refuse a Token-2022 transfer fee above this (a sell tax)
 *   PAPER_EXTERNAL_MAX_TOP_HOLDER_PCT (30)  PAPER_EXTERNAL_MAX_TOP10_PCT (80)  refuse a token where one real wallet / the ten largest hold more than this percent of the supply (pool vaults, programs, burn addresses excluded)
 *   PAPER_EXTERNAL_SAFETY_RECHECK_MIN (10)  how often every listed pool's mint is read again; two unsafe reads in a row delist it (positions voided)
 *   PAPER_EXTERNAL_ACTIVITY_MIN_TRADES (100)  PAPER_EXTERNAL_MIN_TRADERS (25)  PAPER_EXTERNAL_MIN_SELLER_PCT (5)  PAPER_EXTERNAL_MAX_BUY_SELL_RATIO (10)  PAPER_EXTERNAL_MAX_TRADES_PER_TRADER (50)  GeckoTerminal 24 h trading checks (honeypot / wash-trading signatures), only for pools with at least ACTIVITY_MIN_TRADES trades
 *   PAPER_EXTERNAL_BLOCK_IMPERSONATORS (1)  refuse a token that reuses the name or ticker of a well-known one under another mint
 *   PAPER_HYPERLIQUID        0 turns the Hyperliquid markets off (default on): BTC, ETH, SOL and liquid memecoins priced from Hyperliquid's API (see hyperliquid.ts); HL_API_URL overrides the endpoint
 *   PAPER_HL_POLL_MS (5000)  PAPER_HL_MIN_VOLUME_USD (1000000)  PAPER_HL_MAX (30, BTC/ETH/SOL always)  PAPER_HL_CAP_BPS_OF_OI (10 = 0.1% of Hyperliquid's open interest per side)
 *   External markets run only on an RPC proven to be mainnet by its genesis hash; otherwise they are disabled with one log line.
 */
import { pseudonymKeyFromEnv } from "./pseudonym.js";
import { networkFromEnv } from "../programids.js";
import { detectCluster, resolveNetwork, type Cluster } from "../cluster.js";
import { createPaperHandler, type PaperHandler } from "./routes.js";
import { PaperService, USDC, DEFAULT_CONFIG, capScaleFor, type PaperConfig } from "./service.js";
import { PaperStore } from "./store.js";
import { parseSeasonDays, parseSeasonStart } from "./seasons.js";
import { LAUNCH_PROGRAM } from "../graduation.js";
import { MultiRpc, PassThroughLimiter, hostOf, rpcEntriesFromEnv, vetProviders } from "./multirpc.js";
import { PriceCache, RpcPriceSource, RateLimiter, kitPaperRpc, type PaperRpc, type PriceSource } from "./prices.js";
import { ADMIT_RULES, SAFETY_RULES, CompositePriceSource, DELIST_RULES, LISTING_RULES, ExternalPriceSource, discoverExternalPools, externalConfigFromEnv, externalGate, fetchJsonDefault, isPoolAddress, type FetchJson, type OnDemandRecord } from "./external.js";
import { MarketResolver } from "./resolve.js";
import { hlConfigFromEnv, withHyperliquid } from "./hyperliquid.js";
import { TokenInfoService } from "./tokeninfo.js";
import type { SocialStore } from "../social/store.js";

export const paperEnabled = (env: Record<string, string | undefined> = process.env): boolean => env.PAPER_ENABLED !== "0";

const num = (env: Record<string, string | undefined>, name: string, def: number): number => {
  const v = env[name];
  if (v === undefined || v === "") return def;
  if (!/^\d{1,12}(\.\d{1,6})?$/.test(v)) throw new Error(`${name} must be a non-negative number`);
  return Number(v);
};
/** An integer environment value within [min, max]; anything else throws at start. */
const intIn = (env: Record<string, string | undefined>, name: string, def: number, min: number, max: number): number => {
  const v = env[name];
  if (v === undefined || v === "") return def;
  if (!/^\d{1,9}$/.test(v) || Number(v) < min || Number(v) > max) throw new Error(`${name} must be an integer from ${min} to ${max}`);
  return Number(v);
};
const usdc = (n: number) => BigInt(Math.round(n * 1e6));

/** PAPER_CAP_MULT: a positive integer, default 1; anything above 1 is refused on mainnet. */
export function capMultFromEnv(env: Record<string, string | undefined>, network: "mainnet" | "devnet"): number {
  const v = env.PAPER_CAP_MULT;
  if (v === undefined || v === "") return 1;
  if (!/^[1-9]\d{0,5}$/.test(v)) throw new Error("PAPER_CAP_MULT must be a positive integer (default 1)");
  const n = Number(v);
  if (n > 1 && network === "mainnet") throw new Error(`PAPER_CAP_MULT=${n} is refused on mainnet: the cap multiplier is a devnet-only test knob (unset it or use 1)`);
  return n;
}

/**
 * Checks the RPC's real cluster (genesis hash) against NETWORK, and keeps PAPER_CAP_MULT > 1 to an RPC proven to be devnet
 * (fails closed: an unknown cluster with a multiplier is refused). Returns an error message, or null when fine.
 */
export function paperClusterError(declared: string | undefined, detected: Cluster, capMult: number): string | null {
  const r = resolveNetwork(declared, detected);
  if (r.error) return `paper: ${r.error}`;
  if (capMult > 1 && detected !== "devnet") return `PAPER_CAP_MULT=${capMult} needs an RPC that is provably devnet; this one is ${detected}`;
  return null;
}

export function paperConfigFromEnv(env: Record<string, string | undefined> = process.env): Partial<PaperConfig> {
  const start = usdc(num(env, "PAPER_START_USDC", 10_000));
  return {
    startUsdc: start, topupBelowUsdc: usdc(num(env, "PAPER_TOPUP_BELOW_USDC", 1_000)),
    topupUsdc: usdc(num(env, "PAPER_TOPUP_USDC", 1_000)), topupMaxTotalUsdc: usdc(num(env, "PAPER_TOPUP_MAX_TOTAL_USDC", 20_000)),
    vaultSeedUsdc: usdc(num(env, "PAPER_VAULT_SEED_USDC", 100_000)), minSizeUsdc: usdc(num(env, "PAPER_MIN_SIZE_USDC", 1)), maxPositions: num(env, "PAPER_MAX_POSITIONS", 20),
    triggerSlippageBps: intIn(env, "PAPER_TRIGGER_SLIPPAGE_BPS", 300, 0, 5_000), orderExpirySec: intIn(env, "PAPER_ORDER_EXPIRY_SEC", 7 * 86_400, 60, 30 * 86_400),
    seasonStartSec: parseSeasonStart(env.PAPER_SEASON_START), seasonDays: parseSeasonDays(env.PAPER_SEASON_DAYS),
    volRisk: env.PAPER_VOL_RISK !== "0", volFunding: env.PAPER_VOL_FUNDING !== "0", lpCap: parseLpCap(env.PAPER_LP_CAP_BPS),
    // Privacy (docs/privacy.md): the public board lags by an hour unless set; 0 = live. Pseudonym key from PAPER_PSEUDONYM_SECRET or SESSION_SECRET.
    leaderboardDelaySec: intIn(env, "PAPER_LEADERBOARD_DELAY_SEC", 3_600, 0, 7 * 86_400),
    ...(() => { const k = pseudonymKeyFromEnv(env); return k ? { pseudonymKey: k } : {}; })(),
  };
}
/** PAPER_LP_CAP_BPS: "L" or "L,H" whole bps of the LP value (0 = off); anything else is the default 800,500. */
export function parseLpCap(v: string | undefined): { low: number; high: number } {
  const d = { low: 800, high: 500 };
  if (v === undefined || v.trim() === "") return d;
  const p = v.split(",").map((x) => x.trim());
  if (p.length > 2 || p.some((x) => !/^\d{1,5}$/.test(x) || Number(x) > 10_000)) return d;
  return { low: Number(p[0]), high: Number(p[1] ?? p[0]) };
}
export const DEFAULT_RPC = { mainnet: "https://api.mainnet-beta.solana.com", devnet: "https://api.devnet.solana.com" } as const;

/** Wraps the Ringside source with the external one when it is configured AND the RPC is proven mainnet; otherwise logs once and returns it unchanged. */
/**
 * Pools of external markets someone is still exposed to (open position, resting limit order or SL/TP trigger), read from the store: an
 * external market's `curve` is its pool address. The price source forgets discovered pools on restart, so these are re-added as pinned pools
 * (never dropped, outside the discovery cap); otherwise a position in a coin that drops out of discovery could never be priced or closed.
 */
export function exposedExternalPools(store: Pick<PaperStore, "exposedMints" | "openOrderMints" | "triggerMints" | "getMarket">): string[] {
  const mints = new Set([...store.exposedMints(), ...store.openOrderMints(), ...store.triggerMints()]);
  const out: string[] = [];
  for (const mint of mints) {
    if (mint.startsWith("hl:")) continue; // Hyperliquid markets have no pool
    const m = store.getMarket(mint);
    if (m && m.tier >= 1 && !m.creator && typeof m.curve === "string" && m.curve.length >= 32) out.push(m.curve);
  }
  return out;
}

/** The saved on-demand pools (coins users searched for), validated; anything malformed is ignored. */
export function parseOnDemandRecords(raw: string | null | undefined): OnDemandRecord[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    if (!Array.isArray(v)) return [];
    return v.slice(0, 200).filter((r) => r && isPoolAddress(r.pool) && Number.isFinite(r.usedMs)).map((r) => ({ pool: r.pool as string, usedMs: Number(r.usedMs), ...(typeof r.symbol === "string" ? { symbol: r.symbol.slice(0, 12) } : {}), ...(typeof r.name === "string" ? { name: r.name.slice(0, 32) } : {}), ...(Number.isFinite(r.createdMs) ? { createdMs: Number(r.createdMs) } : {}) }));
  } catch { return []; }
}
export const ONDEMAND_META_KEY = "external_ondemand";
/** What `externalSource` can hand back besides the source: the pieces the service needs for "search any coin". */
export interface ExternalHooks { ext?: ExternalPriceSource; resolver?: MarketResolver; store?: Pick<PaperStore, "exposedMints" | "openOrderMints" | "triggerMints" | "getMeta" | "setMeta"> & Partial<Pick<PaperStore, "delistedList">>; fetchJson?: FetchJson; sleep?: (ms: number) => Promise<void> }

export function externalSource(ringside: PriceSource, rpc: PaperRpc, limiter: RateLimiter, env: Record<string, string | undefined>, detected: Cluster, crankMs: number, log: (m: string) => void, pinned: string[] = [], hooks: ExternalHooks = {}): PriceSource {
  const cfg = externalConfigFromEnv(env, log);
  const gate = externalGate(cfg, detected);
  if (!gate.enabled) { if (gate.reason) log(gate.reason); return ringside; }
  const minLiqLamports = BigInt(Math.round(num(env, "PAPER_EXTERNAL_MIN_LIQ_SOL", 300) * 1e9)); // real SOL in the pool, read on chain (GeckoTerminal's figure is often 0)
  const onDemandMax = intIn(env, "PAPER_EXTERNAL_ONDEMAND_MAX", 100, 0, 200), st = hooks.store;
  // Delisting (docs/delisting.md): how long a pool must stay drained / unreadable / without a swap before it is delisted, and how long it then stays off the list.
  const delist = {
    lowLiqMs: Math.max(60_000, num(env, "PAPER_DELIST_LOW_LIQ_MIN", DELIST_RULES.lowLiqMs / 60_000) * 60_000), brokenMs: Math.max(60_000, num(env, "PAPER_DELIST_BROKEN_MIN", DELIST_RULES.brokenMs / 60_000) * 60_000),
    inactiveMs: Math.max(3_600_000, num(env, "PAPER_DELIST_INACTIVE_HOURS", DELIST_RULES.inactiveMs / 3_600_000) * 3_600_000), blockMs: Math.max(3_600_000, num(env, "PAPER_DELIST_BLOCK_HOURS", DELIST_RULES.blockMs / 3_600_000) * 3_600_000),
  };
  // Admission (docs/delisting.md): a discovered pool is listed only after its liquidity held for sustainMs; a fall of liqDropPct % from its peak within the window is a rug.
  const admit = { sustainMs: Math.max(60_000, num(env, "PAPER_LIST_SUSTAIN_MIN", ADMIT_RULES.sustainMs / 60_000) * 60_000), liqDropPct: Math.min(99, Math.max(0, num(env, "PAPER_EXTERNAL_MAX_DROP_PCT", ADMIT_RULES.liqDropPct))),
    liqDropWindowMs: Math.max(3_600_000, num(env, "PAPER_EXTERNAL_DROP_WINDOW_HOURS", ADMIT_RULES.liqDropWindowMs / 3_600_000) * 3_600_000) };
  // Listing sanity from GeckoTerminal's figures (each skipped when the figure is missing): pool age, 24 h volume / liquidity, 24 h price crash.
  const rules = { minAgeMs: Math.max(0, num(env, "PAPER_EXTERNAL_MIN_POOL_AGE_HOURS", LISTING_RULES.minAgeMs / 3_600_000) * 3_600_000), maxTurnover: Math.max(0, num(env, "PAPER_EXTERNAL_MAX_TURNOVER", LISTING_RULES.maxTurnover)), maxDropPct: Math.max(0, num(env, "PAPER_EXTERNAL_MAX_DROP_PCT", LISTING_RULES.maxDropPct)),
    activityMinTrades: Math.max(0, num(env, "PAPER_EXTERNAL_ACTIVITY_MIN_TRADES", LISTING_RULES.activityMinTrades)), minTraders: Math.max(0, num(env, "PAPER_EXTERNAL_MIN_TRADERS", LISTING_RULES.minTraders)),
    minSellerPct: Math.max(0, num(env, "PAPER_EXTERNAL_MIN_SELLER_PCT", LISTING_RULES.minSellerPct)), maxBuySellRatio: Math.max(0, num(env, "PAPER_EXTERNAL_MAX_BUY_SELL_RATIO", LISTING_RULES.maxBuySellRatio)),
    maxTradesPerTrader: Math.max(0, num(env, "PAPER_EXTERNAL_MAX_TRADES_PER_TRADER", LISTING_RULES.maxTradesPerTrader)), blockImpersonators: Math.max(0, num(env, "PAPER_EXTERNAL_BLOCK_IMPERSONATORS", LISTING_RULES.blockImpersonators)) };
  // Token safety (docs/token-safety.md): the mint's authorities and Token-2022 extensions, holder concentration, and how often listed pools are re-checked.
  const safety = {
    blockFreeze: Math.max(0, num(env, "PAPER_EXTERNAL_BLOCK_FREEZE", SAFETY_RULES.blockFreeze)), blockMintAuthority: Math.max(0, num(env, "PAPER_EXTERNAL_BLOCK_MINT_AUTH", SAFETY_RULES.blockMintAuthority)),
    blockDangerousExtensions: Math.max(0, num(env, "PAPER_EXTERNAL_BLOCK_TOKEN2022_RISK", SAFETY_RULES.blockDangerousExtensions)), maxTransferFeeBps: Math.max(0, num(env, "PAPER_EXTERNAL_MAX_TRANSFER_FEE_BPS", SAFETY_RULES.maxTransferFeeBps)),
    maxTopHolderPct: Math.max(0, num(env, "PAPER_EXTERNAL_MAX_TOP_HOLDER_PCT", SAFETY_RULES.maxTopHolderPct)), maxTop10Pct: Math.max(0, num(env, "PAPER_EXTERNAL_MAX_TOP10_PCT", SAFETY_RULES.maxTop10Pct)),
    recheckMs: Math.max(0, num(env, "PAPER_EXTERNAL_SAFETY_RECHECK_MIN", SAFETY_RULES.recheckMs / 60_000)) * 60_000 };
  const ext = new ExternalPriceSource({
    delist, admit, safety, rpc, limiter, crankMs: Math.max(1_000, crankMs), max: cfg.max, log, minLiqLamports, onDemandMax,
    exposure: st ? () => [...st.exposedMints(), ...st.openOrderMints(), ...st.triggerMints()] : undefined,
    onDemandChange: st ? (list) => st.setMeta(ONDEMAND_META_KEY, JSON.stringify(list)) : undefined,
    discover: cfg.discovery ? () => discoverExternalPools({ minLiqUsd: cfg.minLiqUsd, minVolumeUsd: num(env, "PAPER_EXTERNAL_MIN_VOLUME_USD", 100_000), max: cfg.max, rules, log }) : undefined,
  });
  if (st?.delistedList) { // pools delisted in the last blockMs stay blocked across a restart
    const blockMs = delist.blockMs;
    ext.restoreBlocked(st.delistedList(500).map((d) => ({ pool: d.pool, untilMs: d.ts * 1000 + blockMs })).filter((b) => b.untilMs > Date.now()));
  }
  ext.addPools(cfg.pools.map((pool) => ({ pool })), true);
  if (pinned.length) { const n = ext.addPinned(pinned.map((pool) => ({ pool }))); log(`[paper] external: ${n} pool(s) re-added because someone still holds a position, order or trigger there`); }
  if (onDemandMax > 0) {
    if (st) { const n = ext.restoreOnDemand(parseOnDemandRecords(st.getMeta(ONDEMAND_META_KEY))); if (n) log(`[paper] external: ${n} on-demand pool(s) restored`); }
    hooks.resolver = new MarketResolver({ ext, fetchJson: hooks.fetchJson ?? fetchJsonDefault, sleep: hooks.sleep, minLiqLamports, minVolumeUsd: num(env, "PAPER_EXTERNAL_ONDEMAND_MIN_VOLUME_USD", 1_000), rules, maxPerWalletPerHour: intIn(env, "PAPER_EXTERNAL_ONDEMAND_PER_WALLET_HOUR", 5, 1, 1000), log });
  }
  hooks.ext = ext;
  log(`[paper] EXTERNAL markets on (simulation, real pool prices read over RPC): ${cfg.pools.length} configured pool(s)${cfg.discovery ? `, discovery on (min liquidity $${cfg.minLiqUsd}, max ${cfg.max})` : ""}${onDemandMax > 0 ? `, search-any-coin on (up to ${onDemandMax})` : ""}`);
  return new CompositePriceSource(ringside, ext, log);
}

export async function startPaper(social: SocialStore, env: Record<string, string | undefined> = process.env, log: (m: string) => void = console.log): Promise<{ handler: PaperHandler; service: PaperService; stop: () => void }> {
  const network = networkFromEnv(env);
  const capMult = capMultFromEnv(env, network); // throws before anything starts
  const entries = rpcEntriesFromEnv(env, DEFAULT_RPC[network]);
  const probes = await Promise.all(entries.map((e) => kitPaperRpc(e.url)));
  const vet = await vetProviders(entries, env.NETWORK, (_e, i) => probes[i].getGenesisHash!(), log);
  const detected = vet.detected;
  const clusterErr = paperClusterError(env.NETWORK, detected, capMult);
  if (clusterErr) throw new Error(clusterErr);
  const kept = vet.kept.map((e) => ({ ...e, rpc: probes[entries.indexOf(e)] }));
  const multi = new MultiRpc(kept, { log });
  const rpc: PaperRpc = multi;
  const stopReport = multi.startReporting();
  const maxRps = Math.min(...kept.map((k) => k.maxRps));
  const limiter = new PassThroughLimiter(); // each provider has its own RateLimiter inside MultiRpc
  const ringside = new RpcPriceSource({
    rpc, maxRps, limiter, log, launchProgramExists: network === "mainnet" ? () => multi.accountExists(LAUNCH_PROGRAM) : undefined, discoveryMs: num(env, "PAPER_DISCOVERY_MS", 60_000),
    fallbackSolUsd: env.PAPER_SOL_USD ? Number(env.PAPER_SOL_USD) : undefined, pythApiKey: env.PYTH_API_KEY || undefined, hermesUrl: env.HERMES_URL || undefined,
  });
  // Hyperliquid markets (PAPER_HYPERLIQUID, default on) are separate from Solana: they run on any NETWORK and do not need the RPC to be mainnet.
  const store = new PaperStore(social);
  const hooks: ExternalHooks = { store };
  const source = withHyperliquid(externalSource(ringside, rpc, limiter, env, detected, num(env, "PAPER_CRANK_MS", 5_000), log, exposedExternalPools(store), hooks), env, log);
  const cache = new PriceCache(source, { fullRefreshMs: num(env, "PAPER_FULL_REFRESH_MS", 60_000) });
  const cfg = paperConfigFromEnv(env);
  const capScale = capScaleFor(cfg.startUsdc ?? DEFAULT_CONFIG.startUsdc);
  const hlCfg = hlConfigFromEnv(env);
  // Token logos / descriptions / market cap (GeckoTerminal, mainnet tokens only) and Hyperliquid history backfill: display data, each switchable off.
  const tokenInfo = network === "mainnet" && env.PAPER_TOKEN_INFO !== "0" ? new TokenInfoService({ store, log }) : undefined;
  const hlBackfill = hlCfg.enabled && env.PAPER_HL_BACKFILL !== "0" ? { apiUrl: hlCfg.apiUrl, log } : undefined;
  const service = new PaperService({ store, tokenInfo, hlBackfill, cache, resolver: hooks.resolver, onTrade: hooks.ext ? (m) => hooks.ext!.touch(m) : undefined, config: { ...cfg, capMult, capScale }, network, log, rpcStatus: () => multi.status() });
  const stopCrank = service.startCrank(Math.max(1_000, num(env, "PAPER_CRANK_MS", 5_000)));
  const stop = () => { stopCrank(); stopReport(); service.flushHistory(); };
  log(`[paper] PAPER perps on (simulation only, no real money): ${network}, RPC ${kept.map((k, i) => `#${i + 1} ${hostOf(k.url)}`).join(", ")}, start ${Number(service.cfg.startUsdc / USDC)} paper USDC${capScale > 1 ? `, caps x${capScale} for the balance` : ""}${capMult > 1 ? `, x${capMult} devnet test` : ""}`);
  return { handler: createPaperHandler(service), service, stop };
}
