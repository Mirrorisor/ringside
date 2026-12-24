import type { AnchorProvider, Idl } from "@coral-xyz/anchor";
import { anchor, BN } from "../perps/anchor.js";
import { ComputeBudgetProgram, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { withProgramAddress } from "../programids.js";

const enc = new TextEncoder();
const u32le = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64le = (n: bigint | number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };

export const marketPda = (programId: PublicKey, id: number): PublicKey =>
  PublicKey.findProgramAddressSync([enc.encode("zkmarket"), u32le(id)], programId)[0];
export const accountPda = (programId: PublicKey, market: PublicKey, owner: PublicKey, accountId: bigint | number): PublicKey =>
  PublicKey.findProgramAddressSync([enc.encode("zkacct"), market.toBuffer(), owner.toBuffer(), u64le(accountId)], programId)[0];
/** The refresh delegate entry for one position account (`["zkrefresher", account]`). */
export const refresherPda = (programId: PublicKey, account: PublicKey): PublicKey =>
  PublicKey.findProgramAddressSync([enc.encode("zkrefresher"), account.toBuffer()], programId)[0];
export const vaultPda = (programId: PublicKey, market: PublicKey): PublicKey =>
  PublicKey.findProgramAddressSync([enc.encode("zkvault"), market.toBuffer()], programId)[0];
/** The market's extension account (`["zkmktext", market]`): the mark ring and the insurance bookkeeping. Created by `initMarketExtIx`. */
export const marketExtPda = (programId: PublicKey, market: PublicKey): PublicKey =>
  PublicKey.findProgramAddressSync([enc.encode("zkmktext"), market.toBuffer()], programId)[0];
/** The owner's claim token account for a market (`["zkclaim", market, owner]`): refunds their own token account could not take wait here for `withdrawClaimIx`. */
export const claimPda = (programId: PublicKey, market: PublicKey, owner: PublicKey): PublicKey =>
  PublicKey.findProgramAddressSync([enc.encode("zkclaim"), market.toBuffer(), owner.toBuffer()], programId)[0];

export type ZkProgram = InstanceType<typeof anchor.Program>;
/** `idl` is injected (target/idl/ringside_zk_perps.json) so this module has no JSON-import dependency; its address is overridden by programId. */
export function zkProgram(provider: AnchorProvider | ConstructorParameters<typeof anchor.Program>[1], programId: PublicKey, idl: Idl | object): ZkProgram {
  return new anchor.Program(withProgramAddress(idl as Idl, programId.toBase58()), provider);
}

export interface ProofBytes { a: Uint8Array; b: Uint8Array; c: Uint8Array }
const arr = (u: Uint8Array) => Array.from(u);
const proofArg = (p: ProofBytes) => ({ a: arr(p.a), b: arr(p.b), c: arr(p.c) });
/** anchor serialises u64/u128 from BN. */
const q = (n: bigint | number) => new BN(n.toString());

/**
 * Compute limits per proof transaction: the largest whole-transaction use in any committed file of docs/measurements (local validator,
 * Authority and Pyth markets) plus 15%, rounded up to 1,000. All files count: the search for the vault address costs 1,500 units a miss and
 * differs by program id and market, so one run is not the maximum. CI holds a fresh measurement to these (scripts/check-compute-budgets.mjs). A settle also gets room for the
 * payout token account the page creates in front of it (13,500 to 24,000 units on a local validator).
 */
export const ATA_CREATE_CU = 40_000;
export const ZK_CU_LIMITS = {
  requestOpen: 227_000,
  refresh: 187_000,
  refreshDelegated: 190_000,
  settle: 210_000 + ATA_CREATE_CU,
  settleAndClose: 214_000 + ATA_CREATE_CU,
} as const;
export type ZkCuKind = keyof typeof ZK_CU_LIMITS;
/**
 * The same rule for the fill instructions, which only the /private page's own Pyth fill adds to a limit (page/pythfill.ts): the keeper and
 * the Authority self-fill send theirs on the default budget.
 */
export const ZK_FILL_CU_LIMITS = { fillOpen: 49_000, fillClose: 18_000 } as const;
/** The limit for a market whose price source was not measured (a launch market reads the perps market), or was not said. */
export const FULL_CU_LIMIT = 400_000;
/** The largest priority fee a builder accepts, in micro-lamports per compute unit. */
export const MAX_PRIORITY_MICROLAMPORTS = 10_000_000;

export interface BudgetOptions {
  /** The market's price source as decoded ("authority", "pyth", ...). The measured limit is used only for the two that were measured. */
  priceKind?: string;
  /** Optional priority fee. Off by default. */
  priorityMicroLamports?: number;
}

/** The compute budget instructions of one proof transaction: its limit and, only when asked for, a priority fee. */
export function computeBudgetIxs(kind: ZkCuKind, o: BudgetOptions = {}): TransactionInstruction[] {
  const price = o.priorityMicroLamports ?? 0;
  if (!Number.isSafeInteger(price) || price < 0 || price > MAX_PRIORITY_MICROLAMPORTS) {
    throw new Error(`priority fee must be a whole number of micro-lamports from 0 to ${MAX_PRIORITY_MICROLAMPORTS}`);
  }
  const measured = o.priceKind === "authority" || o.priceKind === "pyth";
  const out = [ComputeBudgetProgram.setComputeUnitLimit({ units: measured ? ZK_CU_LIMITS[kind] : FULL_CU_LIMIT })];
  if (price > 0) out.push(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: price }));
  return out;
}

/** The page's VITE_ZK_PRIORITY_FEE (micro-lamports per compute unit). Empty, invalid or out of range gives 0: no priority fee. */
export function parsePriorityFee(raw: string | undefined): number {
  const t = (raw ?? "").trim();
  if (!/^\d{1,9}$/.test(t)) return 0;
  const n = Number(t);
  return n <= MAX_PRIORITY_MICROLAMPORTS ? n : 0;
}
const rest = (keys?: PublicKey[]) => (keys ?? []).map((pubkey) => ({ pubkey, isSigner: false, isWritable: false }));

/** `priceKind` and `priorityMicroLamports` matter only to the proof transactions (see computeBudgetIxs). */
interface Base extends BudgetOptions { marketId: number; remaining?: PublicKey[] }
interface Acct extends Base { owner: PublicKey; accountId: bigint | number }

function ctx(program: ZkProgram, p: Base & { owner?: PublicKey; accountId?: bigint | number }) {
  const id = program.programId;
  const market = marketPda(id, p.marketId);
  const account = p.owner !== undefined && p.accountId !== undefined ? accountPda(id, market, p.owner, p.accountId) : undefined;
  return { market, account, vault: vaultPda(id, market), ext: marketExtPda(id, market) };
}

export async function requestOpenIx(program: ZkProgram, p: Acct & {
  ownerUsdc: PublicKey; commitment: Uint8Array | number[]; tierIndex: number;
  bandLo: bigint; bandHi: bigint; lo: bigint; hi: bigint; proof: ProofBytes; memo: Uint8Array;
}): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  const ix = await program.methods
    .requestOpen(q(p.accountId), Array.from(p.commitment), p.tierIndex, q(p.bandLo), q(p.bandHi), q(p.lo), q(p.hi), proofArg(p.proof), arr(p.memo))
    .accountsPartial({ owner: p.owner, market: c.market, account: c.account, ext: c.ext, vault: c.vault, ownerUsdc: p.ownerUsdc, tokenProgram: TOKEN_PROGRAM_ID })
    .remainingAccounts(rest(p.remaining))
    .instruction();
  return [...computeBudgetIxs("requestOpen", p), ix];
}

/**
 * Permissionless. `filler` signs and pays the rent of the owner's claim account if the refund has to create it; `owner` and `accountId`
 * name the position, and `ownerUsdc` is the owner's token account (a refund goes there if it can take it, otherwise to the claim account).
 */
export async function fillOpenIx(program: ZkProgram, p: Acct & { filler: PublicKey; usdcMint: PublicKey; ownerUsdc: PublicKey }): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  return [await program.methods.fillOpen()
    .accountsPartial({
      filler: p.filler, market: c.market, account: c.account, vault: c.vault, ext: marketExtPda(program.programId, c.market), usdcMint: p.usdcMint,
      ownerUsdc: p.ownerUsdc, claim: claimPda(program.programId, c.market, p.owner), tokenProgram: TOKEN_PROGRAM_ID,
    })
    .remainingAccounts(rest(p.remaining)).instruction()];
}

/** Authority only (OC-07 backstop): refunds a pending open in full once STUCK_OPEN_SLOTS have passed after its open window. */
export async function resolveStuckOpenIx(program: ZkProgram, p: Acct & { authority: PublicKey; usdcMint: PublicKey; ownerUsdc: PublicKey }): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  return [await program.methods.resolveStuckOpen()
    .accountsPartial({
      authority: p.authority, market: c.market, account: c.account, vault: c.vault, ext: marketExtPda(program.programId, c.market), usdcMint: p.usdcMint,
      ownerUsdc: p.ownerUsdc, claim: claimPda(program.programId, c.market, p.owner), tokenProgram: TOKEN_PROGRAM_ID,
    })
    .instruction()];
}

/**
 * Refunds a position opened under an earlier proof version: its collateral goes to the owner's token account, or to their claim account.
 * `caller` signs and pays the rent of a new claim account; the owner may call at any time, anyone else only after the owner's windows
 * (at once for a pending open). Takes no price account.
 */
export async function refundOutdatedIx(program: ZkProgram, p: Acct & { caller: PublicKey; usdcMint: PublicKey; ownerUsdc: PublicKey }): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  return [await program.methods.refundOutdated()
    .accountsPartial({
      caller: p.caller, market: c.market, account: c.account, vault: c.vault, usdcMint: p.usdcMint,
      ownerUsdc: p.ownerUsdc, claim: claimPda(program.programId, c.market, p.owner), tokenProgram: TOKEN_PROGRAM_ID,
    })
    .instruction()];
}

/** Owner only: withdraws the whole claim balance (refunds their own token account could not take) to `dest`, a token account of the market's mint they own. */
export async function withdrawClaimIx(program: ZkProgram, p: Base & { owner: PublicKey; dest: PublicKey }): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  return [await program.methods.withdrawClaim()
    .accountsPartial({ owner: p.owner, market: c.market, claim: claimPda(program.programId, c.market, p.owner), dest: p.dest, tokenProgram: TOKEN_PROGRAM_ID })
    .instruction()];
}

export async function refreshIx(program: ZkProgram, p: Acct & { lo: bigint; hi: bigint; iProof: bigint; proof: ProofBytes }): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  const ix = await program.methods.refresh(q(p.lo), q(p.hi), q(p.iProof), proofArg(p.proof))
    .accountsPartial({ owner: p.owner, market: c.market, account: c.account })
    .remainingAccounts(rest(p.remaining)).instruction();
  return [...computeBudgetIxs("refresh", p), ix];
}

/** `accountCreatedSlot`: the `createdSlot` of the account as the caller read it. The program refuses another, so what is signed applies to that account only. */
type Named = { accountCreatedSlot: bigint };
const named = (p: Named) => {
  if (p.accountCreatedSlot === undefined) throw new Error("the account's creation slot (createdSlot) is needed");
  return q(p.accountCreatedSlot);
};

/** Owner only: lets `refresher` move this position's range (and nothing else). */
export async function setRefresherIx(program: ZkProgram, p: Acct & Named & { refresher: PublicKey }): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  return [await program.methods.setRefresher(p.refresher, named(p))
    .accountsPartial({ owner: p.owner, account: c.account, refresherEntry: refresherPda(program.programId, c.account!) })
    .instruction()];
}

/** Owner only: removes the refresh delegate and returns its rent. `accountCreatedSlot` is the one the entry recorded (`accountCreatedSlot`). */
export async function clearRefresherIx(program: ZkProgram, p: Acct & Named): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  return [await program.methods.clearRefresher(named(p))
    .accountsPartial({ owner: p.owner, refresherEntry: refresherPda(program.programId, c.account!) })
    .instruction()];
}

/** Signed by the position's refresh delegate; `owner` and `accountId` name the position. Same proof as `refreshIx`. */
export async function refreshDelegatedIx(program: ZkProgram, p: Acct & { refresher: PublicKey; lo: bigint; hi: bigint; iProof: bigint; proof: ProofBytes }): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  const ix = await program.methods.refreshDelegated(q(p.lo), q(p.hi), q(p.iProof), proofArg(p.proof))
    .accountsPartial({ refresher: p.refresher, market: c.market, account: c.account, refresherEntry: refresherPda(program.programId, c.account!) })
    .remainingAccounts(rest(p.remaining)).instruction();
  return [...computeBudgetIxs("refreshDelegated", p), ix];
}

export async function requestCloseIx(program: ZkProgram, p: Acct & Named): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  return [await program.methods.requestClose(named(p))
    .accountsPartial({ owner: p.owner, market: c.market, account: c.account })
    .remainingAccounts(rest(p.remaining)).instruction()];
}

export async function fillCloseIx(program: ZkProgram, p: Acct): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  return [await program.methods.fillClose()
    .accountsPartial({ market: c.market, ext: marketExtPda(program.programId, c.market), account: c.account })
    .remainingAccounts(rest(p.remaining)).instruction()];
}

type SettleArgs = Acct & { dest: PublicKey; p: bigint; proof: ProofBytes };
async function settleOnly(program: ZkProgram, p: SettleArgs): Promise<TransactionInstruction> {
  const c = ctx(program, p);
  return program.methods.settle(q(p.p), proofArg(p.proof))
    .accountsPartial({ owner: p.owner, market: c.market, account: c.account, vault: c.vault, dest: p.dest, tokenProgram: TOKEN_PROGRAM_ID })
    .remainingAccounts(rest(p.remaining)).instruction();
}
export async function settleIx(program: ZkProgram, p: SettleArgs): Promise<TransactionInstruction[]> {
  return [...computeBudgetIxs("settle", p), await settleOnly(program, p)];
}

/** settle, then close_account, in one transaction: the rent comes back with no second signature. All or nothing. */
export async function settleAndCloseIx(program: ZkProgram, p: SettleArgs & Named): Promise<TransactionInstruction[]> {
  return [...computeBudgetIxs("settleAndClose", p), await settleOnly(program, p), ...(await closeAccountIx(program, p))];
}

export async function markOutOfRangeIx(program: ZkProgram, p: Acct): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  return [await program.methods.markOutOfRange()
    .accountsPartial({ market: c.market, account: c.account })
    .remainingAccounts(rest(p.remaining)).instruction()];
}

/** Permissionless (ZKP-05): resets a running grace clock with evidence the position was back in range. Authority markets read the
 *  mark ring; Pyth markets pass one receiver-owned update for the feed in `remaining`, published after the clock started. */
export async function observeInRangeIx(program: ZkProgram, p: Acct): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  return [await program.methods.observeInRange()
    .accountsPartial({ market: c.market, account: c.account, ext: marketExtPda(program.programId, c.market) })
    .remainingAccounts(rest(p.remaining)).instruction()];
}

export async function forfeitIx(program: ZkProgram, p: Acct & { keeperUsdc: PublicKey }): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  return [await program.methods.forfeit()
    .accountsPartial({ market: c.market, account: c.account, vault: c.vault, ext: marketExtPda(program.programId, c.market), keeperUsdc: p.keeperUsdc, tokenProgram: TOKEN_PROGRAM_ID })
    .remainingAccounts(rest(p.remaining)).instruction()];
}

export async function sweepIx(program: ZkProgram, p: Acct): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  return [await program.methods.sweepUnclaimed().accountsPartial({ market: c.market, account: c.account }).instruction()];
}

export async function closeAccountIx(program: ZkProgram, p: Acct & Named): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  return [await program.methods.closeAccount(named(p)).accountsPartial({ owner: p.owner, account: c.account }).instruction()];
}

export async function crankFundingIx(program: ZkProgram, p: Base): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  return [await program.methods.crankFunding().accountsPartial({ market: c.market }).remainingAccounts(rest(p.remaining)).instruction()];
}

export async function setMarkIx(program: ZkProgram, p: Base & { authority: PublicKey; markQ64: bigint }): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  return [await program.methods.setMark(q(p.markQ64)).accountsPartial({ authority: p.authority, market: c.market, ext: c.ext }).instruction()];
}

/** Authority only: creates the market's extension account (the authority pays). Send it with `init_market`, or once for a market that predates it. */
export async function initMarketExtIx(program: ZkProgram, p: Base & { authority: PublicKey }): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  return [await program.methods.initMarketExt().accountsPartial({ authority: p.authority, market: c.market, ext: c.ext }).instruction()];
}

/** Authority only: replaces the market's parameters (`params` as `anchorParams` builds them). */
export async function setParamsIx(program: ZkProgram, p: Base & { authority: PublicKey; params: unknown }): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  return [await program.methods.setParams(p.params as never).accountsPartial({ authority: p.authority, market: c.market, ext: c.ext }).instruction()];
}

/** Authority only: pays out to `destination` (a token account of the market's mint) from LP capital above the reserve; lent insurance is repaid first. */
export async function lpWithdrawIx(program: ZkProgram, p: Base & { authority: PublicKey; destination: PublicKey; amount: bigint }): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  return [await program.methods.lpWithdraw(q(p.amount))
    .accountsPartial({ authority: p.authority, market: c.market, ext: c.ext, vault: c.vault, destination: p.destination, tokenProgram: TOKEN_PROGRAM_ID })
    .instruction()];
}

/** Permissionless: repays insurance lent to the reserve out of LP capital above it, and writes the loan off when nothing is liable and the LP has nothing left. */
export async function repayInsuranceIx(program: ZkProgram, p: Base): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  return [await program.methods.repayInsurance().accountsPartial({ market: c.market, ext: c.ext }).instruction()];
}

/** Authority only: proposes moving up to `amount` of insurance to LP capital after the sweep delay (7 days; 1 hour in a devnet build). */
export async function proposeInsuranceSweepIx(program: ZkProgram, p: Base & { authority: PublicKey; amount: bigint }): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  return [await program.methods.proposeInsuranceSweep(q(p.amount)).accountsPartial({ authority: p.authority, market: c.market, ext: c.ext }).instruction()];
}

/** Authority only: drops the pending sweep. */
export async function cancelInsuranceSweepIx(program: ZkProgram, p: Base & { authority: PublicKey }): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  return [await program.methods.cancelInsuranceSweep().accountsPartial({ authority: p.authority, market: c.market, ext: c.ext }).instruction()];
}

/** Authority only, after the delay and with no insurance lent to the reserve: moves min(proposed, half the insurance above its floor) to LP capital. */
export async function executeInsuranceSweepIx(program: ZkProgram, p: Base & { authority: PublicKey }): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  return [await program.methods.executeInsuranceSweep().accountsPartial({ authority: p.authority, market: c.market, ext: c.ext }).instruction()];
}

/** The owner's keyring (`["zkkeyring", owner]`): sealed secrets and envelopes written by keyring.ts. */
export const keyringPda = (programId: PublicKey, owner: PublicKey): PublicKey =>
  PublicKey.findProgramAddressSync([enc.encode("zkkeyring"), owner.toBuffer()], programId)[0];

/** Sizes the program enforces; they match keyring.ts's KEYRING_SALT_LEN, SECRET_BOX_LEN, ENVELOPE_LEN and MAX_ENVELOPES. */
export const KEYRING_ACCOUNT_SALT_LEN = 32;
export const KEYRING_ACCOUNT_SECRETS_LEN = 106;
export const KEYRING_ACCOUNT_ENVELOPE_LEN = 105;
export const KEYRING_ACCOUNT_MAX_ENVELOPES = 6;
/** Discriminator + owner + version + salt + secrets + vec length + six envelopes + bump + 64 reserved bytes. */
export const KEYRING_ACCOUNT_SPACE = 8 + 32 + 8 + 32 + 106 + 4 + 6 * 105 + 1 + 64;

/** A keyring account as stored. `envelopes` and `secrets` go straight into keyring.ts's `unlock()`. */
export interface KeyringAccount {
  owner: PublicKey;
  version: bigint;
  salt: Uint8Array;
  secrets: Uint8Array;
  envelopes: Uint8Array[];
  bump: number;
}

const sizeIs = (u: Uint8Array | number[], n: number, what: string): number[] => {
  if (u.length !== n) throw new Error(`keyring ${what} must be ${n} bytes`);
  return Array.from(u);
};
const envelopeArgs = (list: (Uint8Array | number[])[]): number[][] => {
  if (list.length < 1 || list.length > KEYRING_ACCOUNT_MAX_ENVELOPES) throw new Error(`a keyring holds 1 to ${KEYRING_ACCOUNT_MAX_ENVELOPES} envelopes`);
  return list.map((e) => sizeIs(e, KEYRING_ACCOUNT_ENVELOPE_LEN, "envelope"));
};

/**
 * Reads a keyring account's bytes (anchor layout) without the IDL. `discriminator`, when given, is checked
 * (the IDL's `accounts[].discriminator` for ZkKeyring). Throws on anything that is not a well-formed keyring.
 */
export function decodeKeyring(data: Uint8Array, discriminator?: Uint8Array | number[]): KeyringAccount {
  if (data.length < KEYRING_ACCOUNT_SPACE) throw new Error("keyring account is too short");
  if (discriminator && !Array.from(discriminator).every((b, i) => data[i] === b)) throw new Error("not a keyring account");
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let o = 8;
  const take = (n: number) => { const s = data.slice(o, o + n); o += n; return s; };
  const owner = new PublicKey(take(32));
  const version = view.getBigUint64(o, true); o += 8;
  const salt = take(KEYRING_ACCOUNT_SALT_LEN);
  const secrets = take(KEYRING_ACCOUNT_SECRETS_LEN);
  const count = view.getUint32(o, true); o += 4;
  if (count < 1 || count > KEYRING_ACCOUNT_MAX_ENVELOPES) throw new Error("keyring envelope count out of range");
  const envelopes: Uint8Array[] = [];
  for (let i = 0; i < count; i++) envelopes.push(take(KEYRING_ACCOUNT_ENVELOPE_LEN));
  const bump = data[o];
  return { owner, version, salt, secrets, envelopes, bump };
}

/** Owner only: creates the keyring with its salt, sealed secrets and 1 to 6 envelopes; the owner pays the rent. */
export async function initKeyringIx(program: ZkProgram, p: {
  owner: PublicKey; salt: Uint8Array; secrets: Uint8Array; envelopes: Uint8Array[];
}): Promise<TransactionInstruction[]> {
  return [await program.methods
    .initKeyring(sizeIs(p.salt, KEYRING_ACCOUNT_SALT_LEN, "salt"), sizeIs(p.secrets, KEYRING_ACCOUNT_SECRETS_LEN, "secrets"), envelopeArgs(p.envelopes))
    .accountsPartial({ owner: p.owner, keyring: keyringPda(program.programId, p.owner) })
    .instruction()];
}

/** Owner only: replaces the envelope with the same kind and id, or adds one. `expectedVersion` is the `version` the page read. */
export async function putKeyringEnvelopeIx(program: ZkProgram, p: { owner: PublicKey; expectedVersion: bigint; envelope: Uint8Array }): Promise<TransactionInstruction[]> {
  return [await program.methods.putKeyringEnvelope(q(p.expectedVersion), sizeIs(p.envelope, KEYRING_ACCOUNT_ENVELOPE_LEN, "envelope"))
    .accountsPartial({ owner: p.owner, keyring: keyringPda(program.programId, p.owner) })
    .instruction()];
}

/** Owner only: removes the envelope with this kind (1 passkey, 2 recovery, 3 wallet) and id. Never the last one. `expectedVersion` is the `version` the page read. */
export async function removeKeyringEnvelopeIx(program: ZkProgram, p: { owner: PublicKey; expectedVersion: bigint; kind: number; id: Uint8Array }): Promise<TransactionInstruction[]> {
  return [await program.methods.removeKeyringEnvelope(q(p.expectedVersion), p.kind, sizeIs(p.id, 32, "envelope id"))
    .accountsPartial({ owner: p.owner, keyring: keyringPda(program.programId, p.owner) })
    .instruction()];
}

/** Owner only: replaces the sealed secrets. `expectedVersion` is the `version` the page read. */
export async function setKeyringSecretsIx(program: ZkProgram, p: { owner: PublicKey; expectedVersion: bigint; secrets: Uint8Array }): Promise<TransactionInstruction[]> {
  return [await program.methods.setKeyringSecrets(q(p.expectedVersion), sizeIs(p.secrets, KEYRING_ACCOUNT_SECRETS_LEN, "secrets"))
    .accountsPartial({ owner: p.owner, keyring: keyringPda(program.programId, p.owner) })
    .instruction()];
}

/** Owner only: replaces the salt, secrets and every envelope at once (a new keyring key). */
export async function rekeyKeyringIx(program: ZkProgram, p: {
  owner: PublicKey; expectedVersion: bigint; salt: Uint8Array; secrets: Uint8Array; envelopes: Uint8Array[];
}): Promise<TransactionInstruction[]> {
  return [await program.methods
    .rekeyKeyring(q(p.expectedVersion), sizeIs(p.salt, KEYRING_ACCOUNT_SALT_LEN, "salt"), sizeIs(p.secrets, KEYRING_ACCOUNT_SECRETS_LEN, "secrets"), envelopeArgs(p.envelopes))
    .accountsPartial({ owner: p.owner, keyring: keyringPda(program.programId, p.owner) })
    .instruction()];
}

/** Owner only: deletes the keyring and returns its rent. `expectedVersion` is the `version` the page read. */
export async function closeKeyringIx(program: ZkProgram, p: { owner: PublicKey; expectedVersion: bigint }): Promise<TransactionInstruction[]> {
  return [await program.methods.closeKeyring(q(p.expectedVersion)).accountsPartial({ owner: p.owner, keyring: keyringPda(program.programId, p.owner) }).instruction()];
}
