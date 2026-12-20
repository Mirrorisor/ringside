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
  return { a: b(64, 1), b: b(128, 2), c: b(64, 3) };
}

function ladder(over = {}) {
  const widthBps = 2500, bandBps = 1000, depth = over.depth ?? 2;
  const stepBps = maxStepBps(widthBps);
  const n = ladderCentres(ANCHOR, widthBps, stepBps, bandBps).length;
  return {
    version: 1, kind: 0, cluster: "devnet", programId: PROGRAM, market: MARKET, account: ACCOUNT, owner: ownerKp.publicKey, watchtower: WT,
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
