// Read-only preflight for upgrading a deployed ZK perps program (docs/zk-bls12381-cutover.md). The deploy scripts run it as their gate
// (scripts/zk-gate.sh), and stop on a non-zero exit.
//   node scripts/zk-cutover-check.mjs --rpc <url> --program <programId> [--idl <path>] [--skip-local] [--strand-accounts] [--allow-new]
// Checks, and exits 1 if any fails (also when the RPC cannot be read):
//   on chain: there is a program at the id; SIMD-0388 (BLS12-381 syscalls) is active; every ZkAccount is Done (counts per status).
//   locally:  zk/spec/curve.json says bls12381; each zk/build/*_final.zkey gives the verifying key in zk/spec/vkeys; and
//             programs/ringside_zk_perps/src/vk.rs is what scripts/export-vk.mjs writes from those keys.
// --strand-accounts overrides ONLY the accounts that are not Done, and prints how many would be stranded. Every other check still applies.
// --allow-new passes when the program is not deployed yet (a first deploy has nothing to drain).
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

const SWITCHES = ["skip-local", "strand-accounts", "allow-new"];
const VALUES = ["rpc", "program", "idl"];
function parse(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("--")) throw new Error(`unexpected argument ${argv[i]}`);
    const k = argv[i].slice(2);
    if (SWITCHES.includes(k)) { o[k] = true; continue; }
    if (!VALUES.includes(k)) throw new Error(`unknown flag ${argv[i]}`);
    const v = argv[++i]; if (v === undefined) throw new Error(`${argv[i - 1]} needs a value`);
    o[k] = v;
  }
  return o;
}

/** Null when there is no program at the id. Any failed read throws. */
async function onChain(rpc, programId, idlPath) {
  const conn = new Connection(rpc, "confirmed");
  if (!(await conn.getAccountInfo(programId))) return null;
  const feature = featureState(await conn.getAccountInfo(SIMD_0388_FEATURE));
  const idl = JSON.parse(readFileSync(idlPath, "utf8"));
  const program = zkProgram({ connection: conn }, programId, idl);
  const disc = idl.accounts.find((x) => x.name.toLowerCase() === "zkaccount")?.discriminator;
  if (!disc) throw new Error("IDL has no ZkAccount");
  const rows = await conn.getProgramAccounts(programId, { filters: [{ memcmp: { offset: 0, bytes: utils.bytes.bs58.encode(Uint8Array.from(disc)) } }] });
  const statuses = rows.map((r) => {
    const raw = program.coder.accounts.decode("zkAccount", r.account.data);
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

/** The whole check. Returns the exit code; only a bad command line throws. `local` is injectable for tests. */
export async function run(argv, { local: localCheck = local, log = console.log } = {}) {
  const o = parse(argv);
  if (!o.rpc || !o.program) throw new Error("usage: --rpc <url> --program <programId> [--idl <path>] [--skip-local] [--strand-accounts] [--allow-new]");
  const programId = new PublicKey(o.program);
  let r, localProblems;
  try {
    r = await onChain(o.rpc, programId, o.idl ?? p("target/idl/ringside_zk_perps.json"));
    if (r === null) {
      if (o["allow-new"]) { log(`${programId.toBase58()} is not deployed on this cluster: a first deploy, nothing to drain.`); return 0; }
      log(`NOT READY: there is no program at ${programId.toBase58()} on this cluster (wrong --program or --rpc?)`);
      return 1;
    }
    log("ZkAccounts by status: " + STATUSES.map((s) => `${s} ${r.counts[s]}`).join(", "));
    localProblems = o["skip-local"] ? [] : await localCheck();
  } catch (e) {
    log(`NOT READY: the check could not complete: ${String(e?.message ?? e).replace(/api-key=[A-Za-z0-9-]+/g, "api-key=<redacted>")}`);
    return 1;
  }
  const override = o["strand-accounts"] && r.blocking > 0;
  const problems = [...r.reasons.filter((x) => !(override && x === r.blockingReason)), ...localProblems];
  for (const x of problems) log(`NOT READY: ${x}`);
  if (problems.length) return 1;
  if (override) log(`OVERRIDE (--strand-accounts): ${r.blocking} account(s) would be stranded by an upgrade that changes the proof system or keys. They could not be settled afterwards.`);
  else log(`READY: SIMD-0388 is active and every account is Done${o["skip-local"] ? " (local keys not checked)" : ", and the local keys, vkeys and vk.rs agree"}.`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  run(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => { console.error(e.message ?? e); process.exitCode = 1; });
}
