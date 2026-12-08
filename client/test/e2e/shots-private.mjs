// Screenshots of the private market preview against a running dev server: node test/e2e/shots-private.mjs <baseUrl> <outDir>
// Walks the whole flow: signed-out (low-anonymity warning from the provisional default), connect, create account (key derivation),
// order, "as submitted" fallback, reveal pending, revealed, mobile, non-deterministic-wallet fallback, mock cipher.
import { mkdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { launch, newSession } from "./browser.mjs";
import { newWallet } from "./stack.mjs";

const [base = "http://127.0.0.1:5173", out = "test/e2e-artifacts/private"] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const host = new URL(base).host;
const browser = await launch();
const shot = (page, name) => page.screenshot({ path: join(out, `${name}.png`), fullPage: true });
const connect = async (page) => { await page.getByRole("button", { name: "Connect wallet" }).first().click(); await page.locator("#createAcct:not([disabled])").waitFor({ timeout: 30_000 }); };
try {
  const s = await newSession(browser, { host }, newWallet(), { viewport: { width: 1440, height: 1000 } });
  const { page } = s;
  await page.goto(`${base}/private.html?mpcMs=2500`);
  await page.locator("#marketCard [data-field=mark]").waitFor({ timeout: 30_000 });
  await shot(page, "01-signed-out-low-anonymity");
  await connect(page);
  await page.locator("#dep").fill("500");
  await shot(page, "02-connected-create-account");
  await page.getByRole("button", { name: "Create private account" }).click();
  await page.locator('.pcard[data-status="hidden"]').waitFor({ timeout: 30_000 });
  await page.locator("#col").fill("100"); await page.locator("#lev").fill("3");
  await page.locator("#preview [data-field=size] .pval").waitFor();
  await shot(page, "03-ticket-order-preview");
  await page.getByRole("button", { name: "Encrypt & open long" }).click();
  await page.locator('#status:has-text("MPC check passed")').waitFor({ timeout: 30_000 });
  await page.locator("#payloadBox summary").click();
  await page.locator(".pcard [data-testid=as-submitted] summary").first().click();
  await shot(page, "04-order-sent-masked-and-as-submitted");
  await page.locator(".pcard").first().getByRole("button", { name: "Reveal my position" }).click();
  await page.locator('.pcard[data-status="reveal-pending"]').waitFor();
  await shot(page, "05-reveal-pending");
  await page.locator('.pcard[data-status="revealed"]').waitFor({ timeout: 30_000 });
  await page.locator(".pcard details.onchain summary").first().click();
  await shot(page, "06-revealed-decrypted-and-public-view");
  await page.setViewportSize({ width: 420, height: 900 });
  await shot(page, "07-mobile");
  if (s.errors.length) console.log("console errors:", s.errors);
  await s.ctx.close();

  const f = await newSession(browser, { host }, { wallet: newWallet().wallet, sign: () => randomBytes(64) }, { viewport: { width: 1440, height: 1000 } });
  await f.page.goto(`${base}/private.html?mpcMs=300&minAnon=2`);
  await connect(f.page);
  await f.page.getByRole("button", { name: "Create private account" }).click();
  await f.page.locator('.pcard[data-status="hidden"]').waitFor({ timeout: 30_000 });
  await f.page.locator("#col").fill("100");
  await f.page.getByRole("button", { name: "Encrypt & open long" }).click();
  await f.page.locator('#status:has-text("MPC check passed")').waitFor({ timeout: 30_000 });
  await f.page.locator(".pcard").first().getByRole("button", { name: "Reveal my position" }).click();
  await f.page.locator('.pcard[data-status="revealed"]').waitFor({ timeout: 30_000 });
  await shot(f.page, "08-fallback-local-key-no-low-anon-warning");
  await f.ctx.close();

  const m = await newSession(browser, { host }, newWallet(), { viewport: { width: 1440, height: 1000 } });
  await m.page.goto(`${base}/private.html?cipher=mock`);
  await m.page.locator("#cipherPill").waitFor();
  await shot(m.page, "09-mock-cipher-warning");
  await m.ctx.close();
} finally { await browser.close(); }
console.log("saved to", out);
