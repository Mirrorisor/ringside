// Shared harness for the paper tests that need the HTTP server: temp DB, scripted price source, no network. (paper-api.test.mjs keeps its own copy.)
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { createSocialServer } from "../dist/social/server.js";
import { SocialStore } from "../dist/social/store.js";
import { PaperStore } from "../dist/paper/store.js";
import { PaperService, usd, parseUsdc } from "../dist/paper/service.js";
import { createPaperHandler } from "../dist/paper/routes.js";
// These tests were written for $10,000 accounts; pin those sizes so they do not depend on the production default ($500).
export const LEGACY = { startUsdc: 10_000_000_000n, topupUsdc: 1_000_000_000n, topupBelowUsdc: 1_000_000_000n, topupMaxTotalUsdc: 20_000_000_000n, volRisk: false };
import { PriceCache } from "../dist/paper/prices.js";

const SECRET = "s".repeat(40), DOMAIN = "app.ringside.test";
const ALPHA = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function b58(bytes) { let n = 0n; for (const b of bytes) n = n * 256n + BigInt(b); let s = ""; while (n > 0n) { s = ALPHA[Number(n % 58n)] + s; n /= 58n; } for (const b of bytes) { if (b === 0) s = "1" + s; else break; } return s; }
export function newUser() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { wallet: b58(publicKey.export({ format: "der", type: "spki" }).subarray(-32)), signMsg: (m) => sign(null, Buffer.from(m), privateKey) };
}
export const Q = (n) => BigInt(n) << 56n;
export const USD = (n) => BigInt(Math.round(n * 1e6));
export const T0 = Date.now(); // ms (sessions are verified against the real clock)

/** A scripted price source: tokens whose views the test moves by hand. */
export function fakeSource(now) {
  const f = { slot: 100_000n, sol: { e6: 100_000_000n, source: "fallback" }, tokens: new Map(), reads: 0, failReads: false };
  f.add = (mint, o = {}) => {
    const t = { mint, curve: `curve-${mint.slice(0, 6)}`, creator: "creator-wallet", name: o.name ?? "Token", symbol: o.symbol ?? "TKN", createdSlot: 1n, createdTs: 0n, complete: false, migrated: false,
      virtualSol: 3_000n * 1_000_000_000n, virtualTokens: 1_000_000_000_000n, curveTwapQ64: Q(100), ...o,
      view: { twap: Q(100), spot: Q(100), solReserve: 3_000n * 1_000_000_000n, warming: false, ...(o.view ?? {}) } };
    f.tokens.set(mint, t); return t;
  };
  f.price = (mint, twap, spot = twap, extra = {}) => { const t = f.tokens.get(mint); t.view = { ...t.view, twap, spot, ...extra }; t.curveTwapQ64 = twap; };
  f.source = {
    async discover() { return [...f.tokens.values()].map((t) => structuredClone(t)); },
    async read(mints) { f.reads++; if (f.failReads) throw new Error("rpc down"); return { slot: f.slot, quotes: mints.map((m) => f.tokens.get(m)).filter(Boolean).map((t) => structuredClone(t)) }; },
    async solUsd() { return f.sol ? { e6: f.sol.e6, ts: BigInt(Math.floor(now() / 1000)), source: f.sol.source } : null; },
  };
  return f;
}

export async function setup(o = {}) {
  let t = T0;
  const now = () => t;
  const store = o.store ?? new SocialStore(o.dbPath ?? ":memory:");
  const fake = fakeSource(now);
  const mint = newUser().wallet;
  fake.add(mint, { symbol: "ABC" });
  const cache = new PriceCache(o.wrapSource ? o.wrapSource(fake.source, now) : fake.source, { nowMs: now, ttlMs: o.ttlMs ?? 4_000, maxStaleMs: o.maxStaleMs ?? 30_000, fullRefreshMs: 1 });
  const svc = new PaperService({ store: new PaperStore(store), cache, now, network: "devnet", config: { ...LEGACY, leaderboardMinTrades: 1, ...o.config } });
  await cache.refresh([]);
  const server = createSocialServer({
    store, secret: SECRET, domain: DOMAIN, now,
    ipRateLimit: false, authRateLimit: false, userRateLimit: o.userRateLimit ?? false, paperWriteRateLimit: o.paperWriteRateLimit ?? false,
    corsOrigins: ["https://app.ringside.test"], paper: o.disabled ? undefined : createPaperHandler(svc),
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, { token, body, headers } = {}) => {
    const r = await fetch(base + path, { method, headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, headers: r.headers };
  };
  const login = async (u = newUser()) => {
    const n = (await call("POST", "/auth/nonce", { body: { wallet: u.wallet } })).json;
    const v = await call("POST", "/auth/verify", { body: { wallet: u.wallet, message: n.message, signature: b58(u.signMsg(n.message)) } });
    assert.equal(v.status, 200);
    return { ...u, token: v.json.token };
  };
  const w = {
    store, server, fake, svc, cache, mint, call, login, base,
    advance: (ms, slots = BigInt(Math.round(ms / 400))) => { t += ms; fake.slot += slots; },
    now,
    order: (u, body) => call("POST", "/paper/orders", { token: u.token, body: { mint, ...body } }),
    close: () => { server.closeAllConnections(); server.close(); store.close(); },
  };
  return w;
}
export const code = (r) => r.json?.error?.code;
export const long = (collateral, size, extra = {}) => ({ side: "long", action: "open", collateral, size, referencePriceQ64: Q(100).toString(), slippageBps: 100, ...extra });
export const short = (collateral, size, extra = {}) => ({ side: "short", action: "open", collateral, size, referencePriceQ64: Q(100).toString(), slippageBps: 100, ...extra });
export { PaperService, PaperStore, SocialStore, PriceCache, createPaperHandler, createSocialServer };
