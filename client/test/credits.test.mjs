// Blind-signed credits (agents spec section 6): RSA blind signatures, monthly keys, the issuer, the kit
// and spending, end to end against the facilitator with a fake RPC (no network).
// Run: npx tsc --outDir dist && node --test test/credits.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createPublicKey, randomBytes, constants, privateDecrypt } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, statSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSigner } from "@solana/kit";
import { blind, blindSign, finalize, verifySignature, emsaPssEncode, BlindRsaError } from "../dist/credits/blindrsa.js";
import { KeyStore, creditMessage, encodeCredit, keyIdOf, monthOf, nextMonth, prevMonth, validUntil, publishKey, readPublishedKey, burnKey } from "../dist/credits/keys.js";
import { CreditVerifier } from "../dist/credits/spend.js";
import { PinnedKeys, pinEntry } from "../dist/credits/pinned.js";
import { Issuer, createIssuerServer, KEY_LIST_PATH } from "../dist/credits/issuer.js";
import { CreditWallet, buildExactPayment, associatedTokenAddress, rpcPaymentOutcome } from "../dist/credits/kit.js";
import { spendCredits } from "../dist/zk/watchtower-api.js";
import { Facilitator, X402_NETWORKS, DEVNET_USDC } from "../dist/facilitator.js";
import { MemorySpent, MemoryBudget, MemoryPending } from "../dist/budget.js";

const rsa = () => generateKeyPairSync("rsa", { modulusLength: 2048, publicExponent: 65537 });
const tmp = () => mkdtempSync(join(tmpdir(), "credits-"));
const DEC = Date.parse("2026-12-14T06:00:00Z");

test("blind RSA: a finished signature is a plain RSASSA-PSS-SHA384 signature on the message", () => {
  const { privateKey, publicKey } = rsa();
  const msg = Buffer.from("ringside test message");
  const a = blind(publicKey, msg);
  const b = blind(publicKey, msg);
  assert.notDeepEqual(a.blinded, b.blinded, "the same message blinds differently each time");
  const sig = finalize(publicKey, msg, blindSign(privateKey, a.blinded), a.inv);
  assert.equal(sig.length, 256);
  assert.equal(verifySignature(publicKey, msg, sig), true);
  assert.equal(verifySignature(publicKey, Buffer.from("another message"), sig), false);
  // The issuer's view (blinded message, blind signature) is not the signature on the message.
  assert.notDeepEqual(blindSign(privateKey, a.blinded), sig);
});

test("blind RSA: our PSS encoding signed raw is accepted by Node's PSS verifier", () => {
  const { privateKey, publicKey } = rsa();
  const msg = randomBytes(80);
  const em = emsaPssEncode(msg, 2047);
  const sig = privateDecrypt({ key: privateKey, padding: constants.RSA_NO_PADDING }, Buffer.concat([Buffer.alloc(256 - em.length), em]));
  assert.equal(verifySignature(publicKey, msg, sig), true);
});

test("blind RSA: wrong sizes, out-of-range input, a wrong inverse and a wrong key are refused", () => {
  const { privateKey, publicKey } = rsa();
  const other = rsa();
  const msg = Buffer.from("m");
  const a = blind(publicKey, msg);
  assert.throws(() => blindSign(privateKey, a.blinded.subarray(1)), BlindRsaError);
  assert.throws(() => blindSign(privateKey, Buffer.alloc(256, 0xff)), BlindRsaError);
  assert.throws(() => blindSign(privateKey, Buffer.alloc(256)), BlindRsaError);
  const z = blindSign(privateKey, a.blinded);
  assert.throws(() => finalize(publicKey, msg, z, a.inv + 1n), BlindRsaError);
  assert.throws(() => finalize(publicKey, Buffer.from("n"), z, a.inv), BlindRsaError);
  assert.throws(() => finalize(other.publicKey, msg, blindSign(other.privateKey, a.blinded), a.inv), BlindRsaError);
});

test("months: a December credit is valid to the end of January, keys roll over", () => {
  assert.equal(monthOf(DEC), "2026-12");
  assert.equal(nextMonth("2026-12"), "2027-01");
  assert.equal(prevMonth("2027-01"), "2026-12");
  assert.equal(new Date(validUntil("2026-12")).toISOString(), "2027-02-01T00:00:00.000Z");
});

test("key store: one private key per month, mode 600, published with checked key_ids", () => {
  const dir = tmp();
  const ks = new KeyStore(dir);
  const k = ks.getOrCreate("2026-12");
  assert.equal(ks.getOrCreate("2026-12").export({ format: "pem", type: "pkcs8" }), k.export({ format: "pem", type: "pkcs8" }));
  assert.equal(statSync(join(dir, "2026-12.pem")).mode & 0o777, 0o600);
  ks.getOrCreate("2026-11");
  ks.getOrCreate("2026-09");
  const list = ks.published("devnet", DEC);
  assert.deepEqual(list.keys.map((x) => x.month), ["2026-11", "2026-12"], "only live months are published");
  const r = readPublishedKey(list.keys[1]);
  assert.deepEqual(r.keyId, keyIdOf(createPublicKey(k)));
  assert.throws(() => readPublishedKey({ ...list.keys[1], keyId: list.keys[0].keyId }), /key_id/);
  assert.throws(() => readPublishedKey({ ...list.keys[1], validUntil: list.keys[0].validUntil }), /validity/);
});

function mintCredit(priv, cluster = "devnet") {
  const pub = createPublicKey(priv);
  const keyId = keyIdOf(pub);
  const nonce = randomBytes(32);
  const msg = creditMessage(cluster, keyId, nonce);
  const b = blind(pub, msg);
  return encodeCredit(keyId, nonce, finalize(pub, msg, blindSign(priv, b.blinded), b.inv)).toString("base64");
}

test("spending: a credit spends once; unknown keys, expired keys, other clusters and junk are refused", async () => {
  const ks = new KeyStore(tmp());
  const priv = ks.getOrCreate("2026-12");
  let now = DEC;
  const v = new CreditVerifier("devnet", new MemorySpent(), () => now, pinnedFor(ks));
  v.load(ks.published("devnet", DEC));
  const c = mintCredit(priv);
  assert.deepEqual(await v.spend(c), { ok: true, month: "2026-12" });
  assert.equal((await v.spend(c)).code, "credit_spent");
  assert.equal((await v.spend(undefined)).code, "credit_required");
  assert.equal((await v.spend("x".repeat(20))).code, "credit_malformed");
  assert.equal((await v.spend(mintCredit(rsa().privateKey))).code, "credit_unknown_key");
  assert.equal((await v.spend(mintCredit(priv, "mainnet"))).code, "credit_invalid");
  const flipped = Buffer.from(mintCredit(priv), "base64");
  flipped[40] ^= 1; // the nonce
  assert.equal((await v.spend(flipped.toString("base64"))).code, "credit_invalid");
  const late = mintCredit(priv);
  now = validUntil("2026-12");
  assert.equal((await v.spend(late)).code, "credit_expired");
  assert.throws(() => v.load({ ...ks.published("devnet", DEC), cluster: "mainnet" }), /devnet/);
  // A store error counts as spent.
  const broken = new CreditVerifier("devnet", { burn: async () => { throw new Error("down"); }, isSpent: async () => true }, () => DEC, pinnedFor(ks));
  broken.load(ks.published("devnet", DEC));
  assert.equal((await broken.spend(mintCredit(priv))).code, "credit_store_unavailable");
  assert.match(burnKey(Buffer.alloc(32), Buffer.alloc(32)), /^credit:[0-9a-f]{64}$/);
});

/** The release's pin list for what a key store publishes now (what a release would commit for the month). */
function pinnedFor(ks, month = "2026-12") {
  ks.getOrCreate(month);
  return new PinnedKeys("devnet", ks.published("devnet", DEC).keys.map((k) => pinEntry("devnet", k)));
}

async function market({ bundles = { 3: 30_000n, 100: 1_000_000n }, rpc } = {}) {
  const feePayer = await generateKeyPairSigner();
  const treasury = (await generateKeyPairSigner()).address;
  const treasuryUsdc = await associatedTokenAddress(treasury, DEVNET_USDC);
  const calls = { sent: 0 };
  const balance = 1_000_000_000n;
  const fakeRpc = rpc ?? {
    getBalance: () => ({ send: async () => ({ value: balance }) }),
    getFeeForMessage: () => ({ send: async () => ({ value: 5_000n }) }),
    simulateTransaction: () => ({ send: async () => ({ value: { err: null, accounts: [{ lamports: balance - 5_000n }], logs: [] } }) }),
    sendTransaction: () => ({ send: async () => { calls.sent++; return "PaySig" + calls.sent; } }),
    isBlockhashValid: () => ({ send: async () => ({ value: true }) }),
    getLatestBlockhash: () => ({ send: async () => ({ context: { slot: 500n }, value: { blockhash: "x", lastValidBlockHeight: 1_150n } }) }),
    getMinimumLedgerSlot: () => ({ send: async () => 0n }),
    getSignatureStatuses: () => ({ send: async () => ({ value: [{ err: null, confirmationStatus: "confirmed" }] }) }),
  };
  const facilitator = new Facilitator(fakeRpc, feePayer, {
    config: { network: X402_NETWORKS.devnet, usdcMint: DEVNET_USDC, usdcDecimals: 6, treasury, treasuryUsdc },
    spent: new MemorySpent(),
    budget: new MemoryBudget(),
    confirm: { timeoutMs: 50, pollMs: 5 },
    log: () => {},
  });
  const keys = new KeyStore(tmp());
  const logs = [];
  let now = DEC;
  const issuer = new Issuer(
    { cluster: "devnet", bundles, usdcMint: DEVNET_USDC, treasury, feePayer: feePayer.address, quoteSecret: "s".repeat(32), quoteTtlSeconds: 120, resourceUrl: "https://credits.example.invalid/credits/buy" },
    keys,
    facilitator,
    { now: () => now, log: (l) => logs.push(l) },
  );
  const pinned = pinnedFor(keys);
  const server = createIssuerServer(issuer);
  await new Promise((r) => server.listen(0, r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const agent = await generateKeyPairSigner();
  const pay = (req) => buildExactPayment(req, agent, { blockhash: "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k", lastValidBlockHeight: 100n }, { limit: { reserve: () => () => {} } });
  return { issuer, keys, pinned, url, server, pay, agent, calls, logs, setNow: (t) => (now = t), facilitator };
}

test("issuer quotes: the nonce is bound to bundle size, price and expiry", async () => {
  const m = await market();
  try {
    const n = m.issuer.quoteNonce(3);
    assert.equal(n.length, 43);
    assert.equal(m.issuer.checkNonce(n, 3), true);
    assert.equal(m.issuer.checkNonce(n, 100), false);
    const raw = Buffer.from(n, "base64url");
    raw[0] ^= 1;
    assert.equal(m.issuer.checkNonce(raw.toString("base64url"), 3), false);
    m.setNow(DEC + 121_000);
    assert.equal(m.issuer.checkNonce(n, 3), false);
  } finally {
    m.server.close();
  }
});

test("end to end: the kit buys a bundle over x402, every credit spends once at a service", async () => {
  const m = await market();
  const dir = tmp();
  try {
    const wallet = new CreditWallet(join(dir, "credits.json"), "devnet", { now: () => DEC, pinned: m.pinned });
    assert.equal(await wallet.buy({ issuerUrl: m.url, bundle: 3, maxPrice: 50_000n, pay: m.pay }), 3);
    assert.equal(wallet.count(), 3);
    assert.equal(m.calls.sent, 1);
    assert.equal(statSync(join(dir, "credits.json")).mode & 0o777, 0o600);

    // The issuer logged the payment, the bundle size and the month, and nothing it could link to a credit.
    assert.equal(m.logs.length, 1);
    assert.deepEqual(Object.keys(JSON.parse(m.logs[0].replace("[issuer] sold ", ""))).sort(), ["bundle", "month", "signature"]);
    const file = readFileSync(join(dir, "credits.json"), "utf8");
    for (const c of JSON.parse(file).credits) assert.ok(!m.logs[0].includes(c.credit.slice(0, 40)));

    const service = new CreditVerifier("devnet", new MemorySpent(), () => DEC, m.pinned);
    service.load(await (await fetch(m.url + KEY_LIST_PATH)).json());
    const taken = [wallet.take(), wallet.take(), wallet.take()];
    assert.equal(wallet.take(), null);
    for (const c of taken) assert.equal((await service.spend(c)).ok, true);
    for (const c of taken) assert.equal((await service.spend(c)).code, "credit_spent");
  } finally {
    m.server.close();
  }
});

test("the kit refuses a quote over its limit, and a key that changed mid-month", async () => {
  const m = await market();
  const dir = tmp();
  try {
    const wallet = new CreditWallet(join(dir, "w.json"), "devnet", { now: () => DEC, pinned: m.pinned });
    await assert.rejects(wallet.buy({ issuerUrl: m.url, bundle: 3, maxPrice: 29_999n, pay: m.pay }), /over your limit/);
    assert.equal(m.calls.sent, 0);
    await wallet.buy({ issuerUrl: m.url, bundle: 3, maxPrice: 30_000n, pay: m.pay });
    // The issuer swaps December's key (for one buyer, say): the pinned wallet refuses to buy.
    const list = m.keys.published("devnet", DEC);
    const swapped = { ...list, keys: list.keys.map((k) => (k.month === "2026-12" ? publishKey("2026-12", rsa().publicKey) : k)) };
    assert.throws(() => wallet.acceptKeyList(swapped), /pinned/);
    assert.throws(() => wallet.acceptKeyList({ ...list, cluster: "mainnet" }), /devnet/);
    assert.throws(() => new CreditWallet(join(dir, "w.json"), "mainnet", { pinned: m.pinned }), /not a mainnet/);
  } finally {
    m.server.close();
  }
});

test("the issuer refuses before taking money: bad bundle, old key, bad blinded messages, a forged or reused quote", async () => {
  const m = await market();
  try {
    const sell = m.issuer.sellingKey();
    const keyId = keyIdOf(sell.pub).toString("base64url");
    const blinded = (n) => Array.from({ length: n }, () => blind(sell.pub, randomBytes(64)).blinded.toString("base64"));
    assert.equal((await m.issuer.buy({ bundle: 7, keyId, blinded: blinded(7) })).status, 400);
    assert.equal((await m.issuer.buy({ bundle: 3, keyId: "old", blinded: blinded(3) })).status, 409);
    assert.equal((await m.issuer.buy({ bundle: 3, keyId, blinded: blinded(2) })).status, 400);
    const dup = blinded(1);
    assert.equal((await m.issuer.buy({ bundle: 3, keyId, blinded: [dup[0], dup[0], dup[0]] })).status, 400);
    assert.equal((await m.issuer.buy({ bundle: 3, keyId, blinded: [Buffer.alloc(256, 0xff).toString("base64"), ...blinded(2)] })).status, 400);

    const body = { bundle: 3, keyId, blinded: blinded(3) };
    const q = await m.issuer.buy(body);
    assert.equal(q.status, 402);
    const req = q.paymentRequired.accepts[0];
    assert.equal(req.amount, "30000");
    // A quote for the cheap bundle can't buy the big one.
    const big = { bundle: 100, keyId, blinded: blinded(100) };
    assert.equal((await m.issuer.buy(big, await m.pay(req))).body.error, "quote_invalid");
    // A forged nonce is refused before the facilitator is called.
    const forged = { ...req, extra: { ...req.extra, nonce: "A".repeat(43) } };
    assert.equal((await m.issuer.buy(body, await m.pay(forged))).body.error, "quote_invalid");
    assert.equal(m.calls.sent, 0);
    // Paid once, the same payment buys nothing more.
    const payment = await m.pay(req);
    assert.equal((await m.issuer.buy(body, payment)).status, 200);
    // OC-10: the same payment and batch returns the stored result; nothing is sent or signed twice.
    const again = await m.issuer.buy(body, payment);
    assert.equal(again.status, 200);
    assert.deepEqual(again.body, (await m.issuer.buy(body, payment)).body);
    assert.equal(m.calls.sent, 1);
    // OC-10: a different batch under the same paid quote gets the saved result of the first, never a new batch.
    const other = await m.issuer.buy({ bundle: 3, keyId, blinded: blinded(3) }, payment);
    assert.equal(other.status, 200);
    assert.deepEqual(other.body, (await m.issuer.buy(body, payment)).body);
  } finally {
    m.server.close();
  }
});

test("credits wait out the minimum age, and expire with their month", async () => {
  const m = await market();
  const dir = tmp();
  try {
    let now = DEC;
    const wallet = new CreditWallet(join(dir, "w.json"), "devnet", { now: () => now, minAgeMs: 60_000, pinned: m.pinned });
    await wallet.buy({ issuerUrl: m.url, bundle: 3, maxPrice: 30_000n, pay: m.pay });
    assert.equal(wallet.take(), null);
    now += 60_000;
    assert.ok(wallet.take());
    now = validUntil("2026-12");
    assert.equal(wallet.count(), 0);
    assert.equal(wallet.take(), null);
  } finally {
    m.server.close();
  }
});

test("OC-11: no RSA private operation runs before the payment settles", async () => {
  let signs = 0;
  const m = await market();
  try {
    const sell = m.issuer.sellingKey();
    const keyId = keyIdOf(sell.pub).toString("base64url");
    const blinded = Array.from({ length: 3 }, () => blind(sell.pub, randomBytes(64)).blinded.toString("base64"));
    const body = { bundle: 3, keyId, blinded };
    const failing = { settle: async () => ({ success: false, errorReason: "invalid_payment", errorMessage: "no", transaction: "", network: "x" }) };
    const issuer = new Issuer(m.issuer.config, m.keys, failing, { now: () => DEC, log: () => {}, sign: (...a) => { signs++; return blindSign(...a); } });
    const q = await issuer.buy(body);
    const out = await issuer.buy(body, await m.pay(q.paymentRequired.accepts[0]));
    assert.equal(out.status, 402);
    assert.equal(signs, 0);
    // A settled payment signs once per blinded message.
    const ok = new Issuer(m.issuer.config, m.keys, m.facilitator, { now: () => DEC, log: () => {}, sign: (...a) => { signs++; return blindSign(...a); } });
    const q2 = await ok.buy(body);
    assert.equal((await ok.buy(body, await m.pay(q2.paymentRequired.accepts[0]))).status, 200);
    assert.equal(signs, 3);
  } finally {
    m.server.close();
  }
});

test("OC-11: unpaid quote and buy attempts are capped per IP", async () => {
  const m = await market();
  try {
    const sell = m.issuer.sellingKey();
    const keyId = keyIdOf(sell.pub).toString("base64url");
    const body = () => ({ bundle: 3, keyId, blinded: Array.from({ length: 3 }, () => blind(sell.pub, randomBytes(64)).blinded.toString("base64")) });
    const issuer = new Issuer(m.issuer.config, m.keys, m.facilitator, { now: () => DEC, log: () => {}, unpaid: { max: 3, windowMs: 60_000 } });
    for (let i = 0; i < 3; i++) assert.equal((await issuer.buy(body(), undefined, { ip: "1.1.1.1" })).status, 402);
    assert.equal((await issuer.buy(body(), undefined, { ip: "1.1.1.1" })).status, 429);
    // Another address is unaffected, and a paying buyer on a clean address still gets through.
    const q = await issuer.buy(body(), undefined, { ip: "2.2.2.2" });
    assert.equal(q.status, 402);
    const b = body();
    assert.equal((await issuer.buy(b, await m.pay(q.paymentRequired.accepts[0]), { ip: "2.2.2.2" })).status, 200);
  } finally {
    m.server.close();
  }
});

test("OC-10: an unconfirmed settle through the issuer completes on retry with the same signatures", async () => {
  let status = null;
  const feePayer = await generateKeyPairSigner();
  const treasury = (await generateKeyPairSigner()).address;
  const treasuryUsdc = await associatedTokenAddress(treasury, DEVNET_USDC);
  const balance = 1_000_000_000n;
  const rpc = {
    getBalance: () => ({ send: async () => ({ value: balance }) }),
    getFeeForMessage: () => ({ send: async () => ({ value: 5_000n }) }),
    simulateTransaction: () => ({ send: async () => ({ value: { err: null, accounts: [{ lamports: balance - 5_000n }], logs: [] } }) }),
    sendTransaction: () => ({ send: async () => "PaySig1" }),
    isBlockhashValid: () => ({ send: async () => ({ value: true }) }),
    getLatestBlockhash: () => ({ send: async () => ({ context: { slot: 500n }, value: { blockhash: "x", lastValidBlockHeight: 1_150n } }) }),
    getMinimumLedgerSlot: () => ({ send: async () => 0n }),
    getSignatureStatuses: () => ({ send: async () => ({ value: [status ? { err: null, confirmationStatus: status } : null] }) }),
  };
  const m = await market({ rpc });
  try {
    const sell = m.issuer.sellingKey();
    const keyId = keyIdOf(sell.pub).toString("base64url");
    const body = { bundle: 3, keyId, blinded: Array.from({ length: 3 }, () => blind(sell.pub, randomBytes(64)).blinded.toString("base64")) };
    const q = await m.issuer.buy(body);
    const payment = await m.pay(q.paymentRequired.accepts[0]);
    const first = await m.issuer.buy(body, payment);
    assert.equal(first.status, 402);
    assert.equal(first.body.error, "unconfirmed");
    assert.equal(first.paymentRequired, undefined, "no new quote while the payment may still land");
    status = "confirmed";
    const retry = await m.issuer.buy(body, payment);
    assert.equal(retry.status, 200);
    assert.equal(retry.body.blindSignatures.length, 3);
  } finally {
    m.server.close();
  }
});

test("OC-06: an issuer serving its own key to one buyer is refused by the wallet and by a verifier", async () => {
  const m = await market();
  const dir = tmp();
  try {
    const wallet = new CreditWallet(join(dir, "w.json"), "devnet", { now: () => DEC, pinned: m.pinned });
    // The honest list is accepted.
    assert.equal(wallet.acceptKeyList(m.keys.published("devnet", DEC)).month, "2026-12");
    // A fresh wallet (nothing seen yet, so nothing for trust-on-first-use to hold on to) is offered a per-user key.
    const fresh = new CreditWallet(join(dir, "fresh.json"), "devnet", { now: () => DEC, pinned: m.pinned });
    const tagged = { version: 1, cluster: "devnet", keys: [publishKey("2026-12", rsa().publicKey)] };
    assert.throws(() => fresh.acceptKeyList(tagged), /pinned/);
    // A key for a month the release did not pin is refused too.
    const extra = { ...m.keys.published("devnet", DEC), keys: [...m.keys.published("devnet", DEC).keys, publishKey("2026-11", rsa().publicKey)] };
    assert.throws(() => fresh.acceptKeyList(extra), /not in this release/);
    // A verifier refuses to load or add an unpinned key, so a credit under it is "unknown key".
    const v = new CreditVerifier("devnet", new MemorySpent(), () => DEC, m.pinned);
    assert.throws(() => v.load(tagged), /pinned/);
    const rogue = rsa();
    assert.throws(() => v.add("2026-12", keyIdOf(rogue.publicKey), rogue.publicKey), /pinned/);
    v.load(m.keys.published("devnet", DEC));
    assert.equal((await v.spend(mintCredit(rogue.privateKey))).code, "credit_unknown_key");
    // The bundled list is empty until a release adds a key: nothing is accepted by default.
    assert.throws(() => new CreditWallet(join(dir, "d.json"), "devnet", { now: () => DEC }).acceptKeyList(m.keys.published("devnet", DEC)), /not in this release/);
  } finally {
    m.server.close();
  }
});

test("OC-06: pinned entries bind cluster, month, key id and key; a mirror at another origin must agree", async () => {
  const m = await market();
  const other = await market();
  const dir = tmp();
  try {
    const list = m.keys.published("devnet", DEC);
    const e = pinEntry("devnet", list.keys[0]);
    assert.notEqual(e.hash, pinEntry("mainnet", list.keys[0]).hash);
    assert.throws(() => new PinnedKeys("devnet", [{ ...e, hash: "x" }]).check(list.keys[0]), /not the pinned key/);
    assert.throws(() => new PinnedKeys("devnet", [e, e]), /twice/);
    // A mirror serving the same key: the buy goes through. A mirror serving another key: refused before any payment.
    const mirrorOk = createServer((req, res) => res.end(JSON.stringify(list)));
    await new Promise((r) => mirrorOk.listen(0, r));
    const mirrorBad = createServer((req, res) => res.end(JSON.stringify(other.keys.published("devnet", DEC))));
    await new Promise((r) => mirrorBad.listen(0, r));
    const at = (s) => `http://127.0.0.1:${s.address().port}`;
    const good = new CreditWallet(join(dir, "a.json"), "devnet", { now: () => DEC, pinned: m.pinned, mirrors: [at(mirrorOk)], allowInsecureMirrors: true });
    assert.equal(await good.buy({ issuerUrl: m.url, bundle: 3, maxPrice: 50_000n, pay: m.pay }), 3);
    const bad = new CreditWallet(join(dir, "b.json"), "devnet", { now: () => DEC, pinned: m.pinned, mirrors: [at(mirrorBad)], allowInsecureMirrors: true });
    await assert.rejects(bad.buy({ issuerUrl: m.url, bundle: 3, maxPrice: 50_000n, pay: m.pay }), /disagrees/);
    assert.equal(m.calls.sent, 1);
    mirrorOk.close();
    mirrorBad.close();
  } finally {
    m.server.close();
    other.server.close();
  }
});

// --- Fix round 1 (OC-10 follow-ups) ---

import { ipBucket } from "../dist/credits/issuer.js";

async function stubbed({ settle, now = { t: DEC }, ...opts } = {}) {
  const m = await market();
  const calls = [];
  const settler = { settle: async (p, r) => { calls.push(r.extra.nonce); return settle(p, r, calls.length); } };
  const ok = (p, r) => ({ success: true, payer: "Payer", transaction: "Sig", network: r.network, amount: r.amount });
  const mk = (store = new MemoryPending(), extra = {}) =>
    new Issuer(m.issuer.config, m.keys, { settle: settler.settle }, { now: () => now.t, log: () => {}, store, ...opts, ...extra });
  const sell = m.issuer.sellingKey();
  const keyId = keyIdOf(sell.pub).toString("base64url");
  const batch = () => ({ bundle: 3, keyId, blinded: Array.from({ length: 3 }, () => blind(sell.pub, randomBytes(64)).blinded.toString("base64")) });
  const pay = async (issuer, body, tx) => {
    const q = await issuer.buy(body);
    const p = await m.pay(q.paymentRequired.accepts[0]);
    return tx ? { ...p, payload: { transaction: tx } } : p;
  };
  return { m, calls, mk, batch, pay, ok, now };
}

test("OC-10 I4/PoC E: claims and results survive an issuer restart; another batch or payment on the same quote is refused", async () => {
  const t = await stubbed({ settle: (p, r) => t.ok(p, r) });
  try {
    const store = new MemoryPending();
    const a = t.mk(store);
    const body = t.batch();
    const payment = await t.pay(a, body);
    assert.equal((await a.buy(body, payment)).status, 200);
    // Restart: a new issuer on the same store. The retry gets the stored result and nothing is settled again.
    const b = t.mk(store);
    const again = await b.buy(body, payment);
    assert.equal(again.status, 200);
    assert.equal(t.calls.length, 1);
    // The attacker knows the nonce (it is in the memo) and sends their own batch, or the victim's batch with another payment blob.
    const evil = t.batch();
    // Another batch on the same payment: the saved result of the first, nothing new.
    assert.deepEqual((await b.buy(evil, payment)).body, again.body);
    const forged = { ...payment, payload: { transaction: "AAAA" } };
    assert.equal((await b.buy(body, forged)).status, 409);
    assert.equal(t.calls.length, 1);
  } finally { t.m.server.close(); }
});

test("OC-10 I4: a failed signing after a settled payment loses nothing", async () => {
  const t = await stubbed({ settle: (p, r) => t.ok(p, r) });
  try {
    let fail = true;
    const store = new MemoryPending();
    const issuer = t.mk(store, { sign: (...a) => { if (fail) throw new Error("hsm down"); return blindSign(...a); } });
    const body = t.batch();
    const payment = await t.pay(issuer, body);
    assert.equal((await issuer.buy(body, payment)).status, 500);
    fail = false;
    assert.equal((await issuer.buy(body, payment)).status, 200);
    assert.equal(t.calls.length, 1, "the payment was settled once");
  } finally { t.m.server.close(); }
});

test("OC-10 I3: a payment that lands near the quote's expiry can still be collected", async () => {
  let landed = false;
  const t = await stubbed({ settle: (p, r) => (landed ? t.ok(p, r) : { success: false, errorReason: "unconfirmed", errorMessage: "wait", transaction: "Sig", network: r.network }) });
  try {
    const store = new MemoryPending();
    const issuer = t.mk(store);
    const body = t.batch();
    const payment = await t.pay(issuer, body);
    assert.equal((await issuer.buy(body, payment)).body.error, "unconfirmed");
    landed = true;
    t.now.t += 600_000; // far past the 120 s quote
    assert.equal((await issuer.buy(body, payment)).status, 200);
    // A quote that expired with no claim is still refused.
    const late = t.batch();
    const p2 = await t.pay(issuer, late);
    t.now.t += 600_000;
    assert.equal((await issuer.buy(late, p2)).body.error, "quote_invalid");
  } finally { t.m.server.close(); }
});

test("OC-11 M3/M4: slots are reserved before the await; IPv6 buckets by /64", async () => {
  const t = await stubbed({ settle: async (p, r) => { await new Promise((x) => setTimeout(x, 20)); return { success: false, errorReason: "invalid_payment", errorMessage: "no", transaction: "", network: r.network }; } });
  try {
    const issuer = t.mk(new MemoryPending(), { unpaid: { max: 3, windowMs: 60_000 } });
    const sends = [];
    for (let i = 0; i < 6; i++) { const b = t.batch(); sends.push([b, await t.pay(t.m.issuer, b)]); }
    // Junk payments from one address, all at once: at most `max` get in, however many arrive together.
    const outs = await Promise.all(sends.map(([b, p]) => issuer.buy(b, p, { ip: "3.3.3.3" })));
    assert.ok(outs.filter((o) => o.status === 429).length >= 3, "the cap held under concurrency");
    assert.equal(ipBucket("2001:db8:1:2:aaaa::1"), ipBucket("2001:DB8:1:2::ffff"));
    assert.notEqual(ipBucket("2001:db8:1:2::1"), ipBucket("2001:db8:1:3::1"));
    assert.equal(ipBucket("::ffff:1.2.3.4"), "1.2.3.4");
  } finally { t.m.server.close(); }
});

test("OC-11 M3: paid retries of a claimed quote do not eat the unpaid cap", async () => {
  let landed = false;
  const t = await stubbed({ settle: (p, r) => (landed ? t.ok(p, r) : { success: false, errorReason: "unconfirmed", errorMessage: "wait", transaction: "Sig", network: r.network }) });
  try {
    const issuer = t.mk(new MemoryPending(), { unpaid: { max: 3, windowMs: 60_000 } });
    const body = t.batch();
    const ip = "4.4.4.4";
    const q = await issuer.buy(body, undefined, { ip });
    const payment = await t.m.pay(q.paymentRequired.accepts[0]);
    for (let i = 0; i < 8; i++) assert.equal((await issuer.buy(body, payment, { ip })).body.error, "unconfirmed");
    landed = true;
    assert.equal((await issuer.buy(body, payment, { ip })).status, 200);
  } finally { t.m.server.close(); }
});

test("OC-06 M2: mirrors must be https", async () => {
  const m = await market();
  try {
    const w = new CreditWallet(join(tmp(), "w.json"), "devnet", { now: () => DEC, pinned: m.pinned, mirrors: ["http://mirror.example.invalid"] });
    await assert.rejects(w.buy({ issuerUrl: m.url, bundle: 3, maxPrice: 50_000n, pay: m.pay }), /must be https/);
    assert.equal(m.calls.sent, 0);
  } finally { m.server.close(); }
});

test("OC-06 M1: one unpinned key rejects the whole list and leaves the loaded keys alone", async () => {
  const ks = new KeyStore(tmp());
  ks.getOrCreate("2026-12");
  ks.getOrCreate("2026-11");
  const only = new PinnedKeys("devnet", ks.published("devnet", DEC).keys.filter((k) => k.month === "2026-12").map((k) => pinEntry("devnet", k)));
  const v = new CreditVerifier("devnet", new MemorySpent(), () => DEC, only);
  const good = ks.published("devnet", DEC);
  assert.equal(good.keys.length, 2);
  assert.throws(() => v.load(good), /not in this release/);
  // Nothing was loaded: a credit under the pinned December key is still unknown.
  const dec = mintCredit(ks.getOrCreate("2026-12"));
  assert.equal((await v.spend(dec)).code, "credit_unknown_key");
  v.load({ ...good, keys: good.keys.filter((k) => k.month === "2026-12") });
  assert.equal((await v.spend(dec)).ok, true);
});

test("OC-10 I5: a buy that ends unconfirmed is saved and finishes later, without paying twice", async () => {
  let status = null;
  const feePayer = await generateKeyPairSigner();
  const treasury = (await generateKeyPairSigner()).address;
  const treasuryUsdc = await associatedTokenAddress(treasury, DEVNET_USDC);
  const balance = 1_000_000_000n;
  const rpc = {
    getBalance: () => ({ send: async () => ({ value: balance }) }),
    getFeeForMessage: () => ({ send: async () => ({ value: 5_000n }) }),
    simulateTransaction: () => ({ send: async () => ({ value: { err: null, accounts: [{ lamports: balance - 5_000n }], logs: [] } }) }),
    sendTransaction: () => ({ send: async () => "PaySig1" }),
    isBlockhashValid: () => ({ send: async () => ({ value: true }) }),
    getLatestBlockhash: () => ({ send: async () => ({ context: { slot: 500n }, value: { blockhash: "x", lastValidBlockHeight: 1_150n } }) }),
    getMinimumLedgerSlot: () => ({ send: async () => 0n }),
    getSignatureStatuses: () => ({ send: async () => ({ value: [status ? { err: null, confirmationStatus: status } : null] }) }),
  };
  const m = await market({ rpc });
  const dir = tmp();
  try {
    let payed = 0;
    const pay = (r) => { payed++; return m.pay(r); };
    const path = join(dir, "w.json");
    const w1 = new CreditWallet(path, "devnet", { now: () => DEC, pinned: m.pinned });
    await assert.rejects(w1.buy({ issuerUrl: m.url, bundle: 3, maxPrice: 50_000n, pay }), /unconfirmed/);
    assert.equal(w1.count(), 0);
    assert.equal(w1.pendingPurchases(), 1);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    // Still unconfirmed on the next call, and the issuer restarts in between: still saved, still one payment.
    const w2 = new CreditWallet(path, "devnet", { now: () => DEC, pinned: m.pinned });
    await assert.rejects(w2.buy({ issuerUrl: m.url, bundle: 3, maxPrice: 50_000n, pay }), /unconfirmed/);
    assert.equal(w2.pendingPurchases(), 1);
    // The payment lands: the next buy call finishes the purchase and every credit verifies.
    status = "confirmed";
    const w3 = new CreditWallet(path, "devnet", { now: () => DEC, pinned: m.pinned });
    assert.equal(await w3.buy({ issuerUrl: m.url, bundle: 3, maxPrice: 50_000n, pay }), 3);
    assert.equal(w3.count(), 3);
    assert.equal(w3.pendingPurchases(), 0);
    assert.equal(payed, 1, "one payment");
    const service = new CreditVerifier("devnet", new MemorySpent(), () => DEC, m.pinned);
    service.load(m.keys.published("devnet", DEC));
    for (const c of [w3.take(), w3.take(), w3.take()]) assert.equal((await service.spend(c)).ok, true);
  } finally { m.server.close(); }
});

test("OC-10 I5: a purchase whose payment is proven dropped is forgotten, so a new one can start", async () => {
  const m = await market();
  const dir = tmp();
  try {
    const w = new CreditWallet(join(dir, "w.json"), "devnet", { now: () => DEC, pinned: m.pinned });
    // The issuer refuses the stored payment for good (quote expired, nothing was taken).
    const nowIssuer = m.issuer;
    let reject = true;
    const f = async (url, init) => (reject && init?.headers?.["payment-signature"]
      ? new Response(JSON.stringify({ error: "transaction_dropped", message: "never landed" }), { status: 402 })
      : fetch(url, init));
    await assert.rejects(w.buy({ issuerUrl: m.url, bundle: 3, maxPrice: 50_000n, pay: m.pay, fetchImpl: f, paymentOutcome: async () => "never" }), /transaction_dropped/);
    assert.equal(w.pendingPurchases(), 0);
    reject = false;
    assert.equal(await w.buy({ issuerUrl: m.url, bundle: 3, maxPrice: 50_000n, pay: m.pay, fetchImpl: f }), 3);
    void nowIssuer;
  } finally { m.server.close(); }
});

// --- Fix round 2 (reviewer PoCs R1-R5 as tests) ---
const DEC31 = Date.parse("2026-12-31T23:59:00Z");
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

async function world({ status = { v: null }, settlerWrap, issuerOpts = {}, finalizedBlockhashValid = true, confirm = { timeoutMs: 30, pollMs: 5 }, bundles = { 3: 30_000n } } = {}) {
  const feePayer = await generateKeyPairSigner();
  const treasury = (await generateKeyPairSigner()).address;
  const treasuryUsdc = await associatedTokenAddress(treasury, DEVNET_USDC);
  const balance = 1_000_000_000n;
  const chain = { finalizedHeight: 1_000n };
  const rpc = {
    getBalance: () => ({ send: async () => ({ value: balance }) }),
    getFeeForMessage: () => ({ send: async () => ({ value: 5_000n }) }),
    simulateTransaction: () => ({ send: async () => ({ value: { err: null, accounts: [{ lamports: balance - 5_000n }], logs: [] } }) }),
    sendTransaction: () => ({ send: async () => "PaySig1" }),
    isBlockhashValid: (_h, c) => ({ send: async () => ({ value: c?.commitment === "finalized" ? finalizedBlockhashValid : true }) }),
    getLatestBlockhash: () => ({ send: async () => ({ context: { slot: 500n }, value: { blockhash: "x", lastValidBlockHeight: 1_150n } }) }),
    getMinimumLedgerSlot: () => ({ send: async () => 0n }),
    getBlockHeight: () => ({ send: async () => chain.finalizedHeight }),
    // A complete ledger: one block per slot, block height = slot - 400.
    getSlot: () => ({ send: async () => chain.finalizedHeight + 400n }),
    getBlocks: (a, b) => ({ send: async () => { const out = []; for (let x = BigInt(a); x <= BigInt(b); x++) out.push(x); return out; } }),
    getBlock: (slot) => ({ send: async () => ({ blockHeight: BigInt(slot) - 400n, parentSlot: BigInt(slot) - 1n, signatures: [] }) }),
    getSignatureStatuses: () => ({ send: async () => ({ value: [status.v ? { err: null, confirmationStatus: status.v } : null] }) }),
  };
  const facilitator = new Facilitator(rpc, feePayer, {
    config: { network: X402_NETWORKS.devnet, usdcMint: DEVNET_USDC, usdcDecimals: 6, treasury, treasuryUsdc },
    spent: new MemorySpent(), budget: new MemoryBudget(), confirm, proofIntervalMs: 0, log: () => {},
  });
  const keys = new KeyStore(tmp());
  const clock = { t: DEC31 };
  const settler = settlerWrap ? settlerWrap(facilitator) : facilitator;
  const config = { cluster: "devnet", bundles, usdcMint: DEVNET_USDC, treasury, feePayer: feePayer.address, quoteSecret: "s".repeat(32), quoteTtlSeconds: 120, resourceUrl: "https://x.invalid/credits/buy" };
  const issuer = new Issuer(config, keys, settler, { now: () => clock.t, log: () => {}, store: new MemoryPending(), ...issuerOpts });
  keys.getOrCreate("2026-12");
  keys.getOrCreate("2027-01");
  const pinned = new PinnedKeys("devnet", keys.published("devnet", Date.parse("2027-01-01T00:01:00Z")).keys.map((k) => pinEntry("devnet", k)));
  const server = createIssuerServer(issuer);
  await new Promise((r) => server.listen(0, r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const agent = await generateKeyPairSigner();
  let payments = 0;
  const pay = (req) => { payments++; return buildExactPayment(req, agent, { blockhash: "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k", lastValidBlockHeight: 100n }, { limit: { reserve: () => () => {} } }); };
  const wallet = new CreditWallet(join(tmp(), "w.json"), "devnet", { now: () => clock.t, pinned });
  // The kit's own check of the chain agrees that the payment can never land (AG-L7); tests of that check pass their own.
  const paymentOutcome = async () => "never";
  const buy = () => wallet.buy({ issuerUrl: url, bundle: 3, maxPrice: 50_000n, pay, paymentOutcome });
  return { issuer, keys, config, url, server, pay, wallet, buy, clock, status, chain, payments: () => payments, pinned };
}

test("OC-10 I-A (R1): a retry across a month boundary collects the landed purchase", async () => {
  const w = await world();
  try {
    await assert.rejects(w.buy(), /unconfirmed/);
    assert.equal(w.wallet.pendingPurchases(), 1);
    w.status.v = "confirmed";
    w.clock.t = Date.parse("2027-01-01T00:01:00Z");
    assert.equal(await w.buy(), 3);
    assert.equal(w.wallet.pendingPurchases(), 0);
    assert.equal(w.payments(), 1);
    // The credits are December's, spendable against December's pinned key.
    const service = new CreditVerifier("devnet", new MemorySpent(), () => w.clock.t, w.pinned);
    service.load(w.keys.published("devnet", w.clock.t));
    assert.equal((await service.spend(w.wallet.take())).ok, true);
  } finally { w.server.close(); }
});

test("OC-10 I-A (R2): claims outlive the facilitator's 7-day record; a price change or expired quote does not strand a paid retry", async () => {
  const ttls = [];
  const store = new MemoryPending();
  const spy = { add: (k, v, t) => (ttls.push(t), store.add(k, v, t)), put: (k, v, t) => (ttls.push(t), store.put(k, v, t)), get: (k) => store.get(k), del: (k) => store.del(k) };
  const w = await world({ issuerOpts: { store: spy } });
  try {
    await assert.rejects(w.buy(), /unconfirmed/);
    assert.ok(ttls.length > 0 && ttls.every((t) => t >= 7 * 86_400), "claim ttl is at least 7 days");
    w.status.v = "confirmed";
    w.config.bundles[3] = 60_000n; // the price changed in the meantime
    w.clock.t += 3 * 86_400_000; // three days later, long past the quote
    assert.equal(await w.buy(), 3);
  } finally { w.server.close(); }
});

test("OC-10 I-A: the kit keeps a purchase on key_rotated and quote_invalid, and drops it only on proof", async () => {
  const w = await world();
  try {
    await assert.rejects(w.buy(), /unconfirmed/);
    for (const [error, keeps] of [["key_rotated", true], ["quote_invalid", true], ["nonce_spent", true], ["invalid_payment", true], ["transaction_dropped", false]]) {
      const f = async (url, init) => (init?.headers?.["payment-signature"] ? new Response(JSON.stringify({ error, message: "x" }), { status: 402 }) : fetch(url, init));
      await assert.rejects(w.wallet.buy({ issuerUrl: w.url, bundle: 3, maxPrice: 50_000n, pay: w.pay, fetchImpl: f, paymentOutcome: async () => "never" }), new RegExp(error));
      assert.equal(w.wallet.pendingPurchases(), keeps ? 1 : 0, error);
    }
  } finally { w.server.close(); }
});

test("OC-10 m4: a stuck purchase can be abandoned on purpose, and the error says how long it has been waiting", async () => {
  const w = await world();
  try {
    await assert.rejects(w.buy(), /unconfirmed/);
    w.clock.t += 300_000;
    await assert.rejects(w.buy(), /started 5 min ago.*abandonPurchases/);
    // Not by accident: a young purchase is refused without force, and "all" must be explicit.
    assert.throws(() => w.wallet.abandonPurchases(undefined));
    assert.throws(() => w.wallet.abandonPurchases({ all: false }), "all: false selects nothing, it is refused");
    assert.equal(w.wallet.pendingPurchases(), 1);
    assert.deepEqual(w.wallet.abandonPurchases({ issuerUrl: w.url }).dropped, []);
    assert.equal(w.wallet.pendingPurchases(), 1);
    assert.equal(w.wallet.abandonPurchases({ issuerUrl: "https://other.example" }, { force: true }).dropped.length, 0);
    assert.equal(w.wallet.abandonPurchases({ issuerUrl: w.url }, { force: true }).dropped.length, 1);
    assert.equal(w.wallet.pendingPurchases(), 0);
    // After 8 days no force is needed.
    await assert.rejects(w.buy(), /unconfirmed/);
    w.clock.t += 8 * 86_400_000;
    assert.equal(w.wallet.abandonPurchases({ all: true }).dropped.length, 1);
  } finally { w.server.close(); }
});

test("OC-10 I-B (R3): the facilitator's answer is lost on the way to the issuer; the next retry collects", async () => {
  let lose = true;
  const w = await world({
    status: { v: "confirmed" },
    settlerWrap: (f) => ({ settle: async (p, r) => { const out = await f.settle(p, r); if (lose) { lose = false; throw new Error("socket hang up"); } return out; } }),
  });
  try {
    await assert.rejects(w.buy(), /facilitator_unavailable/);
    assert.equal(w.wallet.pendingPurchases(), 1);
    assert.equal(await w.buy(), 3);
    assert.equal(w.wallet.pendingPurchases(), 0);
    assert.equal(w.payments(), 1);
  } finally { w.server.close(); }
});

test("OC-10 I-B: a restart after the issuer saved the result still returns the saved result, even if the facilitator forgot", async () => {
  const w = await world({ status: { v: "confirmed" } });
  try {
    const store = new MemoryPending();
    const a = new Issuer(w.config, w.keys, w.issuer.settler, { now: () => w.clock.t, log: () => {}, store });
    const sell = a.sellingKey();
    const keyId = keyIdOf(sell.pub).toString("base64url");
    const body = { bundle: 3, keyId, blinded: Array.from({ length: 3 }, () => blind(sell.pub, randomBytes(64)).blinded.toString("base64")) };
    const q = await a.buy(body);
    const p = await w.pay(q.paymentRequired.accepts[0]);
    const first = await a.buy(body, p);
    assert.equal(first.status, 200);
    const forgetful = { settle: async (_p, r) => ({ success: false, errorReason: "nonce_spent", errorMessage: "forgotten", transaction: "", network: r.network }) };
    const b = new Issuer(w.config, w.keys, forgetful, { now: () => w.clock.t, log: () => {}, store });
    const again = await b.buy(body, p);
    assert.equal(again.status, 200);
    assert.deepEqual(again.body, first.body);
  } finally { w.server.close(); }
});

test("OC-11 m1 (R4): forged payments on a claimed nonce still count against the unpaid cap; the rightful retry never does", async () => {
  const w = await world({ status: { v: "confirmed" }, issuerOpts: { unpaid: { max: 3, windowMs: 600_000 } } });
  try {
    const sell = w.issuer.sellingKey();
    const keyId = keyIdOf(sell.pub).toString("base64url");
    const batch = () => ({ bundle: 3, keyId, blinded: Array.from({ length: 3 }, () => blind(sell.pub, randomBytes(64)).blinded.toString("base64")) });
    const body = batch();
    const q = await w.issuer.buy(body, undefined, { ip: "1.2.3.4" });
    const p = await w.pay(q.paymentRequired.accepts[0]);
    assert.equal((await w.issuer.buy(body, p, { ip: "1.2.3.4" })).status, 200);
    const codes = new Set();
    for (let i = 0; i < 10; i++) codes.add((await w.issuer.buy(body, { ...p, payload: { transaction: "X" + i } }, { ip: "1.2.3.4" })).status);
    assert.ok(codes.has(429), "the cap bites");
    // The rightful buyer's retry of the same batch is never counted.
    for (let i = 0; i < 10; i++) assert.equal((await w.issuer.buy(body, p, { ip: "5.6.7.8" })).status, 200);
  } finally { w.server.close(); }
});

test("OC-10 I-C (R5): a retry while the first settle is in flight is never called a drop, and the first still delivers", async () => {
  const w = await world({ finalizedBlockhashValid: false, confirm: { timeoutMs: 400, pollMs: 5 } });
  try {
    w.chain.finalizedHeight = 5_000n; // past the bound: only the in-flight guard protects the nonce
    const sell = w.issuer.sellingKey();
    const keyId = keyIdOf(sell.pub).toString("base64url");
    const body = { bundle: 3, keyId, blinded: Array.from({ length: 3 }, () => blind(sell.pub, randomBytes(64)).blinded.toString("base64")) };
    const q = await w.issuer.buy(body);
    const p = await w.pay(q.paymentRequired.accepts[0]);
    const first = w.issuer.buy(body, p);
    await sleepMs(30);
    const retry = await w.issuer.buy(body, p);
    assert.equal(retry.body.error, "unconfirmed");
    w.status.v = "confirmed";
    assert.equal((await first).status, 200);
    assert.equal((await w.issuer.buy(body, p)).status, 200);
  } finally { w.server.close(); }
});

test("OC-10 I-C: a drop is proven by block height, so the kit forgets only then", async () => {
  const w = await world();
  try {
    await assert.rejects(w.buy(), /unconfirmed/);
    w.chain.finalizedHeight = 1_100n; // still inside the validity window
    await assert.rejects(w.buy(), /unconfirmed/);
    assert.equal(w.wallet.pendingPurchases(), 1);
    w.chain.finalizedHeight = 1_301n; // past the bound plus the 150-block margin, ledger covering the send slot
    await assert.rejects(w.buy(), /transaction_dropped/);
    assert.equal(w.wallet.pendingPurchases(), 0);
    w.status.v = "confirmed";
    assert.equal(await w.buy(), 3, "a new purchase can start after a proven drop");
  } finally { w.server.close(); }
});

// --- Fix round 3 ---
test("OC-10 P6: a creating request that loses the burn cannot cause a second batch for one payment", async () => {
  let gate, gateA;
  const held = new Promise((r) => (gate = r));
  const heldA = new Promise((r) => (gateA = r));
  const signed = new Set();
  let n = 0;
  const t = await stubbed({
    settle: async (p, r) => {
      const i = ++n;
      if (i === 1) { await heldA; return { success: false, errorReason: "nonce_spent", errorMessage: "lost the burn", transaction: "", network: r.network }; } // R_a
      if (i === 2) { await held; return t.ok(p, r); } // R_b: the twin that won, answer in transit
      return t.ok(p, r); // R_c: the facilitator already repeats the success
    },
    sign: (priv, m) => { signed.add(m.toString("base64")); return blindSign(priv, m); },
  });
  try {
    const store = new MemoryPending();
    const issuer = t.mk(store);
    const b1 = t.batch(), b2 = t.batch();
    const payment = await t.pay(issuer, b1);
    const raP = issuer.buy(b1, payment); // creates the claim, then waits
    await sleepMs(5);
    const rb = issuer.buy(b1, payment); // reads that claim; its facilitator answer is in transit
    await sleepMs(5);
    gateA(); // R_a now loses the burn and gets nonce_spent
    assert.equal((await raP).status, 402);
    const rc = await issuer.buy(b2, payment); // a second batch on the same payment
    assert.notEqual(rc.status, 200, "no second batch");
    gate();
    assert.equal((await rb).status, 200);
    const sigsFor = (b) => b.blinded.filter((x) => signed.has(Buffer.from(x, "base64").toString("base64"))).length;
    assert.equal(sigsFor(b1), 3);
    assert.equal(sigsFor(b2), 0, "batch 2 was never signed");
  } finally { t.m.server.close(); }
});

test("OC-10 P2: a lost claim followed by a second batch returns the first result and signs nothing new", async () => {
  const signed = new Set();
  const t = await stubbed({ settle: (p, r) => t.ok(p, r), sign: (priv, m) => { signed.add(m.toString("base64")); return blindSign(priv, m); } });
  try {
    const store = new MemoryPending();
    const issuer = t.mk(store);
    const b1 = t.batch(), b2 = t.batch();
    const payment = await t.pay(issuer, b1);
    const first = await issuer.buy(b1, payment);
    assert.equal(first.status, 200);
    await store.del("credit-claim:" + payment.accepted.extra.nonce); // the claim is lost
    const second = await issuer.buy(b2, payment);
    assert.equal(second.status, 200);
    assert.deepEqual(second.body, first.body, "the saved result of the first batch");
    assert.equal(signed.size, 3);
    // Even with the claim and the saved result both gone, the issued mark refuses a different batch.
    await store.del("credit-claim:" + payment.accepted.extra.nonce);
    await store.del("credit-result:" + payment.accepted.extra.nonce);
    const third = await issuer.buy(b2, payment);
    assert.notEqual(third.status, 200);
    assert.equal(signed.size, 3, "still only batch 1 was signed");
  } finally { t.m.server.close(); }
});

test("OC-10: concurrent requests on one payment, each with its own batch, sign exactly one batch", async () => {
  const signed = new Set();
  const t = await stubbed({ settle: async (p, r) => { await sleepMs(10); return t.ok(p, r); }, sign: (priv, m) => { signed.add(m.toString("base64")); return blindSign(priv, m); } });
  try {
    const issuer = t.mk(new MemoryPending());
    const batches = Array.from({ length: 4 }, () => t.batch());
    const payment = await t.pay(issuer, batches[0]);
    const outs = await Promise.all(batches.map((b) => issuer.buy(b, payment)));
    assert.ok(outs.filter((o) => o.status === 200).length >= 1);
    assert.equal(signed.size, 3, "exactly one batch was signed");
  } finally { t.m.server.close(); }
});

test("OC-10 m6: a rightful retry of a claimed payment is not throttled by a full shared bucket", async () => {
  let landed = false;
  const t = await stubbed({ settle: (p, r) => (landed ? t.ok(p, r) : { success: false, errorReason: "unconfirmed", errorMessage: "w", transaction: "S", network: r.network }) });
  try {
    const issuer = t.mk(new MemoryPending(), { unpaid: { max: 2, windowMs: 600_000 } });
    const body = t.batch();
    const ip = "7.7.7.7";
    const payment = await t.pay(issuer, body);
    assert.equal((await issuer.buy(body, payment, { ip })).body.error, "unconfirmed");
    // Neighbours fill the bucket.
    for (let i = 0; i < 4; i++) await issuer.buy(t.batch(), undefined, { ip });
    assert.equal((await issuer.buy(t.batch(), undefined, { ip })).status, 429);
    landed = true;
    assert.equal((await issuer.buy(body, payment, { ip })).status, 200);
  } finally { t.m.server.close(); }
});

// --- Fix round 4 ---
test("OC-10 r4 m6: one unresolved purchase does not block new buys from that issuer; each new buy is a new quote", async () => {
  const w = await world({ status: { v: "confirmed" } });
  try {
    // The first purchase stays unresolved at the issuer (its payment keeps answering unconfirmed).
    let stuckPay = null;
    const nonces = new Set();
    const f = async (url, init) => {
      const h = init?.headers?.["payment-signature"];
      if (h) nonces.add(JSON.parse(Buffer.from(h, "base64").toString("utf8")).accepted.extra.nonce);
      if (h && (stuckPay === null || stuckPay === h)) {
        stuckPay = h;
        return new Response(JSON.stringify({ error: "unconfirmed", message: "not yet" }), { status: 402 });
      }
      return fetch(url, init);
    };
    const buy = () => w.wallet.buy({ issuerUrl: w.url, bundle: 3, maxPrice: 50_000n, pay: w.pay, fetchImpl: f });
    await assert.rejects(buy(), /unconfirmed/);
    assert.equal(w.payments(), 1);
    // Right away: the young purchase is retried and nothing new is paid (it may still land in a moment).
    await assert.rejects(buy(), /unconfirmed/);
    assert.equal(w.payments(), 1);
    // Ten minutes on, still unresolved: it is retried, kept, and a new purchase with a new quote goes ahead.
    w.clock.t += 10 * 60_000;
    assert.equal(await buy(), 3);
    assert.equal(w.payments(), 2);
    assert.equal(w.wallet.count(), 3);
    assert.equal(w.wallet.pendingPurchases(), 1, "the unresolved purchase is still saved");
    assert.equal(nonces.size, 2, "the new purchase paid a new quote, never the unresolved one's again");
  } finally { w.server.close(); }
});

test("OC-10 r4 m6: at most one unresolved purchase is carried; with two, the kit pays nothing more", async () => {
  const w = await world();
  try {
    await assert.rejects(w.buy(), /unconfirmed/);
    w.clock.t += 10 * 60_000;
    await assert.rejects(w.buy(), /unconfirmed/); // the first is carried, a second is paid and is unconfirmed too
    assert.equal(w.payments(), 2);
    assert.equal(w.wallet.pendingPurchases(), 2);
    w.clock.t += 10 * 60_000;
    await assert.rejects(w.buy(), /unconfirmed/);
    assert.equal(w.payments(), 2, "no third payment while two are unresolved");
    // Both land: the next buy finishes both and pays nothing new.
    w.status.v = "confirmed";
    assert.equal(await w.buy(), 6);
    assert.equal(w.payments(), 2);
    assert.equal(w.wallet.pendingPurchases(), 0);
  } finally { w.server.close(); }
});

test("OC-10 follow-up: concurrent buys on one wallet keep the carry cap and store each purchase's credits once", async () => {
  const w = await world();
  try {
    await assert.rejects(w.buy(), /unconfirmed/);
    w.clock.t += 10 * 60_000;
    // With one purchase carried, two concurrent buys make one new purchase between them, not two (the cap is per wallet).
    await Promise.allSettled([w.buy(), w.buy()]);
    assert.equal(w.payments(), 2);
    assert.equal(w.wallet.pendingPurchases(), 2);
    // Both land, and two concurrent buys race to finish the same saved purchases: the first finishes both and stores
    // each purchase's credits once; the second is a new purchase of its own.
    w.status.v = "confirmed";
    const outs = await Promise.all([w.buy(), w.buy()]);
    assert.deepEqual(outs, [6, 3]);
    const creds = [];
    for (let c = w.wallet.take(); c; c = w.wallet.take()) creds.push(c);
    assert.equal(creds.length, 9);
    assert.equal(new Set(creds).size, 9, "no credit is stored twice");
    assert.equal(w.wallet.pendingPurchases(), 0);
    assert.equal(w.payments(), 3);
  } finally { w.server.close(); }
});

test("the watchtower's paid plans take these credits through the same verifier, once each", async () => {
  const m = await market();
  const dir = tmp();
  try {
    const wallet = new CreditWallet(join(dir, "w.json"), "devnet", { now: () => DEC, pinned: m.pinned });
    await wallet.buy({ issuerUrl: m.url, bundle: 3, maxPrice: 50_000n, pay: m.pay });
    const verifier = new CreditVerifier("devnet", new MemorySpent(), () => DEC, m.pinned);
    verifier.load(await (await fetch(m.url + KEY_LIST_PATH)).json());
    const header = [wallet.take(), wallet.take()].join(",");
    assert.equal(await spendCredits(verifier, header, 2), undefined);
    assert.equal((await spendCredits(verifier, header, 2)).error, "credit_spent");
  } finally {
    m.server.close();
  }
});

// --- AG-L7: the issuer's word is not proof that a payment can never land ---
test("AG-L7: a saved purchase is dropped only when the kit itself finds the payment can never land", async () => {
  const w = await world();
  try {
    await assert.rejects(w.wallet.buy({ issuerUrl: w.url, bundle: 3, maxPrice: 50_000n, pay: w.pay }), /unconfirmed/);
    for (const error of ["transaction_dropped", "transaction_failed", "bad_blinded", "bad_bundle"]) {
      const f = async (url, init) => (init?.headers?.["payment-signature"] ? new Response(JSON.stringify({ error, message: "x" }), { status: 402 }) : fetch(url, init));
      for (const paymentOutcome of [undefined, async () => "unknown", async () => "landed", async () => { throw new Error("rpc down"); }]) {
        await assert.rejects(w.wallet.buy({ issuerUrl: w.url, bundle: 3, maxPrice: 50_000n, pay: w.pay, fetchImpl: f, paymentOutcome }), /saved/);
        assert.equal(w.wallet.pendingPurchases(), 1, error);
      }
    }
  } finally { w.server.close(); }
});

test("AG-L7: the RPC check says never only for an old payment with an expired blockhash and no success on chain", async () => {
  const agent = await generateKeyPairSigner();
  const [treasury, feePayer] = await Promise.all([1, 2].map(async () => (await generateKeyPairSigner()).address));
  const nonce = "n".repeat(43);
  const req = { scheme: "exact", network: X402_NETWORKS.devnet, amount: "30000", asset: DEVNET_USDC, payTo: treasury, extra: { feePayer, nonce } };
  const payment = await buildExactPayment(req, agent, { blockhash: "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k", lastValidBlockHeight: 100n }, { limit: { reserve: () => () => {} } });
  const ata = await associatedTokenAddress(agent.address, DEVNET_USDC);
  const chain = { valid: false, list: [], asked: [] };
  const rpc = {
    isBlockhashValid: (h) => ({ send: async () => { chain.asked.push(h); return { value: chain.valid }; } }),
    getSignaturesForAddress: (a) => ({ send: async () => { chain.asked.push(a); return chain.list; } }),
  };
  const now = 10_000_000_000;
  const outcome = rpcPaymentOutcome(rpc, { now: () => now });
  const old = now - 6 * 60_000, funded = { signature: "F", err: null, memo: null, blockTime: BigInt(Math.floor(old / 1000) - 60) }, entry = (over) => ({ signature: "S", err: null, memo: `[43] ${nonce}`, blockTime: BigInt(Math.floor(old / 1000)), ...over });
  chain.list = [];
  assert.equal(await outcome(payment, old), "unknown", "a node with no history proves nothing");
  chain.list = [entry({ memo: null })];
  assert.equal(await outcome(payment, old), "unknown", "nor one whose history begins after the purchase");
  chain.asked.length = 0;
  chain.list = [funded];
  assert.equal(await outcome(payment, old), "never");
  assert.deepEqual(chain.asked, ["EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k", ata]);
  assert.equal(await outcome(payment, now - 60_000), "unknown", "too young");
  chain.valid = true;
  assert.equal(await outcome(payment, old), "unknown");
  chain.valid = false;
  chain.list = [entry({})];
  assert.equal(await outcome(payment, old), "landed");
  chain.list = [entry({ err: { InstructionError: [] } }), entry({ memo: "[43] " + "m".repeat(43) }), funded];
  assert.equal(await outcome(payment, old), "never", "a failed one moved nothing");
  chain.list = Array.from({ length: 1000 }, () => entry({ memo: null, blockTime: BigInt(Math.floor(now / 1000)) }));
  assert.equal(await outcome(payment, old), "unknown", "the history read does not reach back far enough");
  assert.equal(await outcome({ accepted: req, payload: { transaction: "junk" } }, old), "unknown");
});
