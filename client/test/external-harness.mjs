// Shared builders for the external-market tests: hand-built pool / vault / mint accounts, a fake RPC world, GeckoTerminal page fixtures and a full
// service + HTTP stack over them. No network.
import { createHash, randomBytes, generateKeyPairSync, sign } from "node:crypto";
import {
  decodePubkey, ExternalPriceSource, CompositePriceSource, PUMPSWAP_PROGRAM, RAYDIUM_CPMM_MAINNET, WSOL, PUMPSWAP_POOL_DISC, CPSWAP_POOL_DISC,
  RAYDIUM_AMM_V4_PROGRAM, METEORA_DAMM_V2_PROGRAM, METEORA_DLMM_PROGRAM,
} from "../dist/paper/external.js";
import { DAMM_V2_POOL_DISC, DLMM_LBPAIR_DISC } from "../dist/paper/venues.js";
import { MarketResolver } from "../dist/paper/resolve.js";
import { PriceCache, RateLimiter, b58 } from "../dist/paper/prices.js";
import { PaperService } from "../dist/paper/service.js";
import { PaperStore } from "../dist/paper/store.js";
import { createPaperHandler } from "../dist/paper/routes.js";
import { createSocialServer } from "../dist/social/server.js";
import { SocialStore } from "../dist/social/store.js";
export { createHash, WSOL };

export const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const key = () => { const b = randomBytes(32); b[0] = 1 + (b[0] % 200); return b58(b); };
export const raw = (k) => Buffer.from(decodePubkey(k));
export const SOL = 1_000_000_000n;

// ---- account builders ----
export function pumpPool({ baseMint, quoteMint = WSOL, baseVault, quoteVault, virt = 0n, len = 300, disc = PUMPSWAP_POOL_DISC }) {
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
export function cpPool({ mint0, mint1, vault0, vault1, dec0 = 6, dec1 = 9, status = 0, fees = [0n, 0n, 0n, 0n, 0n, 0n] }) {
  const d = Buffer.alloc(413);
  Buffer.from(CPSWAP_POOL_DISC).copy(d, 0);
  raw(key()).copy(d, 8); raw(key()).copy(d, 40);
  raw(vault0).copy(d, 72); raw(vault1).copy(d, 104); raw(key()).copy(d, 136); raw(mint0).copy(d, 168); raw(mint1).copy(d, 200);
  d[329] = status; d[330] = 9; d[331] = dec0; d[332] = dec1;
  // protocol0 @341 protocol1 @349 fund0 @357 fund1 @365 creator0 @397 creator1 @405
  [341, 349, 357, 365, 397, 405].forEach((o, i) => d.writeBigUInt64LE(fees[i], o));
  return d;
}
export const tokenAcct = (mint, amount, state = 1) => { const d = Buffer.alloc(165); raw(mint).copy(d, 0); raw(key()).copy(d, 32); d.writeBigUInt64LE(amount, 64); d[108] = state; return d; };
export const mintAcct = (decimals, init = 1) => { const d = Buffer.alloc(82); d[44] = decimals; d[45] = init; return d; };

/** Raydium AMM v4 `liquidityStateV4Layout` (752 bytes): status @0, decimals @32/@40, need_take_pnl @192/@200, vaults @336/@368, mints @400/@432. */
export function ammPool({ baseMint, quoteMint, baseVault, quoteVault, status = 6, baseDec = 6, quoteDec = 9, basePnl = 0n, quotePnl = 0n }) {
  const d = Buffer.alloc(752);
  d.writeBigUInt64LE(BigInt(status), 0); d.writeBigUInt64LE(BigInt(baseDec), 32); d.writeBigUInt64LE(BigInt(quoteDec), 40);
  d.writeBigUInt64LE(basePnl, 192); d.writeBigUInt64LE(quotePnl, 200);
  raw(baseVault).copy(d, 336); raw(quoteVault).copy(d, 368); raw(baseMint).copy(d, 400); raw(quoteMint).copy(d, 432); raw(key()).copy(d, 464);
  return d;
}
const w128 = (b, off, v) => { b.writeBigUInt64LE(BigInt(v) & ((1n << 64n) - 1n), off); b.writeBigUInt64LE(BigInt(v) >> 64n, off + 8); };
/** Meteora DAMM v2 `Pool` (1112 bytes, cp-amm-sdk 1.5.1 IDL offsets). */
export function dammPool({ aMint, bMint, aVault, bVault, sqrt = 1n << 64n, protA = 0n, protB = 0n, mode = 0, status = 0, amtA = 0n, amtB = 0n, layout = 1, len = 1112 }) {
  const d = Buffer.alloc(len);
  Buffer.from(DAMM_V2_POOL_DISC).copy(d, 0);
  raw(aMint).copy(d, 168); raw(bMint).copy(d, 200); raw(aVault).copy(d, 232); raw(bVault).copy(d, 264);
  d.writeBigUInt64LE(protA, 392); d.writeBigUInt64LE(protB, 400); w128(d, 456, sqrt);
  d[481] = status; d[484] = mode; d.writeBigUInt64LE(amtA, 680); d.writeBigUInt64LE(amtB, 688); d[696] = layout;
  return d;
}
/** Meteora DLMM `LbPair` (904 bytes, dlmm 1.9.14 IDL offsets). */
export function dlmmPool({ xMint, yMint, xVault, yVault, active = 0, step = 25, status = 0, protX = 0n, protY = 0n, len = 904 }) {
  const d = Buffer.alloc(len);
  Buffer.from(DLMM_LBPAIR_DISC).copy(d, 0);
  d.writeInt32LE(active, 76); d.writeUInt16LE(step, 80); d[82] = status;
  raw(xMint).copy(d, 88); raw(yMint).copy(d, 120); raw(xVault).copy(d, 152); raw(yVault).copy(d, 184);
  d.writeBigUInt64LE(protX, 216); d.writeBigUInt64LE(protY, 224);
  return d;
}

/** A fake RPC over a map of accounts. */
export function world(startMs = 1_000_000_000) {
  const w = { now: startMs, slot: 1_000_000n, accounts: new Map(), largest: new Map(), fail: false, calls: 0, keysRead: 0 };
  w.set = (k, data, owner = TOKEN) => w.accounts.set(k, { data: new Uint8Array(data), owner });
  w.rpc = {
    async getSlot() { return w.slot; },
    async getCurves() { return []; },
    async getMultiple(keys) { return keys.map((k) => w.accounts.get(k)?.data ?? null); },
    /** The largest token accounts a test registered with `w.largest.set(mint, [{ address, amount }])`; none registered = the chain cannot say (empty). */
    async getTokenLargestAccounts(mint) { if (w.fail) throw new Error("rpc down"); return w.largest.get(mint) ?? []; },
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
  /** A Raydium AMM v4 pool; `solIsBase` puts WSOL in the coin slot. */
  w.amm = (sol, tokens, dec = 6, { solIsBase = false, status = 6, basePnl = 0n, quotePnl = 0n } = {}) => {
    const p = { pool: key(), mint: key(), bv: key(), qv: key() };
    const o = solIsBase ? { baseMint: WSOL, quoteMint: p.mint, baseVault: p.qv, quoteVault: p.bv, baseDec: 9, quoteDec: dec } : { baseMint: p.mint, quoteMint: WSOL, baseVault: p.bv, quoteVault: p.qv, baseDec: dec, quoteDec: 9 };
    w.set(p.pool, ammPool({ ...o, status, basePnl, quotePnl }), RAYDIUM_AMM_V4_PROGRAM);
    w.set(p.bv, tokenAcct(p.mint, tokens)); w.set(p.qv, tokenAcct(WSOL, sol)); w.set(p.mint, mintAcct(dec));
    return p;
  };
  /** A DAMM v2 pool: `sqrt` is Q64.64 (B raw per A raw = sqrt^2 / 2^128). */
  w.damm = (sol, tokens, dec = 6, { solIsA = false, sqrt = 1n << 64n, ...o } = {}) => {
    const p = { pool: key(), mint: key(), bv: key(), qv: key() };
    const m = solIsA ? { aMint: WSOL, bMint: p.mint, aVault: p.qv, bVault: p.bv } : { aMint: p.mint, bMint: WSOL, aVault: p.bv, bVault: p.qv };
    w.set(p.pool, dammPool({ ...m, sqrt, ...o }), METEORA_DAMM_V2_PROGRAM);
    w.set(p.bv, tokenAcct(p.mint, tokens)); w.set(p.qv, tokenAcct(WSOL, sol)); w.set(p.mint, mintAcct(dec));
    return p;
  };
  w.dlmm = (sol, tokens, dec = 6, { solIsX = false, active = 0, step = 25, ...o } = {}) => {
    const p = { pool: key(), mint: key(), bv: key(), qv: key() };
    const m = solIsX ? { xMint: WSOL, yMint: p.mint, xVault: p.qv, yVault: p.bv } : { xMint: p.mint, yMint: WSOL, xVault: p.bv, yVault: p.qv };
    w.set(p.pool, dlmmPool({ ...m, active, step, ...o }), METEORA_DLMM_PROGRAM);
    w.set(p.bv, tokenAcct(p.mint, tokens)); w.set(p.qv, tokenAcct(WSOL, sol)); w.set(p.mint, mintAcct(dec));
    return p;
  };
  w.setReserves = (p, sol, tokens) => { w.set(p.bv, tokenAcct(p.mint, tokens)); w.set(p.qv, tokenAcct(WSOL, sol)); };
  w.source = (o = {}) => new ExternalPriceSource({ rpc: w.rpc, limiter: w.limiter, nowMs: () => w.now, crankMs: 5_000, ...o });
  /** Advances the clock `n` crank intervals, ticking the source each time. */
  w.run = async (src, n, ms = 5_000) => { for (let i = 0; i < n; i++) { w.now += ms; w.slot += BigInt(Math.round(ms / 400)); await src.tick(); } };
  return w;
}
export const statusOf = (src, pool) => src.status().pools.find((p) => p.pool === pool);

export const gecko = (dex, rows) => ({ data: rows.map((r) => ({ id: `solana_${r.pool}`, type: "pool", attributes: { address: r.pool, name: r.name, reserve_in_usd: r.liq }, relationships: {
  base_token: { data: { id: `solana_${r.mint}`, type: "token" } }, quote_token: { data: { id: `solana_${r.quote ?? WSOL}`, type: "token" } }, dex: { data: { id: r.dex ?? dex, type: "dex" } } } })) });

export const ALPHA = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export const newUser = () => { const { publicKey, privateKey } = generateKeyPairSync("ed25519"); return { wallet: b58(publicKey.export({ format: "der", type: "spki" }).subarray(-32)), signMsg: (m) => sign(null, Buffer.from(m), privateKey) }; };
export const Q = (n) => BigInt(n) << 56n;

export async function paperWorld({ pools = [], ringsideTokens = [], extOpts = {}, resolve = null, svcOpts = {}, serverOpts = {} } = {}) {
  const w = world(Date.now());
  const store = new SocialStore(":memory:");
  const pstore = new PaperStore(store);
  const exposure = () => [...pstore.exposedMints(), ...pstore.openOrderMints(), ...pstore.triggerMints()];
  const ext = w.source({ exposure, ...extOpts });
  const resolver = resolve ? new MarketResolver({ ext, nowMs: () => w.now, sleep: async () => {}, ...resolve }) : undefined;
  const made = pools.map((f) => f(w));
  ext.addPools(made.map((p) => ({ pool: p.pool, symbol: p.symbol })), true);
  const tokens = new Map(ringsideTokens.map((t) => [t.mint, t]));
  const primary = {
    async discover() { return [...tokens.values()].map((t) => structuredClone(t)); },
    async read(mints) { return { slot: w.slot, quotes: mints.map((m) => tokens.get(m)).filter(Boolean).map((t) => structuredClone(t)) }; },
    async solUsd() { return { e6: 100_000_000n, ts: BigInt(Math.floor(w.now / 1000)), source: "fallback" }; },
  };
  const cache = new PriceCache(new CompositePriceSource(primary, ext), { nowMs: () => w.now, fullRefreshMs: 1 });
  const svc = new PaperService({ store: pstore, cache, now: () => w.now, network: "mainnet", resolver, onTrade: (m) => ext.touch(m), ...svcOpts, config: { volRisk: false, startUsdc: 10_000_000_000n, topupBelowUsdc: 1_000_000_000n, topupUsdc: 1_000_000_000n, topupMaxTotalUsdc: 20_000_000_000n } });
  const server = createSocialServer({ store, secret: "s".repeat(40), domain: "app.ringside.test", now: () => w.now, ipRateLimit: false, authRateLimit: false, userRateLimit: false, paperWriteRateLimit: false, corsOrigins: ["https://app.ringside.test"], paper: createPaperHandler(svc), ...serverOpts });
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
  return { w, made, svc, cache, ext, resolver, pstore, store, call, token, crank, close: () => { server.closeAllConnections(); server.close(); store.close(); } };
}
export const ringsideToken = (mint) => ({ mint, curve: "curve-x", creator: "creator-wallet", name: "Ringside Coin", symbol: "RSD", createdSlot: 1n, createdTs: 0n, complete: false, migrated: false,
  virtualSol: 3_000n * SOL, virtualTokens: 10n ** 12n, curveTwapQ64: Q(100), view: { twap: Q(100), spot: Q(100), solReserve: 3_000n * SOL, warming: false } });
