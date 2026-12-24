/**
 * One watchtower pass (docs/watchtower.md section 10): read every covered position, plan, send the refreshes that are due, drop dead
 * ladders, and raise trader and operator alerts. The chain reads and the sending are injected, so the pass is tested without a chain.
 *
 * It sends only `refresh_delegated`, signed by the watchtower key, with proofs the owners uploaded. It never sends a forfeit, an
 * observation or anything that touches funds.
 */
import type { PublicKey } from "@solana/web3.js";
import type { Condition } from "../monitor.js";
import type { ProofId } from "./proofid.js";
import type { LadderStore } from "./watchtower-store.js";
import type { RefreshLog } from "./watchtower-log.js";
import { Unconfirmed, type WatchedState } from "./watchtower-chain.js";
import type { LiveStatus } from "./watchtower-live.js";
import { within } from "./within.js";
import { uploadAfterDelete } from "./watchtower-store.js";
import type { LadderHeader } from "./ladder.js";
import { planOne, planWatch, type AlertReason, type DropAction, type DropReason, type RefreshAction, type RefreshBackoff, type Watched } from "./watchtower.js";

/** Something the trader should hear about once (web push in W PR6; logged until then). */
export interface TraderNotice {
  account: PublicKey;
  owner: PublicKey;
  hash: string;
  reason: DropReason | AlertReason | "forfeited" | "refreshed";
}

export interface ServiceDeps {
  store: LadderStore;
  watchtower: PublicKey;
  /** The proof version and key fingerprint the program accepts (`proofOfIdl`). */
  proof: ProofId | undefined;
  backoff: RefreshBackoff;
  read: (wanted: { account: PublicKey; market: PublicKey }[]) => Promise<{ slot: number; now: number; states: Map<string, WatchedState> }>;
  /** Builds, signs (with `a.refresher`) and confirms one `refresh_delegated`. Returns the transaction signature; throws on failure. */
  send: (a: RefreshAction, s: WatchedState) => Promise<string | void>;
  /** The key pool, when the watchtower signs with several keys. */
  pool?: { has(k: PublicKey): boolean };
  /** The public refresh log. */
  refreshLog?: RefreshLog;
  notify?: (n: TraderNotice) => void | Promise<void>;
  log?: (m: string) => void;
  /** Refreshes sent at most per pass (the rest wait for the next one, most urgent first). */
  maxSends?: number;
  /** Refreshes in flight at once. */
  concurrency?: number;
  /** Longest (ms) one send may take before the pass stops waiting for it. */
  sendTimeoutMs?: number;
  /** Longest (ms) a send that has not returned keeps its position from being sent again. */
  inFlightMaxMs?: number;
  /**
   * The program on chain against this build's IDL (`LiveProof`). On a mismatch nothing happens; while it cannot be read, refreshes are
   * sent but nothing is dropped or restored.
   */
  live?: { check(): Promise<LiveStatus> };
  /** Longest (ms) a pass waits for its chain read (default 30,000). */
  readTimeoutMs?: number;
  /** Whether a sent transaction landed, for a refresh that was not confirmed in time. */
  landed?: (signature: string) => Promise<boolean>;
  /** Whether a set-aside ladder still fits the caps. */
  room?: (ladder: LadderHeader, size: number) => boolean;
}

export interface PassResult {
  now: number;
  covered: number;
  refreshed: number;
  failed: number;
  dropped: number;
  /** Accounts whose ladder was dropped because the position was forfeited: each one is a missed job. */
  forfeited: PublicKey[];
  /** Accounts whose ladder was dropped because they were opened under other proofs than this build's. */
  outdated: PublicKey[];
  /** Markets whose ladders were all dropped for an Fmax change (the max rate was lowered). */
  fmaxChanged: PublicKey[];
  /** Refreshes due but not sent this pass because of `maxSends`. */
  deferred: number;
  /** Sent and not confirmed in time: the next read says whether each landed. */
  unconfirmed?: number;
  /** Set-aside ladders put back. */
  restored?: number;
  /** Why the pass did nothing: the program on chain does not match this build. */
  halted?: string;
  /** Why nothing was dropped or restored: the program on chain could not be read. */
  unjudged?: string;
  /** Ladder steps that failed (disk, or a ladder that could not be planned); the rest of the pass went on. */
  errors?: number;
  /** Most positions read as missing at once: nothing was set aside on that read. */
  rpcFault?: boolean;
}

const short = (k: PublicKey): string => k.toBase58().slice(0, 6);
export const DEFAULT_MAX_SENDS = 20;
export const DEFAULT_CONCURRENCY = 8;
export const DEFAULT_SEND_TIMEOUT_MS = 8_000;
/** Shorter than any grace: a hung request must not keep a position from its refresh. */
export const DEFAULT_IN_FLIGHT_MAX_MS = 30_000;
export const DEFAULT_READ_TIMEOUT_MS = 30_000;
/** A position in one of these states never opens again. */
const FINAL: readonly string[] = ["Closed", "Forfeited", "Done"];
/** A drop reason must hold on this many reads, this many slots apart from first to last, before the ladder is set aside. */
export const DROP_PASSES = 3;
export const DROP_SLOTS = 150;

/** What one pass leaves for the next, per store. */
interface Memory {
  drops: Map<string, { reason: DropReason; hash: string; reads: number; first: number; last: number }>;
  /** Position -> when a send that has not returned stops counting (ms). */
  inFlight: Map<string, number>;
  /** Positions that read as missing on the last read that did not look like an RPC fault. */
  missing: Set<string>;
  /** Position -> a refresh sent and not yet known to have landed. */
  sent: Map<string, Sent>;
  /** Position -> the creation slot of the account its stored ladder was for. */
  lives: Map<string, bigint>;
}
interface Sent { hash: string; seq: bigint; range: number; refresher: PublicKey; signatures: string[] }
const memories = new WeakMap<LadderStore, Memory>();
function memoryOf(store: LadderStore): Memory {
  let m = memories.get(store);
  if (!m) memories.set(store, (m = { drops: new Map(), inFlight: new Map(), missing: new Set(), sent: new Map(), lives: new Map() }));
  return m;
}

/** The chain says this ladder's own position (same owner and commitment) is over: no later read can say otherwise. */
function finished(st: WatchedState, l: LadderHeader, life?: bigint): boolean {
  const a = st.account;
  return !!a && FINAL.includes(a.status) && a.owner.equals(l.owner) && (life === undefined || a.createdSlot === life)
    && a.commitment.length === l.commitment.length && a.commitment.every((x, i) => x === l.commitment[i]);
}

/** Counts a read that gives `a`; true once it has held long enough to act on. */
function confirmed(m: Memory, a: DropAction, slot: number): boolean {
  const k = a.account.toBase58();
  let seen = m.drops.get(k);
  if (!seen || seen.reason !== a.reason || seen.hash !== a.hash) m.drops.set(k, (seen = { reason: a.reason, hash: a.hash, reads: 0, first: slot, last: -1 }));
  if (slot > seen.last) { seen.reads++; seen.last = slot; }
  return seen.reads >= DROP_PASSES && seen.last - seen.first >= DROP_SLOTS;
}

const staleMark = (e: unknown): boolean => `${e instanceof Error ? e.message : e}\n${((e as { logs?: string[] })?.logs ?? []).join("\n")}`.includes("StaleMark");

/**
 * Runs one pass. `told` remembers which notices went out (ladder hash and reason), so each goes to the trader once; entries for ladders
 * no longer stored are forgotten. Refreshes are sent before anything is dropped or restored, and a step that fails for one ladder
 * (a full disk, a file that is gone) is counted and leaves the others alone.
 */
export async function runWatchPass(d: ServiceDeps, told: Set<string>): Promise<PassResult> {
  const log = d.log ?? (() => {});
  const memory = memoryOf(d.store);
  let stored = d.store.all();
  // A ladder for a later account at an address starts with nothing remembered about the earlier one.
  for (const s of stored) {
    if (s.life === undefined) continue;
    const k = s.ladder.account.toBase58(), was = memory.lives.get(k);
    if (was !== undefined && was !== s.life) {
      d.backoff.succeeded(s.ladder.account);
      for (const kept of [memory.drops, memory.inFlight, memory.sent]) kept.delete(k);
    }
    memory.lives.set(k, s.life);
  }
  const res: PassResult = { now: 0, covered: stored.length, refreshed: 0, failed: 0, dropped: 0, forfeited: [], outdated: [], fmaxChanged: [], deferred: 0, unconfirmed: 0, restored: 0, errors: 0 };
  const step = <T>(what: string, account: PublicKey, work: () => T): T | undefined => {
    try {
      return work();
    } catch (e) {
      res.errors!++;
      log(`${what} failed for ${short(account)}: ${e instanceof Error ? e.message.split("\n")[0] : "error"}`);
      return undefined;
    }
  };

  /** False: the program accepts other proofs, and the pass stops. Sets `judge`. */
  let judge = true;
  const look = async (): Promise<boolean> => {
    if (!d.live) return true;
    const s = await d.live.check();
    if (s.status === "match") return true;
    judge = false;
    memory.drops.clear();
    if (s.status === "unreadable") { res.unjudged = s.why; return true; }
    res.halted = `${s.status}: ${s.why}`;
    return false;
  };
  if (!(await look())) return res;
  const aside = d.store.asideAll();
  const hashes = new Set(stored.map((s) => s.hash));
  for (const k of told) if (!hashes.has(k.split(":")[0])) told.delete(k);
  if (!stored.length && !aside.length) return res;

  const read = await within(d.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS, d.read([...stored, ...aside].map((s) => ({ account: s.ladder.account, market: s.ladder.market }))));
  const { now, states } = read;
  res.now = now;
  // Uploads and deletes may have come while the chain was read.
  stored = d.store.all();
  const stateOf = (account: PublicKey): WatchedState => states.get(account.toBase58()) ?? { entry: null };
  const watched: Watched[] = stored.filter((s) => states.has(s.ladder.account.toBase58())).map((s) => {
    const st = stateOf(s.ladder.account);
    return { ladder: s.ladder, hash: s.hash, life: s.life, account: st.account, entry: st.entry, market: st.market, proofAt: (seq, range) => d.store.proof(s.ladder.account, seq, range) };
  });
  const actions = planWatch({ watchtower: d.watchtower, pool: d.pool, proof: d.proof, now, watched, blocked: d.backoff.blocked });
  res.errors! += actions.filter((a) => a.kind === "skip" && a.reason === "error").length;
  // "Outdated" rests on this build's idea of the current proofs: look at the program again before acting on it.
  if (judge && actions.some((a) => a.kind === "drop" && a.reason === "outdated") && !(await look())) return res;

  // Most positions vanishing between two reads is the RPC's doing. Those already missing on the last good read do not count.
  const gone = watched.filter((w) => (!w.account || !w.entry) && !(w.account && FINAL.includes(w.account.status))).map((w) => w.ladder.account.toBase58());
  const fresh = gone.filter((k) => !memory.missing.has(k)).length;
  res.rpcFault = fresh >= 2 && fresh * 2 > watched.length - (gone.length - fresh);
  if (!res.rpcFault) memory.missing = new Set(gone);

  const owners = new Map([...stored, ...aside].map((s) => [s.hash, s.ladder.owner]));
  const tell = async (account: PublicKey, hash: string, reason: TraderNotice["reason"], once = true) => {
    const key = `${hash}:${reason}`;
    if (once && told.has(key)) return;
    told.add(key);
    try { await d.notify?.({ account, owner: owners.get(hash)!, hash, reason }); } catch { /* a notice never stops the pass */ }
  };
  const refreshed = async (account: PublicKey, s: Sent, signature: string | undefined) => {
    d.refreshLog?.add("refresh", account, s.refresher, { seq: s.seq, range: s.range, signature });
    res.refreshed++;
    log(`refreshed ${short(account)} seq ${s.seq} range ${s.range}`);
    await tell(account, s.hash, "refreshed", false);
  };

  // Refreshes not confirmed in time, on positions whose seq has moved since. Whether they were ours is asked after this pass's sends.
  const late: [PublicKey, Sent][] = [];
  for (const [k, sent] of memory.sent) {
    const held = stored.find((x) => x.ladder.account.toBase58() === k);
    const account = states.get(k)?.account;
    if (held && (!account || account.seq <= sent.seq)) continue;
    memory.sent.delete(k);
    if (!held) continue;
    d.backoff.succeeded(held.ladder.account);
    late.push([held.ladder.account, sent]);
  }

  const due: RefreshAction[] = [];
  const drops: DropAction[] = [];
  for (const a of actions) {
    const held = d.store.get(a.account);
    if (held?.hash === a.hash) {
      held.dead = a.kind === "drop" && (judge || a.reason !== "outdated");
      held.spent = a.kind === "alert" && (a.reason === "exhausted" || a.reason === "ahead");
    }
    if (a.kind === "drop") { drops.push(a); continue; }
    memory.drops.delete(a.account.toBase58());
    if (a.kind === "refresh") due.push(a);
    else if (a.kind === "alert") await tell(a.account, a.hash, a.reason);
  }

  // Due refreshes, most urgent first, a few side by side; one in flight per position, also across passes.
  const idle = due.filter((a) => !((memory.inFlight.get(a.account.toBase58()) ?? 0) > Date.now()));
  const queue = idle.slice(0, d.maxSends ?? DEFAULT_MAX_SENDS);
  res.deferred = idle.length - queue.length;
  /** A send of ours has confirmed: nothing is waiting on this position any more. */
  const done = (account: PublicKey) => { memory.sent.delete(account.toBase58()); d.backoff.succeeded(account); };
  const one = async (a: RefreshAction) => {
    const k = a.account.toBase58();
    const until = Date.now() + (d.inFlightMaxMs ?? DEFAULT_IN_FLIGHT_MAX_MS);
    memory.inFlight.set(k, until);
    const sending = Promise.resolve().then(() => d.send(a, stateOf(a.account)));
    // A later send of the same position has its own mark, which an old one returning late leaves alone.
    void sending.finally(() => { if (memory.inFlight.get(k) === until) memory.inFlight.delete(k); }).catch(() => {});
    const before = memory.sent.get(k);
    const mine: Sent = { hash: a.hash, seq: a.seq, range: a.range, refresher: a.refresher, signatures: before?.seq === a.seq ? before.signatures.slice(-3) : [] };
    let timer: NodeJS.Timeout | undefined, stopped = false;
    try {
      const sig = await Promise.race([
        sending,
        new Promise<never>((_, reject) => { timer = setTimeout(() => { stopped = true; reject(new Unconfirmed("not confirmed in time")); }, d.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS); }),
      ]);
      done(a.account);
      await refreshed(a.account, mine, sig || undefined);
    } catch (e) {
      if (e instanceof Unconfirmed) {
        if (e.signature) mine.signatures.push(e.signature);
        memory.sent.set(k, mine);
        d.backoff.noConfirmation(a.account);
        res.unconfirmed!++;
        log(`refresh not confirmed yet ${short(a.account)} seq ${a.seq}`);
        // A send that answers after the pass stopped waiting has confirmed.
        if (stopped) void sending.then((sig) => {
          if (memory.sent.get(k) !== mine) return;
          done(a.account);
          return refreshed(a.account, mine, sig || undefined);
        }).catch(() => {});
        return;
      }
      // A mark that went stale under the transaction is no fault of the position: the next fresh mark is tried at once.
      if (!staleMark(e)) d.backoff.failed(a.account, now);
      d.refreshLog?.add("refresh-failed", a.account, a.refresher, { seq: a.seq, range: a.range });
      res.failed++;
      log(`refresh failed ${short(a.account)} (${d.backoff.failures(a.account)} in a row): ${e instanceof Error ? e.message.split("\n")[0] : "error"}`);
    } finally {
      clearTimeout(timer);
    }
  };
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(d.concurrency ?? DEFAULT_CONCURRENCY, queue.length) }, async () => {
    while (next < queue.length) await one(queue[next++]);
  }));

  for (const [account, sent] of late) {
    try {
      let signature: string | undefined;
      for (const sig of sent.signatures) if (!d.landed || (await within(DEFAULT_SEND_TIMEOUT_MS, d.landed(sig)))) signature = sig;
      if (signature) await refreshed(account, sent, signature);
    } catch {
      // asked again on the next pass, unless a newer send has taken its place
      if (!memory.sent.has(account.toBase58())) memory.sent.set(account.toBase58(), sent);
    }
  }

  // Dead ladders. A finished position's goes for good; a reason a bad read could produce only sets it aside.
  for (const a of judge ? drops : []) {
    const held = d.store.get(a.account);
    const st = stateOf(a.account);
    const slot = st.slot ?? read.slot;
    // Only the ladder this pass looked at, on a read no older than its upload's.
    if (held?.hash !== a.hash || slot < held.slot) continue;
    const final = finished(st, held.ladder, held.life);
    if (!final && res.rpcFault) { memory.drops.delete(a.account.toBase58()); continue; }
    if (!confirmed(memory, a, slot)) continue;
    const forfeited = a.reason === "closed" && st.account?.status === "Forfeited";
    const reason = forfeited ? "forfeited" : a.reason;
    if (!step(final ? "delete" : "set aside", a.account, () => (final ? d.store.delete(a.account) : d.store.setAside(a.account, a.reason, now)))) continue;
    memory.drops.delete(a.account.toBase58());
    d.backoff.succeeded(a.account);
    res.dropped++;
    if (forfeited) res.forfeited.push(a.account);
    if (a.reason === "outdated") res.outdated.push(a.account);
    if (a.reason === "fmax" && st.market && !res.fmaxChanged.some((m) => m.equals(st.market!.address))) res.fmaxChanged.push(st.market.address);
    log(`dropped ${short(a.account)}: ${reason} (${final ? "deleted" : "set aside"})`);
    d.refreshLog?.add("drop", a.account, held.ladder.watchtower, { reason });
    await tell(a.account, a.hash, reason);
  }

  // Set-aside ladders come back when their own read, no older than their upload's, finds nothing against them.
  for (const s of judge ? d.store.asideAll() : []) {
    const account = s.ladder.account;
    if (!states.has(account.toBase58()) || d.store.get(account)) continue;
    step("restore", account, () => {
      const st = stateOf(account);
      const slot = st.slot ?? read.slot;
      if (slot < s.slot) return;
      if (finished(st, s.ladder, s.life)) {
        if (confirmed(memory, { kind: "drop", account, hash: s.hash, reason: "closed" }, slot)) d.store.delete(account);
        return;
      }
      if (!st.market) return;
      const a = planOne({ ladder: s.ladder, hash: s.hash, life: s.life, account: st.account, entry: st.entry, market: st.market, proofAt: () => undefined }, d.watchtower, now, undefined, d.pool, d.proof);
      if (a.kind === "drop" || !uploadAfterDelete(s.issued, d.store.tombstone(account), s.ladder.owner) || d.room?.(s.ladder, s.size) === false) return;
      if (!d.store.restore(account)) return;
      res.restored!++;
      log(`restored ${short(account)}: it reads healthy again`);
      d.refreshLog?.add("restore", account, s.ladder.watchtower);
    });
  }
  try {
    d.store.pruneAside(now);
  } catch {
    res.errors!++;
  }
  return res;
}

/** Events (a forfeit of a watched position, a market's max rate change) stay raised this long, then clear. */
export const EVENT_ALERT_MS = 3_600_000;
export const LOW_WATCHTOWER_SOL_LAMPORTS = 200_000_000n;
export const REFRESH_FAIL_ALERT = 3;

/** Operator alert conditions for `Monitor.update` (section 10). Keeps recent events in `events` (key -> time raised). */
export function operatorConditions(
  r: PassResult,
  o: { balanceLamports?: bigint; backoff: RefreshBackoff; covered: readonly PublicKey[]; nowMs: number; events: Map<string, { at: number; message: string }> },
): Condition[] {
  for (const a of r.forfeited) o.events.set(`forfeit:${a.toBase58()}`, { at: o.nowMs, message: `watched position ${short(a)} was forfeited: a missed refresh` });
  for (const m of r.fmaxChanged) o.events.set(`fmax:${m.toBase58()}`, { at: o.nowMs, message: `market ${short(m)}: max rate changed, its ladders were dropped; check traders were alerted` });
  for (const a of r.outdated) o.events.set(`outdated:${a.toBase58()}`, { at: o.nowMs, message: `position ${short(a)} was opened under other proofs than the program accepts and its ladder was set aside: expected once after a program upgrade` });
  const out: Condition[] = [];
  for (const [key, e] of o.events) {
    const active = o.nowMs - e.at < EVENT_ALERT_MS;
    out.push({ key, active, message: e.message });
    if (!active) o.events.delete(key);
  }
  out.push({
    key: "program-proof", active: !!(r.halted || r.unjudged),
    message: r.halted ? `watchtower halted, nothing is refreshed: ${r.halted}` : `the program could not be read, nothing is dropped or restored: ${r.unjudged ?? ""}`,
  });
  out.push({ key: "pass-errors", active: !!r.errors, message: `${r.errors ?? 0} ladder steps failed in one pass: check the disk and the log` });
  out.push({ key: "rpc-fault", active: !!r.rpcFault, message: "most covered positions read as missing at once: check the RPC and its cluster" });
  if (o.balanceLamports !== undefined) {
    out.push({ key: "low-sol", active: o.balanceLamports < LOW_WATCHTOWER_SOL_LAMPORTS, message: `watchtower key balance is ${Number(o.balanceLamports) / 1e9} SOL (top up above 0.2)` });
  }
  for (const a of o.covered) {
    const f = Math.max(o.backoff.failures(a), o.backoff.unconfirmed(a));
    out.push({ key: `refresh-fail:${a.toBase58()}`, active: f >= REFRESH_FAIL_ALERT, message: `refresh of ${short(a)} failing (${f} in a row)` });
  }
  if (r.deferred) out.push({ key: "deferred", active: true, message: `${r.deferred} due refreshes waited for the next pass (raise --max-sends?)` });
  else out.push({ key: "deferred", active: false, message: "due refreshes waited for the next pass" });
  return out;
}
