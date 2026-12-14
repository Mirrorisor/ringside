// Cheaper positions PR 6: the keeper on v1 transactions, about 29 fills each, with a legacy fallback when the cluster refuses v1.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { packActions, packActionsV1, runV1WithFallback, v1SizeBound, keeperV1Options, MAX_TX_BYTES } from "../dist/zk/keeper.js";
import { buildV1, isV1Unsupported } from "../dist/zk/v1.js";

const signer = Keypair.generate();
const payer = signer.publicKey;
const prog = Keypair.generate().publicKey, market = Keypair.generate().publicKey, vault = Keypair.generate().publicKey, keeperUsdc = Keypair.generate().publicKey;
// A fill_open as the keeper sends it: shared market, vault, program and keeper accounts, plus the position and its owner's USDC account.
const fill = (i) => ({ action: { kind: "fillOpen", account: new PublicKey(Buffer.alloc(32, i)) }, ixs: [new TransactionInstruction({ programId: prog, keys: [market, vault, keeperUsdc, new PublicKey(Buffer.alloc(32, i)), Keypair.generate().publicKey].map((pubkey) => ({ pubkey, isSigner: false, isWritable: true })), data: Buffer.alloc(8) })] });

test("v1 packs about 29 fills a transaction where legacy packs about 11", () => {
  const items = Array.from({ length: 60 }, (_, i) => fill(i + 1));
  const legacy = packActions(payer, items);
  const v1 = packActionsV1(payer, items, false);
  assert.ok(legacy[0].length >= 9 && legacy[0].length <= 13, `legacy ${legacy[0].length}`);
  assert.ok(v1[0].length >= 27 && v1[0].length <= 31, `v1 ${v1[0].length}`);
  assert.equal(v1.flat().length, 60);
});

test("the size bound is never below the real v1 transaction", async () => {
  const items = packActionsV1(payer, Array.from({ length: 40 }, (_, i) => fill(i + 1)), false)[0];
  const ixs = items.flatMap((x) => x.ixs);
  const real = Buffer.from(await buildV1(ixs, [signer], { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 }, { computeUnitLimit: 1_400_000, loadedAccountsDataSizeLimit: 1 << 21, priorityFeeLamports: 1n }), "base64").length;
  assert.ok(v1SizeBound(payer, ixs) >= real, `bound ${v1SizeBound(payer, ixs)} < real ${real}`);
});

test("on a Pyth market the price reads count toward the compute cap", () => {
  // A forfeit carries its observation: two instructions, so two price reads (25,000 each, inferred) on top of 27,000.
  const forfeit = (i) => { const f = fill(i); return { action: { ...f.action, kind: "forfeit" }, ixs: [f.ixs[0], f.ixs[0]] }; };
  const items = Array.from({ length: 60 }, (_, i) => forfeit(i + 1));
  const pyth = packActionsV1(payer, items, true)[0].length;
  assert.ok(pyth * 77_000 <= 1_400_000, `${pyth} forfeits`);
  assert.ok(pyth < packActionsV1(payer, items, false)[0].length);
});

const deps = (log, { refuse = false } = {}) => ({
  pack: (xs) => [xs],
  simulate: async () => (refuse ? new Error("sendTransaction: unsupported transaction version") : null),
  send: async (ixs) => { if (refuse) throw new Error("sendTransaction: unsupported transaction version"); log.push(ixs.length); },
  concurrency: 2,
  done: () => {},
  unsupported: isV1Unsupported,
});

test("a cluster that refuses v1 gets the same actions as legacy, each reported once", async () => {
  const items = Array.from({ length: 30 }, (_, i) => fill(i + 1));
  const v1Sent = [], legacySent = [], done = [];
  const v1 = { ...deps(v1Sent, { refuse: true }), pack: (xs) => packActionsV1(payer, xs, false), done: (a, e) => done.push([a, e]) };
  const legacy = { ...deps(legacySent), pack: (xs) => packActions(payer, xs), done: (a, e) => done.push([a, e]) };
  await runV1WithFallback(items, v1, legacy);
  assert.equal(v1Sent.length, 0);
  assert.equal(legacySent.reduce((a, b) => a + b, 0), 30);
  assert.ok(legacySent.every((n) => n <= 13));
  assert.equal(done.length, 30);
  assert.ok(done.every(([, e]) => e === null));
});

test("v1 is off unless asked for, and the fee is checked", () => {
  assert.equal(keeperV1Options({}, {}, "http://x"), undefined);
  assert.deepEqual(keeperV1Options({ v1: true }, {}, "http://x"), { rpcUrl: "http://x" });
  assert.deepEqual(keeperV1Options({}, { ZK_KEEPER_V1: "1", ZK_KEEPER_PRIORITY_LAMPORTS: "5000" }, "http://x"), { rpcUrl: "http://x", priorityFeeLamports: 5000n });
  assert.throws(() => keeperV1Options({ v1: true }, { ZK_KEEPER_PRIORITY_LAMPORTS: "2000000" }, "http://x"));
  assert.ok(MAX_TX_BYTES === 1232);
});
