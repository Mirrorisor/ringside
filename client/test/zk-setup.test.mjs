// setup.ts: setting up a keyring for a new wallet, against a fake authenticator.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Keypair } from "@solana/web3.js";
import {
  checkPasskeySite, RINGSIDE_PASSKEY_RP_ID, startSetup, confirmRecoveryCode, enrollPasskey, finishSetup, wipeSetup, setupPrfInput, setupReducer, initialSetupState,
  SetupError, SETUP_COPY, GROUP_WORDS, RECOVERY_GROUPS, shortAddress,
} from "../dist/zk/setup.js";
import { unlock, deriveKek, deriveKeysV2, parseRecoveryCode, waysIn, passkeyEnvelopeId, ENVELOPE_LEN, SECRET_BOX_LEN } from "../dist/zk/keyring.js";
import { PasskeyError } from "../dist/zk/passkey.js";
import { MEMO_KEY_V2 } from "../dist/zk/memo.js";

const owner = Keypair.generate().publicKey;
const ctx = { program: Keypair.generate().publicKey, cluster: "devnet", owner };
const RAW = new Uint8Array(16).fill(0xaa);
const authData = () => { const d = new Uint8Array(37); d[32] = 0x05; return d.buffer; };
const buf = (u) => u.slice().buffer;

/** A fake authenticator: PRF output is a hash of the credential id and the input, like a real one is a keyed function of both. */
function authenticator({ rawId = RAW, prf = (id, input) => createHash("sha256").update(id).update(input).digest(), getRawId } = {}) {
  const calls = { create: [], get: [] };
  let n = 0;
  const cred = (id, input, create) => ({
    type: "public-key", rawId: buf(id),
    response: create ? { getAuthenticatorData: authData } : { authenticatorData: authData() },
    getClientExtensionResults: () => ({ prf: { enabled: true, results: { first: buf(new Uint8Array(prf(id, input, n++))) } } }),
  });
  return {
    calls,
    create: async (o) => { calls.create.push(o); return cred(rawId, new Uint8Array(o.publicKey.extensions.prf.eval.first), true); },
    get: async (o) => { calls.get.push(o); return cred(getRawId ?? rawId, new Uint8Array(o.publicKey.extensions.prf.eval.first), false); },
  };
}

const groupOf = (d) => d.recovery.code.split("-")[d.typeBackGroup];
const code = async (p) => { try { await p; } catch (e) { return e.code; } assert.fail("expected an error"); };

test("checkPasskeySite: missing setting, wrong host and subdomains", () => {
  assert.deepEqual(checkPasskeySite(undefined, "ringside.example"), { ok: false, code: "site-not-set" });
  assert.deepEqual(checkPasskeySite("  ", "ringside.example"), { ok: false, code: "site-not-set" });
  assert.deepEqual(checkPasskeySite("ringside.example", "ringside.example"), { ok: true, rpId: "ringside.example" });
  assert.deepEqual(checkPasskeySite("Ringside.Example.", "pilot.ringside.example"), { ok: true, rpId: "ringside.example" });
  assert.deepEqual(checkPasskeySite("ringside.example", "evilringside.example"), { ok: false, code: "wrong-host" });
  assert.deepEqual(checkPasskeySite("pilot.ringside.example", "ringside.example"), { ok: false, code: "wrong-host" });
  assert.deepEqual(checkPasskeySite("ringside..example", "ringside..example"), { ok: false, code: "wrong-host" });
  assert.deepEqual(checkPasskeySite("off", "ringside.example"), { ok: false, code: "site-not-set" });
});

test("Ringside's passkey domain is the app's host: it and hosts under it, nothing else", () => {
  assert.equal(RINGSIDE_PASSKEY_RP_ID, "app.ringsideperps.com");
  for (const host of ["app.ringsideperps.com", "APP.RingsidePerps.com.", "pilot.app.ringsideperps.com"])
    assert.deepEqual(checkPasskeySite(RINGSIDE_PASSKEY_RP_ID, host), { ok: true, rpId: "app.ringsideperps.com" });
  const refused = {
    "the root domain": "ringsideperps.com", "a sibling subdomain": "www.ringsideperps.com", "another sibling": "private.ringsideperps.com",
    "a look-alike": "app.ringsidperps.com", "a suffix look-alike": "evilapp.ringsideperps.com", "a longer domain": "app.ringsideperps.com.evil.example",
    "a dash look-alike": "app-ringsideperps.com", localhost: "localhost",
  };
  for (const [what, host] of Object.entries(refused)) assert.deepEqual(checkPasskeySite(RINGSIDE_PASSKEY_RP_ID, host), { ok: false, code: "wrong-host" }, what);
});

test("a full set-up: passkey, type-back, sealed keyring that opens both ways to the same root", async () => {
  const d = startSetup(ctx);
  assert.ok(d.typeBackGroup >= 0 && d.typeBackGroup < RECOVERY_GROUPS);
  assert.equal(d.recovery.code.split("-").length, RECOVERY_GROUPS);
  const auth = authenticator();
  await enrollPasskey(d, { rpId: "ringside.example", credentials: auth });

  // The passkey is made for this wallet with this keyring's PRF input, then tested once with get() for that passkey only.
  const pk = auth.calls.create[0].publicKey;
  // A random id per passkey (the same id would replace the wallet's earlier passkey), and a name that still says which wallet.
  assert.equal(new Uint8Array(pk.user.id).length, 32);
  assert.notDeepEqual(new Uint8Array(pk.user.id), owner.toBytes());
  assert.match(pk.user.name, /^devnet \S+ \d{4}-\d{2}-\d{2} #[0-9a-f]{6}$/);
  assert.ok(pk.user.name.includes(shortAddress(owner)));
  assert.deepEqual(new Uint8Array(pk.extensions.prf.eval.first), setupPrfInput(d));
  assert.equal(auth.calls.get.length, 1);
  assert.deepEqual(auth.calls.get[0].publicKey.allowCredentials.map((a) => new Uint8Array(a.id)), [RAW]);

  assert.throws(() => finishSetup(d), (e) => e instanceof SetupError && e.code === "not-ready");
  assert.deepEqual(confirmRecoveryCode(d, groupOf(d).toLowerCase()), { ok: true });

  const r = finishSetup(d);
  assert.equal(r.onChain.secrets.length, SECRET_BOX_LEN);
  assert.ok(r.onChain.envelopes.every((e) => e.length === ENVELOPE_LEN));
  assert.deepEqual(waysIn(r.onChain.envelopes), { passkey: 1, recovery: 1, wallet: 0 });

  // A later unlock from chain data alone: the passkey's output for the stored salt, or the written-down code.
  const keyring = { envelopes: r.onChain.envelopes, secrets: r.onChain.secrets };
  const prf = createHash("sha256").update(RAW).update(setupPrfInput(d)).digest();
  const byPasskey = unlock(ctx, keyring, "passkey", deriveKek("passkey", new Uint8Array(prf), r.onChain.salt), RAW);
  const parsed = parseRecoveryCode(d.recovery.code);
  const byCode = unlock(ctx, keyring, "recovery", deriveKek("recovery", parsed.secret, r.onChain.salt));
  assert.deepEqual(byPasskey.payload.root, d.root);
  assert.deepEqual(byCode.payload.root, d.root);
  assert.equal(byPasskey.payload.prev, null);

  assert.deepEqual(r.keys.memoKey, deriveKeysV2(d.root).memoKey);
  assert.equal(r.keys.masterSecret, deriveKeysV2(d.root).masterSecret);
  assert.deepEqual(r.memo, { memoKey: r.keys.memoKey, keyVersion: MEMO_KEY_V2 });
  assert.deepEqual(passkeyEnvelopeId(RAW), r.onChain.envelopes[0].slice(1, 33));

  // The keyring is bound to this wallet: another owner's context opens nothing.
  const other = { ...ctx, owner: Keypair.generate().publicKey };
  assert.equal(unlock(other, keyring, "recovery", deriveKek("recovery", parsed.secret, r.onChain.salt)), null);
});

test("type-back: forgiving about case, spaces and look-alike letters; refuses the wrong group or length", () => {
  const d = startSetup(ctx, { typeBackGroup: 2 });
  const want = groupOf(d);
  const other = d.recovery.code.split("-")[3];
  assert.deepEqual(confirmRecoveryCode(d, want.slice(0, 3)), { ok: false, reason: "length" });
  if (other !== want) assert.deepEqual(confirmRecoveryCode(d, other), { ok: false, reason: "mismatch" });
  assert.equal(d.codeConfirmed, false);
  const sloppy = ` ${want.toLowerCase().replace(/0/g, "o").replace(/1/g, "l").split("").join(" ")} `;
  assert.deepEqual(confirmRecoveryCode(d, sloppy), { ok: true });
  assert.equal(d.codeConfirmed, true);
  assert.throws(() => startSetup(ctx, { typeBackGroup: 7 }), /range/);
});

test("a passkey whose second answer differs is refused, and nothing is kept", async () => {
  const d = startSetup(ctx);
  const auth = authenticator({ prf: (id, input, n) => createHash("sha256").update(id).update(input).update(Uint8Array.of(n)).digest() });
  assert.equal(await code(enrollPasskey(d, { rpId: "ringside.example", credentials: auth })), "passkey-changed");
  assert.equal(d.passkey, null);
});

test("a different passkey answering the test is refused by passkey.ts", async () => {
  const d = startSetup(ctx);
  const auth = authenticator({ getRawId: new Uint8Array(16).fill(0xbb) });
  const e = await enrollPasskey(d, { rpId: "ringside.example", credentials: auth }).catch((x) => x);
  assert.ok(e instanceof PasskeyError);
  assert.equal(e.code, "bad-result");
  assert.equal(d.passkey, null);
});

test("an iPhone on iOS 18.0 to 18.3 is refused before any prompt", async () => {
  const d = startSetup(ctx);
  const auth = authenticator();
  const ua = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1";
  assert.equal(await code(enrollPasskey(d, { rpId: "ringside.example", credentials: auth, userAgent: ua })), "old-ios");
  assert.equal(auth.calls.create.length, 0);
});

test("wipeSetup zeroes the secrets and the draft can't be finished after", async () => {
  const d = startSetup(ctx);
  await enrollPasskey(d, { rpId: "ringside.example", credentials: authenticator() });
  confirmRecoveryCode(d, groupOf(d));
  const root = d.root, key = d.keyringKey, secret = d.recovery.secret, prf = d.passkey.prfOutput;
  wipeSetup(d);
  for (const b of [root, key, secret, prf]) assert.ok(b.every((x) => x === 0));
  assert.equal(d.recovery.code, "");
  assert.throws(() => finishSetup(d), (e) => e.code === "not-ready");
});

test("the set-up screen moves only forward through its steps, and an error stays on its step", () => {
  let s = initialSetupState;
  const go = (a) => (s = setupReducer(s, a));
  assert.deepEqual(go({ type: "code-saved" }), initialSetupState, "out of order: unchanged");
  go({ type: "start-passkey" });
  assert.deepEqual(s, { step: "passkey", busy: true, error: null });
  go({ type: "failed", message: "closed" });
  assert.deepEqual(s, { step: "passkey", busy: false, error: "closed" });
  go({ type: "start-passkey" });
  go({ type: "passkey-ok" });
  assert.equal(s.step, "show-code");
  go({ type: "code-saved" });
  go({ type: "back-to-code" });
  assert.equal(s.step, "show-code");
  go({ type: "code-saved" });
  go({ type: "typed-back-ok" });
  assert.equal(s.step, "saving");
  assert.equal(setupReducer(s, { type: "saved" }), s, "can't be saved before signing starts");
  go({ type: "save" });
  assert.equal(setupReducer(s, { type: "save" }), s, "no second signature while one is open");
  go({ type: "saved" });
  assert.deepEqual(s, { step: "done", busy: false, error: null });
  assert.deepEqual(go({ type: "reset" }), initialSetupState);
});

test("copy: every step has a title, the type-back prompt names the group", () => {
  for (const c of Object.values(SETUP_COPY)) assert.ok(c.title && c.body);
  assert.ok(SETUP_COPY["type-back"].body.includes("{group}"));
  assert.equal(GROUP_WORDS.length, RECOVERY_GROUPS);
});
