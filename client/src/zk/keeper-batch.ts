/**
 * Which keeper actions may share a transaction, and how a shared one is sent (cheaper positions). The signature fee is paid once for all of them.
 *
 * Rules:
 *  - Only fills and sweeps are batched, and only when building them fetches nothing (a Pyth fill may first have to post its price). Liquidation
 *    work (observe, defend, forfeit), cranks, refunds and anything about an outdated position always goes alone, in plan order.
 *  - Nothing waits: a batch is made of what this pass already has to send.
 *  - A batch is all or nothing on chain. When it certainly did not land, each of its actions is sent alone, behind the jobs not tried yet, and stays
 *    alone until it succeeds, so one bad action cannot take the others down again. When the outcome is unknown, nothing is sent again: the next
 *    pass reads the chain and decides.
 */
import { SendTransactionError, Transaction, TransactionExpiredBlockheightExceededError } from "@solana/web3.js";
import type { PublicKey, TransactionInstruction } from "@solana/web3.js";
import type { Action, ZkAccountView, ZkMarketView } from "./keeper.js";

/** Most actions in one transaction. Keeps every event inside the 10 KB of logs a transaction records, which the page reads fills from. */
export const MAX_ACTIONS_PER_TX = 8;

/** Batching is on unless ZK_KEEPER_BATCH=0. */
export const keeperBatchOn = (env: Record<string, string | undefined>): boolean => env.ZK_KEEPER_BATCH !== "0";

export function batchable(a: Action, market: Pick<ZkMarketView, "priceSource">, account: Pick<ZkAccountView, "outdated"> | undefined): boolean {
  if (!account || account.outdated) return false;
  if (a.kind === "sweep") return true;
  return (a.kind === "fillOpen" || a.kind === "fillClose") && market.priceSource?.kind !== "pyth";
}

/** Greedy groups, order kept. An item that fits with nothing else gets a group of its own. */
export function packItems<T>(items: readonly T[], fits: (group: readonly T[]) => boolean): T[][] {
  const out: T[][] = [];
  let cur: T[] = [];
  for (const it of items) {
    if (cur.length && !fits([...cur, it])) { out.push(cur); cur = []; }
    cur.push(it);
  }
  if (cur.length) out.push(cur);
  return out;
}

/** Serialized size of a legacy transaction with one signer, or Infinity past web3.js's own limit. */
export function legacyTxSize(payer: PublicKey, ixs: TransactionInstruction[]): number {
  const tx = new Transaction({ feePayer: payer, recentBlockhash: "11111111111111111111111111111111" }).add(...ixs);
  try { return tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length; } catch { return Infinity; }
}

/** True only when a failed send cannot have taken effect: refused before it was sent, failed on chain, or its blockhash expired. */
export function definitelyNotLanded(e: unknown): boolean {
  return e instanceof SendTransactionError || e instanceof TransactionExpiredBlockheightExceededError;
}

/** Runs the queue with at most `limit` jobs in flight, in order. `run` may append to the queue, and must not throw. */
export async function drainQueue<T>(queue: T[], limit: number, run: (job: T) => Promise<void>): Promise<void> {
  let active = 0;
  await new Promise<void>((done) => {
    const pump = () => {
      while (active < Math.max(1, limit) && queue.length) {
        active++;
        void run(queue.shift()!).finally(() => { active--; pump(); });
      }
      if (active === 0) done();
    };
    pump();
  });
}
