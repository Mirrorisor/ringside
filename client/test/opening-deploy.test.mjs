// Deploy order and build features around the opening batch (scripts/upgrade.sh, devnet.sh, mainnet.sh,
// resize-accounts.ts, zk-curve-size-check.mjs). Stubs and a local fake RPC only; nothing reaches a cluster.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey } from "@solana/web3.js";
import anchor from "@coral-xyz/anchor";

const client = join(dirname(fileURLToPath(import.meta.url)), "..");
const root = join(client, "..");
const read = (f) => readFileSync(join(root, f), "utf8");
const scratch = [];
after(() => scratch.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "opening-deploy-")); scratch.push(d); return d; };

const run = (cmd, args, opts) => new Promise((resolve) => {
  const p = spawn(cmd, args, opts);
  let out = "";
  p.stdout.on("data", (c) => { out += c; });
  p.stderr.on("data", (c) => { out += c; });
  p.on("close", (status) => resolve({ status, out }));
});

const IDS = Object.fromEntries([...read("Anchor.toml").split("[programs.devnet]")[1].split("\n[")[0].matchAll(/^(\w+) = "(\w+)"/gm)].map((m) => [m[1], m[2]]));

/** A copy of the deploy scripts with every external tool stubbed. Builds, deploys and npx calls are logged in order. */
function sandbox({ curvesFail = false, launchCurrent = false } = {}) {
  const dir = tmp(), bin = join(dir, "bin"), log = join(dir, "calls.log");
  for (const d of ["bin", "scripts", "client", "target/deploy", ".config/solana", ".cargo", "logs"]) mkdirSync(join(dir, d), { recursive: true });
  for (const f of ["upgrade.sh", "devnet.sh", "mainnet.sh", "sbf-common.sh", "zk-gate.sh"]) copyFileSync(join(root, "scripts", f), join(dir, "scripts", f));
  copyFileSync(join(root, "Anchor.toml"), join(dir, "Anchor.toml"));
  writeFileSync(join(dir, "scripts/services.sh"), "exit 0\n");
  writeFileSync(join(dir, ".cargo/env"), "");
  writeFileSync(join(dir, ".config/solana/id.json"), "[]");
  const elf = Buffer.alloc(64); elf.write("\x7fELF", "latin1"); elf.writeUInt32LE(3, 48);
  for (const p of Object.keys(IDS)) writeFileSync(join(dir, `target/deploy/${p}.so`), elf);
  const stub = (name, body) => { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755); };
  const ids = Object.entries(IDS).map(([p, id]) => `*${p}-keypair.json) echo ${id};;`).join(" ");
  stub("solana", `case "$1 $2" in
  "--version "*) echo "solana-cli 4.4.1 (stub)";;
  "address -k") case "$3" in ${ids} *) echo WALLET;; esac;;
  "address "*) echo WALLET;;
  "balance "*) echo "9000000000000 lamports";;
  "program show") echo '{"dataLen":64}';;
  "program dump") ${launchCurrent ? `case "$3" in ${IDS.ringside_launch}) cp ${join(dir, "target/deploy/ringside_launch.so")} "$4";; *) exit 1;; esac` : "exit 1"};;
  "program deploy") echo "deploy $(basename "$3" .so)" >> ${log};;
  "slot "*) echo 1;;
esac`);
  stub("solana-keygen", "echo WALLET");
  stub("anchor", `case "$1" in --version) echo "anchor-cli 0.31.1";; build) echo "anchor $*" >> ${log};; deploy) echo "anchor deploy" >> ${log};; esac`);
  stub("cargo-build-sbf", `echo "--arch"`);
  stub("npx", `echo "npx $*" >> ${log}${curvesFail ? `\ncase "$*" in *--curves-only*) exit 1;; esac` : ""}`);
  stub("node", `case "$1" in -pe) cat >/dev/null; echo 64;; -p) echo 22;; *zk-*) echo "node $*" >> ${log}; echo "READY: stub";; esac`);
  for (const t of ["cargo", "npm", "dpkg"]) stub(t, "exit 0");
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: dir, LOG_DIR: join(dir, "logs"), HELIUS_KEY_FILE: "/nonexistent", RPC_URL: "http://127.0.0.1:1" };
  const calls = () => readFileSync(log, "utf8").trim().split("\n");
  return { dir, env, calls, sh: (script) => run("bash", [`scripts/${script}`], { cwd: dir, env }) };
}

const at = (calls, re) => { const i = calls.findIndex((c) => re.test(c)); assert.ok(i >= 0, `${re} not in:\n${calls.join("\n")}`); return i; };

test("upgrade.sh: launch, then every curve resized, then perps, then the other accounts", async () => {
  for (const launchCurrent of [false, true]) {
    const box = sandbox({ launchCurrent });
    const r = await box.sh("upgrade.sh");
    assert.equal(r.status, 0, r.out);
    const c = box.calls();
    const curves = at(c, /^npx tsx scripts\/resize-accounts\.ts --curves-only$/);
    const perps = at(c, /^deploy ringside_perps$/);
    const rest = at(c, /^npx tsx scripts\/resize-accounts\.ts$/);
    if (!launchCurrent) assert.ok(at(c, /^deploy ringside_launch$/) < curves, c.join("\n"));
    assert.ok(curves < perps && perps < rest, c.join("\n"));
  }
});

test("upgrade.sh: an incomplete curve resize stops before the perps upgrade", async () => {
  const box = sandbox({ curvesFail: true });
  const r = await box.sh("upgrade.sh");
  assert.notEqual(r.status, 0, r.out);
  assert.ok(box.calls().some((c) => c === "deploy ringside_launch"));
  assert.ok(!box.calls().some((c) => c === "deploy ringside_perps"), box.calls().join("\n"));
});

const builds = (calls) => calls.filter((c) => c.startsWith("anchor build"));

test("the devnet deploy paths build the launch and perps programs with the devnet feature", async () => {
  for (const script of ["upgrade.sh", "devnet.sh"]) {
    const box = sandbox();
    await box.sh(script);
    const b = builds(box.calls());
    assert.ok(b.length > 0, script);
    for (const c of b) assert.match(c, / --features devnet( |$)/, `${script}: ${c}`);
  }
});

test("the mainnet build enables no feature, and no script enables the test-only window feature", async () => {
  const box = sandbox();
  await box.sh("mainnet.sh");
  const b = builds(box.calls());
  assert.ok(b.some((c) => c.includes("-p ringside_launch")), box.calls().join("\n"));
  for (const c of b) assert.doesNotMatch(c, /--features|devnet/, c);
  for (const f of ["mainnet.sh", "upgrade.sh", "devnet.sh", "sbf-common.sh", "app.sh", "services.sh"]) assert.doesNotMatch(read(`scripts/${f}`), /opening-tests/, f);
});

// ---- the curve size checks, against a fake RPC ----
const CURVE_LEN = Number(/const CURVE_LEN = (\d+);/.exec(read("client/scripts/resize-accounts.ts"))[1]);
const curveDisc = createHash("sha256").update("account:Curve").digest().subarray(0, 8);

async function fakeRpc(sizes, { fail } = {}) {
  const asked = [];
  const accounts = sizes.map((n) => {
    const data = Buffer.alloc(n); curveDisc.copy(data);
    return { pubkey: Keypair.generate().publicKey.toBase58(), account: { data: [data.toString("base64"), "base64"], executable: false, lamports: 1, owner: IDS.ringside_launch, rentEpoch: 0 } };
  });
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const { id, method, params } = JSON.parse(body);
      asked.push({ method, program: params?.[0] });
      const reply = (x) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ jsonrpc: "2.0", id, ...x })); };
      if (method === fail) return reply({ error: { code: -32000, message: "refused" } });
      if (method === "getGenesisHash") return reply({ result: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" });
      if (method === "getProgramAccounts") return reply({ result: accounts });
      if (method === "getLatestBlockhash") return reply({ result: { context: { slot: 1 }, value: { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 100 } } });
      reply({ error: { code: -32601, message: "no" } });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, asked, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

test("resize-accounts.ts --curves-only reads only curves and fails when one stays short", { timeout: 120_000 }, async () => {
  const wallet = join(tmp(), "id.json");
  writeFileSync(wallet, JSON.stringify(Array.from(Keypair.generate().secretKey)));
  for (const [sizes, ok] of [[[CURVE_LEN], true], [[1219, CURVE_LEN], false]]) {
    const rpc = await fakeRpc(sizes, { fail: "sendTransaction" });
    const r = await run(process.execPath, ["--import", "tsx", "scripts/resize-accounts.ts", "--curves-only"], { cwd: client, env: { PATH: process.env.PATH, ANCHOR_PROVIDER_URL: rpc.url, ANCHOR_WALLET: wallet } });
    await rpc.close();
    assert.equal(r.status === 0, ok, r.out);
    assert.deepEqual([...new Set(rpc.asked.filter((a) => a.method === "getProgramAccounts").map((a) => a.program))], [IDS.ringside_launch]);
  }
});

const check = (url, extra = []) => run(process.execPath, [join(client, "scripts/zk-curve-size-check.mjs"), "--rpc", url, ...extra], {});

test("zk-curve-size-check.mjs passes only when every launch curve is at the current size", async () => {
  for (const [sizes, fail, ok] of [[[], undefined, true], [[CURVE_LEN], undefined, true], [[CURVE_LEN, 1219], undefined, false], [[CURVE_LEN], "getProgramAccounts", false]]) {
    const rpc = await fakeRpc(sizes, { fail });
    const r = await check(rpc.url);
    await rpc.close();
    assert.equal(r.status === 0, ok, r.out);
    assert.equal(/^READY: /m.test(r.out), ok, r.out);
    assert.equal(rpc.asked[0].program, IDS.ringside_launch);
  }
});

// ---- old-size curves and the program the zk build goes to ----
const idl = JSON.parse(read("target/idl/ringside_zk_perps.json"));
const coder = new anchor.BorshAccountsCoder(idl);
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const ZK = Keypair.generate().publicKey;
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const marketAt = (id) => PublicKey.findProgramAddressSync([Buffer.from("zkmarket"), u32(id)], ZK)[0].toBase58();
const account = (data, owner = ZK.toBase58(), executable = false) => ({ data: [data.toString("base64"), "base64"], owner, executable, lamports: 1, rentEpoch: 0 });
const programAccount = (executable = true, owner = LOADER.toBase58()) => account(Buffer.alloc(36), owner, executable);

/** A ZkMarket account of the current layout: `source` is the price source variant's tag (0 PerpsMarket, 1 Authority, 2 Pyth). */
function market(id, source, { grow = 0 } = {}) {
  const data = Buffer.alloc(coder.size("ZkMarket") + grow);
  Buffer.from(idl.accounts.find((a) => a.name === "ZkMarket").discriminator).copy(data);
  data.writeUInt32LE(id, 8);
  data[8 + 4 + 32 + 32] = source;
  return account(data);
}

/** A fake cluster: one old-size curve, and whatever is `at` each address. `unlisted` are left out of the zk program's listing. */
async function zkRpc({ at = {}, unlisted = [], fail, curve = 1219 } = {}) {
  const curveData = Buffer.alloc(curve); curveDisc.copy(curveData);
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const { id, method, params } = JSON.parse(body);
      const reply = (x) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ jsonrpc: "2.0", id, ...x })); };
      if (method === fail) return reply({ error: { code: -32000, message: "refused" } });
      if (method === "getMultipleAccounts") return reply({ result: { context: { slot: 1 }, value: params[0].map((k) => at[k] ?? null) } });
      if (method !== "getProgramAccounts") return reply({ error: { code: -32601, message: "no" } });
      if (params[0] === IDS.ringside_launch) return reply({ result: [{ pubkey: ZK.toBase58(), account: account(curveData, IDS.ringside_launch) }] });
      const disc = Buffer.from(idl.accounts.find((a) => a.name === "ZkMarket").discriminator);
      reply({ result: Object.entries(at).filter(([k, a]) => a.owner === params[0] && !unlisted.includes(k) && Buffer.from(a.data[0], "base64").subarray(0, 8).equals(disc))
        .map(([pubkey, a]) => ({ pubkey, account: a })) });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

const zkCheck = async (cluster, args = ["--zk-program", ZK.toBase58()]) => {
  const rpc = await zkRpc(cluster);
  const r = await check(rpc.url, args);
  await rpc.close();
  assert.equal(/^READY: /m.test(r.out), r.status === 0, r.out);
  return r;
};
const deployed = (markets) => ({ [ZK.toBase58()]: programAccount(), ...markets });

test("old-size curves do not hold up a first deploy, which the chain has to confirm", async () => {
  const first = await zkCheck({});
  assert.equal(first.status, 0, first.out);
  assert.match(first.out, /READY: 1 of 1 launch curve\(s\) are still the old size.*nothing is deployed at \S+ on this cluster.*first deploy/);
  const programData = PublicKey.findProgramAddressSync([ZK.toBuffer()], LOADER)[0].toBase58();
  for (const [what, cluster, args] of [
    ["no --zk-program", {}, []],
    ["an empty --zk-program", {}, ["--zk-program"]],
    ["not an address", {}, ["--zk-program", "nonsense"]],
    ["the read fails", { fail: "getMultipleAccounts" }],
    ["the curve read fails", { fail: "getProgramAccounts" }],
    ["program data without a program", { at: { [programData]: account(Buffer.alloc(45), LOADER.toBase58()) } }],
    ["lamports at the id", { at: { [ZK.toBase58()]: account(Buffer.alloc(0), "11111111111111111111111111111111") } }],
  ]) {
    const r = await zkCheck(cluster, args);
    assert.notEqual(r.status, 0, `${what}: ${r.out}`);
  }
});

test("an upgrade with old-size curves passes only when every ZkMarket was read and none is PerpsMarket-priced", async () => {
  const ok = await zkCheck({ at: deployed({ [marketAt(1)]: market(1, 1), [marketAt(2)]: market(2, 2), [marketAt(200)]: market(200, 1) }) });
  assert.equal(ok.status, 0, ok.out);
  assert.match(ok.out, /all 3 ZkMarket\(s\).*none is PerpsMarket-priced/);
  for (const [what, cluster, why] of [
    ["no market", { at: deployed({}) }, /no ZkMarket was read/],
    ["a PerpsMarket market", { at: deployed({ [marketAt(1)]: market(1, 1), [marketAt(2)]: market(2, 0) }) }, /ZkMarket 2 is PerpsMarket-priced/],
    ["one the listing leaves out", { at: deployed({ [marketAt(1)]: market(1, 1), [marketAt(7)]: market(7, 0) }), unlisted: [marketAt(7)] }, /ZkMarket 7 is PerpsMarket-priced/],
    ["another length", { at: deployed({ [marketAt(1)]: market(1, 1, { grow: -1 }) }) }, /layout this build does not know/],
    ["an unknown source", { at: deployed({ [marketAt(1)]: market(1, 3) }) }, /layout this build does not know/],
    ["another address", { at: deployed({ [marketAt(1)]: market(2, 1) }) }, /layout this build does not know/],
    ["not a program", { at: { [ZK.toBase58()]: programAccount(false) } }, /not a deployed upgradeable program/],
    ["the listing fails", { at: deployed({ [marketAt(1)]: market(1, 1) }), fail: "getProgramAccounts" }, /getProgramAccounts failed/],
    ["the reads fail", { at: deployed({ [marketAt(1)]: market(1, 1) }), fail: "getMultipleAccounts" }, /getMultipleAccounts failed/],
  ]) {
    const r = await zkCheck(cluster);
    assert.notEqual(r.status, 0, `${what}: ${r.out}`);
    assert.match(r.out, why, what);
  }
  assert.equal((await zkCheck({ curve: CURVE_LEN, at: deployed({}) })).status, 0, "curves at the current size pass whatever the program holds");
});

// The exemption rests on the program source. If any of this changes, the curve check has to change with it.
test("the program still refuses PerpsMarket markets, the only kind that reads a launch curve", () => {
  const src = (f) => read(`programs/ringside_zk_perps/src/${f}`).replace(/^\s*\/\/.*$/gm, "");
  const lib = src("lib.rs"), state = src("state.rs").split("#[cfg(test)]\nmod tests")[0];
  const body = (text, name) => { const at = text.indexOf(`pub fn ${name}(`); assert.ok(at >= 0, name); const open = text.slice(at); return open.slice(0, open.search(/\n {0,4}\}\n/)); };
  const rules = body(state, "validate_params");
  assert.match(rules, /match p\.price_source \{\s*PriceSource::PerpsMarket\(_\) => return err!\(ZkError::PriceSourceDisabled\),/, "the arm comes first, under no cfg");
  assert.doesNotMatch(rules.split("match p.price_source")[0], /return Ok/);
  for (const name of ["init_market", "set_params"]) assert.match(body(lib, name), /\{\n\s*validate_params\(&params\)\?;/, name);
  // a market's price source is written only by `apply`, which only those two call
  assert.equal([...`${lib}${state}`.matchAll(/\.price_source = /g)].length, 1);
  assert.equal([...lib.matchAll(/\bm\.apply\(&params\)/g)].length, 2);
  assert.equal([...lib.matchAll(/\.apply\(/g)].length, 2);
  // the only read of a launch account, and it returns first for every other source
  assert.equal([...`${lib}${state}`.matchAll(/Curve::try_deserialize|ringside_launch::ID/g)].length, 2);
  assert.match(body(state, "check_fill_price"), /\{\n\s*let PriceSource::PerpsMarket\(key\) = market\.price_source else \{ return Ok\(\(\)\) \};/);
});

test("both zk deploy paths run the curve size check before they deploy", () => {
  assert.match(read("scripts/zk-upgrade.sh"), /^zk_curve_gate \. "\$URL" "\$ID" /m);
  // devnet.sh upgrades the launch program as well, so it names no zk program and asks for current curves
  assert.match(read("scripts/devnet.sh"), /^zk_curve_gate \. https:\/\/api\.devnet\.solana\.com \\$/m);
  for (const [f, deploy] of [["scripts/zk-upgrade.sh", /^solana program deploy /m], ["scripts/devnet.sh", /^sbf_anchor deploy /m]]) {
    const s = read(f);
    const gate = s.search(/^zk_curve_gate /m);
    assert.ok(gate >= 0 && gate < s.search(deploy), f);
  }
  assert.match(read("scripts/zk-gate.sh"), /zk-curve-size-check\.mjs/);
});

// ---- avm's anchor proxy switches the Solana release on every call ----
/** A stand-in toolchain: `solana` reports the version in a file, avm's `anchor` proxy rewrites it, the pinned binary does not. */
function toolchain({ solana = "4.4.1", pinned = true, pinnedSwitches = false } = {}) {
  const dir = tmp(), bin = join(dir, "bin"), avm = join(dir, ".avm/bin"), version = join(dir, "version"), log = join(dir, "calls.log");
  mkdirSync(bin, { recursive: true }); mkdirSync(avm, { recursive: true });
  writeFileSync(version, solana);
  const stub = (file, body) => { writeFileSync(file, `#!/bin/sh\n${body}\n`); chmodSync(file, 0o755); };
  stub(join(bin, "solana"), `echo "solana-cli $(cat ${version}) (stub)"`);
  stub(join(bin, "cargo-build-sbf"), `case "$(cat ${version})" in 2.1.*|2.3.0) echo "Options:";; *) echo "warning: installed with the Solana CLI" >&2; echo "  --arch";; esac`);
  stub(join(avm, "anchor"), `echo 2.1.0 > ${version}; echo "proxy $*" >> ${log}`);
  if (pinned) stub(join(avm, "anchor-0.31.1"), `${pinnedSwitches ? `echo 2.1.0 > ${version}; ` : ""}echo "pinned $*" >> ${log}`);
  const sh = (script, env = {}) => run("bash", ["-c", `. scripts/sbf-common.sh && ${script}`], { cwd: root, env: { PATH: `${avm}:${bin}:/usr/bin:/bin`, HOME: dir, ...env } });
  return { dir, sh, calls: () => { try { return readFileSync(log, "utf8"); } catch { return ""; } } };
}
const INSTALL = 'sh -c "$(curl -sSfL https://release.anza.xyz/v4.4.1/install)"';
const BUILD = "require_sbf_toolchain && sbf_build -p ringside_zk_perps -- --features devnet";

test("builds run avm's pinned anchor, not the proxy, and the Solana version stays", async () => {
  for (const env of [{}, { AVM_HOME: "moved" }]) {
    const t = toolchain();
    const r = await t.sh(`${BUILD} && solana --version`, env.AVM_HOME ? { AVM_HOME: join(t.dir, ".avm"), HOME: "/nonexistent" } : {});
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /solana-cli 4\.4\.1/);
    assert.equal(t.calls(), "pinned build --no-idl -p ringside_zk_perps -- --features devnet --arch v3 --tools-version v1.57\n");
  }
});

test("an old Solana CLI stops before the build, with the install line", async () => {
  for (const solana of ["2.1.0", "2.3.0", "4.2.9"]) {
    const t = toolchain({ solana });
    const r = await t.sh(BUILD);
    assert.notEqual(r.status, 0, r.out);
    assert.ok(r.out.includes(`STOP: Solana CLI ${solana} is active`) && r.out.includes(INSTALL), r.out);
    assert.equal(t.calls(), "", "nothing was built");
  }
  for (const solana of ["4.3.0", "4.10.0", "10.0.0"]) assert.equal((await toolchain({ solana }).sh("require_sbf_toolchain")).status, 0, solana);
  assert.equal((await toolchain({ solana: "4.4.1" }).sh("require_sbf_toolchain", { SBF_MIN_SOLANA: "4.5.0" })).status, 1);
});

test("a build during which the Solana version changed stops, with the install line", async () => {
  for (const opts of [{ pinned: false }, { pinnedSwitches: true }]) {
    const t = toolchain(opts);
    const r = await t.sh(`${BUILD} && echo built`);
    assert.notEqual(r.status, 0, r.out);
    assert.match(r.out, /STOP: anchor switched the Solana CLI from 4\.4\.1 to 2\.1\.0/);
    assert.ok(r.out.includes(INSTALL) && !/^built$/m.test(r.out), r.out);
  }
});

test("without avm the anchor on PATH is used, and CI says which older Solana it builds with", async () => {
  const t = toolchain({ solana: "2.3.13", pinned: false });
  writeFileSync(join(t.dir, ".avm/bin/anchor"), `#!/bin/sh\necho "plain $1" >> ${join(t.dir, "calls.log")}\n`);
  const r = await t.sh(BUILD, { SBF_MIN_SOLANA: "2.3.13", AVM_HOME: "/nonexistent" });
  assert.equal(r.status, 0, r.out);
  assert.equal(t.calls(), "plain build\n");
  const ci = read(".github/workflows/programs.yml");
  assert.equal(/^ {2}SBF_MIN_SOLANA: (\S+)$/m.exec(ci)?.[1], /^ {2}AGAVE_VERSION: v(\S+)$/m.exec(ci)?.[1]);
});

test("no deploy script asks avm's anchor proxy for anything", () => {
  for (const f of ["devnet.sh", "upgrade.sh", "mainnet.sh", "zk-upgrade.sh", "check-zk-compute.sh"]) {
    assert.doesNotMatch(read(`scripts/${f}`), /^\s*(?:[^#\n]*(?:&&|\|\||;|\$\()\s*)?anchor (--version|build|deploy|keys|idl|test)\b/m, f);
  }
});

test("CI runs the flow tests as a mainnet build and again with opening windows", () => {
  const ci = read(".github/workflows/programs.yml");
  assert.match(ci, /- run: cargo test\n\s+working-directory: tests\n/);
  assert.match(ci, /- run: cargo test --test flow --features opening-tests\n\s+working-directory: tests\n/);
});
