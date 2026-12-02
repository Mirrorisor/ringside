// Risk-scaled funding and the per-market LP exposure cap (engine.ts fundingRate / checkLpCap / autoDeleverage, volrisk.ts tables, service + API, backtest).
// Run: npx tsc --outDir dist && node --test test/paper-vol-funding.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import * as E from "../dist/paper/engine.js";
import * as V from "../dist/paper/volrisk.js";
import { defaultConfig, runBacktest, grokDataset, renderReport } from "../dist/paper/backtest.js";
import { fundingLine, adlNote, delistNote, refusalWords } from "../dist/paper/view.js";
import { parseLpCap } from "../dist/paper/setup.js";
import { setup, long, code, Q } from "./paper-harness.mjs";

const USD = (n) => BigInt(Math.round(n * 1e6));
const Qe = (n) => BigInt(n) << 56n;
const T0 = 1_800_000_000n, SOL_RESERVE = 3_000n * 1_000_000_000n;
const clock = (slot = 10_000n, ts = T0) => ({ slot, ts });
const view = (x, o = {}) => ({ twap: Qe(x), spot: Qe(x), solReserve: SOL_RESERVE, warming: false, ...o });
function world(tier = 1, seed = 100_000) {
  const vault = E.newVault({ solUsdE6: 100_000_000n, solUsdTs: T0 });
  E.lpDeposit(vault, { owner: "t", shares: 0n }, USD(seed));
  const market = E.createMarket({ mint: "M", curve: "C", creator: "creator", clock: clock(), anchorQ64: Qe(100) });
  market.tier = tier;
  return { vault, market };
}
const pos = (side = 0, owner = "a") => E.emptyPosition(owner, "M", side);
const ctx = (w, p, v, c = clock()) => ({ vault: w.vault, market: w.market, pos: p, view: v, clock: c });
const ACC = (side) => (side === 0 ? 1n << 120n : 1n);
const open = (w, p, v, collateral, size, c = clock()) => E.increasePosition(ctx(w, p, v, c), { side: p.side, collateral: USD(collateral), sizeUsd: USD(size), acceptablePriceQ64: ACC(p.side) });
const err = (fn) => { try { fn(); } catch (e) { return e.code ?? `other:${e.message}`; } return null; };
const ov = (level, kind = "pool", tier = 1) => V.riskOverride(level, kind, tier);
const BASE = 500_000_000n;

// ---- the level tables -------------------------------------------------------------------------------------------------------
test("tables: pools x1 / x3 / x8 / x20 with per-hour caps 0.5% / 0.6% / 0.8% / 1.0%; majors x3 at L2 and x6 at L3 (caps 0.6% / 0.8%), none below", () => {
  assert.equal(ov(0), undefined);
  assert.deepEqual([1, 2, 3].map((l) => [ov(l).fundingMult, ov(l).fundingMaxPerHour]), [[3n, 6_000_000_000n], [8n, 8_000_000_000n], [20n, 10_000_000_000n]]);
  assert.deepEqual([V.fundingParams(0, "pool"), V.fundingParams(3, "pool")], [{ mult: 1, maxPerHourPct: 0.5 }, { mult: 20, maxPerHourPct: 1 }]);
  assert.equal(ov(1, "majors", 3).fundingMult, 1n, "L1 does not exist for majors: the L0 row (x1)");
  assert.deepEqual([2, 3].map((l) => [ov(l, "majors", 3).fundingMult, ov(l, "majors", 3).fundingMaxPerHour]), [[3n, 6_000_000_000n], [6n, 8_000_000_000n]]);
});
test("fundingRate: skew rate x the level's multiplier, clamped to the level's cap; the default path is the program's rule", () => {
  const w = world(1), v = view(100), cap = E.marketOiCap(w.market, w.vault, SOL_RESERVE, T0);
  w.market.oiLong = cap / 4n; // 25% of the cap on one side
  const plain = E.fundingRate(w.market, w.vault, SOL_RESERVE, T0, 1n, undefined, undefined);
  assert.equal(plain, (BASE * (cap / 4n)) / cap);
  assert.equal(E.fundingRate(w.market, w.vault, SOL_RESERVE, T0, 1n, undefined, { fundingMult: 1n }), plain);
  for (const [lvl, m] of [[1, 3n], [2, 8n], [3, 20n]]) assert.equal(E.fundingRate(w.market, w.vault, SOL_RESERVE, T0, 1n, undefined, ov(lvl)), (BASE * m * (cap / 4n)) / cap, `level ${lvl}`);
  // the largest side as a share of the cap can be 100% at most (the cap grows to the larger side): the full-skew rate is exactly mult x 0.05%/h, L3 = the 1%/h cap
  w.market.oiLong = cap * 2n; w.market.oiShort = 0n;
  assert.equal(E.fundingRate(w.market, w.vault, SOL_RESERVE, T0, 1n, undefined, ov(3)), 10_000_000_000n);
  assert.equal(E.fundingRate(w.market, w.vault, SOL_RESERVE, T0, 1n, undefined, ov(2)), 4_000_000_000n);
  assert.equal(E.fundingRate(w.market, w.vault, SOL_RESERVE, T0, 1n, undefined, { fundingMult: 100n, fundingMaxPerHour: 10_000_000_000n }), 10_000_000_000n, "clamped at the level's cap");
  assert.equal(E.fundingRate(w.market, w.vault, SOL_RESERVE, T0, 1n, undefined, { fundingMult: 100n }), 5_000_000_000n, "without a raised cap the program's 0.5%/h holds");
  w.market.oiLong = 0n; w.market.oiShort = cap * 2n;
  assert.equal(E.fundingRate(w.market, w.vault, SOL_RESERVE, T0, 1n, undefined, ov(3)), -10_000_000_000n, "shorts pay when short-heavy");
  // accrual uses the rate: one hour at L2 = 8x one hour at L0
  const a = world(1), b = world(1); a.market.oiLong = b.market.oiLong = cap / 4n;
  E.accrueFunding(a.market, a.vault, SOL_RESERVE, T0 + 3600n, 1n, undefined, undefined); E.accrueFunding(b.market, b.vault, SOL_RESERVE, T0 + 3600n, 1n, undefined, ov(2));
  assert.equal(b.market.fundingIndex, 8n * a.market.fundingIndex);
});
test("a level only multiplies funding while it holds: back at L0 the next interval is charged at the plain rate", () => {
  const w = world(1), cap = E.marketOiCap(w.market, w.vault, SOL_RESERVE, T0);
  w.market.oiLong = cap / 4n;
  E.accrueFunding(w.market, w.vault, SOL_RESERVE, T0 + 3600n, 1n, undefined, ov(3));
  const i1 = w.market.fundingIndex;
  E.accrueFunding(w.market, w.vault, SOL_RESERVE, T0 + 7200n, 1n, undefined, undefined);
  assert.equal(w.market.fundingIndex - i1, i1 / 20n);
});

// ---- conservation -----------------------------------------------------------------------------------------------------------
test("conservation: what longs pay equals what shorts receive plus what the LP vault receives (the net skew); money is conserved through the closes", () => {
  const w = world(1), v0 = view(100, { capUsd: USD(10_000_000) }), v = { ...v0, risk: ov(3) }; // opened plain, funding accrues at L3
  const pa = pos(0, "a"), pb = pos(1, "b"), pc = pos(0, "c");
  open(w, pa, v0, 45_000, 200_000); open(w, pc, v0, 22_000, 100_000); open(w, pb, v0, 22_000, 100_000);
  const seedLp = E.lpAssets(w.vault), feesLpBefore = w.market.ledger.feesLp;
  const later = clock(10_100n, T0 + 7_200n);
  E.crankMarket(w.vault, w.market, v, later);
  const owedL = E.fundingOwed(pa, w.market.fundingIndex) + E.fundingOwed(pc, w.market.fundingIndex), owedS = E.fundingOwed(pb, w.market.fundingIndex);
  assert.ok(owedL > 0n && owedS < 0n, "longs pay, the short receives");
  const net = (w.market.fundingIndex * (w.market.oiLong - w.market.oiShort)) / 1_000_000_000_000n;
  assert.ok(owedL + owedS - net <= 2n && owedL + owedS - net >= -2n, `the vault receives the net skew: ${owedL + owedS} vs ${net}`);
  assert.equal(owedL, (w.market.fundingIndex * 300_000n * 1_000_000n) / 1_000_000_000_000n);
  const bal0 = w.vault.balance; let cash = 0n;
  for (const p of [pa, pc, pb]) { const r = E.closePosition(ctx(w, p, v, later), { acceptablePriceQ64: ACC(1 - p.side) }); cash += r.payout; }
  assert.equal(w.vault.traderCollateral, 0n);
  // LP identity with funding: assets gained = LP fees + funding the traders paid net (flat price: no PnL)
  const gained = E.lpAssets(w.vault) - seedLp, fees = w.market.ledger.feesLp - feesLpBefore;
  assert.equal(gained, fees + owedL + owedS, "LP gain = close fees' LP share + net funding");
  assert.equal(w.market.ledger.traderRealized, -(owedL + owedS));
  assert.equal(bal0 - w.vault.balance - w.vault.keeperPaid >= 0n, true);
});

// ---- exposure cap -----------------------------------------------------------------------------------------------------------
const CAP8 = { capBps: 800n, clearBps: E.LP_CAP_CLEAR_BPS };
function crowded() {
  const w = world(1, 100_000), v0 = view(100, { capUsd: USD(10_000_000) });
  const ps = [];
  [[50_000, "a"], [100_000, "b"], [150_000, "c"], [200_000, "d"]].forEach(([size, who], k) => { const p = pos(0, who); open(w, p, v0, size / 5 + 400, size, clock(10_000n + BigInt(k))); ps.push(p); });
  return { w, ps, v: view(110, { capUsd: USD(10_000_000), lpCap: CAP8 }) };
}
test("exposure cap: the LP's unrealised loss over 8% of the vault trips it; the crowded side is reduce-only for opens, the other side and every close are free", () => {
  const { w, ps, v } = crowded();
  const mark = E.quote(w.vault, w.market, v, clock()).mark;
  const ex = E.lpExposure(ps, w.market, mark);
  assert.ok(ex.lossUsd > USD(40_000) && ex.gainShort === 0n, `loss ${ex.lossUsd}`);
  assert.equal(E.checkLpCap(w.market, ps, mark, E.lpAssets(w.vault), CAP8), true);
  assert.equal(w.market.lpCapSide, 0); assert.equal(w.market.ledger.lpCapTrips, 1);
  assert.equal(err(() => open(w, pos(0, "x"), v, 100, 300)), "LpCap");
  assert.equal(err(() => open(w, ps[0], v, 100, 300)), "LpCap", "an increase on the crowded side too");
  assert.equal(E.openRoom(w.vault, w.market, v, clock(), 0, 0n).limit, "lp_cap"); assert.equal(E.openRoom(w.vault, w.market, v, clock(), 0, 0n).maxSizeUsd, 0n);
  assert.ok(E.openRoom(w.vault, w.market, v, clock(), 1, 0n).maxSizeUsd > 0n, "the other side can still open");
  assert.equal(err(() => open(w, pos(1, "s"), v, 100, 300)), null, "a short opens (it reduces the skew)");
  assert.equal(err(() => E.reducePosition(ctx(w, ps[3], v), { sizeUsd: USD(10_000), acceptablePriceQ64: 1n })), null, "reduces are never blocked");
  assert.equal(err(() => E.closePosition(ctx(w, ps[2], v), { acceptablePriceQ64: 1n })), null, "closes are never blocked");
  assert.equal(err(() => E.checkLpCap(w.market, ps, mark, E.lpAssets(w.vault), undefined)), null);
  assert.equal(w.market.lpCapSide, undefined, "no cap on the view clears a stale flag");
});
test("exposure cap: ADL steps close the most profitable crowded positions at the mark with no fee until the loss is under 80% of the limit; then the side reopens", () => {
  const { w, ps, v } = crowded();
  const mark = E.quote(w.vault, w.market, v, clock()).mark;
  E.checkLpCap(w.market, ps, mark, E.lpAssets(w.vault), CAP8);
  const lp0 = E.lpAssets(w.vault); let steps = 0;
  for (; steps < E.LP_CAP_MAX_STEPS; steps++) {
    const mk = E.quote(w.vault, w.market, v, clock()).mark, live = ps.filter((p) => p.sizeUsd > 0n);
    if (!E.checkLpCap(w.market, live, mk, E.lpAssets(w.vault), CAP8)) break;
    const ranked = E.adlRanking(live.filter((p) => p.side === w.market.lpCapSide), w.market, mk);
    const f = E.autoDeleverage(ctx(w, ranked[0], v), ranked.slice(1));
    assert.equal(f.kind, "adl"); assert.equal(f.fee, 0n); assert.equal(f.px, mk, "closed at the mark");
    if (steps === 0) assert.equal(f.adlReason, "lp_cap"); // later steps may run as the loss-budget ADL once the realised profits pass the budget (both mechanisms share the one close)
    assert.equal(ranked[0].sizeUsd, 0n);
  }
  assert.ok(steps >= 1 && steps <= 4, `steps ${steps}`);
  assert.ok(w.market.ledger.lpCapAdls >= 1 && w.market.ledger.lpCapAdls <= steps); assert.equal(w.market.ledger.adls, steps);
  const live = ps.filter((p) => p.sizeUsd > 0n), mk = E.quote(w.vault, w.market, v, clock()).mark, ex = E.lpExposure(live, w.market, mk);
  assert.ok(ex.lossUsd * 10_000n * 10_000n <= E.lpAssets(w.vault) * 800n * 8_000n, "back under 80% of the limit");
  assert.equal(w.market.lpCapSide, undefined, "cleared");
  assert.notEqual(err(() => open(w, pos(0, "y"), v, 100, 300)), "LpCap", "no longer refused by the cap (the ADL closes realised profits, so the loss budget may keep the market reduce-only: its own, separate rule)");
  assert.ok(E.lpAssets(w.vault) < lp0 + 1n, "ADL pays the traders' profit out of the LP assets (realised): the cap bounds what is still open, not what was already won");
});
test("exposure cap: ADL by the cap needs the cap tripped and a position on the crowded side; with neither the call is refused / does nothing; the budget ADL is unchanged", () => {
  const { w, ps, v } = crowded();
  assert.equal(err(() => E.autoDeleverage(ctx(w, ps[0], v), [])), "NotAdl", "not tripped, not in budget ADL");
  const mark = E.quote(w.vault, w.market, v, clock()).mark;
  E.checkLpCap(w.market, ps, mark, E.lpAssets(w.vault), CAP8);
  const s = pos(1, "s"); open(w, s, v, 500, 1_000);
  assert.equal(E.autoDeleverage(ctx(w, s, v), []), null, "a short is not on the crowded side: nothing closes");
  assert.equal(w.market.lpCapSide, 0);
});
test("exposure cap: with no lpCap on the view nothing changes (market JSON identical), the loss budget works as before and funds are untouched", () => {
  const { w, ps } = crowded(), before = E.toJson(w.market);
  const mark = E.quote(w.vault, w.market, view(110), clock()).mark;
  assert.equal(E.checkLpCap(w.market, ps, mark, E.lpAssets(w.vault), undefined), false);
  assert.equal(E.toJson(w.market), before);
  assert.ok(!("lpCapSide" in w.market) && !("lpCapAdls" in w.market.ledger) && !("lpCapTrips" in w.market.ledger));
});
test("lpCapFor: 8% at L0-L1 and 5% at L2-L3 for pools (majors 5% only at L3), configurable, 0 = off; PAPER_LP_CAP_BPS parses", () => {
  assert.deepEqual([0, 1, 2, 3].map((l) => Number(V.lpCapFor(l, "pool").capBps)), [800, 800, 500, 500]);
  assert.deepEqual([0, 1, 2, 3].map((l) => Number(V.lpCapFor(l, "majors").capBps)), [800, 800, 800, 500]);
  assert.deepEqual([0, 3].map((l) => Number(V.lpCapFor(l, "pool", { low: 300, high: 100 }).capBps)), [300, 100]);
  assert.equal(V.lpCapFor(2, "pool", { low: 800, high: 0 }), undefined);
  assert.deepEqual(parseLpCap(undefined), { low: 800, high: 500 }); assert.deepEqual(parseLpCap("600"), { low: 600, high: 600 }); assert.deepEqual(parseLpCap("600,200"), { low: 600, high: 200 });
  assert.deepEqual(parseLpCap("0"), { low: 0, high: 0 }); assert.deepEqual(parseLpCap("x,2"), { low: 800, high: 500 });
  const a = V.assessRisk({ closes: Array.from({ length: 100 }, () => 5n << 40n), ageMin: null, tier: 1 });
  assert.equal(a.level, 0); assert.equal(a.override, undefined); assert.equal(Number(a.lpCap.capBps), 800, "the cap exists at level 0 without an override");
  assert.deepEqual(V.viewWithRisk({ x: 1 }, a), { x: 1, lpCap: a.lpCap });
});

// ---- view helpers -----------------------------------------------------------------------------------------------------------
test("view: funding line and ADL note words", () => {
  assert.equal(fundingLine({ ratePerHourPct: 0.42, ratePerDayPct: 10.08, payer: "longs", mult: 8, level: 2 }, "Volatile"), "Funding: longs pay 0.42%/h (10.1%/day) — volatile ×8");
  assert.equal(fundingLine({ ratePerHourPct: -0.0125, ratePerDayPct: -0.3, payer: "shorts", mult: 1, level: 0 }, "Normal"), "Funding: shorts pay 0.013%/h (0.30%/day)");
  assert.equal(fundingLine({ ratePerHourPct: 0, ratePerDayPct: 0, payer: null, mult: 1 }), "Funding: balanced, nobody pays");
  assert.equal(fundingLine(undefined), null);
  assert.equal(adlNote("1.2345", true), "Auto-deleveraged at $1.2345 (market over its risk limit)");
  assert.match(adlNote("0.00012", false), /^Auto-deleveraged at 0\.00012 SOL \(market over its risk limit\)$/);
  assert.match(refusalWords("lp_cap"), /you can only reduce/);
});

// ---- service / API ----------------------------------------------------------------------------------------------------------
const seed = (w, mint, marks) => { for (const [ago, mark] of marks) w.svc.history.record(mint, mark, w.now() - ago * 60_000); };
const quiet = (w, mint) => { const m = []; for (let a = 30 * 60; a > 120; a -= 15) m.push([a, Q(100)]); for (let a = 120; a >= 0; a--) m.push([a, Q(100)]); seed(w, mint, m); };
async function volWorld(config = { volRisk: true }) {
  const w = await setup({ config });
  const t = w.fake.tokens.get(w.mint); t.migrated = true; t.virtualSol = 25_000_000_000n; t.virtualTokens = 64_000_000_000n;
  await w.cache.refresh([w.mint]);
  return w;
}
test("API: the market carries the funding block (rate per hour and day, payer, multiplier x8 while volatile) and the lpCap block; a position carries its funding so far", async () => {
  const w = await volWorld(), u = await w.login();
  quiet(w, w.mint); await w.svc.crank();
  const calm = (await w.call("GET", `/paper/markets/${w.mint}`)).json;
  assert.deepEqual([calm.funding.mult, calm.funding.payer, calm.funding.ratePerHourPct, calm.funding.maxPerHourPct], [1, null, 0, 0.5]);
  assert.deepEqual(calm.lpCap, { capBps: 800, side: null });
  const o = await w.order(u, long("100", "200")); assert.equal(o.status, 200, JSON.stringify(o.json));
  w.advance(10_000); await w.svc.crank();
  const calm2 = (await w.call("GET", `/paper/markets/${w.mint}`, { token: u.token })).json; // (anonymous reads are cached for 4 s of real time)
  assert.equal(calm2.funding.payer, "longs"); assert.ok(calm2.funding.ratePerHourPct > 0);
  const base = calm2.funding.ratePerHourPct;
  // a +64% hour: level 2
  w.advance(61 * 60_000);
  const r64 = []; for (let k = 0; k <= 60; k++) r64.push([60 - k, BigInt(Math.round((61 + (39 * k) / 60) * 1e6)) * (Q(1) / 1_000_000n)]);
  seed(w, w.mint, r64); w.fake.price(w.mint, Q(100), Q(100)); await w.cache.refresh([w.mint]); await w.svc.crank();
  const vol = (await w.call("GET", `/paper/markets/${w.mint}`, { token: u.token })).json;
  assert.equal(vol.risk.level, 2); assert.equal(vol.funding.mult, 8); assert.equal(vol.funding.maxPerHourPct, 0.8); assert.equal(vol.funding.level, 2);
  assert.ok(Math.abs(vol.funding.ratePerHourPct / base - 8) < 1e-6, `x8: ${vol.funding.ratePerHourPct} vs ${base}`);
  assert.ok(Math.abs(vol.funding.ratePerDayPct - vol.funding.ratePerHourPct * 24) < 1e-9);
  assert.equal(vol.lpCap.capBps, 500);
  assert.match(fundingLine(vol.funding, vol.risk.label), /^Funding: longs pay [\d.]+%\/h \([\d.]+%\/day\) — volatile ×8$/);
  const rows = (await w.call("GET", "/paper/markets", { token: u.token })).json.markets; assert.equal(rows[0].funding.mult, 8);
  await w.svc.crank();
  const pos = (await w.call("GET", "/paper/positions", { token: u.token })).json.positions[0];
  assert.ok(Number(pos.fundingOwed) > 0, "funding paid so far shows on the position");
  w.close();
});
test("API: PAPER_VOL_FUNDING=0 keeps the plain rate while volatile; PAPER_LP_CAP_BPS=0 removes the cap", async () => {
  const w = await volWorld({ volRisk: true, volFunding: false, lpCap: { low: 0, high: 0 } }), u = await w.login();
  quiet(w, w.mint); await w.svc.crank();
  assert.equal((await w.order(u, long("100", "200"))).status, 200);
  const calm = (await w.call("GET", `/paper/markets/${w.mint}`, { token: u.token })).json;
  w.advance(61 * 60_000);
  const r64 = []; for (let k = 0; k <= 60; k++) r64.push([60 - k, BigInt(Math.round((61 + (39 * k) / 60) * 1e6)) * (Q(1) / 1_000_000n)]);
  seed(w, w.mint, r64); w.fake.price(w.mint, Q(100), Q(100)); await w.cache.refresh([w.mint]); await w.svc.crank();
  const vol = (await w.call("GET", `/paper/markets/${w.mint}`, { token: u.token })).json;
  assert.equal(vol.risk.level, 2); assert.equal(vol.funding.mult, 1); assert.equal(vol.funding.ratePerHourPct, calm.funding.ratePerHourPct); assert.equal(vol.lpCap.capBps, null);
  w.close();
});
test("service: a market over its LP exposure limit goes reduce-only for the crowded side and the crank auto-deleverages at the mark; the trade log shows kind adl; closes still work", async () => {
  const w = await volWorld({ volRisk: true, lpCap: { low: 1, high: 1 } }), a = await w.login(), b = await w.login();
  quiet(w, w.mint); await w.svc.crank();
  assert.equal((await w.order(a, long("100", "200"))).status, 200); assert.equal((await w.order(b, long("100", "200"))).status, 200);
  w.fake.price(w.mint, Q(108), Q(108)); await w.cache.refresh([w.mint]);
  w.advance(5_000); await w.fake.price(w.mint, Q(108), Q(108)); await w.cache.refresh([w.mint]);
  const rep = await w.svc.crank();
  assert.ok(rep.adls >= 1, JSON.stringify(rep));
  const ta = (await w.call("GET", "/paper/trades", { token: a.token })).json.trades, tb = (await w.call("GET", "/paper/trades", { token: b.token })).json.trades;
  const adl = [...ta, ...tb].filter((t) => t.kind === "adl");
  assert.ok(adl.length >= 1); assert.equal(adl[0].fee, "0.000000"); assert.equal(adl[0].fillQ64, adl[0].markQ64, "closed at the mark");
  const d = (await w.call("GET", `/paper/markets/${w.mint}`, { token: a.token })).json;
  assert.ok(d.lpCap.side === "long" || d.lpCap.side === null);
  if (d.lpCap.side === "long") { const refused = await w.order(a, long("10", "20", { referencePriceQ64: Q(108).toString() })); assert.equal(code(refused), "lp_cap"); assert.equal(d.room.long.limit, "lp_cap"); }
  w.close();
});

// ---- backtest: the Grok-AI-like case ----------------------------------------------------------------------------------------
const grokCfg = (o = {}) => ({ ...defaultConfig(), capMult: 20, tier: 1, strategies: ["holder", "momentum"], tradersPerStrategy: 12, traderBudgetUsd: 600, leverage: 3, vaultUsdc: 100_000, ...o });
test("Grok-AI-like (deep pool 65,775 SOL, x6.2 over 7 h, 12 longs opened early): vol-funding + LP cap cut the LP's max drawdown by >= 40% (here ~80%); funding alone barely moves it; invariants hold", () => {
  const ds = grokDataset(1);
  assert.equal(ds.coins[0].reserveSol, 65_775);
  const run = (o) => runBacktest(ds, grokCfg(o)).results[0];
  const none = run({ volRisk: false }), overlay = run({ volRisk: true, volFunding: false, lpCap: { low: 0, high: 0 } }), fundOnly = run({ volRisk: true, volFunding: true, lpCap: { low: 0, high: 0 } }), on = run({ volRisk: true });
  assert.ok(Math.abs(none.peakMultiple - 6.2) < 0.1, `x${none.peakMultiple}`);
  assert.ok(overlay.lpMaxDrawdownPct > 30, `the longs opened before the pump ride it: ${overlay.lpMaxDrawdownPct}%`);
  assert.ok(on.lpMaxDrawdownPct <= overlay.lpMaxDrawdownPct * 0.6, `OFF ${overlay.lpMaxDrawdownPct}% vs ON ${on.lpMaxDrawdownPct}%`);
  assert.ok(on.lpMaxDrawdownPct <= none.lpMaxDrawdownPct * 0.6);
  assert.ok(on.lpCapTrips >= 1 && on.lpCapAdls >= 1 && on.adls >= on.lpCapAdls);
  assert.ok(on.lpPnl > overlay.lpPnl);
  assert.ok(fundOnly.fundingIncome >= overlay.fundingIncome, "funding income is at least the plain one");
  assert.equal(on.badDebt <= overlay.badDebt, true);
  for (const r of [none, overlay, fundOnly, on]) assert.deepEqual(Object.values(r.checks), [true, true, true, true]);
  const rep = renderReport([on], runBacktest(ds, grokCfg()).totals, grokCfg()).text;
  assert.match(rep, /LP net funding income .* cap tripped \d+x, \d+ ADL closes/);
});
test("backtest: the toggles are honoured (vol-risk off ignores both; vol-funding off strips the multiplier; cap 0 never trips) and funding income is reported", () => {
  const ds = grokDataset(1), off = runBacktest(ds, grokCfg({ volRisk: false })).results[0];
  assert.equal(off.lpCapTrips, 0); assert.equal(off.lpCapAdls, 0);
  const noCap = runBacktest(ds, grokCfg({ lpCap: { low: 0, high: 0 } })).results[0];
  assert.equal(noCap.lpCapTrips, 0);
  const a = runBacktest(ds, grokCfg({ volFunding: true, lpCap: { low: 0, high: 0 } })).results[0], b = runBacktest(ds, grokCfg({ volFunding: false, lpCap: { low: 0, high: 0 } })).results[0];
  assert.ok(a.fundingIncome >= b.fundingIncome);
});
test("delistNote: the trade-log line for a position settled because its market was delisted", () => {
  assert.equal(delistNote("0.00012", false, "Market delisted (pool drained): your position was settled at the last valid pool price, no fee."), "Settled at 0.00012 SOL, the last valid pool price (no fee). Market delisted (pool drained): your position was settled at the last valid pool price, no fee.");
  assert.match(delistNote("1.5", true), /^Settled at \$1\.5, the last valid pool price \(no fee\)\. The market was delisted\.$/);
});
