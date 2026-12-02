// Raydium AMM v4, Meteora DAMM v2 and Meteora DLMM: decoders (pure, byte for byte against fixtures encoded / decoded by the venues' own SDKs),
// price maths against hand-computed values, the price source for each venue, GeckoTerminal trending + dex-id fallback + ranking.
// The fixtures in test/fixtures/venue-accounts.json were made with @raydium-io/raydium-sdk-v2 0.2.87-alpha (liquidityStateV4Layout.encode) and, for
// DAMM v2 / DLMM, hand-written at the offsets and then DECODED with @meteora-ag/cp-amm-sdk 1.5.1 / @meteora-ag/dlmm 1.9.14 to prove the offsets. The SDKs are
// not used here.   Run: npx tsc --outDir dist && node --test test/paper-venues.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import {
  decodeRaydiumAmmV4Pool, decodeDammV2Pool, decodeDlmmPool, dlmmPriceQ64, dlmmPriceQ128, RAYDIUM_AMM_V4_PROGRAM, METEORA_DAMM_V2_PROGRAM, METEORA_DLMM_PROGRAM, DAMM_V2_POOL_DISC, DLMM_LBPAIR_DISC,
} from "../dist/paper/venues.js";
import { parseGeckoTrending, parseGeckoPools, discoverExternalPools, resetGeckoDexMemory, WSOL, PoolReject, venueOfDex } from "../dist/paper/external.js";
import { pickPools } from "../dist/paper/poolpick.js";
import { b58 } from "../dist/paper/prices.js";
import { key, SOL, world, statusOf, gecko, ammPool, dammPool, dlmmPool, tokenAcct } from "./external-harness.mjs";

const fx = Object.fromEntries(Object.entries(JSON.parse(readFileSync(new URL("./fixtures/venue-accounts.json", import.meta.url)))).map(([k, v]) => [k, Buffer.from(v, "base64")]));
const pk = (n) => b58(Buffer.alloc(32, n));
const Q64 = 1n << 64n;
/** |q64 / 2^64 - expected| <= relTol * expected, for a decimal string expected (a hand-computed / SDK Decimal value). */
const near = (q64, expected, relTol = 1e-13) => { const got = Number(q64) / 2 ** 64, want = Number(expected); assert.ok(Math.abs(got - want) <= relTol * want, `${got} vs ${want}`); };

test("program ids and discriminators come from the venues' packages", () => {
  assert.equal(RAYDIUM_AMM_V4_PROGRAM, "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8"); // raydium-sdk-v2 0.2.87-alpha src/common/programId.ts AMM_V4
  assert.equal(METEORA_DAMM_V2_PROGRAM, "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG"); // cp-amm-sdk 1.5.1 CP_AMM_PROGRAM_ID
  assert.equal(METEORA_DLMM_PROGRAM, "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo"); // dlmm 1.9.14 LBCLMM_PROGRAM_IDS["mainnet-beta"]
  const d = (n) => [...createHash("sha256").update(`account:${n}`).digest().subarray(0, 8)];
  assert.deepEqual([...DAMM_V2_POOL_DISC], d("Pool")); assert.deepEqual([...DLMM_LBPAIR_DISC], d("LbPair"));
});

// ---- Raydium AMM v4 ----
test("AMM v4: layout matches the SDK's encoding byte for byte; coin = base, pc = quote; need_take_pnl becomes the fees", () => {
  const a = decodeRaydiumAmmV4Pool(fx.ammTokenBase);
  assert.deepEqual(a, { venue: "raydium-amm", baseMint: pk(3), quoteMint: WSOL, baseVault: pk(1), quoteVault: pk(2), baseDecimals: 6, quoteDecimals: 9, baseFees: 111n, quoteFees: 222n, quotePriceAdjust: 0n });
});
test("AMM v4: WSOL as the coin (base) side is flipped, with its vault, decimals and pnl", () => {
  const a = decodeRaydiumAmmV4Pool(fx.ammSolBase); // coin = WSOL (pnl 333), pc = token (pnl 444)
  assert.equal(a.baseMint, pk(3)); assert.equal(a.quoteMint, WSOL); assert.equal(a.baseVault, pk(2)); assert.equal(a.quoteVault, pk(1));
  assert.equal(a.baseDecimals, 6); assert.equal(a.quoteDecimals, 9); assert.equal(a.baseFees, 444n); assert.equal(a.quoteFees, 333n);
});
test("AMM v4: refuses disabled statuses, wrong sizes, bad keys and pools without a SOL side", () => {
  assert.throws(() => decodeRaydiumAmmV4Pool(fx.ammDisabled), (e) => e instanceof PoolReject && e.code === "swap_disabled");
  const [bm, qm, bv, qv] = [key(), key(), key(), key()];
  const mk = (o) => ammPool({ baseMint: bm, quoteMint: WSOL, baseVault: bv, quoteVault: qv, ...o });
  for (const status of [1, 6, 7]) decodeRaydiumAmmV4Pool(mk({ status }));
  for (const status of [0, 2, 3, 4, 5]) assert.throws(() => decodeRaydiumAmmV4Pool(mk({ status })), /bad_pool_data|swap_disabled/);
  assert.throws(() => decodeRaydiumAmmV4Pool(mk({ status: 99 })), /implausible/);
  assert.throws(() => decodeRaydiumAmmV4Pool(mk({ baseDec: 40 })), /implausible/);
  assert.throws(() => decodeRaydiumAmmV4Pool(Buffer.alloc(751)), /not a Raydium AMM v4/);
  assert.throws(() => decodeRaydiumAmmV4Pool(Buffer.alloc(752)), /implausible AMM status/);
  assert.throws(() => decodeRaydiumAmmV4Pool(mk({ baseVault: "11111111111111111111111111111111" })), /not a valid key/);
  assert.throws(() => decodeRaydiumAmmV4Pool(mk({ quoteMint: qm })), /wrapped SOL/);
});

// ---- DAMM v2 ----
test("DAMM v2: layout matches the fixtures; the price is sqrt_price^2 / 2^128 (token B per token A), oriented to lamports per token", () => {
  const b = decodeDammV2Pool(fx.dammBIsSol); // A = token, B = WSOL, sqrt = 2 * 2^64 -> 4 B per A
  assert.equal(b.venue, "meteora-damm2"); assert.equal(b.baseMint, pk(3)); assert.equal(b.quoteMint, WSOL); assert.equal(b.baseVault, pk(1)); assert.equal(b.quoteVault, pk(2));
  assert.equal(b.baseFees, 11n); assert.equal(b.quoteFees, 22n); assert.equal(b.spotQ64, 4n * Q64); assert.equal(b.baseDecimals, null);
  const a = decodeDammV2Pool(fx.dammAIsSol); // A = WSOL, B = token: lamports per token = A per B = 1/4
  assert.equal(a.baseMint, pk(3)); assert.equal(a.baseVault, pk(1)); assert.equal(a.quoteVault, pk(2)); assert.equal(a.baseFees, 11n); assert.equal(a.quoteFees, 22n);
  assert.equal(a.spotQ64, Q64 / 4n);
});
test("DAMM v2: a compounding pool (collect_fee_mode 2) prices on the tracked token amounts, B / A", () => {
  const c = decodeDammV2Pool(fx.dammCompounding); // 1,000,000 A raw, 4,000,000,000 B raw: 4000 B per A (its sqrt_price field says 5: ignored)
  assert.equal(c.spotQ64, 4000n * Q64);
  const [m, v1, v2] = [key(), key(), key()];
  const mk = (o) => dammPool({ aMint: m, bMint: WSOL, aVault: v1, bVault: v2, ...o });
  assert.throws(() => decodeDammV2Pool(mk({ mode: 2, layout: 0, amtA: 1n, amtB: 1n })), /layout_version 0/);
  assert.throws(() => decodeDammV2Pool(mk({ mode: 2, amtA: 0n, amtB: 5n })), /no usable price/);
});
test("DAMM v2: price maths on hand-computed values (token decimals cancel: the engine prices raw units)", () => {
  const [m, v1, v2] = [key(), key(), key()];
  const mk = (sqrt, o = {}) => decodeDammV2Pool(dammPool({ aMint: m, bMint: WSOL, aVault: v1, bVault: v2, sqrt, ...o }));
  assert.equal(mk(Q64).spotQ64, Q64); // sqrt 1 -> price 1
  assert.equal(mk(Q64 / 2n).spotQ64, Q64 / 4n); // sqrt .5 -> .25
  assert.equal(mk(3n * Q64).spotQ64, 9n * Q64);
  // sqrt = 1.1 -> 1.21 (1.1 * 2^64 rounded down: price within 1e-18 relative)
  near(mk((Q64 * 11n) / 10n).spotQ64, "1.21", 1e-15);
  // WSOL as A: lamports per token = 1 / 1.21
  near(decodeDammV2Pool(dammPool({ aMint: WSOL, bMint: m, aVault: v2, bVault: v1, sqrt: (Q64 * 11n) / 10n })).spotQ64, String(1 / 1.21), 1e-14);
});
test("DAMM v2: refuses disabled pools, wrong size / discriminator, zero price, bad keys, pools without SOL", () => {
  const [m, v1, v2] = [key(), key(), key()];
  const mk = (o) => dammPool({ aMint: m, bMint: WSOL, aVault: v1, bVault: v2, sqrt: Q64, ...o });
  assert.throws(() => decodeDammV2Pool(fx.dammDisabled), (e) => e.code === "swap_disabled");
  assert.throws(() => decodeDammV2Pool(mk({ status: 1 })), /disables/);
  assert.throws(() => decodeDammV2Pool(mk({ len: 1100 })), /not a Meteora DAMM v2/);
  const bad = mk({}); bad[0] ^= 1; assert.throws(() => decodeDammV2Pool(bad), /not a Meteora DAMM v2/);
  assert.throws(() => decodeDammV2Pool(mk({ sqrt: 0n })), /sqrt_price is zero/);
  assert.throws(() => decodeDammV2Pool(mk({ mode: 9 })), /collect_fee_mode/);
  assert.throws(() => decodeDammV2Pool(mk({ aVault: "11111111111111111111111111111111" })), /not a valid key/);
  assert.throws(() => decodeDammV2Pool(dammPool({ aMint: m, bMint: key(), aVault: v1, bVault: v2, sqrt: Q64 })), /wrapped SOL/);
});

// ---- DLMM ----
test("DLMM: layout matches the fixtures; price = (1 + binStep/10000)^activeId (SDK getPriceOfBinByBinId)", () => {
  const y = decodeDlmmPool(fx.dlmmYIsSol); // X = token, Y = WSOL, active 120, step 25
  assert.equal(y.venue, "meteora-dlmm"); assert.equal(y.baseMint, pk(3)); assert.equal(y.baseVault, pk(1)); assert.equal(y.quoteVault, pk(2)); assert.equal(y.baseFees, 5n); assert.equal(y.quoteFees, 6n);
  near(y.spotQ64, "1.3493535471908333481"); // the SDK's own Decimal value for (120, 25)
  const x = decodeDlmmPool(fx.dlmmXIsSol); // X = WSOL, Y = token, active -80, step 10: lamports per token = X per Y = 1 / 0.92315324718002222637
  assert.equal(x.baseMint, pk(3)); assert.equal(x.baseVault, pk(1)); assert.equal(x.quoteVault, pk(2)); assert.equal(x.baseFees, 5n); assert.equal(x.quoteFees, 6n);
  near(x.spotQ64, String(1 / 0.92315324718002222637));
});
test("DLMM: bin price against hand-computed values", () => {
  assert.equal(dlmmPriceQ64(0, 25), Q64); // (1.0025)^0
  near(dlmmPriceQ64(1, 100), "1.01"); near(dlmmPriceQ64(-1, 100), "0.99009900990099009901");
  near(dlmmPriceQ64(100, 100), "2.7048138294215260933"); near(dlmmPriceQ64(-100, 100), "0.36971121232911926118");
  near(dlmmPriceQ64(500, 10), "1.6483094164130387742"); near(dlmmPriceQ64(-500, 10), "0.60668221029528883281");
  near(dlmmPriceQ64(8000, 20), "8745250.4162196384466", 1e-12);
  // the Q128 value is 1.01 to 30+ digits: 101/100 * 2^128 within a few ulps
  const q = dlmmPriceQ128(1, 100), want = (101n << 128n) / 100n; assert.ok(q >= want - 2n && q <= want, "1.01 in Q128");
  assert.equal(dlmmPriceQ64(443_636, 1), null); // 1.8e19: beyond what the engine can hold
  // the far end is below what Q64 can show (one unit of Q64 is 5.4e-20), but the Q128 value is right to ~18 digits
  assert.ok(Math.abs(Number(dlmmPriceQ128(-443_636, 1)) / 2 ** 128 - 5.4212146310449513864e-20) < 1e-28);
});
test("DLMM: refuses disabled pairs, bad sizes, implausible bins, pairs without SOL", () => {
  const [m, v1, v2] = [key(), key(), key()];
  const mk = (o) => dlmmPool({ xMint: m, yMint: WSOL, xVault: v1, yVault: v2, ...o });
  assert.throws(() => decodeDlmmPool(fx.dlmmDisabled), (e) => e.code === "swap_disabled");
  assert.throws(() => decodeDlmmPool(mk({ len: 903 })), /not a Meteora DLMM/);
  const bad = mk({}); bad[3] ^= 1; assert.throws(() => decodeDlmmPool(bad), /not a Meteora DLMM/);
  assert.throws(() => decodeDlmmPool(mk({ step: 0 })), /implausible/); assert.throws(() => decodeDlmmPool(mk({ step: 10_001 })), /implausible/);
  assert.throws(() => decodeDlmmPool(mk({ active: 500_000 })), /implausible/);
  assert.throws(() => decodeDlmmPool(mk({ xVault: "11111111111111111111111111111111" })), /not a valid key/);
  assert.throws(() => decodeDlmmPool(dlmmPool({ xMint: m, yMint: key(), xVault: v1, yVault: v2 })), /wrapped SOL/);
});

// ---- the price source, per venue ----
const run = async (w, src, n) => { for (let i = 0; i < n; i++) { w.now += 5_000; w.slot += 12n; await src.tick(); } };
test("source: Raydium AMM v4 reserves are vault balance minus need_take_pnl, in either coin / pc order", async () => {
  for (const solIsBase of [false, true]) {
    const w = world(), p = w.amm(100n * SOL, 10n ** 12n, 6, { solIsBase, basePnl: 10n ** 10n, quotePnl: 2n * SOL });
    // the pnl belongs to the side the vault is on: token vault holds 1e10 pending, SOL vault 2 SOL pending (set per orientation)
    if (solIsBase) { w.set(p.pool, ammPool({ baseMint: WSOL, quoteMint: p.mint, baseVault: p.qv, quoteVault: p.bv, baseDec: 9, quoteDec: 6, basePnl: 2n * SOL, quotePnl: 10n ** 10n }), RAYDIUM_AMM_V4_PROGRAM_OWNER()); }
    const src = w.source(); src.addPools([{ pool: p.pool, symbol: "AMM" }], true);
    await run(w, src, 2);
    const [q] = await src.readAt([p.mint]);
    assert.equal(q.external.venue, "raydium-amm"); assert.equal(q.external.decimals, 6);
    assert.equal(q.view.solReserve, 98n * SOL); // liquidity = vault - need_take_pnl_pc
    assert.equal(q.view.spot, (98n * SOL << 64n) / (10n ** 12n - 10n ** 10n)); // price = (sol - pnl) / (tokens - pnl)
  }
});
function RAYDIUM_AMM_V4_PROGRAM_OWNER() { return RAYDIUM_AMM_V4_PROGRAM; }
test("source: a disabled AMM v4 pool is unavailable (configured) or dropped (discovered); a wrong owner is refused", async () => {
  const w = world(), ok = w.amm(100n * SOL, 10n ** 12n), off = w.amm(100n * SOL, 10n ** 12n, 6, { status: 3 }), alien = w.amm(100n * SOL, 10n ** 12n);
  w.accounts.get(alien.pool).owner = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
  const src = w.source({ max: 5 });
  src.addPools([{ pool: ok.pool }, { pool: off.pool }], true); src.addPools([{ pool: alien.pool }]);
  await run(w, src, 1);
  assert.equal(statusOf(src, ok.pool).state, "warming");
  assert.deepEqual([statusOf(src, off.pool).state, statusOf(src, off.pool).reason], ["unavailable", "swap_disabled"]); // configured pools stay and retry
  assert.equal(statusOf(src, alien.pool), undefined); // discovered and never workable: dropped
  const d = w.source({ max: 5 }); d.addPools([{ pool: off.pool }]); await run(w, d, 1); assert.equal(d.poolCount(), 0);
});
test("source: DAMM v2 prices on sqrt_price, not on the vault ratio; liquidity is the SOL vault less protocol fees; either token order", async () => {
  for (const solIsA of [false, true]) {
    const w = world(), sqrt = (Q64 * 3n) / 2n; // price B per A = 2.25
    // token side holds 1e12 raw, SOL side 50 SOL less 1 SOL protocol fee: vault ratio would say 5e-2, sqrt says 2.25 (B per A)
    const p = w.damm(50n * SOL, 10n ** 12n, 6, { solIsA, sqrt, protA: solIsA ? SOL : 0n, protB: solIsA ? 0n : SOL });
    const src = w.source(); src.addPools([{ pool: p.pool, symbol: "DAMM" }], true);
    await run(w, src, 2);
    const [q] = await src.readAt([p.mint]);
    assert.equal(q.external.venue, "meteora-damm2"); assert.equal(q.external.decimals, 6);
    assert.equal(q.view.solReserve, 49n * SOL);
    const sq = ((Q64 * 3n) / 2n) ** 2n >> 64n; // = 2.25 * 2^64
    assert.equal(q.view.spot, solIsA ? (1n << 128n) / sq : sq);
  }
});
test("source: DLMM prices on the active bin; liquidity is the SOL reserve less protocol fee; either token order", async () => {
  for (const solIsX of [false, true]) {
    const w = world();
    const p = w.dlmm(80n * SOL, 5n * 10n ** 11n, 9, { solIsX, active: solIsX ? -100 : 100, step: 100, protX: solIsX ? 2n * SOL : 0n, protY: solIsX ? 0n : 2n * SOL, ...(solIsX ? {} : {}) });
    const src = w.source(); src.addPools([{ pool: p.pool, symbol: "DLMM" }], true);
    await run(w, src, 2);
    const [q] = await src.readAt([p.mint]);
    assert.equal(q.external.venue, "meteora-dlmm"); assert.equal(q.external.decimals, 9);
    assert.equal(q.view.solReserve, 78n * SOL);
    near(q.view.spot, "2.7048138294215260933"); // 1.01^100 either way: Y per X, or X per Y with the id negated
  }
});
test("source: pool_changed when a venue's account turns into another pool; swap-disabled DLMM goes unavailable", async () => {
  const w = world(), p = w.dlmm(80n * SOL, 10n ** 11n, 6, { active: 5, step: 25 });
  const src = w.source(); src.addPools([{ pool: p.pool }], true);
  await run(w, src, 2); assert.equal(statusOf(src, p.pool).state, "warming");
  w.set(p.pool, dlmmPool({ xMint: p.mint, yMint: WSOL, xVault: p.bv, yVault: p.qv, active: 5, step: 25, status: 1 }), "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");
  await run(w, src, 1);
  assert.equal(statusOf(src, p.pool).state, "unavailable"); assert.equal(statusOf(src, p.pool).reason, "swap_disabled");
});

// ---- discovery: trending, ranking, dex ids ----
const pageOf = (dex, rows) => gecko(dex, rows);
test("trending_pools parse: pools of the dexes we read, each labelled by its dex, flagged trending; others dropped", () => {
  const rows = [
    { pool: key(), mint: key(), name: "AAA / SOL", liq: "90000", dex: "pumpswap" }, { pool: key(), mint: key(), name: "BBB / SOL", liq: "90000", dex: "meteora" },
    { pool: key(), mint: key(), name: "CCC / SOL", liq: "90000", dex: "meteora-damm-v2" }, { pool: key(), mint: key(), name: "DDD / SOL", liq: "90000", dex: "orca" },
    { pool: key(), mint: key(), name: "EEE / USDC", liq: "90000", dex: "raydium", quote: key() }, { pool: key(), mint: key(), name: "FFF / SOL", liq: "10", dex: "raydium" },
  ];
  const r = parseGeckoTrending(pageOf("pumpswap", rows), 50_000);
  assert.deepEqual(r.map((x) => [x.symbol, x.venue, x.trending]), [["AAA", "pumpswap", true], ["BBB", "meteora-dlmm", true], ["CCC", "meteora-damm2", true]]);
  assert.deepEqual(parseGeckoTrending(null, 0), []);
  assert.equal(venueOfDex("meteora"), "meteora-dlmm"); assert.equal(venueOfDex("orca"), null);
});
test("pickPools with trendingFirst: volumes within 10% are equal and a trending pool ranks first; a clear volume lead still wins; without the flag nothing changes", () => {
  const mk = (sym, vol, trending) => ({ pool: key(), mint: key(), symbol: sym, volume24hUsd: vol, liquidityUsd: 1, ...(trending === undefined ? {} : { trending }) });
  const a = mk("BIG", 1_000_000, false), b = mk("CLOSE", 1_000_000 * 0.97, true), c = mk("TR", 400_000, true), d = mk("EQ", 400_000, false), e = mk("LOW", 100_000, true);
  assert.deepEqual(pickPools([d, e, c, b, a], { max: 9, trendingFirst: true }).map((x) => x.symbol), ["CLOSE", "BIG", "TR", "EQ", "LOW"]);
  assert.deepEqual(pickPools([d, e, c, b, a], { max: 9 }).map((x) => x.symbol), ["BIG", "CLOSE", "EQ", "TR", "LOW"]); // exact volume order as before: trending is ignored, ties keep their input order
  assert.deepEqual(pickPools([d, e, c, b, a], { max: 9, trendingFirst: true, minVolumeUsd: 300_000 }).map((x) => x.symbol), ["CLOSE", "BIG", "TR", "EQ"]); // the same volume floor applies to trending pools
});
test("discovery merges trending with the volume lists: one entry per pool, trending first among equals, <= 12 requests spaced by the gap", async () => {
  resetGeckoDexMemory();
  const [pa, pb, pc, ma, mb, mc] = Array.from({ length: 6 }, key);
  const urls = [], sleeps = [];
  const pages = {
    pumpswap: [{ pool: pa, mint: ma, name: "AAA / SOL", liq: "100000" }], raydium: [{ pool: pb, mint: mb, name: "BBB / SOL", liq: "100000" }],
  };
  const vol = (rows, v) => { const g = gecko("x", rows); g.data.forEach((e, i) => { e.attributes.volume_usd = { h24: String(v[i]) }; }); return g; };
  const fetchJson = async (u) => {
    urls.push(u);
    if (u.includes("trending_pools")) { const g = vol([{ pool: pb, mint: mb, name: "BBB / SOL", liq: "100000", dex: "raydium" }, { pool: pc, mint: mc, name: "CCC / SOL", liq: "100000", dex: "meteora" }], [500_000, 480_000]); return /page=1/.test(u) ? g : { data: [] }; }
    const dex = u.split("/dexes/")[1]?.split("/")[0];
    if (!/page=1&/.test(u)) return { data: [] };
    if (dex === "pumpswap") return vol(pages.pumpswap.map((r) => ({ ...r, dex })), [500_000]);
    if (dex === "raydium") return vol(pages.raydium.map((r) => ({ ...r, dex })), [500_000]);
    return { data: [] };
  };
  const out = await discoverExternalPools({ minLiqUsd: 0, max: 10, fetchJson, sleep: async (ms) => { sleeps.push(ms); } });
  assert.ok(urls.length <= 12 && urls.some((u) => u.includes("trending_pools?page=1")));
  assert.ok(sleeps.every((s) => s === 2100) && sleeps.length === urls.length - 1);
  // BBB (trending, 500k) and AAA (500k, not trending) are equal on volume: BBB first; CCC (trending, 480k) is within 10% of both and is trending: before AAA
  assert.deepEqual(out.map((p) => p.symbol), ["BBB", "CCC", "AAA"]);
  assert.equal(out.filter((p) => p.pool === pb).length, 1); assert.equal(out[0].trending, true); assert.equal(out[2].trending, undefined);
});
test("dex id fallback: the first candidate that answers is remembered, ids that 404 are logged once, and one discovery never exceeds 12 requests", async () => {
  resetGeckoDexMemory();
  const urls = [], logs = [];
  const live = new Set(["pumpswap", "raydium", "meteora-dlmm", "meteora-damm2"]); // the 'meteora' and 'meteora-damm-v2' guesses 404
  const fetchJson = async (u) => {
    urls.push(u);
    const dex = u.split("/dexes/")[1]?.split("/")[0];
    if (u.includes("trending_pools")) return { data: [] };
    if (!live.has(dex)) throw new Error("GeckoTerminal answered 404");
    return /page=1&/.test(u) ? gecko(dex, [{ pool: key(), mint: key(), name: `T${dex.length} / SOL`, liq: "1000000", dex }]) : { data: [] };
  };
  const out = await discoverExternalPools({ minLiqUsd: 0, max: 10, fetchJson, sleep: async () => {}, log: (m) => logs.push(m) });
  assert.equal(urls.filter((u) => /dexes\/meteora\//.test(u)).length, 1); assert.equal(urls.filter((u) => /dexes\/meteora-dlmm\//.test(u)).length >= 1, true);
  assert.equal(urls.filter((u) => /dexes\/meteora-damm2\//.test(u)).length >= 1, true);
  assert.deepEqual(out.map((p) => p.venue).sort(), ["meteora-damm2", "meteora-dlmm", "pumpswap", "raydium-cpswap"]);
  assert.equal(logs.filter((m) => /no dex id/.test(m)).length, 2); assert.ok(urls.length <= 12);
  // the second discovery asks only the remembered ids, and does not log the 404s again
  urls.length = 0; logs.length = 0;
  await discoverExternalPools({ minLiqUsd: 0, max: 10, fetchJson, sleep: async () => {}, log: (m) => logs.push(m) });
  assert.equal(urls.some((u) => /dexes\/meteora\/|dexes\/meteora-damm-v2\//.test(u)), false); assert.equal(logs.length, 0);
  // every id 404s: the budget still holds
  resetGeckoDexMemory(); urls.length = 0; logs.length = 0;
  await discoverExternalPools({ minLiqUsd: 0, max: 10, fetchJson: async (u) => { urls.push(u); throw new Error("GeckoTerminal answered 404"); }, sleep: async () => {}, log: (m) => logs.push(m) });
  assert.ok(urls.length <= 12, `${urls.length} requests`);
  const again = logs.length; await discoverExternalPools({ minLiqUsd: 0, max: 10, fetchJson: async () => { throw new Error("GeckoTerminal answered 404"); }, sleep: async () => {}, log: (m) => logs.push(m) });
  assert.ok(logs.length - again <= 2); // only the failing trending line and nothing re-logged per id
});
test("raydium pages mix AMM v4 and CP-Swap pools: discovery keeps both (the chain decides), the venue label is only a hint", () => {
  const r = parseGeckoPools(gecko("raydium", [{ pool: key(), mint: key(), name: "X / SOL", liq: "99999" }]), "raydium-cpswap", 0);
  assert.equal(r.length, 1);
});
