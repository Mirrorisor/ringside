// Wind-down tools for a dead ZK pilot market (devnet, authority key). See "Dead-market policy" in docs/zk-devnet.md.
//   node scripts/zk-market-admin.mjs final-mark  --rpc <url> --program <programId> --keypair <authority keypair path> --market-id N --address <market address> --usd X [--force] [--idl <path>]
//   node scripts/zk-market-admin.mjs close-opens --rpc <url> --program <programId> --keypair <authority keypair path> --market-id N --address <market address> [--idl <path>]
// Every market shares one authority, so a typo'd id would pass the authority check: --address must equal the market PDA of --market-id, and the id, address and current mark are printed.
// final-mark: set_mark at USD price X (mark_q64 = round(X x 2^64)); a price more than 20% away is walked to in bounded steps (--force). A one-off post only (it goes stale after max_mark_age_slots); to HOLD a price use the keeper source `fixed:<usd>`.
//   Refused when X is more than 20% from the current mark (one update; --force walks there in steps), or when the current mark is still fresh, unless --force.
// close-opens: one set_params that sets open_window_slots to the smallest value validate_params accepts (1). It only shortens the fill window of pending opens (an opener then loses the open fee).
//   Every other parameter is re-sent exactly as read from chain (the read must succeed, and the result must pass the TS mirror of validate_params, or nothing is sent).
// Market extension and insurance (wave 3, design §5 and §9):
//   node scripts/zk-market-admin.mjs init-ext      --rpc <url> --program <id> --keypair <authority> (--all | --market-id N --address <market address>) [--idl <path>]
//     Creates ZkMarketExt for the market (or, with --all, for every market of this program whose authority is the keypair and that has none yet).
//     Run it right after a program upgrade that adds the extension: until then set_mark, request_open, fill_open, forfeit, lp_withdraw and set_params fail.
//   node scripts/zk-market-admin.mjs propose-sweep --rpc <url> --program <id> --keypair <authority> --market-id N --address <market address> --amount <USDC base units>
//   node scripts/zk-market-admin.mjs cancel-sweep  ...same flags without --amount
//   node scripts/zk-market-admin.mjs execute-sweep ...same flags without --amount (after the delay, within its window; moves min(amount, cap))
//   node scripts/zk-market-admin.mjs repay         --rpc <url> --program <id> --keypair <any payer> --market-id N --address <market address>  (permissionless)
// Blocking new opens while a market drains (--idl must be the IDL of the build that is DEPLOYED):
//   node scripts/zk-market-admin.mjs block-opens   --rpc <url> --program <id> --keypair <authority> --market-id N --address <market address> [--idl <path>]
//     One set_params with every parameter as read and every tier at 2^48 - 1: all new opens are refused for as long as it stands. Prints the old tiers.
//   node scripts/zk-market-admin.mjs restore-tiers ...same flags --tiers <a>,<b>,<c> (USDC base units, as block-opens printed them; only on a blocked market)
//     Both only print the change unless --yes is given.
// LP capital:
//   node scripts/zk-market-admin.mjs lp-withdraw   --rpc <url> --program <id> --keypair <authority> --market-id N --address <market address> [--amount <USDC base units>] [--idl <path>]
//     Without --amount: everything the program allows (above the payout reserve and the open-interest bound), so every new open is refused.
//   node scripts/zk-market-admin.mjs lp-deposit    ...same flags, --amount required
//     Both use the authority's associated token account for the market's mint.
// Run after `npm run build` (reads dist/). The keypair is the market authority; it is read once, never printed, and refused if it is inside the repository.
import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { AnchorProvider, Wallet } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { BN } from "../dist/perps/anchor.js";
import { zkProgram, marketPda, marketExtPda, setMarkIx, initMarketExtIx, proposeInsuranceSweepIx, cancelInsuranceSweepIx, executeInsuranceSweepIx, repayInsuranceIx, lpWithdrawIx, vaultPda } from "../dist/zk/program.js";
import { usdToMarkQ64 } from "../dist/zk/sources.js";
import { anchorParams, paramsFromAccount } from "../dist/zk/anchor-params.js";
import { MARK_FULL_STEP_SLOTS, planMarkSteps } from "../dist/zk/keeper.js";
import { finalMarkRefusal, markUsd, readKeypairFile, lpWithdrawable, paramsWithTiers, opensBlockedBy, BLOCKING_TIER } from "../dist/zk/admin-guards.js";
import { validateParams } from "../dist/zk/pilot-params.js";

const here = dirname(fileURLToPath(import.meta.url));
const USAGE = "usage: zk-market-admin.mjs final-mark|close-opens|init-ext|propose-sweep|cancel-sweep|execute-sweep|repay|lp-withdraw|lp-deposit|block-opens|restore-tiers --rpc <url> --program <id> --keypair <path> (--market-id N --address <market address> | --all for init-ext) [--usd X] [--amount N] [--tiers a,b,c] [--yes] [--force] [--idl <path>]";
const COMMANDS = ["final-mark", "close-opens", "init-ext", "propose-sweep", "cancel-sweep", "execute-sweep", "repay", "lp-withdraw", "lp-deposit", "block-opens", "restore-tiers"];
const usdc = (v) => `${(Number(BigInt(v.toString())) / 1e6).toFixed(6)} USDC`;
const MIN_OPEN_WINDOW_SLOTS = 1n; // validate_params: open_window_slots >= 1
function parse(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("--")) throw new Error(`unexpected argument ${argv[i]}`);
    if (argv[i] === "--force") { o.force = true; continue; }
    if (argv[i] === "--all") { o.all = true; continue; }
    if (argv[i] === "--yes") { o.yes = true; continue; }
    const v = argv[++i]; if (v === undefined) throw new Error(`${argv[i - 1]} needs a value`);
    o[argv[i - 1].slice(2)] = v;
  }
  return o;
}
const repoRoot = (from) => { for (let d = resolve(from); ; d = dirname(d)) { if (existsSync(resolve(d, ".git"))) return d; if (dirname(d) === d) return null; } };

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!COMMANDS.includes(cmd)) throw new Error(USAGE);
  const f = parse(rest);
  const need = (k) => { if (!f[k]) throw new Error(`--${k} is required`); return f[k]; };
  const rpc = need("rpc"), programId = new PublicKey(need("program")), kpPath = resolve(need("keypair"));
  if (f.all && cmd !== "init-ext") throw new Error("--all is only for init-ext");
  if (f.all) return initExtAll(f, rpc, programId, kpPath);
  if (!/^\d+$/.test(need("market-id")) || Number(f["market-id"]) < 1 || Number(f["market-id"]) > 0xffffffff) throw new Error("--market-id is an integer from 1 to 4294967295");
  const marketId = Number(f["market-id"]);
  const root = repoRoot(process.cwd()) ?? repoRoot(here);
  if (root && (kpPath === root || kpPath.startsWith(root + sep))) throw new Error("refusing a keypair path inside the repository; keep keys outside it");
  const mark = cmd === "final-mark" ? usdToMarkQ64(Number(need("usd"))) : null; // validates the price before anything else
  let signer;
  signer = readKeypairFile(kpPath, "--keypair");
  const idl = JSON.parse(readFileSync(f.idl ?? resolve(here, "../../target/idl/ringside_zk_perps.json"), "utf8"));
  const conn = new Connection(rpc, "confirmed");
  const program = zkProgram(new AnchorProvider(conn, new Wallet(signer), { commitment: "confirmed" }), programId, idl);
  const market = marketPda(programId, marketId);
  if (need("address") !== market.toBase58()) throw new Error(`--address ${f.address.slice(0, 50)} is not market ${marketId} of this program (${market.toBase58()}): nothing sent`);

  let m;
  try { m = await program.account.zkMarket.fetch(market); } catch { throw new Error(`could not read market ${marketId} (${market.toBase58()}) from chain: nothing sent`); }
  if (cmd === "repay") return sendIxs(conn, signer, await repayInsuranceIx(program, { marketId }), `repay_insurance: market ${marketId}`, () => extSummary(program, market));
  if (!m.authority.equals(signer.publicKey)) throw new Error(`market ${marketId} has another authority (${m.authority.toBase58()}): nothing sent`);
  if (cmd === "lp-withdraw" || cmd === "lp-deposit") {
    if (f.amount !== undefined && (!/^\d+$/.test(f.amount) || BigInt(f.amount) <= 0n)) throw new Error("--amount is a positive integer (USDC base units, 6 decimals)");
    const big = (x) => BigInt(x.toString());
    const tokens = getAssociatedTokenAddressSync(m.usdcMint, signer.publicKey);
    const after = async () => `LP capital now ${usdc((await program.account.zkMarket.fetch(market)).lpCapital)}`;
    if (cmd === "lp-deposit") {
      const ix = await program.methods.lpDeposit(new BN(need("amount"))).accountsPartial({ depositor: signer.publicKey, market, vault: vaultPda(programId, market), depositorUsdc: tokens, tokenProgram: TOKEN_PROGRAM_ID }).instruction();
      return sendIxs(conn, signer, [ix], `lp_deposit: market ${marketId} ${usdc(f.amount)}`, after);
    }
    const amount = f.amount !== undefined ? BigInt(f.amount)
      : lpWithdrawable({ lpCapital: big(m.lpCapital), liablePayoutTotal: big(m.liablePayoutTotal), liableTierTotal: big(m.liableTierTotal), maxLev: m.maxLev, oiInsuranceMultBps: big(m.oiInsuranceMultBps) });
    console.log(`market ${marketId}: LP capital ${usdc(m.lpCapital)}, liable accounts ${m.liableAccounts}`);
    if (amount === 0n) { console.log("nothing to withdraw: new opens are already refused"); return; }
    return sendIxs(conn, signer, await lpWithdrawIx(program, { marketId, authority: signer.publicKey, destination: tokens, amount }), `lp_withdraw: market ${marketId} ${usdc(amount)}`, after);
  }
  if (cmd === "block-opens" || cmd === "restore-tiers") {
    const current = m.tiers.map((t) => BigInt(t.toString()));
    const list = cmd === "restore-tiers" ? need("tiers").split(",") : null;
    if (list && (list.length !== 3 || !list.every((t) => /^\d+$/.test(t)))) throw new Error("--tiers is three integers (USDC base units), comma separated: nothing sent");
    const tiers = list ? list.map(BigInt) : [BLOCKING_TIER, BLOCKING_TIER, BLOCKING_TIER];
    if (!list && !opensBlockedBy(tiers, { lpCapital: BigInt(m.lpCapital.toString()), maxLev: m.maxLev, oiInsuranceMultBps: BigInt(m.oiInsuranceMultBps.toString()) }))
      throw new Error(`market ${marketId} has so much LP capital that even the largest tier would open: withdraw some first. Nothing sent`);
    if (tiers.every((t, i) => t === current[i])) { console.log(`market ${marketId}: tiers are already ${tiers.join(",")}`); return; }
    if (list && !current.every((t) => t === BLOCKING_TIER)) throw new Error(`market ${marketId} is not blocked (tiers ${current.join(",")}): nothing sent`);
    console.log(`market ${marketId}: tiers ${current.join(",")} -> ${tiers.join(",")}`);
    if (!list) console.log(`to restore: restore-tiers --market-id ${marketId} --address ${market.toBase58()} --tiers ${current.join(",")}`);
    if (!f.yes) { console.log(`nothing sent: run again with --yes to make this change`); return; }
    const ix = await program.methods.setParams(paramsWithTiers(idl, m, tiers)).accountsPartial({ authority: signer.publicKey, market }).instruction();
    return sendIxs(conn, signer, [ix], `set_params: market ${marketId}`, async () => `tiers now ${(await program.account.zkMarket.fetch(market)).tiers.join(",")}`);
  }
  if (cmd === "init-ext") {
    if (await conn.getAccountInfo(marketExtPda(programId, market), "confirmed")) { console.log(`market ${marketId}: extension already exists`); return; }
    return sendIxs(conn, signer, await initMarketExtIx(program, { marketId, authority: signer.publicKey }), `init_market_ext: market ${marketId}`);
  }
  if (cmd === "propose-sweep") {
    if (!/^\d+$/.test(need("amount")) || BigInt(f.amount) <= 0n) throw new Error("--amount is a positive integer (USDC base units, 6 decimals)");
    console.log(`market ${marketId}: insurance ${usdc(m.insurance)}, proposing a sweep of up to ${usdc(f.amount)} (capped at execution to half the insurance above its floor)`);
    return sendIxs(conn, signer, await proposeInsuranceSweepIx(program, { marketId, authority: signer.publicKey, amount: BigInt(f.amount) }), `propose_insurance_sweep: market ${marketId}`, () => extSummary(program, market));
  }
  if (cmd === "cancel-sweep") return sendIxs(conn, signer, await cancelInsuranceSweepIx(program, { marketId, authority: signer.publicKey }), `cancel_insurance_sweep: market ${marketId}`);
  if (cmd === "execute-sweep") return sendIxs(conn, signer, await executeInsuranceSweepIx(program, { marketId, authority: signer.publicKey }), `execute_insurance_sweep: market ${marketId}`, async () => `insurance now ${usdc((await program.account.zkMarket.fetch(market)).insurance)}`);

  const slot = BigInt(await conn.getSlot("confirmed"));
  console.log(`market ${marketId} ${market.toBase58()}: current mark_q64 ${m.markQ64.toString()} (~${markUsd(BigInt(m.markQ64.toString()))} USD), posted ${slot - BigInt(m.markSlot.toString())} slots ago, open_window_slots ${m.openWindowSlots.toString()}`);
  if (cmd === "final-mark") {
    const why = finalMarkRefusal({ usd: Number(f.usd), currentMarkQ64: BigInt(m.markQ64.toString()), markSlot: BigInt(m.markSlot.toString()), slot, maxMarkAgeSlots: BigInt(m.maxMarkAgeSlots.toString()), force: f.force === true });
    if (why) throw new Error(`refused: ${why}`);
    // The program bounds each set_mark (1% per slot since the last one, 20% at most) and refuses any change in the slot of the last one, so a far
    // target is walked in steps, waiting MARK_FULL_STEP_SLOTS between posts (the first wait counts from the market's own last mark).
    const steps = planMarkSteps(BigInt(m.markQ64.toString()), mark);
    if (steps.length > 1) console.log(`the target is ${steps.length} bounded updates away; waiting ${MARK_FULL_STEP_SLOTS} slots between them`);
    let lastSlot = BigInt(m.markSlot.toString());
    for (const [i, q] of steps.entries()) {
      while (BigInt(await conn.getSlot("confirmed")) < lastSlot + MARK_FULL_STEP_SLOTS) await new Promise((r) => setTimeout(r, 1_000));
      const tx = new Transaction().add(...(await setMarkIx(program, { marketId, authority: signer.publicKey, markQ64: q })));
      const sig = await sendAndConfirmTransaction(conn, tx, [signer], { commitment: "confirmed" });
      lastSlot = BigInt(await conn.getSlot("confirmed")); // at or after the slot the mark was stamped
      console.log(`set_mark ok (${i + 1}/${steps.length}): market ${marketId} mark_q64 ${q} (${sig.slice(0, 8)}...)`);
    }
  } else {
    const P = { ...paramsFromAccount(m), openWindowSlots: MIN_OPEN_WINDOW_SLOTS };
    validateParams(P);
    if (BigInt(m.openWindowSlots.toString()) === MIN_OPEN_WINDOW_SLOTS) { console.log(`market ${marketId}: open_window_slots is already ${MIN_OPEN_WINDOW_SLOTS}`); return; }
    const sig = await program.methods.setParams(anchorParams(P)).accountsPartial({ authority: signer.publicKey, market }).signers([signer]).rpc();
    console.log(`set_params ok: market ${marketId} open_window_slots ${m.openWindowSlots.toString()} -> ${MIN_OPEN_WINDOW_SLOTS} (${sig.slice(0, 8)}...)`);
  }
}
async function sendIxs(conn, signer, ixs, label, after) {
  const sig = await sendAndConfirmTransaction(conn, new Transaction().add(...ixs), [signer], { commitment: "confirmed" });
  console.log(`${label} ok (${sig.slice(0, 8)}...)${after ? `: ${await after()}` : ""}`);
}

async function extSummary(program, market) {
  const x = await program.account.zkMarketExt.fetch(marketExtPda(program.programId, market));
  return `ins_lent ${usdc(x.insLent)}, pending sweep ${usdc(x.sweepAmount)}${x.sweepAmount.toString() !== "0" ? ` (eta ${new Date(Number(x.sweepEta.toString()) * 1000).toISOString()})` : ""}`;
}

/** init-ext --all: every market of the program whose authority is the signer and that has no extension yet (one transaction each). */
async function initExtAll(f, rpc, programId, kpPath) {
  const root = repoRoot(process.cwd()) ?? repoRoot(here);
  if (root && (kpPath === root || kpPath.startsWith(root + sep))) throw new Error("refusing a keypair path inside the repository; keep keys outside it");
  const signer = readKeypairFile(kpPath, "--keypair");
  const idl = JSON.parse(readFileSync(f.idl ?? resolve(here, "../../target/idl/ringside_zk_perps.json"), "utf8"));
  const conn = new Connection(rpc, "confirmed");
  const program = zkProgram(new AnchorProvider(conn, new Wallet(signer), { commitment: "confirmed" }), programId, idl);
  const all = await program.account.zkMarket.all();
  const mine = all.filter((x) => x.account.authority.equals(signer.publicKey)).sort((a, b) => a.account.id - b.account.id);
  console.log(`${all.length} market(s) on the program, ${mine.length} with this authority`);
  let made = 0, failed = 0;
  for (const { publicKey, account } of mine) {
    const id = Number(account.id);
    if (!publicKey.equals(marketPda(programId, id))) { console.log(`market ${id}: ${publicKey.toBase58()} is not its PDA, skipped`); continue; }
    if (await conn.getAccountInfo(marketExtPda(programId, publicKey), "confirmed")) { console.log(`market ${id}: extension already exists`); continue; }
    try { await sendIxs(conn, signer, await initMarketExtIx(program, { marketId: id, authority: signer.publicKey }), `init_market_ext: market ${id}`); made++; }
    catch (e) { failed++; console.log(`market ${id}: init_market_ext failed (${e instanceof Error ? e.message.split("\n")[0] : "error"})`); }
  }
  console.log(`created ${made}, failed ${failed}`);
  if (failed) process.exitCode = 1;
}

main().catch((e) => { console.error(e instanceof Error ? e.message.split("\n")[0] : "error"); process.exit(1); });
