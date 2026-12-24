// The keeper's batches as v1 transactions (ZK_KEEPER_V1=1, off by default). The real pass runs against a fake connection and a fake v1 RPC.
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, SendTransactionError } from "@solana/web3.js";
import { getCompiledTransactionMessageDecoder, getTransactionDecoder, decompileTransactionMessage } from "@solana/kit";
import { runPass, KeeperMemory, MAX_TX_BYTES } from "../dist/zk/keeper.js";
import { keeperV1Options, V1_MAX_ACTIONS_PER_TX, MAX_ACTIONS_PER_TX } from "../dist/zk/keeper-batch.js";
import { lateOpenFromHistory } from "../dist/zk/page/lateopen.js";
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

/** One keeper pass with v1 on. `v1Send(msg, names)` answers the v1 sendTransaction: undefined accepts, an object is the RPC error. */
async function pass(accounts, o = {}) {
  const signer = Keypair.generate();
  const legacy = [], v1 = [], landed = [], logs = [];
  const bad = o.bad ?? new Set();
  const namesOf = (keys) => accounts.filter((a) => keys.includes(a.address.toBase58())).map((a) => a.address.toBase58());
  const conn = {
    async sendTransaction(tx) {
      tx.recentBlockhash = "11111111111111111111111111111111"; tx.lastValidBlockHeight = 1; tx.feePayer = signer.publicKey;
      const keys = tx.instructions.flatMap((i) => i.keys.map((k) => k.pubkey.toBase58()));
      legacy.push({ names: namesOf(keys), bytes: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length });
      if (keys.some((k) => bad.has(k))) throw new SendTransactionError({ action: "simulate", signature: "", transactionMessage: "bad", logs: [] });
      return `sig${legacy.length - 1}`;
    },
    async confirmTransaction(s) { landed.push(...legacy[Number((s.signature ?? s).slice(3))].names); return { value: { err: null } }; },
  };
  const fetch = async (_url, init) => {
    const { method, params } = JSON.parse(init.body);
    const json = async () => {
      if (method === "getLatestBlockhash") return { result: { value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 100 } } };
      if (method === "getSignatureStatuses") return { result: { value: [{ err: null, confirmationStatus: "confirmed" }] } };
      if (method !== "sendTransaction") return { result: 50 };
      const bytes = Buffer.from(params[0], "base64");
      const msg = decompileTransactionMessage(getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(bytes).messageBytes));
      const keys = msg.instructions.flatMap((i) => (i.accounts ?? []).map((a) => a.address));
      const names = namesOf(keys);
      v1.push({ names, bytes: bytes.length, config: msg.config });
      const error = o.v1Send?.(keys);
      if (error === "drop") throw new Error("fetch failed");
      if (error) return { error };
      landed.push(...names);
      return { result: `v1sig${v1.length}` };
    };
    return { json };
  };
  const program = zkProgram({ connection: conn }, programId, idl);
  const market = { id: 1, authority: key(), usdcMint: key(), priceSource: { kind: "authority" }, maxMarkAgeSlots: 150, fillDelaySlots: 2, openWindowSlots: 100,
    ratePerHour: 0n, lastFundingTs: 1_000_000, markQ64: 100n * Q, markSlot: 9_990 };
  const scan = { slot: 10_000, now: 1_000_100, markets: new Map([[1, market]]), accounts: new Map([[1, accounts]]), exts: new Map([[1, ext]]), missing: [] };
  const memory = o.memory ?? new KeeperMemory();
  const res = (await runPass(conn, program, scan, signer, { log: (m) => logs.push(m), maxActions: 60, memory, batch: "batch" in o ? o.batch : true, v1: o.off ? undefined : { rpcUrl: "http://rpc", fetch, pollMs: 0 } })).get(1);
  return { res, legacy, v1, landed, logs, memory };
}
const once = (landed, n) => { assert.equal(landed.length, n); assert.equal(new Set(landed).size, n, "nothing lands twice"); };
const id = (a) => a.address.toBase58();
const fills = (n) => Array.from({ length: n }, pending);

test("v1 is off unless ZK_KEEPER_V1=1", () => {
  assert.equal(keeperV1Options({}, "http://x"), undefined);
  assert.equal(keeperV1Options({ ZK_KEEPER_V1: "0" }, "http://x"), undefined);
  assert.deepEqual(keeperV1Options({ ZK_KEEPER_V1: "1" }, "http://x"), { rpcUrl: "http://x" });
});

test("batches go as v1: more fills each, both limits set, no priority fee, every fill once", async () => {
  const r = await pass(fills(30));
  assert.equal(r.res.sent, 30);
  assert.equal(r.legacy.length, 0);
  assert.ok(r.v1.length <= 3, `${r.v1.length} transactions`);
  for (const s of r.v1) {
    assert.ok(s.names.length <= V1_MAX_ACTIONS_PER_TX && V1_MAX_ACTIONS_PER_TX > MAX_ACTIONS_PER_TX);
    assert.ok(s.bytes <= 4096);
    assert.ok(s.config.computeUnitLimit >= s.names.length * 33_605 && s.config.computeUnitLimit <= 1_400_000);
    assert.ok(s.config.loadedAccountsDataSizeLimit > 0);
    assert.equal(s.config.priorityFeeLamports, undefined);
  }
  once(r.landed, 30);
});

test("an action that is alone, and liquidation work, stay legacy", async () => {
  const out = position("Open", { lo: 200n * Q, hi: 300n * Q });
  const r = await pass([out, pending()]);
  assert.equal(r.v1.length, 0);
  assert.deepEqual(r.legacy.map((s) => s.names.length), [1, 1]);
});

test("a cluster that refuses v1 gets the same fills as legacy batches, once each, and is not asked again", async () => {
  const refuse = () => ({ code: -32602, message: "failed to deserialize" });
  const r = await pass(fills(30), { v1Send: refuse });
  assert.equal(r.res.sent, 30);
  assert.equal(r.res.failed, 0);
  once(r.landed, 30);
  assert.ok(r.legacy.every((s) => s.bytes <= MAX_TX_BYTES && s.names.length <= MAX_ACTIONS_PER_TX));
  assert.equal(r.memory.v1Off, true);
  assert.equal(r.memory.solo.size, 0, "no fill was at fault");
  const next = await pass(fills(10), { v1Send: refuse, memory: r.memory });
  assert.equal(next.v1.length, 0);
  assert.equal(next.res.sent, 10);
});

test("one bad fill in a v1 batch: the others are sent alone as legacy and land once; v1 stays on", async () => {
  const accounts = fills(10);
  const bad = new Set([id(accounts[3])]);
  const r = await pass(accounts, { bad, v1Send: (keys) => (keys.some((k) => bad.has(k)) ? { code: -32002, message: "simulation failed", data: { err: { InstructionError: [3, { Custom: 6001 }] } } } : undefined) });
  assert.equal(r.res.sent, 9);
  assert.equal(r.res.failed, 1);
  once(r.landed, 9);
  assert.ok(r.legacy.every((s) => s.names.length === 1));
  assert.ok(!r.memory.v1Off);
});

test("a v1 send whose outcome is unknown is not sent again, in either format", async () => {
  const r = await pass(fills(6), { v1Send: () => "drop" });
  assert.equal(r.v1.length, 1);
  assert.equal(r.legacy.length, 0);
  assert.equal(r.res.failed, 6);
});

test("switching batching off switches v1 off with it", async () => {
  const r = await pass(fills(4), { batch: false });
  assert.equal(r.v1.length, 0);
  assert.equal(r.legacy.length, 4);
});

test("the page can read the history of an account whose fill was a v1 transaction", async () => {
  const asked = [];
  const conn = {
    getSignaturesForAddress: async () => [{ signature: "s", err: null }],
    getTransaction: async (_s, cfg) => { asked.push(cfg.maxSupportedTransactionVersion); return null; },
  };
  await lateOpenFromHistory(conn, Keypair.generate().publicKey);
  assert.deepEqual(asked, [1]);
});

test("the late-open answer of an account is read from its own transactions only, not an earlier account's at the address", async () => {
  const account = Keypair.generate().publicKey;
  const line = Buffer.concat([Buffer.from([234, 72, 63, 207, 97, 11, 56, 245]), account.toBuffer(), Buffer.from([1]), Buffer.alloc(16)]).toString("base64");
  const conn = {
    getSignaturesForAddress: async () => [{ signature: "s", slot: 90, err: null }],
    getTransaction: async () => ({ meta: { logMessages: [`Program data: ${line}`] } }),
  };
  assert.equal(await lateOpenFromHistory(conn, account, 100n), null, "older than this account");
  assert.equal(await lateOpenFromHistory(conn, account, 80n), true);
  assert.equal(await lateOpenFromHistory(conn, account, 100n), null, "the answer kept for slot 80 is not this account's");
});

test("CH-L-3: after an unknown v1 outcome those fills go alone, as legacy, on the next pass; v1 stays on", async () => {
  const accounts = fills(4);
  const first = await pass(accounts, { v1Send: () => "drop" });
  assert.ok(!first.memory.v1Off);
  const next = await pass(accounts, { v1Send: () => "drop", memory: first.memory });
  assert.equal(next.v1.length, 0);
  assert.deepEqual(next.legacy.map((s) => s.names.length), [1, 1, 1, 1]);
  assert.equal(next.res.sent, 4);
});
