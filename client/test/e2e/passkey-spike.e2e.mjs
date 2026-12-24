// Headless-browser tests of the passkey spike page (passkey plan PR 0, app/passkey-spike.html), built alone as it ships
// (VITE_PASSKEY_SPIKE=1) but with the passkey domain set to localhost. Chromium's virtual authenticator stands in for a
// passkey manager, with PRF on (hasPrf) or off; two fake Wallet Standard wallets stand in for a wallet that checks the
// SIWS domain (refusing like Phantom, code -32000) and one that signs anything. Run: npm run test:e2e:tools.
import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, extname, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { launch, saveShot } from "./browser.mjs";

const CLIENT = fileURLToPath(new URL("../..", import.meta.url));
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".svg": "image/svg+xml" };
const TMO = 15_000;
// The policy deploy/Caddyfile sends for this page (the page also carries it as a meta tag, minus frame-ancestors).
const CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; frame-ancestors 'none'";

let out, server, port, browser, s, failed;

before(async () => {
  out = mkdtempSync(join(tmpdir(), "ringside-e2e-spike-"));
  execFileSync(process.execPath, [join(CLIENT, "node_modules/vite/bin/vite.js"), "build", "--outDir", out, "--emptyOutDir"], {
    cwd: CLIENT, env: { ...process.env, VITE_PASSKEY_SPIKE: "1", VITE_ZK_PASSKEY_RP_ID: "localhost", VITE_RINGSIDE_DOMAIN: "" }, stdio: "pipe",
  });
  server = http.createServer((req, res) => {
    // As deploy/Caddyfile does: /passkey-spike is the page, /passkey-spike/* its files.
    const path = decodeURIComponent(new URL(req.url, "http://x").pathname).replace(/^\/passkey-spike(?=\/|$)/, "");
    const file = normalize(join(out, path === "" || path === "/" ? "passkey-spike.html" : path));
    if (!file.startsWith(out + sep) || !existsSync(file) || !statSync(file).isFile()) { res.writeHead(404).end(); return; }
    res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream", "content-security-policy": CSP });
    res.end(readFileSync(file));
  });
  // WebAuthn needs a secure context and an RP ID that covers the host: http://localhost is both. Listen on both stacks
  // where the runner has IPv6, since Chromium may try ::1 first for localhost.
  port = await new Promise((ok, no) => {
    server.once("error", () => { server.once("error", no); server.listen(0, "127.0.0.1", () => ok(server.address().port)); });
    server.listen(0, "::", () => ok(server.address().port));
  });
  browser = await launch();
});
after(async () => { await browser?.close(); server?.close(); if (out) rmSync(out, { recursive: true, force: true }); });
afterEach(async (t) => { if (s) { if (failed) await saveShot(s.page, `spike-${t.name}`); await s.ctx.close(); s = null; } });

/** Two fake wallets: one refuses a SIWS text naming another site (as Phantom does), one signs anything. Both sign deterministically. */
const WALLETS = `(() => {
  const calls = (window.__walletCalls = { "Checking Wallet": 0, "Plain Wallet": 0 });
  const b64 = (u) => btoa(String.fromCharCode(...u));
  const make = (name, checks) => {
    const account = { address: window.__e2eAddress, publicKey: Uint8Array.from(window.__e2eKey), chains: ["solana:devnet"], features: ["solana:signMessage"] };
    return { name, version: "1.0.0", icon: "data:image/svg+xml;base64,PHN2Zy8+", chains: ["solana:devnet"], accounts: [account], features: {
      "standard:connect": { version: "1.0.0", connect: async () => ({ accounts: [account] }) },
      "standard:events": { version: "1.0.0", on: () => () => {} },
      "solana:signMessage": { version: "1.0.0", signMessage: async (...inputs) => {
        calls[name]++; const out = [];
        for (const i of inputs) {
          const text = new TextDecoder().decode(i.message);
          if (checks && text.split(" wants you to sign in")[0] !== location.host) throw Object.assign(new Error("Domain mismatch"), { code: -32000 });
          const sig = await window.__e2eSign(b64(i.message));
          out.push({ signedMessage: i.message, signature: Uint8Array.from(atob(sig), (c) => c.charCodeAt(0)) });
        }
        return out; } },
    } };
  };
  window.addEventListener("wallet-standard:app-ready", (e) => e.detail.register(make("Checking Wallet", true), make("Plain Wallet", false)));
})();`;

async function open({ prf }) {
  failed = true;
  const ctx = await browser.newContext();
  const { privateKey } = generateKeyPairSync("ed25519");
  await ctx.exposeFunction("__e2eSign", (b64) => sign(null, Buffer.from(b64, "base64"), privateKey).toString("base64"));
  const raw = createPublicKey(privateKey).export({ type: "spki", format: "der" }).subarray(-32);
  await ctx.addInitScript(`window.__e2eAddress = "${new PublicKey(raw).toBase58()}"; window.__e2eKey = [${[...raw]}];`);
  await ctx.addInitScript(WALLETS);
  const page = await ctx.newPage();
  const errors = [], external = [];
  page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") errors.push(`${m.type()}: ${m.text()}`); });
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("request", (r) => { const u = new URL(r.url()); if (u.hostname !== "localhost") external.push(r.url()); });
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("WebAuthn.enable", { enableUI: false });
  await cdp.send("WebAuthn.addVirtualAuthenticator", { options: {
    protocol: "ctap2", ctap2Version: "ctap2_1", transport: "internal", hasResidentKey: true, hasUserVerification: true,
    isUserVerified: true, automaticPresenceSimulation: true, hasPrf: prf,
  } });
  await page.goto(`http://localhost:${port}/passkey-spike`);
  await page.locator("#verdict").waitFor({ timeout: TMO });
  s = { ctx, page, errors, external };
  return s;
}

const verdict = () => s.page.locator("#verdict").getAttribute("data-verdict");
const report = () => s.page.locator("#report").innerText();
async function makeAndUnlock() {
  const { page } = s;
  await page.locator("#make").click();
  await page.waitForFunction(() => document.getElementById("report")?.textContent?.includes('"step": "set-up"'), null, { timeout: TMO });
  for (const n of [1, 2]) {
    await page.locator("#unlock").click();
    await page.waitForFunction((count) => (document.getElementById("report")?.textContent?.match(/"step": "unlock"/g) ?? []).length === count, n, { timeout: TMO });
  }
  await page.locator("#unlockB").click();
  await page.waitForFunction(() => document.getElementById("report")?.textContent?.includes('"step": "unlock-b"'), null, { timeout: TMO });
}
function finish() {
  assert.deepEqual(s.errors, [], "console errors (a CSP violation shows here)");
  assert.deepEqual(s.external, [], "the page talks to nothing but its own origin");
  failed = false;
}

test("the built page has subresource integrity on its script and names the passkey domain", async () => {
  const html = readFileSync(join(out, "passkey-spike.html"), "utf8");
  assert.match(html, /<script type="module" crossorigin src="\/passkey-spike\/assets\/passkey-spike-[^"]+\.js" integrity="sha384-[A-Za-z0-9+/=]+"/);
  assert.match(html, /connect-src 'none'/);
  const { page } = await open({ prf: true });
  await page.getByText("Passkey domain: localhost").waitFor({ timeout: TMO });
  assert.equal(await verdict(), "incomplete");
  finish();
});

test("a passkey with PRF: set-up and two unlocks give a stable 32-byte output", async () => {
  await open({ prf: true });
  await makeAndUnlock();
  const v = await verdict();
  assert.ok(v === "works" || v === "works-after-get", `verdict ${v}`);
  await s.page.getByText(/made 1 test passkey\b.*delete every passkey named ringside-test/i).waitFor({ timeout: TMO });
  const r = await report();
  assert.match(r, /Device row:\n\| \d{4}-\d\d-\d\d \| \? \| \? \| works/);
  const json = JSON.parse(r.slice(r.indexOf("{")));
  const [, first, second, other] = json.passkey.steps;
  assert.equal(first.output, second.output, "input A gives the same output each time");
  assert.notEqual(first.output, other.output, "inputs A and B give different outputs");
  assert.ok(json.passkey.observed.every((o) => o.userVerified === true && (o.call === "create" || o.firstLength === 32)));
  finish();
});

test("a passkey with no PRF is reported as no PRF", async () => {
  await open({ prf: false });
  await makeAndUnlock();
  assert.equal(await verdict(), "no-prf");
  await s.page.getByText("No usable PRF output").waitFor({ timeout: TMO });
  finish();
});

test("wallets: one that checks the site refuses the look-alike text, one that doesn't signs it", async () => {
  const { page } = await open({ prf: true });
  await page.getByRole("button", { name: "Check Checking Wallet" }).click();
  await page.locator('#walletResults li[data-checks="yes"]').waitFor({ timeout: TMO });
  await page.getByRole("button", { name: "Check Plain Wallet" }).click();
  await page.locator('#walletResults li[data-checks="no"]').waitFor({ timeout: TMO });
  assert.deepEqual(await page.evaluate(() => window.__walletCalls), { "Checking Wallet": 3, "Plain Wallet": 3 });
  const r = await report();
  assert.match(r, /\| Checking Wallet \| \? \| yes \| yes \| yes \|/);
  assert.match(r, /\| Plain Wallet \| \? \| yes \| yes \| no \|/);
  finish();
});
