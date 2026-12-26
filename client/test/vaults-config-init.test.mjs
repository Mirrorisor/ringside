// VA-R6 (the config is created once, after checks and a confirmation) and VA-R7 (one source for the program id).
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey } from "@solana/web3.js";
import { MintLayout, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { VAULTS_PROGRAM_ID, configAddress } from "../dist/vaults/sdk.js";
import { DEVNET_GENESIS, runConfigInit } from "../dist/vaults/config-init.js";

const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const signer = Keypair.fromSeed(new Uint8Array(32).fill(3)).publicKey;
const MINT = Keypair.fromSeed(new Uint8Array(32).fill(4)).publicKey;
const programData = PublicKey.findProgramAddressSync([VAULTS_PROGRAM_ID.toBytes()], LOADER)[0];

function mintData(over = {}) {
  const b = Buffer.alloc(MintLayout.span);
  MintLayout.encode({ mintAuthorityOption: 1, mintAuthority: signer, supply: 0n, decimals: 6, isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default, ...over }, b);
  return b;
}
function programDataBytes(authority) {
  const b = Buffer.alloc(45);
  b.writeUInt32LE(3, 0);
  if (authority) { b[12] = 1; authority.toBuffer().copy(b, 13); }
  return b;
}
async function run({ genesis = DEVNET_GENESIS, mint = { owner: TOKEN_PROGRAM_ID, data: mintData() }, upgrade = signer, deployed = true, config = null, answer = "yes" } = {}) {
  const accounts = new Map([
    [VAULTS_PROGRAM_ID.toBase58(), deployed ? { owner: LOADER, executable: true, data: Buffer.alloc(36) } : null],
    [programData.toBase58(), { owner: LOADER, data: programDataBytes(upgrade) }],
    [configAddress().toBase58(), config],
    [MINT.toBase58(), mint],
  ]);
  const sent = [], lines = [], asked = [];
  const connection = { getGenesisHash: async () => genesis, getMultipleAccountsInfo: async (keys) => keys.map((k) => accounts.get(k.toBase58()) ?? null) };
  const result = await runConfigInit({ connection, signer, mint: MINT, log: (l) => lines.push(l), ask: async (q) => { asked.push(q); return answer; }, send: async (ix) => { sent.push(ix); return "sig"; } });
  return { result, sent, lines: lines.join("\n"), asked };
}

test("vaults config: sent only after the checks pass and the answer is yes", async () => {
  const ok = await run();
  assert.equal(ok.result, "sent");
  assert.equal(ok.sent.length, 1);
  assert.ok(ok.sent[0].keys[2].pubkey.equals(MINT));
  for (const part of [MINT.toBase58(), `mint authority: ${signer.toBase58()}`, "freeze authority: none", "cluster: devnet", VAULTS_PROGRAM_ID.toBase58()]) assert.ok(ok.lines.includes(part), part);
  for (const answer of ["", "y", "no"]) {
    const r = await run({ answer });
    assert.deepEqual([r.result, r.sent.length, r.asked.length], ["not confirmed", 0, 1]);
  }
});

test("vaults config: any failed check stops it before the question", async () => {
  const cases = [
    [{ genesis: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" }, /not devnet/],
    [{ deployed: false }, /not deployed/],
    [{ upgrade: MINT }, /not the program's upgrade authority/],
    [{ upgrade: null }, /not the program's upgrade authority/],
    [{ config: { owner: VAULTS_PROGRAM_ID, data: Buffer.alloc(139) } }, /already exists/],
    [{ mint: null }, /mint: no account/],
    [{ mint: { owner: TOKEN_2022_PROGRAM_ID, data: mintData() } }, /not an SPL Token mint/],
    [{ mint: { owner: TOKEN_PROGRAM_ID, data: mintData({ decimals: 9 }) } }, /six decimals/],
    [{ mint: { owner: TOKEN_PROGRAM_ID, data: mintData({ isInitialized: false }) } }, /not an SPL Token mint/],
    [{ mint: { owner: TOKEN_PROGRAM_ID, data: mintData({ freezeAuthorityOption: 1, freezeAuthority: signer }) } }, /freeze authority/],
  ];
  for (const [over, why] of cases) {
    const r = await run(over);
    assert.deepEqual([r.result, r.sent.length, r.asked.length], ["refused", 0, 0], String(why));
    assert.match(r.lines, why);
  }
});

// ---------- One source for the program id ----------

const repo = fileURLToPath(new URL("../../", import.meta.url));
const script = join(repo, "client/scripts/vaults-id.mjs");
const FILES = ["programs/ringside_vaults/src/lib.rs", "client/src/vaults/sdk.ts", "target/idl/ringside_vaults.json", "Anchor.toml"];
function copy() {
  const dir = mkdtempSync(join(tmpdir(), "vaults-id-"));
  for (const f of FILES) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), readFileSync(join(repo, f))); }
  return dir;
}
const id = (cmd, root) => { try { execFileSync(process.execPath, [script, cmd, "--root", root], { stdio: "pipe" }); return 0; } catch (e) { return e.status; } };

test("vaults id: declare_id! is the source; check finds any other copy and sync rewrites them", () => {
  const dir = copy();
  try {
    assert.equal(id("check", dir), 0, "the committed files agree");
    const rs = join(dir, FILES[0]);
    const next = MINT.toBase58();
    writeFileSync(rs, readFileSync(rs, "utf8").replace(VAULTS_PROGRAM_ID.toBase58(), next));
    assert.equal(id("check", dir), 1);
    const idlBefore = readFileSync(join(dir, FILES[2]), "utf8");
    assert.equal(id("sync", dir), 0);
    assert.equal(id("check", dir), 0);
    // Only the address changes in the IDL (still no final newline), and no mainnet entry appears.
    // The address, and the id's bytes in the ProgramData seeds, as regenerating the IDL would write them.
    const after = readFileSync(join(dir, FILES[2]), "utf8"), idl = JSON.parse(after);
    assert.equal(idl.address, next);
    const seed = idl.instructions.find((i) => i.name === "initialize_config").accounts.find((a) => a.name === "program_data").pda.seeds[0];
    assert.deepEqual(seed.value, [...MINT.toBytes()]);
    assert.ok(!after.endsWith("\n"));
    assert.equal(after.replace(/\s+/g, "").length > 0 && after.split("\n").length, idlBefore.split("\n").length, "formatting kept");
    assert.ok(readFileSync(join(dir, FILES[1]), "utf8").includes(`VAULTS_PROGRAM_ID = new PublicKey("${next}")`));
    const toml = readFileSync(join(dir, FILES[3]), "utf8");
    assert.equal(toml.split(`ringside_vaults = "${next}"`).length - 1, 2);
    assert.ok(!toml.split("[programs.mainnet]")[1].split("[provider]")[0].includes("ringside_vaults"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("vaults id: devnet.sh syncs and checks it after anchor keys sync and before building", () => {
  const sh = readFileSync(join(repo, "scripts/devnet.sh"), "utf8");
  const at = (s) => { const i = sh.indexOf(s); assert.ok(i >= 0, s); return i; };
  assert.ok(at("\nsbf_anchor keys sync") < at("vaults-id.mjs sync"));
  assert.ok(at("vaults-id.mjs sync") < at("vaults-id.mjs check"));
  assert.ok(at("vaults-id.mjs check") < at("\nsbf_build"));
  assert.ok(Number(/^NEED_SOL=(\d+)/m.exec(sh)[1]) >= 9, "raised for the added program");
});
