import test from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { ladderCentres, maxStepBps } from "../dist/zk/ladder.js";
import { rangeAround } from "../dist/zk/math.js";
import { RefreshBackoff, fmaxFor } from "../dist/zk/watchtower.js";
import { DROP_PASSES, EVENT_ALERT_MS, operatorConditions, runWatchPass } from "../dist/zk/watchtower-service.js";
import { authorityClash, refreshInstructions } from "../dist/zk/watchtower-chain.js";
import { RefreshLog } from "../dist/zk/watchtower-log.js";

const Q64 = 1n << 64n;
const usd = (x) => BigInt(Math.round(x * 1e6)) * Q64 / 1_000_000n;
const key = (n) => new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + n) & 0xff));
const NOW = 1_800_000_000;
const MAX_RATE = 100_000_000n;
const LIFETIME = 86_400, SLACK_SECS = 120;
const FMAX = fmaxFor(MAX_RATE, LIFETIME) + fmaxFor(MAX_RATE, SLACK_SECS);
const WT = key(5), MARKET = key(2), OWNER = key(4);
const commitment = Uint8Array.from({ length: 32 }, (_, i) => 200 - i);
const proof = () => ({ a: new Uint8Array(48), b: new Uint8Array(96), c: new Uint8Array(48) });

function ladder(acct) {
  const anchor = usd(150), widthBps = 1500, bandBps = 2000, depth = 4;
  const n = ladderCentres(anchor, widthBps, maxStepBps(widthBps), bandBps).length;
  return {
    version: 2, kind: 0, cluster: "devnet", programId: key(1), market: MARKET, account: acct, owner: OWNER, watchtower: WT,
    commitment, paramsVersion: 3, widthBps, stepBps: maxStepBps(widthBps), bandBps, depth, firstSeq: 40n, anchor, iProof: 0n, fmax: FMAX,
    proofs: Array.from({ length: depth }, () => Array.from({ length: n }, proof)),
  };
}

function chainAccount(address, over = {}) {
  const { lo, hi } = rangeAround(usd(150), 1500);
  return {
    address, owner: OWNER, market: MARKET, accountId: 7n, status: "Open", seq: 40n, commitment: Uint8Array.from(commitment), paramsVersion: 3,
    rangeWidthsBps: [1500, 2500, 4000], lo, hi, rangeExpiry: NOW + 20 * 3600, outOfRangeSince: 0, rangeLifetimeSecs: LIFETIME,
    refreshSlackSecs: SLACK_SECS, collateral: 0n, entryQ64: 0n, fundingSnapshot: 0n, maintBps: 500, ...over,
  };
}
const market = (over = {}) => ({ address: MARKET, id: 1, mark: usd(150), ratePerHour: 0n, maxRatePerHour: MAX_RATE, fundingIndex: 0n, lastFundingTs: NOW - 10, ...over });
const entry = () => ({ refresher: WT, commitment: Uint8Array.from(commitment) });

/** A store holding decoded ladders directly (the pass never re-encodes). */
class FakeStore {
  constructor(rows) { this.rows = new Map(rows.map((r) => [r.ladder.account.toBase58(), r])); }
  get(a) { return this.rows.get(a.toBase58()); }
  put() { throw new Error("not used"); }
  delete(a) { return this.rows.delete(a.toBase58()); }
  setAside(a) { return this.rows.delete(a.toBase58()); }
  asideAll() { return []; }
  pruneAside() {}
  countByOwner() { return this.rows.size; }
  size() { return this.rows.size; }
  all() { return [...this.rows.values()]; }
}

function setup(positions, opts = {}) {
  const rows = positions.map((p, i) => ({ ladder: ladder(p.address), hash: `h${i}`, bytes: new Uint8Array() }));
  const store = new FakeStore(rows);
  const states = new Map(positions.map((p) => [p.address.toBase58(), p.state]));
  const sent = [], notices = [], logs = [];
  const backoff = new RefreshBackoff();
  let slot = 1;
  const deps = {
    store, watchtower: WT, backoff, maxSends: opts.maxSends,
    read: async (wanted) => { opts.onRead?.(wanted); slot += 100; return { slot, now: opts.now ?? NOW, states }; },
    send: async (a, s) => { if (opts.fail?.(a)) throw new Error("blockhash not found\nmore"); sent.push({ a, s }); },
    notify: (n) => { notices.push(n); },
    log: (m) => logs.push(m),
  };
  return { deps, store, sent, notices, logs, backoff };
}

/** A drop needs DROP_PASSES reads, DROP_SLOTS apart from first to last; the last pass's result comes back. */
async function passes(deps, told = new Set()) {
  let r;
  for (let i = 0; i < DROP_PASSES; i++) r = await runWatchPass(deps, told);
  return r;
}

const due = (address, extra = {}) => ({ address, state: { account: chainAccount(address, { rangeExpiry: NOW + 600, ...extra }), entry: { ...entry(), accountCreatedSlot: extra.createdSlot }, market: market() } });
const quiet = (address) => ({ address, state: { account: chainAccount(address), entry: entry(), market: market() } });

test("a pass reads every covered position once and sends each due refresh with the state it read", async () => {
  let reads = 0;
  const t = setup([due(key(10)), quiet(key(11)), due(key(12))], { onRead: (w) => { reads++; assert.equal(w.length, 3); } });
  const r = await runWatchPass(t.deps, new Set());
  assert.equal(reads, 1);
  assert.equal(r.covered, 3);
  assert.equal(r.refreshed, 2);
  assert.deepEqual(t.sent.map((x) => x.a.account.toBase58()).sort(), [key(10), key(12)].map((k) => k.toBase58()).sort());
  for (const { a, s } of t.sent) assert.ok(s.account.address.equals(a.account), "the send gets that position's own read");
  assert.equal(t.notices.filter((n) => n.reason === "refreshed").length, 2);
});

test("an empty store makes no chain read", async () => {
  const t = setup([], { onRead: () => assert.fail("read") });
  const r = await runWatchPass(t.deps, new Set());
  assert.equal(r.covered, 0);
});

test("a failed send backs off that position only and logs one line", async () => {
  const bad = key(10);
  const t = setup([due(bad), due(key(12))], { fail: (a) => a.account.equals(bad) });
  const r = await runWatchPass(t.deps, new Set());
  assert.equal(r.failed, 1);
  assert.equal(r.refreshed, 1);
  assert.equal(t.backoff.failures(bad), 1);
  assert.ok(t.backoff.blocked(bad, NOW + 1));
  assert.ok(t.logs.some((l) => l.includes("refresh failed") && !l.includes("more")), "first line of the error only");
  // Next pass inside the backoff window: no second try.
  const again = await runWatchPass(t.deps, new Set());
  assert.equal(again.failed, 0);
  assert.equal(again.refreshed, 1);
});

test("what a pass remembers about an account is dropped when its ladder is for a later account at the address", async () => {
  const k = key(10);
  let fail = true;
  const t = setup([due(k, { createdSlot: 100n })], { fail: () => fail });
  t.store.get(k).life = 100n;
  assert.equal((await runWatchPass(t.deps, new Set())).failed, 1);
  assert.ok(t.backoff.blocked(k, NOW + 1));
  // The account at the address is now another one, with a ladder of its own.
  fail = false;
  t.store.rows.set(k.toBase58(), { ladder: ladder(k), hash: "next", bytes: new Uint8Array(), life: 200n });
  Object.assign(t.deps, { read: async () => ({ slot: 500, now: NOW, states: new Map([[k.toBase58(), due(k, { createdSlot: 200n }).state]]) }) });
  assert.equal((await runWatchPass(t.deps, new Set())).refreshed, 1);
});

test("caps the sends per pass and counts the rest as waiting", async () => {
  const t = setup([due(key(10)), due(key(11)), due(key(12))], { maxSends: 2 });
  const r = await runWatchPass(t.deps, new Set());
  assert.equal(r.refreshed, 2);
  assert.equal(r.deferred, 1);
});

test("drops the ladder of a forfeited position, reports the forfeit, and tells the trader once", async () => {
  const gone = key(10);
  const t = setup([{ address: gone, state: { account: chainAccount(gone, { status: "Forfeited" }), entry: entry(), market: market() } }]);
  const r = await passes(t.deps);
  assert.equal(r.dropped, 1);
  assert.deepEqual(r.forfeited.map(String), [gone.toBase58()]);
  assert.equal(t.store.get(gone), undefined);
  assert.deepEqual(t.notices.map((n) => n.reason), ["forfeited"]);
  assert.ok(t.notices[0].owner.equals(OWNER));
});

test("a drop leaves a ladder that was replaced since the pass read it", async () => {
  const a = key(10);
  const t = setup([{ address: a, state: { account: chainAccount(a, { status: "Closed" }), entry: entry(), market: market() } }]);
  const newer = { ladder: ladder(a), hash: "newer", bytes: new Uint8Array() };
  let reads = 0;
  t.deps.read = async () => {
    // Replaced during the read that would have confirmed the drop.
    if (++reads === DROP_PASSES) t.store.rows.set(a.toBase58(), newer);
    return { slot: reads * 100, now: NOW, states: new Map([[a.toBase58(), { account: chainAccount(a, { status: "Closed" }), entry: entry(), market: market() }]]) };
  };
  await passes(t.deps);
  assert.equal(t.store.get(a)?.hash, "newer");
});

test("a lowered max rate drops the market's ladders and names the market once", async () => {
  const low = market({ maxRatePerHour: MAX_RATE / 2n });
  const t = setup([key(10), key(11)].map((a) => ({ address: a, state: { account: chainAccount(a), entry: entry(), market: low } })));
  const r = await passes(t.deps);
  assert.equal(r.dropped, 2);
  assert.deepEqual(r.fmaxChanged.map(String), [MARKET.toBase58()]);
});

test("alerts reach the trader once per ladder and reason, and are forgotten once the ladder is gone", async () => {
  const a = key(10);
  const t = setup([{ address: a, state: { account: chainAccount(a, { seq: 44n }), entry: entry(), market: market() } }]); // past depth 4
  const told = new Set();
  await runWatchPass(t.deps, told);
  await runWatchPass(t.deps, told);
  assert.deepEqual(t.notices.map((n) => n.reason), ["exhausted"]);
  t.store.delete(a);
  await runWatchPass(t.deps, told);
  assert.equal(told.size, 0);
});

test("a notifier that throws never stops the pass", async () => {
  const t = setup([due(key(10)), due(key(11))]);
  t.deps.notify = () => { throw new Error("push down"); };
  const r = await runWatchPass(t.deps, new Set());
  assert.equal(r.refreshed, 2);
});

test("operator alerts: repeated failures, low SOL, and events that clear after an hour", () => {
  const backoff = new RefreshBackoff();
  const a = key(10);
  for (let i = 0; i < 3; i++) backoff.failed(a, NOW);
  const events = new Map();
  const r = { now: NOW, covered: 1, refreshed: 0, failed: 1, dropped: 1, forfeited: [key(11)], outdated: [], fmaxChanged: [MARKET], deferred: 0 };
  const c = operatorConditions(r, { balanceLamports: 100_000_000n, backoff, covered: [a], nowMs: 0, events });
  const on = (k) => c.find((x) => x.key === k)?.active;
  assert.equal(on("low-sol"), true);
  assert.equal(on(`refresh-fail:${a.toBase58()}`), true);
  assert.equal(on(`forfeit:${key(11).toBase58()}`), true);
  assert.equal(on(`fmax:${MARKET.toBase58()}`), true);
  const quiet = { ...r, forfeited: [], fmaxChanged: [] };
  backoff.succeeded(a);
  const later = operatorConditions(quiet, { balanceLamports: 1_000_000_000n, backoff, covered: [a], nowMs: EVENT_ALERT_MS, events });
  assert.ok(later.every((x) => !x.active), "everything resolves");
  assert.equal(events.size, 0);
});

test("refuses to work for a market whose authority is the watchtower key", () => {
  const states = [{ entry: null, market: market({ authority: WT }) }, { entry: null, market: market({ address: key(20), authority: key(21) }) }];
  assert.deepEqual(authorityClash(states, WT).map(String), [MARKET.toBase58()]);
  assert.deepEqual(authorityClash(states, key(30)), []);
});

test("the refresh instruction is built from the pass's own read and refuses a mismatched one", async () => {
  const a = key(10);
  const s = { account: chainAccount(a), entry: entry(), market: market() };
  const act = { kind: "refresh", account: a, market: MARKET, hash: "h", seq: 40n, range: 0, lo: 1n, hi: 2n, iProof: 0n, proof: proof(), urgency: 0 };
  await assert.rejects(refreshInstructions({}, WT, act, { entry: null }), /not read/);
  await assert.rejects(refreshInstructions({}, WT, { ...act, account: key(11) }, s), /another account/);
});

test("with a key pool: a refresh names the position's own key, sends are logged with their signature, and a key out of the pool drops the ladder", async () => {
  const t = setup([due(key(30)), due(key(31))]);
  const log = new RefreshLog({ now: () => NOW });
  t.deps.refreshLog = log;
  t.deps.watchtower = key(99); // the CLI's first key; the ladders name WT, which is in the pool
  t.deps.pool = { has: (k) => k.equals(WT) || k.equals(key(99)) };
  t.deps.send = async (a) => { t.sent.push({ a }); return `sig-${a.account.toBase58().slice(0, 4)}`; };
  const r = await runWatchPass(t.deps, new Set());
  assert.equal(r.refreshed, 2);
  for (const { a } of t.sent) assert.ok(a.refresher.equals(WT));
  assert.deepEqual(log.page().lines.map((x) => [x.kind, x.key === WT.toBase58(), x.signature?.startsWith("sig-")]), [["refresh", true, true], ["refresh", true, true]]);
  t.deps.pool = { has: (k) => k.equals(key(99)) };
  const r2 = await passes(t.deps);
  assert.equal(r2.dropped, 2);
  assert.deepEqual(log.page(2).lines.map((x) => [x.kind, x.reason]), [["drop", "entry"], ["drop", "entry"]]);
});
