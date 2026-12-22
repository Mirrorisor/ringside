import test from "node:test";
import assert from "node:assert/strict";
import { initialState, reduce, openPreview, watchtowerCover, fundingHeadroom } from "../dist/zk/page/state.js";
import { coverBand, refreshProvable } from "../dist/zk/ladder-cover.js";
import { coverBand as builderCoverBand } from "../dist/zk/ladder-builder.js";
import { ladderRanges, maxStepBps } from "../dist/zk/ladder.js";
import { COPY } from "../dist/zk/page/copy.js";

const Q = 2n ** 64n;
// Pilot-like market: 10% maintenance, 25% range width among the choices, a day of funding headroom.
const market = {
  markQ64: 100n * Q, fundingIndex: 5_000n, maxLev: 5, maintBps: 1000, maxNotional: 50_000_000_000n, bandBps: 100,
  tiers: [100_000_000n, 1_000_000_000n, 10_000_000_000n], openFee: 1_000_000n, rangeWidthsBps: [1500, 2500, 4000],
  forfeitPenaltyBps: 1000, closeFee: 500_000n, rangeLifetimeSecs: 86_400, maxRatePerHour: 100_000_000n, refreshSlackSecs: 600,
};
const page = (form, m = market) => {
  let s = reduce(initialState({ ok: true }), { type: "connected", address: "Trader1" });
  s = reduce(s, { type: "keys-ready" });
  s = reduce(s, { type: "market", market: m, slot: 1_000, now: 10_000 });
  return reduce(s, { type: "form", patch: form });
};

test("watchtower cover: null with no market or a form that cannot open", () => {
  assert.equal(watchtowerCover(initialState({ ok: true })), null);
  assert.equal(watchtowerCover(page({ leverage: 1 }, { ...market, maxNotional: 0n })), null);
});

test("watchtower cover: 1x long is covered at a band bucket, and every range of that band passes the refresh check", () => {
  const s = page({ side: 0, leverage: 1, widthIndex: 1 });
  const band = watchtowerCover(s);
  assert.ok(band && [1000, 2000, 3000].includes(band), `band ${band}`);
  const o = openPreview(s);
  const Fmax = fundingHeadroom(market) + (market.maxRatePerHour * 600n) / 3600n;
  for (const r of ladderRanges(market.markQ64, o.widthBps, maxStepBps(o.widthBps), band))
    assert.ok(refreshProvable({ side: 0n, N: o.N, C: o.C, E: market.markQ64, lo: r.lo, hi: r.hi, dI: 0n, Fmax, maintBps: 1000n }));
});

test("watchtower cover: never widens as leverage rises, and the top leverage is not covered (warning shown)", () => {
  for (const side of [0, 1]) for (const widthIndex of [0, 1, 2]) {
    let last = Infinity;
    for (const leverage of [1, 1.5, 2, 2.5, 3, 4, 5]) {
      const c = watchtowerCover(page({ side, leverage, widthIndex }));
      if (c === null) continue;
      assert.ok(c <= last, `side ${side} width ${widthIndex} lev ${leverage}: ${c} after ${last}`);
      last = c;
    }
  }
  assert.equal(watchtowerCover(page({ side: 0, leverage: 5, widthIndex: 1 })), 0);
  assert.equal(watchtowerCover(page({ side: 1, leverage: 5, widthIndex: 1 })), 0);
});

test("watchtower cover: the funding slack counts against cover (more slack never widens the band)", () => {
  for (const leverage of [1, 1.5, 2, 2.5]) {
    const a = watchtowerCover(page({ side: 0, leverage, widthIndex: 1 }, { ...market, refreshSlackSecs: 0 }));
    const b = watchtowerCover(page({ side: 0, leverage, widthIndex: 1 }, { ...market, refreshSlackSecs: 86_400 }));
    assert.ok(b <= a, `lev ${leverage}: ${b} > ${a}`);
  }
});

test("coverBand: the builder re-exports the same function the page uses", () => {
  assert.equal(builderCoverBand, coverBand);
  assert.equal(coverBand({ side: 0n, N: 1n, C: 1n, E: 1n, anchor: 0n, widthBps: 2500, dI: 0n, Fmax: 0n, maintBps: 1000n }), undefined);
});

test("copy: the warning says the trader refreshes it themselves and that lower leverage helps", () => {
  assert.match(COPY.watchtowerNoCover, /refresh it yourself/);
  assert.match(COPY.watchtowerNoCover, /Lower leverage/);
});
