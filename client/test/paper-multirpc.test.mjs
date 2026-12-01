import test from "node:test";
import assert from "node:assert/strict";
import { MultiRpc, parseRpcUrls, parseRpcMaxRps, rpcEntriesFromEnv, vetProviders, cooldownSec, isGpaUnsupported, PassThroughLimiter } from "../dist/paper/multirpc.js";
import { RpcPriceSource } from "../dist/paper/prices.js";
import { MAINNET_GENESIS_HASH, DEVNET_GENESIS_HASH } from "../dist/cluster.js";
import { paperClusterError } from "../dist/paper/setup.js";
import { redact, secretValues } from "../dist/logredact.js";

const KEY1 = "abcdef1234567890SECRETKEYONE", KEY2 = "zzzzzzzz9999999999SECRETKEYTWO", KEY3 = "qqqqqqqq5555555555SECRETKEYTHREE";
const U1 = `https://mainnet.helius-rpc.com/?api-key=${KEY1}`;
const U2 = `https://solana-mainnet.g.alchemy.com/v2/${KEY2}`;
const U3 = `https://my-name.solana-mainnet.quiknode.pro/${KEY3}/`;

/** A scriptable fake provider. `behave` may throw to simulate failure. */
function fake(name) {
  const f = { name, calls: { slot: 0, multi: 0, gpa: 0, exists: 0 }, fail: null, gpaFail: null };
  f.rpc = {
    async getSlot() { f.calls.slot++; if (f.fail) throw f.fail; return 100n; },
    async getMultiple(keys) { f.calls.multi++; if (f.fail) throw f.fail; return keys.map(() => new Uint8Array([1])); },
    async getMultipleInfo(keys) { f.calls.multi++; if (f.fail) throw f.fail; return keys.map(() => null); },
    async getCurves() { f.calls.gpa++; if (f.gpaFail) throw f.gpaFail; if (f.fail) throw f.fail; return [{ key: name, data: new Uint8Array(0) }]; },
    async accountExists() { f.calls.exists++; if (f.fail) throw f.fail; return true; },
  };
  return f;
}
const urls = [U1, U2, U3];
function make(n = 3, extra = {}) {
  const clock = { t: 1_000_000 };
  const fs = Array.from({ length: n }, (_, i) => fake(`p${i + 1}`));
  const logs = [];
  const m = new MultiRpc(fs.map((f, i) => ({ url: urls[i], rpc: f.rpc, maxRps: 1_000_000 })), { nowMs: () => clock.t, log: (s) => logs.push(s), ...extra });
  return { m, fs, clock, logs };
}
const http = (status, msg = "boom") => Object.assign(new Error(msg), { context: { statusCode: status } });

test("round-robin spreads reads evenly across healthy providers", async () => {
  const { m, fs } = make();
  for (let i = 0; i < 9; i++) await m.getSlot();
  assert.deepEqual(fs.map((f) => f.calls.slot), [3, 3, 3]);
  await m.getMultiple(["a"]); await m.getMultipleInfo(["a"]);
  assert.equal(fs.reduce((a, f) => a + f.calls.multi, 0), 2);
});

test("an error fails over once to the next provider and cools the failing one down", async () => {
  const { m, fs, logs } = make();
  fs[0].fail = new Error("connection reset");
  assert.equal(await m.getSlot(), 100n);
  assert.equal(fs[0].calls.slot, 1); assert.equal(fs[1].calls.slot, 1);
  const st = m.status();
  assert.equal(st[0].healthy, false); assert.equal(st[0].cooldownSec, 10); assert.equal(st[0].errors, 1);
  assert.ok(logs.some((l) => /#1 mainnet\.helius-rpc\.com failed/.test(l)));
  for (let i = 0; i < 6; i++) await m.getSlot(); // provider 1 is skipped while cooling down
  assert.equal(fs[0].calls.slot, 1);
});

test("HTTP 429 fails over and cools down; a timeout does too", async () => {
  const a = make();
  a.fs[0].fail = http(429, "Too Many Requests");
  assert.equal(await a.m.getMultiple(["k"]).then((r) => r.length), 1);
  assert.equal(a.m.status()[0].healthy, false);
  const b = make(2, { timeoutMs: 20 });
  b.fs[0].rpc.getSlot = () => new Promise(() => {}); // hangs
  assert.equal(await b.m.getSlot(), 100n);
  assert.equal(b.m.status()[0].healthy, false); assert.equal(b.m.status()[0].errors, 1);
});

test("cooldown grows 10, 30, 60 s, caps at 5 min, and a provider returns after it (fake clock)", async () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 9].map(cooldownSec), [10, 30, 60, 120, 240, 300, 300]);
  const { m, fs, clock } = make(2);
  fs[0].fail = new Error("down");
  await m.getSlot(); // p1 fails (rr starts at p1), p2 serves
  assert.equal(m.status()[0].cooldownSec, 10);
  clock.t += 9_000; assert.equal(m.status()[0].healthy, false);
  clock.t += 1_001; assert.equal(m.status()[0].healthy, true);
  await m.getSlot(); await m.getSlot(); // p1 retried after the cooldown, fails again: 30 s
  assert.equal(m.status()[0].cooldownSec, 30);
  fs[0].fail = null; clock.t += 31_000;
  await m.getSlot(); await m.getSlot();
  assert.equal(m.status()[0].healthy, true);
  const before = fs[0].calls.slot; await m.getSlot(); await m.getSlot();
  assert.ok(fs[0].calls.slot > before); // back in rotation, failure count reset
});

test("getProgramAccounts: unsupported providers are marked and never asked again, but serve other calls", async () => {
  const { m, fs } = make();
  fs[0].gpaFail = Object.assign(new Error("Method not found"), { context: { code: -32601 } });
  fs[1].gpaFail = http(403, "forbidden: upgrade your plan");
  const r = await m.getCurves();
  assert.equal(r[0].key, "p3");
  assert.deepEqual(m.status().map((s) => s.gpa), ["unsupported", "unsupported", "ok"]);
  assert.ok(m.status().every((s) => s.healthy && s.errors === 0)); // refusing gPA is not a health failure
  for (let i = 0; i < 4; i++) await m.getCurves();
  assert.deepEqual([fs[0].calls.gpa, fs[1].calls.gpa], [1, 1]);
  for (let i = 0; i < 6; i++) await m.getSlot();
  assert.ok(fs[0].calls.slot > 0 && fs[1].calls.slot > 0);
  assert.ok(isGpaUnsupported(new Error("-32010 excluded from account secondary indexes")));
  assert.ok(!isGpaUnsupported(http(429, "rate limit")));
});

test("getProgramAccounts: a transient failure moves on to the next provider; all unsupported throws", async () => {
  const { m, fs } = make(2);
  fs[0].gpaFail = new Error("socket hang up");
  assert.equal((await m.getCurves())[0].key, "p2");
  assert.equal(m.status()[0].gpa, "unknown"); assert.equal(m.status()[0].healthy, false);
  const z = make(2);
  for (const f of z.fs) f.gpaFail = new Error("method not supported");
  await assert.rejects(() => z.m.getCurves(), /method not supported/);
  await assert.rejects(() => z.m.getCurves(), /no RPC provider supports getProgramAccounts/);
});

test("when every provider fails the last error is thrown, with no key in it", async () => {
  const { m, fs } = make(2);
  fs[0].fail = new Error(`fetch failed for ${U1}`);
  fs[1].fail = new Error(`fetch failed for ${U2}?x=1`);
  await assert.rejects(() => m.getSlot(), (e) => { assert.match(e.message, /#2 solana-mainnet\.g\.alchemy\.com: fetch failed/); assert.ok(!e.message.includes(KEY2)); return true; });
  await assert.rejects(() => m.getSlot(), /fetch failed|cooling/); // both cooling down: still an error, not a hang
});

test("a single provider is never parked in a cooldown", async () => {
  const { m, fs } = make(1);
  fs[0].fail = new Error("blip");
  await assert.rejects(() => m.getSlot());
  fs[0].fail = null;
  assert.equal(await m.getSlot(), 100n);
  assert.equal(m.status()[0].cooldownSec, 0);
});

test("status and the usage log line contain hostnames only: no path, query or key", async () => {
  const { m, fs } = make();
  fs[1].fail = new Error("x");
  for (let i = 0; i < 5; i++) await m.getSlot();
  const out = JSON.stringify(m.status()) + m.reportLine();
  for (const bad of [KEY1, KEY2, KEY3, "api-key", "/v2/", "https://", "quiknode.pro/"]) assert.ok(!out.includes(bad), bad);
  assert.match(out, /#1 mainnet\.helius-rpc\.com/); assert.match(out, /#3 my-name\.solana-mainnet\.quiknode\.pro/);
  assert.deepEqual(Object.keys(m.status()[0]).sort(), ["calls", "cooldownSec", "errors", "gpa", "healthy", "provider"]);
  const line = m.reportLine(); assert.match(line, /0 calls/); // counters are per report interval
});

test("log redaction masks every entry of a PAPER_RPC_URLS list", () => {
  const secrets = secretValues({ PAPER_RPC_URLS: `${U1},${U2},${U3}` });
  const s = redact(`error at ${U2} and ${U3} and ${U1}`, secrets);
  for (const k of [KEY1, KEY2, KEY3]) assert.ok(!s.includes(k));
});

test("URL list parsing: merge with PAPER_RPC_URL, dedup, https only, no URL in errors", () => {
  assert.deepEqual(parseRpcUrls({ PAPER_RPC_URLS: `${U1}, ${U2}`, PAPER_RPC_URL: U3 }), [U1, U2, U3]);
  assert.deepEqual(parseRpcUrls({ PAPER_RPC_URLS: `${U1},${U2}`, PAPER_RPC_URL: U1 }), [U1, U2]);
  assert.deepEqual(parseRpcUrls({ PAPER_RPC_URL: U1 }), [U1]);
  assert.deepEqual(parseRpcUrls({}), []);
  assert.deepEqual(parseRpcUrls({ PAPER_RPC_URLS: "https://A.example/x,https://a.example/x" }), ["https://A.example/x"]);
  assert.deepEqual(parseRpcUrls({ PAPER_RPC_URLS: "http://localhost:8899,http://127.0.0.1:8899" }).length, 2);
  assert.throws(() => parseRpcUrls({ PAPER_RPC_URLS: `${U1},http://rpc.example.com/?api-key=${KEY2}` }), (e) => /#2 must be an https/.test(e.message) && !e.message.includes(KEY2));
  assert.throws(() => parseRpcUrls({ PAPER_RPC_URLS: `not a url key=${KEY1}` }));
  assert.throws(() => parseRpcUrls({ PAPER_RPC_URL: "ws://x.example" }), /https/);
  assert.throws(() => parseRpcUrls({ PAPER_RPC_URLS: Array.from({ length: 11 }, (_, i) => `https://h${i}.example`).join(",") }), /at most/);
});

test("PAPER_RPC_MAX_RPS: default, one number for all, or one per URL", () => {
  assert.deepEqual(parseRpcMaxRps({}, 3), [8, 8, 8]);
  assert.deepEqual(parseRpcMaxRps({ PAPER_RPC_MAX_RPS: "4" }, 2), [4, 4]);
  assert.deepEqual(parseRpcMaxRps({ PAPER_RPC_MAX_RPS: "10, 25,2.5" }, 3), [10, 25, 2.5]);
  assert.throws(() => parseRpcMaxRps({ PAPER_RPC_MAX_RPS: "10,25" }, 3), /2 values but there are 3/);
  assert.throws(() => parseRpcMaxRps({ PAPER_RPC_MAX_RPS: "0" }, 1), /positive/);
  assert.throws(() => parseRpcMaxRps({ PAPER_RPC_MAX_RPS: "fast" }, 1), /positive/);
  assert.deepEqual(rpcEntriesFromEnv({ PAPER_RPC_URLS: `${U1},${U2}`, PAPER_RPC_MAX_RPS: "5,50" }, "https://d.example"), [{ url: U1, maxRps: 5 }, { url: U2, maxRps: 50 }]);
  assert.deepEqual(rpcEntriesFromEnv({}, "https://d.example"), [{ url: "https://d.example", maxRps: 8 }]);
});

test("each provider has its own rate limiter", async () => {
  const clock = { t: 0 };
  const fs = [fake("a"), fake("b")];
  const m = new MultiRpc([{ url: U1, rpc: fs[0].rpc, maxRps: 1000 }, { url: U2, rpc: fs[1].rpc, maxRps: 1000 }], { nowMs: () => clock.t });
  const t0 = Date.now();
  await Promise.all(Array.from({ length: 20 }, () => m.getSlot()));
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(fs[0].calls.slot + fs[1].calls.slot, 20);
  assert.equal(await new PassThroughLimiter().run(async () => 7), 7);
});

// ---- startup cluster check ----
const genesis = (map) => async (_e, i) => { const v = map[i]; if (v instanceof Error) throw v; return v; };
const entries = (n) => urls.slice(0, n).map((url) => ({ url, maxRps: 8 }));

test("startup: a devnet provider is dropped on NETWORK=mainnet, with a log line", async () => {
  const logs = [];
  const r = await vetProviders(entries(3), "mainnet", genesis([MAINNET_GENESIS_HASH, DEVNET_GENESIS_HASH, MAINNET_GENESIS_HASH]), (l) => logs.push(l));
  assert.deepEqual(r.kept.map((e) => e.url), [U1, U3]);
  assert.equal(r.detected, "mainnet");
  assert.ok(logs.some((l) => l.includes("provider #2 (solana-mainnet.g.alchemy.com) dropped: serves devnet")));
  assert.ok(!logs.join("\n").includes(KEY2));
});

test("startup: an unproven provider is dropped on mainnet; nothing left refuses to start", async () => {
  const logs = [];
  const r = await vetProviders(entries(2), "mainnet", genesis([MAINNET_GENESIS_HASH, new Error("timeout")]), (l) => logs.push(l));
  assert.equal(r.kept.length, 1); assert.ok(logs.some((l) => /#2 .*dropped: cluster not proven/.test(l)));
  await assert.rejects(() => vetProviders(entries(2), "mainnet", genesis([DEVNET_GENESIS_HASH, "unrecognised"]), () => {}), (e) => /no RPC provider passed the cluster check for NETWORK=mainnet/.test(e.message) && !e.message.includes(KEY1) && !e.message.includes(KEY2));
  await assert.rejects(() => vetProviders(entries(1), "mainnet", genesis([DEVNET_GENESIS_HASH]), () => {}), /serves devnet/);
});

test("startup: a transient genesis failure is retried once; providers that disagree are dropped when NETWORK is unset", async () => {
  let n = 0;
  const flaky = async (_e, i) => { if (i === 0 && n++ === 0) throw new Error("blip"); return MAINNET_GENESIS_HASH; };
  assert.equal((await vetProviders(entries(1), "mainnet", flaky, () => {})).kept.length, 1);
  const r = await vetProviders(entries(3), undefined, genesis([MAINNET_GENESIS_HASH, MAINNET_GENESIS_HASH, DEVNET_GENESIS_HASH]), () => {});
  assert.deepEqual(r.kept.map((e) => e.url), [U1, U2]);
  const legacy = await vetProviders(entries(1), undefined, genesis(["local-validator-hash"]), () => {}); // as before: unknown + unset is allowed
  assert.equal(legacy.detected, "unknown");
  await assert.rejects(() => vetProviders(entries(1), "main", genesis([MAINNET_GENESIS_HASH]), () => {}), /NETWORK must be/);
});

test("startup: the PAPER_CAP_MULT devnet rule applies to the surviving set", async () => {
  const mixed = await vetProviders(entries(2), "devnet", genesis([DEVNET_GENESIS_HASH, new Error("x")]), () => {});
  assert.deepEqual(mixed.kept.length, 1); // the unprovable one is dropped next to a proven devnet one
  assert.equal(paperClusterError("devnet", mixed.detected, 100), null);
  const unproven = await vetProviders(entries(1), "devnet", genesis([new Error("x")]), () => {});
  assert.match(paperClusterError("devnet", unproven.detected, 100), /provably devnet/);
  const main = await vetProviders(entries(2), undefined, genesis([MAINNET_GENESIS_HASH, MAINNET_GENESIS_HASH]), () => {});
  assert.match(paperClusterError(undefined, main.detected, 100), /provably devnet/);
});

// ---- launch program missing ----
function curveSource(exists, extra = {}) {
  const w = { now: 1_000_000, gpa: 0, checks: 0, present: exists };
  const rpc = { async getSlot() { return 5n; }, async getCurves() { w.gpa++; return []; }, async getMultiple(k) { return k.map(() => null); } };
  const logs = [];
  const src = new RpcPriceSource({ rpc, nowMs: () => w.now, limiter: new PassThroughLimiter(), discoveryMs: 1000, log: (l) => logs.push(l), launchProgramExists: async () => { w.checks++; return w.present; }, ...extra });
  return { w, src, logs };
}
test("launch program missing on chain: discovery skips getProgramAccounts, logs once, re-checks hourly", async () => {
  const { w, src, logs } = curveSource(false);
  for (let i = 0; i < 5; i++) { assert.deepEqual(await src.discover(), []); w.now += 5_000; }
  assert.equal(w.gpa, 0); assert.equal(w.checks, 1);
  assert.deepEqual((await src.read(["m"])).quotes, []);
  assert.equal(logs.filter((l) => /launch program does not exist/.test(l)).length, 1);
  w.now += 3_600_000; await src.discover();
  assert.equal(w.checks, 2); assert.equal(w.gpa, 0);
  assert.equal(logs.length, 1); // still logged once
  w.present = true; w.now += 3_600_000; await src.discover();
  assert.equal(w.checks, 3); assert.equal(w.gpa, 1); // deployed now: discovery runs
  w.now += 5_000; await src.discover(); await src.discover();
  assert.equal(w.checks, 3); // no further checks once it exists
});
test("launch program present, or no check configured, or a failed check: discovery runs as before", async () => {
  const a = curveSource(true); await a.src.discover(); assert.equal(a.w.gpa, 1);
  const b = curveSource(true, { launchProgramExists: undefined }); await b.src.discover(); assert.equal(b.w.gpa, 1); assert.equal(b.w.checks, 0);
  const c = curveSource(true, { launchProgramExists: async () => { throw new Error("rpc down"); } }); await c.src.discover(); assert.equal(c.w.gpa, 1);
});
test("MultiRpc.accountExists fails over like any other call", async () => {
  const { m, fs } = make(2);
  fs[0].fail = new Error("x");
  assert.equal(await m.accountExists("prog"), true);
});
