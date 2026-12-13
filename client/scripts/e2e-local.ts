/**
 * Ringside end-to-end flow on a LOCAL solana-test-validator (never devnet/mainnet).
 * Driven by local-e2e/run.sh, which builds the SBF programs, starts the validator with
 * them (plus a mock Metaplex) and runs this. Uses the committed IDLs in target/idl.
 *
 *  launch config -> test USDC -> perps vault (+ $5,000 LP) -> launch a token -> buy ->
 *  market -> over-cap order refused (AccountCap) -> $5 long filled -> crank_funding
 *  (writable vault) -> hardening aggregates checked -> resize_vault no-op -> close ->
 *  opening batch: a launch with a 150-slot window, curve buy and perp market refused in the window,
 *  deposits from three wallets (the creator's dev buy and two others), cross, claims, perp market.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import assert from "node:assert/strict";
import anchor from "@coral-xyz/anchor";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID, createMint, getAssociatedTokenAddressSync,
  getOrCreateAssociatedTokenAccount, mintTo, getAccount,
} from "@solana/spl-token";
import { acceptablePrice } from "../src/perps/order.js";

const { AnchorProvider, Program, Wallet, BN } = anchor;
const ROOT = resolve(import.meta.dirname, "../..");
const USDC = 1_000_000;
const MPL = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pda = (seeds: (Buffer | Uint8Array)[], program: PublicKey) => PublicKey.findProgramAddressSync(seeds, program)[0];
const enc = (s: string) => Buffer.from(s);

async function main() {
  const url = process.env.ANCHOR_PROVIDER_URL ?? "http://127.0.0.1:8899";
  if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/.test(url)) throw new Error(`e2e-local only runs against a local validator, not ${url}`);
  const walletPath = process.env.ANCHOR_WALLET ?? resolve(ROOT, "local-e2e/ledger-wallet.json");
  const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(walletPath, "utf8"))));
  const connection = new Connection(url, { commitment: "confirmed" });
  const provider = new AnchorProvider(connection, new Wallet(payer), { commitment: "confirmed" });
  anchor.setProvider(provider);
  const launch = new Program(JSON.parse(readFileSync(resolve(ROOT, "target/idl/ringside_launch.json"), "utf8")), provider) as any;
  const perps = new Program(JSON.parse(readFileSync(resolve(ROOT, "target/idl/ringside_perps.json"), "utf8")), provider) as any;
  const me = payer.publicKey;
  const step = (s: string) => console.log(`\n▸ ${s}`);
  const BPF_UPGRADEABLE = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
  const launchProgramData = pda([launch.programId.toBuffer()], BPF_UPGRADEABLE);
  const perpsProgramData = pda([perps.programId.toBuffer()], BPF_UPGRADEABLE);
  console.log(`validator ${url}  wallet ${me.toBase58()}  launch ${launch.programId.toBase58()}  perps ${perps.programId.toBase58()}`);

  step("Launch config");
  const global = pda([enc("global")], launch.programId);
  await launch.methods
    .initializeGlobal({
      feeRecipient: me, insuranceRecipient: me, migrationAuthority: me,
      launchFeeLamports: new BN(LAMPORTS_PER_SOL / 50), graduationFeeLamports: new BN((3 * LAMPORTS_PER_SOL) / 2),
      protocolFeeBps: 50, creatorFeeBps: 30, insuranceFeeBps: 20,
    })
    .accountsPartial({ authority: me, global, programData: launchProgramData, systemProgram: SystemProgram.programId })
    .rpc();

  step("Test USDC, perps vault, SOL price, $5,000 LP");
  const usdcMint = await createMint(connection, payer, me, null, 6);
  const myUsdc = (await getOrCreateAssociatedTokenAccount(connection, payer, usdcMint, me)).address;
  const vault = pda([enc("vault")], perps.programId);
  const vaultUsdc = pda([enc("vault_usdc")], perps.programId);
  await perps.methods
    .initializeVault(me)
    .accountsPartial({ authority: me, vault, usdcMint, programData: perpsProgramData, vaultUsdc, tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId })
    .rpc();
  await mintTo(connection, payer, usdcMint, myUsdc, payer, 10_000 * USDC);
  const lp = pda([enc("lp"), me.toBuffer()], perps.programId);
  await perps.methods
    .depositLiquidity(new BN(5_000 * USDC))
    .accountsPartial({ owner: me, vault, vaultUsdc, lp, ownerUsdc: myUsdc, tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId })
    .rpc();
  await perps.methods.setSolPrice(new BN(150 * USDC)).accountsPartial({ priceAuthority: me, vault }).rpc();

  step("Launch a token, buy on the curve, open its perp market");
  const mint = Keypair.generate();
  const curve = pda([enc("curve"), mint.publicKey.toBuffer()], launch.programId);
  const market = pda([enc("market"), mint.publicKey.toBuffer()], perps.programId);
  const devLock = pda([enc("dev_lock"), mint.publicKey.toBuffer()], launch.programId);
  const curveVault = getAssociatedTokenAddressSync(mint.publicKey, curve, true);
  await launch.methods
    .createToken({ name: "Ringside Local", symbol: "RLOC", uri: "https://example.invalid/rloc.json", devBuyLamports: new BN(LAMPORTS_PER_SOL / 10), windowSlots: new BN(0), capBps: 0 })
    .accountsPartial({
      creator: me, global, mint: mint.publicKey, curve, curveTokenVault: curveVault, devLockVault: devLock,
      feeRecipient: me, insuranceRecipient: me, tokenProgram: TOKEN_PROGRAM_ID,
      metadata: pda([enc("metadata"), MPL.toBuffer(), mint.publicKey.toBuffer()], MPL), tokenMetadataProgram: MPL,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
    })
    .signers([mint])
    .rpc();
  const myTokens = getAssociatedTokenAddressSync(mint.publicKey, me);
  await launch.methods
    .buy(new BN(LAMPORTS_PER_SOL / 5), new BN(1))
    .accountsPartial({
      trader: me, global, mint: mint.publicKey, curve, curveTokenVault: curveVault, traderTokenAccount: myTokens,
      feeRecipient: me, insuranceRecipient: me, tokenProgram: TOKEN_PROGRAM_ID,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
    })
    .rpc();
  await perps.methods.createMarket().accountsPartial({ payer: me, curve, market, systemProgram: SystemProgram.programId }).rpc();
  console.log(`  market ${market.toBase58()}`);

  const side = 0;
  const position = pda([enc("position"), me.toBuffer(), market.toBuffer(), Uint8Array.from([side])], perps.programId);
  const order = pda([enc("order"), me.toBuffer(), market.toBuffer(), Uint8Array.from([side])], perps.programId);
  const request = async (kind: number, collateral: number, size: number) => {
    const mk = await perps.account.market.fetch(market);
    const bound = new BN(acceptablePrice(side as 0 | 1, kind ? "close" : "open", BigInt(mk.bandAnchorQ64.toString()), 5_000).toString());
    await perps.methods
      .requestOrder({ side, kind, collateral: new BN(collateral), sizeUsd: new BN(size), acceptablePriceQ64: bound })
      .accountsPartial({ owner: me, payer: me, vault, vaultUsdc, market, position, order, ownerUsdc: myUsdc, tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId })
      .rpc();
  };
  const executeMethod = () =>
    perps.methods.executeOrder().accountsPartial({
      keeper: me, vault, vaultUsdc, market, curve, rentPayer: me, order, position, ownerUsdc: myUsdc, keeperUsdc: myUsdc, tokenProgram: TOKEN_PROGRAM_ID,
    });
  const execute = async (expectError?: string) => {
    for (let i = 0; i < 60; i++) {
      await sleep(500);
      try {
        await executeMethod().rpc();
        assert.equal(expectError, undefined, `expected ${expectError} but the order filled`);
        return;
      } catch (e) {
        const msg = String(e);
        if (msg.includes("TooEarly")) continue;
        if (expectError && msg.includes(expectError)) return;
        throw e;
      }
    }
    throw new Error("order never became fillable");
  };

  step("A $20 long is over the account cap ($9 = 20% of the $45 Tier 0 cap): refused, then refunded after expiry");
  const usdcBefore = Number((await getAccount(connection, myUsdc)).amount);
  await request(0, 11 * USDC, 20 * USDC);
  await execute("AccountCap");
  console.log("  fill refused with AccountCap, as expected");
  // an unfillable order is refunded by anyone once it has expired (150 slots)
  for (let i = 0; i < 120; i++) {
    await sleep(1_000);
    try { await executeMethod().rpc(); break; } catch (e) { if (!String(e).includes("AccountCap") && !String(e).includes("TooEarly")) throw e; }
    if (!(await connection.getAccountInfo(order))) break;
  }
  assert.ok(!(await connection.getAccountInfo(order)), "the expired order was cleared");
  assert.equal(Number((await getAccount(connection, myUsdc)).amount), usdcBefore, "escrow came back in full");

  step("Open a $5 long at ~2x and fill it");
  await request(0, 2_600_000, 5 * USDC);
  await execute();
  const p = await perps.account.position.fetch(position);
  assert.equal(p.sizeUsd.toNumber(), 5 * USDC);
  const m1 = await perps.account.market.fetch(market);
  const v1 = await perps.account.vault.fetch(vault);
  assert.equal(m1.openPositions, 1);
  assert.equal(v1.netOiTotal.toNumber(), 5 * USDC);
  assert.ok(BigInt(m1.unitsLong.toString()) > 0n);
  console.log(`  filled: size $5, openPositions ${m1.openPositions}, vault.netOiTotal $${v1.netOiTotal.toNumber() / USDC}`);

  step("crank_funding with a writable vault (refreshes the unrealised-profit snapshot)");
  await perps.methods.crankFunding().accountsPartial({ vault, market, curve }).rpc();
  const m2 = await perps.account.market.fetch(market);
  const v2 = await perps.account.vault.fetch(vault);
  assert.equal(v2.unrealisedProfit.toString(), m2.upnlSnap.toString());
  console.log(`  unrealised profit snapshot $${m2.upnlSnap.toNumber() / USDC} (flat price, so about zero)`);

  step("resize_vault is a no-op on a current-size vault");
  await perps.methods.resizeVault().accountsPartial({ payer: me, vault, systemProgram: SystemProgram.programId }).rpc();

  step("Withdrawal request works, completion is gated (24 h delay on this build)");
  await perps.methods.requestWithdrawal(new BN(1_000 * USDC)).accountsPartial({ owner: me, vault, vaultUsdc, lp, request: pda([enc("withdrawal"), me.toBuffer()], perps.programId), systemProgram: SystemProgram.programId }).rpc();

  step("Close the long");
  const before = Number((await getAccount(connection, myUsdc)).amount);
  await request(1, 0, 0);
  await execute();
  const after = Number((await getAccount(connection, myUsdc)).amount);
  const m3 = await perps.account.market.fetch(market);
  const v3 = await perps.account.vault.fetch(vault);
  assert.equal(m3.openPositions, 0);
  assert.equal(m3.oiLong.toNumber(), 0);
  assert.equal(v3.netOiTotal.toNumber(), 0);
  assert.equal(v3.unrealisedProfit.toNumber(), 0);
  console.log(`  closed: $${((after - before) / USDC).toFixed(4)} back; aggregates back to zero`);

  step("Opening batch: launch with a 150-slot window and a dev buy");
  const bMint = Keypair.generate();
  const bCurve = pda([enc("curve"), bMint.publicKey.toBuffer()], launch.programId);
  const bMarket = pda([enc("market"), bMint.publicKey.toBuffer()], perps.programId);
  const bDevLock = pda([enc("dev_lock"), bMint.publicKey.toBuffer()], launch.programId);
  const bVault = getAssociatedTokenAddressSync(bMint.publicKey, bCurve, true);
  await launch.methods
    .createToken({ name: "Ringside Batch", symbol: "RBAT", uri: "https://example.invalid/rbat.json", devBuyLamports: new BN(LAMPORTS_PER_SOL / 10), windowSlots: new BN(150), capBps: 4000 })
    .accountsPartial({
      creator: me, global, mint: bMint.publicKey, curve: bCurve, curveTokenVault: bVault, devLockVault: bDevLock,
      feeRecipient: me, insuranceRecipient: me, tokenProgram: TOKEN_PROGRAM_ID,
      metadata: pda([enc("metadata"), MPL.toBuffer(), bMint.publicKey.toBuffer()], MPL), tokenMetadataProgram: MPL,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
    })
    .signers([bMint])
    .rpc();
  let bc = await launch.account.curve.fetch(bCurve);
  assert.equal(bc.openingStatus, 1, "in the window");
  console.log(`  window ends at slot ${bc.windowEndSlot.toString()}`);

  step("In the window: a curve buy and a perp market are refused");
  await assert.rejects(
    launch.methods
      .buy(new BN(LAMPORTS_PER_SOL / 20), new BN(1))
      .accountsPartial({
        trader: me, global, mint: bMint.publicKey, curve: bCurve, curveTokenVault: bVault, traderTokenAccount: getAssociatedTokenAddressSync(bMint.publicKey, me),
        feeRecipient: me, insuranceRecipient: me, tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
      })
      .rpc(),
    /OpeningWindowOpen/,
  );
  await assert.rejects(
    perps.methods.createMarket().accountsPartial({ payer: me, curve: bCurve, market: bMarket, systemProgram: SystemProgram.programId }).rpc(),
    /OpeningNotCrossed/,
  );

  step("Two more wallets deposit (the creator's dev buy is the first deposit)");
  const buyers = [Keypair.generate(), Keypair.generate()];
  const depositsLamports = [LAMPORTS_PER_SOL / 2, LAMPORTS_PER_SOL / 4];
  const fund = new Transaction();
  for (const b of buyers) fund.add(SystemProgram.transfer({ fromPubkey: me, toPubkey: b.publicKey, lamports: LAMPORTS_PER_SOL }));
  await provider.sendAndConfirm(fund);
  const depositPda = (buyer: PublicKey) => pda([enc("open_dep"), bMint.publicKey.toBuffer(), buyer.toBuffer()], launch.programId);
  for (const [i, b] of buyers.entries()) {
    await launch.methods
      .depositOpen(new BN(depositsLamports[i]))
      .accountsPartial({
        buyer: b.publicKey, global, mint: bMint.publicKey, curve: bCurve, deposit: depositPda(b.publicKey),
        buyerTokenAccount: getAssociatedTokenAddressSync(bMint.publicKey, b.publicKey), tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
      })
      .signers([b])
      .rpc();
  }
  bc = await launch.account.curve.fetch(bCurve);
  assert.equal(bc.batchDepositors.toNumber(), 3);
  console.log(`  batch: ${bc.batchGrossLamports.toNumber() / LAMPORTS_PER_SOL} SOL from ${bc.batchDepositors} wallets`);

  step("Wait for the window to end, then cross");
  while ((await connection.getSlot("confirmed")) < bc.windowEndSlot.toNumber()) await sleep(500);
  await launch.methods.crossOpen().accountsPartial({ global, curve: bCurve, feeRecipient: me, insuranceRecipient: me }).rpc();
  bc = await launch.account.curve.fetch(bCurve);
  assert.notEqual(bc.openingStatus, 1, "crossed");

  step("Claims: each buyer's tokens and refund, and the creator's tokens into the dev lock");
  for (const [i, b] of buyers.entries()) {
    const solBefore = await connection.getBalance(b.publicKey);
    const ata = getAssociatedTokenAddressSync(bMint.publicKey, b.publicKey);
    await launch.methods
      .claimOpen()
      .accountsPartial({
        caller: me, global, curve: bCurve, deposit: depositPda(b.publicKey), buyer: b.publicKey, curveTokenVault: bVault,
        buyerTokenAccount: ata, feeRecipient: me, insuranceRecipient: me, tokenProgram: TOKEN_PROGRAM_ID,
      })
      .rpc();
    const got = Number((await getAccount(connection, ata)).amount);
    assert.ok(got > 0, "tokens claimed");
    assert.equal(await connection.getAccountInfo(depositPda(b.publicKey)), null, "deposit account closed");
    const back = (await connection.getBalance(b.publicKey)) - solBefore;
    console.log(`  buyer ${i + 1}: ${depositsLamports[i] / LAMPORTS_PER_SOL} SOL in, ${(got / 1e6).toLocaleString()} tokens, ${back / LAMPORTS_PER_SOL} SOL back (refund and rent)`);
  }
  await launch.methods
    .claimOpenDev()
    .accountsPartial({ caller: me, global, curve: bCurve, creator: me, curveTokenVault: bVault, devLockVault: bDevLock, feeRecipient: me, insuranceRecipient: me, tokenProgram: TOKEN_PROGRAM_ID })
    .rpc();
  bc = await launch.account.curve.fetch(bCurve);
  assert.ok(bc.devLockedTokens.toNumber() > 0, "dev tokens locked");
  const [shareA, shareB] = await Promise.all(buyers.map(async (b) => Number((await getAccount(connection, getAssociatedTokenAddressSync(bMint.publicKey, b.publicKey))).amount)));
  assert.ok(Math.abs(shareA / shareB - 2) < 1e-6, "pro rata: twice the deposit, twice the tokens");

  step("After the cross: the perp market opens");
  await perps.methods.createMarket().accountsPartial({ payer: me, curve: bCurve, market: bMarket, systemProgram: SystemProgram.programId }).rpc();
  console.log(`  market ${bMarket.toBase58()}`);
  console.log("\nE2E OK");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
