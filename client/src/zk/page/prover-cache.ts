// Prover files (circuit wasm and proving keys) kept in Cache Storage, checked by hash (phone proving plan PR 3).
// A manifest written by scripts/zk-artifacts.mjs names each file's sha256. The page fetches the manifest fresh,
// then serves each file from the cache when the stored bytes still hash to the manifest value, and otherwise
// fetches it, checks the hash and stores it. A file whose bytes do not match is never used: a stale browser cache
// or a swapped file cannot reach the prover after keys change.

export interface ProverManifest { version: 1; files: Record<string, string> }
export const PROVER_CACHE = "ringside-zk-prover-v1";
export const MANIFEST_PATH = "./zk/manifest.json";

/** The parts of Cache Storage, fetch and SubtleCrypto this needs, so tests can pass fakes. */
export interface CacheLike { match(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | undefined>; put(key: string, res: Response): Promise<void>; delete(key: string): Promise<boolean>; keys(): Promise<{ url: string }[]> }
export interface ProverCacheDeps {
  cache: () => Promise<CacheLike | null>;
  fetch: (url: string, init?: RequestInit) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer>; json?(): Promise<unknown> }>;
  sha256: (bytes: Uint8Array) => Promise<string>;
  makeResponse: (bytes: Uint8Array) => Response;
}

export function parseManifest(x: unknown): ProverManifest {
  const m = x as ProverManifest;
  if (!m || m.version !== 1 || typeof m.files !== "object") throw new Error("The prover file list is not valid.");
  for (const [name, h] of Object.entries(m.files)) {
    if (!/^[a-z0-9_.-]+$/i.test(name) || !/^[0-9a-f]{64}$/.test(h)) throw new Error("The prover file list is not valid.");
  }
  return m;
}

/** The cache key carries the hash, so a new key version never collides with an old one. */
export const cacheKey = (name: string, sha: string) => `./zk/${name}?sha256=${sha}`;

export async function loadManifest(d: ProverCacheDeps): Promise<ProverManifest> {
  const r = await d.fetch(MANIFEST_PATH, { cache: "no-store" });
  if (!r.ok) throw new Error(`The prover file list is missing on this server (run npm run zk:artifacts).`);
  return parseManifest(JSON.parse(new TextDecoder().decode(new Uint8Array(await r.arrayBuffer()))));
}

/** Returns the file's bytes, from the cache when they still match, and stores a fresh copy otherwise. */
export async function proverFile(name: string, m: ProverManifest, d: ProverCacheDeps): Promise<Uint8Array> {
  const want = m.files[name];
  if (!want) throw new Error(`Proving file ${name} is not in the prover file list.`);
  const key = cacheKey(name, want);
  const cache = await d.cache().catch(() => null);
  if (cache) {
    const hit = await cache.match(key).catch(() => undefined);
    if (hit) {
      const bytes = new Uint8Array(await hit.arrayBuffer());
      if ((await d.sha256(bytes)) === want) return bytes;
      await cache.delete(key).catch(() => false);
    }
  }
  const r = await d.fetch(`./zk/${name}`, { cache: "no-store" });
  if (!r.ok) throw new Error(`Proving file ${name} is missing on this server (run npm run zk:artifacts).`);
  const bytes = new Uint8Array(await r.arrayBuffer());
  const got = await d.sha256(bytes);
  if (got !== want) throw new Error(`Proving file ${name} does not match its expected hash. Reload the page; if it persists, the server has mismatched files.`);
  if (cache) await cache.put(key, d.makeResponse(bytes)).catch(() => undefined);
  return bytes;
}

/** Drops cached files that the current manifest no longer names (old key versions). */
export async function pruneProverCache(m: ProverManifest, d: ProverCacheDeps): Promise<number> {
  const cache = await d.cache().catch(() => null);
  if (!cache) return 0;
  const keep = new Set(Object.entries(m.files).map(([n, h]) => new URL(cacheKey(n, h), "https://x/").pathname + `?sha256=${h}`));
  let dropped = 0;
  for (const req of await cache.keys()) {
    const u = new URL(req.url, "https://x/");
    if (!keep.has(u.pathname + u.search)) { await cache.delete(req.url); dropped++; }
  }
  return dropped;
}

/** Browser defaults. */
export function browserProverCacheDeps(): ProverCacheDeps {
  return {
    cache: async () => (typeof caches === "undefined" ? null : (caches.open(PROVER_CACHE) as unknown as Promise<CacheLike>)),
    fetch: (url, init) => fetch(url, init),
    sha256: async (b) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", b as BufferSource))].map((x) => x.toString(16).padStart(2, "0")).join(""),
    makeResponse: (b) => new Response(b as BodyInit, { headers: { "Content-Type": "application/octet-stream" } }),
  };
}
