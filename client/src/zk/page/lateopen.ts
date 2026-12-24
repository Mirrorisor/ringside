/**
 * Tells a late open (OC-07: a pending open filled after its window, opened and its close requested in the same instruction) apart from an
 * ordinary close on the /private page. The account itself cannot tell them apart when an ordinary close was requested in the same second as
 * the fill: both have range_expiry - closed_ts == lifetime. The program emits OpenResolved for every pending open, with outcome LateOpen (1)
 * for a late open and Open (0) for an ordinary one, so the account's transaction history answers it.
 */
import { PublicKey, type Connection } from "@solana/web3.js";

/** sha256("event:OpenResolved")[..8] */
const OPEN_RESOLVED_DISC = Uint8Array.from([234, 72, 63, 207, 97, 11, 56, 245]);

/** The outcome of the OpenResolved event for the account in these transaction logs: "late", "open", "refund", or null if there is none. */
export function openOutcomeInLogs(logs: readonly string[] | null | undefined, account: PublicKey): "open" | "late" | "refund" | null {
  for (const line of logs ?? []) {
    if (!line.startsWith("Program data: ")) continue;
    let data: Uint8Array;
    try { data = Uint8Array.from(Buffer.from(line.slice("Program data: ".length), "base64")); } catch { continue; }
    // discriminator (8), account (32), outcome (1), entry_q64 (16)
    if (data.length < 41 || !OPEN_RESOLVED_DISC.every((b, i) => data[i] === b)) continue;
    if (!new PublicKey(data.subarray(8, 40)).equals(account)) continue;
    return data[40] === 1 ? "late" : data[40] === 0 ? "open" : data[40] === 2 ? "refund" : null;
  }
  return null;
}

/** Answers already found, by account, each with the creation slot it was asked for: the outcome of a pending open never changes afterwards. */
const known = new Map<string, { life: bigint | undefined; late: boolean }>();

/** Drops the cached answer for an account that is not a pending close any more: a later close request on it (after a revert to Open) is an ordinary one. */
export function forgetLateOpen(account: PublicKey): void { known.delete(account.toBase58()); }

/**
 * Whether the account was opened by the late path, from its OpenResolved event; null when the history does not show it (pruned, or the
 * lookup failed). Looks through the account's signatures, newest first, at most a few pages.
 */
export async function lateOpenFromHistory(conn: Connection, account: PublicKey, createdSlot?: bigint, maxSignatures = 40): Promise<boolean | null> {
  const key = account.toBase58();
  const hit = known.get(key);
  if (hit !== undefined && hit.life === createdSlot) return hit.late;
  try {
    const sigs = await conn.getSignaturesForAddress(account, { limit: maxSignatures }, "confirmed");
    for (const s of sigs) {
      // Newest first: from here on the transactions are older than this account.
      if (createdSlot !== undefined && BigInt(s.slot) < createdSlot) break;
      if (s.err) continue;
      const tx = await conn.getTransaction(s.signature, { commitment: "confirmed", maxSupportedTransactionVersion: 1 });
      const outcome = openOutcomeInLogs(tx?.meta?.logMessages, account);
      if (outcome === "late" || outcome === "open") {
        known.set(key, { life: createdSlot, late: outcome === "late" });
        return outcome === "late";
      }
    }
  } catch { /* the history could not be read: undecided */ }
  return null;
}
