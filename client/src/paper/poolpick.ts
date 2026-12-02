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

export function pickPools<T extends { pool: string; mint: string; symbol: string; volume24hUsd: number; liquidityUsd: number; trending?: boolean }>(all: readonly T[], o: { max: number; minVolumeUsd?: number; trendingFirst?: boolean }): T[] {
  const minVol = o.minVolumeUsd ?? 0;
  // trendingFirst: volumes within 10% of each other count as equal (the same log bucket), and among equals a trending pool ranks first.
  const bucket = (v: number) => (v > 0 ? Math.floor(Math.log(v) / Math.log(1.1)) : -1);
  const sorted = [...all].sort((a, b) => (o.trendingFirst ? bucket(b.volume24hUsd) - bucket(a.volume24hUsd) || Number(!!b.trending) - Number(!!a.trending) : 0) || b.volume24hUsd - a.volume24hUsd || b.liquidityUsd - a.liquidityUsd);
  const seenMint = new Set<string>(), seenPool = new Set<string>(), seenSym = new Set<string>(), out: T[] = [];
  for (const p of sorted) {
    if (out.length >= o.max) break;
    if (p.volume24hUsd < minVol) continue;
    if (!isMemecoinCandidate(p.mint, p.symbol)) continue; // staked SOL, stablecoins, wrapped majors
    const sym = p.symbol.toUpperCase();
    if (seenMint.has(p.mint) || seenPool.has(p.pool) || seenSym.has(sym)) continue;
    seenMint.add(p.mint); seenPool.add(p.pool); seenSym.add(sym); out.push(p);
  }
  return out;
}
