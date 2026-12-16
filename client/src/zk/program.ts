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

const budget = () => ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 });
const rest = (keys?: PublicKey[]) => (keys ?? []).map((pubkey) => ({ pubkey, isSigner: false, isWritable: false }));

interface Base { marketId: number; remaining?: PublicKey[] }
interface Acct extends Base { owner: PublicKey; accountId: bigint | number }

function ctx(program: ZkProgram, p: Base & { owner?: PublicKey; accountId?: bigint | number }) {
  const id = program.programId;
  const market = marketPda(id, p.marketId);
  const account = p.owner !== undefined && p.accountId !== undefined ? accountPda(id, market, p.owner, p.accountId) : undefined;
  return { market, account, vault: vaultPda(id, market) };
}

export async function requestOpenIx(program: ZkProgram, p: Acct & {
  ownerUsdc: PublicKey; commitment: Uint8Array | number[]; tierIndex: number;
  bandLo: bigint; bandHi: bigint; lo: bigint; hi: bigint; proof: ProofBytes; memo: Uint8Array;
}): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  const ix = await program.methods
    .requestOpen(q(p.accountId), Array.from(p.commitment), p.tierIndex, q(p.bandLo), q(p.bandHi), q(p.lo), q(p.hi), proofArg(p.proof), arr(p.memo))
    .accountsPartial({ owner: p.owner, market: c.market, account: c.account, vault: c.vault, ownerUsdc: p.ownerUsdc, tokenProgram: TOKEN_PROGRAM_ID })
    .remainingAccounts(rest(p.remaining))
    .instruction();
  return [budget(), ix];
}

export async function fillOpenIx(program: ZkProgram, p: Acct & { ownerUsdc: PublicKey }): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  return [await program.methods.fillOpen()
    .accountsPartial({ market: c.market, account: c.account, vault: c.vault, ownerUsdc: p.ownerUsdc, tokenProgram: TOKEN_PROGRAM_ID })
    .remainingAccounts(rest(p.remaining)).instruction()];
}

export async function refreshIx(program: ZkProgram, p: Acct & { lo: bigint; hi: bigint; iProof: bigint; proof: ProofBytes }): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  const ix = await program.methods.refresh(q(p.lo), q(p.hi), q(p.iProof), proofArg(p.proof))
    .accountsPartial({ owner: p.owner, market: c.market, account: c.account })
    .remainingAccounts(rest(p.remaining)).instruction();
  return [budget(), ix];
}

/** Owner only: lets `refresher` move this position's range (and nothing else). */
export async function setRefresherIx(program: ZkProgram, p: Acct & { refresher: PublicKey }): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  return [await program.methods.setRefresher(p.refresher)
    .accountsPartial({ owner: p.owner, account: c.account, refresherEntry: refresherPda(program.programId, c.account!) })
    .instruction()];
}

/** Owner only: removes the refresh delegate and returns its rent. */
export async function clearRefresherIx(program: ZkProgram, p: Acct): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  return [await program.methods.clearRefresher()
    .accountsPartial({ owner: p.owner, refresherEntry: refresherPda(program.programId, c.account!) })
    .instruction()];
}

/** Signed by the position's refresh delegate; `owner` and `accountId` name the position. Same proof as `refreshIx`. */
export async function refreshDelegatedIx(program: ZkProgram, p: Acct & { refresher: PublicKey; lo: bigint; hi: bigint; iProof: bigint; proof: ProofBytes }): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  const ix = await program.methods.refreshDelegated(q(p.lo), q(p.hi), q(p.iProof), proofArg(p.proof))
    .accountsPartial({ refresher: p.refresher, market: c.market, account: c.account, refresherEntry: refresherPda(program.programId, c.account!) })
    .remainingAccounts(rest(p.remaining)).instruction();
  return [budget(), ix];
}

export async function requestCloseIx(program: ZkProgram, p: Acct): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  return [await program.methods.requestClose()
    .accountsPartial({ owner: p.owner, market: c.market, account: c.account })
    .remainingAccounts(rest(p.remaining)).instruction()];
}

export async function fillCloseIx(program: ZkProgram, p: Acct): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  return [await program.methods.fillClose()
    .accountsPartial({ market: c.market, account: c.account })
    .remainingAccounts(rest(p.remaining)).instruction()];
}

export async function settleIx(program: ZkProgram, p: Acct & { dest: PublicKey; p: bigint; proof: ProofBytes }): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  const ix = await program.methods.settle(q(p.p), proofArg(p.proof))
    .accountsPartial({ owner: p.owner, market: c.market, account: c.account, vault: c.vault, dest: p.dest, tokenProgram: TOKEN_PROGRAM_ID })
    .remainingAccounts(rest(p.remaining)).instruction();
  return [budget(), ix];
}

export async function markOutOfRangeIx(program: ZkProgram, p: Acct): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  return [await program.methods.markOutOfRange()
    .accountsPartial({ market: c.market, account: c.account })
    .remainingAccounts(rest(p.remaining)).instruction()];
}

export async function forfeitIx(program: ZkProgram, p: Acct & { keeperUsdc: PublicKey }): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  return [await program.methods.forfeit()
    .accountsPartial({ market: c.market, account: c.account, vault: c.vault, keeperUsdc: p.keeperUsdc, tokenProgram: TOKEN_PROGRAM_ID })
    .remainingAccounts(rest(p.remaining)).instruction()];
}

export async function sweepIx(program: ZkProgram, p: Acct): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  return [await program.methods.sweepUnclaimed().accountsPartial({ market: c.market, account: c.account }).instruction()];
}

export async function closeAccountIx(program: ZkProgram, p: Acct): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  return [await program.methods.closeAccount().accountsPartial({ owner: p.owner, account: c.account }).instruction()];
}

export async function crankFundingIx(program: ZkProgram, p: Base): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  return [await program.methods.crankFunding().accountsPartial({ market: c.market }).remainingAccounts(rest(p.remaining)).instruction()];
}

export async function setMarkIx(program: ZkProgram, p: Base & { authority: PublicKey; markQ64: bigint }): Promise<TransactionInstruction[]> {
  const c = ctx(program, p);
  return [await program.methods.setMark(q(p.markQ64)).accountsPartial({ authority: p.authority, market: c.market }).instruction()];
}

/** The owner's keyring (`["zkkeyring", owner]`): sealed secrets and envelopes written by keyring.ts. */
export const keyringPda = (programId: PublicKey, owner: PublicKey): PublicKey =>
  PublicKey.findProgramAddressSync([enc.encode("zkkeyring"), owner.toBuffer()], programId)[0];

/** Sizes the program enforces; they match keyring.ts's KEYRING_SALT_LEN, SECRET_BOX_LEN, ENVELOPE_LEN and MAX_ENVELOPES. */
export const KEYRING_ACCOUNT_SALT_LEN = 32;
export const KEYRING_ACCOUNT_SECRETS_LEN = 106;
export const KEYRING_ACCOUNT_ENVELOPE_LEN = 105;
export const KEYRING_ACCOUNT_MAX_ENVELOPES = 6;
/** Discriminator + owner + version + salt + secrets + vec length + six envelopes + bump. */
export const KEYRING_ACCOUNT_SPACE = 8 + 32 + 8 + 32 + 106 + 4 + 6 * 105 + 1;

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
