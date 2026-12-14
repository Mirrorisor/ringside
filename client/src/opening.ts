/**
 * Opening batch (launch program): account decoding, instruction builders, the quote
 * preview and the keeper's cross-and-claim plan.
 *
 * A launch with an opening window takes deposits instead of trades until
 * `window_end_slot`. Then one cross buys from the curve for the whole batch, up to
 * `batch_cap_tokens`, and each deposit claims its pro-rata tokens and the SOL the
 * cross didn't spend. The maths (in openingquote.ts) mirrors `quote_buy`, `quote_cross` and
 * `claim_amounts` in programs/ringside_launch/src/lib.rs to the lamport; both sides
 * are checked against client/test/fixtures/opening-vectors.txt.
 */
import { getAddressEncoder, getProgramDerivedAddress, AccountRole, type Address, type Instruction } from "@solana/kit";
import { ATA_PROGRAM, LAUNCH_PROGRAM, SYSTEM_PROGRAM, TOKEN_PROGRAM, ata, ixDisc } from "./graduation.js";
import { OPENING_CROSSED, OPENING_LIMIT_STEPS, OPENING_NONE, OPENING_NO_LIMIT_STEP, OPENING_WINDOW, type Reserves } from "./openingquote.js";

export * from "./openingquote.js";

/** Bytes of an `OpeningDeposit` account: disc, mint, buyer, lamports, claimed, bump, limit_step. */
export const OPENING_DEPOSIT_LEN = 8 + 32 + 32 + 8 + 1 + 1 + 1;

const enc = new TextEncoder();
const bytes = (a: Address) => new Uint8Array(getAddressEncoder().encode(a));
const pda = async (seeds: Uint8Array[]) => (await getProgramDerivedAddress({ programAddress: LAUNCH_PROGRAM, seeds }))[0];
const ro = (a: Address) => ({ address: a, role: AccountRole.READONLY });
const w = (a: Address) => ({ address: a, role: AccountRole.WRITABLE });

export const globalAddress = () => pda([enc.encode("global")]);
export const curveAddress = (mint: Address) => pda([enc.encode("curve"), bytes(mint)]);
export const devLockAddress = (mint: Address) => pda([enc.encode("dev_lock"), bytes(mint)]);
export const openingDepositAddress = (mint: Address, buyer: Address) => pda([enc.encode("open_dep"), bytes(mint), bytes(buyer)]);

// --- Accounts ----------------------------------------------------------------

export interface OpeningState extends Reserves {
  key: Address;
  mint: Address;
  creator: Address;
  realSol: bigint;
  complete: boolean;
  migrated: boolean;
  createdSlot: bigint;
  windowEndSlot: bigint;
  batchCapTokens: bigint;
  batchGrossLamports: bigint;
  batchDepositors: bigint;
  batchTokensOut: bigint;
  batchSpentLamports: bigint;
  openedSlot: bigint;
  devDepositLamports: bigint;
  /** OPENING_NONE, OPENING_WINDOW or OPENING_CROSSED; OPENING_NONE for a curve too short to hold it. */
  openingStatus: number;
  /** SOL booked per limit step (index = step); all zeros for a curve too short to hold them (every deposit at the top). */
  batchStepLamports: bigint[];
}

/** A Curve account with every opening-batch field (see `decodeCurve` in graduation.ts for the layout). */
export function decodeOpening(key: Address, d: Uint8Array): OpeningState {
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const mint = addressAt(d, 8);
  const creator = addressAt(d, 40);
  let o = 8 + 64;
  for (let i = 0; i < 3; i++) o += 4 + v.getUint32(o, true);
  const u64 = (at: number) => (at + 8 <= d.byteLength ? v.getBigUint64(at, true) : 0n);
  const virtualSol = u64(o), virtualTokens = u64(o + 8), realSol = u64(o + 16), realTokens = u64(o + 24);
  o += 8 * 7; // through dev_unlock_ts
  const complete = d[o] !== 0, migrated = d[o + 1] !== 0;
  const createdSlot = u64(o + 2);
  const lockedAt = o + 2 + 8 + 8 + 16 + 16 + 8 + 32 * 24 + 3;
  const f = (i: number) => u64(lockedAt + 8 + 8 * i);
  const statusAt = lockedAt + 8 + 8 * 8;
  return {
    key, mint, creator, virtualSol, virtualTokens, realSol, realTokens, complete, migrated, createdSlot,
    windowEndSlot: f(0), batchCapTokens: f(1), batchGrossLamports: f(2), batchDepositors: f(3), batchTokensOut: f(4),
    batchSpentLamports: f(5), openedSlot: f(6), devDepositLamports: f(7),
    openingStatus: statusAt < d.byteLength ? d[statusAt] : OPENING_NONE,
    batchStepLamports: Array.from({ length: OPENING_LIMIT_STEPS }, (_, i) => u64(statusAt + 1 + 8 * i)),
  };
}

export interface OpeningDeposit {
  key: Address;
  mint: Address;
  buyer: Address;
  lamports: bigint;
  claimed: boolean;
  /** The deposit's limit step; `OPENING_NO_LIMIT_STEP` for one with no limit (or an account from before limit prices). */
  limitStep: number;
}

export function decodeOpeningDeposit(key: Address, d: Uint8Array): OpeningDeposit {
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  return { key, mint: addressAt(d, 8), buyer: addressAt(d, 40), lamports: v.getBigUint64(72, true), claimed: d[80] !== 0, limitStep: d.byteLength > 82 ? d[82] : OPENING_NO_LIMIT_STEP };
}

function addressAt(d: Uint8Array, o: number): Address {
  const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  const b = d.subarray(o, o + 32);
  let n = BigInt("0x" + Buffer.from(b).toString("hex"));
  let s = "";
  while (n > 0n) { s = A[Number(n % 58n)] + s; n /= 58n; }
  for (const byte of b) { if (byte === 0) s = "1" + s; else break; }
  return s as Address;
}

// --- Instructions --------------------------------------------------------------

const u64le = (n: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, n, true); return b; };
const withArgs = (disc: Uint8Array, ...args: Uint8Array[]) => {
  const out = new Uint8Array(disc.length + args.reduce((s, a) => s + a.length, 0));
  out.set(disc);
  let o = disc.length;
  for (const a of args) { out.set(a, o); o += a.length; }
  return out;
};

const depositAccounts = async (buyer: Address, mint: Address) => [
  { address: buyer, role: AccountRole.WRITABLE_SIGNER },
  ro(await globalAddress()), ro(mint), w(await curveAddress(mint)), w(await openingDepositAddress(mint, buyer)), w(await ata(buyer, mint)),
  ro(TOKEN_PROGRAM), ro(ATA_PROGRAM), ro(SYSTEM_PROGRAM),
];

/** `deposit_open`: `buyer` adds `lamports` to the batch with no limit price (and gets its token account made now). */
export async function depositOpenIx(buyer: Address, mint: Address, lamports: bigint): Promise<Instruction> {
  return { programAddress: LAUNCH_PROGRAM, accounts: await depositAccounts(buyer, mint), data: withArgs(ixDisc("deposit_open"), u64le(lamports)) };
}

/**
 * `deposit_open_limit`: as `depositOpenIx`, with a limit step: the deposit fills only as far as the batch's
 * average price stays at or under `openingLimitBps(limitStep)` of the launch price. A buyer's later
 * deposits must name the same step.
 */
export async function depositOpenLimitIx(buyer: Address, mint: Address, lamports: bigint, limitStep: number): Promise<Instruction> {
  if (!Number.isInteger(limitStep) || limitStep < 0 || limitStep >= OPENING_LIMIT_STEPS) throw new Error(`bad limit step ${limitStep}`);
  return {
    programAddress: LAUNCH_PROGRAM,
    accounts: await depositAccounts(buyer, mint),
    data: withArgs(ixDisc("deposit_open_limit"), u64le(lamports), Uint8Array.of(limitStep)),
  };
}

/** `cross_open`: anyone crosses a batch whose window is over. */
export async function crossOpenIx(mint: Address, feeRecipient: Address, insuranceRecipient: Address): Promise<Instruction> {
  return {
    programAddress: LAUNCH_PROGRAM,
    accounts: [ro(await globalAddress()), w(await curveAddress(mint)), w(feeRecipient), w(insuranceRecipient)],
    data: ixDisc("cross_open"),
  };
}

/** `claim_open`: `caller` (a keeper, or the buyer) pays `buyer`'s claim; crosses first if nobody has. */
export async function claimOpenIx(caller: Address, mint: Address, buyer: Address, feeRecipient: Address, insuranceRecipient: Address): Promise<Instruction> {
  const curve = await curveAddress(mint);
  return {
    programAddress: LAUNCH_PROGRAM,
    accounts: [
      { address: caller, role: AccountRole.READONLY_SIGNER },
      ro(await globalAddress()), w(curve), w(await openingDepositAddress(mint, buyer)), w(buyer),
      w(await ata(curve, mint)), w(await ata(buyer, mint)), w(feeRecipient), w(insuranceRecipient), ro(TOKEN_PROGRAM),
    ],
    data: ixDisc("claim_open"),
  };
}

/** `claim_open_dev`: the creator's batch share into the dev lock vault, the rest refunded to the creator. */
export async function claimOpenDevIx(caller: Address, mint: Address, creator: Address, feeRecipient: Address, insuranceRecipient: Address): Promise<Instruction> {
  const curve = await curveAddress(mint);
  return {
    programAddress: LAUNCH_PROGRAM,
    accounts: [
      { address: caller, role: AccountRole.READONLY_SIGNER },
      ro(await globalAddress()), w(curve), w(creator), w(await ata(curve, mint)), w(await devLockAddress(mint)),
      w(feeRecipient), w(insuranceRecipient), ro(TOKEN_PROGRAM),
    ],
    data: ixDisc("claim_open_dev"),
  };
}

// --- Keeper plan -----------------------------------------------------------------

export interface OpeningWork {
  /** Batches whose window is over and that nobody crossed yet. */
  cross: OpeningState[];
  /** Deposits of crossed batches not yet claimed (a claimed deposit account is closed, so any left is unclaimed). */
  claims: OpeningDeposit[];
  /** Crossed batches whose dev deposit is still unclaimed. */
  devClaims: OpeningState[];
}

/**
 * What the keeper does at `slot`: cross every batch past its window, then push every claim of a
 * crossed batch. A deposit of a batch still in its window waits. Claims cross by themselves too,
 * so a cross that fails doesn't hold the claims up.
 */
export function openingWork(curves: OpeningState[], deposits: OpeningDeposit[], slot: bigint): OpeningWork {
  const byMint = new Map(curves.map((c) => [c.mint as string, c]));
  const due = (c: OpeningState) => c.openingStatus === OPENING_WINDOW && slot >= c.windowEndSlot;
  const ready = (c: OpeningState | undefined) => c !== undefined && (c.openingStatus === OPENING_CROSSED || due(c));
  return {
    cross: curves.filter((c) => due(c) && !c.complete),
    claims: deposits.filter((d) => !d.claimed && ready(byMint.get(d.mint))),
    devClaims: curves.filter((c) => c.devDepositLamports > 0n && ready(c)),
  };
}

/** Claims per transaction: each claim is ~11 accounts, most of them shared within a mint. */
export const CLAIMS_PER_TX = 6;

/** Splits `items` into groups of at most `n`, keeping each mint's items together where they fit. */
export function batches<T extends { mint: Address }>(items: T[], n = CLAIMS_PER_TX): T[][] {
  const sorted = [...items].sort((a, b) => (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
  const out: T[][] = [];
  for (let i = 0; i < sorted.length; i += n) out.push(sorted.slice(i, i + n));
  return out;
}

/**
 * Sends `group` as one transaction; if it fails, splits it in halves and tries again, down to single
 * instructions, so one bad claim (or a transaction too large) never holds the rest up. Returns the
 * items that failed alone.
 */
export async function sendWithSplit<T>(group: T[], send: (items: T[]) => Promise<void>): Promise<T[]> {
  if (group.length === 0) return [];
  try {
    await send(group);
    return [];
  } catch {
    if (group.length === 1) return group;
    const mid = Math.ceil(group.length / 2);
    return [...(await sendWithSplit(group.slice(0, mid), send)), ...(await sendWithSplit(group.slice(mid), send))];
  }
}
