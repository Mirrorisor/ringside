// Delisting of drained / broken / dead external pools (docs/delisting.md): the timing rules (sustained, no flapping, RPC errors never count), the listing
// filters, the settlement of open positions at the last valid pool price, refused orders, the API and the persisted block list. No network.
// Run: npx tsc --outDir dist && node --test test/paper-delist.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { DELIST_RULES } from "../dist/paper/external.js";
import * as E from "../dist/paper/engine.js";
import { world, key, SOL, statusOf, paperWorld } from "./external-harness.mjs";

const MIN = 60_000, HOUR = 3_600_000;
const FLOOR = 300n * SOL;
const RULES = { lowLiqMs: 10 * MIN, brokenMs: 15 * MIN, inactiveMs: 12 * HOUR, minReads: 3, blockMs: 24 * HOUR };
/** A source with the production defaults, a 300 SOL floor, one tick per minute (so a 10-minute rule takes 11 ticks) and a swap on every tick unless told otherwise. */
const mk = (w, o = {}) => w.source({ minLiqLamports: FLOOR, ...o });
/** Steps `n` minutes, optionally moving the reserves a hair each minute (a pool that trades), and ticks the source. */
async function minutes(w, src, n, { p, sol, tokens = 10n ** 12n, jitter = true } = {}) {
  for (let i = 0; i < n; i++) {
    if (p && jitter) w.setReserves(p, sol ?? 500n * SOL, tokens + BigInt(w.now % 997));
    w.now += MIN; w.slot += 150n;
    await src.tick();
  }
}
/** Lists `p` as a pool somebody found by search (on-demand: not configured, so the full floor applies) and warms it for 6 minutes. */
async function listed(w, src, p, sol = 500n * SOL) {
  src.addOnDemand({ pool: p.pool, symbol: "JELLY" });
  await minutes(w, src, 6, { p, sol });
  assert.equal(src.discoverQuotes().length >= 1, true, "the pool is listed and priced");
}

test("the rules: ten minutes drained, fifteen broken, twelve hours without a swap, a day off the list", () => {
  assert.deepEqual(DELIST_RULES, RULES);
});

test("listing filter: a thin pool is never listed, never delisted either (no market ever existed), and cannot come back for 6 h", async () => {
  const w = world(), thin = w.pump(80n * SOL, 10n ** 12n), src = mk(w);
  src.addPools([{ pool: thin.pool }]);
  await minutes(w, src, 2);
  assert.equal(src.poolCount(), 0); assert.equal(src.discoverQuotes().length, 0); assert.deepEqual(src.takeDelisted(), []);
  assert.equal(src.addPools([{ pool: thin.pool }]), 0);
});

test("drained: a listed pool under the floor is DELISTED only after 10 minutes of it, at the last healthy price, and is blocked for a day", async () => {
  const w = world(), p = w.pump(500n * SOL, 10n ** 12n), src = mk(w);
  await listed(w, src, p);
  const goodPx = src.discoverQuotes()[0].view.twap;
  w.setReserves(p, 2n * SOL, 10n ** 12n); // the rug: all but 2 SOL leaves the pool in one go (price collapses 250x)
  await minutes(w, src, 9);
  assert.equal(src.poolCount(), 1, "9 minutes under the floor is not enough");
  assert.deepEqual(src.takeDelisted(), []);
  assert.equal(statusOf(src, p.pool).state, "unavailable"); assert.equal(statusOf(src, p.pool).reason, "low_liquidity"); assert.equal(statusOf(src, p.pool).unhealthy, "drained");
  await minutes(w, src, 2);
  assert.equal(src.poolCount(), 0, "delisted");
  const [n, ...rest] = src.takeDelisted();
  assert.equal(rest.length, 0); assert.equal(n.reason, "drained"); assert.equal(n.pool, p.pool); assert.equal(n.mint, p.mint); assert.equal(n.symbol, "JELLY"); assert.equal(n.decimals, 6);
  assert.equal(n.price.twapQ64 > 0n, true);
  assert.ok(n.price.twapQ64 > goodPx / 2n && n.price.twapQ64 < goodPx * 2n, "settles at the pre-drain price, not the rugged 2 SOL one");
  assert.ok(n.price.solLamports >= 500n * SOL);
  assert.equal(src.discoverQuotes().length, 0, "no longer listed");
  // blocked: not by discovery, not forced, not pinned, not on demand, not restored
  assert.equal(src.isBlocked(p.pool), true);
  assert.equal(src.addPools([{ pool: p.pool }]), 0); assert.equal(src.addPools([{ pool: p.pool }], true), 0); assert.equal(src.addPinned([{ pool: p.pool }]), 0);
  assert.equal(src.addOnDemand({ pool: p.pool }), "delisted");
  w.now += 23 * HOUR; assert.equal(src.isBlocked(p.pool), true);
  w.now += 2 * HOUR; assert.equal(src.isBlocked(p.pool), false, "after the block it may be listed again, but only through the normal listing checks");
});

test("no flapping: a pool hovering around the floor, or dipping under it for 9 minutes at a time, is never delisted", async () => {
  const w = world(), p = w.pump(500n * SOL, 10n ** 12n), src = mk(w);
  await listed(w, src, p);
  for (let round = 0; round < 6; round++) {
    w.setReserves(p, 250n * SOL, 10n ** 12n); await minutes(w, src, 9);      // 9 minutes under
    w.setReserves(p, 320n * SOL, 10n ** 12n); await minutes(w, src, 1);      // one good read restarts the clock
    assert.equal(src.poolCount(), 1, `round ${round}`);
  }
  for (let i = 0; i < 40; i++) { w.setReserves(p, i % 2 ? 290n * SOL : 310n * SOL, 10n ** 12n); await minutes(w, src, 1); } // 290 / 310 around 300
  assert.equal(src.poolCount(), 1); assert.deepEqual(src.takeDelisted(), []);
  // and when it then STAYS under, the clock runs from the last good read
  w.setReserves(p, 250n * SOL, 10n ** 12n); await minutes(w, src, 12);
  assert.equal(src.takeDelisted().length, 1);
});

test("one bad read is not enough: three reads in a row over the 10 minutes are needed (a slow crank cannot delist on a single sample)", async () => {
  const w = world(), p = w.pump(500n * SOL, 10n ** 12n), src = mk(w);
  await listed(w, src, p);
  w.setReserves(p, 1n * SOL, 10n ** 12n);
  w.now += 5 * MIN; await src.tick();      // first bad read
  w.now += 6 * MIN; await src.tick();      // second, 11 minutes after the first? no: 6 minutes after
  w.now += 6 * MIN; await src.tick();      // third read, 12 minutes after the first
  assert.equal(src.takeDelisted().length, 1);
  const w2 = world(), p2 = w2.pump(500n * SOL, 10n ** 12n), s2 = mk(w2);
  await listed(w2, s2, p2);
  w2.setReserves(p2, 1n * SOL, 10n ** 12n);
  w2.now += 5 * MIN; await s2.tick();     // a first bad read
  w2.now += 20 * MIN; await s2.tick();    // a long gap, then a second one: only 2 reads, however old the first
  assert.equal(s2.takeDelisted().length, 0, "two reads are not a sustained condition");
  w2.now += MIN; await s2.tick();
  assert.equal(s2.takeDelisted().length, 1);
});

test("an RPC outage never delists anything (errors are not evidence about the pool), and a healthy pool is untouched after it", async () => {
  const w = world(), p = w.pump(500n * SOL, 10n ** 12n), src = mk(w);
  await listed(w, src, p);
  w.fail = true; await minutes(w, src, 120, { p });
  assert.equal(src.poolCount(), 1); assert.deepEqual(src.takeDelisted(), []);
  assert.equal(statusOf(src, p.pool).reason, "rpc_error");
  w.fail = false; await minutes(w, src, 3, { p });
  assert.equal(src.poolCount(), 1); assert.notEqual(statusOf(src, p.pool).state, "unavailable");
});

test("broken: a pool that stops being readable (closed account) is delisted after 15 minutes; a pool that comes back in time is not", async () => {
  const w = world(), p = w.pump(500n * SOL, 10n ** 12n), q = w.pump(500n * SOL, 10n ** 12n), src = mk(w);
  await listed(w, src, p);
  src.addOnDemand({ pool: q.pool, symbol: "OTHER" }); await minutes(w, src, 6, { p, sol: 500n * SOL });
  const saved = new Map(w.accounts);
  w.accounts.delete(p.pool); w.accounts.delete(q.pool);
  await minutes(w, src, 14);
  assert.equal(src.poolCount(), 2); assert.equal(statusOf(src, p.pool).unhealthy, "broken");
  for (const x of [p, q]) w.accounts.set(x.pool, saved.get(x.pool)); // back after 14 minutes
  await minutes(w, src, 3);
  assert.equal(src.poolCount(), 2); assert.equal(statusOf(src, p.pool).unhealthy, undefined, "the clock restarted");
  w.accounts.delete(p.pool); // gone again, for good this time
  await minutes(w, src, 17);
  const d = src.takeDelisted(); assert.deepEqual(d.map((x) => [x.pool, x.reason]), [[p.pool, "broken"]]);
  assert.equal(src.poolCount(), 1, "the other pool is still gone-and-unread but its clock restarted too");
});

test("inactive: no swap at all for 12 hours delists a pool whatever it holds; any change in the vaults restarts the count", async () => {
  const w = world(), p = w.pump(500n * SOL, 10n ** 12n), src = mk(w, { crankMs: MIN });
  await listed(w, src, p);
  await minutes(w, src, 11 * 60, { jitter: false }); // 11 hours of nothing
  assert.equal(src.poolCount(), 1);
  w.setReserves(p, 500n * SOL, 10n ** 12n + 5n); await minutes(w, src, 1, { jitter: false }); // a swap
  await minutes(w, src, 11 * 60, { jitter: false });
  assert.equal(src.poolCount(), 1, "the 12 hours count from the last swap");
  await minutes(w, src, 70, { jitter: false });
  const [n] = src.takeDelisted();
  assert.equal(n.reason, "inactive"); assert.match(n.detail, /no swap for 12 h/); assert.equal(src.poolCount(), 0);
  assert.ok(n.price.twapQ64 > 0n, "an inactive pool still has a valid price to settle at");
});

test("configured pools are exempt from the listing floor but are delisted when drained to a tenth of it; a pinned pool (a held position after a restart) gets the full floor", async () => {
  const w = world(), conf = w.pump(100n * SOL, 10n ** 12n), pin = w.pump(100n * SOL, 10n ** 12n), src = mk(w, { exposure: () => [pin.mint] });
  src.addPools([{ pool: conf.pool, symbol: "CONF" }], true);
  src.addPinned([{ pool: pin.pool, symbol: "PIN" }]);
  await minutes(w, src, 4, { p: conf, sol: 100n * SOL });
  assert.notEqual(statusOf(src, conf.pool).reason, "low_liquidity", "100 SOL is fine for a configured pool");
  assert.equal(statusOf(src, pin.pool).reason, "low_liquidity", "the pinned one is under the 300 SOL floor");
  w.setReserves(conf, 10n * SOL, 10n ** 12n); await minutes(w, src, 12);
  const got = src.takeDelisted().map((x) => [x.symbol, x.reason]);
  assert.deepEqual(got.sort(), [["CONF", "drained"], ["PIN", "drained"]]);
});

test("a pool somebody holds is not dropped at once when drained (it goes through the clock) and is delisted without a price if it was never healthy in this process", async () => {
  const w = world(), p = w.pump(5n * SOL, 10n ** 12n); // restarted straight into an already drained pool
  const src = mk(w, { exposure: () => [p.mint] });
  src.addPinned([{ pool: p.pool, symbol: "HELD" }]);
  await minutes(w, src, 5);
  assert.equal(src.poolCount(), 1, "held, so not dropped on the first read like an unheld thin pool");
  await minutes(w, src, 7);
  const [n] = src.takeDelisted();
  assert.equal(n.reason, "drained"); assert.equal(n.price, undefined);
});

// ---- the engine's settlement ----
test("engine delistSettle: closes at the given price with no fee and no band; a loser is floored at zero; OI and trader collateral are released", () => {
  const clock = { slot: 1000n, ts: 1000n };
  const vault = E.newVault({ solUsdE6: 100_000_000n, solUsdTs: 1000n });
  E.lpDeposit(vault, { owner: "lp", shares: 0n }, 100_000n * 1_000_000n);
  const px = 100n << 64n;
  const market = E.createMarket({ mint: "m", curve: "c", creator: "", clock, anchorQ64: px }); E.graduateMarket(market, px, 1n << 64n, clock);
  const view = { twap: px, spot: px, solReserve: 10_000n * SOL, warming: false };
  const open = (owner, side) => { const pos = E.emptyPosition(owner, "m", side); const r = E.increasePosition({ vault, market, pos, view, clock }, { side, collateral: 100n * 1_000_000n, sizeUsd: 200n * 1_000_000n, acceptablePriceQ64: side === 0 ? px * 2n : 1n }); assert.equal(r.status, "filled"); return pos; };
  const long = open("a", 0), short = open("b", 1);
  const balBefore = vault.balance, colLong = long.collateral, colShort = short.collateral; // the open fee came out of the collateral already
  const f = E.delistSettle({ vault, market, pos: long, clock }, px * 12n / 10n); // +20% on a 200 USDC position: +40 USDC
  assert.equal(f.kind, "delist"); assert.equal(f.fee, 0n); assert.equal(f.px, px * 12n / 10n);
  assert.equal(f.payout, colLong + 40_000_000n); assert.equal(long.sizeUsd, 0n);
  assert.equal(vault.balance, balBefore - f.payout);
  const g = E.delistSettle({ vault, market, pos: short, clock }, px * 12n / 10n); // the short lost 40 of its 100
  assert.equal(g.payout, colShort - 40_000_000n); assert.equal(g.fee, 0n);
  assert.equal(market.oiLong, 0n); assert.equal(market.oiShort, 0n); assert.equal(vault.traderCollateral, 0n);
  // a wipe-out is floored at zero (equity never negative), the shortfall booked as bad debt
  const loser = open("c", 0);
  const h = E.delistSettle({ vault, market, pos: loser, clock }, px / 10n); assert.equal(h.payout, 0n); assert.ok(market.ledger.badDebt > 0n);
  assert.throws(() => E.delistSettle({ vault, market, pos: loser, clock }, px), /NoPosition/);
  assert.throws(() => E.delistSettle({ vault, market, pos: open("d", 0), clock }, 0n), /BadArgs|positive/);
});

// ---- the service, end to end ----
const SMALL = { delist: { lowLiqMs: 10 * MIN } };
const order = (T, mint, body) => T.call("POST", "/paper/orders", { token: T.token, body: { mint, side: "long", action: "open", collateral: "100", size: "200", acceptablePriceQ64: "999999999999999999999999999", ...body } });
async function warmUpWithPositions() {
  const T = await paperWorld({ pools: [(w) => w.pump(2_000n * SOL, 10n ** 12n)], extOpts: { minLiqLamports: FLOOR, ...SMALL } });
  const p = T.made[0], mint = p.mint;
  await T.crank(62);
  const long = await order(T, mint), short = await order(T, mint, { side: "short", acceptablePriceQ64: "1" });
  assert.equal(long.json.status, "filled", JSON.stringify(long.json)); assert.equal(short.json.status, "filled", JSON.stringify(short.json));
  return { T, p, mint };
}
test("a drained market: positions are settled at the last valid price with a visible 'delist' row and no fee, resting orders refunded, the market vanishes and refuses orders", async () => {
  const { T, p, mint } = await warmUpWithPositions();
  try {
    // a resting limit order too (a buy far below the market: it stays open)
    const lim = await T.call("POST", "/paper/orders", { token: T.token, body: { mint, type: "limit", side: "long", action: "open", collateral: "50", size: "100", limitPriceQ64: "1" } });
    assert.equal(lim.status, 200, JSON.stringify(lim.json));
    const before = (await T.call("GET", "/paper/account", { token: T.token })).json;
    assert.equal(before.positions.length, 2);
    const listedBefore = (await T.call("GET", "/paper/markets", { token: T.token })).json.markets.find((m) => m.mint === mint);
    assert.ok(listedBefore);
    // the price moves up 10% (reserves: less SOL per token... keep SOL deep), then the pool is drained
    T.w.setReserves(p, 2_200n * SOL, 10n ** 12n); await T.crank(6);
    const goodSpot = T.cache.get(mint).quote.view.twap;
    T.w.setReserves(p, 1n * SOL, 10n ** 12n); // rugged: 1 SOL left
    await T.crank(9, MIN);
    assert.equal((await T.call("GET", "/paper/account", { token: T.token })).json.positions.length, 2, "9 minutes: still open");
    await T.crank(3, MIN);
    const after = (await T.call("GET", "/paper/account", { token: T.token })).json;
    assert.equal(after.positions.length, 0, "settled");
    // trade log: two delist rows, no fee, at a pre-drain price
    const trades = (await T.call("GET", "/paper/trades?limit=10", { token: T.token })).json.trades.filter((t) => t.kind === "delist");
    assert.equal(trades.length, 2);
    for (const t of trades) { assert.equal(Number(t.fee), 0); assert.match(t.note, /delisted \(pool drained\)/); assert.equal(t.symbol, mint.slice(0, 4), "symbol and decimals come from the delisting record"); assert.equal(t.decimals, 6); }
    const px = BigInt(trades[0].fillQ64); assert.equal(BigInt(trades[1].fillQ64), px);
    assert.ok(px > goodSpot / 2n && px < goodSpot * 2n, "the pre-drain TWAP, not the rugged price");
    const long = trades.find((t) => t.side === "long"), short = trades.find((t) => t.side === "short");
    assert.ok(Number(long.pnl) > Number(short.pnl), "a long gained, a short lost, at the settlement price");
    // the resting order was cancelled and refunded
    const orders = (await T.call("GET", "/paper/orders?status=all", { token: T.token })).json.orders;
    assert.equal(orders.find((o) => o.status === "cancelled") !== undefined, true);
    assert.equal(orders.some((o) => o.status === "open"), false);
    const settledCash = Number(after.cash);
    assert.ok(settledCash > Number(before.cash), "collateral came back to cash");
    // gone from the list, the market page says 410 delisted, orders are refused with the reason
    assert.equal((await T.call("GET", "/paper/markets", { token: T.token })).json.markets.some((m) => m.mint === mint), false);
    assert.equal((await T.call("GET", "/paper/markets", {})).json.markets.some((m) => m.mint === mint), false, "also the anonymous list");
    let r = await T.call("GET", `/paper/markets/${mint}`, { token: T.token }); assert.equal(r.status, 410); assert.equal(r.json.error.code, "market_delisted"); assert.match(r.json.error.message, /pool drained/);
    r = await T.call("GET", `/paper/markets/${mint}`, {}); assert.equal(r.status, 410);
    for (const body of [{}, { side: "short", acceptablePriceQ64: "1" }, { action: "close" }, { type: "limit", limitPriceQ64: "1" }]) {
      r = await order(T, mint, body); assert.equal(r.status, 409, JSON.stringify(body)); assert.equal(r.json.error.code, "market_delisted");
    }
    // the delisted list: the market, and what was settled for me
    const d = (await T.call("GET", "/paper/delisted", { token: T.token })).json;
    assert.equal(d.markets.length, 1); assert.equal(d.markets[0].mint, mint); assert.equal(d.markets[0].reason, "drained"); assert.equal(d.markets[0].reasonText, "pool drained");
    assert.equal(d.mine.length, 2); assert.deepEqual(d.mine.map((m) => m.side).sort(), ["long", "short"]);
    assert.equal((await T.call("GET", "/paper/delisted", {})).status, 401, "signed in only");
    // the books balance: nothing left open on the market, trader collateral released
    const m = T.pstore.getMarket(mint); assert.equal(m.oiLong, 0n); assert.equal(m.oiShort, 0n);
    assert.equal(T.pstore.positionsIn(mint).length, 0); assert.equal(T.pstore.getVault().traderCollateral, 0n);
    // and the pool cannot come back
    assert.equal(T.ext.isBlocked(p.pool), true);
    await T.crank(5, MIN); assert.equal(T.ext.poolCount(), 0);
  } finally { T.close(); }
});

test("a flapping pool never reaches settlement: positions stay open through a 9-minute dip", async () => {
  const { T, p, mint } = await warmUpWithPositions();
  try {
    for (let i = 0; i < 3; i++) {
      T.w.setReserves(p, 5n * SOL, 10n ** 12n + BigInt(i)); await T.crank(9, MIN);
      T.w.setReserves(p, 2_000n * SOL, 10n ** 12n + BigInt(i) + 50n); await T.crank(2, MIN);
    }
    assert.equal((await T.call("GET", "/paper/account", { token: T.token })).json.positions.length, 2);
    assert.equal(T.pstore.getDelisted(mint), null);
  } finally { T.close(); }
});

test("a stale market is not listed: an external pool not read for 10 minutes drops out of the list (RPC down) and comes back when it is read again; nothing is settled or delisted", async () => {
  const { T, p, mint } = await warmUpWithPositions();
  try {
    const listedNow = async () => (await T.call("GET", "/paper/markets", { token: T.token })).json.markets.some((m) => m.mint === mint);
    assert.equal(await listedNow(), true);
    T.w.fail = true; await T.crank(8, MIN);
    assert.equal(await listedNow(), true, "8 minutes: still listed");
    await T.crank(4, MIN);
    assert.equal(await listedNow(), false, "12 minutes unread: hidden");
    assert.equal((await T.call("GET", "/paper/account", { token: T.token })).json.positions.length, 2, "positions untouched");
    assert.equal(T.pstore.getDelisted(mint), null);
    T.w.fail = false; T.w.setReserves(p, 2_000n * SOL, 10n ** 12n + 7n); await T.crank(3, MIN);
    assert.equal(await listedNow(), true);
  } finally { T.close(); }
});

test("a held market with an unreadable pool is delisted after 15 minutes and settled at the last good price; the delisting survives a restart (block list from the store)", async () => {
  const { T, p, mint } = await warmUpWithPositions();
  try {
    T.w.accounts.delete(p.pool);
    await T.crank(16, MIN);
    assert.equal((await T.call("GET", "/paper/account", { token: T.token })).json.positions.length, 0);
    const rec = T.pstore.getDelisted(mint); assert.equal(rec.reason, "broken"); assert.equal(rec.priceSource, "twap"); assert.equal(rec.positions, 2); assert.equal(rec.pool, p.pool);
    // a restart: setup re-reads the saved block list before it re-adds anything
    const { externalSource } = await import("../dist/paper/setup.js");
    const hooks = { store: { exposedMints: () => [], openOrderMints: () => [], triggerMints: () => [], getMeta: () => null, setMeta: () => {}, delistedList: (n) => T.pstore.delistedList(n) } };
    const ringside = { async discover() { return []; }, async read() { return { slot: 1n, quotes: [] }; }, async solUsd() { return null; } };
    externalSource(ringside, T.w.rpc, T.w.limiter, { PAPER_EXTERNAL_DISCOVERY: "1", PAPER_EXTERNAL_POOLS: p.pool }, "mainnet", 5000, () => {}, [p.pool], hooks);
    assert.equal(hooks.ext.isBlocked(p.pool), true); assert.equal(hooks.ext.poolCount(), 0, "neither configured nor pinned: the block wins");
  } finally { T.close(); }
});

// ---- admission: sustained liquidity, rug detection, listing sanity ----
import { ADMIT_RULES, LISTING_RULES, listingProblem, pickPools, parseGeckoPools } from "../dist/paper/external.js";
test("admission rules", () => {
  assert.deepEqual(ADMIT_RULES, { sustainMs: 5 * MIN, liqDropPct: 80, liqDropWindowMs: 6 * HOUR });
  assert.deepEqual(LISTING_RULES, { minAgeMs: 3 * HOUR, maxTurnover: 100, maxDropPct: 80 });
});

test("sustained liquidity: a DISCOVERED pool is listed only after 5 minutes at or over the floor on every read; one dip restarts the clock; a searched pool is listed at once but cannot trade until it has held that long", async () => {
  const w = world(), a = w.pump(500n * SOL, 10n ** 12n), b = w.pump(500n * SOL, 10n ** 12n), c = w.pump(500n * SOL, 10n ** 12n), src = mk(w, { crankMs: MIN });
  src.addPools([{ pool: a.pool, symbol: "STEADY" }, { pool: b.pool, symbol: "DIPPY" }]);
  src.addOnDemand({ pool: c.pool, symbol: "SEARCHED" });
  const names = () => src.discoverQuotes().map((q) => q.symbol).sort();
  for (let i = 0; i < 4; i++) { w.setReserves(a, 500n * SOL, 10n ** 12n + BigInt(i)); w.setReserves(b, 500n * SOL, 10n ** 12n + BigInt(i)); await minutes(w, src, 1); }
  assert.deepEqual(names(), ["SEARCHED"], "4 minutes: the discovered pools are not listed yet");
  assert.equal(src.discoverQuotes()[0].view.warming, true, "a searched pool is listed but warming");
  w.setReserves(b, 100n * SOL, 10n ** 12n); await minutes(w, src, 1); // DIPPY dips under the floor for one read
  w.setReserves(b, 500n * SOL, 10n ** 12n + 9n); w.setReserves(a, 500n * SOL, 10n ** 12n + 9n);
  await minutes(w, src, 2);
  assert.deepEqual(names(), ["SEARCHED", "STEADY"], "STEADY has held 5+ minutes; DIPPY restarted its clock");
  for (let i = 0; i < 6; i++) { w.setReserves(b, 500n * SOL, 10n ** 12n + BigInt(20 + i)); w.setReserves(a, 500n * SOL, 10n ** 12n + BigInt(20 + i)); w.setReserves(c, 500n * SOL, 10n ** 12n + BigInt(20 + i)); await minutes(w, src, 1); }
  assert.deepEqual(names(), ["DIPPY", "SEARCHED", "STEADY"]);
  assert.ok(src.discoverQuotes().every((q) => q.view.warming === false || q.symbol === "SEARCHED"));
});

test("a drained-then-refilled pool trick: liquidity pumped in for one read is not enough to be listed", async () => {
  const w = world(), p = w.pump(100n * SOL, 10n ** 12n), src = mk(w, { crankMs: MIN });
  src.addPools([{ pool: p.pool, symbol: "BAIT" }]);
  await minutes(w, src, 1); w.setReserves(p, 900n * SOL, 10n ** 12n); await minutes(w, src, 1); // one deep read
  w.setReserves(p, 100n * SOL, 10n ** 12n); await minutes(w, src, 8);
  assert.equal(src.discoverQuotes().length, 0);
  assert.equal(src.poolCount(), 0, "and it was never worth keeping");
});

test("rug in progress: real SOL down more than 80% from its peak within 6 h is treated as drained even when what is left is over the floor; a 70% fall is not", async () => {
  const w = world(), p = w.pump(5_000n * SOL, 10n ** 12n), q = w.pump(5_000n * SOL, 10n ** 12n), src = mk(w);
  src.addOnDemand({ pool: p.pool, symbol: "RUGGED" }); src.addOnDemand({ pool: q.pool, symbol: "DIPPED" });
  await minutes(w, src, 6);
  w.setReserves(q, 1_500n * SOL, 10n ** 12n); // -70%: fine
  w.setReserves(p, 900n * SOL, 10n ** 12n);   // -82%: over the 300 SOL floor, but a rug
  await minutes(w, src, 2);
  assert.equal(statusOf(src, p.pool).reason, "liquidity_collapse"); assert.equal(statusOf(src, p.pool).state, "unavailable");
  assert.notEqual(statusOf(src, q.pool).reason, "liquidity_collapse");
  await minutes(w, src, 10);
  const d = src.takeDelisted();
  assert.deepEqual(d.map((x) => [x.symbol, x.reason]), [["RUGGED", "drained"]]); assert.match(d[0].detail, /fell from 5000 to 900 SOL/);
  assert.ok(d[0].price.solLamports >= 5_000n * SOL, "settles at the price before the rug");
  assert.equal(src.poolCount(), 1);
});

test("rug check is by window: a pool that fell 80% more than 6 h ago and stayed there is a different, smaller pool (peak forgotten)", async () => {
  const w = world(), p = w.pump(5_000n * SOL, 10n ** 12n), src = mk(w, { crankMs: 10 * MIN, admit: { liqDropWindowMs: 6 * HOUR } });
  src.addOnDemand({ pool: p.pool, symbol: "OLD" });
  for (let i = 0; i < 2; i++) { w.setReserves(p, 5_000n * SOL, 10n ** 12n + BigInt(i)); await minutes(w, src, 1); }
  w.setReserves(p, 900n * SOL, 10n ** 12n);
  w.now += 7 * HOUR; await src.tick(); // first read after the window: the old peak is out of it
  assert.notEqual(statusOf(src, p.pool)?.reason, "liquidity_collapse");
});

test("listingProblem / pickPools: too new, wash volume and crashed pools are refused; a missing figure is never held against a pool", () => {
  const now = 1_800_000_000_000, r = LISTING_RULES;
  assert.equal(listingProblem({}, r, now), null, "nothing known: fine");
  assert.match(listingProblem({ createdMs: now - 30 * MIN }, r, now), /^too_new/);
  assert.equal(listingProblem({ createdMs: now - 4 * HOUR }, r, now), null);
  assert.match(listingProblem({ volume24hUsd: 900_000_000, liquidityUsd: 2_000_000 }, r, now), /^suspicious_volume: 24 h volume is 450x/);
  assert.equal(listingProblem({ volume24hUsd: 900_000_000, liquidityUsd: 0 }, r, now), null, "liquidity unknown: not judged here (the chain decides)");
  assert.equal(listingProblem({ volume24hUsd: 50_000_000, liquidityUsd: 1_000_000 }, r, now), null, "50x turnover is busy, not wash");
  assert.match(listingProblem({ priceChange24hPct: -91 }, r, now), /^crashed: price down 91%/);
  assert.equal(listingProblem({ priceChange24hPct: -60 }, r, now), null); assert.equal(listingProblem({ priceChange24hPct: 400 }, r, now), null);
  assert.equal(listingProblem({ createdMs: now - 60_000, priceChange24hPct: -99 }, { minAgeMs: 0, maxTurnover: 0, maxDropPct: 0 }, now), null, "every check can be switched off with 0");
  const row = (symbol, o) => ({ pool: key(), mint: key(), symbol, volume24hUsd: 1e6, liquidityUsd: 1e6, ...o });
  const picked = pickPools([row("FINE", {}), row("NEW", { createdMs: now - 10 * MIN }), row("WASH", { volume24hUsd: 5e9 }), row("RUG", { priceChange24hPct: -95 }), row("UNK", { liquidityUsd: 0, volume24hUsd: 5e9 })], { max: 10, rules: r, nowMs: now });
  assert.deepEqual(picked.map((x) => x.symbol).sort(), ["FINE", "UNK"]);
  assert.equal(pickPools([row("NEW", { createdMs: now - 10 * MIN })], { max: 10 }).length, 1, "no rules, no filter (the backtest's fetcher)");
});

test("GeckoTerminal discovery carries price_change_percentage.h24", () => {
  const p = key(), page = { data: [{ attributes: { address: p, name: "RUG / SOL", reserve_in_usd: "90000", volume_usd: { h24: "200000" }, price_change_percentage: { h24: "-93.5" } }, relationships: { base_token: { data: { id: "solana_" + key() } }, quote_token: { data: { id: "solana_" + "So11111111111111111111111111111111111111112" } }, dex: { data: { id: "pumpswap" } } } }] };
  assert.equal(parseGeckoPools(page, "pumpswap", 0)[0].priceChange24hPct, -93.5);
});
