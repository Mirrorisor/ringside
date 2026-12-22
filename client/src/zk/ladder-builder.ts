/**
 * Ladder builder (docs/watchtower.md sections 4 to 7, W PR1): on the trader's own device, picks the band and proves every
 * (seq, range) of a refresh ladder, then signs and uploads it. Runs in the page or in node: no node-only imports, and the prover is
 * injected (`prove` in prove.ts with the refresh wasm and zkey, ideally inside a worker) so the position's secrets never leave the device.
 */
import { PublicKey } from "@solana/web3.js";
import { commitment } from "./commit.js";
import { refreshWitness, type Position, type Witness } from "./inputs.js";
import { positionOpening, type OpeningKeys } from "./opening.js";
import { proofOutdated, type ProofId } from "./proofid.js";
import {
  BAND_BUCKETS_BPS, DEFAULT_DEPTH, LADDER_KIND_SEQ, LADDER_VERSION, MAX_DEPTH, encodeLadder, ladderHash, ladderRanges, maxStepBps, uploadMessage,
  type BandBps, type Ladder, type LadderCluster,
} from "./ladder.js";
import type { ProofBytes } from "./program.js";
import { projectedIndex, refreshFmax, type WatchAccount, type WatchMarket } from "./watchtower.js";

import { coverBand, refreshProvable } from "./ladder-cover.js";

export { coverBand, healthyAt, refreshProvable } from "./ladder-cover.js";

const BPS = 10_000n;

/**
 * What the builder needs about the position: the sign-in's keys, the side and size, and the on-chain values the proofs bind. The position
 * secret and salt are worked out from the keys and the memo of the account as it was just read (opening.ts), never passed in.
 */
export interface BuildPosition extends Omit<Position, "seq" | "paramsVersion" | "posSecret" | "salt"> {
  keys: OpeningKeys;
  /** Entry price (Q64), the account's `entry_q64`. */
  E: bigint;
  /** The account's `funding_snapshot`. */
  Isnap: bigint;
}

export interface BuildChain {
  cluster: LadderCluster;
  programId: PublicKey;
  market: WatchMarket;
  /** Read just before building. */
  account: WatchAccount & { maintBps: number; memo: Uint8Array };
  /** The proof version and key fingerprint the program accepts (`proofOfIdl`). */
  proof: ProofId | undefined;
  /** The key the owner named with `set_refresher`. */
  watchtower: PublicKey;
}

export interface BandChoice {
  widthBps: number;
  stepBps: number;
  bandBps: BandBps;
  anchor: bigint;
  iProof: bigint;
  fmax: bigint;
  ranges: { lo: bigint; hi: bigint }[];
}

/** Where the owner's device keeps each position's first bucket. */
export interface BucketMemory {
  get(position: string): BandBps | undefined;
  set(position: string, bandBps: BandBps): void;
}

/** A `BucketMemory` over `localStorage` or anything like it. */
export function storedBuckets(storage: { getItem(k: string): string | null; setItem(k: string, v: string): void }): BucketMemory {
  const name = (position: string) => `ringside.watchtower.bucket.${position}`;
  return {
    // Storage may be switched off or full: an unread bucket is asked about, an unwritten one does not cost the ladder just proved.
    get: (position) => {
      let v = 0;
      try { v = Number(storage.getItem(name(position))); } catch { /* unknown */ }
      return (BAND_BUCKETS_BPS as readonly number[]).includes(v) ? (v as BandBps) : undefined;
    },
    set: (position, bandBps) => {
      try { storage.setItem(name(position), String(bandBps)); } catch { /* unknown next time */ }
    },
  };
}

const hexOf = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/**
 * Section 5: the widest band bucket in which every range of the grid is provable, or undefined when none is (the position is too close
 * to liquidation to cover). Provability does not depend on seq, so one check per bucket covers every row.
 */
export function chooseBand(pos: BuildPosition, chain: BuildChain, now: number, widthBps = currentWidth(chain.account), fixed?: BandBps): BandChoice | undefined {
  const anchor = chain.market.mark;
  if (anchor === undefined || anchor <= 0n) return undefined;
  if (!chain.account.rangeWidthsBps.includes(widthBps)) return undefined;
  const stepBps = maxStepBps(widthBps);
  const iProof = projectedIndex(chain.market, now);
  const fmax = refreshFmax(chain.market, chain.account);
  const health = { side: BigInt(pos.side), N: pos.N, C: pos.C, E: pos.E, dI: iProof - pos.Isnap, Fmax: fmax, maintBps: BigInt(chain.account.maintBps) };
  let bandBps = fixed;
  if (bandBps === undefined) bandBps = coverBand({ ...health, anchor, widthBps });
  else {
    const all = ladderRanges(anchor, widthBps, stepBps, bandBps);
    if (!all.length || !all.every((r) => refreshProvable({ ...health, lo: r.lo, hi: r.hi }))) return undefined;
  }
  if (bandBps === undefined) return undefined;
  return { widthBps, stepBps, bandBps, anchor, iProof, fmax, ranges: ladderRanges(anchor, widthBps, stepBps, bandBps) };
}

/** The width of the account's current range: the listed width whose half-width matches (hi - lo) / (hi + lo) best. */
function currentWidth(a: Pick<WatchAccount, "lo" | "hi" | "rangeWidthsBps">): number {
  if (a.hi + a.lo === 0n) return a.rangeWidthsBps[0];
  const est = Number(((a.hi - a.lo) * BPS) / (a.hi + a.lo));
  return [...a.rangeWidthsBps].sort((x, y) => Math.abs(x - est) - Math.abs(y - est))[0];
}

export interface BuildProgress { done: number; total: number }

export interface BuildOptions {
  /** Proves one refresh witness; prove.ts `prove("refresh", w, files)` returns more than needed, and only a, b and c are kept. */
  prove: (w: Witness) => Promise<ProofBytes>;
  /** Consecutive seqs to cover, from the account's current seq (default 10, the decided depth). */
  depth?: number;
  widthBps?: number;
  now: number;
  /** The first bucket of each position, kept on this device. */
  buckets?: BucketMemory;
  /** The owner's own earlier ladder for this position, kept on their side. Never one the watchtower hands back. */
  previous?: Pick<Ladder, "account" | "commitment" | "bandBps">;
  /** Asked when no first bucket is known here, before anything is proved: true to take this ladder's bucket as the first. */
  confirmUnknownBucket?: (warning: string) => boolean | Promise<boolean>;
  onProgress?: (p: BuildProgress) => void;
  signal?: AbortSignal;
}

export class BuildError extends Error {
  constructor(readonly code: "band" | "depth" | "aborted" | "status" | "outdated" | "opening" | "bucket" | "bucket-unknown", message: string) { super(message); }
}

/** Builds a whole ladder for the account's current seq onward. Throws `BuildError("band")` when no bucket is provable. */
export async function buildLadder(pos: BuildPosition, chain: BuildChain, o: BuildOptions): Promise<Ladder> {
  const depth = o.depth ?? DEFAULT_DEPTH;
  if (!Number.isInteger(depth) || depth < 1 || depth > MAX_DEPTH) throw new BuildError("depth", `depth must be 1 to ${MAX_DEPTH}`);
  if (chain.account.status !== "Open") throw new BuildError("status", "only an open position can be covered");
  if (proofOutdated(chain.account, chain.proof)) throw new BuildError("outdated", "opened under other proofs than the program accepts: it can only be refunded");
  const a = chain.account;
  // A position keeps its first ladder's bucket: ladders with different buckets would tell the watchtower the side and size (section 5).
  const position = `${a.address.toBase58()}:${hexOf(a.commitment)}`;
  const own = o.previous && o.previous.account.equals(a.address) && hexOf(o.previous.commitment) === hexOf(a.commitment) ? o.previous.bandBps : undefined;
  const first = o.buckets?.get(position) ?? own;
  const band = chooseBand(pos, chain, o.now, o.widthBps, first);
  if (!band && first !== undefined) {
    throw new BuildError("bucket", `this position's first ladder covered ±${first / 100}% and it cannot be covered that far now. No ladder was built: a different band would tell the watchtower about the position. Refresh it yourself, lower its leverage or close it.`);
  }
  if (!band) throw new BuildError("band", "too close to liquidation to cover: no band is provable");
  if (first === undefined) {
    const warning = `No first ladder is known on this device for this position. If it had one with a band other than ±${band.bandBps / 100}%, uploading this one tells the watchtower about your side and size. Continue only if this is the first ladder, or pass the earlier one.`;
    if (!(await o.confirmUnknownBucket?.(warning))) throw new BuildError("bucket-unknown", warning);
  }
  const { posSecret, salt } = await positionOpening(pos.keys, a.address, a.memo);
  // A wrong opening would fail only after every proof had been made and uploaded.
  const want = (await commitment(posSecret, BigInt(pos.side), pos.N, salt)).toString(16).padStart(64, "0");
  if (want !== Array.from(a.commitment, (x) => x.toString(16).padStart(2, "0")).join("")) {
    throw new BuildError("opening", "these keys, side and size do not open the position on chain");
  }
  const total = depth * band.ranges.length;
  let done = 0;
  const proofs: ProofBytes[][] = [];
  for (let s = 0; s < depth; s++) {
    const row: ProofBytes[] = [];
    for (const r of band.ranges) {
      if (o.signal?.aborted) throw new BuildError("aborted", "stopped");
      const w = await refreshWitness({
        posSecret, salt, side: pos.side, N: pos.N, C: pos.C, account: a.address, owner: a.owner,
        seq: a.seq + BigInt(s), paramsVersion: BigInt(a.paramsVersion),
        E: pos.E, Isnap: pos.Isnap, Inow: band.iProof, Fmax: band.fmax, lo: r.lo, hi: r.hi, maintBps: BigInt(a.maintBps),
      });
      const p = await o.prove(w);
      row.push({ a: p.a, b: p.b, c: p.c });
      o.onProgress?.({ done: ++done, total });
    }
    proofs.push(row);
  }
  try { o.buckets?.set(position, band.bandBps); } catch { /* the ladder is made; next time it asks */ }
  return {
    version: LADDER_VERSION, kind: LADDER_KIND_SEQ, cluster: chain.cluster, programId: chain.programId, market: chain.market.address,
    account: a.address, owner: a.owner, watchtower: chain.watchtower, commitment: Uint8Array.from(a.commitment), paramsVersion: a.paramsVersion,
    widthBps: band.widthBps, stepBps: band.stepBps, bandBps: band.bandBps, depth, firstSeq: a.seq, anchor: band.anchor,
    iProof: band.iProof, fmax: band.fmax, proofs,
  };
}

const b64 = (u: Uint8Array): string => {
  let s = "";
  for (const x of u) s += String.fromCharCode(x);
  return btoa(s);
};

/** The bytes and headers of an upload: the owner signs `uploadMessage` (wallet `signMessage`, ed25519). */
export async function signedUpload(l: Ladder, sign: (message: Uint8Array) => Promise<Uint8Array>, issuedSecs: number) {
  const bytes = encodeLadder(l);
  const hash = ladderHash(bytes);
  const signature = await sign(uploadMessage(l, hash, issuedSecs));
  return { bytes, hash, headers: { "content-type": "application/octet-stream", "x-ringside-issued": String(issuedSecs), "x-ringside-signature": b64(signature) } };
}

/** POSTs a signed ladder to `{base}/v1/ladder`. Resolves with the API's answer; `ok` is true for 200 (replaced) and 201 (new). */
export async function uploadLadder(base: string, up: Awaited<ReturnType<typeof signedUpload>>, fetchImpl: typeof fetch = fetch): Promise<{ ok: boolean; status: number; error?: string }> {
  const res = await fetchImpl(`${base.replace(/\/+$/, "")}/v1/ladder`, { method: "POST", headers: up.headers, body: up.bytes as BodyInit });
  let error: string | undefined;
  try { error = (await res.json())?.error; } catch { /* no body */ }
  return { ok: res.status === 200 || res.status === 201, status: res.status, ...(error ? { error } : {}) };
}
