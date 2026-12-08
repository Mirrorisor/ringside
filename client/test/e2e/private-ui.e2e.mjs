// E2E for the private market preview screen (app/private.html): builds it with VITE_PRIVATE_MARKET=1, serves it statically,
// and drives it with the fake Wallet Standard wallet. The program is the in-memory stub; encryption is the real Arcium client.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, extname, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { launch, newSession, saveShot } from "./browser.mjs";
import { newWallet } from "./stack.mjs";

const CLIENT = fileURLToPath(new URL("../..", import.meta.url));
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2" };
const TMO = 15_000;
let dir, server, base, host, browser;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "ringside-e2e-private-"));
  execFileSync(process.execPath, [join(CLIENT, "node_modules/vite/bin/vite.js"), "build", "--outDir", dir, "--emptyOutDir"], { cwd: CLIENT, env: { ...process.env, VITE_PRIVATE_MARKET: "1", VITE_PAPER_ONLY: "" }, stdio: "pipe" });
  server = http.createServer((req, res) => {
    const p = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname)).replace(/^([/\\])+/, "");
    const f = join(dir, p || "index.html");
    if (!f.startsWith(dir) || !existsSync(f) || !statSync(f).isFile()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "content-type": MIME[extname(f)] ?? "application/octet-stream" }); res.end(readFileSync(f));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  host = `127.0.0.1:${server.address().port}`; base = `http://${host}`;
  browser = await launch();
});
after(async () => { await browser?.close(); server?.close(); rmSync(dir, { recursive: true, force: true }); });

const fieldVis = (page, scope, field) => page.locator(`${scope} [data-field="${field}"] .ptag`).first().getAttribute("data-vis");

test("private market: connect, unlock with one signature, encrypt with Arcium, see own position decrypted, public view labelled", async () => {
  const s = await newSession(browser, { host }, newWallet());
  const { page } = s;
  try {
    await page.goto(`${base}/private.html?mpcMs=300`);
    await page.locator("#stubBanner").getByText("in-memory stub program").waitFor({ timeout: TMO });
    assert.equal(await page.locator("#cipherPill").textContent(), "Arcium encryption · real");
    // market values are all public, and labelled so
    for (const f of ["mark", "funding", "maxlev", "maint", "count", "pending"]) assert.equal(await fieldVis(page, "#marketCard", f), "public", f);
    // visibility panel: secret fields never claimed public; owner honestly public
    assert.equal(await fieldVis(page, "#visibility", "owner"), "public");
    for (const f of ["side", "collateral", "sizeUsd", "entryPriceQ64", "fundingSnapshot"]) assert.notEqual(await fieldVis(page, "#visibility", f), "public", f);

    await page.getByRole("button", { name: "Connect wallet" }).first().click();
    await page.getByRole("button", { name: "Unlock private trading" }).click();
    await page.getByRole("button", { name: "Encrypt & open long" }).waitFor({ timeout: TMO });
    assert.equal((await s.walletCalls()).signMessage, 1, "one free signature unlocks the key");

    await page.locator("#col").fill("100");
    await page.locator("#lev").fill("3");
    await page.locator("#preview [data-field=size] .pval").getByText("300.00 USDC").waitFor();
    assert.equal(await fieldVis(page, "#preview", "size"), "revealed-on-liq");
    assert.equal(await fieldVis(page, "#preview", "liq"), "local");

    await page.getByRole("button", { name: "Encrypt & open long" }).click();
    const card = page.locator(".pcard").first();
    await page.locator('.pcard[data-state="open"]').waitFor({ timeout: TMO });
    assert.equal(await card.locator("[data-field=side] .pval").textContent(), "Long");
    assert.equal(await card.locator("[data-field=size] .pval").textContent(), "300.00 USDC");
    assert.equal(await card.locator("[data-field=collateral] .pval").textContent(), "100.00 USDC");
    assert.match(await card.locator("[data-field=liq] .pval").textContent(), /^\$/);
    // what everyone else sees: owner + status public, state only as ciphertext
    await card.locator("details.onchain summary").click();
    assert.equal(await fieldVis(page, ".pcard details.onchain", "owner"), "public");
    assert.equal(await fieldVis(page, ".pcard details.onchain", "ct"), "hidden");
    assert.match(await card.locator("details.onchain [data-field=ct] .pval").textContent(), /^5 × 32 bytes/);
    // the payload the program receives is Arcium ciphertext
    await page.locator("#payloadBox summary").click();
    await page.locator("#payloadBox").getByText("scheme: arcium-rescue-x25519").waitFor();
    assert.equal(await page.locator("#payloadBox .mono > div").count(), 8, "scheme, pubkey, nonce, 5 ciphertexts");

    // disconnect + reconnect: the key is gone from memory, values are masked until unlocked again
    await page.getByRole("button", { name: /disconnect/ }).click();
    await page.getByRole("button", { name: "Connect wallet" }).first().click();
    await page.getByRole("button", { name: "Unlock private trading" }).waitFor();
    assert.equal(await card.locator("[data-field=size] .masked").count(), 1, "size masked before unlock");
    await page.getByRole("button", { name: "Unlock private trading" }).click();
    await card.locator("[data-field=size] .pval").getByText("300.00 USDC").waitFor({ timeout: TMO });

    const calls = await s.walletCalls();
    assert.equal(calls.signTransaction + calls.signAndSendTransaction + calls.signAllTransactions, 0, "no transaction is ever signed on the stub screen");
    assert.deepEqual(s.errors, []);
    assert.deepEqual(s.external, [], "nothing leaves the page's origin");
  } catch (e) { await saveShot(page, "private-market-failure"); throw e; }
  finally { await s.ctx.close(); }
});

test("private market: ?cipher=mock says loudly that nothing is encrypted", async () => {
  const s = await newSession(browser, { host }, newWallet());
  try {
    await s.page.goto(`${base}/private.html?cipher=mock`);
    await s.page.locator("#cipherPill").getByText("Encryption · MOCK").waitFor({ timeout: TMO });
    await s.page.locator("#stubBanner").getByText("Encryption is MOCKED").waitFor();
    assert.deepEqual(s.errors, []);
  } finally { await s.ctx.close(); }
});

test("the default and paper-only builds do not contain the private market page", () => {
  const out = mkdtempSync(join(tmpdir(), "ringside-e2e-noprivate-"));
  try {
    execFileSync(process.execPath, [join(CLIENT, "node_modules/vite/bin/vite.js"), "build", "--outDir", out, "--emptyOutDir"], { cwd: CLIENT, env: { ...process.env, VITE_PRIVATE_MARKET: "", VITE_PAPER_ONLY: "1" }, stdio: "pipe" });
    assert.equal(existsSync(join(out, "private.html")), false);
  } finally { rmSync(out, { recursive: true, force: true }); }
});
