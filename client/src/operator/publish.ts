/**
 * Publishing the approved list (docs/clean-funds.md, sections 8 and 15; C PR6): pin each list file to IPFS, keep a permanent copy
 * on Arweave, and read every copy back and check its hash before the root is posted, so a posted root always has a list anyone can
 * fetch and check.
 */
import { listHash } from "./listfile.js";

export interface Published { where: string; ref: string }
export interface Publisher { name: string; put(bytes: Uint8Array): Promise<Published>; get(ref: string): Promise<Uint8Array> }

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/** A kubo (go-ipfs) node's HTTP API: `add` with pinning and CID v1, read back through `cat`. The API must not be public. */
export function kuboPublisher(apiUrl: string, fetchImpl: typeof fetch = fetch): Publisher {
  const u = URL.canParse(apiUrl) ? new URL(apiUrl) : null;
  if (!u || !["http:", "https:"].includes(u.protocol) || u.username || u.password || u.search || u.hash) throw new Error("bad IPFS API address: a plain http(s) URL, with no user, query or fragment");
  const base = apiUrl.replace(/\/$/, "");
  const cid = /^b[a-z2-7]{20,}$/;
  return {
    name: "ipfs",
    async put(bytes) {
      const form = new FormData();
      form.append("file", new Blob([Buffer.from(bytes)], { type: "application/json" }), "approved-list.json");
      const r = await fetchImpl(`${base}/api/v0/add?pin=true&cid-version=1&hash=sha2-256`, { method: "POST", body: form, redirect: "error", signal: AbortSignal.timeout(30_000) });
      const body = (await r.json()) as { Hash?: string };
      if (!r.ok || typeof body.Hash !== "string" || !cid.test(body.Hash)) throw new Error("ipfs add failed");
      return { where: "ipfs", ref: body.Hash };
    },
    async get(ref) {
      if (!cid.test(ref)) throw new Error("ipfs cat failed");
      const r = await fetchImpl(`${base}/api/v0/cat?arg=${encodeURIComponent(ref)}`, { method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000) });
      if (!r.ok) throw new Error("ipfs cat failed");
      return new Uint8Array(await r.arrayBuffer());
    },
  };
}

/**
 * Publishes to every publisher, reads each copy back and checks its SHA-256 against `hash`. Throws unless all `required` ones
 * succeed, so the operator does not post a root whose list is missing. Returns where each copy went, for the audit log.
 */
export async function publishList(bytes: Uint8Array, hash: Uint8Array, publishers: readonly Publisher[], required: readonly string[] = publishers.map((p) => p.name)): Promise<Published[]> {
  if (!same(listHash(bytes), hash)) throw new Error("list bytes do not match the hash");
  const done: Published[] = [];
  const failed: string[] = [];
  for (const p of publishers) {
    try {
      const at = await p.put(bytes);
      const back = await p.get(at.ref);
      if (!same(listHash(back), hash)) throw new Error("read-back hash differs");
      done.push(at);
    } catch {
      failed.push(p.name);
    }
  }
  const missing = required.filter((n) => failed.includes(n) || !publishers.some((p) => p.name === n));
  if (missing.length || !done.length) throw new Error(`publishing failed: ${missing.join(", ") || "no copy was made"}`);
  return done;
}
