// Phone proving plan PR 2: the proving worker protocol (handler and main-thread client), with a fake worker.
import test from "node:test";
import assert from "node:assert/strict";
import { makeProverHandler, WorkerProver, proveErrorText } from "../dist/zk/prover-worker-core.js";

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
