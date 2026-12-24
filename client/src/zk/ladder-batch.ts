/**
 * Batch proving of a watchtower ladder on a phone: main's `buildLadder` with one warm prover, the screen kept awake, progress, and resume
 * after the tab is closed. The bucket, opening and health rules are the builder's own; the account is read again on every run.
 * Saved: finished proofs and the public market values the ladder was planned on. Never a witness, a key, a salt, the side or the size.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { BuildError, buildLadder, type BuildChain, type BuildOptions, type BuildPosition } from "./ladder-builder.js";
import { maxStepBps, type Ladder } from "./ladder.js";
import type { Witness } from "./inputs.js";
import type { Circuit } from "./prove.js";
import type { ProofBytes } from "./program.js";
import type { WatchMarket } from "./watchtower.js";

/** The refresh circuit's public inputs, in its order (zk/circuits/refresh.circom): what a proof is a proof of. */
export const REFRESH_PUBLIC = ["commitment", "C", "E", "Isnap", "Inow", "Fmax", "lo", "hi", "maintBps", "accountHi", "accountLo", "ownerHi", "ownerLo", "seq", "paramsVersion"] as const;

/** A saved plan is taken up again only this long after it was made, and while the mark is within one grid step of its anchor. */
export const RESUME_SECS = 600;

/** The part of `localStorage` the batch uses. */
export interface KeyValue {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
  key(i: number): string | null;
  readonly length: number;
}
export interface WakeLockLike { release(): Promise<void> }
export type RequestWakeLock = () => Promise<WakeLockLike | null>;

/** Screen wake lock from the browser, or null where the browser has none or refuses it. */
export function browserWakeLock(): RequestWakeLock {
  return async () => {
    const wl = (globalThis.navigator as unknown as { wakeLock?: { request(t: "screen"): Promise<WakeLockLike> } })?.wakeLock;
    if (!wl) return null;
    try { return await wl.request("screen"); } catch { return null; }
  };
}

export interface BatchProgress { done: number; total: number; resumed: number }

export interface BatchOptions extends Omit<BuildOptions, "prove" | "now" | "onProgress"> {
  /** `createPageProver` (page/proving.ts) on the page: one worker proves every row. */
  prover: { warm?(circuit: Circuit): Promise<void>; prove(circuit: Circuit, witness: Witness): Promise<ProofBytes> };
  store: KeyValue;
  /** Checks a saved proof against its row's public inputs before it is used again (`signalsVerifier`, watchtower-verify.ts). */
  verifySaved: (proof: ProofBytes, publicSignals: string[]) => Promise<boolean>;
  /** Unix seconds. */
  now: () => number;
  wakeLock?: RequestWakeLock;
  onProgress?: (p: BatchProgress) => void;
}

interface Plan { at: number; mark: string; ratePerHour: string; maxRatePerHour: string; fundingIndex: string; lastFundingTs: number }

const PREFIX = "ringside-zk-ladder-batch-v1:";
const hex = (b: ArrayLike<number>): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const digest = (parts: unknown[]): string => hex(sha256(new TextEncoder().encode(JSON.stringify(parts.map(String)))));

function read<T>(store: KeyValue, k: string): T | null {
  try { return JSON.parse(store.getItem(k) ?? "null") as T | null; } catch { return null; }
}
/** Saving only spares work later: storage that is full or switched off does not stop the batch. */
function write(store: KeyValue, k: string, v: unknown): void {
  try { store.setItem(k, JSON.stringify(v)); } catch { /* not resumable */ }
}
function drop(store: KeyValue, prefix: string): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < store.length; i++) { const k = store.key(i); if (k?.startsWith(prefix)) keys.push(k); }
    for (const k of keys) store.removeItem(k);
  } catch { /* nothing to remove */ }
}

const unhex = (s: unknown, bytes: number): Uint8Array | null =>
  typeof s === "string" && s.length === bytes * 2 && /^[0-9a-f]*$/.test(s) ? Uint8Array.from(s.match(/../g)!, (h) => parseInt(h, 16)) : null;
function savedProof(store: KeyValue, k: string): ProofBytes | null {
  const p = read<{ a?: unknown; b?: unknown; c?: unknown }>(store, k);
  const a = unhex(p?.a, 48), b = unhex(p?.b, 96), c = unhex(p?.c, 48);
  return a && b && c ? { a, b, c } : null;
}

/** The saved market values if they still serve the market as it is now, else undefined. */
function resumable(plan: Plan | null, now: number, market: WatchMarket, widths: readonly number[]): { at: number; market: WatchMarket } | undefined {
  if (!plan || market.mark === undefined) return undefined;
  try {
    const mark = BigInt(plan.mark), age = now - plan.at;
    const moved = market.mark > mark ? market.mark - mark : mark - market.mark;
    // A changed funding cap makes a ladder the watchtower refuses.
    if (BigInt(plan.maxRatePerHour) !== BigInt(market.maxRatePerHour)) return undefined;
    if (age < 0 || age > RESUME_SECS || moved * 10_000n > mark * BigInt(maxStepBps(Math.min(...widths)))) return undefined;
    return { at: plan.at, market: { ...market, mark, ratePerHour: BigInt(plan.ratePerHour), maxRatePerHour: BigInt(plan.maxRatePerHour), fundingIndex: BigInt(plan.fundingIndex), lastFundingTs: plan.lastFundingTs } };
  } catch { return undefined; }
}

/**
 * Builds a ladder like `buildLadder`. `readChain` is called once, now, so the account is the one on chain. Call `forget` once the upload is
 * answered (accepted or refused) or the ladder is given up; until then a repeat run reuses the proofs.
 */
export async function buildLadderBatch(pos: BuildPosition, readChain: () => Promise<BuildChain>, o: BatchOptions): Promise<{ ladder: Ladder; resumed: number; forget: () => void }> {
  const chain = await readChain();
  const a = chain.account;
  const mine = `${PREFIX}${a.address.toBase58()}:`;
  const id = mine + digest([chain.programId.toBase58(), hex(a.commitment), a.seq, a.paramsVersion, chain.proof?.version, chain.proof?.fingerprint, a.maintBps, a.lo, a.hi, o.widthBps, pos.C, pos.E, pos.Isnap]);
  const now = o.now();
  let plan = resumable(read<Plan>(o.store, `${id}:plan`), now, chain.market, a.rangeWidthsBps);
  if (!plan) {
    drop(o.store, mine);
    const m = chain.market;
    plan = { at: now, market: m };
    if (m.mark !== undefined) {
      write(o.store, `${id}:plan`, { at: now, mark: String(m.mark), ratePerHour: String(m.ratePerHour), maxRatePerHour: String(m.maxRatePerHour), fundingIndex: String(m.fundingIndex), lastFundingTs: m.lastFundingTs } satisfies Plan);
    }
  }

  let resumed = 0, warmed = false;
  const prove = async (w: Witness): Promise<ProofBytes> => {
    const signals = REFRESH_PUBLIC.map((n) => String(w[n]));
    const k = `${id}:p:${digest(signals)}`;
    const kept = savedProof(o.store, k);
    if (kept && (await o.verifySaved(kept, signals))) { resumed++; return kept; }
    if (!warmed) { await o.prover.warm?.("refresh"); warmed = true; }
    const p = await o.prover.prove("refresh", w);
    write(o.store, k, { a: hex(p.a), b: hex(p.b), c: hex(p.c) });
    return p;
  };

  // A wake lock is dropped when the tab is hidden; take it again when the tab comes back. One that arrives after the batch is let go.
  let lock: WakeLockLike | null = (await o.wakeLock?.()) ?? null, finished = false;
  const release = (l: WakeLockLike | null) => l?.release().catch(() => {});
  const onVisible = () => {
    if (globalThis.document?.visibilityState !== "visible") return;
    void o.wakeLock?.().then((l) => {
      if (finished) return release(l);
      void release(lock);
      lock = l;
    }, () => undefined);
  };
  globalThis.document?.addEventListener?.("visibilitychange", onVisible);
  try {
    const ladder = await buildLadder(pos, { ...chain, market: plan.market }, { ...o, now: plan.at, prove, onProgress: (p) => o.onProgress?.({ ...p, resumed }) });
    return { ladder, resumed, forget: () => drop(o.store, mine) };
  } catch (e) {
    // A plan no ladder can be built on is not one to come back to.
    if (e instanceof BuildError && (e.code === "band" || e.code === "bucket")) drop(o.store, mine);
    throw e;
  } finally {
    globalThis.document?.removeEventListener?.("visibilitychange", onVisible);
    finished = true;
    await release(lock);
  }
}
