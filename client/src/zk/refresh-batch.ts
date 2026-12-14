/**
 * Refresh batching (cheaper positions plan, PR 7): many delegated refreshes in one v1 transaction.
 *
 * A refresh proof costs about 176,000 compute units, so a legacy transaction carries one and a v1 transaction carries about seven
 * (six on a Pyth market, which adds a price read each). The watchtower sends its due refreshes this way and pays one signature fee
 * for each batch instead of one per refresh.
 *
 * Batches mix users (attack review, decided 13 Dec 2026). A batch that held several of one trader's positions would tell anyone
 * reading the chain that those positions share an owner, which undoes the point of fresh per-position keys. So:
 *   - a batch never holds two items from the same group (the caller's grouping: the owner wallet for the watchtower, the uploading
 *     device or connection for unlinkable positions);
 *   - items are shuffled with a cryptographic random source before packing, so which positions share a batch says nothing about
 *     upload order or account address;
 *   - urgency still wins: every item in an urgent tier is packed before any item of a later tier.
 * An item that cannot share a batch without breaking these rules goes alone.
 *
 * Sending: each batch is simulated as v1 and sent; a batch that fails goes one item at a time, so one stale proof never costs the
 * others their refresh. A cluster that refuses v1 falls back to legacy for the rest of the pass (as the keeper does, PR 6).
 *
 * Wiring into the watchtower's scan loop (watchtower PR 4) waits until that stack and this one land together; this module takes
 * plain instructions so the loop only has to group its due list and hand it over.
 */
import { randomInt } from "node:crypto";
import type { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { PRICE_READ_CU, ZK_CU_LIMITS } from "./program.js";
import { V1_MAX_ACCOUNTS, V1_MAX_BYTES, V1_MAX_CU, v1AccountCount, withoutBudgetIxs } from "./v1.js";
import { v1SizeBound } from "./keeper.js";

export interface RefreshItem {
  /** The position (for reporting). */
  account: PublicKey;
  /** Positions with the same group never share a batch. */
  group: string;
  /** Lower is more urgent: 0 for an out-of-range clock already running, 1 for the rest. */
  tier: number;
  /** The refresh_delegated instructions (compute budget instructions are dropped and set per batch). */
  ixs: TransactionInstruction[];
  /** The market reads a price account (Pyth). */
  pyth?: boolean;
}

/** The most refreshes one batch may hold, whatever fits (the plan's "about 7"). */
export const MAX_REFRESHES_PER_BATCH = 7;

export const refreshCu = (it: RefreshItem) => ZK_CU_LIMITS.refreshDelegated + (it.pyth ? PRICE_READ_CU : 0);
export const batchCu = (batch: readonly RefreshItem[]) => Math.min(V1_MAX_CU, batch.reduce((s, it) => s + refreshCu(it), 0));

/** Fisher-Yates with a cryptographic source (`rand(n)` returns 0..n-1). */
export function shuffle<T>(xs: readonly T[], rand: (n: number) => number = randomInt): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = rand(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** True when the batch fits one v1 transaction signed by `payer`. */
export function fitsV1(payer: PublicKey, batch: readonly RefreshItem[], maxPerBatch = MAX_REFRESHES_PER_BATCH): boolean {
  if (batch.length > maxPerBatch) return false;
  const ixs = batch.flatMap((it) => withoutBudgetIxs(it.ixs));
  return batch.reduce((s, it) => s + refreshCu(it), 0) <= V1_MAX_CU && v1SizeBound(payer, ixs) <= V1_MAX_BYTES && v1AccountCount(payer, ixs) <= V1_MAX_ACCOUNTS;
}

/**
 * Packs due refreshes into mixed batches: tiers in order, shuffled within a tier, then first fit into the open batches of that tier
 * with at most one item per group. Batches of an urgent tier are closed before the next tier starts, so an urgent refresh never waits
 * behind a routine one.
 */
export function mixBatches(payer: PublicKey, items: readonly RefreshItem[], o: { rand?: (n: number) => number; maxPerBatch?: number } = {}): RefreshItem[][] {
  const out: RefreshItem[][] = [];
  const tiers = [...new Set(items.map((it) => it.tier))].sort((a, b) => a - b);
  for (const t of tiers) {
    const open: RefreshItem[][] = [];
    for (const it of shuffle(items.filter((x) => x.tier === t), o.rand)) {
      const slot = open.find((b) => !b.some((x) => x.group === it.group) && fitsV1(payer, [...b, it], o.maxPerBatch));
      if (slot) slot.push(it);
      else open.push([it]);
    }
    out.push(...open);
  }
  return out;
}

export interface RefreshSendDeps {
  /** Simulates the instructions as one v1 transaction; null when clean. */
  simulate: (ixs: TransactionInstruction[], cu: number) => Promise<unknown>;
  send: (ixs: TransactionInstruction[], cu: number) => Promise<void>;
  /** One item alone, legacy or v1, with its own compute budget instructions. */
  sendOne: (it: RefreshItem) => Promise<void>;
  /** True for an error that means the cluster refuses v1. */
  unsupported?: (e: unknown) => boolean;
  done: (it: RefreshItem, err: unknown) => void;
  log?: (m: string) => void;
}

/** Sends mixed batches one after another. Returns how many went as part of a batch and how many alone. */
export async function sendRefreshBatches(batches: RefreshItem[][], d: RefreshSendDeps): Promise<{ batched: number; alone: number }> {
  let v1 = true, batched = 0, alone = 0;
  const one = async (it: RefreshItem) => {
    alone++;
    try { await d.sendOne(it); d.done(it, null); } catch (e) { d.done(it, e); }
  };
  for (const batch of batches) {
    if (!v1 || batch.length === 1) { for (const it of batch) await one(it); continue; }
    const ixs = batch.flatMap((it) => withoutBudgetIxs(it.ixs));
    const cu = batchCu(batch);
    try {
      const err = await d.simulate(ixs, cu);
      if (err === null || err === undefined) {
        await d.send(ixs, cu);
        batched += batch.length;
        for (const it of batch) d.done(it, null);
        continue;
      }
      if (d.unsupported?.(err)) throw err;
    } catch (e) {
      if (d.unsupported?.(e)) { v1 = false; d.log?.("v1 transactions refused by this cluster; refreshes go one at a time for the rest of the pass"); }
    }
    for (const it of batch) await one(it);
  }
  return { batched, alone };
}
