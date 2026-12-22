// Local validator for the ZK perps integration test.
//   node scripts/zk-localnet.mjs start   (foreground; Ctrl-C stops it and removes the ledger)
// or import { startLocalnet } and call `await net.stop()` (also stops on exit / SIGINT / SIGTERM / uncaught error).
// Loads the devnet-feature SBPFv3 .so (build: docs/zk-devnet.md step 2) at the dev program id, or at ZK_LOCALNET_PROGRAM_ID: a build whose
// declare_id! is another id only runs at that id. Needs solana-test-validator 4.3.0 or later:
// older runtimes lack the BLS12-381 syscalls, so no proof verifies on them.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { createMint, getOrCreateAssociatedTokenAccount, mintTo } from "@solana/spl-token";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
export const SO = path.join(root, "target/deploy/ringside_zk_perps.so");
export const PROGRAM_KEYPAIR = path.join(root, "target/deploy/ringside_zk_perps-keypair.json");
export const IDL = path.join(root, "target/idl/ringside_zk_perps.json");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function findBin(name) {
  const dirs = [...(process.env.PATH ?? "").split(path.delimiter), path.join(process.env.HOME ?? "", ".local/share/solana/install/active_release/bin")];
  for (const d of dirs) if (d && existsSync(path.join(d, name))) return path.join(d, name);
  throw new Error(`${name} not found on PATH`);
}
function validatorBin() {
  const bin = findBin("solana-test-validator");
  const version = /(\d+)\.(\d+)\.(\d+)/.exec(execFileSync(bin, ["--version"], { encoding: "utf8" }));
  if (!version || Number(version[1]) * 1000 + Number(version[2]) < 4003) throw new Error(`solana-test-validator 4.3.0 or later is needed (BLS12-381 syscalls); found ${version?.[0] ?? "an unknown version"}`);
  return bin;
}
/** The program id is the dev keypair's public key (the keypair file is never read into a log or committed). */
export function programIdFromKeypair() {
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(PROGRAM_KEYPAIR, "utf8")))).publicKey;
}

/** Starts a fresh validator and waits until it answers getHealth "ok" and produces slots. */
export async function startLocalnet({ rpcPort = 18899 + Math.floor(Math.random() * 500) * 3, quiet = true, so = process.env.ZK_LOCALNET_SO || SO, extraArgs = [] } = {}) {
  // `so` (or env ZK_LOCALNET_SO) loads another build; target/deploy is never touched. `extraArgs` go to solana-test-validator as they are
  // (more programs or preloaded accounts, e.g. measure-compute.mjs's Pyth receiver stand-in).
  const validator = validatorBin();
  if (!existsSync(so)) throw new Error(`missing ${so}: build it first (docs/zk-devnet.md step 2)`);
  const programId = process.env.ZK_LOCALNET_PROGRAM_ID ? new PublicKey(process.env.ZK_LOCALNET_PROGRAM_ID) : programIdFromKeypair();
  const ledger = mkdtempSync(path.join(tmpdir(), "zk-ledger-"));
  const url = `http://127.0.0.1:${rpcPort}`;
  // Loaded as an upgradeable program so it has a ProgramData account: init_market must be co-signed by its upgrade authority (`admin`).
  const admin = Keypair.generate();
  const args = [
    "--reset", "--quiet", "--ledger", ledger, "--rpc-port", String(rpcPort), "--faucet-port", String(rpcPort + 2),
    "--bind-address", "127.0.0.1", "--upgradeable-program", programId.toBase58(), so, admin.publicKey.toBase58(), ...extraArgs,
  ];
  const proc = spawn(validator, args, { stdio: quiet ? "ignore" : "inherit", detached: true });
  let stopped = false;
  let exited = false;
  proc.on("exit", () => { exited = true; });
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    if (!exited) {
      try { process.kill(-proc.pid, "SIGTERM"); } catch { /* already gone */ }
      for (let i = 0; i < 50 && !exited; i++) await sleep(100);
      if (!exited) { try { process.kill(-proc.pid, "SIGKILL"); } catch { /* gone */ } }
    }
    rmSync(ledger, { recursive: true, force: true });
  };
  const onExit = () => { // synchronous last resort
    if (!stopped && !exited) { try { process.kill(-proc.pid, "SIGKILL"); } catch { /* gone */ } }
    try { rmSync(ledger, { recursive: true, force: true }); } catch { /* best effort */ }
  };
  process.on("exit", onExit);
  for (const sig of ["SIGINT", "SIGTERM"]) process.once(sig, () => { stop().finally(() => process.exit(130)); });

  try {
    const conn = new Connection(url, "confirmed");
    const deadline = Date.now() + 90_000;
    for (;;) {
      if (exited) throw new Error("solana-test-validator exited during startup");
      if (Date.now() > deadline) throw new Error("solana-test-validator did not become healthy in 90s");
      try {
        const h = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }) }).then((r) => r.json());
        if (h.result === "ok" && (await conn.getSlot()) > 0) break;
      } catch { /* not up yet */ }
      await sleep(500);
    }
  } catch (e) { await stop(); throw e; }
  return { url, programId, ledger, stop, admin };
}

/** Airdrops SOL and returns the keypair. */
export async function fundedKeypair(conn, sol = 10) {
  const kp = Keypair.generate();
  const sig = await conn.requestAirdrop(kp.publicKey, sol * LAMPORTS_PER_SOL);
  const bh = await conn.getLatestBlockhash();
  await conn.confirmTransaction({ signature: sig, ...bh }, "confirmed");
  return kp;
}

/** A classic SPL mint with 6 decimals ("USDC"), plus funded token accounts: `{ mint, atas: Map<base58 owner, PublicKey> }`. amounts are base units. */
export async function setupUsdc(conn, payer, holders) {
  const mint = await createMint(conn, payer, payer.publicKey, null, 6);
  const atas = new Map();
  for (const [owner, amount] of holders) {
    const ata = await getOrCreateAssociatedTokenAccount(conn, payer, mint, owner);
    if (amount > 0n) await mintTo(conn, payer, mint, ata.address, payer, amount);
    atas.set(owner.toBase58(), ata.address);
  }
  return { mint, atas };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const cmd = process.argv[2];
  if (cmd !== "start") { console.error("usage: node scripts/zk-localnet.mjs start"); process.exit(2); }
  const net = await startLocalnet({ rpcPort: 8899, quiet: false });
  // The upgrade authority must co-sign init_market (zk-devnet-init.mjs --admin-keypair). Kept in the throwaway ledger dir, removed on stop.
  const adminFile = path.join(net.ledger, "upgrade-authority.json");
  writeFileSync(adminFile, JSON.stringify(Array.from(net.admin.secretKey)), { mode: 0o600 });
  console.log(`zk localnet up: ${net.url} program ${net.programId.toBase58()} (Ctrl-C to stop)`);
  console.log(`upgrade authority keypair (pass as --admin-keypair): ${adminFile}`);
  await new Promise(() => {});
}
