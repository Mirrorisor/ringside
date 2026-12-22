/**
 * Watchtower ladders: the wire format, the canonical range grid and the messages an owner signs (docs/watchtower.md).
 *
 * A ladder is a set of ready-made refresh proofs for one position: one proof per (seq, range) for `depth` consecutive seqs and
 * every range of the grid around an anchor mark. It holds proofs and public values only. Nothing here ever sees the position's
 * secret, side or size, and nothing here may be given them: the builder proves on the owner's device and passes only proofs in.
 */
import { PublicKey } from "@solana/web3.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { rangeAround, rangeOnGrid } from "./math.js";
import type { ProofBytes } from "./program.js";

export const LADDER_MAGIC = "RSWL";
/** 2: BLS12-381 proofs (192 bytes each). Version 1 held 256-byte proofs the program no longer takes. */
export const LADDER_VERSION = 2;
/** Phase 1: proofs bind the account's own `seq` (`refresh_delegated`, no program change). */
export const LADDER_KIND_SEQ = 0;
/** Phase 2 (reserved): proofs bind a ladder epoch (`refresh_ladder`). This version refuses it. */
export const LADDER_KIND_EPOCH = 1;

export type LadderCluster = "devnet" | "mainnet" | "localnet";
const CLUSTERS: readonly LadderCluster[] = ["devnet", "mainnet", "localnet"];

/** The only bands a ladder may cover (decision 2): +/-10%, 20% or 30% of the anchor. Fewer buckets tell the watchtower less. */
export const BAND_BUCKETS_BPS = [1000, 2000, 3000] as const;
export type BandBps = (typeof BAND_BUCKETS_BPS)[number];

/**
 * Decision 3 sets the depth at 10. The limits are what the builder makes and no more, since every proof costs the watchtower a check and a
 * place on disk: 10 seqs, and 48 ranges (the narrowest listed width, 15%, at the widest band).
 */
export const DEFAULT_DEPTH = 10;
export const MAX_DEPTH = DEFAULT_DEPTH;
export const MAX_RANGES = 48;
/** a (48) || b (96) || c (48): the compressed BLS12-381 points `encodeProof` makes and the program verifies. */
const A_BYTES = 48, B_BYTES = 96, C_BYTES = 48;
export const PROOF_BYTES = A_BYTES + B_BYTES + C_BYTES;
export const HEADER_BYTES = 272;
export const MAX_LADDER_BYTES = HEADER_BYTES + MAX_DEPTH * MAX_RANGES * PROOF_BYTES;

/** Phase 1 seqs stay below 2^63; the program's own counter never gets near it, and phase 2 tags its epochs from 2^63 up. */
export const SEQ_TAG = 1n << 63n;
const PRICE_LIMIT = 1n << 96n;
const INDEX_LIMIT = 1n << 80n;
/** The smallest range width (bps) whose grid step is at least 1 bps. */
export const MIN_WIDTH_BPS = 12;

export interface Ladder {
  version: number;
  kind: number;
  cluster: LadderCluster;
  programId: PublicKey;
  market: PublicKey;
  /** The position account (ZkAccount PDA). */
  account: PublicKey;
  owner: PublicKey;
  /** The watchtower key the owner named with `set_refresher`. */
  watchtower: PublicKey;
  /** The position's commitment, as on chain. */
  commitment: Uint8Array;
  /** The position's snapshotted `params_version` (the proofs bind it). */
  paramsVersion: number;
  /** Range half-width in bps: one of the position's `range_widths_bps`. */
  widthBps: number;
  /** Relative spacing between neighbouring range centres, in bps of the lower centre. At most `maxStepBps(widthBps)`. */
  stepBps: number;
  bandBps: BandBps;
  /** Number of consecutive seqs covered, from `firstSeq`. */
  depth: number;
  firstSeq: bigint;
  /** The mark (Q64) the grid is centred on. */
  anchor: bigint;
  /** The funding index every proof was made at (public input `Inow`, instruction argument `i_proof`). */
  iProof: bigint;
  /** The `Fmax` every proof was made with: the position's headroom plus refresh slack at the market's maximum rate when built. */
  fmax: bigint;
  /** `proofs[s][r]`: the proof for seq `firstSeq + s` and range `r` of `ladderRanges(...)`, lowest centre first. */
  proofs: ProofBytes[][];
}

/** A ladder without its proofs: what the watchtower keeps in memory. */
export type LadderHeader = Omit<Ladder, "proofs">;

export class LadderError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "LadderError";
  }
}
const fail = (code: string, message: string): never => {
  throw new LadderError(code, message);
};

/**
 * The widest grid step for a range width: 90% of the program's limit. `range_on_grid` accepts a range whose centre is within
 * (hi - lo) / 40, about `widthBps / 20` of the centre, from the mark; centres `widthBps / 10` apart would leave no room at all, so the
 * grid keeps a tenth of the tolerance for rounding and for the mark moving between the pick and the landing.
 */
export function maxStepBps(widthBps: number): number {
  return Math.floor((widthBps * 9) / 100);
}

/** The step the builder uses unless told otherwise. */
export const defaultStepBps = maxStepBps;

/**
 * The canonical centres of a ladder, lowest first: `anchor`, then `c * (1e4 + step) / 1e4` (floor) upward and `c * 1e4 / (1e4 + step)`
 * (floor) downward, each side up to and including the first centre at or beyond the band edge `anchor * (1e4 +/- band) / 1e4` (floor).
 * The same three numbers always give the same list, so a ladder carries no list of its own and every range is a fixed public function
 * of the anchor. Returns [] when the inputs are outside the format's limits, the grid would exceed `MAX_RANGES`, or any range would
 * fail the program's `range_on_grid` at its own centre (a price too small to step finely).
 */
export function ladderCentres(anchor: bigint, widthBps: number, stepBps: number, bandBps: number): bigint[] {
  if (!validGrid(anchor, widthBps, stepBps, bandBps)) return [];
  const s = BigInt(stepBps), b = BigInt(bandBps);
  const top = (anchor * (10_000n + b)) / 10_000n;
  const bottom = (anchor * (10_000n - b)) / 10_000n;
  const up: bigint[] = [];
  for (let c = anchor; c < top;) {
    const next = (c * (10_000n + s)) / 10_000n;
    if (next <= c) return [];
    c = next;
    up.push(c);
    if (up.length > MAX_RANGES) return [];
  }
  const down: bigint[] = [];
  for (let c = anchor; c > bottom;) {
    c = (c * 10_000n) / (10_000n + s);
    if (c < 1n) return [];
    down.push(c);
    if (down.length > MAX_RANGES) return [];
  }
  const all = [...down.reverse(), anchor, ...up];
  if (all.length > MAX_RANGES) return [];
  // Each range must be one the program accepts with the mark at its own centre (this also refuses prices too small to grid).
  for (const c of all) {
    const { lo, hi } = rangeAround(c, widthBps);
    if (!rangeOnGrid([widthBps], lo, hi, c)) return [];
  }
  return all;
}

/** The ranges of a ladder, lowest first: `rangeAround(centre, widthBps)` for each canonical centre (the program's own grid shape). */
export function ladderRanges(anchor: bigint, widthBps: number, stepBps: number, bandBps: number): { lo: bigint; hi: bigint }[] {
  return ladderCentres(anchor, widthBps, stepBps, bandBps).map((c) => rangeAround(c, widthBps));
}

function validGrid(anchor: bigint, widthBps: number, stepBps: number, bandBps: number): boolean {
  return (
    Number.isInteger(widthBps) && widthBps >= MIN_WIDTH_BPS && widthBps < 10_000 &&
    Number.isInteger(stepBps) && stepBps >= 1 && stepBps <= maxStepBps(widthBps) &&
    (BAND_BUCKETS_BPS as readonly number[]).includes(bandBps) &&
    anchor >= 1n && anchor < PRICE_LIMIT
  );
}

// ---- binary format (little-endian integers, docs/watchtower.md "Ladder file") ----

function putUint(view: DataView, off: number, v: bigint, bytes: number): void {
  for (let i = 0; i < bytes; i++) view.setUint8(off + i, Number((v >> BigInt(8 * i)) & 0xffn));
}
function getUint(view: DataView, off: number, bytes: number): bigint {
  let v = 0n;
  for (let i = bytes - 1; i >= 0; i--) v = (v << 8n) | BigInt(view.getUint8(off + i));
  return v;
}

/** Bytes of a whole ladder of `depth` seqs over `ranges` ranges. */
export const ladderBytes = (depth: number, ranges: number): number => HEADER_BYTES + depth * ranges * PROOF_BYTES;

/** Encodes a ladder. Throws `LadderError` if it breaks any rule `decodeLadder` checks, so nothing malformed is ever uploaded. */
export function encodeLadder(l: Ladder): Uint8Array {
  const ranges = checkLadder(l);
  const out = new Uint8Array(ladderBytes(l.depth, ranges));
  const view = new DataView(out.buffer);
  out.set(new TextEncoder().encode(LADDER_MAGIC), 0);
  view.setUint8(4, l.version);
  view.setUint8(5, l.kind);
  view.setUint8(6, CLUSTERS.indexOf(l.cluster));
  out.set(l.programId.toBytes(), 8);
  out.set(l.market.toBytes(), 40);
  out.set(l.account.toBytes(), 72);
  out.set(l.owner.toBytes(), 104);
  out.set(l.watchtower.toBytes(), 136);
  out.set(l.commitment, 168);
  view.setUint32(200, l.paramsVersion, true);
  view.setUint16(204, l.widthBps, true);
  view.setUint16(206, l.stepBps, true);
  view.setUint16(208, l.bandBps, true);
  view.setUint16(210, l.depth, true);
  view.setUint16(212, ranges, true);
  putUint(view, 216, l.firstSeq, 8);
  putUint(view, 224, l.anchor, 16);
  putUint(view, 240, l.iProof, 16);
  putUint(view, 256, l.fmax, 16);
  let o = HEADER_BYTES;
  for (const row of l.proofs) for (const p of row) {
    out.set(p.a, o); out.set(p.b, o + A_BYTES); out.set(p.c, o + A_BYTES + B_BYTES);
    o += PROOF_BYTES;
  }
  return out;
}

/** Decodes and checks a ladder's shape. It does not check anything on chain or verify a proof: the watchtower does both (docs/watchtower.md). */
export function decodeLadder(bytes: Uint8Array): Ladder {
  if (bytes.length < HEADER_BYTES) fail("short", "ladder is shorter than its header");
  if (bytes.length > MAX_LADDER_BYTES) fail("too-large", `ladder is over ${MAX_LADDER_BYTES} bytes`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (new TextDecoder().decode(bytes.subarray(0, 4)) !== LADDER_MAGIC) fail("magic", "not a watchtower ladder");
  const version = view.getUint8(4);
  if (version !== LADDER_VERSION) fail("version", `ladder version ${version} is not supported`);
  const kind = view.getUint8(5);
  if (kind !== LADDER_KIND_SEQ) fail("kind", `ladder kind ${kind} is not supported`);
  const cluster = CLUSTERS[view.getUint8(6)];
  if (cluster === undefined) fail("cluster", "unknown cluster");
  if (view.getUint8(7) !== 0 || view.getUint16(214, true) !== 0) fail("reserved", "reserved bytes must be zero");
  const key = (off: number) => new PublicKey(bytes.slice(off, off + 32));
  const depth = view.getUint16(210, true);
  const rangeCount = view.getUint16(212, true);
  const l: Ladder = {
    version, kind, cluster: cluster!,
    programId: key(8), market: key(40), account: key(72), owner: key(104), watchtower: key(136),
    commitment: bytes.slice(168, 200),
    paramsVersion: view.getUint32(200, true),
    widthBps: view.getUint16(204, true),
    stepBps: view.getUint16(206, true),
    bandBps: view.getUint16(208, true) as BandBps,
    depth,
    firstSeq: getUint(view, 216, 8),
    anchor: getUint(view, 224, 16),
    iProof: getUint(view, 240, 16),
    fmax: getUint(view, 256, 16),
    proofs: [],
  };
  if (depth < 1 || depth > MAX_DEPTH) fail("depth", `depth must be 1 to ${MAX_DEPTH}`);
  if (rangeCount < 1 || rangeCount > MAX_RANGES) fail("ranges", `range count must be 1 to ${MAX_RANGES}`);
  if (bytes.length !== ladderBytes(depth, rangeCount)) fail("length", "length does not match depth x ranges");
  if (ladderCentres(l.anchor, l.widthBps, l.stepBps, l.bandBps).length === 0) fail("grid", "width, step, band or anchor outside the format's limits");
  if (ladderCentres(l.anchor, l.widthBps, l.stepBps, l.bandBps).length !== rangeCount) fail("ranges", "range count does not match the grid");
  let o = HEADER_BYTES;
  for (let s = 0; s < depth; s++) {
    const row: ProofBytes[] = [];
    for (let r = 0; r < rangeCount; r++) {
      row.push({ a: bytes.slice(o, o + A_BYTES), b: bytes.slice(o + A_BYTES, o + A_BYTES + B_BYTES), c: bytes.slice(o + A_BYTES + B_BYTES, o + PROOF_BYTES) });
      o += PROOF_BYTES;
    }
    l.proofs.push(row);
  }
  if (checkLadder(l) !== rangeCount) fail("ranges", "range count does not match the grid");
  return l;
}

/** Every rule but the byte layout; returns the grid's range count. */
function checkLadder(l: Ladder): number {
  if (l.version !== LADDER_VERSION) fail("version", `ladder version ${l.version} is not supported`);
  if (l.kind !== LADDER_KIND_SEQ) fail("kind", `ladder kind ${l.kind} is not supported`);
  if (!CLUSTERS.includes(l.cluster)) fail("cluster", "unknown cluster");
  if (l.commitment.length !== 32) fail("commitment", "commitment must be 32 bytes");
  if (!Number.isInteger(l.paramsVersion) || l.paramsVersion < 0 || l.paramsVersion > 0xffff_ffff) fail("params-version", "params version out of range");
  if (!Number.isInteger(l.depth) || l.depth < 1 || l.depth > MAX_DEPTH) fail("depth", `depth must be 1 to ${MAX_DEPTH}`);
  if (l.firstSeq < 0n || l.firstSeq + BigInt(l.depth) > SEQ_TAG) fail("seq", "seqs must stay below 2^63");
  if (l.iProof < 0n || l.iProof >= INDEX_LIMIT) fail("index", "funding index must be below 2^80");
  if (l.fmax < 0n || l.fmax >= INDEX_LIMIT) fail("fmax", "Fmax must be below 2^80");
  if (!validGrid(l.anchor, l.widthBps, l.stepBps, l.bandBps)) fail("grid", "width, step, band or anchor outside the format's limits");
  const ranges = ladderCentres(l.anchor, l.widthBps, l.stepBps, l.bandBps).length;
  if (ranges === 0) fail("grid", `the grid would need more than ${MAX_RANGES} ranges`);
  if (l.proofs.length !== l.depth || l.proofs.some((row) => row.length !== ranges)) fail("proofs", "proofs must be depth x ranges");
  for (const row of l.proofs) for (const p of row) {
    if (p.a.length !== A_BYTES || p.b.length !== B_BYTES || p.c.length !== C_BYTES) fail("proof", "a proof must be 48 + 96 + 48 bytes");
  }
  return ranges;
}

/** Lower-case hex SHA-256 of the encoded ladder: what the owner signs and the watchtower stores it under. */
export function ladderHash(encoded: Uint8Array): string {
  return Array.from(sha256(encoded), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The proof for the account's current `seq` and range index, or undefined when the seq is outside the ladder. */
export function proofFor(l: Ladder, seq: bigint, range: number): ProofBytes | undefined {
  const s = seq - l.firstSeq;
  if (s < 0n || s >= BigInt(l.depth)) return undefined;
  return l.proofs[Number(s)]?.[range];
}

// ---- messages the owner's wallet signs (docs/watchtower.md "Upload and delete") ----

/** How long a signed upload or delete stays acceptable, and how far ahead of the watchtower's clock it may be. */
export const MESSAGE_MAX_AGE_SECS = 600;
export const MESSAGE_MAX_SKEW_SECS = 60;

const pct = (bps: number) => `${bps / 100}%`;

/**
 * The text an owner signs to hand a ladder to the watchtower. It never matches the sign-in text in keys.ts, whose signature is the
 * owner's key material: the first line differs, and a test keeps it that way.
 */
export function uploadMessage(l: Ladder, hash: string, issuedSecs: number): Uint8Array {
  return new TextEncoder().encode(
    "Ringside watchtower: keep this position fresh\n" +
      `cluster: ${l.cluster}\n` +
      `program: ${l.programId.toBase58()}\n` +
      `watchtower: ${l.watchtower.toBase58()}\n` +
      `position: ${l.account.toBase58()}\n` +
      `ladder: ${hash}\n` +
      `refreshes: ${l.depth} from seq ${l.firstSeq}\n` +
      `band: +/-${pct(l.bandBps)}\n` +
      `issued: ${issuedSecs}\n` +
      "This lets the watchtower move this position's range using proofs you made. It cannot close, settle or move funds. " +
      "Only sign it on a Ringside page.",
  );
}

/** The text an owner signs to have the watchtower drop a position's ladder. `clear_refresher` on chain is enough on its own. */
export function deleteMessage(p: { cluster: LadderCluster; programId: PublicKey; watchtower: PublicKey; account: PublicKey }, issuedSecs: number): Uint8Array {
  return new TextEncoder().encode(
    "Ringside watchtower: stop keeping this position fresh\n" +
      `cluster: ${p.cluster}\n` +
      `program: ${p.programId.toBase58()}\n` +
      `watchtower: ${p.watchtower.toBase58()}\n` +
      `position: ${p.account.toBase58()}\n` +
      `issued: ${issuedSecs}\n` +
      "Only sign it on a Ringside page.",
  );
}

/** The text an owner signs to read their own position's lines of the watchtower log (exact times). */
export function logReadMessage(p: { cluster: LadderCluster; programId: PublicKey; watchtower: PublicKey; account: PublicKey }, issuedSecs: number): Uint8Array {
  return new TextEncoder().encode(
    "Ringside watchtower: show me this position's log lines\n" +
      `cluster: ${p.cluster}\n` +
      `program: ${p.programId.toBase58()}\n` +
      `watchtower: ${p.watchtower.toBase58()}\n` +
      `position: ${p.account.toBase58()}\n` +
      `issued: ${issuedSecs}\n` +
      "Only sign it on a Ringside page.",
  );
}

/** Whether a signed message's `issued` time is acceptable now (both in unix seconds). */
export function messageFresh(issuedSecs: number, nowSecs: number): boolean {
  return Number.isSafeInteger(issuedSecs) && issuedSecs <= nowSecs + MESSAGE_MAX_SKEW_SECS && nowSecs - issuedSecs <= MESSAGE_MAX_AGE_SECS;
}

/** Bytes the upload API accepts in one body: the largest valid ladder. */
export const MAX_UPLOAD_BYTES = MAX_LADDER_BYTES;
