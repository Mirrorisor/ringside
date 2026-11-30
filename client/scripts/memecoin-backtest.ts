/**
 * Replays memecoin price history through the paper perps engine (client/src/paper/engine.ts) and reports what the caps allow.
 *
 *   npx tsx scripts/memecoin-fetch.ts --pools 30 --hours 72 --out memecoins.json      (needs internet; run it once)
 *   npx tsx scripts/memecoin-backtest.ts --in memecoins.json --cap-mult 1 --report backtest-report.md
 *   npx tsx scripts/memecoin-backtest.ts --synthetic 20                                (offline smoke run on generated pump-and-dump data)
 *
 * Flags: --in FILE | --synthetic N   data source (synthetic: also --hours, default 72)
 *        --cap-mult M (1)  --sol-usd P (150)  --vault-usdc V (100000, per coin)  --tier T (1)
 *        --traders K (3 per strategy)  --trader-cash USD (50000)  --trader-budget USD (5000 notional per entry)  --leverage L (3)
 *        --strategies momentum,dip,shorter,random  --reserve-model sqrt|flat  --seed S (1)  --report FILE (backtest-report.md)
 * Modelling details and limits are in the header of src/paper/backtest.ts.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { STRATEGIES, defaultConfig, renderReport, runBacktest, syntheticDataset, type StrategyName } from "../src/paper/backtest.js";
import { validateDataset } from "../src/paper/memecoin-data.js";

function main() {
  const f = new Map<string, string>();
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i += 2) {
    if (!a[i].startsWith("--") || a[i + 1] === undefined) throw new Error(`bad arguments near "${a[i]}" (flags are --name value)`);
    f.set(a[i].slice(2), a[i + 1]);
  }
  const known = ["in", "synthetic", "hours", "cap-mult", "sol-usd", "vault-usdc", "tier", "traders", "trader-cash", "trader-budget", "leverage", "strategies", "reserve-model", "seed", "report"];
  for (const k of f.keys()) if (!known.includes(k)) throw new Error(`unknown flag --${k}`);
  const num = (k: string, d: number) => { const v = Number(f.get(k) ?? d); if (!Number.isFinite(v) || v <= 0) throw new Error(`--${k} must be a positive number`); return v; };
  const cfg = defaultConfig();
  cfg.capMult = num("cap-mult", 1); cfg.solUsd = num("sol-usd", 150); cfg.vaultUsdc = num("vault-usdc", 100_000); cfg.tier = num("tier", 1);
  cfg.tradersPerStrategy = num("traders", 3); cfg.traderCashUsd = num("trader-cash", 50_000); cfg.traderBudgetUsd = num("trader-budget", 5_000); cfg.leverage = num("leverage", 3); cfg.seed = num("seed", 1);
  const rm = f.get("reserve-model") ?? "sqrt";
  if (rm !== "sqrt" && rm !== "flat") throw new Error("--reserve-model must be sqrt or flat");
  cfg.reserveModel = rm;
  if (f.has("strategies")) {
    const s = f.get("strategies")!.split(",").map((x) => x.trim()) as StrategyName[];
    const bad = s.find((x) => !STRATEGIES.includes(x));
    if (bad) throw new Error(`unknown strategy "${bad}" (have ${STRATEGIES.join(", ")})`);
    cfg.strategies = s;
  }
  if (f.has("in") === f.has("synthetic")) throw new Error("give exactly one of --in FILE or --synthetic N");
  const ds = f.has("in") ? validateDataset(JSON.parse(readFileSync(f.get("in")!, "utf8"))) : syntheticDataset(Math.floor(num("synthetic", 20)), cfg.seed, num("hours", 72));
  if (f.has("in") && ds.solUsd && !f.has("sol-usd")) console.error(`note: the data was fetched at SOL = $${ds.solUsd.toFixed(2)}; --sol-usd is ${cfg.solUsd} (it sizes the caps; pass --sol-usd ${ds.solUsd.toFixed(0)} to match)`);
  const { results, totals } = runBacktest(ds, cfg, (r, i) => console.error(`[${i + 1}/${ds.coins.length}] ${r.symbol} done`));
  const out = renderReport(results, totals, cfg);
  console.log(out.text);
  const path = f.get("report") ?? "backtest-report.md";
  writeFileSync(path, out.markdown);
  console.error(`\nreport written to ${path}`);
  if (!totals.allChecksPass) { console.error("ENGINE INVARIANT FAILED on at least one coin (see report)"); process.exitCode = 2; }
}
try { main(); } catch (e) { console.error(`memecoin-backtest: ${(e as Error).message}`); process.exit(1); }
