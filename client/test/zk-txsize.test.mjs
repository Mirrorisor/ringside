import test from "node:test";
import assert from "node:assert/strict";
import {
  AddressLookupTableAccount, ComputeBudgetProgram, Keypair, MessageV0, PublicKey, Transaction, TransactionInstruction, VersionedTransaction,
} from "@solana/web3.js";
import {
  PACKET_BYTES, POOL_TX_ACCOUNTS, PROOF_ENCODINGS, TABLE_KEYS, compactU16Bytes, poolSizeTable, poolTxShape, requestOpenDataBytes, transactDataBytes, txBytes,
} from "../dist/zk/txsize.js";

const BLOCKHASH = "11111111111111111111111111111111";
const named = new Map();
const key = (name) => {
  if (!named.has(name)) named.set(name, Keypair.generate().publicKey);
  return named.get(name);
};
const PROGRAM = { zkProgram: key("zkProgram"), computeBudget: ComputeBudgetProgram.programId };

/** Builds the real instructions a pool transaction would carry, with dummy data of the modelled length. */
function realIxs(kind, dataLen) {
  const t = POOL_TX_ACCOUNTS[kind];
  const keys = [...t.signers.map((n) => ({ pubkey: key(n), isSigner: true, isWritable: true })),
    ...t.accounts.map((n) => ({ pubkey: key(n), isSigner: false, isWritable: !["approvedSet", "tokenProgram", "systemProgram", "pythFeed"].includes(n) }))];
  return [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 10_000 }),
    new TransactionInstruction({ programId: PROGRAM.zkProgram, keys, data: Buffer.alloc(dataLen, 7) }),
  ];
}

function legacyLen(kind, dataLen) {
  const t = POOL_TX_ACCOUNTS[kind];
  const tx = new Transaction({ feePayer: key(t.signers[0]), recentBlockhash: BLOCKHASH }).add(...realIxs(kind, dataLen));
  // serializeMessage does not enforce the packet limit, so oversized shapes are counted too.
  return compactU16Bytes(t.signers.length) + 64 * t.signers.length + tx.serializeMessage().length;
}

function v0Len(kind, dataLen) {
  const t = POOL_TX_ACCOUNTS[kind];
  const table = new AddressLookupTableAccount({
    key: key("table"),
    state: { deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, addresses: [...TABLE_KEYS].map(key) },
  });
  const msg = MessageV0.compile({ payerKey: key(t.signers[0]), recentBlockhash: BLOCKHASH, instructions: realIxs(kind, dataLen), addressLookupTableAccounts: [table] });
  return new VersionedTransaction(msg).serialize().length;
}

test("compact-u16 lengths", () => {
  assert.equal(compactU16Bytes(0), 1);
  assert.equal(compactU16Bytes(127), 1);
  assert.equal(compactU16Bytes(128), 2);
  assert.equal(compactU16Bytes(16_383), 2);
  assert.equal(compactU16Bytes(16_384), 3);
  assert.throws(() => compactU16Bytes(-1), RangeError);
  assert.throws(() => compactU16Bytes(65_536), RangeError);
});

test("txBytes matches web3.js for every pool transaction, legacy and v0, at every proof size", () => {
  for (const kind of Object.keys(POOL_TX_ACCOUNTS)) {
    for (const proof of Object.keys(PROOF_ENCODINGS)) {
      for (const sealedOutputs of [0, 1, 2]) {
        const o = { proof, sealedOutputs };
        const legacy = poolTxShape(kind, o);
        const data = legacy.instructions.at(-1).data;
        assert.equal(txBytes(legacy), legacyLen(kind, data), `${kind} ${proof} legacy`);
        // Data sizes near the compact-u16 boundary keep the length prefix honest.
        for (const d of [data, 127, 128]) {
          const s = { ...legacy, instructions: [...legacy.instructions.slice(0, -1), { ...legacy.instructions.at(-1), data: d }] };
          assert.equal(txBytes(s), legacyLen(kind, d), `${kind} data ${d}`);
        }
        const v0 = poolTxShape(kind, o, true);
        if (v0Len(kind, data) <= PACKET_BYTES) assert.equal(txBytes(v0), v0Len(kind, data), `${kind} ${proof} v0`);
      }
    }
  }
});

test("v0 sizes past the packet limit still count right (web3.js refuses to serialise them)", () => {
  const o = { proof: "bls12-381", sealedOutputs: 2 };
  const v0 = poolTxShape("withdraw", o, true);
  assert.ok(txBytes(v0) > 0);
  // Recompute by hand from the legacy count: +1 version byte, -32 per loaded key, + table entry.
  const legacy = txBytes(poolTxShape("withdraw", o));
  const loaded = POOL_TX_ACCOUNTS.withdraw.accounts.filter((k) => TABLE_KEYS.has(k)).length;
  const keysBefore = poolTxShape("withdraw", o).staticKeys;
  const prefixDelta = compactU16Bytes(keysBefore - loaded) - compactU16Bytes(keysBefore);
  const l = v0.lookups[0];
  assert.equal(txBytes(v0), legacy + 1 - 32 * loaded + prefixDelta + 1 + 32 + compactU16Bytes(l.writable) + l.writable + compactU16Bytes(l.readonly) + l.readonly);
});

test("today's request_open on BN254 fits a legacy transaction, as the pilot shows", () => {
  assert.equal(requestOpenDataBytes("bn254"), 433);
  const row = poolSizeTable(["request-open-today"]).find((r) => r.proof === "bn254" && r.sealedOutputs === 2);
  // With both compute-budget instructions and a Pyth feed; program.ts sends only the unit limit today (12 bytes less).
  assert.equal(row.legacy, 887);
  assert.ok(row.legacyFits);
});

test("transact data size follows the spec's field list", () => {
  assert.equal(transactDataBytes({ proof: "bn254", sealedOutputs: 2 }), 8 + 256 + 32 + 32 + 64 + 64 + 8 + 1 + 32 + 2 * 112);
  assert.equal(transactDataBytes({ proof: "bls12-381", sealedOutputs: 0, approvedRoot: false }), 8 + 384 + 32 + 32 + 64 + 64 + 8 + 1);
});

test("spec section 9 findings", () => {
  const rows = poolSizeTable();
  const get = (kind, proof, outs) => rows.find((r) => r.kind === kind && r.proof === proof && r.sealedOutputs === outs);
  const all = Object.keys(POOL_TX_ACCOUNTS);
  // 1. Uncompressed BLS12-381 proofs with both sealed outputs in the transaction: deposit, transact and withdraw do not fit legacy.
  for (const k of ["deposit", "transact", "withdraw"]) assert.equal(get(k, "bls12-381", 2).legacyFits, false, k);
  assert.deepEqual(["deposit", "transact", "withdraw"].map((k) => get(k, "bls12-381", 2).legacy), [1369, 1270, 1369]);
  // 2. They fit as v0 with one lookup table, deposit and withdraw with only 13 bytes to spare.
  for (const k of all) assert.ok(get(k, "bls12-381", 2).v0Fits, k);
  assert.equal(PACKET_BYTES - get("withdraw", "bls12-381", 2).v0, 13);
  // 3. Compressed BLS12-381 proofs fit every pool transaction as legacy, sealed outputs included.
  for (const k of all) assert.ok(get(k, "bls12-381-compressed", 2).legacyFits, k);
  // 4. Even today's 256-byte BN254 proof does not fit deposit or withdraw as legacy with both sealed outputs.
  assert.equal(get("deposit", "bn254", 2).legacy, 1241);
  assert.equal(get("withdraw", "bn254", 2).legacyFits, false);
  // 5. Moving sealed outputs out of the transaction fits everything as legacy at every proof size.
  for (const p of Object.keys(PROOF_ENCODINGS)) for (const k of all) assert.ok(get(k, p, 0).legacyFits, `${p} ${k}`);
});
