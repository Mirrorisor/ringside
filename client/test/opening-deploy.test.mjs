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
import { Keypair } from "@solana/web3.js";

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

test("both zk deploy paths run the curve size check before they deploy", () => {
  for (const [f, deploy] of [["scripts/zk-upgrade.sh", /^solana program deploy /m], ["scripts/devnet.sh", /^anchor deploy /m]]) {
    const s = read(f);
    const gate = s.search(/^zk_curve_gate /m);
    assert.ok(gate >= 0 && gate < s.search(deploy), f);
  }
  assert.match(read("scripts/zk-gate.sh"), /zk-curve-size-check\.mjs/);
});

test("CI runs the flow tests as a mainnet build and again with opening windows", () => {
  const ci = read(".github/workflows/programs.yml");
  assert.match(ci, /- run: cargo test\n\s+working-directory: tests\n/);
  assert.match(ci, /- run: cargo test --test flow --features opening-tests\n\s+working-directory: tests\n/);
});
