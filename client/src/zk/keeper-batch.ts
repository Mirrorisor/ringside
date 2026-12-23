/**
 * Which keeper actions may share a transaction, and how a shared one is sent (cheaper positions). The signature fee is paid once for all of them.
 *
 * Rules:
 *  - Only fills and sweeps are batched, and only when building them fetches nothing (a Pyth fill may first have to post its price). Liquidation
 *    work (observe, defend, forfeit), cranks, refunds and anything about an outdated position always goes alone, in plan order.
 *  - Sweeps never share a transaction with fills, which have a deadline.
 *  - Nothing waits: a batch is made of what this pass already has to send.
 *  - A batch is all or nothing on chain. When it certainly did not land, each of its actions is sent alone, behind the jobs not tried yet, and stays
 *    alone until it succeeds, so one bad action cannot take the others down again. When the outcome is unknown, nothing is sent again: the next
 *    pass reads the chain and decides.
 *  - With ZK_KEEPER_V1=1 a group of two or more goes as one v1 transaction (v1.ts), which holds more. An action alone always goes legacy. Once the
 *    cluster refuses v1, the keeper stays on legacy until it restarts.
 */
import { PublicKey, SendTransactionError, Transaction, TransactionExpiredBlockheightExceededError } from "@solana/web3.js";
import type { TransactionInstruction } from "@solana/web3.js";
import type { Action, ZkAccountView, ZkMarketView } from "./keeper.js";
import { V1Failed, V1_DEFAULT_LOADED_BYTES, V1_MAX_ACCOUNTS, V1_MAX_BYTES, V1_MAX_CU, v1AccountCount, v1SizeBound } from "./v1.js";
import type { SendV1Options, V1Limits } from "./v1.js";

/** Most actions in one transaction. Keeps every event inside the 10 KB of logs a transaction records, which the page reads fills from. */
export const MAX_ACTIONS_PER_TX = 8;

/** Batching is off unless ZK_KEEPER_BATCH=1. */
export const keeperBatchOn = (env: Record<string, string | undefined>): boolean => env.ZK_KEEPER_BATCH === "1";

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

/** Most actions in one v1 transaction: there the 10 KB of logs is what limits, well before its 4,096 bytes. */
export const V1_MAX_ACTIONS_PER_TX = 12;

export type KeeperV1 = SendV1Options & { rpcUrl: string };
/** v1 is off unless ZK_KEEPER_V1=1. Turn it on only where the cluster has SIMD-0385. */
export const keeperV1Options = (env: Record<string, string | undefined>, rpcUrl: string): KeeperV1 | undefined => (env.ZK_KEEPER_V1 === "1" ? { rpcUrl } : undefined);

/** Compute per batched action, with room over the local measurements (at most 42,448 for a fill_open that creates a claim account, whose address
 * search varies by owner; 14,804 for fill_close). Sweep was not measured. */
const V1_ACTION_CU: Partial<Record<Action["kind"], number>> = { fillOpen: 80_000, fillClose: 20_000, sweep: 200_000 };
/** An account a fill creates on the way (associated token program). */
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";

/** The limits for one v1 transaction carrying these actions. No priority fee. */
export function v1LimitsOf(group: readonly { a: Action; ixs: TransactionInstruction[] }[]): V1Limits {
  const cu = group.reduce((s, x) => s + (V1_ACTION_CU[x.a.kind] ?? 200_000) + 40_000 * x.ixs.filter((i) => i.programId.toBase58() === ATA_PROGRAM).length, 0);
  return { computeUnitLimit: cu, loadedAccountsDataSizeLimit: V1_DEFAULT_LOADED_BYTES };
}

/** Whether these actions fit one v1 transaction. */
export function fitsV1(payer: PublicKey, group: readonly { a: Action; ixs: TransactionInstruction[] }[]): boolean {
  const ixs = group.flatMap((x) => x.ixs);
  return group.length <= V1_MAX_ACTIONS_PER_TX && v1AccountCount(payer, ixs) <= V1_MAX_ACCOUNTS && v1SizeBound(payer, ixs) <= V1_MAX_BYTES && v1LimitsOf(group).computeUnitLimit <= V1_MAX_CU;
}

/** True only when a failed send cannot have taken effect: refused before it was sent, failed on chain, or its blockhash expired. */
export function definitelyNotLanded(e: unknown): boolean {
  return e instanceof SendTransactionError || e instanceof TransactionExpiredBlockheightExceededError || e instanceof V1Failed;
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
