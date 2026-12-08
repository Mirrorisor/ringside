#!/usr/bin/env node
// CI guard: no GPL-family package may be in the SHIPPED bundles or the production dependency tree.
//   node scripts/check-no-gpl.mjs            run all checks (builds the paper-only and default bundles into temp dirs)
//   node scripts/check-no-gpl.mjs --no-build only the dependency checks
// Checks:
//   1. package.json: no denied package (@arcium-hq/client is GPL-3.0-only) in "dependencies" / "optionalDependencies".
//   2. package-lock.json: every entry that is not dev-only has a licence that is not GPL/AGPL (an SPDX "A OR B" passes if any
//      alternative is non-GPL). The denied packages must be marked "dev": true.
//   3. Build the shipped bundles (VITE_PAPER_ONLY=1, and default; never VITE_PRIVATE_MARKET) with source maps, then fail if
//      - any output file contains a marker of a denied package (error strings survive minification), or
//      - any source map lists a node_modules package that is denied or has a GPL/AGPL licence, or
//      - the output contains the private-market page or chunks (private.html, arcium-*, private-*).
// LGPL is reported as a warning (weak copyleft, needs a human look), never silently ignored.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CLIENT = fileURLToPath(new URL("..", import.meta.url));
export const DENY_PACKAGES = ["@arcium-hq/client"];
/** Strings found only in a denied package's code. */
export const DENY_MARKERS = ["sharedSecret must be of length 32", "ciphertext must be of length 32", "nonce must be of length 16", "@arcium-hq/client"];

/** "GPL" if the SPDX-ish expression forces a GPL/AGPL licence, "LGPL" if weak copyleft, else "ok". */
export function classifyLicense(expr) {
  if (!expr || typeof expr !== "string") return "unknown";
  const gpl = (t) => /(^|[^A-Za-z])(A?GPL)/i.test(t) && !/(^|[^A-Za-z])LGPL/i.test(t);
  const lgpl = (t) => /LGPL/i.test(t);
  const alt = expr.replace(/[()]/g, "").split(/\s+OR\s+/i);               // any non-copyleft alternative lets you choose it
  const verdicts = alt.map((a) => (a.split(/\s+AND\s+/i).some(gpl) ? "GPL" : a.split(/\s+AND\s+/i).some(lgpl) ? "LGPL" : "ok"));
  return verdicts.includes("ok") ? "ok" : verdicts.includes("LGPL") ? "LGPL" : "GPL";
}
const nameOf = (lockKey) => lockKey.slice(lockKey.lastIndexOf("node_modules/") + "node_modules/".length);

export function checkPackageJson(pkg) {
  const bad = [];
  for (const field of ["dependencies", "optionalDependencies"]) for (const n of Object.keys(pkg[field] ?? {})) if (DENY_PACKAGES.includes(n)) bad.push(`package.json ${field} lists ${n}: it must be a devDependency`);
  return bad;
}
export function checkLockfile(lock) {
  const bad = [], warn = [];
  for (const [key, e] of Object.entries(lock.packages ?? {})) {
    if (!key) continue;
    const name = nameOf(key);
    if (DENY_PACKAGES.includes(name) && !e.dev) bad.push(`package-lock.json: ${name} is in the production dependency tree (not dev-only)`);
    if (e.dev) continue;
    const v = classifyLicense(e.license);
    if (v === "GPL") bad.push(`production dependency ${name}@${e.version} is ${e.license}`);
    else if (v === "LGPL") warn.push(`production dependency ${name}@${e.version} is ${e.license} (weak copyleft: review)`);
    else if (v === "unknown") warn.push(`production dependency ${name}@${e.version} declares no licence`);
  }
  return { bad, warn };
}

const walk = (d) => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : [p]; });
function installedLicense(pkgName, root) {
  try { const j = JSON.parse(readFileSync(join(root, "node_modules", pkgName, "package.json"), "utf8")); return j.license ?? (Array.isArray(j.licenses) ? j.licenses.map((l) => l.type).join(" OR ") : undefined); } catch { return undefined; }
}
/** Scan one built output dir. `root` is where node_modules/ lives (to read licences of the packages the source maps name). */
export function scanBundleDir(out, root = CLIENT) {
  const bad = [], seen = new Set();
  for (const f of walk(out)) {
    const rel = f.slice(out.length + 1);
    if (/(^|\/)(private\.html|arcium-[^/]*|private-[^/]*)$/.test(rel)) bad.push(`${rel}: private-market output in a shipped bundle`);
    if (!/\.(js|mjs|cjs|html|css|map|json)$/.test(f)) continue;
    const text = readFileSync(f, "utf8");
    for (const m of DENY_MARKERS) if (text.includes(m)) bad.push(`${rel}: contains "${m}" (code or reference from a denied GPL package)`);
    if (f.endsWith(".map")) {
      let map; try { map = JSON.parse(text); } catch { continue; }
      for (const s of map.sources ?? []) {
        const i = s.lastIndexOf("node_modules/"); if (i < 0) continue;
        const parts = s.slice(i + 13).split("/"), name = parts[0].startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0];
        if (seen.has(name)) continue; seen.add(name);
        if (DENY_PACKAGES.includes(name)) bad.push(`${rel}: bundles denied package ${name}`);
        const lic = installedLicense(name, root);
        if (classifyLicense(lic) === "GPL") bad.push(`${rel}: bundles ${name} (${lic})`);
      }
    }
  }
  return { bad, packages: [...seen].sort() };
}

function build(env) {
  const out = mkdtempSync(join(tmpdir(), "ringside-licence-"));
  execFileSync(process.execPath, [join(CLIENT, "node_modules/vite/bin/vite.js"), "build", "--sourcemap", "--outDir", out, "--emptyOutDir"],
    { cwd: CLIENT, env: { ...process.env, VITE_PRIVATE_MARKET: "", VITE_PAPER_ONLY: "", ...env }, stdio: "pipe" });
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const problems = [], warnings = [];
  problems.push(...checkPackageJson(JSON.parse(readFileSync(join(CLIENT, "package.json"), "utf8"))));
  const lock = checkLockfile(JSON.parse(readFileSync(join(CLIENT, "package-lock.json"), "utf8")));
  problems.push(...lock.bad); warnings.push(...lock.warn);
  if (!process.argv.includes("--no-build")) {
    for (const [name, env] of [["paper-only", { VITE_PAPER_ONLY: "1" }], ["default", {}]]) {
      const out = build(env);
      try {
        const r = scanBundleDir(out);
        console.log(`${name} bundle: ${r.packages.length} npm packages in source maps, ${r.bad.length} problems`);
        problems.push(...r.bad.map((b) => `[${name}] ${b}`));
      } finally { rmSync(out, { recursive: true, force: true }); }
    }
  }
  for (const w of warnings) console.warn(`warning: ${w}`);
  if (problems.length) { console.error(`\nGPL guard FAILED:\n${problems.map((p) => `  - ${p}`).join("\n")}\n`); process.exit(1); }
  console.log("GPL guard OK: no GPL-family package in the production dependency tree or the shipped bundles.");
}
