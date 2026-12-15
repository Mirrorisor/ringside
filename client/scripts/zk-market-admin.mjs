// Wind-down tools for a dead ZK pilot market (devnet, authority key). See "Dead-market policy" in docs/zk-devnet.md.
//   node scripts/zk-market-admin.mjs final-mark  --rpc <url> --program <programId> --keypair <authority keypair path> --market-id N --address <market address> --usd X [--force] [--idl <path>]
//   node scripts/zk-market-admin.mjs close-opens --rpc <url> --program <programId> --keypair <authority keypair path> --market-id N --address <market address> [--idl <path>]
// Every market shares one authority, so a typo'd id would pass the authority check: --address must equal the market PDA of --market-id, and the id, address and current mark are printed.
// final-mark: set_mark at USD price X (mark_q64 = round(X x 2^64)); a price more than 20% away is walked to in bounded steps (--force). A one-off post only (it goes stale after max_mark_age_slots); to HOLD a price use the keeper source `fixed:<usd>`.
//   Refused when X is more than 20% from the current mark (one update; --force walks there in steps), or when the current mark is still fresh, unless --force.
// close-opens: one set_params that sets open_window_slots to the smallest value validate_params accepts (1). It only shortens the fill window of pending opens (an opener then loses the open fee).
//   Every other parameter is re-sent exactly as read from chain (the read must succeed, and the result must pass the TS mirror of validate_params, or nothing is sent).
// Run after `npm run build` (reads dist/). The keypair is the market authority; it is read once, never printed, and refused if it is inside the repository.
import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { AnchorProvider, Wallet } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { zkProgram, marketPda, setMarkIx } from "../dist/zk/program.js";
import { usdToMarkQ64 } from "../dist/zk/sources.js";
import { anchorParams, paramsFromAccount } from "../dist/zk/anchor-params.js";
import { MARK_FULL_STEP_SLOTS, planMarkSteps } from "../dist/zk/keeper.js";
import { finalMarkRefusal, markUsd, readKeypairFile } from "../dist/zk/admin-guards.js";
import { validateParams } from "../dist/zk/pilot-params.js";

const here = dirname(fileURLToPath(import.meta.url));
const USAGE = "usage: zk-market-admin.mjs final-mark|close-opens --rpc <url> --program <id> --keypair <path> --market-id N --address <market address> [--usd X] [--force] [--idl <path>]";
const MIN_OPEN_WINDOW_SLOTS = 1n; // validate_params: open_window_slots >= 1
function parse(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("--")) throw new Error(`unexpected argument ${argv[i]}`);
    if (argv[i] === "--force") { o.force = true; continue; }
    const v = argv[++i]; if (v === undefined) throw new Error(`${argv[i - 1]} needs a value`);
    o[argv[i - 1].slice(2)] = v;
  }
  return o;
}
const repoRoot = (from) => { for (let d = resolve(from); ; d = dirname(d)) { if (existsSync(resolve(d, ".git"))) return d; if (dirname(d) === d) return null; } };

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd !== "final-mark" && cmd !== "close-opens") throw new Error(USAGE);
  const f = parse(rest);
  const need = (k) => { if (!f[k]) throw new Error(`--${k} is required`); return f[k]; };
  const rpc = need("rpc"), programId = new PublicKey(need("program")), kpPath = resolve(need("keypair"));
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
  if (!m.authority.equals(signer.publicKey)) throw new Error(`market ${marketId} has another authority (${m.authority.toBase58()}): nothing sent`);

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
main().catch((e) => { console.error(e instanceof Error ? e.message.split("\n")[0] : "error"); process.exit(1); });
