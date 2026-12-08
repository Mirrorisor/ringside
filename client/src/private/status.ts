/** Per-account UI state for the reveal-to-owner flow. Pure; no DOM. */
import { OP_KIND } from "./layout.js";
import { viewNonceFor } from "./payloads.js";
import type { PrivAccountView, PrivMarketView } from "./client.js";

export type AccountStatus =
  | "initialising"     // open_account queued, MPC has not stored the account yet
  | "op-pending"       // another MPC operation on this account is in flight
  | "reveal-pending"   // the MPC re-encryption to the owner's key is in flight
  | "revealed"         // decrypted here, and still current
  | "stale"            // decrypted here earlier, but the account changed since: re-reveal
  | "copy-ready"       // a current owner copy is on chain; unlock to decrypt it here
  | "hidden";          // nothing revealed yet

/** True iff the account's owner copy was produced at its current `seq` (view_nonce(account, seq), INTERFACE.md "Tags"). */
export async function copyIsCurrent(a: Pick<PrivAccountView, "address" | "seq" | "viewNonce">): Promise<boolean> {
  return a.viewNonce !== 0n && a.viewNonce === await viewNonceFor(a.address, a.seq);
}

export function accountStatus(a: PrivAccountView, m: Pick<PrivMarketView, "busy" | "pendingAccount" | "pendingKind">, s: { decryptedSeq: bigint | null; copyCurrent: boolean }): AccountStatus {
  if (a.ctVersion === 0 || a.pendingDeposit > 0n) return "initialising";
  if (m.busy && m.pendingAccount === a.address) return m.pendingKind === OP_KIND.reveal ? "reveal-pending" : "op-pending";
  if (s.decryptedSeq !== null) return s.decryptedSeq === a.seq ? "revealed" : "stale";
  return s.copyCurrent ? "copy-ready" : "hidden";
}
