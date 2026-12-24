/**
 * The watchtower's upload API (docs/watchtower.md section 8): owners hand over ladders and take them back. Every write is authorised by
 * the owner's wallet signature and by the position's on-chain refresher entry; there are no accounts or cookies.
 *
 *   POST   /v1/ladder           body: the encoded ladder; headers x-ringside-issued (unix s), x-ringside-signature (base64, 64 bytes),
 *                                and, when plans are paid, ringside-credit (that many credits, comma separated)
 *   DELETE /v1/ladder/:account  headers as above, over the delete message
 *   GET    /v1/ladder/:account  {ladder, firstSeq, depth} or 404 (no band, so the API never publishes the bucket)
 *   GET    /v1/info             {cluster, program, watchtower, version, maxBytes}
 *
 * Errors are `{error: code}` and never carry exception text. Uploads are checked cheapest first, so junk never costs a proof check, and
 * one upload is checked at a time, so a burst of large ladders cannot pin every core.
 */
import http from "node:http";
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { PublicKey } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  LADDER_VERSION, LadderError, MAX_UPLOAD_BYTES, MESSAGE_MAX_AGE_SECS, MESSAGE_MAX_SKEW_SECS, decodeLadder, deleteMessage, ladderHash, logReadMessage, ladderRanges, messageFresh, uploadMessage,
  type Ladder, type LadderCluster, type LadderHeader,
} from "./ladder.js";
import { uploadAfterDelete, type LadderStore, type StoredLadder } from "./watchtower-store.js";
import type { ApiStateStore, SavedState } from "./watchtower-state.js";
import type { KeyPool } from "./watchtower-keys.js";
import { within } from "./within.js";
import { proofOutdated, type ProofId } from "./proofid.js";
import { MAX_LOG_PAGE, type RefreshLog } from "./watchtower-log.js";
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
  /** The context slot of the read. */
  slot?: number;
}

/** Reads one position, its refresher entry and its market. Throws only when the RPC fails (answered 503). */
export interface UploadChain {
  load(account: PublicKey, market: PublicKey): Promise<ChainState>;
}

export interface ApiConfig {
  cluster: LadderCluster;
  programId: PublicKey;
  watchtower: PublicKey;
  /**
   * The proof version and key fingerprint the program accepts (`proofOfIdl`): a position opened under others is refused as "outdated"
   * before any proof check or payment. The service will not start without it.
   */
  proof: ProofId | undefined;
  /** Several signing keys with a cap each (attack review). Without it, `watchtower` is the only key. */
  pool?: KeyPool;
  /** Positions one owner may have covered at once (decision: 20 on devnet). */
  maxPerOwner?: number;
  /** Positions covered in total (2,000 on devnet). */
  maxTotal?: number;
  /** Bytes of ladders stored in total. */
  maxStoredBytes?: number;
  /** Proofs one owner may have checked per window (default 4,800). */
  maxProofsPerOwner?: number;
  /** Proofs one client address may have checked per window (default 9,600). */
  maxProofsPerIp?: number;
  /** Uploads (new or replacing) one owner may send per window (default 10 per 10 minutes). */
  maxUploadsPerOwner?: number;
  /** Uploads one client address may send per window (default 30 per 10 minutes). */
  maxUploadsPerIp?: number;
  /** Bearer token (at least 32 characters) for the operator's full view of GET /v1/log and GET /v1/ladder/:account. Unset: owners only. */
  operatorToken?: string;
  /** Wrong bearer tokens one address may send per window before it is refused outright (default 10). */
  maxTokenFailuresPerIp?: number;
  /** Authenticated reads (log or ladder, with an account) one client address may try per window (default 60). */
  maxReadsPerIp?: number;
  /** Most live keys each limiter table holds (default 10,000). */
  limiterKeys?: number;
  /** Rate-limit window in seconds (default 600). */
  rateWindowSecs?: number;
  /** Longest (ms) an upload waits for its chain read before it is answered 503 (default 10,000). */
  chainTimeoutMs?: number;
  /** Longest (ms) a delete waits for the chain read of the same owner's upload of that account before answering 503 (default 10,000). */
  deleteHoldMs?: number;
  /** After an accepted read, how long (ms) the state file may lag behind before it is written, so a burst is one write (default 1,000). */
  stateSaveMs?: number;
  /** After a change to the limiter tables only (a counted request), how long (ms) before the state file is written (default 5,000). */
  stateLimiterSaveMs?: number;
}

export interface ApiDeps {
  config: ApiConfig;
  store: LadderStore;
  chain: UploadChain;
  verify: RefreshVerifier;
  /** Unix seconds. */
  now: () => number;
  /**
   * The program on chain against this build's IDL (`LiveProof`). On a mismatch uploads are refused as "retry"; so is a position that
   * looks outdated while the program cannot be read.
   */
  live?: { readonly halted: boolean; check(): Promise<{ status: string }> };
  /** The refresh log (GET /v1/log). */
  refreshLog?: RefreshLog;
  /** Paid plans (agents plan, A PR7): with this set, every upload spends `perUpload` credits. Without it uploads are free. */
  credits?: { verifier: CreditSpender; perUpload: number };
  /** True for the one peer allowed to set x-forwarded-for (Caddy). Unset: nothing is trusted and the socket address is used. */
  trustProxy?: (remote: string | undefined) => boolean;
  /** The read-signature check; a stand-in for tests that count calls. Defaults to `signedBy`. */
  verifyRead?: typeof signedBy;
  /** Operator notices (one line, no addresses). */
  warn?: (message: string) => void;
  /**
   * Where the read marks and the limiter tables are kept across restarts (the data folder). Unset: they live in memory only, and a
   * restart forgets them.
   */
  state?: ApiStateStore;
}

type CreditCheck = { ok: true } | { ok: false; status: number; code: string };
/** The part of `CreditVerifier` (client/src/credits/spend.ts) the watchtower uses: it needs only the issuer's public keys. */
export interface CreditSpender {
  check(headerValue: string | undefined): CreditCheck;
  spend(headerValue: string | undefined): Promise<CreditCheck>;
}
/** Most credits one upload may carry in the `Ringside-Credit` header (comma separated). */
export const MAX_CREDITS_PER_UPLOAD = 20;

/**
 * Spends `n` credits from a comma-separated header. Every credit is checked before any is burned, so a malformed or unknown one costs
 * nothing; a credit found already spent while burning stops the upload and, as for any service, is not refunded (agents spec section 7).
 */
export async function spendCredits(v: CreditSpender, header: string | undefined, n: number): Promise<Refusal | undefined> {
  const parts = (header ?? "").split(",").map((p) => p.trim()).filter(Boolean);
  if (parts.length < n) return refuse(402, "credit_required");
  if (parts.length > Math.max(n, 1) || parts.length > MAX_CREDITS_PER_UPLOAD) return refuse(400, "credit_count");
  if (new Set(parts).size !== parts.length) return refuse(409, "credit_spent");
  for (const p of parts) {
    const c = v.check(p);
    if (!c.ok) return refuse(c.status, c.code);
  }
  for (const p of parts) {
    const c = await v.spend(p);
    if (!c.ok) return refuse(c.status, c.code);
  }
  return undefined;
}

const ourKey = (cfg: ApiConfig, k: PublicKey) => (cfg.pool ? cfg.pool.has(k) : k.equals(cfg.watchtower));
/** The key a new position should delegate to: a pool key with room, picked at random, or the one key. Undefined when every key is full. */
export const keyForNewPosition = (cfg: ApiConfig, store: LadderStore): PublicKey | undefined =>
  cfg.pool ? cfg.pool.assign((k) => store.countByKey(k)) : cfg.watchtower;

export const DEFAULT_MAX_PER_OWNER = 20;
export const DEFAULT_MAX_TOTAL = 2000;
/** Room for every position at the format's largest ladder. */
export const DEFAULT_MAX_STORED_BYTES = 256 * 1024 * 1024;
export const DEFAULT_PROOFS_PER_OWNER = 4_800;
export const DEFAULT_PROOFS_PER_IP = 9_600;
export const DEFAULT_UPLOADS_PER_OWNER = 10;
export const DEFAULT_UPLOADS_PER_IP = 30;
export const DEFAULT_RATE_WINDOW_SECS = 600;
export const DEFAULT_TOKEN_FAILURES_PER_IP = 10;
export const DEFAULT_READS_PER_IP = 60;
export const MIN_OPERATOR_TOKEN_CHARS = 32;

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
type Window = { start: number; n: number; proofs?: number };
const rateState = new WeakMap<ApiDeps, Record<"ip" | "owner", Map<string, Window>>>();
/** Loads saved limiter tables once per deps, dropping windows that have ended. */
function limiterTables(d: ApiDeps): Record<"ip" | "owner", Map<string, Window>> {
  let t = rateState.get(d);
  if (!t) {
    t = { ip: new Map(), owner: new Map() };
    rateState.set(d, t);
    const saved = d.state?.loadLimiters();
    if (saved) {
      const win = d.config.rateWindowSecs ?? DEFAULT_RATE_WINDOW_SECS, now = d.now();
      for (const kind of ["ip", "owner"] as const) for (const [k, v] of saved[kind] ?? []) if (now - v.start < win) t[kind].set(k, { start: v.start, n: v.n, ...(v.proofs ? { proofs: v.proofs } : {}) });
    }
    limiterChanged.add(d);
  }
  return t;
}
/** Deps whose limiter tables changed since they were last saved. */
const limiterChanged = new WeakSet<ApiDeps>();
/** Asks the handler to write the state soon; set by `watchtowerHandler`, so a caller without a handler (tests) writes nothing. */
const saveSoon = new WeakMap<ApiDeps, (marks: boolean) => void>();
/** A limiter table really changed (a count moved, a window began or a hash was recorded): it is written within the debounce window. */
function limitersChangedNow(d: ApiDeps): void {
  limiterChanged.add(d);
  saveSoon.get(d)?.(false);
}
function allow(d: ApiDeps, kind: "ip" | "owner", key: string, max: number): boolean {
  const t = limiterTables(d);
  // Address keys are counted under a keyed hash when the tables are saved, so the saved file holds no address.
  if (kind === "ip" && d.state) key = d.state.keyFor("ip", key);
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
    limitersChangedNow(d);
    return true;
  }
  // A refusal changes nothing, so it is not written.
  if (e.n >= max) return false;
  e.n++;
  limitersChangedNow(d);
  return true;
}

/** Charges `proofs` to the window `allow` has just counted the request in; false when its budget does not hold them. */
function charge(d: ApiDeps, kind: "ip" | "owner", key: string, proofs: number, max: number): boolean {
  if (kind === "ip" && d.state) key = d.state.keyFor("ip", key);
  const e = limiterTables(d)[kind].get(key);
  if (!e) return true;
  if ((e.proofs ?? 0) + proofs > max) return false;
  e.proofs = (e.proofs ?? 0) + proofs;
  limitersChangedNow(d);
  return true;
}

/** Ladder hashes whose proofs failed, per owner, until the window ends. */
const failedState = new WeakMap<ApiDeps, Map<string, number>>();
function failedTable(d: ApiDeps): Map<string, number> {
  let m = failedState.get(d);
  if (!m) {
    m = new Map();
    failedState.set(d, m);
    for (const [k, until] of d.state?.loadLimiters()?.failed ?? []) if (until > d.now()) m.set(k, until);
  }
  return m;
}
const failedKey = (owner: PublicKey, hash: string) => `${owner.toBase58()}:${hash}`;
function hasFailed(d: ApiDeps, owner: PublicKey, hash: string): boolean {
  const until = failedTable(d).get(failedKey(owner, hash));
  return until !== undefined && until > d.now();
}
function rememberFailed(d: ApiDeps, owner: PublicKey, hash: string): void {
  const m = failedTable(d);
  limitersChangedNow(d);
  while (m.size >= MAX_LIMITER_KEYS) m.delete(m.keys().next().value as string);
  m.set(failedKey(owner, hash), d.now() + (d.config.rateWindowSecs ?? DEFAULT_RATE_WINDOW_SECS));
}

/** Owners with an upload checked or waiting: at most one each. */
const busyOwners = new WeakMap<ApiDeps, Set<string>>();

/**
 * An upload between its cheap checks and its store, found by account and owner.
 * - `deleteAt` is set when a delete of the account signed by that owner arrives meanwhile (W-M1): the upload is then refused as deleted
 *   if it was signed at or before that delete. It is kept in memory only, so any number of deletes cost nothing on disk.
 * - `verified` is set once the chain has shown that the signer owns the account. Only then does a delete write to disk (F4-M1), so a
 *   stranger's uploads, which never get that far, can never make the watchtower write or take the owner's place (F4-L1).
 * - `kept` is set when this upload's delete has been written: at most one write per upload.
 */
interface Inflight {
  issued: number; deleteAt?: number; verified?: boolean; kept?: boolean;
  /**
   * What the chain read said about the signer, once it has: "owner" (the signer owns the account; a delete noted before that is on disk by
   * now), "other", or "error" (the read failed, or the upload ended without one). A delete that arrives before then waits for it, so it
   * is answered 204 only when it is durable, or nothing of the upload can be stored.
   */
  verdict: Promise<Verdict>;
  decide: (v: Verdict) => void;
  decided: boolean;
  /** Deletes waiting on the verdict now; past MAX_HELD_DELETES the rest are told to retry (F4r1-L2). */
  waiters: number;
}
type Verdict = "owner" | "other" | "error";
const inflightUploads = new WeakMap<ApiDeps, Map<string, Inflight>>();
const inflightKey = (account: PublicKey, owner: PublicKey) => `${account.toBase58()}:${owner.toBase58()}`;

/** Uploads reading the chain at once, waiting to, and per client address. The read is cheap, and comes before a place in the proof queue. */
export const CHAIN_READS = 4;
export const CHAIN_WAITING = 32;
export const CHAIN_READS_PER_IP = 2;
export const DEFAULT_CHAIN_TIMEOUT_MS = 10_000;
interface Gate { active: number; waiting: (() => void)[]; byIp: Map<string, number> }
const gates = new WeakMap<ApiDeps, Gate>();
/** A place for one chain read, or undefined when there is none to give. `done` frees it, whether or not it was ever reached. */
function chainPlace(d: ApiDeps, ip: string | undefined): { ready: Promise<void>; done: () => void } | undefined {
  let g = gates.get(d);
  if (!g) gates.set(d, (g = { active: 0, waiting: [], byIp: new Map() }));
  const key = ip === undefined ? undefined : ipKey(ip);
  if (key !== undefined && (g.byIp.get(key) ?? 0) >= CHAIN_READS_PER_IP) return undefined;
  if (g.active >= CHAIN_READS && g.waiting.length >= CHAIN_WAITING) return undefined;
  if (key !== undefined) g.byIp.set(key, (g.byIp.get(key) ?? 0) + 1);
  let held = false, over = false, go!: () => void;
  const ready = new Promise<void>((resolve) => { go = () => { held = true; g.active++; resolve(); }; });
  if (g.active < CHAIN_READS) go();
  else g.waiting.push(go);
  const done = () => {
    if (over) return;
    over = true;
    if (key !== undefined) { const n = g.byIp.get(key)! - 1; if (n) g.byIp.set(key, n); else g.byIp.delete(key); }
    if (held) { g.active--; g.waiting.shift()?.(); }
    else g.waiting.splice(g.waiting.indexOf(go), 1);
  };
  return { ready, done };
}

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

/**
 * What a read is checked against when no ladder is held, so the check costs the same either way. Its secret is random bytes made at start
 * and thrown away: nobody holds it, in this process or outside it, and a read is never allowed because of it (`held` must be set too).
 */
const NOBODY = new PublicKey(ed25519.getPublicKey(randomBytes(32)));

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

/** What the chain read says about the signer of an upload: a delete noted meanwhile is written if the signer owns the account. */
function judge(d: ApiDeps, flight: Inflight, l: { account: PublicKey; owner: PublicKey }, a: ChainAccount | undefined): void {
  if (!a || !a.owner.equals(l.owner)) return flight.decide("other");
  flight.verified = true;
  if (flight.deleteAt !== undefined && !flight.kept) {
    try {
      d.store.markDeleted(l.account, flight.deleteAt, l.owner);
      flight.kept = true;
    } catch {
      flight.decide("error"); // not on disk: the waiting delete is not acknowledged; settle tries again before this upload ends
    }
  }
  flight.decide("owner");
}

/** Where the proof checks run: at once, or in a queue that may be full. `urgent` ones go first. */
export interface Schedule {
  full: (urgent: boolean) => boolean;
  run: (job: () => Promise<UploadResult>, urgent: boolean) => Promise<UploadResult>;
}
const atOnce: Schedule = { full: () => false, run: (job) => job() };

/** What `startUpload` hands back once the cheap checks pass: run it to do the chain checks and then, through `schedule`, the proofs. */
export interface PendingUpload {
  run: (credit?: string, schedule?: Schedule) => Promise<UploadResult>;
  cancel: () => void;
  /** The account has no usable ladder: its proofs are checked ahead of replacements. */
  urgent: boolean;
}

/**
 * Upload checks 0 to 4 of docs/watchtower.md section 8: address rate, size and format, target, signature, owner rate and caps. Nothing here
 * reads the chain or a proof, so a caller may run it for every request and queue only the ones that return a PendingUpload. At most one
 * upload per owner is pending at a time, and a ladder whose proofs failed is refused again for the rest of the window.
 */
export function startUpload(bytes: Uint8Array, issued: number, signatureB64: string | undefined, d: ApiDeps, ip?: string, queueFull?: (urgent: boolean) => boolean, credit?: string): Refusal | PendingUpload {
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
  if (!ourKey(cfg, l.watchtower)) return refuse(400, "watchtower");
  // 3. Signed by the owner, recently.
  if (!messageFresh(issued, d.now())) return refuse(401, "stale");
  const hash = ladderHash(bytes);
  if (!signedBy(l.owner, uploadMessage(l, hash, issued), signatureB64)) return refuse(401, "signature");
  // The program may not be the one this build knows: nothing can be judged, and the owner is asked to try again.
  if (d.live?.halted) return refuse(503, "retry");
  // 4. Rate and caps. Only the owner's own signed uploads spend the owner's budget, replacements included.
  const existing = d.store.get(l.account);
  if (existing && !existing.ladder.owner.equals(l.owner)) return refuse(409, "owner");
  if (hasFailed(d, l.owner, hash)) return refuse(422, "proof");
  // An upload signed before the owner's delete of this ladder does not put it back.
  if (!existing && !uploadAfterDelete(issued, d.store.tombstone(l.account), l.owner)) return refuse(409, "deleted");
  // One pending upload per owner, checked before the rate token is spent: a refusal for "busy" costs the owner nothing.
  let busy = busyOwners.get(d);
  if (!busy) busyOwners.set(d, (busy = new Set()));
  const who = l.owner.toBase58();
  if (busy.has(who)) return refuse(429, "queued");
  // A full queue turns the upload away before it takes an owner slot or token.
  const urgent = !existing || !!existing.spent || !!existing.dead;
  if (queueFull?.(urgent)) return refuse(503, "busy");
  const place = chainPlace(d, ip);
  if (!place) return refuse(503, "busy");
  const refused = (r: Refusal) => { place.done(); return r; };
  if (!allow(d, "owner", who, cfg.maxUploadsPerOwner ?? DEFAULT_UPLOADS_PER_OWNER)) return refused(refuse(429, "rate"));
  const capped = capsRefusal(l, existing, d, bytes.length);
  if (capped) return refused(capped);
  busy.add(who);
  let flights = inflightUploads.get(d);
  if (!flights) inflightUploads.set(d, (flights = new Map()));
  const flightKey = inflightKey(l.account, l.owner);
  let decide!: (v: Verdict) => void;
  const verdict = new Promise<Verdict>((r) => { decide = r; });
  const flight: Inflight = { issued, verdict, decided: false, decide: (v) => { if (!flight.decided) { flight.decided = true; decide(v); } }, waiters: 0 };
  flights.set(flightKey, flight);
  let released = false;
  const release = () => { if (!released) { released = true; place.done(); flight.decide("error"); busy!.delete(who); if (flights!.get(flightKey) === flight) flights!.delete(flightKey); } };
  return {
    cancel: release,
    urgent,
    run: async (creditHeader = credit, schedule = atOnce) => {
      const upload: Upload = { bytes, l, hash, issued, d, flight, ip, credit: creditHeader };
      try {
        const checked = await checkChain(upload, place);
        if ("ok" in checked) return checked;
        // Charged only for proofs that will be checked; nothing is awaited between the look at the queue and taking a place in it.
        if (schedule.full(urgent)) return refuse(503, "busy");
        const unpaid = chargeProofs(upload);
        return unpaid ?? (await schedule.run(() => checkProofs(upload, checked), urgent));
      } finally { release(); }
    },
  };
}

/** A replacement does not add a position, but it is held to the same caps (so a store over a lowered cap cannot keep growing by replacing). */
export function capsRefusal(l: LadderHeader, existing: StoredLadder | undefined, d: Pick<ApiDeps, "config" | "store">, size: number): Refusal | undefined {
  const cfg = d.config;
  // A ladder the chain read as dead holds no place, so replacing it takes one.
  const held = existing && !existing.dead ? existing : undefined;
  const sameKey = held?.ladder.watchtower.equals(l.watchtower) ?? false;
  if (cfg.pool && !sameKey && d.store.countByKey(l.watchtower) >= cfg.pool.maxPerKey) return refuse(429, "key-cap");
  const ownerCap = cfg.maxPerOwner ?? DEFAULT_MAX_PER_OWNER, totalCap = cfg.maxTotal ?? DEFAULT_MAX_TOTAL;
  if (d.store.countByOwner(l.owner) + (held ? 0 : 1) > ownerCap) return refuse(429, "cap");
  if (d.store.countLive() + (held ? 0 : 1) > totalCap) return refuse(429, "cap");
  if (d.store.storedBytes() - (existing?.size ?? 0) + size > (cfg.maxStoredBytes ?? DEFAULT_MAX_STORED_BYTES)) return refuse(429, "cap");
  return undefined;
}

/**
 * For a delete just accepted by `checkDelete` with no ladder held: the signer's own upload of the account, if it is still waiting on the
 * chain read, else undefined. Its verdict resolves "owner" once the delete is on disk, "other" when the signer
 * does not own the account (nothing is written, as for any stranger), "error" when the read failed. Same wait for the owner and a stranger.
 */
export function heldDelete(d: ApiDeps, account: PublicKey, owner: PublicKey, issued: number): Inflight | undefined {
  const f = inflightUploads.get(d)?.get(inflightKey(account, owner));
  return f && !f.decided && issued >= f.issued ? f : undefined;
}

/** Most deletes that wait on one upload; the rest are answered 503 at once. One signed delete can be sent any number of times. */
export const MAX_HELD_DELETES = 4;

/** Waits up to `holdMs` for `f`'s verdict. "error" means answer 503. */
async function awaitVerdict(f: Inflight, holdMs: number): Promise<Verdict> {
  if (f.waiters >= MAX_HELD_DELETES) return "error";
  f.waiters++;
  try {
    return await within(holdMs, f.verdict);
  } catch {
    return "error";
  } finally {
    f.waiters--;
  }
}

/** Fisher-Yates with a CSPRNG, so which proof is checked first cannot be planned around. */
function shuffled(n: number): number[] {
  const a = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) { const j = randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

/**
 * The last look before a ladder is stored (W-M1): what the store holds for the account right now, and whether the owner has deleted it
 * since this upload began. It runs after every await of the upload (the chain read, the proof checks, a payment) and with nothing
 * awaited between it and the store's `put`; `checkDelete` is synchronous too, so a delete is either wholly before this (and refuses the
 * upload) or wholly after it (and removes what it stored). A delete and a commit for one account never interleave.
 */
function settle(l: Ladder, issued: number, d: ApiDeps, flight: Inflight, size: number): Refusal | { ok: true; existing: StoredLadder | undefined } {
  const existing = d.store.get(l.account);
  if (existing && !existing.ladder.owner.equals(l.owner)) return refuse(409, "owner");
  // A delete signed by this owner came while the upload was checked. It is refused even if the kept delete has been pruned meanwhile
  // (a replacement in flight for more than the pruning horizon, F4-L2). If the delete arrived before the chain had shown who owns the
  // account, nothing was written then; the signer is confirmed now, so it is kept now (once).
  if (flight.deleteAt !== undefined && issued <= flight.deleteAt) {
    if (!flight.kept) { d.store.markDeleted(l.account, flight.deleteAt, l.owner); flight.kept = true; }
    return refuse(409, "deleted");
  }
  // An upload signed at or before the owner's delete does not put the ladder back, whether or not a ladder was held when it began.
  if (!uploadAfterDelete(issued, d.store.tombstone(l.account), l.owner)) return refuse(409, "deleted");
  const capped = capsRefusal(l, existing, d, size);
  if (capped) return capped;
  return { ok: true, existing };
}

interface Upload { bytes: Uint8Array; l: Ladder; hash: string; issued: number; d: ApiDeps; flight: Inflight; ip?: string; credit?: string }

/**
 * Checks 5 to 9: the chain as it is now. Answers the upload when it is refused, or is the held ladder again; otherwise hands back the
 * account, whose values the proofs are checked against.
 */
async function checkChain({ bytes, l, hash, issued, d, flight, credit }: Upload, place: { ready: Promise<void>; done: () => void }): Promise<UploadResult | { a: ChainAccount; slot: number }> {
  const cfg = d.config;
  const first = d.store.get(l.account);
  if (first && !first.ladder.owner.equals(l.owner)) return refuse(409, "owner");
  await place.ready;
  // The owner may have deleted the ladder while this upload waited for its read.
  if (!first && !uploadAfterDelete(issued, d.store.tombstone(l.account), l.owner)) return refuse(409, "deleted");
  const capped = capsRefusal(l, first, d, bytes.length);
  if (capped) return capped;
  // 5 to 9. Against the chain as it is now.
  let s: ChainState;
  try {
    s = await within(cfg.chainTimeoutMs ?? DEFAULT_CHAIN_TIMEOUT_MS, d.chain.load(l.account, l.market));
  } catch {
    flight.decide("error");
    return refuse(503, "chain");
  } finally {
    place.done();
  }
  const a = s.account;
  // The chain has answered, so a delete waiting on it can be settled: made durable if the signer owns the account, else left alone.
  judge(d, flight, l, a);
  if (!a) return refuse(409, "account");
  if (a.status !== "Open") return refuse(409, "closed");
  if (!a.owner.equals(l.owner) || !a.market.equals(l.market)) return refuse(409, "owner");
  // Nothing can ever refresh it: said before any proof is checked or any credit spent, and only once the program has been read again.
  if (proofOutdated(a, cfg.proof)) return d.live && (await d.live.check()).status !== "match" ? refuse(503, "retry") : refuse(409, "outdated");
  if (d.live?.halted) return refuse(503, "retry");
  if (!sameBytes(a.commitment, l.commitment)) return refuse(409, "commitment");
  if (a.paramsVersion !== l.paramsVersion) return refuse(409, "params");
  if (!s.entry || !s.entry.refresher.equals(l.watchtower) || !sameBytes(s.entry.commitment, a.commitment) || s.entry.accountCreatedSlot !== a.createdSlot) return refuse(409, "entry");
  if (!a.rangeWidthsBps.includes(l.widthBps)) return refuse(409, "width");
  // The row for the account's seq must be in the ladder: not used up, and not starting at a seq the account has not reached.
  if (a.seq < l.firstSeq || a.seq >= l.firstSeq + BigInt(l.depth)) return refuse(409, "seq");
  const m = s.market;
  if (!m) return refuse(503, "chain");
  if (!indexInSlack(l.iProof, projectedIndex(m, d.now()), fmaxFor(m.maxRatePerHour, a.refreshSlackSecs))) return refuse(409, "index");
  if (l.fmax !== refreshFmax(m, a)) return refuse(409, "fmax");
  // The chain read was awaited: what the store holds may have changed, or been deleted, since this upload began.
  const now = settle(l, issued, d, flight, bytes.length);
  if (!now.ok) return now;
  // The same ladder again, and the chain still agrees with it: its proofs were checked when it was stored.
  // For a later account at the same address, the proofs are checked afresh against its values.
  const sameAccount = (e: { hash: string; life?: bigint }) => e.hash === hash && (e.life === undefined || e.life === a.createdSlot);
  if (now.existing && sameAccount(now.existing)) {
    // Paid plans: an upload of the same ladder again is an upload too, and spends its credits. A delete that came while the chain was
    // read costs nothing (the look above); one that comes during the payment is caught by the look below, and the credits are gone.
    if (d.credits) {
      const unpaid = await spendCredits(d.credits.verifier, credit, d.credits.perUpload);
      if (unpaid) return unpaid;
    }
    const again = settle(l, issued, d, flight, bytes.length);
    if (!again.ok) return again;
    // The held ladder went during the payment, by a delete signed before this upload (a delete signed at or after it was refused above as
    // "deleted"). Its proofs were never checked here, so it is not stored; the owner sends it again (F4-L4).
    if (!again.existing || !sameAccount(again.existing)) return refuse(409, "changed");
    const held = again.existing, at = Math.max(held.issued, issued);
    return { ok: true, stored: at > held.issued ? d.store.put(bytes, at, Math.max(held.slot, s.slot ?? 0), a.createdSlot) : held, replaced: true };
  }
  return { a, slot: s.slot ?? 0 };
}

/** The budgets count the proofs to be checked; a made-up account or a stale ladder has cost none. */
function chargeProofs({ l, d, ip }: Upload): Refusal | undefined {
  const cfg = d.config, proofs = l.depth * l.proofs[0].length;
  if (ip !== undefined && !charge(d, "ip", ipKey(ip), proofs, cfg.maxProofsPerIp ?? DEFAULT_PROOFS_PER_IP)) return refuse(429, "rate");
  if (!charge(d, "owner", l.owner.toBase58(), proofs, cfg.maxProofsPerOwner ?? DEFAULT_PROOFS_PER_OWNER)) return refuse(429, "rate");
  return undefined;
}

/** Check 10 and the store. Run one at a time. */
async function checkProofs({ bytes, l, hash, issued, d, flight, credit }: Upload, { a, slot }: { a: ChainAccount; slot: number }): Promise<UploadResult> {
  // Deleted, or out of room, while it waited: said before the work.
  const still = settle(l, issued, d, flight, bytes.length);
  if (!still.ok) return still;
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
  // The proof checks were awaited. Look before paying, so a delete during them costs no credits.
  let last = settle(l, issued, d, flight, bytes.length);
  if (!last.ok) return last;
  // 11. Payment, last, so a ladder that would be refused costs nothing. The credits say a plan was paid for, not who paid.
  if (d.credits) {
    const unpaid = await spendCredits(d.credits.verifier, credit, d.credits.perUpload);
    if (unpaid) return unpaid;
    // The payment was awaited too: the look that counts is this one, with no await between it and the commit below.
    last = settle(l, issued, d, flight, bytes.length);
    if (!last.ok) return last;
  }
  const existing = last.existing;
  // The upload time kept with the ladder only moves forward, so a delete must be signed after every upload it would undo (O-3).
  const at = Math.max(existing?.issued ?? 0, issued);
  const stored = d.store.put(bytes, at, slot, a.createdSlot);
  d.refreshLog?.add(existing ? "replace" : "upload", l.account, l.watchtower, { owner: l.owner });
  return { ok: true, stored, replaced: existing !== undefined };
}

/** Every upload check of docs/watchtower.md section 8, in its order. Stores the ladder only when all pass. */
export async function checkUpload(bytes: Uint8Array, issued: number, signatureB64: string | undefined, d: ApiDeps, ip?: string, credit?: string): Promise<UploadResult> {
  const p = startUpload(bytes, issued, signatureB64, d, ip, undefined, credit);
  return "run" in p ? p.run(credit) : p;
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
  // A set-aside copy is still the owner's ladder: their delete removes it too.
  const existing = d.store.get(account) ?? d.store.aside(account);
  if (!messageFresh(issued, d.now())) return refuse(401, "stale");
  const claimed = owner ?? existing?.ladder.owner;
  if (!claimed) return refuse(401, "signature");
  // One signature check, always: the held ladder's own key, else the key the request names (one of ours only), else our first key.
  const msg = deleteMessage({ cluster: d.config.cluster, programId: d.config.programId, watchtower: existing?.ladder.watchtower ?? (key && ourKey(d.config, key) ? key : d.config.watchtower), account }, issued);
  const good = signedBy(claimed, msg, signatureB64);
  if (!good || (existing && !existing.ladder.owner.equals(claimed))) return refuse(401, "signature");
  if (!existing) {
    // No ladder yet. If this owner's first upload of the account is being checked, the delete must stop it (W-M1). It is noted in memory
    // at once. It is written to disk, before the answer, only once the chain has shown the signer owns the account, and only the first
    // time for that upload (F4-M1): a signer who owns nothing never makes a write, so a stranger cannot take the owner's place (F4-L1)
    // or make the thread that sends refreshes wait on a disk. A delete that comes before the chain read ends is written when it does.
    // Anyone else's delete of an account with no ladder keeps nothing, as before.
    const flight = inflightUploads.get(d)?.get(inflightKey(account, claimed));
    if (flight && issued >= flight.issued) {
      flight.deleteAt = Math.max(flight.deleteAt ?? 0, issued);
      if (flight.verified && !flight.kept) {
        d.store.markDeleted(account, issued, claimed);
        flight.kept = true; // after the write, so one that failed is tried again
      }
    }
    return { ok: true, deleted: false };
  }
  if (issued < existing.issued) return { ok: true, deleted: false };
  // Kept after the ladder is gone, so an upload signed before this delete cannot store it again.
  d.store.markDeleted(account, issued, claimed);
  // A replacement of this ladder in flight must stay refused even if the kept delete is pruned before it ends (F4-L2).
  const replacing = inflightUploads.get(d)?.get(inflightKey(account, claimed));
  if (replacing) {
    replacing.deleteAt = Math.max(replacing.deleteAt ?? 0, issued);
    // Only a delete signed at or after the replacement covers it. An older one (another device's) must not stand in for the owner's later
    // delete, which still has to write its own (F4r1-M1).
    if (issued >= replacing.issued) replacing.kept = true;
  }
  const deleted = d.store.delete(account);
  if (deleted) d.refreshLog?.add("delete", account, existing.ladder.watchtower, { owner: existing.ladder.owner });
  return { ok: true, deleted };
}

/** Constant-time string compare. */
function sameSecret(a: string, b: string): boolean {
  const x = createHash("sha256").update(a).digest(), y = createHash("sha256").update(b).digest();
  return timingSafeEqual(x, y);
}

function parseKey(s: string): PublicKey | undefined {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) return undefined;
  try {
    return new PublicKey(s);
  } catch {
    return undefined;
  }
}

/** Runs uploads one at a time: urgent ones first, but every third goes to the others while any wait; each kind in the order it came. */
class UploadQueue {
  private readonly urgent: (() => Promise<void>)[] = [];
  private readonly others: (() => Promise<void>)[] = [];
  private running = false;
  /** Urgent jobs run while another kind waited. */
  private passed = 0;
  private next(): (() => Promise<void>) | undefined {
    if (this.others.length && (this.passed >= 2 || !this.urgent.length)) {
      this.passed = 0;
      return this.others.shift();
    }
    if (this.others.length) this.passed++;
    return this.urgent.shift();
  }
  full(urgent: boolean): boolean {
    return this.running && (urgent ? this.urgent : this.others).length >= MAX_QUEUED_UPLOADS;
  }
  run<T>(job: () => Promise<T>, urgent: boolean): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      (urgent ? this.urgent : this.others).push(() => job().then(resolve, reject));
      void this.drain();
    });
  }
  private async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    for (let next; (next = this.next()); ) await next();
    this.running = false;
  }
}

/** Uploads waiting behind the one being checked before new ones are turned away with 503 "busy". */
export const MAX_QUEUED_UPLOADS = 8;

/** How often, at most, deletes older than any fresh message are forgotten (unix s). */
const PRUNE_EVERY_SECS = 60;

/**
 * Writes the read marks and limiter tables to the state store now and marks the file as cleanly stopped. The service calls it when it
 * stops. A change after it is written at once (as in the old, write-per-change days) until the process ends, so nothing is lost if the
 * caller kept the handler running.
 */
const savers = new WeakMap<ApiDeps, () => void>();
export function saveApiState(d: ApiDeps): void {
  savers.get(d)?.();
}

/** How long a delete waits for a pending chain read before 503 (ms). */
export const DEFAULT_DELETE_HOLD_MS = 10_000;

/** Debounce defaults (ms): accepted reads are written within a second, limiter-only changes within five. */
export const DEFAULT_STATE_SAVE_MS = 1_000;
export const DEFAULT_STATE_LIMITER_SAVE_MS = 5_000;

/** The HTTP handler. It sits behind Caddy on the watchtower's own machine; Caddy terminates TLS and sets the public path prefix. */
export function watchtowerHandler(d: ApiDeps): (req: http.IncomingMessage, res: http.ServerResponse) => void {
  if (d.config.operatorToken !== undefined && d.config.operatorToken.length < MIN_OPERATOR_TOKEN_CHARS) {
    throw new Error(`the operator token must be at least ${MIN_OPERATOR_TOKEN_CHARS} characters`);
  }
  checkApiConfig(d.config);
  const queue = new UploadQueue();
  const send = (res: http.ServerResponse, status: number, body?: unknown, extra?: Record<string, string>) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...extra });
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
  let warnedXff = false;
  const clientIp = (req: http.IncomingMessage): string => {
    const remote = req.socket.remoteAddress ?? "unknown";
    if (!warnedXff && header(req, "x-forwarded-for") !== undefined && !d.trustProxy?.(remote)) {
      warnedXff = true;
      d.warn?.("x-forwarded-for arrived from a peer that is not the trusted proxy and was ignored; set ZK_WATCHTOWER_TRUSTED_PROXY to the reverse proxy's name so rate limits see real client addresses");
    }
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

  // The last accepted read time per account: a read must be signed later than it, so a captured signature cannot be replayed. Only held
  // accounts get a mark, and only through an owner-signed read, so one reader's reads use one entry and cannot crowd out anyone else.
  const lastRead = new Map<string, number>();
  // Start-up check of the saved read marks. With them, a read signature accepted before a restart stays refused. Without a readable copy,
  // every owner read signed at or before the start (plus the clock skew) is refused instead, so none accepted before can be used again;
  // that cut-off is saved, so a later restart keeps it.
  let readFloor: number | undefined;
  let marksDirty = false;
  if (d.state) {
    const loaded = d.state.loadMarks();
    const start = d.now();
    if (loaded.status === "ok") {
      for (const [k, v] of loaded.marks) lastRead.set(k, v);
      readFloor = loaded.floor;
      // The file says the last run was still going: it died, and reads it accepted since its last write (a second at most) are not in
      // the marks. Every such read was signed at most MESSAGE_MAX_SKEW_SECS after the moment it died, which is not after this start, so
      // refusing reads signed up to start + that skew refuses every one of them, whatever was lost.
      if (d.state.wasOpen?.()) {
        readFloor = Math.max(readFloor ?? 0, start + MESSAGE_MAX_SKEW_SECS);
        d.warn?.(`the last run did not stop cleanly; owner reads signed up to ${MESSAGE_MAX_SKEW_SECS} s after this start are refused`);
      }
    } else if (loaded.status === "bad") {
      readFloor = start + MESSAGE_MAX_SKEW_SECS;
      marksDirty = true;
      d.warn?.(`saved read marks could not be read (${loaded.reason}); owner reads signed up to ${MESSAGE_MAX_SKEW_SECS} s after this start are refused`);
    } else {
      // No saved marks: a first start, or a start after the state file was lost. Treated the same way, which costs owners nothing but a
      // fresh signature once the skew has passed.
      readFloor = start + MESSAGE_MAX_SKEW_SECS;
      marksDirty = true;
    }
    if (readFloor !== undefined && start - readFloor > MESSAGE_MAX_AGE_SECS) readFloor = undefined;
    // Whatever the file said, it must say "running" from now on, so a death before the first debounced write is seen as one.
    marksDirty = true;
  }
  const markCap = d.config.limiterKeys ?? MAX_LIMITER_KEYS;
  /** Makes room for one more mark: drops marks too old to matter and accounts no longer held, oldest first; a held one with a live mark is
   *  kept (moved to the back) unless every mark is such, which needs more held accounts than the cap (store plus log, 7,000 by default). */
  const roomForMark = (now: number) => {
    for (let seen = 0, n = lastRead.size; lastRead.size >= markCap && seen < n; seen++) {
      const [k, v] = lastRead.entries().next().value as [string, number];
      lastRead.delete(k);
      // A mark older than any fresh message refuses nothing that freshness does not already refuse.
      if (messageFresh(v, now) && readOwner(new PublicKey(k))) lastRead.set(k, v);
    }
    while (lastRead.size >= markCap) lastRead.delete(lastRead.keys().next().value as string);
  };
  const tokenFails = new Map<string, Window>();
  if (d.state) {
    const win = d.config.rateWindowSecs ?? DEFAULT_RATE_WINDOW_SECS;
    for (const [k, v] of d.state.loadLimiters()?.tokenFails ?? []) if (d.now() - v.start < win) tokenFails.set(k, { start: v.start, n: v.n });
  }
  /** The key an address is counted under: a keyed hash when the tables are saved, so the file holds no address. */
  const tokenSlot = (ip: string) => (d.state ? d.state.keyFor("token", ip) : ip);
  const tokenFailureCap = d.config.maxTokenFailuresPerIp ?? DEFAULT_TOKEN_FAILURES_PER_IP;
  const readOwner = (account: PublicKey): { owner: PublicKey; key: PublicKey } | undefined => {
    const stored = d.store.get(account) ?? d.store.aside(account);
    if (stored) return { owner: stored.ladder.owner, key: stored.ladder.watchtower };
    const h = d.refreshLog?.holder(account.toBase58());
    return h ? { owner: new PublicKey(h.owner), key: new PublicKey(h.key) } : undefined;
  };
  /** "operator" or "owner" when the request proves it, else the refusal to send. */
  const authorize = (req: http.IncomingMessage, account: PublicKey | undefined): "operator" | "owner" | Refusal => {
    const now = d.now(), win = d.config.rateWindowSecs ?? DEFAULT_RATE_WINDOW_SECS, ip = clientIp(req);
    const auth = header(req, "authorization");
    if (auth !== undefined) {
      const slot = tokenSlot(ip);
      const f = tokenFails.get(slot);
      if (f && now - f.start < win && f.n >= tokenFailureCap) return refuse(429, "rate");
      const tok = d.config.operatorToken;
      if (tok && sameSecret(auth, `Bearer ${tok}`)) return "operator";
      while (tokenFails.size >= MAX_LIMITER_KEYS && !tokenFails.has(slot)) tokenFails.delete(tokenFails.keys().next().value as string);
      if (!f || now - f.start >= win) tokenFails.set(slot, { start: now, n: 1 });
      else f.n++;
      limitersChangedNow(d);
    }
    if (account === undefined) return refuse(401, "auth");
    // Every signature check costs CPU on the thread that sends refreshes, and anyone may ask: bound them per address.
    if (!allow(d, "ip", `read:${ip}`, d.config.maxReadsPerIp ?? DEFAULT_READS_PER_IP)) return refuse(429, "rate");
    const held = readOwner(account);
    const issued = parseIssued(header(req, "x-ringside-issued")), sig = header(req, "x-ringside-signature");
    if (!sig || !messageFresh(issued, now)) return refuse(401, "auth");
    // The full signature check runs first, whatever the account's last read was and whether or not anything is held (a stand-in key when
    // not), so neither the answer nor its timing says that this account was read in this second, or that a ladder is held.
    const msg = logReadMessage({ cluster: d.config.cluster, programId: d.config.programId, watchtower: held?.key ?? d.config.watchtower, account }, issued);
    const good = (d.verifyRead ?? signedBy)(held?.owner ?? NOBODY, msg, sig);
    const markKey = account.toBase58();
    const last = lastRead.get(markKey);
    // Strictly later than the account's last accepted read, however the signature is written.
    const used = (last !== undefined && issued <= last) || (readFloor !== undefined && issued <= readFloor) || unwritten;
    if (!held || !good || used) return refuse(401, "auth");
    lastRead.delete(markKey);
    if (lastRead.size >= markCap) roomForMark(now);
    lastRead.set(markKey, issued);
    marksDirty = true;
    // Written within the debounce window, not before the answer: a death before then loses this mark, which the start-up cut-off covers.
    schedule(true);
    return "owner";
  };

  // Written soon after something changed, never in the request that changed it, and by the service when it stops. A failed write is
  // logged once per failure and never fails the request: the in-memory state still applies until the next restart.
  //
  // What a death inside the debounce window loses is bounded and safe. Read marks: see the start-up check above. Limiter windows and
  // counts: a second or five of them, which only lets a client a few more requests after a restart. Failed-proof hashes: one more proof
  // check. Deletes are not here at all: the ladder store writes and fsyncs its tombstone before `checkDelete` returns.
  const marksDelay = d.config.stateSaveMs ?? DEFAULT_STATE_SAVE_MS, limitersDelay = d.config.stateLimiterSaveMs ?? DEFAULT_STATE_LIMITER_SAVE_MS;
  /**
   * True from a start whose first write (the one that marks the file open) failed, until a write succeeds. The file may still say the last
   * run stopped cleanly, so a crash now would not trigger the start-up cut-off; owner reads are refused meanwhile (F4-L3).
   */
  let unwritten = false;
  let saveWarned = false, timer: NodeJS.Timeout | undefined, due = Infinity, writing = false, stopped = false;
  const dirty = () => marksDirty || limiterChanged.has(d);
  const snapshot = (open: boolean): SavedState => {
    const t = limiterTables(d);
    return {
      marks: [...lastRead.entries()],
      ...(readFloor !== undefined && d.now() - readFloor <= MESSAGE_MAX_AGE_SECS ? { floor: readFloor } : {}),
      limiters: { ip: [...t.ip.entries()], owner: [...t.owner.entries()], tokenFails: [...tokenFails.entries()], failed: [...failedTable(d).entries()] },
      open,
    };
  };
  const clean = () => { marksDirty = false; limiterChanged.delete(d); };
  const failed = () => {
    marksDirty = true;
    if (!saveWarned) d.warn?.("could not save the watchtower API state; read marks and rate limits may be forgotten on a restart");
    saveWarned = true;
    if (!stopped) arm(marksDelay); // try again
  };
  /** The write on the calling thread: at start, at stop, and for anything that changes after a stop. */
  const saveNow = (open: boolean) => {
    if (!d.state) return;
    const s = snapshot(open);
    try {
      d.state.save(s);
      clean();
      saveWarned = false;
      unwritten = false;
    } catch {
      failed();
    }
  };
  const flush = () => {
    timer = undefined;
    due = Infinity;
    if (!d.state || stopped || !dirty()) return;
    if (writing) return; // the write in flight schedules the next one when it ends
    const s = snapshot(true);
    // Everything changed from here on is dirty again, so it is written by the next one.
    clean();
    writing = true;
    const state = d.state;
    (state.saveAsync ? state.saveAsync(s) : Promise.resolve().then(() => state.save(s)))
      .then(() => { saveWarned = false; unwritten = false; }, () => { failed(); })
      .finally(() => {
        writing = false;
        if (!stopped && dirty()) arm(marksDirty ? marksDelay : limitersDelay);
      });
  };
  const arm = (ms: number) => {
    const at = Date.now() + ms;
    if (timer && due <= at) return;
    if (timer) clearTimeout(timer);
    due = at;
    timer = setTimeout(flush, ms);
    timer.unref();
  };
  const schedule = (marks: boolean) => {
    if (!d.state) return;
    if (stopped) return saveNow(true);
    arm(marks ? marksDelay : limitersDelay);
  };
  saveSoon.set(d, schedule);
  savers.set(d, () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    due = Infinity;
    stopped = true;
    saveNow(false);
  });
  saveNow(true);
  if (d.state && marksDirty) unwritten = true; // the write above failed
  let lastPrune = d.now();

  return (req, res) => {
    void (async () => {
      const url = (req.url ?? "").split("?")[0];
      const m = /^\/v1\/ladder\/([^/]+)$/.exec(url);
      if (req.method === "GET" && url === "/v1/info") {
        const c = d.config;
        // `watchtower` is the key a new position should delegate to (null when every key is full); `keys` lists every key in use.
        const assign = keyForNewPosition(c, d.store);
        return send(res, 200, {
          cluster: c.cluster, program: c.programId.toBase58(), watchtower: assign?.toBase58() ?? null,
          keys: (c.pool?.keys ?? [c.watchtower]).map((k) => k.toBase58()), version: LADDER_VERSION, maxBytes: MAX_UPLOAD_BYTES,
        });
      }
      if (req.method === "GET" && url === "/v1/log" && d.refreshLog) {
        const q = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
        const since = Number(q.get("since") ?? 0), limit = Number(q.get("limit") ?? MAX_LOG_PAGE);
        const account = q.get("account") ?? undefined;
        if (!Number.isSafeInteger(since) || since < 0 || !Number.isSafeInteger(limit) || (account !== undefined && !parseKey(account))) return send(res, 400, { error: "query" });
        // Per-position lines carry exact times of a trader's device: the operator (bearer token) or the position's owner (signature) only.
        const who = authorize(req, account === undefined ? undefined : parseKey(account));
        if (who === "operator") return send(res, 200, d.refreshLog.page(since, limit, account));
        if (who === "owner") return send(res, 200, d.refreshLog.page(since, limit, account));
        if (account !== undefined || who.status !== 401) return send(res, who.status, { error: who.error });
        return send(res, 200, d.refreshLog.aggregate(d.now()));
      }
      if (req.method === "POST" && url === "/v1/ladder") {
        const body = await readBody(req);
        if (body === null) return send(res, 413, { error: "too-large" });
        // Everything cheap runs here, before the queue, so junk and over-limit requests never take one of its slots.
        // A full queue is turned away inside, before the owner's slot and token are spent, and again once the chain has been read.
        const credit = header(req, "ringside-credit");
        const p = startUpload(body, parseIssued(header(req, "x-ringside-issued")), header(req, "x-ringside-signature"), d, clientIp(req), (urgent) => queue.full(urgent), credit);
        if (!("run" in p)) return send(res, p.status, { error: p.error }, p.error === "retry" ? { "retry-after": "30" } : undefined);
        const r = await p.run(undefined, { full: (urgent) => queue.full(urgent), run: (job, urgent) => queue.run(job, urgent) });
        if (!r.ok) return send(res, r.status, { error: r.error }, r.error === "retry" ? { "retry-after": "30" } : undefined);
        const l = r.stored.ladder;
        return send(res, r.replaced ? 200 : 201, { ladder: r.stored.hash, firstSeq: l.firstSeq.toString(), depth: l.depth });
      }
      if (m && (req.method === "GET" || req.method === "DELETE")) {
        const account = parseKey(m[1]);
        if (!account) return send(res, 400, { error: "account" });
        if (req.method === "GET") {
          // Whether and when a ladder changed tells when the trader's device was online: the operator or the owner only.
          const who = authorize(req, account);
          if (typeof who !== "string") return send(res, who.status, { error: who.error });
          const s = d.store.get(account);
          if (!s) {
            const a = d.store.aside(account);
            return send(res, 404, a ? { error: "set-aside", reason: a.reason, at: a.at } : { error: "none" });
          }
          return send(res, 200, { ladder: s.hash, firstSeq: s.ladder.firstSeq.toString(), depth: s.ladder.depth });
        }
        const claimed = parseKey(header(req, "x-ringside-owner") ?? "");
        const named = parseKey(header(req, "x-ringside-watchtower") ?? "");
        const r = claimed ? checkDelete(account, parseIssued(header(req, "x-ringside-issued")), header(req, "x-ringside-signature"), d, claimed, clientIp(req), named) : refuse(401, "signature");
        if (!r.ok) return send(res, r.status, { error: r.error });
        // The signer's own upload of this account is waiting on the chain read: the answer waits too, so a 204 means the delete is durable.
        const hold = !r.deleted && claimed ? heldDelete(d, account, claimed, parseIssued(header(req, "x-ringside-issued"))) : undefined;
        if (hold) {
          const v = await awaitVerdict(hold, d.config.deleteHoldMs ?? DEFAULT_DELETE_HOLD_MS);
          if (v === "error") return send(res, 503, { error: "retry" }, { "retry-after": "5" });
        }
        return send(res, 204);
      }
      return send(res, 404, { error: "route" });
    })().catch(() => {
      if (!res.headersSent) send(res, 500, { error: "internal" });
      else res.end();
    }).finally(() => {
      // Deletes older than any fresh message are forgotten now and then.
      if (d.now() - lastPrune >= PRUNE_EVERY_SECS) {
        lastPrune = d.now();
        try { d.store.pruneDeleted(lastPrune, MESSAGE_MAX_AGE_SECS + MESSAGE_MAX_SKEW_SECS); } catch { /* pruning never fails a request */ }
      }
    });
  };
}
