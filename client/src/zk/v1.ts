/**
 * v1 transactions (SIMD-0385) for the zk keeper: up to 4,096 bytes and 64 accounts, with the compute limit, the loaded-account-data limit and a
 * flat priority fee in the message. web3.js 1.x cannot build one, so this uses @solana/kit.
 *
 * Whether devnet and mainnet have v1 on is not established (feature txv1aq4pp281K9um3tnPgkfX8UqtFT6wcVW3hNezGLL), so every user of this is off
 * unless switched on, and falls back to legacy.
 *  - Both limits are ALWAYS set. A v1 message that leaves them unset budgets zero compute and zero loaded bytes, so it fails every time.
 *  - A send ends one of three ways, so the caller never sends the same actions twice: V1Refused (the cluster does not take the format),
 *    V1Failed (it failed or expired unused; nothing was applied), or any other error (unknown: do not resend).
 */
import {
  address, appendTransactionMessageInstructions, compileTransaction, createKeyPairFromBytes, createTransactionMessage,
  getBase64EncodedWireTransaction, pipe, setTransactionMessageConfig, setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash, signTransaction,
} from "@solana/kit";
import { ComputeBudgetProgram } from "@solana/web3.js";
import type { Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";

export const V1_MAX_BYTES = 4096;
export const V1_MAX_ACCOUNTS = 64;
export const V1_MAX_CU = 1_400_000;
/** Loaded account data: the zk program's data account (about 1 MB, room for twice that), the token program and a few small accounts. */
export const V1_DEFAULT_LOADED_BYTES = 16 * 1024 * 1024;
/** Most paid as a flat v1 priority fee per transaction, in lamports (0.001 SOL). */
export const V1_MAX_PRIORITY_LAMPORTS = 1_000_000n;

export interface V1Limits {
  /** Compute units for the whole transaction. Required, 1 to 1,400,000. */
  computeUnitLimit: number;
  /** Loaded account data in bytes. Required, more than 0. */
  loadedAccountsDataSizeLimit: number;
  /** Flat fee in lamports, paid whatever the compute used. 0 or unset for none. */
  priorityFeeLamports?: bigint;
}
export interface V1Blockhash { blockhash: string; lastValidBlockHeight: number }

/** v1 carries its limits in the message, so compute budget instructions from the builders are left out. */
export const withoutBudgetIxs = (ixs: TransactionInstruction[]) => ixs.filter((ix) => !ix.programId.equals(ComputeBudgetProgram.programId));

/** Accounts the instructions touch with this payer (the payer and every program counted once). */
export function v1AccountCount(payer: PublicKey, ixs: TransactionInstruction[]): number {
  const s = new Set([payer.toBase58()]);
  for (const ix of withoutBudgetIxs(ixs)) { s.add(ix.programId.toBase58()); for (const k of ix.keys) s.add(k.pubkey.toBase58()); }
  return s.size;
}

/**
 * An upper bound on a one-signer v1 transaction's size: signature, version, header, the full config, blockhash, counts, the account keys, and per
 * instruction its 4-byte header, account indexes and data.
 */
export function v1SizeBound(payer: PublicKey, ixs: TransactionInstruction[]): number {
  return 64 + 1 + 3 + 4 + 16 + 32 + 2 + v1AccountCount(payer, ixs) * 32 + withoutBudgetIxs(ixs).reduce((s, ix) => s + 4 + ix.keys.length + ix.data.length, 0);
}

/** Throws unless both limits are set and in range and the fee is within the cap. */
export function checkV1Limits(l: Partial<V1Limits>): asserts l is V1Limits {
  const cu = l.computeUnitLimit, bytes = l.loadedAccountsDataSizeLimit, fee = l.priorityFeeLamports ?? 0n;
  if (!Number.isInteger(cu) || cu! < 1 || cu! > V1_MAX_CU) throw new Error("v1 transaction needs a compute unit limit from 1 to 1,400,000");
  if (!Number.isInteger(bytes) || bytes! < 1 || bytes! > 64 * 1024 * 1024) throw new Error("v1 transaction needs a loaded account data limit above 0");
  if (typeof fee !== "bigint" || fee < 0n || fee > V1_MAX_PRIORITY_LAMPORTS) throw new Error("v1 priority fee out of range");
}

const role = (k: { isSigner: boolean; isWritable: boolean }) => (k.isSigner ? (k.isWritable ? 3 : 2) : (k.isWritable ? 1 : 0));

/** The compiled (unsigned) v1 transaction. */
export function compileV1(ixs: TransactionInstruction[], payer: PublicKey, blockhash: V1Blockhash, limits: V1Limits) {
  checkV1Limits(limits);
  const accounts = v1AccountCount(payer, ixs);
  if (accounts > V1_MAX_ACCOUNTS) throw new Error(`v1 transaction has ${accounts} accounts, more than ${V1_MAX_ACCOUNTS}`);
  const config = { computeUnitLimit: limits.computeUnitLimit, loadedAccountsDataSizeLimit: limits.loadedAccountsDataSizeLimit, ...(limits.priorityFeeLamports ? { priorityFeeLamports: limits.priorityFeeLamports } : {}) };
  const msg = pipe(
    createTransactionMessage({ version: 1 }),
    (m) => setTransactionMessageFeePayer(address(payer.toBase58()), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash.blockhash as never, lastValidBlockHeight: BigInt(blockhash.lastValidBlockHeight) }, m),
    (m) => appendTransactionMessageInstructions(withoutBudgetIxs(ixs).map((ix) => ({
      programAddress: address(ix.programId.toBase58()),
      accounts: ix.keys.map((k) => ({ address: address(k.pubkey.toBase58()), role: role(k) })),
      data: Uint8Array.from(ix.data),
    })), m),
    (m) => setTransactionMessageConfig(config, m),
  );
  return compileTransaction(msg as never);
}

/** Builds and signs a v1 transaction; the first signer pays. Returns it base64, ready for sendTransaction with encoding "base64". */
export async function buildV1(ixs: TransactionInstruction[], signers: Keypair[], blockhash: V1Blockhash, limits: V1Limits): Promise<string> {
  if (!signers.length) throw new Error("v1 transaction needs a signer");
  const compiled = compileV1(ixs, signers[0].publicKey, blockhash, limits);
  const keyPairs = await Promise.all(signers.map((s) => createKeyPairFromBytes(s.secretKey)));
  const b64 = getBase64EncodedWireTransaction(await signTransaction(keyPairs, compiled));
  const size = Buffer.from(b64, "base64").length;
  if (size > V1_MAX_BYTES) throw new Error(`v1 transaction is ${size} bytes, more than ${V1_MAX_BYTES}`);
  return b64;
}

export class V1Refused extends Error {}
export class V1Failed extends Error {
  constructor(message: string, readonly logs: string[] = []) { super(message); }
}

/** Preflight errors that are about the transaction's format, not about what it does. */
const FORMAT_ERRORS = ["UnsupportedVersion", "SanitizeFailure"];

/** RPC codes that are about the request or the transaction's format: invalid params and unsupported transaction version. */
const FORMAT_CODES = [-32602, -32015];

export interface SendV1Options { fetch?: typeof fetch; pollMs?: number; /** Longest wait for confirmation (default 90 s). */ timeoutMs?: number }
interface RpcError { code?: number; message?: string; data?: { err?: unknown; logs?: string[] | null } }

/** Sends a v1 transaction and waits until it is confirmed or its blockhash expires. Returns the signature. */
export async function sendV1(rpcUrl: string, ixs: TransactionInstruction[], signers: Keypair[], limits: V1Limits, o: SendV1Options = {}): Promise<string> {
  // Minimal JSON-RPC, since web3.js 1.x cannot send a v1 transaction. `onError` turns the RPC's own refusal into the caller's error.
  const rpc = async <T>(method: string, params: unknown[], onError?: (e: RpcError) => Error): Promise<T> => {
    const res = await (o.fetch ?? fetch)(rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(15_000) });
    const r = (await res.json()) as { result?: T; error?: RpcError };
    if (r.error) throw onError ? onError(r.error) : new Error(`${method}: ${r.error.message ?? "RPC error"}`);
    return r.result as T;
  };
  const bh = (await rpc<{ value: V1Blockhash }>("getLatestBlockhash", [{ commitment: "confirmed" }])).value;
  const b64 = await buildV1(ixs, signers, bh, limits);
  // -32002 is the preflight simulation failing. Only a format error says the cluster does not take v1; anything else (node behind, rate limit,
  // internal error) may pass, and says nothing about v1: left as an unknown outcome.
  const sig = await rpc<string>("sendTransaction", [b64, { encoding: "base64", preflightCommitment: "confirmed" }], (e) => {
    if (FORMAT_CODES.includes(e.code!) || FORMAT_ERRORS.includes(e.data?.err as string)) return new V1Refused(`v1 transaction refused: ${e.message ?? e.code}`);
    if (e.code === -32002) return new V1Failed(`v1 transaction failed: ${JSON.stringify(e.data?.err ?? e.message)}`, e.data?.logs ?? []);
    return new Error(`sendTransaction: ${e.message ?? e.code}`);
  });
  const status = async () => (await rpc<{ value: ({ err: unknown; confirmationStatus?: string } | null)[] }>("getSignatureStatuses", [[sig]])).value[0];
  const deadline = Date.now() + (o.timeoutMs ?? 90_000);
  for (let expired = false; ;) {
    const st = await status();
    if (st?.err) throw new V1Failed(`v1 transaction failed: ${JSON.stringify(st.err)}`);
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return sig;
    // Past its last valid block and still unknown on one more look: it can never land.
    if (expired && !st) throw new V1Failed("v1 transaction expired before it was confirmed");
    if (Date.now() > deadline) throw new Error("v1 transaction was not confirmed in time; whether it landed is unknown");
    expired = (await rpc<number>("getBlockHeight", [{ commitment: "confirmed" }])) > bh.lastValidBlockHeight;
    await new Promise((r) => setTimeout(r, o.pollMs ?? 500));
  }
}
