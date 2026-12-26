// Headless Chrome with a stub Wallet Standard wallet, for the pilot page and /private-old/.
//   node ui.mjs <page url> <throwaway keypair.json> "<step; step; ...>"
// Steps: goto connect signin click:<button> waitfor:<regex> gone:<regex> sleep:<s> dump page caches shot:<file>. Exits 1 on the first step that fails.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
const require = createRequire(new URL("../../client/package.json", import.meta.url));
const { chromium } = require("playwright-core");
const { Keypair } = require("@solana/web3.js");
const { ed25519 } = require("@noble/curves/ed25519.js");
const kit = require("@solana/kit");
const [url, kpPath, script] = process.argv.slice(2);
const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(kpPath, "utf8"))));
const seed = kp.secretKey.slice(0, 32);
const sign = (b64) => Buffer.from(ed25519.sign(Buffer.from(b64, "base64"), seed)).toString("base64");
const signTx = (b64) => {
  const tx = kit.getTransactionDecoder().decode(Buffer.from(b64, "base64"));
  const sig = ed25519.sign(Uint8Array.from(tx.messageBytes), seed);
  const out = { ...tx, signatures: { ...tx.signatures, [kp.publicKey.toBase58()]: sig } };
  return Buffer.from(kit.getTransactionEncoder().encode(out)).toString("base64");
};
const WALLET = `(() => {
  const account = { address: ${JSON.stringify(kp.publicKey.toBase58())}, publicKey: Uint8Array.from(${JSON.stringify([...kp.publicKey.toBytes()])}), chains: ["solana:devnet"], features: ["solana:signMessage","solana:signTransaction"] };
  const b64 = (u) => { let s=""; for (const b of u) s+=String.fromCharCode(b); return btoa(s); }, un = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const wallet = { name: "Rehearsal Wallet", version: "1.0.0", icon: "data:image/svg+xml;base64,PHN2Zy8+", chains: ["solana:devnet"], accounts: [account], features: {
    "standard:connect": { version: "1.0.0", connect: async () => ({ accounts: [account] }) },
    "standard:disconnect": { version: "1.0.0", disconnect: async () => {} },
    "standard:events": { version: "1.0.0", on: () => () => {} },
    "solana:signMessage": { version: "1.0.0", signMessage: async (...ins) => { const out=[]; for (const i of ins) out.push({ signedMessage: i.message, signature: un(await window.__sign(b64(i.message))) }); return out; } },
    "solana:signTransaction": { version: "1.0.0", supportedTransactionVersions: ["legacy", 0, 1], signTransaction: async (...ins) => { const out=[]; for (const i of ins) out.push({ signedTransaction: un(await window.__signTx(b64(i.transaction))) }); return out; } },
  } };
  const reg = (api) => api.register(wallet);
  window.addEventListener("wallet-standard:app-ready", (e) => reg(e.detail));
})();`;
const browser = await chromium.launch({ headless: true, executablePath: process.env.E2E_BROWSER || "/usr/bin/google-chrome", args: ["--no-sandbox", "--disable-dev-shm-usage"] });
const ctx = await browser.newContext({ viewport: { width: 900, height: 1100 }, serviceWorkers: "allow" });
await ctx.exposeFunction("__sign", sign); await ctx.exposeFunction("__signTx", signTx);
await ctx.addInitScript(WALLET);
const page = await ctx.newPage();
const problems = [], requests = [];
page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") problems.push(`${m.type()}: ${m.text().slice(0, 300)}`); });
page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
page.on("worker", (w) => { log(`worker started`); w.on("console", (m) => problems.push(`worker ${m.type()}: ${m.text().slice(0, 300)}`)); w.on("close", () => log("worker stopped")); });
page.on("crash", () => problems.push("the page crashed"));
page.on("request", (r) => { if (/\/zk\/.*(wasm|zkey)/.test(r.url())) requests.push(new URL(r.url()).pathname); });
const t0 = Date.now();
const log = (m) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);
const text = () => page.locator("#app").innerText();
const btn = (name) => page.getByRole("button", { name, exact: false }).first();
const state = async () => (await text()).split("Your positions")[1]?.replace(/\n+/g, " | ").slice(0, 900) ?? (await text()).replace(/\n+/g, " | ").slice(-900);
let code = 0;
try {
  for (const raw of script.split(";").map((s) => s.trim()).filter(Boolean)) {
    const [cmd, ...rest] = raw.split(":"); const arg = rest.join(":");
    if (cmd === "goto") await page.goto(url);
    else if (cmd === "connect") await btn("Connect wallet").click();
    else if (cmd === "signin") { await btn("Sign in").click({ timeout: 60_000 }); await page.waitForFunction(() => document.querySelector("#app")?.innerText.includes("Your positions"), undefined, { timeout: 60_000, polling: 500 }); }
    else if (cmd === "click") await btn(arg).click({ timeout: 90_000 });
    else if (cmd === "waitfor" || cmd === "gone") await page.waitForFunction(([re, want]) => new RegExp(re).test(document.querySelector("#app")?.innerText ?? "") === want, [arg, cmd === "waitfor"], { timeout: 240_000, polling: 500 });
    else if (cmd === "sleep") await page.waitForTimeout(Number(arg) * 1000);
    else if (cmd === "dump") log(`positions: ${await state()}`);
    else if (cmd === "page") log((await text()).replace(/\n+/g, " | "));
    else if (cmd === "caches") log("caches: " + await page.evaluate(async () => JSON.stringify(await Promise.all((await caches.keys()).map(async (k) => [k, (await (await caches.open(k)).keys()).map((r) => new URL(r.url).pathname)])))));
    else if (cmd === "shot") await page.screenshot({ path: arg, fullPage: true });
    else throw new Error("unknown step " + cmd);
    if (cmd !== "dump" && cmd !== "page" && cmd !== "caches") log(raw);
  }
} catch (e) { code = 1; log("FAILED: " + e.message.split("\n")[0]); log((await text().catch(() => "")).replace(/\n+/g, " | ").slice(-2500)); }
log("proving files requested: " + [...new Set(requests)].join(" "));
if (problems.length) log("console problems:\n  " + [...new Set(problems)].slice(0, 12).join("\n  "));
await browser.close(); process.exit(code);
