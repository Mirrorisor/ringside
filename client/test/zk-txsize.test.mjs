import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { requestOpenIx, settleIx, zkProgram } from "../dist/zk/program.js";
import {
  AddressLookupTableAccount, ComputeBudgetProgram, Keypair, MessageV0, PublicKey, Transaction, TransactionInstruction, VersionedTransaction,
} from "@solana/web3.js";
import {
  PACKET_BYTES, POOL_TX_ACCOUNTS, TABLE_KEYS, compactU16Bytes, poolSizeTable, poolTxShape, requestOpenDataBytes, settleDataBytes, transactDataBytes, txBytes,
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
    for (const sealedOutputs of [0, 1, 2]) {
      for (const approvedRoot of [true, false]) {
        const o = { sealedOutputs, approvedRoot };
        const legacy = poolTxShape(kind, o);
        const data = legacy.instructions.at(-1).data;
        assert.equal(txBytes(legacy), legacyLen(kind, data), `${kind} ${sealedOutputs} legacy`);
        // Data sizes near the compact-u16 boundary keep the length prefix honest.
        for (const d of [data, 127, 128]) {
          const s = { ...legacy, instructions: [...legacy.instructions.slice(0, -1), { ...legacy.instructions.at(-1), data: d }] };
          assert.equal(txBytes(s), legacyLen(kind, d), `${kind} data ${d}`);
        }
        const v0 = poolTxShape(kind, o, true);
        if (v0Len(kind, data) <= PACKET_BYTES) assert.equal(txBytes(v0), v0Len(kind, data), `${kind} ${sealedOutputs} v0`);
      }
    }
  }
});

test("v0 sizes past the packet limit still count right (web3.js refuses to serialise them)", () => {
  const o = { sealedOutputs: 2 };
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

/** A legacy transaction's signed size, as web3.js serialises it. */
function signedLen(payer, ixs) {
  const tx = new Transaction({ feePayer: payer, recentBlockhash: BLOCKHASH }).add(...ixs);
  return tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length;
}

test("the counter's model of today's request_open and settle is the client's own instructions", async () => {
  const idl = JSON.parse(readFileSync(new URL("../../target/idl/ringside_zk_perps.json", import.meta.url)));
  const program = zkProgram({ connection: {} }, new PublicKey(idl.address), idl);
  const owner = Keypair.generate().publicKey, pythFeed = Keypair.generate().publicKey;
  const proof = { a: new Uint8Array(48), b: new Uint8Array(96), c: new Uint8Array(48) };
  const common = { marketId: 1, owner, accountId: 7, priorityMicroLamports: 10_000 };
  const open = await requestOpenIx(program, {
    ...common, remaining: [pythFeed], ownerUsdc: Keypair.generate().publicKey, commitment: new Uint8Array(32), tierIndex: 0,
    bandLo: 1n, bandHi: 2n, lo: 1n, hi: 2n, proof, memo: new Uint8Array(64),
  });
  assert.equal(open.at(-1).data.length, requestOpenDataBytes());
  assert.equal(signedLen(owner, open), txBytes(poolTxShape("request-open-today", {})));
  const settle = await settleIx(program, { ...common, p: 5n, proof, dest: Keypair.generate().publicKey });
  assert.equal(settle.at(-1).data.length, settleDataBytes());
  // An Authority market with no priority fee, as measured on a validator (docs/zk-bls12381.md).
  const plain = await requestOpenIx(program, {
    marketId: 1, owner, accountId: 7, ownerUsdc: Keypair.generate().publicKey, commitment: new Uint8Array(32), tierIndex: 0,
    bandLo: 1n, bandHi: 2n, lo: 1n, hi: 2n, proof, memo: new Uint8Array(64),
  });
  assert.equal(signedLen(owner, plain), 811);
});

test("ticket mode carries the key that may spend the funding ticket", () => {
  const data = (kind) => poolTxShape(kind, { sealedOutputs: 1 }).instructions.at(-1).data;
  assert.equal(data("fund-ticket") - data("mint-payout"), 32);
});

test("transact data size follows the spec's field list", () => {
  assert.equal(transactDataBytes({ sealedOutputs: 2 }), 8 + 192 + 32 + 32 + 64 + 64 + 8 + 1 + 32 + 2 * 112);
  assert.equal(transactDataBytes({ sealedOutputs: 0, approvedRoot: false }), 8 + 192 + 32 + 32 + 64 + 64 + 8 + 1);
});

test("spec section 9 is the counter's table, and every transaction fits as a legacy one", () => {
  const doc = readFileSync(new URL("../../docs/payouts.md", import.meta.url), "utf8");
  const rows = poolSizeTable();
  for (const kind of Object.keys(POOL_TX_ACCOUNTS)) {
    const of = (n) => rows.find((r) => r.kind === kind && r.sealedOutputs === n);
    assert.ok(of(2).legacyFits && of(2).v0Fits && of(0).legacyFits, kind);
    assert.ok(doc.includes(`| \`${kind}\` | ${of(2).legacy} | ${of(2).v0} | ${of(0).legacy} |`), `section 9 row for ${kind}: ${of(2).legacy} ${of(2).v0} ${of(0).legacy}`);
  }
});
