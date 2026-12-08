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
/** Painted (non-transparent) pixels over all canvases of the Lightweight chart. */
const chartInk = (page) => page.locator(".chart-lw canvas").evaluateAll((cs) => cs.reduce((n, c) => { const o = document.createElement("canvas"); o.width = c.width; o.height = c.height; const g = o.getContext("2d", { willReadFrequently: true }); g.drawImage(c, 0, 0); const d = g.getImageData(0, 0, c.width, c.height).data; for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++; return n; }, 0));
async function signIn() {
  const { page } = s;
  await open();
  await page.getByRole("button", { name: "Connect wallet" }).click();
  await page.getByRole("button", { name: /^Sign in as/ }).click();
  await page.locator("#paperTicket [data-acct=cash]").first().getByText(/\d/).waitFor({ timeout: TMO });
}
async function pick(query, label) {
  const { page } = s;
  if (!(await page.locator("#pSearch").isVisible())) await page.locator("#pMarketBtn").click(); // on a market screen the symbol opens the market sheet
  await page.locator("#pSearch").fill(query);
  const hit = page.locator("#paperBox [role=listitem] button", { hasText: label });
  await hit.first().waitFor({ timeout: TMO });
  const text = await page.locator("#paperBox [role=list]").innerText();
  await hit.first().click();
  await page.locator("#paperTicket .mview").getByText(/(Tier \d|Hyperliquid) max \d+x/).first().waitFor({ timeout: TMO });
  return text;
}
const setLev = (x) => s.page.locator("#pLev").evaluate((el, v) => { el.value = String(v); el.dispatchEvent(new Event("input", { bubbles: true })); }, x);
const status = (re) => s.page.locator("#paperTicket [role=status]", { hasText: re }).first().waitFor({ timeout: TMO });
const posText = () => s.page.locator("#paperPos").innerText();
const cashText = async () => (await s.page.locator("#paperTicket [data-acct=cash] .v").first().innerText());
async function openBtc(collateral = "100", lev = 20, side = "long") {
  await pick("BTC", "BTC");
  await s.page.locator("#pCol").fill(collateral);
  if (side === "short") await s.page.getByRole("button", { name: "Short", exact: true }).click();
  await setLev(lev);
  await s.page.getByRole("button", { name: new RegExp(`^${side === "long" ? "Long" : "Short"} BTC ${lev}x$`) }).click();
  await status(/Filled \(paper\)/);
}
const openPositionRow = () => s.page.locator("#paperPos .pcard", { hasText: "BTC" }).first();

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
  await page.getByRole("heading", { name: "Connect a wallet to start paper trading" }).waitFor();
  assert.equal(await page.getByText("Paper perp tab").count(), 0, "no stale \"(Paper perp tab)\" copy");
  assert.deepEqual(s.external.filter((u) => !/^https:\/\/img\.ringside\.test\//.test(u)), [], "no request leaves the page's own origin except token logos (<img> only): fonts are self-hosted");
  await finish();
});

test("sign in: the wallet signs one message and the paper account shows $10,000", async () => {
  await signIn();
  const calls = await s.walletCalls();
  assert.equal(calls.signMessage, 1);
  await s.page.locator("#paperTicket [data-acct=cash]").getByText("10,000.00").first().waitFor({ timeout: TMO });
  assert.match(await cashText(), /10,000\.00/);
  // the session survives a reload without another signature
  await s.page.reload();
  await s.page.locator("#paperTicket [data-acct=cash]").getByText("10,000.00").first().waitFor({ timeout: TMO });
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
  assert.match(await ticket.innerText(), /Prices in SOL per token/);
  assert.match(await ticket.innerText(), /Tier \d max/);

  const ext = await pick("POOLY", "POOLY");
  assert.match(ext, /external · PumpSwap/);
  await ticket.getByText("Simulated on a real PumpSwap pool's price; not a Ringside launch.").waitFor({ timeout: TMO });
  assert.match(await ticket.innerText(), /Prices in SOL per token/);
  assert.match(await ticket.locator("#pLim").getAttribute("placeholder") ?? "", /SOL per token/);

  const hl = await pick("BTC", "BTC");
  assert.match(hl, /Hyperliquid/);
  await ticket.getByText("Simulated on Hyperliquid's price; not a Ringside launch.").waitFor({ timeout: TMO });
  const t = await ticket.innerText();
  assert.match(t, /Prices in USD per coin/); assert.match(t, /Liq\. price/i);
  assert.match(t, /Hyperliquid max 20x/);
  assert.doesNotMatch(t, /SOL per token/);
  assert.match(await ticket.locator("#pSl").getAttribute("aria-label") ?? "", /USD per coin/);
  // the fill price is a dollar figure near $65,000
  await ticket.locator(".rows div", { hasText: "Est. entry" }).first().waitFor();
  assert.match(await ticket.locator(".rows div", { hasText: "Est. entry" }).first().innerText(), /65,000\.00/);
  await finish();
});

test("hl:BTC long at 20x fills with a USD liquidation price; 21x is refused with a clear message", async () => {
  const { page } = s;
  await signIn();
  await openBtc("100", 20);
  assert.match(await page.locator("#paperTicket [role=status]", { hasText: /Filled/ }).first().innerText(), /Filled \(paper\): 1,9\d\d\.\d\d USDC long at 65,000\.00 USD/);
  const row = openPositionRow();
  await row.waitFor({ timeout: TMO });
  const head = await row.textContent();
  assert.match(head, /BTC/); assert.match(head, /Hyperliquid/); assert.match(head, /long 20x/);
  const liq = (await row.locator("[data-k=liq] .v").innerText()).trim();
  assert.match(liq, /^6\d,\d{3}\.\d\d$/, `liquidation price is in USD, got ${liq}`);
  assert.ok(Number(liq.replace(/[$,]/g, "")) < 65_000, "a long's liquidation price is below the entry");

  // the slider cannot go past the market's limit...
  await setLev(21);
  assert.equal(await page.locator("#pLev").inputValue(), "20");
  // ...and a 21x order that gets past the ticket (rewritten on the wire) is refused by the server, and the UI says why in plain words
  await page.route("**/social/paper/orders", async (route) => {
    const b = route.request().postDataJSON();
    await route.continue({ postData: JSON.stringify({ ...b, side: "short", collateral: "100", size: "2100" }) });
  });
  await page.getByRole("button", { name: /^Increase long BTC 20x$/ }).click();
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
  await row.getByRole("button", { name: "TP/SL", exact: true }).click();
  const dlg = page.getByRole("dialog", { name: /^TP\/SL for/ });
  assert.equal(await page.getByRole("dialog", { name: /^TP\/SL for/ }).count(), 1, "exactly one TP/SL editor is open");
  await dlg.getByLabel(/^Stop-loss price \(USD per coin\)$/).fill("60000");
  await dlg.getByLabel(/^Take-profit price \(USD per coin\)$/).fill("66000");
  await page.waitForTimeout(6_000); // a refresh redraws the positions; the editor and what was typed survive it
  assert.equal(await dlg.getByLabel(/^Stop-loss price/).inputValue(), "60000");
  await dlg.getByRole("button", { name: "Save", exact: true }).click();
  await status(/Stop-loss \/ take-profit saved/);
  await dlg.waitFor({ state: "detached" });
  await openPositionRow().locator("[data-k=sl]").filter({ hasText: "60,000.00" }).waitFor({ timeout: TMO });
  await openPositionRow().locator("[data-k=tp]").filter({ hasText: "66,000.00" }).waitFor({ timeout: TMO });

  stack.hl.set("BTC", "67000.0");
  let fired = 0;
  for (let i = 0; i < 80 && !fired; i++) { await stack.crank(1); fired = (await stack.svc.trades(await walletOf(), 5, null)).trades.filter((t) => t.trigger === "tp").length; }
  assert.equal(fired, 1, "the crank closed the position at the take-profit");
  await page.getByText("No closed paper trades yet.").waitFor({ state: "detached", timeout: 12_000 });
  await page.locator("#paperPos").getByText(/BTC long · tp/).waitFor({ timeout: 12_000 });
  assert.match(await posText(), /\+\d[\d,]*\.\d\d USDC/);
  assert.equal(await page.locator("#paperPos .pcard").count(), 0, "no open position is left");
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
  await page.getByRole("button", { name: /^Limit long BTC 10x$/ }).click();
  await status(/Limit order placed \(paper\)/);
  await page.getByRole("heading", { name: "Open limit orders (1)" }).waitFor({ timeout: TMO });
  const rowText = await page.locator("#paperPos .ocard").first().innerText();
  assert.match(rowText, /BTC/); assert.match(rowText, /60,000\.00/); assert.match(rowText, /2,500\.00/);
  const cash = Number((await cashText()).match(/([\d,]+\.\d\d)/)[1].replace(/,/g, ""));
  assert.ok(cash <= 9_750 && cash > 9_700, `250 USDC collateral (plus fee) reserved, cash is ${cash}`);
  // the account value still counts the reserved cash and says so
  const eq = page.locator("[data-acct=equity]").filter({ visible: true }).first(); // the strip that is on screen at this width
  await eq.locator("[data-open-orders]").waitFor({ timeout: TMO });
  const eqText = await eq.innerText();
  assert.match(eqText, /10,000\.00/, `equity is unchanged by the reservation: ${eqText}`);
  const note = (await eq.locator("[data-open-orders]").innerText()).match(/^incl\. \$([\d,]+\.\d\d) in open orders$/);
  assert.ok(note && Math.abs(Number(note[1].replace(/,/g, "")) - (10_000 - cash)) < 0.01, `the note names the reserved cash: ${note?.[0]}`);
  await page.locator("#paperPos").getByRole("button", { name: "Cancel", exact: true }).click();
  await status(/Limit order cancelled/);
  await page.getByRole("heading", { name: "Open limit orders (0)" }).waitFor({ timeout: TMO });
  await page.getByText("No open limit orders.").waitFor();
  assert.match(await cashText(), /10,000\.00/);
  assert.equal(await page.locator("[data-acct=equity] [data-open-orders]").count(), 0, "no note once nothing is reserved");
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
  const share = page.locator("#paperPos .tcard").first().getByRole("button", { name: "Share this trade" });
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
  await page.getByRole("button", { name: "Leaders", exact: true }).click();
  const lb = page.locator("#social .card", { hasText: "Paper leaderboard" });
  await lb.waitFor({ timeout: TMO });
  await lb.getByText(/No ranked paper traders yet \(minimum 2 closed trades\)/).waitFor();
  assert.equal(await lb.getByRole("button", { name: /^Season \d+$/ }).first().getAttribute("aria-pressed"), "true");
  await lb.getByRole("button", { name: "All time" }).waitFor();
  const cd = lb.getByRole("timer");
  assert.match(await cd.innerText(), /^Season \d+ ends in /);
  await lb.getByText("Accounts are not reset; seasons only scope this board.").waitFor();
  const before = await cd.innerText();
  await lb.getByRole("button", { name: "All time" }).click();
  await page.locator("#social .card", { hasText: "Paper leaderboard" }).getByRole("timer", { hasText: "All time: every closed paper trade counts." }).waitFor({ timeout: TMO });
  await page.getByRole("button", { name: "Trade", exact: true }).click();
  await openBtc("100", 5);
  await page.locator("#paperPos").getByRole("button", { name: "Close", exact: true }).first().click();
  await page.locator("#paperPos").getByText(/Closed \(paper\)|BTC long/).first().waitFor();
  await page.waitForFunction(() => document.querySelectorAll("#paperPos h4").length > 0);
  await page.getByRole("button", { name: "Leaders", exact: true }).click();
  const lb2 = page.locator("#social .card", { hasText: "Paper leaderboard" });
  await lb2.waitFor({ timeout: TMO });
  await lb2.locator(".lrow").first().waitFor({ timeout: TMO });
  // Private by default (docs/privacy.md): the row is this trader's season pseudonym, never the wallet.
  const row = await lb2.locator(".lrow").first().innerText();
  assert.match(row, /[A-Z][a-z]+ [A-Z][a-z]+ #\d{4}/, `leaderboard row ${JSON.stringify(row)} shows a pseudonym`);
  assert.ok(!row.includes(s.wallet.slice(0, 4)) && !row.includes(s.wallet.slice(-4)), "the wallet is not on the board");
  await lb2.locator(".lrow.mine").first().waitFor({ timeout: TMO }); // the caller's own row is marked
  await page.locator("#social #privacyCard").waitFor({ timeout: TMO }); // the Privacy card is on the Leaders screen
  assert.match(row, /\b2 trades/);
  await page.locator("#social .me-pin").waitFor(); // your own rank is pinned
  await lb2.getByRole("button", { name: "ROI" }).click();
  await page.locator("#social .card", { hasText: "Paper leaderboard" }).locator(".lrow").first().waitFor({ timeout: TMO });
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
  await s.page.getByRole("button", { name: "Vault", exact: true }).click();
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
  await page.goto(stack.url + "x/a%23b?q=1&xref=evil");
  const box = page.locator("#noWallet");
  await box.getByText("Open this page in your wallet app:").waitFor({ timeout: TMO });
  const here = await page.evaluate(() => location.origin + location.pathname + location.search);
  const origin = new URL(stack.url).origin;
  assert.equal(here, `${origin}/x/a%23b?q=1&xref=evil`);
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

// -------------------------------------------------------------------------------------------------------------------
// Phone layout (390x844, touch, iPhone UA): no horizontal overflow in any state, the primary action and the tab bar always reachable.
test("signed out: markets with prices, a chart and an About card; the ticket is locked and says Connect wallet to trade", async () => {
  const { page } = s;
  // the logo host answers with a real (tiny) image; every other host is stubbed by the session
  await page.route("https://img.ringside.test/**", (r) => r.fulfill({ status: 200, contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#c64"/></svg>' }));
  await open();
  // the public list: real rows with a name, market cap / volume, a price and a change (a dash while there is no history)
  const rows = page.locator("#paperBox [role=listitem] button.mrow");
  await rows.first().waitFor({ timeout: TMO });
  const txt = await page.locator("#paperBox [role=list]").innerText();
  for (const t of ["RING", "Ringside Cat", "POOLY", "BTC", "ETH"]) assert.match(txt, new RegExp(t));
  assert.match(txt, /MC \$3\.90M/); assert.match(txt, /Vol \$310\.5K/); assert.match(txt, /Vol \$2\.00B/);
  const ringRow = rows.filter({ hasText: "RING" }).first();
  await ringRow.locator(".rp").getByText(/SOL$/).waitFor({ timeout: TMO });
  assert.match(await rows.filter({ hasText: "BTC" }).first().locator(".rp").innerText(), /^\$65,000\.00$/);
  // 24 h change: Hyperliquid's own (mark against prevDayPx; the fixture's prevDayPx equals the mark), a dash where there is no history yet
  assert.match(await rows.filter({ hasText: "BTC" }).first().locator(".chg").innerText(), /^(0\.00%|\+0\.00%|—|[+−]\d)/);
  assert.equal((await ringRow.locator(".chg").innerText()).trim(), "no 24h data", "a plain phrase, not a bare dash");
  assert.match(await ringRow.locator(".chg").getAttribute("title"), /not collected enough price history/);
  assert.equal(await page.locator("#paperBox .mrow .strip, #paperBox .home > .strip:not([hidden])").count(), 0, "no account strip when signed out");
  // token logos are <img> with a no-referrer policy, lazy, and fall back to the letters when they fail to load
  const img = ringRow.locator("img.tav-img");
  assert.equal(await img.count(), 1); assert.equal(await img.getAttribute("referrerpolicy"), "no-referrer"); assert.equal(await img.getAttribute("loading"), "lazy"); assert.equal(await img.getAttribute("decoding"), "async");
  assert.match(await img.getAttribute("src"), /^https:\/\/img\.ringside\.test\//);
  await img.evaluate((i) => i.dispatchEvent(new Event("error")));
  assert.equal(await ringRow.locator("img.tav-img").count(), 0, "a logo that fails to load is removed: the letter avatar stays");
  assert.equal(await rows.filter({ hasText: "POOLY" }).first().locator("img").count(), 0, "no logo, no <img>");

  // a market screen: price, change, chart with 5 ranges, About
  await rows.filter({ hasText: "RING" }).first().click();
  await page.locator("#pPrice").getByText(/SOL$/).waitFor({ timeout: TMO });
  assert.deepEqual(await page.locator(".tfs button").allInnerTexts(), ["5m", "1h", "6h", "24h", "7d"]);
  assert.equal(await page.locator(".tfs button[aria-pressed=true]").innerText(), "24h");
  await page.locator(".chart-lw canvas").first().waitFor();
  const about = page.locator("#pAbout");
  await about.waitFor({ state: "visible", timeout: TMO });
  assert.match(await about.innerText(), /About Ringside Cat/); assert.match(await about.innerText(), /mascot of the Ringside launchpad/);
  assert.equal(await page.locator("#pAboutDesc").evaluate((e) => getComputedStyle(e).webkitLineClamp), "3", "collapsed to 3 lines");
  await page.getByRole("button", { name: "Show more" }).click();
  assert.equal(await page.locator("#pAboutDesc").evaluate((e) => getComputedStyle(e).display), "block");
  await page.getByRole("button", { name: "Show less" }).waitFor();
  const links = about.locator("a.lnk");
  assert.deepEqual(await links.allInnerTexts(), ["Website", "X", "Telegram", "Discord"]);
  for (const a of await links.all()) { assert.equal(await a.getAttribute("target"), "_blank"); assert.equal(await a.getAttribute("rel"), "noopener noreferrer nofollow"); assert.match(await a.getAttribute("href"), /^https:\/\//); }
  assert.equal(await links.nth(1).getAttribute("href"), "https://x.com/ringsidecat"); assert.equal(await links.nth(2).getAttribute("href"), "https://t.me/ringsidecat_chat");
  const st = await about.locator(".about-stats").innerText();
  assert.match(st, /Market cap\s*\$3\.90M/); assert.match(st, /24h volume\s*\$310\.5K/); assert.match(st, /Liquidity \(pool SOL\)\s*\$/); assert.match(st, /Paper open interest/); assert.match(st, /Max leverage\s*\d+x/);
  // the 5 m / 24 h chips load server candles; a Solana pool's history is short, and the page says since when
  await page.locator(".tfs button", { hasText: "7d" }).click();
  await page.locator("#pSince").getByText(/^History since /).waitFor({ timeout: TMO });

  // the ticket is visible but locked; its button says what to do
  const cta = page.locator("#pAction");
  assert.equal((await cta.innerText()).trim(), "Connect wallet to trade");
  assert.equal(await cta.isEnabled(), true);
  assert.equal(await page.locator("#pCol").evaluate((e) => e.hasAttribute("inert")), true, "the ticket form is inert");
  assert.equal(await page.locator("#paperTicket .tk .tip").first().evaluate((e) => e.hasAttribute("inert")), false, "the (i) help buttons stay usable signed out");
  assert.equal(await page.locator("#pCol").isVisible(), true);
  // a Hyperliquid market has a real 7 d chart at once (backfilled), a name and no market cap row
  await page.locator("#pMarketBtn").click();
  await page.locator("#pSearch").fill("BTC");
  await page.locator("#paperBox [role=listitem] button", { hasText: "BTC" }).first().click();
  await page.locator("#pAbout").getByText(/About Bitcoin/).waitFor({ timeout: TMO });
  await page.locator(".tfs button", { hasText: "7d" }).click();
  await page.waitForTimeout(800);
  assert.equal(await page.locator("#pSince").innerText(), "", "majors have the whole range, no 'history since'");
  assert.doesNotMatch(await page.locator("#pAbout .about-stats").innerText(), /Market cap/);
  const png = await chartInk(page);
  assert.ok(png > 800, `the chart drew candles (${png} painted pixels)`);
  assert.match(await page.locator("#pChg").innerText(), /^[+−]?\d+\.\d\d%$/);
  // the Connect button runs the connect flow (the one test wallet connects at once), then asks for the free signature
  assert.equal((await s.walletCalls()).signMessage, 0, "nothing was signed while browsing");
  await cta.click();
  await page.getByRole("button", { name: /^Sign in as/ }).waitFor({ timeout: TMO });
  assert.equal((await s.walletCalls()).signMessage, 0, "connecting is not signing");
  await page.getByRole("button", { name: /^Sign in as/ }).click();
  await page.locator("#paperTicket .mview [data-acct=cash]").first().getByText(/\d/).waitFor({ timeout: TMO });
  await page.locator("#pAction", { hasText: /^(Long|Increase long) BTC/ }).waitFor({ timeout: TMO });
  assert.equal(await page.locator("#pCol").evaluate((e) => e.hasAttribute("inert")), false, "unlocked once signed in");
  await finish();
});

test("signed out: Positions asks to connect, Leaders shows the public board, Vault asks to connect; the public API needs no token", async () => {
  await s.ctx.close();
  s = await newSession(browser, stack, newWallet(), { userAgent: UA_IPHONE, viewport: { width: 390, height: 844 }, isMobile: true });
  const { page } = s;
  // a player with 2 closed trades, so the public leaderboard has a row
  const mk = (q) => stack.svc.markets({ q }).markets[0], w = newWallet().wallet;
  for (let i = 0; i < 2; i++) {
    await stack.svc.order(w, { mint: mk("RING").mint, side: 0, action: "open", collateral: 20_000_000n, sizeUsd: 30_000_000n, referencePriceQ64: BigInt(mk("RING").fillQ64.openLong), slippageBps: 100 });
    await stack.svc.order(w, { mint: mk("RING").mint, side: 0, action: "close", referencePriceQ64: BigInt(mk("RING").fillQ64.closeLong), slippageBps: 100 });
  }
  const reqs = [];
  page.on("request", (r) => { if (/\/social\/paper\//.test(r.url())) reqs.push(r); });
  await open();
  await page.locator("#paperBox .mrow").first().waitFor({ timeout: TMO });
  await page.getByRole("button", { name: "Positions", exact: true }).click();
  await page.locator("#posConnect").getByText(/Connect a wallet to open paper positions/).waitFor({ timeout: TMO });
  await page.getByRole("button", { name: "Leaders", exact: true }).click();
  await page.locator("#social .lrow").first().waitFor({ timeout: TMO });
  assert.match(await page.locator("#social").innerText(), /Paper leaderboard/);
  assert.equal(await page.locator("#social .me-pin").count(), 0);
  await page.getByRole("button", { name: "Vault", exact: true }).click();
  await page.locator("#vaultConnect").getByText(/Connect a wallet to deposit paper USDC/).waitFor({ timeout: TMO });
  await page.locator("#vaultConnect").getByRole("button", { name: "Connect wallet" }).click();
  await page.getByRole("button", { name: /^Sign in as/ }).waitFor({ timeout: TMO }).catch(() => {});
  const paths = [...new Set(reqs.map((r) => new URL(r.url()).pathname.replace(/\/markets\/[^/]+$/, "/markets/:id")))].sort();
  assert.ok(paths.every((p) => /\/paper\/(status|markets|markets\/:id|leaderboard|seasons|account|orders|trades|lp|stats|challenge|challenge\/history)$/.test(p)), paths.join(", "));
  assert.ok(reqs.filter((r) => /\/paper\/(markets|leaderboard|seasons)/.test(r.url())).every((r) => !r.headers().authorization), "the public calls carry no token");
  await finish();
});

test("phone 390px: no horizontal overflow in any state, primary action and tab bar stay on screen", async () => {
  await s.ctx.close();
  s = await newSession(browser, stack, newWallet(), { userAgent: UA_IPHONE, viewport: { width: 390, height: 844 }, isMobile: true });
  const { page } = s;
  const overflow = async (state) => {
    await page.waitForTimeout(250);
    const m = await page.evaluate(() => ({ sw: document.scrollingElement.scrollWidth, iw: window.innerWidth }));
    assert.ok(m.sw <= m.iw, `${state}: horizontal overflow (scrollWidth ${m.sw} > innerWidth ${m.iw})`);
  };
  const onScreen = async (loc, what) => {
    const b = await loc.boundingBox();
    assert.ok(b && b.y >= 0 && b.y + b.height <= 844 + 0.5 && b.x >= 0 && b.x + b.width <= 390 + 0.5, `${what} is not fully on screen: ${JSON.stringify(b)}`);
  };
  const tabBtn = (n) => page.getByRole("button", { name: n, exact: true });
  await open();
  const viewport = await page.evaluate(() => document.querySelector("meta[name=viewport]").content);
  assert.match(viewport, /width=device-width/); assert.match(viewport, /initial-scale=1/); assert.match(viewport, /viewport-fit=cover/);
  await page.getByRole("heading", { name: "Connect a wallet to start paper trading" }).waitFor({ timeout: TMO });
  await overflow("signed out");
  await page.locator("#paperBox .mrow").first().waitFor({ timeout: TMO });
  await overflow("signed out, market list");
  await page.locator("#paperBox [role=listitem] button", { hasText: "RING" }).first().click();
  await page.locator("#pAbout").waitFor({ state: "visible", timeout: TMO });
  await overflow("signed out, market screen with About");
  await page.locator("#pAbout .about-desc").scrollIntoViewIfNeeded();
  await page.getByRole("button", { name: "Show more" }).click();
  await overflow("signed out, About expanded");
  const cta = page.locator("#pAction");
  await onScreen(cta, "Connect wallet to trade");
  await page.locator("#pMarketBtn").click(); // back to the list through the sheet
  await page.getByRole("dialog", { name: "Choose a market" }).getByRole("button", { name: "Close" }).click();
  await page.locator("[aria-label='Back to the market list']").click();
  await page.locator("#paperBox .mrow").first().waitFor({ timeout: TMO });
  await page.getByRole("button", { name: "Connect wallet", exact: true }).click();
  await page.getByRole("button", { name: /^Sign in as/ }).click();
  await page.locator("#paperTicket [data-acct=cash]").first().getByText(/\d/).waitFor({ timeout: TMO }).catch(() => {});
  // home: the market list is the landing screen
  await page.locator("#pSearch").waitFor({ timeout: TMO });
  await page.locator("#paperBox .mrow").first().waitFor({ timeout: TMO });
  await overflow("home / market list");
  for (const chip of ["All", "Memecoins", "Majors", "Ringside"]) await page.getByRole("button", { name: chip, exact: true }).waitFor();
  const rowH = await page.locator("#paperBox .mrow").first().evaluate((e) => e.getBoundingClientRect().height);
  assert.ok(rowH >= 44, `market rows are tap-sized (${rowH}px)`);
  // the bottom tab bar is fixed, on screen and respects the safe area
  const bar = page.locator("#tabs");
  assert.equal(await bar.evaluate((e) => getComputedStyle(e).position), "fixed");
  await onScreen(bar, "tab bar");
  for (const n of ["Trade", "Positions", "Leaders", "Vault"]) await onScreen(tabBtn(n), `tab ${n}`);
  assert.equal(await tabBtn("Trade").getAttribute("aria-pressed"), "true");
  // market screen with the sticky action button
  await pick("BTC", "BTC");
  await overflow("market screen");
  await page.locator("#pPrice").getByText(/\$65,000/).waitFor({ timeout: TMO });
  await page.locator(".chart-lw canvas").first().waitFor();
  await overflow("market screen with the chart");
  await page.locator("#pCol").fill("250");
  await page.locator("[data-lev='10']").click();
  const act = page.locator("#pAction");
  await act.waitFor();
  await onScreen(act, "primary action");
  assert.match(await act.innerText(), /^Long BTC 10x$/);
  assert.equal(await act.evaluate((e) => getComputedStyle(e.parentElement).position), "fixed", "the action bar is fixed on a phone");
  await page.getByText("Take profit / Stop loss").click();
  await page.locator("#pTp").fill("70000");
  await overflow("ticket filled, TP/SL open");
  await page.mouse.wheel(0, 3000);
  await onScreen(act, "primary action after scrolling");
  // market sheet
  await page.locator("#pMarketBtn").click();
  await page.getByRole("dialog", { name: "Choose a market" }).waitFor();
  await overflow("market sheet");
  await page.locator("#pSearch").fill("PO");
  await page.locator("#paperBox [role=listitem] button", { hasText: "POOLY" }).first().waitFor({ timeout: TMO });
  await overflow("market sheet, search results");
  await page.getByRole("dialog", { name: "Choose a market" }).getByRole("button", { name: "Close" }).click();
  await page.getByRole("dialog", { name: "Choose a market" }).waitFor({ state: "detached" }).catch(() => {});
  // positions, orders, closed trades
  const w = s.wallet, svc = stack.svc;
  const mk = (q) => svc.markets({ q }).markets[0];
  const btc = mk("BTC"), eth = mk("ETH"), ring = mk("RING");
  await svc.order(w, { mint: btc.mint, side: 0, action: "open", collateral: 150_000_000n, sizeUsd: 900_000_000n, referencePriceQ64: BigInt(btc.fillQ64.openLong), slippageBps: 100 });
  await svc.order(w, { mint: eth.mint, side: 1, action: "open", collateral: 100_000_000n, sizeUsd: 300_000_000n, referencePriceQ64: BigInt(eth.fillQ64.openShort), slippageBps: 100 });
  await svc.setTriggers(w, btc.mint, 0, { stopLossQ64: BigInt(btc.markQ64) * 9n / 10n, takeProfitQ64: BigInt(btc.markQ64) * 12n / 10n });
  await svc.order(w, { mint: btc.mint, side: 0, action: "increase", type: "limit", collateral: 50_000_000n, sizeUsd: 250_000_000n, limitPriceQ64: BigInt(btc.markQ64) * 9n / 10n });
  for (let i = 0; i < 2; i++) {
    await svc.order(w, { mint: ring.mint, side: 0, action: "open", collateral: 20_000_000n, sizeUsd: 30_000_000n, referencePriceQ64: BigInt(mk("RING").fillQ64.openLong), slippageBps: 100 });
    await svc.order(w, { mint: ring.mint, side: 0, action: "close", referencePriceQ64: BigInt(mk("RING").fillQ64.closeLong), slippageBps: 100 });
  }
  await tabBtn("Positions").click();
  await page.locator("#paperPos .pcard").first().waitFor({ timeout: 12_000 });
  assert.equal(await page.locator("#paperPos table").count(), 0, "no tables on a phone");
  await page.locator("#paperPos .ocard").first().waitFor({ timeout: 12_000 });
  await overflow("positions and orders");
  assert.equal(await page.locator("#pAction").isVisible(), false, "the trade button is not shown on the positions tab");
  await page.locator("#paperPos").getByRole("button", { name: "TP/SL", exact: true }).first().click();
  const editor = page.getByRole("dialog", { name: /^TP\/SL for/ });
  await editor.waitFor();
  assert.equal(await page.getByRole("dialog", { name: /^TP\/SL for/ }).count(), 1, "one TP/SL editor");
  await onScreen(editor.getByRole("button", { name: "Save", exact: true }), "TP/SL Save");
  await overflow("TP/SL sheet");
  await editor.getByRole("button", { name: "Cancel", exact: true }).click();
  await editor.waitFor({ state: "detached" });
  await page.locator("#paperPos").getByRole("button", { name: "Share" }).first().click();
  const card = page.getByRole("dialog", { name: "Share your paper PnL card" });
  await card.waitFor();
  await overflow("PnL card modal");
  await page.keyboard.press("Escape");
  await card.waitFor({ state: "detached" });
  await tabBtn("Leaders").click();
  await page.locator("#social .lrow").first().waitFor({ timeout: TMO });
  await overflow("leaders");
  await onScreen(page.locator("#social .me-pin"), "own rank");
  await tabBtn("Vault").click();
  await page.getByRole("heading", { name: "Paper vault" }).waitFor({ timeout: TMO });
  await overflow("vault");
  await page.getByRole("heading", { name: "Paper stats" }).scrollIntoViewIfNeeded();
  await overflow("vault, stats");
  assert.equal(await page.locator("#social table").count(), 0, "no tables on a phone");
  await finish();
});

// -------------------------------------------------------------------------------------------------------------------
// Growth: invite links and the daily challenge
import { b58 } from "../paper-harness.mjs";
const PHONE_SESSION = { userAgent: UA_IPHONE, viewport: { width: 390, height: 844 }, isMobile: true };
/** A signed-in API client for a wallet, through the app's own /social proxy. */
async function apiLogin(w) {
  const post = (path, body) => fetch(`${stack.url}social${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
  const n = await post("/auth/nonce", { wallet: w.wallet });
  const v = await post("/auth/verify", { wallet: w.wallet, message: n.message, signature: b58(w.sign(n.message)) });
  return { token: v.token, get: (path) => fetch(`${stack.url}social${path}`, { headers: { authorization: `Bearer ${v.token}` } }).then((r) => r.json()) };
}
const nowSec = () => Math.floor(Date.now() / 1000);
/** Four winning closed trades for a wallet (BTC and a memecoin, long and short, 1x), so every challenge of the rotation ranks it. */
function winTrades(wallet, pnl, ts = nowSec()) {
  // Profiles are private by default (docs/privacy.md) and the public challenge / invite boards list opted-in wallets only: opt this one in.
  if (!stack.store.database.prepare("SELECT 1 FROM profiles WHERE wallet = ?").get(wallet)) stack.store.putProfile({ wallet, displayName: "", bio: "", avatarUrl: null, public: true, allowCopy: false, hideFromLeaderboard: false });
  for (const [mint, side] of [["hl:BTC", 0], ["hl:BTC", 1], ["hl:DOGE", 0], ["hl:DOGE", 1]]) stack.ps.addTrade({ ts, wallet, mint, kind: "close", side, sizeUsd: 100_000_000n, collateral: 100_000_000n, px: 1n, mark: 1n, fee: 0n, payout: BigInt(100 + pnl) * 1_000_000n, pnl: BigInt(pnl) * 1_000_000n, basis: 100_000_000n });
}
const noOverflow = async (page, state) => {
  await page.waitForTimeout(250);
  const m = await page.evaluate(() => ({ sw: document.scrollingElement.scrollWidth, iw: window.innerWidth }));
  assert.ok(m.sw <= m.iw, `${state}: horizontal overflow (scrollWidth ${m.sw} > innerWidth ${m.iw})`);
};
const connectAndSignIn = async (page) => {
  await page.getByRole("button", { name: "Connect wallet", exact: true }).first().click();
  await page.getByRole("button", { name: /^Sign in as/ }).click();
  await page.locator("#paperTicket [data-acct=cash]").first().getByText(/\d/).waitFor({ timeout: TMO });
};

test("referral: ?ref= is kept, stripped from the address bar, sent on the first sign-in and creates the referral; the page never says whether it was valid", async () => {
  const referrer = await apiLogin(newWallet());
  const { code } = await referrer.get("/social/invite");
  assert.match(code, /^[0-9A-Z]{8}$/);
  const { page } = s;
  await page.goto(`${stack.url}?ref=${code.toLowerCase()}&utm=1#top`);
  await page.getByRole("button", { name: "Connect wallet" }).waitFor({ timeout: TMO });
  assert.equal(await page.evaluate(() => location.search + location.hash), "?utm=1#top", "ref removed, the rest of the URL kept");
  assert.equal(await page.evaluate(() => sessionStorage.getItem("ringside.ref")), code);
  await page.reload(); // the address no longer carries it, the session does
  await connectAndSignIn(page);
  assert.equal(await page.evaluate(() => sessionStorage.getItem("ringside.ref")), null, "used once, then forgotten");
  assert.equal((await referrer.get("/social/invite")).invited, 1, "the server linked this wallet to the referrer");
  assert.equal(await page.getByText(/referr|invalid code|invite code/i).count(), 0, "nothing on the page reveals the code's outcome");
  await finish();
});

test("referral: a phone without a wallet gets open-in-wallet links that carry the invite code (the wallet's browser has its own storage)", async () => {
  const referrer = await apiLogin(newWallet());
  const { code } = await referrer.get("/social/invite");
  await noWalletSession({ userAgent: UA_ANDROID_WEBVIEW, viewport: PHONE, isMobile: true });
  await s.page.goto(`${stack.url}?ref=${code}`);
  await s.page.locator("#noWallet").getByText("Open this page in your wallet app:").waitFor({ timeout: TMO });
  assert.equal(await s.page.evaluate(() => location.search), "");
  const links = await hrefs("#noWallet a.open-in");
  const here = `${new URL(stack.url).origin}/?ref=${code}`;
  assert.equal(links.length, 3);
  for (const l of links) assert.ok(l.includes(encodeURIComponent(here)), l);
  assert.equal(await s.page.locator("#jupiterRow input").inputValue(), here);
  await finish();
});

test("referral: an invalid or unknown ?ref= is stripped silently and sign-in works as usual", async () => {
  const { page } = s;
  await page.goto(`${stack.url}?ref=not-a-code`);
  await page.getByRole("button", { name: "Connect wallet" }).waitFor({ timeout: TMO });
  assert.equal(await page.evaluate(() => location.search), "");
  assert.equal(await page.evaluate(() => sessionStorage.getItem("ringside.ref")), null);
  await page.goto(`${stack.url}?ref=ZZZZZZZZ`); // well-formed but nobody's
  await page.getByRole("button", { name: "Connect wallet" }).waitFor({ timeout: TMO });
  assert.equal(await page.evaluate(() => location.search), "");
  await connectAndSignIn(page);
  assert.equal(await page.getByText(/ZZZZZZZZ|invalid|unknown code/i).count(), 0);
  await finish();
});

test("invite card: Leaders tab and account menu, Copy (clipboard and fallback), Share (system sheet or X intent), counts", async () => {
  await s.ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(stack.url).origin });
  const { page } = s;
  await signIn();
  await page.getByRole("button", { name: "Leaders", exact: true }).click();
  const card = page.locator("#social [data-invite]");
  await card.getByRole("heading", { name: "Invite friends" }).waitFor({ timeout: TMO });
  const link = await card.locator("input").inputValue();
  assert.match(link, /\/\?ref=[0-9A-Z]{8}$/);
  assert.equal((await card.locator("[data-invite-counts]").innerText()).trim(), "Invited 0 · Active 0 (3+ trades)");
  await card.getByRole("button", { name: "Copy" }).click();
  await card.getByText("Link copied.").waitFor({ timeout: TMO });
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), link);
  // fallback: the async clipboard is refused (insecure origin / no permission), the hidden-textarea path still copies
  await page.evaluate(() => navigator.clipboard.writeText("something else"));
  await page.evaluate(() => { navigator.clipboard.writeText = () => Promise.reject(new Error("denied")); });
  await card.getByRole("button", { name: "Copy" }).click();
  await page.waitForTimeout(400); // the fallback is synchronous after the rejected write
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), link, "execCommand fallback copied the link");
  // Share without navigator.share: an X intent with our own text, URL-encoded, in a new window
  await page.evaluate(() => { Object.defineProperty(navigator, "share", { value: undefined, configurable: true }); window.__opened = []; window.open = (...a) => { window.__opened.push(a); return null; }; });
  await card.getByRole("button", { name: "Share" }).click();
  const [[opened, , features]] = await page.evaluate(() => window.__opened);
  const u = new URL(opened);
  assert.equal(u.origin + u.pathname, "https://x.com/intent/post");
  assert.equal(u.searchParams.get("text"), `Paper-trade memecoin perps with me on Ringside — free, no real money. ${link}`);
  assert.match(opened, /text=Paper-trade%20memecoin/);
  assert.match(features, /noopener/);
  // Share with navigator.share: the system sheet gets our text and the link; cancelling it is silent
  await page.evaluate(() => { window.__shared = []; Object.defineProperty(navigator, "share", { value: async (d) => { window.__shared.push(d); throw new DOMException("cancelled", "AbortError"); }, configurable: true }); window.__opened = []; });
  await card.getByRole("button", { name: "Share" }).click();
  await page.waitForFunction(() => window.__shared.length === 1);
  assert.deepEqual(await page.evaluate(() => [window.__shared[0].url, window.__opened.length]), [link, 0]);
  // the account menu holds the same card, and disconnect
  await page.locator("#acctBtn").click();
  const menu = page.locator("#acctSheet");
  await menu.locator("[data-invite] input").waitFor({ timeout: TMO });
  await page.waitForFunction(() => document.querySelector("#acctSheet [data-invite] input").value.length > 0);
  assert.equal(await menu.locator("[data-invite] input").inputValue(), link);
  await menu.getByRole("button", { name: "Disconnect" }).click();
  await page.getByRole("button", { name: "Connect wallet" }).first().waitFor({ timeout: TMO });
  assert.equal(await page.locator("#acctBtn").isVisible(), false);
  await finish();
});

test("challenge banner: signed out it shows the title and a countdown; the sheet has the rule, top 10, yesterday's winners and a connect button", async () => {
  const rivals = [newWallet().wallet, newWallet().wallet];
  winTrades(rivals[0], 30); winTrades(rivals[1], 20); winTrades(rivals[0], 40, nowSec() - 86_400);
  const { page } = s;
  await open();
  const banner = page.locator("#chalBanner");
  await banner.waitFor({ state: "visible", timeout: TMO });
  assert.equal(await banner.locator("svg").first().getAttribute("stroke"), "currentColor", "an inline stroke icon");
  const cd = await banner.locator("[role=timer]").innerText();
  assert.match(cd, /^ends in (\d+h \d+m|\d+m|<1m)$/);
  assert.ok((await banner.locator(".chal-title").innerText()).length > 5);
  assert.equal(await banner.locator(".chal-me").isVisible(), false);
  await banner.click();
  const sheet = page.locator("#chalSheet");
  await sheet.getByRole("heading", { name: "Daily challenge" }).waitFor({ timeout: TMO });
  await sheet.locator("[data-chal-row]").first().waitFor({ timeout: TMO });
  assert.equal(await sheet.locator("[data-chal-row]").count(), 2);
  assert.match(await sheet.locator(".chal-rule").innerText(), /Paper trading only/);
  assert.match(await sheet.locator("[role=timer]").first().innerText(), /^Ends in /);
  await sheet.getByRole("heading", { name: "Yesterday's winners" }).waitFor();
  await sheet.locator("[data-chal-day]").first().getByText("Yesterday").waitFor({ timeout: TMO });
  assert.match(await sheet.locator("[data-chal-day]").first().innerText(), /\+/);
  assert.equal(await sheet.getByRole("button", { name: "Copy winner post" }).count(), 0);
  await sheet.getByRole("button", { name: "Connect wallet to compete" }).waitFor();
  await page.keyboard.press("Escape");
  await sheet.waitFor({ state: "detached" });
  await finish();
});

test("challenge banner: signed in it shows your rank, and the sheet pins it; non-admins never see the winner-post button", async () => {
  const rivals = [newWallet().wallet, newWallet().wallet, newWallet().wallet];
  winTrades(rivals[0], 50); winTrades(rivals[1], 40); winTrades(s.wallet, 30); winTrades(rivals[2], 10); winTrades(rivals[0], 60, nowSec() - 86_400);
  const { page } = s;
  await signIn();
  const banner = page.locator("#chalBanner");
  await banner.locator(".chal-me").getByText("#3 you").waitFor({ timeout: TMO });
  assert.match(await banner.locator("[role=timer]").innerText(), /^ends in /);
  await banner.click();
  const sheet = page.locator("#chalSheet");
  await sheet.locator("[data-chal-row]").nth(3).waitFor({ timeout: TMO });
  assert.equal(await sheet.locator("[data-chal-row]").count(), 4);
  assert.match(await sheet.locator("[data-chal-row].mine").innerText(), /^3\s+\S+[\s\S]*\(you\)/);
  assert.match(await sheet.locator("[data-chal-me]").innerText(), /YOU\s+#3/);
  assert.equal(await sheet.getByRole("button", { name: "Connect wallet to compete" }).count(), 0);
  await sheet.locator("[data-chal-day]").first().waitFor({ timeout: TMO });
  assert.equal(await sheet.getByRole("button", { name: "Copy winner post" }).count(), 0, "a non-admin sees nothing");
  assert.equal(await sheet.getByText(/winner post/i).count(), 0);
  await finish();
});

test("challenge: an admin wallet gets a Copy winner post button for yesterday, and it copies the post text", async () => {
  const w = newWallet();
  await s.ctx.close(); await stack.close();
  stack = await startStack(app, { adminWallets: [w.wallet] });
  s = await newSession(browser, stack, w);
  await s.ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(stack.url).origin });
  winTrades(newWallet().wallet, 25, nowSec() - 86_400);
  const { page } = s;
  await signIn();
  await page.locator("#chalBanner").click();
  const btn = page.locator("#chalSheet").getByRole("button", { name: "Copy winner post" });
  await btn.waitFor({ timeout: TMO });
  await btn.click();
  await page.locator("#chalSheet").getByText("Winner post copied.").waitFor({ timeout: TMO });
  const text = await page.evaluate(() => navigator.clipboard.readText());
  assert.match(text, /^🏆 Ringside daily challenge — /);
  assert.match(text, /Winner: .+ with \+/);
  assert.ok(text.length < 280);
  await finish();
});

test("leaders: PnL / ROI / Invites switcher; Invites asks signed-out visitors to connect, and ranks inviters once signed in", async () => {
  const { page } = s;
  await open();
  await page.getByRole("button", { name: "Leaders", exact: true }).click();
  const lb = page.locator("#social .card", { hasText: "Paper leaderboard" });
  for (const n of ["PnL", "ROI", "Invites"]) await lb.getByRole("button", { name: n, exact: true }).waitFor({ timeout: TMO });
  assert.equal(await lb.getByRole("button", { name: "Win rate" }).count(), 0);
  assert.ok(await lb.getByRole("button", { name: /^Season \d+$|^Current$/ }).count() >= 1, "the season switcher stays");
  assert.equal(await page.locator("#social [data-invite]").count(), 0, "no invite card signed out");
  await lb.getByRole("button", { name: "Invites", exact: true }).click();
  const gate = page.locator("#social [data-invites-gate]");
  await gate.getByRole("button", { name: "Connect wallet" }).waitFor({ timeout: TMO });
  assert.equal(await page.locator("#social .lrow").count(), 0);
  // signed in: one referral that is counted and active (3 closed trades) makes this wallet's row
  await page.getByRole("button", { name: "Trade", exact: true }).click();
  await connectAndSignIn(page);
  stack.store.putProfile({ wallet: s.wallet, displayName: "", bio: "", avatarUrl: null, public: true, allowCopy: false, hideFromLeaderboard: false }); // the invites board lists opted-in wallets only
  const friend = newWallet().wallet;
  winTrades(friend, 5);
  stack.store.database.prepare("INSERT INTO growth_referrals (referred, referrer, created_at, referred_first_seen, counted) VALUES (?, ?, ?, ?, 1)").run(friend, s.wallet, nowSec(), nowSec());
  await page.getByRole("button", { name: "Leaders", exact: true }).click();
  const lb2 = page.locator("#social .card", { hasText: "Paper leaderboard" });
  await lb2.getByRole("button", { name: "Invites", exact: true }).click();
  await lb2.getByRole("button", { name: "All time" }).click();
  const row = page.locator("#social [data-invite-row]").first();
  await row.waitFor({ timeout: TMO });
  assert.match(await row.innerText(), /1 active/);
  assert.match(await row.innerText(), /1 invited/);
  assert.match(await page.locator("#social .me-pin").innerText(), /#1[\s\S]*1 active/);
  await page.locator("#social [data-invite-counts]").getByText("Invited 1 · Active 1 (3+ trades)").waitFor({ timeout: TMO });
  await finish();
});

test("phone 390px: no horizontal overflow in the banner, challenge sheet, invite card, account menu and invites tab", async () => {
  await s.ctx.close();
  s = await newSession(browser, stack, newWallet(), PHONE_SESSION);
  winTrades(newWallet().wallet, 80); winTrades(newWallet().wallet, 20, nowSec() - 86_400);
  const { page } = s;
  await open();
  await page.locator("#chalBanner").waitFor({ state: "visible", timeout: TMO });
  await noOverflow(page, "home with the challenge banner, signed out");
  await page.locator("#chalBanner").click();
  await page.locator("#chalSheet [data-chal-row]").first().waitFor({ timeout: TMO });
  await noOverflow(page, "challenge sheet, signed out");
  const b = await page.locator("#chalSheet").boundingBox();
  assert.ok(b.x >= 0 && b.x + b.width <= 390.5, `sheet fits the screen ${JSON.stringify(b)}`);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Leaders", exact: true }).click();
  await page.getByRole("button", { name: "Invites", exact: true }).click();
  await page.locator("[data-invites-gate]").waitFor({ timeout: TMO });
  await noOverflow(page, "Invites tab, signed out");
  await page.getByRole("button", { name: "Trade", exact: true }).click();
  await connectAndSignIn(page);
  await page.locator("#chalBanner .chal-cd").waitFor();
  await noOverflow(page, "home with the banner, signed in");
  await page.locator("#chalBanner").click();
  await page.locator("#chalSheet [data-chal-me]").waitFor({ timeout: TMO });
  await noOverflow(page, "challenge sheet, signed in");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Leaders", exact: true }).click();
  await page.locator("#social [data-invite-counts]").getByText(/^Invited 0/).waitFor({ timeout: TMO });
  await noOverflow(page, "Leaders with the invite card");
  await page.getByRole("button", { name: "Invites", exact: true }).click();
  await page.locator("#social .lb").getByText(/No ranked inviters yet/).waitFor({ timeout: TMO });
  await noOverflow(page, "Invites tab, signed in");
  await page.locator("#acctBtn").click();
  await page.locator("#acctSheet [data-invite] input").waitFor({ timeout: TMO });
  await noOverflow(page, "account menu");
  const hdr = await page.locator("header.top").evaluate((e) => ({ sw: e.scrollWidth, cw: e.clientWidth }));
  assert.ok(hdr.sw <= hdr.cw, `header fits at 390px ${JSON.stringify(hdr)}`);
  await finish();
});

// -------------------------------------------------------------------------------------------------------------------
// Admin statistics: the account menu offers the page only to an admin wallet (the quiet probe answers 200); nobody else ever sees it.
test("admin: a non-admin wallet has no Admin entry, and the stats route answers 403 to it", async () => {
  const { page } = s;
  await signIn();
  await page.locator("#acctBtn").click();
  await page.locator("#acctSheet [data-invite] input").waitFor({ timeout: TMO });
  assert.equal(await page.getByRole("button", { name: "Admin statistics" }).count(), 0, "a non-admin sees no Admin entry");
  assert.equal(await page.locator("#adminPage").count(), 0);
  const me = await apiLogin(newWallet());
  assert.equal((await fetch(`${stack.url}social/paper/admin/stats`, { headers: { authorization: `Bearer ${me.token}` } })).status, 403);
  assert.equal((await fetch(`${stack.url}social/paper/admin/stats`)).status, 401);
  await finish();
});

test("admin: an admin wallet sees the Admin entry; the page has KPI tiles, charts on canvas, top markets and fits a 390px phone", async () => {
  const w = newWallet();
  await s.ctx.close(); await stack.close();
  stack = await startStack(app, { adminWallets: [w.wallet] });
  s = await newSession(browser, stack, w, PHONE_SESSION);
  // activity today and yesterday, from other wallets: signs-ins, closed trades on a major and a memecoin, a liquidation
  const rivals = [newWallet().wallet, newWallet().wallet, newWallet().wallet];
  rivals.forEach((r, i) => { stack.store.database.prepare("INSERT OR IGNORE INTO users (wallet, first_seen) VALUES (?, ?)").run(r, nowSec() - i * 86_400 * 2); });
  winTrades(rivals[0], 40); winTrades(rivals[1], 25); winTrades(rivals[0], 10, nowSec() - 86_400);
  stack.ps.addTrade({ ts: nowSec(), wallet: rivals[2], mint: "hl:ETH", kind: "liquidation", side: 0, sizeUsd: 300_000_000n, collateral: 30_000_000n, px: 1n, mark: 1n, fee: 0n, payout: 0n, pnl: -30_000_000n, basis: 30_000_000n });
  const { page } = s;
  await open();
  await connectAndSignIn(page);
  await page.locator("#acctBtn").click();
  const entry = page.locator("#acctSheet").getByRole("button", { name: "Admin statistics" });
  await entry.waitFor({ timeout: TMO });
  await noOverflow(page, "account menu with the Admin entry");
  await entry.click();
  const adm = page.locator("#adminPage");
  await adm.getByRole("heading", { name: "Admin" }).waitFor({ timeout: TMO });
  await adm.locator("[data-kpi=tradesClosed]").waitFor({ timeout: TMO });
  assert.equal(await adm.locator("[data-kpi]").count(), 7 + 3 + 4, "every KPI tile, the totals and the vault / invite tiles");
  assert.match(await adm.locator("[data-kpi=tradesClosed]").innerText(), /Trades closed\s+9\s+yesterday 4 · \+125%/i, "today's 8 wins + 1 liquidation vs yesterday's 4");
  assert.match(await adm.locator("[data-kpi=liquidations]").innerText(), /Liquidations\s+1\s+yesterday 0 · new/i);
  assert.equal(await adm.locator("canvas.adm-cv").count(), 7);
  // the canvases are drawn: some pixel of each is not transparent
  const drawn = await adm.locator("canvas.adm-cv").evaluateAll((cs) => cs.map((c) => { const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data; for (let i = 3; i < d.length; i += 4) if (d[i] > 0) return true; return false; }));
  assert.deepEqual(drawn, [true, true, true, true, true, true, true], "every chart has ink");
  const rows = await adm.locator("[data-market]").allInnerTexts();
  assert.ok(rows.length >= 2 && /BTC/.test(rows[0]) && /hyperliquid/.test(rows[0]), `top markets as cards: ${JSON.stringify(rows)}`);
  assert.ok(await adm.locator("[data-trader]").count() >= 1);
  assert.ok(await adm.locator("[data-oi]").count() === 3);
  // nothing on the page looks like a full wallet address
  assert.equal(/\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/.test(await adm.innerText()), false);
  await noOverflow(page, "admin page at 390px");
  const box = await adm.evaluate((e) => ({ sw: e.scrollWidth, cw: e.clientWidth }));
  assert.ok(box.sw <= box.cw, `the admin page itself does not scroll sideways ${JSON.stringify(box)}`);
  for (const t of await adm.locator(".adm-tile, .adm-card, .adm-row").evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return [r.left, r.right]; }))) assert.ok(t[0] >= 0 && t[1] <= 390.5, `a block is inside the 390px screen: ${t}`);
  await page.screenshot({ path: process.env.ADMIN_SHOT ?? "/tmp/admin-page.png", fullPage: false }).catch(() => {});
  // Escape closes it and the page is usable again
  await page.keyboard.press("Escape");
  await page.locator("#adminPage").waitFor({ state: "detached", timeout: TMO });
  await finish();
});

// -------------------------------------------------------------------------------------------------------------------
// Self-hosted fonts: no request to any Google host, the woff2 files come from our own origin and are really used.
test("fonts: Inter is served from our own origin (woff2 under /assets) and no request goes to a Google host", async () => {
  const { page } = s;
  const seen = [];
  page.on("response", (r) => seen.push({ url: r.url(), status: r.status(), type: r.headers()["content-type"] ?? "" }));
  await signIn();
  await page.evaluate(() => document.fonts.ready);
  const own = new URL(stack.url).origin;
  const all = seen.map((x) => x.url);
  assert.deepEqual(all.filter((u) => /google|gstatic|fonts\./i.test(new URL(u).host)), [], "no request to a Google (or any font) host");
  assert.deepEqual(s.external.filter((u) => !/^https:\/\/img\.ringside\.test\//.test(u)), [], "nothing leaves our origin but token logos");
  const woff = seen.filter((x) => /\.woff2$/.test(new URL(x.url).pathname));
  assert.ok(woff.some((x) => x.url.startsWith(`${own}/assets/inter-latin-400-normal`) && x.status === 200 && /font\/woff2/.test(x.type)), `Inter 400 comes from /assets on our origin: ${JSON.stringify(woff)}`);
  assert.ok(woff.every((x) => x.url.startsWith(own)), "every font file is same-origin");
  const faces = await page.evaluate(() => [...document.fonts].filter((f) => f.status === "loaded").map((f) => `${f.family} ${f.weight}`));
  assert.ok(faces.some((f) => /Inter 400/.test(f)) && faces.some((f) => /Inter 600/.test(f)), `Inter 400 and 600 are loaded: ${JSON.stringify(faces)}`);
  assert.equal(await page.evaluate(() => document.fonts.check("400 16px Inter")), true);
  const html = await (await fetch(stack.url)).text();
  assert.equal(/googleapis|gstatic/.test(html), false, "the page markup names no Google host");
  await finish();
});

// -------------------------------------------------------------------------------------------------------------------
// Volatility risk overlay (PAPER_VOL_RISK on): a market that rose ~80% in the last hour shows the badge, the slider stops at the overlay's max leverage, and the
// whole ticket fits a 390px phone. The page is the real app; the history of POOLY (an external pool, tier 1: normally 5x) is backfilled with the ramp.
const Qx = (x) => (BigInt(Math.round(x * 1e6)) * (1n << 56n)) / 1_000_000n;
async function volatileStack(session = {}) {
  await s.ctx.close(); await stack.close();
  stack = await startStack(app, { config: { volRisk: true } });
  const now = stack.now(), mint = stack.mints.external, first = stack.svc.history.firstT(mint, 1), cs = [];
  for (let t = Math.floor((now - 180 * 60_000) / 60_000) * 60_000; t < first; t += 60_000) {
    const ago = (now - t) / 60_000, x = ago >= 66 ? 55 : 55 + (45 * (66 - ago)) / 60; // flat at 55, then a ramp to 100 six minutes ago
    cs.push({ t, o: Qx(x), h: Qx(x), l: Qx(x), c: Qx(x) });
  }
  assert.ok(stack.svc.history.backfill(mint, 1, cs) > 100);
  s = await newSession(browser, stack, newWallet(), session);
}
test("volatility overlay: a +80% hour shows the badge with its reasons, the leverage slider stops at 3x and the preview uses the higher maintenance", async () => {
  await volatileStack();
  const { page } = s;
  await signIn();
  await pick("POOLY", "POOLY");
  const badge = page.locator("#pRisk");
  await badge.waitFor({ state: "visible", timeout: TMO });
  assert.equal((await badge.locator("summary").innerText()).replace(/^\W+/, ""), "Volatile · max 3x · fees +0.30%");
  await badge.locator("summary").click();
  const why = await badge.locator("li").allInnerTexts();
  assert.ok(why.some((r) => /^\+\d+% in the last hour$/.test(r)), why.join(" | "));
  assert.ok(!why.some((r) => /^pool is .* old/.test(r)), "no age reason: the fixture pool has no known creation time (age comes from GeckoTerminal pool_created_at, never from our first candle)");
  assert.equal(await page.locator("#pLev").getAttribute("max"), "3", "the slider's top is the overlay's max leverage");
  const fund = page.locator("#pFunding");
  await fund.waitFor({ state: "visible", timeout: TMO });
  assert.equal((await fund.innerText()).trim(), "Funding: balanced, nobody pays", "no open interest yet");
  await setLev(5);
  assert.equal(await page.locator("#pLev").inputValue(), "3");
  assert.match(await page.locator("#paperTicket .mview").innerText(), /Tier 1 max 3x · fee 0\.45%/);
  await page.locator("#pCol").fill("60"); // 3x = ~178, under the overlay's account cap of $210
  const sum = page.locator("#paperTicket .rows.sum");
  await page.waitForFunction(() => /\((22|23)\.\d% away\)/.test(document.querySelector("#paperTicket .rows.sum")?.textContent ?? ""), null, { timeout: TMO }); // 1/3 - 10.5% maintenance
  assert.match(await sum.innerText(), /0\.80 USDC/, "fee = 178 x 0.45%");
  await page.getByRole("button", { name: /^Long POOLY 3x$/ }).click();
  await status(/Filled \(paper\)/);
  // the funding line now names the payer and the volatility multiplier: "Funding: longs pay 0.0xx%/h (x.xx%/day) - volatile x8"
  await page.waitForFunction(() => /^Funding: longs pay [\d.]+%\/h \([\d.]+%\/day\) \u2014 volatile \u00d78$/.test(document.querySelector("#pFunding")?.textContent?.trim() ?? ""), null, { timeout: TMO });
  // a calm market (BTC, a major) has no badge, and the list tags only the volatile one
  await pick("BTC", "BTC");
  await page.locator("#pPrice").getByText(/\$65,000/).waitFor({ timeout: TMO });
  await page.locator("#pRisk").waitFor({ state: "hidden", timeout: TMO });
  await page.locator("#pMarketBtn").click();
  await page.locator("#pSearch").fill("POOLY");
  assert.ok(await page.locator("#paperBox .vtag", { hasText: "Volatile" }).first().isVisible());
  await finish();
});
test("volatility overlay on a phone (390px): the badge and its reasons fit, no horizontal overflow", async () => {
  await volatileStack({ userAgent: UA_IPHONE, viewport: { width: 390, height: 844 }, isMobile: true });
  const { page } = s;
  const overflow = async (state) => { await page.waitForTimeout(250); const m = await page.evaluate(() => ({ sw: document.scrollingElement.scrollWidth, iw: window.innerWidth })); assert.ok(m.sw <= m.iw, `${state}: horizontal overflow (${m.sw} > ${m.iw})`); };
  await open();
  await page.getByRole("button", { name: "Connect wallet", exact: true }).click();
  await page.getByRole("button", { name: /^Sign in as/ }).click();
  await page.locator("#pSearch").waitFor({ timeout: TMO });
  await page.locator("#paperBox .mrow").first().waitFor({ timeout: TMO });
  await overflow("market list with a Volatile tag");
  await page.locator("#paperBox [role=listitem] button", { hasText: "POOLY" }).first().click();
  const badge = page.locator("#pRisk");
  await badge.waitFor({ state: "visible", timeout: TMO });
  await badge.locator("summary").click();
  await overflow("ticket with the risk badge open");
  const b = await badge.boundingBox();
  assert.ok(b && b.x >= 0 && b.x + b.width <= 390.5, `badge fits the screen ${JSON.stringify(b)}`);
  assert.ok(await page.locator("#pLev").getAttribute("max") === "3");
  await finish();
});

// ---- charts: TradingView Lightweight Charts, and the Advanced Charts loader (against a fake library) --------------------------------------------
test("market chart: Lightweight Charts canvas with an OHLC readout, range chips change the data request, candles / line toggle, TradingView attribution", async () => {
  const { page } = s;
  const reqs = [];
  page.on("request", (r) => { const m = /\/paper\/markets\/[^/?]+\?range=(\w+)/.exec(r.url()); if (m) reqs.push(m[1]); });
  await open();
  await page.locator("#paperBox .mrow").first().waitFor({ timeout: TMO });
  await page.locator("#paperBox [role=listitem] button", { hasText: "BTC" }).first().click();
  await page.locator(".chart-lw canvas").first().waitFor({ timeout: TMO });
  await page.waitForFunction(() => /O .*H .*L .*C /.test(document.querySelector(".chart-legend")?.textContent ?? ""), null, { timeout: TMO });
  assert.ok(await chartInk(page) > 800, "candles are drawn");
  assert.equal(await page.locator(".chart-cv:not([hidden])").count(), 0, "the hand-drawn fallback is not shown");
  assert.equal(await page.locator("#pProBtn").isVisible(), false, "no Pro chart toggle without the library");
  assert.equal(await page.locator(".chart-lw a[href*='tradingview.com']").count() > 0, true, "the TradingView attribution link stays on");
  const legend = await page.locator(".chart-legend").textContent();
  assert.match(legend, /O 6\d,?\d{3}\.\d\d H .* L .* C .*[+−]\d+\.\d\d%/, "USD with 2 decimals for BTC");
  // the crosshair readout follows the pointer
  const box = await page.locator(".chart-lw").boundingBox();
  await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.5);
  await page.waitForTimeout(200);
  assert.match(await page.locator(".chart-legend").textContent(), /O .*H .*L .*C /);
  // ranges: each chip asks the server for its own range
  assert.ok(reqs.includes("24h"), `the 24h chart asked for 24h: ${reqs}`);
  for (const [chip, range] of [["1h", "1h"], ["6h", "6h"], ["7d", "7d"]]) {
    await page.locator(".tfs button", { hasText: chip }).click();
    await page.waitForFunction((r) => performance.getEntriesByType("resource").some((e) => e.name.includes(`range=${r}`)), range, { timeout: TMO });
    assert.equal(await page.locator(".tfs button[aria-pressed=true]").innerText(), chip);
    await page.waitForFunction(() => document.querySelector(".chart-note")?.hidden === true, null, { timeout: TMO });
  }
  assert.ok(await chartInk(page) > 800, "the 7 d chart is drawn");
  // line / candles
  assert.equal(await page.locator("[data-mode=candles]").getAttribute("aria-pressed"), "true");
  await page.locator("[data-mode=line]").click();
  assert.equal(await page.locator("[data-mode=line]").getAttribute("aria-pressed"), "true");
  assert.equal(await page.evaluate(() => localStorage.getItem("ringside.chart-mode")), "line");
  await page.waitForTimeout(200);
  assert.ok(await chartInk(page) > 800, "the line is drawn");
  await page.reload();
  await page.locator("#paperBox .mrow").first().waitFor({ timeout: TMO });
  await page.locator("#paperBox [role=listitem] button", { hasText: "BTC" }).first().click();
  await page.locator("[data-mode=line][aria-pressed=true]").waitFor({ timeout: TMO });
  await finish();
});

test("market chart: a Solana market is charted in USD, with the precision a tiny price needs", async () => {
  const { page } = s;
  await open();
  await page.locator("#paperBox .mrow").first().waitFor({ timeout: TMO });
  await page.locator("#paperBox [role=listitem] button", { hasText: "RING" }).first().click();
  await page.locator("#pPrice").getByText(/SOL$/).waitFor({ timeout: TMO });
  await page.waitForFunction(() => /O .*H .*L .*C /.test(document.querySelector(".chart-legend")?.textContent ?? ""), null, { timeout: TMO });
  const hl = await page.locator(".chart-hl").innerText().catch(() => "");
  const lg = await page.locator(".chart-legend").textContent();
  assert.match(lg, /O \d+\.\d{4,} H/, `a sub-dollar USD price has 4+ decimals: ${lg}`);
  assert.ok(!hl || /USD$/.test(hl), `the range line names the unit: ${hl}`);
  await finish();
});

test("phone 390px: the chart fits, no horizontal overflow, chips and toggles reachable", async () => {
  await s.ctx.close();
  s = await newSession(browser, stack, newWallet(), { userAgent: UA_IPHONE, viewport: { width: 390, height: 844 }, isMobile: true });
  const { page } = s;
  await open();
  await page.locator("#paperBox .mrow").first().waitFor({ timeout: TMO });
  await page.locator("#paperBox [role=listitem] button", { hasText: "BTC" }).first().click();
  await page.locator(".chart-lw canvas").first().waitFor({ timeout: TMO });
  await page.waitForTimeout(500);
  const m = await page.evaluate(() => { const c = document.querySelector(".chart-stage").getBoundingClientRect(), cv = document.querySelector(".chart-lw canvas").getBoundingClientRect(); return { sw: document.scrollingElement.scrollWidth, iw: window.innerWidth, stage: c.width, cv: cv.width, right: c.right }; });
  assert.ok(m.sw <= m.iw, `overflow ${m.sw} > ${m.iw}`);
  assert.ok(m.cv <= m.stage + 1 && m.right <= m.iw, "the chart stays inside the card");
  for (const sel of [".tfs button:last-child", "[data-mode=line]"]) { const b = await page.locator(sel).boundingBox(); assert.ok(b.x >= 0 && b.x + b.width <= m.iw, `${sel} on screen`); }
  assert.equal(await page.locator("#pProBtn").isVisible(), false);
  await finish();
});

test("Advanced Charts: the loader prefers the library when it is on our origin; it gets our datafeed, whose getBars returns our candles", async () => {
  await s.ctx.close(); await stack.close();
  stack = await startStack(app, { proStub: true });
  s = await newSession(browser, stack, newWallet());
  const { page } = s;
  const heads = [];
  page.on("request", (r) => { if (r.url().includes("/charting_library/")) heads.push(`${r.method()} ${new URL(r.url()).pathname}`); });
  await open();
  await page.locator("#paperBox .mrow").first().waitFor({ timeout: TMO });
  await page.locator("#paperBox [role=listitem] button", { hasText: "BTC" }).first().click();
  await page.locator("#tv-stub").waitFor({ timeout: TMO });
  await page.waitForFunction(() => window.__tvStub?.bars, null, { timeout: TMO });
  assert.deepEqual(heads.slice(0, 2), ["HEAD /charting_library/charting_library.standalone.js", "GET /charting_library/charting_library.standalone.js"], "probe with HEAD, then load the script");
  const st = await page.evaluate(() => window.__tvStub);
  assert.equal(st.error, null); assert.equal(st.constructed, 1);
  assert.equal(st.options.library_path, "/charting_library/"); assert.equal(st.options.theme, "dark"); assert.equal(st.options.locale, "en"); assert.equal(st.options.timezone, "Etc/UTC");
  assert.ok(st.options.disabled_features.includes("header_symbol_search"));
  assert.deepEqual(st.options.datafeed, ["getBars", "onReady", "resolveSymbol", "searchSymbols", "subscribeBars", "unsubscribeBars"]);
  assert.deepEqual(st.ready.supported_resolutions, ["1", "5", "15", "60", "240", "1D"]);
  assert.equal(st.info.timezone, "Etc/UTC"); assert.equal(st.info.session, "24x7"); assert.equal(st.info.has_intraday, true); assert.equal(st.info.pricescale, 100); assert.equal(st.info.name, "BTC");
  assert.equal(st.options.symbol, st.info.ticker);
  // getBars returned exactly the server's 1-minute candles of the last 24 h, in USD
  const api = await (await fetch(`${stack.url}social/paper/markets/${st.info.ticker}?range=24h`)).json();
  const want = api.candles.map((c) => [c[0], Number(BigInt(c[4])) / 2 ** 64]);
  assert.ok(want.length > 100, "the fixture has candles");
  assert.equal(st.bars.length, want.length);
  assert.deepEqual(st.bars.map((b) => b.time), want.map((c) => c[0]));
  for (let i = 0; i < want.length; i += 37) assert.ok(Math.abs(st.bars[i].close - want[i][1]) < 1e-6 * want[i][1], `close of bar ${i}`);
  assert.ok(st.bars.every((b, i) => i === 0 || b.time > st.bars[i - 1].time), "ascending, no duplicates");
  // the Pro toggle appears (on by default on a desktop), the Lightweight chart is not drawn, and turning it off switches
  assert.equal(await page.locator("#pProBtn").getAttribute("aria-pressed"), "true");
  assert.equal(await page.locator(".chart-lw canvas").count(), 0, "no Lightweight chart while Pro is on");
  assert.equal(await page.locator(".chart.pro .tfs").isHidden(), true);
  await page.locator("#pProBtn").click();
  await page.locator(".chart-lw canvas").first().waitFor({ timeout: TMO });
  assert.equal(await page.evaluate(() => localStorage.getItem("ringside.pro-chart")), "0");
  assert.equal(await page.locator("#tv-stub").count(), 0, "the widget was removed");
  assert.equal((await page.evaluate(() => window.__tvStub.removed)), 1);
  await page.reload();
  await page.locator("#paperBox .mrow").first().waitFor({ timeout: TMO });
  await page.locator("#paperBox [role=listitem] button", { hasText: "BTC" }).first().click();
  await page.locator(".chart-lw canvas").first().waitFor({ timeout: TMO });
  assert.equal(await page.locator("#pProBtn").getAttribute("aria-pressed"), "false", "the choice is remembered");
  await finish();
});

test("Advanced Charts: off by default on a phone (not even loaded), and the Pro chart button turns it on", async () => {
  await s.ctx.close(); await stack.close();
  stack = await startStack(app, { proStub: true });
  s = await newSession(browser, stack, newWallet(), { userAgent: UA_IPHONE, viewport: { width: 390, height: 844 }, isMobile: true });
  const { page } = s;
  await open();
  await page.locator("#paperBox .mrow").first().waitFor({ timeout: TMO });
  await page.locator("#paperBox [role=listitem] button", { hasText: "BTC" }).first().click();
  await page.locator(".chart-lw canvas").first().waitFor({ timeout: TMO });
  await page.locator("#pProBtn").waitFor({ timeout: TMO });
  assert.equal(await page.locator("#pProBtn").getAttribute("aria-pressed"), "false");
  assert.equal(await page.evaluate(() => window.__tvStub?.constructed ?? 0), 0, "not even loaded");
  const m = await page.evaluate(() => ({ sw: document.scrollingElement.scrollWidth, iw: window.innerWidth }));
  assert.ok(m.sw <= m.iw, "no overflow with the toggle");
  await page.locator("#pProBtn").click();
  await page.locator("#tv-stub").waitFor({ timeout: TMO });
  assert.equal(await page.evaluate(() => localStorage.getItem("ringside.pro-chart")), "1");
  await finish();
});

// ---- search any coin ----------------------------------------------------------------------------------------------
/** Restarts the stack with "search any coin" over a fake chain and a fake GeckoTerminal (the default stack has no on-demand markets). */
async function withResolve(sessionOpts = {}) {
  await s.ctx.close(); await stack.close();
  stack = await startStack(app, { resolve: true });
  s = await newSession(browser, stack, newWallet(), sessionOpts);
}
const noOverflowCoin = async (state) => {
  await s.page.waitForTimeout(250);
  const m = await s.page.evaluate(() => ({ sw: document.scrollingElement.scrollWidth, iw: window.innerWidth }));
  assert.ok(m.sw <= m.iw, `${state}: horizontal overflow (scrollWidth ${m.sw} > innerWidth ${m.iw})`);
};
test("add any coin: a pasted address offers 'Add this coin', which opens the market warming with a live countdown; it becomes tradable once warm", async () => {
  await withResolve();
  const { page } = s;
  const coin = stack.addCoin({ symbol: "NEWC", sol: 900n });
  await signIn();
  await page.locator("#pSearch").fill(coin.mint);
  await page.locator("#pAddBtn").waitFor({ timeout: TMO });
  assert.equal((await page.locator("#pAddBtn").innerText()).trim(), "Add this coin");
  assert.equal(await page.locator("#paperBox .mrow").count(), 0); // not listed yet
  await page.locator("#pAddBtn").click();
  await page.locator("#paperTicket .mview").getByText("NEWC").first().waitFor({ timeout: TMO });
  const note = page.locator("#pMktNote");
  await note.getByText(/Warming up.*ready to trade in \d+:\d\d/).waitFor({ timeout: TMO });
  const first = await note.innerText();
  await page.waitForTimeout(2300);
  const later = await note.innerText();
  assert.notEqual(first, later, "the countdown ticks");
  const mins = (t) => { const m = /in (\d+):(\d\d)/.exec(t); return Number(m[1]) * 60 + Number(m[2]); };
  assert.ok(mins(later) < mins(first), `${first} -> ${later}`);
  assert.ok(mins(first) <= 300 && mins(first) >= 280);
  assert.equal(await page.locator("#pAction").isDisabled(), true); // nothing can be opened while warming
  // five minutes of prices later the market is live
  await stack.crank(62);
  await page.waitForFunction(() => !/Warming up/.test(document.querySelector("#pMktNote")?.textContent ?? ""), null, { timeout: TMO });
  assert.equal(stack.gt.calls.length, 1); // one lookup
  await finish();
});
test("add any coin: a pasted pump.fun / DexScreener link works too, a coin that is already listed is just opened, and refusals say why", async () => {
  await withResolve();
  const { page } = s;
  const link = stack.addCoin({ symbol: "LINKY", sol: 900n }), thin = stack.addCoin({ symbol: "THINNY", sol: 120n });
  await signIn();
  await page.locator("#pSearch").fill(`https://pump.fun/coin/${link.mint}`);
  await page.locator("#pAddBtn").click();
  await page.locator("#paperTicket .mview").getByText("LINKY").first().waitFor({ timeout: TMO });
  // searching the same coin again: it is listed now, so the row is shown and there is no add button
  await page.locator("#pMarketBtn").click();
  await page.locator("#pSearch").fill(link.mint);
  await page.locator("#paperBox [role=listitem] button", { hasText: "LINKY" }).first().waitFor({ timeout: TMO });
  assert.equal(await page.locator("#pAddBtn").count(), 0);
  // a thin pool is refused with the reason; the button comes back
  await page.locator("#pSearch").fill(`https://dexscreener.com/solana/${thin.mint}`);
  await page.locator("#pAddBtn").waitFor({ timeout: TMO });
  await page.locator("#pAddBtn").click();
  await page.locator("#pAddMsg.err").getByText(/No SOL pool with at least 300 SOL/).waitFor({ timeout: TMO });
  assert.equal(await page.locator("#pAddBtn").isEnabled(), true);
  // a coin nobody has a pool for
  await page.locator("#pSearch").fill(newWallet().wallet);
  await page.locator("#pAddBtn").click();
  await page.locator("#pAddMsg.err").getByText(/No SOL-quoted pool was found/).waitFor({ timeout: TMO });
  // text that is no address does not offer anything
  await page.locator("#pSearch").fill("not an address");
  await page.getByText(/No paper market matches/).waitFor({ timeout: TMO });
  assert.equal(await page.locator("#pAddBtn").count(), 0);
  await finish({ expect: /status of (422|429)|Failed to load resource/ });
});
test("add any coin, signed out: a read-only preview that says to sign in, and nothing is added", async () => {
  await withResolve();
  const { page } = s;
  const coin = stack.addCoin({ symbol: "PEEK", sol: 900n });
  await open();
  await page.locator("#pSearch").fill(coin.mint);
  assert.equal((await page.locator("#pAddBtn").innerText()).trim(), "Check this coin");
  await page.locator("#pAddBtn").click();
  await page.locator("#pAddMsg").getByText(/Found PEEK on Raydium CP-Swap with 900 SOL of liquidity\. Sign in to add it\./).waitFor({ timeout: TMO });
  assert.equal(stack.ext.onDemandCount(), 0);
  assert.equal(await page.locator("#paperTicket .mview").getByText("PEEK").count(), 0);
  await finish({ expect: /Failed to load resource/ });
});
test("phone 390px: the add-coin card, its messages and a warming market fit without horizontal overflow", async () => {
  await withResolve({ userAgent: UA_IPHONE, viewport: { width: 390, height: 844 }, isMobile: true });
  const { page } = s;
  const coin = stack.addCoin({ symbol: "PHONE", sol: 900n }), thin = stack.addCoin({ symbol: "TINY", sol: 50n });
  await signIn();
  await page.locator("#pSearch").fill(coin.mint);
  await page.locator("#pAddBtn").waitFor({ timeout: TMO });
  await noOverflowCoin("add card");
  const b = await page.locator("#pAddBtn").boundingBox(); assert.ok(b && b.x >= 0 && b.x + b.width <= 390.5 && b.height >= 40, JSON.stringify(b));
  await page.locator("#pSearch").fill(`https://gmgn.ai/sol/token/AbCdEf_${thin.mint}`);
  await page.locator("#pAddBtn").click();
  await page.locator("#pAddMsg.err").waitFor({ timeout: TMO });
  await noOverflowCoin("refusal message");
  await page.locator("#pSearch").fill(coin.mint);
  await page.locator("#pAddBtn").click();
  await page.locator("#pMktNote").getByText(/Warming up/).waitFor({ timeout: TMO });
  await noOverflowCoin("warming market");
  await finish({ expect: /status of (422|429)|Failed to load resource/ });
});

// ---- polish: first screen, walkthrough, (i) tips, risk wording ----
test("first screen: top markets show real prices at once, the walkthrough shows, can be dismissed and stays dismissed after a reload", async () => {
  const { page } = s;
  await open();
  await page.locator("#pFeatured .feat-card").first().waitFor({ timeout: TMO });
  const cards = page.locator("#pFeatured .feat-card");
  assert.ok((await cards.count()) >= 2 && (await cards.count()) <= 3, "two or three top markets");
  const t = await page.locator("#pFeatured").innerText();
  assert.match(t, /(Tier \d|Major) · up to \d+x/, "each card says its leverage limit in words");
  assert.match(t, /\$?[\d,.]+/);
  assert.equal(await page.locator("#pFeatured .skel").count(), 0, "no placeholders left once loaded");
  // the walkthrough: three numbered steps
  assert.equal(await page.locator("#pOnboard").isVisible(), true);
  assert.equal(await page.locator("#pOnboard li").count(), 3);
  assert.equal(await page.locator("#pHow").isVisible(), false);
  // a card opens the market
  await cards.first().click();
  await page.locator("#pPrice").waitFor({ timeout: TMO });
  await page.locator("#pPrice").evaluate((e) => new Promise((ok) => { const f = () => (/\d/.test(e.textContent ?? "") ? ok() : setTimeout(f, 50)); f(); }));
  await page.getByRole("button", { name: "Back to the market list" }).click();
  // dismiss, then reload: remembered
  await page.locator("#pOnboardX").click();
  assert.equal(await page.locator("#pOnboard").isVisible(), false);
  assert.equal(await page.locator("#pHow").isVisible(), true, "a How it works link brings it back");
  await page.reload();
  await page.locator("#pFeatured .feat-card").first().waitFor({ timeout: TMO });
  assert.equal(await page.locator("#pOnboard").isVisible(), false, "dismissal is remembered");
  await page.locator("#pHow").click();
  assert.equal(await page.locator("#pOnboard").isVisible(), true);
  await finish();
});

test("(i) tips: open by click with the plain-language text, close with Escape or a tap elsewhere; usable on the locked signed-out ticket", async () => {
  const { page } = s;
  await open();
  await page.locator("#paperBox .mrow").first().waitFor({ timeout: TMO });
  await page.locator("#paperBox .mrow", { hasText: "RING" }).first().click();
  await page.locator("#pLev").waitFor({ timeout: TMO });
  await page.locator("#paperBox details.p-det").evaluateAll((ds) => ds.forEach((d) => { d.open = true; })); // the slippage tip lives in a collapsed section
  for (const [id, re] of [["leverage", /multiplies your position size/], ["fee", /0\.30% in Tier 0/], ["liquidation", /closed automatically/], ["slippage", /refused|nothing is taken/], ["fill", /worse of the mark and the spot/], ["twap", /15%/], ["mark", /smoothed/], ["spot", /Latest price|latest price/], ["tier", /Tier 0[^.]*at most 2x/]]) {
    const b = page.locator(`#paperBox .tip[data-tip=${id}]`).first();
    await b.scrollIntoViewIfNeeded();
    await b.click();
    assert.equal(await b.getAttribute("aria-expanded"), "true", id);
    const pop = page.locator(`.tip-pop#tip-${id}`);
    assert.match(await pop.innerText(), re, id);
    assert.equal(await pop.evaluate((e) => { const r = e.getBoundingClientRect(); return r.left >= 0 && r.right <= document.documentElement.clientWidth; }), true, `${id} popover stays on screen`);
    await page.keyboard.press("Escape");
    assert.equal(await page.locator(".tip-pop").count(), 0, `${id} closes on Escape`);
  }
  await page.locator("#paperBox .tip[data-tip=leverage]").first().click();
  await page.locator("h1, #hdrPill").first().click({ force: true });
  assert.equal(await page.locator(".tip-pop").count(), 0, "a tap elsewhere closes it");
  // the controls stay locked; the help does not
  assert.equal(await page.locator("#pCol").evaluate((e) => e.hasAttribute("inert")), true);
  // paper wording is everywhere: header label and the glossary
  assert.match(await page.locator("#hdrPill .pbadge").first().getAttribute("title"), /no devnet or mainnet/);
  await finish();
});

test("risk wording: the vault says depositors can lose money; the glossary lists every term", async () => {
  const { page } = s;
  await open();
  await page.locator("#pGlossary").waitFor({ timeout: TMO });
  await page.locator("#pGlossary summary").click();
  for (const w of ["Paper trading", "Risk tier", "Leverage", "Mark price", "Spot price", "Fill price (worse-of)", "TWAP band (±15%)", "Open fee", "Slippage / price limit", "Liquidation", "Auto-deleveraging (ADL)", "Bonding-curve graduation", "Vault and LP risk"]) {
    assert.equal(await page.locator("#pGlossary dt", { hasText: w }).count(), 1, w);
  }
  assert.match(await page.locator(".home-foot").innerText(), /nothing here moves real funds/);
  await signIn();
  await page.getByRole("button", { name: "Vault", exact: true }).click();
  await page.locator("#vaultRisk").waitFor({ timeout: TMO });
  assert.match(await page.locator("#vaultRisk").innerText(), /can lose money/);
  await finish();
});
