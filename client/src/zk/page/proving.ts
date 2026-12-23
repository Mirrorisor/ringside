// How the private page makes a proof: in a Web Worker, so the page stays responsive and the circuit files stay loaded,
// and on the page's own thread where there is no worker or it does not work. Both make the same proof.
import type { Witness } from "../inputs.js";
import type { Circuit, ZkProofBytes } from "../prove.js";
import { ProofTimeoutError, WorkerFailedError, WorkerProver, WorkerUnavailableError, type WorkerLike } from "../prover-worker-core.js";
import { PROOF_LIMIT_MS, withinVisible } from "./deadline.js";

export interface PageProverDeps {
  /** Makes the worker; null where the browser has none. */
  spawn: (() => WorkerLike) | null;
  /** The circuit's files, already checked against this build's hashes. */
  files: (c: Circuit) => Promise<{ wasm: Uint8Array; zkey: Uint8Array }>;
  inThread: (c: Circuit, w: Witness, files: { wasm: Uint8Array; zkey: Uint8Array }) => Promise<ZkProofBytes>;
  /** Drops the page thread's prover after a proof there ran out of time, so the next one starts afresh. */
  resetInThread?: () => void;
  startTimeoutMs?: number;
  proofLimitMs?: number;
}

/** The proving of one user action: it ends with the wallet session it began in. */
export interface ProverSession {
  /** Hands a circuit's files to the worker ahead of the first proof. */
  warm(circuit: Circuit): Promise<void>;
  prove(circuit: Circuit, witness: Witness): Promise<ZkProofBytes>;
}

export interface PageProver extends ProverSession {
  /** Taken at the start of an action, before anything is awaited. */
  session(): ProverSession;
  /** Stops the worker (on disconnect): proofs in flight fail, and no earlier session proves again. */
  reset(): void;
}

/** A worker that twice in a row never answers is given up for the page. */
const GIVE_UP_AFTER = 2;

export function createPageProver(d: PageProverDeps): PageProver {
  let spawn = d.spawn;
  let worker: WorkerProver | null = null;
  let resets = 0, unanswered = 0;
  const current = () => (spawn ? (worker ??= new WorkerProver(spawn, d.files, d.startTimeoutMs, d.proofLimitMs)) : null);
  const giveUp = () => { spawn = null; worker = null; };

  async function onThread(circuit: Circuit, witness: Witness, check: () => void): Promise<ZkProofBytes> {
    const files = await d.files(circuit);
    check();
    try {
      return await withinVisible(d.inThread(circuit, witness, files), d.proofLimitMs ?? PROOF_LIMIT_MS, () => new ProofTimeoutError());
    } catch (e) {
      if (e instanceof ProofTimeoutError) d.resetInThread?.();
      throw e;
    }
  }

  async function make(circuit: Circuit, witness: Witness, check: () => void): Promise<ZkProofBytes> {
    check();
    const w = current();
    if (!w) return onThread(circuit, witness, check);
    try {
      const proof = await w.prove(circuit, witness);
      unanswered = 0;
      return proof;
    } catch (e) {
      // A worker that could not be used: prove here instead. One that only failed this time is tried again next time.
      if (e instanceof WorkerUnavailableError) giveUp();
      else if (!(e instanceof WorkerFailedError)) {
        if (e instanceof ProofTimeoutError && ++unanswered >= GIVE_UP_AFTER) giveUp();
        throw e;
      }
      check();
      return onThread(circuit, witness, check);
    }
  }

  function session(): ProverSession {
    const began = resets;
    const check = () => { if (resets !== began) throw new Error("Proving was stopped because the wallet disconnected."); };
    return {
      async warm(circuit) {
        check();
        try { await current()?.warm(circuit); }
        catch (e) {
          if (e instanceof WorkerUnavailableError) giveUp();
          else if (!(e instanceof WorkerFailedError)) throw e;
        }
      },
      async prove(circuit, witness) {
        const proof = await make(circuit, witness, check);
        check();
        return proof;
      },
    };
  }

  return {
    session,
    warm: (circuit) => session().warm(circuit),
    prove: (circuit, witness) => session().prove(circuit, witness),
    reset() { resets++; worker?.terminate(); worker = null; },
  };
}
