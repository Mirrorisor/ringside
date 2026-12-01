// PAPER stop-loss / take-profit and resting limit orders: validation, triggers, retries, liquidation precedence, reservation, cancel, expiry, restart, routes.
// Temp DB, scripted price source, no network. Run: npx tsc --outDir dist && node --test test/paper-orders.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setup, Q, long, short, code, LEGACY, T0, PaperService, PaperStore, SocialStore } from "./paper-harness.mjs";
import { triggerProblem, triggerHit, limitCrossed } from "../dist/paper/triggers.js";

const S = (n) => Q(n).toString();
const pos = async (w, u) => (await w.call("GET", "/paper/positions", { token: u.token })).json.positions;
const cash = async (w, u) => Number((await w.call("GET", "/paper/account", { token: u.token })).json.cash);
const patch = (w, u, side, body, mint = w.mint) => w.call("PATCH", `/paper/positions/${mint}/${side}`, { token: u.token, body });
const limit = (w, u, body) => w.order(u, { type: "limit", side: "long", action: "open", collateral: "100", size: "150", limitPriceQ64: S(95), ...body });
const trades = async (w, u) => (await w.call("GET", "/paper/trades", { token: u.token })).json.trades;
/** One crank after the clock moved a little (the cache needs a fresh read). */
const tick = async (w, ms = 5_000) => { w.advance(ms); return w.svc.crank(); };

test("pure rules: which side of the mark each level may sit, and when it is hit", () => {
  assert.equal(triggerProblem(0, "sl", Q(90), [Q(100)]), null);
  assert.match(triggerProblem(0, "sl", Q(100), [Q(100)]), /below/);
  assert.equal(triggerProblem(0, "tp", Q(110), [Q(100)]), null);
  assert.match(triggerProblem(0, "tp", Q(100), [Q(100)]), /above/);
  assert.equal(triggerProblem(1, "sl", Q(110), [Q(100)]), null);
  assert.match(triggerProblem(1, "sl", Q(90), [Q(100)]), /above/);
  assert.equal(triggerProblem(1, "tp", Q(90), [Q(100)]), null);
  assert.match(triggerProblem(1, "tp", Q(110), [Q(100)]), /below/);
  assert.match(triggerProblem(0, "sl", 0n, [Q(100)]), /positive/);
  // a limit order's level has to clear both the mark and the limit
  assert.match(triggerProblem(0, "sl", Q(92), [Q(100), Q(90)]), /below/);
  assert.equal(triggerProblem(0, "sl", Q(85), [Q(100), Q(90)]), null);
  assert.equal(triggerHit(0, "sl", Q(90), Q(90)), true); assert.equal(triggerHit(0, "sl", Q(91), Q(90)), false);
  assert.equal(triggerHit(0, "tp", Q(110), Q(110)), true); assert.equal(triggerHit(0, "tp", Q(109), Q(110)), false);
  assert.equal(triggerHit(1, "sl", Q(110), Q(110)), true); assert.equal(triggerHit(1, "tp", Q(90), Q(90)), true); assert.equal(triggerHit(1, "tp", Q(91), Q(90)), false);
  assert.equal(limitCrossed(0, Q(95), Q(95)), true); assert.equal(limitCrossed(0, Q(96), Q(95)), false);
  assert.equal(limitCrossed(1, Q(105), Q(105)), true); assert.equal(limitCrossed(1, Q(104), Q(105)), false);
});

test("validation: a long's SL sits below the mark and TP above; a short is the reverse; null clears; bad input is refused", async () => {
  const w = await setup();
  const u = await w.login();
  assert.equal((await patch(w, u, "long", { stopLossQ64: S(90) })).status, 404, "no position yet");
  await w.order(u, long("100", "150"));
  for (const [body, why] of [[{ stopLossQ64: S(100) }, "SL at the mark"], [{ stopLossQ64: S(110) }, "SL above the mark"], [{ takeProfitQ64: S(100) }, "TP at the mark"], [{ takeProfitQ64: S(90) }, "TP below the mark"], [{ stopLossQ64: "0" }, "zero"]]) {
    const r = await patch(w, u, "long", body);
    assert.equal(r.status, 400, why); assert.equal(code(r), "invalid_trigger", why);
  }
  assert.equal(code(await patch(w, u, "long", {})), "invalid_trigger");
  assert.equal(code(await patch(w, u, "long", { stopLossQ64: 90 })), "invalid_price", "numbers are not Q64 strings");
  assert.equal(code(await patch(w, u, "long", { stopLossQ64: S(90), size: "1" })), "unknown_field");
  assert.equal((await w.call("GET", `/paper/positions/${w.mint}/long`, { token: u.token })).status, 405);
  assert.equal((await patch(w, u, "sideways", { stopLossQ64: S(90) })).status, 404);
  const ok = await patch(w, u, "long", { stopLossQ64: S(90), takeProfitQ64: S(120) });
  assert.equal(ok.status, 200); assert.equal(ok.json.paper, true);
  assert.equal(ok.json.position.stopLossQ64, S(90)); assert.equal(ok.json.position.takeProfitQ64, S(120));
  // an untouched level stays; null clears one
  assert.equal((await patch(w, u, "long", { stopLossQ64: null })).json.position.stopLossQ64, null);
  assert.equal((await pos(w, u))[0].takeProfitQ64, S(120));
  // no position on the other side
  assert.equal((await patch(w, u, "short", { stopLossQ64: S(110) })).status, 404);
  // a short
  await w.order(u, short("100", "150"));
  assert.equal(code(await patch(w, u, "short", { stopLossQ64: S(90) })), "invalid_trigger");
  assert.equal(code(await patch(w, u, "short", { takeProfitQ64: S(110) })), "invalid_trigger");
  assert.equal((await patch(w, u, "short", { stopLossQ64: S(110), takeProfitQ64: S(80) })).status, 200);
  // at open: an invalid level refuses the whole order and takes nothing
  const before = await cash(w, u);
  const bad = await w.order(u, long("50", "60", { stopLossQ64: S(120) }));
  assert.equal(bad.status, 400); assert.equal(code(bad), "invalid_trigger");
  assert.equal(await cash(w, u), before);
  assert.equal(code(await w.order(u, { side: "long", action: "close", referencePriceQ64: S(100), stopLossQ64: S(90) })), "invalid_trigger");
  // at open: a valid level is stored with the fill
  const v = await w.login();
  const o = await w.order(v, long("100", "150", { stopLossQ64: S(90), takeProfitQ64: S(110) }));
  assert.equal(o.json.status, "filled"); assert.equal(o.json.position.stopLossQ64, S(90)); assert.equal(o.json.position.takeProfitQ64, S(110));
  // closing by hand drops the levels
  await w.order(v, { side: "long", action: "close", referencePriceQ64: S(100) });
  assert.equal(w.store.database.prepare("SELECT COUNT(*) AS c FROM paper_triggers WHERE owner = ?").get(v.wallet).c, 0);
  w.close();
});

test("trigger on cross: SL and TP close at the engine price, log trigger sl / tp, oldest position first", async () => {
  const w = await setup();
  const a = await w.login(), b = await w.login(), c = await w.login();
  await w.order(a, long("100", "150", { stopLossQ64: S(90) }));
  w.advance(1_000, 5n);
  await w.order(b, long("100", "150", { takeProfitQ64: S(110) }));
  await w.order(c, long("100", "150", { stopLossQ64: S(80) }));
  let rep = await tick(w);
  assert.equal(rep.triggers, 0, "nothing is hit at the entry price");
  w.fake.price(w.mint, Q(88));
  rep = await tick(w);
  assert.equal(rep.triggers, 1);
  assert.equal((await pos(w, a)).length, 0); assert.equal((await pos(w, c)).length, 1, "c's SL at 80 is not hit at 88");
  const la = (await trades(w, a))[0];
  assert.equal(la.kind, "close"); assert.equal(la.trigger, "sl");
  assert.ok(Number(la.fillQ64) > 0 && BigInt(la.fillQ64) <= Q(90) && BigInt(la.fillQ64) >= (Q(90) * 97n) / 100n, "filled inside the 3% trigger slippage");
  assert.ok(Number(la.pnl) < 0);
  assert.equal(w.store.database.prepare("SELECT COUNT(*) AS c FROM paper_triggers WHERE owner = ?").get(a.wallet).c, 0);
  // back up through the take-profit
  w.fake.price(w.mint, Q(112));
  rep = await tick(w);
  assert.equal(rep.triggers, 1);
  const lb = (await trades(w, b))[0];
  assert.equal(lb.trigger, "tp"); assert.ok(Number(lb.pnl) > 0);
  assert.equal((await trades(w, c)).every((t) => t.trigger === null), true, "normal fills carry no trigger");
  // the idempotent crank does nothing more
  rep = await tick(w, 0);
  assert.equal(rep.triggers, 0);
  w.close();
});

test("order of firing is oldest position first (deterministic), also within one tick", async () => {
  const w = await setup();
  const users = [await w.login(), await w.login(), await w.login()];
  for (const u of users) { await w.order(u, long("100", "150", { stopLossQ64: S(90) })); w.advance(5_000, 12n); } // past the cache TTL, so each open sees a newer slot
  w.fake.price(w.mint, Q(88));
  const rep = await tick(w);
  assert.equal(rep.triggers, 3);
  const ids = [];
  for (const u of users) ids.push((await trades(w, u))[0].id);
  assert.ok(ids[0] < ids[1] && ids[1] < ids[2], "trade ids ascend with position age");
  w.close();
});

test("a refused trigger fill stays armed, records why, and retries on the next tick", async () => {
  const w = await setup();
  const u = await w.login();
  await w.order(u, long("100", "150", { stopLossQ64: S(90) }));
  // the mark crosses the SL, but spot is far below the 3% trigger slippage: the engine refuses the price
  w.fake.price(w.mint, Q(88), Q(70));
  let rep = await tick(w);
  assert.equal(rep.triggers, 0);
  let p = (await pos(w, u))[0];
  assert.ok(p, "still open"); assert.equal(p.stopLossQ64, S(90), "still armed");
  assert.equal(p.triggerRefusal.reason, "price_out_of_bounds"); assert.ok(p.triggerRefusal.ts > 0);
  assert.equal((await trades(w, u)).length, 1, "a refusal is not a trade");
  rep = await tick(w);
  assert.equal(rep.triggers, 0); assert.equal((await pos(w, u)).length, 1);
  // spot recovers inside the slippage: the next tick fills it
  w.fake.price(w.mint, Q(88), Q(88));
  rep = await tick(w);
  assert.equal(rep.triggers, 1);
  assert.equal((await pos(w, u)).length, 0);
  assert.equal((await trades(w, u))[0].trigger, "sl");
  // PATCH clears the last refusal
  await w.order(u, long("100", "150"));
  w.fake.price(w.mint, Q(88), Q(88)); await tick(w);
  w.close();
});

test("a patched level clears its recorded refusal", async () => {
  const w = await setup();
  const u = await w.login();
  await w.order(u, long("100", "150", { stopLossQ64: S(90) }));
  w.fake.price(w.mint, Q(88), Q(70)); await tick(w);
  assert.ok((await pos(w, u))[0].triggerRefusal);
  w.fake.price(w.mint, Q(100)); w.advance(5_000);
  assert.equal((await patch(w, u, "long", { stopLossQ64: S(80) })).json.position.triggerRefusal, null);
  w.close();
});

test("liquidation takes precedence over SL / TP in the same tick", async () => {
  const w = await setup();
  const u = await w.login(), v = await w.login();
  await w.order(u, long("100", "198", { stopLossQ64: S(90) }));
  await w.order(v, long("100", "198", { takeProfitQ64: S(120) }));
  // the mark can follow only 15% a window, but the anchor catches up over elapsed windows: 12 windows in one tick takes it far under the liquidation price
  w.fake.price(w.mint, Q(40));
  w.advance(5_000, 9_000n);
  const rep = await w.svc.crank();
  assert.equal(rep.liquidations, 2); assert.equal(rep.triggers, 0);
  const log = await trades(w, u);
  assert.equal(log[0].kind, "liquidation"); assert.equal(log[0].trigger, null);
  assert.equal(log.length, 2, "open + liquidation, no SL close");
  assert.equal(w.store.database.prepare("SELECT COUNT(*) AS c FROM paper_triggers").get().c, 0, "levels die with the position");
  w.close();
});

test("limit orders: collateral is reserved when placed, fills only when the mark crosses, then the position and trade log say limit", async () => {
  const w = await setup();
  const u = await w.login();
  const c0 = await cash(w, u);
  const r = await limit(w, u, { stopLossQ64: S(85), takeProfitQ64: S(110) });
  assert.equal(r.status, 200); assert.equal(r.json.status, "placed"); assert.equal(r.json.order.status, "open");
  assert.equal(await cash(w, u), c0 - 100, "collateral reserved");
  const list = (await w.call("GET", "/paper/orders", { token: u.token })).json;
  assert.equal(list.paper, true); assert.equal(list.orders.length, 1); assert.equal(list.max, 10);
  assert.equal(list.orders[0].limitQ64, S(95)); assert.equal(list.orders[0].expiresTs - list.orders[0].createdTs, 7 * 86_400, "default expiry is 7 days");
  // not crossed at 100 or 96
  let rep = await tick(w); assert.equal(rep.limitFills, 0);
  w.fake.price(w.mint, Q(96)); rep = await tick(w); assert.equal(rep.limitFills, 0);
  assert.equal((await pos(w, u)).length, 0);
  w.fake.price(w.mint, Q(94)); rep = await tick(w);
  assert.equal(rep.limitFills, 1);
  const p = (await pos(w, u))[0];
  assert.equal(p.side, "long"); assert.equal(p.sizeUsd, "150.000000");
  assert.equal(p.stopLossQ64, S(85)); assert.equal(p.takeProfitQ64, S(110));
  assert.ok(BigInt(p.entryQ64) <= Q(95), "no worse than the limit");
  assert.equal((await trades(w, u))[0].trigger, "limit");
  const done = (await w.call("GET", "/paper/orders?status=all", { token: u.token })).json.orders[0];
  assert.equal(done.status, "filled"); assert.ok(done.tradeId > 0);
  assert.equal((await w.call("GET", "/paper/orders", { token: u.token })).json.orders.length, 0, "open list is empty");
  // reserved collateral went into the position, not back to cash
  assert.ok(Math.abs((await cash(w, u)) - (c0 - 100)) < 1e-9);
  w.close();
});

test("a short limit sells at or above its limit, and a limit can increase an existing position", async () => {
  const w = await setup();
  const u = await w.login();
  await w.order(u, short("100", "100"));
  const r = await w.order(u, { type: "limit", side: "short", action: "increase", collateral: "50", size: "60", limitPriceQ64: S(105) });
  assert.equal(r.json.status, "placed");
  w.fake.price(w.mint, Q(104)); assert.equal((await tick(w)).limitFills, 0);
  w.fake.price(w.mint, Q(106)); assert.equal((await tick(w)).limitFills, 1);
  const p = (await pos(w, u))[0];
  assert.equal(p.side, "short"); assert.equal(p.sizeUsd, "160.000000");
  assert.equal((await trades(w, u))[0].kind, "increase");
  w.close();
});

test("a crossed limit that the caps refuse stays open with the reason, and keeps its reservation", async () => {
  const w = await setup();
  const u = await w.login();
  await tick(w); // the first crank learns SOL/USD, which the caps need
  const room = (await w.call("GET", `/paper/markets/${w.mint}`, { token: u.token })).json.room.long;
  const size = (BigInt(Math.round(Number(room.maxSizeUsd) * 1e6)) + 20_000_000n).toString();
  const sizeStr = `${size.slice(0, -6)}.${size.slice(-6)}`;
  const col = String(Math.ceil(Number(sizeStr) / 2) + 5);
  const c0 = await cash(w, u);
  const r = await limit(w, u, { collateral: col, size: sizeStr });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  w.fake.price(w.mint, Q(94));
  const rep = await tick(w);
  assert.equal(rep.limitFills, 0);
  const o = (await w.call("GET", "/paper/orders", { token: u.token })).json.orders[0];
  assert.equal(o.status, "open"); assert.ok(["oi_cap", "account_cap", "skew_cap"].includes(o.reason), o.reason); assert.ok(o.reasonTs > 0);
  assert.equal(await cash(w, u), c0 - Number(col));
  // the price band: spot beyond the limit refuses too, and the order waits
  const v = await w.login();
  await limit(w, v, {});
  w.fake.price(w.mint, Q(94), Q(99)); // mark crossed, but the worst-of fill price (99) is above the 95 limit
  await tick(w);
  const ov = (await w.call("GET", "/paper/orders", { token: v.token })).json.orders[0];
  assert.equal(ov.status, "open"); assert.equal(ov.reason, "price_out_of_bounds");
  w.fake.price(w.mint, Q(94), Q(94)); assert.equal((await tick(w)).limitFills >= 1, true);
  w.close();
});

test("limit validation: at most 10 open, cash, leverage, expiry, levels, action", async () => {
  const w = await setup();
  const u = await w.login();
  for (let i = 0; i < 10; i++) assert.equal((await limit(w, u, { collateral: "10", size: "15" })).status, 200);
  const eleventh = await limit(w, u, { collateral: "10", size: "15" });
  assert.equal(eleventh.status, 409); assert.equal(code(eleventh), "too_many_orders");
  const v = await w.login();
  assert.equal(code(await limit(w, v, { collateral: "999999", size: "1000" })), "insufficient_cash");
  assert.equal(code(await limit(w, v, { collateral: "10", size: "100" })), "leverage");
  assert.equal(code(await limit(w, v, { expiresInSec: 5 })), "invalid_expiry");
  assert.equal(code(await limit(w, v, { stopLossQ64: S(96) })), "invalid_trigger", "an SL above the limit");
  assert.equal(code(await limit(w, v, { takeProfitQ64: S(97) })), "invalid_trigger", "a TP under the mark");
  assert.equal(code(await limit(w, v, { action: "close" })), "invalid_action");
  assert.equal(code(await limit(w, v, { limitPriceQ64: undefined })), "invalid_price");
  assert.equal(code(await limit(w, v, { size: "0.5", collateral: "1" })), "size_too_small");
  assert.equal(code(await w.order(v, long("10", "15", { limitPriceQ64: S(95) }))), "unknown_field", "limitPriceQ64 needs type: limit");
  assert.equal(code(await w.order(v, long("10", "15", { type: "stop" }))), "invalid_type");
  assert.equal((await w.call("GET", "/paper/orders?status=nope", { token: v.token })).status, 400);
  // the cap is per wallet
  assert.equal((await limit(w, v, {})).status, 200);
  w.close();
});

test("cancel returns the collateral; a cancelled, filled or foreign order cannot be cancelled again", async () => {
  const w = await setup();
  const u = await w.login(), v = await w.login();
  const c0 = await cash(w, u);
  const id = (await limit(w, u, {})).json.order.id;
  assert.equal(await cash(w, u), c0 - 100);
  assert.equal((await w.call("DELETE", `/paper/orders/${id}`, { token: v.token })).status, 404, "not yours");
  assert.equal((await w.call("GET", `/paper/orders/${id}`, { token: u.token })).status, 405);
  const del = await w.call("DELETE", `/paper/orders/${id}`, { token: u.token });
  assert.equal(del.status, 200); assert.equal(del.json.order.status, "cancelled");
  assert.equal(await cash(w, u), c0);
  const again = await w.call("DELETE", `/paper/orders/${id}`, { token: u.token });
  assert.equal(again.status, 409); assert.equal(code(again), "order_not_open");
  assert.equal((await w.call("DELETE", "/paper/orders/99999", { token: u.token })).status, 404);
  // a cancelled order never fills
  w.fake.price(w.mint, Q(90)); await tick(w);
  assert.equal((await pos(w, u)).length, 0);
  // filled orders cannot be cancelled
  const id2 = (await limit(w, u, {})).json.order.id;
  await tick(w);
  assert.equal(code(await w.call("DELETE", `/paper/orders/${id2}`, { token: u.token })), "order_not_open");
  w.close();
});

test("expiry: the collateral comes back when the order's time passes, whether or not the market is quoted", async () => {
  const w = await setup();
  const u = await w.login(), v = await w.login();
  const c0 = await cash(w, u);
  const o1 = (await limit(w, u, { expiresInSec: 120 })).json.order;
  await limit(w, v, { limitPriceQ64: S(80) });
  assert.equal(await cash(w, u), c0 - 100);
  let rep = await tick(w, 60_000); assert.equal(rep.expired, 0);
  rep = await tick(w, 61_000);
  assert.equal(rep.expired, 1);
  assert.equal(await cash(w, u), c0);
  const all = (await w.call("GET", "/paper/orders?status=all", { token: u.token })).json.orders;
  assert.equal(all[0].id, o1.id); assert.equal(all[0].status, "expired");
  assert.equal((await w.call("GET", "/paper/orders", { token: v.token })).json.orders.length, 1, "v's 7-day order is still open");
  // an expired order does not fill even if the price crosses afterwards
  w.fake.price(w.mint, Q(90)); await tick(w);
  assert.equal((await pos(w, u)).length, 0);
  // listing expires too (no crank needed), and 7 days really is the default
  w.advance(7 * 86_400_000, 1n);
  const lst = (await w.call("GET", "/paper/orders", { token: v.token })).json;
  assert.equal(lst.orders.length, 0);
  assert.equal(await cash(w, v), 10_000);
  w.close();
});

test("persistence: orders, levels and refusals survive a restart on the same database file, and still fire", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paper-orders-"));
  const dbPath = join(dir, "social.db");
  try {
    const w = await setup({ dbPath });
    const u = await w.login();
    await w.order(u, long("100", "150", { stopLossQ64: S(90) }));
    await limit(w, u, { collateral: "40", size: "60", limitPriceQ64: S(87) });
    w.fake.price(w.mint, Q(97), Q(60)); // no cross of the limit at 87; nothing fires
    await tick(w);
    const { cache, now, fake, wallet = u.wallet } = { cache: w.cache, now: w.now, fake: w.fake };
    w.server.closeAllConnections(); w.server.close(); w.store.close();
    const store2 = new SocialStore(dbPath);
    const svc2 = new PaperService({ store: new PaperStore(store2), cache, now, network: "devnet", config: { ...LEGACY, leaderboardMinTrades: 1 } });
    const orders = svc2.orders(u.wallet).orders;
    assert.equal(orders.length, 1); assert.equal(orders[0].collateral, "40.000000"); assert.equal(orders[0].limitQ64, S(87));
    const p = svc2.summary(u.wallet).positions[0];
    assert.equal(p.stopLossQ64, S(90));
    assert.equal(Number(svc2.summary(u.wallet).cash), 10_000 - 100 - 40);
    // the restarted service carries on: the SL fires, then the limit
    fake.price(w.mint, Q(88)); w.advance(5_000);
    let rep = await svc2.crank();
    assert.equal(rep.triggers, 1);
    fake.price(w.mint, Q(86)); w.advance(5_000); // inside the +-15% band: a clamped mark would refuse the open (reduce_only)
    rep = await svc2.crank();
    assert.equal(rep.limitFills, 1);
    assert.equal(svc2.trades(u.wallet, 10, null).trades.map((t) => t.trigger).join(","), "limit,sl,");
    store2.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("migration: an existing database without the trade trigger column is upgraded safely, twice", () => {
  const social = new SocialStore(":memory:");
  const db = social.database;
  // the v1 schema, as an existing deployment has it
  db.exec(`CREATE TABLE paper_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE paper_trades (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, wallet TEXT NOT NULL, mint TEXT NOT NULL, kind TEXT NOT NULL, side INTEGER NOT NULL,
      size INTEGER NOT NULL, collateral INTEGER NOT NULL, px TEXT NOT NULL, mark TEXT NOT NULL, fee INTEGER NOT NULL, payout INTEGER NOT NULL, pnl INTEGER NOT NULL, basis INTEGER NOT NULL);
    INSERT INTO paper_meta (key, value) VALUES ('schema', '1');
    INSERT INTO paper_trades (ts, wallet, mint, kind, side, size, collateral, px, mark, fee, payout, pnl, basis) VALUES (1, 'w', 'm', 'close', 0, 5, 3, '7', '7', 0, 3, 1, 2);`);
  const a = new PaperStore(social);
  const cols = db.prepare("PRAGMA table_info(paper_trades)").all().map((c) => c.name);
  assert.ok(cols.includes("fill_trigger"));
  assert.equal(a.getMeta("schema"), "4");
  assert.ok(cols.includes("entry_px"));
  const old = a.trades("w", 10, null).items[0];
  assert.equal(old.trigger, null); assert.equal(old.pnl, 1n);
  const id = a.addTrade({ ts: 2, wallet: "w", mint: "m", kind: "close", side: 0, sizeUsd: 1n, collateral: 1n, px: 1n, mark: 1n, fee: 0n, payout: 1n, pnl: 0n, basis: 1n, trigger: "tp" });
  assert.ok(id > 1);
  new PaperStore(social); // a second start changes nothing and does not fail
  assert.equal(a.trades("w", 10, null).items[0].trigger, "tp");
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name IN ('paper_orders','paper_triggers')").all().length === 2);
  social.close();
});

test("routes: methods, auth, preflight allows PATCH, unknown fields, and every body says paper: true", async () => {
  const w = await setup();
  const u = await w.login();
  for (const [m, p] of [["GET", "/paper/orders"], ["DELETE", "/paper/orders/1"], ["PATCH", `/paper/positions/${w.mint}/long`]]) assert.equal((await w.call(m, p)).status, 401, `${m} ${p} needs sign-in`);
  assert.equal((await w.call("PUT", "/paper/orders", { token: u.token, body: {} })).status, 405);
  assert.equal((await w.call("POST", "/paper/orders/1", { token: u.token, body: {} })).status, 405);
  const pre = await w.call("OPTIONS", `/paper/positions/${w.mint}/long`, { headers: { origin: "https://app.ringside.test", "access-control-request-method": "PATCH" } });
  assert.equal(pre.status, 204); assert.match(pre.headers.get("access-control-allow-methods"), /PATCH/);
  const bad = await w.order(u, { type: "limit", side: "long", action: "open", collateral: "10", size: "15", limitPriceQ64: S(95), nope: 1 });
  assert.equal(code(bad), "unknown_field"); assert.equal(bad.json.paper, true);
  assert.equal(code(await w.order(u, { type: "limit", side: "long", action: "close", limitPriceQ64: S(95) })), "invalid_action");
  assert.equal(code(await w.order(u, { type: "limit", side: "long", action: "open", collateral: "10", size: "15", limitPriceQ64: "1.5" })), "invalid_price");
  // the write limit covers the new writes
  const w2 = await setup({ paperWriteRateLimit: { windowMs: 60_000, max: 2 } });
  const v = await w2.login();
  await w2.order(v, long("10", "15"));
  assert.equal((await patch(w2, v, "long", { stopLossQ64: S(90) }, w2.mint)).status, 200);
  assert.equal((await w2.call("DELETE", "/paper/orders/1", { token: v.token })).status, 429);
  w2.close(); w.close();
});

test("trigger slippage is configurable: with 0 bps a gap past the level is refused", async () => {
  const w = await setup({ config: { triggerSlippageBps: 0 } });
  const u = await w.login();
  await w.order(u, long("100", "150", { stopLossQ64: S(90) }));
  w.fake.price(w.mint, Q(88)); // the fill (88) is under the 90 level, and there is no slippage allowance
  await tick(w);
  assert.equal((await pos(w, u)).length, 1);
  assert.equal((await pos(w, u))[0].triggerRefusal.reason, "price_out_of_bounds");
  w.close();
});

test("migration: a database already at schema 2 (trigger column, no entry price) gains the entry column", () => {
  const social = new SocialStore(":memory:");
  const db = social.database;
  db.exec(`CREATE TABLE paper_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE paper_trades (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, wallet TEXT NOT NULL, mint TEXT NOT NULL, kind TEXT NOT NULL, side INTEGER NOT NULL,
      size INTEGER NOT NULL, collateral INTEGER NOT NULL, px TEXT NOT NULL, mark TEXT NOT NULL, fee INTEGER NOT NULL, payout INTEGER NOT NULL, pnl INTEGER NOT NULL, basis INTEGER NOT NULL, fill_trigger TEXT);
    INSERT INTO paper_meta (key, value) VALUES ('schema', '2');
    INSERT INTO paper_trades (ts, wallet, mint, kind, side, size, collateral, px, mark, fee, payout, pnl, basis, fill_trigger) VALUES (1, 'w', 'm', 'close', 0, 5, 3, '7', '7', 0, 3, 1, 2, 'sl');`);
  const a = new PaperStore(social);
  assert.ok(db.prepare("PRAGMA table_info(paper_trades)").all().some((c) => c.name === "entry_px"));
  const old = a.trades("w", 10, null).items[0];
  assert.equal(old.trigger, "sl"); assert.equal(old.entryPx, null);
  assert.equal(a.getMeta("schema"), "4");
  social.close();
});

test("account value includes the cash reserved by open limit orders: placing and cancelling never move equity, PnL or the top-up test; the realised-PnL leaderboard ignores it", async () => {
  const w = await setup({ config: { topupBelowUsdc: 1_200_000_000n } }); // a top-up needs a worth under $1,200
  const u = await w.login();
  const acct = async () => (await w.call("GET", "/paper/account", { token: u.token })).json;
  const a0 = await acct();
  assert.equal(Number(a0.openOrdersCash), 0); assert.equal(Number(a0.equity), Number(a0.cash));
  const r = await limit(w, u, { collateral: "100", size: "150" });
  assert.equal(r.status, 200);
  let a = await acct();
  assert.equal(Number(a.cash), Number(a0.cash) - 100, "the order's collateral left cash");
  assert.equal(Number(a.openOrdersCash), 100, "and is reported as cash in open orders");
  assert.equal(Number(a.equity), Number(a0.equity), "equity still counts it");
  assert.equal(Number(a.pnl), Number(a0.pnl), "PnL does not show the reservation as a loss");
  assert.equal(Number(a.equity), Number(a.cash) + Number(a.positionsEquity) + Number(a.lpValue) + Number(a.openOrdersCash));
  // the top-up test sees the whole worth: with $900 cash and $100 reserved the worth is $1,000, under the $1,200 line
  const ps = w.svc.store;
  ps.putAccount({ ...ps.getAccount(u.wallet), cash: 900_000_000n });
  a = await acct();
  assert.equal(Number(a.equity), 1000); assert.equal(a.topup.eligible, true, "a worth of $1,000 is under the $1,200 line");
  ps.putAccount({ ...ps.getAccount(u.wallet), cash: 1_150_000_000n }); // cash 1,150 + 100 reserved = 1,250, over the line (cash alone would qualify)
  a = await acct();
  assert.equal(Number(a.equity), 1250); assert.equal(a.topup.eligible, false, "the reserved cash counts towards the worth");
  assert.equal(code(await w.call("POST", "/paper/topup", { token: u.token, body: {} })), "topup_not_needed");
  // realised-PnL ranking: no closed trade, so the wallet is not ranked and its realised numbers are zero whatever is reserved
  const lb = (await w.call("GET", "/paper/leaderboard?metric=pnl&season=all", { token: u.token })).json;
  assert.equal(lb.leaders.length, 0); assert.equal(Number(lb.me.pnl), 0); assert.equal(lb.me.trades, 0);
  // cancel: the money is back in cash and equity is unchanged by it
  const before = Number((await acct()).equity);
  const id = (await w.call("GET", "/paper/orders", { token: u.token })).json.orders[0].id;
  assert.equal((await w.call("DELETE", `/paper/orders/${id}`, { token: u.token })).status, 200);
  a = await acct();
  assert.equal(Number(a.openOrdersCash), 0); assert.equal(Number(a.equity), before);
  w.close();
});

test("a filled limit order moves its reservation into the position: equity is cash + position, openOrdersCash is 0 again", async () => {
  const w = await setup();
  const u = await w.login();
  const a0 = (await w.call("GET", "/paper/account", { token: u.token })).json;
  await limit(w, u, { collateral: "100", size: "150" });
  w.fake.price(w.mint, Q(94)); await tick(w);
  const a = (await w.call("GET", "/paper/account", { token: u.token })).json;
  assert.equal(Number(a.openOrdersCash), 0); assert.equal(a.positions.length, 1);
  assert.equal(Number(a.equity), Number(a.cash) + Number(a.positionsEquity) + Number(a.lpValue));
  assert.ok(Math.abs(Number(a.equity) - Number(a0.equity)) < 5, "only fees and the price move change it");
  w.close();
});
