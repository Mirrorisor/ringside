/**
 * Private book indexer for ringside_zk_perps (risk total plan, R PR1).
 *
 * Decodes the program's opens, closes, forfeits and settles from Helius transactions, works out the side and
 * notional of each settled position from public fields only, and publishes realised skew per market per UTC
 * day once at least `k` positions with a known side settled that day (decision 6: k = 10).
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
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { anchor, type Idl } from "../perps/anchor.js";
import { isAddress } from "./helius.js";
import type { HeliusEnhancedTransaction, HeliusInstruction } from "./types.js";

const F = 10n ** 12n; // FUNDING_SCALE
const bs58 = anchor.utils.bytes.bs58;

/** The instructions the book follows, by Anchor name. */
export const ZK_BOOK_IXS = ["request_open", "fill_open", "request_close", "fill_close", "forfeit", "settle", "sweep_unclaimed"] as const;
export type ZkBookIx = (typeof ZK_BOOK_IXS)[number];

export interface ZkEvent {
  kind: ZkBookIx;
  signature: string;
  ts: number; // unix seconds
  market: string;
  account: string;
  /** settle only: the payout the proof states, USDC base units. */
  p?: bigint;
}

interface IdlLike { instructions: { name: string; accounts: { name: string }[] }[] }

/** Anchor discriminator: the first 8 bytes of sha256("global:<name>"). */
export const ixDiscriminator = (name: string) => createHash("sha256").update(`global:${name}`).digest().subarray(0, 8).toString("hex");

/** Positions of `market` and `account` in each followed instruction's account list, taken from the IDL. */
export function zkIxTable(idl: IdlLike): Map<string, { name: ZkBookIx; market: number; account: number }> {
  const out = new Map<string, { name: ZkBookIx; market: number; account: number }>();
  for (const name of ZK_BOOK_IXS) {
    const ix = idl.instructions.find((i) => i.name === name);
    if (!ix) throw new Error(`IDL has no instruction ${name}`);
    const market = ix.accounts.findIndex((a) => a.name === "market");
    const account = ix.accounts.findIndex((a) => a.name === "account");
    if (market < 0 || account < 0) throw new Error(`IDL instruction ${name} lacks market or account`);
    out.set(ixDiscriminator(name), { name, market, account });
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
    const ev: ZkEvent = { kind: hit.name, signature: tx.signature, ts, market, account };
    if (hit.name === "settle") {
      if (data.length < 16) continue;
      ev.p = Buffer.from(data).readBigUInt64LE(8);
    }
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

export interface DayCounts { opens: number; closes: number; forfeits: number; settles: number }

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
  /** Fetches the public close fields of an account; null when it is gone or not a ZkAccount. */
  closeState: (account: string) => Promise<CloseState | null>;
  /** JSON file the book survives restarts in. */
  file?: string;
}

const dayOf = (ts: number) => new Date(ts * 1000).toISOString().slice(0, 10);

/**
 * In-memory book with optional JSON persistence. The close state is fetched when the close fills (fill_close or
 * forfeit), since the owner may close the account in the same transaction as the settle; a settle whose state
 * was not cached is fetched then.
 */
export class ZkBook {
  readonly k: number;
  private seen = new Set<string>(); // signature|account|kind
  private closes = new Map<string, CloseState>();
  private pendingSettles: ZkEvent[] = [];
  private settled: Settled[] = [];
  private counts = new Map<string, DayCounts>(); // market|day
  private chain: Promise<void> = Promise.resolve();

  constructor(private o: ZkBookOptions) {
    this.k = o.k ?? 10;
    if (o.file) this.load(o.file);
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
      if (ev.kind === "fill_open") c.opens++;
      else if (ev.kind === "fill_close") c.closes++;
      else if (ev.kind === "forfeit") c.forfeits++;
      else if (ev.kind === "settle") c.settles++;
      this.counts.set(ck, c);
      if (ev.kind === "fill_close" || ev.kind === "forfeit") this.enqueue(() => this.cacheClose(ev.account));
      if (ev.kind === "settle") { this.pendingSettles.push(ev); this.enqueue(() => this.resolveSettles()); }
    }
    return fresh;
  }

  /** Resolves once everything queued so far is done. */
  idle(): Promise<void> { return this.chain; }

  private enqueue(job: () => Promise<void>) {
    this.chain = this.chain.then(job).catch((e) => console.warn(`[zk-book] ${String(e?.message ?? e).split("\n")[0]}`));
  }

  private async cacheClose(account: string) {
    const st = await this.o.closeState(account);
    if (st && st.M > 0n) this.closes.set(account, st);
  }

  private async resolveSettles() {
    const todo = this.pendingSettles.splice(0);
    for (const ev of todo) {
      let st = this.closes.get(ev.account) ?? null;
      if (!st) st = await this.o.closeState(ev.account);
      if (!st || st.M === 0n) { // gone before we saw its close: count it, side unknown
        this.settled.push({ market: ev.market, account: ev.account, signature: ev.signature, ts: ev.ts, p: String(ev.p), side: null, n: "0", clamped: false });
        continue;
      }
      const r = inferSideSize(ev.p!, st);
      this.closes.delete(ev.account);
      this.settled.push({
        market: ev.market, account: ev.account, signature: ev.signature, ts: ev.ts, p: String(ev.p),
        side: r.side, n: String(r.side ? (r.nLo + r.nHi) / 2n : 0n), clamped: r.clamped,
      });
    }
    if (this.o.file && todo.length) this.save(this.o.file);
  }

  /** Daily realised skew for one market, oldest first, only days with at least k known sides. */
  skew(market: string): SkewDay[] {
    const days = new Map<string, { settled: number; unknown: number; long: bigint; short: bigint }>();
    for (const s of this.settled) {
      if (s.market !== market) continue;
      const d = dayOf(s.ts);
      const row = days.get(d) ?? { settled: 0, unknown: 0, long: 0n, short: 0n };
      if (s.side === "long") { row.settled++; row.long += BigInt(s.n); }
      else if (s.side === "short") { row.settled++; row.short += BigInt(s.n); }
      else row.unknown++;
      days.set(d, row);
    }
    return [...days.entries()].filter(([, r]) => r.settled >= this.k).sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, r]) => {
      const gross = r.long + r.short;
      return {
        day, settled: r.settled, unknown: r.unknown, long: String(r.long), short: String(r.short), net: String(r.long - r.short),
        netShare: gross > 0n ? Number(((r.long - r.short) * 1_000_000n) / gross) / 1_000_000 : 0,
      };
    });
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
    const body = JSON.stringify({ v: 1, seen: [...this.seen], settled: this.settled, counts: [...this.counts] });
    writeFileSync(`${file}.tmp`, body);
    renameSync(`${file}.tmp`, file);
  }

  private load(file: string) {
    let raw: string;
    try { raw = readFileSync(file, "utf8"); } catch { return; }
    const d = JSON.parse(raw);
    if (d.v !== 1) throw new Error(`zk book file ${file}: unknown version`);
    this.seen = new Set(d.seen);
    this.settled = d.settled;
    this.counts = new Map(d.counts);
  }
}

/** Reads `CloseState` from an RPC with the program's IDL. Accounts not owned by the program read as null. */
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
    return {
      C: get(a, "collateral"), E: get(a, "entry_q64"), M: get(a, "close_mark_q64"),
      Iclose: get(a, "close_index"), Isnap: get(a, "funding_snapshot"), maxPayoutMult: get(a, "max_payout_mult"),
    };
  };
}
