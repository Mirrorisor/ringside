// Proving files kept in Cache Storage, always checked against the hashes of this build (src/zk/page/provingfiles.ts).
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { fetchProvingFile, pruneProvingCache, prefetchProving, cacheStorageFiles, StalePageError } from "../dist/zk/page/provingfiles.js";

const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const enc = (s) => new TextEncoder().encode(s);
const BASE = "https://pilot.example/private";

/** A stand-in for CacheStorage.open(): keys are absolute URLs, as the browser keeps them. */
function cacheStorage(base = BASE, store = new Map()) {
  const abs = (k) => new URL(k, base).href;
  const cache = {
    match: async (k) => (store.has(abs(k)) ? new Response(store.get(abs(k))) : undefined),
    put: async (k, res) => { store.set(abs(k), new Uint8Array(await res.arrayBuffer())); },
    delete: async (k) => store.delete(abs(k.url ?? k)),
    keys: async () => [...store.keys()].map((url) => ({ url })),
  };
  return { store, files: cacheStorageFiles({ open: async () => cache }, base) };
}
function server(files) {
  const fetched = [];
  return {
    fetched,
    fetcher: async (url) => {
      fetched.push(url);
      const b = files[url.replace("./zk/", "").split("?")[0]];
      return { ok: !!b, arrayBuffer: async () => (b ? b.slice().buffer : new ArrayBuffer(0)) };
    },
  };
}

test("the first load fetches and keeps the file; the next one asks the server nothing", async () => {
  const wasm = enc("wasm-v1"), hashes = { "open.wasm": sha(wasm) };
  const { files } = cacheStorage(), s = server({ "open.wasm": wasm });
  assert.deepEqual(await fetchProvingFile("open.wasm", hashes, s.fetcher, files), wasm);
  assert.deepEqual(await fetchProvingFile("open.wasm", hashes, s.fetcher, files), wasm);
  assert.equal(s.fetched.length, 1);
});

test("a kept copy that is wrong or partial is dropped and fetched again, on every load", async () => {
  const good = enc("zkey-good-and-long"), hashes = { "open_final.zkey": sha(good) };
  const { files, store } = cacheStorage(), s = server({ "open_final.zkey": good });
  await fetchProvingFile("open_final.zkey", hashes, s.fetcher, files);
  const [key] = store.keys();
  for (const bad of [enc("tampered"), good.slice(0, 5), new Uint8Array()]) {
    store.set(key, bad);
    assert.deepEqual(await fetchProvingFile("open_final.zkey", hashes, s.fetcher, files), good);
    assert.deepEqual(store.get(key), good);
  }
  assert.equal(s.fetched.length, 4);
});

test("after an update the old build's copy is never used, and the new build never takes the old server file", async () => {
  const v1 = enc("keys-v1"), v2 = enc("keys-v2");
  const { files } = cacheStorage();
  await fetchProvingFile("settle.wasm", { "settle.wasm": sha(v1) }, server({ "settle.wasm": v1 }).fetcher, files);
  const s2 = server({ "settle.wasm": v2 });
  assert.deepEqual(await fetchProvingFile("settle.wasm", { "settle.wasm": sha(v2) }, s2.fetcher, files), v2);
  assert.equal(s2.fetched.length, 1);
  await assert.rejects(fetchProvingFile("settle.wasm", { "settle.wasm": sha(enc("keys-v3")) }, s2.fetcher, files), StalePageError);
});

test("a served file that does not match this build is refused and not kept, and an unlisted name is not looked up", async () => {
  const { files, store } = cacheStorage(), s = server({ "open.wasm": enc("stale") });
  await assert.rejects(fetchProvingFile("open.wasm", { "open.wasm": sha(enc("expected")) }, s.fetcher, files), StalePageError);
  await assert.rejects(fetchProvingFile("open.wasm", {}, s.fetcher, files), StalePageError);
  assert.equal(store.size, 0);
});

test("a browser with no cache, or one that fails at every step, still gets the file from the server", async () => {
  const wasm = enc("w"), hashes = { "open.wasm": sha(wasm) };
  const boom = async () => { throw new Error("QuotaExceededError"); };
  const broken = [
    cacheStorageFiles(undefined, BASE),
    cacheStorageFiles({ open: boom }, BASE),
    cacheStorageFiles({ open: async () => ({ match: boom, put: boom, delete: boom, keys: boom }) }, BASE),
  ];
  for (const files of broken) {
    assert.deepEqual(await fetchProvingFile("open.wasm", hashes, server({ "open.wasm": wasm }).fetcher, files), wasm);
    await pruneProvingCache(hashes, files);
  }
});

test("pruning drops this page's old files and leaves another page's folder alone", async () => {
  const wasm = enc("new"), hashes = { "open.wasm": sha(wasm) };
  const store = new Map([
    [`https://pilot.example/zk/open.wasm?sha256=${"b".repeat(64)}`, enc("old")],
    [`https://pilot.example/private-old/zk/open.wasm?sha256=${"c".repeat(64)}`, enc("previous pilot")],
  ]);
  const { files } = cacheStorage(BASE, store);
  await fetchProvingFile("open.wasm", hashes, server({ "open.wasm": wasm }).fetcher, files);
  await pruneProvingCache(hashes, files);
  assert.deepEqual([...store.keys()].sort(), [`https://pilot.example/private-old/zk/open.wasm?sha256=${"c".repeat(64)}`, `https://pilot.example/zk/open.wasm?sha256=${sha(wasm)}`]);
  await pruneProvingCache({}, files); // a page built without proving files prunes nothing
  assert.equal(store.size, 2);
});

test("prefetch asks for every circuit, keeps quiet about failures, and waits when the visitor saves data", async () => {
  const asked = [];
  await prefetchProving(async (c) => { asked.push(c); if (c === "open") throw new StalePageError(); }, {});
  assert.deepEqual(asked, ["open", "refresh", "settle"]);
  asked.length = 0;
  await prefetchProving(async (c) => asked.push(c), { saveData: true });
  assert.deepEqual(asked, []);
});

test("the private page passes the cache to every fetch, prefetches only when configured, and the pilot's files are compressed", () => {
  const main = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  assert.match(main, /fetchProvingFile\(n, __ZK_PROVING_HASHES__, \(url, init\) => fetch\(url, init\), provingCache\)/);
  assert.match(main, /if \(configured\) void pruneProvingCache\(__ZK_PROVING_HASHES__, provingCache\)\.then\(\(\) => prefetchProving\(files, /);
  const caddy = readFileSync(new URL("../../deploy/Caddyfile", import.meta.url), "utf8");
  const pilot = [...caddy.matchAll(/encode @zkfiles \{\s*zstd\s*gzip\s*match \{\s*header Content-Type application\/\*/g)];
  assert.equal(pilot.length, 2, "both the pilot and the previous pilot");
});
