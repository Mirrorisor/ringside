import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertTransactionsAllowed, paperOnly } from "../dist/modes.js";

test("paper-only mode resolution: off unless explicitly on", () => {
  assert.equal(paperOnly(undefined), false);
  assert.equal(paperOnly(""), false);
  assert.equal(paperOnly("0"), false);
  assert.equal(paperOnly("maybe"), false);
  for (const v of ["1", "true", "YES", " on "]) assert.equal(paperOnly(v), true, v);
});

test("transaction guard throws in paper-only mode and is silent otherwise", () => {
  assert.throws(() => assertTransactionsAllowed(true, "signing a transaction"), /Paper trading only: signing a transaction is disabled/);
  assert.throws(() => assertTransactionsAllowed(true), /Paper trading only/);
  assert.doesNotThrow(() => assertTransactionsAllowed(false, "signing a transaction"));
});

const src = (p) => readFileSync(new URL(p, import.meta.url), "utf8");

test("paper-only entry never imports transaction code", () => {
  const entry = src("../app/paperonly.ts");
  for (const bad of ["@solana/web3.js", "@coral-xyz/anchor", "@solana/spl-token", "target/idl", "new Connection", "sendRawTransaction", "sponsorSend", "/relayer"])
    assert.ok(!entry.includes(bad), `paperonly.ts must not reference ${bad}`);
  assert.match(entry, /guardTx\("signing a transaction"\)/);
});

test("every transaction path in the app is guarded", () => {
  const api = src("../app/social/api.ts");
  assert.match(api, /sponsorSend[^]*?guardTx\(/);
  assert.match(api, /build: async[^]*?guardTx\(/);
  assert.match(api, /sent: [^]*?guardTx\(/);
  const main = src("../app/main.ts");
  assert.match(main, /async signTransaction<[^]*?guardTx\(/);
  // Every relayed transaction (orders, ADL-payout claims) goes through relay(), which guards before signing.
  assert.match(main, /async function relay\([^]*?guardTx\([^]*?partialSign\(trader\)/);
  assert.match(main, /sponsoredOrder[^]*?await relay\(/);
  assert.match(main, /sponsoredClaim[^]*?await relay\(/);
});

// The devnet private-positions pilot (app/private.html + src/zk) must not exist in a paper-only build: no entry, no zk code, no proving files.
test("paper-only build output contains no zk pilot code", { timeout: 300_000 }, () => {
  const out = mkdtempSync(join(tmpdir(), "ringside-paperonly-"));
  try {
    execFileSync(process.execPath, [fileURLToPath(new URL("../node_modules/vite/bin/vite.js", import.meta.url)), "build", "--outDir", out, "--emptyOutDir"], {
      cwd: fileURLToPath(new URL("..", import.meta.url)), env: { ...process.env, VITE_PAPER_ONLY: "1" }, stdio: "pipe",
    });
    const files = [];
    const walk = (d) => { for (const f of readdirSync(d)) { const p = join(d, f); statSync(p).isDirectory() ? walk(p) : files.push(p); } };
    walk(out);
    assert.ok(files.some((f) => f.endsWith("index.html")), "the paper-only build produced its page");
    assert.ok(!existsSync(join(out, "private.html")), "private.html is not an entry of a paper-only build");
    assert.ok(!existsSync(join(out, "zk")), "no proving files (wasm / zkey) in a paper-only build");
    const markers = ["Ringside private positions v1", "ringside-zk-master", "ringside-zk-memo", "groth16", "zkmarket", "ringside_zk_perps", "Private positions", "Ringside reveal v1", "Make this position public"];
    for (const f of files.filter((x) => /\.(js|html|css|json|wasm|zkey)$/.test(x))) {
      const text = readFileSync(f, "latin1");
      for (const m of markers) assert.ok(!text.includes(m), `${f.slice(out.length)} must not contain "${m}"`);
    }
  } finally { rmSync(out, { recursive: true, force: true }); }
});

// The pilot entry is opt-in: VITE_ZK_PILOT=1 adds private.html (and keeps the proving files); without it the build never contains them.
function viteBuild(env) {
  const out = mkdtempSync(join(tmpdir(), "ringside-pilotgate-"));
  const e = { ...process.env, VITE_PAPER_ONLY: "", VITE_ZK_PILOT: "", ...env };
  execFileSync(process.execPath, [fileURLToPath(new URL("../node_modules/vite/bin/vite.js", import.meta.url)), "build", "--outDir", out, "--emptyOutDir"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)), env: e, stdio: "pipe",
  });
  return out;
}
test("pilot gate: private.html is built only with VITE_ZK_PILOT=1 (also on top of the paper-only build)", { timeout: 600_000 }, () => {
  // a pilot page without its six proving files could never prove, so it is not built unless asked for (CI has no keys)
  const proving = fileURLToPath(new URL("../app/public/zk", import.meta.url));
  if (!existsSync(join(proving, "open_final.zkey"))) assert.throws(() => viteBuild({ VITE_ZK_PILOT: "1" }), (e) => /six proving files/.test(`${e.stdout}${e.stderr}`));
  const on = viteBuild({ VITE_PAPER_ONLY: "1", VITE_ZK_PILOT: "1", VITE_ZK_ALLOW_NO_PROVING: "1" });
  const off = viteBuild({});
  try {
    assert.ok(existsSync(join(on, "private.html")), "private.html is built with VITE_ZK_PILOT=1");
    assert.ok(existsSync(join(on, "index.html")), "the paper app is still built beside it");
    assert.ok(!existsSync(join(off, "private.html")), "no private.html without VITE_ZK_PILOT");
    assert.ok(!existsSync(join(off, "zk")), "no proving files without VITE_ZK_PILOT");
  } finally { rmSync(on, { recursive: true, force: true }); rmSync(off, { recursive: true, force: true }); }
});

// Six files are not enough: they must be the proving files of the committed verifying keys. Runs only where app/public/zk does not exist yet,
// so it never touches a developer's own files.
const provingDir = fileURLToPath(new URL("../app/public/zk", import.meta.url));
test("pilot gate: proving files that do not match zk/spec/vkeys stop the build, also with VITE_ZK_ALLOW_NO_PROVING", { timeout: 600_000, skip: existsSync(provingDir) && "app/public/zk exists" }, () => {
  mkdirSync(provingDir, { recursive: true });
  try {
    for (const c of ["open", "refresh", "settle"]) { writeFileSync(join(provingDir, `${c}.wasm`), "junk"); writeFileSync(join(provingDir, `${c}_final.zkey`), "junk"); }
    for (const env of [{ VITE_ZK_PILOT: "1" }, { VITE_ZK_PILOT: "1", VITE_ZK_ALLOW_NO_PROVING: "1" }]) {
      assert.throws(() => viteBuild(env), (e) => /open_final\.zkey is not a proving key/.test(`${e.stdout}${e.stderr}`));
    }
  } finally { rmSync(provingDir, { recursive: true, force: true }); }
});

test("the same markers do exist in the zk sources (the check above is not vacuous)", () => {
  assert.ok(src("../src/zk/keys.ts").includes("Ringside private positions v1"));
  assert.ok(src("../src/zk/keys.ts").includes("ringside-zk-master"));
  assert.ok(src("../vite.config.ts").includes("private.html"));
  assert.ok(src("../src/zk/revealmsg.ts").includes("Ringside reveal v1"));
  assert.ok(src("../app/private/view.ts").includes("Make this position public"));
});
