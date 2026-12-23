/** Proving files have fixed names on the server, so each is checked against the hash this build of the page was made with (vite.config.ts),
 * whether it comes from the server or from the copy kept in Cache Storage. */
import { sha256 } from "@noble/hashes/sha2.js";
import { COPY } from "./copy.js";
import { CACHE_LIMIT_MS, FILE_LIMIT_MS, withinVisible } from "./deadline.js";

/** The server's files are not the ones this page was built with (or are missing): reloading gets a matching pair. */
export class StalePageError extends Error {
  constructor() { super(COPY.reloadPage); }
}

type Fetcher = (url: string, init: { cache: "no-cache" }) => Promise<{ ok: boolean; arrayBuffer(): Promise<ArrayBuffer> }>;

const isFile = (bytes: Uint8Array, want: string) => Buffer.from(sha256(bytes)).toString("hex") === want;

/**
 * A copy of the files that outlives the page, keyed by name and this build's hash. It is only ever a shortcut: whatever it returns is
 * hashed again, and every failure in it means "ask the server".
 */
export interface FileCache {
  get(name: string, hash: string): Promise<Uint8Array | null>;
  put(name: string, hash: string, bytes: Uint8Array): Promise<void>;
  delete(name: string, hash: string): Promise<void>;
  /** Drops every file of this page's folder that is not one of `hashes`. */
  keepOnly(hashes: Readonly<Record<string, string>>): Promise<void>;
}

const CACHE_NAME = "ringside-zk-prover-v1";
interface CacheLike {
  match(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | undefined>;
  put(key: string, res: Response): Promise<void>;
  delete(key: string): Promise<boolean>;
  keys(): Promise<readonly { url: string }[]>;
}

/** `FileCache` over `caches` (CacheStorage). `base` is the page's URL: the previous pilot page shares the origin and keeps its own files. */
export function cacheStorageFiles(storage: { open(name: string): Promise<unknown> } | undefined, base: string, limitMs = CACHE_LIMIT_MS): FileCache {
  const folder = () => new URL("./zk/", base).href;
  const key = (name: string, hash: string) => `${folder()}${name}?sha256=${hash}`;
  async function use<T>(f: (c: CacheLike) => Promise<T>, otherwise: T): Promise<T> {
    if (!storage) return otherwise;
    const work = async () => f((await storage.open(CACHE_NAME)) as CacheLike);
    try { return await withinVisible(work(), limitMs, () => new Error("Cache Storage did not answer.")); } catch { return otherwise; }
  }
  return {
    get: (name, hash) => use(async (c) => { const hit = await c.match(key(name, hash)); return hit ? new Uint8Array(await hit.arrayBuffer()) : null; }, null),
    put: (name, hash, bytes) => use(async (c) => { await c.put(key(name, hash), new Response(bytes.slice() as BodyInit, { headers: { "content-type": "application/octet-stream" } })); }, undefined),
    delete: (name, hash) => use(async (c) => { await c.delete(key(name, hash)); }, undefined),
    keepOnly: (hashes) => use(async (c) => {
      const keep = new Set(Object.entries(hashes).map(([n, h]) => key(n, h)));
      for (const { url } of await c.keys()) if (url.startsWith(folder()) && !keep.has(url)) await c.delete(url);
    }, undefined),
  };
}

export async function fetchProvingFile(name: string, hashes: Readonly<Record<string, string>>, fetcher: Fetcher, cache?: FileCache, limitMs = FILE_LIMIT_MS): Promise<Uint8Array> {
  const want = hashes[name];
  if (!want) throw new StalePageError();
  const kept = await cache?.get(name, want);
  if (kept) {
    if (isFile(kept, want)) return kept;
    await cache!.delete(name, want);
  }
  const download = async () => {
    const r = await fetcher(`./zk/${name}?v=${want.slice(0, 16)}`, { cache: "no-cache" });
    if (!r.ok) throw new StalePageError();
    return new Uint8Array(await r.arrayBuffer());
  };
  const bytes = await withinVisible(download(), limitMs, () => new Error("A proving file is taking too long to download. Check your connection and try again."));
  if (!isFile(bytes, want)) throw new StalePageError();
  await cache?.put(name, want, bytes);
  return bytes;
}

/** Old builds' files, so they do not pile up. A page built without proving files has no list to judge by. */
export async function pruneProvingCache(hashes: Readonly<Record<string, string>>, cache: FileCache): Promise<void> {
  if (Object.keys(hashes).length) await cache.keepOnly(hashes);
}

/** Fetches every circuit's files ahead of the first proof. A failure is left for the proof that needs the file to report. */
export async function prefetchProving(load: (c: "open" | "refresh" | "settle") => Promise<unknown>, connection: { saveData?: boolean } | undefined): Promise<void> {
  if (connection?.saveData) return;
  for (const c of ["open", "refresh", "settle"] as const) await load(c).catch(() => undefined);
}
