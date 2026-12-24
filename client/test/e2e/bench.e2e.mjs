// The proving bench page (app/bench.html) in headless Chromium, built as it ships (VITE_ZK_BENCH=1): it runs the whole bench in the
// page's proving worker and must talk to nothing but its own origin. Needs the proving files (npm run zk:artifacts) and skips without
// them. Run: npm run test:e2e:tools.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { launch } from "./browser.mjs";

const CLIENT = fileURLToPath(new URL("../..", import.meta.url));
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".wasm": "application/wasm" };
const skip = !["open", "refresh", "settle"].every((c) => existsSync(join(CLIENT, "app/public/zk", `${c}_final.zkey`))) && "no proving files in app/public/zk";
let out, server, port, browser;

before(async () => {
  if (skip) return;
  out = mkdtempSync(join(tmpdir(), "ringside-e2e-bench-"));
  execFileSync(process.execPath, [join(CLIENT, "node_modules/vite/bin/vite.js"), "build", "--outDir", out, "--emptyOutDir"], {
    cwd: CLIENT, env: { ...process.env, VITE_ZK_BENCH: "1" }, stdio: "pipe",
  });
  server = http.createServer((req, res) => {
    const file = normalize(join(out, decodeURIComponent(new URL(req.url, "http://x").pathname)));
    if (!file.startsWith(out + sep) || !existsSync(file) || !statSync(file).isFile()) { res.writeHead(404).end(); return; }
    res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
    res.end(readFileSync(file));
  });
  port = await new Promise((ok) => server.listen(0, "127.0.0.1", () => ok(server.address().port)));
  browser = await launch();
});
after(async () => { await browser?.close(); server?.close(); if (out) rmSync(out, { recursive: true, force: true }); });

test("the bench page proves every circuit in the worker and reports it", { skip, timeout: 240_000 }, async () => {
  const page = await browser.newPage();
  const errors = [], external = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") errors.push(m.text()); });
  page.on("request", (r) => { const u = new URL(r.url()); if (u.protocol.startsWith("http") && u.host !== `127.0.0.1:${port}`) external.push(r.url()); });
  await page.goto(`http://127.0.0.1:${port}/bench.html?runs=3&label=e2e&ladder=20&class=budget`);
  await page.getByRole("button", { name: "Run the bench" }).click();
  await page.getByText("Done.").or(page.getByText("The bench stopped")).waitFor({ timeout: 200_000 });
  assert.equal(await page.getByText("The bench stopped").count(), 0, await page.locator("main").innerText());
  const rows = await page.locator("tbody tr").allInnerTexts();
  assert.deepEqual(rows.map((r) => r.split("\t")[0]), ["open", "refresh", "settle"]);
  const report = JSON.parse(await page.locator("pre").nth(1).innerText());
  assert.equal(report.device.runtime, "browser");
  assert.equal(report.device.label, "e2e");
  assert.equal(report.device.provedOn, "worker");
  for (const c of report.circuits) {
    assert.equal(c.verified, true, c.circuit);
    assert.equal(c.warmMs.length, 3, c.circuit);
    assert.ok(c.coldMs > 0 && c.warmMedianMs > 0 && c.loadMs > 0 && c.zkeyBytes > 0, c.circuit);
  }
  assert.equal(report.ladder.count, 20);
  assert.ok(report.ladder.totalMs > 0 && report.ladder.medianMs > 0);
  const checks = await page.locator("li").allInnerTexts();
  assert.equal(checks.length, 4, "one target line per circuit, plus the ladder");
  assert.ok(checks.every((l) => /(meets|misses) it$/.test(l)), checks.join("\n"));
  console.info(await page.locator("pre").first().innerText());
  assert.deepEqual(errors, [], "console errors (a CSP violation shows here)");
  assert.deepEqual(external, [], "the page talks to nothing but its own origin");
});
