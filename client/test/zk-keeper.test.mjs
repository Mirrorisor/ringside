import test from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { planActions, usdToMarkQ64, MarkBot, KeeperBackoff, selectActions, BACKOFF_FAILURES, BACKOFF_PASSES } from "../dist/zk/keeper.js";

const Q = 1n << 64n;
const market = (o = {}) => ({
  id: 1, usdcMint: Keypair.generate().publicKey, maxMarkAgeSlots: 150, fillDelaySlots: 2, openWindowSlots: 100,
  ratePerHour: 0n, lastFundingTs: 1_000_000, ...o,
});
const acct = (status, o = {}) => ({
  address: Keypair.generate().publicKey, status, requestSlot: 0, graceSlots: 300, outOfRangeSince: 0, oorPriceSlot: 0,
  rangeExpiry: 2_000_000, lo: 90n * Q, hi: 110n * Q, closedTs: 0, claimWindowSecs: 1000, settleWindowSecs: 500, ...o,
});
const st = (o = {}) => ({ slot: 10_000, now: 1_000_100, mark: 100n * Q, markSlot: 9_990, market: market(), accounts: [], ...o });
const kinds = (s) => planActions(s).map((a) => a.kind);
const forAcct = (s, a) => planActions(s).filter((x) => x.account && x.account.equals(a.address)).map((x) => x.kind);

test("pending open past the delay -> fillOpen; before the delay or with an old price -> nothing", () => {
  const a = acct("PendingOpen", { requestSlot: 9_900 });
  assert.deepEqual(forAcct(st({ accounts: [a] }), a), ["fillOpen"]);
  const early = acct("PendingOpen", { requestSlot: 9_999 });
  assert.deepEqual(forAcct(st({ accounts: [early] }), early), []);
  // price observed no later than the request: the program errors (PriceNotNewer) until the stale deadline
  const same = acct("PendingOpen", { requestSlot: 9_995 });
  assert.deepEqual(forAcct(st({ accounts: [same] }), same), []);
  // after the deadline (earliest + 4*maxAge) even a stale mark yields the refund path
  const dead = acct("PendingOpen", { requestSlot: 1_000 });
  assert.deepEqual(forAcct(st({ accounts: [dead], markSlot: 1 }), dead), ["fillOpen"]);
});

test("pending close past the delay with a newer price -> fillClose", () => {
  const a = acct("PendingClose", { requestSlot: 9_900 });
  assert.deepEqual(forAcct(st({ accounts: [a] }), a), ["fillClose"]);
  const early = acct("PendingClose", { requestSlot: 9_999 });
  assert.deepEqual(forAcct(st({ accounts: [early] }), early), []);
});

test("out-of-range account: observe when the clock is not started, then at least every maxAge/2", () => {
  const fresh = acct("Open", { lo: 101n * Q });
  assert.deepEqual(forAcct(st({ accounts: [fresh] }), fresh), ["observe"]);
  // clock running, last observation 40 slots ago (< 75): nothing to pay for yet
  const recent = acct("Open", { lo: 101n * Q, outOfRangeSince: 9_900, oorPriceSlot: 9_950 });
  assert.deepEqual(forAcct(st({ accounts: [recent] }), recent), []);
  // 75 slots ago: due
  const due = acct("Open", { lo: 101n * Q, outOfRangeSince: 9_900, oorPriceSlot: 9_915 });
  assert.deepEqual(forAcct(st({ accounts: [due] }), due), ["observe"]);
  // expired range counts as out of range even with the mark inside
  const expired = acct("Open", { rangeExpiry: 1_000_000 });
  assert.deepEqual(forAcct(st({ accounts: [expired] }), expired), ["observe"]);
  // PendingClose that cannot be filled yet is still observed
  const pc = acct("PendingClose", { requestSlot: 9_999, hi: 99n * Q });
  assert.deepEqual(forAcct(st({ accounts: [pc] }), pc), ["observe"]);
});

test("in-range account with a running clock -> observe (resets); in range with no clock -> nothing", () => {
  const running = acct("Open", { outOfRangeSince: 9_000, oorPriceSlot: 9_980 });
  assert.deepEqual(forAcct(st({ accounts: [running] }), running), ["observe"]);
  const calm = acct("Open");
  assert.deepEqual(forAcct(st({ accounts: [calm] }), calm), []);
});

test("grace elapsed with continuous observation -> forfeit (not observe); stale observation -> observe, no forfeit", () => {
  const ok = acct("Open", { lo: 101n * Q, outOfRangeSince: 9_600, oorPriceSlot: 9_950 });
  assert.deepEqual(forAcct(st({ accounts: [ok] }), ok), ["forfeit"]);
  // grace measured by the account's own grace_slots, not the market's
  const longGrace = acct("Open", { lo: 101n * Q, outOfRangeSince: 9_600, oorPriceSlot: 9_950, graceSlots: 500 });
  assert.deepEqual(forAcct(st({ accounts: [longGrace] }), longGrace), []);
  // last observation older than maxAge: forfeit would only reset, so observe instead
  const gap = acct("Open", { lo: 101n * Q, outOfRangeSince: 9_000, oorPriceSlot: 9_500, });
  assert.deepEqual(forAcct(st({ accounts: [gap], slot: 10_000, markSlot: 9_990 }), gap), ["observe"]);
  // PendingClose is forfeited the same way
  const pc = acct("PendingClose", { requestSlot: 9_999, lo: 101n * Q, outOfRangeSince: 9_600, oorPriceSlot: 9_950 });
  assert.deepEqual(forAcct(st({ accounts: [pc] }), pc), ["forfeit"]);
  // back in range: never forfeit
  const back = acct("Open", { outOfRangeSince: 9_600, oorPriceSlot: 9_950 });
  assert.deepEqual(forAcct(st({ accounts: [back] }), back), ["observe"]);
});

test("a stale mark blocks every mark-dependent action but not sweeps", () => {
  const o = acct("Open", { lo: 101n * Q });
  const closed = acct("Closed", { closedTs: 1_000_000 - 600 });
  const s = st({ accounts: [o, closed], markSlot: 5_000 });
  assert.deepEqual(kinds(s), ["sweep"]);
});

test("closed past the settle window / forfeited past the claim window -> sweep; inside the window -> nothing", () => {
  const now = 1_000_100;
  const c1 = acct("Closed", { closedTs: now - 501 });
  const c2 = acct("Closed", { closedTs: now - 500 }); // program needs now > closed + window
  const f1 = acct("Forfeited", { closedTs: now - 1_001 });
  const f2 = acct("Forfeited", { closedTs: now - 999 });
  const s = st({ accounts: [c1, c2, f1, f2] });
  assert.deepEqual(forAcct(s, c1), ["sweep"]);
  assert.deepEqual(forAcct(s, c2), []);
  assert.deepEqual(forAcct(s, f1), ["sweep"]);
  assert.deepEqual(forAcct(s, f2), []);
});

test("plan never targets Done accounts", () => {
  const d = acct("Done", { lo: 101n * Q, outOfRangeSince: 1, oorPriceSlot: 1, closedTs: 1, requestSlot: 1 });
  assert.deepEqual(planActions(st({ accounts: [d] })), []);
});

test("crank when funding is running and old; not at rate 0 or when recent", () => {
  assert.deepEqual(kinds(st({ market: market({ ratePerHour: 5n, lastFundingTs: 1_000_100 - 301 }) })), ["crank"]);
  assert.deepEqual(kinds(st({ market: market({ ratePerHour: 5n, lastFundingTs: 1_000_100 - 10 }) })), []);
  assert.deepEqual(kinds(st({ market: market({ ratePerHour: 0n, lastFundingTs: 0 }) })), []);
});

test("idempotent: the plan after a partial success does not repeat the forfeit", () => {
  const a = acct("Open", { lo: 101n * Q, outOfRangeSince: 9_600, oorPriceSlot: 9_950 });
  const b = acct("Open", { lo: 101n * Q, outOfRangeSince: 9_600, oorPriceSlot: 9_950 });
  const first = planActions(st({ accounts: [a, b] }));
  assert.deepEqual(first.map((x) => x.kind), ["forfeit", "forfeit"]);
  // a succeeded (now Forfeited), b's tx was lost
  const second = planActions(st({ accounts: [{ ...a, status: "Forfeited", closedTs: 1_000_100 }, b] }));
  assert.deepEqual(second.map((x) => [x.kind, x.account.toBase58()]), [["forfeit", b.address.toBase58()]]);
  // and the same plan twice is the same plan (pure)
  assert.deepEqual(planActions(st({ accounts: [b] })), planActions(st({ accounts: [b] })));
});

test("usdToMarkQ64: round(usd * 2^64), rejects NaN / non-positive / non-finite / out of range", () => {
  assert.equal(usdToMarkQ64(1), Q);
  assert.equal(usdToMarkQ64(150), 150n * Q);
  assert.equal(usdToMarkQ64(0.5), Q / 2n);
  for (const bad of [NaN, 0, -1, Infinity, -Infinity, 2 ** 40, 1e-30]) assert.throws(() => usdToMarkQ64(bad), bad === 1e-30 ? /range/ : /price/);
  assert.throws(() => usdToMarkQ64("150"), /price/);
});

test("mark-bot: sets once, rate-limits to 20 s, skips unchanged and failed fetches, never sends zero/NaN", async () => {
  let t = 0, price = 150; const sent = []; let fail = false;
  const bot = new MarkBot({
    fetchUsd: async () => { if (fail) throw new Error("down"); return price; },
    send: async (q) => { sent.push(q); }, nowMs: () => t,
  });
  assert.equal(await bot.tick(), "set"); assert.deepEqual(sent, [150n * Q]);
  t = 10_000; price = 151; assert.equal(await bot.tick(), "rate-limited"); assert.equal(sent.length, 1);
  t = 20_000; price = 150; assert.equal(await bot.tick(), "unchanged"); assert.equal(sent.length, 1);
  t = 40_000; price = 150; assert.equal(await bot.tick(), "set", "heartbeat: an unchanged price is re-sent after 40 s"); assert.equal(sent.length, 2);
  t = 60_000; fail = true; assert.equal(await bot.tick(), "fetch-failed"); assert.equal(sent.length, 2);
  fail = false; price = NaN; assert.equal(await bot.tick(), "fetch-failed");
  price = 0; assert.equal(await bot.tick(), "fetch-failed");
  price = 152; assert.equal(await bot.tick(), "set"); assert.equal(sent.length, 3);
  // a failed send does not count as sent: retried next tick after the interval
  t = 80_000; price = 153; const bot2 = new MarkBot({ fetchUsd: async () => price, send: async () => { throw new Error("rpc"); }, nowMs: () => t });
  assert.equal(await bot2.tick(), "send-failed");
});

test("M3: the plan puts forfeit and observe before fills, and fills before sweeps", () => {
  const swept = acct("Closed", { closedTs: 1_000_100 - 600 });
  const filling = acct("PendingOpen", { requestSlot: 9_000 });
  const watching = acct("Open", { lo: 101n * Q });
  const forfeiting = acct("Open", { lo: 101n * Q, outOfRangeSince: 9_600, oorPriceSlot: 9_950 });
  const plan = planActions(st({ market: market({ ratePerHour: 5n, lastFundingTs: 1_000_100 - 301 }), accounts: [swept, filling, watching, forfeiting] }));
  assert.deepEqual(plan.map((a) => a.kind), ["crank", "observe", "forfeit", "fillOpen", "sweep"]);
});

test("M3: twenty permanently failing fills do not starve the forfeit that is behind them", () => {
  const fills = Array.from({ length: 25 }, () => acct("PendingOpen", { requestSlot: 9_000 }));
  const forfeiting = acct("Open", { lo: 101n * Q, outOfRangeSince: 9_600, oorPriceSlot: 9_950 });
  const plan = planActions(st({ accounts: [...fills, forfeiting] }));
  const sent = selectActions(plan, undefined, 20);
  assert.equal(sent.length, 20);
  assert.equal(sent[0].kind, "forfeit", "first in line despite being last in chain order");
});

test("M3: three non-benign failures in a row back an account off for ten passes; success or a benign no-op resets the count", () => {
  const bad = acct("PendingOpen", { requestSlot: 9_000 }), good = acct("PendingOpen", { requestSlot: 9_000 });
  const plan = planActions(st({ accounts: [bad, good] }));
  const b = new KeeperBackoff();
  const pass = (fail) => {
    b.beginPass();
    const sel = selectActions(plan, b, 20);
    for (const a of sel) if (a.account.equals(bad.address)) b.record(a.account, fail);
    return sel.filter((a) => a.account.equals(bad.address)).length;
  };
  assert.equal(BACKOFF_FAILURES, 3);
  assert.equal(BACKOFF_PASSES, 10);
  assert.equal(pass(true), 1);
  assert.equal(pass(true), 1);
  assert.equal(pass(false), 1, "a benign / successful pass resets the streak");
  assert.equal(pass(true), 1);
  assert.equal(pass(true), 1);
  assert.equal(pass(true), 1, "third in a row");
  for (let i = 0; i < 10; i++) assert.equal(pass(true), 0, `skipped pass ${i + 1}`);
  assert.equal(pass(true), 1, "tried again after ten passes");
  // the healthy account was never skipped
  b.beginPass();
  assert.ok(selectActions(plan, b, 20).some((a) => a.account.equals(good.address)));
  // crank (no account) is never backed off
  assert.equal(selectActions([{ kind: "crank" }], b, 20).length, 1);
});
