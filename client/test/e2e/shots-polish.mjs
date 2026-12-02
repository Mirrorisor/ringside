// Screenshots of the polish features (not a test): node test/e2e/shots-polish.mjs <outdir>
// Tip popover open, glossary open, walkthrough dismissed, list loading skeleton, vault risk box; desktop 1280x800 and phone 390x844.
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { buildPaperApp, startStack, newWallet } from "./stack.mjs";
import { launch, newSession } from "./browser.mjs";

const out = process.argv[2];
mkdirSync(out, { recursive: true });
const UA_IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
const SESSIONS = { d: { viewport: { width: 1280, height: 800 } }, m: { viewport: { width: 390, height: 844 }, isMobile: true, userAgent: UA_IPHONE } };
const app = buildPaperApp(), browser = await launch();
for (const [tag, dev] of Object.entries(SESSIONS)) {
  const stack = await startStack(app), s = await newSession(browser, stack, newWallet(), dev), { page } = s;
  const shot = async (name, full = false) => { await page.waitForTimeout(400); await page.screenshot({ path: join(out, `${tag}-${name}.png`), fullPage: full }); console.log("shot", tag, name); };
  try {
    // loading state: hold the markets request so the skeletons are on screen
    let release; const gate = new Promise((r) => { release = r; });
    await page.route(/\/social\/paper\/markets(\?|$)/, async (r) => { await gate; await r.continue(); });
    await page.goto(stack.url);
    await page.locator("#paperBox .skel-row").first().waitFor({ timeout: 15000 });
    await shot("p1-loading-skeletons");
    release(); await page.unroute(/\/social\/paper\/markets(\?|$)/);
    await page.locator("#pFeatured .feat-card").first().waitFor({ timeout: 15000 });
    await shot("p2-first-load-top-markets");
    await page.locator("#pOnboard").scrollIntoViewIfNeeded(); await shot("p3-walkthrough");
    await page.locator("#pOnboardX").click(); await page.locator("#pGlossary summary").click(); await page.locator("#pGlossary").scrollIntoViewIfNeeded(); await shot("p4-glossary-open-walkthrough-hidden");
    await page.locator("#paperBox [role=listitem] button", { hasText: "RING" }).first().click();
    await page.locator("#pLev").waitFor({ timeout: 15000 });
    await page.locator(".mh-help .tip[data-tip=fill]").click(); await shot("p5-tip-fill-price");
    await page.keyboard.press("Escape");
    const lev = page.locator("#paperBox .tip[data-tip=leverage]").first(); await lev.scrollIntoViewIfNeeded(); await lev.click(); await shot("p6-tip-leverage");
    await page.keyboard.press("Escape");
    const fee = page.locator("#paperBox .tip[data-tip=fee]").first(); await fee.scrollIntoViewIfNeeded(); await fee.click(); await shot("p7-tip-open-fee");
    await page.keyboard.press("Escape");
    await page.locator("[aria-label='Back to the market list']").click();
    await page.getByRole("button", { name: "Connect wallet" }).first().click();
    await page.getByRole("button", { name: /^Sign in as/ }).click();
    await page.locator("#paperTicket [data-acct=cash]").getByText(/10,000\.00/).first().waitFor({ timeout: 15000 });
    await page.getByRole("button", { name: "Vault", exact: true }).last().click();
    await page.locator("#vaultRisk").waitFor({ timeout: 15000 });
    await shot("p8-vault-risk", true);
  } finally { await s.ctx.close(); await stack.close(); }
}
await browser.close(); app.cleanup();
