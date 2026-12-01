/**
 * Command line for the memecoin fetcher, compiled with the rest of the backend (dist/paper/cli/memecoin-fetch-cli.js) so it runs inside the production
 * container, which has internet but only the compiled dist:
 *
 *   docker compose exec social node dist/paper/cli/memecoin-fetch-cli.js --pools 30 --hours 72 --out /data/backtest/memecoins.json
 *
 * Needs no environment variables, database or secrets; it only reads GeckoTerminal's public API. `--help` lists the flags. The logic (and the tests) are in ../memecoin-fetch.ts.
 */
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { FETCH_USAGE, fetchDataset, parseArgs, type Http } from "../memecoin-fetch.js";

export interface Io { out: (s: string) => void; err: (s: string) => void }
const stdio: Io = { out: (s) => console.log(s), err: (s) => console.error(s) };

/** Returns the process exit code. `http` is injectable for tests. */
export async function runFetchCli(argv: string[], io: Io = stdio, http?: Http): Promise<number> {
  let o;
  try { o = parseArgs(argv); } catch (e) { io.err(`memecoin-fetch: ${(e as Error).message}\n\n${FETCH_USAGE}`); return 1; }
  if (o.help) { io.out(FETCH_USAGE); return 0; }
  try {
    const ds = await fetchDataset(o, http ? { ...http, log: http.log ?? io.err } : { fetchFn: fetch, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), log: io.err });
    mkdirSync(dirname(o.out), { recursive: true });
    const tmp = `${o.out}.tmp`;
    writeFileSync(tmp, JSON.stringify(ds));
    renameSync(tmp, o.out); // a half-written file never replaces a good one
    io.err(`wrote ${ds.coins.length} coins to ${o.out}${ds.solUsd ? ` (SOL was $${ds.solUsd.toFixed(2)})` : ""}`);
    return 0;
  } catch (e) { io.err(`memecoin-fetch: ${(e as Error).message}`); return 1; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) runFetchCli(process.argv.slice(2)).then((c) => { process.exitCode = c; });
