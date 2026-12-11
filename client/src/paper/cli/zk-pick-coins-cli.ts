/**
 * Lists the memecoins worth a ZK devnet market, from the paper service's public `GET /paper/markets` (anonymous view; public fields only):
 *
 *   docker compose exec social node dist/paper/cli/zk-pick-coins-cli.js --top 10 [--url http://social:8791]
 *
 * Hyperliquid markets and rows without a positive 24 h volume and liquidity are left out; the rest rank by 24 h volume x liquidity.
 * The public view has no pool age, so the column shows "n/a" when the row carries none (`poolAgeMin`).
 */
import { pathToFileURL } from "node:url";
import type { Io } from "./memecoin-fetch-cli.js";

export interface PickRow { mint: string; symbol?: string; liquidityUsd?: number | null; volume24hUsd?: number | null; hyperliquid?: boolean; poolAgeMin?: number | null }
const pos = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;

export function pickCoins<T extends PickRow>(rows: readonly T[], top: number): T[] {
  return rows.filter((r) => r && typeof r.mint === "string" && !r.hyperliquid && pos(r.volume24hUsd) && pos(r.liquidityUsd))
    .sort((a, b) => (b.volume24hUsd as number) * (b.liquidityUsd as number) - (a.volume24hUsd as number) * (a.liquidityUsd as number))
    .slice(0, top);
}

type Http = (url: string) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;
const stdio: Io = { out: (s) => console.log(s), err: (s) => console.error(s) };
export const PICK_USAGE = "Usage: node dist/paper/cli/zk-pick-coins-cli.js [--top 10] [--url http://social:8791]  (default url: ZK_PAPER_URL or http://social:8791)";
const usd = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;
const age = (m: number | null | undefined) => (typeof m === "number" && Number.isFinite(m) ? (m < 120 ? `${Math.round(m)}m` : m < 2880 ? `${(m / 60).toFixed(1)}h` : `${(m / 1440).toFixed(1)}d`) : "n/a");

export async function runPickCli(argv: string[], io: Io = stdio, http: Http = (u) => fetch(u, { signal: AbortSignal.timeout(10_000) })): Promise<number> {
  try {
    const f = new Map<string, string>();
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i];
      if (a === "--help" || a === "-h") { io.out(PICK_USAGE); return 0; }
      if (!a.startsWith("--") || argv[i + 1] === undefined || !["top", "url"].includes(a.slice(2))) throw new Error(`bad arguments near "${a}"\n${PICK_USAGE}`);
      f.set(a.slice(2), argv[++i]);
    }
    const top = Number(f.get("top") ?? 10);
    if (!Number.isInteger(top) || top < 1 || top > 200) throw new Error("--top must be an integer 1-200");
    const base = (f.get("url") ?? process.env.ZK_PAPER_URL?.trim() ?? "http://social:8791").replace(/\/+$/, "");
    const res = await http(`${base}/paper/markets?limit=500`);
    if (!res.ok) throw new Error(`paper markets answered ${res.status}`);
    const body = (await res.json()) as { markets?: unknown };
    if (!body || !Array.isArray(body.markets)) throw new Error("paper markets: no markets array");
    const picked = pickCoins(body.markets as PickRow[], top);
    io.out("rank  symbol        liquidity       volume24h  pool age  mint");
    picked.forEach((r, i) => io.out(`${String(i + 1).padStart(4)}  ${String(r.symbol ?? "?").slice(0, 12).padEnd(12)}  ${usd(r.liquidityUsd as number).padStart(12)}  ${usd(r.volume24hUsd as number).padStart(14)}  ${age(r.poolAgeMin).padStart(8)}  ${r.mint}`));
    if (!picked.length) io.err("no memecoin rows with volume and liquidity");
    return 0;
  } catch (e) { io.err(`zk-pick-coins: ${(e as Error).message}`); return 1; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) runPickCli(process.argv.slice(2)).then((c) => { process.exitCode = c; });
