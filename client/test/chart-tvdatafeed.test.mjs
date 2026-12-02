// Unit tests for the chart data helpers (app/paper/chartdata.ts) and the Advanced Charts datafeed adapter (app/paper/tvdatafeed.ts).
// The app's TypeScript is transpiled on the fly into a temp dir (the files import nothing but each other), so no build step is needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const APP = new URL("../app/paper/", import.meta.url);
const dir = mkdtempSync(join(tmpdir(), "ringside-chart-"));
for (const f of ["chartdata", "tvdatafeed"]) {
  const src = readFileSync(new URL(`${f}.ts`, APP), "utf8").replace(/from "\.\/(\w+)"/g, 'from "./$1.js"');
  writeFileSync(join(dir, `${f}.js`), ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 } }).outputText);
}
writeFileSync(join(dir, "package.json"), '{"type":"module"}');
const D = await import(pathToFileURL(join(dir, "chartdata.js")).href);
const F = await import(pathToFileURL(join(dir, "tvdatafeed.js")).href);

const MIN = 60_000, T0 = Date.UTC(2026, 0, 5, 0, 0, 0); // a Monday midnight, UTC
/** n one-minute bars from T0: open i, high i+2, low i-1, close i+1 (starting at 100). */
const mins = (n) => Array.from({ length: n }, (_, i) => ({ time: T0 + i * MIN, open: 100 + i, high: 102 + i, low: 99 + i, close: 101 + i }));
const call = (f) => new Promise((res, rej) => f((...a) => res(a), rej));
const symInfo = { ticker: "MINT", name: "BTC" };

test("parseCandles: Q64 rows to sorted, valid bars in the display unit", () => {
  const conv = (q) => Number(q) / 10;
  const bars = D.parseCandles([[T0 + MIN, "1000", "1100", "900", "1050"], [T0, "1000", "1000", "1000", "1000"], [T0, "2000", "2000", "2000", "2000"], [T0 + 2 * MIN, "0", "1", "1", "1"], ["x", "1", "1", "1", "1"], [T0 + 3 * MIN, "1", "2"], null], conv);
  assert.deepEqual(bars.map((b) => b.time), [T0, T0 + MIN]);
  assert.deepEqual(bars[0], { time: T0, open: 200, high: 200, low: 200, close: 200 }, "one bar per time (the later row wins)");
  assert.deepEqual(bars[1], { time: T0 + MIN, open: 100, high: 110, low: 90, close: 105 });
  assert.deepEqual(D.parseCandles("nope", conv), []);
});

test("aggregate: first open, max high, min low, last close; buckets align to the epoch", () => {
  const five = D.aggregate(mins(12), 5 * MIN);
  assert.equal(five.length, 3);
  assert.deepEqual(five[0], { time: T0, open: 100, high: 106, low: 99, close: 105 });
  assert.deepEqual(five[2], { time: T0 + 10 * MIN, open: 110, high: 113, low: 109, close: 112 });
  const mis = D.aggregate(mins(3).map((b) => ({ ...b, time: b.time + 2 * MIN })), 5 * MIN); // starts at 00:02: 00:02-00:04 is bucket 00:00
  assert.deepEqual(mis.map((b) => b.time), [T0]);
  assert.deepEqual(D.aggregate(mins(4), MIN), mins(4), "same size: unchanged");
  const v = D.aggregate([{ ...mins(1)[0], volume: 2 }, { ...mins(2)[1], volume: 3 }], 5 * MIN);
  assert.equal(v[0].volume, 5);
  // the input is not changed
  const src = mins(6); D.aggregate(src, 5 * MIN); assert.deepEqual(src, mins(6));
});

test("applyTick: updates the last bar, opens the next, never goes back", () => {
  const bars = D.aggregate(mins(5), 5 * MIN);
  let r = D.applyTick(bars, 120, T0 + 4 * MIN, 5 * MIN);
  assert.equal(r.isNew, false); assert.equal(r.bar.time, T0); assert.equal(r.bar.high, 120); assert.equal(r.bar.close, 120); assert.equal(r.bar.open, 100);
  r = D.applyTick(bars, 90, T0 + 7 * MIN, 5 * MIN);
  assert.equal(r.isNew, true); assert.equal(r.bar.time, T0 + 5 * MIN); assert.equal(r.bar.open, bars[0].close); assert.equal(r.bar.low, 90);
  r = D.applyTick(bars, 105, T0 - 10 * MIN, 5 * MIN);
  assert.equal(r.isNew, false); assert.equal(r.bar.time, T0, "an old tick lands in the last bar");
  assert.equal(D.applyTick([], 1, T0, MIN), null); assert.equal(D.applyTick(bars, NaN, T0, MIN), null); assert.equal(D.applyTick(bars, -1, T0, MIN), null);
});

test("price precision follows the magnitude: BTC 2, mid 4, memecoins more; pricescale = 10^precision", () => {
  const cases = [[65000, 2], [3200.5, 2], [150, 4], [1, 4], [0.5, 4], [0.0123, 5], [0.0042, 6], [4.123e-7, 10], [1e-9, 12], [1e-15, 12], [0, 2], [NaN, 2]];
  for (const [p, d] of cases) assert.equal(D.precisionFor(p), d, `precision of ${p}`);
  assert.deepEqual(D.priceFormat(0.0042), { type: "price", precision: 6, minMove: 0.000001 });
  assert.deepEqual(D.priceFormat(65000), { type: "price", precision: 2, minMove: 0.01 });
  assert.equal(D.pricescaleFor(0.0042), 1_000_000); assert.equal(D.pricescaleFor(65000), 100);
  // a tiny price is still shown with 4 significant digits
  assert.match((4.123e-7).toFixed(D.precisionFor(4.123e-7)), /^0\.0000004123$/);
});

function feed(over = {}) {
  const calls = { c1: 0, c15: 0 };
  const m15 = Array.from({ length: 4 * 24 * 7 }, (_, i) => ({ time: T0 + i * 15 * MIN, open: 1000 + i, high: 1002 + i, low: 999 + i, close: 1001 + i }));
  const src = {
    describe: (t) => (t === "MINT" ? { name: "BTC", description: "Bitcoin", price: 65000 } : null),
    search: (q) => (q ? [{ ticker: "MINT", name: "BTC", description: "Bitcoin" }] : []),
    candles: async (_t, base) => { calls[base === 1 ? "c1" : "c15"]++; return base === 1 ? mins(1440) : m15; },
    ...over,
  };
  return { ...F.createDatafeed(src), calls, m15 };
}

test("onReady: supported resolutions 1, 5, 15, 60, 240, 1D", async () => {
  const { datafeed } = feed();
  const [cfg] = await call((ok) => datafeed.onReady(ok));
  assert.deepEqual(cfg.supported_resolutions, ["1", "5", "15", "60", "240", "1D"]);
  assert.equal(cfg.supports_marks, false);
});

test("resolveSymbol: UTC, 24x7, intraday, pricescale from the price; unknown symbols fail", async () => {
  const { datafeed } = feed();
  const [i] = await call((ok, bad) => datafeed.resolveSymbol("MINT", ok, bad));
  assert.equal(i.ticker, "MINT"); assert.equal(i.name, "BTC"); assert.equal(i.timezone, "Etc/UTC"); assert.equal(i.session, "24x7");
  assert.equal(i.has_intraday, true); assert.equal(i.pricescale, 100); assert.equal(i.minmov, 1); assert.equal(i.format, "price");
  assert.deepEqual(i.supported_resolutions, ["1", "5", "15", "60", "240", "1D"]);
  const tiny = F.createDatafeed({ describe: () => ({ name: "PEPE", description: "", price: 4.123e-7 }), search: () => [], candles: async () => [] });
  assert.equal((await call((ok, bad) => tiny.datafeed.resolveSymbol("X", ok, bad)))[0].pricescale, 1e10);
  const [why] = await call((ok, bad) => datafeed.resolveSymbol("NOPE", () => bad(new Error("resolved?")), (r) => ok(r)));
  assert.equal(why, "unknown_symbol");
});

test("searchSymbols maps hits to the library's shape", async () => {
  const { datafeed } = feed();
  const [r] = await call((ok) => datafeed.searchSymbols("bt", "", "", ok));
  assert.deepEqual(r.map((x) => [x.ticker, x.symbol, x.description]), [["MINT", "BTC", "Bitcoin"]]);
});

test("getBars: 1 and 5 come from the 1-minute candles, 15 / 60 / 240 / 1D from the 15-minute ones (merged)", async () => {
  const { datafeed, calls } = feed();
  const win = { from: T0 / 1000, to: T0 / 1000 + 86_400, countBack: 10, firstDataRequest: true };
  const bars = async (res, p = win) => (await call((ok, bad) => datafeed.getBars(symInfo, res, p, (b, meta) => ok(b, meta), bad)));
  let [b, meta] = await bars("1");
  assert.equal(b.length, 1440); assert.equal(meta.noData, false); assert.deepEqual(b[0], { time: T0, open: 100, high: 102, low: 99, close: 101 });
  [b] = await bars("5"); assert.equal(b.length, 288); assert.deepEqual(b[0], { time: T0, open: 100, high: 106, low: 99, close: 105 });
  assert.equal(calls.c15, 0, "1 and 5 never touch the 15-minute candles");
  [b] = await bars("15"); assert.equal(b.length, 96); assert.equal(b[0].open, 1000);
  [b] = await bars("60"); assert.equal(b.length, 24); assert.deepEqual(b[0], { time: T0, open: 1000, high: 1005, low: 999, close: 1004 });
  [b] = await bars("240"); assert.equal(b.length, 6); assert.equal(b[1].time, T0 + 4 * 3_600_000);
  [b] = await bars("1D", { ...win, to: T0 / 1000 + 7 * 86_400 }); assert.equal(b.length, 7); assert.equal(b[0].close, 1096); assert.equal(b[3].time, T0 + 3 * 86_400_000);
  assert.equal(calls.c1, 2);
});

test("getBars: range filter, countBack, no data, no duplicates when the chart pages back, sorted ascending", async () => {
  const { datafeed } = feed();
  const get = (res, p) => call((ok, bad) => datafeed.getBars(symInfo, res, p, (b, meta) => ok(b, meta), bad));
  // the widget asks for the last 100 bars up to the end: gets them, ascending, unique
  const end = T0 / 1000 + 1440 * 60;
  const [a] = await get("1", { from: end - 100 * 60, to: end, countBack: 100, firstDataRequest: true });
  assert.equal(a.length, 100); assert.equal(a[99].time, T0 + 1439 * MIN);
  assert.ok(a.every((b, i) => i === 0 || b.time > a[i - 1].time));
  // it pages back: `to` is the oldest bar it has. Fewer than countBack in the window -> bars before `to` fill it up, none repeat
  const [b] = await get("1", { from: a[0].time / 1000 - 10 * 60, to: a[0].time / 1000, countBack: 50, firstDataRequest: false });
  assert.equal(b.length, 50); assert.ok(b[49].time < a[0].time, "older than the first batch");
  assert.equal(new Set([...b, ...a].map((x) => x.time)).size, 150);
  // the oldest bar reached: nothing before it
  const [, m] = await get("1", { from: 0, to: T0 / 1000, countBack: 50, firstDataRequest: false });
  assert.equal(m.noData, true);
  const [none, meta] = await get("1", { from: 0, to: 1, countBack: 5, firstDataRequest: true });
  assert.deepEqual(none, []); assert.equal(meta.noData, true);
  // an unsupported resolution and a failing source report an error
  const [e] = await call((ok) => datafeed.getBars(symInfo, "3", { from: 0, to: 1, countBack: 1, firstDataRequest: true }, () => ok("data?"), (r) => ok(r)));
  assert.match(e, /unsupported resolution/);
  const broken = F.createDatafeed({ describe: () => null, search: () => [], candles: async () => { throw new Error("down"); } });
  const [e2] = await call((ok) => broken.datafeed.getBars(symInfo, "1", { from: 0, to: 1, countBack: 1, firstDataRequest: true }, () => ok("data?"), (r) => ok(r)));
  assert.equal(e2, "down");
});

test("subscribeBars / pushPrice: updates the last bar, opens a new one on a new bucket, never repeats or goes back; unsubscribe stops it", async () => {
  const { datafeed, pushPrice, subscriptions } = feed();
  const got = [];
  datafeed.subscribeBars(symInfo, "5", (b) => got.push(b), "g1", () => {});
  datafeed.subscribeBars(symInfo, "1", () => assert.fail("not this one"), "g2", () => {}); datafeed.unsubscribeBars("g2");
  assert.equal(subscriptions(), 1);
  await new Promise((r) => setTimeout(r, 5));
  const last5 = T0 + 1435 * MIN; // the last 5-minute bucket of the 1-minute fixture (00:00 + 1435 min)
  pushPrice("MINT", 5000, last5 + 2 * MIN);
  assert.equal(got.length, 1); assert.equal(got[0].time, last5); assert.equal(got[0].close, 5000); assert.equal(got[0].high, 5000);
  pushPrice("MINT", 5000, last5 + 3 * MIN);
  assert.equal(got.length, 1, "the same bar twice is not sent again");
  pushPrice("MINT", 4000, last5 + 4 * MIN);
  assert.equal(got.length, 2); assert.equal(got[1].time, last5); assert.equal(got[1].close, 4000); assert.equal(got[1].high, 5000);
  pushPrice("MINT", 4100, last5 + 6 * MIN);
  assert.equal(got.length, 3); assert.equal(got[2].time, last5 + 5 * MIN); assert.equal(got[2].open, 4000);
  pushPrice("MINT", 1, last5 - 60 * MIN); // an old timestamp
  assert.ok(got.slice(1).every((b, i) => b.time >= got[i].time), "times never go back");
  assert.equal(got.at(-1).time, last5 + 5 * MIN, "an old tick does not reopen an old bucket");
  pushPrice("OTHER", 1, last5 + 9 * MIN); pushPrice("MINT", NaN, last5 + 9 * MIN); pushPrice("MINT", 0, last5 + 9 * MIN);
  const n = got.length;
  datafeed.unsubscribeBars("g1");
  assert.equal(subscriptions(), 0);
  pushPrice("MINT", 7000, last5 + 20 * MIN);
  assert.equal(got.length, n, "nothing after unsubscribe");
});

test("no file named charting_library.* (or inside a charting_library/ folder) is tracked: the proprietary library never goes into the repo", () => {
  const root = new URL("../../", import.meta.url).pathname;
  let files;
  try { files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 }).split("\0").filter(Boolean); } catch { return; /* not a git checkout */ }
  const bad = files.filter((f) => /(^|\/)charting_library([./]|$)/.test(f) || /(^|\/)datafeeds\//.test(f));
  assert.deepEqual(bad, [], "Advanced Charts files must never be committed");
  const ign = readFileSync(join(root, ".gitignore"), "utf8");
  for (const p of ["charting_library/", "client/app/public/charting_library/"]) assert.ok(ign.split("\n").includes(p), `.gitignore lists ${p}`);
});
