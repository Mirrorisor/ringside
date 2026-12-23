// Payments pre-mainnet hardening: shared-store unpaid counters, the RPC ledger-coverage check at startup,
// one pinned RPC node, and Redis (or a declared single instance) for the payment services.
// Run: npx tsc --outDir dist && node --test test/payments-hardening.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, statSync, utimesSync } from "node:fs";
import { hostname } from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { generateKeyPairSigner } from "@solana/kit";
import { RespClient, RedisAttempts, RedisPending, FilePending, FileAttempts, MemoryAttempts, FileSpent, MemorySpent, FileBudget, lockStateFile } from "../dist/budget.js";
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
    const keys = (await r.client().call("KEYS", "ringside:issuer-unpaid:*")).filter((k) => !String(k).includes("~idx:") && !String(k).includes(":salt:")); // buckets only, not the tables or the day's salt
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

test("lockStateFile: a second start on the same state is refused while the first holds it", async () => {
  const path = join(tmp(), "claims.json");
  const lock = lockStateFile(path);
  const rec = JSON.parse(readFileSync(path + ".lock", "utf8"));
  assert.equal(rec.pid, process.pid);
  // Same process asking again is refused too: the holder is alive.
  assert.throws(() => lockStateFile(path), /Another instance/);
  lock.release();
  assert.equal(existsSync(path + ".lock"), false, "released");
  lockStateFile(path).release();
});

// --- P-M1: a full table must not give every new address one shared bucket ---------------------------------

import { ipBucket } from "../dist/credits/issuer.js";

test("P-M1: a /48 that fills the table does not lock out new clients in other prefixes (store level)", async () => {
  for (const mk of [() => new MemoryAttempts(), () => new FileAttempts(join(tmp(), "o.json"))]) {
    const store = mk();
    const t0 = 7_000_000;
    const flood = () => ({ key: "p48:2001-db8-1", maxKeys: 5, maxOverflowKeys: 1_000 });
    for (let i = 0; i < 200; i++) await store.reserve("flood" + i, 3, 60_000, t0 + i, flood(i));
    // 5 tracked + the flood's own bucket; the rest of the flood is capped inside its prefix bucket.
    let ok = 0;
    for (let i = 0; i < 100; i++) if (await store.reserve("honest" + i, 3, 60_000, t0 + 500 + i, { key: "p48:honest" + i, maxKeys: 5, maxOverflowKeys: 1_000 })) ok++;
    assert.equal(ok, 100, "every honest client from another prefix is served");
    // Clients that share the attacker's prefix share its cap (3 attempts here), and no more.
    let shared = 0;
    for (let i = 0; i < 10; i++) if (await store.reserve("late" + i, 3, 60_000, t0 + 900 + i, flood(i))) shared++;
    assert.equal(shared, 0, "the attacker's own prefix bucket stays full");
  }
});

test("P-M1: eviction drops only idle entries and never resets a client's active limit", async () => {
  const store = new MemoryAttempts();
  const t0 = 9_000_000, W = 60_000, ov = (k) => ({ key: "p:" + k, maxKeys: 3 });
  for (let i = 0; i < 2; i++) assert.ok(await store.reserve("victim", 2, W, t0 + i, ov("v")));
  assert.equal(await store.reserve("victim", 2, W, t0 + 5, ov("v")), null);
  // Idle entries (all attempts older than the window) are evicted, oldest first, to make room.
  for (let i = 0; i < 3; i++) await store.reserve("old" + i, 2, W, t0 + 10 + i, ov("o" + i));
  const later = t0 + W + 100; // the old entries are idle now; the victim's attempts are too, so refresh the victim first
  assert.ok(await store.reserve("victim2", 2, W, later - 50, ov("v")));
  assert.ok(await store.reserve("victim2", 2, W, later - 40, ov("v")));
  for (let i = 0; i < 50; i++) await store.reserve("new" + i, 2, W, later + i, ov("n" + (i % 4)));
  assert.equal(await store.reserve("victim2", 2, W, later + 60, ov("v")), null, "the live count of victim2 was not reset by eviction");
  assert.ok(store.size <= 3 + 3 * 4 + 4, "the table stays bounded: " + store.size);
});

test("P-M1 issuer: 10,000 /64s from one /48 do not lock out buyers from other IPv6 or IPv4 prefixes", async () => {
  const f = await issuerFixture({ unpaid: { max: 3, windowMs: 600_000 }, maxTracked: 50 });
  const a = f.mk();
  const v6 = (i) => "2001:db8:aaaa:" + (i + 1).toString(16) + "::1"; // one /48, a different /64 each
  for (let i = 0; i < 10_000; i++) await a.buy(f.body(), undefined, { ip: v6(i) });
  assert.equal((await a.buy(f.body(), undefined, { ip: "2001:db8:bbbb:1::1" })).status, 402, "a new /48 is served");
  assert.equal((await a.buy(f.body(), undefined, { ip: "2001:db8:cccc:1::1" })).status, 402);
  assert.equal((await a.buy(f.body(), undefined, { ip: "198.51.100.7" })).status, 402, "an IPv4 client is served");
  assert.equal((await a.buy(f.body(), undefined, { ip: "203.0.113.9" })).status, 402);
  assert.equal((await a.buy(f.body(), undefined, { ip: v6(20_000) })).status, 429, "the flooding /48 is still capped");
  // IPv4: a /24 flood is contained the same way.
  for (let i = 0; i < 300; i++) await a.buy(f.body(), undefined, { ip: "192.0.2." + (i % 250) });
  assert.equal((await a.buy(f.body(), undefined, { ip: "192.0.3.1" })).status, 402, "another /24 is served");
  // The cap of an address already capped is not reset by the flood.
  assert.equal((await a.buy(f.body(), undefined, { ip: "100.64.0.1" })).status, 402);
});

test("P-M1 issuer: an address capped before the table filled stays capped after a flood", async () => {
  const f = await issuerFixture({ unpaid: { max: 3, windowMs: 600_000 }, maxTracked: 50 });
  const a = f.mk();
  for (let i = 0; i < 3; i++) assert.equal((await a.buy(f.body(), undefined, { ip: "100.64.0.1" })).status, 402);
  assert.equal((await a.buy(f.body(), undefined, { ip: "100.64.0.1" })).status, 429);
  for (let i = 0; i < 2_000; i++) await a.buy(f.body(), undefined, { ip: "2001:db8:aaaa:" + (i + 1).toString(16) + "::1" });
  assert.equal((await a.buy(f.body(), undefined, { ip: "100.64.0.1" })).status, 429, "its own limit was not reset");
});

// --- P-M2: per-request cost does not grow with the table ---------------------------------------------------

test("P-M2 memory: a reserve for a new key visits a constant number of entries however big the table is", async () => {
  const visited = [];
  for (const n of [100, 4_000]) {
    const store = new MemoryAttempts();
    const t0 = 1_000_000;
    for (let i = 0; i < n; i++) await store.reserve("k" + i, 5, 600_000, t0 + i, { key: "p" + (i % 7), maxKeys: n });
    const before = store.stats.visited;
    for (let i = 0; i < 20; i++) await store.reserve("n" + i, 5, 600_000, t0 + n + i, { key: "p" + (i % 7), maxKeys: n });
    visited.push((store.stats.visited - before) / 20);
  }
  assert.ok(visited[1] <= 8 && visited[1] <= visited[0] + 2, "visited per reserve: " + visited.join(" vs "));
});

test("P-M2 file: an attempt appends one small record; bytes written per attempt do not grow with the table, and a restart keeps the limits", async () => {
  const per = [];
  for (const n of [100, 3_000]) {
    const path = join(tmp(), "u.json");
    const store = new FileAttempts(path);
    const t0 = Date.now();
    for (let i = 0; i < n; i++) await store.reserve("k" + i, 5, 600_000, t0 + i);
    const before = store.stats.bytesWritten;
    const slots = [];
    for (let i = 0; i < 50; i++) slots.push(await store.reserve("n" + i, 5, 600_000, t0 + n + i));
    await store.release("n0", slots[0]);
    per.push((store.stats.bytesWritten - before) / 51);
    // Restart: the counts and the release are replayed from the log.
    const again = new FileAttempts(path);
    for (let i = 0; i < 4; i++) assert.ok(await again.reserve("k1", 5, 600_000, t0 + n + 100 + i), "k1 has room for 4 more");
    assert.equal(await again.reserve("k1", 5, 600_000, t0 + n + 200), null, "k1 is capped: 1 + 4 = 5 attempts survived the restart");
    assert.ok(await again.reserve("n0", 1, 600_000, t0 + n + 201), "the released slot of n0 stayed released");
  }
  assert.ok(per[1] < 400 && per[1] <= per[0] * 1.5, "bytes per attempt: " + per.join(" vs "));
});

test("P-M2 file: the log is compacted, stays bounded, tolerates a torn last line and keeps live counts", async () => {
  const path = join(tmp(), "c.json");
  const store = new FileAttempts(path, { compactEvery: 200 });
  const t0 = 5_000_000;
  for (let r = 0; r < 20; r++) for (let i = 0; i < 50; i++) await store.reserve("k" + i, 100, 1_000, t0 + r * 5_000 + i); // each round expires the last
  assert.ok(store.stats.compactions >= 1, "compacted");
  assert.ok(statSync(path).size < 60_000, "the file is bounded by live entries, not history: " + statSync(path).size);
  writeFileSync(path, readFileSync(path, "utf8") + '{"op":"r","k":"torn","id":"x","t":');
  const again = new FileAttempts(path);
  assert.ok(await again.reserve("k1", 100, 1_000, t0 + 19 * 5_000 + 60), "reload after a torn write");
});

test("P-M2 Redis: a reserve for a new address costs the same commands at 200 and 3,000 tracked addresses, with no SCAN", { skip: !haveRedis && "redis-server not installed" }, async () => {
  const r = await startRedis();
  try {
    const c = r.client();
    const calls = async () => {
      const info = String(await c.call("INFO", "commandstats"));
      let total = 0, scan = 0;
      for (const m of info.matchAll(/cmdstat_(\w+):calls=(\d+)/g)) { if (m[1] === "info") continue; total += Number(m[2]); if (m[1] === "scan") scan += Number(m[2]); }
      return { total, scan };
    };
    const deltas = [];
    let filled = 0;
    const now = Date.now();
    for (const n of [200, 3_000]) {
      const store = new RedisAttempts(r.client(), "pm2:" + n + ":");
      for (; filled < n; filled++) await store.reserve("k" + filled, 5, 600_000, now + filled, { key: "p" + (filled % 7), maxKeys: 1_000_000 });
      filled = 0;
      const before = await calls();
      for (let i = 0; i < 10; i++) await store.reserve("new" + i, 5, 600_000, now + 10_000 + i, { key: "p" + (i % 7), maxKeys: 1_000_000 });
      const after = await calls();
      assert.equal(after.scan - before.scan, 0, "no SCAN");
      deltas.push((after.total - before.total) / 10);
    }
    assert.ok(deltas[1] <= deltas[0] + 1, "commands per reserve: " + deltas.join(" vs "));
  } finally {
    r.stop();
  }
});

test("P-M1 Redis: a /48 flood does not lock out clients in other prefixes, and eviction keeps a live count", { skip: !haveRedis && "redis-server not installed" }, async () => {
  const r = await startRedis();
  try {
    const store = new RedisAttempts(r.client(), "pm1:");
    const t0 = Date.now(), W = 60_000;
    for (let i = 0; i < 100; i++) await store.reserve("flood" + i, 3, W, t0 + i, { key: "p48:flood", maxKeys: 5, maxOverflowKeys: 1_000 });
    let ok = 0;
    for (let i = 0; i < 30; i++) if (await store.reserve("honest" + i, 3, W, t0 + 200 + i, { key: "p48:h" + i, maxKeys: 5, maxOverflowKeys: 1_000 })) ok++;
    assert.equal(ok, 30);
    for (let i = 0; i < 3; i++) assert.ok(await store.reserve("victim", 3, W, t0 + 300 + i, { key: "p48:v", maxKeys: 5, maxOverflowKeys: 1_000 }));
    for (let i = 0; i < 40; i++) await store.reserve("churn" + i, 3, W, t0 + 400 + i, { key: "p48:c" + (i % 5), maxKeys: 5, maxOverflowKeys: 1_000 });
    assert.equal(await store.reserve("victim", 3, W, t0 + 500, { key: "p48:v", maxKeys: 5, maxOverflowKeys: 1_000 }), null, "victim still capped");
  } finally {
    r.stop();
  }
});

// --- P-M3: the single-instance lock --------------------------------------------------------------------------

const lockPath = () => join(tmp(), "state.json");
const readLock = (p) => JSON.parse(readFileSync(p + ".lock", "utf8"));

function runChild(code, ...args) {
  const p = spawn(process.execPath, ["--input-type=module", "-e", code, ...args], { stdio: ["ignore", "pipe", "inherit"] });
  const out = [];
  p.stdout.on("data", (d) => out.push(String(d)));
  const done = new Promise((r) => p.on("exit", (code, sig) => r({ code, sig, out: out.join("") })));
  const line = (re) => new Promise((ok) => { const t = setInterval(() => { if (re.test(out.join(""))) { clearInterval(t); ok(); } }, 10); });
  return { p, done, line, out };
}
const HOLD = `import { lockStateFile } from "${new URL("../dist/budget.js", import.meta.url).href}";
try { lockStateFile(process.argv[1], { staleMs: Number(process.argv[2] ?? 600), heartbeatMs: 100 }); console.log("LOCKED"); } catch (e) { console.log("REFUSED " + e.message); process.exit(3); }
setInterval(() => {}, 1000);`;

test("P-M3: the lock record holds host id, boot id, pid and a heartbeat that keeps moving", async () => {
  const p = lockPath();
  const lock = lockStateFile(p, { heartbeatMs: 40, staleMs: 400 });
  const a = readLock(p);
  assert.equal(a.pid, process.pid);
  assert.equal(typeof a.hostId, "string");
  assert.ok(a.hostId.length > 0);
  assert.equal(typeof a.bootId, "string");
  assert.equal(typeof a.startedAt, "number");
  assert.equal("heartbeat" in a, false, "the heartbeat is the file's mtime, not a field that goes stale");
  const m0 = statSync(p + ".lock").mtimeMs, raw0 = readFileSync(p + ".lock", "utf8");
  await new Promise((r) => setTimeout(r, 250));
  assert.ok(statSync(p + ".lock").mtimeMs > m0, "the heartbeat (the lock's mtime) advanced");
  assert.equal(readFileSync(p + ".lock", "utf8"), raw0, "the heartbeat never rewrites the lock's contents");
  lock.release();
});

test("P-M3: a lock left by a killed process is refused while fresh and taken over once its heartbeat is stale", async () => {
  const p = lockPath();
  const child = runChild(HOLD, p, "600");
  await child.line(/LOCKED/);
  child.p.kill("SIGKILL"); // no exit handler runs: the lock stays
  await child.done;
  assert.ok(existsSync(p + ".lock"), "the lock was left behind");
  assert.throws(() => lockStateFile(p, { staleMs: 600 }), /Another instance|fresh|heartbeat/i, "fresh: the owner may still be alive");
  await new Promise((r) => setTimeout(r, 900));
  const lock = lockStateFile(p, { staleMs: 600 });
  assert.equal(readLock(p).pid, process.pid);
  lock.release();
});

test("P-M3: SIGTERM and SIGINT release the lock", async () => {
  for (const sig of ["SIGTERM", "SIGINT"]) {
    const p = lockPath();
    const child = runChild(HOLD, p, "5000");
    await child.line(/LOCKED/);
    assert.ok(existsSync(p + ".lock"));
    child.p.kill(sig);
    const r = await child.done;
    assert.equal(r.sig, sig, "the process still ends by the signal");
    assert.equal(existsSync(p + ".lock"), false, sig + " released the lock");
  }
});

test("P-M3: a restart with the same PID takes over its own earlier lock once the heartbeat is stale, and PID reuse never refuses a stale lock", () => {
  const p = lockPath();
  const me = lockStateFile(p, { staleMs: 500 });
  const rec = readLock(p);
  me.release();
  // The previous incarnation (same host, same pid as now, e.g. pid 1 in a container) died: its heartbeat stopped.
  const aged = (r) => { writeFileSync(p + ".lock", JSON.stringify(r)); const t = (Date.now() - 5_000) / 1000; utimesSync(p + ".lock", t, t); };
  aged({ ...rec, instanceId: "old-incarnation", heartbeat: Date.now() - 5_000 });
  const lock = lockStateFile(p, { staleMs: 500 });
  assert.notEqual(readLock(p).instanceId, "old-incarnation");
  lock.release();
  // PID 1 (alive) in a lock with an old heartbeat does not matter either.
  aged({ ...rec, pid: 1, instanceId: "x", heartbeat: Date.now() - 5_000 });
  lockStateFile(p, { staleMs: 500 }).release();
});

test("P-M3: a fresh lock from another host is refused, a stale one is taken over", () => {
  const p = lockPath();
  const base = { hostId: "some-other-host", bootId: "boot-x", pid: 4242, instanceId: "foreign", startedAt: Date.now() };
  writeFileSync(p + ".lock", JSON.stringify({ ...base, heartbeat: Date.now() }));
  assert.throws(() => lockStateFile(p, { staleMs: 1_000 }), /some-other-host|another host/i);
  assert.equal(readLock(p).instanceId, "foreign", "the foreign lock is untouched");
  const old = Date.now() - 10_000;
  writeFileSync(p + ".lock", JSON.stringify({ ...base, heartbeat: old }));
  utimesSync(p + ".lock", old / 1000, old / 1000);
  lockStateFile(p, { staleMs: 1_000 }).release();
});

test("P-M3: two processes racing to take over one stale lock: exactly one wins", async () => {
  const p = lockPath();
  const old = Date.now() - 60_000;
  writeFileSync(p + ".lock", JSON.stringify({ hostId: "h", bootId: "b", pid: 7, instanceId: "dead", startedAt: old, heartbeat: old }));
  utimesSync(p + ".lock", old / 1000, old / 1000);
  const kids = Array.from({ length: 8 }, () => runChild(HOLD, p, "5000"));
  await new Promise((r) => setTimeout(r, 1_200));
  const locked = kids.filter((k) => k.p.exitCode === null).length;
  for (const k of kids) k.p.kill("SIGKILL");
  await Promise.all(kids.map((k) => k.done));
  assert.equal(locked, 1, "exactly one starter holds the lock");
});

test("P-M3: FileBudget uses the same lock: a second budget on one file is refused, close() releases", () => {
  const p = join(tmp(), "budget.json");
  const a = new FileBudget(p);
  assert.throws(() => new FileBudget(p), /Another instance/);
  a.close();
  new FileBudget(p).close();
});

test("P-M3: a lock written by the previous version (a bare PID) is respected while fresh and replaced when old", () => {
  const p = lockPath();
  writeFileSync(p + ".lock", "4242");
  assert.throws(() => lockStateFile(p, { staleMs: 1_000 }), /Another instance/);
  const old = (Date.now() - 10_000) / 1000;
  utimesSync(p + ".lock", old, old);
  lockStateFile(p, { staleMs: 1_000 }).release();
});

// --- fix round 1 -------------------------------------------------------------------------------------------

const tiersFor = (i, big = false) => ({
  maxKeys: 20,
  tiers: [
    { key: "p48:" + i, max: 5, maxKeys: 20 },
    { key: "p32:" + (big ? "A" : i), max: 50, maxKeys: 20 },
    { key: "global", max: 400, lastResort: true },
  ],
});

async function slashThirtyTwoFlood(store) {
  const t0 = Date.now(), W = 600_000;
  // One /32 (every address has its own /48 and /64) floods far past both tables.
  for (let i = 0; i < 3_000; i++) await store.reserve("flood" + i, 3, W, t0 + i, tiersFor("f" + i, true));
  let ok = 0;
  for (let i = 0; i < 40; i++) if (await store.reserve("honest" + i, 3, W, t0 + 5_000 + i, tiersFor("h" + i))) ok++;
  return ok;
}

test("P-M1-M: a /32 flood does not lock out clients in other /32s, even when both prefix tables are full (store level)", async () => {
  for (const store of [new MemoryAttempts(), new FileAttempts(join(tmp(), "t.json"))]) {
    assert.equal(await slashThirtyTwoFlood(store), 40);
  }
});

test("P-M1-M: past both tables a large global last-resort bucket serves, then refuses", async () => {
  const store = new MemoryAttempts();
  const t0 = 1_000, W = 600_000;
  const ov = (i) => ({ maxKeys: 2, tiers: [{ key: "a" + i, max: 5, maxKeys: 2 }, { key: "b" + i, max: 5, maxKeys: 2 }, { key: "global", max: 10, lastResort: true }] });
  let ok = 0;
  for (let i = 0; i < 100; i++) if (await store.reserve("k" + i, 3, W, t0 + i, ov(i))) ok++;
  // 2 tracked + 2 /48 buckets + 2 /32 buckets, one attempt each, then the global bucket takes 10.
  assert.equal(ok, 14, "served: " + ok);
});

test("P-M1-L1: attempts made under an overflow bucket also count against the address's own cap", async () => {
  for (const store of [new MemoryAttempts(), new FileAttempts(join(tmp(), "own.json"))]) {
    const t0 = 1_000_000, W = 600_000;
    const ov = { maxKeys: 2, tiers: [{ key: "p", max: 100, maxKeys: 50 }] };
    for (const k of ["a", "b"]) assert.ok(await store.reserve(k, 3, W, t0, ov)); // the table is full
    for (let i = 0; i < 3; i++) assert.ok(await store.reserve("x", 3, W, t0 + 1 + i, ov), "x " + i);
    assert.equal(await store.reserve("x", 3, W, t0 + 10, ov), null, "x used its own cap of 3 inside the overflow bucket");
    // The address stays capped when the table has room again (the others' attempts have left the window).
    assert.equal(await store.reserve("x", 3, W, t0 + 20, { maxKeys: 50, tiers: [] }), null, "and the count follows it into the table");
  }
});

test("P-M1-M issuer: one IPv6 /32 and one IPv4 /16 flooding their prefix tables do not lock out other prefixes", async () => {
  const f = await issuerFixture({ unpaid: { max: 3, windowMs: 600_000 }, maxTracked: 20 });
  const a = f.mk();
  const hex = (n) => n.toString(16);
  for (let i = 0; i < 3_000; i++) await a.buy(f.body(), undefined, { ip: "2001:db8:" + hex(i + 1) + ":1::1" }); // one /32, 3,000 /48s
  assert.equal((await a.buy(f.body(), undefined, { ip: "2001:db9:1:1::1" })).status, 402, "another /32");
  assert.equal((await a.buy(f.body(), undefined, { ip: "2a02:1:2:3::4" })).status, 402);
  assert.equal((await a.buy(f.body(), undefined, { ip: "198.51.100.7" })).status, 402, "IPv4");
  for (let i = 0; i < 3_000; i++) await a.buy(f.body(), undefined, { ip: "10.1." + (i % 250) + "." + (((i / 250) | 0) + 1) }); // one IPv4 /16, 250 /24s
  assert.equal((await a.buy(f.body(), undefined, { ip: "203.0.113.9" })).status, 402, "an IPv4 client elsewhere");
  assert.equal((await a.buy(f.body(), undefined, { ip: "2001:db8:ffff:1::1" })).status, 429, "the flooding /32 is capped");
});

test("P-M1-M Redis: the same /32 flood, and the own cap inside overflow, hold in Redis", { skip: !haveRedis && "redis-server not installed" }, async () => {
  const r = await startRedis();
  try {
    const store = new RedisAttempts(r.client(), "pm1m:");
    assert.equal(await slashThirtyTwoFlood(store), 40);
    const t0 = Date.now(), W = 600_000;
    const ov = { maxKeys: 2, tiers: [{ key: "p", max: 100, maxKeys: 50 }] };
    const s2 = new RedisAttempts(r.client(), "own:");
    for (const k of ["a", "b"]) assert.ok(await s2.reserve(k, 3, W, t0, ov));
    for (let i = 0; i < 3; i++) assert.ok(await s2.reserve("x", 3, W, t0 + 1 + i, ov));
    assert.equal(await s2.reserve("x", 3, W, t0 + 10, ov), null);
    // A released overflow attempt frees the prefix bucket, the own bucket and the index.
    const slot = await s2.reserve("y", 3, W, t0 + 11, ov);
    assert.ok(slot);
    await s2.release("y", slot);
    assert.ok(await s2.reserve("y", 3, W, t0 + 12, ov));
  } finally {
    r.stop();
  }
});

test("P-M2-L2: replaying release lines against a big table does not scan it", async () => {
  const path = join(tmp(), "rel.json");
  const a = new FileAttempts(path);
  const t0 = Date.now(), W = 600_000;
  const slots = [];
  for (let i = 0; i < 2_000; i++) slots.push(await a.reserve("k" + i, 5, W, t0 + i));
  for (let i = 0; i < 500; i++) await a.release("k" + i, slots[i]);
  const b = new FileAttempts(path);
  assert.equal(b.stats.scans, 0, "each release found its bucket directly");
  assert.ok(await b.reserve("k0", 1, W, t0 + 5_000), "a released attempt stayed released");
  assert.equal(await b.reserve("k1999", 1, W, t0 + 5_001), null, "an unreleased one stayed counted");
});

test("P-M2-L1: RedisPending keeps an index, so a sweep needs no SCAN; entries are batched; expired and deleted keys leave the index", { skip: !haveRedis && "redis-server not installed" }, async () => {
  const r = await startRedis();
  try {
    const c = r.client();
    const scans = async () => Number(/cmdstat_scan:calls=(\d+)/.exec(String(await c.call("INFO", "commandstats")))?.[1] ?? 0);
    const pend = new RedisPending(r.client(), "pp:");
    // A record written before the index existed is picked up once (backfill), then everything is indexed.
    await c.call("SET", "pp:x402:old", "v-old", "EX", 100);
    for (let i = 0; i < 50; i++) await pend.put("x402:k" + i, "v" + i, 100);
    await pend.put("other:z", "z", 100);
    await pend.put("x402:short", "s", 1);
    const first = await pend.entries("x402:");
    assert.equal(first.length, 52);
    const before = await scans();
    const again = await pend.entries("x402:");
    assert.equal(again.length, 52);
    assert.equal(await scans() - before, 0, "no SCAN after the backfill");
    await pend.del("x402:k0");
    assert.equal((await pend.keys("x402:")).includes("x402:k0"), false);
    assert.equal(await pend.add("x402:new", "n", 100), true);
    assert.equal(await pend.add("x402:new", "n2", 100), false);
    assert.ok((await pend.keys("x402:")).includes("x402:new"));
    await new Promise((r) => setTimeout(r, 1_200));
    assert.equal((await pend.keys("x402:")).includes("x402:short"), false, "an expired record is not listed");
    assert.deepEqual((await pend.entries("other:")).map((e) => e[1]), ["z"]);
  } finally {
    r.stop();
  }
});

// --- P-M3-M: the lock is fenced ---

test("P-M3-M: assertHeld fails after the lock was taken over, and stores refuse to write", async () => {
  const p = lockPath();
  let lostWhy = "";
  const a = lockStateFile(p, { staleMs: 300, heartbeatMs: 10_000, onLost: (w) => { lostWhy = w; } });
  const spent = new FileSpent(p + ".spent.json", a);
  const pend = new FilePending(p + ".pending.json", a);
  const att = new FileAttempts(p + ".att.json", { lock: a });
  assert.equal(await spent.burn("k1", 60), true);
  a.assertHeld();
  // The holder stalls: a successor (another process) takes the lock over; here its record is written over the old one.
  const rec = readLock(p);
  writeFileSync(p + ".lock", JSON.stringify({ ...rec, instanceId: "successor", pid: rec.pid + 1 }));
  assert.throws(() => a.assertHeld(), /lock/i);
  assert.match(lostWhy, /lost/);
  await assert.rejects(spent.burn("k2", 60), /lock/i);
  assert.equal(await spent.isSpent("k2"), false, "the refused burn left no trace in memory");
  await assert.rejects(pend.put("a", "b", 60), /lock/i);
  await assert.rejects(att.reserve("z", 3, 60_000, Date.now()), /lock/i);
  assert.equal(existsSync(p + ".spent.json") && readFileSync(p + ".spent.json", "utf8").includes("k2"), false);
});

test("P-M3-M: a holder paused with SIGSTOP and resumed after a successor took over writes nothing and exits; no nonce is burned twice", async () => {
  const p = lockPath();
  const code = `import { lockStateFile, FileSpent } from "${new URL("../dist/budget.js", import.meta.url).href}";
const p = process.argv[1];
const lock = lockStateFile(p, { staleMs: 600, heartbeatMs: 100 });
const spent = new FileSpent(p + ".spent.json", lock);
console.log("LOCKED");
let i = 0;
setInterval(async () => { const n = i++; try { await spent.burn("child-" + n, 3600); console.log("burned " + n); } catch (e) { console.log("ERR " + n); } }, 50);`;
  const child = runChild(code, p);
  await child.line(/burned 3/);
  child.p.kill("SIGSTOP");
  await new Promise((r) => setTimeout(r, 100));
  const seenBeforeStop = [...child.out.join("").matchAll(/burned (\d+)/g)].map((m) => Number(m[1]));
  await new Promise((r) => setTimeout(r, 1_100));
  const lock = lockStateFile(p, { staleMs: 600 }); // takes over the stale lock
  const spent = new FileSpent(p + ".spent.json", lock);
  assert.equal(await spent.burn("successor-1", 3600), true);
  assert.equal(await spent.burn("child-0", 3600), false, "what the holder burned before the pause is known to the successor");
  const mark = child.out.join("").length;
  child.p.kill("SIGCONT");
  const r = await child.done;
  assert.notEqual(r.code, 0, "the resumed holder exited");
  assert.equal(child.out.join("").slice(mark).includes("burned"), false, "and burned nothing after the resume");
  const file = readFileSync(p + ".spent.json", "utf8");
  assert.ok(file.includes("successor-1"), "the successor's burn was not overwritten");
  const last = Math.max(...seenBeforeStop);
  assert.equal(file.includes("child-" + (last + 3)), false, "the resumed holder wrote nothing");
  lock.release();
});

test("P-M3-L2: a stale takeover mutex left by a dead starter is cleared by exactly one starter; eight racing starters, one winner", async () => {
  const p = lockPath();
  const old = Date.now() - 60_000;
  writeFileSync(p + ".lock", JSON.stringify({ hostId: "h", bootId: "b", pid: 7, instanceId: "dead", startedAt: old, heartbeat: old }));
  writeFileSync(p + ".lock.takeover", "");
  for (const f of [".lock", ".lock.takeover"]) utimesSync(p + f, old / 1000, old / 1000);
  const kids = Array.from({ length: 8 }, () => runChild(HOLD, p, "5000"));
  await new Promise((r) => setTimeout(r, 1_500));
  const locked = kids.filter((k) => k.p.exitCode === null).length;
  for (const k of kids) k.p.kill("SIGKILL");
  await Promise.all(kids.map((k) => k.done));
  assert.equal(locked, 1);
  assert.equal(existsSync(p + ".lock.takeover"), false, "no mutex left behind");
});

// --- fix round 2 ---

async function trackedStaysServed(store, W = 600_000) {
  const t0 = Date.now();
  const ov = (i, p16 = "w") => ({ maxKeys: 3, tiers: [{ key: "n" + i, max: 5, maxKeys: 500 }, { key: p16, max: 20, maxKeys: 500 }, { key: "g", max: 100, lastResort: true }] });
  // Tracked clients, each with one attempt, before the table fills (they are in the table, with cap 3).
  for (const k of ["t1", "t2"]) assert.ok(await store.reserve(k, 3, W, t0, ov(0)));
  assert.ok(await store.reserve("filler", 3, W, t0, ov(1))); // table is full (3)
  // Flood one /16 and one /32 (the wide bucket) with new addresses until it refuses.
  let accepted = 0;
  for (let i = 0; i < 500; i++) if (await store.reserve("flood" + i, 3, W, t0 + 1 + i, ov(100 + i))) accepted++;
  assert.ok(accepted >= 20 && accepted < 100, "the wide bucket filled: " + accepted);
  assert.equal(await store.reserve("new-in-range", 3, W, t0 + 900, ov(900)), null, "a new address in the flooded range is refused");
  // Tracked clients under their own cap still pass: they count only against their own entry.
  for (const k of ["t1", "t2"]) {
    assert.ok(await store.reserve(k, 3, W, t0 + 1_000, ov(0)), k + " second attempt");
    assert.ok(await store.reserve(k, 3, W, t0 + 1_001, ov(0)), k + " third attempt");
    assert.equal(await store.reserve(k, 3, W, t0 + 1_002, ov(0)), null, k + " is capped by its own cap");
  }
}

test("F5r1-M1: tracked addresses count only against their own entry; a flooded /16 does not lock them out (memory, file)", async () => {
  await trackedStaysServed(new MemoryAttempts());
  await trackedStaysServed(new FileAttempts(join(tmp(), "m1.json")));
});

test("F5r1-M1 Redis: the same, in Redis", { skip: !haveRedis && "redis-server not installed" }, async () => {
  const r = await startRedis();
  try {
    await trackedStaysServed(new RedisAttempts(r.client(), "m1:"));
  } finally {
    r.stop();
  }
});

test("F5r1-M1 issuer: a tracked buyer is still served after a full table and a flooded /16", async () => {
  const f = await issuerFixture({ unpaid: { max: 3, windowMs: 600_000 }, maxTracked: 20 });
  const a = f.mk();
  assert.equal((await a.buy(f.body(), undefined, { ip: "203.0.113.5" })).status, 402);
  for (let i = 0; i < 25; i++) await a.buy(f.body(), undefined, { ip: "2001:db8:aaaa:" + (i + 1).toString(16) + "::1" }); // the table fills
  for (let i = 0; i < 400; i++) await a.buy(f.body(), undefined, { ip: "203.0." + (i % 40) + "." + ((i / 40) | 0) + 1 }); // one /16, many /24s
  assert.equal((await a.buy(f.body(), undefined, { ip: "203.0.113.5" })).status, 402, "the tracked buyer is served");
  assert.equal((await a.buy(f.body(), undefined, { ip: "203.0.113.5" })).status, 402);
  assert.equal((await a.buy(f.body(), undefined, { ip: "203.0.113.5" })).status, 429, "up to its own cap of 3");
  assert.equal((await a.buy(f.body(), undefined, { ip: "198.51.100.7" })).status, 402, "another /16 is served");
});

test("F5r1-L5: a corrupt pending file is an error, never an empty store that the next write would overwrite", async () => {
  const path = join(tmp(), "pend.json");
  writeFileSync(path, "{not json");
  const pend = new FilePending(path);
  await assert.rejects(pend.put("a", "b", 60), /pending/i);
  assert.equal(readFileSync(path, "utf8"), "{not json", "the file was left alone");
  assert.equal(await new FilePending(join(tmp(), "none.json")).get("x"), null, "a missing file is just empty");
});

// --- AG-L13: the unpaid counters are keyed by the store's daily salt, and old lines go ---
import { createHmac } from "node:crypto";

const DAY_MS = 86_400_000;
/** Records the keys an issuer counts under. */
const recording = (inner, keys) => ({ daySalt: (d) => inner.daySalt(d), reserve: (k, ...a) => { keys.push(k); return inner.reserve(k, ...a); }, release: (k, s) => inner.release(k, s) });

async function keysOn(f, store, t) {
  const keys = [];
  await f.mk({ attempts: recording(store, keys), now: () => t }).buy(f.body(), undefined, { ip: "9.9.9.9" });
  return keys;
}

test("AG-L13: the counter key is the same for a store's day, new the next day, and not derivable from the quote secret", async () => {
  const f = await issuerFixture();
  const store = new FileAttempts(join(f.dir, "unpaid.json"));
  const t = 100 * DAY_MS + 1_000;
  const [today] = await keysOn(f, store, t);
  assert.deepEqual(await keysOn(f, store, t + 5_000), [today]);
  assert.deepEqual(await keysOn(f, new FileAttempts(join(f.dir, "unpaid.json")), t + 6_000), [today], "kept across a restart");
  assert.notEqual(today, createHmac("sha256", SECRET).update("ringside-credit-unpaid-v1").update("9.9.9.9").digest("hex").slice(0, 32));
  assert.notEqual((await keysOn(f, new MemoryAttempts(), t))[0], today, "another store has another salt");
  const salt = Buffer.from(await store.daySalt(100)).toString("base64");
  const [tomorrow] = await keysOn(f, store, t + DAY_MS);
  assert.notEqual(tomorrow, today);
  assert.ok(!readFileSync(join(f.dir, "unpaid.json"), "utf8").includes(salt), "yesterday's salt is gone from the file");
});

test("AG-L13: expired lines leave the attempt log without waiting for a thousand more", async () => {
  const path = join(tmp(), "a.json");
  const store = new FileAttempts(path);
  await store.reserve("old-key", 5, 1_000, 10_000);
  await store.reserve("new-key", 5, 1_000, 11_000);
  assert.match(readFileSync(path, "utf8"), /old-key/);
  await store.reserve("newer-key", 5, 1_000, 13_000);
  assert.doesNotMatch(readFileSync(path, "utf8"), /old-key|new-key"/);
});

test("Redis: the attempt store's day salt is shared and expires", { skip: !haveRedis && "redis-server not installed" }, async () => {
  const r = await startRedis();
  try {
    const a = new RedisAttempts(r.client(), "t:"), b = new RedisAttempts(r.client(), "t:");
    assert.deepEqual(await a.daySalt(5), await b.daySalt(5));
    assert.notDeepEqual(await a.daySalt(6), await a.daySalt(5));
    const ttl = Number(await r.client().call("PTTL", "t:salt:5"));
    assert.ok(ttl > 0 && ttl <= 26 * 3_600_000);
  } finally { r.stop(); }
});

test("AG2-L4: a large attempt log with a torn last line still loads", () => {
  const path = join(tmp(), "big.json");
  const lines = Array.from({ length: 200_000 }, (_, i) => JSON.stringify({ op: "r", id: "i" + i, t: 1_000 + i, b: [[0, "k" + (i % 50)]] }));
  writeFileSync(path, lines.join("\n") + '\n{"op":"r"');
  assert.doesNotThrow(() => new FileAttempts(path));
});
