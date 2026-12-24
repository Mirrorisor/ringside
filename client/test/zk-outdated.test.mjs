// Positions opened under an earlier proof version: the page keeps them apart and offers one thing, the owner's refund.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { zkProgram, marketPda, accountPda, vaultPda, claimPda } from "../dist/zk/program.js";
import * as proofid from "../dist/zk/proofid.js";
import { proofOfIdl, proofOfVkRs } from "../dist/zk/proofid.js";
import * as outdatedMod from "../dist/zk/page/outdated.js";
import { initialState, reduce, outdatedView, listedLife } from "../dist/zk/page/state.js";
import { refundOutdatedPosition } from "../dist/zk/page/outdated.js";
import { COPY } from "../dist/zk/page/copy.js";
import { friendlyError, outdatedCodes } from "../dist/zk/page/errors.js";
import { initialSocial } from "../dist/zk/page/social.js";

const idl = JSON.parse(readFileSync(new URL("../../target/idl/ringside_zk_perps.json", import.meta.url)));
const programId = new PublicKey(idl.address);
const wallet = Keypair.generate().publicKey;
const program = zkProgram({ connection: {}, publicKey: wallet, wallet: { publicKey: wallet } }, programId, idl);

const vkRs = readFileSync(new URL("../../programs/ringside_zk_perps/src/vk.rs", import.meta.url), "utf8");
const current = proofOfIdl(idl);
const KEYS = [...Buffer.from(current.fingerprint, "hex")];

const chain = (o = {}) => ({
  account: "OutA", accountId: 1n, status: "open", collateral: 99_000_000n, openFeePaid: 1_000_000n, entryQ64: 1n << 70n,
  lo: 1n, hi: 2n, rangeExpiry: 90_000, outOfRangeSince: 0n, graceSlots: 300n, closeMarkQ64: 0n, closedTs: 0,
  closeFee: 500_000n, fundingSnapshot: 0n, closeIndex: 0n, maxPayoutMult: 10, forfeitPenaltyBps: 1000, claimWindowSecs: 604_800, settleWindowSecs: 2_592_000, ...o,
});
const memo = { side: 0, N: 297_000_000n, tierIndex: 0, widthBps: 1500 };
const ready = (entries) => {
  let s = reduce(initialState({ ok: true, markets: [{ id: 1, coin: "SOL" }] }), { type: "connected", address: "T" });
  s = reduce(s, { type: "keys-ready" });
  return reduce(s, { type: "scanned", entries });
};
const old = (o, m = memo, refundCheck = "confirmed") => ({ chain: chain(o), memo: m, outdated: true, refundCheck, marketId: 1 });

test("an outdated position is its own list, whether or not its memo opens", () => {
  const s = ready([old(), old({ account: "OutB", accountId: 2n }, null)]);
  assert.deepEqual(s.outdated.map((p) => p.account), ["OutA", "OutB"]);
  assert.deepEqual([s.positions, s.preUpgrade, s.notYours, s.reclaimable], [[], [], [], []], "nothing that refreshes, closes, settles or shares can see it");
});

test("outdated positions follow updates, removal and disconnect", () => {
  let s = ready([old()]);
  s = reduce(s, { type: "account-updated", entry: old({ status: "done" }) });
  assert.equal(s.outdated.length, 1);
  assert.equal(s.outdated[0].chain.status, "done");
  assert.deepEqual(reduce(s, { type: "account-gone", account: "OutA" }).outdated, []);
  assert.deepEqual(reduce(s, { type: "disconnect" }).outdated, []);
});

test("what the owner gets back follows the program: the whole tier before the fill, else the collateral less a recorded penalty", () => {
  const view = (o) => outdatedView(ready([old(o)]), ready([old(o)]).outdated[0]);
  assert.deepEqual([view({ status: "pendingOpen" }).refund, view({ status: "pendingOpen" }).penalty], [100_000_000n, 0n]);
  for (const status of ["open", "pendingClose", "closed"]) assert.deepEqual([view({ status }).refund, view({ status }).penalty], [99_000_000n, 0n], status);
  assert.deepEqual([view({ status: "forfeited" }).refund, view({ status: "forfeited" }).penalty], [89_000_000n, 10_000_000n]);
  assert.equal(view({ status: "forfeited", forfeitPenaltyBps: 20_000 }).refund, 0n, "the penalty is bounded by the collateral");
  assert.equal(view({ status: "done" }).canReclaim, true);
  assert.equal(view({ status: "done" }).canRefund, false);
  assert.equal(view({ status: "open" }).canRefund, true);
  assert.equal(view({ status: "open" }).canReclaim, false);
  const busy = reduce(ready([old()]), { type: "busy", label: "x" });
  assert.equal(outdatedView(busy, busy.outdated[0]).canRefund, false, "one action at a time");
});

const MINT = Keypair.generate().publicKey;
const marketId = 1, accountId = 7n;
const account = accountPda(programId, marketPda(programId, marketId), wallet, accountId);
function deps(over = {}, onChain = {}) {
  const log = [];
  return {
    log,
    d: {
      program, owner: wallet, marketId, account,
      fetchAccount: async () => ({ owner: wallet, accountId: { toString: () => String(accountId) }, proofVersion: current.version, keysFingerprint: Array(8).fill(0), status: { open: {} }, ...onChain }),
      fetchMarket: async () => ({ usdcMint: MINT }),
      simulate: async (ixs) => { log.push(["simulate", ixs]); return { err: null }; },
      send: async (ixs) => { log.push(["send", ixs]); return "sig"; },
      ...over,
    },
  };
}

test("the refund is simulated, then sent, and pays only the connected owner", async () => {
  const { d, log } = deps();
  await refundOutdatedPosition(d);
  assert.deepEqual(log.map((x) => x[0]), ["simulate", "send"]);
  assert.strictEqual(log[0][1], log[1][1], "what was simulated is what is sent");
  const ixs = log[1][1];
  const ix = ixs.find((i) => i.programId.equals(programId));
  assert.equal(program.coder.instruction.decode(ix.data).name, "refundOutdated");
  const names = idl.instructions.find((i) => i.name === "refund_outdated").accounts.map((a) => a.name);
  const key = (n) => ix.keys[names.indexOf(n)].pubkey.toBase58();
  const market = marketPda(programId, marketId);
  const ata = getAssociatedTokenAddressSync(MINT, wallet);
  assert.equal(key("caller"), wallet.toBase58());
  assert.equal(key("account"), account.toBase58());
  assert.equal(key("owner_usdc"), ata.toBase58());
  assert.equal(key("claim"), claimPda(programId, market, wallet).toBase58());
  assert.equal(key("vault"), vaultPda(programId, market).toBase58());
  assert.ok(ixs.every((i) => i.keys.filter((k) => k.isSigner).every((k) => k.pubkey.equals(wallet))), "only the connected wallet signs");
  // The other instruction creates the owner's own token account if it is missing.
  assert.equal(ixs.length, 2);
  assert.equal(ixs[0].keys[1].pubkey.toBase58(), ata.toBase58());
  assert.equal(ixs[0].keys[2].pubkey.toBase58(), wallet.toBase58());
});

test("nothing is sent when the simulation fails", async () => {
  const { d, log } = deps({ simulate: async () => ({ err: { InstructionError: [1, { Custom: 6056 }] } }) });
  await assert.rejects(refundOutdatedPosition(d), (e) => e.message === COPY.versionsDiffer);
  assert.deepEqual(log, []);
});

test("nothing is simulated for another wallet's account, a current or finished position, or an address that does not match", async () => {
  const cases = [
    [{}, { owner: Keypair.generate().publicKey }],
    [{}, { keysFingerprint: KEYS }],
    [{}, { status: { done: {} } }],
    [{ account: Keypair.generate().publicKey }, {}],
  ];
  for (const [over, onChain] of cases) {
    const { d, log } = deps(over, onChain);
    await assert.rejects(refundOutdatedPosition(d), undefined, JSON.stringify([over, onChain]));
    assert.deepEqual(log, []);
  }
});

test("the page: the refund runs only from its button, under the busy flag, and the scan sorts outdated accounts first", () => {
  const main = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  assert.equal([...main.matchAll(/doRefundOutdated\(/g)].length, 2, "the function and one handler");
  assert.match(main, /refundOutdated: \(a: string\) => void doRefundOutdated\(a\)/);
  const a = main.indexOf("async function doRefundOutdated("), body = main.slice(a, main.indexOf("\n}\n", a));
  assert.match(body, /await run\("/, "run() holds the busy flag");
  assert.match(body, /refundOutdatedPosition\(\{ \.\.\.refundProbe\(/);
  assert.match(body, /refundChecks\.forget\(account\)/, "a refused click is asked again");
  const q = main.indexOf("function refundProbe("), probe = main.slice(q, main.indexOf("\n}\n", q));
  assert.match(probe, /simulateTransaction\(/);
  assert.match(probe, /const owner = external!\.owner/);
  const scan = main.slice(main.indexOf("async function scan("), main.indexOf("async function readMarkets("));
  assert.ok(scan.indexOf("proofOutdated(") > 0 && scan.indexOf("outdated: true") < scan.indexOf("findKeySet("), "no memo is needed to refund");
  const view = readFileSync(new URL("../app/private/view.ts", import.meta.url), "utf8");
  assert.match(view, /disabled: !v\.canRefund, onclick: \(\) => hd\.refundOutdated\(p\.account\)/);
  assert.match(scan, /refundChecks\.get\(/, "the program is asked before a refund is offered, through the cache");
  assert.match(main.slice(main.indexOf("function disconnect()")), /refundChecks\.clear\(\)/);
  const close = main.slice(main.indexOf("async function doClose("), main.indexOf("async function doSettle("));
  assert.match(close, /state\.outdated/);
  assert.match(close, /state\.closable/);
});

test("the copy is plain and a refused instruction on an outdated position says what to do", () => {
  assert.match(COPY.outdatedBody, /collateral/);
  assert.match(COPY.outdatedBody, /no profit or loss/);
  const codes = outdatedCodes(idl);
  assert.deepEqual(codes, [6055]);
  assert.equal(friendlyError("custom program error: 0x17a7", [], [], [], codes), COPY.proofOutdated);
  assert.equal(friendlyError("Error Code: ProofOutdated", [], [], [], codes), COPY.proofOutdated);
});

// ---- the IDL names the same proofs as vk.rs ---------------------------------------------------------------------------------------
test("the committed IDL's PROOF_VERSION and KEYS_FINGERPRINT are vk.rs's", () => {
  assert.ok(proofOfVkRs(vkRs), "vk.rs names both");
  assert.deepEqual(current, proofOfVkRs(vkRs), "regenerate and commit target/idl");
});

test("a stale IDL is named with the command that regenerates it, and the pilot build asks", () => {
  assert.equal(proofid.idlProblem(idl, vkRs), null);
  const bumped = vkRs.replace(/(PROOF_VERSION: u8 = )(\d+)/, (_, a, v) => a + (Number(v) + 1));
  for (const [i, v] of [[idl, bumped], [{}, vkRs], [idl, ""]]) assert.match(proofid.idlProblem(i, v), /anchor idl build -p ringside_zk_perps/);
  const config = readFileSync(new URL("../vite.config.ts", import.meta.url), "utf8");
  const start = config.slice(config.indexOf("async buildStart()"), config.indexOf("const inputs ="));
  assert.ok(start.indexOf("idlProblem(") > start.indexOf("if (!pilotOn()) return;"), "only the pilot build, before anything excuses it");
});

// ---- only the program confirms that a position is outdated ------------------------------------------------------------------------
const sim = (err, logs = []) => ({ simulate: async () => ({ err, logs }) });
const NOT_OUTDATED = sim({ InstructionError: [1, { Custom: 6056 }] }, ["Program log: AnchorError occurred. Error Code: ProofNotOutdated. Error Number: 6056."]);
const NO_SOL = [
  sim("AccountNotFound"), sim("InsufficientFundsForFee"), sim({ InsufficientFundsForRent: { account_index: 0 } }),
  sim({ InstructionError: [0, { Custom: 1 }] }, ["Transfer: insufficient lamports 5, need 2039280"]),
];
const OTHER = [
  sim("BlockhashNotFound"), sim({ InstructionError: [1, { Custom: 6010 }] }),
  { simulate: async () => { throw new Error("network"); } }, { fetchMarket: async () => { throw new Error("network"); } }, { fetchAccount: async () => { throw new Error("network"); } },
];

test("the check is confirmed only by a simulated refund that succeeds; the failures are told apart", async () => {
  const check = async (over, onChain) => { const { d, log } = deps(over, onChain); const r = await outdatedMod.checkRefund(d); assert.ok(log.every((x) => x[0] !== "send"), "a check never sends"); return r; };
  assert.equal(await check({}), "confirmed");
  assert.equal(await check(NOT_OUTDATED), "current");
  assert.equal(await check(sim({ InstructionError: [1, { Custom: 6056 }] })), "current", "by number too");
  assert.equal(await check({}, { keysFingerprint: KEYS }), "current");
  for (const x of NO_SOL) assert.equal(await check(x), "noSol");
  for (const x of OTHER) assert.equal(await check(x), "unknown");
});

test("a failed refund says which of the three it was", async () => {
  for (const [over, message] of [[NOT_OUTDATED, COPY.versionsDiffer], [NO_SOL[1], COPY.outdatedNoSol], [OTHER[1], COPY.outdatedRefused]]) {
    const { d, log } = deps(over);
    await assert.rejects(refundOutdatedPosition(d), (e) => e.message === message);
    assert.deepEqual(log, []);
  }
  assert.equal(new Set([COPY.versionsDiffer, COPY.outdatedNoSol, COPY.outdatedRefused]).size, 3);
  assert.match(COPY.outdatedNoSol, /SOL/);
  assert.match(COPY.versionsDiffer, /different versions.*Reload/);
});

test("the check is asked once per account, and again after a while only if it did not confirm", async () => {
  let t = 0, calls = 0, answer = "unknown";
  const checks = outdatedMod.refundChecks({ retryMs: 60_000, now: () => t, check: async () => { calls++; return answer; } });
  const get = (a = "A") => checks.get(a, {});
  assert.deepEqual([await get(), await get(), calls], ["unknown", "unknown", 1]);
  t = 60_000; answer = "confirmed";
  assert.deepEqual([await get(), calls], ["confirmed", 2]);
  t = 10_000_000; answer = "current";
  assert.deepEqual([await get(), calls], ["confirmed", 2]);
  assert.deepEqual([await get("B"), calls], ["current", 3]);
  checks.forget("A");
  assert.deepEqual([await get(), calls], ["current", 4]);
  checks.clear();
  await get("B");
  assert.equal(calls, 5);
});

test("an answer kept for an account address is not used for a later account at it", async () => {
  let calls = 0, answer = "confirmed";
  const checks = outdatedMod.refundChecks({ check: async () => { calls++; return answer; } });
  assert.equal(await checks.get("A", {}, 5n), "confirmed");
  answer = "current";
  assert.deepEqual([await checks.get("A", {}, 5n), calls], ["confirmed", 1]);
  assert.deepEqual([await checks.get("A", {}, 9n), calls], ["current", 2]);
});

test("an unconfirmed position offers no refund, only the close that needs no proof", () => {
  for (const check of ["current", "unknown", "noSol"]) {
    const s = ready([old({}, null, check)]);
    const v = outdatedView(s, s.outdated[0]);
    assert.deepEqual([v.canRefund, v.canClose, s.positions.length], [false, true, 0], check);
    for (const status of ["pendingOpen", "pendingClose", "closed", "forfeited"]) {
      const x = ready([old({ status }, null, check)]);
      assert.deepEqual([outdatedView(x, x.outdated[0]).canRefund, outdatedView(x, x.outdated[0]).canClose], [false, false], status);
    }
  }
  const s = ready([old()]);
  assert.equal(outdatedView(s, s.outdated[0]).canClose, false, "a confirmed one is refunded");
  const bare = ready([{ chain: chain(), memo: null, outdated: true, marketId: 1 }]);
  assert.equal(outdatedView(bare, bare.outdated[0]).canRefund, false, "not asked yet is not confirmed");
});

// ---- the copy says what a refund leaves behind ------------------------------------------------------------------------------------
test("the refund copy names the unpaid profit, the kept open fee and the recorded penalty, per status", () => {
  assert.match(COPY.outdatedBody, /profit you had not settled is not paid/);
  assert.match(COPY.outdatedBody, /open fee is not returned/);
  assert.match(COPY.outdatedNote.pendingOpen, /open fee included/);
  for (const k of ["open", "pendingClose"]) assert.match(COPY.outdatedNote[k], /open fee is not returned.*no profit/i, k);
  assert.match(COPY.outdatedNote.closed, /profit.*not paid/i);
  assert.match(COPY.outdatedNote.forfeited, /penalty/);
});

// ---- a memo this sign-in cannot open ----------------------------------------------------------------------------------------------
test("an open position this sign-in cannot open can still be closed", () => {
  const e = (o) => ({ chain: chain(o), memo: null, marketId: 1 });
  let s = ready([e(), e({ account: "P", accountId: 2n, status: "pendingOpen" }), e({ account: "D", accountId: 3n, status: "done" })]);
  assert.deepEqual(s.closable, [{ account: "OutA", marketId: 1 }]);
  s = reduce(s, { type: "account-updated", entry: e({ status: "closed" }) });
  assert.deepEqual(s.closable, []);
  s = reduce(ready([e()]), { type: "account-gone", account: "OutA" });
  assert.deepEqual(s.closable, []);
  assert.match(COPY.notYours, /damaged/);
  assert.match(COPY.notYoursClose, /only this wallet's signature/);
  // A close or a reclaim names the creation slot of the account the page listed, not of whatever is at the address by then.
  const listed = ready([e({ createdSlot: 40n }), e({ account: "D", accountId: 3n, status: "done", createdSlot: 41n }), old({ account: "OutB", accountId: 2n, createdSlot: 42n })]);
  assert.deepEqual(["OutA", "D", "OutB", "none"].map((a) => listedLife(listed, a)), [40n, 41n, 42n, undefined]);
  const main = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  for (const call of ["requestCloseIx(", "closeAccountIx("]) assert.match(main, new RegExp(`${call.replace("(", "\\(")}[^\n]*accountCreatedSlot: life`), call);
  assert.match(COPY.notYoursCloseWarning, /collected/);
});

// ---- what the page draws ----------------------------------------------------------------------------------------------------------
async function drawPositions(state, ...later) {
  const { build } = await import("esbuild");
  // Bundled beside dist/ so that the packages the sources import resolve as they do for the rest of the tests.
  const file = new URL("../dist/_test-view.mjs", import.meta.url);
  await build({ entryPoints: [fileURLToPath(new URL("../app/private/view.ts", import.meta.url))], outfile: fileURLToPath(file), bundle: true, format: "esm", platform: "node", packages: "external", logLevel: "silent" });
  const { mount } = await import(file.href);
  class El {
    constructor(tag) { this.tag = tag; this.kids = []; this.attrs = {}; this.on = {}; this.style = {}; }
    get tagName() { return this.tag.toUpperCase(); }
    setAttribute(k, v) { this.attrs[k] = v; }
    addEventListener(k, f) { this.on[k] = f; }
    append(...c) { this.kids.push(...c); }
    appendChild(c) { this.kids.push(c); return c; }
    replaceChildren(...c) { this.kids = c; }
    querySelector(q) { return this.kids.find((k) => k.attrs?.id === q.slice(1) || k.id === q.slice(1)) ?? null; }
    contains(e) { return this.kids.includes(e) || this.kids.some((k) => typeof k !== "string" && k.contains(e)); }
    get textContent() { return this.kids.map((k) => (typeof k === "string" ? k : k.textContent)).join(" "); }
    all(tag) { return [...(this.tag === tag ? [this] : []), ...this.kids.flatMap((k) => (typeof k === "string" ? [] : k.all(tag)))]; }
  }
  globalThis.Node = El;
  globalThis.document = { createElement: (t) => new El(t), getElementById: () => null, activeElement: null };
  const root = new El("main");
  const calls = [];
  const hd = new Proxy({}, { get: (_, name) => (...args) => calls.push([name, ...args]) });
  try {
    const render = mount(root);
    const draw = (s) => render(s, hd, "", { enabled: false, state: initialSocial(), coin: null }, { enabled: false });
    draw(state);
    // Each later state is drawn with focus still on the first positions button, as it is after a tap.
    for (const s of later) {
      globalThis.document.activeElement = root.kids.find((k) => k.id === "positions" || k.attrs.id === "positions").all("button")[0];
      draw(s);
    }
  } finally { delete globalThis.Node; delete globalThis.document; }
  const box = root.kids.find((k) => k.id === "positions" || k.attrs.id === "positions");
  const buttons = box.all("button");
  return { text: box.textContent, labels: buttons.map((b) => b.textContent), click: (label) => { buttons.find((b) => b.textContent.startsWith(label)).on.click(); return calls; } };
}

test("the page draws the refund only for a confirmed position, and otherwise says to reload and keeps the close button", async () => {
  const yes = await drawPositions(ready([old()]));
  assert.deepEqual(yes.labels, [COPY.outdatedRefund]);
  assert.ok(yes.text.includes(COPY.outdatedBody) && yes.text.includes(COPY.outdatedNote.open));
  for (const check of ["current", "unknown", "noSol"]) {
    const v = await drawPositions(ready([old({}, null, check)]));
    assert.ok(v.text.includes(COPY.versionsDiffer), check);
    assert.ok(!v.text.includes(COPY.outdatedBody) && !v.text.includes(COPY.outdatedTitle) && !/refund only/i.test(v.text), check);
    assert.equal(v.text.includes(COPY.outdatedNoSol), check === "noSol", check);
    assert.deepEqual(v.labels, ["Close…"], check);
    assert.deepEqual(v.click("Close"), [["askConfirm", "close", "OutA"]]);
    const asked = await drawPositions(reduce(ready([old({}, null, check)]), { type: "ask-confirm", kind: "close", account: "OutA" }));
    assert.deepEqual(asked.click(COPY.closeConfirmYes), [["close", "OutA"]]);
  }
});

test("the page draws a close button, behind a confirmation, for an open position it cannot open", async () => {
  const s = ready([{ chain: chain(), memo: null, marketId: 1 }]);
  const v = await drawPositions(s);
  assert.ok(v.text.includes(COPY.notYours) && v.text.includes(COPY.notYoursClose));
  assert.equal(v.click("Close")[0][0], "askConfirm");
  const asked = await drawPositions(reduce(s, { type: "ask-confirm", kind: "close", account: "OutA" }));
  assert.ok(asked.text.includes(COPY.notYoursCloseWarning));
  assert.deepEqual(asked.click(COPY.closeConfirmYes), [["close", "OutA"]]);
});

test("the page redraws the positions after the user's own action, though the tapped button keeps focus", async () => {
  const before = ready([old()]);
  const busy = reduce(before, { type: "busy", label: "x" });
  const after = { ...ready([old({ status: "done" })]), busy: null };
  const v = await drawPositions(before, busy, after);
  assert.ok(!v.labels.includes(COPY.outdatedRefund), v.labels.join(", "));
});

test("the page leaves the positions alone on a poll while one of their buttons has focus", async () => {
  const v = await drawPositions(ready([old()]), ready([old({ status: "done" })]));
  assert.deepEqual(v.labels, [COPY.outdatedRefund]);
});
