// Agent access plan PR 3: the agent read API in the indexer.
import test from "node:test";
import assert from "node:assert/strict";
import { SqliteStore } from "../dist/indexer/store.js";
import { createIndexerServer } from "../dist/indexer/server.js";
import { summarizeMarket, scanningSource, q64ToDecimal, openApi, llmsTxt, agentMark } from "../dist/indexer/agent-api.js";

const Q = 1n << 64n;
const raw = (id, o = {}) => ({
  id, markQ64: 100n * Q, fundingIndex: 5n, ratePerHour: 2n, maxRatePerHour: 9n, lastFundingTs: 77, bandBps: 100, maxLev: 5, maintBps: 1000,
  maxNotional: 50_000_000_000n, tiers: [1n, 2n, 3n], openFee: 1n, closeFee: 2n, rangeWidthsBps: [1500, 2500, 4000], rangeLifetimeSecs: 86_400,
  paramsVersion: 4, openAccounts: 12, liableAccounts: 14, minPrivatePositions: 10, liableTierTotal: 1_000_000n, ...o,
});

test("market summary: mark, band, funding, open interest bound and counts; nothing about a position", () => {
  const m = summarizeMarket("Addr", raw(1), 100n * Q + Q / 2n, 9);
  assert.equal(m.mark.price, "100.500000");
  assert.equal(m.band.lo, q64ToDecimal(((100n * Q + Q / 2n) * 9_900n) / 10_000n));
  assert.equal(m.openInterest.maxNotionalBound, "5000000");
  assert.deepEqual(m.counts, { open: 12, liable: 14, minPrivatePositions: 10 });
  assert.equal(summarizeMarket("A", raw(1), null).mark, null);
  assert.equal(summarizeMarket("A", raw(1), null).band, null);
  const keys = JSON.stringify(m);
  for (const bad of ["commitment", "owner", "memo", "collateral"]) assert.ok(!keys.includes(bad), bad);
});

test("the scanning source caches for its ttl and a failed price read gives a null mark", async () => {
  let scans = 0, t = 0;
  const src = scanningSource(async () => { scans++; return [{ address: "B", raw: raw(2) }, { address: "A", raw: raw(1) }]; },
    async (r) => { if (r.id === 2) throw new Error("feed down"); return { markQ64: r.markQ64, slot: 3 }; }, 1000, () => t);
  const a = await src.markets();
  assert.deepEqual(a.map((m) => m.id), [1, 2]);
  assert.equal(a[1].mark, null);
  await src.markets(); assert.equal(scans, 1);
  t = 2000; await src.markets(); assert.equal(scans, 2);
});

test("routes: markets, one market, OpenAPI and llms.txt, all under the per-IP limit", async () => {
  const src = { markets: async () => [summarizeMarket("A", raw(1), 100n * Q, 1)] };
  const server = createIndexerServer({ store: new SqliteStore(":memory:"), webhookSecret: "s", agentMarkets: src, publicUrl: "https://api.example", rateLimit: { windowMs: 60_000, max: 5 } });
  server.listen(0); await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await (await fetch(`${base}/agent/markets`)).json()).markets[0].id, 1);
    assert.equal((await (await fetch(`${base}/agent/markets/1`)).json()).mark.price, "100.000000");
    assert.equal((await fetch(`${base}/agent/markets/9`)).status, 404);
    assert.equal((await (await fetch(`${base}/agent/openapi.json`)).json()).openapi, "3.1.0");
    const llms = await fetch(`${base}/llms.txt`);
    assert.match(llms.headers.get("content-type"), /text\/plain/);
    assert.match(await llms.text(), /https:\/\/api\.example\/agent\/markets/);
    assert.equal((await fetch(`${base}/agent/markets`)).status, 429);
  } finally { server.close(); }
});

test("without a market source the agent routes are not there", async () => {
  const server = createIndexerServer({ store: new SqliteStore(":memory:"), webhookSecret: "s" });
  server.listen(0); await new Promise((r) => server.once("listening", r));
  try { assert.equal((await fetch(`http://127.0.0.1:${server.address().port}/agent/markets`)).status, 404); } finally { server.close(); }
  assert.ok(openApi().paths["/agent/markets"]);
  assert.match(llmsTxt(), /No call here names or returns a position/);
});

test("AG-L14: an on-chain mark carries the slot it was set at, and says when it is too old", async () => {
  const set = raw(1, { markSlot: 1_000, maxMarkAgeSlots: 50 });
  const at = (slot) => agentMark(set, null, slot, 0);
  assert.deepEqual(at(1_050), { markQ64: set.markQ64, slot: 1_000 });
  assert.deepEqual(at(1_051), { markQ64: set.markQ64, slot: 1_000, stale: true });
  assert.equal(summarizeMarket("A", set, set.markQ64, 1_000, true).mark.stale, true);
  assert.equal("stale" in summarizeMarket("A", set, set.markQ64, 1_000).mark, false);
  const src = scanningSource(async () => [{ address: "A", raw: set }], async (r) => agentMark(r, null, 2_000, 0));
  assert.deepEqual((await src.markets())[0].mark, { q64: set.markQ64.toString(), price: "100.000000", slot: 1_000, stale: true });
});

test("AG2-L5: a source that is failing is read once per ttl, not once per caller", async () => {
  let scans = 0, t = 0, down = true;
  const src = scanningSource(async () => { scans++; if (down) throw new Error("rpc down"); return []; }, async () => ({ markQ64: null, slot: 0 }), 5_000, () => t);
  for (let i = 0; i < 5; i++) await assert.rejects(src.markets(), /rpc down/);
  assert.equal(scans, 1);
  down = false; t = 5_000;
  assert.deepEqual(await src.markets(), []);
});
