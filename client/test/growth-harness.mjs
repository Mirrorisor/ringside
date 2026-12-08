// Harness for the growth tests (invites, daily challenge): a social server with the growth hook, a real SQLite store, trade rows written directly
// (no price source). Sessions are verified against the real clock, so only the growth module's own clock (`clock.ms`) is scripted.
import assert from "node:assert/strict";
import { createSocialServer } from "../dist/social/server.js";
import { SocialStore } from "../dist/social/store.js";
import { PaperStore } from "../dist/paper/store.js";
import { createGrowth } from "../dist/growth/routes.js";
import { newUser, b58 } from "./paper-harness.mjs";
export { newUser, b58, SocialStore, PaperStore, createGrowth };

export const SECRET = "g".repeat(40), DOMAIN = "app.ringside.test";
/** Gives `wallet` a public profile when it has none (the opt-in a real user makes on the Privacy card). */
export function optIn(social, wallet) {
  if (!social.database.prepare("SELECT 1 FROM profiles WHERE wallet = ?").get(wallet)) social.putProfile({ wallet, displayName: "", bio: "", avatarUrl: null, public: true, allowCopy: false, hideFromLeaderboard: false });
}
export const USD = (n) => BigInt(Math.round(n * 1e6));
/**
 * Inserts one trade-log row; amounts in USD numbers. Closing rows by default. Profiles are private by default (docs/privacy.md) and the public
 * growth boards list only opted-in wallets, so a trader without a profile is given a public one here (the rankings are what these tests check);
 * a test that wants a private trader sets that profile itself, before or after.
 */
export function trade(ps, { ts, wallet, mint = "hl:BTC", kind = "close", side = 0, size = 100, collateral = 100, pnl = 0, basis = collateral }) {
  optIn(ps.social, wallet);
  return ps.addTrade({ ts, wallet, mint, kind, side, sizeUsd: USD(size), collateral: USD(collateral), px: 1n, mark: 1n, fee: 0n, payout: USD(basis + pnl), pnl: USD(pnl), basis: USD(basis) });
}
export async function growthServer(o = {}) {
  const store = new SocialStore(":memory:");
  const ps = new PaperStore(store); // creates the paper tables
  const clock = { ms: o.nowMs ?? Date.now() };
  // A fixed clock only when the test sets one: the server stamps first_seen with the real clock, so a frozen growth clock could read a claim as
  // happening before the sign-in whenever a run crossed a second boundary (a 1-in-10 flake).
  const growth = createGrowth({ store, secret: SECRET, domain: DOMAIN, now: () => (o.nowMs === undefined ? Date.now() : clock.ms), ...o.growth });
  const server = createSocialServer({
    store, secret: SECRET, domain: DOMAIN, ipRateLimit: false, authRateLimit: false, userRateLimit: false, paperWriteRateLimit: false,
    trustProxy: true, growth, paper: o.disabled ? undefined : async (c) => c.send(404, { paper: true, error: { code: "not_found", message: "Not found." } }),
    corsOrigins: ["https://app.ringside.test"],
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, { token, body, ip } = {}) => {
    const r = await fetch(base + path, { method, headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...(ip ? { "x-forwarded-for": ip } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, json };
  };
  const login = async (u = newUser(), { ip = "198.51.100.7", ref } = {}) => {
    const n = (await call("POST", "/auth/nonce", { body: { wallet: u.wallet }, ip })).json;
    const v = await call("POST", "/auth/verify", { ip, body: { wallet: u.wallet, message: n.message, signature: b58(u.signMsg(n.message)), ...(ref !== undefined ? { ref } : {}) } });
    assert.equal(v.status, 200);
    return { ...u, token: v.json.token };
  };
  return { store, ps, growth, clock, server, call, login, base, db: store.database, close: () => { server.closeAllConnections(); server.close(); store.close(); } };
}
