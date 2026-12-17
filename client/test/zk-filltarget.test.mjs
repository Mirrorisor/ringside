import test from "node:test";
import assert from "node:assert/strict";
import {
  authorityTarget, ringGraceVerdict, authorityInRangeSince, requestTime, windowEnd, isPythTarget, pythUsableQ64, pythTarget, MARK_RING_LEN,
} from "../dist/zk/filltarget.js";

const Q = 1n << 64n;
/** A ring as the program builds it: push_mark appends only a later slot. */
const ext = (initSlot = 0) => ({ initSlot, markSeq: 0, marks: Array.from({ length: MARK_RING_LEN }, () => ({ slot: 0, q64: 0n })), insLent: 0n, sweepAmount: 0n, sweepEta: 0 });
const push = (e, slot, q64) => {
  const last = e.markSeq > 0 ? e.marks[(e.markSeq - 1) % MARK_RING_LEN] : null;
  if (last && slot <= last.slot) return;
  e.marks[e.markSeq % MARK_RING_LEN] = { slot, q64: BigInt(q64) };
  e.markSeq += 1;
};
const kind = (t) => (t.kind === "price" ? ["price", t.q64] : [t.kind]);

test("the ring rule mirrors the program (the vectors of authority_open_target_is_the_first_ring_entry_after_the_request)", () => {
  const e = ext(100);
  const [req, end] = [200, 510];
  assert.deepEqual(kind(authorityTarget(e, req, end, 300)), ["wait"]);
  assert.deepEqual(kind(authorityTarget(e, req, end, 511)), ["refund"]);
  push(e, 150, 7);
  push(e, 200, 8); // the request's own slot is not after it
  assert.deepEqual(kind(authorityTarget(e, req, end, 300)), ["wait"]);
  push(e, 205, 9);
  push(e, 260, 10);
  assert.deepEqual(kind(authorityTarget(e, req, end, 300)), ["price", 9n]);
  assert.deepEqual(kind(authorityTarget(e, req, end, 9_999)), ["price", 9n], "the same later");
  const late = ext(100);
  push(late, 511, 9);
  assert.deepEqual(kind(authorityTarget(late, req, end, 600)), ["refund"]);
  late.initSlot = 201;
  assert.deepEqual(kind(authorityTarget(late, req, end, 600)), ["refund"], "legacy request");
  const w = ext(100);
  for (let i = 1; i <= 65; i++) push(w, req + i, i);
  assert.deepEqual(kind(authorityTarget(w, req, end, 300)), ["wrapped"]);
  // Wrapped, but the oldest retained entry is not after the request: the target is still there.
  const k = ext(100);
  for (let i = 0; i < 70; i++) push(k, req - 10 + i, i);
  assert.deepEqual(kind(authorityTarget(k, req, end, 300)), ["price", 11n]);
  assert.equal(windowEnd(200, { fillDelaySlots: 10, openWindowSlots: 300 }), 510);
});

test("ring_grace_verdict mirrors the program (the vectors of ring_grace_verdict_scans_every_mark_since_the_clock_started)", () => {
  const e = ext(100);
  const a = { lo: 90n, hi: 110n, rangeExpiry: 1_000, outOfRangeSince: 200, oorSinceSrc: 500 };
  push(e, 150, 100);
  push(e, 200, 80);
  push(e, 250, 120);
  assert.equal(ringGraceVerdict(e, a), "allOut");
  push(e, 260, 95);
  assert.equal(ringGraceVerdict(e, a), "inRange");
  assert.equal(authorityInRangeSince(e, a), true);
  assert.equal(authorityInRangeSince(e, { ...a, oorSinceSrc: 0 }), false, "a legacy clock has no in-range proof");
  assert.equal(ringGraceVerdict(e, { ...a, oorSinceSrc: 1_001 }), "allOut", "started by expiry");
  assert.equal(ringGraceVerdict(e, { ...a, outOfRangeSince: 99 }), "notCovered");
  for (let i = 0; i < MARK_RING_LEN; i++) push(e, 300 + i, 80);
  assert.equal(ringGraceVerdict(e, a), "notCovered");
});

test("T_req is the later of P0 and closed_ts", () => {
  assert.equal(requestTime({ closeMarkQ64: 0n, closedTs: 100 }), 100);
  assert.equal(requestTime({ closeMarkQ64: 120n, closedTs: 100 }), 120);
  assert.equal(requestTime({ closeMarkQ64: 90n, closedTs: 100 }), 100);
});

test("the Pyth chain rule and usable prices", () => {
  const u = (publishTime, prevPublishTime, conf = 100_000n) => ({ publishTime, prevPublishTime, price: 100_000_000n, conf, expo: -8 });
  assert.equal(isPythTarget(u(101, 100), 100), true);
  assert.equal(isPythTarget(u(101, 99), 100), true);
  assert.equal(isPythTarget(u(100, 99), 100), false, "published at T_req");
  assert.equal(isPythTarget(u(102, 101), 100), false, "a later update");
  assert.equal(pythUsableQ64(u(1, 0)), Q);
  assert.equal(pythUsableQ64(u(1, 0, 3_000_000n)), null, "3% confidence");
});

const hermesOf = (replies) => {
  const asked = [];
  return { asked, async getPriceUpdatesAtTimestamp(ts) { asked.push(ts); const r = replies.shift(); if (r instanceof Error) throw r; return r; } };
};
const reply = (publish, prev) => ({ binary: { data: ["AAA"] }, parsed: [{ price: { price: "100000000", conf: "100000", expo: -8, publish_time: publish }, metadata: { prev_publish_time: prev } }] });

test("pythTarget asks for T_req + 1 and returns only an update that passes the chain check", async () => {
  const ok = hermesOf([reply(1_001, 1_000)]);
  const t = await pythTarget(ok, "0xfeed", 1_000);
  assert.equal(t.kind, "update");
  assert.equal(t.update.info.publishTime, 1_001);
  assert.deepEqual(ok.asked, [1_001]);
});

test("pythTarget rejects a Hermes reply whose prev_publish_time > T_req, and never returns it", async () => {
  const h = hermesOf([reply(1_005, 1_003), reply(1_005, 1_003), reply(1_005, 1_003)]);
  assert.deepEqual(await pythTarget(h, "0xfeed", 1_000), { kind: "unavailable" });
  assert.equal(h.asked.length, 3, "retried, then gave up");
  // A retry that gets the real target is used.
  const r = hermesOf([reply(1_005, 1_003), new Error("503"), reply(1_002, 999)]);
  const t = await pythTarget(r, "0xfeed", 1_000);
  assert.equal(t.kind, "update");
  assert.equal(t.update.info.publishTime, 1_002);
  // Nothing after T_req yet: wait.
  assert.deepEqual(await pythTarget(hermesOf([reply(1_000, 999)]), "0xfeed", 1_000), { kind: "wait" });
});
