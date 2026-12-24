// The keeper puts due fills and sweeps several to a transaction (cheaper positions). The real pass runs against a fake connection.
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, SendTransactionError, ComputeBudgetProgram } from "@solana/web3.js";
import { runPass, accountView, KeeperBackoff, KeeperMemory, MAX_TX_BYTES } from "../dist/zk/keeper.js";
import { batchable, MAX_ACTIONS_PER_TX, keeperBatchOn } from "../dist/zk/keeper-batch.js";
import { zkProgram, accountPda, marketPda } from "../dist/zk/program.js";

const idl = JSON.parse(readFileSync(new URL("../../target/idl/ringside_zk_perps.json", import.meta.url)));
const programId = new PublicKey(idl.address);
const Q = 1n << 64n;
const key = () => Keypair.generate().publicKey;

const at = (owner) => ({ owner, accountId: 1n, address: accountPda(programId, marketPda(programId, 1), owner, 1n) });
const position = (status, o = {}) => ({
  ...at(key()), status, requestSlot: 9_900, graceSlots: 300, outOfRangeSince: 0, oorPriceSlot: 0,
  rangeExpiry: 2_000_000, lo: 90n * Q, hi: 110n * Q, closedTs: 0, claimWindowSecs: 1000, settleWindowSecs: 500, ...o,
});
const pending = () => position("PendingOpen");
const done = () => position("Closed", { closedTs: 1 });
const ext = (() => {
  const marks = Array.from({ length: 64 }, () => ({ slot: 0, q64: 0n }));
  marks[0] = { slot: 8_950, q64: 100n * Q }; marks[1] = { slot: 9_950, q64: 100n * Q };
  return { initSlot: 0, markSeq: 2, marks, insLent: 0n, sweepAmount: 0n, sweepEta: 0 };
})();

/** A keeper pass over one market, with a chain that rejects any transaction naming a `bad` account. */
async function pass(accounts, o = {}) {
  const signer = Keypair.generate();
  const sent = [], landed = [], logs = [];
  const bad = o.bad ?? new Set();
  const names = (tx) => accounts.filter((a) => tx.instructions.some((i) => i.keys.some((k) => k.pubkey.equals(a.address)))).map((a) => a.address.toBase58());
  const conn = {
    async sendTransaction(tx) {
      tx.recentBlockhash = "11111111111111111111111111111111"; tx.lastValidBlockHeight = 1; tx.feePayer = signer.publicKey;
      sent.push({ names: names(tx), tx, bytes: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length });
      if (tx.instructions.some((i) => i.keys.some((k) => bad.has(k.pubkey.toBase58())))) throw new SendTransactionError({ action: "simulate", signature: "", transactionMessage: 'InstructionError: {"Custom":6001}', logs: [] });
      return `sig${sent.length - 1}`;
    },
    async confirmTransaction(s) {
      if (o.confirmThrows) throw new Error("Transaction was not confirmed in 30.00 seconds. It is unknown if it succeeded or failed.");
      landed.push(...sent[Number((s.signature ?? s).slice(3))].names);
      return { value: { err: null } };
    },
  };
  const program = zkProgram({ connection: conn }, programId, idl);
  const market = {
    id: 1, authority: key(), usdcMint: key(), priceSource: o.priceSource ?? { kind: "authority" }, maxMarkAgeSlots: 150, fillDelaySlots: 2, openWindowSlots: 100,
    ratePerHour: 0n, lastFundingTs: 1_000_000, markQ64: 100n * Q, markSlot: 9_990, ...o.market,
  };
  const scan = { slot: 10_000, now: 1_000_100, markets: new Map([[1, market]]), accounts: new Map([[1, accounts]]), exts: new Map([[1, ext]]), missing: [] };
  const res = (await runPass(conn, program, scan, signer, { log: (m) => logs.push(m), maxActions: 60, batch: "batch" in o ? o.batch : true, memory: o.memory, backoff: o.backoff, pyth: o.pyth })).get(1);
  return { res, sent, landed, logs };
}
const count = (xs) => xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map());
const id = (a) => a.address.toBase58();

test("due fills share transactions, each within the size limit, and every one is sent once", async () => {
  const accounts = Array.from({ length: 20 }, pending);
  const r = await pass(accounts);
  assert.equal(r.res.sent, 20);
  assert.ok(r.sent.length <= 4, `${r.sent.length} transactions`);
  for (const s of r.sent) {
    assert.ok(s.bytes <= MAX_TX_BYTES);
    assert.ok(s.names.length <= MAX_ACTIONS_PER_TX);
    assert.ok(!s.tx.instructions.some((i) => i.programId.equals(ComputeBudgetProgram.programId)));
  }
  assert.deepEqual([...count(r.landed).values()], Array(20).fill(1));
});

test("one bad fill never fails the others: its batch is split, it is reported once, and it goes alone from then on", async () => {
  const accounts = Array.from({ length: 12 }, pending);
  const bad = new Set([id(accounts[2])]);
  const memory = new KeeperMemory();
  const r = await pass(accounts, { bad, memory });
  assert.equal(r.res.sent, 11);
  assert.equal(r.res.failed, 1);
  assert.equal(count(r.landed).size, 11);
  assert.ok([...count(r.landed).values()].every((v) => v === 1), "nothing lands twice");
  // batches not tried yet go before the split ones are retried
  const firstSingle = r.sent.findIndex((s) => s.names.length === 1);
  assert.ok(r.sent.slice(firstSingle).every((s) => s.names.length === 1));
  const again = await pass(accounts, { bad, memory });
  assert.deepEqual(again.sent.filter((s) => s.names.includes(id(accounts[2]))).map((s) => s.names.length), [1]);
});

test("a send whose outcome is unknown is not sent again", async () => {
  const accounts = Array.from({ length: 6 }, pending);
  const r = await pass(accounts, { confirmThrows: true });
  assert.equal(r.sent.length, 1);
  assert.equal(r.res.failed, 6);
});

test("liquidation work is never put in a batch and keeps its place ahead of the fills", async () => {
  const out = () => position("Open", { lo: 200n * Q, hi: 300n * Q });
  const accounts = [pending(), out(), pending(), out(), done()];
  const r = await pass(accounts, { market: {} });
  const observed = [id(accounts[1]), id(accounts[3])];
  assert.deepEqual(r.sent.slice(0, 2).map((s) => s.names), [[observed[0]], [observed[1]]]);
  for (const s of r.sent) if (s.names.some((x) => observed.includes(x))) assert.equal(s.names.length, 1);
  assert.equal(r.res.sent, 5);
});

test("an outdated position is never put in a batch", async () => {
  const stale = [position("Closed", { closedTs: 1, outdated: true }), position("PendingOpen", { outdated: true })];
  const market = { priceSource: { kind: "authority" } };
  for (const a of stale) {
    for (const kind of ["sweep", "fillOpen", "fillClose"]) assert.equal(batchable({ kind, account: a.address }, market, a), false);
  }
  const accounts = [pending(), pending(), ...stale];
  const r = await pass(accounts);
  for (const s of r.sent) if (s.names.some((x) => stale.map(id).includes(x))) assert.equal(s.names.length, 1);
});

test("only kinds that need nothing fetched are batched", () => {
  const a = pending();
  const authority = { priceSource: { kind: "authority" } }, pyth = { priceSource: { kind: "pyth" } };
  for (const kind of ["forfeit", "observe", "defend", "crank", "repay", "resolveStuck", "refundOutdated"]) assert.equal(batchable({ kind, account: a.address }, authority, a), false, kind);
  for (const kind of ["fillOpen", "fillClose"]) {
    assert.equal(batchable({ kind, account: a.address }, authority, a), true);
    assert.equal(batchable({ kind, account: a.address }, pyth, a), false, "a Pyth fill may have to fetch and post its price first");
  }
  assert.equal(batchable({ kind: "sweep", account: a.address }, pyth, a), true);
});

test("batching is off unless asked for, by the caller and by the environment", async () => {
  for (const batch of [false, undefined]) {
    const r = await pass(Array.from({ length: 5 }, pending), { batch });
    assert.deepEqual(r.sent.map((s) => s.names.length), [1, 1, 1, 1, 1], `batch: ${batch}`);
  }
  assert.equal(keeperBatchOn({}), false);
  assert.equal(keeperBatchOn({ ZK_KEEPER_BATCH: "0" }), false);
  assert.equal(keeperBatchOn({ ZK_KEEPER_BATCH: "true" }), false);
  assert.equal(keeperBatchOn({ ZK_KEEPER_BATCH: "1" }), true);
});

test("CH-L-4: a sweep never shares a transaction with a fill, which has a deadline", async () => {
  const swept = [done(), done()];
  const accounts = [pending(), swept[0], pending(), swept[1], pending()];
  const bad = new Set([id(swept[0])]);
  const r = await pass(accounts, { bad });
  const sweeps = swept.map(id);
  for (const s of r.sent) assert.ok(s.names.every((x) => sweeps.includes(x)) || !s.names.some((x) => sweeps.includes(x)), "mixed batch");
  const fills = accounts.filter((a) => !swept.includes(a)).map(id);
  assert.deepEqual(r.sent.filter((s) => s.names.some((x) => fills.includes(x))).map((s) => s.names.length), [3], "a bad sweep costs the fills nothing");
  assert.equal(r.res.sent, 4);
});

test("what the keeper remembers of an account is not carried to a later account at the same address", async () => {
  const memory = new KeeperMemory(), backoff = new KeeperBackoff();
  const first = { ...pending(), createdSlot: 9_000 };
  const bad = new Set([id(first)]);
  for (let i = 0; i < 3; i++) { backoff.beginPass(); assert.equal((await pass([first], { bad, memory, backoff })).res.failed, 1); }
  backoff.beginPass();
  assert.equal((await pass([first], { bad, memory, backoff })).sent.length, 0, "the same account stays backed off");
  memory.alerted.set(`1:${id(first)}`, 1_000_100);
  memory.solo.add(`1:${id(first)}`);
  backoff.beginPass();
  const later = await pass([{ ...first, createdSlot: 9_800 }], { memory, backoff });
  assert.equal(later.res.sent, 1, "the later account is tried at once");
  assert.ok(!memory.alerted.has(`1:${id(first)}`) && !memory.solo.has(`1:${id(first)}`));
});

test("an account view carries the slot the account was created in", () => {
  const big = (x) => ({ toString: () => String(x) });
  const raw = { accountId: big(1), status: { open: {} }, requestSlot: big(1), graceSlots: big(1), outOfRangeSince: big(0), oorPriceSlot: big(0), rangeExpiry: big(0), lo: big(0), hi: big(0), closedTs: big(0), claimWindowSecs: 0, settleWindowSecs: 0, createdSlot: big(77), proofVersion: 0, keysFingerprint: [0, 0, 0, 0, 0, 0, 0, 0] };
  assert.equal(accountView(key(), raw).createdSlot, 77);
});
