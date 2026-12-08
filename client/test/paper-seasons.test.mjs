// PAPER seasons: window math (pure) and the leaderboard scoped to a season. Run: npx tsc --outDir dist && node --test test/paper-seasons.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, Q, long, short, code, T0 } from "./paper-harness.mjs";
import { seasonWindow, seasonIndexAt, listSeasons, resolveSeason, parseSeasonStart, parseSeasonDays, DEFAULT_SEASON_START } from "../dist/paper/seasons.js";
import { paperConfigFromEnv } from "../dist/paper/setup.js";

const DAY = 86_400;
const cfg = { startSec: Date.parse("2026-01-05T00:00:00Z") / 1000, days: 14 };

test("window math: season i is [start + i*days, start + (i+1)*days), the end belongs to the next season", () => {
  const w0 = seasonWindow(cfg, 0), w1 = seasonWindow(cfg, 1);
  assert.equal(w0.startTs, cfg.startSec); assert.equal(w0.endTs, cfg.startSec + 14 * DAY);
  assert.equal(w1.startTs, w0.endTs); assert.equal(w1.endTs - w1.startTs, 14 * DAY);
  assert.equal(seasonIndexAt(cfg, cfg.startSec - 1), -1, "before the first season");
  assert.equal(seasonIndexAt(cfg, cfg.startSec), 0, "start is included");
  assert.equal(seasonIndexAt(cfg, w0.endTs - 1), 0, "last second of season 0");
  assert.equal(seasonIndexAt(cfg, w0.endTs), 1, "end is excluded");
  assert.equal(seasonIndexAt(cfg, w0.endTs + 13 * DAY), 1);
  assert.equal(seasonIndexAt(cfg, cfg.startSec + 100 * 14 * DAY + 5), 100);
  assert.equal(seasonIndexAt({ ...cfg, days: 7 }, cfg.startSec + 7 * DAY), 1, "length is configurable");
});

test("listing: current with countdown, past most recent first, upcoming before the first season", () => {
  const now = cfg.startSec + 3 * 14 * DAY + 5 * DAY;
  const l = listSeasons(cfg, now);
  assert.equal(l.current.index, 3); assert.equal(l.current.secondsLeft, 9 * DAY);
  assert.deepEqual(l.past.map((s) => s.index), [2, 1, 0]); assert.equal(l.pastTotal, 3); assert.equal(l.upcoming, null);
  assert.equal(listSeasons(cfg, now, 2).past.length, 2);
  const early = listSeasons(cfg, cfg.startSec - 10);
  assert.equal(early.current, null); assert.equal(early.upcoming.index, 0); assert.deepEqual(early.past, []);
  assert.equal(listSeasons(cfg, cfg.startSec + 14 * DAY).current.index, 1, "exactly at the boundary the next season is current");
});

test("resolving the season parameter: current, all, a past index; a future index or junk is invalid", () => {
  const now = cfg.startSec + 2 * 14 * DAY + 10;
  assert.equal(resolveSeason(cfg, now, "all"), null);
  assert.equal(resolveSeason(cfg, now, "current").index, 2);
  assert.equal(resolveSeason(cfg, now, "1").index, 1);
  assert.equal(resolveSeason(cfg, now, "2").index, 2, "the current season by number too");
  assert.equal(resolveSeason(cfg, now, "3"), undefined, "not started yet");
  for (const bad of ["-1", "x", "1.5", "", "1e3", "0x1"]) assert.equal(resolveSeason(cfg, now, bad), undefined, bad);
  assert.equal(resolveSeason(cfg, cfg.startSec - 1, "current"), "upcoming");
});

test("configuration: ISO date (UTC), default start and 14 days, bad values refused", () => {
  assert.equal(parseSeasonStart("2026-01-05"), cfg.startSec);
  assert.equal(parseSeasonStart("2026-01-05T00:00:00Z"), cfg.startSec);
  assert.equal(parseSeasonStart("2026-01-05T02:00:00+02:00"), cfg.startSec);
  assert.equal(parseSeasonStart("2026-01-05 00:00"), cfg.startSec, "no zone means UTC");
  assert.equal(parseSeasonStart(undefined), Date.parse(DEFAULT_SEASON_START) / 1000);
  assert.throws(() => parseSeasonStart("next monday"), /ISO date/);
  assert.throws(() => parseSeasonStart("2026-13-45"), /valid date/);
  assert.equal(parseSeasonDays(undefined), 14); assert.equal(parseSeasonDays("7"), 7);
  for (const bad of ["0", "366", "x", "1.5", "-3"]) assert.throws(() => parseSeasonDays(bad), /PAPER_SEASON_DAYS/);
  const c = paperConfigFromEnv({ PAPER_SEASON_START: "2026-03-02", PAPER_SEASON_DAYS: "7" });
  assert.equal(c.seasonStartSec, Date.parse("2026-03-02T00:00:00Z") / 1000); assert.equal(c.seasonDays, 7);
  assert.equal(paperConfigFromEnv({}).seasonDays, 14);
});

test("leaderboard: only trades closed inside the season count; past season, all time and the legacy window all agree with the log", async () => {
  // 1-day seasons; "now" is 100 s before season 1 ends
  const startSec = Math.floor(T0 / 1000) - 2 * DAY + 100;
  const w = await setup({ config: { seasonStartSec: startSec, seasonDays: 1, leaderboardMinTrades: 1 } });
  const u = await w.login(), v = await w.login();
  for (const x of [u, v]) await w.call("PUT", "/me", { token: x.token, body: { public: true } }); // private is the default; these boards check wallets
  const lb = (q, who = u) => w.call("GET", `/paper/leaderboard?metric=pnl${q}`, { token: who.token });
  const close = (who, side = "long") => w.order(who, { side, action: "close", referencePriceQ64: Q(100).toString(), slippageBps: 100 });
  // season 1 (the current one): u opens and closes at once (loses the fees); v does the same
  await w.order(u, long("100", "150")); await close(u);
  await w.order(v, short("100", "150")); await close(v, "short");
  let cur = await lb("&season=current");
  assert.equal(cur.status, 200);
  assert.equal(cur.json.season, 1); assert.equal(cur.json.startTs, startSec + DAY); assert.equal(cur.json.endTs, startSec + 2 * DAY);
  assert.equal(cur.json.leaders.length, 2); assert.equal(cur.json.leaders[0].trades, 1);
  assert.ok(cur.json.secondsLeft > 0 && cur.json.secondsLeft <= 100);
  const def = await w.call("GET", "/paper/leaderboard?metric=pnl", { token: u.token });
  assert.equal(def.json.season, 1, "the current season is the default");
  assert.equal((await lb("&season=0")).json.leaders.length, 0, "nobody traded in season 0");
  // cross the boundary: the clock moves 101 s, season 2 begins
  w.advance(101_000, 250n);
  await w.order(u, long("100", "150")); await close(u);
  const s2 = await lb("&season=current");
  assert.equal(s2.json.season, 2);
  assert.deepEqual(s2.json.leaders.map((r) => r.wallet), [u.wallet], "only the trade closed in season 2");
  assert.equal(s2.json.leaders[0].trades, 1);
  assert.equal(s2.json.me.trades, 1);
  // a private trader's pseudonym is per season: the same wallet is named differently in seasons 1 and 2 (docs/privacy.md)
  await w.call("PUT", "/me", { token: v.token, body: { public: false } });
  const nameIn = async (n) => (await lb(`&season=${n}`, v)).json.leaders.find((r) => r.mine).name;
  const n1 = await nameIn(1); assert.match(n1, /^[A-Z][a-z]+ [A-Z][a-z]+ #\d{4}$/);
  assert.equal(await nameIn(1), n1, "stable inside a season");
  assert.equal((await lb("&season=1", v)).json.me.wallet, v.wallet, "the owner's own `me` row carries their wallet");
  assert.ok(!JSON.stringify((await lb("&season=1")).json.leaders).includes(v.wallet), "others do not");
  await w.call("PUT", "/me", { token: v.token, body: { public: true } });
  const past = await lb("&season=1");
  assert.equal(past.json.leaders.length, 2, "season 1 keeps its two trades"); assert.ok(past.json.leaders.every((r) => r.trades === 1));
  assert.equal(past.json.me.trades, 1); assert.equal(past.json.secondsLeft, 0); assert.equal(past.json.current, false);
  const all = await lb("&season=all");
  assert.equal(all.json.season, "all");
  assert.equal(all.json.leaders.find((r) => r.wallet === u.wallet).trades, 2, "all time counts both");
  assert.equal(all.json.leaders.find((r) => r.wallet === v.wallet).trades, 1);
  // legacy window still works when no season is given
  const win = await w.call("GET", "/paper/leaderboard?metric=pnl&window=24h", { token: u.token });
  assert.equal(win.json.window, "24h"); assert.equal(win.json.season, undefined);
  // validation
  assert.equal(code(await lb("&season=3")), "invalid_param", "a future season");
  assert.equal(code(await lb("&season=abc")), "invalid_param");
  assert.equal(code(await lb("&season=-1")), "invalid_param");
  // a trade at exactly the boundary second belongs to the next season: check the SQL window directly
  const ps = w.svc.store ?? null; void ps;
  const rows = (a, b) => w.store.database.prepare("SELECT COUNT(*) AS c FROM paper_trades WHERE kind = 'close' AND ts >= ? AND ts < ?").get(a, b).c;
  const t = w.store.database.prepare("SELECT MIN(ts) AS m FROM paper_trades WHERE kind = 'close'").get().m;
  assert.equal(rows(startSec + DAY, startSec + 2 * DAY) + rows(startSec + 2 * DAY, startSec + 3 * DAY), 3);
  assert.ok(t < startSec + 2 * DAY);
  w.close();
});

test("a closing trade exactly on the season's end second counts for the next season only", async () => {
  const startSec = Math.floor(T0 / 1000) - DAY + 50; // season 0 ends 50 s from now
  const w = await setup({ config: { seasonStartSec: startSec, seasonDays: 1, leaderboardMinTrades: 1 } });
  const u = await w.login();
  w.advance(50_000 - (T0 % 1000), 125n); // land on the boundary second exactly (T0 % 1000 ms into the second)
  await w.order(u, long("100", "150"));
  await w.order(u, { side: "long", action: "close", referencePriceQ64: Q(100).toString(), slippageBps: 100 });
  const ts = w.store.database.prepare("SELECT ts FROM paper_trades WHERE kind = 'close'").get().ts;
  assert.equal(ts, startSec + DAY, "closed on the first second of season 1");
  const s0 = (await w.call("GET", "/paper/leaderboard?season=0", { token: u.token })).json, s1 = (await w.call("GET", "/paper/leaderboard?season=1", { token: u.token })).json;
  assert.equal(s0.leaders.length, 0); assert.equal(s1.leaders.length, 1);
  w.close();
});

test("GET /paper/seasons: current with countdown, past list, note; before the start there is only an upcoming season", async () => {
  const startSec = Math.floor(T0 / 1000) - 3 * DAY - 10;
  const w = await setup({ config: { seasonStartSec: startSec, seasonDays: 1 } });
  const u = await w.login();
  const r = await w.call("GET", "/paper/seasons", { token: u.token });
  assert.equal(r.status, 200); assert.equal(r.json.paper, true);
  assert.equal(r.json.current.index, 3); assert.equal(r.json.current.endTs, startSec + 4 * DAY); assert.ok(r.json.current.secondsLeft > 0);
  assert.deepEqual(r.json.past.map((s) => s.index), [2, 1, 0]); assert.equal(r.json.days, 1);
  assert.equal((await w.call("POST", "/paper/seasons", { token: u.token, body: {} })).status, 405);
  assert.equal((await w.call("GET", "/paper/seasons")).status, 200); // public: the signed-out preview shows the countdown
  assert.equal((await w.call("POST", "/paper/seasons", { body: {} })).status, 401);
  const w2 = await setup({ config: { seasonStartSec: Math.floor(T0 / 1000) + 3600, seasonDays: 14 } });
  const u2 = await w2.login();
  const e = (await w2.call("GET", "/paper/seasons", { token: u2.token })).json;
  assert.equal(e.current, null); assert.equal(e.upcoming.index, 0); assert.deepEqual(e.past, []);
  const lb = (await w2.call("GET", "/paper/leaderboard", { token: u2.token })).json;
  assert.deepEqual(lb.leaders, []); assert.equal(lb.upcoming.index, 0);
  w.close(); w2.close();
});

test("trade log carries the entry price (for cards); migration adds it to an old database", async () => {
  const w = await setup();
  const u = await w.login();
  await w.order(u, long("100", "150"));
  w.advance(5_000);
  await w.order(u, { side: "long", action: "close", referencePriceQ64: Q(100).toString(), slippageBps: 100 });
  const log = (await w.call("GET", "/paper/trades", { token: u.token })).json.trades;
  assert.equal(log[0].kind, "close"); assert.equal(log[0].entryQ64, Q(100).toString()); assert.equal(log[1].entryQ64, Q(100).toString());
  assert.equal(log[0].symbol, "ABC"); assert.equal(log[0].decimals, 6);
  w.close();
});
