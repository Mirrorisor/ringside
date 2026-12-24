// The markets of a path B move (docs/zk-bls12381-cutover.md, "Founder steps"): saved from the old program once, then used to block its opens,
// to create the same markets on the new program, and to open the old ones again if the move is given up.
//   node scripts/zk-restart-markets.mjs save    --rpc <url> --program <OLD id> --idl <the old build's IDL> --labels <the old ZK_MARKETS value> --out <file>
//   node scripts/zk-restart-markets.mjs block   --rpc <url> --program <OLD id> --idl <old IDL> --keypair <authority keypair path> --from <file>
//   node scripts/zk-restart-markets.mjs restore ...same flags as block
//   node scripts/zk-restart-markets.mjs create  --rpc <url> --program <NEW id> --keypair <authority> --admin-keypair <upgrade authority> --from <file> --out <file for the new ZK_MARKETS line>
// Run after `npm run build` (reads dist/). save is read only. The other three send transactions through zk-market-admin.mjs and zk-devnet-init.mjs,
// which read the keypairs; this script only passes their paths on. All are safe to run again.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AnchorProvider, Wallet } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { paramsFromAccount } from "../dist/zk/anchor-params.js";
import { BLOCKING_TIER } from "../dist/zk/admin-guards.js";
import { TIER_LP_USDC, resolveTier, validateParams, MAJOR_COINS } from "../dist/zk/pilot-params.js";
import { zkProgram, marketPda } from "../dist/zk/program.js";

const here = dirname(fileURLToPath(import.meta.url));

/** A --params-file object with every parameter of the chain account. Refuses a market whose opens are already blocked, and parameters `create` would be refused for. */
export function paramsFile(account) {
  const params = paramsFromAccount(account);
  const { priceSource, ...p } = params;
  if (p.tiers.every((t) => t === BLOCKING_TIER)) throw new Error("opens are already blocked, so its own tiers can't be read: use the file saved before the block");
  validateParams(params);
  return Object.fromEntries(Object.entries(p).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : k === "tiers" ? v.map(String) : v]));
}

/** The rows by market id, each with the label `ZK_MARKETS` gives its address and the tier that label stands for. */
export function labelled(rows, zkMarkets) {
  const labels = new Map(zkMarkets.split(",").map((e) => e.trim().split(":")));
  return [...rows].sort((a, b) => a.id - b.id).map((r) => {
    const label = labels.get(r.address);
    if (!label) throw new Error(`market ${r.id} (${r.address}) has no label: add <address>:<COIN> to --labels`);
    return { ...r, label, tier: resolveTier(label, MAJOR_COINS.includes(label) ? undefined : "memecoin") };
  });
}

const run = (script, args) => {
  const r = spawnSync(process.execPath, [join(here, script), ...args], { stdio: "inherit" });
  if (r.status !== 0) process.exit(r.status ?? 1);
};

async function main() {
  const [cmd, ...argv] = process.argv.slice(2);
  const f = {};
  for (let i = 0; i < argv.length; i += 2) f[argv[i].replace(/^--/, "")] = argv[i + 1];
  const need = (k) => { if (!f[k]) throw new Error(`--${k} is required`); return f[k]; };
  if (cmd === "save") {
    const programId = new PublicKey(need("program"));
    const program = zkProgram(new AnchorProvider(new Connection(need("rpc"), "confirmed"), new Wallet(Keypair.generate()), {}), programId, JSON.parse(readFileSync(need("idl"), "utf8")));
    const all = (await program.account.zkMarket.all()).filter((x) => x.publicKey.equals(marketPda(programId, Number(x.account.id))));
    const rows = all.map((x) => ({ id: Number(x.account.id), address: x.publicKey.toBase58(), mint: x.account.usdcMint.toBase58(), params: paramsFile(x.account) }));
    if (!rows.length) throw new Error("no market on that program");
    const markets = labelled(rows, need("labels"));
    writeFileSync(need("out"), JSON.stringify({ program: programId.toBase58(), markets }, null, 2) + "\n");
    for (const m of markets) console.log(`market ${m.id} ${m.label} ${m.address} tiers ${m.params.tiers.join(",")}`);
    const lp = markets.reduce((n, m) => n + TIER_LP_USDC[m.tier], 0n);
    console.log(`mint ${markets[0].mint}`);
    console.log(`${markets.length} market(s) saved; the same markets on the new program need ${lp} USDC of LP seed`);
    return;
  }
  const saved = JSON.parse(readFileSync(need("from"), "utf8"));
  if (cmd === "block" || cmd === "restore") {
    if (saved.program !== need("program")) throw new Error(`the file was saved from ${saved.program}, not from --program`);
    for (const m of saved.markets) {
      run("zk-market-admin.mjs", [cmd === "block" ? "block-opens" : "restore-tiers", "--rpc", need("rpc"), "--program", saved.program, "--keypair", need("keypair"), "--idl", need("idl"),
        "--market-id", String(m.id), "--address", m.address, ...(cmd === "restore" ? ["--tiers", m.params.tiers.join(",")] : []), "--yes"]);
    }
    return;
  }
  if (cmd === "create") {
    if (saved.program === need("program")) throw new Error("--program is the OLD program; create needs the new one");
    const dir = mkdtempSync(join(tmpdir(), "zk-markets-"));
    const programId = new PublicKey(f.program), entries = [];
    for (const m of saved.markets) {
      const file = join(dir, `${m.id}.json`);
      writeFileSync(file, JSON.stringify(m.params));
      run("zk-devnet-init.mjs", ["--rpc", need("rpc"), "--program", f.program, "--keypair", need("keypair"), "--admin-keypair", need("admin-keypair"), "--mint", m.mint,
        "--market-id", String(m.id), "--tier", m.tier, "--params-file", file, "--coin", m.label]);
      entries.push(`${marketPda(programId, m.id).toBase58()}:${m.label}`);
    }
    writeFileSync(need("out"), `ZK_MARKETS=${entries.join(",")}\n`);
    console.log(`ZK_MARKETS=${entries.join(",")}`);
    return;
  }
  throw new Error("usage: zk-restart-markets.mjs save|block|restore|create (see the top of the file)");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e instanceof Error ? e.message.split("\n")[0] : "error"); process.exit(1); });
}
