// Pure view helpers of the paper screens. Run: npx tsc --outDir dist && node --test test/paper-view.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import * as V from "../dist/paper/view.js";
import * as E from "../dist/paper/engine.js";

const Q = V.Q64;
test("q64 <-> SOL per token round trip", () => {
  const q = V.solPerTokenToQ64(0.000000028);
  assert.ok(Math.abs(V.q64ToSolPerToken(q) / 0.000000028 - 1) < 1e-9);
  assert.equal(V.q64ToSolPerToken(Q), 1e-3);
  assert.equal(V.q64ToSolPerToken(Q.toString()), 1e-3);
  assert.ok(Number.isNaN(V.q64ToSolPerToken("abc")));
  assert.ok(Number.isNaN(V.q64ToSolPerToken(null)));
  assert.throws(() => V.solPerTokenToQ64(0));
  assert.throws(() => V.solPerTokenToQ64(NaN));
});
test("usdc parse and format", () => {
  assert.equal(V.parseUsdc("12.5"), 12_500_000n);
  assert.equal(V.parseUsdc(" 0.000001 "), 1n);
  for (const bad of ["", "0", "-1", "1.1234567", "1e3", "abc", "1,5"]) assert.equal(V.parseUsdc(bad), null, bad);
  assert.equal(V.usdcToString(12_500_000n), "12.50");
  assert.equal(V.usdcToString(-1n), "-0.000001");
  assert.equal(V.fmtUsd("1234.5"), "1,234.50");
  assert.equal(V.fmtUsd(null), "–");
  assert.equal(V.fmtSigned("-3"), "−3.00");
  assert.equal(V.fmtSigned("2"), "+2.00");
});
test("slippage: default 1%, clamped to 5%", () => {
  assert.equal(V.slippageBps("1"), 100);
  assert.equal(V.slippageBps("0.5"), 50);
  assert.equal(V.slippageBps("9"), 500);
  assert.equal(V.slippageBps("x"), 100);
  assert.equal(V.slippageBps("0"), 100);
  assert.equal(V.slippageBps("0.001"), 1);
});
test("preview matches the engine: fee, leverage cap, liquidation price", () => {
  const fill = 123_456_789_012_345n;
  for (const tier of [0, 1, 2]) for (const side of ["long", "short"]) {
    const tp = E.tierParams(tier);
    const col = 100n * V.USDC;
    const p = V.previewOpen({ side, tier, collateral: col, leverageX100: Number(tp.maxLeverage) * 100, fillQ64: fill });
    assert.ok(p.ok);
    assert.equal(p.fee, E.mulBps(p.sizeUsd, tp.feeBps));
    assert.ok((col - p.fee) * tp.maxLeverage >= p.sizeUsd, "leverage check on net collateral");
    assert.equal(p.maxSizeUsd, p.sizeUsd, "max leverage asks for the maximum");
    const pos = { owner: "x", mint: "m", side: side === "long" ? 0 : 1, collateral: col - p.fee, sizeUsd: p.sizeUsd, entryPriceQ64: fill, fundingSnapshot: 0n, openedSlot: 0n };
    const mkt = { tier, fundingIndex: 0n };
    assert.equal(p.liquidationQ64, E.liquidationPriceQ64(pos, mkt));
    // At the liquidation price the position is exactly at maintenance (within rounding).
    const h = E.health(pos, mkt, p.liquidationQ64);
    assert.ok(h.equity - h.maintenance <= 2n && h.equity - h.maintenance >= -2n * p.sizeUsd / 1_000_000n - 2n);
    if (side === "long") assert.ok(p.liquidationQ64 < fill); else assert.ok(p.liquidationQ64 > fill);
  }
});
test("preview clamps size to the tier and rejects bad input", () => {
  const p = V.previewOpen({ side: "long", tier: 0, collateral: 10n * V.USDC, leverageX100: 1000, fillQ64: Q });
  assert.ok(p.ok);
  assert.ok(p.sizeUsd <= 20n * V.USDC);
  assert.equal(p.sizeUsd, p.maxSizeUsd);
  const low = V.previewOpen({ side: "short", tier: 1, collateral: 10n * V.USDC, leverageX100: 100, fillQ64: Q });
  assert.equal(low.sizeUsd, 10n * V.USDC);
  assert.equal(low.fee, 15_000n);
  assert.equal(V.previewOpen({ side: "long", tier: 0, collateral: 0n, leverageX100: 100, fillQ64: Q }).ok, false);
  assert.equal(V.previewOpen({ side: "long", tier: 0, collateral: 1n, leverageX100: 50, fillQ64: Q }).ok, false);
  assert.equal(V.previewOpen({ side: "long", tier: 0, collateral: 1n, leverageX100: 100, fillQ64: 0n }).ok, false);
});
test("liquidation price with funding owed moves toward entry", () => {
  const base = { side: 0, collateral: 50n * V.USDC, sizeUsd: 100n * V.USDC, entryPriceQ64: Q };
  const a = V.liquidationPrice({ ...base, fundingOwed: 0n }, 1), b = V.liquidationPrice({ ...base, fundingOwed: 5n * V.USDC }, 1);
  assert.ok(b > a && b < Q);
  assert.equal(V.liquidationPrice({ ...base, sizeUsd: 0n, fundingOwed: 0n }, 1), null);
});
test("durations and percents", () => {
  assert.equal(V.fmtDuration(59), "59s");
  assert.equal(V.fmtDuration(3 * 3600 + 300), "3h 5m");
  assert.equal(V.bpsPct(2500), "25.00%");
  assert.equal(V.bpsPct(undefined), "–");
});

test("room text, over-room check and refusal wording", () => {
  assert.equal(V.roomText({ maxSizeUsd: "12.5", limit: "account" }), "Max you can open here: $12.50 (limit: your share)");
  assert.match(V.roomText({ maxSizeUsd: "0.000000", limit: "oi" }), /\$0\.00 \(limit: market cap\)/);
  assert.equal(V.roomText(null), "");
  assert.equal(V.exceedsRoom(12_500_001n, { maxSizeUsd: "12.500000" }), true);
  assert.equal(V.exceedsRoom(12_500_000n, { maxSizeUsd: "12.500000" }), false);
  assert.equal(V.exceedsRoom(1n, { maxSizeUsd: "0.000000" }), true);
  assert.equal(V.exceedsRoom(5n, null), false);
  assert.equal(V.refusalWords("oi_cap"), "Above this market's open-interest cap");
  assert.equal(V.refusalWords("account_cap"), "Above your share of this market's cap");
  assert.equal(V.refusalWords("skew_cap"), "Too one-sided right now");
  assert.equal(V.refusalWords("leverage"), null);
});

test("stop-loss / take-profit / limit inputs: SOL per token parses to Q64 for any decimals and shows percent from entry", () => {
  const q = V.parsePriceInput("0.00037");
  assert.ok(q > 0n);
  assert.ok(Math.abs(V.q64ToSolPerToken(q) - 0.00037) / 0.00037 < 1e-9);
  const q9 = V.parsePriceInput("0.5", 9);
  assert.ok(Math.abs(V.q64ToSolPerToken(q9, 9) - 0.5) < 1e-9);
  for (const bad of ["", "abc", "0", "-1", "1,5", "1e999", " "]) assert.equal(V.parsePriceInput(bad), null, bad);
  assert.ok(V.parsePriceInput("3.7e-4") > 0n);
  const entry = 100n << 56n;
  assert.equal(V.fmtPctFrom(90n << 56n, entry), "−10.0%");
  assert.equal(V.fmtPctFrom((110n << 56n).toString(), entry.toString()), "+10.0%");
  assert.equal(V.fmtPctFrom(entry, entry), "0.0%");
  assert.equal(V.fmtPctFrom(null, entry), ""); assert.equal(V.fmtPctFrom(1n, 0n), "");
  assert.equal(V.levelFromPct(entry, -10), 90n << 56n);
  assert.equal(V.levelFromPct(entry, 25), 125n << 56n);
  assert.equal(V.levelFromPct(entry, -100), null); assert.equal(V.levelFromPct(entry, NaN), null);
  assert.equal(V.solPerTokenToQ64(0.00037, 6), V.solPerTokenToQ64(0.00037));
});

test("previewOpen: the majors tier (3, Hyperliquid) previews 20x, not the program's 10x clamp; a lower market limit still wins", () => {
  const col = 100n * V.USDC;
  const p = V.previewOpen({ side: "long", tier: 3, collateral: col, leverageX100: 2000, fillQ64: Q, maxLeverage: 20 });
  assert.equal(p.ok, true);
  assert.ok(p.sizeUsd > 1_970n * V.USDC && p.sizeUsd <= 2_000n * V.USDC, `size ${p.sizeUsd}`);
  assert.ok(p.leverage > 19.9 && p.leverage <= 20.01, `leverage ${p.leverage}`);
  assert.equal(V.previewOpen({ side: "long", tier: 3, collateral: col, leverageX100: 2000, fillQ64: Q, maxLeverage: 5 }).sizeUsd < 500n * V.USDC, true);
});

test("accountValueView: the server's total with an 'incl. $X in open orders' note only when orders hold cash", () => {
  assert.deepEqual(V.accountValueView({ equity: "10000.000000", openOrdersCash: "0.000000" }), { equity: "10,000.00", openOrders: 0, note: null });
  assert.deepEqual(V.accountValueView({ equity: "10250.5", openOrdersCash: "200.250000" }), { equity: "10,250.50", openOrders: 200.25, note: "incl. $200.25 in open orders" });
  assert.equal(V.accountValueView({ equity: "1234567.891", openOrdersCash: "1500" }).note, "incl. $1,500.00 in open orders");
  assert.equal(V.accountValueView({ equity: "50", openOrdersCash: "0.001" }).note, null, "dust that would read $0.00 is not announced");
  // an older answer without the field, a missing account and garbage never throw and never invent a note
  assert.deepEqual(V.accountValueView({ equity: "12" }), { equity: "12.00", openOrders: 0, note: null });
  assert.deepEqual(V.accountValueView(null), { equity: null, openOrders: 0, note: null });
  assert.deepEqual(V.accountValueView({ equity: "abc", openOrdersCash: "-5" }), { equity: null, openOrders: 0, note: null });
});
