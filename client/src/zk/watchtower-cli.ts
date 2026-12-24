/**
 * ZK watchtower (docs/watchtower.md), in its OWN process (compose service `zk-watchtower`).
 *   node dist/zk/watchtower-cli.js --rpc <url> --program <id> [--idl <path>]
 *
 * Takes signed ladder uploads on ZK_WATCHTOWER_PORT (default 8793, compose network only; the public route comes with the pilot page change) and every
 * ZK_WATCHTOWER_INTERVAL_SECS (default 5) reads each covered position and sends the `refresh_delegated` that is due, signed by the watchtower
 * key. That key only pays fees: it never holds a market authority (a market whose authority is this key stops the service), and the
 * program lets a delegate move a range and nothing else.
 *
 * Settings (env): ZK_WATCHTOWER=1 to run (otherwise it logs one line and idles without reading the key); ZK_WATCHTOWER_KEYPAIR (default
 * /run/zk/watchtower.json), or ZK_WATCHTOWER_KEYPAIRS (comma separated paths) for a key pool with ZK_WATCHTOWER_MAX_PER_KEY positions per
 * key (default 100; each new position is given a random key with room, GET /v1/info); ZK_WATCHTOWER_DATA (ladders, default /data/zk-watchtower); ZK_WATCHTOWER_VKEY (the refresh key, default the image's
 * /app/zk/refresh_vkey.json, with open_vkey.json and settle_vkey.json beside it; the three must match the IDL's KEYS_FINGERPRINT); ZK_WATCHTOWER_CLUSTER (default devnet); ZK_WATCHTOWER_MAX_PER_OWNER / ZK_WATCHTOWER_MAX_TOTAL (20 / 2000);
 * ZK_WATCHTOWER_MAX_SENDS (refreshes per pass, 20); ZK_WATCHTOWER_CONCURRENCY (in flight at once, 8); ZK_WATCHTOWER_PRIORITY_FEE
 * (micro-lamports per compute unit, 10,000, capped at 1,000,000); ZK_WATCHTOWER_MAX_STORED_MB (ladders on disk, 256); ZK_WATCHTOWER_HEALTH_PORT (GET /health, default 8794); ZK_WATCHTOWER_WEBHOOK, else
 * ALERT_WEBHOOK_URL (operator alerts).
 * ZK_WATCHTOWER_OPERATOR_TOKEN (optional, at least 32 characters or the service refuses to start) is the bearer token for the full GET /v1/log and
 * GET /v1/ladder/:account; the public gets hourly counts only. ZK_WATCHTOWER_TRUSTED_PROXY (the Caddy service name or IP) is the one peer whose
 * x-forwarded-for is believed for rate limits; unset, the socket address is used.
 * The refresh log (GET /v1/log) is kept in memory and appended to refresh-log.jsonl in the data folder.
 * Logs short ids only. Neither the key's path nor its bytes nor any proof are logged.
 */
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { AnchorProvider, Wallet } from "@coral-xyz/anchor";
import { Connection, PublicKey } from "@solana/web3.js";
import { Monitor } from "../monitor.js";
import { loadKeeperKeypair } from "./keeper.js";
import type { LadderCluster } from "./ladder.js";
import { zkProgram } from "./program.js";
import { proofOfIdl } from "./proofid.js";
import { DEFAULT_MAX_STORED_BYTES, capsRefusal, saveApiState, trustedProxyFromEnv, watchtowerHandler } from "./watchtower-api.js";
import { ApiStateFile } from "./watchtower-state.js";
import { authorityClash, computeUnitPrice, readWatched, refreshSender, uploadChain } from "./watchtower-chain.js";
import { LiveProof } from "./watchtower-live.js";
import { within } from "./within.js";
import { DEFAULT_CONCURRENCY, operatorConditions, runWatchPass, type TraderNotice } from "./watchtower-service.js";
import { LadderDir } from "./watchtower-store.js";
import { DEFAULT_MAX_PER_KEY, KeyPool } from "./watchtower-keys.js";
import { RefreshLog } from "./watchtower-log.js";
import { refreshVerifier } from "./watchtower-verify.js";
import { loadRefreshVkey } from "./watchtower-vkeys.js";
import { RefreshBackoff } from "./watchtower.js";

function parse(argv: string[]) {
  const o: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) throw new Error(`unexpected argument ${a}`);
    const v = argv[++i];
    if (v === undefined) throw new Error(`${a} needs a value`);
    o[a.slice(2)] = v;
  }
  return o;
}
const repoRoot = (from: string): string | null => { for (let d = resolve(from); ; d = dirname(d)) { if (existsSync(resolve(d, ".git"))) return d; if (dirname(d) === d) return null; } };
const firstLine = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0] : "error");
const int = (name: string, dflt: number, min = 1, max = 1_000_000): number => {
  const raw = process.env[name]?.trim();
  const v = raw ? Number(raw) : dflt;
  if (!Number.isInteger(v) || v < min || v > max) throw new Error(`bad ${name}`);
  return v;
};
const CLUSTERS: readonly LadderCluster[] = ["devnet", "mainnet", "localnet"];

async function main() {
  const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`);
  const idle = setInterval(() => {}, 1 << 30); // keeps the container up while off
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => { log(`${sig}: stopping`); if (apiDeps) saveApiState(apiDeps); process.exit(0); });
  let apiDeps: Parameters<typeof saveApiState>[0] | undefined;
  if (process.env.ZK_WATCHTOWER !== "1") { log("watchtower off (set ZK_WATCHTOWER=1 in zk.env to turn it on)"); return; }
  clearInterval(idle);

  const f = parse(process.argv.slice(2));
  const need = (k: string) => { const v = f[k]; if (!v) throw new Error(`--${k} is required`); return v; };
  const rpc = need("rpc"), programId = new PublicKey(need("program"));
  const here = dirname(fileURLToPath(import.meta.url));
  // ZK_WATCHTOWER_KEYPAIRS (comma separated) turns on the key pool; ZK_WATCHTOWER_KEYPAIR alone keeps one key.
  const keyPaths = (process.env.ZK_WATCHTOWER_KEYPAIRS?.trim() || process.env.ZK_WATCHTOWER_KEYPAIR?.trim() || "/run/zk/watchtower.json")
    .split(",").map((p) => p.trim()).filter(Boolean).map((p) => resolve(p));
  const root = repoRoot(process.cwd()) ?? repoRoot(here);
  for (const keyPath of keyPaths) if (root && (keyPath === root || keyPath.startsWith(root + sep))) throw new Error("watchtower keypair path is inside the repository; keep keys outside it");
  const cluster = (process.env.ZK_WATCHTOWER_CLUSTER?.trim() || "devnet") as LadderCluster;
  if (!CLUSTERS.includes(cluster)) throw new Error("bad ZK_WATCHTOWER_CLUSTER");
  const port = int("ZK_WATCHTOWER_PORT", 8793, 1, 65535);
  const healthPort = int("ZK_WATCHTOWER_HEALTH_PORT", 8794, 1, 65535);
  const interval = int("ZK_WATCHTOWER_INTERVAL_SECS", 5, 1, 3600);
  const maxSends = int("ZK_WATCHTOWER_MAX_SENDS", 20, 1, 1000);
  const maxPerOwner = int("ZK_WATCHTOWER_MAX_PER_OWNER", 20);
  const maxTotal = int("ZK_WATCHTOWER_MAX_TOTAL", 2000);
  const maxPerKey = int("ZK_WATCHTOWER_MAX_PER_KEY", DEFAULT_MAX_PER_KEY, 1);

  const concurrency = int("ZK_WATCHTOWER_CONCURRENCY", DEFAULT_CONCURRENCY, 1, 64);
  const maxStoredBytes = int("ZK_WATCHTOWER_MAX_STORED_MB", DEFAULT_MAX_STORED_BYTES / 1048576, 1, 100_000) * 1048576;
  const priorityFee = computeUnitPrice(process.env.ZK_WATCHTOWER_PRIORITY_FEE);

  const signers = keyPaths.map((p) => loadKeeperKeypair(p));
  const signer = signers[0];
  const pool = signers.length > 1 ? new KeyPool(signers.map((k) => k.publicKey), maxPerKey) : undefined;
  const idl = JSON.parse(readFileSync(f.idl ?? resolve(here, "../../../target/idl/ringside_zk_perps.json"), "utf8"));
  const proof = proofOfIdl(idl);
  if (!proof) throw new Error("this IDL does not say which proofs the program accepts; use the current target/idl file");
  // All three keys must be the ones the IDL names, before anything listens or is sent.
  const vkey = loadRefreshVkey(process.env.ZK_WATCHTOWER_VKEY?.trim() || resolve(here, "../../zk/refresh_vkey.json"), proof);
  const conn = new Connection(rpc, "confirmed");
  const program = zkProgram(new AnchorProvider(conn, new Wallet(signer), { commitment: "confirmed" }), programId, idl);
  const dataDir = resolve(process.env.ZK_WATCHTOWER_DATA?.trim() || "/data/zk-watchtower");
  const store = new LadderDir(dataDir);
  const refreshLog = new RefreshLog({ file: resolve(dataDir, "refresh-log.jsonl") });
  for (const name of store.quarantined) log(`ladder file ${name.slice(0, 6)}.. did not decode; renamed to .bad`);

  const monitor = new Monitor(process.env.ZK_WATCHTOWER_WEBHOOK?.trim() || process.env.ALERT_WEBHOOK_URL, fetch, "ringside watchtower");
  monitor.serve(healthPort, Math.max(60_000, interval * 6_000));
  const proxy = await trustedProxyFromEnv(process.env.ZK_WATCHTOWER_TRUSTED_PROXY, 60_000, log); // Caddy only; unset = socket address only
  // What the program on chain accepts, against the IDL. Looked at again every pass; until it matches, nothing is sent, set aside or taken.
  const live = new LiveProof(conn, programId, proof);
  const found = await live.check();
  if (found.status !== "match") log(`halted until the program matches this build: ${found.why}`);
  apiDeps = {
    live,
    config: { cluster, programId, proof, watchtower: signer.publicKey, pool, maxPerOwner, maxTotal, maxStoredBytes, operatorToken: process.env.ZK_WATCHTOWER_OPERATOR_TOKEN?.trim() || undefined },
    trustProxy: proxy.trust, warn: log,
    store, refreshLog, chain: uploadChain(conn, program), verify: refreshVerifier(vkey), now: () => Math.floor(Date.now() / 1000),
    // Read marks and rate limits survive a restart (api-state.json in the data folder).
    state: new ApiStateFile(dataDir),
  };
  const api = createServer(watchtowerHandler(apiDeps));
  api.listen(port, "0.0.0.0");
  log(`watchtower up on :${port} (${cluster}, ${pool ? `${signers.length} keys, ${maxPerKey} positions each` : `key ${signer.publicKey.toBase58().slice(0, 4)}..`}, ${store.size()} ladder${store.size() === 1 ? "" : "s"}), every ${interval}s`);

  const backoff = new RefreshBackoff();
  const told = new Set<string>();
  const events = new Map<string, { at: number; message: string }>();
  const send = refreshSender(conn, program, signers, { priorityFee });
  const caps = apiDeps;
  // Trader notices go out by web push in a later PR; until then they are logged with short ids.
  const notify = (n: TraderNotice) => { if (n.reason !== "refreshed") log(`notice ${n.reason}: ${n.account.toBase58().slice(0, 6)}`); };
  for (;;) {
    try {
      const r = await runWatchPass({
        store, watchtower: signer.publicKey, proof, pool, refreshLog, backoff, notify, log, maxSends, concurrency, live,
        room: (ladder, size) => !capsRefusal(ladder, undefined, caps, size),
        read: async (wanted) => {
          const read = await readWatched(conn, program, wanted);
          const clash = signers.flatMap((k) => authorityClash(read.states.values(), k.publicKey));
          if (clash.length) {
            log(`watchtower stopped: its key is market ${clash[0].toBase58().slice(0, 6)}'s authority; give the watchtower its own key`);
            api.close();
            process.exit(2);
          }
          return read;
        },
        send,
        landed: async (signature) => {
          const s = (await conn.getSignatureStatuses([signature], { searchTransactionHistory: true })).value[0];
          return !!s && !s.err;
        },
      }, told);
      if (r.halted) log(`halted: ${r.halted}`);
      if (r.unjudged) log(`program not read, nothing dropped or restored: ${r.unjudged}`);
      if (r.refreshed || r.failed || r.dropped || r.restored || r.unconfirmed) log(`pass: ${r.covered} covered, ${r.refreshed} refreshed, ${r.failed} failed, ${r.unconfirmed} unconfirmed, ${r.dropped} dropped, ${r.restored} restored`);
      // The lowest balance across the keys raises the low-SOL alert: any key that runs dry stops its positions' refreshes.
      // A balance that cannot be read holds back no other alert.
      const balance = await within(10_000, Promise.all(signers.map((k) => conn.getBalance(k.publicKey, "confirmed"))))
        .then((balances) => BigInt(Math.min(...balances)), () => undefined);
      // Not waited for: a slow webhook must not delay the next pass.
      void monitor.update(operatorConditions(r, { balanceLamports: balance, backoff, covered: store.all().map((s) => s.ladder.account), nowMs: Date.now(), events })).catch(() => {});
      // A halted pass refreshed nothing: /health says so.
      if (!r.halted) monitor.tickSucceeded();
    } catch (e) {
      monitor.tickFailed(e instanceof Error ? e : new Error("error"));
      log(`pass error: ${firstLine(e)}`);
    }
    await new Promise((res) => setTimeout(res, interval * 1000));
  }
}
main().catch((e) => { console.error(firstLine(e)); process.exit(1); });
