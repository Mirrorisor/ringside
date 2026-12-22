// Agent access plan PR 5: paid agent reads over the free limit.
import test from "node:test";
import assert from "node:assert/strict";
import { SqliteStore } from "../dist/indexer/store.js";
import { createIndexerServer } from "../dist/indexer/server.js";
import { summarizeMarket } from "../dist/indexer/agent-api.js";
import { PaidReads, DEVNET_READ_PRICE } from "../dist/indexer/agent-paid.js";

const Q = 1n << 64n;
const raw = { id: 1, markQ64: 100n * Q, fundingIndex: 0n, ratePerHour: 0n, maxRatePerHour: 9n, lastFundingTs: 1, bandBps: 100, maxLev: 5, maintBps: 1000,
  maxNotional: 1n, tiers: [1n], openFee: 1n, closeFee: 1n, rangeWidthsBps: [1500], rangeLifetimeSecs: 86_400, paramsVersion: 1, openAccounts: 3, minPrivatePositions: 5 };
const cfg = { cluster: "devnet", price: DEVNET_READ_PRICE, usdcMint: "Mint1111", treasury: "Treasury1111", feePayer: "FeePayer1111",
  quoteSecret: "x".repeat(32), quoteTtlSeconds: 120, publicUrl: "https://api.example/" };

function settler(ok = true) {
  const calls = [];
  return { calls, async settle(payload, req) {
    calls.push({ payload, req });
    return ok ? { success: true, payer: "Payer", transaction: "Sig", network: req.network, amount: req.amount }
      : { success: false, errorReason: "nonce_spent", errorMessage: "spent", transaction: "", network: req.network };
  } };
}
const enc = (v) => Buffer.from(JSON.stringify(v)).toString("base64");
const dec = (h) => JSON.parse(Buffer.from(h, "base64").toString("utf8"));

test("quote nonces: made here, at this price, before expiry", () => {
  let t = 1_000_000;
  const p = new PaidReads(cfg, settler(), { now: () => t });
  const n = p.quoteNonce();
  assert.equal(p.checkNonce(n), true);
  assert.equal(new PaidReads({ ...cfg, price: 2_000n }, settler(), { now: () => t }).checkNonce(n), false);
  assert.equal(new PaidReads({ ...cfg, quoteSecret: "y".repeat(32) }, settler(), { now: () => t }).checkNonce(n), false);
  assert.equal(p.checkNonce(n.slice(0, -2) + (n.endsWith("AA") ? "AB" : "AA")), false);
  t += 121_000;
  assert.equal(p.checkNonce(n), false);
  assert.throws(() => new PaidReads({ ...cfg, quoteSecret: "short" }, settler()));
  const r = p.requirements(n);
  assert.deepEqual([r.scheme, r.amount, r.payTo, r.extra.feePayer, r.extra.nonce], ["exact", "1000", "Treasury1111", "FeePayer1111", n]);
  assert.equal(p.paymentRequired("/agent/markets").resource.url, "https://api.example/agent/markets");
});

async function serve(paid) {
  const src = { markets: async () => [summarizeMarket("A", raw, 100n * Q, 1)] };
  const server = createIndexerServer({ store: new SqliteStore(":memory:"), webhookSecret: "s", agentMarkets: src, paidReads: paid, rateLimit: { windowMs: 60_000, max: 1 } });
  server.listen(0); await new Promise((r) => server.once("listening", r));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

test("over the free limit: 402 with a quote, then a paid call answers with the payment response", async () => {
  const st = settler();
  const { server, base } = await serve(new PaidReads(cfg, st));
  try {
    // A payment sent under the free limit is not taken.
    const free = await fetch(`${base}/agent/markets`, { headers: { "payment-signature": enc({ x402Version: 2, accepted: {}, payload: {} }) } });
    assert.equal(free.status, 200);
    assert.equal(st.calls.length, 0);
    const q = await fetch(`${base}/agent/markets`);
    assert.equal(q.status, 402);
    const required = dec(q.headers.get("payment-required"));
    assert.equal(required.accepts[0].amount, "1000");
    assert.ok(q.headers.get("retry-after"));
    const payload = { x402Version: 2, accepted: required.accepts[0], payload: { transaction: "AAAA" } };
    const paid = await fetch(`${base}/agent/markets/1`, { headers: { "payment-signature": enc(payload) } });
    assert.equal(paid.status, 200);
    assert.equal((await paid.json()).id, 1);
    assert.equal(dec(paid.headers.get("payment-response")).transaction, "Sig");
    assert.equal(st.calls.length, 1);
    assert.equal(st.calls[0].req.extra.nonce, required.accepts[0].extra.nonce);
    // Unknown market: refused before any payment is taken.
    assert.equal((await fetch(`${base}/agent/markets/9`, { headers: { "payment-signature": enc(payload) } })).status, 404);
    assert.equal(st.calls.length, 1);
    // A forged nonce, or junk in the header, is never settled.
    const forged = { ...payload, accepted: { ...payload.accepted, extra: { ...payload.accepted.extra, nonce: "A".repeat(43) } } };
    const f = await fetch(`${base}/agent/markets`, { headers: { "payment-signature": enc(forged) } });
    assert.equal(f.status, 402);
    assert.equal((await f.json()).error, "quote_invalid");
    assert.equal((await fetch(`${base}/agent/markets`, { headers: { "payment-signature": "%%%" } })).status, 400);
    assert.equal(st.calls.length, 1);
    // Other paths over the limit stay a plain 429.
    assert.equal((await fetch(`${base}/agent/openapi.json`)).status, 429);
    assert.equal((await fetch(`${base}/feed`)).status, 429);
  } finally { server.close(); }
});

test("a refused or failed settle is not served", async () => {
  const { server, base } = await serve(new PaidReads(cfg, settler(false)));
  const down = await serve(new PaidReads(cfg, { settle: async () => { throw new Error("down"); } }));
  try {
    await fetch(`${base}/agent/markets`);
    const q = dec((await fetch(`${base}/agent/markets`)).headers.get("payment-required"));
    const payload = enc({ x402Version: 2, accepted: q.accepts[0], payload: { transaction: "AAAA" } });
    const r = await fetch(`${base}/agent/markets`, { headers: { "payment-signature": payload } });
    assert.equal(r.status, 402);
    assert.equal((await r.json()).error, "nonce_spent");
    await fetch(`${down.base}/agent/markets`);
    const q2 = dec((await fetch(`${down.base}/agent/markets`)).headers.get("payment-required"));
    const r2 = await fetch(`${down.base}/agent/markets`, { headers: { "payment-signature": enc({ x402Version: 2, accepted: q2.accepts[0], payload: {} }) } });
    assert.equal(r2.status, 503);
  } finally { server.close(); down.server.close(); }
});

test("without paid reads, over the limit is still a plain 429", async () => {
  const { server, base } = await serve(undefined);
  try {
    await fetch(`${base}/agent/markets`);
    const r = await fetch(`${base}/agent/markets`);
    assert.equal(r.status, 429);
    assert.equal(r.headers.get("payment-required"), null);
  } finally { server.close(); }
});

test("OC-10: an unconfirmed settle offers no new quote, and the same payment is served once it confirms", async () => {
  let confirmed = false, served = 0;
  const st = { async settle(payload, req) {
    if (!confirmed) return { success: false, errorReason: "unconfirmed", errorMessage: "wait", transaction: "Sig", network: req.network };
    if (served++) return { success: false, errorReason: "nonce_spent", errorMessage: "spent", transaction: "", network: req.network };
    return { success: true, payer: "P", transaction: "Sig", network: req.network, amount: "1000" };
  } };
  const { server, base } = await serve(new PaidReads(cfg, st));
  try {
    await fetch(`${base}/agent/markets`); // the free call
    const q = await fetch(`${base}/agent/markets`);
    const required = dec(q.headers.get("payment-required"));
    const header = enc({ x402Version: 2, accepted: required.accepts[0], payload: { transaction: "AAAA" } });
    const first = await fetch(`${base}/agent/markets/1`, { headers: { "payment-signature": header } });
    assert.equal(first.status, 402);
    assert.equal((await first.json()).error, "unconfirmed");
    assert.equal(first.headers.get("payment-required"), null);
    confirmed = true;
    assert.equal((await fetch(`${base}/agent/markets/1`, { headers: { "payment-signature": header } })).status, 200);
    // A replay of the delivered payment is not served again.
    assert.equal((await fetch(`${base}/agent/markets/1`, { headers: { "payment-signature": header } })).status, 402);
  } finally { server.close(); }
});

// --- Fix round 1 (OC-10 follow-ups) ---
import { MemoryPending } from "../dist/budget.js";

function flaky() {
  const st = { landed: false, calls: 0 };
  st.settle = async (payload, req) => {
    st.calls++;
    return st.landed ? { success: true, payer: "Payer", transaction: "Sig", network: req.network, amount: req.amount }
      : { success: false, errorReason: "unconfirmed", errorMessage: "wait", transaction: "Sig", network: req.network };
  };
  return st;
}
const payFor = (p, tx = "AAAA", over = {}) => ({ x402Version: 2, accepted: p.requirements(), payload: { transaction: tx }, ...over });

test("OC-10: a paid read survives a restart, is bound to its path and payment, and is served once", async () => {
  const st = flaky(), store = new MemoryPending();
  let t = 1_000_000;
  const a = new PaidReads(cfg, st, { now: () => t, store });
  const pay = payFor(a);
  assert.equal((await a.charge("/agent/markets/1", pay)).status, 402);
  // Restart: the claim is in the shared store. Another path, or the same nonce with different payment bytes, is refused.
  const b = new PaidReads(cfg, st, { now: () => t, store });
  assert.equal((await b.charge("/agent/markets/2", pay)).body.error, "nonce_bound");
  assert.equal((await b.charge("/agent/markets/1", { ...pay, payload: { transaction: "FORGED" } })).body.error, "nonce_bound");
  const callsBefore = st.calls;
  // Collected after the quote expired, once the payment lands.
  st.landed = true;
  t += 600_000;
  assert.equal((await b.charge("/agent/markets/1", pay)).ok, true);
  assert.equal(st.calls, callsBefore + 1);
  // A replay of the delivered payment is not served again, even through another instance.
  const c = new PaidReads(cfg, st, { now: () => t, store });
  const again = await c.charge("/agent/markets/1", pay);
  assert.equal(again.ok, false);
  assert.equal(again.body.error, "nonce_spent");
});

test("OC-10: an expired quote with no claim is refused", async () => {
  let t = 1_000_000;
  const p = new PaidReads(cfg, flaky(), { now: () => t, store: new MemoryPending() });
  const pay = payFor(p);
  t += 600_000;
  assert.equal((await p.charge("/agent/markets/1", pay)).body.error, "quote_invalid");
});

// --- Fix round 2 ---
test("OC-10 I-A/I-B: a claimed paid read is collected after a price change and days later, and concurrent retries serve it once", async () => {
  const st = flaky(), store = new MemoryPending();
  let t = 1_000_000;
  const conf = { ...cfg };
  const a = new PaidReads(conf, st, { now: () => t, store });
  const pay = payFor(a);
  assert.equal((await a.charge("/agent/markets/1", pay)).body.error, "unconfirmed");
  st.landed = true;
  conf.price = 5_000n; // the price changed
  t += 3 * 86_400_000; // days later
  const b = new PaidReads(conf, st, { now: () => t, store });
  const outs = await Promise.all([1, 2, 3].map(() => b.charge("/agent/markets/1", pay)));
  assert.equal(outs.filter((o) => o.ok).length, 1, "served once");
  assert.ok(outs.filter((o) => !o.ok).every((o) => o.body.error === "nonce_spent"));
});

test("OC-10: a claim lives longer than the facilitator's 7-day record, and a proven drop frees the quote", async () => {
  const ttls = [];
  const inner = new MemoryPending();
  const store = { add: (k, v, ttl) => (ttls.push(ttl), inner.add(k, v, ttl)), put: (k, v, ttl) => inner.put(k, v, ttl), get: (k) => inner.get(k), del: (k) => inner.del(k) };
  let dropped = false;
  const st = { async settle(p, r) { return { success: false, errorReason: dropped ? "transaction_dropped" : "unconfirmed", errorMessage: "x", transaction: "Sig", network: r.network }; } };
  const p = new PaidReads(cfg, st, { now: () => 1_000_000, store });
  const pay = payFor(p);
  await p.charge("/agent/markets/1", pay);
  assert.ok(ttls.every((x) => x >= 7 * 86_400));
  dropped = true;
  assert.equal((await p.charge("/agent/markets/1", pay)).body.error, "transaction_dropped");
  assert.equal(await inner.get("read-claim:" + pay.accepted.extra.nonce), null);
});

test("OC-10 round 3: a claim is not deleted on nonce_spent (a twin of the payment may be in flight)", async () => {
  const inner = new MemoryPending();
  const st = { async settle(p, r) { return { success: false, errorReason: "nonce_spent", errorMessage: "x", transaction: "", network: r.network }; } };
  const p = new PaidReads(cfg, st, { now: () => 1_000_000, store: inner });
  const pay = payFor(p);
  assert.equal((await p.charge("/agent/markets/1", pay)).body.error, "nonce_spent");
  assert.notEqual(await inner.get("read-claim:" + pay.accepted.extra.nonce), null);
});

// --- AG-M3, AG-L11: nothing is kept or taken for a payment that cannot be served ---
import { HttpSettler } from "../dist/credits/issuer.js";

/** A facilitator with /verify: `state` says what each call answers. */
function checking(state = {}) {
  const calls = { verify: 0, settle: 0 };
  return { calls, state,
    async verify(payload) { calls.verify++; if (state.down) throw new Error("down"); return state.invalid ? { isValid: false, invalidReason: "invalid_memo", invalidMessage: "no" } : { isValid: true, payer: "P" }; },
    async settle(payload, req) { calls.settle++; if (state.throws) throw new Error("timed out");
      return state.refuse ? { success: false, errorReason: state.refuse, errorMessage: "no", transaction: "", network: req.network } : { success: true, payer: "P", transaction: "Sig", network: req.network, amount: req.amount }; },
  };
}
function paidWith(st, o = {}) {
  const store = new MemoryPending();
  const p = new PaidReads(cfg, st, { store, ...o });
  const make = (transaction = "AAAA") => { const accepted = p.requirements(); return { x402Version: 2, accepted, payload: { transaction } }; };
  const claim = (pay) => store.get("read-claim:" + pay.accepted.extra.nonce);
  return { p, make, claim };
}

test("AG-M3: a payment the facilitator would refuse, or cannot check, leaves no claim", async () => {
  const st = checking({ invalid: true });
  const { p, make, claim } = paidWith(st);
  for (const junk of [undefined, "", "x".repeat(9_000), 7]) {
    const pay = make(); pay.payload = { transaction: junk };
    assert.equal((await p.charge("/agent/markets", pay)).ok, false);
    assert.equal(await claim(pay), null);
  }
  assert.equal(st.calls.verify, 0, "a malformed payment is not even sent for checking");
  const bad = make();
  const r = await p.charge("/agent/markets", bad);
  assert.deepEqual([r.ok, r.status, r.body.error], [false, 402, "invalid_memo"]);
  assert.equal(await claim(bad), null);
  st.state.invalid = false; st.state.down = true;
  const unreachable = make();
  assert.equal((await p.charge("/agent/markets", unreachable)).status, 503);
  assert.equal(await claim(unreachable), null);
  assert.equal(st.calls.settle, 0);
});

test("AG-M3: a fresh claim is dropped when the facilitator sent nothing for lack of budget; an older claim is kept", async () => {
  for (const reason of ["daily_budget", "budget_unavailable"]) {
    const st = checking({ refuse: reason });
    const { p, make, claim } = paidWith(st);
    const pay = make();
    assert.equal((await p.charge("/agent/markets", pay)).ok, false);
    assert.equal(await claim(pay), null, reason);
    st.state.refuse = "unconfirmed";
    await p.charge("/agent/markets", pay);
    st.state.refuse = reason;
    await p.charge("/agent/markets", pay);
    assert.ok(await claim(pay), `${reason} after an unconfirmed send`);
    st.state.refuse = undefined;
    assert.equal((await p.charge("/agent/markets", pay)).ok, true);
  }
});

test("AG-M3: unpaid attempts are capped per address; paid ones are not counted", async () => {
  const st = checking();
  const { p, make } = paidWith(st, { unpaid: { max: 3, windowMs: 60_000 } });
  for (let i = 0; i < 5; i++) assert.equal((await p.charge("/agent/markets", make(), "10.0.0.1")).ok, true);
  st.state.invalid = true;
  for (let i = 0; i < 3; i++) assert.equal((await p.charge("/agent/markets", make(), "10.0.0.1")).status, 402);
  const over = await p.charge("/agent/markets", make(), "10.0.0.1");
  assert.equal(over.status, 429);
  assert.equal(st.calls.verify, 8);
  assert.equal((await p.charge("/agent/markets", make(), "10.0.0.2")).status, 402);
});

test("AG-M3: the HTTP settler checks a payment at /verify", async () => {
  const seen = [];
  const h = new HttpSettler("http://f.example", "t", async (url, init) => { seen.push([String(url), init.headers.authorization]); return { ok: true, json: async () => ({ isValid: true, payer: "P" }) }; });
  assert.equal((await h.verify({}, {})).isValid, true);
  assert.deepEqual(seen, [["http://f.example/verify", "Bearer t"]]);
});

test("AG-L11: a read that cannot be served is not charged", async () => {
  const st = settler();
  let down = false;
  const src = { markets: async () => { if (down) throw new Error("source down"); return [summarizeMarket("A", raw, 100n * Q, 1)]; } };
  const server = createIndexerServer({ store: new SqliteStore(":memory:"), webhookSecret: "s", agentMarkets: src, paidReads: new PaidReads(cfg, st), rateLimit: { windowMs: 60_000, max: 1 } });
  server.listen(0); await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fetch(`${base}/agent/markets`);
    const required = dec((await fetch(`${base}/agent/markets`)).headers.get("payment-required"));
    const header = enc({ x402Version: 2, accepted: required.accepts[0], payload: { transaction: "AAAA" } });
    down = true;
    for (const path of ["/agent/markets", "/agent/markets/1"]) assert.equal((await fetch(base + path, { headers: { "payment-signature": header } })).status, 500);
    assert.equal(st.calls.length, 0);
    down = false;
    assert.equal((await fetch(`${base}/agent/markets`, { headers: { "payment-signature": header } })).status, 200);
  } finally { server.close(); }
});
