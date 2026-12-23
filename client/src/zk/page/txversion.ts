/**
 * Which transaction format the page would send. NOTHING CALLS THIS YET: the page sends legacy transactions only.
 *
 * A v1 transaction (SIMD-0385) holds 4,096 bytes against legacy's 1,232, so a step with two proofs could go as one. v1 only when all hold:
 * the step does not fit legacy (which every wallet signs, at the same fee), the wallet says it signs v1 (Wallet Standard
 * `solana:signTransaction` lists version 1), and the cluster has not refused it. Otherwise one legacy transaction per proof.
 */
import { getTransactionEncoder } from "@solana/kit";
import type { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { V1_MAX_BYTES, compileV1, type V1Blockhash, type V1Limits } from "../v1.js";

/** True when the wallet says it signs v1 transactions. A wallet that lists no versions signs legacy only. */
export function walletSignsV1(w: { features: Record<string, unknown> }): boolean {
  const f = w.features["solana:signTransaction"] as { supportedTransactionVersions?: readonly unknown[] } | undefined;
  return !!f?.supportedTransactionVersions?.some((v) => v === 1 || v === "1");
}

export interface ShapeInputs {
  proofs: number;
  /** The whole step fits one legacy transaction. */
  legacyFits: boolean;
  walletV1: boolean;
  /** False unless the cluster is known to take v1. */
  clusterV1: boolean;
  /** The whole step fits one v1 transaction. */
  v1Fits: boolean;
}

export type TxShape =
  | { kind: "legacy" }
  | { kind: "v1" }
  /** One legacy transaction per proof, sent in order. */
  | { kind: "split"; parts: number; reason: "wallet" | "cluster" | "size" };

export function chooseTxShape(x: ShapeInputs): TxShape {
  if (x.legacyFits) return { kind: "legacy" };
  const split = (reason: "wallet" | "cluster" | "size"): TxShape => ({ kind: "split", parts: Math.max(1, x.proofs), reason });
  if (!x.v1Fits) return split("size");
  if (!x.walletV1) return split("wallet");
  if (!x.clusterV1) return split("cluster");
  return { kind: "v1" };
}

/** The v1 transaction's wire bytes with empty signature slots, for the wallet's signTransaction. */
export function unsignedV1(ixs: TransactionInstruction[], payer: PublicKey, blockhash: V1Blockhash, limits: V1Limits): Uint8Array {
  const bytes = new Uint8Array(getTransactionEncoder().encode(compileV1(ixs, payer, blockhash, limits) as never));
  if (bytes.length > V1_MAX_BYTES) throw new Error(`v1 transaction is ${bytes.length} bytes, more than ${V1_MAX_BYTES}`);
  return bytes;
}
