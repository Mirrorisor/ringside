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
import { utils } from "@coral-xyz/anchor";
import { BN } from "../dist/perps/anchor.js";
import { zkProgram, lpWithdrawIx } from "../dist/zk/program.js";
import { lpWithdrawable, paramsWithTiers, opensBlockedBy, BLOCKING_TIER } from "../dist/zk/admin-guards.js";
import { vkPieces } from "../dist/zk/vkbytes.js";
import { run, local as realLocal } from "../scripts/zk-cutover-check.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const idl = JSON.parse(readFileSync(join(root, "target/idl/ringside_zk_perps.json"), "utf8"));
const PROGRAM = Keypair.generate().publicKey;
const coder = zkProgram({ connection: new Connection("http://127.0.0.1:1") }, PROGRAM, idl).coder.accounts;

const camel = (s) => s.replace(/_(\w)/g, (_, c) => c.toUpperCase());
const typeDef = (name) => idl.types.find((t) => t.name.toLowerCase() === name.toLowerCase());
const zero = (t) => {
  if (t === "pubkey") return PublicKey.default;
  if (t === "bool") return false;
  if (/^[ui](8|16|32)$/.test(t)) return 0;
  if (/^[ui](64|128)$/.test(t)) return new BN(0);
  if (t.array) return Array.from({ length: t.array[1] }, () => zero(t.array[0]));
  if (t.defined?.name === "PriceSource") return { authority: {} };
  if (t.defined?.name === "Status") return { done: {} };
  throw new Error(`no zero for ${JSON.stringify(t)}`);
};
const encode = (name, over) => coder.encode(name, { ...Object.fromEntries(typeDef(name).type.fields.map((f) => [camel(f.name), zero(f.type)])), ...over });
const le = (n, size) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b.subarray(0, size); };
const pda = (...seeds) => PublicKey.findProgramAddressSync(seeds.map((x) => (typeof x === "string" ? Buffer.from(x) : x)), PROGRAM)[0];
const marketAddress = (id) => pda("zkmarket", le(id, 4));

/** One ZkAccount of market `marketId` at its own PDA. */
async function zkAccount(status, n = 0, marketId = 1) {
  const market = marketAddress(marketId), owner = Keypair.generate().publicKey, accountId = new BN(n + 1);
  return { pubkey: pda("zkacct", market.toBuffer(), owner.toBuffer(), le(n + 1, 8)), market,
    data: await encode("zkAccount", { market, owner, accountId, status: { [status]: {} } }) };
}
// On chain an account is allocated at its full size; borsh writes the short Authority price source, the rest stays zero.
const sized = (name, data) => Buffer.concat([data, Buffer.alloc(coder.size(name) - data.length)]);
/** Too big for Anchor's encoder: the discriminator, the market, and zeros. */
const extData = (market) => sized("zkMarketExt", Buffer.concat([Buffer.from(idl.accounts.find((a) => a.name === "ZkMarketExt").discriminator), market.toBuffer()]));
const zkMarket = async (id, liable, over = {}) => ({ pubkey: marketAddress(id), data: sized("zkMarket", await encode("zkMarket", { id, liableAccounts: liable, ...over })) });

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
/** A ZK perps build holds its market seed; the other programs of this repo do not. */
const zkElf = () => Buffer.concat([elfHeader(), Buffer.from("zkmarket"), PROGRAM.toBuffer(), Buffer.alloc(100)]);
// The proof version and key fingerprint of vk.rs, and the block that holds both in a built program (programs/ringside_zk_perps/src/proof.rs).
const VERSION = Number(/PROOF_VERSION: u8 = (\d+);/.exec(vkRs)[1]);
const FINGERPRINT = bytesOf(/KEYS_FINGERPRINT: \[u8; 8\] = \[([^\]]*)\]/.exec(vkRs)[1]);
const OTHER_KEYS = Buffer.from("0102030405060708", "hex");
const marker = (version = VERSION, keys = FINGERPRINT) => Buffer.concat([Buffer.from("ringside-zk-proof-marker"), Buffer.from([version]), keys]);
/** `change` is [circuit, piece]: that constant differs by one byte. `markers` are the build's proof markers, `id` the program id it was built for. */
function program(change, markers = [marker()], id = PROGRAM) {
  const keys = KEYS.map((k) => k.map((b) => Buffer.from(b)));
  if (change) keys[change[0]][change[1]][5] ^= 1;
  return Buffer.concat([elfHeader(), Buffer.from("zkmarket"), id.toBuffer(), ...markers.flatMap((b) => [b, Buffer.alloc(3)]), ...keys.flat().flatMap((b) => [b, Buffer.alloc(7)])]);
}
const scratch = [];
const tmp = (prefix) => { const d = mkdtempSync(join(tmpdir(), prefix)); scratch.push(d); return d; };
after(() => scratch.forEach((d) => rmSync(d, { recursive: true, force: true })));
const soFile = (bytes) => { const f = join(tmp("so-"), "p.so"); writeFileSync(f, bytes); return f; };

const LOADER = "BPFLoaderUpgradeab1e11111111111111111111111";
const PROGRAM_DATA = Keypair.generate().publicKey;
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
/** Where the loader keeps this program's data (derived from the id); the fake program account names PROGRAM_DATA. */
const pda0 = PublicKey.findProgramAddressSync([PROGRAM.toBuffer()], new PublicKey(LOADER))[0];
const programAccount = () => Buffer.concat([u32(2), PROGRAM_DATA.toBuffer()]);
const dataAccount = (elf) => Buffer.concat([u32(3), Buffer.alloc(8), Buffer.from([1]), Buffer.alloc(32), elf]);

/** A fake cluster: `statuses` of the program's accounts; `fail` names a method that errors; `elf` is the deployed program. */
// `markets` 0 is a program with no market; `omit` leaves accounts out of the listing (the market still counts them); `tweak` edits one row's bytes or
// address; `programValue` replaces the account at the program id. `hidden` market ids exist at their addresses but are left out of the listing
// (`hideAccounts` with them their accounts); `ids` names the markets; `exts` are extensions `{ id, listed, tweak }`; `twice` lists every row twice.
async function fakeRpc({ statuses = [], fail = null, deployed = true, feature = true, elf = zkElf(), data = dataAccount(elf), dataOwner = LOADER,
  markets = 1, omit = [], tweak = null, tweakMarket = null, marketOf = () => 1, programValue, leftover = false, marketFields = {}, ids = null, hidden = [], hideAccounts = false, exts = [], twice = false } = {}) {
  const accounts = await Promise.all(statuses.map((s, n) => zkAccount(s, n, marketOf(n))));
  const liable = (id) => statuses.filter((s, n) => s !== "done" && marketOf(n) === id).length;
  const marketRows = await Promise.all((ids ?? Array.from({ length: markets }, (_, i) => i + 1)).map(async (id) => ({ id, ...(await zkMarket(id, liable(id), marketFields)) })));
  const extRows = await Promise.all(exts.map(async ({ id, listed = true, tweak: change }) => {
    const market = marketAddress(id);
    const row = { listed, pubkey: pda("zkmktext", market.toBuffer()), data: extData(market) };
    return change ? { ...row, ...change(row) } : row;
  }));
  if (tweakMarket) Object.assign(marketRows[0], tweakMarket(marketRows[0]));
  if (tweak) Object.assign(accounts[0], tweak(accounts[0]));
  const asRow = (a) => ({ pubkey: a.pubkey.toBase58(), account: b64(a.data, PROGRAM.toBase58()) });
  const shown = [...accounts.filter((_, n) => !omit.includes(n) && !(hideAccounts && hidden.includes(marketOf(n)))), ...marketRows.filter((m) => !hidden.includes(m.id)), ...extRows.filter((e) => e.listed)];
  const listed = twice ? [...shown, ...shown] : shown;
  const atAddress = new Map([...marketRows, ...extRows].map((r) => [r.pubkey.toBase58(), r.data]));
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const { id, method, params } = JSON.parse(body);
      const reply = (x) => res.end(JSON.stringify({ jsonrpc: "2.0", id, ...x }));
      res.setHeader("content-type", "application/json");
      if (fail === method) return reply({ error: { code: -32000, message: `${method} failed` } });
      if (method === "getProgramAccounts") {
        const disc = utils.bytes.bs58.decode(params[1].filters[0].memcmp.bytes);
        return reply({ result: listed.filter((a) => a.data.subarray(0, 8).equals(Buffer.from(disc))).map(asRow) });
      }
      if (method === "getMultipleAccounts") return reply({ result: { context: { slot: 1 }, value: params[0].map((k) => (atAddress.has(k) ? b64(atAddress.get(k), PROGRAM.toBase58()) : null)) } });
      if (method === "getAccountInfo") {
        const isProgram = params[0] === PROGRAM.toBase58();
        const slot = new Uint8Array(9); slot[0] = 1; slot[1] = 5;
        if (params[0] === PROGRAM_DATA.toBase58() || params[0] === pda0.toBase58()) {
          if (params[0] === pda0.toBase58() && !deployed) return reply({ result: { context: { slot: 1 }, value: leftover ? b64(data, LOADER) : null } });
          if (fail === "programData") return reply({ error: { code: -32000, message: "program data failed" } });
          return reply({ result: { context: { slot: 1 }, value: data && b64(data, dataOwner) } });
        }
        const value = isProgram
          ? (programValue !== undefined ? programValue : deployed ? { ...b64(programAccount(), LOADER), executable: true } : null)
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

test("accounts of an older layout are reported with the way to read them (--idl), not as a bare decoding error", async () => {
  // The deployed pilot's accounts are shorter than this checkout's (runbook path B counts them after the move).
  const r = await check({ statuses: ["open"], tweak: (a) => ({ data: a.data.subarray(0, a.data.length - 16) }) }, ["--skip-local"]);
  assert.equal(r.code, 1);
  assert.match(r.text, /NOT READY: the check could not complete: zkAccount [1-9A-HJ-NP-Za-km-z]{32,44} \(\d+ bytes\) cannot be decoded with this IDL/);
  assert.match(r.text, /--idl <the deployed build's IDL>/);
});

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
  const fresh = await check({ deployed: false }, ["--allow-new", "--so", soFile(program())]);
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
  assert.match(r.text, /Open 1/);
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
    assert.match(r.text, /Drain required|NOT READY/, why);
  }
  for (const flags of [[], ["--so", "/nowhere.so"]]) assert.equal((await check({ statuses: ["open"], elf: same }, flags)).code, 1, `${flags}`);
  assert.equal((await check({ statuses: ["done"], fail: "programData" }, ["--so", so])).code, 1, "a program whose data cannot be read is not passed at all");
});

// ---- the proof version and the key fingerprint ----
test("the same key bytes under another proof version or fingerprint require the drain, whichever side differs", async () => {
  const other = [["another version", marker(VERSION + 1)], ["another fingerprint", marker(VERSION, OTHER_KEYS)]];
  for (const [why, m] of other) {
    for (const [deployed, built] of [[program(null, [m]), program()], [program(), program(null, [m])], [program(null, [m]), program(null, [m])]]) {
      const flags = ["--so", soFile(built)];
      const r = await check({ statuses: ["open"], elf: deployed }, flags);
      refused(r, /Drain required/);
      assert.match(r.text, /NOT READY: 1 account/, why);
      assert.doesNotMatch(r.text, /KEYS UNCHANGED/, why);
      assert.equal((await check({ statuses: ["done"], elf: deployed }, flags)).code, 0, `${why}: a drain answers it`);
      assert.match((await check({ statuses: ["open"], elf: deployed }, [...flags, "--strand-accounts"])).text, /^OVERRIDE .*1 account/m);
    }
  }
  const r = await check({ statuses: ["open"], elf: program(null, [marker(VERSION + 1)]) }, ["--so", soFile(program())]);
  assert.match(r.text, new RegExp(`deployed program .*version ${VERSION + 1}.*version ${VERSION},`), "both are named");
});

test("a proof marker that is missing, cut off, invalid or contradicted requires the drain", async () => {
  const cases = [
    ["missing", [], /no proof marker/],
    ["version 0", [marker(0)], /cannot be read/],
    ["two that disagree", [marker(), marker(VERSION + 1)], /disagree/],
    ["two that disagree on the keys", [marker(VERSION, OTHER_KEYS), marker()], /disagree/],
    ["one good, one invalid", [marker(), marker(0)], /cannot be read/],
  ];
  for (const [why, markers, message] of cases) {
    for (const [deployed, built] of [[program(null, markers), program()], [program(), program(null, markers)]]) {
      const r = await check({ statuses: ["open"], elf: deployed }, ["--so", soFile(built)]);
      refused(r, message);
      assert.match(r.text, /Drain required/, why);
    }
  }
  const cut = Buffer.concat([program(null, []), marker().subarray(0, 30)]);
  refused(await check({ statuses: ["open"], elf: cut }, ["--so", soFile(program())]), /cannot be read/);
  const twice = program(null, [marker(), marker()]);
  assert.equal((await check({ statuses: ["open"], elf: twice }, ["--so", soFile(twice)], notNeeded)).code, 0, "the same marker twice says one thing");
});

test("an IDL that names other proofs than the build requires the drain", async () => {
  for (const change of [(c) => { c.find((x) => x.name === "PROOF_VERSION").value = String(VERSION + 1); }, (c) => { c.find((x) => x.name === "KEYS_FINGERPRINT").value = "[1, 2, 3, 4, 5, 6, 7, 8]"; }, (c) => { c.length = 0; }]) {
    const other = structuredClone(idl);
    change(other.constants);
    const file = join(tmp("idl-"), "idl.json");
    writeFileSync(file, JSON.stringify(other));
    refused(await check({ statuses: ["open"], elf: program() }, ["--so", soFile(program()), "--idl", file]), /Drain required: .*IDL/);
  }
});

test("--strand-accounts says what becomes of the accounts, and that a build which cannot read them cannot refund them", async () => {
  const so = soFile(program(null, [marker(VERSION + 1)]));
  const fits = await check({ statuses: ["open"], elf: program() }, ["--so", so, "--strand-accounts"]);
  assert.match(fits.text, /^OVERRIDE .*collateral back, with no profit or loss/m);
  assert.doesNotMatch(fits.text, /could not be refunded/);
  const misfit = await check({ statuses: ["open"], elf: program(), tweak: longer(16) }, ["--so", so, "--strand-accounts"]);
  assert.match(misfit.text, /^OVERRIDE .*could not be refunded/m);
});

test("the check for a real build: vk.rs's keys and its proof marker must both be in it", async () => {
  const tool = (elf) => sh2([join(root, "client/scripts/zk-vk-in-binary.mjs"), soFile(elf)]);
  const ok = await tool(program());
  assert.equal(ok.status, 0, ok.out);
  assert.match(ok.out, new RegExp(`version ${VERSION}, keys ${FINGERPRINT.toString("hex")}`));
  for (const bad of [program(null, []), program(null, [marker(VERSION + 1)]), program(null, [marker(VERSION, OTHER_KEYS)]), program([0, 3])]) assert.notEqual((await tool(bad)).status, 0);
  assert.match(readFileSync(join(root, "scripts/check-zk-compute.sh"), "utf8"), /^node scripts\/zk-vk-in-binary\.mjs \.\.\/target\/deploy\/ringside_zk_perps\.so$/m, "CI runs it on the SBF build");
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

test("a build that does not hold the --program id is refused, for a first deploy and for an upgrade", async () => {
  const other = soFile(program(null, [marker()], Keypair.generate().publicKey));
  const why = /does not hold the program id/;
  refused(await check({ deployed: false }, ["--allow-new", "--so", other, "--skip-local"], notNeeded), why);
  for (const flags of [[], ["--strand-accounts"], ["--skip-local"]]) {
    refused(await check({ statuses: ["done"], elf: program() }, ["--so", other, ...flags]), why);
    refused(await check({ statuses: ["open"], elf: program() }, ["--so", other, ...flags]), why);
  }
  assert.equal((await check({ statuses: ["done"], elf: program() }, ["--so", "/nowhere.so"])).code, 1, "a build that cannot be read is not passed");
});

test("--first-deploy passes only while nothing is at the id, and says plainly that the deploy is done", async () => {
  const so = soFile(program()), flags = ["--first-deploy", "--so", so];
  const fresh = await check({ deployed: false }, flags);
  assert.equal(fresh.code, 0, fresh.text);
  assert.match(fresh.text, /^READY: .*first deploy/m);
  for (const opts of [{ statuses: [], elf: program(), markets: 0 }, { statuses: ["open"], elf: program() }]) {
    refused(await check(opts, flags, notNeeded), /is already on this cluster, so this is not a first deploy/);
  }
  refused(await check({ deployed: false, leftover: true }, flags), /NOT READY/);
});

// ---- the scripts that deploy ----
const sh2 = (args) => new Promise((resolve) => {
  const p = spawn("node", args);
  let out = "";
  p.stdout.on("data", (c) => { out += c; });
  p.stderr.on("data", (c) => { out += c; });
  p.on("close", (status) => resolve({ status, out }));
});
const sh = (args, opts) => new Promise((resolve) => {
  const p = spawn("bash", args, opts);
  let out = "";
  p.stdout.on("data", (c) => { out += c; });
  p.stderr.on("data", (c) => { out += c; });
  p.on("close", (status) => resolve({ status, out }));
});
const stub = (bin, name, body) => { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755); };

/** A copy of the deploy scripts with a fake `solana` that records its calls. `nodeExit` also stubs node and npm. */
function sandbox({ nodeExit, silent = false } = {}) {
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
    stub(bin, "node", `case "$*" in *zk-cutover-check*) echo "node $*" >> ${log}; ${nodeExit === 0 && !silent ? "echo READY: stub;" : ""} exit ${nodeExit};; *zk-curve-size-check*) echo "READY: stub";; -p*) echo 22;; esac`);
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
    stub(box.bin, "solana", `case "$1" in --version) echo "solana-cli 4.4.1";; balance) echo 9000000000;; address) echo ${PROGRAM.toBase58()};; esac`);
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

// ---- before READY: an upgradeable program, at least one market, and every account the markets count ----
test("an id that is not this program is refused, never read as drained", async () => {
  const wallet = { ...b64(Buffer.alloc(0), "11111111111111111111111111111111") };
  for (const flags of [[], ["--allow-new"], ["--strand-accounts"], ["--no-markets-yet"]]) {
    const r = await check({ programValue: wallet, markets: 0 }, flags);
    assert.equal(r.code, 1, `wallet ${flags}: ${r.text}`);
    assert.match(r.text, /not an upgradeable program/);
  }
  assert.equal((await check({ programValue: { ...b64(programAccount(), "11111111111111111111111111111111"), executable: true } })).code, 1, "another owner");
  // a wrong --program: an upgradeable program, but nothing of ours in it
  const other = await check({ markets: 0 });
  assert.equal(other.code, 1, other.text);
  assert.match(other.text, /no ZkMarket/);
});

test("a short or partial account list is refused: the markets count what must be there", async () => {
  for (const flags of [[], ["--strand-accounts"]]) {
    const r = await check({ statuses: ["done", "open", "closed"], omit: [1, 2] }, flags);
    assert.equal(r.code, 1, r.text);
    assert.match(r.text, /market 1 counts 2 account\(s\) not Done, the listing has 0/);
    assert.doesNotMatch(r.text, /^READY|OVERRIDE/m);
  }
  assert.equal((await check({ statuses: ["open", "open"], omit: [0] }, ["--strand-accounts"])).code, 1);
  const unknown = await check({ statuses: ["open"], marketOf: () => 7 }, ["--strand-accounts"]);
  assert.equal(unknown.code, 1, "an account of a market that was not listed: " + unknown.text);
  assert.equal((await check({ statuses: ["open", "open", "done"], markets: 2, marketOf: (n) => n + 1 > 2 ? 2 : n + 1 }, ["--strand-accounts"])).code, 0);
});

test("a program with no market needs the explicit first-deploy flag, and that flag passes nothing else", async () => {
  assert.equal((await check({ markets: 0 })).code, 1);
  const first = await check({ markets: 0 }, ["--no-markets-yet"]);
  assert.equal(first.code, 0, first.text);
  assert.match(first.text, /^READY:.*no market/m);
  assert.equal((await check({ markets: 0, statuses: ["done"] }, ["--no-markets-yet"])).code, 1, "accounts without a market");
  assert.equal((await check({ statuses: ["open"] }, ["--no-markets-yet"])).code, 1, "a market with an open account still counts");
});

test("--allow-new: a null program account is not a first deploy while its program data exists", async () => {
  const r = await check({ deployed: false, leftover: true }, ["--allow-new"]);
  assert.equal(r.code, 1, r.text);
});

// ---- unchanged keys, changed layout ----
const longer = (n) => (a) => ({ data: Buffer.concat([a.data, Buffer.alloc(n)]) });
test("unchanged keys do not excuse accounts the new build cannot read", async () => {
  const so = soFile(program()), base = { statuses: ["open"], elf: program() };
  const cases = [
    ["40 bytes longer", { tweak: longer(40) }],
    ["one byte longer", { tweak: longer(1) }],
    ["not at the address its fields derive", { tweak: () => ({ pubkey: Keypair.generate().publicKey }) }],
  ];
  for (const [why, opts, flags = []] of cases) {
    const r = await check({ ...base, ...opts }, ["--so", so, ...flags], notNeeded);
    assert.equal(r.code, 1, `${why}: ${r.text}`);
    assert.match(r.text, /Drain required: .*layout/, why);
  }
  const drained = await check({ statuses: ["done"], elf: program(), tweak: longer(40) }, ["--so", so], notNeeded);
  assert.equal(drained.code, 0, "drained accounts satisfy the drain: " + drained.text);
});

test("an account of a build with sessions is exactly the IDL's length too", async () => {
  const withSessions = structuredClone(idl);
  if (!withSessions.instructions.some((i) => i.name === "request_open_session")) {
    withSessions.instructions.push({ name: "request_open_session", discriminator: [1, 2, 3, 4, 5, 6, 7, 8], accounts: [], args: [] });
  }
  const file = join(tmp("idl-"), "idl.json");
  writeFileSync(file, JSON.stringify(withSessions));
  const flags = ["--so", soFile(program()), "--idl", file], base = { statuses: ["open"], elf: program() };
  assert.equal((await check(base, flags, notNeeded)).code, 0);
  assert.equal((await check({ ...base, tweak: longer(40) }, flags, notNeeded)).code, 1);
});

// ---- markets are read at their own addresses, not only from the listing ----
const refused = (r, why) => { assert.equal(r.code, 1, r.text); assert.match(r.text, why); assert.doesNotMatch(r.text, /^READY|^OVERRIDE/m); };

test("a deployed program that is not a ZK perps build is never READY", async () => {
  const other = Buffer.concat([elfHeader(), Buffer.alloc(100)]);
  for (const flags of [["--no-markets-yet"], ["--allow-new"], ["--strand-accounts"], []]) refused(await check({ elf: other, markets: 0 }, flags), /not a ZK perps build/);
  refused(await check({ elf: other, statuses: ["done"] }), /not a ZK perps build/);
});

test("--no-markets-yet is refused while a market exists at any of ids 1 to 64, listed or not", async () => {
  for (const id of [1, 64]) refused(await check({ ids: [id], hidden: [id] }, ["--no-markets-yet"]), new RegExp(`--no-markets-yet, but market ${id} exists`));
  refused(await check({}, ["--no-markets-yet"]), /--no-markets-yet, but market 1 exists/);
});

test("a market left out of the listing, with its accounts, is still counted", async () => {
  const opts = { statuses: ["done", "open"], markets: 2, marketOf: (n) => n + 1, hidden: [2], hideAccounts: true };
  refused(await check(opts), /market 2 counts 1 account\(s\) not Done, the listing has 0/);
  refused(await check(opts, ["--strand-accounts"]), /market 2 counts/);
  refused(await check({ statuses: ["done"], marketOf: () => 900 }), /1 account\(s\) belong to a market that was not found/);
});

test("an account listed twice is counted once", async () => {
  const r = await check({ statuses: ["open"], twice: true }, ["--strand-accounts"]);
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /1 market\(s\).*Open 1/);
  assert.match(r.text, /1 account\(s\) would be stranded/);
});

test("a market or extension the new build cannot use is refused: no drain and no flag excuses it", async () => {
  const elsewhere = () => ({ pubkey: Keypair.generate().publicKey });
  const ok = await check({ statuses: ["done"], exts: [{ id: 1 }] });
  assert.equal(ok.code, 0, ok.text);
  const cases = [
    ["a longer market", { tweakMarket: longer(8) }, /zkMarket \S+ is \d+ bytes, not \d+/],
    ["a market elsewhere", { markets: 2, tweakMarket: elsewhere, marketOf: () => 2 }, /zkMarket \S+ is not at the address its fields derive/],
    ["a longer extension", { exts: [{ id: 1, tweak: longer(8) }] }, /zkMarketExt \S+ is \d+ bytes, not \d+/],
    ["a longer extension that is not listed", { exts: [{ id: 1, listed: false, tweak: longer(8) }] }, /zkMarketExt \S+ is \d+ bytes/],
    ["an extension elsewhere", { exts: [{ id: 1, tweak: elsewhere }] }, /zkMarketExt \S+ is not at the address/],
  ];
  const so = soFile(program());
  for (const [why, opts, message] of cases) {
    for (const [keys, flags] of [["changed", []], ["unchanged", ["--so", so]]]) {
      for (const strand of [[], ["--strand-accounts"]]) {
        const r = await check({ statuses: ["done"], elf: program(), ...opts }, [...flags, ...strand]);
        assert.equal(r.code, 1, `${why}, keys ${keys} ${strand}: ${r.text}`);
        assert.match(r.text, message, why);
        assert.doesNotMatch(r.text, /^READY|^OVERRIDE/m);
      }
    }
  }
});

// ---- a first deploy: the build and the local keys are checked too ----
test("a first deploy needs the build, with vk.rs's keys in it, and the local key check", async () => {
  const first = (flags, local) => check({ deployed: false }, ["--allow-new", ...flags], local);
  let asked = 0;
  const ok = await first(["--so", soFile(program())], async () => { asked++; return []; });
  assert.equal(ok.code, 0, ok.text);
  assert.equal(asked, 1, "the local keys were checked");
  assert.match(ok.text, /^READY:.*first deploy/m);
  refused(await first(["--so", soFile(program())], async () => ["zk/build/open_final.zkey does not match"]), /open_final\.zkey does not match/);
  refused(await first([]), /--so/);
  refused(await first(["--so", "/nowhere.so"]), /NOT READY/);
  refused(await first(["--so", soFile(program([1, 3]))]), /not in/);
  refused(await first(["--so", soFile(program(null, []))]), /no proof marker/);
  refused(await first(["--so", soFile(program(null, [marker(VERSION + 1)]))]), /not the one in vk\.rs/);
  refused(await first(["--so", soFile(Buffer.concat([elfHeader(), ...KEYS.flat()]))]), /not a ZK perps build/);
  assert.equal((await first(["--so", soFile(program()), "--skip-local"], notNeeded)).code, 0);
});

test("the local key check also looks at the proving files already built into the page", async () => {
  const dir = tmp("page-");
  writeFileSync(join(dir, "open_final.zkey"), "junk");
  const problems = await realLocal({ pageDirs: [dir, join(dir, "absent")] });
  assert.ok(problems.some((x) => x.includes(join(dir, "open_final.zkey"))), problems.join("\n"));
});

// ---- blocked markets are listed ----
test("the check says which markets still take new opens", async () => {
  const open = await check({ statuses: ["done"] });
  assert.match(open.text, /New opens are NOT blocked on market\(s\) 1\b/);
  const top = new BN(BLOCKING_TIER.toString());
  const blocked = await check({ statuses: ["done"], tweakMarket: () => ({}), marketFields: { tiers: [top, top, top], maxLev: 5, oiInsuranceMultBps: new BN(1), lpCapital: new BN(1) } });
  assert.match(blocked.text, /New opens are blocked on every market/);
});

// ---- the check cannot pass by not running ----
test("run through a symlink, the check still runs", async () => {
  const dir = tmp("link-"), rpc = await fakeRpc({ statuses: ["open"] });
  symlinkSync(join(root, "client"), join(dir, "client"));
  const r = await new Promise((resolve) => {
    const p = spawn("node", [join(dir, "client/scripts/zk-cutover-check.mjs"), "--rpc", rpc.url, "--program", PROGRAM.toBase58(), "--skip-local"]);
    let out = ""; p.stdout.on("data", (c) => { out += c; }); p.stderr.on("data", (c) => { out += c; });
    p.on("close", (status) => resolve({ status, out }));
  });
  await rpc.close();
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /NOT READY/);
});

test("zk-upgrade.sh: exit 0 without a READY line deploys nothing; --no-markets-yet is passed on", async () => {
  const quiet = sandbox({ nodeExit: 0, silent: true });
  const r = await sh(upgradeArgs("http://rpc.test"), { cwd: quiet.dir, env: quiet.env });
  assert.notEqual(r.status, 0, r.out);
  assert.doesNotMatch(quiet.calls(), /program deploy/);
  const box = sandbox({ nodeExit: 0 });
  assert.equal((await sh(upgradeArgs("http://rpc.test", ["--no-markets-yet"]), { cwd: box.dir, env: box.env })).status, 0);
  assert.match(box.calls(), /zk-cutover-check\.mjs .* --no-markets-yet$/m);
  assert.match(readFileSync(join(root, "scripts/devnet.sh"), "utf8"), /--no-markets-yet/);
});

// ---- step 2 of the runbook: the lasting block ----
test("the runbook blocks opens before it announces, deploys the kept proving files, and states what an override costs", () => {
  const d = readFileSync(join(root, "docs/zk-bls12381-cutover.md"), "utf8");
  const at = (x) => { const i = d.indexOf(x); assert.ok(i > 0, x); return i; };
  assert.ok(at("### 1. Block new opens on chain") < at("### 2. Announce a deadline"));
  assert.doesNotMatch(d, /^(npm run setup:dev|node scripts\/setup-dev)/m, "new keys would not match the committed vk.rs");
  assert.match(d, /sha256sum -c SHA256SUMS/);
  assert.match(d.slice(at("Know what it costs before using it"), at("## Values used below")), /lose their profit[\s\S]*opposite positions[\s\S]*cannot be refunded either/);
  assert.match(d.slice(at("### Rollback"), at("## Path B")), /Do not restore an old build while refundable positions are left/);
  assert.match(readFileSync(join(root, "docs/zk-devnet.md"), "utf8"), /collateral back, with no profit and no loss/);
});

test("block-opens: every parameter is re-sent as read, only the tiers change", async () => {
  const data = await encode("zkMarket", { id: 1, maxLev: 5, oiInsuranceMultBps: 50_000, lpCapital: new BN("1000000000000"), tiers: [new BN(1), new BN(2), new BN(3)], openFee: new BN(7) });
  const market = coder.decode("zkMarket", data);
  const sent = paramsWithTiers(idl, market, [BLOCKING_TIER, BLOCKING_TIER, BLOCKING_TIER]);
  const names = typeDef("MarketParams").type.fields.map((f) => camel(f.name));
  assert.deepEqual(Object.keys(sent), names);
  for (const k of names.filter((k) => k !== "tiers")) assert.equal(sent[k], market[k], k);
  assert.deepEqual(sent.tiers.map(String), Array(3).fill("281474976710655"));
  assert.throws(() => paramsWithTiers(idl, { ...market, openFee: undefined }, [1n, 2n, 3n]), /openFee/);
});

test("block-opens: it says whether the block holds for this market's capital", () => {
  const m = { lpCapital: 1_000_000_000_000n, maxLev: 5, oiInsuranceMultBps: 50_000n };
  assert.equal(opensBlockedBy([BLOCKING_TIER, BLOCKING_TIER, BLOCKING_TIER], m), true);
  assert.equal(opensBlockedBy([BLOCKING_TIER, 100_000_000n, BLOCKING_TIER], m), false, "one small tier is still openable");
  assert.equal(opensBlockedBy([BLOCKING_TIER, BLOCKING_TIER, BLOCKING_TIER], { ...m, lpCapital: 2n ** 60n }), false);
});

test("zk-market-admin.mjs knows block-opens and restore-tiers, and the runbook uses them", () => {
  const admin = readFileSync(join(root, "client/scripts/zk-market-admin.mjs"), "utf8");
  assert.match(admin, /"block-opens", "restore-tiers"/);
  const d = readFileSync(join(root, "docs/zk-bls12381-cutover.md"), "utf8");
  assert.match(d, /zk-market-admin\.mjs block-opens [^`]*--idl ~\/zk-devnet\/live-idl\.json/);
  assert.match(d, /zk-market-admin\.mjs restore-tiers [^`]*--tiers/);
});

// ---- the tier commands print first, send only with --yes, and read back ----
/** Runs zk-market-admin.mjs against a fake RPC holding one market with these tiers. */
async function admin(cmd, tiers, extra = []) {
  const signer = Keypair.generate(), dir = tmp("admin-"), keyFile = join(dir, "k.json");
  writeFileSync(keyFile, JSON.stringify(Array.from(signer.secretKey)), { mode: 0o600 });
  const market = marketAddress(1), methods = [];
  const data = sized("zkMarket", await encode("zkMarket", { id: 1, authority: signer.publicKey, maxLev: 5, oiInsuranceMultBps: new BN(50_000), lpCapital: new BN("1000000000"), tiers: tiers.map((t) => new BN(t.toString())) }));
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const { id, method } = JSON.parse(body);
      methods.push(method);
      res.setHeader("content-type", "application/json");
      const context = { slot: 1 };
      const result = method === "getAccountInfo" ? { context, value: b64(data, PROGRAM.toBase58()) }
        : method === "getLatestBlockhash" ? { context, value: { blockhash: PublicKey.default.toBase58(), lastValidBlockHeight: 100 } } : null;
      res.end(JSON.stringify(result ? { jsonrpc: "2.0", id, result } : { jsonrpc: "2.0", id, error: { code: -32000, message: `${method} refused` } }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const args = [join(root, "client/scripts/zk-market-admin.mjs"), cmd, "--rpc", `http://127.0.0.1:${server.address().port}`, "--program", PROGRAM.toBase58(),
    "--keypair", keyFile, "--market-id", "1", "--address", market.toBase58(), ...extra];
  const r = await new Promise((resolve) => {
    const p = spawn("node", args);
    let out = ""; p.stdout.on("data", (c) => { out += c; }); p.stderr.on("data", (c) => { out += c; });
    p.on("close", (status) => resolve({ status, out }));
  });
  await new Promise((r2) => server.close(r2));
  return { ...r, sent: methods.includes("sendTransaction") || methods.includes("getLatestBlockhash") };
}

test("block-opens and restore-tiers send nothing without --yes", { timeout: 60_000 }, async () => {
  const top = BLOCKING_TIER;
  for (const [cmd, tiers, extra] of [["block-opens", [1n, 2n, 3n], []], ["restore-tiers", [top, top, top], ["--tiers", "1,2,3"]]]) {
    const dry = await admin(cmd, tiers, extra);
    assert.equal(dry.status, 0, dry.out);
    assert.match(dry.out, /tiers .* -> /);
    assert.match(dry.out, /nothing sent.*--yes/);
    assert.equal(dry.sent, false, cmd);
    const real = await admin(cmd, tiers, [...extra, "--yes"]);
    assert.equal(real.sent, true, `${cmd}: ${real.out}`);
  }
});

test("restore-tiers only puts tiers back on a blocked market", { timeout: 60_000 }, async () => {
  const r = await admin("restore-tiers", [1n, 2n, 3n], ["--tiers", "4,5,6", "--yes"]);
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /not blocked/);
  assert.equal(r.sent, false);
});

// ---- path B: owners on the old program keep a page ----
const PILOT_CSP = `header >Content-Security-Policy "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self'; connect-src 'self' {$ZK_CONNECT_SRC:https://api.devnet.solana.com wss://api.devnet.solana.com}; worker-src 'self' blob:; base-uri 'none'; form-action 'none'; object-src 'none'; frame-ancestors 'none'"`;
/** Each pilot block sets exactly one policy, the expected one, and no `header >` policy appears anywhere but there and on the passkey spike. */
function checkPilotPolicies(caddy) {
  for (const [name, start] of [["/private", /\n\thandle @zkpilot \{/], ["/private-old/", /\n\thandle_path \/private-old\/\* \{/]]) {
    const block = new RegExp(`${start.source}[\\s\\S]*?\\n\\t\\}`).exec(caddy)?.[0] ?? "";
    const lines = block.split("\n").filter((l) => !l.trim().startsWith("#") && /content-security-policy/i.test(l)).map((l) => l.trim());
    assert.deepEqual(lines, [PILOT_CSP], `the policy of ${name}`);
  }
  assert.equal(caddy.split("\n").filter((l) => l.includes("header >Content-Security-Policy")).length, 3, "the two pilot pages and the passkey spike");
}

test("the pilot policy check refuses a second, looser policy in either block, or anywhere else", () => {
  const c = readFileSync(join(root, "deploy/Caddyfile"), "utf8");
  checkPilotPolicies(c);
  const loose = `header >Content-Security-Policy "default-src *; script-src * 'unsafe-inline'"`;
  for (const after of ["\n\thandle @zkpilot {", "\n\thandle_path /private-old/* {", "\n\thandle /social/* {"]) {
    for (const line of [loose, loose.replace("header >", "header ")]) {
      if (after.includes("social") && !line.includes("header >")) continue;
      assert.ok(c.includes(after), after);
      assert.throws(() => checkPilotPolicies(c.replace(after, `${after}\n\t\t${line}`)), assert.AssertionError, `${line} after ${after.trim()}`);
    }
  }
});

test("the old pilot build is served at /private-old/ with its own proving files, and the runbook keeps it", () => {
  const c = readFileSync(join(root, "deploy/Caddyfile"), "utf8");
  assert.match(c, /redir \/private-old \/private-old\/ 308/, "without the slash the page's ./zk/ would be the new keys");
  const block = /handle_path \/private-old\/\* \{[\s\S]*?\n\t\}/.exec(c)?.[0] ?? "";
  assert.match(block, /root \* \/srv\/zk-pilot-old/);
  assert.match(block, /rewrite \/ \/private\.html/);
  checkPilotPolicies(c);
  assert.match(c, /handle \/zk-pilot-old\/\* \{\s*respond 404\s*\}/);
  assert.match(c, /try_files \{path\} \/zk-pilot\{path\} \/zk-pilot-old\{path\}\n/, "the old page's hashed chunks");
  assert.match(readFileSync(join(root, "deploy/docker-compose.yml"), "utf8"), /\/opt\/ringside\/zk-pilot-old:\/srv\/zk-pilot-old:ro/);
  const b = readFileSync(join(root, "docs/zk-bls12381-cutover.md"), "utf8").split("## Path B")[1];
  for (const want of [/block-opens/, /cp -a \/opt\/ringside\/zk-pilot\/\. \/opt\/ringside\/zk-pilot-old\//, /\/private-old\//, /zk-keeper-old/]) assert.match(b, want);
});
