/**
 * Fetches real memecoin minute candles from the free GeckoTerminal public API (no key) into a JSON file for
 * scripts/memecoin-backtest.ts.
 *
 *   npx tsx scripts/memecoin-fetch.ts --pools 30 --hours 72 --out memecoins.json
 *
 * Flags:  --dex a,b      DEXes to list (default pumpswap,pump-fun)
 *         --pools N      how many pools in total (default 30)
 *         --hours H      history per pool, paged back from now (default 72)
 *         --mint a,b     fetch these base-token mints' pools instead of listing   (uses /tokens/{mint}/pools)
 *         --pool a,b     fetch these pool addresses instead of listing
 *         --out FILE     default memecoins.json
 *
 * !! NOT TESTED AGAINST THE LIVE API. This file was written in a build environment with no internet access. Field names follow
 * !! GeckoTerminal's documented v2 JSON:API shape (see src/paper/memecoin-data.ts, where the parsers live and are unit-tested
 * !! against a hand-written fixture). If the API changed, a DataError names the missing field. Only SOL-quoted pools are kept,
 * !! with candles requested as `currency=token` so prices are in SOL per token and need no SOL/USD series. The SOL reserve is
 * !! reserve_in_usd / 2 / the pool's quote-token USD price (the SOL side of a constant-product pool is half the pool's value).
 * !! The volume column is whatever the API returns for currency=token (quote-token units); the backtest does not use it.
 *
 * Rate limit: the free tier allows about 30 calls a minute; every call waits 2.1 s after the previous one and a 429 backs off and retries.
 */
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { fetchDataset, parseArgs } from "../src/paper/memecoin-fetch.js";

export * from "../src/paper/memecoin-fetch.js";

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const ds = await fetchDataset(o);
  writeFileSync(o.out, JSON.stringify(ds));
  console.error(`wrote ${ds.coins.length} coins to ${o.out}`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => { console.error(`memecoin-fetch: ${(e as Error).message}`); process.exit(1); });
