// Volatility risk overlay: thresholds, hysteresis, pool age, Hyperliquid rules, no look-ahead (volrisk.ts); the engine honouring PriceView.risk on opens and
// increases only, the default path unchanged (engine.ts); the API exposure; the backtest overlay on a synthetic scenario with parabolic pumps.
// Run: npx tsc --outDir dist && node --test test/paper-volrisk.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import * as E from "../dist/paper/engine.js";
import * as V from "../dist/paper/volrisk.js";
import { defaultConfig, runBacktest, runCoin, renderReport, parabolicDataset, syntheticDataset } from "../dist/paper/backtest.js";
import { runBacktestCli } from "../dist/paper/cli/memecoin-backtest-cli.js";
import { riskBadge, previewOpen, liquidationPrice } from "../dist/paper/view.js";
import { setup, long, code, Q } from "./paper-harness.mjs";
import { runScenario } from "./volrisk-scenario.mjs";

const USD = (n) => BigInt(Math.round(n * 1e6));
const P = (x) => BigInt(Math.round(x * 1000)) << 40n; // a price of x
const flat = (n, x = 100) => Array.from({ length: n }, () => P(x));
/** n+1 closes ramping linearly from `from` to `to`. */
const ramp = (n, from, to) => Array.from({ length: n + 1 }, (_, i) => P(from + ((to - from) * i) / n));
const lvl = (closes, o = {}) => V.assessRisk({ closes, ageMin: null, tier: 1, ...o });

// ---- thresholds -----------------------------------------------------------------------------------------------------
test("pools: the 60-minute move picks L0..L3 at +20% / +50% / +100% (a slow ramp, so only move60 is involved)", () => {
  const at = (to) => lvl([...flat(40, 100), ...ramp(60, 100, to)]).level;
  assert.equal(at(119), 0); assert.equal(at(121), 1); assert.equal(at(149), 1); assert.equal(at(151), 2); assert.equal(at(199), 2); assert.equal(at(201), 3);
  // the same move down is tested on the same log scale: -16.7% = 1/1.2
  assert.equal(lvl([...flat(40, 100), ...ramp(60, 100, 84)]).level, 0);
  assert.equal(lvl([...flat(40, 100), ...ramp(60, 100, 82)]).level, 1);
  assert.equal(lvl([...flat(40, 100), ...ramp(60, 100, 66)]).level, 2, "-34% = 1/1.5");
});
test("pools: the 15-minute move picks L2 above +25% and L3 above +50%", () => {
  const at = (to) => lvl([...flat(80, 100), ...ramp(15, 100, to)]).level;
  assert.equal(at(124), 1, "+24% in 15 min is still only the 60-minute L1"); assert.equal(at(126), 2); assert.equal(at(149), 2); assert.equal(at(151), 3);
});
test("pools: L1 from the EWMA of the 1-minute absolute log returns above 1.5% (half-life 10 min)", () => {
  const zig = (amp) => Array.from({ length: 100 }, (_, i) => P(100 * (i % 2 ? 1 + amp : 1)));
  assert.ok(Number(V.ewmaPpm(zig(0.02), 99)) > 15_000);
  assert.equal(lvl(zig(0.02)).level, 1);
  assert.equal(lvl(zig(0.01)).level, 0);
  assert.equal(Number(V.ewmaPpm(flat(100), 99)), 0);
  // half-life: a single 10% return decays to about half after 10 minutes
  const spike = [...flat(30), P(110), ...flat(20, 110)];
  const e0 = Number(V.ewmaPpm(spike, 31)), e10 = Number(V.ewmaPpm(spike, 41));
  assert.ok(e10 / e0 > 0.45 && e10 / e0 < 0.55, `ratio ${e10 / e0}`);
});
test("the exact level table: caps, leverage, surcharge, maintenance floor and ADL clear per level and tier", () => {
  const f = (level, kind, tier) => { const o = V.riskOverride(level, kind, tier); return o && [o.level, o.capBps, o.maxLeverage, o.feeSurchargeBps, o.maintenanceFloorBps, o.adlClearBps].map(String).join("/"); };
  assert.equal(f(0, "pool", 1), undefined);
  assert.equal(f(1, "pool", 1), "1/6000/5/10/900/8000");
  assert.equal(f(2, "pool", 1), "2/3500/3/30/1050/8000");
  assert.equal(f(3, "pool", 1), "3/1500/2/75/1300/6000");
  assert.equal(f(1, "pool", 2), "1/6000/5/10/500/8000", "tier 2: 10x -> 5x");
  assert.equal(f(3, "pool", 2), "3/1500/2/75/900/6000");
  assert.equal(f(1, "pool", 0), "1/6000/2/10/2100/8000", "tier 0 is already 2x");
  assert.equal(f(2, "majors", 3), "2/8000/10/5/300/8000");
  assert.equal(f(3, "majors", 3), "3/5000/5/15/400/7000");
});

// ---- hysteresis, age, majors, look-ahead ---------------------------------------------------------------------------------
test("hysteresis: a level rises at once and falls only after 30 calm minutes", () => {
  // a 30% spike for one minute: move15 is above +25% for 15 minutes (L2), then calm
  const series = [...flat(120, 100), P(130), ...flat(80, 100)];
  const levels = series.map((_, k) => lvl(series.slice(0, k + 1)).level);
  const raw = series.map((_, k) => V.rawMoves(series.slice(0, k + 1), k, "pool").level);
  const spikeAt = 120;
  assert.equal(levels[spikeAt - 1], 0); assert.equal(levels[spikeAt], 2, "rises the same minute");
  const firstCalm = raw.findIndex((l, k) => k > spikeAt && l < 2);
  assert.ok(firstCalm > spikeAt, "the raw level does drop");
  for (let k = firstCalm; k < firstCalm + 29; k++) assert.equal(levels[k], 2, `held at minute +${k - firstCalm}`);
  assert.ok(levels[firstCalm + 29] < 2, "30 calm minutes in a row: it falls");
  // the reasons say why it is still held, with the minutes left
  const held = lvl(series.slice(0, firstCalm + 1));
  assert.equal(held.rawLevel < 2, true); assert.equal(held.level, 2); assert.ok(held.holdLeftMin > 25 && held.holdLeftMin <= 30, String(held.holdLeftMin));
  assert.ok(held.reasons.some((r) => /30 calm minutes/.test(r)), held.reasons.join("|"));
});
test("a RiskTracker (cached minutes) gives exactly the pure result, minute after minute", () => {
  const series = [...flat(50, 100), ...ramp(70, 100, 190), ...ramp(40, 190, 120), ...flat(60, 120)];
  const tr = new V.RiskTracker();
  for (let k = 0; k < series.length; k++) {
    const a = V.assessRisk({ closes: series.slice(0, k + 1), ageMin: 500, tier: 1 }), b = tr.assess("m", 1000 + k, { closes: series.slice(0, k + 1), ageMin: 500, tier: 1 });
    assert.equal(JSON.stringify(a, (_k, v) => (typeof v === "bigint" ? `${v}` : v)), JSON.stringify(b, (_k, v) => (typeof v === "bigint" ? `${v}` : v)), `minute ${k}`);
  }
});
test("pool age: younger than 24 h is at least L1, younger than 2 h at least L2, and the floor ends exactly on time (no hold)", () => {
  const q = flat(100), a = (ageMin, tier = 1) => V.assessRisk({ closes: q, ageMin, tier }).level;
  assert.equal(a(null), 0); assert.equal(a(0), 2); assert.equal(a(40), 2); assert.equal(a(119.9), 2); assert.equal(a(120), 1); assert.equal(a(1439), 1); assert.equal(a(1440), 0);
  assert.equal(a(30, 3), 0, "Hyperliquid majors have no age rule");
  const r = V.assessRisk({ closes: q, ageMin: 40, tier: 1 });
  assert.ok(r.reasons.some((x) => /pool is 40 min old/.test(x)), r.reasons.join("|"));
  assert.equal(r.maxLeverage, 3); assert.equal(r.feeSurchargeBps, 30);
  // the age floor does not stretch the 30-minute hold: a calm pool that turns 2 h old at minute k is L1 at k
  assert.equal(V.assessRisk({ closes: q, ageMin: 119, tier: 1 }).level, 2); assert.equal(V.assessRisk({ closes: q, ageMin: 120, tier: 1 }).level, 1);
});
test("Hyperliquid majors: nothing below +15% an hour, L2 above +15%, L3 above +30%; the 15-minute and EWMA rules do not apply", () => {
  const at = (to, tier = 3) => lvl([...flat(40, 100), ...ramp(60, 100, to)], { tier }).level;
  assert.equal(at(114), 0); assert.equal(at(116), 2); assert.equal(at(129), 2); assert.equal(at(131), 3);
  assert.equal(at(116, 1), 0 + 0 + (116 > 120 ? 1 : 0), "the same move on a pool is below its L1");
  assert.equal(lvl([...flat(80, 100), ...ramp(15, 100, 112)], { tier: 3 }).level, 0, "+12% in 15 minutes: nothing");
  const zig = Array.from({ length: 100 }, (_, i) => P(100 * (i % 2 ? 1.02 : 1)));
  assert.equal(lvl(zig, { tier: 3 }).level, 0, "EWMA 2% a minute is not a rule for majors");
  const a = lvl([...flat(40, 100), ...ramp(60, 100, 131)], { tier: 3 });
  assert.equal(a.kind, "majors"); assert.equal(a.maxLeverage, 5); assert.equal(a.feeSurchargeBps, 15); assert.equal(a.capBps, 5000);
  assert.ok(/in the last hour/.test(a.reasons[0]), a.reasons.join("|"));
});
test("no look-ahead: the assessment at minute k depends only on closes up to k", () => {
  const A = [...flat(100, 100), ...ramp(90, 100, 160), ...flat(30, 160)];
  const B = [...A.slice(0, 150), ...A.slice(150).map((p) => p * 7n)]; // a different future after minute 149
  const tr1 = new V.RiskTracker(), tr2 = new V.RiskTracker();
  for (let k = 0; k < 150; k++) {
    const x = tr1.assess("m", k, { closes: A.slice(0, k + 1), ageMin: 100 + k, tier: 1 }), y = tr2.assess("m", k, { closes: B.slice(0, k + 1), ageMin: 100 + k, tier: 1 });
    assert.deepEqual(x, y, `minute ${k}`);
  }
  // and the grid builder never reads past `nowMin`
  const g = V.gridFromCandles([{ min: 10, close: 5n }, { min: 12, close: 6n }, { min: 20, close: 99n }], 13, 5);
  assert.deepEqual(g, [5n, 5n, 6n, 6n]);
  assert.deepEqual(V.gridFromCandles([{ min: 10, close: 5n }], 12, 5, 9n), [5n, 5n, 9n]);
});

// ---- engine ---------------------------------------------------------------------------------------------------------------
const SOL_RESERVE = 3_000n * 1_000_000_000n, T0 = 1_800_000_000n;
const Qe = (n) => BigInt(n) << 56n;
const clock = (slot = 10_000n) => ({ slot, ts: T0 });
const view = (x, o = {}) => ({ twap: Qe(x), spot: Qe(x), solReserve: SOL_RESERVE, warming: false, ...o });
function world(tier = 1) {
  const vault = E.newVault({ solUsdE6: 100_000_000n, solUsdTs: T0 });
  E.lpDeposit(vault, { owner: "t", shares: 0n }, USD(100_000));
  const market = E.createMarket({ mint: "M", curve: "C", creator: "creator", clock: clock(), anchorQ64: Qe(100) });
  market.tier = tier;
  return { vault, market };
}
const pos = (side = 0, owner = "a") => E.emptyPosition(owner, "M", side);
const ctx = (w, p, v, c = clock()) => ({ vault: w.vault, market: w.market, pos: p, view: v, clock: c });
const ACC = (side) => (side === 0 ? 1n << 120n : 1n);
const open = (w, p, v, collateral, size) => E.increasePosition(ctx(w, p, v), { side: p.side, collateral: USD(collateral), sizeUsd: USD(size), acceptablePriceQ64: ACC(p.side) });
const err = (fn) => { try { fn(); } catch (e) { return e.code ?? `other:${e.message}`; } return null; };
const L2 = V.riskOverride(2, "pool", 1), L3 = V.riskOverride(3, "pool", 1);

test("default path: with no risk, and with a neutral risk, the engine gives byte for byte what it gave before the overlay (digest pinned from commit 3b22bd0)", () => {
  const OLD = "b4a20738ac789c13f440d2f2c9b08b596530284d41fa5429eaef670835d59f82";
  assert.equal(runScenario(E), OLD);
  assert.equal(runScenario(E, { risk: { level: 0, capBps: 10_000n, maxLeverage: 1_000n, feeSurchargeBps: 0n, maintenanceFloorBps: 0n, adlClearBps: 8_000n } }), OLD);
  assert.equal(runScenario(E, { risk: undefined }), OLD);
});
test("opens: caps scale by capBps (room, quote and the checks agree), leverage is lowered, the fee carries the surcharge into the usual split", () => {
  const w = world(1), v = view(100), vr = view(100, { risk: L2 });
  assert.equal(E.openRoom(w.vault, w.market, v, clock(), 0, 0n).maxSizeUsd, USD(600));
  assert.equal(E.openRoom(w.vault, w.market, vr, clock(), 0, 0n).maxSizeUsd, USD(210), "35% of the account cap");
  const q = E.quote(w.vault, w.market, vr, clock());
  assert.deepEqual([q.cap, q.sideCap, q.accountCap, q.skewCap], [USD(1050), USD(2100), USD(210), 262_500_000n]);
  assert.equal(err(() => open(w, pos(0), vr, 80, 211)), "AccountCap");
  assert.equal(err(() => open(w, pos(0), vr, 40, 160)), "Leverage", "3x max: 40 collateral buys at most ~120");
  assert.equal(err(() => open(w, pos(0), v, 40, 160)), null, "5x without the overlay");
  const w2 = world(1), p = pos(0), r = open(w2, p, vr, 80, 210);
  assert.equal(r.status, "filled");
  assert.equal(r.fee, 945_000n, "210 x (15 + 30) bps");
  const L = w2.market.ledger;
  assert.equal(L.feesSurcharge, 630_000n, "the surcharge part: 210 x 30 bps");
  assert.equal(L.feesTotal, 945_000n);
  assert.equal(L.feesLp, L.feesTotal - (L.feesTotal * 20n) / 100n - L.feesTotal / 10n - L.feesTotal / 10n, "the unchanged 60/20/10/10 split (external-style markets give the creator share to LPs)");
  // an identical open without the overlay: no surcharge field, the tier fee only
  const w3 = world(1); const r3 = open(w3, pos(0), v, 80, 210);
  assert.equal(r3.fee, 315_000n); assert.equal("feesSurcharge" in w3.market.ledger, false);
  // funding does not use the reduced cap: with the funding multiplier switched off the index is the plain one; with it on it is exactly x8 (L2), see paper-vol-funding.test.mjs
  const f1 = world(1), f2 = world(1), f3 = world(1);
  open(f1, pos(0), v, 80, 200); open(f2, pos(0), v, 80, 200); open(f3, pos(0), v, 80, 200);
  const noFund = view(100, { risk: { ...L2, fundingMult: 1n, fundingMaxPerHour: undefined } });
  E.crankMarket(f1.vault, f1.market, v, { slot: 11_000n, ts: T0 + 3600n }); E.crankMarket(f2.vault, f2.market, noFund, { slot: 11_000n, ts: T0 + 3600n }); E.crankMarket(f3.vault, f3.market, vr, { slot: 11_000n, ts: T0 + 3600n });
  assert.equal(f1.market.fundingIndex, f2.market.fundingIndex);
  assert.equal(f3.market.fundingIndex, 8n * f1.market.fundingIndex);
});
test("closes, reduces, liquidations and the warm-up refusal are untouched by the overlay: no surcharge, same payout, same fills", () => {
  const mk = () => { const w = world(1), p = pos(0); open(w, p, view(100), 100, 300); return { w, p }; };
  for (const [name, run] of [
    ["close", (w, p, vv) => E.closePosition(ctx(w, p, vv), { acceptablePriceQ64: 1n })],
    ["reduce", (w, p, vv) => E.reducePosition(ctx(w, p, vv), { sizeUsd: USD(100), acceptablePriceQ64: 1n })],
  ]) {
    const a = mk(), b = mk(), c = mk();
    const fa = run(a.w, a.p, view(105)), fb = run(b.w, b.p, view(105, { risk: L3 })), fc = run(c.w, c.p, view(105, { risk: { ...L3, feeSurchargeBps: 500n } }));
    assert.equal(E.toJson(fa), E.toJson(fb), name); assert.equal(E.toJson(fa), E.toJson(fc), name);
    assert.equal(fb.fee, (fb.sizeUsd * 15n) / 10_000n, `${name}: only the tier fee`);
    assert.equal(E.toJson(a.w.vault), E.toJson(b.w.vault)); assert.equal(E.toJson(a.p), E.toJson(b.p));
  }
  // reduce-only market: a close still works under L3
  const w = world(1), p = pos(0); open(w, p, view(100), 100, 300); w.market.reduceOnly = true;
  assert.equal(E.closePosition(ctx(w, p, view(100, { risk: L3 })), { acceptablePriceQ64: 1n }).status, "filled");
  // liquidation: same fill with or without a risk in the view
  const l1 = world(1), l2 = world(1), s1 = pos(1), s2 = pos(1);
  open(l1, s1, view(100), 100, 450); open(l2, s2, view(100), 100, 450);
  const v1 = view(116), v2 = view(116, { risk: L3 });
  E.crankMarket(l1.vault, l1.market, v1, clock(20_000n)); E.crankMarket(l2.vault, l2.market, v2, clock(20_000n));
  assert.equal(E.toJson(E.liquidate(ctx(l1, s1, v1, clock(20_000n)))), E.toJson(E.liquidate(ctx(l2, s2, v2, clock(20_000n)))));
});
test("maintenance floor: stored on new and increased positions only; liquidation price and health use the position's own maintenance; it is kept until the position is closed", () => {
  const w = world(1), v = view(100), vr = view(100, { risk: L2 });
  const a = pos(0), b = pos(1, "b");
  open(w, a, v, 35, 100); // before the overlay: tier maintenance
  assert.equal(a.maintenanceBps, undefined);
  const liq0 = E.liquidationPriceQ64(a, w.market);
  open(w, b, vr, 71, 210); // new under L2
  assert.equal(b.maintenanceBps, 1050n, "tier 1 maintenance 800 + 250");
  const m = (p) => Number(E.health(p, w.market, Qe(100)).maintenance) / Number(p.sizeUsd);
  assert.ok(Math.abs(m(a) - 0.08) < 1e-9 && Math.abs(m(b) - 0.105) < 1e-9);
  // the shown liquidation price uses the actual maintenance: p = entry x (1 -+ (collateral - m) / size)
  const expect = (p, bps) => { const d = (p.entryPriceQ64 * (p.collateral - (p.sizeUsd * bps) / 10_000n)) / p.sizeUsd; return p.side === 0 ? p.entryPriceQ64 - d : p.entryPriceQ64 + d; };
  assert.equal(E.liquidationPriceQ64(b, w.market), expect(b, 1050n));
  assert.equal(liq0, E.liquidationPriceQ64(a, w.market), "an existing position keeps its maintenance when the market turns volatile");
  assert.equal(E.liquidationPriceQ64(a, w.market), expect(a, 800n));
  // a mark where the new position is liquidatable but the old-maintenance one with the same shape would not be
  const px = Qe(100) + (Qe(100) * 24n) / 100n; // b is a short
  const same = { ...b, maintenanceBps: undefined };
  assert.equal(E.health(b, w.market, px).liquidatable, true); assert.equal(E.health(same, w.market, px).liquidatable, false);
  // increasing the old position under L2 raises its whole maintenance; going back to calm does not lower it
  E.increasePosition(ctx(w, a, vr), { side: 0, collateral: USD(30), sizeUsd: USD(30), acceptablePriceQ64: ACC(0) });
  assert.equal(a.maintenanceBps, 1050n);
  E.increasePosition(ctx(w, a, v), { side: 0, collateral: USD(30), sizeUsd: USD(30), acceptablePriceQ64: ACC(0) });
  assert.equal(a.maintenanceBps, 1050n, "sticky while the position lives");
  // L3 over L2: the larger floor
  const c = pos(1, "c");
  open(w, c, vr, 20, 50); assert.equal(c.maintenanceBps, 1050n);
  E.increasePosition(ctx(w, c, view(100, { risk: L3 })), { side: 1, collateral: USD(15), sizeUsd: USD(10), acceptablePriceQ64: ACC(1) });
  assert.equal(c.maintenanceBps, 1300n);
  // a full close forgets it
  E.closePosition(ctx(w, b, v), { acceptablePriceQ64: 1n << 120n });
  assert.equal(b.maintenanceBps, undefined); assert.equal("maintenanceBps" in b, false);
  // the display helper in view.ts agrees with the engine
  const dp = { side: 0, collateral: a.collateral, sizeUsd: a.sizeUsd, entryPriceQ64: a.entryPriceQ64, fundingOwed: 0n };
  assert.equal(liquidationPrice(dp, 1, 1050n), E.liquidationPriceQ64({ ...a, fundingSnapshot: w.market.fundingIndex }, w.market));
});
test("ADL override: with adlClearBps 6000 an ADL market clears at 60% of the budget instead of 80% (the constant is unchanged)", () => {
  assert.equal(E.ADL_CLEAR_BPS, 8_000n);
  const mk = () => { const w = world(1), p = pos(0); open(w, p, view(100), 100, 300); const budget = E.marketBudget(w.market, E.lpAssets(w.vault)); w.market.reduceOnly = true; w.market.adlMode = true; w.market.traderNetPnl = (budget * 70n) / 100n; return { w, p }; };
  const a = mk(), b = mk();
  E.closePosition(ctx(a.w, a.p, view(100)), { acceptablePriceQ64: 1n });
  E.closePosition(ctx(b.w, b.p, view(100, { risk: L3 })), { acceptablePriceQ64: 1n });
  assert.equal(a.w.market.adlMode, false, "70% <= 80%: clears");
  assert.equal(b.w.market.adlMode, true, "70% > 60%: stays");
  assert.equal(b.w.market.reduceOnly, true);
  const m = a.w.market; m.adlMode = true; m.traderNetPnl = (E.marketBudget(m, E.lpAssets(a.w.vault)) * 55n) / 100n;
  E.checkBudget(m, E.lpAssets(a.w.vault), 6_000n); assert.equal(m.adlMode, false, "55% clears under 60% too");
});
test("effective leverage: the overlay only lowers it (min of tier, venue limit and overlay)", () => {
  assert.equal(E.effectiveMaxLeverage(1, { risk: L2 }), 3n); assert.equal(E.effectiveMaxLeverage(0, { risk: L2 }), 2n);
  assert.equal(E.effectiveMaxLeverage(3, { maxLeverage: 4n, risk: V.riskOverride(2, "majors", 3) }), 4n);
  assert.equal(E.effectiveMaxLeverage(3, { maxLeverage: 40n, risk: V.riskOverride(3, "majors", 3) }), 5n);
  assert.equal(E.effectiveMaxLeverage(2, {}), 10n);
});
test("view helpers: the ticket's preview adds the surcharge and the floor; riskBadge words", () => {
  const base = previewOpen({ side: "long", tier: 1, collateral: USD(100), leverageX100: 300, fillQ64: Qe(100) });
  const ov = previewOpen({ side: "long", tier: 1, collateral: USD(100), leverageX100: 300, fillQ64: Qe(100), maxLeverage: 3, feeSurchargeBps: 30, maintenanceFloorBps: 1050 });
  assert.equal(base.fee, 450_000n); assert.equal(ov.fee, (ov.sizeUsd * 45n) / 10_000n); assert.ok(ov.sizeUsd <= USD(300));
  assert.ok(ov.liquidationQ64 > base.liquidationQ64, "a higher maintenance liquidates sooner (closer to entry for a long)");
  assert.equal(riskBadge({ level: 2, label: "Volatile", maxLeverage: 3, feeSurchargeBps: 30, reasons: ["+64% in the last hour"] }).text, "Volatile · max 3x · fees +0.30%");
  assert.equal(riskBadge({ level: 0, label: "Normal" }), null); assert.equal(riskBadge(undefined), null);
});

// ---- API ------------------------------------------------------------------------------------------------------------------
/** Records `marks` ([minutesAgo, priceQ64]) into the service's history at the harness clock. */
const seed = (w, mint, marks) => { for (const [ago, mark] of marks) w.svc.history.record(mint, mark, w.now() - ago * 60_000); };
const quiet = (w, mint) => { const m = []; for (let a = 30 * 60; a > 120; a -= 15) m.push([a, Q(100)]); for (let a = 120; a >= 0; a--) m.push([a, Q(100)]); seed(w, mint, m); };

async function volWorld(config = { volRisk: true }) {
  const w = await setup({ config });
  const t = w.fake.tokens.get(w.mint); t.migrated = true; t.virtualSol = 25_000_000_000n; t.virtualTokens = 64_000_000_000n; // tier 1 (max 5x), graduated at the price Q(100)
  await w.cache.refresh([w.mint]);
  return w;
}
test("API: a quiet old market reports level 0 and the tier's limits; a +64% hour reports Volatile with max 3x, surcharge, reasons and scaled caps (public)", async () => {
  const w = await volWorld(), u = await w.login();
  quiet(w, w.mint); await w.svc.crank();
  const calm = (await w.call("GET", `/paper/markets/${w.mint}`)).json;
  assert.equal(calm.risk.level, 0); assert.equal(calm.risk.label, "Normal"); assert.deepEqual(calm.risk.reasons, []);
  assert.equal(calm.limits.maxLeverage, 5); assert.equal(calm.limits.feeSurchargeBps, 0);
  const calmCap = Number(calm.limits.oiCap);
  // a linear +64% hour, ending at the live price Q(100)
  w.advance(61 * 60_000);
  const ramp64 = []; for (let k = 0; k <= 60; k++) ramp64.push([60 - k, BigInt(Math.round((61 + (39 * k) / 60) * 1e6)) * (Q(1) / 1_000_000n)]);
  seed(w, w.mint, ramp64);
  w.fake.price(w.mint, Q(100), Q(100)); await w.cache.refresh([w.mint]); await w.svc.crank();
  const row = (await w.call("GET", "/paper/markets")).json.markets[0];
  assert.equal(row.risk.level, 2); assert.equal(row.risk.label, "Volatile");
  assert.ok(row.risk.reasons.includes("+64% in the last hour"), row.risk.reasons.join("|"));
  assert.equal(row.limits.maxLeverage, 3); assert.equal(row.limits.feeSurchargeBps, 30); assert.equal(row.limits.maintenanceFloorBps, 1050);
  assert.ok(Math.abs(Number(row.limits.oiCap) / calmCap - 0.35) < 1e-6, `caps scaled to 35%: ${row.limits.oiCap} vs ${calmCap}`);
  assert.equal("room" in row, false, "anonymous: no room");
  const mine = (await w.call("GET", `/paper/markets/${w.mint}`, { token: u.token })).json;
  assert.equal(mine.risk.level, 2);
  assert.ok(Math.abs(Number(mine.room.long.maxSizeUsd) - Number(mine.limits.accountCap)) < 1e-6, "the caller's room reflects the scaled account cap");
  w.close();
});
test("API: opens obey the overlay (leverage, caps, surcharge, maintenance, liquidation price shown), closes are never limited or charged", async () => {
  const w = await volWorld(), u = await w.login();
  quiet(w, w.mint); w.advance(61 * 60_000);
  const r64 = []; for (let k = 0; k <= 60; k++) r64.push([60 - k, BigInt(Math.round((61 + (39 * k) / 60) * 1e6)) * (Q(1) / 1_000_000n)]);
  seed(w, w.mint, r64); w.fake.price(w.mint, Q(100), Q(100)); await w.cache.refresh([w.mint]);
  const tooMuch = await w.order(u, long("100", "400"));
  assert.equal(tooMuch.status, 409); assert.equal(code(tooMuch), "leverage"); assert.match(tooMuch.json.error.message, /Volatility limits are active/);
  const bigger = await w.order(u, long("300", "800"));
  assert.equal(bigger.status, 409, "300 over the 35% account cap of 600 = 210"); assert.equal(code(bigger), "account_cap");
  const ok = await w.order(u, long("100", "200"));
  assert.equal(ok.status, 200, JSON.stringify(ok.json)); assert.equal(ok.json.fee, "0.900000", "200 x 45 bps");
  const p = ok.json.position, entry = BigInt(p.entryQ64), coll = USD(Number(p.collateral)), size = USD(Number(p.sizeUsd));
  const expectLiq = entry - (entry * (coll - (size * 1050n) / 10_000n)) / size;
  assert.equal(BigInt(p.liquidationQ64), expectLiq, "the liquidation price uses the position's 10.5% maintenance");
  w.fake.price(w.mint, Q(100), Q(100));
  const closed = await w.order(u, { side: "long", action: "close", referencePriceQ64: Q(100).toString(), slippageBps: 100 });
  assert.equal(closed.status, 200); assert.equal(closed.json.fee, "0.300000", "closing pays the tier fee only: 200 x 15 bps");
  w.close();
});
test("API: PAPER_VOL_RISK=0 (volRisk: false) leaves every limit as before, whatever the price did", async () => {
  const w = await volWorld({ volRisk: false }), u = await w.login();
  quiet(w, w.mint); w.advance(61 * 60_000);
  const r64 = []; for (let k = 0; k <= 60; k++) r64.push([60 - k, BigInt(Math.round((61 + (39 * k) / 60) * 1e6)) * (Q(1) / 1_000_000n)]);
  seed(w, w.mint, r64); w.fake.price(w.mint, Q(100), Q(100)); await w.cache.refresh([w.mint]);
  const m = (await w.call("GET", `/paper/markets/${w.mint}`)).json;
  assert.equal(m.risk.level, 0); assert.equal(m.risk.enabled, false); assert.equal(m.limits.maxLeverage, 5); assert.equal(m.limits.feeSurchargeBps, 0);
  const r = await w.order(u, long("100", "400"));
  assert.equal(r.status, 200); assert.equal(r.json.fee, "0.600000", "400 x 15 bps");
  w.close();
});
test("API: pool age comes from the pool's REAL creation time, never from when we started recording it", async () => {
  // recorded for only 40 min but created long ago (createdTs unknown/0, not external): no age floor, level 0
  const old = await volWorld();
  seed(old, old.mint, [[40, Q(100)], [30, Q(100)], [0, Q(100)]]);
  assert.equal((await old.call("GET", `/paper/markets/${old.mint}`)).json.risk.level, 0, "a newly tracked pool is not 'young'");
  old.close();
  // an external pool whose GeckoTerminal creation time is 40 min ago: at least L2
  const w = await volWorld();
  const t = w.fake.tokens.get(w.mint);
  t.external = { venue: "pumpswap", pool: t.curve, decimals: 6, createdMs: w.now() - 40 * 60_000 };
  await w.cache.refresh([w.mint]);
  seed(w, w.mint, [[40, Q(100)], [30, Q(100)], [0, Q(100)]]);
  const m = (await w.call("GET", `/paper/markets/${w.mint}`)).json;
  assert.equal(m.risk.level, 2); assert.ok(m.risk.reasons.some((r) => /pool is 40 min old/.test(r)), m.risk.reasons.join("|"));
  assert.equal(m.limits.maxLeverage, 3);
  w.close();
});

// ---- backtest -------------------------------------------------------------------------------------------------------------
const cfgSyn = (o = {}) => ({ ...defaultConfig(), capMult: 20, poolAge: "old", seed: 1, ...o });
const normalFees = (rs) => rs.filter((r) => r.symbol.startsWith("NORM")).reduce((a, r) => a + r.feesLp, 0);
test("synthetic parabolic pumps (x10 and x20 in 3-6 h, then a crash) at cap-mult 20: the overlay cuts LP bad debt by >= 60% and the worst drawdown by >= 40%; normal coins keep their fees", (t) => {
  const ds = parabolicDataset(1);
  const off = runBacktest(ds, cfgSyn({ volRisk: false })), on = runBacktest(ds, cfgSyn({ volRisk: true }));
  const f = (x) => ({ lpPnl: Math.round(x.totals.lpPnl), badDebt: Math.round(x.totals.badDebt), maxDD: Math.round(x.totals.lpWorstDrawdown), maxDDPct: +x.totals.lpWorstDrawdownPct.toFixed(1), feesLp: Math.round(x.totals.feesLp), normalFees: Math.round(normalFees(x.results)), surcharge: Math.round(x.totals.surchargeIncome), cut: x.totals.opensCut });
  t.diagnostic(`OFF ${JSON.stringify(f(off))}`); t.diagnostic(`ON  ${JSON.stringify(f(on))}`);
  assert.ok(off.totals.badDebt > 0 && off.totals.lpWorstDrawdown > 0);
  assert.ok(on.totals.badDebt <= off.totals.badDebt * 0.4, `bad debt ${on.totals.badDebt} vs ${off.totals.badDebt}`);
  assert.ok(on.totals.lpWorstDrawdown <= off.totals.lpWorstDrawdown * 0.6, `max drawdown ${on.totals.lpWorstDrawdown} vs ${off.totals.lpWorstDrawdown}`);
  assert.ok(on.totals.lpPnl > off.totals.lpPnl, "the LP loses less");
  assert.ok(normalFees(on.results) >= normalFees(off.results) * 0.9, "normal coins' fee income is not hurt by more than 10%");
  for (const r of on.results.filter((x) => x.symbol.startsWith("NORM"))) assert.equal(r.riskMinutes[0], r.minutes, `${r.symbol} stays at level 0`);
  assert.ok(on.results.filter((x) => x.symbol.startsWith("PUMP")).every((r) => r.riskMinutes[3] > 0), "every pump reaches level 3");
  assert.ok(on.totals.surchargeIncome > 0 && on.totals.opensCut > 0);
  assert.equal(on.totals.allChecksPass, true); assert.equal(off.totals.allChecksPass, true);
  // the same at the real cap scale of 1 and the report rows
  const off1 = runBacktest(ds, cfgSyn({ capMult: 1, volRisk: false })), on1 = runBacktest(ds, cfgSyn({ capMult: 1, volRisk: true }));
  assert.ok(on1.totals.lpWorstDrawdown <= off1.totals.lpWorstDrawdown);
  const rep = renderReport(on.results, on.totals, cfgSyn({ volRisk: true }));
  assert.match(rep.text, /Volatility overlay \(minutes at risk level 0 \/ 1 \/ 2 \/ 3\)/); assert.match(rep.text, /open-fee surcharge charged/);
  assert.match(renderReport(off.results, off.totals, cfgSyn({ volRisk: false })).text, /vol-risk overlay off/);
});
test("backtest: overlay off means level 0 all the time and no surcharge; the risk path at minute k never depends on later candles", () => {
  const ds = parabolicDataset(2, 72, 1, 0), coin = ds.coins[0];
  const off = runCoin(coin, cfgSyn({ volRisk: false }), 0);
  assert.equal(off.riskMinutes[0], off.minutes); assert.equal(off.surchargeIncome, 0); assert.equal(off.opensCut, 0);
  const K = 24 * 60 + 400;
  const changed = { ...coin, candles: coin.candles.map((c, i) => (i <= K ? c : [c[0], c[1] * 3, c[2] * 3, c[3] * 3, c[4] * 3, c[5]])) };
  const a = runCoin(coin, cfgSyn({ volRisk: true }), 0), b = runCoin(changed, cfgSyn({ volRisk: true }), 0);
  assert.deepEqual(a.riskLevels.slice(0, K + 1), b.riskLevels.slice(0, K + 1));
  assert.ok(a.riskLevels.some((l) => l > 0));
});
test("backtest: a pool born inside the window is new (L2 for 2 h, L1 to 24 h) with poolAge auto; a pool older than the data is not", () => {
  const ds = syntheticDataset(2, 3, 30);
  const late = { ...ds.coins[1], candles: ds.coins[1].candles.slice(600).map((c) => c) }; // its first candle is 10 h after the first coin's
  const r = runBacktest({ ...ds, coins: [ds.coins[0], late] }, defaultConfig());
  assert.ok(r.results[1].riskMinutes[2] >= 100 && r.results[1].riskLevels.slice(0, 100).every((l) => l >= 2), "new pool: L2 at least for the first 2 h");
  assert.ok(r.results[1].riskLevels.slice(130, 400).every((l) => l >= 1), "... then L1 to 24 h");
});
test("CLI: --vol-risk on|off (default on) and --pool-age", () => {
  const run = (args) => { const out = [], errs = []; const code = runBacktestCli(args, { out: (s) => out.push(s), err: (s) => errs.push(s) }); return { code, out: out.join("\n"), err: errs.join("\n") }; };
  const dir = `${process.env.TMPDIR ?? "/tmp"}/vr-cli-${process.pid}`;
  const on = run(["--synthetic", "2", "--hours", "6", "--traders", "1", "--report", `${dir}/on.md`]), off = run(["--synthetic", "2", "--hours", "6", "--traders", "1", "--vol-risk", "off", "--report", `${dir}/off.md`]);
  assert.equal(on.code, 0); assert.equal(off.code, 0);
  assert.match(on.out, /vol-risk overlay on/); assert.match(off.out, /vol-risk overlay off/);
  assert.equal(run(["--synthetic", "2", "--vol-risk", "maybe"]).code, 1);
  assert.equal(run(["--synthetic", "2", "--pool-age", "x"]).code, 1);
});
