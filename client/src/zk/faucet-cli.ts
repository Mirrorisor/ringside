/**
 * ZK devnet tester faucet, in its OWN process (compose service `zk-faucet`).
 *   node dist/zk/faucet-cli.js --rpc <url> --program <id> (--sources 1:hl:SOL,... | --market 1)   (env fallback ZK_MARKET_SOURCES, as the keeper)
 *
 * Serves POST /zk-faucet/claim and GET /zk-faucet/status on ZK_FAUCET_PORT (default 8792, compose network only). It holds the faucet's funded key
 * and nothing else: the keeper's key (the market authority, which prices and pays out every market) is never mounted here, and a faucet key that is
 * a listed market's authority is refused. Key at ZK_FAUCET_KEYPAIR (default /run/zk/faucet.json), claims in ZK_FAUCET_CLAIMS (default
 * /data/zk-faucet/claims.json), mint ZK_FAUCET_MINT (default: the first listed market's USDC mint).
 *
 * Off unless ZK_FAUCET=1: then it logs one line and idles without reading the key (so `docker compose --profile zk up` needs no special case).
 * A faucet that cannot start yet (no key file, no market yet, a refused key) logs why once and tries again every minute; it never restart-loops.
 * Logs short ids only. Neither the key's path nor its bytes are ever logged.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { AnchorProvider, Wallet } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import type http from "node:http";
import { zkProgram } from "./program.js";
import type { ZkProgram } from "./program.js";
import { Faucet } from "./faucet.js";
import { createFaucetServer, faucetMint, loadFaucetKeypair, solanaFaucetChain, trustedProxyFromEnv } from "./faucet-server.js";
import { fetchMarkets, resolveSources } from "./keeper.js";

const RETRY_MS = 60_000;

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
const firstLine = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0] : "error");

async function start(conn: Connection, program: ZkProgram, marketIds: number[], log: (m: string) => void): Promise<http.Server> {
  const keyPath = resolve(process.env.ZK_FAUCET_KEYPAIR?.trim() || "/run/zk/faucet.json");
  const root = repoRoot(process.cwd()) ?? repoRoot(dirname(fileURLToPath(import.meta.url)));
  if (root && (keyPath === root || keyPath.startsWith(root + sep))) throw new Error("faucet keypair path is inside the repository");
  const kp = loadFaucetKeypair(keyPath);
  const { markets } = await fetchMarkets(conn, program, marketIds);
  const mint = faucetMint(kp.publicKey, [...markets.values()], process.env.ZK_FAUCET_MINT);
  const port = Number(process.env.ZK_FAUCET_PORT ?? 8792);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("bad ZK_FAUCET_PORT");
  const faucet = new Faucet({ chain: solanaFaucetChain(conn, kp, mint), storePath: resolve(process.env.ZK_FAUCET_CLAIMS?.trim() || "/data/zk-faucet/claims.json"), log });
  await faucet.reconcile(); // settle anything left pending by a crash before taking requests
  const proxy = await trustedProxyFromEnv(process.env.FAUCET_TRUSTED_PROXY, 60_000, log); // Caddy only; unset = socket address only
  const server = createFaucetServer({ faucet, log, trustProxy: proxy.trust });
  server.listen(port, "0.0.0.0");
  setInterval(async () => {
    faucet.reconcile().catch(() => log("faucet: reconcile error"));
    // A market created later with the faucet's key as its authority: stop serving rather than keep that key behind a public endpoint.
    try {
      const owned = [...(await fetchMarkets(conn, program, marketIds)).markets.values()].find((m) => m.authority?.equals(kp.publicKey));
      if (owned) { log(`faucet stopped: the faucet key is market ${owned.id}'s authority; give the faucet its own funded key`); server.close(); process.exit(2); }
    } catch { /* RPC trouble: checked again next minute */ }
  }, RETRY_MS).unref();
  log(`faucet up on :${port} (faucet ${kp.publicKey.toBase58().slice(0, 4)}.., mint ${mint.toBase58().slice(0, 4)}..)`);
  return server;
}

async function main() {
  const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`);
  let server: http.Server | null = null;
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => { server?.close(); log(`${sig}: stopping`); process.exit(0); });
  const idle = setInterval(() => {}, 1 << 30); // keeps the process (and the container) up while off or waiting

  if (process.env.ZK_FAUCET !== "1") { log("faucet off (set ZK_FAUCET=1 in zk.env to turn it on)"); return; }
  const f = parse(process.argv.slice(2));
  const need = (k: string) => { const v = f[k]; if (typeof v !== "string") throw new Error(`--${k} is required`); return v; };
  const rpc = need("rpc"), programId = new PublicKey(need("program"));
  const { marketIds } = resolveSources(f, process.env);
  const idlPath = typeof f.idl === "string" ? f.idl : resolve(dirname(fileURLToPath(import.meta.url)), "../../../target/idl/ringside_zk_perps.json");
  const idl = JSON.parse(readFileSync(idlPath, "utf8"));
  const conn = new Connection(rpc, "confirmed");
  // Read-only provider: a throwaway signer, never used to sign. The faucet's own key signs its payouts inside solanaFaucetChain.
  const program = zkProgram(new AnchorProvider(conn, new Wallet(Keypair.generate()), { commitment: "confirmed" }), programId, idl);

  let last = "";
  for (;;) {
    try { server = await start(conn, program, marketIds, log); clearInterval(idle); return; }
    catch (e) {
      const why = firstLine(e);
      if (why !== last) { log(`faucet NOT started: ${why} (trying again every minute)`); last = why; }
    }
    await new Promise((r) => setTimeout(r, RETRY_MS));
  }
}
main().catch((e) => { console.error(e instanceof Error ? e.message : "error"); process.exit(1); });
