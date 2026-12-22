// What the watchtower does when its own view of the chain may be wrong, and its limits under load (docs/watchtower.md sections 8 to 10).
// Modules are imported as namespaces so that each test fails on its own.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import * as ladderMod from "../dist/zk/ladder.js";
import * as storeMod from "../dist/zk/watchtower-store.js";
import * as api from "../dist/zk/watchtower-api.js";
import * as service from "../dist/zk/watchtower-service.js";
import * as chainMod from "../dist/zk/watchtower-chain.js";
import * as live from "../dist/zk/watchtower-live.js";
import * as planner from "../dist/zk/watchtower.js";
import * as builder from "../dist/zk/ladder-builder.js";
import * as logMod from "../dist/zk/watchtower-log.js";
import { commitment } from "../dist/zk/commit.js";
import { sealMemo } from "../dist/zk/memo.js";
import { positionOpening } from "../dist/zk/opening.js";
import { deriveKeys } from "../dist/zk/keys.js";
import { rangeAround } from "../dist/zk/math.js";

const { ladderCentres, maxStepBps, encodeLadder, ladderHash, uploadMessage, deleteMessage, MAX_DEPTH, MAX_RANGES, MAX_LADDER_BYTES } = ladderMod;

const root = (p) => fileURLToPath(new URL(`../../${p}`, import.meta.url));
const Q64 = 1n << 64n;
const NOW = 1_800_000_000;
const key = (n) => new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + n) & 0xff));
const PROGRAM = key(1), MARKET = key(2), WT = key(5);
const MAX_RATE = 100_000_000n;
const FMAX = planner.fmaxFor(MAX_RATE, 86_400) + planner.fmaxFor(MAX_RATE, 120);
const CM = Uint8Array.from({ length: 32 }, (_, i) => 200 - i);
const PROOF = { version: 1, fingerprint: "0102030405060708" };
const ownerOf = (n) => Keypair.fromSeed(new Uint8Array(32).fill(n));
const ownerKp = ownerOf(7);
const ACCOUNT = key(3);

const tmp = () => mkdtempSync(join(tmpdir(), "wt-safe-"));
const junk = (seed = 0) => ({ a: new Uint8Array(48).fill(seed + 1), b: new Uint8Array(96).fill(seed + 2), c: new Uint8Array(48).fill(seed + 3) });

function ladder({ account = ACCOUNT, owner = ownerKp.publicKey, depth = 2, widthBps = 2500, bandBps = 1000, ...over } = {}) {
  const stepBps = maxStepBps(widthBps);
  const n = ladderCentres(Q64, widthBps, stepBps, bandBps).length;
  return {
    version: 2, kind: 0, cluster: "devnet", programId: PROGRAM, market: MARKET, account, owner, watchtower: WT, commitment: CM, paramsVersion: 1,
    widthBps, stepBps, bandBps, depth, firstSeq: 1n, anchor: Q64, iProof: 0n, fmax: FMAX,
    proofs: Array.from({ length: depth }, (_, s) => Array.from({ length: n }, (_, r) => junk((s * 50 + r) % 200))),
    ...over,
  };
}
const account = (address = ACCOUNT, over = {}) => ({
  address, owner: ownerKp.publicKey, market: MARKET, accountId: 7n, status: "Open", seq: 1n, commitment: Uint8Array.from(CM), paramsVersion: 1,
  rangeWidthsBps: [1500, 2500, 4000], ...rangeAround(Q64, 2500), rangeExpiry: NOW + 600, outOfRangeSince: 0, rangeLifetimeSecs: 86_400,
  refreshSlackSecs: 120, collateral: 1n, entryQ64: Q64, fundingSnapshot: 0n, maintBps: 1000, proofVersion: 1,
  keysFingerprint: [1, 2, 3, 4, 5, 6, 7, 8], ...over,
});
const market = (over = {}) => ({ address: MARKET, id: 1, mark: Q64, ratePerHour: 0n, maxRatePerHour: MAX_RATE, fundingIndex: 0n, lastFundingTs: NOW - 5, ...over });
const entry = () => ({ refresher: WT, commitment: Uint8Array.from(CM) });
const healthy = (a = ACCOUNT, over = {}) => ({ account: account(a, over), entry: entry(), market: market() });
const missing = () => ({ entry: null, market: market() });

const sign = (msg, kp = ownerKp) => Buffer.from(ed25519.sign(msg, kp.secretKey.subarray(0, 32))).toString("base64");
const upload = (l, issued = NOW, kp = ownerKp) => {
  const enc = encodeLadder(l);
  return { enc, issued, sig: sign(uploadMessage(l, ladderHash(enc), issued), kp) };
};
const delSig = (a, issued = NOW, kp = ownerKp) => sign(deleteMessage({ cluster: "devnet", programId: PROGRAM, watchtower: WT, account: a }, issued), kp);
const deps = (over = {}) => ({
  config: { cluster: "devnet", programId: PROGRAM, watchtower: WT, proof: PROOF, ...(over.config ?? {}) },
  store: over.store ?? new storeMod.MemoryLadderStore(),
  chain: { load: over.load ?? (async (a) => ({ ...healthy(a), slot: 1000 })) },
  verify: over.verify ?? (async () => true),
  now: () => NOW,
  ...(over.live ? { live: over.live } : {}),
});
const put = (d, u) => api.checkUpload(u.enc, u.issued, u.sig, d);

/** A pass over `store` in which `state(account)` is what the chain read says, at context slot `slot`. */
function passer(store, extra = {}) {
  const w = { state: (a) => healthy(a), slot: 1000, sent: [], notices: [], logs: [] };
  const told = new Set();
  const d = {
    store, watchtower: WT, proof: PROOF, backoff: new planner.RefreshBackoff(), refreshLog: new logMod.RefreshLog(),
    read: async (wanted) => ({ slot: w.slot, now: NOW, states: new Map(wanted.map((x) => [x.account.toBase58(), { slot: w.slot, ...w.state(x.account) }])) }),
    send: async (a) => { w.sent.push(a); return "sig"; },
    notify: (n) => w.notices.push(n),
    log: (m) => w.logs.push(m),
    ...extra,
  };
  w.deps = d;
  w.pass = () => service.runWatchPass(d, told);
  /** `n` passes, each `step` slots after the last. */
  w.passes = async (n, step = 100) => { let r; for (let i = 0; i < n; i++) { r = await w.pass(); w.slot += step; } return r; };
  return w;
}
const storedDir = (accounts, { slot } = {}) => {
  const dir = tmp();
  const store = new storeMod.LadderDir(dir);
  for (const a of accounts) store.put(encodeLadder(ladder({ account: a })), NOW - 100, slot);
  return { dir, store };
};
const files = (dir) => readdirSync(dir).filter((f) => !f.startsWith("."));

// ---- H-1: the live program's proof marker --------------------------------------------------------------------------------------------

const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const PDATA = PublicKey.findProgramAddressSync([PROGRAM.toBuffer()], LOADER)[0];
const marker = (version, fp) => Buffer.concat([Buffer.from("ringside-zk-proof-marker"), Buffer.from([version, ...Buffer.from(fp, "hex")])]);
function fakeChain() {
  const c = { slot: 5, mark: marker(1, PROOF.fingerprint), programOwner: LOADER, dataOwner: LOADER, pointer: PDATA, down: false, reads: 0 };
  c.getAccountInfo = async (k, cfg) => {
    if (c.down) throw new Error("fetch failed");
    if (k.equals(PROGRAM)) { const d = Buffer.alloc(36); d.writeUInt32LE(2, 0); c.pointer.toBuffer().copy(d, 4); return { owner: c.programOwner, executable: true, data: d }; }
    if (!k.equals(c.pointer)) return null;
    const head = Buffer.alloc(45); head.writeUInt32LE(3, 0); head.writeBigUInt64LE(BigInt(c.slot), 4);
    const full = Buffer.concat([head, Buffer.from("\x7fELF...."), c.mark, Buffer.alloc(64)]);
    const s = (typeof cfg === "object" && cfg?.dataSlice) || undefined;
    if (!s) c.reads++;
    return { owner: c.dataOwner, executable: false, data: s ? full.subarray(s.offset, s.offset + s.length) : full };
  };
  return c;
}
const gate = (c) => new live.LiveProof(c, PROGRAM, PROOF);

test("H-1: the live marker matches, and a program upgrade is seen on the next check", async () => {
  const c = fakeChain(), g = gate(c);
  assert.equal((await g.check()).status, "match");
  assert.equal(g.halted, false);
  await g.check();
  assert.equal(c.reads, 1, "the program data is not read whole again while its deploy slot stands");
  c.slot = 6; c.mark = marker(2, "1111111111111111");
  assert.equal((await g.check()).status, "mismatch");
  assert.equal(g.halted, true);
});

test("H-1: an unreadable marker, another owner or another program data address is not a match", async () => {
  for (const [name, break_] of [
    ["rpc down", (c) => { c.down = true; }], ["no marker", (c) => { c.mark = Buffer.alloc(33); }], ["program owner", (c) => { c.programOwner = key(9); }],
    ["data owner", (c) => { c.dataOwner = key(9); }], ["data address", (c) => { c.pointer = key(9); }],
  ]) {
    const c = fakeChain();
    break_(c);
    const g = gate(c);
    assert.equal((await g.check()).status, "unreadable", name);
  }
});

const off = { halted: true, check: async () => ({ status: "mismatch" }) };

test("H-1: while the program does not match, a pass sends nothing and deletes nothing, and a matched pass refreshes it", async () => {
  const { dir, store } = storedDir([ACCOUNT]);
  try {
    const g = { ok: false, get halted() { return !g.ok; }, check: async () => ({ status: g.ok ? "match" : "mismatch" }) };
    const w = passer(store, { live: g });
    w.state = (a) => healthy(a, { keysFingerprint: new Array(8).fill(9) });
    const r = await w.passes(8);
    assert.equal(w.sent.length, 0);
    assert.equal(store.size(), 1);
    assert.ok(r.halted);
    const c = service.operatorConditions(r, { backoff: w.deps.backoff, covered: [], nowMs: 0, events: new Map() });
    assert.ok(c.some((x) => x.key === "program-proof" && x.active));
    g.ok = true;
    w.state = (a) => healthy(a);
    await w.pass();
    assert.equal(w.sent.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("H-1: the marker is read again before a position is treated as outdated", async () => {
  const { dir, store } = storedDir([ACCOUNT]);
  try {
    let checks = 0; // matched at the start of each pass, not when it looks again
    const g = { halted: false, check: async () => ({ status: ++checks % 2 ? "match" : "mismatch" }) };
    const w = passer(store, { live: g });
    w.state = (a) => healthy(a, { keysFingerprint: new Array(8).fill(9) });
    await w.passes(8);
    assert.equal(checks, 16);
    assert.equal(store.size(), 1);
    assert.equal(store.asideAll().length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("H-1: while the program does not match, an upload is refused as retry, never as outdated", async () => {
  const d = deps({ live: off, load: async (a) => ({ ...healthy(a, { keysFingerprint: new Array(8).fill(9) }), slot: 1 }) });
  assert.deepEqual(await put(d, upload(ladder())), { ok: false, status: 503, error: "retry" });
  let checks = 0;
  const g = { halted: false, check: async () => { checks++; return { status: "mismatch" }; } };
  assert.deepEqual(await put(deps({ live: g, load: d.chain.load }), upload(ladder())), { ok: false, status: 503, error: "retry" });
  assert.equal(checks, 1);
});

// ---- M-1: drops are confirmed, set aside and reversible ----------------------------------------------------------------------------------

test("M-1: one bad read drops nothing", async () => {
  const { dir, store } = storedDir([key(10), key(11), key(12)]);
  try {
    const w = passer(store);
    w.state = missing;
    await w.pass();
    assert.equal(store.size(), 3);
    w.state = (a) => ({ ...healthy(a), entry: null });
    await w.pass();
    assert.equal(store.size(), 3);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("M-1: a drop needs several passes and a minimum number of slots, at slots no older than the upload's read", async () => {
  const { dir, store } = storedDir([ACCOUNT], { slot: 2000 });
  try {
    const w = passer(store);
    w.state = missing;
    w.slot = 1000;
    await w.passes(9, 100); // slots 1000 to 1800: all older than the upload's read
    assert.equal(store.size(), 1, "a lagging node");
    w.slot = 3000;
    await w.passes(5, 1); // several passes, too few slots
    assert.equal(store.size(), 1, "too soon");
    w.slot = 4000;
    const r = await w.pass();
    assert.equal(store.size(), 0);
    assert.equal(r.dropped, 1);
    assert.equal(store.aside(ACCOUNT).ladder.account.toBase58(), ACCOUNT.toBase58(), "set aside, not deleted");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("M-1: a reason that does not hold on every pass starts over", async () => {
  const { dir, store } = storedDir([ACCOUNT]);
  try {
    const w = passer(store);
    for (let i = 0; i < 6; i++) {
      w.state = missing;
      await w.passes(2, 100);
      w.state = (a) => healthy(a);
      await w.passes(1, 100);
    }
    assert.equal(store.size(), 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("M-1: most accounts missing at once is an RPC fault and drops nothing", async () => {
  const accounts = [key(10), key(11), key(12), key(13)];
  const { dir, store } = storedDir(accounts);
  try {
    const w = passer(store);
    w.state = (a) => (a.equals(accounts[0]) ? healthy(a) : missing());
    const r = await w.passes(10);
    assert.equal(store.size(), 4);
    assert.equal(r.rpcFault, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("M-1: a set-aside ladder comes back by itself when the account is healthy again, also after a restart", async () => {
  const { dir, store } = storedDir([ACCOUNT]);
  try {
    const w = passer(store);
    w.state = missing;
    await w.passes(5);
    assert.equal(store.size(), 0);
    const again = new storeMod.LadderDir(dir);
    assert.equal(again.size(), 0);
    assert.ok(again.aside(ACCOUNT));
    const w2 = passer(again);
    w2.slot = 5000;
    await w2.passes(2);
    assert.equal(again.size(), 1);
    assert.equal(again.aside(ACCOUNT), undefined);
    assert.equal(w2.sent.length, 1);
    assert.equal(new storeMod.LadderDir(dir).size(), 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("M-1: an owner's delete removes a set-aside copy, durably, and it never comes back", async () => {
  const { dir, store } = storedDir([ACCOUNT]);
  try {
    const w = passer(store);
    w.state = missing;
    await w.passes(5);
    const d = deps({ store });
    assert.deepEqual(api.checkDelete(ACCOUNT, NOW, delSig(ACCOUNT), d, ownerKp.publicKey), { ok: true, deleted: true });
    assert.equal(store.aside(ACCOUNT), undefined);
    assert.ok(!files(dir).some((f) => f.includes("aside") || f.endsWith(".rswl")), files(dir).join());
    const again = new storeMod.LadderDir(dir);
    const w2 = passer(again);
    w2.slot = 9000;
    await w2.passes(3);
    assert.equal(again.size(), 0);
    assert.equal(again.tombstone(ACCOUNT).issued, NOW);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("M-1: a kept delete wins over a ladder file left behind by a crash", () => {
  const { dir, store } = storedDir([ACCOUNT]);
  try {
    store.markDeleted(ACCOUNT, NOW, ownerKp.publicKey); // the process dies before the files are unlinked
    const again = new storeMod.LadderDir(dir);
    assert.equal(again.size(), 0);
    assert.equal(again.tombstone(ACCOUNT).issued, NOW);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("M-1: set-aside copies are bounded in number, the oldest going first, and expire", () => {
  const dir = tmp();
  try {
    const store = new storeMod.LadderDir(dir, { asideMax: 3, asideKeepSecs: 100 });
    const done = [];
    for (let i = 0; i < 5; i++) {
      store.put(encodeLadder(ladder({ account: key(20 + i) })), NOW);
      done.push(store.setAside(key(20 + i), "gone", NOW + i));
    }
    assert.deepEqual(done, [true, true, true, true, true]);
    assert.deepEqual(store.asideAll().map((a) => a.at - NOW).sort(), [2, 3, 4]);
    assert.equal(store.size(), 0);
    store.pruneAside(NOW + 103); // ages 101, 100 and 99
    assert.equal(store.asideAll().length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("M-2: a due ladder's proof is read only when it is sent", () => {
  let reads = 0;
  const { proofs: _, ...header } = ladder();
  const watched = [{ ladder: header, hash: "h", ...healthy(), proofAt: () => { reads++; return junk(); } }];
  const [a] = planner.planWatch({ watchtower: WT, now: NOW, watched });
  assert.equal(a.kind, "refresh");
  assert.equal(reads, 0);
  assert.deepEqual([a.proof, a.proof], [junk(), junk()]);
  assert.equal(reads, 1);
});

// ---- M-2: proofs stay on disk -------------------------------------------------------------------------------------------------------------

test("M-2: memory holds the header only, and a proof is read from disk, hash-checked", () => {
  const { dir, store } = storedDir([ACCOUNT]);
  try {
    const s = store.get(ACCOUNT);
    assert.equal(s.bytes, undefined);
    assert.equal(s.ladder.proofs, undefined);
    assert.deepEqual(store.proof(ACCOUNT, 2n, 3), ladder().proofs[1][3]);
    assert.equal(store.proof(ACCOUNT, 9n, 0), undefined);
    const path = join(dir, `${ACCOUNT.toBase58()}.rswl`);
    const b = readFileSync(path);
    b[b.length - 1] ^= 1;
    writeFileSync(path, b);
    assert.equal(store.proof(ACCOUNT, 1n, 0), undefined, "a changed file gives no proof");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("M-2: total stored bytes are capped", async () => {
  const one = encodeLadder(ladder()).length;
  const d = deps({ config: { maxStoredBytes: one + 10 } });
  assert.equal((await put(d, upload(ladder()))).ok, true);
  assert.equal(d.store.storedBytes(), one);
  assert.deepEqual(await put(d, upload(ladder({ account: key(30) }))), { ok: false, status: 429, error: "cap" });
  assert.equal((await put(d, upload(ladder(), NOW + 1))).ok, true, "replacing does not count twice");
});

test("M-2: a store at the position cap, every ladder at the format's maximum, loads in little memory", { timeout: 300_000 }, () => {
  const dir = tmp();
  try {
    const l = ladder({ depth: MAX_DEPTH, widthBps: 1500, bandBps: 3000 });
    const enc = encodeLadder(l);
    assert.equal(l.proofs[0].length, MAX_RANGES);
    assert.equal(enc.length, MAX_LADDER_BYTES);
    for (let i = 0; i < api.DEFAULT_MAX_TOTAL; i++) {
      const a = Keypair.fromSeed(Uint8Array.from({ length: 32 }, (_, j) => (j === 0 ? i & 255 : j === 1 ? i >> 8 : 1))).publicKey;
      const b = Buffer.from(enc);
      a.toBuffer().copy(b, 72);
      writeFileSync(join(dir, `${a.toBase58()}.rswl`), b);
    }
    assert.ok(api.DEFAULT_MAX_TOTAL * enc.length <= api.DEFAULT_MAX_STORED_BYTES, "the byte cap holds a full store");
    const script = `
      import { LadderDir } from ${JSON.stringify(new URL("../dist/zk/watchtower-store.js", import.meta.url).href)};
      const s = new LadderDir(process.argv[1]);
      globalThis.gc(); globalThis.gc();
      const m = process.memoryUsage();
      console.log(JSON.stringify({ n: s.size(), held: m.heapUsed + m.external }));`;
    const out = JSON.parse(execFileSync(process.execPath, ["--expose-gc", "--input-type=module", "-e", script, dir], { encoding: "utf8" }));
    assert.equal(out.n, api.DEFAULT_MAX_TOTAL);
    assert.ok(out.held < 100 * 1024 * 1024, `held ${Math.round(out.held / 1e6)} MB`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- M-3: budgets by proofs, a fair queue ---------------------------------------------------------------------------------------------

test("M-3: the format allows no more than the builder makes", () => {
  assert.equal(MAX_DEPTH, ladderMod.DEFAULT_DEPTH);
  const widest = Math.max(...[1500, 2500, 4000].map((w) => ladderCentres(Q64, w, maxStepBps(w), 3000).length));
  assert.equal(MAX_RANGES, widest);
});

test("M-3: owner and address budgets are charged by the number of proofs", async () => {
  const proofs = 2 * 11;
  const d = deps({ config: { maxProofsPerOwner: 2 * proofs } });
  for (let i = 0; i < 2; i++) assert.equal((await put(d, upload(ladder({ account: key(40 + i) })))).ok, true);
  assert.deepEqual(await put(d, upload(ladder({ account: key(42) }))), { ok: false, status: 429, error: "rate" });
  const e = deps({ config: { maxProofsPerIp: proofs } });
  const from = (a) => { const u = upload(ladder({ account: a })); return api.checkUpload(u.enc, u.issued, u.sig, e, "203.0.113.9"); };
  assert.equal((await from(key(43))).ok, true);
  assert.deepEqual(await from(key(44)), { ok: false, status: 429, error: "rate" });
});

async function serve(d) {
  const server = http.createServer(api.watchtowerHandler(d));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    post: (u) => fetch(`${base}/v1/ladder`, { method: "POST", body: u.enc, headers: { "x-ringside-issued": String(u.issued), "x-ringside-signature": u.sig } }),
    del: (a, kp) => fetch(`${base}/v1/ladder/${a.toBase58()}`, { method: "DELETE", headers: { "x-ringside-issued": String(NOW), "x-ringside-owner": kp.publicKey.toBase58(), "x-ringside-signature": delSig(a, NOW, kp) } }),
    get: (a, kp) => fetch(`${base}/v1/ladder/${a.toBase58()}`, { headers: { "x-ringside-issued": String(NOW), "x-ringside-signature": sign(ladderMod.logReadMessage({ cluster: "devnet", programId: PROGRAM, watchtower: WT, account: a }, NOW), kp) } }),
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }),
  };
}
const settle = () => new Promise((r) => setTimeout(r, 150));
/** An API whose first proof check waits for `open()`, recording the order accounts are read in. */
function gated(owners) {
  let open;
  const gatePromise = new Promise((r) => { open = r; });
  const checked = [];
  const d = deps({
    load: async (a) => ({ ...healthy(a, { owner: owners.get(a.toBase58()).publicKey }), slot: 1 }),
    verify: async (_p, pub) => { if (checked.at(-1) !== pub.account.toBase58()) checked.push(pub.account.toBase58()); await gatePromise; return true; },
  });
  return { d, open, checked };
}

test("M-3: an owner with no usable ladder goes ahead of owners who have one", async () => {
  const owners = new Map(), accounts = [key(50), key(51), key(52), key(53)];
  accounts.forEach((a, i) => owners.set(a.toBase58(), ownerOf(60 + i)));
  const g = gated(owners);
  const up = (i) => { const kp = owners.get(accounts[i].toBase58()); return upload(ladder({ account: accounts[i], owner: kp.publicKey }), NOW, kp); };
  // Owners 1 and 2 already have a ladder.
  for (const i of [1, 2]) g.d.store.put(encodeLadder(ladder({ account: accounts[i], owner: owners.get(accounts[i].toBase58()).publicKey, depth: 1 })), NOW - 100);
  const s = await serve(g.d);
  try {
    const all = [s.post(up(0))];
    await settle();
    for (const i of [1, 2, 3]) { all.push(s.post(up(i))); await settle(); }
    g.open();
    await Promise.all(all);
    assert.deepEqual(g.checked, [0, 3, 1, 2].map((i) => accounts[i].toBase58()));
  } finally { await s.close(); }
});

test("M-3: a delete does not wait behind other owners' uploads", async () => {
  const owners = new Map(), accounts = [key(70), key(71)];
  accounts.forEach((a, i) => owners.set(a.toBase58(), ownerOf(80 + i)));
  const g = gated(owners);
  g.d.config.deleteQueueMs = 1000;
  const up = (i) => { const kp = owners.get(accounts[i].toBase58()); return upload(ladder({ account: accounts[i], owner: kp.publicKey }), NOW, kp); };
  const s = await serve(g.d);
  try {
    const first = s.post(up(0));
    await settle();
    const second = s.post(up(1));
    await settle();
    const r = await s.del(accounts[1], owners.get(accounts[1].toBase58()));
    assert.equal(r.status, 204, "answered while the other owner's proofs are still being checked");
    assert.equal(g.d.store.tombstone(accounts[1]).issued, NOW);
    g.open();
    await first;
    assert.equal((await second).status, 409);
  } finally { await s.close(); }
});

// ---- M-4: the coverage bucket is fixed at the first ladder -------------------------------------------------------------------------------

const keys = await deriveKeys(new Uint8Array(64).fill(9));
const C = 1_000_000_000n;
async function position(N) {
  const memo = sealMemo(keys.memoKey, ACCOUNT, { side: 0, N, tierIndex: 0, widthBps: 2500 });
  const o = await positionOpening(keys, ACCOUNT, memo);
  const cm = Uint8Array.from(Buffer.from((await commitment(o.posSecret, 0n, N, o.salt)).toString(16).padStart(64, "0"), "hex"));
  const pos = { keys, side: 0, N, C, account: ACCOUNT, owner: ownerKp.publicKey, E: Q64, Isnap: 0n };
  const chain = (mark = Q64) => ({ cluster: "devnet", programId: PROGRAM, watchtower: WT, proof: PROOF, market: market({ mark }), account: { ...account(), commitment: cm, memo } });
  return { pos, chain };
}
const prove = async () => junk();
const memory = () => { const m = new Map(); return { get: (k) => m.get(k), set: (k, v) => m.set(k, v), size: () => m.size }; };
const build = (p, mark, o) => builder.buildLadder(p.pos, p.chain(mark), { prove, now: NOW, depth: 1, ...o });

test("M-4: an unknown first bucket is warned about before anything is proved", async () => {
  const p = await position(2n * C);
  let proved = 0;
  const o = { buckets: memory(), prove: async () => { proved++; return junk(); } };
  await assert.rejects(build(p, Q64, o), (e) => e.code === "bucket-unknown");
  await assert.rejects(build(p, Q64, { ...o, confirmUnknownBucket: () => false }), (e) => e.code === "bucket-unknown");
  assert.equal(proved, 0);
  let warned;
  await build(p, Q64, { ...o, confirmUnknownBucket: (m) => { warned = m; return true; } });
  assert.match(warned, /first/i);
});

test("M-4: rebuilds keep the first bucket, or refuse; they never use another one", async () => {
  const p = await position(2n * C);
  const buckets = memory();
  const first = await build(p, Q64, { buckets, confirmUnknownBucket: () => true });
  // Far above entry a long could be covered more widely; far below, only less widely or not at all.
  const up = await build(p, (Q64 * 13n) / 10n, { buckets });
  assert.equal(up.bandBps, first.bandBps);
  await assert.rejects(build(p, (Q64 * 8n) / 10n, { buckets }), (e) => e.code === "bucket" && /±/.test(e.message));
  // Another device: the owner's own earlier ladder says what it was.
  const elsewhere = memory();
  assert.equal((await build(p, (Q64 * 13n) / 10n, { buckets: elsewhere, previous: first })).bandBps, first.bandBps);
  assert.equal(elsewhere.size(), 1);
});

test("M-4: a price grid too fine to build is not a bucket", async () => {
  const { coverBand } = builder;
  assert.equal(coverBand({ side: 0n, N: C, C, E: Q64, anchor: Q64, widthBps: 700, dI: 0n, Fmax: 0n, maintBps: 500n }), 1000);
});

// ---- M-5, L-1, L-2 -----------------------------------------------------------------------------------------------------------------------

const due = (n) => Array.from({ length: n }, (_, i) => key(100 + i));

test("M-5: sends run side by side, at most 8, most urgent first, and one stuck send holds nobody up", async () => {
  const accounts = due(12);
  const { dir, store } = storedDir(accounts);
  try {
    let active = 0, peak = 0;
    const started = [];
    const w = passer(store, {
      sendTimeoutMs: 300,
      send: async (a) => {
        started.push(a.account.toBase58());
        peak = Math.max(peak, ++active);
        if (a.account.equals(accounts[11])) await new Promise(() => {});
        await new Promise((r) => setTimeout(r, 20));
        active--;
        return "sig";
      },
    });
    w.state = (a) => healthy(a, { rangeExpiry: NOW + 600 - accounts.findIndex((x) => x.equals(a)) });
    const r = await w.pass();
    assert.equal(started[0], accounts[11].toBase58(), "least time left first");
    assert.equal(peak, 8);
    assert.equal(r.refreshed, 11);
    assert.equal(r.unconfirmed, 1);
    assert.equal(w.deps.backoff.failures(accounts[11]), 0, "not confirmed is not failed");
    await w.pass();
    assert.equal(started.filter((x) => x === accounts[11].toBase58()).length, 1, "one in flight per position");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("M-5: a send that never returns does not hold its position for good", async () => {
  const { dir, store } = storedDir([ACCOUNT]);
  try {
    let sends = 0;
    const w = passer(store, { sendTimeoutMs: 20, inFlightMaxMs: 80, send: async () => { sends++; await new Promise(() => {}); } });
    await w.pass();
    await w.pass();
    assert.equal(sends, 1, "held while it may still be running");
    await new Promise((r) => setTimeout(r, 100));
    await w.pass();
    assert.equal(sends, 2, "sent again: the program takes one refresh per seq, so a late first one costs nothing");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("M-5: an unconfirmed send is resent only after a fresh read still shows the same seq", async () => {
  const { dir, store } = storedDir([ACCOUNT]);
  try {
    let sends = 0;
    const w = passer(store, { send: async () => { sends++; throw new chainMod.Unconfirmed("not confirmed in time"); } });
    await w.pass();
    w.state = (a) => healthy(a, { seq: 2n, rangeExpiry: NOW + 80_000 });
    await w.pass();
    assert.equal(sends, 1, "it landed");
    w.state = (a) => healthy(a);
    await w.pass();
    assert.equal(sends, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("M-5: the sender waits a few seconds for confirmation and no longer", async () => {
  const program = { programId: PROGRAM };
  const conn = {
    getLatestBlockhash: async () => ({ blockhash: key(1).toBase58(), lastValidBlockHeight: 100 }),
    sendRawTransaction: async () => "sig",
    getSignatureStatuses: async () => ({ value: [null] }),
  };
  const t0 = Date.now();
  await assert.rejects(chainMod.confirmFor(conn, "sig", program, 200), chainMod.Unconfirmed);
  assert.ok(Date.now() - t0 < 2000);
  const ok = { ...conn, getSignatureStatuses: async () => ({ value: [{ confirmationStatus: "confirmed", err: null }] }) };
  assert.equal(await chainMod.confirmFor(ok, "sig", program, 200), "sig");
});

test("L-1: a Pyth mark older than the market's slot limit is not usable", () => {
  const v = { priceSource: { kind: "pyth" }, pythStatus: "ok", markQ64: Q64, markTs: NOW - 5, markSlot: 1000, maxMarkAgeSlots: 150 };
  assert.equal(chainMod.usableMark(v, 1100, NOW), Q64);
  assert.equal(chainMod.usableMark(v, 1250, NOW), undefined);
});

test("L-1: StaleMark is not a failure that backs a position off", async () => {
  const { dir, store } = storedDir([ACCOUNT]);
  try {
    const w = passer(store, { send: async () => { throw new Error("Simulation failed. Program log: AnchorError. Error Code: StaleMark."); } });
    await w.pass();
    assert.equal(w.deps.backoff.failures(ACCOUNT), 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("L-2: the compute unit price is set, and capped", () => {
  assert.equal(chainMod.computeUnitPrice(undefined), chainMod.DEFAULT_PRIORITY_FEE);
  assert.equal(chainMod.computeUnitPrice("0"), 0);
  assert.equal(chainMod.computeUnitPrice("5000"), 5000);
  assert.equal(chainMod.computeUnitPrice("999999999"), chainMod.MAX_PRIORITY_FEE);
  assert.throws(() => chainMod.computeUnitPrice("-1"));
});

// ---- L-4, I-1, I-2, and the service's wiring -----------------------------------------------------------------------------------------

test("L-4: the log file is rotated by size and by age", () => {
  const dir = tmp();
  try {
    const file = join(dir, "refresh-log.jsonl");
    let now = NOW;
    const log = new logMod.RefreshLog({ file, maxFileBytes: 2000, maxFileSecs: 100, now: () => now });
    for (let i = 0; i < 100; i++) log.add("refresh", ACCOUNT, WT);
    assert.ok(statSync(file).size <= 2000);
    assert.deepEqual(files(dir).sort(), ["refresh-log.jsonl", "refresh-log.jsonl.1"]);
    now += 1000;
    log.add("refresh", ACCOUNT, WT);
    assert.equal(readFileSync(file, "utf8").trim().split("\n").length, 1);
    now += 1000;
    log.add("refresh", ACCOUNT, WT);
    assert.ok(!files(dir).some((f) => readFileSync(join(dir, f), "utf8").includes(`"at":${NOW},`)), "nothing older than two periods stays");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("I-1 and I-2: the page text fits a running watchtower, and the healthcheck asks /health when it is on", () => {
  const copy = readFileSync(root("client/src/zk/page/copy.ts"), "utf8");
  assert.ok(!/once it launches/.test(copy.split("\n").find((l) => l.includes("watchtowerNoCover"))));
  const compose = readFileSync(root("deploy/docker-compose.yml"), "utf8");
  const s = compose.slice(compose.indexOf("\n  zk-watchtower:\n"));
  assert.match(s, /healthcheck:[\s\S]*ZK_WATCHTOWER[\s\S]*8794[\s\S]*\/health/);
});

test("the service wires the live marker and the limits", () => {
  const cli = readFileSync(root("client/src/zk/watchtower-cli.ts"), "utf8");
  assert.match(cli, /new LiveProof\(conn, programId, proof\)/);
  assert.match(cli, /ZK_WATCHTOWER_PRIORITY_FEE/);
  assert.match(cli, /ZK_WATCHTOWER_CONCURRENCY/);
});

// ---- R3-H1: nothing about one ladder stops the pass ----------------------------------------------------------------------------------

const full = () => { throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }); };
const DEAD = key(150), LIVE = key(151);
const deadAndLive = (w, dead = { status: "Closed" }) => { w.state = (a) => (a.equals(DEAD) ? healthy(a, dead) : healthy(a)); };

for (const [name, dead] of [["a finished position", { status: "Closed" }], ["a set-aside one", { paramsVersion: 9 }]]) {
  test(`R3-H1: a full disk under ${name} does not stop a healthy position's refresh`, async () => {
    class Full extends storeMod.LadderDir { setAside() { return full(); } delete() { return full(); } }
    const dir = tmp();
    try {
      const store = new Full(dir);
      for (const a of [DEAD, LIVE]) store.put(encodeLadder(ladder({ account: a })), NOW - 100);
      const w = passer(store);
      deadAndLive(w, dead);
      let r;
      for (let i = 0; i < 6; i++) { r = await w.pass(); w.slot += 100; }
      assert.equal(w.sent.length, 6);
      assert.ok(r.errors > 0);
      assert.ok(service.operatorConditions(r, { backoff: w.deps.backoff, covered: [], nowMs: 0, events: new Map() }).some((c) => c.key === "pass-errors" && c.active));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

for (const [name, dead] of [["finished", { status: "Closed" }], ["set aside", { paramsVersion: 9 }]]) {
  test(`R3-H1: a missing file under a position to be ${name} counts as already gone`, async () => {
    const { dir, store } = storedDir([DEAD, LIVE]);
    try {
      rmSync(join(dir, `${DEAD.toBase58()}.rswl`));
      const w = passer(store);
      deadAndLive(w, dead);
      await w.passes(5);
      assert.equal(w.sent.length, 5);
      assert.equal(store.size(), 1);
      assert.equal(store.asideAll().length, 0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

test("R3-H1: a set-aside file that is gone, or cannot be moved back, does not stop the pass", async () => {
  const { dir, store } = storedDir([DEAD, LIVE]);
  try {
    store.setAside(DEAD, "entry", NOW);
    rmSync(join(dir, `${DEAD.toBase58()}.aside`));
    const w = passer(store);
    await w.passes(3);
    assert.equal(w.sent.length, 3);
    assert.equal(store.asideAll().length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("R3-H1: a log that cannot be written neither fails a refresh nor stops the pass", async () => {
  const { dir, store } = storedDir([ACCOUNT]);
  try {
    const w = passer(store, { refreshLog: new logMod.RefreshLog({ file: dir }) }); // appending to a directory fails
    const r = await w.pass();
    assert.equal(r.refreshed, 1);
    assert.equal(r.failed, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("R3-H1: a ladder that cannot be planned is left out of the pass, alone", async () => {
  const { dir, store } = storedDir([DEAD, LIVE]);
  try {
    const w = passer(store);
    deadAndLive(w, { rangeWidthsBps: null });
    const r = await w.pass();
    assert.equal(w.sent.length, 1);
    assert.equal(r.errors, 1);
    assert.equal(store.size(), 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("R3-H1: sends go before drops and restores", async () => {
  const order = [];
  class Seen extends storeMod.LadderDir {
    delete(a) { order.push("delete"); return super.delete(a); }
    restore(a) { order.push("restore"); return super.restore(a); }
  }
  const dir = tmp();
  try {
    const store = new Seen(dir);
    for (const a of [DEAD, LIVE, ACCOUNT]) store.put(encodeLadder(ladder({ account: a })), NOW - 100);
    store.setAside(ACCOUNT, "entry", NOW);
    const w = passer(store, { send: async () => { order.push("send"); return "sig"; } });
    deadAndLive(w);
    await w.passes(2, 100);
    order.length = 0;
    await w.pass();
    assert.equal(order[0], "send", order.join());
    assert.ok(order.includes("delete"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("R3-H1: a chain read that never returns ends the pass with an error, not never", async () => {
  const { dir, store } = storedDir([ACCOUNT]);
  try {
    const w = passer(store, { read: () => new Promise(() => {}), readTimeoutMs: 30 });
    await assert.rejects(w.pass(), /in time/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- R3-M1: finished positions go for good, dead rows cost nobody a place ----------------------------------------------------------------

for (const status of ["Closed", "Forfeited", "Done"]) {
  test(`R3-M1: a position read as ${status} for the same commitment and owner is deleted after several reads`, async () => {
    const { dir, store } = storedDir([ACCOUNT]);
    try {
      const w = passer(store);
      w.state = (a) => healthy(a, { status });
      await w.passes(2);
      assert.equal(store.size(), 1, "not on the first reads");
      await w.passes(2);
      assert.equal(store.size(), 0);
      assert.equal(store.asideAll().length, 0);
      assert.ok(!files(dir).some((f) => f.includes(".rswl") || f.includes("aside")), files(dir).join());
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

test("R3-M1: a final status under another commitment or owner is only set aside", async () => {
  for (const over of [{ commitment: new Uint8Array(32) }, { owner: key(9) }]) {
    const { dir, store } = storedDir([ACCOUNT]);
    try {
      const w = passer(store);
      w.state = (a) => healthy(a, { status: "Done", ...over });
      await w.passes(5);
      assert.equal(store.asideAll().length, 1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("R3-M1: a ladder the chain reads as dead counts against no position cap while it is still held", async () => {
  const d = deps({ config: { maxTotal: 1, maxPerOwner: 1 } });
  d.store.put(encodeLadder(ladder({ account: DEAD })), NOW - 100);
  const w = passer(d.store);
  assert.equal((await put(d, upload(ladder({ account: LIVE })))).error, "cap");
  w.state = (a) => healthy(a, { status: "Closed" });
  await w.pass();
  assert.equal(d.store.size(), 1, "still held");
  assert.equal((await put(d, upload(ladder({ account: LIVE })))).ok, true);
});

test("R3-M1: set-aside copies are limited per owner, the owner's oldest going first", () => {
  const other = ownerOf(31).publicKey;
  const store = new storeMod.MemoryLadderStore({ asidePerOwner: 2 });
  store.put(encodeLadder(ladder({ account: key(160), owner: other })), NOW);
  store.setAside(key(160), "entry", NOW - 50);
  for (let i = 1; i <= 3; i++) {
    store.put(encodeLadder(ladder({ account: key(160 + i) })), NOW);
    store.setAside(key(160 + i), "entry", NOW + i);
  }
  assert.deepEqual(store.asideAll().map((a) => a.at - NOW).sort((a, b) => a - b), [-50, 2, 3]);
});

test("R3-M1: the RPC-fault rule counts only positions newly missing since the last good read", async () => {
  const accounts = [key(10), key(11), key(12), key(13), key(14)];
  const { dir, store } = storedDir(accounts);
  try {
    const w = passer(store);
    const gone = new Set();
    w.state = (a) => (gone.has(a.toBase58()) ? missing() : healthy(a));
    for (const a of accounts.slice(0, 3)) { gone.add(a.toBase58()); const r = await w.pass(); w.slot += 10; assert.equal(r.rpcFault, false); }
    await w.passes(5);
    assert.equal(store.size(), 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("R3-M1: a restore depends only on its own healthy read, also while most others read missing", async () => {
  const accounts = [key(10), key(11), key(12), key(13)];
  const { dir, store } = storedDir(accounts);
  try {
    store.setAside(accounts[0], "entry", NOW);
    const w = passer(store);
    w.state = (a) => (a.equals(accounts[0]) ? healthy(a) : missing());
    const r = await w.pass();
    assert.equal(r.rpcFault, true);
    assert.equal(r.restored, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- R3-M2: what an unreadable marker stops --------------------------------------------------------------------------------------------

test("R3-M2: a failed read keeps the last confirmed answer, and the program is read whole only after a new deploy", async () => {
  const c = fakeChain(), g = gate(c);
  await g.check();
  c.down = true;
  assert.equal((await g.check()).status, "unreadable");
  assert.equal(g.halted, false);
  c.down = false;
  assert.equal((await g.check()).status, "match");
  assert.equal(c.reads, 1);
  c.slot = 6; c.mark = marker(2, "1111111111111111");
  assert.equal((await g.check()).status, "mismatch");
  c.down = true;
  assert.equal((await g.check()).status, "mismatch");
  assert.equal(g.halted, true);
  assert.equal(c.reads, 2);
});

test("R3-M2: between deploys only the header and the marker are read", async () => {
  const c = fakeChain(), g = gate(c);
  await g.check();
  const sizes = [];
  const inner = c.getAccountInfo;
  c.getAccountInfo = async (k, cfg) => { const r = await inner(k, cfg); sizes.push(r.data.length); return r; };
  assert.equal((await g.check()).status, "match");
  assert.deepEqual(sizes, [45, 33]);
});

const unreadable = { halted: false, check: async () => ({ status: "unreadable", why: "429" }) };

test("R3-M2: an unreadable marker stops drops, restores and outdated answers, not sends", async () => {
  const accounts = [DEAD, LIVE, ACCOUNT, key(152)];
  const { dir, store } = storedDir(accounts);
  try {
    store.setAside(ACCOUNT, "entry", NOW);
    const w = passer(store, { live: unreadable });
    w.state = (a) => (a.equals(DEAD) ? healthy(a, { status: "Closed" }) : a.equals(key(152)) ? healthy(a, { keysFingerprint: new Array(8).fill(9) }) : healthy(a));
    const r = await w.passes(8);
    assert.equal(w.sent.length, 8);
    assert.equal(store.size(), 3, "nothing dropped");
    assert.equal(store.asideAll().length, 1, "nothing restored");
    assert.equal(r.halted, undefined);
    assert.ok(service.operatorConditions(r, { backoff: w.deps.backoff, covered: [], nowMs: 0, events: new Map() }).some((c) => c.key === "program-proof" && c.active));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("R3-M2: with an unreadable marker a good upload is taken and an outdated one is told to retry", async () => {
  assert.equal((await put(deps({ live: unreadable }), upload(ladder()))).ok, true);
  const d = deps({ live: unreadable, load: async (a) => ({ ...healthy(a, { keysFingerprint: new Array(8).fill(9) }), slot: 1 }) });
  assert.deepEqual(await put(d, upload(ladder())), { ok: false, status: 503, error: "retry" });
});

test("R3-M2: a halted pass does not count for /health", () => {
  assert.match(readFileSync(root("client/src/zk/watchtower-cli.ts"), "utf8"), /if \(!r\.halted\) monitor\.tickSucceeded\(\)/);
});

// ---- R3-M3: a delete's 204 -------------------------------------------------------------------------------------------------------------

/** Posts `u` and says whether it has been answered yet. */
function posted(s, u) {
  const p = { status: undefined };
  p.done = s.post(u).then(async (r) => { p.status = r.status; p.body = await r.json(); return p; });
  return p;
}

for (const crash of [false, true]) {
  test(`R3-M3: a 204 means durable, or nothing stored and nothing in flight, with the RPC failing${crash ? " and then a crash" : ""}`, async () => {
    const dir = tmp();
    const owners = new Map(), accounts = [key(170), key(171)];
    accounts.forEach((a, i) => owners.set(a.toBase58(), ownerOf(90 + i)));
    const g = gated(owners);
    g.d.store = new storeMod.LadderDir(dir);
    const inner = g.d.chain.load;
    g.d.chain.load = async (a, m) => { if (a.equals(accounts[1])) throw new Error("rpc down"); return inner(a, m); };
    const kp = owners.get(accounts[1].toBase58());
    const up = (i) => { const k = owners.get(accounts[i].toBase58()); return upload(ladder({ account: accounts[i], owner: k.publicKey }), NOW, k); };
    const s = await serve(g.d);
    try {
      const first = posted(s, up(0));
      await settle();
      const second = posted(s, up(1));
      await settle();
      await s.del(accounts[1], kp);
      if (crash) {
        // The process dies here: a new one holds only what is on disk, and nothing in flight.
        const after = await serve(deps({ store: new storeMod.LadderDir(dir) }));
        try { assert.equal((await after.del(accounts[1], kp)).status, 204); } finally { await after.close(); }
        assert.equal(new storeMod.LadderDir(dir).get(accounts[1]), undefined);
      } else {
        const again = await s.del(accounts[1], kp);
        assert.equal(again.status, 204);
        await settle();
        const durable = new storeMod.LadderDir(dir).tombstone(accounts[1]) !== undefined;
        assert.ok(durable || second.status !== undefined, "204 while the upload could still be stored");
      }
      g.open();
      await first.done; await second.done;
      assert.notEqual(second.status, 201);
      assert.equal(new storeMod.LadderDir(dir).get(accounts[1]), undefined);
    } finally { await s.close(); rmSync(dir, { recursive: true, force: true }); }
  });
}

test("R3-M3: while the chain read of an upload is pending, no delete of it is answered 204", async () => {
  let fail, open;
  const read = new Promise((r, j) => { open = r; fail = j; });
  const d = deps({ config: { deleteHoldMs: 100 }, load: async (a) => { await read; return { ...healthy(a), slot: 1 }; } });
  const s = await serve(d);
  try {
    const up = posted(s, upload(ladder()));
    await settle();
    assert.equal((await s.del(ACCOUNT, ownerKp)).status, 503);
    assert.equal((await s.del(ACCOUNT, ownerKp)).status, 503);
    open();
    await up.done;
    assert.equal(up.status, 409);
    assert.equal(d.store.tombstone(ACCOUNT).issued, NOW);
    assert.equal(d.store.size(), 0);
  } finally { await s.close(); }
});

// ---- R3-M4: the chain read comes before a place in the proof queue -----------------------------------------------------------------------

const many = (from, n) => Array.from({ length: n }, (_, i) => ({ a: key(from + i), kp: ownerOf(100 + (from + i) % 150) }));
const upOf = ({ a, kp }, over = {}) => upload(ladder({ account: a, owner: kp.publicKey, ...over }), NOW, kp);
function world(list, extra = {}) {
  const owners = new Map(list.map((x) => [x.a.toBase58(), x.kp]));
  const g = gated(owners);
  Object.assign(g.d.config, extra);
  return g;
}

test("R3-M4: uploads for made-up accounts are answered without a place in the queue", async () => {
  const real = many(180, 2), fake = many(200, 6);
  const g = world([...real, ...fake]);
  const inner = g.d.chain.load;
  g.d.chain.load = async (a, m) => (fake.some((f) => f.a.equals(a)) ? missing() : inner(a, m));
  const s = await serve(g.d);
  try {
    const first = posted(s, upOf(real[0]));
    await settle();
    const junkUps = fake.map((f) => posted(s, upOf(f)));
    await settle();
    assert.deepEqual(junkUps.map((p) => p.status), fake.map(() => 409), "answered while proofs of another upload are being checked");
    g.open();
    await first.done;
  } finally { await s.close(); }
});

test("R3-M4: urgency is the account's, and the second queue is served at least every third job", async () => {
  const held = many(10, 2), fresh = many(20, 5);
  const g = world([...held, ...fresh]);
  for (const x of held) g.d.store.put(encodeLadder(ladder({ account: x.a, owner: x.kp.publicKey, depth: 1 })), NOW - 100);
  // The first fresh owner also has another, usable ladder: its new account is still urgent.
  g.d.store.put(encodeLadder(ladder({ account: key(99), owner: fresh[0].kp.publicKey })), NOW - 100);
  const s = await serve(g.d);
  try {
    const all = [posted(s, upOf(fresh[4]))];
    await settle();
    for (const x of [...held, ...fresh.slice(0, 4)]) { all.push(posted(s, upOf(x))); await settle(); }
    g.open();
    await Promise.all(all.map((p) => p.done));
    assert.deepEqual(g.checked, [fresh[4], fresh[0], fresh[1], held[0], fresh[2], fresh[3], held[1]].map((x) => x.a.toBase58()));
  } finally { await s.close(); }
});

test("R3-M4: chain reads for uploads are few at once, per address fewer, and end", async () => {
  let active = 0, peak = 0, open;
  const hold = new Promise((r) => { open = r; });
  const list = many(30, 8);
  const d = deps({ load: async (a) => { peak = Math.max(peak, ++active); await hold; active--; return missing(); } });
  const send = (x, ip) => { const u = upOf(x); return api.checkUpload(u.enc, u.issued, u.sig, d, ip); };
  const one = list.slice(0, 3).map((x) => send(x, "203.0.113.1"));
  const rest = list.slice(3).map((x, i) => send(x, `203.0.113.${10 + i}`));
  await settle();
  assert.equal(peak, api.CHAIN_READS);
  assert.deepEqual(await one[2], { ok: false, status: 503, error: "busy" });
  open();
  await Promise.all([...one, ...rest]);
  const slow = deps({ config: { chainTimeoutMs: 30 }, load: () => new Promise(() => {}) });
  assert.deepEqual(await put(slow, upload(ladder())), { ok: false, status: 503, error: "chain" });
});

// ---- R3-L1 to L4 -------------------------------------------------------------------------------------------------------------------------

test("R3-L1: a refresh confirmed late is logged and its count cleared", async () => {
  const { dir, store } = storedDir([ACCOUNT]);
  try {
    const w = passer(store, {
      send: async () => { throw new chainMod.Unconfirmed("not confirmed in time", "late-sig"); },
      landed: async (sig) => sig === "late-sig",
    });
    await w.passes(3);
    assert.equal(w.deps.backoff.unconfirmed(ACCOUNT), 3);
    w.state = (a) => healthy(a, { seq: 2n, rangeExpiry: NOW + 80_000 });
    await w.pass();
    assert.equal(w.deps.backoff.unconfirmed(ACCOUNT), 0);
    const lines = w.deps.refreshLog.page(0, 100).lines.filter((l) => l.kind === "refresh");
    assert.deepEqual(lines.map((l) => [l.seq, l.signature]), [["1", "late-sig"]]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("R3-L1: a send that answers after the pass stopped waiting is logged too", async () => {
  const { dir, store } = storedDir([ACCOUNT]);
  try {
    const w = passer(store, { sendTimeoutMs: 10, send: () => new Promise((r) => setTimeout(() => r("slow-sig"), 50)) });
    await w.pass();
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(w.deps.refreshLog.page(0, 100).lines.map((l) => l.signature), ["slow-sig"]);
    assert.equal(w.deps.backoff.unconfirmed(ACCOUNT), 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("R3-L2: a delete that could not be written is written when it is tried again", () => {
  const { dir, store } = storedDir([ACCOUNT]);
  try {
    const block = join(dir, `${ACCOUNT.toBase58()}.deleted`);
    mkdirSync(block);
    const d = deps({ store });
    const del = () => api.checkDelete(ACCOUNT, NOW, delSig(ACCOUNT), d, ownerKp.publicKey);
    assert.throws(del);
    assert.equal(store.tombstone(ACCOUNT), undefined);
    assert.equal(store.size(), 1);
    assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith(".tmp")), [], "no half-written file stays");
    rmSync(block, { recursive: true });
    assert.equal(del().ok, true);
    assert.equal(new storeMod.LadderDir(dir).tombstone(ACCOUNT).issued, NOW);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("R3-L3: the owner is told that their ladder is set aside", async () => {
  const d = deps();
  d.store.put(encodeLadder(ladder()), NOW - 100);
  d.store.setAside(ACCOUNT, "entry", NOW);
  const s = await serve(d);
  try {
    const r = await s.get(ACCOUNT, ownerKp);
    assert.equal(r.status, 404);
    assert.deepEqual(await r.json(), { error: "set-aside", reason: "entry", at: NOW });
  } finally { await s.close(); }
});

test("R3-L4: storage that throws does not lose a finished ladder", async () => {
  const p = await position(2n * C);
  const buckets = builder.storedBuckets({ getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("quota"); } });
  const l = await build(p, Q64, { buckets, confirmUnknownBucket: () => true });
  assert.equal(l.depth, 1);
});

// ---- found on the last read of the pass, the delete and the caps -------------------------------------------------------------------------

test("R4: asking whether a late refresh landed never delays the sends", async () => {
  const { dir, store } = storedDir([ACCOUNT]);
  try {
    let sends = 0, answer;
    const w = passer(store, {
      send: async () => { if (sends++ === 0) throw new chainMod.Unconfirmed("not confirmed in time", "first"); return "second"; },
      landed: () => new Promise((r) => { answer = r; }),
    });
    await w.pass();
    w.state = (a) => healthy(a, { seq: 2n }); // moved, and due again
    const pass = w.pass();
    await settle();
    assert.equal(sends, 2, "sent while the question is still open");
    answer(true);
    await pass;
    assert.deepEqual(w.deps.refreshLog.page(0, 100).lines.map((l) => l.signature).sort(), ["first", "second"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("R4: the loop does not wait for the alert webhook", () => {
  assert.match(readFileSync(root("client/src/zk/watchtower-cli.ts"), "utf8"), /void monitor\.update\(/);
});

test("R4: a proof queue that filled during the chain read costs no proof budget", async () => {
  const d = deps({ config: { maxProofsPerOwner: 2 * 11 } });
  const u = upload(ladder());
  const p = api.startUpload(u.enc, u.issued, u.sig, d);
  assert.deepEqual(await p.run(undefined, { full: () => true, run: (job) => job() }), { ok: false, status: 503, error: "busy" });
  assert.equal((await put(d, u)).ok, true);
});

test("R4: a set-aside copy of a position that then finishes is deleted", async () => {
  const { dir, store } = storedDir([ACCOUNT]);
  try {
    store.setAside(ACCOUNT, "entry", NOW);
    const w = passer(store);
    w.state = (a) => healthy(a, { status: "Done" });
    await w.pass();
    assert.ok(store.aside(ACCOUNT), "not on one read");
    await w.passes(3);
    assert.equal(store.aside(ACCOUNT), undefined);
    assert.deepEqual(files(dir), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("R4: replacing a ladder that was read as dead takes a place like a new one", async () => {
  const d = deps({ config: { maxPerOwner: 1 } });
  d.store.put(encodeLadder(ladder({ account: DEAD })), NOW - 100);
  d.store.get(DEAD).dead = true; // as the pass marks it
  assert.equal((await put(d, upload(ladder({ account: LIVE })))).ok, true);
  assert.deepEqual(await put(d, upload(ladder({ account: DEAD }), NOW + 1)), { ok: false, status: 429, error: "cap" });
});
