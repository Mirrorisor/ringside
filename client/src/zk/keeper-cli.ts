/**
 * ZK keeper CLI.  node dist/zk/keeper-cli.js --rpc <url> --program <id> --keypair <path outside the repo> --sources 1:hl:SOL,2:hl:BTC,3:hl:ETH,4:paper:<mint> [--interval 10]
 * Serves every market in --sources (env fallback ZK_MARKET_SOURCES) with ONE program-account scan per pass and one batched set_mark transaction.
 * Old form still works: `--market 1 --mark-bot` is `--sources 1:hl:SOL`; `--market 1` alone keeps the market but posts no marks.
 * Prices: Hyperliquid mids (HL_API_URL overrides the endpoint; https, or http on localhost) and the paper service (ZK_PAPER_URL, default http://social:8791).
 * Faucet (devnet testers): `--faucet` or ZK_FAUCET=1 also serves POST /zk-faucet/claim and GET /zk-faucet/status on ZK_FAUCET_PORT (default 8792, compose network only);
 * key at ZK_FAUCET_KEYPAIR (default /run/zk/faucet.json), claims in ZK_FAUCET_CLAIMS (default /data/zk-faucet/claims.json), mint ZK_FAUCET_MINT (default: the markets' USDC mint).
 * A faucet that cannot start is logged in one line and the keeper carries on without it.
 * Logs actions with short account ids only. The keypair is read once and never printed.
 */
import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { AnchorProvider, Wallet } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { zkProgram } from "./program.js";
import { Faucet } from "./faucet.js";
import { createFaucetServer, loadFaucetKeypair, solanaFaucetChain } from "./faucet-server.js";
import { KeeperBackoff, loadKeeperKeypair, MultiMarkBot, defaultFeeds, fetchMarkets, afterMarksPosted, chainClock, resolveSources, runPass, scanZk, sendMarks } from "./keeper.js";

function parse(argv: string[]) {
  const o: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) throw new Error(`unexpected argument ${a}`);
    const k = a.slice(2);
    if (k === "mark-bot" || k === "faucet") o[k] = true;
    else { const v = argv[++i]; if (v === undefined) throw new Error(`--${k} needs a value`); o[k] = v; }
  }
  return o;
}
const repoRoot = (from: string): string | null => { for (let d = resolve(from); ; d = dirname(d)) { if (existsSync(resolve(d, ".git"))) return d; if (dirname(d) === d) return null; } };

async function startFaucet(conn: Connection, markets: Map<number, { usdcMint: PublicKey }>, log: (m: string) => void) {
  try {
    const keyPath = resolve(process.env.ZK_FAUCET_KEYPAIR?.trim() || "/run/zk/faucet.json");
    const root = repoRoot(process.cwd()) ?? repoRoot(dirname(fileURLToPath(import.meta.url)));
    if (root && (keyPath === root || keyPath.startsWith(root + sep))) throw new Error("faucet keypair path is inside the repository");
    const kp = loadFaucetKeypair(keyPath);
    const envMint = process.env.ZK_FAUCET_MINT?.trim();
    const mint = envMint ? new PublicKey(envMint) : [...markets.values()][0]?.usdcMint;
    if (!mint) throw new Error("no USDC mint: set ZK_FAUCET_MINT or wait until a market exists");
    const port = Number(process.env.ZK_FAUCET_PORT ?? 8792);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("bad ZK_FAUCET_PORT");
    const faucet = new Faucet({ chain: solanaFaucetChain(conn, kp, mint), storePath: resolve(process.env.ZK_FAUCET_CLAIMS?.trim() || "/data/zk-faucet/claims.json"), log });
    await faucet.reconcile(); // settle anything left pending by a crash before taking requests
    const server = createFaucetServer({ faucet, log });
    server.listen(port, "0.0.0.0");
    setInterval(() => { faucet.reconcile().catch(() => log("faucet: reconcile error")); }, 60_000).unref();
    log(`faucet up on :${port} (faucet ${kp.publicKey.toBase58().slice(0, 4)}.., mint ${mint.toBase58().slice(0, 4)}..)`);
    return server;
  } catch (e) {
    log(`faucet NOT started: ${e instanceof Error ? e.message.split("\n")[0] : "error"}`);
    return null;
  }
}

async function main() {
  const f = parse(process.argv.slice(2));
  const need = (k: string) => { const v = f[k]; if (typeof v !== "string") throw new Error(`--${k} is required`); return v; };
  const rpc = need("rpc"), programId = new PublicKey(need("program")), kp = resolve(need("keypair"));
  const interval = Number(f.interval ?? 10);
  if (!(interval > 0)) throw new Error("bad --interval");
  const { sources, marketIds } = resolveSources(f, process.env);
  const root = repoRoot(process.cwd()) ?? repoRoot(dirname(fileURLToPath(import.meta.url)));
  if (root && (kp === root || kp.startsWith(root + sep))) throw new Error("refusing a keypair path inside the repository; keep keys outside it");
  const signer = loadKeeperKeypair(kp);
  const idlPath = typeof f.idl === "string" ? f.idl : resolve(dirname(fileURLToPath(import.meta.url)), "../../../target/idl/ringside_zk_perps.json");
  const idl = JSON.parse(readFileSync(idlPath, "utf8"));
  const conn = new Connection(rpc, "confirmed");
  const program = zkProgram(new AnchorProvider(conn, new Wallet(signer), { commitment: "confirmed" }), programId, idl);
  const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`);

  const first = await fetchMarkets(conn, program, marketIds);
  for (const id of first.missing) log(`market ${id}: not found on chain yet (skipped until it exists)`);
  for (const mint of new Set([...first.markets.values()].map((m) => m.usdcMint.toBase58()))) {
    const m = new PublicKey(mint);
    await sendAndConfirmTransaction(conn, new Transaction().add(createAssociatedTokenAccountIdempotentInstruction(signer.publicKey, getAssociatedTokenAddressSync(m, signer.publicKey), signer.publicKey, m)), [signer]);
  }
  const hl = process.env.HL_API_URL?.trim();
  if (hl) { const u = new URL(hl); if (u.protocol !== "https:" && !(u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1"))) throw new Error("HL_API_URL must be https (http only for localhost)"); }
  const paperUrl = process.env.ZK_PAPER_URL?.trim() || "http://social:8791";
  const bot = sources.size ? new MultiMarkBot({
    sources, signer: signer.publicKey, log, ...defaultFeeds({ hlUrl: hl || undefined, paperUrl }),
    send: async (marks) => { await sendMarks(conn, program, signer, marks, log); },
  }) : null;
  log(`keeper up: ${marketIds.length} market${marketIds.length === 1 ? "" : "s"} [${marketIds.join(",")}]${bot ? ` + mark-bot (devnet, ${sources.size} source${sources.size === 1 ? "" : "s"})` : ""}, every ${interval}s`);

  const faucetServer = (f.faucet === true || process.env.ZK_FAUCET === "1") ? await startFaucet(conn, first.markets, log) : null;

  let stop = false;
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => { stop = true; faucetServer?.close(); log(`${sig}: stopping after this pass`); setTimeout(() => process.exit(0), 3_000).unref(); });
  const backoff = new KeeperBackoff();
  const warned = new Set<string>();
  while (!stop) {
    try {
      let scan = await scanZk(conn, program, marketIds);
      if (bot && (await bot.tick(scan.markets)).posted.length) {
        // The marks just posted, for the plan (one getMultipleAccountsInfo, no second scan), with a slot read after them.
        scan = await afterMarksPosted(scan, () => fetchMarkets(conn, program, marketIds), () => chainClock(conn));
      }
      const rs = await runPass(conn, program, scan, signer, { log, backoff }, warned);
      let sent = 0, noops = 0, failed = 0, planned = 0;
      for (const r of rs.values()) { sent += r.sent; noops += r.noops; failed += r.failed; planned += r.planned.length; }
      if (planned) log(`pass: ${sent} sent, ${noops} noop, ${failed} failed`);
    } catch (e) { log(`pass error: ${e instanceof Error ? e.message.split("\n")[0] : "error"}`); }
    await new Promise((r) => setTimeout(r, interval * 1000));
  }
}
main().catch((e) => { console.error(e instanceof Error ? e.message : "error"); process.exit(1); });
