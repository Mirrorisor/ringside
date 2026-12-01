// Screenshot tour (not a test): node test/e2e/shots.mjs <outdir> [phone|desktop|both]. Drives the paper-only app through every state and saves full-page PNGs.
// Positions and orders are created through the service, so the tour does not depend on the ticket's markup.
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { buildPaperApp, startStack, newWallet } from "./stack.mjs";
import { launch, newSession } from "./browser.mjs";

const out = process.argv[2], which = process.argv[3] ?? "both";
mkdirSync(out, { recursive: true });
const UA_IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, userAgent: UA_IPHONE };
const DESK = { viewport: { width: 1280, height: 800 } };
const app = buildPaperApp(), browser = await launch();
const log = (...a) => console.log(...a);

async function tour(tag, dev) {
  const stack = await startStack(app), w = newWallet();
  const s = await newSession(browser, stack, w, dev);
  const { page } = s;
  const shotV = async (name) => { await page.waitForTimeout(400); await page.screenshot({ path: join(out, `${tag}-${name}-viewport.png`) }); };
  const shot = async (name) => { await page.waitForTimeout(400); await page.screenshot({ path: join(out, `${tag}-${name}.png`), fullPage: true }); log("shot", tag, name); };
  const tab = async (re) => { const b = page.getByRole("button", { name: re }).last(); await b.click(); await page.waitForTimeout(500); };
  const sw = (st) => { const m = stack.svc.markets({ q: st }).markets[0]; return m; };
  try {
    // the logo host answers with a small picture (a round orange badge), so the list and header show a real token image
    await page.route("https://img.ringside.test/**", (r) => r.fulfill({ status: 200, contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#f59e0b"/><circle cx="32" cy="36" r="18" fill="#fde68a"/><path d="M16 20l8 10M48 20l-8 10" stroke="#78350f" stroke-width="5" stroke-linecap="round"/><circle cx="26" cy="34" r="3" fill="#78350f"/><circle cx="38" cy="34" r="3" fill="#78350f"/></svg>' }));
    await page.goto(stack.url);
    await page.waitForTimeout(800);
    await shot("01-signed-out");
    // v2: the public preview, no wallet connected: market list with logos, a memecoin market screen (About card), a major with a 24 h chart
    await page.locator("#paperBox .mrow").first().waitFor({ timeout: 15000 });
    await page.waitForTimeout(600);
    await shot("00-signed-out-home"); await page.evaluate(() => window.scrollTo(0, 0)); await shotV("00-signed-out-home");
    await page.locator("#paperBox [role=listitem] button", { hasText: "RING" }).first().click();
    await page.locator("#pAbout").waitFor({ state: "visible", timeout: 15000 });
    await page.waitForTimeout(600);
    await shot("00a-signed-out-market-memecoin"); await page.evaluate(() => window.scrollTo(0, 0)); await shotV("00a-signed-out-market-memecoin");
    await page.getByRole("button", { name: "Show more" }).click().catch(() => {}); await page.waitForTimeout(300); await shot("00b-signed-out-about-expanded");
    await page.locator("[aria-label='Back to the market list']").click();
    await page.locator("#paperBox .mrow").first().waitFor({ timeout: 15000 });
    await page.locator("#paperBox [role=listitem] button", { hasText: "BTC" }).first().click();
    await page.locator("#pAbout").waitFor({ state: "visible", timeout: 15000 });
    await page.waitForTimeout(900);
    await shot("00c-signed-out-market-major-24h"); await page.evaluate(() => window.scrollTo(0, 0)); await shotV("00c-signed-out-market-major-24h");
    await page.locator("[aria-label='Back to the market list']").click();
    await page.getByRole("button", { name: "Connect wallet" }).first().click();
    await page.getByRole("button", { name: /^Sign in as/ }).click();
    await page.locator("#paperTicket [data-acct=cash]").getByText(/10,000\.00/).first().waitFor({ timeout: 15000 });
    await shot("02-signed-in-no-position");
    // market list (home), search, market sheet, market screen with chart, filled ticket
    await page.locator("#paperBox .mrow, #paperBox [role=listitem] button").first().waitFor({ timeout: 15000 }).catch(() => {});
    await shot("02b-market-list");
    await page.locator("#pSearch").fill("BTC");
    await page.waitForTimeout(1200);
    await shot("03-market-search");
    const hit = page.locator("#paperBox [role=listitem] button", { hasText: "BTC" }).first();
    await hit.click();
    await page.locator("#paperTicket").getByText(/max/).filter({ visible: true }).first().waitFor({ timeout: 15000 });
    for (const px of ["65100.0", "65350.0", "65220.0", "65600.0", "65480.0", "65900.0"]) { stack.hl.set("BTC", px); await stack.crank(8); await page.waitForTimeout(3300); }
    await shot("04a-market-screen-chart"); await page.evaluate(() => window.scrollTo(0, 0)); await shotV("04a-market-screen-chart");
    const mb = page.locator("#pMarketBtn");
    if (await mb.count()) { await mb.click(); await page.waitForTimeout(700); await shot("03a-market-sheet"); await page.getByRole("button", { name: "Close", exact: true }).first().click(); await page.waitForTimeout(300); }
    await page.locator("#pCol").fill("250");
    await page.locator("#pLev").evaluate((el) => { el.value = "10"; el.dispatchEvent(new Event("input", { bubbles: true })); });
    const det = page.getByText("Take profit / Stop loss"); if (await det.count()) await det.click();
    await page.waitForTimeout(300);
    await shot("04-ticket-filled");
    await page.locator("#pCol").scrollIntoViewIfNeeded(); await page.evaluate(() => window.scrollBy(0, -120)); await shotV("04-ticket-filled");
    // position with SL/TP, limit orders, closed trades (service-side)
    const btc = sw("BTC"), eth = sw("ETH");
    const o = (m, extra) => ({ mint: m.mint, side: 0, action: "open", referencePriceQ64: BigInt(m.fillQ64.openLong), slippageBps: 100, ...extra });
    log("o1");await stack.svc.order(w.wallet, o(btc, { collateral: 150_000_000n, sizeUsd: 900_000_000n }));
    log("o2");await stack.svc.order(w.wallet, o(eth, { collateral: 100_000_000n, sizeUsd: 300_000_000n, side: 1, referencePriceQ64: BigInt(eth.fillQ64.openShort) }));
    log("o3");await stack.svc.setTriggers(w.wallet, btc.mint, 0, { stopLossQ64: BigInt(btc.markQ64) * 9n / 10n, takeProfitQ64: BigInt(btc.markQ64) * 12n / 10n });
    log("o4");await stack.svc.order(w.wallet, { mint: btc.mint, side: 0, action: "increase", type: "limit", collateral: 50_000_000n, sizeUsd: 250_000_000n, limitPriceQ64: BigInt(btc.markQ64) * 9n / 10n });
    await stack.svc.order(w.wallet, { mint: eth.mint, side: 1, action: "increase", type: "limit", collateral: 40_000_000n, sizeUsd: 200_000_000n, limitPriceQ64: BigInt(eth.markQ64) * 11n / 10n });
    for (let i = 0; i < 2; i++) { // two closed trades so the leaderboard ranks this wallet
      const m = sw("RING");
      await stack.svc.order(w.wallet, { mint: m.mint, side: 0, action: "open", collateral: 20_000_000n, sizeUsd: 30_000_000n, referencePriceQ64: BigInt(m.fillQ64.openLong), slippageBps: 100 });
      const m2 = sw("RING");
      await stack.svc.order(w.wallet, { mint: m.mint, side: 0, action: "close", referencePriceQ64: BigInt(m2.fillQ64.closeLong), slippageBps: 100 });
    }
    await page.reload(); await page.waitForTimeout(2500);
    await shot("05-trade-with-position");
    const posTab = page.locator("[data-tab=positions]");
    if (await posTab.isVisible()) { await posTab.click(); await page.waitForTimeout(700); }
    await shot("06-positions-and-orders"); await shotV("06-positions-and-orders");
    // TP/SL editor
    const tp = page.getByRole("button", { name: "TP/SL", exact: true }).first();
    if (await tp.count()) { await tp.click(); await page.waitForTimeout(600); await shot("07-tpsl-editor"); await page.keyboard.press("Escape"); await page.waitForTimeout(300); }
    // leaders
    await tab(/Leader/);
    await page.waitForTimeout(1500);
    await shot("08-leaderboard");
    // vault
    const vt = page.locator("[data-tab=vault]");
    if (await vt.count()) { await vt.click(); await page.waitForTimeout(1500); }
    await shot("09-vault");
    // PnL card
    const t2 = page.locator("[data-tab=positions]");
    if (await t2.isVisible()) await t2.click(); else await tab(/^Trade$/);
    await page.waitForTimeout(700);
    await page.locator("#paperPos").getByRole("button", { name: "Share" }).first().click();
    await page.getByRole("dialog").waitFor();
    await page.waitForTimeout(500);
    await shot("10-pnl-card");
  } catch (e) { log("FAILED", tag, e.message.split("\n").slice(0, 4).join(" / ")); await page.screenshot({ path: join(out, `${tag}-ZZ-failure.png`), fullPage: true }).catch(() => {}); }
  await s.ctx.close(); await stack.close();
}
if (which !== "desktop") await tour("m", PHONE);
if (which !== "phone") await tour("d", DESK);
await browser.close(); app.cleanup();
