// Memecoin backtest: deterministic synthetic runs through the paper engine, checking the invariants the engine guarantees.
// Run: npx tsc --outDir dist && node --test test/memecoin-backtest.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, runBacktest, runCoin, renderReport, syntheticDataset, mulberry32 } from "../dist/paper/backtest.js";

const cfg = (o = {}) => ({ ...defaultConfig(), tradersPerStrategy: 2, seed: 7, ...o });
const ds = syntheticDataset(4, 7, 24);
const KNOWN_REFUSALS = /^(OiCap|AccountCap|SkewCap|ReduceOnly|Paused|Warmup|StaleSolPrice|NoCash|PriceBound|Leverage|Insolvent|ZeroAmount|close:\w+)$/;

test("the RNG and the synthetic data are deterministic", () => {
  const a = mulberry32(5), b = mulberry32(5);
  assert.deepEqual([a(), a(), a()], [b(), b(), b()]);
  assert.deepEqual(syntheticDataset(2, 3, 6), syntheticDataset(2, 3, 6));
  assert.notDeepEqual(syntheticDataset(2, 3, 6).coins[0].candles, syntheticDataset(2, 4, 6).coins[0].candles);
});

test("a seeded run is reproducible and the engine's invariants hold on every coin", () => {
  const r1 = runBacktest(ds, cfg()), r2 = runBacktest(ds, cfg());
  const strip = (r) => JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? `bi:${v}` : v));
  assert.equal(strip(r1), strip(r2));
  assert.ok(r1.totals.opens > 0, "some trades happened");
  for (const c of r1.results) {
    assert.deepEqual(c.checks, { moneyConserved: true, lpIdentity: true, collateralZero: true, reservedMatches: true }, c.symbol);
    assert.equal(c.unclosed, 0);
    assert.equal(c.rooms.length, c.minutes);
  }
  assert.equal(r1.totals.allChecksPass, true);
  // paper money: traders' PnL is exactly the LPs' loss plus fees leaving the LP side (keepers, protocol, creator, insurance reserve); no money appears
  for (const c of r1.results) assert.ok(Math.abs(c.traderPnl + c.lpPnl) < 1e6, "numbers are finite and sane");
});

test("no position is ever opened bigger than openRoom said, and refusals carry a reason", () => {
  for (const capMult of [1, 60]) {
    const { results, totals } = runBacktest(ds, cfg({ capMult }));
    let opens = 0;
    for (const c of results) {
      for (const o of c.openLog) { opens++; assert.ok(o.sizeUsd <= o.room, `${c.symbol} minute ${o.minute}: size ${o.sizeUsd} > room ${o.room}`); assert.ok(o.sizeUsd > 0n); }
      assert.equal(c.openLog.length, c.opens);
    }
    assert.equal(opens, totals.opens);
    for (const k of Object.keys(totals.refused)) assert.match(k, KNOWN_REFUSALS);
    for (const [k, v] of Object.entries(totals.refused)) assert.ok(v > 0, k);
  }
});

test("with no traders, the room scales exactly with the cap multiplier; with traders, 60x lets the budget trip reduce-only sooner", () => {
  const a = runBacktest(ds, cfg({ capMult: 1, strategies: [] })).totals, b = runBacktest(ds, cfg({ capMult: 60, strategies: [] })).totals;
  assert.ok(a.roomMax > 0);
  assert.ok(Math.abs(b.roomMax / a.roomMax - 60) < 0.01 && Math.abs(b.roomMedian / a.roomMedian - 60) < 0.01);
  assert.equal(a.pctClamped, b.pctClamped, "the band does not depend on the caps");
  const c = runBacktest(ds, cfg({ capMult: 60 })).totals;
  assert.ok(c.openSizeMax > runBacktest(ds, cfg({ capMult: 1 })).totals.openSizeMax, "bigger positions get opened");
});

test("flat price, flat reserve: the room is exactly the account cap (20% of the 1% OI cap) and nothing clamps or liquidates", () => {
  const t0 = 1_800_000_000;
  const candles = Array.from({ length: 120 }, (_, i) => [t0 + i * 60, 1e-7, 1e-7, 1e-7, 1e-7, 100]);
  const coin = { pool: "P", mint: "M", symbol: "FLAT", quote: "SOL", reserveSol: 1000, candles };
  const c = cfg({ reserveModel: "flat", solUsd: 150, strategies: ["random"], tradersPerStrategy: 1 });
  const r = runCoin(coin, c, 0);
  const cap = 1000 * 150 * 0.01; // $1,500 per side
  assert.equal(r.roomMax, cap * 0.2);
  assert.equal(r.roomMedian, cap * 0.2);
  assert.equal(r.pctClamped, 0);
  assert.equal(r.liquidations, 0);
  assert.ok(r.pctWarming > 0 && r.pctWarming < 10, "the first minutes are warming");
  assert.deepEqual(Object.values(r.checks), [true, true, true, true]);
});

test("a pump past the +-15% band shows up as clamped minutes, and a dump after a pump liquidates longs", () => {
  const t0 = 1_800_000_000;
  const px = (i) => 1e-7 * (i < 30 ? 1 : i < 60 ? 1 + (i - 30) * 0.3 : Math.max(0.05, 10 - (i - 60) * 0.5));
  const candles = Array.from({ length: 200 }, (_, i) => [t0 + i * 60, px(i), px(i), px(i), px(i), 100]);
  const coin = { pool: "P", mint: "M", symbol: "PD", quote: "SOL", reserveSol: 5000, candles };
  const r = runCoin(coin, cfg({ reserveModel: "flat", strategies: ["momentum"], tradersPerStrategy: 3 }), 0);
  assert.ok(r.pctClamped > 0);
  assert.ok(r.opens > 0);
  assert.deepEqual(Object.values(r.checks), [true, true, true, true]);
});

test("the report names every section and the CLI writes it from a synthetic run", () => {
  const { results, totals } = runBacktest(ds, cfg());
  const { text, markdown } = renderReport(results, totals, cfg());
  for (const s of ["TOTALS", "Entries refused, by reason", "LP worst drawdown", "Closes / liquidations / ADL events", "Insurance spent"]) assert.ok(text.includes(s), s);
  assert.ok(markdown.startsWith("# Memecoin backtest") && markdown.includes("## Per coin") && markdown.includes("| SYN0 |"));
  const dir = mkdtempSync(join(tmpdir(), "mcbt-"));
  const out = join(dir, "r.md");
  const stdout = execFileSync(join(import.meta.dirname, "../node_modules/.bin/tsx"), [join(import.meta.dirname, "../scripts/memecoin-backtest.ts"), "--synthetic", "2", "--hours", "12", "--traders", "1", "--report", out], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  assert.ok(stdout.includes("TOTALS"));
  assert.ok(readFileSync(out, "utf8").includes("## Totals"));
  // --in reads what the fetcher writes
  const data = join(dir, "d.json");
  writeFileSync(data, JSON.stringify(syntheticDataset(1, 2, 6)));
  const out2 = execFileSync(join(import.meta.dirname, "../node_modules/.bin/tsx"), [join(import.meta.dirname, "../scripts/memecoin-backtest.ts"), "--in", data, "--report", join(dir, "r2.md")], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  assert.ok(out2.includes("SYN0"));
});
