/**
 * The clean-funds list operator (docs/clean-funds.md, section 7; C PR5): watches deposits, holds each through the waiting
 * window, asks the screening vendor, approves in batches so one label is never approved alone, handles removals, rebuilds the
 * approved-set tree, writes the list file and posts its root. Every decision goes to an append-only audit log with the vendor's
 * answer.
 *
 * Off unless CLEAN_FUNDS_OPERATOR=1, and devnet only: the declared cluster and the RPC's genesis hash must both say devnet.
 * A deposit can be blocked at any time before its approval is published, and is screened again right before that.
 * State is saved before anything is published, and nothing is published when the chain holds a list this state does not know,
 * so a restored old state cannot bring back a removed label.
 *
 * Deposits come from the indexer (`Deposited` events of the pool, payouts plan stage 5); publishing and root posting are injected,
 * since the `ApprovedSet` account and `post_root` land with C PRs 1 to 4 after the outside audit, and publishing is C PR6.
 */
import { REASON_CODES, canonicalList, hex32, listHash, parseList, type ListEntry, type ListFile, type ReasonCode } from "./listfile.js";
import { clusterOf } from "../cluster.js";
import { FIELD_P } from "../zk/field.js";
import { signStatement } from "./statement.js";
import { ApprovedTree, type TreeHash } from "./tree.js";

export interface SeenDeposit { depositIndex: bigint; wallet: string; amount: bigint; label: bigint; slot: number }

export type DepositState = "waiting" | "refused" | "ready" | "approved" | "removed";
interface Deposit {
  depositIndex: bigint; wallet: string; label: bigint; seenAt: number; state: DepositState;
  leaf?: number; approvedAt?: number; removedAt?: number; reason?: ReasonCode;
  /** Approved, but the root that says so is not confirmed as posted. */
  unpublished?: boolean;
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
  /** How long a signed statement holds (default a day); it is renewed at half that. */
  statementTtlSecs?: number;
}

export interface OperatorDeps {
  config: OperatorConfig;
  hash: TreeHash;
  /** Where CLEAN_FUNDS_OPERATOR is read from (default process.env). */
  env?: Record<string, string | undefined>;
  /** The RPC's genesis hash, asked before every publication. */
  genesisHash: () => Promise<string>;
  /** Signs list statements (the postman key). There is no default. */
  signer: { signMessage(message: Uint8Array): Promise<Uint8Array> };
  /** The `list_hash` the chain holds now, or null when none was posted. */
  onChainListHash: () => Promise<Uint8Array | null>;
  /** Keeps `snapshot()` (fileStore). Called before anything is published and after every change of the list. */
  save: (snapshot: string) => Promise<void>;
  screen?: Screen;
  /** Publishes the list file and its signed statement. Called before the root is posted, so a posted root always has its list. */
  publish: (bytes: Uint8Array, hash: Uint8Array, statement: Uint8Array) => Promise<void>;
  /**
   * Posts the root and list hash with the postman key (`post_root`, C PR2). `previous` is the list hash it replaces; the program
   * has to refuse the post when the account holds another (docs/clean-funds.md, section 5).
   */
  postRoot: (root: bigint, hash: Uint8Array, previous: Uint8Array | null) => Promise<string | void>;
  /** Append-only audit log: one JSON object per decision. */
  audit: (record: Record<string, unknown>) => void;
  /** Unix seconds. */
  now: () => number;
}

export interface StepResult { screened: number; refused: number; approved: number; held: number; posted: boolean; root?: bigint }

const iso = (s: number) => new Date(s * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
const hexOf = (b: Uint8Array) => Buffer.from(b).toString("hex");
const DEFAULT_STATEMENT_TTL_SECS = 86_400;

async function assertDevnet(d: OperatorDeps): Promise<void> {
  if (d.config.cluster !== "devnet" || clusterOf(await d.genesisHash()) !== "devnet") throw new Error("the list operator is devnet only");
}

/** What the last complete publication was. */
interface Posted { hash: string; generatedAt: number; signedUntil: number }

export class ListOperator {
  private deposits = new Map<string, Deposit>();
  private byLabel = new Map<string, string>();
  private dirty = false;
  private sequence = 0;
  private revision = 0;
  /** When the list being posted was first built: the same entries give the same hash on a retry. */
  private attemptAt: number | null = null;
  /** Blocks asked for and not yet carried out, and those a step carried out first. */
  private holds = new Map<bigint, ReasonCode>();
  private applied = new Set<bigint>();
  private lastPosted: Posted | null = null;
  /** Hashes sent to the chain whose posting was not confirmed here: any of them may be what it holds. */
  private pending: string[] = [];
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(private d: OperatorDeps, private tree: ApprovedTree) {}

  static async create(d: OperatorDeps): Promise<ListOperator> {
    if ((d.env ?? process.env).CLEAN_FUNDS_OPERATOR !== "1") throw new Error("the list operator is off: set CLEAN_FUNDS_OPERATOR=1");
    await assertDevnet(d);
    if (d.config.minBatch < 1) throw new Error("minBatch must be at least 1");
    return new ListOperator(d, await ApprovedTree.create(d.hash));
  }

  /** Records a deposit from the indexer. A repeat of the same deposit index is ignored; a label seen twice is refused as an error. */
  see(e: SeenDeposit): void {
    const k = e.depositIndex.toString();
    if (this.deposits.has(k)) return;
    if (e.label <= 0n || e.label >= FIELD_P || e.depositIndex < 0n || e.depositIndex >= 1n << 64n || this.byLabel.has(e.label.toString())) {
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

  /** Changes to the tree and publications run one at a time. */
  private serial<T>(job: () => Promise<T>): Promise<T> {
    const next = this.queue.then(job);
    this.queue = next.catch(() => {});
    return next;
  }

  /** One check interval: screen what passed its window, approve a batch if it is big enough, and post a new root if anything changed. */
  step(): Promise<StepResult> {
    return this.serial(() => this.runStep());
  }

  private async persist(): Promise<void> {
    this.revision++;
    await this.d.save(this.snapshot());
  }

  /** The vendor's answer about a deposit's wallet, or null when there is none to be had. */
  private async ask(dep: Deposit): Promise<{ allowed: boolean; reason: ReasonCode } | null> {
    const depositIndex = dep.depositIndex.toString();
    let answer: { allowed: boolean; reason?: ReasonCode };
    try {
      answer = this.d.screen ? await this.d.screen(dep.wallet) : { allowed: true };
    } catch {
      // A vendor error leaves the deposit waiting for the next interval; nothing is approved or published on an error.
      this.d.audit({ at: this.d.now(), event: "screen-error", depositIndex });
      return null;
    }
    const reason = answer.reason && answer.reason !== "REAPPROVED" && REASON_CODES.includes(answer.reason) ? answer.reason : undefined;
    this.d.audit({ at: this.d.now(), event: "screened", depositIndex, allowed: answer.allowed === true, reason: reason ?? null, vendor: this.d.screen ? "vendor" : "none" });
    return { allowed: answer.allowed === true, reason: reason ?? "HIGH_RISK" };
  }

  private refuse(dep: Deposit, reason: ReasonCode): void {
    dep.state = "refused";
    dep.reason = reason;
  }

  private async unapprove(dep: Deposit, reason: ReasonCode): Promise<void> {
    await this.tree.set(dep.leaf!, 0n);
    dep.state = "removed";
    dep.removedAt = this.d.now();
    dep.reason = reason;
    dep.unpublished = false;
    this.dirty = true;
    this.d.audit({ at: dep.removedAt, event: "removed", depositIndex: dep.depositIndex.toString(), leaf: dep.leaf, reason });
  }

  /** Carries out blocks asked for while a step was running, before they can be published over. */
  private async applyHolds(): Promise<void> {
    for (const [label, reason] of [...this.holds]) {
      const k = this.byLabel.get(label.toString());
      const dep = k ? this.deposits.get(k) : undefined;
      if (dep?.state === "waiting" || dep?.state === "ready") {
        this.refuse(dep, reason);
        this.d.audit({ at: this.d.now(), event: "blocked", depositIndex: k, reason });
      } else if (dep?.state === "approved" && dep.unpublished) await this.unapprove(dep, reason);
      else continue;
      this.applied.add(label);
      this.holds.delete(label);
    }
  }

  private async runStep(): Promise<StepResult> {
    const r: StepResult = { screened: 0, refused: 0, approved: 0, held: 0, posted: false };
    /** Screened in this step. */
    const fresh = new Set<Deposit>();
    for (const dep of this.deposits.values()) {
      if (dep.state !== "waiting" || this.d.now() - dep.seenAt < this.d.config.windowSecs) continue;
      const answer = await this.ask(dep);
      if (!answer) continue;
      r.screened++;
      if (answer.allowed) { dep.state = "ready"; fresh.add(dep); }
      else { this.refuse(dep, answer.reason); r.refused++; }
    }
    await this.applyHolds();
    const ready = () => [...this.deposits.values()].filter((x) => x.state === "ready").sort((a, b) => (a.depositIndex < b.depositIndex ? -1 : 1));
    let batch = ready();
    if (batch.length >= this.d.config.minBatch) {
      const unanswered = new Set<Deposit>();
      for (const dep of batch) {
        if (fresh.has(dep)) continue;
        const answer = await this.ask(dep);
        if (!answer) unanswered.add(dep);
        else if (answer.allowed) fresh.add(dep);
        else { this.refuse(dep, answer.reason); r.refused++; }
      }
      await this.applyHolds();
      batch = ready().filter((x) => !unanswered.has(x));
    }
    if (batch.length >= this.d.config.minBatch) {
      for (const dep of batch) {
        dep.leaf = await this.tree.append(dep.label);
        dep.approvedAt = this.d.now();
        dep.state = "approved";
        dep.unpublished = true;
        this.dirty = true;
        r.approved++;
        this.d.audit({ at: dep.approvedAt, event: "approved", depositIndex: dep.depositIndex.toString(), leaf: dep.leaf });
      }
    }
    r.held = ready().length;
    if (this.dirty) {
      const root = await this.post(fresh);
      if (root !== null) { r.root = root; r.posted = true; }
    } else if (this.lastPosted && this.d.now() >= this.lastPosted.signedUntil - this.ttl() / 2) await this.renew();
    return r;
  }

  /**
   * Removes an approved label: its leaf becomes 0 in the next root. A deposit not yet approved is refused instead. A block also
   * takes effect on a step that is already running, up to the moment its list is built.
   */
  remove(label: bigint, reason: Exclude<ReasonCode, "REAPPROVED">): Promise<void> {
    if ((reason as ReasonCode) === "REAPPROVED" || !REASON_CODES.includes(reason)) return Promise.reject(new Error("not a removal reason"));
    this.holds.set(label, reason);
    return this.serial(() => this.runRemove(label, reason)).finally(() => this.holds.delete(label));
  }

  private async runRemove(label: bigint, reason: ReasonCode): Promise<void> {
    if (!this.applied.delete(label)) {
      const k = this.byLabel.get(label.toString());
      const dep = k ? this.deposits.get(k) : undefined;
      if (dep?.state === "waiting" || dep?.state === "ready") {
        this.refuse(dep, reason);
        this.d.audit({ at: this.d.now(), event: "blocked", depositIndex: k, reason });
      } else await this.unapprove(this.findApproved(label), reason);
    }
    await this.persist();
  }

  /** Reverses a removal: the label gets a new leaf, and the old line is marked REAPPROVED. */
  reapprove(label: bigint): Promise<void> {
    return this.serial(() => this.runReapprove(label));
  }

  private async runReapprove(label: bigint): Promise<void> {
    const k = this.byLabel.get(label.toString());
    const dep = k ? this.deposits.get(k) : undefined;
    if (!dep || dep.state !== "removed") throw new Error("only a removed label can be re-approved");
    dep.past.push({ leaf: dep.leaf!, approvedAt: dep.approvedAt!, removedAt: dep.removedAt!, reason: "REAPPROVED" });
    dep.leaf = await this.tree.append(label);
    dep.approvedAt = this.d.now();
    dep.removedAt = undefined;
    dep.reason = undefined;
    dep.state = "approved";
    dep.unpublished = true;
    this.dirty = true;
    this.d.audit({ at: this.d.now(), event: "reapproved", depositIndex: dep.depositIndex.toString(), leaf: dep.leaf });
    await this.persist();
  }

  private findApproved(label: bigint): Deposit {
    const k = this.byLabel.get(label.toString());
    const dep = k ? this.deposits.get(k) : undefined;
    if (!dep || dep.state !== "approved") throw new Error("not an approved label");
    return dep;
  }

  /** The list file for the current tree. */
  list(generatedAt = this.d.now()): ListFile {
    const entries: ListEntry[] = [];
    for (const dep of this.deposits.values()) {
      const base = { depositIndex: dep.depositIndex.toString(), label: hex32(dep.label) };
      for (const p of dep.past) entries.push({ ...base, leaf: p.leaf, approvedAt: iso(p.approvedAt), removedAt: iso(p.removedAt), reason: p.reason });
      if (dep.state === "approved" || dep.state === "removed") {
        entries.push({ ...base, leaf: dep.leaf!, approvedAt: iso(dep.approvedAt!), removedAt: dep.removedAt ? iso(dep.removedAt) : null, reason: dep.reason ?? null });
      }
    }
    const c = this.d.config;
    return { version: 1, cluster: c.cluster, pool: c.pool, setId: c.setId, root: hex32(this.tree.root()), generatedAt: iso(generatedAt), entries: entries.sort((a, b) => a.leaf - b.leaf) };
  }

  private ttl(): number {
    return this.d.config.statementTtlSecs ?? DEFAULT_STATEMENT_TTL_SECS;
  }

  /** Refuses to publish off devnet, or over a list posted from a newer state or by another operator. */
  private async check(): Promise<Uint8Array | null> {
    await assertDevnet(this.d);
    const chain = await this.d.onChainListHash();
    const known = chain ? [this.lastPosted?.hash, ...this.pending].includes(hexOf(chain)) : this.lastPosted === null;
    if (!known) throw new Error("the chain holds a list this state does not know: the state is older than what was posted");
    return chain;
  }

  /** Saves the next sequence number, then signs and publishes `bytes` under it. */
  private async publish(bytes: Uint8Array, hash: Uint8Array, root: bigint): Promise<number> {
    const c = this.d.config, until = this.d.now() + this.ttl();
    // Never behind the clock: a state copied back from earlier does not sign under a number already used.
    this.sequence = Math.max(this.sequence + 1, this.d.now());
    await this.persist();
    const statement = await signStatement(
      { version: 1, cluster: c.cluster, pool: c.pool, setId: c.setId, sequence: this.sequence, listHash: hexOf(hash), root: hex32(root), expiresAt: iso(until) },
      this.d.signer,
    );
    await this.d.publish(bytes, hash, statement);
    return until;
  }

  /** Publishes and posts the current list. Null when it has to wait because an approval in it cannot be screened again. */
  private async post(fresh: Set<Deposit>): Promise<bigint | null> {
    const previous = await this.check();
    for (const dep of this.deposits.values()) {
      if (dep.state !== "approved" || !dep.unpublished || fresh.has(dep)) continue;
      const answer = await this.ask(dep);
      if (!answer) return null; // remove() is the way past a vendor that stays silent
      if (!answer.allowed) await this.unapprove(dep, answer.reason);
    }
    await this.applyHolds();
    // Nothing is awaited between here and the list's bytes: a later block goes into the next list.
    let generatedAt = this.attemptAt ?? this.d.now();
    let bytes = canonicalList(this.list(generatedAt));
    if (!this.pending.includes(hexOf(listHash(bytes)))) {
      generatedAt = this.d.now();
      bytes = canonicalList(this.list(generatedAt));
    }
    this.attemptAt = generatedAt;
    parseList(bytes); // never publish what a reader would refuse
    const h = listHash(bytes);
    const root = this.tree.root();
    const included = [...this.deposits.values()].filter((x) => x.state === "approved" && x.unpublished);
    if (!this.pending.includes(hexOf(h))) this.pending.push(hexOf(h));
    const signedUntil = await this.publish(bytes, h, root);
    const sig = await this.d.postRoot(root, h, previous);
    this.lastPosted = { hash: hexOf(h), generatedAt, signedUntil };
    this.pending = [];
    this.attemptAt = null;
    this.dirty = false;
    for (const dep of included) dep.unpublished = false;
    await this.persist();
    this.d.audit({ at: this.d.now(), event: "posted", root: hex32(root), listHash: hexOf(h), size: this.tree.size, tx: sig ?? null });
    return root;
  }

  /** A new statement for the list already posted; nothing goes on chain. */
  private async renew(): Promise<void> {
    await this.check();
    const last = this.lastPosted!;
    const bytes = canonicalList(this.list(last.generatedAt));
    const h = listHash(bytes);
    if (hexOf(h) !== last.hash) throw new Error("the list differs from the one posted");
    last.signedUntil = await this.publish(bytes, h, this.tree.root());
    await this.persist();
    this.d.audit({ at: this.d.now(), event: "renewed", listHash: last.hash, sequence: this.sequence });
  }

  /** Everything needed to carry on after a restart. Holds public data only (wallets, labels, times, reasons). */
  snapshot(): string {
    const { cluster, pool, setId } = this.d.config;
    const state = { version: 1, cluster, pool, setId, revision: this.revision, attemptAt: this.attemptAt, sequence: this.sequence, lastPosted: this.lastPosted, pending: this.pending, dirty: this.dirty, deposits: [...this.deposits.values()] };
    return JSON.stringify(state, (_, v) => (typeof v === "bigint" ? `${v}n` : v));
  }

  /** Restores a snapshot and rebuilds the tree from it. Call before the first step. */
  static async restore(d: OperatorDeps, snap: string): Promise<ListOperator> {
    const o = await ListOperator.create(d);
    const parsed = JSON.parse(snap, (_, v) => (typeof v === "string" && /^\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v)) as
      { version: number; cluster: string; pool: string; setId: number; revision: number; attemptAt: number | null; sequence: number; lastPosted: Posted | null; pending: string[]; dirty: boolean; deposits: Deposit[] };
    if (parsed.version !== 1) throw new Error("unknown snapshot version");
    if (parsed.cluster !== d.config.cluster || parsed.pool !== d.config.pool || parsed.setId !== d.config.setId) throw new Error("this snapshot is of another pool, set or network");
    ({ revision: o.revision, attemptAt: o.attemptAt, sequence: o.sequence, lastPosted: o.lastPosted, pending: o.pending, dirty: o.dirty } = parsed);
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
  const u = URL.canParse(url) ? new URL(url) : null;
  const local = !!u && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (!u || !(u.protocol === "https:" || (u.protocol === "http:" && local))) throw new Error("bad vendor address: https, or http on this machine only");
  return async (wallet) => {
    const r = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify({ addresses: [wallet] }),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await r.json()) as { allowed?: unknown; reason?: unknown };
    if (!r.ok || typeof body.allowed !== "boolean") throw new Error("vendor answer unusable");
    const reason = REASON_CODES.find((c) => c === body.reason);
    return { allowed: body.allowed, ...(reason ? { reason } : {}) };
  };
}
