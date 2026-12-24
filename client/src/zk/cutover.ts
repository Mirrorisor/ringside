/**
 * Checks for moving a deployed ZK perps program from BN254 to BLS12-381 proofs (docs/zk-bls12381-cutover.md).
 * Read-only: nothing here signs or sends a transaction.
 *
 * Two things decide whether an upgrade in place is safe:
 * - The cluster must have SIMD-0388 (the BLS12-381 syscalls) active, or every proof check fails.
 * - Every ZkAccount must be Done. Any other status holds a BN254 commitment that no BLS12-381 proof can open again:
 *   Open and PendingOpen positions could never refresh or settle, and Closed or Forfeited ones could only be swept to
 *   the LP once their window ends. So they must settle (or be swept) first, or the new build goes to a fresh program id.
 */
import { PublicKey } from "@solana/web3.js";
import type { ZkStatus } from "./keeper.js";

/** SIMD-0388 "BLS12-381 syscalls" feature gate. */
export const SIMD_0388_FEATURE = new PublicKey("b1sgUiJ3qu7hYm3tNDyyqZNQd6gLGJmJppnLNa93PCQ");
/** Owner of every feature gate account. */
export const FEATURE_PROGRAM_ID = new PublicKey("Feature111111111111111111111111111111111111");

export interface FeatureState { exists: boolean; active: boolean; activatedAt?: bigint }

/**
 * A feature gate account's state. Its data is bincode `Feature { activated_at: Option<u64> }`: byte 0 is 1 when
 * activated, followed by the slot (u64 little endian). An account that is missing, not owned by the feature program
 * or too short is reported as not active.
 */
export function featureState(account: { owner: PublicKey; data: Uint8Array } | null): FeatureState {
  if (!account) return { exists: false, active: false };
  if (!account.owner.equals(FEATURE_PROGRAM_ID) || account.data.length < 1) return { exists: true, active: false };
  if (account.data[0] !== 1) return { exists: true, active: false };
  if (account.data.length < 9) return { exists: true, active: false };
  const slot = new DataView(account.data.buffer, account.data.byteOffset + 1, 8).getBigUint64(0, true);
  return { exists: true, active: true, activatedAt: slot };
}

export const STATUSES: readonly ZkStatus[] = ["PendingOpen", "Open", "PendingClose", "Closed", "Forfeited", "Done"];

export interface CutoverReadiness {
  counts: Record<ZkStatus, number>;
  /** Accounts whose commitment still needs a BN254 proof (every status but Done). */
  blocking: number;
  ready: boolean;
  reasons: string[];
  /** The reason in `reasons` for accounts not Done: the only one an operator may override (`--strand-accounts`). */
  blockingReason?: string;
}

/** Whether an upgrade in place may go ahead: the feature is active and no account still needs a BN254 proof. */
export function cutoverReadiness(feature: FeatureState, statuses: ZkStatus[]): CutoverReadiness {
  const counts = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<ZkStatus, number>;
  for (const s of statuses) {
    if (!(s in counts)) throw new Error(`unknown ZkAccount status ${s}`);
    counts[s]++;
  }
  const blocking = statuses.length - counts.Done;
  const reasons: string[] = [];
  if (!feature.active) reasons.push(feature.exists ? "SIMD-0388 (BLS12-381 syscalls) is not active on this cluster yet" : "SIMD-0388 feature account not found on this cluster");
  const blockingReason = blocking > 0 ? `${blocking} account(s) still need a proof from the deployed build (every status but Done); settle, refund or sweep them first, or deploy to a fresh program id` : undefined;
  if (blockingReason) reasons.push(blockingReason);
  return { counts, blocking, ready: reasons.length === 0, reasons, blockingReason };
}
