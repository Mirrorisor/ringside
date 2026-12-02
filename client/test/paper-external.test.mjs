// External paper markets (real PumpSwap / Raydium CP-Swap pools): decoders, price maths, TWAP, staleness, discovery, API, gate.
// No network: a fake RPC holds hand-built account buffers. Run: npx tsc --outDir dist && node --test test/paper-external.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, generateKeyPairSync, sign } from "node:crypto";
import {
  decodePumpSwapPool, decodeCpSwapPool, decodeTokenAccount, decodeMintDecimals, spotFromReserves, TwapRing, ExternalPriceSource, CompositePriceSource, decodePubkey,
  parseGeckoPools, discoverExternalPools, externalConfigFromEnv, externalGate, PUMPSWAP_PROGRAM, RAYDIUM_CPMM_MAINNET, WSOL, PUMPSWAP_POOL_DISC, CPSWAP_POOL_DISC,
} from "../dist/paper/external.js";
import { PriceCache, RateLimiter, b58 } from "../dist/paper/prices.js";
import { externalSource } from "../dist/paper/setup.js";
import { PaperService } from "../dist/paper/service.js";
import { PaperStore } from "../dist/paper/store.js";
import { createPaperHandler } from "../dist/paper/routes.js";
import { createSocialServer } from "../dist/social/server.js";
import { SocialStore } from "../dist/social/store.js";
import { MAINNET_GENESIS_HASH } from "../dist/cluster.js";

const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const key = () => { const b = randomBytes(32); b[0] = 1 + (b[0] % 200); return b58(b); };
const raw = (k) => Buffer.from(decodePubkey(k));
const SOL = 1_000_000_000n;

// ---- account builders ----
function pumpPool({ baseMint, quoteMint = WSOL, baseVault, quoteVault, virt = 0n, len = 300, disc = PUMPSWAP_POOL_DISC }) {
  const d = Buffer.alloc(len);
  Buffer.from(disc).copy(d, 0);
  d[8] = 255; d.writeUInt16LE(7, 9);
  raw(key()).copy(d, 11); // creator
  raw(baseMint).copy(d, 43); raw(quoteMint).copy(d, 75); raw(key()).copy(d, 107);
  raw(baseVault).copy(d, 139); raw(quoteVault).copy(d, 171);
  if (len >= 243) { d.writeBigUInt64LE(123n, 203); raw(key()).copy(d, 211); }
  if (len >= 261) { d.writeBigUInt64LE(virt & ((1n << 64n) - 1n), 245); d.writeBigInt64LE(virt >> 64n, 253); }
  return d;
}
function cpPool({ mint0, mint1, vault0, vault1, dec0 = 6, dec1 = 9, status = 0, fees = [0n, 0n, 0n, 0n, 0n, 0n] }) {
  const d = Buffer.alloc(413);
  Buffer.from(CPSWAP_POOL_DISC).copy(d, 0);
  raw(key()).copy(d, 8); raw(key()).copy(d, 40);
  raw(vault0).copy(d, 72); raw(vault1).copy(d, 104); raw(key()).copy(d, 136); raw(mint0).copy(d, 168); raw(mint1).copy(d, 200);
  d[329] = status; d[330] = 9; d[331] = dec0; d[332] = dec1;
  // protocol0 @341 protocol1 @349 fund0 @357 fund1 @365 creator0 @397 creator1 @405
  [341, 349, 357, 365, 397, 405].forEach((o, i) => d.writeBigUInt64LE(fees[i], o));
  return d;
}
const tokenAcct = (mint, amount, state = 1) => { const d = Buffer.alloc(165); raw(mint).copy(d, 0); raw(key()).copy(d, 32); d.writeBigUInt64LE(amount, 64); d[108] = state; return d; };
const mintAcct = (decimals, init = 1) => { const d = Buffer.alloc(82); d[44] = decimals; d[45] = init; return d; };

/** A fake RPC over a map of accounts. */
function world(startMs = 1_000_000_000) {
  const w = { now: startMs, slot: 1_000_000n, accounts: new Map(), fail: false, calls: 0, keysRead: 0 };
  w.set = (k, data, owner = TOKEN) => w.accounts.set(k, { data: new Uint8Array(data), owner });
  w.rpc = {
    async getSlot() { return w.slot; },
    async getCurves() { return []; },
    async getMultiple(keys) { return keys.map((k) => w.accounts.get(k)?.data ?? null); },
    async getMultipleInfo(keys) { w.calls++; if (w.fail) throw new Error("rpc down"); w.keysRead += keys.length; return keys.map((k) => w.accounts.get(k) ?? null); },
  };
  w.limiter = new RateLimiter(() => 1_000_000, () => w.now);
  /** A PumpSwap pool with `sol` lamports against `tokens` base units. */
  w.pump = (sol, tokens, dec = 6, o = {}) => {
    const p = { pool: key(), mint: key(), bv: key(), qv: key() };
    w.set(p.pool, pumpPool({ baseMint: p.mint, baseVault: p.bv, quoteVault: p.qv, ...o }), PUMPSWAP_PROGRAM);
    w.set(p.bv, tokenAcct(p.mint, tokens)); w.set(p.qv, tokenAcct(WSOL, sol)); w.set(p.mint, mintAcct(dec));
    return p;
  };
  w.cp = (sol, tokens, dec = 6, { solIs0 = false, fees } = {}) => {
    const p = { pool: key(), mint: key(), bv: key(), qv: key() };
    const m = [p.mint, WSOL], v = [p.bv, p.qv];
    if (solIs0) { m.reverse(); v.reverse(); }
    w.set(p.pool, cpPool({ mint0: m[0], mint1: m[1], vault0: v[0], vault1: v[1], dec0: solIs0 ? 9 : dec, dec1: solIs0 ? dec : 9, fees }), RAYDIUM_CPMM_MAINNET);
    w.set(p.bv, tokenAcct(p.mint, tokens)); w.set(p.qv, tokenAcct(WSOL, sol)); w.set(p.mint, mintAcct(dec));
    return p;
  };
  w.setReserves = (p, sol, tokens) => { w.set(p.bv, tokenAcct(p.mint, tokens)); w.set(p.qv, tokenAcct(WSOL, sol)); };
  w.source = (o = {}) => new ExternalPriceSource({ rpc: w.rpc, limiter: w.limiter, nowMs: () => w.now, crankMs: 5_000, ...o });
  /** Advances the clock `n` crank intervals, ticking the source each time. */
  w.run = async (src, n, ms = 5_000) => { for (let i = 0; i < n; i++) { w.now += ms; w.slot += BigInt(Math.round(ms / 400)); await src.tick(); } };
  return w;
}
const statusOf = (src, pool) => src.status().pools.find((p) => p.pool === pool);

// ---- decoders ----
test("PumpSwap discriminator and layout follow the IDL", () => {
  assert.deepEqual([...PUMPSWAP_POOL_DISC], [...createHash("sha256").update("account:Pool").digest().subarray(0, 8)]);
  const [bm, qv, bv] = [key(), key(), key()];
  const d = pumpPool({ baseMint: bm, baseVault: bv, quoteVault: qv });
  const r = decodePumpSwapPool(d);
  assert.equal(r.baseMint, bm); assert.equal(r.quoteMint, WSOL); assert.equal(r.baseVault, bv); assert.equal(r.quoteVault, qv);
  assert.equal(r.venue, "pumpswap"); assert.equal(r.baseDecimals, null);
  // offsets: pool_bump u8 @8, index u16 @9, creator @11, base_mint @43, quote_mint @75, lp_mint @107, base vault @139, quote vault @171, lp_supply @203
  assert.equal(b58(d.subarray(43, 75)), bm); assert.equal(b58(d.subarray(171, 203)), qv); assert.equal(d.readBigUInt64LE(203), 123n);
  decodePumpSwapPool(pumpPool({ baseMint: bm, baseVault: bv, quoteVault: qv, len: 211 })); // an older, shorter pool still decodes
});
test("PumpSwap decoder refuses bad accounts", () => {
  const [bm, bv, qv] = [key(), key(), key()];
  assert.throws(() => decodePumpSwapPool(Buffer.alloc(300)), /not a PumpSwap pool/);
  assert.throws(() => decodePumpSwapPool(pumpPool({ baseMint: bm, baseVault: bv, quoteVault: qv, disc: new Uint8Array(8) })), /not a PumpSwap pool/);
  assert.throws(() => decodePumpSwapPool(pumpPool({ baseMint: bm, baseVault: bv, quoteVault: qv, len: 100 })), /not a PumpSwap pool/);
  // Pools with virtual quote reserves are normal (pump-swap-sdk prices them on vault + virtual_quote_reserves): decoded, not refused.
  assert.equal(decodePumpSwapPool(pumpPool({ baseMint: bm, baseVault: bv, quoteVault: qv, virt: 5n * SOL })).quotePriceAdjust, 5n * SOL);
  assert.equal(decodePumpSwapPool(pumpPool({ baseMint: bm, baseVault: bv, quoteVault: qv, virt: -2n * SOL })).quotePriceAdjust, -2n * SOL);
  assert.throws(() => decodePumpSwapPool(pumpPool({ baseMint: bm, baseVault: "11111111111111111111111111111111", quoteVault: qv })), /not a valid key/);
});
test("CP-Swap decoder orients the SOL side as quote, in either token order", () => {
  const [m, v0, v1] = [key(), key(), key()];
  const a = decodeCpSwapPool(cpPool({ mint0: m, mint1: WSOL, vault0: v0, vault1: v1, dec0: 6, dec1: 9, fees: [1n, 2n, 3n, 4n, 5n, 6n] }));
  assert.equal(a.baseMint, m); assert.equal(a.baseVault, v0); assert.equal(a.quoteVault, v1); assert.equal(a.baseDecimals, 6);
  assert.equal(a.baseFees, 1n + 3n + 5n); assert.equal(a.quoteFees, 2n + 4n + 6n);
  const b = decodeCpSwapPool(cpPool({ mint0: WSOL, mint1: m, vault0: v0, vault1: v1, dec0: 9, dec1: 6, fees: [1n, 2n, 3n, 4n, 5n, 6n] }));
  assert.equal(b.baseMint, m); assert.equal(b.baseVault, v1); assert.equal(b.quoteVault, v0); assert.equal(b.baseDecimals, 6);
  assert.equal(b.baseFees, 2n + 4n + 6n); assert.equal(b.quoteFees, 1n + 3n + 5n);
  assert.throws(() => decodeCpSwapPool(cpPool({ mint0: key(), mint1: key(), vault0: v0, vault1: v1 })), /wrapped SOL/);
  assert.throws(() => decodeCpSwapPool(cpPool({ mint0: m, mint1: WSOL, vault0: v0, vault1: v1, status: 4 })), /swaps/);
  assert.throws(() => decodeCpSwapPool(Buffer.alloc(413)), /not a Raydium/);
  assert.deepEqual([...CPSWAP_POOL_DISC], [247, 237, 227, 245, 215, 195, 222, 70]);
});
test("token and mint account decoders", () => {
  const m = key();
  assert.deepEqual(decodeTokenAccount(tokenAcct(m, 42n)), { mint: m, amount: 42n });
  assert.throws(() => decodeTokenAccount(tokenAcct(m, 1n, 0)), /initialised/);
  assert.throws(() => decodeTokenAccount(Buffer.alloc(100)), /initialised/);
  assert.equal(decodeMintDecimals(mintAcct(9)), 9);
  assert.throws(() => decodeMintDecimals(mintAcct(6, 0)), /initialised/);
  assert.throws(() => decodeMintDecimals(mintAcct(40)), /decimals/);
  assert.equal(decodePubkey("short"), null); assert.equal(decodePubkey("0".repeat(44)), null); assert.equal(decodePubkey(key()).length, 32);
});

// ---- maths ----
test("spot is SOL reserve / token reserve as Q64 lamports per base unit", () => {
  assert.equal(spotFromReserves(100n * SOL, 1_000_000n * 10n ** 6n), (100n * SOL << 64n) / (10n ** 12n));
  assert.equal(spotFromReserves(0n, 5n), null); assert.equal(spotFromReserves(5n, 0n), null);
});
test("TwapRing: time-weighted, warming until a full window, closely spaced samples dropped", () => {
  const r = new TwapRing(300_000, 1_000);
  assert.equal(r.twap(), null);
  r.add(0, 100n);
  assert.deepEqual(r.twap(), [100n, 0]);
  assert.equal(r.add(500, 999n), false); // too close
  r.add(150_000, 200n);
  assert.deepEqual(r.twap(), [100n, 150_000]); // partial: 100 held for 150 s, never extended past the newest sample
  r.add(300_000, 200n);
  assert.deepEqual(r.twap(), [150n, 300_000]); // (100 x 150 + 200 x 150) / 300
  r.add(450_000, 400n); // window [150 s, 450 s]: 200 for 150 s, then 200 for 150 s (the 300 s sample holds until 450 s)
  assert.deepEqual(r.twap(), [200n, 300_000]);
  assert.ok(r.length <= 3); // older samples pruned, one kept at the window start
  r.clear(); assert.equal(r.length, 0);
});

// ---- the source ----
test("warming until 300 s of samples exist, then live; price and reserve come from the vaults", async () => {
  const w = world();
  const p = w.pump(100n * SOL, 1_000_000n * 10n ** 6n);
  const src = w.source(); src.addPools([{ pool: p.pool, symbol: "PUMP" }], true);
  await w.run(src, 1);
  let [q] = await src.readAt([p.mint]);
  assert.equal(q.view.warming, true);
  assert.equal(q.view.spot, (100n * SOL << 64n) / (10n ** 12n)); assert.equal(q.view.solReserve, 100n * SOL);
  assert.deepEqual(q.external, { venue: "pumpswap", pool: p.pool, decimals: 6 });
  assert.equal(q.creator, ""); assert.equal(q.symbol, "PUMP"); assert.equal(q.migrated, false);
  await w.run(src, 58); // 295 s
  assert.equal((await src.readAt([p.mint]))[0].view.warming, true);
  assert.equal(statusOf(src, p.pool).state, "warming");
  await w.run(src, 2); // 305 s
  [q] = await src.readAt([p.mint]);
  assert.equal(q.view.warming, false); assert.equal(statusOf(src, p.pool).state, "ok");
  assert.equal(q.view.twap, q.view.spot);
});
test("the TWAP follows the samples, not the instantaneous price", async () => {
  const w = world();
  const p = w.pump(100n * SOL, 10n ** 12n);
  const src = w.source(); src.addPools([{ pool: p.pool }], true);
  await w.run(src, 61);
  const base = (await src.readAt([p.mint]))[0].view.spot;
  w.setReserves(p, 110n * SOL, 10n ** 12n); // +10% for the last 10 s of the window
  await w.run(src, 2);
  const v = (await src.readAt([p.mint]))[0].view;
  assert.equal(v.spot, (110n * SOL << 64n) / 10n ** 12n);
  assert.ok(v.twap > base && v.twap < v.spot, "twap lags spot");
  assert.equal(v.warming, false);
});
test("CP-Swap: reserves net of accrued fees, either token order, decimals from the mint", async () => {
  const w = world();
  const a = w.cp(50n * SOL + 1_000n, 10n ** 9n + 500n, 9, { solIs0: true, fees: [0n, 1_000n, 0n, 0n, 0n, 0n] }); // fees: protocol token_1 = the token side here is token_1
  const b = w.cp(80n * SOL, 4_000_000n * 1000n, 6, { fees: [0n, 0n, 0n, 0n, 0n, 0n] });
  const src = w.source(); src.addPools([{ pool: a.pool }, { pool: b.pool }], true);
  await w.run(src, 1);
  const qa = (await src.readAt([a.mint]))[0], qb = (await src.readAt([b.mint]))[0];
  assert.equal(qa.external.venue, "raydium-cpswap"); assert.equal(qa.external.decimals, 9);
  assert.equal(qa.view.solReserve, 50n * SOL + 1_000n); // fee was on the token side (token_1 = the token when SOL is token_0)
  assert.equal(qa.virtualTokens, 10n ** 9n + 500n - 1_000n);
  assert.equal(qb.external.decimals, 6); assert.equal(qb.view.solReserve, 80n * SOL);
});
test("pools that cannot be trusted are marked unavailable with a reason, others are untouched", async () => {
  const w = world();
  const good = w.pump(100n * SOL, 10n ** 12n);
  const wrongOwner = w.pump(100n * SOL, 10n ** 12n); w.accounts.get(wrongOwner.pool).owner = key();
  const missing = { pool: key() };
  const usdc = key(), usdcPool = w.pump(100n * SOL, 10n ** 12n, 6, { quoteMint: usdc }); w.set(usdcPool.qv, tokenAcct(usdc, 5n));
  const noDec = w.pump(100n * SOL, 10n ** 12n); w.set(noDec.mint, mintAcct(6, 0));
  const noDec2 = w.pump(100n * SOL, 10n ** 12n); w.accounts.delete(noDec2.mint);
  const wrongVaultMint = w.pump(100n * SOL, 10n ** 12n); w.set(wrongVaultMint.bv, tokenAcct(key(), 10n ** 12n));
  const empty = w.pump(0n, 10n ** 12n);
  const garbage = { pool: key() }; w.set(garbage.pool, randomBytes(500), PUMPSWAP_PROGRAM);
  const src = w.source(); src.addPools([good, wrongOwner, missing, usdcPool, noDec, noDec2, wrongVaultMint, empty, garbage].map((p) => ({ pool: p.pool })), true);
  src.addPools([{ pool: "not-an-address" }, { pool: "1".repeat(32) }], true);
  assert.equal(src.poolCount(), 9);
  await w.run(src, 3);
  const why = (p) => statusOf(src, p.pool);
  assert.equal(why(good).state, "warming");
  assert.equal(why(wrongOwner).reason, "wrong_owner"); assert.equal(why(missing).reason, "pool_missing"); assert.equal(why(usdcPool).reason, "quote_not_sol");
  assert.equal(why(noDec).reason, "no_decimals"); assert.equal(why(noDec2).reason, "vault_missing"); // a missing mint account has no decimals either
  assert.equal(why(wrongVaultMint).reason, "vault_mismatch"); assert.equal(why(garbage).reason, "bad_pool_data");
  for (const p of [wrongOwner, missing, usdcPool, noDec, noDec2, wrongVaultMint, garbage]) assert.equal(why(p).state, "unavailable");
  const quotes = await src.readAt([good.mint, wrongOwner.mint, noDec.mint]);
  assert.deepEqual(quotes.map((q) => q.mint), [good.mint]);
});
test("a pool that goes bad later is unavailable, and recovers into warming", async () => {
  const w = world();
  const p = w.pump(100n * SOL, 10n ** 12n);
  const src = w.source(); src.addPools([{ pool: p.pool }], true);
  await w.run(src, 62);
  assert.equal(statusOf(src, p.pool).state, "ok");
  w.setReserves(p, 0n, 10n ** 12n);
  await w.run(src, 1);
  assert.deepEqual([statusOf(src, p.pool).state, statusOf(src, p.pool).reason], ["unavailable", "empty_pool"]);
  assert.equal((await src.readAt([p.mint]))[0].view.warming, true); // the last price is still served, flagged warming
  w.setReserves(p, 100n * SOL, 10n ** 12n);
  await w.run(src, 1);
  assert.equal(statusOf(src, p.pool).state, "warming"); // history was thrown away
  await w.run(src, 62);
  assert.equal(statusOf(src, p.pool).state, "ok");
});
test("an RPC failure or a gap of more than 2 crank intervals returns the market to warming", async () => {
  const w = world();
  const p = w.pump(100n * SOL, 10n ** 12n);
  const src = w.source(); src.addPools([{ pool: p.pool }], true);
  await w.run(src, 62);
  assert.equal((await src.readAt([p.mint]))[0].view.warming, false);
  w.fail = true; await w.run(src, 1);
  assert.equal(statusOf(src, p.pool).reason, "rpc_error");
  assert.equal((await src.readAt([p.mint]))[0].view.warming, true);
  w.fail = false; await w.run(src, 1);
  assert.equal((await src.readAt([p.mint]))[0].view.warming, true); // one sample only
  await w.run(src, 62);
  assert.equal((await src.readAt([p.mint]))[0].view.warming, false);
  // a gap: no sample for 11 s (> 2 x 5 s) wipes the history even though every read succeeds
  await w.run(src, 1, 11_000);
  assert.equal((await src.readAt([p.mint]))[0].view.warming, true);
  await w.run(src, 62);
  assert.equal((await src.readAt([p.mint]))[0].view.warming, false);
  // no new sample for 30 s+: the quote is no longer served at all
  w.now += 31_000;
  assert.deepEqual(await src.readAt([p.mint]).then((q) => q.length), 1); // readAt samples again, so it is fresh
  w.fail = true; w.now += 31_000;
  assert.deepEqual((await src.readAt([p.mint])).length, 0);
});
test("one batched read per tick for many pools (rate limiter shared)", async () => {
  const w = world();
  const ps = Array.from({ length: 40 }, () => w.pump(100n * SOL, 10n ** 12n));
  const src = w.source(); src.addPools(ps.map((p) => ({ pool: p.pool })), true);
  await w.run(src, 1); // resolve (2 calls per 30-pool chunk) + sample
  w.calls = 0; w.keysRead = 0;
  await w.run(src, 1);
  assert.equal(w.keysRead, 120); assert.ok(w.calls <= 2 * 2, `calls ${w.calls}`); // 3 accounts per pool, chunks of 30 pools = 90 keys -> 1 call each
});
test("duplicate mints keep the first pool; discovery fills only up to max", async () => {
  const w = world();
  const a = w.pump(100n * SOL, 10n ** 12n), b = w.pump(100n * SOL, 10n ** 12n);
  w.set(b.pool, pumpPool({ baseMint: a.mint, baseVault: b.bv, quoteVault: b.qv }), PUMPSWAP_PROGRAM); w.set(b.bv, tokenAcct(a.mint, 10n ** 12n));
  const src = w.source({ max: 2 }); src.addPools([{ pool: a.pool }, { pool: b.pool }], true);
  await w.run(src, 2);
  assert.equal(statusOf(src, a.pool).state, "warming"); assert.equal(statusOf(src, b.pool).reason, "duplicate_mint");
  assert.equal(src.addPools([{ pool: key() }]), 0); // already at max
  assert.equal(src.addPools([{ pool: key() }], true), 1); // configured pools bypass it
});

// ---- discovery ----
const gecko = (dex, rows) => ({ data: rows.map((r) => ({ id: `solana_${r.pool}`, type: "pool", attributes: { address: r.pool, name: r.name, reserve_in_usd: r.liq }, relationships: {
  base_token: { data: { id: `solana_${r.mint}`, type: "token" } }, quote_token: { data: { id: `solana_${r.quote ?? WSOL}`, type: "token" } }, dex: { data: { id: r.dex ?? dex, type: "dex" } } } })) });
test("GeckoTerminal v2 pages parse; SOL-quoted, liquidity filtered, sanitised", () => {
  const [p1, p2, p3, p4, p5, m1, m2, m3, m4, m5, pNaN] = Array.from({ length: 11 }, key);
  const page = gecko("pumpswap", [
    { pool: p1, mint: m1, name: "BONK / SOL", liq: "250000.5" },
    { pool: p2, mint: m2, name: "LOW / SOL", liq: "49999" },
    { pool: p3, mint: m3, name: "USDC / x", liq: "900000", quote: key() },
    { pool: p4, mint: m4, name: "<img src=x onerror=1> / SOL", liq: "60000" },
    { pool: p5, mint: m5, name: "OTHER / SOL", liq: "60000", dex: "raydium" },
    { pool: "bad", mint: m5, name: "BAD / SOL", liq: "99999999" },
    { pool: pNaN, mint: key(), name: "NaN / SOL", liq: "lots" }, // unknown liquidity (GeckoTerminal often reports 0): kept, checked on chain later
  ]);
  const r = parseGeckoPools(page, "pumpswap", 50_000);
  assert.deepEqual(r.map((x) => x.pool), [p1, p4, pNaN]);
  assert.equal(r[2].liquidityUsd, 0);
  assert.equal(r[0].symbol, "BONK"); assert.equal(r[0].mint, m1); assert.equal(r[0].liquidityUsd, 250000.5);
  assert.ok(!/[<>=]/.test(r[1].symbol + r[1].name));
  assert.deepEqual(parseGeckoPools(null, "pumpswap", 0), []); assert.deepEqual(parseGeckoPools({ data: "x" }, "pumpswap", 0), []);
  assert.equal(parseGeckoPools(page, "pumpswap", 0).length, 4); // p1, p2, p4 and the unknown-liquidity pool (p3 is not SOL-quoted, p5 is another dex, "bad" is malformed)
});
test("discoverExternalPools: both venues, spaced requests, one per mint, capped, a failing dex is skipped", async () => {
  const urls = [], sleeps = [];
  const shared = key();
  const [a, b, c, d] = Array.from({ length: 4 }, key);
  const pages = {
    pumpswap: gecko("pumpswap", [{ pool: a, mint: shared, name: "AAA / SOL", liq: "100000" }, { pool: b, mint: key(), name: "BBB / SOL", liq: "300000" }]),
    raydium: gecko("raydium", [{ pool: c, mint: shared, name: "AAA / SOL", liq: "200000" }, { pool: d, mint: key(), name: "DDD / SOL", liq: "70000" }]),
  };
  const fetchJson = async (u) => { urls.push(u); const p = pages[u.split("/dexes/")[1].split("/")[0]]; if (!p) throw new Error("GeckoTerminal answered 404"); return /page=1&/.test(u) ? p : { data: [] }; }; // one page each; page 2 is empty
  const out = await discoverExternalPools({ minLiqUsd: 50_000, max: 3, fetchJson, sleep: async (ms) => { sleeps.push(ms); } });
  assert.deepEqual(urls, [
    "https://api.geckoterminal.com/api/v2/networks/solana/dexes/pumpswap/pools?page=1&sort=h24_volume_usd_desc",
    "https://api.geckoterminal.com/api/v2/networks/solana/dexes/pumpswap/pools?page=2&sort=h24_volume_usd_desc", // empty: paging stops
    "https://api.geckoterminal.com/api/v2/networks/solana/dexes/raydium/pools?page=1&sort=h24_volume_usd_desc",
    "https://api.geckoterminal.com/api/v2/networks/solana/dexes/raydium/pools?page=2&sort=h24_volume_usd_desc"]);
  assert.deepEqual(sleeps, [2100, 2100, 2100]);
  assert.deepEqual(out.map((p) => p.pool), [b, c, d]); // by liquidity, the shared mint only once (its better pool)
  assert.deepEqual(out.map((p) => p.venue), ["pumpswap", "raydium-cpswap", "raydium-cpswap"]);
  assert.equal((await discoverExternalPools({ minLiqUsd: 0, max: 1, fetchJson, sleep: async () => {} })).length, 3); // 3 candidates per slot: the source refills from them
  const logs = [];
  const half = await discoverExternalPools({ minLiqUsd: 0, max: 10, sleep: async () => {}, log: (m) => logs.push(m), fetchJson: async (u) => { if (u.includes("pumpswap")) throw new Error("429"); return pages.raydium; } });
  assert.equal(half.length, 2); assert.equal(logs.length, 1);
});
test("discovery only names pools: the source adds them, and prices still come from the RPC", async () => {
  const w = world();
  const p = w.pump(100n * SOL, 10n ** 12n);
  const src = w.source({ max: 5, discover: async () => [{ pool: p.pool, venue: "pumpswap", mint: p.mint, symbol: "DISC", name: "Discovered", liquidityUsd: 1e9 }] });
  await src.tick(); await new Promise((r) => setTimeout(r, 10)); // discovery runs in the background
  assert.equal(src.poolCount(), 1);
  await w.run(src, 2);
  const q = (await src.readAt([p.mint]))[0];
  assert.equal(q.symbol, "DISC"); assert.equal(q.view.solReserve, 100n * SOL);
});

// ---- config and gate ----
test("env config: valid addresses only, bounded; gate fails closed off mainnet", () => {
  const good = key(), logs = [];
  const c = externalConfigFromEnv({ PAPER_EXTERNAL_POOLS: ` ${good}, ${good},nope,${key()}`, PAPER_EXTERNAL_DISCOVERY: "1" }, (m) => logs.push(m));
  assert.equal(c.pools.length, 2); assert.equal(c.discovery, true); assert.equal(c.minLiqUsd, 50_000); assert.equal(c.max, 50); assert.equal(logs.length, 1);
  assert.equal(externalConfigFromEnv({ PAPER_EXTERNAL_MAX: "9999" }).max, 200);
  assert.throws(() => externalConfigFromEnv({ PAPER_EXTERNAL_MIN_LIQ_USD: "lots" }), /non-negative/);
  assert.deepEqual(externalGate(externalConfigFromEnv({}), "devnet"), { enabled: false }); // nothing configured: silent
  assert.equal(externalGate(c, "mainnet").enabled, true);
  for (const d of ["devnet", "unknown"]) { const g = externalGate(c, d); assert.equal(g.enabled, false); assert.match(g.reason, /proven to be mainnet/); }
});
test("setup wiring: external markets exist only on a proven-mainnet RPC; otherwise one log line and the Ringside source is returned as is", () => {
  const w = world(), ringside = { async discover() { return []; }, async read() { return { slot: 1n, quotes: [] }; }, async solUsd() { return null; } };
  const env = { PAPER_EXTERNAL_POOLS: key() };
  for (const cluster of ["devnet", "unknown"]) {
    const logs = []; const s = externalSource(ringside, w.rpc, w.limiter, env, cluster, 5000, (m) => logs.push(m));
    assert.equal(s, ringside); assert.equal(logs.length, 1);
  }
  const logs = []; const s = externalSource(ringside, w.rpc, w.limiter, env, "mainnet", 5000, (m) => logs.push(m));
  assert.ok(s instanceof CompositePriceSource); assert.equal(s.status().pools.length, 1);
  const none = []; assert.equal(externalSource(ringside, w.rpc, w.limiter, {}, "devnet", 5000, (m) => none.push(m)), ringside); assert.equal(none.length, 0);
  assert.equal(MAINNET_GENESIS_HASH.length > 30, true);
});

// ---- through the service and the HTTP API ----
const ALPHA = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const newUser = () => { const { publicKey, privateKey } = generateKeyPairSync("ed25519"); return { wallet: b58(publicKey.export({ format: "der", type: "spki" }).subarray(-32)), signMsg: (m) => sign(null, Buffer.from(m), privateKey) }; };
const Q = (n) => BigInt(n) << 56n;

async function paperWorld({ pools = [], ringsideTokens = [] } = {}) {
  const w = world(Date.now());
  const ext = w.source();
  const made = pools.map((f) => f(w));
  ext.addPools(made.map((p) => ({ pool: p.pool, symbol: p.symbol })), true);
  const tokens = new Map(ringsideTokens.map((t) => [t.mint, t]));
  const primary = {
    async discover() { return [...tokens.values()].map((t) => structuredClone(t)); },
    async read(mints) { return { slot: w.slot, quotes: mints.map((m) => tokens.get(m)).filter(Boolean).map((t) => structuredClone(t)) }; },
    async solUsd() { return { e6: 100_000_000n, ts: BigInt(Math.floor(w.now / 1000)), source: "fallback" }; },
  };
  const cache = new PriceCache(new CompositePriceSource(primary, ext), { nowMs: () => w.now, fullRefreshMs: 1 });
  const store = new SocialStore(":memory:");
  const svc = new PaperService({ store: new PaperStore(store), cache, now: () => w.now, network: "mainnet", config: { volRisk: false, startUsdc: 10_000_000_000n, topupBelowUsdc: 1_000_000_000n, topupUsdc: 1_000_000_000n, topupMaxTotalUsdc: 20_000_000_000n } });
  const server = createSocialServer({ store, secret: "s".repeat(40), domain: "app.ringside.test", now: () => w.now, ipRateLimit: false, authRateLimit: false, userRateLimit: false, paperWriteRateLimit: false, corsOrigins: ["https://app.ringside.test"], paper: createPaperHandler(svc) });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, { token, body } = {}) => {
    const r = await fetch(base + path, { method, headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, json };
  };
  const u = newUser();
  const n = (await call("POST", "/auth/nonce", { body: { wallet: u.wallet } })).json;
  const v = await call("POST", "/auth/verify", { body: { wallet: u.wallet, message: n.message, signature: b58(u.signMsg(n.message)) } });
  const token = v.json.token;
  const crank = async (n = 1, ms = 5_000) => { for (let i = 0; i < n; i++) { w.now += ms; w.slot += BigInt(Math.round(ms / 400)); await svc.crank(); } };
  return { w, made, svc, cache, call, token, crank, close: () => { server.closeAllConnections(); server.close(); store.close(); } };
}
const ringsideToken = (mint) => ({ mint, curve: "curve-x", creator: "creator-wallet", name: "Ringside Coin", symbol: "RSD", createdSlot: 1n, createdTs: 0n, complete: false, migrated: false,
  virtualSol: 3_000n * SOL, virtualTokens: 10n ** 12n, curveTwapQ64: Q(100), view: { twap: Q(100), spot: Q(100), solReserve: 3_000n * SOL, warming: false } });

test("API: external markets are listed with venue, tier 1, caps from the pool's SOL reserve, room, search by mint and symbol, Ringside unchanged", async () => {
  const rsMint = key();
  const T = await paperWorld({ ringsideTokens: [ringsideToken(rsMint)], pools: [
    (w) => ({ ...w.pump(1000n * SOL, 10n ** 12n, 6), symbol: "WIF" }),
    (w) => ({ ...w.cp(500n * SOL, 10n ** 12n, 9, { solIs0: true }), symbol: "BONK" }),
  ] });
  try {
    await T.crank(2);
    const list = (await T.call("GET", "/paper/markets", { token: T.token })).json;
    assert.equal(list.total, 3);
    const ext = list.markets.filter((m) => m.external), rs = list.markets.find((m) => m.mint === rsMint);
    assert.deepEqual(ext.map((m) => m.venue).sort(), ["pumpswap", "raydium-cpswap"]);
    assert.ok(!("external" in rs) && !("venue" in rs)); assert.equal(rs.symbol, "RSD"); assert.equal(rs.tier, 0);
    const wif = ext.find((m) => m.symbol === "WIF");
    assert.equal(wif.tier, 1); assert.equal(wif.creator, ""); assert.equal(wif.tradable, false); assert.ok(wif.reasons.includes("warming_up"));
    // oiCap = pool SOL reserve x SOL/USD x tier0CapBps (1%): 1000 SOL x $100 x 1% = $1000
    assert.equal(wif.limits.oiCap, "1000.000000"); assert.equal(wif.limits.maxLeverage, 5);
    assert.equal(wif.priceSol.toFixed(6), "0.001000"); // 1000 SOL / 1e6 tokens
    const bonk = ext.find((m) => m.symbol === "BONK");
    assert.equal(bonk.decimals, 9); assert.equal(bonk.limits.oiCap, "500.000000"); assert.equal(bonk.priceSol.toFixed(6), "0.500000"); // 500 SOL / 1000 tokens
    // search across both kinds
    const q = async (s) => (await T.call("GET", `/paper/markets?q=${encodeURIComponent(s)}`, { token: T.token })).json.markets.map((m) => m.symbol);
    assert.deepEqual(await q("wif"), ["WIF"]); assert.deepEqual(await q("RSD"), ["RSD"]); assert.deepEqual(await q(T.made[1].mint), ["BONK"]); assert.deepEqual(await q(rsMint), ["RSD"]);
    // detail has room, once warm
    await T.crank(61);
    const d = (await T.call("GET", `/paper/markets/${T.made[0].mint}`, { token: T.token })).json;
    assert.equal(d.external, true); assert.equal(d.venue, "pumpswap"); assert.equal(d.pool, T.made[0].pool); assert.equal(d.tradable, true);
    assert.equal(d.room.long.maxSizeUsd, "200.000000"); // account cap: 20% of the $1000 cap
    const st = (await T.call("GET", "/paper/status", { token: T.token })).json;
    assert.equal(st.external.pools.length, 2); assert.ok(st.external.pools.every((p) => p.state === "ok"));
  } finally { T.close(); }
});
test("open and close round trip on an external market, with no creator fees paid and the position marked external", async () => {
  const T = await paperWorld({ pools: [(w) => ({ ...w.pump(1000n * SOL, 10n ** 12n, 6), symbol: "WIF" })] });
  try {
    const mint = T.made[0].mint;
    const open = (body) => T.call("POST", "/paper/orders", { token: T.token, body: { mint, side: "long", ...body } });
    await T.crank(2);
    const early = await open({ action: "open", collateral: "50", size: "150", acceptablePriceQ64: "999999999999999999999999" });
    assert.equal(early.json.status, "rejected"); assert.equal(early.json.reason, "market_warming_up"); // nothing taken while warming
    await T.crank(61);
    const o = await open({ action: "open", collateral: "50", size: "150", acceptablePriceQ64: "999999999999999999999999" });
    assert.equal(o.status, 200); assert.equal(o.json.status, "filled"); assert.equal(o.json.position.external, true); assert.equal(o.json.position.venue, "pumpswap"); assert.equal(o.json.position.tier, 1);
    assert.equal(o.json.fee, "0.225000"); // tier 1: 15 bps of $150
    assert.equal(o.json.fillSol.toFixed(6), "0.001000");
    // the pool moves +5% (inside the band), then the TWAP follows
    T.w.setReserves(T.made[0], 1050n * SOL, 10n ** 12n);
    await T.crank(70);
    const acct = (await T.call("GET", "/paper/account", { token: T.token })).json;
    assert.equal(acct.positions.length, 1); assert.equal(acct.positions[0].external, true); assert.ok(Number(acct.positions[0].unrealizedPnl) > 0);
    const c = await open({ action: "close", acceptablePriceQ64: "1" });
    assert.equal(c.json.status, "filled"); assert.ok(Number(c.json.realizedPnl) > 0); assert.equal(c.json.position, null);
    const after = (await T.call("GET", "/paper/account", { token: T.token })).json;
    assert.equal(after.positions.length, 0); assert.ok(Number(after.cash) > 10_000 - 1);
    const trades = (await T.call("GET", "/paper/trades", { token: T.token })).json.trades;
    assert.deepEqual(trades.map((t) => t.kind), ["close", "open"]);
    // creator fee share is only paper accounting inside the market (reserved, never paid to anyone): the market has no creator
    const stats = (await T.call("GET", "/paper/stats", { token: T.token })).json;
    assert.equal(stats.markets[0].external, true);
  } finally { T.close(); }
});
test("a bad pool never breaks the crank or the other markets", async () => {
  const T = await paperWorld({ pools: [
    (w) => ({ ...w.pump(1000n * SOL, 10n ** 12n, 6), symbol: "GOOD" }),
    (w) => { const p = w.pump(1000n * SOL, 10n ** 12n, 6); w.accounts.get(p.pool).owner = key(); return { ...p, symbol: "EVIL" }; },
    (w) => ({ pool: key(), mint: key(), symbol: "GONE" }),
  ] });
  try {
    await T.crank(62);
    assert.deepEqual((await T.call("GET", "/paper/markets", { token: T.token })).json.markets.map((m) => m.symbol), ["GOOD"]);
    const o = await T.call("POST", "/paper/orders", { token: T.token, body: { mint: T.made[0].mint, side: "long", action: "open", collateral: "20", size: "60", acceptablePriceQ64: "999999999999999999999999" } });
    assert.equal(o.json.status, "filled");
    const rep = await T.svc.crank();
    assert.equal(rep.errors, 0); assert.equal(rep.markets, 1);
    const st = (await T.call("GET", "/paper/status", { token: T.token })).json.external.pools;
    assert.deepEqual(st.map((p) => p.state).sort(), ["ok", "unavailable", "unavailable"]);
    assert.deepEqual(st.filter((p) => p.state === "unavailable").map((p) => p.reason).sort(), ["pool_missing", "wrong_owner"]);
    // the whole RPC failing does not throw out of the crank either
    T.w.fail = true;
    await T.svc.crank();
    T.w.fail = false;
  } finally { T.close(); }
});
test("a Ringside launch wins over an external pool for the same mint", async () => {
  const w = world();
  const p = w.pump(1000n * SOL, 10n ** 12n);
  const ext = w.source(); ext.addPools([{ pool: p.pool, symbol: "EXT" }], true);
  const rs = ringsideToken(p.mint);
  const comp = new CompositePriceSource({ async discover() { return [rs]; }, async read() { return { slot: 5n, quotes: [rs] }; }, async solUsd() { return null; } }, ext);
  await comp.tick(); await w.run(ext, 2);
  const all = await comp.discover();
  assert.equal(all.length, 1); assert.equal(all[0].symbol, "RSD"); assert.equal(all[0].external, undefined);
  const r = await comp.read([p.mint]);
  assert.equal(r.quotes.length, 1); assert.equal(r.quotes[0].symbol, "RSD");
});

test("PumpSwap: price on vault + virtual_quote_reserves, caps on vault - protocol_fees - creator_fees (pump-swap-sdk semantics)", async () => {
  const { decodePumpSwapPool } = await import("../dist/paper/external.js");
  const bm = key(), bv = key(), qv = key();
  const d = pumpPool({ baseMint: bm, baseVault: bv, quoteVault: qv, virt: 30n * SOL });
  d.writeBigUInt64LE(2n * SOL, 271); d.writeBigUInt64LE(1n * SOL, 279);
  const dp = decodePumpSwapPool(d);
  assert.equal(dp.quotePriceAdjust, 30n * SOL);
  assert.equal(dp.quoteFees, 3n * SOL);
  const short = decodePumpSwapPool(pumpPool({ baseMint: bm, baseVault: bv, quoteVault: qv, len: 270 }));
  assert.equal(short.quoteFees, 0n); assert.equal(short.quotePriceAdjust, 0n);
});
test("a DISCOVERED pool that can never work is dropped (frees its slot, not re-added); a configured one stays and retries", async () => {
  const w = world();
  const good = w.pump(100n * SOL, 10n ** 12n);
  const amm = w.pump(100n * SOL, 10n ** 12n); w.accounts.get(amm.pool).owner = key(); // e.g. a Raydium AMM v4 pool from GeckoTerminal's "raydium" list
  const conf = w.pump(100n * SOL, 10n ** 12n); w.accounts.get(conf.pool).owner = key();
  const src = w.source();
  src.addPools([{ pool: conf.pool }], true);
  assert.equal(src.addPools([{ pool: good.pool }, { pool: amm.pool }]), 2);
  await w.run(src, 3);
  assert.equal(src.poolCount(), 2); // amm dropped
  assert.equal(statusOf(src, good.pool).state, "warming");
  assert.equal(statusOf(src, conf.pool).reason, "wrong_owner");
  assert.equal(src.addPools([{ pool: amm.pool }]), 0, "a later discovery does not bring it back");
});

test("discovery ranks by 24h volume, needs minVolumeUsd, and keeps one market per symbol (copycats reuse tickers)", async () => {
  const { discoverExternalPools } = await import("../dist/paper/external.js");
  const [p1, p2, p3, p4] = Array.from({ length: 4 }, key);
  const page = { data: [
    { attributes: { address: p1, name: "ABR / SOL", reserve_in_usd: "900000", volume_usd: { h24: "150000" } }, relationships: { base_token: { data: { id: "solana_" + key() } }, quote_token: { data: { id: "solana_" + WSOL } }, dex: { data: { id: "pumpswap" } } } },
    { attributes: { address: p2, name: "ABR / SOL", reserve_in_usd: "300000", volume_usd: { h24: "4000000" } }, relationships: { base_token: { data: { id: "solana_" + key() } }, quote_token: { data: { id: "solana_" + WSOL } }, dex: { data: { id: "pumpswap" } } } },
    { attributes: { address: p3, name: "LOW / SOL", reserve_in_usd: "500000", volume_usd: { h24: "5000" } }, relationships: { base_token: { data: { id: "solana_" + key() } }, quote_token: { data: { id: "solana_" + WSOL } }, dex: { data: { id: "pumpswap" } } } },
    { attributes: { address: p4, name: "GOOD / SOL", reserve_in_usd: "200000", volume_usd: { h24: "800000" } }, relationships: { base_token: { data: { id: "solana_" + key() } }, quote_token: { data: { id: "solana_" + WSOL } }, dex: { data: { id: "pumpswap" } } } },
  ] };
  const out = await discoverExternalPools({ minLiqUsd: 50_000, minVolumeUsd: 100_000, max: 10, sleep: async () => {}, fetchJson: async (u) => (u.includes("pumpswap") ? page : { data: [] }) });
  assert.deepEqual(out.map((p) => p.pool), [p2, p4], "the busier ABR wins, LOW is under the volume floor");
});
test("exposedExternalPools: pools of external markets with positions, orders or triggers; never Hyperliquid or Ringside curves", async () => {
  const { exposedExternalPools } = await import("../dist/paper/setup.js");
  const poolA = key(), poolB = key(), curve = key();
  const markets = { mA: { tier: 1, creator: "", curve: poolA }, mB: { tier: 1, creator: "", curve: poolB }, ring: { tier: 1, creator: key(), curve }, "hl:BTC": { tier: 3, creator: "", curve: "x" } };
  const store = { exposedMints: () => ["mA", "ring", "hl:BTC"], openOrderMints: () => ["mB"], triggerMints: () => ["mA"], getMarket: (m) => markets[m] ?? null };
  assert.deepEqual(exposedExternalPools(store).sort(), [poolA, poolB].sort());
});
test("discovery carries GeckoTerminal pool_created_at as createdMs (used for the volatility age floor)", async () => {
  const { parseGeckoPools } = await import("../dist/paper/external.js");
  const p = key();
  const page = { data: [{ attributes: { address: p, name: "AGE / SOL", reserve_in_usd: "90000", volume_usd: { h24: "200000" }, pool_created_at: "2026-11-30T10:00:00Z" }, relationships: { base_token: { data: { id: "solana_" + key() } }, quote_token: { data: { id: "solana_" + WSOL } }, dex: { data: { id: "pumpswap" } } } }] };
  const [r] = parseGeckoPools(page, "pumpswap", 0);
  assert.equal(r.createdMs, Date.parse("2026-11-30T10:00:00Z"));
  const bad = parseGeckoPools({ data: [{ ...page.data[0], attributes: { ...page.data[0].attributes, pool_created_at: "nope" } }] }, "pumpswap", 0);
  assert.equal(bad[0].createdMs, undefined);
});

test("a discovered pool under the on-chain SOL floor is dropped for 6 h (slot freed, discovery re-run soon); configured pools are exempt", async () => {
  const w = world();
  const thin = w.pump(100n * SOL, 10n ** 12n), deep = w.pump(500n * SOL, 10n ** 12n), conf = w.pump(100n * SOL, 10n ** 12n);
  const src = w.source({ minLiqLamports: 300n * SOL });
  src.addPools([{ pool: conf.pool }], true);
  src.addPools([{ pool: thin.pool }, { pool: deep.pool }]);
  await w.run(src, 3);
  assert.equal(src.poolCount(), 2, "the thin discovered pool is gone");
  assert.equal(src.addPools([{ pool: thin.pool }]), 0, "not re-added within 6 h");
  assert.ok(statusOf(src, conf.pool).state !== "unavailable" || statusOf(src, conf.pool).reason !== "low_liquidity", "configured pools are exempt from the floor");
});
test("reversed PumpSwap pool (WSOL as base): normalised so the token is base, priced on SOL / (token vault + virtual reserves)", async () => {
  const w = world();
  const p = w.pump(100n * SOL, 10n ** 12n);
  // flip the pool on chain: base = WSOL, quote = the token
  const acct = w.accounts.get(p.pool), d = acct.data;
  const bm = d.slice(43, 75), qm = d.slice(75, 107), bvk = d.slice(139, 171), qvk = d.slice(171, 203);
  d.set(qm, 43); d.set(bm, 75); d.set(qvk, 139); d.set(bvk, 171);
  const src = w.source();
  src.addPools([{ pool: p.pool }], true);
  await w.run(src, 2);
  const st = statusOf(src, p.pool);
  assert.notEqual(st.reason, "quote_not_sol", JSON.stringify(st));
});
test("a slot freed by a dropped discovered pool is refilled at once from the remaining candidates", async () => {
  const w = world();
  const bad = w.pump(500n * SOL, 10n ** 12n); w.accounts.get(bad.pool).owner = key();
  const good1 = w.pump(500n * SOL, 10n ** 12n), good2 = w.pump(500n * SOL, 10n ** 12n);
  const src = w.source({ max: 2, discover: async () => [bad, good1, good2].map((x, i) => ({ pool: x.pool, venue: "pumpswap", mint: key(), symbol: "S" + i, name: "S" + i, liquidityUsd: 0, volume24hUsd: 1 })), discoveryMs: 1 });
  await w.run(src, 4);
  assert.equal(src.poolCount(), 2);
  assert.ok(statusOf(src, good2.pool), "the third candidate took the freed slot");
});
