/**
 * Settle and reclaim rent in one transaction (cheaper positions plan, PR 1).
 *
 * `settle` leaves the account in `Done`, and `close_account` needs `Done`, so both run in order in one transaction: the owner signs once and
 * the account's rent always comes back. Measured on a local validator: 661 bytes and 161,941 compute units (docs/zk-compute.md), so it fits a
 * legacy transaction.
 *
 * Closing the account removes it from the chain, and three social features read the account after the position closes:
 * - a public position's closed PnL on the feed (the feed drops a row whose account is gone);
 * - a sealed thesis can only be proved while its position's account still holds the sealed commitment;
 * - a box shared with another wallet is only handed out while the account holds the commitment it was sealed for.
 * The first two are lost for good once the account is gone, so the page only closes in the same transaction when the feed shows neither.
 * Otherwise it settles alone and keeps the "Done: reclaim rent" button, exactly as before. A shared box stops being handed out after close,
 * which is what pressing "reclaim rent" does today, so sharing alone does not keep the account.
 */
import type { Feed } from "./social.js";

export interface SettleCloseInputs {
  /** False when the page runs without the social service (VITE_ZK_SOCIAL=off): nothing can read the account after close. */
  socialOn: boolean;
  /** The social feed for this position's coin, freshly read before settling; null when it could not be read. */
  feed: Feed | null;
  /** Accounts made public in this session (before the feed catches up). */
  revealed: readonly string[];
}

export type SettleCloseDecision =
  | { close: true }
  | { close: false; reason: "feed-unknown" | "public" | "thesis" };

/** Whether `account` may be settled and closed in one transaction. Pure: the page passes what it knows. */
export function settleCloseDecision(account: string, x: SettleCloseInputs): SettleCloseDecision {
  if (!x.socialOn) return { close: true };
  if (x.revealed.includes(account)) return { close: false, reason: "public" };
  if (x.feed === null) return { close: false, reason: "feed-unknown" };
  if (x.feed.positions.some((p) => p.account === account)) return { close: false, reason: "public" };
  if (x.feed.theses.some((t) => t.account === account || t.sealed?.account === account)) return { close: false, reason: "thesis" };
  return { close: true };
}

/** A wallet refusal is the user's answer and is never retried; anything else after a combined send may be retried as settle alone. */
export function isWalletRefusal(e: unknown): boolean {
  return /reject|denied|declin|cancel/i.test(String((e as Error)?.message ?? e));
}
