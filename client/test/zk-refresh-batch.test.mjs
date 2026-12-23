// Delegated refreshes several to a v1 transaction (a library; nothing calls it yet): users mixed, urgent ones alone and first, one bad one never costs
// the others.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { mixBatches, sendRefreshBatches, fitsRefreshBatch, shuffle, refreshLimits, MAX_REFRESHES_PER_BATCH } from "../dist/zk/refresh-batch.js";
import { V1Failed, V1Refused, V1_MAX_CU } from "../dist/zk/v1.js";
import { ZK_CU_LIMITS } from "../dist/zk/program.js";

const signer = Keypair.generate().publicKey;
const prog = Keypair.generate().publicKey;
const shared = Array.from({ length: 4 }, () => Keypair.generate().publicKey);
// about a refresh_delegated: the shared accounts, the position, a proof and public inputs
const refreshIx = (pos) => new TransactionInstruction({ programId: prog, keys: [...shared, pos].map((pubkey, i) => ({ pubkey, isSigner: false, isWritable: i === shared.length })), data: Buffer.alloc(8 + 256 + 64) });
let n = 0;
const item = (group, o = {}) => {
  const account = new PublicKey(Buffer.alloc(32, ++n));
  return { account, group, signer, tier: 1, priceKind: "authority", outdated: false, ixs: [refreshIx(account)], ...o };
};
const many = (count, o) => Array.from({ length: count }, (_, i) => item(`g${++n}-${i}`, o));

test("packs several refreshes per batch, within the v1 limits and the measured compute limit", () => {
  const batches = mixBatches(many(21));
  assert.equal(batches.flat().length, 21);
  assert.deepEqual(batches.map((b) => b.length).sort(), [7, 7, 7]);
  for (const b of batches) {
    assert.ok(b.length <= MAX_REFRESHES_PER_BATCH && fitsRefreshBatch(b));
    assert.equal(refreshLimits(b).computeUnitLimit, b.length * ZK_CU_LIMITS.refreshDelegated);
    assert.ok(refreshLimits(b).computeUnitLimit <= V1_MAX_CU);
  }
});

test("urgent, outdated and unmeasured-price items go alone, urgent first", () => {
  const urgent = item("u", { tier: 0 }), stale = item("s", { outdated: true }), perps = item("p", { priceKind: "perps" }), unknown = item("k", { priceKind: undefined });
  const batches = mixBatches([...many(3), stale, perps, unknown, urgent]);
  assert.equal(batches[0][0], urgent);
  for (const it of [urgent, stale, perps, unknown]) assert.equal(batches.find((b) => b.includes(it)).length, 1);
  assert.equal(batches.flat().length, 7);
});

test("a batch never holds two of one group or two refresher keys, and no position appears twice", () => {
  const items = [];
  for (let u = 0; u < 4; u++) for (let k = 0; k < 5; k++) items.push(item(`owner${u}`));
  const other = Keypair.generate().publicKey;
  items.push(...many(3, { signer: other }));
  const batches = mixBatches([...items, items[0]]);
  assert.equal(batches.flat().length, 23);
  for (const b of batches) {
    assert.equal(new Set(b.map((x) => x.group)).size, b.length);
    assert.equal(new Set(b.map((x) => x.signer.toBase58())).size, 1);
  }
  assert.equal(mixBatches([item("solo"), item("solo"), item("solo")]).length, 3);
});

test("which positions share a batch comes from the random source, not upload order", () => {
  const items = many(14);
  const groups = (rand) => mixBatches(items, { rand }).flat().map((x) => x.group);
  assert.notDeepEqual(groups(() => 0), groups((k) => k - 1));
  assert.deepEqual([...shuffle([1, 2, 3, 4])].sort(), [1, 2, 3, 4]);
});

function deps(o = {}) {
  const log = [], done = [];
  return {
    log, done,
    d: {
      send: async (b) => { log.push(["batch", b.length]); const e = o.batch?.(b); if (e) throw e; },
      sendOne: async (it) => { log.push(["one", it.group]); if (o.failOne?.(it)) throw new Error("stale"); },
      done: (it, err) => done.push([it, err ? "err" : "ok"]),
    },
  };
}

test("sends each clean batch as one transaction", async () => {
  const { d, log, done } = deps();
  assert.deepEqual(await sendRefreshBatches(mixBatches(many(14)), d), { batched: 14, alone: 0 });
  assert.deepEqual(log, [["batch", 7], ["batch", 7]]);
  assert.ok(done.every(([, s]) => s === "ok"));
});

test("a failed batch is sent one by one, after the batches not tried yet", async () => {
  const items = many(14);
  const batches = mixBatches(items);
  const bad = batches[0][2];
  const { d, log, done } = deps({ batch: (b) => (b.includes(bad) ? new V1Failed("stale proof") : null), failOne: (it) => it === bad });
  assert.deepEqual(await sendRefreshBatches(batches, d), { batched: 7, alone: 7 });
  assert.deepEqual(log.slice(0, 2).map((x) => x[0]), ["batch", "batch"]);
  assert.equal(done.length, 14);
  assert.deepEqual(done.filter(([, s]) => s === "err").map(([it]) => it), [bad]);
});

test("a cluster that refuses v1 gets the rest one at a time", async () => {
  const { d, log, done } = deps({ batch: () => new V1Refused("refused") });
  assert.deepEqual(await sendRefreshBatches(mixBatches(many(14)), d), { batched: 0, alone: 14 });
  assert.equal(log.filter((x) => x[0] === "batch").length, 1);
  assert.ok(done.length === 14 && done.every(([, s]) => s === "ok"));
});

test("an unknown outcome is not sent again", async () => {
  const { d, log, done } = deps({ batch: () => new Error("fetch failed") });
  assert.deepEqual(await sendRefreshBatches(mixBatches(many(7)), d), { batched: 0, alone: 0 });
  assert.equal(log.length, 1);
  assert.ok(done.length === 7 && done.every(([, s]) => s === "err"));
});
