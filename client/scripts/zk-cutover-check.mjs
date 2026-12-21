// Read-only preflight for moving a deployed ZK perps program to BLS12-381 proofs (docs/zk-bls12381-cutover.md).
//   node scripts/zk-cutover-check.mjs --rpc <url> --program <programId> [--idl <path>] [--skip-local]
// Checks, and exits 1 if any fails:
//   on chain: SIMD-0388 (BLS12-381 syscalls) is active; every ZkAccount of the program is Done (counts per status).
//   locally:  zk/spec/curve.json says bls12381; each zk/build/*_final.zkey gives the verifying key in zk/spec/vkeys; and
//             programs/ringside_zk_perps/src/vk.rs is what scripts/export-vk.mjs writes from those keys.
// It signs and sends nothing, takes no keypair, and prints only public account counts.
// Run after `npm run build` (reads dist/).
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Connection, PublicKey } from "@solana/web3.js";
import { utils } from "@coral-xyz/anchor";
import * as snarkjs from "snarkjs";
import { zkProgram } from "../dist/zk/program.js";
import { SIMD_0388_FEATURE, featureState, cutoverReadiness, STATUSES } from "../dist/zk/cutover.js";

const root = new URL("../../", import.meta.url);
const p = (rel) => fileURLToPath(new URL(rel, root));

function parse(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("--")) throw new Error(`unexpected argument ${argv[i]}`);
    if (argv[i] === "--skip-local") { o["skip-local"] = true; continue; }
    const v = argv[++i]; if (v === undefined) throw new Error(`${argv[i - 1]} needs a value`);
    o[argv[i - 1].slice(2)] = v;
  }
  return o;
}

async function onChain(rpc, programId, idlPath) {
  const conn = new Connection(rpc, "confirmed");
  const feature = featureState(await conn.getAccountInfo(SIMD_0388_FEATURE));
  const idl = JSON.parse(readFileSync(idlPath, "utf8"));
  const program = zkProgram({ connection: conn }, programId, idl);
  const disc = idl.accounts.find((x) => x.name.toLowerCase() === "zkaccount")?.discriminator;
  if (!disc) throw new Error("IDL has no ZkAccount");
  const name = idl.accounts.find((x) => x.name.toLowerCase() === "zkaccount").name;
  const rows = await conn.getProgramAccounts(programId, { filters: [{ memcmp: { offset: 0, bytes: utils.bytes.bs58.encode(Uint8Array.from(disc)) } }] });
  const statuses = rows.map((r) => {
    const raw = program.coder.accounts.decode(name, r.account.data);
    return Object.keys(raw.status)[0].replace(/^./, (c) => c.toUpperCase());
  });
  return cutoverReadiness(feature, statuses);
}

async function local() {
  const problems = [];
  const curve = JSON.parse(readFileSync(p("zk/spec/curve.json"), "utf8")).curve;
  if (curve !== "bls12381") problems.push(`zk/spec/curve.json says ${curve}, not bls12381`);
  for (const c of ["open", "refresh", "settle"]) {
    const zkey = p(`zk/build/${c}_final.zkey`);
    if (!existsSync(zkey)) { problems.push(`zk/build/${c}_final.zkey is missing (cd zk && npm run setup:dev, or the ceremony's keys)`); continue; }
    const fromKey = await snarkjs.zKey.exportVerificationKey(zkey);
    const committed = JSON.parse(readFileSync(p(`zk/spec/vkeys/${c}_vkey.json`), "utf8"));
    if (JSON.stringify(fromKey) !== JSON.stringify(committed)) problems.push(`zk/build/${c}_final.zkey does not give zk/spec/vkeys/${c}_vkey.json`);
  }
  const { vkRs } = await import(new URL("zk/scripts/export-vk.mjs", root).href);
  if (vkRs() !== readFileSync(p("programs/ringside_zk_perps/src/vk.rs"), "utf8")) problems.push("programs/ringside_zk_perps/src/vk.rs is not what scripts/export-vk.mjs writes from zk/spec/vkeys");
  const c = globalThis.curve_bls12381 ?? globalThis.curve_bn128;
  await c?.terminate?.();
  return problems;
}

async function main() {
  const o = parse(process.argv.slice(2));
  if (!o.rpc || !o.program) throw new Error("usage: --rpc <url> --program <programId> [--idl <path>] [--skip-local]");
  const r = await onChain(o.rpc, new PublicKey(o.program), o.idl ?? p("target/idl/ringside_zk_perps.json"));
  console.log("ZkAccounts by status: " + STATUSES.map((s) => `${s} ${r.counts[s]}`).join(", "));
  const problems = [...r.reasons];
  if (!o["skip-local"]) problems.push(...(await local()));
  if (problems.length) {
    for (const x of problems) console.log(`NOT READY: ${x}`);
    process.exitCode = 1;
  } else {
    console.log("READY: SIMD-0388 is active, every account is Done, and the local keys, vkeys and vk.rs agree.");
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error(e.message ?? e); process.exitCode = 1; });
}
