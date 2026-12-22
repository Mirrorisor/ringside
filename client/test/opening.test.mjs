// Opening batch client: the quote preview against the vectors the program's own unit test checks
// (opening_vectors_match_the_client), the instruction layouts, the decoders and the keeper's plan.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { getAddressDecoder, getAddressEncoder } from "@solana/kit";
import {
  CURVE_SUPPLY, MAX_DEV_BUY_TOKENS, ONE_TOKEN, OPENING_CROSSED, OPENING_DEPOSIT_LEN, OPENING_LIMIT_STEPS, OPENING_NONE, OPENING_NO_LIMIT_STEP, OPENING_WINDOW,
  batches, claimAmounts, claimAmountsAt, crossBudget, crossMarginal, depositOpenLimitIx, limitGross, openingLimitBps, quoteCrossSteps, stepTotals, claimOpenDevIx, claimOpenIx, crossOpenIx, curveAddress, decodeOpening, decodeOpeningDeposit,
  depositOpenIx, openingCapTokens, sellsPaused, MAX_CAP_BPS, SELL_PAUSE_SLOTS, openingDepositAddress, openingWork, previewDeposit, quoteBuy, quoteCross,
} from "../dist/opening.js";
import { Keeper } from "../dist/keeper.js";

const lines = readFileSync(new URL("./fixtures/opening-vectors.txt", import.meta.url), "utf8").split("\n").filter((l) => l && !l.startsWith("#"));
const addr = (n) => getAddressDecoder().decode(new Uint8Array(32).fill(n));
const disc = (ns, name) => createHash("sha256").update(`${ns}:${name}`).digest().subarray(0, 8);
const MAINNET = { virtualSol: 30_000_000_000n, virtualTokens: 1_073_000_000n * ONE_TOKEN, realTokens: CURVE_SUPPLY };

test("the cross quote matches the program to the lamport", () => {
  let n = 0;
  for (const l of lines.filter((l) => l.startsWith("cross "))) {
    const [vs, vt, rt, gross, capBps, ...want] = l.split(" ").slice(1).map(BigInt);
    const { out, fees } = quoteCross({ virtualSol: vs, virtualTokens: vt, realTokens: rt }, gross, openingCapTokens(Number(capBps)));
    assert.deepEqual([out, fees.grossIn, fees.netIn, fees.protocol, fees.creator, fees.insurance], want, l);
    n++;
  }
  assert.ok(n > 50, `${n} cross vectors`);
});

test("claims match the program to the lamport", () => {
  let n = 0;
  for (const l of lines.filter((l) => l.startsWith("claim "))) {
    const [d, gross, spent, out, wantT, wantR] = l.split(" ").slice(1).map(BigInt);
    const { tokens, refund } = claimAmounts(d, gross, spent, out);
    assert.deepEqual([tokens, refund], [wantT, wantR], l);
    n++;
  }
  assert.ok(n > 20, `${n} claim vectors`);
});

test("limit price crosses and claims match the program to the lamport", () => {
  let n = 0;
  for (const l of lines.filter((l) => l.startsWith("lcross "))) {
    const f = l.split(" ").slice(1);
    const [vs, vt, rt, capBps] = f.slice(0, 4).map(BigInt);
    const r = { virtualSol: vs, virtualTokens: vt, realTokens: rt };
    const booked = Array(OPENING_LIMIT_STEPS).fill(0n);
    for (const p of f[4].split(",")) { const [s, v] = p.split(":"); booked[Number(s)] += BigInt(v); }
    const gross = booked.reduce((a, b) => a + b, 0n);
    const totals = stepTotals(gross, booked);
    const { out, fees } = quoteCrossSteps(r, totals, openingCapTokens(Number(capBps)));
    const m = crossMarginal(totals, fees.grossIn);
    const want = f.slice(5, 13).map(BigInt);
    assert.deepEqual([out, fees.grossIn, fees.netIn, fees.protocol, fees.creator, fees.insurance, BigInt(m.step), m.filled], want, l);
    for (const c of f.slice(13)) {
      const [s, t, rf] = c.split(":");
      const got = claimAmountsAt(totals[Number(s)], Number(s), totals, fees.grossIn, out);
      assert.deepEqual([got.tokens, got.refund], [BigInt(t), BigInt(rf)], `${l} step ${s}`);
    }
    n++;
  }
  assert.ok(n >= 10, `${n} limit vectors`);
});

test("the limit grid and its budgets: 1.015x to 1.48x, and the top never binds below the cap", () => {
  assert.deepEqual([openingLimitBps(0), openingLimitBps(OPENING_NO_LIMIT_STEP)], [10_150n, 14_800n]);
  const cap = openingCapTokens(4_000);
  const { fees } = quoteCross(MAINNET, 1_000n * 1_000_000_000n, cap);
  assert.ok(limitGross(MAINNET, OPENING_NO_LIMIT_STEP) > fees.grossIn);
  // With all the SOL at one step, the steps change nothing.
  for (const gross of [3_000_000_000n, 40_000_000_000n]) {
    assert.deepEqual(quoteCrossSteps(MAINNET, stepTotals(gross), cap), quoteCross(MAINNET, gross, cap));
    assert.equal(crossBudget(MAINNET, stepTotals(gross)), gross < limitGross(MAINNET, OPENING_NO_LIMIT_STEP) ? gross : limitGross(MAINNET, OPENING_NO_LIMIT_STEP));
  }
});

test("the preview with a limit: a low limit behind a big batch gets its SOL back, a high one fills", () => {
  const cap = openingCapTokens(4_000), SOL = 1_000_000_000n;
  const steps = Array(OPENING_LIMIT_STEPS).fill(0n);
  steps[OPENING_NO_LIMIT_STEP] = 3n * SOL;
  const low = previewDeposit(MAINNET, 3n * SOL, cap, SOL, undefined, { steps, step: 0 });
  assert.deepEqual([low.tokens, low.refund], [0n, SOL], "1.015x is passed by the 3 SOL above it");
  const high = previewDeposit(MAINNET, 3n * SOL, cap, SOL, undefined, { steps, step: 20 });
  assert.equal(high.refund, 0n);
  const plain = previewDeposit(MAINNET, 3n * SOL, cap, SOL);
  assert.equal(high.tokens, plain.tokens, "a limit nobody reaches fills like no limit");
});

test("a 40% cap on mainnet costs about 12.88 SOL, as in the plan", () => {
  const { fees } = quoteCross(MAINNET, 100n * 1_000_000_000n, openingCapTokens(4_000));
  assert.ok(fees.grossIn > 12_870_000_000n && fees.grossIn < 12_890_000_000n, String(fees.grossIn));
});

test("the preview: below the cap a deposit is fully spent, above it part comes back, never above the worst price", () => {
  const cap = openingCapTokens(4_000);
  const small = previewDeposit(MAINNET, 2_000_000_000n, cap, 1_000_000_000n);
  assert.equal(small.capBinds, false);
  assert.equal(small.refund, 0n);
  assert.equal(small.spent, 1_000_000_000n);
  assert.equal(small.tokens, quoteBuy(MAINNET, 3_000_000_000n).out / 3n);
  const big = previewDeposit(MAINNET, 30_000_000_000n, cap, 10_000_000_000n);
  assert.equal(big.capBinds, true);
  assert.ok(big.refund > 0n && big.spent + big.refund <= 10_000_000_000n);
  assert.ok(big.lamportsPerMillion <= big.worstLamportsPerMillion);
  assert.ok(small.lamportsPerMillion < big.lamportsPerMillion);
  // An empty window: the first deposit gets the whole fill.
  const first = previewDeposit(MAINNET, 0n, cap, 500_000_000n);
  assert.equal(first.tokens, quoteBuy(MAINNET, 500_000_000n).out);
});

test("the dev share stays under 5% of supply for any dev buy create_token accepts", () => {
  for (const dev of [100_000_000n, 1_000_000_000n, 1_500_000_000n]) {
    if (quoteBuy(MAINNET, dev).out > MAX_DEV_BUY_TOKENS) continue;
    for (const others of [0n, 5_000_000_000n, 80_000_000_000n]) {
      const gross = dev + others;
      const { out, fees } = quoteCross(MAINNET, gross, openingCapTokens(1_000));
      assert.ok(claimAmounts(dev, gross, fees.grossIn, out).tokens <= MAX_DEV_BUY_TOKENS);
    }
  }
});

function curveBytes({ status, complete = false, opened = 0n, windowEnd = 0n, gross = 0n, out = 0n, spent = 0n, dev = 0n, depositors = 0n, steps = [] }) {
  const strings = [Buffer.from("Name"), Buffer.from("SYM"), Buffer.from("")];
  const head = 8 + 64 + strings.reduce((s, b) => s + 4 + b.length, 0);
  const lockedAt = head + 8 * 7 + 2 + 8 + 8 + 16 + 16 + 8 + 32 * 24 + 3;
  const statusAt = lockedAt + 8 + 8 * 8;
  const len = statusAt + 1 + 8 * OPENING_LIMIT_STEPS;
  const b = Buffer.alloc(len);
  disc("account", "Curve").copy(b, 0);
  Buffer.from(getAddressEncoder().encode(addr(1))).copy(b, 8);
  Buffer.from(getAddressEncoder().encode(addr(2))).copy(b, 40);
  let o = 72;
  for (const s of strings) { b.writeUInt32LE(s.length, o); s.copy(b, o + 4); o += 4 + s.length; }
  b.writeBigUInt64LE(MAINNET.virtualSol, o); b.writeBigUInt64LE(MAINNET.virtualTokens, o + 8); b.writeBigUInt64LE(7n, o + 16); b.writeBigUInt64LE(CURVE_SUPPLY, o + 24);
  b[o + 56] = complete ? 1 : 0;
  b.writeBigUInt64LE(99n, o + 56 + 2); // created_slot
  [windowEnd, openingCapTokens(2_500), gross, depositors, out, spent, opened, dev].forEach((v, i) => b.writeBigUInt64LE(v, lockedAt + 8 + 8 * i));
  b[statusAt] = status;
  steps.forEach((v, i) => b.writeBigUInt64LE(v, statusAt + 1 + 8 * i));
  return new Uint8Array(b);
}

test("decodeOpening reads every batch field, and a short curve reads as no window", () => {
  const c = decodeOpening(addr(9), curveBytes({ status: OPENING_WINDOW, windowEnd: 400n, gross: 5n, depositors: 3n, dev: 2n }));
  assert.equal(c.mint, addr(1));
  assert.equal(c.creator, addr(2));
  assert.equal(c.virtualSol, MAINNET.virtualSol);
  assert.equal(c.realSol, 7n);
  assert.equal(c.realTokens, CURVE_SUPPLY);
  assert.equal(c.createdSlot, 99n);
  assert.deepEqual([c.windowEndSlot, c.batchCapTokens, c.batchGrossLamports, c.batchDepositors, c.devDepositLamports, c.openingStatus], [400n, openingCapTokens(2_500), 5n, 3n, 2n, OPENING_WINDOW]);
  const full = curveBytes({ status: OPENING_WINDOW });
  const old = decodeOpening(addr(9), full.subarray(0, full.length - 8 * OPENING_LIMIT_STEPS - 73));
  assert.deepEqual([old.openingStatus, old.windowEndSlot], [OPENING_NONE, 0n]);
  assert.ok(old.batchStepLamports.every((v) => v === 0n));
  // Limit steps: read after opening_status; a curve resized only for PR 3 reads them as zeros.
  const steps = Array.from({ length: OPENING_LIMIT_STEPS }, (_, i) => BigInt(i * 1000));
  assert.deepEqual(decodeOpening(addr(9), curveBytes({ status: OPENING_WINDOW, steps })).batchStepLamports, steps);
  const pr3 = decodeOpening(addr(9), full.subarray(0, full.length - 8 * OPENING_LIMIT_STEPS));
  assert.deepEqual([pr3.openingStatus, pr3.batchStepLamports.every((v) => v === 0n)], [OPENING_WINDOW, true]);
});

test("decodeOpeningDeposit", () => {
  const b = Buffer.alloc(OPENING_DEPOSIT_LEN);
  disc("account", "OpeningDeposit").copy(b, 0);
  Buffer.from(getAddressEncoder().encode(addr(1))).copy(b, 8);
  Buffer.from(getAddressEncoder().encode(addr(3))).copy(b, 40);
  b.writeBigUInt64LE(123n, 72);
  const d = decodeOpeningDeposit(addr(5), new Uint8Array(b));
  assert.deepEqual([d.mint, d.buyer, d.lamports, d.claimed, d.limitStep], [addr(1), addr(3), 123n, false, 0]);
  b[82] = 7;
  assert.equal(decodeOpeningDeposit(addr(5), new Uint8Array(b)).limitStep, 7);
  assert.equal(decodeOpeningDeposit(addr(5), new Uint8Array(b).subarray(0, 82)).limitStep, OPENING_NO_LIMIT_STEP, "an account from before limit prices");
});

test("instruction layouts follow the program's account structs", async () => {
  const mint = addr(1), buyer = addr(3), fee = addr(6), ins = addr(7), keeper = addr(8), creator = addr(2);
  const curve = await curveAddress(mint);
  const dep = await depositOpenIx(buyer, mint, 250n);
  assert.equal(dep.accounts.length, 9);
  assert.deepEqual([...dep.data.subarray(0, 8)], [...disc("global", "deposit_open")]);
  assert.equal(Buffer.from(dep.data).readBigUInt64LE(8), 250n);
  assert.equal(dep.accounts[3].address, curve);
  assert.equal(dep.accounts[4].address, await openingDepositAddress(mint, buyer));
  const lim = await depositOpenLimitIx(buyer, mint, 250n, 3);
  assert.deepEqual(lim.accounts, dep.accounts);
  assert.deepEqual([...lim.data.subarray(0, 8)], [...disc("global", "deposit_open_limit")]);
  assert.deepEqual([Buffer.from(lim.data).readBigUInt64LE(8), lim.data[16], lim.data.length], [250n, 3, 17]);
  await assert.rejects(depositOpenLimitIx(buyer, mint, 1n, OPENING_LIMIT_STEPS));
  const cross = await crossOpenIx(mint, fee, ins);
  assert.deepEqual(cross.accounts.map((a) => a.address).slice(1), [curve, fee, ins]);
  assert.deepEqual([...cross.data], [...disc("global", "cross_open")]);
  const claim = await claimOpenIx(keeper, mint, buyer, fee, ins);
  assert.equal(claim.accounts.length, 10);
  assert.deepEqual([claim.accounts[0].address, claim.accounts[2].address, claim.accounts[4].address, claim.accounts[7].address], [keeper, curve, buyer, fee]);
  const dev = await claimOpenDevIx(keeper, mint, creator, fee, ins);
  assert.equal(dev.accounts.length, 9);
  assert.equal(dev.accounts[3].address, creator);
  assert.deepEqual([...dev.data], [...disc("global", "claim_open_dev")]);
});

test("the keeper crosses due windows, waits on open ones and claims crossed batches", () => {
  const curve = (mint, status, windowEndSlot, dev = 0n) => ({ key: mint, mint, creator: addr(2), openingStatus: status, windowEndSlot, devDepositLamports: dev, complete: false });
  const [a, b, c, d] = [addr(11), addr(12), addr(13), addr(14)];
  const curves = [curve(a, OPENING_WINDOW, 100n, 5n), curve(b, OPENING_WINDOW, 500n), curve(c, OPENING_CROSSED, 50n, 3n), curve(d, OPENING_NONE, 0n)];
  const dep = (mint, n) => ({ key: addr(n), mint, buyer: addr(n + 100), lamports: 1n, claimed: false });
  const work = openingWork(curves, [dep(a, 1), dep(b, 2), dep(c, 3), dep(d, 4)], 200n);
  assert.deepEqual(work.cross.map((x) => x.mint), [a]);
  assert.deepEqual(work.claims.map((x) => x.mint).sort(), [a, c].sort(), "a's claims cross by themselves; b is still open");
  assert.deepEqual(work.devClaims.map((x) => x.mint).sort(), [a, c].sort());
});

test("claims go a few to a transaction", () => {
  const items = Array.from({ length: 13 }, (_, i) => ({ mint: addr(i % 2 ? 1 : 2), n: i }));
  assert.deepEqual(batches(items, 6).map((g) => g.length), [6, 6, 1]);
});

test("with no windowed curve the keeper has nothing to send", () => {
  const curve = (n, extra = {}) => ({ key: addr(n), mint: addr(n), creator: addr(2), openingStatus: OPENING_NONE, windowEndSlot: 0n, devDepositLamports: 0n, complete: false, ...extra });
  const short = decodeOpening(addr(3), curveBytes({ status: OPENING_NONE }).subarray(0, 1219));
  assert.deepEqual(openingWork([curve(11), curve(12, { complete: true }), short], [], 1_000_000n), { cross: [], claims: [], devClaims: [] });
});

test("the client mirrors the program's cap and sell pause", async () => {
  const lib = readFileSync(new URL("../../programs/ringside_launch/src/lib.rs", import.meta.url), "utf8");
  assert.ok(lib.includes(`pub const SELL_PAUSE_SLOTS: u64 = ${SELL_PAUSE_SLOTS};`));
  assert.ok(lib.includes("pub const MAX_OPENING_CAP_BPS: u16 = 2_500;"));
  assert.equal(MAX_CAP_BPS, 2_500);
  assert.equal(sellsPaused(OPENING_NONE, 1_000n, 1_000n), false, "never without a window");
  assert.equal(sellsPaused(OPENING_WINDOW, 0n, 10n ** 9n), true);
  assert.deepEqual([sellsPaused(OPENING_CROSSED, 500n, 799n), sellsPaused(OPENING_CROSSED, 500n, 800n)], [true, false]);
});

test("the keeper leaves a sold-out curve alone while selling is paused", async () => {
  const run = async (opened, slot) => {
    const asked = [];
    const curve = curveBytes({ status: OPENING_CROSSED, complete: true, opened });
    const rpc = new Proxy({}, { get: (_, method) => () => ({ send: async () => {
      asked.push(method);
      if (method === "getSlot") return slot;
      if (method === "getProgramAccounts") return [{ pubkey: addr(9), account: { data: [Buffer.from(curve).toString("base64"), "base64"] } }];
      return { value: null };
    } }) });
    const keeper = new Keeper(rpc, {}, { address: addr(8) }, addr(7));
    keeper.steps = new Set(["migrate"]);
    const warn = console.warn;
    console.warn = () => {};
    try { await keeper.tick(); } finally { console.warn = warn; }
    return asked.includes("getAccountInfo");
  };
  assert.equal(await run(500n, 799n), false, "no migrate attempt during the pause");
  assert.equal(await run(500n, 800n), true, "attempted once selling is open");
});
