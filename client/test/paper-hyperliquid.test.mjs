// PAPER Hyperliquid markets: parser, listing, units, caps, leverage, TWAP, failure handling, an SL round trip, PnL card, the off switch.
// No network: a scripted fetch returns fixtures of the documented metaAndAssetCtxs shape. Run: npx tsc --outDir dist && node --test test/paper-hyperliquid.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseMetaAndAssetCtxs, HlParseError, hlConfigFromEnv, HyperliquidPriceSource, WithHyperliquid, withHyperliquid, decimalToQ64, isHlMint, hlMintOf, hlFetchDefault, HL_DEFAULT_URL,
} from "../dist/paper/hyperliquid.js";
import { TwapRing } from "../dist/paper/twap.js";
import { TwapRing as ExternalTwapRing } from "../dist/paper/external.js";
import { PriceCache } from "../dist/paper/prices.js";
import { PaperService, USDC } from "../dist/paper/service.js";
import { PaperStore } from "../dist/paper/store.js";
import { SocialStore } from "../dist/social/store.js";
import { parseOrder } from "../dist/paper/routes.js";
import * as E from "../dist/paper/engine.js";
import { q64ToSolPerToken, solPerTokenToQ64, parsePriceInput, previewOpen, fmtPrice, unitLabel } from "../dist/paper/view.js";
import { drawPnlCard, cardText } from "../dist/paper/pnlcard.js";
import { LEGACY, setup, newUser, code } from "./paper-harness.mjs";

const Q64 = 1n << 64n;
const U = (n) => BigInt(Math.round(n * 1e6));

// ---- fixtures of the documented shape: [ {universe:[{name, szDecimals, maxLeverage, isDelisted?, onlyIsolated?}]}, assetCtxs[] ] ------------------
/** e: {name, lev, mark, oi (coins), vlm, delisted?, extra?} */
function fixture(entries) {
  const universe = entries.map((e) => ({ name: e.name, szDecimals: 3, maxLeverage: e.lev ?? 10, ...(e.delisted ? { isDelisted: true } : {}), ...(e.isolated ? { onlyIsolated: true } : {}) }));
  const ctxs = entries.map((e) => ({
    funding: "0.0000125", openInterest: e.oi ?? "1000.5", prevDayPx: e.prev ?? e.mark, dayNtlVlm: e.vlm ?? "5000000.25", premium: "0.0004", oraclePx: e.mark, markPx: e.mark, midPx: e.mark, impactPxs: [e.mark, e.mark], dayBaseVlm: "123.4", ...(e.extra ?? {}),
  }));
  return [{ universe }, ctxs];
}
const BASE = () => [
  { name: "BTC", lev: 40, mark: "65000.0", oi: "50000", vlm: "2000000000" },
  { name: "ETH", lev: 25, mark: "3200.5", oi: "800000", vlm: "900000000" },
  { name: "SOL", lev: 20, mark: "150.25", oi: "9000000", vlm: "10" }, // far below the volume floor: always listed anyway
  { name: "DOGE", lev: 3, mark: "0.1523", oi: "900000000", vlm: "50000000" },
  { name: "kPEPE", lev: 10, mark: "0.0042", oi: "300000000", vlm: "2000000" },
  { name: "WIF", lev: 5, mark: "2.1", oi: "30000000", vlm: "30000000" },
  { name: "TINY", lev: 5, mark: "1.5", oi: "1000", vlm: "500000" },
  { name: "DEAD", lev: 5, mark: "1.0", oi: "10", vlm: "9000000000", delisted: true },
];

// ---- the parser ----------------------------------------------------------------------------------------------------
test("parser: the documented shape, exact Q64 prices, OI in USD, flags", () => {
  const doc = fixture([...BASE(), { name: "ISO", lev: 3, mark: "12", isolated: true }]);
  const p = parseMetaAndAssetCtxs(doc);
  assert.equal(p.skipped.length, 0);
  assert.equal(p.assets.length, 9);
  const btc = p.assets[0];
  assert.deepEqual([btc.name, btc.index, btc.szDecimals, btc.maxLeverage, btc.isDelisted, btc.onlyIsolated], ["BTC", 0, 3, 40, false, false]);
  assert.equal(btc.markPxQ64, 65000n * Q64, "markPx is USD per coin, exactly, in Q64");
  assert.equal(parseMetaAndAssetCtxs(fixture([{ name: "X", mark: "65000.5" }])).assets[0].markPxQ64, (130001n * Q64) / 2n);
  assert.equal(btc.oiUsd, 50000n * 65000n * 1_000_000n, "50,000 BTC at $65,000 = $3.25bn, 6 dp");
  assert.equal(btc.openInterest, "50000");
  assert.equal(btc.dayNtlVlm, 2e9);
  assert.equal(btc.midPxQ64, 65000n * Q64); assert.equal(btc.oraclePxQ64, 65000n * Q64);
  assert.equal(p.assets.find((a) => a.name === "DEAD").isDelisted, true);
  assert.equal(p.assets.find((a) => a.name === "ISO").onlyIsolated, true);
  assert.equal(p.assets.find((a) => a.name === "kPEPE").markPxQ64, decimalToQ64("0.0042"));
  assert.equal(decimalToQ64("0"), null); assert.equal(decimalToQ64("1e5"), null); assert.equal(decimalToQ64("-3"), null); assert.equal(decimalToQ64(" 3"), null);
});

test("parser: optional price fields may be absent, extra fields are ignored", () => {
  const doc = fixture([{ name: "BTC", mark: "100" }]);
  delete doc[1][0].midPx; delete doc[1][0].oraclePx; delete doc[1][0].prevDayPx; delete doc[1][0].funding;
  const a = parseMetaAndAssetCtxs(doc).assets[0];
  assert.deepEqual([a.midPxQ64, a.oraclePxQ64, a.prevDayPxQ64, a.funding], [null, null, null, null]);
});

test("parser: a wrong whole shape throws a clear HlParseError", () => {
  const bad = [null, undefined, "x", 5, {}, [], [{}], [{ universe: [] }], [{ universe: [] }, [], []], [{ universe: {} }, []], [{}, []], [{ universe: [] }, {}], [null, []],
    [{ universe: [{ name: "BTC", szDecimals: 1, maxLeverage: 5 }] }, []], // contexts do not line up with the universe
    [{ universe: [] }, [{ markPx: "1" }]]];
  for (const b of bad) {
    assert.throws(() => parseMetaAndAssetCtxs(b), (e) => e instanceof HlParseError && /^hyperliquid: /.test(e.message), JSON.stringify(b));
  }
  assert.throws(() => parseMetaAndAssetCtxs([{ universe: [] }, []].slice(0, 1)), /2-element array/);
  assert.throws(() => parseMetaAndAssetCtxs([{ universe: [{ name: "BTC", szDecimals: 1, maxLeverage: 5 }] }, []]), /has 0 entries but the universe has 1/);
  assert.throws(() => parseMetaAndAssetCtxs([{ universe: new Array(5001).fill(0) }, new Array(5001).fill(0)]), /implausible universe/);
});

test("parser: a malformed entry is skipped with a reason, the others survive", () => {
  const e = (o) => ({ name: "OK", lev: 5, mark: "10", ...o });
  const doc = fixture([e({ name: "GOOD" }), e({ name: "BT C" }), e({ name: "a'; DROP TABLE paper_markets;--" }), e({ name: "<img src=x onerror=1>" }), e({ name: "X".repeat(21) }), e({ name: "" }),
    e({ name: "NOPX", mark: "abc" }), e({ name: "ZERO", mark: "0" }), e({ name: "NEG", mark: "-5" }), e({ name: "EXP", mark: "1e5" }), e({ name: "NOOI", oi: "lots" }), e({ name: "NOVLM", vlm: "?" }),
    e({ name: "BADMID", extra: { midPx: "zz" } }), e({ name: "LEV0", lev: 0 }), e({ name: "GOOD" }), e({ name: "NUM", extra: { markPx: 5 } }), e({ name: "LAST" })]);
  doc[0].universe[2].szDecimals = "3"; // a bad szDecimals on one entry too
  doc[1][7] = null; // no context for ZERO's neighbour
  doc[0].universe.push(null); doc[1].push({ markPx: "1" }); // a non-object universe entry
  const p = parseMetaAndAssetCtxs(doc);
  assert.deepEqual(p.assets.map((a) => a.name), ["GOOD", "LAST"]);
  const reasons = Object.fromEntries(p.skipped.map((s) => [s.name ?? `#${s.index}`, s.reason]));
  assert.match(reasons["BT C"], /name is not/);
  assert.match(reasons["NOPX"], /markPx/); assert.match(reasons["EXP"], /markPx/); assert.match(reasons["NUM"], /markPx/);
  assert.match(reasons["LEV0"], /maxLeverage/); assert.match(reasons["NOOI"], /openInterest/); assert.match(reasons["NOVLM"], /dayNtlVlm/); assert.match(reasons["BADMID"], /midPx/);
  assert.equal(p.skipped.filter((s) => s.reason === "duplicate name").length, 1);
  assert.equal(p.skipped.length, 17 - 2 + 1, "every other entry is reported");
  for (const s of p.skipped) assert.ok(s.name === null || s.name.length <= 24, "reported names are bounded");
});

test("market ids: hl:<NAME> with NAME in [A-Za-z0-9]{1,20}, nothing else", () => {
  for (const ok of ["hl:BTC", "hl:kPEPE", "hl:1000BONK", `hl:${"A".repeat(20)}`]) assert.equal(isHlMint(ok), true, ok);
  for (const bad of ["hl:", "hl:A B", "hl:A'B", "hl:<b>", `hl:${"A".repeat(21)}`, "HL:BTC", "hl:BTC\n", "hl:BT-C", "hl:BTC/x", 5, null, "BTC", " hl:BTC"]) assert.equal(isHlMint(bad), false, String(bad));
  assert.equal(hlMintOf("ETH"), "hl:ETH");
  assert.equal(parseOrder({ mint: "hl:BTC", side: "long", action: "close" }).mint, "hl:BTC");
  assert.throws(() => parseOrder({ mint: "hl:B'; DROP", side: "long", action: "close" }), (e) => e.code === "invalid_mint");
  assert.throws(() => parseOrder({ mint: "hl:<script>", side: "long", action: "close" }), (e) => e.code === "invalid_mint");
});

// ---- config --------------------------------------------------------------------------------------------------------
test("config: defaults, overrides, bad values refuse", () => {
  assert.deepEqual(hlConfigFromEnv({}), { enabled: true, apiUrl: HL_DEFAULT_URL, pollMs: 5000, minVolumeUsd: 1_000_000, max: 30, capBpsOfOi: 10 });
  assert.equal(HL_DEFAULT_URL, "https://api.hyperliquid.xyz/info");
  const c = hlConfigFromEnv({ PAPER_HYPERLIQUID: "1", HL_API_URL: "http://127.0.0.1:9/info", PAPER_HL_POLL_MS: "2000", PAPER_HL_MIN_VOLUME_USD: "250000.5", PAPER_HL_MAX: "12", PAPER_HL_CAP_BPS_OF_OI: "25" });
  assert.deepEqual(c, { enabled: true, apiUrl: "http://127.0.0.1:9/info", pollMs: 2000, minVolumeUsd: 250000.5, max: 12, capBpsOfOi: 25 });
  assert.equal(hlConfigFromEnv({ PAPER_HYPERLIQUID: "0" }).enabled, false);
  for (const env of [{ PAPER_HL_POLL_MS: "5" }, { PAPER_HL_POLL_MS: "x" }, { PAPER_HL_MAX: "2" }, { PAPER_HL_MAX: "201" }, { PAPER_HL_CAP_BPS_OF_OI: "0" }, { PAPER_HL_MIN_VOLUME_USD: "-1" }, { HL_API_URL: "not a url" }, { HL_API_URL: "http://example.com/info" }, { HL_API_URL: "ftp://x/y" }]) {
    assert.throws(() => hlConfigFromEnv(env), Error, JSON.stringify(env));
  }
});

test("the TWAP sampler is the shared one (external.ts re-exports it)", () => {
  assert.equal(TwapRing, ExternalTwapRing);
  const r = new TwapRing(300_000, 1_000);
  r.add(0, 100n); r.add(150_000, 200n); r.add(300_000, 200n);
  assert.deepEqual(r.twap(), [150n, 300_000]);
});

// ---- a scripted rig ------------------------------------------------------------------------------------------------
const primary = { async discover() { return []; }, async read() { return { slot: 1n, quotes: [] }; }, async solUsd() { return null; } }; // no Solana side, no SOL price at all
function makeSource(o = {}) {
  let t = 1_700_000_000_000;
  const st = { entries: BASE(), doc: null, fail: false, fetches: 0, bodies: [], urls: [] };
  const cfg = hlConfigFromEnv(o.env ?? {});
  const fetchJson = async (url, body) => { st.fetches++; st.bodies.push(body); st.urls.push(url); if (st.fail) throw new Error("connect ETIMEDOUT"); return st.doc ?? fixture(st.entries); };
  const now = () => t;
  const hl = new HyperliquidPriceSource({ cfg, fetchJson, nowMs: now, log: o.log });
  return { st, hl, now, cfg, advance: (ms) => { t += ms; }, src: new WithHyperliquid(primary, hl, o.log) };
}
const price = (st, name, mark, oi) => { st.entries = st.entries.map((e) => (e.name === name ? { ...e, mark, ...(oi ? { oi } : {}) } : e)); };
/** BTC at $100 with Hyperliquid open interest big enough ($10bn) that the caps do not get in the way of a test that is about something else. */
const btc100 = (st) => price(st, "BTC", "100.0", "100000000");
function rig(o = {}) {
  const s = makeSource(o);
  const cache = new PriceCache(s.src, { nowMs: s.now, fullRefreshMs: 1 });
  const store = new SocialStore(":memory:");
  const svc = new PaperService({ store: new PaperStore(store), cache, now: s.now, network: "devnet", config: { ...LEGACY, leaderboardMinTrades: 1, ...(o.config ?? {}) } });
  const step = async (ms = 5_000) => { s.advance(ms); return svc.crank(); };
  const warm = async (n = 63) => { for (let i = 0; i < n; i++) await step(); };
  return { ...s, cache, svc, store, step, warm, close: () => store.close() };
}
const view = async (r, name) => (await r.svc.marketDetail(hlMintOf(name)));
const openReq = (r, side, collateral, size, extra = {}, name = "BTC") => async () => {
  const v = await view(r, name);
  return r.svc.order("wallet-a", { mint: hlMintOf(name), side, action: "open", collateral: U(collateral), sizeUsd: U(size), referencePriceQ64: BigInt(side === 0 ? v.fillQ64.openLong : v.fillQ64.openShort), slippageBps: 100, ...extra });
};

// ---- listing -------------------------------------------------------------------------------------------------------
test("listing: BTC, ETH, SOL always; the rest by volume above the floor; delisted skipped; one request per poll", async () => {
  const s = makeSource();
  await s.hl.tick();
  assert.equal(s.st.fetches, 1);
  assert.deepEqual(JSON.parse(s.st.bodies[0]), { type: "metaAndAssetCtxs" });
  assert.equal(s.st.urls[0], "https://api.hyperliquid.xyz/info");
  const names = s.hl.discoverQuotes().map((q) => q.mint).sort();
  assert.deepEqual(names, ["hl:BTC", "hl:DOGE", "hl:ETH", "hl:SOL", "hl:WIF", "hl:kPEPE"], "SOL is in with 10 USD of volume; TINY is under the floor; DEAD is delisted");
  s.advance(5_000); await s.hl.tick(); assert.equal(s.st.fetches, 2);
  await s.hl.tick(); assert.equal(s.st.fetches, 2, "polled again within the interval: no second request");
  const q = s.hl.discoverQuotes().find((x) => x.mint === "hl:BTC");
  assert.equal(q.quote, "usd"); assert.equal(q.creator, ""); assert.equal(q.symbol, "BTC"); assert.equal(q.hl.maxLeverage, 40);
  assert.equal(q.view.spot, 65000n * Q64);
});

test("listing: PAPER_HL_MAX caps the total (the three always count); a volume floor of 0 admits everything live", async () => {
  const s = makeSource({ env: { PAPER_HL_MAX: "5" } });
  await s.hl.tick();
  assert.deepEqual(s.hl.discoverQuotes().map((q) => q.mint).sort(), ["hl:BTC", "hl:DOGE", "hl:ETH", "hl:SOL", "hl:WIF"], "BTC, ETH, SOL plus the two biggest by volume");
  const z = makeSource({ env: { PAPER_HL_MIN_VOLUME_USD: "0" } });
  await z.hl.tick();
  assert.equal(z.hl.discoverQuotes().length, 7, "all but the delisted one");
  const none = makeSource(); none.st.entries = none.st.entries.filter((e) => e.name !== "SOL");
  await none.hl.tick();
  assert.ok(!none.hl.discoverQuotes().some((q) => q.mint === "hl:SOL"), "an always-listed name Hyperliquid does not list is simply absent");
});

test("listing: markets are added and never dropped; a coin that leaves the response goes unavailable and warming", async () => {
  const s = makeSource();
  await s.hl.tick();
  s.st.entries = s.st.entries.filter((e) => e.name !== "DOGE");
  s.st.entries.push({ name: "NEWC", lev: 5, mark: "9", vlm: "900000000" }); // a new volume leader appears
  s.advance(5_000); await s.hl.tick();
  const q = s.hl.discoverQuotes();
  assert.ok(q.some((x) => x.mint === "hl:NEWC"), "added");
  const doge = q.find((x) => x.mint === "hl:DOGE");
  assert.ok(doge, "never dropped");
  assert.equal(doge.view.warming, true);
  assert.equal(s.hl.status().markets.find((m) => m.name === "DOGE").reason, "not_in_response");
  s.advance(31_000);
  assert.equal(s.hl.discoverQuotes().length, 0, "everything is older than 30 s now: no stale quote is served");
  assert.ok(s.hl.has("hl:DOGE") && !s.hl.has("hl:TINY") && !s.hl.has("DOGE") && !s.hl.has("hl:DEAD"));
});

test("listing: PAPER_HL_MAX stops later additions; the tracked set never exceeds it once full", async () => {
  const s = makeSource({ env: { PAPER_HL_MAX: "5" } });
  await s.hl.tick();
  s.st.entries.push({ name: "HUGE", lev: 5, mark: "1", vlm: "9000000000" });
  s.advance(5_000); await s.hl.tick();
  assert.equal(s.hl.count(), 5); assert.ok(!s.hl.has("hl:HUGE"));
});

// ---- TWAP, warming, staleness --------------------------------------------------------------------------------------
test("TWAP: warming until 300 s of samples; a gap or a failed poll warms it up again; a quote older than 30 s is not served", async () => {
  const s = makeSource();
  const btc = () => s.hl.readAt(["hl:BTC"])[0];
  for (let k = 0; k <= 60; k++) {
    await s.hl.tick();
    if (k < 60) assert.equal(btc().view.warming, true, `warming at ${k * 5} s`);
    else assert.equal(btc().view.warming, false, "300 s covered");
    if (k < 60) s.advance(5_000);
  }
  assert.equal(btc().view.twap, 65000n * Q64);
  // a price move shows up in the TWAP slowly, the spot at once
  price(s.st, "BTC", "71500.0");
  s.advance(5_000); await s.hl.tick();
  assert.equal(btc().view.spot, 71500n * Q64);
  assert.equal(btc().view.twap, 65000n * Q64, "a sample's price counts from the moment it is taken, so the new price has not weighed in yet");
  s.advance(5_000); await s.hl.tick();
  assert.ok(btc().view.twap > 65000n * Q64 && btc().view.twap < 65200n * Q64, "5 s of 71,500 in 300 s: about 65,108");
  // staleness
  s.advance(11_000);
  assert.equal(btc().view.warming, true, "newest sample older than 2 poll intervals: warming");
  s.advance(20_000);
  assert.equal(btc(), undefined, "older than 30 s: not served");
  // a gap of more than 2 intervals throws the history away
  await s.hl.tick();
  assert.equal(btc().view.warming, true);
  assert.equal(s.hl.status().markets.find((m) => m.name === "BTC").coveredSec, 0);
});

test("fetch failure: no throw, every market goes warming, then it recovers and warms up again", async () => {
  const logs = [];
  const s = makeSource({ log: (m) => logs.push(m) });
  for (let k = 0; k <= 60; k++) { await s.hl.tick(); s.advance(5_000); }
  assert.equal(s.hl.readAt(["hl:BTC"])[0].view.warming, false);
  s.st.fail = true;
  await s.hl.tick(); // must not throw
  const q = s.hl.readAt(["hl:BTC"])[0];
  assert.equal(q.view.warming, true);
  assert.equal(s.hl.status().markets.find((m) => m.name === "BTC").state, "unavailable");
  assert.match(s.hl.status().lastError, /ETIMEDOUT/);
  for (let k = 0; k < 3; k++) { s.advance(5_000); await s.hl.tick(); }
  assert.equal(logs.filter((l) => /poll failed/.test(l)).length, 1, "one log line per outage, not one per poll");
  s.st.fail = false;
  s.advance(5_000); await s.hl.tick();
  assert.equal(s.hl.readAt(["hl:BTC"])[0].view.warming, true, "history was thrown away: warms up again");
  assert.ok(logs.some((l) => /recovered/.test(l)));
  // garbage that is not the documented shape is a failure too, not a crash
  s.st.doc = { not: "an array" };
  s.advance(5_000); await s.hl.tick();
  assert.match(s.hl.status().lastError, /2-element array/);
});

test("the default fetch has a timeout and refuses an HTTP error (no network here: it must reject, not hang)", async () => {
  await assert.rejects(() => hlFetchDefault("http://127.0.0.1:9/info", "{}", 1_000));
});

test("service: a failing API does not break the crank; Hyperliquid markets go warming and the rest carries on", async () => {
  const r = rig();
  await r.warm(62);
  assert.equal((await view(r, "BTC")).reasons.includes("warming_up"), false);
  r.st.fail = true;
  const rep = await r.step();
  assert.equal(typeof rep.markets, "number");
  assert.ok((await view(r, "BTC")).reasons.includes("warming_up"));
  assert.equal((await view(r, "BTC")).tradable, false);
  const st = r.cache.hlStatus();
  assert.equal(st.enabled, true); assert.match(st.lastError, /ETIMEDOUT/);
  r.close();
});

// ---- units: exact USD PnL ------------------------------------------------------------------------------------------
test("units: the engine's PnL is a ratio, so a 10% price move is exactly 10% of the notional in USD", () => {
  const size = 5_000n * USDC;
  for (const [entry, mark] of [["100", "110"], ["65000", "71500"], ["0.0042", "0.00462"], ["3200.5", "2880.45"]]) {
    const e = decimalToQ64(entry), m = decimalToQ64(mark);
    const longPos = { ...E.emptyPosition("w", "hl:BTC", 0), sizeUsd: size, collateral: 1_000n * USDC, entryPriceQ64: e };
    const shortPos = { ...longPos, side: 1 };
    const gain = (size * (mark === "2880.45" ? -1n : 1n)) / 10n;
    assert.equal(E.pnl(longPos, m), gain, `${entry} -> ${mark} long`);
    assert.equal(E.pnl(shortPos, m), -gain, `${entry} -> ${mark} short`);
  }
});

test("units: a usd market's PnL through the service is exactly 10% of the size, with no SOL price anywhere", async () => {
  const r = rig();
  btc100(r.st);
  await r.warm();
  assert.equal((await view(r, "BTC")).tradable, true);
  assert.equal((await view(r, "BTC")).solUsd, null, "the vault has no SOL price and the market still trades");
  const res = await openReq(r, 0, 1100, 5000)();
  assert.equal(res.status, "filled");
  assert.equal(res.fillQ64, (100n * Q64).toString());
  assert.equal(res.quote, "usd"); assert.equal(res.fillSol, null); assert.equal(res.fillUsd, 100);
  price(r.st, "BTC", "110.0");
  await r.warm(63); // 300 s at 110: the TWAP is 110 too
  const pos = r.svc.summary("wallet-a").positions[0];
  assert.equal(pos.unrealizedPnl, "500.000000", "10% of $5,000, to the micro-dollar");
  assert.equal(pos.quote, "usd"); assert.equal(pos.hyperliquid, true);
  assert.equal(pos.entryUsd, 100); assert.equal(pos.markUsd, 110); assert.equal(pos.entrySol, null); assert.equal(pos.markSol, null);
  assert.equal(pos.markQ64, (110n * Q64).toString());
  const liq = Number(pos.liquidationUsd);
  assert.ok(liq > 70 && liq < 100, `a long's liquidation price is below the entry, in USD (${liq})`);
  assert.equal(pos.liquidationSol, null);
  r.close();
});

// ---- caps and leverage ---------------------------------------------------------------------------------------------
test("caps: per-side OI cap = HL open interest x markPx x 10 bps, times capScale and the devnet multiplier; no SOL price needed", async () => {
  const r = rig();
  await r.warm();
  const v = await view(r, "BTC");
  // 50,000 BTC x $65,000 = $3.25bn; 0.1% = $3.25m
  assert.equal(v.limits.oiCap, "3250000.000000");
  assert.equal(v.limits.sideCap, "6500000.000000", "the engine's 2x gross cap rule is unchanged");
  assert.equal(v.limits.accountCap, "650000.000000"); assert.equal(v.limits.skewCap, "812500.000000");
  const eth = await view(r, "ETH");
  assert.equal(eth.limits.oiCap, "2560400.000000", "800,000 ETH x $3,200.5 x 0.1%");
  const r2 = rig({ config: { capScale: 20, capMult: 2 }, env: { PAPER_HL_CAP_BPS_OF_OI: "5" } });
  await r2.warm();
  assert.equal((await view(r2, "BTC")).limits.oiCap, "65000000.000000", "$3.25bn x 5 bps = $1.625m, x 20 x 2");
  r.close(); r2.close();
});

test("caps: the engine enforces them (account cap, then side cap) and openRoom names the limit", async () => {
  const r = rig({ config: { startUsdc: 10_000_000n * USDC } }); // a rich account, so only the cap can refuse
  await r.warm();
  const w = "wallet-a";
  const room = (await r.svc.marketDetail("hl:BTC", w)).room.long;
  assert.deepEqual(room, { maxSizeUsd: "650000.000000", limit: "account" });
  const v = await view(r, "BTC");
  const base = { mint: "hl:BTC", side: 0, action: "open", referencePriceQ64: BigInt(v.fillQ64.openLong), slippageBps: 100 };
  await assert.rejects(() => r.svc.order(w, { ...base, collateral: U(200_000), sizeUsd: U(650_001) }), (e) => e.code === "account_cap");
  const ok = await r.svc.order(w, { ...base, collateral: U(200_000), sizeUsd: U(650_000) });
  assert.equal(ok.status, "filled");
  r.close();
});

test("leverage: min(the paper majors tier's 20x, Hyperliquid's maxLeverage)", async () => {
  const r = rig();
  await r.warm();
  assert.equal((await view(r, "BTC")).limits.maxLeverage, 20, "HL allows 40x but the majors tier allows 20x");
  assert.equal((await view(r, "DOGE")).limits.maxLeverage, 3, "HL allows 3x: lower than the tier");
  assert.equal((await view(r, "WIF")).limits.maxLeverage, 5, "HL allows 5x");
  assert.equal((await view(r, "BTC")).limits.maintenanceBps, 250);
  assert.equal((await view(r, "BTC")).tier, 3);
  assert.equal(E.effectiveMaxLeverage(3, { maxLeverage: 40n }), 20n); assert.equal(E.effectiveMaxLeverage(3, { maxLeverage: 3n }), 3n);
  assert.equal(E.effectiveMaxLeverage(1, { maxLeverage: 40n }), 5n); assert.equal(E.effectiveMaxLeverage(1, { maxLeverage: 3n }), 3n);
  assert.equal(E.effectiveMaxLeverage(1, { maxLeverage: 0n }), 5n); assert.equal(E.effectiveMaxLeverage(1, {}), 5n); assert.equal(E.effectiveMaxLeverage(2, undefined), 10n);
  // DOGE: 4x refused, 3x accepted
  await assert.rejects(openReq(r, 0, 1000, 4000, {}, "DOGE"), (e) => e.code === "leverage");
  assert.equal((await openReq(r, 0, 1000, 2900, {}, "DOGE")()).status, "filled");
  // BTC: 21x refused, 19x accepted
  await assert.rejects(openReq(r, 0, 1000, 21000)(), (e) => e.code === "leverage");
  assert.equal((await openReq(r, 0, 1000, 19000)()).status, "filled");
  // a resting limit order is checked the same way
  const lim = (size) => r.svc.order("wallet-b", { mint: "hl:DOGE", side: 0, action: "open", type: "limit", collateral: U(1000), sizeUsd: U(size), limitPriceQ64: decimalToQ64("0.1") });
  await assert.rejects(lim(4000), (e) => e.code === "leverage" && /3x/.test(e.message));
  assert.equal((await lim(2900)).status, "placed");
  r.close();
});

test("fees: no creator, so the creator share goes to the LP vault", async () => {
  const r = rig();
  await r.warm();
  await openReq(r, 0, 1000, 4000)();
  const m = r.svc.stats().markets.find((x) => x.mint === "hl:BTC");
  assert.equal(m.creatorFeesToLp, true); assert.equal(m.fees.creator, "0.000000"); assert.equal(m.hyperliquid, true);
  assert.equal(m.fees.lps, "1.400000", "70% of the 4000 x 5 bps = 2.00 fee (majors tier): the 60% LP share plus the creator's 10%");
  const d = await view(r, "BTC");
  assert.equal(d.creatorFeesToLp, true); assert.equal(d.creator, "");
  r.close();
});

// ---- delisting -----------------------------------------------------------------------------------------------------
test("a delisted market becomes reduce-only: no opens, closes still work", async () => {
  const r = rig();
  await r.warm();
  assert.equal((await openReq(r, 0, 1000, 2000, {}, "WIF")()).status, "filled");
  r.st.entries = r.st.entries.map((e) => (e.name === "WIF" ? { ...e, delisted: true } : e));
  await r.step();
  const v = await view(r, "WIF");
  assert.equal(v.reduceOnly, true); assert.equal(v.hl.delisted, true); assert.equal(v.tradable, false); assert.ok(v.reasons.includes("reduce_only"));
  await assert.rejects(openReq(r, 0, 100, 200, {}, "WIF")(), (e) => e.code === "reduce_only");
  const closed = await r.svc.order("wallet-a", { mint: "hl:WIF", side: 0, action: "close", referencePriceQ64: BigInt(v.fillQ64.closeLong), slippageBps: 100 });
  assert.equal(closed.status, "filled");
  // and it is never dropped from the list
  assert.ok(r.svc.markets({ q: "WIF" }).markets.some((m) => m.mint === "hl:WIF"));
  r.close();
});

// ---- the full round trip: open, stop-loss triggers, closed ----------------------------------------------------------
test("round trip: open with a USD stop-loss, the crank triggers it, the position closes at the USD price", async () => {
  const r = rig();
  btc100(r.st);
  await r.warm();
  const sl = parsePriceInput("97", "usd");
  assert.equal(sl, 97n * Q64, "a USD stop-loss is a USD Q64 level");
  const res = await openReq(r, 0, 1000, 2000, { stopLossQ64: sl })();
  assert.equal(res.status, "filled");
  const cash0 = r.svc.summary("wallet-a").cash;
  assert.equal(r.svc.summary("wallet-a").positions[0].stopLossUsd, 97);
  assert.equal(r.svc.summary("wallet-a").positions[0].stopLossSol, null);
  price(r.st, "BTC", "95.0");
  let fired = 0;
  for (let i = 0; i < 70 && !fired; i++) fired = (await r.step()).triggers;
  assert.equal(fired, 1, "the stop-loss fired once the TWAP mark fell through it");
  assert.equal(r.svc.summary("wallet-a").positions.length, 0);
  const t = r.svc.trades("wallet-a", 10, null).trades[0];
  assert.equal(t.kind, "close"); assert.equal(t.trigger, "sl"); assert.equal(t.quote, "usd");
  assert.equal(t.fillQ64, decimalToQ64("95.0").toString(), "closed at the spot, in USD");
  assert.ok(Number(t.pnl) < 0);
  assert.notEqual(r.svc.summary("wallet-a").cash, cash0);
  // the closed trade shows up on the leaderboard (USDC only, whatever the market's quote)
  const lb = r.svc.leaderboard("pnl", "all", 10, "wallet-a");
  assert.equal(lb.leaders.length, 1); assert.equal(lb.leaders[0].mine, true); assert.equal(lb.me.wallet, "wallet-a"); assert.equal(lb.leaders[0].wallet, undefined, "a private wallet is not on the public row"); assert.equal(lb.leaders[0].trades, 1); assert.ok(Number(lb.leaders[0].pnl) < 0);
  r.close();
});

test("an SL / TP on the wrong side of a USD mark is refused with the engine's wording", async () => {
  const r = rig();
  btc100(r.st);
  await r.warm();
  await assert.rejects(openReq(r, 0, 1000, 2000, { stopLossQ64: 105n * Q64 })(), (e) => e.code === "invalid_trigger");
  await assert.rejects(openReq(r, 0, 1000, 2000, { takeProfitQ64: 90n * Q64 })(), (e) => e.code === "invalid_trigger");
  r.close();
});

// ---- view helpers and the PnL card ---------------------------------------------------------------------------------
test("view: USD prices convert both ways, with no SOL scale", () => {
  assert.equal(q64ToSolPerToken(65000n * Q64, "usd"), 65000);
  assert.equal(q64ToSolPerToken((65000n * Q64).toString(), "usd"), 65000);
  assert.equal(solPerTokenToQ64(95, "usd"), 95n * Q64);
  assert.equal(parsePriceInput("0.0042", "usd") > 0n, true);
  assert.equal(parsePriceInput("65000.5", "usd"), (130001n * Q64) / 2n);
  assert.equal(parsePriceInput("abc", "usd"), null); assert.equal(parsePriceInput("0", "usd"), null);
  assert.ok(Number.isNaN(q64ToSolPerToken(1n, "eur")));
  assert.equal(q64ToSolPerToken(Q64, 6), 1e-3, "SOL-quoted markets are unchanged");
  assert.equal(fmtPrice(65000.5, "usd"), "65,000.50"); assert.equal(fmtPrice(3.14159, "usd"), "3.1416"); assert.equal(fmtPrice(0.0042, "usd"), "0.004200");
  assert.equal(unitLabel("usd"), "USD per coin"); assert.equal(unitLabel(6), "SOL per token");
  // the preview honours Hyperliquid's own limit
  const p = (maxLeverage) => previewOpen({ side: "long", tier: 1, collateral: 1_000n * USDC, leverageX100: 500, fillQ64: 100n * Q64, maxLeverage });
  assert.equal(p(undefined).leverage > 4.9, true);
  assert.equal(p(3).sizeUsd < 3_000n * USDC && p(3).sizeUsd > 2_980n * USDC, true, "clamped to 3x");
  assert.equal(p(40).maxSizeUsd, p(undefined).maxSizeUsd, "a higher HL limit never raises the tier's");
});

test("PnL card: a usd market shows USD prices and says so; a SOL market is unchanged", async () => {
  const r = rig();
  btc100(r.st);
  await r.warm();
  await openReq(r, 0, 1100, 5000)();
  price(r.st, "BTC", "110.0");
  await r.warm(63);
  const pos = r.svc.summary("wallet-a").positions[0];
  // what ui.ts's positionCard builds for this position
  const input = { symbol: pos.symbol, side: pos.side, leverage: pos.leverage, roiPct: (Number(pos.unrealizedPnl) / Number(pos.basis)) * 100, pnlUsd: Number(pos.unrealizedPnl),
    entry: q64ToSolPerToken(pos.entryQ64, pos.quote === "usd" ? "usd" : 6), exit: q64ToSolPerToken(pos.markQ64, pos.quote === "usd" ? "usd" : 6), quote: pos.quote, status: "open", wallet: "wallet-a", ts: 1_700_000_000 };
  const t = cardText(input);
  assert.equal(t.entry, "$100.0000"); assert.equal(t.exit, "$110.0000"); assert.equal(t.unit, "USD per coin"); assert.equal(t.pnl, "+500.00 paper USDC"); assert.equal(t.symbol, "BTC");
  const calls = [];
  const ctx = { fillStyle: "", font: "", textAlign: "", textBaseline: "", fillRect() {}, fillText: (s) => calls.push(s), measureText: (s) => ({ width: s.length * 12 }) };
  assert.equal(drawPnlCard({ width: 0, height: 0, getContext: () => ctx }, input), true);
  assert.ok(calls.includes("USD per coin") && !calls.includes("SOL per token"));
  assert.ok(calls.some((c) => /^Entry\s+\$100\.0000$/.test(c)) && calls.some((c) => /^Mark\s+\$110\.0000$/.test(c)));
  assert.equal(cardText({ symbol: "PEPE", side: "long", leverage: 2, roiPct: 1, pnlUsd: 1, entry: 0.00037, exit: 0.0004, status: "closed" }).unit, "SOL per token");
  assert.equal(cardText({ symbol: "PEPE", side: "long", leverage: 2, roiPct: 1, pnlUsd: 1, entry: 0.00037, exit: 0.0004, status: "closed" }).entry, "0.0003700");
  assert.equal(cardText({ symbol: "BTC", side: "long", leverage: 2, roiPct: 1, pnlUsd: 1, entry: 65000.5, exit: 1, status: "closed", quote: "usd" }).entry, "$65,000.50");
  r.close();
});

// ---- the off switch ------------------------------------------------------------------------------------------------
test("PAPER_HYPERLIQUID=0: no source is built, nothing is fetched, no hl market exists", async () => {
  const logs = [];
  const off = withHyperliquid(primary, { PAPER_HYPERLIQUID: "0" }, (m) => logs.push(m), { fetchJson: async () => { throw new Error("must not be called"); } });
  assert.equal(off, primary, "the very same source comes back");
  assert.equal(off.hlStatus, undefined); assert.deepEqual(logs, []);
  const cache = new PriceCache(off, { fullRefreshMs: 1 });
  await cache.refresh([]);
  assert.equal(cache.hlStatus(), null); assert.equal(cache.list().length, 0);
  let n = 0;
  const on = withHyperliquid(primary, {}, (m) => logs.push(m), { fetchJson: async () => { n++; return fixture(BASE()); } });
  assert.ok(on instanceof WithHyperliquid);
  const cache2 = new PriceCache(on, { fullRefreshMs: 1 });
  await cache2.refresh([]);
  assert.equal(n, 1); assert.ok(cache2.list().some((c) => c.quote.mint === "hl:BTC")); assert.ok(logs.some((l) => /HYPERLIQUID markets on/.test(l) && /trusted for paper only/.test(l)));
  assert.equal(cache2.hlStatus().enabled, true);
  // a market asked for under a disabled source is simply unknown
  const svcOff = new PaperService({ store: new PaperStore(new SocialStore(":memory:")), cache, config: LEGACY });
  await assert.rejects(() => svcOff.marketDetail("hl:BTC"), (e) => e.code === "unknown_market");
});

test("Hyperliquid works with no Solana side at all, and a failing Solana read does not take it down", async () => {
  const s = makeSource();
  const bad = { async discover() { throw new Error("rpc down"); }, async read() { throw new Error("rpc down"); }, async solUsd() { throw new Error("rpc down"); } };
  const logs = [];
  const src = new WithHyperliquid(bad, s.hl, (m) => logs.push(m));
  const cache = new PriceCache(src, { nowMs: s.now, fullRefreshMs: 1 });
  await cache.refresh(["hl:BTC"]); // does not throw
  assert.ok(cache.get("hl:BTC") && cache.get("hl:BTC").fetchedMs > -Infinity);
  assert.equal(cache.get("hl:BTC").slot, BigInt(Math.floor(s.now() / 400)), "its own slot clock, not the chain's");
  assert.ok(logs.some((l) => /hyperliquid markets carry on/.test(l)));
  // but with only Solana mints asked for, the primary's failure still surfaces as before
  await assert.rejects(() => src.read(["So11111111111111111111111111111111111111112"]), /rpc down/);
});

// ---- HTTP ----------------------------------------------------------------------------------------------------------
test("API: hl:BTC through the routes (percent-encoded in a path), search by 'hyperliquid', status, and a hostile id is a 400", async () => {
  const s = makeSource();
  const w = await setup({ wrapSource: (p, now) => new WithHyperliquid(p, new HyperliquidPriceSource({ cfg: s.cfg, nowMs: now, fetchJson: async () => fixture(BASE()) })) });
  try {
    const u = await w.login(newUser());
    for (let i = 0; i < 63; i++) { w.advance(5_000); await w.svc.crank(); }
    const list = await w.call("GET", "/paper/markets?q=hyperliquid", { token: u.token });
    assert.equal(list.status, 200);
    assert.ok(list.json.markets.length >= 6 && list.json.markets.every((m) => m.hyperliquid === true && m.quote === "usd"));
    const one = await w.call("GET", "/paper/markets/hl%3ABTC", { token: u.token });
    assert.equal(one.status, 200, JSON.stringify(one.json));
    assert.equal(one.json.mint, "hl:BTC"); assert.equal(one.json.priceUsd, 65000); assert.equal(one.json.priceSol, null); assert.equal(one.json.hl.name, "BTC");
    assert.equal(one.json.tradable, true);
    for (const bad of ["hl%3AB%20C", "hl%3A%27%3B%20DROP", "hl%3A", "hl%3A%3Cb%3E", "hl%3A" + "A".repeat(21), "hl%ZZ"]) {
      const r = await w.call("GET", `/paper/markets/${bad}`, { token: u.token });
      assert.equal(r.status, 400, bad); assert.equal(code(r), "invalid_mint");
    }
    const v = one.json.fillQ64;
    const o = await w.call("POST", "/paper/orders", { token: u.token, body: { mint: "hl:BTC", side: "long", action: "open", collateral: "1000", size: "4000", referencePriceQ64: v.openLong, slippageBps: 100 } });
    assert.equal(o.status, 200, JSON.stringify(o.json));
    assert.equal(o.json.status, "filled"); assert.equal(o.json.quote, "usd");
    const o2 = await w.call("POST", "/paper/orders", { token: u.token, body: { mint: "hl:B'TC", side: "long", action: "open", collateral: "1", size: "2", referencePriceQ64: v.openLong } });
    assert.equal(o2.status, 400); assert.equal(code(o2), "invalid_mint");
    const pos = await w.call("PATCH", "/paper/positions/hl%3ABTC/long", { token: u.token, body: { stopLossQ64: (60000n * Q64).toString() } });
    assert.equal(pos.status, 200, JSON.stringify(pos.json));
    assert.equal(pos.json.position.stopLossUsd, 60000);
    const st = await w.call("GET", "/paper/status", { token: u.token });
    assert.equal(st.json.hyperliquid.enabled, true); assert.ok(st.json.hyperliquid.markets.some((m) => m.name === "BTC" && m.state === "ok"));
  } finally { w.close(); }
});
