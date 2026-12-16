// Agent access plan PR 2: the kit's stdio MCP server, with a fake kit.
import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { McpServer, serveStdio, TOOLS } from "../dist/agent/mcp.js";

function fakeKit(log) {
  return {
    quote: async (q) => ({ ok: true, collateral: "99000000", notional: "198000000", leverage: q.leverage, widthBps: 1500, openFee: "1000000", capped: false }),
    open: async () => { log.push("open"); return { account: "Acct1", signature: "sig" }; },
    close: async (a) => { log.push(`close ${a}`); return { signature: "sig" }; },
    refresh: async () => { throw new Error("This position is no longer open.\nstack line that must not leak"); },
    settle: async () => ({ signature: "s", payout: "1" }),
    positions: async () => [{ account: "Acct1", status: "open" }],
  };
}
const q = { marketId: 1, side: "long", tierIndex: 0, leverage: 2, widthIndex: 0 };

function session(opts = {}, capabilities = {}) {
  const out = []; const log = [];
  const s = new McpServer({ kit: fakeKit(log), marketIds: [1, 2], ...opts }, (m) => out.push(m));
  return { s, out, log, init: () => s.handle({ jsonrpc: "2.0", id: 0, method: "initialize", params: { capabilities } }) };
}
const call = (s, name, args = {}, id = 1) => s.handle({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

test("initialize, tools/list and an unknown method", async () => {
  const { s, init } = session();
  assert.equal((await init()).result.serverInfo.name, "ringside-agent");
  assert.deepEqual((await s.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" })).result.tools.map((t) => t.name), TOOLS.map((t) => t.name));
  assert.equal((await s.handle({ jsonrpc: "2.0", id: 3, method: "nope" })).error.code, -32601);
  assert.equal(await s.handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
});

test("a client that cannot ask the user gets no open or close while confirm-each-trade is on", async () => {
  const { s, log, init } = session();
  await init();
  const r = await call(s, "open", q);
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /cannot ask the user/);
  assert.deepEqual(log, []);
});

test("open goes ahead only on the user's accept through elicitation", async () => {
  const { s, out, log, init } = session({}, { elicitation: {} });
  await init();
  const p = call(s, "open", q, 10);
  await new Promise((r) => setImmediate(r));
  const ask = out.find((m) => m.method === "elicitation/create");
  assert.match(ask.params.message, /open a long on market 1/);
  await s.handle({ jsonrpc: "2.0", id: ask.id, result: { action: "accept", content: { confirm: true } } });
  const r = await p;
  assert.equal(r.result.isError, undefined);
  assert.deepEqual(log, ["open"]);

  const p2 = call(s, "close", { account: "Acct1" }, 11);
  await new Promise((r) => setImmediate(r));
  const ask2 = out.filter((m) => m.method === "elicitation/create")[1];
  await s.handle({ jsonrpc: "2.0", id: ask2.id, result: { action: "decline" } });
  assert.match((await p2).result.content[0].text, /did not allow/);
  assert.deepEqual(log, ["open"]);
});

test("with confirm-each-trade off, trades go straight to the kit", async () => {
  const { s, log, init } = session({ confirmEachTrade: false });
  await init();
  await call(s, "close", { account: "Acct1" });
  assert.deepEqual(log, ["close Acct1"]);
});

test("errors reach the model as their first line only; bad arguments are refused", async () => {
  const { s, init } = session();
  await init();
  const r = await call(s, "refresh", { account: "Acct1" });
  assert.equal(r.result.content[0].text, "This position is no longer open.");
  assert.match((await call(s, "quote", { ...q, side: "up" })).result.content[0].text, /long or short/);
  assert.match((await call(s, "buy_credits", { bundle: 5 })).result.content[0].text, /not set up/);
  assert.equal(JSON.parse((await call(s, "credits")).result.content[0].text).credits, 0);
});

test("stdio: one JSON message per line in and out, bigints as strings, bad lines answered with a parse error", async () => {
  const input = new PassThrough(), output = new PassThrough();
  const kit = { ...fakeKit([]), quote: async () => ({ ok: true, collateral: 5n }) };
  serveStdio({ kit, marketIds: [1] }, input, output);
  const lines = [];
  output.on("data", (d) => lines.push(...d.toString().trim().split("\n")));
  input.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\nnot json\n');
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "quote", arguments: q } }) + "\n");
  await new Promise((r) => setTimeout(r, 50));
  const msgs = lines.map((l) => JSON.parse(l));
  assert.deepEqual(msgs.find((m) => m.id === 1).result, {});
  assert.equal(msgs.find((m) => m.error)?.error.code, -32700);
  assert.match(msgs.find((m) => m.id === 2).result.content[0].text, /"collateral":"5"/);
});

function buyer(opts = {}, capabilities = { elicitation: {} }) {
  const bought = [];
  const t = session({ credits: { count: () => 0, buy: async (n) => { bought.push(n); return n; } }, ...opts }, capabilities);
  const answer = async (p, action = "accept", content = { confirm: true }) => {
    await new Promise((r) => setImmediate(r));
    const ask = t.out.filter((m) => m.method === "elicitation/create").pop();
    await t.s.handle({ jsonrpc: "2.0", id: ask.id, result: { action, content } });
    return { ask, r: await p };
  };
  return { ...t, bought, answer };
}

test("OC-12: buy_credits asks the user for each buy and buys only on an accept", async () => {
  const { s, init, bought, answer } = buyer();
  await init();
  const a = await answer(call(s, "buy_credits", { bundle: 3 }, 20));
  assert.match(a.ask.params.message, /buy 3 credit bundles/);
  assert.deepEqual(bought, [3]);
  const d = await answer(call(s, "buy_credits", { bundle: 1 }, 21), "decline", undefined);
  assert.match(d.r.result.content[0].text, /did not allow/);
  const c = await answer(call(s, "buy_credits", { bundle: 1 }, 22), "accept", { confirm: false });
  assert.match(c.r.result.content[0].text, /did not allow/);
  assert.deepEqual(bought, [3], "no buy without an explicit accept");
});

test("OC-12: confirm-each-trade off does not switch off the buy confirmation, and a client that cannot ask cannot buy", async () => {
  const off = buyer({ confirmEachTrade: false });
  await off.init();
  const p = call(off.s, "buy_credits", { bundle: 1 }, 30);
  await new Promise((r) => setImmediate(r));
  assert.ok(off.out.some((m) => m.method === "elicitation/create"), "still asked");
  await off.answer(p);
  const no = buyer({}, {});
  await no.init();
  const r = await call(no.s, "buy_credits", { bundle: 1 }, 31);
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /cannot ask the user/);
  assert.deepEqual(no.bought, []);
});

test("OC-12: a daily spend guard is on by default and rolls over at the next UTC day", async () => {
  let now = Date.UTC(2026, 11, 16, 12);
  const { s, init, bought, answer, out } = buyer({ now: () => now });
  await init();
  await answer(call(s, "buy_credits", { bundle: 6 }, 40));
  await answer(call(s, "buy_credits", { bundle: 4 }, 41));
  assert.deepEqual(bought, [6, 4]);
  const asks = out.filter((m) => m.method === "elicitation/create").length;
  const over = await call(s, "buy_credits", { bundle: 1 }, 42);
  assert.match(over.result.content[0].text, /daily limit of 10/);
  assert.equal(out.filter((m) => m.method === "elicitation/create").length, asks, "refused before bothering the user");
  now += 86_400_000;
  await answer(call(s, "buy_credits", { bundle: 1 }, 43));
  assert.deepEqual(bought, [6, 4, 1]);
  const small = buyer({ maxBundlesPerDay: 2 });
  await small.init();
  assert.match((await call(small.s, "buy_credits", { bundle: 3 }, 44)).result.content[0].text, /daily limit of 2/);
});
