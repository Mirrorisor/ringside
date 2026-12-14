// The proving bench page (app/bench.html) in headless Chromium: runs the whole bench against the dev server and checks the report.
// Run: npm run test:bench-page   (needs the circuit files copied in: cd zk && npm run build:circuits, then npm run zk:artifacts here).
// CI runs it in the zk-bench workflow, which builds the circuits first.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { launch } from "./browser.mjs";

const CLIENT = fileURLToPath(new URL("../..", import.meta.url));
const PORT = Number(process.env.BENCH_PORT ?? 5199);
let server, browser;

before(async () => {
  for (const c of ["open", "refresh", "settle"]) {
    for (const f of [`${c}.wasm`, `${c}_final.zkey`]) assert.ok(existsSync(join(CLIENT, "app/public/zk", f)), `app/public/zk/${f} is missing: build the circuits and run npm run zk:artifacts`);
  }
  server = spawn(process.execPath, [join(CLIENT, "node_modules/vite/bin/vite.js"), "--port", String(PORT), "--strictPort", "--host", "127.0.0.1"], { cwd: CLIENT, stdio: ["ignore", "pipe", "pipe"] });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("vite did not start")), 60_000);
    server.stdout.on("data", (d) => { if (String(d).includes(`${PORT}`)) { clearTimeout(timer); resolve(); } });
    server.on("exit", (code) => reject(new Error(`vite exited with ${code}`)));
  });
  browser = await launch();
});
after(async () => { await browser?.close(); server?.kill(); });

for (const threads of ["many", "one"]) {
  test(`bench page runs every circuit and reports it (${threads} prover thread${threads === "one" ? "" : "s"})`, async () => {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
    const ladder = threads === "one" ? 0 : 20;
    await page.goto(`http://127.0.0.1:${PORT}/bench.html?runs=3&label=CI&ladder=${ladder}&class=${threads === "one" ? "budget" : "mid"}${threads === "one" ? "&threads=1" : ""}`);
    await page.getByRole("button", { name: "Run the bench" }).click();
    await page.getByText("Done.").waitFor({ timeout: 180_000 });
    const rows = await page.locator("tbody tr").allInnerTexts();
    assert.deepEqual(rows.map((r) => r.split("\t")[0]), ["open", "refresh", "settle"]);
    const report = JSON.parse(await page.locator("pre").nth(1).innerText());
    assert.equal(report.version, 1);
    assert.equal(report.device.runtime, "browser");
    assert.equal(report.device.label, "CI");
    assert.equal(report.device.singleThread, threads === "one");
    for (const c of report.circuits) {
      assert.equal(c.verified, true, c.circuit);
      assert.equal(c.warm.length, 3, c.circuit);
      assert.ok(c.cold.totalMs > 0 && c.warmMedian.totalMs > 0 && c.downloadMs > 0, c.circuit);
      assert.ok(c.wasmBytes > 0 && c.zkeyBytes > 0, c.circuit);
    }
    if (ladder) {
      assert.equal(report.ladder.count, ladder);
      assert.ok(report.ladder.totalMs > 0 && report.ladder.medianMs > 0);
    } else assert.equal(report.ladder, undefined);
    const checks = await page.locator("li").allInnerTexts();
    assert.equal(checks.length, ladder ? 4 : 3, "one target line per circuit, plus the ladder");
    assert.ok(checks.every((l) => /(meets|misses) it$/.test(l)), checks.join("\n"));
    console.info(`bench page (${threads}):\n${await page.locator("pre").first().innerText()}`);
    assert.deepEqual(errors, [], "console errors");
    await page.close();
  });
}
