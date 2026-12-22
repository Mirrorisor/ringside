/**
 * The kit's spending limit (docs/agents.md, section 4). One daily USDC budget covers every way the kit spends: the
 * collateral and fee of an open, a credit purchase, and any x402 payment it signs (paid reads included).
 *
 * With a ledger file the last 24 hours survive a restart. The file is read before every decision and a ledger that
 * cannot be understood counts as the whole budget spent. One process per ledger file: it is not locked.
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
}

/** What anything that signs a payment draws on. `reserve` throws when the amount does not fit; the function it returns gives it back. */
export interface SpendLimit { reserve(amount: bigint): () => void }

const DAY_MS = 86_400_000;
/** One open the kit has sent or is sending. `resolved` once the chain shows its account: from then on the chain counts its collateral. */
export interface OpenEntry { at: number; account: string; collateral: bigint; lastValid: number | null; resolved: boolean }
type Ledger = { opens: OpenEntry[]; spends: { at: number; amount: bigint }[] };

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
  private memory: Ledger = { opens: [], spends: [] };
  constructor(private limits: GuardLimits, private now: () => number = Date.now, private file?: string) {}

  private get maxPerDay(): bigint { return this.limits.maxUsdcPerDay ?? this.limits.maxOpenCollateral; }

  /** The last 24 hours, or undefined when the ledger file cannot be understood. */
  private read(): Ledger | undefined {
    let l = this.memory;
    if (this.file) {
      try {
        const st = JSON.parse(readFileSync(this.file, "utf8"));
        if (st?.v !== 2) return undefined;
        l = {
          opens: st.opens.map(([at, account, collateral, lastValid, resolved]: unknown[]) => {
            if (typeof account !== "string" || (lastValid !== null && !Number.isInteger(lastValid))) throw new Error("bad entry");
            return { at: timeOf(at), account, collateral: amountOf(collateral), lastValid: lastValid as number | null, resolved: resolved === true };
          }),
          spends: st.spends.map(([at, amount]: unknown[]) => ({ at: timeOf(at), amount: amountOf(amount) })),
        };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
        l = { opens: [], spends: [] };
      }
    }
    const since = this.now() - DAY_MS;
    return { opens: l.opens.filter((o) => o.at > since), spends: l.spends.filter((s) => s.at > since) };
  }

  private write(l: Ledger): void {
    this.memory = l;
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({
      v: 2,
      opens: l.opens.map((o) => [o.at, o.account, o.collateral.toString(), o.lastValid, o.resolved]),
      spends: l.spends.map((s) => [s.at, s.amount.toString()]),
    }), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  /** USDC base units spent or reserved in the last 24 hours. */
  spentToday(): bigint {
    const l = this.read();
    return l ? l.spends.reduce((s, x) => s + x.amount, 0n) : this.maxPerDay;
  }

  /** Why `amount` cannot be spent now, or null. */
  overDaily(amount: bigint): string | null {
    const l = this.read();
    const spent = l ? l.spends.reduce((s, x) => s + x.amount, 0n) : this.maxPerDay;
    return l && amount >= 0n && spent + amount <= this.maxPerDay ? null
      : `The kit's daily spending limit of ${this.maxPerDay} USDC base units would be passed (${spent} spent in the last 24 hours).`;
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
    if (!l || l.opens.length >= this.limits.maxOpensPerDay) return "The kit has reached its limit of opens for the last 24 hours.";
    return null;
  }

  /** Opens sent or being sent whose account the chain has not yet shown. Their collateral counts as open. */
  pendingOpens(): OpenEntry[] {
    return this.read()?.opens.filter((o) => !o.resolved) ?? [];
  }

  /**
   * Reserves an open before it is sent: one of the day's opens, its collateral as open, and `spend` USDC. All or nothing, in one write
   * with no await in between. `openCollateral` is everything already counted as open, the pending opens included.
   */
  reserveOpen(open: { account: string; collateral: bigint; spend: bigint }, openCollateral: bigint): void {
    const why = this.check(open.spend, openCollateral) ?? this.overDaily(open.spend);
    if (why) throw new Error(why);
    const l = this.read()!;
    const at = this.now();
    this.write({
      opens: [...l.opens, { at, account: open.account, collateral: open.collateral, lastValid: null, resolved: false }],
      spends: [...l.spends, { at, amount: open.spend }],
    });
  }

  private change(account: string, fn: (l: Ledger, i: number) => void): void {
    const l = this.read();
    const i = l?.opens.findIndex((o) => o.account === account) ?? -1;
    if (!l || i < 0) return;
    fn(l, i);
    this.write(l);
  }

  /** The last block height the open's transaction is valid at, so that its absence can later be proven. */
  sentOpen(account: string, lastValid: number): void {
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
    });
  }
}
