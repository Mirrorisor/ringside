import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { allowedFeeds, createHermesProxy, hermesUpstream } from "../dist/zk/hermes-proxy.js";

const KEY = "test-key-7f3a9c-not-real";
const SOL = "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
const BTC = "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43";
const NOW = 1_800_000_000_000;
const past = NOW / 1000 - 100;

const upstreamOk = () => new Response(JSON.stringify({ binary: { encoding: "base64", data: ["AAAA"] }, parsed: [] }), {
  status: 200, headers: { "content-type": "application/json", "set-cookie": "a=b", "x-upstream-secret": "1", server: "up" },
});

async function start(o = {}) {
  const calls = [], logs = [];
  const state = { now: NOW };
  const server = createHermesProxy({
    apiKey: KEY, feeds: new Set([SOL]), now: () => state.now, log: (m) => logs.push(m),
    fetch: async (url, init) => { calls.push({ url: String(url), init }); return (o.upstream ?? upstreamOk)(url, init); },
    ...o.opts,
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const get = (path, headers = {}, method = "GET") => new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      let body = ""; res.on("data", (c) => (body += c)); res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on("error", reject); req.end();
  });
  return { get, calls, logs, state, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}
const at = (ts, feed = SOL, extra = "&encoding=base64&parsed=true") => `/hermes/v2/updates/price/${ts}?ids[]=${feed}${extra}`;
const latest = (feed = SOL) => `/hermes/v2/updates/price/latest?ids[]=${feed}&encoding=base64&parsed=true`;

test("only the two price endpoints are forwarded, with the key in a header and never in the URL", async () => {
  const p = await start();
  assert.equal((await p.get(at(past))).status, 200);
  assert.equal((await p.get(latest("0x" + SOL.toUpperCase()))).status, 200);
  assert.equal(p.calls[0].url, `https://hermes.pyth.network/v2/updates/price/${past}?ids%5B%5D=${SOL}&encoding=base64&parsed=true`);
  assert.equal(p.calls[1].url, `https://hermes.pyth.network/v2/updates/price/latest?ids%5B%5D=${SOL}&encoding=base64&parsed=true`);
  for (const c of p.calls) {
    assert.ok(!c.url.includes(KEY));
    assert.equal(c.init.headers.authorization, `Bearer ${KEY}`);
    assert.equal(c.init.redirect, "error");
  }
  await p.close();
});

test("everything outside the allowlist is refused without asking Hermes", async () => {
  const p = await start();
  const refused = [
    "/hermes/v2/price_feeds", `/hermes/v2/updates/price/stream?ids[]=${SOL}`, "/hermes/", "/hermes/v2/updates/price/latest/../../price_feeds",
    `/hermes/v2/updates/price/abc?ids[]=${SOL}`, `/hermes/v2/updates/price/-1?ids[]=${SOL}`, `/v2/updates/price/latest?ids[]=${SOL}`,
    "/hermes/v2/updates/price/latest", `${latest()}&extra=1`, `${latest()}&ids=${SOL}`, `/hermes/v2/updates/price/latest?ids[]=${SOL}&encoding=hex`,
    at(NOW / 1000 + 3600),
  ];
  for (const path of refused) {
    const r = await p.get(path);
    assert.ok(r.status >= 400 && r.status < 500, `${path} -> ${r.status}`);
  }
  assert.equal((await p.get(latest(), {}, "POST")).status, 405);
  assert.equal(p.calls.length, 0);
  await p.close();
});

test("only configured feed ids are served", async () => {
  const p = await start();
  assert.equal((await p.get(latest(BTC))).status, 403);
  assert.equal((await p.get(`${latest()}&ids[]=${BTC}`)).status, 403, "one unlisted id refuses the whole request");
  assert.equal((await p.get(at(past, "zz"))).status, 403);
  assert.equal(p.calls.length, 0);
  await p.close();
});

test("the allowed feeds come from the keeper's market sources, or ZK_HERMES_FEEDS", () => {
  const sources = `1:hl:SOL|pyth:0x${SOL},2:pyth:0x${BTC},3:paper:So11111111111111111111111111111111111111112`;
  assert.deepEqual([...allowedFeeds({ ZK_MARKET_SOURCES: sources })].sort(), [BTC, SOL].sort());
  assert.deepEqual([...allowedFeeds({ ZK_MARKET_SOURCES: sources, ZK_HERMES_FEEDS: ` 0x${BTC} ` })], [BTC]);
  assert.equal(allowedFeeds({}).size, 0);
  assert.throws(() => allowedFeeds({ ZK_HERMES_FEEDS: "0x12" }), /ZK_HERMES_FEEDS/);
});

test("the upstream must be https", () => {
  assert.equal(hermesUpstream(undefined), "https://hermes.pyth.network");
  assert.equal(hermesUpstream("https://example.org/base/"), "https://example.org/base");
  for (const bad of ["http://hermes.pyth.network", "https://u:p@example.org", "https://example.org/?a=1", "nonsense"]) assert.throws(() => hermesUpstream(bad), /HERMES_URL/);
});

test("the key never appears in a response or a log, whatever the upstream does", async () => {
  const bad = [
    () => new Response(`bad token ${KEY}`, { status: 401 }),
    () => new Response(JSON.stringify({ echo: KEY }), { status: 200, headers: { "content-type": "application/json", "x-echo": KEY } }),
    () => { throw new Error(`fetch failed for Bearer ${KEY}`); },
  ];
  for (const upstream of bad) {
    const p = await start({ upstream });
    const r = await p.get(latest());
    assert.equal(r.status, 502);
    assert.ok(!JSON.stringify(r).includes(KEY));
    assert.ok(p.logs.length > 0);
    assert.ok(!p.logs.join("\n").includes(KEY));
    await p.close();
  }
});

test("only safe response headers are sent", async () => {
  const p = await start();
  const r = await p.get(at(past));
  assert.equal(r.headers["content-type"], "application/json");
  assert.equal(r.headers["x-content-type-options"], "nosniff");
  for (const h of ["set-cookie", "x-upstream-secret", "server", "access-control-allow-origin"]) assert.equal(r.headers[h], undefined, h);
  await p.close();
});

test("an oversized reply is cut off and refused", async () => {
  const p = await start({ upstream: () => new Response("x".repeat(5000), { status: 200, headers: { "content-type": "application/json" } }), opts: { maxBytes: 1000 } });
  const r = await p.get(latest());
  assert.equal(r.status, 502);
  assert.ok(r.body.length < 200);
  await p.close();
});

test("a slow Hermes is abandoned after the timeout", async () => {
  const p = await start({ upstream: (_u, init) => new Promise((_res, rej) => init.signal.addEventListener("abort", () => rej(init.signal.reason))), opts: { timeoutMs: 50 } });
  const t0 = Date.now();
  assert.equal((await p.get(latest())).status, 504);
  assert.ok(Date.now() - t0 < 2000);
  await p.close();
});

test("rate limit per client: X-Forwarded-For only from the trusted proxy, IPv6 by /64", async () => {
  const limits = { perIp: 2, global: 100, windowMs: 60_000 };
  const p = await start({ opts: { limits, trustProxy: () => true } });
  const from = async (ip) => (await p.get(latest(), { "x-forwarded-for": ip })).status;
  assert.equal(await from("2001:db8:1:2::1"), 200);
  assert.equal(await from("2001:db8:1:2:ffff::9"), 200);
  assert.equal(await from("2001:db8:1:2::3"), 429, "same /64");
  assert.equal(await from("2001:db8:1:3::1"), 200, "another /64");
  p.state.now += 60_000;
  assert.equal(await from("2001:db8:1:2::1"), 200, "a new window");
  await p.close();
  const q = await start({ opts: { limits } });
  const spoof = async (ip) => (await q.get(latest(), { "x-forwarded-for": ip })).status;
  assert.deepEqual([await spoof("1.1.1.1"), await spoof("2.2.2.2"), await spoof("3.3.3.3")], [200, 200, 429], "untrusted peer: the header is ignored");
  await q.close();
});

test("a global cap bounds what all clients together can ask", async () => {
  const p = await start({ opts: { limits: { perIp: 100, global: 3, windowMs: 60_000 }, trustProxy: () => true } });
  const st = [];
  for (let i = 1; i <= 4; i++) st.push((await p.get(latest(), { "x-forwarded-for": `10.0.0.${i}` })).status);
  assert.deepEqual(st, [200, 200, 200, 429]);
  await p.close();
});

test("a past timestamp is cached for a short time; latest and recent seconds are not", async () => {
  const p = await start({ opts: { cacheMs: 30_000 } });
  await p.get(at(past)); await p.get(at(past, "0x" + SOL));
  assert.equal(p.calls.length, 1, "same update, one upstream request");
  p.state.now += 30_001;
  await p.get(at(past));
  assert.equal(p.calls.length, 2, "expired");
  await p.get(latest()); await p.get(latest());
  assert.equal(p.calls.length, 4);
  const recent = Math.floor(p.state.now / 1000) - 1;
  await p.get(at(recent)); await p.get(at(recent));
  assert.equal(p.calls.length, 6);
  await p.close();
});

test("errors are not cached", async () => {
  let n = 0;
  const p = await start({ upstream: () => (++n === 1 ? new Response("", { status: 404 }) : upstreamOk()) });
  assert.equal((await p.get(at(past))).status, 404);
  assert.equal((await p.get(at(past))).status, 200);
  await p.close();
});

test("without a key the service is up and refuses; /health answers", async () => {
  const p = await start({ opts: { apiKey: undefined } });
  assert.equal((await p.get("/health")).status, 200);
  assert.equal((await p.get(latest())).status, 503);
  assert.equal(p.calls.length, 0);
  await p.close();
});
