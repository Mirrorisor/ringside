/**
 * The clean-funds list operator (docs/clean-funds.md, section 7; C PR5): watches deposits, holds each through the waiting
 * window, asks the screening vendor, approves in batches so one label is never approved alone, handles removals, rebuilds the
 * approved-set tree, writes the list file and posts its root. Every decision goes to an append-only audit log with the vendor's
 * answer.
 *
 * Deposits come from the indexer (`Deposited` events of the pool, payouts plan stage 5); publishing and root posting are injected,
 * since the `ApprovedSet` account and `post_root` land with C PRs 1 to 4 after the outside audit, and publishing is C PR6.
 */
import { REASON_CODES, canonicalList, hex32, listHash, type ListEntry, type ListFile, type ReasonCode } from "./listfile.js";
import { ApprovedTree, type Hash2 } from "./tree.js";

export interface SeenDeposit { depositIndex: bigint; wallet: string; amount: bigint; label: bigint; slot: number }

export type DepositState = "waiting" | "refused" | "ready" | "approved" | "removed";
interface Deposit {
  depositIndex: bigint; wallet: string; label: bigint; seenAt: number; state: DepositState;
  leaf?: number; approvedAt?: number; removedAt?: number; reason?: ReasonCode;
  /** Earlier leaves of this label that were removed and later re-approved. */
  past: { leaf: number; approvedAt: number; removedAt: number; reason: ReasonCode }[];
}

/** `POST { addresses } → { allowed, reason? }`, as the relayer's httpScreen; undefined `screen` means devnet: approve after the window. */
export type Screen = (wallet: string) => Promise<{ allowed: boolean; reason?: ReasonCode }>;

export interface OperatorConfig {
  cluster: string;
  pool: string;
  setId: number;
  /** Seconds a deposit waits before screening (devnet 300, mainnet 3600). */
  windowSecs: number;
  /** Fewest approvals in one batch (devnet 1). */
  minBatch: number;
}

export interface OperatorDeps {
  config: OperatorConfig;
  hash: Hash2;
  screen?: Screen;
  /** Publishes the list file (IPFS and Arweave in C PR6). Called before the root is posted, so a posted root always has its list. */
  publish: (bytes: Uint8Array, hash: Uint8Array) => Promise<void>;
  /** Posts the root and list hash with the postman key (`post_root`, C PR2). */
  postRoot: (root: bigint, hash: Uint8Array) => Promise<string | void>;
  /** Append-only audit log: one JSON object per decision. */
  audit: (record: Record<string, unknown>) => void;
  /** Unix seconds. */
  now: () => number;
}

export interface StepResult { screened: number; refused: number; approved: number; held: number; posted: boolean; root?: bigint }

const iso = (s: number) => new Date(s * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");

export class ListOperator {
  private deposits = new Map<string, Deposit>();
  private byLabel = new Map<string, string>();
  private dirty = false;

  private constructor(private d: OperatorDeps, private tree: ApprovedTree) {}

  static async create(d: OperatorDeps): Promise<ListOperator> {
    if (d.config.minBatch < 1) throw new Error("minBatch must be at least 1");
    return new ListOperator(d, await ApprovedTree.create(d.hash));
  }

  /** Records a deposit from the indexer. A repeat of the same deposit index is ignored; a label seen twice is refused as an error. */
  see(e: SeenDeposit): void {
    const k = e.depositIndex.toString();
    if (this.deposits.has(k)) return;
    if (e.label === 0n || this.byLabel.has(e.label.toString())) {
      this.d.audit({ at: this.d.now(), event: "bad-label", depositIndex: k });
      return;
    }
    this.deposits.set(k, { depositIndex: e.depositIndex, wallet: e.wallet, label: e.label, seenAt: this.d.now(), state: "waiting", past: [] });
    this.byLabel.set(e.label.toString(), k);
    this.d.audit({ at: this.d.now(), event: "seen", depositIndex: k, wallet: e.wallet, amount: e.amount.toString(), slot: e.slot });
  }

  state(depositIndex: bigint): DepositState | undefined {
    return this.deposits.get(depositIndex.toString())?.state;
  }

  /** One check interval: screen what passed its window, approve a batch if it is big enough, and post a new root if anything changed. */
  async step(): Promise<StepResult> {
    const now = this.d.now();
    const r: StepResult = { screened: 0, refused: 0, approved: 0, held: 0, posted: false };
    for (const dep of this.deposits.values()) {
      if (dep.state !== "waiting" || now - dep.seenAt < this.d.config.windowSecs) continue;
      let answer: { allowed: boolean; reason?: ReasonCode };
      try {
        answer = this.d.screen ? await this.d.screen(dep.wallet) : { allowed: true };
      } catch {
        // A vendor error leaves the deposit waiting for the next interval; nothing is approved on an error.
        this.d.audit({ at: now, event: "screen-error", depositIndex: dep.depositIndex.toString() });
        continue;
      }
      r.screened++;
      const reason = answer.reason && REASON_CODES.includes(answer.reason) ? answer.reason : undefined;
      this.d.audit({ at: now, event: "screened", depositIndex: dep.depositIndex.toString(), allowed: answer.allowed === true, reason: reason ?? null, vendor: this.d.screen ? "vendor" : "none" });
      if (answer.allowed === true) dep.state = "ready";
      else { dep.state = "refused"; dep.reason = reason ?? "HIGH_RISK"; r.refused++; }
    }
    const ready = [...this.deposits.values()].filter((x) => x.state === "ready").sort((a, b) => (a.depositIndex < b.depositIndex ? -1 : 1));
    if (ready.length >= this.d.config.minBatch) {
      for (const dep of ready) {
        dep.leaf = await this.tree.append(dep.label);
        dep.approvedAt = now;
        dep.state = "approved";
        r.approved++;
        this.d.audit({ at: now, event: "approved", depositIndex: dep.depositIndex.toString(), leaf: dep.leaf });
      }
      this.dirty = true;
    } else r.held = ready.length;
    if (this.dirty) {
      r.root = await this.post();
      r.posted = true;
    }
    return r;
  }

  /** Removes an approved label: its leaf becomes 0 in the next root. */
  async remove(label: bigint, reason: Exclude<ReasonCode, "REAPPROVED">): Promise<void> {
    const dep = this.findApproved(label);
    await this.tree.set(dep.leaf!, 0n);
    dep.state = "removed";
    dep.removedAt = this.d.now();
    dep.reason = reason;
    this.dirty = true;
    this.d.audit({ at: dep.removedAt, event: "removed", depositIndex: dep.depositIndex.toString(), leaf: dep.leaf, reason });
  }

  /** Reverses a removal: the label gets a new leaf, and the old line is marked REAPPROVED. */
  async reapprove(label: bigint): Promise<void> {
    const k = this.byLabel.get(label.toString());
    const dep = k ? this.deposits.get(k) : undefined;
    if (!dep || dep.state !== "removed") throw new Error("only a removed label can be re-approved");
    dep.past.push({ leaf: dep.leaf!, approvedAt: dep.approvedAt!, removedAt: dep.removedAt!, reason: "REAPPROVED" });
    dep.leaf = await this.tree.append(label);
    dep.approvedAt = this.d.now();
    dep.removedAt = undefined;
    dep.reason = undefined;
    dep.state = "approved";
    this.dirty = true;
    this.d.audit({ at: this.d.now(), event: "reapproved", depositIndex: dep.depositIndex.toString(), leaf: dep.leaf });
  }

  private findApproved(label: bigint): Deposit {
    const k = this.byLabel.get(label.toString());
    const dep = k ? this.deposits.get(k) : undefined;
    if (!dep || dep.state !== "approved") throw new Error("not an approved label");
    return dep;
  }

  /** The list file for the current tree. */
  list(): ListFile {
    const entries: ListEntry[] = [];
    for (const dep of this.deposits.values()) {
      const base = { depositIndex: dep.depositIndex.toString(), label: hex32(dep.label) };
      for (const p of dep.past) entries.push({ ...base, leaf: p.leaf, approvedAt: iso(p.approvedAt), removedAt: iso(p.removedAt), reason: p.reason });
      if (dep.state === "approved" || dep.state === "removed") {
        entries.push({ ...base, leaf: dep.leaf!, approvedAt: iso(dep.approvedAt!), removedAt: dep.removedAt ? iso(dep.removedAt) : null, reason: dep.reason ?? null });
      }
    }
    const c = this.d.config;
    return { version: 1, cluster: c.cluster, pool: c.pool, setId: c.setId, root: hex32(this.tree.root()), generatedAt: iso(this.d.now()), entries };
  }

  private async post(): Promise<bigint> {
    const bytes = canonicalList(this.list());
    const h = listHash(bytes);
    const root = this.tree.root();
    await this.d.publish(bytes, h);
    const sig = await this.d.postRoot(root, h);
    this.dirty = false;
    this.d.audit({ at: this.d.now(), event: "posted", root: hex32(root), listHash: Buffer.from(h).toString("hex"), size: this.tree.size, tx: sig ?? null });
    return root;
  }

  /** Everything needed to carry on after a restart. Holds public data only (wallets, labels, times, reasons). */
  snapshot(): string {
    return JSON.stringify({ version: 1, deposits: [...this.deposits.values()] }, (_, v) => (typeof v === "bigint" ? `${v}n` : v));
  }

  /** Restores a snapshot and rebuilds the tree from it. Call before the first step. */
  static async restore(d: OperatorDeps, snap: string): Promise<ListOperator> {
    const o = await ListOperator.create(d);
    const parsed = JSON.parse(snap, (_, v) => (typeof v === "string" && /^\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v)) as { version: number; deposits: Deposit[] };
    if (parsed.version !== 1) throw new Error("unknown snapshot version");
    for (const dep of parsed.deposits) {
      o.deposits.set(dep.depositIndex.toString(), dep);
      o.byLabel.set(dep.label.toString(), dep.depositIndex.toString());
      for (const p of dep.past) await o.tree.set(p.leaf, 0n);
      if (dep.state === "approved") await o.tree.set(dep.leaf!, dep.label);
      if (dep.state === "removed") await o.tree.set(dep.leaf!, 0n);
    }
    return o;
  }

  /** Sibling path for a leaf, for tests and a device that asks for the whole list (the operator never serves single paths). */
  path(leaf: number) {
    return this.tree.path(leaf);
  }
}

/**
 * The vendor over HTTP, in the relayer's `httpScreen` shape: `POST { addresses: [wallet] } → { allowed, reason? }`. Any error,
 * timeout or unexpected answer throws, so the deposit waits for the next interval instead of being approved or refused on a fault.
 */
export function httpVendorScreen(url: string, apiKey?: string, fetchImpl: typeof fetch = fetch): Screen {
  return async (wallet) => {
    const r = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify({ addresses: [wallet] }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await r.json()) as { allowed?: unknown; reason?: unknown };
    if (!r.ok || typeof body.allowed !== "boolean") throw new Error("vendor answer unusable");
    const reason = REASON_CODES.find((c) => c === body.reason);
    return { allowed: body.allowed, ...(reason ? { reason } : {}) };
  };
}
