// ZK social features: PnL toggle, verified public positions (reveal), thesis posts. Loopback only, fake chain, no network.
// Run: npx tsc --outDir dist && node --test test/social-zk.test.mjs
import { newOpening } from "../dist/zk/opening.js";
import { poseidonBls12381 } from "../dist/zk/poseidon-ref.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createSocialServer } from "../dist/social/server.js";
import { SocialStore } from "../dist/social/store.js";
import { commitment } from "../dist/zk/commit.js";
import { FIELD_P } from "../dist/zk/field.js";

const SECRET = "s".repeat(40);
const VK_PROGRAM = "11111111111111111111111111111111", VK_CLUSTER = "devnet";
const DOMAIN = "app.ringside.test";
const Q = 2n ** 64n;
const ALPHA = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58(bytes) {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let s = "";
  while (n > 0n) { s = ALPHA[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b === 0) s = "1" + s; else break; }
  return s;
}
function newUser() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return { wallet: b58(raw), signMsg: (m) => sign(null, Buffer.from(m), privateKey) };
}
const newAccount = () => newUser().wallet; // any 32-byte base58 key stands in for an account address
const be32 = (x) => Uint8Array.from(Buffer.from(x.toString(16).padStart(64, "0"), "hex"));
const revealMsg = (account, owner) => `Ringside reveal v1\naccount: ${account}\nowner: ${owner}\nposition: public`;

// A position's opening (the secrets) and what the chain holds for it.
const POS_SECRET = 123456789012345678901234567890n;
const SALT = 987654321098765432109876543210n;
const N = 297_000_000n;

async function setup(opts = {}) {
  const t = Date.now();
  let clock = t;
  const chain = new Map(); // account -> view
  const fetchLog = [];
  const store = new SocialStore(":memory:");
  const server = createSocialServer({
    store, secret: SECRET, domain: DOMAIN, now: () => clock,
    ipRateLimit: false, authRateLimit: false, userRateLimit: false,
    zk: opts.noZk ? undefined : { programId: opts.programId ?? VK_PROGRAM, cluster: VK_CLUSTER, fetchZkMarket: opts.fetchZkMarket, markets: opts.markets ?? new Map([["MarketKey1", "SOL"]]), fetchZkAccount: async (a) => { fetchLog.push(a); if (opts.fetchThrows) throw new Error("rpc exploded"); return chain.get(a) ?? null; } },
    ...opts.server,
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, { token, body } = {}) => {
    const r = await fetch(base + path, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text };
  };
  const login = async (u = newUser()) => {
    const n = (await call("POST", "/auth/nonce", { body: { wallet: u.wallet } })).json;
    const v = await call("POST", "/auth/verify", { body: { wallet: u.wallet, message: n.message, signature: b58(u.signMsg(n.message)) } });
    assert.equal(v.status, 200);
    return { ...u, token: v.json.token };
  };
  /** Puts an account on the fake chain, owned by `owner`, committed to (POS_SECRET, side, N, SALT). */
  const putAccount = async (owner, o = {}) => {
    const account = newAccount();
    const cm = await commitment(o.posSecret ?? POS_SECRET, o.side ?? 0, o.N ?? N, o.salt ?? SALT);
    chain.set(account, {
      owner: owner.wallet, market: "MarketKey1", coin: "SOL", commitment: be32(cm), entryQ64: 100n * Q, collateral: 99_000_000n, tierIndex: 0,
      status: "open", closeMarkQ64: 0n, markQ64: 110n * Q, createdSlot: 40n, ...o.view,
    });
    return account;
  };
  const revealBody = (account, signer, o = {}) => ({
    account, posSecret: String(o.posSecret ?? POS_SECRET), side: o.side ?? 0, N: String(o.N ?? N), salt: String(o.salt ?? SALT),
    signature: b58(signer.signMsg(o.message ?? revealMsg(account, signer.wallet))),
  });
  /** Logs a user in and makes one position of theirs public (so they may post theses). */
  const publicUser = async () => {
    const u = await login();
    const account = await putAccount(u);
    assert.equal((await call("POST", "/zk/reveal", { token: u.token, body: revealBody(account, u) })).status, 200);
    return { ...u, account };
  };
  return { store, chain, fetchLog, setNow: (v) => { clock = v; }, t, call, login, publicUser, putAccount, revealBody, close: () => { server.closeAllConnections(); server.close(); store.close(); } };
}
const code = (r) => r.json?.error?.code;

test("reveal with a matching opening is accepted and listed", async () => {
  const s = await setup();
  try {
    const u = await s.login();
    const account = await s.putAccount(u);
    const r = await s.call("POST", "/zk/reveal", { token: u.token, body: s.revealBody(account, u) });
    assert.equal(r.status, 200, r.text);
    const feed = await s.call("GET", "/zk/public?market=SOL");
    assert.equal(feed.status, 200);
    assert.equal(feed.json.positions.length, 1);
    const p = feed.json.positions[0];
    assert.equal(p.account, account);
    assert.equal(p.owner, u.wallet);
    assert.equal(p.side, 0);
    assert.equal(p.N, "297000000");
    assert.equal(p.tier, 0);
    assert.equal(p.entryQ64, String(100n * Q));
    // live PnL from the public mark: long, N x (110/100 - 1) = +10% of 297 USDC
    assert.equal(p.livePnl, "29700000");
    // nothing secret is ever stored or returned
    assert.ok(!feed.text.includes(String(POS_SECRET)) && !feed.text.includes(String(SALT)));
    assert.ok(!JSON.stringify([...s.store.database.prepare("SELECT * FROM zk_positions").all()]).includes(String(POS_SECRET)));
    // other markets do not list it
    assert.equal((await s.call("GET", "/zk/public?market=BTC")).json.positions.length, 0);
  } finally { s.close(); }
});

test("an outdated position shows no PnL it will never be paid; a finished one keeps what it was paid", async () => {
  const s = await setup();
  try {
    const u = await s.login();
    const account = await s.putAccount(u);
    assert.equal((await s.call("POST", "/zk/reveal", { token: u.token, body: s.revealBody(account, u) })).status, 200);
    let t = 0;
    const row = async (status) => {
      Object.assign(s.chain.get(account), { status, outdated: true, closeMarkQ64: 110n * Q });
      s.setNow(Date.UTC(2026, 11, 20) + (t += 60_000)); // past the view cache
      return (await s.call("GET", "/zk/public")).json.positions[0];
    };
    for (const status of ["pendingOpen", "open", "pendingClose", "closed", "forfeited"]) {
      const p = await row(status);
      assert.deepEqual([p.status, p.livePnl, p.closedPnl], [status, undefined, undefined], status);
    }
    const done = await row("done"); // the owner's setting decides, as before
    assert.deepEqual([done.status, done.pnlHidden], ["done", true]);
  } finally { s.close(); }
});

test("a short position's live PnL has the opposite sign", async () => {
  const s = await setup();
  try {
    const u = await s.login();
    const account = await s.putAccount(u, { side: 1 });
    assert.equal((await s.call("POST", "/zk/reveal", { token: u.token, body: s.revealBody(account, u, { side: 1 }) })).status, 200);
    assert.equal((await s.call("GET", "/zk/public")).json.positions[0].livePnl, "-29700000");
  } finally { s.close(); }
});

test("reveal signed by another wallet is rejected", async () => {
  const s = await setup();
  try {
    const owner = await s.login(), thief = await s.login();
    const account = await s.putAccount(owner);
    // thief signs the message that names the true owner: signature does not verify for the owner
    let r = await s.call("POST", "/zk/reveal", { token: owner.token, body: s.revealBody(account, thief, { message: revealMsg(account, owner.wallet) }) });
    assert.ok(r.status >= 400 && r.status < 500, r.text);
    // thief signs for itself and submits in its own session: not the on-chain owner
    r = await s.call("POST", "/zk/reveal", { token: thief.token, body: s.revealBody(account, thief) });
    assert.ok(r.status >= 400 && r.status < 500, r.text);
    // the owner's valid signature and opening submitted from another wallet's session: rejected too
    r = await s.call("POST", "/zk/reveal", { token: thief.token, body: s.revealBody(account, owner) });
    assert.ok(r.status >= 400 && r.status < 500, r.text);
    assert.equal((await s.call("GET", "/zk/public")).json.positions.length, 0);
  } finally { s.close(); }
});

test("reveal for account A signed with a message naming account B is rejected", async () => {
  const s = await setup();
  try {
    const u = await s.login();
    const a = await s.putAccount(u), b = await s.putAccount(u);
    const r = await s.call("POST", "/zk/reveal", { token: u.token, body: s.revealBody(a, u, { message: revealMsg(b, u.wallet) }) });
    assert.ok(r.status >= 400 && r.status < 500, r.text);
    assert.equal((await s.call("GET", "/zk/public")).json.positions.length, 0);
    // and a message naming a different owner is not accepted either
    const other = newUser();
    const r2 = await s.call("POST", "/zk/reveal", { token: u.token, body: s.revealBody(a, u, { message: revealMsg(a, other.wallet) }) });
    assert.ok(r2.status >= 400 && r2.status < 500, r2.text);
  } finally { s.close(); }
});

test("reveal with side flipped (or any other part of the opening altered) is rejected", async () => {
  const s = await setup();
  try {
    const u = await s.login();
    const account = await s.putAccount(u, { side: 0 });
    for (const o of [{ side: 1 }, { N: N + 1n }, { salt: SALT + 1n }, { posSecret: POS_SECRET + 1n }]) {
      const r = await s.call("POST", "/zk/reveal", { token: u.token, body: s.revealBody(account, u, o) });
      assert.equal(r.status, 400, r.text);
      assert.equal(code(r), "opening_mismatch");
    }
    assert.equal((await s.call("GET", "/zk/public")).json.positions.length, 0);
  } finally { s.close(); }
});

test("unknown account, unfilled account, bad shapes and no session are rejected", async () => {
  const s = await setup();
  try {
    const u = await s.login();
    const ghost = newAccount();
    assert.equal((await s.call("POST", "/zk/reveal", { token: u.token, body: s.revealBody(ghost, u) })).status, 404);
    const pending = await s.putAccount(u, { view: { status: "pendingOpen", entryQ64: 0n } });
    assert.equal((await s.call("POST", "/zk/reveal", { token: u.token, body: s.revealBody(pending, u) })).status, 409);
    const account = await s.putAccount(u);
    const good = s.revealBody(account, u);
    assert.equal((await s.call("POST", "/zk/reveal", { body: good })).status, 401);
    for (const patch of [{ account: "nope" }, { posSecret: "abc" }, { posSecret: "-1" }, { posSecret: String(FIELD_P) }, { salt: "1.5" }, { N: "0" }, { N: String(2n ** 64n) },
      { side: 2 }, { side: "0" }, { signature: "short" }, { posSecret: undefined }, { extra: 1 }]) {
      const r = await s.call("POST", "/zk/reveal", { token: u.token, body: { ...good, ...patch } });
      assert.equal(r.status, 400, `${JSON.stringify(patch)} -> ${r.text}`);
    }
    assert.equal((await s.call("POST", "/zk/reveal", { token: u.token, body: "{not json" })).status, 400);
    assert.equal((await s.call("GET", "/zk/public")).json.positions.length, 0);
  } finally { s.close(); }
});

test("a replayed reveal is idempotent: same answer, one stored position", async () => {
  const s = await setup();
  try {
    const u = await s.login();
    const account = await s.putAccount(u);
    const body = s.revealBody(account, u);
    const r1 = await s.call("POST", "/zk/reveal", { token: u.token, body });
    const r2 = await s.call("POST", "/zk/reveal", { token: u.token, body });
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.deepEqual(r2.json, r1.json);
    assert.equal(s.store.database.prepare("SELECT COUNT(*) AS n FROM zk_positions").get().n, 1);
    assert.equal((await s.call("GET", "/zk/public")).json.positions.length, 1);
  } finally { s.close(); }
});

test("reveal is permanent: no delete route, and the table refuses deletes", async () => {
  const s = await setup();
  try {
    const u = await s.login();
    const account = await s.putAccount(u);
    await s.call("POST", "/zk/reveal", { token: u.token, body: s.revealBody(account, u) });
    for (const path of ["/zk/reveal", `/zk/reveal/${account}`, `/zk/positions/${account}`]) {
      for (const method of ["DELETE", "PUT", "PATCH"]) {
        const r = await s.call(method, path, { token: u.token });
        assert.ok([404, 405].includes(r.status), `${method} ${path} -> ${r.status}`);
      }
    }
    assert.throws(() => s.store.database.prepare("DELETE FROM zk_positions").run());
    assert.equal((await s.call("GET", "/zk/public")).json.positions.length, 1);
  } finally { s.close(); }
});

test("thesis over 500 characters is rejected (counted by code points)", async () => {
  const s = await setup();
  try {
    const u = await s.publicUser();
    const post = (text, extra = {}) => s.call("POST", "/zk/thesis", { token: u.token, body: { coin: "SOL", text, ...extra } });
    assert.equal((await post("a".repeat(500))).status, 200);
    assert.equal(code(await post("a".repeat(501))), "invalid_thesis");
    assert.equal((await post("\u{1F680}".repeat(500))).status, 200, "500 astral characters are 500 characters (1000 UTF-16 units)");
    assert.equal(code(await post("\u{1F680}".repeat(501))), "invalid_thesis");
    assert.equal(code(await post("   ")), "invalid_thesis");
    assert.equal(code(await post(5)), "invalid_thesis");
    for (const bad of [{ target: 0 }, { target: -1 }, { target: "150" }, { target: Infinity }, { invalidation: 0 }, { invalidation: null }, { target: 1e15 }]) {
      assert.equal((await post("ok", bad)).status, 400, JSON.stringify(bad));
    }
    assert.equal((await post("ok", { target: 150.5, invalidation: 90 })).status, 200);
    assert.equal((await s.call("POST", "/zk/thesis", { token: u.token, body: { coin: "sol!", text: "x" } })).status, 400);
    assert.equal((await s.call("POST", "/zk/thesis", { body: { coin: "SOL", text: "x" } })).status, 401);
  } finally { s.close(); }
});

test("thesis naming an unrevealed account is rejected; a revealed one of the same wallet is accepted", async () => {
  const s = await setup();
  try {
    const u = await s.login(), v = await s.login();
    const mine = await s.putAccount(u), theirs = await s.putAccount(v), ghost = newAccount();
    const post = (who, account) => s.call("POST", "/zk/thesis", { token: who.token, body: { coin: "SOL", text: "long thesis", account } });
    assert.equal(code(await post(u, mine)), "account_not_public", "on chain but not revealed");
    assert.equal(code(await post(u, ghost)), "account_not_public");
    await s.call("POST", "/zk/reveal", { token: u.token, body: s.revealBody(mine, u) });
    await s.call("POST", "/zk/reveal", { token: v.token, body: s.revealBody(theirs, v) });
    assert.equal((await post(u, mine)).status, 200);
    assert.equal(code(await post(u, theirs)), "account_not_public", "someone else's revealed position is not yours to cite");
    assert.equal(code(await s.call("POST", "/zk/thesis", { token: u.token, body: { coin: "BTC", text: "x", account: mine } })), "unknown_market", "BTC is not listed here");
    const feed = (await s.call("GET", "/zk/public?market=SOL")).json;
    assert.equal(feed.theses.length, 1);
    assert.equal(feed.theses[0].wallet, u.wallet);
    assert.equal(feed.theses[0].account, mine);
  } finally { s.close(); }
});

test("theses list newest first and filter by market", async () => {
  const s = await setup({ markets: new Map([["MarketKey1", "SOL"], ["MarketKey2", "BTC"]]) });
  try {
    const u = await s.publicUser();
    for (const [coin, text] of [["SOL", "one"], ["BTC", "two"], ["SOL", "three"]]) await s.call("POST", "/zk/thesis", { token: u.token, body: { coin, text } });
    assert.deepEqual((await s.call("GET", "/zk/public?market=SOL")).json.theses.map((t) => t.text), ["three", "one"]);
    assert.deepEqual((await s.call("GET", "/zk/public")).json.theses.map((t) => t.text), ["three", "two", "one"]);
  } finally { s.close(); }
});

test("showPnl false hides closed PnL; true shows it", async () => {
  const s = await setup();
  try {
    const u = await s.login();
    const account = await s.putAccount(u);
    await s.call("POST", "/zk/reveal", { token: u.token, body: s.revealBody(account, u) });
    assert.deepEqual((await s.call("GET", "/zk/prefs", { token: u.token })).json, { showPnl: false }, "off by default");
    // the position closes at 120 (entry 100, long): +20% of N
    s.chain.get(account).status = "closed";
    s.chain.get(account).closeMarkQ64 = 120n * Q;
    let p = (await s.call("GET", "/zk/public?market=SOL")).json.positions[0];
    assert.equal(p.status, "closed");
    assert.ok(!("closedPnl" in p) && !("livePnl" in p), `hidden: ${JSON.stringify(p)}`);
    assert.equal(p.pnlHidden, true);
    assert.equal((await s.call("POST", "/zk/prefs", { token: u.token, body: { showPnl: true } })).status, 200);
    p = (await s.call("GET", "/zk/public?market=SOL")).json.positions[0];
    assert.equal(p.closedPnl, "59400000");
    assert.equal(p.pnlHidden, false);
    assert.equal((await s.call("POST", "/zk/prefs", { token: u.token, body: { showPnl: false } })).status, 200);
    assert.ok(!("closedPnl" in (await s.call("GET", "/zk/public?market=SOL")).json.positions[0]));
    // bad values
    for (const body of [{ showPnl: "true" }, { showPnl: 1 }, {}, { showPnl: true, extra: 1 }]) assert.equal((await s.call("POST", "/zk/prefs", { token: u.token, body })).status, 400);
    assert.equal((await s.call("POST", "/zk/prefs", { body: { showPnl: true } })).status, 401);
  } finally { s.close(); }
});

test("without the zk dependency the routes do not exist; a failing chain gives a generic 502", async () => {
  const off = await setup({ noZk: true });
  try {
    const u = await off.login();
    assert.equal((await off.call("GET", "/zk/public")).status, 404);
    assert.equal((await off.call("POST", "/zk/prefs", { token: u.token, body: { showPnl: true } })).status, 404);
  } finally { off.close(); }
  const s = await setup({ fetchThrows: true });
  try {
    const u = await s.login();
    const r = await s.call("POST", "/zk/reveal", { token: u.token, body: s.revealBody(newAccount(), u) });
    assert.equal(r.status, 502);
    assert.equal(code(r), "chain_unavailable");
    assert.ok(!r.text.includes("exploded"));
  } finally { s.close(); }
});

test("posting routes are rate limited", async () => {
  const s = await setup({ server: { zkWriteRateLimit: { windowMs: 60_000, max: 3 } } });
  try {
    const u = await s.publicUser(); // the reveal above is one write; the limit is 3 per minute for this user
    const out = [];
    for (let i = 0; i < 4; i++) out.push((await s.call("POST", "/zk/thesis", { token: u.token, body: { coin: "SOL", text: `t${i}` } })).status);
    assert.deepEqual(out, [200, 200, 429, 429]);
  } finally { s.close(); }
});

test("nothing secret is logged (server log capture, success and error paths)", async () => {
  const captured = [];
  const hook = (stream) => {
    const orig = stream.write;
    stream.write = (chunk, ...rest) => { captured.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")); return orig.call(stream, chunk, ...rest); };
    return () => { stream.write = orig; };
  };
  const methods = ["log", "info", "warn", "error", "debug"].map((m) => { const o = console[m]; console[m] = (...a) => { captured.push(a.map(String).join(" ")); }; return () => { console[m] = o; }; });
  const unhook = [hook(process.stdout), hook(process.stderr)];
  const s = await setup();
  const SENTINEL_SECRET = 31415926535897932384626433832795n;
  const SENTINEL_SALT = 27182818284590452353602874713526n;
  try {
    const u = await s.login();
    const account = await s.putAccount(u, { posSecret: SENTINEL_SECRET, salt: SENTINEL_SALT });
    const ok = s.revealBody(account, u, { posSecret: SENTINEL_SECRET, salt: SENTINEL_SALT });
    await s.call("POST", "/zk/reveal", { token: u.token, body: ok });
    await s.call("POST", "/zk/reveal", { token: u.token, body: ok }); // replay
    await s.call("POST", "/zk/reveal", { token: u.token, body: { ...ok, side: 1 } }); // mismatch
    await s.call("POST", "/zk/reveal", { token: u.token, body: { ...ok, posSecret: `${SENTINEL_SECRET}zz` } }); // malformed (BigInt would echo it)
    await s.call("POST", "/zk/reveal", { token: u.token, body: `{"posSecret":"${SENTINEL_SECRET}",` }); // broken json
    await s.call("POST", "/zk/reveal", { token: u.token, body: { ...ok, signature: "x".repeat(88) } });
    const other = await s.login();
    await s.call("POST", "/zk/reveal", { token: other.token, body: ok });
    await s.call("POST", "/zk/reveal", { token: u.token, body: { ...ok, padding: "p".repeat(40_000) } }); // 413
    // a failing chain read
    const bad = await setup({ fetchThrows: true });
    const bu = await bad.login();
    await bad.call("POST", "/zk/reveal", { token: bu.token, body: ok });
    bad.close();
    await new Promise((r) => setTimeout(r, 50));
  } finally { s.close(); unhook.forEach((f) => f()); methods.forEach((f) => f()); }
  const all = captured.join("\n");
  for (const secret of [SENTINEL_SECRET, SENTINEL_SALT]) assert.ok(!all.includes(String(secret)), "secret value appeared in logs");
  assert.ok(!all.includes("0x" + SENTINEL_SECRET.toString(16)));
});

test("I1: an account of a market that is not in ZK_MARKETS is rejected, and the coin label comes from the list", async () => {
  const s = await setup({ markets: new Map([["MarketKey1", "BTC"]]) });
  try {
    const u = await s.login();
    const rogue = await s.putAccount(u, { view: { market: "AttackerMarket", coin: "SOL" } });
    const r = await s.call("POST", "/zk/reveal", { token: u.token, body: s.revealBody(rogue, u) });
    assert.equal(r.status, 400, r.text);
    assert.equal(code(r), "unknown_market");
    assert.equal((await s.call("GET", "/zk/public")).json.positions.length, 0);
    // a listed market is accepted and labelled from the list (the reader's own "SOL" is ignored)
    const ok = await s.putAccount(u, { view: { coin: "SOL" } });
    assert.equal((await s.call("POST", "/zk/reveal", { token: u.token, body: s.revealBody(ok, u) })).json.position.coin, "BTC");
    assert.equal((await s.call("GET", "/zk/public?market=SOL")).json.positions.length, 0, "never listed as SOL");
    assert.equal((await s.call("GET", "/zk/public?market=BTC")).json.positions.length, 1);
  } finally { s.close(); }
});

test("C2: a reopened account (same address, new commitment) is not shown as the old public position, and cannot be cited", async () => {
  const s = await setup();
  try {
    const u = await s.publicUser();
    const post = (extra) => s.call("POST", "/zk/thesis", { token: u.token, body: { coin: "SOL", text: "my thesis", ...extra } });
    assert.equal((await post({ account: u.account })).status, 200);
    assert.equal((await s.call("GET", "/zk/public")).json.positions.length, 1);
    assert.equal((await s.call("GET", "/zk/public")).json.theses[0].account, u.account);
    // closed and reopened at the same address with a different opening
    const cm2 = await commitment(POS_SECRET + 1n, 1, N + 5n, SALT + 1n);
    s.chain.get(u.account).commitment = be32(cm2);
    const feed = (await s.call("GET", "/zk/public")).json;
    assert.equal(feed.positions.length, 0, "the old row is stale");
    assert.equal(feed.theses.length, 1, "the thesis stays");
    assert.equal(feed.theses[0].account, null, "but its citation is hidden");
    assert.ok(!JSON.stringify(feed).includes("commitment"));
    assert.equal(code(await post({ account: u.account })), "account_not_public", "cannot cite the reopened account");
    // revealing the new opening stores a second row; the old one stays hidden
    const r = await s.call("POST", "/zk/reveal", { token: u.token, body: s.revealBody(u.account, u, { posSecret: POS_SECRET + 1n, side: 1, N: N + 5n, salt: SALT + 1n }) });
    assert.equal(r.status, 200, r.text);
    const f2 = (await s.call("GET", "/zk/public")).json.positions;
    assert.equal(f2.length, 1);
    assert.equal(f2[0].side, 1);
    assert.equal(f2[0].N, String(N + 5n));
    assert.equal(s.store.database.prepare("SELECT COUNT(*) AS c FROM zk_positions").get().c, 2);
  } finally { s.close(); }
});

test("M2: a thesis needs a revealed position, and a wallet gets 10 a day", async () => {
  let t = Date.now();
  const s = await setup({ server: { zkWriteRateLimit: false, now: () => t } });
  try {
    const u = await s.login();
    const post = () => s.call("POST", "/zk/thesis", { token: u.token, body: { coin: "SOL", text: "hello" } });
    assert.equal(code(await post()), "no_public_position");
    const acct = await s.putAccount(u);
    await s.call("POST", "/zk/reveal", { token: u.token, body: s.revealBody(acct, u) });
    for (let i = 0; i < 10; i++) assert.equal((await post()).status, 200, `post ${i}`);
    const r = await post();
    assert.equal(r.status, 429);
    assert.equal(code(r), "thesis_limit");
    t += 86_400_000 + 1;
    assert.equal((await post()).status, 200, "a day later the cap has reset");
  } finally { s.close(); }
});

// ---- C1: ZK startup never takes the service down ----
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { startZk, parseZkMarkets } from "../dist/social/zkchain.js";

test("C1: startZk is off unless ZK_ENABLED=1, and any failure is one fixed warning, not a throw", async () => {
  const kp = Keypair.generate().publicKey.toBase58(), mk = Keypair.generate().publicKey.toBase58();
  const idlPath = new URL("../../target/idl/ringside_zk_perps.json", import.meta.url).pathname;
  const base = { ZK_RPC_URL: "https://rpc.example/?api-key=SECRETKEY", ZK_PROGRAM_ID: kp, ZK_MARKETS: `${mk}:sol`, ZK_IDL_PATH: idlPath };
  const warns = [];
  const w = (l) => warns.push(l);
  assert.equal(await startZk({ ...base }, w), null, "ZK_ENABLED unset: off");
  assert.equal(await startZk({ ...base, ZK_ENABLED: "0" }, w), null);
  assert.equal(warns.length, 0, "off is silent");
  for (const bad of [{ ZK_IDL_PATH: "/does/not/exist.json" }, { ZK_MARKETS: "" }, { ZK_MARKETS: "nonsense" }, { ZK_PROGRAM_ID: "not-a-key" }, { ZK_RPC_URL: "" }]) {
    warns.length = 0;
    assert.equal(await startZk({ ...base, ZK_ENABLED: "1", ...bad }, w), null, JSON.stringify(bad));
    assert.equal(warns.length, 1);
    assert.ok(!warns[0].includes("SECRETKEY") && !warns[0].includes("/does/not"), warns[0]);
  }
  // program missing on the RPC
  warns.length = 0;
  assert.equal(await startZk({ ...base, ZK_ENABLED: "1" }, w, { getAccountInfo: async () => null }), null);
  assert.equal(warns.length, 1);
  // everything good
  const ok = await startZk({ ...base, ZK_ENABLED: "1" }, w, { getAccountInfo: async () => ({ executable: true }) });
  assert.ok(ok);
  assert.deepEqual([...ok.markets], [[mk, "SOL"]]);
  assert.equal(ok.programId, base.ZK_PROGRAM_ID, "OC-02: the program and cluster named in the view-key text come from the same config");
  assert.equal(ok.cluster, "devnet", "default");
  assert.equal((await startZk({ ...base, ZK_ENABLED: "1", ZK_CLUSTER: "mainnet" }, w, { getAccountInfo: async () => ({ executable: true }) })).cluster, "mainnet");
  assert.deepEqual([...parseZkMarkets(`${mk}:a, ${kp}:B`).values()], ["A", "B"]);
});

test("C1: social/main.js starts and serves existing routes with ZK vars set but the IDL missing; /zk is disabled", async () => {
  const port = await new Promise((r) => { const sv = createServer(); sv.listen(0, "127.0.0.1", () => { const p = sv.address().port; sv.close(() => r(p)); }); });
  const kp = Keypair.generate().publicKey.toBase58(), mk = Keypair.generate().publicKey.toBase58();
  const child = spawn(process.execPath, ["dist/social/main.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { PATH: process.env.PATH, SESSION_SECRET: "s".repeat(40), SOCIAL_DOMAIN: DOMAIN, SOCIAL_PORT: String(port), SOCIAL_DB: ":memory:", PAPER_ENABLED: "0",
      ZK_ENABLED: "1", ZK_RPC_URL: "http://127.0.0.1:9/?key=PRIVATEKEY", ZK_PROGRAM_ID: kp, ZK_MARKETS: `${mk}:SOL`, ZK_IDL_PATH: "/nonexistent/idl.json" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { out += d; });
  let exited = null;
  child.on("exit", (c) => { exited = c; });
  try {
    let health = null;
    for (let i = 0; i < 100 && health === null && exited === null; i++) {
      try { health = await fetch(`http://127.0.0.1:${port}/health`); } catch { await new Promise((r) => setTimeout(r, 100)); }
    }
    assert.ok(health, `server did not start (exit ${exited}): ${out}`);
    assert.equal(health.status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${port}/zk/public`)).status, 404, "ZK routes are disabled");
    assert.equal((await fetch(`http://127.0.0.1:${port}/auth/nonce`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ wallet: newAccount() }) })).status, 200, "sign-in still works");
    assert.equal((out.match(/zk disabled/g) ?? []).length, 1, out);
    assert.ok(!out.includes("PRIVATEKEY"), out);
  } finally { child.kill(); }
});

// ---- production chain reader (zkchain.ts), against a fake connection and real IDL-encoded account bytes ----
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { Keypair, PublicKey } from "@solana/web3.js";
import { zkChainReader } from "../dist/social/zkchain.js";
import { proofOfIdl } from "../dist/zk/proofid.js";
const require = createRequire(import.meta.url);
const anchorPkg = require("@coral-xyz/anchor");

test("zkChainReader decodes a ZkAccount and its market, and refuses accounts the program does not own", async () => {
  const idl = JSON.parse(readFileSync(new URL("../../target/idl/ringside_zk_perps.json", import.meta.url), "utf8"));
  const programId = Keypair.generate().publicKey;
  const coder = new anchorPkg.BorshAccountsCoder({ ...idl, address: programId.toBase58() });
  const types = new Map(idl.types.map((t) => [t.name, t]));
  const fill = (ty) => {
    if (ty === "pubkey") return Keypair.generate().publicKey;
    if (ty === "bool") return false;
    if (/^[ui](8|16|32)$/.test(ty)) return 0;
    if (/^[ui](64|128)$/.test(ty)) return new anchorPkg.BN(0);
    if (ty.array) return Array.from({ length: ty.array[1] }, () => fill(ty.array[0]));
    if (ty.defined) { const d = types.get(ty.defined.name).type; return d.kind === "enum" ? { [d.variants.find((v) => !v.fields).name]: {} } : fillStruct(d); }
    throw new Error(`type ${JSON.stringify(ty)}`);
  };
  const fillStruct = (d) => Object.fromEntries(d.fields.map((f) => [f.name, fill(f.type)]));
  const marketKey = Keypair.generate().publicKey, owner = Keypair.generate().publicKey;
  const cm = await commitment(POS_SECRET, 1, N, SALT);
  const acct = { ...fillStruct(types.get("ZkAccount").type), market: marketKey, owner, commitment: Array.from(be32(cm)), entry_q64: new anchorPkg.BN((100n * Q).toString()), collateral: new anchorPkg.BN(99_000_000), tier_index: 2, status: { Open: {} } };
  const mkt = { ...fillStruct(types.get("ZkMarket").type), mark_q64: new anchorPkg.BN((105n * Q).toString()) };
  const acctKey = Keypair.generate().publicKey, foreignKey = Keypair.generate().publicKey;
  const data = new Map([
    [acctKey.toBase58(), { owner: programId, data: await coder.encode("ZkAccount", acct) }],
    [foreignKey.toBase58(), { owner: Keypair.generate().publicKey, data: await coder.encode("ZkAccount", acct) }],
    [marketKey.toBase58(), { owner: programId, data: await coder.encode("ZkMarket", mkt) }],
  ]);
  const read = zkChainReader({ rpcUrl: "http://unused.invalid", programId: programId.toBase58(), idl, connection: { getAccountInfo: async (k) => data.get(k.toBase58()) ?? null } });
  const v = await read(acctKey.toBase58());
  assert.equal(v.owner, owner.toBase58());
  assert.equal(v.market, marketKey.toBase58());
  assert.equal(v.status, "open");
  assert.equal(v.tierIndex, 2);
  assert.equal(v.createdSlot, 0n);
  assert.equal(v.entryQ64, 100n * Q);
  assert.equal(v.markQ64, 105n * Q);
  assert.equal(Buffer.from(v.commitment).toString("hex"), be32(cm).reduce((s, b) => s + b.toString(16).padStart(2, "0"), ""));
  assert.equal(v.outdated, true, "an account with no proof version is not one the program's proofs open");
  const proof = proofOfIdl(idl);
  data.set(acctKey.toBase58(), { owner: programId, data: await coder.encode("ZkAccount", { ...acct, proof_version: proof.version, keys_fingerprint: [...Buffer.from(proof.fingerprint, "hex")] }) });
  assert.equal((await read(acctKey.toBase58())).outdated, false);
  assert.equal(await read(foreignKey.toBase58()), null, "owned by another program");
  assert.equal(await read(Keypair.generate().publicKey.toBase58()), null, "missing");
});

// ---- pilot page: social client and state ----
import { createViewKeyPublisher, viewKeyConfigProblem, SocialError, sharedFingerprint, createSocialApi, reduceSocial, initialSocial, isPublic, myPublic, parseThesisForm, isSocialSignIn } from "../dist/zk/page/social.js";
import { buildMessage as serverSignInMessage, newNonce } from "../dist/social/siws.js";
import { signInMessage as privateKeysMessage, signInMessageV2 } from "../dist/zk/keys.js";
const signInFor = (wallet, domain = "app.ringside.test") => serverSignInMessage({ domain, wallet, nonce: newNonce(), issuedAt: Date.UTC(2026, 11, 11), expiresAt: Date.UTC(2026, 11, 11, 0, 5) });
import { revealMessage as pageRevealMessage } from "../dist/zk/revealmsg.js";
import { revealMessage as serverRevealMessage } from "../dist/social/zk.js";
import { COPY } from "../dist/zk/page/copy.js";

test("the page and the server build the same reveal message, byte for byte", () => {
  assert.equal(pageRevealMessage("ACC", "OWN"), "Ringside reveal v1\naccount: ACC\nowner: OWN\nposition: public");
  assert.equal(serverRevealMessage("ACC", "OWN"), pageRevealMessage("ACC", "OWN"));
});

test("carry-over copy fixes: no 'your salt'; the proof line says what is happening", () => {
  assert.ok(COPY.publicList.every((l) => !/salt/i.test(l)));
  assert.ok(COPY.publicList.some((l) => /your side and size/.test(l)));
  assert.equal(COPY.proving, "Making your proof on this device…");
});

test("page client: reveal needs a session, signs the exact message, and sends the opening once", async () => {
  const sent = [];
  const signed = [];
  const fakeFetch = async (url, init) => {
    sent.push({ url, method: init?.method, headers: init?.headers, body: init?.body });
    if (url.endsWith("/auth/nonce")) return { status: 200, json: async () => ({ message: signInFor("OwnerW") }) };
    if (url.endsWith("/auth/verify")) return { status: 200, json: async () => ({ token: "tok" }) };
    if (url.endsWith("/zk/reveal")) return { status: 200, json: async () => ({ ok: true }) };
    return { status: 404, json: async () => ({ error: { code: "not_found", message: "Not found." } }) };
  };
  const api = createSocialApi({ base: "http://social.test", domain: "app.ringside.test", fetch: fakeFetch, sign: async (m) => { signed.push(m); return new Uint8Array(64).fill(7); } });
  const opening = { account: "AcctA", posSecret: 777n, side: 1, N: 5n, salt: 888n };
  await assert.rejects(() => api.reveal("OwnerW", opening), (e) => e.code === "no_session");
  assert.equal(sent.length, 0, "nothing is sent without a session");
  await api.signIn("OwnerW");
  const before = sent.length;
  await api.reveal("OwnerW", opening);
  assert.equal(sent.length, before + 1);
  assert.match(signed[0], /^app\.ringside\.test wants you to sign in with your Solana account:\nOwnerW\n/);
  assert.deepEqual(signed.slice(1), ["Ringside reveal v1\naccount: AcctA\nowner: OwnerW\nposition: public"]);
  const req = sent.at(-1);
  assert.equal(req.headers.authorization, "Bearer tok");
  const body = JSON.parse(req.body);
  assert.deepEqual(Object.keys(body).sort(), ["N", "account", "posSecret", "salt", "side", "signature"]);
  assert.equal(body.posSecret, "777");
  assert.equal(body.salt, "888");
});

test("page client signs only the social service's own sign-in text for this wallet", async () => {
  const w = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
  // Parity with the server: whatever buildMessage writes for a valid SOCIAL_DOMAIN passes.
  for (const domain of ["app.ringside.test", "localhost:8787", "ringside.fun"]) assert.ok(isSocialSignIn(signInFor(w, domain), w, domain), domain);
  const good = signInFor(w);
  const refused = [
    new TextDecoder().decode(privateKeysMessage(new PublicKey("11111111111111111111111111111111"), "devnet")),
    // OC-03: the v2 unlock text is SIWS-shaped too, and a social service must never be able to get it signed through the social sign-in path.
    new TextDecoder().decode(signInMessageV2(new PublicKey("11111111111111111111111111111111"), "devnet", "app.ringside.test", w)),
    "SIGN-IN-MESSAGE",
    signInFor("SomeoneElse111111111111111111111111111111111"),
    good + "\n",
    good.replace("Sign in to Ringside.", "Sign in to Ringside and unlock your private positions."),
    good.replace(/Nonce: [0-9a-f]{32}/, "Nonce: zz"),
    "evil.example/x wants" + good.slice(good.indexOf(" wants")),
    signInFor(w, "evil.example"), // a well-formed sign-in for another site: valid text, wrong domain
    good + "\nRingside private positions v1",
    undefined,
    42,
  ];
  for (const m of refused) assert.equal(isSocialSignIn(m, w, "app.ringside.test"), false, String(m));
  // The domain is pinned to the page's own host: the same valid text is accepted for its own domain only (exact, no suffix or prefix match).
  assert.ok(isSocialSignIn(signInFor(w, "app.ringside.test"), w, "app.ringside.test"));
  for (const host of ["ringside.test", "x.app.ringside.test", "app.ringside.test:8787", "APP.ringside.test", ""]) assert.equal(isSocialSignIn(signInFor(w, "app.ringside.test"), w, host), false, `host ${host}`);
  assert.equal(isSocialSignIn(signInFor(w, "evil.example"), w, "app.ringside.test"), false);
  {
    const signed = [];
    const api = createSocialApi({
      base: "http://social.test", domain: "app.ringside.test", sign: async (m) => { signed.push(m); return new Uint8Array(64); },
      fetch: async (url) => (url.endsWith("/auth/nonce") ? { status: 200, json: async () => ({ message: signInFor(w, "evil.example") }) } : { status: 200, json: async () => ({ token: "t" }) }),
    });
    await assert.rejects(() => api.signIn(w), (e) => e.code === "unexpected_signin");
    assert.deepEqual(signed, [], "a compromised social server cannot get a sign-in for another site signed");
  }
  for (const message of refused.slice(0, 3)) {
    const signed = [];
    const api = createSocialApi({
      base: "http://social.test", domain: "app.ringside.test", sign: async (m) => { signed.push(m); return new Uint8Array(64); },
      fetch: async (url) => (url.endsWith("/auth/nonce") ? { status: 200, json: async () => ({ message }) } : { status: 200, json: async () => ({ token: "t" }) }),
    });
    await assert.rejects(() => api.signIn(w), (e) => e.code === "unexpected_signin");
    assert.deepEqual(signed, [], "nothing reaches the wallet");
  }
});

test("page client errors carry only the server's fixed message, never the request", async () => {
  const api = createSocialApi({
    base: "http://social.test", domain: "app.ringside.test", sign: async () => new Uint8Array(64),
    fetch: async (url) => (url.endsWith("/zk/reveal") ? { status: 400, json: async () => ({ error: { code: "opening_mismatch", message: "That opening does not match the position on chain." } }) }
      : url.endsWith("/auth/nonce") ? { status: 200, json: async () => ({ message: signInFor("W") }) } : { status: 200, json: async () => ({ token: "t" }) }),
  });
  await api.signIn("W");
  await assert.rejects(() => api.reveal("W", { account: "A", posSecret: 123456789n, side: 0, N: 1n, salt: 987654321n }), (e) => {
    assert.equal(e.code, "opening_mismatch");
    assert.ok(!/123456789|987654321/.test(e.message + e.stack));
    return true;
  });
});

test("page state: PnL toggle off by default; make-public needs an explicit confirm and cancel keeps it private", () => {
  let s = initialSocial();
  assert.equal(s.showPnl, false);
  s = reduceSocial(s, { type: "ask-reveal", account: "A1" });
  assert.equal(s.confirm, "A1");
  assert.equal(isPublic(s, "A1"), false, "asking is not revealing");
  s = reduceSocial(s, { type: "cancel-reveal" });
  assert.equal(s.confirm, null);
  assert.equal(isPublic(s, "A1"), false);
  s = reduceSocial(reduceSocial(s, { type: "ask-reveal", account: "A1" }), { type: "revealed", account: "A1" });
  assert.equal(s.confirm, null);
  assert.equal(isPublic(s, "A1"), true);
  s = reduceSocial(s, { type: "feed", feed: { positions: [{ account: "A2", owner: "Me" }, { account: "A3", owner: "Other" }], theses: [] } });
  assert.deepEqual(myPublic(s, "Me").map((p) => p.account), ["A2"]);
  assert.equal(isPublic(s, "A3"), true);
});

test("page thesis form mirrors the server rules", () => {
  const f = (o) => parseThesisForm({ coin: "SOL", text: "x", target: "", invalidation: "", account: "", ...o });
  assert.equal(f({ text: "  " }).ok, false);
  assert.equal(f({ text: "a".repeat(501) }).ok, false);
  assert.equal(f({ text: "\u{1F680}".repeat(500) }).ok, true);
  assert.equal(f({ target: "-1" }).ok, false);
  assert.equal(f({ invalidation: "abc" }).ok, false);
  assert.deepEqual(f({ target: "150.5", account: "Acc" }).body, { coin: "SOL", text: "x", target: 150.5, account: "Acc" });
});

// ---- GET /zk/markets (Task 6) ----
const mktInfo = (id, o = {}) => ({
  id, maxLev: 3, maintBps: 1000, bandBps: 200, graceSlots: 150n, maxMarkAgeSlots: 150n, rangeWidthsBps: [1500, 2500, 4000],
  maxNotional: 3_000_000_000n, tiers: [50_000_000n, 100_000_000n, 1_000_000_000n], openFee: 500_000n, closeFee: 250_000n,
  markQ64: 5n * Q, markSlot: 1000n, currentSlot: 1030n, openAccounts: 3, minPrivatePositions: 5, ...o,
});

test("T6: /zk/markets lists exactly ZK_MARKETS, with params and mark freshness from chain", async () => {
  const asked = [];
  const reads = new Map([["MKA", mktInfo(1, { maxLev: 5, openAccounts: 7 })], ["MKB", mktInfo(4)], ["NOT_LISTED", mktInfo(9)]]);
  const s = await setup({ markets: new Map([["MKA", "SOL"], ["MKB", "WIF"]]), fetchZkMarket: async (a) => { asked.push(a); return reads.get(a) ?? null; } });
  try {
    const r = await s.call("GET", "/zk/markets");
    assert.equal(r.status, 200, "open to anyone: no sign-in");
    assert.deepEqual(r.json.markets.map((m) => [m.id, m.coin, m.address]), [[1, "SOL", "MKA"], [4, "WIF", "MKB"]]);
    assert.deepEqual(asked.sort(), ["MKA", "MKB"], "only listed markets are read");
    const b = r.json.markets[1];
    assert.equal(b.available, true);
    assert.deepEqual(b.params, { maxLev: 3, maintBps: 1000, bandBps: 200, graceSlots: 150, maxMarkAgeSlots: 150, rangeWidthsBps: [1500, 2500, 4000], maxNotional: "3000000000", tiers: ["50000000", "100000000", "1000000000"], openFee: "500000", closeFee: "250000" });
    assert.deepEqual(b.mark, { markQ64: String(5n * Q), markSlot: 1000, currentSlot: 1030, ageSlots: 30, ageSecs: 12, fresh: true });
    assert.equal(r.json.markets[0].params.maxLev, 5);
    assert.deepEqual(b.privacy, { openPositions: 3, minPrivate: 5, enough: false }, "privacy meter: counts from the market account");
    assert.deepEqual(r.json.markets[0].privacy, { openPositions: 7, minPrivate: 5, enough: true });
  } finally { s.close(); }
});

test("T6: a stale mark is reported not fresh; a mark never set is not fresh either", async () => {
  const s = await setup({ markets: new Map([["MKA", "SOL"], ["MKB", "WIF"]]), fetchZkMarket: async (a) => (a === "MKA" ? mktInfo(1, { markSlot: 500n }) : mktInfo(4, { markSlot: 0n, markQ64: 0n })) });
  try {
    const m = (await s.call("GET", "/zk/markets")).json.markets;
    assert.equal(m[0].mark.fresh, false);
    assert.equal(m[0].mark.ageSlots, 530);
    assert.equal(m[1].mark.fresh, false);
  } finally { s.close(); }
});

test("T6: answers are cached for 10 s, then read again", async () => {
  let n = 0;
  const s = await setup({ fetchZkMarket: async () => { n++; return mktInfo(1); } });
  try {
    await s.call("GET", "/zk/markets"); await s.call("GET", "/zk/markets");
    assert.equal(n, 1);
    s.setNow(s.t + 9_000); await s.call("GET", "/zk/markets");
    assert.equal(n, 1);
    s.setNow(s.t + 10_001); await s.call("GET", "/zk/markets");
    assert.equal(n, 2);
  } finally { s.close(); }
});

test("T6: a failing or missing market read never fails the endpoint; that entry is unavailable and carries no error text", async () => {
  const s = await setup({ markets: new Map([["MKA", "SOL"], ["MKB", "WIF"], ["MKC", "BONK"]]), fetchZkMarket: async (a) => { if (a === "MKA") throw new Error("rpc secret-url-xyz exploded"); if (a === "MKB") return null; return mktInfo(7); } });
  try {
    const r = await s.call("GET", "/zk/markets");
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.markets.map((m) => [m.coin, m.available]), [["SOL", false], ["WIF", false], ["BONK", true]]);
    assert.ok(!r.text.includes("secret-url-xyz"));
    assert.equal(r.json.markets[0].id, null);
    assert.equal(r.json.markets[0].params, null);
    assert.equal(r.json.markets[0].privacy, null);
  } finally { s.close(); }
  const s2 = await setup({});
  try {
    const r = await s2.call("GET", "/zk/markets");
    assert.equal(r.status, 200, "no market reader injected: still lists, unavailable");
    assert.deepEqual(r.json.markets.map((m) => m.available), [false]);
  } finally { s2.close(); }
  const s3 = await setup({ noZk: true });
  try { assert.equal((await s3.call("GET", "/zk/markets")).status, 404, "no zk: the route does not exist"); } finally { s3.close(); }
});

test("T6: /zk/markets is GET only", async () => {
  const s = await setup({ fetchZkMarket: async () => mktInfo(1) });
  try { assert.equal((await s.call("POST", "/zk/markets", { body: {} })).status, 405); } finally { s.close(); }
});

test("T6: zkMarketReader decodes a ZkMarket and the current slot, refuses markets the program does not own", async () => {
  const { zkMarketReader } = await import("../dist/social/zkchain.js");
  const idl = JSON.parse(readFileSync(new URL("../../target/idl/ringside_zk_perps.json", import.meta.url), "utf8"));
  const programId = Keypair.generate().publicKey;
  const coder = new anchorPkg.BorshAccountsCoder({ ...idl, address: programId.toBase58() });
  const types = new Map(idl.types.map((t) => [t.name, t]));
  const fill = (ty) => {
    if (ty === "pubkey") return Keypair.generate().publicKey;
    if (ty === "bool") return false;
    if (/^[ui](8|16|32)$/.test(ty)) return 0;
    if (/^[ui](64|128)$/.test(ty)) return new anchorPkg.BN(0);
    if (ty.array) return Array.from({ length: ty.array[1] }, () => fill(ty.array[0]));
    if (ty.defined) { const d = types.get(ty.defined.name).type; return d.kind === "enum" ? { [d.variants.find((v) => !v.fields).name]: {} } : fillStruct(d); }
    throw new Error(`type ${JSON.stringify(ty)}`);
  };
  const fillStruct = (d) => Object.fromEntries(d.fields.map((f) => [f.name, fill(f.type)]));
  const BN = anchorPkg.BN;
  const mkt = { ...fillStruct(types.get("ZkMarket").type), id: 4, mark_q64: new BN((5n * Q).toString()), mark_slot: new BN(900), max_mark_age_slots: new BN(150), grace_slots: new BN(150),
    maint_bps: 1000, max_lev: 3, band_bps: 200, max_notional: new BN(3_000_000_000), range_widths_bps: [1500, 2500, 4000], tiers: [new BN(50_000_000), new BN(100_000_000), new BN(1_000_000_000)], open_fee: new BN(500_000), close_fee: new BN(250_000), open_accounts: 6, min_private_positions: 5 };
  const good = Keypair.generate().publicKey, foreign = Keypair.generate().publicKey;
  const data = new Map([
    [good.toBase58(), { owner: programId, data: await coder.encode("ZkMarket", mkt) }],
    [foreign.toBase58(), { owner: Keypair.generate().publicKey, data: await coder.encode("ZkMarket", mkt) }],
  ]);
  const read = zkMarketReader({ rpcUrl: "http://unused.invalid", programId: programId.toBase58(), idl, connection: { getAccountInfo: async (k) => data.get(k.toBase58()) ?? null, getSlot: async () => 1000 } });
  const m = await read(good.toBase58());
  assert.deepEqual([m.id, m.maxLev, m.maintBps, m.bandBps, m.graceSlots, m.maxMarkAgeSlots, m.markSlot, m.currentSlot], [4, 3, 1000, 200, 150n, 150n, 900n, 1000n]);
  assert.deepEqual(m.rangeWidthsBps, [1500, 2500, 4000]);
  assert.deepEqual(m.tiers, [50_000_000n, 100_000_000n, 1_000_000_000n]);
  assert.equal(m.markQ64, 5n * Q);
  assert.deepEqual([m.openAccounts, m.minPrivatePositions], [6, 5], "the privacy meter's counts");
  assert.equal(await read(foreign.toBase58()), null);
  assert.equal(await read(Keypair.generate().publicKey.toBase58()), null);
});

test("a thesis must be about a listed market: an unlisted coin is refused, a cited position's coin must still match, and delisted theses leave the feed", async () => {
  const markets = new Map([["MarketKey1", "SOL"], ["MarketKey2", "BTC"]]);
  const s = await setup({ markets });
  try {
    const u = await s.publicUser();
    const post = (coin, extra = {}) => s.call("POST", "/zk/thesis", { token: u.token, body: { coin, text: `about ${coin}`, ...extra } });
    const r = await post("DOGE");
    assert.equal(r.status, 400, r.text);
    assert.equal(code(r), "unknown_market");
    assert.equal(s.store.database.prepare("SELECT COUNT(*) AS c FROM zk_theses").get().c, 0, "nothing is stored");
    assert.equal((await post("btc")).status, 200, "a listed coin in any case is accepted");
    assert.equal((await post("SOL", { account: u.account })).status, 200);
    assert.equal(code(await post("BTC", { account: u.account })), "coin_mismatch", "a listed coin must still match the cited position");
    assert.deepEqual((await s.call("GET", "/zk/public")).json.theses.map((t) => t.coin).sort(), ["BTC", "SOL"]);
  } finally { s.close(); }
  // a thesis stored before its market was delisted (BTC is not listed in this server) is not shown; the listed one still is
  const s2 = await setup();
  try {
    const u = await s2.publicUser();
    s2.store.addZkThesis({ wallet: u.wallet, coin: "BTC", text: "old btc thesis", target: null, invalidation: null, account: null, createdAt: Date.now(), commitment: null });
    assert.equal((await s2.call("POST", "/zk/thesis", { token: u.token, body: { coin: "SOL", text: "sol thesis" } })).status, 200);
    assert.deepEqual((await s2.call("GET", "/zk/public")).json.theses.map((t) => t.text), ["sol thesis"]);
    assert.deepEqual((await s2.call("GET", "/zk/public?market=BTC")).json.theses, []);
  } finally { s2.close(); }
});

// ---- thesis proofs: a thesis backed by a private position, its side shown only after it closes ----
import { sealHash, thesisNonce } from "../dist/zk/thesisseal.js";

test("thesis proofs: a sealed thesis hides the side while open and proves it after close against the chain", async () => {
  const s = await setup();
  try {
    const u = await s.login(); // no public position at all
    const account = await s.putAccount(u, { side: 1 });
    const nonce = thesisNonce(new Uint8Array(32).fill(4), account);
    const hash = sealHash(account, 1, nonce);
    const post = (body, who = u) => s.call("POST", "/zk/thesis", { token: who.token, body: { coin: "SOL", text: "SOL tops out here", ...body } });

    // Only the author's own open position in the same market can back it; not with a public citation as well.
    const other = await s.login();
    assert.equal(code(await post({ sealed: { account, hash } }, other)), "not_your_position");
    assert.equal(code(await post({ sealed: { account, hash: "zz" } })), "invalid_thesis");
    assert.equal(code(await post({ sealed: { account, hash, extra: 1 } })), "invalid_thesis");
    assert.equal(code(await s.call("POST", "/zk/thesis", { token: u.token, body: { coin: "BTC", text: "x", sealed: { account, hash } } })), "unknown_market");
    const pending = await s.putAccount(u, { view: { status: "pendingOpen", entryQ64: 0n } });
    assert.equal(code(await post({ sealed: { account: pending, hash } })), "not_open");

    // A sealed live position is enough to post (no public position needed), and the feed shows no side.
    let r = await post({ sealed: { account, hash } });
    assert.equal(r.status, 200, r.text);
    const id = r.json.id;
    let feed = await s.call("GET", "/zk/public?market=SOL");
    const t = feed.json.theses.find((x) => x.id === id);
    assert.deepEqual(t.sealed, { account, proved: null });
    assert.ok(!feed.text.includes(hash) && !feed.text.includes(nonce), "the hash and nonce stay on the server");
    assert.deepEqual(feed.json.positions, [], "nothing was made public");

    const proof = (o = {}) => ({ id, side: 1, nonce, posSecret: String(POS_SECRET), N: String(N), salt: String(SALT), ...o });
    const prove = (body, who = u) => s.call("POST", "/zk/thesis/prove", { token: who.token, body });
    // Not while open: the side is only shown once the trade is over.
    assert.equal(code(await prove(proof())), "still_open");
    s.chain.set(account, { ...s.chain.get(account), status: "closed", closeMarkQ64: 90n * Q });
    // Wrong side, wrong nonce, wrong opening, someone else: refused.
    assert.equal(code(await prove(proof({ side: 0 }))), "seal_mismatch");
    assert.equal(code(await prove(proof({ nonce: "0".repeat(64) }))), "seal_mismatch");
    assert.equal(code(await prove(proof({ salt: String(SALT + 1n) }))), "opening_mismatch");
    assert.equal(code(await prove(proof(), other)), "no_sealed_thesis");
    // The real opening proves it once.
    r = await prove(proof());
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json, { ok: true, side: 1 });
    assert.equal(code(await prove(proof())), "already_proved");
    feed = await s.call("GET", "/zk/public?market=SOL");
    assert.equal(feed.json.theses.find((x) => x.id === id).sealed.proved.side, 1);
    // Nothing secret was kept.
    const rows = JSON.stringify([...s.store.database.prepare("SELECT * FROM zk_theses").all()]);
    assert.ok(!rows.includes(String(POS_SECRET)) && !rows.includes(String(SALT)) && !rows.includes(nonce));
  } finally { s.close(); }
});

test("thesis proofs: a reopened account cannot prove the old seal", async () => {
  const s = await setup();
  try {
    const u = await s.login();
    const account = await s.putAccount(u, { side: 0 });
    const nonce = thesisNonce(new Uint8Array(32).fill(6), account);
    const r = await s.call("POST", "/zk/thesis", { token: u.token, body: { coin: "SOL", text: "long", sealed: { account, hash: sealHash(account, 0, nonce) } } });
    assert.equal(r.status, 200, r.text);
    const cm2 = await commitment(POS_SECRET + 5n, 0, N, SALT);
    s.chain.set(account, { ...s.chain.get(account), commitment: be32(cm2), status: "done" });
    const p = await s.call("POST", "/zk/thesis/prove", { token: u.token, body: { id: r.json.id, side: 0, nonce, posSecret: String(POS_SECRET + 5n), N: String(N), salt: String(SALT) } });
    assert.equal(code(p), "position_gone");
  } finally { s.close(); }
});

test("thesis seal: the hash binds account, side and nonce; the nonce is rebuilt from the memo key", () => {
  const a = newAccount(), b = newAccount();
  const n = thesisNonce(new Uint8Array(32).fill(1), a);
  assert.match(n, /^[0-9a-f]{64}$/);
  assert.equal(thesisNonce(new Uint8Array(32).fill(1), a), n, "deterministic");
  assert.notEqual(thesisNonce(new Uint8Array(32).fill(2), a), n, "per wallet");
  assert.notEqual(thesisNonce(new Uint8Array(32).fill(1), b), n, "per account");
  assert.notEqual(sealHash(a, 0, n), sealHash(a, 1, n));
  assert.notEqual(sealHash(a, 0, n), sealHash(b, 0, n));
  assert.match(sealHash(a, 0, n), /^[0-9a-f]{64}$/);
});

test("page: a thesis cites a public position or is backed by a private one, not both; prove sends the opening once", async () => {
  const both = parseThesisForm({ coin: "SOL", text: "x", target: "", invalidation: "", account: "A", seal: "B" });
  assert.equal(both.ok, false);
  assert.deepEqual(parseThesisForm({ coin: "SOL", text: "x", target: "", invalidation: "", account: "", seal: "B" }), { ok: true, body: { coin: "SOL", text: "x", seal: "B" } });
  const sent = [];
  const fakeFetch = async (url, init) => {
    sent.push({ url, body: init?.body });
    if (url.endsWith("/auth/nonce")) return { status: 200, json: async () => ({ message: signInFor("OwnerW") }) };
    if (url.endsWith("/auth/verify")) return { status: 200, json: async () => ({ token: "tok" }) };
    return { status: 200, json: async () => ({ ok: true, side: 0 }) };
  };
  const api = createSocialApi({ base: "http://social.test", domain: "app.ringside.test", fetch: fakeFetch, sign: async () => new Uint8Array(64).fill(7) });
  await api.signIn("OwnerW");
  await api.proveThesis({ id: 7, side: 0, nonce: "ab".repeat(32), posSecret: 11n, N: 22n, salt: 33n });
  assert.ok(sent.at(-1).url.endsWith("/zk/thesis/prove"));
  assert.deepEqual(JSON.parse(sent.at(-1).body), { id: 7, side: 0, nonce: "ab".repeat(32), posSecret: "11", N: "22", salt: "33" });
});

// ---- private sharing: one chosen wallet can see a position ----
import { sealShare, openShare, viewPublicKey, SHARE_BOX_LEN } from "../dist/zk/share.js";
import { deriveKeys } from "../dist/zk/keys.js";
import { resolveDomain } from "../dist/zk/page/domain.js";
import { viewKeyMessage, verifyViewKey, viewKeyFingerprint } from "../dist/zk/viewkeymsg.js";
import { parseShareTarget, sharedWith } from "../dist/zk/page/social.js";
import { PublicKey as SharePk } from "@solana/web3.js";

const pkOf = (w) => new SharePk(w);
const b64 = (u) => Buffer.from(u).toString("base64");
const viewKeysFor = async (n) => (await deriveKeys(new Uint8Array(64).fill(n))).viewSecret;
/** The body a wallet posts to publish `vkPub`: the key and its own signature over the view-key text (OC-02). */
const vkBody = (user, vkPub, o = {}) => ({ viewKey: b64(vkPub), signature: b64(user.signMsg(viewKeyMessage(o.domain ?? DOMAIN, VK_PROGRAM, o.cluster ?? VK_CLUSTER, o.wallet ?? user.wallet, vkPub))) });

test("share box: only the chosen wallet's view key opens it, and only for that account and that wallet", async () => {
  const account = pkOf(newAccount()), viewer = pkOf(newUser().wallet), other = pkOf(newUser().wallet);
  const vs = await viewKeysFor(3), wrong = await viewKeysFor(4);
  const plain = { side: 1, N: 297_000_000n, tierIndex: 2, widthBps: 1500 };
  const box = sealShare(account, viewer, viewPublicKey(vs), plain);
  assert.equal(box.length, SHARE_BOX_LEN);
  assert.deepEqual(openShare(account, viewer, vs, box), plain);
  assert.equal(openShare(account, viewer, wrong, box), null, "another view key");
  assert.equal(openShare(pkOf(newAccount()), viewer, vs, box), null, "replayed onto another account");
  assert.equal(openShare(account, other, vs, box), null, "handed to another wallet");
  const bad = Uint8Array.from(box); bad[70] ^= 1;
  assert.equal(openShare(account, viewer, vs, bad), null, "tampered");
  assert.equal(openShare(account, viewer, vs, box.slice(0, 95)), null, "short");
  // A fresh ephemeral key each time: two shares of the same position look unrelated.
  assert.notDeepEqual(sealShare(account, viewer, viewPublicKey(vs), plain), box);
  // The view key is derived from the same signature as the master secret, and is separate from it and from the memo key.
  const k = await deriveKeys(new Uint8Array(64).fill(3));
  assert.deepEqual(k.viewSecret, vs);
  assert.notDeepEqual(k.viewSecret, k.memoKey);
});

test("sharing: the owner seals for one wallet with a view key, only that wallet gets the box, and the server never sees the position", async () => {
  const s = await setup();
  try {
    const owner = await s.login(), viewer = await s.login(), stranger = await s.login();
    const account = await s.putAccount(owner, { side: 1 });
    const vs = await viewKeysFor(9);
    const box = sealShare(pkOf(account), pkOf(viewer.wallet), viewPublicKey(vs), { side: 1, N, tierIndex: 0, widthBps: 1000 });
    const body = { account, viewer: viewer.wallet, box: b64(box) };

    // No view key yet: refused before any chain read.
    let r = await s.call("POST", "/zk/share", { token: owner.token, body });
    assert.equal(r.status, 409); assert.equal(code(r), "no_view_key");
    assert.deepEqual((await s.call("GET", `/zk/viewkey?wallet=${viewer.wallet}`, { token: owner.token })).json, { wallet: viewer.wallet, viewKey: null, signature: null });
    assert.equal((await s.call("POST", "/zk/viewkey", { token: viewer.token, body: vkBody(viewer, viewPublicKey(vs)) })).status, 200);
    assert.equal((await s.call("GET", `/zk/viewkey?wallet=${viewer.wallet}`, { token: owner.token })).json.viewKey, b64(viewPublicKey(vs)));

    // Only the owner can share; not with itself; the box must be exactly 96 bytes.
    assert.equal(code(await s.call("POST", "/zk/share", { token: stranger.token, body })), "not_owner");
    await s.call("POST", "/zk/viewkey", { token: owner.token, body: vkBody(owner, viewPublicKey(await viewKeysFor(10))) });
    assert.equal(code(await s.call("POST", "/zk/share", { token: owner.token, body: { ...body, viewer: owner.wallet } })), "self_share");
    assert.equal(code(await s.call("POST", "/zk/share", { token: owner.token, body: { ...body, box: b64(box.slice(0, 95)) } })), "invalid_share");
    assert.equal(code(await s.call("POST", "/zk/share", { token: owner.token, body: { ...body, extra: 1 } })), "invalid_share");

    r = await s.call("POST", "/zk/share", { token: owner.token, body });
    assert.equal(r.status, 200, r.text);
    const got = (await s.call("GET", "/zk/shares", { token: viewer.token })).json;
    assert.equal(got.received.length, 1);
    assert.equal(got.received[0].owner, owner.wallet);
    assert.equal(got.received[0].coin, "SOL");
    assert.deepEqual(openShare(pkOf(account), pkOf(viewer.wallet), vs, Buffer.from(got.received[0].box, "base64")), { side: 1, N, tierIndex: 0, widthBps: 1000 });
    assert.deepEqual((await s.call("GET", "/zk/shares", { token: stranger.token })).json, { received: [], given: [] });
    assert.deepEqual((await s.call("GET", "/zk/shares", { token: owner.token })).json.given.map((g) => [g.account, g.viewer]), [[account, viewer.wallet]]);
    // The public feed is untouched: sharing is not making public.
    assert.deepEqual((await s.call("GET", "/zk/public?market=SOL")).json.positions, []);

    // Sharing again with another wallet replaces the first viewer.
    const vs2 = await viewKeysFor(11);
    await s.call("POST", "/zk/viewkey", { token: stranger.token, body: vkBody(stranger, viewPublicKey(vs2)) });
    const box2 = sealShare(pkOf(account), pkOf(stranger.wallet), viewPublicKey(vs2), { side: 1, N, tierIndex: 0, widthBps: 1000 });
    assert.equal((await s.call("POST", "/zk/share", { token: owner.token, body: { account, viewer: stranger.wallet, box: b64(box2) } })).status, 200);
    assert.equal((await s.call("GET", "/zk/shares", { token: viewer.token })).json.received.length, 0);
    assert.equal((await s.call("GET", "/zk/shares", { token: stranger.token })).json.received.length, 1);

    // A reopened account (new commitment) no longer hands out the old box.
    const cm2 = await commitment(POS_SECRET + 1n, 0, N, SALT);
    s.chain.set(account, { ...s.chain.get(account), commitment: be32(cm2) });
    s.setNow(s.t + 10_000); // past the 5 s view cache
    assert.equal((await s.call("GET", "/zk/shares", { token: stranger.token })).json.received.length, 0);

    // Stop sharing.
    assert.deepEqual((await s.call("POST", "/zk/unshare", { token: stranger.token, body: { account } })).json, { ok: true, removed: false }, "only the owner can stop it");
    assert.deepEqual((await s.call("POST", "/zk/unshare", { token: owner.token, body: { account } })).json, { ok: true, removed: true });
    assert.deepEqual((await s.call("GET", "/zk/shares", { token: owner.token })).json.given, []);

    // Nothing about the position is in the database in the clear.
    const rows = JSON.stringify([...s.store.database.prepare("SELECT * FROM zk_viewkeys").all()]);
    assert.ok(!rows.includes(b64(vs)), "only the public half of a view key is stored");
  } finally { s.close(); }
});

test("what was made public, cited, sealed or shared belongs to one life of an account, even with the same opening", async () => {
  const s = await setup();
  try {
    const u = await s.publicUser(), viewer = await s.login();
    const vs = await viewKeysFor(12);
    await s.call("POST", "/zk/viewkey", { token: viewer.token, body: vkBody(viewer, viewPublicKey(vs)) });
    const box = sealShare(pkOf(u.account), pkOf(viewer.wallet), viewPublicKey(vs), { side: 0, N, tierIndex: 0, widthBps: 1000 });
    assert.equal((await s.call("POST", "/zk/share", { token: u.token, body: { account: u.account, viewer: viewer.wallet, box: b64(box) } })).status, 200);
    const post = (body) => s.call("POST", "/zk/thesis", { token: u.token, body: { coin: "SOL", text: "long", ...body } });
    assert.equal((await post({ account: u.account })).status, 200);
    const nonce = thesisNonce(new Uint8Array(32).fill(6), u.account);
    const sealed = await post({ sealed: { account: u.account, hash: sealHash(u.account, 0, nonce) } });
    assert.equal(sealed.status, 200, sealed.text);

    // What the server matches rows by (the commitment and the creation slot) is in nothing it sends.
    const commitmentHex = Buffer.from(s.chain.get(u.account).commitment).toString("hex");
    const sent = [
      (await s.call("GET", "/zk/public?market=SOL")).json,
      (await s.call("GET", "/zk/shares", { token: viewer.token })).json,
      (await s.call("GET", "/zk/shares", { token: u.token })).json,
    ];
    assert.deepEqual([sent[0].positions.length, sent[0].theses.length, sent[1].received.length, sent[2].given.length], [1, 2, 1, 1], "there is something to look at");
    for (const body of sent) {
      assert.ok(!JSON.stringify(body).includes(commitmentHex), "no commitment");
      assert.ok(!JSON.stringify(body).includes(":40"), "no creation slot key");
      assert.doesNotMatch(JSON.stringify(body), /"(commitment|sealedCommitment|sealedHash)"/);
    }

    // The same address and the same commitment in an account created at a later slot.
    s.chain.set(u.account, { ...s.chain.get(u.account), createdSlot: 90n, entryQ64: 120n * Q, status: "done" });
    s.setNow(s.t + 10_000); // past the 5 s view cache
    let feed = (await s.call("GET", "/zk/public?market=SOL")).json;
    assert.deepEqual(feed.positions, [], "the earlier life's row is not shown");
    assert.ok(feed.theses.every((t) => t.account === null), "nor cited");
    assert.deepEqual((await s.call("GET", "/zk/shares", { token: viewer.token })).json.received, []);
    assert.equal(code(await post({ account: u.account })), "account_not_public");
    const prove = await s.call("POST", "/zk/thesis/prove", { token: u.token, body: { id: sealed.json.id, side: 0, nonce, posSecret: String(POS_SECRET), N: String(N), salt: String(SALT) } });
    assert.equal(code(prove), "position_gone");

    // Made public again, the new life has its own row with its own entry.
    s.chain.set(u.account, { ...s.chain.get(u.account), status: "open" });
    assert.equal((await s.call("POST", "/zk/reveal", { token: u.token, body: s.revealBody(u.account, u) })).status, 200);
    feed = (await s.call("GET", "/zk/public?market=SOL")).json;
    assert.deepEqual(feed.positions.map((p) => p.entryQ64), [String(120n * Q)]);
  } finally { s.close(); }
});

test("sharing: needs a session, a listed market and well-formed input", async () => {
  const s = await setup();
  try {
    const owner = await s.login(), viewer = await s.login();
    await s.call("POST", "/zk/viewkey", { token: viewer.token, body: vkBody(viewer, viewPublicKey(await viewKeysFor(5))) });
    const account = await s.putAccount(owner, { view: { market: "NotListed" } });
    const body = { account, viewer: viewer.wallet, box: b64(new Uint8Array(96)) };
    assert.equal((await s.call("POST", "/zk/share", { body })).status, 401);
    assert.equal((await s.call("GET", "/zk/shares")).status, 401);
    assert.equal(code(await s.call("POST", "/zk/share", { token: owner.token, body })), "unknown_market");
    assert.equal(code(await s.call("POST", "/zk/share", { token: owner.token, body: { ...body, account: newAccount() } })), "unknown_account");
    assert.equal(code(await s.call("POST", "/zk/viewkey", { token: owner.token, body: { viewKey: "short", signature: "x" } })), "invalid_view_key");
    assert.equal(code(await s.call("POST", "/zk/viewkey", { token: owner.token, body: { viewKey: b64(new Uint8Array(33)), signature: "x" } })), "invalid_view_key");
    assert.equal(code(await s.call("GET", "/zk/viewkey?wallet=nope", { token: owner.token })), "invalid_wallet");
    assert.equal((await s.call("DELETE", "/zk/share", { token: owner.token })).status, 405);
  } finally { s.close(); }
});

test("page: share form state and the share target check", () => {
  let st = initialSocial();
  assert.equal(st.shareAsk, null);
  st = reduceSocial(st, { type: "ask-share", account: "A1" });
  assert.equal(st.shareAsk, "A1");
  st = reduceSocial(st, { type: "cancel-share" });
  assert.equal(st.shareAsk, null);
  st = reduceSocial(reduceSocial(st, { type: "ask-share", account: "A1" }), { type: "shared", account: "A1", viewer: "V1", at: 1 });
  assert.equal(st.shareAsk, null);
  assert.equal(sharedWith(st, "A1"), "V1");
  st = reduceSocial(st, { type: "shared", account: "A1", viewer: "V2", at: 2 });
  assert.equal(sharedWith(st, "A1"), "V2", "one viewer per position");
  assert.equal(st.given.length, 1);
  st = reduceSocial(st, { type: "unshared", account: "A1" });
  assert.equal(sharedWith(st, "A1"), null);
  const isAddr = (a) => a.length >= 32;
  assert.deepEqual(parseShareTarget("  ", "Me", isAddr).ok, false);
  assert.deepEqual(parseShareTarget("x", "Me", isAddr).ok, false);
  const me = "M".repeat(40);
  assert.equal(parseShareTarget(` ${me} `, me, isAddr).ok, false);
  assert.deepEqual(parseShareTarget(` ${"V".repeat(40)} `, me, isAddr), { ok: true, viewer: "V".repeat(40) });
});

test("page client: sharing sends only the sealed box, never the position", async () => {
  const sent = [];
  const vk = new Uint8Array(32).fill(5);
  const viewerU = newUser();
  const signedVk = vkBody(viewerU, vk);
  const fakeFetch = async (url, init) => {
    sent.push({ url, method: init?.method, body: init?.body });
    if (url.endsWith("/auth/nonce")) return { status: 200, json: async () => ({ message: signInFor("OwnerW") }) };
    if (url.endsWith("/auth/verify")) return { status: 200, json: async () => ({ token: "tok" }) };
    if (url.includes("/zk/viewkey?wallet=")) return { status: 200, json: async () => ({ wallet: viewerU.wallet, viewKey: signedVk.viewKey, signature: signedVk.signature }) };
    if (url.endsWith("/zk/shares")) return { status: 200, json: async () => ({ received: [{ account: "A", owner: "O", coin: "SOL", box: b64(new Uint8Array(96).fill(1)), sharedAt: 5 }, { account: 1 }], given: [{ account: "A2", viewer: "V2", sharedAt: 6 }] }) };
    return { status: 200, json: async () => ({ ok: true, removed: true }) };
  };
  const api = createSocialApi({ base: "http://social.test", domain: "app.ringside.test", fetch: fakeFetch, sign: async () => new Uint8Array(64).fill(7) });
  await api.signIn("OwnerW");
  assert.deepEqual(await api.viewKeyOf(viewerU.wallet, { domain: DOMAIN, programId: VK_PROGRAM, cluster: VK_CLUSTER }), { key: vk, fingerprint: viewKeyFingerprint(vk) });
  assert.equal(viewKeyFingerprint(vk).length, 16);
  const box = new Uint8Array(96).fill(9);
  await api.share("A", "V", box);
  assert.deepEqual(JSON.parse(sent.at(-1).body), { account: "A", viewer: "V", box: b64(box) });
  assert.equal(await api.unshare("A"), true);
  const sh = await api.shares();
  assert.equal(sh.received.length, 1, "malformed rows are dropped");
  assert.deepEqual(sh.received[0].box, new Uint8Array(96).fill(1));
  assert.deepEqual(sh.given, [{ account: "A2", viewer: "V2", sharedAt: 6 }]);
});

// ---- OC-02: view keys are bound to the viewer's wallet ----
test("OC-02: a valid signed view key is accepted and returned with its signature; the fingerprint is 8 hex of SHA-256", async () => {
  const s = await setup();
  try {
    const viewer = await s.login(), reader = await s.login();
    const pub = viewPublicKey(await viewKeysFor(21));
    const body = vkBody(viewer, pub);
    assert.equal((await s.call("POST", "/zk/viewkey", { token: viewer.token, body })).status, 200);
    const got = (await s.call("GET", `/zk/viewkey?wallet=${viewer.wallet}`, { token: reader.token })).json;
    assert.deepEqual(got, { wallet: viewer.wallet, viewKey: body.viewKey, signature: body.signature });
    assert.ok(verifyViewKey({ domain: DOMAIN, programId: VK_PROGRAM, cluster: VK_CLUSTER, wallet: viewer.wallet, viewKey: pub, signature: Buffer.from(got.signature, "base64") }));
    const { createHash } = await import("node:crypto");
    assert.equal(viewKeyFingerprint(pub), createHash("sha256").update(pub).digest("hex").slice(0, 16));
    assert.match(viewKeyFingerprint(pub), /^[0-9a-f]{16}$/);
  } finally { s.close(); }
});

test("OC-02: the server rejects a POST whose signature does not verify (wrong key, wrong wallet, wrong cluster or program, missing, malformed)", async () => {
  const s = await setup();
  try {
    const viewer = await s.login(), other = newUser();
    const pub = viewPublicKey(await viewKeysFor(22)), pub2 = viewPublicKey(await viewKeysFor(23));
    const post = (body) => s.call("POST", "/zk/viewkey", { token: viewer.token, body });
    const good = vkBody(viewer, pub);
    // A signature over another key.
    assert.equal(code(await post({ viewKey: b64(pub2), signature: good.signature })), "invalid_view_key_signature");
    // Signed by another wallet.
    assert.equal(code(await post(vkBody(other, pub))), "invalid_view_key_signature");
    // Text naming another wallet, cluster, or the wrong text entirely.
    assert.equal(code(await post(vkBody(viewer, pub, { wallet: other.wallet }))), "invalid_view_key_signature");
    assert.equal(code(await post(vkBody(viewer, pub, { cluster: "mainnet" }))), "invalid_view_key_signature");
    assert.equal(code(await post({ viewKey: b64(pub), signature: b64(viewer.signMsg("hello")) })), "invalid_view_key_signature");
    // Missing or malformed signature.
    assert.equal(code(await post({ viewKey: b64(pub) })), "invalid_view_key_signature");
    assert.equal(code(await post({ viewKey: b64(pub), signature: "AAAA" })), "invalid_view_key_signature");
    assert.equal(code(await post({ ...good, extra: 1 })), "invalid_view_key");
    // Nothing was stored by any of them.
    assert.equal(s.store.database.prepare("SELECT COUNT(*) AS n FROM zk_viewkeys").get().n, 0);
    assert.equal((await post(good)).status, 200);
  } finally { s.close(); }
});

test("OC-02: a view key stored without a signature reads as missing (and sharing to it is refused); re-publishing with a signature fixes it", async () => {
  const s = await setup();
  try {
    const owner = await s.login(), viewer = await s.login();
    const account = await s.putAccount(owner, { side: 1 });
    const vs = await viewKeysFor(24), pub = viewPublicKey(vs);
    // A row as the old server wrote it: key, no signature.
    s.store.database.prepare("INSERT INTO zk_viewkeys (wallet, view_key, updated_at) VALUES (?, ?, ?)").run(viewer.wallet, b64(pub), 1);
    assert.equal(s.store.getZkViewKey(viewer.wallet), null);
    assert.deepEqual((await s.call("GET", `/zk/viewkey?wallet=${viewer.wallet}`, { token: owner.token })).json, { wallet: viewer.wallet, viewKey: null, signature: null });
    const box = sealShare(pkOf(account), pkOf(viewer.wallet), pub, { side: 1, N, tierIndex: 0, widthBps: 1000 });
    assert.equal(code(await s.call("POST", "/zk/share", { token: owner.token, body: { account, viewer: viewer.wallet, box: b64(box) } })), "no_view_key");
    assert.equal((await s.call("POST", "/zk/viewkey", { token: viewer.token, body: vkBody(viewer, pub) })).status, 200);
    assert.equal(s.store.getZkViewKey(viewer.wallet).viewKey, b64(pub));
    assert.equal((await s.call("POST", "/zk/share", { token: owner.token, body: { account, viewer: viewer.wallet, box: b64(box) } })).status, 200);
  } finally { s.close(); }
});

test("OC-02: the store migration adds the signature column to an older database and keeps the old rows (as unsigned)", () => {
  const dir = mkdtempSync(join(tmpdir(), "vk-mig-"));
  const file = join(dir, "social.db");
  try {
    const old = new DatabaseSync(file);
    old.exec("CREATE TABLE zk_viewkeys (wallet TEXT PRIMARY KEY, view_key TEXT NOT NULL, updated_at INTEGER NOT NULL)");
    old.prepare("INSERT INTO zk_viewkeys VALUES (?, ?, ?)").run("W1", b64(new Uint8Array(32).fill(1)), 5);
    old.close();
    const store = new SocialStore(file);
    try {
      assert.ok(store.database.prepare("PRAGMA table_info(zk_viewkeys)").all().some((c) => c.name === "view_sig"));
      assert.equal(store.database.prepare("SELECT COUNT(*) AS n FROM zk_viewkeys").get().n, 1);
      assert.equal(store.getZkViewKey("W1"), null, "unsigned: missing");
      store.setZkViewKey("W1", b64(new Uint8Array(32).fill(2)), b64(new Uint8Array(64)), 9);
      assert.deepEqual(store.getZkViewKey("W1"), { viewKey: b64(new Uint8Array(32).fill(2)), signature: b64(new Uint8Array(64)) });
    } finally { store.close(); }
    new SocialStore(file).close(); // a second open is fine (the column already exists)
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("OC-02: the sharer refuses a key the server substituted, before sealing; a valid signed key passes; an unsigned one is missing", async () => {
  const viewer = newUser(), attacker = newUser();
  const real = viewPublicKey(await viewKeysFor(31)), fake = viewPublicKey(await viewKeysFor(32));
  const ctx = { domain: DOMAIN, programId: VK_PROGRAM, cluster: VK_CLUSTER };
  const mk = (reply) => createSocialApi({
    base: "http://social.test", domain: "app.ringside.test", sign: async () => new Uint8Array(64),
    fetch: async (url) => url.endsWith("/auth/nonce") ? { status: 200, json: async () => ({ message: signInFor("OwnerW") }) }
      : url.endsWith("/auth/verify") ? { status: 200, json: async () => ({ token: "t" }) } : { status: 200, json: async () => reply },
  });
  const signedIn = async (reply) => { const a = mk(reply); await a.signIn("OwnerW"); return a; };
  // valid
  let a = await signedIn({ wallet: viewer.wallet, ...vkBody(viewer, real) });
  assert.deepEqual((await a.viewKeyOf(viewer.wallet, ctx)).key, real);
  // the server swaps in its own key, with a signature it made itself (or one copied from the real key)
  for (const reply of [
    { viewKey: b64(fake), signature: vkBody(attacker, fake).signature },
    { viewKey: b64(fake), signature: vkBody(viewer, real).signature },
    { viewKey: b64(fake), signature: b64(new Uint8Array(64)) },
  ]) {
    a = await signedIn({ wallet: viewer.wallet, ...reply });
    await assert.rejects(() => a.viewKeyOf(viewer.wallet, ctx), (e) => e.code === "bad_view_key" && /could not be verified/.test(e.message));
  }
  // a key signed for another cluster or program does not verify either
  a = await signedIn({ wallet: viewer.wallet, ...vkBody(viewer, real, { cluster: "mainnet" }) });
  await assert.rejects(() => a.viewKeyOf(viewer.wallet, ctx), (e) => e.code === "bad_view_key");
  // unsigned or absent: missing, not an error
  a = await signedIn({ wallet: viewer.wallet, viewKey: b64(real), signature: null });
  assert.equal(await a.viewKeyOf(viewer.wallet, ctx), null);
  a = await signedIn({ wallet: viewer.wallet, viewKey: null, signature: null });
  assert.equal(await a.viewKeyOf(viewer.wallet, ctx), null);
});

const MARKETS_REPLY = { markets: [], programId: VK_PROGRAM, cluster: VK_CLUSTER, domain: DOMAIN };
const publishApi = (user, signed, sent, marketsReply = MARKETS_REPLY, signFn) => createSocialApi({
  base: "http://social.test", domain: DOMAIN, sign: async (m) => { signed.push(m); return signFn ? signFn(m) : user.signMsg(m); },
  fetch: async (url, init) => {
    sent.push({ url, method: init?.method, body: init?.body });
    if (url.endsWith("/auth/nonce")) return { status: 200, json: async () => ({ message: signInFor("OwnerW", DOMAIN) }) };
    if (url.endsWith("/zk/markets")) return { status: 200, json: async () => marketsReply };
    return { status: 200, json: async () => ({ token: "t", ok: true }) };
  },
});

test("OC-02/M3: publishing signs the exact view-key text (with its domain line) and posts the key with that signature", async () => {
  const user = newUser();
  const pub = viewPublicKey(await viewKeysFor(33));
  const signed = [], sent = [];
  const api = publishApi(user, signed, sent);
  await api.signIn("OwnerW");
  signed.length = 0;
  await api.publishViewKey(pub, { domain: DOMAIN, programId: VK_PROGRAM, cluster: VK_CLUSTER, wallet: user.wallet });
  const hex = Buffer.from(pub).toString("hex");
  assert.deepEqual(signed, [`Ringside view key v1\ndomain: ${DOMAIN}\nprogram: ${VK_PROGRAM}\ncluster: ${VK_CLUSTER}\nwallet: ${user.wallet}\nkey: ${hex}`]);
  const posted = JSON.parse(sent.at(-1).body);
  assert.deepEqual(posted, { viewKey: b64(pub), signature: b64(user.signMsg(signed[0])) });
});

test("M3: the view-key text is byte-exact for a fixed fixture", () => {
  const key = Uint8Array.from({ length: 32 }, (_, i) => i);
  assert.equal(
    viewKeyMessage("app.ringsideperps.com", "11111111111111111111111111111111", "devnet", "Vote111111111111111111111111111111111111111", key),
    "Ringside view key v1\ndomain: app.ringsideperps.com\nprogram: 11111111111111111111111111111111\ncluster: devnet\nwallet: Vote111111111111111111111111111111111111111\nkey: 000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
  );
});

test("M3: a view-key signature made for another site's domain is rejected by the server", async () => {
  const s = await setup();
  try {
    const viewer = await s.login();
    const pub = viewPublicKey(await viewKeysFor(41));
    assert.equal(code(await s.call("POST", "/zk/viewkey", { token: viewer.token, body: vkBody(viewer, pub, { domain: "evil.example" }) })), "invalid_view_key_signature");
    assert.equal((await s.call("POST", "/zk/viewkey", { token: viewer.token, body: vkBody(viewer, pub) })).status, 200);
  } finally { s.close(); }
});

test("I1: GET /zk/markets tells the page which program, cluster and domain the service checks view keys against", async () => {
  const s = await setup({ programId: "Vote111111111111111111111111111111111111111" });
  try {
    const j = (await s.call("GET", "/zk/markets")).json;
    assert.equal(j.programId, "Vote111111111111111111111111111111111111111");
    assert.equal(j.cluster, "devnet");
    assert.equal(j.domain, DOMAIN);
    assert.ok(Array.isArray(j.markets));
  } finally { s.close(); }
});

test("I1: a program, cluster or domain mismatch is found before any wallet prompt", async () => {
  const user = newUser();
  const pub = viewPublicKey(await viewKeysFor(42));
  const ctx = { domain: DOMAIN, programId: VK_PROGRAM, cluster: VK_CLUSTER, wallet: user.wallet };
  for (const reply of [
    { ...MARKETS_REPLY, cluster: "mainnet" },
    { ...MARKETS_REPLY, programId: "Vote111111111111111111111111111111111111111" },
    { ...MARKETS_REPLY, domain: "other.example" },
    { markets: [] }, // an old service that does not say
  ]) {
    const signed = [], sent = [];
    const api = publishApi(user, signed, sent, reply);
    await api.signIn("OwnerW");
    await assert.rejects(() => api.publishViewKey(pub, ctx), (e) => e.code === "view_key_config" && e.message.length > 20);
    assert.equal(signed.length, 1, "only the social sign-in itself was signed; nothing for the view key");
    assert.ok(!sent.some((x) => x.url.endsWith("/zk/viewkey")), "and nothing was posted");
  }
  assert.equal(viewKeyConfigProblem(MARKETS_REPLY, ctx), null);
});

test("I1: one declined prompt means exactly one prompt until the user acts; the button tries again", async () => {
  const user = newUser();
  const pub = viewPublicKey(await viewKeysFor(43));
  const ctx = { domain: DOMAIN, programId: VK_PROGRAM, cluster: VK_CLUSTER, wallet: user.wallet };
  let prompts = 0, decline = true;
  const calls = [];
  const api = {
    viewKeyOf: async () => null,
    publishViewKey: async () => { prompts++; if (decline) throw new SocialError(0, "wallet", "User rejected the request."); calls.push("ok"); },
  };
  const pub1 = createViewKeyPublisher(api);
  assert.equal(await pub1.ensure(pub, ctx), "failed");
  assert.equal(prompts, 1);
  assert.match(pub1.error, /could not be set up/);
  for (let i = 0; i < 10; i++) assert.equal(await pub1.ensure(pub, ctx), "failed"); // the 30 s timer firing again and again
  assert.equal(prompts, 1, "no further prompt");
  decline = false;
  assert.equal(await pub1.ensure(pub, ctx, true), "ready", "the user's button");
  assert.equal(prompts, 2);
  assert.equal(await pub1.ensure(pub, ctx), "ready");
  assert.equal(prompts, 2, "ready: nothing more to ask");
  // A new sign-in is a new chance, once.
  pub1.reset();
  decline = true;
  assert.equal(await pub1.ensure(pub, ctx), "failed");
  assert.equal(await pub1.ensure(pub, ctx), "failed");
  assert.equal(prompts, 3);
  // A signed key the service already holds, equal to ours, is not re-signed.
  const held = createViewKeyPublisher({ viewKeyOf: async () => ({ key: pub, fingerprint: "x" }), publishViewKey: async () => { throw new Error("must not sign"); } });
  assert.equal(await held.ensure(pub, ctx), "ready");
  // The server refusing the signature gives its own plain message.
  const refused = createViewKeyPublisher({ viewKeyOf: async () => null, publishViewKey: async () => { throw new SocialError(400, "invalid_view_key_signature", "x"); } });
  assert.equal(await refused.ensure(pub, ctx), "failed");
  assert.match(refused.error, /did not accept the view key's signature/);
});

test("I1: the page publishes only through the once-per-sign-in publisher; the retry button is the only manual path", () => {
  const main = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  assert.ok(!/socialApi\.publishViewKey\(/.test(main), "the page never calls publishViewKey directly");
  assert.equal([...main.matchAll(/viewKeys\.ensure\(/g)].length, 1, "one call site");
  assert.match(main, /viewKeys\.ensure\(viewPublicKey\(keys\.viewSecret\), viewCtx\(\), manual\)/);
  assert.match(main, /await setupViewing\(false\)/, "the timer path is never manual");
  assert.match(main, /setupViewing: \(\) => void setupViewing\(true\)/);
  const view = readFileSync(new URL("../app/private/view.ts", import.meta.url), "utf8");
  assert.equal([...view.matchAll(/hd\.setupViewing/g)].length, 1);
  assert.match(view, /COPY\.viewingButton/);
  assert.equal(COPY.viewingButton, "Set up private viewing");
  // A new sign-in and a disconnect reset the publisher.
  assert.ok(main.slice(main.indexOf("async function signIn("), main.indexOf("function selectMarket(")).includes("viewKeys.reset()"));
  assert.ok(main.slice(main.indexOf("function disconnect()")).split("\n}\n")[0].includes("viewKeys.reset()"));
});

test("M4: the fingerprint is 16 hex of the key sealed to, kept across share-list refreshes, never re-read from the server", () => {
  let st = reduceSocial(initialSocial(), { type: "shared", account: "A1", viewer: "V1", at: 1, fingerprint: "0123456789abcdef" });
  assert.equal(sharedFingerprint(st, "A1"), "0123456789abcdef");
  st = reduceSocial(st, { type: "shares", received: [], given: [{ account: "A1", viewer: "V1", sharedAt: 1 }, { account: "A2", viewer: "V1", sharedAt: 2 }] });
  assert.equal(sharedFingerprint(st, "A1"), "0123456789abcdef", "kept");
  assert.equal(sharedFingerprint(st, "A2"), null, "unknown (not shared in this session)");
  st = reduceSocial(st, { type: "shares", received: [], given: [{ account: "A1", viewer: "V9", sharedAt: 3 }] });
  assert.equal(sharedFingerprint(st, "A1"), null, "another viewer: the old fingerprint does not carry over");
  const main = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  const sync = main.slice(main.indexOf("async function syncSharing("), main.indexOf("/** Called only by the share form's button"));
  assert.ok(!sync.includes("viewKeyOf("), "syncSharing no longer reads other wallets' current keys");
  assert.match(main, /fingerprint: viewer\.fingerprint/);
});

test("M6: the pinned domain is used when set; another host is refused; dev falls back to the page's host", () => {
  assert.deepEqual(resolveDomain("app.ringsideperps.com", "app.ringsideperps.com"), { domain: "app.ringsideperps.com", ok: true });
  assert.deepEqual(resolveDomain(" App.RingsidePerps.com ", "app.ringsideperps.com"), { domain: "app.ringsideperps.com", ok: true });
  assert.deepEqual(resolveDomain("app.ringsideperps.com", "evil.example"), { domain: "app.ringsideperps.com", ok: false });
  assert.deepEqual(resolveDomain("", "localhost:5173"), { domain: "localhost:5173", ok: true });
  const main = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  assert.match(main, /import\.meta\.env\.VITE_RINGSIDE_DOMAIN/);
  assert.match(main, /signInMessageV2\(programId, CLUSTER, siteDomain\.domain, external\.account\.address\)/);
  assert.ok(!/location\.host,\s*external/.test(main));
  const fn = (name) => { const a = main.indexOf(`async function ${name}(`); return main.slice(a, main.indexOf("\n}\n", a)); };
  for (const name of ["signIn"]) {
    const b = fn(name);
    assert.ok(b.indexOf("!siteDomain.ok") > 0 && b.indexOf("!siteDomain.ok") < b.indexOf("signMessage") || (b.indexOf("!siteDomain.ok") > 0 && b.indexOf("!siteDomain.ok") < b.indexOf("dispatch({ type: \"signing\" })")), name);
  }
  assert.ok(fn("setupViewing").indexOf("!siteDomain.ok") > 0 && fn("setupViewing").indexOf("!siteDomain.ok") < fn("setupViewing").indexOf("viewKeys.ensure"));
  assert.match(main, /if \(!siteDomain\.ok\) dispatch\(\{ type: "error", message: RINGSIDE_DOMAIN_ERROR \}\)/, "a warning on connect");
  const docs = readFileSync(new URL("../../docs/zk-devnet.md", import.meta.url), "utf8");
  assert.equal([...docs.matchAll(/VITE_PAPER_ONLY=1 VITE_ZK_PILOT=1 VITE_NETWORK=mainnet VITE_RINGSIDE_DOMAIN=app\.ringsideperps\.com/g)].length, 2, "both build commands pin it");
  assert.match(docs, /must never change while any position is open/);
});

test("M7: view-key signatures are verified with zip215 off (strict RFC 8032 encodings)", () => {
  const src = readFileSync(new URL("../src/zk/viewkeymsg.ts", import.meta.url), "utf8");
  assert.match(src, /ed25519\.verify\([^;]*\{ zip215: false \}\)/);
  const u = newUser();
  const pub = viewPublicKey(Uint8Array.from({ length: 32 }, (_, i) => i + 1));
  const sig = u.signMsg(viewKeyMessage(DOMAIN, VK_PROGRAM, VK_CLUSTER, u.wallet, pub));
  const ok = { domain: DOMAIN, programId: VK_PROGRAM, cluster: VK_CLUSTER, wallet: u.wallet, viewKey: pub, signature: new Uint8Array(sig) };
  assert.equal(verifyViewKey(ok), true);
  assert.equal(verifyViewKey({ ...ok, domain: "evil.example" }), false);
  // A signature with S replaced by S + L (a non-canonical encoding) is refused.
  const L = 2n ** 252n + 27742317777372353535851937790883648493n;
  const bad = Uint8Array.from(sig);
  let S = 0n; for (let i = 31; i >= 0; i--) S = (S << 8n) | BigInt(bad[32 + i]);
  S += L; for (let i = 0; i < 32; i++) { bad[32 + i] = Number(S & 0xffn); S >>= 8n; }
  assert.equal(verifyViewKey({ ...ok, signature: bad }), false);
});

test("M2: an unknown ZK_CLUSTER (such as mainnet-beta) disables /zk with the one fixed warning, never falling back to devnet", async () => {
  const kp = Keypair.generate().publicKey.toBase58(), mk = Keypair.generate().publicKey.toBase58();
  const idlPath = new URL("../../target/idl/ringside_zk_perps.json", import.meta.url).pathname;
  const env = { ZK_ENABLED: "1", ZK_RPC_URL: "https://rpc.example/?api-key=SECRETKEY", ZK_PROGRAM_ID: kp, ZK_MARKETS: `${mk}:sol`, ZK_IDL_PATH: idlPath };
  const conn = { getAccountInfo: async () => ({ executable: true }) };
  for (const bad of ["mainnet-beta", "Mainnet", "testnet", "main net"]) {
    const warns = [];
    assert.equal(await startZk({ ...env, ZK_CLUSTER: bad }, (l) => warns.push(l), conn), null, bad);
    assert.equal(warns.length, 1);
    assert.match(warns[0], /\(cluster\)/);
    assert.ok(!warns[0].includes(bad) && !warns[0].includes("SECRETKEY"), "no env value in the log");
  }
  assert.equal((await startZk({ ...env, ZK_CLUSTER: "" }, () => {}, conn)).cluster, "devnet", "blank is the default");
  assert.equal((await startZk({ ...env, ZK_CLUSTER: " mainnet " }, () => {}, conn)).cluster, "mainnet");
});

test("OC-02: the page shares only through the verified lookup and shows the fingerprint", () => {
  const main = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  const a = main.indexOf("async function doShare("), body = main.slice(a, main.indexOf("async function doUnshare("));
  assert.ok(body.indexOf("socialApi.viewKeyOf(t.viewer, ") > 0 && body.indexOf("socialApi.viewKeyOf(") < body.indexOf("sealShare("), "verified lookup comes before sealing");
  assert.ok(!main.includes("setViewKey("), "the unsigned publish call is gone from the page");
  const view = readFileSync(new URL("../app/private/view.ts", import.meta.url), "utf8");
  assert.match(view, /Shared with \$\{shortAddr\(viewer\)\}\$\{fp \?/);
});

test("follow-up 1: a second ensure while a wallet prompt is pending returns the same promise; one prompt only", async () => {
  const pub = viewPublicKey(await viewKeysFor(51));
  const ctx = { domain: DOMAIN, programId: VK_PROGRAM, cluster: VK_CLUSTER, wallet: newUser().wallet };
  let prompts = 0, release;
  const gate = new Promise((r) => { release = r; });
  const p = createViewKeyPublisher({ viewKeyOf: async () => null, publishViewKey: async () => { prompts++; await gate; } });
  const a = p.ensure(pub, ctx, true), b = p.ensure(pub, ctx, true), c = p.ensure(pub, ctx);
  assert.equal(p.pending, true);
  assert.strictEqual(a, b, "the same promise");
  assert.strictEqual(a, c);
  await new Promise((r) => setImmediate(r));
  assert.equal(prompts, 1);
  release();
  assert.deepEqual(await Promise.all([a, b, c]), ["ready", "ready", "ready"]);
  assert.equal(prompts, 1);
  assert.equal(p.pending, false);
  // A failure while pending also settles every waiter once, then the button may try again.
  const f = createViewKeyPublisher({ viewKeyOf: async () => null, publishViewKey: async () => { prompts++; throw new SocialError(0, "wallet", "declined"); } });
  const [x, y] = await Promise.all([f.ensure(pub, ctx, true), f.ensure(pub, ctx, true)]);
  assert.deepEqual([x, y], ["failed", "failed"]);
  assert.equal(prompts, 2);
  // A reset while a prompt is pending (new sign-in) is not overwritten by the old attempt.
  let rel2; const g2 = new Promise((r) => { rel2 = r; });
  const r = createViewKeyPublisher({ viewKeyOf: async () => null, publishViewKey: async () => { await g2; } });
  const old = r.ensure(pub, ctx, true);
  r.reset(); rel2(); await old;
  assert.equal(r.status, "unknown");
  assert.equal(r.pending, false);
  const main = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  assert.match(main, /if \(manual && !viewKeys\.pending\) sdispatch\(\{ type: "viewing", status: "pending"/);
  const view = readFileSync(new URL("../app/private/view.ts", import.meta.url), "utf8");
  assert.match(view, /disabled: !!st\.busy \|\| st\.viewing === "pending"/);
  assert.match(view, /st\.viewing === "pending" \? "Waiting for your wallet…" : COPY\.viewingButton/);
  assert.equal(reduceSocial(initialSocial(), { type: "viewing", status: "pending", error: null }).viewing, "pending");
});

test("follow-up 2: the faucet claim refuses on a host other than the pinned one, before anything is signed", () => {
  const main = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  const a = main.indexOf("async function claimFaucet("), body = main.slice(a, main.indexOf("\n}\n", a));
  assert.ok(body.includes("!siteDomain.ok"), "checked");
  assert.ok(body.indexOf("!siteDomain.ok") < body.indexOf("faucetApi.claim("), "before the claim signs");
  assert.ok(body.indexOf("!siteDomain.ok") < body.indexOf("busy: true"), "before the busy state");
  assert.match(body, /RINGSIDE_DOMAIN_ERROR/);
});

test("a public position of a market that is no longer listed is left out, also when its account cannot be found", async () => {
  const s = await setup();
  try {
    const u = await s.publicUser();
    assert.equal((await s.call("GET", "/zk/public")).json.positions.length, 1);
    s.store.database.prepare("UPDATE zk_positions SET market = ?").run("MarketOfAnOlderProgram");
    s.chain.delete(u.account);
    assert.deepEqual((await s.call("GET", "/zk/public")).json.positions, []);
  } finally { s.close(); }
});

// ---- the commitment of a new opening -----------------------------------------------------------------------------------------------
test("social-zk: reveal and thesis accept the new opening and refuse the old formula", async () => {
  const s = await setup();
  try {
    const u = await s.login();
    const keys = await deriveKeys(new Uint8Array(64).fill(3));
    const plain = { side: 1, N, tierIndex: 0, widthBps: 1500 };
    const account = newAccount();
    const o = await newOpening(keys, new PublicKey(account), plain);
    const view = { owner: u.wallet, market: "MarketKey1", coin: "SOL", entryQ64: 100n * Q, collateral: 99_000_000n, tierIndex: 0, status: "open", closeMarkQ64: 0n, markQ64: 110n * Q };
    const reveal = () => s.call("POST", "/zk/reveal", { token: u.token, body: s.revealBody(account, u, { posSecret: o.posSecret, side: 1, N, salt: o.salt }) });
    const nonce = thesisNonce(keys.memoKey, account);
    const prove = (id) => s.call("POST", "/zk/thesis/prove", { token: u.token, body: { id, side: 1, nonce, posSecret: String(o.posSecret), N: String(N), salt: String(o.salt) } });
    // The untagged commitment the previous client would have made from the same numbers.
    const old = poseidonBls12381(0n, [o.posSecret, 1n, N, o.salt]);
    s.chain.set(account, { ...view, commitment: be32(old) });
    assert.equal(code(await reveal()), "opening_mismatch");
    let r = await s.call("POST", "/zk/thesis", { token: u.token, body: { coin: "SOL", text: "short", sealed: { account, hash: sealHash(account, 1, nonce) } } });
    assert.equal(r.status, 200, r.text);
    s.chain.set(account, { ...view, commitment: be32(old), status: "closed", closeMarkQ64: 90n * Q });
    assert.equal(code(await prove(r.json.id)), "opening_mismatch");
    // The new opening is accepted by both.
    s.chain.set(account, { ...view, commitment: be32(o.commitment) });
    r = await s.call("POST", "/zk/thesis", { token: u.token, body: { coin: "SOL", text: "short", sealed: { account, hash: sealHash(account, 1, nonce) } } });
    assert.equal(r.status, 200, r.text);
    s.chain.set(account, { ...view, commitment: be32(o.commitment), status: "closed", closeMarkQ64: 90n * Q });
    assert.equal((await prove(r.json.id)).status, 200);
    s.chain.set(account, { ...view, commitment: be32(o.commitment) });
    assert.equal((await reveal()).status, 200);
  } finally { s.close(); }
});

test("the feed says whether it is complete, so the page never treats a cut-off list as the whole one", async () => {
  const s = await setup();
  try {
    const u = await s.publicUser();
    assert.equal((await s.call("GET", "/zk/public?market=SOL")).json.complete, true);
    for (let i = 0; i < 50; i++) s.store.addZkThesis({ wallet: u.wallet, coin: "SOL", text: `t${i}`, target: null, invalidation: null, account: null, createdAt: s.t, commitment: null, sealedAccount: null, sealedCommitment: null, sealedHash: null });
    assert.equal((await s.call("GET", "/zk/public?market=SOL")).json.complete, false);
  } finally { s.close(); }
});
