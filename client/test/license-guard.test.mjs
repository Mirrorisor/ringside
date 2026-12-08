// Unit tests for scripts/check-no-gpl.mjs: the guard must detect what it claims to, on synthetic fixtures (no build needed).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkLockfile, checkPackageJson, classifyLicense, scanBundleDir } from "../scripts/check-no-gpl.mjs";

test("licence classification: SPDX expressions", () => {
  for (const [l, v] of [["MIT", "ok"], ["GPL-3.0-only", "GPL"], ["AGPL-3.0", "GPL"], ["GPL-2.0-or-later", "GPL"], ["LGPL-3.0-only", "LGPL"], ["(MIT OR GPL-3.0)", "ok"],
    ["(GPL-3.0 OR LGPL-3.0)", "LGPL"], ["MIT AND GPL-3.0", "GPL"], ["Apache-2.0", "ok"], [undefined, "unknown"]]) assert.equal(classifyLicense(l), v, String(l));
});
test("package.json: a denied package in dependencies fails; in devDependencies passes", () => {
  assert.equal(checkPackageJson({ dependencies: { "@arcium-hq/client": "0.16.0" } }).length, 1);
  assert.equal(checkPackageJson({ devDependencies: { "@arcium-hq/client": "0.16.0" }, dependencies: { x: "1" } }).length, 0);
});
test("lockfile: GPL or a non-dev denied package in the production tree fails; dev-only GPL passes", () => {
  const lock = (e) => ({ packages: { "": {}, ...e } });
  assert.equal(checkLockfile(lock({ "node_modules/@arcium-hq/client": { version: "1", license: "GPL-3.0-only", dev: true } })).bad.length, 0);
  assert.equal(checkLockfile(lock({ "node_modules/@arcium-hq/client": { version: "1", license: "GPL-3.0-only" } })).bad.length, 2);
  assert.equal(checkLockfile(lock({ "node_modules/a/node_modules/gplthing": { version: "1", license: "GPL-3.0" } })).bad.length, 1);
  const r = checkLockfile(lock({ "node_modules/l": { version: "1", license: "LGPL-3.0-only" }, "node_modules/m": { version: "1", license: "MIT" } }));
  assert.deepEqual([r.bad.length, r.warn.length], [0, 1]);
});
test("bundle scan: marker, source-map package, private chunk; clean output passes", () => {
  const root = mkdtempSync(join(tmpdir(), "lg-")), out = join(root, "out");
  try {
    mkdirSync(join(out, "assets"), { recursive: true });
    mkdirSync(join(root, "node_modules/evilgpl"), { recursive: true });
    writeFileSync(join(root, "node_modules/evilgpl/package.json"), JSON.stringify({ name: "evilgpl", license: "GPL-3.0-only" }));
    writeFileSync(join(out, "index.html"), "<html></html>");
    writeFileSync(join(out, "assets/app.js"), "console.log(1)");
    assert.deepEqual(scanBundleDir(out, root).bad, []);
    writeFileSync(join(out, "assets/app.map"), JSON.stringify({ sources: ["../../node_modules/evilgpl/index.js", "../../node_modules/@scope/ok/x.js"] }));
    assert.equal(scanBundleDir(out, root).bad.length, 1);
    rmSync(join(out, "assets/app.map"));
    writeFileSync(join(out, "assets/app.js"), 'throw new Error("sharedSecret must be of length 32")');
    assert.equal(scanBundleDir(out, root).bad.length, 1);
    writeFileSync(join(out, "assets/app.js"), "1");
    writeFileSync(join(out, "assets/arcium-abc.js"), "1");
    assert.equal(scanBundleDir(out, root).bad.length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
