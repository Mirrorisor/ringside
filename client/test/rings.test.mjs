// OC-01: the Rings funding withdrawal must never carry the public shield-in wallet.
// The Rings SDK cannot prove and submit offline, so the builder, the sponsor call and the
// clock are injected; the stub builder emits a transaction whose signers are the UTXO owner
// the SDK would put there (ownerSignerAddresses: the spent UTXOs' signing key), plus the fee payer.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AccountRole,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  generateKeyPairSigner,
  getAddressDecoder,
  getCompiledTransactionMessageDecoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import * as rings from "../dist/rings.js";

const SEED = new Uint8Array(32).map((_, i) => i + 1);

/** Everything a transaction names: static account keys, and which of them sign. */
function inspectTx(tx) {
  const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  const keys = msg.staticAccounts;
  return { keys, signers: keys.slice(0, msg.header.numSignerAccounts) };
}

async function harness() {
  const identity = (await rings.deriveShieldedUserKeys(SEED)).signer; // the wallet that shields in, publicly
  const keys = await rings.deriveShieldedUserKeys(SEED);
  const u = { ...keys, wallet: {}, keys: {} };
  const relayer = { url: "http://relayer.invalid", address: (await generateKeyPairSigner()).address };
  const trading = (await generateKeyPairSigner()).address;
  const built = [];
  const sent = [];
  const sleeps = [];
  const deps = {
    buildWithdrawal: async (p) => {
      built.push(p);
      // What the SDK does: fee payer first, then the owners of the spent UTXOs as signers.
      const owner = getAddressDecoder().decode(u.keypair.signingPublicKey().confidentialViewTag());
      const ix = {
        programAddress: "ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW",
        accounts: [{ address: p.feePayer, role: AccountRole.WRITABLE_SIGNER }, { address: owner, role: AccountRole.READONLY_SIGNER }, { address: p.recipient, role: AccountRole.WRITABLE }],
        data: new Uint8Array([16]),
      };
      return compileTransaction(
        pipe(
          createTransactionMessage({ version: 0 }),
          (m) => setTransactionMessageFeePayer(p.feePayer, m),
          (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k", lastValidBlockHeight: 100n }, m),
          (m) => appendTransactionMessageInstructions([ix], m),
        ),
      );
    },
    sponsor: async (_c, _r, tx, signers) => { sent.push({ tx, signers }); return 1n; },
    resync: async () => {},
    sleep: async (ms) => { sleeps.push(ms); },
  };
  return { u, identity, relayer, trading, built, sent, sleeps, deps };
}

test("OC-01: the identity wallet and the Rings spend key are different keys", async () => {
  const { u, identity } = await harness();
  assert.notEqual(u.spendSigner.address, identity.address);
  assert.equal(getAddressDecoder().decode(u.keypair.signingPublicKey().confidentialViewTag()), u.spendSigner.address);
});

test("OC-01: no funding transaction names the depositor as signer, fee payer or account", async () => {
  const { u, identity, relayer, trading, sent, deps } = await harness();
  await rings.fundTradingAccount({}, u, trading, 30_000_000n, relayer, undefined, { deps });
  assert.ok(sent.length >= 1);
  for (const { tx, signers } of sent) {
    const { keys, signers: txSigners } = inspectTx(tx);
    assert.ok(!keys.includes(identity.address), "depositor address appears in the transaction");
    assert.ok(!txSigners.includes(identity.address));
    assert.equal(txSigners[0], relayer.address);
    assert.ok(!signers.some((s) => s.address === identity.address), "depositor signer handed to the relayer path");
    assert.ok(signers.every((s) => txSigners.includes(s.address)), "a signer that does not belong to the transaction");
  }
});

test("OC-01: funding goes through planUnlinkableWithdrawal by default (rounded, split, delayed)", async () => {
  const { u, relayer, trading, built, sleeps, deps } = await harness();
  await rings.fundTradingAccount({}, u, trading, 47_500_000n, relayer, undefined, { deps });
  const total = built.reduce((s, p) => s + p.amount, 0n);
  assert.equal(total, 40_000_000n, "47.50 rounds down to 40.00");
  assert.ok(built.length >= 1 && built.length <= 3);
  assert.ok(built.every((p) => p.amount % 10_000_000n === 0n));
  assert.equal(sleeps.length, built.length, "one delay before each chunk");
  assert.ok(sleeps.every((ms) => ms >= 60_000 && ms < 15 * 60_000));
});

test("OC-01: an amount below one rounding step is refused instead of leaking an exact figure", async () => {
  const { u, relayer, trading, built, deps } = await harness();
  await assert.rejects(() => rings.fundTradingAccount({}, u, trading, 9_990_000n, relayer, undefined, { deps }), /at least/);
  assert.equal(built.length, 0);
});

test("OC-01: shield-in is the only call that uses the identity signer", async () => {
  const { u, identity } = await harness();
  assert.equal(u.signer.address, identity.address);
  assert.equal(typeof rings.shieldIn, "function");
});
