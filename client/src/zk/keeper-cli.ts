/**
 * ZK keeper CLI.  node dist/zk/keeper-cli.js --rpc <url> --program <id> --market 1 --keypair <path outside the repo> [--mark-bot] [--interval 5]
 * Mark-bot price: Hyperliquid mid for SOL; HL_API_URL (same variable as the paper service) overrides the endpoint (https, or http on localhost for a staged source).
 * Logs actions with short account ids only. The keypair is read once and never printed.
 */
import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { AnchorProvider, Wallet } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { zkProgram, marketPda } from "./program.js";
import { runOnce, KeeperBackoff, makeMarkBot, marketView, hyperliquidSolUsd } from "./keeper.js";

function parse(argv: string[]) {
  const o: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) throw new Error(`unexpected argument ${a}`);
    const k = a.slice(2);
    if (k === "mark-bot") o[k] = true;
    else { const v = argv[++i]; if (v === undefined) throw new Error(`--${k} needs a value`); o[k] = v; }
  }
  return o;
}
const repoRoot = (from: string): string | null => { for (let d = resolve(from); ; d = dirname(d)) { if (existsSync(resolve(d, ".git"))) return d; if (dirname(d) === d) return null; } };

async function main() {
  const f = parse(process.argv.slice(2));
  const need = (k: string) => { const v = f[k]; if (typeof v !== "string") throw new Error(`--${k} is required`); return v; };
  const rpc = need("rpc"), programId = new PublicKey(need("program")), marketId = Number(need("market")), kp = resolve(need("keypair"));
  const interval = Number(f.interval ?? 5);
  if (!Number.isInteger(marketId) || marketId < 0 || !(interval > 0)) throw new Error("bad --market or --interval");
  const root = repoRoot(process.cwd()) ?? repoRoot(dirname(fileURLToPath(import.meta.url)));
  if (root && (kp === root || kp.startsWith(root + sep))) throw new Error("refusing a keypair path inside the repository; keep keys outside it");
  const signer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(kp, "utf8"))));
  const idlPath = typeof f.idl === "string" ? f.idl : resolve(dirname(fileURLToPath(import.meta.url)), "../../../target/idl/ringside_zk_perps.json");
  const idl = JSON.parse(readFileSync(idlPath, "utf8"));
  const conn = new Connection(rpc, "confirmed");
  const program = zkProgram(new AnchorProvider(conn, new Wallet(signer), { commitment: "confirmed" }), programId, idl);
  const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`);

  const mv = marketView(await (program.account as any).zkMarket.fetch(marketPda(programId, marketId)));
  const keeperUsdc = getAssociatedTokenAddressSync(mv.usdcMint, signer.publicKey);
  await sendAndConfirmTransaction(conn, new Transaction().add(createAssociatedTokenAccountIdempotentInstruction(signer.publicKey, keeperUsdc, signer.publicKey, mv.usdcMint)), [signer]);
  const hl = process.env.HL_API_URL?.trim();
  if (hl) { const u = new URL(hl); if (u.protocol !== "https:" && !(u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1"))) throw new Error("HL_API_URL must be https (http only for localhost)"); }
  const bot = f["mark-bot"] ? makeMarkBot(conn, program, marketId, signer, { log, ...(hl ? { fetchUsd: () => hyperliquidSolUsd(hl) } : {}) }) : null;
  if (bot && !mv.authority?.equals(signer.publicKey)) throw new Error("--mark-bot needs the market authority's keypair");
  log(`keeper up: market ${marketId}${bot ? " + mark-bot (devnet)" : ""}, every ${interval}s`);

  let stop = false;
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => { stop = true; log(`${sig}: stopping after this pass`); setTimeout(() => process.exit(0), 3_000).unref(); });
  const backoff = new KeeperBackoff();
  while (!stop) {
    try {
      if (bot) await bot.tick();
      const r = await runOnce(conn, program, marketId, signer, { keeperUsdc, log, backoff });
      if (r.planned.length) log(`pass: ${r.sent} sent, ${r.noops} noop, ${r.failed} failed`);
    } catch (e) { log(`pass error: ${e instanceof Error ? e.message.split("\n")[0] : "error"}`); }
    await new Promise((r) => setTimeout(r, interval * 1000));
  }
}
main().catch((e) => { console.error(e instanceof Error ? e.message : "error"); process.exit(1); });
