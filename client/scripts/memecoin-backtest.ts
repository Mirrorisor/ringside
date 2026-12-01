/**
 * Replays memecoin price history through the paper perps engine and reports what the caps allow. A thin wrapper: the code is src/paper/cli/memecoin-backtest-cli.ts
 * (compiled to dist/paper/cli/ and run inside the production container; see deploy/README.md), the modelling is described in src/paper/backtest.ts.
 *
 *   npx tsx scripts/memecoin-fetch.ts --pools 30 --hours 72 --out memecoins.json      (needs internet; run it once)
 *   npx tsx scripts/memecoin-backtest.ts --in memecoins.json --cap-mult 1 --report backtest-report.md
 *   npx tsx scripts/memecoin-backtest.ts --synthetic 20                                (offline smoke run on generated pump-and-dump data)
 * `--help` lists the flags.
 */
import { runBacktestCli } from "../src/paper/cli/memecoin-backtest-cli.js";

process.exitCode = runBacktestCli(process.argv.slice(2));
