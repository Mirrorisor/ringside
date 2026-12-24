import { readFileSync } from "node:fs";
// Positions opened before the proof upgrade, and proving files that do not match the page's build.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PublicKey } from "@solana/web3.js";
import { deriveKeys } from "../dist/zk/keys.js";
import { newOpening } from "../dist/zk/opening.js";
import { classifyOpening, legacyCommitment, legacyMasterSecret } from "../dist/zk/legacy.js";
import { initialState, reduce, preUpgradeView } from "../dist/zk/page/state.js";
import { COPY } from "../dist/zk/page/copy.js";
import { fetchProvingFile, StalePageError } from "../dist/zk/page/provingfiles.js";
import { friendlyError, proofRefusedCodes } from "../dist/zk/page/errors.js";
import { provingHashes } from "../scripts/zk-proving-hashes.mjs";

const hex = (x) => Uint8Array.from(Buffer.from(x.toString(16).padStart(64, "0"), "hex"));
// Known answer: made with the client code of b3b3442 (the last BN254 build) for signature 64 x 0x07, account 32 x 0x09, short, N = 297 USDC.
const SIG = new Uint8Array(64).fill(7);
const ACCOUNT = new PublicKey(new Uint8Array(32).fill(9));
const OLD = Uint8Array.from(Buffer.from("00ee7ac1ba61c0961f9546796d2d2fb1650a1c47cc74829dd48452fac5a1e42b", "hex"));
const MEMO = { side: 1, N: 297_000_000n, tierIndex: 0, widthBps: 1500 };
const keysOf = async (sig) => ({ ...(await deriveKeys(sig)), legacyMasterSecret: legacyMasterSecret(sig) });

test("the old commitment is recomputed exactly as the pre-upgrade client made it", async () => {
  assert.equal(legacyMasterSecret(SIG), 3071150511098188156461308738876477254322980549531698983864694733416097747320n);
  assert.deepEqual(hex(await legacyCommitment(legacyMasterSecret(SIG), ACCOUNT, MEMO.side, MEMO.N)), OLD);
});

test("an opening is current, pre-upgrade or foreign", async () => {
  const keys = await keysOf(SIG);
  const o = await newOpening(keys, ACCOUNT, MEMO);
  const now = hex(o.commitment);
  const classify = (k, memo, stored, bytes = o.memo) => classifyOpening(k, ACCOUNT, memo, bytes, stored);
  assert.equal(await classify(keys, MEMO, now), "current");
  assert.equal(await classify(keys, MEMO, OLD), "preUpgrade");
  assert.equal(await classify(await keysOf(new Uint8Array(64).fill(8)), MEMO, OLD), "foreign", "another sign-in");
  assert.equal(await classify(keys, { ...MEMO, side: 0 }, OLD), "foreign", "a memo that disagrees with the commitment");
  assert.equal(await classify(keys, MEMO, new Uint8Array(32)), "foreign");
  assert.equal(await classify(keys, MEMO, now, (await newOpening(keys, ACCOUNT, MEMO)).memo), "foreign", "the salt is this memo's");
});

const chain = (o = {}) => ({
  account: "OldA", accountId: 1n, status: "open", collateral: 99_000_000n, openFeePaid: 1_000_000n, entryQ64: 1n << 70n,
  lo: 1n, hi: 2n, rangeExpiry: 90_000, outOfRangeSince: 0n, graceSlots: 300n, closeMarkQ64: 0n, closedTs: 0,
  closeFee: 500_000n, fundingSnapshot: 0n, closeIndex: 0n, maxPayoutMult: 10, forfeitPenaltyBps: 1000, claimWindowSecs: 604_800, settleWindowSecs: 2_592_000, ...o,
});
const ready = (entries) => {
  let s = reduce(initialState({ ok: true, markets: [{ id: 1, coin: "SOL" }] }), { type: "connected", address: "T" });
  s = reduce(s, { type: "keys-ready" });
  return reduce({ ...s, now: 10_000 }, { type: "scanned", entries });
};
const old = (o) => ({ chain: chain(o), memo: MEMO, preUpgrade: true, marketId: 1 });

test("a pre-upgrade position is its own state: not a live position, not 'not yours'", () => {
  const s = ready([old(), { chain: chain({ account: "Foreign" }), memo: null }]);
  assert.deepEqual(s.preUpgrade.map((p) => p.account), ["OldA"]);
  assert.deepEqual(s.positions, [], "nothing that refreshes, closes, settles or shares can see it");
  assert.deepEqual(s.notYours, ["Foreign"], "a stranger's position is shown as before");
});

test("pre-upgrade positions follow updates and removal", () => {
  let s = ready([old()]);
  s = reduce(s, { type: "account-updated", entry: old({ status: "done" }) });
  assert.equal(s.preUpgrade.length, 1);
  assert.equal(s.preUpgrade[0].chain.status, "done");
  s = reduce(s, { type: "account-gone", account: "OldA" });
  assert.deepEqual(s.preUpgrade, []);
  assert.deepEqual(reduce(ready([old()]), { type: "disconnect" }).preUpgrade, []);
});

test("each status has its deadline and advice; only Done can be reclaimed", () => {
  const view = (o) => { const s = ready([old(o)]); return preUpgradeView(s, s.preUpgrade[0]); };
  assert.equal(view({ status: "open" }).secsLeft, 80_000, "range expiry");
  assert.equal(view({ status: "pendingClose" }).secsLeft, 80_000);
  assert.equal(view({ status: "closed", closedTs: 9_000 }).secsLeft, 2_592_000 - 1_000);
  assert.equal(view({ status: "forfeited", closedTs: 9_000 }).secsLeft, 604_800 - 1_000);
  assert.equal(view({ status: "pendingOpen" }).secsLeft, null);
  assert.equal(view({ status: "done" }).secsLeft, null);
  for (const status of ["pendingOpen", "open", "pendingClose", "closed", "forfeited", "done"]) {
    const v = view({ status });
    assert.equal(v.canReclaim, status === "done", status);
    assert.equal(v.advice, COPY.preUpgradeAdvice[status], status);
  }
  assert.match(COPY.preUpgradeTitle, /before the proof upgrade/i);
  assert.match(COPY.preUpgradeBody, /can't manage/i);
});

const sha = (b) => createHash("sha256").update(b).digest("hex");
const res = (body, ok = true) => async () => ({ ok, arrayBuffer: async () => Uint8Array.from(body).buffer });

test("a proving file is used only when it is the one this page was built with", async () => {
  const want = [1, 2, 3], hashes = { "open.wasm": sha(Uint8Array.from(want)) };
  const calls = [];
  const good = await fetchProvingFile("open.wasm", hashes, async (url, init) => { calls.push([url, init]); return res(want)(); });
  assert.deepEqual([...good], want);
  assert.equal(calls[0][0], `./zk/open.wasm?v=${hashes["open.wasm"].slice(0, 16)}`);
  assert.equal(calls[0][1].cache, "no-cache");
  for (const [why, f, h] of [["other bytes", res([9]), hashes], ["missing on server", res([], false), hashes], ["unknown to this build", res(want), {}]]) {
    await assert.rejects(fetchProvingFile("open.wasm", h, f), (e) => e instanceof StalePageError && e.message === COPY.reloadPage, why);
  }
  assert.match(COPY.reloadPage, /reload/i);
});

test("the build records a hash for each proving file that is there", () => {
  const dir = mkdtempSync(join(tmpdir(), "pf-"));
  writeFileSync(join(dir, "open.wasm"), "abc");
  writeFileSync(join(dir, "notes.txt"), "x");
  assert.deepEqual(provingHashes(dir), { "open.wasm": sha("abc") });
  assert.deepEqual(provingHashes(join(dir, "none")), {});
});

test("a refused proof tells an old tab to reload", () => {
  const idl = { errors: [{ code: 6004, name: "BadProof" }, { code: 6005, name: "BadBand" }] };
  const codes = proofRefusedCodes(idl);
  assert.deepEqual(codes, [6004]);
  assert.equal(friendlyError("custom program error: 0x1774", [6005], [], codes), COPY.proofRefused);
  assert.equal(friendlyError("Error Code: BadProof", [], [], codes), COPY.proofRefused);
  assert.equal(friendlyError("something else", [], [], codes), "something else");
});

// ---- the real view, on a minimal DOM ----
class El {
  constructor(tag) { this.tag = tag; this.kids = []; this.style = {}; this.attrs = {}; this.on = {}; }
  set id(v) { this.attrs.id = v; } get id() { return this.attrs.id; }
  set className(v) { this.attrs.class = v; }
  setAttribute(k, v) { this.attrs[k] = v; }
  addEventListener(k, f) { this.on[k] = f; }
  append(...k) { this.kids.push(...k); }
  appendChild(k) { this.kids.push(k); return k; }
  replaceChildren(...k) { this.kids = [...k]; }
  contains() { return false; }
  querySelector(q) { return this.all().find((e) => `#${e.attrs.id}` === q) ?? null; }
  all() { return this.kids.flatMap((k) => (k instanceof El ? [k, ...k.all()] : [])); }
  get textContent() { return this.kids.map((k) => (k instanceof El ? k.textContent : k)).join(" "); }
}

test("the page shows the state with status and deadline, and Reclaim only when Done", async () => {
  globalThis.Node = El;
  globalThis.document = { createElement: (t) => new El(t), getElementById: () => null, activeElement: null };
  const { tsImport } = await import("tsx/esm/api");
  const { mount } = await tsImport("../app/private/view.ts", import.meta.url);
  const reclaimed = [];
  const hd = new Proxy({}, { get: (_, k) => (k === "reclaim" ? (a) => reclaimed.push(a) : () => {}) });
  const soc = { enabled: false, coin: null, state: { confirm: null, shareAsk: null, revealed: [], busy: null, given: [], feed: null, session: "none", received: [] } };
  const fc = { enabled: false, remaining: null, busy: false, notice: null, error: null };
  const draw = (o) => {
    const root = new El("div");
    mount(root)(ready([old(o)]), hd, "", soc, fc);
    const box = root.querySelector("#positions");
    return { box, text: box.textContent, buttons: box.all().filter((e) => e.tag === "button") };
  };
  const open = draw({ status: "open" });
  assert.ok(open.text.includes(COPY.preUpgradeTitle) && open.text.includes(COPY.preUpgradeAdvice.open), open.text);
  assert.match(open.text, /Range expires in\s+22h 13m/);
  assert.doesNotMatch(open.text, /can't open/);
  assert.deepEqual(open.buttons, [], "no refresh, close, settle, share or publish");
  const closed = draw({ status: "closed", closedTs: 10_000 });
  assert.match(closed.text, /Settle window ends in\s+30d 0h/);
  assert.deepEqual(closed.buttons, []);
  const done = draw({ status: "done" });
  assert.equal(done.buttons.length, 1);
  done.buttons[0].on.click();
  assert.deepEqual(reclaimed, ["OldA"]);
});

test("the link to the old page is drawn only by a build that asks for it, before anything needs a wallet", async () => {
  globalThis.Node = El;
  globalThis.document = { createElement: (t) => new El(t), getElementById: () => null, activeElement: null };
  const { tsImport } = await import("tsx/esm/api");
  const { mount } = await tsImport("../app/private/view.ts", import.meta.url);
  const hd = new Proxy({}, { get: () => () => {} });
  const soc = { enabled: false, coin: null, state: { confirm: null, shareAsk: null, revealed: [], busy: null, given: [], feed: null, session: "none", received: [] } };
  const links = (...options) => {
    const root = new El("div");
    mount(root, ...options)({ ...ready([]), step: "disconnected", address: null }, hd, "", soc, { enabled: false, remaining: null, busy: false, notice: null, error: null });
    return root.all().filter((e) => e.tag === "a").map((e) => [e.attrs.href, e.textContent]);
  };
  assert.deepEqual(links(), []);
  assert.deepEqual(links(false, false), []);
  assert.deepEqual(links(false, true), [["/private-old/", "Opened a position before the restart? Use the old page"]]);
  const main = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  assert.match(main, /const oldPageLink = \(\(import\.meta\.env\.VITE_ZK_OLD_PAGE \?\? ""\) as string\)\.trim\(\) === "1";/, "off unless the build says so");
  assert.match(main, /mount\(document\.getElementById\("app"\)!, watchtowerConfigured, oldPageLink\)/);
});

test("a position this sign-in can't open is not called someone else's, and a finished one can be reclaimed", async () => {
  const entries = (o) => [{ chain: chain({ account: "Closed111111111", status: "closed" }), memo: null, marketId: 1 }, { chain: chain({ account: "Done2222222222", status: "done", ...o }), memo: null, marketId: 1 }];
  let s = ready(entries());
  assert.deepEqual(s.reclaimable, [{ account: "Done2222222222", marketId: 1 }]);
  assert.equal(s.notYours.length, 2);
  assert.deepEqual(reduce(s, { type: "account-gone", account: "Done2222222222" }).reclaimable, []);
  assert.deepEqual(reduce(s, { type: "disconnect" }).reclaimable, []);

  const { tsImport } = await import("tsx/esm/api");
  const { mount } = await tsImport("../app/private/view.ts", import.meta.url);
  const reclaimed = [];
  const hd = new Proxy({}, { get: (_, k) => (k === "reclaim" ? (a) => reclaimed.push(a) : () => {}) });
  const soc = { enabled: false, coin: null, state: { confirm: null, shareAsk: null, revealed: [], busy: null, given: [], feed: null, session: "none", received: [] } };
  const root = new El("div");
  mount(root)(s, hd, "", soc, { enabled: false, remaining: null, busy: false, notice: null, error: null });
  const box = root.querySelector("#positions");
  assert.ok(box.textContent.includes(COPY.notYours));
  assert.doesNotMatch(box.textContent, /not yours|No positions on this wallet/);
  const buttons = box.all().filter((e) => e.tag === "button");
  assert.equal(buttons.length, 1, "only the finished one");
  buttons[0].on.click();
  assert.deepEqual(reclaimed, ["Done2222222222"]);
});
