/**
 * Command line for the memecoin backtest, compiled with the rest of the backend (dist/paper/cli/memecoin-backtest-cli.js) so it runs inside the production container:
 *
 *   docker compose exec social node dist/paper/cli/memecoin-backtest-cli.js --in /data/backtest/memecoins.json --cap-mult 20 --report /data/backtest/bt-20x.md
 *
 * Pure and offline: it replays the fetched candles through the paper perps engine (../engine.ts, the same tiers and caps production uses; `--tier 3` is the paper
 * majors tier). `--help` lists the flags; modelling and limits are in the header of ../backtest.ts.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { STRATEGIES, EXTRA_STRATEGIES, defaultConfig, renderReport, runBacktest, syntheticDataset, type StrategyName } from "../backtest.js";
import { validateDataset } from "../memecoin-data.js";
import type { Io } from "./memecoin-fetch-cli.js";

export const BACKTEST_USAGE = `Usage: node dist/paper/cli/memecoin-backtest-cli.js (--in FILE | --synthetic N) [flags]

Replays memecoin minute candles through the paper perps engine and reports what the caps allow: position sizes, how often the band clamps or a market goes
reduce-only, liquidations and ADL, and LP vault PnL against simple trader strategies. Offline.

  --in FILE            data written by memecoin-fetch-cli (on the droplet: /data/backtest/memecoins.json)
  --synthetic N        instead: N generated pump-and-dump coins (smoke run; --hours H, default 72)
  --cap-mult M         multiplies every market's open-interest cap (default 1 = the real on-chain caps).
                       Production paper uses start balance / 500 = 20 at the default $10,000 start, so run 1 and 20.
  --report FILE        markdown report (default backtest-report.md); its folder is created. On the droplet: /data/backtest/bt-20x.md
  --sol-usd P          SOL/USD that sizes the caps (default: the SOL price the data was fetched at, else 150)
  --tier T             1 graduated pool (default), 2, or 3 = the paper majors tier (20x, 2.5% maintenance); engine.ts tier rules apply as in production
  --vault-usdc V       vault seed per coin (default 100000)
  --traders K          traders per strategy (default 3)    --trader-cash USD (50000)    --trader-budget USD (5000 notional per entry)
  --leverage L         (default 3; capped by the tier's maximum)
  --strategies a,b     of ${[...STRATEGIES, ...EXTRA_STRATEGIES].join(",")} (default: ${STRATEGIES.join(",")})
  --reserve-model m    sqrt (default) or flat      --seed S (default 1)
  --vol-risk on|off    the volatility risk overlay (volrisk.ts, docs/vol-risk.md): caps, leverage, fees and margins tighten when a coin moves fast (default on)
  --vol-funding on|off risk-scaled funding: the skew funding rate x the vol-risk level's multiplier (L1 x3, L2 x8, L3 x20), per-hour cap up to 1% (default on; needs --vol-risk on)
  --lp-cap-bps L[,H]   per-market LP exposure cap, bps of the vault: L at risk level 0-1, H at 2-3 (default 800,500; 0 = off; needs --vol-risk on)
  --pool-age m         auto (default: a pool whose first candle is after the data's first is new from there), fresh (all coins new at their first candle) or old
  --help               this text

Prints the per-coin table and totals to stdout and writes the markdown report. Exit code 2 if an engine invariant failed.`;

const KNOWN = ["in", "synthetic", "hours", "cap-mult", "sol-usd", "vault-usdc", "tier", "traders", "trader-cash", "trader-budget", "leverage", "strategies", "reserve-model", "seed", "report", "vol-risk", "pool-age", "vol-funding", "lp-cap-bps"];
const stdio: Io = { out: (s) => console.log(s), err: (s) => console.error(s) };

/** Returns the process exit code. */
export function runBacktestCli(argv: string[], io: Io = stdio): number {
  try {
    const f = new Map<string, string>();
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i];
      if (a === "--help" || a === "-h") { io.out(BACKTEST_USAGE); return 0; }
      if (!a.startsWith("--") || argv[i + 1] === undefined) throw new Error(`bad arguments near "${a}" (flags are --name value)`);
      f.set(a.slice(2), argv[++i]);
    }
    for (const k of f.keys()) if (!KNOWN.includes(k)) throw new Error(`unknown flag --${k}`);
    const num = (k: string, d: number) => { const v = Number(f.get(k) ?? d); if (!Number.isFinite(v) || v <= 0) throw new Error(`--${k} must be a positive number`); return v; };
    const cfg = defaultConfig();
    cfg.capMult = num("cap-mult", 1); cfg.vaultUsdc = num("vault-usdc", 100_000); cfg.tier = num("tier", 1);
    if (!Number.isInteger(cfg.tier) || cfg.tier > 3) throw new Error("--tier must be 1, 2 or 3 (3 = the paper majors tier)");
    cfg.tradersPerStrategy = num("traders", 3); cfg.traderCashUsd = num("trader-cash", 50_000); cfg.traderBudgetUsd = num("trader-budget", 5_000); cfg.leverage = num("leverage", 3); cfg.seed = num("seed", 1);
    const rm = f.get("reserve-model") ?? "sqrt";
    if (rm !== "sqrt" && rm !== "flat") throw new Error("--reserve-model must be sqrt or flat");
    cfg.reserveModel = rm;
    const vr = f.get("vol-risk") ?? "on";
    if (vr !== "on" && vr !== "off") throw new Error("--vol-risk must be on or off");
    cfg.volRisk = vr === "on";
    const vf = f.get("vol-funding") ?? "on";
    if (vf !== "on" && vf !== "off") throw new Error("--vol-funding must be on or off");
    cfg.volFunding = vf === "on";
    if (f.has("lp-cap-bps")) {
      const parts = f.get("lp-cap-bps")!.split(",").map((x) => Number(x.trim()));
      if (parts.length < 1 || parts.length > 2 || parts.some((x) => !Number.isInteger(x) || x < 0 || x > 10_000)) throw new Error("--lp-cap-bps must be whole bps, L or L,H (0 = off)");
      cfg.lpCap = { low: parts[0], high: parts[1] ?? parts[0] };
    }
    const pa = f.get("pool-age") ?? "auto";
    if (pa !== "auto" && pa !== "fresh" && pa !== "old") throw new Error("--pool-age must be auto, fresh or old");
    cfg.poolAge = pa;
    if (f.has("strategies")) {
      const s = f.get("strategies")!.split(",").map((x) => x.trim()) as StrategyName[];
      const bad = s.find((x) => ![...STRATEGIES, ...EXTRA_STRATEGIES].includes(x));
      if (bad) throw new Error(`unknown strategy "${bad}" (have ${STRATEGIES.join(", ")})`);
      cfg.strategies = s;
    }
    if (f.has("in") === f.has("synthetic")) throw new Error("give exactly one of --in FILE or --synthetic N");
    const ds = f.has("in") ? validateDataset(JSON.parse(readFileSync(f.get("in")!, "utf8"))) : syntheticDataset(Math.floor(num("synthetic", 20)), cfg.seed, num("hours", 72));
    if (f.has("sol-usd")) cfg.solUsd = num("sol-usd", 150);
    else if (f.has("in") && ds.solUsd && ds.solUsd > 0) { cfg.solUsd = ds.solUsd; io.err(`note: SOL/USD for the caps is $${ds.solUsd.toFixed(2)}, the price the data was fetched at (override with --sol-usd)`); }
    const { results, totals } = runBacktest(ds, cfg, (r, i) => io.err(`[${i + 1}/${ds.coins.length}] ${r.symbol} done`));
    const out = renderReport(results, totals, cfg);
    io.out(out.text);
    const path = f.get("report") ?? "backtest-report.md";
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, out.markdown);
    io.err(`\nreport written to ${path}`);
    if (!totals.allChecksPass) { io.err("ENGINE INVARIANT FAILED on at least one coin (see report)"); return 2; }
    return 0;
  } catch (e) { io.err(`memecoin-backtest: ${(e as Error).message}`); return 1; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = runBacktestCli(process.argv.slice(2));
