// Passkey hardening: one passkey per enrolment, the one rule for opening, unknown network results, honest copy and the build switches.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Keypair } from "@solana/web3.js";
import { startSetup, enrollPasskey, confirmRecoveryCode, finishSetup, RINGSIDE_PASSKEY_RP_ID } from "../dist/zk/setup.js";
import { addPasskey, unlockWithRecoveryCode } from "../dist/zk/waysin.js";
import { openGate, OPEN_GATE_COPY } from "../dist/zk/page/opengate.js";
import { passkeyGate, reduceKeyring, initialKeyringPanel, KEYRING_COPY } from "../dist/zk/page/keyring.js";
import * as keyringPage from "../dist/zk/page/keyring.js";
import { MANAGE_COPY } from "../dist/zk/page/manage.js";

const ctx = { program: Keypair.generate().publicKey, cluster: "devnet", owner: Keypair.generate().publicKey };
const authData = () => { const d = new Uint8Array(37); d[32] = 0x05; return d.buffer; };
const buf = (u) => u.slice().buffer;

/** A fake authenticator that keeps one discoverable passkey per user.id, as WebAuthn says: the same id replaces. */
function authenticator() {
  const byUser = new Map(), names = [], ids = [];
  const cred = (id, input, create) => ({
    type: "public-key", rawId: buf(id),
    response: create ? { getAuthenticatorData: authData } : { authenticatorData: authData() },
    getClientExtensionResults: () => ({ prf: { enabled: true, results: { first: buf(new Uint8Array(createHash("sha256").update(id).update(input).digest())) } } }),
  });
  return {
    byUser, names, ids,
    create: async (o) => {
      const user = new Uint8Array(o.publicKey.user.id), id = crypto.getRandomValues(new Uint8Array(16));
      ids.push(user); names.push(o.publicKey.user.name);
      byUser.set(Buffer.from(user).toString("hex"), id);
      return cred(id, new Uint8Array(o.publicKey.extensions.prf.eval.first), true);
    },
    get: async (o) => cred(new Uint8Array(o.publicKey.allowCredentials[0].id), new Uint8Array(o.publicKey.extensions.prf.eval.first), false),
  };
}

async function setUp(auth) {
  const d = startSetup(ctx);
  await enrollPasskey(d, { rpId: "ringside.example", credentials: auth });
  confirmRecoveryCode(d, d.recovery.code.split("-")[d.typeBackGroup]);
  const r = finishSetup(d);
  const k = { version: 1n, ...r.onChain };
  return { k, u: unlockWithRecoveryCode(ctx, k, d.recovery.code) };
}

test("every passkey gets its own random user.id, never the wallet address, and a name that tells it apart", async () => {
  const auth = authenticator();
  const { k, u } = await setUp(auth);
  await addPasskey(ctx, k, u, { rpId: "ringside.example", credentials: auth });
  await setUp(auth); // the same wallet set up again (new program id or cluster)
  assert.equal(auth.byUser.size, 3, "no passkey replaced another");
  for (const id of auth.ids) {
    assert.equal(id.length, 32);
    assert.notDeepEqual(id, ctx.owner.toBytes());
  }
  assert.equal(new Set(auth.names).size, 3);
  for (const n of auth.names) assert.match(n, /devnet .*\d{4}-\d{2}-\d{2}/);
});

const env = async () => (await setUp(authenticator())).k.envelopes;
const base = { passkeysOn: true, keyringKeys: false, firstOpen: false, envelopes: null, walletChanged: false, setupPending: false, keysStale: false, setupsPaused: false };
const reason = (f) => { const g = openGate({ ...base, ...f }); return g.ok ? "ok" : g.reason; };

test("open rule: never while a set-up is in progress", () => {
  assert.equal(reason({ setupPending: true }), "setup-pending");
});
test("open rule: never after the wallet or the keys in use changed", async () => {
  assert.equal(reason({ walletChanged: true }), "wallet-changed");
  assert.equal(reason({ walletChanged: true, keyringKeys: true, envelopes: await env() }), "wallet-changed");
});
test("open rule: wallet sign-in keys never open once the wallet has a keyring, passkeys on or off", async () => {
  const envelopes = await env();
  assert.equal(reason({ envelopes }), "keyring-here");
  assert.equal(reason({ envelopes, passkeysOn: false }), "keyring-off");
  assert.equal(reason({ envelopes, passkeysOn: false, keyringKeys: true }), "keyring-off");
});
test("open rule: keyring keys open only if the keyring still holds them", async () => {
  const envelopes = await env();
  assert.equal(reason({ keyringKeys: true, envelopes }), "ok");
  assert.equal(reason({ keyringKeys: true, envelopes, keysStale: true }), "keys-stale");
});
test("open rule: a new wallet is told set-ups are paused, not to set one up", () => {
  assert.equal(reason({ firstOpen: true, setupsPaused: true }), "setups-paused");
  for (const v of Object.values(OPEN_GATE_COPY)) assert.ok(v.length > 0);
});

test("the passkey domain is the one constant: a build naming any other domain has passkeys off", () => {
  const o = { hostname: "app.example.com", cluster: "devnet", siteOk: true, configured: true };
  assert.equal(passkeyGate({ ...o, setting: "example.com" }).on, false);
  assert.equal(passkeyGate({ ...o, setting: RINGSIDE_PASSKEY_RP_ID, hostname: "app.ringsideperps.com" }).on, true);
  assert.equal(passkeyGate({ ...o, setting: "localhost", hostname: "localhost" }).on, true);
  assert.match(readFileSync(new URL("../src/zk/setup.ts", import.meta.url), "utf8"), /NEVER CHANGE/);
});

test("set-ups have their own build switch, on unless the build says off", () => {
  const f = keyringPage.passkeySetupsOn;
  for (const s of [undefined, "", "on", "1"]) assert.equal(f(s), true, `${s}`);
  for (const s of ["off", "OFF", "0", "false", " no "]) assert.equal(f(s), false, s);
});

test("with set-ups paused the card offers none, and unlocking is unchanged", () => {
  const p = reduceKeyring(initialKeyringPanel, { type: "no-keyring", hasPositions: false, setupsPaused: true });
  assert.equal(p.paused, true);
  assert.equal(reduceKeyring(p, { type: "setup-begin", typeBackGroup: 1 }), p);
  const q = reduceKeyring({ ...p, canSetUp: false }, { type: "legacy-ready" });
  assert.equal(q.canMove, false);
  assert.equal(reduceKeyring(p, { type: "has-keyring", order: ["passkey", "recovery"] }).mode, "unlock");
});

test("with passkeys off a keyring is still shown, without the passkey button", () => {
  const p = reduceKeyring(initialKeyringPanel, { type: "has-keyring", order: ["passkey", "wallet", "recovery"], noPasskeys: true });
  assert.deepEqual(p.order, ["wallet", "recovery"]);
  assert.equal(p.noPasskeys, true);
  assert.ok(KEYRING_COPY.passkeysOff);
});

test("copy never says a new code or a removal locks out someone who has the old one", () => {
  const all = Object.values(MANAGE_COPY).join(" ");
  assert.doesNotMatch(all, /old (one|code) (no longer works|stops working)|can't unlock your positions|can no longer open your positions/i);
  for (const k of ["newCodeBody", "codeReplaced", "removeAsk", "removed", "passkeyOnlyBody", "dropOldBody", "dropOldBodyRotated", "rekeyLimits", "rekeyDone"]) assert.match(MANAGE_COPY[k], /(does not|doesn't|won't) lock out|can still read/i, k);
  for (const c of [MANAGE_COPY.leaked, KEYRING_COPY.leaked]) {
    assert.match(c, /close your open positions/i);
    assert.match(c, /new wallet/i);
  }
});

// ---- unknown network results ----
const { resolveChange, sendFate, markFate } = await import("../dist/zk/page/outcome.js").catch(() => ({}));

const down = async () => { throw new Error("down"); };
/** `now` is the confirmed read, `final` the block height and keyring at finalized. */
const ask = (now, final, o = {}) => resolveChange({ fate: { mayLand: true, lastValidBlockHeight: 100 }, expectedVersion: 7n, applied: (x) => x.has, ...o, read: now, final });
const k = (version, has = false) => async () => ({ version, has });
const at = (height, read) => async () => ({ height, k: await read() });

test("a lost reply is resolved from the chain: landed, not landed, or not known yet", async () => {
  assert.equal(await ask(k(8n, true), down), "landed");
  assert.equal(await ask(down, at(101, k(8n, true))), "landed");
  assert.equal(await ask(k(7n), at(50, k(7n))), "unknown", "the blockhash can still be used");
  assert.equal(await ask(k(7n), at(100, k(7n))), "unknown", "height 100 is still valid");
  assert.equal(await ask(k(7n), at(101, k(7n))), "not-landed", "expired, and a finalized read past it shows the old version");
});

test("one read never says a change did not land", async () => {
  assert.equal(await ask(k(9n), at(50, k(9n))), "unknown", "a moved version before expiry");
  assert.equal(await ask(k(6n), at(101, k(6n))), "unknown", "a node that is behind");
  assert.equal(await ask(k(7n), at(101, async () => null)), "not-landed", "closed: the change needs the account");
  assert.equal(await ask(down, down), "unknown");
  assert.equal(await ask(k(7n), down), "unknown");
  assert.equal(await ask(k(9n), at(101, k(9n))), "not-landed", "expired and moved past: it never can");
});

test("a transaction that was never sent did not land; an error without a fate may have", async () => {
  const e = markFate(new Error("User rejected"), { mayLand: false, lastValidBlockHeight: 0 });
  assert.equal(sendFate(e).mayLand, false);
  assert.equal(sendFate(new Error("boom")).mayLand, true);
  assert.equal(await ask(down, down, { fate: sendFate(e) }), "not-landed");
});

test("a new keyring that lost to another one is settled only after expiry", async () => {
  const fresh = { expectedVersion: null };
  assert.equal(await ask(k(1n), at(50, k(1n)), fresh), "unknown");
  assert.equal(await ask(k(1n), at(101, k(1n)), fresh), "not-landed");
  assert.equal(await ask(async () => null, at(101, async () => null), fresh), "not-landed");
  assert.equal(await ask(async () => null, at(50, async () => null), fresh), "unknown");
});

test("once a signed transaction was handed to the RPC, no error from it says it was not sent", () => {
  const main = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  const send = main.slice(main.indexOf("async function send(ixs"), main.indexOf("const outcomeOf"));
  assert.match(send, /mayLand: true/);
  assert.equal(send.match(/mayLand: false/g).length, 1, "only the starting value, before anything was broadcast");
  assert.match(main.slice(main.indexOf("const outcomeOf"), main.indexOf("// ---- proving files")), /getEpochInfo\("finalized"\)[\s\S]*minContextSlot/);
});
