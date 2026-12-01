// Daily challenge: rotation, time-zone windows, each ranking rule on crafted trade logs, cache, admin-gated post text. Run: npx tsc --outDir dist && node --test test/growth-challenge.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { growthServer, newUser, trade, SocialStore, PaperStore, DOMAIN } from "./growth-harness.mjs";
import { CHALLENGES, Challenges, challengeFor, dayWindow, localDate, parseTz, addDays, validDate, postName, shortWallet, MIN_ROI_BASIS } from "../dist/growth/challenge.js";
import { growthEnv } from "../dist/growth/routes.js";

const TZ = "Australia/Perth";
const HOUR = 3600;
/** A date whose challenge is `id` (rotation is by calendar date). */
const dateFor = (id, from = "2026-12-01") => { for (let i = 0; i < 5; i++) { const d = addDays(from, i); if (challengeFor(d).id === id) return d; } throw new Error(id); };
const W = (n) => newUser().wallet;
function board(date, nowMs) {
  const store = new SocialStore(":memory:"), ps = new PaperStore(store), clock = { ms: nowMs ?? (dayWindow(TZ, addDays(date, 1)).startsAt + 3600) * 1000 };
  const ch = new Challenges(store.database, { tz: TZ, now: () => clock.ms });
  return { store, ps, ch, clock, win: dayWindow(TZ, date), name: (w, n, pub = true) => store.putProfile({ wallet: w, displayName: n, bio: "", avatarUrl: null, public: pub }) };
}

test("rotation: the five challenges cycle deterministically by calendar date", () => {
  assert.equal(CHALLENGES.length, 5);
  const ids = Array.from({ length: 10 }, (_, i) => challengeFor(addDays("2026-12-01", i)).id);
  assert.deepEqual(ids.slice(0, 5), ids.slice(5), "period of five");
  assert.equal(new Set(ids.slice(0, 5)).size, 5, "every challenge once per cycle");
  assert.equal(challengeFor("2026-12-01").id, challengeFor("2026-12-01").id);
  for (const c of CHALLENGES) for (const need of ["closed", "opened before the window", "fees"]) assert.ok(c.rule.includes(need) || c.rule.includes("before the window and closed"), `${c.id} rule mentions ${need}`);
  for (const c of CHALLENGES) assert.ok(/including positions opened before the window and closed in it/.test(c.rule) && /liquidation is a total loss/.test(c.rule), c.id);
  assert.deepEqual(CHALLENGES.map((c) => c.title), ["Best ROI on a single BTC/ETH/SOL trade", "Biggest memecoin win (USD PnL, single trade)", "Best ROI on any short", "Most profitable trader of the day", "Best ROI under 5x leverage"]);
});

test("time zone: Perth days are UTC+8 midnight to midnight; boundaries; UTC and a DST zone; bad zone refused", () => {
  const w = dayWindow("Australia/Perth", "2026-12-02");
  assert.equal(w.startsAt, Date.parse("2026-12-01T16:00:00Z") / 1000);
  assert.equal(w.endsAt, Date.parse("2026-12-02T16:00:00Z") / 1000);
  const at = (iso) => localDate("Australia/Perth", Date.parse(iso) / 1000);
  assert.equal(at("2026-12-02T15:59:59Z"), "2026-12-02", "last second of the day");
  assert.equal(at("2026-12-02T16:00:00Z"), "2026-12-03", "the end belongs to the next day");
  assert.equal(at("2026-12-01T16:00:00Z"), "2026-12-02", "the start is included");
  assert.equal(at("2026-12-01T15:59:59Z"), "2026-12-01");
  assert.deepEqual(dayWindow("UTC", "2026-12-02"), { date: "2026-12-02", startsAt: Date.parse("2026-12-02T00:00:00Z") / 1000, endsAt: Date.parse("2026-12-03T00:00:00Z") / 1000 });
  const ny = dayWindow("America/New_York", "2026-03-08"); // spring forward: a 23 h day
  assert.equal(ny.endsAt - ny.startsAt, 23 * HOUR);
  assert.equal(dayWindow("America/New_York", "2026-11-01").endsAt - dayWindow("America/New_York", "2026-11-01").startsAt, 25 * HOUR);
  assert.equal(parseTz(undefined), "Australia/Perth"); assert.equal(parseTz(""), "Australia/Perth");
  assert.throws(() => parseTz("Mars/Olympus"), /PAPER_CHALLENGE_TZ/);
  assert.equal(growthEnv({}).tz, "Australia/Perth");
  assert.deepEqual(growthEnv({ PAPER_CHALLENGE_TZ: "UTC", PAPER_ADMIN_WALLETS: " " }), { tz: "UTC", adminWallets: [] });
  const adm = W(); assert.deepEqual(growthEnv({ PAPER_ADMIN_WALLETS: `${adm}, ${adm}` }).adminWallets, [adm, adm]);
  assert.throws(() => growthEnv({ PAPER_ADMIN_WALLETS: "nope" }), /PAPER_ADMIN_WALLETS/);
  assert.ok(validDate("2026-02-28") && !validDate("2026-02-30") && !validDate("2026-2-3") && !validDate(null));
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  // a trade at the exact edges
  const b = board(dateFor("majors-roi")), { startsAt, endsAt } = b.win;
  const [x, y, z] = [W(), W(), W()];
  trade(b.ps, { ts: startsAt, wallet: x, pnl: 10 }); trade(b.ps, { ts: endsAt - 1, wallet: y, pnl: 20 }); trade(b.ps, { ts: endsAt, wallet: z, pnl: 90 }); trade(b.ps, { ts: startsAt - 1, wallet: z, pnl: 90 });
  assert.deepEqual(b.ch.leaders(b.win.date).map((l) => l.shortWallet), [shortWallet(y), shortWallet(x)], "[start, end): the next day's first second and the previous day's last do not count");
});

test("BTC/ETH/SOL ROI: best trade per wallet, fees included (pnl is net), memecoins and dust excluded, window rules, ties by earliest close", () => {
  const date = dateFor("majors-roi"), b = board(date), { startsAt: S, endsAt: E } = b.win;
  const [a, bb, c, d, e, f, g, h] = Array.from({ length: 8 }, W);
  trade(b.ps, { ts: S + 10, wallet: a, mint: "hl:BTC", pnl: 50, basis: 100 });                    // 50%
  trade(b.ps, { ts: S + 20, wallet: a, mint: "hl:ETH", pnl: 20, basis: 100 });                    // a's second trade is not a second entry
  trade(b.ps, { ts: S + 30, wallet: bb, mint: "hl:ETH", kind: "reduce", pnl: 60, basis: 100 });   // 60%: a partial reduce counts
  trade(b.ps, { ts: S + 40, wallet: c, mint: "hl:SOL", pnl: 60, basis: 100 });                    // 60% too, later than bb: loses the tie
  trade(b.ps, { ts: S + 50, wallet: d, mint: "hl:SOL", kind: "liquidation", pnl: -100 });          // liquidation = loss
  trade(b.ps, { ts: S + 60, wallet: e, mint: "SoMeMeMeCoin11111111111111111111111111111111", pnl: 900, basis: 100 }); // memecoin: wrong market
  trade(b.ps, { ts: S + 70, wallet: f, mint: "hl:BTC", pnl: 4, basis: 4 });                       // 100% but under the $5 minimum basis
  trade(b.ps, { ts: S - HOUR, wallet: g, kind: "open", mint: "hl:BTC", pnl: 0, basis: 100 });      // opened before the window ...
  trade(b.ps, { ts: S + 80, wallet: g, mint: "hl:BTC", pnl: 70, basis: 100 });                    // ... and closed inside it: counts
  trade(b.ps, { ts: S + 90, wallet: h, kind: "open", mint: "hl:BTC", pnl: 0, basis: 100 });        // opened inside, still open: nothing to rank
  assert.ok(4 * 1e6 < MIN_ROI_BASIS);
  const l = b.ch.leaders(date);
  assert.deepEqual(l.map((x) => [x.rank, x.shortWallet, x.value, x.valueText]), [
    [1, shortWallet(g), 7000, "+70.0% ROI"], [2, shortWallet(bb), 6000, "+60.0% ROI"], [3, shortWallet(c), 6000, "+60.0% ROI"], [4, shortWallet(a), 5000, "+50.0% ROI"]]);
  assert.ok(l.every((x) => Number.isInteger(x.tradeId)), "each entry names its trade");
  const v = b.ch.view(date);
  assert.equal(v.id, "majors-roi"); assert.equal(v.metric, "roiBps"); assert.equal(v.leaders.length, 4); assert.equal(v.startsAt, S); assert.equal(v.endsAt, E);
  // closing after the window or before it does not count even for an opening hour inside
  trade(b.ps, { ts: E, wallet: W(), pnl: 99 }); trade(b.ps, { ts: S - 1, wallet: W(), pnl: 99 });
  b.clock.ms += 31_000;
  assert.equal(b.ch.leaders(date).length, 4);
});

test("memecoin win: biggest USD PnL of one trade on Solana tokens and listed Hyperliquid memecoins, never BTC/ETH/SOL", () => {
  const date = dateFor("meme-win"), b = board(date), S = b.win.startsAt;
  const [a, bb, c, d, e] = Array.from({ length: 5 }, W);
  trade(b.ps, { ts: S + 1, wallet: a, mint: "hl:BTC", pnl: 9000, basis: 100 });
  trade(b.ps, { ts: S + 2, wallet: bb, mint: "TokenMint1111111111111111111111111111111111", pnl: 300, basis: 50 });
  trade(b.ps, { ts: S + 3, wallet: c, mint: "hl:kPEPE", pnl: 800, basis: 400 });
  trade(b.ps, { ts: S + 4, wallet: d, mint: "hl:AVAX", pnl: 5000, basis: 100 });   // not a memecoin
  trade(b.ps, { ts: S + 5, wallet: e, mint: "TokenMint2222222222222222222222222222222222", pnl: 800, basis: 400 }); // ties c: c closed first
  trade(b.ps, { ts: S + 6, wallet: bb, mint: "TokenMint2222222222222222222222222222222222", kind: "liquidation", pnl: -500, basis: 500 });
  const l = b.ch.leaders(date);
  assert.deepEqual(l.map((x) => [x.shortWallet, x.value]), [[shortWallet(c), 800], [shortWallet(e), 800], [shortWallet(bb), 300]]);
  assert.equal(l[0].valueText, "+$800.00 PnL"); assert.equal(b.ch.view(date).metric, "pnlUsd");
});

test("best ROI on a short: shorts only, longs with a better ROI do not count", () => {
  const date = dateFor("short-roi"), b = board(date), S = b.win.startsAt;
  const [a, bb, c] = Array.from({ length: 3 }, W);
  trade(b.ps, { ts: S + 1, wallet: a, side: 0, pnl: 500, basis: 100 });
  trade(b.ps, { ts: S + 2, wallet: bb, side: 1, mint: "TokenMint3333333333333333333333333333333333", pnl: 30, basis: 100 });
  trade(b.ps, { ts: S + 3, wallet: c, side: 1, mint: "hl:ETH", pnl: 40, basis: 100 });
  trade(b.ps, { ts: S + 4, wallet: a, side: 1, kind: "liquidation", pnl: -100 });
  assert.deepEqual(b.ch.leaders(date).map((x) => [x.shortWallet, x.value]), [[shortWallet(c), 4000], [shortWallet(bb), 3000]]);
});

test("best ROI under 5x: leverage is size / collateral and must be strictly below 5", () => {
  const date = dateFor("low-lev-roi"), b = board(date), S = b.win.startsAt;
  const [a, bb, c, d] = Array.from({ length: 4 }, W);
  trade(b.ps, { ts: S + 1, wallet: a, size: 400, collateral: 100, pnl: 20, basis: 100 });   // 4x, 20%
  trade(b.ps, { ts: S + 2, wallet: bb, size: 600, collateral: 100, pnl: 80, basis: 100 });  // 6x: out
  trade(b.ps, { ts: S + 3, wallet: c, size: 500, collateral: 100, pnl: 90, basis: 100 });   // exactly 5x: out
  trade(b.ps, { ts: S + 4, wallet: d, size: 499, collateral: 100, pnl: 10, basis: 100 });   // just under
  assert.deepEqual(b.ch.leaders(date).map((x) => [x.shortWallet, x.value]), [[shortWallet(a), 2000], [shortWallet(d), 1000]]);
});

test("most profitable trader: total realised PnL with at least 3 closed trades; liquidations subtract; ties go to who reached it first", () => {
  const date = dateFor("top-trader"), b = board(date), S = b.win.startsAt;
  const [a, bb, c, d, e] = Array.from({ length: 5 }, W);
  for (const [i, p] of [300, 200, -100].entries()) trade(b.ps, { ts: S + 10 + i, wallet: a, pnl: p, kind: p < 0 ? "liquidation" : "close" }); // 400 over 3
  trade(b.ps, { ts: S + 20, wallet: bb, pnl: 5000 }); trade(b.ps, { ts: S + 21, wallet: bb, pnl: 5000 });  // 2 trades: not enough
  for (const [i, p] of [200, 200, 100].entries()) trade(b.ps, { ts: S + 100 + i, wallet: c, pnl: p });   // 500, last close later
  for (const [i, p] of [250, 250].entries()) trade(b.ps, { ts: S + 30 + i, wallet: d, pnl: p }); trade(b.ps, { ts: S + 32, wallet: d, pnl: 0 }); // 500, last close earlier: wins the tie
  for (const [i, p] of [100, 100, -300].entries()) trade(b.ps, { ts: S + 40 + i, wallet: e, pnl: p, kind: p < 0 ? "liquidation" : "close" }); // net loss
  trade(b.ps, { ts: S - 5, wallet: e, pnl: 9999 }); // yesterday's
  trade(b.ps, { ts: S + 50, wallet: a, kind: "open", pnl: 0 }); // opens are not trades here
  const l = b.ch.leaders(date);
  assert.deepEqual(l.map((x) => [x.shortWallet, x.value]), [[shortWallet(d), 500], [shortWallet(c), 500], [shortWallet(a), 400]]);
  assert.equal(l[0].tradeId, undefined, "an aggregate has no single trade");
  assert.match(l[0].valueText, /^\+\$500\.00 PnL$/);
  assert.match(b.ch.view(date).rule, /at least 3 closed trades/);
});

test("display names, private profiles and `me`: private wallets are not listed but see their own rank", () => {
  const date = dateFor("meme-win"), b = board(date), S = b.win.startsAt;
  const [pub, hid, mid, nobody] = Array.from({ length: 4 }, W);
  b.name(pub, "Alice"); b.name(hid, "Secret", false);
  trade(b.ps, { ts: S + 1, wallet: hid, mint: "TokenMintAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", pnl: 900, basis: 100 });
  trade(b.ps, { ts: S + 2, wallet: pub, mint: "TokenMintAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", pnl: 500, basis: 100 });
  trade(b.ps, { ts: S + 3, wallet: mid, mint: "TokenMintAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", pnl: 100, basis: 100 });
  const v = b.ch.view(date, hid);
  assert.deepEqual(v.leaders.map((l) => [l.rank, l.displayName, l.shortWallet]), [[1, "Alice", shortWallet(pub)], [2, "", shortWallet(mid)]]);
  assert.ok(!JSON.stringify(v).includes(hid), "private wallet never listed");
  assert.equal(JSON.stringify(v.leaders).includes(pub), false, "full wallets are not in the public list");
  assert.deepEqual([v.me.rank, v.me.value], [1, 900]);
  assert.equal(b.ch.view(date, mid).me.rank, 2);
  assert.deepEqual(b.ch.view(date, nobody).me, { rank: null });
  assert.equal(b.ch.view(date).me, undefined, "no me when signed out");
});

test("cache: leaders are computed once per 30 s per challenge day", () => {
  const date = dateFor("short-roi"), b = board(date, dayWindow(TZ, date).startsAt * 1000 + 1000), S = b.win.startsAt;
  const [a, c] = [W(), W()];
  trade(b.ps, { ts: S + 1, wallet: a, side: 1, pnl: 10, basis: 100 });
  assert.equal(b.ch.leaders(date)[0].value, 1000);
  trade(b.ps, { ts: S + 2, wallet: c, side: 1, pnl: 90, basis: 100 });
  b.clock.ms += 29_000; assert.equal(b.ch.leaders(date)[0].value, 1000, "still cached at 29 s");
  b.clock.ms += 2_000; assert.equal(b.ch.leaders(date)[0].value, 9000, "refreshed after 30 s");
  assert.equal(b.ch.leaders(date)[0].shortWallet, shortWallet(c));
  // the query is served by the ts index
  const plan = b.store.database.prepare("EXPLAIN QUERY PLAN SELECT * FROM paper_trades t WHERE t.kind IN ('close') AND t.ts >= 1 AND t.ts < 2").all().map((r) => r.detail).join(" ");
  assert.match(plan, /paper_trades_ts/);
});

test("name sanitising and the X post: no mentions, links, tags or control characters, 20 characters, under 280, marked paper", () => {
  const w = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
  assert.equal(postName("@elonmusk check https://evil.example/x now", w), "check now");
  assert.equal(postName("hello@world.com", w), "hello");
  assert.equal(postName("win at evil.com/free #scam", w), "win at");
  assert.equal(postName("a\u0007b‮c​d\n\te", w), "a b c d e");
  assert.equal(postName("＠bob ＃tag www.x.io/y", w), shortWallet(w), "nothing left: the short wallet");
  assert.equal(postName("", w), shortWallet(w));
  assert.equal([...postName("🐸".repeat(40), w)].length, 20);
  assert.equal(postName("W".repeat(40), w), "W".repeat(20));
  for (const n of ["@a @b", "x@y", "https://a.b", "#c"]) { const o = postName(n, w); assert.ok(!/[@#]|https?:|www\./.test(o), `${n} -> ${o}`); }
  // every challenge, a worst-case winner name and value, the longest domain we allow
  for (let i = 0; i < 5; i++) {
    const date = addDays("2026-12-01", i), b = board(date), S = b.win.startsAt, win = W();
    b.name(win, "W".repeat(50));
    const mint = challengeFor(date).id === "meme-win" ? "TokenMintBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB" : "hl:BTC";
    for (let k = 0; k < 3; k++) trade(b.ps, { ts: S + 1 + k, wallet: win, mint, side: 1, size: 100, collateral: 100, pnl: 99_000_000, basis: 6 });
    const p = b.ch.post(date, "a-very-long-subdomain.example-ringside-domain.com");
    assert.ok(p, date);
    assert.ok(p.text.length <= 280, `${challengeFor(date).id}: ${p.text.length}`);
    assert.match(p.text, /\(paper\)/); assert.match(p.text, /^🏆 Ringside daily challenge — /);
    assert.ok(p.text.includes(`Tomorrow: ${challengeFor(addDays(date, 1)).title}`));
    assert.ok(p.text.includes("Play free: https://a-very-long-subdomain"));
    assert.ok(p.text.includes("Winner: " + "W".repeat(20) + " with "), "name capped at 20");
  }
  const b = board(dateFor("meme-win")), S = b.win.startsAt, win = W();
  b.name(win, "Bob");
  trade(b.ps, { ts: S + 1, wallet: win, mint: "TokenMintCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC", pnl: 123.456, basis: 10 });
  const p = b.ch.post(b.win.date, DOMAIN);
  assert.equal(p.text, `🏆 Ringside daily challenge — Biggest memecoin win (USD PnL, single trade)\nWinner: Bob with +$123.46 PnL (paper)\nTomorrow: ${challengeFor(addDays(b.win.date, 1)).title}\nPlay free: https://${DOMAIN}\n#Solana #memecoins`);
  assert.equal(board(dateFor("meme-win")).ch.post(dateFor("meme-win"), DOMAIN), null, "no winner, no post");
});

test("HTTP: public today's challenge and history; /post is admin-only, only for finished days", async () => {
  const admin = newUser(), other = newUser();
  const nowMs = Date.parse("2026-12-03T04:00:00Z"); // Perth: 2026-12-03 12:00
  const t = await growthServer({ nowMs, growth: { tz: TZ, adminWallets: [admin.wallet] } });
  try {
    const today = "2026-12-03", yday = "2026-12-02", dby = "2026-12-01";
    const wy = challengeFor(yday), wt = challengeFor(today);
    const [wallet1, wallet2] = [W(), W()];
    const mintFor = (d) => (challengeFor(d).id === "meme-win" ? "TokenMintDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD" : "hl:BTC");
    const put = (d, w, pnl) => { const S = dayWindow(TZ, d).startsAt; for (let i = 0; i < 3; i++) trade(t.ps, { ts: S + 100 + i, wallet: w, mint: mintFor(d), side: 1, size: 100, collateral: 100, pnl, basis: 100 }); };
    t.store.putProfile({ wallet: wallet1, displayName: "Yesterday @champ", bio: "", avatarUrl: null, public: true });
    put(yday, wallet1, 40); put(dby, wallet2, 30); put(today, wallet2, 20);
    // public, no sign-in
    const pub = await t.call("GET", "/paper/challenge");
    assert.equal(pub.status, 200);
    assert.deepEqual([pub.json.paper, pub.json.id, pub.json.date, pub.json.title, pub.json.rule], [true, wt.id, today, wt.title, wt.rule]);
    assert.equal(pub.json.startsAt, dayWindow(TZ, today).startsAt); assert.equal(pub.json.secondsLeft, dayWindow(TZ, today).endsAt - nowMs / 1000);
    assert.equal(pub.json.me, undefined); assert.equal(pub.json.leaders.length, 1);
    assert.ok(pub.json.leaders.length <= 10);
    // me when signed in
    const me = await t.login(other);
    const mine = await t.call("GET", "/paper/challenge", { token: me.token });
    assert.deepEqual(mine.json.me, { rank: null });
    assert.equal((await t.call("POST", "/paper/challenge")).status, 405);
    // history: previous days, most recent first
    const h = await t.call("GET", "/paper/challenge/history?days=2");
    assert.equal(h.status, 200); assert.deepEqual(h.json.history.map((x) => x.date), [yday, dby]);
    assert.equal(h.json.history[0].winner.shortWallet, shortWallet(wallet1)); assert.equal(h.json.history[0].id, wy.id);
    assert.equal((await t.call("GET", "/paper/challenge/history")).json.history.length, 7);
    assert.equal((await t.call("GET", "/paper/challenge/history?days=0")).status, 400);
    assert.equal((await t.call("GET", "/paper/challenge/history?days=500")).json.history.length, 30, "capped");
    // /post gating
    const P = (q, token) => t.call("GET", `/paper/challenge/post?date=${q}`, { token });
    assert.equal((await P(yday)).status, 401);
    assert.equal((await P(yday, me.token)).status, 403, "a signed-in non-admin");
    const adm = await t.login(admin);
    assert.equal((await P("yesterday", adm.token)).status, 400);
    assert.equal((await P("2026-02-30", adm.token)).status, 400);
    assert.equal((await P(today, adm.token)).status, 409, "today is not finished");
    assert.equal((await P("2026-11-20", adm.token)).status, 404, "no winner that day");
    const ok = await P(yday, adm.token);
    assert.equal(ok.status, 200);
    assert.ok(ok.json.text.length <= 280 && ok.json.length === ok.json.text.length);
    assert.match(ok.json.text, /Winner: Yesterday with /, "the @mention is stripped");
    assert.match(ok.json.text, /\(paper\)/); assert.ok(ok.json.text.includes(`Tomorrow: ${wt.title}`));
    assert.ok(!ok.json.text.includes("@"));
    assert.equal((await t.call("POST", `/paper/challenge/post?date=${yday}`, { token: adm.token })).status, 405);
  } finally { t.close(); }
});

test("PAPER_ENABLED=0 (no paper handler): the challenge routes do not exist; with no admins nobody can post", async () => {
  const t = await growthServer({ disabled: true });
  try {
    assert.equal((await t.call("GET", "/paper/challenge")).status, 404);
    assert.equal((await t.call("GET", "/paper/challenge/history")).status, 404);
  } finally { t.close(); }
  const t2 = await growthServer({ nowMs: Date.parse("2026-12-03T04:00:00Z") });
  try {
    const u = await t2.login();
    assert.equal((await t2.call("GET", "/paper/challenge/post?date=2026-12-01", { token: u.token })).status, 403);
  } finally { t2.close(); }
});
