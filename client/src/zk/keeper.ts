/**
 * ZK private-perps keeper and devnet mark-bot.
 *
 * PUBLIC DATA ONLY. Everything here works from public `ZkMarket` / `ZkAccount` fields (status, request slot, range edges, expiry,
 * out-of-range clock, snapshotted windows). It never needs, receives or logs a position's side, size, secret or salt, and there is
 * no code path that could: the account's commitment and memo are not even read.
 *
 * What the program requires of a keeper (programs/ringside_zk_perps/src/lib.rs):
 *   fill_open   PendingOpen, slot >= request_slot + fill_delay. The outcome is fixed by the price source's history (OC-07, filltarget.ts): Authority
 *               markets open at the first mark-ring entry after the request (or refund in full); Pyth markets at the unique update with
 *               prev_publish_time <= T_req < publish_time, which the keeper fetches from Hermes and posts. Who fills, and when, changes nothing.
 *   fill_close  PendingClose, slot >= request_slot + fill_delay, fresh price newer than the request.
 *   mark_out_of_range  Open/PendingClose. Starts the clock when out of range (or expired); resets it when back in range; RESTARTS the clock
 *               if the last observation (`oor_price_slot`) is more than max_mark_age_slots older than the current price slot.
 *   forfeit     needs the clock started, grace (the account's OWN `grace_slots`) elapsed, still out of range, AND the last observation within
 *               max_mark_age_slots of the current price slot; otherwise it resets and returns Ok (we would pay for a no-op), so we only plan
 *               it when it would really forfeit.
 *   sweep       Closed after settle_window_secs, Forfeited after claim_window_secs (the account's snapshots), measured from closed_ts, strictly after.
 *   refund_outdated  The ONLY thing done for an account opened under another proof version or other keys (an upgrade retired its proofs; the program refuses
 *               everything else): returns the collateral to its owner. By a keeper at once for PendingOpen, otherwise after the owner's windows.
 */
import { readFileSync } from "node:fs";
import { utils } from "@coral-xyz/anchor";
import { Keypair, PublicKey, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import type { Connection, TransactionInstruction } from "@solana/web3.js";
import { getAccount, getAssociatedTokenAddressSync } from "@solana/spl-token";
import {
  crankFundingIx, fillCloseIx, fillOpenIx, forfeitIx, markOutOfRangeIx, observeInRangeIx, refundOutdatedIx, repayInsuranceIx, resolveStuckOpenIx, setMarkIx, sweepIx,
  vaultPda, marketPda, accountPda, marketExtPda,
} from "./program.js";

import {
  authorityTarget, authorityCloseTarget, authorityInRangeSince, extView, pythInRangeEvidence, pythTarget, pythUsableQ64, requestTime, closeRequestedByProgram, closeReliefApplies, windowEnd, STUCK_OPEN_SLOTS, HERMES_LAG_SECS,
  type EvidenceScan, type ExtView, type GraceClock, type HermesHistory, type HermesUpdate, type PostAndRun,
} from "./filltarget.js";
import type { ZkProgram } from "./program.js";
import { MAX_ACTIONS_PER_TX, batchable, definitelyNotLanded, drainQueue, fitsV1, legacyTxSize, packItems, v1LimitsOf, type KeeperV1 } from "./keeper-batch.js";
import { V1Refused, sendV1 } from "./v1.js";
import { proofOfIdl, proofOutdated, type ProofId } from "./proofid.js";
import { usdToMarkQ64, parseSources, paperUsd, hlMids as fetchHlMids, fetchPaperMarkets, maxDeviationBps } from "./sources.js";
import type { CheckSource, MarketSource, PaperRow } from "./sources.js";
import { pythFeedAccount, readPythMark, pythFresh, feedIdHex, PYTH_FILL_MAX_AGE_SECS, PYTH_MAX_FUTURE_SECS, PYTH_MAX_CONF_BPS } from "./pythmark.js";

/** Reads the keeper's keypair file. A bad file gets a generic message: the parser's own text can quote the file's contents, which are a secret. */
export function loadKeeperKeypair(path: string): Keypair {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch { throw new Error("keeper keypair file is missing or unreadable"); }
  try { return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(text))); } catch { throw new Error("keeper keypair file is not a valid Solana keypair (JSON array of 64 bytes)"); }
}

// ---- public views ---------------------------------------------------------------------------------------------------------------
export type ZkStatus = "PendingOpen" | "Open" | "PendingClose" | "Closed" | "Forfeited" | "Done";

/** The public market fields the keeper uses. Slots and timestamps fit a JS number; prices and rates are bigint. */
export interface ZkMarketView {
  id: number;
  authority?: PublicKey;
  usdcMint: PublicKey;
  priceSource?: { kind: "authority" } | { kind: "perps"; key: PublicKey } | { kind: "pyth"; feedId: Uint8Array; account: PublicKey };
  maxMarkAgeSlots: number;
  fillDelaySlots: number;
  openWindowSlots: number;
  ratePerHour: bigint;
  lastFundingTs: number;
  /** The mark the program would use. For a Pyth market it is read from the market's Pyth feed account (see `withPythMarks`), not the market. */
  markQ64?: bigint;
  markSlot?: number;
  /** Pyth markets only: when the price was published (unix seconds). */
  markTs?: number;
  /** Pyth markets only: whether the feed account could be read ("missing": not there or not Pyth's; "bad": a price the program refuses). */
  pythStatus?: "ok" | "missing" | "bad";
  /** LP capital and the payout reserve (liable_payout_total), for the repay crank. */
  lpCapital?: bigint;
  liablePayoutTotal?: bigint;
  /** Accounts with an unsettled escrow (insurance write-off needs 0). */
  liableAccounts?: number;
}

/** The public account fields the keeper uses (no commitment, no memo). */
export interface ZkAccountView {
  address: PublicKey;
  owner?: PublicKey;
  accountId?: bigint;
  status: ZkStatus;
  requestSlot: number;
  graceSlots: number;
  outOfRangeSince: number;
  oorPriceSlot: number;
  rangeExpiry: number;
  lo: bigint;
  hi: bigint;
  closedTs: number;
  claimWindowSecs: number;
  settleWindowSecs: number;
  /** PendingOpen/PendingClose: P0, the publish time the request read (0 unknown). Other statuses: the close mark. */
  closeMarkQ64?: bigint;
  /** Open/PendingClose: the source time that started the grace clock (ZKP-05; 0 = none or a clock older than the field). */
  closeIndex?: bigint;
  /** Opened under another proof version or other verifying keys than the program's: no proof for it can verify, so it can only be refunded. */
  outdated?: boolean;
  /** The slot the account was created in (`created_slot`): an address used again holds an account with a later one. */
  createdSlot?: number;
}

/**
 * defend: post in-range evidence for a running grace clock (observe_in_range, ZKP-05). repay: the permissionless repay_insurance crank.
 * resolveStuck: the authority's refund of a pending open whose fill price can no longer be shown (opt-in, run as the market authority).
 * refundOutdated: the owner's collateral back from a position of an earlier proof version.
 */
export interface Action { kind: "fillOpen" | "fillClose" | "observe" | "forfeit" | "sweep" | "crank" | "defend" | "repay" | "resolveStuck" | "refundOutdated"; account?: PublicKey }
/**
 * `markTs`: Pyth markets only, the price's publish time; it must pass the program's age check. `ext`: the market's extension (mark ring,
 * lent insurance); without it nothing that needs it is planned. `resolveStuck`: plan resolve_stuck_open (only when run as the market authority).
 * `unusableClose`: pending Pyth closes (`closeKey`) whose one target update the keeper found unusable; a fill_close for one that cannot be
 * reverted is not planned again (the position is observed and forfeited instead).
 */
export interface PlanState { slot: number; now: number; mark: bigint; markSlot: number; markTs?: number; market: ZkMarketView; accounts: ZkAccountView[]; ext?: ExtView; resolveStuck?: boolean; unusableClose?: ReadonlySet<string> }

/** What the program sees when `fill_close` observes the range from the pinned feed account (`fill_mark`: a price no older than a fill takes). */
export interface CloseObservation { fillFresh: boolean; mark: bigint; markSlot: number; slot: number; now: number; maxAge: number }
/**
 * Mirrors `fill_close` on an unusable Pyth target: the close is "held" (stays pending) when the program requested it (late path), when
 * there is no fresh price to observe, or when the observation leaves a ZKP-02 relief in place (the position is out of range or expired and
 * the clock then runs from after the request, and the request was before the expiry). Otherwise it is sent back to Open.
 */
export function closeHeld(a: ZkAccountView, o: CloseObservation): boolean {
  if (closeRequestedByProgram(a)) return true;
  if (!o.fillFresh) return true;
  const out = o.mark < a.lo || o.mark > a.hi || o.now > a.rangeExpiry;
  if (!out) return false; // in range: the observation resets the clock, so no relief
  const starts = a.outOfRangeSince === 0 || Math.max(0, o.markSlot - a.oorPriceSlot) > o.maxAge;
  const since = starts ? Math.max(o.slot, 1) : a.outOfRangeSince;
  return since > a.requestSlot && a.closedTs <= a.rangeExpiry;
}
export const closeKey = (a: ZkAccountView): string => `${a.address.toBase58()}:${a.requestSlot}`;

const clockOf = (a: ZkAccountView): GraceClock => ({ outOfRangeSince: a.outOfRangeSince, oorSinceSrc: Number(a.closeIndex ?? 0n), lo: a.lo, hi: a.hi, rangeExpiry: a.rangeExpiry });

/** Whether someone other than the owner may send `refund_outdated` for this account now (the program's `outdated_refund_opens_after`). */
export function outdatedRefundOpen(a: ZkAccountView, now: number): boolean {
  if (a.status === "Done") return false;
  if (a.status === "PendingOpen") return true;
  if (a.status === "Open") return now > a.rangeExpiry + a.claimWindowSecs;
  if (a.status === "Forfeited") return now > a.closedTs + a.claimWindowSecs;
  return now > a.closedTs + Math.max(a.settleWindowSecs, a.claimWindowSecs);
}

/** Call crank_funding when the market accrues funding and the index is older than this (seconds). */
export const CRANK_AFTER_SECS = 300;

// ---- pure decision logic --------------------------------------------------------------------------------------------------------
/**
 * Decides this pass's actions from public state alone. PURE: no I/O, no clock, no randomness; the same state gives the same plan, and a plan
 * computed from re-read state never repeats an action that already took effect (the status or the clock fields it keys on have changed).
 */
export function planActions(s: PlanState): Action[] {
  const { slot, now, mark, markSlot, markTs, market: m } = s;
  const out: Action[] = [];
  const maxAge = m.maxMarkAgeSlots;
  // The program's `current_mark` errors on a mark older than max_mark_age_slots or from the future, or outside [1, 2^96).
  // A Pyth price must also have been published at most 120 s before the chain's time.
  const markFresh = mark >= 1n && mark < 1n << 96n && slot >= markSlot && slot - markSlot <= maxAge && (markTs === undefined || pythFresh(markTs, now));
  // Fills and forfeits take a Pyth price only up to PYTH_FILL_MAX_AGE_SECS old (the program's fill_mark); observations take it up to 120 s.
  const fillFresh = markFresh && (markTs === undefined || now - markTs <= PYTH_FILL_MAX_AGE_SECS);
  // A fill needs a price observed after the request: a later slot and, for Pyth, published after the request's time (held in closed_ts while pending).
  const newer = (a: ZkAccountView) => markSlot > a.requestSlot && (markTs === undefined || markTs > a.closedTs);

  if (m.ratePerHour > 0n && now - m.lastFundingTs >= CRANK_AFTER_SECS) out.push({ kind: "crank" });
  // Lent insurance is repaid out of LP capital above the reserve whenever there is some, or written off once nothing is liable and the LP
  // has nothing left (the keeper throttles this to hourly after a repay that landed).
  if (s.ext && s.ext.insLent > 0n && m.lpCapital !== undefined && m.liablePayoutTotal !== undefined) {
    const lp = BigInt(m.lpCapital);
    if (lp > m.liablePayoutTotal || (lp === 0n && m.liableAccounts === 0)) out.push({ kind: "repay" });
  }
  const src = m.priceSource?.kind ?? "authority";

  for (const a of s.accounts) {
    if (a.outdated) {
      if (outdatedRefundOpen(a, now)) out.push({ kind: "refundOutdated", account: a.address });
      continue;
    }
    switch (a.status) {
      case "PendingOpen": {
        const earliest = a.requestSlot + m.fillDelaySlots;
        if (slot < earliest) break;
        const end = windowEnd(a.requestSlot, m);
        const stuck = s.resolveStuck === true && slot > end + STUCK_OPEN_SLOTS;
        if (src === "authority") {
          // The first ring entry after the request decides it; a price or a refund can be sent now, by anyone, with the same result.
          if (!s.ext) break;
          const t = authorityTarget(s.ext, a.requestSlot, end, slot);
          if (t.kind === "price" || t.kind === "refund") out.push({ kind: "fillOpen", account: a.address });
          else if (t.kind === "wrapped" && stuck) out.push({ kind: "resolveStuck", account: a.address });
        } else if (src === "pyth") {
          // The fill price exists once the feed has published after T_req (the pinned account shows it), or the source is dead past the stale
          // deadline (the pinned account then refunds). The update itself comes from Hermes at build time.
          // A stuck request is planned as resolveStuck ONLY, never next to a fill: its build fills it when Hermes has the fill price and
          // refunds it only when Hermes' history does not (see build).
          const deadline = earliest + maxAge * 4;
          if (stuck) out.push({ kind: "resolveStuck", account: a.address });
          else if ((markTs !== undefined && markTs > requestTime(a)) || slot >= deadline) out.push({ kind: "fillOpen", account: a.address });
        } else {
          // Launch (PerpsMarket) markets keep the old rule.
          const deadline = earliest + maxAge * 4;
          if ((fillFresh && newer(a)) || slot >= deadline) out.push({ kind: "fillOpen", account: a.address });
        }
        break;
      }
      case "Closed":
      case "Forfeited": {
        const window = a.status === "Forfeited" ? a.claimWindowSecs : a.settleWindowSecs;
        if (now > a.closedTs + window) out.push({ kind: "sweep", account: a.address });
        break;
      }
      case "PendingClose":
      case "Open": {
        // ZKP-05 defender, planned whatever the keeper's own price: a running clock the position was back in range during is reset with that
        // evidence (Authority: from the mark ring; Pyth: from Hermes at build time).
        const running = a.outOfRangeSince !== 0 && (a.closeIndex ?? 0n) !== 0n;
        if (running && src === "authority" && s.ext && authorityInRangeSince(s.ext, clockOf(a))) { out.push({ kind: "defend", account: a.address }); break; }
        const pythDefend = running && src === "pyth";
        // Close fills are deterministic: the close price is the first price after the request, so a close whose price is known is filled
        // even when the current mark has gone stale (Authority: the mark ring; Pyth: the feed published after T_req, posted from Hermes).
        const due = a.status === "PendingClose" && slot >= a.requestSlot + m.fillDelaySlots;
        let holdForfeit = false;
        if (due && src === "authority" && s.ext) {
          const t = authorityCloseTarget(s.ext, a.requestSlot);
          if (t.kind === "price") { out.push({ kind: "fillClose", account: a.address }); break; }
          if (t.kind === "wait") { if (!markFresh) { if (pythDefend) out.push({ kind: "defend", account: a.address }); break; } }
          else if (markFresh && fillFresh && newer(a)) { out.push({ kind: "fillClose", account: a.address }); break; }
        } else if (due && src === "pyth" && ((markTs !== undefined && markTs > requestTime(a)) || (markFresh && fillFresh && newer(a)))) {
          // An unusable target sends an in-range, unexpired close the owner requested back to Open (fill_close reverts it). For any
          // other close (the program's own late-path request, a running ZKP-02 relief clock, out of range, expired, or no fresh price to
          // observe) it stays pending, so such a close is also watched and forfeited as an Open account is, and a fill_close already
          // known to be unable to succeed is not planned again.
          const held = closeHeld(a, { fillFresh, mark, markSlot, slot, now, maxAge });
          const fillUnknown = !(held && s.unusableClose?.has(closeKey(a)));
          if (fillUnknown) out.push({ kind: "fillClose", account: a.address });
          if (!held) break;
          // A held close with a fill still to try is not forfeited yet: a usable target closes it at that price with no penalty, so the
          // forfeit waits until the fill is known to fail (the outcome must not depend on which transaction lands first).
          holdForfeit = fillUnknown;
        }
        if (!markFresh) { if (pythDefend) out.push({ kind: "defend", account: a.address }); break; }
        if (due && src !== "authority" && src !== "pyth" && fillFresh && newer(a)) {
          out.push({ kind: "fillClose", account: a.address });
          break;
        }
        const oor = mark < a.lo || mark > a.hi || now > a.rangeExpiry;
        const lastObs = Math.max(0, markSlot - a.oorPriceSlot);
        if (oor) {
          const graceElapsed = a.outOfRangeSince !== 0 && slot - a.outOfRangeSince >= a.graceSlots;
          // On Pyth a forfeit is planned alone: its build scans for evidence first, so the same update is never posted twice in one pass.
          if (graceElapsed && lastObs <= maxAge && fillFresh && !holdForfeit) out.push({ kind: "forfeit", account: a.address });
          else {
            if (pythDefend) out.push({ kind: "defend", account: a.address });
            // Every new price slot is observed while the clock runs: the program restarts the clock when two observed prices are more than
            // max_mark_age_slots apart, and prices do not come at even intervals, so skipping one (as "every maxAge/2" did) can let the
            // next one land too late and restart a grace period that was really continuous.
            if (a.outOfRangeSince === 0 || markSlot > a.oorPriceSlot) out.push({ kind: "observe", account: a.address });
          }
        } else if (a.outOfRangeSince !== 0) {
          out.push({ kind: "observe", account: a.address }); // back in range: resets the clock
        }
        break;
      }
      case "Done":
        break; // nothing left to do, ever
    }
  }
  // Most urgent first, so a per-pass cap can never starve the time-critical work behind a pile of fills or sweeps: crank, then the observations and
  // forfeits that must land within max_mark_age_slots, then fills, then sweeps. Stable within a class.
  return out.map((a, i) => ({ a, i })).sort((x, y) => PRIORITY[x.a.kind] - PRIORITY[y.a.kind] || x.i - y.i).map((x) => x.a);
}
/** A pending open this many slots past its window that is still unfilled is reported (about a minute). */
export const OVERDUE_OPEN_SLOTS = 150;

/**
 * Pending opens still unfilled OVERDUE_OPEN_SLOTS after their open window. Normal operation fills every request inside its window, so one of
 * these means fills are failing (the keeper's own, or every filler's), and the operator should look before the mark ring wraps past it.
 */
export function overdueOpens(s: Pick<PlanState, "slot" | "market" | "accounts">, marginSlots = OVERDUE_OPEN_SLOTS): { account: PublicKey; slotsLate: number }[] {
  return s.accounts
    .filter((a) => a.status === "PendingOpen" && !a.outdated) // an outdated one is refunded, never filled
    .map((a) => ({ account: a.address, slotsLate: s.slot - windowEnd(a.requestSlot, s.market) }))
    .filter((x) => x.slotsLate > marginSlots);
}

const PRIORITY: Record<Action["kind"], number> = { crank: 0, defend: 1, forfeit: 1, observe: 1, fillOpen: 2, fillClose: 2, resolveStuck: 3, repay: 3, sweep: 3, refundOutdated: 3 };

/** Consecutive non-benign failures of one account before it is skipped, and for how many passes. */
export const BACKOFF_FAILURES = 3;
export const BACKOFF_PASSES = 10;

/**
 * Per-account backoff across passes. An account whose action failed non-benignly BACKOFF_FAILURES times in a row (for example a fill whose owner closed
 * their USDC account, which fails forever) is skipped for the next BACKOFF_PASSES passes, then tried again. Success or a benign no-op resets its count.
 */
export class KeeperBackoff {
  private pass = 0;
  private fails = new Map<string, number>();
  private until = new Map<string, number>();
  /** Call once at the start of every pass. */
  beginPass(): void { this.pass++; }
  isSkipped(account: PublicKey | string): boolean {
    const k = typeof account === "string" ? account : account.toBase58();
    return (this.until.get(k) ?? 0) >= this.pass;
  }
  /** Drops everything counted against `account`. */
  forget(account: PublicKey | string): void {
    const k = typeof account === "string" ? account : account.toBase58();
    this.fails.delete(k);
    this.until.delete(k);
  }
  /** `failed` = a non-benign failure. Returns true when this failure tripped the backoff. */
  record(account: PublicKey | string, failed: boolean): boolean {
    const k = typeof account === "string" ? account : account.toBase58();
    if (!failed) { this.fails.delete(k); return false; }
    const f = (this.fails.get(k) ?? 0) + 1;
    if (f < BACKOFF_FAILURES) { this.fails.set(k, f); return false; }
    this.fails.delete(k);
    this.until.set(k, this.pass + BACKOFF_PASSES);
    return true;
  }
}

/** The actions to send this pass: backed-off accounts removed, then the per-pass cap applied (the plan is already in priority order). */
export function selectActions(planned: Action[], backoff: KeeperBackoff | undefined, max: number): Action[] {
  return planned.filter((a) => !a.account || !backoff?.isSkipped(a.account)).slice(0, max);
}

// ---- price conversion (the ONE place) -------------------------------------------------------------------------------------------
// `usdToMarkQ64` lives in sources.ts (the one conversion); re-exported for compatibility.
export { usdToMarkQ64 };

// ---- mark-bot (devnet Authority source only) ------------------------------------------------------------------------------------
export const MARK_INTERVAL_MS = 20_000;
export const MARK_HEARTBEAT_MS = 40_000;
export type MarkTick = "set" | "rate-limited" | "unchanged" | "fetch-failed" | "send-failed";

/** Mirrors `MAX_MARK_MOVE_BPS_PER_SLOT` / `MAX_MARK_MOVE_BPS` in the program (OC-04): `set_mark` refuses a bigger move. */
export const MARK_MOVE_BPS_PER_SLOT = 100n;
export const MARK_MOVE_BPS_CAP = 2000n;

/** Slots after which a full per-update step (`MARK_MOVE_BPS_CAP`) is allowed again. */
export const MARK_FULL_STEP_SLOTS = MARK_MOVE_BPS_CAP / MARK_MOVE_BPS_PER_SLOT;

/**
 * The mark to post toward `target`, given the market's stored mark: `target` itself when it is inside what `set_mark` accepts, else the
 * nearest value that is (a step toward it, up or down). Free when there is no stored mark yet. An unchanged value is always allowed. `null`
 * means nothing may move yet: no slot has passed since the stored mark (the program refuses any change in the same slot), so do not post.
 * `slot` is the slot the stored mark is compared with; any slot at or before the one the transaction lands in is safe (the bound only widens
 * with time); an unknown one counts as 1 elapsed slot. A move of one unit is always allowed from 1 elapsed slot on, so a tiny mark never freezes.
 * The rounding matches the program: |new - old| * 10_000 <= old * allowedBps, or |new - old| <= 1.
 */
export function clampMarkStep(target: bigint, onchain: { markQ64?: bigint; markSlot?: number } | undefined, slot: number | undefined): bigint | null {
  const old = onchain?.markQ64;
  if (old === undefined || old === 0n) return target;
  if (target === old) return old;
  const elapsed = slot === undefined || onchain?.markSlot === undefined ? 1n : slot > onchain.markSlot ? BigInt(slot - onchain.markSlot) : 0n;
  if (elapsed === 0n) return null;
  const bps = MARK_MOVE_BPS_PER_SLOT * elapsed < MARK_MOVE_BPS_CAP ? MARK_MOVE_BPS_PER_SLOT * elapsed : MARK_MOVE_BPS_CAP;
  const maxDiff = (old * bps) / 10_000n > 1n ? (old * bps) / 10_000n : 1n;
  const lo = old - maxDiff, hi = old + maxDiff;
  const q = target < lo ? lo : target > hi ? hi : target;
  return q >= 1n ? q : 1n;
}

/**
 * The marks to post, in order, to walk from `current` to `target` when each post waits `MARK_FULL_STEP_SLOTS` after the one before
 * (so each may move the full per-update cap). Used by the admin script; the last entry is `target`.
 */
export function planMarkSteps(current: bigint, target: bigint): bigint[] {
  const out: bigint[] = [];
  let cur = current;
  for (let i = 0; i < 10_000 && cur !== target; i++) {
    const next = clampMarkStep(target, { markQ64: cur, markSlot: 0 }, Number(MARK_FULL_STEP_SLOTS));
    if (next === null || next === cur) throw new Error("mark cannot move toward the target");
    out.push(next);
    cur = next;
  }
  if (cur !== target) throw new Error("target too far to reach");
  return out;
}

export interface MarkBotOptions {
  /** TEST ONLY. This legacy single-source bot has no check source, so it must be constructed with an explicit `allowUnchecked: true`; production uses `MultiMarkBot`. */
  allowUnchecked: true;
  /** Returns the USD price (SOL mid). Throwing, NaN, zero or negative all count as a failed fetch. */
  fetchUsd: () => Promise<number>;
  /** Sends `set_mark(markQ64)`. */
  send: (markQ64: bigint) => Promise<void>;
  /** The stored mark, its slot and the current slot. With it, a price further away than `set_mark` allows is posted as a bounded step. */
  onchain?: () => Promise<{ markQ64: bigint; markSlot: number; slot: number } | null>;
  nowMs?: () => number;
  minIntervalMs?: number;
  /** An unchanged price is re-sent after this long, so the on-chain mark never goes stale in a flat market (default 40 s, under the pilot's 60 s max mark age). */
  heartbeatMs?: number;
  log?: (m: string) => void;
}

/** One set_mark per interval at most; skips an unchanged price or a failed fetch; never sends a zero or NaN mark. */
export class MarkBot {
  private last: bigint | null = null;
  private lastAt = -Infinity;
  constructor(private o: MarkBotOptions) {
    if (o.allowUnchecked !== true) throw new Error("MarkBot posts one unchecked source: pass allowUnchecked: true (tests only), or use MultiMarkBot with check sources");
  }
  async tick(): Promise<MarkTick> {
    const now = (this.o.nowMs ?? Date.now)();
    if (now - this.lastAt < (this.o.minIntervalMs ?? MARK_INTERVAL_MS)) return "rate-limited";
    let q: bigint;
    try { q = usdToMarkQ64(await this.o.fetchUsd()); }
    catch (e) { this.o.log?.(`mark-bot: no usable price (${e instanceof Error ? e.message : "fetch failed"})`); return "fetch-failed"; }
    if (this.o.onchain) {
      try { const c = await this.o.onchain(); if (c) { const st = clampMarkStep(q, c, c.slot); if (st === null) return "unchanged"; q = st; } } catch { /* unreadable: send as is, the program decides */ }
    }
    if (this.last !== null && q === this.last && now - this.lastAt < (this.o.heartbeatMs ?? MARK_HEARTBEAT_MS)) return "unchanged";
    try { await this.o.send(q); }
    catch (e) { this.o.log?.(`mark-bot: set_mark failed (${e instanceof Error ? e.message : "error"})`); return "send-failed"; }
    this.last = q;
    this.lastAt = now;
    return "set";
  }
}

/** SOL mid from the existing Hyperliquid client (one `metaAndAssetCtxs` call); falls back to the mark price when no mid is quoted. */
export async function hyperliquidSolUsd(apiUrl?: string): Promise<number> {
  const { hlFetchDefault, parseMetaAndAssetCtxs, HL_DEFAULT_URL } = await import("../paper/hyperliquid.js");
  const json = await hlFetchDefault(apiUrl ?? HL_DEFAULT_URL, JSON.stringify({ type: "metaAndAssetCtxs" }), 5_000);
  const sol = parseMetaAndAssetCtxs(json).assets.find((x) => x.name === "SOL");
  if (!sol) throw new Error("SOL not listed");
  const q = sol.midPxQ64 ?? sol.markPxQ64;
  return Number(q) / 2 ** 64;
}

// ---- chain I/O ------------------------------------------------------------------------------------------------------------------
const n = (x: { toString(): string }): number => Number(x.toString());
const b = (x: { toString(): string }): bigint => BigInt(x.toString());
const statusOf = (s: object): ZkStatus => Object.keys(s)[0].replace(/^./, (c) => c.toUpperCase()) as ZkStatus;

/** Anchor-decoded `ZkMarket` -> view. A Pyth market's mark is left unset here: it comes from its feed account (`withPythMarks`). */
export function marketView(raw: any): ZkMarketView {
  const ps = raw.priceSource;
  let priceSource: ZkMarketView["priceSource"];
  if (ps.authority !== undefined) priceSource = { kind: "authority" };
  else if (ps.pyth !== undefined) { const feedId = Uint8Array.from(ps.pyth[0] as number[]); priceSource = { kind: "pyth", feedId, account: pythFeedAccount(feedId) }; }
  else if (ps.perpsMarket !== undefined) priceSource = { kind: "perps", key: ps.perpsMarket[0] };
  else throw new Error("unknown price source");
  const pyth = priceSource.kind === "pyth";
  return {
    id: raw.id, authority: raw.authority, usdcMint: raw.usdcMint, priceSource,
    maxMarkAgeSlots: n(raw.maxMarkAgeSlots), fillDelaySlots: n(raw.fillDelaySlots), openWindowSlots: n(raw.openWindowSlots),
    ratePerHour: b(raw.ratePerHour), lastFundingTs: n(raw.lastFundingTs),
    markQ64: pyth ? undefined : b(raw.markQ64), markSlot: pyth ? undefined : n(raw.markSlot),
    lpCapital: raw.lpCapital === undefined ? undefined : b(raw.lpCapital), liablePayoutTotal: raw.liablePayoutTotal === undefined ? undefined : b(raw.liablePayoutTotal),
    liableAccounts: raw.liableAccounts === undefined ? undefined : Number(raw.liableAccounts),
  };
}

/**
 * The remaining accounts every price-reading instruction of this market takes: the perps market, or the Pyth feed account. On a perps-priced
 * market `fill_open` and `fill_close` also take the curve, and from tier 1 the pool accounts (the launch fill rule); this keeper does not serve
 * those markets yet.
 */
export function priceAccounts(m: ZkMarketView): PublicKey[] | undefined {
  if (m.priceSource?.kind === "perps") return [m.priceSource.key];
  if (m.priceSource?.kind === "pyth") return [m.priceSource.account];
  return undefined;
}

/**
 * Fills in each Pyth market's mark from its feed account (`infos` keyed by the account's base58 address). An account that is missing or
 * holds a price the program refuses leaves the mark at 0, so nothing that needs a price is planned (the stale-deadline refund still is).
 */
export function withPythMarks(markets: Map<number, ZkMarketView>, infos: Map<string, { owner: PublicKey; data: Uint8Array } | null>): Map<number, ZkMarketView> {
  const out = new Map<number, ZkMarketView>();
  for (const [id, m] of markets) {
    if (m.priceSource?.kind !== "pyth") { out.set(id, m); continue; }
    const r = readPythMark(infos.get(m.priceSource.account.toBase58()), m.priceSource.feedId);
    out.set(id, r.ok ? { ...m, ...r.mark, pythStatus: "ok" } : { ...m, markQ64: 0n, markSlot: 0, markTs: undefined, pythStatus: r.reason });
  }
  return out;
}
/** Anchor-decoded `ZkAccount` -> view (commitment and memo are deliberately not carried). `proof`: what the program accepts now (`proofOfIdl`). */
export function accountView(address: PublicKey, raw: any, proof?: ProofId): ZkAccountView {
  return {
    address, owner: raw.owner, accountId: b(raw.accountId), status: statusOf(raw.status),
    requestSlot: n(raw.requestSlot), graceSlots: n(raw.graceSlots), outOfRangeSince: n(raw.outOfRangeSince), oorPriceSlot: n(raw.oorPriceSlot),
    rangeExpiry: n(raw.rangeExpiry), lo: b(raw.lo), hi: b(raw.hi), closedTs: n(raw.closedTs),
    claimWindowSecs: n(raw.claimWindowSecs), settleWindowSecs: n(raw.settleWindowSecs),
    closeMarkQ64: raw.closeMarkQ64 === undefined ? undefined : b(raw.closeMarkQ64), closeIndex: raw.closeIndex === undefined ? undefined : b(raw.closeIndex),
    outdated: proofOutdated(raw, proof),
    createdSlot: raw.createdSlot === undefined ? undefined : n(raw.createdSlot),
  };
}

/** Errors that mean another keeper (or time) got there first: expected, never fatal. */
export const BENIGN_ERRORS = ["WrongStatus", "NotOutOfRange", "GraceNotElapsed", "FillTooEarly", "PriceNotNewer", "StaleMark", "NotInRange", "OpenNotStuck", "FillEvidenceAvailable"] as const;

/** True when the failure is one of the benign program errors (matched by name in logs/message, or by its custom code from the IDL). */
export function isBenign(e: unknown, program: ZkProgram): boolean {
  const logs = (e as { logs?: string[]; transactionLogs?: string[] })?.logs ?? (e as { transactionLogs?: string[] })?.transactionLogs ?? [];
  const text = `${e instanceof Error ? e.message : String(e)}\n${logs.join("\n")}`;
  const errs = ((program.idl as { errors?: { name: string; code: number }[] }).errors ?? []).filter((x) => (BENIGN_ERRORS as readonly string[]).includes(x.name));
  return errs.some((x) => text.includes(`Error Code: ${x.name}`) || text.includes(`custom program error: 0x${x.code.toString(16)}`) || new RegExp(`"Custom":\\s*${x.code}\\b`).test(text));
}

const short = (k: PublicKey) => k.toBase58().slice(0, 6);

export interface RunOptions {
  /** The keeper's USDC token account for the market's mint (owned by the signer). Never the vault. */
  keeperUsdc: PublicKey;
  log?: (m: string) => void;
  /** Per-pass cap on actions (default 20). */
  maxActions?: number;
  /** Keep one across passes: accounts whose action keeps failing are skipped for a while (see KeeperBackoff). */
  backoff?: KeeperBackoff;
  /** Transactions in flight at once for one market (default SEND_CONCURRENCY). */
  concurrency?: number;
  /** Pyth markets: Hermes history and the receiver poster (pythpush.ts `historicalPoster`). Without it a Pyth fill can only use the pinned account. */
  pyth?: { hermes: HermesHistory; post: PostAndRun };
  /** Plan resolve_stuck_open (the signer must be the market authority). */
  resolveStuck?: boolean;
  /** Kept across passes: repay throttle and Pyth defender scan cursors. */
  memory?: KeeperMemory;
  /** Due fills and sweeps share transactions (keeper-batch.ts). Only when true. */
  batch?: boolean;
  /** Set: those shared transactions are sent as v1 through this RPC (keeper-batch.ts). Off unless set. */
  v1?: KeeperV1;
}

/**
 * What the keeper remembers between passes: when a repay_insurance last landed per market, how far it has scanned Hermes per running Pyth
 * clock (keyed by market, account and clock start), when it last reported an overdue open, and which one-time warnings it gave. Entries of an
 * account are dropped once its clock stops or the open is resolved (`prune`), so a long-running keeper does not grow.
 */
export class KeeperMemory {
  readonly lastRepay = new Map<number, number>();
  readonly scanned = new Map<string, number>();
  readonly alerted = new Map<string, number>();
  readonly warned = new Set<string>();
  /** Pending Pyth closes (`closeKey`) whose one target update is unusable and cannot be reverted: not filled again, see `planActions`. */
  readonly unusableClose = new Set<string>();
  /** `market:account` whose action failed in a shared transaction: sent alone until it succeeds (keeper-batch.ts). */
  readonly solo = new Set<string>();
  /** `market:account` -> the creation slot of the account the entries keyed by address alone belong to. */
  private readonly lives = new Map<string, number>();
  /** Drops what is remembered by address alone (`alerted`, `solo`, the backoff) once that address no longer holds the same account. */
  renew(marketId: number, views: ZkAccountView[], backoff?: KeeperBackoff): void {
    const held = new Map(views.map((v) => [`${marketId}:${v.address.toBase58()}`, v.createdSlot]));
    for (const [k, life] of this.lives) {
      if (!k.startsWith(`${marketId}:`) || held.get(k) === life) continue;
      this.lives.delete(k);
      this.alerted.delete(k);
      this.solo.delete(k);
      backoff?.forget(k.slice(k.indexOf(":") + 1));
    }
    for (const [k, life] of held) if (life !== undefined) this.lives.set(k, life);
  }
  /** The cluster refused a v1 transaction: legacy from then on. */
  v1Off = false;
  /** Keeps only this market's entries for clocks still running and opens still pending. */
  prune(marketId: number, views: ZkAccountView[]): void {
    const live = new Set(views.filter((v) => (v.status === "Open" || v.status === "PendingClose") && v.outOfRangeSince !== 0).map((v) => scanKey(marketId, v)));
    const pending = new Set(views.filter((v) => v.status === "PendingOpen").map((v) => `${marketId}:${v.address.toBase58()}`));
    for (const k of this.scanned.keys()) if (k.startsWith(`${marketId}:`) && !live.has(k)) this.scanned.delete(k);
    const closing = new Set(views.filter((v) => v.status === "PendingClose").map(closeKey));
    for (const k of this.unusableClose) if (!closing.has(k)) this.unusableClose.delete(k);
    for (const k of this.alerted.keys()) if (k.startsWith(`${marketId}:`) && !pending.has(k)) this.alerted.delete(k);
    const known = new Set(views.map((v) => `${marketId}:${v.address.toBase58()}`));
    for (const k of this.solo) if (k.startsWith(`${marketId}:`) && !known.has(k)) this.solo.delete(k);
  }
}
const scanKey = (marketId: number, v: ZkAccountView): string => `${marketId}:${v.address.toBase58()}:${v.outOfRangeSince}`;
/** Report an overdue open again at most this often (seconds). */
export const ALERT_EVERY_SECS = 3_600;
/** repay_insurance at most this often per market (seconds). */
export const REPAY_EVERY_SECS = 3_600;

/** A planned action that turned out to have nothing to send this pass (no fill price published yet, no in-range evidence): a no-op. */
export class NothingToSend extends Error {}
export interface RunResult { planned: Action[]; sent: number; noops: number; failed: number }

/** Checks the reward account: a token account of the market mint, owned by the keeper, and not the vault. */
export async function checkKeeperUsdc(conn: Connection, program: ZkProgram, market: ZkMarketView, signer: PublicKey, keeperUsdc: PublicKey): Promise<void> {
  if (keeperUsdc.equals(vaultPda(program.programId, marketPda(program.programId, market.id)))) throw new Error("keeper reward account cannot be the vault");
  const acc = await getAccount(conn, keeperUsdc);
  if (!acc.mint.equals(market.usdcMint)) throw new Error("keeper reward account is not a token account of the market mint");
  if (!acc.owner.equals(signer)) throw new Error("keeper reward account is not owned by the keeper");
}


/** The instructions for one action, or "sent" when the action had to go out with a posted Pyth update (posted, run and closed together). */
export async function buildAction(program: ZkProgram, market: ZkMarketView, a: Action, accts: Map<string, ZkAccountView>, c: BuildCtx): Promise<TransactionInstruction[] | "sent"> {
  return build(program, market, a, accts, c);
}
export interface BuildCtx { conn: Connection; now: number; slot: number; signer: PublicKey; keeperUsdc: PublicKey; opts: RunOptions }
async function build(program: ZkProgram, market: ZkMarketView, a: Action, accts: Map<string, ZkAccountView>, c: BuildCtx): Promise<TransactionInstruction[] | "sent"> {
  const base = { marketId: market.id, remaining: priceAccounts(market) };
  if (a.kind === "crank") return crankFundingIx(program, base);
  if (a.kind === "repay") return repayInsuranceIx(program, base);
  const v = accts.get(a.account!.toBase58())!;
  const acct = { ...base, owner: v.owner!, accountId: v.accountId! };
  const ps = market.priceSource;
  const feedHex = ps?.kind === "pyth" ? feedIdHex(ps.feedId) : "";
  switch (a.kind) {
    case "fillOpen": {
      const fill = async (remaining?: PublicKey[]) => fillOpenIx(program, { ...acct, remaining, filler: c.signer, usdcMint: market.usdcMint, ownerUsdc: await ownerUsdc(program, market, v) });
      if (ps?.kind !== "pyth") return fill(base.remaining);
      const tReq = requestTime(v);
      // Dead source: the pinned account still at or before T_req refunds past the stale deadline.
      if (market.markTs === undefined || market.markTs <= tReq) return fill(base.remaining);
      if (!c.opts.pyth) throw new NothingToSend("Pyth fills need Hermes (PYTH_API_KEY)");
      return postPythFill(market, feedHex, tReq, fill, c);
    }
    case "defend": {
      if (ps?.kind !== "pyth") return observeInRangeIx(program, { ...acct, remaining: undefined });
      const scan = await scanEvidence(market, v, feedHex, c, 30);
      if (!scan.update) throw new NothingToSend(scan.failed ? "Hermes unavailable; the scan resumes next pass" : "no in-range update since the clock started");
      return postEvidence(program, scan.update, feedHex, acct, c);
    }
    case "fillClose": {
      // On Pyth rem[1] is the pinned feed account: an unusable target is acted on only after the program has observed the range from it.
      const pinned = base.remaining?.[0];
      const close = async (first?: PublicKey) => fillCloseIx(program, { ...acct, remaining: ps?.kind === "pyth" && pinned ? [first ?? pinned, pinned] : base.remaining });
      if (ps?.kind !== "pyth" || market.markTs === undefined || market.markTs <= requestTime(v)) return close();
      // The pinned account moved past T_req, so the close price exists; post it from Hermes unless the pinned account still holds it.
      // A target the program finds unusable sends an in-range, unexpired owner close back to Open and otherwise leaves it pending;
      // pythTarget does not filter on usability, so posting the target is also how the keeper triggers that.
      if (!c.opts.pyth) return close();
      const t = await pythTarget(c.opts.pyth.hermes, feedHex, requestTime(v));
      // Hermes could not say: the pinned account may still be the close price, so try it (the program refuses a later one).
      if (t.kind !== "update") return close();
      if (t.update.info.publishTime === market.markTs) return close();
      // The same observation the program makes: a price no older than a fill takes (see `planActions`' fillFresh).
      const mk = market.markQ64 ?? 0n;
      const maxAge = market.maxMarkAgeSlots;
      const fillFresh = mk >= 1n && mk < 1n << 96n && c.slot >= (market.markSlot ?? 0) && c.slot - (market.markSlot ?? 0) <= maxAge
        && pythFresh(market.markTs, c.now) && c.now - market.markTs <= PYTH_FILL_MAX_AGE_SECS;
      const unusable = pythUsableQ64(t.update.info) === null;
      const held = closeHeld(v, { fillFresh, mark: mk, markSlot: market.markSlot ?? 0, slot: c.slot, now: c.now, maxAge });
      if (held && unusable) {
        // It cannot fill and cannot be reverted: stop trying and let the observe and forfeit logic end it.
        c.opts.memory?.unusableClose.add(closeKey(v));
        throw new NothingToSend("close target is unusable and the close cannot be reverted; observing and forfeiting instead");
      }
      if (unusable) c.opts.log?.(`alert m${market.id} close ${short(v.address)}: its target price is unusable, so the program sends the position back to Open; the owner has to request the close again`);
      await c.opts.pyth.post(t.update, feedHex, (k) => close(k));
      return "sent";
    }
    case "observe": return markOutOfRangeIx(program, acct);
    // Observed in the same transaction: forfeit checks the gap from the last observation to the price it reads, so a new price that
    // landed after the plan would otherwise turn the forfeit into a clock reset (which returns Ok and looks like success).
    case "forfeit": {
      // Pyth (ZKP-05): the keeper is a neutral defender too. It forfeits a position only after looking at EVERY update since the clock
      // started (up to a few seconds ago) and finding none in range; evidence found is posted instead, and a scan Hermes could not finish
      // means no forfeit from this keeper (reported, and resumed next pass).
      if (ps?.kind === "pyth" && (v.closeIndex ?? 0n) !== 0n) {
        if (!c.opts.pyth) throw new NothingToSend("not forfeiting a Pyth position without Hermes to check for in-range updates (PYTH_API_KEY)");
        const scan = await scanEvidence(market, v, feedHex, c, 400);
        if (scan.update) return postEvidence(program, scan.update, feedHex, acct, c);
        if (!scan.complete) {
          c.opts.log?.(`alert m${market.id} forfeit ${short(v.address)}: in-range check incomplete (${scan.failed ? "Hermes failed" : "more history to scan"}); not forfeiting this pass`);
          throw new NothingToSend("in-range check incomplete");
        }
      }
      return [...(await markOutOfRangeIx(program, acct)), ...(await forfeitIx(program, { ...acct, keeperUsdc: c.keeperUsdc }))];
    }
    case "sweep": return sweepIx(program, acct);
    case "refundOutdated": return refundOutdatedIx(program, { ...acct, caller: c.signer, usdcMint: market.usdcMint, ownerUsdc: await ownerUsdc(program, market, v) });
    case "resolveStuck": {
      const refund = async () => resolveStuckOpenIx(program, { ...acct, authority: c.signer, usdcMint: market.usdcMint, ownerUsdc: await ownerUsdc(program, market, v) });
      if (ps?.kind !== "pyth") return refund();
      // Pyth: the authority's refund (the whole tier, open fee included) is for a request whose fill price Hermes' history no longer has. If Hermes has it, the
      // request is filled at it instead; if Hermes cannot be asked, nothing is concluded.
      if (!c.opts.pyth) throw new NothingToSend("resolve_stuck_open on Pyth needs Hermes (PYTH_API_KEY)");
      const fill = async (remaining?: PublicKey[]) => fillOpenIx(program, { ...acct, remaining, filler: c.signer, usdcMint: market.usdcMint, ownerUsdc: await ownerUsdc(program, market, v) });
      const t = await pythTarget(c.opts.pyth.hermes, feedHex, requestTime(v));
      if (t.kind === "update") { await c.opts.pyth.post(t.update, feedHex, (k) => fill([k])); return "sent"; }
      if (t.kind !== "unavailable") throw new NothingToSend(t.kind === "wait" ? "fill price not published yet" : "Hermes unavailable");
      return refund();
    }
    default: throw new Error(`unknown action ${a.kind}`);
  }
}

/** Fills a Pyth request at its fill price from Hermes (posted, used and closed together), or throws NothingToSend. */
async function postPythFill(market: ZkMarketView, feedHex: string, tReq: number, fill: (remaining?: PublicKey[]) => Promise<TransactionInstruction[]>, c: BuildCtx): Promise<"sent"> {
  const t = await pythTarget(c.opts.pyth!.hermes, feedHex, tReq);
  if (t.kind !== "update") throw new NothingToSend(t.kind === "wait" ? "fill price not published yet" : t.kind === "error" ? "Hermes unavailable" : "fill price not in Hermes' history");
  await c.opts.pyth!.post(t.update, feedHex, (k) => fill([k]));
  return "sent";
}

/**
 * Scans Hermes for in-range evidence from where the last pass stopped, up to HERMES_LAG_SECS before the chain's time. The cursor only moves
 * past seconds Hermes answered for: a failed query is asked again next pass.
 */
async function scanEvidence(market: ZkMarketView, v: ZkAccountView, feedHex: string, c: BuildCtx, maxQueries: number): Promise<EvidenceScan> {
  if (!c.opts.pyth) throw new NothingToSend("no Hermes configured");
  const clock = clockOf(v);
  const key = scanKey(market.id, v); // a restarted clock starts a new scan
  const from = c.opts.memory?.scanned.get(key) ?? clock.oorSinceSrc + 1;
  const r = await pythInRangeEvidence(c.opts.pyth.hermes, feedHex, clock, from, c.now - HERMES_LAG_SECS, { maxQueries });
  // Evidence found is not skipped: the cursor stays on it until observe_in_range lands (the clock then restarts under a new key).
  c.opts.memory?.scanned.set(key, r.update ? r.update.info.publishTime : r.next);
  return r;
}

async function postEvidence(program: ZkProgram, update: HermesUpdate, feedHex: string, acct: { marketId: number; owner: PublicKey; accountId: bigint }, c: BuildCtx): Promise<"sent"> {
  await c.opts.pyth!.post(update, feedHex, (k) => observeInRangeIx(program, { ...acct, remaining: [k] }));
  return "sent";
}
async function ownerUsdc(program: ZkProgram, market: ZkMarketView, v: ZkAccountView): Promise<PublicKey> {
  // fill_open refunds to the owner's USDC account: the associated token account of the market mint.
  const { getAssociatedTokenAddressSync } = await import("@solana/spl-token");
  return getAssociatedTokenAddressSync(market.usdcMint, v.owner!, true);
}

/**
 * One keeper pass for ONE market: re-reads the market and its accounts (so a restart or a racing keeper just sees newer state), plans, executes.
 * WrongStatus / NotOutOfRange / GraceNotElapsed / FillTooEarly (and the price-timing errors) are no-ops, not failures.
 */
export async function runOnce(conn: Connection, program: ZkProgram, marketId: number, signer: Keypair, opts: RunOptions): Promise<RunResult> {
  const marketKey = marketPda(program.programId, marketId);
  const ac = (program.account as any);
  const { markets } = await fetchMarkets(conn, program, [marketId]);
  const mv = markets.get(marketId);
  if (!mv) throw new Error(`market ${marketId} not found on chain`);
  if (mv.priceSource?.kind === "perps") throw new Error("keeper does not serve perps-priced markets yet");
  const accs = (await ac.zkAccount.all([{ memcmp: { offset: 8, bytes: marketKey.toBase58() } }])) as { publicKey: PublicKey; account: unknown }[];
  const views = accs.map((x) => accountView(x.publicKey, x.account, proofOfIdl(program.idl)));
  const ext = (await fetchExts(conn, program, [marketId])).get(marketId);
  const { slot, now } = await chainClock(conn); // read after the market and its price, so the slot is never older than the price
  opts.backoff?.beginPass();
  return executeMarket(conn, program, mv, views, slot, now, signer, opts.keeperUsdc, opts, ext);
}

/** Each market's extension (mark ring, lent insurance), in one `getMultipleAccountsInfo`. A market without one is left out. */
export async function fetchExts(conn: Connection, program: ZkProgram, ids: number[]): Promise<Map<number, ExtView>> {
  const out = new Map<number, ExtView>();
  if (!ids.length) return out;
  const infos = await conn.getMultipleAccountsInfo(ids.map((id) => marketExtPda(program.programId, marketPda(program.programId, id))), "confirmed");
  ids.forEach((id, i) => {
    const info = infos[i];
    if (!info || !info.owner.equals(program.programId)) return;
    try { out.set(id, extView((program.coder.accounts as any).decode(accountName(program, "zkmarketext"), info.data))); } catch { /* not decodable */ }
  });
  return out;
}

async function executeMarket(conn: Connection, program: ZkProgram, mv: ZkMarketView, views: ZkAccountView[], slot: number, now: number, signer: Keypair, keeperUsdc: PublicKey, opts: RunOptions, ext?: ExtView): Promise<RunResult> {
  const log = opts.log ?? (() => {});
  const tagM = `m${mv.id} `;
  const resolveStuck = opts.resolveStuck === true && mv.authority !== undefined && mv.authority.equals(signer.publicKey);
  opts.memory?.renew(mv.id, views, opts.backoff);
  let planned = selectActions(planActions({ slot, now, mark: mv.markQ64 ?? 0n, markSlot: mv.markSlot ?? 0, markTs: mv.markTs, market: mv, accounts: views, ext, resolveStuck, unusableClose: opts.memory?.unusableClose }), opts.backoff, opts.maxActions ?? 20);
  // repay_insurance at most hourly per market, counted from the last one that landed (a failed send is tried again next pass).
  const lastRepay = opts.memory?.lastRepay.get(mv.id);
  if (lastRepay !== undefined && now - lastRepay < REPAY_EVERY_SECS) planned = planned.filter((a) => a.kind !== "repay");
  const mem = opts.memory;
  mem?.prune(mv.id, views);
  if (mv.priceSource?.kind === "pyth" && !opts.pyth && mem && !mem.warned.has(`nokey:${mv.id}`)) {
    mem.warned.add(`nokey:${mv.id}`);
    log(`pyth m${mv.id}: no Hermes (PYTH_API_KEY): this keeper will not fill its requests (except dead-source refunds), defend its positions, or forfeit positions whose clock can be disproved`);
  }
  // OC-07: requests still pending well after their window mean fills are failing; report them (hourly per request) before the ring wraps.
  for (const o of overdueOpens({ slot, market: mv, accounts: views })) {
    const k = `${mv.id}:${o.account.toBase58()}`;
    const last = mem?.alerted.get(k);
    if (last !== undefined && now - last < ALERT_EVERY_SECS) continue;
    mem?.alerted.set(k, now);
    log(`alert ${tagM}pending open ${short(o.account)} unfilled ${o.slotsLate} slots past its window`);
  }
  const byKey = new Map(views.map((v) => [v.address.toBase58(), v]));
  const res: RunResult = { planned, sent: 0, noops: 0, failed: 0 };
  if (planned.some((a) => a.kind === "forfeit")) {
    // A bad reward account stops only the forfeits, not the market's fills, observations and sweeps.
    try { await checkKeeperUsdc(conn, program, mv, signer.publicKey, keeperUsdc); }
    catch (e) {
      const dropped = planned.filter((a) => a.kind === "forfeit").length;
      planned = planned.filter((a) => a.kind !== "forfeit");
      res.failed += dropped;
      log(`fail ${tagM}forfeit x${dropped}: ${e instanceof Error ? e.message.split("\n")[0] : "reward account check failed"}`);
    }
  }
  // Due fills and sweeps share transactions (keeper-batch.ts). Everything else is built and sent alone, as it comes.
  const solo = opts.memory?.solo ?? new Set<string>();
  const soloKey = (a: Action) => `${mv.id}:${a.account?.toBase58() ?? ""}`;
  const buildOf = (a: Action) => build(program, mv, a, byKey, { conn, now, slot, signer: signer.publicKey, keeperUsdc, opts });
  const tagOf = (a: Action) => `${tagM}${a.kind}${a.account ? ` ${short(a.account)}` : ""}`;
  const done = (a: Action) => {
    res.sent++;
    solo.delete(soloKey(a));
    if (a.kind === "repay") mem?.lastRepay.set(mv.id, now);
    if (a.account) opts.backoff?.record(a.account, false);
    log(`ok ${tagOf(a)}`);
  };
  const fail = (a: Action, e: unknown) => {
    if (e instanceof NothingToSend || isBenign(e, program)) { res.noops++; solo.delete(soloKey(a)); if (a.account) opts.backoff?.record(a.account, false); log(`noop ${tagOf(a)}`); return; }
    res.failed++;
    const tripped = a.account ? opts.backoff?.record(a.account, true) : false;
    log(`fail ${tagOf(a)}: ${e instanceof Error ? e.message.split("\n")[0] : "error"}${tripped ? ` (skipping it for ${BACKOFF_PASSES} passes)` : ""}`);
  };
  const send = (ixs: TransactionInstruction[]) => sendAndConfirmTransaction(conn, new Transaction().add(...ixs), [signer], { commitment: "confirmed" });

  let v1Off = mem?.v1Off ?? false;
  const v1On = () => !!opts.v1 && !v1Off && !mem?.v1Off;
  const fitsLegacy = (g: readonly { ixs: TransactionInstruction[] }[]) => g.length <= MAX_ACTIONS_PER_TX && legacyTxSize(signer.publicKey, g.flatMap((x) => x.ixs)) <= MAX_TX_BYTES;

  // A batch is chosen by building its actions once to measure them. They are built again when the job runs, so that batches and single actions
  // go out in the order they start.
  const jobs: (Action[] | null)[] = planned.map((a) => [a]);
  if (opts.batch === true) {
    const items: { a: Action; ixs: TransactionInstruction[]; at: number }[] = [];
    for (const [at, a] of planned.entries()) {
      if (solo.has(soloKey(a)) || !batchable(a, mv, byKey.get(a.account?.toBase58() ?? ""))) continue;
      try {
        const ixs = await buildOf(a);
        if (ixs !== "sent") items.push({ a, ixs, at });
        jobs[at] = null;
      } catch (e) { fail(a, e); jobs[at] = null; }
    }
    // Fills have a deadline, so no sweep shares their transaction: one that fails would make them wait.
    for (const kind of [items.filter((x) => x.a.kind !== "sweep"), items.filter((x) => x.a.kind === "sweep")]) {
      for (const group of packItems(kind, v1On() ? (g) => fitsV1(signer.publicKey, g) : fitsLegacy)) jobs[group[0].at] = group.map((x) => x.a);
    }
  }

  // A few in flight at once: each send waits for confirmation, and one at a time a pass of 20 could take long enough that pending opens near the
  // back ran past their open window (refunded without the open fee). Actions start in plan order, so the urgent ones still go first.
  const queue = jobs.filter((j): j is Action[] => j !== null);
  await drainQueue(queue, opts.concurrency ?? SEND_CONCURRENCY, async (job) => {
    try {
      const items: { a: Action; ixs: TransactionInstruction[] }[] = [];
      let sentByBuild = false;
      for (const a of job) {
        const ixs = await buildOf(a);
        if (ixs === "sent") sentByBuild = true; // only an action that is alone posts for itself
        else items.push({ a, ixs });
      }
      const built = items.flatMap((x) => x.ixs);
      if (!sentByBuild) {
        if (job.length > 1 && v1On()) await sendV1(opts.v1!.rpcUrl, built, [signer], v1LimitsOf(items), opts.v1);
        else if (job.length > 1 && !fitsLegacy(items)) {
          // Packed for v1, which has since been refused: the same actions again, as legacy transactions.
          for (const group of packItems(items, fitsLegacy)) queue.push(group.map((x) => x.a));
          return;
        } else await send(built);
      }
      for (const a of job) done(a);
    } catch (e) {
      if (e instanceof V1Refused) {
        // Nothing was or will be applied, and no action was at fault: legacy from here on.
        v1Off = true;
        if (mem) mem.v1Off = true;
        log(`${tagM}${e.message.split("\n")[0]}; sending legacy from now on`);
        queue.push(job);
        return;
      }
      if (job.length === 1 || !definitelyNotLanded(e)) {
        // An unknown v1 outcome is not resent now; on later passes these go alone, as legacy, so an unrecognised refusal cannot stall them.
        if (job.length > 1 && v1On()) for (const a of job) solo.add(soloKey(a));
        for (const a of job) fail(a, e);
        return;
      }
      log(`${tagM}batch of ${job.length} failed, sending each alone`);
      for (const a of job) { solo.add(soloKey(a)); queue.push([a]); }
    }
  });
  return res;
}

/** Transactions one market's pass keeps in flight at once (each is for a different account, or the market's one crank). */
export const SEND_CONCURRENCY = 4;

/** Runs `fn` over `items` with at most `limit` running at once, starting them in order. `fn` must not throw (failures are its own to record). */
export async function forEachLimited<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => { while (next < items.length) await fn(items[next++]); };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
}

// ---- many markets: one scan per pass --------------------------------------------------------------------------------------------
/** Groups scanned account rows by their `market` key (base58). */
export function groupAccountsByMarket<T extends { market: PublicKey }>(rows: T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const r of rows) { const k = r.market.toBase58(); const l = out.get(k); if (l) l.push(r); else out.set(k, [r]); }
  return out;
}

export interface ZkScan {
  slot: number;
  now: number;
  /** Markets found on chain, by id. */
  markets: Map<number, ZkMarketView>;
  accounts: Map<number, ZkAccountView[]>;
  /** Ids that do not exist (or are not owned by the program). */
  missing: number[];
  /** Each market's extension, when it has one. */
  exts?: Map<number, ExtView>;
}

/** The IDL's own spelling of an account type (it is camelCase in some Anchor IDLs, PascalCase in others). */
const accountName = (program: ZkProgram, lower: string): string => ((program.idl as any).accounts as { name: string }[]).find((x) => x.name.toLowerCase() === lower)?.name ?? lower;

/** All the given markets' accounts in ONE `getMultipleAccountsInfo`, and the Pyth markets' feed accounts in one more (only when there are any). */
export async function fetchMarkets(conn: Connection, program: ZkProgram, ids: number[]): Promise<{ markets: Map<number, ZkMarketView>; missing: number[] }> {
  const infos = ids.length ? await conn.getMultipleAccountsInfo(ids.map((id) => marketPda(program.programId, id)), "confirmed") : [];
  const markets = new Map<number, ZkMarketView>();
  const missing: number[] = [];
  ids.forEach((id, i) => {
    const info = infos[i];
    if (!info || !info.owner.equals(program.programId)) { missing.push(id); return; }
    try { markets.set(id, marketView((program.coder.accounts as any).decode(accountName(program, "zkmarket"), info.data))); } catch { missing.push(id); }
  });
  const feeds = [...new Set([...markets.values()].flatMap((m) => (m.priceSource?.kind === "pyth" ? [m.priceSource.account.toBase58()] : [])))];
  if (!feeds.length) return { markets, missing };
  const feedInfos = await conn.getMultipleAccountsInfo(feeds.map((k) => new PublicKey(k)), "confirmed");
  return { markets: withPythMarks(markets, new Map(feeds.map((k, i) => [k, feedInfos[i]]))), missing };
}

/** The confirmed slot and its block time (falling back to the local clock when the newest slot has no time yet). */
export async function chainClock(conn: Pick<Connection, "getSlot" | "getBlockTime">): Promise<{ slot: number; now: number }> {
  const slot = await conn.getSlot("confirmed");
  const now = (await conn.getBlockTime(slot)) ?? Math.floor(Date.now() / 1000);
  return { slot, now };
}

/**
 * The scan to plan from after the mark-bot posted: the markets re-read (so the plan sees the marks just posted) AND a slot and time read
 * after them. Keeping the scan's older slot would make every fresh mark look like it is from the future (`markSlot > slot`), so the plan
 * would skip that market's fills, observations and forfeits for the whole pass.
 */
export async function afterMarksPosted(
  scan: ZkScan,
  reread: () => Promise<{ markets: Map<number, ZkMarketView>; missing: number[] }>,
  clock: () => Promise<{ slot: number; now: number }>,
): Promise<ZkScan> {
  const fresh = await reread();
  const { slot, now } = await clock(); // read after the markets, so the slot is never older than a mark they hold
  return { ...scan, markets: fresh.markets, missing: fresh.missing, slot, now };
}

/** One keeper scan: ONE `getProgramAccounts` (filtered by the ZkAccount discriminator) for every market's accounts, plus one `getMultipleAccountsInfo` for the markets. */
export async function scanZk(conn: Connection, program: ZkProgram, ids: number[]): Promise<ZkScan> {
  const disc = ((program.idl as any).accounts as { name: string; discriminator: number[] }[]).find((x) => x.name.toLowerCase() === "zkaccount")?.discriminator;
  if (!disc) throw new Error("IDL has no ZkAccount");
  const [{ markets, missing }, rows, exts] = await Promise.all([
    fetchMarkets(conn, program, ids),
    conn.getProgramAccounts(program.programId, { commitment: "confirmed", filters: [{ memcmp: { offset: 0, bytes: utils.bytes.bs58.encode(Uint8Array.from(disc)) } }] }),
    fetchExts(conn, program, ids),
  ]);
  // Read after the markets: a Pyth feed updates nearly every slot, and a slot read alongside it could be older than its price,
  // which would make that price look like it is from the future and skip the market for the pass.
  const slot = await conn.getSlot("confirmed");
  const wanted = new Map(ids.map((id) => [marketPda(program.programId, id).toBase58(), id]));
  const decoded: { address: PublicKey; market: PublicKey; raw: unknown }[] = [];
  for (const r of rows) {
    try {
      const raw = (program.coder.accounts as any).decode(accountName(program, "zkaccount"), r.account.data);
      if (wanted.has((raw.market as PublicKey).toBase58())) decoded.push({ address: r.pubkey, market: raw.market, raw });
    } catch { /* not decodable: not ours */ }
  }
  const grouped = groupAccountsByMarket(decoded);
  const accounts = new Map<number, ZkAccountView[]>();
  for (const [key, id] of wanted) accounts.set(id, (grouped.get(key) ?? []).map((x) => accountView(x.address, x.raw, proofOfIdl(program.idl))));
  const now = (await conn.getBlockTime(slot)) ?? Math.floor(Date.now() / 1000);
  return { slot, now, markets, accounts, missing, exts };
}

/**
 * The keeper's reward token accounts: its associated token account of each market's USDC mint, created the first time a mint is seen and then
 * remembered. A keeper often starts before markets 2 to 8 exist (they are skipped until they do), and a later market may use another mint. A reward
 * account made only at startup would be missing for those, and every forfeit there would fail on each pass. Call `ensure` with each pass's markets:
 * a mint already set up costs nothing, and a create that fails is logged once and tried again on the next pass.
 */
export class KeeperUsdcAccounts {
  private readonly ready = new Set<string>();
  private readonly warned = new Set<string>();
  constructor(private readonly o: {
    owner: PublicKey;
    /** Creates the owner's associated token account of `mint` (idempotently: an account that already exists is not an error). */
    create: (mint: PublicKey, ata: PublicKey) => Promise<void>;
    log?: (m: string) => void;
  }) {}
  /** True once the reward account of this mint has been created (or found) by this keeper. */
  has(mint: PublicKey): boolean { return this.ready.has(mint.toBase58()); }
  /** Creates the reward account of every mint not set up yet. Returns the mints newly set up on this call. Never throws. */
  async ensure(markets: Iterable<{ id: number; usdcMint: PublicKey }>): Promise<PublicKey[]> {
    const done: PublicKey[] = [], tried = new Set<string>();
    for (const m of markets) {
      const k = m.usdcMint.toBase58();
      if (this.ready.has(k) || tried.has(k)) continue;
      tried.add(k);
      try {
        await this.o.create(m.usdcMint, getAssociatedTokenAddressSync(m.usdcMint, this.o.owner));
        this.ready.add(k); this.warned.delete(k); done.push(m.usdcMint);
        this.o.log?.(`reward account ready for mint ${k.slice(0, 4)}.. (market ${m.id})`);
      } catch (e) {
        if (!this.warned.has(k)) { this.warned.add(k); this.o.log?.(`market ${m.id}: reward account not created yet (${e instanceof Error ? e.message.split("\n")[0] : "error"}); retrying each pass`); }
      }
    }
    return done;
  }
}

/** `sources`: the configured price sources; a market configured as Pyth-priced is skipped unless the market on chain uses that very feed. */
export interface PassOptions { log?: (m: string) => void; maxActions?: number; backoff?: KeeperBackoff; sources?: Map<number, MarketSource>; pyth?: RunOptions["pyth"]; resolveStuck?: boolean; memory?: KeeperMemory; batch?: boolean; v1?: KeeperV1 }

/** Why a configured source does not fit the market on chain, or null. Only a pyth entry is checked (the mark-bot checks the others). */
export function sourceMismatch(src: MarketSource | undefined, m: ZkMarketView): string | null {
  if (src?.kind !== "pyth") return null;
  if (m.priceSource?.kind !== "pyth") return "configured as Pyth-priced but the market is not";
  if (feedIdHex(m.priceSource.feedId) !== src.feedId) return "configured with another Pyth feed than the market's own";
  return null;
}

/**
 * Runs every market of a scan (the keeper's reward account for each is its own associated token account of the market mint). A market that is
 * missing, or perps-priced, is skipped (logged once), never fatal to the others. A Pyth market whose feed account cannot be read is logged once
 * (until it can) and still played: only the stale-deadline refunds can go through without a price.
 */
export async function runPass(conn: Connection, program: ZkProgram, scan: ZkScan, signer: Keypair, opts: PassOptions = {}, warned: Set<string> = new Set()): Promise<Map<number, RunResult>> {
  const { getAssociatedTokenAddressSync } = await import("@solana/spl-token");
  const once = (k: string, m: string) => { if (!warned.has(k)) { warned.add(k); opts.log?.(m); } };
  opts.backoff?.beginPass();
  const out = new Map<number, RunResult>();
  for (const [id, mv] of scan.markets) {
    if (mv.priceSource?.kind === "perps") { once(`ps${id}`, `market ${id}: perps-priced, not served yet, skipped`); continue; }
    const mismatch = sourceMismatch(opts.sources?.get(id), mv);
    if (mismatch) { once(`src${id}`, `market ${id}: ${mismatch}, skipped`); continue; }
    if (mv.priceSource?.kind === "pyth") {
      if (mv.pythStatus !== "ok") once(`py${id}`, `market ${id}: Pyth feed account ${mv.pythStatus === "missing" ? "not found" : "holds a price the program refuses"}, waiting for a usable price`);
      else warned.delete(`py${id}`);
    }
    const keeperUsdc = getAssociatedTokenAddressSync(mv.usdcMint, signer.publicKey);
    try { out.set(id, await executeMarket(conn, program, mv, scan.accounts.get(id) ?? [], scan.slot, scan.now, signer, keeperUsdc, { keeperUsdc, log: opts.log, maxActions: opts.maxActions, backoff: opts.backoff, pyth: opts.pyth, resolveStuck: opts.resolveStuck, memory: opts.memory, batch: opts.batch, v1: opts.v1 }, scan.exts?.get(id))); }
    catch (e) { opts.log?.(`market ${id}: pass error (${e instanceof Error ? e.message.split("\n")[0] : "error"})`); }
  }
  for (const id of scan.missing) once(`miss${id}`, `market ${id}: not found on chain, skipped`);
  return out;
}

// ---- fresh Pyth updates for Pyth markets -----------------------------------------------------------------------------------------
/** Push a feed when its price is older than this: fills and forfeits take a price up to PYTH_FILL_MAX_AGE_SECS (30 s) old, and this leaves
 * room for the push and then the fills to land. */
export const PYTH_PUSH_AFTER_SECS = 15;
/** At most one push per feed this often, whatever the plan wants. */
export const PYTH_PUSH_MIN_INTERVAL_MS = 10_000;

/**
 * The feeds of a scan worth pushing a fresh update to (Hermes ids, each once): a Pyth market whose feed account is missing or refused, whose
 * price is older than PYTH_PUSH_AFTER_SECS, or that holds a request past its fill delay that the current price is not newer than (a fill must
 * wait for a price published after the request, and the sponsored feed may not update for a while).
 */
export function feedsNeedingPush(scan: Pick<ZkScan, "slot" | "now" | "markets" | "accounts">): string[] {
  const out = new Set<string>();
  for (const [id, m] of scan.markets) {
    if (m.priceSource?.kind !== "pyth") continue;
    const hex = feedIdHex(m.priceSource.feedId);
    if (m.pythStatus !== "ok" || m.markTs === undefined || scan.now - m.markTs > PYTH_PUSH_AFTER_SECS) { out.add(hex); continue; }
    const waiting = (scan.accounts.get(id) ?? []).some((a) =>
      !a.outdated && (a.status === "PendingOpen" || a.status === "PendingClose") && scan.slot >= a.requestSlot + m.fillDelaySlots
      && !((m.markSlot ?? 0) > a.requestSlot && m.markTs! > a.closedTs));
    if (waiting) out.add(hex);
  }
  return [...out];
}

export interface PythFeedPusherOptions {
  /** Posts fresh updates of these feeds to their sponsored accounts (push oracle, shard 0). Throwing means none is recorded as pushed. */
  post: (feedIds: string[]) => Promise<void>;
  nowMs?: () => number;
  minIntervalMs?: number;
  log?: (m: string) => void;
}

/** Pushes the feeds a scan needs (see `feedsNeedingPush`), each at most once per PYTH_PUSH_MIN_INTERVAL_MS, failed tries included. */
export class PythFeedPusher {
  private last = new Map<string, number>();
  constructor(private o: PythFeedPusherOptions) {}
  /** Returns the feeds pushed this pass (empty when none was due or the push failed). */
  async tick(scan: Pick<ZkScan, "slot" | "now" | "markets" | "accounts">): Promise<string[]> {
    const now = (this.o.nowMs ?? Date.now)();
    const min = this.o.minIntervalMs ?? PYTH_PUSH_MIN_INTERVAL_MS;
    const due = feedsNeedingPush(scan).filter((f) => now - (this.last.get(f) ?? -Infinity) >= min);
    if (!due.length) return [];
    for (const f of due) this.last.set(f, now);
    try { await this.o.post(due); }
    catch (e) { this.o.log?.(`pyth: update push failed (${e instanceof Error ? e.message.split("\n")[0] : "error"})`); return []; }
    this.o.log?.(`pyth: pushed ${due.length} feed update${due.length === 1 ? "" : "s"}`);
    return due;
  }
}

// ---- batched marks for many markets ---------------------------------------------------------------------------------------------
export const MAX_TX_BYTES = 1232;

/** Splits instructions (order kept) into the fewest greedy groups whose serialized legacy transaction (one signer) stays within `maxBytes`. */
export function chunkIxsBySize(payer: PublicKey, ixs: TransactionInstruction[], maxBytes: number = MAX_TX_BYTES): TransactionInstruction[][] {
  const size = (list: TransactionInstruction[]) => {
    const tx = new Transaction({ feePayer: payer, recentBlockhash: "11111111111111111111111111111111" });
    tx.add(...list);
    try { return tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length; } catch { return Infinity; } // web3.js throws past 1232
  };
  const out: TransactionInstruction[][] = [];
  let cur: TransactionInstruction[] = [];
  for (const ix of ixs) {
    if (size([ix]) > maxBytes) throw new Error("a single instruction exceeds the transaction size limit");
    if (cur.length && size([...cur, ix]) > maxBytes) { out.push(cur); cur = []; }
    cur.push(ix);
  }
  if (cur.length) out.push(cur);
  return out;
}

export interface MarketMark { marketId: number; markQ64: bigint }
export interface MultiMarkBotOptions {
  sources: Map<number, MarketSource>;
  signer: PublicKey;
  /** SOL/BTC/ETH USD in ONE request; throws when down. */
  hlMids: () => Promise<Map<string, number>>;
  /** The paper service's public markets by mint; throws when down. */
  paperMarkets: () => Promise<Map<string, PaperRow>>;
  /** Check sources (OC-04): Pyth USD by feed id (0x hex, lower case) with its publish time in unix seconds; Jupiter USD by mint. Absent or throwing = that check is unavailable. */
  pythPrices?: (feedIds: string[]) => Promise<Map<string, { usd: number; publishTime: number; conf?: number }>>;
  jupPrices?: (mints: string[]) => Promise<Map<string, number>>;
  /** Sends every given mark (one batch; the sender splits by size). Throwing means none is recorded as posted. */
  send: (marks: MarketMark[]) => Promise<void>;
  nowMs?: () => number;
  minIntervalMs?: number;
  heartbeatMs?: number;
  log?: (m: string) => void;
}

/** A short, secret-free code for a failed feed call: no message text (it can carry a URL or a response body). */
function errCode(e: unknown): string {
  const x = e as { name?: string; code?: unknown; status?: unknown; response?: { status?: unknown } } | null;
  if (typeof x?.code === "string" && /^[a-z0-9_]{1,24}$/i.test(x.code)) return x.code;
  const st = typeof x?.status === "number" ? x.status : typeof x?.response?.status === "number" ? x.response.status : undefined;
  if (st !== undefined) return `http_${st}`;
  return x?.name === "TimeoutError" || x?.name === "AbortError" ? "timeout" : "error";
}

/** A checked market's agreement state, for status and logs (OC-04). */
export type MarketAgreement =
  | { key: string; state: "agree" | "disagree"; primaryUsd: number; checkUsd: number; deviationBps: number }
  | { key: string; state: "unavailable"; reason: "missing" | "stale" | "primary" };

/** The check source's USD price, or why there is none. Same freshness rules as a primary: a paper quote under 30 s old, a Pyth publish within PYTH_FILL_MAX_AGE_SECS (and not from the future). */
function checkUsd(c: CheckSource, f: { mids: Map<string, number> | null; paper: Map<string, PaperRow> | null; pyth: Map<string, { usd: number; publishTime: number; conf?: number }> | null; jup: Map<string, number> | null; nowSecs: number }): { usd: number } | { unavailable: "missing" | "stale" } {
  const ok = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
  if (c.kind === "hl") { const v = f.mids?.get(c.coin); return ok(v) ? { usd: v } : { unavailable: "missing" }; }
  if (c.kind === "jup") { const v = f.jup?.get(c.mint); return ok(v) ? { usd: v } : { unavailable: "missing" }; }
  if (c.kind === "pyth") {
    const p = f.pyth?.get(c.feedId);
    if (!p || !ok(p.usd) || typeof p.publishTime !== "number" || !Number.isFinite(p.publishTime)) return { unavailable: "missing" };
    // The program's own rule (readPythMark): a confidence interval over PYTH_MAX_CONF_BPS of the price is not a usable price, so it counts as stale here.
    if (p.conf !== undefined && !(Number.isFinite(p.conf) && p.conf >= 0 && p.conf * 10_000 <= p.usd * Number(PYTH_MAX_CONF_BPS))) return { unavailable: "stale" };
    return f.nowSecs - p.publishTime <= PYTH_FILL_MAX_AGE_SECS && p.publishTime <= f.nowSecs + PYTH_MAX_FUTURE_SECS ? { usd: p.usd } : { unavailable: "stale" };
  }
  const row = f.paper?.get(c.mint), sol = f.mids?.get("SOL");
  if (!row || !ok(sol)) return { unavailable: "missing" };
  const v = paperUsd(row, sol);
  return v === null ? { unavailable: "stale" } : { usd: v };
}

/**
 * Posts the due marks of all configured markets in one batch. Per market: at most one post per interval, an unchanged price only re-posts at the
 * heartbeat, a missing/stale/failed price skips only that market, and a market whose authority is not the signer, or whose price source is not Authority, is excluded (logged once).
 *
 * OC-04: a market with a check source posts only while |primary/check - 1| <= its max deviation (2% hl, 5% paper, or `~bps`). A missing, stale or disagreeing
 * check source skips that market this tick, BEFORE the heartbeat is considered, so an old value is never re-posted while the sources disagree. The mark then
 * goes stale on chain, which pauses fills and forfeits for that market (both need a fresh mark): the safe direction.
 */
export class MultiMarkBot {
  private last = new Map<number, { q: bigint; at: number }>();
  private logged = new Set<string>();
  private agree = new Map<number, MarketAgreement>();
  constructor(private o: MultiMarkBotOptions) {}
  private once(key: string, msg: string): void { if (!this.logged.has(key)) { this.logged.add(key); this.o.log?.(msg); } }
  private clear(id: number): void { for (const k of [...this.logged]) if (k.startsWith(`${id}:`)) this.logged.delete(k); }

  private feeds = new Map<string, string>();
  /** One log line per check feed (Pyth, Jupiter) per state change: a short error code only, never a URL, response body or key. */
  private feedState(key: string, name: string, r: PromiseSettledResult<unknown>): void {
    const st = r.status === "fulfilled" ? "ok" : errCode(r.reason);
    const prev = this.feeds.get(key) ?? "ok";
    this.feeds.set(key, st);
    if (st === prev) return;
    this.o.log?.(st === "ok" ? `mark-bot: ${name} check feed recovered` : `mark-bot: ${name} check feed unavailable (${st})`);
  }
  /** Each checked market's latest agreement state (markets without a check source are absent). */
  agreement(): Map<number, MarketAgreement> { return new Map(this.agree); }
  /** Records a market's agreement state and logs ONE line when it changes (a first "agree" is silent). */
  private setAgreement(id: number, a: MarketAgreement, line: string): void {
    const prev = this.agree.get(id);
    this.agree.set(id, a);
    if ((prev?.key ?? "agree") === a.key) return;
    this.o.log?.(line);
  }

  /** `slot` is the scan's slot; with the markets' stored `markQ64`/`markSlot` it keeps each post inside the program's per-update mark bound (OC-04). */
  async tick(markets: Map<number, { authority?: PublicKey; priceSource?: { kind: string }; markQ64?: bigint; markSlot?: number }>, slot?: number): Promise<{ posted: number[]; agreement: Map<number, MarketAgreement> }> {
    const done = (posted: number[]) => ({ posted, agreement: this.agreement() });
    const now = (this.o.nowMs ?? Date.now)();
    const minInt = this.o.minIntervalMs ?? MARK_INTERVAL_MS, beat = this.o.heartbeatMs ?? MARK_HEARTBEAT_MS;
    const due: [number, MarketSource][] = [];
    for (const [id, src] of this.o.sources) {
      if (src.kind === "pyth") continue; // read on chain, never posted
      const m = markets.get(id);
      if (!m) { this.once(`${id}:missing`, `mark-bot: market ${id} not found on chain, skipped`); continue; }
      if (!m.authority?.equals(this.o.signer)) { this.once(`${id}:auth`, `mark-bot: market ${id} has a different authority than the keeper key, excluded`); continue; }
      // Only a market that takes its mark from the authority is posted to (the program rejects set_mark otherwise, and on mainnet a perps-sourced
      // market must never be fed a bot price): a different or unknown price source excludes it, like an authority mismatch.
      if (m.priceSource?.kind !== "authority") { this.once(`${id}:ps`, `mark-bot: market ${id} price source is not Authority (${m.priceSource?.kind ?? "unknown"}-priced), takes no set_mark, excluded`); continue; }
      this.logged.delete(`${id}:missing`);
      const l = this.last.get(id);
      if (l && now - l.at < minInt) continue;
      due.push([id, src]);
    }
    if (!due.length) return done([]);

    const checks = due.flatMap(([, s]) => ((s.kind === "hl" || s.kind === "paper") && s.check ? [s.check] : []));
    const feedIds = [...new Set(checks.flatMap((c) => (c.kind === "pyth" ? [c.feedId] : [])))];
    const jupMints = [...new Set(checks.flatMap((c) => (c.kind === "jup" ? [c.mint] : [])))];
    const needHl = due.some(([, s]) => s.kind === "hl" || s.kind === "paper") || checks.some((c) => c.kind === "hl" || c.kind === "paper");
    const needPaper = due.some(([, s]) => s.kind === "paper") || checks.some((c) => c.kind === "paper");
    // All price sources are fetched at once, so one slow feed does not delay the others; each failure only affects the markets that use that feed.
    const [rHl, rPaper, rPyth, rJup] = await Promise.allSettled([
      needHl ? this.o.hlMids() : Promise.resolve(null),
      needPaper ? this.o.paperMarkets() : Promise.resolve(null),
      feedIds.length && this.o.pythPrices ? this.o.pythPrices(feedIds) : Promise.resolve(null),
      jupMints.length && this.o.jupPrices ? this.o.jupPrices(jupMints) : Promise.resolve(null),
    ]);
    const mids = rHl.status === "fulfilled" ? rHl.value : null;
    if (rHl.status === "rejected") this.once("hl", `mark-bot: Hyperliquid prices unavailable (${rHl.reason instanceof Error ? rHl.reason.message : "error"})`); else this.logged.delete("hl");
    const paper = rPaper.status === "fulfilled" ? rPaper.value : null;
    if (rPaper.status === "rejected") this.once("paper", `mark-bot: paper service unavailable (${rPaper.reason instanceof Error ? rPaper.reason.message : "error"})`); else this.logged.delete("paper");
    const pyth = rPyth.status === "fulfilled" ? rPyth.value : null;
    const jup = rJup.status === "fulfilled" ? rJup.value : null;
    if (feedIds.length) this.feedState("pyth", "Pyth", this.o.pythPrices ? rPyth : { status: "rejected", reason: Object.assign(new Error("no feed"), { code: "not_configured" }) });
    if (jupMints.length) this.feedState("jup", "Jupiter", this.o.jupPrices ? rJup : { status: "rejected", reason: Object.assign(new Error("no feed"), { code: "not_configured" }) });
    const nowSecs = now / 1000;

    const marks: MarketMark[] = [];
    for (const [id, src] of due) {
      let usd: number | null | undefined;
      if (src.kind === "hl") usd = mids?.get(src.coin);
      else if (src.kind === "fixed") usd = src.usd; // held price: re-posted on change or at the heartbeat like any other, so the mark never goes stale
      else if (src.kind === "paper") {
        const row = paper?.get(src.mint);
        const sol = mids?.get("SOL");
        usd = row && sol !== undefined ? paperUsd(row, sol) : null;
      }
      let q: bigint | null = null;
      if (usd !== undefined && usd !== null) { try { q = usdToMarkQ64(usd); } catch { q = null; } }
      if (q === null) {
        this.once(`${id}:price`, `mark-bot: no usable price for market ${id}, skipped`);
        // a checked market with no primary price must not keep showing an old "agree"
        if ((src.kind === "hl" || src.kind === "paper") && src.check) this.agree.set(id, { key: "unavailable:primary", state: "unavailable", reason: "primary" });
        continue;
      }
      this.clear(id);
      if ((src.kind === "hl" || src.kind === "paper") && src.check) {
        // OC-04: fail closed. Nothing below runs (clamp, heartbeat, post) unless the check source is present, fresh and within the deviation.
        const chk = checkUsd(src.check, { mids, paper, pyth, jup, nowSecs });
        const label = `${src.check.kind}`;
        if ("unavailable" in chk) {
          this.setAgreement(id, { key: `unavailable:${chk.unavailable}`, state: "unavailable", reason: chk.unavailable }, `mark-bot: market ${id} check source (${label}) unavailable (${chk.unavailable}), not posting`);
          continue;
        }
        const devBps = Math.abs((usd as number) / chk.usd - 1) * 10_000, max = maxDeviationBps(src);
        const dev = `${(devBps / 100).toFixed(2)}%`;
        if (!(devBps <= max)) {
          this.setAgreement(id, { key: "disagree", state: "disagree", primaryUsd: usd as number, checkUsd: chk.usd, deviationBps: devBps }, `mark-bot: market ${id} sources disagree (primary ${usd}, ${label} ${chk.usd}, deviation ${dev} > ${(max / 100).toFixed(2)}%), not posting`);
          continue;
        }
        this.setAgreement(id, { key: "agree", state: "agree", primaryUsd: usd as number, checkUsd: chk.usd, deviationBps: devBps }, `mark-bot: market ${id} sources agree again (primary ${usd}, ${label} ${chk.usd}, deviation ${dev}), posting resumes`);
      }
      // a far price is approached in bounded steps, one per post; in the slot of the stored mark nothing may move, so skip until the next tick
      q = clampMarkStep(q, markets.get(id), slot);
      if (q === null) continue;
      const l = this.last.get(id);
      if (l && l.q === q && now - l.at < beat) continue;
      marks.push({ marketId: id, markQ64: q });
    }
    if (!marks.length) return done([]);
    try { await this.o.send(marks); }
    catch (e) { this.o.log?.(`mark-bot: set_mark failed (${e instanceof Error ? e.message.split("\n")[0] : "error"})`); return done([]); }
    for (const m of marks) this.last.set(m.marketId, { q: m.markQ64, at: now });
    return done(marks.map((m) => m.marketId));
  }
}

/** Sends the marks as batched `set_mark` transactions (all markets share the signer as authority); splits by size. Returns the number of transactions. */
export async function sendMarks(conn: Connection, program: ZkProgram, signer: Keypair, marks: MarketMark[], log?: (m: string) => void): Promise<number> {
  const ixs: TransactionInstruction[] = [];
  for (const m of marks) ixs.push(...(await setMarkIx(program, { marketId: m.marketId, authority: signer.publicKey, markQ64: m.markQ64 })));
  const groups = chunkIxsBySize(signer.publicKey, ixs);
  for (const g of groups) await sendAndConfirmTransaction(conn, new Transaction().add(...g), [signer], { commitment: "confirmed" });
  log?.(`mark-bot: set_mark ok (${marks.length} market${marks.length === 1 ? "" : "s"}, ${groups.length} tx)`);
  return groups.length;
}

/**
 * The ready-made price feeds for the CLI (one Hyperliquid request, one paper request per tick). The check feeds exist only when their key is given:
 * Pyth through Hermes (`pythApiKey`, env PYTH_API_KEY) and Jupiter Price V3 (`jupApiKey`, env JUPITER_API_KEY).
 */
export function defaultFeeds(o: { hlUrl?: string; paperUrl: string; pythApiKey?: string; hermesUrl?: string; jupApiKey?: string }): Pick<MultiMarkBotOptions, "hlMids" | "paperMarkets" | "pythPrices" | "jupPrices"> {
  return {
    hlMids: async () => { const { hlFetchDefault, HL_DEFAULT_URL } = await import("../paper/hyperliquid.js"); return fetchHlMids(hlFetchDefault, o.hlUrl ?? HL_DEFAULT_URL); },
    paperMarkets: () => fetchPaperMarkets(o.paperUrl),
    pythPrices: o.pythApiKey ? async (feedIds) => {
      const { HermesClient } = await import("@pythnetwork/hermes-client");
      const hermes = new HermesClient(o.hermesUrl ?? "https://hermes.pyth.network", { accessToken: o.pythApiKey });
      const res = await hermes.getLatestPriceUpdates(feedIds, { parsed: true, encoding: "hex" }, { signal: AbortSignal.timeout(5_000) });
      const out = new Map<string, { usd: number; publishTime: number; conf?: number }>();
      for (const p of res.parsed ?? []) {
        const scale = 10 ** p.price.expo, usd = Number(p.price.price) * scale, conf = Number(p.price.conf) * scale;
        if (Number.isFinite(usd) && usd > 0) out.set(`0x${p.id.replace(/^0x/, "")}`.toLowerCase(), { usd, publishTime: p.price.publish_time, conf: Number.isFinite(conf) ? conf : Infinity });
      }
      return out;
    } : undefined,
    jupPrices: o.jupApiKey ? async (mints) => {
      const { Jupiter } = await import("../trade/jupiter.js");
      const prices = await new Jupiter({ apiKey: o.jupApiKey, timeoutMs: 5_000 }).getPrices(mints);
      const out = new Map<string, number>();
      for (const [mint, p] of Object.entries(prices ?? {})) if (p && typeof p.usdPrice === "number") out.set(mint, p.usdPrice);
      return out;
    } : undefined,
  };
}

/** Why the mark-bot must not start, or null: a check source whose key is not set could never agree, so every market using it would freeze. */
export function checkKeyProblem(sources: Map<number, MarketSource>, env: { PYTH_API_KEY?: string; JUPITER_API_KEY?: string }): string | null {
  const need = { pyth: [] as number[], jup: [] as number[] };
  for (const [id, s] of sources) if ((s.kind === "hl" || s.kind === "paper") && s.check && (s.check.kind === "pyth" || s.check.kind === "jup")) need[s.check.kind].push(id);
  if (need.pyth.length && !env.PYTH_API_KEY?.trim()) return `PYTH_API_KEY is required: market${need.pyth.length === 1 ? "" : "s"} ${need.pyth.join(",")} use a pyth check source (set it in deploy/zk-keeper.env)`;
  if (need.jup.length && !env.JUPITER_API_KEY?.trim()) return `JUPITER_API_KEY is required: market${need.jup.length === 1 ? "" : "s"} ${need.jup.join(",")} use a jup check source (set it in deploy/zk-keeper.env)`;
  return null;
}

/**
 * Which markets the keeper serves and which have a price source. `--sources` (or env ZK_MARKET_SOURCES) wins; the old `--market N [--mark-bot]`
 * is kept: with --mark-bot it is `N:hl:SOL`, without it the keeper only plays the market (no marks).
 */
export function resolveSources(flags: Record<string, string | true | undefined>, env: Record<string, string | undefined>): { sources: Map<number, MarketSource>; marketIds: number[] } {
  const spec = typeof flags.sources === "string" ? flags.sources : env.ZK_MARKET_SOURCES?.trim() ? env.ZK_MARKET_SOURCES : undefined;
  if (spec !== undefined) { const sources = parseSources(spec); return { sources, marketIds: [...sources.keys()] }; }
  if (typeof flags.market !== "string") throw new Error("--sources (or ZK_MARKET_SOURCES) or --market is required");
  const id = Number(flags.market);
  if (!Number.isInteger(id) || id < 0 || id > 0xffff_ffff) throw new Error("bad --market");
  const sources = new Map<number, MarketSource>();
  if (flags["mark-bot"]) sources.set(id, { kind: "hl", coin: "SOL" });
  return { sources, marketIds: [id] };
}

export { accountPda };

/**
 * Why the keeper must not start, or null. Pyth-priced markets need PYTH_API_KEY: without it the keeper can only wait for Pyth's own sponsored
 * updates, which come too seldom for fills and forfeits (they take a price at most 30 s old), so requests and liquidations would stall.
 */
export function pythKeyProblem(sources: Map<number, MarketSource>, markets: Map<number, ZkMarketView>, apiKey: string | undefined): string | null {
  if (apiKey?.trim()) return null;
  const ids = new Set<number>();
  for (const [id, s] of sources) if (s.kind === "pyth") ids.add(id);
  for (const [id, m] of markets) if (m.priceSource?.kind === "pyth") ids.add(id);
  if (!ids.size) return null;
  const list = [...ids].sort((a, b) => a - b).join(",");
  return `PYTH_API_KEY is required: market${ids.size === 1 ? "" : "s"} ${list} ${ids.size === 1 ? "is" : "are"} Pyth-priced (set it in deploy/zk-keeper.env)`;
}
