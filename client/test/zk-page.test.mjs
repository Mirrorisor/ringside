import { MAX_AGE_SECS } from "../dist/zk/hermes-proxy.js";
import test from "node:test";
import { Keypair } from "@solana/web3.js";
import { deriveKeys } from "../dist/zk/keys.js";
import { newOpening, positionOpening } from "../dist/zk/opening.js";
import { openMemo } from "../dist/zk/memo.js";
import { commitment } from "../dist/zk/commit.js";
import { openWitness } from "../dist/zk/inputs.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  initialState, reduce, randomAccountId, sameSignature, openPreview, positionView, rangeBar, graceSecondsLeft, lateClaim, SLOT_SECS,
  selfFillDue, selfFillTargets, selfFillOffer, selfFillTooOld, PYTH_HISTORY_MAX_SECS, isLateOpen, claimRows, SELF_FILL_AFTER_SLOTS, STUCK_OPEN_SLOTS, SELF_FILL_FINAL_ERRORS,
  programLayout, marketLayout, openRefusal,
} from "../dist/zk/page/state.js";
import { COPY, REQUIRED_STATEMENTS, statusLabel, graceText, shortAddr, fmtUsdc } from "../dist/zk/page/copy.js";

const Q = 2n ** 64n;
const market = {
  markQ64: 100n * Q, fundingIndex: 5_000n, maxLev: 5, maintBps: 1000, maxNotional: 50_000_000_000n, bandBps: 100,
  tiers: [100_000_000n, 1_000_000_000n, 10_000_000_000n], openFee: 1_000_000n, rangeWidthsBps: [1500, 2500, 4000],
  forfeitPenaltyBps: 1000, closeFee: 500_000n, rangeLifetimeSecs: 86_400, maxRatePerHour: 100_000_000n,
};
const chain = (o = {}) => ({
  account: "AcctA", accountId: 1n, status: "open", collateral: 99_000_000n, openFeePaid: 1_000_000n, entryQ64: 100n * Q,
  lo: 85n * Q, hi: 115n * Q, rangeExpiry: 90_000, outOfRangeSince: 0n, graceSlots: 300n, closeMarkQ64: 0n, closedTs: 0,
  closeFee: 500_000n, fundingSnapshot: 0n, closeIndex: 0n, maxPayoutMult: 10, forfeitPenaltyBps: 1000, claimWindowSecs: 604_800, settleWindowSecs: 2_592_000, ...o,
});
const memo = (o = {}) => ({ side: 0, N: 297_000_000n, tierIndex: 0, widthBps: 1500, ...o });
const ready = (entries = []) => {
  let s = reduce(initialState({ ok: true }), { type: "connected", address: "Trader1" });
  s = reduce(s, { type: "keys-ready" });
  s = reduce(s, { type: "market", market, slot: 1_000, now: 10_000 });
  return reduce(s, { type: "scanned", entries });
};

test("not configured is a terminal, explained state", () => {
  const s = initialState({ ok: false, missing: ["VITE_ZK_PROGRAM_ID"] });
  assert.equal(s.step, "unconfigured");
  assert.deepEqual(s.missing, ["VITE_ZK_PROGRAM_ID"]);
  assert.equal(reduce(s, { type: "connected", address: "x" }).step, "unconfigured", "cannot connect without config");
});

test("connect -> sign-in -> scanning -> ready", () => {
  let s = initialState({ ok: true });
  assert.equal(s.step, "disconnected");
  s = reduce(s, { type: "connecting" });
  assert.equal(s.step, "connecting");
  s = reduce(s, { type: "connected", address: "Trader1" });
  assert.equal(s.step, "needs-signin");
  s = reduce(s, { type: "signing" });
  assert.equal(s.step, "signing");
  s = reduce(s, { type: "keys-ready" });
  assert.equal(s.step, "scanning");
  s = reduce(s, { type: "scanned", entries: [] });
  assert.equal(s.step, "ready");
  s = reduce(s, { type: "disconnect" });
  assert.equal(s.step, "disconnected");
  assert.equal(s.address, null);
  assert.deepEqual(s.positions, []);
});

test("a position is recovered from its chain account and decrypted memo", () => {
  const s = ready([{ chain: chain(), memo: memo() }]);
  assert.equal(s.positions.length, 1);
  const p = s.positions[0];
  assert.equal(p.account, "AcctA");
  assert.equal(p.side, 0);
  assert.equal(p.N, 297_000_000n);
  assert.equal(p.widthBps, 1500);
  assert.equal(p.tierIndex, 0);
  assert.equal(p.chain.status, "open");
  assert.deepEqual(s.notYours, []);
  assert.equal("nextAccountId" in s, false, "no highest+1 counter: ids are random");
});

test("a memo that does not open is reported as one this sign-in cannot open, without a crash", () => {
  const s = ready([{ chain: chain({ account: "Foreign1", accountId: 7n }), memo: null }, { chain: chain(), memo: memo() }]);
  assert.deepEqual(s.notYours, ["Foreign1"]);
  assert.equal(s.positions.length, 1);
  assert.match(COPY.notYours, /this sign-in can't open/i);
  assert.match(COPY.notYours, /earlier sign-in or to someone else/i);
  assert.doesNotMatch(COPY.notYours, /not yours/i, "it may well be the owner's, from the older unlock");
  assert.equal(s.error, null);
});

test("a rescan replaces positions; an update upserts one", () => {
  let s = ready([{ chain: chain(), memo: memo() }]);
  s = reduce(s, { type: "account-updated", entry: { chain: chain({ status: "pendingClose" }), memo: memo() } });
  assert.equal(s.positions[0].chain.status, "pendingClose");
  s = reduce(s, { type: "account-updated", entry: { chain: chain({ account: "AcctB", accountId: 2n }), memo: memo({ side: 1 }) } });
  assert.deepEqual(s.positions.map((p) => p.account), ["AcctA", "AcctB"]);
  s = reduce(s, { type: "account-gone", account: "AcctA" });
  assert.deepEqual(s.positions.map((p) => p.account), ["AcctB"]);
  s = reduce(s, { type: "scanned", entries: [] });
  assert.deepEqual(s.positions, []);
});

test("leverage: N = C x lev, lev clamped to 1..maxLev, N never above max_notional", () => {
  let s = ready();
  s = reduce(s, { type: "form", patch: { tierIndex: 1, leverage: 3 } });
  let o = openPreview(s);
  assert.equal(o.C, 999_000_000n);
  assert.equal(o.N, 2_997_000_000n);
  assert.equal(o.capped, false);
  s = reduce(s, { type: "form", patch: { leverage: 99 } });
  assert.equal(s.form.leverage, 4.0, "clamped to the open circuit's cap for this width, side and tier (long, 15%, maint 10%, band 1%), below max_lev 5");
  s = reduce(s, { type: "form", patch: { leverage: 0 } });
  assert.equal(s.form.leverage, 0.1, "clamped to 0.1");
  // a market whose max_notional is below C x lev
  const small = { ...market, maxNotional: 1_000_000_000n };
  s = reduce(s, { type: "market", market: small, slot: 1_000, now: 10_000 });
  s = reduce(s, { type: "form", patch: { tierIndex: 2, leverage: 5 } });
  o = openPreview(s);
  assert.equal(o.C, 9_999_000_000n);
  assert.equal(o.N, 1_000_000_000n, "N is capped at max_notional");
  assert.equal(o.capped, true);
  for (let lev = 1; lev <= 5; lev++) for (let t = 0; t < 3; t++) {
    const x = openPreview(reduce(s, { type: "form", patch: { tierIndex: t, leverage: lev } }));
    assert.ok(x.N <= small.maxNotional && x.N <= x.C * BigInt(lev) && x.N > 0n);
  }
});

test("a market with a lower max_lev re-clamps the form; width comes from the grid", () => {
  let s = ready();
  s = reduce(s, { type: "form", patch: { leverage: 5, widthIndex: 2 } });
  assert.equal(openPreview(s).widthBps, 4000);
  s = reduce(s, { type: "market", market: { ...market, maxLev: 2 }, slot: 1_001, now: 10_001 });
  assert.equal(s.form.leverage, 2);
  s = reduce(s, { type: "form", patch: { widthIndex: 9 } });
  assert.equal(s.form.widthIndex, 2, "width index stays inside the grid");
  assert.equal(openPreview(s).ok, true);
});

test("open preview is not ok without a market, or when the form has no tier left", () => {
  const s = reduce(initialState({ ok: true }), { type: "connected", address: "x" });
  assert.equal(openPreview(s).ok, false);
});

test("refresh trigger conditions on a live position", () => {
  let s = ready([{ chain: chain(), memo: memo() }]);
  const view = () => positionView(s, s.positions[0]);
  assert.equal(view().refreshDue, false);
  s = reduce(s, { type: "market", market: { ...market, markQ64: 113n * Q }, slot: 1_001, now: 10_001 }); // 113 is within 25% of half-width (15) of hi=115
  assert.equal(view().refreshDue, true);
  s = reduce(s, { type: "market", market, slot: 1_002, now: 10_002 });
  assert.equal(view().refreshDue, false);
  s = reduce(s, { type: "market", market, slot: 1_003, now: 90_000 - 3_600 }); // < 2h to range expiry
  assert.equal(view().refreshDue, true);
  s = reduce(s, { type: "market", market, slot: 1_004, now: 10_000 });
  s = reduce(s, { type: "account-updated", entry: { chain: chain({ outOfRangeSince: 900n }), memo: memo() } });
  assert.equal(view().refreshDue, true, "out-of-range clock started");
  s = reduce(s, { type: "account-updated", entry: { chain: chain({ status: "closed" }), memo: memo() } });
  assert.equal(view().refreshDue, false, "only an open position is refreshed");
  s = reduce(s, { type: "account-updated", entry: { chain: chain({ status: "pendingClose", outOfRangeSince: 900n }), memo: memo() } });
  assert.equal(view().refreshDue, false, "a pending close cannot be refreshed");
});

test("refresh is not auto-fired while busy", () => {
  let s = ready([{ chain: chain({ outOfRangeSince: 900n }), memo: memo() }]);
  assert.equal(positionView(s, s.positions[0]).refreshDue, true);
  s = reduce(s, { type: "busy", label: "Proving" });
  assert.equal(positionView(s, s.positions[0]).refreshDue, false);
  s = reduce(s, { type: "idle" });
  assert.equal(positionView(s, s.positions[0]).refreshDue, true);
});

test("grace countdown counts slots down to zero", () => {
  assert.equal(SLOT_SECS, 0.4);
  assert.equal(graceSecondsLeft(chain({ outOfRangeSince: 0n }), 1_000n), null, "in range: no countdown");
  assert.equal(graceSecondsLeft(chain({ outOfRangeSince: 1_000n, graceSlots: 300n }), 1_000n), 120);
  assert.equal(graceSecondsLeft(chain({ outOfRangeSince: 1_000n, graceSlots: 300n }), 1_150n), 60);
  assert.equal(graceSecondsLeft(chain({ outOfRangeSince: 1_000n, graceSlots: 300n }), 1_300n), 0);
  assert.equal(graceSecondsLeft(chain({ outOfRangeSince: 1_000n, graceSlots: 300n }), 9_999n), 0, "never negative");
  assert.equal(graceText(125), "2:05");
  assert.equal(graceText(0), "0:00");
  const s = ready([{ chain: chain({ outOfRangeSince: 1_000n }), memo: memo() }]);
  assert.equal(positionView(s, s.positions[0]).graceSecs, 120);
});

test("range bar shows lo / mark / hi and flags a mark outside", () => {
  assert.deepEqual(rangeBar(0n, 50n, 100n), { markPct: 50, outside: false });
  assert.deepEqual(rangeBar(0n, 200n, 100n), { markPct: 100, outside: true });
  assert.deepEqual(rangeBar(10n, 5n, 110n), { markPct: 0, outside: true });
  assert.deepEqual(rangeBar(5n, 5n, 5n), { markPct: 50, outside: false }, "degenerate range does not divide by zero");
});

test("late claim on a forfeited position shows the penalty (tier x bps, bounded by what is left)", () => {
  const f = chain({ status: "forfeited", closedTs: 1_000 });
  // tier = collateral + open fee paid = 100 USDC; penalty 10% = 10 USDC; P=80 USDC, fee 0.5 => penalty 10, net 69.5
  let c = lateClaim(f, 80_000_000n);
  assert.deepEqual(c, { fee: 500_000n, penalty: 10_000_000n, net: 69_500_000n });
  // bounded by what is left after the fee
  c = lateClaim(f, 5_000_000n);
  assert.deepEqual(c, { fee: 500_000n, penalty: 4_500_000n, net: 0n });
  assert.deepEqual(lateClaim(chain({ status: "closed" }), 80_000_000n), { fee: 500_000n, penalty: 0n, net: 79_500_000n });
  assert.deepEqual(lateClaim(f, 100_000n), { fee: 100_000n, penalty: 0n, net: 0n }, "fee is capped at P");
});

test("claim deadline is closed_ts + the window of the status", () => {
  const s = ready([{ chain: chain({ status: "forfeited", closedTs: 10_000 - 100 }), memo: memo() }]);
  const v = positionView(s, s.positions[0]);
  assert.equal(v.claimSecsLeft, 604_800 - 100);
  assert.equal(v.forfeited, true);
  const s2 = ready([{ chain: chain({ status: "closed", closedTs: 10_000 - 100 }), memo: memo() }]);
  assert.equal(positionView(s2, s2.positions[0]).claimSecsLeft, 2_592_000 - 100);
});

test("errors and busy flow; errors never carry secrets by construction (message string only)", () => {
  let s = ready();
  s = reduce(s, { type: "busy", label: "Proving on this device" });
  assert.equal(s.busy, "Proving on this device");
  s = reduce(s, { type: "error", message: "boom" });
  assert.equal(s.busy, null);
  assert.equal(s.error, "boom");
  s = reduce(s, { type: "busy", label: "x" });
  assert.equal(s.error, null, "a new action clears the old error");
});

// ---- copy -----------------------------------------------------------------------------------------------------------------
test("copy states the required plain statements", () => {
  const all = REQUIRED_STATEMENTS.map((r) => r.re);
  const text = [COPY.banner, ...COPY.publicList, COPY.lp, COPY.admin, COPY.keys].join("\n");
  for (const re of all) assert.match(text, re);
  assert.match(text, /devnet pilot/i);
  assert.match(text, /DEV keys/);
  assert.match(text, /collateral tier/i);
  assert.match(text, /entry and exit times/i);
  assert.match(text, /range/i);
  assert.match(text, /settled PnL/i);
  assert.match(text, /Ringside's capital is the LP|Ringside's own capital is the LP/i);
  assert.match(text, /admin controls the devnet price/i);
});

test("copy helpers", () => {
  assert.equal(statusLabel("pendingOpen"), "Opening");
  assert.equal(statusLabel("open"), "Open");
  assert.equal(statusLabel("pendingClose"), "Closing");
  assert.equal(statusLabel("closed"), "Closed: settle to collect");
  assert.equal(statusLabel("forfeited"), "Forfeited: late claim");
  assert.equal(statusLabel("done"), "Done: reclaim rent");
  assert.equal(shortAddr("ABCDEFGHIJKLMNOP"), "ABCD…MNOP");
  assert.equal(fmtUsdc(99_000_000n), "99.00");
  assert.equal(fmtUsdc(500_000n), "0.50");
  assert.equal(fmtUsdc(1_234_567_890n), "1,234.56");
});

// ---- fix wave: account ids, randomised wallets, confirms, stale price, copy ----------------------------------------------------
import { isPriceMoved, priceErrorCodes, friendlyError } from "../dist/zk/page/errors.js";

test("C2: new account ids are random u64 values from the injected generator, never highest+1, never zero", () => {
  const seen = new Set();
  for (let i = 0; i < 200; i++) seen.add(randomAccountId());
  assert.ok(seen.size >= 199, "random: no repeats");
  assert.ok([...seen].some((v) => v > 2n ** 40n), "uses the whole u64 range");
  assert.ok([...seen].every((v) => v > 0n && v < 2n ** 64n));
  assert.equal(randomAccountId((b) => { b.set([1, 0, 0, 0, 0, 0, 0, 0]); return b; }), 1n, "little endian");
  assert.equal(randomAccountId((b) => { b.fill(255); return b; }), 2n ** 64n - 1n);
  let calls = 0;
  assert.equal(randomAccountId((b) => { if (calls++ === 0) b.fill(0); else b[0] = 9; return b; }), 9n, "a zero draw is redrawn");
  // after an existing position is closed and its rent reclaimed, the page state offers no id to reuse
  const s = ready([{ chain: chain({ accountId: 5n }), memo: memo() }]);
  assert.equal(Object.keys(s).includes("nextAccountId"), false);
});

test("I2: a wallet whose two sign-in signatures differ is refused and never reaches the ready step", () => {
  const a = new Uint8Array(64).fill(7), b = new Uint8Array(64).fill(7), c = new Uint8Array(64).fill(7);
  c[63] = 8;
  assert.equal(sameSignature(a, b), true);
  assert.equal(sameSignature(a, c), false);
  assert.equal(sameSignature(a, new Uint8Array(63).fill(7)), false);
  assert.equal(sameSignature(new Uint8Array(0), new Uint8Array(0)), false);
  let s = reduce(initialState({ ok: true }), { type: "connected", address: "Trader1" });
  s = reduce(s, { type: "signing" });
  s = reduce(s, { type: "unstable-wallet" });
  assert.equal(s.step, "unstable-wallet");
  assert.equal(s.error, COPY.unstableWallet);
  assert.equal(COPY.unstableWallet, "This wallet signs differently each time, so it can't hold private positions. Use a standard wallet such as Phantom, Backpack or Solflare.");
  // nothing moves it on: not keys, a scan, a market, nor a form change; only disconnect
  for (const e of [{ type: "keys-ready" }, { type: "scanned", entries: [] }, { type: "connected", address: "Trader1" }, { type: "signing" }]) assert.equal(reduce(s, e).step, "unstable-wallet", e.type);
  assert.equal(openPreview(reduce(s, { type: "market", market, slot: 1, now: 1 })).ok, false, "no market loads, so there is nothing to open");
  assert.notEqual(reduce(s, { type: "market", market, slot: 1, now: 1 }).step, "ready");
  assert.equal(reduce(s, { type: "disconnect" }).step, "disconnected");
});

test("M4: close and late claim need an in-page confirmation that a new action or cancel clears", () => {
  let s = ready([{ chain: chain(), memo: memo() }]);
  assert.equal(s.confirm, null);
  s = reduce(s, { type: "ask-confirm", kind: "close", account: "AcctA" });
  assert.deepEqual(s.confirm, { kind: "close", account: "AcctA" });
  assert.equal(reduce(s, { type: "cancel-confirm" }).confirm, null);
  assert.equal(reduce(s, { type: "busy", label: "Requesting close" }).confirm, null, "confirming starts the action and closes the dialog");
  const b = reduce(ready([{ chain: chain(), memo: memo() }]), { type: "busy", label: "x" });
  assert.equal(reduce(b, { type: "ask-confirm", kind: "close", account: "AcctA" }).confirm, null, "no confirm while busy");
  assert.match(COPY.claimConfirmBody, /penalty/);
});

test("M5: BadBand and BadRange become plain copy; other errors are unchanged", () => {
  const codes = priceErrorCodes({ errors: [{ code: 6001, name: "BadTier" }, { code: 6010, name: "BadRange" }, { code: 6011, name: "BadBand" }] });
  assert.deepEqual(codes, [6010, 6011]);
  for (const m of ["AnchorError thrown. Error Code: BadBand. Error Number: 6011", "Error Code: BadRange", "failed: custom program error: 0x177a", "{\"InstructionError\":[0,{\"Custom\":6011}]}"]) {
    assert.equal(isPriceMoved(m, codes), true, m);
    assert.equal(friendlyError(m, codes), "The price moved while you were confirming. Try again.");
  }
  assert.equal(friendlyError("Error Code: BadTier", codes), "Error Code: BadTier");
  assert.equal(friendlyError("custom program error: 0x1771", codes), "custom program error: 0x1771");
});

test("M1: copy says public positions' PnL can be computed by anyone, and the toggle only controls display", () => {
  const all = [...COPY.publicList, COPY.pnlToggleHelp, COPY.revealWarning].join("\n");
  assert.match(COPY.publicList.join(" "), /side, size and entry become public permanently/);
  assert.match(COPY.publicList.join(" "), /anyone can then work out its PnL, including after it closes/);
  assert.match(COPY.pnlToggleHelp, /only controls whether Ringside displays/);
  assert.match(COPY.revealWarning, /anyone can compute its PnL/);
  assert.doesNotMatch(all, /stays private: your side and size\./);
});

// ---- Task 6: market picker, leverage limits, faucet ----
import { positionsByMarket, leverageCap, fundingHeadroom } from "../dist/zk/page/state.js";
import { parseMarkets, fallbackMarkets, loadMarkets, marketOwnerOk, privacyLine } from "../dist/zk/page/markets.js";
import { createFaucetClient, faucetErrorText } from "../dist/zk/page/faucet.js";
import { claimMessage, utcDay } from "../dist/zk/faucet.js";
import * as claimMod from "../dist/zk/faucet-claim.js";
test("T6: the browser's claim message is the faucet module's own function, not a copy", () => {
  assert.equal(claimMod.claimMessage, claimMessage);
  assert.equal(claimMod.utcDay, utcDay);
});
import { rangeAround, openOk } from "../dist/zk/math.js";
import { openOk as specOpenOk } from "../../zk/spec/math.mjs";
import { MAJOR_PARAMS, MEMECOIN_PARAMS } from "../dist/zk/pilot-params.js";

const entries3 = [{ id: 1, coin: "SOL" }, { id: 4, coin: "WIF" }, { id: 5, coin: "BONK" }];
const multi = () => {
  let s = reduce(initialState({ ok: true, markets: entries3 }), { type: "connected", address: "Trader1" });
  s = reduce(s, { type: "keys-ready" });
  s = reduce(s, { type: "market", id: 1, market, slot: 1_000, now: 10_000 });
  s = reduce(s, { type: "market", id: 4, market: { ...market, maxLev: 3, markQ64: 2n * Q, rangeWidthsBps: [1500, 2500, 4000] }, slot: 1_000, now: 10_000 });
  return s;
};

test("T6: /zk/markets parsing keeps only available, valid, distinct markets", () => {
  const list = parseMarkets({ markets: [
    { id: 1, coin: "sol", address: "MKA", available: true },
    { id: 4, coin: "WIF", address: "MKB", available: false },
    { id: null, coin: "BAD", available: true },
    { id: 1, coin: "DUP", available: true },
    { id: -2, coin: "NEG", available: true },
    { id: 7, coin: "<script>", available: true },
    { id: 5, coin: "BONK", available: true },
  ] });
  assert.deepEqual(list, [{ id: 1, coin: "SOL", address: "MKA" }, { id: 5, coin: "BONK" }]);
  assert.deepEqual(parseMarkets(null), []);
  assert.deepEqual(parseMarkets({ markets: "x" }), []);
});

test("T6: the market list falls back to VITE_ZK_MARKET alone when the endpoint is off, failing or empty", async () => {
  assert.deepEqual(fallbackMarkets("1", "sol"), [{ id: 1, coin: "SOL" }]);
  assert.deepEqual(fallbackMarkets("", "SOL"), []);
  assert.deepEqual(fallbackMarkets("abc", "SOL"), []);
  const fb = fallbackMarkets("1", "SOL");
  const ok = async () => ({ status: 200, json: async () => ({ markets: [{ id: 1, coin: "SOL", available: true }, { id: 4, coin: "WIF", available: true }] }) });
  assert.deepEqual((await loadMarkets("https://x/social", fb, ok)).map((m) => m.coin), ["SOL", "WIF"]);
  let urls = [];
  await loadMarkets("https://x/social", fb, async (u) => { urls.push(u); return ok(); });
  assert.deepEqual(urls, ["https://x/social/zk/markets"]);
  assert.deepEqual(await loadMarkets("", fb, ok), fb, "social off: fallback, no request");
  assert.deepEqual(await loadMarkets("https://x/social", fb, async () => ({ status: 404, json: async () => ({}) })), fb);
  assert.deepEqual(await loadMarkets("https://x/social", fb, async () => { throw new Error("down"); }), fb);
  assert.deepEqual(await loadMarkets("https://x/social", fb, async () => ({ status: 200, json: async () => ({ markets: [{ id: 9, coin: "X", available: false }] }) })), fb);
});

test("T6: the picker switches markets; each market keeps its own view and the form is refit", () => {
  let s = multi();
  assert.equal(s.marketId, 1);
  assert.equal(s.market.maxLev, 5);
  s = reduce(s, { type: "form", patch: { leverage: 4 } });
  s = reduce(s, { type: "select-market", id: 4 });
  assert.equal(s.marketId, 4);
  assert.equal(s.market.markQ64, 2n * Q);
  assert.ok(s.form.leverage <= 3, "form re-clamped to the new market's max");
  assert.equal(reduce(s, { type: "select-market", id: 99 }).marketId, 4, "an unlisted market cannot be selected");
  s = reduce(s, { type: "select-market", id: 5 });
  assert.equal(s.market, null, "no view read yet for that market");
  assert.equal(openPreview(s).ok, false);
  // a view for another market does not replace the selected one's
  const before = s.market;
  s = reduce(s, { type: "market", id: 1, market, slot: 1_001, now: 10_001 });
  assert.equal(s.market, before);
  // the list arriving later keeps the selection if it is still listed, else takes the first
  assert.equal(reduce(s, { type: "markets", markets: [{ id: 5, coin: "BONK" }, { id: 1, coin: "SOL" }] }).marketId, 5);
  assert.equal(reduce(s, { type: "markets", markets: [{ id: 1, coin: "SOL" }] }).marketId, 1);
});

test("T6: positions are recovered across all markets and grouped by market; each uses its own market's mark", () => {
  let s = multi();
  s = reduce(s, { type: "scanned", entries: [
    { marketId: 1, chain: chain({ account: "A1", accountId: 1n }), memo: memo() },
    { marketId: 4, chain: chain({ account: "B1", accountId: 1n, lo: 1n * Q, hi: 3n * Q, entryQ64: 2n * Q }), memo: memo() },
    { marketId: 4, chain: chain({ account: "B2", accountId: 2n }), memo: memo({ side: 1 }) },
    { marketId: 1, chain: chain({ account: "X", accountId: 9n }), memo: null },
  ] });
  assert.equal(s.positions.length, 3);
  assert.deepEqual(s.notYours, ["X"]);
  const g = positionsByMarket(s);
  assert.deepEqual(g.map((x) => [x.marketId, x.coin, x.positions.map((p) => p.account)]), [[1, "SOL", ["A1"]], [4, "WIF", ["B1", "B2"]]]);
  // switching the picker changes nothing about what was recovered
  const t = reduce(s, { type: "select-market", id: 4 });
  assert.equal(t.positions.length, 3);
  // marks: B1 sits at 2.0 in a 1..3 range on market 4 (mark 2), while market 1's mark is 100
  const b1 = positionView(t, t.positions.find((p) => p.account === "B1"));
  assert.equal(b1.mark, 2n * Q);
  assert.equal(b1.bar.outside, false);
  const a1 = positionView(t, t.positions.find((p) => p.account === "A1"));
  assert.equal(a1.mark, 100n * Q, "market 1's position uses market 1's mark even while market 4 is selected");
  // account-updated keeps the market of the entry; the default is the selected market
  const u = reduce(t, { type: "account-updated", entry: { marketId: 1, chain: chain({ account: "A1", accountId: 1n, status: "closed" }), memo: memo() } });
  assert.equal(u.positions.find((p) => p.account === "A1").marketId, 1);
  assert.equal(reduce(t, { type: "scanned", entries: [{ chain: chain(), memo: memo() }] }).positions[0].marketId, 4, "no market given: the selected one");
  // disconnect forgets positions, keeps the market list and views
  const d = reduce(s, { type: "disconnect" });
  assert.deepEqual(d.positions, []);
  assert.equal(d.markets.length, 3);
});

// The page's cap is the open circuit's boundary: spec/math.mjs `openOk` (entry at both band edges x both range edges, Fmax headroom) accepts it
// and rejects one tenth more, for every width, side, tier, and several param sets (the real MAJOR / MEMECOIN ones and synthetic maint levels).
const asMarket = (P, o = {}) => ({ ...market, markQ64: 100n * Q, maxLev: P.maxLev, maintBps: P.maintBps, maxNotional: P.maxNotional, bandBps: P.bandBps, tiers: [...P.tiers], openFee: P.openFee,
  rangeWidthsBps: [...P.rangeWidthsBps], closeFee: P.closeFee, rangeLifetimeSecs: Number(P.rangeLifetimeSecs), maxRatePerHour: P.maxRatePerHour, ...o });
const circuitAccepts = (m, side, w, tierIndex, tenths, uncapped = false) => {
  const C = m.tiers[tierIndex] - m.openFee, band = rangeAround(m.markQ64, m.bandBps), r = rangeAround(m.markQ64, w);
  let N = (C * BigInt(tenths)) / 10n; if (!uncapped && N > m.maxNotional) N = m.maxNotional;
  return specOpenOk({ side: BigInt(side), N, C, bandLo: band.lo, bandHi: band.hi, lo: r.lo, hi: r.hi, Fmax: fundingHeadroom(m), maintBps: BigInt(m.maintBps), maxLev: BigInt(m.maxLev), maxNotional: m.maxNotional });
};

test("T6/I1: leverage offered never exceeds what the open circuit accepts, and the next tenth always fails (all widths, sides, tiers, param sets)", () => {
  let checked = 0, bound = 0;
  const sets = [asMarket(MAJOR_PARAMS), asMarket(MEMECOIN_PARAMS), asMarket(MEMECOIN_PARAMS, { maintBps: 500 }), asMarket(MAJOR_PARAMS, { maintBps: 250, rangeWidthsBps: [500, 1500, 4000] }), asMarket(MEMECOIN_PARAMS, { maintBps: 1500, markQ64: 1_844_674_407_371n })];
  for (const m of sets) for (const side of [0, 1]) for (const [wi, w] of m.rangeWidthsBps.entries()) for (const t of m.tiers.keys()) {
    const cap = leverageCap(m, side, w, t), k = Math.round(cap * 10);
    assert.ok(k >= 0 && cap <= m.maxLev);
    if (k > 0) { assert.ok(circuitAccepts(m, side, w, t, k), `circuit accepts the cap ${cap} (side ${side} w ${w} tier ${t})`); checked++; }
    if (k < m.maxLev * 10) { assert.ok(!circuitAccepts(m, side, w, t, k + 1, true), `circuit rejects ${(k + 1) / 10} (side ${side} w ${w} tier ${t})`); bound++; }
    // the form follows the cap
    const s = reduce(reduce(initialState({ ok: true }), { type: "market", market: m, slot: 1, now: 1 }), { type: "form", patch: { side, widthIndex: wi, tierIndex: t, leverage: 99 } });
    assert.equal(s.form.leverage, cap === 0 ? 0.1 : cap);
  }
  assert.ok(checked >= 80 && bound >= 40, `${checked} ${bound}`);
});

test("T6/I1: openPreview's N passes the circuit's openOk at the page cap (memecoin short 25%: 2.4x, not the optimistic 2.6x)", () => {
  const m = asMarket(MEMECOIN_PARAMS);
  let s = reduce(reduce(initialState({ ok: true }), { type: "market", market: m, slot: 1, now: 1 }), { type: "form", patch: { side: 1, widthIndex: 1, tierIndex: 0, leverage: 3 } });
  assert.equal(s.form.leverage, 2.4, "memecoin short 25%: the circuit's cap, not the optimistic 2.6");
  const o = openPreview(s);
  assert.equal(o.ok, true);
  const band = rangeAround(m.markQ64, m.bandBps), r = rangeAround(m.markQ64, 2500);
  assert.ok(openOk({ side: 1, N: o.N, C: o.C, bandLo: band.lo, bandHi: band.hi, lo: r.lo, hi: r.hi, Fmax: fundingHeadroom(m), maintBps: m.maintBps, maxLev: m.maxLev, maxNotional: m.maxNotional }));
});

test("T6: the memecoin tier (max_lev 3, maint 10%, widths 15/25/40%) offers less than the SOL pilot", () => {
  const sol = { ...market, maxLev: 5, maintBps: 1000 }, meme = { ...market, maxLev: 3, maintBps: 1000 };
  for (const side of [0, 1]) for (const w of [1500, 2500, 4000]) assert.ok(leverageCap(meme, side, w, 0) <= leverageCap(sol, side, w, 0));
  assert.ok(leverageCap(meme, 0, 1500, 0) <= 3);
  assert.equal(leverageCap(meme, 1, 4000, 0) > 0, true);
});

test("T6: the form's leverage follows width, side and market: it is re-fit to the cap whenever any of them changes", () => {
  let s = ready();
  s = reduce(s, { type: "form", patch: { leverage: 99, widthIndex: 0, side: 0 } });
  assert.equal(s.form.leverage, leverageCap(market, 0, 1500, 0));
  assert.equal(s.form.leverage, 4.0, "long, 15%, maint 10%, band 1%: the circuit's 4.0 (not the entry = mark 4.2)");
  s = reduce(s, { type: "form", patch: { side: 1 } });
  assert.equal(s.form.leverage, leverageCap(market, 1, 1500, 0), "short has a different cap at the same width");
  assert.ok(s.form.leverage < 4.0);
  s = reduce(s, { type: "form", patch: { widthIndex: 2 } });
  assert.equal(s.form.leverage, Math.min(leverageCap(market, 1, 1500, 0), leverageCap(market, 1, 4000, 0)), "wider range: lower cap, leverage follows it down");
  // leverage in tenths; below 0.1 rounds up to 0.1; the preview uses the tenth exactly
  s = reduce(ready(), { type: "form", patch: { leverage: 1.55, tierIndex: 1 } });
  assert.ok([1.5, 1.6].includes(s.form.leverage));
  s = reduce(s, { type: "form", patch: { leverage: 1.3, tierIndex: 1 } });
  const o = openPreview(s);
  assert.equal(o.N, (o.C * 13n) / 10n);
  assert.equal(o.leverage, 1.3);
  assert.equal(reduce(s, { type: "form", patch: { leverage: 0 } }).form.leverage, 0.1);
  // when the market changes under the form
  let m = multi();
  m = reduce(m, { type: "form", patch: { leverage: 4, widthIndex: 0 } });
  m = reduce(m, { type: "select-market", id: 4 });
  assert.ok(m.form.leverage <= leverageCap(m.market, m.form.side, m.market.rangeWidthsBps[m.form.widthIndex], m.form.tierIndex));
  assert.ok(m.form.leverage <= 3);
});

test("T6: a market where even 0.1x fails offers no leverage and cannot be opened", () => {
  const bad = { ...market, maintBps: 60_000, rangeWidthsBps: [9000, 9500, 9900] };
  assert.equal(leverageCap(bad, 1, 9900, 0), 0);
  let s = reduce(ready(), { type: "market", market: bad, slot: 1_000, now: 10_000 });
  s = reduce(s, { type: "form", patch: { side: 1, widthIndex: 2 } });
  assert.equal(openPreview(s).ok, false);
});

test("T6: memecoin copy says lower leverage, a wider price band, shorter grace, and bot-posted admin-controlled prices", () => {
  assert.match(COPY.memecoin, /lower leverage/i);
  assert.match(COPY.memecoin, /wider price band/i);
  assert.doesNotMatch(COPY.memecoin, /wider ranges/i, "the range widths equal the major tier's");
  assert.match(COPY.memecoin, /shorter grace/i);
  assert.match(COPY.memecoin, /Ringside's bot/);
  assert.match(COPY.memecoin, /paper app/i);
  assert.match(COPY.memecoin, /admin/i);
  assert.match(COPY.memecoin, /TWAP/, "I3: the mark is the paper app's TWAP");
  assert.match(COPY.memecoin, /mainnet pools?/i);
  assert.match(COPY.memecoin, /thin/i);
  assert.match(COPY.memecoin, /can be moved|can move/i, "I3: says it can be moved");
  assert.match(COPY.faucetIntro, /wallet and IP address.*7 days|7 days.*wallet and IP/i, "I3: the faucet says what it stores");
  assert.match(COPY.leverageCap, /circuit|accepts|safe/i);
});

test("T6: faucet client builds the exact claim message, signs it, and posts what the faucet server reads", async () => {
  const wallet = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
  const day = "2026-12-10", at = Date.UTC(2026, 11, 10, 8, 30);
  assert.equal(utcDay(at), day);
  const signed = [], sent = [];
  const sig = Uint8Array.from({ length: 64 }, (_, i) => i);
  const c = createFaucetClient({
    base: "https://app.test/zk-faucet", now: () => at,
    sign: async (m) => { signed.push(m); return sig; },
    fetch: async (url, init) => { sent.push({ url, init }); return { status: 200, json: async () => ({ ok: true, usdc: 1000, sol: 0.05, signature: "x" }) }; },
  });
  await c.claim(wallet);
  assert.deepEqual(signed, [claimMessage(wallet, day)]);
  assert.equal(signed[0], `Ringside devnet faucet v1\nwallet: ${wallet}\nday: 2026-12-10`);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, "https://app.test/zk-faucet/claim");
  assert.equal(sent[0].init.method, "POST");
  assert.equal(sent[0].init.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(sent[0].init.body), { wallet, day, signature: Buffer.from(sig).toString("base64") });
});

test("T6: faucet status shows what is left today, and is null (not an error) when the faucet is off", async () => {
  const mk = (fetch) => createFaucetClient({ base: "https://app.test/zk-faucet", sign: async () => new Uint8Array(64), fetch });
  assert.deepEqual(await mk(async (u) => { assert.equal(u, "https://app.test/zk-faucet/status"); return { status: 200, json: async () => ({ remainingToday: 37, faucetUsdc: 5000, faucetSol: 2 }) }; }).status(), { remainingToday: 37, faucetUsdc: 5000, faucetSol: 2 });
  assert.equal(await mk(async () => ({ status: 404, json: async () => ({ error: "not_found" }) })).status(), null);
  assert.equal(await mk(async () => { throw new Error("down"); }).status(), null);
  assert.equal((await mk(async () => ({ status: 200, json: async () => ({ remainingToday: 3, faucetUsdc: null, faucetSol: null }) })).status()).remainingToday, 3);
});

test("T6: every faucet error code has its own plain message, and a refusal reaches the user as that message", async () => {
  const codes = ["already_claimed", "ip_limit", "global_limit", "faucet_empty", "wrong_day", "bad_signature", "bad_request", "pending", "send_failed", "too_large", "unsupported_media_type", "method_not_allowed", "not_found", "network", "internal"];
  const texts = codes.map(faucetErrorText);
  assert.ok(texts.every((t) => t.length > 20 && !/[a-z]+_[a-z]+/.test(t)), "plain sentences, no codes");
  for (const c of ["already_claimed", "ip_limit", "global_limit", "faucet_empty", "wrong_day", "bad_signature", "pending", "send_failed", "network"]) assert.equal(texts.filter((t) => t === faucetErrorText(c)).length, 1, `${c} is distinct`);
  assert.match(faucetErrorText("already_claimed"), /already claimed today/);
  assert.match(faucetErrorText("faucet_empty"), /out of funds/);
  assert.match(faucetErrorText("whatever"), /problem/);
  const http = { already_claimed: 429, wrong_day: 400, faucet_empty: 503 };
  for (const [code, status] of Object.entries(http)) {
    const c = createFaucetClient({ base: "b", sign: async () => new Uint8Array(64), fetch: async () => ({ status, json: async () => ({ error: code }) }) });
    await assert.rejects(c.claim("W"), (e) => e.message === faucetErrorText(code) && e.code === code);
  }
  const net = createFaucetClient({ base: "b", sign: async () => new Uint8Array(64), fetch: async () => { throw new Error("ECONNREFUSED 10.0.0.1"); } });
  await assert.rejects(net.claim("W"), (e) => e.message === faucetErrorText("network") && !/ECONN/.test(e.message));
  const odd = createFaucetClient({ base: "b", sign: async () => new Uint8Array(64), fetch: async () => ({ status: 502, json: async () => { throw new Error("html"); } }) });
  await assert.rejects(odd.claim("W"), (e) => e.message === faucetErrorText("internal"));
  // a wallet that refuses to sign sends nothing
  let calls = 0;
  const refuse = createFaucetClient({ base: "b", sign: async () => { throw new Error("User rejected"); }, fetch: async () => { calls++; return { status: 200, json: async () => ({}) }; } });
  await assert.rejects(refuse.claim("W"));
  assert.equal(calls, 0);
});

// ---- Task 6 fix round 1: positions in a market missing from the list ----
import { resolveMarketId, loadMarketsInfo } from "../dist/zk/page/markets.js";

test("T6 fix: a scanned position in an unlisted market still appears, its market is added, and it is polled and refreshed like the rest", () => {
  let s = multi();
  s = reduce(s, { type: "add-markets", markets: [{ id: 9, coin: "#9", address: "MK9" }] });
  assert.deepEqual(s.markets.map((m) => m.id), [1, 4, 5, 9]);
  assert.equal(s.markets[3].discovered, true);
  assert.equal(reduce(s, { type: "add-markets", markets: [{ id: 9, coin: "#9" }, { id: 1, coin: "X" }] }).markets.length, 4, "known ids are not added twice");
  s = reduce(s, { type: "market", id: 9, market: { ...market, markQ64: 7n * Q }, slot: 1_000, now: 10_000 });
  s = reduce(s, { type: "scanned", entries: [{ marketId: 9, chain: chain({ account: "U1", lo: 5n * Q, hi: 9n * Q, entryQ64: 7n * Q }), memo: memo() }] });
  assert.deepEqual(positionsByMarket(s).map((g) => [g.marketId, g.coin, g.positions[0].account]), [[9, "#9", "U1"]]);
  const v = positionView(s, s.positions[0]);
  assert.equal(v.mark, 7n * Q, "its own market's mark");
  // a list reload (retry) keeps the discovered market unless the list now names it
  const r = reduce(s, { type: "markets", markets: [{ id: 1, coin: "SOL" }, { id: 4, coin: "WIF" }] });
  assert.deepEqual(r.markets.map((m) => m.id), [1, 4, 9]);
  const named = reduce(s, { type: "markets", markets: [{ id: 9, coin: "MEME" }, { id: 1, coin: "SOL" }] });
  assert.deepEqual(named.markets.map((m) => [m.id, m.coin, !!m.discovered]), [[9, "MEME", false], [1, "SOL", false]]);
  // a refresh is due for the hidden-no-more position when its market's mark leaves the range
  const out = reduce(s, { type: "market", id: 9, market: { ...market, markQ64: 9n * Q }, slot: 1_001, now: 10_001 });
  assert.equal(positionView(out, out.positions[0]).refreshDue, true);
});

test("T6 fix: an unlisted market is accepted only if its id derives back to the address the account names", async () => {
  const derive = (id) => `MK${id}`;
  const known = new Map();
  let reads = 0;
  const ok = async () => { reads++; return 9; };
  assert.equal(await resolveMarketId("MK9", known, ok, derive), 9);
  assert.equal(await resolveMarketId("MK9", known, ok, derive), 9);
  assert.equal(reads, 1, "remembered");
  assert.equal(await resolveMarketId("MKX", known, async () => 9, derive), null, "id does not derive to this address");
  assert.equal(await resolveMarketId("MKX", known, async () => { throw new Error("x"); }, derive), null, "answer for MKX is remembered as not a market");
  assert.equal(await resolveMarketId("MKY", known, async () => null, derive), null, "not a program market");
  const flaky = new Map();
  assert.equal(await resolveMarketId("MK3", flaky, async () => { throw new Error("rpc"); }, derive), null);
  assert.equal(flaky.has("MK3"), false, "a failed read is not a verdict on the address (no permanent negative)");
  assert.equal(await resolveMarketId("MK3", flaky, async () => 3, derive), 3);
  for (const bad of [-1, 1.5, 2 ** 33, NaN]) assert.equal(await resolveMarketId(`MK${bad}`, new Map(), async () => bad, () => `MK${bad}`), null);
});

test("T6 fix: the market list is called incomplete (and so asked again) after a fallback or a market the service could not read", async () => {
  const fb = fallbackMarkets("1", "SOL");
  const resp = (markets) => async () => ({ status: 200, json: async () => ({ markets }) });
  const a = { id: 1, coin: "SOL", available: true }, b = { id: 4, coin: "WIF", available: true };
  assert.equal((await loadMarketsInfo("https://x", fb, resp([a, b]))).complete, true);
  const part = await loadMarketsInfo("https://x", fb, resp([a, { id: null, coin: "WIF", available: false }]));
  assert.equal(part.complete, false);
  assert.deepEqual(part.markets.map((m) => m.id), [1]);
  // with a social service, the build's fallback market is read for existing positions but is not one the service lists
  const off = fb.map((m) => ({ ...m, discovered: true }));
  assert.deepEqual(await loadMarketsInfo("https://x", fb, async () => { throw new Error("down"); }), { markets: off, complete: false, fromService: false });
  assert.deepEqual(await loadMarketsInfo("", fb, resp([a])), { markets: fb, complete: false, fromService: false });
  assert.deepEqual(await loadMarketsInfo("https://x", fb, async () => ({ status: 404, json: async () => ({}) })), { markets: off, complete: false, fromService: false });
});

test("market owner: with VITE_ZK_AUTHORITY set, only that authority's markets take new positions", () => {
  const ours = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", theirs = "11111111111111111111111111111112";
  assert.equal(marketOwnerOk(ours, ours), true);
  assert.equal(marketOwnerOk(theirs, ours), false);
  assert.equal(marketOwnerOk(ours.toLowerCase(), ours), false, "base58 is case-sensitive: no loose match");
  assert.equal(marketOwnerOk(theirs, ""), true, "unset: nothing is pinned, so nothing is checked");
  assert.match(COPY.wrongOwner, /will not open a position/);
});


// ---- zk-cleanup items 2-8 ----
import { endpointGuard, listUpdate, isMemecoin, isMemecoinMarket } from "../dist/zk/page/markets.js";
import { socialCoin, marketsLoaded, marketIdsToRead } from "../dist/zk/page/state.js";
import { resolveFaucetBase } from "../dist/zk/page/faucet.js";

test("item 2: a /zk/markets entry whose address is not the market PDA of its id is dropped, and logged once", async () => {
  const derive = (id) => `PDA${id}`;
  const logs = [];
  const guard = endpointGuard(derive, (m) => logs.push(m));
  const body = { markets: [
    { id: 1, coin: "SOL", address: "PDA1", available: true },
    { id: 4, coin: "WIF", address: "PDA5", available: true }, // another market's address under id 4
    { id: 5, coin: "BONK", available: true }, // no address at all
    { id: 6, coin: "PEPE", address: "PDA6", available: true },
  ] };
  assert.deepEqual(parseMarkets(body, guard).map((m) => m.id), [1, 6]);
  assert.equal(logs.length, 2, "one line per bad entry");
  assert.ok(logs.every((l) => typeof l === "string" && !/\n/.test(l)));
  parseMarkets(body, guard); parseMarkets(body, guard);
  assert.equal(logs.length, 2, "the same bad entry is not logged again on the minute retries");
  assert.deepEqual(parseMarkets(body).map((m) => m.id), [1, 4, 5, 6], "no guard (tests, no program id): unchanged");
  const fb = fallbackMarkets("1", "SOL");
  const info = await loadMarketsInfo("https://x", fb, async () => ({ status: 200, json: async () => body }), guard);
  assert.deepEqual(info.markets.map((m) => m.id), [1, 6]);
  assert.equal(info.complete, false, "a dropped entry keeps the list incomplete, so it is asked again");
  assert.equal(info.fromService, true);
  const allBad = await loadMarketsInfo("https://x", fb, async () => ({ status: 200, json: async () => ({ markets: [{ id: 4, coin: "WIF", address: "PDA5", available: true }] }) }), guard);
  assert.deepEqual(allBad, { markets: fb.map((m) => ({ ...m, discovered: true })), complete: false, fromService: false });
});

test("item 3: memecoin is decided from the market's chain params, the label is only a fallback while they load", () => {
  const major = { ...market, maxLev: MAJOR_PARAMS.maxLev };
  const meme = { ...market, maxLev: MEMECOIN_PARAMS.maxLev, bandBps: MEMECOIN_PARAMS.bandBps };
  assert.equal(isMemecoinMarket(meme, "SOL"), true, "a server label of SOL cannot hide a memecoin-tier market");
  assert.equal(isMemecoinMarket(major, "WIF"), false, "a server label of WIF cannot make a major-tier market look like one");
  assert.equal(isMemecoinMarket(major, "SOL"), false);
  assert.equal(isMemecoinMarket({ ...major, maxLev: 4 }, "SOL"), true, "anything below the major tier's leverage is not a major");
  assert.equal(isMemecoinMarket(null, "WIF"), true, "loading: display fallback by label");
  assert.equal(isMemecoinMarket(null, "sol"), false);
  assert.equal(isMemecoinMarket(undefined, "#7"), true);
  assert.equal(isMemecoin("BTC"), false);
});

test("item 4: no market is read, and sign-in is not offered, before the market list has loaded", () => {
  const empty = initialState({ ok: true });
  assert.deepEqual(empty.markets, []);
  assert.equal(marketsLoaded(empty), false);
  assert.deepEqual(marketIdsToRead(empty), [], "readMarkets must not read market 0 off an empty list");
  const loaded = reduce(empty, { type: "markets", markets: [{ id: 1, coin: "SOL" }, { id: 4, coin: "WIF" }] });
  assert.equal(marketsLoaded(loaded), true);
  assert.deepEqual(marketIdsToRead(loaded), [4, 1], "the selected one last");
  assert.equal(marketsLoaded(initialState({ ok: true, markets: fallbackMarkets("1", "SOL") })), true, "the fallback counts as loaded");
});

test("item 5: VITE_ZK_FAUCET accepts only off, a same-origin path or an https URL", () => {
  const o = "https://app.ringside.test";
  assert.deepEqual(resolveFaucetBase("", o), { base: `${o}/zk-faucet` });
  assert.deepEqual(resolveFaucetBase("off", o), { base: "" });
  assert.deepEqual(resolveFaucetBase("/faucet/", o), { base: `${o}/faucet` });
  assert.deepEqual(resolveFaucetBase("https://faucet.ringside.test/api/", o), { base: "https://faucet.ringside.test/api" });
  for (const bad of ["http://faucet.test", "//evil.test/x", "/\\evil.test", "javascript:alert(1)", "data:text/plain,x", "ftp://x", "faucet", "OFF", "https://", "https://user:pw@x.test", "/a/../b", "/x y", "yes", "0"]) {
    const r = resolveFaucetBase(bad, o);
    assert.equal(r.base, "", bad);
    assert.match(r.error ?? "", /VITE_ZK_FAUCET/, bad);
  }
  assert.ok(!resolveFaucetBase("https://user:pw@x.test", o).error.includes("pw"), "the error does not echo the value");
});

test("item 6: a list retry only replaces the list when it came from the service", async () => {
  const fb = fallbackMarkets("1", "SOL");
  const svc = { markets: [{ id: 1, coin: "SOL" }, { id: 4, coin: "WIF" }], complete: true, fromService: true };
  const fromFallback = { markets: fb, complete: false, fromService: false };
  assert.deepEqual(listUpdate(false, svc), svc.markets);
  assert.equal(listUpdate(false, fromFallback), null, "a failed retry keeps the service list the page already has");
  assert.deepEqual(listUpdate(true, fromFallback), fb, "the first load may fall back");
  assert.equal(listUpdate(true, { markets: [], complete: false, fromService: false }), null);
  // end to end through loadMarketsInfo
  const down = await loadMarketsInfo("https://x", fb, async () => { throw new Error("down"); });
  assert.equal(listUpdate(false, down), null);
  const up = await loadMarketsInfo("https://x", fb, async () => ({ status: 200, json: async () => ({ markets: [{ id: 4, coin: "WIF", available: true }] }) }));
  assert.deepEqual(listUpdate(false, up), [{ id: 4, coin: "WIF" }]);
  // and the reducer would keep the service list when nothing is dispatched
  let s = reduce(initialState({ ok: true, markets: fb }), { type: "markets", markets: svc.markets });
  const after = listUpdate(false, down);
  if (after) s = reduce(s, { type: "markets", markets: after });
  assert.deepEqual(s.markets.map((m) => m.id), [1, 4]);
});

test("item 7: a failed market read is cached for 60 s, then tried again", async () => {
  const derive = (id) => `MK${id}`;
  const known = new Map(), failures = new Map();
  let t = 1_000_000, reads = 0;
  const now = () => t;
  const bad = async () => { reads++; throw new Error("rpc"); };
  assert.equal(await resolveMarketId("MK3", known, bad, derive, failures, now), null);
  assert.equal(await resolveMarketId("MK3", known, bad, derive, failures, now), null);
  t += 59_999;
  assert.equal(await resolveMarketId("MK3", known, bad, derive, failures, now), null);
  assert.equal(reads, 1, "no second read inside 60 s");
  t += 1;
  assert.equal(await resolveMarketId("MK3", known, bad, derive, failures, now), null);
  assert.equal(reads, 2, "read again after 60 s");
  t += 60_000;
  assert.equal(await resolveMarketId("MK3", known, async () => 3, derive, failures, now), 3, "success after the cache expires");
  assert.equal(failures.has("MK3"), false, "success clears the failure");
  assert.equal(await resolveMarketId("MK3", known, bad, derive, failures, now), 3, "the verified answer is kept");
  // the comments no longer claim that Anchor's fetch checks the account owner
  const src = readFileSync(new URL("../src/zk/page/markets.ts", import.meta.url), "utf8") + readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /must only accept a program-owned|Accepted only if the market account is the program's/);
});

test("item 8: discovered '#id' labels are never the coin of a social call", () => {
  let s = reduce(initialState({ ok: true, markets: [{ id: 1, coin: "SOL" }, { id: 4, coin: "WIF" }] }), { type: "add-markets", markets: [{ id: 9, coin: "#9", address: "MK9" }] });
  assert.equal(socialCoin(s), "SOL");
  s = reduce(s, { type: "select-market", id: 4 });
  assert.equal(socialCoin(s), "WIF");
  s = reduce(s, { type: "select-market", id: 9 });
  assert.equal(socialCoin(s), null, "not in the service list: no feed, no thesis");
  s = reduce(s, { type: "markets", markets: [{ id: 9, coin: "MEME" }, { id: 1, coin: "SOL" }] });
  assert.equal(socialCoin(s), "MEME", "once the service names it, it is listed");
  assert.equal(socialCoin(initialState({ ok: true })), null, "no markets: nothing to ask about");
  const src = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /feed\(currentCoin\(\)\)/);
});

test("item 9: the 'Majors (priced from Hyperliquid)' comment sits above MAJOR_COINS, not marketOwnerOk", () => {
  const src = readFileSync(new URL("../src/zk/page/markets.ts", import.meta.url), "utf8");
  const at = (t) => src.indexOf(t);
  assert.ok(at("Majors (priced from Hyperliquid)") > at("export function marketOwnerOk") && at("Majors (priced from Hyperliquid)") < at("export const MAJOR_COINS"));
  assert.ok(src.slice(at("Majors (priced from Hyperliquid)"), at("export const MAJOR_COINS")).split("\n").filter((l) => /^export/.test(l)).length === 0);
});

// ---- fix round 1 ----
import { marketListed } from "../dist/zk/page/state.js";
test("fix 1: one guard for the page's life logs a bad entry once across the minute retries (loadMarketsInfo twice, as main.ts does)", async () => {
  const logs = [];
  const guard = endpointGuard((id) => `PDA${id}`, (m) => logs.push(m));
  const body = { markets: [{ id: 1, coin: "SOL", address: "PDA1", available: true }, { id: 4, coin: "WIF", address: "EVIL", available: true }] };
  const f = async () => ({ status: 200, json: async () => body });
  const fb = fallbackMarkets("1", "SOL");
  await loadMarketsInfo("https://x", fb, f, guard);
  await loadMarketsInfo("https://x", fb, f, guard);
  assert.equal(logs.length, 1);
  const src = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /guard\(\)/, "main.ts no longer builds a guard per load");
  assert.match(src, /const marketGuard = /);
});

test("fix 2: a position on a discovered market cannot be made public (view and doReveal both check marketListed)", () => {
  let s = initialState({ ok: true, markets: [{ id: 1, coin: "SOL" }] });
  s = reduce(s, { type: "add-markets", markets: [{ id: 9, coin: "#9", address: "MK9" }] });
  assert.equal(marketListed(s, 1), true);
  assert.equal(marketListed(s, 9), false, "discovered");
  assert.equal(marketListed(s, 77), false, "unknown");
  s = reduce(s, { type: "markets", markets: [{ id: 9, coin: "MEME" }, { id: 1, coin: "SOL" }] });
  assert.equal(marketListed(s, 9), true, "once the service names it");
  const view = readFileSync(new URL("../app/private/view.ts", import.meta.url), "utf8");
  assert.match(view, /soc\.enabled && c\.status !== "pendingOpen" && marketListed\(s, p\.marketId\)/);
  const main = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  const reveal = main.slice(main.indexOf("async function doReveal"), main.indexOf("async function postThesis"));
  assert.ok(reveal.indexOf("marketListed(state, pos.marketId)") > 0 && reveal.indexOf("marketListed(state, pos.marketId)") < reveal.indexOf("sdispatch({ type: \"busy\""), "checked before anything is signed or sent");
});

test("fix minor 2: an https faucet URL is normalised (no trailing slash, lower-case host) and a backslash is refused", () => {
  const o = "https://app.ringside.test";
  assert.deepEqual(resolveFaucetBase("https://Faucet.Ringside.test:443/api//", o), { base: "https://faucet.ringside.test/api" });
  assert.deepEqual(resolveFaucetBase("https://faucet.ringside.test/", o), { base: "https://faucet.ringside.test" });
  assert.equal(resolveFaucetBase("https://faucet.ringside.test\\evil.test", o).base, "");
  assert.equal(resolveFaucetBase("https://faucet.ringside.test/a\\b", o).base, "");
});

test("fix minor 3: a wider price band than the major tier's is a memecoin tier too", () => {
  assert.equal(isMemecoinMarket({ maxLev: 5, bandBps: 200 }, "SOL"), true);
  assert.equal(isMemecoinMarket({ maxLev: 5, bandBps: 100 }, "SOL"), false);
  assert.equal(isMemecoinMarket({ maxLev: 5, bandBps: 50 }, "WIF"), false);
});

test("privacy meter: open positions against the market's minimum, counts only", () => {
  const low = privacyLine(3, 5);
  assert.equal(low.enough, false);
  assert.match(low.text, /^3 open positions: fewer than the 5 this market aims for/);
  assert.match(low.text, /Side and size still stay private/);
  const ok = privacyLine(5, 5);
  assert.equal(ok.enough, true, "the minimum itself is enough, as the program's private_ok (open >= min)");
  assert.match(ok.text, /^5 open positions: enough/);
  assert.match(privacyLine(1, 0).text, /^1 open position: enough/, "one, not ones");
  assert.match(privacyLine(0, 5).text, /^0 open positions/);
  for (const [a, b] of [[undefined, 5], [5, undefined], [NaN, 5], [-1, 5], [2.5, 5]]) assert.equal(privacyLine(a, b), null, `${a}, ${b}`);
});

test("merge: share, unshare, seal and prove are only for service-listed markets (and never a #id coin)", () => {
  const main = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  const view = readFileSync(new URL("../app/private/view.ts", import.meta.url), "utf8");
  const body = (src, name) => {
    const a = src.indexOf(`async function ${name}(`);
    assert.ok(a >= 0, name);
    const rest = src.slice(a + 10);
    const n = rest.search(/\n(async function |function |\/\*\* |\/\/ ----)/);
    return rest.slice(0, n < 0 ? undefined : n);
  };
  const gate = "marketListed(state, pos.marketId)";
  const doShare = body(main, "doShare");
  assert.ok(doShare.includes(gate) && doShare.indexOf(gate) < doShare.indexOf("sealShare(") && doShare.indexOf(gate) < doShare.indexOf("socialSignIn"), "share: checked before sealing or signing");
  const doUnshare = body(main, "doUnshare");
  assert.ok(doUnshare.includes(gate) && doUnshare.indexOf(gate) < doUnshare.indexOf("socialApi.unshare"), "unshare");
  const prove = body(main, "doProveThesis");
  assert.ok(prove.includes(gate) && prove.indexOf(gate) < prove.indexOf("socialSignIn"), "prove: checked before anything is signed");
  const thesis = body(main, "postThesis");
  assert.ok(thesis.indexOf("currentCoin() === null") >= 0 && thesis.indexOf("currentCoin() === null") < thesis.indexOf("sealHash("), "thesis: no #id coin, checked before sealing");
  assert.ok(thesis.indexOf(gate) > 0 && thesis.indexOf(gate) < thesis.indexOf("sealHash("), "seal: the sealed position's market must be listed");
  // The buttons are only drawn for listed markets.
  assert.match(view, /soc\.enabled && live && marketListed\(s, p\.marketId\) && !isPublic/);
  assert.match(view, /const closed = mine && marketListed\(s, mine\.marketId\)/);
  assert.match(view, /marketListed\(s, p\.marketId\) && s\.markets\.find/, "only listed positions can back a thesis");
  // The state rule they all rely on.
  let s = initialState({ ok: true, markets: [{ id: 1, coin: "SOL" }] });
  s = reduce(s, { type: "add-markets", markets: [{ id: 9, coin: "#9", address: "MK9" }] });
  assert.equal(marketListed(s, 1), true);
  assert.equal(marketListed(s, 9), false);
});

test("merge: the privacy line sits with the memecoin note, which is decided from chain params", () => {
  const view = readFileSync(new URL("../app/private/view.ts", import.meta.url), "utf8");
  assert.match(view, /picked && isMemecoinMarket\(m, picked\.coin\)/);
  assert.ok(!/isMemecoin\(picked\.coin\)/.test(view));
});

// ---- Pyth-priced markets on the page ------------------------------------------------------------------------------------------------
import { pagePriceSource, priceRemaining, marketPriceRemaining, closePriceAccess, perpsCrankIx, priceAccounts as pagePriceAccounts, pageMark } from "../dist/zk/page/price.js";
import { pythFeedAccount as feedAccountOf, pythQ64 as q64Of, PYTH_RECEIVER as RECEIVER } from "../dist/zk/pythmark.js";
import { priceUnavailableCodes, isPriceUnavailable } from "../dist/zk/page/errors.js";
import { PublicKey as PK } from "@solana/web3.js";
import { createHash } from "node:crypto";
const PublicKey = PK;

const PAGE_SOL_FEED = Buffer.from("ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d", "hex");
/** A PriceUpdateV2 as the Pyth receiver lays it out: $150.00000000 with a 1% confidence interval by default. */
function pageUpdate({ feed = PAGE_SOL_FEED, price = 15_000_000_000n, conf = 150_000_000n, exponent = -8, publish = 1_000_090, verification = 1 } = {}) {
  const d = Buffer.alloc(134);
  Buffer.from([34, 241, 35, 99, 157, 126, 244, 205]).copy(d, 0);
  d[40] = verification;
  feed.copy(d, 41);
  d.writeBigInt64LE(price, 73);
  d.writeBigUInt64LE(conf, 81);
  d.writeInt32LE(exponent, 89);
  d.writeBigInt64LE(BigInt(publish), 93);
  d.writeBigInt64LE(BigInt(publish - 1), 101);
  d.writeBigUInt64LE(9_990n, 125);
  return d;
}
const pyMarket = { priceSource: { pyth: [[...PAGE_SOL_FEED]] } };

test("Pyth page: request_close takes the same price accounts as request_open and refresh (one helper for all three)", () => {
  assert.deepEqual(marketPriceRemaining(pyMarket).map(String), priceRemaining(pagePriceSource(pyMarket)).map(String));
  assert.equal(marketPriceRemaining(pyMarket).length, 1);
  assert.deepEqual(marketPriceRemaining({ priceSource: { authority: {} } }), []);
});

test("launch market close: the request is passed the perps market and the perps crank goes in front of it", async () => {
  const perpsProgram = PK.unique(); const perps = PK.unique(); const curve = PK.unique();
  const data = new Uint8Array(400); data.set(curve.toBytes(), 40); // tier 0 at offset 104
  const raw = { priceSource: { perpsMarket: [perps] } };
  assert.deepEqual(marketPriceRemaining(raw).map(String), [perps.toBase58()]);
  const got = await closePriceAccess(raw, perpsProgram, async (k) => (k.equals(perps) ? data : null));
  assert.deepEqual(got.remaining.map(String), [perps.toBase58()]);
  assert.equal(got.pre.length, 1);
  const ix = got.pre[0];
  assert.ok(ix.programId.equals(perpsProgram));
  assert.deepEqual(ix.keys.map((k) => [k.pubkey.toBase58(), k.isWritable]), [
    [PublicKey.findProgramAddressSync([Buffer.from("vault")], perpsProgram)[0].toBase58(), true], [perps.toBase58(), true], [curve.toBase58(), false],
  ]);
  assert.equal(Buffer.from(ix.data).toString("hex"), createHash("sha256").update("global:crank_funding").digest().subarray(0, 8).toString("hex"));
  // Pyth and authority markets need no crank.
  assert.deepEqual((await closePriceAccess(pyMarket, perpsProgram, async () => null)).pre, []);
  assert.deepEqual((await closePriceAccess({ priceSource: { authority: {} } }, perpsProgram, async () => null)).remaining, []);
  // A graduated launch market (tier 1+) needs pool accounts the page does not have: refused in words, not sent.
  const grad = new Uint8Array(data); grad[104] = 1;
  assert.throws(() => perpsCrankIx(perpsProgram, perps, grad), /pool/);
  await assert.rejects(closePriceAccess(raw, perpsProgram, async () => null));
});

test("Pyth page: the source of a decoded market names the feed account; other markets keep their own mark and pass no account", () => {
  const s = pagePriceSource(pyMarket);
  assert.equal(s.kind, "pyth");
  assert.equal(s.account.toBase58(), "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE", "SOL/USD sponsored feed, shard 0");
  assert.ok(s.account.equals(feedAccountOf(PAGE_SOL_FEED)));
  assert.deepEqual(priceRemaining(s).map(String), [s.account.toBase58()]);
  assert.deepEqual(pagePriceAccounts(s).map(String), [s.account.toBase58()]);
  for (const raw of [{ priceSource: { authority: {} } }, { priceSource: { perpsMarket: [PK.default] } }, {}]) {
    const m = pagePriceSource(raw);
    assert.equal(m.kind, "market");
    assert.deepEqual(priceRemaining(m), []);
  }
  assert.throws(() => pagePriceSource({ priceSource: { pyth: [new Array(32).fill(0)] } }), new RegExp(COPY.priceUnavailable.slice(0, 20)));
  assert.throws(() => pagePriceSource({ priceSource: { pyth: [[1, 2, 3]] } }));
});

test("Pyth page: the mark is the feed's price, the same Q64 the program computes; a market-priced market gives its own mark", () => {
  const s = pagePriceSource(pyMarket);
  const r = pageMark(s, 0n, { owner: RECEIVER, data: pageUpdate() }, 1_000_100);
  assert.ok(r.ok);
  assert.equal(r.markQ64, q64Of(15_000_000_000n, -8));
  assert.equal(r.markQ64, 150n * 2n ** 64n);
  assert.equal(r.markTs, 1_000_090);
  assert.deepEqual(pageMark({ kind: "market" }, 42n, null, 0), { ok: true, markQ64: 42n });
});

test("Pyth page: a missing, refused or stale feed price cannot price a trade, with plain copy", () => {
  const s = pagePriceSource(pyMarket);
  const no = (feed, now = 1_000_100) => {
    const r = pageMark(s, 99n, feed, now);
    assert.equal(r.ok, false);
    assert.equal(r.message, COPY.priceUnavailable);
  };
  no(null);
  no(undefined);
  no({ owner: PK.default, data: pageUpdate() }); // not the receiver's
  no({ owner: RECEIVER, data: pageUpdate({ feed: Buffer.alloc(32, 7) }) }); // another feed
  no({ owner: RECEIVER, data: pageUpdate({ verification: 0 }) }); // partially verified
  no({ owner: RECEIVER, data: pageUpdate({ conf: 300_000_001n }) }); // confidence over 2%
  no({ owner: RECEIVER, data: pageUpdate({ price: -1n }) });
  no({ owner: RECEIVER, data: pageUpdate().subarray(0, 132) });
  no({ owner: RECEIVER, data: pageUpdate({ publish: 1_000_000 }) }, 1_000_121); // 121 s old
  no({ owner: RECEIVER, data: pageUpdate({ publish: 1_000_106 }) }, 1_000_100); // 6 s in the future
  assert.ok(pageMark(s, 0n, { owner: RECEIVER, data: pageUpdate({ publish: 1_000_000 }) }, 1_000_120).ok, "120 s is still fresh");
  assert.ok(pageMark(s, 0n, { owner: RECEIVER, data: pageUpdate({ publish: 1_000_105 }) }, 1_000_100).ok, "5 s ahead is accepted");
});

test("Pyth page: StaleMark and BadPriceAccount become plain copy; a moved price still says so first", () => {
  const idl = { errors: [{ code: 6006, name: "StaleMark" }, { code: 6007, name: "BadPriceAccount" }, { code: 6011, name: "BadBand" }] };
  const un = priceUnavailableCodes(idl), moved = priceErrorCodes(idl);
  assert.deepEqual(un, [6006, 6007]);
  for (const m of ["Error: StaleMark", "AnchorError: BadPriceAccount.", "custom program error: 0x1776", 'failed: {"Custom":6007}']) {
    assert.ok(isPriceUnavailable(m, un), m);
    assert.equal(friendlyError(m, moved, un), COPY.priceUnavailable, m);
  }
  assert.equal(friendlyError("custom program error: 0x177b", moved, un), COPY.priceMoved);
  assert.equal(friendlyError("insufficient funds", moved, un), "insufficient funds");
  assert.equal(isPriceUnavailable('{"Custom":60060}', un), false);
});

// ---- OC-03: the page never signs the older unlock text (the v1 recovery card went with the proof upgrade) ----
test("OC-03: no page code names the v1 unlock text or offers v1 recovery", () => {
  for (const f of ["../app/private/main.ts", "../app/private/view.ts", "../app/private/state.ts", "../src/zk/page/state.ts", "../src/zk/page/copy.ts", "../src/zk/page/social.ts", "../src/zk/page/faucet.ts"]) {
    let src;
    try { src = readFileSync(new URL(f, import.meta.url), "utf8"); } catch { continue; }
    assert.doesNotMatch(src, /signInMessageV1|signInMessage\b|recoverV1|keysV1/, f);
  }
  const main = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  assert.match(main, /signInMessageV2\(programId, CLUSTER, siteDomain\.domain/);
});

// ---- OC-07 self-fill, late opens and ZKP-04 claim rows ----------------------------------------------------------------------------
const plainPendingAt = (slot, o = {}) => {
  let s = reduce(initialState({ ok: true }), { type: "connected", address: "Trader1" });
  s = reduce(s, { type: "keys-ready" });
  s = reduce(s, { type: "market", market: { ...market, fillDelaySlots: 2, openWindowSlots: 100, priceKind: "authority", ...o }, slot, now: 10_000 });
  return reduce(s, { type: "scanned", entries: [{ chain: chain({ status: "pendingOpen", requestSlot: 1_000n }), memo: memo() }] });
};
const pendingAt = plainPendingAt;

test("the page offers 'Fill it now' 30 slots after the earliest fill slot, only while the open is pending", () => {
  assert.equal(SELF_FILL_AFTER_SLOTS, 30n);
  assert.deepEqual(selfFillTargets(pendingAt(1_031)), [], "one slot early: the keeper still has time");
  assert.deepEqual(selfFillTargets(pendingAt(1_032)), [{ account: "AcctA", marketId: 0 }]);
  const filled = reduce(pendingAt(1_032), { type: "scanned", entries: [{ chain: chain({ status: "open", requestSlot: 1_000n }), memo: memo() }] });
  assert.deepEqual(selfFillTargets(filled), [], "an open position is never filled again");
  assert.equal(selfFillDue(chain({ status: "pendingOpen", requestSlot: 1_000n }), {}, 5_000n), false, "no fill delay read yet: wait");
});

test("the fill offer on a Pyth market; none for a request in the stuck range, or after a final answer", () => {
  const pendingAt = (slot, o) => ({ ...plainPendingAt(slot, o), pythFills: true });
  assert.deepEqual(selfFillTargets(pendingAt(1_032, { priceKind: "pyth" })), [{ account: "AcctA", marketId: 0 }], "Pyth: the page posts the update itself");
  assert.deepEqual(selfFillTargets(pendingAt(1_032, { priceKind: "perpsMarket" })), []);
  const closing = (priceKind) => selfFillTargets({ ...ready([{ chain: chain({ status: "pendingClose", requestSlot: 1_000n }), memo: memo() }]), pythFills: true, slot: 1_032n, views: { 0: { ...market, fillDelaySlots: 2, openWindowSlots: 150, priceKind } } });
  assert.deepEqual(closing("pyth"), [{ account: "AcctA", marketId: 0 }], "a pending close on a Pyth market");
  assert.deepEqual(closing("authority"), [], "Authority closes stay with the keeper");
  assert.deepEqual(selfFillTargets(pendingAt(1_032, { priceKind: undefined })), [], "unknown source: no offer");
  const end = 1_000 + 2 + 100;
  assert.equal(selfFillTargets(pendingAt(end + Number(STUCK_OPEN_SLOTS))).length, 1, "a late fill or a refund is still the fill's own path");
  assert.deepEqual(selfFillTargets(pendingAt(end + Number(STUCK_OPEN_SLOTS) + 1)), [], "the authority's resolve_stuck_open range");
  const s = reduce(pendingAt(1_032), { type: "self-fill-final", account: "AcctA" });
  assert.equal(selfFillOffer(s, s.positions[0]), false);
  assert.deepEqual(SELF_FILL_FINAL_ERRORS, ["MarkHistoryWrapped", "NotFillTarget", "WrongStatus"]);
});

test("a final answer to 'Fill it now' applies to that use of the account address only", () => {
  const at = (s, createdSlot) => reduce(s, { type: "scanned", entries: [{ chain: chain({ status: "pendingOpen", requestSlot: 1_000n, createdSlot }), memo: memo() }] });
  const s = reduce(at(pendingAt(1_032), 1_000n), { type: "self-fill-final", account: "AcctA" });
  assert.deepEqual(selfFillTargets(s), []);
  assert.deepEqual(selfFillTargets(at(s, 1_000n)), []);
  assert.equal(selfFillTargets(at(s, 1_001n)).length, 1, "created in another slot: another account");
});

test("what the page remembers per account is kept per creation slot", () => {
  const main = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  assert.match(main, /createdSlot: big\(a\.createdSlot\)/, "the scan reads it");
  assert.match(main, /openings\.set\(ck, /);
  assert.match(main, /const ck = `\$\{generation\}:\$\{tag\}[^`]*\$\{life\}`;/);
  assert.match(main, /refundChecks\.get\(chain\.account, refundProbe\(marketId, publicKey\), chain\.createdSlot\)/);
  assert.match(main, /lateOpenFromHistory\(chainSetup\(\)\.connection, publicKey, chain\.createdSlot\)/);
  assert.match(main, /tried\.set\(lifeKey\(pos\.chain\), /);
  assert.match(main, /tried\.get\(lifeKey\(p\.chain\)\)/);
});

test("the page never fills on its own: only the button does, after a simulation, while busy", () => {
  const main = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  const poll = main.slice(main.indexOf("async function poll"), main.indexOf("\n}\n", main.indexOf("async function poll")));
  assert.ok(poll.length > 0 && !/selfFill|fillOpenIx/i.test(poll), "nothing in the poll loop fills");
  const fill = main.slice(main.indexOf("async function doSelfFill"), main.indexOf("\n}\n", main.indexOf("async function doSelfFill")));
  assert.match(fill, /await run\(/, "runs as a busy action");
  assert.ok(fill.indexOf("simulateTransaction") > 0 && fill.indexOf("simulateTransaction") < fill.indexOf("await send("), "simulated before the wallet is asked");
  assert.match(fill, /self-fill-final/);
  assert.match(main, /fillNow: \(a: string\) => void doSelfFill\(a\)/);
  const view = readFileSync(new URL("../app/private/view.ts", import.meta.url), "utf8");
  assert.match(view, /selfFillOffer\(s, p\)[\s\S]{0,400}hd\.fillNow/);
});

test("with no Hermes proxy configured, the offer is exactly main's: a pending open on an Authority market and nothing on Pyth", () => {
  const closing = (priceKind) => ({ ...ready([{ chain: chain({ status: "pendingClose", requestSlot: 1_000n }), memo: memo() }]), slot: 1_032n, views: { 0: { ...market, fillDelaySlots: 2, openWindowSlots: 150, priceKind } } });
  assert.equal(selfFillTargets(pendingAt(1_032)).length, 1, "Authority, as before");
  assert.deepEqual(selfFillTargets(pendingAt(1_032, { priceKind: "pyth" })), []);
  for (const k of ["pyth", "authority"]) assert.deepEqual(selfFillTargets(closing(k)), [], k);
  assert.equal(initialState({ ok: true }).pythFills, undefined);
  const on = initialState({ ok: true, pythFills: true });
  assert.equal(reduce(on, { type: "disconnect" }).pythFills, true, "a build setting, not part of the wallet session");
});

test("the Pyth fill is behind the build setting: without it the page asks the proxy nothing, reads and offers no leftovers", () => {
  const main = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  // Written so Vite replaces it with a constant and the build drops the code behind it.
  assert.match(main, /const PYTH_FILLS = __ZK_PYTH_FILLS__;/);
  assert.match(main, /pythFills: PYTH_FILLS/);
  const fn = (name) => main.slice(main.indexOf(`async function ${name}(`), main.indexOf("\n}\n", main.indexOf(`async function ${name}(`)));
  assert.match(fn("doSelfFill"), /if \(PYTH_FILLS && m\.source\.kind === "pyth"\) return doPythSelfFill\(/);
  for (const f of ["readLeftovers", "doRecoverRent"]) assert.match(fn(f), /^async function \w+\(\) \{\n  if \(!PYTH_FILLS \|\| !external\) return;/, f);
  assert.equal(main.split("doPythSelfFill(").length, 3, "one definition and the one gated call");
});

test("both self-fill paths stop once the wallet is no longer the one that pressed the button", () => {
  const main = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  const fn = (name) => main.slice(main.indexOf(`async function ${name}(`), main.indexOf("\n}\n", main.indexOf(`async function ${name}(`)));
  assert.match(fn("doSelfFill"), /const still = walletStill\(\);/);
  assert.match(fn("doSelfFill"), /await send\(ixs, async \(\) => still\(\)\);/);
  for (const f of ["doPythSelfFill", "doRecoverRent"]) assert.match(fn(f), /\bstill\b\s*[,:}]/, f);
});

test("HM-L-4: a close older than the proxy can serve gets a plain reason instead of the button", () => {
  const at = (age, o = {}) => ({ ...ready([{ chain: chain({ status: "pendingClose", requestSlot: 1_000n, closedTs: 10_000 }), memo: memo() }]), pythFills: true, slot: 1_032n, now: 10_000 + age, views: { 0: { ...market, fillDelaySlots: 2, openWindowSlots: 150, priceKind: "pyth" } }, ...o });
  const day = 86_400;
  assert.equal(PYTH_HISTORY_MAX_SECS, MAX_AGE_SECS, "the page and the proxy look back equally far");
  assert.ok(MAX_AGE_SECS >= 30 * day);
  const fresh = at(29 * day), old = at(PYTH_HISTORY_MAX_SECS);
  assert.equal(selfFillOffer(fresh, fresh.positions[0]), true);
  assert.equal(selfFillTooOld(fresh, fresh.positions[0]), false);
  assert.equal(selfFillOffer(old, old.positions[0]), false);
  assert.equal(selfFillTooOld(old, old.positions[0]), true);
  const off = at(PYTH_HISTORY_MAX_SECS, { pythFills: undefined });
  assert.equal(selfFillTooOld(off, off.positions[0]), false, "nothing new without the setting");
  const view = readFileSync(new URL("../app/private/view.ts", import.meta.url), "utf8");
  assert.match(view, /selfFillTooOld\(s, p\)[\s\S]{0,120}PYTH_TOO_OLD_NOTE/);
});

test("under a page and program mismatch a Pyth fill is offered only where it is a way out", () => {
  const mismatch = (s) => reduce(s, { type: "program-mismatch" });
  const open = (slot, priceKind) => mismatch({ ...plainPendingAt(slot, { priceKind }), pythFills: true });
  const end = 1_000 + 2 + 100; // request, fill delay, open window
  assert.deepEqual(selfFillTargets(open(1_032, "pyth")), [], "inside the window the fill would open a position");
  assert.deepEqual(selfFillTargets(open(end, "pyth")), [], "the last slot that opens");
  assert.equal(selfFillTargets(open(end + 1, "pyth")).length, 1, "past it: a refund, or an open that is closing at once");
  const closing = mismatch({ ...ready([{ chain: chain({ status: "pendingClose", requestSlot: 1_000n }), memo: memo() }]), pythFills: true, slot: 1_032n, views: { 0: { ...market, fillDelaySlots: 2, openWindowSlots: 150, priceKind: "pyth" } } });
  assert.equal(selfFillTargets(closing).length, 1, "a pending close leads to its settle");
  assert.equal(selfFillTargets(open(1_032, "authority")).length, 1, "the Authority fill is as main has it");
});

test("a disconnect keeps the build's fill setting and the mismatch", () => {
  const s = reduce(reduce(initialState({ ok: true, pythFills: true }), { type: "program-mismatch" }), { type: "disconnect" });
  assert.deepEqual([s.pythFills, s.programMismatch], [true, true]);
});

test("no fill starts for an account created in another slot than the one listed, and leftovers do not wait for the reads", () => {
  const main = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  const fn = (head) => main.slice(main.indexOf(head), main.indexOf("\n}\n", main.indexOf(head)));
  const fill = fn("async function doSelfFill(");
  const check = fill.indexOf("big(a.createdSlot) !== pos.chain.createdSlot) throw new Error(COPY.selfFillChanged)");
  assert.ok(check > fill.indexOf(".zkAccount.fetch(") && check < fill.indexOf("doPythSelfFill(") && check < fill.indexOf("fillOpenIx("), "checked on the account just read, before either fill");
  assert.match(fill, /m\.source\.kind === "pyth" && !selfFillOffer\(state, pos\)\) return;/);
  const poll = fn("async function poll(");
  assert.ok(poll.indexOf("readLeftovers()") > 0 && poll.indexOf("readLeftovers()") < poll.indexOf("try {"));
});

test("a late open is labelled from its own close request", () => {
  const view = { rangeLifetimeSecs: 86_400 };
  assert.equal(isLateOpen(chain({ status: "pendingClose", closedTs: 5_000, rangeExpiry: 91_400 }), view), true);
  assert.equal(isLateOpen(chain({ status: "pendingClose", closedTs: 5_000, rangeExpiry: 90_000 }), view), false, "an ordinary close");
  assert.equal(isLateOpen(chain({ status: "open", closedTs: 0, rangeExpiry: 86_400 }), view), false);
  // The position's own range lifetime decides it (a position opened before a parameter change keeps its old one).
  assert.equal(isLateOpen(chain({ status: "pendingClose", closedTs: 5_000, rangeExpiry: 8_600, rangeLifetimeSecs: 3_600 }), view), true);
  assert.equal(isLateOpen(chain({ status: "pendingClose", closedTs: 5_000, rangeExpiry: 91_400, rangeLifetimeSecs: 3_600 }), view), false);
});

test("a claim balance shows a withdraw row per market, and a withdrawn claim drops it", () => {
  let s = reduce(initialState({ ok: true, markets: [{ id: 0, coin: "SOL" }, { id: 3, coin: "BTC" }] }), { type: "connected", address: "Trader1" });
  s = reduce(s, { type: "claims", claims: { 3: 2_500_000n, 0: 0n } });
  assert.deepEqual(claimRows(s), [{ marketId: 3, coin: "BTC", amount: 2_500_000n }], "an empty claim account shows nothing");
  s = reduce(s, { type: "claims", claims: { 3: 0n } });
  assert.deepEqual(claimRows(s), []);
  const view = readFileSync(new URL("../app/private/view.ts", import.meta.url), "utf8");
  assert.match(view, /withdrawClaim\(/, "the row's button withdraws the claim");
  const main = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  assert.match(main, /createAssociatedTokenAccountIdempotentInstruction\(external!\.owner, dest/, "the withdraw creates the wallet's USDC account first");
});

// ---- Same-second late-open label ---------------------------------------------------------------------------------------------------
test("an ordinary close requested in the same second as the fill is not labelled a late open when the event or seq says so", async () => {
  const { openOutcomeInLogs } = await import("../dist/zk/page/lateopen.js");
  const { PublicKey } = await import("@solana/web3.js");
  const view = { rangeLifetimeSecs: 86_400 };
  const sameSecond = { status: "pendingClose", closedTs: 5_000, rangeExpiry: 91_400 };
  assert.equal(isLateOpen(chain(sameSecond), view), true, "timing alone cannot tell them apart");
  assert.equal(isLateOpen(chain({ ...sameSecond, lateOpenEvent: false }), view), false, "the event says it opened in its window");
  assert.equal(isLateOpen(chain({ ...sameSecond, lateOpenEvent: true }), view), true, "the event says late open");
  assert.equal(isLateOpen(chain({ ...sameSecond, seq: 3n }), view), false, "a refreshed position is never a late open");
  assert.equal(isLateOpen(chain({ ...sameSecond, seq: 1n }), view), true);
  assert.equal(isLateOpen(chain({ status: "open", closedTs: 5_000, rangeExpiry: 91_400, lateOpenEvent: true }), view), false, "only while PendingClose");

  const acct = PublicKey.unique();
  const ev = (outcome, who = acct) => "Program data: " + Buffer.concat([Buffer.from([234, 72, 63, 207, 97, 11, 56, 245]), who.toBuffer(), Buffer.from([outcome]), Buffer.alloc(16)]).toString("base64");
  assert.equal(openOutcomeInLogs(["Program log: Instruction: FillOpen", ev(1)], acct), "late");
  assert.equal(openOutcomeInLogs([ev(0)], acct), "open");
  assert.equal(openOutcomeInLogs([ev(2)], acct), "refund");
  assert.equal(openOutcomeInLogs([ev(1, PublicKey.unique())], acct), null, "another account's event");
  assert.equal(openOutcomeInLogs(["Program data: AAAA", "Program log: x"], acct), null);
  assert.equal(openOutcomeInLogs(null, acct), null);
});

import { openOffered } from "../dist/zk/page/state.js";
test("no open form on a market the social service does not list; a page without the service offers it", () => {
  const s = (markets, marketId = 1) => ({ markets, marketId });
  assert.equal(openOffered(s([{ id: 1, coin: "SOL" }]), true), true);
  assert.equal(openOffered(s([{ id: 1, coin: "SOL", discovered: true }]), true), false, "ZK_MARKETS emptied: the fallback market");
  assert.equal(openOffered(s([{ id: 2, coin: "BTC" }, { id: 1, coin: "#1", discovered: true }]), true), false, "a delisted market found on chain");
  assert.equal(openOffered(s([{ id: 1, coin: "SOL", discovered: true }]), false), true, "no social service: the build's market");
  assert.equal(openOffered(s([{ id: 1, coin: "SOL" }]), false), true);
});

// ---- before the service has answered ----
import { startMarkets } from "../dist/zk/page/markets.js";

test("with a social service the build's market is not offered before the list arrives, and a list request that hangs gives up", async () => {
  const fallback = [{ id: 1, coin: "SOL" }];
  assert.equal(openOffered(initialState({ ok: true, markets: startMarkets("https://x/social", fallback) }), true), false);
  assert.equal(openOffered(initialState({ ok: true, markets: startMarkets("", fallback) }), false), true);
  const asked = [];
  await loadMarketsInfo("https://x/social", fallback, async (url, init) => { asked.push(init?.signal); return { status: 500, json: async () => null }; });
  assert.ok(asked[0] instanceof AbortSignal, "the request carries a timeout");
});

// ---- the opening of a new position ----------------------------------------------------------------------------------------------
test("zk-page: open seals the memo before proving", async () => {
  const src = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("async function doOpen("), src.indexOf("const COPY_PROVING"));
  const at = (s) => { const i = body.indexOf(s); assert.ok(i > 0, `doOpen: ${s}`); return i; };
  assert.ok(at("newOpening(") < at("openWitness(") && at("openWitness(") < at('prove("open"') && at('prove("open"') < at("send(await requestOpenIx("));
  assert.match(body, /commitment: be32\(opening\.commitment\)/);
  assert.match(body, /memo: opening\.memo/);
  assert.ok(!src.includes("sealMemo"), "the memo is sealed only inside newOpening");
  assert.ok(!src.includes("positionSecrets"), "no position secret and salt derived apart from a memo");
  // What doOpen does with those values: the witness commitment is the one sent, and the sent memo rebuilds it.
  const keys = await deriveKeys(new Uint8Array(64).fill(4));
  const account = Keypair.generate().publicKey, owner = Keypair.generate().publicKey;
  const plain = { side: 1, N: 250_000_000n, tierIndex: 1, widthBps: 1500 };
  const opening = await newOpening(keys, account, plain);
  const w = await openWitness({ posSecret: opening.posSecret, salt: opening.salt, side: plain.side, N: plain.N, C: 99_000_000n, account, owner,
    seq: 0n, paramsVersion: 1n, bandLo: 1n, bandHi: 1n, lo: 1n, hi: 1n, Fmax: 0n, maintBps: 1000n, maxLev: 5n, maxNotional: 1_000_000_000n });
  assert.equal(w.commitment, opening.commitment.toString());
  const memo = openMemo(keys.memoKey, account, opening.memo);
  const back = await positionOpening(keys, account, opening.memo);
  assert.equal(await commitment(back.posSecret, memo.side, memo.N, back.salt), opening.commitment);
});

test("zk-page: refresh, settle, reveal and prove-thesis take the opening from the account's own memo", () => {
  const src = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  for (const name of ["doRefresh", "doSettle"]) {
    const a = src.indexOf(`async function ${name}(`), body = src.slice(a, src.indexOf("\n}\n", a));
    assert.match(body, /positionOpening\(keysOf\(pk\), pk, Uint8Array\.from\(a\.memo\)\)/, name);
  }
  for (const name of ["doReveal", "doProveThesis"]) {
    const a = src.indexOf(`async function ${name}(`), body = src.slice(a, src.indexOf("\n}\n", a));
    assert.match(body, /await openingOf\(account\)/, name);
  }
  const a = src.indexOf("async function openingOf(");
  assert.ok(a > 0);
  // keysOf picks the key set that opened the account, and refuses when nobody is signed in.
  assert.match(src, /const keysOf = [^\n]*keySets\[keyFor\.get\([^\n]*\?\.keys \?\? signedIn\(\);/);
  assert.match(src, /const signedIn = \(\): KeyMaterial => \{ if \(!keys\) throw new Error\("Sign in again/);
  assert.match(src.slice(a, src.indexOf("\n}\n", a)), /zkAccount\.fetch\(pk\)[\s\S]*positionOpening\(keysOf\(pk\), pk, Uint8Array\.from\(a\.memo\)\)/);
});

test("only a market extension that exists with another size is a mismatch; one that is not there is unconfirmed", () => {
  assert.equal(programLayout(new Uint8Array(1744), 1744), "ok");
  for (const data of [new Uint8Array(1680), new Uint8Array(1745)]) assert.equal(programLayout(data, 1744), "mismatch", String(data.length));
  // No account, or one that only holds lamports: nothing to judge.
  for (const data of [null, new Uint8Array(0)]) assert.equal(programLayout(data, 1744), "missing");
});

// The previous pilot's program has markets and no extension accounts at all, so the extension alone cannot show that the page is on it.
test("a market that exists with another size is a mismatch, whatever the extension says", async () => {
  const at = (n) => (n === null ? null : new Uint8Array(n));
  assert.equal(marketLayout(at(393), 457, null, 1744), "mismatch");
  assert.equal(marketLayout(at(393), 457, at(1744), 1744), "mismatch");
  assert.equal(marketLayout(at(457), 457, at(1680), 1744), "mismatch");
  assert.equal(marketLayout(at(457), 457, at(1744), 1744), "ok");
  assert.equal(marketLayout(at(457), 457, null, 1744), "missing");
  assert.equal(marketLayout(null, 457, null, 1744), "missing");
  assert.equal(marketLayout(null, 457, at(1744), 1744), "ok");
  const { BorshAccountsCoder } = (await import("@coral-xyz/anchor")).default;
  const idl = JSON.parse(readFileSync(new URL("../../target/idl/ringside_zk_perps.json", import.meta.url), "utf8"));
  assert.equal(new BorshAccountsCoder(idl).size("ZkMarket"), 457, "the size the program allocates");
  const main = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  const read = main.slice(main.indexOf("async function programConfirmed("), main.indexOf("async function layoutRefused("));
  assert.match(read, /size\("zkMarket"\)/);
  assert.match(read, /marketLayout\(/);
});

const openPosition = (account) => ({ chain: { account, accountId: "7", status: "open", createdSlot: "3" }, memo: null, marketId: 0 });

test("an unconfirmed market refuses opens on that market only, until it is read", () => {
  let s = reduce(ready([openPosition("A")]), { type: "layout", marketId: 0, ok: false });
  s = { ...s, markets: [{ id: 0, coin: "A", address: "a" }, { id: 1, coin: "B", address: "b" }] };
  assert.equal(openRefusal(s), COPY.openUnconfirmed);
  assert.deepEqual([s.step, s.closable.length], ["ready", 1]);
  assert.equal(openRefusal(reduce(s, { type: "select-market", id: 1 })), null);
  assert.equal(openRefusal(reduce(s, { type: "layout", marketId: 0, ok: true })), null);
});

test("a page and program that do not match refuse opens and keep every way out", () => {
  const before = reduce(ready([openPosition("A")]), { type: "scanned", entries: [openPosition("A")] });
  let s = reduce(before, { type: "program-mismatch" });
  assert.equal(openRefusal(s), COPY.programMismatch);
  assert.deepEqual([s.step, s.closable, s.reclaimable, s.positions], [before.step, before.closable, before.reclaimable, before.positions]);
  assert.equal(reduce(s, { type: "scanned", entries: [] }).closable.length, 0, "scans still land");
  assert.equal(reduce(s, { type: "ask-confirm", kind: "close", account: "A" }).confirm?.account, "A");
  // It stays for the life of the page.
  s = reduce(reduce(s, { type: "disconnect" }), { type: "layout", marketId: 0, ok: true });
  assert.equal(openRefusal(s), COPY.programMismatch);
  assert.match(COPY.programMismatch, /do not match/);
});

test("the layout check comes before every decode and keyring write, and never takes an exit away", () => {
  const main = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  const between = (a, b) => main.slice(main.indexOf(a), main.indexOf(b, main.indexOf(a)));
  const fn = (head) => between(head, "\n}\n");
  const first = (body, a, b) => assert.ok(body.indexOf(a) >= 0 && body.indexOf(a) < body.indexOf(b), `${a} comes before ${b}`);
  assert.match(main, /size\("zkMarketExt"\)/, "the size comes from the IDL");
  first(fn("async function poll("), "programConfirmed(", "readMarkets(");
  first(fn("async function loadPositions("), "programConfirmed(", "readMarkets(");
  assert.match(fn("async function loadPositions("), /readMarkets\(\)\.catch\([\s\S]*await scan\(\)/, "a market that can't be read does not stop the scan");
  assert.match(fn("async function poll("), /readMarkets\(\)\.catch\([\s\S]*await scan\(\)/);
  assert.match(between("async function doOpen(", "const used = signedIn()"), /await programConfirmed\(marketId\)/);
  first(fn("async function signIn("), "programConfirmed(", "signMessage(");
  first(fn("async function checkKeyring("), "programConfirmed(", "readKeyring(");
  first(fn("async function unlockWith("), "programConfirmed(", "open(keyringData)");
  first(fn("async function setupBegin("), "layoutRefused(", "startSetup(");
  first(fn("async function setupSave("), "layoutRefused(", "initKeyringIx(");
  first(fn("async function freshKeyring("), "layoutRefused(", "readKeyring(");
  for (const head of ["async function signIn(", "async function useUnlocked(", "async function setupDone("]) assert.match(fn(head), /await loadPositions\(\)/, head);
  for (const exit of ["async function doClose(", "async function doSettle(", "async function doReclaim("]) assert.doesNotMatch(fn(exit), /programConfirmed|layoutRefused|programMismatch/, exit);
  const view = readFileSync(new URL("../app/private/view.ts", import.meta.url), "utf8");
  assert.match(view, /s\.programMismatch\) out\.push\([^\n]*COPY\.programMismatch/);
  assert.match(view, /openRefusal\(s\)/);
  assert.doesNotMatch(view, /programMismatch \? \[\]/, "no card is hidden for it");
});

test("a failed scan is shown, whatever the page was doing, until a scan succeeds", () => {
  let s = reduce(ready([]), { type: "scan-failed", message: "node is behind" });
  assert.deepEqual([s.step, s.scanError], ["ready", "node is behind"]);
  s = reduce(s, { type: "busy", label: "x" });
  s = reduce(s, { type: "idle" });
  assert.equal(s.scanError, "node is behind");
  s = reduce(s, { type: "scanned", entries: [] });
  assert.equal(s.scanError, null);
  const main = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  assert.match(main.slice(main.indexOf("async function poll("), main.indexOf("// ---- actions")), /catch \(e\) \{ dispatch\(\{ type: "scan-failed", message: readError\(e\) \}\); \}/);
  const view = readFileSync(new URL("../app/private/view.ts", import.meta.url), "utf8");
  assert.match(view, /s\.scanError\) out\.push/);
});
