// Browser stand-in for Node's `crypto`, used ONLY when @arcium-hq/client imports it (vite.config.ts redirects
// that one importer). Arcium's RescueCipher path needs randomBytes; sha256 / sha3-256 back its hash helpers.
// AES ciphers are not used by the private market and fail loudly rather than silently.
import { Buffer } from "buffer";
import { sha256 } from "@noble/hashes/sha2.js";
import { sha3_256 } from "@noble/hashes/sha3.js";

export function randomBytes(n: number): Buffer {
  const b = new Uint8Array(n);
  globalThis.crypto.getRandomValues(b);
  return Buffer.from(b);
}
export function createHash(alg: string) {
  const fn = alg === "sha256" ? sha256 : alg === "sha3-256" ? sha3_256 : null;
  if (!fn) throw new Error(`createHash(${alg}) is not available in the browser build`);
  const parts: Uint8Array[] = [];
  const h = {
    update(d: Uint8Array | string) { parts.push(typeof d === "string" ? new TextEncoder().encode(d) : Uint8Array.from(d)); return h; },
    digest(enc?: string) {
      const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let o = 0; for (const p of parts) { all.set(p, o); o += p.length; }
      const out = Buffer.from(fn(all));
      return enc ? out.toString(enc as BufferEncoding) : out;
    },
  };
  return h;
}
const unavailable = (what: string) => () => { throw new Error(`${what} is not available in the browser build`); };
export const createCipheriv = unavailable("createCipheriv");
export const createDecipheriv = unavailable("createDecipheriv");
export default { randomBytes, createHash, createCipheriv, createDecipheriv };
