import test, { after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { deleteMessage, encodeLadder, ladderCentres, ladderHash, ladderRanges, logReadMessage, maxStepBps, uploadMessage } from "../dist/zk/ladder.js";
import { LadderDir, MemoryLadderStore } from "../dist/zk/watchtower-store.js";
import { refreshSignals, refreshVerifier, snarkProof, splitKey } from "../dist/zk/watchtower-verify.js";
import { checkDelete, checkUpload, decodeSignature, ipKey, keyForNewPosition, parseIssued, signedBy, spendCredits, startUpload, trustedProxyFromEnv, watchtowerHandler, MAX_LIMITER_KEYS, CHAIN_READS, CHAIN_WAITING } from "../dist/zk/watchtower-api.js";
import { KeyPool } from "../dist/zk/watchtower-keys.js";
import { RefreshLog } from "../dist/zk/watchtower-log.js";
import { fmaxFor } from "../dist/zk/watchtower.js";
import { terminateProver } from "../dist/zk/prove.js";

after(() => terminateProver()); // the real verifier keeps snarkjs's worker threads alive

const fx = JSON.parse(readFileSync(new URL("../../tests/fixtures/zk/refresh_ok.json", import.meta.url)));
const vkey = JSON.parse(readFileSync(new URL("../../zk/spec/vkeys/refresh_vkey.json", import.meta.url)));
const params = JSON.parse(readFileSync(new URL("../../zk/spec/test-params.json", import.meta.url)));
const bytes = (a) => Uint8Array.from(a);

// The fixture's position: a 25% half-width range around $1, seq 1, pilot funding parameters.
const I = fx.meta.inputs, K = fx.meta.keys;
const ownerKp = Keypair.fromSeed(Uint8Array.from(params.ownerSeed));
const PROGRAM = new PublicKey(K.programId), MARKET = new PublicKey(K.market), ACCOUNT = new PublicKey(K.account);
const WT = Keypair.generate().publicKey;
const NOW = 1_800_000_000;
const TOKEN = "operator-token-0123456789-abcdefghijklmnop";
const MAX_RATE = 100_000_000n;
const COMMITMENT = bytes(fx.public[0]);
const ANCHOR = BigInt(I.E); // 2^64, $1
const FIXTURE_PROOF = { a: bytes(fx.proof_a), b: bytes(fx.proof_b), c: bytes(fx.proof_c) };

assert.ok(ownerKp.publicKey.equals(new PublicKey(K.owner)), "test-params owner seed gives the fixture owner");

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
    entry: "entry" in over ? over.entry : { refresher: WT, commitment: Uint8Array.from(COMMITMENT), accountCreatedSlot: over.account?.createdSlot },
    market: { address: MARKET, mark: ANCHOR, ratePerHour: 0n, maxRatePerHour: MAX_RATE, fundingIndex: 0n, lastFundingTs: NOW - 5, ...(over.market ?? {}) },
  };
}

function sign(msg, kp = ownerKp) {
  return Buffer.from(ed25519.sign(msg, kp.secretKey.subarray(0, 32))).toString("base64");
}

function upload(l, issued = NOW, kp = ownerKp) {
  const enc = encodeLadder(l);
  return { enc, issued, sig: sign(uploadMessage(l, ladderHash(enc), issued), kp) };
}

function deps(over = {}) {
  const calls = [];
  const verify = over.verify ?? (async (proof, pub) => { calls.push(pub); return true; });
  return {
    calls,
    config: { cluster: "devnet", programId: PROGRAM, watchtower: WT, ...(over.config ?? {}) },
    store: over.store ?? new MemoryLadderStore(),
    chain: { load: over.load ?? (async () => chainState(over.chain ?? {})) },
    verify, now: () => over.now ?? NOW,
  };
}

const run = (l, d, u = upload(l)) => checkUpload(u.enc, u.issued, u.sig, d);

test("the verifier accepts the program's own refresh fixture and refuses any changed input", async () => {
  const v = refreshVerifier(vkey);
  const pub = {
    commitment: COMMITMENT, c: BigInt(I.C), e: BigInt(I.E), iSnap: 0n, iNow: 0n, fmax: BigInt(I.Fmax), lo: BigInt(I.lo), hi: BigInt(I.hi),
    maintBps: 1000, account: ACCOUNT, owner: ownerKp.publicKey, seq: 1n, paramsVersion: 1,
  };
  assert.deepEqual(refreshSignals(pub).map((s) => Array.from(Buffer.from(BigInt(s).toString(16).padStart(64, "0"), "hex"))), fx.public);
  assert.equal(await v(FIXTURE_PROOF, pub), true);
  for (const [k, val] of [["seq", 2n], ["lo", BigInt(I.lo) + 1n], ["fmax", BigInt(I.Fmax) - 1n], ["owner", WT], ["iNow", 1n], ["paramsVersion", 2]]) {
    assert.equal(await v(FIXTURE_PROOF, { ...pub, [k]: val }), false, k);
  }
  assert.equal(await v(junk(1), pub), false, "junk bytes");
  assert.equal(await v({ ...FIXTURE_PROOF, a: FIXTURE_PROOF.a.subarray(0, 47) }, pub), false, "short part, no throw");
  const sp = snarkProof(FIXTURE_PROOF);
  assert.equal(sp.pi_a.length, 3);
  const [hi, lo] = splitKey(ACCOUNT);
  assert.equal(hi.toString(), fx.meta.keyHalves.accountHi);
  assert.equal(lo.toString(), fx.meta.keyHalves.accountLo);
});

test("the fixture's range is the anchor range of a 25% ladder around $1", () => {
  const ranges = ladderRanges(ANCHOR, 2500, maxStepBps(2500), 1000);
  assert.equal(ranges.length, 11);
  assert.deepEqual(ranges[5], { lo: BigInt(I.lo), hi: BigInt(I.hi) });
});

test("a good upload is stored, and every proof is checked with public inputs from the chain, header and grid", async () => {
  const d = deps();
  const l = ladder();
  const r = await run(l, d);
  assert.equal(r.ok, true);
  assert.equal(r.replaced, false);
  assert.equal(d.store.size(), 1);
  assert.equal(d.calls.length, 2 * 11);
  // The anchor range at seq 1 is exactly the fixture's statement.
  const at = d.calls.find((c) => c.seq === 1n && c.lo === BigInt(I.lo));
  assert.deepEqual(refreshSignals(at), refreshSignals({
    commitment: COMMITMENT, c: BigInt(I.C), e: BigInt(I.E), iSnap: 0n, iNow: 0n, fmax: BigInt(I.Fmax), lo: BigInt(I.lo), hi: BigInt(I.hi),
    maintBps: 1000, account: ACCOUNT, owner: ownerKp.publicKey, seq: 1n, paramsVersion: 1,
  }));
  assert.equal(d.calls.filter((c) => c.seq === 2n).length, 11, "row 1 binds seq firstSeq + 1");
  assert.equal(new Set(d.calls.map((c) => `${c.seq}:${c.lo}`)).size, 22, "every proof checked exactly once");
});

test("with the real verifier: the pipeline's public inputs make the fixture proof pass, and junk proofs are refused", async () => {
  const real = refreshVerifier(vkey);
  const l = ladder({ depth: 1 });
  l.proofs[0][5] = FIXTURE_PROOF;
  // Real check on the fixture's range, stand-in for the junk ones: accepted only if the pipeline built the fixture's exact statement.
  let realOk;
  const d = deps({ verify: async (p, pub) => (pub.lo === BigInt(I.lo) ? (realOk = await real(p, pub)) : true) });
  assert.equal((await run(l, d)).ok, true);
  assert.equal(realOk, true);
  // Real check on every proof: the junk ones fail.
  assert.deepEqual(await run(l, deps({ verify: real })), { ok: false, status: 422, error: "proof" });
});

test("refuses uploads that are malformed or meant for another watchtower", async () => {
  const d = deps();
  const l = ladder();
  const u = upload(l);
  assert.equal((await checkUpload(u.enc.subarray(0, 100), NOW, u.sig, d)).error, "short");
  assert.equal((await checkUpload(new Uint8Array(2_000_000), NOW, u.sig, d)).status, 413);
  assert.equal((await run(l, deps({ config: { cluster: "mainnet" } }))).error, "cluster");
  assert.equal((await run(l, deps({ config: { programId: WT } }))).error, "program");
  assert.equal((await run(l, deps({ config: { watchtower: PROGRAM } }))).error, "watchtower");
});

test("refuses a wrong, stale or replayed-for-another-ladder signature", async () => {
  const d = deps();
  const l = ladder();
  const other = Keypair.generate();
  assert.deepEqual(await run(l, d, upload(l, NOW, other)), { ok: false, status: 401, error: "signature" });
  assert.equal((await run(l, d, upload(l, NOW - 601))).error, "stale");
  assert.equal((await run(l, d, upload(l, NOW + 61))).error, "stale");
  const u = upload(l);
  const l2 = ladder({ depth: 3 });
  assert.equal((await checkUpload(encodeLadder(l2), NOW, u.sig, d)).error, "signature", "a signature covers one ladder hash");
  assert.equal((await checkUpload(u.enc, NOW, undefined, d)).error, "signature");
  assert.equal((await checkUpload(u.enc, NaN, u.sig, d)).error, "stale");
  assert.equal(d.calls.length, 0, "no proof was checked for any of these");
});

test("refuses positions the chain says it may not cover", async () => {
  const other = Uint8Array.from(COMMITMENT); other[3] ^= 1;
  const cases = [
    [{ load: async () => ({ account: undefined, entry: null }) }, "account"],
    [{ chain: { account: { status: "PendingClose" } } }, "closed"],
    [{ chain: { account: { owner: WT } } }, "owner"],
    [{ chain: { account: { commitment: other } } }, "commitment"],
    [{ chain: { account: { paramsVersion: 2 } } }, "params"],
    [{ chain: { entry: null } }, "entry"],
    [{ chain: { entry: { refresher: PROGRAM, commitment: COMMITMENT } } }, "entry"],
    [{ chain: { entry: { refresher: WT, commitment: other } } }, "entry"],
    [{ chain: { account: { rangeWidthsBps: [1500, 4000] } } }, "width"],
    [{ chain: { account: { seq: 3n } } }, "seq"], // both rows (seq 1 and 2) used up
    [{ chain: { account: { seq: 0n } } }, "seq"], // the ladder starts at a seq the account has not reached
    [{ chain: { market: { maxRatePerHour: MAX_RATE / 2n } } }, "fmax"],
    [{ chain: { market: { fundingIndex: fmaxFor(MAX_RATE, 120) + 1n } } }, "index"],
  ];
  for (const [over, code] of cases) {
    const d = deps(over);
    const r = await run(ladder(), d);
    assert.equal(r.ok, false, code);
    assert.equal(r.error, code);
    assert.equal(d.calls.length, 0, `${code}: no proof checked`);
    assert.equal(d.store.size(), 0);
  }
  // A ladder made under an old max rate: slack would still fit, Fmax does not.
  const d = deps({ chain: { market: { maxRatePerHour: MAX_RATE + 3600n } } });
  assert.equal((await run(ladder(), d)).error, "fmax");
  assert.equal((await run(ladder(), deps({ load: async () => { throw new Error("rpc down"); } }))).status, 503);
});

test("a ladder whose rows are all used up is refused, one with a usable row is accepted", async () => {
  assert.equal((await run(ladder({ depth: 1 }), deps({ chain: { account: { seq: 1n } } }))).ok, true, "row for seq 1 still usable");
  assert.equal((await run(ladder({ depth: 1, firstSeq: 1n }), deps({ chain: { account: { seq: 2n } } }))).error, "seq");
  assert.equal((await run(ladder({ depth: 3 }), deps({ chain: { account: { seq: 2n } } }))).ok, true, "the owner refreshed once since building: two rows left");
});

test("caps: 20 positions per owner and 2,000 in total by default; a replacement does not count again", async () => {
  const store = new MemoryLadderStore();
  const fill = (n, owner) => { for (let i = 0; i < n; i++) store.put(encodeLadder(ladder({ account: Keypair.generate().publicKey, owner }))); };
  fill(19, ownerKp.publicKey);
  assert.equal((await run(ladder(), deps({ store }))).ok, true);
  const again = await run(ladder(), deps({ store }));
  assert.deepEqual([again.ok, again.replaced], [true, true]);
  const l = ladder({ account: Keypair.generate().publicKey });
  assert.deepEqual(await run(l, deps({ store, chain: { account: { address: l.account } } })), { ok: false, status: 429, error: "cap" });
  const small = new MemoryLadderStore();
  for (let i = 0; i < 3; i++) small.put(encodeLadder(ladder({ account: Keypair.generate().publicKey, owner: Keypair.generate().publicKey })));
  assert.equal((await run(ladder(), deps({ store: small, config: { maxTotal: 3 } }))).error, "cap");
});

test("one bad proof refuses the whole ladder and nothing is stored", async () => {
  let n = 0;
  const d = deps({ verify: async () => ++n !== 17 });
  const r = await run(ladder(), d);
  assert.deepEqual(r, { ok: false, status: 422, error: "proof" });
  assert.equal(d.store.size(), 0);
});

test("delete needs the stored owner's fresh signature, and says nothing about positions it does not cover", async () => {
  const d = deps();
  await run(ladder(), d);
  const msg = (issued) => deleteMessage({ cluster: "devnet", programId: PROGRAM, watchtower: WT, account: ACCOUNT }, issued);
  assert.equal(checkDelete(ACCOUNT, NOW, sign(msg(NOW), Keypair.generate()), d).error, "signature");
  assert.equal(checkDelete(ACCOUNT, NOW - 601, sign(msg(NOW - 601)), d).error, "stale");
  assert.equal(checkDelete(ACCOUNT, NOW, sign(msg(NOW + 1)), d).error, "signature", "signature covers the issued time");
  assert.deepEqual(checkDelete(ACCOUNT, NOW, sign(msg(NOW)), d), { ok: true, deleted: true });
  assert.equal(checkDelete(ACCOUNT, NOW, undefined, d).status, 401, "nothing held and no proof: the same 401 as a bad signature");
  assert.deepEqual(checkDelete(ACCOUNT, NOW, sign(msg(NOW)), d, ownerKp.publicKey), { ok: true, deleted: false }, "nothing held, good signature by the named owner");
});

test("the directory store survives a restart, replaces atomically and sets aside a file it cannot read", () => {
  const dir = mkdtempSync(join(tmpdir(), "wt-store-"));
  try {
    const s = new LadderDir(dir);
    const a = s.put(encodeLadder(ladder()));
    s.put(encodeLadder(ladder({ depth: 3 })));
    writeFileSync(join(dir, "junk.rswl"), "not a ladder");
    const t = new LadderDir(dir);
    assert.equal(t.size(), 1);
    assert.equal(t.get(ACCOUNT).ladder.depth, 3);
    assert.notEqual(t.get(ACCOUNT).hash, a.hash);
    assert.equal(t.countByOwner(ownerKp.publicKey), 1);
    assert.deepEqual(t.quarantined, ["junk.rswl"]);
    assert.ok(readdirSync(dir).includes("junk.rswl.bad"));
    assert.equal(readdirSync(dir).filter((f) => f.endsWith(".tmp")).length, 0);
    assert.equal(t.delete(ACCOUNT), true);
    assert.equal(new LadderDir(dir).size(), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an upload is stored with the account's creation slot, and the same bytes are checked again for a later account", async () => {
  const account = { createdSlot: 77n };
  const d = deps({ chain: { account } });
  const l = ladder();
  assert.equal((await run(l, d)).ok, true);
  assert.equal(d.store.get(ACCOUNT).life, 77n);
  const checked = d.calls.length;
  assert.equal((await run(l, d, upload(l, NOW + 1))).ok, true);
  assert.equal(d.calls.length, checked, "the same account: its proofs were checked when stored");
  account.createdSlot = 78n;
  assert.equal((await run(l, d, upload(l, NOW + 2))).ok, true);
  assert.equal(d.calls.length, 2 * checked);
  assert.equal(d.store.get(ACCOUNT).life, 78n);
});

test("the directory store keeps the creation slot across restarts, set aside or not", () => {
  const dir = mkdtempSync(join(tmpdir(), "wt-life-"));
  try {
    new LadderDir(dir).put(encodeLadder(ladder()), NOW, 500, 123_456_789n);
    const t = new LadderDir(dir);
    assert.deepEqual([t.get(ACCOUNT).issued, t.get(ACCOUNT).slot, t.get(ACCOUNT).life], [NOW, 500, 123_456_789n]);
    assert.equal(t.setAside(ACCOUNT, "gone", NOW), true);
    const u = new LadderDir(dir);
    assert.equal(u.aside(ACCOUNT).life, 123_456_789n);
    assert.equal(u.restore(ACCOUNT).life, 123_456_789n);
    assert.equal(new LadderDir(dir).get(ACCOUNT).life, 123_456_789n);
    // No slot known: the creation slot is still kept.
    new LadderDir(dir).put(encodeLadder(ladder()), NOW, 0, 9n);
    assert.deepEqual([new LadderDir(dir).get(ACCOUNT).slot, new LadderDir(dir).get(ACCOUNT).life], [0, 9n]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("signature and header parsing never throw", () => {
  assert.equal(signedBy(ACCOUNT, new Uint8Array(1), "%%%"), false);
  assert.equal(signedBy(ACCOUNT, new Uint8Array(1), "A".repeat(200)), false);
  assert.ok(Number.isNaN(parseIssued("12.5")));
  assert.ok(Number.isNaN(parseIssued(undefined)));
  assert.ok(Number.isNaN(parseIssued("1".repeat(13))));
  assert.equal(parseIssued("1800000000"), 1_800_000_000);
});

test("the HTTP API: info, upload, read back without the band, delete, and errors without exception text", async () => {
  const d = deps();
  const server = http.createServer(watchtowerHandler(d));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const info = await (await fetch(`${base}/v1/info`)).json();
    assert.equal(info.watchtower, WT.toBase58());
    assert.equal(info.version, 2);
    const l = ladder();
    const u = upload(l);
    const post = (body, h) => fetch(`${base}/v1/ladder`, { method: "POST", body, headers: { "content-type": "application/octet-stream", ...h } });
    const ok = await post(u.enc, { "x-ringside-issued": String(u.issued), "x-ringside-signature": u.sig });
    assert.equal(ok.status, 201);
    const okBody = await ok.json();
    assert.equal(okBody.ladder, ladderHash(u.enc));
    assert.equal((await post(u.enc, { "x-ringside-issued": String(u.issued), "x-ringside-signature": u.sig })).status, 200, "replace");
    const bad = await post(u.enc, { "x-ringside-issued": String(u.issued) });
    assert.deepEqual([bad.status, await bad.json()], [401, { error: "signature" }]);
    const readHdr = (issued, kp = ownerKp) => ({ "x-ringside-issued": String(issued), "x-ringside-signature": sign(logReadMessage({ cluster: "devnet", programId: PROGRAM, watchtower: WT, account: ACCOUNT }, issued), kp) });
    const got = await (await fetch(`${base}/v1/ladder/${ACCOUNT.toBase58()}`, { headers: readHdr(NOW) })).json();
    assert.deepEqual(got, { ladder: okBody.ladder, firstSeq: "1", depth: 2 });
    assert.equal(JSON.stringify(got).includes("band"), false);
    assert.equal((await fetch(`${base}/v1/ladder/not-a-key`)).status, 400);
    const issued = NOW;
    const del = await fetch(`${base}/v1/ladder/${ACCOUNT.toBase58()}`, {
      method: "DELETE",
      headers: { "x-ringside-issued": String(issued), "x-ringside-owner": ownerKp.publicKey.toBase58(), "x-ringside-signature": sign(deleteMessage({ cluster: "devnet", programId: PROGRAM, watchtower: WT, account: ACCOUNT }, issued)) },
    });
    assert.equal(del.status, 204);
    assert.equal((await fetch(`${base}/v1/ladder/${ACCOUNT.toBase58()}`)).status, 401, "no proof, no answer, whether or not a ladder is held");
    assert.equal((await fetch(`${base}/v1/nothing`)).status, 404);
    const big = await post(new Uint8Array(2_000_000), {}).catch(() => ({ status: 413 }));
    assert.equal(big.status, 413);
  } finally {
    server.close();
  }
});

test.after(async () => {
  const c = globalThis.curve_bn128;
  await c?.terminate?.();
});

test("key pool: uploads for any pool key are taken, a full key is refused, and new positions are sent to keys with room", async () => {
  const OTHER = Keypair.generate().publicKey;
  const pool = new KeyPool([OTHER, WT], 2);
  const store = new MemoryLadderStore();
  store.put(encodeLadder(ladder({ account: Keypair.generate().publicKey, owner: Keypair.generate().publicKey })));
  const log = new RefreshLog({ now: () => NOW });
  const d = { ...deps({ store, config: { watchtower: OTHER, pool } }), refreshLog: log };
  assert.equal((await run(ladder(), d)).ok, true, "a ladder for a pool key other than the first is taken");
  assert.equal(store.countByKey(WT), 2);
  assert.ok(keyForNewPosition(d.config, store).equals(OTHER), "the full key is no longer handed out");
  const l = ladder({ account: Keypair.generate().publicKey, owner: Keypair.generate().publicKey });
  const kp = Keypair.generate();
  const l2 = ladder({ account: l.account, owner: kp.publicKey });
  assert.deepEqual(await run(l2, { ...d, chain: { load: async () => chainState({ account: { address: l2.account, owner: kp.publicKey } }) } }, upload(l2, NOW, kp)), { ok: false, status: 429, error: "key-cap" });
  assert.equal((await run(ladder({ depth: 3 }), d)).replaced, true, "a replacement on the same key does not count again");
  assert.equal((await run(ladder({ watchtower: Keypair.generate().publicKey }), d)).error, "watchtower", "a key outside the pool is refused");
  assert.deepEqual(log.page().lines.map((x) => [x.kind, x.key === WT.toBase58()]), [["upload", true], ["replace", true]]);
  const msg = deleteMessage({ cluster: "devnet", programId: PROGRAM, watchtower: WT, account: ACCOUNT }, NOW);
  assert.deepEqual(checkDelete(ACCOUNT, NOW, sign(msg), d), { ok: true, deleted: true }, "delete is signed for the ladder's own key");
  assert.equal(log.page(2).lines[0].kind, "delete");
  const full = new KeyPool([WT], 1);
  assert.equal(keyForNewPosition({ ...d.config, pool: full }, { countByKey: () => 1 }), undefined);
});

test("key pool rules: at least one key, no repeats, random pick among keys with room", () => {
  assert.throws(() => new KeyPool([]));
  assert.throws(() => new KeyPool([WT, WT]));
  const a = Keypair.generate().publicKey, b = Keypair.generate().publicKey, c = Keypair.generate().publicKey;
  const pool = new KeyPool([a, b, c], 5);
  const counts = new Map([[a.toBase58(), 5], [b.toBase58(), 1], [c.toBase58(), 4]]);
  const pick = (r) => pool.assign((k) => counts.get(k.toBase58()), () => r);
  assert.ok(pick(0).equals(b));
  assert.ok(pick(1).equals(c));
});

test("the public log keeps only chain-visible fields, pages by line number and filters by account", () => {
  const log = new RefreshLog({ max: 3, now: () => NOW });
  const a = Keypair.generate().publicKey, b = Keypair.generate().publicKey;
  log.add("upload", a, WT);
  log.add("refresh", a, WT, { seq: 4n, range: 2, signature: "sig" });
  log.add("refresh-failed", b, WT, { seq: 1n, range: 0 });
  log.add("drop", a, WT, { reason: "closed" });
  const all = log.page();
  assert.deepEqual(all.lines.map((x) => x.n), [2, 3, 4], "keeps the newest max lines");
  assert.deepEqual(Object.keys(all.lines[0]).sort(), ["account", "at", "key", "kind", "n", "range", "seq", "signature"]);
  assert.deepEqual(log.page(3).lines.map((x) => x.kind), ["drop"]);
  assert.deepEqual(log.page(0, 10, b.toBase58()).lines.map((x) => x.kind), ["refresh-failed"]);
  assert.equal(log.page(4).next, 4);
});

// A stand-in for CreditVerifier: credits are "ok-<n>"; "bad" fails its check; spending burns once.
function fakeCredits() {
  const burned = new Set();
  return {
    burned,
    check: (h) => (h?.startsWith("ok-") ? { ok: true } : { ok: false, status: 403, code: "credit_invalid" }),
    spend: async (h) => {
      if (!h?.startsWith("ok-")) return { ok: false, status: 403, code: "credit_invalid" };
      if (burned.has(h)) return { ok: false, status: 409, code: "credit_spent" };
      burned.add(h);
      return { ok: true };
    },
  };
}

test("paid plans: an upload spends its credits only after every other check passes", async () => {
  const v = fakeCredits();
  const d = { ...deps(), credits: { verifier: v, perUpload: 2 } };
  const u = upload(ladder());
  assert.equal((await checkUpload(u.enc, u.issued, u.sig, d)).error, "credit_required");
  assert.equal((await checkUpload(u.enc, u.issued, u.sig, d, undefined, "ok-1")).error, "credit_required");
  assert.equal((await checkUpload(u.enc, u.issued, u.sig, d, undefined, "ok-1,ok-2,ok-3")).error, "credit_count");
  assert.equal((await checkUpload(u.enc, u.issued, u.sig, d, undefined, "ok-1,ok-1")).error, "credit_spent");
  assert.equal((await checkUpload(u.enc, u.issued, u.sig, d, undefined, "ok-1,bad")).error, "credit_invalid");
  assert.equal(v.burned.size, 0, "a bad credit in the set burns nothing");
  // A ladder refused for any other reason costs nothing.
  const refused = { ...deps({ verify: async () => false }), credits: { verifier: v, perUpload: 2 } };
  assert.equal((await checkUpload(u.enc, u.issued, u.sig, refused, undefined, "ok-1,ok-2")).error, "proof");
  assert.equal(v.burned.size, 0);
  const r = await checkUpload(u.enc, u.issued, u.sig, d, undefined, "ok-1, ok-2");
  assert.equal(r.ok, true);
  assert.deepEqual([...v.burned], ["ok-1", "ok-2"]);
  assert.equal(d.store.size(), 1);
  // Spent credits are refused the second time, and the stored ladder stays as it was.
  assert.equal((await checkUpload(u.enc, u.issued, u.sig, d, undefined, "ok-1,ok-2")).error, "credit_spent");
  assert.equal(d.store.size(), 1);
});

test("paid plans: spendCredits never burns past the first failure and takes a single credit when one is due", async () => {
  const v = fakeCredits();
  await v.spend("ok-2");
  assert.equal((await spendCredits(v, "ok-1,ok-2", 2)).error, "credit_spent");
  assert.equal(v.burned.has("ok-1"), true, "burned before the spent one was found: not refunded");
  assert.equal(await spendCredits(v, "ok-9", 1), undefined);
  assert.equal((await spendCredits(v, "", 1)).status, 402);
});

test("paid plans over HTTP: the credit header is read and a missing credit is a 402", async () => {
  const v = fakeCredits();
  const d = { ...deps(), credits: { verifier: v, perUpload: 1 } };
  const h = watchtowerHandler(d);
  const srv = (await import("node:http")).createServer(h);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  const u = upload(ladder());
  const post = (extra = {}) => fetch(`http://127.0.0.1:${port}/v1/ladder`, {
    method: "POST", body: u.enc, headers: { "x-ringside-issued": String(u.issued), "x-ringside-signature": u.sig, ...extra },
  });
  try {
    const a = await post();
    assert.equal(a.status, 402);
    assert.deepEqual(await a.json(), { error: "credit_required" });
    const b = await post({ "ringside-credit": "ok-7" });
    assert.equal(b.status, 201);
  } finally {
    srv.close();
  }
});

test("OC-09: an identical re-upload is accepted without re-verifying any proof", async () => {
  const d = deps();
  const l = ladder();
  assert.equal((await run(l, d)).ok, true);
  const n = d.calls.length;
  const r = await run(l, d);
  assert.deepEqual([r.ok, r.replaced], [true, true]);
  assert.equal(d.calls.length, n, "no proof checked the second time");
});

test("OC-09: uploads, replacements included, are rate-limited per owner", async () => {
  const d = deps({ config: { maxUploadsPerOwner: 3 } });
  const l = ladder();
  for (let i = 0; i < 3; i++) assert.equal((await run(l, d)).ok, true);
  assert.deepEqual(await run(l, d), { ok: false, status: 429, error: "rate" });
  const later = deps({ config: { maxUploadsPerOwner: 1 } });
  assert.equal((await run(l, later)).ok, true);
  assert.equal((await run(ladder({ depth: 3 }), later)).error, "rate", "a changed ladder is refused too");
});

test("OC-09: the rate window rolls over, and a stranger's bad signature cannot spend the owner's budget", async () => {
  let now = NOW;
  const d = { ...deps({ config: { maxUploadsPerOwner: 1 } }), now: () => now };
  const l = ladder();
  assert.equal((await run(l, d, upload(l, now))).ok, true);
  assert.equal((await run(l, d, upload(l, now))).error, "rate");
  now += 601;
  assert.equal((await run(l, d, upload(l, now))).ok, true);
  const d2 = deps({ config: { maxUploadsPerOwner: 1 } });
  assert.equal((await run(l, d2, upload(l, NOW, Keypair.generate()))).error, "signature");
  assert.equal((await run(l, d2)).ok, true);
});

test("OC-09: uploads are rate-limited per client address", async () => {
  const d = deps({ config: { maxUploadsPerIp: 2 } });
  const u = upload(ladder());
  assert.equal((await checkUpload(u.enc, u.issued, u.sig, d, "1.2.3.4")).ok, true);
  assert.equal((await checkUpload(u.enc, u.issued, u.sig, d, "1.2.3.4")).ok, true);
  assert.deepEqual(await checkUpload(u.enc, u.issued, u.sig, d, "1.2.3.4"), { ok: false, status: 429, error: "rate" });
  assert.equal((await checkUpload(u.enc, u.issued, u.sig, d, "5.6.7.8")).ok, true, "another address is unaffected");
});

test("OC-09: a replacement is held to the caps", async () => {
  const store = new MemoryLadderStore();
  for (let i = 0; i < 3; i++) store.put(encodeLadder(ladder({ account: Keypair.generate().publicKey })));
  store.put(encodeLadder(ladder()));
  assert.deepEqual(await run(ladder({ depth: 3 }), deps({ store, config: { maxPerOwner: 3 } })), { ok: false, status: 429, error: "cap" });
  assert.deepEqual(await run(ladder({ depth: 3 }), deps({ store, config: { maxTotal: 3 } })), { ok: false, status: 429, error: "cap" });
});

test("OC-09: the limiter applies per client address over HTTP", async () => {
  const d2 = deps({ config: { maxUploadsPerIp: 1 } });
  const s2 = http.createServer(watchtowerHandler(d2));
  await new Promise((r) => s2.listen(0, "127.0.0.1", r));
  try {
    const u = upload(ladder());
    const post = () => fetch(`http://127.0.0.1:${s2.address().port}/v1/ladder`, { method: "POST", body: u.enc, headers: { "x-ringside-issued": String(u.issued), "x-ringside-signature": u.sig } });
    assert.equal((await post()).status, 201);
    assert.equal((await post()).status, 429);
  } finally {
    s2.close();
  }
});

// ---- Fix round 1 (important 1, M1, M5)

/** A second honest trader: their own wallet, position and chain state. */
function otherTrader() {
  const kp = Keypair.generate();
  const account = Keypair.generate().publicKey;
  const l = ladder({ owner: kp.publicKey, account, depth: 1 });
  return { kp, account, l, u: upload(l, NOW, kp), state: chainState({ account: { address: account, owner: kp.publicKey } }) };
}

test("round 1: junk and over-limit requests never take a queue slot, so they cannot cause an honest upload's 503", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const honest = otherTrader();
  const d = deps({
    verify: async () => { await gate; return true; },
    load: async (account) => (account.equals(honest.account) ? honest.state : chainState()),
    config: { maxUploadsPerOwner: 100, maxUploadsPerIp: 1000 },
  });
  const server = http.createServer(watchtowerHandler(d));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const mine = upload(ladder());
    const post = (body, issued, sig) => fetch(`${base}/v1/ladder`, { method: "POST", body, headers: { "x-ringside-issued": String(issued), ...(sig ? { "x-ringside-signature": sig } : {}) } });
    const first = post(mine.enc, mine.issued, mine.sig); // takes the one slot and waits on the gate
    await new Promise((r) => setTimeout(r, 200));
    const wrongKey = upload(ladder(), NOW, Keypair.generate());
    const junk = [];
    for (let i = 0; i < 25; i++) {
      junk.push(post(mine.enc, mine.issued, wrongKey.sig)); // bad signature
      junk.push(post(new Uint8Array(40), NOW, mine.sig)); // not a ladder
      junk.push(post(upload(ladder({ depth: 3 })).enc, NOW, mine.sig)); // a signature for another ladder
      junk.push(post(upload(ladder({ depth: 4 })).enc, NOW, undefined)); // unsigned
    }
    // The owner's own further uploads while one is pending: refused at once, not queued.
    const again = upload(ladder({ depth: 3 }));
    junk.push(post(again.enc, again.issued, again.sig));
    const codes = (await Promise.all(junk)).map((r) => r.status);
    assert.equal(codes.includes(503), false, `no junk got a 503: ${[...new Set(codes)]}`);
    assert.equal(codes[codes.length - 1], 429, "second upload from the same owner while one is pending");
    const second = post(honest.u.enc, honest.u.issued, honest.u.sig);
    await new Promise((r) => setTimeout(r, 200));
    release();
    assert.equal((await first).status, 201);
    assert.equal((await second).status, 201, "an honest upload from another owner was queued, not turned away");
  } finally {
    release();
    server.close();
  }
});

test("round 1: an over-limit address is refused before the queue, and only real uploads can fill it", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const traders = Array.from({ length: 10 }, otherTrader);
  const d = deps({
    verify: async () => { await gate; return true; },
    load: async (account) => traders.find((t) => t.account.equals(account)).state,
    config: { maxUploadsPerIp: 100 },
  });
  const server = http.createServer(watchtowerHandler(d));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const rs = traders.map((t) => fetch(`http://127.0.0.1:${server.address().port}/v1/ladder`, { method: "POST", body: t.u.enc, headers: { "x-ringside-issued": String(t.u.issued), "x-ringside-signature": t.u.sig } }));
    await new Promise((r) => setTimeout(r, 300));
    release();
    const codes = (await Promise.all(rs)).map((r) => r.status).sort();
    assert.ok(codes.includes(503), "ten real, signed uploads from ten owners do overflow the 8-deep queue");
    assert.ok(codes.filter((c) => c === 503).length <= 2);
  } finally {
    release();
    server.close();
  }
});

test("round 1: at most one upload per owner is pending, and a ladder whose proofs failed is refused again without any work", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const d = deps({ verify: async () => { await gate; return true; } });
  const a = upload(ladder());
  const p1 = checkUpload(a.enc, a.issued, a.sig, d);
  await new Promise((r) => setImmediate(r));
  const b = upload(ladder({ depth: 3 }));
  assert.deepEqual(await checkUpload(b.enc, b.issued, b.sig, d), { ok: false, status: 429, error: "queued" });
  release();
  assert.equal((await p1).ok, true);
  assert.equal((await checkUpload(b.enc, b.issued, b.sig, d)).ok, true, "the slot is free again afterwards");

  let loads = 0, checks = 0;
  const bad = deps({ verify: async () => { checks++; return false; }, load: async () => { loads++; return chainState(); } });
  assert.deepEqual(await run(ladder(), bad), { ok: false, status: 422, error: "proof" });
  const [l0, c0] = [loads, checks];
  assert.deepEqual(await run(ladder(), bad), { ok: false, status: 422, error: "proof" });
  assert.deepEqual([loads, checks], [l0, c0], "the second try did no chain read and no proof check");
  assert.equal((await run(ladder({ depth: 3 }), bad)).error, "proof", "a different ladder is still looked at");
  assert.ok(checks > c0);
  let now = NOW;
  const timed = { ...bad, now: () => now };
  now = NOW + 601;
  await run(ladder(), timed, upload(ladder(), now));
  assert.ok(loads > l0 + 1, "after the window the same ladder is looked at again");
});

test("round 1: proofs are checked in a random order", async () => {
  const orders = new Set();
  for (let i = 0; i < 5; i++) {
    const seen = [];
    const d = deps({ verify: async (p, pub) => { seen.push(`${pub.seq}:${pub.lo}`); return true; } });
    assert.equal((await run(ladder(), d, upload(ladder(), NOW + i))).ok, true);
    orders.add(seen.join());
    assert.equal(new Set(seen).size, 22);
  }
  assert.ok(orders.size > 1, "not the same order every time");
  // A bad proof is found after about half the work on average, wherever it sits.
  let total = 0;
  for (let i = 0; i < 20; i++) {
    let n = 0, calls = 0;
    const bad = deps({ verify: async (p, pub) => { calls++; return !(pub.seq === 2n && pub.lo === ranges0().lo); } });
    await run(ladder(), bad, upload(ladder(), NOW + i));
    total += calls;
  }
  assert.ok(total / 20 < 20, `average checks before the bad last row ${total / 20}`);
});
function ranges0() { return ladderRanges(ANCHOR, 2500, maxStepBps(2500), 1000)[10]; }

test("round 1 (M5): an identical re-upload still has to pass the chain checks", async () => {
  const store = new MemoryLadderStore();
  assert.equal((await run(ladder(), deps({ store }))).ok, true);
  const closed = deps({ store, chain: { account: { status: "PendingClose" } } });
  assert.deepEqual(await run(ladder(), closed), { ok: false, status: 409, error: "closed" });
  const moved = deps({ store, chain: { account: { seq: 3n } } });
  assert.equal((await run(ladder(), moved)).error, "seq");
  const ok = deps({ store });
  assert.equal((await run(ladder(), ok)).replaced, true);
  assert.equal(ok.calls.length, 0, "and still no proof is re-checked");
});

test("round 1 (M1): x-forwarded-for counts only from the trusted proxy peer, and only its first hop", async () => {
  const mk = (trustProxy) => deps({ config: { maxUploadsPerIp: 1 }, ...{} });
  for (const trusted of [false, true]) {
    const d = { ...deps({ config: { maxUploadsPerIp: 1 } }), trustProxy: trusted ? (r) => r === "127.0.0.1" || r === "::ffff:127.0.0.1" || r === "::1" : undefined };
    const server = http.createServer(watchtowerHandler(d));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const u = upload(ladder());
    const post = (xff) => fetch(`http://127.0.0.1:${server.address().port}/v1/ladder`, { method: "POST", body: u.enc, headers: { "x-forwarded-for": xff, "x-ringside-issued": String(u.issued), "x-ringside-signature": u.sig } });
    try {
      assert.equal((await post("1.1.1.1")).status, 201);
      // A different claimed address: free of the limit only when the peer is the trusted proxy.
      assert.equal((await post("2.2.2.2")).status, trusted ? 200 : 429, trusted ? "trusted peer: header used" : "untrusted peer: header ignored");
      if (trusted) assert.equal((await post("1.1.1.1, 3.3.3.3")).status, 429, "first hop is the client");
    } finally {
      server.close();
    }
  }
  void mk;
});

test("round 1 (M1): the limiter table is bounded, and the trusted proxy list takes IPs and tolerates names that do not resolve", async () => {
  const d = deps({ config: { maxUploadsPerIp: 1 } });
  const u = upload(ladder());
  const hit = (ip) => startUpload(new Uint8Array(1), NOW, undefined, d, ip);
  hit("first");
  assert.equal(hit("first").status, 429);
  for (let i = 0; i < MAX_LIMITER_KEYS + 5; i++) hit(`ip${i}`);
  assert.notEqual(hit("first").status, 429, "the oldest entry was dropped to keep the table at its cap");
  void u;
  const logs = [];
  const t = await trustedProxyFromEnv("10.1.2.3, ::ffff:10.1.2.4, no-such-host.invalid", 60_000, (m) => logs.push(m));
  try {
    assert.equal(t.trust("10.1.2.3"), true);
    assert.equal(t.trust("::ffff:10.1.2.4"), true);
    assert.equal(t.trust("10.9.9.9"), false);
    assert.equal(t.trust(undefined), false);
    assert.equal(logs.length, 1);
  } finally {
    t.stop();
  }
  assert.equal((await trustedProxyFromEnv(undefined)).trust("127.0.0.1"), false);
});


// ---- Fix round 2 (watchtower-api)

test("round 2 (important 1): only the canonical base64 of 64 bytes is a signature", async () => {
  const msg = new TextEncoder().encode("m");
  const sig = ed25519.sign(msg, ownerKp.secretKey.subarray(0, 32));
  const good = Buffer.from(sig).toString("base64");
  assert.equal(signedBy(ownerKp.publicKey, msg, good), true);
  const tail = good[good.length - 3]; // the last data character: its low bits are padding
  const flipped = good.slice(0, -3) + "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"[("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".indexOf(tail) ^ 1)] + "==";
  const variants = {
    "no padding": good.replace(/=+$/, ""),
    "url-safe alphabet": good.replace(/\+/g, "-").replace(/\//g, "_"),
    "flipped tail bits": flipped,
    "inserted space": good.slice(0, 10) + " " + good.slice(10),
    "newline": good.slice(0, 10) + "\n" + good.slice(10),
    "padding doubled": good + "=",
  };
  for (const [name, v] of Object.entries(variants)) {
    if (name === "url-safe alphabet" && v === good) continue; // this signature has no + or /
    assert.equal(signedBy(ownerKp.publicKey, msg, v), false, name);
    assert.equal(decodeSignature(v), undefined, name);
  }
  assert.equal(decodeSignature(Buffer.from(sig.subarray(0, 63)).toString("base64")), undefined);
  assert.equal(decodeSignature(Buffer.from([...sig, 0]).toString("base64")), undefined);
  // An upload signed correctly but sent re-encoded is refused as a bad signature.
  const l = ladder(), u = upload(l);
  assert.equal((await checkUpload(u.enc, u.issued, u.sig.replace(/=+$/, ""), deps())).error, "signature");
});

test("round 2 (important 2): IPv6 addresses share a limit per /64, and owner counters are not pushed out by an address flood", async () => {
  assert.equal(ipKey("2001:db8:1:2:aaaa::1"), ipKey("2001:0db8:0001:0002:bbbb:cccc:dddd:eeee"));
  assert.notEqual(ipKey("2001:db8:1:2::1"), ipKey("2001:db8:1:3::1"));
  assert.equal(ipKey("::ffff:1.2.3.4"), "1.2.3.4");
  assert.equal(ipKey("1.2.3.4"), "1.2.3.4");
  assert.equal(ipKey("fe80::1%eth0"), ipKey("fe80::2"));
  const d = deps({ config: { maxUploadsPerIp: 1 } });
  const hit = (ip) => startUpload(new Uint8Array(1), NOW, undefined, d, ip);
  assert.equal(hit("2001:db8:1:2::1").status, 400);
  assert.equal(hit("2001:db8:1:2:ffff::9").status, 429, "same /64, same budget");
  assert.equal(hit("2001:db8:1:3::1").status, 400, "another /64");
  // Owner counter survives a flood of addresses.
  const e = deps({ config: { maxUploadsPerOwner: 1 } });
  const l = ladder(), u = upload(l);
  assert.equal((await checkUpload(u.enc, u.issued, u.sig, e)).ok, true);
  for (let i = 0; i < MAX_LIMITER_KEYS + 50; i++) startUpload(new Uint8Array(1), NOW, undefined, e, `10.${i >> 16}.${(i >> 8) & 255}.${i & 255}`);
  assert.equal((await checkUpload(u.enc, u.issued, u.sig, e)).error, "rate", "the owner's count was not evicted");
});

test("round 2 (minor 4): a refusal for a pending upload does not spend the owner's rate token", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const d = deps({ verify: async () => { await gate; return true; }, config: { maxUploadsPerOwner: 2 } });
  const a = upload(ladder());
  const p1 = checkUpload(a.enc, a.issued, a.sig, d);
  await new Promise((r) => setImmediate(r));
  const b = upload(ladder({ depth: 3 }));
  for (let i = 0; i < 3; i++) assert.equal((await checkUpload(b.enc, b.issued, b.sig, d)).error, "queued");
  release();
  assert.equal((await p1).ok, true);
  assert.equal((await checkUpload(b.enc, b.issued, b.sig, d)).ok, true, "the second token was still there");
  assert.equal((await checkUpload(a.enc, a.issued, a.sig, d)).error, "rate");
});

test("round 2 (minor 2): DELETE answers the same whether or not a ladder is held", async () => {
  const d = deps();
  const server = http.createServer(watchtowerHandler(d));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const del = (account, { issued = NOW, kp = ownerKp, owner = ownerKp.publicKey, omitOwner = false } = {}) => fetch(`${base}/v1/ladder/${account.toBase58()}`, {
    method: "DELETE",
    headers: { "x-ringside-issued": String(issued), ...(omitOwner ? {} : { "x-ringside-owner": owner.toBase58() }), "x-ringside-signature": sign(deleteMessage({ cluster: "devnet", programId: PROGRAM, watchtower: WT, account }, issued), kp) },
  });
  try {
    const none = Keypair.generate().publicKey;
    assert.equal((await run(ladder(), d)).ok, true);
    const cases = [
      ["good signature", {}, 204],
      ["wrong signer", { kp: Keypair.generate() }, 401],
      ["stale", { issued: NOW - 601 }, 401],
      ["no owner named", { omitOwner: true }, 401],
    ];
    for (const [name, o, want] of cases) {
      const held = await del(ACCOUNT, o);
      const unheld = await del(none, o);
      assert.equal(unheld.status, held.status === 204 ? 204 : held.status, name);
      if (name === "good signature") { assert.equal(held.status, 204); assert.equal(d.store.get(ACCOUNT), undefined, "and it was deleted"); await run(ladder(), d, upload(ladder(), NOW + 1)); }
      else assert.equal(held.status, want, name);
    }
    // Someone else's wallet named as owner of a held ladder: refused.
    const other = Keypair.generate();
    assert.equal((await del(ACCOUNT, { kp: other, owner: other.publicKey })).status, 401);
    assert.equal(d.store.get(ACCOUNT) !== undefined, true);
  } finally {
    server.close();
  }
});

test("OC-13: /v1/log gives the public only hourly counts, and per-position lines need the owner's signature or the operator token", async () => {
  const log = new RefreshLog({ now: () => NOW + 1234 });
  const d = { ...deps({ config: { operatorToken: TOKEN } }), refreshLog: log };
  const server = http.createServer(watchtowerHandler(d));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const l = ladder();
    const u = upload(l);
    assert.equal((await run(l, d, u)).ok, true);
    log.add("refresh", ACCOUNT, WT, { seq: 1n, range: 5, signature: "sig" });
    // Public: aggregate only. No account, key, signature or exact time anywhere in the body.
    const pub = await (await fetch(`${base}/v1/log`)).text();
    assert.deepEqual(JSON.parse(pub), { buckets: [{ at: Math.floor((NOW + 1234) / 3600) * 3600, upload: 1, refresh: 1 }] });
    for (const needle of [ACCOUNT.toBase58(), WT.toBase58(), "sig", String(NOW + 1234)]) assert.equal(pub.includes(needle), false, needle);
    // Public per-account: refused.
    assert.equal((await fetch(`${base}/v1/log?account=${ACCOUNT.toBase58()}`)).status, 401);
    assert.equal((await fetch(`${base}/v1/log?account=${ACCOUNT.toBase58()}`, { headers: { authorization: "Bearer wrong" } })).status, 401);
    // Owner: signed, fresh, for their own position.
    const msg = (issued, kp = WT) => logReadMessage({ cluster: "devnet", programId: PROGRAM, watchtower: kp, account: ACCOUNT }, issued);
    const own = await fetch(`${base}/v1/log?account=${ACCOUNT.toBase58()}`, { headers: { "x-ringside-issued": String(NOW), "x-ringside-signature": sign(msg(NOW)) } });
    assert.equal(own.status, 200);
    assert.deepEqual((await own.json()).lines.map((x) => [x.kind, x.at]), [["upload", NOW + 1234], ["refresh", NOW + 1234]]);
    const bad = await fetch(`${base}/v1/log?account=${ACCOUNT.toBase58()}`, { headers: { "x-ringside-issued": String(NOW), "x-ringside-signature": sign(msg(NOW), Keypair.generate()) } });
    assert.equal(bad.status, 401, "another wallet's signature");
    const stale = await fetch(`${base}/v1/log?account=${ACCOUNT.toBase58()}`, { headers: { "x-ringside-issued": String(NOW - 601), "x-ringside-signature": sign(msg(NOW - 601)) } });
    assert.equal(stale.status, 401);
    // Operator: everything with exact times.
    const op = await (await fetch(`${base}/v1/log`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
    assert.deepEqual(op.lines.map((x) => x.kind), ["upload", "refresh"]);
    assert.ok(op.lines.every((x) => x.at === NOW + 1234));
  } finally {
    server.close();
  }
});

// ---- Fix round 1 on the log branch (important 2, M2, M3, M4, M6)

async function logServer(over = {}) {
  const log = new RefreshLog({ now: () => NOW + 5, ...(over.log ?? {}) });
  const d = { ...deps({ config: { operatorToken: TOKEN, ...(over.config ?? {}) } }), refreshLog: log, now: () => over.now?.() ?? NOW };
  const server = http.createServer(watchtowerHandler(d));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const hdr = (issued, kp = ownerKp, account = ACCOUNT) => ({ "x-ringside-issued": String(issued), "x-ringside-signature": sign(logReadMessage({ cluster: "devnet", programId: PROGRAM, watchtower: WT, account }, issued), kp) });
  return { d, log, server, base, hdr, url: (a = ACCOUNT) => `${base}/v1/ladder/${a.toBase58()}`, logUrl: (a = ACCOUNT) => `${base}/v1/log?account=${a.toBase58()}` };
}

test("round 1 (important 2): GET /v1/ladder/:account needs the owner's signature or the operator token, and says the same to everyone else", async () => {
  const t = await logServer();
  try {
    assert.equal((await run(ladder(), t.d)).ok, true);
    const none = await fetch(t.url());
    assert.deepEqual([none.status, await none.json()], [401, { error: "auth" }]);
    const unknown = await fetch(t.url(Keypair.generate().publicKey));
    assert.equal(unknown.status, 401, "same answer for a position with no ladder");
    assert.equal((await fetch(t.url(), { headers: t.hdr(NOW, Keypair.generate()) })).status, 401, "another wallet");
    assert.equal((await fetch(t.url(), { headers: t.hdr(NOW - 601) })).status, 401, "stale");
    assert.equal((await fetch(t.url(), { headers: { authorization: "Bearer wrong" } })).status, 401);
    const own = await fetch(t.url(), { headers: t.hdr(NOW) });
    assert.deepEqual([own.status, (await own.json()).depth], [200, 2]);
    const op = await fetch(t.url(), { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(op.status, 200);
    assert.equal((await fetch(t.url(Keypair.generate().publicKey), { headers: { authorization: `Bearer ${TOKEN}` } })).status, 404, "the operator may learn there is none");
  } finally {
    t.server.close();
  }
});

test("round 1 (M2): a short operator token stops the service, and wrong tokens are throttled per address", async () => {
  assert.throws(() => watchtowerHandler({ ...deps({ config: { operatorToken: "short-token" } }) }), /at least 32/);
  assert.doesNotThrow(() => watchtowerHandler({ ...deps({ config: { operatorToken: TOKEN } }) }));
  const t = await logServer({ config: { maxTokenFailuresPerIp: 3 } });
  try {
    for (let i = 0; i < 3; i++) assert.equal((await fetch(t.url(), { headers: { authorization: `Bearer guess${i}` } })).status, 401);
    const locked = await fetch(t.url(), { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(locked.status, 429, "after three misses even the right token waits out the window");
    assert.equal((await fetch(`${t.base}/v1/log`, { headers: { authorization: "Bearer another" } })).status, 429);
  } finally {
    t.server.close();
  }
});

test("round 1 (M3): a read signature works once", async () => {
  const t = await logServer();
  try {
    assert.equal((await run(ladder(), t.d)).ok, true);
    const h = t.hdr(NOW);
    assert.equal((await fetch(t.logUrl(), { headers: h })).status, 200);
    assert.equal((await fetch(t.logUrl(), { headers: h })).status, 401, "replayed on the log");
    assert.equal((await fetch(t.url(), { headers: h })).status, 401, "and on the ladder read");
    assert.equal((await fetch(t.logUrl(), { headers: t.hdr(NOW + 1) })).status, 200, "a fresh signature is fine");
  } finally {
    t.server.close();
  }
});

test("round 1 (M4): the owner can still read their lines after the ladder is gone, until the lines are gone too", async () => {
  const t = await logServer({ log: { max: 3 } });
  try {
    assert.equal((await run(ladder(), t.d)).ok, true);
    const msg = deleteMessage({ cluster: "devnet", programId: PROGRAM, watchtower: WT, account: ACCOUNT }, NOW);
    assert.deepEqual(checkDelete(ACCOUNT, NOW, sign(msg), t.d), { ok: true, deleted: true });
    assert.equal(t.d.store.get(ACCOUNT), undefined);
    const r = await fetch(t.logUrl(), { headers: t.hdr(NOW) });
    assert.equal(r.status, 200);
    assert.deepEqual((await r.json()).lines.map((x) => x.kind), ["upload", "delete"]);
    assert.equal((await fetch(t.logUrl(), { headers: t.hdr(NOW + 1, Keypair.generate()) })).status, 401, "still only the owner");
    assert.equal(JSON.stringify(t.log.page()).includes(ownerKp.publicKey.toBase58()), false, "lines carry no owner");
    // Other accounts push this one's lines out of the log: nothing left to read, and the owner link is dropped with them.
    const other = Keypair.generate().publicKey;
    for (let i = 0; i < 3; i++) t.log.add("refresh", other, WT);
    assert.equal(t.log.holder(ACCOUNT.toBase58()), undefined);
    assert.equal((await fetch(t.logUrl(), { headers: t.hdr(NOW + 2) })).status, 401);
  } finally {
    t.server.close();
  }
});

test("round 1 (M6): the public counts cover only the last hours asked for", () => {
  let now = NOW;
  const log = new RefreshLog({ now: () => now });
  log.add("upload", ACCOUNT, WT);
  now = NOW + 3 * 3600;
  log.add("refresh", ACCOUNT, WT);
  const at = (t) => Math.floor(t / 3600) * 3600;
  assert.deepEqual(log.aggregate(NOW + 3 * 3600, 168).buckets.map((b) => b.at), [at(NOW), at(NOW + 3 * 3600)]);
  assert.deepEqual(log.aggregate(NOW + 3 * 3600, 2).buckets, [{ at: at(NOW + 3 * 3600), refresh: 1 }], "the old bucket is outside two hours, though it is only the second one back");
  assert.deepEqual(log.aggregate(NOW + 200 * 3600, 168).buckets, [], "nothing recent: nothing shown");
});

// ---- Fix round 2 (keys-log)

test("round 2 (important 1): a read signature cannot be replayed by writing the same 64 bytes another way", async () => {
  const t = await logServer();
  try {
    assert.equal((await run(ladder(), t.d)).ok, true);
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const rewrites = (sig) => ({
      "no padding": sig.replace(/=+$/, ""),
      "url-safe alphabet": sig.replace(/\+/g, "-").replace(/\//g, "_"),
      "flipped tail bits": sig.slice(0, -3) + alphabet[alphabet.indexOf(sig[sig.length - 3]) ^ 1] + "==",
      "inserted space": sig.slice(0, 10) + " " + sig.slice(10),
    });
    for (const issued of [NOW, NOW + 1]) {
      const h = t.hdr(issued);
      const sig = h["x-ringside-signature"];
      const variants = Object.entries(rewrites(sig)).filter(([, v]) => v !== sig);
      assert.ok(variants.length >= 3);
      if (issued === NOW) {
        assert.equal((await fetch(t.logUrl(), { headers: h })).status, 200, "the plain signature works once");
        assert.equal((await fetch(t.logUrl(), { headers: h })).status, 401, "and not twice");
      }
      for (const [name, v] of variants) {
        assert.equal((await fetch(t.logUrl(), { headers: { ...h, "x-ringside-signature": v } })).status, 401, `${name} (issued ${issued === NOW ? "used" : "unused"})`);
        assert.equal((await fetch(t.url(), { headers: { ...h, "x-ringside-signature": v } })).status, 401, `${name} on the ladder read`);
      }
    }
    // One read per issued second per account: a second, differently signed message for the same second is refused too.
    assert.equal((await fetch(t.logUrl(), { headers: t.hdr(NOW + 1) })).status, 200, "the unused second still works with the plain signature");
    assert.equal((await fetch(t.url(), { headers: t.hdr(NOW + 1) })).status, 401, "same account, same second: already read");
  } finally {
    t.server.close();
  }
});

test("round 2 (minor 3): a read for a position nobody holds gets the same answer as one for a held position with a bad signature", async () => {
  const t = await logServer();
  try {
    assert.equal((await run(ladder(), t.d)).ok, true);
    const none = Keypair.generate().publicKey;
    const a = await fetch(t.url(), { headers: t.hdr(NOW + 3, Keypair.generate()) });
    const b = await fetch(t.url(none), { headers: t.hdr(NOW + 3, ownerKp, none) });
    assert.deepEqual([a.status, await a.text()], [b.status, await b.text()]);
    assert.equal(a.status, 401);
  } finally {
    t.server.close();
  }
});

test("round 2 (minor 1): a warning when x-forwarded-for arrives from a peer that is not the trusted proxy, once", async () => {
  const warned = [];
  const d = { ...deps(), warn: (m) => warned.push(m) };
  const server = http.createServer(watchtowerHandler(d));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const u = upload(ladder());
    const post = (h) => fetch(`http://127.0.0.1:${server.address().port}/v1/ladder`, { method: "POST", body: u.enc, headers: { "x-ringside-issued": String(u.issued), "x-ringside-signature": u.sig, ...h } });
    await post({});
    assert.equal(warned.length, 0, "no header, no warning");
    await post({ "x-forwarded-for": "1.2.3.4" });
    await post({ "x-forwarded-for": "5.6.7.8" });
    assert.equal(warned.length, 1);
    assert.match(warned[0], /ZK_WATCHTOWER_TRUSTED_PROXY/);
    assert.equal(/1\.2\.3\.4/.test(warned[0]), false, "no address in the notice");
  } finally {
    server.close();
  }
  const quiet = [];
  const d2 = { ...deps(), trustProxy: () => true, warn: (m) => quiet.push(m) };
  const s2 = http.createServer(watchtowerHandler(d2));
  await new Promise((r) => s2.listen(0, "127.0.0.1", r));
  try {
    await fetch(`http://127.0.0.1:${s2.address().port}/v1/info`, { headers: { "x-forwarded-for": "1.2.3.4" } });
    const u = upload(ladder());
    await fetch(`http://127.0.0.1:${s2.address().port}/v1/ladder`, { method: "POST", body: u.enc, headers: { "x-forwarded-for": "1.2.3.4", "x-ringside-issued": String(u.issued), "x-ringside-signature": u.sig } });
    assert.deepEqual(quiet, [], "trusted peer: nothing to warn about");
  } finally {
    s2.close();
  }
});

test("round 2 (minor 1): the compose service and the env example name the trusted proxy", () => {
  const compose = readFileSync(new URL("../../deploy/docker-compose.yml", import.meta.url), "utf8");
  const svc = compose.slice(compose.indexOf("  zk-watchtower:"), compose.indexOf("\nvolumes:"));
  assert.match(svc, /ZK_WATCHTOWER_TRUSTED_PROXY: caddy/);
  assert.match(readFileSync(new URL("../../deploy/zk.env.example", import.meta.url), "utf8"), /fixed to caddy in docker-compose\.yml, which\n# takes precedence/, "the example says compose decides, instead of offering a setting that would be ignored");
});

test("round 2 (minor 2): DELETE for an unheld position checks the named pool key, and a held one uses its own", async () => {
  const OTHER = Keypair.generate().publicKey;
  const pool = new KeyPool([WT, OTHER], 5);
  const d = deps({ config: { pool, watchtower: WT } });
  const msg = (key, issued = NOW) => deleteMessage({ cluster: "devnet", programId: PROGRAM, watchtower: key, account: ACCOUNT }, issued);
  assert.equal(checkDelete(ACCOUNT, NOW, sign(msg(OTHER)), d, ownerKp.publicKey).status, 401, "one check, against the first key, when no key is named");
  assert.deepEqual(checkDelete(ACCOUNT, NOW, sign(msg(OTHER)), d, ownerKp.publicKey, undefined, OTHER), { ok: true, deleted: false }, "the named pool key");
  assert.equal(checkDelete(ACCOUNT, NOW, sign(msg(PROGRAM)), d, ownerKp.publicKey, undefined, PROGRAM).status, 401, "a key that is not ours");
});

// ---- Fix round 3 (watchtower-api)

test("round 3 (M-6): an IPv6 address with a dotted IPv4 tail is bucketed like its hex form", () => {
  assert.equal(ipKey("1:2::3:4:5:6.7.8.9"), ipKey("1:2::3:4:5:607:809"));
  assert.equal(ipKey("1:2:3:4:5:6:7.8.9.10"), ipKey("1:2:3:4:5:6:708:90a"));
  assert.equal(ipKey("1:2:3:4:5:6:7.8.9.10"), "v6:1:2:3:4");
});

test("round 3 (M-4): when the owner table is full of live owners, a new owner waits and nobody's count is pushed out", async () => {
  const d = deps({ config: { limiterKeys: 3, maxUploadsPerOwner: 1, maxPerOwner: 50 } });
  const traders = Array.from({ length: 5 }, otherTrader);
  d.chain.load = async (account) => traders.find((t) => t.account.equals(account))?.state ?? chainState();
  const go = (t) => checkUpload(t.u.enc, t.u.issued, t.u.sig, d);
  for (const t of traders.slice(0, 3)) assert.equal((await go(t)).ok, true);
  assert.equal((await go(traders[3])).error, "rate", "a fourth owner waits for the window");
  assert.equal((await go(traders[0])).error, "rate", "and the first owner's count is still there");
  let now = NOW;
  const later = { ...d, now: () => now };
  now = NOW + 601;
  const t3 = otherTrader();
  t3.u = upload(t3.l, now, t3.kp);
  later.chain = { load: async () => t3.state };
  assert.equal((await checkUpload(t3.u.enc, t3.u.issued, t3.u.sig, later)).ok, true, "after the window there is room again");
});

test("round 3: DELETE is behind the per-address limiter, and checks one signature whatever is held", async () => {
  const d = deps({ config: { maxUploadsPerIp: 3 } });
  const msg = (issued) => deleteMessage({ cluster: "devnet", programId: PROGRAM, watchtower: WT, account: ACCOUNT }, issued);
  const codes = [];
  for (let i = 0; i < 5; i++) codes.push(checkDelete(ACCOUNT, NOW, sign(msg(NOW)), d, ownerKp.publicKey, "9.9.9.9").status ?? 204);
  assert.deepEqual(codes, [204, 204, 204, 429, 429]);
  assert.equal(checkDelete(ACCOUNT, NOW, sign(msg(NOW)), d, ownerKp.publicKey, "8.8.8.8").ok, true, "another address");
  // A named key that is not ours does not change the message that is checked.
  const e = deps();
  assert.equal(checkDelete(ACCOUNT, NOW, sign(msg(NOW)), e, ownerKp.publicKey, undefined, Keypair.generate().publicKey).ok, true);
});


// ---- Fix round 3 (keys-log)

async function countingLogServer(over = {}) {
  const calls = [];
  const t = await logServer(over);
  t.d.verifyRead = (signer, message, sig) => { calls.push(signer.toBase58()); return signedBy(signer, message, sig); };
  return { ...t, calls };
}

test("round 3 (I-1): the signature check runs before the replay cache, so a used second answers like a fresh one", async () => {
  const t = await countingLogServer();
  try {
    assert.equal((await run(ladder(), t.d)).ok, true);
    const junk = Buffer.alloc(64, 9).toString("base64");
    const headers = (issued, sig) => ({ "x-ringside-issued": String(issued), "x-ringside-signature": sig });
    const read = async (issued, sig) => { const r = await fetch(t.url(), { headers: headers(issued, sig) }); return [r.status, await r.text()]; };
    assert.equal((await fetch(t.url(), { headers: t.hdr(NOW) })).status, 200, "the owner reads in second NOW");
    const before = t.calls.length;
    const used = await read(NOW, junk);   // a used account:issued
    const fresh = await read(NOW + 7, junk); // an unused one
    assert.deepEqual(used, fresh, "same status and body");
    assert.deepEqual(used, [401, JSON.stringify({ error: "auth" })]);
    assert.equal(t.calls.length - before, 2, "the signature was checked in both cases");
    // The owner's own replay is also checked first, then refused.
    const again = await fetch(t.url(), { headers: t.hdr(NOW) });
    assert.equal(again.status, 401);
    assert.equal(t.calls.length - before, 3);
    // Nothing held: the same single check, against a stand-in key that is not the owner's.
    const none = Keypair.generate().publicKey;
    const n0 = t.calls.length;
    const r = await fetch(t.url(none), { headers: headers(NOW, junk) });
    assert.deepEqual([r.status, await r.text()], used);
    assert.equal(t.calls.length - n0, 1);
    assert.notEqual(t.calls[t.calls.length - 1], ownerKp.publicKey.toBase58());
  } finally {
    t.server.close();
  }
});

test("round 3 (O-1): authenticated reads are limited per address", async () => {
  const t = await logServer({ config: { maxReadsPerIp: 3 } });
  try {
    assert.equal((await run(ladder(), t.d)).ok, true);
    const junk = { "x-ringside-issued": String(NOW), "x-ringside-signature": Buffer.alloc(64, 9).toString("base64") };
    const codes = [];
    for (let i = 0; i < 5; i++) codes.push((await fetch(t.url(), { headers: junk })).status);
    assert.deepEqual(codes, [401, 401, 401, 429, 429]);
    assert.equal((await fetch(`${t.base}/v1/log`)).status, 200, "the public counts are not limited by it");
  } finally {
    t.server.close();
  }
});

// ---- Fix round 4 (watchtower-api)

/** An owner with a throwaway keypair and a random account: signs correctly, holds nothing, and fails the chain check. */
function throwaway(issued = NOW) {
  const kp = Keypair.generate();
  const l = ladder({ owner: kp.publicKey, account: Keypair.generate().publicKey, depth: 1 });
  return upload(l, issued, kp);
}

test("round 4 (I-1r3): a flood of throwaway owners does not stop a real owner, new or returning, from uploading", async () => {
  let now = NOW;
  const holder = otherTrader(), fresh = otherTrader();
  const d = { ...deps({ config: { limiterKeys: 3, maxUploadsPerOwner: 1 } }), now: () => now };
  d.chain = { load: async (account) => [holder, fresh].find((t) => t.account.equals(account))?.state ?? { entry: null } };
  const go = (u) => checkUpload(u.enc, u.issued, u.sig, d);
  assert.equal((await go(holder.u)).ok, true);
  for (let i = 0; i < 20; i++) assert.equal((await go(throwaway(now))).error, "account");
  assert.equal((await go(fresh.u)).ok, true, "a new owner gets in while the table is full of throwaway owners");
  // A new window: the flood comes back and fills the table again, then the holder returns to replace its ladder.
  now = NOW + 601;
  for (let i = 0; i < 20; i++) assert.equal((await go(throwaway(now))).error, "account");
  const replace = upload(ladder({ owner: holder.kp.publicKey, account: holder.account, depth: 2 }), now, holder.kp);
  assert.equal((await go(replace)).ok, true, "a returning owner gets in too");
  assert.equal(d.store.get(holder.account).ladder.depth, 2);
});

test("round 4 (I-1r3): owners holding a ladder are never evicted from the owner table", async () => {
  const a = otherTrader(), b = otherTrader();
  const d = deps({ config: { limiterKeys: 3, maxUploadsPerOwner: 1 } });
  d.chain = { load: async (account) => [a, b].find((t) => t.account.equals(account))?.state ?? { entry: null } };
  const go = (u) => checkUpload(u.enc, u.issued, u.sig, d);
  assert.equal((await go(a.u)).ok, true);
  assert.equal((await go(b.u)).ok, true);
  for (let i = 0; i < 50; i++) assert.equal((await go(throwaway())).error, "account");
  for (const t of [a, b]) {
    const again = upload(ladder({ owner: t.kp.publicKey, account: t.account, depth: 2 }), NOW, t.kp);
    assert.equal((await go(again)).error, "rate", "the holder's count survived the flood");
  }
});

test("round 4 (I-1r3): an upload refused as busy spends neither an owner slot nor a rate token", async () => {
  // Directly: a full queue answers 503 before the owner's budget is touched.
  const t = otherTrader();
  const d = deps({ config: { maxUploadsPerOwner: 1 } });
  d.chain = { load: async () => t.state };
  for (let i = 0; i < 3; i++) assert.deepEqual(startUpload(t.u.enc, t.u.issued, t.u.sig, d, undefined, () => true), { ok: false, status: 503, error: "busy" });
  assert.equal((await checkUpload(t.u.enc, t.u.issued, t.u.sig, d)).ok, true, "the one token was still there");
  // Over HTTP, as in the review's PoC: a burst of throwaway uploads behind a slow chain read fills the queue and the owner table. An owner
  // turned away as busy can upload once the queue drains, and a real owner who never tried before is not locked out.
  let release;
  const gate = new Promise((r) => (release = r));
  const turned = otherTrader(), real = otherTrader();
  const e = deps({ config: { limiterKeys: 5, maxTotal: 4, maxUploadsPerOwner: 1, maxUploadsPerIp: 1000 } });
  // Each throwaway from its own address, as many as can be reading the chain or waiting to.
  e.trustProxy = () => true;
  let address = 0;
  e.chain = { load: async (account) => { await gate; return [turned, real].find((x) => x.account.equals(account))?.state ?? { entry: null }; } };
  const server = http.createServer(watchtowerHandler(e));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const post = (u) => fetch(`http://127.0.0.1:${server.address().port}/v1/ladder`, { method: "POST", body: u.enc, headers: { "x-forwarded-for": `198.51.100.${++address}`, "x-ringside-issued": String(u.issued), "x-ringside-signature": u.sig } });
  try {
    const flood = Array.from({ length: CHAIN_READS + CHAIN_WAITING }, () => post(throwaway()));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal((await post(turned.u)).status, 503, "the queue is full");
    release();
    const codes = (await Promise.all(flood)).map((r) => r.status);
    assert.equal(codes.filter((c) => c === 409).length, CHAIN_READS + CHAIN_WAITING);
    assert.equal((await post(turned.u)).status, 201, "the busy refusal did not spend its one token");
    assert.equal((await post(real.u)).status, 201, "a new owner is not locked out by the flood");
  } finally {
    release();
    server.close();
  }
});

test("round 4 (I-1r3): the handler refuses to start unless the owner table can hold every owner with a ladder and one more", () => {
  assert.throws(() => watchtowerHandler(deps({ config: { limiterKeys: 2000 } })), /limiterKeys/);
  assert.throws(() => watchtowerHandler(deps({ config: { limiterKeys: 10, maxTotal: 10 } })), /limiterKeys/);
  watchtowerHandler(deps());
  watchtowerHandler(deps({ config: { limiterKeys: 11, maxTotal: 10 } }));
});

// O-3: a delete is ordered after the upload it would remove.
const delMsg = (issued, account = ACCOUNT) => deleteMessage({ cluster: "devnet", programId: PROGRAM, watchtower: WT, account }, issued);

test("round 4 (O-3): a replayed old delete after a re-upload leaves the new ladder in place", async () => {
  const d = deps();
  assert.equal((await run(ladder(), d, upload(ladder(), NOW - 20))).ok, true);
  assert.equal(d.store.get(ACCOUNT).issued, NOW - 20);
  const captured = sign(delMsg(NOW - 10));
  assert.deepEqual(checkDelete(ACCOUNT, NOW - 10, captured, d, ownerKp.publicKey), { ok: true, deleted: true });
  assert.equal((await run(ladder({ depth: 3 }), d, upload(ladder({ depth: 3 }), NOW))).ok, true);
  assert.deepEqual(checkDelete(ACCOUNT, NOW - 10, captured, d, ownerKp.publicKey), { ok: true, deleted: false }, "answered like a delete, deletes nothing");
  assert.equal(d.store.get(ACCOUNT).ladder.depth, 3);
  // A delete signed in the same second as the upload, or later, still deletes.
  assert.deepEqual(checkDelete(ACCOUNT, NOW, sign(delMsg(NOW)), d, ownerKp.publicKey), { ok: true, deleted: true });
});

test("round 4 (O-3): over HTTP, a retried fresh delete is 204 and a replay after a re-upload is 204 with the ladder kept", async () => {
  const d = deps();
  const server = http.createServer(watchtowerHandler(d));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const del = (issued, sig = sign(delMsg(issued))) => fetch(`${base}/v1/ladder/${ACCOUNT.toBase58()}`, { method: "DELETE", headers: { "x-ringside-issued": String(issued), "x-ringside-owner": ownerKp.publicKey.toBase58(), "x-ringside-signature": sig } });
  try {
    assert.equal((await run(ladder(), d, upload(ladder(), NOW - 30))).ok, true);
    const sig = sign(delMsg(NOW - 5));
    assert.equal((await del(NOW - 5, sig)).status, 204);
    assert.equal(d.store.get(ACCOUNT), undefined);
    assert.equal((await del(NOW - 5, sig)).status, 204, "a retry after a lost reply");
    assert.equal((await run(ladder(), d, upload(ladder(), NOW))).ok, true);
    assert.equal((await del(NOW - 5, sig)).status, 204);
    assert.notEqual(d.store.get(ACCOUNT), undefined, "the re-uploaded ladder is still there");
  } finally {
    server.close();
  }
});

test("round 4 (O-3): the upload time only moves forward, and the directory store keeps it across a restart", async () => {
  const d = deps();
  const u1 = upload(ladder(), NOW);
  assert.equal((await run(ladder(), d, u1)).ok, true);
  assert.equal((await run(ladder(), d, upload(ladder(), NOW - 50))).ok, true, "the same ladder signed with an earlier time");
  assert.equal(d.store.get(ACCOUNT).issued, NOW, "an earlier upload time never lowers it");
  assert.equal((await run(ladder(), d, upload(ladder(), NOW + 30))).ok, true, "the same ladder signed later");
  assert.equal(d.store.get(ACCOUNT).issued, NOW + 30);
  assert.deepEqual(checkDelete(ACCOUNT, NOW + 10, sign(delMsg(NOW + 10)), d, ownerKp.publicKey), { ok: true, deleted: false });
  const dir = mkdtempSync(join(tmpdir(), "wt-store-"));
  try {
    const s = new LadderDir(dir);
    s.put(encodeLadder(ladder()), NOW + 7);
    assert.equal(new LadderDir(dir).get(ACCOUNT).issued, NOW + 7);
    assert.equal(new LadderDir(dir).delete(ACCOUNT), true);
    assert.deepEqual(readdirSync(dir), [], "nothing left behind");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// m-1: one high-water mark per account for read signatures.

test("round 4 (m-1): a read's issued must be later than the account's last accepted read, and one account's reads never refuse another's", async () => {
  const t = await logServer({ config: { maxReadsPerIp: 100_000, limiterKeys: 3, maxTotal: 2 } });
  try {
    assert.equal((await run(ladder(), t.d)).ok, true);
    const st = async (issued, url = t.logUrl()) => (await fetch(url, { headers: t.hdr(issued) })).status;
    assert.equal(await st(NOW - 10), 200);
    assert.equal(await st(NOW - 10, t.url()), 401, "the same second again, on the ladder read too");
    assert.equal(await st(NOW - 11), 401, "an earlier second, never used, is refused too");
    assert.equal(await st(NOW - 9, t.url()), 200);
    // Many reads by one owner use one entry, so they cannot fill anything that others need.
    for (let i = 0; i < 20; i++) assert.equal(await st(NOW + i), 200);
    const b = otherTrader();
    t.d.chain = { load: async () => b.state };
    assert.equal((await checkUpload(b.u.enc, b.u.issued, b.u.sig, t.d)).ok, true);
    const r = await fetch(t.logUrl(b.account), { headers: t.hdr(NOW, b.kp, b.account) });
    assert.equal(r.status, 200, "another owner reads after the first owner's flood");
    // The signature check still comes first: a junk signature for the used second answers like any other bad read.
    const junk = { "x-ringside-issued": String(NOW), "x-ringside-signature": Buffer.alloc(64, 9).toString("base64") };
    assert.deepEqual([(await fetch(t.logUrl(), { headers: junk })).status], [401]);
  } finally {
    t.server.close();
  }
});

test("round 4 (m-1): when the marks are full, an account no longer held goes first, and a held account's mark is kept", async () => {
  const t = await logServer({ config: { maxReadsPerIp: 100_000, limiterKeys: 3, maxTotal: 2 }, log: { max: 3 } });
  const [a, b, c, e] = Array.from({ length: 4 }, () => Keypair.generate().publicKey);
  const hold = (acct) => t.log.add("upload", acct, WT, { owner: ownerKp.publicKey });
  const st = async (acct, issued) => (await fetch(t.logUrl(acct), { headers: t.hdr(issued, ownerKp, acct) })).status;
  try {
    for (const x of [a, b, c]) hold(x);
    assert.equal(await st(b, NOW), 200); // b is the oldest mark
    assert.equal(await st(a, NOW), 200);
    assert.equal(await st(c, NOW), 200);
    hold(e); // a's only log line rolls out: a is no longer held
    assert.equal(await st(e, NOW), 200, "a full set of marks still takes a new account");
    assert.equal(await st(b, NOW), 401, "the oldest mark was a held account's, and it was kept");
    assert.equal(await st(c, NOW), 401);
    assert.equal(await st(e, NOW), 401);
  } finally {
    t.server.close();
  }
});
