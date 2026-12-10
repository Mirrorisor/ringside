// Initialises a ZK pilot market (Authority price source) with a tier's documented params and seeds LP capital. Idempotent.
//   node scripts/zk-devnet-init.mjs --rpc <url> --program <programId> --keypair <authority keypair path> --mint <usdc-like mint>
//        [--market-id <u32, default 1>] [--tier major|memecoin, default major] [--params-file <json>] [--lp-amount <whole USDC, default 1000000 major / 300000 memecoin>] [--coin <label for the printed ZK_MARKETS line, default SOL>] [--idl <path>]
// --params-file is a JSON object whose fields override the tier preset (bigint fields as numbers or decimal strings); the result is checked by the TS mirror of the
// program's validate_params before anything is sent.
// Run after `npm run build` (reads dist/). The keypair is the market authority (also the mint authority in the runbook); it is read once and never printed.
// If the market already exists the script does not re-initialise it; it only tops LP capital up to --lp-amount when the market has none yet.
import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { AnchorProvider, Wallet } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAccount, getAssociatedTokenAddressSync, getMint } from "@solana/spl-token";
import { BN } from "../dist/perps/anchor.js";
import { zkProgram, marketPda, vaultPda } from "../dist/zk/program.js";
import { TIER_PARAMS, TIER_LP_USDC, PILOT_MARKET_ID, mergeParams, validateParams, zkMarketsEntry } from "../dist/zk/pilot-params.js";

const here = dirname(fileURLToPath(import.meta.url));
function parse(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("--")) throw new Error(`unexpected argument ${argv[i]}`);
    const v = argv[++i]; if (v === undefined) throw new Error(`${argv[i - 1]} needs a value`);
    o[argv[i - 1].slice(2)] = v;
  }
  return o;
}
const repoRoot = (from) => { for (let d = resolve(from); ; d = dirname(d)) { if (existsSync(resolve(d, ".git"))) return d; if (dirname(d) === d) return null; } };

/** The `initMarket` params argument (anchor camelCase, BN for u64/i64/u128). */
export function anchorParams(P) {
  const bn = (x) => new BN(String(x));
  return {
    priceSource: { authority: {} }, maxMarkAgeSlots: bn(P.maxMarkAgeSlots), ratePerHour: bn(P.ratePerHour), maxRatePerHour: bn(P.maxRatePerHour),
    rangeLifetimeSecs: bn(P.rangeLifetimeSecs), rangeWidthsBps: [...P.rangeWidthsBps], graceSlots: bn(P.graceSlots), fillDelaySlots: bn(P.fillDelaySlots),
    claimWindowSecs: bn(P.claimWindowSecs), settleWindowSecs: bn(P.settleWindowSecs), bandBps: P.bandBps, maintBps: P.maintBps, maxLev: P.maxLev,
    maxNotional: bn(P.maxNotional), maxPayoutMult: P.maxPayoutMult, tiers: P.tiers.map(bn), openFee: bn(P.openFee), closeFee: bn(P.closeFee),
    keeperReward: bn(P.keeperReward), forfeitPenaltyBps: P.forfeitPenaltyBps, minPrivatePositions: P.minPrivatePositions,
    oiInsuranceMultBps: P.oiInsuranceMultBps, refreshSlackSecs: bn(P.refreshSlackSecs), openWindowSlots: bn(P.openWindowSlots),
  };
}
const usdc = (x) => `${(Number(x) / 1e6).toLocaleString("en-US")} USDC`;

async function main() {
  const f = parse(process.argv.slice(2));
  const need = (k) => { if (!f[k]) throw new Error(`--${k} is required`); return f[k]; };
  const rpc = need("rpc"), programId = new PublicKey(need("program")), mint = new PublicKey(need("mint")), kpPath = resolve(need("keypair"));
  const tier = f.tier ?? "major";
  if (!Object.hasOwn(TIER_PARAMS, tier)) throw new Error("--tier is major or memecoin");
  let P = TIER_PARAMS[tier];
  if (f["params-file"]) P = mergeParams(P, JSON.parse(readFileSync(resolve(f["params-file"]), "utf8")));
  validateParams(P);
  if (!/^\d+$/.test(f["lp-amount"] ?? "1")) throw new Error("--lp-amount is whole USDC (an integer)");
  const marketId = f["market-id"] === undefined ? PILOT_MARKET_ID : Number(f["market-id"]);
  if (!/^\d+$/.test(f["market-id"] ?? "1") || !Number.isInteger(marketId) || marketId < 1 || marketId > 0xffffffff) throw new Error("--market-id is an integer from 1 to 4294967295");
  const coin = f.coin ?? "SOL";
  zkMarketsEntry("x", coin); // validates the label before anything is sent
  const lpUsdc = BigInt(f["lp-amount"] ?? TIER_LP_USDC[tier]);
  const root = repoRoot(process.cwd()) ?? repoRoot(here);
  if (root && (kpPath === root || kpPath.startsWith(root + sep))) throw new Error("refusing a keypair path inside the repository; keep keys outside it");
  const signer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(kpPath, "utf8"))));
  const idl = JSON.parse(readFileSync(f.idl ?? resolve(here, "../../target/idl/ringside_zk_perps.json"), "utf8"));
  const conn = new Connection(rpc, "confirmed");
  const program = zkProgram(new AnchorProvider(conn, new Wallet(signer), { commitment: "confirmed" }), programId, idl);

  if (!(await conn.getAccountInfo(programId))?.executable) throw new Error(`program ${programId.toBase58()} is not deployed on ${new URL(rpc).host}`);
  const m = await getMint(conn, mint);
  if (m.decimals !== 6) throw new Error(`mint has ${m.decimals} decimals; the pilot expects a 6-decimal USDC-like mint`);
  const market = marketPda(programId, marketId), vault = vaultPda(programId, market);
  const authorityUsdc = getAssociatedTokenAddressSync(mint, signer.publicKey);
  const accounts = { authority: signer.publicKey, market, usdcMint: mint, vault, tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId };

  let existing = null;
  try { existing = await program.account.zkMarket.fetch(market); } catch { /* not initialised */ }
  if (existing) {
    if (!existing.authority.equals(signer.publicKey)) throw new Error(`market ${market.toBase58()} exists with another authority (${existing.authority.toBase58()})`);
    if (!existing.usdcMint.equals(mint)) throw new Error(`market ${market.toBase58()} exists with another mint (${existing.usdcMint.toBase58()})`);
    console.log(`market ${marketId} already initialised: skipping init_market`);
  } else {
    const sig = await program.methods.initMarket(marketId, anchorParams(P)).accountsPartial(accounts).signers([signer]).rpc();
    console.log(`init_market ok (${sig.slice(0, 8)}...)`);
    existing = await program.account.zkMarket.fetch(market);
  }

  if (existing.lpCapital.isZero() && lpUsdc > 0n) {
    const amount = lpUsdc * 1_000_000n;
    const bal = (await getAccount(conn, authorityUsdc).catch(() => null))?.amount ?? 0n;
    if (bal < amount) throw new Error(`authority's token account ${authorityUsdc.toBase58()} holds ${usdc(bal)}, need ${usdc(amount)} (spl-token mint it first, see docs/zk-devnet.md)`);
    const sig = await program.methods.lpDeposit(new BN(amount.toString())).accountsPartial({
      depositor: signer.publicKey, market, vault, depositorUsdc: authorityUsdc, tokenProgram: TOKEN_PROGRAM_ID,
    }).signers([signer]).rpc();
    console.log(`lp_deposit ok: ${usdc(amount)} (${sig.slice(0, 8)}...)`);
  } else console.log(`LP capital already ${usdc(existing.lpCapital.toString())}: skipping lp_deposit`);

  const mk = await program.account.zkMarket.fetch(market);
  console.log("\nmarket address : " + market.toBase58());
  console.log("vault          : " + vault.toBase58());
  console.log("program        : " + programId.toBase58());
  console.log("authority      : " + signer.publicKey.toBase58() + "  (the mark-bot / keeper must use this keypair)");
  console.log("usdc mint      : " + mint.toBase58());
  console.log("lp capital     : " + usdc(mk.lpCapital.toString()));
  console.log(`tier           : ${tier}`);
  console.log("\nparams (on chain):");
  const show = (k, v) => console.log(`  ${k.padEnd(20)} ${v}`);
  show("priceSource", Object.keys(mk.priceSource)[0]);
  for (const k of ["maxMarkAgeSlots", "ratePerHour", "maxRatePerHour", "rangeLifetimeSecs", "graceSlots", "fillDelaySlots", "claimWindowSecs", "settleWindowSecs",
    "bandBps", "maintBps", "maxLev", "maxNotional", "maxPayoutMult", "openFee", "closeFee", "keeperReward", "forfeitPenaltyBps", "minPrivatePositions",
    "oiInsuranceMultBps", "refreshSlackSecs", "openWindowSlots"]) show(k, mk[k].toString());
  show("rangeWidthsBps", mk.rangeWidthsBps.join(" / "));
  show("tiers", mk.tiers.map((t) => usdc(t.toString())).join(" / "));
  console.log("\nweb env: VITE_ZK_PROGRAM_ID=" + programId.toBase58() + " VITE_ZK_MARKET=" + marketId);
  console.log("social env (only to turn on the social ZK routes): ZK_MARKETS=" + zkMarketsEntry(market.toBase58(), coin));
}
main().catch((e) => { console.error(e instanceof Error ? e.message.split("\n")[0] : "error"); process.exit(1); });
