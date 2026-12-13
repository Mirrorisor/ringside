/**
 * Ladder builder (docs/watchtower.md sections 4 to 7, W PR1): on the trader's own device, picks the band and proves every
 * (seq, range) of a refresh ladder, then signs and uploads it. Runs in the page or in node: no node-only imports, and the prover is
 * injected (`prove` in prove.ts with the refresh wasm and zkey, ideally inside a worker) so the position's secrets never leave the device.
 */
import { PublicKey } from "@solana/web3.js";
import { refreshWitness, type Position, type Witness } from "./inputs.js";
import {
  BAND_BUCKETS_BPS, DEFAULT_DEPTH, LADDER_KIND_SEQ, LADDER_VERSION, MAX_DEPTH, encodeLadder, ladderHash, ladderRanges, maxStepBps, uploadMessage,
  type BandBps, type Ladder, type LadderCluster,
} from "./ladder.js";
import type { ProofBytes } from "./program.js";
import { projectedIndex, refreshFmax, type WatchAccount, type WatchMarket } from "./watchtower.js";

const F = 10n ** 12n; // FUNDING_SCALE
const BPS = 10_000n;
const TWO_96 = 1n << 96n;
const TWO_80 = 1n << 80n;

/** The refresh circuit's health inequality at one mark (refresh.circom `HealthAt`, zk/spec/math.mjs `healthyAt`). side 0 = long. */
export function healthyAt(p: { side: bigint; N: bigint; C: bigint; E: bigint; m: bigint; dI: bigint; Fmax: bigint; maintBps: bigint }): boolean {
  const sgn = p.side === 0n ? 1n : -1n;
  const lhs = (p.C * F - p.N * (p.dI + p.Fmax)) * p.E * BPS + sgn * p.N * (p.m - p.E) * BPS * F;
  return lhs >= p.N * p.m * p.maintBps * F;
}

/** Everything the refresh circuit checks for one range, without proving: bit widths, lo <= hi, and health at both ends. */
export function refreshProvable(p: { side: bigint; N: bigint; C: bigint; E: bigint; lo: bigint; hi: bigint; dI: bigint; Fmax: bigint; maintBps: bigint }): boolean {
  if (p.N < 1n || p.E < 1n || p.lo < 1n || p.lo > p.hi || p.hi >= TWO_96 || p.E >= TWO_96) return false;
  if (p.dI < 0n || p.dI >= TWO_80 || p.Fmax < 0n || p.Fmax >= TWO_80) return false;
  return healthyAt({ ...p, m: p.lo }) && healthyAt({ ...p, m: p.hi });
}

/** What the builder needs about the position: its secrets (from keys.ts) and the on-chain values the proofs bind. */
export interface BuildPosition extends Omit<Position, "seq" | "paramsVersion"> {
  /** Entry price (Q64), the account's `entry_q64`. */
  E: bigint;
  /** The account's `funding_snapshot`. */
  Isnap: bigint;
}

export interface BuildChain {
  cluster: LadderCluster;
  programId: PublicKey;
  market: WatchMarket;
  account: WatchAccount & { maintBps: number };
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

/**
 * Section 5: the widest band bucket in which every range of the grid is provable, or undefined when none is (the position is too close
 * to liquidation to cover). Provability does not depend on seq, so one check per bucket covers every row.
 */
export function chooseBand(pos: BuildPosition, chain: BuildChain, now: number, widthBps = currentWidth(chain.account)): BandChoice | undefined {
  const anchor = chain.market.mark;
  if (anchor === undefined || anchor <= 0n) return undefined;
  if (!chain.account.rangeWidthsBps.includes(widthBps)) return undefined;
  const stepBps = maxStepBps(widthBps);
  const iProof = projectedIndex(chain.market, now);
  const fmax = refreshFmax(chain.market, chain.account);
  const dI = iProof - pos.Isnap;
  for (const bandBps of [...BAND_BUCKETS_BPS].sort((a, b) => b - a)) {
    let ranges: { lo: bigint; hi: bigint }[];
    try { ranges = ladderRanges(anchor, widthBps, stepBps, bandBps); } catch { continue; }
    const ok = ranges.every((r) => refreshProvable({
      side: BigInt(pos.side), N: pos.N, C: pos.C, E: pos.E, lo: r.lo, hi: r.hi, dI, Fmax: fmax, maintBps: BigInt(chain.account.maintBps),
    }));
    if (ok) return { widthBps, stepBps, bandBps, anchor, iProof, fmax, ranges };
  }
  return undefined;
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
  onProgress?: (p: BuildProgress) => void;
  signal?: AbortSignal;
}

export class BuildError extends Error {
  constructor(readonly code: "band" | "depth" | "aborted" | "status", message: string) { super(message); }
}

/** Builds a whole ladder for the account's current seq onward. Throws `BuildError("band")` when no bucket is provable. */
export async function buildLadder(pos: BuildPosition, chain: BuildChain, o: BuildOptions): Promise<Ladder> {
  const depth = o.depth ?? DEFAULT_DEPTH;
  if (!Number.isInteger(depth) || depth < 1 || depth > MAX_DEPTH) throw new BuildError("depth", `depth must be 1 to ${MAX_DEPTH}`);
  if (chain.account.status !== "Open") throw new BuildError("status", "only an open position can be covered");
  const band = chooseBand(pos, chain, o.now, o.widthBps);
  if (!band) throw new BuildError("band", "too close to liquidation to cover: no band is provable");
  const a = chain.account;
  const total = depth * band.ranges.length;
  let done = 0;
  const proofs: ProofBytes[][] = [];
  for (let s = 0; s < depth; s++) {
    const row: ProofBytes[] = [];
    for (const r of band.ranges) {
      if (o.signal?.aborted) throw new BuildError("aborted", "stopped");
      const w = await refreshWitness({
        posSecret: pos.posSecret, salt: pos.salt, side: pos.side, N: pos.N, C: pos.C, account: a.address, owner: a.owner,
        seq: a.seq + BigInt(s), paramsVersion: BigInt(a.paramsVersion),
        E: pos.E, Isnap: pos.Isnap, Inow: band.iProof, Fmax: band.fmax, lo: r.lo, hi: r.hi, maintBps: BigInt(a.maintBps),
      });
      const p = await o.prove(w);
      row.push({ a: p.a, b: p.b, c: p.c });
      o.onProgress?.({ done: ++done, total });
    }
    proofs.push(row);
  }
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
