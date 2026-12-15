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
import { PublicKey } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  LADDER_VERSION, LadderError, MAX_UPLOAD_BYTES, decodeLadder, deleteMessage, ladderHash, ladderRanges, messageFresh, uploadMessage,
  type Ladder, type LadderCluster,
} from "./ladder.js";
import type { LadderStore, StoredLadder } from "./watchtower-store.js";
import type { KeyPool } from "./watchtower-keys.js";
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
}

/** Reads one position, its refresher entry and its market. Throws only when the RPC fails (answered 503). */
export interface UploadChain {
  load(account: PublicKey, market: PublicKey): Promise<ChainState>;
}

export interface ApiConfig {
  cluster: LadderCluster;
  programId: PublicKey;
  watchtower: PublicKey;
  /** Several signing keys with a cap each (attack review). Without it, `watchtower` is the only key. */
  pool?: KeyPool;
  /** Positions one owner may have covered at once (decision: 20 on devnet). */
  maxPerOwner?: number;
  /** Positions covered in total (2,000 on devnet). */
  maxTotal?: number;
}

export interface ApiDeps {
  config: ApiConfig;
  store: LadderStore;
  chain: UploadChain;
  verify: RefreshVerifier;
  /** Unix seconds. */
  now: () => number;
  /** The public refresh log (GET /v1/log). */
  refreshLog?: RefreshLog;
  /** Paid plans (agents plan, A PR7): with this set, every upload spends `perUpload` credits. Without it uploads are free. */
  credits?: { verifier: CreditSpender; perUpload: number };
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

export type Refusal = { ok: false; status: number; error: string };
export type UploadResult = { ok: true; stored: StoredLadder; replaced: boolean } | Refusal;

const refuse = (status: number, error: string): Refusal => ({ ok: false, status, error });
const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** True when `signatureB64` is `signer`'s ed25519 signature over `message`. Never throws. */
export function signedBy(signer: PublicKey, message: Uint8Array, signatureB64: string | undefined): boolean {
  if (!signatureB64 || signatureB64.length > 100) return false;
  try {
    const sig = Uint8Array.from(Buffer.from(signatureB64, "base64"));
    return sig.length === 64 && ed25519.verify(sig, message, signer.toBytes());
  } catch {
    return false;
  }
}

/** Parses `x-ringside-issued`: a whole number of unix seconds, or NaN. */
export function parseIssued(v: string | undefined): number {
  return v !== undefined && /^[0-9]{1,12}$/.test(v) ? Number(v) : NaN;
}

/** Every upload check of docs/watchtower.md section 8, in its order. Stores the ladder only when all pass. */
export async function checkUpload(bytes: Uint8Array, issued: number, signatureB64: string | undefined, d: ApiDeps, credit?: string): Promise<UploadResult> {
  const cfg = d.config;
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
  // 4. Caps. A new ladder for a position already covered replaces the old one and does not count again.
  const existing = d.store.get(l.account);
  if (existing && !existing.ladder.owner.equals(l.owner)) return refuse(409, "owner");
  const sameKey = existing?.ladder.watchtower.equals(l.watchtower) ?? false;
  if (cfg.pool && !sameKey && d.store.countByKey(l.watchtower) >= cfg.pool.maxPerKey) return refuse(429, "key-cap");
  if (!existing) {
    if (d.store.countByOwner(l.owner) >= (cfg.maxPerOwner ?? DEFAULT_MAX_PER_OWNER)) return refuse(429, "cap");
    if (d.store.size() >= (cfg.maxTotal ?? DEFAULT_MAX_TOTAL)) return refuse(429, "cap");
  }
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
  if (!s.entry || !s.entry.refresher.equals(l.watchtower) || !sameBytes(s.entry.commitment, a.commitment)) return refuse(409, "entry");
  if (!a.rangeWidthsBps.includes(l.widthBps)) return refuse(409, "width");
  // The row for the account's seq must be in the ladder: not used up, and not starting at a seq the account has not reached.
  if (a.seq < l.firstSeq || a.seq >= l.firstSeq + BigInt(l.depth)) return refuse(409, "seq");
  const m = s.market;
  if (!m) return refuse(503, "chain");
  if (!indexInSlack(l.iProof, projectedIndex(m, d.now()), fmaxFor(m.maxRatePerHour, a.refreshSlackSecs))) return refuse(409, "index");
  if (l.fmax !== refreshFmax(m, a)) return refuse(409, "fmax");
  // 10. Every proof, with public inputs from the chain, the header and the grid. One bad proof refuses the whole ladder.
  const ranges = ladderRanges(l.anchor, l.widthBps, l.stepBps, l.bandBps);
  for (let row = 0; row < l.depth; row++) {
    for (let r = 0; r < ranges.length; r++) {
      const ok = await d.verify(l.proofs[row][r], {
        commitment: a.commitment, c: a.collateral, e: a.entryQ64, iSnap: a.fundingSnapshot, iNow: l.iProof, fmax: l.fmax,
        lo: ranges[r].lo, hi: ranges[r].hi, maintBps: a.maintBps, account: l.account, owner: l.owner,
        seq: l.firstSeq + BigInt(row), paramsVersion: l.paramsVersion,
      });
      if (!ok) return refuse(422, "proof");
    }
  }
  // 11. Payment, last, so a ladder that would be refused costs nothing. The credits say a plan was paid for, not who paid.
  if (d.credits) {
    const unpaid = await spendCredits(d.credits.verifier, credit, d.credits.perUpload);
    if (unpaid) return unpaid;
  }
  const stored = d.store.put(bytes);
  d.refreshLog?.add(existing ? "replace" : "upload", l.account, l.watchtower);
  return { ok: true, stored, replaced: existing !== undefined };
}

/**
 * Drops a position's ladder on its owner's signed request. Answers ok when nothing was stored, so the API does not say which
 * positions it covers; `clear_refresher` on chain is enough on its own.
 */
export function checkDelete(account: PublicKey, issued: number, signatureB64: string | undefined, d: ApiDeps): { ok: true; deleted: boolean } | Refusal {
  const existing = d.store.get(account);
  if (!existing) return { ok: true, deleted: false };
  if (!messageFresh(issued, d.now())) return refuse(401, "stale");
  const msg = deleteMessage({ cluster: d.config.cluster, programId: d.config.programId, watchtower: existing.ladder.watchtower, account }, issued);
  if (!signedBy(existing.ladder.owner, msg, signatureB64)) return refuse(401, "signature");
  const deleted = d.store.delete(account);
  if (deleted) d.refreshLog?.add("delete", account, existing.ladder.watchtower);
  return { ok: true, deleted };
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
        return send(res, 200, d.refreshLog.page(since, limit, account));
      }
      if (req.method === "POST" && url === "/v1/ladder") {
        if (serial.pending > MAX_QUEUED_UPLOADS) return send(res, 503, { error: "busy" });
        const body = await readBody(req);
        if (body === null) return send(res, 413, { error: "too-large" });
        const r = await serial.run(() => checkUpload(body, parseIssued(header(req, "x-ringside-issued")), header(req, "x-ringside-signature"), d, header(req, "ringside-credit")));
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
        const r = checkDelete(account, parseIssued(header(req, "x-ringside-issued")), header(req, "x-ringside-signature"), d);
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
