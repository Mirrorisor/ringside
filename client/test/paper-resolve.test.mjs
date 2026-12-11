// "Search any coin": the pasted-address / URL parser, and POST /paper/markets/resolve end to end (validation, best-pool choice by on-chain SOL, unsupported
// venue, liquidity floor, caps, eviction, exposure pinning, anonymous preview) over a fake GeckoTerminal and a fake RPC. No network.
// Run: npx tsc --outDir dist && node --test test/paper-resolve.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseMintInput, isSolanaAddress } from "../dist/paper/mintparse.js";
import { parseTokenPools, tokenOfPoolDoc } from "../dist/paper/resolve.js";
import { parseOnDemandRecords } from "../dist/paper/setup.js";
import { WSOL } from "../dist/paper/external.js";
import { key, raw, SOL, gecko, paperWorld, ringsideToken } from "./external-harness.mjs";

const HOUR = 3_600_000;
// ---- parser ----
test("parseMintInput: a bare address, and links from pump.fun, DexScreener, GMGN, Birdeye, Solscan, GeckoTerminal", () => {
  const m = key();
  assert.equal(parseMintInput(m), m); assert.equal(parseMintInput(`  ${m}\n`), m);
  assert.equal(parseMintInput(`https://pump.fun/coin/${m}`), m); assert.equal(parseMintInput(`pump.fun/${m}`), m);
  assert.equal(parseMintInput(`https://www.pump.fun/coin/${m}?utm_source=x`), m);
  assert.equal(parseMintInput(`https://dexscreener.com/solana/${m}`), m);
  assert.equal(parseMintInput(`https://gmgn.ai/sol/token/${m}`), m); assert.equal(parseMintInput(`https://gmgn.ai/sol/token/AbCd_${m}`), m); // referral prefix
  assert.equal(parseMintInput(`https://birdeye.so/token/${m}?chain=solana`), m); assert.equal(parseMintInput(`https://solscan.io/token/${m}#holders`), m);
  assert.equal(parseMintInput(`https://www.geckoterminal.com/solana/pools/${m}`), m);
  assert.equal(parseMintInput(`https://birdeye.so/token/${m}?address=${m}`), m); // the same address twice is one
});
test("parseMintInput: only whole base58 segments of 32 to 44 characters that decode to 32 bytes; other hosts and junk are refused; nothing is fetched", () => {
  const m = key();
  for (const bad of ["", " ", "hello", "BONK", m.slice(0, 31), `${m}l`, `${m}0`, "1".repeat(32), "1".repeat(44), "So11111111111111111111111111111111111111112", "11111111111111111111111111111111", "x".repeat(700),
    `https://evil.example/coin/${m}`, `https://pump.fun.evil.example/coin/${m}`, `ftp://pump.fun/${m}`, `javascript:alert(1)//pump.fun/${m}`, `https://pump.fun/coin/${m}${m}`, `https://pump.fun/coin/${m.slice(0, 20)}`,
    `see ${m} please`]) assert.equal(parseMintInput(bad), null, bad.slice(0, 60));
  assert.equal(parseMintInput(/** @type {any} */ (42)), null);
  assert.equal(isSolanaAddress(m), true); assert.equal(isSolanaAddress(m + "11"), false);
  // two different addresses: the one after a lead word (solana, token, coin ...) wins; with no lead word it is ambiguous and refused
  assert.equal(parseMintInput(`https://dexscreener.com/solana/${m}?maker=${key()}`), m);
  assert.equal(parseMintInput(`https://birdeye.so/x/${m}/${key()}`), null);
});

// ---- GeckoTerminal parsers ----
test("parseTokenPools keeps pools paired with wrapped SOL (either side), reads the dex, sanitises; tokenOfPoolDoc names the non-SOL token of a pool", () => {
  const [mint, p1, p2, p3] = [key(), key(), key(), key()];
  const doc = { data: [
    { attributes: { address: p1, name: "<b>AAA</b> / SOL", reserve_in_usd: "123.5", volume_usd: { h24: "77" }, pool_created_at: "2026-01-01T00:00:00Z" }, relationships: { base_token: { data: { id: `solana_${mint}` } }, quote_token: { data: { id: `solana_${WSOL}` } }, dex: { data: { id: "pumpswap" } } } },
    { attributes: { address: p2, name: "SOL / AAA" }, relationships: { base_token: { data: { id: `solana_${WSOL}` } }, quote_token: { data: { id: `solana_${mint}` } }, dex: { data: { id: "orca" } } } },
    { attributes: { address: p3, name: "AAA / USDC" }, relationships: { base_token: { data: { id: `solana_${mint}` } }, quote_token: { data: { id: `solana_${key()}` } }, dex: { data: { id: "raydium" } } } },
    { attributes: { address: "bad" }, relationships: {} },
  ] };
  const r = parseTokenPools(doc, mint);
  assert.deepEqual(r.sol.map((c) => [c.pool, c.dex, c.venue, c.liq]), [[p1, "pumpswap", "pumpswap", 123.5], [p2, "orca", null, 0]]); assert.equal(r.other, 2);
  assert.ok(!/[<>]/.test(r.sol[0].symbol)); assert.equal(r.sol[1].symbol, "AAA");
  assert.equal(tokenOfPoolDoc({ data: doc.data[0] }), mint); assert.equal(tokenOfPoolDoc({ data: doc.data[1] }), mint); assert.equal(tokenOfPoolDoc({ data: doc.data[2] }), null); assert.equal(tokenOfPoolDoc(null), null);
});
test("parseOnDemandRecords: saved on-demand pools, anything malformed ignored", () => {
  const p = key();
  assert.deepEqual(parseOnDemandRecords(JSON.stringify([{ pool: p, usedMs: 5, symbol: "AB" }, { pool: "x", usedMs: 1 }, { pool: key(), usedMs: "no" }, null])), [{ pool: p, usedMs: 5, symbol: "AB" }]);
  assert.deepEqual(parseOnDemandRecords("{not json"), []); assert.deepEqual(parseOnDemandRecords(null), []); assert.deepEqual(parseOnDemandRecords('{"a":1}'), []);
});

// ---- the endpoint ----
const GT = "https://api.geckoterminal.com/api/v2/networks/solana/";
function fakeGt() {
  const g = { calls: [], routes: new Map() };
  g.fetchJson = async (u) => { g.calls.push(u); const r = g.routes.get(u.slice(GT.length)); if (r instanceof Error) throw r; if (r === undefined) throw new Error("GeckoTerminal answered 404"); return r; };
  g.pools = (mint, rows) => g.routes.set(`tokens/${mint}/pools?page=1`, gecko("x", rows));
  return g;
}
const row = (p, mint, dex, liq = "9000000", extra = {}) => ({ pool: p.pool ?? p, mint, name: "MEME / SOL", liq, dex, ...extra });
const resolve = (T, mint, token = T.token) => T.call("POST", "/paper/markets/resolve", { token, body: { mint } });

test("resolve: validation, unknown fields, method", async () => {
  const g = fakeGt(), T = await paperWorld({ resolve: { fetchJson: g.fetchJson } });
  try {
    for (const bad of [undefined, "", "nope", 42, WSOL, `${key()}xx`]) { const r = await resolve(T, bad); assert.equal(r.status, 400, String(bad)); assert.equal(r.json.error.code, "invalid_mint"); }
    assert.equal((await T.call("POST", "/paper/markets/resolve", { token: T.token, body: { mint: key(), extra: 1 } })).json.error.code, "unknown_field");
    assert.equal((await T.call("GET", "/paper/markets/resolve", { token: T.token })).status, 405);
    assert.equal(g.calls.length, 0); // nothing was looked up
  } finally { T.close(); }
});
test("resolve: the deepest pool by REAL SOL on chain wins over GeckoTerminal's figures; the market is added, warming with an ETA, then ready", async () => {
  const g = fakeGt(), T = await paperWorld({ resolve: { fetchJson: g.fetchJson } });
  try {
    const mint = key(), w = T.w;
    // GeckoTerminal claims the PumpSwap pool is the deepest ($9M); on chain it holds 400 SOL, the CP-Swap pool 900 SOL and the DLMM pair 600 SOL.
    // These pools are about different tokens, so only the CP-Swap one is this mint's pool: the others are read, found not to be about it, and skipped.
    const pump = w.pump(400n * SOL, 10n ** 12n), cp = w.cp(900n * SOL, 10n ** 12n), dl = w.dlmm(600n * SOL, 10n ** 12n);
    g.pools(cp.mint, [row(pump, cp.mint, "pumpswap", "9000000"), row(cp, cp.mint, "raydium", "100"), row(dl, cp.mint, "meteora", "50")]);
    const r = await resolve(T, cp.mint);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.pool, cp.pool); assert.equal(r.json.venue, "raydium-cpswap"); assert.equal(r.json.state, "warming"); assert.equal(r.json.added, true);
    assert.equal(r.json.market, cp.mint); assert.equal(r.json.solLiquidity, "900"); assert.ok(r.json.etaSec > 0 && r.json.etaSec <= 300);
    assert.equal(g.calls.length, 1); assert.equal(g.calls[0], `${GT}tokens/${cp.mint}/pools?page=1`);
    // the market exists now: listed, warming, with its countdown
    const m = (await T.call("GET", `/paper/markets/${cp.mint}`, { token: T.token })).json;
    assert.equal(m.external, true); assert.equal(m.onDemand, true); assert.equal(m.tradable, false); assert.ok(m.reasons.includes("warming_up")); assert.ok(m.warmEtaSec > 0);
    // asking again is free: no lookup, same market
    const again = await resolve(T, cp.mint); assert.equal(again.json.added, false); assert.equal(again.json.state, "warming"); assert.equal(g.calls.length, 1);
    await T.crank(62);
    const ready = await resolve(T, cp.mint); assert.equal(ready.json.state, "ready"); assert.equal(ready.json.etaSec, 0);
    assert.equal((await T.call("GET", `/paper/markets/${cp.mint}`, { token: T.token })).json.tradable, true);
  } finally { T.close(); }
});
test("resolve: picks the best of several pools of ONE token (PumpSwap, Raydium AMM v4 and DAMM v2 for the same mint)", async () => {
  const g = fakeGt(), T = await paperWorld({ resolve: { fetchJson: g.fetchJson } });
  try {
    const w = T.w;
    const a = w.amm(350n * SOL, 10n ** 12n), mint = a.mint; // 350 SOL on AMM v4
    // a second and third pool for the SAME mint: copy the vault layout with fresh vaults
    const { ammPool, dammPool, tokenAcct } = await import("./external-harness.mjs");
    const mk = (owner, build) => { const vt = key(), vs = key(), pool = key(); w.set(vt, tokenAcct(mint, 10n ** 12n)); w.set(vs, tokenAcct(WSOL, 0n)); return { pool, vt, vs, owner, build }; };
    const damm = mk("cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG"); w.set(damm.vs, tokenAcct(WSOL, 700n * SOL));
    w.set(damm.pool, dammPool({ aMint: mint, bMint: WSOL, aVault: damm.vt, bVault: damm.vs, sqrt: 1n << 64n }), damm.owner);
    g.pools(mint, [row(a, mint, "raydium", "5"), row(damm.pool, mint, "meteora-damm-v2", "5"), row(key(), mint, "orca", "99999999")]);
    const r = await resolve(T, mint);
    assert.equal(r.status, 200, JSON.stringify(r.json)); assert.equal(r.json.venue, "meteora-damm2"); assert.equal(r.json.pool, damm.pool); assert.equal(r.json.solLiquidity, "700");
  } finally { T.close(); }
});
test("resolve: refusals — unsupported venue, no SOL pool, thin pool (300 SOL floor), unreadable pool; refusals are remembered for a while", async () => {
  const g = fakeGt(), T = await paperWorld({ resolve: { fetchJson: g.fetchJson } });
  try {
    const w = T.w;
    // unsupported: only Orca and Raydium CLMM pools
    const m1 = key(); g.pools(m1, [row(key(), m1, "orca"), row(key(), m1, "raydium-clmm")]);
    let r = await resolve(T, m1); assert.equal(r.status, 422); assert.equal(r.json.error.code, "unsupported_venue"); assert.match(r.json.error.message, /Unsupported venue: orca, raydium-clmm/);
    // a "raydium" pool that is not an AMM v4 / CP-Swap account (owned by another program)
    const alien = w.cp(900n * SOL, 10n ** 12n); w.accounts.get(alien.pool).owner = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
    g.pools(alien.mint, [row(alien, alien.mint, "raydium")]);
    r = await resolve(T, alien.mint); assert.equal(r.json.error.code, "unsupported_venue"); assert.match(r.json.error.message, /raydium/);
    // no SOL pool: only a USDC pair; and a token GeckoTerminal does not know at all (404, and not a pool either)
    const m2 = key(); g.routes.set(`tokens/${m2}/pools?page=1`, gecko("x", [{ pool: key(), mint: m2, name: "X / USDC", liq: "1", dex: "raydium", quote: key() }]));
    r = await resolve(T, m2); assert.equal(r.json.error.code, "no_sol_pool"); assert.match(r.json.error.message, /No SOL-quoted pool/);
    const m3 = key(); r = await resolve(T, m3); assert.equal(r.status, 422); assert.equal(r.json.error.code, "no_sol_pool");
    // liquidity floor: 120 SOL is under 300
    const thin = w.pump(120n * SOL, 10n ** 12n); g.pools(thin.mint, [row(thin, thin.mint, "pumpswap", "1000000")]);
    r = await resolve(T, thin.mint); assert.equal(r.status, 422); assert.equal(r.json.error.code, "low_liquidity"); assert.match(r.json.error.message, /No SOL pool with at least 300 SOL/); assert.match(r.json.error.message, /120 SOL/);
    const calls = g.calls.length; r = await resolve(T, thin.mint); assert.equal(r.json.error.code, "low_liquidity"); assert.equal(g.calls.length, calls); // remembered: no new lookup
    // a pool with swaps disabled
    const off = w.amm(900n * SOL, 10n ** 12n, 6, { status: 2 }); g.pools(off.mint, [row(off, off.mint, "raydium")]);
    r = await resolve(T, off.mint); assert.equal(r.json.error.code, "pool_unusable"); assert.match(r.json.error.message, /swap disabled/);
    // nothing was added by any of this
    assert.equal(T.ext.onDemandCount(), 0);
    assert.equal(T.cache.list().length, 0);
  } finally { T.close(); }
});
test("resolve: a pool address (a DexScreener link) is mapped to its token", async () => {
  const g = fakeGt(), T = await paperWorld({ resolve: { fetchJson: g.fetchJson } });
  try {
    const p = T.w.cp(900n * SOL, 10n ** 12n);
    g.routes.set(`pools/${p.pool}`, { data: { id: `solana_${p.pool}`, attributes: { address: p.pool, name: "M / SOL" }, relationships: { base_token: { data: { id: `solana_${p.mint}` } }, quote_token: { data: { id: `solana_${WSOL}` } }, dex: { data: { id: "raydium" } } } } });
    g.pools(p.mint, [row(p, p.mint, "raydium")]);
    const r = await resolve(T, p.pool);
    assert.equal(r.status, 200, JSON.stringify(r.json)); assert.equal(r.json.market, p.mint); assert.equal(r.json.added, true);
    assert.deepEqual(g.calls.map((u) => u.slice(GT.length)), [`tokens/${p.pool}/pools?page=1`, `pools/${p.pool}`, `tokens/${p.mint}/pools?page=1`]);
  } finally { T.close(); }
});
test("resolve: an already listed market (Ringside launch, or a tracked pool) answers at once with no lookup", async () => {
  const g = fakeGt(), rs = key();
  const T = await paperWorld({ resolve: { fetchJson: g.fetchJson }, ringsideTokens: [ringsideToken(rs)], pools: [(w) => ({ ...w.pump(1000n * SOL, 10n ** 12n), symbol: "WIF" })] });
  try {
    await T.crank(2);
    const a = await resolve(T, rs); assert.equal(a.status, 200); assert.equal(a.json.venue, "ringside"); assert.equal(a.json.state, "ready"); assert.equal(a.json.added, false);
    const b = await resolve(T, T.made[0].mint); assert.equal(b.json.venue, "pumpswap"); assert.equal(b.json.state, "warming"); assert.ok(b.json.etaSec > 0); assert.equal(b.json.added, false);
    assert.equal(g.calls.length, 0);
  } finally { T.close(); }
});
test("resolve caps: PAPER_EXTERNAL_ONDEMAND_MAX in total, N per wallet per hour (adding only; known coins are free), lookups per wallet", async () => {
  const g = fakeGt(), T = await paperWorld({ extOpts: { onDemandMax: 3 }, resolve: { fetchJson: g.fetchJson, maxPerWalletPerHour: 2, lookupsPerWalletPerHour: 6 } });
  try {
    const mk = () => { const p = T.w.cp(900n * SOL, 10n ** 12n); g.pools(p.mint, [row(p, p.mint, "raydium")]); return p; };
    const [a, b, c, d] = [mk(), mk(), mk(), mk()];
    assert.equal((await resolve(T, a.mint)).json.added, true); assert.equal((await resolve(T, b.mint)).json.added, true);
    let r = await resolve(T, c.mint); assert.equal(r.status, 429); assert.equal(r.json.error.code, "add_limit"); assert.match(r.json.error.message, /2 new coins per hour/);
    assert.equal((await resolve(T, a.mint)).json.added, false); // a known coin costs no add
    // a second wallet fills the list (3 in total), then the total cap answers
    const U = await paperWorldUser(T);
    assert.equal((await resolve(T, c.mint, U)).json.added, true);
    r = await resolve(T, d.mint, U); assert.equal(r.status, 503); assert.equal(r.json.error.code, "on_demand_full");
    // an hour later the first wallet may add again (but the total cap still holds)
    T.w.now += HOUR + 1000; r = await resolve(T, d.mint); assert.equal(r.json.error.code, "on_demand_full");
    assert.equal(T.ext.onDemandCount(), 3);
  } finally { T.close(); }
});
async function paperWorldUser(T) {
  const { newUser } = await import("./external-harness.mjs"); const { b58 } = await import("../dist/paper/prices.js");
  const u = newUser(), n = (await T.call("POST", "/auth/nonce", { body: { wallet: u.wallet } })).json;
  return (await T.call("POST", "/auth/verify", { body: { wallet: u.wallet, message: n.message, signature: b58(u.signMsg(n.message)) } })).json.token;
}
test("anonymous resolve is a read-only PREVIEW under a stricter limit: nothing is added and signing in is needed to add", async () => {
  const g = fakeGt(), T = await paperWorld({ resolve: { fetchJson: g.fetchJson, anonPerMin: 2 } });
  try {
    const mk = () => { const p = T.w.cp(900n * SOL, 10n ** 12n); g.pools(p.mint, [row(p, p.mint, "raydium")]); return p; };
    const [a, b, c] = [mk(), mk(), mk()];
    let r = await resolve(T, a.mint, null);
    assert.equal(r.status, 200, JSON.stringify(r.json)); assert.equal(r.json.state, "preview"); assert.equal(r.json.added, false); assert.equal(r.json.pool, a.pool); assert.equal(r.json.solLiquidity, "900");
    assert.equal(T.ext.onDemandCount(), 0); assert.equal(T.svc.hasMarket(a.mint), false);
    assert.equal((await T.call("GET", `/paper/markets/${a.mint}`)).status, 404); // still unknown to the public API
    const n = g.calls.length; assert.equal((await resolve(T, a.mint, null)).json.state, "preview"); assert.equal(g.calls.length, n); // a repeat is served from the preview cache and not counted
    assert.equal((await resolve(T, b.mint, null)).status, 200);
    r = await resolve(T, c.mint, null); assert.equal(r.status, 429); assert.equal(r.json.error.code, "rate_limited"); // 2 lookups a minute per address
    assert.equal((await resolve(T, c.mint)).json.added, true); // signed in: adds it
    assert.equal((await resolve(T, c.mint, null)).json.state, "warming"); // now it is listed: anyone gets its state (no lookup)
  } finally { T.close(); }
});
test("on-demand markets: evicted after 24 h without trades, pinned while anyone has exposure, a trade resets the clock, and they survive a restart", async () => {
  const g = fakeGt(); const saved = [];
  const T = await paperWorld({ extOpts: { onDemandChange: (l) => saved.push(l), delist: { inactiveMs: 1e12 } }, resolve: { fetchJson: g.fetchJson } }); // (the fake pools never swap: switch the 12 h no-swap delisting off)
  try {
    const mk = () => { const p = T.w.cp(900n * SOL, 10n ** 12n); g.pools(p.mint, [row(p, p.mint, "raydium")]); return p; };
    const [idle, held, traded] = [mk(), mk(), mk()];
    for (const p of [idle, held, traded]) assert.equal((await resolve(T, p.mint)).json.added, true);
    await T.crank(62);
    const open = (mint, body = {}) => T.call("POST", "/paper/orders", { token: T.token, body: { mint, side: "long", action: "open", collateral: "20", size: "60", acceptablePriceQ64: "999999999999999999999999", ...body } });
    assert.equal((await open(held.mint)).json.status, "filled");
    // 12 h later: a trade on `traded` (opened and closed) restarts its clock
    T.w.now += 12 * HOUR; await T.crank(1, 1000);
    assert.equal(T.ext.onDemandCount(), 3);
    const tr = await T.call("POST", "/paper/orders", { token: T.token, body: { mint: traded.mint, side: "long", action: "open", collateral: "10", size: "30", acceptablePriceQ64: "999999999999999999999999" } });
    assert.ok(tr.json.status === "filled" || tr.json.status === "rejected"); // warm again or not: the attempt is what counts as use
    // 13 h more (25 h since the add): `idle` goes, `held` (open position) and `traded` (used 13 h ago) stay
    T.w.now += 13 * HOUR; await T.crank(2, 1000);
    assert.equal(T.svc.hasMarket(idle.mint), false); assert.equal(T.ext.stateOf(idle.mint), null);
    assert.equal(T.ext.stateOf(held.mint) !== null, true); assert.equal(T.ext.stateOf(traded.mint) !== null, true); assert.equal(T.ext.onDemandCount(), 2);
    // the position keeps `held` for as long as it is open, however long ago it was traded
    T.w.now += 48 * HOUR; await T.crank(2, 1000);
    assert.notEqual(T.ext.stateOf(held.mint), null); assert.equal(T.ext.stateOf(traded.mint), null);
    // an evicted coin can be added again
    assert.equal((await resolve(T, idle.mint)).json.added, true);
    // what changed was handed to onDemandChange (saved by the host), and restoring it brings the pools back after a restart
    assert.ok(saved.length >= 1); const last = saved[saved.length - 1];
    assert.ok(last.every((r) => typeof r.pool === "string" && typeof r.usedMs === "number"));
    const { ExternalPriceSource } = await import("../dist/paper/external.js");
    const fresh = new ExternalPriceSource({ rpc: T.w.rpc, limiter: T.w.limiter, nowMs: () => T.w.now });
    assert.equal(fresh.restoreOnDemand(last), last.length); assert.equal(fresh.onDemandCount(), last.length); assert.equal(fresh.poolCount(), last.length);
  } finally { T.close(); }
});

// ---- setup wiring ----
test("setup: externalSource hands back the resolver, restores saved on-demand pools, saves changes, and PAPER_EXTERNAL_ONDEMAND_MAX=0 turns search off", async () => {
  const { externalSource, ONDEMAND_META_KEY } = await import("../dist/paper/setup.js");
  const { world } = await import("./external-harness.mjs");
  const w = world(), meta = new Map(), pool = key();
  const store = { exposedMints: () => [], openOrderMints: () => [], triggerMints: () => [], getMeta: (k) => meta.get(k) ?? null, setMeta: (k, v) => meta.set(k, v) };
  meta.set(ONDEMAND_META_KEY, JSON.stringify([{ pool, usedMs: Date.now(), symbol: "SAVED" }]));
  const ringside = { async discover() { return []; }, async read() { return { slot: 1n, quotes: [] }; }, async solUsd() { return null; } };
  const logs = [], hooks = { store };
  const src = externalSource(ringside, w.rpc, w.limiter, { PAPER_EXTERNAL_DISCOVERY: "1" }, "mainnet", 5000, (m) => logs.push(m), [], hooks);
  assert.ok(hooks.resolver && hooks.ext); assert.equal(hooks.ext.onDemandCount(), 1); assert.equal(src.status().pools[0].onDemand, true); assert.ok(logs.some((m) => /1 on-demand pool\(s\) restored/.test(m)));
  const off = { store }; externalSource(ringside, w.rpc, w.limiter, { PAPER_EXTERNAL_DISCOVERY: "1", PAPER_EXTERNAL_ONDEMAND_MAX: "0" }, "mainnet", 5000, () => {}, [], off);
  assert.equal(off.resolver, undefined);
  assert.throws(() => externalSource(ringside, w.rpc, w.limiter, { PAPER_EXTERNAL_DISCOVERY: "1", PAPER_EXTERNAL_ONDEMAND_MAX: "999" }, "mainnet", 5000, () => {}, [], {}), /PAPER_EXTERNAL_ONDEMAND_MAX/);
});

// ---- listing filters: dead coins are not added ----
test("resolve: a coin with almost no trading (24 h volume under the minimum) is refused as inactive; a missing volume figure is not held against it; a blocked (delisted) pool is refused", async () => {
  const g = fakeGt(), T = await paperWorld({ resolve: { fetchJson: g.fetchJson, minVolumeUsd: 1_000 } });
  try {
    const w = T.w;
    const withVol = (doc, vol) => { doc.data[0].attributes.volume_usd = { h24: String(vol) }; return doc; };
    const dead = w.pump(900n * SOL, 10n ** 12n); g.routes.set(`tokens/${dead.mint}/pools?page=1`, withVol(gecko("x", [row(dead, dead.mint, "pumpswap")]), 12));
    let r = await resolve(T, dead.mint); assert.equal(r.status, 422); assert.equal(r.json.error.code, "inactive"); assert.match(r.json.error.message, /almost no trading/);
    assert.equal(T.ext.onDemandCount(), 0, "nothing was added");
    const busy = w.pump(900n * SOL, 10n ** 12n); g.routes.set(`tokens/${busy.mint}/pools?page=1`, withVol(gecko("x", [row(busy, busy.mint, "pumpswap")]), 250_000));
    r = await resolve(T, busy.mint); assert.equal(r.json.added, true);
    const unknown = w.pump(900n * SOL, 10n ** 12n); g.pools(unknown.mint, [row(unknown, unknown.mint, "pumpswap")]); // no volume figure at all
    r = await resolve(T, unknown.mint); assert.equal(r.json.added, true);
    // a pool delisted a moment ago is not offered again
    const gone = w.pump(900n * SOL, 10n ** 12n); g.pools(gone.mint, [row(gone, gone.mint, "pumpswap")]);
    T.ext.restoreBlocked([{ pool: gone.pool, untilMs: w.now + HOUR }]);
    r = await resolve(T, gone.mint); assert.equal(r.status, 422); assert.equal(r.json.error.code, "pool_unusable"); assert.match(r.json.error.message, /delisted/);
    assert.equal(T.ext.addOnDemand({ pool: gone.pool }), "delisted");
  } finally { T.close(); }
});

test("resolve: a pool too new, with wash-trading volume or crashed 80%+ in 24 h is not admitted (each only when GeckoTerminal gives the figure)", async () => {
  const g = fakeGt(), T = await paperWorld({ resolve: { fetchJson: g.fetchJson } });
  try {
    const w = T.w, attrs = (p, mint, a) => { const doc = gecko("x", [row(p, mint, "pumpswap", a.liq ?? "9000000")]); Object.assign(doc.data[0].attributes, a.attrs); return doc; };
    const cases = [
      ["too_new", { pool_created_at: new Date(w.now - 20 * 60_000).toISOString() }, /the pool is 20 min old/],
      ["suspicious_volume", { volume_usd: { h24: "1000000000" } }, /volume is 111x/, "9000000"],
      ["crashed", { price_change_percentage: { h24: "-92" } }, /price down 92%/],
    ];
    for (const [code, a, msg, liq] of cases) {
      const p = w.pump(900n * SOL, 10n ** 12n); g.routes.set(`tokens/${p.mint}/pools?page=1`, attrs(p, p.mint, { attrs: a, liq }));
      const r = await resolve(T, p.mint); assert.equal(r.status, 422, code); assert.equal(r.json.error.code, code); assert.match(r.json.error.message, /not admitted/); assert.match(r.json.error.message, msg);
    }
    assert.equal(T.ext.onDemandCount(), 0, "nothing was added");
    // the same coin with sane figures (old, 3x turnover, flat) is added
    const ok = w.pump(900n * SOL, 10n ** 12n); g.routes.set(`tokens/${ok.mint}/pools?page=1`, attrs(ok, ok.mint, { attrs: { pool_created_at: new Date(w.now - 2 * 86_400_000).toISOString(), volume_usd: { h24: "27000000" }, price_change_percentage: { h24: "-12" } } }));
    assert.equal((await resolve(T, ok.mint)).json.added, true);
  } finally { T.close(); }
});

test("resolve: a honeypot signature, an impersonator, an unsafe mint or a whale-held token is refused with its own code and reason (docs/token-safety.md)", async () => {
  const g = fakeGt(), T = await paperWorld({ resolve: { fetchJson: g.fetchJson } });
  try {
    const w = T.w, old = new Date(w.now - 2 * 86_400_000).toISOString();
    const attrs = (p, a) => { const doc = gecko("x", [row(p, p.mint, "pumpswap", "9000000")]); Object.assign(doc.data[0].attributes, { pool_created_at: old }, a); return doc; };
    const cases = [
      ["honeypot_signature", { transactions: { h24: { buys: 27618, sells: 13297, buyers: 2017, sellers: 11, unique_traders: 2017 } } }, /2017 wallets bought but only 11 sold/],
      ["few_traders", { transactions: { h24: { buys: 400, sells: 380, buyers: 20, sellers: 20, unique_traders: 20 } } }, /only 20 wallets/],
      ["impersonator", { name: "BONK / SOL" }, /reuses the name of BONK/],
    ];
    for (const [code, a, msg] of cases) {
      const p = w.pump(900n * SOL, 10n ** 12n); g.routes.set(`tokens/${p.mint}/pools?page=1`, attrs(p, a));
      const r = await resolve(T, p.mint); assert.equal(r.status, 422, code); assert.equal(r.json.error.code, code); assert.match(r.json.error.message, /not admitted/); assert.match(r.json.error.message, msg);
    }
    // on-chain: a freeze authority
    const f = w.pump(900n * SOL, 10n ** 12n), d = Buffer.alloc(82); d.writeUInt32LE(1, 46); raw(key()).copy(d, 50); d[44] = 6; d[45] = 1; w.set(f.mint, d);
    g.routes.set(`tokens/${f.mint}/pools?page=1`, attrs(f, {}));
    const r = await resolve(T, f.mint); assert.equal(r.status, 422); assert.equal(r.json.error.code, "unsafe_token"); assert.match(r.json.error.message, /not admitted \(freeze authority is set/);
    assert.equal(T.ext.onDemandCount(), 0, "nothing was added");
    // a clean token with ordinary trading is added
    const ok = w.pump(900n * SOL, 10n ** 12n); g.routes.set(`tokens/${ok.mint}/pools?page=1`, attrs(ok, { transactions: { h24: { buys: 5000, sells: 4000, buyers: 800, sellers: 450, unique_traders: 900 } } }));
    assert.equal((await resolve(T, ok.mint)).json.added, true);
  } finally { T.close(); }
});
