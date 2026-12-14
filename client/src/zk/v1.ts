// v1 transactions (SIMD-0385) for the zk keeper and relayers: cheaper positions PR 4.
//
// A v1 transaction carries its compute limit, its loaded-account-data limit and a flat priority fee in the message itself, holds up to 4,096 bytes
// and 64 accounts, and is sent base64. web3.js 1.x cannot build one, so this uses @solana/kit. Two rules matter:
//  - Both limits are ALWAYS set. A v1 message that leaves them unset budgets zero compute and zero loaded bytes, so it fails every time.
//  - Only a local keypair signs v1. A browser wallet, or a cluster that has not turned v1 on, gets a legacy transaction with the same limits as
//    compute-budget instructions (sendWithFallback).
import {
  address, appendTransactionMessageInstructions, compileTransaction, createKeyPairFromBytes, createTransactionMessage,
  getBase64EncodedWireTransaction, pipe, setTransactionMessageConfig, setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash, signTransaction,
} from "@solana/kit";
import { ComputeBudgetProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import type { Connection, Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";

export const V1_MAX_BYTES = 4096;
export const V1_MAX_ACCOUNTS = 64;
export const V1_MAX_CU = 1_400_000;
/** Loaded account data the keeper's actions need, with room to spare: the zk program (about 400 KB), a few small accounts and the price account. */
export const V1_DEFAULT_LOADED_BYTES = 2 * 1024 * 1024;
/** Most a keeper or relayer pays as a flat v1 priority fee per transaction, in lamports (0.001 SOL). */
export const V1_MAX_PRIORITY_LAMPORTS = 1_000_000n;

export interface V1Limits {
  /** Compute units for the whole transaction. Required, 1 to 1,400,000. */
  computeUnitLimit: number;
  /** Loaded account data in bytes. Required, more than 0. */
  loadedAccountsDataSizeLimit: number;
  /** Flat fee in lamports, paid whatever the compute used. 0 or unset for none. */
  priorityFeeLamports?: bigint;
}

const BUDGET_ID = ComputeBudgetProgram.programId;
/** v1 carries its limits in the message, so compute-budget instructions from the builders are left out. */
export const withoutBudgetIxs = (ixs: TransactionInstruction[]) => ixs.filter((ix) => !ix.programId.equals(BUDGET_ID));
const kitRole = (k: { isSigner: boolean; isWritable: boolean }) => (k.isSigner ? (k.isWritable ? 3 : 2) : (k.isWritable ? 1 : 0));
const toKitIx = (ix: TransactionInstruction) => ({
  programAddress: address(ix.programId.toBase58()),
  accounts: ix.keys.map((k) => ({ address: address(k.pubkey.toBase58()), role: kitRole(k) })),
  data: Uint8Array.from(ix.data),
});

/** Throws unless both limits are set and in range and the fee is within the cap. */
export function checkV1Limits(l: Partial<V1Limits>): asserts l is V1Limits {
  const cu = l.computeUnitLimit, bytes = l.loadedAccountsDataSizeLimit, fee = l.priorityFeeLamports ?? 0n;
  if (!Number.isInteger(cu) || cu! < 1 || cu! > V1_MAX_CU) throw new Error("v1 transaction needs a compute unit limit from 1 to 1,400,000");
  if (!Number.isInteger(bytes) || bytes! < 1 || bytes! > 64 * 1024 * 1024) throw new Error("v1 transaction needs a loaded account data limit above 0");
  if (typeof fee !== "bigint" || fee < 0n || fee > V1_MAX_PRIORITY_LAMPORTS) throw new Error("v1 priority fee out of range");
}

function uniqueAccounts(payer: PublicKey, ixs: TransactionInstruction[]): number {
  const s = new Set([payer.toBase58()]);
  for (const ix of ixs) { s.add(ix.programId.toBase58()); for (const k of ix.keys) s.add(k.pubkey.toBase58()); }
  return s.size;
}

/** Builds and signs a v1 transaction. Returns it base64, ready for sendTransaction with encoding "base64". */
export async function buildV1(ixs: TransactionInstruction[], signers: Keypair[], blockhash: { blockhash: string; lastValidBlockHeight: number }, limits: V1Limits): Promise<string> {
  checkV1Limits(limits);
  if (!signers.length) throw new Error("v1 transaction needs a signer");
  const body = withoutBudgetIxs(ixs);
  const accounts = uniqueAccounts(signers[0].publicKey, body);
  if (accounts > V1_MAX_ACCOUNTS) throw new Error(`v1 transaction has ${accounts} accounts, more than ${V1_MAX_ACCOUNTS}`);
  const config = { computeUnitLimit: limits.computeUnitLimit, loadedAccountsDataSizeLimit: limits.loadedAccountsDataSizeLimit, ...(limits.priorityFeeLamports ? { priorityFeeLamports: limits.priorityFeeLamports } : {}) };
  const msg = pipe(
    createTransactionMessage({ version: 1 }),
    (m) => setTransactionMessageFeePayer(address(signers[0].publicKey.toBase58()), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash.blockhash as never, lastValidBlockHeight: BigInt(blockhash.lastValidBlockHeight) }, m),
    (m) => appendTransactionMessageInstructions(body.map(toKitIx), m),
    (m) => setTransactionMessageConfig(config, m),
  );
  const keyPairs = await Promise.all(signers.map((s) => createKeyPairFromBytes(s.secretKey)));
  const b64 = getBase64EncodedWireTransaction(await signTransaction(keyPairs, compileTransaction(msg as never)));
  const size = Buffer.from(b64, "base64").length;
  if (size > V1_MAX_BYTES) throw new Error(`v1 transaction is ${size} bytes, more than ${V1_MAX_BYTES}`);
  return b64;
}

/** True when an RPC error says the cluster does not take v1 transactions at all (as opposed to the transaction failing). */
export function isV1Unsupported(e: unknown): boolean {
  const t = e instanceof Error ? e.message : String(e);
  return /unsupported (transaction )?version|invalid transaction version|failed to deserialize|versioned transactions? (is|are) not supported/i.test(t);
}

/** Minimal JSON-RPC, since web3.js 1.x cannot send or read a v1 transaction. */
async function rpc<T>(url: string, method: string, params: unknown[]): Promise<T> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((x) => x.json() as Promise<{ result?: T; error?: { message?: string } }>);
  if (r.error) throw new Error(`${method}: ${r.error.message ?? JSON.stringify(r.error)}`);
  return r.result as T;
}

/** Sends a v1 transaction and waits until it is confirmed (or its blockhash expires). Returns the signature. */
export async function sendV1(rpcUrl: string, ixs: TransactionInstruction[], signers: Keypair[], limits: V1Limits): Promise<string> {
  const bh = (await rpc<{ value: { blockhash: string; lastValidBlockHeight: number } }>(rpcUrl, "getLatestBlockhash", [{ commitment: "confirmed" }])).value;
  const b64 = await buildV1(ixs, signers, bh, limits);
  const sig = await rpc<string>(rpcUrl, "sendTransaction", [b64, { encoding: "base64", preflightCommitment: "confirmed" }]);
  for (;;) {
    const st = (await rpc<{ value: ({ err: unknown; confirmationStatus?: string } | null)[] }>(rpcUrl, "getSignatureStatuses", [[sig]])).value[0];
    if (st?.err) throw new Error(`v1 transaction failed: ${JSON.stringify(st.err)}`);
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return sig;
    const height = await rpc<number>(rpcUrl, "getBlockHeight", [{ commitment: "confirmed" }]);
    if (height > bh.lastValidBlockHeight) throw new Error("v1 transaction expired before it was confirmed");
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** Legacy transaction with the same limits as compute-budget instructions (the price spreads the flat fee over the compute limit). */
export function legacyWithLimits(ixs: TransactionInstruction[], limits: V1Limits): Transaction {
  checkV1Limits(limits);
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: limits.computeUnitLimit }));
  const fee = limits.priorityFeeLamports ?? 0n;
  if (fee > 0n) tx.add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: (fee * 1_000_000n) / BigInt(limits.computeUnitLimit) }));
  return tx.add(...withoutBudgetIxs(ixs));
}

export interface SendOptions {
  /** v1 is used only when this is on (the cluster has SIMD-0385) and every signer is a local keypair. */
  v1: boolean;
  rpcUrl: string;
  limits: V1Limits;
}

/**
 * Sends as v1 when allowed and it fits, else as a legacy transaction with the same limits. A cluster that refuses v1 as a format falls back to
 * legacy for that send; a v1 transaction that ran and failed does not, since a legacy copy would fail the same way.
 */
export async function sendWithFallback(conn: Connection, ixs: TransactionInstruction[], signers: Keypair[], o: SendOptions): Promise<{ version: "v1" | "legacy"; signature: string }> {
  if (o.v1) {
    try { return { version: "v1", signature: await sendV1(o.rpcUrl, ixs, signers, o.limits) }; }
    catch (e) { if (!isV1Unsupported(e)) throw e; }
  }
  const signature = await sendAndConfirmTransaction(conn, legacyWithLimits(ixs, o.limits), signers, { commitment: "confirmed" });
  return { version: "legacy", signature };
}

/** Simulates a v1 transaction (signatures not checked, newest blockhash). Returns null when it would succeed, else an error carrying its logs. */
export async function simulateV1(rpcUrl: string, ixs: TransactionInstruction[], signers: Keypair[], limits: V1Limits): Promise<Error | null> {
  const bh = (await rpc<{ value: { blockhash: string; lastValidBlockHeight: number } }>(rpcUrl, "getLatestBlockhash", [{ commitment: "confirmed" }])).value;
  const b64 = await buildV1(ixs, signers, bh, limits);
  const r = await rpc<{ value: { err: unknown; logs?: string[] | null } }>(rpcUrl, "simulateTransaction", [b64, { encoding: "base64", commitment: "confirmed", sigVerify: false, replaceRecentBlockhash: true }]);
  return r.value.err ? Object.assign(new Error(`simulation failed: ${JSON.stringify(r.value.err)}`), { logs: r.value.logs ?? [] }) : null;
}

/** Accounts a set of instructions touches with this payer (the payer and every program counted once). */
export function v1AccountCount(payer: PublicKey, ixs: TransactionInstruction[]): number { return uniqueAccounts(payer, withoutBudgetIxs(ixs)); }
