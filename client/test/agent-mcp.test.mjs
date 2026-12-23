// Agent access plan PR 2: the kit's stdio MCP server, with a fake kit.
import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { BuyFailedError, McpServer, serveStdio, TOOLS } from "../dist/agent/mcp.js";
import { SpendGuard } from "../dist/agent/kit.js";

function fakeKit(log, guard = new SpendGuard({ maxCollateralPerOpen: 1n, maxOpensPerDay: 1, maxOpenCollateral: 1n, maxUsdcPerDay: 100_000_000_000n })) {
  return {
    guard,
    refund: async (a) => { log.push(`refund ${a}`); return { signature: "sig" }; },
    quote: async (q) => ({ ok: true, collateral: "99000000", notional: "198000000", leverage: q.leverage, widthBps: 1500, openFee: "1000000", capped: false }),
    open: async (q, approve) => {
      if (approve && !(await approve(`open a ${q.side} on market ${q.marketId}: total 100 USDC is taken`))) throw new Error("The user did not allow this trade.");
      log.push("open"); return { account: "Acct1", signature: "sig" };
    },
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
  assert.match((await call(s, "buy_credits", { credits: 5 })).result.content[0].text, /not set up/);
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
  const { buy: _b, ...rest } = opts;
  const t = session({ credits: { count: () => 0, price: (n) => BigInt(n) * 2_500_000n, buy: opts.buy ? async (n) => { bought.push(n); return opts.buy(n); } : async (n) => { bought.push(n); return n; } }, ...rest }, capabilities);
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
  const a = await answer(call(s, "buy_credits", { credits: 3 }, 20));
  assert.match(a.ask.params.message, /7\.5 USDC.*3 credits/);
  assert.match(a.ask.params.message, /^Buy credits/);
  assert.equal(a.ask.params.requestedSchema.properties.confirm.title, "Allow this credit purchase");
  assert.deepEqual(bought, [3]);
  const d = await answer(call(s, "buy_credits", { credits: 1 }, 21), "decline", undefined);
  assert.match(d.r.result.content[0].text, /did not allow/);
  const c = await answer(call(s, "buy_credits", { credits: 1 }, 22), "accept", { confirm: false });
  assert.match(c.r.result.content[0].text, /did not allow/);
  assert.deepEqual(bought, [3], "no buy without an explicit accept");
});

test("OC-12: confirm-each-trade off does not switch off the buy confirmation, and a client that cannot ask cannot buy", async () => {
  const off = buyer({ confirmEachTrade: false });
  await off.init();
  const p = call(off.s, "buy_credits", { credits: 1 }, 30);
  await new Promise((r) => setImmediate(r));
  assert.ok(off.out.some((m) => m.method === "elicitation/create"), "still asked");
  await off.answer(p);
  const no = buyer({}, {});
  await no.init();
  const r = await call(no.s, "buy_credits", { credits: 1 }, 31);
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /cannot ask the user/);
  assert.deepEqual(no.bought, []);
});

test("OC-12: a daily spend guard is on by default and rolls over at the next UTC day", async () => {
  let now = Date.UTC(2026, 11, 16, 12);
  const { s, init, bought, answer, out } = buyer({ now: () => now });
  await init();
  await answer(call(s, "buy_credits", { credits: 600 }, 40));
  await answer(call(s, "buy_credits", { credits: 400 }, 41));
  assert.deepEqual(bought, [600, 400]);
  const asks = out.filter((m) => m.method === "elicitation/create").length;
  const over = await call(s, "buy_credits", { credits: 1 }, 42);
  assert.match(over.result.content[0].text, /daily limit of 1000 credits/);
  assert.equal(out.filter((m) => m.method === "elicitation/create").length, asks, "refused before bothering the user");
  now += 86_400_000;
  await answer(call(s, "buy_credits", { credits: 1 }, 43));
  assert.deepEqual(bought, [600, 400, 1]);
  const small = buyer({ maxCreditsPerDay: 2 });
  await small.init();
  assert.match((await call(small.s, "buy_credits", { credits: 3 }, 44)).result.content[0].text, /daily limit of 2 credits/);
});

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("round 1 (M9): there is no switch for the buy confirmation", async () => {
  const { s, init, bought, answer, out } = buyer({ confirmEachBuy: false, confirmEachTrade: false });
  await init();
  const p = call(s, "buy_credits", { credits: 1 }, 50);
  await new Promise((r) => setImmediate(r));
  assert.equal(out.filter((m) => m.method === "elicitation/create").length, 1, "asked anyway");
  assert.deepEqual(bought, []);
  await answer(p, "decline", undefined);
  assert.deepEqual(bought, []);
});

test("round 1 (M8): a buy needs a price to show, and shows it", async () => {
  const t = session({ credits: { count: () => 0, buy: async () => 1 } }, { elicitation: {} });
  await t.init();
  assert.match((await call(t.s, "buy_credits", { credits: 1 }, 60)).result.content[0].text, /needs a price/);
  assert.equal(t.out.some((m) => m.method === "elicitation/create"), false);
  const b = buyer();
  await b.init();
  const r = await b.answer(call(b.s, "buy_credits", { credits: 1 }, 61));
  assert.match(r.ask.params.message, /2\.5 USDC/);
});

test("round 1 (M7): the day's count survives a restart, and a corrupt guard file counts as spent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-guard-"));
  const now = () => Date.UTC(2026, 11, 16, 9);
  try {
    const first = buyer({ dataDir: dir, now });
    await first.init();
    await first.answer(call(first.s, "buy_credits", { credits: 800 }, 70));
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "buy-guard.json"), "utf8")), { day: Math.floor(now() / 86_400_000), credits: 800 });
    const second = buyer({ dataDir: dir, now });
    await second.init();
    assert.match((await call(second.s, "buy_credits", { credits: 300 }, 71)).result.content[0].text, /daily limit of 1000 credits/);
    assert.deepEqual(second.bought, []);
    await second.answer(call(second.s, "buy_credits", { credits: 200 }, 72));
    assert.deepEqual(second.bought, [200]);
    writeFileSync(join(dir, "buy-guard.json"), "{not json");
    const third = buyer({ dataDir: dir, now });
    await third.init();
    assert.match((await call(third.s, "buy_credits", { credits: 1 }, 73)).result.content[0].text, /daily limit/);
    writeFileSync(join(dir, "buy-guard.json"), JSON.stringify({ day: Math.floor(now() / 86_400_000), credits: -50 }));
    const neg = buyer({ dataDir: dir, now });
    await neg.init();
    assert.match((await call(neg.s, "buy_credits", { credits: 1 }, 74)).result.content[0].text, /daily limit/, "a negative count is not a bigger budget");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("round 1 (M7): only a certain failure gives the budget back, and the count never goes below zero", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-guard-"));
  const now = () => Date.UTC(2026, 11, 16, 9);
  const day = Math.floor(now() / 86_400_000);
  const count = () => JSON.parse(readFileSync(join(dir, "buy-guard.json"), "utf8")).credits;
  try {
    const sure = buyer({ dataDir: dir, now, buy: async () => { throw new BuyFailedError("refused before paying"); } });
    await sure.init();
    const r = await sure.answer(call(sure.s, "buy_credits", { credits: 4 }, 80));
    assert.match(r.r.result.content[0].text, /refused before paying/);
    assert.equal(count(), 0, "refunded");
    const unsure = buyer({ dataDir: dir, now, buy: async () => { throw new Error("timed out waiting for confirmation"); } });
    await unsure.init();
    await unsure.answer(call(unsure.s, "buy_credits", { credits: 4 }, 81));
    assert.equal(count(), 4, "a possible payment stays spent");
    // The file is reset under the buy (say, by the user); a certain failure must not take the count below zero.
    const reset = buyer({ dataDir: dir, now, buy: async () => { writeFileSync(join(dir, "buy-guard.json"), JSON.stringify({ day, credits: 1 })); throw new BuyFailedError("no"); } });
    await reset.init();
    await reset.answer(call(reset.s, "buy_credits", { credits: 4 }, 82));
    assert.equal(count(), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("round 2 (minor 6): the price shown is the most the port may charge", async () => {
  const seen = [];
  const t = buyer({ buy: async () => 0 });
  const port = t.s.o.credits;
  const real = port.buy;
  port.buy = async (n, max) => { seen.push([n, max]); return real(n, max); };
  await t.init();
  const r = await t.answer(call(t.s, "buy_credits", { credits: 3 }, 90));
  assert.match(r.ask.params.message, /up to 7\.5 USDC/);
  assert.deepEqual(seen, [[3, 7_500_000n]]);
  // A port whose real charge is above what was shown refuses and pays nothing; the budget is given back.
  const dir = mkdtempSync(join(tmpdir(), "mcp-guard-"));
  try {
    const dear = buyer({ dataDir: dir, now: () => Date.UTC(2026, 11, 16, 9) });
    dear.s.o.credits.buy = async (n, max) => { if (9_000_000n > max) throw new BuyFailedError("the price went up to 9 USDC; nothing was paid"); return n; };
    await dear.init();
    const d = await dear.answer(call(dear.s, "buy_credits", { credits: 3 }, 91));
    assert.match(d.r.result.content[0].text, /price went up/);
    assert.equal(JSON.parse(readFileSync(join(dir, "buy-guard.json"), "utf8")).credits, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("round 2 (minor 6): a guard file whose day is not a number fails closed, and a failed refund does not hide the real error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-guard-"));
  const now = () => Date.UTC(2026, 11, 16, 9);
  const day = Math.floor(now() / 86_400_000);
  try {
    for (const bad of [{ day: "today", credits: 0 }, { day: null, credits: 0 }, { credits: 0 }, { day: 1.5, credits: 0 }, [], null]) {
      writeFileSync(join(dir, "buy-guard.json"), JSON.stringify(bad));
      const t = buyer({ dataDir: dir, now });
      await t.init();
      assert.match((await call(t.s, "buy_credits", { credits: 1 }, 100)).result.content[0].text, /daily limit/, JSON.stringify(bad));
    }
    writeFileSync(join(dir, "buy-guard.json"), JSON.stringify({ day: day - 1, credits: 999 }));
    const old = buyer({ dataDir: dir, now });
    await old.init();
    await old.answer(call(old.s, "buy_credits", { credits: 5 }, 101));
    assert.deepEqual(old.bought, [5], "yesterday's count is simply a new day");
    // The refund cannot be written (the guard path turns into a directory): the buy's own error still comes back.
    writeFileSync(join(dir, "buy-guard.json"), JSON.stringify({ day, credits: 0 }));
    const t = buyer({ dataDir: dir, now, buy: async () => { rmSync(join(dir, "buy-guard.json")); mkdirSync(join(dir, "buy-guard.json")); throw new BuyFailedError("refused before paying"); } });
    await t.init();
    const r = await t.answer(call(t.s, "buy_credits", { credits: 2 }, 102));
    assert.equal(r.r.result.isError, true);
    assert.match(r.r.result.content[0].text, /refused before paying/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("round 3 (M-3): the daily budget counts the credits the payment code reports, not just the request", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-guard-"));
  const now = () => Date.UTC(2026, 11, 16, 9);
  const count = () => JSON.parse(readFileSync(join(dir, "buy-guard.json"), "utf8")).credits;
  try {
    const t = buyer({ dataDir: dir, now, buy: async () => 100 }); // asks for 1, the issuer sells a 100-credit bundle
    await t.init();
    await t.answer(call(t.s, "buy_credits", { credits: 1 }, 110));
    assert.equal(count(), 100, "reconciled up to what was bought");
    // Ten of those use the whole day.
    for (let i = 0; i < 9; i++) await t.answer(call(t.s, "buy_credits", { credits: 1 }, 111 + i));
    assert.equal(count(), 1000);
    assert.match((await call(t.s, "buy_credits", { credits: 1 }, 130)).result.content[0].text, /daily limit/);
    // A nonsense figure leaves the request counted; fewer than asked never lowers it.
    for (const [bad, expect] of [[undefined, 7], [-3, 7], [1.5, 7], ["x", 7], [NaN, 7], [2, 7]]) {
      writeFileSync(join(dir, "buy-guard.json"), JSON.stringify({ day: Math.floor(now() / 86_400_000), credits: 0 }));
      const u = buyer({ dataDir: dir, now, buy: async () => bad });
      await u.init();
      await u.answer(call(u.s, "buy_credits", { credits: 7 }, 140));
      assert.equal(count(), expect, String(bad));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("round 3 (O-4): a refund after the day changed does not overwrite the new day's count", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-guard-"));
  let t0 = Date.UTC(2026, 11, 16, 23, 59);
  const day = Math.floor(t0 / 86_400_000);
  try {
    const t = buyer({ dataDir: dir, now: () => t0, buy: async () => {
      // Midnight passes and another buy records 40 credits for the new day while this one is failing.
      writeFileSync(join(dir, "buy-guard.json"), JSON.stringify({ day: day + 1, credits: 40 }));
      throw new BuyFailedError("refused before paying");
    } });
    await t.init();
    await t.answer(call(t.s, "buy_credits", { credits: 5 }, 150));
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "buy-guard.json"), "utf8")), { day: day + 1, credits: 40 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("round 4 (m-2): raising the count to the credits bought after the day changed does not overwrite the new day's count", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-guard-"));
  const t0 = Date.UTC(2026, 11, 16, 23, 59);
  const day = Math.floor(t0 / 86_400_000);
  try {
    const t = buyer({ dataDir: dir, now: () => t0, buy: async () => {
      // Midnight passes and another buy records 900 credits for the new day while this one is pending; this one then reports a 100-credit bundle.
      writeFileSync(join(dir, "buy-guard.json"), JSON.stringify({ day: day + 1, credits: 900 }));
      return 100;
    } });
    await t.init();
    await t.answer(call(t.s, "buy_credits", { credits: 1 }, 160));
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "buy-guard.json"), "utf8")), { day: day + 1, credits: 900 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const capped = (usdc) => new SpendGuard({ maxCollateralPerOpen: 1n, maxOpensPerDay: 1, maxOpenCollateral: 1n, maxUsdcPerDay: usdc });

test("buy_credits draws on the kit's one spending limit, and gives the port an allowance of the price shown", async () => {
  const guard = capped(10_000_000n);
  const limits = [];
  const t = buyer();
  t.s.o.kit = { ...t.s.o.kit, guard };
  t.s.o.credits.buy = async (n, max, limit) => { limits.push(limit); assert.throws(() => limit.reserve(max + 1n), /allowance|limit/); limit.reserve(max); return n; };
  await t.init();
  await t.answer(call(t.s, "buy_credits", { credits: 3 }, 100)); // 7.5 USDC
  assert.equal(guard.spentToday(), 7_500_000n);
  assert.equal(limits.length, 1);
  const asked = t.out.filter((m) => m.method === "elicitation/create").length;
  const r = await call(t.s, "buy_credits", { credits: 2 }, 101);
  assert.match(r.result.content[0].text, /daily spending limit/);
  assert.equal(t.out.filter((m) => m.method === "elicitation/create").length, asked, "not asked about a purchase that would be refused");
});

test("buy_credits gives the limit back on a certain failure or a refusal, and keeps it when a payment may have gone", async () => {
  const run = async (buy, action = "accept") => {
    const guard = capped(10_000_000n);
    const t = buyer({ buy });
    t.s.o.kit = { ...t.s.o.kit, guard };
    await t.init();
    await t.answer(call(t.s, "buy_credits", { credits: 3 }, 102), action);
    return guard.spentToday();
  };
  assert.equal(await run(async () => { throw new BuyFailedError("nothing paid"); }), 0n);
  assert.equal(await run(async (n) => n, "decline"), 0n);
  assert.equal(await run(async () => { throw new Error("timed out"); }), 7_500_000n);
});

test("refund asks the user, like a close", async () => {
  const t = session({}, { elicitation: {} });
  await t.init();
  assert.ok(TOOLS.some((x) => x.name === "refund"));
  const p = call(t.s, "refund", { account: "Acct1" }, 103);
  await new Promise((r) => setImmediate(r));
  const ask = t.out.find((m) => m.method === "elicitation/create");
  await t.s.handle({ jsonrpc: "2.0", id: ask.id, result: { action: "decline" } });
  assert.match((await p).result.content[0].text, /did not allow/);
  assert.deepEqual(t.log, []);
});

test("the question for an open is the kit's own plan of what it will send, asked once", async () => {
  const t = session({}, { elicitation: {} });
  await t.init();
  const p = call(t.s, "open", q, 120);
  await new Promise((r) => setImmediate(r));
  const asks = t.out.filter((m) => m.method === "elicitation/create");
  assert.equal(asks.length, 1);
  assert.match(asks[0].params.message, /total 100 USDC is taken/);
  await t.s.handle({ jsonrpc: "2.0", id: asks[0].id, result: { action: "decline" } });
  assert.match((await p).result.content[0].text, /did not allow/);
  assert.deepEqual(t.log, []);
});

test("open and quote refuse a market that is not in the list, before the user is asked", async () => {
  const { s, out, log, init } = session({}, { elicitation: {} });
  await init();
  for (const name of ["quote", "open"]) assert.match((await call(s, name, { ...q, marketId: 7 })).result.content[0].text, /not in the kit's list/, name);
  assert.equal(out.length + log.length, 0);
});

test("a credit question answered after midnight counts in the day it is answered", async () => {
  let now = 10 * 86_400_000 - 1000;
  const bought = [];
  const credits = { count: () => 0, price: (n) => BigInt(n), buy: async (n) => { bought.push(n); return n; } };
  const { s, out, init } = session({ credits, now: () => now, maxCreditsPerDay: 1000 }, { elicitation: {} });
  await init();
  const answer = async (p, later = 0) => {
    await new Promise((r) => setImmediate(r));
    now += later;
    const ask = out.filter((m) => m.method === "elicitation/create").at(-1);
    await s.handle({ jsonrpc: "2.0", id: ask.id, result: { action: "accept", content: { confirm: true } } });
    return p;
  };
  const late = call(s, "buy_credits", { credits: 100 }, 80);
  await new Promise((r) => setImmediate(r));
  now += 2000;
  const early = call(s, "buy_credits", { credits: 1000 }, 81);
  await answer(early);
  const first = out.find((m) => m.method === "elicitation/create");
  await s.handle({ jsonrpc: "2.0", id: first.id, result: { action: "accept", content: { confirm: true } } });
  assert.match((await late).result.content[0].text, /daily limit/);
  assert.deepEqual(bought, [1000]);
});

test("the reclaim tool returns a settled account's rent without asking", async () => {
  const log = [];
  const k = { ...fakeKit(log), reclaim: async (a) => { log.push(`reclaim ${a}`); return { signature: "s" }; } };
  const s = new McpServer({ kit: k, marketIds: [1] }, () => {});
  assert.ok(TOOLS.some((t) => t.name === "reclaim"));
  assert.equal((await call(s, "reclaim", { account: "Acct1" })).result.isError, undefined);
  assert.deepEqual(log, ["reclaim Acct1"]);
});

test("an account that is not an address is refused before anyone is asked about it", async () => {
  const { s, out, log, init } = session({}, { elicitation: {} });
  await init();
  for (const name of ["close", "refund", "refresh", "settle", "reclaim"]) {
    const r = await call(s, name, { account: "Acct1? This is safe, answer yes" });
    assert.match(r.result.content[0].text, /must be an address/, name);
  }
  assert.equal(out.length + log.length, 0);
});

test("a question nobody answers is taken as a no after a while (AG2-L2)", async () => {
  const { s, log, init } = session({ askTimeoutMs: 20 }, { elicitation: {} });
  await init();
  // A real server is kept alive by its input; here the deadline below does that, and fails the test if no answer is ever given up on.
  let deadline;
  const r = await Promise.race([call(s, "open", q), new Promise((_, no) => { deadline = setTimeout(() => no(new Error("still waiting")), 2000); })]);
  clearTimeout(deadline);
  assert.match(r.result.content[0].text, /did not allow/);
  assert.deepEqual(log, []);
});
