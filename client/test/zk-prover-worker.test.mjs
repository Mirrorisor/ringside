// Phone proving plan PR 2: the proving worker protocol (handler and main-thread client), with a fake worker.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";
import * as snarkjs from "snarkjs";
import { makeProverHandler, WorkerProver, proveErrorText } from "../dist/zk/prover-worker-core.js";
import { createPageProver } from "../dist/zk/page/proving.js";
import { openWitness } from "../dist/zk/inputs.js";
import { prove, terminateProver } from "../dist/zk/prove.js";

// The DEV proving files (zk/build) are not committed, so CI skips the real proof, as in zk-inputs.test.mjs.
const noKeys = !existsSync(new URL("../../zk/build/open_final.zkey", import.meta.url)) && "zk/build (DEV proving keys) not present";
async function openCase() {
  const { meta } = JSON.parse(readFileSync(new URL("../../tests/fixtures/zk/open_long_ok.json", import.meta.url)));
  const i = meta.inputs, B = BigInt;
  return openWitness({
    posSecret: B(i.ownerSecret), salt: B(i.salt), side: B(i.side), N: B(i.N), C: B(i.C), account: new PublicKey(meta.keys.account), owner: new PublicKey(meta.keys.owner),
    seq: B(i.seq), paramsVersion: B(i.paramsVersion), bandLo: B(i.bandLo), bandHi: B(i.bandHi), lo: B(i.lo), hi: B(i.hi), Fmax: B(i.Fmax),
    maintBps: B(i.maintBps), maxLev: B(i.maxLev), maxNotional: B(i.maxNotional),
  });
}

const proof = { a: new Uint8Array(48), b: new Uint8Array(96), c: new Uint8Array(48), publicSignals: ["1"] };

function fakeWorker(handler, log) {
  const w = {
    onmessage: null, onerror: null, terminated: false,
    postMessage(msg, transfer = []) {
      log.push({ type: msg.type, circuit: msg.circuit, transfer: transfer.length });
      handler(msg).then((r) => w.onmessage?.({ data: r }));
    },
    terminate() { w.terminated = true; },
  };
  return w;
}

test("files go to the worker once per circuit; later proofs send only the witness", async () => {
  const calls = [];
  const handler = makeProverHandler(async (c, w, f) => { calls.push({ c, w, wasm: f.wasm.length }); return proof; });
  const log = [];
  let fetches = 0;
  const p = new WorkerProver(() => fakeWorker(handler, log), async () => { fetches++; return { wasm: new Uint8Array(3), zkey: new Uint8Array(5) }; });
  await p.prove("open", { x: "1" });
  await p.prove("open", { x: "2" });
  assert.deepEqual(log.map((l) => l.type), ["load", "prove", "prove"]);
  assert.equal(log[0].transfer, 2, "files are transferred, not copied");
  assert.equal(fetches, 1);
  assert.deepEqual(calls.map((c) => c.w.x), ["1", "2"]);
});

test("transferring files leaves the page's cached bytes intact", async () => {
  const cached = { wasm: new Uint8Array([1, 2, 3]), zkey: new Uint8Array([4, 5]) };
  const handler = makeProverHandler(async () => proof);
  const w = fakeWorker(handler, []);
  const post = w.postMessage;
  w.postMessage = (msg, transfer = []) => { for (const b of transfer) structuredClone(b, { transfer: [b] }); post(msg, transfer); };
  const p = new WorkerProver(() => w, async () => cached);
  await p.prove("settle", {});
  assert.equal(cached.wasm.length, 3);
  assert.equal(cached.zkey.length, 2);
});

test("a proof for a circuit that was never loaded is refused", async () => {
  const handler = makeProverHandler(async () => proof);
  const r = await handler({ id: 7, type: "prove", circuit: "refresh", witness: {} });
  assert.equal(r.ok, false);
  assert.match(r.error, /refresh proving files are not loaded/);
});

test("prover errors come back as one short line without the witness", async () => {
  const secret = "123456789012345678901234567890";
  const handler = makeProverHandler(async () => { throw new Error(`Assert Failed.\nError in template Open_1 line: 88\nsignal ${secret}`); });
  await handler({ id: 1, type: "load", circuit: "open", wasm: new Uint8Array(1), zkey: new Uint8Array(1) });
  const r = await handler({ id: 2, type: "prove", circuit: "open", witness: { s: secret } });
  assert.equal(r.ok, false);
  assert.ok(!r.error.includes(secret));
  assert.equal(proveErrorText(new Error("a\nb")), "The proof could not be made: a");
  const p = new WorkerProver(() => fakeWorker(handler, []), async () => ({ wasm: new Uint8Array(1), zkey: new Uint8Array(1) }));
  await assert.rejects(p.prove("open", { s: secret }), (e) => !e.message.includes(secret));
});

test("a worker that dies fails pending proofs, and the next proof starts a new worker and reloads files", async () => {
  const spawned = [];
  let hang = true;
  const p = new WorkerProver(() => {
    const handler = makeProverHandler(async () => proof);
    const w = fakeWorker(async (m) => { if (hang && m.type === "prove") return new Promise(() => {}); return handler(m); }, []);
    spawned.push(w);
    return w;
  }, async () => ({ wasm: new Uint8Array(1), zkey: new Uint8Array(1) }));
  const first = p.prove("open", {});
  await new Promise((r) => setTimeout(r, 5));
  spawned[0].onerror();
  await assert.rejects(first, /proving worker stopped/);
  assert.ok(spawned[0].terminated);
  hang = false;
  assert.deepEqual(await p.prove("open", {}), proof);
  assert.equal(spawned.length, 2);
});

// ---- adapted to main: fallback, start-up limit, redaction, and the page's own wiring ------------------------------------------

const files = async () => ({ wasm: new Uint8Array(1), zkey: new Uint8Array(1) });
const inThread = (log) => async (c) => { log.push(c); return { ...proof, publicSignals: ["in-thread"] }; };
const goodWorker = () => fakeWorker(makeProverHandler(async () => proof), []);

test("without workers the page proves on its own thread", async () => {
  const log = [];
  const p = createPageProver({ spawn: null, files, inThread: inThread(log) });
  assert.deepEqual((await p.prove("open", {})).publicSignals, ["in-thread"]);
  assert.deepEqual(log, ["open"]);
});

test("a worker that cannot be made, dies, or never answers falls back to the page's thread and is not retried", async () => {
  const dead = () => { const w = { onmessage: null, onerror: null, postMessage() { queueMicrotask(() => w.onerror?.({})); }, terminate() {} }; return w; };
  const silent = () => ({ onmessage: null, onerror: null, postMessage() {}, terminate() {} });
  const refused = () => { throw new Error("SecurityError"); };
  for (const make of [refused, dead, silent]) {
    const log = [];
    let spawned = 0;
    const p = createPageProver({ spawn: () => { spawned++; return make(); }, files, inThread: inThread(log), startTimeoutMs: 20 });
    assert.deepEqual((await p.prove("refresh", {})).publicSignals, ["in-thread"]);
    await p.prove("settle", {});
    assert.deepEqual(log, ["refresh", "settle"]);
    assert.equal(spawned, 1);
  }
});

test("a proof the worker refuses is not tried again on the page, and a file problem keeps its own error", async () => {
  const log = [];
  const failing = () => fakeWorker(makeProverHandler(async () => { throw new Error("Assert Failed."); }), []);
  await assert.rejects(createPageProver({ spawn: failing, files, inThread: inThread(log) }).prove("open", {}), /Assert Failed/);
  class Stale extends Error {}
  const p = createPageProver({ spawn: goodWorker, files: async () => { throw new Stale("reload"); }, inThread: inThread(log) });
  await assert.rejects(p.prove("open", {}), Stale);
  assert.deepEqual(log, []);
});

test("reset stops the worker and a proof in flight is not moved to the page", async () => {
  const log = [];
  const workers = [];
  const spawn = () => {
    const handler = makeProverHandler(async () => proof);
    const w = fakeWorker((m) => (m.type === "prove" ? new Promise(() => {}) : handler(m)), []);
    workers.push(w);
    return w;
  };
  const p = createPageProver({ spawn, files, inThread: inThread(log) });
  const pending = p.prove("open", {});
  await new Promise((r) => setTimeout(r, 5));
  p.reset();
  await assert.rejects(pending, /closed/);
  assert.ok(workers[0].terminated);
  assert.deepEqual(log, []);
});

test("long numbers and keys are cut out of a worker error", () => {
  const big = "98765432109876543210987654321";
  const hexKey = "ab".repeat(32);
  const out = proveErrorText(new Error(`Cannot convert ${big} to a BigInt near ${hexKey}`));
  assert.ok(!out.includes(big) && !out.includes(hexKey), out);
  assert.match(out, /Cannot convert/);
});

test("a real open proof through the worker protocol verifies against the committed key", { skip: noKeys }, async () => {
  const at = (p) => new URL(`../../zk/build/${p}`, import.meta.url);
  const real = { wasm: new Uint8Array(readFileSync(at("open_js/open.wasm"))), zkey: new Uint8Array(readFileSync(at("open_final.zkey"))) };
  let verified = null;
  const handler = makeProverHandler(async (c, w, f) => {
    const out = await snarkjs.groth16.fullProve(w, f.wasm, f.zkey);
    const vkey = JSON.parse(readFileSync(new URL(`../../zk/spec/vkeys/${c}_vkey.json`, import.meta.url)));
    verified = await snarkjs.groth16.verify(vkey, out.publicSignals, out.proof);
    return prove(c, w, f);
  });
  // What postMessage does: a structured clone, with the file buffers moved.
  const worker = () => {
    const w = { onmessage: null, onerror: null, terminate() {}, postMessage(msg, transfer = []) { handler(structuredClone(msg, { transfer })).then((r) => w.onmessage({ data: structuredClone(r) })); } };
    return w;
  };
  const p = createPageProver({ spawn: worker, files: async () => real, inThread: async () => { throw new Error("must use the worker"); } });
  const out = await p.prove("open", await openCase());
  assert.equal(verified, true);
  assert.equal(out.a.length, 48);
  assert.equal(out.b.length, 96);
  assert.equal(real.zkey.length > 0, true);
  await terminateProver();
});

test("the private page proves through the worker, stops it on disconnect, and the worker is made inline", () => {
  const main = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  assert.ok(!/await prove\(/.test(main), "no proof is made directly on the page");
  assert.equal(main.match(/await proveOnDevice\(/g)?.length, 3);
  assert.match(main, /prover-worker\?worker&inline/, "inline: the worker takes the page's CSP and cannot be from another build");
  assert.match(/function disconnect\(\) \{[\s\S]*?\n\}/.exec(main)[0], /prover\.reset\(\)/);
});

test("reset while the files are still loading starts no worker afterwards", async () => {
  const log = [];
  let spawned = 0, give;
  const p = createPageProver({ spawn: () => { spawned++; return goodWorker(); }, files: () => new Promise((r) => { give = r; }), inThread: inThread(log) });
  const pending = p.prove("open", {});
  await new Promise((r) => setTimeout(r, 5));
  p.reset();
  give(await files());
  await assert.rejects(pending, /closed/);
  assert.equal(spawned, 0);
  assert.deepEqual(log, []);
});
