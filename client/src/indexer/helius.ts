/**
 * Helius enhanced-transaction parsing: turns one webhook transaction into
 * normalised trades, plain SOL transfers and (via program hooks) launches
 * and graduations. The Ringside launch program has its own decoder below.
 *
 * Swap legs come from `events.swap` when Helius fills it in, else from the
 * trader's net `tokenTransfers` / `nativeTransfers` (see `pickTrader`: the
 * fee payer is not assumed to be the trader, since gasless trades are paid
 * for by our sponsor). Wrapped SOL counts
 * as SOL. A trade is emitted only for a single non-quote mint moving against
 * SOL or USDC in the opposite direction; token-to-token routes and
 * SOL<->USDC swaps are skipped.
 *
 * Two payload formats are accepted, detected per item: enhanced transactions
 * and Helius's newer parsed events (`{signature, parserStatus, parsed}`).
 * `normalizeTransaction` maps the latter onto the former, so everything
 * below, including the trader attribution rules, is shared.
 */
import { programIdsFromEnv } from "../programids.js";
import { LAMPORTS_PER_SOL, RINGSIDE_LAUNCH_BATCH_SOURCE, SOL_MINT, USDC_MINT } from "./types.js";
import type { CurveMint, EmptyClaim, Graduation, HeliusEnhancedTransaction, HeliusInstruction, HeliusParsedEvent, HeliusParsedInstruction, HeliusSwapEvent, Launch, LaunchTradeKind, ParsedTx, Quote, SolTransfer, Trade } from "./types.js";

export const RINGSIDE_LAUNCH_PROGRAM = programIdsFromEnv().launch;

const ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SIGNATURE_RE = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;
/** Deltas smaller than this (UI units) are rounding noise. */
const DUST = 1e-9;

export const isAddress = (s: unknown): s is string => typeof s === "string" && ADDRESS_RE.test(s);
export const isSignature = (s: unknown): s is string => typeof s === "string" && SIGNATURE_RE.test(s);

/** A decoder for one on-chain program's instructions. */
export interface ProgramParser {
  programId: string;
  /**
   * Returns what this program's instructions in `tx` contribute, or null if
   * it decodes nothing. Trades it returns replace the generic swap parse for
   * this transaction (the program decoder is authoritative).
   */
  parse(tx: HeliusEnhancedTransaction): { trades?: Trade[]; launches?: Launch[]; graduations?: Graduation[]; curves?: CurveMint[]; emptyClaims?: EmptyClaim[] } | null;
}

/**
 * Ringside launch program decoder.
 *
 * Decodes `create_token`, `buy`, `sell` and `migrate` from the instruction data of
 * `RINGSIDE_LAUNCH_PROGRAM` (top level, or called by another program via CPI) by the 8-byte Anchor
 * discriminator and the Borsh argument layout of target/idl/ringside_launch.json, and names accounts
 * by the IDL's account order. Other launch instructions (fee claims, admin) contribute nothing.
 *
 * Where the numbers come from. The program `emit!`s TradeEvent / TokenCreated / Migrated, but
 * those live in the log messages, which Helius enhanced transactions do not carry. So:
 *  - buy, SOL: EXACT. The sum of the System transfers the buy itself makes from the trader to the
 *    curve, fee recipient and insurance recipient (its CPIs, read from the inner instructions);
 *    this equals TradeEvent.sol_amount (`gross_in`). The `sol_in` argument is only a ceiling: on
 *    the buy that empties the curve, `quote_buy` charges just what the remaining tokens cost.
 *    Without inner instructions, the same transfers in `nativeTransfers` are used when this is the
 *    trader's only buy (or create) in the transaction; failing that, `sol_in` is reported with
 *    `exact: false`.
 *  - buy, tokens: EXACT. The raw amount of the token transfer from the curve vault to the trader's
 *    token account (an inner instruction), else the matching `tokenTransfers` entry; failing that,
 *    `min_tokens_out` (a floor) with `exact: false`.
 *  - sell, tokens: EXACT. `tokens_in` is moved in full or the transaction fails.
 *  - sell, SOL (what the trader received, net of fees; TradeEvent.sol_amount is the gross): the
 *    program pays the trader by editing lamports directly (no instruction, so no
 *    transfer to read). It is recovered from the trader's lamport balance change in `accountData`,
 *    adding back the transaction fee (when the trader paid it) and every System transfer or account
 *    creation the trader made, and taking out System transfers and token-account rent refunds it
 *    received. That is exact unless some other program also edited the trader's lamports directly
 *    in the same transaction; it is used only for the trader's one sell in the transaction and only
 *    if it is at least `min_sol_out` (which the program enforces). Otherwise `min_sol_out` (a floor)
 *    is reported with `exact: false`.
 *  - dev buy (inside create_token), SOL: EXACT. `dev_buy_lamports` is charged in full: the curve
 *    cap that shortens a last buy cannot bind on a dev buy (at most 5% of supply).
 *  - dev buy, tokens: EXACT, from the token transfer into `dev_lock_vault` (inner instruction,
 *    `tokenTransfers` or `accountData`). The tokens stay locked for 7 days; the trade is marked
 *    `kind: "dev_buy"` and attributed to the creator.
 *  - migrate: a `Graduation` (mint, Raydium pool) from the instruction's accounts.
 *
 * Opening batch (a launch created with `window_slots > 0`): nobody trades during the window; buyers
 * deposit SOL, one cross buys for the whole batch at one price, and each deposit then claims its
 * tokens and the SOL the cross didn't spend. Those show up as two trades per buyer, both with
 * `source: RINGSIDE_LAUNCH_BATCH_SOURCE` so the risk flags can tell the batch from the open market:
 *  - `deposit_open` and `deposit_open_limit` (and a windowed `create_token`'s dev buy, which is booked
 *    as a deposit): a buy
 *    with the SOL and no tokens yet, `kind: "deposit"`. SOL is EXACT: the argument is moved in full.
 *  - `claim_open` / `claim_open_dev`: a buy with the tokens, `kind: "batch"`, attributed to the
 *    depositor (or the creator) whoever sent it. Tokens are EXACT, from the token transfer out of the
 *    curve vault. Its SOL is NEGATIVE: the refund the claim paid back (`claimRefund`), so the deposit
 *    and the claim together cost what was really spent. When the refund cannot be told apart from
 *    other movements the SOL is 0 and the trade is not exact: the cost stays the gross deposit.
 *  - a claim with no tokens (nothing filled: the whole deposit comes back) makes no token transfer,
 *    so nothing in it names the coin: it is handed on as an `EmptyClaim` for the store to match by
 *    curve. `ParsedTx.curves` carries the curve of each windowed create and deposit for that.
 *  - `cross_open` moves no tokens to anyone and decodes to nothing.
 * The program's `OpeningClaimed` event is only in the logs, which the webhook payloads do not carry.
 *
 * The trades table keys on (signature, wallet, mint), so one wallet's trades of one mint in one
 * transaction are merged into one trade (summed, or netted for a buy and a sell); a round trip
 * that cannot be expressed as one trade is dropped. Malformed or unknown data never throws: it is
 * skipped, and a transaction with nothing decoded returns null.
 */
export const RINGSIDE_LAUNCH_SOURCE = "RINGSIDE_LAUNCH";
export { RINGSIDE_LAUNCH_BATCH_SOURCE };
/** `DECIMALS` in programs/ringside_launch/src/lib.rs: every Ringside launch mint has 6. */
export const RINGSIDE_TOKEN_DECIMALS = 6;

/**
 * Instruction layouts copied from target/idl/ringside_launch.json (the test suite checks them
 * against the IDL). Arguments: create_token(args: CreateTokenArgs { name: string, symbol: string,
 * uri: string, dev_buy_lamports: u64, window_slots: u64, cap_bps: u16 }), buy(sol_in: u64,
 * min_tokens_out: u64), sell(tokens_in: u64, min_sol_out: u64), migrate(), deposit_open(lamports: u64),
 * deposit_open_limit(lamports: u64, limit_step: u8), cross_open(), claim_open(), claim_open_dev(). A create_token from before the opening batch ends
 * after dev_buy_lamports; it reads as having no window.
 */
export const RINGSIDE_LAUNCH_IX = {
  create_token: {
    discriminator: [84, 52, 204, 228, 24, 140, 234, 75],
    accounts: ["creator", "global", "mint", "curve", "curve_token_vault", "dev_lock_vault", "fee_recipient", "insurance_recipient", "metadata", "token_metadata_program", "token_program", "associated_token_program", "system_program"],
  },
  buy: {
    discriminator: [102, 6, 61, 18, 1, 218, 235, 234],
    accounts: ["trader", "global", "mint", "curve", "curve_token_vault", "trader_token_account", "fee_recipient", "insurance_recipient", "token_program", "associated_token_program", "system_program"],
  },
  sell: {
    discriminator: [51, 230, 133, 164, 1, 127, 131, 173],
    accounts: ["trader", "global", "mint", "curve", "curve_token_vault", "trader_token_account", "fee_recipient", "insurance_recipient", "token_program", "associated_token_program", "system_program"],
  },
  migrate: {
    discriminator: [155, 234, 231, 146, 236, 158, 162, 30],
    accounts: ["payer", "global", "curve", "mint", "wsol_mint", "curve_token_vault", "fee_recipient", "pool_creator", "creator_token", "creator_wsol", "cpmm_program", "amm_config", "cpmm_authority", "pool_state", "lp_mint", "creator_lp_token", "token_0_vault", "token_1_vault", "create_pool_fee", "observation_state", "token_program", "associated_token_program", "system_program", "rent"],
  },
  deposit_open: {
    discriminator: [118, 120, 19, 252, 170, 126, 182, 49],
    accounts: ["buyer", "global", "mint", "curve", "deposit", "buyer_token_account", "token_program", "associated_token_program", "system_program"],
  },
  deposit_open_limit: {
    discriminator: [48, 173, 140, 217, 226, 85, 97, 87],
    accounts: ["buyer", "global", "mint", "curve", "deposit", "buyer_token_account", "token_program", "associated_token_program", "system_program"],
  },
  cross_open: {
    discriminator: [5, 85, 204, 96, 243, 15, 220, 0],
    accounts: ["global", "curve", "fee_recipient", "insurance_recipient"],
  },
  claim_open: {
    discriminator: [207, 147, 136, 115, 100, 238, 249, 95],
    accounts: ["caller", "global", "curve", "deposit", "buyer", "curve_token_vault", "buyer_token_account", "fee_recipient", "insurance_recipient", "token_program"],
  },
  claim_open_dev: {
    discriminator: [172, 169, 75, 91, 56, 202, 198, 234],
    accounts: ["caller", "global", "curve", "creator", "curve_token_vault", "dev_lock_vault", "fee_recipient", "insurance_recipient", "token_program"],
  },
} as const;

type LaunchIxName = keyof typeof RINGSIDE_LAUNCH_IX;

/** A decoded launch-program instruction. u64 arguments stay bigint. */
export type RingsideLaunchIx =
  | { kind: "create_token"; name: string; symbol: string; uri: string; devBuyLamports: bigint; windowSlots: bigint; capBps: number }
  | { kind: "buy"; solIn: bigint; minTokensOut: bigint }
  | { kind: "sell"; tokensIn: bigint; minSolOut: bigint }
  | { kind: "migrate" }
  /** `deposit_open`, or `deposit_open_limit` with its `limitStep` (the same accounts). */
  | { kind: "deposit_open"; lamports: bigint; limitStep?: number }
  | { kind: "cross_open" }
  | { kind: "claim_open" }
  | { kind: "claim_open_dev" };

const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const TOKEN_PROGRAMS = new Set(["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"]);

const B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const B58_INDEX = new Map<string, number>([...B58_ALPHABET].map((c, i) => [c, i]));
/** Instruction data is at most a packet (1232 bytes), about 1700 base58 characters. */
const MAX_DATA_CHARS = 2048;

/** Decodes base58 (Helius's encoding of instruction `data`), or null for anything that is not base58. */
export function base58Decode(s: unknown): Uint8Array | null {
  if (typeof s !== "string" || s.length > MAX_DATA_CHARS) return null;
  const bytes: number[] = []; // little-endian while accumulating
  for (const ch of s) {
    const v = B58_INDEX.get(ch);
    if (v === undefined) return null;
    let carry = v;
    for (let i = 0; i < bytes.length; i++) {
      carry += bytes[i] * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  let zeros = 0;
  while (zeros < s.length && s[zeros] === "1") zeros++;
  const out = new Uint8Array(zeros + bytes.length);
  for (let i = 0; i < bytes.length; i++) out[out.length - 1 - i] = bytes[i];
  return out;
}

const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
function base64Decode(s: unknown): Uint8Array | null {
  if (typeof s !== "string" || s.length === 0 || s.length > MAX_DATA_CHARS || !BASE64_RE.test(s)) return null;
  return new Uint8Array(Buffer.from(s, "base64"));
}

export type DataEncoding = "base58" | "base64";
/** A decoded instruction and the encoding its `data` was in. */
export interface DecodedLaunchIx { ix: RingsideLaunchIx; encoding: DataEncoding }
const decodeData = (s: unknown, enc: DataEncoding) => (enc === "base58" ? base58Decode(s) : base64Decode(s));

function readU64(b: Uint8Array, o: number): bigint | null {
  if (o < 0 || o + 8 > b.length) return null;
  return new DataView(b.buffer, b.byteOffset, b.byteLength).getBigUint64(o, true);
}
function readU16(b: Uint8Array, o: number): number | null {
  if (o < 0 || o + 2 > b.length) return null;
  return new DataView(b.buffer, b.byteOffset, b.byteLength).getUint16(o, true);
}
function readU32(b: Uint8Array, o: number): number | null {
  if (o < 0 || o + 4 > b.length) return null;
  return new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(o, true);
}
const UTF8 = new TextDecoder("utf-8");
/** A Borsh `string` (u32 length + UTF-8 bytes) at `o`: [value, next offset], or null if it overruns. */
function readString(b: Uint8Array, o: number): [string, number] | null {
  const len = readU32(b, o);
  if (len === null || o + 4 + len > b.length) return null;
  return [UTF8.decode(b.subarray(o + 4, o + 4 + len)), o + 4 + len];
}

const hasDiscriminator = (b: Uint8Array, d: readonly number[]) => b.length >= 8 && d.every((x, i) => b[i] === x);

/** Decodes launch-program instruction bytes, or null for another instruction or malformed arguments. */
export function decodeRingsideLaunchData(b: Uint8Array): RingsideLaunchIx | null {
  if (hasDiscriminator(b, RINGSIDE_LAUNCH_IX.create_token.discriminator)) {
    const name = readString(b, 8);
    const symbol = name && readString(b, name[1]);
    const uri = symbol && readString(b, symbol[1]);
    const devBuyLamports = uri && readU64(b, uri[1]);
    if (!name || !symbol || !uri || devBuyLamports === null || devBuyLamports === undefined) return null;
    // The opening-window arguments; absent on a create_token from before the opening batch.
    const at = uri[1] + 8;
    const windowSlots = at === b.length ? 0n : readU64(b, at);
    const capBps = at === b.length ? 0 : readU16(b, at + 8);
    if (windowSlots === null || capBps === null) return null;
    return { kind: "create_token", name: name[0], symbol: symbol[0], uri: uri[0], devBuyLamports, windowSlots, capBps };
  }
  if (hasDiscriminator(b, RINGSIDE_LAUNCH_IX.deposit_open.discriminator)) {
    const lamports = readU64(b, 8);
    return lamports === null ? null : { kind: "deposit_open", lamports };
  }
  if (hasDiscriminator(b, RINGSIDE_LAUNCH_IX.deposit_open_limit.discriminator)) {
    const lamports = readU64(b, 8);
    if (lamports === null || b.length < 17) return null;
    return { kind: "deposit_open", lamports, limitStep: b[16] };
  }
  if (hasDiscriminator(b, RINGSIDE_LAUNCH_IX.cross_open.discriminator)) return { kind: "cross_open" };
  if (hasDiscriminator(b, RINGSIDE_LAUNCH_IX.claim_open.discriminator)) return { kind: "claim_open" };
  if (hasDiscriminator(b, RINGSIDE_LAUNCH_IX.claim_open_dev.discriminator)) return { kind: "claim_open_dev" };
  if (hasDiscriminator(b, RINGSIDE_LAUNCH_IX.buy.discriminator)) {
    const solIn = readU64(b, 8);
    const minTokensOut = readU64(b, 16);
    return solIn === null || minTokensOut === null ? null : { kind: "buy", solIn, minTokensOut };
  }
  if (hasDiscriminator(b, RINGSIDE_LAUNCH_IX.sell.discriminator)) {
    const tokensIn = readU64(b, 8);
    const minSolOut = readU64(b, 16);
    return tokensIn === null || minSolOut === null ? null : { kind: "sell", tokensIn, minSolOut };
  }
  if (hasDiscriminator(b, RINGSIDE_LAUNCH_IX.migrate.discriminator)) return { kind: "migrate" };
  return null;
}

/**
 * Decodes one instruction's `data` string. Enhanced transactions give base58 (seen live). The
 * parsed-events `rawData` encoding is not pinned down by a recorded sample, so base64 is tried when
 * base58 yields no known instruction (a false match would need an 8-byte discriminator collision).
 * Returns the encoding too, so the instruction's CPIs are read the same way.
 */
export function decodeRingsideLaunchInstruction(data: unknown): DecodedLaunchIx | null {
  for (const encoding of ["base58", "base64"] as const) {
    const b = decodeData(data, encoding);
    const ix = b && decodeRingsideLaunchData(b);
    if (ix) return { ix, encoding };
  }
  return null;
}

const isIx = (v: unknown): v is HeliusInstruction => typeof v === "object" && v !== null && !Array.isArray(v);

/** A launch-program instruction and the CPIs it made (the instructions it invoked, in order). */
interface LaunchSite { ix: HeliusInstruction; cpis: HeliusInstruction[] }

/**
 * Every launch-program instruction in `tx`. A top-level one's CPIs are its `innerInstructions`.
 * One called by another program sits in that program's flat inner list, followed by its own CPIs:
 * those are taken as the entries up to the next launch-program instruction, which can also hold the
 * outer program's later CPIs. The buy decoder therefore stops at the buy's last CPI (the token
 * transfer to the trader), and only transfers between the instruction's own accounts are read.
 */
function launchSites(tx: HeliusEnhancedTransaction, programId: string): LaunchSite[] {
  const out: LaunchSite[] = [];
  for (const top of Array.isArray(tx.instructions) ? tx.instructions : []) {
    if (!isIx(top)) continue;
    const inner = Array.isArray(top.innerInstructions) ? top.innerInstructions.filter(isIx) : [];
    if (top.programId === programId) {
      out.push({ ix: top, cpis: inner });
      continue;
    }
    inner.forEach((ix, j) => {
      if (ix.programId !== programId) return;
      let end = j + 1;
      while (end < inner.length && inner[end].programId !== programId) end++;
      out.push({ ix, cpis: inner.slice(j + 1, end) });
    });
  }
  return out;
}

/** Every instruction of `tx`, top level and inner. */
function allInstructions(tx: HeliusEnhancedTransaction): HeliusInstruction[] {
  const out: HeliusInstruction[] = [];
  const walk = (ixs: unknown) => {
    if (!Array.isArray(ixs)) return;
    for (const ix of ixs) if (isIx(ix)) { out.push(ix); walk(ix.innerInstructions); }
  };
  walk(tx.instructions);
  return out;
}

/** The account named `name` in the IDL's account list for `kind`, if the instruction has a valid one there. */
function accountOf<K extends LaunchIxName>(ix: HeliusInstruction, kind: K, name: (typeof RINGSIDE_LAUNCH_IX)[K]["accounts"][number]): string | undefined {
  const i = (RINGSIDE_LAUNCH_IX[kind].accounts as readonly string[]).indexOf(name);
  const a = i >= 0 && Array.isArray(ix.accounts) ? ix.accounts[i] : undefined;
  return isAddress(a) ? a : undefined;
}

/** A System program lamport move (Transfer, CreateAccount, TransferWithSeed). */
function systemMove(ix: HeliusInstruction, enc: DataEncoding): { from: string; to: string; lamports: bigint } | null {
  if (ix.programId !== SYSTEM_PROGRAM || !Array.isArray(ix.accounts)) return null;
  const b = decodeData(ix.data, enc);
  const tag = b && readU32(b, 0);
  const lamports = b && readU64(b, 4);
  if (!b || tag === null || lamports === null) return null;
  const [from, to] = tag === 2 || tag === 0 ? [ix.accounts[0], ix.accounts[1]] : tag === 11 ? [ix.accounts[0], ix.accounts[2]] : [undefined, undefined];
  return isAddress(from) && isAddress(to) ? { from, to, lamports } : null;
}

/** An SPL token Transfer / TransferChecked between token accounts, raw amount. */
function tokenMove(ix: HeliusInstruction, enc: DataEncoding): { source: string; destination: string; amount: bigint } | null {
  if (!TOKEN_PROGRAMS.has(ix.programId ?? "") || !Array.isArray(ix.accounts)) return null;
  const b = decodeData(ix.data, enc);
  const amount = b && readU64(b, 1);
  if (!b || amount === null) return null;
  const [source, destination] = b[0] === 3 ? [ix.accounts[0], ix.accounts[1]] : b[0] === 12 && b.length >= 10 ? [ix.accounts[0], ix.accounts[2]] : [undefined, undefined];
  return isAddress(source) && isAddress(destination) ? { source, destination, amount } : null;
}

const lamportsToSol = (l: bigint | number) => Number(l) / LAMPORTS_PER_SOL;
const rawToTokens = (raw: bigint | number) => Number(raw) / 10 ** RINGSIDE_TOKEN_DECIMALS;

/** Raw tokens moved from token account `from` to `to` by this site's CPIs, else by the transaction's transfer summaries (when `unique`). */
function tokenTransferAmount(tx: HeliusEnhancedTransaction, site: LaunchSite, enc: DataEncoding, mint: string, from: string, to: string, unique: boolean): number | undefined {
  for (const c of site.cpis) {
    const m = tokenMove(c, enc);
    if (m && m.source === from && m.destination === to) return rawToTokens(m.amount);
  }
  if (!unique) return undefined;
  for (const t of tx.tokenTransfers ?? []) {
    if (t && t.mint === mint && t.fromTokenAccount === from && t.toTokenAccount === to && num(t.tokenAmount) > 0) return num(t.tokenAmount);
  }
  for (const a of tx.accountData ?? []) for (const c of (a && a.tokenBalanceChanges) || []) {
    if (c && c.tokenAccount === to && c.mint === mint && num(c.rawTokenAmount?.tokenAmount) > 0) return rawToUi(c.rawTokenAmount);
  }
  return undefined;
}

/** Lamports `wallet` paid to `to` accounts: from this site's CPIs, else (when `unique`) from `nativeTransfers`. */
function lamportsPaid(tx: HeliusEnhancedTransaction, site: LaunchSite, enc: DataEncoding, wallet: string, to: ReadonlySet<string>, unique: boolean): number | undefined {
  let sum = 0n;
  let seen = false;
  for (const c of site.cpis) {
    const m = systemMove(c, enc);
    if (m && m.from === wallet && to.has(m.to)) { sum += m.lamports; seen = true; }
  }
  if (seen) return Number(sum);
  if (!unique) return undefined;
  let n = 0;
  for (const t of tx.nativeTransfers ?? []) if (t && t.fromUserAccount === wallet && t.toUserAccount && to.has(t.toUserAccount)) n += num(t.amount);
  return n > 0 ? n : undefined;
}

/**
 * Lamports the launch program paid `wallet` for a sell (direct lamport edits, so no transfer
 * instruction exists): what left the curve, minus what the program routed to its fee and insurance
 * recipients. Only those program-controlled accounts are read, never the wallet's own balance, so
 * anything else that pays the wallet in the same transaction (nonce or stake withdraw, account
 * close) is not counted. Undefined when this cannot be attributed: a missing balance change, the
 * wallet doubling as one of the accounts, a recipient that is the curve, or any System move touching the curve or recipients.
 */
function curveSellPayout(tx: HeliusEnhancedTransaction, wallet: string, curve: string, recipients: readonly (string | undefined)[], enc: DataEncoding): number | undefined {
  const accounts = recipients.filter(isAddress);
  if (accounts.length !== recipients.length) return undefined;
  const legs = new Set([curve, ...accounts]);
  if (legs.has(wallet) || accounts.includes(curve)) return undefined;
  const change = new Map<string, number>();
  for (const a of tx.accountData ?? []) if (a && isAddress(a.account) && typeof a.nativeBalanceChange === "number") change.set(a.account, a.nativeBalanceChange);
  const out = change.get(curve);
  if (out === undefined) return undefined;
  let n = -out;
  for (const r of new Set(accounts)) {
    const c = change.get(r);
    if (c === undefined) return undefined;
    n -= c;
  }
  for (const ix of allInstructions(tx)) {
    const m = systemMove(ix, enc);
    if (m && (legs.has(m.from) || legs.has(m.to))) return undefined;
    // Instructions this decoder does not read (System tags other than 0/2/11) that list a leg writable are not attributable either.
    if (ix.programId === SYSTEM_PROGRAM && !m && Array.isArray(ix.accounts) && ix.accounts.some((a) => legs.has(a))) return undefined;
  }
  return Number.isSafeInteger(n) ? n : undefined;
}

const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";
const ASSOCIATED_TOKEN_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";

/**
 * The SOL a claim paid back to its depositor, in lamports. The program moves it by a direct lamport
 * edit, so it is read from the depositor's balance change, less the closed deposit account's rent
 * and every other movement this decoder can see (the fee, system transfers and account funding).
 * Undefined unless that accounts for all of it: the wallet is named by no other launch instruction,
 * no program outside a short list runs, and the result is something the curve can have paid.
 */
function claimRefund(tx: HeliusEnhancedTransaction, programId: string, enc: DataEncoding, sites: readonly { site: LaunchSite }[],
  claim: { wallet: string; curve: string; deposit?: string; recipients: readonly (string | undefined)[] }): number | undefined {
  const { wallet, curve, deposit } = claim;
  if (sites.filter((s) => Array.isArray(s.site.ix.accounts) && s.site.ix.accounts.includes(wallet)).length !== 1) return undefined;
  if (wallet === curve || claim.recipients.includes(wallet)) return undefined;
  const allowed = new Set([programId, SYSTEM_PROGRAM, COMPUTE_BUDGET_PROGRAM, ASSOCIATED_TOKEN_PROGRAM, MEMO_PROGRAM]);
  if (!(tx.instructions ?? []).every((ix) => isIx(ix) && allowed.has(ix.programId as string))) return undefined;
  const change = (account: string) => {
    const n = (tx.accountData ?? []).find((a) => a && a.account === account)?.nativeBalanceChange;
    return typeof n === "number" ? n : undefined;
  };
  const own = change(wallet), paidOut = change(curve), closed = deposit === undefined ? 0 : change(deposit);
  if (own === undefined || paidOut === undefined || closed === undefined || closed > 0) return undefined;
  let n = own + closed;
  if (typeof tx.feePayer !== "string") return undefined;
  if (tx.feePayer === wallet) {
    if (typeof tx.fee !== "number") return undefined;
    n += tx.fee;
  }
  for (const ix of allInstructions(tx)) {
    const m = systemMove(ix, enc);
    if (m) n += (m.from === wallet ? Number(m.lamports) : 0) - (m.to === wallet ? Number(m.lamports) : 0);
    else if (ix.programId === SYSTEM_PROGRAM && Array.isArray(ix.accounts) && ix.accounts.includes(wallet)) return undefined;
  }
  return Number.isSafeInteger(n) && n >= 0 && n <= -paidOut ? n : undefined;
}

/** One decoded trade before per-wallet merging; signed: tokens > 0 on a buy, sol < 0 on a buy (a claim's refund is sol > 0). */
interface LaunchFill { wallet: string; mint: string; kind: LaunchTradeKind; tokens: number; sol: number; exact: boolean }

/**
 * The tokens a claim moved from the curve vault to `to` and their mint: from the claim's CPI and the
 * transaction's transfer summaries (which carry the mint), else the destination's balance change.
 */
function claimedTokens(tx: HeliusEnhancedTransaction, site: LaunchSite, enc: DataEncoding, vault: string, to: string): { mint: string; tokens: number } | undefined {
  let raw: bigint | undefined;
  for (const c of site.cpis) {
    const m = tokenMove(c, enc);
    if (m && m.source === vault && m.destination === to) { raw = m.amount; break; }
  }
  for (const t of tx.tokenTransfers ?? []) {
    if (t && t.fromTokenAccount === vault && t.toTokenAccount === to && isAddress(t.mint) && num(t.tokenAmount) > 0) {
      return { mint: t.mint, tokens: raw !== undefined ? rawToTokens(raw) : num(t.tokenAmount) };
    }
  }
  for (const a of tx.accountData ?? []) for (const c of (a && a.tokenBalanceChanges) || []) {
    if (c && c.tokenAccount === to && isAddress(c.mint) && num(c.rawTokenAmount?.tokenAmount) > 0) {
      return { mint: c.mint, tokens: raw !== undefined ? rawToTokens(raw) : rawToUi(c.rawTokenAmount) };
    }
  }
  return undefined;
}

/** Whether anything shows tokens leaving `vault` for `to` in a claim. */
function movedFrom(tx: HeliusEnhancedTransaction, site: LaunchSite, enc: DataEncoding, vault: string, to: string): boolean {
  return site.cpis.some((c) => tokenMove(c, enc)?.source === vault)
    || (tx.tokenTransfers ?? []).some((t) => t && t.fromTokenAccount === vault && t.toTokenAccount === to)
    || (tx.accountData ?? []).some((a) => ((a && a.tokenBalanceChanges) || []).some((c) => c && c.tokenAccount === to && num(c.rawTokenAmount?.tokenAmount) > 0));
}

/**
 * Opening-batch trades. A deposit (SOL, no tokens) and a claim (tokens, and a refund of unspent SOL
 * as a negative cost) cannot be netted into one trade like the rest, so each (wallet, mint) of them
 * becomes its own trade, summed. It stays apart from a curve trade of the same wallet and mint in the
 * same transaction: the trades table tells them apart by `source`.
 */
function batchTrades(batch: LaunchFill[], base: { signature: string; slot: number; timestamp: number }): Trade[] {
  const groups = new Map<string, LaunchFill[]>();
  for (const f of batch) {
    const k = `${f.wallet}|${f.mint}`;
    const g = groups.get(k);
    if (g) g.push(f);
    else groups.set(k, [f]);
  }
  const out: Trade[] = [];
  for (const g of groups.values()) {
    const tokens = g.reduce((s, f) => s + f.tokens, 0);
    const sol = g.reduce((s, f) => s - f.sol, 0);
    if (!(tokens > DUST) && !(sol > DUST)) continue;
    const kinds = new Set(g.map((f) => f.kind));
    out.push({
      ...base, wallet: g[0].wallet, mint: g[0].mint, side: "buy", tokenAmount: tokens, quote: "SOL", quoteAmount: sol,
      source: RINGSIDE_LAUNCH_BATCH_SOURCE, ...(kinds.size === 1 ? { kind: g[0].kind } : {}), exact: g.every((f) => f.exact),
    });
  }
  return out;
}

/** Merges curve fills per (wallet, mint): one row of them in the trades table per transaction. */
function mergeFills(fills: LaunchFill[], base: { signature: string; slot: number; timestamp: number }): Trade[] {
  const groups = new Map<string, LaunchFill[]>();
  for (const f of fills) {
    const k = `${f.wallet}|${f.mint}`;
    const g = groups.get(k);
    if (g) g.push(f);
    else groups.set(k, [f]);
  }
  const out: Trade[] = [];
  for (const g of groups.values()) {
    const tokens = g.reduce((s, f) => s + f.tokens, 0);
    const sol = g.reduce((s, f) => s + f.sol, 0);
    // A net position change paid for in the opposite direction, or nothing expressible.
    if (!(Math.abs(tokens) > DUST) || !(Math.abs(sol) > DUST) || Math.sign(tokens) === Math.sign(sol)) continue;
    const kinds = new Set(g.map((f) => f.kind));
    out.push({
      ...base,
      wallet: g[0].wallet,
      mint: g[0].mint,
      side: tokens > 0 ? "buy" : "sell",
      tokenAmount: Math.abs(tokens),
      quote: "SOL",
      quoteAmount: Math.abs(sol),
      source: RINGSIDE_LAUNCH_SOURCE,
      ...(kinds.size === 1 ? { kind: g[0].kind } : {}),
      exact: g.every((f) => f.exact),
    });
  }
  return out;
}

/** Decodes the Ringside launch program's create / buy / sell / migrate and opening-batch instructions in `tx`. */
export function parseRingsideLaunch(tx: HeliusEnhancedTransaction, programId: string = RINGSIDE_LAUNCH_PROGRAM): { trades: Trade[]; launches: Launch[]; graduations: Graduation[]; curves: CurveMint[]; emptyClaims: EmptyClaim[] } | null {
  if (!isValidTx(tx) || tx.transactionError != null) return null;
  const base = { signature: tx.signature, slot: tx.slot!, timestamp: tx.timestamp! };
  const sites: { site: LaunchSite; dec: DecodedLaunchIx }[] = [];
  for (const site of launchSites(tx, programId)) {
    const dec = decodeRingsideLaunchInstruction(site.ix.data);
    if (dec) sites.push({ site, dec });
  }
  if (sites.length === 0) return null;

  // Transaction-wide fallbacks (transfer summaries, balance changes) can only be pinned on an
  // instruction when it is the wallet's only one of its kind here. A creator's create_token pays
  // the same accounts a buy does (curve rent, launch fee), so it counts with the buys.
  const counts = new Map<string, number>();
  const bump = (k: string) => counts.set(k, (counts.get(k) ?? 0) + 1);
  let creates = 0;
  for (const { site, dec } of sites) {
    const ix = dec.ix;
    if (ix.kind === "create_token") {
      creates++;
      const c = accountOf(site.ix, "create_token", "creator");
      if (c) bump(`pay|${c}`);
    } else if (ix.kind === "buy") {
      const w = accountOf(site.ix, "buy", "trader");
      if (w) bump(`pay|${w}`);
    } else if (ix.kind === "sell") {
      const w = accountOf(site.ix, "sell", "trader");
      if (w) bump(`sell|${w}`);
    }
  }
  const unique = (kind: "buy" | "sell", w: string) => counts.get(`${kind === "buy" ? "pay" : "sell"}|${w}`) === 1;
  // A curve's balance change is one sell's payout only when no other launch instruction here lists that curve (another
  // wallet's sell, a creator fee claim, or anything this decoder does not read).
  const launchIxs = launchSites(tx, programId);
  const alone = (curve: string) => launchIxs.filter((s) => Array.isArray(s.ix.accounts) && s.ix.accounts.includes(curve)).length === 1;

  const launches: Launch[] = [];
  const graduations: Graduation[] = [];
  const curves: CurveMint[] = [];
  const emptyClaims: EmptyClaim[] = [];
  const fills: LaunchFill[] = [];
  const batch: LaunchFill[] = [];
  for (const { site, dec } of sites) {
    const { ix, encoding: enc } = dec;
    if (ix.kind === "create_token") {
      const creator = accountOf(site.ix, "create_token", "creator");
      const mint = accountOf(site.ix, "create_token", "mint");
      if (!creator || !mint || creator === mint) continue;
      launches.push({ mint, creator, ...base, ...(ix.windowSlots > 0n ? { windowSlots: Number(ix.windowSlots) } : {}) });
      const curve = accountOf(site.ix, "create_token", "curve");
      if (ix.windowSlots > 0n && curve) curves.push({ curve, mint });
      if (ix.devBuyLamports === 0n) continue;
      if (ix.windowSlots > 0n) {
        // With a window the dev buy is booked as a deposit; its tokens come with claim_open_dev.
        batch.push({ wallet: creator, mint, kind: "deposit", tokens: 0, sol: -lamportsToSol(ix.devBuyLamports), exact: true });
        continue;
      }
      const vault = accountOf(site.ix, "create_token", "curve_token_vault");
      const lock = accountOf(site.ix, "create_token", "dev_lock_vault");
      const tokens = vault && lock ? tokenTransferAmount(tx, site, enc, mint, vault, lock, creates === 1) : undefined;
      if (tokens !== undefined) fills.push({ wallet: creator, mint, kind: "dev_buy", tokens, sol: -lamportsToSol(ix.devBuyLamports), exact: true });
    } else if (ix.kind === "buy" || ix.kind === "sell") {
      const trader = accountOf(site.ix, ix.kind, "trader");
      const mint = accountOf(site.ix, ix.kind, "mint");
      const curve = accountOf(site.ix, ix.kind, "curve");
      const vault = accountOf(site.ix, ix.kind, "curve_token_vault");
      const ata = accountOf(site.ix, ix.kind, "trader_token_account");
      if (!trader || !mint || !curve || !vault || !ata) continue;
      const one = unique(ix.kind, trader);
      if (ix.kind === "buy") {
        // The buy's CPIs end with the token transfer from the vault to the trader (after the
        // optional token-account creation and up to three payments); nothing after it is the buy's.
        const last = site.cpis.findIndex((c) => { const m = tokenMove(c, enc); return m !== null && m.source === vault && m.destination === ata; });
        const own = last >= 0 ? { ix: site.ix, cpis: site.cpis.slice(0, last + 1) } : site;
        const payees = new Set([curve, accountOf(site.ix, "buy", "fee_recipient"), accountOf(site.ix, "buy", "insurance_recipient")].filter(isAddress));
        const paid = lamportsPaid(tx, own, enc, trader, payees, one);
        const got = tokenTransferAmount(tx, own, enc, mint, vault, ata, one);
        const tokens = got ?? rawToTokens(ix.minTokensOut);
        const sol = paid !== undefined ? lamportsToSol(paid) : lamportsToSol(ix.solIn);
        fills.push({ wallet: trader, mint, kind: "buy", tokens, sol: -sol, exact: paid !== undefined && got !== undefined });
      } else {
        const received = one && alone(curve) ? curveSellPayout(tx, trader, curve, [accountOf(site.ix, "sell", "fee_recipient"), accountOf(site.ix, "sell", "insurance_recipient")], enc) : undefined;
        const ok = received !== undefined && received > 0 && BigInt(received) >= ix.minSolOut;
        const sol = ok ? lamportsToSol(received!) : lamportsToSol(ix.minSolOut);
        fills.push({ wallet: trader, mint, kind: "sell", tokens: -rawToTokens(ix.tokensIn), sol, exact: ok });
      }
    } else if (ix.kind === "migrate") {
      const mint = accountOf(site.ix, "migrate", "mint");
      const pool = accountOf(site.ix, "migrate", "pool_state");
      if (mint && pool) graduations.push({ mint, pool, ...base, source: RINGSIDE_LAUNCH_SOURCE });
    } else if (ix.kind === "deposit_open") {
      const buyer = accountOf(site.ix, "deposit_open", "buyer");
      const mint = accountOf(site.ix, "deposit_open", "mint");
      const curve = accountOf(site.ix, "deposit_open", "curve");
      if (mint && curve) curves.push({ curve, mint });
      if (buyer && mint) batch.push({ wallet: buyer, mint, kind: "deposit", tokens: 0, sol: -lamportsToSol(ix.lamports), exact: true });
    } else if (ix.kind === "claim_open" || ix.kind === "claim_open_dev") {
      // The mint is not among a claim's accounts: it is the curve vault's mint, read from the transfer.
      const dev = ix.kind === "claim_open_dev";
      const wallet = dev ? accountOf(site.ix, "claim_open_dev", "creator") : accountOf(site.ix, "claim_open", "buyer");
      const vault = dev ? accountOf(site.ix, "claim_open_dev", "curve_token_vault") : accountOf(site.ix, "claim_open", "curve_token_vault");
      const to = dev ? accountOf(site.ix, "claim_open_dev", "dev_lock_vault") : accountOf(site.ix, "claim_open", "buyer_token_account");
      const got = wallet && vault && to ? claimedTokens(tx, site, enc, vault, to) : undefined;
      const curve = dev ? accountOf(site.ix, "claim_open_dev", "curve") : accountOf(site.ix, "claim_open", "curve");
      if (!wallet || !vault || !to || !curve) continue;
      const recipients = dev
        ? [accountOf(site.ix, "claim_open_dev", "fee_recipient"), accountOf(site.ix, "claim_open_dev", "insurance_recipient")]
        : [accountOf(site.ix, "claim_open", "fee_recipient"), accountOf(site.ix, "claim_open", "insurance_recipient")];
      const deposit = dev ? undefined : accountOf(site.ix, "claim_open", "deposit");
      const refund = dev || deposit ? claimRefund(tx, programId, enc, sites, { wallet, curve, deposit, recipients }) : undefined;
      if (!got) {
        // No token left the vault at all: a claim with no tokens. (A transfer that cannot be read is skipped.)
        if (!movedFrom(tx, site, enc, vault, to)) emptyClaims.push({ wallet, curve, ...(refund !== undefined ? { refund: lamportsToSol(refund) } : {}), ...base });
        continue;
      }
      batch.push({ wallet, mint: got.mint, kind: "batch", tokens: got.tokens, sol: lamportsToSol(refund ?? 0), exact: refund !== undefined });
    }
  }
  // Batch rows first: a claim is applied before a sell of what it delivered in the same transaction.
  return { trades: [...batchTrades(batch, base), ...mergeFills(fills, base)], launches, graduations, curves, emptyClaims };
}

/**
 * Ringside launch program hook (see `parseRingsideLaunch`). Its trades, even none, replace the
 * generic swap parse for transactions where it decodes an instruction.
 */
export const ringsideLaunchParser: ProgramParser = {
  programId: RINGSIDE_LAUNCH_PROGRAM,
  parse(tx) {
    return parseRingsideLaunch(tx, RINGSIDE_LAUNCH_PROGRAM);
  },
};

export const DEFAULT_PARSERS: ProgramParser[] = [ringsideLaunchParser];

/** Helius `type` labels parsed as swaps (some AMMs label legs BUY / SELL). */
export const SWAP_TYPES = new Set(["SWAP", "BUY", "SELL"]);

function touches(ixs: HeliusInstruction[] | undefined, programId: string): boolean {
  if (!Array.isArray(ixs)) return false;
  return ixs.some((ix) => ix?.programId === programId || touches(ix?.innerInstructions, programId));
}

function num(v: unknown): number {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : 0;
}

function rawToUi(raw: { tokenAmount?: string | number; decimals?: number } | undefined): number {
  if (!raw) return 0;
  const dec = Number.isInteger(raw.decimals) && raw.decimals! >= 0 && raw.decimals! <= 18 ? raw.decimals! : 0;
  return num(raw.tokenAmount) / 10 ** dec;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Plain object check without type narrowing (the callers hold typed values). */
const isRec = (v: unknown): boolean => typeof v === "object" && v !== null && !Array.isArray(v);

/** True for a parsed-events item: `{signature, parserStatus, parsed: {...}}` (enhanced transactions have neither key). */
export function isParsedEvent(tx: unknown): tx is HeliusParsedEvent {
  return isObj(tx) && typeof tx.parserStatus === "string" && "parsed" in tx;
}

/** `swap` -> `SWAP`, so the enhanced-transaction `SWAP_TYPES` check applies. */
const upperType = (t: unknown) => (typeof t === "string" && t ? t.toUpperCase() : undefined);

/**
 * Maps a parsed-events item to the enhanced-transaction shape. Returns null for an item whose
 * `parserStatus` is not OK or that has no `parsed` body (Helius reports unparseable signatures
 * this way, not as an HTTP error). Failed transactions keep a `transactionError`, so
 * `parseTransaction` drops them like failed enhanced transactions.
 *
 * Signers: the format has no signer list, but decoded instruction accounts carry `isSigner`.
 * `signers` is the fee payer plus every account flagged `isSigner`, and is set only when at least
 * one instruction was decoded with account flags; otherwise it is left unset and `pickTrader`
 * falls back to its inference.
 */
export function normalizeParsedEvent(ev: HeliusParsedEvent): HeliusEnhancedTransaction | null {
  const p = ev.parsed!;
  if (ev.parserStatus !== "OK" || !isRec(ev.parsed)) return null;
  const ixs: HeliusParsedInstruction[] = Array.isArray(p.instructions) ? p.instructions.filter(isRec) : [];
  const feePayer = isAddress(p.feePayer) ? p.feePayer : undefined;

  const instructions: HeliusInstruction[] = [];
  const byIndex = new Map<number, HeliusInstruction>();
  const toIx = (i: HeliusParsedInstruction): HeliusInstruction => ({ programId: i.programId, accounts: Array.isArray(i.rawAccounts) ? i.rawAccounts : [], data: typeof i.rawData === "string" ? i.rawData : "", innerInstructions: [] });
  for (const i of ixs.filter((x) => x.innerInstructionIndex == null)) {
    const ix = toIx(i);
    instructions.push(ix);
    if (Number.isInteger(i.instructionIndex)) byIndex.set(i.instructionIndex!, ix);
  }
  // Inner instructions are listed flat with a parent `instructionIndex`; an orphan is kept at the top level.
  for (const i of ixs.filter((x) => x.innerInstructionIndex != null)) (byIndex.get(i.instructionIndex as number)?.innerInstructions ?? instructions).push(toIx(i));

  let sawFlags = false;
  const signers = new Set<string>(feePayer ? [feePayer] : []);
  for (const i of ixs) {
    for (const a of Array.isArray(i.decoded?.accounts) ? i.decoded!.accounts! : []) {
      if (!isRec(a) || typeof a.isSigner !== "boolean") continue;
      sawFlags = true;
      if (a.isSigner && isAddress(a.pubkey)) signers.add(a.pubkey);
    }
  }

  // ASSUMPTION: when the transaction-level summary is null, a decoded `swap` instruction summary marks a swap.
  const type = upperType(p.summary?.type) ?? (ixs.some((i) => upperType(i.summary?.type) === "SWAP") ? "SWAP" : undefined);
  // ASSUMPTION: `summary.parsedData.protocol` (documented on the Jupiter swap example) is the venue label; other protocols may omit it.
  const source = upperType(p.summary?.parsedData?.protocol);
  const failed = p.transactionStatus !== "OK" || (p.error !== undefined && p.error !== null);

  return {
    signature: ev.signature,
    slot: p.slot,
    timestamp: p.blockTime ?? undefined,
    fee: p.fee,
    feePayer,
    type,
    source,
    description: p.summary?.description,
    nativeTransfers: Array.isArray(p.nativeTransfers) ? p.nativeTransfers : [],
    tokenTransfers: (Array.isArray(p.tokenTransfers) ? p.tokenTransfers : []).filter(isRec).map((t) => ({
      fromUserAccount: t.fromUserAccount, toUserAccount: t.toUserAccount, fromTokenAccount: t.fromTokenAccount, toTokenAccount: t.toTokenAccount,
      mint: t.mint, tokenStandard: t.tokenStandard, tokenAmount: rawToUi({ tokenAmount: t.rawTokenAmount, decimals: t.decimals }),
    })),
    instructions,
    transactionError: failed ? (p.error ?? p.transactionStatus ?? "failed") : null,
    ...(sawFlags ? { signers: [...signers] } : {}),
  };
}

/** Returns the enhanced-transaction view of a payload item in either format, or null if it is an unusable parsed event. */
export function normalizeTransaction(tx: unknown): HeliusEnhancedTransaction | null {
  if (isParsedEvent(tx)) return normalizeParsedEvent(tx);
  // `signers` only ever comes from the normaliser above; never trust it on an enhanced transaction.
  if (isObj(tx) && "signers" in tx) return { ...(tx as unknown as HeliusEnhancedTransaction), signers: undefined };
  return tx as HeliusEnhancedTransaction;
}

/** Net UI deltas per mint (SOL under SOL_MINT) for the swapping wallet. */
type Deltas = Map<string, number>;
const add = (d: Deltas, mint: string, x: number) => d.set(mint, (d.get(mint) ?? 0) + x);

/** Parse options. */
export interface ParseOptions {
  /**
   * Our own sponsor / relayer / fee wallets (INDEXER_SPONSOR_ADDRESSES).
   * They are never taken as the trader, and SOL transfers to or from them
   * are not stored (they are gas top-ups and fee recovery, not funding).
   */
  sponsors?: ReadonlySet<string>;
}
const NO_SPONSORS: ReadonlySet<string> = new Set();

function swapWallet(s: HeliusSwapEvent, sponsors: ReadonlySet<string>): string | undefined {
  return [s.nativeInput?.account, s.nativeOutput?.account, s.tokenInputs?.[0]?.userAccount, s.tokenOutputs?.[0]?.userAccount].find((a) => isAddress(a) && !sponsors.has(a));
}

function deltasFromSwapEvent(s: HeliusSwapEvent): Deltas {
  const d: Deltas = new Map();
  if (s.nativeInput) add(d, SOL_MINT, -num(s.nativeInput.amount) / LAMPORTS_PER_SOL);
  if (s.nativeOutput) add(d, SOL_MINT, num(s.nativeOutput.amount) / LAMPORTS_PER_SOL);
  for (const l of s.tokenInputs ?? []) if (isAddress(l?.mint)) add(d, l.mint, -rawToUi(l.rawTokenAmount));
  for (const l of s.tokenOutputs ?? []) if (isAddress(l?.mint)) add(d, l.mint, rawToUi(l.rawTokenAmount));
  return d;
}

function deltasFromTransfers(tx: HeliusEnhancedTransaction, wallet: string): Deltas {
  const d: Deltas = new Map();
  // The wallet's own token accounts, from either side of its transfers. SOL
  // moved into or out of them natively is rent or wrapping, not trading:
  // wrapped SOL is counted once, as the token transfer that spends it (a
  // wrap and the spend were both counted before, seen live).
  const own = new Set<string>();
  for (const t of tx.tokenTransfers ?? []) {
    if (!t) continue;
    if (t.toUserAccount === wallet && t.toTokenAccount) own.add(t.toTokenAccount);
    if (t.fromUserAccount === wallet && t.fromTokenAccount) own.add(t.fromTokenAccount);
  }
  for (const t of tx.tokenTransfers ?? []) {
    if (!t || !isAddress(t.mint)) continue;
    const amt = num(t.tokenAmount);
    if (t.toUserAccount === wallet) add(d, t.mint, amt);
    if (t.fromUserAccount === wallet) add(d, t.mint, -amt);
  }
  for (const n of tx.nativeTransfers ?? []) {
    if (!n) continue;
    if ((n.toUserAccount && own.has(n.toUserAccount)) || (n.fromUserAccount && own.has(n.fromUserAccount))) continue;
    const sol = num(n.amount) / LAMPORTS_PER_SOL;
    if (n.toUserAccount === wallet) add(d, SOL_MINT, sol);
    if (n.fromUserAccount === wallet) add(d, SOL_MINT, -sol);
  }
  return d;
}

/**
 * What actually landed in the wallet. Token legs come from the wallet's net
 * balance changes in `accountData` when present: they include Token-2022
 * transfer fees and collapse multi-hop routes, where Helius's swap summary
 * and gross transfers can name an intermediate token or an amount the wallet
 * never received (seen live, 26 Nov 2026). SOL comes from transfers, which
 * leaves out rent for the wallet's own new token accounts.
 */
function walletDeltas(tx: HeliusEnhancedTransaction, wallet: string): Deltas {
  const d = deltasFromTransfers(tx, wallet);
  const changes = (tx.accountData ?? []).flatMap((a) => (a && Array.isArray(a.tokenBalanceChanges) ? a.tokenBalanceChanges : []));
  if (!changes.length) return d;
  for (const m of [...d.keys()]) if (m !== SOL_MINT) d.delete(m);
  for (const c of changes) {
    if (!c || c.userAccount !== wallet || !isAddress(c.mint) || c.mint === SOL_MINT) continue;
    add(d, c.mint, rawToUi(c.rawTokenAmount));
  }
  return d;
}

function tradeFromDeltas(d: Deltas, base: Omit<Trade, "mint" | "side" | "tokenAmount" | "quote" | "quoteAmount">): Trade | null {
  const sol = d.get(SOL_MINT) ?? 0;
  const usdc = d.get(USDC_MINT) ?? 0;
  const others = [...d].filter(([m, x]) => m !== SOL_MINT && m !== USDC_MINT && Math.abs(x) > DUST);
  if (others.length !== 1) return null;
  const [mint, tokenDelta] = others[0];
  let quote: Quote;
  let quoteDelta: number;
  if (Math.abs(sol) > DUST && Math.sign(sol) !== Math.sign(tokenDelta)) [quote, quoteDelta] = ["SOL", sol];
  else if (Math.abs(usdc) > DUST && Math.sign(usdc) !== Math.sign(tokenDelta)) [quote, quoteDelta] = ["USDC", usdc];
  else return null;
  return { ...base, mint, side: tokenDelta > 0 ? "buy" : "sell", tokenAmount: Math.abs(tokenDelta), quote, quoteAmount: Math.abs(quoteDelta) };
}

/**
 * The trader of a transfer-parsed swap: a wallet whose token balance changed
 * and that signed, never a configured sponsor.
 *
 * Enhanced transactions carry no signer list, so signing is inferred:
 *  - a candidate must have a net non-quote token delta that forms a trade
 *    and must show authority over the transaction: it is the fee payer, or
 *    it is the source of a token or SOL transfer (spending needs its
 *    signature; a pool's PDA also "spends", via the program, hence the next);
 *  - the fee payer wins if it qualifies (ordinary, self-paid trades);
 *  - otherwise the candidate listed first in `accountData` wins: it mirrors
 *    the message's account keys, which put all signers before any
 *    non-signer, so a signing user precedes the pool's accounts;
 *  - with no `accountData` only a single candidate is accepted; an
 *    ambiguous transaction yields no trade rather than a wrong trader.
 *
 * Parsed-events transactions that name their signers (`tx.signers`) skip the
 * inference: a candidate must be a listed signer.
 */
export function pickTrader(tx: HeliusEnhancedTransaction, sponsors: ReadonlySet<string> = NO_SPONSORS): string | undefined {
  const tokenDelta = new Map<string, number>();
  const spent = new Set<string>();
  for (const t of tx.tokenTransfers ?? []) {
    if (!t || !isAddress(t.mint) || t.mint === SOL_MINT || t.mint === USDC_MINT) continue;
    const amt = num(t.tokenAmount);
    if (isAddress(t.toUserAccount)) tokenDelta.set(t.toUserAccount, (tokenDelta.get(t.toUserAccount) ?? 0) + amt);
    if (isAddress(t.fromUserAccount)) tokenDelta.set(t.fromUserAccount, (tokenDelta.get(t.fromUserAccount) ?? 0) - amt);
  }
  for (const t of tx.tokenTransfers ?? []) if (t && isAddress(t.fromUserAccount)) spent.add(t.fromUserAccount);
  for (const n of tx.nativeTransfers ?? []) if (n && isAddress(n.fromUserAccount)) spent.add(n.fromUserAccount);
  const feePayer = isAddress(tx.feePayer) ? tx.feePayer : undefined;
  const base = { signature: tx.signature, slot: 0, timestamp: 0, source: "" };
  const signers = Array.isArray(tx.signers) ? new Set(tx.signers) : undefined;
  const candidates: string[] = [];
  for (const [w, d] of tokenDelta) {
    if (sponsors.has(w) || !(Math.abs(d) > DUST)) continue;
    if (signers ? !signers.has(w) : w !== feePayer && !spent.has(w)) continue;
    if (tradeFromDeltas(walletDeltas(tx, w), { ...base, wallet: w })) candidates.push(w);
  }
  if (feePayer && candidates.includes(feePayer)) return feePayer;
  // A fee payer whose own tokens moved is the trader, even when its trade is
  // ambiguous (routed token-to-token, leftovers from a multi-hop): then there
  // is no trade, rather than a guess, which named pool accounts on live
  // routed swaps. Inference is only for fee payers that just paid gas: our
  // sponsor, gasless apps such as FOMO, and trading bots.
  if (!signers && feePayer && !sponsors.has(feePayer) && tokensMoved(tx, feePayer)) return undefined;
  // A third-party gas payer (a trading bot, a gasless app): without a signer
  // list the trading wallet may not have signed at all (a bot vault), and
  // account order cannot tell it from the pool, because lookup-table accounts
  // come last (a live Pump.fun buy put the bonding curve first). Our own
  // sponsored trades are different: the user always signs, as a static
  // signer listed right after the fee payer.
  if (!signers && !(feePayer && sponsors.has(feePayer))) return undefined;
  if (candidates.length <= 1) return candidates[0];
  const order = new Map<string, number>();
  (tx.accountData ?? []).forEach((a, i) => { if (a && isAddress(a.account) && !order.has(a.account)) order.set(a.account, i); });
  let best: string | undefined;
  for (const c of candidates) {
    const i = order.get(c);
    if (i !== undefined && (best === undefined || i < order.get(best)!)) best = c;
  }
  return best;
}

/** Did any non-quote token balance of `wallet` change in this transaction? */
function tokensMoved(tx: HeliusEnhancedTransaction, wallet: string): boolean {
  for (const t of tx.tokenTransfers ?? []) {
    if (t && isAddress(t.mint) && t.mint !== SOL_MINT && t.mint !== USDC_MINT && (t.fromUserAccount === wallet || t.toUserAccount === wallet)) return true;
  }
  for (const a of tx.accountData ?? []) for (const c of (a && a.tokenBalanceChanges) || []) {
    if (c && c.userAccount === wallet && c.mint !== SOL_MINT && c.mint !== USDC_MINT && num(c.rawTokenAmount?.tokenAmount) !== 0) return true;
  }
  return false;
}

/**
 * Does this transaction need its signer list fetched before it can be attributed? True for a swap
 * that yields no trade today, whose fee payer is a third party that only paid gas (not our sponsor,
 * and none of its own tokens moved), when the payload named no signers. A lookup can then show who
 * signed, and `pickTrader` accepts only a listed signer.
 */
export function needsSignerLookup(tx: HeliusEnhancedTransaction, opts: ParseOptions = {}): boolean {
  const sponsors = opts.sponsors ?? NO_SPONSORS;
  if (!isValidTx(tx) || tx.transactionError != null || Array.isArray(tx.signers)) return false;
  if (!(SWAP_TYPES.has(tx.type ?? "") || tx.events?.swap)) return false;
  const fp = tx.feePayer;
  if (!isAddress(fp) || sponsors.has(fp) || tokensMoved(tx, fp)) return false;
  if (parseNormalizedSwap(tx, opts)) return false;
  // Someone other than the fee payer must have moved a token, or there is nothing to attribute.
  return (tx.tokenTransfers ?? []).some((t) => t && isAddress(t.mint) && t.mint !== SOL_MINT && t.mint !== USDC_MINT && (isAddress(t.toUserAccount) || isAddress(t.fromUserAccount)));
}

/** Pump.fun bonding-curve program. */
export const PUMP_FUN_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
/**
 * Helius `type` labels of a token-creation transaction. ASSUMPTION: Helius's published type list
 * (webhooks/transaction-types) names only `TOKEN_MINT` for token creation and has no Pump.fun
 * entry; `CREATE` with `source: PUMP_FUN` is what Helius tags Pump.fun creations with in practice
 * but is not documented. Both are accepted, and only with source PUMP_FUN.
 */
export const CREATE_TYPES = new Set(["CREATE", "TOKEN_MINT"]);

/**
 * Infers a Pump.fun launch from its creation transaction.
 * ASSUMPTIONS: (1) the creator is the signing fee payer: when the payload lists signers it must be
 * one, and a sponsor is never the creator (the first non-sponsor signer is used instead); a
 * third-party gas payer on a creation would be named wrongly. (2) The new mint is the one non-quote
 * mint that moves in the transaction (the creator's initial buy), else the first account of the
 * Pump.fun instruction (the `create` instruction lists the mint first).
 */
export function inferPumpLaunch(tx: HeliusEnhancedTransaction, sponsors: ReadonlySet<string> = NO_SPONSORS): Launch | null {
  if (!CREATE_TYPES.has((tx.type ?? "").toUpperCase()) || (tx.source ?? "").toUpperCase() !== "PUMP_FUN") return null;
  const fp = isAddress(tx.feePayer) ? tx.feePayer : undefined;
  const creator = Array.isArray(tx.signers) ? tx.signers.find((a) => isAddress(a) && !sponsors.has(a)) : fp && !sponsors.has(fp) ? fp : undefined;
  if (!creator) return null;
  const mints = new Set<string>();
  for (const t of tx.tokenTransfers ?? []) if (t && isAddress(t.mint) && t.mint !== SOL_MINT && t.mint !== USDC_MINT) mints.add(t.mint);
  let mint = mints.size === 1 ? [...mints][0] : undefined;
  if (!mint && mints.size === 0) {
    const ix = (tx.instructions ?? []).find((i) => i?.programId === PUMP_FUN_PROGRAM);
    if (isAddress(ix?.accounts?.[0])) mint = ix!.accounts![0];
  }
  if (!mint || mint === creator) return null;
  return { mint, creator, slot: tx.slot!, timestamp: tx.timestamp!, signature: tx.signature };
}

/** Parses one swap into at most one trade (or null). Exposed for tests. */
export function parseSwap(input: HeliusEnhancedTransaction | HeliusParsedEvent, opts: ParseOptions = {}): Trade | null {
  const tx = normalizeTransaction(input);
  return tx ? parseNormalizedSwap(tx, opts) : null;
}

function parseNormalizedSwap(tx: HeliusEnhancedTransaction, opts: ParseOptions): Trade | null {
  const sponsors = opts.sponsors ?? NO_SPONSORS;
  const base = { signature: tx.signature, slot: tx.slot!, timestamp: tx.timestamp!, source: typeof tx.source === "string" && tx.source ? tx.source.slice(0, 64) : "UNKNOWN" };
  const ev = tx.events?.swap;
  if (ev && typeof ev === "object") {
    // The summary only picks the wallet, and only one that signed: the fee
    // payer or a listed signer. It once named a pool account (seen live).
    const wallet = swapWallet(ev, sponsors);
    const signed = wallet && (wallet === tx.feePayer || (Array.isArray(tx.signers) && tx.signers.includes(wallet)));
    if (wallet && signed) {
      const hasNet = (tx.accountData ?? []).length > 0;
      const t = tradeFromDeltas(hasNet ? walletDeltas(tx, wallet) : deltasFromSwapEvent(ev), { ...base, wallet });
      if (t) return t;
    }
  }
  const wallet = pickTrader(tx, sponsors);
  if (!wallet) return null;
  return tradeFromDeltas(walletDeltas(tx, wallet), { ...base, wallet });
}

/** Rejects anything without a valid signature, slot and timestamp. */
export function isValidTx(tx: unknown): tx is HeliusEnhancedTransaction {
  if (!tx || typeof tx !== "object") return false;
  const t = tx as HeliusEnhancedTransaction;
  return isSignature(t.signature) && Number.isSafeInteger(t.slot) && t.slot! >= 0 && Number.isSafeInteger(t.timestamp) && t.timestamp! > 0;
}

/**
 * Parses one transaction in either payload format. Failed transactions return null. SOL
 * transfers are kept only from transactions that are not trades, so swap
 * legs to pools are not mistaken for wallet funding; transfers touching a
 * configured sponsor are dropped (gas top-ups and fee recovery).
 */
export function parseTransaction(input: HeliusEnhancedTransaction | HeliusParsedEvent, parsers: ProgramParser[] = DEFAULT_PARSERS, opts: ParseOptions = {}): ParsedTx | null {
  return parseNormalizedTransaction(normalizeTransaction(input), parsers, opts);
}

/**
 * As `parseTransaction`, for a transaction already normalised (so a `signers` list set on it, by the
 * parsed-events normaliser or the background signer lookup, is kept).
 */
export function parseNormalizedTransaction(tx: HeliusEnhancedTransaction | null, parsers: ProgramParser[] = DEFAULT_PARSERS, opts: ParseOptions = {}): ParsedTx | null {
  const sponsors = opts.sponsors ?? NO_SPONSORS;
  if (!isValidTx(tx)) return null;
  if (tx.transactionError != null) return null;
  const out: ParsedTx = { signature: tx.signature, slot: tx.slot!, timestamp: tx.timestamp!, trades: [], transfers: [], launches: [] };

  let programTrades: Trade[] | undefined;
  for (const p of parsers) {
    if (!touches(tx.instructions, p.programId)) continue;
    const r = p.parse(tx);
    if (!r) continue;
    for (const l of r.launches ?? []) if (isAddress(l.mint) && isAddress(l.creator)) out.launches.push(l);
    for (const g of r.graduations ?? []) if (isAddress(g.mint) && isAddress(g.pool)) (out.graduations ??= []).push(g);
    for (const c of r.curves ?? []) if (isAddress(c.curve) && isAddress(c.mint)) (out.curves ??= []).push(c);
    for (const c of r.emptyClaims ?? []) if (isAddress(c.wallet) && isAddress(c.curve)) (out.emptyClaims ??= []).push(c);
    if (r.trades) {
      programTrades ??= [];
      for (const t of r.trades) programTrades.push(t);
    }
  }
  if (out.launches.length === 0) {
    const l = inferPumpLaunch(tx, sponsors);
    if (l) out.launches.push(l);
  }
  if (programTrades) out.trades = programTrades;
  else if (SWAP_TYPES.has(tx.type ?? "") || tx.events?.swap) {
    const t = parseNormalizedSwap(tx, opts);
    if (t) out.trades.push(t);
  }

  if (out.trades.length === 0) {
    for (const n of tx.nativeTransfers ?? []) {
      if (!n || !isAddress(n.fromUserAccount) || !isAddress(n.toUserAccount) || n.fromUserAccount === n.toUserAccount) continue;
      if (sponsors.has(n.fromUserAccount) || sponsors.has(n.toUserAccount)) continue;
      const lamports = num(n.amount);
      if (lamports > 0) out.transfers.push({ signature: tx.signature, from: n.fromUserAccount, to: n.toUserAccount, lamports, slot: out.slot, timestamp: out.timestamp } satisfies SolTransfer);
    }
  }
  return out;
}
