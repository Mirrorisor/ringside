// Passkey spike (passkey plan PR 0): the checks behind app/passkey-spike.html, against fake credentials and wallets. The passkey
// calls are passkey.ts's own, and the wallet text is siws.ts's layout with a statement that says it unlocks nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadConfigFromFile } from "vite";
import { Keypair, PublicKey } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  SPIKE_PRF_INPUT_A, SPIKE_PRF_INPUT_B, fingerprint, spikeSite, iosVersion, readDevice, observe, spikeSetUp, spikeUnlock, prfVerdict,
  VERDICT_COPY, cleanupNote, siwsText, lookalikeDomain, signAttempt, walletSign, walletVerdict, buildReport, deviceRow, walletRows,
} from "../dist/zk/passkey-spike.js";
import { walletKeyText } from "../dist/zk/siws.js";
import { SIWS_SPIKE_SALT } from "../dist/zk/passkey-spike.js";
import { signInMessageV2 } from "../dist/zk/keys.js";

const bytes = (n, fill) => new Uint8Array(n).fill(fill);
const hex = (u) => Buffer.from(u).toString("hex");
const A = bytes(32, 0xa1), B = bytes(32, 0xb2), C = bytes(32, 0xc3);
const UP = 0x01, UV = 0x04, BE = 0x08, BS = 0x10;
const authData = (flags) => { const d = new Uint8Array(37); d[32] = flags; return d.buffer; };

function cred({ id = 7, flags = UP | UV | BE | BS, enabled, first, create = false } = {}) {
  const response = create
    ? { getAuthenticatorData: () => authData(flags), getTransports: () => ["internal", "hybrid"] }
    : { authenticatorData: authData(flags) };
  return {
    type: "public-key", rawId: bytes(16, id).buffer, authenticatorAttachment: "platform", response,
    getClientExtensionResults: () => ({ prf: { ...(enabled === undefined ? {} : { enabled }), ...(first ? { results: { first: first.slice().buffer } } : {}) } }),
  };
}

/** A fake authenticator: `atCreate` is the output at registration, `of(input)` the output at get. */
function authenticator({ atCreate = A, enabled = true, of = (i) => (hex(i) === hex(SPIKE_PRF_INPUT_A) ? A : B), flags } = {}) {
  const calls = [];
  return {
    calls,
    create: async (o) => { calls.push(["create", o.publicKey]); return cred({ create: true, enabled, first: atCreate, flags }); },
    get: async (o) => { calls.push(["get", o.publicKey]); return cred({ first: of(new Uint8Array(o.publicKey.extensions.prf.eval.first)) ?? undefined, flags }); },
  };
}

async function run(auth, { unlocks = ["a", "a", "b"] } = {}) {
  const steps = [await spikeSetUp({ rpId: "app.ringsideperps.com", credentials: auth })];
  for (const input of unlocks) steps.push(await spikeUnlock({ rpId: "app.ringsideperps.com", input, credentials: auth }));
  return steps;
}

test("the PRF inputs are fixed spike-only constants, distinct and 32 bytes", () => {
  assert.equal(hex(SPIKE_PRF_INPUT_A), createHash("sha256").update("ringside-spike/prf/a").digest("hex"));
  assert.equal(hex(SPIKE_PRF_INPUT_B), createHash("sha256").update("ringside-spike/prf/b").digest("hex"));
});

test("the passkey domain is the page's own setting, with the pilot page's rules", () => {
  const on = { rpSetting: "app.ringsideperps.com", domainSetting: "app.ringsideperps.com", host: "app.ringsideperps.com", hostname: "app.ringsideperps.com" };
  assert.deepEqual(spikeSite(on), { on: true, rpId: "app.ringsideperps.com" });
  for (const rpSetting of [undefined, "", "off", "example.com"]) assert.equal(spikeSite({ ...on, rpSetting }).on, false, String(rpSetting));
  assert.equal(spikeSite({ ...on, rpSetting: "ringsideperps.com" }).on, false, "the root domain is not the passkey domain");
  for (const host of ["ringsideperps.com", "www.ringsideperps.com", "app.ringsidperps.com"]) assert.equal(spikeSite({ ...on, domainSetting: "", host, hostname: host }).on, false, host);
  assert.equal(spikeSite({ ...on, host: "evil.example", hostname: "evil.example" }).on, false);
  assert.equal(spikeSite({ ...on, host: "other.ringsideperps.com", hostname: "other.ringsideperps.com" }).on, false, "not the pinned domain");
  assert.deepEqual(spikeSite({ rpSetting: "localhost", domainSetting: "", host: "localhost:5173", hostname: "localhost" }), { on: true, rpId: "localhost" });
});

test("set-up and unlock go through passkey.ts, with the spike's inputs only", async () => {
  const auth = authenticator();
  const steps = await run(auth);
  assert.deepEqual(steps.map((s) => [s.step, s.ok]), [["set-up", true], ["unlock", true], ["unlock", true], ["unlock-b", true]]);
  assert.equal(steps[0].output, fingerprint(A));
  assert.equal(steps[3].output, fingerprint(B));
  assert.equal(prfVerdict(steps), "works");
  const inputs = auth.calls.map(([, p]) => hex(new Uint8Array(p.extensions.prf.eval.first)));
  assert.deepEqual(inputs, [SPIKE_PRF_INPUT_A, SPIKE_PRF_INPUT_A, SPIKE_PRF_INPUT_A, SPIKE_PRF_INPUT_B].map(hex));
  assert.equal(auth.calls[0][1].rp.id, "app.ringsideperps.com");
  assert.equal(auth.calls[0][1].authenticatorSelection.userVerification, "required");
  assert.match(auth.calls[0][1].user.name, /^ringside-test-/);
  assert.ok(!JSON.stringify(steps).includes(hex(A)), "the raw PRF output never appears");
});

test("an output only from get (the extra call in createPasskey) is works-after-get", async () => {
  const steps = await run(authenticator({ atCreate: null }));
  assert.equal(steps[0].atCreate, false);
  assert.equal(prfVerdict(steps), "works-after-get");
});

test("verdicts: no PRF, no user verification, unstable, incomplete, failed", async () => {
  assert.equal(prfVerdict(await run(authenticator({ atCreate: null, enabled: false, of: () => null }))), "no-prf");
  assert.equal(prfVerdict(await run(authenticator({ atCreate: bytes(16, 1) }))), "no-prf", "wrong length");
  assert.equal(prfVerdict(await run(authenticator({ flags: UP }))), "no-uv");
  assert.equal(prfVerdict(await run(authenticator({ atCreate: C }))), "unstable", "set-up and unlock must agree");
  assert.equal(prfVerdict(await run(authenticator({ of: () => A }))), "unstable", "two inputs, one output");
  assert.equal(prfVerdict(await run(authenticator(), { unlocks: ["a", "a"] })), "incomplete", "the second input is not checked yet");
  assert.equal(prfVerdict(await run(authenticator(), { unlocks: ["a", "b"] })), "incomplete");
  assert.equal(prfVerdict([]), "incomplete");
  const denied = { create: async () => { throw Object.assign(new Error("no"), { name: "NotAllowedError" }); }, get: async () => null };
  const step = await spikeSetUp({ rpId: "localhost", credentials: denied });
  assert.deepEqual([step.ok, step.code], [false, "cancelled"]);
  assert.equal(prfVerdict([step]), "failed");
  for (const v of ["works", "works-after-get", "no-prf", "no-uv", "unstable", "incomplete", "failed"]) assert.ok(VERDICT_COPY[v]);
});

test("observe reads flags and transports, keeps fingerprints, and never throws on odd results", () => {
  const c = observe("create", cred({ create: true, enabled: true, first: A }));
  assert.deepEqual([c.userVerified, c.backupEligible, c.backedUp, c.prfEnabled, c.firstLength], [true, true, true, true, 32]);
  assert.deepEqual(c.transports, ["internal", "hybrid"]);
  assert.ok(!JSON.stringify(c).includes(hex(A)));
  for (const odd of [null, 5, {}, { response: { getAuthenticatorData: () => { throw new Error("no"); } }, getClientExtensionResults: () => { throw new Error("no"); } }]) {
    assert.equal(observe("get", odd).first, null);
  }
});

test("iOS version and capability flag are recorded", async () => {
  const ua = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) Mobile/15E148";
  assert.equal(iosVersion(ua), "18.3");
  const d = await readDevice(ua, "iPhone", { getClientCapabilities: async () => ({ "extension:prf": true }), isUserVerifyingPlatformAuthenticatorAvailable: async () => { throw new Error("x"); } });
  assert.deepEqual([d.iosPrfBug, d.prfCapability, d.platformAuthenticator], [true, true, null]);
});

test("the wallet text has the wallet way in's layout and can never be the text that derives a key", () => {
  const owner = Keypair.generate().publicKey, program = Keypair.generate().publicKey;
  const real = walletKeyText({ owner, program, cluster: "devnet" }, "app.ringsideperps.com", SIWS_SPIKE_SALT).split("\n");
  const spike = siwsText("app.ringsideperps.com", owner.toBase58()).split("\n");
  assert.equal(spike.length, real.length);
  assert.deepEqual(spike.filter((l, i) => l !== real[i]), ["Ringside passkey test: checks how this wallet signs. This signature unlocks nothing."]);
  assert.ok(!spike.join("\n").includes(program.toBase58()));
  for (const cluster of ["devnet", "mainnet"]) assert.notEqual(spike.join("\n"), Buffer.from(signInMessageV2(program, cluster, "app.ringsideperps.com", owner)).toString());
  assert.throws(() => siwsText("a.com\nNonce: 1", owner.toBase58()));
});

test("the look-alike address always differs from the page's", () => {
  assert.equal(lookalikeDomain("app.ringsideperps.com"), "app.ringsideperps.co");
  assert.equal(lookalikeDomain("localhost:5173"), "localhost.example:5173");
  assert.equal(lookalikeDomain("ringsideperps.co"), "ringsideperps.net");
});

test("a signature counts only if it verifies over the exact text", async () => {
  const sk = ed25519.utils.randomSecretKey(), pk = ed25519.getPublicKey(sk);
  const message = new TextEncoder().encode("hello");
  const good = await walletSign(async (m) => ed25519.sign(m, sk), message, pk);
  assert.equal(good.ok, true);
  const other = await walletSign(async () => ed25519.sign(new TextEncoder().encode("changed"), sk), message, pk);
  assert.deepEqual([other.ok, other.name], [false, "BadSignature"]);
  const refused = await walletSign(async () => { throw Object.assign(new Error("domain mismatch"), { code: -32000 }); }, message, pk);
  assert.deepEqual([refused.ok, refused.code], [false, "-32000"]);
});

test("a failed attempt reports only the error's name and code, never the wallet's words", async () => {
  const address = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
  const said = `user ${address} rejected`;
  const a = signAttempt(undefined, { name: "UserRejected", code: 4001, message: said });
  assert.deepEqual(a, { ok: false, name: "UserRejected", code: "4001" });
  assert.deepEqual(signAttempt(undefined, said), { ok: false, name: "Error", code: null });
  assert.deepEqual(signAttempt(undefined, { name: said, code: address }), { ok: false, name: "Error", code: null });
  const step = await spikeSetUp({ rpId: "localhost", credentials: { create: async () => { throw { name: said, message: said }; }, get: async () => null } });
  assert.ok(!JSON.stringify([a, step]).includes(address));
});

test("the page says to delete every test passkey, and how many this visit made", () => {
  for (const n of [0, 1, 3]) assert.match(cleanupNote(n), /delete every passkey named ringside-test/i);
  assert.match(cleanupNote(1), /made 1 test passkey\b/);
  assert.match(cleanupNote(3), /made 3 test passkeys\b/);
  assert.match(read("client/app/passkey-spike/main.ts"), /cleanupNote\(observed\.filter\(\(o\) => o\.call === "create"\)\.length\)/);
  const doc = read("docs/superpowers/specs/2026-12-14-passkey-spike.md");
  assert.match(doc, /delete every passkey named `ringside-test/i);
});

test("the documented server commands never restart Caddy when validation fails", () => {
  const doc = read("docs/superpowers/specs/2026-12-14-passkey-spike.md");
  const blocks = [...doc.matchAll(/```sh\n([\s\S]*?)```/g)].map((m) => m[1]).filter((b) => b.includes("up -d caddy"));
  assert.equal(blocks.length, 1);
  // Joined into one command line: no newline or `;` that would carry on past a failure.
  const commands = blocks[0].replace(/&&\s*\\?\n\s*/g, "&& ").trim().split("\n");
  assert.equal(commands.length, 1, blocks[0]);
  assert.ok(!/;|\|\|/.test(commands[0]));
  assert.match(commands[0], /caddy validate [^&]*&& docker compose up -d caddy$/);
});

test("wallet verdicts", () => {
  const s = signAttempt(bytes(64, 5));
  const phantom = walletVerdict({ wallet: "P", own: [s, s], lookalike: signAttempt(undefined, { code: -32000 }) });
  assert.deepEqual([phantom.signsOwn, phantom.stable, phantom.checksDomain], [true, true, "yes"]);
  assert.equal(walletVerdict({ wallet: "W", own: [s, s], lookalike: s }).checksDomain, "no");
  assert.equal(walletVerdict({ wallet: "M", own: [s, signAttempt(bytes(64, 6))], lookalike: s }).stable, false);
  const refused = walletVerdict({ wallet: "R", own: [signAttempt(undefined, { name: "Rejected" })], lookalike: null });
  assert.deepEqual([refused.signsOwn, refused.stable, refused.checksDomain], [false, null, "unknown"]);
});

test("the report rows carry verdicts and fingerprints only, and escape what the tester typed", async () => {
  const auth = authenticator();
  const observed = [];
  const watched = { create: async (o) => { const c = await auth.create(o); observed.push(observe("create", c)); return c; }, get: async (o) => { const c = await auth.get(o); observed.push(observe("get", c)); return c; } };
  const steps = await run(watched);
  const s = signAttempt(bytes(64, 5));
  const r = buildReport({
    at: "2026-12-24T04:00:00.000Z", host: "app.ringsideperps.com", rpId: "app.ringsideperps.com", deviceLabel: "iPhone | 15\n", provider: "Apple Passwords",
    device: { userAgent: "UA", ios: "18.5", iosPrfBug: false, platform: "iPhone", prfCapability: null, platformAuthenticator: true },
    steps, observed, wallets: [{ wallet: "Phantom", own: [s, s], lookalike: signAttempt(undefined, { code: -32000 }) }],
  });
  const row = deviceRow(r);
  assert.match(row, /^\| 2026-12-24 \| iPhone 15 \| Apple Passwords \| works \| synced \| [0-9a-f]{16} \| /);
  assert.equal(row.split("|").length, 9);
  assert.match(walletRows(r)[0], /\| Phantom \| iPhone 15 \| yes \| yes \| yes \|/);
  for (const secret of [A, B]) assert.ok(!(JSON.stringify(r) + row).includes(hex(secret)));
});

// ---- the page ---------------------------------------------------------------------------------------------------------------
const root = new URL("../../", import.meta.url);
const client = fileURLToPath(new URL("client/", root));
const read = (p) => readFileSync(new URL(p, root), "utf8");

async function config(flags) {
  const names = ["VITE_PASSKEY_SPIKE", "VITE_ZK_BENCH", "VITE_ZK_PILOT", "VITE_PAPER_ONLY"];
  const before = names.map((n) => process.env[n]);
  for (const n of names) process.env[n] = flags[n] ?? "";
  try {
    return (await loadConfigFromFile({ command: "build", mode: "production" }, `${client}vite.config.ts`, client, "silent")).config;
  } finally {
    names.forEach((n, i) => { if (before[i] === undefined) delete process.env[n]; else process.env[n] = before[i]; });
  }
}

test("the spike page is built only with VITE_PASSKEY_SPIKE, alone, under its own path", async () => {
  for (const flags of [{}, { VITE_ZK_PILOT: "1", VITE_PAPER_ONLY: "1" }, { VITE_ZK_BENCH: "1" }]) {
    assert.ok(!Object.keys((await config(flags)).build.rollupOptions.input).includes("passkey-spike"));
  }
  const spike = await config({ VITE_PASSKEY_SPIKE: "1" });
  assert.deepEqual(Object.keys(spike.build.rollupOptions.input), ["passkey-spike"]);
  assert.deepEqual([spike.base, spike.build.outDir, spike.build.copyPublicDir], ["/passkey-spike/", "../dist-spike", false]);
  await assert.rejects(config({ VITE_PASSKEY_SPIKE: "1", VITE_ZK_PILOT: "1" }), /alone/);
  await assert.rejects(config({ VITE_PASSKEY_SPIKE: "1", VITE_ZK_BENCH: "1" }), /alone/);
});

test("the spike page sends nothing, stores nothing, asks for no transaction and uses no real key text", () => {
  const src = read("client/app/passkey-spike/main.ts") + read("client/src/zk/passkey-spike.ts");
  for (const no of [/signTransaction|signAndSend|signAllTransactions/, /signInMessage|deriveKeys|deriveKek|passkeyPrfInput|walletKeyMessage|legacySeed/, /localStorage|sessionStorage|indexedDB|document\.cookie/, /fetch\(|XMLHttpRequest|sendBeacon|WebSocket/]) {
    assert.doesNotMatch(src, no);
  }
  assert.match(src, /createPasskey/);
  assert.match(src, /getPasskeyPrf/);
  assert.match(src, /VITE_ZK_PASSKEY_RP_ID/);
  assert.match(read("client/app/passkey-spike.html"), /connect-src 'none'/);
});

test("Caddy serves the spike only when a build was copied there, with no connections allowed", () => {
  const caddy = read("deploy/Caddyfile");
  const block = /@passkeyspike \{([\s\S]*?)\n\t\}\n\thandle @passkeyspike \{([\s\S]*?)\n\t\}/.exec(caddy);
  assert.ok(block);
  assert.match(block[1], /root \/srv\/passkey-spike\s+try_files \/passkey-spike\.html/);
  assert.match(block[2], /connect-src 'none'/);
  assert.match(block[2], /frame-ancestors 'none'/);
  assert.match(read("deploy/docker-compose.yml"), /\/opt\/ringside\/passkey-spike:\/srv\/passkey-spike:ro/);
});
