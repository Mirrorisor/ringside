import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { calibrateCoin, runCalibrateCli, DEFAULT_GRID } from "../dist/paper/cli/zk-calibrate-cli.js";
import { pickCoins, runPickCli } from "../dist/paper/cli/zk-pick-coins-cli.js";
import { mergeParams, validateParams, paramsFileOverrides, MEMECOIN_PARAMS } from "../dist/zk/pilot-params.js";
import { circuitCap } from "../dist/paper/cli/zk-calibrate-cli.js";

const ds = JSON.parse(readFileSync(new URL("./fixtures/zk-calibrate.json", import.meta.url), "utf8"));
const [calm, gap] = ds.coins;
const opts = { windowMin: 60, stepMin: 10 };
const io = () => { const o = { out: [], err: [] }; o.io = { out: (s) => o.out.push(s), err: (s) => o.err.push(s) }; return o; };

test("calm path: 0% everywhere, suggestion is the most permissive candidate", () => {
  const r = calibrateCoin(calm, opts);
  assert.ok(r.rows.length > 0 && r.rows.every((x) => x.share === 0 && x.windows > 0));
  assert.equal(r.suggestion.maxLev, 3);
  assert.equal(r.suggestion.maintBps, 1000);
  assert.equal(r.suggestion.graceSlots, 150);
  assert.deepEqual(r.suggestion.rangeWidthsBps, DEFAULT_GRID.slice(0, 3));
});

test("a 60% gap inside the grace window is counted at every candidate; no suggestion", () => {
  const r = calibrateCoin(gap, opts);
  for (const x of r.rows) assert.ok(x.share > 0.005, `${x.maintBps}/${x.widthBps}/${x.graceSlots}: ${x.share}`);
  assert.equal(r.suggestion, null);
});

test("leverage per row is the circuit boundary, never more than 3", () => {
  for (const x of calibrateCoin(calm, opts).rows) {
    assert.equal(x.maxLev, Math.min(circuitCap(x.widthBps, "long", x.maintBps), circuitCap(x.widthBps, "short", x.maintBps)));
  }
});

test("cli: table, JSON line usable as --params-file, missing coin -> default tier", () => {
  const o = io();
  const code = runCalibrateCli(["--in", new URL("./fixtures/zk-calibrate.json", import.meta.url).pathname, "--mints", `${calm.mint},${gap.mint},NOPEmint`, "--window-min", "60", "--step-min", "10"], o.io);
  assert.equal(code, 0);
  const text = o.out.join("\n");
  assert.match(text, /no history, default tier/);
  const lines = o.out.flatMap((s) => s.split("\n")).filter((l) => l.startsWith("{"));
  assert.equal(lines.length, 3);
  const byMint = Object.fromEntries(lines.map((l) => JSON.parse(l)).map((j) => [j.mint, j]));
  assert.equal(byMint.NOPEmint.params, null);
  assert.equal(byMint[gap.mint].params, null);
  const p = byMint[calm.mint].params;
  assert.deepEqual(Object.keys(p).sort(), ["graceSlots", "maintBps", "maxLev", "rangeWidthsBps"]);
  validateParams(mergeParams(MEMECOIN_PARAMS, p));
  // the whole output line is also accepted as the params file, as is
  validateParams(mergeParams(MEMECOIN_PARAMS, paramsFileOverrides(byMint[calm.mint])));
  assert.throws(() => paramsFileOverrides(byMint[gap.mint]), /too volatile/);
  assert.match(byMint.NOPEmint.reason, /no history/);
});

test("a fractional circuit cap is floored to a whole maxLev >= 1; below 1x there is no suggestion", () => {
  const frac = calibrateCoin(calm, { ...opts, grid: [3000, 4000, 5000] });
  const c = Math.min(circuitCap(3000, "long", 1000), circuitCap(3000, "short", 1000));
  assert.ok(!Number.isInteger(c) && c > 2 && c < 3, `fractional circuit cap ${c}`);
  assert.equal(frac.suggestion.maxLev, 2); // floored
  assert.ok(Number.isInteger(frac.suggestion.maxLev));
  validateParams(mergeParams(MEMECOIN_PARAMS, frac.suggestion));
  const none = calibrateCoin(calm, { ...opts, grid: [9000, 9500, 9800] });
  assert.equal(none.suggestion, null);
});

test("cli: bad flag exits 1", () => {
  const o = io();
  assert.equal(runCalibrateCli(["--nope", "1"], o.io), 1);
});

const row = (mint, o = {}) => ({ mint, symbol: mint.toUpperCase(), liquidityUsd: 1e5, volume24hUsd: 1e6, quoteAgeMs: 1000, ...o });
test("pickCoins: excludes Hyperliquid and rows without volume/liquidity, ranks by volume x liquidity", () => {
  const rows = [row("a", { volume24hUsd: 1e6, liquidityUsd: 1e5 }), row("b", { volume24hUsd: 5e6, liquidityUsd: 1e5 }), row("hl", { hyperliquid: true, volume24hUsd: 9e9 }),
    row("c", { liquidityUsd: null }), row("d", { volume24hUsd: 0 }), row("e", { volume24hUsd: 2e6, liquidityUsd: 4e5 })];
  assert.deepEqual(pickCoins(rows, 10).map((r) => r.mint), ["e", "b", "a"]);
  assert.deepEqual(pickCoins(rows, 1).map((r) => r.mint), ["e"]);
});

test("pick cli prints a table and fails cleanly when the service is down", async () => {
  const o = io();
  const body = { markets: [row("a"), row("hl", { hyperliquid: true })] };
  assert.equal(await runPickCli(["--top", "5"], o.io, async () => ({ ok: true, status: 200, json: async () => body })), 0);
  assert.match(o.out.join("\n"), /A\b/);
  assert.doesNotMatch(o.out.join("\n"), /\bhl\b/i);
  const o2 = io();
  assert.equal(await runPickCli([], o2.io, async () => { throw new Error("down"); }), 1);
});
