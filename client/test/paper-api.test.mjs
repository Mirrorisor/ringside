// Paper perps API + service: temp DB, fake price source, no network. Run: npx tsc --outDir dist && node --test test/paper-api.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { createSocialServer } from "../dist/social/server.js";
import { SocialStore } from "../dist/social/store.js";
import { PaperStore } from "../dist/paper/store.js";
import { PaperService, usd, parseUsdc } from "../dist/paper/service.js";
import { createPaperHandler } from "../dist/paper/routes.js";
// These tests were written for $10,000 accounts; pin those sizes so they do not depend on the production default ($500).
const LEGACY = { startUsdc: 10_000_000_000n, topupUsdc: 1_000_000_000n, topupBelowUsdc: 1_000_000_000n, topupMaxTotalUsdc: 20_000_000_000n, volRisk: false };
import { PriceCache } from "../dist/paper/prices.js";

const SECRET = "s".repeat(40), DOMAIN = "app.ringside.test";
const ALPHA = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58(bytes) { let n = 0n; for (const b of bytes) n = n * 256n + BigInt(b); let s = ""; while (n > 0n) { s = ALPHA[Number(n % 58n)] + s; n /= 58n; } for (const b of bytes) { if (b === 0) s = "1" + s; else break; } return s; }
function newUser() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { wallet: b58(publicKey.export({ format: "der", type: "spki" }).subarray(-32)), signMsg: (m) => sign(null, Buffer.from(m), privateKey) };
}
const Q = (n) => BigInt(n) << 56n;
const USD = (n) => BigInt(Math.round(n * 1e6));
const T0 = Date.now(); // ms (sessions are verified against the real clock)

/** A scripted price source: tokens whose views the test moves by hand. */
function fakeSource(now) {
  const f = { slot: 100_000n, sol: { e6: 100_000_000n, source: "fallback" }, tokens: new Map(), reads: 0, failReads: false };
  f.add = (mint, o = {}) => {
    const t = { mint, curve: `curve-${mint.slice(0, 6)}`, creator: "creator-wallet", name: o.name ?? "Token", symbol: o.symbol ?? "TKN", createdSlot: 1n, createdTs: 0n, complete: false, migrated: false,
      virtualSol: 3_000n * 1_000_000_000n, virtualTokens: 1_000_000_000_000n, curveTwapQ64: Q(100), ...o,
      view: { twap: Q(100), spot: Q(100), solReserve: 3_000n * 1_000_000_000n, warming: false, ...(o.view ?? {}) } };
    f.tokens.set(mint, t); return t;
  };
  f.price = (mint, twap, spot = twap, extra = {}) => { const t = f.tokens.get(mint); t.view = { ...t.view, twap, spot, ...extra }; t.curveTwapQ64 = twap; };
  f.source = {
    async discover() { return [...f.tokens.values()].map((t) => structuredClone(t)); },
    async read(mints) { f.reads++; if (f.failReads) throw new Error("rpc down"); return { slot: f.slot, quotes: mints.map((m) => f.tokens.get(m)).filter(Boolean).map((t) => structuredClone(t)) }; },
    async solUsd() { return f.sol ? { e6: f.sol.e6, ts: BigInt(Math.floor(now() / 1000)), source: f.sol.source } : null; },
  };
  return f;
}

async function setup(o = {}) {
  let t = T0;
  const now = () => t;
  const store = new SocialStore(":memory:");
  const fake = fakeSource(now);
  const mint = newUser().wallet;
  fake.add(mint, { symbol: "ABC" });
  const cache = new PriceCache(fake.source, { nowMs: now, ttlMs: o.ttlMs ?? 4_000, maxStaleMs: o.maxStaleMs ?? 30_000, fullRefreshMs: 1 });
  const svc = new PaperService({ store: new PaperStore(store), cache, now, network: "devnet", config: { ...LEGACY, leaderboardMinTrades: 1, ...o.config } });
  await cache.refresh([]);
  const server = createSocialServer({
    store, secret: SECRET, domain: DOMAIN, now,
    ipRateLimit: false, authRateLimit: false, userRateLimit: o.userRateLimit ?? false, paperWriteRateLimit: o.paperWriteRateLimit ?? false,
    corsOrigins: ["https://app.ringside.test"], paper: o.disabled ? undefined : createPaperHandler(svc),
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, { token, body, headers } = {}) => {
    const r = await fetch(base + path, { method, headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, headers: r.headers };
  };
  const login = async (u = newUser()) => {
    const n = (await call("POST", "/auth/nonce", { body: { wallet: u.wallet } })).json;
    const v = await call("POST", "/auth/verify", { body: { wallet: u.wallet, message: n.message, signature: b58(u.signMsg(n.message)) } });
    assert.equal(v.status, 200);
    return { ...u, token: v.json.token };
  };
  const w = {
    store, server, fake, svc, cache, mint, call, login, base,
    advance: (ms, slots = BigInt(Math.round(ms / 400))) => { t += ms; fake.slot += slots; },
    now,
    order: (u, body) => call("POST", "/paper/orders", { token: u.token, body: { mint, ...body } }),
    close: () => { server.closeAllConnections(); server.close(); store.close(); },
  };
  return w;
}
const code = (r) => r.json?.error?.code;
const long = (collateral, size, extra = {}) => ({ side: "long", action: "open", collateral, size, referencePriceQ64: Q(100).toString(), slippageBps: 100, ...extra });

test("amount parsing is exact", () => {
  assert.equal(parseUsdc("12.5", "x"), 12_500_000n);
  assert.equal(parseUsdc(0.000001, "x"), 1n);
  for (const bad of ["", "-1", "1e3", "1.1234567", 0, "0", NaN, null, {}, "99999999999999"]) assert.throws(() => parseUsdc(bad, "x"), /greater than zero|positive USDC/i);
  assert.equal(usd(-1_500_000n), "-1.500000");
  assert.equal(usd(5n), "0.000005");
});

test("PAPER_ENABLED=0 (no handler): every /paper path is 404, signed in or not", async () => {
  const w = await setup({ disabled: true });
  const u = await w.login();
  for (const [m, p] of [["GET", "/paper/account"], ["GET", "/paper/markets"], ["POST", "/paper/orders"], ["GET", "/paper/stats"], ["GET", "/paper/leaderboard"], ["POST", "/paper/topup"], ["GET", "/paper"]]) {
    for (const token of [u.token, undefined]) assert.equal((await w.call(m, p, { token, body: m === "POST" ? {} : undefined })).status, 404, `${m} ${p}`);
  }
  assert.equal((await w.call("GET", "/health")).status, 200);
  assert.equal((await w.call("GET", "/me", { token: u.token })).status, 200); // the rest of the social API is unaffected
  w.close();
});

test("sign-in is required for every paper route; every response says paper: true", async () => {
  const w = await setup();
  for (const [m, p] of [["GET", "/paper/account"], ["GET", "/paper/status"], ["POST", "/paper/orders"], ["GET", "/paper/positions"], ["GET", "/paper/trades"], ["GET", "/paper/vault"],
    ["GET", "/paper/lp"], ["POST", "/paper/lp/deposit"], ["GET", "/paper/stats"], ["POST", "/paper/topup"]]) {
    const r = await w.call(m, p, { body: m === "POST" ? {} : undefined });
    assert.equal(r.status, 401, `${m} ${p}`);
  }
  const u = await w.login();
  const gets = ["/paper/status", "/paper/account", "/paper/positions", "/paper/markets", `/paper/markets/${w.mint}`, "/paper/trades", "/paper/vault", "/paper/lp", "/paper/leaderboard", "/paper/stats"];
  for (const p of gets) { const r = await w.call("GET", p, { token: u.token }); assert.equal(r.status, 200, p); assert.equal(r.json.paper, true, p); }
  // errors and rejected orders too
  const e1 = await w.call("GET", "/paper/nope", { token: u.token });
  assert.equal(e1.status, 404); assert.equal(e1.json.paper, true);
  const e2 = await w.order(u, { side: "long", action: "open", collateral: "1", size: "1" });
  assert.equal(e2.status, 400); assert.equal(e2.json.paper, true); assert.equal(code(e2), "acceptable_price_required");
  const e3 = await w.call("DELETE", "/paper/account", { token: u.token });
  assert.equal(e3.status, 405); assert.equal(e3.json.paper, true);
  const ok = await w.order(u, long("100", "150"));
  assert.equal(ok.json.paper, true); assert.equal(ok.json.position.paper, true);
  const tr = await w.call("GET", "/paper/trades", { token: u.token });
  assert.ok(tr.json.trades.length && tr.json.trades.every((t) => t.paper === true));
  w.close();
});

test("a new account starts with PAPER_START_USDC (default 10,000; configurable)", async () => {
  const w = await setup();
  const u = await w.login();
  const a = (await w.call("GET", "/paper/account", { token: u.token })).json;
  assert.equal(a.cash, "10000.000000"); assert.equal(a.equity, "10000.000000"); assert.equal(a.pnl, "0.000000");
  w.close();
  const w2 = await setup({ config: { startUsdc: USD(2_500) } });
  assert.equal((await w2.call("GET", "/paper/account", { token: (await w2.login()).token })).json.cash, "2500.000000");
  w2.close();
});

test("open, increase, reduce, close: cash, position, fees and the trade log", async () => {
  const w = await setup();
  const u = await w.login();
  const r = await w.order(u, long("100", "150"));
  assert.equal(r.status, 200); assert.equal(r.json.status, "filled"); assert.equal(r.json.kind, "open");
  assert.equal(r.json.fee, "0.450000"); // 30 bps of 150
  assert.equal(r.json.cash, "9900.000000");
  assert.equal(r.json.position.sizeUsd, "150.000000"); assert.equal(r.json.position.collateral, "99.550000");
  assert.equal(r.json.position.side, "long");
  const inc = await w.order(u, long("20", "30", { action: "increase" }));
  assert.equal(inc.json.kind, "increase"); assert.equal(inc.json.position.sizeUsd, "180.000000");
  // price +10% after a window: reduce 90 then close the rest
  w.advance(10 * 60_000, 800n); w.fake.price(w.mint, Q(110));
  const red = await w.order(u, { side: "long", action: "reduce", size: "90", referencePriceQ64: Q(110).toString(), slippageBps: 100 });
  assert.equal(red.status, 200); assert.equal(red.json.kind, "reduce"); assert.equal(red.json.position.sizeUsd, "90.000000");
  assert.ok(Number(red.json.realizedPnl) > 0);
  const cl = await w.order(u, { side: "long", action: "close", referencePriceQ64: Q(110).toString() });
  assert.equal(cl.json.kind, "close"); assert.equal(cl.json.position, null);
  const acct = (await w.call("GET", "/paper/account", { token: u.token })).json;
  assert.equal(acct.positions.length, 0);
  assert.ok(Number(acct.cash) > 10_000, "a 10% win at 1.5-2x leverage beats the fees");
  assert.equal(acct.pnl, (Number(acct.cash) - 10_000).toFixed(6));
  const log = (await w.call("GET", "/paper/trades", { token: u.token })).json.trades;
  assert.deepEqual(log.map((t) => t.kind).reverse(), ["open", "increase", "reduce", "close"]);
  // the realised PnL of the closes adds up to the account's PnL (it was flat otherwise)
  const closed = log.filter((t) => t.kind === "reduce" || t.kind === "close").reduce((s, t) => s + Math.round(Number(t.pnl) * 1e6), 0);
  assert.equal(closed, Math.round(Number(acct.pnl) * 1e6));
  w.close();
});

test("acceptable price is enforced: out of bound rejects and takes nothing; no bound is refused", async () => {
  const w = await setup();
  const u = await w.login();
  w.fake.price(w.mint, Q(100), Q(104)); w.advance(5_000); // spot above the mark: a long pays 104
  const tight = await w.order(u, long("100", "150", { referencePriceQ64: Q(100).toString(), slippageBps: 100 })); // limit 101 < 104
  assert.equal(tight.status, 200); assert.equal(tight.json.status, "rejected"); assert.equal(tight.json.reason, "price_out_of_bounds");
  assert.equal((await w.call("GET", "/paper/account", { token: u.token })).json.cash, "10000.000000");
  assert.equal((await w.call("GET", "/paper/trades", { token: u.token })).json.trades.length, 0);
  const wide = await w.order(u, long("100", "150", { referencePriceQ64: Q(104).toString(), slippageBps: 100 }));
  assert.equal(wide.json.status, "filled"); assert.equal(wide.json.fillQ64, Q(104).toString());
  assert.equal(code(await w.order(u, { side: "long", action: "open", collateral: "1", size: "2" })), "acceptable_price_required");
  assert.equal(code(await w.order(u, long("100", "150", { slippageBps: 501 }))), "invalid_slippage");
  assert.equal((await w.order(u, long("100", "150", { acceptablePriceQ64: Q(200).toString(), referencePriceQ64: undefined, slippageBps: undefined }))).status, 200);
  w.close();
});

test("program rules surface as refusals: leverage, caps, cash, size, reduce-only, validation", async () => {
  const w = await setup();
  const u = await w.login();
  assert.equal(code(await w.order(u, long("100", "199"))), "leverage"); // tier 0 is 2x
  assert.equal((await w.order(u, long("100", "199"))).status, 409);
  assert.equal(code(await w.order(u, long("400", "601"))), "account_cap"); // cap $3,000 -> 20% = $600 (3,000 SOL at $100, 1%)
  assert.equal(code(await w.order(u, long("20000", "100"))), "insufficient_cash");
  assert.equal(code(await w.order(u, long("0.5", "0.5"))), "size_too_small");
  assert.equal(code(await w.order(u, long("1", "-5"))), "invalid_amount");
  assert.equal(code(await w.order(u, { ...long("1", "5"), foo: 1 })), "unknown_field");
  assert.equal(code(await w.call("POST", "/paper/orders", { token: u.token, body: { ...long("1", "5"), mint: "short" } })), "invalid_mint");
  assert.equal(code(await w.call("POST", "/paper/orders", { token: u.token, body: { ...long("1", "5"), mint: newUser().wallet } })), "unknown_market");
  assert.equal(code(await w.order(u, { side: "long", action: "close", referencePriceQ64: Q(100).toString() })), "no_position");
  assert.equal(code(await w.order(u, long("100", "150", { side: "up" }))), "invalid_side");
  assert.equal(code(await w.order(u, long("100", "150", { action: "yolo" }))), "invalid_action");
  // a failed order leaves nothing behind
  assert.equal((await w.call("GET", "/paper/account", { token: u.token })).json.cash, "10000.000000");
  // OI skew cap: net exposure 25% of cap ($750) -> a second user's long after 600 + 150 is refused
  const a = await w.login(), b = await w.login();
  assert.equal((await w.order(a, long("310", "600"))).status, 200);
  assert.equal((await w.order(b, long("100", "150"))).status, 200);
  assert.equal(code(await w.order(await w.login(), long("10", "15"))), "skew_cap");
  w.close();
});

test("stale prices stop trading; a stale SOL/USD stops opens but not the market list", async () => {
  const w = await setup({ ttlMs: 1_000, maxStaleMs: 10_000 });
  const u = await w.login();
  assert.equal((await w.order(u, long("100", "150"))).status, 200);
  w.fake.failReads = true; w.advance(30_000);
  const r = await w.order(u, { side: "long", action: "close", referencePriceQ64: Q(100).toString() });
  assert.equal(r.status, 503); assert.equal(code(r), "prices_stale");
  w.fake.failReads = false;
  assert.equal((await w.order(u, { side: "long", action: "close", referencePriceQ64: Q(100).toString() })).status, 200);
  // SOL/USD: with no source the vault's last price ages out and opens are refused (the program's StaleSolPrice)
  w.fake.sol = null; w.advance(200_000);
  const s = await w.order(u, long("100", "150"));
  assert.equal(s.status, 503); assert.equal(code(s), "sol_price_stale");
  assert.equal((await w.call("GET", "/paper/markets", { token: u.token })).status, 200);
  w.close();
});

test("top-up: not when flush, one per 24 h, lifetime cap; cannot be farmed", async () => {
  const w = await setup({ config: { topupBelowUsdc: USD(1_000_000), topupUsdc: USD(1_000), topupMaxTotalUsdc: USD(2_500) } });
  const u = await w.login();
  const t1 = await w.call("POST", "/paper/topup", { token: u.token, body: {} });
  assert.equal(t1.status, 200); assert.equal(t1.json.cash, "11000.000000");
  assert.equal(code(await w.call("POST", "/paper/topup", { token: u.token, body: {} })), "topup_too_soon");
  w.advance(23 * 3_600_000);
  assert.equal(code(await w.call("POST", "/paper/topup", { token: u.token, body: {} })), "topup_too_soon");
  w.advance(2 * 3_600_000);
  assert.equal((await w.call("POST", "/paper/topup", { token: u.token, body: {} })).status, 200);
  w.advance(25 * 3_600_000);
  assert.equal(code(await w.call("POST", "/paper/topup", { token: u.token, body: {} })), "topup_limit"); // 3,000 > 2,500
  const acct = (await w.call("GET", "/paper/account", { token: u.token })).json;
  assert.equal(acct.topupsTotal, "2000.000000"); assert.equal(acct.pnl, "0.000000", "top-ups are not PnL");
  w.close();
  // default rule: only below the starting balance
  const w2 = await setup({ config: { topupBelowUsdc: USD(9_900) } });
  const v = await w2.login();
  assert.equal(code(await w2.call("POST", "/paper/topup", { token: v.token, body: {} })), "topup_not_needed");
  assert.equal((await w2.order(v, long("300", "590"))).status, 200);
  // $9,700 of cash but the account is still worth ~$10,000 (its collateral is in a position): no top-up
  assert.equal(code(await w2.call("POST", "/paper/topup", { token: v.token, body: {} })), "topup_not_needed");
  // a deep loss makes it eligible
  w2.fake.price(w2.mint, Q(60)); w2.advance(15 * 750 * 400, 11_250n); await w2.svc.crank(); w2.fake.price(w2.mint, Q(60));
  w2.advance(2_000_000, 5_000n); await w2.svc.crank();
  assert.equal((await w2.call("GET", "/paper/positions", { token: v.token })).json.positions.length, 0);
  assert.equal((await w2.call("GET", "/paper/account", { token: v.token })).json.topup.eligible, true);
  assert.equal((await w2.call("POST", "/paper/topup", { token: v.token, body: {} })).status, 200);
  w2.close();
});

test("rate limits: the paper write limit and the shared per-user limit", async () => {
  const w = await setup({ paperWriteRateLimit: { windowMs: 60_000, max: 3 } });
  const u = await w.login();
  for (let i = 0; i < 3; i++) assert.equal((await w.order(u, long("10", "15"))).status, 200);
  const r = await w.order(u, long("10", "15"));
  assert.equal(r.status, 429); assert.equal(code(r), "rate_limited"); assert.equal(r.json.paper, true); assert.ok(r.headers.get("retry-after"));
  assert.equal((await w.call("GET", "/paper/account", { token: u.token })).status, 200); // reads are not write-limited
  w.advance(61_000);
  assert.equal((await w.order(u, long("10", "15"))).status, 200);
  w.close();
  const w2 = await setup({ userRateLimit: { windowMs: 60_000, max: 4 } });
  const v = await w2.login();
  const sts = []; for (let i = 0; i < 6; i++) sts.push((await w2.call("GET", "/paper/account", { token: v.token })).status);
  assert.deepEqual(sts, [200, 200, 200, 200, 429, 429]);
  w2.close();
});

test("CORS is the social server's: allowed origins only, preflight for paper routes", async () => {
  const w = await setup();
  const ok = await w.call("OPTIONS", "/paper/orders", { headers: { origin: "https://app.ringside.test" } });
  assert.equal(ok.status, 204); assert.equal(ok.headers.get("access-control-allow-origin"), "https://app.ringside.test");
  assert.equal((await w.call("OPTIONS", "/paper/orders", { headers: { origin: "https://evil.example" } })).status, 403);
  const u = await w.login();
  const r = await w.call("GET", "/paper/markets", { token: u.token, headers: { origin: "https://evil.example" } });
  assert.equal(r.headers.get("access-control-allow-origin"), null);
  w.close();
});

test("crank: funding accrues, an under-margined position is liquidated, the crank is idempotent", async () => {
  const w = await setup();
  const u = await w.login(), v = await w.login();
  await w.order(u, long("100", "198"));
  await w.order(v, { side: "short", action: "open", collateral: "100", size: "150", referencePriceQ64: Q(100).toString(), slippageBps: 100 });
  // an hour later, flat price: funding moves between the sides, nobody is liquidated
  w.advance(3_600_000);
  let rep = await w.svc.crank();
  assert.equal(rep.liquidations, 0); assert.equal(rep.errors, 0);
  const m1 = w.store.database.prepare("SELECT json FROM paper_markets").get().json;
  assert.ok(m1.includes("fundingIndex"));
  const pos1 = (await w.call("GET", "/paper/positions", { token: u.token })).json.positions[0];
  assert.ok(Number(pos1.fundingOwed) > 0, "longs pay the net-long market");
  // the price collapses; the band lets the mark follow 15% per 750 slots, so wait ~10 windows
  w.fake.price(w.mint, Q(50));
  for (let i = 0; i < 12; i++) { w.advance(300_000, 750n); rep = await w.svc.crank(); }
  const acct = (await w.call("GET", "/paper/account", { token: u.token })).json;
  assert.equal(acct.positions.length, 0, "liquidated");
  const log = (await w.call("GET", "/paper/trades", { token: u.token })).json.trades;
  assert.equal(log[0].kind, "liquidation"); assert.equal(log[0].payout, "0.000000");
  assert.ok(Number(acct.pnl) < -90);
  // the short is in profit and still open
  assert.equal((await w.call("GET", "/paper/positions", { token: v.token })).json.positions.length, 1);
  // idempotent: nothing changes when it runs again at the same instant
  const before = JSON.stringify([w.store.database.prepare("SELECT * FROM paper_markets").all(), w.store.database.prepare("SELECT * FROM paper_trades").all(), w.store.database.prepare("SELECT * FROM paper_vault").all()]);
  const again = await w.svc.crank();
  assert.equal(again.liquidations, 0); assert.equal(again.adls, 0);
  assert.equal(JSON.stringify([w.store.database.prepare("SELECT * FROM paper_markets").all(), w.store.database.prepare("SELECT * FROM paper_trades").all(), w.store.database.prepare("SELECT * FROM paper_vault").all()]), before);
  w.close();
});

test("crank: a market over its loss budget goes reduce-only and ADL closes the most profitable position first", async () => {
  // A small vault so a profit trips the 0.25% budget ($250 of $100k is out of reach, $2.50 of $1,000 is not).
  const w = await setup({ config: { vaultSeedUsdc: USD(1_000), leaderboardMinTrades: 1 } });
  const a = await w.login(), b = await w.login(), c = await w.login();
  assert.equal((await w.order(a, long("100", "190"))).status, 200); // 1.9x
  assert.equal((await w.order(b, long("100", "100"))).status, 200); // 1x
  assert.equal((await w.order(c, long("100", "150"))).status, 200);
  // up 15% (one band step) over a window, then a trader closes in profit: the budget trips
  w.advance(250_000, 760n); w.fake.price(w.mint, Q(115));
  await w.svc.crank();
  const closeA = await w.order(c, { side: "long", action: "close", referencePriceQ64: Q(115).toString(), slippageBps: 100 });
  assert.equal(closeA.status, 200);
  const mk = (await w.call("GET", `/paper/markets/${w.mint}`, { token: a.token })).json;
  assert.equal(mk.reduceOnly, true); assert.equal(mk.adlMode, true); assert.equal(mk.tradable, false);
  // new opens are refused, closing is fine
  assert.equal(code(await w.order(c, long("10", "15"))), "reduce_only");
  const rep = await w.svc.crank();
  assert.ok(rep.adls >= 1, "ADL ran");
  const log = (await w.call("GET", "/paper/trades", { token: a.token })).json.trades;
  assert.equal(log[0].kind, "adl"); // a has the highest profit ratio (1.9x)
  assert.equal(log[0].fee, "0.000000");
  w.close();
});

test("LP: deposit, request, 24 h lock, claim window, cooldown after cancel; share price rises with fees", async () => {
  const w = await setup();
  const lp = await w.login(), t = await w.login();
  const vault0 = (await w.call("GET", "/paper/vault", { token: lp.token })).json;
  assert.equal(vault0.lpAssets, "100000.000000");
  const d = await w.call("POST", "/paper/lp/deposit", { token: lp.token, body: { amount: "1000" } });
  assert.equal(d.status, 200); assert.equal(d.json.cash, "9000.000000");
  assert.equal(code(await w.call("POST", "/paper/lp/deposit", { token: lp.token, body: { amount: "99999" } })), "insufficient_cash");
  assert.equal(code(await w.call("POST", "/paper/lp/deposit", { token: lp.token, body: { amount: "0" } })), "invalid_amount");
  // trader pays fees into the vault: the share price rises
  const sp0 = Number((await w.call("GET", "/paper/vault", { token: lp.token })).json.sharePrice);
  for (let i = 0; i < 3; i++) { await w.order(t, long("100", "150")); await w.order(t, { side: "long", action: "close", referencePriceQ64: Q(100).toString(), slippageBps: 100 }); }
  assert.ok(Number((await w.call("GET", "/paper/vault", { token: lp.token })).json.sharePrice) > sp0);
  const req = await w.call("POST", "/paper/lp/withdraw/request", { token: lp.token, body: { shares: "all" } });
  assert.equal(req.status, 200); assert.equal(req.json.lp.withdrawal.status, "locked");
  assert.equal(code(await w.call("POST", "/paper/lp/withdraw/complete", { token: lp.token, body: {} })), "withdrawal_locked");
  w.advance(24 * 3_600_000 - 1_000);
  assert.equal(code(await w.call("POST", "/paper/lp/withdraw/complete", { token: lp.token, body: {} })), "withdrawal_locked");
  w.advance(2_000);
  const done = await w.call("POST", "/paper/lp/withdraw/complete", { token: lp.token, body: {} });
  assert.equal(done.status, 200); assert.ok(Number(done.json.paid) > 1000, "fees accrued to LPs");
  assert.equal(done.json.lp.withdrawal, null);
  // cancel -> cooldown; an expired request needs a fresh one
  await w.call("POST", "/paper/lp/deposit", { token: lp.token, body: { amount: "500" } });
  assert.equal((await w.call("POST", "/paper/lp/withdraw/request", { token: lp.token, body: { shares: "all" } })).status, 200);
  assert.equal((await w.call("POST", "/paper/lp/withdraw/cancel", { token: lp.token, body: {} })).status, 200);
  assert.equal(code(await w.call("POST", "/paper/lp/withdraw/request", { token: lp.token, body: { shares: "all" } })), "withdrawal_cooldown");
  w.advance(24 * 3_600_000 + 1_000);
  assert.equal((await w.call("POST", "/paper/lp/withdraw/request", { token: lp.token, body: { shares: "all" } })).status, 200);
  w.advance(49 * 3_600_000); // unlocked at 24 h, expired at 48 h
  assert.equal(code(await w.call("POST", "/paper/lp/withdraw/complete", { token: lp.token, body: {} })), "withdrawal_expired");
  await w.call("POST", "/paper/lp/deposit", { token: lp.token, body: { amount: "10" } });
  assert.equal(code(await w.call("POST", "/paper/lp/withdraw/request", { token: lp.token, body: { shares: "1" } })), "withdrawal_cooldown");
  assert.equal(code(await w.call("POST", "/paper/lp/withdraw/request", { token: lp.token, body: { shares: "x" } })), "invalid_shares");
  // the seed belongs to the treasury sentinel, not to any wallet
  assert.equal((await w.call("GET", "/paper/lp", { token: t.token })).json.shares, "0");
  w.close();
});

test("stats: per market and overall; the vault PnL splits into fees and trader losses and reconciles to the cent", async () => {
  const w = await setup();
  const u = await w.login(), v = await w.login();
  await w.order(u, long("100", "190"));
  await w.order(v, { side: "short", action: "open", collateral: "100", size: "150", referencePriceQ64: Q(100).toString(), slippageBps: 100 });
  w.advance(60_000);
  await w.order(u, { side: "long", action: "close", referencePriceQ64: Q(100).toString() });
  const s = (await w.call("GET", "/paper/stats", { token: u.token })).json;
  assert.equal(s.paper, true);
  assert.equal(s.overall.markets, 1); assert.equal(s.overall.openPositions, 1);
  assert.equal(s.overall.oiLong, "0.000000"); assert.equal(s.overall.oiShort, "150.000000");
  assert.equal(s.overall.trades, 3);
  const m = s.markets[0];
  assert.equal(m.mint, w.mint);
  // 30 bps of 190 + 150 + 190 = 0.57 + 0.45 + 0.57, split per fee: LP 60% (with the rounding dust), protocol 10% + keeper 10%, creator 10%, insurance 10%
  assert.equal(m.fees.total, "1.590000");
  assert.equal(m.fees.lps, "0.954000");
  assert.equal(m.fees.protocol, "0.159000"); assert.equal(m.fees.keeper, "0.159000"); assert.equal(m.fees.creator, "0.159000"); assert.equal(m.fees.insurance, "0.159000");
  assert.equal(s.vault.reconciliation.difference, "0.000000");
  assert.ok(m.vaultPnl.fromFees && m.vaultPnl.fromTraderLosses !== undefined && m.vaultPnl.total);
  assert.equal(m.budgetUsedBps <= 0, true);
  assert.equal(s.overall.vaultPnl.total, m.vaultPnl.total);
  assert.equal(s.vault.lpAssets, (100_000 + Number(s.overall.vaultPnl.total)).toFixed(6));
  w.close();
});

test("leaderboards: PnL, ROI, win rate over 24 h / 7 d / all; private traders are pseudonyms, hidden ones absent", async () => {
  const w = await setup();
  const win = await w.login(), lose = await w.login(), ghost = await w.login();
  const trade = async (u, to, hold = 0) => {
    await w.order(u, long("100", "150"));
    w.advance(250_000, 760n); w.fake.price(w.mint, to); await w.svc.crank();
    await w.order(u, { side: "long", action: "close", referencePriceQ64: to.toString(), slippageBps: 100 });
    w.fake.price(w.mint, Q(100)); w.advance(250_000, 760n * 3n); await w.svc.crank();
  };
  await trade(win, Q(110)); await trade(lose, Q(95)); await trade(ghost, Q(110));
  // Private by default (docs/privacy.md): `win` opts in to a public profile, `lose` stays private, `ghost` hides from the board entirely.
  await w.call("PUT", "/me", { token: win.token, body: { public: true, displayName: "Winner" } });
  await w.call("PUT", "/me", { token: ghost.token, body: { hideFromLeaderboard: true } });
  const lb = async (q, u = win) => (await w.call("GET", `/paper/leaderboard?${q}`, u ? { token: u.token } : {})).json;
  const pnl = await lb("metric=pnl&window=all");
  assert.equal(pnl.paper, true);
  assert.deepEqual(pnl.leaders.map((r) => r.wallet), [win.wallet, undefined], "the private trader has no wallet in the row; the hidden one is absent");
  assert.equal(pnl.leaders.length, 2);
  assert.equal(pnl.leaders[0].name, "Winner"); assert.equal(pnl.leaders[0].public, true);
  assert.match(pnl.leaders[1].name, /^[A-Z][a-z]+ [A-Z][a-z]+ #\d{4}$/); assert.equal(pnl.leaders[1].public, false);
  assert.equal(pnl.leaders[1].displayName, undefined);
  assert.ok(!JSON.stringify(pnl).includes(lose.wallet) && !JSON.stringify(pnl).includes(ghost.wallet), "private wallets never appear in the public board");
  assert.ok(Number(pnl.leaders[0].pnl) > 0 && Number(pnl.leaders[1].pnl) < 0);
  assert.equal(pnl.me.wallet, win.wallet);
  // the private trader sees their own row marked and their own wallet in `me`, everyone else's pseudonym stays opaque
  const mine = await lb("metric=pnl&window=all", lose);
  assert.equal(mine.leaders.find((r) => r.mine === true).name, pnl.leaders[1].name, "same pseudonym for the same season");
  assert.equal(mine.me.wallet, lose.wallet);
  // the pseudonym is stable inside a season and equals the one in the account identity
  const acc = (await w.call("GET", "/paper/account", { token: lose.token })).json;
  assert.equal(acc.identity.pseudonym, pnl.leaders[1].name); assert.equal(acc.identity.cardName, acc.identity.pseudonym); assert.equal(acc.identity.public, false);
  const accW = (await w.call("GET", "/paper/account", { token: win.token })).json;
  assert.equal(accW.identity.cardName, "Winner");
  // the hidden trader still sees their own numbers
  const hid = await lb("metric=pnl&window=all", ghost); assert.equal(hid.me.wallet, ghost.wallet); assert.ok(!hid.leaders.some((r) => r.mine));
  const roi = await lb("metric=roi&window=7d"); assert.equal(roi.leaders[0].wallet, win.wallet); assert.ok(roi.leaders[0].roiBps > 0);
  const wr = await lb("metric=winrate&window=24h"); assert.equal(wr.leaders[0].wallet, win.wallet); assert.equal(wr.leaders[0].winRate, 1);
  assert.equal(wr.leaders.find((r) => r.public === false).winRate, 0);
  // signed out: same public view
  const anon = await lb("metric=pnl&window=all", null);
  assert.ok(!JSON.stringify(anon).includes(lose.wallet));
  // windows: a day later the 24 h board is empty, 7 d still has them
  w.advance(26 * 3_600_000);
  assert.equal((await lb("metric=pnl&window=24h")).leaders.length, 0);
  assert.equal((await lb("metric=pnl&window=7d")).leaders.length, 2);
  w.advance(8 * 24 * 3_600_000);
  assert.equal((await lb("metric=pnl&window=7d")).leaders.length, 0);
  assert.equal((await lb("metric=pnl&window=all")).leaders.length, 2);
  assert.equal(code(await w.call("GET", "/paper/leaderboard?metric=luck", { token: win.token })), "invalid_param");
  assert.equal(code(await w.call("GET", "/paper/leaderboard?window=1y", { token: win.token })), "invalid_param");
  w.close();
});

test("leaderboard delay: only trades closed before the delay count, the caller's own row is live", async () => {
  const w = await setup({ config: { leaderboardDelaySec: 3_600 } });
  const a = await w.login(), b = await w.login();
  await w.call("PUT", "/me", { token: a.token, body: { public: true } });
  for (const u of [a, b]) {
    await w.order(u, long("100", "150"));
    w.advance(250_000, 760n); w.fake.price(w.mint, Q(110)); await w.svc.crank();
    await w.order(u, { side: "long", action: "close", referencePriceQ64: Q(110).toString(), slippageBps: 100 });
    w.fake.price(w.mint, Q(100)); w.advance(250_000, 760n * 3n); await w.svc.crank();
  }
  const lb = async (u) => (await w.call("GET", "/paper/leaderboard?metric=pnl&window=all", u ? { token: u.token } : {})).json;
  let r = await lb(a);
  assert.equal(r.delaySec, 3_600); assert.equal(r.leaders.length, 0, "just closed: not on the board yet");
  assert.equal(r.me.trades, 1, "own row is live"); assert.match(r.note, /1 h delay/);
  w.advance(3_700_000);
  r = await lb(a);
  assert.equal(r.leaders.length, 2, "visible once the delay has passed");
  assert.ok(r.asOf <= Math.floor((Date.now() + 1) / 1000) + 10_000_000);
  w.close();
});

test("graduation: a migrated curve moves its market to tier 1; warming pools refuse opens but allow closes", async () => {
  const w = await setup();
  const u = await w.login();
  assert.equal((await w.order(u, long("100", "150"))).status, 200);
  w.fake.price(w.mint, Q(100), Q(100), { warming: true, solReserve: 3_000n * 1_000_000_000n });
  Object.assign(w.fake.tokens.get(w.mint), { complete: true, migrated: true, virtualSol: 3_000n * 1_000_000_000n, virtualTokens: 7_680_000_000_000n /* final price = Q(100) */ });
  w.advance(10_000);
  const open = await w.order(u, long("50", "80", { action: "increase" }));
  assert.equal(open.json.status, "rejected"); assert.equal(open.json.reason, "market_warming_up");
  const mk = (await w.call("GET", `/paper/markets/${w.mint}`, { token: u.token })).json;
  assert.equal(mk.tier, 1); assert.equal(mk.graduated, true); assert.ok(mk.reasons.includes("warming_up")); assert.equal(mk.tradable, false);
  assert.equal(mk.limits.maxLeverage, 5);
  const close = await w.order(u, { side: "long", action: "close", referencePriceQ64: Q(1).toString(), slippageBps: 500 });
  assert.equal(close.status, 200); assert.equal(close.json.kind, "close");
  // a pool with history trades again
  w.fake.price(w.mint, Q(100), Q(100), { warming: false });
  w.advance(10_000);
  assert.equal((await w.order(u, long("100", "400"))).status, 200); // tier 1 allows 5x
  w.close();
});

test("a curve that sold out but has not migrated has no market to open", async () => {
  const w = await setup();
  const u = await w.login();
  const m2 = newUser().wallet; w.fake.add(m2, { complete: true, symbol: "DONE" });
  await w.cache.refresh([]);
  const r = await w.call("POST", "/paper/orders", { token: u.token, body: { mint: m2, ...long("100", "150") } });
  assert.equal(r.status, 409); assert.equal(code(r), "curve_complete");
  const list = (await w.call("GET", "/paper/markets?q=done", { token: u.token })).json;
  assert.equal(list.total, 1); assert.equal(list.markets[0].tradable, false);
  w.close();
});

test("restart safety: a new service on the same database carries on; the crank loop starts and stops", async () => {
  const w = await setup();
  const u = await w.login();
  await w.order(u, long("100", "150"));
  w.advance(1_800_000);
  await w.svc.crank();
  const svc2 = new PaperService({ store: new PaperStore(w.store), cache: w.cache, now: w.now, network: "devnet", config: { ...LEGACY, leaderboardMinTrades: 1 } });
  assert.equal(svc2.summary(u.wallet).positions.length, 1);
  assert.equal(svc2.vaultView().lpAssets.split(".")[0] >= "100000", true);
  const rep = await svc2.crank();
  assert.equal(rep.errors, 0);
  const vaultRows = w.store.database.prepare("SELECT COUNT(*) AS c FROM paper_vault").get().c;
  assert.equal(vaultRows, 1); // not re-seeded
  assert.equal(w.store.database.prepare("SELECT COUNT(*) AS c FROM paper_lp WHERE wallet = 'paper-treasury'").get().c, 1);
  const stop = svc2.startCrank(20);
  await new Promise((r) => setTimeout(r, 120));
  stop();
  assert.ok(svc2.lastCrankMs() !== null);
  w.close();
});

test("a paper account is separate per wallet and a wallet cannot touch another's position", async () => {
  const w = await setup();
  const a = await w.login(), b = await w.login();
  await w.order(a, long("100", "150"));
  assert.equal((await w.call("GET", "/paper/positions", { token: b.token })).json.positions.length, 0);
  assert.equal(code(await w.order(b, { side: "long", action: "close", referencePriceQ64: Q(100).toString() })), "no_position");
  assert.equal((await w.call("GET", "/paper/account", { token: b.token })).json.cash, "10000.000000");
  w.close();
});

test("environment: PAPER_ENABLED defaults on and 0 turns it off; amounts parse; bad values are refused", async () => {
  const { paperEnabled, paperConfigFromEnv } = await import("../dist/paper/setup.js");
  assert.equal(paperEnabled({}), true);
  assert.equal(paperEnabled({ PAPER_ENABLED: "1" }), true);
  assert.equal(paperEnabled({ PAPER_ENABLED: "0" }), false);
  const d = paperConfigFromEnv({});
  assert.equal(d.startUsdc, USD(10_000)); assert.equal(d.topupUsdc, USD(1_000)); assert.equal(d.vaultSeedUsdc, USD(100_000)); assert.equal(d.maxPositions, 20);
  const c = paperConfigFromEnv({ PAPER_START_USDC: "2500.5", PAPER_TOPUP_USDC: "250", PAPER_MAX_POSITIONS: "5" });
  assert.equal(c.startUsdc, USD(2_500.5)); assert.equal(c.topupUsdc, USD(250)); assert.equal(c.maxPositions, 5);
  assert.throws(() => paperConfigFromEnv({ PAPER_START_USDC: "-5" }), /PAPER_START_USDC/);
  assert.throws(() => paperConfigFromEnv({ PAPER_START_USDC: "lots" }), /PAPER_START_USDC/);
});

test("GET /paper/markets/:mint returns the caller's room per side; room+1 is refused with that limit", async () => {
  const w = await setup();
  const u = await w.login();
  await w.svc.crank(); // the crank is what puts the fresh SOL price into the vault
  const room = async () => (await w.call("GET", `/paper/markets/${w.mint}`, { token: u.token })).json;
  let m = await room();
  assert.equal(m.capMult, 1);
  assert.deepEqual(m.room, { long: { maxSizeUsd: "600.000000", limit: "account" }, short: { maxSizeUsd: "600.000000", limit: "account" } }); // cap $3,000, 20% share
  const over = await w.order(u, long("400", "600.000001"));
  assert.equal(over.status, 409); assert.equal(code(over), "account_cap");
  const ok = await w.order(u, long("200", "300"));
  assert.equal(ok.json.status, "filled", JSON.stringify(ok.json));
  m = await room();
  assert.deepEqual(m.room.long, { maxSizeUsd: "300.000000", limit: "account" }); // the whole position counts
  assert.equal((await w.order(u, long("200", "300.000001"))).json.error.code, "account_cap");
  assert.equal((await w.order(u, long("200", "300"))).json.status, "filled");
  // another account sees its own room: skew now binds on the long side (net $600 of $750)
  const v = await w.login();
  m = (await w.call("GET", `/paper/markets/${w.mint}`, { token: v.token })).json;
  assert.deepEqual(m.room.long, { maxSizeUsd: "150.000000", limit: "skew" });
  assert.equal(m.room.short.maxSizeUsd, "600.000000");
  assert.equal((await w.order(v, long("200", "150.000001"))).json.error.code, "skew_cap");
  w.close();
});

test("PAPER_CAP_MULT scales the caps in the API and shows in /paper/status; refused on mainnet", async () => {
  const w = await setup({ config: { capMult: 10 } });
  const u = await w.login();
  await w.svc.crank();
  assert.equal((await w.call("GET", "/paper/status", { token: u.token })).json.capMult, 10);
  const m = (await w.call("GET", `/paper/markets/${w.mint}`, { token: u.token })).json;
  assert.equal(m.capMult, 10);
  assert.equal(m.limits.oiCap, "30000.000000");
  assert.equal(m.room.long.maxSizeUsd, "6000.000000");
  assert.equal((await w.order(u, long("3100", "6000"))).json.status, "filled");
  assert.equal((await w.order(u, long("1", "1"))).json.error.code, "account_cap");
  w.close();
  const { capMultFromEnv } = await import("../dist/paper/setup.js");
  assert.equal(capMultFromEnv({}, "mainnet"), 1);
  assert.equal(capMultFromEnv({ PAPER_CAP_MULT: "1" }, "mainnet"), 1);
  assert.equal(capMultFromEnv({ PAPER_CAP_MULT: "25" }, "devnet"), 25);
  assert.throws(() => capMultFromEnv({ PAPER_CAP_MULT: "2" }, "mainnet"), /refused on mainnet/);
  for (const bad of ["0", "-1", "1.5", "abc", "1e3"]) assert.throws(() => capMultFromEnv({ PAPER_CAP_MULT: bad }, "devnet"), /positive integer/);
});

test("PAPER_CAP_MULT > 1 needs an RPC proven to be devnet; NETWORK must match the RPC", async () => {
  const { paperClusterError } = await import("../dist/paper/setup.js");
  assert.equal(paperClusterError("devnet", "devnet", 100), null);
  assert.equal(paperClusterError(undefined, "devnet", 100), null);
  assert.match(paperClusterError(undefined, "mainnet", 100), /provably devnet/); // NETWORK unset on a mainnet RPC
  assert.match(paperClusterError("devnet", "unknown", 100), /provably devnet/); // fail closed
  assert.match(paperClusterError("devnet", "mainnet", 1), /RPC serves mainnet/);
  assert.equal(paperClusterError("mainnet", "mainnet", 1), null);
  assert.equal(paperClusterError(undefined, "unknown", 1), null);
});

test("caps scale with the paper balance: $10,000 -> x20, $500 or less -> x1; capScale multiplies the room", async () => {
  const { capScaleFor } = await import("../dist/paper/service.js");
  assert.equal(capScaleFor(USD(10_000)), 20); assert.equal(capScaleFor(USD(500)), 1); assert.equal(capScaleFor(USD(100)), 1); assert.equal(capScaleFor(USD(1_250)), 2);
  const a = await setup(); const b = await setup({ config: { capScale: 20 } });
  const ua = await a.login(), ub = await b.login(); await a.svc.crank(); await b.svc.crank();
  const ra = (await a.call("GET", `/paper/markets/${a.mint}`, { token: ua.token })).json, rb = (await b.call("GET", `/paper/markets/${b.mint}`, { token: ub.token })).json;
  assert.equal(rb.capScale, 20);
  assert.equal(Number(rb.room.long.maxSizeUsd), Number(ra.room.long.maxSizeUsd) * 20);
  a.close(); b.close();
});

// ---- coins with an opening window ----------------------------------------------------------------
/** What `ringside_launch::Curve::cross_price_q64` gives on devnet for a batch that bought `out`. */
const crossPrice = (out) => {
  const vs = 500_000_000n, vt = 1_073_000_000_000_000n, y = vt - out, x = (vs * vt + y - 1n) / y;
  return (x << 64n) / y;
};

test("no paper market opens on a coin whose batch has not crossed", async () => {
  const w = await setup();
  try {
    const u = await w.login();
    w.fake.tokens.get(w.mint).opening = { crossed: false };
    await w.cache.refresh([w.mint]);
    const r = await w.order(u, long("100", "150"));
    assert.equal(r.status, 409); assert.equal(code(r), "opening_window");
    assert.equal(new PaperStore(w.store).getMarket(w.mint), null);
    assert.equal((await w.call("GET", `/paper/markets/${w.mint}`, { token: u.token })).status, 200, "the coin is still listed and readable");
  } finally { w.close(); }
});

test("a market young since the cross anchors at the batch price, not the launch price", async () => {
  const w = await setup();
  try {
    const u = await w.login();
    const price = crossPrice(320_000_000_000_000n);
    Object.assign(w.fake.tokens.get(w.mint), { createdSlot: w.fake.slot - 5_000n, opening: { crossed: true, openedSlot: w.fake.slot - 400n, batchTokensOut: 320_000_000_000_000n }, curveTwapQ64: price * 3n });
    w.fake.price(w.mint, price); w.fake.tokens.get(w.mint).curveTwapQ64 = price * 3n;
    await w.cache.refresh([w.mint]);
    const r = await w.order(u, { ...long("100", "150"), referencePriceQ64: price.toString() });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(BigInt(new PaperStore(w.store).getMarket(w.mint).bandAnchorQ64), price);
  } finally { w.close(); }
});

test("no paper market opens until selling does: 300 slots after the cross", async () => {
  const w = await setup();
  try {
    const u = await w.login();
    const price = crossPrice(200_000_000_000_000n);
    w.fake.tokens.get(w.mint).opening = { crossed: true, openedSlot: w.fake.slot - 299n, batchTokensOut: 200_000_000_000_000n };
    w.fake.price(w.mint, price);
    await w.cache.refresh([w.mint]);
    const order = () => w.order(u, { ...long("100", "150"), referencePriceQ64: price.toString() });
    const early = await order();
    assert.equal(early.status, 409); assert.equal(code(early), "opening_window");
    w.advance(10_000, 1n);
    await w.cache.refresh([w.mint]);
    const r = await order();
    assert.equal(r.status, 200, JSON.stringify(r.json));
  } finally { w.close(); }
});
