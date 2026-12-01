// Headless-browser tests that click through the PAPER-ONLY app against a real in-process social/paper server with scripted prices.
// Run: npm run test:e2e   (builds dist/ and the paper-only app into a temp dir, then drives Chromium).
import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { buildPaperApp, startStack, newWallet } from "./stack.mjs";
import { launch, newSession, saveShot } from "./browser.mjs";

let app, browser, stack, s, failed;
const TMO = 15_000;

before(async () => { app = buildPaperApp(); browser = await launch(); });
after(async () => { await browser?.close(); app?.cleanup(); });
beforeEach(async (t) => { failed = true; stack = await startStack(app); s = await newSession(browser, stack, newWallet()); });
afterEach(async (t) => {
  if (failed) await saveShot(s.page, t.name);
  await s.ctx.close(); await stack.close();
});
/** Every test must end with no signing request and no console error; marks the test as passed for the screenshot logic. */
async function finish(opts = {}) {
  const calls = await s.walletCalls();
  assert.deepEqual([calls.signTransaction, calls.signAllTransactions, calls.signAndSendTransaction], [0, 0, 0], "the wallet was asked to sign a transaction");
  assert.deepEqual(opts.expect ? s.errors.filter((e) => !opts.expect.test(e)) : s.errors, [], "console errors");
  failed = false;
}

const open = () => s.page.goto(stack.url);
async function signIn() {
  const { page } = s;
  await open();
  await page.getByRole("button", { name: "Connect wallet" }).click();
  await page.getByRole("button", { name: /^Sign in as/ }).click();
  await page.getByText("Paper cash", { exact: true }).first().waitFor({ timeout: TMO });
}
async function pick(query, label) {
  const { page } = s;
  await page.locator("#pSearch").fill(query);
  const hit = page.locator("#paperBox [role=listitem] button", { hasText: label });
  await hit.first().waitFor({ timeout: TMO });
  const text = await page.locator("#paperBox [role=list]").innerText();
  await hit.first().click();
  await page.locator("#paperTicket p", { hasText: /^(Simulated on|Pick a market)/ }).first().waitFor({ timeout: TMO }).catch(() => {});
  await page.locator("#paperTicket").getByText("max", { exact: false }).first().waitFor({ timeout: TMO });
  return text;
}
const setLev = (x) => s.page.locator("#pLev").evaluate((el, v) => { el.value = String(v); el.dispatchEvent(new Event("input", { bubbles: true })); }, x);
const status = (re) => s.page.locator("#paperTicket [role=status]", { hasText: re }).first().waitFor({ timeout: TMO });
const posText = () => s.page.locator("#paperPos").innerText();
const cashText = async () => (await s.page.locator("#paperTicket .rows div", { hasText: "Paper cash" }).first().innerText());
async function openBtc(collateral = "100", lev = 20, side = "long") {
  await pick("BTC", "BTC");
  await s.page.locator("#pCol").fill(collateral);
  if (side === "short") await s.page.getByRole("button", { name: "Short", exact: true }).click();
  await setLev(lev);
  await s.page.getByRole("button", { name: new RegExp(`^Open paper ${side}$`) }).click();
  await status(/Filled \(paper\)/);
}
const openPositionRow = () => s.page.locator("#paperPos tbody tr", { hasText: "BTC" }).first();

// -------------------------------------------------------------------------------------------------------------------
test("loads: paper-only banner, no launch / spot / real-perps UI, no console errors", async () => {
  const { page } = s;
  await open();
  await page.getByText("Paper trading only · Ringside launchpad coming soon").waitFor({ timeout: TMO });
  assert.equal(await page.title(), "Ringside · paper perps");
  assert.equal(await page.evaluate(() => document.documentElement.classList.contains("paper-only")), true);
  // anything marked launch / perps is hidden (display:none), and none of that app's controls are visible
  for (const sel of ["#launch", "#markets", "#faucet", "#backup", "#perpBox", "#modeSeg", "#mSpot", "#mPerp", "#chart", "#tName", "#mineCard"]) {
    assert.equal(await page.locator(sel).first().isVisible().catch(() => false), false, `${sel} must not be visible`);
  }
  for (const t of ["Launch a token", "Get test funds", "Back up trading key", "Creator fees", "Spot", "Trading acct"]) {
    assert.equal(await page.getByText(t, { exact: true }).filter({ visible: true }).count(), 0, `"${t}" must not be visible`);
  }
  await page.getByRole("button", { name: "Connect wallet" }).waitFor();
  await page.getByRole("heading", { name: "Paper perps" }).waitFor();
  assert.deepEqual(s.external.filter((u) => !/fonts\.(googleapis|gstatic)\.com/.test(u)), [], "no request leaves the page's own origin except the font stylesheet");
  await finish();
});

test("sign in: the wallet signs one message and the paper account shows $10,000", async () => {
  await signIn();
  const calls = await s.walletCalls();
  assert.equal(calls.signMessage, 1);
  await s.page.getByText("10,000.00 USDC").first().waitFor({ timeout: TMO });
  assert.match(await cashText(), /10,000\.00 USDC/);
  // the session survives a reload without another signature
  await s.page.reload();
  await s.page.getByText("10,000.00 USDC").first().waitFor({ timeout: TMO });
  assert.equal((await s.walletCalls()).signMessage, 0, "after a reload the stored session is reused");
  await finish();
});

test("market search: Ringside, external pool and Hyperliquid markets, with tags and price units", async () => {
  const { page } = s;
  await signIn();
  const ticket = page.locator("#paperTicket");

  const ring = await pick("RING", "RING");
  assert.match(ring, /RING/); assert.doesNotMatch(ring, /external|Hyperliquid/);
  assert.equal(await page.locator("#paperTicket p", { hasText: /^Simulated on/ }).count(), 0, "a Ringside launch has no external note");
  assert.match(await ticket.innerText(), /Liquidation price \(SOL per token\)/);
  assert.match(await ticket.innerText(), /Fill price \(engine price, SOL per token\)/);
  assert.match(await ticket.innerText(), /Tier \d max/);

  const ext = await pick("POOLY", "POOLY");
  assert.match(ext, /external · PumpSwap/);
  await ticket.getByText("Simulated on a real PumpSwap pool's price; not a Ringside launch.").waitFor({ timeout: TMO });
  assert.match(await ticket.innerText(), /Liquidation price \(SOL per token\)/);
  assert.match(await ticket.locator("#pLim").getAttribute("placeholder") ?? "", /SOL per token/);

  const hl = await pick("BTC", "BTC");
  assert.match(hl, /Hyperliquid/);
  await ticket.getByText("Simulated on Hyperliquid's price; not a Ringside launch.").waitFor({ timeout: TMO });
  const t = await ticket.innerText();
  assert.match(t, /Liquidation price \(USD per coin\)/); assert.match(t, /Fill price \(engine price, USD per coin\)/);
  assert.match(t, /Hyperliquid max 20x/);
  assert.doesNotMatch(t, /SOL per token/);
  assert.match(await ticket.locator("#pSl").getAttribute("aria-label") ?? "", /USD per coin/);
  // the fill price is a dollar figure near $65,000
  await ticket.locator(".rows div", { hasText: "Fill price" }).first().waitFor();
  assert.match(await ticket.locator(".rows div", { hasText: "Fill price" }).first().innerText(), /65,000\.00/);
  await finish();
});

test("hl:BTC long at 20x fills with a USD liquidation price; 21x is refused with a clear message", async () => {
  const { page } = s;
  await signIn();
  await openBtc("100", 20);
  assert.match(await page.locator("#paperTicket [role=status]", { hasText: /Filled/ }).first().innerText(), /Filled \(paper\): 1,9\d\d\.\d\d USDC long at 65,000\.00 USD/);
  const row = openPositionRow();
  await row.waitFor({ timeout: TMO });
  const cells = (await row.locator("td").allInnerTexts());
  assert.match(cells[0], /BTC/); assert.match(cells[0], /Hyperliquid/); assert.match(cells[0], /long 20\.0x/);
  assert.match(cells[5], /^6\d,\d{3}\.\d\d$/, `liquidation price is in USD, got ${cells[5]}`);
  assert.ok(Number(cells[5].replace(/[$,]/g, "")) < 65_000, "a long's liquidation price is below the entry");

  // the slider cannot go past the market's limit...
  await setLev(21);
  assert.equal(await page.locator("#pLev").inputValue(), "20");
  // ...and a 21x order that gets past the ticket (rewritten on the wire) is refused by the server, and the UI says why in plain words
  await page.route("**/social/paper/orders", async (route) => {
    const b = route.request().postDataJSON();
    await route.continue({ postData: JSON.stringify({ ...b, side: "short", collateral: "100", size: "2100" }) });
  });
  await page.getByRole("button", { name: /^Increase paper long$/ }).click();
  await status(/Above this market's maximum leverage/);
  assert.match(await page.locator("#paperTicket p.err").first().innerText(), /Lower the leverage/);
  await page.unroute("**/social/paper/orders");
  await finish({ expect: /status of 409/ }); // the refused order is the one expected console line
});

test("SL/TP on an open position; the price crosses the TP; after a crank it closes with trigger tp", async () => {
  const { page } = s;
  await signIn();
  await openBtc("100", 20);
  const row = openPositionRow();
  await row.getByRole("button", { name: "SL/TP", exact: true }).click();
  await page.getByLabel(/^Stop-loss price \(USD per coin\)$/).first().fill("60000");
  await page.getByLabel(/^Take-profit price \(USD per coin\)$/).first().fill("66000");
  await page.locator("#paperPos").getByRole("button", { name: "Save", exact: true }).first().click();
  await status(/Stop-loss \/ take-profit saved/);
  await openPositionRow().locator("td").nth(6).filter({ hasText: "60,000.00" }).waitFor({ timeout: TMO });
  await openPositionRow().locator("td").nth(7).filter({ hasText: "66,000.00" }).waitFor({ timeout: TMO });

  stack.hl.set("BTC", "67000.0");
  let fired = 0;
  for (let i = 0; i < 80 && !fired; i++) { await stack.crank(1); fired = (await stack.svc.trades(await walletOf(), 5, null)).trades.filter((t) => t.trigger === "tp").length; }
  assert.equal(fired, 1, "the crank closed the position at the take-profit");
  await page.getByText("No closed paper trades yet.").waitFor({ state: "detached", timeout: 12_000 });
  await page.locator("#paperPos").getByText(/BTC long · tp/).waitFor({ timeout: 12_000 });
  assert.match(await posText(), /\+\d[\d,]*\.\d\d USDC/);
  assert.equal(await page.locator("#paperPos tbody tr", { hasText: "20.0x" }).count(), 0, "no open position is left");
  await finish();
});
const walletOf = async () => s.wallet;

test("limit order: shows under open orders with cash reserved; cancel restores the cash", async () => {
  const { page } = s;
  await signIn();
  await pick("BTC", "BTC");
  await page.getByRole("button", { name: "Limit", exact: true }).click();
  await page.locator("#pLim").fill("60000");
  await page.locator("#pCol").fill("250");
  await setLev(10);
  await page.getByRole("button", { name: /^Place limit paper long$/ }).click();
  await status(/Limit order placed \(paper\)/);
  await page.getByRole("heading", { name: "Open limit orders (1)" }).waitFor({ timeout: TMO });
  const rowText = await page.locator("#paperPos table", { hasText: "Limit" }).locator("tbody tr").first().innerText();
  assert.match(rowText, /BTC/); assert.match(rowText, /60,000\.00/); assert.match(rowText, /2,500\.00/);
  const cash = Number((await cashText()).match(/([\d,]+\.\d\d) USDC/)[1].replace(/,/g, ""));
  assert.ok(cash <= 9_750 && cash > 9_700, `250 USDC collateral (plus fee) reserved, cash is ${cash}`);
  await page.locator("#paperPos").getByRole("button", { name: "Cancel", exact: true }).click();
  await status(/Limit order cancelled/);
  await page.getByRole("heading", { name: "Open limit orders (0)" }).waitFor({ timeout: TMO });
  await page.getByText("No open limit orders.").waitFor();
  assert.match(await cashText(), /10,000\.00 USDC/);
  await finish();
});

test("PnL card: the canvas renders, says PAPER TRADE, and can be downloaded", async () => {
  const { page } = s;
  await signIn();
  await openBtc("100", 10);
  await page.locator("#paperPos").getByRole("button", { name: "Close", exact: true }).first().click();
  await status(/Closed \(paper\)/);
  await page.locator("#paperPos").getByText(/BTC long/).first().waitFor({ timeout: TMO });
  await page.evaluate(() => { window.__cardText = []; });
  const share = page.locator("#paperPos tbody").last().getByRole("button", { name: "Share" });
  await share.click();
  const dlg = page.getByRole("dialog", { name: "Share your paper PnL card" });
  await dlg.waitFor();
  const canvas = dlg.locator("canvas");
  assert.deepEqual(await canvas.evaluate((c) => [c.width, c.height]), [1200, 630]);
  const px = await canvas.evaluate((c) => {
    const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data; const seen = new Set(); let lit = 0;
    for (let i = 0; i < d.length; i += 4) { seen.add((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]); if (d[i + 3] && (d[i] > 40 || d[i + 1] > 40 || d[i + 2] > 40)) lit++; }
    return { colours: seen.size, lit };
  });
  assert.ok(px.colours > 6 && px.lit > 20_000, `canvas is not blank: ${JSON.stringify(px)}`);
  const drawn = await page.evaluate(() => window.__cardText);
  assert.ok(drawn.includes("PAPER TRADE · simulated"), `drawn text: ${JSON.stringify(drawn)}`);
  assert.ok(drawn.some((t) => /^Entry\s+\$65,/.test(t)) && drawn.includes("USD per coin") && drawn.includes("CLOSED TRADE"));
  await dlg.getByLabel("Name on the card").fill("e2e");
  const [download] = await Promise.all([page.waitForEvent("download"), dlg.getByRole("button", { name: "Download PNG" }).click()]);
  assert.equal(download.suggestedFilename(), "ringside-paper-btc-long.png");
  const bytes = readFileSync(await download.path());
  assert.equal(bytes.subarray(1, 4).toString(), "PNG"); assert.ok(bytes.length > 5_000);
  assert.match(await dlg.getByRole("link", { name: "Share on X" }).getAttribute("href"), /^https:\/\/x\.com\/intent\/post\?text=/);
  await page.keyboard.press("Escape");
  await dlg.waitFor({ state: "detached" });
  await finish();
});

test("leaderboard: season switcher and countdown render; the wallet shows up once it has the minimum closed trades", async () => {
  const { page } = s;
  await signIn();
  await openBtc("100", 5); // one closed trade is below the minimum of 2
  await page.locator("#paperPos").getByRole("button", { name: "Close", exact: true }).first().click();
  await status(/Closed \(paper\)/);
  await page.getByRole("button", { name: "Leaderboard & vault" }).click();
  const lb = page.locator("#social .card", { hasText: "Paper leaderboard" });
  await lb.waitFor({ timeout: TMO });
  await lb.getByText(/No ranked paper traders yet \(minimum 2 closed trades\)/).waitFor();
  assert.equal(await lb.getByRole("button", { name: /^Season \d+$/ }).first().getAttribute("aria-pressed"), "true");
  await lb.getByRole("button", { name: "All time" }).waitFor();
  const cd = lb.getByRole("timer");
  assert.match(await cd.innerText(), /^Season \d+ ends in .+Accounts are not reset/);
  const before = await cd.innerText();
  await lb.getByRole("button", { name: "All time" }).click();
  await page.locator("#social .card", { hasText: "Paper leaderboard" }).getByRole("timer", { hasText: "All time: every closed paper trade counts." }).waitFor({ timeout: TMO });
  await page.getByRole("button", { name: "Trade", exact: true }).click();
  await openBtc("100", 5);
  await page.locator("#paperPos").getByRole("button", { name: "Close", exact: true }).first().click();
  await page.locator("#paperPos").getByText(/Closed \(paper\)|BTC long/).first().waitFor();
  await page.waitForFunction(() => document.querySelectorAll("#paperPos h4").length > 0);
  await page.getByRole("button", { name: "Leaderboard & vault" }).click();
  const lb2 = page.locator("#social .card", { hasText: "Paper leaderboard" });
  await lb2.waitFor({ timeout: TMO });
  await lb2.locator("tbody tr").first().waitFor({ timeout: TMO });
  const short = `${s.wallet.slice(0, 4)}…${s.wallet.slice(-4)}`;
  const row = await lb2.locator("tbody tr").first().innerText();
  assert.ok(row.includes(short) || row.includes(s.wallet.slice(0, 4)), `leaderboard row ${JSON.stringify(row)} names this wallet (${short})`);
  assert.match(row, /\b2\s*$/);
  await lb2.getByRole("button", { name: "ROI" }).click();
  await page.locator("#social .card", { hasText: "Paper leaderboard" }).locator("tbody tr").first().waitFor({ timeout: TMO });
  void before;
  await finish();
});

test("transaction guard: nothing in a full session ever asks the wallet to sign or send a transaction", async () => {
  // The bundle itself has no transaction-building code, and the fake wallet counts (and refuses) every transaction signing call.
  for (const f of readdirSync(join(app.dir, "assets")).filter((f) => f.endsWith(".js"))) {
    const js = readFileSync(join(app.dir, "assets", f), "utf8");
    // The lazily loaded Mobile Wallet Adapter chunk names the wallet-standard feature "solana:signAndSendTransaction" (it advertises it
    // to wallets); the app never calls it. Everything else, and every other chunk, must not contain even that name.
    const mwa = js.includes("mobile-wallet-adapter");
    for (const bad of ["VersionedTransaction", "sendRawTransaction", "getLatestBlockhash", "signAndSendTransaction", "@coral-xyz/anchor"]) {
      if (mwa && bad === "signAndSendTransaction") continue;
      assert.equal(js.includes(bad), false, `${f} contains ${bad}`);
    }
  }
  await signIn();
  await openBtc("100", 20);
  await s.page.locator("#paperPos").getByRole("button", { name: "Close", exact: true }).first().click();
  await status(/Closed \(paper\)/);
  await s.page.getByRole("button", { name: "Leaderboard & vault" }).click();
  await s.page.getByRole("heading", { name: "Paper vault" }).waitFor({ timeout: TMO });
  await s.page.getByRole("button", { name: /disconnect/ }).click();
  const c = await s.walletCalls();
  assert.deepEqual(c, { signMessage: 1, signTransaction: 0, signAllTransactions: 0, signAndSendTransaction: 0 });
  await finish();
});

// -------------------------------------------------------------------------------------------------------------------
// No wallet detected
const UA_ANDROID_CHROME = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";
const UA_ANDROID_WEBVIEW = "Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.0.0 Mobile Safari/537.36";
const UA_IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
const PHONE = { width: 390, height: 800 };
async function noWalletSession(opts) { await s.ctx.close(); s = await newSession(browser, stack, newWallet(), { noWallet: true, ...opts }); }
const hrefs = (sel) => s.page.locator(sel).evaluateAll((els) => els.map((e) => e.getAttribute("href")));

test("no wallet on a desktop: install links, no Open-in buttons, no browse links", async () => {
  await noWalletSession({});
  const { page } = s;
  await page.goto(stack.url);
  const box = page.locator("#noWallet");
  await box.getByText("Install a Solana wallet extension, then refresh:").waitFor({ timeout: TMO });
  await box.getByText("Works with Phantom, Solflare, Backpack, Jupiter, OKX and any Wallet Standard wallet.").waitFor();
  assert.deepEqual(await hrefs("#noWallet a.install"), ["https://phantom.com/", "https://solflare.com/", "https://backpack.app/", "https://jup.ag/mobile"]);
  const rel = await page.locator("#noWallet a.install").evaluateAll((els) => els.map((e) => [e.getAttribute("rel"), e.getAttribute("target")]));
  assert.deepEqual(rel, Array(4).fill(["noopener noreferrer", "_blank"]));
  assert.equal(await page.locator("#noWallet a.open-in").count(), 0);
  assert.equal(await page.getByText("No Solana wallet found").count(), 0);
  assert.equal(await page.getByText("Open this page in your wallet app:").count(), 0);
  await finish();
});

test("no wallet on a phone in a WebView: Open-in buttons with encoded hrefs, Jupiter row and a Copy link button", async () => {
  await noWalletSession({ userAgent: UA_ANDROID_WEBVIEW, viewport: PHONE, isMobile: true });
  const { page } = s;
  await s.ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(stack.url).origin }).catch(() => {});
  await page.goto(stack.url + "x/a%23b?q=1&ref=evil");
  const box = page.locator("#noWallet");
  await box.getByText("Open this page in your wallet app:").waitFor({ timeout: TMO });
  const here = await page.evaluate(() => location.origin + location.pathname + location.search);
  const origin = new URL(stack.url).origin;
  assert.equal(here, `${origin}/x/a%23b?q=1&ref=evil`);
  const enc = encodeURIComponent(here), ref = encodeURIComponent(origin);
  assert.deepEqual(await hrefs("#noWallet a.open-in"), [
    `https://phantom.app/ul/browse/${enc}?ref=${ref}`,
    `https://solflare.com/ul/v1/browse/${enc}?ref=${ref}`,
    `https://backpack.app/ul/v1/browse/${enc}?ref=${ref}`,
  ]);
  for (const name of ["Open in Phantom", "Open in Solflare", "Open in Backpack"]) await box.getByRole("link", { name }).waitFor();
  assert.equal(await page.locator("#noWallet a.install").count(), 0);
  const jup = page.locator("#jupiterRow");
  await jup.getByText("Open Jupiter Mobile → globe icon → paste this address").waitFor();
  assert.equal(await jup.locator("input").inputValue(), here);
  assert.equal(await jup.locator("input").getAttribute("readonly"), "");
  await jup.getByRole("button", { name: "Copy link" }).click();
  await jup.getByRole("status").getByText(/^(Copied\.|Address selected)/).waitFor({ timeout: TMO });
  await box.getByText("Works with Phantom, Solflare, Backpack, Jupiter, OKX and any Wallet Standard wallet.").waitFor();
  await finish();
});

test("no wallet on an iPhone: Open-in buttons (Mobile Wallet Adapter is Android only)", async () => {
  await noWalletSession({ userAgent: UA_IPHONE, viewport: PHONE, isMobile: true });
  await s.page.goto(stack.url);
  await s.page.locator("#noWallet a.open-in").first().waitFor({ timeout: TMO });
  assert.equal(await s.page.locator("#noWallet a.open-in").count(), 3);
  assert.equal(await s.page.getByRole("button", { name: /Mobile Wallet Adapter/ }).count(), 0);
  await finish();
});

test("Android Chrome: Mobile Wallet Adapter registers as a wallet that can sign messages, so no dead end", async () => {
  await noWalletSession({ userAgent: UA_ANDROID_CHROME, viewport: PHONE, isMobile: true });
  const { page } = s;
  await page.goto(stack.url);
  await page.getByRole("button", { name: "Connect Mobile Wallet Adapter" }).waitFor({ timeout: TMO });
  assert.equal(await page.locator("#noWallet").count(), 0);
  await finish();
});
