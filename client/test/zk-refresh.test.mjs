import test from "node:test";
import assert from "node:assert/strict";
import { needsRefresh, REFRESH_EDGE_FRACTION_BPS, REFRESH_EXPIRY_SECS } from "../dist/zk/refresh.js";

const lo = 8_500n, hi = 11_500n; // mark 10_000, half-width 1_500, quarter of it = 375
const base = { lo, hi, rangeExpiry: 1_000_000, now: 0, outOfRangeSince: 0n };

test("no refresh while the mark is central and the range is fresh", () => {
  assert.equal(needsRefresh({ ...base, mark: 10_000n }), false);
});

test("refresh when the mark is within 25% of the half-width from either edge", () => {
  assert.equal(needsRefresh({ ...base, mark: lo + 374n }), true);
  assert.equal(needsRefresh({ ...base, mark: hi - 374n }), true);
  assert.equal(needsRefresh({ ...base, mark: lo + 375n }), false, "exactly 25% away is not yet");
  assert.equal(needsRefresh({ ...base, mark: hi - 375n }), false);
});

test("refresh when the mark is outside the range or on the edge", () => {
  assert.equal(needsRefresh({ ...base, mark: lo - 1n }), true);
  assert.equal(needsRefresh({ ...base, mark: hi + 1n }), true);
  assert.equal(needsRefresh({ ...base, mark: lo }), true);
});

test("refresh when the range expires in under 2 hours", () => {
  assert.equal(REFRESH_EXPIRY_SECS, 7200);
  assert.equal(needsRefresh({ ...base, mark: 10_000n, rangeExpiry: 7199, now: 0 }), true);
  assert.equal(needsRefresh({ ...base, mark: 10_000n, rangeExpiry: 7200, now: 0 }), false);
  assert.equal(needsRefresh({ ...base, mark: 10_000n, rangeExpiry: 100, now: 200 }), true, "already expired");
});

test("refresh when the out-of-range clock has started", () => {
  assert.equal(needsRefresh({ ...base, mark: 10_000n, outOfRangeSince: 12345n }), true);
});

test("the edge fraction is the documented 25%", () => {
  assert.equal(REFRESH_EDGE_FRACTION_BPS, 2500n);
});
