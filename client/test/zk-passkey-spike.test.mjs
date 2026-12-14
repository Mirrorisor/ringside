// Passkey spike (passkey plan PR 0): the checks behind app/passkey-spike.html, against fake credentials and wallets.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  SPIKE_RP_ID, SPIKE_PRF_INPUT_A, SPIKE_PRF_INPUT_B, fingerprint, rpIdCovers, iosVersion, iosPrfBug, readDevice,
  createOptions, getOptions, observe, callError, prfVerdict, VERDICT_COPY, isSiwsDomain, siwsText, lookalikeDomain,
  signAttempt, walletVerdict, buildReport, deviceRow, walletRows,
} from "../dist/zk/passkey-spike.js";

const bytes = (n, fill) => new Uint8Array(n).fill(fill);
const hex = (u) => Buffer.from(u).toString("hex");
const u8 = (b) => new Uint8Array(b);

/** Authenticator data with the given flags byte (rpIdHash, flags, counter). */
const authData = (flags) => { const d = new Uint8Array(37); d[32] = flags; return d.buffer; };
const UP = 0x01, UV = 0x04, BE = 0x08, BS = 0x10;

/** A fake PublicKeyCredential as create() or get() returns it. */
function cred({ id = 7, flags = UP | UV | BE | BS, enabled, first, second, create = false, attachment = "platform" } = {}) {
  const response = create
    ? { getAuthenticatorData: () => authData(flags), getTransports: () => ["internal", "hybrid"] }
    : { authenticatorData: authData(flags) };
  return {
    type: "public-key", rawId: bytes(16, id).buffer, authenticatorAttachment: attachment, response,
    getClientExtensionResults: () => ({ prf: { ...(enabled === undefined ? {} : { enabled }), ...(first || second ? { results: { ...(first ? { first: first.buffer } : {}), ...(second ? { second: second.buffer } : {}) } } : {}) } }),
  };
}
const A = bytes(32, 0xa1), B = bytes(32, 0xb2);

test("the RP ID is ringsideperps.com and covers the app's subdomain only", () => {
  assert.equal(SPIKE_RP_ID, "ringsideperps.com");
  assert.equal(rpIdCovers(SPIKE_RP_ID, "app.ringsideperps.com"), true);
  assert.equal(rpIdCovers(SPIKE_RP_ID, "ringsideperps.com"), true);
  assert.equal(rpIdCovers(SPIKE_RP_ID, "APP.RingsidePerps.com:443"), true);
  for (const h of ["evilringsideperps.com", "ringsideperps.com.evil.example", "ringsideperps.co", "localhost", ""]) assert.equal(rpIdCovers(SPIKE_RP_ID, h), false, h);
  assert.equal(rpIdCovers("localhost", "localhost"), true);
  assert.equal(rpIdCovers("https://ringsideperps.com", "ringsideperps.com"), false, "an origin is not an RP ID");
});

test("the PRF inputs are fixed spike-only constants, distinct and 32 bytes", () => {
  assert.equal(SPIKE_PRF_INPUT_A.length, 32);
  assert.equal(hex(SPIKE_PRF_INPUT_A), createHash("sha256").update("ringside-spike/prf/a").digest("hex"));
  assert.equal(hex(SPIKE_PRF_INPUT_B), createHash("sha256").update("ringside-spike/prf/b").digest("hex"));
  assert.notEqual(hex(SPIKE_PRF_INPUT_A), hex(SPIKE_PRF_INPUT_B));
});

test("iOS 18.0 to 18.3 is flagged for the cross-device PRF bug, 18.4 and later are not", () => {
  const ua = (v) => `Mozilla/5.0 (iPhone; CPU iPhone OS ${v} like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1`;
  assert.equal(iosVersion(ua("18_3")), "18.3");
  assert.equal(iosPrfBug(ua("18_0")), true);
  assert.equal(iosPrfBug(ua("18_3")), true);
  assert.equal(iosPrfBug(ua("18_4")), false);
  assert.equal(iosPrfBug(ua("17_6")), false);
  assert.equal(iosVersion("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/147.0"), null);
});

test("readDevice records the capability flag without trusting it, and survives a browser that throws", async () => {
  const d = await readDevice("UA", "MacIntel", { getClientCapabilities: async () => ({ "extension:prf": true }), isUserVerifyingPlatformAuthenticatorAvailable: async () => true });
  assert.deepEqual([d.prfCapability, d.platformAuthenticator], [true, true]);
  const e = await readDevice("UA", "", { getClientCapabilities: async () => { throw new Error("x"); } });
  assert.deepEqual([e.prfCapability, e.platformAuthenticator], [null, null]);
  const none = await readDevice("UA", "", undefined);
  assert.equal(none.prfCapability, null);
});

test("create options match the real set-up: discoverable, user verification required, PRF input A, no attestation", () => {
  const o = createOptions({ rpId: SPIKE_RP_ID, userId: bytes(16, 1), userName: "ringside-test", challenge: bytes(32, 9) }).publicKey;
  assert.equal(o.rp.id, "ringsideperps.com");
  assert.equal(o.authenticatorSelection.userVerification, "required");
  assert.equal(o.authenticatorSelection.residentKey, "required");
  assert.equal(o.attestation, "none");
  assert.deepEqual(o.pubKeyCredParams.map((p) => p.alg), [-7, -257]);
  assert.equal(hex(u8(o.extensions.prf.eval.first)), hex(SPIKE_PRF_INPUT_A));
  assert.equal(o.extensions.prf.eval.second, undefined);
});

test("get options ask for inputs A and B, and limit to one passkey only when asked", () => {
  const any = getOptions({ rpId: SPIKE_RP_ID }).publicKey;
  assert.equal(any.rpId, "ringsideperps.com");
  assert.equal(any.userVerification, "required");
  assert.equal(any.allowCredentials, undefined);
  assert.equal(hex(u8(any.extensions.prf.eval.first)), hex(SPIKE_PRF_INPUT_A));
  assert.equal(hex(u8(any.extensions.prf.eval.second)), hex(SPIKE_PRF_INPUT_B));
  const one = getOptions({ rpId: SPIKE_RP_ID, allow: [bytes(16, 7)] }).publicKey;
  assert.equal(one.allowCredentials.length, 1);
  assert.equal(hex(u8(one.allowCredentials[0].id)), hex(bytes(16, 7)));
});

test("observe reads flags, transports and PRF results, and keeps only fingerprints of secrets", () => {
  const c = observe("create", cred({ create: true, enabled: true, first: A }));
  assert.deepEqual([c.userPresent, c.userVerified, c.backupEligible, c.backedUp], [true, true, true, true]);
  assert.deepEqual(c.transports, ["internal", "hybrid"]);
  assert.equal(c.attachment, "platform");
  assert.equal(c.prfEnabled, true);
  assert.equal(c.firstLength, 32);
  assert.equal(c.first, fingerprint(A));
  assert.equal(c.first.length, 16);
  assert.equal(c.credential, fingerprint(bytes(16, 7)));
  assert.ok(!JSON.stringify(c).includes(hex(A)), "the raw PRF output never appears");
  const g = observe("get", cred({ flags: UP, first: A, second: B }));
  assert.deepEqual([g.userVerified, g.backupEligible, g.prfEnabled, g.second], [false, false, null, fingerprint(B)]);
});

test("observe never throws on odd results: an odd result is a finding", () => {
  for (const odd of [null, undefined, 5, {}, { rawId: "x", response: { getAuthenticatorData: () => { throw new Error("no"); } }, getClientExtensionResults: () => { throw new Error("no"); } }]) {
    const o = observe("get", odd);
    assert.equal(o.first, null);
    assert.equal(o.userVerified, null);
  }
});

test("prfVerdict: a passkey that works everywhere", () => {
  const runs = [observe("create", cred({ create: true, enabled: true, first: A })), observe("get", cred({ first: A, second: B })), observe("get", cred({ first: A, second: B }))];
  assert.equal(prfVerdict(runs), "works");
});

test("prfVerdict: output only from get (Chrome and Edge on Windows before 147)", () => {
  const runs = [observe("create", cred({ create: true, enabled: true })), observe("get", cred({ first: A, second: B })), observe("get", cred({ first: A, second: B }))];
  assert.equal(prfVerdict(runs), "works-after-get");
});

test("prfVerdict: providers with no PRF, or a wrong-length output, count as no PRF", () => {
  assert.equal(prfVerdict([observe("create", cred({ create: true, enabled: false }))]), "no-prf");
  assert.equal(prfVerdict([observe("create", cred({ create: true })), observe("get", cred()), observe("get", cred())]), "no-prf");
  assert.equal(prfVerdict([observe("create", cred({ create: true, enabled: true })), observe("get", cred({ first: A })), observe("get", cred({ first: A }))]), "no-prf", "input B must come back too");
  assert.equal(prfVerdict([observe("get", cred({ first: bytes(16, 1), second: B })), observe("get", cred({ first: bytes(16, 1), second: B }))]), "no-prf");
  assert.equal(prfVerdict([observe("create", cred({ create: true, enabled: true })), observe("get", cred({ enabled: true }))]), "no-prf", "prf.enabled is not trusted without a real output");
});

test("prfVerdict: no user verification is refused before anything else", () => {
  assert.equal(prfVerdict([observe("create", cred({ create: true, flags: UP, first: A })), observe("get", cred({ first: A, second: B })), observe("get", cred({ first: A, second: B }))]), "no-uv");
});

test("prfVerdict: a changing output, or two inputs giving one output, is unstable", () => {
  const C = bytes(32, 0xc3);
  assert.equal(prfVerdict([observe("get", cred({ first: A, second: B })), observe("get", cred({ first: C, second: B }))]), "unstable");
  assert.equal(prfVerdict([observe("create", cred({ create: true, first: C })), observe("get", cred({ first: A, second: B })), observe("get", cred({ first: A, second: B }))]), "unstable", "set-up and unlock must agree on input A");
  assert.equal(prfVerdict([observe("get", cred({ first: A, second: A })), observe("get", cred({ first: A, second: A }))]), "unstable");
});

test("prfVerdict: incomplete until two unlocks, failed when every call was refused", () => {
  assert.equal(prfVerdict([]), "incomplete");
  assert.equal(prfVerdict([observe("create", cred({ create: true, enabled: true, first: A })), observe("get", cred({ first: A, second: B }))]), "incomplete");
  assert.equal(prfVerdict([], [callError("create", Object.assign(new Error("denied"), { name: "NotAllowedError" }))]), "failed");
  for (const v of ["works", "works-after-get", "no-prf", "no-uv", "unstable", "incomplete", "failed"]) assert.ok(VERDICT_COPY[v]);
});

test("the SIWS text has the wallet way in's layout, no nonce or time, and refuses unsafe addresses", () => {
  const W = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
  const t = siwsText("app.ringsideperps.com", W);
  const lines = t.split("\n");
  assert.equal(lines[0], "app.ringsideperps.com wants you to sign in with your Solana account:");
  assert.equal(lines[1], W);
  assert.match(t, /This signature unlocks nothing\./);
  assert.ok(lines.includes("URI: https://app.ringsideperps.com"));
  assert.ok(lines.includes("Version: 1"));
  assert.ok(lines.includes("Chain ID: devnet"));
  assert.ok(!/Nonce|Issued At|Expiration/.test(t));
  for (const bad of ["App.ringsideperps.com", "https://ringsideperps.com", "a.com\nNonce: 1", "a .com", "a.com/x", ""]) {
    assert.equal(isSiwsDomain(bad), false, bad);
    assert.throws(() => siwsText(bad, W));
  }
  assert.equal(isSiwsDomain("localhost:5173"), true);
});

test("the look-alike address always differs from the page's", () => {
  assert.equal(lookalikeDomain("app.ringsideperps.com"), "app.ringsideperps.co");
  assert.equal(lookalikeDomain("ringsideperps.co"), "ringsideperps.net");
  assert.equal(lookalikeDomain("localhost:5173"), "localhost.example:5173");
  for (const h of ["app.ringsideperps.com", "localhost", "127.0.0.1:8080", "x.dev"]) {
    assert.notEqual(lookalikeDomain(h), h);
    assert.equal(isSiwsDomain(lookalikeDomain(h)), true, h);
  }
});

test("signAttempt keeps a fingerprint of the signature, or the wallet's refusal", () => {
  const sig = bytes(64, 5);
  assert.deepEqual(signAttempt(sig), { ok: true, signature: fingerprint(sig), length: 64 });
  assert.deepEqual(signAttempt(undefined, { code: -32000, message: "domain mismatch" }), { ok: false, name: "Error", code: "-32000", message: "domain mismatch" });
  assert.equal(signAttempt(new Uint8Array(0)).ok, false);
  assert.equal(signAttempt(undefined, "plain string").message, "plain string");
});

test("walletVerdict: a wallet that checks the domain (Phantom's -32000 refusal)", () => {
  const s = signAttempt(bytes(64, 5));
  const v = walletVerdict({ wallet: "Phantom", own: [s, s], lookalike: signAttempt(undefined, { code: -32000, message: "x" }) });
  assert.deepEqual([v.signsOwn, v.stable, v.checksDomain], [true, true, "yes"]);
  assert.match(v.note, /refuses another site's text \(-32000\)/);
});

test("walletVerdict: a wallet with no domain check, an unstable signer, and one that refused everything", () => {
  const s = signAttempt(bytes(64, 5));
  const none = walletVerdict({ wallet: "W", own: [s, s], lookalike: s });
  assert.equal(none.checksDomain, "no");
  const mpc = walletVerdict({ wallet: "MPC", own: [s, signAttempt(bytes(64, 6))], lookalike: s });
  assert.equal(mpc.stable, false);
  assert.match(mpc.note, /different signatures/);
  const refused = walletVerdict({ wallet: "R", own: [signAttempt(undefined, { name: "UserRejectedRequestError", message: "no" })], lookalike: null });
  assert.deepEqual([refused.signsOwn, refused.stable, refused.checksDomain], [false, null, "unknown"], "a refusal of both says nothing about domains");
});

test("the report rows carry verdicts and fingerprints only, and escape what the tester typed", () => {
  const runs = [observe("create", cred({ create: true, enabled: true, first: A })), observe("get", cred({ first: A, second: B })), observe("get", cred({ first: A, second: B }))];
  const sig = bytes(64, 5);
  const r = buildReport({
    at: "2026-12-14T04:00:00.000Z", host: "app.ringsideperps.com", rpId: SPIKE_RP_ID, deviceLabel: "iPhone | 15\n", provider: "Apple Passwords",
    device: { userAgent: "UA", ios: "18.5", iosPrfBug: false, platform: "iPhone", prfCapability: null, platformAuthenticator: true },
    runs, errors: [], wallets: [{ wallet: "Phantom", own: [signAttempt(sig), signAttempt(sig)], lookalike: signAttempt(undefined, { code: -32000, message: "x" }) }],
  });
  assert.equal(r.passkey.verdict, "works");
  const row = deviceRow(r);
  assert.match(row, /^\| 2026-12-14 \| iPhone 15 \| Apple Passwords \| works \| synced \| [0-9a-f]{16} \| /);
  assert.equal(row.split("|").length, 9, "seven cells: the tester's text can't add columns");
  const [w] = walletRows(r);
  assert.match(w, /\| Phantom \| iPhone 15 \| yes \| yes \| yes \|/);
  const all = JSON.stringify(r) + row + w;
  for (const secret of [A, B, sig]) assert.ok(!all.includes(hex(secret)), "no raw secret in the report");
});
