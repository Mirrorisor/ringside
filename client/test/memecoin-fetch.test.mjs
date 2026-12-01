// Memecoin fetcher: parsing and paging against hand-written fixtures shaped like GeckoTerminal's v2 JSON:API responses. No network.
// The real API was not reachable from the build environment, so these fixtures encode the documented shape, not captured output.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DataError, WSOL_MINT, mergeCandles, parseOhlcv, parsePool, parsePoolList, validateDataset } from "../dist/paper/memecoin-data.js";
import { fetchCandles, fetchDataset, listPools, makeClient, parseArgs } from "../dist/paper/memecoin-fetch.js";

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const pool = (addr, base, quote, name, reserve = "60000", solPx = "150") => ({
  id: `solana_${addr}`, type: "pool",
  attributes: { address: addr, name, reserve_in_usd: reserve, quote_token_price_usd: solPx, base_token_price_native_currency: "0.0000001" },
  relationships: { base_token: { data: { id: `solana_${base}`, type: "token" } }, quote_token: { data: { id: `solana_${quote}`, type: "token" } }, dex: { data: { id: "pumpswap", type: "dex" } } },
});
const list = { data: [pool("PoolA", "MintA", WSOL_MINT, "AAA / SOL"), pool("PoolB", "MintB", USDC, "BBB / USDC"), { id: "solana_Broken", attributes: { address: "Broken" } }] };

test("pool list: SOL-quoted pools parse, reserve is half of reserve_in_usd over the SOL price, bad rows are reported", () => {
  const { pools, skipped } = parsePoolList(list, "pumpswap");
  assert.equal(pools.length, 2);
  assert.deepEqual([pools[0].pool, pools[0].baseMint, pools[0].symbol, pools[0].quoteIsSol, pools[0].dex], ["PoolA", "MintA", "AAA", true, "pumpswap"]);
  assert.equal(pools[0].reserveSol, 200); // 60000 / 2 / 150
  assert.equal(pools[1].quoteIsSol, false);
  assert.equal(pools[1].reserveSol, null);
  assert.equal(skipped.length, 1);
  assert.match(skipped[0].reason, /relationships\.base_token/);
  assert.throws(() => parsePoolList({ nope: 1 }), (e) => e instanceof DataError && /missing field "data"/.test(e.message));
  assert.throws(() => parsePoolList({ data: {} }), DataError);
  assert.equal(parsePool(list.data[0]).pool, "PoolA");
});

const ohlcv = (rows) => ({ data: { id: "x", type: "ohlcv_request_response", attributes: { ohlcv_list: rows } }, meta: { base: {}, quote: {} } });
test("ohlcv: newest-first rows come back ascending, strings parse, malformed rows are dropped and counted", () => {
  const { candles, dropped } = parseOhlcv(ohlcv([[1_700_000_120, 3, 4, 2, 3.5, 10], [1_700_000_060, "1", "2", "0.5", "1.5", "7"], [1_700_000_000, 0, 0, 0, 0, 1], [5], "x"]));
  assert.deepEqual(candles.map((c) => c[0]), [1_700_000_060, 1_700_000_120]);
  assert.equal(candles[0][4], 1.5);
  assert.equal(dropped, 3);
  assert.throws(() => parseOhlcv({ data: { attributes: {} } }), (e) => e instanceof DataError && /ohlcv_list/.test(e.message));
  assert.deepEqual(mergeCandles([[[2, 1, 1, 1, 1, 1], [1, 1, 1, 1, 1, 1]], [[2, 9, 9, 9, 9, 9]]]).map((c) => c[4]), [1, 9]);
});

test("dataset validation names the problem", () => {
  const ok = { version: 1, source: "t", fetchedAt: "", solUsd: null, coins: [{ pool: "p", mint: "m", symbol: "S", quote: "SOL", reserveSol: 10, candles: [[60, 1, 1, 1, 1, 0], [120, 1, 1, 1, 1, 0]] }] };
  assert.equal(validateDataset(ok).coins.length, 1);
  assert.throws(() => validateDataset({}), /coins/);
  assert.throws(() => validateDataset({ coins: [{ ...ok.coins[0], reserveSol: 0 }] }), /reserveSol/);
  assert.throws(() => validateDataset({ coins: [{ ...ok.coins[0], candles: [[120, 1, 1, 1, 1, 0], [60, 1, 1, 1, 1, 0]] }] }), /ascending/);
});

// A fake HTTP layer: answers by URL substring, records the calls, never sleeps for real.
function fake(routes) {
  const calls = [], sleeps = [];
  const fetchFn = async (url) => {
    calls.push(url);
    const r = routes.find(([k]) => url.includes(k));
    if (!r) return { ok: false, status: 404, json: async () => ({}) };
    const v = typeof r[1] === "function" ? r[1](url) : r[1];
    return v.status ? { ok: v.status < 400, status: v.status, json: async () => ({}) } : { ok: true, status: 200, json: async () => v };
  };
  return { calls, sleeps, http: { fetchFn, sleep: async (ms) => { sleeps.push(ms); }, log: () => {} } };
}

test("the client spaces calls by 2.1 s and backs off on 429", async () => {
  let n = 0;
  const f = fake([["/x", () => (++n < 3 ? { status: 429 } : { data: 1 })]]);
  const get = makeClient(f.http);
  assert.deepEqual(await get("/x"), { data: 1 });
  assert.equal(n, 3);
  assert.ok(f.sleeps.filter((s) => s >= 5_000).length === 2 && f.sleeps.includes(5_000) && f.sleeps.includes(10_000), "exponential backoff");
  const g = fake([["/y", { status: 500 }]]);
  await assert.rejects(makeClient(g.http)("/y"), /HTTP 500/);
  await assert.rejects(makeClient(fake([]).http)("/z"), /HTTP 404/);
});

test("candles page back with before_timestamp until the requested hours are covered", async () => {
  const now = 1_700_100_000;
  const mk = (from, to) => Array.from({ length: (to - from) / 60 }, (_, i) => [to - 60 - i * 60, 1, 1, 1, 1, 1]); // newest first
  const f = fake([["/ohlcv/minute", (u) => { const b = Number(new URL(u).searchParams.get("before_timestamp")); return ohlcv(mk(b - 1000 * 60, b)); }]]);
  const candles = await fetchCandles(makeClient(f.http, 0), "PoolA", 40, now); // 40 h = 2,400 candles = 3 pages
  assert.equal(f.calls.length, 3);
  assert.ok(f.calls[0].includes("aggregate=1") && f.calls[0].includes("limit=1000") && f.calls[0].includes(`before_timestamp=${now}`) && f.calls[0].includes("currency=token"));
  assert.ok(f.calls[1].includes(`before_timestamp=${now - 60_000}`));
  assert.equal(candles.length, 2_400);
  assert.ok(candles[0][0] >= now - 40 * 3600 && candles.at(-1)[0] === now - 60);
  // a young pool: the history simply ends
  const young = fake([["/ohlcv/minute", (u) => (u.includes(`before_timestamp=${now}`) ? ohlcv(mk(now - 600, now)) : ohlcv([]))]]);
  assert.equal((await fetchCandles(makeClient(young.http, 0), "PoolA", 72, now)).length, 10);
});

test("listing skips non-SOL pools, and a full fetch assembles a valid dataset", async () => {
  const now = 1_700_100_000;
  const rows = Array.from({ length: 40 }, (_, i) => [now - 60 - i * 60, 1e-7, 1e-7, 1e-7, 1e-7, 5]);
  const f = fake([
    ["/dexes/pumpswap/pools", (u) => (u.includes("page=1") ? list : { data: [] })],
    ["/ohlcv/minute", (u) => (u.includes("PoolA") && u.includes(`before_timestamp=${now}`) ? ohlcv(rows) : ohlcv([]))],
  ]);
  const ds = await fetchDataset({ dexes: ["pumpswap"], pools: 5, hours: 1, mints: [], poolAddrs: [], nowSec: now }, f.http);
  assert.equal(ds.coins.length, 1);
  assert.deepEqual([ds.coins[0].pool, ds.coins[0].mint, ds.coins[0].reserveSol, ds.coins[0].candles.length, ds.solUsd], ["PoolA", "MintA", 200, 40, 150]);
  const f2 = fake([["/dexes/pumpswap/pools", { data: [pool("PoolB", "MintB", USDC, "BBB / USDC")] }]]);
  await assert.rejects(fetchDataset({ dexes: ["pumpswap"], pools: 5, hours: 1, mints: [], poolAddrs: [], nowSec: now }, f2.http), /no usable SOL-quoted pools/);
  const msgs = [];
  await listPools(makeClient(fake([["/pools/PoolA", { data: list.data[0] }]]).http, 0), { dexes: [], pools: 1, hours: 1, mints: [], poolAddrs: ["PoolA"], nowSec: now }, (s) => msgs.push(s));
  assert.ok(msgs.some((m) => m.includes("AAA")));
});

test("CLI flags", () => {
  const o = parseArgs(["--pools", "10", "--hours", "24", "--dex", "pumpswap", "--out", "x.json"]);
  assert.deepEqual([o.pools, o.hours, o.dexes, o.out], [10, 24, ["pumpswap"], "x.json"]);
  assert.deepEqual(parseArgs([]).dexes, ["pumpswap", "raydium"], "production's dexes by default"); assert.deepEqual([parseArgs([]).minLiqUsd, parseArgs([]).minVolumeUsd, parseArgs([]).pages, parseArgs(["--help"]).help], [50_000, 100_000, 3, true]);
  assert.throws(() => parseArgs(["--bogus", "1"]), /unknown flag/);
  assert.throws(() => parseArgs(["--pools"]), /needs a value/);
});

// ---- discovery: the same volume-sorted, copycat-filtered selection as production ----------------------------------------------
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { b58 } from "./paper-harness.mjs";
import { discoverExternalPools } from "../dist/paper/external.js";
import { PRODUCTION_DEXES, pickPools } from "../dist/paper/poolpick.js";
import { FETCH_USAGE, DEFAULT_MIN_LIQ_USD, DEFAULT_MIN_VOLUME_USD } from "../dist/paper/memecoin-fetch.js";
import { runFetchCli } from "../dist/paper/cli/memecoin-fetch-cli.js";
import { runBacktestCli } from "../dist/paper/cli/memecoin-backtest-cli.js";

const addr = () => b58(generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).subarray(-32)); // a valid 32-byte key
const vrow = (dex, symbol, vol, reserve = "400000", quote = WSOL_MINT) => {
  const pool = addr(), base = addr();
  return { pool, base, row: {
    id: `solana_${pool}`, type: "pool",
    attributes: { address: pool, name: `${symbol} / SOL`, reserve_in_usd: reserve, quote_token_price_usd: "150", volume_usd: { h24: String(vol) } },
    relationships: { base_token: { data: { id: `solana_${base}`, type: "token" } }, quote_token: { data: { id: `solana_${quote}`, type: "token" } }, dex: { data: { id: dex, type: "dex" } } },
  } };
};
/** Two dexes in volume order: a copycat of WIF on raydium with less volume than the real WIF on pumpswap, a low-volume pool, a thin pool, a USDC-quoted pool. */
function market() {
  const ps = [vrow("pumpswap", "WIF", 9_000_000), vrow("pumpswap", "BONK", 5_000_000), vrow("pumpswap", "FRESH", 800_000), vrow("pumpswap", "DUST", 40_000)];
  const rd = [vrow("raydium", "POPCAT", 7_000_000), vrow("raydium", "wif", 2_000_000), vrow("raydium", "THIN", 3_000_000, "20000"), vrow("raydium", "USDCQ", 4_000_000, "400000", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"), vrow("raydium", "LOW", 60_000)];
  return { ps, rd, page: (rows) => ({ data: rows.map((r) => r.row) }) };
}
const sortedPools = (m) => (u) => (u.includes("/dexes/pumpswap/") ? (u.includes("page=1") ? m.page(m.ps) : { data: [] }) : u.includes("/dexes/raydium/") ? (u.includes("page=1") ? m.page(m.rd) : { data: [] }) : null);

test("discovery lists each dex by 24 h volume, ranks across dexes, keeps one pool per symbol and applies production's floors", async () => {
  const m = market();
  const f = fake([["/dexes/", sortedPools(m)]]);
  const pools = await listPools(makeClient(f.http, 0), { dexes: [...PRODUCTION_DEXES], pools: 30, hours: 1, mints: [], poolAddrs: [], nowSec: 1, minLiqUsd: DEFAULT_MIN_LIQ_USD, minVolumeUsd: DEFAULT_MIN_VOLUME_USD, pages: 3 }, () => {});
  assert.deepEqual(PRODUCTION_DEXES, ["pumpswap", "raydium"]);
  assert.ok(f.calls.filter((u) => u.includes("/dexes/")).every((u) => u.includes("sort=h24_volume_usd_desc")), "every listing asks for volume order");
  assert.deepEqual(pools.map((p) => p.symbol), ["WIF", "POPCAT", "BONK", "FRESH"], "by volume; the lower-volume 'wif' copycat, the thin pool (liquidity), the USDC pool, and pools under the volume floor are out");
  assert.equal(pools[0].pool, m.ps[0].pool);
  assert.ok(pools.every((p) => p.reserveSol > 0));
});

test("discovery stops paging a dex once its pages fall under the volume floor, reads further pages only to reach --pools, and honours --pools", async () => {
  const m = market();
  const f = fake([["/dexes/", sortedPools(m)]]);
  const o = { dexes: ["pumpswap", "raydium"], pools: 30, hours: 1, mints: [], poolAddrs: [], nowSec: 1, minLiqUsd: 50_000, minVolumeUsd: 100_000, pages: 3 };
  await listPools(makeClient(f.http, 0), o, () => {});
  assert.equal(f.calls.filter((u) => u.includes("/dexes/")).length, 2, "both pages hold pools under the floor, so page 2 is never read");
  const top2 = await listPools(makeClient(fake([["/dexes/", sortedPools(m)]]).http, 0), { ...o, pools: 2 }, () => {});
  assert.deepEqual(top2.map((p) => p.symbol), ["WIF", "POPCAT"]);
  // a floor of 0 reads page 2 (empty here) and the cap on pages
  const g = fake([["/dexes/", sortedPools(m)]]);
  await listPools(makeClient(g.http, 0), { ...o, minVolumeUsd: 0, pages: 2 }, () => {});
  assert.equal(g.calls.filter((u) => u.includes("page=2")).length, 2);
});

test("the fetcher and production discovery pick the same pools from the same listings (shared pickPools)", async () => {
  const m = market(), route = sortedPools(m);
  const prod = await discoverExternalPools({ minLiqUsd: 50_000, minVolumeUsd: 100_000, max: 30, fetchJson: async (u) => route(u) ?? { data: [] }, sleep: async () => {}, gapMs: 0 });
  const mine = await listPools(makeClient(fake([["/dexes/", route]]).http, 0), { dexes: [...PRODUCTION_DEXES], pools: 30, hours: 1, mints: [], poolAddrs: [], nowSec: 1, minLiqUsd: 50_000, minVolumeUsd: 100_000 }, () => {});
  assert.deepEqual(mine.map((p) => p.pool), prod.map((p) => p.pool));
  assert.deepEqual(mine.map((p) => p.symbol), ["WIF", "POPCAT", "BONK", "FRESH"]);
  // the shared function itself: volume order, one per symbol (any case), mint and pool, a floor and a cap
  const mk = (symbol, volume24hUsd, mint = symbol, pool = `p${symbol}`) => ({ symbol, volume24hUsd, liquidityUsd: 1, mint, pool });
  assert.deepEqual(pickPools([mk("a", 1), mk("B", 5), mk("b", 9, "other"), mk("c", 3, "B"), mk("d", 2, "d2", "pa")], { max: 3, minVolumeUsd: 2 }).map((p) => p.symbol), ["b", "c", "d"], "b beats the copycat B; a is under the floor");
  assert.deepEqual(pickPools([mk("x", 5), mk("y", 4, "x")], { max: 5 }).map((p) => p.symbol), ["x"], "one per mint");
  assert.deepEqual(pickPools([mk("x", 5), mk("y", 4, "y", "px")], { max: 1 }).map((p) => p.symbol), ["x"], "a cap");
});

test("the fetch CLI: --help, bad flags, and a full run writes the dataset under a new folder, paced by the 2.1 s client", async () => {
  const msgs = [], outs = [];
  const io = { out: (s) => outs.push(s), err: (s) => msgs.push(s) };
  assert.equal(await runFetchCli(["--help"], io), 0); assert.equal(outs.join(""), FETCH_USAGE); assert.match(FETCH_USAGE, /h24_volume|24 h volume/); assert.match(FETCH_USAGE, /about 30/);
  assert.equal(await runFetchCli(["--nope", "1"], io), 1); assert.match(msgs.join(""), /unknown flag --nope/);
  const now = 1_700_100_000, m = market();
  const rows = Array.from({ length: 40 }, (_, i) => [Math.floor(Date.now() / 1000) - 60 - i * 60, 1e-7, 1e-7, 1e-7, 1e-7, 5]);
  const f = fake([["/dexes/", sortedPools(m)], ["/ohlcv/minute", (u) => (u.includes("before_timestamp") && !u.includes("before_timestamp=0") ? ohlcv(rows) : ohlcv([]))]]);
  const dir = mkdtempSync(join(tmpdir(), "mcfetch-")), out = join(dir, "a", "b", "memecoins.json");
  assert.equal(await runFetchCli(["--pools", "2", "--hours", "1", "--out", out], io, f.http), 0);
  const ds = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(ds.coins.length, 2); assert.deepEqual(ds.coins.map((c) => c.symbol), ["WIF", "POPCAT"]); assert.equal(ds.solUsd, 150);
  assert.equal(existsSync(`${out}.tmp`), false, "no temp file left behind");
  const gaps = f.sleeps.filter((s) => s > 0 && s <= 2_100);
  assert.ok(f.calls.length > 4 && gaps.length >= f.calls.length - 2, `every call but the first waits for the 2.1 s gap (${f.calls.length} calls, ${gaps.length} waits)`);
  assert.equal(await runFetchCli(["--pools", "2", "--hours", "1", "--out", join(dir, "x.json")], io, fake([["/dexes/", { data: [] }]]).http), 1, "nothing found is a failure");
});

test("the compiled entry points run with plain node (no tsx): --help works and the backtest runs on synthetic data into a new folder", () => {
  const cli = (n, ...a) => execFileSync(process.execPath, [join(import.meta.dirname, "../dist/paper/cli", n), ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assert.match(cli("memecoin-fetch-cli.js", "--help"), /--pools N/);
  assert.match(cli("memecoin-backtest-cli.js", "--help"), /--cap-mult M/);
  const dir = mkdtempSync(join(tmpdir(), "mccli-")), rep = join(dir, "deep", "bt.md");
  const out = cli("memecoin-backtest-cli.js", "--synthetic", "2", "--hours", "6", "--traders", "1", "--cap-mult", "20", "--report", rep);
  assert.match(out, /TOTALS/); assert.match(readFileSync(rep, "utf8"), /cap-mult 20/);
});

test("the backtest CLI: --tier 3 is the paper majors tier (20x allowed), bad tiers are refused, SOL/USD follows the data unless overridden", async () => {
  const cap = () => { const o = [], e = []; return { io: { out: (s) => o.push(s), err: (s) => e.push(s) }, o, e }; };
  const dir = mkdtempSync(join(tmpdir(), "mctier-"));
  const a = cap();
  assert.equal(runBacktestCli(["--synthetic", "2", "--hours", "6", "--traders", "1", "--tier", "3", "--leverage", "20", "--report", join(dir, "t3.md")], a.io), 0);
  assert.match(readFileSync(join(dir, "t3.md"), "utf8"), /tier 3/); assert.match(readFileSync(join(dir, "t3.md"), "utf8"), /20x/);
  const eng = await import("../dist/paper/engine.js");
  assert.equal(eng.tierParams(3).maxLeverage, 20n); assert.equal(eng.tierParams(3).maintenanceBps, 250n); assert.ok(eng.tierParams(1).maxLeverage < 20n, "the backtest reads tiers from the paper engine, so tier 3 is the majors tier and tier 1 is the program's");
  const b = cap();
  assert.equal(runBacktestCli(["--synthetic", "1", "--tier", "9"], b.io), 1); assert.match(b.e.join(""), /--tier must be 1, 2 or 3/);
  assert.equal(runBacktestCli(["--help"], b.io), 0);
  assert.equal(runBacktestCli(["--in", join(dir, "missing.json")], cap().io), 1);
  // data fetched at SOL = $200 sizes the caps at $200 unless --sol-usd is given
  const data = join(dir, "d.json");
  writeFileSync(data, JSON.stringify({ version: 1, source: "t", fetchedAt: "", solUsd: 200, coins: [{ pool: "p", mint: "m", symbol: "S", quote: "SOL", reserveSol: 500, candles: Array.from({ length: 400 }, (_, i) => [60 * (i + 1), 1e-7, 1e-7, 1e-7, 1e-7 * (1 + (i % 7) / 100), 1]) }] }));
  const c = cap();
  assert.equal(runBacktestCli(["--in", data, "--traders", "1", "--report", join(dir, "r.md")], c.io), 0);
  assert.match(c.e.join("\n"), /SOL\/USD for the caps is \$200\.00/); assert.match(readFileSync(join(dir, "r.md"), "utf8"), /SOL\/USD 200/);
  const d = cap();
  runBacktestCli(["--in", data, "--sol-usd", "90", "--traders", "1", "--report", join(dir, "r2.md")], d.io);
  assert.match(readFileSync(join(dir, "r2.md"), "utf8"), /SOL\/USD 90/);
});
