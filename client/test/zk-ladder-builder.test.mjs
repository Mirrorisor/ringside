import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import { Keypair, PublicKey } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { MAX_DEPTH, decodeLadder, ladderRanges, maxStepBps } from "../dist/zk/ladder.js";
import { BuildError, buildLadder, chooseBand, healthyAt, refreshProvable, signedUpload, uploadLadder } from "../dist/zk/ladder-builder.js";
import { MemoryLadderStore } from "../dist/zk/watchtower-store.js";
import { commitment } from "../dist/zk/commit.js";
import { sealMemo } from "../dist/zk/memo.js";
import { positionOpening } from "../dist/zk/opening.js";
import { deriveKeys } from "../dist/zk/keys.js";
import { refreshSignals } from "../dist/zk/watchtower-verify.js";
import { checkUpload, watchtowerHandler } from "../dist/zk/watchtower-api.js";

const fx = JSON.parse(readFileSync(new URL("../../tests/fixtures/zk/refresh_ok.json", import.meta.url)));
const params = JSON.parse(readFileSync(new URL("../../zk/spec/test-params.json", import.meta.url)));
const I = fx.meta.inputs, K = fx.meta.keys;
const bytes = (a) => Uint8Array.from(a);
const ownerKp = Keypair.fromSeed(Uint8Array.from(params.ownerSeed));
const PROGRAM = new PublicKey(K.programId), MARKET = new PublicKey(K.market), ACCOUNT = new PublicKey(K.account);
const WT = Keypair.generate().publicKey;
const NOW = 1_800_000_000;
const ANCHOR = BigInt(I.E);
const PUBLIC_NAMES = ["commitment", "C", "E", "Isnap", "Inow", "Fmax", "lo", "hi", "maintBps", "accountHi", "accountLo", "ownerHi", "ownerLo", "seq", "paramsVersion"];

// An opening as the page makes it (keys from a sign-in, salt from the memo's nonce), with the fixture's collateral at 2x long on $1, 10% maintenance, 25% range width. (The fixture's own 3x is too close to
// liquidation for even a +/-10% band: its 25% range sits right at the maintenance line.)
const N2 = BigInt(I.C) * 2n;
const KEYS = await deriveKeys(new Uint8Array(64).fill(9));
const MEMO = sealMemo(KEYS.memoKey, ACCOUNT, { side: 0, N: N2, tierIndex: 0, widthBps: 2500 });
const OPENING = await positionOpening(KEYS, ACCOUNT, MEMO);
const pos = (over = {}) => ({
  keys: KEYS, side: 0, N: N2, C: BigInt(I.C), account: ACCOUNT, owner: ownerKp.publicKey,
  E: BigInt(I.E), Isnap: BigInt(I.Isnap), ...over,
});
const cm = await commitment(OPENING.posSecret, 0n, N2, OPENING.salt);
const COMMITMENT = Uint8Array.from(Buffer.from(cm.toString(16).padStart(64, "0"), "hex"));

function chain(over = {}) {
  const r = { lo: BigInt(I.lo), hi: BigInt(I.hi) };
  return {
    cluster: "devnet", programId: PROGRAM, watchtower: WT,
    market: { address: MARKET, mark: ANCHOR, ratePerHour: 0n, maxRatePerHour: 100_000_000n, fundingIndex: 0n, lastFundingTs: NOW - 5, ...(over.market ?? {}) },
    account: {
      address: ACCOUNT, owner: ownerKp.publicKey, market: MARKET, status: "Open", seq: 1n, commitment: Uint8Array.from(COMMITMENT), paramsVersion: 1,
      rangeWidthsBps: [1500, 2500, 4000], lo: r.lo, hi: r.hi, rangeExpiry: NOW + 3600, outOfRangeSince: 0, rangeLifetimeSecs: 86_400,
      refreshSlackSecs: 120, maintBps: 1000, memo: MEMO, ...(over.account ?? {}),
    },
  };
}

/** `buildLadder` on a device that takes this ladder's bucket as the position's first (zk-watchtower-safety has the bucket rules). */
const build = (p, c, o) => buildLadder(p, c, { confirmUnknownBucket: () => true, ...o });

/** The upload checks' view of the same chain state. */
function chainLoad() {
  const s = chain();
  return { load: async () => ({ account: { ...s.account, collateral: BigInt(I.C), entryQ64: BigInt(I.E), fundingSnapshot: 0n }, entry: { refresher: WT, commitment: COMMITMENT }, market: s.market }) };
}

/** A fake prover: each proof's bytes carry an index, and the public signals it was made for are kept under that index. */
function fakeProver() {
  const made = [];
  return {
    made,
    prove: async (w) => {
      const i = made.length;
      made.push(w);
      const a = new Uint8Array(48);
      new DataView(a.buffer).setUint32(0, i);
      return { a, b: new Uint8Array(96), c: new Uint8Array(48) };
    },
    signals: (proof) => PUBLIC_NAMES.map((k) => made[new DataView(proof.a.buffer, proof.a.byteOffset).getUint32(0)][k]),
  };
}

test("the health check is the circuit's: the fixture range is provable, a bigger position or a lower mark is not", () => {
  const p = { side: 0n, N: BigInt(I.N), C: BigInt(I.C), E: BigInt(I.E), lo: BigInt(I.lo), hi: BigInt(I.hi), dI: 0n, Fmax: BigInt(I.Fmax), maintBps: 1000n };
  assert.equal(refreshProvable(p), true);
  assert.equal(refreshProvable({ ...p, N: p.N * 2n }), false);
  assert.equal(refreshProvable({ ...p, lo: p.lo / 2n }), false, "a long loses health as the mark falls");
  assert.equal(refreshProvable({ ...p, side: 1n }), false, "the same range short of a 3x long is not healthy at the top");
  assert.equal(refreshProvable({ ...p, lo: p.hi + 1n }), false, "lo above hi");
  assert.equal(refreshProvable({ ...p, dI: 1n << 80n }), false, "funding past the circuit's 80 bits");
  // Funding eats health: past some dI the same range stops being provable.
  assert.equal(refreshProvable({ ...p, dI: p.C * 10n ** 12n / p.N }), false);
  // Linear in the mark, so both ends decide: a mark inside the range is healthy whenever both ends are.
  const mid = (p.lo + p.hi) / 2n;
  assert.equal(healthyAt({ ...p, m: mid }), true);
});

test("picks the widest band whose every range is provable, and none for a position near liquidation", () => {
  const b = chooseBand(pos(), chain(), NOW);
  assert.ok(b);
  assert.equal(b.widthBps, 2500, "the account's current width");
  assert.equal(b.fmax, BigInt(I.Fmax));
  assert.equal(b.bandBps, 2000);
  const check = (r) => refreshProvable({ side: 0n, N: N2, C: BigInt(I.C), E: BigInt(I.E), lo: r.lo, hi: r.hi, dI: 0n, Fmax: b.fmax, maintBps: 1000n });
  assert.ok(b.ranges.every(check));
  for (const wider of [1000, 2000, 3000].filter((x) => x > b.bandBps)) {
    assert.ok(!ladderRanges(ANCHOR, 2500, maxStepBps(2500), wider).every(check), `band ${wider} has an unprovable range`);
  }
  assert.equal(chooseBand(pos({ N: BigInt(I.N) }), chain(), NOW), undefined, "the fixture's 3x: too close to liquidation");
  assert.equal(chooseBand(pos({ side: 1 }), chain(), NOW), undefined, "2x short: a rise eats it faster");
  assert.equal(chooseBand(pos(), chain({ market: { mark: undefined } }), NOW), undefined, "no mark");
  assert.equal(chooseBand(pos(), chain(), NOW, 999), undefined, "a width the account does not offer");
  // A small position fits the widest bucket.
  assert.equal(chooseBand(pos({ N: BigInt(I.C) }), chain(), NOW).bandBps, 3000);
});

test("builds depth x ranges proofs, one per (seq, range), with the band's Fmax and the projected index", async () => {
  const p = fakeProver();
  const progress = [];
  const l = await build(pos(), chain(), { prove: p.prove, depth: 3, now: NOW, onProgress: (x) => progress.push(x) });
  const n = ladderRanges(l.anchor, l.widthBps, l.stepBps, l.bandBps).length;
  assert.equal(p.made.length, 3 * n);
  assert.deepEqual(progress.at(-1), { done: 3 * n, total: 3 * n });
  assert.equal(l.firstSeq, 1n);
  assert.equal(l.depth, 3);
  assert.deepEqual(p.made.map((w) => w.seq), Array.from({ length: 3 * n }, (_, i) => String(1 + Math.floor(i / n))));
  assert.ok(p.made.every((w) => w.Fmax === I.Fmax && w.Inow === "0" && w.Isnap === "0"));
  // The witness for seq 1 at the fixture's range matches the fixture's inputs except the size and the commitment it implies.
  const w = p.made.find((x) => x.seq === "1" && x.lo === I.lo && x.hi === I.hi);
  assert.ok(w, "the anchor range is on the grid");
  for (const k of ["C", "E", "Isnap", "Inow", "Fmax", "lo", "hi", "maintBps", "seq", "paramsVersion", "side"]) assert.equal(w[k], I[k], k);
  assert.equal(w.salt, OPENING.salt.toString());
  assert.equal(w.ownerSecret, OPENING.posSecret.toString());
  assert.equal(w.N, N2.toString());
  assert.equal(w.commitment, cm.toString());
  // With funding accruing, the proofs are made at the index the program would reach now.
  const q = fakeProver();
  const funded = await build(pos(), chain({ market: { ratePerHour: 3600n, fundingIndex: 50n, lastFundingTs: NOW - 10 } }), { prove: q.prove, depth: 1, now: NOW });
  assert.equal(funded.iProof, 60n);
  assert.ok(q.made.every((x) => x.Inow === "60"));
});

test("the upload checks accept what the builder makes: every public input the watchtower rebuilds matches the witness", async () => {
  // zk-watchtower-api.test.mjs shows the rebuilt inputs verify the program's real refresh proof; here they must equal what was proved.
  const p = fakeProver();
  const l = await build(pos(), chain(), { prove: p.prove, depth: 2, now: NOW });
  let checked = 0;
  const verify = async (proof, pub) => { checked++; return JSON.stringify(refreshSignals(pub)) === JSON.stringify(p.signals(proof)); };
  const up = await signedUpload(l, async (m) => ed25519.sign(m, ownerKp.secretKey.subarray(0, 32)), NOW);
  const d = { config: { cluster: "devnet", programId: PROGRAM, watchtower: WT }, store: new MemoryLadderStore(), verify, now: () => NOW, chain: chainLoad() };
  const r = await checkUpload(up.bytes, NOW, up.headers["x-ringside-signature"], d);
  assert.equal(r.ok, true, r.error);
  assert.equal(checked, p.made.length);
  assert.equal(decodeLadder(up.bytes).bandBps, l.bandBps);
  // A ladder proved with another size would not match the chain's commitment. The builder refuses to make one, so this one is made
  // against that size's commitment and then labelled with the chain's.
  const q = fakeProver();
  const other = Uint8Array.from(Buffer.from((await commitment(OPENING.posSecret, 0n, N2 - 1n, OPENING.salt)).toString(16).padStart(64, "0"), "hex"));
  await assert.rejects(build(pos({ N: N2 - 1n }), chain(), { prove: q.prove, depth: 1, now: NOW }), (e) => e.code === "opening");
  const wrong = await build(pos({ N: N2 - 1n }), chain({ account: { commitment: other } }), { prove: q.prove, depth: 1, now: NOW });
  wrong.commitment = Uint8Array.from(COMMITMENT);
  const up2 = await signedUpload(wrong, async (m) => ed25519.sign(m, ownerKp.secretKey.subarray(0, 32)), NOW);
  const r2 = await checkUpload(up2.bytes, NOW, up2.headers["x-ringside-signature"], { ...d, store: new MemoryLadderStore(), verify: async (proof, pub) => JSON.stringify(refreshSignals(pub)) === JSON.stringify(q.signals(proof)) });
  assert.equal(r2.error, "proof");
});

test("uploads over HTTP: 201 for a new ladder, 200 for its replacement, and the refusal code otherwise", async () => {
  const p = fakeProver();
  const l = await build(pos(), chain(), { prove: p.prove, depth: 1, now: NOW });
  const handler = watchtowerHandler({
    config: { cluster: "devnet", programId: PROGRAM, watchtower: WT }, store: new MemoryLadderStore(), now: () => NOW,
    verify: async (proof, pub) => JSON.stringify(refreshSignals(pub)) === JSON.stringify(p.signals(proof)),
    chain: chainLoad(),
  });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}/`;
  try {
    const sign = async (m) => ed25519.sign(m, ownerKp.secretKey.subarray(0, 32));
    assert.deepEqual(await uploadLadder(base, await signedUpload(l, sign, NOW)), { ok: true, status: 201 });
    assert.deepEqual(await uploadLadder(base, await signedUpload(l, sign, NOW)), { ok: true, status: 200 });
    const other = Keypair.generate();
    const bad = await uploadLadder(base, await signedUpload(l, async (m) => ed25519.sign(m, other.secretKey.subarray(0, 32)), NOW));
    assert.deepEqual(bad, { ok: false, status: 401, error: "signature" });
  } finally {
    server.close();
  }
});

test("refuses a closed position, a bad depth and a band-less position, and stops when aborted", async () => {
  const p = fakeProver();
  await assert.rejects(build(pos(), chain({ account: { status: "PendingClose" } }), { prove: p.prove, now: NOW }), (e) => e instanceof BuildError && e.code === "status");
  await assert.rejects(build(pos(), chain(), { prove: p.prove, now: NOW, depth: 0 }), (e) => e.code === "depth");
  await assert.rejects(build(pos(), chain(), { prove: p.prove, now: NOW, depth: MAX_DEPTH + 1 }), (e) => e.code === "depth");
  await assert.rejects(build(pos({ N: BigInt(I.N) }), chain(), { prove: p.prove, now: NOW }), (e) => e.code === "band");
  assert.equal(p.made.length, 0, "nothing proved for a refused build");
  const ac = new AbortController();
  const q = fakeProver();
  await assert.rejects(build(pos(), chain(), { prove: async (w) => { if (q.made.length === 4) ac.abort(); return q.prove(w); }, now: NOW, signal: ac.signal }), (e) => e.code === "aborted");
  assert.equal(q.made.length, 5);
});
