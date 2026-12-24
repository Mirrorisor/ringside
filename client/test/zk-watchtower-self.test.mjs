import test from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { rangeAround } from "../dist/zk/math.js";
import { RefreshBackoff, fmaxFor } from "../dist/zk/watchtower.js";
import { OpeningsError, openOpenings, planSelf, runSelfPass, sealOpenings } from "../dist/zk/watchtower-self.js";

const Q64 = 1n << 64n;
const usd = (x) => BigInt(Math.round(x * 1e6)) * Q64 / 1_000_000n;
const key = (n) => new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + n) & 0xff));
const NOW = 1_800_000_000;
const MAX_RATE = 100_000_000n, LIFETIME = 86_400, SLACK_SECS = 120;
const KEY = key(5), OTHER = key(9), MARKET = key(2), OWNER = key(4), ACCT = key(3);
const commitment = Uint8Array.from({ length: 32 }, (_, i) => 200 - i);
const POS_SECRET = 987654321987654321987654321n, SALT = 123456789123456789n;
const opening = (over = {}) => ({ account: ACCT, market: MARKET, posSecret: POS_SECRET, salt: SALT, side: 0, N: 1_000_000_000n, ...over });
const PASS = "correct horse battery staple";

function chainAccount(over = {}) {
  const { lo, hi } = rangeAround(usd(150), 1500);
  return {
    address: ACCT, owner: OWNER, market: MARKET, accountId: 7n, status: "Open", seq: 40n, commitment: Uint8Array.from(commitment), paramsVersion: 3,
    rangeWidthsBps: [1500, 2500, 4000], lo, hi, rangeExpiry: NOW + 20 * 3600, outOfRangeSince: 0, rangeLifetimeSecs: LIFETIME,
    refreshSlackSecs: SLACK_SECS, collateral: 1_000_000_000n, entryQ64: usd(150), fundingSnapshot: 0n, maintBps: 500, createdSlot: 777n, ...over,
  };
}
const market = (over = {}) => ({ address: MARKET, id: 1, mark: usd(150), ratePerHour: 0n, maxRatePerHour: MAX_RATE, fundingIndex: 0n, lastFundingTs: NOW - 10, ...over });
const state = (a = {}, m = {}, e = {}) => ({ account: chainAccount(a), market: market(m), entry: { refresher: KEY, commitment: Uint8Array.from(commitment), accountCreatedSlot: 777n, ...e } });

test("self: sealed openings round trip, and a wrong passphrase or a changed byte is refused", () => {
  const sealed = sealOpenings([opening()], PASS);
  assert.ok(!Buffer.from(sealed).toString("latin1").includes(POS_SECRET.toString()));
  const [o] = openOpenings(sealed, PASS);
  assert.ok(o.account.equals(ACCT) && o.market.equals(MARKET));
  assert.equal(o.posSecret, POS_SECRET);
  assert.equal(o.salt, SALT);
  assert.equal(o.N, 1_000_000_000n);
  assert.throws(() => openOpenings(sealed, PASS + "x"), (e) => e instanceof OpeningsError && e.code === "passphrase");
  const bent = Uint8Array.from(sealed); bent[bent.length - 1] ^= 1;
  assert.throws(() => openOpenings(bent, PASS), (e) => e.code === "passphrase");
  assert.throws(() => openOpenings(new Uint8Array(10), PASS), (e) => e.code === "format");
  assert.throws(() => sealOpenings([opening()], "short"), (e) => e.code === "passphrase");
  assert.notDeepEqual(sealOpenings([opening()], PASS), sealed);
});

test("self: plan skips what is not due and alerts on what it cannot refresh", () => {
  assert.equal(planSelf(opening(), state(), [KEY], NOW).reason, "notDue");
  assert.equal(planSelf(opening(), undefined, [KEY], NOW).reason, "gone");
  assert.equal(planSelf(opening(), state({ status: "Closed" }), [KEY], NOW).reason, "closed");
  assert.equal(planSelf(opening(), state({ status: "PendingClose" }), [KEY], NOW).reason, "pendingClose");
  assert.equal(planSelf(opening({ market: OTHER }), state(), [KEY], NOW).reason, "wrongMarket");
  assert.equal(planSelf(opening(), state({}, {}, { refresher: OTHER }), [KEY], NOW).reason, "notDelegated");
  // A delegation recorded for another creation slot at this address, with the same commitment, is not this account's.
  assert.equal(planSelf(opening(), state({}, {}, { accountCreatedSlot: 776n }), [KEY], NOW).reason, "notDelegated");
  assert.equal(planSelf(opening(), { ...state(), entry: undefined }, [KEY], NOW).reason, "notDelegated");
  assert.equal(planSelf(opening(), state({}, { mark: undefined }), [KEY], NOW).reason, "noMark");
  // Mark moved to the range's edge: due, and a range around the new mark is picked.
  const p = planSelf(opening(), state({}, { mark: usd(168) }), [KEY], NOW);
  assert.equal(p.kind, "refresh");
  assert.ok(p.lo < usd(168) && usd(168) < p.hi, "new range covers the mark");
  assert.equal(p.seq, 40n);
  assert.equal(p.fmax, fmaxFor(MAX_RATE, LIFETIME) + fmaxFor(MAX_RATE, SLACK_SECS));
  // Too little collateral to prove the position healthy across any range: only the owner can fix that.
  assert.equal(planSelf(opening({ N: 50_000_000_000n }), state({ collateral: 1_000_000n }, { mark: usd(168) }), [KEY], NOW).reason, "unprovable");
});

test("self: a pass proves from the opening and the chain, sends, and never logs a secret", async () => {
  const lines = [];
  const witnesses = [];
  const sent = [];
  const told = new Set();
  const deps = {
    openings: [opening()], keys: [KEY], backoff: new RefreshBackoff(), log: (m) => lines.push(m),
    read: async (wanted) => {
      assert.ok(wanted[0].market.equals(MARKET));
      return { now: NOW, states: new Map([[ACCT.toBase58(), state({ rangeExpiry: NOW + 60 })]]) };
    },
    prove: async (w) => { witnesses.push(w); return { a: new Uint8Array(48), b: new Uint8Array(96), c: new Uint8Array(48) }; },
    send: async (a) => { sent.push(a); },
  };
  const r = await runSelfPass(deps, told);
  assert.equal(r.refreshed, 1);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].refresher.equals(KEY));
  assert.equal(sent[0].seq, 40n);
  const w = witnesses[0];
  assert.equal(w.ownerSecret, POS_SECRET.toString());
  assert.equal(w.salt, SALT.toString());
  assert.equal(w.seq, "40");
  assert.equal(w.E, usd(150).toString());
  assert.equal(w.lo, sent[0].lo.toString());
  for (const l of lines) for (const secret of [POS_SECRET, SALT]) assert.ok(!l.includes(secret.toString()), l);

  // A failed send backs off; an alert goes out once.
  deps.send = async () => { throw new Error("rpc down"); };
  deps.backoff = new RefreshBackoff();
  assert.equal((await runSelfPass(deps, told)).failed, 1);
  deps.read = async () => ({ now: NOW, states: new Map() });
  assert.equal((await runSelfPass(deps, told)).alerts, 1);
  assert.equal((await runSelfPass(deps, told)).alerts, 0);
});
