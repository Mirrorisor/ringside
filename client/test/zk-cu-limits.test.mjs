// Measured compute limits per proof transaction and an optional priority fee (cheaper positions).
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { ComputeBudgetProgram, Keypair, PublicKey } from "@solana/web3.js";
import { ZK_CU_LIMITS, FULL_CU_LIMIT, ATA_CREATE_CU, MAX_PRIORITY_MICROLAMPORTS, computeBudgetIxs, parsePriorityFee, zkProgram, requestOpenIx, refreshIx, refreshDelegatedIx, settleIx, settleAndCloseIx } from "../dist/zk/program.js";
import { overClientLimits } from "../scripts/check-compute-budgets.mjs";
import { refreshInstructions } from "../dist/zk/watchtower-chain.js";

const limitOf = (ix) => { assert.ok(ix.programId.equals(ComputeBudgetProgram.programId)); assert.equal(ix.data[0], 2); return ix.data.readUInt32LE(1); };
const priceOf = (ix) => { assert.ok(ix.programId.equals(ComputeBudgetProgram.programId)); assert.equal(ix.data[0], 3); return Number(ix.data.readBigUInt64LE(1)); };

const dir = new URL("../../docs/measurements/", import.meta.url);
const latest = readdirSync(dir).filter((f) => /^zk-compute-bls12381-local-.*\.json$/.test(f)).sort().at(-1);
const rows = JSON.parse(readFileSync(new URL(latest, dir))).rows.filter((r) => r.actions === 1);
const maxOf = (action) => Math.max(...rows.filter((r) => r.action === action).map((r) => r.cu));
const ACTIONS = { requestOpen: "request_open", refresh: "refresh", refreshDelegated: "refresh_delegated", settle: "settle", settleAndClose: "settle + close_account" };
/** The page sends the payout token account's create in front of a settle. */
const extra = (k) => (k.startsWith("settle") ? ATA_CREATE_CU : 0);

test("limits are the latest measured maximum plus 15%, plus room for the payout account on a settle", () => {
  for (const [k, action] of Object.entries(ACTIONS)) {
    const want = Math.ceil((maxOf(action) * 1.15) / 1000) * 1000 + extra(k);
    assert.ok(ZK_CU_LIMITS[k] >= want && ZK_CU_LIMITS[k] <= want + 5_000, `${k}: ${ZK_CU_LIMITS[k]} for ${want} (${latest})`);
    assert.ok(ZK_CU_LIMITS[k] < FULL_CU_LIMIT);
  }
  assert.ok(ATA_CREATE_CU > 24_018, "above the most an idempotent ATA create used locally");
});

test("the measured limit is used only where the price source was measured; anything else keeps the full limit", () => {
  for (const priceKind of ["authority", "pyth"]) assert.equal(limitOf(computeBudgetIxs("refresh", { priceKind })[0]), ZK_CU_LIMITS.refresh);
  for (const priceKind of [undefined, "perpsMarket", "perps"]) assert.equal(limitOf(computeBudgetIxs("refresh", { priceKind })[0]), FULL_CU_LIMIT);
});

test("no priority fee by default; asked for, it adds one price instruction", () => {
  assert.equal(computeBudgetIxs("settle").length, 1);
  const ixs = computeBudgetIxs("requestOpen", { priorityMicroLamports: 5_000 });
  assert.equal(ixs.length, 2);
  assert.equal(priceOf(ixs[1]), 5_000);
});

test("bad fees are refused by the builder and ignored by the page setting", () => {
  for (const bad of [-1, 1.5, MAX_PRIORITY_MICROLAMPORTS + 1, Number.NaN]) assert.throws(() => computeBudgetIxs("settle", { priorityMicroLamports: bad }));
  assert.equal(parsePriorityFee(undefined), 0);
  assert.equal(parsePriorityFee(""), 0);
  assert.equal(parsePriorityFee(" 2500 "), 2500);
  for (const bad of ["-5", "1e6", "0x10", "abc", "10000001", "1.5"]) assert.equal(parsePriorityFee(bad), 0, bad);
});

const idl = JSON.parse(readFileSync(new URL("../../target/idl/ringside_zk_perps.json", import.meta.url)));
const program = zkProgram({ connection: {} }, new PublicKey(idl.address), idl);
const key = () => Keypair.generate().publicKey;
const proof = { a: new Uint8Array(48), b: new Uint8Array(96), c: new Uint8Array(48) };
const base = { owner: key(), marketId: 1, accountId: 7n, proof };

test("every proof builder passes the price kind and priority fee through", async () => {
  const o = { priceKind: "pyth", priorityMicroLamports: 9 };
  const range = { lo: 1n, hi: 2n, iProof: 0n };
  const built = {
    requestOpen: await requestOpenIx(program, { ...base, ...o, ownerUsdc: key(), commitment: new Uint8Array(32), tierIndex: 0, bandLo: 1n, bandHi: 2n, ...range, memo: new Uint8Array(64) }),
    refresh: await refreshIx(program, { ...base, ...o, ...range }),
    refreshDelegated: await refreshDelegatedIx(program, { ...base, ...o, ...range, refresher: key() }),
    settle: await settleIx(program, { ...base, ...o, dest: key(), p: 1n }),
    settleAndClose: await settleAndCloseIx(program, { ...base, ...o, dest: key(), p: 1n }),
  };
  for (const [k, ixs] of Object.entries(built)) {
    assert.equal(limitOf(ixs[0]), ZK_CU_LIMITS[k], k);
    assert.equal(priceOf(ixs[1]), 9, k);
    assert.equal(ixs.filter((i) => i.programId.equals(ComputeBudgetProgram.programId)).length, 2, k);
  }
});

test("the watchtower's refresh takes the measured limit from the market it read", async () => {
  const owner = key(), account = key(), market = key();
  const a = { account, lo: 1n, hi: 2n, iProof: 0n, proof };
  const state = (priceKind) => ({ entry: null, account: { address: account, owner, accountId: 7n }, market: { address: market, id: 1, priceKind } });
  assert.equal(limitOf((await refreshInstructions(program, key(), a, state("authority")))[0]), ZK_CU_LIMITS.refreshDelegated);
  assert.equal(limitOf((await refreshInstructions(program, key(), a, state("perps")))[0]), FULL_CU_LIMIT);
});

test("the CI check holds every measured proof row to the limit the client sends", () => {
  assert.deepEqual(overClientLimits({ rows }), []);
  const row = (action, cu) => ({ action, how: "as sent today", actions: 1, cu });
  assert.deepEqual(overClientLimits({ rows: [row("refresh", ZK_CU_LIMITS.refresh), row("settle", ZK_CU_LIMITS.settle - ATA_CREATE_CU), row("fill_open", 999_999)] }), []);
  const bad = overClientLimits({ rows: [row("refresh", ZK_CU_LIMITS.refresh + 1), row("settle", ZK_CU_LIMITS.settle - ATA_CREATE_CU + 1)] });
  assert.deepEqual(bad.map((r) => r.action), ["refresh", "settle"]);
  assert.equal(overClientLimits({ rows: [{ action: "refresh", how: "x", actions: 1 }] }).length, 1);
});
