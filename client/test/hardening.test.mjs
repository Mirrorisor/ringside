// Relayer hardening: shared Redis budgets, fee recovery, screening.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { createHash } from "node:crypto";
import {
  AccountRole, appendTransactionMessageInstructions, compileTransaction, createTransactionMessage, generateKeyPairSigner,
  getBase64EncodedWireTransaction, partiallySignTransaction, pipe, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import { Relayer, PROGRAMS, amountTo, httpScreen } from "../dist/relayer.js";
import { RespClient, RedisBudget, recordWithRetry } from "../dist/budget.js";

// --- a tiny in-process Redis stand-in for the commands RedisBudget uses -------
function fakeRedis({ password, port = 0 } = {}) {
  const z = new Map(), kv = new Map(), log = { zadds: [], sets: [], hang: false, conns: 0 };
  const enc = (v) => v === null ? "$-1\r\n" : typeof v === "number" ? `:${v}\r\n` : `$${Buffer.byteLength(v)}\r\n${v}\r\n`;
  const server = createServer((sock) => {
    log.conns++;
    let authed = !password, buf = Buffer.alloc(0);
    sock.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        const p = RespClient.parse(buf, 0);
        if (!p) return;
        buf = buf.subarray(p[1]);
        const [cmd, ...a] = p[0];
        if (log.hang && cmd.toUpperCase() !== "AUTH") continue; // swallow the command: a hung Redis
        const C = cmd.toUpperCase();
        if (C === "AUTH") { authed = a.at(-1) === password; sock.write(authed ? "+OK\r\n" : "-WRONGPASS\r\n"); continue; }
        if (!authed) { sock.write("-NOAUTH\r\n"); continue; }
        if (C === "ZADD") { log.zadds.push({ key: a[0], score: Number(a[1]), member: a[2] }); (z.get(a[0]) ?? z.set(a[0], new Map()).get(a[0])).set(a[2], Number(a[1])); sock.write(enc(1)); }
        else if (C === "ZREMRANGEBYSCORE") { const m = z.get(a[0]) ?? new Map(); let n = 0; for (const [k, s] of m) if (s <= Number(a[2])) { m.delete(k); n++; } sock.write(enc(n)); }
        else if (C === "ZCARD") sock.write(enc((z.get(a[0]) ?? new Map()).size));
        else if (C === "INCRBY") { const v = BigInt(kv.get(a[0]) ?? "0") + BigInt(a[1]); kv.set(a[0], String(v)); sock.write(enc(Number(v))); }
        else if (C === "GET") sock.write(enc(kv.get(a[0]) ?? null));
        else if (C === "PEXPIRE" || C === "PEXPIREAT") sock.write(enc(1));
        else if (C === "SET") {
          const nx = a.includes("NX"), px = a[a.indexOf("PX") + 1];
          log.sets.push({ key: a[0], px: px === undefined ? undefined : Number(px) });
          if (nx && kv.has(a[0])) sock.write(enc(null)); else { kv.set(a[0], a[1]); sock.write("+OK\r\n"); }
        }
        else sock.write(`-ERR unknown ${C}\r\n`);
      }
    });
  });
  return new Promise((ok) => server.listen(port, "127.0.0.1", () => ok({ server, kv, log, z, url: `redis://:${password ?? ""}@127.0.0.1:${server.address().port}` })));
}

test("RESP parser handles split and nested replies", () => {
  assert.equal(RespClient.parse(Buffer.from("$5\r\nhel"), 0), null, "incomplete bulk waits");
  assert.deepEqual(RespClient.parse(Buffer.from("$5\r\nhello\r\n"), 0), ["hello", 11]);
  assert.deepEqual(RespClient.parse(Buffer.from("*2\r\n:1\r\n$-1\r\n"), 0)[0], [1, null]);
  assert.ok(RespClient.parse(Buffer.from("-ERR x\r\n"), 0)[0] instanceof Error);
});

test("two relayer instances share one Redis budget", async () => {
  const { server, url } = await fakeRedis({ password: "s3cret" });
  const ca = new RespClient(url), cb = new RespClient(url);
  const a = new RedisBudget(ca), b = new RedisBudget(cb);
  await a.record(["a:X", "global"], 1500n);
  await b.record(["a:X", "global"], 2500n);
  assert.equal(await a.countLastHour("a:X"), 2, "instance A sees B's request");
  assert.equal(await b.spentToday("global"), 4000n);
  assert.equal(await a.spentToday("a:unknown"), 0n);
  ca.close(); cb.close();
  server.close();
});

test("a dropped Redis connection reconnects on the next command", async () => {
  const { server, url } = await fakeRedis();
  const c = new RespClient(url);
  const b = new RedisBudget(c);
  await b.record(["k"], 1n);
  for (const s of [...(server._conns ?? [])]) s.destroy();
  await new Promise((r) => server.getConnections(() => r()));
  // kill the client's socket from the server side
  await new Promise((r) => { server.once("connection", () => {}); r(); });
  c["sock"].destroy();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(await b.spentToday("k"), 1n, "reconnected and read the same store");
  c.close();
  server.close();
});

test("a wrong Redis password fails loudly", async () => {
  const { server, url } = await fakeRedis({ password: "right" });
  const client = new RespClient(url.replace(":right@", ":wrong@"));
  const bad = new RedisBudget(client);
  await assert.rejects(() => bad.countLastHour("k"));
  client.close();
  server.close();
});

// --- fee recovery -------------------------------------------------------------
const W = AccountRole.WRITABLE, WS = AccountRole.WRITABLE_SIGNER, RS = AccountRole.READONLY_SIGNER, R = AccountRole.READONLY;
const disc = (n) => new Uint8Array(createHash("sha256").update(`global:${n}`).digest().subarray(0, 8));
const addrs = async (n) => Promise.all(Array.from({ length: n }, async () => (await generateKeyPairSigner()).address));
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(v); return [...b]; };
const transfer = (src, dst, auth, amount) => ({ programAddress: PROGRAMS.token, accounts: [{ address: src, role: W }, { address: dst, role: W }, { address: auth, role: RS }], data: new Uint8Array([3, ...u64(amount)]) });
const transferChecked = (src, mint, dst, auth, amount) => ({ programAddress: PROGRAMS.token, accounts: [{ address: src, role: W }, { address: mint, role: R }, { address: dst, role: W }, { address: auth, role: RS }], data: new Uint8Array([12, ...u64(amount), 6]) });

async function wire(feePayer, instructions, signers) {
  const msg = pipe(createTransactionMessage({ version: 0 }), (m) => setTransactionMessageFeePayer(feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k", lastValidBlockHeight: 100n }, m),
    (m) => appendTransactionMessageInstructions(instructions, m));
  return getBase64EncodedWireTransaction(await partiallySignTransaction(signers.map((s) => s.keyPair), compileTransaction(msg)));
}
const rpc = () => ({
  getBalance: () => ({ send: async () => ({ value: 1_000_000_000n }) }),
  getFeeForMessage: () => ({ send: async () => ({ value: 5_000n }) }),
  simulateTransaction: () => ({ send: async () => ({ value: { err: null, accounts: [{ lamports: 1_000_000_000n - 2_000_000n }], logs: [] } }) }),
  sendTransaction: () => ({ send: async () => "Sig" }),
});

test("amountTo reads Transfer and TransferChecked to the treasury only", async () => {
  const [src, dst, other, auth, mint] = await addrs(5);
  assert.equal(amountTo(transfer(src, dst, auth, 777n), dst), 777n);
  assert.equal(amountTo(transferChecked(src, mint, dst, auth, 555n), dst), 555n);
  assert.equal(amountTo(transfer(src, other, auth, 777n), dst), 0n);
});

test("fee recovery: refuses without the treasury transfer, sponsors with it", async () => {
  const relayerSigner = await generateKeyPairSigner(), trader = await generateKeyPairSigner();
  const [treasury, traderUsdc, rest1] = await addrs(3);
  const relayer = new Relayer(rpc(), relayerSigner, { feeRecovery: { treasury, minAmount: 10_000n } });
  const order = { programAddress: PROGRAMS.perps, accounts: [{ address: trader.address, role: WS }, { address: relayerSigner.address, role: WS }, ...(await addrs(8)).map((a) => ({ address: a, role: W }))], data: new Uint8Array([...disc("request_order"), ...new Uint8Array(41)]) };
  const noFee = await relayer.sponsor(await wire(relayerSigner.address, [order], [trader]), "c1");
  assert.equal(noFee.code, "fee_recovery");
  const short = await relayer.sponsor(await wire(relayerSigner.address, [order, transfer(traderUsdc, treasury, trader.address, 9_999n)], [trader]), "c2");
  assert.equal(short.code, "fee_recovery", "underpaying is refused");
  const paid = await relayer.sponsor(await wire(relayerSigner.address, [order, transfer(traderUsdc, treasury, trader.address, 10_000n)], [trader]), "c3");
  assert.equal(paid.ok, true, paid.code);
  void rest1;
});

// --- screening ----------------------------------------------------------------
test("screening fails closed and caches answers", async () => {
  let calls = 0;
  const ok = httpScreen("https://screen.test", "k", async (_u, init) => { calls++; assert.equal(init.headers.authorization, "Bearer k"); return { ok: true, json: async () => ({ allowed: true }) }; });
  assert.equal(await ok(["A"]), true);
  assert.equal(await ok(["A"]), true);
  assert.equal(calls, 1, "second answer from cache");
  const down = httpScreen("https://screen.test", undefined, async () => { throw new Error("timeout"); });
  assert.equal(await down(["A"]), false, "service down → refuse");
  const weird = httpScreen("https://screen.test", undefined, async () => ({ ok: true, json: async () => ({ allowed: "yes" }) }));
  assert.equal(await weird(["A"]), false, "anything but allowed:true → refuse");
});

test("OC-05: the day's client-key salt is random, shared by instances, reused after a restart, new each day, and expires", async () => {
  const { server, url, kv, log } = await fakeRedis();
  const c1 = new RespClient(url), c2 = new RespClient(url);
  const a = new RedisBudget(c1), b = new RedisBudget(c2);
  const day = 20_800;
  const s1 = await a.daySalt(day);
  assert.equal(s1.length, 32);
  assert.deepEqual(await b.daySalt(day), s1, "two instances share the day's salt");
  const c3 = new RespClient(url);
  assert.deepEqual(await new RedisBudget(c3).daySalt(day), s1, "a restart the same day reuses it");
  assert.notDeepEqual(await a.daySalt(day + 1), s1, "a new day gets a new salt");
  assert.ok(log.sets.every((x) => x.px === 26 * 3_600_000), "every salt is written with a 26 hour expiry");
  // The salt depends on nothing but the store: with the key gone (expired), a fresh store state yields a different one, and no secret alone recreates it.
  kv.delete(`ringside:relayer:salt:${day}`);
  assert.notDeepEqual(await a.daySalt(day), s1, "after expiry nothing recreates the old salt");
  c1.close(); c2.close(); c3.close();
  server.close();
});

test("OC-05: one request's client entry cannot be joined to its account entry by score or member", async () => {
  const { server, url, log } = await fakeRedis();
  const c = new RespClient(url);
  const b = new RedisBudget(c);
  await b.record(["a:ACCT", "c:0123456789abcdef0123456789abcdef", "global"], 1000n);
  const acct = log.zadds.find((z) => z.key.endsWith("h:a:ACCT"));
  const client = log.zadds.find((z) => z.key.includes("h:c:"));
  assert.notEqual(client.score, acct.score, "scores differ");
  assert.ok(client.score - acct.score >= 1000 - 100 && client.score - acct.score < 300_000 + 100, "client score is set forward by a bounded random amount");
  assert.notEqual(client.member, acct.member, "members differ");
  for (const z of [acct, client]) assert.ok(!z.member.includes(String(z.score)) && !z.member.includes(String(acct.score)), "no timestamp in the member");
  // Limits stay correct: both entries count at once.
  assert.equal(await b.countLastHour("a:ACCT"), 1);
  assert.equal(await b.countLastHour("c:0123456789abcdef0123456789abcdef"), 1);
  assert.equal(await b.spentToday("c:0123456789abcdef0123456789abcdef"), 1000n);
  c.close();
  server.close();
});

async function atTime(t, fn) {
  const real = Date.now;
  Date.now = () => t;
  try { return await fn(); } finally { Date.now = real; }
}

test("OC-05: the hourly client cap holds: 60 requests at T, a request at T+55 min is refused", async () => {
  const { server, url } = await fakeRedis();
  const c = new RespClient(url);
  const budget = new RedisBudget(c);
  const relayerSigner = await generateKeyPairSigner(), trader = await generateKeyPairSigner();
  const relayer = new Relayer(rpc(), relayerSigner, { budget });
  const T = Date.UTC(2026, 11, 15, 10, 0, 0);
  await atTime(T, async () => { for (let i = 0; i < 60; i++) await budget.record(["c:burst"], 1n); });
  const order = { programAddress: PROGRAMS.perps, accounts: [{ address: trader.address, role: WS }, { address: relayerSigner.address, role: WS }, ...(await addrs(8)).map((a) => ({ address: a, role: W }))], data: new Uint8Array([...disc("request_order"), ...new Uint8Array(41)]) };
  const w = await wire(relayerSigner.address, [order], [trader]);
  for (const min of [1, 55, 60]) {
    const out = await atTime(T + min * 60_000, () => relayer.sponsor(w, "c:burst"));
    assert.equal(out.code, "client_rate", `still refused ${min} min later`);
  }
  // Entries are dated forward, so they never stop counting before an hour has passed.
  assert.equal(await atTime(T + 60 * 60_000, () => budget.countLastHour("c:burst")), 60);
  c.close();
  server.close();
});

test("OC-05: the global hourly set is trimmed on write", async () => {
  const { server, url, z } = await fakeRedis();
  const c = new RespClient(url);
  const budget = new RedisBudget(c);
  const T = Date.UTC(2026, 11, 15, 10, 0, 0);
  await atTime(T, () => budget.record(["global"], 1n));
  await atTime(T + 30 * 60_000, () => budget.record(["global"], 1n));
  await atTime(T + 80 * 60_000, () => budget.record(["global"], 1n));
  assert.equal(z.get("ringside:relayer:h:global").size, 2, "the entry from 80 minutes earlier is gone");
  c.close();
  server.close();
});

test("OC-05: the relayer re-reads the day's salt every minute, so instances converge if Redis lost it", async () => {
  const { server, url, kv } = await fakeRedis();
  const c1 = new RespClient(url), c2 = new RespClient(url);
  const signer = await generateKeyPairSigner();
  const a = new Relayer(rpc(), signer, { budget: new RedisBudget(c1) });
  const b = new Relayer(rpc(), signer, { budget: new RedisBudget(c2) });
  const T = Date.UTC(2026, 11, 15, 10, 0, 0);
  const ka = await atTime(T, () => a.clientKey("203.0.113.9"));
  assert.equal(await atTime(T, () => b.clientKey("203.0.113.9")), ka);
  for (const k of [...kv.keys()]) if (k.includes(":salt:")) kv.delete(k); // Redis loses the key mid-day
  assert.equal(await atTime(T + 30_000, () => a.clientKey("203.0.113.9")), ka, "within the minute the cached salt is used");
  const ka2 = await atTime(T + 61_000, () => a.clientKey("203.0.113.9"));
  const kb2 = await atTime(T + 62_000, () => b.clientKey("203.0.113.9"));
  assert.equal(ka2, kb2, "after the refresh both read the same new salt");
  assert.notEqual(ka2, ka);
  c1.close(); c2.close();
  server.close();
});

test("OC-05: a hung Redis rejects commands after the timeout instead of hanging", async () => {
  const { server, url, log } = await fakeRedis();
  const c = new RespClient(url, 150);
  const budget = new RedisBudget(c);
  await budget.record(["k"], 1n);
  log.hang = true;
  const t0 = Date.now();
  await assert.rejects(() => budget.spentToday("k"), /timed out/);
  assert.ok(Date.now() - t0 < 1500);
  log.hang = false;
  assert.equal(await budget.spentToday("k"), 1n, "reconnects on the next command");
  // A server that never answers the connection at all.
  const dead = createServer(() => {}).listen(0, "127.0.0.1");
  await new Promise((r) => dead.once("listening", r));
  const c2 = new RespClient(`redis://127.0.0.1:${dead.address().port}`, 150);
  await assert.rejects(() => new RedisBudget(c2).spentToday("k"), /timed out/);
  c.close(); c2.close();
  dead.close();
  server.close();
});

test("OC-05: a Redis outage under load does not leave stale timers destroying healthy sockets", async () => {
  const first = await fakeRedis();
  const port = first.server.address().port;
  const c = new RespClient(`redis://127.0.0.1:${port}`, 200);
  const budget = new RedisBudget(c);
  await budget.record(["k"], 1n);
  // Outage: the server goes away, and ~300 requests pile up on the dead connection and then on refused reconnects.
  first.server.close();
  c["sock"].destroy();
  await new Promise((r) => setTimeout(r, 20));
  let up = null;
  let upAt = 0;
  const t0 = Date.now();
  const storm = (async () => {
    const results = [];
    // Keeps going for 1.3 s after the recovery, however long the fake server took to start (and stops after 10 s regardless).
    while ((up === null || Date.now() - upAt < 1300) && Date.now() - t0 < 10_000) {
      for (let i = 0; i < 20; i++) results.push(budget.spentToday("k").then((v) => ({ ok: true, at: Date.now(), v }), () => ({ ok: false, at: Date.now() })));
      await new Promise((r) => setTimeout(r, 40));
    }
    return Promise.all(results);
  })();
  await new Promise((r) => setTimeout(r, 500));
  try {
    up = await fakeRedis({ port }); // recovery after ~0.5 s
    upAt = Date.now();
    const results = await storm;
    const firstOk = results.filter((r) => r.ok).sort((a, b) => a.at - b.at)[0];
    assert.ok(firstOk, "some request succeeded after recovery");
    assert.ok(firstOk.at - upAt < 1000, `recovered within 1 s (took ${firstOk.at - upAt} ms)`);
    assert.ok(up.log.conns <= 10, `a bounded number of sockets reached the recovered server (${up.log.conns})`);
    assert.ok(results.filter((r) => r.ok && r.at > upAt + 1000).length > 0, "and it keeps working");
  } finally {
    // Closed even when an assertion fails, so a failure cannot keep the event loop (and the whole test run) alive.
    c.close();
    up?.server.close();
  }
});

test("OC-05: a RespClient built while Redis refuses connections does not crash; the first command reports it", async () => {
  const tmp = await fakeRedis();
  const port = tmp.server.address().port;
  tmp.server.close();
  await new Promise((r) => setTimeout(r, 20));
  const c = new RespClient(`redis://127.0.0.1:${port}`, 300);
  await new Promise((r) => setTimeout(r, 150)); // the refused connect would be an unhandled rejection here
  await assert.rejects(() => new RedisBudget(c).spentToday("k"));
  c.close();
});

test("recordWithRetry: retries once, then logs one line without client identifiers and carries on", async () => {
  let calls = 0;
  const flaky = { record: async () => { if (++calls < 2) throw new Error("redis command timed out"); } };
  await recordWithRetry(flaky, ["c:secret", "a:X"], 5n, 5);
  assert.equal(calls, 2);
  const lines = [];
  const real = console.error;
  console.error = (m) => lines.push(String(m));
  try {
    calls = -10;
    await recordWithRetry(flaky, ["c:secret", "a:X"], 5n, 5);
  } finally { console.error = real; }
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes("c:secret") && !lines[0].includes("a:X"));
  // A relayer whose store fails on record still returns the sent transaction.
  const relayerSigner = await generateKeyPairSigner(), trader = await generateKeyPairSigner();
  const store = { countLastHour: async () => 0, spentToday: async () => 0n, daySalt: async () => new Uint8Array(32), record: async () => { throw new Error("redis down"); } };
  const relayer = new Relayer(rpc(), relayerSigner, { budget: store });
  const order = { programAddress: PROGRAMS.perps, accounts: [{ address: trader.address, role: WS }, { address: relayerSigner.address, role: WS }, ...(await addrs(8)).map((a) => ({ address: a, role: W }))], data: new Uint8Array([...disc("request_order"), ...new Uint8Array(41)]) };
  console.error = () => {};
  try {
    const out = await relayer.sponsor(await wire(relayerSigner.address, [order], [trader]), "c:x");
    assert.equal(out.ok, true);
  } finally { console.error = real; }
});

test("OC-05: a stale connect timer never destroys a newer healthy socket", async () => {
  const { server, url, log } = await fakeRedis();
  const c = new RespClient(url, 200);
  const budget = new RedisBudget(c);
  await budget.record(["k"], 1n);
  // A waiter that was queued on a connection that never connected (its ready never settled): its timer is bound to the old socket.
  const stale = c["withTimeout"](new Promise(() => {}), "connect");
  const old = c["sock"];
  old.destroy(); // destroying a connecting socket emits no "error"
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(await budget.spentToday("k"), 1n, "a new connection serves the next command");
  const fresh = c["sock"];
  assert.notEqual(fresh, old);
  const conns = log.conns;
  await assert.rejects(stale, /timed out/);
  assert.equal(fresh.destroyed, false, "the stale timer left the new socket alone");
  assert.equal(c["sock"], fresh);
  assert.equal(await budget.spentToday("k"), 1n);
  assert.equal(log.conns, conns, "no reconnect happened");
  c.close();
  server.close();
});
