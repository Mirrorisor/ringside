// page/keyring.ts: the pilot page's passkey card state (set-up offer, set-up steps, unlock) and when wallet sign-in shows.
import test from "node:test";
import assert from "node:assert/strict";
import { initialKeyringPanel, reduceKeyring, walletSignInAllowed, KEYRING_COPY } from "../dist/zk/page/keyring.js";

const run = (events, from = initialKeyringPanel) => events.reduce(reduceKeyring, from);

test("off by default, and wallet sign-in shows", () => {
  assert.deepEqual(initialKeyringPanel, { mode: "off" });
  assert.equal(walletSignInAllowed(initialKeyringPanel), true);
});

test("a new wallet with no positions is offered set-up beside wallet sign-in", () => {
  const p = run([{ type: "checking" }, { type: "no-keyring", hasPositions: false }]);
  assert.deepEqual(p, { mode: "choose", canSetUp: true, canMove: false });
  assert.equal(walletSignInAllowed(p), true);
});

test("a wallet with positions from wallet sign-in is not offered set-up", () => {
  const p = run([{ type: "checking" }, { type: "no-keyring", hasPositions: true }]);
  assert.deepEqual(p, { mode: "choose", canSetUp: false, canMove: false });
  assert.deepEqual(reduceKeyring(p, { type: "setup-begin", typeBackGroup: 2 }), p);
});

test("wallet sign-in is hidden while checking and once a keyring exists", () => {
  assert.equal(walletSignInAllowed(run([{ type: "checking" }])), false);
  const p = run([{ type: "checking" }, { type: "has-keyring", order: ["passkey", "recovery"] }]);
  assert.equal(p.mode, "unlock");
  assert.equal(walletSignInAllowed(p), false);
  assert.equal(walletSignInAllowed(run([{ type: "unlocked", via: "passkey" }], p)), false);
});

test("unlock: passkey first, the code field opens on request, busy blocks a second try", () => {
  let p = run([{ type: "checking" }, { type: "has-keyring", order: ["passkey", "recovery"] }]);
  assert.deepEqual(p, { mode: "unlock", order: ["passkey", "recovery"], busy: null, codeOpen: false, error: null });
  p = reduceKeyring(p, { type: "unlock-busy", via: "passkey" });
  assert.equal(p.busy, "passkey");
  assert.equal(reduceKeyring(p, { type: "unlock-busy", via: "code" }), p);
  assert.equal(reduceKeyring(p, { type: "open-code" }), p);
  p = reduceKeyring(p, { type: "unlock-failed", message: "No passkey." });
  assert.deepEqual([p.busy, p.error], [null, "No passkey."]);
  p = reduceKeyring(p, { type: "open-code" });
  assert.deepEqual([p.codeOpen, p.error], [true, null]);
  p = reduceKeyring(p, { type: "unlocked", via: "recovery" });
  assert.deepEqual(p, { mode: "unlocked", via: "recovery" });
});

test("a keyring with no passkey opens straight to the recovery code", () => {
  const p = run([{ type: "has-keyring", order: ["recovery"] }]);
  assert.equal(p.codeOpen, true);
});

test("a failed check shows an error with no ways in, and wallet sign-in stays hidden", () => {
  const p = run([{ type: "checking" }, { type: "check-failed", message: "RPC down" }]);
  assert.deepEqual(p, { mode: "unlock", order: [], busy: null, codeOpen: false, error: "RPC down" });
  assert.equal(walletSignInAllowed(p), false);
  assert.deepEqual(reduceKeyring({ mode: "off" }, { type: "check-failed", message: "x" }), { mode: "off" });
});

test("set-up walks its steps and can be cancelled until the save is under way", () => {
  let p = run([{ type: "no-keyring", hasPositions: false }, { type: "setup-begin", typeBackGroup: 3 }]);
  assert.equal(p.mode, "setup");
  assert.equal(p.typeBackGroup, 3);
  assert.equal(walletSignInAllowed(p), false);
  for (const action of [{ type: "start-passkey" }, { type: "passkey-ok" }, { type: "code-saved" }, { type: "typed-back-ok" }]) {
    p = reduceKeyring(p, { type: "setup", action });
  }
  assert.equal(p.setup.step, "saving");
  assert.deepEqual(reduceKeyring(p, { type: "setup-cancel" }), { mode: "choose", canSetUp: true, canMove: false });
  p = reduceKeyring(p, { type: "setup", action: { type: "save" } });
  assert.equal(reduceKeyring(p, { type: "setup-cancel" }), p, "no cancel while the wallet is signing");
  p = reduceKeyring(p, { type: "setup", action: { type: "saved" } });
  assert.equal(p.setup.step, "done");
  assert.equal(reduceKeyring(p, { type: "setup-cancel" }), p);
});

test("set-up actions outside set-up change nothing; copy has no empty strings", () => {
  const p = { mode: "choose", canSetUp: true, canMove: false };
  assert.equal(reduceKeyring(p, { type: "setup", action: { type: "passkey-ok" } }), p);
  assert.equal(reduceKeyring(p, { type: "unlock-busy", via: "passkey" }), p);
  for (const [k, v] of Object.entries(KEYRING_COPY)) assert.ok(v.length > 0, k);
});

test("a wallet with positions can move to a passkey once wallet sign-in has given its seed", () => {
  let p = run([{ type: "no-keyring", hasPositions: true }]);
  assert.equal(reduceKeyring(p, { type: "setup-begin", typeBackGroup: 1, migrate: true }), p, "not before wallet sign-in");
  p = reduceKeyring(p, { type: "legacy-ready" });
  assert.deepEqual(p, { mode: "choose", canSetUp: false, canMove: true });
  assert.equal(reduceKeyring(p, { type: "setup-begin", typeBackGroup: 1 }), p, "a plain set-up is still refused");
  p = reduceKeyring(p, { type: "setup-begin", typeBackGroup: 1, migrate: true });
  assert.equal(p.mode, "setup");
  assert.equal(p.migrate, true);
  assert.deepEqual(reduceKeyring(p, { type: "setup-cancel" }), { mode: "choose", canSetUp: false, canMove: true });
});

test("legacy-ready changes nothing for a new wallet or outside the choice", () => {
  const fresh = run([{ type: "no-keyring", hasPositions: false }]);
  assert.equal(reduceKeyring(fresh, { type: "legacy-ready" }), fresh);
  assert.equal(reduceKeyring(initialKeyringPanel, { type: "legacy-ready" }), initialKeyringPanel);
  const begun = reduceKeyring(fresh, { type: "setup-begin", typeBackGroup: 0 });
  assert.equal(begun.migrate, false);
});

test("unlock with a wallet signature: offered when the keyring has one, busy blocks the others", () => {
  let p = run([{ type: "checking" }, { type: "has-keyring", order: ["passkey", "wallet", "recovery"] }]);
  assert.deepEqual(p.order, ["passkey", "wallet", "recovery"]);
  p = reduceKeyring(p, { type: "unlock-busy", via: "wallet" });
  assert.equal(p.busy, "wallet");
  assert.equal(reduceKeyring(p, { type: "unlock-busy", via: "passkey" }), p);
  p = reduceKeyring(p, { type: "unlocked", via: "wallet" });
  assert.deepEqual(p, { mode: "unlocked", via: "wallet" });
  assert.equal(walletSignInAllowed(p), false, "the old sign-in stays hidden: the SIWS signature opens the keyring instead");
  assert.ok(KEYRING_COPY.walletButton && KEYRING_COPY.walletNote && KEYRING_COPY.unstableUseSetup);
});
