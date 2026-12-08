// Invite links: codes, claim rules, IP-prefix rule, daily cap, active referrals and the invites leaderboard. Run: npx tsc --outDir dist && node --test test/growth-invites.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { growthServer, newUser, trade, SocialStore, PaperStore, DOMAIN, SECRET } from "./growth-harness.mjs";
import { Referrals, normalizeCode, ipPrefix, CLAIM_WINDOW_SEC, RETENTION_SEC } from "../dist/growth/referrals.js";

const T0 = Date.parse("2026-02-10T12:00:00Z");
/** Referrals on a bare store with a scripted clock: sign wallets in at exact times, no HTTP. */
function bare(o = {}) {
  const store = new SocialStore(":memory:"), ps = new PaperStore(store), clock = { ms: T0 };
  const r = new Referrals(store, { secret: SECRET, now: () => clock.ms, ...o });
  const join = (w, ip, ms = clock.ms) => { store.recordSignIn(w, ms); r.recordSignIn(w, ip, ms); };
  return { store, ps, r, clock, join, db: store.database };
}
const closes = (ps, w, n, ts = Math.floor(T0 / 1000)) => { for (let i = 0; i < n; i++) trade(ps, { ts: ts + i, wallet: w, pnl: 1 }); };

test("codes: 8-char Crockford base32, stable per wallet, unique across wallets, look-alikes normalised", () => {
  const { r } = bare();
  const ws = Array.from({ length: 200 }, () => newUser().wallet);
  const codes = ws.map((w) => r.codeFor(w));
  for (const c of codes) assert.match(c, /^[0-9A-HJKMNP-TV-Z]{8}$/);
  assert.equal(new Set(codes).size, ws.length, "no collisions");
  assert.deepEqual(ws.map((w) => r.codeFor(w)), codes, "stable");
  assert.equal(normalizeCode(codes[0].toLowerCase()), codes[0]);
  assert.equal(normalizeCode("ilo0ilo0"), "11001100", "I, L -> 1 and O -> 0");
  for (const bad of [null, 5, "", "short", "ABCDEFGHIJ", "ABCD EFG", "U".repeat(8), "A".repeat(40)]) assert.equal(normalizeCode(bad), null, String(bad));
  assert.equal(r.walletOf(codes[3]), ws[3]);
});

test("a code survives a restart (stored in the database, not derived from the secret)", () => {
  const { store, r } = bare();
  const w = newUser().wallet, code = r.codeFor(w);
  assert.equal(new Referrals(store, { secret: "x".repeat(40) }).codeFor(w), code);
});

test("claim: self, unknown, double, reciprocal and window expiry are ignored; a good claim links once", () => {
  const { r, clock, join } = bare();
  const [a, b, c] = [newUser().wallet, newUser().wallet, newUser().wallet];
  join(a, "10.0.0.1"); const ca = r.codeFor(a);
  join(b, "10.1.0.1"); join(c, "10.2.0.1");
  assert.equal(r.claim(a, ca), false, "self-referral");
  assert.equal(r.claim(b, "ZZZZZZZZ"), false, "unknown code");
  assert.equal(r.claim(b, 12345), false, "not a string");
  assert.equal(r.claim(b, ca.toLowerCase()), true, "case-insensitive");
  assert.equal(r.referrerOf(b), a);
  assert.equal(r.claim(b, r.codeFor(c)), false, "referred once, never changed");
  assert.equal(r.referrerOf(b), a);
  assert.equal(r.claim(a, r.codeFor(b)), false, "A cannot be referred by the wallet A referred");
  // window: ten minutes from the first-ever sign-in
  const d = newUser().wallet; join(d, "10.3.0.1");
  clock.ms += CLAIM_WINDOW_SEC * 1000 + 1000;
  assert.equal(r.claim(d, ca), false, "too late");
  const e = newUser().wallet; join(e, "10.4.0.1"); clock.ms += CLAIM_WINDOW_SEC * 1000;
  assert.equal(r.claim(e, ca), true, "exactly at the limit is still inside");
  assert.equal(r.claim(newUser().wallet, ca), false, "a wallet that never signed in cannot claim");
});

test("IP prefix rule: same IPv4 /24 or IPv6 /48 as the referrer's last sign-in is linked but not counted; only salted hashes are stored", () => {
  const { r, join, db, ps } = bare();
  const ref = newUser().wallet; join(ref, "203.0.113.5"); const code = r.codeFor(ref);
  const cases = [["203.0.113.200", 0], ["203.0.114.1", 1], ["::ffff:203.0.113.9", 0], ["198.51.100.1", 1]];
  const ws = cases.map(() => newUser().wallet);
  cases.forEach(([ip], i) => { join(ws[i], ip); assert.equal(r.claim(ws[i], code), true); closes(ps, ws[i], 3); });
  const info = r.info(ref);
  assert.equal(info.invited, 4, "all four are linked");
  assert.equal(info.active, 2, "only the two from other /24s count");
  // IPv6: /48 compare, the social server's /64 client keys included
  const ref6 = newUser().wallet; join(ref6, "2001:db8:1:2::/64"); const c6 = r.codeFor(ref6);
  const same = newUser().wallet, other = newUser().wallet;
  join(same, "2001:db8:1:ffff::/64"); join(other, "2001:db8:2:2::/64");
  r.claim(same, c6); r.claim(other, c6); closes(ps, same, 3); closes(ps, other, 3);
  assert.deepEqual([r.info(ref6).invited, r.info(ref6).active], [2, 1]);
  assert.equal(ipPrefix("2001:db8:1:2:3:4:5:6"), "2001:db8:1");
  assert.equal(ipPrefix("2001:0db8:0001::1"), "2001:db8:1");
  assert.equal(ipPrefix("203.0.113.5"), "203.0.113"); assert.equal(ipPrefix("unknown"), null); assert.equal(ipPrefix("999.1.1.1"), null);
  // storage: hashes only, never an address
  const rows = db.prepare("SELECT * FROM growth_signins").all();
  const dump = JSON.stringify(rows);
  for (const raw of ["203.0.113", "198.51.100", "2001", "db8"]) assert.ok(!dump.includes(raw), `raw ${raw} not stored`);
  for (const row of rows) { assert.match(row.first_prefix, /^[0-9a-f]{24}$/); assert.match(row.last_prefix, /^[0-9a-f]{24}$/); }
  assert.equal(rows.find((x) => x.wallet === ref).last_prefix, rows.find((x) => x.wallet === ws[0]).first_prefix, "same /24 -> same hash");
  // a different secret salts differently
  const alt = new Referrals(new SocialStore(":memory:"), { secret: "z".repeat(40) });
  alt.recordSignIn(ref, "203.0.113.5", T0);
  assert.notEqual(alt.db.prepare("SELECT last_prefix AS p FROM growth_signins").get().p, rows.find((x) => x.wallet === ref).last_prefix);
});

test("IP prefix hashes are wiped after 30 days; the referral itself (a flag, no hash) remains", () => {
  const { r, join, db, clock } = bare();
  const a = newUser().wallet, b = newUser().wallet;
  join(a, "203.0.113.5"); join(b, "198.51.100.5"); r.claim(b, r.codeFor(a));
  assert.ok(db.prepare("SELECT COUNT(*) c FROM growth_signins WHERE first_prefix != ''").get().c >= 2);
  clock.ms += (RETENTION_SEC + 60) * 1000;
  r.recordSignIn(newUser().wallet, "192.0.2.1", clock.ms); // any later sign-in triggers the purge
  const left = db.prepare("SELECT wallet, first_prefix, last_prefix FROM growth_signins").all().filter((x) => x.wallet === a || x.wallet === b);
  for (const x of left) { assert.equal(x.first_prefix, ""); assert.equal(x.last_prefix, ""); }
  assert.equal(r.referrerOf(b), a);
});

test("daily cap: at most 50 (here 3) counted referrals per referrer per UTC day; the rest are linked, uncounted, and the cap resets next day", () => {
  const { r, join, ps, clock } = bare({ dailyCap: 3 });
  const ref = newUser().wallet; join(ref, "10.9.9.9"); const code = r.codeFor(ref);
  const mk = (i) => { const w = newUser().wallet; join(w, `10.${i}.0.1`); assert.equal(r.claim(w, code), true); closes(ps, w, 3, Math.floor(clock.ms / 1000)); return w; };
  for (let i = 0; i < 5; i++) mk(i);
  assert.deepEqual([r.info(ref).invited, r.info(ref).active], [5, 3]);
  clock.ms += 86_400_000; // next UTC day
  mk(20);
  assert.deepEqual([r.info(ref).invited, r.info(ref).active], [6, 4]);
});

test("active = at least 3 closed trades (opens do not count); closes, reduces, liquidations and ADL do", () => {
  const { r, join, ps } = bare();
  const ref = newUser().wallet; join(ref, "10.0.0.1"); const code = r.codeFor(ref);
  const w = newUser().wallet; join(w, "10.1.0.1"); r.claim(w, code);
  const ts = Math.floor(T0 / 1000);
  trade(ps, { ts, wallet: w, kind: "open" }); trade(ps, { ts: ts + 1, wallet: w, kind: "open" }); trade(ps, { ts: ts + 2, wallet: w, kind: "increase" });
  trade(ps, { ts: ts + 3, wallet: w, kind: "close" }); trade(ps, { ts: ts + 4, wallet: w, kind: "reduce" });
  assert.equal(r.info(ref).active, 0, "two closes");
  trade(ps, { ts: ts + 5, wallet: w, kind: "liquidation", pnl: -100 });
  assert.equal(r.info(ref).active, 1);
  assert.equal(new Referrals(r.social, { secret: SECRET, now: () => T0, minTrades: 5 }).info(ref).active, 0, "the threshold is configurable");
});

test("invites leaderboard: referrals count in the season the referred wallet signed up; ordering, privacy, other seasons, 'all'", async () => {
  const S0 = Date.parse("2026-02-02T00:00:00Z") / 1000, W = 7 * 86_400; // 7-day seasons
  const t = await growthServer({ nowMs: (S0 + W + 3 * 86_400) * 1000, growth: { season: { startSec: S0, days: 7 }, minTrades: 3 } });
  try {
    const { store, ps, clock } = t;
    const R = new Referrals(store, { secret: SECRET, now: () => clock.ms, minTrades: 3 });
    const star = newUser(), mid = newUser(), priv = newUser();
    for (const u of [star, mid, priv]) { store.recordSignIn(u.wallet, (S0 - 86_400) * 1000); R.recordSignIn(u.wallet, `10.${100 + [star, mid, priv].indexOf(u)}.1.1`, (S0 - 86_400) * 1000); }
    store.putProfile({ wallet: star.wallet, displayName: "Star", bio: "", avatarUrl: null, public: true });
    store.putProfile({ wallet: priv.wallet, displayName: "Hidden", bio: "", avatarUrl: null, public: false });
    store.putProfile({ wallet: mid.wallet, displayName: "", bio: "", avatarUrl: null, public: true }); // opted in, no name (private is the default)
    const refer = (who, at, trades, ipn) => {
      const w = newUser().wallet, ms = at * 1000;
      store.recordSignIn(w, ms); R.recordSignIn(w, `172.16.${ipn}.1`, ms);
      clock.ms = ms + 30_000; assert.equal(R.claim(w, R.codeFor(who.wallet)), true);
      closes(ps, w, trades, at);
      return w;
    };
    // season 0: star 2 active (+1 inactive), mid 1 active, priv 3 active. season 1: star 1 active, mid 2 active.
    let n = 1;
    refer(star, S0 + 100, 3, n++); refer(star, S0 + 200, 4, n++); refer(star, S0 + 300, 2, n++);
    refer(mid, S0 + 400, 3, n++);
    for (let i = 0; i < 3; i++) refer(priv, S0 + 500 + i, 3, n++);
    refer(star, S0 + W + 100, 3, n++);
    refer(mid, S0 + W + 200, 3, n++); refer(mid, S0 + W + 300, 3, n++);
    clock.ms = (S0 + W + 3 * 86_400) * 1000;
    const u = await t.login(newUser());
    const board = async (q) => (await t.call("GET", `/paper/leaderboard?metric=invites${q}`, { token: u.token }));
    let r0 = await board("&season=0");
    assert.equal(r0.status, 200);
    assert.deepEqual([r0.json.metric, r0.json.season, r0.json.paper, r0.json.minTrades], ["invites", 0, true, 3]);
    assert.deepEqual(r0.json.leaders.map((l) => [l.rank, l.wallet, l.activeInvites, l.invited]), [[1, star.wallet, 2, 3], [2, mid.wallet, 1, 1]], "private referrer left out; inactive not counted");
    assert.equal(r0.json.leaders[0].displayName, "Star");
    for (const k of ["pnl", "roiBps", "winRate", "trades", "wins", "volumeBasis", "paper"]) assert.ok(k in r0.json.leaders[0], `same shape: ${k}`);
    const r1 = await board("&season=1");
    assert.deepEqual(r1.json.leaders.map((l) => [l.wallet, l.activeInvites]), [[mid.wallet, 2], [star.wallet, 1]]);
    assert.equal(r1.json.current, true); assert.ok(r1.json.secondsLeft > 0);
    const cur = await board(""); assert.equal(cur.json.season, 1, "default season is the current one");
    const all = await board("&season=all");
    assert.deepEqual(all.json.leaders.map((l) => l.wallet).sort(), [star.wallet, mid.wallet].sort(), "a tie (3 each) is broken by who got there first");
    assert.equal(all.json.leaders[0].wallet, star.wallet);
    assert.deepEqual(all.json.leaders.map((l) => l.activeInvites), [3, 3]);
    assert.equal(all.json.season, "all");
    const limited = await board("&season=all&limit=1"); assert.equal(limited.json.leaders.length, 1);
    // `me` (private wallets see their own numbers)
    const pm = await t.call("GET", "/paper/leaderboard?metric=invites&season=0", { token: (await t.login(priv)).token });
    assert.equal(pm.json.me.activeInvites, 3); assert.ok(!pm.json.leaders.some((l) => l.wallet === priv.wallet));
    // validation, sign-in
    assert.equal((await board("&season=9")).status, 400, "a season that has not started");
    assert.equal((await board("&season=x")).status, 400);
    assert.equal((await t.call("GET", "/paper/leaderboard?metric=invites")).status, 401, "signed in like the other leaderboards");
    assert.equal((await t.call("GET", "/paper/leaderboard?metric=roi", { token: u.token })).status, 404, "other metrics still go to the paper handler");
  } finally { t.close(); }
});

test("HTTP: GET /social/invite, POST /social/invite/claim, and ref on sign-in; claim answers the same for good and bad codes", async () => {
  const t = await growthServer();
  try {
    const a = await t.login(newUser(), { ip: "203.0.113.5" });
    assert.equal((await t.call("GET", "/social/invite")).status, 401);
    const inv = await t.call("GET", "/social/invite", { token: a.token });
    assert.equal(inv.status, 200);
    assert.match(inv.json.code, /^[0-9A-HJKMNP-TV-Z]{8}$/);
    assert.equal(inv.json.url, `https://${DOMAIN}/?ref=${inv.json.code}`);
    assert.deepEqual([inv.json.invited, inv.json.active], [0, 0]);
    assert.equal((await t.call("GET", "/social/invite", { token: a.token })).json.code, inv.json.code, "stable");
    // via the sign-in request
    const b = await t.login(newUser(), { ip: "198.51.100.9", ref: inv.json.code });
    assert.equal((await t.call("GET", "/social/invite", { token: a.token })).json.invited, 1);
    // via the claim endpoint, right after the first sign-in
    const c = await t.login(newUser(), { ip: "192.0.2.77" });
    const good = await t.call("POST", "/social/invite/claim", { token: c.token, body: { code: inv.json.code } });
    const unknown = await t.call("POST", "/social/invite/claim", { token: (await t.login(newUser(), { ip: "192.0.2.78" })).token, body: { code: "ABCDEFGH" } });
    const twice = await t.call("POST", "/social/invite/claim", { token: c.token, body: { code: inv.json.code } });
    const self = await t.call("POST", "/social/invite/claim", { token: a.token, body: { code: inv.json.code } });
    for (const r of [good, unknown, twice, self]) { assert.equal(r.status, 200); assert.deepEqual(r.json, { ok: true }, "no oracle"); }
    assert.equal((await t.call("GET", "/social/invite", { token: a.token })).json.invited, 2, "b (ref at sign-in) and c (claim); not self, unknown or the repeat");
    // junk at sign-in never breaks it; junk in a claim is a plain 400/ok
    await t.login(newUser(), { ip: "192.0.2.80", ref: { x: 1 } });
    await t.login(newUser(), { ip: "192.0.2.81", ref: "not a code" });
    assert.equal((await t.call("POST", "/social/invite/claim", { token: c.token, body: { code: "X", extra: 1 } })).status, 400);
    assert.equal((await t.call("POST", "/social/invite/claim", { body: { code: "X" } })).status, 401);
    assert.equal((await t.call("GET", "/social/invite/claim", { token: c.token })).status, 405);
    // sign-in from the same /24 as the referrer: linked, not counted
    const d = await t.login(newUser(), { ip: "203.0.113.99", ref: inv.json.code });
    for (let i = 0; i < 3; i++) trade(t.ps, { ts: 1, wallet: d.wallet, pnl: 1 }), trade(t.ps, { ts: 1, wallet: b.wallet, pnl: 1 });
    const after = (await t.call("GET", "/social/invite", { token: a.token })).json;
    assert.deepEqual([after.invited, after.active], [3, 1], "b counts (other /24), d does not (same /24)");
  } finally { t.close(); }
});

test("growth hook is optional: without it /social/invite is just an unknown route", async () => {
  const store = new SocialStore(":memory:");
  const { createSocialServer } = await import("../dist/social/server.js");
  const s = createSocialServer({ store, secret: SECRET, domain: DOMAIN, ipRateLimit: false, authRateLimit: false, userRateLimit: false });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const r = await fetch(`http://127.0.0.1:${s.address().port}/social/invite`);
  assert.equal(r.status, 401);
  s.closeAllConnections(); s.close(); store.close();
});
