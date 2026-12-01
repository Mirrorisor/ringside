// PAPER token info (logo, description, links, market cap, volume from GeckoTerminal): parsers on JSON:API fixtures, sanitising of hostile
// input, the shared rate-limited queue, caching and persistence, and the API fields. No network.
// Run: npx tsc --outDir dist && node --test test/paper-tokeninfo.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanText, httpsUrl, cleanHandle, parseTokenInfo, parseTokenMarket, TokenInfoService, hlDisplayName, HL_SOLANA_MINTS, INFO_TTL_MS, MARKET_TTL_MS, GT_BASE } from "../dist/paper/tokeninfo.js";
import { PriceCache } from "../dist/paper/prices.js";
import { PaperService } from "../dist/paper/service.js";
import { PaperStore } from "../dist/paper/store.js";
import { SocialStore } from "../dist/social/store.js";
import { LEGACY, fakeSource, newUser, Q } from "./paper-harness.mjs";

const MINT = newUser().wallet, MINT2 = newUser().wallet;
const infoDoc = (a = {}, address = MINT) => ({ data: { id: `solana_${address}`, type: "token", attributes: { address, name: "Frog Coin", symbol: "FROG", image_url: "https://assets.example.com/frog.png", description: "A frog on Solana.",
  websites: ["https://frog.example.com"], discord_url: "https://discord.gg/frogs", telegram_handle: "frogchat", twitter_handle: "frogcoin", gt_score: 61.5, ...a } } });
const mktDoc = (a = {}, address = MINT) => ({ data: { id: `solana_${address}`, type: "token", attributes: { address, name: "Frog Coin", symbol: "FROG", total_supply: "1000000000.0", price_usd: "0.0123", fdv_usd: "12300000.5", market_cap_usd: null, volume_usd: { h24: "345678.9", h1: "1" }, ...a } } });

test("parser: the JSON:API token info document", () => {
  const i = parseTokenInfo(infoDoc(), MINT);
  assert.deepEqual(i, { name: "Frog Coin", symbol: "FROG", imageUrl: "https://assets.example.com/frog.png", description: "A frog on Solana.", websites: ["https://frog.example.com/"], twitter: "frogcoin", telegram: "frogchat", discord: "https://discord.gg/frogs", gtScore: 61.5 });
  assert.equal(parseTokenInfo(infoDoc({ address: MINT2 }, MINT2), MINT), null, "a document for another token is refused");
  for (const bad of [null, [], {}, { data: null }, { data: { attributes: [] } }, "x"]) assert.equal(parseTokenInfo(bad, MINT), null);
  const sparse = parseTokenInfo({ data: { attributes: { name: "X", image_url: "https://assets.geckoterminal.com/missing.png", websites: null, twitter_handle: null } } });
  assert.equal(sparse.imageUrl, null, "GeckoTerminal's placeholder is not a logo"); assert.deepEqual(sparse.websites, []); assert.equal(sparse.description, "");
});
test("parser: market data (market cap may be null: FDV is then the figure)", () => {
  assert.deepEqual(parseTokenMarket(mktDoc(), MINT), { fdvUsd: 12300000.5, marketCapUsd: null, volume24hUsd: 345678.9, totalSupply: 1e9, priceUsd: 0.0123 });
  assert.equal(parseTokenMarket(mktDoc({ market_cap_usd: "9000000" }), MINT).marketCapUsd, 9e6);
  const odd = parseTokenMarket(mktDoc({ fdv_usd: "NaN", volume_usd: "x", price_usd: "-1", total_supply: "1e40" }), MINT);
  assert.deepEqual([odd.fdvUsd, odd.volume24hUsd, odd.priceUsd, odd.totalSupply], [null, null, null, null]);
  assert.equal(parseTokenMarket({}, MINT), null);
});

test("sanitising: a malicious description, URLs and handles", () => {
  const evil = `<script>alert(1)</script><img src=x onerror=alert(2)>Hello\u0000\u0007 ‮evil​ text <<b>script>alert(3)<</b>/script>\n\n   ${"A".repeat(2_000)}`;
  const d = cleanText(evil, 600);
  assert.ok(!/[<>]/.test(d), "no angle brackets survive");
  assert.ok(!/[\u0000-\u001F\u007F‮​]/.test(d), "no control or bidi characters");
  assert.ok(!/script>|onerror=\s*alert\(2\)>/.test(d.replace(/\s/g, "")) || !/</.test(d));
  assert.ok([...d].length <= 600 && d.endsWith("…"), "capped at 600 with an ellipsis");
  assert.ok(d.startsWith("alert(1)") || d.includes("Hello"));
  assert.equal(cleanText(42, 10), ""); assert.equal(cleanText("a\n\tb   c", 10), "a b c");
  for (const u of ["http://x.example.com/a.png", "javascript:alert(1)", "data:image/png;base64,AAAA", "//x.example.com/a", "https://user:pw@x.example.com/", "https://localhost/", "https://x.example.com:8443/", "https://x.example.com/a b", "https://x.example.com/\"onerror=1", `https://x.example.com/${"a".repeat(400)}`, "ftp://x.example.com", "https://exa mple.com", 5, null, "https://x.example.com/<script>"]) assert.equal(httpsUrl(u), null, String(u));
  assert.equal(httpsUrl("https://x.example.com/a.png?b=1"), "https://x.example.com/a.png?b=1");
  for (const h of ["frog", "@frog", "A_b_9", "a".repeat(32)]) assert.ok(cleanHandle(h), h);
  for (const h of ["", "a".repeat(33), "fr og", "frog/../x", "frog\"><script>", "fr-og", "https://x.com/frog", null, 7]) assert.equal(cleanHandle(h), null, String(h));
  const m = parseTokenInfo(infoDoc({ description: evil, image_url: "http://insecure.example.com/x.png", websites: ["javascript:alert(1)", "https://ok.example.com", "http://nope.example.com", "https://ok.example.com", "https://b.example.com", "https://c.example.com", "https://d.example.com"],
    twitter_handle: "bad handle<script>", telegram_handle: "@good_one", discord_url: "https://evil.example.com/invite" }), MINT);
  assert.equal(m.imageUrl, null); assert.deepEqual(m.websites, ["https://ok.example.com/", "https://b.example.com/", "https://c.example.com/"], "https only, deduplicated, at most three");
  assert.equal(m.twitter, null); assert.equal(m.telegram, "good_one"); assert.equal(m.discord, null, "a Discord link must be on discord.gg / discord.com");
  assert.ok(!/[<>]/.test(m.description));
});

// ---- the queue -----------------------------------------------------------------------------------------------------------
function svcWith(o = {}) {
  let t = 1_700_000_000_000; const calls = [], sleeps = [];
  const fetchJson = o.fetchJson ?? (async (url) => {
    calls.push(url);
    const mint = url.slice(GT_BASE.length).replace("/info", "");
    return url.endsWith("/info") ? infoDoc({}, mint) : mktDoc({}, mint);
  });
  const s = new TokenInfoService({ fetchJson: async (u) => { if (!o.fetchJson) return fetchJson(u); calls.push(u); return o.fetchJson(u); }, sleep: async (ms) => { sleeps.push(ms); }, nowMs: () => t, gapMs: 2_500, store: o.store, log: o.log, ...(o.opts ?? {}) });
  return { s, calls, sleeps, adv: (ms) => { t += ms; } };
}
test("queue: one request at a time, a gap between requests, info and market data, never for non-Solana ids", async () => {
  const { s, calls, sleeps } = svcWith();
  s.touch([MINT, MINT2, "hl:BTC", "not an address", "../../etc", `${MINT}/info`]);
  assert.equal(s.peek(MINT), null, "nothing is known until the queue gets to it (a market never waits)");
  await s.idle();
  assert.equal(calls.length, 4);
  assert.deepEqual(calls.map((c) => c.replace(GT_BASE, "").replace(MINT2, "M2").replace(MINT, "M1")), ["M1/info", "M1", "M2/info", "M2"]);
  assert.deepEqual(sleeps, [2_500, 2_500, 2_500], "3 gaps for 4 requests: 24 a minute, under GeckoTerminal's 30");
  const p = s.peek(MINT);
  assert.equal(p.info.name, "Frog Coin"); assert.equal(p.market.fdvUsd, 12300000.5);
  assert.equal(s.peek("hl:BTC"), null);
});
test("cache: info 24 h, market data 10 min; fresh entries are not refetched; urgent goes first; duplicates are not queued twice", async () => {
  const { s, calls, adv } = svcWith();
  s.touch([MINT]); await s.idle(); assert.equal(calls.length, 2);
  s.touch([MINT]); await s.idle(); assert.equal(calls.length, 2, "fresh: no request");
  adv(MARKET_TTL_MS + 1); s.touch([MINT]); await s.idle(); assert.equal(calls.length, 3, "only the market data is stale after 10 minutes");
  assert.ok(!calls[2].endsWith("/info"));
  adv(INFO_TTL_MS); s.touch([MINT]); await s.idle(); assert.equal(calls.length, 5, "after 24 h both are refreshed");
  const q = svcWith();
  const others = Array.from({ length: 5 }, () => newUser().wallet);
  q.s.touch(others); q.s.touch(others); q.s.touch([MINT], true);
  assert.equal(q.s.pending, 11, "10 jobs + the 2 urgent - the one in flight, no duplicates");
  await q.s.idle();
  assert.equal(q.calls.length, 12);
  assert.ok(q.calls[1].includes(MINT) && q.calls[2].includes(MINT), "the market on screen goes next, ahead of everything queued");
});
test("a miss (404 / bad answer) is remembered and not retried at once; a 429 pauses a minute and retries; the queue is bounded", async () => {
  const logs = [];
  const ok404 = svcWith({ fetchJson: async () => { const e = new Error("GeckoTerminal answered 404"); e.status = 404; throw e; }, log: (m) => logs.push(m) });
  ok404.s.touch([MINT]); await ok404.s.idle();
  assert.equal(ok404.calls.length, 2); assert.equal(logs.length, 0, "a 404 is normal for a launch token");
  ok404.s.touch([MINT]); await ok404.s.idle(); assert.equal(ok404.calls.length, 2, "not asked again");
  const bad = svcWith({ fetchJson: async () => ({ nope: 1 }) });
  bad.s.touch([MINT]); await bad.s.idle(); assert.equal(bad.s.peek(MINT).info, null);
  let n = 0;
  const lim = svcWith({ fetchJson: async (u) => { if (n++ === 0) { const e = new Error("GeckoTerminal answered 429"); e.status = 429; throw e; } return u.endsWith("/info") ? infoDoc() : mktDoc(); }, log: (m) => logs.push(m) });
  lim.s.touch([MINT]); await lim.s.idle();
  assert.ok(lim.sleeps.includes(60_000), "paused for a minute"); assert.equal(lim.s.peek(MINT).info.symbol, "FROG");
  const small = svcWith({ opts: { maxQueue: 5 } });
  small.s.touch(Array.from({ length: 20 }, () => newUser().wallet)); assert.ok(small.s.pending <= 5, "bounded");
});
test("persistence: a restart serves the cached answers and fetches nothing until something is touched and stale", async () => {
  const social = new SocialStore(":memory:"), store = new PaperStore(social);
  const a = svcWith({ store }); a.s.touch([MINT]); await a.s.idle();
  const b = svcWith({ store });
  assert.equal(b.s.peek(MINT).info.name, "Frog Coin"); assert.equal(b.calls.length, 0, "nothing fetched on start: no burst");
  b.s.touch([MINT]); await b.s.idle(); assert.equal(b.calls.length, 0, "fresh from the database");
  assert.equal(new PaperStore(social).loadTokenInfo().length, 1);
});

// ---- the API fields ------------------------------------------------------------------------------------------------------
test("API: rows and detail carry imageUrl, name, market cap (FDV when there is none), volume and the About info; Hyperliquid names are static", async () => {
  let t = 1_700_000_000_000; const now = () => t;
  const social = new SocialStore(":memory:"), fake = fakeSource(now);
  fake.add(MINT, { symbol: "FROG", name: "Frog Coin" });
  const ti = new TokenInfoService({ fetchJson: async (u) => (u.endsWith("/info") ? infoDoc() : mktDoc()), sleep: async () => {}, nowMs: now, gapMs: 0 });
  const cache = new PriceCache(fake.source, { nowMs: now, ttlMs: 4_000, maxStaleMs: 30_000, fullRefreshMs: 1 });
  const svc = new PaperService({ store: new PaperStore(social), cache, now, network: "devnet", config: { ...LEGACY }, tokenInfo: ti });
  await svc.crank();
  const first = svc.markets({}).markets[0];
  assert.equal(first.imageUrl, null, "nothing yet: the row is served without it"); assert.equal(first.marketCapUsd, null);
  assert.equal(first.name, "Frog Coin");
  await ti.idle();
  const row = svc.markets({}).markets[0];
  assert.equal(row.imageUrl, "https://assets.example.com/frog.png");
  assert.equal(row.marketCapUsd, 12300000.5); assert.equal(row.marketCapKind, "fdv");
  assert.equal(row.volume24hUsd, 345678.9);
  assert.ok(row.liquidityUsd > 0, "pool SOL in USD");
  const d = await svc.marketDetail(MINT);
  assert.deepEqual(d.info, { description: "A frog on Solana.", websites: ["https://frog.example.com/"], twitter: "frogcoin", telegram: "frogchat", discord: "https://discord.gg/frogs" });
  const pub = PaperService.publicView(d);
  assert.ok(!("room" in pub) && !("creator" in pub) && pub.info && pub.imageUrl);
  assert.equal(hlDisplayName("BTC"), "Bitcoin"); assert.equal(hlDisplayName("kPEPE"), "Pepe"); assert.equal(hlDisplayName("ZZZ"), "ZZZ");
  assert.ok(HL_SOLANA_MINTS.SOL.startsWith("So1111"));
});
