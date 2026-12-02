// Browser helpers: launches Chromium through playwright-core and injects a fake Wallet Standard wallet that signs with a test Ed25519 key.
import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";

const HERE = fileURLToPath(new URL(".", import.meta.url));
export const ARTIFACTS = join(HERE, "..", "e2e-artifacts");

/** playwright-core from client/node_modules (CI), else from E2E_DEPS (default /home/claude/e2e-deps), a separate install. */
async function loadPlaywright() {
  try { return await import("playwright-core"); } catch { /* not installed here */ }
  const dir = process.env.E2E_DEPS || "/home/claude/e2e-deps";
  const req = createRequire(join(dir, "package.json"));
  return await import(pathToFileURL(req.resolve("playwright-core")).href);
}

export async function launch() {
  const pw = await loadPlaywright(); const chromium = pw.chromium ?? pw.default.chromium;
  const args = ["--no-sandbox", "--disable-dev-shm-usage"];
  const candidates = [process.env.E2E_BROWSER, undefined, "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].filter((c, i) => i === 1 || (c && existsSync(c)));
  let last;
  for (const executablePath of candidates) {
    try { return await chromium.launch({ headless: true, executablePath, args }); } catch (e) { last = e; }
  }
  throw last;
}

const WALLET_SCRIPT = (address) => `(() => {
  const calls = (window.__walletCalls = { signMessage: 0, signTransaction: 0, signAllTransactions: 0, signAndSendTransaction: 0 });
  const account = { address: ${JSON.stringify(address)}, publicKey: new Uint8Array(32), chains: ["solana:mainnet"], features: ["solana:signMessage"] };
  const b64 = (u) => btoa(String.fromCharCode(...u));
  const refuse = (k) => async () => { calls[k]++; throw new Error("e2e: this wallet must never be asked to sign a transaction"); };
  const wallet = { name: "E2E Wallet", version: "1.0.0", icon: "data:image/svg+xml;base64,PHN2Zy8+", chains: ["solana:mainnet", "solana:devnet"], accounts: [account], features: {
    "standard:connect": { version: "1.0.0", connect: async () => ({ accounts: [account] }) },
    "standard:disconnect": { version: "1.0.0", disconnect: async () => {} },
    "standard:events": { version: "1.0.0", on: () => () => {} },
    "solana:signMessage": { version: "1.0.0", signMessage: async (...inputs) => {
      calls.signMessage++; const out = [];
      for (const i of inputs) { const sig = await window.__e2eSign(b64(i.message)); out.push({ signedMessage: i.message, signature: Uint8Array.from(atob(sig), (c) => c.charCodeAt(0)) }); }
      return out; } },
    "solana:signTransaction": { version: "1.0.0", supportedTransactionVersions: ["legacy", 0], signTransaction: refuse("signTransaction") },
    "solana:signAndSendTransaction": { version: "1.0.0", supportedTransactionVersions: ["legacy", 0], signAndSendTransaction: refuse("signAndSendTransaction") },
  } };
  window.addEventListener("wallet-standard:app-ready", (e) => e.detail.register(wallet));
  // spy on canvas text so the PnL card test can read what the card drew
  window.__cardText = [];
  const ft = CanvasRenderingContext2D.prototype.fillText;
  CanvasRenderingContext2D.prototype.fillText = function (t, ...r) { window.__cardText.push(String(t)); return ft.call(this, t, ...r); };
})();`;

// Expected, harmless failures the browser logs on its own: the probe for the optional Advanced Charts files (404 when they are not installed), the reachability probe's 401 before sign-in, and the quiet admin probe's 403 for non-admin wallets.
const quietExpected = (m) => (/status of 404/.test(m.text()) && /\/charting_library\//.test(m.location().url)) || (/status of 401/.test(m.text()) && /\/social\/paper\/status$/.test(m.location().url)) || (/status of 403/.test(m.text()) && /\/social\/paper\/(challenge\/post|admin\/stats)/.test(m.location().url));

/** A fresh browser context + page with a new test wallet, console / network watchers and no internet (fonts are stubbed). */
export async function newSession(browser, stack, w, opts = {}) {
  // opts.noWallet: inject no wallet at all. opts.userAgent / opts.viewport / opts.isMobile / opts.hasTouch emulate a phone.
  const ctx = await browser.newContext({ viewport: opts.viewport ?? { width: 1280, height: 1000 }, acceptDownloads: true, ...(opts.userAgent ? { userAgent: opts.userAgent } : {}), ...(opts.isMobile ? { isMobile: true, hasTouch: true } : {}) });
  await ctx.exposeFunction("__e2eSign", (b64) => w.sign(Buffer.from(b64, "base64")).toString("base64"));
  await ctx.addInitScript(opts.noWallet ? "window.__walletCalls = { signMessage: 0, signTransaction: 0, signAllTransactions: 0, signAndSendTransaction: 0 };" : WALLET_SCRIPT(w.wallet));
  const page = await ctx.newPage();
  const errors = [], external = [];
  // The app's reachability probe (GET /paper/status) is allowed to get a 401 before sign-in; the browser logs that as a console error.
  page.on("console", (m) => { if ((m.type() === "error" || m.type() === "warning") && !quietExpected(m)) errors.push(`${m.type()}: ${m.text()}`); });
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  await page.route((u) => u.host !== stack.host, (route) => { external.push(route.request().url()); return route.fulfill({ status: 200, contentType: "text/css", body: "" }); });
  return { ctx, page, errors, external, wallet: w.wallet, walletCalls: () => page.evaluate(() => window.__walletCalls) };
}

export async function saveShot(page, name) {
  mkdirSync(ARTIFACTS, { recursive: true });
  await page.screenshot({ path: join(ARTIFACTS, `${name.replace(/[^A-Za-z0-9]+/g, "-")}.png`), fullPage: true }).catch(() => {});
}
