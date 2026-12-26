import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import {
  VAULTS_PROGRAM_ID, acceptAuthorityIx, assetsFor, configAddress, decodeConfig, initializeConfigIx, pendingAuthorityAddress, proposeAuthorityIx, setPausedIx, createVaultIx, decodeDepositor, decodeVault, depositIx, depositorAddress, discriminator, encodeVault, isTightenedBy,
  lowerFeesIx, mandateProblem, MIN_MANAGER_SHARES, depositFromChain, quoteDeposit, setDepositsClosedIx, newVaultMaster, pricePerShareQ64, sharesFor, stakeRuleHolds, tightenMandateIx, vaultAddress, vaultAuthority,
  vaultPositionSecret, vaultUsdc, withdrawIx,
} from "../dist/vaults/sdk.js";
import { positionSecret } from "../dist/zk/keys.js";

const key = (n) => new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (i * 13 + n) & 0xff));
const MANAGER = key(1), MINT = key(2), M1 = key(3), M2 = key(4), WALLET = key(5), USDC = key(6);
const mandate = (over = {}) => ({
  markets: [M1, M2], maxTierIndex: 1, maxPositions: 4, maxPositionsPerMarket: 2, maxLevBps: 30_000, maxNotional: 5_000_000_000n, allowedSides: 3,
  maxDrawdownBps: 2_000, dailyLossBps: 500, maxDailyReopens: 3, maxHoldSecs: 7n * 86_400n, minHoldSecs: 600n, maxMarketShareBps: 1_000, epochSecs: 7n * 86_400n, ...over,
});
const fees = { mgmtFeeBpsPerYear: 100, perfFeeBps: 1_000 };

test("vaults sdk: addresses follow the program's seeds", () => {
  const v = vaultAddress(MANAGER, 7n);
  const le = Buffer.alloc(8); le.writeBigUInt64LE(7n);
  assert.ok(v.equals(PublicKey.findProgramAddressSync([Buffer.from("vault"), MANAGER.toBuffer(), le], VAULTS_PROGRAM_ID)[0]));
  assert.ok(vaultAuthority(v).equals(PublicKey.findProgramAddressSync([Buffer.from("vault_auth"), v.toBuffer()], VAULTS_PROGRAM_ID)[0]));
  assert.ok(vaultUsdc(v).equals(PublicKey.findProgramAddressSync([Buffer.from("vault_usdc"), v.toBuffer()], VAULTS_PROGRAM_ID)[0]));
  assert.ok(depositorAddress(v, WALLET).equals(PublicKey.findProgramAddressSync([Buffer.from("vdep"), v.toBuffer(), WALLET.toBuffer()], VAULTS_PROGRAM_ID)[0]));
});

test("vaults sdk: instruction data is the anchor discriminator and borsh in the program's field order", () => {
  assert.deepEqual(Buffer.from(discriminator("global", "deposit")), createHash("sha256").update("global:deposit").digest().subarray(0, 8));
  const c = createVaultIx({ manager: MANAGER, vaultId: 7n, usdcMint: MINT, managerUsdc: USDC, mandate: mandate(), fees, stake: 100_000_000n });
  // 8 discriminator + 8 id + 304 mandate + 4 fees + 8 stake.
  assert.equal(c.data.length, 8 + 8 + 304 + 4 + 8);
  assert.equal(c.data.readBigUInt64LE(8), 7n);
  assert.ok(new PublicKey(c.data.subarray(16, 48)).equals(M1));
  assert.ok(new PublicKey(c.data.subarray(16 + 64, 16 + 96)).equals(PublicKey.default), "unused market slots are the default key");
  assert.equal(c.data.readBigUInt64LE(c.data.length - 8), 100_000_000n);
  assert.deepEqual(c.keys.map((k) => [k.isSigner, k.isWritable]), [[true, true], [false, true], [false, false], [false, false], [false, true], [false, true], [false, true], [false, false], [false, false], [false, false]]);
  assert.ok(c.keys[9].pubkey.equals(configAddress()), "create_vault reads the config last");
  const d = depositIx({ wallet: WALLET, vault: vaultAddress(MANAGER, 7n), walletUsdc: USDC, amount: 5n, minShares: 4n });
  assert.equal(d.data.readBigUInt64LE(8), 5n);
  assert.equal(d.data.readBigUInt64LE(16), 4n, "the minimum shares follow the amount");
  assert.ok(d.keys[3].pubkey.equals(depositorAddress(vaultAddress(MANAGER, 7n), WALLET)));
  assert.ok(d.keys[7].pubkey.equals(configAddress()) && !d.keys[7].isWritable, "deposit reads the config last");
  const w = withdrawIx({ wallet: WALLET, vault: vaultAddress(MANAGER, 7n), walletUsdc: USDC, shares: 9n });
  assert.equal(w.keys[0].isWritable, false, "withdraw's wallet only signs");
  assert.equal(lowerFeesIx({ manager: MANAGER, vault: key(9), next: { mgmtFeeBpsPerYear: 50, perfFeeBps: 500 } }).data.length, 12);
  assert.throws(() => depositIx({ wallet: WALLET, vault: key(9), walletUsdc: USDC, amount: 0n, minShares: 1n }));
  assert.throws(() => createVaultIx({ manager: MANAGER, vaultId: 7n, usdcMint: MINT, managerUsdc: USDC, mandate: mandate(), fees, stake: 99_999_999n }), /stake/);
});

test("vaults sdk: mandate and fee checks match the program", () => {
  assert.equal(mandateProblem(mandate()), undefined);
  assert.match(mandateProblem(mandate({ markets: [] })), /markets/);
  assert.match(mandateProblem(mandate({ markets: [M1, M1] })), /twice/);
  assert.match(mandateProblem(mandate({ maxTierIndex: 3 })), /tier/);
  assert.match(mandateProblem(mandate({ maxPositionsPerMarket: 5 })), /per market/);
  assert.match(mandateProblem(mandate({ maxLevBps: 9_999 })), /leverage/);
  assert.match(mandateProblem(mandate({ allowedSides: 0 })), /long/);
  assert.match(mandateProblem(mandate({ maxDrawdownBps: 99 })), /drawdown/);
  assert.match(mandateProblem(mandate({ dailyLossBps: 2_001 })), /daily/);
  assert.match(mandateProblem(mandate({ minHoldSecs: 7n * 86_400n })), /holding/);
  assert.equal(mandateProblem(mandate({ maxHoldSecs: 0n, minHoldSecs: 7n * 86_400n - 1n })), undefined, "max hold off");
  assert.match(mandateProblem(mandate({ maxHoldSecs: 0n, minHoldSecs: 7n * 86_400n })), /holding/, "a whole trading period");
  assert.match(mandateProblem(mandate({ epochSecs: 3_599n })), /epoch/);
  assert.throws(() => lowerFeesIx({ manager: MANAGER, vault: key(9), next: { mgmtFeeBpsPerYear: 201, perfFeeBps: 0 } }), /management/);
});

test("vaults sdk: tightening allows only tighter mandates with the same epoch", () => {
  const cur = mandate();
  assert.ok(isTightenedBy(cur, cur));
  assert.ok(isTightenedBy(cur, mandate({ markets: [M2], maxPositions: 3, allowedSides: 1, minHoldSecs: 900n })));
  assert.ok(!isTightenedBy(cur, mandate({ markets: [M1, key(8)] })));
  assert.ok(!isTightenedBy(cur, mandate({ dailyLossBps: 0 })), "turning a limit off loosens it");
  assert.ok(!isTightenedBy(cur, mandate({ maxHoldSecs: 0n })));
  assert.ok(!isTightenedBy(cur, mandate({ epochSecs: 86_400n })));
  assert.ok(isTightenedBy(mandate({ dailyLossBps: 0 }), cur), "from off, any limit tightens");
  assert.throws(() => tightenMandateIx({ manager: MANAGER, vault: key(9), current: cur, next: mandate({ maxLevBps: 40_000 }) }), /tightened/);
});

test("vaults sdk: share maths rounds as the program does", () => {
  assert.equal(sharesFor(0n, 0n, 100_000_000n), 100_000_000_000n);
  assert.equal(assetsFor(100_000_000_000n, 100_000_000n, 100_000_000_000n), 100_000_000n);
  assert.equal(assetsFor(1_000n, 10n, 100n), 0n, "the vault keeps the rounding");
  assert.equal(pricePerShareQ64(0n, 0n), (1n << 64n) / 1_000n);
  assert.ok(stakeRuleHolds(100n, 100n));
  assert.ok(stakeRuleHolds(1_000n, 50n));
  assert.ok(!stakeRuleHolds(1_000n, 49n));
});

test("vaults sdk: vault and depositor accounts decode, and other data is refused", () => {
  const v = {
    manager: MANAGER, vaultId: 7n, usdcMint: MINT, usdc: USDC, mandate: mandate(), fees, totalShares: 123n, managerShares: 45n, openPositions: 2,
    hwmPerShareQ64: (3n << 64n) + 5n, day: 20_000n, dayStartPriceQ64: (2n << 64n) + 9n, dayReopens: 1, epoch: 4, epochStartTs: 1_800_000_000n, status: "Settling",
    createdTs: 1_700_000_000n, bump: 255, authorityBump: 254, usdcBump: 253, version: 1, depositsClosed: true,
  };
  const data = encodeVault(v);
  assert.equal(data.length, 8 + 496 + 1 + 1 + 119, "8 + Vault::INIT_SPACE");
  assert.deepEqual(decodeVault(data), v);
  assert.throws(() => decodeVault(data.subarray(1)), /not a Vault/);
  const dep = Buffer.concat([discriminator("account", "Depositor"), key(9).toBuffer(), WALLET.toBuffer(), Buffer.alloc(8 + 16 + 8 + 8 + 1), Buffer.from([1]), Buffer.alloc(32)]);
  dep.writeBigUInt64LE(77n, 8 + 64);
  const d = decodeDepositor(dep);
  assert.equal(d.shares, 77n);
  assert.equal(d.version, 1);
  assert.ok(d.wallet.equals(WALLET));
});

test("vaults sdk: the master secret is a field element and position secrets use the trader formula", async () => {
  const s = newVaultMaster();
  assert.ok(s > 0n && s < 1n << 248n);
  assert.notEqual(newVaultMaster(), s);
  const acct = key(11);
  assert.equal(await vaultPositionSecret(s, acct), await positionSecret(s, acct));
});

test("vaults sdk: config instructions and account follow the program's accounts", () => {
  const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
  assert.ok(configAddress().equals(PublicKey.findProgramAddressSync([Buffer.from("config")], VAULTS_PROGRAM_ID)[0]));
  assert.ok(pendingAuthorityAddress().equals(PublicKey.findProgramAddressSync([Buffer.from("pending_authority")], VAULTS_PROGRAM_ID)[0]));
  const flags = (ix) => ix.keys.map((k) => [k.isSigner, k.isWritable]);
  const init = initializeConfigIx({ authority: MANAGER, usdcMint: MINT });
  assert.deepEqual(flags(init), [[true, true], [false, true], [false, false], [false, false], [false, false]]);
  assert.ok(init.keys[3].pubkey.equals(PublicKey.findProgramAddressSync([VAULTS_PROGRAM_ID.toBuffer()], LOADER)[0]), "the program's ProgramData");
  assert.deepEqual(Buffer.from(init.data), createHash("sha256").update("global:initialize_config").digest().subarray(0, 8));
  const pause = setPausedIx({ authority: MANAGER, paused: true });
  assert.deepEqual(flags(pause), [[true, false], [false, true]]);
  assert.deepEqual([pause.data.length, pause.data[8]], [9, 1]);
  const propose = proposeAuthorityIx({ authority: MANAGER, newAuthority: WALLET, payer: USDC });
  assert.deepEqual(flags(propose), [[true, false], [false, false], [false, true], [false, false], [true, true]]);
  assert.ok(new PublicKey(propose.data.subarray(8)).equals(WALLET));
  assert.deepEqual(flags(acceptAuthorityIx({ newAuthority: WALLET })), [[true, true], [false, true], [false, true]]);
  const data = Buffer.concat([discriminator("account", "Config"), MANAGER.toBuffer(), MINT.toBuffer(), Buffer.from([1, 254, 1]), Buffer.alloc(64)]);
  const c = decodeConfig(data);
  assert.ok(c.authority.equals(MANAGER) && c.usdcMint.equals(MINT));
  assert.deepEqual([c.paused, c.bump, c.version], [true, 254, 1]);
  assert.throws(() => decodeConfig(data.subarray(1)), /not a Config/);
});

test("vaults sdk: every builder matches the committed IDL (discriminator, signer and writable flags)", () => {
  const idl = JSON.parse(readFileSync(new URL("../../target/idl/ringside_vaults.json", import.meta.url), "utf8"));
  assert.equal(idl.address, VAULTS_PROGRAM_ID.toBase58());
  const vault = vaultAddress(MANAGER, 7n), m = mandate();
  const built = {
    initialize_config: initializeConfigIx({ authority: MANAGER, usdcMint: MINT }),
    set_paused: setPausedIx({ authority: MANAGER, paused: false }),
    propose_authority: proposeAuthorityIx({ authority: MANAGER, newAuthority: WALLET, payer: USDC }),
    accept_authority: acceptAuthorityIx({ newAuthority: WALLET }),
    create_vault: createVaultIx({ manager: MANAGER, vaultId: 7n, usdcMint: MINT, managerUsdc: USDC, mandate: m, fees, stake: 100_000_000n }),
    deposit: depositIx({ wallet: WALLET, vault, walletUsdc: USDC, amount: 1n, minShares: 1n }),
    set_deposits_closed: setDepositsClosedIx({ manager: MANAGER, vault, closed: true }),
    withdraw: withdrawIx({ wallet: WALLET, vault, walletUsdc: USDC, shares: 1n }),
    tighten_mandate: tightenMandateIx({ manager: MANAGER, vault, next: m }),
    lower_fees: lowerFeesIx({ manager: MANAGER, vault, next: fees }),
  };
  assert.deepEqual(Object.keys(built).sort(), idl.instructions.map((i) => i.name).sort(), "a builder for every instruction");
  for (const i of idl.instructions) {
    const ix = built[i.name];
    assert.deepEqual([...ix.data.subarray(0, 8)], i.discriminator, i.name);
    assert.deepEqual(ix.keys.map((k) => [k.isSigner, k.isWritable]), i.accounts.map((a) => [!!a.signer, !!a.writable]), i.name);
  }
});

test("vaults are devnet only: no mainnet program entry and no mainnet build or deploy of it", () => {
  const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");
  const toml = read("Anchor.toml");
  const section = (n) => toml.split(`[programs.${n}]`)[1].split(/^\[/m)[0];
  assert.ok(section("devnet").includes(`ringside_vaults = "${VAULTS_PROGRAM_ID.toBase58()}"`));
  assert.ok(!section("mainnet").includes("ringside_vaults"));
  const commands = read("scripts/mainnet.sh").split("\n").filter((l) => !l.trimStart().startsWith("#")).join("\n");
  assert.ok(!commands.includes("ringside_vaults"), "scripts/mainnet.sh names it in a command");
  assert.ok(!/^\s*anchor (build|deploy)(?!.* -p )/m.test(commands) && !/sbf_build(?! -p )/.test(commands), "scripts/mainnet.sh builds or deploys every program");
});

test("vaults sdk: a number out of range is refused, never wrapped or cut", () => {
  const dep = (over) => () => depositIx({ wallet: WALLET, vault: key(9), walletUsdc: USDC, amount: 5n, minShares: 1n, ...over });
  assert.throws(dep({ amount: (1n << 64n) + 5n }), /out of range/);
  assert.throws(dep({ minShares: 1n << 64n }), /out of range/);
  assert.throws(dep({ minShares: 0n }), /minimum shares/);
  assert.throws(() => withdrawIx({ wallet: WALLET, vault: key(9), walletUsdc: USDC, shares: (1n << 64n) + 1n }), /out of range/);
  const create = (m, f = fees) => () => createVaultIx({ manager: MANAGER, vaultId: 7n, usdcMint: MINT, managerUsdc: USDC, mandate: mandate(m), fees: f, stake: 100_000_000n });
  assert.throws(create({ dailyLossBps: 0.5 }), /out of range/);
  assert.throws(create({ maxLevBps: 2 ** 32 + 20_000 }), /out of range/);
  assert.throws(create({ maxHoldSecs: 1n << 63n, minHoldSecs: 0n }), /out of range/);
  assert.throws(create({}, { mgmtFeeBpsPerYear: -1, perfFeeBps: 0 }), /out of range/);
  assert.throws(() => vaultAddress(MANAGER, -1n), /out of range/);
  assert.doesNotThrow(dep({ amount: (1n << 64n) - 1n }));
});

test("vaults sdk: a deposit's minimum shares come from the quote, less a small tolerance", () => {
  const total = 100_000_000_000n, assets = 100_000_000n;
  assert.deepEqual(quoteDeposit({ totalShares: total, assets, amount: 100_000_000n }), { shares: 100_000_000_000n, minShares: 99_500_000_000n });
  assert.equal(quoteDeposit({ totalShares: total, assets, amount: 100_000_000n, toleranceBps: 0 }).minShares, 100_000_000_000n);
  assert.throws(() => quoteDeposit({ totalShares: total, assets, amount: 100_000_000n, toleranceBps: 10_000 }), /tolerance/);
  // A price so high that rounding takes a large part of the deposit is refused before anything is signed.
  assert.throws(() => quoteDeposit({ totalShares: 1_000n, assets: 200_000_000_000n, amount: 200_000_000n }), /rounding/);
  assert.throws(() => quoteDeposit({ totalShares: 1_000n, assets: 200_000_000_000n, amount: 1n }), /no share/);
});

test("vaults sdk: depositFromChain quotes from a fresh read of the vault and its USDC", async () => {
  const vault = vaultAddress(MANAGER, 7n);
  const state = {
    manager: MANAGER, vaultId: 7n, usdcMint: MINT, usdc: vaultUsdc(vault), mandate: mandate(), fees, totalShares: 100_000_000_000n, managerShares: MIN_MANAGER_SHARES, openPositions: 0,
    hwmPerShareQ64: 0n, day: 0n, dayStartPriceQ64: 0n, dayReopens: 0, epoch: 0, epochStartTs: 0n, status: "Active", createdTs: 0n, bump: 255, authorityBump: 255, usdcBump: 255, version: 1, depositsClosed: false,
  };
  const token = Buffer.alloc(165); token.writeBigUInt64LE(200_000_000n, 64);
  const asked = [];
  const connection = { getMultipleAccountsInfo: async (keys, commitment) => { asked.push([keys.map(String), commitment]); return [{ owner: VAULTS_PROGRAM_ID, data: Buffer.from(encodeVault(state)) }, { owner: TOKEN_PROGRAM_ID, data: token }]; } };
  const q = await depositFromChain(connection, { wallet: WALLET, vault, walletUsdc: USDC, amount: 100_000_000n });
  assert.deepEqual(asked, [[[vault.toBase58(), vaultUsdc(vault).toBase58()], "confirmed"]]);
  assert.equal(q.shares, sharesFor(100_000_000_000n, 200_000_000n, 100_000_000n));
  assert.equal(q.instruction.data.readBigUInt64LE(16), q.minShares);
  assert.ok(q.minShares < q.shares && q.minShares >= (q.shares * 995n) / 1000n);
  const missing = { getMultipleAccountsInfo: async () => [null, null] };
  await assert.rejects(depositFromChain(missing, { wallet: WALLET, vault, walletUsdc: USDC, amount: 1n }), /no vault/);
});
