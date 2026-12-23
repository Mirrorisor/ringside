// The message protocol between the private page and its proving worker (phone proving plan PR 2).
// Proving runs off the main thread so the page never freezes, and the worker keeps each circuit's wasm and
// proving key loaded, so only the first proof of a circuit pays for moving them.
// The witness holds the position secret: nothing here logs or stores it, and errors never echo it.
import type { Circuit, ProverFiles, ZkProofBytes } from "./prove.js";
import type { Witness } from "./inputs.js";

export type ProverRequest =
  | { id: number; type: "load"; circuit: Circuit; wasm: Uint8Array; zkey: Uint8Array }
  | { id: number; type: "prove"; circuit: Circuit; witness: Witness };
export type ProverReply =
  | { id: number; ok: true; type: "loaded"; circuit: Circuit }
  | { id: number; ok: true; type: "proof"; proof: ZkProofBytes }
  | { id: number; ok: false; error: string };

export type ProveFn = (circuit: Circuit, witness: Witness, files: ProverFiles) => Promise<ZkProofBytes>;

/** Worker side: one handler, holding the loaded files. Kept free of worker globals so it runs in Node tests. */
export function makeProverHandler(prove: ProveFn): (msg: ProverRequest) => Promise<ProverReply> {
  const loaded = new Map<Circuit, ProverFiles>();
  return async (msg) => {
    try {
      if (msg.type === "load") {
        loaded.set(msg.circuit, { wasm: msg.wasm, zkey: msg.zkey });
        return { id: msg.id, ok: true, type: "loaded", circuit: msg.circuit };
      }
      if (msg.type === "prove") {
        const files = loaded.get(msg.circuit);
        if (!files) return { id: msg.id, ok: false, error: `The ${msg.circuit} proving files are not loaded.` };
        return { id: msg.id, ok: true, type: "proof", proof: await prove(msg.circuit, msg.witness, files) };
      }
      return { id: (msg as { id: number }).id, ok: false, error: "Unknown request." };
    } catch (e) {
      return { id: msg.id, ok: false, error: proveErrorText(e) };
    }
  };
}

/** A short reason without the witness: snarkjs errors name the failed template. Anything as long as a secret is cut out. */
export function proveErrorText(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  return `The proof could not be made: ${m.split("\n")[0].replace(/\d{12,}|(0x)?[0-9a-fA-F]{32,}/g, "...").slice(0, 200)}`;
}

/** The worker itself failed (refused, crashed or silent), as opposed to refusing a proof: the caller may prove elsewhere. */
export class WorkerUnavailableError extends Error {}

/** The part of a Worker the client needs, so a fake can stand in for it in tests. */
export interface WorkerLike {
  postMessage(msg: unknown, transfer?: Transferable[]): void;
  onmessage: ((ev: { data: ProverReply }) => void) | null;
  onerror?: ((ev: unknown) => void) | null;
  onmessageerror?: ((ev: unknown) => void) | null;
  terminate?(): void;
}

/**
 * Main-thread side. Sends each circuit's files once, then only witnesses. If the worker dies, pending proofs fail
 * and the next call starts a fresh one through `spawn`.
 */
export class WorkerProver {
  private worker: WorkerLike | null = null;
  private next = 1;
  private pending = new Map<number, { resolve: (r: ProverReply) => void; reject: (e: Error) => void }>();
  private loaded = new Set<Circuit>();
  private closed = false;

  /** `startTimeoutMs` bounds the wait for a worker to take its files: a worker that never answers would hang the proof. */
  constructor(private spawn: () => WorkerLike, private getFiles: (c: Circuit) => Promise<{ wasm: Uint8Array; zkey: Uint8Array }>, private startTimeoutMs = 30_000) {}

  private start(): WorkerLike {
    if (this.worker) return this.worker;
    let w: WorkerLike;
    try { w = this.spawn(); } catch { throw new WorkerUnavailableError("The proving worker could not be started."); }
    w.onmessage = (ev) => {
      const p = this.pending.get(ev.data.id);
      if (!p) return;
      this.pending.delete(ev.data.id);
      p.resolve(ev.data);
    };
    w.onerror = w.onmessageerror = () => this.reset(new WorkerUnavailableError("The proving worker stopped."));
    this.worker = w;
    return w;
  }

  private reset(err: Error): void {
    this.worker?.terminate?.();
    this.worker = null;
    this.loaded.clear();
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }

  private call(msg: Omit<ProverRequest, "id">, transfer: Transferable[] = []): Promise<ProverReply> {
    if (this.closed) return Promise.reject(new Error("The proving worker was closed."));
    const w = this.start();
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try { w.postMessage({ ...msg, id }, transfer); }
      catch { this.reset(new WorkerUnavailableError("The proving worker could not be reached.")); }
    });
  }

  /** Loads a circuit's files ahead of time, for example while the trader fills in the form. */
  async warm(circuit: Circuit): Promise<void> {
    if (this.loaded.has(circuit)) return;
    const f = await this.getFiles(circuit);
    // Copies, so transferring them does not empty the caller's cached bytes.
    const wasm = f.wasm.slice(), zkey = f.zkey.slice();
    if (this.closed) throw new Error("The proving worker was closed.");
    const timer = setTimeout(() => this.reset(new WorkerUnavailableError("The proving worker did not answer.")), this.startTimeoutMs);
    const r = await this.call({ type: "load", circuit, wasm, zkey } as Omit<ProverRequest, "id">, [wasm.buffer, zkey.buffer]).finally(() => clearTimeout(timer));
    if (!r.ok) throw new Error(r.error);
    this.loaded.add(circuit);
  }

  async prove(circuit: Circuit, witness: Witness): Promise<ZkProofBytes> {
    await this.warm(circuit);
    const r = await this.call({ type: "prove", circuit, witness } as Omit<ProverRequest, "id">);
    if (!r.ok) throw new Error(r.error);
    if (r.type !== "proof") throw new Error("The proving worker gave an unexpected reply.");
    return r.proof;
  }

  /** Stops for good: nothing still on its way here starts another worker. */
  terminate(): void { this.closed = true; this.reset(new Error("The proving worker was closed.")); }
}
