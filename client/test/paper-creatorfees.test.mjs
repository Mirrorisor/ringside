// PAPER fee accounting: the creator share (10% of fees) is reserved and never paid for a Ringside market (and reported as creatorFeesAccrued);
// an external market has no creator, so the share goes to the LP vault, only through the explicit engine option.
// Run: npx tsc --outDir dist && node --test test/paper-creatorfees.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, Q, long, newUser } from "./paper-harness.mjs";
import * as E from "../dist/paper/engine.js";

const mk = () => {
  const v = E.newVault({ balance: 1_000_000_000n });
  const m = E.createMarket({ mint: "m", curve: "c", creator: "creator", clock: { slot: 1n, ts: 1n }, anchorQ64: 1n << 64n });
  return { v, m };
};

test("engine: distributeFee books the creator share into reserved by default; the explicit option leaves it with the LPs", () => {
  const fee = 1_000_000n; // 1 USDC
  const a = mk(); E.distributeFee(a.v, a.m, fee);
  assert.equal(a.m.creatorFees + a.m.creatorFeesLocked, 100_000n);
  assert.equal(a.v.reserved, 100_000n + 100_000n + 100_000n, "protocol (half), creator, insurance");
  assert.equal(a.m.ledger.feesCreator, 100_000n); assert.equal(a.m.ledger.feesLp, 600_000n);
  const b = mk(); E.distributeFee(b.v, b.m, fee, { creatorFeesToLp: true });
  assert.equal(b.m.creatorFees + b.m.creatorFeesLocked, 0n);
  assert.equal(b.v.reserved, 200_000n, "the creator share is no longer reserved");
  assert.equal(b.m.ledger.feesCreator, 0n); assert.equal(b.m.ledger.feesLp, 700_000n);
  assert.equal(E.lpAssets(b.v) - E.lpAssets(a.v), 100_000n, "LP assets are higher by exactly the creator share");
  // everything else is identical, and `false` is the default path
  assert.equal(b.m.insurance, a.m.insurance); assert.equal(b.v.protocolFees, a.v.protocolFees); assert.equal(b.v.keeperPaid, a.v.keeperPaid);
  const c = mk(); E.distributeFee(c.v, c.m, fee, { creatorFeesToLp: false });
  assert.deepEqual(c, a);
});

test("service: Ringside markets accrue creator fees (reported, reserved); external markets give the share to LPs; the vault reconciles", async () => {
  const w = await setup();
  const ext = newUser().wallet;
  w.fake.add(ext, { symbol: "EXT", creator: "", external: { venue: "pumpswap", pool: "pool-ext", decimals: 6 } });
  await w.cache.refresh([]);
  const u = await w.login();
  const refQ = Q(100).toString();
  const trade = async (mint) => {
    const o = await w.call("POST", "/paper/orders", { token: u.token, body: { mint, ...long("100", "150") } });
    assert.equal(o.json.status, "filled", JSON.stringify(o.json));
    w.advance(5_000);
    const c = await w.call("POST", "/paper/orders", { token: u.token, body: { mint, side: "long", action: "close", referencePriceQ64: refQ, slippageBps: 100 } });
    assert.equal(c.json.status, "filled", JSON.stringify(c.json));
    w.advance(5_000);
  };
  await trade(w.mint);
  const s1 = (await w.call("GET", "/paper/stats", { token: u.token })).json;
  const r1 = s1.markets.find((m) => m.mint === w.mint);
  assert.equal(r1.fees.total, "0.900000"); // 30 bps on 150, twice
  assert.equal(r1.fees.creator, "0.090000"); assert.equal(r1.creatorFeesAccrued, "0.090000"); assert.equal(r1.creatorFeesToLp, false);
  assert.equal(s1.overall.creatorFeesAccrued, "0.090000"); assert.match(s1.overall.creatorFeesNote, /never paid out/);
  assert.equal(s1.vault.reconciliation.difference, "0.000000");
  const reserved1 = Number(s1.vault.reserved);
  await trade(ext);
  const s2 = (await w.call("GET", "/paper/stats", { token: u.token })).json;
  const r2 = s2.markets.find((m) => m.mint === ext);
  assert.ok(r2, "external market in the stats");
  assert.equal(r2.external, true); assert.equal(r2.creatorFeesToLp, true);
  assert.equal(r2.creatorFeesAccrued, "0.000000"); assert.equal(r2.fees.creator, "0.000000");
  const fee2 = Number(r2.fees.total);
  assert.ok(fee2 > 0);
  assert.equal(Number(r2.fees.lps), Number((fee2 * 0.7).toFixed(6)), "LPs keep 70%: their 60% plus the creator's 10%");
  assert.equal(s2.overall.creatorFeesAccrued, "0.090000", "unchanged: the external market adds none");
  // reserved grew by protocol-half + insurance only (20% of the external fee), not by the creator share
  assert.equal(Number((Number(s2.vault.reserved) - reserved1).toFixed(6)), Number((fee2 * 0.2).toFixed(6)));
  assert.equal(s2.vault.reconciliation.difference, "0.000000", "the vault still reconciles to the cent");
  // market responses explain it too
  const m1 = (await w.call("GET", `/paper/markets/${w.mint}`, { token: u.token })).json;
  const m2 = (await w.call("GET", `/paper/markets/${ext}`, { token: u.token })).json;
  assert.equal(m1.creatorFeesAccrued, "0.090000"); assert.equal(m1.creatorFeesToLp, false);
  assert.equal(m2.creatorFeesAccrued, "0.000000"); assert.equal(m2.creatorFeesToLp, true);
  assert.ok((await w.call("GET", "/paper/markets", { token: u.token })).json.markets.every((m) => "creatorFeesAccrued" in m));
  w.close();
});
