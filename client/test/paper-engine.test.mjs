// Paper perps engine: parity with programs/ringside_perps/src/lib.rs (vectors from its unit tests, plus hand-computed ones).
// Pure and deterministic: no network, no clock. Run: npx tsc --outDir dist && node --test test/paper-engine.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import * as E from "../dist/paper/engine.js";
import { oiCap } from "../dist/perps/math.js";

const USD = (n) => BigInt(Math.round(n * 1e6));
const Q = (n) => BigInt(n) << 56n; // a price of n (x 2^56) so +-15% steps stay exact
const SOL_RESERVE = 3_000n * 1_000_000_000n; // 3,000 SOL behind the price
const T0 = 1_800_000_000n;
const clock = (slot = 10_000n, ts = T0) => ({ slot, ts });
const view = (twap, spot = twap, o = {}) => ({ twap, spot, solReserve: SOL_RESERVE, warming: false, ...o });
// $100 SOL, 1% cap of $300,000 = $3,000 per side; account cap $600; skew cap 25% = $750; gross side cap $6,000.
function world(o = {}) {
  const vault = E.newVault({ solUsdE6: 100_000_000n, solUsdTs: T0, ...o.vault });
  const lp = { owner: "treasury", shares: 0n };
  E.lpDeposit(vault, lp, o.seed ?? USD(100_000));
  const market = E.createMarket({ mint: "M", curve: "C", creator: "creator", clock: clock(), anchorQ64: Q(100) });
  Object.assign(market, o.market);
  return { vault, lp, market };
}
const pos = (side = 0, owner = "a") => E.emptyPosition(owner, "M", side);
const ctx = (w, p, v = view(Q(100)), c = clock(), extra = {}) => ({ vault: w.vault, market: w.market, pos: p, view: v, clock: c, ...extra });
const open = (w, p, { collateral = USD(100), size = USD(190), side = p.side, v, c, acc } = {}) =>
  E.increasePosition(ctx(w, p, v, c), { side, collateral, sizeUsd: size, acceptablePriceQ64: acc ?? (1n << 120n) * (side === 0 ? 1n : 0n) + (side === 0 ? 0n : 1n) });
const code = (fn) => { try { fn(); } catch (e) { return e.code ?? `other:${e.message}`; } return null; };

// ---- vectors from lib.rs `mod tests` ----
test("lib.rs quanto_pnl_tracks_percentage_move", () => {
  const entry = 100n << 56n;
  const long = { ...pos(0), sizeUsd: 1_000_000_000n, collateral: 500_000_000n, entryPriceQ64: entry };
  const short = { ...long, side: 1 };
  const up10 = (entry * 110n) / 100n;
  assert.equal(E.pnl(long, up10), 100_000_000n);
  assert.equal(E.pnl(short, up10), -100_000_000n);
});
test("lib.rs close_never_pays_below_zero", () => {
  const entry = 1n << 64n;
  const p = { ...pos(0), sizeUsd: 1_000_000_000n, collateral: 500_000_000n, entryPriceQ64: entry };
  const m = E.createMarket({ mint: "M", curve: "C", creator: "c", clock: clock(), anchorQ64: entry });
  assert.deepEqual(E.settleClose(p, m, entry / 10n, 3_000_000n), [0n, -500_000_000n]);
});
test("lib.rs tier0_cap_is_one_percent_of_virtual_sol", () => {
  assert.equal(oiCap({ solUsdE6: 150_000_000n, solUsdTs: T0, tier0CapBps: 100, skewCapBps: 2500 }, 30_000_000_000n, 0n, Number(T0)), 45_000_000n);
});
test("lib.rs share maths: donation attack, no-assets refusal, rounding in the vault's favour", () => {
  let total = E.sharesFor(0n, 0n, 1n);
  const donated = 1n + 1_000_000n * 1_000_000n;
  const victim = E.sharesFor(total, donated, 1_000n * 1_000_000n);
  const oneShare = E.assetsForShares(1n, donated, total) + 1n;
  total += victim;
  const after = donated + 1_000n * 1_000_000n;
  const loss = 1_000n * 1_000_000n - E.assetsForShares(victim, after, total);
  assert.ok(loss <= 2n * oneShare);
  assert.equal(code(() => E.sharesFor(5_000n, 0n, 1_000_000n)), "VaultHasNoAssets");
  assert.ok(E.sharesFor(0n, 0n, 1_000_000n) > 0n);
  const [assets, amount, ts] = [7_654_321n, 333_333n, 1_234_567n];
  const s = E.sharesFor(ts, assets, amount);
  assert.ok(E.assetsForShares(s, assets + amount, ts + s) <= amount);
  assert.ok(E.assetsForShares(1_234_567n, assets, 1_234_567n) <= assets);
});
test("lib.rs insurance_is_spent_on_net_profit_before_lps", () => {
  const v = E.newVault(); const m = E.createMarket({ mint: "M", curve: "C", creator: "c", clock: clock(), anchorQ64: 1n });
  m.insurance = 300n; v.reserved = 300n; m.traderNetPnl = 1000n;
  E.coverWithInsurance(v, m);
  assert.deepEqual([m.insurance, v.reserved, m.traderNetPnl], [0n, 0n, 700n]);
  m.insurance = 900n; v.reserved = 900n; m.traderNetPnl = 200n;
  E.coverWithInsurance(v, m);
  assert.deepEqual([m.insurance, v.reserved, m.traderNetPnl], [700n, 700n, 0n]);
  m.traderNetPnl = -50n;
  E.coverWithInsurance(v, m);
  assert.deepEqual([m.insurance, m.traderNetPnl], [700n, -50n]);
});
test("lib.rs adl_mode_sets_at_the_budget_and_clears_below_eighty_percent_of_it", () => {
  const m = E.createMarket({ mint: "M", curve: "C", creator: "c", clock: clock(), anchorQ64: 1n });
  const lp = 1_000_000_000n; // budget 0.25% = 2,500,000
  m.traderNetPnl = 2_500_001n; E.checkBudget(m, lp);
  assert.ok(m.adlMode && m.reduceOnly);
  m.traderNetPnl = 2_400_000n; E.checkBudget(m, lp); assert.ok(m.adlMode);
  m.traderNetPnl = 2_000_000n; E.checkBudget(m, lp); assert.ok(!m.adlMode && m.reduceOnly);
  E.checkBudget(m, lp / 2n); assert.ok(m.adlMode);
  E.checkBudget(m, lp * 2n); assert.ok(!m.adlMode);
});
test("lib.rs worst_of_execution_never_favours_the_trader", () => {
  assert.equal(E.executionPrice(100n, 120n, true, true), 120n);
  assert.equal(E.executionPrice(100n, 120n, true, false), 100n);
  assert.equal(E.executionPrice(100n, 120n, false, true), 100n);
  assert.equal(E.executionPrice(100n, 120n, false, false), 120n);
});
test("tier table", () => {
  assert.deepEqual([0, 1, 2].map((t) => { const p = E.tierParams(t); return [p.maxLeverage, p.maintenanceBps, p.feeBps, p.budgetBps].map(Number); }),
    [[2, 2000, 30, 25], [5, 800, 15, 100], [10, 400, 8, 300]]);
});

// ---- mark price ----
test("mark: TWAP clamped to +-15% of the anchor, anchor catches up one window at a time", () => {
  const w = world();
  const slot = 10_000n;
  assert.deepEqual(E.markPrice(w.market, view(Q(200)), slot), [(Q(100) * 11_500n) / 10_000n, true]); // anchor slot == creation: elapsed 0, band 115
  // one window later the anchor rolls to the clamped mark
  const w2 = world();
  const [m1] = E.markPrice(w2.market, view(Q(200)), slot + 750n);
  assert.equal(m1, Q(115));
  assert.equal(w2.market.bandAnchorQ64, Q(115));
  assert.equal(w2.market.bandAnchorSlot, slot + 750n);
  // 3 windows without a call: the loop applies elapsed-1 extra clamps (2 here) before the mark clamp
  const w3 = world();
  const [m3] = E.markPrice(w3.market, view(Q(1000)), slot + 3n * 750n);
  let a = Q(100); a = (a * 11_500n) / 10_000n; a = (a * 11_500n) / 10_000n; a = (a * 11_500n) / 10_000n;
  assert.equal(m3, a);
  // down side
  const [m4, c4] = E.markPrice(world().market, view(Q(1)), slot);
  assert.equal(m4, (Q(100) * 8_500n) / 10_000n); assert.ok(c4);
  // inside the band: unclamped
  assert.deepEqual(E.markPrice(world().market, view(Q(105)), slot), [Q(105), false]);
});

// ---- fees ----
test("distribute_fee: 60 LP / 10 protocol / 10 keeper / 10 creator (20 early + 80 locked) / 10 insurance, with the program's rounding", () => {
  const w = world();
  const before = E.lpAssets(w.vault);
  w.vault.balance += 10_000n; w.vault.traderCollateral += 10_000n; w.vault.traderCollateral -= 10_000n; // the fee leaves trader collateral
  E.distributeFee(w.vault, w.market, 10_000n);
  assert.equal(w.vault.protocolFees, 1_000n);
  assert.equal(w.vault.keeperPaid, 1_000n);
  assert.equal(w.market.creatorFees, 200n); assert.equal(w.market.creatorFeesLocked, 800n);
  assert.equal(w.market.insurance, 1_000n);
  assert.equal(w.vault.reserved, 1_000n + 1_000n + 1_000n);
  assert.equal(E.lpAssets(w.vault) - before, 6_000n);
  assert.equal(w.market.ledger.feesLp, 6_000n);
  // odd fee: LPs keep the rounding dust
  const w2 = world(); w2.vault.balance += 7n;
  E.distributeFee(w2.vault, w2.market, 7n); // protocol 1, keeper 0, creator 0, insurance 0
  assert.equal(w2.market.ledger.feesLp, 6n);
});

// ---- opening ----
test("open long: worst-of fill, fee from collateral, leverage, weighted entry on increase", () => {
  const w = world(); const p = pos(0);
  const v = view(Q(100), Q(104)); // spot above the mark: a long pays spot
  const r = open(w, p, { collateral: USD(100), size: USD(190), v });
  assert.equal(r.status, "filled"); assert.equal(r.kind, "open");
  assert.equal(r.px, Q(104));
  assert.equal(r.fee, USD(190) * 30n / 10_000n); // tier 0: 30 bps
  assert.equal(p.collateral, USD(100) - r.fee);
  assert.equal(p.entryPriceQ64, Q(104));
  assert.equal(w.market.oiLong, USD(190));
  // Increase at another price: entry = size / (size1/e1 + size2/e2)
  const r2 = open(w, p, { collateral: USD(50), size: USD(50), v: view(Q(110), Q(110)), c: clock(10_000n, T0) });
  assert.equal(r2.status, "filled"); assert.equal(r2.kind, "increase");
  const units = (USD(190) << 64n) / Q(104) + (USD(50) << 64n) / Q(110);
  assert.equal(p.entryPriceQ64, (USD(240) << 64n) / units);
  assert.equal(p.sizeUsd, USD(240));
});
test("open short pays the lower of mark and spot; leverage cap per tier", () => {
  const w = world(); const p = pos(1);
  const r = open(w, p, { side: 1, v: view(Q(100), Q(96)), collateral: USD(100), size: USD(150), acc: 1n });
  assert.equal(r.px, Q(96));
  // tier 0 is 2x: collateral net of fee x 2 must cover size
  const w2 = world();
  assert.equal(code(() => open(w2, pos(0), { collateral: USD(100), size: USD(199) })), "Leverage"); // 99.403 x 2 < 199
  assert.equal(code(() => open(w2, pos(0), { collateral: USD(100), size: USD(198) })), null);
  const w3 = world({ market: { tier: 2 }, vault: { tier0CapBps: 1000 } });
  assert.equal(code(() => open(w3, pos(0), { collateral: USD(100), size: USD(990) })), null); // 10x, 8 bps fee
  assert.equal(code(() => open(world({ market: { tier: 2 }, vault: { tier0CapBps: 1000 } }), pos(0), { collateral: USD(100), size: USD(1000) })), "Leverage");
});
test("acceptable price: out of bound rejects (REJECT_PRICE) and takes nothing; zero bound refused", () => {
  const w = world(); const p = pos(0);
  const bal = w.vault.balance;
  const r = E.increasePosition(ctx(w, p, view(Q(100), Q(103))), { side: 0, collateral: USD(100), sizeUsd: USD(150), acceptablePriceQ64: Q(102) });
  assert.equal(r.status, "rejected"); assert.equal(r.reason, "price");
  assert.equal(p.sizeUsd, 0n); assert.equal(w.vault.balance, bal); assert.equal(w.vault.traderCollateral, 0n);
  assert.equal(code(() => E.increasePosition(ctx(w, p), { side: 0, collateral: 1n, sizeUsd: 1n, acceptablePriceQ64: 0n })), "AcceptablePriceRequired");
  // a short's bound is a floor
  const s = E.increasePosition(ctx(w, pos(1), view(Q(100), Q(96))), { side: 1, collateral: USD(100), sizeUsd: USD(150), acceptablePriceQ64: Q(97) });
  assert.equal(s.reason, "price");
});
test("warming (graduated pool without history) refuses opens but lets positions close; a clamped mark refuses opens", () => {
  const w = world(); const p = pos(0);
  open(w, p);
  const warm = view(Q(100), Q(100), { warming: true });
  const r = open(w, pos(0, "b"), { v: warm });
  assert.equal(r.status, "rejected"); assert.equal(r.reason, "warmup");
  const c = E.closePosition(ctx(w, p, warm), { acceptablePriceQ64: 1n });
  assert.equal(c.status, "filled");
  // twap far outside the band: the mark is clamped and opens are refused (execute_order's `!clamped`)
  const w2 = world();
  assert.equal(code(() => open(w2, pos(0), { v: view(Q(200)) })), "ReduceOnly");
  assert.equal(w2.vault.traderCollateral, 0n);
});
test("curve complete at tier 0: no increases; tier 1 trades again", () => {
  const w = world();
  assert.equal(code(() => E.increasePosition(ctx(w, pos(0), view(Q(100)), clock(), { curveComplete: true }), { side: 0, collateral: USD(100), sizeUsd: USD(100), acceptablePriceQ64: 1n << 100n })), "ReduceOnly");
  const w1 = world({ market: { tier: 1 } });
  assert.equal(E.increasePosition(ctx(w1, pos(0), view(Q(100)), clock(), { curveComplete: true }), { side: 0, collateral: USD(100), sizeUsd: USD(100), acceptablePriceQ64: 1n << 100n }).status, "filled");
});
test("paused: no new risk, closes still work", () => {
  const w = world(); const p = pos(0); open(w, p);
  w.vault.paused = true;
  assert.equal(code(() => open(w, pos(0, "b"))), "Paused");
  assert.equal(E.closePosition(ctx(w, p), { acceptablePriceQ64: 1n }).status, "filled");
});

// ---- caps ----
test("OI cap (2x per side), per-account 20% of cap, skew cap 25% of cap, in the program's order", () => {
  const w = world({ market: { tier: 2 } }); // 10x so leverage never binds; cap $3,000, side $6,000, account $600, skew $750
  const go = (owner, side, size) => open(w, pos(side, owner), { collateral: size / 5n, size, side, acc: side === 0 ? undefined : 1n });
  assert.equal(code(() => go("a", 0, USD(601))), "AccountCap");
  assert.equal(go("a", 0, USD(600)).status, "filled");
  assert.equal(code(() => go("b", 0, USD(151))), "SkewCap"); // net 751 > 750
  assert.equal(go("b", 0, USD(150)).status, "filled"); // net exactly 750: allowed (<=)
  // Fill each side to the 2x cap with balanced flow: ten accounts of $600 on each side.
  const w2 = world({ market: { tier: 2 } });
  const g2 = (owner, side, size) => open(w2, pos(side, owner), { collateral: size / 5n, size, side, acc: side === 0 ? undefined : 1n });
  for (let i = 0; i < 10; i++) { g2(`l${i}`, 0, USD(600)); g2(`s${i}`, 1, USD(600)); }
  assert.equal(w2.market.oiLong, USD(6000));
  assert.equal(code(() => g2("l10", 0, USD(1))), "OiCap");
  assert.equal(code(() => g2("s10", 1, USD(1))), "OiCap");
  // An account's cap is on its whole position, not per order.
  const w3 = world({ market: { tier: 2 } });
  const p = pos(0, "a");
  open(w3, p, { collateral: USD(100), size: USD(400) });
  assert.equal(code(() => open(w3, p, { collateral: USD(50), size: USD(201) })), "AccountCap");
  assert.equal(code(() => open(w3, p, { collateral: USD(50), size: USD(200) })), null);
});
test("a stale SOL/USD price blocks opens (StaleSolPrice) but not closes", () => {
  const w = world(); const p = pos(0); open(w, p);
  const late = clock(10_000n, T0 + 121n);
  assert.equal(code(() => open(w, pos(0, "b"), { c: late })), "StaleSolPrice");
  assert.equal(E.closePosition(ctx(w, p, view(Q(100)), late), { acceptablePriceQ64: 1n }).status, "filled");
});

// ---- funding ----
test("funding: skew x 0.05%/h per full cap, accrued per second, paid by the heavy side into LP assets", () => {
  const w = world({ market: { tier: 2 } });
  const p = pos(0); open(w, p, { collateral: USD(120), size: USD(600) }); // net long 600 of cap 3000 -> 20% of base rate
  const before = E.lpAssets(w.vault);
  w.vault.solUsdTs = T0 + 3_600n; // the price feed is kept fresh (a stale one falls back to the larger side as cap)
  E.crankMarket(w.vault, w.market, view(Q(100)), clock(10_000n, T0 + 3_600n));
  assert.equal(w.market.fundingIndex, 100_000_000n); // 500_000_000 * 600/3000 per hour
  assert.equal(E.fundingOwed(p, w.market.fundingIndex), 60_000n); // 600e6 * 1e8 / 1e12
  // closing realises it: payout = collateral - funding - fee (price flat)
  const c = E.closePosition(ctx(w, p, view(Q(100)), clock(10_000n, T0 + 3_600n)), { acceptablePriceQ64: 1n });
  const collateral = USD(120) - USD(600) * 8n / 10_000n;
  assert.equal(c.realized, -60_000n);
  assert.equal(c.payout, collateral - 60_000n - USD(600) * 8n / 10_000n);
  assert.ok(E.lpAssets(w.vault) > before); // fees + funding
  // a short earns it; and the rate is capped at 0.5%/h
  const w2 = world({ market: { tier: 2, oiLong: USD(600) * 100n } });
  w2.vault.solUsdTs = T0 + 3_600n;
  E.crankMarket(w2.vault, w2.market, view(Q(100)), clock(10_000n, T0 + 3_600n));
  // The cap is raised to the larger side, so even a fully one-sided market accrues at the base rate: |skew| / max(cap, larger side) <= 1.
  assert.equal(w2.market.fundingIndex, 500_000_000n);
  const s = { ...pos(1), sizeUsd: USD(100), collateral: USD(50), entryPriceQ64: Q(100), fundingSnapshot: 0n };
  assert.equal(E.fundingOwed(s, w2.market.fundingIndex), -50_000n);
});
test("funding is realised into collateral before an increase (collateral and trader_collateral move together)", () => {
  const w = world({ market: { tier: 2 }, vault: { tier0CapBps: 1000 } });
  const p = pos(0); open(w, p, { collateral: USD(120), size: USD(600) });
  const tc0 = w.vault.traderCollateral, col0 = p.collateral;
  w.vault.solUsdTs = T0 + 3_600n;
  const r = open(w, p, { collateral: USD(10), size: USD(10) , c: clock(10_000n, T0 + 3_600n) });
  assert.equal(r.status, "filled");
  assert.equal(r.fundingRealized, 6_000n);
  const fee = USD(10) * 8n / 10_000n;
  assert.equal(p.collateral, col0 - 6_000n + USD(10) - fee);
  assert.equal(w.vault.traderCollateral, tc0 - 6_000n + USD(10) - fee);
  assert.equal(p.fundingSnapshot, w.market.fundingIndex);
});

// ---- liquidation ----
test("liquidation: equity < maintenance (20% at tier 0), at the mark, 1% reward, the rest to insurance", () => {
  const w = world(); const p = pos(0);
  open(w, p, { collateral: USD(100), size: USD(198) }); // fee 0.594 -> collateral 99.406, maintenance 39.6
  assert.equal(p.collateral, 99_406_000n);
  const later = (n) => clock(10_000n + 750n * BigInt(n), T0);
  // 10% down: healthy
  assert.equal(code(() => E.liquidate(ctx(w, p, view(Q(90)), later(10)))), "Healthy");
  assert.equal(p.sizeUsd, USD(198)); // a failed liquidation changes nothing
  // 31% down: pnl = 198 x -0.31 = -61.38, equity = 99.406 - 61.38 = 38.026 < 39.6; at 30% it is 40.006: healthy
  assert.equal(E.health(p, w.market, Q(70)).liquidatable, false);
  const h = E.health(p, w.market, Q(69));
  assert.equal(h.equity, 38_026_000n); assert.equal(h.maintenance, 39_600_000n); assert.ok(h.liquidatable);
  const liq = E.liquidate(ctx(w, p, view(Q(69)), later(10)));
  assert.equal(liq.mark, Q(69));
  assert.equal(p.sizeUsd, 0n);
  assert.equal(w.vault.keeperPaid, 1_980_000n + w.market.ledger.feesKeeper); // reward = 1% of 198
  assert.equal(w.market.ledger.liqToInsurance, 38_026_000n - 1_980_000n);
  assert.equal(w.market.ledger.liqRewards, 1_980_000n);
  assert.equal(w.market.oiLong, 0n);
  // trader_net_pnl += equity_left - collateral (negative, so insurance is not spent)
  assert.equal(w.market.traderNetPnl, 38_026_000n - 99_406_000n);
  assert.ok(w.market.insurance >= 36_046_000n);
  // exactly at maintenance is NOT liquidatable
  const w2 = world(); const p2 = pos(0); open(w2, p2, { collateral: USD(100), size: USD(198) });
  const at = { ...p2 }; at.collateral = 39_600_000n; // flat price, equity == maintenance
  assert.equal(E.health(at, w2.market, Q(100)).liquidatable, false);
  at.collateral = 39_599_999n;
  assert.equal(E.health(at, w2.market, Q(100)).liquidatable, true);
});
test("liquidation reward is capped at $500 and at the remaining equity; a deeply underwater position leaves nothing", () => {
  const w = world({ market: { tier: 2, oiCapOverride: 0n }, vault: { tier0CapBps: 1000 } });
  const p = { ...pos(0), sizeUsd: USD(100_000), collateral: USD(3_900), entryPriceQ64: Q(100) };
  w.market.oiLong = USD(100_000); w.vault.traderCollateral += p.collateral; w.vault.balance += p.collateral;
  const later = clock(10_000n + 750n * 20n, T0);
  const liq = E.liquidate(ctx(w, p, view(Q(99)), later)); // equity 3,900 - 1,000 = 2,900 < 4,000 maintenance (4% of 100k)
  assert.equal(liq.status, "filled");
  assert.equal(w.market.ledger.liqRewards, USD(500)); // 1% of 100k = 1,000 -> capped
  const w2 = world(); const p2 = { ...pos(0), sizeUsd: USD(100), collateral: USD(10), entryPriceQ64: Q(100) };
  w2.market.oiLong = USD(100); w2.vault.traderCollateral += USD(10); w2.vault.balance += USD(10);
  E.liquidate(ctx(w2, p2, view(Q(50)), later));
  assert.equal(w2.market.ledger.liqRewards, 0n); // equity went negative: reward 0, nothing to insurance
  assert.equal(w2.market.ledger.liqToInsurance, 0n);
  assert.equal(w2.market.traderNetPnl, -USD(10));
});

// ---- budget, reduce-only, ADL, insurance ----
test("a market past its loss budget goes reduce-only: opens refused, closes allowed, insurance spent on the profit", () => {
  const w = world({ seed: USD(1_000) }); // tier 0 budget 0.25% of $1,000 = $2.50
  const p = pos(0); open(w, p, { collateral: USD(100), size: USD(190) });
  const later = clock(10_750n, T0);
  const c = E.closePosition(ctx(w, p, view(Q(115)), later), { acceptablePriceQ64: 1n });
  assert.equal(c.status, "filled");
  assert.equal(c.realized, USD(28.5)); // 190 x 15%
  const fees = USD(190) * 30n / 10_000n * 2n; // open + close
  assert.equal(w.market.traderNetPnl, USD(28.5) - w.market.ledger.insuranceSpent);
  assert.ok(w.market.ledger.insuranceSpent > 0n && w.market.ledger.insuranceSpent <= fees / 10n);
  assert.ok(w.market.reduceOnly && w.market.adlMode);
  assert.equal(code(() => open(w, pos(0, "b"), { c: later, v: view(Q(115)) })), "ReduceOnly");
  assert.equal(code(() => E.liquidate(ctx(w, pos(0, "z")))), "NoPosition");
});
test("ADL takes the highest profit ratio first, at the mark with no fee, and refuses a lower-ranked target", () => {
  const w = world(); // $100k vault
  const mk = (owner, coll, size) => { const p = pos(0, owner); open(w, p, { collateral: coll, size }); return p; };
  const a = mk("a", USD(100), USD(190)), b = mk("b", USD(100), USD(100)), c = mk("c", USD(100), USD(150));
  const later = clock(10_750n, T0), v = view(Q(110));
  const { mark } = E.crankMarket(w.vault, w.market, v, later);
  assert.equal(mark, Q(110));
  assert.deepEqual(E.adlRanking([b, c, a], w.market, mark).map((p) => p.owner), ["a", "c", "b"]);
  assert.equal(code(() => E.autoDeleverage(ctx(w, a, v, later))), "NotAdl");
  w.market.traderNetPnl = USD(1_000); E.checkBudget(w.market, E.lpAssets(w.vault)); // over the $250 budget
  assert.ok(w.market.adlMode);
  assert.equal(code(() => E.autoDeleverage(ctx(w, b, v, later), [a, c])), "AdlWrongTarget");
  const bal = w.vault.balance;
  const f = E.autoDeleverage(ctx(w, a, v, later), [b, c]);
  assert.equal(f.kind, "adl"); assert.equal(f.fee, 0n); assert.equal(f.px, Q(110));
  assert.equal(f.realized, USD(19)); // 190 x 10%
  assert.equal(bal - w.vault.balance, f.payout);
  assert.equal(w.market.ledger.adls, 1);
  // not in ADL after recovery: a call re-checks the budget and closes nothing
  w.market.traderNetPnl = 0n;
  assert.equal(E.autoDeleverage(ctx(w, c, v, later), [b]), null);
  assert.ok(!w.market.adlMode && w.market.reduceOnly);
  // a losing position is not a target
  w.market.traderNetPnl = USD(1_000); E.checkBudget(w.market, E.lpAssets(w.vault));
  assert.equal(code(() => E.autoDeleverage(ctx(w, b, view(Q(95)), later))), "NotProfitable");
});
test("settlements floor trader losses at the collateral; the excess is bad debt for LPs", () => {
  const w = world({ market: { tier: 2 }, vault: { tier0CapBps: 1000 } });
  const p = pos(0); open(w, p, { collateral: USD(100), size: USD(900) });
  const lp0 = E.lpAssets(w.vault);
  const c = E.closePosition(ctx(w, p, view(Q(50)), clock(10_000n + 750n * 20n, T0)), { acceptablePriceQ64: 1n });
  assert.equal(c.payout, 0n);
  assert.equal(c.realized, -(USD(100) - USD(900) * 8n / 10_000n)); // the whole collateral, no more
  assert.equal(w.market.ledger.badDebt, USD(450) - (USD(100) - USD(900) * 8n / 10_000n));
  assert.ok(E.lpAssets(w.vault) > lp0 - USD(450)); // LPs lost less than the raw loss: the collateral was theirs
});
test("partial reduce (paper extension): pro-rata PnL, fee and OI; closing the rest empties the position", () => {
  const w = world({ market: { tier: 2 } });
  const p = pos(0); open(w, p, { collateral: USD(100), size: USD(400) });
  const col = p.collateral;
  const r = E.reducePosition(ctx(w, p, view(Q(110)), clock(10_750n, T0)), { sizeUsd: USD(100), acceptablePriceQ64: 1n });
  assert.equal(r.kind, "reduce"); assert.equal(r.realized, USD(10));
  assert.equal(p.sizeUsd, USD(300)); assert.equal(w.market.oiLong, USD(300));
  assert.equal(r.collateralReleased, col / 4n);
  assert.equal(r.payout, col / 4n + USD(10) - USD(100) * 8n / 10_000n);
  const r2 = E.reducePosition(ctx(w, p, view(Q(110)), clock(10_750n, T0)), { sizeUsd: USD(300), acceptablePriceQ64: 1n });
  assert.equal(r2.kind, "close"); assert.equal(p.sizeUsd, 0n);
});

// ---- LP ----
test("LP shares: virtual offsets, deposits at the current price, refusal with no assets", () => {
  const v = E.newVault(); const lp = { owner: "x", shares: 0n };
  assert.equal(E.lpDeposit(v, lp, 5n), 5_000n); // first deposit: amount x 1000 / 1
  assert.equal(v.balance, 5n);
  // a gain lifts the price: the next deposit mints fewer shares per USDC
  v.balance += 5n; // assets 10, shares 5000
  const s = E.lpDeposit(v, { owner: "y", shares: 0n }, 10n);
  assert.equal(s, (10n * 6_000n) / 11n);
  const v2 = E.newVault({ totalShares: 5_000n });
  assert.equal(code(() => E.lpDeposit(v2, { owner: "z", shares: 0n }, 1_000_000n)), "VaultHasNoAssets");
  v2.paused = true;
  assert.equal(code(() => E.lpDeposit(v2, { owner: "z", shares: 0n }, 1n)), "Paused");
});
test("withdrawal: 24 h delay, 24 h window, lower-of pricing, cooldown after cancel or expiry", () => {
  const v = E.newVault(); const lp = { owner: "x", shares: 0n }; const req = E.newWithdrawal("x");
  E.lpDeposit(v, lp, USD(1_000));
  const t = 2_000_000_000n, H = 3_600n;
  E.requestWithdrawal(v, lp, req, t, lp.shares / 2n);
  assert.equal(req.unlockTs, t + 24n * H);
  assert.equal(E.withdrawalStatus(req, t + 24n * H - 1n), "locked");
  assert.equal(code(() => E.completeWithdrawal(v, req, t + 24n * H - 1n)), "WithdrawalLocked");
  // price UP after the request: paid at the request price (the gain stays with remaining LPs)
  v.balance += USD(1_000);
  const atRequest = E.assetsForShares(req.shares, req.requestAssets, req.requestTotalShares);
  assert.equal(E.completeWithdrawal(structuredClone(v), req, t + 24n * H), atRequest);
  assert.ok(atRequest < E.assetsForShares(req.shares, E.lpAssets(v), v.totalShares));
  // price DOWN: the leaver bears it
  v.balance -= USD(1_500);
  const now = E.assetsForShares(req.shares, E.lpAssets(v), v.totalShares);
  assert.ok(now < atRequest);
  const v3 = structuredClone(v);
  assert.equal(E.completeWithdrawal(v3, req, t + 48n * H), now); // last second of the window
  assert.equal(v3.totalShares, v.totalShares - req.shares);
  assert.equal(code(() => E.completeWithdrawal(structuredClone(v), req, t + 48n * H + 1n)), "WithdrawalExpired");
  assert.equal(E.withdrawalStatus(req, t + 48n * H + 1n), "expired");
  // expired and unclaimed: re-requesting needs the cooldown after expiry
  assert.equal(code(() => E.requestWithdrawal(v, lp, req, t + 48n * H + 1n, 1n)), "WithdrawalCooldown");
  assert.equal(code(() => E.requestWithdrawal(v, lp, req, t + 72n * H - 1n, 1n)), "WithdrawalCooldown");
  E.requestWithdrawal(v, lp, req, t + 72n * H, 1n); // adds to the open request and restarts the delay and recorded price
  assert.equal(req.unlockTs, t + 96n * H);
  // cancel -> cooldown
  const c0 = lp.shares; E.cancelWithdrawal(lp, req, t + 73n * H);
  assert.equal(req.shares, 0n); assert.ok(lp.shares > c0);
  assert.equal(code(() => E.requestWithdrawal(v, lp, req, t + 73n * H + 1n, 1n)), "WithdrawalCooldown");
  assert.equal(code(() => E.requestWithdrawal(v, lp, req, t + 97n * H - 1n, 1n)), "WithdrawalCooldown");
  E.requestWithdrawal(v, lp, req, t + 97n * H, 1n);
  assert.equal(req.shares, 1n);
  assert.equal(code(() => E.requestWithdrawal(v, lp, req, t + 97n * H, lp.shares + 1n)), "ZeroAmount");
});

// ---- scenario: pump then rug ----
test("pump then rug: the vault's PnL splits exactly into fees and trader P&L, and paper money is conserved", () => {
  const w = world({ market: { tier: 1 }, vault: { tier0CapBps: 1000 } }); // cap 10%: $30k per side, skew $7,500, tier 1 budget 1%
  const cash = new Map(); const start = USD(10_000);
  for (const o of ["l1", "l2", "l3", "s1", "late"]) cash.set(o, start);
  const total = () => [...cash.values()].reduce((a, b) => a + b, 0n) + w.vault.balance + w.vault.keeperPaid;
  const lp0 = E.lpAssets(w.vault);
  const book = [];
  let slot = 10_000n, ts = T0, price = Q(100);
  const step = (windows, p) => { slot += 750n * BigInt(windows); ts += 300n * BigInt(windows); price = p; return { v: view(p), c: clock(slot, ts) }; };
  const trade = (owner, side, collateral, size, now) => {
    const p = book.find((x) => x.owner === owner && x.side === side) ?? (book.push(pos(side, owner)), book.at(-1));
    const r = E.increasePosition(ctx(w, p, now.v, now.c), { side, collateral, sizeUsd: size, acceptablePriceQ64: side === 0 ? 1n << 120n : 1n });
    if (r.status === "filled") cash.set(owner, cash.get(owner) - collateral);
    return r;
  };
  const settle = (owner, r) => { if (r.status === "filled") cash.set(owner, cash.get(owner) + r.payout); return r; };
  let now = { v: view(Q(100)), c: clock(slot, ts) };
  const m0 = total(); // the vault's seed came from outside (the treasury); trader cash is tracked from here
  for (const o of ["l1", "l2", "l3"]) assert.equal(trade(o, 0, USD(1_250), USD(2_500), now).status, "filled");
  assert.equal(trade("s1", 1, USD(510), USD(2_500), now).status, "filled");
  // PUMP: +15% per window for three windows; the band lets the mark follow
  for (let i = 0; i < 3; i++) { now = step(1, (price * 11_500n) / 10_000n); E.crankMarket(w.vault, w.market, now.v, now.c); }
  const top = E.crankMarket(w.vault, w.market, now.v, now.c).mark;
  assert.ok(top > Q(150));
  // the short is under water and gets liquidated; the winners take profit until the budget trips
  const s1 = book.find((p) => p.owner === "s1");
  assert.ok(E.health(s1, w.market, top).liquidatable);
  E.liquidate(ctx(w, s1, now.v, now.c));
  const l1 = book.find((p) => p.owner === "l1"), l2 = book.find((p) => p.owner === "l2"), l3 = book.find((p) => p.owner === "l3");
  settle("l1", E.closePosition(ctx(w, l1, now.v, now.c), { acceptablePriceQ64: 1n }));
  settle("l2", E.closePosition(ctx(w, l2, now.v, now.c), { acceptablePriceQ64: 1n }));
  assert.ok(w.market.reduceOnly && w.market.adlMode, "budget tripped");
  // late buyers cannot open (reduce-only); l3 is deleveraged
  assert.equal(code(() => trade("late", 0, USD(500), USD(900), now)), "ReduceOnly");
  const rank = E.adlRanking(book, w.market, top);
  assert.equal(rank[0].owner, "l3");
  const adl = E.autoDeleverage(ctx(w, l3, now.v, now.c), rank.slice(1));
  if (adl) settle("l3", adl);
  // RUG: price collapses; nobody is long any more, so the vault is flat. Open interest is zero.
  now = step(12, Q(1));
  E.crankMarket(w.vault, w.market, now.v, now.c);
  assert.equal(w.market.oiLong + w.market.oiShort, 0n);
  // Identity: change in LP assets == fees to LPs + funding on increases - trader realised P&L + insurance spent
  const L = w.market.ledger;
  const delta = E.lpAssets(w.vault) - lp0;
  assert.equal(delta, L.feesLp + L.fundingOnIncrease - L.traderRealized + L.insuranceSpent);
  // Traders collectively won on the pump (LPs paid), and fees are positive
  assert.ok(L.traderRealized > 0n, "traders net up");
  assert.ok(L.feesLp > 0n);
  assert.equal(L.liquidations, 1);
  // Conservation of paper money (trader cash + vault balance + keepers)
  assert.equal(total(), m0);
  // The vault's accounting is internally consistent
  assert.equal(w.vault.traderCollateral, 0n);
  assert.equal(w.vault.reserved, w.vault.protocolFees + w.market.creatorFees + w.market.creatorFeesLocked + w.market.insurance);
});
test("rug against longs: longs liquidated, LPs and insurance profit, identity holds", () => {
  const w = world({ market: { tier: 2 }, vault: { tier0CapBps: 1000 } });
  const lp0 = E.lpAssets(w.vault);
  const longs = ["a", "b", "c"].map((o) => { const p = pos(0, o); open(w, p, { collateral: USD(500), size: USD(2_500) }); return p; });
  // dump: price to ~zero over many windows; liquidate each at the mark
  const c = clock(10_000n + 750n * 40n, T0), v = view(Q(1));
  for (const p of longs) assert.equal(E.liquidate(ctx(w, p, v, c)).kind, "liquidation");
  const L = w.market.ledger;
  assert.equal(L.liquidations, 3);
  assert.equal(E.lpAssets(w.vault) - lp0, L.feesLp + L.fundingOnIncrease - L.traderRealized + L.insuranceSpent);
  assert.ok(E.lpAssets(w.vault) > lp0, "LPs end up ahead: they keep the liquidated collateral");
  assert.equal(w.market.traderNetPnl <= 0n, true);
});

test("atomic: a failed order leaves vault, market and position untouched", () => {
  const w = world(); const p = pos(0);
  const snap = JSON.stringify([w.vault, w.market, p], (_k, x) => (typeof x === "bigint" ? `${x}` : x));
  assert.equal(code(() => open(w, p, { collateral: USD(100), size: USD(500) })), "Leverage");
  assert.equal(JSON.stringify([w.vault, w.market, p], (_k, x) => (typeof x === "bigint" ? `${x}` : x)), snap);
});
test("JSON round trip keeps bigints", () => {
  const w = world();
  const back = E.fromJson(E.toJson(w.market));
  assert.deepEqual(back, w.market);
});

// ---- room left (openRoom) and the devnet cap multiplier ----
const LIMIT_CODE = { oi: "OiCap", account: "AccountCap", skew: "SkewCap" };
/** The reported room is exactly where the engine's refusals start: room succeeds, room+1 is refused with the reported limit. */
function checkRoom(w, owner, side, expectLimit, expectMax, capMult = 1n) {
  const p0 = w.pos ?? pos(side, owner);
  const room = E.openRoom(w.vault, w.market, view(Q(100)), clock(), side, p0.sizeUsd, { capMult });
  assert.equal(room.limit, expectLimit);
  assert.equal(room.maxSizeUsd, expectMax);
  const go = (ww, size) => E.increasePosition(ctx(ww, structuredClone(p0), view(Q(100)), clock(), { capMult }), { side, collateral: size / 5n + 1n, sizeUsd: size, acceptablePriceQ64: side === 0 ? 1n << 120n : 1n });
  assert.equal(go(structuredClone(w), room.maxSizeUsd).status, "filled");
  assert.equal(code(() => go(structuredClone(w), room.maxSizeUsd + 1n)), LIMIT_CODE[expectLimit]);
}
test("openRoom: account share binds on an empty market; also for an existing position (whole position counts)", () => {
  const w = world({ market: { tier: 2 } }); // cap 3000: account 600, skew 750, side 6000
  checkRoom(w, "a", 0, "account", USD(600));
  checkRoom(w, "a", 1, "account", USD(600));
  const p = pos(0, "a");
  open(w, p, { collateral: USD(100), size: USD(400) });
  checkRoom({ ...w, pos: p }, "a", 0, "account", USD(200));
});
test("openRoom: skew binds once the book leans, and widens for the other side", () => {
  const w = world({ market: { tier: 2 } });
  open(w, pos(0, "a"), { collateral: USD(120), size: USD(600) });
  checkRoom(w, "b", 0, "skew", USD(150)); // net 600 of 750
  checkRoom(w, "b", 1, "account", USD(600)); // shorting reduces the skew: skew room 1350, account 600
  open(w, pos(1, "s"), { collateral: USD(10), size: USD(50) }); // net 550
  checkRoom(w, "b", 0, "skew", USD(200));
  // already beyond the skew cap (a mark-only change cannot do it, but a lower cap can): no room on the heavy side
  w.vault.skewCapBps = 1000; // skew cap 10% of 3000 = 300 < net 550
  assert.equal(E.openRoom(w.vault, w.market, view(Q(100)), clock(), 0, 0n).maxSizeUsd, 0n);
});
test("openRoom: market OI cap binds near the 2x side cap (ties report the first check, OiCap)", () => {
  const w = world({ market: { tier: 2 } });
  for (let i = 0; i < 9; i++) { open(w, pos(0, `l${i}`), { collateral: USD(120), size: USD(600) }); open(w, pos(1, `s${i}`), { collateral: USD(120), size: USD(600), acc: 1n }); }
  open(w, pos(0, "l9"), { collateral: USD(60), size: USD(300) }); open(w, pos(1, "s9"), { collateral: USD(60), size: USD(300), acc: 1n });
  assert.equal(w.market.oiLong, USD(5700));
  checkRoom(w, "c", 0, "oi", USD(300));
  checkRoom(w, "c", 1, "oi", USD(300));
});
test("openRoom: 0 when paused, reduce-only, warming, clamped or without a SOL price", () => {
  const room = (w, v = view(Q(100)), c = clock()) => E.openRoom(w.vault, w.market, v, c, 0, 0n);
  const w = world({ market: { tier: 2 } });
  assert.deepEqual(room(w), { maxSizeUsd: USD(600), limit: "account" });
  const pw = world({ market: { tier: 2 } }); pw.vault.paused = true;
  assert.deepEqual(room(pw), { maxSizeUsd: 0n, limit: "paused" });
  assert.deepEqual(room(world({ market: { tier: 2, reduceOnly: true } })), { maxSizeUsd: 0n, limit: "reduce_only" });
  assert.deepEqual(room(w, view(Q(100), Q(100), { warming: true })), { maxSizeUsd: 0n, limit: "warming" });
  assert.deepEqual(room(w, view(Q(100)), clock(10_000n, T0 + 100_000n)), { maxSizeUsd: 0n, limit: "price" });
  assert.equal(E.openRoom(w.vault, w.market, view(Q(100)), clock(), 0, 0n, { curveComplete: true }).limit, "account"); // tier >= 1 ignores curve-complete
  const t0 = world();
  assert.equal(E.openRoom(t0.vault, t0.market, view(Q(100)), clock(), 0, 0n, { curveComplete: true }).limit, "reduce_only");
});
test("PAPER_CAP_MULT: capMult scales the OI cap, room and refusals (engine default 1 is the program's rule)", () => {
  const w = world({ market: { tier: 2 } });
  assert.equal(E.marketOiCap(w.market, w.vault, SOL_RESERVE, T0), USD(3000));
  assert.equal(E.marketOiCap(w.market, w.vault, SOL_RESERVE, T0, 10n), USD(30_000));
  assert.equal(E.quote(w.vault, w.market, view(Q(100)), clock(), 10n).cap, USD(30_000));
  assert.equal(E.quote(w.vault, w.market, view(Q(100)), clock()).accountCap, USD(600));
  checkRoom(w, "a", 0, "account", USD(6000), 10n);
  assert.equal(code(() => open(w, pos(0, "a"), { collateral: USD(200), size: USD(601) })), "AccountCap"); // without the multiplier
});
