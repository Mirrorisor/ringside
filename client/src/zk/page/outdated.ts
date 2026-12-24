/**
 * The owner's refund of a position opened under other proofs than the program's: `refund_outdated` returns the collateral
 * and needs no keys, only the owner's signature. The page's IDL only says which positions to ask about. The program decides:
 * a refund is offered once a simulation of it succeeds, and the same simulation runs again before the wallet is asked.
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
  simulate(ixs: TransactionInstruction[]): Promise<{ err: unknown; logs?: string[] | null }>;
  send(ixs: TransactionInstruction[]): Promise<unknown>;
}

/**
 * What the program says of a refund: it would pay ("confirmed"), the position is current for it ("current"), the wallet lacks the SOL
 * to find out ("noSol"), or nothing is known ("unknown").
 */
export type RefundCheck = "confirmed" | "current" | "noSol" | "unknown";

/** Reads a failed simulation. */
export function refundFailure(idl: unknown, sim: { err: unknown; logs?: string[] | null }): Exclude<RefundCheck, "confirmed"> {
  const err = JSON.stringify(sim.err) ?? "", logs = (sim.logs ?? []).join("\n");
  const code = (idl as { errors?: { code: number; name: string }[] }).errors?.find((e) => e.name.toLowerCase() === "proofnotoutdated")?.code; // anchor camel-cases the names
  if (/\bProofNotOutdated\b/.test(logs) || (code !== undefined && new RegExp(`"Custom":${code}\\b`).test(err))) return "current";
  if (/AccountNotFound|InsufficientFundsFor(Fee|Rent)/.test(err) || /insufficient lamports/.test(logs)) return "noSol";
  return "unknown";
}

type Built = { ixs: TransactionInstruction[] } | { refused: Exclude<RefundCheck, "confirmed">; message?: string };

/** Reads the account, builds the refund and simulates it. */
async function simulated(r: Omit<OutdatedRefund, "send">): Promise<Built> {
  const a = await r.fetchAccount();
  const accountId = BigInt(a.accountId.toString());
  if (!a.owner.equals(r.owner) || !accountPda(r.program.programId, marketPda(r.program.programId, r.marketId), r.owner, accountId).equals(r.account)) {
    return { refused: "unknown", message: COPY.outdatedNotYours };
  }
  if (Object.keys(a.status)[0] === "done") return { refused: "unknown" };
  if (!proofOutdated(a, proofOfIdl(r.program.idl))) return { refused: "current" };
  const { usdcMint } = await r.fetchMarket();
  const ownerUsdc = getAssociatedTokenAddressSync(usdcMint, r.owner);
  const ixs = [
    createAssociatedTokenAccountIdempotentInstruction(r.owner, ownerUsdc, r.owner, usdcMint),
    ...(await refundOutdatedIx(r.program, { marketId: r.marketId, owner: r.owner, accountId, caller: r.owner, usdcMint, ownerUsdc })),
  ];
  const sim = await r.simulate(ixs);
  return sim.err ? { refused: refundFailure(r.program.idl, sim) } : { ixs };
}

/** Asks the program without sending anything. Never throws: a read or simulation that fails says nothing. */
export async function checkRefund(r: Omit<OutdatedRefund, "send">): Promise<RefundCheck> {
  try { const b = await simulated(r); return "ixs" in b ? "confirmed" : b.refused; }
  catch { return "unknown"; }
}

const REFUSALS = { current: COPY.versionsDiffer, noSol: COPY.outdatedNoSol, unknown: COPY.outdatedRefused } as const;

export async function refundOutdatedPosition(r: OutdatedRefund): Promise<void> {
  const b = await simulated(r);
  if (!("ixs" in b)) throw new Error(b.message ?? REFUSALS[b.refused]);
  await r.send(b.ixs);
}

/** The answers, one per account and creation slot: a confirmation is kept, anything else is asked again after `retryMs`. */
export function refundChecks({ retryMs = 60_000, now = Date.now, check = checkRefund }: { retryMs?: number; now?: () => number; check?: typeof checkRefund } = {}) {
  const seen = new Map<string, { at: number; result: RefundCheck; life?: bigint }>();
  return {
    async get(account: string, probe: Omit<OutdatedRefund, "send">, life?: bigint): Promise<RefundCheck> {
      const kept = seen.get(account);
      const hit = kept && kept.life === life ? kept : undefined;
      if (hit && (hit.result === "confirmed" || now() - hit.at < retryMs)) return hit.result;
      const result = await check(probe);
      seen.set(account, { at: now(), result, life });
      return result;
    },
    forget: (account: string) => void seen.delete(account),
    clear: () => seen.clear(),
  };
}
