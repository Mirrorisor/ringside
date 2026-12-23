// Limits and failure handling of page proving (review findings PV-M1, PV-L3, PV-L4, PV-L5).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { makeProverHandler, WorkerProver, ProofTimeoutError, proveFailureKind } from "../dist/zk/prover-worker-core.js";
import { createPageProver } from "../dist/zk/page/proving.js";
import { withinVisible, PROOF_LIMIT_MS } from "../dist/zk/page/deadline.js";

const proof = { a: new Uint8Array(48), b: new Uint8Array(96), c: new Uint8Array(48), publicSignals: ["worker"] };
const files = async () => ({ wasm: new Uint8Array(1), zkey: new Uint8Array(1) });
const inThread = (log) => async (c) => { log.push(c); return { ...proof, publicSignals: ["in-thread"] }; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A worker over a real handler. `reply` may delay or swallow a reply. */
function worker(prove = async () => proof, { reply = (msg, send) => send(), spawned = [] } = {}) {
  const handler = makeProverHandler(prove);
  const w = {
    onmessage: null, onerror: null, terminated: false, seen: [],
    postMessage(msg) { w.seen.push(msg.type); handler(msg).then((r) => reply(msg, () => w.onmessage?.({ data: r }))); },
    terminate() { w.terminated = true; },
  };
  spawned.push(w);
  return w;
}
const silentOnProve = { reply: (msg, send) => { if (msg.type !== "prove") send(); } };

// ---- PV-M1: a proof that never answers ----------------------------------------------------------------------------------------
test("a proof with no answer fails after the limit, stops the worker, and the next proof gets a new one", async () => {
  const spawned = [], log = [];
  let silent = true;
  const p = createPageProver({ spawn: () => worker(undefined, { ...(silent ? silentOnProve : {}), spawned }), files, inThread: inThread(log), proofLimitMs: 60 });
  await assert.rejects(p.prove("open", {}), ProofTimeoutError);
  assert.ok(spawned[0].terminated);
  assert.deepEqual(log, [], "not tried on the page at once");
  silent = false;
  assert.deepEqual((await p.prove("open", {})).publicSignals, ["worker"]);
  assert.equal(spawned.length, 2);
});

test("a late answer from a timed-out proof is never returned", async () => {
  let release;
  const late = new Promise((r) => { release = r; });
  const results = [];
  const p = createPageProver({ spawn: () => worker(undefined, { reply: (msg, send) => (msg.type === "prove" ? late.then(send) : send()) }), files, inThread: inThread([]), proofLimitMs: 40 });
  await p.prove("open", {}).then((r) => results.push(r), () => results.push("failed"));
  release();
  await sleep(20);
  assert.deepEqual(results, ["failed"]);
});

test("after two proofs in a row without an answer the page proves on its own thread", async () => {
  const log = [];
  const p = createPageProver({ spawn: () => worker(undefined, silentOnProve), files, inThread: inThread(log), proofLimitMs: 30 });
  await assert.rejects(p.prove("open", {}), ProofTimeoutError);
  await assert.rejects(p.prove("open", {}), ProofTimeoutError);
  assert.deepEqual((await p.prove("open", {})).publicSignals, ["in-thread"]);
});

test("without a worker the limit holds too, the late result is dropped and the prover is reset", async () => {
  let release, resets = 0;
  const p = createPageProver({ spawn: null, files, inThread: () => new Promise((r) => { release = r; }), proofLimitMs: 30, resetInThread: () => { resets++; } });
  const results = [];
  await p.prove("settle", {}).then((r) => results.push(r), (e) => results.push(e.constructor.name));
  release(proof);
  await sleep(10);
  assert.deepEqual(results, ["ProofTimeoutError"]);
  assert.equal(resets, 1);
});

test("time with the page hidden does not count towards the limit", async () => {
  let hidden = true, settled = false;
  const work = new Promise(() => {});
  const p = withinVisible(work, 60, () => new Error("too long"), () => hidden).catch((e) => { settled = true; return e; });
  await sleep(150);
  assert.equal(settled, false);
  hidden = false;
  assert.match((await p).message, /too long/);
});

test("the default limit is minutes", () => {
  assert.equal(PROOF_LIMIT_MS, 5 * 60_000);
});

// ---- PV-L5: the start limit belongs to the load alone --------------------------------------------------------------------------
test("loading a second circuit during a long proof does not end either", async () => {
  const w = () => worker(async () => { await sleep(120); return proof; }, {
    // A real worker answers one message at a time: a load sent during a proof is answered after it.
    reply: (() => { let busy = Promise.resolve(); return (msg, send) => { busy = busy.then(async () => { if (msg.type === "prove") await sleep(120); send(); }); }; })(),
  });
  const p = new WorkerProver(w, files, 50);
  const first = p.prove("open", {});
  await sleep(20);
  const second = p.warm("settle");
  await first;
  await second;
});

test("a worker that cannot be started leaves no timer behind", async () => {
  const before = process.getActiveResourcesInfo().filter((x) => x === "Timeout").length;
  const p = new WorkerProver(() => { throw new Error("refused"); }, files, 10_000);
  await assert.rejects(p.warm("open"), /could not be started/);
  assert.equal(process.getActiveResourcesInfo().filter((x) => x === "Timeout").length, before);
});

// ---- PV-L4: why the worker failed decides what happens next --------------------------------------------------------------------
test("failures are told apart: a refused witness, no memory, or anything else", () => {
  assert.equal(proveFailureKind(new Error("Assert Failed. Error in template Open_1 line: 88")), "refused");
  assert.equal(proveFailureKind(new Error("Not all inputs have been set. Only 3 out of 4")), "refused");
  assert.equal(proveFailureKind(new RangeError("Array buffer allocation failed")), "memory");
  assert.equal(proveFailureKind(new RangeError("WebAssembly.Memory(): could not allocate memory")), "memory");
  assert.equal(proveFailureKind(new Error("out of memory")), "memory");
  assert.equal(proveFailureKind(new TypeError("x is not a function")), "failed");
});

test("another failure in the worker drops it and proves once on the page; the next proof starts a new worker", async () => {
  const spawned = [], log = [];
  let broken = true;
  const p = createPageProver({ spawn: () => worker(async () => { if (broken) throw new TypeError("x is not a function"); return proof; }, { spawned }), files, inThread: inThread(log) });
  assert.deepEqual((await p.prove("open", {})).publicSignals, ["in-thread"]);
  assert.ok(spawned[0].terminated);
  broken = false;
  assert.deepEqual((await p.prove("open", {})).publicSignals, ["worker"]);
  assert.deepEqual(log, ["open"]);
});

test("out of memory is not tried again on the page: the worker is dropped and the error says what to do", async () => {
  const spawned = [], log = [];
  const p = createPageProver({ spawn: () => worker(async () => { throw new RangeError("Array buffer allocation failed"); }, { spawned }), files, inThread: inThread(log) });
  await assert.rejects(p.prove("open", {}), /ran out of memory.*close other tabs/i);
  assert.ok(spawned[0].terminated);
  assert.deepEqual(log, []);
  // A worker that dies saying so is the same case.
  const dying = () => { const w = { onmessage: null, onerror: null, postMessage() { queueMicrotask(() => w.onerror?.({ message: "Uncaught RangeError: Out of memory" })); }, terminate() {} }; return w; };
  await assert.rejects(createPageProver({ spawn: dying, files, inThread: inThread(log) }).prove("open", {}), /ran out of memory/i);
  assert.deepEqual(log, []);
});

// ---- PV-L3: disconnect ends every proof asked for before it ---------------------------------------------------------------------
test("an action begun before a disconnect starts no worker and gets no proof", async () => {
  const spawned = [], log = [];
  const p = createPageProver({ spawn: () => worker(undefined, { spawned }), files, inThread: inThread(log) });
  const job = p.session();
  p.reset();
  await assert.rejects(job.prove("open", {}), /disconnected/);
  assert.equal(spawned.length, 0);
  assert.deepEqual((await p.session().prove("open", {})).publicSignals, ["worker"]);
});

test("a disconnect during a proof on the page's thread means the result is not returned", async () => {
  let release;
  const p = createPageProver({ spawn: null, files, inThread: () => new Promise((r) => { release = r; }) });
  const out = p.session().prove("open", {});
  await sleep(5);
  p.reset();
  release(proof);
  await assert.rejects(out, /disconnected/);
});

test("the page takes a proving session at the start of each of its three actions", () => {
  const main = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  for (const [name, circuit] of [["doOpen", "open"], ["doRefresh", "refresh"], ["doSettle", "settle"]]) {
    const a = main.indexOf(`async function ${name}(`), body = main.slice(a, main.indexOf("\n}\n", a));
    const at = body.indexOf("const job = prover.session();");
    assert.ok(at > 0 && at < body.indexOf("await", body.indexOf("await run(") + 5), `${name}: before anything is awaited`);
    assert.match(body, new RegExp(`await job\\.prove\\("${circuit}", w\\)`), name);
  }
});
