/**
 * Which discovered external pools become paper markets: pure, dependency-free, shared by production discovery (external.ts `discoverExternalPools`) and the memecoin
 * backtest's fetcher (memecoin-fetch.ts), so the backtest studies the same selection production makes.
 */

/** The GeckoTerminal dex ids production discovery lists, in order: PumpSwap and Raydium (venues "pumpswap" and "raydium-cpswap"). */
export const PRODUCTION_DEXES: readonly string[] = ["pumpswap", "raydium"];

/**
 * Which discovered pools become markets. Real trading first: most 24h volume first (GeckoTerminal's default order is by trade count, which bots and
 * copycats inflate). One market per SYMBOL: copycat tokens reuse a popular ticker, and the one with the most volume is almost always the real one.
 * Also one per mint and per pool; pools under `minVolumeUsd` are dropped. Shared with the memecoin backtest's fetcher (memecoin-fetch.ts), so the backtest
 * studies the same selection production makes.
 */
/**
 * Not memecoins: staked-SOL tokens (their price just tracks SOL), stablecoins and wrapped majors. Discovery skips them so they never take a memecoin
 * slot. Matched by mint (the well-known ones) and by exact ticker (case-insensitive) as a backstop for copies and lesser-known LSTs.
 */
export const NOT_MEMECOIN_MINTS = new Set([
  "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn", // JitoSOL
  "mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So", // mSOL
  "bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1", // bSOL
  "jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v", // JupSOL
  "5oVNBeEEQvYi1cX3ir8Dx5n1P7pdxydbGF2X4TxVusJm", // INF
  "7dHbWXmci3dT8UFYWYZweBLXgycu7Y3iL6trKn1Y7ARj", // stSOL
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
  "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo", // PYUSD
]);
export const NOT_MEMECOIN_SYMBOLS = /^(\$)?(jitosol|msol|bsol|jupsol|inf|stsol|hsol|jsol|dsol|vsol|bonksol|picosol|lst|bnsol|hubsol|laine(sol)?|compasssol|strongsol|edgesol|usdc|usdt|pyusd|usd1|usds|usde|susde|fdusd|dai|eurc|usdg|wbtc|cbbtc|zbtc|tbtc|weth|eth|wsol|sol)$/i;
export const isMemecoinCandidate = (mint: string, symbol: string): boolean => !NOT_MEMECOIN_MINTS.has(mint) && !NOT_MEMECOIN_SYMBOLS.test(symbol.trim());

/**
 * LISTING SANITY (docs/delisting.md): what a pool must look like to be admitted, from GeckoTerminal's figures. Every check applies ONLY when its figure is known (a missing
 * figure is never held against a pool; the on-chain checks in external.ts do not depend on GeckoTerminal). Defaults; `PAPER_EXTERNAL_MIN_POOL_AGE_HOURS`, `PAPER_EXTERNAL_MAX_TURNOVER`,
 * `PAPER_EXTERNAL_MAX_DROP_PCT` override them.
 */
export interface ListingRules {
  /** A pool younger than this is not admitted (pump-and-dump launches), by pool_created_at. */ minAgeMs: number;
  /** 24 h volume / liquidity (USD) above this is wash trading or a pump-and-dump with no real depth. */ maxTurnover: number;
  /** A 24 h price fall of more than this many percent is a rug or a crash: not admitted. */ maxDropPct: number;
  /** TRADING-ACTIVITY checks (honeypot / wash-trading signatures): they only judge a pool with at least this many trades in 24 h (fewer proves nothing). 0 = all four off. */ activityMinTrades: number;
  /** Fewer unique wallets than this made all those trades: a handful of wallets are printing the volume. 0 = off. */ minTraders: number;
  /** Fewer SELLING wallets than this percent of the BUYING wallets: people buy but (almost) nobody can or does sell, the honeypot signature. 0 = off. */ minSellerPct: number;
  /** More buy trades than this many times the sell trades (no sells at all counts as infinite): one-sided flow. 0 = off. */ maxBuySellRatio: number;
  /** More trades per unique wallet than this: bots churning the same few wallets. 0 = off. */ maxTradesPerTrader: number;
  /** 1 = refuse a token that reuses the name or ticker of a well-known one under a different mint (a copycat). */ blockImpersonators: number;
}
export const LISTING_RULES: ListingRules = { minAgeMs: 3 * 3_600_000, maxTurnover: 100, maxDropPct: 80, activityMinTrades: 100, minTraders: 25, minSellerPct: 5, maxBuySellRatio: 10, maxTradesPerTrader: 50, blockImpersonators: 1 };
/** GeckoTerminal's 24 h `transactions.h24` for a pool (all counts; `traders` = unique wallets that traded). */
export interface Tx24 { buys: number; sells: number; buyers: number; sellers: number; traders: number }
/** `transactions.h24` of a GeckoTerminal pool entry's attributes, or undefined when it is missing or not numbers. `unique_traders` is the wallets that traded (a buyer and seller counted once). */
export function readTx24(a: Record<string, unknown>): Tx24 | undefined {
  const t = (a.transactions as { h24?: Record<string, unknown> } | undefined)?.h24;
  if (!t || typeof t !== "object") return undefined;
  const n = (v: unknown) => (typeof v === "number" || typeof v === "string") && v !== "" && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : NaN;
  const buys = n(t.buys), sells = n(t.sells), buyers = n(t.buyers), sellers = n(t.sellers), traders = n(t.unique_traders);
  if (!Number.isFinite(buys) || !Number.isFinite(sells) || !Number.isFinite(buyers) || !Number.isFinite(sellers)) return undefined;
  return { buys, sells, buyers, sellers, traders: Number.isFinite(traders) ? traders : 0 };
}
/**
 * Well-known tokens whose ticker or name scam tokens reuse (matched on the ticker or name with case, `$` and punctuation removed). A token with one of these
 * identities under any OTHER mint is a copycat. Mints checked against GeckoTerminal on 3 Dec 2026. Deliberately short: a long list needs an outside feed (docs/token-safety.md).
 */
export const KNOWN_TOKENS: readonly { ids: readonly string[]; mint: string }[] = [
  { ids: ["sol", "wsol", "solana", "wrappedsol"], mint: "So11111111111111111111111111111111111111112" },
  { ids: ["usdc", "usdcoin"], mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" },
  { ids: ["usdt", "tether", "tetherusd"], mint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB" },
  { ids: ["bonk"], mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263" },
  { ids: ["wif", "dogwifhat", "dogwifhatwif"], mint: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm" },
  { ids: ["jup", "jupiter"], mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN" },
  { ids: ["jto", "jito"], mint: "jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL" },
  { ids: ["pyth", "pythnetwork"], mint: "HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3" },
  { ids: ["ray", "raydium"], mint: "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R" },
  { ids: ["orca"], mint: "orcaEKTdK7LKz57vaAYr9QeNsVEPfiu6QeMU1kektZE" },
  { ids: ["popcat"], mint: "7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr" },
  { ids: ["mew", "catinadogsworld"], mint: "MEW1gQWJ3nEXg2qgERiKu7FAFj79PHvQVREQUzScPP5" },
  { ids: ["trump", "officialtrump"], mint: "6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN" },
  { ids: ["fartcoin"], mint: "9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump" },
  { ids: ["pengu", "pudgypenguins"], mint: "2zMMhcVQEXDtdE6vsFS7S7D5oUodfJHE8vd1gnBouauv" },
];
const idOf = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
/** The well-known token whose ticker or name `symbol` / `name` reuses under another mint (null: none, or it is that very mint). */
export function impersonates(mint: string, symbol: string, name: string): string | null {
  const ids = [idOf(symbol), idOf(name)].filter(Boolean);
  for (const k of KNOWN_TOKENS) if (k.mint !== mint && ids.some((i) => k.ids.includes(i))) return k.ids[0].toUpperCase();
  return null;
}
/** Why a pool must not be listed (null: it may be). */
export function listingProblem(c: { createdMs?: number; volume24hUsd?: number; liquidityUsd?: number; priceChange24hPct?: number; tx24?: Tx24; mint?: string; symbol?: string; name?: string }, rules: ListingRules, nowMs: number): string | null {
  if (rules.blockImpersonators > 0 && c.mint && (c.symbol || c.name)) { const k = impersonates(c.mint, c.symbol ?? "", c.name ?? ""); if (k) return `impersonator: reuses the name of ${k} under a different mint`; }
  if (rules.minAgeMs > 0 && c.createdMs !== undefined && nowMs - c.createdMs < rules.minAgeMs) return `too_new: the pool is ${Math.max(0, Math.round((nowMs - c.createdMs) / 60_000))} min old, the minimum is ${Math.round(rules.minAgeMs / 60_000)} min`;
  const liq = c.liquidityUsd ?? 0, vol = c.volume24hUsd ?? 0;
  if (rules.maxTurnover > 0 && liq > 0 && vol / liq > rules.maxTurnover) return `suspicious_volume: 24 h volume is ${Math.round(vol / liq)}x the pool's liquidity (max ${rules.maxTurnover}x)`;
  if (rules.maxDropPct > 0 && c.priceChange24hPct !== undefined && c.priceChange24hPct <= -rules.maxDropPct) return `crashed: price down ${Math.abs(Math.round(c.priceChange24hPct))}% in 24 h (max ${rules.maxDropPct}%)`;
  const t = c.tx24;
  if (t && rules.activityMinTrades > 0 && t.buys + t.sells >= rules.activityMinTrades) {
    const trades = t.buys + t.sells;
    if (rules.minSellerPct > 0 && t.buyers >= 20 && t.sellers * 100 < t.buyers * rules.minSellerPct) return `honeypot_signature: ${t.buyers} wallets bought but only ${t.sellers} sold (under ${rules.minSellerPct}%), people may not be able to sell`;
    if (rules.maxBuySellRatio > 0 && t.buys > t.sells * rules.maxBuySellRatio) return `one_sided_flow: ${t.buys} buys against ${t.sells} sells (max ${rules.maxBuySellRatio}x)`;
    if (rules.minTraders > 0 && t.traders > 0 && t.traders < rules.minTraders) return `few_traders: only ${t.traders} wallets made ${trades} trades in 24 h (min ${rules.minTraders})`;
    if (rules.maxTradesPerTrader > 0 && t.traders > 0 && trades / t.traders > rules.maxTradesPerTrader) return `wash_trading: ${Math.round(trades / t.traders)} trades per wallet (max ${rules.maxTradesPerTrader})`;
  }
  return null;
}

export function pickPools<T extends { pool: string; mint: string; symbol: string; volume24hUsd: number; liquidityUsd: number; trending?: boolean; createdMs?: number; priceChange24hPct?: number; tx24?: Tx24; name?: string }>(all: readonly T[], o: { max: number; minVolumeUsd?: number; trendingFirst?: boolean; rules?: ListingRules; nowMs?: number }): T[] {
  const minVol = o.minVolumeUsd ?? 0;
  // trendingFirst: volumes within 10% of each other count as equal (the same log bucket), and among equals a trending pool ranks first.
  const bucket = (v: number) => (v > 0 ? Math.floor(Math.log(v) / Math.log(1.1)) : -1);
  const sorted = [...all].sort((a, b) => (o.trendingFirst ? bucket(b.volume24hUsd) - bucket(a.volume24hUsd) || Number(!!b.trending) - Number(!!a.trending) : 0) || b.volume24hUsd - a.volume24hUsd || b.liquidityUsd - a.liquidityUsd);
  const seenMint = new Set<string>(), seenPool = new Set<string>(), seenSym = new Set<string>(), out: T[] = [];
  for (const p of sorted) {
    if (out.length >= o.max) break;
    if (p.volume24hUsd < minVol) continue;
    if (o.rules && listingProblem(p, o.rules, o.nowMs ?? Date.now())) continue; // too new, wash volume, crashed
    if (!isMemecoinCandidate(p.mint, p.symbol)) continue; // staked SOL, stablecoins, wrapped majors
    const sym = p.symbol.toUpperCase();
    if (seenMint.has(p.mint) || seenPool.has(p.pool) || seenSym.has(sym)) continue;
    seenMint.add(p.mint); seenPool.add(p.pool); seenSym.add(sym); out.push(p);
  }
  return out;
}
