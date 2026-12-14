// Cheaper positions PR 8: the page asks the wallet before it sends v1, and uses v1 only for a step that does not fit legacy.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, TransactionInstruction } from "@solana/web3.js";
import { walletSignsV1, chooseTxShape, unsignedV1 } from "../dist/zk/page/txversion.js";

const w = (versions) => ({ features: { "solana:signTransaction": versions === undefined ? {} : { supportedTransactionVersions: versions } } });

test("reads v1 support from the wallet's signTransaction feature", () => {
  assert.equal(walletSignsV1(w(["legacy", 0])), false);
  assert.equal(walletSignsV1(w(["legacy", 0, 1])), true);
  assert.equal(walletSignsV1(w(undefined)), false);
  assert.equal(walletSignsV1({ features: {} }), false);
});

const base = { proofs: 2, legacyFits: false, walletV1: true, clusterV1: true, v1Fits: true };
test("anything that fits legacy stays legacy, even with a v1 wallet", () => {
  assert.deepEqual(chooseTxShape({ ...base, proofs: 1, legacyFits: true }), { kind: "legacy" });
});
test("two proofs go as one v1 transaction only when wallet and cluster both take it", () => {
  assert.deepEqual(chooseTxShape(base), { kind: "v1" });
  assert.deepEqual(chooseTxShape({ ...base, walletV1: false }), { kind: "split", parts: 2, reason: "wallet" });
  assert.deepEqual(chooseTxShape({ ...base, clusterV1: false }), { kind: "split", parts: 2, reason: "cluster" });
  assert.deepEqual(chooseTxShape({ ...base, v1Fits: false }), { kind: "split", parts: 2, reason: "size" });
});

test("builds unsigned v1 bytes with an empty signature slot for the wallet", () => {
  const payer = Keypair.generate().publicKey;
  const ix = new TransactionInstruction({ programId: Keypair.generate().publicKey, keys: [{ pubkey: payer, isSigner: true, isWritable: true }], data: Buffer.alloc(600) });
  const bytes = unsignedV1([ix, ix], payer, { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 10 }, { computeUnitLimit: 400_000, loadedAccountsDataSizeLimit: 1 << 20 });
  assert.ok(bytes.length > 1232 && bytes.length <= 4096, `${bytes.length} bytes`);
  assert.equal(bytes[0], 0x81, "v1 message prefix");
  assert.ok(bytes.subarray(-64).every((b) => b === 0), "the payer's signature slot, last in a v1 transaction, is left empty");
  assert.throws(() => unsignedV1([ix], payer, { blockhash: payer.toBase58(), lastValidBlockHeight: 1 }, { computeUnitLimit: 0, loadedAccountsDataSizeLimit: 1 }));
});
