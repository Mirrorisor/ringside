/**
 * Calibrates the ZK pilot's per-coin range widths, maintenance margin and grace from the backtest candles (the file memecoin-fetch-cli writes):
 *
 *   docker compose exec social node dist/paper/cli/zk-calibrate-cli.js --in /data/backtest/memecoins.json [--mints A,B] > calib.txt
 *
 * For each coin and candidate (maintenance bps x range width x grace slots) it opens a position at the maximum leverage the circuit allows
 * (`openLeverageCap`: the open circuit's own check, both sides, memecoin tier params) at every window start, centred on the 5-minute TWAP mark, and walks forward a minute at a time. The mark is the 5-minute
 * TWAP of the closes (the TWAP lag is 300 s); a forfeit fires once the TWAP has been outside the range for at least the grace (slots x 0.4 s). A window
 * is counted when equity at the raw candle price (the low for a long, the high for a short, so a gap inside the minute counts) goes below zero before
 * that forfeit fires; long and short are tested separately and a window counts if either side is hit. Prices are SOL per token; only ratios matter.
 * Simplifications: gaps (minutes without a trade) carry the last close forward; funding is zero; the check at a minute precedes that minute's forfeit.
 *
 * Output: a table, then one JSON line per coin, `{"mint", "params": {maintBps, rangeWidthsBps, graceSlots, maxLev} | null}`, usable as `--params-file`
 * for scripts/zk-devnet-init.mjs. params is accepted as is by --params-file (maxLev is a whole number >= 1: the circuit's fractional cap is floored, which is only more conservative); it is null
 * (with a `reason`) for a coin with no history or no candidate within the target share and at least 1x leverage: too volatile for the pilot, pick another coin.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { openLeverageCap } from "../../zk/math.js";
import { MEMECOIN_PARAMS as MP } from "../../zk/pilot-params.js";
import { validateDataset, type CoinData } from "../memecoin-data.js";
import type { Io } from "./memecoin-fetch-cli.js";

export const MAINTS = [1000, 1500] as const;
export const GRACES = [150, 300] as const;
export const DEFAULT_GRID = [1000, 1500, 2000, 2500, 3000, 4000, 5000] as const;
export const SLOT_SECS = 0.4;
export const TWAP_MIN = 5; // 300 s
export const MAX_LEV = 3;
export const TARGET_SHARE = 0.005;

/** The leverage the open circuit accepts at this width and maintenance margin on a memecoin market (band, fees, tiers and funding headroom of MEMECOIN_PARAMS; the mark scale does not matter). */
export const circuitCap = (width: number, side: "long" | "short", maint: number): number =>
  openLeverageCap({ side: side === "long" ? 0 : 1, mark: 100n * 2n ** 64n, bandBps: MP.bandBps, widthBps: width, C: MP.tiers[0] - MP.openFee, Fmax: (MP.maxRatePerHour * MP.rangeLifetimeSecs) / 3600n, maintBps: maint, maxLev: MAX_LEV, maxNotional: MP.maxNotional });

export interface CalibOpts { windowMin?: number; stepMin?: number; grid?: readonly number[]; target?: number }
export interface CalibRow { maintBps: number; widthBps: number; graceSlots: number; maxLev: number; windows: number; hits: number; share: number }
export interface Suggestion { maintBps: number; rangeWidthsBps: number[]; graceSlots: number; maxLev: number }

type Minute = { close: number; low: number; high: number };

/** One entry per minute from the first to the last candle; a minute without a candle repeats the last close. */
function minuteSeries(coin: CoinData): Minute[] {
  const out: Minute[] = [];
  const c = coin.candles;
  if (!c.length) return out;
  const t0 = c[0][0];
  let last = c[0][4], j = 0;
  const n = Math.floor((c[c.length - 1][0] - t0) / 60) + 1;
  for (let i = 0; i < n; i++) {
    const t = t0 + i * 60;
    while (j < c.length && c[j][0] < t) j++;
    if (j < c.length && c[j][0] === t) { out.push({ close: c[j][4], low: c[j][3], high: c[j][2] }); last = c[j][4]; j++; }
    else out.push({ close: last, low: last, high: last });
  }
  return out;
}

/** Share of windows (start every `step` minutes, `win` minutes long) in which a max-leverage position goes underwater before its forfeit could fire. */
function simulate(m: Minute[], twap: number[], width: number, maint: number, graceSlots: number, win: number, step: number): { windows: number; hits: number; maxLev: number } {
  const w = width / 10_000, graceMin = (graceSlots * SLOT_SECS) / 60;
  const lev = { long: circuitCap(width, "long", maint), short: circuitCap(width, "short", maint) };
  const sides = (["long", "short"] as const).filter((s) => lev[s] > 0);
  let windows = 0, hits = 0;
  for (let s = TWAP_MIN - 1; s + 1 < m.length; s += step) {
    const E = twap[s], lo = E * (1 - w), hi = E * (1 + w), end = Math.min(s + win, m.length - 1);
    windows++;
    const hit = sides.some((side) => {
      let outSince = -1;
      for (let k = s + 1; k <= end; k++) {
        const raw = side === "long" ? m[k].low : m[k].high;
        const eq = 1 + (side === "long" ? 1 : -1) * lev[side] * (raw / E - 1);
        if (eq < 0) return true;
        if (twap[k] < lo || twap[k] > hi) { if (outSince < 0) outSince = k; if (k - outSince >= graceMin) return false; } else outSince = -1;
      }
      return false;
    });
    if (hit) hits++;
  }
  return { windows, hits, maxLev: Math.min(lev.long, lev.short) };
}

export function calibrateCoin(coin: CoinData, o: CalibOpts = {}): { rows: CalibRow[]; suggestion: Suggestion | null } {
  const win = o.windowMin ?? 1440, step = o.stepMin ?? 60, grid = [...(o.grid ?? DEFAULT_GRID)].sort((a, b) => a - b), target = o.target ?? TARGET_SHARE;
  const m = minuteSeries(coin);
  const twap = m.map((_, i) => { let s = 0, n = 0; for (let k = Math.max(0, i - TWAP_MIN + 1); k <= i; k++) { s += m[k].close; n++; } return s / n; });
  const rows: CalibRow[] = [];
  for (const maintBps of MAINTS) for (const graceSlots of GRACES) for (const widthBps of grid) {
    const r = simulate(m, twap, widthBps, maintBps, graceSlots, win, step);
    rows.push({ maintBps, widthBps, graceSlots, maxLev: r.maxLev, windows: r.windows, hits: r.hits, share: r.windows ? r.hits / r.windows : 1 });
  }
  const usable = (r: CalibRow) => r.windows > 0 && Math.floor(r.maxLev) >= 1 && r.share <= target; // on chain maxLev is an integer >= 1
  const ok = rows.filter(usable);
  ok.sort((a, b) => b.maxLev - a.maxLev || a.widthBps - b.widthBps || a.maintBps - b.maintBps || a.graceSlots - b.graceSlots);
  const best = ok[0];
  if (!best) return { rows, suggestion: null };
  // Three widths: the chosen one and the next two passing widths at the same maintenance and grace; if fewer pass, the next wider grid widths fill up.
  const same = rows.filter((r) => r.maintBps === best.maintBps && r.graceSlots === best.graceSlots && r.widthBps >= best.widthBps);
  const widths = [...same.filter(usable), ...same.filter((r) => !usable(r))].map((r) => r.widthBps);
  const pick = [...new Set(widths)].slice(0, 3).sort((a, b) => a - b);
  if (pick.length < 3) return { rows, suggestion: null };
  return { rows, suggestion: { maintBps: best.maintBps, rangeWidthsBps: pick, graceSlots: best.graceSlots, maxLev: Math.floor(best.maxLev) } };
}

export const CALIBRATE_USAGE = `Usage: node dist/paper/cli/zk-calibrate-cli.js [--in FILE] [--mints A,B] [--window-min 1440] [--step-min 60] [--target 0.005]

Per coin and candidate (maintenance 1000/1500 bps, range width, grace 150/300 slots, TWAP lag 300 s): the share of windows where a position at the maximum
allowed leverage goes below zero equity before a forfeit could fire. Suggests the most permissive candidate within the target (higher leverage, then narrower
width). Prints a table, then one JSON line per coin usable as --params-file for scripts/zk-devnet-init.mjs.
  --in FILE       backtest data (default /data/backtest/memecoins.json)
  --mints A,B     coins to calibrate (default: every coin in the file); a mint not in the data is reported "no history, default tier"`;

const KNOWN = ["in", "mints", "window-min", "step-min", "target"];
const stdio: Io = { out: (s) => console.log(s), err: (s) => console.error(s) };

export function runCalibrateCli(argv: string[], io: Io = stdio): number {
  try {
    const f = new Map<string, string>();
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i];
      if (a === "--help" || a === "-h") { io.out(CALIBRATE_USAGE); return 0; }
      if (!a.startsWith("--") || argv[i + 1] === undefined) throw new Error(`bad arguments near "${a}" (flags are --name value)`);
      f.set(a.slice(2), argv[++i]);
    }
    for (const k of f.keys()) if (!KNOWN.includes(k)) throw new Error(`unknown flag --${k}`);
    const num = (k: string, d: number) => { const v = Number(f.get(k) ?? d); if (!Number.isFinite(v) || v <= 0) throw new Error(`--${k} must be a positive number`); return v; };
    const o: CalibOpts = { windowMin: Math.floor(num("window-min", 1440)), stepMin: Math.floor(num("step-min", 60)), target: num("target", TARGET_SHARE) };
    const ds = validateDataset(JSON.parse(readFileSync(f.get("in") ?? "/data/backtest/memecoins.json", "utf8")));
    const byMint = new Map(ds.coins.map((c) => [c.mint, c]));
    const mints = f.has("mints") ? f.get("mints")!.split(",").map((s) => s.trim()).filter(Boolean) : ds.coins.map((c) => c.mint);
    if (!mints.length) throw new Error("no coins to calibrate");
    const json: string[] = [];
    for (const mint of mints) {
      const coin = byMint.get(mint);
      const head = coin ? `${coin.symbol} (${mint})` : mint;
      if (!coin || coin.candles.length < TWAP_MIN + 2) {
        io.out(`${head}: no history, default tier`);
        json.push(JSON.stringify({ mint, params: null, reason: "no history" }));
        continue;
      }
      const { rows, suggestion } = calibrateCoin(coin, o);
      io.out(`${head}: ${coin.candles.length} candles`);
      io.out("  maint  width  grace  maxLev  windows  hits  share");
      for (const r of rows) io.out(`  ${String(r.maintBps).padStart(5)}  ${String(r.widthBps).padStart(5)}  ${String(r.graceSlots).padStart(5)}  ${r.maxLev.toFixed(1).padStart(6)}  ${String(r.windows).padStart(7)}  ${String(r.hits).padStart(4)}  ${(r.share * 100).toFixed(2).padStart(5)}%${suggestion && r.maintBps === suggestion.maintBps && r.graceSlots === suggestion.graceSlots && r.widthBps === suggestion.rangeWidthsBps[0] ? "  <- suggested" : ""}`);
      io.out(suggestion ? `  suggested: maint ${suggestion.maintBps}, widths ${suggestion.rangeWidthsBps.join("/")}, grace ${suggestion.graceSlots} slots, max leverage ${suggestion.maxLev}` : `  no candidate within ${((o.target ?? TARGET_SHARE) * 100).toFixed(2)}%: default tier`);
      json.push(JSON.stringify(suggestion ? { mint, params: suggestion } : { mint, params: null, reason: "no candidate within the target share at 1x or more" }));
    }
    io.out("");
    for (const l of json) io.out(l);
    return 0;
  } catch (e) { io.err(`zk-calibrate: ${(e as Error).message}`); return 1; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = runCalibrateCli(process.argv.slice(2));
