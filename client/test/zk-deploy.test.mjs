// Deploy files for the ZK pilot: static checks that pin the fix-wave decisions (no network, no docker).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, chmodSync, readdirSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");

test("C1: ZK settings are never in deploy/.env; zk.env is for the zk profile and zk-social.env is the explicit social switch", () => {
  const envExample = read("deploy/.env.example");
  assert.ok(!/^\s*#?\s*ZK_[A-Z_]+=/m.test(envExample), ".env.example must not carry ZK_* settings");
  const compose = read("deploy/docker-compose.yml");
  const social = compose.slice(compose.indexOf("  social:"), compose.indexOf("  caddy:"));
  assert.ok(/path: zk-social\.env\s+required: false/.test(social), "social reads zk-social.env only if it exists");
  assert.ok(!/zk\.env/.test(social.replace(/zk-social\.env/g, "")), "social does not read zk.env");
  const keeper = compose.slice(compose.indexOf("  zk-keeper:"), compose.indexOf("volumes:\n  ringside-data"));
  assert.ok(/path: zk\.env\s+required: false/.test(keeper));
  assert.ok(!/\$\{ZK_/.test(keeper.replace(/\$\$\{ZK_/g, "")), "the keeper takes ZK_* from zk.env, not from compose interpolation of .env");
  assert.match(read(".gitignore"), /^deploy\/zk\.env$/m);
  assert.match(read(".gitignore"), /^deploy\/zk-social\.env$/m);
  const docs = read("docs/zk-devnet.md");
  assert.match(docs, /Never add ZK settings to `deploy\/\.env`/);
});

test("C1: the social image carries the IDL", () => {
  const d = read("deploy/Dockerfile");
  const social = d.slice(d.indexOf("AS social"), d.indexOf("AS zk-keeper"));
  assert.match(social, /COPY --from=build \/repo\/target\/idl\/ringside_zk_perps\.json \/target\/idl\/ringside_zk_perps\.json/);
});

test("M6, M7: the pilot CSP has no localhost origins, and /zk-pilot/* is not served by its raw path", () => {
  const c = read("deploy/Caddyfile");
  const csp = c.split("\n").find((l) => l.includes("header >Content-Security-Policy"));
  assert.ok(csp && !/localhost/.test(csp), csp);
  assert.match(c, /handle \/zk-pilot\/\* \{\s*respond 404\s*\}/);
  assert.ok(c.indexOf("handle /zk-pilot/*") < c.indexOf("try_files {path} /zk-pilot{path}"), "the 404 comes before the catch-all handler");
});

test("M9, M11, M8, M10: runbook fixes and known limitations", () => {
  const d = read("docs/zk-devnet.md");
  assert.ok(!/--bootstrap-recipient[^\n]*\.\.\./.test(d), "no invented flag in the instructions");
  assert.match(d, /solana program close "\$ID" --recipient ~\/zk-devnet\/deploy-wallet\.json --keypair ~\/zk-devnet\/deploy-wallet\.json --url devnet/);
  assert.ok(!/^solana config set/m.test(d), "no global CLI config change");
  assert.match(d, /inlined into the built files/);
  assert.match(d, /market 1 already exists and is not yours/);
  assert.match(d, /shares the app's origin/);
  assert.match(d, /sign-in message is static/);
  assert.match(d, /fresh wallet/);
});

// ---- zk-cleanup item 14: runbook wording ----
import { COPY } from "../dist/zk/page/copy.js";
import { openLeverageCap } from "../dist/zk/math.js";
import { MAJOR_PARAMS, MEMECOIN_PARAMS } from "../dist/zk/pilot-params.js";
const section = (d, from, to) => d.slice(d.indexOf(from), to ? d.indexOf(to, d.indexOf(from) + 1) : undefined);

test("item 14: 'What the pilot tells users' is the page's copy.ts, word for word", () => {
  const d = read("docs/zk-devnet.md");
  const sec = section(d, "## What the pilot tells users", "\n## ");
  const bullets = sec.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2));
  assert.deepEqual(bullets, [COPY.banner, COPY.keys, ...COPY.publicList, COPY.lp, COPY.admin, COPY.memecoin, COPY.faucetIntro, COPY.socialNote, COPY.pnlToggleHelp]);
  assert.match(COPY.faucetIntro, /cheap to farm with fresh wallets/);
  assert.match(COPY.faucetIntro, /already linked to your wallet/);
});

test("item 14: every quoted leverage cap states long and short, and equals what the open circuit accepts", () => {
  const d = read("docs/zk-devnet.md");
  const Q = 2n ** 64n;
  const caps = (P, side) => P.rangeWidthsBps.map((w) => openLeverageCap({
    side, mark: 100n * Q, bandBps: P.bandBps, widthBps: w, C: P.tiers[0] - P.openFee, Fmax: (P.maxRatePerHour * P.rangeLifetimeSecs) / 3600n,
    maintBps: P.maintBps, maxLev: P.maxLev, maxNotional: P.maxNotional,
  }).toFixed(1) + "x").join(" / ");
  for (const P of [MAJOR_PARAMS, MEMECOIN_PARAMS]) {
    const text = `long ${caps(P, 0)}`, short = `short ${caps(P, 1)}`;
    assert.ok(d.includes(text), `doc states ${text}`);
    assert.ok(d.includes(short), `doc states ${short}`);
  }
  assert.equal(caps(MAJOR_PARAMS, 0), "4.0x / 2.9x / 2.1x");
  assert.equal(caps(MEMECOIN_PARAMS, 1), "3.0x / 2.4x / 1.7x");
  // no cap is quoted as a bare "max 3x" any more
  assert.ok(!/\bmax 3x\b/.test(d));
  // the pilot-params.ts comments say the same (both sides, both tiers)
  const pp = read("client/src/zk/pilot-params.ts");
  assert.ok(pp.includes("4.0x / 2.9x / 2.1x long and 3.5x / 2.5x / 1.7x short"));
  assert.ok(pp.includes("3.0 / 2.9 / 2.1 (long) and\n * 3.0 / 2.4 / 1.7 (short)"));
});

test("item 14: ZK_INTERVAL_SECS is in the added-or-changed table, with the default the code has (10, was 5)", () => {
  const d = read("docs/zk-devnet.md");
  const table = section(d, "Every variable Part 3 added or changed:", "### P3.7");
  assert.match(table, /\| `ZK_INTERVAL_SECS` \| `zk\.env` \|[^\n]*changed from 5 to 10/);
  assert.match(read("deploy/docker-compose.yml"), /ZK_INTERVAL_SECS:-10/);
  assert.match(read("client/src/zk/keeper-cli.ts"), /f\.interval \?\? 10/);
});

test("item 14: dead-market policy holds until liable_accounts is 0, and says opens stay possible for 30 days or more", () => {
  const d = read("docs/zk-devnet.md");
  const dm = section(d, "### Dead-market policy", "### Local end-to-end test");
  assert.match(dm, /until `liable_accounts` on the market account is 0/);
  assert.match(dm, /only when `liable_accounts` is 0/);
  assert.match(dm, /still filled/);
  assert.match(dm, /30 days or more/);
  assert.match(dm, /never expires/);
  assert.ok(!/in practice 25 h or more after step 2/.test(dm), "no fixed stop time");
  assert.ok(!/only when every account on the market is Done\. /.test(dm) || /open_accounts` is not enough/.test(dm));
});

test("item 14: the faucet key file rule is the same in the Part 1 keeper step and in Part 3 (mounted unconditionally)", () => {
  const d = read("docs/zk-devnet.md");
  const s7 = section(d, "### 7. Keeper and mark-bot", "### 8. Build and serve");
  assert.match(s7, /mounts `\/opt\/ringside\/zk-faucet\.json` into the separate `zk-faucet` service on every start of it, whether or not `ZK_FAUCET=1`/);
  assert.match(s7, /The faucet is optional; its key file is not, once you start `zk-faucet`/);
  assert.match(s7, /must exist before `zk-faucet` is ever started/);
  assert.match(section(d, "### P3.5", "### P3.6"), /unconditionally/);
  assert.match(read("deploy/docker-compose.yml"), /- \/opt\/ringside\/zk-faucet\.json:\/run\/zk\/faucet\.json:ro/);
});

test("fix minor 1, 5: the runbook says SOCIAL_DOMAIN must equal the /private host, and both exclusion lines name the price source", () => {
  const d = read("docs/zk-devnet.md");
  assert.match(d, /`SOCIAL_DOMAIN`[^\n]*must equal the host that serves `\/private`/);
  assert.equal((d.match(/whose price source is not Authority, is (excluded and logged once|logged once and excluded)/g) ?? []).length, 2);
});

test("OC-04 r1: keeper-only keys come from zk-keeper.env, which only zk-keeper loads (optional); zk-faucet never loads it", () => {
  const compose = read("deploy/docker-compose.yml");
  const keeper = compose.slice(compose.indexOf("  zk-keeper:"), compose.indexOf("  zk-faucet:"));
  const faucet = compose.slice(compose.indexOf("  zk-faucet:"), compose.indexOf("volumes:\n  ringside-data"));
  assert.match(keeper, /path: zk-keeper\.env\n\s+required: false/);
  assert.ok(!/zk-keeper\.env/.test(faucet.replace(/\bringside-zk-keeper\b/g, "")), "the faucet does not load zk-keeper.env");
  assert.ok(!/PYTH_API_KEY|JUPITER_API_KEY/.test(read("deploy/zk.env.example").replace(/^#.*$/gm, "")), "zk.env.example sets no keeper-only key");
});

test("OC-17b: backup.sh refuses to write a plaintext backup unless BACKUP_REQUIRE_ENCRYPTION=0 is explicit", () => {
  const dir = mkdtempSync(join(tmpdir(), "bk-")), bin = join(dir, "bin"), dest = join(dir, "backups");
  spawnSync("mkdir", ["-p", bin]);
  writeFileSync(join(bin, "docker"), `#!/bin/sh\necho "$@" >> ${join(dir, "docker.log")}\nexit 3\n`); chmodSync(join(bin, "docker"), 0o755);
  const script = new URL("../../deploy/backup.sh", import.meta.url).pathname;
  const run = (extra) => spawnSync("bash", [script], { encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, BACKUP_DIR: dest, BACKUP_AGE_RECIPIENTS: join(dir, "none.pub"), ...extra } });
  const r = run({});
  assert.notEqual(r.status, 0, "no recipient, default settings: non-zero exit");
  assert.match(r.stderr, /refusing to write an unencrypted backup/);
  assert.ok(!existsSync(join(dir, "docker.log")), "it stops before touching the database");
  assert.deepEqual(readdirSync(dest), [], "nothing written");
  assert.notEqual(run({ BACKUP_REQUIRE_ENCRYPTION: "1" }).status, 0);
  const p = run({ BACKUP_REQUIRE_ENCRYPTION: "0" });
  assert.match(p.stderr, /UNENCRYPTED/, "explicit 0 allows plaintext (with a warning)");
  assert.ok(existsSync(join(dir, "docker.log")), "explicit 0 proceeds to the dump");
});

test("the Hermes proxy service: hardened, never published, and the only new holder of a Hermes key file", () => {
  const compose = read("deploy/docker-compose.yml");
  const svc = compose.slice(compose.indexOf("  zk-hermes-proxy:"), compose.indexOf("volumes:\n  ringside-data"));
  for (const need of [/profiles: \["zk-hermes"\]/, /target: zk-keeper/, /read_only: true/, /cap_drop: \[ALL\]/, /no-new-privileges:true/, /mem_limit: /, /pids_limit: /, /healthcheck:/, /HERMES_TRUSTED_PROXY: caddy/, /path: zk-hermes\.env\n\s+required: false/])
    assert.match(svc, need);
  assert.ok(!/^\s+(ports|volumes):/m.test(svc), "no published port, no mounted key");
  assert.ok(!/zk-keeper\.env/.test(svc));
  assert.ok(!/zk\.env/.test(svc), "zk.env (RPC URL, other settings) is not loaded here");
  assert.equal(compose.split("path: zk-hermes.env").length, 2, "no other service reads it");
  assert.ok(!/^PYTH_API_KEY=./m.test(read("deploy/zk-hermes.env.example")), "the example holds no key");
  assert.match(read(".gitignore"), /^deploy\/zk-hermes\.env$/m);
});

import { startLocalnet } from "../scripts/zk-localnet.mjs";

test("the local validator tests refuse a validator without the BLS12-381 syscalls", async () => {
  const dir = mkdtempSync(join(tmpdir(), "val-"));
  writeFileSync(join(dir, "solana-test-validator"), "#!/bin/sh\necho 'solana-test-validator 2.3.13 (src:x)'\n"); chmodSync(join(dir, "solana-test-validator"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  try { await assert.rejects(startLocalnet(), /4\.3\.0 or later.*2\.3\.13/); } finally { process.env.PATH = path; }
  assert.doesNotMatch(read("docs/zk-devnet.md"), /local 2\.3 validator can load/);
});

test("only asset paths fall back to the pilot builds, and a missing asset is not cached as immutable", () => {
  const c = readFileSync(new URL("../../deploy/Caddyfile", import.meta.url), "utf8");
  const assets = /handle \/assets\/\* \{[\s\S]*?\n\t\}/.exec(c)?.[0] ?? "";
  assert.match(assets, /try_files \{path\} \/zk-pilot\{path\} \/zk-pilot-old\{path\}\n/);
  assert.match(assets, /@built file \{path\} \/zk-pilot\{path\} \/zk-pilot-old\{path\}\n\t\theader @built Cache-Control "public, max-age=31536000, immutable"/);
  assert.match(c, /try_files \{path\} \/index\.html/);
});

test("the runbooks: the local validator test runs against the new id before the deploy, which goes through the check", () => {
  const read = (f) => readFileSync(new URL(`../../docs/${f}`, import.meta.url), "utf8");
  const d = read("zk-bls12381-cutover.md");
  const at = (s) => { const i = d.indexOf(s); assert.ok(i >= 0, s); return i; };
  assert.ok(at("declare_id!") < at("ZK_LOCALNET_PROGRAM_ID=$ID npm run test:zk-int"));
  assert.ok(at("ZK_LOCALNET_PROGRAM_ID=$ID npm run test:zk-int") < at("--program-id ~/zk-devnet/new-program.json"));
  assert.match(d, /zk-cutover-check\.mjs [^\n]*--so \.\.\/target\/deploy\/ringside_zk_perps\.so --first-deploy && cd \.\./);
  for (const [cmd] of d.matchAll(/zk-market-admin\.mjs (block-opens|restore-tiers) --rpc[^`]*?\n```/g)) assert.match(cmd, /--yes/, cmd);
  assert.match(read("zk-devnet.md"), /ZK_LOCALNET_PROGRAM_ID=\$ID npm run test:zk-int/);
  assert.match(readFileSync(new URL("../scripts/zk-localnet.mjs", import.meta.url), "utf8"), /ZK_LOCALNET_PROGRAM_ID/);
});

// Found by rehearsing path B on a local validator (the deployed branch's program beside the new one).
const pathB = () => { const d = readFileSync(new URL("../../docs/zk-bls12381-cutover.md", import.meta.url), "utf8"); return d.slice(d.indexOf("## Path B"), d.indexOf("## Mainnet")); };

test("path B: the old program's accounts are counted with the old build's IDL, from client/", () => {
  assert.match(pathB(), /cd client && npm run build && node scripts\/zk-cutover-check\.mjs --rpc "\$RPC" --program <OLD_ID> --skip-local --idl ~\/zk-devnet\/live-idl\.json/);
});

test("path B: running the droplet steps again cannot overwrite the kept old page or keeper image", () => {
  const b = pathB();
  assert.match(b, /docker image inspect ringside-zk-keeper:pre-restart >\/dev\/null 2>&1 \|\| docker tag ringside-zk-keeper:local ringside-zk-keeper:pre-restart/);
  assert.match(b, /cp -a \/opt\/ringside\/zk-pilot\/\. \/opt\/ringside\/zk-pilot-old\/ && diff -r \/opt\/ringside\/zk-pilot \/opt\/ringside\/zk-pilot-old/, "the kept copy is compared");
  assert.doesNotMatch(b, /zk-pilot-old\/private\.html \] \|\| cp -a/, "a copy that stopped halfway must not count as kept");
  assert.doesNotMatch(b, /rm -rf \/opt\/ringside\/zk-pilot/, "the old page is moved, never deleted");
});

test("first deploys go through a named buffer and no seed phrase is printed", () => {
  for (const f of ["zk-bls12381-cutover.md", "zk-devnet.md"]) {
    const d = readFileSync(new URL(`../../docs/${f}`, import.meta.url), "utf8");
    const deploys = [...d.matchAll(/solana program deploy target\/deploy\/ringside_zk_perps\.so[^`]*?\n *```/g)].map((m) => m[0]);
    assert.ok(deploys.length, f);
    for (const cmd of deploys) assert.match(cmd, /--buffer ~\/zk-devnet\/buffer\.json/, f);
    assert.match(d, /solana-keygen new --no-bip39-passphrase --silent -o ~\/zk-devnet\/buffer\.json/, f);
  }
  assert.match(pathB(), /solana-keygen new --no-bip39-passphrase --silent -o ~\/zk-devnet\/new-program\.json/);
});

test("path B says what to do when a step fails halfway", () => {
  const b = pathB();
  for (const s of ["### If a step fails", "solana program close --buffers", "use a new Program Id", "restore-tiers"]) assert.ok(b.includes(s), s);
});

test("the runbook states what the deployed page really shows while opens are blocked", () => {
  const d = readFileSync(new URL("../../docs/zk-bls12381-cutover.md", import.meta.url), "utf8");
  assert.doesNotMatch(d, /open attempt fails with the open-interest message/);
  assert.match(d, /"Simulation failed\."/);
});

// ---- path B: the old program's markets, saved once and used for the block, the new markets and the way back ---------------------------------
const chainMarket = async (over = {}) => {
  const { anchorParams } = await import("../dist/zk/anchor-params.js");
  const { MEMECOIN_PARAMS } = await import("../dist/zk/pilot-params.js");
  return { id: 4, ...anchorParams({ ...MEMECOIN_PARAMS, maxMarkAgeSlots: 175n }), ...over };
};

test("path B: a saved market recreates the old market's own parameters", async () => {
  const { paramsFile } = await import("../scripts/zk-restart-markets.mjs");
  const { MAJOR_PARAMS, mergeParams, paramsFileOverrides } = await import("../dist/zk/pilot-params.js");
  const { paramsFromAccount } = await import("../dist/zk/anchor-params.js");
  const m = await chainMarket();
  const file = JSON.parse(JSON.stringify(paramsFile(m)));
  assert.deepEqual(mergeParams(MAJOR_PARAMS, paramsFileOverrides(file)), paramsFromAccount(m));
});

test("path B: markets already blocked are not saved, so the blocked tiers never become the tiers to restore or to copy", async () => {
  const { paramsFile } = await import("../scripts/zk-restart-markets.mjs");
  const { BLOCKING_TIER } = await import("../dist/zk/admin-guards.js");
  const { BN } = await import("../dist/perps/anchor.js");
  const m = await chainMarket({ tiers: [0, 1, 2].map(() => new BN(BLOCKING_TIER.toString())) });
  assert.throws(() => paramsFile(m), /blocked/);
});

test("path B: parameters a new market would be refused for stop the save, before anything is blocked", async () => {
  const { paramsFile } = await import("../scripts/zk-restart-markets.mjs");
  const { BN } = await import("../dist/perps/anchor.js");
  const m = await chainMarket();
  const reward = new BN(m.openFee.toString()).addn(1);
  assert.throws(() => paramsFile({ ...m, keeperReward: reward }), /keeperReward must not exceed openFee/);
});

test("path B: every market needs a label from ZK_MARKETS, and a label names its tier", async () => {
  const { labelled } = await import("../scripts/zk-restart-markets.mjs");
  const rows = [{ id: 2, address: "B" }, { id: 1, address: "A" }];
  assert.deepEqual(labelled(rows, "A:SOL,B:WIF").map((r) => [r.id, r.label, r.tier]), [[1, "SOL", "major"], [2, "WIF", "memecoin"]]);
  assert.throws(() => labelled(rows, "A:SOL"), /market 2 .*no label/);
});

test("the founder steps are one line each, have nothing to fill in, and validate the web server before starting it", () => {
  const d = readFileSync(new URL("../../docs/zk-bls12381-cutover.md", import.meta.url), "utf8");
  const s = d.slice(d.indexOf("### Founder steps, one line each"), d.indexOf("## Mainnet"));
  const blocks = [...s.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1].trimEnd());
  assert.ok(blocks.length >= 20);
  for (const b of blocks) assert.ok(!b.includes("\n"), b.slice(0, 80));
  assert.equal(blocks.join("\n").match(/<[A-Za-z_0-9 ]+>/g), null, "nothing to fill in");
  const at = (needle) => blocks.findIndex((b) => b.includes(needle));
  assert.equal(at("zk-cutover-check.mjs"), 1, "the read-only check of the old program comes first, after the settings");
  assert.ok(at("zk-restart-markets.mjs save") < at("zk-restart-markets.mjs block"), "the markets are saved before they are blocked");
  assert.ok(at("cp -a /opt/ringside/zk-pilot/.") > 0 && at("cp -a /opt/ringside/zk-pilot/.") < at("rsync -a dist-app"), "the old page is kept before the new one is copied");
  assert.ok(at("caddy validate") > 0 && at("caddy validate") < at("up -d --no-deps caddy"));
  assert.match(s, /reload the page/);
  for (const [, script] of blocks.join("\n").matchAll(/(?:node |scripts\/)([a-z-]+\.mjs)/g)) assert.ok(existsSync(new URL(`../scripts/${script}`, import.meta.url)), script);
});

test("the founder steps never start the price proxy, and build the page with it and passkeys off", () => {
  const d = readFileSync(new URL("../../docs/zk-bls12381-cutover.md", import.meta.url), "utf8");
  const blocks = [...d.slice(d.indexOf("### Founder steps, one line each"), d.indexOf("## Mainnet")).matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]);
  for (const b of blocks) {
    assert.doesNotMatch(b, /zk-hermes|docker compose(?: --profile zk)? up -d(?: --no-build| --build)?\s*(?:&&|$)/m, b.slice(0, 80));
  }
  assert.match(blocks.find((b) => b.includes("vite build")), /VITE_ZK_PASSKEY_RP_ID= VITE_ZK_HERMES_PROXY= /);
});
