// v1 transactions (SIMD-0385): both limits always set, and every send outcome classified so nothing is ever sent twice.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, TransactionInstruction, ComputeBudgetProgram } from "@solana/web3.js";
import { getTransactionDecoder, getCompiledTransactionMessageDecoder, decompileTransactionMessage } from "@solana/kit";
import { buildV1, sendV1, checkV1Limits, v1SizeBound, v1AccountCount, V1Refused, V1Failed, V1_MAX_BYTES, V1_DEFAULT_LOADED_BYTES } from "../dist/zk/v1.js";

const signer = Keypair.generate();
const prog = Keypair.generate().publicKey;
const ix = (n = 6) => new TransactionInstruction({ programId: prog, keys: Array.from({ length: n }, () => ({ pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: true })), data: Buffer.alloc(8) });
const bh = { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 100 };
const limits = { computeUnitLimit: 400_000, loadedAccountsDataSizeLimit: 2 * 1024 * 1024, priorityFeeLamports: 5_000n };

const decode = (b64) => {
  const tx = getTransactionDecoder().decode(Buffer.from(b64, "base64"));
  return decompileTransactionMessage(getCompiledTransactionMessageDecoder().decode(tx.messageBytes));
};

test("a v1 transaction carries its compute limit, loaded-data limit and fee in the message", async () => {
  const msg = decode(await buildV1([ComputeBudgetProgram.setComputeUnitLimit({ units: 1 }), ix()], [signer], bh, limits));
  assert.equal(msg.version, 1);
  assert.deepEqual(msg.config, { computeUnitLimit: 400_000, loadedAccountsDataSizeLimit: 2 * 1024 * 1024, priorityFeeLamports: 5_000n });
  assert.equal(msg.instructions.length, 1, "compute budget instructions are left out of v1");
});

test("a v1 transaction without either limit is refused (it would budget zero and fail)", async () => {
  await assert.rejects(buildV1([ix()], [signer], bh, { loadedAccountsDataSizeLimit: 1024 }), /compute unit limit/);
  await assert.rejects(buildV1([ix()], [signer], bh, { computeUnitLimit: 200_000 }), /loaded account data/);
  assert.throws(() => checkV1Limits({ ...limits, priorityFeeLamports: 10n ** 9n }), /fee/);
  assert.ok(V1_DEFAULT_LOADED_BYTES >= 16 * 1024 * 1024, "room for a program data account of twice the program's size and more");
});

test("v1 holds more than a legacy transaction but refuses past 4,096 bytes or 64 accounts, and the size bound never undercounts", async () => {
  const ixs = Array.from({ length: 9 }, () => ix(6));
  const bytes = Buffer.from(await buildV1(ixs, [signer], bh, limits), "base64").length;
  assert.ok(bytes > 1232 && bytes <= V1_MAX_BYTES);
  assert.ok(v1SizeBound(signer.publicKey, ixs) >= bytes);
  assert.equal(v1AccountCount(signer.publicKey, ixs), 9 * 6 + 2);
  await assert.rejects(buildV1(Array.from({ length: 12 }, () => ix(6)), [signer], bh, limits), /accounts/);
});

/** An RPC that answers each method from `answers` (a value, or a function of the call count). */
function rpc(answers) {
  const calls = [];
  const fetch = async (_url, init) => {
    const { method, params } = JSON.parse(init.body);
    calls.push({ method, params });
    const a = { getLatestBlockhash: { result: { value: bh } }, sendTransaction: { result: "sig1" }, getBlockHeight: { result: 50 }, ...answers }[method];
    const out = typeof a === "function" ? a(calls.filter((c) => c.method === method).length) : a;
    return { json: async () => out };
  };
  return { calls, o: { fetch, pollMs: 0 } };
}
const status = (v) => ({ result: { value: [v] } });
const send = (r) => sendV1("http://rpc", [ix()], [signer], limits, r.o);
const sends = (r) => r.calls.filter((c) => c.method === "sendTransaction");

test("sends base64 and returns once confirmed", async () => {
  const r = rpc({ getSignatureStatuses: (n) => status(n < 2 ? null : { err: null, confirmationStatus: "confirmed" }) });
  assert.equal(await send(r), "sig1");
  assert.deepEqual(sends(r)[0].params[1], { encoding: "base64", preflightCommitment: "confirmed" });
});

test("a preflight or on-chain failure is a definite failure, with its logs", async () => {
  const pre = rpc({ sendTransaction: { error: { code: -32002, message: "Transaction simulation failed", data: { err: { InstructionError: [0, { Custom: 6001 }] }, logs: ["Program log: Error Code: WrongStatus"] } } } });
  await assert.rejects(send(pre), (e) => e instanceof V1Failed && e.logs[0].includes("WrongStatus") && e.message.includes("6001"));
  const chain = rpc({ getSignatureStatuses: status({ err: { InstructionError: [0, "x"] } }) });
  await assert.rejects(send(chain), (e) => e instanceof V1Failed);
});

test("a cluster that does not take the transaction is told apart: nothing was, or will be, applied", async () => {
  for (const a of [
    { sendTransaction: { error: { code: -32602, message: "failed to deserialize" } } },
    { sendTransaction: { error: { code: -32015, message: "Transaction version (1) is not supported" } } },
    { sendTransaction: { error: { code: -32002, message: "simulation failed", data: { err: "UnsupportedVersion" } } } },
    { sendTransaction: { error: { code: -32002, message: "simulation failed", data: { err: "SanitizeFailure" } } } },
  ]) await assert.rejects(send(rpc(a)), (e) => e instanceof V1Refused, JSON.stringify(a));
});

test("a lost connection leaves the outcome unknown: neither refused nor failed", async () => {
  const r = rpc({ getSignatureStatuses: () => { throw new Error("fetch failed"); } });
  await assert.rejects(send(r), (e) => !(e instanceof V1Refused) && !(e instanceof V1Failed));
  assert.equal(sends(r).length, 1);
});

const neither = (e) => !(e instanceof V1Refused) && !(e instanceof V1Failed);

test("CH-L-3: a passing RPC refusal is not a refusal of v1: the outcome is left unknown", async () => {
  for (const code of [-32005, -32603, 429]) await assert.rejects(send(rpc({ sendTransaction: { error: { code, message: "busy" } } })), neither, String(code));
});

test("CH-L-3: one expiry is a failed send, not a refusal of v1", async () => {
  await assert.rejects(send(rpc({ getSignatureStatuses: status(null), getBlockHeight: { result: 101 } })), (e) => e instanceof V1Failed && /expired/.test(e.message));
});

test("CH-L-3: a status that never gets past processed ends at a deadline, as unknown", async () => {
  const r = rpc({ getSignatureStatuses: status({ err: null, confirmationStatus: "processed" }), getBlockHeight: { result: 101 } });
  const run = sendV1("http://rpc", [ix()], [signer], limits, { ...r.o, pollMs: 1, timeoutMs: 40 });
  const stuck = new Promise((_, no) => setTimeout(() => no(new V1Failed("still waiting")), 2_000).unref());
  await assert.rejects(Promise.race([run, stuck]), neither);
  assert.equal(sends(r).length, 1);
});
