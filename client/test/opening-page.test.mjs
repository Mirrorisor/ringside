// Launch page panel for an opening batch: the phases, the countdown and the numbers it shows.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CURVE_SUPPLY, ONE_TOKEN, OPENING_CROSSED, OPENING_LIMIT_STEPS, OPENING_NONE, OPENING_NO_LIMIT_STEP, OPENING_WINDOW, claimAmounts, claimAmountsAt, crossMarginal,
  MAX_DEV_BUY_TOKENS, openingCapTokens, openingLimitBps, quoteCross, quoteCrossSteps, stepTotals,
} from "../dist/openingquote.js";
import { readFileSync } from "node:fs";
import { SELL_PAUSE_NOTE, sellPauseText, DEFAULT_WINDOW_SLOTS, LAUNCH_CAP_BPS, LIMIT_OPTIONS, WINDOW_OPTIONS, countdown, launchWindow, limitText, multipleText, openingPanel, openingWindows, priceText, solText, tokenText } from "../dist/openingview.js";

const SOL = 1_000_000_000n;
const curve = (over = {}) => ({
  virtualSol: 30n * SOL, virtualTokens: 1_073_000_000n * ONE_TOKEN, realTokens: CURVE_SUPPLY,
  openingStatus: OPENING_WINDOW, windowEndSlot: 1_300n, batchCapTokens: openingCapTokens(LAUNCH_CAP_BPS),
  batchGrossLamports: 0n, batchDepositors: 0n, batchTokensOut: 0n, batchSpentLamports: 0n, ...over,
});

test("the launch form offers 1, 2 and 5 minutes, defaulting to 2, with the 25% cap", () => {
  assert.deepEqual(WINDOW_OPTIONS.map((o) => o.slots), [150, 300, 750]);
  assert.equal(DEFAULT_WINDOW_SLOTS, 300);
  assert.equal(LAUNCH_CAP_BPS, 2_500);
});

test("the countdown rounds slots up to whole seconds", () => {
  assert.equal(countdown(300n), "2:00");
  assert.equal(countdown(750n), "5:00");
  assert.equal(countdown(1n), "0:01");
  assert.equal(countdown(0n), "0:00");
});

test("a launch without a window shows no panel", () => {
  assert.deepEqual(openingPanel(curve({ openingStatus: OPENING_NONE, windowEndSlot: 0n }), 5n, null, 0n), { phase: "none" });
});

test("an empty window shows the countdown and a worst case about 1.24x the launch price (1.23x at a 25% cap, plus 1% fees)", () => {
  const p = openingPanel(curve(), 1_000n, null, 0n);
  assert.equal(p.phase, "window");
  assert.equal(p.slotsLeft, 300n);
  assert.equal(p.countdown, "2:00");
  assert.equal(p.lamportsPerMillion, 0n);
  assert.equal(p.preview, null);
  const m = Number(p.worstLamportsPerMillion) / Number(p.launchLamportsPerMillion);
  assert.ok(m > 1.235 && m < 1.245, `worst case ${m}x`);
});

test("a typed deposit previews what it would get if the window closed now", () => {
  const c = curve({ batchGrossLamports: 2n * SOL, batchDepositors: 3n });
  const p = openingPanel(c, 1_100n, { lamports: SOL, claimed: false }, SOL);
  assert.equal(p.phase, "window");
  assert.equal(p.mine, SOL);
  assert.equal(p.total, 2n * SOL);
  assert.equal(p.depositors, 3n);
  // Below the cap the whole batch fills, so the deposit's share is its slice of one 3 SOL buy.
  const all = quoteCross(c, 3n * SOL, c.batchCapTokens);
  assert.equal(p.preview.tokens, claimAmounts(SOL, 3n * SOL, all.fees.grossIn, all.out).tokens);
  assert.equal(p.preview.refund, 0n);
  assert.equal(p.preview.capBinds, false);
  assert.ok(p.lamportsPerMillion > p.launchLamportsPerMillion && p.lamportsPerMillion < p.worstLamportsPerMillion);
});

test("past the cap the preview refunds the unspent SOL and never averages above the worst case", () => {
  const c = curve({ batchGrossLamports: 40n * SOL, batchDepositors: 50n });
  const p = openingPanel(c, 1_200n, null, 10n * SOL);
  assert.equal(p.preview.capBinds, true);
  assert.ok(p.preview.refund > 0n);
  assert.equal(p.preview.spent + p.preview.refund, 10n * SOL);
  assert.ok(p.lamportsPerMillion <= p.worstLamportsPerMillion);
});

test("once the window is over and nobody crossed, the panel waits for the cross", () => {
  const p = openingPanel(curve({ batchGrossLamports: 5n * SOL, batchDepositors: 4n }), 1_300n, { lamports: SOL, claimed: false }, SOL);
  assert.deepEqual(p, { phase: "due", total: 5n * SOL, depositors: 4n, mine: SOL });
});

test("after the cross the wallet sees its tokens and refund until it claims", () => {
  const gross = 20n * SOL, { out, fees } = quoteCross(curve(), gross, openingCapTokens(LAUNCH_CAP_BPS));
  const c = curve({ openingStatus: OPENING_CROSSED, batchGrossLamports: gross, batchTokensOut: out, batchSpentLamports: fees.grossIn });
  const p = openingPanel(c, 2_000n, { lamports: 3n * SOL, claimed: false }, 0n);
  assert.equal(p.phase, "crossed");
  assert.deepEqual(p.mine, { deposit: 3n * SOL, ...claimAmounts(3n * SOL, gross, fees.grossIn, out) });
  assert.ok(p.mine.refund > 0n, "a 20 SOL batch overfills the 25% cap");
  assert.equal(openingPanel(c, 2_000n, null, 0n).mine, null);
  assert.equal(openingPanel(c, 2_000n, { lamports: 3n * SOL, claimed: true }, 0n).mine, null);
});

test("numbers read like the rest of the page", () => {
  assert.equal(solText(1_234_567_890n), "1.2346 SOL");
  assert.equal(tokenText(320_000_000n * ONE_TOKEN), "320,000,000");
  assert.equal(priceText(27_959_000n), "2.796e-8 SOL");
  assert.equal(multipleText(143n, 100n), "1.43x");
});

test("the limit choices run from no limit down to 1.015x, and a deposited wallet keeps its own", () => {
  assert.deepEqual(LIMIT_OPTIONS[0], { step: OPENING_NO_LIMIT_STEP, label: "No limit" });
  assert.deepEqual(LIMIT_OPTIONS.at(-1), { step: 0, label: "Up to 1.015x the launch price" });
  assert.equal(limitText(3), "1.06x");
  const steps = Array(OPENING_LIMIT_STEPS).fill(0n);
  steps[OPENING_NO_LIMIT_STEP] = 3n * SOL;
  const c = curve({ batchGrossLamports: 3n * SOL, batchDepositors: 2n, batchStepLamports: steps });
  const picked = openingPanel(c, 1_100n, null, SOL, 0);
  assert.deepEqual([picked.limitStep, picked.limitLocked], [0, false]);
  assert.deepEqual([picked.preview.tokens, picked.preview.refund], [0n, SOL], "3 SOL with no limit already pass 1.015x");
  const locked = openingPanel(c, 1_100n, { lamports: SOL, claimed: false, limitStep: 20 }, SOL, 0);
  assert.deepEqual([locked.limitStep, locked.limitLocked], [20, true]);
  assert.equal(locked.preview.refund, 0n);
});

test("after a cross with limits, the wallet's share follows its step", () => {
  const steps = Array(OPENING_LIMIT_STEPS).fill(0n);
  steps[OPENING_NO_LIMIT_STEP] = SOL;
  steps[3] = 3n * SOL;
  steps[0] = SOL;
  const gross = 5n * SOL;
  const base = curve({ batchStepLamports: steps });
  const totals = stepTotals(gross, steps);
  const { out, fees } = quoteCrossSteps(base, totals, base.batchCapTokens);
  assert.equal(crossMarginal(totals, fees.grossIn).step, 3);
  const c = curve({ openingStatus: OPENING_CROSSED, batchGrossLamports: gross, batchTokensOut: out, batchSpentLamports: fees.grossIn, batchStepLamports: steps });
  const at = (limitStep) => openingPanel(c, 2_000n, { lamports: SOL, claimed: false, limitStep }, 0n).mine;
  assert.deepEqual(at(OPENING_NO_LIMIT_STEP), { deposit: SOL, ...claimAmountsAt(SOL, OPENING_NO_LIMIT_STEP, totals, fees.grossIn, out) });
  assert.equal(at(OPENING_NO_LIMIT_STEP).refund, 0n);
  assert.ok(at(3).tokens > 0n && at(3).refund > 0n, "the marginal step fills in part");
  assert.deepEqual([at(0).tokens, at(0).refund], [0n, SOL], "1.015x gets its SOL back");
});

// ---- opening windows are devnet-only ----
const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");

test("windows are offered on devnet and local only; on mainnet the form sends no window", () => {
  assert.deepEqual(["devnet", "local", "mainnet", "mainnet-beta", ""].map(openingWindows), [true, true, false, false, false]);
  assert.deepEqual(launchWindow("devnet", 750), { windowSlots: 750, capBps: LAUNCH_CAP_BPS });
  assert.deepEqual(launchWindow("local", 0), { windowSlots: DEFAULT_WINDOW_SLOTS, capBps: LAUNCH_CAP_BPS });
  assert.deepEqual(launchWindow("mainnet", 750), { windowSlots: 0, capBps: 0 });
});

test("the page's markup shows no opening text until it is switched on", () => {
  const html = read("app/index.html");
  // What a mainnet visitor gets: every element marked data-opening, and the batch card, start hidden and stay so.
  const visible = html
    .replace(/<(span|label|select)\b[^>]*\bdata-opening\b[^>]*\bhidden\b[^>]*>[\s\S]*?<\/\1>/g, "")
    .replace(/<div data-launch class="card" id="openCard" hidden>[\s\S]*?id="oMarket"[\s\S]*?<\/div>/, "")
    .replace(/<style>[\s\S]*?<\/style>/g, "").replace(/<!--[\s\S]*?-->/g, "");
  assert.doesNotMatch(visible, /opening (batch|window)|everyone who deposits|joins the opening/i);
  assert.match(html, /\[data-opening\]\[hidden\]\{display:none!important\}/, "the page CSS sets display on labels");
  assert.match(visible, /Dev buy \(SOL, locked 7 days\)/, "the mainnet label is the one from before");
  assert.equal(html.match(/<[^>]*\sdata-opening\s[^>]*>/g).length, 3, "the label's extra words, the window label and its select");
});

test("the page wires the network gate into the form, the card and the list", () => {
  const main = read("app/main.ts");
  assert.match(main, /const OPENING = openingWindows\(NETWORK\);/);
  assert.match(main, /launchWindow\(NETWORK, /);
  assert.match(main, /\[data-opening\]/);
  assert.match(main, /const inWindow = \(c: any\) => OPENING && /);
  assert.match(main, /openingPanel\(/);
});

test("no limit choice is offered that no batch at the page's cap can reach", () => {
  // The most a batch can average: a buy of the whole cap, fees apart.
  const c = curve();
  const cap = openingCapTokens(LAUNCH_CAP_BPS);
  const reachable = (step) => openingLimitBps(step) * (c.virtualTokens - cap) < c.virtualTokens * 10_000n;
  const expected = [...Array(OPENING_NO_LIMIT_STEP).keys()].filter(reachable).reverse();
  assert.deepEqual(LIMIT_OPTIONS.slice(1).map((o) => o.step), expected);
  assert.equal(LIMIT_OPTIONS[1].label, "Up to 1.225x the launch price");
  const html = read("app/index.html");
  assert.match(html, /id="oLimit"[\s\S]*No limit[^<]*fills first[\s\S]*id="oMarket"/);
});

test("the creator sees the dev share to claim after the cross, until it is claimed", () => {
  const gross = 20n * SOL;
  const { out, fees } = quoteCross(curve(), gross, curve().batchCapTokens);
  const c = curve({ openingStatus: OPENING_CROSSED, batchGrossLamports: gross, batchTokensOut: out, batchSpentLamports: fees.grossIn, devDepositLamports: SOL });
  const p = openingPanel(c, 2_000n, null, 0n, undefined, true);
  assert.deepEqual(p.dev, { deposit: SOL, ...claimAmounts(SOL, gross, fees.grossIn, out) });
  assert.equal(openingPanel(c, 2_000n, null, 0n).dev, null, "nobody else's to claim from this page");
  assert.equal(openingPanel({ ...c, devDepositLamports: 0n }, 2_000n, null, 0n, undefined, true).dev, null);
});

test("the page claims both ways, after graduation too, and recreates a closed token account first", () => {
  const main = read("app/main.ts");
  assert.match(main, /OPENING && c \? openingPanel\(/, "a graduated coin keeps its card");
  assert.match(main, /\.claimOpen\(\)[\s\S]{0,800}\.preInstructions\(\[createAssociatedTokenAccountIdempotentInstruction\(/);
  assert.match(main, /\.claimOpenDev\(\)/);
  assert.match(main, /\$\("oClaimDev"\)\.addEventListener\("click", claimOpenDev\)/);
  assert.match(main, /devDepositLamports: bn\(c\.devDepositLamports\)/);
  assert.match(read("app/index.html"), /id="oClaimDev"[\s\S]*id="oMarket"/);
});

// ---- the sell pause after a cross ----
test("after the cross the panel counts down to selling", () => {
  const c = curve({ openingStatus: OPENING_CROSSED, openedSlot: 2_000n, batchGrossLamports: SOL, batchTokensOut: 1n, batchSpentLamports: SOL });
  const at = (slot) => openingPanel(c, slot, null, 0n).sellSlotsLeft;
  assert.deepEqual([at(2_000n), at(2_010n), at(2_299n), at(2_300n), at(9_000n)], [300n, 290n, 1n, 0n, 0n]);
  assert.equal(sellPauseText(300n), "Selling opens in 2:00");
  assert.equal(sellPauseText(1n), "Selling opens in 0:01");
  assert.match(SELL_PAUSE_NOTE, /about 2 minutes after/);
});

test("the page says it before a deposit, holds the sell button and words a refused sell the same way", () => {
  const main = read("app/main.ts");
  assert.match(main, /p\.phase === "window"\)[\s\S]{0,600}SELL_PAUSE_NOTE/);
  assert.match(main, /p\.phase === "crossed" && p\.sellSlotsLeft > 0n/);
  assert.match(main, /SellingPaused[\s\S]{0,200}sellPauseText\(|sellPauseText\([\s\S]{0,200}SellingPaused/);
  assert.match(main, /openedSlot: bn\(c\.openedSlot\)/);
});

test("with limit prices in play the creator's share is what the program pays: the no-limit step's", () => {
  // 1 SOL from the creator (no limit) and 9 SOL at the lowest limit: only the creator fills.
  const steps = Array(OPENING_LIMIT_STEPS).fill(0n);
  steps[0] = 9n * SOL;
  steps[OPENING_NO_LIMIT_STEP] = SOL;
  const x = quoteCrossSteps(curve(), steps, curve().batchCapTokens);
  const c = curve({ openingStatus: OPENING_CROSSED, batchGrossLamports: 10n * SOL, batchTokensOut: x.out, batchSpentLamports: x.fees.grossIn, devDepositLamports: SOL, batchStepLamports: steps });
  const want = claimAmountsAt(SOL, OPENING_NO_LIMIT_STEP, stepTotals(10n * SOL, steps), x.fees.grossIn, x.out);
  assert.notDeepEqual(want, claimAmounts(SOL, 10n * SOL, x.fees.grossIn, x.out), "the case tells the two apart");
  const got = openingPanel(c, 2_000n, null, 0n, undefined, true).dev;
  assert.deepEqual(got, { deposit: SOL, tokens: want.tokens < MAX_DEV_BUY_TOKENS ? want.tokens : MAX_DEV_BUY_TOKENS, refund: want.refund });
});

test("a sold-out curve is not offered a perps market, and the card says why", () => {
  const main = read("app/main.ts");
  assert.match(main, /const needsMarket = [^;]*!c\.complete/);
  assert.match(main, /const soldOutNoMarket = [^;]*c\.complete[^;]*!st\.market/);
  assert.match(main, /card\.hidden = [^;]*!soldOutNoMarket/);
  assert.match(main, /\$\("oNoMarket"\)[\s\S]{0,120}soldOutNoMarket/);
  assert.match(read("app/index.html"), /id="oNoMarket" hidden>[^<]*sold out[^<]*no perp market/i);
  assert.match(read("../README.md"), /sells out before selling opens gets no perps market/i);
});
