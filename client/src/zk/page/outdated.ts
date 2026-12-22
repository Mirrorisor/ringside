/**
 * The owner's refund of a position opened under an earlier proof version. The program accepts no proof for such a position, so
 * `refund_outdated` is all that is left: it returns the collateral and needs no keys, only the owner's signature on the transaction.
 * Here the account is checked, the transaction is simulated, and only then is the wallet asked to sign.
 */
import { PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { accountPda, marketPda, refundOutdatedIx, type ZkProgram } from "../program.js";
import { proofOfIdl, proofOutdated } from "../proofid.js";
import { COPY } from "./copy.js";

export interface OutdatedRefund {
  program: ZkProgram;
  /** The connected wallet: the only one the refund can go to. */
  owner: PublicKey;
  marketId: number;
  account: PublicKey;
  /** Read just before building: the anchor-decoded `ZkAccount` and `ZkMarket`. */
  fetchAccount(): Promise<{ owner: PublicKey; accountId: { toString(): string }; proofVersion: number; keysFingerprint: ArrayLike<number>; status: object }>;
  fetchMarket(): Promise<{ usdcMint: PublicKey }>;
  simulate(ixs: TransactionInstruction[]): Promise<{ err: unknown }>;
  send(ixs: TransactionInstruction[]): Promise<unknown>;
}

export async function refundOutdatedPosition(r: OutdatedRefund): Promise<void> {
  const a = await r.fetchAccount();
  const accountId = BigInt(a.accountId.toString());
  if (!a.owner.equals(r.owner) || !accountPda(r.program.programId, marketPda(r.program.programId, r.marketId), r.owner, accountId).equals(r.account)) {
    throw new Error(COPY.outdatedNotYours);
  }
  if (Object.keys(a.status)[0] === "done" || !proofOutdated(a, proofOfIdl(r.program.idl))) throw new Error(COPY.outdatedRefused);
  const { usdcMint } = await r.fetchMarket();
  const ownerUsdc = getAssociatedTokenAddressSync(usdcMint, r.owner);
  const ixs = [
    createAssociatedTokenAccountIdempotentInstruction(r.owner, ownerUsdc, r.owner, usdcMint),
    ...(await refundOutdatedIx(r.program, { marketId: r.marketId, owner: r.owner, accountId, caller: r.owner, usdcMint, ownerUsdc })),
  ];
  if ((await r.simulate(ixs)).err) throw new Error(COPY.outdatedRefused);
  await r.send(ixs);
}
