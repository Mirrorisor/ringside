import test from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import {
  BAND_BUCKETS_BPS, DEFAULT_DEPTH, HEADER_BYTES, LADDER_KIND_EPOCH, LadderError, MAX_DEPTH, MAX_LADDER_BYTES, MAX_RANGES, MESSAGE_MAX_AGE_SECS,
  MESSAGE_MAX_SKEW_SECS, PROOF_BYTES, decodeLadder, deleteMessage, encodeLadder, ladderBytes, ladderCentres, ladderHash, ladderRanges, maxStepBps,
  messageFresh, proofFor, uploadMessage,
} from "../dist/zk/ladder.js";
import { rangeOnGrid, rangeAround } from "../dist/zk/math.js";
import { signInMessage } from "../dist/zk/keys.js";

const Q64 = 1n << 64n;
const usd = (x) => BigInt(Math.round(x * 1e6)) * Q64 / 1_000_000n;
const WIDTHS = [1500, 2500, 4000]; // pilot and memecoin range half-widths (pilot-params.ts)
const key = (n) => new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + n) & 0xff));

function fakeProof(seed) {
  const b = (len, k) => Uint8Array.from({ length: len }, (_, i) => (i * 31 + seed * 17 + k) & 0xff);
  return { a: b(48, 1), b: b(96, 2), c: b(48, 3) };
}

function sampleLadder(over = {}) {
  const base = { anchor: usd(150), widthBps: 1500, stepBps: maxStepBps(1500), bandBps: 2000, depth: 3 };
  const p = { ...base, ...over };
  const ranges = ladderCentres(p.anchor, p.widthBps, p.stepBps, p.bandBps).length;
  return {
    version: 2, kind: 0, cluster: "devnet",
    programId: key(1), market: key(2), account: key(3), owner: key(4), watchtower: key(5),
    commitment: Uint8Array.from({ length: 32 }, (_, i) => 200 - i),
    paramsVersion: 3, widthBps: p.widthBps, stepBps: p.stepBps, bandBps: p.bandBps, depth: p.depth,
    firstSeq: 7n, anchor: p.anchor, iProof: 123_456n, fmax: 2_400_000_000n + 3_333_333n,
    proofs: Array.from({ length: p.depth }, (_, s) => Array.from({ length: ranges }, (_, r) => fakeProof(s * 100 + r))),
    ...(over.raw ?? {}),
  };
}

test("the grid step keeps a tenth of the program's centre tolerance", () => {
  assert.deepEqual(WIDTHS.map(maxStepBps), [135, 225, 360]);
});

test("every ladder range is a range the program accepts at its own centre", () => {
  for (const w of WIDTHS) for (const b of BAND_BUCKETS_BPS) for (const anchor of [usd(150), usd(0.00002), usd(97_000)]) {
    const cs = ladderCentres(anchor, w, maxStepBps(w), b);
    assert.ok(cs.length > 0 && cs.length <= MAX_RANGES, `w=${w} b=${b}`);
    for (let i = 1; i < cs.length; i++) assert.ok(cs[i] > cs[i - 1], "centres strictly ascend");
    for (const c of cs) {
      const { lo, hi } = rangeAround(c, w);
      assert.ok(rangeOnGrid([w], lo, hi, c), `range around ${c} on grid (w=${w})`);
    }
  }
});

test("the grid reaches both band edges, so the band is covered on both sides", () => {
  for (const w of WIDTHS) for (const b of BAND_BUCKETS_BPS) {
    const anchor = usd(150);
    const cs = ladderCentres(anchor, w, maxStepBps(w), b);
    assert.ok(cs[0] <= (anchor * BigInt(10_000 - b)) / 10_000n, "lowest centre at or below the lower edge");
    assert.ok(cs[cs.length - 1] >= (anchor * BigInt(10_000 + b)) / 10_000n, "highest centre at or beyond the upper edge");
    assert.ok(cs.includes(anchor), "the anchor itself is a centre");
  }
});

test("every mark in the band has a ladder range the program accepts, and the nearest centre is one", () => {
  for (const w of WIDTHS) for (const b of BAND_BUCKETS_BPS) for (const anchor of [usd(150), usd(0.00002), usd(97_000)]) {
    const ranges = ladderRanges(anchor, w, maxStepBps(w), b);
    const bottom = (anchor * BigInt(10_000 - b)) / 10_000n, top = (anchor * BigInt(10_000 + b)) / 10_000n;
    const steps = 4000n;
    for (let k = 0n; k <= steps; k++) {
      const m = bottom + ((top - bottom) * k) / steps;
      let best = -1, bestOff = -1n;
      ranges.forEach((r, i) => {
        const off = r.lo + r.hi > 2n * m ? r.lo + r.hi - 2n * m : 2n * m - r.lo - r.hi;
        if (best < 0 || off < bestOff) { best = i; bestOff = off; }
      });
      assert.ok(rangeOnGrid([w], ranges[best].lo, ranges[best].hi, m), `w=${w} b=${b} anchor=${anchor} mark #${k} not covered by its nearest centre`);
    }
  }
});

test("range counts for the pilot widths stay well inside the format's limit", () => {
  const counts = {};
  for (const w of WIDTHS) for (const b of BAND_BUCKETS_BPS) counts[`${w}/${b}`] = ladderCentres(usd(150), w, maxStepBps(w), b).length;
  assert.deepEqual(counts, {
    "1500/1000": 17, "1500/2000": 32, "1500/3000": 48,
    "2500/1000": 11, "2500/2000": 21, "2500/3000": 30,
    "4000/1000": 7, "4000/2000": 14, "4000/3000": 20,
  });
  const worst = Math.max(...Object.values(counts));
  assert.ok(ladderBytes(DEFAULT_DEPTH, worst) < 130_000, "a depth-10 ladder stays under about 130 KB");
});

test("the grid refuses widths, steps, bands and anchors outside the format", () => {
  assert.deepEqual(ladderCentres(usd(150), 1500, 136, 2000), [], "step over 90% of the limit");
  assert.deepEqual(ladderCentres(usd(150), 1500, 0, 2000), [], "zero step");
  assert.deepEqual(ladderCentres(usd(150), 1500, 135, 1500), [], "band not a bucket");
  assert.deepEqual(ladderCentres(usd(150), 11, 1, 1000), [], "width too small for a 1 bps step");
  assert.deepEqual(ladderCentres(0n, 1500, 135, 1000), [], "zero anchor");
  assert.deepEqual(ladderCentres(1n << 96n, 1500, 135, 1000), [], "anchor over the price limit");
  assert.deepEqual(ladderCentres(usd(150), 1500, 1, 3000), [], "a grid over 64 ranges");
  assert.deepEqual(ladderCentres(5n, 1500, 135, 1000), [], "a price too small to step");
});

test("a ladder round-trips through its encoding", () => {
  const l = sampleLadder();
  const bytes = encodeLadder(l);
  assert.equal(bytes.length, HEADER_BYTES + 3 * 32 * PROOF_BYTES);
  const back = decodeLadder(bytes);
  for (const k of ["version", "kind", "cluster", "paramsVersion", "widthBps", "stepBps", "bandBps", "depth", "firstSeq", "anchor", "iProof", "fmax"]) {
    assert.equal(back[k], l[k], k);
  }
  for (const k of ["programId", "market", "account", "owner", "watchtower"]) assert.ok(back[k].equals(l[k]), k);
  assert.deepEqual(back.commitment, l.commitment);
  assert.deepEqual(back.proofs, l.proofs);
  assert.deepEqual(encodeLadder(back), bytes, "re-encoding gives the same bytes");
  assert.equal(ladderHash(bytes), ladderHash(encodeLadder(back)));
  assert.match(ladderHash(bytes), /^[0-9a-f]{64}$/);
});

test("the encoding is pinned: header offsets and little-endian integers", () => {
  const bytes = encodeLadder(sampleLadder());
  const view = new DataView(bytes.buffer);
  assert.equal(new TextDecoder().decode(bytes.subarray(0, 4)), "RSWL");
  assert.deepEqual([...bytes.subarray(4, 8)], [2, 0, 0, 0]);
  assert.deepEqual(bytes.subarray(72, 104), key(3).toBytes(), "account at 72");
  assert.deepEqual(bytes.subarray(136, 168), key(5).toBytes(), "watchtower at 136");
  assert.equal(view.getUint32(200, true), 3);
  assert.deepEqual([view.getUint16(204, true), view.getUint16(206, true), view.getUint16(208, true), view.getUint16(210, true), view.getUint16(212, true)], [1500, 135, 2000, 3, 32]);
  assert.equal(view.getBigUint64(216, true), 7n);
  assert.equal(view.getBigUint64(240, true), 123_456n, "iProof low word");
  assert.deepEqual(bytes.subarray(HEADER_BYTES, HEADER_BYTES + 48), fakeProof(0).a, "first proof is seq 0, lowest range");
  assert.deepEqual(bytes.subarray(HEADER_BYTES + PROOF_BYTES, HEADER_BYTES + PROOF_BYTES + 48), fakeProof(1).a, "range-major within a seq");
});

const code = (fn) => { try { fn(); } catch (e) { assert.ok(e instanceof LadderError, String(e)); return e.code; } return "ok"; };

test("decoding refuses anything malformed", () => {
  const good = encodeLadder(sampleLadder());
  const edit = (f) => { const b = good.slice(); f(b, new DataView(b.buffer)); return b; };
  assert.equal(code(() => decodeLadder(good.subarray(0, 100))), "short");
  assert.equal(code(() => decodeLadder(new Uint8Array(MAX_LADDER_BYTES + 1))), "too-large");
  assert.equal(code(() => decodeLadder(edit((b) => { b[0] = 0x58; }))), "magic");
  assert.equal(code(() => decodeLadder(edit((b) => { b[4] = 3; }))), "version");
  assert.equal(code(() => decodeLadder(edit((b) => { b[4] = 1; }))), "version", "a version 1 ladder holds proofs the program no longer takes");
  assert.equal(PROOF_BYTES, 48 + 96 + 48);
  assert.equal(code(() => decodeLadder(edit((b) => { b[5] = LADDER_KIND_EPOCH; }))), "kind", "phase 2 ladders are refused by v1");
  assert.equal(code(() => decodeLadder(edit((b) => { b[6] = 9; }))), "cluster");
  assert.equal(code(() => decodeLadder(edit((b) => { b[7] = 1; }))), "reserved");
  assert.equal(code(() => decodeLadder(edit((_, v) => v.setUint16(214, 1, true)))), "reserved");
  assert.equal(code(() => decodeLadder(good.subarray(0, good.length - 1))), "length");
  assert.equal(code(() => decodeLadder(edit((_, v) => v.setUint16(210, 0, true)))), "depth");
  assert.equal(code(() => decodeLadder(edit((_, v) => v.setUint16(210, MAX_DEPTH + 1, true)))), "depth");
  assert.equal(code(() => decodeLadder(edit((_, v) => v.setUint16(212, 0, true)))), "ranges");
  assert.equal(code(() => decodeLadder(edit((_, v) => v.setUint16(206, 136, true)))), "grid", "step over the limit");
  assert.equal(code(() => decodeLadder(edit((_, v) => v.setUint16(208, 2500, true)))), "grid", "band not a bucket");
  // a 1000 bps band has 17 ranges, not 32: same length, wrong count
  assert.equal(code(() => decodeLadder(edit((_, v) => v.setUint16(208, 1000, true)))), "ranges");
  assert.equal(code(() => decodeLadder(edit((_, v) => v.setBigUint64(216, 1n << 63n, true)))), "seq");
  assert.equal(code(() => decodeLadder(edit((b) => { b[240 + 10] = 1; }))), "index", "iProof at 2^80");
  assert.equal(code(() => decodeLadder(edit((b) => { b[256 + 10] = 1; }))), "fmax", "Fmax at 2^80");
});

test("encoding refuses a ladder that would not decode", () => {
  assert.equal(code(() => encodeLadder(sampleLadder({ raw: { depth: 4 } }))), "proofs");
  const l = sampleLadder();
  l.proofs[1].pop();
  assert.equal(code(() => encodeLadder(l)), "proofs");
  const m = sampleLadder();
  m.proofs[0][0] = { ...m.proofs[0][0], b: new Uint8Array(127) };
  assert.equal(code(() => encodeLadder(m)), "proof");
  assert.equal(code(() => encodeLadder(sampleLadder({ raw: { commitment: new Uint8Array(31) } }))), "commitment");
  assert.equal(code(() => encodeLadder(sampleLadder({ raw: { kind: LADDER_KIND_EPOCH } }))), "kind");
});

test("proofFor picks the proof for the account's current seq", () => {
  const l = sampleLadder();
  assert.deepEqual(proofFor(l, 7n, 0), l.proofs[0][0]);
  assert.deepEqual(proofFor(l, 9n, 31), l.proofs[2][31]);
  assert.equal(proofFor(l, 6n, 0), undefined, "before the ladder");
  assert.equal(proofFor(l, 10n, 0), undefined, "used up");
});

test("signed messages name the position, ladder and watchtower, and never match the sign-in text", () => {
  const l = sampleLadder();
  const hash = ladderHash(encodeLadder(l));
  const up = new TextDecoder().decode(uploadMessage(l, hash, 1_765_000_000));
  for (const s of [l.account.toBase58(), l.watchtower.toBase58(), l.programId.toBase58(), hash, "cluster: devnet", "refreshes: 3 from seq 7", "band: +/-20%", "issued: 1765000000"]) {
    assert.ok(up.includes(s), `upload message has ${s}`);
  }
  assert.ok(up.includes("cannot close, settle or move funds"));
  const del = new TextDecoder().decode(deleteMessage(l, 1_765_000_000));
  assert.ok(del.startsWith("Ringside watchtower: stop keeping this position fresh\n"));
  assert.ok(del.includes(l.account.toBase58()));
  const signIn = new TextDecoder().decode(signInMessage(l.programId, "devnet"));
  for (const m of [up, del]) {
    assert.notEqual(m, signIn);
    assert.notEqual(m.split("\n")[0], signIn.split("\n")[0], "first lines differ, so no wallet prompt can confuse them");
  }
});

test("a signed message is fresh for 10 minutes and at most a minute early", () => {
  assert.equal(MESSAGE_MAX_AGE_SECS, 600);
  assert.equal(MESSAGE_MAX_SKEW_SECS, 60);
  const now = 1_765_000_000;
  assert.ok(messageFresh(now, now));
  assert.ok(messageFresh(now - 600, now));
  assert.ok(!messageFresh(now - 601, now));
  assert.ok(messageFresh(now + 60, now));
  assert.ok(!messageFresh(now + 61, now));
  assert.ok(!messageFresh(1.5, now));
});
