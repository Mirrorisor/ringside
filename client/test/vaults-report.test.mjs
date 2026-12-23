import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { AccountLayout, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { VAULTS_PROGRAM_ID, discriminator, encodeVault, vaultAddress, vaultAuthority, vaultUsdc } from "../dist/vaults/sdk.js";
import { VaultLedger, decodeVaultEvent, mandateReport, parseVaultLogs, verifyVault } from "../dist/vaults/report.js";

const key = (n) => new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (i * 13 + n) & 0xff));
const MANAGER = key(1), MINT = key(2), M1 = key(3), WALLET = key(5);
const VAULT = vaultAddress(MANAGER, 7n);
const disc = (n) => createHash("sha256").update(`event:${n}`).digest().subarray(0, 8);
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(n); return b; };
const ev = (name, ...parts) => Buffer.concat([disc(name), ...parts]).toString("base64");
const PID = VAULTS_PROGRAM_ID.toBase58();
const configData = (mint) => Buffer.concat([discriminator("account", "Config"), key(20).toBuffer(), mint.toBuffer(), Buffer.from([0, 255, 1]), Buffer.alloc(64)]);
const mandate = { markets: [M1], maxTierIndex: 1, maxPositions: 4, maxPositionsPerMarket: 2, maxLevBps: 30_000, maxNotional: 5_000_000_000n, allowedSides: 1,
  maxDrawdownBps: 2_000, dailyLossBps: 0, maxDailyReopens: 65535, maxHoldSecs: 7n * 86_400n, minHoldSecs: 0n, maxMarketShareBps: 1_000, epochSecs: 7n * 86_400n };
const vault = (over = {}) => ({
  manager: MANAGER, vaultId: 7n, usdcMint: MINT, usdc: vaultUsdc(VAULT), mandate, fees: { mgmtFeeBpsPerYear: 100, perfFeeBps: 1_000 }, totalShares: 200_000_000_000n,
  managerShares: 100_000_000_000n, openPositions: 0, hwmPerShareQ64: 0n, day: 0n, dayStartFloor: 0n, dayReopens: 0, epoch: 1, epochStartTs: 0n, status: "Active",
  createdTs: 0n, bump: 255, authorityBump: 255, usdcBump: 255, version: 1, ...over,
});
function tokenAccount(mint, owner, amount) {
  const b = Buffer.alloc(AccountLayout.span);
  AccountLayout.encode({ mint, owner, amount, delegateOption: 0, delegate: PublicKey.default, state: 1, isNativeOption: 0, isNative: 0n, delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default }, b);
  return b;
}

test("vault events: decoded from the vault program's own log lines only", () => {
  const created = ev("VaultCreated", VAULT.toBuffer(), MANAGER.toBuffer(), u64(7n), u64(100_000_000n), u64(100_000_000_000n));
  const dep = ev("Deposited", VAULT.toBuffer(), WALLET.toBuffer(), u64(5_000_000n), u64(5_000_000_000n));
  assert.equal(decodeVaultEvent(created).kind, "VaultCreated");
  assert.equal(decodeVaultEvent(dep).amount, 5_000_000n);
  assert.equal(decodeVaultEvent(ev("Deposited", VAULT.toBuffer())), undefined, "short data");
  assert.equal(decodeVaultEvent(ev("Other", VAULT.toBuffer())), undefined);
  const other = key(40).toBase58();
  const logs = [
    `Program ${PID} invoke [1]`, `Program data: ${created}`,
    `Program ${other} invoke [2]`, `Program data: ${dep}`, `Program ${other} success`,
    `Program data: ${dep}`, `Program ${PID} success`,
    `Program ${other} invoke [1]`, `Program data: ${dep}`, `Program ${other} success`,
  ];
  assert.deepEqual(parseVaultLogs(logs).map((e) => e.kind), ["VaultCreated", "Deposited"], "a forged event from another program is ignored");
  const fees = ev("FeesLowered", VAULT.toBuffer(), Buffer.from([50, 0, 0xf4, 0x01]));
  assert.deepEqual([decodeVaultEvent(fees).mgmtFeeBpsPerYear, decodeVaultEvent(fees).perfFeeBps], [50, 500]);
});

test("vault ledger: totals and depositor count follow deposits and withdrawals", () => {
  const l = new VaultLedger();
  l.apply({ kind: "Deposited", vault: VAULT, wallet: WALLET, amount: 1n, shares: 1n });
  assert.equal(l.get(VAULT), undefined, "events before creation are ignored");
  l.apply({ kind: "VaultCreated", vault: VAULT, manager: MANAGER, vaultId: 7n, stake: 100n, shares: 100n });
  l.apply({ kind: "Deposited", vault: VAULT, wallet: WALLET, amount: 50n, shares: 50n });
  assert.equal(l.get(VAULT).depositors, 2);
  l.apply({ kind: "Withdrawn", vault: VAULT, wallet: WALLET, amount: 50n, shares: 50n });
  l.apply({ kind: "MandateTightened", vault: VAULT });
  const t = l.get(VAULT);
  assert.deepEqual([t.depositors, t.deposited, t.withdrawn, t.tightenings], [1, 150n, 50n, 1]);
  assert.equal(l.all()[0].vault, VAULT.toBase58());
});

test("mandate report: one plain line per rule", () => {
  const r = mandateReport(vault(), 200_000_000n);
  assert.ok(r.some((l) => l === "Sides: long only. Tiers up to 1. Leverage up to 3x. Notional up to 5000.000000 USDC a position."));
  assert.ok(r.some((l) => l.includes("Manager holds 50% of shares")));
  assert.ok(r.some((l) => l === "No daily loss limit."));
  assert.ok(r.some((l) => l === "No limit on reopening after a close."));
  assert.ok(r.some((l) => l === "Positions close after 7 days at most."));
  assert.ok(r.some((l) => l.startsWith("Fees: 1% a year management, 10% of gains")));
});

test("verify-vault: passes a sound vault and names each problem otherwise", () => {
  const good = { vault: VAULT, vaultInfo: { owner: VAULTS_PROGRAM_ID, data: encodeVault(vault()) }, usdcInfo: { owner: TOKEN_PROGRAM_ID, data: tokenAccount(MINT, vaultAuthority(VAULT), 200_000_000n) },
    configInfo: { owner: VAULTS_PROGRAM_ID, data: configData(MINT) } };
  const r = verifyVault(good);
  assert.deepEqual(r.problems, []);
  assert.equal(r.assets, 200_000_000n);
  assert.ok(r.report.length > 5);
  assert.deepEqual(verifyVault({ ...good, vaultInfo: null }).problems, ["no account at this address"]);
  assert.deepEqual(verifyVault({ ...good, vaultInfo: { ...good.vaultInfo, owner: key(30) } }).problems, ["not owned by the vault program"]);
  assert.ok(verifyVault({ ...good, vault: key(31) }).problems.includes("address does not match the manager and vault id"));
  assert.ok(verifyVault({ ...good, vaultInfo: { owner: VAULTS_PROGRAM_ID, data: encodeVault(vault({ managerShares: 1n })) } }).problems.includes("manager holds less than 5% of shares"));
  assert.ok(verifyVault({ ...good, usdcInfo: { owner: TOKEN_PROGRAM_ID, data: tokenAccount(MINT, WALLET, 1n) } }).problems.includes("the vault's USDC account is not controlled by the vault authority"));
  assert.ok(verifyVault({ ...good, usdcInfo: { owner: TOKEN_PROGRAM_ID, data: tokenAccount(key(9), vaultAuthority(VAULT), 1n) } }).problems.includes("the vault's USDC account holds another mint"));
  assert.ok(verifyVault({ ...good, vaultInfo: { owner: VAULTS_PROGRAM_ID, data: encodeVault(vault({ mandate: { ...mandate, maxDrawdownBps: 9_000 } })) } }).problems.includes("mandate: drawdown out of range"));
});

test("vault events: a failed transaction has none, since nothing it logged took effect", () => {
  const dep = ev("Deposited", VAULT.toBuffer(), WALLET.toBuffer(), u64(5_000_000n), u64(5_000_000_000n));
  const other = key(40).toBase58();
  const logs = [
    `Program ${PID} invoke [1]`, `Program data: ${dep}`, `Program ${PID} success`,
    `Program ${other} invoke [1]`, `Program ${other} failed: custom program error: 0x1`,
  ];
  assert.deepEqual(parseVaultLogs(logs), []);
});

test("verify-vault: the vault must hold the mint the program's config names", () => {
  const good = { vault: VAULT, vaultInfo: { owner: VAULTS_PROGRAM_ID, data: encodeVault(vault()) }, usdcInfo: { owner: TOKEN_PROGRAM_ID, data: tokenAccount(MINT, vaultAuthority(VAULT), 1_000n) },
    configInfo: { owner: VAULTS_PROGRAM_ID, data: configData(MINT) } };
  assert.deepEqual(verifyVault(good).problems, []);
  assert.ok(verifyVault({ ...good, configInfo: { owner: VAULTS_PROGRAM_ID, data: configData(key(9)) } }).problems.includes("the vault's mint is not the program's USDC mint"));
  assert.ok(verifyVault({ ...good, configInfo: null }).problems.includes("the program's config is missing or unreadable"));
  assert.ok(verifyVault({ ...good, configInfo: { ...good.configInfo, owner: key(30) } }).problems.includes("the program's config is missing or unreadable"));
});

test("mandate report: says what this version of the program does not do yet", () => {
  const r = mandateReport(vault(), 200_000_000n);
  assert.ok(r.includes("Trading period 7 days. Deposits and withdrawals happen at once while no position is open."));
  assert.ok(!r.some((l) => /queue/.test(l)), "there is no queue yet");
  assert.equal(r.at(-1), "Not live yet: the program opens no positions, applies none of the trading limits above and charges no fees.");
});
