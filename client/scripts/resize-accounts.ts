/**
 * Account migrations: grows every launch `Curve` created before `creator_fees_locked` existed
 * (docs/creator-fee-lock.md) and every perps `Market` created before its trailing fields existed
 * (`pool`, 32 bytes: the pool a market prices from, fixed at graduation, where markets that graduated
 * earlier read as "no stored pool" and keep using Raydium's canonical pool; then `grad_price_q64`,
 * `vol_snap_slot` and `vol_snap_fees`, 32 bytes more, which read as zero: no stored graduation price,
 * volume window not started until the keeper's next crank) and every perps
 * `WithdrawalRequest` made before it recorded its request-time share price (16 bytes; zero reads as
 * "no recorded price", paid at the current one; then `cancel_ts`, 8 bytes, zero = never cancelled), with the programs'
 * permissionless `resize_curve` / `resize_market` / `resize_withdrawal`. The payer
 * (ANCHOR_WALLET) funds the extra rent, about 0.00006 SOL per account. Safe to re-run:
 * accounts that are already full size are skipped, and the instructions are no-ops on them.
 *
 * Run it right after the programs are upgraded and before the keeper and relayer restart
 * (scripts/upgrade.sh does): until an account is resized, instructions that read it can fail.
 *
 * Accounts are found with raw getProgramAccounts on the 8-byte discriminator, so the old size
 * does not matter, and the instructions are built by hand because the IDL is stale until
 * `anchor build` regenerates it.
 *
 * `--curves-only` resizes the launch curves and nothing else: upgrade.sh runs that between the launch
 * and the perps upgrade, before the perps program has to read a curve.
 *
 * Env: ANCHOR_PROVIDER_URL, ANCHOR_WALLET. Exits 1 if any account could not be resized.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, sendAndConfirmTransaction,
} from "@solana/web3.js";
import { assertNetworkMatches, networkFromEnv, programIds, type Network } from "../src/programids.js";
import { clusterOf } from "../src/cluster.js";

/** Set in main() from the RPC's genesis hash (NETWORK may name the cluster when the RPC cannot be identified). */
let LAUNCH!: PublicKey;
let PERPS!: PublicKey;
/** 8 + INIT_SPACE (Curve with creator_fees_locked, the opening-window fields and the limit-price steps, Market with pool, grad_price_q64, vol_snap_slot, vol_snap_fees, open_positions, units_*, upnl_snap; Vault with net_oi_total, unrealised_profit, oi_markets, checkpoint_epoch_slot, checkpoint_count, upnl_checked_slot, lp_needed_sweep, lp_needed_checked, lp_needed_epoch; Market also upnl_slot, oi_counted, vol_ref_q64, vol_ref_slot, vol_prev_q64, checkpoint_epoch). Rust unit tests pin these numbers: keep them in step. */
const CURVE_LEN = 1540;
const MARKET_LEN = 393;
const VAULT_LEN = 222;
const WITHDRAWAL_LEN = 81;
const PER_TX = 4;

const RPC_URL = process.env.ANCHOR_PROVIDER_URL ?? "https://api.devnet.solana.com";
/** Hides the RPC URL (it can carry an API key in any form) and api-key params. */
const redact = (s: string) =>
  s.split(RPC_URL).join("<rpc>").replace(/(api[-_]?key|token)=[^&\s"']+/gi, "$1=<redacted>");
const disc = (kind: "account" | "global", name: string) => createHash("sha256").update(`${kind}:${name}`).digest().subarray(0, 8);

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function bs58Encode(b: Buffer): string {
  let n = BigInt("0x" + (b.toString("hex") || "0"));
  let out = "";
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  for (const byte of b) { if (byte !== 0) break; out = "1" + out; }
  return out;
}

const walletPath = process.env.ANCHOR_WALLET ?? `${process.env.HOME}/.config/solana/id.json`;
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(walletPath, "utf8"))));
const conn = new Connection(RPC_URL, "confirmed");

async function shortAccounts(program: PublicKey, accountName: string, fullLen: number): Promise<{ all: number; short: PublicKey[] }> {
  const accs = await conn.getProgramAccounts(program, {
    filters: [{ memcmp: { offset: 0, bytes: bs58Encode(disc("account", accountName)), encoding: "base58" } }],
  });
  return { all: accs.length, short: accs.filter((a) => a.account.data.length < fullLen).map((a) => a.pubkey) };
}

async function resizeAll(label: string, program: PublicKey, accountName: string, ix: string, fullLen: number): Promise<number> {
  const { all, short } = await shortAccounts(program, accountName, fullLen);
  console.log(`${label}: ${all} account(s), ${short.length} need resizing`);
  let failed = 0;
  for (let i = 0; i < short.length; i += PER_TX) {
    const batch = short.slice(i, i + PER_TX);
    const tx = new Transaction().add(...batch.map((key) => new TransactionInstruction({
      programId: program,
      data: disc("global", ix),
      keys: [
        { pubkey: payer.publicKey, isSigner: true, isWritable: true },
        { pubkey: key, isSigner: false, isWritable: true },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
    })));
    try {
      await sendAndConfirmTransaction(conn, tx, [payer]);
      console.log(`  ✓ resized ${batch.map((k) => k.toBase58().slice(0, 6)).join(", ")}`);
    } catch (e: any) {
      failed += batch.length;
      console.log(`  ✗ ${batch.length} account(s) failed: ${redact(String(e?.message ?? e)).slice(0, 300)}`);
    }
  }
  const left = (await shortAccounts(program, accountName, fullLen)).short.length;
  console.log(`  ${label}: ${left} still short after resizing`);
  return left;
}

async function main() {
  const detected = clusterOf(await conn.getGenesisHash().catch(() => undefined));
  const network: Network = detected !== "unknown" ? detected : networkFromEnv();
  if (process.env.NETWORK) assertNetworkMatches(networkFromEnv(), detected, "resize-accounts"); // the RPC decides; a contradicting NETWORK is an error
  const ids = programIds(network);
  LAUNCH = new PublicKey(ids.launch);
  PERPS = new PublicKey(ids.perps);
  console.log(`network ${network}${detected === "unknown" ? " (from NETWORK; RPC cluster not identified)" : ""}`);
  console.log(`payer ${payer.publicKey.toBase58()}`);
  const curvesLeft = await resizeAll("curves", LAUNCH, "Curve", "resize_curve", CURVE_LEN);
  if (process.argv.includes("--curves-only")) {
    if (curvesLeft > 0) throw new Error(`${curvesLeft} curve(s) are still the old size; re-run, or check the launch program is upgraded`);
    console.log("All curves are at the current size.");
    return;
  }
  const left = curvesLeft +
    (await resizeAll("vault", PERPS, "Vault", "resize_vault", VAULT_LEN)) +
    (await resizeAll("markets", PERPS, "Market", "resize_market", MARKET_LEN)) +
    (await resizeAll("withdrawal requests", PERPS, "WithdrawalRequest", "resize_withdrawal", WITHDRAWAL_LEN));
  if (left > 0) throw new Error(`${left} account(s) are still the old size; re-run, or check the programs are upgraded`);
  console.log("All curves, markets and withdrawal requests are at the current size.");
}

// Exit explicitly: the RPC websocket otherwise keeps the process alive after success.
main().then(
  () => process.exit(0),
  (e) => {
    console.error(redact(String(e?.message ?? e)));
    process.exit(1);
  },
);
