/**
 * Delegated refreshes several to a v1 transaction. A refresh proof takes most of a legacy transaction, so legacy carries one; v1 carries seven
 * within 1,400,000 compute units, for one signature fee. NOTHING CALLS THIS YET: the watchtower still sends each refresh on its own. It is off
 * until wired, and wiring it needs v1 confirmed on the cluster (see v1.ts).
 *
 * Batches mix users. A batch holding several of one trader's positions would tell anyone reading the chain that they share an owner, so:
 *   - a batch never holds two items of one group (the caller's grouping: the owner wallet, or the uploading device for unlinkable positions);
 *   - items are shuffled with a cryptographic random source first, so who shares a batch says nothing about upload order.
 * Also never batched: an urgent refresh (tier 0, never held for others), an outdated position, and a market whose price kind has no measured
 * compute cost. A batch has one refresher key, which signs and pays.
 */
import { randomInt } from "node:crypto";
import type { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { ZK_CU_LIMITS } from "./program.js";
import { V1Failed, V1Refused, V1_DEFAULT_LOADED_BYTES, V1_MAX_ACCOUNTS, V1_MAX_BYTES, V1_MAX_CU, v1AccountCount, v1SizeBound, type V1Limits } from "./v1.js";

export interface RefreshItem {
  /** The position. */
  account: PublicKey;
  /** Items of one group never share a batch. */
  group: string;
  /** The refresher key that signs and pays for this item. */
  signer: PublicKey;
  /** Lower is more urgent: 0 for an out-of-range clock already running, 1 for the rest. */
  tier: number;
  /** The market's price source kind. */
  priceKind?: string;
  /** The position is from an earlier proof version or fingerprint. */
  outdated: boolean;
  /** The refresh_delegated instructions (compute budget instructions are dropped; v1 sets limits in the message). */
  ixs: TransactionInstruction[];
}

export const MAX_REFRESHES_PER_BATCH = 7;

export const refreshLimits = (batch: readonly RefreshItem[]): V1Limits => ({ computeUnitLimit: batch.length * ZK_CU_LIMITS.refreshDelegated, loadedAccountsDataSizeLimit: V1_DEFAULT_LOADED_BYTES });

const alone = (it: RefreshItem) => it.tier === 0 || it.outdated || (it.priceKind !== "authority" && it.priceKind !== "pyth");

/** Fisher-Yates with a cryptographic source (`rand(n)` returns 0..n-1). */
export function shuffle<T>(xs: readonly T[], rand: (n: number) => number = randomInt): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = rand(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** True when the items fit one v1 transaction. */
export function fitsRefreshBatch(batch: readonly RefreshItem[]): boolean {
  const ixs = batch.flatMap((it) => it.ixs);
  const payer = batch[0].signer;
  return batch.length <= MAX_REFRESHES_PER_BATCH && refreshLimits(batch).computeUnitLimit <= V1_MAX_CU && v1SizeBound(payer, ixs) <= V1_MAX_BYTES && v1AccountCount(payer, ixs) <= V1_MAX_ACCOUNTS;
}

/** Packs due refreshes: tiers in order, shuffled within a tier, then first fit. One entry per position. */
export function mixBatches(items: readonly RefreshItem[], o: { rand?: (n: number) => number } = {}): RefreshItem[][] {
  const unique = [...new Map(items.map((it) => [it.account.toBase58(), it])).values()];
  const out: RefreshItem[][] = [];
  for (const t of [...new Set(unique.map((it) => it.tier))].sort((a, b) => a - b)) {
    const open: RefreshItem[][] = [];
    for (const it of shuffle(unique.filter((x) => x.tier === t), o.rand)) {
      const slot = alone(it) ? undefined : open.find((b) =>
        !alone(b[0]) && b[0].signer.equals(it.signer) && !b.some((x) => x.group === it.group) && fitsRefreshBatch([...b, it]));
      if (slot) slot.push(it);
      else open.push([it]);
    }
    out.push(...open);
  }
  return out;
}

export interface RefreshSendDeps {
  /** Sends the batch as one v1 transaction (sendV1 with refreshLimits), throwing V1Refused, V1Failed or, when the outcome is unknown, anything else. */
  send: (batch: RefreshItem[]) => Promise<void>;
  /** One item on its own, as the watchtower sends it today. */
  sendOne: (it: RefreshItem) => Promise<void>;
  done: (it: RefreshItem, err: unknown) => void;
  log?: (m: string) => void;
}

/**
 * Sends mixBatches' output. Urgent items start at once, together. A batch that certainly did not land goes one item at a time, behind the
 * batches not tried yet; one with an unknown outcome is not sent again. Returns how many went in a batch and how many alone.
 */
export async function sendRefreshBatches(batches: RefreshItem[][], d: RefreshSendDeps): Promise<{ batched: number; alone: number }> {
  let v1 = true, batched = 0, single = 0;
  const one = async (it: RefreshItem) => {
    single++;
    try { await d.sendOne(it); d.done(it, null); } catch (e) { d.done(it, e); }
  };
  const urgent = Promise.all(batches.filter((b) => b[0].tier === 0).flat().map(one));
  const queue = batches.filter((b) => b[0].tier !== 0);
  while (queue.length) {
    const batch = queue.shift()!;
    if (!v1 || batch.length === 1) { for (const it of batch) await one(it); continue; }
    try {
      await d.send(batch);
      batched += batch.length;
      for (const it of batch) d.done(it, null);
    } catch (e) {
      if (e instanceof V1Refused) {
        v1 = false;
        d.log?.("v1 transaction refused; refreshes go one at a time for the rest of the pass");
        for (const it of batch) await one(it);
      } else if (e instanceof V1Failed) queue.push(...batch.map((it) => [it]));
      else for (const it of batch) d.done(it, e);
    }
  }
  await urgent;
  return { batched, alone: single };
}
