import test from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { ladderCentres, ladderRanges, maxStepBps } from "../dist/zk/ladder.js";
import { rangeAround, rangeOnGrid } from "../dist/zk/math.js";
import {
  BACKOFF_SECS, RefreshBackoff, fmaxFor, indexInSlack, pickRange, planOne, planWatch, projectedIndex, refreshFmax,
} from "../dist/zk/watchtower.js";

const Q64 = 1n << 64n;
const usd = (x) => BigInt(Math.round(x * 1e6)) * Q64 / 1_000_000n;
const key = (n) => new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + n) & 0xff));
const NOW = 1_800_000_000;
const MAX_RATE = 100_000_000n; // pilot maxRatePerHour
const LIFETIME = 86_400, SLACK_SECS = 120;
const FMAX = fmaxFor(MAX_RATE, LIFETIME) + fmaxFor(MAX_RATE, SLACK_SECS);
const WT = key(5);
const commitment = Uint8Array.from({ length: 32 }, (_, i) => 200 - i);

function proof(seq, range) {
  const b = (len, k) => Uint8Array.from({ length: len }, (_, i) => (i + seq * 13 + range * 7 + k) & 0xff);
  return { a: b(64, 1), b: b(128, 2), c: b(64, 3) };
}

function ladder(over = {}) {
  const anchor = over.anchor ?? usd(150);
  const widthBps = over.widthBps ?? 1500, bandBps = over.bandBps ?? 2000, depth = over.depth ?? 10;
  const stepBps = maxStepBps(widthBps);
  const n = ladderCentres(anchor, widthBps, stepBps, bandBps).length;
  return {
    version: 1, kind: 0, cluster: "devnet", programId: key(1), market: key(2), account: key(3), owner: key(4), watchtower: WT,
    commitment, paramsVersion: 3, widthBps, stepBps, bandBps, depth, firstSeq: 40n, anchor, iProof: 0n, fmax: FMAX,
    proofs: Array.from({ length: depth }, (_, s) => Array.from({ length: n }, (_, r) => proof(s, r))),
    ...over,
  };
}

function account(over = {}) {
  const { lo, hi } = rangeAround(usd(150), 1500);
  return {
    address: key(3), owner: key(4), market: key(2), status: "Open", seq: 40n, createdSlot: 500n, commitment: Uint8Array.from(commitment), paramsVersion: 3,
    rangeWidthsBps: [1500, 2500, 4000], lo, hi, rangeExpiry: NOW + 20 * 3600, outOfRangeSince: 0,
    rangeLifetimeSecs: LIFETIME, refreshSlackSecs: SLACK_SECS, ...over,
  };
}

function market(over = {}) {
  return { address: key(2), mark: usd(150), ratePerHour: 0n, maxRatePerHour: MAX_RATE, fundingIndex: 0n, lastFundingTs: NOW - 10, ...over };
}

function watched(over = {}) {
  return {
    ladder: over.ladder ?? ladder(), hash: "h1",
    account: "account" in over ? over.account : account(),
    entry: "entry" in over ? over.entry : { refresher: WT, commitment: Uint8Array.from(commitment), accountCreatedSlot: 500n },
    market: "market" in over ? over.market : market(),
  };
}

const plan = (w, opts = {}) => planOne(w, WT, opts.now ?? NOW, opts.blocked);

test("does nothing while the page's own rule says the range is fine", () => {
  assert.deepEqual(plan(watched()).reason, "notDue");
  assert.equal(plan(watched()).kind, "skip");
});

test("refreshes when the mark nears an edge, with the proof for the account's seq and the range nearest the mark", () => {
  const mark = usd(150 * 1.12); // 12% up on a 15% half-width: inside the last quarter
  const a = account({ seq: 43n });
  const act = plan(watched({ account: a, market: market({ mark }) }));
  assert.equal(act.kind, "refresh");
  assert.equal(act.seq, 43n);
  const l = ladder();
  const ranges = ladderRanges(l.anchor, l.widthBps, l.stepBps, l.bandBps);
  assert.deepEqual({ lo: act.lo, hi: act.hi }, ranges[act.range]);
  assert.ok(rangeOnGrid(a.rangeWidthsBps, act.lo, act.hi, mark), "the program would accept the range at this mark");
  assert.deepEqual(act.proof, l.proofs[3][act.range], "row seq - firstSeq");
  assert.equal(act.iProof, l.iProof);
  // No other accepted range has a centre nearer the mark.
  const off = (r) => { const t = r.lo + r.hi - 2n * mark; return t < 0n ? -t : t; };
  for (const r of ranges) if (rangeOnGrid([1500], r.lo, r.hi, mark)) assert.ok(off(r) >= off(ranges[act.range]));
});

test("refreshes when the range is about to expire or the out-of-range clock has started", () => {
  const soon = plan(watched({ account: account({ rangeExpiry: NOW + 3600 }) }));
  assert.equal(soon.kind, "refresh");
  assert.equal(soon.urgency, 3600);
  const oor = plan(watched({ account: account({ outOfRangeSince: 123 }) }));
  assert.equal(oor.kind, "refresh");
  assert.equal(oor.urgency, 0);
});

test("passes the market's price accounts for Pyth and perps-priced markets", () => {
  const feed = key(9);
  const act = plan(watched({ account: account({ rangeExpiry: NOW + 60 }), market: market({ priceAccounts: [feed] }) }));
  assert.ok(act.remaining[0].equals(feed));
});

test("never acts on a pending close, and drops a ladder once the position is closed or gone", () => {
  const due = { rangeExpiry: NOW + 60 };
  assert.deepEqual(plan(watched({ account: account({ ...due, status: "PendingClose" }) })), { kind: "skip", account: key(3), hash: "h1", reason: "pendingClose" });
  for (const status of ["Closed", "Forfeited", "Done", "PendingOpen"]) {
    assert.equal(plan(watched({ account: account({ ...due, status }) })).reason, "closed", status);
  }
  assert.equal(plan(watched({ account: undefined })).reason, "gone");
});

test("drops a ladder whose position, entry or parameters no longer match", () => {
  const due = { rangeExpiry: NOW + 60 };
  const other = Uint8Array.from(commitment); other[0] ^= 1;
  const cases = [
    [{ account: account({ ...due, commitment: other }) }, "commitment"],
    [{ account: account({ ...due, paramsVersion: 4 }) }, "params"],
    [{ account: account({ ...due, owner: key(8) }) }, "owner"],
    [{ account: account({ ...due, market: key(8) }) }, "owner"],
    [{ account: account({ ...due, rangeWidthsBps: [2500, 4000] }) }, "width"],
    [{ account: account(due), entry: null }, "entry"],
    [{ account: account(due), entry: { refresher: key(8), commitment, accountCreatedSlot: 500n } }, "entry"],
    [{ account: account(due), entry: { refresher: WT, commitment: other, accountCreatedSlot: 500n } }, "entry"],
    // set for the account that held this address before
    [{ account: account(due), entry: { refresher: WT, commitment, accountCreatedSlot: 499n } }, "entry"],
  ];
  for (const [over, reason] of cases) {
    const act = plan(watched(over));
    assert.equal(act.kind, "drop", reason);
    assert.equal(act.reason, reason);
  }
});

test("drops every ladder of a market whose max rate was lowered, before any refresh is due", () => {
  const act = plan(watched({ market: market({ maxRatePerHour: MAX_RATE / 2n }) }));
  assert.deepEqual([act.kind, act.reason], ["drop", "fmax"]);
});

test("drops a ladder once funding has moved past the proofs' slack, and keeps it while inside", () => {
  const slack = fmaxFor(MAX_RATE, SLACK_SECS);
  const at = (fundingIndex, extra = {}) => plan(watched({ account: account({ rangeExpiry: NOW + 60 }), market: market({ fundingIndex, ...extra }) }));
  assert.equal(at(slack).kind, "refresh", "exactly the slack still lands");
  assert.equal(at(slack + 1n).reason, "funding");
  // Funding accrues between on-chain updates: the planner projects it.
  assert.equal(at(slack, { ratePerHour: 3600n, lastFundingTs: NOW - 1 }).reason, "funding");
  // A proof from a later index than the chain's can never land either.
  assert.equal(plan(watched({ ladder: ladder({ iProof: 5n }) })).reason, "funding");
});

test("alerts when every row is used, when the ladder starts later than the account, and when the mark left the band", () => {
  const due = { rangeExpiry: NOW + 60 };
  assert.deepEqual(plan(watched({ account: account({ seq: 50n }) })).reason, "exhausted", "even when not due, so the trader hears early");
  assert.equal(plan(watched({ account: account({ ...due, seq: 39n }) })).reason, "ahead");
  const far = plan(watched({ account: account(due), market: market({ mark: usd(150 * 1.3) }) }));
  assert.deepEqual([far.kind, far.reason], ["alert", "outOfBand"]);
  const below = plan(watched({ account: account(due), market: market({ mark: usd(150 * 0.7) }) }));
  assert.equal(below.reason, "outOfBand");
});

test("waits when no mark is usable or the market could not be read", () => {
  const due = account({ rangeExpiry: NOW + 60 });
  assert.equal(plan(watched({ account: due, market: market({ mark: undefined }) })).reason, "noMark");
  assert.equal(plan(watched({ account: due, market: market({ mark: 0n }) })).reason, "noMark");
  assert.equal(plan(watched({ account: due, market: undefined })).reason, "market");
});

test("the last row of the ladder is still used", () => {
  const act = plan(watched({ account: account({ seq: 49n, rangeExpiry: NOW + 60 }) }));
  assert.equal(act.kind, "refresh");
  assert.deepEqual(act.proof, ladder().proofs[9][act.range]);
});

test("every mark inside the band gets a range the program accepts", () => {
  for (const w of [1500, 2500, 4000]) for (const b of [1000, 2000, 3000]) {
    const l = ladder({ widthBps: w, bandBps: b });
    const ranges = ladderRanges(l.anchor, w, l.stepBps, b);
    for (let k = -100; k <= 100; k++) {
      const mark = (l.anchor * BigInt(10_000 + (b * k) / 100)) / 10_000n;
      const r = pickRange(l, mark);
      assert.ok(r >= 0, `w=${w} b=${b} k=${k}`);
      assert.ok(rangeOnGrid([w], ranges[r].lo, ranges[r].hi, mark));
    }
  }
});

test("a pass puts refreshes first, the most urgent first", () => {
  const mk = (i, over) => ({ ...watched({ account: account({ ...over, address: key(30 + i) }), ladder: ladder({ account: key(30 + i) }) }), hash: `h${i}` });
  const acts = planWatch({
    watchtower: WT, now: NOW,
    watched: [
      mk(0, {}), // not due
      mk(1, { rangeExpiry: NOW + 5000 }),
      mk(2, { status: "Closed" }),
      mk(3, { outOfRangeSince: 7 }),
      mk(4, { rangeExpiry: NOW + 100 }),
    ],
  });
  assert.deepEqual(acts.map((a) => a.hash), ["h3", "h4", "h1", "h2", "h0"]);
});

test("backs off after failed sends: 5 s, then 15 s, then 30 s, and a success clears it", () => {
  assert.deepEqual([...BACKOFF_SECS], [5, 15, 30]);
  const b = new RefreshBackoff();
  const acct = key(3);
  const due = watched({ account: account({ rangeExpiry: NOW + 60 }) });
  b.failed(acct, NOW);
  assert.equal(plan(due, { blocked: b.blocked }).reason, "backoff");
  assert.equal(plan(due, { now: NOW + 5, blocked: b.blocked }).kind, "refresh");
  b.failed(acct, NOW + 5);
  assert.equal(b.blocked(acct, NOW + 19), true);
  assert.equal(b.blocked(acct, NOW + 20), false);
  b.failed(acct, NOW + 20); b.failed(acct, NOW + 50);
  assert.equal(b.failures(acct), 4);
  assert.equal(b.blocked(acct, NOW + 79), true, "stays at 30 s");
  assert.equal(b.blocked(acct, NOW + 80), false);
  b.succeeded(acct);
  assert.equal(b.failures(acct), 0);
  assert.equal(b.blocked(key(9), NOW), false, "other accounts are not affected");
});

test("Fmax, slack and projected funding follow the program's formulas", () => {
  assert.equal(fmaxFor(MAX_RATE, 86_400), 2_400_000_000n);
  assert.equal(fmaxFor(MAX_RATE, -5), 0n);
  assert.equal(refreshFmax({ maxRatePerHour: MAX_RATE }, { rangeLifetimeSecs: 86_400, refreshSlackSecs: 120 }), 2_400_000_000n + 3_333_333n);
  const m = { ratePerHour: 7200n, maxRatePerHour: 3600n, fundingIndex: 10n, lastFundingTs: 100 };
  assert.equal(projectedIndex(m, 200), 110n, "rate capped at the max rate");
  assert.equal(projectedIndex(m, 50), 10n, "no accrual backwards in time");
  assert.equal(projectedIndex({ ...m, ratePerHour: 0n }, 10_000), 10n);
  assert.equal(indexInSlack(5n, 10n, 5n), true);
  assert.equal(indexInSlack(4n, 10n, 5n), false);
  assert.equal(indexInSlack(11n, 10n, 5n), false);
});

test("the planner only ever plans a refresh: no forfeit, observation, close or transfer", () => {
  const kinds = new Set();
  for (const status of ["PendingOpen", "Open", "PendingClose", "Closed", "Forfeited", "Done"]) {
    for (const over of [{}, { rangeExpiry: NOW - 10 }, { outOfRangeSince: 5 }]) {
      kinds.add(plan(watched({ account: account({ status, ...over }) })).kind);
    }
  }
  assert.deepEqual([...kinds].sort().filter((k) => !["alert", "drop", "refresh", "skip"].includes(k)), []);
});

test("a ladder stored for one creation slot is not used for an account created in another", () => {
  const at = (createdSlot) => { const w = watched(); return plan({ ...w, life: 100n, account: { ...w.account, createdSlot }, entry: { ...w.entry, accountCreatedSlot: createdSlot } }); };
  assert.notEqual(at(100n).kind, "drop");
  assert.deepEqual([at(101n).kind, at(101n).reason], ["drop", "commitment"]);
});

