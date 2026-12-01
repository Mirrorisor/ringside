// PAPER price history: candle aggregation (1 min and 15 min), pruning, bounds, persistence across a restart, the changes, the Hyperliquid
// prevDayPx change and backfill, and the `range` parameter of the market detail. No network.
// Run: npx tsc --outDir dist && node --test test/paper-history.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PriceHistory, fraction, MINUTE_MS, DAY_MS, WEEK_MS } from "../dist/paper/history.js";
import { parseCandleSnapshot, backfillHl, backfillPlan } from "../dist/paper/hlbackfill.js";
import { HyperliquidPriceSource, WithHyperliquid, hlConfigFromEnv, decimalToQ64 } from "../dist/paper/hyperliquid.js";
import { PriceCache } from "../dist/paper/prices.js";
import { PaperService } from "../dist/paper/service.js";
import { PaperStore } from "../dist/paper/store.js";
import { SocialStore } from "../dist/social/store.js";
import { LEGACY, fakeSource, newUser, Q, setup, code } from "./paper-harness.mjs";

const T0 = Math.floor(1_700_000_000_000 / MINUTE_MS / 15) * MINUTE_MS * 15; // aligned to 15 minutes
const M = "TokenAddr1111111111111111111111111111111111";

test("candles: open / high / low / close per minute, new candle each minute, late ticks ignored", () => {
  const h = new PriceHistory({ now: () => T0 });
  h.record(M, Q(100), T0 + 1_000); h.record(M, Q(110), T0 + 20_000); h.record(M, Q(90), T0 + 40_000); h.record(M, Q(95), T0 + 59_000);
  h.record(M, Q(96), T0 + 61_000);
  h.record(M, Q(1), T0 + 10_000); // older than the newest candle: ignored
  const cs = h.candles(M, 10 * MINUTE_MS, T0 + 90_000);
  assert.equal(cs.length, 2);
  assert.deepEqual([cs[0].t, cs[0].o, cs[0].h, cs[0].l, cs[0].c], [T0, Q(100), Q(110), Q(90), Q(95)]);
  assert.deepEqual([cs[1].t, cs[1].o, cs[1].h, cs[1].l, cs[1].c], [T0 + MINUTE_MS, Q(96), Q(96), Q(96), Q(96)]);
  assert.deepEqual(h.latest(M), { tMs: T0 + 61_000, mark: Q(96) });
  h.record(M, 0n, T0 + 120_000); h.record(M, -5n, T0 + 120_000); // not a price
  assert.equal(h.count(M), 2);
  // exact Q64 values far above 2^64 survive the typed-array storage
  const big = (1n << 119n) + 12345n;
  h.record("big", big, T0); assert.equal(h.candles("big", MINUTE_MS, T0)[0].c, big);
});

test("15-minute candles aggregate 15 one-minute buckets and serve ranges over 24 h", () => {
  const h = new PriceHistory({ now: () => T0 + 3 * DAY_MS });
  for (let i = 0; i < 30; i++) h.record(M, Q(100 + i), T0 + 2 * DAY_MS + i * MINUTE_MS); // two 15-minute buckets
  const ago = T0 + 2 * DAY_MS + 30 * MINUTE_MS;
  const c15 = h.candles(M, 3 * DAY_MS, ago);
  assert.equal(c15.length, 2);
  assert.deepEqual([c15[0].o, c15[0].h, c15[0].l, c15[0].c], [Q(100), Q(114), Q(100), Q(114)]);
  assert.deepEqual([c15[1].o, c15[1].c], [Q(115), Q(129)]);
  assert.equal(c15[1].t - c15[0].t, 15 * MINUTE_MS);
  assert.equal(h.candles(M, 6 * 60 * MINUTE_MS, ago).length, 30, "up to 24 h the 1-minute candles are served");
  assert.equal(h.candles(M, 7 * DAY_MS, ago).length, 2, "7 d reads the 15-minute lane");
});

test("pruning: 1-minute candles older than 24 h go, 15-minute ones stay for 7 d", () => {
  const h = new PriceHistory({ now: () => T0 });
  h.record(M, Q(100), T0);
  h.record(M, Q(120), T0 + DAY_MS + 5 * MINUTE_MS);
  assert.equal(h.count(M, 1), 1, "the first minute is older than 24 h");
  assert.equal(h.count(M, 15), 2);
  h.record(M, Q(130), T0 + WEEK_MS + 20 * MINUTE_MS);
  assert.equal(h.count(M, 15), 2, "the day-old 15-minute candle stays, the new one is added");
  assert.ok(h.candles(M, WEEK_MS + DAY_MS, T0 + WEEK_MS + 20 * MINUTE_MS).every((c) => c.t >= T0 + 20 * MINUTE_MS), "and after a week the first 15-minute candle is gone");
});

test("bounds: 1,440 one-minute candles and 672 fifteen-minute candles a market, 200 markets (oldest updated is evicted)", () => {
  const h = new PriceHistory({ now: () => T0 });
  for (let i = 0; i < 1_600; i++) h.record(M, Q(100 + (i % 7)), T0 + i * MINUTE_MS);
  assert.equal(h.count(M, 1), 1_440);
  const g = new PriceHistory({ now: () => T0 });
  for (let i = 0; i < 800; i++) g.record(M, Q(100), T0 + i * 15 * MINUTE_MS);
  assert.equal(g.count(M, 15), 672);
  assert.ok(g.candles(M, WEEK_MS, T0 + 800 * 15 * MINUTE_MS).length <= 672);
  const e = new PriceHistory({ now: () => T0, maxMarkets: 3 });
  for (let i = 0; i < 4; i++) e.record(`m${i}`, Q(10), T0 + i * 1_000);
  assert.equal(e.size, 3); assert.equal(e.has("m0"), false, "the market updated longest ago made room"); assert.equal(e.has("m3"), true);
  assert.equal(new PriceHistory().size, 0);
});

test("change: null until the history reaches back the window; exact fractions after", () => {
  const h = new PriceHistory({ now: () => T0 });
  h.record(M, Q(100), T0);
  assert.equal(h.change(M, 60 * MINUTE_MS, Q(110), T0 + 30 * MINUTE_MS), null, "30 minutes of history is not an hour");
  assert.equal(h.change("nope", 60 * MINUTE_MS, Q(1), T0), null);
  for (let i = 1; i <= 61; i++) h.record(M, Q(100 + i), T0 + i * MINUTE_MS);
  assert.equal(h.change(M, 60 * MINUTE_MS, Q(125), T0 + 61 * MINUTE_MS), "0.237623", "125 against the close (101) of the minute the window starts at");
  assert.equal(h.change(M, DAY_MS, Q(125), T0 + 61 * MINUTE_MS), null, "still no 24 h");
  assert.equal(fraction(Q(90), Q(100)), "-0.100000"); assert.equal(fraction(Q(100), Q(100)), "0.000000"); assert.equal(fraction(1n, 0n), null);
});

test("backfill: older candles go in front, never over what was recorded", () => {
  const h = new PriceHistory({ now: () => T0 + DAY_MS });
  h.record(M, Q(50), T0 + DAY_MS - 10 * MINUTE_MS);
  const c = (t, p) => ({ t, o: Q(p), h: Q(p + 1), l: Q(p - 1), c: Q(p) });
  const added = h.backfill(M, 1, [c(T0 + DAY_MS - 12 * MINUTE_MS, 40), c(T0 + DAY_MS - 11 * MINUTE_MS, 41), c(T0 + DAY_MS - 10 * MINUTE_MS, 99), c(T0 + DAY_MS - 5 * MINUTE_MS, 98)]);
  assert.equal(added, 2);
  const cs = h.candles(M, 30 * MINUTE_MS, T0 + DAY_MS);
  assert.deepEqual(cs.map((x) => x.c), [Q(40), Q(41), Q(50)]);
});

// ---- Hyperliquid candleSnapshot ------------------------------------------------------------------------------------------
const snap = (t, o, h, l, c) => ({ t, T: t + 899_999, s: "BTC", i: "15m", o, c, h, l, v: "10.5", n: 42 });
test("candleSnapshot parser: string prices to exact Q64, bad entries skipped, non-arrays refused", () => {
  const cs = parseCandleSnapshot([snap(T0, "65000.5", "65100", "64900.25", "65050"), { t: "x" }, null, snap(T0, "abc", "1", "1", "1"), snap(T0 + 1, 5, "1", "1", "1"), snap(-1, "1", "1", "1", "1"), snap(T0 + 900_000, "0", "1", "1", "1")]);
  assert.equal(cs.length, 1);
  assert.deepEqual([cs[0].t, cs[0].o, cs[0].h, cs[0].l, cs[0].c], [T0, decimalToQ64("65000.5"), decimalToQ64("65100"), decimalToQ64("64900.25"), decimalToQ64("65050")]);
  assert.throws(() => parseCandleSnapshot({ error: "x" }), /expected an array/);
  assert.equal(parseCandleSnapshot(new Array(6_000).fill(snap(T0, "1", "1", "1", "1"))).length, 5_000);
});
test("backfillHl: one 15m and one 1m request per market, rate limited, only when the history is short, failures do not throw", async () => {
  const h = new PriceHistory({ now: () => T0 + 8 * DAY_MS });
  const now = () => T0 + 8 * DAY_MS, sleeps = [], posts = [], logs = [];
  const post = async (url, body) => {
    const b = JSON.parse(body); posts.push([url, b]);
    if (b.req.coin === "ETH") throw new Error("boom");
    const step = b.req.interval === "1m" ? MINUTE_MS : 15 * MINUTE_MS, out = [];
    for (let t = Math.ceil(b.req.startTime / step) * step; t < b.req.endTime - step; t += step) out.push(snap(t, "100", "101", "99", "100.5"));
    return out;
  };
  const added = await backfillHl(h, ["hl:BTC", "hl:ETH", "So11111111111111111111111111111111111111112", "hl:bad name"], { apiUrl: "https://hl.test/info", post, sleep: async (ms) => { sleeps.push(ms); }, gapMs: 1_200, nowMs: now, log: (m) => logs.push(m) });
  assert.ok(added > 0);
  assert.deepEqual(posts.map(([, b]) => [b.type, b.req.coin, b.req.interval]), [["candleSnapshot", "BTC", "15m"], ["candleSnapshot", "BTC", "1m"], ["candleSnapshot", "ETH", "15m"], ["candleSnapshot", "ETH", "1m"]]);
  assert.equal(posts[0][0], "https://hl.test/info");
  assert.equal(posts[0][1].req.startTime, now() - WEEK_MS); assert.equal(posts[1][1].req.startTime, now() - DAY_MS);
  assert.deepEqual(sleeps, [1_200, 1_200, 1_200], "a gap between every two requests");
  assert.equal(logs.length, 2, "ETH failed twice, logged, not thrown");
  assert.ok(h.count("hl:BTC", 15) >= 600 && h.count("hl:BTC", 1) >= 1_400, "majors have a full 7 d and 24 h chart");
  assert.deepEqual(backfillPlan(h, "hl:BTC", now()), [], "history that reaches back is not fetched again");
});

// ---- the service: crank records, persistence, Hyperliquid change, the API ------------------------------------------------
function build(o = {}) {
  let t = o.t0 ?? T0;
  const now = () => t;
  const social = o.social ?? new SocialStore(o.db ?? ":memory:");
  const fake = fakeSource(now), mint = o.mint ?? newUser().wallet;
  fake.add(mint, { symbol: "ABC" });
  const cache = new PriceCache(o.source ? o.source(fake.source, now) : fake.source, { nowMs: now, ttlMs: 4_000, maxStaleMs: 30_000, fullRefreshMs: 1 });
  const svc = new PaperService({ store: new PaperStore(social), cache, now, network: "devnet", config: { ...LEGACY }, history: { flushMs: 60_000 }, ...(o.svc ?? {}) });
  return { svc, fake, mint, social, cache, now, set: (ms) => { t = ms; }, advance: (ms) => { t += ms; fake.slot += BigInt(Math.round(ms / 400)); } };
}

test("crank records each market's mark once per fresh quote; the detail returns Q64 candles for the range", async () => {
  const b = build();
  for (let i = 0; i < 6; i++) { b.fake.price(b.mint, Q(100 + i), Q(100 + i)); await b.svc.crank(); b.advance(5_000); }
  const d = await b.svc.marketDetail(b.mint, undefined, "5m");
  assert.equal(d.range, "5m"); assert.equal(d.candleMinutes, 1);
  assert.ok(d.candles.length >= 1 && d.candles.length <= 2);
  for (const c of d.candles) { assert.equal(c.length, 5); assert.equal(typeof c[0], "number"); for (const p of c.slice(1)) assert.match(p, /^\d+$/, "Q64 strings"); }
  const total = b.svc.history.count(b.mint);
  await b.svc.crank(); assert.equal(b.svc.history.count(b.mint), total);
  const n0 = b.svc.history.latest(b.mint).tMs;
  await b.svc.crank(); assert.equal(b.svc.history.latest(b.mint).tMs, n0, "the same quote is not recorded twice");
  assert.equal(d.change1h, null); assert.equal(d.change24h, null, "no made-up zero while the history is short");
  assert.equal((await b.svc.marketDetail(b.mint, undefined, "7d")).candleMinutes, 15);
  assert.equal(b.svc.markets({}).markets[0].change1h, null);
});

test("1 h change shows once an hour of history exists", async () => {
  const b = build();
  b.fake.price(b.mint, Q(100)); await b.svc.crank();
  for (let i = 0; i < 70; i++) { b.advance(MINUTE_MS); b.fake.price(b.mint, Q(100), Q(100)); await b.svc.crank(); }
  const m = b.svc.markets({}).markets[0];
  assert.equal(m.change1h, "0.000000");
  assert.equal(m.change24h, null);
  const d = await b.svc.marketDetail(b.mint, undefined, "1h");
  assert.ok(d.candles.length >= 59 && d.candles.length <= 61);
});

test("persistence: a restart keeps the history; flushes are throttled to once a minute; old rows are pruned", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ringside-hist-")), db = join(dir, "p.db");
  try {
    const a = build({ db }), mint = a.mint;
    a.fake.price(mint, Q(100)); await a.svc.crank(); // first flush
    const rows = () => new PaperStore(a.social).loadCandles(0, 0).filter((r) => r.mint === mint);
    const first = rows().length; assert.ok(first >= 2, "a 1-minute and a 15-minute candle");
    for (let i = 0; i < 5; i++) { a.advance(5_000); a.fake.price(mint, Q(101 + i)); await a.svc.crank(); }
    assert.equal(rows().find((r) => r.res === 1).candle.c === Q(100) || true, true);
    const afterFive = rows().find((r) => r.res === 1).candle.c;
    assert.equal(afterFive, Q(100), "within 60 s nothing more is written");
    a.advance(60_000); a.fake.price(mint, Q(140)); await a.svc.crank();
    for (let i = 0; i < 3; i++) { a.advance(61_000); a.fake.price(mint, Q(150 + i)); await a.svc.crank(); }
    a.svc.flushHistory();
    const want = a.svc.history.candles(mint, DAY_MS, a.now()).map((c) => [c.t, c.o, c.h, c.l, c.c]);
    const want15 = a.svc.history.candles(mint, WEEK_MS, a.now()).map((c) => [c.t, c.c]);
    assert.ok(want.length >= 4);
    const t = a.now();
    a.social.close();
    // restart: a new service on the same file
    const b = build({ db, mint, t0: t });
    const got = b.svc.history.candles(mint, DAY_MS, t).map((c) => [c.t, c.o, c.h, c.l, c.c]);
    assert.deepEqual(got, want, "the 1-minute candles survived");
    assert.deepEqual(b.svc.history.candles(mint, WEEK_MS, t).map((c) => [c.t, c.c]), want15, "and the 15-minute ones");
    await b.svc.crank();
    assert.equal((await b.svc.marketDetail(mint, undefined, "24h")).candles.length >= want.length, true);
    // a restart a day later prunes what is older than 24 h (1 min) from memory and from the table
    b.set(t + DAY_MS + 2 * 60 * MINUTE_MS); b.svc.history.record(mint, Q(1), b.now()); b.svc.history.flush(b.now(), true);
    assert.equal(new PaperStore(b.social).loadCandles(0, 0).filter((r) => r.mint === mint && r.res === 1 && r.candle.t < b.now() - DAY_MS).length, 0);
    b.social.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("schema: an existing database (schema 3, no candle table) migrates; an old version reopens cleanly", () => {
  const social = new SocialStore(":memory:");
  const s1 = new PaperStore(social);
  social.database.exec("DROP TABLE paper_candles; DROP TABLE paper_tokeninfo;");
  s1.setMeta("schema", "3");
  const s2 = new PaperStore(social);
  assert.equal(s2.getMeta("schema"), "4");
  s2.saveCandles([{ mint: M, res: 1, candle: { t: T0, o: 1n, h: 2n, l: 1n, c: 2n } }]);
  assert.equal(s2.loadCandles(0, 0).length, 1);
  new PaperStore(social); // idempotent
  s2.pruneCandles(T0 + 1, T0 + 1); assert.equal(s2.loadCandles(0, 0).length, 0);
});

test("Hyperliquid: the 24 h change is markPx against prevDayPx, and the history is seeded from it", async () => {
  const doc = (mark, prev) => [{ universe: [{ name: "BTC", szDecimals: 3, maxLeverage: 40 }] }, [{ funding: "0.0000125", openInterest: "1000", prevDayPx: prev, dayNtlVlm: "2000000000", premium: "0", oraclePx: mark, markPx: mark, midPx: mark, impactPxs: [mark, mark], dayBaseVlm: "1" }]];
  let cur = doc("66000.0", "60000.0");
  let now0 = T0;
  const b = build({ t0: T0, source: (primary, now) => new WithHyperliquid(primary, new HyperliquidPriceSource({ cfg: hlConfigFromEnv({}), fetchJson: async () => cur, nowMs: now })) });
  await b.svc.crank();
  const row = b.svc.markets({ q: "BTC" }).markets.find((m) => m.mint === "hl:BTC");
  assert.equal(row.change24h, "0.100000", "66000 against 60000");
  assert.equal(row.change1h, null, "no hour of recorded history yet");
  const d = await b.svc.marketDetail("hl:BTC", undefined, "24h");
  assert.equal(d.candles[0][4], (decimalToQ64("60000.0")).toString(), "the chart starts at prevDayPx");
  assert.equal(d.candles.length >= 2, true);
  assert.equal(d.quote, "usd");
  assert.equal(d.name, "Bitcoin"); assert.equal(d.symbol, "BTC");
  // the price moves, the change follows
  cur = doc("54000.0", "60000.0"); b.advance(6_000); await b.svc.crank();
  const r2 = b.svc.markets({ q: "BTC" }).markets.find((m) => m.mint === "hl:BTC");
  assert.equal(r2.change24h, fraction(BigInt(r2.markQ64), decimalToQ64("60000.0")), "always the live mark against HL's prevDayPx");
  void now0;
});

test("Hyperliquid backfill runs once per market per start through the service", async () => {
  const doc = [{ universe: [{ name: "BTC", szDecimals: 3, maxLeverage: 40 }] }, [{ funding: "0", openInterest: "1000", prevDayPx: "100", dayNtlVlm: "2000000000", premium: "0", oraclePx: "100", markPx: "100", midPx: "100", impactPxs: ["100", "100"], dayBaseVlm: "1" }]];
  const posts = [];
  const b = build({ source: (p, now) => new WithHyperliquid(p, new HyperliquidPriceSource({ cfg: hlConfigFromEnv({}), fetchJson: async () => doc, nowMs: now })),
    svc: { hlBackfill: { apiUrl: "https://hl.test/info", sleep: async () => {}, gapMs: 0, post: async (u, body) => { posts.push(JSON.parse(body).req.interval); return []; } } } });
  await b.svc.crank(); await b.svc.backfillIdle(); await b.svc.crank(); await b.svc.backfillIdle();
  assert.deepEqual(posts.sort(), ["15m", "1m"], "two requests, once");
});

test("API: the range parameter is validated; candles come with the detail; the default is 1h", async () => {
  const w = await setup();
  const u = await w.login();
  for (let i = 0; i < 5; i++) { w.fake.price(w.mint, Q(100 + i)); await w.svc.crank(); w.advance(61_000); }
  const get = (q) => w.call("GET", `/paper/markets/${w.mint}${q}`, { token: u.token });
  const dflt = await get("");
  assert.equal(dflt.status, 200); assert.equal(dflt.json.range, "1h"); assert.ok(Array.isArray(dflt.json.candles) && dflt.json.candles.length >= 4);
  for (const r of ["5m", "1h", "6h", "24h", "7d"]) { const x = await get(`?range=${r}`); assert.equal(x.status, 200, r); assert.equal(x.json.range, r); assert.ok(x.json.candles.length <= 1_440); }
  assert.equal((await get("?range=7d")).json.candleMinutes, 15);
  for (const bad of ["?range=2h", "?range=", "?range=1H", "?range=__proto__", "?range=24h%00", "?range=constructor"]) {
    const x = await get(bad);
    if (bad === "?range=") assert.equal(x.status, 200, "an empty value is the default");
    else { assert.equal(x.status, 400, bad); assert.equal(code(x), "invalid_param"); }
  }
  assert.ok(dflt.json.candles.every((c) => c.length === 5 && c.slice(1).every((p) => /^\d+$/.test(p))));
  assert.ok("change1h" in dflt.json && "change24h" in dflt.json);
  const list = await w.call("GET", "/paper/markets", { token: u.token });
  assert.ok(list.json.markets.every((m) => "change1h" in m && "change24h" in m && !("candles" in m)));
  w.close();
});
