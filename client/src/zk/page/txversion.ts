/**
 * Which transaction format the page sends (cheaper positions plan, PR 8).
 *
 * A legacy transaction holds 1,232 bytes, which fits one Groth16 proof with its accounts but not two. A v1 transaction (SIMD-0385) holds
 * 4,096 bytes, so a step that carries two proofs could go as one v1 transaction and one signature. Few wallets sign v1 yet, so the page asks
 * the connected wallet first and uses v1 only when all of these hold:
 *   - the transaction does not fit legacy (it needs two proofs, or is otherwise too large);
 *   - the wallet says it signs v1 (Wallet Standard `solana:signTransaction` lists version 1 in `supportedTransactionVersions`);
 *   - the cluster takes v1 (the page learns this from a failed simulate, as the keeper does).
 * Otherwise the step goes as separate legacy transactions, one proof each, in order. Anything that fits legacy stays legacy, because every
 * wallet signs it and the fee is the same.
 *
 * `unsignedV1` builds the wire bytes with empty signature slots for the wallet to sign, with both limits set in the message (a v1 message
 * that leaves them unset budgets zero and always fails).
 */
import {
  address, appendTransactionMessageInstructions, compileTransaction, createTransactionMessage, getTransactionEncoder, pipe,
  setTransactionMessageConfig, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import type { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { V1_MAX_ACCOUNTS, V1_MAX_BYTES, checkV1Limits, v1AccountCount, withoutBudgetIxs, type V1Limits } from "../v1.js";

/** The part of a Wallet Standard wallet this reads: its features object. */
export interface WalletFeatures { features: Record<string, unknown> }

/** True when the wallet says it signs v1 transactions. A wallet that lists no versions signs legacy only. */
export function walletSignsV1(w: WalletFeatures): boolean {
  const f = w.features["solana:signTransaction"] as { supportedTransactionVersions?: readonly unknown[] } | undefined;
  return !!f?.supportedTransactionVersions?.some((v) => v === 1 || v === "1");
}

export interface ShapeInputs {
  /** Number of proofs the step carries. */
  proofs: number;
  /** The whole step fits one legacy transaction. */
  legacyFits: boolean;
  /** walletSignsV1 for the connected wallet. */
  walletV1: boolean;
  /** False once the cluster has refused a v1 transaction this session. */
  clusterV1: boolean;
  /** The whole step fits one v1 transaction (size and accounts). */
  v1Fits: boolean;
}

export type TxShape =
  | { kind: "legacy" }
  | { kind: "v1" }
  /** One legacy transaction per proof, sent in order; the wallet is asked to sign each. */
  | { kind: "split"; parts: number; reason: "wallet" | "cluster" | "size" };

export function chooseTxShape(x: ShapeInputs): TxShape {
  if (x.legacyFits) return { kind: "legacy" };
  if (!x.v1Fits) return { kind: "split", parts: Math.max(1, x.proofs), reason: "size" };
  if (!x.walletV1) return { kind: "split", parts: Math.max(1, x.proofs), reason: "wallet" };
  if (!x.clusterV1) return { kind: "split", parts: Math.max(1, x.proofs), reason: "cluster" };
  return { kind: "v1" };
}

/** True when the instructions fit one v1 transaction paid by `payer` (bytes checked when built). */
export const v1AccountsFit = (payer: PublicKey, ixs: TransactionInstruction[]) => v1AccountCount(payer, ixs) <= V1_MAX_ACCOUNTS;

/** The v1 transaction's wire bytes with empty signature slots, for the wallet's signTransaction. */
export function unsignedV1(ixs: TransactionInstruction[], payer: PublicKey, blockhash: { blockhash: string; lastValidBlockHeight: number }, limits: V1Limits): Uint8Array {
  checkV1Limits(limits);
  const body = withoutBudgetIxs(ixs);
  if (!v1AccountsFit(payer, body)) throw new Error(`v1 transaction has more than ${V1_MAX_ACCOUNTS} accounts`);
  const role = (k: { isSigner: boolean; isWritable: boolean }) => (k.isSigner ? (k.isWritable ? 3 : 2) : (k.isWritable ? 1 : 0));
  const config = { computeUnitLimit: limits.computeUnitLimit, loadedAccountsDataSizeLimit: limits.loadedAccountsDataSizeLimit, ...(limits.priorityFeeLamports ? { priorityFeeLamports: limits.priorityFeeLamports } : {}) };
  const msg = pipe(
    createTransactionMessage({ version: 1 }),
    (m) => setTransactionMessageFeePayer(address(payer.toBase58()), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash.blockhash as never, lastValidBlockHeight: BigInt(blockhash.lastValidBlockHeight) }, m),
    (m) => appendTransactionMessageInstructions(body.map((ix) => ({
      programAddress: address(ix.programId.toBase58()),
      accounts: ix.keys.map((k) => ({ address: address(k.pubkey.toBase58()), role: role(k) })),
      data: Uint8Array.from(ix.data),
    })), m),
    (m) => setTransactionMessageConfig(config, m),
  );
  const bytes = new Uint8Array(getTransactionEncoder().encode(compileTransaction(msg as never) as never));
  if (bytes.length > V1_MAX_BYTES) throw new Error(`v1 transaction is ${bytes.length} bytes, more than ${V1_MAX_BYTES}`);
  return bytes;
}
