// Screenshots of the private market preview against a running dev server: node test/e2e/shots-private.mjs <baseUrl> <outDir>
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { launch, newSession } from "./browser.mjs";
import { newWallet } from "./stack.mjs";

const [base = "http://127.0.0.1:5173", out = "test/e2e-artifacts/private"] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const host = new URL(base).host;
const browser = await launch();
const shot = (page, name) => page.screenshot({ path: join(out, `${name}.png`), fullPage: true });
try {
  const s = await newSession(browser, { host }, newWallet(), { viewport: { width: 1440, height: 1000 } });
  const { page } = s;
  await page.goto(`${base}/private.html?mpcMs=1500`);
  await page.locator("#marketCard [data-field=mark]").waitFor({ timeout: 30_000 });
  await shot(page, "01-signed-out");
  await page.getByRole("button", { name: "Connect wallet" }).first().click();
  await page.getByRole("button", { name: "Unlock private trading" }).waitFor();
  await shot(page, "02-connected-locked");
  await page.getByRole("button", { name: "Unlock private trading" }).click();
  await page.getByRole("button", { name: "Encrypt & open long" }).waitFor();
  await page.locator("#col").fill("250"); await page.locator("#lev").fill("4");
  await page.getByRole("button", { name: "Encrypt & open long" }).click();
  await page.locator('.pcard[data-state="opening"]').waitFor();
  await shot(page, "03-mpc-check-pending");
  await page.locator('.pcard[data-state="open"]').waitFor({ timeout: 10_000 });
  await page.locator("[data-side='1']").click(); await page.locator("#col").fill("80"); await page.locator("#lev").fill("2");
  await page.getByRole("button", { name: "Encrypt & open short" }).click();
  await page.locator('.pcard[data-state="open"]').nth(1).waitFor({ timeout: 10_000 });
  await page.locator(".pcard details.onchain summary").first().click();
  await page.locator("#payloadBox summary").click();
  await shot(page, "04-positions-decrypted-and-public-view");
  await page.setViewportSize({ width: 420, height: 900 });
  await shot(page, "05-mobile");
  if (s.errors.length) console.log("console errors:", s.errors);
  await s.ctx.close();
  const m = await newSession(browser, { host }, newWallet(), { viewport: { width: 1440, height: 1000 } });
  await m.page.goto(`${base}/private.html?cipher=mock`);
  await m.page.locator("#cipherPill").waitFor();
  await shot(m.page, "06-mock-cipher-warning");
  await m.ctx.close();
} finally { await browser.close(); }
console.log("saved to", out);
