// The drain gate in front of every upgrade of a deployed ZK program (client/scripts/zk-cutover-check.mjs, scripts/zk-gate.sh,
// scripts/zk-upgrade.sh, scripts/devnet.sh), against a local fake RPC. Nothing here reaches a real cluster.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { BN } from "../dist/perps/anchor.js";
import { zkProgram, lpWithdrawIx } from "../dist/zk/program.js";
import { lpWithdrawable } from "../dist/zk/admin-guards.js";
import { vkPieces } from "../dist/zk/vkbytes.js";
import { run } from "../scripts/zk-cutover-check.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const idl = JSON.parse(readFileSync(join(root, "target/idl/ringside_zk_perps.json"), "utf8"));
const PROGRAM = Keypair.generate().publicKey;
const coder = zkProgram({ connection: new Connection("http://127.0.0.1:1") }, PROGRAM, idl).coder.accounts;

/** An encoded ZkAccount with the given status, every other field zero. */
async function zkAccount(status) {
  const def = idl.types.find((t) => t.name.toLowerCase() === "zkaccount");
  const zero = (t) => {
    if (t === "pubkey") return PublicKey.default;
    if (t === "bool") return false;
    if (/^[ui](8|16|32)$/.test(t)) return 0;
    if (/^[ui](64|128)$/.test(t)) return new BN(0);
    if (t.array) return Array.from({ length: t.array[1] }, () => zero(t.array[0]));
    throw new Error(`no zero for ${JSON.stringify(t)}`);
  };
  const camel = (s) => s.replace(/_(\w)/g, (_, c) => c.toUpperCase());
  const o = Object.fromEntries(def.type.fields.map((f) => [camel(f.name), f.name === "status" ? { [status]: {} } : zero(f.type)]));
  return coder.encode("zkAccount", o);
}

const b64 = (data, owner) => ({ data: [Buffer.from(data).toString("base64"), "base64"], executable: false, lamports: 1, owner, rentEpoch: 0 });
// ---- built programs: an SBPFv3 ELF header followed by the constants of this checkout's vk.rs, read here independently of the check ----
const vkRs = readFileSync(join(root, "programs/ringside_zk_perps/src/vk.rs"), "utf8");
const bytesOf = (list) => Buffer.from(list.split(",").map((x) => x.trim()).filter(Boolean).map((x) => Number(x.replace(/u8$/, ""))));
/** Per circuit: the four points and the IC table as one block, as the compiler lays them out. */
const KEYS = ["OPEN_VK", "REFRESH_VK", "SETTLE_VK"].map((c) => {
  const body = vkRs.slice(vkRs.indexOf(`pub const ${c}`)).split("\n};")[0];
  const points = ["alpha_g1", "beta_g2", "gamma_g2", "delta_g2"].map((f) => bytesOf(new RegExp(`${f}: \\[([^\\]]*)\\]`).exec(body)[1]));
  const ic = Buffer.concat([...body.slice(body.indexOf("ic: &[") + 6).matchAll(/\[([^\[\]]+)\]/g)].map((m) => bytesOf(m[1])));
  return [...points, ic];
});
const elfHeader = () => { const e = Buffer.alloc(64); e.write("\x7fELF", "latin1"); e.writeUInt32LE(3, 48); return e; };
/** `change` is [circuit, piece]: that constant differs by one byte. */
function program(change) {
  const keys = KEYS.map((k) => k.map((b) => Buffer.from(b)));
  if (change) keys[change[0]][change[1]][5] ^= 1;
  return Buffer.concat([elfHeader(), ...keys.flat().flatMap((b) => [b, Buffer.alloc(7)])]);
}
const scratch = [];
const tmp = (prefix) => { const d = mkdtempSync(join(tmpdir(), prefix)); scratch.push(d); return d; };
after(() => scratch.forEach((d) => rmSync(d, { recursive: true, force: true })));
const soFile = (bytes) => { const f = join(tmp("so-"), "p.so"); writeFileSync(f, bytes); return f; };

const LOADER = "BPFLoaderUpgradeab1e11111111111111111111111";
const PROGRAM_DATA = Keypair.generate().publicKey;
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const programAccount = () => Buffer.concat([u32(2), PROGRAM_DATA.toBuffer()]);
const dataAccount = (elf) => Buffer.concat([u32(3), Buffer.alloc(8), Buffer.from([1]), Buffer.alloc(32), elf]);

/** A fake cluster: `statuses` of the program's accounts; `fail` names a method that errors; `elf` is the deployed program. */
async function fakeRpc({ statuses = [], fail = null, deployed = true, feature = true, elf = Buffer.concat([elfHeader(), Buffer.alloc(100)]), data = dataAccount(elf), dataOwner = LOADER } = {}) {
  const rows = await Promise.all(statuses.map(async (s) => ({ pubkey: Keypair.generate().publicKey.toBase58(), account: b64(await zkAccount(s), PROGRAM.toBase58()) })));
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const { id, method, params } = JSON.parse(body);
      const reply = (x) => res.end(JSON.stringify({ jsonrpc: "2.0", id, ...x }));
      res.setHeader("content-type", "application/json");
      if (fail === method) return reply({ error: { code: -32000, message: `${method} failed` } });
      if (method === "getProgramAccounts") return reply({ result: rows });
      if (method === "getAccountInfo") {
        const isProgram = params[0] === PROGRAM.toBase58();
        const slot = new Uint8Array(9); slot[0] = 1; slot[1] = 5;
        if (params[0] === PROGRAM_DATA.toBase58()) {
          if (fail === "programData") return reply({ error: { code: -32000, message: "program data failed" } });
          return reply({ result: { context: { slot: 1 }, value: data && b64(data, dataOwner) } });
        }
        const value = isProgram
          ? (deployed ? { ...b64(programAccount(), LOADER), executable: true } : null)
          : (feature ? b64(slot, "Feature111111111111111111111111111111111111") : null);
        return reply({ result: { context: { slot: 1 }, value } });
      }
      reply({ error: { code: -32601, message: "unexpected method" } });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

async function check(rpcOpts, flags = [], local = async () => []) {
  const rpc = await fakeRpc(rpcOpts);
  const out = [];
  try {
    const code = await run(["--rpc", rpc.url, "--program", PROGRAM.toBase58(), ...flags], { local, log: (l) => out.push(l) });
    return { code, text: out.join("\n") };
  } finally { await rpc.close(); }
}

test("gate: passes only with every account Done", async () => {
  const ok = await check({ statuses: ["done", "done"] });
  assert.equal(ok.code, 0, ok.text);
  assert.match(ok.text, /READY/);
  for (const s of ["pendingOpen", "open", "pendingClose", "closed", "forfeited"]) {
    const r = await check({ statuses: ["done", s] });
    assert.equal(r.code, 1, s);
    assert.match(r.text, /NOT READY: 1 account/);
  }
});

test("gate: fails closed when the RPC cannot be read", async () => {
  for (const fail of ["getProgramAccounts", "getAccountInfo"]) {
    for (const flags of [[], ["--strand-accounts"], ["--allow-new"]]) {
      const r = await check({ statuses: ["done"], fail }, flags);
      assert.equal(r.code, 1, `${fail} ${flags}`);
      assert.doesNotMatch(r.text, /^READY|OVERRIDE/m);
    }
  }
  const dead = await run(["--rpc", "http://127.0.0.1:1", "--program", PROGRAM.toBase58()], { local: async () => [], log: () => {} });
  assert.equal(dead, 1);
});

test("gate: --strand-accounts is explicit, counts what would be stranded, and overrides nothing else", async () => {
  const r = await check({ statuses: ["open", "closed", "done"] }, ["--strand-accounts"]);
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /OVERRIDE \(--strand-accounts\): 2 account\(s\) would be stranded/);
  assert.equal((await check({ statuses: ["open"], feature: false }, ["--strand-accounts"])).code, 1);
  assert.equal((await check({ statuses: ["open"] }, ["--strand-accounts"], async () => ["keys differ"])).code, 1);
  await assert.rejects(check({ statuses: ["open"] }, ["--strand-account"]), /unknown flag/);
});

test("gate: no program at the id is a refusal, unless a first deploy is allowed", async () => {
  assert.equal((await check({ deployed: false })).code, 1);
  const fresh = await check({ deployed: false }, ["--allow-new"]);
  assert.equal(fresh.code, 0, fresh.text);
  assert.match(fresh.text, /not deployed/);
  assert.equal((await check({ statuses: ["open"] }, ["--allow-new"])).code, 1, "an existing program is still checked");
});

// ---- the drain is only asked for when the proof keys change ----
const notNeeded = async () => { throw new Error("local keys were asked for"); };

test("unchanged keys: no drain, and no local zkeys needed", async () => {
  const so = soFile(program());
  const r = await check({ statuses: ["open", "closed"], elf: program() }, ["--so", so], notNeeded);
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /KEYS UNCHANGED/);
  assert.match(r.text, /open|Open 1/);
  assert.doesNotMatch(r.text, /OVERRIDE/);
  assert.equal((await check({ statuses: ["open"], elf: program(), feature: false }, ["--so", so], notNeeded)).code, 1, "SIMD-0388 still counts");
});

test("one changed key, in the deployed program or in the new build, requires the drain", async () => {
  for (const circuit of [0, 1, 2]) {
    for (const piece of [3, 4]) { // delta and the IC table differ per circuit
      for (const [deployed, built] of [[program([circuit, piece]), program()], [program(), program([circuit, piece])]]) {
        const r = await check({ statuses: ["open"], elf: deployed }, ["--so", soFile(built)]);
        assert.equal(r.code, 1, `${circuit} ${piece}: ${r.text}`);
        assert.match(r.text, /Drain required/);
        assert.match(r.text, /NOT READY: 1 account/);
      }
    }
  }
});

test("anything unclear about the deployed program or the new build requires the drain", async () => {
  const same = program(), so = soFile(same);
  const cases = [
    ["program data read fails", { fail: "programData" }],
    ["no program data", { data: null }],
    ["truncated", { data: dataAccount(same.subarray(0, same.length - 200)) }],
    ["header only", { data: dataAccount(same).subarray(0, 30) }],
    ["not a program data account", { data: Buffer.concat([u32(1), dataAccount(same).subarray(4)]) }],
    ["another owner", { dataOwner: "11111111111111111111111111111111" }],
    ["not an ELF", { elf: Buffer.concat([Buffer.from("junk"), same.subarray(4)]) }],
  ];
  for (const [why, opts] of cases) {
    const r = await check({ statuses: ["open"], elf: same, ...opts }, ["--so", so]);
    assert.equal(r.code, 1, `${why}: ${r.text}`);
    assert.match(r.text, /Drain required/, why);
  }
  for (const flags of [[], ["--so", "/nowhere.so"]]) assert.equal((await check({ statuses: ["open"], elf: same }, flags)).code, 1, `${flags}`);
  assert.equal((await check({ statuses: ["done"], fail: "programData" }, ["--so", so])).code, 0, "a drained program passes as before");
});

test("vk.rs that cannot be read as three keys never counts as unchanged", () => {
  assert.equal(vkPieces(vkRs).length, 15);
  for (const bad of ["", vkRs.replace("pub const SETTLE_VK", "pub const OTHER_VK"), vkRs.replace("alpha_g1: [", "alpha_g1: [999u8, "), vkRs.replace("ic: &[", "ic: OTHER[")]) assert.equal(vkPieces(bad), null);
});

test("zk-upgrade.sh: with unchanged keys it deploys over undrained accounts, on a machine without zk/build", { timeout: 300_000 }, async () => {
  const box = sandbox(), rpc = await fakeRpc({ statuses: ["open"], elf: program() });
  writeFileSync(join(box.dir, "target/deploy/ringside_zk_perps.so"), program());
  const r = await sh(upgradeArgs(rpc.url), { cwd: box.dir, env: box.env });
  await rpc.close();
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /KEYS UNCHANGED/);
  assert.match(box.calls(), /program deploy/);
});

// ---- the scripts that deploy ----
const sh = (args, opts) => new Promise((resolve) => {
  const p = spawn("bash", args, opts);
  let out = "";
  p.stdout.on("data", (c) => { out += c; });
  p.stderr.on("data", (c) => { out += c; });
  p.on("close", (status) => resolve({ status, out }));
});
const stub = (bin, name, body) => { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755); };

/** A copy of the deploy scripts with a fake `solana` that records its calls. `nodeExit` also stubs node and npm. */
function sandbox({ nodeExit } = {}) {
  const dir = tmp("gate-"), bin = join(dir, "bin"), log = join(dir, "calls.log");
  for (const d of ["bin", "scripts", "target/deploy"]) mkdirSync(join(dir, d), { recursive: true });
  for (const f of ["zk-upgrade.sh", "zk-gate.sh", "sbf-common.sh", "devnet.sh"]) if (existsSync(join(root, "scripts", f))) copyFileSync(join(root, "scripts", f), join(dir, "scripts", f));
  const elf = Buffer.alloc(64); elf.write("\x7fELF", "latin1"); elf.writeUInt32LE(3, 48);
  writeFileSync(join(dir, "target/deploy/ringside_zk_perps.so"), elf);
  stub(bin, "solana", `echo "solana $*" >> ${log}`);
  if (nodeExit === undefined) {
    // The real check, on the dist `npm test` just built: npm is stubbed so nothing rewrites dist while other test files read it.
    symlinkSync(join(root, "client"), join(dir, "client"));
    stub(bin, "npm", "exit 0");
  } else {
    mkdirSync(join(dir, "client/node_modules"), { recursive: true });
    stub(bin, "npm", "exit 0");
    stub(bin, "node", `case "$*" in *zk-cutover-check*) echo "node $*" >> ${log}; exit ${nodeExit};; -p*) echo 22;; esac`);
  }
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: dir };
  return { dir, bin, log, env, calls: () => (existsSync(log) ? readFileSync(log, "utf8") : "") };
}
const upgradeArgs = (rpc, extra = []) => ["scripts/zk-upgrade.sh", "--program", PROGRAM.toBase58(), "--keypair", "/nowhere/wallet.json", "--url", rpc, ...extra];

test("zk-upgrade.sh: undrained accounts or a failed read stop it before the deploy", { timeout: 300_000 }, async () => {
  for (const opts of [{ statuses: ["open", "done"] }, { statuses: ["done"], fail: "getProgramAccounts" }]) {
    const box = sandbox(), rpc = await fakeRpc(opts);
    const r = await sh(upgradeArgs(rpc.url), { cwd: box.dir, env: box.env });
    await rpc.close();
    assert.notEqual(r.status, 0, r.out);
    assert.doesNotMatch(box.calls(), /program deploy/);
    assert.match(r.out, opts.fail ? /getProgramAccounts failed/ : /NOT READY: 1 account/);
  }
});

test("zk-upgrade.sh: deploys only after the check passes, on the same program and cluster", async () => {
  const refused = sandbox({ nodeExit: 1 });
  assert.notEqual((await sh(upgradeArgs("http://rpc.test"), { cwd: refused.dir, env: refused.env })).status, 0);
  assert.doesNotMatch(refused.calls(), /program deploy/);

  const box = sandbox({ nodeExit: 0 });
  const r = await sh(upgradeArgs("http://rpc.test"), { cwd: box.dir, env: box.env });
  assert.equal(r.status, 0, r.out);
  const [gate, deploy] = box.calls().trim().split("\n");
  assert.match(gate, new RegExp(`zk-cutover-check\\.mjs --rpc http://rpc\\.test --program ${PROGRAM.toBase58()} --so \\S+/target/deploy/ringside_zk_perps\\.so$`), "no bypass flag unless asked");
  assert.equal(deploy, `solana program deploy target/deploy/ringside_zk_perps.so --program-id ${PROGRAM.toBase58()} --keypair /nowhere/wallet.json --url http://rpc.test`);

  const over = sandbox({ nodeExit: 0 });
  await sh(upgradeArgs("http://rpc.test", ["--strand-accounts"]), { cwd: over.dir, env: over.env });
  assert.match(over.calls(), /zk-cutover-check\.mjs .* --strand-accounts$/m);
});

test("zk-upgrade.sh: a build that is not SBPFv3 is not deployed", async () => {
  const box = sandbox({ nodeExit: 0 });
  writeFileSync(join(box.dir, "target/deploy/ringside_zk_perps.so"), "not an elf");
  const r = await sh(upgradeArgs("http://rpc.test"), { cwd: box.dir, env: box.env });
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(box.calls(), /program deploy/);
});

test("devnet.sh: anchor deploy (which upgrades a deployed ZK program) runs only after the gate", async () => {
  for (const [nodeExit, args, deploys] of [[1, [], false], [0, [], true], [0, ["--strand-accounts"], true]]) {
    const box = sandbox({ nodeExit });
    mkdirSync(join(box.dir, ".cargo")); writeFileSync(join(box.dir, ".cargo/env"), "");
    mkdirSync(join(box.dir, ".config/solana"), { recursive: true }); writeFileSync(join(box.dir, ".config/solana/id.json"), "[]");
    stub(box.bin, "solana", `case "$1" in balance) echo 9000000000;; address) echo ${PROGRAM.toBase58()};; esac`);
    stub(box.bin, "solana-keygen", `echo ${PROGRAM.toBase58()}`);
    stub(box.bin, "anchor", `case "$1" in --version) echo "anchor-cli 0.31.1";; deploy) echo "anchor $*" >> ${box.log};; esac`);
    stub(box.bin, "cargo-build-sbf", `echo "--arch"`);
    stub(box.bin, "cargo", "exit 0"); stub(box.bin, "npx", "exit 0"); stub(box.bin, "dpkg", "exit 0"); stub(box.bin, "python3", "echo 3");
    const r = await sh(["scripts/devnet.sh", ...args], { cwd: box.dir, env: box.env });
    assert.equal(r.status === 0, deploys, r.out);
    assert.equal(/anchor deploy/.test(box.calls()), deploys, box.calls());
    assert.match(box.calls(), new RegExp(`zk-cutover-check\\.mjs --rpc https://api\\.devnet\\.solana\\.com --program ${PROGRAM.toBase58()} --so \\S+/target/deploy/ringside_zk_perps\\.so --allow-new${args.length ? " --strand-accounts" : ""}$`, "m"));
  }
});

test("no runbook upgrades the ZK program with a bare deploy", () => {
  for (const f of ["docs/zk-devnet.md", "docs/zk-bls12381-cutover.md"]) {
    const d = readFileSync(join(root, f), "utf8");
    assert.match(d, /scripts\/zk-upgrade\.sh/, f);
    for (const [cmd] of d.matchAll(/^solana program deploy(?:.*\\\n)*.*$/gm)) assert.match(cmd, /program-keypair\.json|new-program/, `${f}: ${cmd}`);
  }
});

// ---- step 2 of the runbook: blocking new opens on a build with no pause ----
test("lp-withdraw: everything above what the liable accounts need, so that any further open is refused", () => {
  const m = { lpCapital: 1_000n, liablePayoutTotal: 300n, liableTierTotal: 30n, maxLev: 5, oiInsuranceMultBps: 50_000n };
  assert.equal(lpWithdrawable(m), 700n, "the payout reserve binds");
  assert.equal(lpWithdrawable({ ...m, oiInsuranceMultBps: 1_000n }), 0n, "the OI bound needs 1500, above the capital");
  assert.equal(lpWithdrawable({ ...m, oiInsuranceMultBps: 3_000n }), 500n, "the OI bound binds (ceil(30 x 5 x 10000 / 3000) = 500)");
  assert.equal(lpWithdrawable({ ...m, oiInsuranceMultBps: 3_001n }), 500n, "rounded up");
  assert.equal(lpWithdrawable({ ...m, liablePayoutTotal: 0n, liableTierTotal: 0n }), 1_000n);
});

test("lp-withdraw: with the live build's IDL (no market extension) the instruction carries no extension account", async () => {
  const live = structuredClone(idl);
  const ix = live.instructions.find((i) => i.name === "lp_withdraw");
  ix.accounts = ix.accounts.filter((a) => a.name !== "ext");
  const key = () => Keypair.generate().publicKey;
  const build = async (using) => (await lpWithdrawIx(zkProgram({ connection: new Connection("http://127.0.0.1:1") }, PROGRAM, using),
    { marketId: 1, authority: key(), destination: key(), amount: 5n }))[0];
  assert.equal((await build(live)).keys.length, 5);
  assert.equal((await build(idl)).keys.length, 6);
});
