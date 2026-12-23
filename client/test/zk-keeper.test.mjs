import test from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { planActions, usdToMarkQ64, MarkBot, KeeperBackoff, selectActions, BACKOFF_FAILURES, BACKOFF_PASSES, afterMarksPosted, KeeperUsdcAccounts, forEachLimited } from "../dist/zk/keeper.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";

const Q = 1n << 64n;
const market = (o = {}) => ({
  id: 1, usdcMint: Keypair.generate().publicKey, maxMarkAgeSlots: 150, fillDelaySlots: 2, openWindowSlots: 100,
  ratePerHour: 0n, lastFundingTs: 1_000_000, ...o,
});
const acct = (status, o = {}) => ({
  address: Keypair.generate().publicKey, status, requestSlot: 0, graceSlots: 300, outOfRangeSince: 0, oorPriceSlot: 0,
  rangeExpiry: 2_000_000, lo: 90n * Q, hi: 110n * Q, closedTs: 0, claimWindowSecs: 1000, settleWindowSecs: 500, ...o,
});
/** A market extension whose ring holds `entries` ([slot, q64] pairs, oldest first). */
const ring = (entries, o = {}) => {
  const marks = Array.from({ length: 64 }, () => ({ slot: 0, q64: 0n }));
  entries.forEach(([slot, q64], i) => { marks[i % 64] = { slot, q64 }; });
  return { initSlot: 0, markSeq: entries.length, marks, insLent: 0n, sweepAmount: 0n, sweepEta: 0, ...o };
};
// The default ring has a mark at 8_950 and one at 9_950: a request before either has its fill price.
const st = (o = {}) => ({ slot: 10_000, now: 1_000_100, mark: 100n * Q, markSlot: 9_990, market: market(), accounts: [], ext: ring([[8_950, 100n * Q], [9_950, 100n * Q]]), ...o });
const kinds = (s) => planActions(s).map((a) => a.kind);
const forAcct = (s, a) => planActions(s).filter((x) => x.account && x.account.equals(a.address)).map((x) => x.kind);

test("pending open past the delay -> fillOpen once the ring has its fill price; before the delay or before any later mark -> nothing", () => {
  const a = acct("PendingOpen", { requestSlot: 9_900 });
  assert.deepEqual(forAcct(st({ accounts: [a] }), a), ["fillOpen"]);
  const early = acct("PendingOpen", { requestSlot: 9_999 });
  assert.deepEqual(forAcct(st({ accounts: [early] }), early), []);
  // nothing posted after the request yet, inside the window: wait
  const waiting = acct("PendingOpen", { requestSlot: 9_960 });
  assert.deepEqual(forAcct(st({ accounts: [waiting] }), waiting), []);
  // no extension read: nothing (the program needs it)
  assert.deepEqual(forAcct(st({ accounts: [a], ext: undefined }), a), []);
});

test("OC-07: plans fillOpen for the late path and for no-mark refunds, and no longer waits for a fresh price", () => {
  // The fill price (9_950) is inside the window, the window is over: the late path opens and requests the close in one call.
  const late = acct("PendingOpen", { requestSlot: 9_890 });
  assert.deepEqual(forAcct(st({ accounts: [late], slot: 10_050 }), late), ["fillOpen"]);
  // No mark in the window (the next one came after it): refund in full.
  const missed = acct("PendingOpen", { requestSlot: 8_960 });
  assert.deepEqual(forAcct(st({ accounts: [missed] }), missed), ["fillOpen"]);
  // No mark at all after the request and the window is over: refund in full, even with a stale current mark.
  const dead = acct("PendingOpen", { requestSlot: 9_960 });
  assert.deepEqual(forAcct(st({ accounts: [dead], slot: 10_100, markSlot: 1 }), dead), ["fillOpen"]);
  // A stale current mark does not hold a fill back: the ring decides.
  const a = acct("PendingOpen", { requestSlot: 9_900 });
  assert.deepEqual(forAcct(st({ accounts: [a], markSlot: 1 }), a), ["fillOpen"]);
});

test("OC-07: a ring that wrapped past the request is left to the authority's resolve_stuck_open, and only when asked and past the stuck delay", () => {
  const entries = Array.from({ length: 70 }, (_, i) => [5_000 + i, 100n * Q]);
  const ext = ring(entries);
  const a = acct("PendingOpen", { requestSlot: 4_000 });
  assert.deepEqual(forAcct(st({ accounts: [a], ext }), a), []);
  assert.deepEqual(forAcct(st({ accounts: [a], ext, resolveStuck: true }), a), [], "not stuck long enough");
  assert.deepEqual(forAcct(st({ accounts: [a], ext, resolveStuck: true, slot: 4_102 + 216_001 }), a), ["resolveStuck"]);
});

test("pending close past the delay with a newer price -> fillClose", () => {
  const a = acct("PendingClose", { requestSlot: 9_900 });
  assert.deepEqual(forAcct(st({ accounts: [a] }), a), ["fillClose"]);
  const early = acct("PendingClose", { requestSlot: 9_999 });
  assert.deepEqual(forAcct(st({ accounts: [early] }), early), []);
});

test("out-of-range account: observe when the clock is not started, then every new price", () => {
  const fresh = acct("Open", { lo: 101n * Q });
  assert.deepEqual(forAcct(st({ accounts: [fresh] }), fresh), ["observe"]);
  // clock running and the current price already observed: nothing to pay for
  const seen = acct("Open", { lo: 101n * Q, outOfRangeSince: 9_900, oorPriceSlot: 9_990 });
  assert.deepEqual(forAcct(st({ accounts: [seen] }), seen), []);
  // any newer price is observed, even 40 slots on: waiting for maxAge/2 could skip it, and if the next price then comes more than
  // maxAge after the last observed one the program restarts a grace clock that was really continuous
  const recent = acct("Open", { lo: 101n * Q, outOfRangeSince: 9_900, oorPriceSlot: 9_950 });
  assert.deepEqual(forAcct(st({ accounts: [recent] }), recent), ["observe"]);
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
  assert.deepEqual(forAcct(st({ accounts: [longGrace] }), longGrace), ["observe"], "not yet: the newer price is observed instead");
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
  const bot = new MarkBot({ allowUnchecked: true,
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
  t = 80_000; price = 153; const bot2 = new MarkBot({ allowUnchecked: true, fetchUsd: async () => price, send: async () => { throw new Error("rpc"); }, nowMs: () => t });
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

// ---- multi-market keeper ------------------------------------------------------------------------------------------------------------
import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { MultiMarkBot, chunkIxsBySize, groupAccountsByMarket, resolveSources } from "../dist/zk/keeper.js";

const signerKey = Keypair.generate().publicKey;
const other = Keypair.generate().publicKey;
const mk = (auth = signerKey, priceSource = { kind: "authority" }) => ({ authority: auth, priceSource });
const markets = (m) => new Map(Object.entries(m).map(([k, v]) => [Number(k), v]));
const hlMap = (o = { SOL: 150, BTC: 60000, ETH: 3000 }) => async () => new Map(Object.entries(o));
const paperRow = (o = {}) => ({ markQ64: (1000n * Q).toString(), decimals: 6, quoteAgeMs: 1000, tradable: false, ...o });
const MINT = Keypair.generate().publicKey.toBase58();
function bot(sources, o = {}) {
  const sent = [], logs = [];
  let t = 1_000_000;
  const b = new MultiMarkBot({
    sources: new Map(sources), signer: signerKey, hlMids: o.hl ?? hlMap(), paperMarkets: o.paper ?? (async () => new Map([[MINT, paperRow()]])),
    send: o.send ?? (async (marks) => { sent.push(marks); }), nowMs: () => t, log: (m) => logs.push(m),
  });
  return { b, sent, logs, advance: (ms) => { t += ms; } };
}
const flat = (sent) => sent.flat().map((m) => [m.marketId, m.markQ64]);

test("multi mark-bot: hl and paper markets all post in ONE batch with the Q64 USD marks", async () => {
  let hlCalls = 0;
  const { b, sent } = bot([[1, { kind: "hl", coin: "SOL" }], [2, { kind: "hl", coin: "BTC" }], [4, { kind: "paper", mint: MINT }]], { hl: async () => { hlCalls++; return hlMap()(); } });
  const r = await b.tick(markets({ 1: mk(), 2: mk(), 4: mk() }));
  assert.deepEqual(r.posted, [1, 2, 4]);
  assert.equal(sent.length, 1);
  assert.equal(hlCalls, 1);
  assert.deepEqual(flat(sent), [[1, usdToMarkQ64(150)], [2, usdToMarkQ64(60000)], [4, usdToMarkQ64(150)]]); // 1000 lamports/base unit, 6 decimals => 1 SOL => 150 USD
});

test("multi mark-bot: a paper mint missing from the service, or a stale quote, skips only that market", async () => {
  const gone = Keypair.generate().publicKey.toBase58();
  const { b, sent } = bot([[1, { kind: "hl", coin: "SOL" }], [4, { kind: "paper", mint: gone }], [5, { kind: "paper", mint: MINT }]],
    { paper: async () => new Map([[MINT, paperRow()]]) });
  const r = await b.tick(markets({ 1: mk(), 4: mk(), 5: mk() }));
  assert.deepEqual(r.posted, [1, 5]);
  assert.deepEqual(flat(sent).map((x) => x[0]), [1, 5]);
  const s2 = bot([[1, { kind: "hl", coin: "SOL" }], [5, { kind: "paper", mint: MINT }]], { paper: async () => new Map([[MINT, paperRow({ quoteAgeMs: 30_000 })]]) });
  assert.deepEqual((await s2.b.tick(markets({ 1: mk(), 5: mk() }))).posted, [1]);
});

test("multi mark-bot: paper service down -> paper markets skip, hl markets keep posting; hl down -> nothing posts for hl or paper", async () => {
  const a = bot([[1, { kind: "hl", coin: "SOL" }], [5, { kind: "paper", mint: MINT }]], { paper: async () => { throw new Error("down"); } });
  assert.deepEqual((await a.b.tick(markets({ 1: mk(), 5: mk() }))).posted, [1]);
  const h = bot([[1, { kind: "hl", coin: "SOL" }], [5, { kind: "paper", mint: MINT }]], { hl: async () => { throw new Error("hl down"); } });
  assert.deepEqual((await h.b.tick(markets({ 1: mk(), 5: mk() }))).posted, []);
  assert.equal(h.sent.length, 0);
});

test("multi mark-bot: a market whose authority is not the signer is excluded and logged ONCE; the rest still post", async () => {
  const { b, sent, logs, advance } = bot([[1, { kind: "hl", coin: "SOL" }], [2, { kind: "hl", coin: "BTC" }]]);
  const m = markets({ 1: mk(), 2: mk(other) });
  assert.deepEqual((await b.tick(m)).posted, [1]);
  advance(45_000); // past the heartbeat
  await b.tick(m);
  assert.deepEqual(flat(sent).map((x) => x[0]), [1, 1]);
  assert.equal(logs.filter((l) => l.includes("authority")).length, 1);
});

test("item 12: a market whose price source is not Authority is excluded and logged ONCE, even when the authority matches; the rest still post", async () => {
  const { b, sent, logs, advance } = bot([[1, { kind: "hl", coin: "SOL" }], [2, { kind: "hl", coin: "BTC" }], [3, { kind: "hl", coin: "ETH" }]]);
  const perps = { kind: "perps", key: Keypair.generate().publicKey };
  const m = markets({ 1: mk(), 2: mk(signerKey, perps), 3: { authority: signerKey } }); // 3: price source unknown, so not trusted either
  assert.deepEqual((await b.tick(m)).posted, [1]);
  advance(45_000);
  assert.deepEqual((await b.tick(m)).posted, [1]);
  assert.deepEqual(flat(sent).map((x) => x[0]), [1, 1], "no set_mark is ever sent for the others");
  assert.equal(logs.filter((l) => /market 2/.test(l) && /price source/.test(l)).length, 1, logs.join("|"));
  assert.equal(logs.filter((l) => /market 3/.test(l) && /price source/.test(l)).length, 1);
  // a market that fails both checks is logged for the authority (the first check) and not twice for the same market per reason
  const both = bot([[1, { kind: "hl", coin: "SOL" }]]);
  assert.deepEqual((await both.b.tick(markets({ 1: mk(other, perps) }))).posted, []);
  assert.equal(both.logs.length, 1);
});

test("multi mark-bot: a market missing on chain is skipped; per-market rate limit, unchanged skip and heartbeat", async () => {
  const { b, sent, advance } = bot([[1, { kind: "hl", coin: "SOL" }], [2, { kind: "hl", coin: "BTC" }]]);
  assert.deepEqual((await b.tick(markets({ 1: mk() }))).posted, [1]);       // market 2 not on chain
  assert.deepEqual((await b.tick(markets({ 1: mk() }))).posted, []);        // rate limited
  advance(21_000);
  assert.deepEqual((await b.tick(markets({ 1: mk(), 2: mk() }))).posted, [2]); // 1 unchanged, 2 new
  advance(21_000);
  assert.deepEqual((await b.tick(markets({ 1: mk(), 2: mk() }))).posted, [1]); // 1 heartbeat (42 s since its post), 2 unchanged after 21 s
  assert.equal(sent.length, 3);
});

test("multi mark-bot: a failed send is not recorded, so the next pass retries", async () => {
  let fail = true;
  const { b, advance } = bot([[1, { kind: "hl", coin: "SOL" }]], { send: async () => { if (fail) throw new Error("rpc"); } });
  assert.deepEqual((await b.tick(markets({ 1: mk() }))).posted, []);
  fail = false;
  advance(1_000);
  assert.deepEqual((await b.tick(markets({ 1: mk() }))).posted, [1]);
});

test("chunkIxsBySize: N set_mark-shaped ixs fit in <= ceil(N/k) transactions, all within the size limit and in order", () => {
  const prog = Keypair.generate().publicKey;
  const ixs = Array.from({ length: 50 }, (_, i) => new TransactionInstruction({
    programId: prog, keys: [{ pubkey: signerKey, isSigner: true, isWritable: false }, { pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: true }], data: Buffer.alloc(24, i),
  }));
  const chunks = chunkIxsBySize(signerKey, ixs);
  const k = Math.max(...chunks.map((c) => c.length));
  assert.ok(k >= 10, `k=${k}`);
  assert.ok(chunks.length <= Math.ceil(50 / k) + 0 && chunks.length >= 2);
  assert.deepEqual(chunks.flat(), ixs);
  assert.equal(chunkIxsBySize(signerKey, ixs.slice(0, 3)).length, 1);
  assert.deepEqual(chunkIxsBySize(signerKey, []), []);
});

test("groupAccountsByMarket: one scan's rows are grouped by their market key", () => {
  const m1 = Keypair.generate().publicKey, m2 = Keypair.generate().publicKey;
  const row = (market) => ({ address: Keypair.generate().publicKey, market });
  const rows = [row(m1), row(m2), row(m1)];
  const g = groupAccountsByMarket(rows);
  assert.equal(g.get(m1.toBase58()).length, 2);
  assert.equal(g.get(m2.toBase58()).length, 1);
});

test("resolveSources: --sources / env, and the old --market + --mark-bot is 1:hl:SOL", () => {
  assert.deepEqual([...resolveSources({ sources: "1:hl:SOL,2:hl:BTC" }, {}).sources.keys()], [1, 2]);
  assert.deepEqual([...resolveSources({}, { ZK_MARKET_SOURCES: "3:hl:ETH" }).sources.keys()], [3]);
  const old = resolveSources({ market: "1", "mark-bot": true }, {});
  assert.deepEqual(old.sources.get(1), { kind: "hl", coin: "SOL" });
  assert.deepEqual(old.marketIds, [1]);
  const keeperOnly = resolveSources({ market: "2" }, {});
  assert.equal(keeperOnly.sources.size, 0);
  assert.deepEqual(keeperOnly.marketIds, [2]);
  assert.throws(() => resolveSources({}, {}), /--sources|--market/);
  assert.throws(() => resolveSources({ sources: "1:hl:SOL,bad" }, {}), /ZK_MARKET_SOURCES/);
});

test("multi mark-bot: a fixed source posts its held price with no feeds at all, and re-posts at the heartbeat so the mark stays fresh", async () => {
  let hl = 0, paper = 0;
  const { b, sent, advance } = bot([[4, { kind: "fixed", usd: 0.0031 }]], { hl: async () => { hl++; throw new Error("down"); }, paper: async () => { paper++; throw new Error("down"); } });
  assert.deepEqual((await b.tick(markets({ 4: mk() }))).posted, [4]);
  assert.deepEqual(flat(sent), [[4, usdToMarkQ64(0.0031)]]);
  advance(12_000); // inside the heartbeat, price unchanged: nothing
  assert.deepEqual((await b.tick(markets({ 4: mk() }))).posted, []);
  advance(45_000); // past the heartbeat: re-posted
  assert.deepEqual((await b.tick(markets({ 4: mk() }))).posted, [4]);
  assert.equal(hl + paper, 0, "no price feed is called for fixed sources");
});

test("multi mark-bot: a fixed market is held while the others follow their feeds", async () => {
  const { b, sent } = bot([[1, { kind: "hl", coin: "SOL" }], [4, { kind: "fixed", usd: 0.0031 }]]);
  assert.deepEqual((await b.tick(markets({ 1: mk(), 4: mk() }))).posted, [1, 4]);
  assert.deepEqual(flat(sent), [[1, usdToMarkQ64(150)], [4, usdToMarkQ64(0.0031)]]);
});

// ---- F1 -------------------------------------------------------------------------------------------------------------------------
import { loadKeeperKeypair } from "../dist/zk/keeper.js";
import { writeFileSync as wfs, mkdtempSync as mkd } from "node:fs";
import { tmpdir as td } from "node:os";
import { join as jn } from "node:path";
test("F1: the keeper key loader gives generic errors that never quote the file", () => {
  const dir = mkd(jn(td(), "zkk-"));
  const good = jn(dir, "good.json");
  const kp = Keypair.generate(); wfs(good, JSON.stringify(Array.from(kp.secretKey)));
  assert.equal(loadKeeperKeypair(good).publicKey.toBase58(), kp.publicKey.toBase58());
  for (const [name, body] of [["garbage", "super-secret-contents {oops"], ["short", "[1,2,3]"], ["obj", '{"a":"super-secret-contents"}'], ["str", '"super-secret-contents"']]) {
    const p = jn(dir, name); wfs(p, body);
    let msg = ""; try { loadKeeperKeypair(p); } catch (e) { msg = String(e.message); }
    assert.match(msg, /keeper keypair file is not a valid Solana keypair/, name);
    assert.ok(!msg.includes("super-secret") && !msg.includes("oops"), `${name}: the file's contents are not quoted`);
  }
  assert.throws(() => loadKeeperKeypair(jn(dir, "missing.json")), /missing or unreadable/);
});

test("after the mark-bot posts, the plan uses a slot read after the fresh marks, so the market is not skipped that pass", async () => {
  const a = acct("Open", { lo: 102n * Q });
  const before = { slot: 10_000, now: 1_000_100, markets: new Map([[1, market({ markQ64: 100n * Q, markSlot: 9_000 })]]), accounts: new Map([[1, [a]]]), missing: [] };
  const plan = (sc) => { const m = sc.markets.get(1); return planActions({ slot: sc.slot, now: sc.now, mark: m.markQ64, markSlot: m.markSlot, market: m, accounts: sc.accounts.get(1), ext: ring([]) }).map((x) => x.kind); };
  assert.deepEqual(plan(before), [], "the scan's own mark is stale");
  const posted = market({ markQ64: 101n * Q, markSlot: 10_003 });
  const order = [];
  const after = await afterMarksPosted(before,
    async () => { order.push("markets"); return { markets: new Map([[1, posted]]), missing: [] }; },
    async () => { order.push("clock"); return { slot: 10_004, now: 1_000_102 }; });
  assert.deepEqual(order, ["markets", "clock"], "the slot is read after the markets");
  assert.equal(after.slot, 10_004);
  assert.equal(after.now, 1_000_102);
  assert.equal(after.accounts, before.accounts, "accounts are kept from the scan");
  assert.deepEqual(plan(after), ["observe"]);
  // The old way (fresh marks, the scan's older slot) saw the new mark as from the future and planned nothing.
  assert.deepEqual(plan({ ...before, markets: new Map([[1, posted]]) }), []);
});

test("reward accounts: a market added after the keeper starts gets the keeper's USDC account on the next pass; a mint is set up once", async () => {
  const owner = Keypair.generate().publicKey, usdc = Keypair.generate().publicKey, other = Keypair.generate().publicKey;
  const created = [], logs = [];
  const r = new KeeperUsdcAccounts({ owner, log: (m) => logs.push(m), create: async (mint, ata) => { created.push([mint.toBase58(), ata.toBase58()]); } });
  // startup: no market exists yet (markets 2 to 8 are created later), so nothing is made
  assert.deepEqual(await r.ensure([]), []);
  assert.equal(r.has(usdc), false);
  // market 2 appears: its mint's account is created, as the owner's associated token account
  assert.deepEqual((await r.ensure([{ id: 2, usdcMint: usdc }])).map(String), [usdc.toBase58()]);
  assert.deepEqual(created, [[usdc.toBase58(), getAssociatedTokenAddressSync(usdc, owner).toBase58()]]);
  assert.equal(r.has(usdc), true);
  // later passes, and more markets on the same mint, cost nothing; a market on a new mint gets its own account
  assert.deepEqual(await r.ensure([{ id: 2, usdcMint: usdc }, { id: 3, usdcMint: usdc }]), []);
  assert.deepEqual((await r.ensure([{ id: 3, usdcMint: usdc }, { id: 4, usdcMint: other }])).map(String), [other.toBase58()]);
  assert.equal(created.length, 2);
});

test("reward accounts: a failed create is logged once, tried once per pass for its mint, and retried until it works", async () => {
  const owner = Keypair.generate().publicKey, usdc = Keypair.generate().publicKey;
  let fail = true, calls = 0;
  const logs = [];
  const r = new KeeperUsdcAccounts({ owner, log: (m) => logs.push(m), create: async () => { calls++; if (fail) throw new Error("rpc down\nmore detail"); } });
  const ms = [{ id: 2, usdcMint: usdc }, { id: 3, usdcMint: usdc }];
  assert.deepEqual(await r.ensure(ms), [], "never throws");
  assert.equal(calls, 1, "one try per mint per pass, however many markets share it");
  await r.ensure(ms);
  assert.equal(calls, 2, "retried on the next pass");
  assert.equal(logs.filter((m) => m.includes("not created yet")).length, 1, "the failure is logged once");
  assert.ok(!logs.join("\n").includes("more detail"), "only the first line of the error is logged");
  fail = false;
  assert.equal((await r.ensure(ms)).length, 1);
  assert.equal(r.has(usdc), true);
  await r.ensure(ms);
  assert.equal(calls, 3, "not created again once it worked");
});

// ---- Pyth-priced markets ------------------------------------------------------------------------------------------------------------
import { pythQ64, pythFeedAccount, readPythMark, feedIdHex, PYTH_RECEIVER } from "../dist/zk/pythmark.js";
import { marketView, priceAccounts, withPythMarks, feedsNeedingPush, PythFeedPusher, sourceMismatch, PYTH_PUSH_MIN_INTERVAL_MS, pythKeyProblem } from "../dist/zk/keeper.js";
import { parseSources } from "../dist/zk/sources.js";

const SOL_FEED = Buffer.from("ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d", "hex");
const BTC_FEED = Buffer.alloc(32, 7);
/** A PriceUpdateV2 as the Pyth receiver lays it out (134 bytes), $150.00000000 with a 1% confidence interval by default. */
function update({ feed = SOL_FEED, price = 15_000_000_000n, conf = 150_000_000n, exponent = -8, publish = 1_000_090, slot = 9_990, verification = 1 } = {}) {
  const d = Buffer.alloc(134);
  Buffer.from([34, 241, 35, 99, 157, 126, 244, 205]).copy(d, 0);
  d[40] = verification;
  feed.copy(d, 41);
  d.writeBigInt64LE(price, 73);
  d.writeBigUInt64LE(conf, 81);
  d.writeInt32LE(exponent, 89);
  d.writeBigInt64LE(BigInt(publish), 93);
  d.writeBigInt64LE(BigInt(publish - 1), 101);
  d.writeBigUInt64LE(BigInt(slot), 125);
  return d;
}
const feedInfo = (o) => ({ owner: PYTH_RECEIVER, data: update(o) });
const rawMarket = (priceSource, o = {}) => ({
  id: 5, authority: other, usdcMint: Keypair.generate().publicKey, priceSource, maxMarkAgeSlots: 150, fillDelaySlots: 2, openWindowSlots: 100,
  ratePerHour: 0, lastFundingTs: 1_000_000, markQ64: 123, markSlot: 77, ...o,
});
const pythView = (o = {}) => withPythMarks(new Map([[5, marketView(rawMarket({ pyth: [Array.from(SOL_FEED)] }))]]),
  new Map([[pythFeedAccount(SOL_FEED).toBase58(), feedInfo(o)]])).get(5);

test("pyth: the Q64 conversion matches the program's pyth_q64", () => {
  assert.equal(pythQ64(100_000_000n, -8), Q, "$1.00000000");
  assert.equal(pythQ64(9_712_345_678_901n, -8), (9_712_345_678_901n << 64n) / 100_000_000n, "BTC-sized");
  assert.equal(pythQ64(3n, 2), 300n * Q);
  assert.equal(pythQ64(1n, -20), null, "rounds to 0");
  assert.equal(pythQ64(1n, 10), null, "10^10 is over 2^32 whole units");
  assert.equal(pythQ64(2n ** 63n - 1n, 30), null);
  assert.equal(pythQ64(0n, 0), null);
  assert.equal(pythQ64(-5n, 0), null);
  assert.equal(pythQ64(1n, -(2 ** 31)), null);
});

test("pyth: the feed account is the push oracle's shard-0 PDA (the sponsored SOL/USD account)", () => {
  assert.equal(pythFeedAccount(SOL_FEED).toBase58(), "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
  assert.notEqual(pythFeedAccount(SOL_FEED, 1).toBase58(), pythFeedAccount(SOL_FEED).toBase58());
  assert.equal(feedIdHex(SOL_FEED), "0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d");
});

test("pyth: the feed account is read as the program reads it, and anything it refuses gives no price", () => {
  const ok = readPythMark(feedInfo(), SOL_FEED);
  assert.deepEqual(ok, { ok: true, mark: { markQ64: 150n * Q, markSlot: 9_990, markTs: 1_000_090 } });
  assert.deepEqual(readPythMark(null, SOL_FEED), { ok: false, reason: "missing" });
  assert.deepEqual(readPythMark({ owner: other, data: update() }, SOL_FEED), { ok: false, reason: "missing" }, "not owned by the Pyth receiver");
  const bad = (o, d) => assert.deepEqual(readPythMark(d ?? feedInfo(o), SOL_FEED), { ok: false, reason: "bad" }, String(Object.keys(o ?? {})));
  bad({ verification: 0 });
  bad({ feed: BTC_FEED });
  bad({ price: 0n });
  bad({ price: -1n });
  bad({ conf: 300_000_001n }); // just over 2% of the price
  bad({ exponent: 30 });       // past the mark range
  bad(undefined, { owner: PYTH_RECEIVER, data: update().subarray(0, 132) });
  const wrongDisc = update(); wrongDisc[0] ^= 1;
  bad(undefined, { owner: PYTH_RECEIVER, data: wrongDisc });
  assert.equal(readPythMark(feedInfo({ conf: 300_000_000n }), SOL_FEED).ok, true, "exactly 2% is allowed");
});

test("pyth: a Pyth market's view takes its mark from the feed account, and its instructions get that account", () => {
  const raw = marketView(rawMarket({ pyth: [Array.from(SOL_FEED)] }));
  assert.equal(raw.priceSource.kind, "pyth");
  assert.equal(raw.priceSource.account.toBase58(), "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
  assert.equal(raw.markQ64, undefined, "the market's own mark field is not used for a Pyth market");
  assert.deepEqual(priceAccounts(raw).map(String), ["7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE"]);
  const v = pythView();
  assert.equal(v.markQ64, 150n * Q);
  assert.equal(v.markSlot, 9_990);
  assert.equal(v.markTs, 1_000_090);
  assert.equal(v.pythStatus, "ok");
  const gone = withPythMarks(new Map([[5, raw]]), new Map()).get(5);
  assert.equal(gone.markQ64, 0n);
  assert.equal(gone.pythStatus, "missing");
  // the other sources are unchanged
  const auth = marketView(rawMarket({ authority: {} }));
  assert.deepEqual([auth.priceSource, auth.markQ64, auth.markSlot, priceAccounts(auth)], [{ kind: "authority" }, 123n, 77, undefined]);
  const perpsKey = Keypair.generate().publicKey;
  assert.deepEqual(priceAccounts(marketView(rawMarket({ perpsMarket: [perpsKey] }))), [perpsKey]);
  assert.equal(withPythMarks(new Map([[1, auth]]), new Map()).get(1), auth);
});

test("pyth: a fill needs a price posted in a later slot AND published after the request's time", () => {
  const m = pythView();
  const s = (accounts, o = {}) => st({ market: m, mark: m.markQ64, markSlot: m.markSlot, markTs: m.markTs, accounts, ...o });
  const a = acct("PendingOpen", { requestSlot: 9_900, closedTs: 1_000_000 });
  assert.deepEqual(forAcct(s([a]), a), ["fillOpen"]);
  // posted in a later slot but published before the request (an old update landing late): the program refuses it
  const late = acct("PendingOpen", { requestSlot: 9_900, closedTs: 1_000_090 });
  assert.deepEqual(forAcct(s([late]), late), []);
  const c = acct("PendingClose", { requestSlot: 9_900, closedTs: 1_000_000, lo: 140n * Q, hi: 160n * Q });
  assert.deepEqual(forAcct(s([c]), c), ["fillClose"]);
  const cl = acct("PendingClose", { requestSlot: 9_900, closedTs: 1_000_095, lo: 140n * Q, hi: 160n * Q });
  assert.notDeepEqual(forAcct(s([cl]), cl), ["fillClose"]);
});

test("pyth: a price published over 120 s ago (or over 5 s ahead) blocks every price action, but the stale-deadline refund still runs", () => {
  const m = pythView();
  const s = (accounts, markTs) => st({ market: m, mark: m.markQ64, markSlot: m.markSlot, markTs, accounts });
  const oor = acct("Open", { lo: 151n * Q });
  assert.deepEqual(forAcct(s([oor], 1_000_100 - 120), oor), ["observe"], "120 s is still fresh");
  assert.deepEqual(forAcct(s([oor], 1_000_100 - 121), oor), []);
  assert.deepEqual(forAcct(s([oor], 1_000_106), oor), [], "from the future");
  const fill = acct("PendingOpen", { requestSlot: 9_900, closedTs: 1_000_000 });
  assert.deepEqual(forAcct(s([fill], 1_000_100 - 121), fill), []);
  const dead = acct("PendingOpen", { requestSlot: 1_000, closedTs: 1_000_000 });
  assert.deepEqual(forAcct(s([dead], 1_000_100 - 121), dead), ["fillOpen"]);
});

test("pyth: feeds are pushed when missing, older than 15 s, or a request past its delay waits for a newer price", () => {
  const scan = (m, accounts = []) => ({ slot: 10_000, now: 1_000_100, markets: new Map([[5, m]]), accounts: new Map([[5, accounts]]) });
  const hex = feedIdHex(SOL_FEED);
  assert.deepEqual(feedsNeedingPush(scan(pythView())), [], "fresh, nothing waiting");
  assert.deepEqual(feedsNeedingPush(scan(pythView({ publish: 1_000_084 }))), [hex], "16 s old");
  assert.deepEqual(feedsNeedingPush(scan(pythView({ publish: 1_000_085 }))), [], "15 s old");
  assert.deepEqual(feedsNeedingPush(scan(pythView({ verification: 0 }))), [hex], "refused");
  const raw = marketView(rawMarket({ pyth: [Array.from(SOL_FEED)] }));
  assert.deepEqual(feedsNeedingPush(scan(withPythMarks(new Map([[5, raw]]), new Map()).get(5))), [hex], "missing");
  assert.deepEqual(feedsNeedingPush(scan(pythView(), [acct("PendingOpen", { requestSlot: 9_995, closedTs: 1_000_000 })])), [hex], "posted no later than the request");
  assert.deepEqual(feedsNeedingPush(scan(pythView(), [acct("PendingClose", { requestSlot: 9_900, closedTs: 1_000_095 })])), [hex], "published before the request");
  assert.deepEqual(feedsNeedingPush(scan(pythView(), [acct("PendingOpen", { requestSlot: 9_999, closedTs: 1_000_099 })])), [], "still inside the fill delay");
  assert.deepEqual(feedsNeedingPush(scan(pythView(), [acct("PendingOpen", { requestSlot: 9_900, closedTs: 1_000_000 })])), [], "the current price fills it");
  assert.deepEqual(feedsNeedingPush({ ...scan(pythView({ publish: 1 })), markets: new Map([[5, pythView({ publish: 1 })], [6, { ...pythView({ publish: 1 }), id: 6 }], [1, marketView(rawMarket({ authority: {} }))]]) }), [hex], "each feed once; other markets never");
});

test("pyth: the pusher pushes each due feed at most every 10 s (failed tries included) and reports what it pushed", async () => {
  let t = 0, fail = false;
  const posts = [], logs = [];
  const p = new PythFeedPusher({ post: async (ids) => { posts.push(ids); if (fail) throw new Error("hermes down"); }, nowMs: () => t, log: (m) => logs.push(m) });
  const stale = { slot: 10_000, now: 1_000_100, markets: new Map([[5, pythView({ publish: 1 })]]), accounts: new Map() };
  const hex = feedIdHex(SOL_FEED);
  assert.deepEqual(await p.tick(stale), [hex]);
  assert.deepEqual(await p.tick(stale), [], "rate limited");
  t += PYTH_PUSH_MIN_INTERVAL_MS;
  fail = true;
  assert.deepEqual(await p.tick(stale), [], "a failed push reports nothing");
  assert.ok(logs.some((l) => l.includes("push failed")));
  t += 1;
  assert.deepEqual(await p.tick(stale), [], "a failed try is rate limited too");
  t += PYTH_PUSH_MIN_INTERVAL_MS;
  fail = false;
  assert.deepEqual(await p.tick(stale), [hex]);
  assert.deepEqual(await p.tick({ ...stale, markets: new Map([[5, pythView()]]) }), [], "nothing due");
  assert.equal(posts.length, 3);
});

test("pyth: the mark-bot never posts for a Pyth market or a pyth source", async () => {
  const { b, sent, logs } = bot([[1, { kind: "hl", coin: "SOL" }], [2, { kind: "hl", coin: "BTC" }], [5, { kind: "pyth", feedId: feedIdHex(SOL_FEED) }]]);
  const r = await b.tick(markets({ 1: mk(), 2: { authority: signerKey, priceSource: { kind: "pyth" } }, 5: { authority: signerKey, priceSource: { kind: "pyth" } } }));
  assert.deepEqual(r.posted, [1]);
  assert.deepEqual(flat(sent).map((x) => x[0]), [1]);
  assert.equal(logs.filter((l) => l.includes("market 2") && l.includes("pyth-priced")).length, 1);
  // only pyth sources: no price feed is even fetched
  let hl = 0;
  const only = bot([[5, { kind: "pyth", feedId: feedIdHex(SOL_FEED) }]], { hl: async () => { hl++; return new Map(); } });
  assert.deepEqual((await only.b.tick(markets({ 5: { authority: signerKey, priceSource: { kind: "pyth" } } }))).posted, []);
  assert.equal(hl, 0);
});

test("pyth: sources take id:pyth:FEED_ID, and a market configured with another feed (or not Pyth-priced) is caught", () => {
  const hex = feedIdHex(SOL_FEED);
  assert.deepEqual([...parseSources(`1:hl:SOL,5:pyth:${hex.toUpperCase().replace("0X", "0x")}`)], [[1, { kind: "hl", coin: "SOL" }], [5, { kind: "pyth", feedId: hex }]]);
  assert.throws(() => parseSources("5:pyth:SOL"), /Pyth feed id/);
  assert.throws(() => parseSources(`5:pyth:0x${"0".repeat(64)}`), /Pyth feed id/);
  assert.throws(() => parseSources(`5:pyth:${hex}00`), /Pyth feed id/);
  const m = pythView();
  assert.equal(sourceMismatch({ kind: "pyth", feedId: hex }, m), null);
  assert.equal(sourceMismatch(undefined, m), null);
  assert.equal(sourceMismatch({ kind: "hl", coin: "SOL" }, m), null);
  assert.match(sourceMismatch({ kind: "pyth", feedId: feedIdHex(BTC_FEED) }, m), /another Pyth feed/);
  assert.match(sourceMismatch({ kind: "pyth", feedId: hex }, marketView(rawMarket({ authority: {} }))), /not/);
});

test("pyth: fills and forfeits wait for a price published in the last 30 s; observations still take up to 120 s", () => {
  const m = pythView();
  const s = (accounts, markTs) => st({ market: m, mark: m.markQ64, markSlot: m.markSlot, markTs, accounts });
  const open = acct("PendingOpen", { requestSlot: 9_900, closedTs: 1_000_000 });
  const close = acct("PendingClose", { requestSlot: 9_900, closedTs: 1_000_000, lo: 140n * Q, hi: 160n * Q });
  const forfeiting = acct("Open", { lo: 151n * Q, outOfRangeSince: 9_600, oorPriceSlot: 9_950 });
  for (const a of [open, close]) {
    assert.deepEqual(forAcct(s([a], 1_000_100 - 30), a), [a.status === "PendingOpen" ? "fillOpen" : "fillClose"], "30 s old fills");
  }
  assert.deepEqual(forAcct(s([forfeiting], 1_000_100 - 30), forfeiting), ["forfeit"]);
  assert.deepEqual(forAcct(s([open], 1_000_100 - 31), open), ["fillOpen"], "31 s old: the fill price comes from Hermes, no push needed (OC-07)");
  assert.deepEqual(forAcct(s([close], 1_000_100 - 31), close), ["fillClose"], "31 s old: the close price is the first update after the request, from Hermes, no fresh push needed");
  assert.notDeepEqual(forAcct(s([forfeiting], 1_000_100 - 31), forfeiting), ["forfeit"]);
  const watching = acct("Open", { lo: 151n * Q });
  assert.deepEqual(forAcct(s([watching], 1_000_100 - 60), watching), ["observe"], "60 s old still starts a clock");
});

test("pyth close: a close an unusable target cannot revert is also observed and forfeited, and a fill known to fail is not planned again", () => {
  const m = pythView();
  const s = (accounts, o = {}) => st({ market: m, mark: m.markQ64, markSlot: m.markSlot, markTs: 1_000_100 - 30, accounts, ...o });
  const key = (a) => `${a.address.toBase58()}:${a.requestSlot}`;
  const inRange = { lo: 140n * Q, hi: 160n * Q }; // the test feed's price is about 150
  // In range, unexpired, owner-requested, no relief: an unusable target reverts it, so only fillClose is planned and it is always planned.
  const plain = acct("PendingClose", { requestSlot: 9_900, closedTs: 1_000_000, ...inRange });
  assert.deepEqual(forAcct(s([plain]), plain), ["fillClose"]);
  assert.deepEqual(forAcct(s([plain], { unusableClose: new Set([key(plain)]) }), plain), ["fillClose"], "not held: the revert can still happen");
  // The program's own (late-path) close is never reverted; in range there is nothing else to do yet.
  const late = acct("PendingClose", { requestSlot: 9_900, closedTs: 1_000_000, closeMarkQ64: (1n << 127n) | 1_000_000n, ...inRange });
  assert.deepEqual(forAcct(s([late]), late), ["fillClose"]);
  assert.deepEqual(forAcct(s([late], { unusableClose: new Set([key(late)]) }), late), [], "known to fail and cannot be reverted: dropped");
  // Out of range: an unusable target leaves it pending, so the clock is observed too (the target may still be usable, so the fill stays).
  const out = acct("PendingClose", { requestSlot: 9_900, closedTs: 1_000_000 });
  assert.deepEqual(forAcct(s([out]), out), ["observe", "fillClose"]);
  assert.deepEqual(forAcct(s([out], { unusableClose: new Set([key(out)]) }), out), ["observe"]);
  // A ZKP-02 relief clock (started after the request) that has run its grace: while the fill is still to be tried the forfeit waits (a
  // usable target closes the position at its price, no penalty), and once the fill is known to fail the forfeit is planned alone.
  const relief = acct("PendingClose", { requestSlot: 9_000, closedTs: 1_000_000, outOfRangeSince: 9_500, oorPriceSlot: 9_950 });
  assert.deepEqual(forAcct(s([relief]), relief), ["observe", "fillClose"]);
  assert.deepEqual(forAcct(s([relief], { unusableClose: new Set([key(relief)]) }), relief), ["forfeit"]);
  // Out of range with a clock that started BEFORE the request, or requested after the range expired: no relief is possible, so an
  // unusable target sends it back to Open. Not held, so only the fill is planned.
  const oldClock = acct("PendingClose", { requestSlot: 9_900, closedTs: 1_000_000, outOfRangeSince: 9_500, oorPriceSlot: 9_950 });
  assert.deepEqual(forAcct(s([oldClock], { unusableClose: new Set([key(oldClock)]) }), oldClock), ["fillClose"]);
  const afterExpiry = acct("PendingClose", { requestSlot: 9_900, closedTs: 1_000_050, rangeExpiry: 1_000_040 });
  assert.deepEqual(forAcct(s([afterExpiry], { unusableClose: new Set([key(afterExpiry)]) }), afterExpiry), ["fillClose"]);
  // No fresh price to observe: held (the program decides nothing), and nothing is planned beyond the fill.
  const stale = s([plain], { markTs: 1_000_100 - 31 });
  assert.deepEqual(forAcct({ ...stale, unusableClose: new Set([key(plain)]) }, plain), [], "known to fail: not retried");
});

test("pyth: the keeper will not start for a Pyth market without PYTH_API_KEY", () => {
  const hl = new Map([[1, { kind: "hl", coin: "SOL" }]]);
  const py = new Map([[1, { kind: "hl", coin: "SOL" }], [5, { kind: "pyth", feedId: feedIdHex(SOL_FEED) }]]);
  assert.equal(pythKeyProblem(hl, new Map(), undefined), null, "no Pyth market: no key needed");
  assert.match(pythKeyProblem(py, new Map(), undefined), /PYTH_API_KEY is required: market 5 is Pyth-priced/);
  assert.match(pythKeyProblem(py, new Map(), "  "), /PYTH_API_KEY is required/, "blank counts as unset");
  assert.equal(pythKeyProblem(py, new Map(), "k"), null);
  // a market that is Pyth-priced on chain counts even when its source says otherwise
  assert.match(pythKeyProblem(hl, new Map([[5, pythView()]]), undefined), /market 5 is/);
  assert.match(pythKeyProblem(py, new Map([[7, { ...pythView(), id: 7 }]]), ""), /markets 5,7 are/);
});

test("forEachLimited: starts items in order, never more than the limit at once, and runs them all", async () => {
  const started = [];
  let running = 0, peak = 0;
  const items = Array.from({ length: 9 }, (_, i) => i);
  await forEachLimited(items, 4, async (i) => {
    started.push(i);
    running++; peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, 9 - i)); // later items finish sooner, so order of completion differs from order of start
    running--;
  });
  assert.deepEqual(started, items, "plan order kept for starts");
  assert.equal(peak, 4);
  await forEachLimited([], 4, async () => { throw new Error("never called"); });
  const one = [];
  await forEachLimited([1, 2, 3], 0, async (i) => { one.push(i); }); // a limit below 1 still runs, one at a time
  assert.deepEqual(one, [1, 2, 3]);
});

// ---- OC-04: the bot steps toward a price that moved further than set_mark allows ---------------------------------------------------------
import { clampMarkStep, MARK_MOVE_BPS_PER_SLOT, MARK_MOVE_BPS_CAP } from "../dist/zk/keeper.js";

test("OC-04 clampMarkStep: free first mark; within the bound passes; beyond it steps to the bound, up or down, never to zero", () => {
  const old = 1000n * Q;
  assert.equal(MARK_MOVE_BPS_PER_SLOT, 100n); assert.equal(MARK_MOVE_BPS_CAP, 2000n);
  assert.equal(clampMarkStep(5n * Q, undefined, 100), 5n * Q, "no on-chain state: send as is");
  assert.equal(clampMarkStep(5n * Q, { markQ64: 0n, markSlot: 0 }, 100), 5n * Q, "first mark is free");
  assert.equal(clampMarkStep(old * 1001n / 1000n, { markQ64: old, markSlot: 99 }, 100), old * 1001n / 1000n, "0.1% after 1 slot is inside the 1% bound");
  // 1 slot elapsed: at most 1%
  assert.equal(clampMarkStep(old * 2n, { markQ64: old, markSlot: 99 }, 100), old + old / 100n);
  assert.equal(clampMarkStep(old / 2n, { markQ64: old, markSlot: 99 }, 100), old - old / 100n);
  // 10 slots: 10%; 1000 slots: the 20% cap
  assert.equal(clampMarkStep(old * 2n, { markQ64: old, markSlot: 90 }, 100), old + old / 10n);
  assert.equal(clampMarkStep(old * 2n, { markQ64: old, markSlot: 0 }, 1000), old + old / 5n);
  assert.equal(clampMarkStep(1n, { markQ64: old, markSlot: 0 }, 1000), old - old / 5n);
  // no slot has passed since the stored mark (or the clock is behind it): the program refuses any change, so nothing is posted; unchanged is fine
  assert.equal(clampMarkStep(old * 2n, { markQ64: old, markSlot: 100 }, 100), null);
  assert.equal(clampMarkStep(old + 1n, { markQ64: old, markSlot: 500 }, 100), null);
  assert.equal(clampMarkStep(old, { markQ64: old, markSlot: 500 }, 100), old);
  assert.equal(clampMarkStep(old * 2n, { markQ64: old, markSlot: 100 }, undefined), old + old / 100n, "unknown slot: assume 1");
  // a tiny mark is never frozen: one unit per elapsed slot at least (3 -> 4 and 3 -> 2, 5 -> 6), and the result is never zero
  assert.equal(clampMarkStep(10n, { markQ64: 3n, markSlot: 0 }, 1), 4n);
  assert.equal(clampMarkStep(1n, { markQ64: 3n, markSlot: 0 }, 1000), 2n);
  assert.equal(clampMarkStep(10n, { markQ64: 5n, markSlot: 0 }, 1000), 6n);
  assert.equal(clampMarkStep(1n, { markQ64: 1n, markSlot: 0 }, 1000), 1n);
  assert.equal(clampMarkStep(9n, { markQ64: 3n, markSlot: 5 }, 5), null, "same slot: nothing, not even one unit");
});

test("OC-04 multi mark-bot: a price far from the on-chain mark is posted as a bounded step, and the next tick steps again until it arrives", async () => {
  const { b, sent, advance } = bot([[1, { kind: "hl", coin: "SOL" }]]);
  const onchain = { markQ64: 100n * Q, markSlot: 1_000 };
  const m = () => markets({ 1: { ...mk(), ...onchain } });
  // the real price is 150, 50% above: the first post is +20% (the per-update cap, 400 slots since the last mark)
  await b.tick(m(), 1_400);
  assert.deepEqual(flat(sent), [[1, 120n * Q]]);
  Object.assign(onchain, { markQ64: 120n * Q, markSlot: 1_400 });
  advance(25_000);
  await b.tick(m(), 1_460);
  assert.deepEqual(flat(sent).at(-1), [1, 144n * Q]);
  Object.assign(onchain, { markQ64: 144n * Q, markSlot: 1_460 });
  advance(25_000);
  await b.tick(m(), 1_520);
  assert.deepEqual(flat(sent).at(-1), [1, 150n * Q], "the last step lands on the price");
  // in the slot of the stored mark nothing is posted
  const same = bot([[1, { kind: "hl", coin: "SOL" }]]);
  assert.deepEqual((await same.b.tick(markets({ 1: { ...mk(), markQ64: 100n * Q, markSlot: 2_000 } }), 2_000)).posted, []);
  assert.equal(same.sent.length, 0);
  // without chain state (or a slot) the bot behaves as before
  const plain = bot([[1, { kind: "hl", coin: "SOL" }]]);
  await plain.b.tick(markets({ 1: mk() }));
  assert.deepEqual(flat(plain.sent), [[1, 150n * Q]]);
});

test("OC-04 mark-bot: with on-chain state the single-market bot also steps toward a far price", async () => {
  const sent = [];
  const bot1 = new MarkBot({ allowUnchecked: true, fetchUsd: async () => 150, send: async (q) => { sent.push(q); }, nowMs: () => 0, onchain: async () => ({ markQ64: 100n * Q, markSlot: 0, slot: 10 }) });
  assert.equal(await bot1.tick(), "set");
  assert.deepEqual(sent, [110n * Q]);
  const sent2 = [];
  const same = new MarkBot({ allowUnchecked: true, fetchUsd: async () => 150, send: async (q) => { sent2.push(q); }, nowMs: () => 0, onchain: async () => ({ markQ64: 100n * Q, markSlot: 10, slot: 10 }) });
  assert.equal(await same.tick(), "unchanged");
  assert.deepEqual(sent2, [], "same slot as the stored mark: nothing is posted");
});

// ---- OC-04: the mark-bot posts only when a second source agrees -----------------------------------------------------------------------
const FEED_ID = "0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
const nowSecs = () => 1_000_000 / 1000; // the bot() clock starts at 1_000_000 ms
function bot2(sources, o = {}) {
  const sent = [], logs = [];
  let t = 1_000_000;
  const b = new MultiMarkBot({
    sources: new Map(sources), signer: signerKey, hlMids: o.hl ?? hlMap(), paperMarkets: o.paper ?? (async () => new Map([[MINT, paperRow()]])),
    pythPrices: o.pyth, jupPrices: o.jup,
    send: async (marks) => { sent.push(marks); }, nowMs: () => t, log: (m) => logs.push(m),
  });
  return { b, sent, logs, advance: (ms) => { t += ms; } };
}
const pythOk = (usd, publishTime = nowSecs()) => async () => new Map([[FEED_ID, { usd, publishTime }]]);
const hlPyth = [[1, { kind: "hl", coin: "SOL", check: { kind: "pyth", feedId: FEED_ID } }]];

test("OC-04 check: agreeing sources post the PRIMARY price (hl checked by pyth, paper checked by jup)", async () => {
  const { b, sent } = bot2([...hlPyth, [4, { kind: "paper", mint: MINT, check: { kind: "jup", mint: "J".repeat(44) } }]], { pyth: pythOk(151), jup: async () => new Map([["J".repeat(44), 148]]) });
  const r = await b.tick(markets({ 1: mk(), 4: mk() }));
  assert.deepEqual(r.posted, [1, 4]);
  assert.deepEqual(flat(sent), [[1, usdToMarkQ64(150)], [4, usdToMarkQ64(150)]]);
});

test("OC-04 check: disagreement beyond the default (2% hl/pyth) does not post; just inside the limit does", async () => {
  const hi = bot2(hlPyth, { pyth: pythOk(150 / 1.0201) }); // primary/check = 1.0201 > 1.02
  assert.deepEqual((await hi.b.tick(markets({ 1: mk() }))).posted, []);
  assert.equal(hi.sent.length, 0);
  const lo = bot2(hlPyth, { pyth: pythOk(150 / 0.979) });
  assert.deepEqual((await lo.b.tick(markets({ 1: mk() }))).posted, []);
  const edge = bot2(hlPyth, { pyth: pythOk(150 / 1.0199) });
  assert.deepEqual((await edge.b.tick(markets({ 1: mk() }))).posted, [1]);
});

test("OC-04 check: paper primary defaults to 5%, and `maxDevBps` overrides it", async () => {
  const src = (extra) => [[4, { kind: "paper", mint: MINT, check: { kind: "hl", coin: "BTC" }, ...extra }]];
  const hl = (btc) => async () => new Map([["SOL", 150], ["BTC", btc]]);
  assert.deepEqual((await bot2(src(), { hl: hl(150 / 1.04) }).b.tick(markets({ 4: mk() }))).posted, [4], "4% is inside 5%");
  assert.deepEqual((await bot2(src(), { hl: hl(150 / 1.06) }).b.tick(markets({ 4: mk() }))).posted, [], "6% is outside 5%");
  assert.deepEqual((await bot2(src({ maxDevBps: 300 }), { hl: hl(150 / 1.04) }).b.tick(markets({ 4: mk() }))).posted, [], "4% is outside 3%");
  assert.deepEqual((await bot2(src({ maxDevBps: 800 }), { hl: hl(150 / 1.07) }).b.tick(markets({ 4: mk() }))).posted, [4]);
});

test("OC-04 check: a missing, throwing, stale, future-dated or non-positive check source fails closed, and only that market is held", async () => {
  const two = [...hlPyth, [2, { kind: "hl", coin: "BTC" }]];
  const cases = {
    "no check feed wired": undefined,
    "throws": async () => { throw new Error("hermes down"); },
    "feed absent": async () => new Map(),
    "stale": pythOk(150, nowSecs() - 31),
    "future": pythOk(150, nowSecs() + 60),
    "zero": pythOk(0),
    "NaN": pythOk(NaN),
  };
  for (const [name, pyth] of Object.entries(cases)) {
    const { b, sent } = bot2(two, { pyth });
    assert.deepEqual((await b.tick(markets({ 1: mk(), 2: mk() }))).posted, [2], name);
    assert.deepEqual(flat(sent).map((x) => x[0]), [2], name);
  }
  const jupMiss = bot2([[4, { kind: "paper", mint: MINT, check: { kind: "jup", mint: "J".repeat(44) } }]], { jup: async () => new Map() });
  assert.deepEqual((await jupMiss.b.tick(markets({ 4: mk() }))).posted, []);
  const paperStale = bot2([[1, { kind: "hl", coin: "SOL", check: { kind: "paper", mint: MINT } }]], { paper: async () => new Map([[MINT, paperRow({ quoteAgeMs: 30_000 })]]) });
  assert.deepEqual((await paperStale.b.tick(markets({ 1: mk() }))).posted, []);
  const hlMissing = bot2([[4, { kind: "paper", mint: MINT, check: { kind: "hl", coin: "DOGE" } }]]);
  assert.deepEqual((await hlMissing.b.tick(markets({ 4: mk() }))).posted, []);
});

test("OC-04 check: a paper check source agrees when the quotes match", async () => {
  const m2 = Keypair.generate().publicKey.toBase58();
  const { b } = bot2([[1, { kind: "paper", mint: MINT, check: { kind: "paper", mint: m2 } }]], { paper: async () => new Map([[MINT, paperRow()], [m2, paperRow({ markQ64: (1010n * Q).toString() })]]) });
  assert.deepEqual((await b.tick(markets({ 1: mk() }))).posted, [1]);
});

test("OC-04 check: the heartbeat does NOT re-post an old value while the sources disagree, and posting resumes on agreement", async () => {
  let checkUsd = 150;
  let clock = 0; // the check's publish time follows the bot's clock
  const live = bot2(hlPyth, { pyth: async () => new Map([[FEED_ID, { usd: checkUsd, publishTime: 1000 + clock / 1000 }]]) });
  assert.deepEqual((await live.b.tick(markets({ 1: mk() }))).posted, [1]);
  checkUsd = 100; // the sources now disagree
  for (let i = 0; i < 5; i++) { live.advance(45_000); clock += 45_000; assert.deepEqual((await live.b.tick(markets({ 1: mk() }))).posted, [], `beat ${i}`); }
  assert.equal(live.sent.length, 1, "nothing was re-posted past the heartbeat while they disagreed");
  checkUsd = 150;
  live.advance(1_000); clock += 1_000;
  assert.deepEqual((await live.b.tick(markets({ 1: mk() }))).posted, [1], "back in agreement: the held value goes out again");
});

test("OC-04 check: ONE log line per market per state change, with only the two values and the deviation", async () => {
  let checkUsd = 100, fail = false, clock = 0;
  const { b, logs: all, advance } = bot2(hlPyth, { pyth: async () => { if (fail) throw new Error("hermes down"); return new Map([[FEED_ID, { usd: checkUsd, publishTime: 1000 + clock / 1000 }]]); } });
  const logs = { get length() { return all.filter((l) => !/check feed/.test(l)).length; }, join: (x) => all.join(x), 0: null };
  const step = async (ms = 21_000) => { advance(ms); clock += ms; await b.tick(markets({ 1: mk() })); };
  await step(); await step(); await step();
  assert.equal(logs.length, 1, logs.join("|"));
  assert.match(all[0], /market 1/);
  assert.match(all[0], /150/); assert.match(all[0], /100/); assert.match(all[0], /50(\.0+)?%/);
  fail = true; await step(); await step();
  assert.equal(logs.length, 2, logs.join("|"));
  assert.match(all.filter((l) => !/check feed/.test(l))[1], /market 1.*check source.*unavailable/);
  fail = false; checkUsd = 150; await step(); await step();
  assert.equal(logs.length, 3, logs.join("|"));
  assert.match(all.filter((l) => !/check feed/.test(l))[2], /market 1.*agree/);
  checkUsd = 100; await step();
  assert.equal(logs.length, 4);
});

test("OC-04 check: the tick reports each checked market's agreement state", async () => {
  const { b } = bot2([...hlPyth, [2, { kind: "hl", coin: "BTC" }]], { pyth: pythOk(100) });
  const r = await b.tick(markets({ 1: mk(), 2: mk() }));
  assert.equal(r.agreement.get(1).state, "disagree");
  assert.equal(r.agreement.has(2), false, "an unchecked market has no agreement entry");
  assert.equal(b.agreement().get(1).state, "disagree");
});

test("OC-04 check: a fixed source takes no check and still posts", async () => {
  const { b } = bot2([[3, { kind: "fixed", usd: 0.0031 }]]);
  assert.deepEqual((await b.tick(markets({ 3: mk() }))).posted, [3]);
});

test("OC-04 check: the wave-1 step clamp still applies after agreement (a far agreed price is approached in bounded steps)", async () => {
  const { b, sent } = bot2(hlPyth, { pyth: pythOk(150) });
  const onchain = { authority: signerKey, priceSource: { kind: "authority" }, markQ64: usdToMarkQ64(100), markSlot: 1000 };
  assert.deepEqual((await b.tick(markets({ 1: onchain }), 1001)).posted, [1]);
  assert.equal(flat(sent)[0][1], clampMarkStep(usdToMarkQ64(150), onchain, 1001));
  assert.ok(flat(sent)[0][1] < usdToMarkQ64(150));
  const none = bot2(hlPyth, { pyth: pythOk(150) });
  assert.deepEqual((await none.b.tick(markets({ 1: onchain }), 1000)).posted, [], "same slot as the stored mark: nothing may move");
});

// ---- OC-04 fix round 1 ----------------------------------------------------------------------------------------------------------------
test("OC-04 r1: the legacy MarkBot refuses to be built without allowUnchecked", () => {
  assert.throws(() => new MarkBot({ fetchUsd: async () => 1, send: async () => {} }), /allowUnchecked/);
});

test("OC-04 r1: a Pyth price whose confidence is over 2% of the price counts as stale (the program's rule); exactly 2% passes", async () => {
  const at = (conf) => async () => new Map([[FEED_ID, { usd: 150, publishTime: nowSecs(), conf }]]);
  assert.deepEqual((await bot2(hlPyth, { pyth: at(3.01) }).b.tick(markets({ 1: mk() }))).posted, []);
  assert.deepEqual((await bot2(hlPyth, { pyth: at(3) }).b.tick(markets({ 1: mk() }))).posted, [1]);
  const w = bot2(hlPyth, { pyth: at(Infinity) });
  assert.deepEqual((await w.b.tick(markets({ 1: mk() }))).posted, []);
  assert.equal(w.b.agreement().get(1).reason, "stale");
});

test("OC-04 r1: no primary price records 'unavailable: primary' instead of a stale 'agree'", async () => {
  let up = true, clock = 0;
  const { b, logs, advance } = bot2(hlPyth, { hl: async () => new Map(up ? [["SOL", 150]] : []), pyth: async () => new Map([[FEED_ID, { usd: 150, publishTime: 1000 + clock / 1000 }]]) });
  await b.tick(markets({ 1: mk() }));
  assert.equal(b.agreement().get(1).state, "agree");
  up = false; advance(21_000); clock += 21_000;
  await b.tick(markets({ 1: mk() }));
  assert.equal(b.agreement().get(1).state, "unavailable");
  assert.equal(b.agreement().get(1).reason, "primary");
  assert.ok(logs.some((l) => /market 1/.test(l) && /no usable price/.test(l)));
});

test("OC-04 r1: one log line per feed per state change, with a short code and no error text", async () => {
  let fail = true, clock = 0;
  const err = Object.assign(new Error("GET https://hermes.example/secret?key=abc 401 body"), { status: 401 });
  const { b, logs, advance } = bot2(hlPyth, { pyth: async () => { if (fail) throw err; return new Map([[FEED_ID, { usd: 150, publishTime: 1000 + clock / 1000 }]]); } });
  const step = async () => { advance(21_000); clock += 21_000; await b.tick(markets({ 1: mk() })); };
  await step(); await step(); await step();
  const feed = logs.filter((l) => /Pyth check feed/.test(l));
  assert.equal(feed.length, 1, logs.join("|"));
  assert.match(feed[0], /http_401/);
  assert.ok(!/hermes|secret|key|body/.test(logs.join("|")), logs.join("|"));
  fail = false; await step(); await step();
  assert.equal(logs.filter((l) => /Pyth check feed/.test(l)).length, 2);
  assert.match(logs.filter((l) => /Pyth check feed/.test(l))[1], /recovered/);
});

test("OC-04 r1: price sources are fetched concurrently, and one failing feed does not block the others", async () => {
  const started = [];
  const slow = (name, v) => async () => { started.push(name); await new Promise((r) => setTimeout(r, 20)); return v; };
  const { b } = bot2([[1, { kind: "hl", coin: "SOL", check: { kind: "pyth", feedId: FEED_ID } }], [4, { kind: "paper", mint: MINT, check: { kind: "jup", mint: "J".repeat(44) } }]], {
    hl: slow("hl", new Map([["SOL", 150]])), paper: slow("paper", new Map([[MINT, paperRow()]])),
    pyth: async () => { started.push("pyth"); throw new Error("down"); }, jup: slow("jup", new Map([["J".repeat(44), 150]])),
  });
  const p = b.tick(markets({ 1: mk(), 4: mk() }));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(started.sort(), ["hl", "jup", "paper", "pyth"], "all four requests are in flight before any returns");
  assert.deepEqual((await p).posted, [4]);
});

test("ZKP-05: the defender plans observe_in_range for a clock the position was back in range during (Authority ring)", () => {
  const a = acct("Open", { lo: 101n * Q, outOfRangeSince: 9_600, oorPriceSlot: 9_950, closeIndex: 1_000_000n });
  // The ring has an in-range mark (100 is inside [101, 110]? no) -> make one inside.
  const ext = ring([[9_700, 105n * Q], [9_950, 100n * Q]]);
  assert.deepEqual(forAcct(st({ accounts: [a], ext }), a), ["defend"]);
  // Every mark since the clock started out of range: no defence, the forfeit is planned.
  assert.deepEqual(forAcct(st({ accounts: [a], ext: ring([[9_700, 100n * Q], [9_950, 100n * Q]]) }), a), ["forfeit"]);
  // A clock older than the source-time field (close_index 0) cannot be disproved with observe_in_range.
  const legacy = { ...a, closeIndex: 0n };
  assert.deepEqual(forAcct(st({ accounts: [legacy], ext }), legacy), ["forfeit"]);
});

test("defender posts in-range evidence before grace ends", async () => {
  const { pythInRangeEvidence } = await import("../dist/zk/filltarget.js");
  const m = pythView();
  const s = (accounts) => st({ market: m, mark: m.markQ64, markSlot: m.markSlot, markTs: m.markTs, accounts });
  // Out of range now and the clock running (started at publish time 1_000_000), grace not over: the defender is planned for it.
  const a = acct("Open", { lo: 151n * Q, hi: 160n * Q, outOfRangeSince: 9_900, oorPriceSlot: 9_990, closeIndex: 1_000_000n });
  assert.deepEqual(forAcct(s([a]), a), ["defend"]);
  // Hermes history: out of range, then one in-range update at +3 s; the scan stops there.
  const asked = [];
  const hermes = { async getPriceUpdatesAtTimestamp(ts) {
    asked.push(ts);
    const inRange = ts >= 1_000_003;
    return { binary: { data: [`u${ts}`] }, parsed: [{ id: "0xfeed", price: { price: inRange ? "15500000000" : "15000000000", conf: "1000000", expo: -8, publish_time: ts }, metadata: { prev_publish_time: ts - 1 } }] };
  } };
  const clock = { outOfRangeSince: 9_900, oorSinceSrc: 1_000_000, lo: 151n * Q, hi: 160n * Q, rangeExpiry: 2_000_000 };
  const r = await pythInRangeEvidence(hermes, "0xfeed", clock, 1_000_001, 1_000_100);
  assert.equal(r.update?.info.publishTime, 1_000_003);
  assert.deepEqual(asked, [1_000_001, 1_000_002, 1_000_003]);
  // Nothing published after the clock started counts, and a scan resumes where it stopped.
  const none = await pythInRangeEvidence(hermes, "0xfeed", clock, 1_000_001, 1_000_002);
  assert.equal(none.update, null);
  assert.equal(none.next, 1_000_003);
});

test("repay_insurance is planned while insurance is lent and LP capital is above the reserve", () => {
  const m = market({ lpCapital: 1_000n, liablePayoutTotal: 900n });
  assert.deepEqual(kinds(st({ market: m, ext: ring([], { insLent: 50n }) })), ["repay"]);
  assert.deepEqual(kinds(st({ market: m, ext: ring([], { insLent: 0n }) })), []);
  assert.deepEqual(kinds(st({ market: market({ lpCapital: 900n, liablePayoutTotal: 900n }), ext: ring([], { insLent: 50n }) })), []);
});

// ---- review fixes: Hermes is never a reason to forfeit; the defender, stuck requests, repay and memory ----
import { buildAction, NothingToSend, overdueOpens, OVERDUE_OPEN_SLOTS, KeeperMemory } from "../dist/zk/keeper.js";
import { zkProgram } from "../dist/zk/program.js";
import { readFileSync as rfs } from "node:fs";
const kIdl = JSON.parse(rfs(new URL("../../target/idl/ringside_zk_perps.json", import.meta.url)));
const kSigner = Keypair.generate().publicKey;
const kProgram = zkProgram({ connection: {}, publicKey: kSigner, wallet: { publicKey: kSigner } }, new PublicKey(kIdl.address), kIdl);
const noWait = { sleep: async () => {} };
/** Hermes history for the SOL feed: `priceAt(ts)` (in 1e-8 USD) or an Error to throw. */
const hermesOf = (priceAt) => ({ async getPriceUpdatesAtTimestamp(ts) {
  const p = priceAt(ts);
  if (p instanceof Error) throw p;
  return { binary: { data: [`u${ts}`] }, parsed: [{ id: feedIdHex(SOL_FEED), price: { price: String(p), conf: "1000000", expo: -8, publish_time: ts }, metadata: { prev_publish_time: ts - 1 } }] };
} });
const pythCtx = (hermes, o = {}) => {
  const posted = [];
  const logs = [];
  const c = { conn: {}, now: 1_000_100, slot: 10_000, signer: kSigner, keeperUsdc: Keypair.generate().publicKey,
    opts: { keeperUsdc: kSigner, log: (m) => logs.push(m), memory: new KeeperMemory(), ...(hermes ? { pyth: { hermes, post: async (u, feed, consumer) => { posted.push({ ts: u.info.publishTime, ixs: await consumer(Keypair.generate().publicKey) }); } } } : {}), ...o } };
  return { c, posted, logs };
};
const pythAcct = (status, o = {}) => acct(status, { owner: Keypair.generate().publicKey, accountId: 1n, lo: 151n * Q, hi: 160n * Q, outOfRangeSince: 9_000, oorPriceSlot: 9_990, closeIndex: 1_000_000n, ...o });
const act = (kind, a) => ({ kind, account: a.address });
const accMap = (a) => new Map([[a.address.toBase58(), a]]);

test("Pyth forfeit: no Hermes, or a Hermes failure anywhere in the scan, never forfeits (alert, nothing sent, the failed second is asked again)", async () => {
  const m = pythView();
  const a = pythAcct("Open");
  const none = pythCtx(undefined);
  await assert.rejects(buildAction(kProgram, m, act("forfeit", a), accMap(a), none.c), NothingToSend);
  let down = true;
  const h = hermesOf((ts) => (ts === 1_000_040 && down ? new Error("503") : 15_000_000_000));
  const { c, posted, logs } = pythCtx(h);
  // the retries back off for real here (250 ms, 500 ms): the point is that it is not skipped
  await assert.rejects(buildAction(kProgram, m, act("forfeit", a), accMap(a), c), NothingToSend);
  assert.equal(posted.length, 0);
  assert.ok(logs.some((l) => /^alert m5 forfeit .*incomplete.*Hermes failed/.test(l)), logs.join("|"));
  // Next pass Hermes answers, and 1_000_040 was in range: the evidence is posted (observe_in_range), not a forfeit.
  down = false;
  const h2 = hermesOf((ts) => (ts === 1_000_040 ? 15_500_000_000 : 15_000_000_000));
  c.opts.pyth.hermes = h2;
  assert.equal(await buildAction(kProgram, m, act("forfeit", a), accMap(a), c), "sent");
  assert.equal(posted[0].ts, 1_000_040);
});

test("Pyth forfeit: only a complete scan with every update out of range forfeits; the scan stops a few seconds before the chain's time", async () => {
  const m = pythView();
  const a = pythAcct("Open");
  const asked = [];
  const h = { async getPriceUpdatesAtTimestamp(ts) { asked.push(ts); return hermesOf(() => 15_000_000_000).getPriceUpdatesAtTimestamp(ts); } };
  const { c, posted } = pythCtx(h);
  const ixs = await buildAction(kProgram, m, act("forfeit", a), accMap(a), c);
  assert.ok(Array.isArray(ixs) && ixs.length === 2, "mark_out_of_range + forfeit");
  assert.equal(posted.length, 0);
  assert.equal(Math.max(...asked), c.now - 5);
});

test("Pyth defend: Hermes failing posts nothing and keeps the cursor on the failed second", async () => {
  const m = pythView();
  const a = pythAcct("Open");
  const { c } = pythCtx(hermesOf((ts) => (ts >= 1_000_010 ? new Error("timeout") : 15_000_000_000)), {});
  await assert.rejects(buildAction(kProgram, m, act("defend", a), accMap(a), c), /Hermes unavailable/);
  assert.deepEqual([...c.opts.memory.scanned.values()], [1_000_010]);
});

test("Pyth resolve_stuck: fills at Hermes' fill price when it has it, waits when Hermes fails, refunds only when the history lacks it", async () => {
  const m = pythView();
  const a = pythAcct("PendingOpen", { closedTs: 999_000, closeIndex: 0n, outOfRangeSince: 0 });
  const has = pythCtx(hermesOf(() => 15_000_000_000));
  assert.equal(await buildAction(kProgram, m, act("resolveStuck", a), accMap(a), has.c), "sent");
  assert.equal(has.posted.length, 1, "filled, not refunded");
  const down = pythCtx(hermesOf(() => new Error("503")));
  await assert.rejects(buildAction(kProgram, m, act("resolveStuck", a), accMap(a), down.c), /Hermes unavailable/);
  // Hermes answers only with updates whose prev_publish_time is past T_req: the fill price is gone from its history.
  const gone = pythCtx({ async getPriceUpdatesAtTimestamp() { return { binary: { data: ["x"] }, parsed: [{ id: feedIdHex(SOL_FEED), price: { price: "15000000000", conf: "1000000", expo: -8, publish_time: 999_500 }, metadata: { prev_publish_time: 999_400 } }] }; } });
  const ixs = await buildAction(kProgram, m, act("resolveStuck", a), accMap(a), gone.c);
  assert.ok(Array.isArray(ixs) && ixs.length === 1);
  assert.equal(gone.posted.length, 0);
  await assert.rejects(buildAction(kProgram, m, act("resolveStuck", a), accMap(a), pythCtx(undefined).c), NothingToSend);
});

test("Pyth: a fill without Hermes is a no-op (except the dead-source refund from the pinned account)", async () => {
  const m = pythView();
  const a = pythAcct("PendingOpen", { closedTs: 999_000, closeIndex: 0n, outOfRangeSince: 0 });
  await assert.rejects(buildAction(kProgram, m, act("fillOpen", a), accMap(a), pythCtx(undefined).c), NothingToSend);
  const dead = pythAcct("PendingOpen", { closedTs: 2_000_000, closeIndex: 0n, outOfRangeSince: 0 });
  const ixs = await buildAction(kProgram, m, act("fillOpen", dead), accMap(dead), pythCtx(undefined).c);
  assert.ok(Array.isArray(ixs));
});

test("Pyth plan: a stuck request is resolveStuck only (never also fillOpen); otherwise fillOpen", () => {
  const m = pythView({ publish: 1_000_090 });
  const s = (accounts, o = {}) => st({ market: m, mark: m.markQ64, markSlot: m.markSlot, markTs: m.markTs, accounts, ...o });
  const a = acct("PendingOpen", { requestSlot: 100, closedTs: 999_000 });
  assert.deepEqual(forAcct(s([a]), a), ["fillOpen"]);
  assert.deepEqual(forAcct(s([a], { resolveStuck: true }), a), ["fillOpen"], "not stuck yet");
  assert.deepEqual(forAcct(s([a], { resolveStuck: true, slot: 100 + 2 + 100 + 216_001 }), a), ["resolveStuck"]);
});

test("Pyth plan: the defender runs when the keeper's price is stale, and a forfeit is never planned next to a defend", () => {
  const fresh = pythView({ publish: 1_000_090 });
  const s = (m, accounts) => st({ market: m, mark: m.markQ64, markSlot: m.markSlot, markTs: m.markTs, accounts });
  const a = pythAcct("Open", { outOfRangeSince: 9_000, graceSlots: 300 });
  assert.deepEqual(forAcct(s(fresh, [a]), a), ["forfeit"], "grace over: forfeit alone (its build scans for evidence first)");
  const young = pythAcct("Open", { outOfRangeSince: 9_900, oorPriceSlot: 9_950, graceSlots: 300 });
  assert.deepEqual(forAcct(s(fresh, [young]), young).sort(), ["defend", "observe"]);
  const stale = pythView({ publish: 999_000 });
  assert.deepEqual(forAcct(s(stale, [a]), a), ["defend"], "a stale keeper price does not stop the defender");
});

test("repay: planned for a write-off once nothing is liable and the LP has nothing left", () => {
  const ext = ring([], { insLent: 50n });
  assert.deepEqual(kinds(st({ market: market({ lpCapital: 0n, liablePayoutTotal: 0n, liableAccounts: 0 }), ext })), ["repay"]);
  assert.deepEqual(kinds(st({ market: market({ lpCapital: 0n, liablePayoutTotal: 0n, liableAccounts: 2 }), ext })), []);
});

test("overdue opens: a pending open unfilled more than OVERDUE_OPEN_SLOTS past its window is reported", () => {
  const m = market();
  const late = acct("PendingOpen", { requestSlot: 1_000 });
  const fine = acct("PendingOpen", { requestSlot: 10_000 - 2 - 100 - OVERDUE_OPEN_SLOTS });
  const r = overdueOpens({ slot: 10_000, market: m, accounts: [late, fine, acct("Open", { requestSlot: 1 })] });
  assert.deepEqual(r.map((x) => x.account.toBase58()), [late.address.toBase58()]);
  assert.ok(r[0].slotsLate > OVERDUE_OPEN_SLOTS);
});

test("keeper memory: scan cursors and alerts are dropped once the clock stops or the open is resolved, per market", () => {
  const mem = new KeeperMemory();
  const running = pythAcct("Open", { outOfRangeSince: 9_000 });
  const stopped = pythAcct("Open", { outOfRangeSince: 9_000 });
  const pending = acct("PendingOpen");
  const filled = acct("PendingOpen");
  mem.scanned.set(`5:${running.address.toBase58()}:9000`, 1);
  mem.scanned.set(`5:${stopped.address.toBase58()}:9000`, 1);
  mem.scanned.set(`6:${stopped.address.toBase58()}:9000`, 1);
  mem.alerted.set(`5:${pending.address.toBase58()}`, 1);
  mem.alerted.set(`5:${filled.address.toBase58()}`, 1);
  mem.prune(5, [running, { ...stopped, outOfRangeSince: 0 }, pending, { ...filled, status: "Open" }]);
  assert.deepEqual([...mem.scanned.keys()].sort(), [`5:${running.address.toBase58()}:9000`, `6:${stopped.address.toBase58()}:9000`].sort());
  assert.deepEqual([...mem.alerted.keys()], [`5:${pending.address.toBase58()}`]);
});

// ---- outdated positions (opened under an earlier proof version) -------------------------------------------------------------------
import { accountView } from "../dist/zk/keeper.js";
import { proofOfIdl, proofOutdated } from "../dist/zk/proofid.js";
import { refundOutdatedIx, claimPda, accountPda, marketPda, vaultPda } from "../dist/zk/program.js";

const rawAcct = (o = {}) => ({
  owner: other, accountId: 1n, status: { open: {} }, requestSlot: 0, graceSlots: 300, outOfRangeSince: 0, oorPriceSlot: 0, rangeExpiry: 0,
  lo: 1n, hi: 2n, closedTs: 0, claimWindowSecs: 1000, settleWindowSecs: 500, closeMarkQ64: 0n, closeIndex: 0n, ...o,
});

test("the current proofs come from the IDL, and an account that differs in the version or the keys is outdated", () => {
  const cur = proofOfIdl(kProgram.idl);
  assert.deepEqual(cur, proofOfIdl(kIdl), "camel-cased or not");
  const recorded = JSON.parse(rfs(new URL("../../zk/spec/proof-versions.json", import.meta.url))).at(-1);
  assert.deepEqual(cur, { version: recorded.version, fingerprint: recorded.sha256.slice(0, 16) });
  const keys = [...Buffer.from(cur.fingerprint, "hex")], others = [...keys.slice(0, 7), keys[7] ^ 1];
  const outdated = (proofVersion, keysFingerprint, current = cur) => accountView(other, rawAcct({ proofVersion, keysFingerprint }), current).outdated;
  const v = cur.version, next = v + 1;
  assert.deepEqual([outdated(v, keys), outdated(v, others), outdated(next, keys), outdated(0, Array(8).fill(0))], [false, true, true, true]);
  // An IDL without the constants or the fields says nothing about it, and the program decides.
  assert.equal(proofOfIdl({}), undefined);
  assert.equal(proofOfIdl({ constants: kIdl.constants.filter((c) => c.name === "PROOF_VERSION") }), undefined);
  assert.deepEqual([outdated(next, others, null), proofOutdated({}, cur)], [false, false]);
});

test("an outdated position is only ever refunded, and only once anyone may", () => {
  const now = 1_000_100;
  const refund = ["refundOutdated"];
  const at = (a, o = {}) => forAcct(st({ accounts: [a], resolveStuck: true, ...o }), a);
  // A pending open: at once, whatever the ring says and with no fresh mark.
  assert.deepEqual(at(acct("PendingOpen", { requestSlot: 9_999, outdated: true })), refund);
  assert.deepEqual(at(acct("PendingOpen", { requestSlot: 1, outdated: true }), { ext: undefined, mark: 0n }), refund);
  // Open: strictly after the range expiry plus the claim window (1,000 s), never observed, defended or forfeited before.
  const open = (rangeExpiry) => acct("Open", { lo: 101n * Q, outOfRangeSince: 100, oorPriceSlot: 9_980, closeIndex: 5n, rangeExpiry, outdated: true });
  assert.deepEqual(at(open(now - 1000)), []);
  assert.deepEqual(at(open(now - 1001)), refund);
  // Forfeited: strictly after closed_ts plus the claim window alone. Closing or closed: plus the longer of the two windows.
  for (const settleWindowSecs of [500, 5000]) {
    const a = (closedTs) => acct("Forfeited", { closedTs, outdated: true, claimWindowSecs: 1000, settleWindowSecs });
    assert.deepEqual([at(a(now - 1000)), at(a(now - 1001))], [[], refund]);
  }
  for (const status of ["PendingClose", "Closed"]) {
    for (const w of [{ claimWindowSecs: 1000, settleWindowSecs: 500 }, { claimWindowSecs: 500, settleWindowSecs: 1000 }]) {
      const a = (closedTs) => acct(status, { closedTs, rangeExpiry: 0, outdated: true, ...w });
      assert.deepEqual(at(a(now - 1000)), [], `${status}: a current account would be swept or filled here`);
      assert.deepEqual(at(a(now - 1001)), refund, status);
    }
  }
  assert.deepEqual(at(acct("Done", { outdated: true })), []);
  // Its neighbours are played as usual.
  const cur = acct("Closed", { closedTs: 0 });
  const old = acct("Closed", { closedTs: 0, outdated: true });
  const plan = planActions(st({ accounts: [old, cur] }));
  assert.deepEqual(plan.map((x) => [x.kind, x.account.equals(old.address)]), [["refundOutdated", true], ["sweep", false]]);
});

test("an outdated pending open is not reported as a late fill", () => {
  const late = (o) => overdueOpens({ slot: 10_000, market: market(), accounts: [acct("PendingOpen", { requestSlot: 100, ...o })] }).length;
  assert.deepEqual([late({}), late({ outdated: true })], [1, 0]);
});

test("an outdated request never asks for a Pyth push", () => {
  const s = (o) => ({ slot: 10_000, now: 1_000_100, markets: new Map([[5, pythView()]]), accounts: new Map([[5, [acct("PendingClose", { requestSlot: 9_900, closedTs: 1_000_095, ...o })]]]) });
  assert.equal(feedsNeedingPush(s({})).length, 1);
  assert.deepEqual(feedsNeedingPush(s({ outdated: true })), []);
});

test("refundOutdatedIx matches the program's accounts, and the keeper sends it to the owner's associated token account", async () => {
  const [owner, usdcMint, caller] = [0, 1, 2].map(() => Keypair.generate().publicKey);
  const id = kProgram.programId, m = marketPda(id, 5);
  const ownerUsdc = getAssociatedTokenAddressSync(usdcMint, owner);
  const want = [caller, m, accountPda(id, m, owner, 1n), vaultPda(id, m), usdcMint, ownerUsdc, claimPda(id, m, owner)].map((k) => k.toBase58());
  const [ix] = await refundOutdatedIx(kProgram, { owner, marketId: 5, accountId: 1n, caller, usdcMint, ownerUsdc });
  const spec = kIdl.instructions.find((i) => i.name === "refund_outdated");
  assert.deepEqual(spec.accounts.map((a) => a.name), ["caller", "market", "account", "vault", "usdc_mint", "owner_usdc", "claim", "token_program", "system_program"]);
  assert.deepEqual(ix.keys.map((k) => [k.isSigner, k.isWritable]), spec.accounts.map((a) => [!!a.signer, !!a.writable]));
  assert.deepEqual(ix.keys.slice(0, 7).map((k) => k.pubkey.toBase58()), want);
  assert.equal(kProgram.coder.instruction.decode(Buffer.from(ix.data)).name, "refundOutdated");

  // On a Pyth market too: no Hermes and no price account.
  const a = acct("Closed", { owner, accountId: 1n, outdated: true });
  const market = { ...pythView(), usdcMint };
  const ixs = await buildAction(kProgram, market, act("refundOutdated", a), accMap(a), { ...pythCtx(null).c, signer: caller });
  assert.equal(ixs.length, 1);
  assert.deepEqual(ixs[0].keys.slice(0, 7).map((k) => k.pubkey.toBase58()), want);
  assert.equal(ixs[0].keys.length, spec.accounts.length);
});
