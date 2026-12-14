// Phone proving plan PR 4: batch mode (warm prover, wake lock, progress, resume from saved proofs only).
import test from "node:test";
import assert from "node:assert/strict";
import { runBatch, ProofStore } from "../dist/zk/batch-prover.js";

function kv() {
  const m = new Map();
  return {
    m,
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    key: (i) => [...m.keys()][i] ?? null,
    get length() { return m.size; },
  };
}
const proofFor = (n) => ({ a: new Uint8Array(48).fill(n), b: new Uint8Array(96).fill(n), c: new Uint8Array(48).fill(n), publicSignals: [String(n)] });
const jobs = (n) => Array.from({ length: n }, (_, i) => ({ key: `rung-${i}`, circuit: "settle", witness: async () => ({ secret: `s${i}`, i: String(i) }) }));

function fakeProver(log, failAt = -1) {
  return {
    warm: async (c) => log.push(`warm ${c}`),
    prove: async (c, w) => { if (Number(w.i) === failAt) throw new Error("boom"); log.push(`prove ${w.i}`); return proofFor(Number(w.i) + 1); },
  };
}

test("proves every rung once, warms once, reports progress and releases the wake lock", async () => {
  const log = []; const store = new ProofStore(kv()); const progress = [];
  let released = 0;
  const out = await runBatch({ batchId: "L1", jobs: jobs(3), prover: fakeProver(log), store,
    wakeLock: async () => ({ release: async () => { released++; } }), onProgress: (p) => progress.push(p.done) });
  assert.deepEqual(log, ["warm settle", "prove 0", "prove 1", "prove 2"]);
  assert.deepEqual(progress, [0, 1, 2, 3]);
  assert.equal(released, 1);
  assert.deepEqual(out.map((p) => p.publicSignals[0]), ["1", "2", "3"]);
});

test("a stopped batch resumes from saved proofs without proving them again", async () => {
  const k = kv(); const store = new ProofStore(k);
  await assert.rejects(runBatch({ batchId: "L2", jobs: jobs(4), prover: fakeProver([], 2), store }), /boom/);
  const log = []; const progress = [];
  const out = await runBatch({ batchId: "L2", jobs: jobs(4), prover: fakeProver(log), store, onProgress: (p) => progress.push(p) });
  assert.deepEqual(log, ["warm settle", "prove 2", "prove 3"]);
  assert.equal(progress[0].resumed, 2);
  assert.deepEqual(out[0].a, new Uint8Array(48).fill(1));
});

test("only finished proofs are stored, never witness inputs", async () => {
  const k = kv();
  await runBatch({ batchId: "L3", jobs: jobs(2), prover: fakeProver([]), store: new ProofStore(k) });
  const all = [...k.m.values()].join("");
  assert.ok(!all.includes("secret") && !/"s[01]"/.test(all));
  assert.equal(k.m.size, 2);
});

test("clear drops one batch's proofs and leaves others", async () => {
  const k = kv(); const store = new ProofStore(k);
  store.put("A", "x", proofFor(1)); store.put("B", "x", proofFor(2)); k.setItem("other", "1");
  store.clear("A");
  assert.equal(store.get("A", "x"), null);
  assert.equal(store.get("B", "x").publicSignals[0], "2");
  assert.equal(k.getItem("other"), "1");
});

test("duplicate keys and abort are refused; a broken saved entry is proved again", async () => {
  const store = new ProofStore(kv());
  await assert.rejects(runBatch({ batchId: "D", jobs: [...jobs(1), ...jobs(1)], prover: fakeProver([]), store }), /Duplicate/);
  const ac = new AbortController(); ac.abort();
  await assert.rejects(runBatch({ batchId: "E", jobs: jobs(1), prover: fakeProver([]), store, signal: ac.signal }), /stopped/);
  const k = kv(); k.setItem("ringside-zk-batch-v1:F:rung-0", "{bad");
  const log = [];
  await runBatch({ batchId: "F", jobs: jobs(1), prover: fakeProver(log), store: new ProofStore(k) });
  assert.deepEqual(log, ["warm settle", "prove 0"]);
});
