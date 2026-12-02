// Unit tests for the polish helpers (app/paper/help.ts): glossary, onboarding memory, featured-market picker, wording.
// help.ts imports nothing, so it is transpiled on the fly (same approach as chart-tvdatafeed.test.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const dir = mkdtempSync(join(tmpdir(), "ringside-help-"));
const src = readFileSync(new URL("../app/paper/help.ts", import.meta.url), "utf8");
writeFileSync(join(dir, "help.js"), ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 } }).outputText);
writeFileSync(join(dir, "package.json"), '{"type":"module"}');
const H = await import(pathToFileURL(join(dir, "help.js")).href);
const math = await import("../dist/perps/math.js");
const tiers = await import("../dist/paper/tiers.js");

const IDS = ["paper", "tier", "leverage", "mark", "spot", "fill", "twap", "fee", "slippage", "liquidation", "adl", "graduation", "vault"];

test("glossary: every required term exists once, with a title and a short plain body", () => {
  assert.deepEqual(H.GLOSSARY.map((t) => t.id).sort(), [...IDS].sort());
  for (const t of H.GLOSSARY) {
    assert.ok(t.title.length > 2 && t.body.length > 40 && t.body.length < 420, `${t.id} body length ${t.body.length}`);
    assert.equal(H.term(t.id), t);
    assert.ok(!/q64|bps\b|ix\b|PDA/i.test(t.body), `${t.id} avoids internal jargon`);
  }
  assert.throws(() => H.term("nope"));
});

test("glossary numbers match the code: tier limits, fees, TWAP band, window", () => {
  const tier = H.term("tier").body, fee = H.term("fee").body;
  assert.match(tier, new RegExp(`Tier 0[^.]*at most ${math.tierParams(0).maxLeverage}x`));
  assert.match(tier, new RegExp(`Tier 1 up to ${math.tierParams(1).maxLeverage}x`));
  assert.match(tier, new RegExp(`Tier 2 up to ${math.tierParams(2).maxLeverage}x`));
  assert.match(tier, new RegExp(`up to ${tiers.paperTierParams(tiers.TIER_MAJORS).maxLeverage}x`));
  const pct = (bps) => `${(Number(bps) / 100).toFixed(2)}%`;
  assert.ok(fee.includes(`${pct(math.tierParams(0).feeBps)} in Tier 0`));
  assert.ok(fee.includes(`${pct(math.tierParams(1).feeBps)} in Tier 1`));
  assert.ok(fee.includes(`${pct(math.tierParams(2).feeBps)} in Tier 2`));
  assert.ok(fee.includes(`${pct(tiers.paperTierParams(3).feeBps)} for Hyperliquid`));
  assert.ok(H.term("twap").body.includes(`${Number(math.BAND_BPS) / 100}%`));
  assert.ok(H.term("twap").title.includes(`±${Number(math.BAND_BPS) / 100}%`));
  assert.ok(H.term("mark").body.includes(`±${Number(math.BAND_BPS) / 100}%`));
  assert.equal(Number(math.TWAP_WINDOW_SLOTS) * 0.4 / 60, 5, "750 slots at 0.4 s is the 5 minutes the text says");
  assert.ok(H.term("twap").body.includes("5 minutes") && H.term("mark").body.includes("5-minute"));
});

test("risk wording: paper is never presented as devnet/mainnet funds, and LP loss is stated", () => {
  assert.match(H.term("paper").body, /no real money/i);
  assert.match(H.term("paper").body, /devnet/i);
  assert.match(H.NETWORK_LABEL, /no devnet or mainnet/i);
  assert.match(H.PAPER_FOOTER, /nothing here moves real funds/i);
  assert.match(H.VAULT_RISK, /can lose money/i);
  assert.match(H.term("vault").body, /can lose money/i);
});

test("onboarding: three steps; dismissal is remembered; broken storage never throws", () => {
  assert.equal(H.ONBOARD_STEPS.length, 3);
  assert.deepEqual(H.ONBOARD_STEPS.map((s) => /market/i.test(s.title) + /size/i.test(s.title) + /open/i.test(s.title)), [1, 1, 1]);
  const mem = new Map();
  const store = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => void mem.set(k, v) };
  assert.equal(H.onboardingDismissed(store), false);
  H.dismissOnboarding(store);
  assert.equal(H.onboardingDismissed(store), true);
  assert.equal(mem.get(H.ONBOARD_KEY), "1");
  assert.equal(H.onboardingDismissed(null), false);
  const bad = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("denied"); } };
  assert.equal(H.onboardingDismissed(bad), false);
  assert.doesNotThrow(() => H.dismissOnboarding(bad));
  assert.doesNotThrow(() => H.dismissOnboarding(undefined));
});

const mk = (mint, over = {}) => ({ mint, symbol: mint.toUpperCase(), markQ64: "18446744073709551616", tradable: true, ...over });

test("pickFeatured: biggest first, one major and one meme when available, only priced tradable markets, no repeats", () => {
  const list = [
    mk("a", { volume24hUsd: 5 }), mk("b", { volume24hUsd: 900 }), mk("c", { volume24hUsd: 100 }),
    mk("btc", { hyperliquid: true, hl: { openInterestUsd: 6.5e9 }, volume24hUsd: 2e9 }),
    mk("dead", { volume24hUsd: 1e12, tradable: false }), mk("noprice", { volume24hUsd: 1e12, markQ64: "0" }), mk("badprice", { markQ64: "xyz", volume24hUsd: 1e12 }),
  ];
  const f = H.pickFeatured(list, 3);
  assert.deepEqual(f.map((m) => m.mint), ["btc", "b", "c"]);
  assert.equal(new Set(f.map((m) => m.mint)).size, f.length);
  // a major is included even when memes dominate the volume
  const memes = ["m1", "m2", "m3", "m4"].map((x, i) => mk(x, { volume24hUsd: 1000 - i }));
  assert.ok(H.pickFeatured([...memes, mk("eth", { hyperliquid: true, hl: { openInterestUsd: 10 } })], 3).some((m) => m.mint === "eth"));
  // only memes: still n of them; fewer than n: all; none: empty
  assert.equal(H.pickFeatured(memes, 3).length, 3);
  assert.equal(H.pickFeatured(memes.slice(0, 2), 3).length, 2);
  assert.deepEqual(H.pickFeatured([], 3), []);
  assert.deepEqual(H.pickFeatured([mk("x", { tradable: false })], 3), []);
  assert.equal(H.pickFeatured(memes, 1).length, 1);
  assert.doesNotThrow(() => H.pickFeatured([null, {}, { mint: 5 }], 3));
});

test("marketWeight: volume, else open interest, else liquidity, else zero (never NaN)", () => {
  assert.equal(H.marketWeight({ volume24hUsd: 10, liquidityUsd: 99 }), 10);
  assert.equal(H.marketWeight({ hl: { openInterestUsd: "7" } }), 7);
  assert.equal(H.marketWeight({ liquidityUsd: 3 }), 3);
  assert.equal(H.marketWeight({ volume24hUsd: null }), 0);
  assert.equal(H.marketWeight({ volume24hUsd: -5 }), 0);
  assert.equal(H.marketWeight({}), 0);
});

test("leverageSummary: uses the server's limit, falls back to the tier", () => {
  const tierMax = (t) => Number(math.tierParams(t).maxLeverage);
  assert.equal(H.leverageSummary({ tier: 0 }, tierMax), "Tier 0 · up to 2x");
  assert.equal(H.leverageSummary({ tier: 1, limits: { maxLeverage: 5 } }, tierMax), "Tier 1 · up to 5x");
  assert.equal(H.leverageSummary({ tier: 3, hyperliquid: true, limits: { maxLeverage: 40 } }, tierMax), "Major · up to 40x");
  assert.equal(H.leverageSummary({ tier: 2, limits: { maxLeverage: "x" } }, tierMax), "Tier 2 · up to 10x");
});

test("friendlyError: network failures read as plain sentences", () => {
  assert.match(H.friendlyError(new TypeError("Failed to fetch")), /Can't reach the paper service/);
  assert.match(H.friendlyError(new Error("The operation timed out")), /too long/);
  assert.equal(H.friendlyError(new Error("Not enough cash.")), "Not enough cash.");
  assert.match(H.friendlyError(undefined), /Something went wrong/);
  assert.match(H.friendlyError(new Error("")), /Something went wrong/);
});
