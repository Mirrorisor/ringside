// A fixed engine scenario with NO volatility overlay, returning a digest of every state and result. test/paper-volrisk.test.mjs pins the digest
// that the engine before the overlay produced (computed from commit 3b22bd0), so "the default path is byte-identical" is checked, not assumed.
import { createHash } from "node:crypto";

const USD = (n) => BigInt(Math.round(n * 1e6));
const Q = (n) => BigInt(n) << 56n;
const T0 = 1_800_000_000n;

export function runScenario(E, extraView = {}) {
  const out = [];
  const log = (k, v) => out.push(k + ":" + E.toJson(v));
  const vault = E.newVault({ solUsdE6: 100_000_000n, solUsdTs: T0 });
  const lp = { owner: "treasury", shares: 0n };
  E.lpDeposit(vault, lp, USD(100_000));
  for (const tier of [0, 1, 2, 3]) {
    const market = E.createMarket({ mint: "M" + tier, curve: "C", creator: tier === 3 ? "" : "creator", clock: { slot: 10_000n, ts: T0 }, anchorQ64: Q(100) });
    market.tier = tier;
    const view = (px, o = {}) => ({ twap: Q(px), spot: Q(px), solReserve: 3_000n * 1_000_000_000n, warming: false, ...(tier === 3 ? { capUsd: USD(50_000), maxLeverage: 20n } : {}), ...extraView, ...o });
    const clk = (n) => ({ slot: 10_000n + BigInt(n) * 750n, ts: T0 + BigInt(n) * 10n });
    const a = E.emptyPosition("a", "M" + tier, 0), b = E.emptyPosition("b", "M" + tier, 1), c = E.emptyPosition("c", "M" + tier, 0);
    const ctx = (p, v, n) => ({ vault, market, pos: p, view: v, clock: clk(n), capMult: 2n });
    const run = (name, fn) => { try { log(name, fn()); } catch (e) { log(name, { error: e.code ?? String(e.message) }); } };
    const lev = BigInt(Number(E.effectiveMaxLeverage(tier, view(100))));
    run("openA", () => E.increasePosition(ctx(a, view(100), 1), { side: 0, collateral: USD(200), sizeUsd: (USD(200) * lev * 95n) / 100n, acceptablePriceQ64: 1n << 120n }));
    run("openB", () => E.increasePosition(ctx(b, view(100), 1), { side: 1, collateral: USD(150), sizeUsd: (USD(150) * lev * 95n) / 100n, acceptablePriceQ64: 1n }));
    run("tooBig", () => E.increasePosition(ctx(c, view(100), 1), { side: 0, collateral: USD(900), sizeUsd: (USD(900) * lev * 95n) / 100n, acceptablePriceQ64: 1n << 120n }));
    run("overLev", () => E.increasePosition(ctx(c, view(100), 1), { side: 0, collateral: USD(10), sizeUsd: USD(10) * (lev + 1n), acceptablePriceQ64: 1n << 120n }));
    run("incrA", () => E.increasePosition(ctx(a, view(104), 2), { side: 0, collateral: USD(20), sizeUsd: USD(20), acceptablePriceQ64: 1n << 120n }));
    log("quote", E.quote(vault, market, view(104), clk(2), 2n));
    log("room", E.openRoom(vault, market, view(104), clk(2), 0, a.sizeUsd, { capMult: 2n }));
    log("liqPx", [E.liquidationPriceQ64(a, market), E.liquidationPriceQ64(b, market), E.health(a, market, Q(96)), E.health(b, market, Q(104))]);
    run("reduceA", () => E.reducePosition(ctx(a, view(106), 3), { sizeUsd: a.sizeUsd / 4n, acceptablePriceQ64: 1n }));
    run("liqB", () => E.liquidate(ctx(b, view(114), 4)));
    run("closeA", () => E.closePosition(ctx(a, view(110), 5), { acceptablePriceQ64: 1n }));
    // budget / ADL: push net trader PnL over the budget, then recover
    market.traderNetPnl = (E.marketBudget(market, E.lpAssets(vault)) * 7n) / 10n; market.adlMode = true;
    E.checkBudget(market, E.lpAssets(vault));
    log("adl70", [market.adlMode, market.reduceOnly]);
    market.traderNetPnl = (E.marketBudget(market, E.lpAssets(vault)) * 9n) / 10n; market.adlMode = true;
    E.checkBudget(market, E.lpAssets(vault));
    log("adl90", [market.adlMode, market.reduceOnly]);
    log("market", market);
  }
  log("vault", vault);
  return createHash("sha256").update(out.join("\n")).digest("hex");
}
