// PAPER public read-only preview: anonymous GET of the market list, a market, seasons and the leaderboard; everything else still needs a sign-in;
// nothing per-user or internal leaks; anonymous answers are cached; the per-IP limit still applies. No network.
// Run: npx tsc --outDir dist && node --test test/paper-public.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, long, code, Q, createPaperHandler, createSocialServer } from "./paper-harness.mjs";
import { isPublicPaperRoute } from "../dist/paper/routes.js";

const FORBIDDEN = ["room", "creator", "pool", "slot", "solUsd", "budget", "budgetUsedBps", "fundingIndex", "creatorFeesAccrued", "creatorFeesToLp", "capMult", "capScale", "me"];
const keysOf = (v, out = new Set()) => { if (Array.isArray(v)) v.forEach((x) => keysOf(x, out)); else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { out.add(k); keysOf(x, out); } return out; };

test("route table: only GET of the four read routes is public", () => {
  for (const p of ["/paper/markets", "/paper/markets/abc", "/paper/seasons", "/paper/leaderboard"]) { assert.equal(isPublicPaperRoute("GET", p), true, p); assert.equal(isPublicPaperRoute("POST", p), false, p); assert.equal(isPublicPaperRoute("DELETE", p), false, p); }
  for (const p of ["/paper/status", "/paper/account", "/paper/positions", "/paper/orders", "/paper/trades", "/paper/vault", "/paper/lp", "/paper/stats", "/paper/markets/a/b", "/paper/markets/", "/paper/leaderboard/x", "/paper"]) assert.equal(isPublicPaperRoute("GET", p), false, p);
});

test("anonymous GET works for the list, a market (with candles), seasons and the leaderboard; no sign-in, no per-user or internal fields", async () => {
  const w = await setup();
  const u = await w.login();
  assert.equal((await w.order(u, long("100", "150"))).status, 200);
  await w.svc.crank();
  const list = await w.call("GET", "/paper/markets");
  assert.equal(list.status, 200); assert.equal(list.json.paper, true); assert.equal(list.json.total, 1);
  const row = list.json.markets[0];
  assert.equal(row.mint, w.mint); assert.equal(row.symbol, "ABC"); assert.match(row.markQ64, /^\d+$/); assert.equal(typeof row.priceSol, "number");
  assert.ok("change1h" in row && "change24h" in row && "imageUrl" in row && "volume24hUsd" in row);
  const det = await w.call("GET", `/paper/markets/${w.mint}?range=24h`);
  assert.equal(det.status, 200); assert.equal(det.json.range, "24h"); assert.ok(Array.isArray(det.json.candles)); assert.ok(det.json.info && "description" in det.json.info);
  for (const r of [list, det]) {
    const ks = keysOf(r.json);
    for (const f of FORBIDDEN) assert.equal(ks.has(f), false, `${f} must not be in an anonymous answer`);
    assert.ok(!JSON.stringify(r.json).includes(u.wallet), "no wallet of a user");
  }
  // the same market for a signed-in caller keeps room, which is per-user
  const mine = await w.call("GET", `/paper/markets/${w.mint}`, { token: u.token });
  assert.ok(mine.json.room && mine.json.room.long, "room for the caller"); assert.equal("room" in det.json, false);
  assert.equal((await w.call("GET", "/paper/seasons")).status, 200);
  const lb = await w.call("GET", "/paper/leaderboard?metric=pnl&season=all&limit=5");
  assert.equal(lb.status, 200); assert.equal("me" in lb.json && lb.json.me !== undefined, false, "an anonymous board has no `me`");
  const lbMine = await w.call("GET", "/paper/leaderboard?season=all", { token: u.token });
  assert.ok(lbMine.json.me, "signed in, the board carries the caller's own row");
  assert.equal((await w.call("GET", "/paper/leaderboard?metric=x")).status, 400);
  assert.equal((await w.call("GET", "/paper/leaderboard?season=999")).status, 400);
  assert.equal((await w.call("GET", "/paper/markets?limit=0")).status, 400);
  assert.equal((await w.call("GET", `/paper/markets?q=${"a".repeat(65)}`)).status, 400);
  assert.equal((await w.call("GET", `/paper/markets/${w.mint}?range=3d`)).status, 400);
  assert.equal((await w.call("GET", "/paper/markets/not-an-address")).status, 400);
  w.close();
});

test("everything per-wallet and every write still needs a sign-in (also with a bad token); status stays private", async () => {
  const w = await setup();
  const calls = [["GET", "/paper/status"], ["GET", "/paper/account"], ["GET", "/paper/positions"], ["GET", "/paper/orders"], ["GET", "/paper/trades"], ["GET", "/paper/vault"], ["GET", "/paper/lp"], ["GET", "/paper/stats"],
    ["POST", "/paper/orders"], ["POST", "/paper/topup"], ["POST", "/paper/lp/deposit"], ["POST", "/paper/lp/withdraw/request"], ["DELETE", "/paper/orders/1"], ["PATCH", `/paper/positions/${w.mint}/long`],
    ["POST", "/paper/markets"], ["POST", `/paper/markets/${w.mint}`], ["DELETE", "/paper/markets"], ["PUT", "/paper/leaderboard"], ["POST", "/paper/seasons"]];
  for (const [m, p] of calls) for (const token of [undefined, "garbage.token.value"]) {
    const r = await w.call(m, p, { token, body: m === "GET" || m === "DELETE" ? undefined : {} });
    assert.equal(r.status, 401, `${m} ${p} ${token ? "bad token" : "anonymous"}`); assert.equal(r.json.paper, true);
  }
  assert.equal((await w.call("GET", "/paper/markets", { token: "garbage.token.value" })).status, 200, "a bad token on a public route is just anonymous");
  const reads = w.fake.reads;
  const unknown = await w.call("GET", `/paper/markets/${(await import("./paper-harness.mjs")).newUser().wallet}`);
  assert.equal(unknown.status, 404); assert.equal(code(unknown), "unknown_market"); assert.equal(w.fake.reads, reads, "an address the service never listed costs no RPC read");
  // no order got through anonymously
  assert.equal(w.store.database.prepare("SELECT COUNT(*) AS c FROM paper_trades").get().c, 0);
  w.close();
});

test("anonymous answers are cached for a few seconds: any amount of traffic is one build; q / offset / limit are served from the snapshot", async () => {
  const w = await setup();
  let builds = 0, details = 0, boards = 0;
  const snap = w.svc.publicSnapshot.bind(w.svc), det = w.svc.marketDetail.bind(w.svc), lb = w.svc.leaderboard.bind(w.svc);
  w.svc.publicSnapshot = () => { builds++; return snap(); };
  w.svc.marketDetail = (...a) => { details++; return det(...a); };
  w.svc.leaderboard = (...a) => { boards++; return lb(...a); };
  let t = 1_000_000;
  const server = createSocialServer({ store: w.store, secret: "s".repeat(40), domain: "app.ringside.test", ipRateLimit: false, authRateLimit: false, userRateLimit: false, paperWriteRateLimit: false, paper: createPaperHandler(w.svc, { publicCacheMs: 4_000, nowMs: () => t }) });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const get = async (p) => { const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`); return { status: r.status, json: await r.json() }; };
  try {
    for (let i = 0; i < 20; i++) assert.equal((await get("/paper/markets")).status, 200);
    assert.equal((await get("/paper/markets?q=abc")).json.markets.length, 1); assert.equal((await get("/paper/markets?q=zzz")).json.markets.length, 0);
    assert.equal((await get("/paper/markets?offset=5")).json.markets.length, 0); assert.equal((await get("/paper/markets?limit=1")).json.markets.length, 1);
    assert.equal(builds, 1, "one snapshot for 24 requests");
    for (let i = 0; i < 10; i++) await get(`/paper/markets/${w.mint}`);
    await get(`/paper/markets/${w.mint}?range=24h`);
    assert.equal(details, 2, "one build per market and range");
    for (let i = 0; i < 6; i++) await get(`/paper/leaderboard?limit=${i + 1}`);
    assert.equal(boards, 1, "one board build, sliced to the asked size");
    t += 3_999; await get("/paper/markets"); assert.equal(builds, 1);
    t += 2; await get("/paper/markets"); assert.equal(builds, 2, "rebuilt after the interval");
  } finally { server.closeAllConnections(); server.close(); }
  w.close();
});

test("a failed build is not cached; the per-IP limit still covers public routes", async () => {
  const w = await setup();
  let fail = true, calls = 0;
  const snap = w.svc.publicSnapshot.bind(w.svc);
  w.svc.publicSnapshot = () => { calls++; if (fail) throw new Error("boom"); return snap(); };
  const server = createSocialServer({ store: w.store, secret: "s".repeat(40), domain: "app.ringside.test", ipRateLimit: { windowMs: 60_000, max: 6 }, authRateLimit: false, userRateLimit: false, paperWriteRateLimit: false, paper: createPaperHandler(w.svc, { publicCacheMs: 4_000 }) });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const get = async (p) => (await fetch(`http://127.0.0.1:${server.address().port}${p}`)).status;
  try {
    assert.equal(await get("/paper/markets"), 500); fail = false;
    assert.equal(await get("/paper/markets"), 200, "the error was not cached");
    for (let i = 0; i < 3; i++) await get("/paper/seasons");
    assert.equal(await get("/paper/markets"), 200); // 6th request
    assert.equal(await get("/paper/markets"), 429, "over the per-IP limit");
    assert.ok(calls >= 2);
  } finally { server.closeAllConnections(); server.close(); }
  w.close();
});

test("PAPER_ENABLED=0 (no handler): the public routes do not exist either", async () => {
  const w = await setup({ disabled: true });
  for (const p of ["/paper/markets", "/paper/seasons", "/paper/leaderboard"]) assert.equal((await w.call("GET", p)).status, 404, p);
  w.close();
});
