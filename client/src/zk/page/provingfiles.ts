/** Proving files have fixed names on the server, so each is checked against the hash this build of the page was made with (vite.config.ts). */
import { sha256 } from "@noble/hashes/sha2.js";
import { COPY } from "./copy.js";

/** The server's files are not the ones this page was built with (or are missing): reloading gets a matching pair. */
export class StalePageError extends Error {
  constructor() { super(COPY.reloadPage); }
}

type Fetcher = (url: string, init: { cache: "no-cache" }) => Promise<{ ok: boolean; arrayBuffer(): Promise<ArrayBuffer> }>;

export async function fetchProvingFile(name: string, hashes: Readonly<Record<string, string>>, fetcher: Fetcher): Promise<Uint8Array> {
  const want = hashes[name];
  if (!want) throw new StalePageError();
  const r = await fetcher(`./zk/${name}?v=${want.slice(0, 16)}`, { cache: "no-cache" });
  if (!r.ok) throw new StalePageError();
  const bytes = new Uint8Array(await r.arrayBuffer());
  if (Buffer.from(sha256(bytes)).toString("hex") !== want) throw new StalePageError();
  return bytes;
}
