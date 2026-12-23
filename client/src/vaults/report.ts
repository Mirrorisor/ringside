/**
 * Mandate vault reports (docs/vaults.md, V PR8): the vault program's events read from transaction logs, a
 * running ledger for the indexer, a plain mandate report for depositors, and the checks behind the
 * verify-vault tool. Everything here reads public chain data only.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { PublicKey } from "@solana/web3.js";
import { AccountLayout, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import {
  VAULTS_PROGRAM_ID, assetsFor, decodeConfig, decodeVault, feesProblem, mandateProblem, pricePerShareQ64, stakeRuleHolds, vaultAddress, vaultAuthority, vaultUsdc,
  type VaultAccount,
} from "./sdk.js";

export type VaultEvent =
  | { kind: "VaultCreated"; vault: PublicKey; manager: PublicKey; vaultId: bigint; stake: bigint; shares: bigint }
  | { kind: "Deposited" | "Withdrawn"; vault: PublicKey; wallet: PublicKey; amount: bigint; shares: bigint }
  | { kind: "MandateTightened"; vault: PublicKey }
  | { kind: "FeesLowered"; vault: PublicKey; mgmtFeeBpsPerYear: number; perfFeeBps: number };

const EVENT_NAMES = ["VaultCreated", "Deposited", "Withdrawn", "MandateTightened", "FeesLowered"] as const;
const DISC = new Map(EVENT_NAMES.map((n) => [Buffer.from(sha256(new TextEncoder().encode(`event:${n}`)).subarray(0, 8)).toString("hex"), n]));

/** Decodes one anchor event payload (the base64 after "Program data: "). Unknown or short data gives undefined. */
export function decodeVaultEvent(b64: string): VaultEvent | undefined {
  let b: Buffer;
  try { b = Buffer.from(b64, "base64"); } catch { return undefined; }
  const name = DISC.get(b.subarray(0, 8).toString("hex"));
  if (!name) return undefined;
  const key = (o: number) => new PublicKey(b.subarray(o, o + 32));
  const need = { VaultCreated: 96, Deposited: 88, Withdrawn: 88, MandateTightened: 40, FeesLowered: 44 }[name];
  if (b.length < need) return undefined;
  switch (name) {
    case "VaultCreated": return { kind: name, vault: key(8), manager: key(40), vaultId: b.readBigUInt64LE(72), stake: b.readBigUInt64LE(80), shares: b.readBigUInt64LE(88) };
    case "Deposited": case "Withdrawn": return { kind: name, vault: key(8), wallet: key(40), amount: b.readBigUInt64LE(72), shares: b.readBigUInt64LE(80) };
    case "MandateTightened": return { kind: name, vault: key(8) };
    case "FeesLowered": return { kind: name, vault: key(8), mgmtFeeBpsPerYear: b.readUInt16LE(40), perfFeeBps: b.readUInt16LE(42) };
  }
}

/**
 * The vault program's events in one transaction's logs. Only "Program data:" lines emitted while the vault
 * program is the innermost running program count, so another program cannot forge a vault event. A failed
 * transaction gives none: its logs stay, but nothing it did took effect.
 */
export function parseVaultLogs(logs: readonly string[], programId: PublicKey = VAULTS_PROGRAM_ID): VaultEvent[] {
  if (logs.some((l) => /^Program \w+ failed/.test(l))) return [];
  const pid = programId.toBase58();
  const stack: string[] = [];
  const out: VaultEvent[] = [];
  for (const l of logs) {
    const inv = /^Program (\w+) invoke \[\d+\]$/.exec(l);
    if (inv) { stack.push(inv[1]); continue; }
    if (/^Program \w+ (success|failed)/.test(l)) { stack.pop(); continue; }
    if (l.startsWith("Program data: ") && stack[stack.length - 1] === pid) {
      const e = decodeVaultEvent(l.slice("Program data: ".length));
      if (e) out.push(e);
    }
  }
  return out;
}

export interface VaultTotals { manager: string; vaultId: string; depositors: number; deposited: bigint; withdrawn: bigint; tightenings: number; feeCuts: number }

/** A running per-vault ledger built from events, for the indexer's vault list. Counts wallets with a non-zero share balance. */
export class VaultLedger {
  private vaults = new Map<string, VaultTotals>();
  private shares = new Map<string, bigint>();
  apply(e: VaultEvent) {
    const k = e.vault.toBase58();
    let t = this.vaults.get(k);
    if (e.kind === "VaultCreated") {
      t = { manager: e.manager.toBase58(), vaultId: e.vaultId.toString(), depositors: 0, deposited: 0n, withdrawn: 0n, tightenings: 0, feeCuts: 0 };
      this.vaults.set(k, t);
      this.move(k, t, e.manager, e.shares);
      t.deposited += e.stake;
      return;
    }
    if (!t) return;
    if (e.kind === "Deposited") { t.deposited += e.amount; this.move(k, t, e.wallet, e.shares); }
    else if (e.kind === "Withdrawn") { t.withdrawn += e.amount; this.move(k, t, e.wallet, -e.shares); }
    else if (e.kind === "MandateTightened") t.tightenings++;
    else t.feeCuts++;
  }
  private move(k: string, t: VaultTotals, wallet: PublicKey, d: bigint) {
    const id = `${k}:${wallet.toBase58()}`;
    const before = this.shares.get(id) ?? 0n, after = before + d;
    this.shares.set(id, after < 0n ? 0n : after);
    if (before === 0n && after > 0n) t.depositors++;
    if (before > 0n && after <= 0n) t.depositors--;
  }
  get(vault: PublicKey) { return this.vaults.get(vault.toBase58()); }
  all() { return [...this.vaults.entries()].map(([vault, t]) => ({ vault, ...t })); }
}

const usdc = (n: bigint) => `${n / 1_000_000n}.${(n % 1_000_000n).toString().padStart(6, "0")}`;
const pct = (bps: number) => `${(bps / 100).toFixed(2).replace(/\.?0+$/, "")}%`;
const days = (secs: bigint) => (secs % 86_400n === 0n ? `${secs / 86_400n} day${secs === 86_400n ? "" : "s"}` : `${secs} seconds`);

/** The mandate in plain words, one line per rule, for the vault page and verify-vault. `assets` is the vault's USDC balance. */
export function mandateReport(v: VaultAccount, assets: bigint): string[] {
  const m = v.mandate;
  const sides = m.allowedSides === 3 ? "long and short" : m.allowedSides === 1 ? "long only" : "short only";
  const lines = [
    `Status: ${v.status}, epoch ${v.epoch}, ${v.openPositions} open position${v.openPositions === 1 ? "" : "s"}.`,
    `Holds ${usdc(assets)} USDC for ${v.totalShares} shares; a million shares are worth ${usdc(assetsFor(v.totalShares, assets, 1_000_000n))} USDC.`,
    `Manager holds ${v.totalShares === 0n ? 0 : Number((v.managerShares * 10_000n) / v.totalShares) / 100}% of shares (at least 5% while others are in).`,
    `Markets: ${m.markets.map((k) => k.toBase58()).join(", ")}.`,
    `Sides: ${sides}. Tiers up to ${m.maxTierIndex}. Leverage up to ${m.maxLevBps / 10_000}x. Notional up to ${usdc(m.maxNotional)} USDC a position.`,
    `At most ${m.maxPositions} positions at once, ${m.maxPositionsPerMarket} per market, and ${pct(m.maxMarketShareBps)} of a market's open interest.`,
    `Drawdown budget ${pct(m.maxDrawdownBps)} from the high-water mark; then no more opens, ever.`,
    m.dailyLossBps ? `Daily loss limit ${pct(m.dailyLossBps)}.` : "No daily loss limit.",
    m.maxDailyReopens === 0xffff ? "No limit on reopening after a close." : `At most ${m.maxDailyReopens} reopen${m.maxDailyReopens === 1 ? "" : "s"} a day after a close.`,
    m.maxHoldSecs ? `Positions close after ${days(m.maxHoldSecs)} at most.` : "No maximum holding time.",
    m.minHoldSecs ? `Positions are held at least ${days(m.minHoldSecs)}.` : "No minimum holding time.",
    `Trading period ${days(m.epochSecs)}. Deposits and withdrawals happen at once while no position is open.`,
    `Fees: ${pct(v.fees.mgmtFeeBpsPerYear)} a year management, ${pct(v.fees.perfFeeBps)} of gains above each depositor's high-water mark. Fees can only go down and the mandate can only tighten.`,
    // Remove with V PR3 to PR5, which add positions, the mandate checks and the fees.
    "Not live yet: the program opens no positions, applies none of the trading limits above and charges no fees.",
  ];
  return lines;
}

export interface VerifyInput {
  vault: PublicKey;
  vaultInfo: { owner: PublicKey; data: Uint8Array } | null;
  usdcInfo: { owner: PublicKey; data: Uint8Array } | null;
  /** The program's config account (`configAddress`), which names the one mint vaults hold. */
  configInfo: { owner: PublicKey; data: Uint8Array } | null;
  programId?: PublicKey;
  tokenProgram?: PublicKey;
}
export interface VerifyResult { ok: boolean; problems: string[]; vault?: VaultAccount; assets?: bigint; pricePerShareQ64?: bigint; report?: string[] }

/** The checks behind verify-vault: the account is the program's, at its own address, with its own account of the program's mint, and every rule holds. */
export function verifyVault(i: VerifyInput): VerifyResult {
  const pid = i.programId ?? VAULTS_PROGRAM_ID;
  const tokenProgram = i.tokenProgram ?? TOKEN_PROGRAM_ID;
  const problems: string[] = [];
  if (!i.vaultInfo) return { ok: false, problems: ["no account at this address"] };
  if (!i.vaultInfo.owner.equals(pid)) return { ok: false, problems: ["not owned by the vault program"] };
  let v: VaultAccount;
  try { v = decodeVault(i.vaultInfo.data); } catch { return { ok: false, problems: ["not a vault account"] }; }
  if (!vaultAddress(v.manager, v.vaultId, pid).equals(i.vault)) problems.push("address does not match the manager and vault id");
  if (!vaultUsdc(i.vault, pid).equals(v.usdc)) problems.push("USDC account is not the vault's own");
  const mp = mandateProblem(v.mandate);
  if (mp) problems.push(`mandate: ${mp}`);
  const fp = feesProblem(v.fees);
  if (fp) problems.push(`fees: ${fp}`);
  let mint: PublicKey | undefined;
  if (i.configInfo?.owner.equals(pid)) {
    try { mint = decodeConfig(i.configInfo.data).usdcMint; } catch { /* reported below */ }
  }
  if (!mint) problems.push("the program's config is missing or unreadable");
  else if (!mint.equals(v.usdcMint)) problems.push("the vault's mint is not the program's USDC mint");
  if (!stakeRuleHolds(v.totalShares, v.managerShares)) problems.push("manager holds less than 5% of shares");
  let assets: bigint | undefined;
  if (!i.usdcInfo) problems.push("the vault's USDC account is missing");
  else if (!i.usdcInfo.owner.equals(tokenProgram) || i.usdcInfo.data.length < AccountLayout.span) problems.push("the vault's USDC account is not a token account");
  else {
    const t = AccountLayout.decode(i.usdcInfo.data);
    if (!t.mint.equals(v.usdcMint)) problems.push("the vault's USDC account holds another mint");
    if (!t.owner.equals(vaultAuthority(i.vault, pid))) problems.push("the vault's USDC account is not controlled by the vault authority");
    assets = t.amount;
  }
  return {
    ok: problems.length === 0, problems, vault: v, assets,
    pricePerShareQ64: assets === undefined ? undefined : pricePerShareQ64(v.totalShares, assets),
    report: assets === undefined ? undefined : mandateReport(v, assets),
  };
}
