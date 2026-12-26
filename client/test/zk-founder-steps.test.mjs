// The founder steps of docs/zk-bls12381-cutover.md, path B, run as written: every line is pasted into a fresh interactive bash, twice, in the
// runbook's order, and the lines that copy or move things are also stopped halfway and pasted again. The laptop, the droplet, devnet and Docker are
// stand-ins: folders under a temporary root, a real git with a two-commit origin, and fake ssh, scp, rsync, docker, solana, spl-token, npm, npx,
// curl and node on PATH. The only change to a line is that /opt/ringside is replaced by the droplet folder under the temporary root.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const doc = readFileSync(new URL("../../docs/zk-bls12381-cutover.md", import.meta.url), "utf8");
const section = doc.slice(doc.indexOf("### Founder steps, one line each"), doc.indexOf("## Mainnet"));
const lines = [...section.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1].trimEnd());

/** Which block is which step: each text names exactly one line of the runbook. `r` is that step's rollback. */
const STEPS = {
  "0": "solana-keygen new --no-bip39-passphrase --silent -o ~/zk-devnet/new-program.json; } && ID=",
  "1": "git checkout -B zk-restart", "2": "zk-restart-markets.mjs save", "3": "sbf_build", "4": "npm run test:zk-int", "5": "VITE_ZK_OLD_PAGE=1", "21b": "VITE_ZK_OLD_PAGE= ",
  "6": "solana rent 928469", "7": "scp ~/zk-devnet/cutover.env", "8": "bash backup.sh", "9": "zk-restart-markets.mjs block", "9r": "zk-restart-markets.mjs restore",
  "10": "--name zk-keeper-old", "10r": "up -d --no-build --no-deps zk-keeper &&", "11": "kept copy complete", "12": "git merge --ff-only",
  "12r": "git checkout --detach", "13": "caddy validate", "14": "proving files served as kept", "14r": "up -d --no-build --no-deps caddy",
  "14b": "NOBODY HAS A POSITION TO MOVE", "15": "solana program deploy", "16a": "spl-token mint", "16b": "zk-restart-markets.mjs create", "17": "up -d --no-deps social zk-keeper zk-faucet",
  "17r": "up -d --no-build --no-deps social zk-keeper zk-faucet", "18": "rsync -a dist-app/zk", "20": "old-program-done; echo",
  "21": "old page moved to",
};
const found = Object.fromEntries(Object.entries(STEPS).map(([k, needle]) => [k, lines.filter((l) => l.includes(needle))]));

// ---- the stand-ins ----------------------------------------------------------------------------------------------------------------
const root = mkdtempSync(join(tmpdir(), "zk-founder-"));
after(() => rmSync(root, { recursive: true, force: true }));
const BIN = join(root, "bin"), LAPTOP = join(root, "laptop"), SERVER = join(root, "server"), OPT = join(root, "server-opt"), STATE = join(root, "state");
const REPO = join(LAPTOP, "ringside-zk"), DEVNET = join(LAPTOP, "zk-devnet"), DEPLOY = join(OPT, "ringside/deploy");
const OLD = "5W81v1LjznaK8m4cbxLVeFUgzF1w8hjRwze2fzPpPbUM";
const PROVING = ["open", "refresh", "settle"].flatMap((c) => [`${c}.wasm`, `${c}_final.zkey`]);
const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
const read = (file) => (existsSync(file) ? readFileSync(file, "utf8") : null);

const FAKE = String.raw`
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { basename, join } from "node:path";
const [name, ...args] = process.argv.slice(2);
const E = process.env, S = E.FAKE_STATE, line = args.join(" ");
const out = (s) => process.stdout.write(s + "\n");
const die = (s, code = 1) => { process.stderr.write(s + "\n"); process.exit(code); };
const read = (f) => (existsSync(f) ? readFileSync(f, "utf8") : null);
const put = (f, t) => { mkdirSync(join(f, ".."), { recursive: true }); writeFileSync(f, t); };
const flag = (f) => args[args.indexOf(f) + 1];
appendFileSync(join(S, "calls.log"), name + " " + line + "\n");
// FAKE_FAIL="<tool> <text>": that one call does half its work and fails.
const failing = !!E.FAKE_FAIL && (name + " " + line).includes(E.FAKE_FAIL);

if (name === "cp" || name === "mv") {
  const real = (a) => spawnSync("/bin/" + name, a, { stdio: "inherit" }).status;
  if (!failing) process.exit(real(args));
  if (name === "mv") { const t = args.indexOf("-t"); real(t >= 0 ? ["-t", args[t + 1], args[t + 2]] : args); die("mv: cut off"); }
  const [from, to] = args.slice(-2);
  const src = from.replace(/\/\.$/, "");
  mkdirSync(to, { recursive: true });
  // the page itself first: the worst place to stop, since it then looks as if the folder had been copied
  const names = readdirSync(src).sort(), first = names.includes("private.html") ? "private.html" : names[0];
  real(["-a", join(src, first), join(to, first)]);
  die("cp: cut off");
}
if (name === "sleep") process.exit(0);
if (name === "df") { out("/dev/vda1 80G 40G 40G 50% /"); process.exit(0); }
if (name === "ssh") {
  const r = spawnSync("bash", ["-c", args.slice(1).join(" ")], { stdio: "inherit", env: { ...E, HOME: E.FAKE_SERVER_HOME, FAKE_FAIL: "" }, cwd: E.FAKE_SERVER_HOME });
  process.exit(r.status ?? 1);
}
if (name === "scp" || name === "rsync") {
  const paths = args.filter((a) => !a.startsWith("-"));
  const to = paths.pop().replace(/^[^/:]+@[^:]+:/, "");
  if (failing) { put(to.endsWith("/") ? join(to, basename(paths[0])) : to, readFileSync(paths[0], "utf8").slice(0, 8)); die(name + ": connection lost"); }
  for (const from of paths) cpSync(from, to.endsWith("/") ? join(to, basename(from)) : to, { recursive: statSync(from).isDirectory() });
  process.exit(0);
}
if (name === "solana-keygen") {
  if (args[0] === "new") { const f = flag("-o"); if (existsSync(f)) die("Refusing to overwrite " + f); put(f, "K" + randomBytes(16).toString("hex")); process.exit(0); }
  if (args[0] === "pubkey") { out(read(args[1]) ?? die("no key file")); process.exit(0); }
}
if (name === "solana") {
  if (args[0] === "--version") { out("solana-cli " + read(join(S, "solana-version")) + " (src:0; feat:0, client:Agave)"); process.exit(0); }
  if (args[0] === "address") { out(read(flag("-k")) ?? die("no key file")); process.exit(0); }
  if (args[0] === "account") {
    if (failing) die("Error: AccountNotFound: pubkey=" + args[1] + ": error sending request for url (" + flag("--url") + ")");
    if (!existsSync(join(S, "program-" + args[1]))) die("Error: AccountNotFound: pubkey=" + args[1]);
    out("Public Key: " + args[1]); process.exit(0);
  }
  if (args[0] === "program" && args[1] === "show") {
    if (!args.includes("--keypair")) die("Error: Dynamic program error: No default signer found");
    const at = join(S, "program-" + args[2]);
    if (read(at) === "closed") die("Error: Program " + args[2] + " has been closed");
    if (!existsSync(at)) die("Unable to find the account " + args[2]);
    out("Data Length: 928424"); process.exit(0);
  }
  if (args[0] === "program" && args[1] === "deploy") {
    if (!existsSync(flag("--buffer"))) die("no buffer key");
    const id = read(flag("--program-id"));
    if (failing) die("Error: deploy stopped halfway");
    if (!readFileSync(args[2], "utf8").includes(id)) die("deployed a build of another id");
    put(join(S, "program-" + id), "deployed"); appendFileSync(join(S, "deploys"), id + "\n"); out("Program Id: " + id); process.exit(0);
  }
  if (args[0] === "rent") { out("Rent-exempt minimum: 6.46303512 SOL"); process.exit(0); }
  if (args[0] === "balance") { out("8 SOL"); process.exit(0); }
}
if (name === "spl-token") {
  if (args[0] === "address") { out("Wallet address: x\nAssociated token address: Ata111"); process.exit(0); }
  if (args[0] === "mint") { if (failing) die("mint failed"); appendFileSync(join(S, "mints"), line + "\n"); process.exit(0); }
}
if (name === "cargo-build-sbf") {
  const v = read(join(S, "solana-version"));
  // as on an install from the Solana CLI: a warning first (on stderr here; the scripts read neither stream for a version)
  if (args[0] === "--version") { process.stderr.write("warning: This \`cargo-build-sbf\` was installed with the Solana CLI\n"); out("cargo-build-sbf 4.5.0"); }
  if (args[0] === "--help") out(v.startsWith("2.") ? "Options:" : "      --arch <ARCH>");
  process.exit(0);
}
// \`anchor\` is avm's proxy, which switches the Solana release on every call; \`anchor-0.31.1\` is the binary it keeps.
if (name === "anchor" || name === "anchor-0.31.1") {
  if (name === "anchor") put(join(S, "solana-version"), "2.1.0");
  if (args[0] !== "build") die("stand-in: unexpected call: " + name + " " + line, 127);
  if (read(join(S, "solana-version")).startsWith("2.")) die("error: unexpected argument '--arch' found");
  const elf = Buffer.alloc(64); elf.write("\x7fELF", "latin1"); elf.writeUInt32LE(3, 48);
  mkdirSync("target/deploy", { recursive: true });
  writeFileSync("target/deploy/ringside_zk_perps.so", Buffer.concat([elf, Buffer.from(/^declare_id.*$/m.exec(readFileSync("programs/ringside_zk_perps/src/lib.rs", "utf8"))[0])]));
  process.exit(0);
}
if (name === "npm") {
  if (args[0] === "run" && args[1] === "zk:artifacts") {
    mkdirSync("app/public/zk", { recursive: true });
    for (const c of ["open", "refresh", "settle"]) { cpSync("../zk/build/" + c + "_js/" + c + ".wasm", "app/public/zk/" + c + ".wasm"); cpSync("../zk/build/" + c + "_final.zkey", "app/public/zk/" + c + "_final.zkey"); }
  }
  process.exit(0);
}
if (name === "npx" && line === "vite build") {
  put("dist-app/private.html", "NEW PAGE " + E.VITE_ZK_PROGRAM_ID);
  put("dist-app/assets/new.js", E.VITE_ZK_PROGRAM_ID);
  cpSync("app/public/zk", "dist-app/zk", { recursive: true });
  put(join(S, "page-env.json"), JSON.stringify(Object.fromEntries(Object.entries(E).filter(([k]) => k.startsWith("VITE_")))));
  process.exit(0);
}
if (name === "node") {
  if (args[0] === "-p") process.exit(spawnSync(E.FAKE_NODE, args, { stdio: "inherit" }).status);
  const script = basename(args[0]);
  // every launch curve is still the old size (the real check is run in opening-deploy.test.mjs)
  if (script === "zk-curve-size-check.mjs") {
    const zk = args.includes("--zk-program") ? flag("--zk-program") : "";
    if (!zk || existsSync(join(S, "program-" + zk))) { out("NOT READY: 22 of 22 launch curve(s) are still the old size"); process.exit(1); }
    out("READY: 22 of 22 launch curve(s) are still the old size, which does not matter here: nothing is deployed at " + zk); process.exit(0);
  }
  if (script === "zk-cutover-check.mjs") {
    if (args.includes("--first-deploy")) {
      const id = flag("--program");
      if (existsSync(join(S, "program-" + id))) { out("NOT READY: " + id + " is already on this cluster, so this is not a first deploy."); process.exit(1); }
      if (!readFileSync(flag("--so"), "utf8").includes(id)) { out("NOT READY: the build does not hold the program id"); process.exit(1); }
      out("READY: first deploy"); process.exit(0);
    }
    if (existsSync(join(S, "drained"))) {
      out(existsSync(join(S, "blocked")) ? "New opens are blocked on every market." : "New opens are NOT blocked on market(s) 1, 2.");
      out("READY: every account is Done."); process.exit(0);
    }
    out("NOT READY: 3 account(s) still need a proof"); process.exit(1);
  }
  if (script === "zk-restart-markets.mjs") {
    const cmd = args[1];
    if (failing) die(cmd + ": the RPC failed");
    if (cmd === "save") {
      if (existsSync(join(S, "blocked"))) die("opens are already blocked");
      if (!flag("--labels")) die("no label");
      put(flag("--out"), JSON.stringify({ markets: [{ mint: "Mint111", tier: "major" }, { mint: "Mint111", tier: "memecoin" }], labels: flag("--labels") }));
    } else if (cmd === "block") put(join(S, "blocked"), "1");
    else if (cmd === "restore") rmSync(join(S, "blocked"), { force: true });
    else if (cmd === "create") { JSON.parse(readFileSync(flag("--from"), "utf8")); put(flag("--out"), "ZK_MARKETS=NewA:SOL,NewB:WIF\n"); out("ZK_MARKETS=NewA:SOL,NewB:WIF"); }
    process.exit(0);
  }
}
if (name === "curl") {
  const url = args.at(-1), at = url.indexOf("/private-old/");
  const web = read(join(S, "docker/containers/caddy")) ?? "";
  const rest = url.slice(at + "/private-old/".length) || "private.html";
  const file = join(E.FAKE_OPT, "zk-pilot-old", rest);
  if (at < 0 || !web.includes("running release-") || !existsSync(file)) die("curl: (22) 404", 22);
  process.stdout.write(args.includes("-sfI") ? "HTTP/2 200\n" : readFileSync(file));
  process.exit(0);
}
if (name === "docker") {
  const D = join(S, "docker"), image = (n) => join(D, "images", n), box = (n) => join(D, "containers", n);
  const IMAGE = { social: "ringside-social:local", "zk-keeper": "ringside-zk-keeper:local", "zk-faucet": "ringside-zk-keeper:local", caddy: "ringside-web:local" };
  const programId = () => /^ZK_PROGRAM_ID=(.*)$/m.exec(read("zk.env") ?? "")?.[1];
  const start = (n, svc, state = "running") => put(box(n), state + " " + (read(image(IMAGE[svc])) ?? die("No such image")) + " " + programId());
  if (failing) die("docker: the daemon stopped answering");
  if (args[0] === "image" && args[1] === "inspect" && args[2] === "-f" && args[3] === "{{.Id}}") { out("sha256:" + (read(image(args[4])) ?? die("No such image: " + args[4]))); process.exit(0); }
  if (args[0] === "inspect" && args[1] === "-f" && args[2] === "{{.State.Running}}") { out(String((read(box(args[3])) ?? die("No such object: " + args[3])).startsWith("running"))); process.exit(0); }
  if (args[0] === "image" && args[1] === "inspect") process.exit(args.slice(2).every((n) => existsSync(image(n))) ? 0 : 1);
  if (args[0] === "tag") { put(image(args[2]), read(image(args[1])) ?? die("No such image: " + args[1])); process.exit(0); }
  if (args[0] === "inspect") process.exit(existsSync(box(args[1])) ? 0 : 1);
  if (args[0] === "start" || args[0] === "update" || args[0] === "logs") {
    const n = args.at(-1), v = read(box(n)) ?? die("No such container: " + n);
    if (args[0] === "start") put(box(n), v.replace(/^stopped/, "running"));
    if (args[0] === "logs") out("keeper up: " + v);
    process.exit(0);
  }
  if (args[0] === "rm") { if (!existsSync(box(args.at(-1)))) die("No such container"); rmSync(box(args.at(-1))); process.exit(0); }
  if (args[0] === "system") process.exit(0);
  if (args[0] === "compose") {
    if (!existsSync("docker-compose.yml")) die("no configuration file provided: not found");
    let a = args.slice(1);
    if (a[0] === "--profile") a = a.slice(2);
    const [cmd, ...rest] = a, services = rest.filter((x) => x in IMAGE);
    if (cmd === "ps" || cmd === "logs") { out("keeper up: stub"); process.exit(0); }
    if (cmd === "build") { const head = spawnSync("git", ["log", "-1", "--format=%s"], { encoding: "utf8" }).stdout.trim(); for (const x of services) put(image(IMAGE[x]), head); process.exit(0); }
    if (cmd === "up") {
      if (!services.length) die("up with no service names would start every profile's services");
      for (const x of services) start(x, x);
      process.exit(0);
    }
    if (cmd === "stop") { for (const x of services) if (existsSync(box(x))) put(box(x), read(box(x)).replace(/^running/, "stopped")); process.exit(0); }
    if (cmd === "run" && rest.includes("--rm")) { out("Valid configuration"); process.exit(0); }
    if (cmd === "run") {
      const n = flag("--name");
      if (existsSync(box(n))) die("Conflict. The container name " + n + " is already in use");
      start(n, rest.at(-1)); process.exit(0);
    }
  }
}
die("stand-in: unexpected call: " + name + " " + line, 127);
`;

const git = (cwd, ...a) => {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "init.defaultBranch=main", ...a], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

function setUp() {
  put(join(root, "fake.mjs"), FAKE);
  mkdirSync(BIN, { recursive: true });
  put(join(STATE, "solana-version"), "4.4.1");
  mkdirSync(join(LAPTOP, ".avm/bin"), { recursive: true });
  for (const n of ["anchor", "anchor-0.31.1", "cargo-build-sbf"]) {
    const file = join(n.startsWith("anchor") ? join(LAPTOP, ".avm/bin") : BIN, n);
    writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${join(root, "fake.mjs")}" ${n} "$@"\n`);
    chmodSync(file, 0o755);
  }
  for (const n of ["ssh", "scp", "rsync", "docker", "solana", "solana-keygen", "spl-token", "npm", "npx", "node", "curl", "sleep", "df", "cp", "mv"]) {
    writeFileSync(join(BIN, n), `#!/bin/sh\nexec "${process.execPath}" "${join(root, "fake.mjs")}" ${n} "$@"\n`);
    chmodSync(join(BIN, n), 0o755);
  }
  mkdirSync(STATE, { recursive: true });
  // the repository: the deployed commit, then the release with the program sources these lines edit
  const seed = join(root, "seed"), origin = join(root, "origin.git");
  put(join(seed, ".gitignore"), "target/\nzk/build/\nclient/app/public/zk/\nclient/dist-app/\ndeploy/*.env\n");
  put(join(seed, "programs/ringside_zk_perps/src/lib.rs"), 'use anchor_lang::prelude::*;\ndeclare_id!("ELWP3hF8aae8fkdDrA8bzG22U6bK27WoAfYa2orEV2pF");\n');
  put(join(seed, "Anchor.toml"), '[toolchain]\nanchor_version = "0.31.1"\n\n[programs.localnet]\nringside_zk_perps = "Local1"\n\n[programs.devnet]\nringside_zk_perps = "Dev1"\n\n[programs.mainnet]\n');
  put(join(seed, "scripts/sbf-common.sh"), readFileSync(new URL("../../scripts/sbf-common.sh", import.meta.url), "utf8"));
  put(join(seed, "client/package.json"), "{}\n");
  put(join(seed, "zk/package.json"), "{}\n");
  put(join(seed, "deploy/docker-compose.yml"), "services: {}\n");
  put(join(seed, "deploy/backup.sh"), 'echo "backup ok: stand-in"\n');
  git(root, "init", "-q", seed);
  git(seed, "add", "-A");
  git(seed, "commit", "-qm", "deployed");
  put(join(seed, "target/idl/ringside_zk_perps.json"), "{}\n");
  git(seed, "checkout", "-qb", "zk-devnet-deploy-v6");
  git(seed, "add", "-f", "target/idl/ringside_zk_perps.json");
  git(seed, "commit", "-qm", "live idl");
  git(seed, "checkout", "-q", "main");
  git(seed, "commit", "-qm", "release-1", "--allow-empty");
  git(root, "clone", "-q", "--bare", seed, origin);
  git(root, "clone", "-q", origin, REPO);
  git(root, "clone", "-q", origin, join(OPT, "ringside"));
  git(join(OPT, "ringside"), "reset", "-q", "--hard", "HEAD~1");
  put(join(LAPTOP, ".gitconfig"), "[user]\n\tname = t\n\temail = t@example.invalid\n");
  mkdirSync(SERVER, { recursive: true });
  // keys and proving files
  for (const k of ["deploy-wallet", "authority"]) put(join(DEVNET, `${k}.json`), `K${k.replace("-", "")}`);
  const keys = join(DEVNET, "circuit-freeze-v1");
  const sums = [];
  for (const n of PROVING) {
    const rel = n.endsWith(".wasm") ? `${n.slice(0, -5)}_js/${n}` : n;
    put(join(keys, rel), `new ${n}`);
    sums.push(`${createHash("sha256").update(`new ${n}`).digest("hex")}  ${rel}`);
    put(join(REPO, "zk/build", rel), `old ${n}`);
    put(join(OPT, "zk-pilot/zk", n), `old ${n}`);
  }
  put(join(keys, "SHA256SUMS"), `${sums.join("\n")}\n`);
  put(join(OPT, "zk-pilot/private.html"), "OLD PAGE");
  put(join(OPT, "zk-pilot/assets/old.js"), "old");
  put(join(OPT, "backup-age.pub"), "age1stand-in\n");
  put(join(DEPLOY, "zk.env"), `ZK_PROGRAM_ID=${OLD}\nZK_RPC_URL=https://rpc.invalid\n`);
  put(join(DEPLOY, "zk-social.env"), `ZK_PROGRAM_ID=${OLD}\nZK_MARKETS=OldA:SOL,OldB:WIF\n`);
  for (const n of ["social", "web", "zk-keeper"]) put(join(STATE, `docker/images/ringside-${n}:local`), "deployed");
  for (const n of ["social", "caddy", "zk-keeper", "zk-faucet"]) put(join(STATE, `docker/containers/${n}`), `running deployed ${OLD}`);
}

/** Pastes one runbook line into a fresh interactive bash, as typed: history expansion on, no startup files. */
function paste(key, { fail = "" } = {}) {
  const line = key.startsWith("=") ? key.slice(1) : found[key][0];
  const server = !line.startsWith(". ~/") && !line.startsWith("mkdir -p ~");
  const home = server ? SERVER : LAPTOP;
  const r = spawnSync("bash", ["--noprofile", "--norc", "-i"], {
    cwd: home, encoding: "utf8", timeout: 60_000,
    input: `${line.replaceAll("/opt/ringside", OPT)}\necho "__rc=$?"\n`,
    env: { PATH: `${join(home, ".avm/bin")}:${BIN}:/usr/bin:/bin`, HOME: home, HISTFILE: "/dev/null", PS1: "", PS2: "", FAKE_STATE: STATE, FAKE_OPT: OPT, FAKE_SERVER_HOME: SERVER, FAKE_NODE: process.execPath, FAKE_FAIL: fail },
  });
  const text = `${r.stdout}${r.stderr}`;
  assert.doesNotMatch(text, /event not found|syntax error|unexpected call|command not found/, `step ${key}: ${text}`);
  return { ok: /__rc=0$/m.test(text), text, out: r.stdout };
}
const passes = (key, opts) => { const r = paste(key, opts); assert.ok(r.ok, `step ${key} should pass:\n${r.text}`); return r.out; };
/** A line that fails or refuses says STOP. */
const stops = (key, opts) => { const r = paste(key, opts); assert.ok(!r.ok, `step ${key} should stop:\n${r.text}`); assert.match(r.out, /STOP/, `step ${key}:\n${r.text}`); return r.out; };
const twice = (key) => { passes(key); return passes(key); };

const files = (dir) => (existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name).slice(dir.length + 1)).sort() : []);
const snapshot = (dir) => Object.fromEntries(files(dir).map((f) => [f, readFileSync(join(dir, f), "utf8")]));
/** The server folders that hold the whole old page, every proving file included. */
const oldCopies = () => readdirSync(OPT).filter((d) => d.startsWith("zk-pilot") && read(join(OPT, d, "private.html")) === "OLD PAGE" && PROVING.every((n) => read(join(OPT, d, "zk", n)) === `old ${n}`));
const env = (f) => read(join(DEPLOY, f));
const box = (n) => read(join(STATE, "docker/containers", n));
const programId = () => read(join(DEVNET, "new-program.json"));
const served = () => read(join(OPT, "zk-pilot/private.html"));
/** Everything on the droplet and in its Docker: what a refusal must leave as it was. */
const droplet = () => [Object.fromEntries(Object.entries(snapshot(OPT)).filter(([f]) => !f.includes(".git/"))), snapshot(join(STATE, "docker"))];
const refuses = (key, why) => { const before = droplet(); assert.match(stops(key), why, `step ${key}`); assert.deepEqual(droplet(), before, `step ${key} changed something while refusing`); };

test("every line of the founder steps is a step this test runs, one line each, with nothing to fill in", () => {
  for (const [k, hits] of Object.entries(found)) assert.equal(hits.length, 1, `step ${k}`);
  assert.equal(new Set(Object.values(found).map((h) => h[0])).size, lines.length, "a line in the runbook that no step here names");
  assert.equal(lines.length, Object.keys(STEPS).length);
  for (const l of lines) assert.ok(!l.includes("\n") && !/<[A-Za-z_0-9 ]+>/.test(l), l);
  for (const l of lines) assert.match(l, /STOP: [^"]*did not finish[^"]*"; false; \}$|STOP and ask|run this again later/, "every line says what to do when it fails");
});

// Whether a `!` is expanded differs between bash releases (5.3 leaves `!(` alone, 5.2 does not), so running the lines is not enough.
test("outside single quotes, a `!` in a line is only ever followed by a space or `=`, so no bash takes it for history expansion", () => {
  for (const l of lines) {
    let quote = "";
    for (let i = 0; i < l.length; i++) {
      const c = l[i];
      if (quote === "'") { if (c === "'") quote = ""; continue; }
      if (c === "\\") { i++; continue; }
      if (c === '"') quote = quote ? "" : '"';
      else if (c === "'" && !quote) quote = "'";
      else if (c === "!") assert.match(l[i + 1] ?? " ", /[ =]/, `${l.slice(Math.max(0, i - 30), i + 30)}`);
    }
  }
});

test("no runbook deletes the served pilot page: it is moved aside", () => {
  const devnet = readFileSync(new URL("../../docs/zk-devnet.md", import.meta.url), "utf8");
  for (const d of [doc, devnet]) assert.doesNotMatch(d, /rm -rf \/opt\/ringside\/zk-pilot/);
});

test("the founder steps run as written, twice each, and after stopping halfway", { timeout: 600_000 }, () => {
  setUp();
  // the shell the lines are pasted into expands `!` as a founder's terminal does
  assert.match(spawnSync("bash", ["--noprofile", "--norc", "-i"], { input: 'echo "!no-such-event"\n', encoding: "utf8", env: { PATH: "/usr/bin:/bin", HISTFILE: "/dev/null" } }).stderr, /event not found/);

  // ---- 0: the key is made once and never replaced
  const settingsFile = join(DEVNET, "cutover.env");
  assert.match(stops("0", { fail: "solana account" }), /devnet did not answer/);
  const id = programId();
  for (const [state, why] of [["closed", /new-program-closed-\$\(date \+%s\)\.json/], ["deployed", /deployed at this address before this restart/]]) {
    put(join(STATE, `program-${id}`), state);
    assert.match(stops("0"), why);
    assert.ok(!existsSync(settingsFile), "no settings are written for an address that is taken");
    rmSync(join(STATE, `program-${id}`));
  }
  passes("0");
  passes("0");
  assert.equal(programId(), id);
  assert.match(read(join(DEVNET, "cutover.env")), new RegExp(`^export ID=${id}$`, "m"));

  // ---- 1 and 2: the old program's check is expected to fail; nothing is lost by pasting again
  // from the state an earlier run of step 1 can leave: its branch and release commit, both behind main, and old-size launch curves
  git(REPO, "checkout", "-qB", "zk-restart", "origin/main~1");
  put(settingsFile, `${read(settingsFile)}export REL=${git(REPO, "rev-parse", "HEAD")}\n`);
  for (let i = 0; i < 2; i++) assert.match(stops("1"), /3 account\(s\) still need a proof[\s\S]*go on to step 2/);
  assert.equal(git(REPO, "rev-parse", "HEAD"), git(REPO, "rev-parse", "origin/main"));
  assert.ok(read(settingsFile).trimEnd().endsWith(`export REL=${git(REPO, "rev-parse", "origin/main")}`), "the last release line wins");
  twice("2");

  // ---- 3: the old proving files are copied and compared before anything overwrites zk/build
  const build = join(REPO, "zk/build"), before = snapshot(build);
  stops("3", { fail: `cp -a zk/build/.` });
  assert.deepEqual(snapshot(build), before, "nothing overwritten while the old files are not safely copied");
  stops("3", { fail: `cp -R ${join(DEVNET, "circuit-freeze-v1")}` });
  // the Solana version: an old one stops before the build, and so does avm's proxy switching it under a build
  const solana = join(STATE, "solana-version"), pinned = join(LAPTOP, ".avm/bin/anchor-0.31.1");
  put(solana, "2.1.0");
  assert.match(stops("3"), /Solana CLI 2\.1\.0 is active[^\n]*release\.anza\.xyz\/v4\.4\.1\/install/);
  put(solana, "4.4.1");
  renameSync(pinned, `${pinned}.away`);
  assert.match(stops("3"), /anchor switched the Solana CLI from 4\.4\.1 to 2\.1\.0[^\n]*v4\.4\.1\/install/);
  renameSync(`${pinned}.away`, pinned);
  put(solana, "4.4.1");
  twice("3");
  assert.equal(read(solana), "4.4.1", "the pinned anchor is run, not the proxy");
  assert.deepEqual(snapshot(join(DEVNET, "old-proving-files/zk-build")), before);
  assert.equal(git(REPO, "log", "-2", "--format=%s"), "devnet: new private program id\nrelease-1");
  assert.ok(read(join(REPO, "programs/ringside_zk_perps/src/lib.rs")).includes(`declare_id!("${id}");`));
  assert.ok(read(join(REPO, "Anchor.toml")).includes(`[programs.devnet]\nringside_zk_perps = "${id}"`));
  assert.ok(read(join(REPO, "Anchor.toml")).includes('[programs.localnet]\nringside_zk_perps = "Local1"'));
  // step 1 again keeps the commit with the new id
  stops("1");
  assert.equal(git(REPO, "log", "-1", "--format=%s"), "devnet: new private program id");

  twice("4");
  twice("5");
  const page = JSON.parse(read(join(STATE, "page-env.json")));
  assert.deepEqual([page.VITE_ZK_OLD_PAGE, page.VITE_ZK_PROGRAM_ID, page.VITE_ZK_AUTHORITY, page.VITE_ZK_HERMES_PROXY, page.VITE_ZK_PASSKEY_RP_ID], ["1", id, "Kauthority", "", ""]);
  twice("6");
  twice("7");
  twice("8");
  twice("9");
  twice("9r");
  assert.ok(!existsSync(join(STATE, "blocked")));
  stops("9r", { fail: "restore" });
  twice("9");

  // ---- 10: the old keeper moves to its own container, on the old program, however often the line is pasted
  stops("10", { fail: "compose --profile zk stop" });
  twice("10");
  assert.equal(box("zk-keeper-old"), `running deployed ${OLD}`);
  assert.match(box("zk-keeper"), /^stopped/);
  stops("10r", { fail: "up -d" });
  assert.ok(box("zk-keeper-old"), "the old keeper is not removed before its replacement runs");
  twice("10r");
  assert.equal(box("zk-keeper"), `running deployed ${OLD}`);
  assert.equal(box("zk-keeper-old"), null);
  twice("10");

  // ---- 11: a copy that stopped halfway is finished, never taken for complete
  const live = snapshot(join(OPT, "zk-pilot"));
  stops("11", { fail: "cp -a" });
  assert.ok(!existsSync(join(OPT, "zk-pilot-old.sha256")));
  stops("17");
  assert.deepEqual(snapshot(join(OPT, "zk-pilot")), live);
  twice("11");
  assert.deepEqual(snapshot(join(OPT, "zk-pilot-old")), live);

  // ---- 12: stops without the release commit, then builds the release
  const settings = read(join(OPT, "cutover.env"));
  put(join(OPT, "cutover.env"), settings.replace(/^export REL=.*\n/gm, ""));
  assert.match(stops("12"), /STOP: there is no release commit here\. Run steps 1 and 7 again/);
  put(join(OPT, "cutover.env"), settings);
  twice("12");
  assert.equal(read(join(STATE, "docker/images/ringside-zk-keeper:local")), "release-1");
  // step 10 stopped at `compose run`, then step 12, then step 10 again: the old keeper must still be the old image
  rmSync(join(STATE, "docker/containers/zk-keeper-old"));
  stops("10", { fail: "compose --profile zk run" });
  twice("12");
  passes("10");
  assert.equal(box("zk-keeper-old"), `running deployed ${OLD}`);
  twice("12");
  stops("12r", { fail: "tag ringside-social" });
  twice("12r");
  for (const n of ["social", "web", "zk-keeper"]) assert.equal(read(join(STATE, `docker/images/ringside-${n}:local`)), "deployed");
  twice("12");

  twice("13");
  twice("14");
  rmSync(join(OPT, "zk-pilot-old/zk/settle_final.zkey"));
  assert.match(stops("14"), /BAD settle_final\.zkey[\s\S]*5 of 6/);
  put(join(OPT, "zk-pilot-old/zk/settle_final.zkey"), "old settle_final.zkey");
  stops("14r", { fail: "up -d" });
  twice("14r");
  assert.match(box("caddy"), /^running deployed/);
  twice("12");
  passes("14");

  // ---- 14b: the wait is skipped only with every account Done and new opens blocked; nothing is marked on the droplet
  assert.match(stops("14b"), /do not skip the wait/);
  put(join(STATE, "drained"), "1");
  const atWait = droplet();
  assert.match(twice("14b"), /NOBODY HAS A POSITION TO MOVE/);
  rmSync(join(STATE, "blocked"));
  assert.match(stops("14b"), /NOT blocked[\s\S]*do not skip the wait/);
  put(join(STATE, "blocked"), "1");
  assert.deepEqual(droplet(), atWait);
  rmSync(join(STATE, "drained"));

  // ---- 15: gate, deploy, and a second paste that stops
  stops("15", { fail: "program deploy" });
  passes("15");
  assert.match(stops("15"), /already on this cluster/);
  // step 0 is still safe after the deploy, and notices a program closed since
  const kept = read(settingsFile);
  passes("0");
  assert.equal(programId(), id);
  put(join(STATE, `program-${id}`), "closed");
  assert.match(stops("0"), /is closed/);
  put(join(STATE, `program-${id}`), "deployed");
  put(settingsFile, kept);
  assert.equal(read(join(STATE, "deploys")), `${id}\n`);
  assert.match(stops("6"), /already on this cluster/);

  // ---- 16: minted once; a list cut off on the way to the server is never read
  stops("16a", { fail: "spl-token mint" });
  twice("16a");
  assert.equal(read(join(STATE, "mints")).trim().split("\n").length, 1);
  stops("16b", { fail: "scp" });
  assert.ok(!existsSync(join(OPT, "new-markets.env")));
  const untouched = () => [env("zk.env"), env("zk-social.env"), snapshot(join(OPT, "zk-pilot")), box("zk-keeper"), box("social")];
  let was = untouched();
  stops("17");
  assert.deepEqual(untouched(), was, "without the market list nothing is changed");
  put(join(OPT, "new-markets.env"), "");
  stops("17");
  assert.deepEqual(untouched(), was);
  twice("16b");

  // ---- 17 and 18: refused with a damaged copy; repaired by pasting again after each half
  put(join(OPT, "zk-pilot-old/zk/open_final.zkey"), "damaged");
  stops("17");
  stops("17r");
  assert.deepEqual(untouched(), was);
  put(join(OPT, "zk-pilot-old/zk/open_final.zkey"), "old open_final.zkey");
  stops("18");
  assert.equal(served(), "OLD PAGE", "the page is not copied over the old one before the switch");
  const keeperOld = box("zk-keeper-old"), image = (n) => join(STATE, `docker/images/ringside-${n}`);
  rmSync(join(STATE, "docker/containers/zk-keeper-old"));
  refuses("17", /zk-keeper-old, is not running/);
  put(join(STATE, "docker/containers/zk-keeper-old"), keeperOld.replace(/^running/, "stopped"));
  refuses("17", /zk-keeper-old, is not running/);
  put(join(STATE, "docker/containers/zk-keeper-old"), keeperOld);
  // the rollback of step 10 after step 12 leaves the old images on :local
  passes("10r");
  passes("10");
  refuses("17", /release images are not built/);
  passes("12");
  stops("17", { fail: "mv -t" });
  assert.ok(oldCopies().length >= 1);
  stops("17", { fail: "up -d" });
  twice("17");
  assert.match(env("zk.env"), new RegExp(`^ZK_PROGRAM_ID=${id}$`, "m"));
  assert.equal(env("zk-social.env"), `ZK_PROGRAM_ID=${id}\nZK_MARKETS=NewA:SOL,NewB:WIF\n`);
  assert.equal(served(), null);
  assert.equal(box("zk-keeper"), `running release-1 ${id}`);
  assert.equal(box("zk-keeper-old"), `running deployed ${OLD}`);
  assert.equal(box("caddy"), `running release-1 ${OLD}`, "the web server is not recreated");
  assert.match(stops("10"), /zk\.env does not name the old program/);
  twice("18");
  assert.equal(served(), `NEW PAGE ${id}`);
  for (const f of ["zk.env", "zk-social.env"]) put(join(DEPLOY, f), `${env(f)}ADDED_LATER=1\n`);
  passes("17");
  assert.equal(served(), `NEW PAGE ${id}`, "pasting step 17 again leaves the new page in place");
  for (const f of ["zk.env", "zk-social.env"]) assert.match(env(f), /^ADDED_LATER=1$/m, `${f} keeps what was added after the switch`);
  assert.match(env("zk.env"), new RegExp(`^ZK_PROGRAM_ID=${id}$`, "m"));
  // the earlier rollbacks are refused once the switch is made
  for (const k of ["10r", "12r", "14r"]) refuses(k, /the switch has been made\. Use the rollback of steps 17 and 18/);

  // ---- the rollback of 17 and 18, stopped halfway, then twice
  stops("17r", { fail: "cp -a" });
  assert.ok(oldCopies().includes("zk-pilot-old"));
  stops("17r", { fail: "up -d" });
  twice("17r");
  assert.equal(served(), "OLD PAGE");
  assert.deepEqual(snapshot(join(OPT, "zk-pilot")), live);
  assert.match(env("zk.env"), new RegExp(`^ZK_PROGRAM_ID=${OLD}$`, "m"));
  assert.equal(env("zk-social.env"), `ZK_PROGRAM_ID=${OLD}\nZK_MARKETS=OldA:SOL,OldB:WIF\n`);
  assert.equal(box("zk-keeper"), `running deployed ${OLD}`);
  assert.equal(box("zk-keeper-old"), null);
  twice("9r");
  // and forward again, in exactly the order the text gives
  const [, order] = /if you opened the old markets run step 9 first; then run steps ([0-9a-z, ]+ and [0-9a-z]+), in\s+that order/.exec(section);
  assert.deepEqual(order.split(/, | and /), ["10", "12", "17", "18"]);
  passes("9");
  for (const k of order.split(/, | and /)) passes(k);
  assert.equal(box("zk-keeper-old"), `running deployed ${OLD}`, "the old program still has its keeper");
  assert.equal(box("zk-keeper"), `running release-1 ${id}`);
  assert.equal(served(), `NEW PAGE ${id}`);

  // ---- 20 and 21: nothing is retired before step 20 says READY
  refuses("21", /step 20 has not said READY/);
  assert.match(stops("20"), /still need a proof[\s\S]*Do not run step 21/);
  refuses("21", /step 20 has not said READY/);
  put(join(STATE, "drained"), "1");
  twice("20");
  twice("9r");
  refuses("21", /step 20 has not said READY/);
  twice("9");
  passes("20");
  rmSync(join(STATE, "drained"));
  stops("20");
  refuses("21", /step 20 has not said READY/);
  put(join(STATE, "drained"), "1");
  passes("20");

  // ---- 21: retired by moving, so the old page still exists; then the new page loses its link
  stops("21", { fail: "mv -t" });
  twice("21");
  assert.equal(box("zk-keeper-old"), null);
  assert.deepEqual(files(join(OPT, "zk-pilot-old")), []);
  assert.ok(oldCopies().length >= 1, "a whole copy of the old page is still on the server");
  twice("21b");
  assert.equal(JSON.parse(read(join(STATE, "page-env.json"))).VITE_ZK_OLD_PAGE, "");
  twice("18");
  assert.equal(served(), `NEW PAGE ${id}`);
});
