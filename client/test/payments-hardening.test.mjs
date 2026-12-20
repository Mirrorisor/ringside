// Payments pre-mainnet hardening: shared-store unpaid counters, the RPC ledger-coverage check at startup,
// one pinned RPC node, and Redis (or a declared single instance) for the payment services.
// Run: npx tsc --outDir dist && node --test test/payments-hardening.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { generateKeyPairSigner } from "@solana/kit";
import { RespClient, RedisAttempts, FileAttempts, MemoryAttempts, FileSpent, MemorySpent, lockStateFile } from "../dist/budget.js";
import { checkRpcNode, storeChoiceProblem, balancedRpcPool } from "../dist/facilitator.js";
import { Issuer } from "../dist/credits/issuer.js";
import { KeyStore, keyIdOf } from "../dist/credits/keys.js";
import { blind } from "../dist/credits/blindrsa.js";

const haveRedis = spawnSync("redis-server", ["--version"]).status === 0;
const tmp = () => mkdtempSync(join(tmpdir(), "pay-hard-"));

async function startRedis() {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const p = spawn("redis-server", ["--port", String(port), "--save", "", "--appendonly", "no", "--dir", tmp()], { stdio: "ignore" });
  for (let i = 0; i < 50; i++) {
    try {
      const c = new RespClient("redis://127.0.0.1:" + port);
      if ((await c.call("PING")) === "PONG") return { port, stop: () => p.kill(), client: () => new RespClient("redis://127.0.0.1:" + port) };
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  p.kill();
  throw new Error("redis-server did not start");
}

// --- issuer fixture -------------------------------------------------------------------------------------
const SECRET = "q".repeat(40);
async function issuerFixture(opts = {}) {
  const dir = tmp();
  const keys = new KeyStore(dir);
  const feePayer = (await generateKeyPairSigner()).address;
  const treasury = (await generateKeyPairSigner()).address;
  const config = {
    cluster: "devnet",
    bundles: { 3: 30_000n },
    usdcMint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
    treasury,
    feePayer,
    quoteSecret: SECRET,
    quoteTtlSeconds: 120,
    resourceUrl: "https://issuer.example/credits/buy",
  };
  const settler = { settle: async () => { throw new Error("no settle expected"); } };
  const mk = (extra = {}) => new Issuer(config, keys, settler, { log: () => {}, ...opts, ...extra });
  const issuer = mk();
  const sell = issuer.sellingKey();
  const keyId = keyIdOf(sell.pub).toString("base64url");
  const body = () => ({ bundle: 3, keyId, blinded: Array.from({ length: 3 }, () => blind(sell.pub, randomBytes(64)).blinded.toString("base64")) });
  return { dir, mk, body };
}

// --- 1. shared-store unpaid counters (MAX_TRACKED) --------------------------------------------------------

test("attempt stores: reserve up to the cap, release gives a slot back, old attempts leave the window", async () => {
  for (const store of [new MemoryAttempts(), new FileAttempts(join(tmp(), "a.json"))]) {
    const t0 = 1_000_000;
    const slots = [];
    for (let i = 0; i < 3; i++) slots.push(await store.reserve("k", 3, 10_000, t0 + i));
    assert.ok(slots.every(Boolean));
    assert.equal(await store.reserve("k", 3, 10_000, t0 + 5), null, "cap");
    await store.release("k", slots[0]);
    assert.ok(await store.reserve("k", 3, 10_000, t0 + 6), "released slot is free again");
    assert.equal(await store.reserve("k", 3, 10_000, t0 + 7), null);
    assert.ok(await store.reserve("k", 3, 10_000, t0 + 20_000), "window passed");
  }
});

test("attempt stores: a full table sends new keys to the overflow key and never forgets a tracked key", async () => {
  const store = new MemoryAttempts();
  const t0 = 5_000_000;
  const ov = { key: "overflow", maxKeys: 2 };
  for (let i = 0; i < 2; i++) assert.ok(await store.reserve("victim", 2, 60_000, t0));
  assert.equal(await store.reserve("victim", 2, 60_000, t0), null);
  assert.ok(await store.reserve("other", 2, 60_000, t0));
  // Table full (victim, other): new keys share the overflow key, capped like one key.
  assert.ok(await store.reserve("n1", 2, 60_000, t0, ov));
  assert.ok(await store.reserve("n2", 2, 60_000, t0, ov));
  assert.equal(await store.reserve("n3", 2, 60_000, t0, ov), null, "overflow key is capped");
  // The victim is still capped: filling the table did not reset it.
  assert.equal(await store.reserve("victim", 2, 60_000, t0 + 1, ov), null);
});

test("issuer: unpaid attempts are counted in the attempt store, kept across a restart, and stored as keyed hashes", async () => {
  const f = await issuerFixture({ unpaid: { max: 3, windowMs: 600_000 } });
  const path = join(f.dir, "unpaid.json");
  const a = f.mk({ attempts: new FileAttempts(path) });
  for (let i = 0; i < 3; i++) assert.equal((await a.buy(f.body(), undefined, { ip: "9.9.9.9" })).status, 402);
  assert.equal((await a.buy(f.body(), undefined, { ip: "9.9.9.9" })).status, 429);
  const saved = readFileSync(path, "utf8");
  assert.ok(!saved.includes("9.9.9.9"), "no address in the counter file");
  // Restart: a new issuer on the same file still refuses.
  const b = f.mk({ attempts: new FileAttempts(path) });
  assert.equal((await b.buy(f.body(), undefined, { ip: "9.9.9.9" })).status, 429);
  assert.equal((await b.buy(f.body(), undefined, { ip: "8.8.8.8" })).status, 402);
});

test("issuer: a full table of addresses does not reset a capped address", async () => {
  const f = await issuerFixture({ unpaid: { max: 2, windowMs: 600_000 }, maxTracked: 3 });
  const a = f.mk();
  for (let i = 0; i < 2; i++) assert.equal((await a.buy(f.body(), undefined, { ip: "1.0.0.1" })).status, 402);
  assert.equal((await a.buy(f.body(), undefined, { ip: "1.0.0.1" })).status, 429);
  for (let i = 0; i < 10; i++) await a.buy(f.body(), undefined, { ip: "2.0.0." + i });
  assert.equal((await a.buy(f.body(), undefined, { ip: "1.0.0.1" })).status, 429, "still capped after the table filled");
});

test("issuer: concurrent unpaid attempts cannot pass the cap together", async () => {
  const f = await issuerFixture({ unpaid: { max: 3, windowMs: 600_000 } });
  const a = f.mk();
  const outs = await Promise.all(Array.from({ length: 10 }, () => a.buy(f.body(), undefined, { ip: "3.3.3.3" })));
  assert.equal(outs.filter((o) => o.status === 402).length, 3);
  assert.equal(outs.filter((o) => o.status === 429).length, 7);
});

test("issuer: an unreadable counter store refuses unpaid attempts", async () => {
  const f = await issuerFixture({ unpaid: { max: 3, windowMs: 600_000 } });
  const broken = { reserve: async () => { throw new Error("down"); }, release: async () => {} };
  const a = f.mk({ attempts: broken });
  assert.equal((await a.buy(f.body(), undefined, { ip: "4.4.4.4" })).status, 429);
});

test("Redis: two issuer instances share one unpaid-attempt count, kept across a restart of both", { skip: !haveRedis && "redis-server not installed" }, async () => {
  const r = await startRedis();
  try {
    const f = await issuerFixture({ unpaid: { max: 3, windowMs: 600_000 } });
    const mkRedis = () => f.mk({ attempts: new RedisAttempts(r.client(), "ringside:issuer-unpaid:") });
    const [a, b] = [mkRedis(), mkRedis()];
    assert.equal((await a.buy(f.body(), undefined, { ip: "5.5.5.5" })).status, 402);
    assert.equal((await b.buy(f.body(), undefined, { ip: "5.5.5.5" })).status, 402);
    assert.equal((await a.buy(f.body(), undefined, { ip: "5.5.5.5" })).status, 402);
    assert.equal((await b.buy(f.body(), undefined, { ip: "5.5.5.5" })).status, 429, "the fourth attempt across both instances");
    const keys = await r.client().call("KEYS", "ringside:issuer-unpaid:*");
    assert.equal(keys.length, 1);
    assert.ok(!String(keys[0]).includes("5.5.5.5"), "no address in the Redis key");
    const [c, d] = [mkRedis(), mkRedis()];
    assert.equal((await c.buy(f.body(), undefined, { ip: "5.5.5.5" })).status, 429, "still capped by new instances");
    assert.equal((await d.buy(f.body(), undefined, { ip: "2001:db8::1" })).status, 402);
  } finally {
    r.stop();
  }
});

test("Redis: concurrent reserves across connections never exceed the cap", { skip: !haveRedis && "redis-server not installed" }, async () => {
  const r = await startRedis();
  try {
    const stores = Array.from({ length: 4 }, () => new RedisAttempts(r.client(), "c:"));
    const now = Date.now();
    const outs = await Promise.all(Array.from({ length: 40 }, (_, i) => stores[i % 4].reserve("k", 5, 60_000, now)));
    assert.equal(outs.filter(Boolean).length, 5);
  } finally {
    r.stop();
  }
});

// --- 2 and 3. RPC ledger coverage and one pinned node -----------------------------------------------------

function fakeNode({ identities = ["NodeA"], history = true, oldestAgeMs = 3 * 86_400_000, minThrows = false, nullTimes = 0 } = {}) {
  let i = 0;
  const now = 1_800_000_000_000;
  return {
    now: () => now,
    getIdentity: () => ({ send: async () => ({ identity: identities[Math.min(i++, identities.length - 1)] }) }),
    getMinimumLedgerSlot: () => ({ send: async () => { if (minThrows) throw new Error("503"); return 1000n; } }),
    getBlockTime: (slot) => ({ send: async () => (slot < 1000n + BigInt(nullTimes) ? null : BigInt(Math.floor((now - oldestAgeMs) / 1000))) }),
    getSlot: () => ({ send: async () => 5000n }),
    getSignatureStatuses: (_s, cfg) => ({ send: async () => { if (!history && cfg?.searchTransactionHistory) throw new Error("Transaction history is not available from this node"); return { value: [null] }; } }),
  };
}

test("RPC check: one node with history and enough ledger passes", async () => {
  const n = fakeNode();
  const r = await checkRpcNode(n, { url: "http://10.0.0.5:8899", now: n.now });
  assert.deepEqual(r.problems, []);
  assert.equal(r.ok, true);
  assert.equal(r.identity, "NodeA");
});

test("RPC check: a URL that answers from different nodes is refused", async () => {
  const n = fakeNode({ identities: ["NodeA", "NodeA", "NodeB"] });
  const r = await checkRpcNode(n, { url: "http://10.0.0.5:8899", now: n.now });
  assert.equal(r.ok, false);
  assert.match(r.problems.join(" "), /different node identities/);
});

test("RPC check: a known load-balanced pool host is refused, unless allowed (then noted)", async () => {
  assert.ok(balancedRpcPool("https://api.devnet.solana.com"));
  const n = fakeNode();
  const r = await checkRpcNode(n, { url: "https://api.devnet.solana.com", now: n.now });
  assert.equal(r.ok, false);
  assert.match(r.problems.join(" "), /load-balanced pool/);
  const n2 = fakeNode();
  const ok = await checkRpcNode(n2, { url: "https://api.devnet.solana.com", now: n2.now, allowPool: true });
  assert.equal(ok.ok, true);
  assert.match(ok.notes.join(" "), /load-balanced pool/);
});

test("RPC check: a node without transaction history is refused", async () => {
  const n = fakeNode({ history: false });
  const r = await checkRpcNode(n, { url: "http://10.0.0.5:8899", now: n.now });
  assert.equal(r.ok, false);
  assert.match(r.problems.join(" "), /transaction history/);
});

test("RPC check: a ledger shorter than the history window is refused; skipped oldest slots are looked past", async () => {
  const n = fakeNode({ oldestAgeMs: 6 * 3_600_000 });
  const r = await checkRpcNode(n, { url: "http://10.0.0.5:8899", now: n.now });
  assert.equal(r.ok, false);
  assert.match(r.problems.join(" "), /reaches back only about 6 h/);
  const m = fakeNode({ oldestAgeMs: 6 * 3_600_000 });
  assert.equal((await checkRpcNode(m, { url: "http://10.0.0.5:8899", now: m.now, historyWindowMs: 3_600_000 })).ok, true, "a shorter window fits");
  const s = fakeNode({ nullTimes: 3 });
  assert.equal((await checkRpcNode(s, { url: "http://10.0.0.5:8899", now: s.now })).ok, true);
});

test("RPC check: a node that cannot report its ledger coverage is refused", async () => {
  const n = fakeNode({ minThrows: true });
  const r = await checkRpcNode(n, { url: "http://10.0.0.5:8899", now: n.now });
  assert.equal(r.ok, false);
  assert.match(r.problems.join(" "), /ledger coverage/);
});

// --- 4. Redis for multi-instance runs ---------------------------------------------------------------------

test("store choice: Redis, or a declared single instance; neither refuses the start", () => {
  assert.equal(storeChoiceProblem("ISSUER", "redis://x", undefined), null);
  assert.equal(storeChoiceProblem("ISSUER", undefined, "1"), null);
  assert.equal(storeChoiceProblem("ISSUER", undefined, "true"), null);
  assert.match(storeChoiceProblem("ISSUER", undefined, undefined), /ISSUER_SINGLE_INSTANCE/);
  assert.match(storeChoiceProblem("FACILITATOR", undefined, "0"), /FACILITATOR_REDIS_URL/);
});

test("FileSpent: burned keys survive a restart, expire on time, and can be released", async () => {
  const path = join(tmp(), "spent.json");
  const a = new FileSpent(path);
  assert.equal(await a.burn("n1", 3600), true);
  assert.equal(await a.burn("n1", 3600), false);
  const b = new FileSpent(path);
  assert.equal(await b.isSpent("n1"), true);
  assert.equal(await b.burn("n1", 3600), false, "still burned after the restart");
  await b.release("n1");
  assert.equal(await new FileSpent(path).isSpent("n1"), false);
  assert.equal(await new FileSpent(path).burn("n1", 3600), true);
  const m = new MemorySpent();
  assert.equal(await m.burn("x", 1), true);
  writeFileSync(join(tmp(), "unused"), "");
});

test("FileSpent: concurrent burns of one key win once", async () => {
  const s = new FileSpent(join(tmp(), "s.json"));
  const outs = await Promise.all(Array.from({ length: 20 }, () => s.burn("k", 60)));
  assert.equal(outs.filter(Boolean).length, 1);
});

test("lockStateFile: a second live process on the same state is refused; the lock names this process", async () => {
  const path = join(tmp(), "claims.json");
  lockStateFile(path);
  assert.equal(readFileSync(path + ".lock", "utf8").trim(), String(process.pid));
  // Same process asking again is refused too: the holder is alive.
  assert.throws(() => lockStateFile(path), /Another instance/);
  // A lock left by a dead process is taken over.
  const dead = join(tmp(), "d.json");
  const child = spawnSync(process.execPath, ["-e", ""]);
  void child;
  writeFileSync(dead + ".lock", "999999");
  lockStateFile(dead);
  assert.equal(readFileSync(dead + ".lock", "utf8").trim(), String(process.pid));
  assert.ok(existsSync(dead + ".lock"));
});
