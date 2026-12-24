// Indexer: Helius webhook ingest, sqlite store, wallet stats, token flags, read API.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { normalizeTransaction as normTx, parseSwap, parseTransaction, parseNormalizedTransaction, needsSignerLookup, inferPumpLaunch, ringsideLaunchParser, RINGSIDE_LAUNCH_PROGRAM } from "../dist/indexer/helius.js";
import { SqliteStore, WASH_MIN_FUNDING_LAMPORTS } from "../dist/indexer/store.js";
import { SignerQueue, RpcSignerPort } from "../dist/indexer/signers.js";
import { DEAD_PRICE_DROP, SERIAL_RUGGER_MIN_LAUNCHES, SERIAL_RUGGER_MIN_DEAD_RATE, DEAD_WINDOW_SECONDS } from "../dist/indexer/creators.js";
import { walletStats, windowStats } from "../dist/indexer/stats.js";
import { bundles, holderBalances, insiders, snipers, topHolderConcentration, SNIPER_MAX_SLOTS, BUNDLE_MIN_WALLETS, INSIDER_MIN_FUNDING_LAMPORTS, TOP_HOLDERS } from "../dist/indexer/flags.js";
import { createIndexerServer, secretMatches, MAX_FEED_LIMIT, LEADERBOARD_MIN_TRADES, LEADERBOARD_MIN_VOLUME_SOL, RateLimiter, clientKey } from "../dist/indexer/server.js";

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/helius/${name}.json`, import.meta.url), "utf8"));
const CREATOR = "22S3bVxfkoJB5L5EhFo1Hp3T9EtX1qLG4dP9UDcRQN6B";
const ALICE = "99cnRnduE5KdqhuJmYN5YH3WcnSiPQ152bF3hbxSfvKU";
const BOB = "s7KMacZHd83q5bUtXhVkPPwRsxut1ipy93wfxmWpnn8";
const CAROL = "8y5FVi7aTTSjwvLQkXFyRojbDrL8w9svysX8mZcEgmyK";
const DAVE = "6fD1gQhJXSmhFniSDmtrxK3Mrfqtyg1ox7tESzyvcq1r";
const MINT = "AbYGhAcF86iLQpQQynmZPZAyMejskVFowy2P2LBktuaH";
const SECRET = "test-secret-not-real-0123456789";
const NOW = 1763990100;
const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg ?? ""} expected ${b}, got ${a}`);

/** Test stand-in for a program decoder: reports the launch. */
const fakeRingside = {
  programId: RINGSIDE_LAUNCH_PROGRAM,
  parse: (tx) => ({ launches: [{ mint: tx.instructions[0].accounts[1], creator: tx.feePayer, slot: tx.slot, timestamp: tx.timestamp, signature: tx.signature }] }),
};

async function startServer(parsers, extra = {}) {
  const store = extra.store ?? new SqliteStore(":memory:");
  const server = createIndexerServer({ store, webhookSecret: SECRET, parsers, now: () => NOW, ...extra });
  server.listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body, auth = SECRET) =>
    fetch(`${base}/webhooks/helius`, { method: "POST", headers: { "content-type": "application/json", ...(auth ? { authorization: auth } : {}) }, body: typeof body === "string" ? body : JSON.stringify(body) });
  const get = async (path, headers = {}) => { const r = await fetch(base + path, { headers }); return { status: r.status, body: await r.json(), headers: r.headers }; };
  return { store, server, post, get, stop: () => { server.close(); store.close(); } };
}

async function loadAll(post) {
  for (const f of ["launch", "funding", "swap-buy-jupiter", "batch", "swap-sell-pumpfun"]) assert.equal((await post(fixture(f))).status, 200, f);
}

test("parses an events.swap SOL buy", () => {
  const t = parseSwap(fixture("swap-buy-jupiter")[0]);
  assert.deepEqual(t, {
    signature: "5x9AVKHTZSDZ1oApPM3MqV3HkjpUu3diS7ePGVHCa3nKXgafKEmK85gFE7eXDP8HMFp8ZaDGKZUFeuG5QMuRc5M9",
    slot: 300000000, timestamp: 1763990001, source: "JUPITER", wallet: ALICE, mint: MINT, side: "buy", tokenAmount: 1_000_000, quote: "SOL", quoteAmount: 1.5,
  });
});

test("falls back to transfers when events.swap is empty; net SOL includes fees", () => {
  const t = parseSwap(fixture("swap-sell-pumpfun")[0]);
  assert.equal(t.side, "sell");
  assert.equal(t.wallet, ALICE);
  assert.equal(t.tokenAmount, 400_000);
  close(t.quoteAmount, 0.891);
  assert.equal(t.source, "PUMP_FUN");
});

test("USDC buys, ATA rent is not trade cost, failed transactions are skipped", () => {
  const [usdc, failed, rent] = fixture("batch");
  assert.deepEqual([parseSwap(usdc).quote, parseSwap(usdc).quoteAmount, parseSwap(usdc).tokenAmount, parseSwap(usdc).wallet], ["USDC", 50, 20_000, BOB]);
  assert.equal(parseTransaction(failed), null);
  const t = parseSwap(rent);
  assert.equal(t.wallet, CAROL);
  close(t.quoteAmount, 0.2, "rent excluded");
});

test("rejects malformed transactions and non-trades", () => {
  assert.equal(parseTransaction(null), null);
  assert.equal(parseTransaction({ signature: "x", slot: 1, timestamp: 1 }), null);
  assert.equal(parseTransaction({ ...fixture("swap-buy-jupiter")[0], slot: -1 }), null);
  // token-to-token: two non-quote mints move
  const tx = structuredClone(fixture("swap-buy-jupiter")[0]);
  tx.events.swap.nativeInput = null;
  tx.events.swap.tokenInputs = [{ userAccount: ALICE, mint: DAVE, rawTokenAmount: { tokenAmount: "5", decimals: 0 } }];
  tx.tokenTransfers = [];
  tx.nativeTransfers = [];
  assert.equal(parseTransaction(tx).trades.length, 0);
  // a plain transfer keeps its SOL transfers for insider detection
  const p = parseTransaction(fixture("funding")[0]);
  assert.deepEqual(p.transfers.map((t) => [t.from, t.to, t.lamports]), [[CREATOR, ALICE, 500_000_000]]);
});

test("Ringside hook: called only for transactions touching the program; data that is no launch instruction decodes to nothing", () => {
  const launch = fixture("launch")[0];
  assert.equal(ringsideLaunchParser.parse(launch), null, "a 12-byte non-Anchor payload is not a launch instruction");
  assert.equal(parseTransaction(launch).launches.length, 0);
  assert.deepEqual(parseTransaction(launch, [fakeRingside]).launches.map((l) => [l.mint, l.creator]), [[MINT, CREATOR]]);
  let calls = 0;
  parseTransaction(fixture("swap-buy-jupiter")[0], [{ programId: RINGSIDE_LAUNCH_PROGRAM, parse: () => (calls++, null) }]);
  assert.equal(calls, 0);
});

test("webhook auth: missing or wrong Authorization is 401, nothing stored", async () => {
  const s = await startServer();
  try {
    assert.equal((await s.post(fixture("swap-buy-jupiter"), null)).status, 401);
    assert.equal((await s.post(fixture("swap-buy-jupiter"), SECRET + "x")).status, 401);
    assert.equal((await s.post(fixture("swap-buy-jupiter"), `Bearer ${SECRET}`)).status, 401);
    assert.equal(s.store.walletTrades(ALICE).length, 0);
    assert.equal(secretMatches(SECRET, SECRET), true);
    assert.equal(secretMatches(undefined, SECRET), false);
    assert.equal(secretMatches("", ""), false);
    assert.throws(() => createIndexerServer({ store: s.store, webhookSecret: "" }));
  } finally { s.stop(); }
});

test("webhook ingest is idempotent on signature and validates the body", async () => {
  const s = await startServer();
  try {
    const r1 = await (await s.post(fixture("batch"))).json();
    assert.deepEqual(r1, { received: 3, ingested: 2, duplicates: 0, skipped: 1, trades: 2 });
    const r2 = await (await s.post(fixture("batch"))).json();
    assert.deepEqual(r2, { received: 3, ingested: 0, duplicates: 2, skipped: 1, trades: 0 });
    assert.equal(s.store.mintTrades(MINT).length, 2);
    assert.equal((await s.post("{not json")).status, 400);
    assert.equal((await s.post({ signature: "x" })).status, 400, "object, not array");
    assert.equal((await fetch(`http://127.0.0.1:${s.server.address().port}/webhooks/helius`)).status, 405);
  } finally { s.stop(); }
});

test("wallet stats: average-cost realised PnL, open positions, win rate, windows", () => {
  const T = (side, tokenAmount, quoteAmount, timestamp, extra = {}) => ({ signature: `s${timestamp}`, wallet: ALICE, mint: MINT, side, tokenAmount, quote: "SOL", quoteAmount, slot: timestamp, timestamp, source: "X", ...extra });
  const day = 86_400;
  const trades = [
    T("buy", 100, 1, NOW - 10 * day),
    T("buy", 100, 3, NOW - 9 * day), // avg cost 0.02
    T("sell", 50, 2, NOW - 2 * day), // +1.0
    T("sell", 100, 1, NOW - 3600), // 1.0 - 2.0 = -1.0
    T("sell", 100, 5, NOW - 60, { mint: DAVE }), // no indexed cost basis: ignored
    T("buy", 10, 1, NOW - 30, { mint: DAVE }),
    T("sell", 10, 2, NOW - 20, { mint: DAVE }), // +1.0
  ];
  const s = walletStats(ALICE, trades, NOW);
  close(s.windows["30d"].realisedPnl.SOL, 1.0);
  close(s.windows["7d"].realisedPnl.SOL, 1.0);
  close(s.windows["24h"].realisedPnl.SOL, 0.0);
  assert.equal(s.windows["30d"].winRate, 0.5, "MINT net 0 is not a win, DAVE is");
  assert.equal(s.windows["24h"].winRate, 0.5);
  assert.equal(s.windows["30d"].trades, 7);
  assert.equal(s.windows["7d"].trades, 5);
  assert.equal(s.windows["24h"].trades, 4);
  close(s.windows["7d"].volume.SOL, 2 + 1 + 5 + 1 + 2);
  assert.equal(s.openPositions.length, 1);
  assert.equal(s.openPositions[0].tokenAmount, 50);
  close(s.openPositions[0].avgCost, 0.02);
  close(s.openPositions[0].costBasis, 1);
  assert.equal(walletStats(ALICE, [], NOW).windows["7d"].winRate, null);
});

const buy = (wallet, slot, tokenAmount = 100) => ({ signature: `sig-${wallet}-${slot}`, wallet, mint: MINT, side: "buy", tokenAmount, quote: "SOL", quoteAmount: 1, slot, timestamp: slot, source: "X" });

test("flag: snipers within SNIPER_MAX_SLOTS of the first trade or launch", () => {
  assert.equal(SNIPER_MAX_SLOTS, 2);
  const trades = [buy(CREATOR, 100), buy(ALICE, 101), buy(BOB, 102), buy(BOB, 102, 50), buy(CAROL, 103)];
  assert.deepEqual(snipers(trades).map((s) => [s.wallet, s.slotsAfterStart, s.tokenAmount]), [[CREATOR, 0, 100], [ALICE, 1, 100], [BOB, 2, 150]]);
  assert.deepEqual(snipers(trades, 100, CREATOR).map((s) => s.wallet), [ALICE, BOB], "creator excluded");
  assert.deepEqual(snipers(trades, 101).map((s) => s.wallet), [ALICE, BOB, CAROL]);
  assert.deepEqual(snipers([]), []);
});

test("flag: bundles need BUNDLE_MIN_WALLETS distinct buyers in one slot", () => {
  assert.equal(BUNDLE_MIN_WALLETS, 3);
  const sells = { ...buy(DAVE, 200), side: "sell" };
  assert.deepEqual(bundles([buy(ALICE, 200), buy(BOB, 200), buy(BOB, 200), sells]), [], "duplicates and sells do not count");
  assert.deepEqual(bundles([buy(ALICE, 200), buy(BOB, 200), buy(CAROL, 200), buy(DAVE, 201)]), [{ slot: 200, wallets: [ALICE, CAROL, BOB].sort() }]);
});

test("flag: insiders funded by the creator before their first buy", () => {
  const tr = (to, slot, lamports = INSIDER_MIN_FUNDING_LAMPORTS) => ({ signature: `t${to}${slot}`, from: CREATOR, to, lamports, slot, timestamp: slot });
  const trades = [buy(ALICE, 100), buy(BOB, 100), buy(CAROL, 100), buy(CREATOR, 99)];
  const transfers = [tr(ALICE, 90), tr(BOB, 150), tr(CAROL, 95, INSIDER_MIN_FUNDING_LAMPORTS - 1), { ...tr(DAVE, 10), from: DAVE, to: ALICE }];
  assert.deepEqual(insiders(CREATOR, trades, transfers).map((i) => [i.wallet, i.fundingSlot, i.firstBuySlot]), [[ALICE, 90, 100]]);
});

test("flag: top-10 holder concentration", () => {
  assert.equal(TOP_HOLDERS, 10);
  const balances = new Map(Array.from({ length: 20 }, (_, i) => [`w${String(i).padStart(2, "0")}`, i < 10 ? 5 : 1]));
  const c = topHolderConcentration(balances);
  assert.equal(c.topHolders.length, 10);
  close(c.topShare, 50 / 60);
  assert.equal(c.flagged, true);
  const low = topHolderConcentration(balances, 1_000);
  close(low.topShare, 0.05);
  assert.equal(low.flagged, false);
  const hb = holderBalances([buy(ALICE, 1, 100), { ...buy(ALICE, 2, 100), side: "sell" }, buy(BOB, 3, 7)]);
  assert.deepEqual([...hb], [[BOB, 7]], "closed positions drop out");
});

test("read API: /token/:mint/flags end to end from fixtures", async () => {
  const s = await startServer([fakeRingside]);
  try {
    await loadAll(s.post);
    const { status, body } = await s.get(`/token/${MINT}/flags`);
    assert.equal(status, 200);
    assert.equal(body.creator, CREATOR);
    assert.equal(body.trades, 4);
    assert.deepEqual(body.snipers.map((x) => x.wallet).sort(), [ALICE, BOB, CAROL].sort());
    assert.deepEqual(body.insiders.map((i) => i.wallet), [ALICE]);
    assert.deepEqual(body.bundles, []);
    assert.equal(body.concentration.topHolders[0].wallet, ALICE);
    assert.equal((await s.get("/token/not-a-mint/flags")).status, 400);
  } finally { s.stop(); }
});

test("read API: /wallet and /feed with input validation and capped limits", async () => {
  const s = await startServer();
  try {
    await loadAll(s.post);
    const w = await s.get(`/wallet/${ALICE}`);
    assert.equal(w.status, 200);
    close(w.body.windows["7d"].realisedPnl.SOL, 0.891 - 0.6);
    assert.equal(w.body.openPositions[0].tokenAmount, 600_000);
    assert.equal((await s.get("/wallet/0OIl")).status, 400);

    const f = await s.get(`/feed?wallets=${ALICE},${BOB}&limit=10`);
    assert.equal(f.status, 200);
    assert.deepEqual(f.body.trades.map((t) => [t.wallet, t.side]), [[ALICE, "sell"], [BOB, "buy"], [ALICE, "buy"]]);
    const one = await s.get(`/feed?wallets=${ALICE},${BOB}&limit=1`);
    assert.equal(one.body.trades.length, 1);
    const page2 = await s.get(`/feed?wallets=${ALICE},${BOB}&limit=10&before=${one.body.next}`);
    assert.equal(page2.body.trades.length, 2);
    assert.equal((await s.get(`/feed?wallets=${ALICE}&limit=999999`)).status, 200, "limit is capped, not rejected");
    assert.ok(MAX_FEED_LIMIT <= 200);
    assert.equal((await s.get("/feed")).status, 400);
    assert.equal((await s.get(`/feed?wallets=${ALICE},bad`)).status, 400);
    assert.equal((await s.get(`/feed?wallets=${ALICE}&limit=-1`)).status, 400);
    assert.equal((await s.get(`/feed?wallets=${ALICE}&limit=1e3`)).status, 400);
    const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    const many = Array.from({ length: 101 }, (_, i) => ALICE.slice(0, -2) + B58[Math.floor(i / 58)] + B58[i % 58]).join(",");
    assert.equal((await s.get(`/feed?wallets=${many}`)).status, 400);
    assert.equal((await s.get("/nope")).status, 404);
  } finally { s.stop(); }
});

test("read API: /leaderboard ranks by window and metric", async () => {
  const d = await startServer();
  try {
    await loadAll(d.post);
    const lb = await d.get("/leaderboard?window=7d&by=pnl");
    assert.deepEqual(lb.body.entries, [], "fixture wallets are below the default minimum volume / trades");
    assert.equal(lb.body.minTrades, LEADERBOARD_MIN_TRADES);
    assert.equal(lb.body.minVolumeSol, LEADERBOARD_MIN_VOLUME_SOL);
  } finally { d.stop(); }
  const s = await startServer(undefined, { leaderboardMinVolumeSol: 0, leaderboardMinTrades: 1 });
  try {
    await loadAll(s.post);
    const lb = await s.get("/leaderboard?window=7d&by=pnl");
    assert.equal(lb.status, 200);
    assert.equal(lb.body.entries[0].wallet, ALICE);
    assert.equal(lb.body.entries[0].rank, 1);
    close(lb.body.entries[0].value, 0.291);
    assert.equal(lb.body.entries.length, 3);
    const byTrades = await s.get("/leaderboard?window=30d&by=trades&limit=1");
    assert.deepEqual(byTrades.body.entries.map((e) => [e.wallet, e.value]), [[ALICE, 2]]);
    assert.equal((await s.get("/leaderboard?window=1y")).status, 400);
    assert.equal((await s.get("/leaderboard?by=__proto__")).status, 400);
    assert.equal((await s.get("/leaderboard?window=toString")).status, 400);
  } finally { s.stop(); }
});

// ---------------------------------------------------------------------------
// Security review regressions (M4 denial of service, M5 leaderboard
// manipulation, L2 sponsored-trade attribution).

const SPONSOR = "9WEcBMSRNFyDsyZ964sGRQU7AR8VBchbUmxEHve8ejv5";
const TRADER = "EiTEoEJFpxofrtH36vJmqEPEjdJg4wu1BwvALBCaz8T9";
const CURVE = "6epuRPtABtf9xZYDJVzDBc7iuCSGdoWG7xfCG9isxddS";
const SPONSORS = new Set([SPONSOR]);
const timed = (label, fn, maxMs) => {
  const t0 = performance.now();
  const r = fn();
  const ms = performance.now() - t0;
  assert.ok(ms < maxMs, `${label} took ${ms.toFixed(0)} ms (limit ${maxMs})`);
  return r;
};
/** Distinct valid base58 addresses. */
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const addr = (i, prefix = "W") => { let s = ""; for (let n = i, k = 0; k < 6; k++, n = Math.floor(n / 58)) s = B58[n % 58] + s; return (prefix + "1111111111111111111111111111111111111").slice(0, 38) + s; };
const sigOf = (i) => addr(i, "S").padEnd(88, "z");
/** A ParsedTx with one trade. */
const ptx = (i, t) => ({ signature: t.signature, slot: t.slot, timestamp: t.timestamp, trades: [t], transfers: [], launches: [] });
const mk = (i, wallet, mint, side, tokenAmount, quoteAmount, timestamp) => ({ signature: sigOf(i), wallet, mint, side, tokenAmount, quote: "SOL", quoteAmount, slot: timestamp, timestamp, source: "X" });
const fundTx = (i, from, to, lamports, timestamp = NOW - 100) => ({ signature: sigOf(i), slot: timestamp, timestamp, trades: [], transfers: [{ signature: sigOf(i), from, to, lamports, slot: timestamp, timestamp }], launches: [] });

test("M4: snipers and walletStats handle 300k trades (no spread into Math.min/max)", () => {
  const trades = Array.from({ length: 300_000 }, (_, i) => ({ signature: "s" + i, wallet: "w" + (i % 7), mint: "m", side: "buy", tokenAmount: 1, quote: "SOL", quoteAmount: 1, slot: i + 5, timestamp: 1 + i, source: "X" }));
  const sn = timed("snipers", () => snipers(trades), 2_000);
  assert.deepEqual(sn.map((x) => x.slot), [5, 6, 7]);
  const ws = timed("walletStats", () => walletStats("w", trades, 10), 3_000);
  assert.equal(ws.lastTradeAt, 300_000);
});

test("M4: transfersFrom accepts 40k recipients; flags use a subquery for buyers", () => {
  const st = new SqliteStore(":memory:");
  try {
    const to = Array.from({ length: 40_000 }, (_, i) => addr(i));
    st.ingest(fundTx(1, CREATOR, to[39_999], 1_000_000_000));
    st.ingest(fundTx(2, CREATOR, ALICE, 1_000_000_000));
    const got = timed("transfersFrom", () => st.transfersFrom(CREATOR, to), 1_000);
    assert.deepEqual(got.map((t) => t.to), [to[39_999]]);
    // 40k buyers of one mint, the last one creator-funded.
    st.ingestMany(to.map((w, i) => ptx(i, mk(100 + i, w, MINT, "buy", 1, 0.01, NOW - 50))));
    assert.deepEqual(timed("transfersToBuyers", () => st.transfersToBuyers(CREATOR, MINT), 1_000).map((t) => t.to), [to[39_999]]);
  } finally { st.close(); }
});

/** Expected leaderboard from the reference replay (walletStats) over all wallets. */
function referenceBoard(byWallet, window, by, minVolumeSol, minTrades) {
  const rows = [];
  for (const [w, trades] of byWallet) {
    const s = walletStats(w, trades, NOW).windows[window];
    if (s.volume.SOL < minVolumeSol || s.trades < minTrades) continue;
    const value = by === "pnl" ? s.realisedPnl.SOL : by === "volume" ? s.volume.SOL : by === "trades" ? s.trades : s.winRate ?? -1;
    rows.push({ wallet: w, value });
  }
  return rows.sort((a, b) => b.value - a.value || (a.wallet < b.wallet ? -1 : 1));
}

test("M4/M5: leaderboard over 60k trades / 12k wallets is ranked in SQL from incremental aggregates", async () => {
  const store = new SqliteStore(":memory:");
  const byWallet = new Map();
  const txs = [];
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  // 60k rather than 300k trades: SQLite ingest runs ~35k trades/s here, and
  // the read path, not ingest, is what this guards. 12k wallets is well past
  // the old 5,000-wallet scan cap.
  const WALLETS = 12_000, PER = 5;
  for (let k = 0; k < PER; k++) {
    for (let w = 0; w < WALLETS; w++) {
      const i = k * WALLETS + w;
      const wallet = addr(w);
      const side = k % 3 === 2 ? "sell" : "buy";
      const t = mk(i, wallet, addr(w % 50, "M"), side, 100, side === "buy" ? 1 + rnd() : 1.2 + rnd() * 2, NOW - 3 * 86_400 + k * 600);
      txs.push(ptx(i, t));
      if (!byWallet.has(wallet)) byWallet.set(wallet, []);
      byWallet.get(wallet).push(t);
    }
  }
  // The best trader is the last wallet, far past the old 5,000-wallet scan cap.
  const star = addr(WALLETS - 1);
  const starSell = mk(9_999_999, star, addr(49, "M"), "sell", 100, 1_000, NOW - 60);
  txs.push(ptx(0, starSell));
  byWallet.get(star).push(starSell);
  assert.equal(txs.length, WALLETS * PER + 1);

  const t0 = performance.now();
  for (let i = 0; i < txs.length; i += 1_000) store.ingestMany(txs.slice(i, i + 1_000));
  const ingestMs = performance.now() - t0;

  const s = await startServer(undefined, { store, rateLimit: false });
  try {
    for (const by of ["pnl", "volume", "winrate", "trades"]) {
      const t1 = performance.now();
      const lb = await s.get(`/leaderboard?window=7d&by=${by}&limit=100`);
      const ms = performance.now() - t1;
      assert.equal(lb.status, 200);
      assert.ok(ms < 2_000, `leaderboard ${by} took ${ms.toFixed(0)} ms`);
      const ref = referenceBoard(byWallet, "7d", by, LEADERBOARD_MIN_VOLUME_SOL, LEADERBOARD_MIN_TRADES).slice(0, 100);
      assert.equal(lb.body.entries.length, 100);
      lb.body.entries.forEach((e, i) => close(e.value, ref[i].value, `${by} rank ${i + 1}`));
      if (by === "pnl") assert.equal(lb.body.entries[0].wallet, star);
    }
    const t2 = performance.now();
    await s.get("/leaderboard?window=7d&by=pnl&limit=100");
    assert.ok(performance.now() - t2 < 50, "second request is served from the response cache");
    console.log(`# ${txs.length} trades: ingest ${ingestMs.toFixed(0)} ms`);
    assert.ok(ingestMs < 8_000, `ingest took ${ingestMs.toFixed(0)} ms`);
  } finally { s.stop(); }
});

test("M5: aggregates are exact when trades arrive out of order, and rebuild on upgrade", async () => {
  const dir = mkdtempSync(join(tmpdir(), "idx-"));
  const path = join(dir, "i.db");
  try {
    const trades = [
      mk(1, ALICE, MINT, "buy", 100, 1, NOW - 5000),
      mk(2, ALICE, MINT, "buy", 100, 3, NOW - 4000),
      mk(3, ALICE, MINT, "sell", 50, 2, NOW - 3000),
      mk(4, ALICE, MINT, "sell", 150, 4, NOW - 2000),
      mk(5, ALICE, DAVE, "buy", 10, 1, NOW - 1000),
      mk(6, ALICE, DAVE, "sell", 10, 0.5, NOW - 500),
    ];
    const ref = walletStats(ALICE, trades, NOW).windows["7d"];
    const q = { sinceTimestamp: NOW - 604_800, by: "pnl", limit: 10, minVolumeSol: 0, minTrades: 0 };
    let st = new SqliteStore(path);
    for (const t of [...trades].reverse()) st.ingest(ptx(0, t)); // newest first
    let [row] = st.leaderboard(q);
    close(row.realisedPnl.SOL, ref.realisedPnl.SOL, "out-of-order pnl");
    assert.equal(row.winRate, ref.winRate);
    assert.equal(row.trades, 6);
    st.close();
    // An older database without aggregates is rebuilt on open.
    const raw = new DatabaseSync(path);
    raw.exec("DELETE FROM meta; DELETE FROM agg_hourly; DELETE FROM positions;");
    raw.close();
    st = new SqliteStore(path);
    [row] = st.leaderboard(q);
    close(row.realisedPnl.SOL, ref.realisedPnl.SOL, "rebuilt pnl");
    st.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("M5: leaderboard minimum volume and trade count are enforced", () => {
  const st = new SqliteStore(":memory:");
  try {
    assert.ok(LEADERBOARD_MIN_TRADES >= 2 && LEADERBOARD_MIN_VOLUME_SOL > 0);
    // One lucky round trip: huge PnL, too few trades.
    st.ingest(ptx(0, mk(1, BOB, MINT, "buy", 1, 1, NOW - 100)));
    st.ingest(ptx(0, mk(2, BOB, MINT, "sell", 1, 100, NOW - 90)));
    // Many dust trades: enough trades, too little volume.
    for (let i = 0; i < 10; i++) st.ingest(ptx(0, mk(10 + i, CAROL, MINT, i % 2 ? "sell" : "buy", 1, i % 2 ? 0.02 : 0.01, NOW - 80 + i)));
    // Qualifies.
    for (let i = 0; i < LEADERBOARD_MIN_TRADES; i++) st.ingest(ptx(0, mk(30 + i, ALICE, MINT, i % 2 ? "sell" : "buy", 1, i % 2 ? 1.5 : 1, NOW - 70 + i)));
    const rows = st.leaderboard({ sinceTimestamp: NOW - 86_400, by: "pnl", limit: 10, minVolumeSol: LEADERBOARD_MIN_VOLUME_SOL, minTrades: LEADERBOARD_MIN_TRADES });
    assert.deepEqual(rows.map((r) => r.wallet), [ALICE]);
  } finally { st.close(); }
});

test("M5: wash dampener drops PnL of mints traded by wallets that funded each other", () => {
  const st = new SqliteStore(":memory:");
  try {
    const q = { sinceTimestamp: NOW - 86_400, by: "pnl", limit: 10, minVolumeSol: 0, minTrades: 0 };
    // ALICE funds BOB, then they pass MINT back and forth: BOB books big "PnL".
    st.ingest(fundTx(1, ALICE, BOB, WASH_MIN_FUNDING_LAMPORTS));
    st.ingest(ptx(0, mk(2, BOB, MINT, "buy", 100, 1, NOW - 90)));
    st.ingest(ptx(0, mk(3, ALICE, MINT, "buy", 100, 50, NOW - 80)));
    st.ingest(ptx(0, mk(4, BOB, MINT, "sell", 100, 50, NOW - 70)));
    // BOB's honest trade on another mint still counts.
    st.ingest(ptx(0, mk(5, BOB, DAVE, "buy", 10, 1, NOW - 60)));
    st.ingest(ptx(0, mk(6, BOB, DAVE, "sell", 10, 2, NOW - 50)));
    // CAROL is unlinked: dust below the threshold does not link her to ALICE.
    st.ingest(fundTx(7, ALICE, CAROL, WASH_MIN_FUNDING_LAMPORTS - 1));
    st.ingest(ptx(0, mk(8, CAROL, MINT, "buy", 100, 1, NOW - 40)));
    st.ingest(ptx(0, mk(9, CAROL, MINT, "sell", 100, 3, NOW - 30)));
    const rows = st.leaderboard(q);
    assert.deepEqual(rows.map((r) => [r.wallet, Math.round(r.value * 1e6) / 1e6]), [[CAROL, 2], [BOB, 1]]);
    const bob = rows.find((r) => r.wallet === BOB);
    assert.deepEqual([bob.washExcluded.positions, bob.washExcluded.trades], [1, 2]);
    close(bob.washExcluded.pnlSol, 49);
    assert.deepEqual(st.washPositions(BOB), [MINT]);
    assert.deepEqual(st.washPositions(ALICE), [MINT]);
    assert.deepEqual(st.washPositions(CAROL), []);
    // A link that appears after both traded marks retroactively.
    st.ingest(fundTx(10, CAROL, BOB, WASH_MIN_FUNDING_LAMPORTS));
    assert.deepEqual(st.washPositions(CAROL), [MINT]);
    assert.deepEqual(st.leaderboard(q).map((r) => r.wallet), [BOB]);
  } finally { st.close(); }
});

test("L2: sponsored trades are attributed to the signing trader, not the fee payer", () => {
  const [buyTx, sellTx, topup] = fixture("sponsored");
  assert.equal(buyTx.feePayer, SPONSOR);
  // Unconfigured, the sponsor (fee payer, paid ATA rent, took a token fee) looks like a buyer.
  assert.equal(parseSwap(buyTx).wallet, SPONSOR);
  const b = parseSwap(buyTx, { sponsors: SPONSORS });
  assert.deepEqual([b.wallet, b.side, b.tokenAmount, b.quote], [TRADER, "buy", 1_990_000, "SOL"]);
  close(b.quoteAmount, 1.0101, "curve + protocol fee + sponsor fee recovery; sponsor-paid rent excluded");
  const s = parseSwap(sellTx, { sponsors: SPONSORS });
  assert.deepEqual([s.wallet, s.side, s.tokenAmount], [TRADER, "sell", 1_990_000], "signer ordering picks the trader over the curve");
  close(s.quoteAmount, 1.1879);
  // Not configured as ours, the gas-only fee payer is a third party: no guessing who traded.
  assert.equal(parseSwap(sellTx), null);
  // Without account order the trader and the curve are indistinguishable: no trade rather than a wrong one.
  assert.equal(parseSwap({ ...sellTx, accountData: [] }, { sponsors: SPONSORS }), null);
  // An events.swap naming the sponsor is ignored.
  const ev = { ...buyTx, events: { swap: { nativeInput: { account: SPONSOR, amount: "1000" }, tokenOutputs: [{ userAccount: SPONSOR, mint: MINT, rawTokenAmount: { tokenAmount: "5", decimals: 0 } }] } } };
  assert.equal(parseSwap(ev, { sponsors: SPONSORS }).wallet, TRADER);
  // Sponsor gas top-ups are not stored as funding.
  assert.equal(parseTransaction(topup).transfers.length, 1);
  assert.equal(parseTransaction(topup, undefined, { sponsors: SPONSORS }).transfers.length, 0);
  assert.notEqual(CURVE, TRADER);
});

test("L2: webhook uses INDEXER_SPONSOR_ADDRESSES end to end", async () => {
  const s = await startServer(undefined, { sponsorAddresses: [SPONSOR] });
  try {
    assert.equal((await s.post(fixture("sponsored"))).status, 200);
    assert.equal(s.store.walletTrades(SPONSOR).length, 0);
    const w = await s.get(`/wallet/${TRADER}`);
    close(w.body.windows["7d"].realisedPnl.SOL, 1.1879 - 1.0101);
  } finally { s.stop(); }
});

test("M4: per-IP rate limit on the read API (webhook and /health exempt)", async () => {
  const s = await startServer(undefined, { rateLimit: { windowMs: 60_000, max: 3 } });
  try {
    for (let i = 0; i < 3; i++) assert.equal((await s.get(`/wallet/${ALICE}`)).status, 200);
    const r = await s.get("/leaderboard");
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers.get("retry-after")) > 0);
    assert.equal((await s.get("/health")).status, 200);
    assert.equal((await s.post(fixture("funding"))).status, 200);
  } finally { s.stop(); }
  let t = 0;
  const rl = new RateLimiter(1_000, 2, 100, () => t);
  assert.deepEqual([rl.take("a"), rl.take("a"), rl.take("a") > 0], [0, 0, true]);
  t = 1_000;
  assert.equal(rl.take("a"), 0, "window resets");
  for (let i = 0; i < 1_000; i++) rl.take("k" + i);
  assert.ok(rl.size <= 100, "memory is bounded");
  assert.equal(clientKey("2001:db8:1:2:aaaa::1"), clientKey("2001:db8:1:2:ffff:1:2:3"), "IPv6 keyed by /64");
  assert.notEqual(clientKey("2001:db8:1:2::1"), clientKey("2001:db8:1:3::1"));
  assert.equal(clientKey("::ffff:10.0.0.1"), "10.0.0.1");
});

test("M4: stalled requests are cut off by the request timeout", async () => {
  const { connect } = await import("node:net");
  const s = await startServer(undefined, { requestTimeoutMs: 300 });
  try {
    const sock = connect(s.server.address().port, "127.0.0.1");
    sock.write("GET /health HTTP/1.1\r\nHost: x\r\n"); // never finishes the headers
    const t0 = performance.now();
    await new Promise((resolve) => { sock.on("close", resolve); sock.on("error", resolve); sock.resume(); });
    assert.ok(performance.now() - t0 < 2_000);
  } finally { s.stop(); }
});

test("M4: leaderboard responses are cached briefly", async () => {
  const s = await startServer(undefined, { leaderboardMinVolumeSol: 0, leaderboardMinTrades: 1, cacheTtlMs: 60_000 });
  try {
    const a = await s.get("/leaderboard?window=7d&by=trades");
    await loadAll(s.post);
    assert.deepEqual((await s.get("/leaderboard?window=7d&by=trades")).body, a.body, "served from cache");
    assert.ok((await s.get("/leaderboard?window=7d&by=trades&limit=10")).body.entries.length > 0, "other keys are fresh");
  } finally { s.stop(); }
});

// ---------------------------------------------------------------------------
// Helius parsed-events format (https://www.helius.dev/docs/parsed-events/parsed-response.md), alongside enhanced transactions.
// The documented webhook behaviour is "leave Enhanced Transaction webhook payload handling unchanged", so delivery of the new
// shape to /webhooks/helius is unverified; these tests cover the documented REST response shape fed through the same ingest.
// ---------------------------------------------------------------------------
import { isParsedEvent, normalizeTransaction } from "../dist/indexer/helius.js";

test("parsed events: the Quickstart swap normalises to a Trade", () => {
  const [ev] = fixture("parsed-events-swap-quickstart");
  assert.equal(isParsedEvent(ev), true);
  assert.equal(isParsedEvent(fixture("swap-buy-jupiter")[0]), false);
  const n = normalizeTransaction(ev);
  assert.deepEqual([n.timestamp, n.slot, n.type, n.source], [1784487060, 433950192, "SWAP", "JUPITER"]);
  const p = parseTransaction(ev);
  assert.equal(p.trades.length, 1);
  const t = p.trades[0];
  assert.deepEqual([t.wallet, t.mint, t.side, t.quote, t.source, t.slot, t.timestamp], ["GV6UUmNxz2RpKxmNAPadYKb7uQpszwqQAu3qLJxVdC52", "pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn", "buy", "SOL", "JUPITER", 433950192, 1784487060]);
  close(t.tokenAmount, 64672839.26195, "rawTokenAmount / 10^decimals");
  close(t.quoteAmount, 1498.5, "wSOL leg counts as SOL");
  assert.equal(p.transfers.length, 0, "a trade's legs are not funding");
});

test("parsed events: error status, failed transaction and a null blockTime are dropped", () => {
  const [ev] = fixture("parsed-events-swap-quickstart");
  assert.equal(parseTransaction({ signature: ev.signature, parserStatus: "ERROR", parserError: { code: "x", message: "y" } }), null);
  assert.equal(parseTransaction({ ...ev, parsed: { ...ev.parsed, transactionStatus: "ERROR", error: { InstructionError: [0, "Custom"] } } }), null);
  assert.equal(parseTransaction({ ...ev, parsed: { ...ev.parsed, blockTime: null } }), null);
  assert.equal(parseTransaction({ ...ev, parserStatus: "OK", parsed: undefined }), null);
});

test("parsed events: sponsored trades attribute to the signing trader and skip INDEXER_SPONSOR_ADDRESSES", () => {
  const [buyEv, sellEv] = fixture("parsed-events-sponsored");
  const [buyOld, sellOld] = fixture("sponsored");
  assert.deepEqual(normalizeTransaction(buyEv).signers.sort(), [SPONSOR, TRADER].sort());
  for (const [ev, old] of [[buyEv, buyOld], [sellEv, sellOld]]) {
    const a = parseSwap(ev, { sponsors: SPONSORS });
    const b = parseSwap(old, { sponsors: SPONSORS });
    assert.equal(a.wallet, TRADER);
    assert.deepEqual([a.side, a.tokenAmount, a.quote, a.slot, a.timestamp], [b.side, b.tokenAmount, b.quote, b.slot, b.timestamp], "both formats agree");
    close(a.quoteAmount, b.quoteAmount);
  }
  // Unconfigured, the fee-payer sponsor still wins as in the old format (it is a signer and took a token fee).
  assert.equal(parseSwap(buyEv).wallet, SPONSOR);
  // Signer required: a non-signing wallet is never the trader, even if it is the only one with a token delta.
  const noTraderSigner = structuredClone(sellEv);
  for (const i of noTraderSigner.parsed.instructions) for (const a of i.decoded.accounts) if (a.pubkey === TRADER) a.isSigner = false;
  assert.equal(parseSwap(noTraderSigner, { sponsors: SPONSORS }), null);
  // An incoming enhanced transaction cannot smuggle in a signer list.
  assert.equal(parseSwap({ ...sellOld, signers: [CURVE] }, { sponsors: SPONSORS }).wallet, TRADER);
});

test("parsed events: without decoded signer flags the old inference applies", () => {
  const [, sellEv] = fixture("parsed-events-sponsored");
  const bare = structuredClone(sellEv);
  bare.parsed.instructions = [];
  assert.equal(normalizeTransaction(bare).signers, undefined);
  assert.equal(parseSwap(bare, { sponsors: SPONSORS }), null, "ambiguous without account order: no trade rather than a wrong trader");
});

test("parsed events: webhook ingest accepts both formats in one batch", async () => {
  const s = await startServer(undefined, { sponsorAddresses: [SPONSOR] });
  try {
    const mixed = [...fixture("parsed-events-sponsored"), fixture("swap-buy-jupiter")[0], ...fixture("parsed-events-swap-quickstart"), { signature: "x", parserStatus: "ERROR" }];
    const r = await s.post(mixed);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.deepEqual([body.received, body.skipped, body.duplicates, body.trades], [5, 1, 0, 4], JSON.stringify(body));
  } finally { s.stop(); }
});

test("live Helius swaps: net balances, not the summary; no guessing pool accounts; gas-only fee payers", async () => {
  const { readFileSync } = await import("node:fs");
  const { parseTransaction } = await import("../dist/indexer/helius.js");
  const live = JSON.parse(readFileSync(new URL("./fixtures/helius/live-swaps.json", import.meta.url), "utf8")).txs;
  const one = (k) => parseTransaction(live[k])?.trades ?? [];
  // Multi-hop with a leftover intermediate token: ambiguous, so no trade (the summary named the intermediate token).
  assert.equal(one("3DEmpZHu").length, 0);
  // Token-for-token routed through SOL: the summary named a pool account; the fee payer traded, but not against SOL.
  assert.equal(one("2ZeY43Nu").length, 0);
  // Token-2022 transfer fee: the wallet got 4698.256547, not the 4945.533208 the summary says; wrapped SOL counted once.
  const [fee] = one("5z576FzZ");
  assert.equal(fee.wallet, "4owmCQuvYE3zK4Pco24cLXKK1Fn23Hva1g7gzTNgyRn6");
  assert.equal(fee.side, "buy");
  assert.ok(Math.abs(fee.tokenAmount - 4698.256547) < 1e-6);
  assert.ok(Math.abs(fee.quoteAmount - 0.000141173) < 1e-12);
  // A third-party bot paid gas and was the only signer: buyer vault and bonding curve can't be told apart, so no trade.
  assert.equal(one("2ToZUsXk").length, 0);
  // Labelled SWAP but just a token transfer with no SOL leg.
  assert.equal(one("364Vt5MG").length, 0);
});

// ---- signer lookup for third-party-gas trades ----
const liveTxs = () => JSON.parse(readFileSync(new URL("./fixtures/helius/live-swaps.json", import.meta.url), "utf8")).txs;
const BOT_TX = () => liveTxs()["2ToZUsXk"];
const BOT_FEE_PAYER = "Gygj9QQby4j2jryqyqBHvLP7ctv2SaANgh4sCb69BUpA";
const BOT_BUYER = "BwWK17cbHxwWBKZkUYvzxLcNQ1YVyaFezduWbtm2de6s";
const BOT_MINT = "97T5TfNPmF4CeHnHvNSLdRkZEGhzdrmncNnHPzrvpump";
const stubPort = (fn) => { const p = { calls: 0, signers: async (sig) => { p.calls++; return fn(sig); } }; return p; };
/** The bot swap under a different (valid-looking) signature. */
const botVariant = (i) => { const t = BOT_TX(); t.signature = t.signature.slice(0, -2) + "abcdefghij"[i] + "Z"; return t; };

test("signer lookup: ambiguous third-party-gas swap is flagged; resolved signers decide the trader", () => {
  const tx = normTx(BOT_TX());
  assert.equal(needsSignerLookup(tx), true);
  assert.equal(needsSignerLookup(normTx(liveTxs()["5z576FzZ"])), false, "self-paid trade is not ambiguous");
  assert.equal(needsSignerLookup(tx, { sponsors: new Set([BOT_FEE_PAYER]) }), false, "sponsored: existing inference");
  // only the fee payer signed: the buyer vault did not, so no trade
  assert.equal(parseNormalizedTransaction({ ...tx, signers: [BOT_FEE_PAYER] }).trades.length, 0);
  const [t] = parseNormalizedTransaction({ ...tx, signers: [BOT_FEE_PAYER, BOT_BUYER] }).trades;
  assert.equal(t.wallet, BOT_BUYER);
  assert.equal(t.mint, BOT_MINT);
  assert.equal(t.side, "buy");
});

test("signer queue: webhook returns without a trade, worker stores the buyer once; replays are idempotent", async () => {
  const store = new SqliteStore(":memory:");
  let release;
  const gate = new Promise((r) => { release = r; });
  const port = stubPort(async () => { await gate; return [BOT_FEE_PAYER, BOT_BUYER]; });
  const queue = new SignerQueue(port, store);
  const s = await startServer(undefined, { store, signerQueue: queue });
  try {
    const body = await (await s.post([BOT_TX()])).json();
    assert.deepEqual([body.ingested, body.trades, body.queued], [1, 0, 1]);
    assert.equal(store.walletTrades(BOT_BUYER).length, 0, "ingest did not wait for the lookup");
    release();
    await queue.idle();
    assert.equal(store.walletTrades(BOT_BUYER).length, 1);
    const again = await (await s.post([BOT_TX()])).json();
    assert.deepEqual([again.ingested, again.duplicates, again.queued], [0, 1, 0]);
    await queue.idle();
    assert.equal(port.calls, 1);
    assert.equal(store.addTrades(store.walletTrades(BOT_BUYER)), 0, "re-storing the same trade adds nothing");
    assert.equal(store.walletTrades(BOT_BUYER).length, 1);
    const h = (await s.get("/health")).body;
    assert.deepEqual([h.ok, h.signerQueue.resolved, h.signerQueue.tradesStored, h.signerQueue.dropped], [true, 1, 1, 0]);
  } finally { s.stop(); }
});

test("signer queue: fee payer only, null, throw and timeout all mean no trade", async () => {
  const store = new SqliteStore(":memory:");
  const cases = [() => [BOT_FEE_PAYER], () => null, () => { throw new Error("rpc down"); }, () => new Promise(() => {})];
  try {
    for (const [i, fn] of cases.entries()) {
      const q = new SignerQueue(stubPort(fn), store, { timeoutMs: 30, log: () => {} });
      const tx = normTx(botVariant(i));
      assert.equal(q.consider(tx), true);
      await q.idle();
      assert.equal(q.stats().tradesStored, 0, `case ${i}`);
    }
    assert.equal(store.walletTrades(BOT_BUYER).length, 0);
  } finally { store.close(); }
});

test("signer queue: bounded, drops the oldest and counts them", async () => {
  const store = new SqliteStore(":memory:");
  let release;
  const gate = new Promise((r) => { release = r; });
  const seen = [];
  const port = { signers: async (sig) => { seen.push(sig); await gate; return [BOT_FEE_PAYER, BOT_BUYER]; } };
  const q = new SignerQueue(port, store, { maxQueue: 2 });
  try {
    const txs = [0, 1, 2, 3, 4].map((i) => normTx(botVariant(i)));
    for (const t of txs) assert.equal(q.consider(t), true);
    assert.equal(q.consider(txs[4]), false, "already queued");
    assert.deepEqual([q.stats().queued, q.stats().dropped], [2, 3]);
    release();
    await q.idle();
    assert.deepEqual(seen, [txs[3].signature, txs[4].signature], "the newest two survive");
    assert.equal(store.walletTrades(BOT_BUYER).length, 2);
  } finally { store.close(); }
});

test("rpc signer port: first numRequiredSignatures keys, cached, timed out and rate limited", async () => {
  const keys = ["A1", "B2", "C3", "D4"];
  let calls = 0, lastBody;
  const ok = async (_url, init) => { calls++; lastBody = JSON.parse(init.body); return { ok: true, json: async () => ({ result: { transaction: { message: { header: { numRequiredSignatures: 2 }, accountKeys: keys } } } }) }; };
  const port = new RpcSignerPort("http://rpc.test", { fetch: ok, minIntervalMs: 0 });
  assert.deepEqual(await port.signers("sigA"), ["A1", "B2"]);
  assert.deepEqual(await port.signers("sigA"), ["A1", "B2"]);
  assert.equal(calls, 1, "cache hit");
  assert.equal(lastBody.method, "getTransaction");
  assert.deepEqual(lastBody.params, ["sigA", { maxSupportedTransactionVersion: 0, encoding: "json" }]);
  const nul = new RpcSignerPort("http://rpc.test", { fetch: async () => ({ ok: true, json: async () => ({ result: null }) }), minIntervalMs: 0 });
  assert.equal(await nul.signers("sigB"), null);
  const hang = new RpcSignerPort("http://rpc.test", { fetch: (_u, init) => new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted")))), timeoutMs: 20, minIntervalMs: 0 });
  assert.equal(await hang.signers("sigC"), null);
  const starts = [];
  const slow = new RpcSignerPort("http://rpc.test", { fetch: async (...a) => { starts.push(Date.now()); return ok(...a); }, minIntervalMs: 40 });
  await Promise.all([slow.signers("s1"), slow.signers("s2"), slow.signers("s3")]);
  assert.ok(starts[2] - starts[0] >= 70, `requests spaced: ${starts[2] - starts[0]}ms`);
});

// ---- creator reputation ----
const T0 = NOW - 3 * 86_400;
const CREATOR_X = "5yPdvSUXfMBfGMRKYUGE8ZtxgesrXAnUrXzdGSYduQHb";
const mintN = (n) => ["Hq2wp8", "9M4giF", "GesfTA", "13ec7X", "FUUuz2", "MAyhSm"][n].padEnd(43, "x") + "1";
let seq = 0;
const ctrade = (mint, side, tokens, sol, ts, source = "PUMP_FUN", wallet = ALICE) => ({ signature: `ct${++seq}`, wallet, mint, side, tokenAmount: tokens, quote: "SOL", quoteAmount: sol, slot: ts, timestamp: ts, source });
const ctx = (trades, launches = []) => ({ signature: `ctx${++seq}`, slot: 1, timestamp: trades[0]?.timestamp ?? 1, trades, transfers: [], launches });
const launchOf = (mint, ts, creator = CREATOR_X) => ({ mint, creator, slot: ts, timestamp: ts, signature: `l${mint}` });

function seedCreator(store, { creator = CREATOR_X } = {}) {
  const [healthy, dead1, dead2, dead3] = [0, 1, 2, 3].map(mintN);
  for (const m of [healthy, dead1, dead2, dead3]) store.ingest({ ...ctx([], [launchOf(m, T0, creator)]) , signature: `L${m}` });
  // healthy: price 1 -> 3, keeps trading after the first hour
  store.ingestMany([ctx([ctrade(healthy, "buy", 100, 100, T0 + 10), ctrade(healthy, "buy", 100, 300, T0 + 7200), ctrade(healthy, "sell", 10, 25, T0 + 80_000)])]);
  // dead1: peak 1, then price 0.05 (95% below the peak), trading goes on
  store.ingestMany([ctx([ctrade(dead1, "buy", 100, 100, T0 + 5), ctrade(dead1, "sell", 100, 5, T0 + 7000)])]);
  // dead2: a single trade, nothing after the first hour
  store.ingestMany([ctx([ctrade(dead2, "buy", 100, 100, T0 + 20), ctrade(dead2, "buy", 100, 100, T0 + 3000)])]);
  // dead3: price halves only (not dead by price) but nothing after the first hour: dead
  store.ingestMany([ctx([ctrade(dead3, "buy", 100, 100, T0 + 30), ctrade(dead3, "sell", 100, 50, T0 + 600)])]);
  return { healthy, dead1, dead2, dead3 };
}

test("creator stats: one healthy coin and three dead ones", () => {
  const store = new SqliteStore(":memory:");
  try {
    const m = seedCreator(store);
    const st = store.creatorStats(CREATOR_X, NOW);
    assert.deepEqual([st.launched, st.matured, st.dead, st.graduated, st.deadRate, st.serialRugger], [4, 4, 3, 0, 0.75, true]);
    const coins = store.creatorCoins(CREATOR_X, NOW, 10);
    const byMint = Object.fromEntries(coins.map((c) => [c.mint, c]));
    assert.equal(byMint[m.healthy].status, "alive");
    assert.deepEqual([m.dead1, m.dead2, m.dead3].map((x) => byMint[x].status), ["dead", "dead", "dead"]);
    assert.equal(byMint[m.dead1].firstTradeAt, T0 + 5);
    close(byMint[m.dead1].peakPrice, 1);
    close(byMint[m.dead1].lastPrice, 0.05);
    assert.equal(store.creatorCoins(CREATOR_X, NOW, 2).length, 2);
    assert.equal(store.creatorStats(ALICE, NOW).launched, 0);
  } finally { store.close(); }
});

test("creator stats: a coin dies by price alone; young coins are pending; graduation is derived", () => {
  const store = new SqliteStore(":memory:");
  try {
    const [a, b, c] = [0, 1, 2].map(mintN);
    for (const m of [a, b, c]) store.ingest({ ...ctx([], [launchOf(m, T0)]), signature: `L${m}` });
    store.ingestMany([ctx([ctrade(a, "buy", 100, 100, T0), ctrade(a, "sell", 100, 9, T0 + 9000, "PUMP_FUN"), ctrade(a, "buy", 1, 0.5, T0 + 90_000)])]);
    // b: a 91% fall within 24h, trading goes on, then it recovers after the window (ignored)
    store.ingestMany([ctx([ctrade(b, "buy", 100, 100, T0), ctrade(b, "sell", 100, 9, T0 + 9000), ctrade(b, "buy", 100, 900, T0 + 2 * 86_400, "PUMP_AMM")])]);
    // c is still inside its 24h window
    store.ingestMany([ctx([ctrade(c, "buy", 100, 100, NOW - 600)])]);
    const st = store.creatorStats(CREATOR_X, NOW);
    assert.deepEqual([st.launched, st.matured, st.dead, st.graduated], [3, 2, 2, 1]);
    assert.equal(store.creatorCoins(CREATOR_X, NOW, 5).find((x) => x.mint === c).status, "pending");
    assert.equal(store.creatorCoins(CREATOR_X, NOW, 5).find((x) => x.mint === b).graduated, true);
    assert.equal(DEAD_PRICE_DROP, 0.9);
  } finally { store.close(); }
});

test("creator stats do not depend on trade arrival order", () => {
  const trades = (m) => [ctrade(m, "buy", 100, 100, T0 + 10), ctrade(m, "buy", 100, 300, T0 + 7200), ctrade(m, "sell", 100, 1, T0 + 8000), ctrade(m, "buy", 10, 1, T0 + 100_000)];
  const view = (order) => {
    const store = new SqliteStore(":memory:");
    try {
      const m = mintN(0);
      store.ingest({ ...ctx([], [launchOf(m, T0)]), signature: "L" });
      const t = trades(m);
      for (const i of order) store.ingestMany([ctx([t[i]])]);
      return [store.creatorStats(CREATOR_X, NOW), store.creatorCoins(CREATOR_X, NOW, 5)];
    } finally { store.close(); }
  };
  assert.deepEqual(view([3, 2, 1, 0]).map((x) => JSON.stringify(x)), view([0, 1, 2, 3]).map((x) => JSON.stringify(x)));
});

test("creator stats: rebuilt from trades when the aggregate version changes", () => {
  const path = `${process.env.TMPDIR ?? "/tmp"}/indexer-creators-${process.pid}.db`;
  const a = new SqliteStore(path);
  seedCreator(a);
  const want = JSON.stringify(a.creatorStats(CREATOR_X, NOW));
  a.close();
  const { DatabaseSync } = require_sqlite();
  const raw = new DatabaseSync(path);
  raw.exec("DELETE FROM token_stats; UPDATE meta SET value = '0' WHERE key = 'agg_version'");
  raw.close();
  const b = new SqliteStore(path);
  try { assert.equal(JSON.stringify(b.creatorStats(CREATOR_X, NOW)), want); } finally { b.close(); }
});
function require_sqlite() { return globalThis.process.getBuiltinModule("node:sqlite"); }

test("pump.fun creation transactions: creator inferred, sponsor never the creator", () => {
  const [raw] = fixture("pump-create");
  const p = parseTransaction(raw);
  assert.deepEqual(p.launches, [{ mint: MINT, creator: CREATOR, slot: 300000010, timestamp: 1763990010, signature: raw.signature }]);
  assert.equal(parseTransaction({ ...raw, type: "TOKEN_MINT" }).launches.length, 1);
  assert.equal(parseTransaction({ ...raw, source: "JUPITER" }).launches.length, 0);
  assert.equal(parseTransaction({ ...raw, type: "SWAP" }).launches.length, 0);
  assert.equal(parseTransaction(raw, undefined, { sponsors: new Set([CREATOR]) }).launches.length, 0);
  assert.equal(inferPumpLaunch({ ...raw, signers: [CREATOR, ALICE] }, new Set([CREATOR])).creator, ALICE);
});

test("GET /creator/:wallet and token flags with serial_rugger", async () => {
  const s = await startServer(undefined, { rateLimit: { windowMs: 60_000, max: 3 } });
  try {
    const m = seedCreator(s.store);
    const r = await s.get(`/creator/${CREATOR_X}?limit=3`);
    assert.equal(r.status, 200);
    assert.deepEqual([r.body.launched, r.body.dead, r.body.deadRate, r.body.serialRugger, r.body.recent.length], [4, 3, 0.75, true, 3]);
    const f = (await s.get(`/token/${m.healthy}/flags`)).body;
    assert.equal(f.creator, CREATOR_X);
    assert.equal(f.creatorStats.dead, 3);
    assert.deepEqual(f.flags, ["serial_rugger"]);
    assert.equal((await s.get("/creator/not-an-address")).status, 400);
    assert.equal((await s.get(`/creator/${ALICE}`)).status, 429, "shares the read rate limit");
    // a token without a known creator
    assert.equal(SERIAL_RUGGER_MIN_LAUNCHES, 3);
    assert.equal(SERIAL_RUGGER_MIN_DEAD_RATE, 0.7);
    assert.equal(DEAD_WINDOW_SECONDS, 86_400);
  } finally { s.stop(); }
});

test("token flags: no serial_rugger below the launch threshold, null stats without a creator", async () => {
  const s = await startServer();
  try {
    const [a, b] = [0, 1].map(mintN);
    for (const m of [a, b]) s.store.ingest({ ...ctx([ctrade(m, "buy", 1, 1, T0)], m === a ? [launchOf(m, T0)] : []), signature: `S${m}` });
    const fa = (await s.get(`/token/${a}/flags`)).body;
    assert.deepEqual([fa.flags, fa.creatorStats.launched, fa.creatorStats.serialRugger], [[], 1, false]);
    const fb = (await s.get(`/token/${b}/flags`)).body;
    assert.deepEqual([fb.creatorStats, fb.flags], [null, []]);
  } finally { s.stop(); }
});

// ---------------------------------------------------------------------------------------------
// Ringside launch program decoder (ringsideLaunchParser).
//
// The ringside-launch-*.json fixtures are CONSTRUCTED, not recorded: devnet RPC was not reachable
// when they were made. client/scripts/ringside-launch-fixtures.mjs builds them from
// target/idl/ringside_launch.json (discriminators, Borsh args, account order) and the program's
// curve and fee math, with its own encoder. Swap them for recorded devnet transactions when
// available; the expected numbers below then come from the recorded TradeEvent logs.
// ---------------------------------------------------------------------------------------------
import { RINGSIDE_LAUNCH_IX, RINGSIDE_LAUNCH_SOURCE, RINGSIDE_LAUNCH_BATCH_SOURCE, RINGSIDE_TOKEN_DECIMALS, parseRingsideLaunch, decodeRingsideLaunchInstruction, base58Decode } from "../dist/indexer/helius.js";

const rsFixture = (name) => fixture(`ringside-launch-${name}`).txs;
const RS = {
  creator: "8ZiWodPxkfS9TmuQkJ6y3bMi7sscJPsMHCgn2m2Ak7Tk",
  sniper: "4KB3KuUNz4Sjv4ahizdgXuLqstSS674bKpCGTTEdhGuZ",
  bundler: "98Myr7b983VDAzV7ehd5GTLKt4CmerGrststL8P4jwfZ",
  whale: "E11S5xPtiWNRNMDSBa6LxxWNMTWB1YbRiQfVM6sDKWtW",
  mintA: "A4Xkgd7ZGVGow7cWWXKvEGRVEEJvU1MmWzPcqZWaWxTa", // plain create, sniped and sold
  mintB: "2Dz3eNj3oQ5x43sJvPzqYAVFYCmBTzkuHXpjf2AVm7HW", // create with a dev buy
  mintC: "8s9UDHin9rtSowCAo4bF8vhtFidsikXNTFzJXoDGCsuP", // last buy, then migrate
  mintD: "HMyXFXn2yqxErgB5xBeQXveT3q1f5wX1PUQsuTCXT5MX", // bundled launch
  poolC: "6i8GC5MDTMB66SgrUQ4L8trdGcRxD9qYz8BbPWWYJ1Q1",
  slot: 431_000_000,
};
const tokens = (raw) => raw / 10 ** 6;
const lamports = (l) => l / 1e9;

test("Ringside decoder: layouts match target/idl/ringside_launch.json and the program's DECIMALS", () => {
  const idl = JSON.parse(readFileSync(new URL("../../target/idl/ringside_launch.json", import.meta.url), "utf8"));
  for (const name of ["create_token", "buy", "sell", "migrate", "deposit_open", "deposit_open_limit", "cross_open", "claim_open", "claim_open_dev"]) {
    const ix = idl.instructions.find((i) => i.name === name);
    assert.deepEqual([...RINGSIDE_LAUNCH_IX[name].discriminator], ix.discriminator, `${name} discriminator`);
    assert.deepEqual([...RINGSIDE_LAUNCH_IX[name].accounts], ix.accounts.map((a) => a.name), `${name} accounts`);
  }
  const args = (n) => idl.instructions.find((i) => i.name === n).args.map((a) => [a.name, a.type]);
  assert.deepEqual(args("buy"), [["sol_in", "u64"], ["min_tokens_out", "u64"]]);
  assert.deepEqual(args("sell"), [["tokens_in", "u64"], ["min_sol_out", "u64"]]);
  assert.deepEqual(args("migrate"), []);
  assert.deepEqual(args("deposit_open"), [["lamports", "u64"]]);
  assert.deepEqual(args("deposit_open_limit"), [["lamports", "u64"], ["limit_step", "u8"]]);
  for (const n of ["cross_open", "claim_open", "claim_open_dev"]) assert.deepEqual(args(n), [], n);
  assert.deepEqual(args("create_token"), [["args", { defined: { name: "CreateTokenArgs" } }]]);
  const cta = idl.types.find((t) => t.name === "CreateTokenArgs").type.fields.map((f) => [f.name, f.type]);
  assert.deepEqual(cta, [["name", "string"], ["symbol", "string"], ["uri", "string"], ["dev_buy_lamports", "u64"], ["window_slots", "u64"], ["cap_bps", "u16"]]);
  const lib = readFileSync(new URL("../../programs/ringside_launch/src/lib.rs", import.meta.url), "utf8");
  assert.equal(Number(/pub const DECIMALS: u8 = (\d+);/.exec(lib)[1]), RINGSIDE_TOKEN_DECIMALS);
  assert.equal(RINGSIDE_LAUNCH_PROGRAM, "AfZWCTaDQEC9CVTwXkH7pFtDXs4RtLWCK5godexWQDVH", "tests run with the devnet ids");
});

test("Ringside decoder: base58 and argument decoding", () => {
  assert.deepEqual([...base58Decode("1112")], [0, 0, 0, 1]);
  assert.deepEqual([...base58Decode("")], []);
  assert.equal(base58Decode("0OIl"), null);
  assert.equal(base58Decode(42), null);
  const create = rsFixture("create")[1].instructions[2];
  const d = decodeRingsideLaunchInstruction(create.data);
  // A create_token from before the opening batch: the arguments end at dev_buy_lamports, so no window.
  assert.deepEqual(d, { encoding: "base58", ix: { kind: "create_token", name: "Ringside Test", symbol: "RTEST", uri: "https://example.invalid/rtest.json", devBuyLamports: 20_000_000n, windowSlots: 0n, capBps: 0 } });
  const buyIx = rsFixture("buy")[1].instructions[0];
  assert.deepEqual(decodeRingsideLaunchInstruction(buyIx.data).ix, { kind: "buy", solIn: 1_000_000_000n, minTokensOut: 2_475_000_000_000n });
  // The same bytes as base64 (parsed-events rawData, if Helius sends it that way) decode the same.
  const b64 = Buffer.from(base58Decode(buyIx.data)).toString("base64");
  assert.deepEqual(decodeRingsideLaunchInstruction(b64), { encoding: "base64", ix: { kind: "buy", solIn: 1_000_000_000n, minTokensOut: 2_475_000_000_000n } });
});

test("Ringside create_token: a launch; a dev buy is a locked, exact trade at the arg's SOL", () => {
  const [plain, dev] = rsFixture("create");
  const p = parseTransaction(plain);
  assert.deepEqual(p.launches, [{ mint: RS.mintA, creator: RS.creator, slot: RS.slot, timestamp: 1_797_100_000, signature: plain.signature }]);
  assert.deepEqual(p.trades, []);
  assert.equal(p.graduations, undefined, "no graduations key without a graduation");

  const q = parseTransaction(dev);
  assert.deepEqual(q.launches.map((l) => [l.mint, l.creator, l.slot]), [[RS.mintB, RS.creator, RS.slot + 10]]);
  assert.equal(q.trades.length, 1);
  const t = q.trades[0];
  assert.deepEqual(
    { ...t, tokenAmount: undefined },
    { signature: dev.signature, slot: RS.slot + 10, timestamp: 1_797_100_004, wallet: RS.creator, mint: RS.mintB, side: "buy", tokenAmount: undefined, quote: "SOL", quoteAmount: 0.02, source: RINGSIDE_LAUNCH_SOURCE, kind: "dev_buy", exact: true },
  );
  close(t.tokenAmount, tokens(40_872_258_560_984));
  // The creator also paid the launch fee and rent to the same accounts: none of it is in the trade.
  const paid = dev.nativeTransfers.filter((n) => n.fromUserAccount === RS.creator).reduce((s, n) => s + n.amount, 0);
  assert.ok(lamports(paid) > 0.02 + 0.02, "transfers include the launch fee and rent");
});

test("Ringside buy: exact SOL from the buy's own transfers (ATA rent excluded), the sol_in arg is only a ceiling", () => {
  const [snipe, last] = rsFixture("buy");
  const [t] = parseTransaction(snipe).trades;
  assert.deepEqual([t.wallet, t.mint, t.side, t.slot, t.kind, t.exact, t.source], [RS.sniper, RS.mintA, "buy", RS.slot, "buy", true, RINGSIDE_LAUNCH_SOURCE]);
  close(t.quoteAmount, 0.3);
  close(t.tokenAmount, tokens(399_850_690_087_829));
  const [u] = parseTransaction(last).trades;
  assert.deepEqual([u.wallet, u.mint, u.exact], [RS.whale, RS.mintC, true]);
  close(u.quoteAmount, lamports(18_013_177), "the last buy is charged only what the remaining tokens cost");
  close(u.tokenAmount, 2_500_000);
  assert.ok(u.quoteAmount < 1, "below sol_in (1 SOL)");
});

test("Ringside buy: called through another program (CPI) and without inner instructions", () => {
  const snipe = rsFixture("buy")[0];
  const expectTrade = parseTransaction(snipe).trades[0];
  // A router wraps the buy: its CPIs follow it in the router's flat inner list, then the router's own.
  const routed = structuredClone(snipe);
  const ix = routed.instructions.find((i) => i.programId === RINGSIDE_LAUNCH_PROGRAM);
  const router = { programId: BOB, accounts: [RS.sniper], data: "3Bxs4h24hBtQy9rw", innerInstructions: [{ ...ix, innerInstructions: undefined }, ...ix.innerInstructions, { programId: "11111111111111111111111111111111", accounts: [RS.sniper, ix.accounts[3]], data: "3Bxs4h24hBtQy9rw" }] };
  routed.instructions = routed.instructions.map((i) => (i === ix ? router : i));
  const r = parseTransaction(routed).trades;
  assert.equal(r.length, 1);
  close(r[0].quoteAmount, expectTrade.quoteAmount, "the router's later transfer to the curve is not the buy's");
  close(r[0].tokenAmount, expectTrade.tokenAmount);

  // No inner instructions: the trader's only buy, so the transfer summaries are pinned on it, still exact.
  const flat = structuredClone(snipe);
  for (const i of flat.instructions) i.innerInstructions = [];
  const [f] = parseTransaction(flat).trades;
  assert.equal(f.exact, true);
  close(f.quoteAmount, 0.3);
  close(f.tokenAmount, expectTrade.tokenAmount);

  // Nothing but the instruction: the args, as bounds, flagged inexact.
  const bare = { ...flat, nativeTransfers: [], tokenTransfers: [], accountData: [] };
  const [b] = parseTransaction(bare).trades;
  assert.equal(b.exact, false);
  close(b.quoteAmount, 0.3, "sol_in");
  close(b.tokenAmount, tokens(395_852_183_186_950), "min_tokens_out");
});

test("Ringside sell: tokens from the arg, SOL from the curve's payout (net of fee and insurance, rent refund excluded)", () => {
  const [part, rest] = rsFixture("sell");
  const [a] = parseTransaction(part).trades;
  assert.deepEqual([a.wallet, a.mint, a.side, a.kind, a.exact], [RS.sniper, RS.mintA, "sell", "sell", true]);
  close(a.tokenAmount, tokens(133_283_563_362_609));
  close(a.quoteAmount, lamports(130_407_296));
  const [b] = parseTransaction(rest).trades;
  assert.equal(b.exact, true);
  close(b.tokenAmount, tokens(266_567_126_725_220));
  close(b.quoteAmount, lamports(163_622_706), "the closed token account's rent refund is not sale proceeds");
  // Without balance changes: min_sol_out, flagged inexact.
  const [c] = parseTransaction({ ...part, accountData: [] }).trades;
  assert.deepEqual([c.exact, c.side], [false, "sell"]);
  close(c.quoteAmount, lamports(129_103_223));
  // Proceeds below min_sol_out are impossible on chain: the curve attribution is rejected.
  const off = structuredClone(part);
  off.accountData.find((x) => x.account === "3ZY95dh1eGqwjGWLtsrEdcrsUt7CW1pC8oybxQvvHwPj").nativeBalanceChange = -1000;
  assert.equal(parseTransaction(off).trades[0].exact, false);
});

// B-M1: lamports reaching the seller from other programs in the same transaction are not proceeds.
const SYSTEM = "11111111111111111111111111111111";
const STAKE = "Stake11111111111111111111111111111111111111";
const EXTRA = 1_000_000_000_000; // 1,000 SOL moved to the seller by something other than the curve
const withExtraInflow = (tx, source, ix) => {
  const t = structuredClone(tx);
  t.accountData.find((x) => x.account === RS.sniper).nativeBalanceChange += EXTRA;
  const row = t.accountData.find((x) => x.account === source);
  if (row) row.nativeBalanceChange -= EXTRA;
  else t.accountData.push({ account: source, nativeBalanceChange: -EXTRA, tokenBalanceChanges: [] });
  if (ix) t.instructions.push(ix);
  return t;
};
const NONCE = "GkVRwWDXwgbbSJgSbZWhmZqJhnmA9WQ4Y7mWjJ1u9X3q";
const STAKE_ACC = "8opHzTAnfzRpPEx21XtnrVTX28YQuCpAjcn1PczScKh";
const le64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const b58 = (buf) => { // minimal base58 encoder for the test data
  const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = BigInt("0x" + (buf.toString("hex") || "0")), out = "";
  while (n > 0n) { out = A[Number(n % 58n)] + out; n /= 58n; }
  for (const x of buf) { if (x === 0) out = "1" + out; else break; }
  return out;
};
const bundledSells = () => {
  const [part] = rsFixture("sell");
  const expected = lamports(130_407_296); // the curve's payout to the seller, net of its fee and insurance cuts
  const nonce = { programId: SYSTEM, accounts: [NONCE, RS.sniper, "SysvarRecentB1ockHashes11111111111111111111", "SysvarRent111111111111111111111111111111111", RS.sniper], data: b58(Buffer.concat([Buffer.from([5, 0, 0, 0]), le64(EXTRA)])), innerInstructions: [] };
  const stake = { programId: STAKE, accounts: [STAKE_ACC, RS.sniper, "SysvarC1ock11111111111111111111111111111111", "SysvarStakeHistory1111111111111111111111111", RS.sniper], data: b58(Buffer.concat([Buffer.from([4, 0, 0, 0]), le64(EXTRA)])), innerInstructions: [] };
  return {
    expected,
    nonce: withExtraInflow(part, NONCE, nonce),
    stake: withExtraInflow(part, STAKE_ACC, stake),
    close: withExtraInflow(part, "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zDtBMwk", null), // Anchor `close = owner`: a direct lamport edit, no instruction
  };
};
for (const kind of ["nonce", "stake", "close"]) {
  test(`Ringside sell bundled with a ${kind} withdraw/close that pays the seller: proceeds are only the curve payout (B-M1)`, () => {
    const b = bundledSells();
    const [t] = parseTransaction(b[kind]).trades;
    assert.equal(t.side, "sell");
    assert.ok(t.quoteAmount < 1, `recorded ${t.quoteAmount} SOL`);
    if (t.exact) close(t.quoteAmount, b.expected, "exact proceeds are the curve payout");
    else assert.ok(t.quoteAmount <= b.expected + 1e-9, "inexact falls back to a bound");
  });
}

test("Ringside sell: proceeds come from the curve's payout; a tampered curve or fee leg is inexact (B-M1)", () => {
  const [part, rest] = rsFixture("sell");
  for (const [tx, want] of [[part, 130_407_296], [rest, 163_622_706]]) {
    const [t] = parseTransaction(tx).trades;
    assert.equal(t.exact, true);
    close(t.quoteAmount, lamports(want));
  }
  // Curve leg missing from the balance changes: cannot attribute, so inexact (min_sol_out).
  const noCurve = structuredClone(part);
  noCurve.accountData = noCurve.accountData.filter((x) => x.account !== "3ZY95dh1eGqwjGWLtsrEdcrsUt7CW1pC8oybxQvvHwPj");
  assert.equal(parseTransaction(noCurve).trades[0].exact, false);
  // A System transfer into the curve in the same transaction muddies its balance change: inexact.
  const muddy = structuredClone(part);
  muddy.instructions.push({ programId: SYSTEM, accounts: [BOB, "3ZY95dh1eGqwjGWLtsrEdcrsUt7CW1pC8oybxQvvHwPj"], data: b58(Buffer.concat([Buffer.from([2, 0, 0, 0]), le64(5)])), innerInstructions: [] });
  assert.equal(parseTransaction(muddy).trades[0].exact, false);
});

// Another launch instruction on the same curve can move its lamports too: the curve's balance change is then not one sell's payout.
const SELL_CURVE = "3ZY95dh1eGqwjGWLtsrEdcrsUt7CW1pC8oybxQvvHwPj";
const launchDisc = (name) => createHash("sha256").update(`global:${name}`).digest().subarray(0, 8);
const addPayout = (tx, wallet, lamportsOut) => {
  tx.accountData.find((x) => x.account === SELL_CURVE).nativeBalanceChange -= lamportsOut;
  const row = tx.accountData.find((x) => x.account === wallet);
  if (row) row.nativeBalanceChange += lamportsOut;
  else tx.accountData.push({ account: wallet, nativeBalanceChange: lamportsOut, tokenBalanceChanges: [] });
};

test("Ringside sell: two wallets selling on one curve in one transaction are both inexact", () => {
  const [part] = rsFixture("sell");
  const tx = structuredClone(part);
  const first = tx.instructions.find((i) => i.programId === RINGSIDE_LAUNCH_PROGRAM);
  const second = structuredClone(first);
  second.accounts = second.accounts.map((a) => (a === RS.sniper ? BOB : a));
  tx.instructions.push(second);
  addPayout(tx, BOB, 130_407_296);
  const trades = parseTransaction(tx).trades;
  assert.deepEqual(trades.map((t) => t.wallet).sort(), [RS.sniper, BOB].sort());
  for (const t of trades) {
    assert.equal(t.exact, false, t.wallet);
    close(t.quoteAmount, lamports(129_103_223), "min_sol_out, not both payouts");
  }
});

test("Ringside sell beside a creator fee claim on the same curve is inexact", () => {
  const [part] = rsFixture("sell");
  const claim = (curve) => ({ programId: RINGSIDE_LAUNCH_PROGRAM, accounts: [BOB, curve], data: b58(launchDisc("claim_creator_fees")), innerInstructions: [] });
  const tx = structuredClone(part);
  tx.instructions.push(claim(SELL_CURVE));
  addPayout(tx, BOB, 40_000_000);
  const [t] = parseTransaction(tx).trades;
  assert.equal(t.exact, false);
  close(t.quoteAmount, lamports(129_103_223), "min_sol_out, not the payout plus the claimed fees");
  // A claim on another curve leaves the sell's attribution alone.
  const other = structuredClone(part);
  other.instructions.push(claim(BOB));
  const [u] = parseTransaction(other).trades;
  assert.equal(u.exact, true);
  close(u.quoteAmount, lamports(130_407_296));
});

test("Ringside migrate: a graduation with the Raydium pool; no trades", () => {
  const [m] = rsFixture("migrate");
  const p = parseTransaction(m);
  assert.deepEqual(p.graduations, [{ mint: RS.mintC, pool: RS.poolC, slot: 431_009_100, timestamp: 1_797_103_640, signature: m.signature, source: RINGSIDE_LAUNCH_SOURCE }]);
  assert.deepEqual([p.trades, p.launches], [[], []]);
});

test("Ringside bundle: one wallet's trades in one transaction merge; other wallets stay separate", () => {
  const [tx] = rsFixture("bundle");
  const p = parseTransaction(tx);
  assert.deepEqual(p.launches.map((l) => [l.mint, l.creator]), [[RS.mintD, RS.creator]]);
  const byWallet = Object.fromEntries(p.trades.map((t) => [t.wallet, t]));
  assert.equal(p.trades.length, 2);
  const c = byWallet[RS.creator];
  assert.deepEqual([c.side, c.kind, c.exact], ["buy", undefined, true], "dev buy + buy: one row, kind unset");
  close(c.quoteAmount, 0.07);
  close(c.tokenAmount, tokens(40_872_258_560_984 + 89_742_355_877_799));
  const b = byWallet[RS.bundler];
  assert.deepEqual([b.kind, b.exact, b.slot], ["buy", true, RS.slot + 20]);
  close(b.quoteAmount, 0.07);
  close(b.tokenAmount, tokens(102_266_375_226_107));
});

test("Ringside: failed, unknown, malformed and other-program transactions decode to nothing and never throw", () => {
  const [failed] = rsFixture("failed");
  assert.equal(parseTransaction(failed), null);
  assert.equal(ringsideLaunchParser.parse(failed), null);
  for (const tx of rsFixture("unknown")) {
    assert.equal(ringsideLaunchParser.parse(tx), null, tx.signature);
    const p = parseTransaction(tx);
    assert.deepEqual([p.trades, p.launches, p.graduations], [[], [], undefined]);
  }
  // The same buy under another program id (e.g. the mainnet program while indexing devnet).
  const snipe = rsFixture("buy")[0];
  assert.equal(parseRingsideLaunch(snipe, "93SNU1SHESDHoMkHqyd24wy7NMnRSxJvvpvHWj3UEf7w"), null);
  // Truncated or corrupted data and accounts, chopped at every length: never throws.
  const ix = snipe.instructions.find((i) => i.programId === RINGSIDE_LAUNCH_PROGRAM);
  for (let n = 0; n <= ix.data.length; n++) {
    const tx = structuredClone(snipe);
    const j = tx.instructions.find((i) => i.programId === RINGSIDE_LAUNCH_PROGRAM);
    j.data = ix.data.slice(0, n);
    j.accounts = j.accounts.slice(0, n % 12);
    for (const inner of j.innerInstructions) inner.data = inner.data.slice(0, n % 20);
    assert.doesNotThrow(() => parseTransaction(tx));
  }
  for (const bad of [{ ...snipe, instructions: [null, 5, { programId: RINGSIDE_LAUNCH_PROGRAM }] }, { ...snipe, instructions: "x" }, { ...snipe, accountData: [null], nativeTransfers: [null] }]) {
    assert.doesNotThrow(() => parseTransaction(bad));
  }
});

test("Ringside end to end: webhook ingest, launch slot and snipers in the creation slot", async () => {
  const s = await startServer();
  try {
    for (const f of ["create", "buy", "sell", "migrate", "failed", "unknown", "bundle"]) assert.equal((await s.post(rsFixture(f))).status, 200, f);
    const launch = s.store.launch(RS.mintA);
    assert.deepEqual([launch.creator, launch.slot], [RS.creator, RS.slot]);
    const trades = s.store.mintTrades(RS.mintA);
    assert.deepEqual(trades.map((t) => [t.wallet, t.side, t.slot]), [[RS.sniper, "buy", RS.slot], [RS.sniper, "sell", RS.slot + 150], [RS.sniper, "sell", RS.slot + 300]]);
    assert.deepEqual(snipers(trades, launch.slot, launch.creator).map((x) => [x.wallet, x.slotsAfterStart]), [[RS.sniper, 0]]);
    const d = s.store.launch(RS.mintD);
    const dt = s.store.mintTrades(RS.mintD);
    assert.equal(dt.length, 2);
    assert.deepEqual(snipers(dt, d.slot, d.creator).map((x) => x.wallet), [RS.bundler], "the creator's own buys are not snipes");
    assert.equal(s.store.mintTrades(RS.mintB).length, 1, "the dev buy is stored");
  } finally { s.stop(); }
});

// ---- opening batch (client/scripts/ringside-launch-fixtures.mjs, launch E) ----------------------
const OPEN = {
  mint: "CoesgV4jRPXG6B5CcP6jaccgZVD6nRzgPfTTpVdZB582",
  windowSlots: 300,
  slot: RS.slot + 40,
  keeper: "FNfcdQpedmKNsSaXZpdYNDCFwTqCWUYHnRXCwoGJA8DY",
  claims: { sniper: 111_111_111_111_111, bundler: 74_074_074_074_074, dev: 14_814_814_814_814 },
  refunds: { sniper: 85_719_675, bundler: 57_146_450, dev: 11_429_290 },
};

test("Ringside opening batch: a windowed create is a launch with its window; the dev buy is a deposit", () => {
  const [create] = rsFixture("opening");
  const ix = create.instructions.find((i) => i.programId === RINGSIDE_LAUNCH_PROGRAM);
  assert.deepEqual(decodeRingsideLaunchInstruction(ix.data).ix, {
    kind: "create_token", name: "Ringside Test", symbol: "RTEST", uri: "https://example.invalid/rtest.json", devBuyLamports: 20_000_000n, windowSlots: 300n, capBps: 2500,
  });
  const p = parseTransaction(create);
  assert.deepEqual(p.launches, [{ mint: OPEN.mint, creator: RS.creator, slot: OPEN.slot, timestamp: create.timestamp, signature: create.signature, windowSlots: OPEN.windowSlots }]);
  assert.deepEqual(p.trades, [{
    signature: create.signature, slot: OPEN.slot, timestamp: create.timestamp, wallet: RS.creator, mint: OPEN.mint, side: "buy", tokenAmount: 0,
    quote: "SOL", quoteAmount: 0.02, source: RINGSIDE_LAUNCH_BATCH_SOURCE, kind: "deposit", exact: true,
  }], "SOL in, no tokens yet, and not the locked dev buy of a launch without a window");
});

test("Ringside opening batch: a deposit is the SOL it moves (not the deposit account's rent or the ATA)", () => {
  const [, sniper, bundler] = rsFixture("opening");
  const [a] = parseTransaction(sniper).trades;
  assert.deepEqual([a.wallet, a.mint, a.side, a.tokenAmount, a.kind, a.exact, a.source], [RS.sniper, OPEN.mint, "buy", 0, "deposit", true, RINGSIDE_LAUNCH_BATCH_SOURCE]);
  close(a.quoteAmount, 0.15);
  const [b] = parseTransaction(bundler).trades;
  assert.deepEqual([b.wallet, b.kind], [RS.bundler, "deposit"]);
  close(b.quoteAmount, 0.1);
});

test("Ringside opening batch: a deposit with a limit price reads the same as a plain one", () => {
  const [, sniper] = rsFixture("opening");
  const tx = structuredClone(sniper);
  const ix = tx.instructions.find((i) => i.programId === RINGSIDE_LAUNCH_PROGRAM);
  const plain = decodeRingsideLaunchInstruction(ix.data).ix;
  const data = Buffer.alloc(17);
  Buffer.from(RINGSIDE_LAUNCH_IX.deposit_open_limit.discriminator).copy(data, 0);
  data.writeBigUInt64LE(plain.lamports, 8);
  data[16] = 5;
  ix.data = data.toString("base64");
  assert.deepEqual(decodeRingsideLaunchInstruction(ix.data).ix, { kind: "deposit_open", lamports: plain.lamports, limitStep: 5 });
  assert.deepEqual(parseTransaction(tx).trades, parseTransaction(sniper).trades);
  assert.equal(decodeRingsideLaunchInstruction(data.subarray(0, 16).toString("base64")), null, "no limit step: malformed");
});

test("Ringside opening batch: claims are the tokens each depositor got, to the depositor whoever sent them", () => {
  const claims = rsFixture("opening")[3];
  assert.equal(claims.feePayer, OPEN.keeper);
  const p = parseTransaction(claims);
  assert.deepEqual(p.launches, []);
  const by = Object.fromEntries(p.trades.map((t) => [t.wallet, t]));
  assert.deepEqual(Object.keys(by).sort(), [RS.creator, RS.sniper, RS.bundler].sort(), "the keeper that sent the claims is nobody's buyer");
  for (const [wallet, raw] of [[RS.sniper, OPEN.claims.sniper], [RS.bundler, OPEN.claims.bundler], [RS.creator, OPEN.claims.dev]]) {
    const t = by[wallet];
    assert.deepEqual([t.mint, t.side, t.kind, t.exact, t.source], [OPEN.mint, "buy", "batch", true, RINGSIDE_LAUNCH_BATCH_SOURCE], wallet);
    close(t.tokenAmount, tokens(raw), wallet);
    close(t.quoteAmount, -lamports(OPEN.refunds[wallet === RS.sniper ? "sniper" : wallet === RS.bundler ? "bundler" : "dev"]), "the refund comes off the cost");
  }
  // The tokens come from the claim's own transfer, not from a summary that could be another's.
  // Without the transfer summaries (which carry the mint) the mint comes from the balance changes.
  const noSummaries = parseTransaction({ ...claims, tokenTransfers: [] }).trades;
  assert.equal(noSummaries.length, 3);
  close(noSummaries.find((t) => t.wallet === RS.sniper).tokenAmount, tokens(OPEN.claims.sniper));
  assert.ok(noSummaries.every((t) => t.mint === OPEN.mint));
  // The market opens after the cross: an ordinary curve buy.
  const [m] = parseTransaction(rsFixture("opening")[4]).trades;
  assert.deepEqual([m.wallet, m.kind, m.source], [RS.whale, "buy", RINGSIDE_LAUNCH_SOURCE]);
});

test("Ringside sell beside a claim on the same curve: the claim's refund leaves the curve too, so proceeds are inexact", () => {
  const [part] = rsFixture("sell");
  const curve = "3ZY95dh1eGqwjGWLtsrEdcrsUt7CW1pC8oybxQvvHwPj";
  const payout = 130_407_296, minSolOut = 129_103_223, refund = 40_000_000;
  const claimsTx = rsFixture("opening")[3];
  const claims = claimsTx.instructions.filter((i) => ["claim_open", "claim_open_dev"].includes(decodeRingsideLaunchInstruction(i.data)?.ix.kind));
  assert.deepEqual([...new Set(claims.map((i) => decodeRingsideLaunchInstruction(i.data).ix.kind))].sort(), ["claim_open", "claim_open_dev"]);
  for (const claim of claims) {
    const tx = structuredClone(part);
    const ix = structuredClone(claim);
    ix.accounts[2] = curve; // the curve's position in both claim instructions
    tx.instructions.unshift(ix);
    tx.accountData.find((x) => x.account === curve).nativeBalanceChange -= refund;
    tx.accountData.find((x) => x.account === RS.sniper).nativeBalanceChange += refund;
    const t = parseTransaction(tx).trades.find((x) => x.wallet === RS.sniper && x.side === "sell");
    assert.equal(t.exact, false);
    close(t.quoteAmount, lamports(minSolOut), "min_sol_out, not the payout plus the refund");
    // A claim on another curve leaves the sell's attribution alone.
    const other = structuredClone(part);
    other.instructions.unshift(structuredClone(claim));
    const u = parseTransaction(other).trades.find((x) => x.wallet === RS.sniper && x.side === "sell");
    assert.equal(u.exact, true);
    close(u.quoteAmount, lamports(payout));
  }
});

test("Ringside opening batch: cost basis is the deposit less the refund, prices skip the batch, flags look at the market only", async () => {
  const s = await startServer();
  try {
    assert.equal((await s.post(rsFixture("opening"))).status, 200);
    const launch = s.store.launch(OPEN.mint);
    assert.deepEqual([launch.creator, launch.slot, launch.windowSlots], [RS.creator, OPEN.slot, OPEN.windowSlots]);
    const trades = s.store.mintTrades(OPEN.mint);
    assert.equal(trades.length, 7, "3 deposits, 3 claims, 1 market buy");

    // The sniper: deposit 0.15 SOL, then the claim, which takes the refund back off the cost.
    const w = await s.get(`/wallet/${RS.sniper}`);
    assert.equal(w.status, 200);
    const [pos] = w.body.openPositions;
    assert.equal(pos.mint, OPEN.mint);
    close(pos.tokenAmount, tokens(OPEN.claims.sniper));
    const paid = 0.15 - lamports(OPEN.refunds.sniper);
    close(pos.costBasis, paid);
    for (const w_ of Object.values(w.body.windows)) if (w_.trades === 2) close(w_.volume.SOL, paid);

    // Three wallets put SOL into the batch in the creation slot, and the first buyers got the batch
    // price: neither is a bundle or a snipe. The market opens at the cross, so the first market buy
    // starts the snipe clock.
    const f = await s.get(`/token/${OPEN.mint}/flags`);
    assert.equal(f.status, 200);
    assert.equal(f.body.openingWindowSlots, OPEN.windowSlots);
    assert.deepEqual(f.body.bundles, []);
    assert.deepEqual(f.body.snipers.map((x) => x.wallet), [RS.whale]);
    // Without the batch filter the same trades are flagged twice: the deposits' slot and the claims'.
    assert.deepEqual(bundles(trades).map((b) => b.slot), [OPEN.slot, OPEN.slot + OPEN.windowSlots]);
    // The holders include the batch.
    assert.ok(f.body.concentration.topHolders.some((h) => h.wallet === RS.sniper));
  } finally { s.stop(); }
});

test("Ringside opening batch: a claim's zero SOL never sets a price", () => {
  const store = new SqliteStore(":memory:");
  try {
    const raw = rsFixture("opening");
    const now = raw[4].timestamp + 60;
    store.ingestMany(raw.slice(0, 4).map((t) => parseTransaction(t)));
    const [coin] = store.creatorCoins(RS.creator, now, 10);
    assert.equal(coin.mint, OPEN.mint);
    assert.deepEqual([coin.peakPrice, coin.lastPrice], [null, null], "deposits and claims alone carry no price");
    store.ingestMany([parseTransaction(raw[4])]);
    const [after] = store.creatorCoins(RS.creator, now, 10);
    assert.ok(after.lastPrice > 0, "the first market buy sets it");
  } finally { store.close(); }
});

test("Ringside opening batch: a launches table from an older indexer gains window_slots", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rs-launches-"));
  const path = join(dir, "old.db");
  try {
    const old = new DatabaseSync(path);
    old.exec("CREATE TABLE launches (mint TEXT PRIMARY KEY, creator TEXT NOT NULL, slot INTEGER NOT NULL, timestamp INTEGER NOT NULL, signature TEXT NOT NULL) WITHOUT ROWID");
    old.exec(`INSERT INTO launches VALUES ('${RS.mintA}', '${RS.creator}', ${RS.slot}, 1797100000, 'sig')`);
    old.close();
    // Read-only before the indexer has upgraded it: still readable, as launches without a window.
    const ro = new SqliteStore(path, { readOnly: true });
    assert.equal(ro.launch(RS.mintA).windowSlots, undefined);
    ro.close();
    const store = new SqliteStore(path);
    assert.equal(store.launch(RS.mintA).windowSlots, undefined, "an old row has no window");
    store.ingestMany([parseTransaction(rsFixture("opening")[0])]);
    assert.equal(store.launch(OPEN.mint).windowSlots, OPEN.windowSlots);
    store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- the refund of an opening claim, and batch rows apart from curve trades -------------------------
const claimsOf = (t) => Object.fromEntries(t.trades.filter((x) => x.kind === "batch").map((x) => [x.wallet, x]));
const acctChange = (tx, account, d) => { const a = tx.accountData.find((x) => x.account === account); if (a) a.nativeBalanceChange += d; else tx.accountData.push({ account, nativeBalanceChange: d, tokenBalanceChanges: [] }); };
const systemTransfer = (from, to, amount) => {
  const d = Buffer.alloc(12); d.writeUInt32LE(2, 0); d.writeBigUInt64LE(BigInt(amount), 4);
  return { programId: "11111111111111111111111111111111", accounts: [from, to], data: b58(d), innerInstructions: [] };
};

test("Opening claim refund: what else moved the buyer's SOL is taken out of the balance change", () => {
  const base = rsFixture("opening")[3];
  // The buyer sends the claim themselves (pays the fee) and funds an account in the same transaction.
  const self = structuredClone(base);
  self.feePayer = RS.sniper;
  acctChange(self, RS.sniper, -self.fee - 2_039_280);
  acctChange(self, OPEN.keeper, self.fee);
  self.instructions.unshift(systemTransfer(RS.sniper, RS.whale, 2_039_280));
  close(claimsOf(parseTransaction(self))[RS.sniper].quoteAmount, -lamports(OPEN.refunds.sniper), "fee and rent are not the refund");
  // Someone sends the buyer SOL beside the claim.
  const gift = structuredClone(base);
  gift.instructions.push(systemTransfer(RS.whale, RS.sniper, 5_000_000));
  acctChange(gift, RS.sniper, 5_000_000);
  close(claimsOf(parseTransaction(gift))[RS.sniper].quoteAmount, -lamports(OPEN.refunds.sniper), "a transfer in is not the refund");
});

test("Opening claim refund: when it cannot be told apart, the cost stays gross and the claim is not exact", () => {
  const base = rsFixture("opening")[3];
  const other = structuredClone(base);
  other.instructions.push({ programId: RS.whale, accounts: [RS.sniper], data: "", innerInstructions: [] });
  const t = claimsOf(parseTransaction(other))[RS.sniper];
  assert.deepEqual([Math.abs(t.quoteAmount), t.exact], [0, false], "a program that can move lamports unseen");
  const none = structuredClone(base);
  none.accountData = none.accountData.filter((a) => a.account !== RS.sniper);
  const u = claimsOf(parseTransaction(none))[RS.sniper];
  assert.deepEqual([Math.abs(u.quoteAmount), u.exact], [0, false], "no balance change to read");
  const big = structuredClone(base);
  acctChange(big, RS.sniper, 10_000_000_000);
  const v = claimsOf(parseTransaction(big))[RS.sniper];
  assert.deepEqual([Math.abs(v.quoteAmount), v.exact], [0, false], "more than the curve paid out");
});

test("Opening claim refund: stats, windows and leaderboard count what was paid, in either arrival order", () => {
  const raw = rsFixture("opening").map((t) => parseTransaction(t));
  const paid = 0.15 - lamports(OPEN.refunds.sniper);
  const lb = (s) => s.leaderboard({ sinceTimestamp: 0, by: "volume", limit: 10, minVolumeSol: 0, minTrades: 1 }).find((r) => r.wallet === RS.sniper);
  for (const order of [[1, 3], [3, 1]]) {
    const store = new SqliteStore(":memory:");
    try {
      for (const i of order) store.ingest(raw[i]);
      close(lb(store).volume.SOL, paid);
      close(walletStats(RS.sniper, store.walletTrades(RS.sniper), raw[3].timestamp).openPositions[0].costBasis, paid);
      store.rebuildAggregates();
      close(lb(store).volume.SOL, paid);
    } finally { store.close(); }
  }
  // A window holding the claim but not the deposit never shows a negative volume.
  const since = raw[3].timestamp;
  assert.equal(windowStats(raw[3].trades.filter((t) => t.wallet === RS.sniper), [], since).volume.SOL, 0);
  const store = new SqliteStore(":memory:");
  try {
    store.ingest(raw[3]);
    assert.equal(lb(store).volume.SOL, 0);
    assert.equal(walletStats(RS.sniper, store.walletTrades(RS.sniper), since).openPositions[0].costBasis, 0, "no deposit indexed: cost 0, not below");
  } finally { store.close(); }
});

/** A claim and a sell of what it delivered, in one transaction. */
function claimAndSell() {
  const sell = parseTransaction(rsFixture("sell")[0]).trades[0];
  return { sell, batch: { ...sell, side: "buy", tokenAmount: sell.tokenAmount * 2, quoteAmount: -0.01, source: RINGSIDE_LAUNCH_BATCH_SOURCE, kind: "batch" } };
}

test("Opening claim beside a sell: two rows, the claim applied first", () => {
  const tx = structuredClone(rsFixture("sell")[0]);
  const curve = "3ZY95dh1eGqwjGWLtsrEdcrsUt7CW1pC8oybxQvvHwPj";
  const claim = structuredClone(rsFixture("opening")[3].instructions.find((i) => decodeRingsideLaunchInstruction(i.data)?.ix.kind === "claim_open" && i.accounts[4] === RS.sniper));
  const [sell] = parseTransaction(tx).trades;
  claim.accounts[2] = curve;
  claim.innerInstructions[0].accounts = claim.innerInstructions[0].accounts.slice();
  tx.instructions.unshift(claim);
  const [vault, ata] = [claim.accounts[5], claim.accounts[6]];
  tx.tokenTransfers.push({ fromTokenAccount: vault, toTokenAccount: ata, mint: sell.mint, tokenAmount: 1000 });
  const rows = parseTransaction(tx).trades.filter((t) => t.wallet === RS.sniper);
  assert.deepEqual(rows.map((t) => [t.side, t.source]), [["buy", RINGSIDE_LAUNCH_BATCH_SOURCE], ["sell", RINGSIDE_LAUNCH_SOURCE]]);
});

test("Opening claim beside a sell: the store keeps both, and a database keyed the old way is upgraded", async () => {
  const { sell, batch } = claimAndSell();
  const dir = mkdtempSync(join(tmpdir(), "ringside-idx-"));
  const path = join(dir, "i.db");
  try {
    new SqliteStore(path).close();
    const old = new DatabaseSync(path);
    old.exec(`DROP TABLE trades; CREATE TABLE trades (signature TEXT NOT NULL, wallet TEXT NOT NULL, mint TEXT NOT NULL, side TEXT NOT NULL CHECK (side IN ('buy','sell')),
      token_amount REAL NOT NULL, quote TEXT NOT NULL CHECK (quote IN ('SOL','USDC')), quote_amount REAL NOT NULL, slot INTEGER NOT NULL, timestamp INTEGER NOT NULL,
      source TEXT NOT NULL, PRIMARY KEY (signature, wallet, mint))`);
    old.prepare("INSERT INTO trades VALUES (?, ?, ?, 'buy', 5, 'SOL', 1, 1, 1, 'x')").run("old", batch.wallet, batch.mint);
    old.close();
    const store = new SqliteStore(path);
    try {
      assert.equal(store.walletTrades(batch.wallet).length, 1, "the old row survives");
      assert.equal(store.addTrades([batch, sell]), 2);
      assert.equal(store.walletTrades(batch.wallet).length, 3);
      assert.deepEqual(store.walletTrades(batch.wallet).filter((t) => t.signature === sell.signature).map((t) => t.side), ["buy", "sell"]);
      assert.equal(store.addTrades([batch, sell]), 0, "still idempotent");
      const [pos] = walletStats(batch.wallet, [sell, batch], sell.timestamp).openPositions;
      close(pos.tokenAmount, sell.tokenAmount, "the claim is applied before the sell whatever the input order");
    } finally { store.close(); }
    const again = new SqliteStore(path);
    assert.equal(again.walletTrades(batch.wallet).length, 3);
    again.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- claims with no tokens, and claims whose refund cannot be read ----
const [SNIPER_DEPOSIT, FULL] = [0.15, 150_000_000];
/** The claims transaction with the sniper's claim delivering nothing: the whole deposit comes back. */
function emptyClaim() {
  const tx = structuredClone(rsFixture("opening")[3]);
  const claim = tx.instructions.find((i) => decodeRingsideLaunchInstruction(i.data)?.ix.kind === "claim_open" && i.accounts[4] === RS.sniper);
  const ata = claim.accounts[6];
  claim.innerInstructions = [];
  tx.tokenTransfers = tx.tokenTransfers.filter((t) => t.toTokenAccount !== ata);
  for (const a of tx.accountData) a.tokenBalanceChanges = (a.tokenBalanceChanges ?? []).filter((c) => c.tokenAccount !== ata);
  const more = FULL - OPEN.refunds.sniper;
  acctChange(tx, RS.sniper, more);
  acctChange(tx, claim.accounts[2], -more);
  return { tx, curve: claim.accounts[2] };
}
const withAnotherProgram = (tx) => { const t = structuredClone(tx); t.instructions.push({ programId: RS.whale, accounts: [RS.sniper], data: "", innerInstructions: [] }); return t; };
const rankedVolume = (s, wallet) => s.leaderboard({ sinceTimestamp: 0, by: "volume", limit: 10, minVolumeSol: 0, minTrades: 1 }).find((r) => r.wallet === wallet);
const statsOf = (s, wallet, now) => walletStats(wallet, s.walletTrades(wallet), now, new Set(s.unknownRefunds(wallet)));

test("Opening claim with no tokens: recorded as the whole deposit coming back", () => {
  const [, deposit] = rsFixture("opening");
  const { tx, curve } = emptyClaim();
  assert.deepEqual(parseTransaction(deposit).curves, [{ curve, mint: OPEN.mint }]);
  const p = parseTransaction(tx);
  assert.equal(p.trades.filter((t) => t.wallet === RS.sniper).length, 0, "the decoder does not know the coin of a claim without a transfer");
  assert.deepEqual(p.emptyClaims.map((c) => [c.wallet, c.curve, Math.round(c.refund * 1e9)]), [[RS.sniper, curve, FULL]]);
  for (const claim of [tx, withAnotherProgram(tx)]) for (const order of [[deposit, claim], [claim, deposit]]) {
    const store = new SqliteStore(":memory:");
    try {
      for (const t of order) store.ingest(parseTransaction(t));
      const rows = store.walletTrades(RS.sniper);
      assert.deepEqual(rows.map((t) => [t.mint, t.tokenAmount, t.source]), Array(2).fill([OPEN.mint, 0, RINGSIDE_LAUNCH_BATCH_SOURCE]));
      close(rows.reduce((s, t) => s + t.quoteAmount, 0), 0);
      assert.equal(rankedVolume(store, RS.sniper).volume.SOL, 0);
      const w = statsOf(store, RS.sniper, claim.timestamp);
      assert.equal(w.windows["30d"].volume.SOL, 0);
      assert.deepEqual(w.openPositions, []);
      store.rebuildAggregates();
      assert.equal(rankedVolume(store, RS.sniper).volume.SOL, 0);
      assert.equal(store.ingest(parseTransaction(claim)), false);
      assert.equal(store.walletTrades(RS.sniper).length, 2);
    } finally { store.close(); }
  }
});

test("Opening claim whose refund cannot be read: that wallet's batch rows for the coin are left out of volume and PnL", () => {
  const [, deposit] = rsFixture("opening");
  const claim = withAnotherProgram(rsFixture("opening")[3]);
  const sale = { ...parseTransaction(rsFixture("sell")[0]).trades[0], signature: "later", wallet: RS.sniper, mint: OPEN.mint, tokenAmount: 50, quoteAmount: 1, timestamp: claim.timestamp + 10, slot: claim.slot + 10 };
  const bought = { ...sale, signature: "curve", side: "buy", quoteAmount: 0.4, timestamp: claim.timestamp + 5, slot: claim.slot + 5 };
  for (const order of [[deposit, claim], [claim, deposit]]) {
    const store = new SqliteStore(":memory:");
    try {
      for (const t of order) store.ingest(parseTransaction(t));
      assert.deepEqual(store.unknownRefunds(RS.sniper), [OPEN.mint]);
      assert.equal(rankedVolume(store, RS.sniper).volume.SOL, 0, "not the gross deposit");
      assert.equal(statsOf(store, RS.sniper, claim.timestamp).windows["30d"].volume.SOL, 0);
      // Curve trades of the same coin still count, against their own cost.
      store.addTrades([bought, sale]);
      for (const again of [false, true]) {
        if (again) store.rebuildAggregates();
        close(rankedVolume(store, RS.sniper).volume.SOL, 1.4);
        close(rankedVolume(store, RS.sniper).realisedPnl.SOL, 0.6);
        const w = statsOf(store, RS.sniper, sale.timestamp);
        close(w.windows["30d"].volume.SOL, 1.4);
        close(w.windows["30d"].realisedPnl.SOL, 0.6);
      }
      // Only wallets that claimed in it.
      assert.deepEqual(store.unknownRefunds(RS.whale), []);
    } finally { store.close(); }
  }
});

test("Opening claim whose refund cannot be read: the wallet endpoint leaves it out too", async () => {
  const s = await startServer(undefined);
  try {
    s.store.ingest(parseTransaction(rsFixture("opening")[1]));
    s.store.ingest(parseTransaction(withAnotherProgram(rsFixture("opening")[3])));
    const w = await s.get(`/wallet/${RS.sniper}`);
    assert.equal(w.body.windows["30d"].volume.SOL, 0);
  } finally { s.stop(); }
});
