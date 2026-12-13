// passkey.ts against a fake navigator.credentials: what is asked of the browser, and which results are refused.
import test from "node:test";
import assert from "node:assert/strict";
import { createPasskey, getPasskeyPrf, iosWithPrfBug, passkeyErrorFrom, PasskeyError, PASSKEY_ERROR_COPY } from "../dist/zk/passkey.js";

const fill = (n, v) => new Uint8Array(n).fill(v);
const prfInput = fill(32, 7);
const RAW = fill(16, 0xaa);
const OUT = fill(32, 0x42);

/** Authenticator data: 32-byte RP id hash, then the flags byte, then a 4-byte counter. */
const authData = (flags) => { const d = new Uint8Array(37); d[32] = flags; return d.buffer; };
const UP_UV = 0x05;

function cred({ rawId = RAW, flags = UP_UV, prf = { enabled: true, results: { first: OUT.buffer.slice(0) } }, create = false } = {}) {
  const response = create ? { getAuthenticatorData: () => authData(flags) } : { authenticatorData: authData(flags) };
  return { type: "public-key", rawId: rawId.buffer.slice(0), response, getClientExtensionResults: () => (prf === null ? {} : { prf }) };
}

function fake({ create, get } = {}) {
  const calls = { create: [], get: [] };
  return {
    calls,
    create: async (o) => { calls.create.push(o); if (create instanceof Error) throw create; return typeof create === "function" ? create(o) : create; },
    get: async (o) => { calls.get.push(o); if (get instanceof Error) throw get; return typeof get === "function" ? get(o) : get; },
  };
}
const domErr = (name) => Object.assign(new Error(name), { name });
const code = async (p) => { try { await p; } catch (e) { assert.ok(e instanceof PasskeyError, String(e)); return e.code; } assert.fail("expected a PasskeyError"); };
const bytes = (b) => new Uint8Array(b);

const createParams = (credentials, extra = {}) => ({ rpId: "example.test", rpName: "Ringside", userId: fill(32, 1), userName: "AbC…xyz", prfInput, credentials, ...extra });

test("createPasskey asks for a discoverable, user-verified passkey with PRF, and returns its output", async () => {
  const c = fake({ create: cred({ create: true }) });
  const r = await createPasskey(createParams(c, { exclude: [fill(8, 3)], challenge: fill(32, 9) }));
  assert.deepEqual([r.rawId, r.prfOutput], [RAW, OUT]);
  const pk = c.calls.create[0].publicKey;
  assert.deepEqual(pk.rp, { id: "example.test", name: "Ringside" });
  assert.equal(pk.authenticatorSelection.userVerification, "required");
  assert.equal(pk.authenticatorSelection.residentKey, "required");
  assert.deepEqual(bytes(pk.extensions.prf.eval.first), prfInput);
  assert.deepEqual(bytes(pk.challenge), fill(32, 9));
  assert.deepEqual(bytes(pk.excludeCredentials[0].id), fill(8, 3));
  assert.deepEqual(pk.pubKeyCredParams.map((x) => x.alg), [-7, -257]);
  assert.equal(c.calls.get.length, 0, "no second prompt when the output came back");
});

test("createPasskey: PRF enabled but no output (older Windows browsers) asks once more with get() for that passkey", async () => {
  const c = fake({ create: cred({ create: true, prf: { enabled: true } }), get: cred() });
  const r = await createPasskey(createParams(c));
  assert.deepEqual([r.rawId, r.prfOutput], [RAW, OUT]);
  assert.equal(c.calls.get.length, 1);
  const g = c.calls.get[0].publicKey;
  assert.deepEqual(g.allowCredentials.map((a) => bytes(a.id)), [RAW]);
  assert.equal(g.userVerification, "required");
  assert.deepEqual(bytes(g.extensions.prf.eval.first), prfInput);
});

test("createPasskey refuses providers without PRF", async () => {
  assert.equal(await code(createPasskey(createParams(fake({ create: cred({ create: true, prf: null }) })))), "no-prf");
  assert.equal(await code(createPasskey(createParams(fake({ create: cred({ create: true, prf: { enabled: false } }) })))), "no-prf");
  // Enabled at registration, but the follow-up get() still gives nothing.
  assert.equal(await code(createPasskey(createParams(fake({ create: cred({ create: true, prf: { enabled: true } }), get: cred({ prf: { enabled: true } }) })))), "no-prf");
});

test("createPasskey refuses a passkey that skipped user verification", async () => {
  assert.equal(await code(createPasskey(createParams(fake({ create: cred({ create: true, flags: 0x01 }) })))), "not-verified");
});

test("getPasskeyPrf: discoverable by default, checks UV and the output size", async () => {
  const c = fake({ get: cred() });
  const r = await getPasskeyPrf({ rpId: "example.test", prfInput, credentials: c });
  assert.deepEqual([r.rawId, r.prfOutput], [RAW, OUT]);
  assert.deepEqual(c.calls.get[0].publicKey.allowCredentials, []);
  assert.equal(c.calls.get[0].publicKey.rpId, "example.test");

  const g = (o) => getPasskeyPrf({ rpId: "example.test", prfInput, credentials: fake({ get: cred(o) }) });
  assert.equal(await code(g({ flags: 0x01 })), "not-verified", "UP without UV");
  assert.equal(await code(g({ flags: 0x04 })), "not-verified", "UV without UP");
  assert.equal(await code(g({ prf: { enabled: true, results: { first: fill(31, 1).buffer } } })), "bad-result");
  assert.equal(await code(g({ prf: {} })), "no-prf");
  assert.equal(await code(g({ prf: null })), "no-prf");
  assert.equal(await code(g({ rawId: new Uint8Array(0) })), "bad-result");
  // Missing authenticator data on get() is refused: UV cannot be shown.
  const noData = cred(); noData.response = {};
  assert.equal(await code(getPasskeyPrf({ rpId: "x", prfInput, credentials: fake({ get: noData }) })), "bad-result");
});

test("getPasskeyPrf with an allow list refuses a different passkey", async () => {
  const c = fake({ get: cred({ rawId: fill(16, 0xbb) }) });
  assert.equal(await code(getPasskeyPrf({ rpId: "x", prfInput, allow: [RAW], credentials: c })), "bad-result");
});

test("browser errors map to plain codes and copy", async () => {
  const g = (err) => getPasskeyPrf({ rpId: "x", prfInput, credentials: fake({ get: err }) });
  assert.equal(await code(g(domErr("NotAllowedError"))), "cancelled");
  assert.equal(await code(g(domErr("AbortError"))), "cancelled");
  assert.equal(await code(g(domErr("SecurityError"))), "wrong-site");
  assert.equal(await code(g(domErr("NotSupportedError"))), "unsupported");
  assert.equal(await code(g(domErr("Weird"))), "failed");
  assert.equal(await code(getPasskeyPrf({ rpId: "x", prfInput, credentials: fake({ get: null }) })), "cancelled");
  assert.equal(await code(createPasskey(createParams(fake({ create: domErr("InvalidStateError") })))), "already-enrolled");
  assert.equal(passkeyErrorFrom(domErr("NotAllowedError")).message, PASSKEY_ERROR_COPY.cancelled);
  for (const [k, v] of Object.entries(PASSKEY_ERROR_COPY)) assert.ok(v.length > 10 && !/undefined/.test(v), k);
});

test("no navigator.credentials means unsupported; inputs are checked", async () => {
  assert.equal(await code(getPasskeyPrf({ rpId: "x", prfInput })), "unsupported");
  await assert.rejects(getPasskeyPrf({ rpId: "x", prfInput: fill(31, 1), credentials: fake({ get: cred() }) }), /prfInput/);
  await assert.rejects(createPasskey(createParams(fake({ create: cred({ create: true }) }), { userId: fill(65, 1) })), /userId/);
});

test("iosWithPrfBug flags iOS 18.0 to 18.3 only", () => {
  const ua = (v) => `Mozilla/5.0 (iPhone; CPU iPhone OS ${v} like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1`;
  assert.equal(iosWithPrfBug(ua("18_0")), true);
  assert.equal(iosWithPrfBug(ua("18_3_1")), true);
  assert.equal(iosWithPrfBug(ua("18_4")), false);
  assert.equal(iosWithPrfBug(ua("17_6")), false);
  assert.equal(iosWithPrfBug(ua("26_1")), false);
  assert.equal(iosWithPrfBug("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/147.0"), false);
});
