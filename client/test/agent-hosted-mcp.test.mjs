import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SqliteStore } from "../dist/indexer/store.js";
import { createIndexerServer } from "../dist/indexer/server.js";
import { summarizeMarket } from "../dist/indexer/agent-api.js";
import { PaidReads, DEVNET_READ_PRICE } from "../dist/indexer/agent-paid.js";
import { HostedMcp, HOSTED_TOOLS } from "../dist/indexer/agent-mcp.js";

const Q = 1n << 64n;
const raw = { id: 1, markQ64: 100n * Q, fundingIndex: 0n, ratePerHour: 0n, maxRatePerHour: 9n, lastFundingTs: 1, bandBps: 100, maxLev: 5, maintBps: 1000,
  maxNotional: 1n, tiers: [1n], openFee: 1n, closeFee: 1n, rangeWidthsBps: [1500], rangeLifetimeSecs: 86_400, paramsVersion: 1, openAccounts: 3, minPrivatePositions: 5 };
const cfg = { cluster: "devnet", price: DEVNET_READ_PRICE, usdcMint: "Mint1111", treasury: "Treasury1111", feePayer: "FeePayer1111",
  quoteSecret: "x".repeat(32), quoteTtlSeconds: 120, publicUrl: "https://api.example/" };
const idl = JSON.parse(readFileSync(new URL("../../target/idl/ringside_zk_perps.json", import.meta.url)));
const markets = { markets: async () => [summarizeMarket("MarketAddr1", raw, 100n * Q, 1)] };
const PROGRAM = "Prog1111111111111111111111111111111111111111";
const settler = () => { const calls = []; return { calls, async settle(p, req) { calls.push(p); return { success: true, payer: "Payer", transaction: "Sig", network: req.network, amount: req.amount }; } }; };
const call = (name, args = {}, meta) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) } });
const body = (r) => JSON.parse(r.result.content[0].text);

test("hosted MCP: lists read-only tools and answers market reads", async () => {
  const s = new HostedMcp({ markets, programId: PROGRAM, cluster: "devnet", idl });
  const init = await s.handle({ jsonrpc: "2.0", id: 0, method: "initialize", params: {} }, { overLimit: false });
  assert.equal(init.result.serverInfo.name, "ringside-read");
  const list = await s.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { overLimit: false });
  assert.deepEqual(list.result.tools.map((t) => t.name), ["markets", "market", "tx_template"]);
  assert.equal(body(await s.handle(call("markets"), { overLimit: false })).markets[0].id, 1);
  assert.equal(body(await s.handle(call("market", { id: 1 }), { overLimit: false })).address, "MarketAddr1");
  assert.equal((await s.handle(call("market", { id: 9 }), { overLimit: false })).result.isError, true);
  assert.equal(await s.handle({ jsonrpc: "2.0", method: "notifications/initialized" }, { overLimit: false }), null);
});

test("hosted MCP: templates fill only public accounts and list what the kit adds locally", async () => {
  const s = new HostedMcp({ markets, programId: PROGRAM, cluster: "devnet", idl });
  const t = body(await s.handle(call("tx_template", { instruction: "refresh", marketId: 1 }), { overLimit: false }));
  assert.equal(t.programId, PROGRAM);
  assert.deepEqual(t.accounts, [{ name: "owner", address: null }, { name: "market", address: "MarketAddr1" }, { name: "account", address: null }]);
  assert.deepEqual(t.args, ["lo", "hi", "i_proof", "proof"]);
  assert.ok(t.fillLocally.includes("proof"));
  // Admin, keeper and delegated calls are not offered.
  for (const ix of ["set_mark", "init_market", "lp_withdraw", "refresh_delegated", "forfeit"]) {
    assert.equal((await s.handle(call("tx_template", { instruction: ix, marketId: 1 }), { overLimit: false })).result.isError, true, ix);
  }
});

test("hosted MCP: refuses any secret or position argument, before any payment", async () => {
  const st = settler();
  const s = new HostedMcp({ markets, programId: PROGRAM, cluster: "devnet", idl, paidReads: new PaidReads(cfg, st) });
  for (const k of ["posSecret", "seed", "witness", "proof", "account", "position", "owner", "privateKey", "signedTx", "salt"]) {
    const r = await s.handle(call("markets", { [k]: "x" }, { "x402/payment": { x402Version: 2, accepted: {}, payload: {} } }), { overLimit: true });
    assert.equal(r.result.isError, true, k);
    assert.match(r.result.content[0].text, /no secrets and no position/);
  }
  assert.equal(st.calls.length, 0, "no payment was taken for a refused call");
  assert.equal((await s.handle(call("markets", { x: "y".repeat(3000) }), { overLimit: false })).result.isError, true);
});

test("hosted MCP: over the free limit a call needs x402 in _meta, and a paid one carries the payment response", async () => {
  const st = settler();
  const paid = new PaidReads(cfg, st);
  const s = new HostedMcp({ markets, programId: PROGRAM, cluster: "devnet", idl, paidReads: paid });
  const unpaid = await s.handle(call("markets"), { overLimit: true });
  assert.equal(unpaid.result.isError, true);
  const req = unpaid.result._meta["x402/payment-required"];
  assert.equal(req.accepts[0].amount, "1000");
  assert.equal(req.resource.url, "https://api.example/mcp/markets");
  const payment = { x402Version: 2, accepted: req.accepts[0], payload: { transaction: "base64tx" } };
  const ok = await s.handle(call("markets", {}, { "x402/payment": payment }), { overLimit: true });
  assert.equal(ok.result.isError, undefined);
  assert.equal(ok.result._meta["x402/payment-response"].success, true);
  assert.equal(st.calls.length, 1);
  // Without paid reads, over the limit is a plain refusal.
  const free = new HostedMcp({ markets, programId: PROGRAM, cluster: "devnet" });
  assert.match((await free.handle(call("markets"), { overLimit: true })).result.content[0].text, /free limit/);
});

test("hosted MCP over HTTP: POST /mcp on the indexer, GET refused, junk is a parse error", async () => {
  const hostedMcp = new HostedMcp({ markets, programId: PROGRAM, cluster: "devnet", idl });
  const server = createIndexerServer({ store: new SqliteStore(":memory:"), webhookSecret: "s", agentMarkets: markets, hostedMcp, rateLimit: { windowMs: 60_000, max: 5 } });
  server.listen(0); await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const r = await fetch(`${base}/mcp`, { method: "POST", body: JSON.stringify(call("market", { id: 1 })), headers: { "content-type": "application/json" } });
    assert.equal(r.status, 200);
    assert.equal(body(await r.json()).id, 1);
    assert.equal((await fetch(`${base}/mcp`)).status, 405);
    assert.equal((await fetch(`${base}/mcp`, { method: "POST", body: "{not json" })).status, 400);
    assert.equal((await fetch(`${base}/mcp`, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) })).status, 202);
  } finally {
    server.close();
  }
  assert.ok(HOSTED_TOOLS.every((t) => !/account|secret|proof/i.test(Object.keys(t.inputSchema.properties).join(","))));
});

test("hosted MCP: templates name the real token and system programs", async () => {
  const s = new HostedMcp({ markets, programId: PROGRAM, cluster: "devnet", idl });
  const t = body(await s.handle(call("tx_template", { instruction: "settle", marketId: 1 }), { overLimit: false }));
  assert.equal(t.accounts.find((a) => a.name === "token_program").address, "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
  const o = body(await s.handle(call("tx_template", { instruction: "request_open", marketId: 1 }), { overLimit: false }));
  assert.equal(o.accounts.find((a) => a.name === "system_program").address, "11111111111111111111111111111111");
});

test("hosted MCP: the close and refresh templates say which price accounts the kit appends", async () => {
  const s = new HostedMcp({ markets, programId: PROGRAM, cluster: "devnet", idl });
  for (const instruction of ["request_close", "refresh", "request_open"]) {
    const t = body(await s.handle(call("tx_template", { instruction, marketId: 1 }), { overLimit: false }));
    assert.ok(t.fillLocally.some((x) => /price account/.test(x)), instruction);
  }
  const close = body(await s.handle(call("tx_template", { instruction: "request_close", marketId: 1 }), { overLimit: false }));
  assert.match(close.note, /crank/);
});

test("AG-L11: a tool call that fails is not charged", async () => {
  const st = settler();
  let down = false;
  const src = { markets: async () => { if (down) throw new Error("source down"); return markets.markets(); } };
  const s = new HostedMcp({ markets: src, programId: PROGRAM, cluster: "devnet", idl, paidReads: new PaidReads(cfg, st) });
  for (const [name, args] of [["market", { id: 9 }], ["tx_template", { instruction: "constructor", marketId: 1 }], ["markets", {}]]) {
    const req = (await s.handle(call(name, args), { overLimit: true })).result._meta["x402/payment-required"];
    down = name === "markets";
    const r = await s.handle(call(name, args, { "x402/payment": { x402Version: 2, accepted: req.accepts[0], payload: { transaction: "tx" } } }), { overLimit: true });
    assert.equal(r.result.isError, true, name);
  }
  assert.equal(st.calls.length, 0);
});

const serveMcp = async (opts = {}) => {
  const hostedMcp = new HostedMcp({ markets, programId: PROGRAM, cluster: "devnet", idl, ...opts });
  const server = createIndexerServer({ store: new SqliteStore(":memory:"), webhookSecret: "s", agentMarkets: markets, hostedMcp, paidReads: opts.paidReads, rateLimit: { windowMs: 60_000, max: 1 } });
  server.listen(0); await new Promise((r) => server.once("listening", r));
  const post = async (msg) => (await fetch(`http://127.0.0.1:${server.address().port}/mcp`, { method: "POST", body: typeof msg === "string" ? msg : JSON.stringify(msg) })).status;
  return { server, post };
};

test("AG-L10: /mcp takes small bodies only, and refuses callers over the limit", async () => {
  const free = await serveMcp(), paid = await serveMcp({ paidReads: new PaidReads(cfg, settler()) });
  const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: {} };
  try {
    for (const s of [free, paid]) {
      assert.equal(await s.post(" ".repeat(33 * 1024) + JSON.stringify(init)), 413);
    }
    // The first request used the whole limit of one.
    for (const method of ["initialize", "ping", "tools/list"]) {
      assert.equal(await free.post({ ...init, method }), 429, method);
      assert.equal(await paid.post({ ...init, method }), 429, method);
    }
    assert.equal(await free.post(call("markets")), 429);
    assert.equal(await paid.post(call("markets")), 200, "a paid call is offered its quote");
  } finally { free.server.close(); paid.server.close(); }
});
