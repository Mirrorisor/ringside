// OC-01: Rings funding is not unlinkable in @heliuslabs/spr 0.9.0-alpha, so the client refuses it.
// The deposit below is built by the SDK's own offline builder (no prover needed); the withdrawal
// needs a proof, so it cannot be built here (see the report).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createKeyPairSignerFromPrivateKeyBytes, getAddressDecoder, getAddressEncoder } from "@solana/kit";
import { ShieldedKeypair, SigningKey, buildDepositTransaction, initializePoseidon } from "@heliuslabs/spr";
import * as rings from "../dist/rings.js";

const SEED = new Uint8Array(32).map((_, i) => i + 1);
const ADDR = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

function windows32(bytes) {
  const out = [];
  for (let i = 0; i + 32 <= bytes.length; i++) out.push(Buffer.from(bytes.subarray(i, i + 32)).toString("hex"));
  return out;
}
const hexOf = (addr) => Buffer.from(getAddressEncoder().encode(addr)).toString("hex");

test("OC-01: the SDK's own shield-in deposit publishes the recipient's spend key in its instruction data", async () => {
  await initializePoseidon();
  const signer = await createKeyPairSignerFromPrivateKeyBytes(SEED);
  const keypair = ShieldedKeypair.fromKeypair(SigningKey.fromEd25519Bytes(SEED));
  const client = { tree: ADDR, getLatestBlockhash: async () => ({ blockhash: "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k", lastValidBlockHeight: 100n }) };
  const tx = await buildDepositTransaction({
    client,
    feePayer: signer.address,
    recipient: keypair.shieldedAddress(),
    asset: ADDR,
    splTokenAccount: ADDR,
    amount: 10_000_000n,
    createSplInterface: false,
  });
  const spendKey = getAddressDecoder().decode(keypair.shieldedAddress().confidentialViewTag());
  // Every 32-byte window of the whole transaction message: account keys and instruction data.
  const all = windows32(tx.messageBytes);
  assert.ok(all.includes(hexOf(spendKey)), "the recipient's owner tag is in the public deposit");
  // So a withdrawal that names the same key (as signer, or as the hashed owner identity) is linked to this deposit.
  assert.ok(all.includes(hexOf(signer.address)), "the depositor is in the same transaction");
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
