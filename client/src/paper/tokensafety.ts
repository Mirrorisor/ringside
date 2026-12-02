/**
 * TOKEN SAFETY (docs/token-safety.md): the checks that keep honeypots and scam tokens off the paper platform. Pure and dependency-free (apart from base58), so the
 * same functions serve admission (external.ts `checkStatic`, `inspect`), the periodic re-check of listed pools, and the tests.
 *
 *   mint account         authorities and Token-2022 extensions, decoded from the base mint account the pool read already fetches (no extra source)
 *   holder concentration the largest token accounts, owners resolved so pool vaults, program accounts and burn addresses are not counted as holders
 *
 * The GeckoTerminal-based checks (unique makers, buyer/seller imbalance, impersonators) live in poolpick.ts `listingProblem` next to the other listing rules.
 * Every threshold is a PAPER_* setting (setup.ts); `0` switches a check off. Fail-closed vs fail-open: see docs/token-safety.md.
 */
import { b58 } from "./prices.js";

export interface SafetyRules {
  /** A mint with a freeze authority can freeze any holder's account (the cleanest honeypot). 1 = refuse. */ blockFreeze: number;
  /** A mint with a mint authority can inflate the supply at will. 1 = refuse. */ blockMintAuthority: number;
  /** Token-2022: permanent delegate, a transfer hook with a program, non-transferable, default-frozen accounts, pausable. 1 = refuse. */ blockDangerousExtensions: number;
  /** Token-2022 transfer fee above this many bps (the larger of the current and the scheduled one) is a sell tax. 0 = off. */ maxTransferFeeBps: number;
  /** One real wallet holding more than this percent of the supply (pool vaults, programs and burn addresses excluded). 0 = off. */ maxTopHolderPct: number;
  /** The ten largest real wallets together holding more than this percent. 0 = off. */ maxTop10Pct: number;
  /** How often the mint of every listed pool is read again (ms); a pool that turns unsafe on two reads in a row is delisted. 0 = never. */ recheckMs: number;
}
export const SAFETY_RULES: SafetyRules = { blockFreeze: 1, blockMintAuthority: 1, blockDangerousExtensions: 1, maxTransferFeeBps: 100, maxTopHolderPct: 30, maxTop10Pct: 80, recheckMs: 10 * 60_000 };

export const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export interface MintSafety {
  program: "spl-token" | "token-2022";
  mintAuthority: string | null; freezeAuthority: string | null; supply: bigint;
  /** Token-2022 extensions (all absent / false on the original token program). */
  permanentDelegate: string | null; transferHookProgram: string | null; nonTransferable: boolean; defaultFrozen: boolean; pausable: boolean;
  /** The larger of the transfer fee in force and the one scheduled next, in bps. */ transferFeeBps: number;
}
const isZero = (d: Uint8Array) => d.every((b) => b === 0);
const key = (d: Uint8Array): string | null => (d.length === 32 && !isZero(d) ? b58(d.slice()) : null);

/** Token-2022 extension type ids (spl-token-2022 interface, `ExtensionType`, counted from Uninitialized = 0). */
export const EXT = { TransferFeeConfig: 1, MintCloseAuthority: 3, DefaultAccountState: 6, NonTransferable: 9, PermanentDelegate: 12, TransferHook: 14, Pausable: 26 } as const;

/**
 * Decodes a base mint account: the classic layout (mint authority COption @0, supply @36, decimals @44, freeze authority COption @46) and, for the Token-2022
 * program, the TLV extensions after the 165-byte padding (account type byte @165 = 1 for a mint). Throws on a malformed account (the caller refuses the pool).
 */
export function decodeMintSafety(d: Uint8Array, owner: string): MintSafety {
  if (d.length < 82 || d[45] !== 1) throw new Error("mint account is not initialised");
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const coption = (tagAt: number, keyAt: number): string | null => {
    const tag = v.getUint32(tagAt, true);
    if (tag > 1) throw new Error("malformed mint authority option");
    return tag === 1 ? key(d.subarray(keyAt, keyAt + 32)) : null;
  };
  const out: MintSafety = {
    program: owner === TOKEN_2022 ? "token-2022" : "spl-token", mintAuthority: coption(0, 4), freezeAuthority: coption(46, 50), supply: v.getBigUint64(36, true),
    permanentDelegate: null, transferHookProgram: null, nonTransferable: false, defaultFrozen: false, pausable: false, transferFeeBps: 0,
  };
  if (owner !== TOKEN_2022 || d.length <= 82) return out;
  if (d.length < 166 || d[165] !== 1) throw new Error("Token-2022 mint without a valid extension header");
  let o = 166;
  while (o + 4 <= d.length) {
    const type = v.getUint16(o, true), len = v.getUint16(o + 2, true), at = o + 4;
    if (type === 0 && len === 0) break; // uninitialised padding: no more extensions
    if (at + len > d.length) throw new Error("truncated Token-2022 extension");
    const e = d.subarray(at, at + len);
    if (type === EXT.PermanentDelegate && len >= 32) out.permanentDelegate = key(e.subarray(0, 32));
    else if (type === EXT.TransferHook && len >= 64) out.transferHookProgram = key(e.subarray(32, 64));
    else if (type === EXT.NonTransferable) out.nonTransferable = true;
    else if (type === EXT.DefaultAccountState && len >= 1) out.defaultFrozen = e[0] === 2;
    else if (type === EXT.Pausable) out.pausable = true; // the authority can stop every transfer
    else if (type === EXT.TransferFeeConfig && len >= 108) { const ev = new DataView(e.buffer, e.byteOffset, e.byteLength); out.transferFeeBps = Math.max(ev.getUint16(88, true), ev.getUint16(106, true)); } // older @72, newer @90: bps at +16
    o = at + len;
  }
  return out;
}

/** Why a mint must not be listed (null: it may be). The text begins with what is wrong. */
export function mintProblem(m: MintSafety, r: SafetyRules): string | null {
  if (r.blockFreeze > 0 && m.freezeAuthority) return "freeze authority is set: the creator can freeze any holder's tokens so they cannot sell";
  if (r.blockMintAuthority > 0 && m.mintAuthority) return "mint authority is set: the creator can mint unlimited new supply";
  if (r.blockDangerousExtensions > 0) {
    if (m.permanentDelegate) return "Token-2022 permanent delegate: a third party can move or burn any holder's tokens";
    if (m.transferHookProgram) return "Token-2022 transfer hook: a program runs on every transfer and can block selling";
    if (m.nonTransferable) return "Token-2022 non-transferable: the token can never be sold";
    if (m.defaultFrozen) return "Token-2022 default-frozen accounts: new holders start frozen until the authority unfreezes them";
    if (m.pausable) return "Token-2022 pausable: the authority can stop all transfers";
  }
  if (r.maxTransferFeeBps > 0 && m.transferFeeBps > r.maxTransferFeeBps) return `Token-2022 transfer fee of ${(m.transferFeeBps / 100).toFixed(2)}% (max ${(r.maxTransferFeeBps / 100).toFixed(2)}%): a sell tax`;
  return null;
}

/** What a holder scan found: shares in percent of the supply, real wallets only. */
export interface HolderScan { topPct: number; top10Pct: number; wallets: number }
export function holderProblem(h: HolderScan, r: SafetyRules): string | null {
  if (r.maxTopHolderPct > 0 && h.topPct > r.maxTopHolderPct) return `one wallet holds ${h.topPct.toFixed(1)}% of the supply (max ${r.maxTopHolderPct}%)`;
  if (r.maxTop10Pct > 0 && h.top10Pct > r.maxTop10Pct) return `the top 10 wallets hold ${h.top10Pct.toFixed(1)}% of the supply (max ${r.maxTop10Pct}%)`;
  return null;
}
export const SYSTEM_PROGRAM = "11111111111111111111111111111111";
/** Burn / incinerator owners: tokens there are gone, not held. */
export const BURN_OWNERS = new Set(["1nc1nerator11111111111111111111111111111111", SYSTEM_PROGRAM]);
/**
 * Concentration from the largest token accounts (`accounts`: balance and OWNER wallet, largest first) of a mint with `supply`. `isWallet(owner)` says whether the owner
 * is a real wallet (a system-owned account): pool vaults and bonding curves belong to program-derived addresses, so they are not holders. Accounts in `exclude` are skipped.
 */
export function scanHolders(accounts: { address: string; amount: bigint; owner: string }[], supply: bigint, isWallet: (owner: string) => boolean, exclude: Set<string>): HolderScan | null {
  if (supply <= 0n) return null;
  const real = accounts.filter((a) => !exclude.has(a.address) && !BURN_OWNERS.has(a.owner) && isWallet(a.owner)).sort((a, b) => (a.amount > b.amount ? -1 : a.amount < b.amount ? 1 : 0));
  const pct = (x: bigint) => Number((x * 100_000n) / supply) / 1000;
  const top10 = real.slice(0, 10).reduce((s, a) => s + a.amount, 0n);
  return { topPct: real.length ? pct(real[0].amount) : 0, top10Pct: pct(top10), wallets: real.length };
}
