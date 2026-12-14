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
import { readFileSync } from "node:fs";
import { utils } from "@coral-xyz/anchor";
import { Keypair, PublicKey, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import type { Connection, TransactionInstruction } from "@solana/web3.js";
import { getAccount, getAssociatedTokenAddressSync } from "@solana/spl-token";
import {
  crankFundingIx, fillCloseIx, fillOpenIx, forfeitIx, markOutOfRangeIx, setMarkIx, sweepIx, vaultPda, marketPda, accountPda,
} from "./program.js";
import { PRICE_READ_CU } from "./program.js";
import type { ZkProgram } from "./program.js";
import { V1_DEFAULT_LOADED_BYTES, V1_MAX_ACCOUNTS, V1_MAX_BYTES, V1_MAX_CU, isV1Unsupported, sendV1, simulateV1, v1AccountCount, withoutBudgetIxs } from "./v1.js";
import type { V1Limits } from "./v1.js";
import { usdToMarkQ64, parseSources, paperUsd, hlMids as fetchHlMids, fetchPaperMarkets } from "./sources.js";
import type { MarketSource, PaperRow } from "./sources.js";
import { pythFeedAccount, readPythMark, pythFresh, feedIdHex, PYTH_FILL_MAX_AGE_SECS } from "./pythmark.js";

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
/** `markTs`: Pyth markets only, the price's publish time; it must pass the program's age check, and fills need it to be after the request. */
export interface PlanState { slot: number; now: number; mark: bigint; markSlot: number; markTs?: number; market: ZkMarketView; accounts: ZkAccountView[] }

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

  for (const a of s.accounts) {
    switch (a.status) {
      case "PendingOpen": {
        const earliest = a.requestSlot + m.fillDelaySlots;
        if (slot < earliest) break;
        const deadline = earliest + maxAge * 4;
        if ((fillFresh && newer(a)) || slot >= deadline) out.push({ kind: "fillOpen", account: a.address });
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
        if (a.status === "PendingClose" && fillFresh && slot >= a.requestSlot + m.fillDelaySlots && newer(a)) {
          out.push({ kind: "fillClose", account: a.address });
          break;
        }
        const oor = mark < a.lo || mark > a.hi || now > a.rangeExpiry;
        const lastObs = Math.max(0, markSlot - a.oorPriceSlot);
        if (oor) {
          const graceElapsed = a.outOfRangeSince !== 0 && slot - a.outOfRangeSince >= a.graceSlots;
          if (graceElapsed && lastObs <= maxAge && fillFresh) out.push({ kind: "forfeit", account: a.address });
          // Every new price slot is observed while the clock runs: the program restarts the clock when two observed prices are more than
          // max_mark_age_slots apart, and prices do not come at even intervals, so skipping one (as "every maxAge/2" did) can let the
          // next one land too late and restart a grace period that was really continuous.
          else if (a.outOfRangeSince === 0 || markSlot > a.oorPriceSlot) out.push({ kind: "observe", account: a.address });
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
// `usdToMarkQ64` lives in sources.ts (the one conversion); re-exported for compatibility.
export { usdToMarkQ64 };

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
  /** Transactions in flight at once for one market (default SEND_CONCURRENCY). */
  concurrency?: number;
  /** Send as v1 transactions through this RPC (cheaper positions PR 6). A cluster that refuses v1 falls back to legacy for the rest of the pass. */
  v1?: { rpcUrl: string; priorityFeeLamports?: bigint };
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
  const base = { marketId: market.id, remaining: priceAccounts(market) };
  if (a.kind === "crank") return crankFundingIx(program, base);
  const v = accts.get(a.account!.toBase58())!;
  const acct = { ...base, owner: v.owner!, accountId: v.accountId! };
  switch (a.kind) {
    case "fillOpen": return fillOpenIx(program, { ...acct, ownerUsdc: await ownerUsdc(program, market, v) });
    case "fillClose": return fillCloseIx(program, acct);
    case "observe": return markOutOfRangeIx(program, acct);
    // Observed in the same transaction: forfeit checks the gap from the last observation to the price it reads, so a new price that
    // landed after the plan would otherwise turn the forfeit into a clock reset (which returns Ok and looks like success).
    case "forfeit": return [...(await markOutOfRangeIx(program, acct)), ...(await forfeitIx(program, { ...acct, keeperUsdc }))];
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
  const views = accs.map((x) => accountView(x.publicKey, x.account));
  const { slot, now } = await chainClock(conn); // read after the market and its price, so the slot is never older than the price
  opts.backoff?.beginPass();
  return executeMarket(conn, program, mv, views, slot, now, signer, opts.keeperUsdc, opts);
}

async function executeMarket(conn: Connection, program: ZkProgram, mv: ZkMarketView, views: ZkAccountView[], slot: number, now: number, signer: Keypair, keeperUsdc: PublicKey, opts: RunOptions): Promise<RunResult> {
  const log = opts.log ?? (() => {});
  const tagM = `m${mv.id} `;
  let planned = selectActions(planActions({ slot, now, mark: mv.markQ64 ?? 0n, markSlot: mv.markSlot ?? 0, markTs: mv.markTs, market: mv, accounts: views }), opts.backoff, opts.maxActions ?? 20);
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
  // Proofless actions are small, so they go several to a legacy transaction (cheaper positions PR 3). Each batch is simulated first; when it fails, every
  // action in it is simulated alone and only the ones that fail alone are dropped, so a failing action never takes a fill that would succeed down with it.
  const items: KeeperItem[] = [];
  for (const a of planned) {
    try { items.push({ action: a, ixs: await build(program, mv, a, byKey, keeperUsdc) }); }
    catch (e) { record(a, e); }
  }
  const txOf = (ixs: TransactionInstruction[]) => new Transaction().add(...ixs);
  const legacy: BatchDeps = {
    pack: (xs) => packActions(signer.publicKey, xs),
    simulate: async (ixs) => {
      const r = await conn.simulateTransaction(txOf(ixs), [signer]);
      return r.value.err ? Object.assign(new Error(`simulation failed: ${JSON.stringify(r.value.err)}`), { logs: r.value.logs ?? [] }) : null;
    },
    send: async (ixs) => { await sendAndConfirmTransaction(conn, txOf(ixs), [signer], { commitment: "confirmed" }); },
    concurrency: opts.concurrency ?? SEND_CONCURRENCY,
    done: (a, e) => record(a, e),
  };
  if (!opts.v1) await runBatched(items, legacy);
  else {
    const v = opts.v1;
    const pyth = mv.priceSource?.kind === "pyth";
    const limitsOf = (ixs: TransactionInstruction[]): V1Limits => ({ computeUnitLimit: keeperCuLimit(ixs, pyth), loadedAccountsDataSizeLimit: V1_DEFAULT_LOADED_BYTES, priorityFeeLamports: v.priorityFeeLamports });
    await runV1WithFallback(items, {
      pack: (xs) => packActionsV1(signer.publicKey, xs, pyth),
      simulate: (ixs) => simulateV1(v.rpcUrl, ixs, [signer], limitsOf(ixs)),
      send: async (ixs) => { await sendV1(v.rpcUrl, ixs, [signer], limitsOf(ixs)); },
      concurrency: opts.concurrency ?? SEND_CONCURRENCY,
      done: (a, e) => record(a, e),
      unsupported: isV1Unsupported,
    }, legacy, (m) => log(`${tagM}${m}`));
  }
  function record(a: Action, e: unknown) {
    const tag = `${tagM}${a.kind}${a.account ? ` ${short(a.account)}` : ""}`;
    if (e === null) { res.sent++; if (a.account) opts.backoff?.record(a.account, false); log(`ok ${tag}`); return; }
    if (isBenign(e, program)) { res.noops++; if (a.account) opts.backoff?.record(a.account, false); log(`noop ${tag}`); return; }
    res.failed++;
    const tripped = a.account ? opts.backoff?.record(a.account, true) : false;
    log(`fail ${tag}: ${e instanceof Error ? e.message.split("\n")[0] : "error"}${tripped ? ` (skipping it for ${BACKOFF_PASSES} passes)` : ""}`);
  }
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

// ---- batching proofless actions (cheaper positions PR 3) ------------------------------------------------------------------------
/** One planned action and the instructions that carry it. An action's instructions always stay in one transaction. */
export interface KeeperItem { action: Action; ixs: TransactionInstruction[] }

/** Order inside a batch: fills of pending closes before any observation or forfeit, so a close request never loses to a forfeit in the same transaction. */
const BATCH_ORDER: Record<Action["kind"], number> = { crank: 0, fillClose: 1, fillOpen: 2, observe: 3, forfeit: 3, sweep: 4 };

/**
 * Packs actions (plan order, then fills of closes ahead of observations and forfeits) into the fewest greedy legacy transactions under `maxBytes`.
 * An action whose own instructions do not fit gets a transaction of its own, which the send then refuses like any oversized transaction.
 */
export function packActions(payer: PublicKey, items: readonly KeeperItem[], maxBytes: number = MAX_TX_BYTES): KeeperItem[][] {
  const sorted = items.map((x, i) => ({ x, i })).sort((p, q) => BATCH_ORDER[p.x.action.kind] - BATCH_ORDER[q.x.action.kind] || p.i - q.i).map((p) => p.x);
  const out: KeeperItem[][] = [];
  let cur: KeeperItem[] = [];
  for (const it of sorted) {
    if (cur.length && legacyTxSize(payer, [...cur, it].flatMap((c) => c.ixs)) > maxBytes) { out.push(cur); cur = []; }
    cur.push(it);
  }
  if (cur.length) out.push(cur);
  return out;
}

export interface BatchDeps {
  pack: (items: KeeperItem[]) => KeeperItem[][];
  /** Null when the instructions would succeed together, else the error (with logs). */
  simulate: (ixs: TransactionInstruction[]) => Promise<unknown>;
  send: (ixs: TransactionInstruction[]) => Promise<void>;
  concurrency: number;
  /** Called once per action: null on success, else its error. */
  done: (a: Action, err: unknown) => void;
  /** An error that means the transaction format itself was refused: runBatched stops and throws it, leaving the rest unreported. */
  unsupported?: (e: unknown) => boolean;
}

/**
 * Sends the items in packed batches. A batch of one is sent as is (the send's own preflight reports its error). A bigger batch is simulated first:
 * if that fails, each action is simulated alone, the ones that fail alone are reported and dropped, and the rest are packed and sent again.
 * A batch whose send fails after a clean simulation (a race) falls back to one transaction per action, so no action is lost to another's failure.
 */
export async function runBatched(items: KeeperItem[], d: BatchDeps): Promise<void> {
  const fatal = (e: unknown) => { if (e && d.unsupported?.(e)) throw e; return e; };
  const sendOne = async (it: KeeperItem) => { try { await d.send(it.ixs); d.done(it.action, null); } catch (e) { d.done(it.action, fatal(e)); } };
  const sendBatch = async (batch: KeeperItem[], retry: boolean): Promise<void> => {
    if (batch.length === 1) return sendOne(batch[0]);
    const ixs = batch.flatMap((b) => b.ixs);
    const simErr = fatal(await d.simulate(ixs).catch((e) => e));
    if (simErr === null || simErr === undefined) {
      try { await d.send(ixs); for (const b of batch) d.done(b.action, null); return; }
      catch (e) { fatal(e); for (const b of batch) await sendOne(b); return; }
    }
    if (!retry) { for (const b of batch) await sendOne(b); return; }
    const ok: KeeperItem[] = [];
    for (const b of batch) {
      const e = fatal(await d.simulate(b.ixs).catch((x) => x));
      if (e === null || e === undefined) ok.push(b); else d.done(b.action, e);
    }
    for (const again of d.pack(ok)) await sendBatch(again, false);
  };
  await forEachLimited(d.pack(items), d.concurrency, (b) => sendBatch(b, true));
}

// ---- v1 keeper transactions (cheaper positions PR 6) ----------------------------------------------------------------------------
/**
 * Compute per action, from #65's local measurements (docs/zk-compute.md) with a fifth on top. A forfeit carries its observation. Sweep was not
 * measured and is set from the closest measured action (close_account plus a transfer), inferred until devnet measures it.
 */
const KEEPER_ACTION_CU: Record<string, number> = { fillOpen: 15_400, fillClose: 12_000, observe: 9_000, forfeit: 27_000, sweep: 18_000, crank: 7_000 };
/** Compute for a set of keeper instructions: each program instruction at its kind's measured cost, plus a price read each on a Pyth market. */
export function keeperCuLimit(ixs: TransactionInstruction[], pyth: boolean, perIx: number = 27_000): number {
  const n = withoutBudgetIxs(ixs).length;
  return Math.min(V1_MAX_CU, Math.max(1, n * (perIx + (pyth ? PRICE_READ_CU : 0))));
}
function itemCu(it: KeeperItem, pyth: boolean): number {
  const n = withoutBudgetIxs(it.ixs).length;
  return (KEEPER_ACTION_CU[it.action.kind] ?? 27_000) + n * (pyth ? PRICE_READ_CU : 0);
}

/**
 * An upper bound on a one-signer v1 transaction's size: signature, version, header, the full config (limits and fee), blockhash, counts, the
 * account keys, and per instruction its 4-byte header, account indexes and data.
 */
export function v1SizeBound(payer: PublicKey, ixs: TransactionInstruction[]): number {
  const body = withoutBudgetIxs(ixs);
  return 64 + 1 + 3 + 4 + 16 + 32 + 2 + v1AccountCount(payer, body) * 32 + body.reduce((s, ix) => s + 4 + ix.keys.length + ix.data.length, 0);
}

/** Packs actions into v1 transactions: within 4,096 bytes, 64 accounts and the compute cap, same order rule as packActions. */
export function packActionsV1(payer: PublicKey, items: readonly KeeperItem[], pyth: boolean): KeeperItem[][] {
  const sorted = packActions(payer, items, Infinity).flat();
  const fits = (list: KeeperItem[]) => {
    const ixs = list.flatMap((x) => x.ixs);
    return v1SizeBound(payer, ixs) <= V1_MAX_BYTES && v1AccountCount(payer, ixs) <= V1_MAX_ACCOUNTS && list.reduce((c, x) => c + itemCu(x, pyth), 0) <= V1_MAX_CU;
  };
  const out: KeeperItem[][] = [];
  let cur: KeeperItem[] = [];
  for (const it of sorted) {
    if (cur.length && !fits([...cur, it])) { out.push(cur); cur = []; }
    cur.push(it);
  }
  if (cur.length) out.push(cur);
  return out;
}

/**
 * Sends each v1 batch through runBatched. When the cluster refuses the v1 format, that batch's unreported actions, and every batch after it,
 * go through `legacy` instead, so a cluster without v1 costs one refused send and nothing more.
 */
export async function runV1WithFallback(items: KeeperItem[], v1: BatchDeps, legacy: BatchDeps, log: (m: string) => void = () => {}): Promise<void> {
  let on = true;
  const reported = new Set<KeeperItem>();
  const byAction = new Map(items.map((it) => [it.action, it]));
  const deps: BatchDeps = { ...v1, concurrency: 1, done: (a, e) => { const it = byAction.get(a); if (it) reported.add(it); v1.done(a, e); } };
  await forEachLimited(v1.pack(items), v1.concurrency, async (batch) => {
    if (on) {
      try { await runBatched(batch, { ...deps, pack: (xs) => (xs.length === batch.length ? [batch] : v1.pack(xs)) }); return; }
      catch (e) {
        if (!v1.unsupported?.(e)) throw e;
        if (on) log("v1 transactions refused by this cluster; sending legacy for the rest of the pass");
        on = false;
      }
    }
    await runBatched(batch.filter((it) => !reported.has(it)), { ...legacy, concurrency: 1 });
  });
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
  const [{ markets, missing }, rows] = await Promise.all([
    fetchMarkets(conn, program, ids),
    conn.getProgramAccounts(program.programId, { commitment: "confirmed", filters: [{ memcmp: { offset: 0, bytes: utils.bytes.bs58.encode(Uint8Array.from(disc)) } }] }),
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
  for (const [key, id] of wanted) accounts.set(id, (grouped.get(key) ?? []).map((x) => accountView(x.address, x.raw)));
  const now = (await conn.getBlockTime(slot)) ?? Math.floor(Date.now() / 1000);
  return { slot, now, markets, accounts, missing };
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
export interface PassOptions { log?: (m: string) => void; maxActions?: number; backoff?: KeeperBackoff; sources?: Map<number, MarketSource>; v1?: RunOptions["v1"] }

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
    try { out.set(id, await executeMarket(conn, program, mv, scan.accounts.get(id) ?? [], scan.slot, scan.now, signer, keeperUsdc, { keeperUsdc, log: opts.log, maxActions: opts.maxActions, backoff: opts.backoff, v1: opts.v1 })); }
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
      (a.status === "PendingOpen" || a.status === "PendingClose") && scan.slot >= a.requestSlot + m.fillDelaySlots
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
/** Serialized size of a legacy transaction with one signer, or Infinity past web3.js's own limit. */
export function legacyTxSize(payer: PublicKey, list: TransactionInstruction[]): number {
  const tx = new Transaction({ feePayer: payer, recentBlockhash: "11111111111111111111111111111111" });
  tx.add(...list);
  try { return tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length; } catch { return Infinity; } // web3.js throws past 1232
}

export function chunkIxsBySize(payer: PublicKey, ixs: TransactionInstruction[], maxBytes: number = MAX_TX_BYTES): TransactionInstruction[][] {
  const size = (list: TransactionInstruction[]) => legacyTxSize(payer, list);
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
  /** Sends every given mark (one batch; the sender splits by size). Throwing means none is recorded as posted. */
  send: (marks: MarketMark[]) => Promise<void>;
  nowMs?: () => number;
  minIntervalMs?: number;
  heartbeatMs?: number;
  log?: (m: string) => void;
}

/**
 * Posts the due marks of all configured markets in one batch. Per market: at most one post per interval, an unchanged price only re-posts at the
 * heartbeat, a missing/stale/failed price skips only that market, and a market whose authority is not the signer, or whose price source is not Authority, is excluded (logged once).
 */
export class MultiMarkBot {
  private last = new Map<number, { q: bigint; at: number }>();
  private logged = new Set<string>();
  constructor(private o: MultiMarkBotOptions) {}
  private once(key: string, msg: string): void { if (!this.logged.has(key)) { this.logged.add(key); this.o.log?.(msg); } }
  private clear(id: number): void { for (const k of [...this.logged]) if (k.startsWith(`${id}:`)) this.logged.delete(k); }

  async tick(markets: Map<number, { authority?: PublicKey; priceSource?: { kind: string } }>): Promise<{ posted: number[] }> {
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
    if (!due.length) return { posted: [] };

    let mids: Map<string, number> | null = null;
    if (due.some(([, s]) => s.kind === "hl" || s.kind === "paper")) try { mids = await this.o.hlMids(); } catch (e) { this.once("hl", `mark-bot: Hyperliquid prices unavailable (${e instanceof Error ? e.message : "error"})`); }
    if (mids) this.logged.delete("hl");
    let paper: Map<string, PaperRow> | null = null;
    if (due.some(([, s]) => s.kind === "paper")) {
      try { paper = await this.o.paperMarkets(); this.logged.delete("paper"); } catch (e) { this.once("paper", `mark-bot: paper service unavailable (${e instanceof Error ? e.message : "error"})`); }
    }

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
      if (q === null) { this.once(`${id}:price`, `mark-bot: no usable price for market ${id}, skipped`); continue; }
      this.clear(id);
      const l = this.last.get(id);
      if (l && l.q === q && now - l.at < beat) continue;
      marks.push({ marketId: id, markQ64: q });
    }
    if (!marks.length) return { posted: [] };
    try { await this.o.send(marks); }
    catch (e) { this.o.log?.(`mark-bot: set_mark failed (${e instanceof Error ? e.message.split("\n")[0] : "error"})`); return { posted: [] }; }
    for (const m of marks) this.last.set(m.marketId, { q: m.markQ64, at: now });
    return { posted: marks.map((m) => m.marketId) };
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

/** The ready-made price feeds for the CLI (one Hyperliquid request, one paper request per tick). */
export function defaultFeeds(o: { hlUrl?: string; paperUrl: string }): Pick<MultiMarkBotOptions, "hlMids" | "paperMarkets"> {
  return {
    hlMids: async () => { const { hlFetchDefault, HL_DEFAULT_URL } = await import("../paper/hyperliquid.js"); return fetchHlMids(hlFetchDefault, o.hlUrl ?? HL_DEFAULT_URL); },
    paperMarkets: () => fetchPaperMarkets(o.paperUrl),
  };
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
  return `PYTH_API_KEY is required: market${ids.size === 1 ? "" : "s"} ${list} ${ids.size === 1 ? "is" : "are"} Pyth-priced (set it in deploy/zk.env)`;
}

/** Most actions one market's pass sends when v1 is on: about two full v1 transactions of fills (29 each, per #65). */
export const V1_MAX_ACTIONS = 60;

/** v1 settings from the CLI flag or env: off unless --v1 or ZK_KEEPER_V1=1; the flat fee from ZK_KEEPER_PRIORITY_LAMPORTS (default none). */
export function keeperV1Options(flags: Record<string, string | true | undefined>, env: Record<string, string | undefined>, rpcUrl: string): RunOptions["v1"] {
  if (flags.v1 !== true && env.ZK_KEEPER_V1 !== "1") return undefined;
  const raw = env.ZK_KEEPER_PRIORITY_LAMPORTS?.trim();
  if (raw && !/^\d{1,7}$/.test(raw)) throw new Error("ZK_KEEPER_PRIORITY_LAMPORTS must be a whole number of lamports up to 1,000,000");
  const fee = raw ? BigInt(raw) : 0n;
  if (fee > 1_000_000n) throw new Error("ZK_KEEPER_PRIORITY_LAMPORTS must be a whole number of lamports up to 1,000,000");
  return { rpcUrl, ...(fee > 0n ? { priorityFeeLamports: fee } : {}) };
}
