// Watchtower pre-mainnet hardening: deletes kept after the ladder is gone, the read-mark start-up check, and saved limiter state.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { deleteMessage, encodeLadder, ladderCentres, ladderHash, ladderRanges, logReadMessage, maxStepBps, uploadMessage } from "../dist/zk/ladder.js";
import { LadderDir, MemoryLadderStore } from "../dist/zk/watchtower-store.js";
import { checkDelete, checkUpload, saveApiState, watchtowerHandler } from "../dist/zk/watchtower-api.js";
import { ApiStateFile } from "../dist/zk/watchtower-state.js";
import { RefreshLog } from "../dist/zk/watchtower-log.js";

const fx = JSON.parse(readFileSync(new URL("../../tests/fixtures/zk/refresh_ok.json", import.meta.url)));
const params = JSON.parse(readFileSync(new URL("../../zk/spec/test-params.json", import.meta.url)));
const bytes = (a) => Uint8Array.from(a);

const I = fx.meta.inputs, K = fx.meta.keys;
const ownerKp = Keypair.fromSeed(Uint8Array.from(params.ownerSeed));
const PROGRAM = new PublicKey(K.programId), MARKET = new PublicKey(K.market), ACCOUNT = new PublicKey(K.account);
const WT = Keypair.generate().publicKey;
const NOW = 1_800_000_000;
const TOKEN = "operator-token-0123456789-abcdefghijklmnop";
const COMMITMENT = bytes(fx.public[0]);
const ANCHOR = BigInt(I.E);

function junk(seed) {
  const b = (len, k) => Uint8Array.from({ length: len }, (_, i) => (i * 29 + seed * 11 + k) & 0xff);
  return { a: b(48, 1), b: b(96, 2), c: b(48, 3) };
}

function ladder(over = {}) {
  const widthBps = 2500, bandBps = 1000, depth = over.depth ?? 2;
  const stepBps = maxStepBps(widthBps);
  const n = ladderCentres(ANCHOR, widthBps, stepBps, bandBps).length;
  return {
    version: 2, kind: 0, cluster: "devnet", programId: PROGRAM, market: MARKET, account: ACCOUNT, owner: ownerKp.publicKey, watchtower: WT,
    commitment: COMMITMENT, paramsVersion: 1, widthBps, stepBps, bandBps, depth, firstSeq: 1n, anchor: ANCHOR, iProof: 0n,
    fmax: BigInt(I.Fmax), proofs: Array.from({ length: depth }, (_, s) => Array.from({ length: n }, (_, r) => junk(s * 100 + r))),
    ...over,
  };
}

function chainState(over = {}) {
  const { lo, hi } = ladderRanges(ANCHOR, 2500, maxStepBps(2500), 1000)[5];
  return {
    account: {
      address: ACCOUNT, owner: ownerKp.publicKey, market: MARKET, status: "Open", seq: 1n, commitment: Uint8Array.from(COMMITMENT),
      paramsVersion: 1, rangeWidthsBps: [1500, 2500, 4000], lo, hi, rangeExpiry: NOW + 3600, outOfRangeSince: 0,
      rangeLifetimeSecs: 86_400, refreshSlackSecs: 120, collateral: BigInt(I.C), entryQ64: BigInt(I.E), fundingSnapshot: BigInt(I.Isnap),
      maintBps: Number(I.maintBps), ...(over.account ?? {}),
    },
    entry: "entry" in over ? over.entry : { refresher: WT, commitment: Uint8Array.from(COMMITMENT) },
    market: { address: MARKET, mark: ANCHOR, ratePerHour: 0n, maxRatePerHour: MAX_RATE, fundingIndex: 0n, lastFundingTs: NOW - 5, ...(over.market ?? {}) },
  };
}
const MAX_RATE = 100_000_000n;

const sign = (msg, kp = ownerKp) => Buffer.from(ed25519.sign(msg, kp.secretKey.subarray(0, 32))).toString("base64");
function upload(l, issued = NOW, kp = ownerKp) {
  const enc = encodeLadder(l);
  return { enc, issued, sig: sign(uploadMessage(l, ladderHash(enc), issued), kp) };
}
const delMsg = (issued, account = ACCOUNT) => deleteMessage({ cluster: "devnet", programId: PROGRAM, watchtower: WT, account }, issued);
const readMsg = (issued, account = ACCOUNT) => logReadMessage({ cluster: "devnet", programId: PROGRAM, watchtower: WT, account }, issued);

function deps(over = {}) {
  const clock = { now: over.now ?? NOW };
  const d = {
    clock,
    config: { cluster: "devnet", programId: PROGRAM, watchtower: WT, ...(over.config ?? {}) },
    store: over.store ?? new MemoryLadderStore(),
    chain: { load: over.load ?? (async () => chainState(over.chain ?? {})) },
    verify: over.verify ?? (async () => true),
    now: () => clock.now,
  };
  if (over.state) d.state = over.state;
  if (over.refreshLog) d.refreshLog = over.refreshLog;
  return d;
}
const run = (l, d, u = upload(l, d.now())) => checkUpload(u.enc, u.issued, u.sig, d);
const del = (d, issued, kp = ownerKp) => checkDelete(ACCOUNT, issued, sign(delMsg(issued), kp), d, ownerKp.publicKey);

async function serve(d) {
  const server = http.createServer(watchtowerHandler(d));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base, server,
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }),
    read: (issued, path = `/v1/ladder/${ACCOUNT.toBase58()}`) =>
      fetch(base + path, { headers: { "x-ringside-issued": String(issued), "x-ringside-signature": sign(readMsg(issued)) } }).then((r) => r.status),
    post: (u) => fetch(`${base}/v1/ladder`, { method: "POST", body: u.enc, headers: { "x-ringside-issued": String(u.issued), "x-ringside-signature": u.sig } }),
  };
}

const tmp = () => mkdtempSync(join(tmpdir(), "wt-hardening-"));

// ---- 1. Upload-after-delete

test("an upload signed before the owner's delete does not put the ladder back, and a later one does", async () => {
  const d = deps();
  const captured = upload(ladder(), NOW - 20);
  assert.equal((await run(ladder(), d, captured)).ok, true);
  assert.deepEqual(del(d, NOW - 10), { ok: true, deleted: true });
  assert.equal(d.store.get(ACCOUNT), undefined);
  assert.deepEqual(await run(ladder(), d, captured), { ok: false, status: 409, error: "deleted" }, "the captured upload is refused");
  assert.equal(d.store.get(ACCOUNT), undefined);
  assert.deepEqual(await run(ladder(), d, upload(ladder(), NOW - 10)), { ok: false, status: 409, error: "deleted" }, "signed in the delete's second");
  assert.equal((await run(ladder(), d, upload(ladder(), NOW - 9))).ok, true, "the owner uploads again, signed after the delete");
  assert.notEqual(d.store.get(ACCOUNT), undefined);
  assert.equal(d.store.tombstone(ACCOUNT), undefined, "the new ladder clears the kept delete");
});

test("over HTTP, a replayed upload after a delete answers 409 deleted and stores nothing", async () => {
  const d = deps();
  const s = await serve(d);
  try {
    const captured = upload(ladder(), NOW - 20);
    assert.equal((await s.post(captured)).status, 201);
    const r = await fetch(`${s.base}/v1/ladder/${ACCOUNT.toBase58()}`, {
      method: "DELETE", headers: { "x-ringside-issued": String(NOW - 10), "x-ringside-owner": ownerKp.publicKey.toBase58(), "x-ringside-signature": sign(delMsg(NOW - 10)) },
    });
    assert.equal(r.status, 204);
    const again = await s.post(captured);
    assert.deepEqual([again.status, await again.json()], [409, { error: "deleted" }]);
    assert.equal(d.store.size(), 0);
  } finally {
    await s.close();
  }
});

test("the directory store keeps the delete across a restart, and a ladder stored again removes it", async () => {
  const dir = tmp();
  try {
    const d = deps({ store: new LadderDir(dir) });
    const captured = upload(ladder(), NOW - 20);
    assert.equal((await run(ladder(), d, captured)).ok, true);
    del(d, NOW - 10);
    assert.ok(readdirSync(dir).includes(`${ACCOUNT.toBase58()}.deleted`));

    const restarted = deps({ store: new LadderDir(dir) });
    assert.equal(restarted.store.tombstone(ACCOUNT).issued, NOW - 10);
    assert.deepEqual(await run(ladder(), restarted, captured), { ok: false, status: 409, error: "deleted" });
    assert.equal((await run(ladder(), restarted, upload(ladder(), NOW))).ok, true);
    assert.ok(!readdirSync(dir).includes(`${ACCOUNT.toBase58()}.deleted`));
    const again = deps({ store: new LadderDir(dir) });
    assert.equal(again.store.tombstone(ACCOUNT), undefined);
    assert.equal(again.store.size(), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a ladder the scan loop dropped is not held back: the owner may upload the same signed ladder again", async () => {
  const d = deps({ refreshLog: new RefreshLog({ now: () => NOW }) });
  const u = upload(ladder(), NOW - 20);
  assert.equal((await run(ladder(), d, u)).ok, true);
  d.store.delete(ACCOUNT); // what the pass does with a dead ladder
  assert.equal(d.store.tombstone(ACCOUNT), undefined);
  assert.equal((await run(ladder(), d, u)).ok, true);
  // (the pass removes a dead ladder with store.delete, which records no owner delete)
});

test("a delete that removes nothing keeps nothing, and kept deletes are forgotten once no earlier message is fresh", async () => {
  const d = deps();
  assert.deepEqual(del(d, NOW), { ok: true, deleted: false });
  assert.equal(d.store.tombstone(ACCOUNT), undefined, "a delete with no ladder held records nothing");
  assert.equal((await run(ladder(), d)).ok, true);
  del(d, NOW);
  assert.equal(d.store.tombstone(ACCOUNT).issued, NOW);
  assert.equal(d.store.pruneDeleted(NOW + 660, 660), 0);
  assert.equal(d.store.pruneDeleted(NOW + 661, 660), 1);
  assert.equal(d.store.tombstone(ACCOUNT), undefined);
});

test("a delete signed before the held ladder's upload time keeps nothing, so the ladder stays and can be replaced", async () => {
  const d = deps();
  assert.equal((await run(ladder(), d, upload(ladder(), NOW - 5))).ok, true);
  assert.deepEqual(del(d, NOW - 6), { ok: true, deleted: false });
  assert.equal(d.store.tombstone(ACCOUNT), undefined);
  assert.notEqual(d.store.get(ACCOUNT), undefined);
});

// ---- 2. Read-mark start-up check

test("read marks are saved, so a read signature accepted before a restart is refused after it", async () => {
  const dir = tmp();
  try {
    const d1 = deps({ state: new ApiStateFile(dir), refreshLog: new RefreshLog({ now: () => NOW }) });
    const s1 = await serve(d1);
    assert.equal((await run(ladder(), d1)).ok, true);
    d1.clock.now = NOW + 100;
    assert.equal(await s1.read(NOW + 90), 200);
    saveApiState(d1); // the service stopping
    await s1.close();

    const d2 = deps({ store: d1.store, state: new ApiStateFile(dir), refreshLog: d1.refreshLog, now: NOW + 101 });
    const s2 = await serve(d2);
    try {
      assert.equal(await s2.read(NOW + 90), 401, "replayed after the restart");
      assert.equal(await s2.read(NOW + 89), 401);
      assert.equal(await s2.read(NOW + 91), 200, "a later signature still reads");
    } finally {
      await s2.close();
    }
    const text = readFileSync(join(dir, "api-state.json"), "utf8");
    assert.ok(text.includes(ACCOUNT.toBase58()));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("with no saved read marks, owner reads signed up to a minute after the start are refused, and later ones accepted", async () => {
  const dir = tmp();
  try {
    const store = new MemoryLadderStore();
    const log = new RefreshLog({ now: () => NOW });
    const d0 = deps({ store, refreshLog: log });
    assert.equal((await run(ladder(), d0)).ok, true);

    const d1 = deps({ store, refreshLog: log, state: new ApiStateFile(dir) });
    const s1 = await serve(d1);
    try {
      assert.equal(await s1.read(NOW - 5), 401, "signed before the start");
      assert.equal(await s1.read(NOW + 60), 401, "inside the skew after the start");
      d1.clock.now = NOW + 61;
      assert.equal(await s1.read(NOW + 61), 200, "signed after the cut-off");
    } finally {
      saveApiState(d1); // the service stopping
      await s1.close();
    }
    // The cut-off is saved, so the next restart keeps it rather than moving it.
    const d2 = deps({ store, refreshLog: log, state: new ApiStateFile(dir), now: NOW + 62 });
    const s2 = await serve(d2);
    try {
      assert.equal(await s2.read(NOW + 60), 401, "not later than the last accepted read");
      assert.equal(await s2.read(NOW + 62), 200);
    } finally {
      await s2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unreadable saved read marks warn the operator and refuse owner reads signed up to a minute after the start", async () => {
  const dir = tmp();
  try {
    const store = new MemoryLadderStore();
    const log = new RefreshLog({ now: () => NOW });
    assert.equal((await run(ladder(), deps({ store, refreshLog: log }))).ok, true);
    writeFileSync(join(dir, "api-state.json"), "{not json");
    const warnings = [];
    const d = { ...deps({ store, refreshLog: log, state: new ApiStateFile(dir) }), warn: (m) => warnings.push(m) };
    const s = await serve(d);
    try {
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /saved read marks could not be read/);
      assert.equal(await s.read(NOW), 401);
      assert.equal(await s.read(NOW + 60), 401);
      d.clock.now = NOW + 61;
      assert.equal(await s.read(NOW + 61), 200);
    } finally {
      await s.close();
    }
    const saved = JSON.parse(readFileSync(join(dir, "api-state.json"), "utf8"));
    assert.equal(saved.floor, NOW + 60, "the cut-off replaced the unreadable file");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("saved read marks with a malformed entry count as unreadable", async () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "api-state.json"), JSON.stringify({ v: 1, salt: "00".repeat(32), marks: [[ACCOUNT.toBase58(), "soon"]] }));
    assert.equal(new ApiStateFile(dir).loadMarks().status, "bad");
    writeFileSync(join(dir, "api-state.json"), JSON.stringify({ v: 1, salt: "00".repeat(32), marks: [[ACCOUNT.toBase58(), NOW]] }));
    assert.deepEqual(new ApiStateFile(dir).loadMarks(), { status: "ok", marks: [[ACCOUNT.toBase58(), NOW]] });
    assert.equal(new ApiStateFile(tmp()).loadMarks().status, "none");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 3. Persistent limiter state

test("the per-owner upload limit survives a restart, and rolls over after its window", async () => {
  const dir = tmp();
  try {
    const store = new MemoryLadderStore();
    const d1 = deps({ store, state: new ApiStateFile(dir), config: { maxUploadsPerOwner: 2 } });
    const s1 = await serve(d1);
    const l = ladder();
    assert.equal((await s1.post(upload(l, NOW))).status, 201);
    assert.equal((await s1.post(upload(l, NOW))).status, 200);
    assert.equal((await s1.post(upload(l, NOW))).status, 429);
    saveApiState(d1);
    await s1.close();

    const d2 = deps({ store, state: new ApiStateFile(dir), config: { maxUploadsPerOwner: 2 } });
    const s2 = await serve(d2);
    try {
      assert.equal((await s2.post(upload(l, NOW))).status, 429, "still refused after the restart");
      d2.clock.now = NOW + 601;
      assert.equal((await s2.post(upload(l, NOW + 601))).status, 200, "a new window");
    } finally {
      await s2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the per-address upload limit survives a restart, and the saved file holds no address", async () => {
  const dir = tmp();
  try {
    const d1 = deps({ state: new ApiStateFile(dir), config: { maxUploadsPerIp: 1 } });
    const s1 = await serve(d1);
    const l = ladder();
    assert.equal((await s1.post(upload(l, NOW))).status, 201);
    assert.equal((await s1.post(upload(l, NOW))).status, 429);
    saveApiState(d1); // the service stopping
    await s1.close();

    const text = readFileSync(join(dir, "api-state.json"), "utf8");
    assert.ok(!text.includes("127.0.0.1"), "addresses are stored as keyed hashes");
    const d2 = deps({ store: d1.store, state: new ApiStateFile(dir), config: { maxUploadsPerIp: 1 } });
    const s2 = await serve(d2);
    try {
      assert.equal((await s2.post(upload(l, NOW))).status, 429, "still refused after the restart");
      d2.clock.now = NOW + 601;
      assert.equal((await s2.post(upload(l, NOW + 601))).status, 200);
    } finally {
      await s2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("wrong operator-token counts survive a restart", async () => {
  const dir = tmp();
  try {
    const store = new MemoryLadderStore();
    const log = new RefreshLog({ now: () => NOW });
    assert.equal((await run(ladder(), deps({ store, refreshLog: log }))).ok, true);
    const wrong = (s) => fetch(`${s.base}/v1/ladder/${ACCOUNT.toBase58()}`, { headers: { authorization: "Bearer wrong" } }).then((r) => r.status);
    const right = (s) => fetch(`${s.base}/v1/ladder/${ACCOUNT.toBase58()}`, { headers: { authorization: `Bearer ${TOKEN}` } }).then((r) => r.status);
    const d1 = deps({ store, refreshLog: log, state: new ApiStateFile(dir), config: { operatorToken: TOKEN, maxTokenFailuresPerIp: 2 } });
    const s1 = await serve(d1);
    assert.equal(await wrong(s1), 401);
    assert.equal(await wrong(s1), 401);
    assert.equal(await right(s1), 429);
    saveApiState(d1); // the service stopping
    await s1.close();
    const d2 = deps({ store, refreshLog: log, state: new ApiStateFile(dir), config: { operatorToken: TOKEN, maxTokenFailuresPerIp: 2 } });
    const s2 = await serve(d2);
    try {
      assert.equal(await right(s2), 429, "still refused after the restart");
    } finally {
      await s2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("without a state store nothing is written and limits live in memory only", async () => {
  const d = deps({ config: { maxUploadsPerOwner: 1 } });
  const s = await serve(d);
  try {
    assert.equal((await s.post(upload(ladder(), NOW))).status, 201);
    assert.equal((await s.post(upload(ladder(), NOW))).status, 429);
  } finally {
    await s.close();
  }
  saveApiState(d);
});

// ---- 4. A delete that lands while an upload is being checked (W-M1)

/** A gate an async stand-in waits at: `entered` resolves once something is waiting, `release()` lets it go. */
function gated() {
  let release, enter;
  const gate = new Promise((r) => { release = r; });
  const entered = new Promise((r) => { enter = r; });
  return { gate, release, entered, enter };
}
const DELETED = { ok: false, status: 409, error: "deleted" };

test("W-M1: a delete during a replacement's chain read is not undone by the replacement", async () => {
  const g = gated();
  const d = deps({ load: async () => { g.enter(); await g.gate; return chainState(); } });
  d.store.put(encodeLadder(ladder()), NOW - 100);
  const u2 = upload(ladder({ depth: 3 }), NOW - 50);
  const pending = checkUpload(u2.enc, u2.issued, u2.sig, d);
  await g.entered;
  assert.deepEqual(del(d, NOW), { ok: true, deleted: true });
  g.release();
  assert.deepEqual(await pending, DELETED, "refused like any upload signed before the delete");
  assert.equal(d.store.get(ACCOUNT), undefined, "still deleted");
  assert.equal(d.store.tombstone(ACCOUNT)?.issued, NOW, "the kept delete is still there");
});

test("W-M1: a delete during a replacement's proof checks is not undone by the replacement", async () => {
  const g = gated();
  const d = deps({ verify: async () => { g.enter(); await g.gate; return true; } });
  d.store.put(encodeLadder(ladder()), NOW - 100);
  const u2 = upload(ladder({ depth: 3 }), NOW - 50);
  const pending = checkUpload(u2.enc, u2.issued, u2.sig, d);
  await g.entered;
  assert.deepEqual(del(d, NOW), { ok: true, deleted: true });
  g.release();
  assert.deepEqual(await pending, DELETED);
  assert.equal(d.store.get(ACCOUNT), undefined);
  assert.equal(d.store.tombstone(ACCOUNT)?.issued, NOW);
});

test("W-M1: the same ladder sent again during a delete does not bring it back either", async () => {
  const g = gated();
  const d = deps({ load: async () => { g.enter(); await g.gate; return chainState(); } });
  d.store.put(encodeLadder(ladder()), NOW - 100);
  const u2 = upload(ladder(), NOW - 50);
  const pending = checkUpload(u2.enc, u2.issued, u2.sig, d);
  await g.entered;
  assert.deepEqual(del(d, NOW), { ok: true, deleted: true });
  g.release();
  assert.deepEqual(await pending, DELETED);
  assert.equal(d.store.get(ACCOUNT), undefined);
});

test("W-M1: a replacement signed after the delete still stores, and clears the kept delete", async () => {
  const g = gated();
  const d = deps({ load: async () => { g.enter(); await g.gate; return chainState(); } });
  d.store.put(encodeLadder(ladder()), NOW - 100);
  const u2 = upload(ladder({ depth: 3 }), NOW - 50);
  const pending = checkUpload(u2.enc, u2.issued, u2.sig, d);
  await g.entered;
  assert.deepEqual(del(d, NOW - 70), { ok: true, deleted: true });
  g.release();
  const r = await pending;
  assert.equal(r.ok, true, "the owner uploaded after signing that delete");
  assert.equal(r.replaced, false, "the ladder it replaced was deleted meanwhile");
  assert.notEqual(d.store.get(ACCOUNT), undefined);
  assert.equal(d.store.tombstone(ACCOUNT), undefined);
});

test("W-M1: a delete during the owner's first upload leaves nothing stored", async () => {
  const g = gated();
  const d = deps({ load: async () => { g.enter(); await g.gate; return chainState(); } });
  const u = upload(ladder(), NOW - 5);
  const pending = checkUpload(u.enc, u.issued, u.sig, d);
  await g.entered;
  assert.equal(d.store.get(ACCOUNT), undefined, "no ladder yet");
  assert.deepEqual(del(d, NOW), { ok: true, deleted: false }, "the answer is the one a delete of nothing gets");
  g.release();
  assert.deepEqual(await pending, DELETED);
  assert.equal(d.store.get(ACCOUNT), undefined);
  assert.equal(d.store.tombstone(ACCOUNT)?.issued, NOW);
});

test("W-M1: a delete during the first upload's proof checks leaves nothing stored", async () => {
  const g = gated();
  const d = deps({ verify: async () => { g.enter(); await g.gate; return true; } });
  const u = upload(ladder(), NOW - 5);
  const pending = checkUpload(u.enc, u.issued, u.sig, d);
  await g.entered;
  assert.deepEqual(del(d, NOW), { ok: true, deleted: false });
  g.release();
  assert.deepEqual(await pending, DELETED);
  assert.equal(d.store.get(ACCOUNT), undefined);
});

test("W-M1: a delete signed before the first upload, or by someone else, does not stop it", async () => {
  const g = gated();
  const d = deps({ load: async () => { g.enter(); await g.gate; return chainState(); } });
  const u = upload(ladder(), NOW - 5);
  const pending = checkUpload(u.enc, u.issued, u.sig, d);
  await g.entered;
  const other = Keypair.generate();
  assert.deepEqual(checkDelete(ACCOUNT, NOW, sign(delMsg(NOW), other), d, other.publicKey), { ok: true, deleted: false });
  assert.equal(d.store.tombstone(ACCOUNT), undefined, "a stranger's delete of someone else's account keeps nothing");
  assert.deepEqual(del(d, NOW - 10), { ok: true, deleted: false });
  assert.equal(d.store.tombstone(ACCOUNT), undefined, "a delete signed before the upload keeps nothing");
  g.release();
  assert.equal((await pending).ok, true);
  assert.notEqual(d.store.get(ACCOUNT), undefined);
});

test("W-M1: a delete signed with no upload in flight keeps nothing (a stranger cannot plant one)", () => {
  const d = deps();
  assert.deepEqual(del(d, NOW), { ok: true, deleted: false });
  assert.equal(d.store.tombstone(ACCOUNT), undefined);
});

test("W-M1: over HTTP, a delete during a first upload's proof checks is durable before its 204, and the upload answers 409 deleted", async () => {
  const dir = tmp();
  try {
    const g = gated();
    const d = deps({ store: new LadderDir(dir), verify: async () => { g.enter(); await g.gate; return true; } });
    const s = await serve(d);
    try {
      const post = s.post(upload(ladder(), NOW - 5));
      await g.entered;
      const r = await fetch(`${s.base}/v1/ladder/${ACCOUNT.toBase58()}`, {
        method: "DELETE",
        headers: { "x-ringside-issued": String(NOW), "x-ringside-signature": sign(delMsg(NOW)), "x-ringside-owner": ownerKp.publicKey.toBase58() },
      });
      assert.equal(r.status, 204);
      // Read back from the disk the moment the 204 has arrived: no timer has had a chance to run.
      assert.equal(new LadderDir(dir).tombstone(ACCOUNT)?.issued, NOW, "the delete is on disk before it is acknowledged");
      g.release();
      const resp = await post;
      assert.equal(resp.status, 409);
      assert.deepEqual(await resp.json(), { error: "deleted" });
    } finally {
      await s.close();
    }
    assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith(".rswl")), [], "no ladder file");
    assert.equal(new LadderDir(dir).get(ACCOUNT), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W-M1: over HTTP, a delete during a replacement is durable before its 204 and the ladder stays gone after a restart", async () => {
  const dir = tmp();
  try {
    const g = gated();
    const store = new LadderDir(dir);
    store.put(encodeLadder(ladder()), NOW - 100);
    const d = deps({ store, load: async () => { g.enter(); await g.gate; return chainState(); } });
    const s = await serve(d);
    try {
      const post = s.post(upload(ladder({ depth: 3 }), NOW - 50));
      await g.entered;
      const r = await fetch(`${s.base}/v1/ladder/${ACCOUNT.toBase58()}`, {
        method: "DELETE",
        headers: { "x-ringside-issued": String(NOW), "x-ringside-signature": sign(delMsg(NOW)), "x-ringside-owner": ownerKp.publicKey.toBase58() },
      });
      assert.equal(r.status, 204);
      const onDisk = new LadderDir(dir);
      assert.equal(onDisk.tombstone(ACCOUNT)?.issued, NOW);
      assert.equal(onDisk.get(ACCOUNT), undefined);
      g.release();
      assert.equal((await post).status, 409);
    } finally {
      await s.close();
    }
    const after = new LadderDir(dir);
    assert.equal(after.get(ACCOUNT), undefined, "deleted after a restart too");
    assert.equal(after.tombstone(ACCOUNT)?.issued, NOW);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W-L1: a kept delete only applies to uploads from the owner who signed it", async () => {
  const d = deps();
  d.store.markDeleted(ACCOUNT, NOW, ownerKp.publicKey);
  const stranger = Keypair.generate();
  const r = await run(ladder({ owner: stranger.publicKey }), d, upload(ladder({ owner: stranger.publicKey }), NOW - 5, stranger));
  assert.deepEqual(r, { ok: false, status: 409, error: "owner" }, "refused by the chain check, not by the kept delete");
});

test("the store keeps a delete when a ladder signed at or before it is put (defence in depth)", () => {
  const store = new MemoryLadderStore();
  store.markDeleted(ACCOUNT, NOW, ownerKp.publicKey);
  store.put(encodeLadder(ladder()), NOW - 1);
  assert.equal(store.tombstone(ACCOUNT)?.issued, NOW, "an older ladder does not erase it");
  store.put(encodeLadder(ladder()), NOW + 1);
  assert.equal(store.tombstone(ACCOUNT), undefined, "a newer one does");
});

// ---- 5. What a request writes to api-state.json (W-M2)

/** The real state file with its writes counted: `sync` (the request thread blocks) and `async` (off it). */
function countedState(dir) {
  const real = new ApiStateFile(dir);
  const c = {
    sync: 0, async: 0,
    get total() { return this.sync + this.async; },
    loadMarks: () => real.loadMarks(),
    loadLimiters: () => real.loadLimiters(),
    keyFor: (k, v) => real.keyFor(k, v),
    wasOpen: () => real.wasOpen(),
    save: (s) => { c.sync++; return real.save(s); },
    saveAsync: (s) => { c.async++; return real.saveAsync(s); },
  };
  return c;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FAST = { stateSaveMs: 30, stateLimiterSaveMs: 30 };
const savedFile = (dir) => JSON.parse(readFileSync(join(dir, "api-state.json"), "utf8"));
const junkPost = (s) => fetch(`${s.base}/v1/ladder`, { method: "POST", body: "junk", headers: { "x-ringside-issued": String(NOW), "x-ringside-signature": "x" } }).then((r) => r.status);

test("W-M2: junk requests write nothing while the debounce window is open", async () => {
  const dir = tmp();
  try {
    const st = countedState(dir);
    const d = deps({ state: st, config: { stateSaveMs: 5_000, stateLimiterSaveMs: 5_000 } });
    const s = await serve(d);
    try {
      const base = st.total;
      const codes = await Promise.all(Array.from({ length: 100 }, () => junkPost(s)));
      assert.ok(codes.every((c) => c === 400 || c === 429));
      assert.equal(st.total, base, "no request wrote the file");
    } finally {
      await s.close();
      saveApiState(d);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W-M2: a refusal that changed nothing (429) never makes the state dirty", async () => {
  const dir = tmp();
  try {
    const st = countedState(dir);
    const d = deps({ state: st, config: { ...FAST, maxUploadsPerIp: 1 } });
    const s = await serve(d);
    try {
      assert.equal(await junkPost(s), 400, "the first request spends the address's one token");
      await sleep(150);
      const settled = st.total;
      const codes = await Promise.all(Array.from({ length: 60 }, () => junkPost(s)));
      assert.ok(codes.every((c) => c === 429));
      await sleep(150);
      assert.equal(st.total, settled, "60 refusals, no write");
    } finally {
      await s.close();
      saveApiState(d);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W-M2: a burst of accepted reads coalesces into one write, made off the request thread", async () => {
  const dir = tmp();
  try {
    const st = countedState(dir);
    const log = new RefreshLog({ now: () => NOW });
    const store = new MemoryLadderStore();
    assert.equal((await run(ladder(), deps({ store, refreshLog: log }))).ok, true);
    const d = deps({ store, refreshLog: log, state: st, config: { stateSaveMs: 700, stateLimiterSaveMs: 700, maxReadsPerIp: 1000 } });
    const s = await serve(d);
    try {
      d.clock.now = NOW + 300;
      const before = { sync: st.sync, async: st.async };
      for (let i = 0; i < 40; i++) assert.equal(await s.read(NOW + 100 + i), 200);
      assert.deepEqual({ sync: st.sync, async: st.async }, before, "40 accepted reads, still no write");
      await sleep(900);
      assert.equal(st.sync, before.sync, "nothing wrote on the request thread");
      assert.equal(st.async, before.async + 1, "one coalesced write");
      assert.deepEqual(savedFile(dir).marks, [[ACCOUNT.toBase58(), NOW + 139]], "holding the latest mark");
    } finally {
      await s.close();
      saveApiState(d);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W-M2: the service's stop saves what is pending at once, and an older write still in flight cannot undo it", async () => {
  const dir = tmp();
  try {
    const st = countedState(dir);
    const log = new RefreshLog({ now: () => NOW });
    const store = new MemoryLadderStore();
    assert.equal((await run(ladder(), deps({ store, refreshLog: log }))).ok, true);
    const d = deps({ store, refreshLog: log, state: st, config: { stateSaveMs: 1, stateLimiterSaveMs: 1, maxReadsPerIp: 1000 } });
    const s = await serve(d);
    try {
      d.clock.now = NOW + 300;
      assert.equal(await s.read(NOW + 100), 200);
      await sleep(10); // the write for this mark has started
      assert.equal(await s.read(NOW + 101), 200);
      saveApiState(d); // stop
      await sleep(150); // let the first write finish
      const f = savedFile(dir);
      assert.deepEqual(f.marks, [[ACCOUNT.toBase58(), NOW + 101]], "the stop's copy is the one on disk");
      assert.equal(f.open, undefined, "marked as stopped cleanly");
      const n = st.total;
      await sleep(100);
      assert.equal(st.total, n, "nothing is written after the stop");
    } finally {
      await s.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W-M2: after a crash inside the debounce window, reads signed up to a minute after the restart are refused, so no lost mark can be replayed", async () => {
  const dir = tmp();
  try {
    const log = new RefreshLog({ now: () => NOW });
    const store = new MemoryLadderStore();
    assert.equal((await run(ladder(), deps({ store, refreshLog: log }))).ok, true);
    // First run: a read accepted at NOW+100 whose mark is still inside the debounce window when the process dies (no stop, no flush).
    const d1 = deps({ store, refreshLog: log, state: new ApiStateFile(dir), config: { stateSaveMs: 60_000, stateLimiterSaveMs: 60_000 } });
    const s1 = await serve(d1);
    d1.clock.now = NOW + 161;
    assert.equal(await s1.read(NOW + 162), 200);
    await s1.close();
    assert.equal(savedFile(dir).open, true, "the file says the last run did not stop cleanly");

    const d2 = deps({ store, refreshLog: log, state: new ApiStateFile(dir), now: NOW + 170 });
    const s2 = await serve(d2);
    try {
      assert.equal(await s2.read(NOW + 162), 401, "the lost read cannot be replayed");
      assert.equal(await s2.read(NOW + 200), 401, "signed inside the minute after the restart");
      assert.equal(await s2.read(NOW + 230), 401, "up to the cut-off: start + 60");
      d2.clock.now = NOW + 231;
      assert.equal(await s2.read(NOW + 231), 200, "after it, reads work again");
    } finally {
      await s2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W-M2: after a clean stop, marks are kept and there is no extra cut-off", async () => {
  const dir = tmp();
  try {
    const log = new RefreshLog({ now: () => NOW });
    const store = new MemoryLadderStore();
    assert.equal((await run(ladder(), deps({ store, refreshLog: log }))).ok, true);
    const d1 = deps({ store, refreshLog: log, state: new ApiStateFile(dir) });
    const s1 = await serve(d1);
    d1.clock.now = NOW + 161;
    assert.equal(await s1.read(NOW + 162), 200);
    saveApiState(d1);
    await s1.close();
    const d2 = deps({ store, refreshLog: log, state: new ApiStateFile(dir), now: NOW + 170 });
    const s2 = await serve(d2);
    try {
      assert.equal(await s2.read(NOW + 162), 401, "the mark survived");
      assert.equal(await s2.read(NOW + 163), 200, "no cut-off after a clean stop");
    } finally {
      await s2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W-M2: a delete is on disk before its 204 whatever the state of the debounce timers", async () => {
  const dir = tmp();
  try {
    const store = new LadderDir(dir);
    store.put(encodeLadder(ladder()), NOW - 100);
    const d = deps({ store, state: new ApiStateFile(dir), config: { stateSaveMs: 60_000, stateLimiterSaveMs: 60_000 } });
    const s = await serve(d);
    try {
      const r = await fetch(`${s.base}/v1/ladder/${ACCOUNT.toBase58()}`, {
        method: "DELETE",
        headers: { "x-ringside-issued": String(NOW), "x-ringside-signature": sign(delMsg(NOW)), "x-ringside-owner": ownerKp.publicKey.toBase58() },
      });
      assert.equal(r.status, 204);
      const fresh = new LadderDir(dir);
      assert.equal(fresh.tombstone(ACCOUNT)?.issued, NOW);
      assert.equal(fresh.get(ACCOUNT), undefined);
    } finally {
      await s.close();
      saveApiState(d);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W-M2: ApiStateFile.saveAsync writes the same file as save, atomically, and leaves no temp file", async () => {
  const dir = tmp();
  try {
    const f = new ApiStateFile(dir);
    await f.saveAsync({ marks: [[ACCOUNT.toBase58(), NOW]], limiters: { ip: [], owner: [], tokenFails: [], failed: [] }, open: true });
    assert.deepEqual(savedFile(dir).marks, [[ACCOUNT.toBase58(), NOW]]);
    assert.equal(savedFile(dir).open, true);
    assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith(".tmp")), []);
    assert.equal(new ApiStateFile(dir).wasOpen(), true);
    f.save({ marks: [], limiters: { ip: [], owner: [], tokenFails: [], failed: [] } });
    assert.equal(new ApiStateFile(dir).wasOpen(), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 6. A delete that lands while a paid upload is being checked or paid for (W-M1, credits)

/** Credits "ok-<n>"; `spend` waits at `hold` when one is given, so a test can delete while the payment is in flight. */
function creditsWith(hold) {
  const burned = new Set();
  return {
    burned,
    check: (h) => (h?.startsWith("ok-") ? { ok: true } : { ok: false, status: 403, code: "credit_invalid" }),
    spend: async (h) => {
      if (hold) { hold.enter(); await hold.gate; }
      burned.add(h);
      return { ok: true };
    },
  };
}
const paid = (d, v) => ({ ...d, credits: { verifier: v, perUpload: 1 } });

test("W-M1 (credits): a delete during the proof checks of a paid replacement costs no credits and the ladder stays gone", async () => {
  const g = gated();
  const v = creditsWith();
  const d = paid(deps({ verify: async () => { g.enter(); await g.gate; return true; } }), v);
  d.store.put(encodeLadder(ladder()), NOW - 100);
  const u2 = upload(ladder({ depth: 3 }), NOW - 50);
  const pending = checkUpload(u2.enc, u2.issued, u2.sig, d, undefined, "ok-1");
  await g.entered;
  assert.deepEqual(del(d, NOW), { ok: true, deleted: true });
  g.release();
  assert.deepEqual(await pending, DELETED);
  assert.equal(v.burned.size, 0, "refused before the payment");
  assert.equal(d.store.get(ACCOUNT), undefined);
});

test("W-M1 (credits): a delete while the payment is awaited still wins over the replacement", async () => {
  const g = gated();
  const v = creditsWith(g);
  const d = paid(deps(), v);
  d.store.put(encodeLadder(ladder()), NOW - 100);
  const u2 = upload(ladder({ depth: 3 }), NOW - 50);
  const pending = checkUpload(u2.enc, u2.issued, u2.sig, d, undefined, "ok-1");
  await g.entered;
  assert.deepEqual(del(d, NOW), { ok: true, deleted: true });
  g.release();
  assert.deepEqual(await pending, DELETED);
  assert.equal(d.store.get(ACCOUNT), undefined, "deleted, though the credit was spent (it cannot be taken back)");
  assert.equal(d.store.tombstone(ACCOUNT)?.issued, NOW);
});

test("W-M1 (credits): the same ladder sent again, deleted while its payment is awaited, is refused and not stored unchecked", async () => {
  const g = gated();
  const v = creditsWith(g);
  const d = paid(deps(), v);
  d.store.put(encodeLadder(ladder()), NOW - 100);
  const u2 = upload(ladder(), NOW - 50);
  const pending = checkUpload(u2.enc, u2.issued, u2.sig, d, undefined, "ok-1");
  await g.entered;
  assert.deepEqual(del(d, NOW), { ok: true, deleted: true });
  g.release();
  assert.deepEqual(await pending, DELETED);
  assert.equal(d.store.get(ACCOUNT), undefined);
});

test("W-M1 (credits): a delete during the owner's first paid upload, while its payment is awaited, leaves nothing stored", async () => {
  const g = gated();
  const v = creditsWith(g);
  const d = paid(deps(), v);
  const u = upload(ladder(), NOW - 5);
  const pending = checkUpload(u.enc, u.issued, u.sig, d, undefined, "ok-1");
  await g.entered;
  assert.deepEqual(del(d, NOW), { ok: true, deleted: false });
  g.release();
  assert.deepEqual(await pending, DELETED);
  assert.equal(d.store.get(ACCOUNT), undefined);
  assert.equal(d.store.tombstone(ACCOUNT)?.issued, NOW);
});

// ---- 7. Fix round 1: what a delete during an upload may write (F4-M1, F4-L1, F4-L2, F4-L3, F4-L4, F4-I1)

/** A store that counts tombstone writes. */
class CountingStore extends MemoryLadderStore {
  writes = 0;
  markDeleted(account, issued, owner) { const before = this.tombstone(account); super.markDeleted(account, issued, owner); if (this.tombstone(account) !== before) this.writes++; }
}
const strangerDelete = (d, kp, issued) => checkDelete(ACCOUNT, issued, sign(delMsg(issued), kp), d, kp.publicKey);
const strangerLadder = (kp) => ladder({ owner: kp.publicKey });

test("F4-M1: deletes by someone who does not own the account write nothing, however many arrive during their upload", async () => {
  const dir = tmp();
  try {
    const g = gated();
    const store = new LadderDir(dir);
    const d = deps({ store, load: async () => { g.enter(); await g.gate; return chainState(); } });
    const kp = Keypair.generate();
    const u = upload(strangerLadder(kp), NOW - 5, kp);
    const pending = checkUpload(u.enc, u.issued, u.sig, d);
    await g.entered;
    for (let i = 0; i < 50; i++) assert.deepEqual(strangerDelete(d, kp, NOW - 5 + i), { ok: true, deleted: false });
    assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith(".deleted")), [], "nothing on disk");
    assert.equal(store.tombstone(ACCOUNT), undefined);
    g.release();
    assert.equal((await pending).error, "owner", "the chain says it is not theirs");
    assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith(".deleted")), [], "nothing on disk afterwards either");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F4-M1: an owner's burst of deletes during one upload writes the tombstone once", async () => {
  const g = gated();
  const store = new CountingStore();
  const d = deps({ store, verify: async () => { g.enter(); await g.gate; return true; } });
  const u = upload(ladder(), NOW - 70);
  const pending = checkUpload(u.enc, u.issued, u.sig, d);
  await g.entered; // the chain has shown the signer owns the account
  for (let i = 0; i < 30; i++) assert.deepEqual(del(d, NOW - 60 + i), { ok: true, deleted: false });
  assert.equal(store.writes, 1, "one write for 30 deletes");
  g.release();
  assert.deepEqual(await pending, DELETED);
  assert.equal(store.writes, 1, "and refusing the upload writes nothing more");
  assert.equal(store.tombstone(ACCOUNT)?.issued, NOW - 60, "the first delete's time is kept: it already refuses this upload and any older one");
});

test("F4-M1: a delete before the chain has confirmed the owner is kept when it does, once", async () => {
  const g = gated();
  const store = new CountingStore();
  const d = deps({ store, load: async () => { g.enter(); await g.gate; return chainState(); } });
  const u = upload(ladder(), NOW - 5);
  const pending = checkUpload(u.enc, u.issued, u.sig, d);
  await g.entered;
  for (let i = 0; i < 10; i++) del(d, NOW - 4 + i);
  assert.equal(store.writes, 0, "nothing is written for a signer the chain has not confirmed");
  g.release();
  assert.deepEqual(await pending, DELETED);
  assert.equal(store.writes, 1);
  assert.equal(store.tombstone(ACCOUNT)?.issued, NOW + 5, "the latest delete the upload saw");
});

test("F4-L1: a stranger cannot take the owner's slot, so the owner's first-upload delete is on disk at its 204 and holds after a crash", async () => {
  const dir = tmp();
  try {
    const g = gated(), g2 = gated();
    const store = new LadderDir(dir);
    let calls = 0;
    const d = deps({ store, load: async () => { if (calls++ === 0) { g.enter(); await g.gate; } return chainState(); }, verify: async () => { g2.enter(); await g2.gate; return true; } });
    const kp = Keypair.generate();
    const us = upload(strangerLadder(kp), NOW - 5, kp);
    const ps = checkUpload(us.enc, us.issued, us.sig, d);
    await g.entered;
    strangerDelete(d, kp, NOW + 30);
    const captured = upload(ladder(), NOW - 5);
    const po = checkUpload(captured.enc, captured.issued, captured.sig, d);
    g.release();
    await g2.entered;
    assert.equal((await ps).error, "owner");
    assert.deepEqual(del(d, NOW), { ok: true, deleted: false });
    const onDisk = new LadderDir(dir).tombstone(ACCOUNT);
    assert.equal(onDisk?.issued, NOW, "the owner's delete, at the owner's time");
    assert.ok(onDisk.owner.equals(ownerKp.publicKey));
    // The process dies here. After a restart the captured upload is refused.
    const d2 = deps({ store: new LadderDir(dir) });
    assert.deepEqual(await run(ladder(), d2, captured), DELETED);
    g2.release();
    await po;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F4-L2: a replacement that stays in flight past the pruning of the delete is still refused", async () => {
  const g = gated();
  const d = deps({ load: async () => { g.enter(); await g.gate; return chainState(); } });
  d.store.put(encodeLadder(ladder()), NOW - 100);
  const u2 = upload(ladder({ depth: 3 }), NOW - 50);
  const pending = checkUpload(u2.enc, u2.issued, u2.sig, d);
  await g.entered;
  assert.deepEqual(del(d, NOW), { ok: true, deleted: true });
  assert.equal(d.store.pruneDeleted(NOW + 700, 660), 1, "the kept delete is forgotten");
  g.release();
  assert.deepEqual(await pending, DELETED);
  assert.equal(d.store.get(ACCOUNT), undefined);
});

test("F4-L3: if the start-up write fails, owner reads are refused until a write succeeds, so a crash cannot leave a clean-looking file", async () => {
  const dir = tmp();
  try {
    const log = new RefreshLog({ now: () => NOW });
    const store = new MemoryLadderStore();
    assert.equal((await run(ladder(), deps({ store, refreshLog: log }))).ok, true);
    // A clean file from the last run, then a start whose writes fail at first.
    const first = deps({ store, refreshLog: log, state: new ApiStateFile(dir) });
    saveApiState(first);
    const real = new ApiStateFile(dir);
    let failing = true;
    const st = {
      loadMarks: () => real.loadMarks(), loadLimiters: () => real.loadLimiters(), keyFor: (k, v) => real.keyFor(k, v), wasOpen: () => real.wasOpen(),
      save: (x) => { if (failing) throw new Error("read-only"); return real.save(x); },
      saveAsync: async (x) => { if (failing) throw new Error("read-only"); return real.saveAsync(x); },
    };
    const warnings = [];
    const d = { ...deps({ store, refreshLog: log, state: st, config: { stateSaveMs: 40, stateLimiterSaveMs: 40, maxReadsPerIp: 1000 } }), warn: (m) => warnings.push(m) };
    const s = await serve(d);
    try {
      d.clock.now = NOW + 200;
      assert.equal(await s.read(NOW + 200), 401, "refused while the file cannot be written");
      assert.equal(warnings.length >= 1, true);
      failing = false;
      await sleep(250);
      assert.equal(await s.read(NOW + 201), 200, "accepted once a write has gone through");
      assert.equal(savedFile(dir).open, true);
    } finally {
      await s.close();
      saveApiState(d);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F4-I1: after a write, limiter-only changes wait the limiter delay, not the read delay", async () => {
  const dir = tmp();
  try {
    const st = countedState(dir);
    const d = deps({ state: st, config: { stateSaveMs: 20, stateLimiterSaveMs: 400, maxUploadsPerIp: 100_000 } });
    const s = await serve(d);
    try {
      const base = st.async;
      const end = Date.now() + 900;
      while (Date.now() < end) { await junkPost(s); }
      assert.ok(st.async - base <= 3, `writes in 900 ms: ${st.async - base}`);
    } finally {
      await s.close();
      saveApiState(d);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F4-L4 (credits): the same ladder sent again after a delete signed earlier, which lands during the payment, is told it changed, not that it was deleted", async () => {
  const g = gated();
  const v = creditsWith(g);
  const d = paid(deps(), v);
  d.store.put(encodeLadder(ladder()), NOW - 100);
  const u2 = upload(ladder(), NOW);
  const pending = checkUpload(u2.enc, u2.issued, u2.sig, d, undefined, "ok-1");
  await g.entered;
  assert.deepEqual(del(d, NOW - 50), { ok: true, deleted: true }, "another device's older delete");
  g.release();
  assert.deepEqual(await pending, { ok: false, status: 409, error: "changed" }, "nothing stored; the owner sends it again");
  assert.equal(d.store.get(ACCOUNT), undefined);
});

// ---- 8. A delete that arrives while the chain read is pending waits for it (durable before the 204)

const httpDelete = (s, issued, kp = ownerKp) => fetch(`${s.base}/v1/ladder/${ACCOUNT.toBase58()}`, {
  method: "DELETE",
  headers: { "x-ringside-issued": String(issued), "x-ringside-signature": sign(delMsg(issued), kp), "x-ringside-owner": kp.publicKey.toBase58() },
});
const settledWithin = (p, ms) => Promise.race([p.then(() => true), sleep(ms).then(() => false)]);
const tombstones = (dir) => readdirSync(dir).filter((n) => n.endsWith(".deleted"));

test("held delete: during a pending chain read the 204 waits, and arrives only after the tombstone is on disk", async () => {
  const dir = tmp();
  try {
    const g = gated();
    const d = deps({ store: new LadderDir(dir), load: async () => { g.enter(); await g.gate; return chainState(); } });
    const s = await serve(d);
    try {
      const post = s.post(upload(ladder(), NOW - 5));
      await g.entered;
      const del1 = httpDelete(s, NOW);
      assert.equal(await settledWithin(del1, 200), false, "no answer while the chain read is pending");
      assert.deepEqual(tombstones(dir), [], "nothing written yet");
      g.release();
      const r = await del1;
      assert.equal(r.status, 204);
      assert.equal(new LadderDir(dir).tombstone(ACCOUNT)?.issued, NOW, "on disk when the 204 arrives");
      assert.equal((await post).status, 409);
    } finally {
      await s.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("held delete: a stranger's delete during its own pending chain read gets the same 204 once the chain answers, and writes nothing", async () => {
  const dir = tmp();
  try {
    const g = gated();
    const d = deps({ store: new LadderDir(dir), load: async () => { g.enter(); await g.gate; return chainState(); } });
    const s = await serve(d);
    try {
      const kp = Keypair.generate();
      const post = s.post(upload(strangerLadder(kp), NOW - 5, kp));
      await g.entered;
      const del1 = httpDelete(s, NOW, kp);
      assert.equal(await settledWithin(del1, 150), false);
      g.release();
      assert.equal((await del1).status, 204, "the answer a stranger's delete always gets");
      assert.deepEqual(tombstones(dir), [], "nothing on disk");
      assert.equal((await post).status, 409);
      assert.deepEqual(tombstones(dir), []);
    } finally {
      await s.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("held delete: a chain read that fails answers 503 with Retry-After, and the upload stays refused", async () => {
  const dir = tmp();
  try {
    const g = gated();
    const d = deps({ store: new LadderDir(dir), load: async () => { g.enter(); await g.gate; throw new Error("rpc"); } });
    const s = await serve(d);
    try {
      const post = s.post(upload(ladder(), NOW - 5));
      await g.entered;
      const del1 = httpDelete(s, NOW);
      await sleep(100); // the delete has reached the server and is waiting
      g.release();
      const r = await del1;
      assert.equal(r.status, 503);
      assert.ok(Number(r.headers.get("retry-after")) > 0);
      assert.equal((await post).status, 503, "the upload ends with the chain error and stores nothing");
      assert.equal(d.store.get(ACCOUNT), undefined);
      assert.equal((await httpDelete(s, NOW + 1)).status, 204, "a retry, with nothing in flight, is answered as any delete");
    } finally {
      await s.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("held delete: past the hold limit the answer is 503 with Retry-After, and the upload is still refused when the chain answers", async () => {
  const dir = tmp();
  try {
    const g = gated();
    const d = deps({ store: new LadderDir(dir), load: async () => { g.enter(); await g.gate; return chainState(); }, config: { deleteHoldMs: 150 } });
    const s = await serve(d);
    try {
      const post = s.post(upload(ladder(), NOW - 5));
      await g.entered;
      const r = await httpDelete(s, NOW);
      assert.equal(r.status, 503);
      assert.ok(Number(r.headers.get("retry-after")) > 0);
      g.release();
      const resp = await post;
      assert.equal(resp.status, 409);
      assert.deepEqual(await resp.json(), { error: "deleted" });
      assert.equal(d.store.get(ACCOUNT), undefined);
    } finally {
      await s.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("held delete: with no upload in flight, or the chain already answered, nothing waits", async () => {
  const d = deps();
  const s = await serve(d);
  try {
    const t = Date.now();
    assert.equal((await httpDelete(s, NOW)).status, 204);
    assert.ok(Date.now() - t < 500);
  } finally {
    await s.close();
  }
});

// ---- 9. Fix round 2 (F4r1-M1, F4r1-L1, F4r1-L2, F4r1-L3)

test("F4r1-M1: an older delete during a replacement does not stop a later owner delete from writing its tombstone, and the replacement cannot be replayed", async () => {
  const dir = tmp();
  try {
    const g = gated();
    const store = new LadderDir(dir);
    store.put(encodeLadder(ladder()), NOW - 100);
    const d = deps({ store, load: async () => { g.enter(); await g.gate; return chainState(); } });
    const s = await serve(d);
    const v2 = upload(ladder({ depth: 3 }), NOW - 50);
    try {
      const post = s.post(v2);
      await g.entered;
      assert.equal((await httpDelete(s, NOW - 70)).status, 204, "an older delete (another device): it removes v1 but does not cover v2");
      assert.equal(store.tombstone(ACCOUNT)?.issued, NOW - 70);
      const later = httpDelete(s, NOW); // no ladder now: held until the chain read ends
      assert.equal(await settledWithin(later, 150), false);
      g.release();
      assert.equal((await later).status, 204);
      assert.equal(new LadderDir(dir).tombstone(ACCOUNT)?.issued, NOW, "the later delete is on disk when its 204 arrives");
      assert.equal((await post).status, 409);
      assert.equal(d.store.get(ACCOUNT), undefined);
      // The captured replacement is refused again, with the process up and after a restart.
      assert.equal((await s.post(v2)).status, 409, "replay, same process");
    } finally {
      await s.close();
    }
    const d2 = deps({ store: new LadderDir(dir) });
    assert.deepEqual(await run(ladder({ depth: 3 }), d2, v2), DELETED, "replay after a restart");
    assert.equal(d2.store.get(ACCOUNT), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F4r1-L3: a tombstone write that fails is not counted as written, so a retry writes it", async () => {
  const g = gated();
  class FlakyStore extends MemoryLadderStore {
    fail = true;
    markDeleted(a, i, o) { if (this.fail) { this.fail = false; throw new Error("disk full"); } super.markDeleted(a, i, o); }
  }
  const store = new FlakyStore();
  const d = deps({ store, verify: async () => { g.enter(); await g.gate; return true; } });
  const u = upload(ladder(), NOW - 70);
  const pending = checkUpload(u.enc, u.issued, u.sig, d);
  await g.entered;
  assert.throws(() => del(d, NOW - 60), /disk full/);
  assert.equal(store.tombstone(ACCOUNT), undefined);
  assert.deepEqual(del(d, NOW - 59), { ok: true, deleted: false });
  assert.equal(store.tombstone(ACCOUNT)?.issued, NOW - 59, "the retry wrote it");
  g.release();
  assert.deepEqual(await pending, DELETED);
});

test("F4r1-L2: at most a few deletes wait on one upload; the rest are told to retry at once", async () => {
  const g = gated();
  const d = deps({ load: async () => { g.enter(); await g.gate; return chainState(); } });
  const s = await serve(d);
  try {
    const kp = Keypair.generate();
    const post = s.post(upload(strangerLadder(kp), NOW - 5, kp));
    await g.entered;
    const all = Array.from({ length: 10 }, () => httpDelete(s, NOW, kp));
    await sleep(250);
    const early = [];
    await Promise.all(all.map((p, i) => settledWithin(p, 1).then((done) => { if (done) early.push(i); })));
    assert.equal(early.length, 6, "10 deletes, 4 wait, 6 are answered at once");
    for (const i of early) {
      const r = await all[i];
      assert.equal(r.status, 503);
      assert.ok(Number(r.headers.get("retry-after")) > 0);
    }
    g.release();
    const rest = await Promise.all(all.filter((_, i) => !early.includes(i)));
    assert.deepEqual(rest.map((r) => r.status), [204, 204, 204, 204]);
    await post;
  } finally {
    await s.close();
  }
});

// The wait used to include the queue. The chain is now read before an upload queues, so a queued upload's delete waits for nobody else's.
test("F4r1-L1: a queued owner's delete is not timed out by the queue: it is answered while the queue is still busy", async () => {
  const dir = tmp();
  try {
    const g = gated();
    const kp = Keypair.generate();
    let reads = 0; // the first upload's position is the stranger's, so it reaches its proofs
    const d = deps({ store: new LadderDir(dir), load: async () => chainState(reads++ === 0 ? { account: { owner: kp.publicKey } } : {}), verify: async () => { g.enter(); await g.gate; return true; }, config: { deleteHoldMs: 150 } });
    const s = await serve(d);
    try {
      const slow = s.post(upload(strangerLadder(kp), NOW - 5, kp)); // takes the queue's one place, its proofs being checked
      await g.entered;
      const post = s.post(upload(ladder(), NOW - 5)); // the owner's, queued behind it
      await sleep(50);
      const del1 = httpDelete(s, NOW);
      assert.equal(await settledWithin(del1, 500), true, "answered while the other upload's proofs are still being checked");
      assert.equal((await del1).status, 204);
      assert.equal(new LadderDir(dir).tombstone(ACCOUNT)?.issued, NOW);
      g.release();
      await slow;
      assert.equal((await post).status, 409);
    } finally {
      await s.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
