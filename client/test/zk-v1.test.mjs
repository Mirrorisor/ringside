// Cheaper positions PR 4: v1 transactions always carry both limits; legacy fallback carries the same limits.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, TransactionInstruction, ComputeBudgetProgram } from "@solana/web3.js";
import { getTransactionDecoder, getCompiledTransactionMessageDecoder, decompileTransactionMessage } from "@solana/kit";
import { buildV1, checkV1Limits, legacyWithLimits, isV1Unsupported, V1_MAX_BYTES } from "../dist/zk/v1.js";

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
  assert.equal(msg.config?.computeUnitLimit, 400_000);
  assert.equal(msg.config?.loadedAccountsDataSizeLimit, 2 * 1024 * 1024);
  assert.equal(msg.config?.priorityFeeLamports, 5_000n);
  assert.equal(msg.instructions.length, 1, "compute-budget instructions are left out of v1");
});

test("a v1 transaction without either limit is refused (it would budget zero and fail)", async () => {
  await assert.rejects(buildV1([ix()], [signer], bh, { loadedAccountsDataSizeLimit: 1024 }), /compute unit limit/);
  await assert.rejects(buildV1([ix()], [signer], bh, { computeUnitLimit: 200_000 }), /loaded account data/);
  assert.throws(() => checkV1Limits({ ...limits, priorityFeeLamports: 10n ** 9n }), /fee/);
});

test("v1 holds more than a legacy transaction but refuses past 4,096 bytes or 64 accounts", async () => {
  const ok = await buildV1(Array.from({ length: 9 }, () => ix(6)), [signer], bh, limits);
  assert.ok(Buffer.from(ok, "base64").length > 1232 && Buffer.from(ok, "base64").length <= V1_MAX_BYTES);
  await assert.rejects(buildV1(Array.from({ length: 12 }, () => ix(6)), [signer], bh, limits), /accounts/);
});

test("the legacy fallback sets the same compute limit and spreads the flat fee as a unit price", () => {
  const tx = legacyWithLimits([ix()], limits);
  assert.equal(tx.instructions.length, 3);
  assert.ok(tx.instructions[0].programId.equals(ComputeBudgetProgram.programId) && tx.instructions[0].data[0] === 2);
  assert.equal(tx.instructions[0].data.readUInt32LE(1), 400_000);
  assert.equal(tx.instructions[1].data[0], 3);
  assert.equal(tx.instructions[1].data.readBigUInt64LE(1), 12_500n); // 5,000 lamports over 400k CU = 12,500 micro-lamports per CU
});

test("only a refused format falls back, not a transaction that ran and failed", () => {
  assert.ok(isV1Unsupported(new Error("sendTransaction: unsupported transaction version")));
  assert.ok(!isV1Unsupported(new Error("v1 transaction failed: {\"InstructionError\":[0,{\"Custom\":6001}]}")));
});
