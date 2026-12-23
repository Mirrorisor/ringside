/**
 * OC-07 / ZKP-06 / ZKP-05: the fill price of a pending open, and in-range evidence for a running grace clock, as the program decides them.
 * Anyone can fill a pending open (the keeper, the owner's page), and the outcome does not depend on who does or when: the fill price is the
 * first price after the request (Authority: the first mark-ring entry posted after the request slot; Pyth: the unique update of the feed
 * with prev_publish_time <= T_req < publish_time). This module mirrors those rules so a filler only sends what the program will accept,
 * and finds the Pyth update to post (Hermes keeps the history; the receiver verifies it on chain).
 */
import { PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { pythQ64, PYTH_MAX_CONF_BPS } from "./pythmark.js";

/** Entries in the market extension's mark ring (program: MARK_RING_LEN). */
export const MARK_RING_LEN = 64;
/** A Pyth fill price published more than this long after T_req refunds instead (program: PYTH_TARGET_MAX_SECS). */
export const PYTH_TARGET_MAX_SECS = 60;
/** Slots past the open window after which the market authority may refund a pending open it cannot fill (program: STUCK_OPEN_SLOTS). */
export const STUCK_OPEN_SLOTS = 216_000;
/** The page fills its owner's own pending open itself this many slots after the earliest fill slot, if nobody has (about 12 s). */
export const SELF_FILL_AFTER_SLOTS = 30;

export interface MarkEntry { slot: number; q64: bigint }
/** The public fields of a market's `ZkMarketExt`. `marks` is the raw ring: entry i lives at marks[i % 64]. */
export interface ExtView { initSlot: number; markSeq: number; marks: MarkEntry[]; insLent: bigint; sweepAmount: bigint; sweepEta: number }

const num = (v: unknown): number => Number(typeof v === "object" && v !== null ? (v as { toString(): string }).toString() : v);
const big = (v: unknown): bigint => BigInt(typeof v === "object" && v !== null ? (v as { toString(): string }).toString() : (v as number | string));

/** Anchor-decoded `ZkMarketExt` -> view. */
export function extView(raw: any): ExtView {
  return {
    initSlot: num(raw.initSlot), markSeq: num(raw.markSeq), insLent: big(raw.insLent), sweepAmount: big(raw.sweepAmount), sweepEta: num(raw.sweepEta),
    marks: (raw.marks as any[]).map((e) => ({ slot: num(e.slot), q64: big(e.q64) })),
  };
}

/** The ring's entries, oldest first, and whether it has wrapped (lost entries). */
export function ringEntries(ext: ExtView): { entries: MarkEntry[]; wrapped: boolean } {
  const first = ext.markSeq - Math.min(ext.markSeq, MARK_RING_LEN);
  const entries: MarkEntry[] = [];
  for (let i = first; i < ext.markSeq; i++) entries.push(ext.marks[i % MARK_RING_LEN]);
  return { entries, wrapped: ext.markSeq > MARK_RING_LEN };
}

export type OpenTarget = { kind: "price"; q64: bigint; slot: number } | { kind: "refund" } | { kind: "wait" } | { kind: "wrapped" };

/** Last slot of a request's open window: request_slot + fill_delay_slots + open_window_slots. */
export const windowEnd = (requestSlot: number, m: { fillDelaySlots: number; openWindowSlots: number }): number => requestSlot + m.fillDelaySlots + m.openWindowSlots;

/**
 * Authority markets (program: authority_open_target): the first ring entry posted after `requestSlot`. In the window it opens there; after the
 * window, or with no entry by then, the request is refunded in full; a request older than the ring refunds (legacy); a ring that wrapped past
 * the request cannot show the price ("wrapped": only the authority's resolve_stuck_open ends it). "wait": nothing posted yet, inside the window.
 */
export function authorityTarget(ext: ExtView, requestSlot: number, windowEndSlot: number, slot: number): OpenTarget {
  if (requestSlot < ext.initSlot) return { kind: "refund" };
  const { entries, wrapped } = ringEntries(ext);
  if (wrapped && entries[0].slot > requestSlot) return { kind: "wrapped" };
  const e = entries.find((x) => x.slot > requestSlot);
  if (e) return e.slot <= windowEndSlot ? { kind: "price", q64: e.q64, slot: e.slot } : { kind: "refund" };
  return slot > windowEndSlot ? { kind: "refund" } : { kind: "wait" };
}

/** T_req (program: request_time): the later of P0 (the publish time the request read, held in close_mark_q64 while pending) and closed_ts. */
/**
 * Authority markets (program: authority_close_target): the close price of a pending close is the first ring entry posted after the close
 * request slot. "price": that entry. "wait": nothing posted after the request yet. "current": the ring cannot show it (the request predates
 * the extension, or the ring wrapped past it), and the program falls back to the current-mark rule.
 */
export function authorityCloseTarget(ext: ExtView, requestSlot: number): { kind: "price"; q64: bigint; slot: number } | { kind: "wait" } | { kind: "current" } {
  if (requestSlot < ext.initSlot) return { kind: "current" };
  const { entries, wrapped } = ringEntries(ext);
  if (wrapped && entries[0].slot > requestSlot) return { kind: "current" };
  const e = entries.find((x) => x.slot > requestSlot);
  return e ? { kind: "price", q64: e.q64, slot: e.slot } : { kind: "wait" };
}

/** Bit 127 of `close_mark_q64` on a pending close the program itself requested (the late path): the program's `LATE_CLOSE_FLAG`. */
export const LATE_CLOSE_FLAG = 1n << 127n;
export const closeRequestedByProgram = (a: { closeMarkQ64?: bigint }): boolean => ((a.closeMarkQ64 ?? 0n) & LATE_CLOSE_FLAG) !== 0n;
/** The program's `close_forfeit_relief` for a PendingClose: the grace clock started after the request, and the request was in time. */
export const closeReliefApplies = (a: { outOfRangeSince: number; requestSlot: number; closedTs: number; rangeExpiry: number }): boolean =>
  a.outOfRangeSince > a.requestSlot && a.closedTs <= a.rangeExpiry;

export const requestTime = (a: { closeMarkQ64?: bigint; closedTs: number }): number => Math.max(Number((a.closeMarkQ64 ?? 0n) & (LATE_CLOSE_FLAG - 1n)), a.closedTs);

/** The fields of a running grace clock (ZKP-05). `oorSinceSrc` is close_index while Open or PendingClose (0: a clock started before it was recorded). */
export interface GraceClock { outOfRangeSince: number; oorSinceSrc: number; lo: bigint; hi: bigint; rangeExpiry: number }

/** Program: ring_grace_verdict. "inRange": a mark posted since the clock started was inside the range. */
export function ringGraceVerdict(ext: ExtView, a: GraceClock): "allOut" | "inRange" | "notCovered" {
  const { entries, wrapped } = ringEntries(ext);
  if (a.outOfRangeSince < ext.initSlot || (wrapped && entries[0].slot > a.outOfRangeSince)) return "notCovered";
  if (a.oorSinceSrc > a.rangeExpiry) return "allOut";
  return entries.some((e) => e.slot >= a.outOfRangeSince && a.lo <= e.q64 && e.q64 <= a.hi) ? "inRange" : "allOut";
}

/** Authority markets: observe_in_range would reset this running clock. */
export const authorityInRangeSince = (ext: ExtView, a: GraceClock): boolean =>
  a.outOfRangeSince !== 0 && a.oorSinceSrc !== 0 && ringGraceVerdict(ext, a) === "inRange";

// ---- Pyth --------------------------------------------------------------------------------------------------------------------------

/** One parsed Pyth update. */
export interface PythUpdateInfo { publishTime: number; prevPublishTime: number; price: bigint; conf: bigint; expo: number }

/** Program: the update is the request's fill price. */
export const isPythTarget = (u: PythUpdateInfo, tReq: number): boolean => u.prevPublishTime <= tReq && tReq < u.publishTime;

/** Program: usable_q64 (positive, confidence at most 2% of the price). */
export function pythUsableQ64(u: PythUpdateInfo): bigint | null {
  if (u.price <= 0n || u.conf * 10_000n > u.price * PYTH_MAX_CONF_BPS) return null;
  return pythQ64(u.price, u.expo);
}

/**
 * The subset of @pythnetwork/hermes-client this module uses. `parsed[0].id` must be the feed id the reply is for: the keeper's client
 * (pythpush.ts `hermesHistory`) rebuilds `parsed` from the signed binary, so what is checked here is what gets posted.
 */
export interface HermesHistory {
  getPriceUpdatesAtTimestamp(publishTime: number, ids: string[], options?: { encoding?: "base64" | "hex"; parsed?: boolean }): Promise<{
    binary: { data: string[] };
    parsed?: { id?: string; price: { price: string; conf: string; expo: number; publish_time: number }; metadata: { prev_publish_time?: number | null } }[] | null;
  }>;
}

/** A Hermes update: the bytes to post, and what they say. */
export interface HermesUpdate { binary: string; info: PythUpdateInfo }

const hexOf = (h: string): string => h.toLowerCase().replace(/^0x/, "");

/** Hermes failed or answered with something unusable (another feed, no binary): not evidence of anything. */
export class HermesError extends Error {}

/** One Hermes query: the first update published at or after `ts`. Throws HermesError on any failure or a reply for another feed. */
async function updateAt(hermes: HermesHistory, feedHex: string, ts: number): Promise<HermesUpdate> {
  let r;
  try { r = await hermes.getPriceUpdatesAtTimestamp(ts, [feedHex], { encoding: "base64", parsed: true }); }
  catch (e) { throw new HermesError(e instanceof Error ? e.message : String(e)); }
  const p = r.parsed?.[0];
  const binary = r.binary?.data?.[0];
  if (!p || !binary) throw new HermesError("Hermes reply without an update");
  if (p.id === undefined || hexOf(p.id) !== hexOf(feedHex)) throw new HermesError("Hermes reply for another feed");
  return { binary, info: { publishTime: p.price.publish_time, prevPublishTime: p.metadata?.prev_publish_time ?? Number.MAX_SAFE_INTEGER, price: BigInt(p.price.price), conf: BigInt(p.price.conf), expo: p.price.expo } };
}

/** Retry and backoff for Hermes queries. `sleep` is injectable for tests. */
export interface HermesRetry { tries?: number; baseMs?: number; sleep?: (ms: number) => Promise<void> }
const defaultSleep = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));

async function updateWithRetry(hermes: HermesHistory, feedHex: string, ts: number, o: HermesRetry = {}): Promise<HermesUpdate> {
  const tries = o.tries ?? 3;
  for (let i = 0; ; i++) {
    try { return await updateAt(hermes, feedHex, ts); }
    catch (e) {
      if (i + 1 >= tries) throw e;
      await (o.sleep ?? defaultSleep)((o.baseMs ?? 250) * 2 ** i);
    }
  }
}

/**
 * "update": the fill price. "wait": Hermes has nothing published after T_req yet. "unavailable": Hermes answered, but never with the update
 * that follows T_req (its history does not have it): only then may the authority's resolve_stuck_open end the request. "error": Hermes could
 * not be asked; nothing can be concluded and the request is left to a later pass.
 */
export type PythTarget = { kind: "update"; update: HermesUpdate } | { kind: "wait" } | { kind: "unavailable" } | { kind: "error" };

/**
 * The request's fill-price update from Hermes: asks for the update at T_req + 1 and CHECKS prev_publish_time <= T_req < publish_time. A reply
 * that fails the check is never returned (posting it would only fail with NotFillTarget).
 */
export async function pythTarget(hermes: HermesHistory, feedHex: string, tReq: number, retries = 3, o: HermesRetry = {}): Promise<PythTarget> {
  let answered = false;
  for (let i = 0; i < retries; i++) {
    let u: HermesUpdate;
    try { u = await updateAt(hermes, feedHex, tReq + 1); }
    catch {
      if (i + 1 < retries) await (o.sleep ?? defaultSleep)((o.baseMs ?? 250) * 2 ** i);
      continue;
    }
    answered = true;
    if (isPythTarget(u.info, tReq)) return { kind: "update", update: u };
    if (u.info.publishTime <= tReq) return { kind: "wait" };
  }
  return answered ? { kind: "unavailable" } : { kind: "error" };
}

/** Seconds behind the chain's time that a defender scan stops at: Hermes may not have the newest second yet. */
export const HERMES_LAG_SECS = 5;

/**
 * The result of a ZKP-05 evidence scan. `complete`: every update published in [from, until] was looked at and none was in range (only then
 * may a keeper forfeit the position itself). `next`: where the next scan resumes; after a Hermes failure it is the timestamp that failed,
 * so no second is ever skipped.
 */
export interface EvidenceScan { update: HermesUpdate | null; next: number; complete: boolean; failed: boolean }

/**
 * ZKP-05 defender: the first update published in (oorSinceSrc, min(until, rangeExpiry)] whose price is usable and inside [lo, hi]. Hermes
 * returns the first update at or after the asked time, so the scan steps from one update to the next and sees all of them.
 */
export async function pythInRangeEvidence(
  hermes: HermesHistory, feedHex: string, a: GraceClock, from: number, until: number, opts: { maxQueries?: number } & HermesRetry = {},
): Promise<EvidenceScan> {
  let ts = Math.max(from, a.oorSinceSrc + 1);
  const last = Math.min(until, a.rangeExpiry);
  for (let q = 0; ts <= last && q < (opts.maxQueries ?? 30); q++) {
    let u: HermesUpdate;
    try { u = await updateWithRetry(hermes, feedHex, ts, opts); }
    catch { return { update: null, next: ts, complete: false, failed: true }; }
    if (u.info.publishTime > last) return { update: null, next: last + 1, complete: true, failed: false };
    if (u.info.publishTime > a.oorSinceSrc) {
      const q64 = pythUsableQ64(u.info);
      if (q64 !== null && a.lo <= q64 && q64 <= a.hi) return { update: u, next: u.info.publishTime + 1, complete: false, failed: false };
    }
    ts = Math.max(ts, u.info.publishTime) + 1;
  }
  return { update: null, next: ts, complete: ts > last, failed: false };
}

/**
 * Posts `update` to a fresh receiver account (Full verification) and runs `consumer(account)` with it in the same bundle; the account is closed
 * afterwards (its rent comes back). The receiver-specific part is injected: pythpush.ts's `historicalPoster` provides it.
 */
export type PostAndRun = (update: HermesUpdate, feedHex: string, consumer: (priceUpdate: PublicKey) => Promise<TransactionInstruction[]>) => Promise<void>;
