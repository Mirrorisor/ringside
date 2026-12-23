/**
 * The kit's spending limit (docs/agents.md, section 4). One daily USDC budget covers every way the kit spends: the
 * collateral and fee of an open, a credit purchase, and any x402 payment it signs (paid reads included).
 *
 * With a ledger file the last 24 hours survive a restart. The file is read before every decision and a ledger that
 * cannot be understood counts as the whole budget spent. The guard does not lock the file itself: AgentKit takes the lock and hands it in.
 * Entries are kept for 30 days though only the last 24 hours count, and a ledger with an entry from the future is refused, so a clock
 * that jumps forward and back does not erase the record. SOL (network fees and account rent) has its own daily limit.
 *
 * The limits hold back what spends: opens and purchases. Closing, settling and refunding, and keeping a position in its range, are counted
 * here but never refused for the record's sake (kit.ts, `exit`).
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface GuardLimits {
  /** Most collateral one open may lock, in USDC base units. */
  maxCollateralPerOpen: bigint;
  /** Most opens in any rolling 24 hours. */
  maxOpensPerDay: number;
  /** Most collateral open at once across positions, in USDC base units. */
  maxOpenCollateral: bigint;
  /** Most USDC the kit may spend in any rolling 24 hours, in base units. Unset: the same as `maxOpenCollateral`. */
  maxUsdcPerDay?: bigint;
  /** Most SOL the kit's transactions may cost in fees and rent in any rolling 24 hours, in lamports. Unset: 0.05 SOL. */
  maxLamportsPerDay?: bigint;
}

export const DEFAULT_MAX_LAMPORTS_PER_DAY = 50_000_000n;
/** Kept back from the SOL limit: opens leave this much for refreshes and exits, refreshes leave less for exits (close, settle, refund). */
export const SOL_KEPT_BACK = { open: 1_000_000n, refresh: 200_000n, exit: 0n } as const;
export type SolUse = keyof typeof SOL_KEPT_BACK;

/** What anything that signs a payment draws on. `reserve` throws when the amount does not fit; the function it returns gives it back. */
export interface SpendLimit { reserve(amount: bigint): () => void }

const DAY_MS = 86_400_000;
const KEEP_MS = 30 * DAY_MS;
/** How far ahead of the clock an entry may be before the ledger is refused. */
const SKEW_MS = 300_000;
/** One open the kit has sent or is sending. `resolved` once the chain shows its account: from then on the chain counts its collateral. */
export interface OpenEntry { at: number; account: string; collateral: bigint; lamports: bigint; lastValid: number | null; resolved: boolean }
type Entry = { at: number; amount: bigint };
type Ledger = { opens: OpenEntry[]; spends: Entry[]; sol: Entry[] };

const amountOf = (v: unknown): bigint => {
  if (typeof v !== "string" || !/^\d{1,20}$/.test(v)) throw new Error("bad entry");
  return BigInt(v);
};
const timeOf = (v: unknown): number => {
  if (!Number.isFinite(v)) throw new Error("bad entry");
  return v as number;
};

/** A part of a limit already reserved, for one purchase: whatever is paid with it cannot exceed it. */
export function allowance(max: bigint): SpendLimit {
  let used = 0n;
  return {
    reserve(amount) {
      if (amount < 0n || used + amount > max) throw new Error("This payment is above the allowance for this purchase.");
      used += amount;
      return () => { used -= amount; };
    },
  };
}

/** Local spending guard. It mirrors the on-chain caps the key has, and refuses before sending. */
export class SpendGuard implements SpendLimit {
  private memory: Ledger = { opens: [], spends: [], sol: [] };
  /** Set by AgentKit: nothing is written once the lock on the ledger file is lost. */
  lock?: { assertHeld(): void };
  constructor(private limits: GuardLimits, private now: () => number = Date.now, private file?: string) {
    // A limit that is missing or malformed must stop the kit: compared with undefined it would never refuse.
    const l = (limits ?? {}) as Partial<GuardLimits>;
    const amount = (v: unknown) => typeof v === "bigint" && v >= 0n;
    if (
      !amount(l.maxCollateralPerOpen) || !amount(l.maxOpenCollateral) || !Number.isSafeInteger(l.maxOpensPerDay) || (l.maxOpensPerDay as number) < 0 ||
      (l.maxUsdcPerDay !== undefined && !amount(l.maxUsdcPerDay)) || (l.maxLamportsPerDay !== undefined && !amount(l.maxLamportsPerDay))
    ) throw new Error("The kit's guard limits are missing or malformed.");
  }

  private get maxPerDay(): bigint { return this.limits.maxUsdcPerDay ?? this.limits.maxOpenCollateral; }
  private get maxSol(): bigint { return this.limits.maxLamportsPerDay ?? DEFAULT_MAX_LAMPORTS_PER_DAY; }
  /** Said after a refusal whose real cause is the record itself. */
  private get damaged(): string { return `The spending record cannot be read or is dated in the future: ${this.file ?? "(in memory)"}`; }

  /** The stored record, or undefined when the ledger file cannot be understood or holds an entry from the future. */
  private read(): Ledger | undefined {
    let l = this.memory;
    if (this.file) {
      try {
        const st = JSON.parse(readFileSync(this.file, "utf8"));
        if (st?.v !== 2) return undefined;
        const entries = (xs: unknown[][]) => xs.map(([at, amount]) => ({ at: timeOf(at), amount: amountOf(amount) }));
        l = {
          opens: st.opens.map(([at, account, collateral, lamports, lastValid, resolved]: unknown[]) => {
            if (typeof account !== "string" || (lastValid !== null && !Number.isInteger(lastValid))) throw new Error("bad entry");
            return { at: timeOf(at), account, collateral: amountOf(collateral), lamports: amountOf(lamports), lastValid: lastValid as number | null, resolved: resolved === true };
          }),
          spends: entries(st.spends),
          sol: entries(st.sol),
        };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
        l = { opens: [], spends: [], sol: [] };
      }
    }
    const now = this.now();
    if ([...l.opens, ...l.spends, ...l.sol].some((x) => x.at > now + SKEW_MS)) return undefined;
    const kept = <T extends { at: number }>(xs: T[]) => xs.filter((x) => x.at > now - KEEP_MS);
    return { opens: kept(l.opens), spends: kept(l.spends), sol: kept(l.sol) };
  }

  private today<T extends { at: number }>(xs: T[]): T[] {
    const since = this.now() - DAY_MS;
    return xs.filter((x) => x.at > since);
  }

  private total(xs: Entry[]): bigint { return this.today(xs).reduce((s, x) => s + x.amount, 0n); }

  private write(l: Ledger): void {
    this.lock?.assertHeld();
    this.memory = l;
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    const pairs = (xs: Entry[]) => xs.map((s) => [s.at, s.amount.toString()]);
    writeFileSync(tmp, JSON.stringify({
      v: 2,
      opens: l.opens.map((o) => [o.at, o.account, o.collateral.toString(), o.lamports.toString(), o.lastValid, o.resolved]),
      spends: pairs(l.spends),
      sol: pairs(l.sol),
    }), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  /** USDC base units spent or reserved in the last 24 hours. */
  spentToday(): bigint {
    const l = this.read();
    return l ? this.total(l.spends) : this.maxPerDay;
  }

  /** Why `amount` cannot be spent now, or null. */
  overDaily(amount: bigint): string | null {
    const l = this.read();
    const spent = l ? this.total(l.spends) : this.maxPerDay;
    if (!l) return `The kit's daily spending limit counts as used up. ${this.damaged}`;
    return amount >= 0n && spent + amount <= this.maxPerDay ? null
      : `The kit's daily spending limit of ${this.maxPerDay} USDC base units would be passed (${spent} spent in the last 24 hours).`;
  }

  /** Why a transaction costing `lamports` is over the SOL limit, or null. */
  overSol(use: SolUse, lamports: bigint): string | null {
    const left = this.solLeft(use);
    if (left === null) return `The kit's daily SOL limit counts as used up. ${this.damaged}`;
    return lamports <= left ? null : `The kit's daily SOL limit for fees and rent (${this.maxSol} lamports) is used up.`;
  }

  /** Lamports this use may still spend today, or null when the record cannot be read. */
  solLeft(use: SolUse): bigint | null {
    const l = this.read();
    return l ? this.maxSol - SOL_KEPT_BACK[use] - this.total(l.sol) : null;
  }

  /** Why nothing can be counted although the record reads, or null. */
  unwritable(): string | null {
    const l = this.read();
    if (!l) return null;
    try { this.write(l); return null; } catch (e) { return `The spending record cannot be written: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`; }
  }

  /** Records a transaction's SOL, over the limit or not. Throws when the record cannot be read or written, and leaves it as it is. */
  countSol(lamports: bigint): void {
    const l = this.read();
    if (!l) throw new Error(this.damaged);
    this.write({ ...l, sol: [...l.sol, { at: this.now(), amount: lamports }] });
  }

  reserve(amount: bigint): () => void {
    const why = this.overDaily(amount);
    if (why) throw new Error(why);
    const l = this.read()!;
    const entry = { at: this.now(), amount };
    this.write({ ...l, spends: [...l.spends, entry] });
    return () => {
      const cur = this.read();
      if (!cur) return;
      const i = cur.spends.findIndex((s) => s.at === entry.at && s.amount === entry.amount);
      if (i >= 0) this.write({ ...cur, spends: cur.spends.filter((_, j) => j !== i) });
    };
  }

  check(collateral: bigint, openCollateral: bigint): string | null {
    if (collateral > this.limits.maxCollateralPerOpen) return "This open is above the kit's per-open limit.";
    if (openCollateral + collateral > this.limits.maxOpenCollateral) return "This open would take the kit above its limit for collateral open at once.";
    const l = this.read();
    if (!l) return `The kit has reached its limit of opens: it cannot tell how many were made. ${this.damaged}`;
    if (this.today(l.opens).length >= this.limits.maxOpensPerDay) return "The kit has reached its limit of opens for the last 24 hours.";
    return null;
  }

  /** Opens sent or being sent whose account the chain has not yet shown. Their collateral counts as open. */
  pendingOpens(): OpenEntry[] {
    return this.today(this.read()?.opens ?? []).filter((o) => !o.resolved);
  }

  /**
   * Reserves an open before it is sent: one of the day's opens, its collateral as open, and `spend` USDC. All or nothing, in one write
   * with no await in between. `openCollateral` is everything already counted as open, the pending opens included.
   */
  reserveOpen(open: { account: string; collateral: bigint; spend: bigint; lamports: bigint }, openCollateral: bigint): void {
    const why = this.check(open.spend, openCollateral) ?? this.overDaily(open.spend) ?? this.overSol("open", open.lamports);
    if (why) throw new Error(why);
    const l = this.read()!;
    const at = this.now();
    this.write({
      opens: [...l.opens, { at, account: open.account, collateral: open.collateral, lamports: open.lamports, lastValid: null, resolved: false }],
      spends: [...l.spends, { at, amount: open.spend }],
      sol: [...l.sol, { at, amount: open.lamports }],
    });
  }

  private change(account: string, fn: (l: Ledger, i: number) => void): void {
    const l = this.read();
    const i = l?.opens.findIndex((o) => o.account === account) ?? -1;
    if (!l || i < 0) return;
    fn(l, i);
    this.write(l);
  }

  /**
   * The last block height the open's transaction is valid at, so that its absence can later be proven. Null once the send has succeeded:
   * the account may be gone again (settled and closed) by the time anyone looks, so its absence then proves nothing.
   */
  sentOpen(account: string, lastValid: number | null): void {
    this.change(account, (l, i) => { l.opens[i].lastValid = lastValid; });
  }

  /** The chain shows the account: it counts the collateral from here on. The open still counts towards the day. */
  seenOpen(account: string): void {
    this.change(account, (l, i) => { l.opens[i].resolved = true; });
  }

  /** The chain proves the open never landed: everything reserved for it is given back. */
  droppedOpen(account: string): void {
    this.change(account, (l, i) => {
      const [o] = l.opens.splice(i, 1);
      const spent = l.spends.findIndex((s) => s.at === o.at);
      if (spent >= 0) l.spends.splice(spent, 1);
      const sol = l.sol.findIndex((s) => s.at === o.at && s.amount === o.lamports);
      if (sol >= 0) l.sol.splice(sol, 1);
    });
  }
}
