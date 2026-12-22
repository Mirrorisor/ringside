/**
 * Self-hosted watchtower (docs/watchtower.md section 15, W PR9), run on the trader's own machine.
 *   node dist/zk/watchtower-self-cli.js seal --in <openings.json> --out <openings.sealed>
 *   node dist/zk/watchtower-self-cli.js run --rpc <url> --program <id> --openings <openings.sealed> --keypair <refresher.json> [--idl <path>]
 *
 * `seal` turns a plain openings file ([{account, market, posSecret, salt, side, N}], numbers as decimal strings) into a sealed one and leaves the
 * plain file for the trader to delete. `run` opens the sealed file into memory and every ZK_SELF_INTERVAL_SECS (default 10) proves and
 * sends each refresh that is due, signed by --keypair, which must be the key the owner named with `set_refresher`.
 *
 * Settings (env): ZK_SELF_PASSWORD (the passphrase; required), ZK_SELF_WASM / ZK_SELF_ZKEY (refresh circuit files, default the repo's
 * zk/build output). Every value of a secret-named env var is redacted from the output, and log lines carry short account ids only.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AnchorProvider, Wallet } from "@coral-xyz/anchor";
import { Connection, PublicKey } from "@solana/web3.js";
import { installLogRedaction } from "../logredact.js";
import { loadKeeperKeypair } from "./keeper.js";
import { zkProgram } from "./program.js";
import { proofOfIdl } from "./proofid.js";
import { prove } from "./prove.js";
import { readWatched, refreshSender } from "./watchtower-chain.js";
import { RefreshBackoff } from "./watchtower.js";
import { openOpenings, runSelfPass, sealOpenings, type Opening } from "./watchtower-self.js";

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
const firstLine = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0] : "error");

async function main() {
  installLogRedaction();
  const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`);
  const [cmd, ...rest] = process.argv.slice(2);
  const f = parse(rest);
  const need = (k: string) => { const v = f[k]; if (!v) throw new Error(`--${k} is required`); return v; };
  const password = process.env.ZK_SELF_PASSWORD ?? "";
  if (!password) throw new Error("set ZK_SELF_PASSWORD");

  if (cmd === "seal") {
    const raw = JSON.parse(readFileSync(need("in"), "utf8")) as { account: string; market: string; posSecret: string; salt: string; side: number; N: string }[];
    const openings: Opening[] = raw.map((o) => ({ account: new PublicKey(o.account), market: new PublicKey(o.market), posSecret: BigInt(o.posSecret), salt: BigInt(o.salt), side: o.side === 1 ? 1 : 0, N: BigInt(o.N) }));
    writeFileSync(need("out"), sealOpenings(openings, password), { mode: 0o600 });
    log(`sealed ${openings.length} opening${openings.length === 1 ? "" : "s"}; delete the plain file`);
    return;
  }
  if (cmd !== "run") throw new Error("usage: watchtower-self-cli seal|run ...");

  const here = dirname(fileURLToPath(import.meta.url));
  const openings = openOpenings(readFileSync(need("openings")), password);
  const signer = loadKeeperKeypair(need("keypair"));
  const idl = JSON.parse(readFileSync(f.idl ?? resolve(here, "../../../target/idl/ringside_zk_perps.json"), "utf8"));
  const proof = proofOfIdl(idl);
  if (!proof) throw new Error("this IDL does not say which proofs the program accepts; use the current target/idl file");
  const files = {
    wasm: process.env.ZK_SELF_WASM?.trim() || resolve(here, "../../../zk/build/refresh_js/refresh.wasm"),
    zkey: process.env.ZK_SELF_ZKEY?.trim() || resolve(here, "../../../zk/build/refresh_final.zkey"),
  };
  const interval = Math.max(1, Number(process.env.ZK_SELF_INTERVAL_SECS ?? 10) || 10);
  const conn = new Connection(need("rpc"), "confirmed");
  const program = zkProgram(new AnchorProvider(conn, new Wallet(signer), { commitment: "confirmed" }), new PublicKey(need("program")), idl);
  const send = refreshSender(conn, program, [signer]);
  const backoff = new RefreshBackoff();
  const told = new Set<string>();
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => { log(`${sig}: stopping`); process.exit(0); });
  log(`self-hosted watchtower up: ${openings.length} position${openings.length === 1 ? "" : "s"}, key ${signer.publicKey.toBase58().slice(0, 4)}.., every ${interval}s`);
  for (;;) {
    try {
      const r = await runSelfPass({
        openings, keys: [signer.publicKey], proof, backoff, log, send,
        read: (wanted) => readWatched(conn, program, wanted),
        prove: async (w) => { const p = await prove("refresh", w, files); return { a: p.a, b: p.b, c: p.c }; },
      }, told);
      if (r.refreshed || r.failed) log(`pass: ${r.refreshed} refreshed, ${r.failed} failed`);
    } catch (e) {
      log(`pass error: ${firstLine(e)}`);
    }
    await new Promise((res) => setTimeout(res, interval * 1000));
  }
}

main().catch((e) => { console.error(firstLine(e)); process.exit(1); });
