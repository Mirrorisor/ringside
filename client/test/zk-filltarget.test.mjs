import test from "node:test";
import assert from "node:assert/strict";
import {
  authorityTarget, authorityCloseTarget, ringGraceVerdict, authorityInRangeSince, requestTime, closeRequestedByProgram, closeReliefApplies, LATE_CLOSE_FLAG, windowEnd, isPythTarget, pythUsableQ64, pythTarget, pythInRangeEvidence, MARK_RING_LEN,
} from "../dist/zk/filltarget.js";
import { bindToBinary, runThenClose } from "../dist/zk/pythpush.js";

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
const reply = (publish, prev, id = "0xfeed") => ({ binary: { data: ["AAA"] }, parsed: [{ id, price: { price: "100000000", conf: "100000", expo: -8, publish_time: publish }, metadata: { prev_publish_time: prev } }] });
const noSleep = { sleep: async () => {} };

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
  const t = await pythTarget(r, "0xfeed", 1_000, 3, noSleep);
  assert.equal(t.kind, "update");
  assert.equal(t.update.info.publishTime, 1_002);
  // Nothing after T_req yet: wait.
  assert.deepEqual(await pythTarget(hermesOf([reply(1_000, 999)]), "0xfeed", 1_000), { kind: "wait" });
});

test("pythTarget: Hermes errors are 'error' (nothing concluded), never 'unavailable'; a reply for another feed is an error", async () => {
  assert.deepEqual(await pythTarget(hermesOf([new Error("429"), new Error("503"), new Error("503")]), "0xfeed", 1_000, 3, noSleep), { kind: "error" });
  assert.deepEqual(await pythTarget(hermesOf([reply(1_001, 1_000, "0xbeef"), reply(1_001, 1_000, "0xbeef"), reply(1_001, 1_000, "0xbeef")]), "0xfeed", 1_000, 3, noSleep), { kind: "error" }, "another feed proves nothing");
  // Only an answered history without the update after T_req is "unavailable".
  assert.deepEqual(await pythTarget(hermesOf([new Error("503"), reply(1_005, 1_003), new Error("503")]), "0xfeed", 1_000, 3, noSleep), { kind: "unavailable" });
});

test("evidence scan: a Hermes failure stops the scan at the failed second, which the next scan asks again", async () => {
  const clock = { outOfRangeSince: 9_900, oorSinceSrc: 1_000, lo: Q, hi: 2n * Q, rangeExpiry: 9_999_999 };
  const out = (ts) => ({ binary: { data: ["AAA"] }, parsed: [{ id: "feed", price: { price: "50000000", conf: "1000", expo: -8, publish_time: ts }, metadata: { prev_publish_time: ts - 1 } }] });
  const inr = (ts) => ({ ...out(ts), parsed: [{ ...out(ts).parsed[0], price: { price: "150000000", conf: "1000", expo: -8, publish_time: ts } }] });
  let down = true;
  const asked = [];
  const hermes = { async getPriceUpdatesAtTimestamp(ts) { asked.push(ts); if (ts === 1_003 && down) throw new Error("503"); return ts === 1_003 ? inr(ts) : out(ts); } };
  const r1 = await pythInRangeEvidence(hermes, "0xfeed", clock, 1_001, 1_010, noSleep);
  assert.deepEqual([r1.update, r1.next, r1.complete, r1.failed], [null, 1_003, false, true], "the in-range second was never skipped");
  assert.equal(asked.filter((x) => x === 1_003).length, 3, "retried with backoff first");
  down = false;
  const r2 = await pythInRangeEvidence(hermes, "0xfeed", clock, r1.next, 1_010, noSleep);
  assert.equal(r2.update?.info.publishTime, 1_003);
  // A scan that reaches the end with every second answered is complete (only then may a keeper forfeit).
  const all = { async getPriceUpdatesAtTimestamp(ts) { return out(ts); } };
  const r3 = await pythInRangeEvidence(all, "0xfeed", clock, 1_004, 1_010, noSleep);
  assert.deepEqual([r3.update, r3.complete], [null, true]);
  const r4 = await pythInRangeEvidence(all, "0xfeed", clock, 1_004, 1_010, { ...noSleep, maxQueries: 2 });
  assert.deepEqual([r4.complete, r4.next], [false, 1_006], "a capped scan is not complete");
});

/** An accumulator update (PNAU wire format) with one price feed message, as Hermes returns it in `binary`. */
function pnau(feedHex, price, conf, expo, publish, prev) {
  const msg = Buffer.alloc(1 + 32 + 8 + 8 + 4 + 8 + 8 + 8 + 8);
  let o = 0;
  msg.writeUInt8(0, o); o += 1;
  Buffer.from(feedHex, "hex").copy(msg, o); o += 32;
  msg.writeBigInt64BE(price, o); o += 8;
  msg.writeBigUInt64BE(conf, o); o += 8;
  msg.writeInt32BE(expo, o); o += 4;
  msg.writeBigInt64BE(BigInt(publish), o); o += 8;
  msg.writeBigInt64BE(BigInt(prev), o); o += 8;
  msg.writeBigInt64BE(price, o); o += 8;
  msg.writeBigUInt64BE(conf, o);
  const vaa = Buffer.from([1, 2, 3, 4]);
  const head = Buffer.from([0x50, 0x4e, 0x41, 0x55, 1, 0, 0, 0]);
  const vlen = Buffer.alloc(2); vlen.writeUInt16BE(vaa.length);
  const mlen = Buffer.alloc(2); mlen.writeUInt16BE(msg.length);
  return Buffer.concat([head, vlen, vaa, Buffer.from([1]), mlen, msg, Buffer.from([0])]).toString("base64");
}

test("the keeper decides on the signed binary it posts: parsed is rebuilt from it, and a binary for another feed is refused", () => {
  const feed = "ef".repeat(32);
  const b64 = pnau(feed, 15_000_000_000n, 1_000_000n, -8, 1_001, 1_000);
  // Hermes' parsed JSON says something else; the binary wins.
  const lying = { binary: { data: [b64] }, parsed: [{ id: feed, price: { price: "1", conf: "0", expo: -8, publish_time: 5_000 }, metadata: { prev_publish_time: 999 } }] };
  const r = bindToBinary(lying, `0x${feed}`);
  assert.deepEqual(r.parsed, [{ id: feed, price: { price: "15000000000", conf: "1000000", expo: -8, publish_time: 1_001 }, metadata: { prev_publish_time: 1_000 } }]);
  assert.equal(r.binary.data[0], b64);
  assert.throws(() => bindToBinary(lying, `0x${"aa".repeat(32)}`), /no price message for the feed/);
  assert.throws(() => bindToBinary({ binary: { data: ["AAAA"] } }, feed));
});

test("posted Pyth accounts are closed when the post or its consumer fails, and the failure still surfaces", async () => {
  const closed = [];
  const logs = [];
  await assert.rejects(runThenClose(async () => { throw new Error("NotInRange"); }, [async () => closed.push("vaa"), async () => { throw new Error("gone"); }, async () => closed.push("update")], (m) => logs.push(m)), /NotInRange/);
  assert.deepEqual(closed, ["vaa", "update"], "every close is tried, each on its own");
  assert.equal(logs.length, 1);
  await runThenClose(async () => {}, [async () => closed.push("again")]);
  assert.deepEqual(closed, ["vaa", "update", "again"]);
});

// ---- Deterministic close fills ---------------------------------------------------------------------------------------------------
test("authorityCloseTarget: the first ring entry after the close request; wait before one; current-mark fallback when the ring cannot show it", () => {
  const e = ext(100);
  push(e, 100, 5n * Q); push(e, 110, 6n * Q); push(e, 120, 7n * Q);
  assert.deepEqual(authorityCloseTarget(e, 105), { kind: "price", q64: 6n * Q, slot: 110 });
  assert.deepEqual(authorityCloseTarget(e, 110), { kind: "price", q64: 7n * Q, slot: 120 }, "a mark in the request slot is not after it");
  assert.deepEqual(authorityCloseTarget(e, 120), { kind: "wait" });
  assert.deepEqual(authorityCloseTarget(e, 99), { kind: "current" }, "requested before the extension existed");
  const w = ext(0);
  for (let i = 1; i <= 70; i++) push(w, i * 10, BigInt(i) * Q);
  assert.deepEqual(authorityCloseTarget(w, 5), { kind: "current" }, "the ring wrapped past the request");
  assert.deepEqual(authorityCloseTarget(w, 75), { kind: "price", q64: 8n * Q, slot: 80 });
});

test("a close the program requested is marked in bit 127 of closeMarkQ64 and the mark is not part of the request time", () => {
  const a = { closeMarkQ64: 1_000n, closedTs: 900 };
  assert.deepEqual([requestTime(a), closeRequestedByProgram(a)], [1_000, false]);
  const late = { closeMarkQ64: LATE_CLOSE_FLAG | 1_000n, closedTs: 900 };
  assert.deepEqual([requestTime(late), closeRequestedByProgram(late)], [1_000, true]);
});

test("the ZKP-02 relief needs the clock to have started after the request, and a request made before the expiry", () => {
  const a = { outOfRangeSince: 60, requestSlot: 50, closedTs: 1_000, rangeExpiry: 2_000 };
  assert.equal(closeReliefApplies(a), true);
  assert.equal(closeReliefApplies({ ...a, outOfRangeSince: 40 }), false);
  assert.equal(closeReliefApplies({ ...a, closedTs: 3_000 }), false);
});
