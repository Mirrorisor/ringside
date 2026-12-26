/**
 * Mandate vaults client SDK (docs/vaults.md, V PR6): addresses, instruction builders and account readers for
 * `ringside_vaults` (V PR2), the share maths the program uses, and the vault proving secret.
 *
 * Written without the anchor client so it runs in the page and in node with no IDL file: instruction data is
 * the anchor discriminator (first 8 bytes of SHA-256("global:<name>")) and borsh, laid out exactly as the
 * program's structs. Every builder is checked against the program's own layout in the tests.
 *
 * Not here yet: the vault authority as a position owner in ringside_zk_perps (needs V PR1 and V PR3, which
 * change the programs, after the outside audit), and wrapping the master secret to trader keys and the
 * guardian (V PR9 and V PR10).
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { PublicKey, SystemProgram, TransactionInstruction, type AccountMeta, type Connection } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { FIELD_P, bytesToBigBE } from "../zk/field.js";
import { positionSecret } from "../zk/keys.js";

export const VAULTS_PROGRAM_ID = new PublicKey("FwsZUsZt6vTCPVwj8bYFCkfEpYjTP5mWjAq86GAi5A3J");
export const MAX_MARKETS = 8;
export const VIRTUAL_SHARES = 1_000n;
export const VIRTUAL_ASSETS = 1n;
export const BPS = 10_000n;
export const MANAGER_STAKE_BPS = 500n;
export const MIN_MANAGER_STAKE = 100_000_000n;
/** The shares the minimum stake buys at creation; others deposit only while the manager holds at least these. */
export const MIN_MANAGER_SHARES = MIN_MANAGER_STAKE * VIRTUAL_SHARES;
/** How far below the quoted shares a deposit may land, in basis points. */
export const DEFAULT_SLIPPAGE_BPS = 50;
export const LIMITS = {
  maxTierIndex: 2, maxPositions: 32, minDrawdownBps: 100, maxDrawdownBps: 5_000, minEpochSecs: 3_600, maxEpochSecs: 30 * 86_400,
  maxMgmtFeeBps: 200, maxPerfFeeBps: 2_000,
} as const;

const enc = new TextEncoder();
// A number that does not fit its field is refused: cut or wrapped, it would be a different instruction.
const uint = (v: number, bytes: number) => {
  if (!Number.isInteger(v) || v < 0 || v >= 256 ** bytes) throw new RangeError(`${v} is out of range for u${bytes * 8}`);
  return v;
};
const wide = (v: bigint, min: bigint, max: bigint, type: string) => {
  if (typeof v !== "bigint" || v < min || v > max) throw new RangeError(`${v} is out of range for ${type}`);
  return v;
};
const u64le = (n: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, wide(n, 0n, (1n << 64n) - 1n, "u64"), true); return b; };

export interface Mandate {
  /** Allowed markets, at most 8. Unused slots are filled with the default key on encode. */
  markets: PublicKey[];
  maxTierIndex: number;
  maxPositions: number;
  maxPositionsPerMarket: number;
  maxLevBps: number;
  maxNotional: bigint;
  /** Bit 0 long, bit 1 short. */
  allowedSides: number;
  maxDrawdownBps: number;
  dailyLossBps: number;
  /** 65535 = off. */
  maxDailyReopens: number;
  maxHoldSecs: bigint;
  minHoldSecs: bigint;
  maxMarketShareBps: number;
  epochSecs: bigint;
}
export interface FeeTerms { mgmtFeeBpsPerYear: number; perfFeeBps: number }
export type VaultStatus = "Active" | "Settling" | "WindingDown";
export interface VaultAccount {
  manager: PublicKey; vaultId: bigint; usdcMint: PublicKey; usdc: PublicKey; mandate: Mandate; fees: FeeTerms;
  totalShares: bigint; managerShares: bigint; openPositions: number; hwmPerShareQ64: bigint; day: bigint; dayStartPriceQ64: bigint;
  dayReopens: number; epoch: number; epochStartTs: bigint; status: VaultStatus; createdTs: bigint; bump: number; authorityBump: number; usdcBump: number; version: number; depositsClosed: boolean;
}
export interface ConfigAccount { authority: PublicKey; usdcMint: PublicKey; paused: boolean; bump: number; version: number }
export interface DepositorAccount {
  vault: PublicKey; wallet: PublicKey; shares: bigint; hwmPerShareQ64: bigint; pendingDeposit: bigint; pendingWithdrawShares: bigint; bump: number; version: number;
}

// ---------- Addresses ----------

const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
export const configAddress = (programId = VAULTS_PROGRAM_ID) => PublicKey.findProgramAddressSync([enc.encode("config")], programId)[0];
export const pendingAuthorityAddress = (programId = VAULTS_PROGRAM_ID) => PublicKey.findProgramAddressSync([enc.encode("pending_authority")], programId)[0];
export const vaultAddress = (manager: PublicKey, vaultId: bigint, programId = VAULTS_PROGRAM_ID) =>
  PublicKey.findProgramAddressSync([enc.encode("vault"), manager.toBytes(), u64le(vaultId)], programId)[0];
export const vaultAuthority = (vault: PublicKey, programId = VAULTS_PROGRAM_ID) =>
  PublicKey.findProgramAddressSync([enc.encode("vault_auth"), vault.toBytes()], programId)[0];
export const vaultUsdc = (vault: PublicKey, programId = VAULTS_PROGRAM_ID) =>
  PublicKey.findProgramAddressSync([enc.encode("vault_usdc"), vault.toBytes()], programId)[0];
export const depositorAddress = (vault: PublicKey, wallet: PublicKey, programId = VAULTS_PROGRAM_ID) =>
  PublicKey.findProgramAddressSync([enc.encode("vdep"), vault.toBytes(), wallet.toBytes()], programId)[0];

// ---------- Borsh ----------

class W {
  private parts: number[] = [];
  u8(v: number) { this.parts.push(uint(v, 1)); return this; }
  u16(v: number) { uint(v, 2); this.parts.push(v & 0xff, v >> 8); return this; }
  u32(v: number) { uint(v, 4); for (let i = 0; i < 4; i++) this.parts.push((v >>> (8 * i)) & 0xff); return this; }
  u64(v: bigint) { this.parts.push(...u64le(v)); return this; }
  i64(v: bigint) { return this.u64(BigInt.asUintN(64, wide(v, -(1n << 63n), (1n << 63n) - 1n, "i64"))); }
  u128(v: bigint) { wide(v, 0n, (1n << 128n) - 1n, "u128"); return this.u64(BigInt.asUintN(64, v)).u64(v >> 64n); }
  key(k: PublicKey) { this.parts.push(...k.toBytes()); return this; }
  bytes() { return Uint8Array.from(this.parts); }
}
class R {
  private o = 0;
  private v: DataView;
  constructor(private b: Uint8Array) { this.v = new DataView(b.buffer, b.byteOffset, b.byteLength); }
  u8() { return this.b[this.o++]; }
  u16() { const x = this.v.getUint16(this.o, true); this.o += 2; return x; }
  u32() { const x = this.v.getUint32(this.o, true); this.o += 4; return x; }
  u64() { const x = this.v.getBigUint64(this.o, true); this.o += 8; return x; }
  i64() { const x = this.v.getBigInt64(this.o, true); this.o += 8; return x; }
  u128() { const lo = this.u64(); return (this.u64() << 64n) | lo; }
  key() { const k = new PublicKey(this.b.subarray(this.o, this.o + 32)); this.o += 32; return k; }
  skip(n: number) { this.o += n; }
}

export const discriminator = (namespace: "global" | "account", name: string) => sha256(enc.encode(`${namespace}:${name}`)).subarray(0, 8);

function writeMandate(w: W, m: Mandate) {
  if (m.markets.length > MAX_MARKETS) throw new Error(`a mandate lists at most ${MAX_MARKETS} markets`);
  for (let i = 0; i < MAX_MARKETS; i++) w.key(m.markets[i] ?? PublicKey.default);
  w.u8(m.maxTierIndex).u8(m.maxPositions).u8(m.maxPositionsPerMarket).u32(m.maxLevBps).u64(m.maxNotional).u8(m.allowedSides)
    .u16(m.maxDrawdownBps).u16(m.dailyLossBps).u16(m.maxDailyReopens).i64(m.maxHoldSecs).i64(m.minHoldSecs).u16(m.maxMarketShareBps).i64(m.epochSecs);
}
function readMandate(r: R): Mandate {
  const markets: PublicKey[] = [];
  for (let i = 0; i < MAX_MARKETS; i++) { const k = r.key(); if (!k.equals(PublicKey.default)) markets.push(k); }
  return {
    markets, maxTierIndex: r.u8(), maxPositions: r.u8(), maxPositionsPerMarket: r.u8(), maxLevBps: r.u32(), maxNotional: r.u64(),
    allowedSides: r.u8(), maxDrawdownBps: r.u16(), dailyLossBps: r.u16(), maxDailyReopens: r.u16(), maxHoldSecs: r.i64(), minHoldSecs: r.i64(),
    maxMarketShareBps: r.u16(), epochSecs: r.i64(),
  };
}
const writeFees = (w: W, f: FeeTerms) => w.u16(f.mgmtFeeBpsPerYear).u16(f.perfFeeBps);

// ---------- Checks the program makes, for previews ----------

/** The program's `Mandate::validate` (state.rs), so a page can refuse a bad mandate before sending. Returns the first problem. */
export function mandateProblem(m: Mandate): string | undefined {
  const n = m.markets.length;
  if (n === 0 || n > MAX_MARKETS) return "list one to eight markets";
  if (new Set(m.markets.map((k) => k.toBase58())).size !== n) return "a market is listed twice";
  if (m.maxTierIndex > LIMITS.maxTierIndex) return "tier out of range";
  if (m.maxPositions === 0 || m.maxPositions > LIMITS.maxPositions) return "positions out of range";
  if (m.maxPositionsPerMarket === 0 || m.maxPositionsPerMarket > m.maxPositions) return "positions per market out of range";
  if (m.maxLevBps < 10_000) return "leverage below 1x";
  if (m.maxNotional === 0n) return "notional must be above zero";
  if (m.allowedSides === 0 || m.allowedSides > 3) return "allow long, short or both";
  if (m.maxDrawdownBps < LIMITS.minDrawdownBps || m.maxDrawdownBps > LIMITS.maxDrawdownBps) return "drawdown out of range";
  if (m.dailyLossBps > m.maxDrawdownBps) return "daily loss above the drawdown budget";
  if (m.maxHoldSecs < 0n || m.minHoldSecs < 0n || (m.maxHoldSecs !== 0n && m.minHoldSecs >= m.maxHoldSecs) || m.minHoldSecs >= m.epochSecs) return "holding times out of range";
  if (m.maxMarketShareBps === 0 || BigInt(m.maxMarketShareBps) > BPS) return "market share out of range";
  if (m.epochSecs < BigInt(LIMITS.minEpochSecs) || m.epochSecs > BigInt(LIMITS.maxEpochSecs)) return "epoch out of range";
  return undefined;
}
/** The program's `Mandate::is_tightened_by`: true when `next` is this mandate or tighter in every field, with the same epoch. */
export function isTightenedBy(cur: Mandate, next: Mandate): boolean {
  const has = (k: PublicKey) => cur.markets.some((x) => x.equals(k));
  const offOk = (a: number | bigint, b: number | bigint) => (a == 0 ? true : b == 0 ? false : b <= a);
  return next.markets.every(has) && next.maxTierIndex <= cur.maxTierIndex && next.maxPositions <= cur.maxPositions
    && next.maxPositionsPerMarket <= cur.maxPositionsPerMarket && next.maxLevBps <= cur.maxLevBps && next.maxNotional <= cur.maxNotional
    && (next.allowedSides & ~cur.allowedSides) === 0 && next.maxDrawdownBps <= cur.maxDrawdownBps && offOk(cur.dailyLossBps, next.dailyLossBps)
    && next.maxDailyReopens <= cur.maxDailyReopens && offOk(cur.maxHoldSecs, next.maxHoldSecs) && next.minHoldSecs >= cur.minHoldSecs
    && next.maxMarketShareBps <= cur.maxMarketShareBps && next.epochSecs === cur.epochSecs;
}
export const feesProblem = (f: FeeTerms) =>
  f.mgmtFeeBpsPerYear > LIMITS.maxMgmtFeeBps ? "management fee above 2% a year" : f.perfFeeBps > LIMITS.maxPerfFeeBps ? "performance fee above 20%" : undefined;

/** Shares minted for `amount` micro-USDC (rounds down, as `shares_for`). */
export const sharesFor = (totalShares: bigint, assets: bigint, amount: bigint) => (amount * (totalShares + VIRTUAL_SHARES)) / (assets + VIRTUAL_ASSETS);
/** Micro-USDC paid for `shares` (rounds down, as `assets_for`). */
export const assetsFor = (totalShares: bigint, assets: bigint, shares: bigint) => (shares * (assets + VIRTUAL_ASSETS)) / (totalShares + VIRTUAL_SHARES);
export const pricePerShareQ64 = (totalShares: bigint, assets: bigint) => ((assets + VIRTUAL_ASSETS) << 64n) / (totalShares + VIRTUAL_SHARES);
/** Either nobody else is in, or the manager keeps at least 5% of all shares (`stake_rule_holds`). */
export const stakeRuleHolds = (totalShares: bigint, managerShares: bigint) => totalShares === managerShares || managerShares * BPS >= totalShares * MANAGER_STAKE_BPS;

// ---------- Instructions ----------

const ix = (name: string, keys: AccountMeta[], args: Uint8Array, programId: PublicKey) =>
  new TransactionInstruction({ programId, keys, data: Buffer.concat([discriminator("global", name), args]) });
const m = (pubkey: PublicKey, isSigner = false, isWritable = false): AccountMeta => ({ pubkey, isSigner, isWritable });

export function createVaultIx(p: { manager: PublicKey; vaultId: bigint; usdcMint: PublicKey; managerUsdc: PublicKey; mandate: Mandate; fees: FeeTerms; stake: bigint; programId?: PublicKey }) {
  const pid = p.programId ?? VAULTS_PROGRAM_ID;
  const problem = mandateProblem(p.mandate) ?? feesProblem(p.fees) ?? (p.stake < MIN_MANAGER_STAKE ? "stake below 100 USDC" : undefined);
  if (problem) throw new Error(problem);
  const vault = vaultAddress(p.manager, p.vaultId, pid);
  const w = new W().u64(p.vaultId);
  writeMandate(w, p.mandate);
  writeFees(w, p.fees);
  w.u64(p.stake);
  return ix("create_vault", [
    m(p.manager, true, true), m(vault, false, true), m(vaultAuthority(vault, pid)), m(p.usdcMint), m(vaultUsdc(vault, pid), false, true),
    m(depositorAddress(vault, p.manager, pid), false, true), m(p.managerUsdc, false, true), m(TOKEN_PROGRAM_ID), m(SystemProgram.programId), m(configAddress(pid)),
  ], w.bytes(), pid);
}

/** `minShares`: the program refuses the deposit if it would mint fewer. Take it from `depositFromChain` or `quoteDeposit`. */
export function depositIx(p: { wallet: PublicKey; vault: PublicKey; walletUsdc: PublicKey; amount: bigint; minShares: bigint; programId?: PublicKey }) {
  if (p.amount <= 0n) throw new Error("amount must be above zero");
  if (!(p.minShares > 0n)) throw new Error("minimum shares must be above zero");
  const pid = p.programId ?? VAULTS_PROGRAM_ID;
  return ix("deposit", [
    m(p.wallet, true, true), m(p.vault, false, true), m(vaultUsdc(p.vault, pid), false, true), m(depositorAddress(p.vault, p.wallet, pid), false, true),
    m(p.walletUsdc, false, true), m(TOKEN_PROGRAM_ID), m(SystemProgram.programId), m(configAddress(pid)),
  ], new W().u64(p.amount).u64(p.minShares).bytes(), pid);
}

/**
 * The shares a deposit would mint now, and the fewest to accept. Refuses a deposit whose shares would be worth less
 * than the amount, by more than the tolerance, as soon as they were minted (rounding against a very high price).
 */
export function quoteDeposit(p: { totalShares: bigint; assets: bigint; amount: bigint; toleranceBps?: number }) {
  const tol = p.toleranceBps ?? DEFAULT_SLIPPAGE_BPS;
  if (!Number.isInteger(tol) || tol < 0 || tol >= Number(BPS)) throw new Error("tolerance out of range");
  const keep = BPS - BigInt(tol);
  const shares = sharesFor(p.totalShares, p.assets, p.amount);
  if (shares === 0n) throw new Error("this deposit would mint no share");
  // One micro-USDC of slack: paying out rounds down.
  const worth = assetsFor(p.totalShares + shares, p.assets + p.amount, shares) + 1n;
  if (worth * BPS < p.amount * keep) throw new Error("rounding would take too much of this deposit at this share price");
  return { shares, minShares: (shares * keep + BPS - 1n) / BPS };
}

/** Reads the vault and its USDC now and builds a deposit with the minimum shares from that read. */
export async function depositFromChain(
  connection: Pick<Connection, "getMultipleAccountsInfo">,
  p: { wallet: PublicKey; vault: PublicKey; walletUsdc: PublicKey; amount: bigint; toleranceBps?: number; programId?: PublicKey },
) {
  const pid = p.programId ?? VAULTS_PROGRAM_ID;
  const [vaultInfo, usdcInfo] = await connection.getMultipleAccountsInfo([p.vault, vaultUsdc(p.vault, pid)], "confirmed");
  if (!vaultInfo?.owner.equals(pid) || !usdcInfo) throw new Error("no vault at this address");
  const { totalShares } = decodeVault(vaultInfo.data);
  const assets = new DataView(usdcInfo.data.buffer, usdcInfo.data.byteOffset).getBigUint64(64, true);
  const quote = quoteDeposit({ totalShares, assets, amount: p.amount, toleranceBps: p.toleranceBps });
  return { ...quote, instruction: depositIx({ wallet: p.wallet, vault: p.vault, walletUsdc: p.walletUsdc, amount: p.amount, minShares: quote.minShares, programId: pid }) };
}

/** `walletUsdc` must belong to `wallet`: the program refuses a payout to anyone else's account. */
export function withdrawIx(p: { wallet: PublicKey; vault: PublicKey; walletUsdc: PublicKey; shares: bigint; programId?: PublicKey }) {
  if (p.shares <= 0n) throw new Error("shares must be above zero");
  const pid = p.programId ?? VAULTS_PROGRAM_ID;
  return ix("withdraw", [
    m(p.wallet, true), m(p.vault, false, true), m(vaultAuthority(p.vault, pid)), m(vaultUsdc(p.vault, pid), false, true),
    m(depositorAddress(p.vault, p.wallet, pid), false, true), m(p.walletUsdc, false, true), m(TOKEN_PROGRAM_ID),
  ], new W().u64(p.shares).bytes(), pid);
}

export function tightenMandateIx(p: { manager: PublicKey; vault: PublicKey; next: Mandate; current?: Mandate; programId?: PublicKey }) {
  const problem = mandateProblem(p.next) ?? (p.current && !isTightenedBy(p.current, p.next) ? "a mandate can only be tightened" : undefined);
  if (problem) throw new Error(problem);
  const w = new W();
  writeMandate(w, p.next);
  return ix("tighten_mandate", [m(p.manager, true), m(p.vault, false, true)], w.bytes(), p.programId ?? VAULTS_PROGRAM_ID);
}

export function setDepositsClosedIx(p: { manager: PublicKey; vault: PublicKey; closed: boolean; programId?: PublicKey }) {
  return ix("set_deposits_closed", [m(p.manager, true), m(p.vault, false, true)], new W().u8(p.closed ? 1 : 0).bytes(), p.programId ?? VAULTS_PROGRAM_ID);
}

export function lowerFeesIx(p: { manager: PublicKey; vault: PublicKey; next: FeeTerms; programId?: PublicKey }) {
  const problem = feesProblem(p.next);
  if (problem) throw new Error(problem);
  const w = new W();
  writeFees(w, p.next);
  return ix("lower_fees", [m(p.manager, true), m(p.vault, false, true)], w.bytes(), p.programId ?? VAULTS_PROGRAM_ID);
}

// ---------- Config: the upgrade authority creates it; its authority pauses and hands over in two steps ----------

export function initializeConfigIx(p: { authority: PublicKey; usdcMint: PublicKey; programId?: PublicKey }) {
  const pid = p.programId ?? VAULTS_PROGRAM_ID;
  const programData = PublicKey.findProgramAddressSync([pid.toBytes()], LOADER)[0];
  return ix("initialize_config", [
    m(p.authority, true, true), m(configAddress(pid), false, true), m(p.usdcMint), m(programData), m(SystemProgram.programId),
  ], new Uint8Array(), pid);
}

export function setPausedIx(p: { authority: PublicKey; paused: boolean; programId?: PublicKey }) {
  const pid = p.programId ?? VAULTS_PROGRAM_ID;
  return ix("set_paused", [m(p.authority, true), m(configAddress(pid), false, true)], new W().u8(p.paused ? 1 : 0).bytes(), pid);
}

export function proposeAuthorityIx(p: { authority: PublicKey; newAuthority: PublicKey; payer: PublicKey; programId?: PublicKey }) {
  const pid = p.programId ?? VAULTS_PROGRAM_ID;
  return ix("propose_authority", [
    m(p.authority, true), m(configAddress(pid)), m(pendingAuthorityAddress(pid), false, true), m(SystemProgram.programId), m(p.payer, true, true),
  ], new W().key(p.newAuthority).bytes(), pid);
}

export function acceptAuthorityIx(p: { newAuthority: PublicKey; programId?: PublicKey }) {
  const pid = p.programId ?? VAULTS_PROGRAM_ID;
  return ix("accept_authority", [m(p.newAuthority, true, true), m(configAddress(pid), false, true), m(pendingAuthorityAddress(pid), false, true)], new Uint8Array(), pid);
}

// ---------- Accounts ----------

const STATUS: VaultStatus[] = ["Active", "Settling", "WindingDown"];
const checkDisc = (data: Uint8Array, name: string) => {
  const d = discriminator("account", name);
  if (data.length < 8 || !d.every((x, i) => x === data[i])) throw new Error(`not a ${name} account`);
};

export function decodeVault(data: Uint8Array): VaultAccount {
  checkDisc(data, "Vault");
  const r = new R(data.subarray(8));
  const manager = r.key(), vaultId = r.u64(), usdcMint = r.key(), usdc = r.key(), mandate = readMandate(r);
  const fees = { mgmtFeeBpsPerYear: r.u16(), perfFeeBps: r.u16() };
  const totalShares = r.u64(), managerShares = r.u64(), openPositions = r.u16(), hwmPerShareQ64 = r.u128(), day = r.i64(), dayStartPriceQ64 = r.u128();
  const dayReopens = r.u16(), epoch = r.u32(), epochStartTs = r.i64(), statusByte = r.u8(), createdTs = r.i64();
  const status = STATUS[statusByte];
  if (!status) throw new Error("unknown vault status");
  return {
    manager, vaultId, usdcMint, usdc, mandate, fees, totalShares, managerShares, openPositions, hwmPerShareQ64, day, dayStartPriceQ64, dayReopens,
    epoch, epochStartTs, status, createdTs, bump: r.u8(), authorityBump: r.u8(), usdcBump: r.u8(), version: r.u8(), depositsClosed: r.u8() !== 0,
  };
}

export function decodeConfig(data: Uint8Array): ConfigAccount {
  checkDisc(data, "Config");
  const r = new R(data.subarray(8));
  return { authority: r.key(), usdcMint: r.key(), paused: r.u8() !== 0, bump: r.u8(), version: r.u8() };
}

export function decodeDepositor(data: Uint8Array): DepositorAccount {
  checkDisc(data, "Depositor");
  const r = new R(data.subarray(8));
  return { vault: r.key(), wallet: r.key(), shares: r.u64(), hwmPerShareQ64: r.u128(), pendingDeposit: r.u64(), pendingWithdrawShares: r.u64(), bump: r.u8(), version: r.u8() };
}

/** Writes a Vault account's data as the program lays it out (tests and local previews). */
export function encodeVault(v: VaultAccount): Uint8Array {
  const w = new W().key(v.manager).u64(v.vaultId).key(v.usdcMint).key(v.usdc);
  writeMandate(w, v.mandate);
  writeFees(w, v.fees);
  w.u64(v.totalShares).u64(v.managerShares).u16(v.openPositions).u128(v.hwmPerShareQ64)
    .i64(v.day).u128(v.dayStartPriceQ64).u16(v.dayReopens).u32(v.epoch).i64(v.epochStartTs).u8(STATUS.indexOf(v.status)).i64(v.createdTs)
    .u8(v.bump).u8(v.authorityBump).u8(v.usdcBump).u8(v.version).u8(v.depositsClosed ? 1 : 0);
  // The zeroed spare bytes (`Vault::_reserved`).
  return Uint8Array.from([...discriminator("account", "Vault"), ...w.bytes(), ...new Uint8Array(119)]);
}

// ---------- Proving secret ----------

/** A fresh vault master secret: 31 random bytes, so it is always below the field size. Kept in the manager's keyring. */
export function newVaultMaster(random: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n))): bigint {
  const s = bytesToBigBE(random(31));
  if (s === 0n || s >= FIELD_P) throw new Error("bad random");
  return s;
}

/**
 * A vault position's secret, by the same formula as a trader's own positions (`positionSecret`). The commitment salt
 * is not derived from it: each open draws a fresh one (zk/opening.ts).
 */
export const vaultPositionSecret = (vaultMaster: bigint, account: PublicKey) => positionSecret(vaultMaster, account);
