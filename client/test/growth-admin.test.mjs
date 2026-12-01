// Admin statistics: GET /paper/admin/stats on a crafted database (Perth day boundaries, every series, top lists, vault, open interest, invites), the admin gate,
// the 60 s cache, and that no wallet address leaks. Run: npx tsc --outDir dist && node --test test/growth-admin.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { growthServer, newUser, trade, USD, SocialStore, PaperStore } from "./growth-harness.mjs";
import { AdminStats, marketType } from "../dist/growth/adminstats.js";
import { createMarket, newVault } from "../dist/paper/engine.js";

const NOW = Date.parse("2026-06-15T10:00:00Z"); // Perth: 2026-06-15 18:00
const sec = (iso) => Date.parse(iso) / 1000;
const W = () => newUser().wallet;

/** Crafted data. Perth days: 06-15 = [06-14T16:00Z, 06-15T16:00Z). */
async function craft() {
  const admin = newUser();
  const g = await growthServer({ nowMs: NOW, growth: { adminWallets: [admin.wallet], tz: "Australia/Perth" } });
  const a = await g.login(admin);
  g.db.prepare("UPDATE users SET first_seen = ? WHERE wallet = ?").run(sec("2020-01-01T00:00:00Z"), admin.wallet); // the admin's own real-time sign-in must not land in the window
  const [u1, u2, u3, u4, u5, u6] = Array.from({ length: 6 }, W);
  const seen = g.db.prepare("INSERT INTO users (wallet, first_seen) VALUES (?, ?)");
  seen.run(u1, sec("2026-06-14T15:59:59Z")); // Perth 06-14 23:59:59
  seen.run(u2, sec("2026-06-14T16:00:00Z")); // Perth 06-15 00:00:00
  seen.run(u3, sec("2026-06-15T09:00:00Z"));
  seen.run(u4, sec("2026-06-01T00:00:00Z")); // 06-01
  seen.run(u5, sec("2026-05-01T00:00:00Z")); // outside the 30 days
  const acct = (w) => g.ps.putAccount({ wallet: w, cash: USD(10_000), startUsdc: USD(10_000), topupsTotal: 0n, lastTopupTs: 0, createdAt: 1 });
  for (const w of [u1, u2, u3, u4, u5, u6]) acct(w);
  const T = (iso) => sec(iso);
  // 06-15 (today): u1 opens BTC, u1 closes 3 times (liquidation among them), u2 opens a memecoin and closes once
  trade(g.ps, { ts: T("2026-06-15T01:00:00Z"), wallet: u1, mint: "hl:BTC", kind: "open", size: 1000, collateral: 100 });
  trade(g.ps, { ts: T("2026-06-15T02:00:00Z"), wallet: u1, mint: "hl:BTC", kind: "close", size: 1000, collateral: 100, pnl: 50 });
  trade(g.ps, { ts: T("2026-06-15T03:00:00Z"), wallet: u1, mint: "hl:BTC", kind: "reduce", size: 500, collateral: 50, pnl: 20 });
  trade(g.ps, { ts: T("2026-06-15T04:00:00Z"), wallet: u1, mint: "hl:ETH", kind: "liquidation", size: 300, collateral: 30, pnl: -30 });
  trade(g.ps, { ts: T("2026-06-15T05:00:00Z"), wallet: u2, mint: "MemeRingMint111111111111111111111111111111", kind: "open", size: 200, collateral: 20 });
  trade(g.ps, { ts: T("2026-06-15T06:00:00Z"), wallet: u2, mint: "MemeRingMint111111111111111111111111111111", kind: "close", size: 200, collateral: 20, pnl: -5 });
  // 06-14 (yesterday): u1 opens + increase (increase is not "opened"), u3 closes; the 06-14T15:59:59Z fill is Perth 06-14, the 16:00:00Z one is Perth 06-15
  trade(g.ps, { ts: T("2026-06-14T15:59:59Z"), wallet: u3, mint: "hl:BTC", kind: "open", size: 100, collateral: 10 });
  trade(g.ps, { ts: T("2026-06-14T16:00:00Z"), wallet: u3, mint: "hl:BTC", kind: "increase", size: 50, collateral: 5 });
  trade(g.ps, { ts: T("2026-06-14T10:00:00Z"), wallet: u1, mint: "hl:BTC", kind: "close", size: 100, collateral: 10, pnl: 3 });
  // an old trade outside the 7-day window (still counts for totals and in its own day)
  trade(g.ps, { ts: T("2026-06-01T02:00:00Z"), wallet: u4, mint: "hl:SOL", kind: "close", size: 40, collateral: 4, pnl: 1 });
  // limit orders: u5 only placed one today (active, no fill); u1 also placed one (union, not double counted)
  const ord = (w, ts) => g.ps.addOrder({ wallet: w, mint: "hl:BTC", side: 0, collateral: USD(10), sizeUsd: USD(50), limitQ64: 1n, stopLossQ64: null, takeProfitQ64: null, createdTs: ts, expiresTs: ts + 1000 });
  ord(u5, T("2026-06-15T07:00:00Z")); ord(u1, T("2026-06-15T07:30:00Z"));
  // profiles: u2 private (left out of the top-traders list), u1 has a display name
  g.store.putProfile({ wallet: u1, displayName: "Champ", bio: "", avatarUrl: null, public: true });
  g.store.putProfile({ wallet: u2, displayName: "Hidden", bio: "", avatarUrl: null, public: false });
  // markets: a Ringside launch, an external pool and Hyperliquid BTC with open interest
  const mk = (mint, creator, oiLong, oiShort) => { const m = createMarket({ mint, curve: "c", creator, clock: { slot: 1n, ts: 1n }, anchorQ64: 1n << 64n }); m.oiLong = USD(oiLong); m.oiShort = USD(oiShort); g.ps.putMarket(m, 1); };
  mk("RingMint11111111111111111111111111111111111", u6, 100, 40);
  mk("MemeRingMint111111111111111111111111111111", "", 25, 25); // external: no creator
  mk("hl:BTC", "", 1000, 600); mk("hl:ETH", "", 0, 0);
  g.ps.saveTokenInfo("MemeRingMint111111111111111111111111111111", { info: { name: "Meme Ring", symbol: "MEMER", imageUrl: null, description: "", websites: [], twitter: null, telegram: null, discord: null, gtScore: null }, infoAt: 1, market: null, mktAt: 0 });
  // vault: balance 150,000 with 4,000 reserved and 6,000 trader collateral = 140,000 LP assets; 100,000 deposited and 5,000 withdrawn -> LP PnL +45,000
  g.ps.putVault(newVault({ balance: USD(150_000), reserved: USD(4_000), traderCollateral: USD(6_000), totalShares: 1n }));
  g.ps.setMeta("lp_deposited", String(USD(100_000))); g.ps.setMeta("lp_withdrawn", String(USD(5_000)));
  g.db.prepare("INSERT INTO paper_lp (wallet, shares) VALUES (?, ?)").run(u6, "5"); g.db.prepare("INSERT INTO paper_lp (wallet, shares) VALUES (?, ?)").run(u5, "0");
  // invites: 3 links, 2 claims (1 counted and active, 1 counted not active), 1 uncounted claim
  const code = g.db.prepare("INSERT INTO growth_codes (wallet, code, created_at) VALUES (?, ?, 1)");
  code.run(u1, "AAAAAAAA"); code.run(u2, "BBBBBBBB"); code.run(u3, "CCCCCCCC");
  const ref = g.db.prepare("INSERT INTO growth_referrals (referred, referrer, created_at, referred_first_seen, counted) VALUES (?, ?, 1, 1, ?)");
  ref.run(u3, u1, 1); // counted; u3 gets 3 closed trades below -> active
  ref.run(u2, u1, 1); // counted; u2 has only 1 closed trade -> not active
  ref.run(u4, u1, 0); // not counted
  for (let i = 0; i < 3; i++) trade(g.ps, { ts: T("2026-06-10T01:00:00Z") + i, wallet: u3, mint: "hl:BTC", kind: "close", size: 10, collateral: 1, pnl: 0.1 }); // u3 has 3 closing trades, so it is active
  return { g, a, admin, u: { u1, u2, u3, u4, u5, u6 } };
}
const day = (v, d) => v.daily.find((x) => x.date === d);

test("gate: anonymous 401, a signed-in non-admin 403 (nothing leaks), an admin 200", async () => {
  const { g, a } = await craft();
  try {
    assert.equal((await g.call("GET", "/paper/admin/stats")).status, 401);
    const other = await g.login();
    const r = await g.call("GET", "/paper/admin/stats", { token: other.token });
    assert.equal(r.status, 403); assert.equal(r.json.error.code, "forbidden"); assert.equal(JSON.stringify(r.json).includes("daily"), false);
    assert.equal((await g.call("POST", "/paper/admin/stats", { token: a.token })).status, 405);
    const ok = await g.call("GET", "/paper/admin/stats", { token: a.token });
    assert.equal(ok.status, 200); assert.equal(ok.json.paper, true); assert.equal(ok.json.tz, "Australia/Perth"); assert.equal(ok.json.daily.length, 30);
  } finally { g.close(); }
});

test("with no admin wallets configured nobody gets in", async () => {
  const g = await growthServer({ nowMs: NOW });
  try { const u = await g.login(); assert.equal((await g.call("GET", "/paper/admin/stats", { token: u.token })).status, 403); } finally { g.close(); }
});

test("daily series: Perth midnight boundaries, opened vs closed, volume, liquidations, entrants, union of orders and fills", async () => {
  const { g, a } = await craft();
  try {
    const v = (await g.call("GET", "/paper/admin/stats", { token: a.token })).json;
    assert.equal(v.today, "2026-06-15"); assert.equal(v.daily[29].date, "2026-06-15"); assert.equal(v.daily[0].date, "2026-05-17");
    // sign-ins: 23:59:59 Perth is the 14th, 00:00:00 Perth is the 15th
    assert.equal(day(v, "2026-06-14").signIns, 1); assert.equal(day(v, "2026-06-15").signIns, 2); assert.equal(day(v, "2026-06-01").signIns, 1);
    assert.equal(v.daily.reduce((s, d) => s + d.signIns, 0), 4, "the user from May 1 is outside the 30 days, the admin signed in long ago");
    const t = day(v, "2026-06-15");
    assert.equal(t.tradesOpened, 2); assert.equal(t.tradesClosed, 4); assert.equal(t.liquidations, 1);
    assert.equal(t.volumeUsd, 1000 + 1000 + 500 + 300 + 200 + 200 + 50); // the 06-14T16:00Z increase is Perth 06-15
    assert.equal(t.challengeEntrants, 2); // u1 and u2 closed trades
    assert.equal(t.activeTraders, 4); // u1, u2, u3 (increase) and u5 (order only); u1's order is not counted twice
    const y = day(v, "2026-06-14");
    assert.equal(y.tradesOpened, 1); assert.equal(y.tradesClosed, 1); assert.equal(y.volumeUsd, 200); assert.equal(y.activeTraders, 2); assert.equal(y.challengeEntrants, 1);
    assert.equal(day(v, "2026-06-10").tradesClosed, 3);
    assert.equal(day(v, "2026-06-13").activeTraders, 0);
  } finally { g.close(); }
});

test("totals: accounts, accounts with a trade, accounts with the minimum closed trades", async () => {
  const { g, a } = await craft();
  try {
    const v = (await g.call("GET", "/paper/admin/stats", { token: a.token })).json;
    assert.deepEqual(v.totals, { signedInUsers: 6, accounts: 6, withTrade: 4, withClosedTrades: 2, minClosedTrades: 3 }); // trades: u1 (6 closes), u2, u3 (3 closes), u4 -> u1 and u3 have >= 3
  } finally { g.close(); }
});

test("top markets (7 days) by volume with symbols and types; top traders by realised PnL without private profiles", async () => {
  const { g, a } = await craft();
  try {
    const v = (await g.call("GET", "/paper/admin/stats", { token: a.token })).json;
    assert.deepEqual(v.topMarkets, [
      { symbol: "BTC", type: "hyperliquid", volumeUsd: 2780, trades: 9, traders: 2 },
      { symbol: "MEMER", type: "external", volumeUsd: 400, trades: 2, traders: 1 },
      { symbol: "ETH", type: "hyperliquid", volumeUsd: 300, trades: 1, traders: 1 },
    ], "SOL (June 1) is older than 7 days");
    assert.deepEqual(v.topTraders.map((x) => [x.displayName, x.pnlUsd, x.trades]), [["Champ", 43, 4], ["", 0.3, 3]], "u2 has a private profile; u4's only trade is too old");
    for (const x of v.topTraders) assert.match(x.shortWallet, /^\w{4}\.\.\w{4}$/);
  } finally { g.close(); }
});

test("invites, vault and open interest by market type", async () => {
  const { g, a } = await craft();
  try {
    const v = (await g.call("GET", "/paper/admin/stats", { token: a.token })).json;
    assert.deepEqual(v.invites, { linksCreated: 3, claims: 3, counted: 2, active: 1 });
    assert.deepEqual(v.vault, { tvlUsd: 140_000, lpPnlUsd: 45_000, lpHolders: 1 });
    assert.deepEqual(v.openInterest, [
      { type: "ringside", markets: 1, longUsd: 100, shortUsd: 40, totalUsd: 140 },
      { type: "external", markets: 1, longUsd: 25, shortUsd: 25, totalUsd: 50 },
      { type: "hyperliquid", markets: 1, longUsd: 1000, shortUsd: 600, totalUsd: 1600 },
    ]);
  } finally { g.close(); }
});

test("privacy: the answer holds no wallet address (only the top traders' short form), no IP and no prefix hash", async () => {
  const { g, a, admin, u } = await craft();
  try {
    const text = JSON.stringify((await g.call("GET", "/paper/admin/stats", { token: a.token })).json);
    for (const w of [admin.wallet, ...Object.values(u)]) assert.equal(text.includes(w), false, "a full wallet address");
    assert.equal(/\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/.test(text), false, "nothing that looks like an address");
    assert.equal(/first_prefix|last_prefix|ip/i.test(Object.keys(JSON.parse(text)).join(" ")), false);
  } finally { g.close(); }
});

test("cache: the same answer for 60 s (flagged cached), a fresh one after", async () => {
  const { g, a } = await craft();
  try {
    const first = (await g.call("GET", "/paper/admin/stats", { token: a.token })).json;
    assert.equal(first.cached, false);
    g.db.prepare("INSERT INTO users (wallet, first_seen) VALUES (?, ?)").run(newUser().wallet, sec("2026-06-15T09:30:00Z"));
    g.clock.ms += 59_000;
    const again = (await g.call("GET", "/paper/admin/stats", { token: a.token })).json;
    assert.equal(again.cached, true); assert.equal(day(again, "2026-06-15").signIns, 2); assert.equal(again.asOf, first.asOf);
    g.clock.ms += 2_000;
    const fresh = (await g.call("GET", "/paper/admin/stats", { token: a.token })).json;
    assert.equal(fresh.cached, false); assert.equal(day(fresh, "2026-06-15").signIns, 3);
  } finally { g.close(); }
});

test("an empty database and a database with no paper tables give zeros, not errors; the day table follows the configured zone", () => {
  const store = new SocialStore(":memory:");
  const stats = new AdminStats(store.database, { tz: "UTC", now: () => NOW });
  const v = stats.view();
  assert.equal(v.daily.length, 30); assert.equal(v.today, "2026-06-15");
  assert.deepEqual(v.totals, { signedInUsers: 0, accounts: 0, withTrade: 0, withClosedTrades: 0, minClosedTrades: 3 });
  assert.deepEqual(v.topMarkets, []); assert.deepEqual(v.vault, { tvlUsd: 0, lpPnlUsd: 0, lpHolders: 0 });
  assert.deepEqual(v.invites, { linksCreated: 0, claims: 0, counted: 0, active: 0 });
  assert.deepEqual(v.openInterest.map((x) => x.totalUsd), [0, 0, 0]);
  new PaperStore(store); // paper tables, still empty
  const w = new AdminStats(store.database, { tz: "UTC", now: () => NOW, cacheMs: 0 }).view();
  assert.ok(w.daily.every((d) => d.tradesClosed === 0 && d.activeTraders === 0));
  store.close();
});

test("market types: hl: mints are Hyperliquid, a market with no creator is an external pool, anything else is a Ringside launch", () => {
  assert.equal(marketType("hl:BTC", ""), "hyperliquid"); assert.equal(marketType("Mint", ""), "external"); assert.equal(marketType("Mint", "Creator"), "ringside");
});
