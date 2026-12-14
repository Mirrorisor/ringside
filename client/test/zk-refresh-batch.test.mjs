// Cheaper positions PR 7: delegated refreshes go several to a v1 transaction, mixing users, urgent first, with per-item fallback.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { mixBatches, sendRefreshBatches, fitsV1, shuffle, batchCu, MAX_REFRESHES_PER_BATCH } from "../dist/zk/refresh-batch.js";
import { V1_MAX_CU } from "../dist/zk/v1.js";

const payer = Keypair.generate().publicKey;
const prog = Keypair.generate().publicKey;
const shared = Array.from({ length: 4 }, () => Keypair.generate().publicKey); // market, config, verifier key, clock
// ~ a refresh_delegated: the shared accounts, the position and its owner, a Groth16 proof plus public inputs
const refreshIx = (pos) => new TransactionInstruction({
  programId: prog,
  keys: [...shared, pos].map((pubkey, i) => ({ pubkey, isSigner: false, isWritable: i === shared.length })),
  data: Buffer.alloc(8 + 256 + 64),
});
let n = 0;
const item = (group, tier = 1, pyth = false) => {
  const account = new PublicKey(Buffer.alloc(32, ++n));
  return { account, group, tier, pyth, ixs: [refreshIx(account)] };
};

test("packs several refreshes per batch, each batch within the v1 limits", () => {
  const items = Array.from({ length: 21 }, (_, i) => item(`u${i}`));
  const batches = mixBatches(payer, items);
  assert.equal(batches.flat().length, 21);
  assert.ok(batches.length <= 4, `expected about 7 per batch, got ${batches.length} batches`);
  for (const b of batches) {
    assert.ok(b.length <= MAX_REFRESHES_PER_BATCH);
    assert.ok(fitsV1(payer, b));
    assert.ok(batchCu(b) <= V1_MAX_CU);
  }
});

test("on a Pyth market the price reads leave room for six", () => {
  const batches = mixBatches(payer, Array.from({ length: 12 }, (_, i) => item(`p${i}`, 1, true)));
  assert.deepEqual(batches.map((b) => b.length), [6, 6]);
});

test("never puts two positions of one owner or device in a batch", () => {
  const items = [];
  for (let u = 0; u < 4; u++) for (let k = 0; k < 5; k++) items.push(item(`owner${u}`));
  const batches = mixBatches(payer, items);
  assert.equal(batches.flat().length, 20);
  for (const b of batches) assert.equal(new Set(b.map((x) => x.group)).size, b.length);
  // one owner alone still gets every refresh, one per batch
  assert.equal(mixBatches(payer, [item("solo"), item("solo"), item("solo")]).length, 3);
});

test("urgent refreshes are packed before routine ones and never wait behind them", () => {
  const items = [item("a", 1), item("b", 0), item("c", 1), item("d", 0), item("e", 1)];
  const batches = mixBatches(payer, items);
  const tiers = batches.map((b) => b.map((x) => x.tier));
  assert.deepEqual(tiers.map((t) => new Set(t).size), tiers.map(() => 1), "a batch never mixes tiers");
  assert.equal(tiers[0][0], 0);
});

test("order within a tier comes from the random source, not upload order", () => {
  const items = Array.from({ length: 14 }, (_, i) => item(`r${i}`));
  const rev = (k) => k - 1; // a deterministic source that reverses
  const forward = mixBatches(payer, items, { rand: () => 0 }).flat().map((x) => x.group);
  const other = mixBatches(payer, items, { rand: rev }).flat().map((x) => x.group);
  assert.notDeepEqual(forward, other);
  assert.deepEqual([...shuffle([1, 2, 3, 4])].sort(), [1, 2, 3, 4]);
});

const deps = (o = {}) => {
  const log = { batches: [], alone: [], done: [] };
  return {
    log,
    d: {
      simulate: async (ixs) => (o.failIf?.(ixs) ? { err: "stale proof" } : null),
      send: async (ixs, cu) => { if (o.unsupported) throw new Error("v1 unsupported"); log.batches.push({ size: ixs.length, cu }); },
      sendOne: async (it) => { if (o.failOne?.(it)) throw new Error("stale"); log.alone.push(it.group); },
      unsupported: (e) => /unsupported/.test(String(e?.message ?? e)),
      done: (it, err) => log.done.push([it.group, err ? "err" : "ok"]),
    },
  };
};

test("sends each clean batch as one transaction", async () => {
  const batches = mixBatches(payer, Array.from({ length: 14 }, (_, i) => item(`s${i}`)));
  const { d, log } = deps();
  const r = await sendRefreshBatches(batches, d);
  assert.deepEqual(r, { batched: 14, alone: 0 });
  assert.equal(log.batches.length, 2);
  assert.ok(log.done.every(([, s]) => s === "ok"));
});

test("a batch with one stale proof falls back to one at a time, so the others still refresh", async () => {
  const its = Array.from({ length: 5 }, (_, i) => item(`f${i}`));
  const badData = its[2].ixs[0];
  const { d, log } = deps({ failIf: (ixs) => ixs.includes(badData), failOne: (it) => it === its[2] });
  const r = await sendRefreshBatches(mixBatches(payer, its), d);
  assert.deepEqual(r, { batched: 0, alone: 5 });
  assert.equal(log.done.filter(([, s]) => s === "ok").length, 4);
  assert.deepEqual(log.done.find(([g]) => g === "f2"), ["f2", "err"]);
});

test("a cluster that refuses v1 sends the rest of the pass one at a time", async () => {
  const batches = mixBatches(payer, Array.from({ length: 14 }, (_, i) => item(`v${i}`)));
  const { d, log } = deps({ unsupported: true });
  const r = await sendRefreshBatches(batches, d);
  assert.deepEqual(r, { batched: 0, alone: 14 });
  assert.equal(log.alone.length, 14);
});
