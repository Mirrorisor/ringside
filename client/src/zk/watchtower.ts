/**
 * The watchtower planner (docs/watchtower.md section 9): public chain views plus stored ladders in, actions out. Pure, so every rule is
 * tested without a chain; the scan loop (W PR4) reads the views, sends the refreshes and turns drops and alerts into messages.
 *
 * It only ever plans `refresh_delegated` with a proof the owner made. It never plans a forfeit, an observation, a close or anything
 * that touches funds, and it holds no position secret: a ladder is proofs and public values only.
 */
import type { PublicKey } from "@solana/web3.js";
import { ladderRanges, proofFor, type Ladder, type LadderHeader } from "./ladder.js";
import { rangeOnGrid } from "./math.js";
import { proofOutdated, type ProofId } from "./proofid.js";
import type { ProofBytes } from "./program.js";
import { needsRefresh } from "./refresh.js";
import type { ZkStatus } from "./keeper.js";

/** The public market fields the planner needs. `mark` is the mark the program would use now, or undefined when none is usable (stale, missing Pyth feed). */
export interface WatchMarket {
  address: PublicKey;
  mark?: bigint;
  ratePerHour: bigint;
  maxRatePerHour: bigint;
  fundingIndex: bigint;
  /** Unix seconds of the last on-chain accrual. */
  lastFundingTs: number;
  /** The market's price accounts for the instruction's remaining accounts (`priceAccounts` in keeper.ts). */
  priceAccounts?: PublicKey[];
}

/** The public account fields the planner needs. */
export interface WatchAccount {
  address: PublicKey;
  owner: PublicKey;
  market: PublicKey;
  status: ZkStatus;
  /** The proof version and key fingerprint the position was opened under. */
  proofVersion?: number;
  keysFingerprint?: ArrayLike<number>;
  /** The slot the account was created in: an address used again after a close is another account. */
  createdSlot?: bigint;
  seq: bigint;
  commitment: Uint8Array;
  paramsVersion: number;
  rangeWidthsBps: readonly number[];
  lo: bigint;
  hi: bigint;
  /** Unix seconds. */
  rangeExpiry: number;
  /** Slot the out-of-range clock started; 0 = not started. */
  outOfRangeSince: number;
  rangeLifetimeSecs: number;
  refreshSlackSecs: number;
}

/** The position's `ZkRefresher` entry, or null when there is none. */
export interface WatchEntry {
  refresher: PublicKey;
  commitment: Uint8Array;
  /** The creation slot of the account the delegate was set for. */
  accountCreatedSlot: bigint;
}

export interface Watched {
  /** The creation slot of the account the ladder was stored for; undefined when it was not recorded. */
  life?: bigint;
  ladder: LadderHeader & { proofs?: Ladder["proofs"] };
  /** Reads one proof where the ladder is held without them (the store). */
  proofAt?: (seq: bigint, range: number) => ProofBytes | undefined;
  /** `ladderHash` of the stored bytes. */
  hash: string;
  /** Undefined when the account does not exist (closed and reclaimed). */
  account?: WatchAccount;
  entry: WatchEntry | null;
  /** Undefined when the market could not be read this pass. */
  market?: WatchMarket;
}

export type DropReason =
  | "gone" // the account no longer exists
  | "closed" // not Open and not PendingClose: closed, forfeited, settled
  | "outdated" // opened under other proofs than the program accepts: the program refuses every refresh of it
  | "owner" // the account's owner or market differs from the ladder's
  | "commitment" // the position's commitment or creation slot differs (a new position under the same account)
  | "params" // the position's params_version differs from the ladder's
  | "entry" // the refresher entry is gone, names another key, or holds another commitment
  | "width" // the ladder's width is not one of the position's
  | "funding" // the funding index moved past the proofs' slack: no proof can land again
  | "fmax"; // the market's maximum rate changed, so the proofs' Fmax no longer matches

export type AlertReason =
  | "exhausted" // every row of the ladder is used
  | "ahead" // a refresh is due but the ladder starts at a later seq than the account's
  | "outOfBand"; // a refresh is due but no range of the ladder fits the mark

export type SkipReason = "pendingClose" | "notDue" | "noMark" | "backoff" | "market" | "error";

export interface RefreshAction {
  kind: "refresh";
  account: PublicKey;
  market: PublicKey;
  hash: string;
  /** The watchtower key the position delegated to: it signs this refresh. */
  refresher: PublicKey;
  seq: bigint;
  range: number;
  lo: bigint;
  hi: bigint;
  iProof: bigint;
  proof: ProofBytes;
  remaining?: PublicKey[];
  /** Lower is sooner: 0 when the out-of-range clock has started, otherwise the seconds left on the range. */
  urgency: number;
}
export interface DropAction { kind: "drop"; account: PublicKey; hash: string; reason: DropReason }
export interface AlertAction { kind: "alert"; account: PublicKey; hash: string; reason: AlertReason }
export interface SkipAction { kind: "skip"; account: PublicKey; hash: string; reason: SkipReason }
export type WatchAction = RefreshAction | DropAction | AlertAction | SkipAction;

export interface WatchPlanInput {
  /** This watchtower's signing key: an entry must name it. */
  watchtower: PublicKey;
  /** The key pool, when the watchtower signs with several keys: an entry must name the ladder's key and the key must be in the pool. */
  pool?: { has(k: PublicKey): boolean };
  /** The proof version and key fingerprint the program accepts (`proofOfIdl`). Unset: nothing is judged outdated. */
  proof?: ProofId;
  /** Unix seconds (chain clock). */
  now: number;
  watched: readonly Watched[];
  /** Accounts in backoff after a failed send (`RefreshBackoff.blocked`). */
  blocked?: (account: PublicKey, now: number) => boolean;
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** `fmax_for` in state.rs: the funding headroom `max_rate_per_hour` allows over `secs`. */
export function fmaxFor(maxRatePerHour: bigint, secs: number): bigint {
  return (maxRatePerHour * BigInt(Math.max(0, Math.trunc(secs)))) / 3600n;
}

/** The Fmax a refresh of this position binds on chain now: its lifetime's headroom plus the refresh slack, at the market's current max rate. */
export function refreshFmax(m: Pick<WatchMarket, "maxRatePerHour">, a: Pick<WatchAccount, "rangeLifetimeSecs" | "refreshSlackSecs">): bigint {
  return fmaxFor(m.maxRatePerHour, a.rangeLifetimeSecs) + fmaxFor(m.maxRatePerHour, a.refreshSlackSecs);
}

/** The funding index the program would reach if it accrued now (`accrue_funding`: rate capped at the max rate, per hour). */
export function projectedIndex(m: Pick<WatchMarket, "ratePerHour" | "maxRatePerHour" | "fundingIndex" | "lastFundingTs">, now: number): bigint {
  const rate = m.ratePerHour < m.maxRatePerHour ? m.ratePerHour : m.maxRatePerHour;
  const dt = now - m.lastFundingTs;
  if (rate <= 0n || dt <= 0) return m.fundingIndex;
  return m.fundingIndex + (rate * BigInt(Math.trunc(dt))) / 3600n;
}

/** Whether a proof made at `iProof` can still land: the program's `i_proof <= index && index - i_proof <= slack`. */
export function indexInSlack(iProof: bigint, index: bigint, slack: bigint): boolean {
  return iProof <= index && index - iProof <= slack;
}

/**
 * The range of the ladder to send for `mark`: among ranges the program accepts at this mark, the one whose centre is nearest it.
 * Returns -1 when none fits (the mark has left the band).
 */
export function pickRange(l: Pick<Ladder, "anchor" | "widthBps" | "stepBps" | "bandBps">, mark: bigint): number {
  const ranges = ladderRanges(l.anchor, l.widthBps, l.stepBps, l.bandBps);
  let best = -1;
  let bestOff = 0n;
  ranges.forEach((r, i) => {
    if (!rangeOnGrid([l.widthBps], r.lo, r.hi, mark)) return;
    const twice = r.lo + r.hi - 2n * mark;
    const off = twice < 0n ? -twice : twice;
    if (best < 0 || off < bestOff) {
      best = i;
      bestOff = off;
    }
  });
  return best;
}

/** One ladder's decision for this pass. */
export function planOne(w: Watched, watchtower: PublicKey, now: number, blocked?: WatchPlanInput["blocked"], pool?: WatchPlanInput["pool"], accepted?: ProofId): WatchAction {
  const l = w.ladder;
  const base = { account: l.account, hash: w.hash };
  const a = w.account;
  const drop = (reason: DropReason): DropAction => ({ kind: "drop", ...base, reason });

  // 1. Ladders that can never be used again.
  if (!a) return drop("gone");
  if (a.status !== "Open" && a.status !== "PendingClose") return drop("closed");
  if (proofOutdated(a, accepted)) return drop("outdated");
  if (!a.owner.equals(l.owner) || !a.market.equals(l.market)) return drop("owner");
  if (!sameBytes(a.commitment, l.commitment) || (w.life !== undefined && a.createdSlot !== w.life)) return drop("commitment");
  if (a.paramsVersion !== l.paramsVersion) return drop("params");
  const ours = pool ? pool.has(l.watchtower) : l.watchtower.equals(watchtower);
  if (!ours || !w.entry || !w.entry.refresher.equals(l.watchtower) || !sameBytes(w.entry.commitment, a.commitment) || w.entry.accountCreatedSlot !== a.createdSlot) return drop("entry");
  if (!a.rangeWidthsBps.includes(l.widthBps)) return drop("width");

  // 2. A pending close cannot be refreshed (do_refresh requires Open); the keeper fills it.
  if (a.status === "PendingClose") return { kind: "skip", ...base, reason: "pendingClose" };

  // 3. Market-wide changes that kill every proof: checked before "due" so the trader hears early.
  const m = w.market;
  if (!m) return { kind: "skip", ...base, reason: "market" };
  if (refreshFmax(m, a) !== l.fmax) return drop("fmax");
  const slack = fmaxFor(m.maxRatePerHour, a.refreshSlackSecs);
  if (!indexInSlack(l.iProof, projectedIndex(m, now), slack)) return drop("funding");

  // 4. Every row used: the owner's own refreshes or ours moved seq past the ladder.
  if (a.seq >= l.firstSeq + BigInt(l.depth)) return { kind: "alert", ...base, reason: "exhausted" };

  // 5. Only when the page's own rule says so.
  if (m.mark === undefined || m.mark <= 0n) return { kind: "skip", ...base, reason: "noMark" };
  const due = needsRefresh({ mark: m.mark, lo: a.lo, hi: a.hi, rangeExpiry: a.rangeExpiry, now, outOfRangeSince: BigInt(a.outOfRangeSince) });
  if (!due) return { kind: "skip", ...base, reason: "notDue" };

  // 6. The row for the account's seq, and the range that fits the mark.
  const range = pickRange(l, m.mark);
  if (range < 0) return { kind: "alert", ...base, reason: "outOfBand" };
  if (a.seq < l.firstSeq) return { kind: "alert", ...base, reason: "ahead" };
  // Read from disk when the action is sent, not for every due position of a pass.
  let read: ProofBytes | undefined;
  const seq = a.seq;
  const proofNow = (): ProofBytes => {
    read ??= w.proofAt ? w.proofAt(seq, range) : l.proofs && proofFor(l as Ladder, seq, range);
    if (!read) throw new Error("the proof could not be read from the stored ladder");
    return read;
  };

  // 7. Back off after failed sends; a BadRange just means the mark moved, and the next pass picks again.
  if (blocked?.(l.account, now)) return { kind: "skip", ...base, reason: "backoff" };
  const { lo, hi } = ladderRanges(l.anchor, l.widthBps, l.stepBps, l.bandBps)[range];
  return {
    kind: "refresh", ...base, refresher: l.watchtower, market: l.market, seq: a.seq, range, lo, hi, iProof: l.iProof,
    get proof() { return proofNow(); },
    remaining: m.priceAccounts, urgency: a.outOfRangeSince !== 0 ? 0 : Math.max(0, a.rangeExpiry - now),
  };
}

/**
 * Plans one pass: one action per stored ladder, refreshes first, most urgent first (out-of-range clock started, then soonest expiry).
 * Drops and alerts come every pass while their cause holds; the loop sends each to the trader once per ladder hash and reason.
 */
export function planWatch(p: WatchPlanInput): WatchAction[] {
  const actions = p.watched.map((w): WatchAction => {
    // One ladder that cannot be planned is left out of this pass, and only that one.
    try {
      return planOne(w, p.watchtower, p.now, p.blocked, p.pool, p.proof);
    } catch {
      return { kind: "skip", account: w.ladder.account, hash: w.hash, reason: "error" };
    }
  });
  const order = (x: WatchAction): number => (x.kind === "refresh" ? 0 : x.kind === "drop" ? 1 : x.kind === "alert" ? 2 : 3);
  return actions.sort((x, y) => order(x) - order(y) || (x.kind === "refresh" && y.kind === "refresh" ? x.urgency - y.urgency : 0));
}

/** Seconds to wait after the 1st, 2nd and 3rd-or-later failed send for an account. */
export const BACKOFF_SECS = [5, 15, 30] as const;

/** Per-account backoff after failed sends. A success clears it. */
export class RefreshBackoff {
  private readonly state = new Map<string, { failures: number; until: number }>();
  private readonly waiting = new Map<string, number>();

  /** A send that was not confirmed in time: no backoff, since the next read says whether it landed, but several in a row are reported. */
  noConfirmation(account: PublicKey): void {
    const k = account.toBase58();
    this.waiting.set(k, (this.waiting.get(k) ?? 0) + 1);
  }

  unconfirmed(account: PublicKey): number {
    return this.waiting.get(account.toBase58()) ?? 0;
  }

  failed(account: PublicKey, now: number): void {
    const k = account.toBase58();
    const failures = (this.state.get(k)?.failures ?? 0) + 1;
    this.state.set(k, { failures, until: now + BACKOFF_SECS[Math.min(failures, BACKOFF_SECS.length) - 1] });
  }

  succeeded(account: PublicKey): void {
    this.state.delete(account.toBase58());
    this.waiting.delete(account.toBase58());
  }

  failures(account: PublicKey): number {
    return this.state.get(account.toBase58())?.failures ?? 0;
  }

  readonly blocked = (account: PublicKey, now: number): boolean => {
    const s = this.state.get(account.toBase58());
    return s !== undefined && now < s.until;
  };
}
