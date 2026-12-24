// Read-only preflight for upgrading a deployed ZK perps program (docs/zk-bls12381-cutover.md). The deploy scripts run it as their gate
// (scripts/zk-gate.sh), and stop on a non-zero exit.
//   node scripts/zk-cutover-check.mjs --rpc <url> --program <programId> [--so <path>] [--idl <path>] [--skip-local] [--strand-accounts] [--allow-new] [--first-deploy] [--no-markets-yet]
// Checks, and exits 1 if any fails (also when the RPC cannot be read):
//   on chain: the id is an upgradeable program (loader-owned program and program data accounts) holding a ZK perps build; it has at least one
//             ZkMarket (the listed ones and those at the addresses of ids 1 to 64), and each market's liable_accounts equals the number of its
//             ZkAccounts that are not Done, so a short or empty account list cannot pass; every ZkMarket and ZkMarketExt has the length and address
//             the new build expects (no drain or flag excuses one that does not); SIMD-0388 (BLS12-381 syscalls) is active; every ZkAccount is Done.
//   locally:  zk/spec/curve.json says bls12381; each zk/build/*_final.zkey gives the verifying key in zk/spec/vkeys, and so does any proving file
//             already built into the page (app/public/zk, dist-app/zk); and programs/ringside_zk_perps/src/vk.rs is what scripts/export-vk.mjs writes.
// The drain (every account Done) and the local key check are needed only when the proofs change. With --so (the build about to be deployed; the
// deploy scripts pass it), the drain is not asked for when every verifying key of vk.rs is in the deployed program's data account AND in that
// build, both carry the same proof marker (the proof version and key fingerprint, programs/ringside_zk_perps/src/proof.rs), which vk.rs and the
// IDL name too, and every account has the length and the address the new build's IDL expects. The local key check is skipped when the keys match. Anything missing or unreadable requires the drain.
// --strand-accounts overrides ONLY the accounts that are not Done, and prints how many would be stranded. Every other check still applies.
// A build given with --so must hold the --program id, for a first deploy and for an upgrade.
// --allow-new is for a first deploy (nothing to drain): no account at the id and none at its program data address. It still needs --so, a ZK perps
// build holding every verifying key of vk.rs, and the local key check.
// --first-deploy is --allow-new that refuses when anything is already at the id, so that a deploy line pasted again stops instead of upgrading.
// --no-markets-yet passes a deployed program that has no market and no ZkAccount (deployed, not yet set up). It is refused if a market exists.
// A pass always ends with a line starting READY or OVERRIDE; scripts/zk-gate.sh requires it.
// It signs and sends nothing, takes no keypair, and prints only public account counts.
// Run after `npm run build` (reads dist/).
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Connection, PublicKey } from "@solana/web3.js";
import { utils } from "@coral-xyz/anchor";
import { BN } from "../dist/perps/anchor.js";
import { zkProgram } from "../dist/zk/program.js";
import { SIMD_0388_FEATURE, featureState, cutoverReadiness, STATUSES } from "../dist/zk/cutover.js";
import { vkPieces, missingKeys } from "../dist/zk/vkbytes.js";
import { proofOfBinary, proofOfIdl, proofOfVkRs, proofText, sameProof } from "../dist/zk/proofid.js";
import { opensBlockedBy } from "../dist/zk/admin-guards.js";
import { provingProblems, zkeyProblem } from "./zk-proving-check.mjs";

const root = new URL("../../", import.meta.url);
const p = (rel) => fileURLToPath(new URL(rel, root));

const SWITCHES = ["skip-local", "strand-accounts", "allow-new", "first-deploy", "no-markets-yet"];
const VALUES = ["rpc", "program", "idl", "so"];
const LOADER = "BPFLoaderUpgradeab1e11111111111111111111111";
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

const programDataAddress = (programId) => PublicKey.findProgramAddressSync([programId.toBuffer()], new PublicKey(LOADER))[0];

/** The program data of the upgradeable program at the id, or null when there is no account at the id. Throws when it is anything else. */
async function programData(conn, programId) {
  const program = await conn.getAccountInfo(programId);
  if (!program) return null;
  if (program.owner.toBase58() !== LOADER || !program.executable || program.data.length !== 36 || program.data.readUInt32LE(0) !== 2)
    throw new Error(`${programId.toBase58()} is not an upgradeable program`);
  const key = new PublicKey(program.data.subarray(4, 36));
  const data = await conn.getAccountInfo(key);
  if (!data || data.owner.toBase58() !== LOADER || data.data.length < 45 || data.data.readUInt32LE(0) !== 3)
    throw new Error(`${key.toBase58()} is not the program data of ${programId.toBase58()}`);
  return data.data;
}

const u64le = (bn, size) => bn.toArrayLike(Buffer, "le", size);
/** How each account type is addressed (its PDA seeds). */
const SEEDS = {
  zkAccount: (a) => [Buffer.from("zkacct"), a.market.toBuffer(), a.owner.toBuffer(), u64le(a.accountId, 8)],
  zkMarket: (a) => [Buffer.from("zkmarket"), new BN(a.id).toArrayLike(Buffer, "le", 4)],
  zkMarketExt: (a) => [Buffer.from("zkmktext"), a.market.toBuffer()],
};
/** Market ids read at their own addresses, whatever the listing says. */
const PROBED_IDS = Array.from({ length: 64 }, (_, i) => i + 1);
const derive = (name, a, programId) => PublicKey.findProgramAddressSync(SEEDS[name](a), programId)[0];
/** The seed of a market's address, which only a ZK perps build of this repository holds. */
const isZkBuild = (elf) => elf.subarray(0, 4).toString("latin1") === "\x7fELF" && elf.includes("zkmarket");

/**
 * Every account of one type, decoded with the new build's IDL, and what does not fit that build: a length it does not expect, or an address its
 * fields do not derive. `at` are addresses read directly, whether or not the listing has them. A row that cannot be decoded throws.
 */
async function accountsOf(conn, program, idl, name, at = []) {
  const disc = idl.accounts.find((x) => x.name.toLowerCase() === name.toLowerCase())?.discriminator;
  if (!disc) {
    if (name === "zkMarketExt") return { rows: [], misfits: [] }; // a build from before the extension
    throw new Error(`IDL has no ${name}`);
  }
  const listing = await conn.getProgramAccounts(program.programId, { filters: [{ memcmp: { offset: 0, bytes: utils.bytes.bs58.encode(Uint8Array.from(disc)) } }] });
  const byAddress = new Map(listing.map((r) => [r.pubkey.toBase58(), r])); // one row per address
  const unlisted = at.filter((key) => !byAddress.has(key.toBase58()));
  const read = unlisted.length ? await conn.getMultipleAccountsInfo(unlisted) : [];
  read.forEach((account, i) => {
    // Anyone can send lamports to an address; only the program's own accounts count.
    if (account?.owner.equals(program.programId)) byAddress.set(unlisted[i].toBase58(), { pubkey: unlisted[i], account });
  });
  const rows = [...byAddress.values()];
  const size = program.coder.accounts.size(name);
  const misfits = [];
  const out = rows.map((r) => {
    let a;
    try { a = program.coder.accounts.decode(name, r.account.data); } catch (e) {
      throw new Error(`${name} ${r.pubkey.toBase58()} (${r.account.data.length} bytes) cannot be decoded with this IDL, which expects ${size} (${e.message}). `
        + "If the program is an older build (the previous pilot after a path B move), pass --idl <the deployed build's IDL> (docs/zk-bls12381-cutover.md, path A step 1).");
    }
    if (r.account.data.length !== size) misfits.push(`${name} ${r.pubkey.toBase58()} is ${r.account.data.length} bytes, not ${size}`);
    else if (!derive(name, a, program.programId).equals(r.pubkey)) misfits.push(`${name} ${r.pubkey.toBase58()} is not at the address its fields derive`);
    return { key: r.pubkey, ...a };
  });
  return { rows: out, misfits };
}

const statusName = (a) => Object.keys(a.status)[0].replace(/^./, (c) => c.toUpperCase());

/** Why the account list cannot be trusted as complete: the markets count their own accounts that are not Done. */
function countProblems(markets, accounts, noMarketsYet) {
  if (noMarketsYet && markets.length) return markets.map((m) => `--no-markets-yet, but market ${m.id} exists`);
  if (!markets.length) {
    if (noMarketsYet && !accounts.length) return [];
    return [accounts.length ? `the program lists ${accounts.length} ZkAccount(s) but no ZkMarket` : "there is no ZkMarket at this program (wrong --program? A program deployed but not yet set up needs --no-markets-yet)"];
  }
  const live = accounts.filter((a) => statusName(a) !== "Done");
  const problems = markets.map((m) => {
    const listed = live.filter((a) => a.market.equals(m.key)).length;
    return Number(m.liableAccounts) === listed ? null : `market ${m.id} counts ${m.liableAccounts} account(s) not Done, the listing has ${listed} (an incomplete read, or accounts changing right now: run again)`;
  }).filter(Boolean);
  const stray = accounts.filter((a) => !markets.some((m) => m.key.equals(a.market))).length;
  if (stray) problems.push(`${stray} account(s) belong to a market that was not found`);
  return problems;
}

const blocked = (m) => opensBlockedBy(m.tiers.map((t) => BigInt(t.toString())), { lpCapital: BigInt(m.lpCapital.toString()), maxLev: m.maxLev, oiInsuranceMultBps: BigInt(m.oiInsuranceMultBps.toString()) });

/** Null when there is no program at the id. Any failed read throws. */
async function onChain(rpc, programId, idlPath, o) {
  const conn = new Connection(rpc, "confirmed");
  const data = await programData(conn, programId);
  if (!data) {
    if (await conn.getAccountInfo(programDataAddress(programId))) throw new Error("there is no program account at the id, yet its program data exists: the read cannot be trusted");
    return null;
  }
  if (!isZkBuild(data.subarray(45))) throw new Error(`the program at ${programId.toBase58()} is not a ZK perps build (wrong --program?)`);
  const feature = featureState(await conn.getAccountInfo(SIMD_0388_FEATURE));
  const idl = JSON.parse(readFileSync(idlPath, "utf8"));
  const program = zkProgram({ connection: conn }, programId, idl);
  const accounts = await accountsOf(conn, program, idl, "zkAccount");
  const markets = await accountsOf(conn, program, idl, "zkMarket", PROBED_IDS.map((id) => derive("zkMarket", { id }, programId)));
  const exts = await accountsOf(conn, program, idl, "zkMarketExt", markets.rows.map((m) => derive("zkMarketExt", { market: m.key }, programId)));
  return {
    idl,
    ...cutoverReadiness(feature, accounts.rows.map(statusName)),
    data,
    markets: markets.rows.length,
    open: markets.rows.filter((m) => !blocked(m)).map((m) => m.id).sort((a, b) => a - b),
    misfits: accounts.misfits, // a drain answers these
    unusable: [...markets.misfits, ...exts.misfits], // nothing answers these: the markets stay after a drain
    countProblems: countProblems(markets.rows, accounts.rows, o["no-markets-yet"]),
  };
}

/** Why the proofs change (or cannot be told not to), from the proof markers of both builds; null when both name the pair in vk.rs and the IDL. */
function proofChange(deployed, so, vkRs, idl) {
  const [a, b] = [proofOfBinary(deployed), proofOfBinary(so)];
  if (!("id" in a)) return `the deployed program's proof version is not known: ${a.why}`;
  if (!("id" in b)) return `the new build's proof version is not known: ${b.why}`;
  if (!sameProof(a.id, b.id)) return `the deployed program accepts proofs of ${proofText(a.id)}, and the new build of ${proofText(b.id)}`;
  for (const [where, id] of [["vk.rs", proofOfVkRs(vkRs)], ["the IDL", proofOfIdl(idl)]]) {
    if (!id || !sameProof(id, b.id)) return `the new build accepts proofs of ${proofText(b.id)}, but ${where} names ${id ? proofText(id) : "none"}`;
  }
  return null;
}

/** Whether the deployed program and the new build both accept the same proofs, those of vk.rs. Anything unclear is a no, with the reason. */
function sameKeys(data, soPath, idl) {
  try {
    if (!soPath) return { same: false, why: "no --so: the build to be deployed is not known" };
    const vkRs = readFileSync(p("programs/ringside_zk_perps/src/vk.rs"), "utf8");
    const pieces = vkPieces(vkRs);
    if (!pieces) return { same: false, why: "vk.rs could not be read as three verifying keys" };
    const deployed = data.subarray(45); // tag, slot and upgrade authority come first
    if (deployed.subarray(0, 4).toString("latin1") !== "\x7fELF") return { same: false, why: "the program data holds no ELF" };
    const so = readFileSync(soPath);
    for (const [where, elf] of [["the deployed program", deployed], [soPath, so]]) {
      const missing = missingKeys(elf, pieces);
      if (missing.length) return { same: false, why: `${missing.length} of ${pieces.length} verifying-key blocks of vk.rs are not in ${where} (${missing[0]})` };
    }
    const why = proofChange(deployed, so, vkRs, idl);
    return why ? { same: false, why } : { same: true, proof: proofText(proofOfBinary(so).id) };
  } catch (e) {
    return { same: false, why: `the keys could not be compared: ${redact(e)}` };
  }
}

const redact = (e) => String(e?.message ?? e).replace(/api-key=[A-Za-z0-9-]+/g, "api-key=<redacted>");

/** A program built for another id rejects every instruction sent to this one, so the id's 32 bytes must be in the build (declare_id). */
function idProblems(soPath, programId) {
  let elf;
  try { elf = readFileSync(soPath); } catch (e) { return [`${soPath} cannot be read: ${redact(e)}`]; }
  return elf.includes(programId.toBuffer()) ? [] : [`${soPath} does not hold the program id ${programId.toBase58()} (set declare_id! to it and build again)`];
}

/** Whether the build about to be deployed for the first time is a ZK perps build holding every verifying key of vk.rs. */
function buildProblems(soPath) {
  if (!soPath) return ["a first deploy needs --so <the build to be deployed>"];
  const vkRs = readFileSync(p("programs/ringside_zk_perps/src/vk.rs"), "utf8");
  const pieces = vkPieces(vkRs);
  if (!pieces) return ["vk.rs could not be read as three verifying keys"];
  const elf = readFileSync(soPath);
  if (!isZkBuild(elf)) return [`${soPath} is not a ZK perps build`];
  const missing = missingKeys(elf, pieces);
  if (missing.length) return [`${missing.length} of ${pieces.length} verifying-key blocks of vk.rs are not in ${soPath} (build again after export-vk)`];
  const built = proofOfBinary(elf), want = proofOfVkRs(vkRs);
  if (!("id" in built)) return [`${soPath}: ${built.why}`];
  return want && sameProof(built.id, want) ? [] : [`the proof marker of ${soPath} (${proofText(built.id)}) is not the one in vk.rs (build again after export-vk)`];
}

export async function local({ pageDirs = [p("client/app/public/zk"), p("client/dist-app/zk")] } = {}) {
  const problems = [];
  const curve = JSON.parse(readFileSync(p("zk/spec/curve.json"), "utf8")).curve;
  if (curve !== "bls12381") problems.push(`zk/spec/curve.json says ${curve}, not bls12381`);
  for (const c of ["open", "refresh", "settle"]) {
    const zkey = join(p("zk/build"), `${c}_final.zkey`);
    if (!existsSync(zkey)) { problems.push(`zk/build/${c}_final.zkey is missing (copy the kept proving files that match vk.rs, or the ceremony's, into zk/build)`); continue; }
    const why = await zkeyProblem(zkey, c);
    if (why) problems.push(why);
  }
  for (const dir of pageDirs) problems.push(...await provingProblems(dir, { requireAll: false }));
  const { vkRs } = await import(new URL("zk/scripts/export-vk.mjs", root).href);
  if (vkRs() !== readFileSync(p("programs/ringside_zk_perps/src/vk.rs"), "utf8")) problems.push("programs/ringside_zk_perps/src/vk.rs is not what scripts/export-vk.mjs writes from zk/spec/vkeys");
  return problems;
}

/** The whole check. Returns the exit code; only a bad command line throws. `local` is injectable for tests. */
export async function run(argv, { local: localCheck = local, log = console.log } = {}) {
  const o = parse(argv);
  if (!o.rpc || !o.program) throw new Error("usage: --rpc <url> --program <programId> [--so <path>] [--idl <path>] [--skip-local] [--strand-accounts] [--allow-new] [--first-deploy] [--no-markets-yet]");
  const programId = new PublicKey(o.program);
  let r, keys, localProblems;
  try {
    if (o["first-deploy"]) {
      if (await new Connection(o.rpc, "confirmed").getAccountInfo(programId)) {
        log(`NOT READY: ${programId.toBase58()} is already on this cluster, so this is not a first deploy. If the deploy has finished, go on to the next step.`);
        return 1;
      }
      o["allow-new"] = true;
    }
    r = await onChain(o.rpc, programId, o.idl ?? p("target/idl/ringside_zk_perps.json"), o);
    if (r === null) {
      if (!o["allow-new"]) {
        log(`NOT READY: there is no program at ${programId.toBase58()} on this cluster (wrong --program or --rpc?)`);
        return 1;
      }
      const build = buildProblems(o.so);
      const problems = [...build, ...(build.length ? [] : idProblems(o.so, programId)), ...(o["skip-local"] ? [] : await localCheck())];
      for (const x of problems) log(`NOT READY: ${x}`);
      if (problems.length) return 1;
      log(`READY: ${programId.toBase58()} is not deployed on this cluster: a first deploy, nothing to drain. ${o.so} holds vk.rs's keys${o["skip-local"] ? " (local keys not checked)" : ", and the local keys, vkeys and vk.rs agree"}.`);
      return 0;
    }
    log(`${r.markets} market(s). ZkAccounts by status: ` + STATUSES.map((s) => `${s} ${r.counts[s]}`).join(", "));
    if (r.markets) log(r.open.length ? `New opens are NOT blocked on market(s) ${r.open.join(", ")}.` : "New opens are blocked on every market.");
    keys = sameKeys(r.data, o.so, r.idl);
    localProblems = keys.same || o["skip-local"] ? [] : await localCheck();
  } catch (e) {
    log(`NOT READY: the check could not complete: ${redact(e)}`);
    return 1;
  }
  const drain = !keys.same || r.misfits.length > 0;
  if (!keys.same) log(`Drain required: ${keys.why}.`);
  else if (drain) log(`Drain required: the keys are unchanged, but the account layout does not fit the new build (${r.misfits.length} account(s), e.g. ${r.misfits[0]}).`);
  else log(`KEYS UNCHANGED: every verifying key of all three circuits in vk.rs is in the deployed program and in ${o.so}, both carry the proof marker ${keys.proof}, and every account fits the new build's layout. No drain is needed.`);
  const override = drain && o["strand-accounts"] && r.blocking > 0;
  const problems = [...r.unusable.map((x) => `${x}: the new build cannot use it, and a drain does not change that`), ...r.countProblems, ...(o.so ? idProblems(o.so, programId) : []), ...r.reasons.filter((x) => !((!drain || override) && x === r.blockingReason)), ...localProblems];
  for (const x of problems) log(`NOT READY: ${x}`);
  if (problems.length) return 1;
  const note = r.markets ? "" : " The program has no market yet.";
  if (override) log(`OVERRIDE (--strand-accounts): ${r.blocking} account(s) would be stranded by this upgrade. They could not be refreshed or settled afterwards: `
    + (r.misfits.length ? `the new build cannot read ${r.misfits.length} of the program's accounts, so those could not be refunded either (redeploying the old build is the only way back). For any it can read, the owner gets` : "their owners get")
    + ` the collateral back, with no profit or loss.${note}`);
  else if (!drain) log(`READY: SIMD-0388 is active, and the proof keys and account layout do not change.${note}`);
  else log(`READY: SIMD-0388 is active and every account is Done${o["skip-local"] ? " (local keys not checked)" : ", and the local keys, vkeys and vk.rs agree"}.${note}`);
  return 0;
}

const isMain = () => { try { return !!process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]); } catch { return false; } };
if (isMain()) {
  process.exitCode = 1; // a promise that never settles must not read as a pass
  run(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => { console.error(e.message ?? e); process.exitCode = 1; });
}
