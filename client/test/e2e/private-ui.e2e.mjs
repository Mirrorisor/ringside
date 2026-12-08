// E2E for the private market preview screen (app/private.html, INTERFACE.md v1 layout, PROVISIONAL): builds it with VITE_PRIVATE_MARKET=1,
// serves it statically and drives it with the fake Wallet Standard wallet. The program is the in-memory stub; encryption is the real Arcium
// client, lazy-loaded. Also the production-bundle check: the GPL-3.0 Arcium client must be absent from the default and paper-only builds.
import { scanBundleDir } from "../../scripts/check-no-gpl.mjs";
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, existsSync, statSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join, extname, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { launch, newSession, saveShot } from "./browser.mjs";
import { newWallet } from "./stack.mjs";

const CLIENT = fileURLToPath(new URL("../..", import.meta.url));
const VITE = join(CLIENT, "node_modules/vite/bin/vite.js");
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2" };
const TMO = 20_000;
/** Strings that only appear in @arcium-hq/client's code (error messages survive minification). */
const ARCIUM_MARKERS = ["sharedSecret must be of length 32", "ciphertext must be of length 32", "nonce must be of length 16"];
let dir, server, base, host, browser;

const build = (env) => { const out = mkdtempSync(join(tmpdir(), "ringside-e2e-build-")); execFileSync(process.execPath, [VITE, "build", "--outDir", out, "--emptyOutDir"], { cwd: CLIENT, env: { ...process.env, VITE_PRIVATE_MARKET: "", VITE_PAPER_ONLY: "", ...env }, stdio: "pipe" }); return out; };
const jsFiles = (d) => readdirSync(join(d, "assets")).filter((f) => f.endsWith(".js"));
const withMarkers = (d) => jsFiles(d).filter((f) => { const t = readFileSync(join(d, "assets", f), "utf8"); return ARCIUM_MARKERS.some((m) => t.includes(m)); });

before(async () => {
  dir = build({ VITE_PRIVATE_MARKET: "1" });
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

const vis = (page, scope, field) => page.locator(`${scope} [data-field="${field}"] .ptag`).first().getAttribute("data-vis");
const arciumRequests = (s) => s.requests.filter((u) => /\/assets\/arcium-[^/]+\.js/.test(u));
async function session(w = newWallet()) {
  const s = await newSession(browser, { host }, w);
  s.requests = []; s.page.on("request", (r) => s.requests.push(r.url()));
  return s;
}
const connect = async (page) => { await page.getByRole("button", { name: "Connect wallet" }).first().click(); await page.getByRole("button", { name: "Create private account" }).waitFor({ timeout: TMO }); await page.locator("#createAcct:not([disabled])").waitFor({ timeout: TMO }); await page.locator('#cipherPill:not(:has-text("loads on connect"))').waitFor({ timeout: TMO }); };

test("private market: lazy Arcium load, per-position key, order, reveal-to-owner, labelled public and hidden", async () => {
  const s = await session(); const { page } = s;
  try {
    await page.goto(`${base}/private.html?mpcMs=500&minAnon=2`);
    await page.locator("#stubBanner").getByText("in-memory stub program").waitFor({ timeout: TMO });
    assert.equal(await page.locator("#cipherPill").textContent(), "Arcium encryption · loads on connect");
    assert.equal(await page.locator("#layoutPill").textContent(), "Interface · provisional");
    assert.equal(arciumRequests(s).length, 0, "the Arcium chunk is not fetched with the page");
    for (const f of ["mark", "funding", "maxlev", "maint", "count", "accounts", "mode", "pending"]) assert.equal(await vis(page, "#marketCard", f), "public", f);
    assert.equal(await vis(page, "#visibility", "owner"), "public");
    assert.equal(await vis(page, "#visibility", "basis"), "public");
    for (const f of ["side", "size", "collateral", "free", "order"]) assert.equal(await vis(page, "#visibility", f), "hidden", f);
    assert.equal(await page.locator(".lowanon").count(), 0, "minAnon=2 and 3 open positions: no low-anonymity warning");
    assert.match(await page.locator("#sigNote").textContent(), /anyone who gets that exact signature can read that one position/i);

    await connect(page);
    assert.equal(arciumRequests(s).length, 1, "the Arcium chunk is fetched on connect");
    assert.equal(await page.locator("#cipherPill").textContent(), "Arcium encryption · real");
    await page.locator("#dep").fill("500");
    await page.getByRole("button", { name: "Create private account" }).click();
    await page.locator('.pcard[data-status="hidden"]').waitFor({ timeout: TMO });
    assert.equal((await s.walletCalls()).signMessage, 3, "2 signatures for the one-time wallet check + 1 for this position's key");

    await page.locator("#col").fill("100"); await page.locator("#lev").fill("3");
    await page.locator("#preview [data-field=size] .pval").waitFor();
    assert.equal(await vis(page, "#preview", "size"), "hidden");
    assert.equal(await vis(page, "#preview", "basis"), "public");
    assert.equal(await vis(page, "#preview", "liq"), "local");
    assert.match(await page.locator("#entryNote").textContent(), /program sets the basis/);
    await page.getByRole("button", { name: "Encrypt & open long" }).click();
    await page.locator('#status:has-text("MPC check passed")').waitFor({ timeout: TMO });
    assert.equal((await s.walletCalls()).signMessage, 3, "the position key is cached: no extra signature");
    await page.locator("#payloadBox summary").click();
    assert.equal(await page.locator("#payloadBox .mono > div").count(), 6, "scheme, nonce, 4 ciphertexts (no entry or funding supplied)");
    await page.locator("#payloadBox").getByText("ct[3] binding").waitFor();

    // before the reveal nothing about the position is shown, and the local record is only a labelled fallback
    const card = page.locator(".pcard").first();
    assert.equal(await card.locator("[data-field=size] .masked").count(), 1);
    await card.locator("[data-testid=as-submitted] summary").click();
    assert.equal(await vis(page, ".pcard [data-testid=as-submitted]", "sub-size"), "local");
    await page.getByText("this browser's own record, not verified by the MPC cluster").waitFor();

    // reveal-to-owner: pending state, then decrypted from the MPC re-encryption
    await card.getByRole("button", { name: "Reveal my position" }).click();
    await page.locator('.pcard[data-status="reveal-pending"]').waitFor({ timeout: TMO });
    await page.locator("[id^=revealPending-]").getByText("Reveal pending").waitFor();
    assert.equal(await card.locator("[data-field=size] .masked").count(), 1, "still masked while the reveal is pending");
    await page.locator('.pcard[data-status="revealed"]').waitFor({ timeout: TMO });
    assert.equal(await card.locator("[data-field=side] .pval").textContent(), "Long");
    assert.match(await card.locator("[data-field=size] .pval").textContent(), /^[\d,]+ lots · 300\.00 USDC$/);
    assert.equal(await card.locator("[data-field=collateral] .pval").textContent(), "100.00 USDC");
    assert.equal(await card.locator("[data-field=free] .pval").textContent(), "400.00 USDC");
    assert.equal(await vis(page, ".pcard", "liq"), "local");
    assert.match(await card.locator("[data-field=liq] .pval").textContent(), /^\$/);
    assert.match(await card.locator("[data-testid=provenance]").textContent(), /Decrypted here from the MPC re-encryption/);
    assert.equal((await s.walletCalls()).signMessage, 3, "reveal reuses the unlocked key");
    await card.locator("details.onchain summary").click();
    assert.equal(await vis(page, ".pcard details.onchain", "owner"), "public");
    assert.equal(await vis(page, ".pcard details.onchain", "basis"), "public");
    assert.equal(await vis(page, ".pcard details.onchain", "ct"), "hidden");

    // disconnect: everything is masked again; reconnect + decrypt the current on-chain copy with one signature, no new reveal
    await page.getByRole("button", { name: /disconnect/ }).click();
    await page.getByRole("button", { name: "Connect wallet" }).first().click();
    await page.locator('.pcard[data-status="copy-ready"]').waitFor({ timeout: TMO });
    assert.equal(await card.locator("[data-field=size] .masked").count(), 1);
    await card.getByRole("button", { name: "Decrypt my position" }).click();
    await page.locator('.pcard[data-status="revealed"]').waitFor({ timeout: TMO });
    assert.equal(await card.locator("[data-field=collateral] .pval").textContent(), "100.00 USDC");
    assert.equal((await s.walletCalls()).signMessage, 4, "one signature to re-derive this position's key");

    // a later operation makes the revealed copy stale
    await page.getByRole("button", { name: "Encrypt & open long" }).click(); // rejected by the MPC (position already open): still bumps seq
    await page.locator('.pcard[data-status="stale"]').waitFor({ timeout: TMO });
    await page.getByText("This is an older revealed copy").waitFor();

    const text = await page.locator("body").innerText();
    assert.doesNotMatch(text, /\bBAM\b/i, "pending-state wording is generic");
    const calls = await s.walletCalls();
    assert.equal(calls.signTransaction + calls.signAndSendTransaction + calls.signAllTransactions, 0, "no transaction is ever signed on the stub screen");
    assert.deepEqual(s.errors, []);
    assert.deepEqual(s.external, [], "nothing leaves the page's origin");
  } catch (e) { await saveShot(page, "private-market-failure"); throw e; }
  finally { await s.ctx.close(); }
});

test("private market: low-anonymity warning from the public count, threshold source labelled", async () => {
  const s = await session();
  try {
    await s.page.goto(`${base}/private.html`);
    const w = s.page.locator("#marketCard .lowanon");
    await w.waitFor({ timeout: TMO });
    assert.equal(await w.getAttribute("data-threshold-source"), "provisional-default");
    assert.match(await w.textContent(), /Only 3 open positions.*PROVISIONAL default, the program will set the real one/);
    assert.equal(await s.page.locator("#ticketLow .lowanon").count(), 1, "also next to the order ticket");
    await s.page.goto(`${base}/private.html?minAnon=4`);
    await s.page.locator("#marketCard .lowanon[data-threshold-source=config]").waitFor({ timeout: TMO });
    await s.page.goto(`${base}/private.html?minAnon=3`);
    await s.page.locator("#marketCard [data-field=count]").waitFor({ timeout: TMO });
    assert.equal(await s.page.locator(".lowanon").count(), 0, "3 open positions is not below a threshold of 3");
    assert.deepEqual(s.errors, []);
  } finally { await s.ctx.close(); }
});

test("private market: wallet that signs differently every time falls back to a per-position key stored encrypted on this device", async () => {
  const base0 = newWallet();
  const s = await session({ wallet: base0.wallet, sign: () => randomBytes(64) }); const { page } = s;
  try {
    await page.goto(`${base}/private.html?mpcMs=300&minAnon=2`);
    await connect(page);
    await page.getByRole("button", { name: "Create private account" }).click();
    await page.locator('.pcard[data-status="hidden"]').waitFor({ timeout: TMO });
    assert.equal((await s.walletCalls()).signMessage, 2, "only the two wallet-check signatures: no position signature is used for keys");
    const rec = await page.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith("ringside.private.vault.v1.")));
    assert.equal(rec.length, 1, "one vault record for the one position");
    const parsed = JSON.parse(rec[0][1]);
    assert.equal(parsed.alg, "AES-256-GCM"); assert.equal(parsed.iv.length, 24); assert.equal(parsed.ct.length, 96, "32-byte secret + 16-byte GCM tag, hex");
    assert.equal(await page.evaluate(() => new Promise((res) => { const r = indexedDB.open("ringside-private"); r.onsuccess = () => { const db = r.result; const ok = db.objectStoreNames.contains("keys"); db.close(); res(ok); }; r.onerror = () => res(false); })), true, "the non-extractable wrap key lives in IndexedDB");
    await page.locator("#col").fill("100");
    await page.getByRole("button", { name: "Encrypt & open long" }).click();
    await page.locator('#status:has-text("MPC check passed")').waitFor({ timeout: TMO });
    await page.locator(".pcard").first().getByRole("button", { name: "Reveal my position" }).click();
    await page.locator('.pcard[data-status="revealed"]').waitFor({ timeout: TMO });
    assert.match(await page.locator(".pcard [data-testid=provenance]").textContent(), /stored encrypted on this device/);
    // lock again and come back: the vault gives the same key, still without a position signature
    await page.getByRole("button", { name: /disconnect/ }).click();
    await page.getByRole("button", { name: "Connect wallet" }).first().click();
    await page.getByRole("button", { name: "Decrypt my position" }).waitFor({ timeout: TMO });
    await page.getByRole("button", { name: "Decrypt my position" }).click();
    await page.locator('.pcard[data-status="revealed"]').waitFor({ timeout: TMO });
    assert.equal((await s.walletCalls()).signMessage, 2);
    assert.deepEqual(s.errors, []);
  } catch (e) { await saveShot(page, "private-market-fallback-failure"); throw e; }
  finally { await s.ctx.close(); }
});

test("private market: ?cipher=mock says loudly that nothing is encrypted and never loads the real library", async () => {
  const s = await session();
  try {
    await s.page.goto(`${base}/private.html?cipher=mock`);
    await s.page.locator("#cipherPill").getByText("Encryption · MOCK").waitFor({ timeout: TMO });
    await s.page.locator("#stubBanner").getByText("Encryption is MOCKED").waitFor();
    await connect(s.page);
    assert.equal(arciumRequests(s).length, 0);
    assert.deepEqual(s.errors, []);
  } finally { await s.ctx.close(); }
});

test("private market: devnet/localnet only, mainnet is refused and nothing is loaded", async () => {
  const s = await session();
  try {
    await s.page.goto(`${base}/private.html?network=mainnet`);
    await s.page.locator("#devnetOnly").getByText("devnet/localnet only").waitFor({ timeout: TMO });
    await s.page.getByRole("button", { name: "Connect wallet" }).first().click();
    assert.equal(await s.page.locator("#createAcct").isDisabled(), true);
    assert.equal(arciumRequests(s).length, 0);
  } finally { await s.ctx.close(); }
});

test("GPL guard: the Arcium dev adapter (GPL devDependency) is absent from the default and paper-only production bundles, and is its own lazy chunk on the private page", () => {
  // positive control: the private build has the library, in exactly one chunk, which is not an entry or a static dependency of the page
  const priv = withMarkers(dir);
  assert.equal(priv.length, 1, `exactly one chunk holds the Arcium client in the private build (got ${priv})`);
  assert.match(priv[0], /^arcium-/, "named chunk");
  const html = readFileSync(join(dir, "private.html"), "utf8");
  assert.ok(!html.includes(priv[0]), "private.html does not reference the Arcium chunk (no script or modulepreload)");
  assert.ok(!readFileSync(join(dir, "index.html"), "utf8").includes(priv[0]));
  assert.ok(scanBundleDir(dir).bad.length > 0, "positive control: scripts/check-no-gpl.mjs flags the private (dev) build");
  // the production builds: no private page, and none of the library's code anywhere
  for (const [name, env] of [["paper-only", { VITE_PAPER_ONLY: "1" }], ["default", {}]]) {
    const out = build(env);
    try {
      assert.equal(existsSync(join(out, "private.html")), false, `${name}: no private.html`);
      assert.deepEqual(withMarkers(out), [], `${name} build must not contain @arcium-hq/client`);
      assert.deepEqual(scanBundleDir(out).bad, [], `${name}: scripts/check-no-gpl.mjs is clean`);
      assert.deepEqual(jsFiles(out).filter((f) => /^(arcium|private)-/.test(f)), [], `${name}: no private-market chunks`);
    } finally { rmSync(out, { recursive: true, force: true }); }
  }
});
