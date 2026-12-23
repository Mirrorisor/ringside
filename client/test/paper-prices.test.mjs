// Paper price sources: curve TWAP, Raydium pool view, Pyth account, the RPC source (fake RPC) and the cache. No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";
import { PriceCache, RpcPriceSource, SOL_USD_FEED_ID, SPONSORED_SOL_USD, b58, curveTwapQ64, decodeCurveFull, initialPriceQ64, poolView, readSolUsd } from "../dist/paper/prices.js";
import { decodeCurve, orderMints, WSOL_MINT, launchPoolAddress, canonicalPoolAddress, poolAccounts } from "../dist/graduation.js";
import { poolTwapX32 } from "../dist/perps/pool.js";

// ---- Pyth: the live devnet account from lib.rs oracle_tests ----
const LIVE = "IvEjY51+9M1gMUcENA3t3zcf1CRyFI8kjp0abRpesqw6zYt/1dayQwHvDYtv2izrpB2hXUCV0do5Kg0vjtDGx7wPTPrIwoC1beSQlZkBAAAA6KlZAAAAAAD4////SU8GawAAAABITwZrAAAAAIhIKZsBAAAAAHpOAAAAAAAePlofAAAAAAA=";
const PUBLISHED = 1_795_575_625n;
const live = () => new Uint8Array(Buffer.from(LIVE, "base64"));
test("readSolUsd parses the live Pyth account like pyth::read_sol_usd", () => {
  assert.deepEqual(readSolUsd(live(), PUBLISHED + 10n), { e6: 68_716_833n, ts: PUBLISHED });
  assert.ok(readSolUsd(live(), PUBLISHED + 90n), "a late sponsored push still counts");
  assert.equal(readSolUsd(live(), PUBLISHED + 121n), null, "stale");
  assert.ok(readSolUsd(live(), PUBLISHED + 500n, 600n), "unless the caller allows older prices");
  const f = live(); f[41] ^= 1; assert.equal(readSolUsd(f, PUBLISHED), null, "other feed");
  const p = live(); p[40] = 0; assert.equal(readSolUsd(p, PUBLISHED), null, "partial verification");
  const wide = live(); new DataView(wide.buffer).setBigUint64(81, 200_000_000n, true); assert.equal(readSolUsd(wide, PUBLISHED), null, "confidence 3%");
  const z = live(); z[0] = 0; assert.equal(readSolUsd(z, PUBLISHED), null, "not a PriceUpdateV2");
  assert.equal(readSolUsd(live().subarray(0, 100), PUBLISHED), null);
});
test("the Pyth constants match client/src/pyth.ts", () => {
  const src = readFileSync(new URL("../src/pyth.ts", import.meta.url), "utf8");
  assert.ok(src.includes(`SOL_USD_FEED_ID = "${SOL_USD_FEED_ID}"`));
  assert.ok(src.includes(`new PublicKey("${SPONSORED_SOL_USD}")`));
});

// ---- curve ----
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const i64 = (n) => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(n)); return b; };
const u128 = (n) => { const b = Buffer.alloc(16); b.writeBigUInt64LE(BigInt(n) & ((1n << 64n) - 1n)); b.writeBigUInt64LE(BigInt(n) >> 64n, 8); return b; };
const str = (s) => Buffer.concat([Buffer.from(new Uint32Array([s.length]).buffer), Buffer.from(s)]);
const pk = (n) => new PublicKey(Buffer.alloc(32, n)).toBase58();
function curveBytes(o = {}) {
  const c = { vSol: 30_000_000_000n, vTok: 1_073_000_000_000_000n, realSol: 5n, complete: false, migrated: false, createdSlot: 1_000n, createdTs: 1_700_000_000n, cumulative: 0n, last: 1n << 60n, lastSlot: 5_000n, obs: [], locked: 424_242n, ...o };
  const obs = Buffer.alloc(32 * 24);
  c.obs.forEach((x, i) => { u64(x[0]).copy(obs, i * 24); u128(x[1]).copy(obs, i * 24 + 8); });
  return new Uint8Array(Buffer.concat([
    Buffer.alloc(8, 7), Buffer.alloc(32, 1), Buffer.alloc(32, 2), str("Name"), str("SYM"), str("https://u"),
    u64(c.vSol), u64(c.vTok), u64(c.realSol), u64(0), u64(0), u64(0), i64(0),
    Buffer.from([c.complete ? 1 : 0, c.migrated ? 1 : 0]), u64(c.createdSlot), i64(c.createdTs), u128(c.cumulative), u128(c.last), u64(c.lastSlot),
    obs, Buffer.from([c.obs.length ? c.obs.length - 1 : 0, c.obs.length, 255]), u64(c.locked),
  ]));
}
test("decodeCurveFull agrees with graduation.decodeCurve and reads the TWAP fields", () => {
  const d = curveBytes({ obs: [[1_000n, 0n], [1_025n, 100n]], cumulative: 777n, migrated: true });
  const a = decodeCurve("k", d), b = decodeCurveFull("k", d);
  assert.equal(b.mint, a.mint); assert.equal(b.virtualSol, a.virtualSol); assert.equal(b.virtualTokens, a.virtualTokens); assert.equal(b.createdTs, a.createdTs); assert.equal(b.migrated, true);
  assert.equal(b.creator, pk(2)); assert.equal(b.name, "Name"); assert.equal(b.symbol, "SYM");
  assert.equal(b.createdSlot, 1_000n); assert.equal(b.priceCumulative, 777n); assert.equal(b.lastPriceQ64, 1n << 60n); assert.equal(b.lastSlot, 5_000n);
  assert.equal(b.obsCount, 2); assert.deepEqual(b.observations[1], { slot: 1_025n, cumulative: 100n });
});
test("curveTwapQ64 mirrors Curve::twap_q64: newest observation at least a window old, else the oldest; spot with no history", () => {
  const P = 1n << 60n;
  // constant price P since slot 1000: cumulative at slot s is P * (s - 1000)
  const mk = (obsSlots, last = 5_000n) => decodeCurveFull("k", curveBytes({ last: P, lastSlot: last, cumulative: P * (last - 1000n), obs: obsSlots.map((s) => [s, P * (s - 1000n)]) }));
  assert.equal(curveTwapQ64(mk([1_000n, 1_025n, 2_000n, 4_200n, 4_900n]), 5_000n), P); // start = 4_200 (<= 5000-750)
  assert.equal(curveTwapQ64(mk([1_000n, 4_900n]), 5_000n), P);                          // start = 1000
  assert.equal(curveTwapQ64(mk([4_900n, 4_950n]), 5_000n), P);                          // none old enough: the oldest
  assert.equal(curveTwapQ64(mk([]), 5_000n), P);                                        // no observations: last price
  assert.equal(curveTwapQ64(mk([4_900n]), 4_900n), P);                                  // now <= start slot: last price
  // a pump held for 100 of 750 slots: P for 650 slots then 2P for 100: the TWAP is the time-weighted mean, not the spot
  const base = P * 4_250n; // cumulative at 4250 with price P since 1000
  const c = decodeCurveFull("k", curveBytes({ last: 2n * P, lastSlot: 4_900n, cumulative: base + P * 650n, obs: [[4_250n, base]] }));
  assert.equal(curveTwapQ64(c, 5_000n), (base + P * 650n + 2n * P * 100n - base) / 750n);
  assert.ok(curveTwapQ64(c, 5_000n) < 2n * P && curveTwapQ64(c, 5_000n) > P);
  // the accumulator wraps like the program's wrapping arithmetic
  const wrap = decodeCurveFull("k", curveBytes({ last: P, lastSlot: 5_000n, cumulative: 5n, obs: [[4_000n, (1n << 128n) - P * 1_000n + 5n - P * 0n]] }));
  assert.equal(curveTwapQ64(wrap, 5_000n), (P * 1_000n + 0n) / 1_000n);
});
test("initialPriceQ64 is the curve's launch price on each network", () => {
  assert.equal(initialPriceQ64("mainnet"), (30_000_000_000n << 64n) / 1_073_000_000_000_000n);
  assert.equal(initialPriceQ64("devnet"), (500_000_000n << 64n) / 1_073_000_000_000_000n);
});

// ---- pool view (lib.rs pool_view, with the oracle_tests observation builder) ----
function observations(steps) {
  const d = Buffer.alloc(8 + 1 + 2 + 32 + 100 * 40 + 32);
  d[8] = 1; let cum = 0n;
  steps.forEach(([t], i) => {
    if (i > 0) cum += steps[i - 1][1] * BigInt(t - steps[i - 1][0]);
    const o = 43 + i * 40;
    d.writeBigUInt64LE(BigInt(t), o); d.writeBigUInt64LE(cum & ((1n << 64n) - 1n), o + 8); d.writeBigUInt64LE(cum >> 64n, o + 16);
    d.writeBigUInt64LE(cum & ((1n << 64n) - 1n), o + 24); d.writeBigUInt64LE(cum >> 64n, o + 32);
  });
  d.writeUInt16LE(steps.length - 1, 9);
  return new Uint8Array(d);
}
const poolState = (fees = {}) => { const d = Buffer.alloc(637); for (const [o, v] of Object.entries(fees)) d.writeBigUInt64LE(BigInt(v), Number(o)); return new Uint8Array(d); };
const MINT = pk(9);
const tokenIs0 = orderMints(MINT, WSOL_MINT)[0] === MINT;
test("poolView: fresh TWAP, stale TWAP flagged warming, no history uses the warm price; vault balances are net of pool fees; never the live price", () => {
  const steps = [...Array(20).keys()].map((k) => [1_000 + k * 60, 100n]);
  const obs = observations(steps); // newest observation at 2140
  const warm = 7n << 64n;
  const v = poolView(MINT, poolState(), obs, 1_000_000n, 500n, warm, 2_200n);
  assert.deepEqual([v.twap, v.warming, v.solReserve], [100n << 32n, false, 500n]);
  assert.equal(v.spot, ((500n << 32n) / 1_000_000n) << 32n);
  // newest observation more than 300 s old: the last TWAP over real observations, but warming (no new opens)
  const stale = poolView(MINT, poolState(), obs, 1_000_000n, 500n, warm, 2_140n + 301n);
  assert.deepEqual([stale.twap, stale.warming], [100n << 32n, true]);
  // too little history
  const short = poolView(MINT, poolState(), observations([[1_000, 100n], [1_050, 100n]]), 1_000_000n, 500n, warm, 1_060n);
  assert.deepEqual([short.twap, short.warming], [warm, true]);
  assert.equal(poolView(MINT, poolState(), new Uint8Array(10), 1_000_000n, 500n, warm, 2_200n).warming, true);
  // accrued protocol + fund + creator fees (offsets 341/357/397, token0 then token1) are not liquidity
  const f = tokenIs0 ? { 341: 10, 357: 20, 397: 30 } : { 349: 10, 365: 20, 405: 30 }; // the token's own fees
  const g = tokenIs0 ? { 349: 5, 365: 5, 405: 5 } : { 341: 5, 357: 5, 397: 5 };      // the SOL side's fees
  const net = poolView(MINT, poolState({ ...f, ...g }), obs, 1_000_060n, 515n, warm, 2_200n);
  assert.equal(net.solReserve, 500n);
  assert.equal(net.spot, ((500n << 32n) / 1_000_000n) << 32n);
  // an empty side is not a pool (BadPool)
  assert.equal(poolView(MINT, poolState(), obs, 0n, 500n, warm, 2_200n), null);
  assert.equal(poolView(MINT, poolState().subarray(0, 100), obs, 1n, 1n, warm, 2_200n), null);
  // consistent with perps/pool.ts
  assert.equal(poolTwapX32(obs, tokenIs0, 2_200n), 100n);
});

// ---- RpcPriceSource with a fake RPC ----
function fakeRpc(o = {}) {
  const r = { slot: 100_000n, calls: [], accounts: new Map(), curves: [], ...o };
  r.api = {
    async getSlot() { r.calls.push(["slot", Date.now()]); return r.slot; },
    async getCurves() { r.calls.push(["curves", Date.now()]); return r.curves; },
    async getMultiple(keys) { r.calls.push(["multi", Date.now(), keys.length]); return keys.map((k) => r.accounts.get(k) ?? null); },
  };
  return r;
}
test("RpcPriceSource: Tier 0 view from the curve; discovery is cached and reads are rate limited", async () => {
  const P = 1n << 60n;
  const data = curveBytes({ last: P, lastSlot: 99_900n, cumulative: P * 98_900n, obs: [[1_000n, 0n], [99_000n, P * 98_000n]], createdSlot: 1_000n });
  const key = pk(30);
  const rpc = fakeRpc({ curves: [{ key, data }] });
  rpc.accounts.set(key, data);
  let t = 1_800_000_000_000;
  const src = new RpcPriceSource({ rpc: rpc.api, nowMs: () => t, maxRps: 100, discoveryMs: 60_000 });
  const list = await src.discover();
  assert.equal(list.length, 1); assert.equal(list[0].symbol, "SYM"); assert.equal(list[0].creator, pk(2));
  const { slot, quotes } = await src.read([pk(1)]); // the curve's mint is pk(1)
  assert.equal(slot, 100_000n);
  assert.equal(quotes.length, 1);
  const q = quotes[0];
  assert.equal(q.view.spot, P); assert.equal(q.view.twap, P); assert.equal(q.view.solReserve, 30_000_000_000n); assert.equal(q.view.warming, false);
  assert.equal(q.curveTwapQ64, P);
  await src.read([pk(1)]); await src.read([pk(1)]);
  assert.equal(rpc.calls.filter((c) => c[0] === "curves").length, 1, "the program-account scan is reused");
  assert.deepEqual(await src.read(["unknown"]), { slot: 100_000n, quotes: [] });
  t += 61_000;
  await src.discover();
  assert.equal(rpc.calls.filter((c) => c[0] === "curves").length, 2);
});
test("RpcPriceSource spaces RPC calls by 1000 / maxRps", async () => {
  const data = curveBytes(); const key = pk(30);
  const rpc = fakeRpc({ curves: [{ key, data }] }); rpc.accounts.set(key, data);
  const src = new RpcPriceSource({ rpc: rpc.api, maxRps: 20 }); // 50 ms apart
  await Promise.all([src.read([pk(1)]), src.read([pk(1)]), src.read([pk(1)])]);
  const ts = rpc.calls.map((c) => c[1]);
  for (let i = 1; i < ts.length; i++) assert.ok(ts[i] - ts[i - 1] >= 40, `gap ${ts[i] - ts[i - 1]} ms`);
});
test("RpcPriceSource: a migrated curve is priced from its pool (launch PDA first, canonical as the fallback)", async () => {
  const mintBytes = Buffer.alloc(32, 1), mint = new PublicKey(mintBytes).toBase58(); // pk(1)
  const data = curveBytes({ complete: true, migrated: true, vSol: 80_000_000_000n, vTok: 200_000_000_000_000n });
  const key = pk(30);
  const steps = [...Array(20).keys()].map((k) => [1_700_000_000 + k * 60, 100n]);
  const now = 1_700_000_000 + 19 * 60 + 30;
  for (const which of ["launch", "canonical"]) {
    const rpc = fakeRpc({ curves: [{ key, data }] }); rpc.accounts.set(key, data);
    const addr = which === "launch" ? await launchPoolAddress(mint) : await canonicalPoolAddress(mint);
    const p = await poolAccounts(mint, addr);
    const tok = (n) => { const d = Buffer.alloc(165); d.writeBigUInt64LE(n, 64); return new Uint8Array(d); };
    rpc.accounts.set(p.pool, poolState()); rpc.accounts.set(p.observation, observations(steps)); rpc.accounts.set(p.tokenVault, tok(2_000_000n)); rpc.accounts.set(p.solVault, tok(900n));
    const src = new RpcPriceSource({ rpc: rpc.api, nowMs: () => now * 1000, maxRps: 1000 });
    const { quotes } = await src.read([mint]);
    assert.equal(quotes[0].migrated, true, which);
    assert.equal(quotes[0].view.solReserve, 900n, `${which}: pool SOL, not the curve's`);
    assert.equal(quotes[0].view.warming, false); assert.equal(quotes[0].view.twap, 100n << 32n);
  }
  // no pool account at all: priced at the curve's final price, warming
  const rpc = fakeRpc({ curves: [{ key, data }] }); rpc.accounts.set(key, data);
  const src = new RpcPriceSource({ rpc: rpc.api, maxRps: 1000 });
  const { quotes } = await src.read([mint]);
  assert.equal(quotes[0].view.warming, true);
  assert.equal(quotes[0].view.twap, (80_000_000_000n << 64n) / 200_000_000_000_000n);
});
test("SOL/USD: Pyth account, then Hermes, then the configured fallback, else none", async () => {
  const now = Number(PUBLISHED) + 5;
  const mk = (accounts, o = {}) => { const rpc = fakeRpc(); for (const [k, v] of accounts) rpc.accounts.set(k, v); return new RpcPriceSource({ rpc: rpc.api, nowMs: () => now * 1000, maxRps: 1000, ...o }); };
  assert.deepEqual(await mk([[SPONSORED_SOL_USD, live()]]).solUsd(), { e6: 68_716_833n, ts: PUBLISHED, source: "pyth" });
  const hermes = async () => ({ e6: 70_000_000n, ts: BigInt(now) - 10n });
  assert.deepEqual(await mk([], { fetchHermes: hermes }).solUsd(), { e6: 70_000_000n, ts: BigInt(now) - 10n, source: "hermes" });
  const staleHermes = async () => ({ e6: 70_000_000n, ts: BigInt(now) - 500n });
  assert.equal((await mk([], { fetchHermes: staleHermes, fallbackSolUsd: 55.5 }).solUsd()).source, "fallback");
  assert.deepEqual(await mk([], { fallbackSolUsd: 55.5 }).solUsd(), { e6: 55_500_000n, ts: BigInt(now), source: "fallback" });
  assert.equal(await mk([]).solUsd(), null);
  // a stale Pyth account is not used
  assert.equal((await new RpcPriceSource({ rpc: fakeRpc({ accounts: new Map([[SPONSORED_SOL_USD, live()]]) }).api, nowMs: () => (now + 1000) * 1000, fallbackSolUsd: 10, maxRps: 1000 }).solUsd()).source, "fallback");
});

// ---- cache ----
test("PriceCache: TTL, one shared read for concurrent callers, stale quotes refused, full refresh on schedule", async () => {
  let t = 1_000_000, reads = 0, fail = false, discovered = 0;
  const q = (mint, n) => ({ mint, curve: "c", creator: "x", name: "n", symbol: "S", createdSlot: 0n, createdTs: 0n, complete: false, migrated: false, virtualSol: 1n, virtualTokens: 1n, view: { twap: BigInt(n), spot: BigInt(n), solReserve: 1n, warming: false }, curveTwapQ64: BigInt(n) });
  let price = 1;
  const src = {
    async discover() { discovered++; return [q("A", price), q("B", price)]; },
    async read(mints) { reads++; if (fail) throw new Error("down"); await new Promise((r) => setTimeout(r, 5)); return { slot: 10n, quotes: mints.filter((m) => m !== "Z").map((m) => q(m, price)) }; },
    async solUsd() { return { e6: 100_000_000n, ts: 1n, source: "fallback" }; },
  };
  const c = new PriceCache(src, { nowMs: () => t, ttlMs: 4_000, maxStaleMs: 30_000, fullRefreshMs: 60_000 });
  await c.refresh([]);
  assert.equal(discovered, 1); assert.equal(c.list().length, 2);
  assert.equal(reads, 1, "one batch read for the whole list");
  await c.refresh(["A"]); // not due for a full refresh: only the watched market is read
  assert.equal(discovered, 1); assert.equal(reads, 2);
  const r0 = reads;
  assert.equal((await c.fresh("A")).quote.view.twap, 1n); assert.equal(reads, r0, "within the TTL: no read");
  t += 5_000; price = 2;
  const [x, y] = await Promise.all([c.fresh("A"), c.fresh("A")]);
  assert.equal(reads, r0 + 1, "concurrent callers share one read"); assert.equal(x.quote.view.twap, 2n); assert.equal(y.quote.view.twap, 2n);
  // a failing RPC serves the cached quote until it is too old
  fail = true; t += 5_000;
  assert.ok(await c.fresh("A"), "10 s old: still servable");
  t += 40_000;
  assert.equal(await c.fresh("A"), null, "too old to trade on");
  assert.equal(await c.fresh("Z"), null);
  fail = false; t += 61_000;
  await c.refresh([]); assert.equal(discovered, 2, "the list is re-read on schedule");
  assert.equal((await c.solUsd()).source, "fallback");
});
test("b58 round trips with the web3.js encoding", () => {
  const k = new PublicKey(Buffer.from(Array.from({ length: 32 }, (_, i) => i * 7 % 256)));
  assert.equal(b58(new Uint8Array(k.toBytes())), k.toBase58());
  assert.equal(b58(new Uint8Array(32)), "11111111111111111111111111111111");
});
test("PriceCache: full list refresh every 30 s for the first 10 min after start, then at fullRefreshMs", async () => {
  const { PriceCache } = await import("../dist/paper/prices.js");
  let t = 1_000_000, discovers = 0;
  const src = { discover: async () => { discovers++; return []; }, read: async () => ({ slot: 1n, quotes: [] }), solUsd: async () => null };
  const c = new PriceCache(src, { nowMs: () => t, fullRefreshMs: 300_000 });
  await c.refresh(); assert.equal(discovers, 1);
  t += 15_000; await c.refresh(); assert.equal(discovers, 1);
  t += 15_000; await c.refresh(); assert.equal(discovers, 2, "30 s later, still in the startup window");
  t += 600_000; await c.refresh(); assert.equal(discovers, 3);
  t += 60_000; await c.refresh(); assert.equal(discovers, 3, "after the window: back to fullRefreshMs");
  t += 240_000; await c.refresh(); assert.equal(discovers, 4);
});

test("decodeCurveFull reads the opening state, and an account from before it as none", () => {
  const before = decodeCurveFull("k", curveBytes());
  assert.equal(before.opening, undefined);
  const tail = (status, opened, out) => Buffer.concat([u64(300), u64(1), u64(2), u64(3), u64(out), u64(5), u64(opened), u64(0), Buffer.from([status])]);
  const of = (...a) => decodeCurveFull("k", new Uint8Array(Buffer.concat([Buffer.from(curveBytes()), tail(...a)]))).opening;
  assert.equal(of(0, 0, 0), undefined, "launched without a window");
  assert.deepEqual(of(1, 0, 0), { crossed: false });
  assert.deepEqual(of(2, 1_234n, 9n), { crossed: true, openedSlot: 1_234n, batchTokensOut: 9n });
});
