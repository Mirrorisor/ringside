/**
 * The watchtower's upload API (docs/watchtower.md section 8): owners hand over ladders and take them back. Every write is authorised by
 * the owner's wallet signature and by the position's on-chain refresher entry; there are no accounts or cookies.
 *
 *   POST   /v1/ladder           body: the encoded ladder; headers x-ringside-issued (unix s), x-ringside-signature (base64, 64 bytes)
 *   DELETE /v1/ladder/:account  headers as above, over the delete message
 *   GET    /v1/ladder/:account  {ladder, firstSeq, depth} or 404 (no band, so the API never publishes the bucket)
 *   GET    /v1/info             {cluster, program, watchtower, version, maxBytes}
 *
 * Errors are `{error: code}` and never carry exception text. Uploads are checked cheapest first, so junk never costs a proof check, and
 * one upload is checked at a time, so a burst of large ladders cannot pin every core.
 */
import http from "node:http";
import { randomInt } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { PublicKey } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  LADDER_VERSION, LadderError, MAX_UPLOAD_BYTES, decodeLadder, deleteMessage, ladderHash, ladderRanges, messageFresh, uploadMessage,
  type Ladder, type LadderCluster,
} from "./ladder.js";
import type { LadderStore, StoredLadder } from "./watchtower-store.js";
import type { RefreshVerifier } from "./watchtower-verify.js";
import { fmaxFor, indexInSlack, projectedIndex, refreshFmax, type WatchAccount, type WatchEntry, type WatchMarket } from "./watchtower.js";

/** The account fields a refresh proof binds beyond what the planner reads. */
export interface ChainAccount extends WatchAccount {
  collateral: bigint;
  entryQ64: bigint;
  fundingSnapshot: bigint;
  maintBps: number;
}

export interface ChainState {
  account?: ChainAccount;
  entry: WatchEntry | null;
  market?: WatchMarket;
}

/** Reads one position, its refresher entry and its market. Throws only when the RPC fails (answered 503). */
export interface UploadChain {
  load(account: PublicKey, market: PublicKey): Promise<ChainState>;
}

export interface ApiConfig {
  cluster: LadderCluster;
  programId: PublicKey;
  watchtower: PublicKey;
  /** Positions one owner may have covered at once (decision: 20 on devnet). */
  maxPerOwner?: number;
  /** Positions covered in total (2,000 on devnet). */
  maxTotal?: number;
  /** Uploads (new or replacing) one owner may send per window (default 10 per 10 minutes). */
  maxUploadsPerOwner?: number;
  /** Uploads one client address may send per window (default 30 per 10 minutes). */
  maxUploadsPerIp?: number;
  /** Most live keys each limiter table holds (default 10,000). */
  limiterKeys?: number;
  /** Rate-limit window in seconds (default 600). */
  rateWindowSecs?: number;
}

export interface ApiDeps {
  config: ApiConfig;
  store: LadderStore;
  chain: UploadChain;
  verify: RefreshVerifier;
  /** Unix seconds. */
  now: () => number;
  /** True for the one peer allowed to set x-forwarded-for (Caddy). Unset: nothing is trusted and the socket address is used. */
  trustProxy?: (remote: string | undefined) => boolean;
}

export const DEFAULT_MAX_PER_OWNER = 20;
export const DEFAULT_MAX_TOTAL = 2000;
export const DEFAULT_UPLOADS_PER_OWNER = 10;
export const DEFAULT_UPLOADS_PER_IP = 30;
export const DEFAULT_RATE_WINDOW_SECS = 600;

/** Most keys any limiter table holds; past it the oldest entry goes, so memory stays bounded whatever addresses a client invents. */
export const MAX_LIMITER_KEYS = 10_000;

/** An address as a limiter key: IPv4 as is, IPv6 as its /64 (one subscriber holds a whole /64), so inventing addresses inside it buys nothing. */
export function ipKey(ip: string): string {
  let a = ip.split("%")[0];
  if (a.toLowerCase().startsWith("::ffff:") && isIP(a.slice(7)) === 4) a = a.slice(7);
  if (isIP(a) !== 6) return a;
  // A dotted IPv4 tail stands for two groups.
  const dotted = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(a);
  if (dotted) a = `${dotted[1]}${((+dotted[2] << 8) | +dotted[3]).toString(16)}:${((+dotted[4] << 8) | +dotted[5]).toString(16)}`;
  const [head, tail = ""] = a.toLowerCase().split("::");
  const h = head ? head.split(":") : [], t = tail ? tail.split(":") : [];
  const groups = a.includes("::") ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  return "v6:" + groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":");
}

/** True when the owner (a limiter key, base58) holds a ladder in the store. */
function holdsLadder(d: ApiDeps, owner: string): boolean {
  try {
    return d.store.countByOwner(new PublicKey(owner)) > 0;
  } catch {
    return false;
  }
}

/**
 * The owner table must have room for every owner with a ladder (at most `maxTotal` of them) and one more, so a full table always holds an
 * owner without one that can be evicted. The handler checks this at start.
 */
export function checkApiConfig(cfg: ApiConfig): void {
  const keys = cfg.limiterKeys ?? MAX_LIMITER_KEYS, total = cfg.maxTotal ?? DEFAULT_MAX_TOTAL;
  if (!(keys > total)) throw new Error(`watchtower config: limiterKeys (${keys}) must be greater than maxTotal (${total})`);
}

/** Fixed-window counters per key, one table per kind so a flood of one kind (addresses) cannot push out another's (owners). */
const rateState = new WeakMap<ApiDeps, Record<"ip" | "owner", Map<string, { start: number; n: number }>>>();
function allow(d: ApiDeps, kind: "ip" | "owner", key: string, max: number): boolean {
  let t = rateState.get(d);
  if (!t) rateState.set(d, (t = { ip: new Map(), owner: new Map() }));
  const m = t[kind];
  const now = d.now(), win = d.config.rateWindowSecs ?? DEFAULT_RATE_WINDOW_SECS;
  const e = m.get(key);
  if (!e || now - e.start >= win) {
    const cap = d.config.limiterKeys ?? MAX_LIMITER_KEYS;
    if (m.size >= cap) {
      for (const [k, v] of m) if (now - v.start >= win) m.delete(k);
      if (kind === "owner") {
        // A signature from a fresh keypair costs nothing, so a full table of live owners goes oldest first, but only owners without a
        // ladder: those holding one are never pushed out (there are at most maxTotal of them, fewer than the cap). A holder met on the
        // way moves to the back with its count unchanged, so the next eviction does not look at it again.
        for (let seen = 0, n = m.size; m.size >= cap && seen < n; seen++) {
          const [k, v] = m.entries().next().value as [string, { start: number; n: number }];
          m.delete(k);
          if (holdsLadder(d, k)) m.set(k, v);
        }
        // Only when every entry holds a ladder, which checkApiConfig rules out.
        if (m.size >= cap) return false;
      }
      while (m.size >= cap) m.delete(m.keys().next().value as string);
    }
    m.delete(key);
    m.set(key, { start: now, n: 1 });
    return true;
  }
  if (e.n >= max) return false;
  e.n++;
  return true;
}

/** Ladder hashes whose proofs failed, per owner, until the window ends. */
const failedState = new WeakMap<ApiDeps, Map<string, number>>();
const failedKey = (owner: PublicKey, hash: string) => `${owner.toBase58()}:${hash}`;
function hasFailed(d: ApiDeps, owner: PublicKey, hash: string): boolean {
  const until = failedState.get(d)?.get(failedKey(owner, hash));
  return until !== undefined && until > d.now();
}
function rememberFailed(d: ApiDeps, owner: PublicKey, hash: string): void {
  let m = failedState.get(d);
  if (!m) failedState.set(d, (m = new Map()));
  while (m.size >= MAX_LIMITER_KEYS) m.delete(m.keys().next().value as string);
  m.set(failedKey(owner, hash), d.now() + (d.config.rateWindowSecs ?? DEFAULT_RATE_WINDOW_SECS));
}

/** Owners with an upload checked or waiting: at most one each. */
const busyOwners = new WeakMap<ApiDeps, Set<string>>();

export type Refusal = { ok: false; status: number; error: string };
export type UploadResult = { ok: true; stored: StoredLadder; replaced: boolean } | Refusal;

const refuse = (status: number, error: string): Refusal => ({ ok: false, status, error });
const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** The 64 signature bytes of a canonical base64 string (standard alphabet, padded, no stray characters or bits), else undefined. */
export function decodeSignature(b64: string | undefined): Uint8Array | undefined {
  if (!b64 || !/^[A-Za-z0-9+/]{86}==$/.test(b64)) return undefined;
  const buf = Buffer.from(b64, "base64");
  return buf.length === 64 && buf.toString("base64") === b64 ? Uint8Array.from(buf) : undefined;
}

/** True when `signatureB64` is `signer`'s ed25519 signature over `message`. Never throws. */
export function signedBy(signer: PublicKey, message: Uint8Array, signatureB64: string | undefined): boolean {
  const sig = decodeSignature(signatureB64);
  if (!sig) return false;
  try {
    return ed25519.verify(sig, message, signer.toBytes());
  } catch {
    return false;
  }
}

const unmap = (a: string) => (a.startsWith("::ffff:") ? a.slice(7) : a);

/**
 * The peers allowed to set x-forwarded-for, from a comma-separated list of IPs and/or hostnames (e.g. the compose service name `caddy`).
 * Hostnames are resolved now and every `refreshMs`; a name that does not resolve trusts nothing until it does. Unset: trust nothing.
 */
export async function trustedProxyFromEnv(spec: string | undefined, refreshMs = 60_000, log: (m: string) => void = () => {}): Promise<{ trust: (remote: string | undefined) => boolean; stop: () => void }> {
  const entries = (spec ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  const literal = new Set<string>(), names: string[] = [];
  for (const e of entries) { if (isIP(e)) literal.add(unmap(e)); else names.push(e); }
  let resolved = new Set<string>();
  const refresh = async () => {
    const next = new Set<string>();
    for (const n of names) {
      try { for (const r of await lookup(n, { all: true })) next.add(unmap(r.address)); } catch { log("watchtower: could not resolve a trusted proxy name; trusting nothing for it until it resolves"); }
    }
    resolved = next;
  };
  await refresh();
  const timer = names.length ? setInterval(() => { refresh().catch(() => {}); }, refreshMs) : null;
  timer?.unref();
  return {
    trust: (remote) => !!remote && (literal.has(unmap(remote)) || resolved.has(unmap(remote))),
    stop: () => { if (timer) clearInterval(timer); },
  };
}

/** Parses `x-ringside-issued`: a whole number of unix seconds, or NaN. */
export function parseIssued(v: string | undefined): number {
  return v !== undefined && /^[0-9]{1,12}$/.test(v) ? Number(v) : NaN;
}

/** What `startUpload` hands back once the cheap checks pass: run it (queued if need be) to do the chain and proof checks. */
export interface PendingUpload { run: () => Promise<UploadResult>; cancel: () => void }

/**
 * Upload checks 0 to 4 of docs/watchtower.md section 8: address rate, size and format, target, signature, owner rate and caps. Nothing here
 * reads the chain or a proof, so a caller may run it for every request and queue only the ones that return a PendingUpload. At most one
 * upload per owner is pending at a time, and a ladder whose proofs failed is refused again for the rest of the window.
 */
export function startUpload(bytes: Uint8Array, issued: number, signatureB64: string | undefined, d: ApiDeps, ip?: string, queueFull?: () => boolean): Refusal | PendingUpload {
  const cfg = d.config;
  // 0. Per client address, before any parsing.
  if (ip !== undefined && !allow(d, "ip", ipKey(ip), cfg.maxUploadsPerIp ?? DEFAULT_UPLOADS_PER_IP)) return refuse(429, "rate");
  // 1. Size and format.
  if (bytes.length > MAX_UPLOAD_BYTES) return refuse(413, "too-large");
  let l: Ladder;
  try {
    l = decodeLadder(bytes);
  } catch (e) {
    return refuse(400, e instanceof LadderError ? e.code : "format");
  }
  // 2. Meant for this watchtower.
  if (l.cluster !== cfg.cluster) return refuse(400, "cluster");
  if (!l.programId.equals(cfg.programId)) return refuse(400, "program");
  if (!l.watchtower.equals(cfg.watchtower)) return refuse(400, "watchtower");
  // 3. Signed by the owner, recently.
  if (!messageFresh(issued, d.now())) return refuse(401, "stale");
  const hash = ladderHash(bytes);
  if (!signedBy(l.owner, uploadMessage(l, hash, issued), signatureB64)) return refuse(401, "signature");
  // 4. Rate and caps. Only the owner's own signed uploads spend the owner's budget, replacements included.
  const existing = d.store.get(l.account);
  if (existing && !existing.ladder.owner.equals(l.owner)) return refuse(409, "owner");
  if (hasFailed(d, l.owner, hash)) return refuse(422, "proof");
  // One pending upload per owner, checked before the rate token is spent: a refusal for "busy" costs the owner nothing.
  let busy = busyOwners.get(d);
  if (!busy) busyOwners.set(d, (busy = new Set()));
  const who = l.owner.toBase58();
  if (busy.has(who)) return refuse(429, "queued");
  // A full queue turns the upload away before it takes an owner slot or token.
  if (queueFull?.()) return refuse(503, "busy");
  if (!allow(d, "owner", who, cfg.maxUploadsPerOwner ?? DEFAULT_UPLOADS_PER_OWNER)) return refuse(429, "rate");
  const capped = capsRefusal(l, existing, d);
  if (capped) return capped;
  busy.add(who);
  let released = false;
  const release = () => { if (!released) { released = true; busy!.delete(who); } };
  return {
    cancel: release,
    run: async () => {
      try { return await finishUpload(bytes, l, hash, issued, d); } finally { release(); }
    },
  };
}

/** A replacement does not add a position, but it is held to the same caps (so a store over a lowered cap cannot keep growing by replacing). */
function capsRefusal(l: Ladder, existing: StoredLadder | undefined, d: ApiDeps): Refusal | undefined {
  const cfg = d.config;
  const ownerCap = cfg.maxPerOwner ?? DEFAULT_MAX_PER_OWNER, totalCap = cfg.maxTotal ?? DEFAULT_MAX_TOTAL;
  if (d.store.countByOwner(l.owner) + (existing ? 0 : 1) > ownerCap) return refuse(429, "cap");
  if (d.store.size() + (existing ? 0 : 1) > totalCap) return refuse(429, "cap");
  return undefined;
}

/** Fisher-Yates with a CSPRNG, so which proof is checked first cannot be planned around. */
function shuffled(n: number): number[] {
  const a = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) { const j = randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

/** Checks 5 to 10: the chain as it is now, then every proof. Stores the ladder only when all pass. Run one at a time. */
async function finishUpload(bytes: Uint8Array, l: Ladder, hash: string, issued: number, d: ApiDeps): Promise<UploadResult> {
  const cfg = d.config;
  const existing = d.store.get(l.account);
  if (existing && !existing.ladder.owner.equals(l.owner)) return refuse(409, "owner");
  const capped = capsRefusal(l, existing, d);
  if (capped) return capped;
  // 5 to 9. Against the chain as it is now.
  let s: ChainState;
  try {
    s = await d.chain.load(l.account, l.market);
  } catch {
    return refuse(503, "chain");
  }
  const a = s.account;
  if (!a) return refuse(409, "account");
  if (a.status !== "Open") return refuse(409, "closed");
  if (!a.owner.equals(l.owner) || !a.market.equals(l.market)) return refuse(409, "owner");
  if (!sameBytes(a.commitment, l.commitment)) return refuse(409, "commitment");
  if (a.paramsVersion !== l.paramsVersion) return refuse(409, "params");
  if (!s.entry || !s.entry.refresher.equals(cfg.watchtower) || !sameBytes(s.entry.commitment, a.commitment)) return refuse(409, "entry");
  if (!a.rangeWidthsBps.includes(l.widthBps)) return refuse(409, "width");
  // The row for the account's seq must be in the ladder: not used up, and not starting at a seq the account has not reached.
  if (a.seq < l.firstSeq || a.seq >= l.firstSeq + BigInt(l.depth)) return refuse(409, "seq");
  const m = s.market;
  if (!m) return refuse(503, "chain");
  if (!indexInSlack(l.iProof, projectedIndex(m, d.now()), fmaxFor(m.maxRatePerHour, a.refreshSlackSecs))) return refuse(409, "index");
  if (l.fmax !== refreshFmax(m, a)) return refuse(409, "fmax");
  // The upload time kept with the ladder only moves forward, so a delete must be signed after every upload it would undo (O-3).
  const at = Math.max(existing?.issued ?? 0, issued);
  // The same ladder again, and the chain still agrees with it: its proofs were checked when it was stored.
  if (existing && existing.hash === hash) return { ok: true, stored: at > existing.issued ? d.store.put(bytes, at) : existing, replaced: true };
  // 10. Every proof, with public inputs from the chain, the header and the grid, in a random order. One bad proof refuses the whole ladder.
  const ranges = ladderRanges(l.anchor, l.widthBps, l.stepBps, l.bandBps);
  for (const k of shuffled(l.depth * ranges.length)) {
    const row = Math.floor(k / ranges.length), r = k % ranges.length;
    const ok = await d.verify(l.proofs[row][r], {
      commitment: a.commitment, c: a.collateral, e: a.entryQ64, iSnap: a.fundingSnapshot, iNow: l.iProof, fmax: l.fmax,
      lo: ranges[r].lo, hi: ranges[r].hi, maintBps: a.maintBps, account: l.account, owner: l.owner,
      seq: l.firstSeq + BigInt(row), paramsVersion: l.paramsVersion,
    });
    if (!ok) {
      rememberFailed(d, l.owner, hash);
      return refuse(422, "proof");
    }
  }
  return { ok: true, stored: d.store.put(bytes, at), replaced: existing !== undefined };
}

/** Every upload check of docs/watchtower.md section 8, in its order. Stores the ladder only when all pass. */
export async function checkUpload(bytes: Uint8Array, issued: number, signatureB64: string | undefined, d: ApiDeps, ip?: string): Promise<UploadResult> {
  const p = startUpload(bytes, issued, signatureB64, d, ip);
  return "run" in p ? p.run() : p;
}

/**
 * Drops a position's ladder on its owner's signed request. The request names the owner (`x-ringside-owner`); the signature is checked
 * against that owner whether or not a ladder is held, and a held ladder must belong to that owner. So a good signature always gets
 * ok, and anything else gets the same 401, and the answer never says which positions are covered. A delete signed before the held
 * ladder's upload time (a replay after a re-upload) is answered ok and deletes nothing; a retry of a fresh delete is ok too. A client
 * whose clock ran fast when it uploaded may see its delete ignored for up to a minute. `clear_refresher` on chain is enough on its own.
 */
export function checkDelete(account: PublicKey, issued: number, signatureB64: string | undefined, d: ApiDeps, owner?: PublicKey, ip?: string, key?: PublicKey): { ok: true; deleted: boolean } | Refusal {
  // Unauthenticated work is bounded per address, with the same budget as uploads.
  if (ip !== undefined && !allow(d, "ip", ipKey(ip), d.config.maxUploadsPerIp ?? DEFAULT_UPLOADS_PER_IP)) return refuse(429, "rate");
  const existing = d.store.get(account);
  if (!messageFresh(issued, d.now())) return refuse(401, "stale");
  const claimed = owner ?? existing?.ladder.owner;
  if (!claimed) return refuse(401, "signature");
  // One signature check, always: the held ladder's own key, else the key the request names (ours only), else our first key.
  const msg = deleteMessage({ cluster: d.config.cluster, programId: d.config.programId, watchtower: existing?.ladder.watchtower ?? (key && key.equals(d.config.watchtower) ? key : d.config.watchtower), account }, issued);
  const good = signedBy(claimed, msg, signatureB64);
  if (!good || (existing && !existing.ladder.owner.equals(claimed))) return refuse(401, "signature");
  if (existing && issued < existing.issued) return { ok: true, deleted: false };
  return { ok: true, deleted: existing ? d.store.delete(account) : false };
}

function parseKey(s: string): PublicKey | undefined {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) return undefined;
  try {
    return new PublicKey(s);
  } catch {
    return undefined;
  }
}

/** Runs async jobs one at a time. */
class Serial {
  private tail: Promise<unknown> = Promise.resolve();
  pending = 0;
  run<T>(job: () => Promise<T>): Promise<T> {
    this.pending++;
    const next = this.tail.then(job, job).finally(() => this.pending--);
    this.tail = next.catch(() => undefined);
    return next;
  }
}

/** Uploads waiting behind the one being checked before new ones are turned away with 503 "busy". */
export const MAX_QUEUED_UPLOADS = 8;

/** The HTTP handler. It sits behind Caddy on the watchtower's own machine; Caddy terminates TLS and sets the public path prefix. */
export function watchtowerHandler(d: ApiDeps): (req: http.IncomingMessage, res: http.ServerResponse) => void {
  checkApiConfig(d.config);
  const serial = new Serial();
  const send = (res: http.ServerResponse, status: number, body?: unknown) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(body === undefined ? undefined : JSON.stringify(body));
  };
  const readBody = (req: http.IncomingMessage) =>
    new Promise<Uint8Array | null>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let n = 0;
      req.on("data", (c: Buffer) => {
        n += c.length;
        if (n > MAX_UPLOAD_BYTES) {
          resolve(null);
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on("end", () => resolve(new Uint8Array(Buffer.concat(chunks))));
      req.on("error", reject);
    });
  // Caddy replaces any x-forwarded-for the client sent with the real address, so its first hop is the client; it is read only when the
  // TCP peer is the trusted proxy. Anyone else could write the header themselves, so for them the socket address is used.
  const clientIp = (req: http.IncomingMessage): string => {
    const remote = req.socket.remoteAddress ?? "unknown";
    if (d.trustProxy?.(remote)) {
      const first = header(req, "x-forwarded-for")?.split(",")[0]?.trim();
      if (first && isIP(first)) return ipKey(first);
    }
    return ipKey(remote);
  };
  const header = (req: http.IncomingMessage, name: string): string | undefined => {
    const v = req.headers[name];
    return typeof v === "string" ? v : undefined;
  };

  return (req, res) => {
    void (async () => {
      const url = (req.url ?? "").split("?")[0];
      const m = /^\/v1\/ladder\/([^/]+)$/.exec(url);
      if (req.method === "GET" && url === "/v1/info") {
        const c = d.config;
        return send(res, 200, { cluster: c.cluster, program: c.programId.toBase58(), watchtower: c.watchtower.toBase58(), version: LADDER_VERSION, maxBytes: MAX_UPLOAD_BYTES });
      }
      if (req.method === "POST" && url === "/v1/ladder") {
        const body = await readBody(req);
        if (body === null) return send(res, 413, { error: "too-large" });
        // Everything cheap runs here, before the queue, so junk and over-limit requests never take one of its slots.
        // A full queue is checked inside, before the owner's slot and token are spent; nothing awaits between that check and the run.
        const p = startUpload(body, parseIssued(header(req, "x-ringside-issued")), header(req, "x-ringside-signature"), d, clientIp(req), () => serial.pending > MAX_QUEUED_UPLOADS);
        if (!("run" in p)) return send(res, p.status, { error: p.error });
        const r = await serial.run(p.run);
        if (!r.ok) return send(res, r.status, { error: r.error });
        const l = r.stored.ladder;
        return send(res, r.replaced ? 200 : 201, { ladder: r.stored.hash, firstSeq: l.firstSeq.toString(), depth: l.depth });
      }
      if (m && (req.method === "GET" || req.method === "DELETE")) {
        const account = parseKey(m[1]);
        if (!account) return send(res, 400, { error: "account" });
        if (req.method === "GET") {
          const s = d.store.get(account);
          if (!s) return send(res, 404, { error: "none" });
          return send(res, 200, { ladder: s.hash, firstSeq: s.ladder.firstSeq.toString(), depth: s.ladder.depth });
        }
        const claimed = parseKey(header(req, "x-ringside-owner") ?? "");
        const named = parseKey(header(req, "x-ringside-watchtower") ?? "");
        const r = claimed ? checkDelete(account, parseIssued(header(req, "x-ringside-issued")), header(req, "x-ringside-signature"), d, claimed, clientIp(req), named) : refuse(401, "signature");
        if (!r.ok) return send(res, r.status, { error: r.error });
        return send(res, 204);
      }
      return send(res, 404, { error: "route" });
    })().catch(() => {
      if (!res.headersSent) send(res, 500, { error: "internal" });
      else res.end();
    });
  };
}
