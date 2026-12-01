/**
 * Fetches real memecoin minute candles from GeckoTerminal's free public API (no key) into a JSON file for scripts/memecoin-backtest.ts. A thin wrapper: the code is
 * src/paper/cli/memecoin-fetch-cli.ts (compiled to dist/paper/cli/ and run inside the production container; see deploy/README.md), the logic src/paper/memecoin-fetch.ts.
 *
 *   npx tsx scripts/memecoin-fetch.ts --pools 30 --hours 72 --out memecoins.json      (--help lists the flags)
 */
import { pathToFileURL } from "node:url";
import { runFetchCli } from "../src/paper/cli/memecoin-fetch-cli.js";

export * from "../src/paper/memecoin-fetch.js";
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) runFetchCli(process.argv.slice(2)).then((c) => { process.exitCode = c; });
