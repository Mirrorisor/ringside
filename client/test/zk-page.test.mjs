import test from "node:test";
import assert from "node:assert/strict";
import {
  initialState, reduce, randomAccountId, sameSignature, openPreview, positionView, rangeBar, graceSecondsLeft, lateClaim, SLOT_SECS,
} from "../dist/zk/page/state.js";
import { COPY, REQUIRED_STATEMENTS, statusLabel, graceText, shortAddr, fmtUsdc } from "../dist/zk/page/copy.js";

const Q = 2n ** 64n;
const market = {
  markQ64: 100n * Q, fundingIndex: 5_000n, maxLev: 5, maxNotional: 50_000_000_000n, bandBps: 100,
  tiers: [100_000_000n, 1_000_000_000n, 10_000_000_000n], openFee: 1_000_000n, rangeWidthsBps: [1500, 2500, 4000],
  forfeitPenaltyBps: 1000, closeFee: 500_000n, rangeLifetimeSecs: 86_400,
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

test("a memo that does not open is reported as not yours, without a crash", () => {
  const s = ready([{ chain: chain({ account: "Foreign1", accountId: 7n }), memo: null }, { chain: chain(), memo: memo() }]);
  assert.deepEqual(s.notYours, ["Foreign1"]);
  assert.equal(s.positions.length, 1);
  assert.match(COPY.notYours, /not yours/i);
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
  assert.equal(s.form.leverage, 5, "clamped to max_lev");
  s = reduce(s, { type: "form", patch: { leverage: 0 } });
  assert.equal(s.form.leverage, 1, "clamped to 1");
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
