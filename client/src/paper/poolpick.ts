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
export function pickPools<T extends { pool: string; mint: string; symbol: string; volume24hUsd: number; liquidityUsd: number; trending?: boolean }>(all: readonly T[], o: { max: number; minVolumeUsd?: number; trendingFirst?: boolean }): T[] {
  const minVol = o.minVolumeUsd ?? 0;
  // trendingFirst: volumes within 10% of each other count as equal (the same log bucket), and among equals a trending pool ranks first.
  const bucket = (v: number) => (v > 0 ? Math.floor(Math.log(v) / Math.log(1.1)) : -1);
  const sorted = [...all].sort((a, b) => (o.trendingFirst ? bucket(b.volume24hUsd) - bucket(a.volume24hUsd) || Number(!!b.trending) - Number(!!a.trending) : 0) || b.volume24hUsd - a.volume24hUsd || b.liquidityUsd - a.liquidityUsd);
  const seenMint = new Set<string>(), seenPool = new Set<string>(), seenSym = new Set<string>(), out: T[] = [];
  for (const p of sorted) {
    if (out.length >= o.max) break;
    if (p.volume24hUsd < minVol) continue;
    const sym = p.symbol.toUpperCase();
    if (seenMint.has(p.mint) || seenPool.has(p.pool) || seenSym.has(sym)) continue;
    seenMint.add(p.mint); seenPool.add(p.pool); seenSym.add(sym); out.push(p);
  }
  return out;
}
