// Batch proving of a watchtower ladder (src/zk/ladder-batch.ts): main's ladder builder with a warm prover, a wake lock, progress and
// resume from saved proofs. The position setup is that of zk-ladder-builder.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { ed25519 } from "@noble/curves/ed25519.js";
import { Keypair, PublicKey } from "@solana/web3.js";
import { commitment } from "../dist/zk/commit.js";
import { sealMemo } from "../dist/zk/memo.js";
import { positionOpening } from "../dist/zk/opening.js";
import { deriveKeys } from "../dist/zk/keys.js";
import { buildLadder, signedUpload } from "../dist/zk/ladder-builder.js";
import { checkUpload } from "../dist/zk/watchtower-api.js";
import { MemoryLadderStore } from "../dist/zk/watchtower-store.js";
import { refreshVerifier, signalsVerifier } from "../dist/zk/watchtower-verify.js";
import { createPageProver } from "../dist/zk/page/proving.js";
import { prove, terminateProver } from "../dist/zk/prove.js";
import { buildLadderBatch, REFRESH_PUBLIC } from "../dist/zk/ladder-batch.js";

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


function kv() {
  const m = new Map();
  return { m, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), key: (i) => [...m.keys()][i] ?? null, get length() { return m.size; } };
}
/** Proofs whose bytes say which witness they are for. */
function prover({ failAt = Infinity } = {}) {
  const made = [], warmed = [];
  return {
    made, warmed,
    warm: async (c) => warmed.push(c),
    prove: async (c, w) => {
      if (made.length === failAt) throw new Error("tab closed");
      made.push(w);
      const a = new Uint8Array(48).fill(1), b = new Uint8Array(96).fill(2), d = new Uint8Array(48);
      new DataView(a.buffer).setBigUint64(0, BigInt.asUintN(64, BigInt(w.lo) + (BigInt(w.seq) << 3n)));
      return { a, b, c: d, publicSignals: [] };
    },
  };
}
const opts = (over = {}) => ({ depth: 2, confirmUnknownBucket: () => true, now: () => NOW, store: kv(), verifySaved: async () => true, ...over });

test("a batch makes the same ladder as the builder, warming the prover once", async () => {
  const p = prover(), progress = [];
  const { ladder, resumed } = await buildLadderBatch(pos(), async () => chain(), opts({ prover: p, onProgress: (x) => progress.push(x) }));
  const plain = await buildLadder(pos(), chain(), { depth: 2, now: NOW, confirmUnknownBucket: () => true, prove: (w) => prover().prove("refresh", w) });
  assert.deepEqual(ladder, plain);
  assert.equal(resumed, 0);
  assert.deepEqual(p.warmed, ["refresh"]);
  assert.equal(progress.at(-1).done, progress.at(-1).total);
  assert.equal(p.made.length, progress.at(-1).total);
});

test("a stopped batch resumes with the same anchor and only proves what is missing, though the price moved and time passed", async () => {
  const store = kv();
  await assert.rejects(buildLadderBatch(pos(), async () => chain(), opts({ store, prover: prover({ failAt: 3 }) })), /tab closed/);
  let reads = 0;
  const p = prover(), progress = [];
  const { ladder, resumed } = await buildLadderBatch(pos(), async () => { reads++; return chain({ market: { mark: ANCHOR + ANCHOR / 1000n } }); }, opts({ store, prover: p, now: () => NOW + 120, onProgress: (x) => progress.push(x) }));
  assert.equal(reads, 1, "the account is read again");
  assert.equal(resumed, 3);
  assert.equal(ladder.anchor, ANCHOR);
  assert.equal(p.made.length, progress.at(-1).total - 3);
  assert.equal(progress.at(-1).resumed, 3);
});

test("saved proofs are not used when they are old, the price has left them, or the account has changed", async () => {
  for (const [why, over, later] of [
    ["old", {}, NOW + 3600],
    ["price", { market: { mark: ANCHOR + ANCHOR / 5n } }, NOW],
    ["seq", { account: { seq: 2n } }, NOW],
    ["funding cap", { market: { maxRatePerHour: 50_000_000n } }, NOW],
  ]) {
    const store = kv();
    await assert.rejects(buildLadderBatch(pos(), async () => chain(), opts({ store, prover: prover({ failAt: 3 }) })), /tab closed/);
    const p = prover();
    const { resumed } = await buildLadderBatch(pos(), async () => chain(over), opts({ store, prover: p, now: () => later, confirmUnknownBucket: () => true }));
    assert.equal(resumed, 0, why);
  }
});

test("the opening comes from the account as just read: a memo that does not open it stops the batch before any proof", async () => {
  const store = kv();
  await assert.rejects(buildLadderBatch(pos(), async () => chain(), opts({ store, prover: prover({ failAt: 3 }) })), /tab closed/);
  const p = prover();
  const other = sealMemo(KEYS.memoKey, ACCOUNT, { side: 0, N: N2, tierIndex: 0, widthBps: 2500 }); // a fresh nonce, so another salt
  await assert.rejects(buildLadderBatch(pos(), async () => chain({ account: { memo: other } }), opts({ store, prover: p })), (e) => e.code === "opening");
  assert.equal(p.made.length, 0);
});

test("the first ladder's bucket holds for a batch too", async () => {
  const buckets = { get: () => 3000, set: () => assert.fail("not replaced") };
  const p = prover();
  await assert.rejects(buildLadderBatch(pos(), async () => chain(), opts({ prover: p, buckets })), (e) => e.code === "bucket");
  assert.equal(p.made.length, 0);
});

test("only finished proofs and public market values are stored, and forget() removes them", async () => {
  const store = kv();
  store.setItem("other", "1");
  const p = prover();
  const { forget } = await buildLadderBatch(pos(), async () => chain(), opts({ store, prover: p }));
  const all = [...store.m].flat().join("\n");
  const hex = (x) => x.toString(16);
  for (const secret of [OPENING.posSecret, OPENING.salt]) assert.ok(!all.includes(String(secret)) && !all.includes(hex(secret)));
  assert.ok(!/ownerSecret|salt|"side"|"N"/.test(all));
  assert.ok(store.length > 1);
  forget();
  assert.deepEqual([...store.m.keys()], ["other"]);
});

test("a damaged saved proof is proved again, and storage that refuses writes does not stop the batch", async () => {
  const store = kv();
  await buildLadderBatch(pos(), async () => chain(), opts({ store, prover: prover() }));
  const [k] = [...store.m.keys()].filter((x) => x.includes(":p:"));
  store.setItem(k, '{"a":"00","b":"00","c":"00"}');
  const p = prover();
  await buildLadderBatch(pos(), async () => chain(), opts({ store, prover: p }));
  assert.equal(p.made.length, 1);
  const full = { ...kv(), setItem: () => { throw new Error("QuotaExceededError"); } };
  assert.ok((await buildLadderBatch(pos(), async () => chain(), opts({ store: full, prover: prover() }))).ladder);
});

test("a saved proof that does not verify for its row is proved again", async () => {
  const store = kv();
  await buildLadderBatch(pos(), async () => chain(), opts({ store, prover: prover() }));
  const [k] = [...store.m.keys()].filter((x) => x.includes(":p:"));
  const forged = { a: "07".repeat(48), b: "07".repeat(96), c: "07".repeat(48) };
  store.setItem(k, JSON.stringify(forged));
  const p = prover(), checked = [];
  const verifySaved = async (proof, signals) => { checked.push(signals); return proof.a[0] !== 7; };
  const { ladder, resumed } = await buildLadderBatch(pos(), async () => chain(), opts({ store, prover: p, verifySaved }));
  assert.equal(p.made.length, 1);
  assert.equal(resumed, ladder.proofs.flat().length - 1);
  assert.ok(checked.every((s) => s.length === REFRESH_PUBLIC.length && s.every((x) => /^\d+$/.test(x))));
  assert.ok(!JSON.stringify([...store.m.values()]).includes(forged.a));
});

test("a wake lock that arrives after the batch, or is replaced, is released", async () => {
  const listeners = new Set();
  globalThis.document = { visibilityState: "visible", addEventListener: (_, f) => listeners.add(f), removeEventListener: (_, f) => listeners.delete(f) };
  try {
    let held = 0, asked = 0, late;
    const lock = () => { held++; return { release: async () => { held--; } }; };
    const wakeLock = () => (++asked === 3 ? new Promise((r) => { late = () => r(lock()); }) : Promise.resolve(lock()));
    let shown = 0;
    const onProgress = () => { if (shown < 2) { shown++; for (const f of listeners) f(); } };
    await buildLadderBatch(pos(), async () => chain(), opts({ prover: prover(), wakeLock, onProgress }));
    assert.equal(asked, 3);
    late();
    await new Promise((r) => setImmediate(r));
    assert.equal(held, 0);
  } finally { delete globalThis.document; }
});

test("the screen is kept awake while proving and released afterwards, also on failure", async () => {
  let held = 0, asked = 0;
  const wakeLock = async () => { asked++; held++; return { release: async () => { held--; } }; };
  await buildLadderBatch(pos(), async () => chain(), opts({ prover: prover(), wakeLock }));
  await assert.rejects(buildLadderBatch(pos(), async () => chain(), opts({ prover: prover({ failAt: 1 }), wakeLock })), /tab closed/);
  assert.equal(asked, 2);
  assert.equal(held, 0);
});

test("saved proofs are looked up by exactly the refresh circuit's public inputs", () => {
  const src = readFileSync(new URL("../../zk/circuits/refresh.circom", import.meta.url), "utf8");
  const list = /component main \{public \[([^\]]*)\]/.exec(src)[1].split(",").map((x) => x.trim());
  assert.deepEqual([...REFRESH_PUBLIC], list);
});

const build = new URL("../../zk/build/", import.meta.url);
const noKeys = !existsSync(new URL("refresh_final.zkey", build)) && "zk/build (DEV proving keys) not present";

test("a resumed batch of real proofs passes the watchtower's upload checks", { skip: noKeys }, async () => {
  const real = { wasm: new Uint8Array(readFileSync(new URL("refresh_js/refresh.wasm", build))), zkey: new Uint8Array(readFileSync(new URL("refresh_final.zkey", build))) };
  let made = 0;
  const page = createPageProver({ spawn: null, files: async () => real, inThread: (c, w, f) => { made++; return prove(c, w, f); } });
  const vkey = JSON.parse(readFileSync(new URL("../../zk/spec/vkeys/refresh_vkey.json", import.meta.url)));
  const verifySaved = signalsVerifier(vkey);
  const stop = new AbortController(), store = kv();
  await assert.rejects(buildLadderBatch(pos(), async () => chain(), opts({ store, depth: 1, prover: page, verifySaved, signal: stop.signal, onProgress: (p) => { if (p.done === 2) stop.abort(); } })), (e) => e.code === "aborted");
  const { ladder, resumed } = await buildLadderBatch(pos(), async () => chain(), opts({ store, depth: 1, prover: page, verifySaved }));
  assert.equal(resumed, 2);
  assert.equal(made, ladder.proofs[0].length);
  const up = await signedUpload(ladder, async (m) => ed25519.sign(m, ownerKp.secretKey.subarray(0, 32)), NOW);
  const r = await checkUpload(up.bytes, NOW, up.headers["x-ringside-signature"], {
    config: { cluster: "devnet", programId: PROGRAM, watchtower: WT }, store: new MemoryLadderStore(), now: () => NOW,
    verify: refreshVerifier(vkey),
    chain: { load: async () => ({ account: { ...chain().account, collateral: BigInt(I.C), entryQ64: BigInt(I.E), fundingSnapshot: 0n }, entry: { refresher: WT, commitment: COMMITMENT }, market: chain().market }) },
  });
  assert.equal(r.ok, true, r.error);
  await terminateProver();
});
