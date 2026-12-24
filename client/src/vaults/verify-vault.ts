/**
 * verify-vault (docs/vaults.md, V PR8): checks a mandate vault from public chain data and prints its rules.
 *   node dist/vaults/verify-vault.js --rpc <url> --vault <address> [--program <id>]
 * Exits 0 when every check passes, 1 otherwise. Reads only; needs no key.
 */
import { Connection, PublicKey } from "@solana/web3.js";
import { VAULTS_PROGRAM_ID, configAddress, vaultUsdc } from "./sdk.js";
import { verifyVault } from "./report.js";

async function main() {
  const a = process.argv.slice(2);
  const arg = (k: string) => { const i = a.indexOf(`--${k}`); return i >= 0 ? a[i + 1] : undefined; };
  const rpc = arg("rpc"), vaultArg = arg("vault");
  if (!rpc || !vaultArg) throw new Error("usage: verify-vault --rpc <url> --vault <address> [--program <id>]");
  const programId = arg("program") ? new PublicKey(arg("program")!) : VAULTS_PROGRAM_ID;
  const vault = new PublicKey(vaultArg);
  const conn = new Connection(rpc, "confirmed");
  const [vaultInfo, usdcInfo, configInfo] = await conn.getMultipleAccountsInfo([vault, vaultUsdc(vault, programId), configAddress(programId)], "confirmed");
  const r = verifyVault({ vault, vaultInfo, usdcInfo, configInfo, programId });
  console.log(`Program: ${programId.toBase58()}`);
  for (const l of r.report ?? []) console.log(l);
  for (const n of r.notices ?? []) console.log(`Note: ${n}`);
  if (r.ok) console.log(programId.equals(VAULTS_PROGRAM_ID) ? "All checks pass." : "All checks pass, but NOT against the Ringside vault program.");
  else for (const p of r.problems) console.log(`Problem: ${p}`);
  process.exit(r.ok ? 0 : 1);
}

main().catch((e) => { console.error(e instanceof Error ? e.message.split("\n")[0] : String(e)); process.exit(1); });
