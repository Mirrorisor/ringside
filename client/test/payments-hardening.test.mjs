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
import { RespClient, RedisAttempts, FileAttempts, MemoryAttempts, FileSpent, MemorySpent, FileBudget, lockStateFile } from "../dist/budget.js";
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
    const keys = (await r.client().call("KEYS", "ringside:issuer-unpaid:*")).filter((k) => !String(k).includes("~idx:"));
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
  return { p, done, line };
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
  assert.equal(typeof a.heartbeat, "number");
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(readLock(p).heartbeat > a.heartbeat, "the heartbeat advanced");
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
