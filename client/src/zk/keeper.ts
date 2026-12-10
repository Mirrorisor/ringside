/**
 * ZK private-perps keeper and devnet mark-bot.
 *
 * PUBLIC DATA ONLY. Everything here works from public `ZkMarket` / `ZkAccount` fields (status, request slot, range edges, expiry,
 * out-of-range clock, snapshotted windows). It never needs, receives or logs a position's side, size, secret or salt, and there is
 * no code path that could: the account's commitment and memo are not even read.
 *
 * What the program requires of a keeper (programs/ringside_zk_perps/src/lib.rs):
 *   fill_open   PendingOpen, slot >= request_slot + fill_delay. A fresh price observed AFTER the request (price slot > request_slot) fills it;
 *               a stale / not-newer price errors until `earliest + 4 * max_mark_age_slots`, after which the call refunds, so we call then too.
 *   fill_close  PendingClose, slot >= request_slot + fill_delay, fresh price newer than the request.
 *   mark_out_of_range  Open/PendingClose. Starts the clock when out of range (or expired); resets it when back in range; RESTARTS the clock
 *               if the last observation (`oor_price_slot`) is more than max_mark_age_slots older than the current price slot.
 *   forfeit     needs the clock started, grace (the account's OWN `grace_slots`) elapsed, still out of range, AND the last observation within
 *               max_mark_age_slots of the current price slot; otherwise it resets and returns Ok (we would pay for a no-op), so we only plan
 *               it when it would really forfeit.
 *   sweep       Closed after settle_window_secs, Forfeited after claim_window_secs (the account's snapshots), measured from closed_ts, strictly after.
 */
import { Keypair, PublicKey, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import type { Connection, TransactionInstruction } from "@solana/web3.js";
import { getAccount } from "@solana/spl-token";
import {
  crankFundingIx, fillCloseIx, fillOpenIx, forfeitIx, markOutOfRangeIx, setMarkIx, sweepIx, vaultPda, marketPda, accountPda,
} from "./program.js";
import type { ZkProgram } from "./program.js";

// ---- public views ---------------------------------------------------------------------------------------------------------------
export type ZkStatus = "PendingOpen" | "Open" | "PendingClose" | "Closed" | "Forfeited" | "Done";

/** The public market fields the keeper uses. Slots and timestamps fit a JS number; prices and rates are bigint. */
export interface ZkMarketView {
  id: number;
  authority?: PublicKey;
  usdcMint: PublicKey;
  priceSource?: { kind: "authority" } | { kind: "perps"; key: PublicKey };
  maxMarkAgeSlots: number;
  fillDelaySlots: number;
  openWindowSlots: number;
  ratePerHour: bigint;
  lastFundingTs: number;
  markQ64?: bigint;
  markSlot?: number;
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
}

export interface Action { kind: "fillOpen" | "fillClose" | "observe" | "forfeit" | "sweep" | "crank"; account?: PublicKey }
export interface PlanState { slot: number; now: number; mark: bigint; markSlot: number; market: ZkMarketView; accounts: ZkAccountView[] }

/** Call crank_funding when the market accrues funding and the index is older than this (seconds). */
export const CRANK_AFTER_SECS = 300;

// ---- pure decision logic --------------------------------------------------------------------------------------------------------
/**
 * Decides this pass's actions from public state alone. PURE: no I/O, no clock, no randomness; the same state gives the same plan, and a plan
 * computed from re-read state never repeats an action that already took effect (the status or the clock fields it keys on have changed).
 */
export function planActions(s: PlanState): Action[] {
  const { slot, now, mark, markSlot, market: m } = s;
  const out: Action[] = [];
  const maxAge = m.maxMarkAgeSlots;
  const half = Math.floor(maxAge / 2);
  // The program's `current_mark` errors on a mark older than max_mark_age_slots or from the future, or outside [1, 2^96).
  const markFresh = mark >= 1n && mark < 1n << 96n && slot >= markSlot && slot - markSlot <= maxAge;

  if (m.ratePerHour > 0n && now - m.lastFundingTs >= CRANK_AFTER_SECS) out.push({ kind: "crank" });

  for (const a of s.accounts) {
    switch (a.status) {
      case "PendingOpen": {
        const earliest = a.requestSlot + m.fillDelaySlots;
        if (slot < earliest) break;
        const deadline = earliest + maxAge * 4;
        if ((markFresh && markSlot > a.requestSlot) || slot >= deadline) out.push({ kind: "fillOpen", account: a.address });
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
        if (!markFresh) break;
        if (a.status === "PendingClose" && slot >= a.requestSlot + m.fillDelaySlots && markSlot > a.requestSlot) {
          out.push({ kind: "fillClose", account: a.address });
          break;
        }
        const oor = mark < a.lo || mark > a.hi || now > a.rangeExpiry;
        const lastObs = Math.max(0, markSlot - a.oorPriceSlot);
        if (oor) {
          const graceElapsed = a.outOfRangeSince !== 0 && slot - a.outOfRangeSince >= a.graceSlots;
          if (graceElapsed && lastObs <= maxAge) out.push({ kind: "forfeit", account: a.address });
          else if (a.outOfRangeSince === 0 || lastObs >= half) out.push({ kind: "observe", account: a.address });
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
const PRIORITY: Record<Action["kind"], number> = { crank: 0, forfeit: 1, observe: 1, fillOpen: 2, fillClose: 2, sweep: 3 };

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
/**
 * USD price -> the market's Q64 mark units. PILOT CONVENTION: `mark_q64 = round(usd x 2^64)`, i.e. the pilot quotes SOL in USD and the
 * position unit is USD-margined. The program is unit-agnostic: it only compares marks with entries, ranges and bands and prices PnL as a
 * ratio, so any unit works as long as entry and mark share it. The program requires 1 <= mark < 2^96, so usd must be in [2^-64, 2^32).
 * Precision: `usd` is a double (53 bits), so the result carries the double's precision, which is far finer than any quote.
 */
export function usdToMarkQ64(usd: number): bigint {
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0) throw new Error(`invalid price: ${String(usd)}`);
  const q = BigInt(Math.round(usd * 2 ** 64));
  if (q < 1n || q >= 1n << 96n) throw new Error(`price out of range for a Q64 mark: ${usd}`);
  return q;
}

// ---- mark-bot (devnet Authority source only) ------------------------------------------------------------------------------------
export const MARK_INTERVAL_MS = 20_000;
export const MARK_HEARTBEAT_MS = 40_000;
export type MarkTick = "set" | "rate-limited" | "unchanged" | "fetch-failed" | "send-failed";

export interface MarkBotOptions {
  /** Returns the USD price (SOL mid). Throwing, NaN, zero or negative all count as a failed fetch. */
  fetchUsd: () => Promise<number>;
  /** Sends `set_mark(markQ64)`. */
  send: (markQ64: bigint) => Promise<void>;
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
  constructor(private o: MarkBotOptions) {}
  async tick(): Promise<MarkTick> {
    const now = (this.o.nowMs ?? Date.now)();
    if (now - this.lastAt < (this.o.minIntervalMs ?? MARK_INTERVAL_MS)) return "rate-limited";
    let q: bigint;
    try { q = usdToMarkQ64(await this.o.fetchUsd()); }
    catch (e) { this.o.log?.(`mark-bot: no usable price (${e instanceof Error ? e.message : "fetch failed"})`); return "fetch-failed"; }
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

/** Anchor-decoded `ZkMarket` -> view. */
export function marketView(raw: any): ZkMarketView {
  const ps = raw.priceSource;
  return {
    id: raw.id, authority: raw.authority, usdcMint: raw.usdcMint,
    priceSource: ps.authority !== undefined ? { kind: "authority" } : { kind: "perps", key: ps.perpsMarket[0] },
    maxMarkAgeSlots: n(raw.maxMarkAgeSlots), fillDelaySlots: n(raw.fillDelaySlots), openWindowSlots: n(raw.openWindowSlots),
    ratePerHour: b(raw.ratePerHour), lastFundingTs: n(raw.lastFundingTs), markQ64: b(raw.markQ64), markSlot: n(raw.markSlot),
  };
}
/** Anchor-decoded `ZkAccount` -> view (commitment and memo are deliberately not carried). */
export function accountView(address: PublicKey, raw: any): ZkAccountView {
  return {
    address, owner: raw.owner, accountId: b(raw.accountId), status: statusOf(raw.status),
    requestSlot: n(raw.requestSlot), graceSlots: n(raw.graceSlots), outOfRangeSince: n(raw.outOfRangeSince), oorPriceSlot: n(raw.oorPriceSlot),
    rangeExpiry: n(raw.rangeExpiry), lo: b(raw.lo), hi: b(raw.hi), closedTs: n(raw.closedTs),
    claimWindowSecs: n(raw.claimWindowSecs), settleWindowSecs: n(raw.settleWindowSecs),
  };
}

/** Errors that mean another keeper (or time) got there first: expected, never fatal. */
export const BENIGN_ERRORS = ["WrongStatus", "NotOutOfRange", "GraceNotElapsed", "FillTooEarly", "PriceNotNewer", "StaleMark"] as const;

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
}
export interface RunResult { planned: Action[]; sent: number; noops: number; failed: number }

/** Checks the reward account: a token account of the market mint, owned by the keeper, and not the vault. */
export async function checkKeeperUsdc(conn: Connection, program: ZkProgram, market: ZkMarketView, signer: PublicKey, keeperUsdc: PublicKey): Promise<void> {
  if (keeperUsdc.equals(vaultPda(program.programId, marketPda(program.programId, market.id)))) throw new Error("keeper reward account cannot be the vault");
  const acc = await getAccount(conn, keeperUsdc);
  if (!acc.mint.equals(market.usdcMint)) throw new Error("keeper reward account is not a token account of the market mint");
  if (!acc.owner.equals(signer)) throw new Error("keeper reward account is not owned by the keeper");
}

async function build(program: ZkProgram, market: ZkMarketView, a: Action, accts: Map<string, ZkAccountView>, keeperUsdc: PublicKey): Promise<TransactionInstruction[]> {
  const base = { marketId: market.id, remaining: market.priceSource?.kind === "perps" ? [market.priceSource.key] : undefined };
  if (a.kind === "crank") return crankFundingIx(program, base);
  const v = accts.get(a.account!.toBase58())!;
  const acct = { ...base, owner: v.owner!, accountId: v.accountId! };
  switch (a.kind) {
    case "fillOpen": return fillOpenIx(program, { ...acct, ownerUsdc: await ownerUsdc(program, market, v) });
    case "fillClose": return fillCloseIx(program, acct);
    case "observe": return markOutOfRangeIx(program, acct);
    case "forfeit": return forfeitIx(program, { ...acct, keeperUsdc });
    case "sweep": return sweepIx(program, acct);
    default: throw new Error(`unknown action ${a.kind}`);
  }
}
async function ownerUsdc(program: ZkProgram, market: ZkMarketView, v: ZkAccountView): Promise<PublicKey> {
  // fill_open refunds to the owner's USDC account: the associated token account of the market mint.
  const { getAssociatedTokenAddressSync } = await import("@solana/spl-token");
  return getAssociatedTokenAddressSync(market.usdcMint, v.owner!, true);
}

/**
 * One keeper pass: re-reads the market and its accounts (so a restart or a racing keeper just sees newer state), plans, executes.
 * WrongStatus / NotOutOfRange / GraceNotElapsed / FillTooEarly (and the price-timing errors) are no-ops, not failures.
 */
export async function runOnce(conn: Connection, program: ZkProgram, marketId: number, signer: Keypair, opts: RunOptions): Promise<RunResult> {
  const log = opts.log ?? (() => {});
  const marketKey = marketPda(program.programId, marketId);
  const ac = (program.account as any);
  const mv = marketView(await ac.zkMarket.fetch(marketKey));
  if (mv.priceSource?.kind !== "authority") throw new Error("keeper pilot supports Authority-priced markets only (perps-source marks arrive in Part 3)");
  const accs = (await ac.zkAccount.all([{ memcmp: { offset: 8, bytes: marketKey.toBase58() } }])) as { publicKey: PublicKey; account: unknown }[];
  const views = accs.map((x) => accountView(x.publicKey, x.account));
  const slot = await conn.getSlot("confirmed");
  const now = (await conn.getBlockTime(slot)) ?? Math.floor(Date.now() / 1000);
  opts.backoff?.beginPass();
  const planned = selectActions(planActions({ slot, now, mark: mv.markQ64 ?? 0n, markSlot: mv.markSlot ?? 0, market: mv, accounts: views }), opts.backoff, opts.maxActions ?? 20);
  const byKey = new Map(views.map((v) => [v.address.toBase58(), v]));
  const res: RunResult = { planned, sent: 0, noops: 0, failed: 0 };
  if (planned.some((a) => a.kind === "forfeit")) await checkKeeperUsdc(conn, program, mv, signer.publicKey, opts.keeperUsdc);
  for (const a of planned) {
    const tag = `${a.kind}${a.account ? ` ${short(a.account)}` : ""}`;
    try {
      const tx = new Transaction().add(...(await build(program, mv, a, byKey, opts.keeperUsdc)));
      await sendAndConfirmTransaction(conn, tx, [signer], { commitment: "confirmed" });
      res.sent++;
      if (a.account) opts.backoff?.record(a.account, false);
      log(`ok ${tag}`);
    } catch (e) {
      if (isBenign(e, program)) { res.noops++; if (a.account) opts.backoff?.record(a.account, false); log(`noop ${tag}`); }
      else {
        res.failed++;
        const tripped = a.account ? opts.backoff?.record(a.account, true) : false;
        log(`fail ${tag}: ${e instanceof Error ? e.message.split("\n")[0] : "error"}${tripped ? ` (skipping it for ${BACKOFF_PASSES} passes)` : ""}`);
      }
    }
  }
  return res;
}

/** Wires the mark-bot to a market: signer must be the market authority. Devnet builds only (the program rejects set_mark elsewhere). */
export function makeMarkBot(conn: Connection, program: ZkProgram, marketId: number, signer: Keypair, o: { fetchUsd?: () => Promise<number>; log?: (m: string) => void } = {}): MarkBot {
  return new MarkBot({
    fetchUsd: o.fetchUsd ?? (() => hyperliquidSolUsd()),
    log: o.log,
    send: async (markQ64) => {
      const tx = new Transaction().add(...(await setMarkIx(program, { marketId, authority: signer.publicKey, markQ64 })));
      await sendAndConfirmTransaction(conn, tx, [signer], { commitment: "confirmed" });
      o.log?.(`mark-bot: set_mark ok`);
    },
  });
}

export { accountPda };
