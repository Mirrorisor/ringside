// Cheaper positions PR 3: the keeper packs proofless actions into legacy transactions, simulates first and drops only what fails alone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { packActions, runBatched, MAX_TX_BYTES, legacyTxSize } from "../dist/zk/keeper.js";

const payer = Keypair.generate().publicKey;
const prog = Keypair.generate().publicKey;
// ~ a fill: a handful of accounts and a short payload
const ix = (n = 6) => new TransactionInstruction({ programId: prog, keys: Array.from({ length: n }, () => ({ pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: true })), data: Buffer.alloc(8) });
const item = (kind, name) => ({ action: { kind, account: name ? new PublicKey(Buffer.alloc(32, name)) : undefined }, ixs: [ix()] });

test("packs several actions per transaction, every batch within the size limit", () => {
  const items = Array.from({ length: 20 }, (_, i) => item("fillOpen", i + 1));
  const packs = packActions(payer, items);
  assert.ok(packs.length < items.length, `expected batching, got ${packs.length} transactions`);
  assert.equal(packs.flat().length, items.length);
  for (const p of packs) assert.ok(legacyTxSize(payer, p.flatMap((x) => x.ixs)) <= MAX_TX_BYTES);
});

test("fills of pending closes go ahead of observations and forfeits in a batch", () => {
  const packs = packActions(payer, [item("forfeit", 1), item("observe", 2), item("fillClose", 3), item("sweep", 4)]);
  assert.deepEqual(packs.flat().map((x) => x.action.kind), ["fillClose", "forfeit", "observe", "sweep"]);
});

const fake = (failAlone) => {
  const sent = [], done = new Map();
  const bad = (ixs) => ixs.some((i) => failAlone.has(i));
  return {
    sent, done,
    deps: {
      pack: (xs) => packActions(payer, xs),
      simulate: async (ixs) => (bad(ixs) ? new Error("sim") : null),
      send: async (ixs) => { if (bad(ixs)) throw new Error("send"); sent.push(ixs.length); },
      concurrency: 2,
      done: (a, e) => done.set(a.account.toBase58(), e === null ? "ok" : "fail"),
    },
  };
};

test("a failing action is dropped and never takes a fill that would succeed with it", async () => {
  const items = Array.from({ length: 6 }, (_, i) => item("fillOpen", i + 1));
  const f = fake(new Set([items[2].ixs[0]]));
  await runBatched(items, f.deps);
  const res = items.map((x) => f.done.get(x.action.account.toBase58()));
  assert.deepEqual(res, ["ok", "ok", "fail", "ok", "ok", "ok"]);
  assert.equal(f.sent.reduce((a, b) => a + b, 0), 5);
  assert.ok(f.sent.length < 5, "survivors are sent batched, not one each");
});

test("a send that fails after a clean simulation falls back to one transaction per action", async () => {
  const items = [item("fillClose", 1), item("observe", 2)];
  let first = true;
  const f = fake(new Set());
  const send = f.deps.send;
  f.deps.send = async (ixs) => { if (first && ixs.length > 1) { first = false; throw new Error("blockhash expired"); } return send(ixs); };
  await runBatched(items, f.deps);
  assert.deepEqual([...f.done.values()], ["ok", "ok"]);
  assert.deepEqual(f.sent, [1, 1]);
});

test("every action is reported exactly once", async () => {
  const items = Array.from({ length: 30 }, (_, i) => item(i % 2 ? "observe" : "fillOpen", i + 1));
  const f = fake(new Set([items[0].ixs[0], items[17].ixs[0]]));
  let calls = 0;
  const done = f.deps.done;
  f.deps.done = (a, e) => { calls++; done(a, e); };
  await runBatched(items, f.deps);
  assert.equal(calls, 30);
  assert.equal([...f.done.values()].filter((v) => v === "fail").length, 2);
});
