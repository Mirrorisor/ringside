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

export async function resolveChange<K extends { version: bigint }>(o: {
  fate: Fate;
  /** The keyring version the transaction expected (it can't apply once the version moved), or null for a new keyring. */
  expectedVersion: bigint | null;
  /** Whether the keyring as read shows the change. */
  applied: (k: K) => boolean;
  read: () => Promise<K | null>;
  height: () => Promise<number>;
}): Promise<Outcome> {
  // The height before the account: if the blockhash had expired by then, a read after it is final.
  let expired = false;
  try { expired = (await o.height()) > o.fate.lastValidBlockHeight; } catch { /* not known: treated as still valid */ }
  let k: K | null;
  try { k = await o.read(); } catch { return o.fate.mayLand ? "unknown" : "not-landed"; }
  if (k && o.applied(k)) return "landed";
  if (!o.fate.mayLand || expired) return "not-landed";
  // Another keyring is there, or the version the transaction expects is gone: it can never apply.
  return k && (o.expectedVersion === null || k.version !== o.expectedVersion) ? "not-landed" : "unknown";
}
