import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { allowedFeeds, createHermesProxy, hermesUpstream, MAX_AGE_SECS } from "../dist/zk/hermes-proxy.js";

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
let n = 0;
/** A valid request no cache can answer: a new past second each time. */
const fresh = (feed = SOL) => at(past - 1000 - n++, feed);
const fixed = () => at(past);

test("only the price-at-a-time endpoint is forwarded, with the key in a header and never in the URL", async () => {
  const p = await start();
  assert.equal((await p.get(at(past))).status, 200);
  assert.equal((await p.get(at(past - 1, "0x" + SOL.toUpperCase()))).status, 200);
  assert.equal(p.calls[0].url, `https://hermes.pyth.network/v2/updates/price/${past}?ids%5B%5D=${SOL}&encoding=base64&parsed=true`);
  assert.equal(p.calls[1].url, `https://hermes.pyth.network/v2/updates/price/${past - 1}?ids%5B%5D=${SOL}&encoding=base64&parsed=true`);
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
    "/hermes/v2/price_feeds", `/hermes/v2/updates/price/stream?ids[]=${SOL}`, "/hermes/", `/hermes/v2/updates/price/latest?ids[]=${SOL}`, "/hermes/v2/updates/price/latest/../../price_feeds",
    `/hermes/v2/updates/price/abc?ids[]=${SOL}`, `/hermes/v2/updates/price/-1?ids[]=${SOL}`, `/v2/updates/price/latest?ids[]=${SOL}`,
    `/hermes/v2/updates/price/${past}`, `${fixed()}&extra=1`, `${fixed()}&ids=${SOL}`, at(past, SOL, "&encoding=hex"),
    at(NOW / 1000 + 3600), at(NOW / 1000 - MAX_AGE_SECS - 1), at(0),
  ];
  for (const path of refused) {
    const r = await p.get(path);
    assert.ok(r.status >= 400 && r.status < 500, `${path} -> ${r.status}`);
  }
  assert.equal((await p.get(fixed(), {}, "POST")).status, 405);
  assert.equal(p.calls.length, 0);
  await p.close();
});

test("only configured feed ids are served", async () => {
  const p = await start();
  assert.equal((await p.get(fresh(BTC))).status, 403);
  assert.equal((await p.get(`${fixed()}&ids[]=${BTC}`)).status, 403, "one unlisted id refuses the whole request");
  assert.equal((await p.get(at(past, "zz"))).status, 403);
  assert.equal(p.calls.length, 0);
  await p.close();
});

test("the allowed feeds are ZK_HERMES_FEEDS, else the pilot's SOL, BTC and ETH", () => {
  const ETH = "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace";
  assert.deepEqual([...allowedFeeds({})].sort(), [BTC, SOL, ETH].sort());
  assert.deepEqual([...allowedFeeds({ ZK_HERMES_FEEDS: ` 0x${BTC} ` })], [BTC]);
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
    const r = await p.get(fresh());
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
  const r = await p.get(fresh());
  assert.equal(r.status, 502);
  assert.ok(r.body.length < 200);
  await p.close();
});

test("a slow Hermes is abandoned after the timeout", async () => {
  const p = await start({ upstream: (_u, init) => new Promise((_res, rej) => init.signal.addEventListener("abort", () => rej(init.signal.reason))), opts: { timeoutMs: 50 } });
  const t0 = Date.now();
  assert.equal((await p.get(fresh())).status, 504);
  assert.ok(Date.now() - t0 < 2000);
  await p.close();
});

const LIMITS = { perIp: 12, perNet: 60, global: 600, windowMs: 60_000 };
const via = (p) => async (ip, path = fresh()) => (await p.get(path, { "x-forwarded-for": ip })).status;

test("rate limit per client: X-Forwarded-For only from the trusted proxy, IPv6 by /64", async () => {
  const limits = { ...LIMITS, perIp: 2 };
  const p = await start({ opts: { limits, trustProxy: () => true } });
  const from = via(p);
  assert.equal(await from("2001:db8:1:2::1"), 200);
  assert.equal(await from("2001:db8:1:2:ffff::9"), 200);
  assert.equal(await from("2001:db8:1:2::3"), 429, "same /64");
  assert.equal(await from("2001:db8:1:3::1"), 200, "another /64");
  p.state.now += 60_000;
  assert.equal(await from("2001:db8:1:2::1"), 200, "a new window");
  await p.close();
  const q = await start({ opts: { limits } });
  const spoof = via(q);
  assert.deepEqual([await spoof("1.1.1.1"), await spoof("2.2.2.2"), await spoof("3.3.3.3")], [200, 200, 429], "untrusted peer: the header is ignored");
  await q.close();
});

test("the default per-client limit is 12 a minute", async () => {
  const p = await start({ opts: { trustProxy: () => true } });
  const st = [];
  for (let i = 0; i < 13; i++) st.push(await via(p)("10.0.0.1"));
  assert.deepEqual(st, [...Array(12).fill(200), 429]);
  await p.close();
});

test("600 junk or cached requests from 10 addresses do not block a fresh trader", async () => {
  const p = await start({ opts: { trustProxy: () => true } });
  const from = via(p);
  const junk = ["/hermes/nothing", fresh(BTC), `${fixed()}&x=1`, at(0)];
  for (let i = 0; i < 600; i++) await from(`2001:db8:0:${i % 10}::1`, junk[i % junk.length]);
  for (let i = 0; i < 600; i++) await from(`2001:db8:9:${i % 10}::1`, fixed());
  assert.equal(p.calls.length, 1, "only the one real update reached Hermes");
  assert.equal(await from("192.0.2.7"), 200);
  await p.close();
});

test("a flood from one IPv6 /48 or IPv4 /24 is capped and does not block others", async () => {
  for (const [addr, other] of [[(i) => `2001:db8:77:${i.toString(16)}::1`, "2001:db8:78::1"], [(i) => `198.51.100.${i % 250}`, "198.51.101.1"]]) {
    const p = await start({ opts: { trustProxy: () => true } });
    const from = via(p);
    for (let i = 0; i < 700; i++) await from(addr(i));
    assert.equal(p.calls.length, 60, "the prefix's share");
    assert.equal(await from(other), 200);
    await p.close();
  }
});

test("past half the global budget, clients that have had their share are held back so new ones get through", async () => {
  const p = await start({ opts: { trustProxy: () => true, limits: { perIp: 12, perNet: 100, global: 8, windowMs: 60_000 } } });
  const from = via(p);
  assert.deepEqual([await from("10.1.0.1"), await from("10.1.0.1"), await from("10.1.0.1")], [200, 200, 200]);
  assert.equal(await from("10.2.0.1"), 200);
  assert.equal(await from("10.1.0.1"), 429, "half used, and it already had three");
  assert.deepEqual([await from("10.3.0.1"), await from("10.3.0.1"), await from("10.3.0.1"), await from("10.3.0.1")], [200, 200, 200, 429]);
  assert.equal(await from("10.4.0.1"), 200);
  assert.equal(await from("10.5.0.1"), 429, "the global cap still holds");
  assert.equal(p.calls.length, 8);
  await p.close();
});

test("with a proxy required, a peer that is not it is refused instead of sharing a bucket", async () => {
  let resolved = false;
  const p = await start({ opts: { requireProxy: true, trustProxy: () => resolved } });
  const from = via(p);
  assert.equal(await from("192.0.2.1"), 503);
  assert.equal((await p.get("/health")).status, 200);
  resolved = true;
  assert.equal((await p.get(fresh())).status, 503, "the proxy must name the client");
  assert.equal(await from("192.0.2.1"), 200);
  assert.equal(p.calls.length, 1);
  await p.close();
});

test("a past timestamp is cached for a short time; recent seconds are not", async () => {
  const p = await start({ opts: { cacheMs: 30_000 } });
  await p.get(at(past)); await p.get(at(past, "0x" + SOL));
  assert.equal(p.calls.length, 1, "same update, one upstream request");
  p.state.now += 30_001;
  await p.get(at(past));
  assert.equal(p.calls.length, 2, "expired");
  const recent = Math.floor(p.state.now / 1000) - 1;
  await p.get(at(recent)); await p.get(at(recent));
  assert.equal(p.calls.length, 4);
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
  assert.equal((await p.get(fresh())).status, 503);
  assert.equal(p.calls.length, 0);
  await p.close();
});

// ---- HM-L-3: a few networks cannot take the whole budget or every slot -----------------------------------------------------------
test("HM-L-3: ten networks at full rate leave room for the next one", async () => {
  for (const [addr, other] of [[(n, i) => `2001:db8:${n}:${i.toString(16)}::1`, "2001:db9::1"], [(n, i) => `10.${n}.0.${i % 250}`, "192.0.2.1"]]) {
    const p = await start({ opts: { trustProxy: () => true } });
    const from = via(p);
    for (let n = 1; n <= 10; n++) for (let i = 0; i < 100; i++) await from(addr(n, i));
    assert.ok(p.calls.length <= 330, `half the budget and a few each: ${p.calls.length}`);
    assert.equal(await from(other), 200);
    await p.close();
  }
});

/** An upstream that answers only when released. */
function stalled() {
  const waiting = [];
  return { upstream: () => new Promise((res) => waiting.push(() => res(upstreamOk()))), release: () => waiting.splice(0).forEach((f) => f()) };
}
const tick = () => new Promise((r) => setTimeout(r, 60));

test("HM-L-3: in-flight slots are capped per client and per network, and the last ones are kept for others", async () => {
  const h = stalled();
  const p = await start({ upstream: h.upstream, opts: { trustProxy: () => true } });
  const held = [];
  const ask = (ip) => { const r = p.get(fresh(), { "x-forwarded-for": ip }); held.push(r); return r; };
  const served = async (ips) => { const before = p.calls.length; for (const ip of ips) { ask(ip); await tick(); } return p.calls.length - before; };
  assert.equal(await served(Array(5).fill("10.0.1.1")), 2, "one client");
  assert.equal(await served(["10.0.1.2", "10.0.1.2", "10.0.1.3"]), 2, "one /24");
  assert.equal(await served([1, 2, 3, 4, 5].map((i) => `10.0.2.${i}`)), 4);
  assert.equal(await served([1, 2, 3, 4, 5].map((i) => `10.0.3.${i}`)), 4);
  assert.equal(await served(["10.0.1.9", "10.0.2.9"]), 0, "the last four are for networks holding none");
  assert.equal(await served(["10.0.4.1", "10.0.4.2", "10.0.5.1", "10.0.6.1", "10.0.7.1", "10.0.8.1"]), 4);
  h.release();
  await Promise.all(held);
  assert.equal(await served(["10.0.1.1"]), 1, "slots come back");
  h.release();
  await held.at(-1);
  await p.close();
});

test("HM-L-3: many /48s of one IPv6 /32 count together for the kept share", async () => {
  const h = stalled();
  const p = await start({ upstream: h.upstream, opts: { trustProxy: () => true } });
  const held = [];
  for (let net = 1; net <= 10; net++) for (let i = 0; i < 2; i++) { held.push(p.get(fresh(), { "x-forwarded-for": `2001:db8:${net}:${i}::1` })); await tick(); }
  assert.equal(p.calls.length, 12, "the /32 cannot take the kept slots");
  held.push(p.get(fresh(), { "x-forwarded-for": "192.0.2.1" })); await tick();
  assert.equal(p.calls.length, 13);
  h.release();
  await Promise.all(held);
  await p.close();
});

test("HM-L-3: a stalled Hermes holds a slot for a few seconds at most", { timeout: 20_000 }, async () => {
  const p = await start({ upstream: (_u, init) => new Promise((_res, rej) => init.signal.addEventListener("abort", () => rej(init.signal.reason))) });
  const t0 = Date.now();
  assert.equal((await p.get(fresh())).status, 504);
  assert.ok(Date.now() - t0 < 3_800, `${Date.now() - t0} ms`);
  await p.close();
});

test("only the signed update is passed on: nothing else Hermes says reaches the browser", async () => {
  const reply = (body) => () => new Response(body, { status: 200, headers: { "content-type": "application/json" } });
  const escaped = [...KEY].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
  for (const extra of [`"note":"${escaped}"`, `"note":"${Buffer.from(KEY).toString("base64")}"`]) {
    const p = await start({ upstream: reply(`{"binary":{"encoding":"base64","data":["AAAA"]},"parsed":[{}],${extra}}`) });
    const r = await p.get(at(past));
    assert.equal(r.status, 200);
    assert.deepEqual(JSON.parse(r.body), { binary: { encoding: "base64", data: ["AAAA"] } });
    await p.close();
  }
  for (const data of [`["${Buffer.from(KEY).toString("base64")}"]`, `["not base64!"]`, "[]", `"AAAA"`]) {
    const p = await start({ upstream: reply(`{"binary":{"data":${data}}}`) });
    assert.equal((await p.get(at(past))).status, 502, data);
    await p.close();
  }
});
