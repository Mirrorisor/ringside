// How the private page makes a proof: in a Web Worker, so the page stays responsive and the circuit files stay loaded,
// and on the page's own thread where there is no worker or it does not work. Both make the same proof.
import type { Witness } from "../inputs.js";
import type { Circuit, ZkProofBytes } from "../prove.js";
import { WorkerProver, WorkerUnavailableError, type WorkerLike } from "../prover-worker-core.js";

export interface PageProverDeps {
  /** Makes the worker; null where the browser has none. */
  spawn: (() => WorkerLike) | null;
  /** The circuit's files, already checked against this build's hashes. */
  files: (c: Circuit) => Promise<{ wasm: Uint8Array; zkey: Uint8Array }>;
  inThread: (c: Circuit, w: Witness, files: { wasm: Uint8Array; zkey: Uint8Array }) => Promise<ZkProofBytes>;
  startTimeoutMs?: number;
}

export interface PageProver {
  /** Hands a circuit's files to the worker ahead of the first proof. */
  warm(circuit: Circuit): Promise<void>;
  prove(circuit: Circuit, witness: Witness): Promise<ZkProofBytes>;
  /** Stops the worker (on disconnect): a proof in flight fails. */
  reset(): void;
}

export function createPageProver(d: PageProverDeps): PageProver {
  let spawn = d.spawn;
  let worker: WorkerProver | null = null;
  const current = () => (spawn ? (worker ??= new WorkerProver(spawn, d.files, d.startTimeoutMs)) : null);
  /** Runs `use` on the worker; false once the worker has been given up for this page. */
  async function onWorker<T>(use: (w: WorkerProver) => Promise<T>): Promise<{ value: T } | null> {
    const w = current();
    if (!w) return null;
    try {
      return { value: await use(w) };
    } catch (e) {
      if (!(e instanceof WorkerUnavailableError)) throw e;
      spawn = null;
      worker = null;
      return null;
    }
  }
  return {
    async warm(circuit) { await onWorker((w) => w.warm(circuit)); },
    async prove(circuit, witness) {
      const done = await onWorker((w) => w.prove(circuit, witness));
      return done ? done.value : d.inThread(circuit, witness, await d.files(circuit));
    },
    reset() { worker?.terminate(); worker = null; },
  };
}
