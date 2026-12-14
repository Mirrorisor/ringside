// Phone proving plan PR 4: batch mode for watchtower ladders.
// One warm worker proves every rung in turn, the screen is kept awake while it runs, progress is reported,
// and each finished proof is saved as soon as it exists, so a closed tab resumes where it stopped.
// Only finished proofs are stored. Witnesses (which hold the position secret) are built one at a time,
// handed to the prover and dropped; they are never written anywhere.
import type { Circuit, ZkProofBytes } from "./prove.js";
import type { Witness } from "./inputs.js";

export interface BatchJob {
  /** Stable id of this proof within the batch, e.g. the rung index. */
  key: string;
  circuit: Circuit;
  /** Builds the witness only when this job is proved, so no input outlives its proof. */
  witness: () => Promise<Witness>;
}

export interface BatchProver {
  warm?(circuit: Circuit): Promise<void>;
  prove(circuit: Circuit, witness: Witness): Promise<ZkProofBytes>;
}

/** The part of localStorage the store needs, so tests can pass a Map-backed fake. */
export interface KeyValue {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
  key(i: number): string | null;
  readonly length: number;
}

export interface WakeLockLike { release(): Promise<void>; }
export type RequestWakeLock = () => Promise<WakeLockLike | null>;

export interface BatchProgress { done: number; total: number; resumed: number; key?: string; }

const PREFIX = "ringside-zk-batch-v1:";
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const unhex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], (h) => parseInt(h, 16));

/** Saved proofs, keyed by batch id and job key. Holds proofs only. */
export class ProofStore {
  constructor(private kv: KeyValue) {}
  private k(batchId: string, key: string) { return `${PREFIX}${batchId}:${key}`; }
  get(batchId: string, key: string): ZkProofBytes | null {
    const raw = this.kv.getItem(this.k(batchId, key));
    if (!raw) return null;
    try {
      const p = JSON.parse(raw);
      if (typeof p.a !== "string" || typeof p.b !== "string" || typeof p.c !== "string" || !Array.isArray(p.publicSignals)) return null;
      return { a: unhex(p.a), b: unhex(p.b), c: unhex(p.c), publicSignals: p.publicSignals.map(String) };
    } catch { return null; }
  }
  put(batchId: string, key: string, proof: ZkProofBytes): void {
    const { a, b, c, publicSignals } = proof;
    this.kv.setItem(this.k(batchId, key), JSON.stringify({ a: hex(a), b: hex(b), c: hex(c), publicSignals }));
  }
  /** Removes every saved proof of a batch, once its ladder is posted or abandoned. */
  clear(batchId: string): void {
    const pre = `${PREFIX}${batchId}:`;
    const drop: string[] = [];
    for (let i = 0; i < this.kv.length; i++) { const k = this.kv.key(i); if (k?.startsWith(pre)) drop.push(k); }
    for (const k of drop) this.kv.removeItem(k);
  }
}

/** Screen wake lock from the browser, or null where the browser has none or refuses it. */
export function browserWakeLock(): RequestWakeLock {
  return async () => {
    const wl = (globalThis.navigator as unknown as { wakeLock?: { request(t: "screen"): Promise<WakeLockLike> } })?.wakeLock;
    if (!wl) return null;
    try { return await wl.request("screen"); } catch { return null; }
  };
}

export interface RunBatchOptions {
  batchId: string;
  jobs: BatchJob[];
  prover: BatchProver;
  store: ProofStore;
  wakeLock?: RequestWakeLock;
  onProgress?: (p: BatchProgress) => void;
  signal?: AbortSignal;
}

/**
 * Proves every job not already saved, in order, saving each proof as it finishes.
 * Returns all proofs in job order. On error or abort the saved proofs stay, so the next run resumes.
 */
export async function runBatch(o: RunBatchOptions): Promise<ZkProofBytes[]> {
  const keys = new Set<string>();
  for (const j of o.jobs) { if (keys.has(j.key)) throw new Error(`Duplicate batch job key: ${j.key}`); keys.add(j.key); }
  const total = o.jobs.length;
  const out: (ZkProofBytes | null)[] = o.jobs.map((j) => o.store.get(o.batchId, j.key));
  const resumed = out.filter(Boolean).length;
  let done = resumed;
  o.onProgress?.({ done, total, resumed });
  if (done === total) return out as ZkProofBytes[];

  let lock: WakeLockLike | null = null;
  const relock = async () => {
    if (o.wakeLock && globalThis.document?.visibilityState === "visible") lock = await o.wakeLock();
  };
  // A wake lock is dropped when the tab is hidden; take it again when the tab comes back.
  const onVisible = () => { void relock(); };
  lock = o.wakeLock ? await o.wakeLock() : null;
  globalThis.document?.addEventListener?.("visibilitychange", onVisible);
  try {
    const warmed = new Set<Circuit>();
    for (let i = 0; i < total; i++) {
      if (out[i]) continue;
      if (o.signal?.aborted) throw new Error("The batch was stopped.");
      const job = o.jobs[i];
      if (o.prover.warm && !warmed.has(job.circuit)) { await o.prover.warm(job.circuit); warmed.add(job.circuit); }
      let w: Witness | null = await job.witness();
      const proof = await o.prover.prove(job.circuit, w);
      w = null;
      o.store.put(o.batchId, job.key, proof);
      out[i] = proof;
      done++;
      o.onProgress?.({ done, total, resumed, key: job.key });
    }
    return out as ZkProofBytes[];
  } finally {
    globalThis.document?.removeEventListener?.("visibilitychange", onVisible);
    await (lock as WakeLockLike | null)?.release().catch(() => {});
  }
}
