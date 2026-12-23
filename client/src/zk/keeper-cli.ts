/**
 * ZK keeper CLI.  node dist/zk/keeper-cli.js --rpc <url> --program <id> --keypair <path outside the repo> --sources 1:hl:SOL,2:hl:BTC,3:hl:ETH,4:paper:<mint> [--interval 10]
 * Serves every market in --sources (env fallback ZK_MARKET_SOURCES) with ONE program-account scan per pass and one batched set_mark transaction.
 * Old form still works: `--market 1 --mark-bot` is `--sources 1:hl:SOL`; `--market 1` alone keeps the market but posts no marks.
 * Prices: Hyperliquid mids (HL_API_URL overrides the endpoint; https, or http on localhost) and the paper service (ZK_PAPER_URL, default http://social:8791).
 * Pyth-priced markets are listed as `N:pyth:<feed id>` (0x and 64 hex digits, checked against the market's own feed): nothing is posted for them; the
 * keeper reads each one's Pyth feed account and passes it to every instruction that needs a price. Pyth markets need PYTH_API_KEY (HERMES_URL
 * overrides the endpoint): the keeper refuses to start without it, and pushes a fresh update when the feed is over 15 s old or a request is
 * waiting for a newer price, since fills and forfeits take a price at most 30 s old.
 * The tester faucet is NOT served here: it runs as its own process (faucet-cli.ts, compose service `zk-faucet`), so the public faucet endpoint
 * never shares a process with this key, the market authority. `--faucet` / ZK_FAUCET=1 are accepted and only logged (an older zk.env keeps working).
 * Every action is sent on its own. ZK_KEEPER_BATCH=1 lets due fills and sweeps share transactions (keeper-batch.ts).
 * With that on, ZK_KEEPER_V1=1 sends the shared ones as v1 transactions (more actions each); off by default, and only for a cluster known to take them.
 * Logs actions with short account ids only. The keypair is read once and never printed.
 * `--pyth-cleanup`: closes receiver accounts (posted Pyth updates and their VAAs) this key left open, then exits. With PYTH_API_KEY set the
 * keeper also does this at startup and hourly, so an interrupted post never keeps its rent.
 */
import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { AnchorProvider, Wallet } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction } from "@solana/spl-token";
import { zkProgram } from "./program.js";
import { KeeperBackoff, KeeperMemory, KeeperUsdcAccounts, loadKeeperKeypair, MultiMarkBot, PythFeedPusher, defaultFeeds, fetchMarkets, afterMarksPosted, chainClock, pythKeyProblem, checkKeyProblem, resolveSources, runPass, scanZk, sendMarks } from "./keeper.js";
import { keeperBatchOn, keeperV1Options } from "./keeper-batch.js";
import { closeLeftoverPythAccounts, hermesFeedPoster, hermesHistory, historicalPoster } from "./pythpush.js";

function parse(argv: string[]) {
  const o: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) throw new Error(`unexpected argument ${a}`);
    const k = a.slice(2);
    if (k === "mark-bot" || k === "faucet" || k === "pyth-cleanup") o[k] = true;
    else { const v = argv[++i]; if (v === undefined) throw new Error(`--${k} needs a value`); o[k] = v; }
  }
  return o;
}
const repoRoot = (from: string): string | null => { for (let d = resolve(from); ; d = dirname(d)) { if (existsSync(resolve(d, ".git"))) return d; if (dirname(d) === d) return null; } };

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
  // Cleanup only: reads nothing else and sends nothing but closes of accounts this key posted.
  if (f["pyth-cleanup"] === true) { await closeLeftoverPythAccounts(conn, signer, log); return; }

  const first = await fetchMarkets(conn, program, marketIds);
  const keyProblem = pythKeyProblem(sources, first.markets, process.env.PYTH_API_KEY);
  if (keyProblem) throw new Error(keyProblem);
  const checkProblem = checkKeyProblem(sources, process.env);
  if (checkProblem) throw new Error(checkProblem);
  for (const id of first.missing) log(`market ${id}: not found on chain yet (skipped until it exists)`);
  // The keeper's reward account of each market's mint: made for the markets found now, and for any market that appears later (checked every pass).
  const rewards = new KeeperUsdcAccounts({
    owner: signer.publicKey, log,
    create: async (mint, ata) => { await sendAndConfirmTransaction(conn, new Transaction().add(createAssociatedTokenAccountIdempotentInstruction(signer.publicKey, ata, signer.publicKey, mint)), [signer], { commitment: "confirmed" }); },
  });
  await rewards.ensure(first.markets.values());
  const hl = process.env.HL_API_URL?.trim();
  if (hl) { const u = new URL(hl); if (u.protocol !== "https:" && !(u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1"))) throw new Error("HL_API_URL must be https (http only for localhost)"); }
  const paperUrl = process.env.ZK_PAPER_URL?.trim() || "http://social:8791";
  const posting = [...sources.values()].filter((s) => s.kind !== "pyth").length; // pyth markets are read on chain, never posted
  const bot = posting ? new MultiMarkBot({
    sources, signer: signer.publicKey, log, ...defaultFeeds({ hlUrl: hl || undefined, paperUrl, pythApiKey: process.env.PYTH_API_KEY?.trim() || undefined, hermesUrl: process.env.HERMES_URL?.trim() || undefined, jupApiKey: process.env.JUPITER_API_KEY?.trim() || undefined }),
    send: async (marks) => { await sendMarks(conn, program, signer, marks, log); },
  }) : null;
  const pythKey = process.env.PYTH_API_KEY?.trim();
  const hermesUrl = process.env.HERMES_URL?.trim();
  if (hermesUrl && new URL(hermesUrl).protocol !== "https:") throw new Error("HERMES_URL must be https");
  const pusher = pythKey ? new PythFeedPusher({ post: hermesFeedPoster(conn, signer, { apiKey: pythKey, hermesUrl: hermesUrl || undefined }), log }) : null;
  for (const [id, s] of sources) if ((s.kind === "hl" || s.kind === "paper") && !s.check) log(`market ${id} has no check source: posted UNCHECKED (OC-04)`);
  log(`keeper up: ${marketIds.length} market${marketIds.length === 1 ? "" : "s"} [${marketIds.join(",")}]${bot ? ` + mark-bot (devnet, ${posting} source${posting === 1 ? "" : "s"}, ${[...sources.values()].filter((s) => (s.kind === "hl" || s.kind === "paper") && s.check).length} with a check source)` : ""}, every ${interval}s`);

  if (f.faucet === true || process.env.ZK_FAUCET === "1") log("faucet: not served by the keeper; it runs as its own service (zk-faucet)");

  let stop = false;
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => { stop = true; log(`${sig}: stopping after this pass`); setTimeout(() => process.exit(0), 3_000).unref(); });
  const backoff = new KeeperBackoff();
  // OC-07 / ZKP-05: Pyth fill prices and in-range evidence come from Hermes history and are posted through the receiver.
  const pyth = pythKey ? { hermes: hermesHistory({ apiKey: pythKey, hermesUrl: hermesUrl || undefined }), post: historicalPoster(conn, signer, log) } : undefined;
  let lastCleanup = 0;
  const memory = new KeeperMemory();
  // resolve_stuck_open is the market authority's backstop; run only with ZK_RESOLVE_STUCK=1 and the authority key.
  const resolveStuck = process.env.ZK_RESOLVE_STUCK === "1";
  const warned = new Set<string>();
  while (!stop) {
    if (pyth && Date.now() - lastCleanup > 3_600_000) {
      lastCleanup = Date.now();
      try { await closeLeftoverPythAccounts(conn, signer, log); } catch (e) { log(`pyth cleanup error: ${e instanceof Error ? e.message.split("\n")[0] : "error"}`); }
    }
    try {
      let scan = await scanZk(conn, program, marketIds);
      await rewards.ensure(scan.markets.values()); // a market created after startup gets its reward account before its first forfeit
      let posted = bot ? (await bot.tick(scan.markets, scan.slot)).posted.length > 0 : false;
      const hasPyth = [...scan.markets.values()].some((m) => m.priceSource?.kind === "pyth");
      if (pusher) { if ((await pusher.tick(scan)).length) posted = true; }
      else if (hasPyth && !warned.has("pythkey")) { warned.add("pythkey"); log("pyth: a market turned Pyth-priced after startup and PYTH_API_KEY is not set: its fills and forfeits will stall; set the key and restart"); }
      if (posted) {
        // The marks (or Pyth updates) just posted, for the plan (one getMultipleAccountsInfo, no second scan), with a slot read after them.
        scan = await afterMarksPosted(scan, () => fetchMarkets(conn, program, marketIds), () => chainClock(conn));
      }
      const rs = await runPass(conn, program, scan, signer, { log, backoff, sources, pyth, memory, resolveStuck, batch: keeperBatchOn(process.env), v1: keeperV1Options(process.env, rpc) }, warned);
      let sent = 0, noops = 0, failed = 0, planned = 0;
      for (const r of rs.values()) { sent += r.sent; noops += r.noops; failed += r.failed; planned += r.planned.length; }
      if (planned) log(`pass: ${sent} sent, ${noops} noop, ${failed} failed`);
    } catch (e) { log(`pass error: ${e instanceof Error ? e.message.split("\n")[0] : "error"}`); }
    await new Promise((r) => setTimeout(r, interval * 1000));
  }
}
main().catch((e) => { console.error(e instanceof Error ? e.message : "error"); process.exit(1); });
