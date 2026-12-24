/**
 * What became of a transaction whose reply was lost. The page reads the chain before it says that a change (a set-up, a
 * new recovery code, a way in added or removed) happened or failed, and keeps what may be live until it knows.
 */

/** What is known about a transaction that threw: could it still be applied, and until which block height. */
export interface Fate { mayLand: boolean; lastValidBlockHeight: number }

const FATE = Symbol("fate");

/** Records on an error whether the transaction it came from was broadcast. */
export function markFate<E>(e: E, fate: Fate): E {
  if (e && typeof e === "object") (e as { [FATE]?: Fate })[FATE] = fate;
  return e;
}

/** An error with no record is taken to mean the transaction may have been sent. */
export const sendFate = (e: unknown): Fate =>
  (e && typeof e === "object" ? (e as { [FATE]?: Fate })[FATE] : undefined) ?? { mayLand: true, lastValidBlockHeight: Number.POSITIVE_INFINITY };

export type Outcome = "landed" | "not-landed" | "unknown";

/**
 * "not-landed" lets the page tell the user that a new code is not in use, so one read or an RPC error never gives it. It
 * takes a transaction that was never broadcast, or a blockhash that has expired at finalized together with a keyring,
 * read at a finalized slot no older than that, which doesn't show the change and is not behind the one it was made for (or
 * is gone).
 */
export async function resolveChange<K extends { version: bigint }>(o: {
  fate: Fate;
  /** The keyring version the transaction expected (it can't apply once the version moved), or null for a new keyring. */
  expectedVersion: bigint | null;
  /** Whether the keyring as read shows the change. */
  applied: (k: K) => boolean;
  read: () => Promise<K | null>;
  /** The finalized block height, and the keyring read at finalized at a slot not before the one that height was read at. */
  final: () => Promise<{ height: number; k: K | null }>;
}): Promise<Outcome> {
  try { const k = await o.read(); if (k && o.applied(k)) return "landed"; } catch { /* the finalized read decides */ }
  if (!o.fate.mayLand) return "not-landed";
  try {
    const { height, k } = await o.final();
    if (k && o.applied(k)) return "landed";
    if (!(height > o.fate.lastValidBlockHeight)) return "unknown";
    if (o.expectedVersion === null) return "not-landed";
    // No keyring at all: it was closed, and the change needs the account.
    return !k || k.version >= o.expectedVersion ? "not-landed" : "unknown";
  } catch { return "unknown"; }
}

/** Whether the node's reply says the wallet can't pay: the fee, or the rent of a new account. */
export function lacksSol(e: unknown): boolean {
  const x = e as { message?: unknown; transactionMessage?: unknown; transactionLogs?: unknown } | null | undefined;
  const said = [x?.message, x?.transactionMessage, ...(Array.isArray(x?.transactionLogs) ? x.transactionLogs : [])].join("\n");
  return /no record of a prior credit|insufficient (lamports|funds)|InsufficientFundsFor(Fee|Rent)/i.test(said);
}
