/**
 * Settle and reclaim rent in one transaction (cheaper positions).
 *
 * `settle` leaves the account `Done` and `close_account` needs `Done`, so both run in order in one transaction: one signature fee less, and
 * the rent comes back without a second prompt. The program does both whatever the account's length.
 *
 * Closing removes the account, and the social features read it after a position closes: a public position's closed PnL on the feed, and a
 * sealed thesis, which can only be proved while the account holds its commitment. Both are lost for good with the account, so the page only
 * closes when the feed it read is complete and shows neither. A position shared privately with another wallet is handed to that wallet only while
 * the account exists, so the page also closes only when it can read the whole list of its own shares and the account is not on it. That list
 * lives on the social service and needs a social sign-in: without one, or with the service off or unreachable, the account is kept. Whenever in
 * doubt it settles alone and keeps the "reclaim rent" button, so closing is the owner's choice.
 */
import type { Feed } from "./social.js";

export interface SettleCloseInputs {
  /** False when the page runs without the social service (VITE_ZK_SOCIAL=off): nothing can read the account after close. */
  socialOn: boolean;
  /** The social feed for this position's coin, freshly read before settling; null when it could not be read. */
  feed: Feed | null;
  /** Accounts made public in this session (before the feed catches up). */
  revealed: readonly string[];
  /** Accounts this wallet shares privately (`sharedAccounts`), or null when that cannot be told. */
  given: readonly string[] | null;
}

/**
 * The accounts this wallet shares privately, read now; null when that cannot be told: no social service, not signed in to it (no sign-in is
 * asked for just to settle), a failed read or an incomplete list.
 */
export async function sharedAccounts(api: { readonly signedIn: boolean; shares(): Promise<{ given: { account: string }[]; givenComplete: boolean }> } | null): Promise<string[] | null> {
  if (!api?.signedIn) return null;
  try {
    const r = await api.shares();
    return r.givenComplete ? r.given.map((g) => g.account) : null;
  } catch { return null; }
}

export type SettleCloseDecision =
  | { close: true }
  | { close: false; reason: "feed-unknown" | "feed-partial" | "public" | "thesis" | "shared" | "shares-unknown" };

/** Whether `account` may be settled and closed in one transaction. */
export function settleCloseDecision(account: string, x: SettleCloseInputs): SettleCloseDecision {
  if (!x.socialOn) return { close: false, reason: "shares-unknown" };
  if (x.revealed.includes(account)) return { close: false, reason: "public" };
  if (x.feed === null) return { close: false, reason: "feed-unknown" };
  if (x.feed.positions.some((p) => p.account === account)) return { close: false, reason: "public" };
  if (x.feed.theses.some((t) => t.account === account || t.sealed?.account === account)) return { close: false, reason: "thesis" };
  if (x.feed.complete !== true) return { close: false, reason: "feed-partial" };
  if (x.given === null) return { close: false, reason: "shares-unknown" };
  if (x.given.includes(account)) return { close: false, reason: "shared" };
  return { close: true };
}

export interface SettleSend<T> {
  /** What `settleCloseDecision` said. */
  close: boolean;
  alone: () => Promise<T>;
  combined: () => Promise<T>;
  /** Simulates without asking the wallet. */
  simulate: (ixs: T) => Promise<{ err: unknown }>;
  /** Asks the wallet and sends. */
  send: (ixs: T) => Promise<unknown>;
  /** Called right before `send`, after everything this waits on: throws once the wallet is no longer the one the settlement was built for. */
  still?: () => void;
}

/**
 * Sends the settlement once. The combined transaction is used only when it simulates cleanly; otherwise the settle goes alone, so a close that
 * cannot work never costs the user their settlement. A send that fails is never repeated here: it may still land, and the user decides.
 */
export async function sendSettle<T>(d: SettleSend<T>): Promise<"closed" | "settled"> {
  if (d.close) {
    const both = await d.combined();
    let ok = false;
    try { ok = !(await d.simulate(both)).err; } catch { /* cannot be checked: settle alone */ }
    if (ok) { d.still?.(); await d.send(both); return "closed"; }
  }
  const only = await d.alone();
  d.still?.();
  await d.send(only);
  return "settled";
}
