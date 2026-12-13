// page/manage.ts: listing ways in with last use, and the manage card's state.
import test from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { listWaysIn, idFromHex, lastUsedText, reduceManage, initialManage, KIND_LABEL, MANAGE_COPY } from "../dist/zk/page/manage.js";
import { sealEnvelope, deriveKek, newKeyringKey, newKeyringSalt, passkeyEnvelopeId } from "../dist/zk/keyring.js";
import { lastUseKey } from "../dist/zk/waysin.js";

const ctx = { program: Keypair.generate().publicKey, cluster: "devnet", owner: Keypair.generate().publicKey };
const salt = newKeyringSalt();
const K = newKeyringKey();
const pid = passkeyEnvelopeId(new Uint8Array(16).fill(3));
const passkey = sealEnvelope(ctx, "passkey", deriveKek("passkey", new Uint8Array(32).fill(1), salt), K, { id: pid });
const recovery = sealEnvelope(ctx, "recovery", deriveKek("recovery", new Uint8Array(16).fill(2), salt), K);

test("listWaysIn: passkeys first, last use from this device, bad envelopes skipped", () => {
  const ways = listWaysIn([recovery, new Uint8Array(105), passkey], { [lastUseKey("passkey", pid)]: 1234 });
  assert.deepEqual(ways.map((w) => w.kind), ["passkey", "recovery"]);
  assert.equal(ways[0].lastUsed, 1234);
  assert.equal(ways[1].lastUsed, null);
  assert.deepEqual(idFromHex(ways[0].idHex), pid);
  assert.deepEqual(idFromHex(ways[1].idHex), new Uint8Array(32));
});

test("idFromHex refuses anything but 64 lower-case hex characters", () => {
  assert.throws(() => idFromHex("00"), /bad envelope id/);
  assert.throws(() => idFromHex("G".repeat(64)), /bad envelope id/);
});

test("lastUsedText counts calendar days", () => {
  const now = new Date(2026, 11, 13, 9, 0).getTime();
  assert.equal(lastUsedText(null, now), "Not used on this device");
  assert.equal(lastUsedText(new Date(2026, 11, 13, 1, 0).getTime(), now), "Last used today");
  assert.equal(lastUsedText(new Date(2026, 11, 12, 23, 0).getTime(), now), "Last used yesterday");
  assert.equal(lastUsedText(new Date(2026, 11, 3, 12, 0).getTime(), now), "Last used 10 days ago");
});

test("removal needs an in-page confirmation, and nothing starts while busy", () => {
  let p = reduceManage(initialManage, { type: "ask-remove", kind: "passkey", idHex: "ab".repeat(32), warn: true });
  assert.deepEqual(p.confirm, { kind: "passkey", idHex: "ab".repeat(32), warn: true });
  p = reduceManage(p, { type: "busy", label: "Removing…" });
  assert.equal(reduceManage(p, { type: "busy", label: "Other" }), p);
  assert.equal(reduceManage(p, { type: "relabel", label: "Waiting for your wallet…" }).busy, "Waiting for your wallet…");
  assert.equal(reduceManage(initialManage, { type: "relabel", label: "x" }), initialManage, "relabel never starts work");
  assert.equal(reduceManage(p, { type: "cancel" }), p, "no cancel while the wallet is signing");
  assert.equal(reduceManage(p, { type: "new-code", typeBackGroup: 0 }), p);
  p = reduceManage(p, { type: "done", notice: MANAGE_COPY.removed });
  assert.deepEqual(p, { view: "list", busy: null, error: null, notice: MANAGE_COPY.removed, confirm: null });
});

test("a new recovery code: shown, typed back, then saved; failures keep the step", () => {
  let p = reduceManage(initialManage, { type: "new-code", typeBackGroup: 5 });
  assert.deepEqual(p, { view: "new-code", step: "show", typeBackGroup: 5, busy: null, error: null });
  p = reduceManage(p, { type: "code-saved" });
  assert.equal(p.step, "type-back");
  p = reduceManage(p, { type: "failed", message: "Those characters don't match." });
  assert.deepEqual([p.step, p.error], ["type-back", "Those characters don't match."]);
  p = reduceManage(p, { type: "back-to-code" });
  assert.equal(p.step, "show");
  assert.equal(reduceManage(p, { type: "ask-remove", kind: "recovery", idHex: "00".repeat(32), warn: false }), p);
  assert.deepEqual(reduceManage(p, { type: "cancel" }), initialManage);
});

test("labels and copy are filled in", () => {
  assert.deepEqual(Object.keys(KIND_LABEL).sort(), ["passkey", "recovery", "wallet"]);
  for (const [k, v] of Object.entries(MANAGE_COPY)) assert.ok(v.length > 0, k);
});

test("listWaysIn: a wallet signature comes last and is marked as the weaker way in", () => {
  const wallet = sealEnvelope(ctx, "wallet", deriveKek("wallet", new Uint8Array(64).fill(4), salt), K);
  const ways = listWaysIn([wallet, recovery, passkey], {});
  assert.deepEqual(ways.map((w) => [w.kind, w.weak]), [["passkey", false], ["recovery", false], ["wallet", true]]);
  assert.deepEqual(idFromHex(ways[2].idHex), new Uint8Array(32));
  assert.equal(KIND_LABEL.wallet, "Wallet signature");
  for (const k of ["addWallet", "addWalletBody", "addWalletBusy", "walletAdded", "walletReplaced", "weak", "passkeyOnly", "passkeyOnlyBody"]) assert.ok(MANAGE_COPY[k], k);
});
