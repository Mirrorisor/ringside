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
  assert.deepEqual(parseArgs([]).dexes, ["pumpswap", "pump-fun"]);
  assert.throws(() => parseArgs(["--bogus", "1"]), /unknown flag/);
  assert.throws(() => parseArgs(["--pools"]), /needs a value/);
});
