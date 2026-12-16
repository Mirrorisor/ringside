// OC-01: Rings funding is not unlinkable in @heliuslabs/spr 0.9.0-alpha, so the client refuses it.
// The deposit below is built by the SDK's own offline builder (no prover needed); the withdrawal
// needs a proof, so it cannot be built here (see the report).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createKeyPairSignerFromPrivateKeyBytes, getAddressDecoder, getAddressEncoder, getCompiledTransactionMessageDecoder } from "@solana/kit";
import { ShieldedKeypair, SigningKey, buildDepositTransaction, initializePoseidon } from "@heliuslabs/spr";
import * as rings from "../dist/rings.js";

const SEED = new Uint8Array(32).map((_, i) => i + 1);
const ADDR = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

/** Every 32-byte window of `bytes`, as hex, with its offset. */
function windows32(bytes) {
  const out = new Map();
  for (let i = 0; i + 32 <= bytes.length; i++) out.set(Buffer.from(bytes.subarray(i, i + 32)).toString("hex"), i);
  return out;
}
const hexOf = (addr) => Buffer.from(getAddressEncoder().encode(addr)).toString("hex");
/** Only the instruction payload bytes, never the account keys. */
const instructionData = (msg) => Buffer.concat(msg.instructionPayloads.map((p) => Buffer.from(p.instructionData)));
const RECIPIENT_SEED = new Uint8Array(32).map((_, i) => 200 - i); // a different key from the depositor's

/** The SDK's own offline deposit: depositor pays and signs, `recipientSeed` owns the shielded balance. */
async function sdkDeposit() {
  await initializePoseidon();
  const depositor = await createKeyPairSignerFromPrivateKeyBytes(SEED);
  const recipient = ShieldedKeypair.fromKeypair(SigningKey.fromEd25519Bytes(RECIPIENT_SEED));
  const client = { tree: ADDR, getLatestBlockhash: async () => ({ blockhash: "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k", lastValidBlockHeight: 100n }) };
  const tx = await buildDepositTransaction({
    client,
    feePayer: depositor.address,
    recipient: recipient.shieldedAddress(),
    asset: ADDR,
    splTokenAccount: ADDR,
    amount: 10_000_000n,
    createSplInterface: false,
  });
  const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  const spendKey = getAddressDecoder().decode(recipient.shieldedAddress().signingPublicKey.ed25519()); // the real key, whatever the tag does
  return { depositor, recipient, spendKey, msg };
}

test("OC-01: the SDK's own shield-in publishes the recipient's spend key in the instruction DATA", async () => {
  const { depositor, spendKey, msg } = await sdkDeposit();
  // Two different keys: if the SDK did not publish the recipient, the depositor's own key could not satisfy this.
  assert.notEqual(spendKey, depositor.address);
  assert.ok(!msg.staticAccounts.includes(spendKey), "the recipient key is not an account of the deposit; only the data can carry it");
  const payload = instructionData(msg);
  const hits = windows32(payload);
  assert.ok(hits.has(hexOf(spendKey)), `recipient owner tag not found in the ${payload.length} instruction data bytes`);
  assert.ok(!hits.has(hexOf(depositor.address)), "the depositor is not in the data; it is the signer and payer");
});

test("OC-01 control: with the SDK's owner tag zeroed the same scan finds nothing, so the test is sensitive", async () => {
  const proto = Object.getPrototypeOf(ShieldedKeypair.fromKeypair(SigningKey.fromEd25519Bytes(RECIPIENT_SEED)).shieldedAddress());
  const real = proto.confidentialViewTag;
  proto.confidentialViewTag = function () { return new Uint8Array(32); };
  try {
    const { spendKey, msg } = await sdkDeposit();
    const payload = instructionData(msg);
    assert.ok(!windows32(payload).has(hexOf(spendKey)));
  } finally {
    proto.confidentialViewTag = real;
  }
});

test("OC-01: fundTradingAccount refuses and says why", async () => {
  await assert.rejects(() => rings.fundTradingAccount({}, {}, ADDR, 10_000_000n, { url: "x", address: ADDR }), (e) => e instanceof rings.RingsLinkableError && /not unlinkable/.test(e.message));
});

test("OC-01: shieldIn, shieldOut and the linkable funding path need allowLinkable: true", async () => {
  const never = () => { throw new Error("must not reach the SDK"); };
  const u = { signer: { address: ADDR }, keypair: { shieldedAddress: never }, wallet: {}, keys: {} };
  const relayer = { url: "x", address: ADDR };
  await assert.rejects(() => rings.shieldIn({}, u, ADDR, 1n), rings.RingsLinkableError);
  await assert.rejects(() => rings.shieldIn({}, u, ADDR, 1n, ADDR, { allowLinkable: false }), rings.RingsLinkableError);
  await assert.rejects(() => rings.shieldOut({}, u, { address: ADDR }, ADDR, 1n, relayer), rings.RingsLinkableError);
  await assert.rejects(() => rings.fundTradingAccountLinkable({}, u, ADDR, 1n, relayer), rings.RingsLinkableError);
  // With the opt-in it proceeds to the SDK (which our stub rejects), proving the gate is the only thing in the way.
  await assert.rejects(() => rings.shieldIn({}, u, ADDR, 1n, ADDR, { allowLinkable: true }), /must not reach the SDK/);
});

test("M4: register requires a sponsor", async () => {
  await assert.rejects(() => rings.register({}, {}, undefined), /sponsor/);
});
