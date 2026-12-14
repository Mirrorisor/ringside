// Phone proving plan PR 3: prover files from Cache Storage, checked by hash.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { parseManifest, proverFile, pruneProverCache, loadManifest, cacheKey } from "../dist/zk/page/prover-cache.js";

const hex = (b) => crypto.createHash("sha256").update(b).digest("hex");
const enc = (s) => new TextEncoder().encode(s);

function deps(server) {
  const store = new Map();
  const fetched = [];
  return {
    store, fetched,
    d: {
      cache: async () => ({
        match: async (k) => (store.has(k) ? { arrayBuffer: async () => store.get(k).slice().buffer } : undefined),
        put: async (k, res) => { store.set(k, res); },
        delete: async (k) => { const u = new URL(k, "https://pilot.example/zk/"); return store.delete(k) || store.delete(`.${u.pathname}${u.search}`); },
        keys: async () => [...store.keys()].map((k) => ({ url: new URL(k, "https://pilot.example/").href })),
      }),
      fetch: async (url) => {
        fetched.push(url);
        const name = url.replace("./zk/", "");
        const b = server[name];
        return b ? { ok: true, status: 200, arrayBuffer: async () => b.slice().buffer } : { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
      },
      sha256: async (b) => hex(b),
      makeResponse: (b) => b,
    },
  };
}

test("first load fetches and stores; the next load comes from the cache", async () => {
  const wasm = enc("wasm-v1");
  const m = parseManifest({ version: 1, files: { "open.wasm": hex(wasm) } });
  const { d, fetched, store } = deps({ "open.wasm": wasm });
  assert.deepEqual(await proverFile("open.wasm", m, d), wasm);
  assert.equal(store.size, 1);
  assert.deepEqual(await proverFile("open.wasm", m, d), wasm);
  assert.deepEqual(fetched, ["./zk/open.wasm"]);
});

test("a cached copy that no longer matches is dropped and fetched again", async () => {
  const good = enc("zkey-good");
  const m = parseManifest({ version: 1, files: { "open_final.zkey": hex(good) } });
  const { d, store, fetched } = deps({ "open_final.zkey": good });
  store.set(cacheKey("open_final.zkey", hex(good)), enc("tampered"));
  assert.deepEqual(await proverFile("open_final.zkey", m, d), good);
  assert.equal(fetched.length, 1);
});

test("a served file that does not match the list is refused and not cached", async () => {
  const m = parseManifest({ version: 1, files: { "settle.wasm": hex(enc("expected")) } });
  const { d, store } = deps({ "settle.wasm": enc("stale") });
  await assert.rejects(proverFile("settle.wasm", m, d), /does not match its expected hash/);
  assert.equal(store.size, 0);
});

test("files not in the list, bad lists and missing files are refused", async () => {
  assert.throws(() => parseManifest({ version: 1, files: { "../x": "a".repeat(64) } }), /not valid/);
  assert.throws(() => parseManifest({ version: 2, files: {} }), /not valid/);
  assert.throws(() => parseManifest({ version: 1, files: { "open.wasm": "xyz" } }), /not valid/);
  const m = parseManifest({ version: 1, files: { "open.wasm": "a".repeat(64) } });
  const { d } = deps({});
  await assert.rejects(proverFile("refresh.wasm", m, d), /not in the prover file list/);
  await assert.rejects(proverFile("open.wasm", m, d), /missing on this server/);
  await assert.rejects(loadManifest(d), /prover file list is missing/);
});

test("works without Cache Storage, and old key versions are pruned", async () => {
  const wasm = enc("w2");
  const m = parseManifest({ version: 1, files: { "open.wasm": hex(wasm) } });
  const { d, store } = deps({ "open.wasm": wasm });
  assert.deepEqual(await proverFile("open.wasm", m, { ...d, cache: async () => null }), wasm);
  store.set(cacheKey("open.wasm", "b".repeat(64)), enc("old"));
  store.set(cacheKey("open.wasm", hex(wasm)), wasm);
  assert.equal(await pruneProverCache(m, d), 1);
  assert.deepEqual([...store.keys()], [cacheKey("open.wasm", hex(wasm))]);
});
