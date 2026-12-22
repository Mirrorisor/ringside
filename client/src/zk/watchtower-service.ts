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
  /** The program on chain against this build's IDL (`LiveProof`). Without a match nothing is sent or set aside. */
  live?: { check(force?: boolean): Promise<LiveStatus> };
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
  /** Why the pass did nothing: the program on chain does not match this build, or could not be read. */
  halted?: string;
  /** Most positions read as missing at once: nothing was set aside on that read. */
  rpcFault?: boolean;
}

const short = (k: PublicKey): string => k.toBase58().slice(0, 6);
export const DEFAULT_MAX_SENDS = 20;
export const DEFAULT_CONCURRENCY = 8;
export const DEFAULT_SEND_TIMEOUT_MS = 8_000;
/** Shorter than any grace: a hung request must not keep a position from its refresh. */
export const DEFAULT_IN_FLIGHT_MAX_MS = 30_000;
/** A drop reason must hold on this many reads, this many slots apart from first to last, before the ladder is set aside. */
export const DROP_PASSES = 3;
export const DROP_SLOTS = 150;

/** What one pass leaves for the next, per store. */
interface Memory {
  drops: Map<string, { reason: DropReason; hash: string; reads: number; first: number; last: number }>;
  /** Position -> when a send that has not returned stops counting (ms). */
  inFlight: Map<string, number>;
}
const memories = new WeakMap<LadderStore, Memory>();
function memoryOf(store: LadderStore): Memory {
  let m = memories.get(store);
  if (!m) memories.set(store, (m = { drops: new Map(), inFlight: new Map() }));
  return m;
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
 * no longer stored are forgotten.
 */
export async function runWatchPass(d: ServiceDeps, told: Set<string>): Promise<PassResult> {
  const log = d.log ?? (() => {});
  const memory = memoryOf(d.store);
  let stored = d.store.all();
  const res: PassResult = { now: 0, covered: stored.length, refreshed: 0, failed: 0, dropped: 0, forfeited: [], outdated: [], fmaxChanged: [], deferred: 0, unconfirmed: 0, restored: 0 };
  const halt = (s: LiveStatus): PassResult => {
    memory.drops.clear();
    res.halted = s.status === "match" ? undefined : `${s.status}: ${s.why}`;
    return res;
  };
  if (d.live) {
    const s = await d.live.check();
    if (s.status !== "match") return halt(s);
  }
  const aside = d.store.asideAll?.() ?? [];
  const live = new Set(stored.map((s) => s.hash));
  for (const k of told) if (!live.has(k.split(":")[0])) told.delete(k);
  if (!stored.length && !aside.length) return res;

  const read = await d.read([...stored, ...aside].map((s) => ({ account: s.ladder.account, market: s.ladder.market })));
  const { now, states } = read;
  res.now = now;
  // Uploads and deletes may have come while the chain was read.
  stored = d.store.all();
  const stateOf = (account: PublicKey): WatchedState => states.get(account.toBase58()) ?? { entry: null };
  const watched: Watched[] = stored.filter((s) => states.has(s.ladder.account.toBase58())).map((s) => {
    const st = stateOf(s.ladder.account);
    return {
      ladder: s.ladder, hash: s.hash, account: st.account, entry: st.entry, market: st.market,
      // A store that holds whole ladders (a test's) needs no read.
      proofAt: d.store.proof ? (seq, range) => d.store.proof(s.ladder.account, seq, range) : undefined,
    };
  });
  const actions = planWatch({ watchtower: d.watchtower, pool: d.pool, proof: d.proof, now, watched, blocked: d.backoff.blocked });
  // "Outdated" rests on this build's idea of the current proofs: look at the program again before acting on it.
  if (d.live && actions.some((a) => a.kind === "drop" && a.reason === "outdated")) {
    const s = await d.live.check(true);
    if (s.status !== "match") return halt(s);
  }
  const missing = watched.filter((w) => !w.account || !w.entry).length;
  res.rpcFault = missing >= 2 && missing * 2 > watched.length;

  const owners = new Map(stored.map((s) => [s.hash, s.ladder.owner]));
  const tell = async (account: PublicKey, hash: string, reason: TraderNotice["reason"], once = true) => {
    const key = `${hash}:${reason}`;
    if (once && told.has(key)) return;
    told.add(key);
    try { await d.notify?.({ account, owner: owners.get(hash)!, hash, reason }); } catch { /* a notice never stops the pass */ }
  };

  const due: RefreshAction[] = [];
  for (const a of actions) {
    const st = stateOf(a.account);
    const held = d.store.get(a.account);
    const slot = st.slot ?? read.slot;
    if (a.kind === "drop") {
      // Only the ladder this pass looked at, only on a read no older than its upload's, and never on a read that looks broken.
      if (held?.hash !== a.hash) continue;
      if (res.rpcFault) { memory.drops.delete(a.account.toBase58()); continue; }
      if (slot < (held.slot ?? 0) || !confirmed(memory, a, slot)) continue;
      // With no room to set it aside, the ladder stays where it is; nothing is sent from it while the reason holds.
      if (!d.store.setAside(a.account, a.reason, now)) continue;
      memory.drops.delete(a.account.toBase58());
      d.backoff.succeeded(a.account);
      res.dropped++;
      const forfeited = a.reason === "closed" && st.account?.status === "Forfeited";
      if (forfeited) res.forfeited.push(a.account);
      if (a.reason === "outdated") res.outdated.push(a.account);
      if (a.reason === "fmax" && st.market && !res.fmaxChanged.some((m) => m.equals(st.market!.address))) res.fmaxChanged.push(st.market.address);
      log(`dropped ${short(a.account)}: ${forfeited ? "forfeited" : a.reason} (set aside)`);
      d.refreshLog?.add("drop", a.account, held.ladder.watchtower, { reason: forfeited ? "forfeited" : a.reason });
      await tell(a.account, a.hash, forfeited ? "forfeited" : a.reason);
      continue;
    }
    memory.drops.delete(a.account.toBase58());
    if (held?.hash === a.hash) held.spent = a.kind === "alert" && (a.reason === "exhausted" || a.reason === "ahead");
    if (a.kind === "refresh") due.push(a);
    else if (a.kind === "alert") await tell(a.account, a.hash, a.reason);
  }

  // Due refreshes, most urgent first, a few side by side; one in flight per position, also across passes.
  const idle = due.filter((a) => !((memory.inFlight.get(a.account.toBase58()) ?? 0) > Date.now()));
  const queue = idle.slice(0, d.maxSends ?? DEFAULT_MAX_SENDS);
  res.deferred = idle.length - queue.length;
  const one = async (a: RefreshAction) => {
    const k = a.account.toBase58();
    const until = Date.now() + (d.inFlightMaxMs ?? DEFAULT_IN_FLIGHT_MAX_MS);
    memory.inFlight.set(k, until);
    const sending = Promise.resolve().then(() => d.send(a, stateOf(a.account)));
    // A later send of the same position has its own mark, which an old one returning late leaves alone.
    void sending.finally(() => { if (memory.inFlight.get(k) === until) memory.inFlight.delete(k); }).catch(() => {});
    let timer: NodeJS.Timeout | undefined;
    try {
      const sig = await Promise.race([
        sending,
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Unconfirmed("not confirmed in time")), d.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS); }),
      ]);
      d.refreshLog?.add("refresh", a.account, a.refresher, { seq: a.seq, range: a.range, signature: sig || undefined });
      d.backoff.succeeded(a.account);
      res.refreshed++;
      log(`refreshed ${short(a.account)} seq ${a.seq} range ${a.range}`);
      await tell(a.account, a.hash, "refreshed", false);
    } catch (e) {
      if (e instanceof Unconfirmed) {
        d.backoff.noConfirmation(a.account);
        res.unconfirmed!++;
        log(`refresh not confirmed yet ${short(a.account)} seq ${a.seq}`);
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

  // Set-aside ladders come back when a read no older than their upload's finds nothing against them.
  if (!res.rpcFault) {
    for (const s of d.store.asideAll?.() ?? []) {
      const account = s.ladder.account;
      if (!states.has(account.toBase58()) || d.store.get(account)) continue;
      const st = stateOf(account);
      if (!st.market || (st.slot ?? read.slot) < s.slot) continue;
      const a = planOne({ ladder: s.ladder, hash: s.hash, account: st.account, entry: st.entry, market: st.market, proofAt: () => undefined }, d.watchtower, now, undefined, d.pool, d.proof);
      if (a.kind === "drop" || !uploadAfterDelete(s.issued, d.store.tombstone(account), s.ladder.owner) || d.room?.(s.ladder, s.size) === false) continue;
      if (!d.store.restore(account)) continue;
      res.restored!++;
      log(`restored ${short(account)}: it reads healthy again`);
      d.refreshLog?.add("restore", account, s.ladder.watchtower);
    }
  }
  d.store.pruneAside?.(now);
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
  out.push({ key: "program-proof", active: !!r.halted, message: `watchtower halted, nothing is refreshed: ${r.halted ?? ""}` });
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
