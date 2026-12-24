/**
 * Private book indexer for ringside_zk_perps (risk total plan, R PR1).
 *
 * Decodes the program's opens, closes, forfeits, refunds and settles from Helius transactions, works out the side and
 * notional of each settled position from public fields only, and publishes realised skew per market per UTC
 * day: only once the day is over, only with at least `k` positions of known side (decision 6: k = 10) of which
 * at least three tenths of `k` (3 at k = 10) are on each side, and never changed after that. So no published
 * A day is held back while any of its settles is unread.
 *
 * These rules limit what this service publishes. They are not privacy: every figure here can be worked out from the
 * chain, one settled position at a time, and `activity` gives live counts of any size.
 *
 * Why this reveals nothing new: `settle` publishes the payout `p`, and the account already holds the collateral,
 * entry, close mark and both funding indexes in the clear. The settle circuit fixes
 *   p = min(C × mult, floor(max(0, (C·F − N·dI)·E + s·N·(M − E)·F) / (E·F)))
 * so anyone can solve it for s·N after the close. A payout at 0 or at the cap only bounds N; those positions
 * are counted as settled with an unknown side and left out of the skew.
 *
 * The side × size of a still-open position is never computed here: nothing about it is public.
 */
import { createHash } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { anchor, type Idl } from "../perps/anchor.js";
import { isAddress } from "./helius.js";
import type { HeliusEnhancedTransaction, HeliusInstruction } from "./types.js";

const F = 10n ** 12n; // FUNDING_SCALE
const MAX_LEV_LIMIT = 100n; // the program's (state.rs): no position is larger than this times its collateral
const bs58 = anchor.utils.bytes.bs58;

/** The instructions the book follows, by Anchor name. */
export const ZK_BOOK_IXS = ["request_open", "fill_open", "request_close", "fill_close", "forfeit", "settle", "sweep_unclaimed", "resolve_stuck_open", "refund_outdated"] as const;
export type ZkBookIx = (typeof ZK_BOOK_IXS)[number];

export interface ZkEvent {
  kind: ZkBookIx;
  signature: string;
  ts: number; // unix seconds
  slot?: number;
  market: string;
  account: string;
  /** settle only: the payout the proof states, USDC base units. */
  p?: bigint;
  /** The instruction returned a position's money without a payout: a refused or outdated position. */
  refund?: boolean;
}

/** SPL Token. A `fill_open` that opens a position moves no tokens; one that refunds it pays from the vault. */
const TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

interface IdlLike { instructions: { name: string; accounts: { name: string }[] }[] }

/** Anchor discriminator: the first 8 bytes of sha256("global:<name>"). */
export const ixDiscriminator = (name: string) => createHash("sha256").update(`global:${name}`).digest().subarray(0, 8).toString("hex");

/**
 * The session instructions that do the same to a position as an owner's one (a session key signing for the owner). An IDL of a
 * program without sessions has none of them.
 */
const SESSION_IXS: Record<string, ZkBookIx> = { request_open_session: "request_open", request_close_session: "request_close", settle_session: "settle" };

/** Positions of `market` and `account` in each followed instruction's account list, taken from the IDL. */
export function zkIxTable(idl: IdlLike): Map<string, { name: ZkBookIx; market: number; account: number }> {
  const out = new Map<string, { name: ZkBookIx; market: number; account: number }>();
  const sessions = Object.keys(SESSION_IXS).filter((s) => idl.instructions.some((i) => i.name === s));
  for (const ixName of [...ZK_BOOK_IXS, ...sessions]) {
    const ix = idl.instructions.find((i) => i.name === ixName);
    if (!ix) throw new Error(`IDL has no instruction ${ixName}`);
    const name = SESSION_IXS[ixName] ?? (ixName as ZkBookIx);
    const market = ix.accounts.findIndex((a) => a.name === "market");
    const account = ix.accounts.findIndex((a) => a.name === "account");
    if (market < 0 || account < 0) throw new Error(`IDL instruction ${ixName} lacks market or account`);
    out.set(ixDiscriminator(ixName), { name, market, account });
  }
  return out;
}

function flatten(ixs: unknown, out: HeliusInstruction[] = [], depth = 0): HeliusInstruction[] {
  if (!Array.isArray(ixs) || depth > 4) return out;
  for (const ix of ixs) {
    if (!ix || typeof ix !== "object") continue;
    out.push(ix as HeliusInstruction);
    flatten((ix as HeliusInstruction).innerInstructions, out, depth + 1);
  }
  return out;
}

/** The followed instructions of `programId` in one transaction, inner (CPI) calls included. Failed transactions yield nothing. */
export function decodeZkTx(tx: HeliusEnhancedTransaction, programId: string, table: ReturnType<typeof zkIxTable>): ZkEvent[] {
  if (tx.transactionError) return [];
  const ts = Number(tx.timestamp ?? 0);
  if (!Number.isSafeInteger(ts) || ts < 0 || ts >= 1e11) return []; // no UTC day to count it in
  const slot = Number.isSafeInteger(tx.slot) ? tx.slot : undefined;
  const out: ZkEvent[] = [];
  for (const ix of flatten(tx.instructions)) {
    if (ix.programId !== programId || typeof ix.data !== "string") continue;
    let data: Uint8Array;
    try { data = bs58.decode(ix.data); } catch { continue; }
    if (data.length < 8) continue;
    const hit = table.get(Buffer.from(data.subarray(0, 8)).toString("hex"));
    if (!hit) continue;
    const accts = Array.isArray(ix.accounts) ? ix.accounts : [];
    const market = accts[hit.market], account = accts[hit.account];
    if (!isAddress(market) || !isAddress(account)) continue;
    const ev: ZkEvent = { kind: hit.name, signature: tx.signature, ts, ...(slot === undefined ? {} : { slot }), market, account };
    if (hit.name === "settle") {
      if (data.length < 16) continue;
      ev.p = Buffer.from(data).readBigUInt64LE(8);
    }
    if (hit.name === "resolve_stuck_open" || hit.name === "refund_outdated" || (hit.name === "fill_open" && flatten(ix.innerInstructions).some((i) => i.programId === TOKEN_PROGRAM_ID))) ev.refund = true;
    out.push(ev);
  }
  return out;
}

/** The public fields of a closed account that the settle payout depends on. */
export interface CloseState {
  C: bigint; // collateral
  E: bigint; // entry_q64
  M: bigint; // close_mark_q64
  Iclose: bigint; // close_index
  Isnap: bigint; // funding_snapshot
  maxPayoutMult: bigint;
  /** The slot the account was created in: a state belongs to events after that slot, and to none before it. */
  life?: bigint;
}

export interface SideSize {
  /** "long" or "short" when exactly one side fits the payout; null when the payout cannot tell. */
  side: "long" | "short" | null;
  /** Range of notionals that fit, inclusive (USDC base units). 0n, 0n when side is null. */
  nLo: bigint;
  nHi: bigint;
  /** The payout sat at 0 or at the cap, so it only bounds N. */
  clamped: boolean;
}

const ceilDiv = (a: bigint, b: bigint) => { // b > 0
  const q = a / b;
  return q * b < a ? q + 1n : q;
};
const floorDiv = (a: bigint, b: bigint) => { // b > 0
  const q = a / b;
  return q * b > a ? q - 1n : q;
};

/**
 * Solves the settle payout for side and notional. With a = s·(M−E)·F − dI·E, the floor in the payout means
 *   (p − C)·E·F  <=  N·a  <  (p − C + 1)·E·F.
 */
export function inferSideSize(p: bigint, st: CloseState): SideSize {
  const none = (clamped: boolean): SideSize => ({ side: null, nLo: 0n, nHi: 0n, clamped });
  const cap = st.C * st.maxPayoutMult;
  if (st.E <= 0n) return none(false);
  if (p <= 0n || p >= cap) return none(true);
  const dI = st.Iclose - st.Isnap;
  const lo = (p - st.C) * st.E * F;
  const hi = lo + st.E * F; // exclusive
  const fits: { side: "long" | "short"; nLo: bigint; nHi: bigint }[] = [];
  for (const side of ["long", "short"] as const) {
    const s = side === "long" ? 1n : -1n;
    const a = s * (st.M - st.E) * F - dI * st.E;
    let nLo: bigint, nHi: bigint;
    if (a > 0n) { nLo = ceilDiv(lo, a); nHi = ceilDiv(hi, a) - 1n; }
    else if (a < 0n) { const b = -a; nLo = floorDiv(-hi, b) + 1n; nHi = floorDiv(-lo, b); }
    else { if (lo <= 0n && 0n < hi) return none(false); continue; } // any N fits this side: cannot tell
    if (nLo < 1n) nLo = 1n;
    if (nLo <= nHi) fits.push({ side, nLo, nHi });
  }
  if (fits.length !== 1) return none(false);
  // On a nearly flat close one payout step spans a lot of notional: a range that wide says nothing about the size.
  const { nLo, nHi } = fits[0];
  if ((nHi - nLo) * 100n > nHi + nLo || nLo > st.C * MAX_LEV_LIMIT) return none(false);
  return { ...fits[0], clamped: false };
}

/** One settled position, as the book keeps it. */
export interface Settled {
  market: string;
  account: string;
  signature: string;
  ts: number;
  p: string;
  side: "long" | "short" | null;
  /** Midpoint of the notional range that fits, USDC base units; "0" when side is null. */
  n: string;
  clamped: boolean;
}

/** Successful instruction calls of a day. `refunds` is absent while there are none. */
export interface DayCounts { opens: number; closes: number; forfeits: number; settles: number; refunds?: number }

export interface SkewDay {
  day: string; // YYYY-MM-DD, UTC, by settle time
  settled: number; // positions with a known side
  unknown: number; // clamped or ambiguous payouts
  long: string; // sum of long notionals, USDC base units
  short: string;
  net: string; // long − short
  netShare: number; // net / (long + short), in [-1, 1]
}

export interface ZkBookOptions {
  /** Days with fewer settled positions of known side are not published (decision 6). */
  k?: number;
  /** Unix seconds. */
  now?: () => number;
  /** Fetches the public close fields of an account; null when it is gone or not a ZkAccount. */
  closeState: (account: string) => Promise<CloseState | null>;
  /** JSON file the book survives restarts in. */
  file?: string;
  /** First wait before unread settles are read again; it doubles up to RETRY_MAX_MS. */
  retryMs?: number;
  readTimeoutMs?: number;
}

const dayOf = (ts: number) => new Date(ts * 1000).toISOString().slice(0, 10);
const dayEnd = (day: string) => Date.parse(`${day}T00:00:00Z`) / 1000 + 86_400;

/** How long after a UTC day ends its skew is first published: time for late webhooks and account reads. */
export const PUBLISH_DELAY_SECS = 3_600;
/** The smallest k the service accepts. */
export const MIN_SKEW_K = 10;
const RETRY_MS = 30_000;
const RETRY_MAX_MS = 600_000;
const READ_TIMEOUT_MS = 10_000;

/** A settle whose side and size are still to be read. */
interface Pending {
  ev: ZkEvent;
  /** A read for it has failed, so finding the account gone would mean it was lost here. */
  failed: boolean;
  /** The account has been asked to hold another position since: its state is no longer this settle's. */
  reused: boolean;
}

/** `read`, refused while `ok` says the cluster is not the one the book is for: a refused read is retried like a failed one. */
export function gatedCloseState(read: ZkBookOptions["closeState"], ok: () => boolean): ZkBookOptions["closeState"] {
  return async (account) => {
    if (!ok()) throw new Error("the RPC is not confirmed as devnet: not read");
    return read(account);
  };
}

/**
 * In-memory book with optional JSON persistence. The close state is fetched when the close fills (fill_close or
 * forfeit), since the owner may close the account in the same transaction as the settle; a settle whose state
 * was not cached is fetched then.
 */
export class ZkBook {
  readonly k: number;
  private seen = new Set<string>(); // signature|account|kind
  private closes = new Map<string, CloseState>();
  private pending = new Map<string, Pending>(); // signature|account
  private lost = new Set<string>(); // market|day with a settle that can no longer be read: never published
  private failedCloses = new Set<string>(); // accounts whose state could not be read at the close fill
  private retryTimer: NodeJS.Timeout | undefined;
  private retries = 0;
  private settled: Settled[] = [];
  private counts = new Map<string, DayCounts>(); // market|day
  private published = new Map<string, SkewDay>(); // market|day, frozen at first publication
  private chain: Promise<void> = Promise.resolve();

  constructor(private o: ZkBookOptions) {
    this.k = o.k ?? 10;
    if (o.file) this.load(o.file);
    for (const key of this.pending.keys()) this.enqueue(() => this.resolve(key));
  }

  /** Takes decoded events; resolution of settles runs in the background, in order. Returns how many were new. */
  add(events: ZkEvent[]): number {
    let fresh = 0;
    for (const ev of events) {
      const key = `${ev.signature}|${ev.account}|${ev.kind}`;
      if (this.seen.has(key)) continue;
      this.seen.add(key);
      fresh++;
      const ck = `${ev.market}|${dayOf(ev.ts)}`;
      const c = this.counts.get(ck) ?? { opens: 0, closes: 0, forfeits: 0, settles: 0 };
      if (ev.refund) c.refunds = (c.refunds ?? 0) + 1;
      else if (ev.kind === "fill_open") c.opens++;
      else if (ev.kind === "fill_close") c.closes++;
      else if (ev.kind === "forfeit") c.forfeits++;
      else if (ev.kind === "settle") c.settles++;
      this.counts.set(ck, c);
      // The account is done, or (after `close_account`) about to hold another position: a cached close is stale.
      if (ev.kind === "fill_open" || ev.kind === "sweep_unclaimed" || ev.refund) this.enqueue(async () => { this.closes.delete(ev.account); });
      if (ev.kind === "request_open") {
        for (const p of this.pending.values()) if (p.ev.account === ev.account) p.reused = true;
        // A close cached from an account created before this request is not the new account's.
        if (ev.slot !== undefined) this.enqueue(async () => {
          const life = this.closes.get(ev.account)?.life;
          if (life !== undefined && life < BigInt(ev.slot!)) this.closes.delete(ev.account);
        });
      }
      if (ev.kind === "fill_close" || ev.kind === "forfeit") this.enqueue(() => this.cacheClose(ev.account));
      if (ev.kind === "settle") {
        const id = `${ev.signature}|${ev.account}`;
        this.pending.set(id, { ev, failed: false, reused: false });
        this.enqueue(() => this.resolve(id));
      }
    }
    // Saved before the webhook is answered, unread settles included.
    if (this.o.file && fresh) this.save(this.o.file);
    return fresh;
  }

  /** Resolves once everything queued so far is done. */
  idle(): Promise<void> { return this.chain; }

  /** Stops retrying. */
  stop() {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  private enqueue(job: () => Promise<void>) {
    this.chain = this.chain.then(job).catch((e) => console.warn(`[zk-book] ${String(e?.message ?? e).split("\n")[0]}`));
  }

  private async read(account: string): Promise<CloseState | null> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("account read timed out")), this.o.readTimeoutMs ?? READ_TIMEOUT_MS); });
    try {
      return await Promise.race([this.o.closeState(account), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async cacheClose(account: string) {
    try {
      const st = await this.read(account);
      if (st && st.M > 0n) this.closes.set(account, st);
      this.failedCloses.delete(account);
    } catch (e) {
      this.failedCloses.add(account); // its settle reads again
      if (this.o.file) this.save(this.o.file);
      throw e;
    }
  }

  private async resolve(id: string) {
    const p = this.pending.get(id);
    if (!p) return;
    const { ev } = p;
    let st = this.closes.get(ev.account) ?? null;
    const failedBefore = p.failed || this.failedCloses.has(ev.account);
    if (!st && !p.reused) {
      try {
        st = await this.read(ev.account);
      } catch (e) {
        p.failed = true;
        this.retryLater();
        if (this.o.file) this.save(this.o.file);
        throw e;
      }
    }
    this.pending.delete(id);
    this.failedCloses.delete(ev.account);
    this.retries = 0;
    // Read from an account created in this settle's slot or later: it is a later one at the address, and stays cached for its own settle.
    if (st?.life !== undefined && ev.slot !== undefined && st.life >= BigInt(ev.slot)) st = null;
    const row = { market: ev.market, account: ev.account, signature: ev.signature, ts: ev.ts, p: String(ev.p) };
    if (!st || st.M === 0n) {
      // Gone before its close was seen: counted, side unknown. If a failed read is why, the day is incomplete.
      if (failedBefore) this.lost.add(`${ev.market}|${dayOf(ev.ts)}`);
      this.settled.push({ ...row, side: null, n: "0", clamped: false });
    } else {
      const r = inferSideSize(ev.p!, st);
      this.closes.delete(ev.account);
      this.settled.push({ ...row, side: r.side, n: String(r.side ? (r.nLo + r.nHi) / 2n : 0n), clamped: r.clamped });
    }
    if (this.o.file) this.save(this.o.file);
  }

  private retryLater() {
    if (this.retryTimer) return;
    const wait = Math.min((this.o.retryMs ?? RETRY_MS) * 2 ** this.retries, RETRY_MAX_MS);
    this.retries++;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      for (const [id, p] of this.pending) if (p.failed) this.enqueue(() => this.resolve(id));
    }, wait);
    this.retryTimer.unref();
  }

  /**
   * Daily realised skew for one market, oldest first. A day is published once it is over (plus PUBLISH_DELAY_SECS)
   * with at least k known sides, at least floor(3k/10) of them on each side. What is published is kept as it was:
   * a position that arrives later is left out, since it would be the difference between two answers.
   */
  skew(market: string): SkewDay[] {
    const now = (this.o.now ?? (() => Date.now() / 1000))();
    const minSide = Math.floor((this.k * 3) / 10);
    const days = new Map<string, { longs: number; shorts: number; unknown: number; long: bigint; short: bigint }>();
    const incomplete = new Set([...this.lost, ...[...this.pending.values()].map((p) => `${p.ev.market}|${dayOf(p.ev.ts)}`)]);
    for (const s of this.settled) {
      if (s.market !== market) continue;
      const d = dayOf(s.ts);
      if (this.published.has(`${market}|${d}`) || incomplete.has(`${market}|${d}`) || now < dayEnd(d) + PUBLISH_DELAY_SECS) continue;
      const row = days.get(d) ?? { longs: 0, shorts: 0, unknown: 0, long: 0n, short: 0n };
      if (s.side === "long") { row.longs++; row.long += BigInt(s.n); }
      else if (s.side === "short") { row.shorts++; row.short += BigInt(s.n); }
      else row.unknown++;
      days.set(d, row);
    }
    let fresh = false;
    for (const [day, r] of days) {
      if (r.longs + r.shorts < this.k || r.longs < minSide || r.shorts < minSide) continue;
      const gross = r.long + r.short;
      this.published.set(`${market}|${day}`, {
        day, settled: r.longs + r.shorts, unknown: r.unknown, long: String(r.long), short: String(r.short), net: String(r.long - r.short),
        netShare: gross > 0n ? Number(((r.long - r.short) * 1_000_000n) / gross) / 1_000_000 : 0,
      });
      fresh = true;
    }
    if (fresh && this.o.file) this.save(this.o.file);
    return [...this.published].filter(([key]) => key.startsWith(`${market}|`)).map(([, row]) => row).sort((a, b) => (a.day < b.day ? -1 : 1));
  }

  /** Opens, closes, forfeits and settles per UTC day for one market (counts are public on chain anyway). */
  activity(market: string): ({ day: string } & DayCounts)[] {
    const out: ({ day: string } & DayCounts)[] = [];
    for (const [key, c] of this.counts) {
      const [m, day] = key.split("|");
      if (m === market) out.push({ day, ...c });
    }
    return out.sort((a, b) => (a.day < b.day ? -1 : 1));
  }

  markets(): string[] {
    return [...new Set([...this.counts.keys()].map((k) => k.split("|")[0]))].sort();
  }

  private save(file: string) {
    const body = JSON.stringify({ v: 1, seen: [...this.seen], settled: this.settled, counts: [...this.counts], published: [...this.published],
      pending: [...this.pending.values()].map((p) => ({ ...p, ev: { ...p.ev, p: String(p.ev.p) } })), lost: [...this.lost], failedCloses: [...this.failedCloses] });
    // It lists a side and size per settled position: for the owner of the service only.
    rmSync(`${file}.tmp`, { force: true });
    writeFileSync(`${file}.tmp`, body, { mode: 0o600, flag: "wx" });
    renameSync(`${file}.tmp`, file);
  }

  private load(file: string) {
    let raw: string;
    try { raw = readFileSync(file, "utf8"); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw e; // starting empty would forget what was published
    }
    const d = JSON.parse(raw);
    if (d.v !== 1) throw new Error(`zk book file ${file}: unknown version`);
    this.seen = new Set(d.seen);
    this.settled = d.settled;
    this.counts = new Map(d.counts);
    this.published = new Map(d.published ?? []);
    this.lost = new Set(d.lost ?? []);
    this.failedCloses = new Set(d.failedCloses ?? []);
    // A settle still unread when the file was written was interrupted: it counts as a failed read.
    for (const p of (d.pending ?? []) as (Pending & { ev: { p: string } })[]) {
      this.pending.set(`${p.ev.signature}|${p.ev.account}`, { ...p, failed: true, ev: { ...p.ev, p: BigInt(p.ev.p) } });
    }
  }
}

/**
 * The book's settings from the environment, or null when it is off. It is on only with INDEXER_ZK_BOOK=1: the agent read API
 * uses the same program, IDL and RPC variables, and they alone must not switch it on.
 */
export function zkBookSettings(env: Record<string, string | undefined>): { programId: string; idlPath: string; rpcUrl: string; file: string; k: number } | null {
  if (env.INDEXER_ZK_BOOK !== "1") return null;
  const need = (name: string) => {
    const v = env[name];
    if (!v) throw new Error(`INDEXER_ZK_BOOK=1 needs ${name}`);
    return v;
  };
  const k = env.INDEXER_ZK_SKEW_K || String(MIN_SKEW_K);
  if (!/^\d{1,6}$/.test(k) || Number(k) < MIN_SKEW_K) throw new Error(`INDEXER_ZK_SKEW_K must be an integer of at least ${MIN_SKEW_K}`);
  // Without a file a restart forgets what was published, and a day could then be published again with other figures.
  return { programId: need("INDEXER_ZK_PROGRAM_ID"), idlPath: need("INDEXER_ZK_IDL"), rpcUrl: need("INDEXER_RPC_URL"), file: need("INDEXER_ZK_BOOK_FILE"), k: Number(k) };
}

/**
 * Reads `CloseState` from an RPC with the program's IDL. Null for an account the program does not own, and for one with no
 * close mark: only a closed, forfeited or settled account has one (a pending close holds the request time in that field).
 */
export function rpcCloseState(o: { rpcUrl: string; programId: string; idl: object }): (account: string) => Promise<CloseState | null> {
  const { Connection, PublicKey } = anchor.web3;
  const conn = new Connection(o.rpcUrl, { commitment: "confirmed" });
  const programId = new PublicKey(o.programId);
  const coder = new anchor.BorshAccountsCoder({ ...(o.idl as Idl), address: o.programId });
  const get = (r: Record<string, unknown>, snake: string) => {
    const camel = snake.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
    const v = r[snake] ?? r[camel];
    if (v === undefined) throw new Error(`ZkAccount field missing: ${snake}`);
    return BigInt(String(v));
  };
  return async (account) => {
    const info = await conn.getAccountInfo(new PublicKey(account), "confirmed");
    if (!info || !info.owner.equals(programId)) return null;
    let a: Record<string, unknown>;
    try { a = coder.decode("ZkAccount", info.data) as Record<string, unknown>; } catch { return null; }
    const status = Object.keys((a.status ?? {}) as object)[0]?.toLowerCase();
    if (!["closed", "forfeited", "done"].includes(status ?? "") || get(a, "close_mark_q64") === 0n) return null;
    return {
      C: get(a, "collateral"), E: get(a, "entry_q64"), M: get(a, "close_mark_q64"),
      Iclose: get(a, "close_index"), Isnap: get(a, "funding_snapshot"), maxPayoutMult: get(a, "max_payout_mult"), life: get(a, "created_slot"),
    };
  };
}
