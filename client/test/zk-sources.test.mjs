import test from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSources, maxDeviationBps, usdToMarkQ64, paperUsd, fetchPaperMarkets, hlMids, PAPER_FRESH_MS } from "../dist/zk/sources.js";
import { usdToMarkQ64 as fromKeeper } from "../dist/zk/keeper.js";

const Q = 2 ** 64;
const mint = Keypair.generate().publicKey.toBase58();

test("parseSources: the exact env example", () => {
  const m = parseSources(`1:hl:SOL,2:hl:BTC,3:hl:ETH,4:paper:${mint}`);
  assert.deepEqual([...m.keys()], [1, 2, 3, 4]);
  assert.deepEqual(m.get(1), { kind: "hl", coin: "SOL" });
  assert.deepEqual(m.get(3), { kind: "hl", coin: "ETH" });
  assert.deepEqual(m.get(4), { kind: "paper", mint });
  assert.deepEqual(parseSources(` 1:hl:SOL , 4:paper:${mint} `).size, 2);
});

test("parseSources: malformed entries throw", () => {
  const bad = ["", "   ", ",", "1:hl:SOL,", "1:hl", "1:hl:", "x:hl:SOL", "0x1:hl:SOL", "-1:hl:SOL", "1.5:hl:SOL", "4294967296:hl:SOL",
    "1:cex:SOL", "1:hl:SO L", "1:hl:SOL:x", "1:hl:SOL,1:hl:BTC", "1:paper:notamint", "1:paper:", `1:paper:${mint}:x`, "1:hl:../x"];
  for (const b of bad) assert.throws(() => parseSources(b), /ZK_MARKET_SOURCES|source/i, b);
  assert.throws(() => parseSources(undefined), /ZK_MARKET_SOURCES/);
});

test("usdToMarkQ64 is shared with the keeper and refuses 0 / NaN / negative / infinite", () => {
  assert.equal(usdToMarkQ64, fromKeeper);
  assert.equal(usdToMarkQ64(150), 150n << 64n);
  for (const b of [0, NaN, -1, Infinity, -Infinity]) assert.throws(() => usdToMarkQ64(b), /price/);
});

const rowFor = (usd, sol, decimals, quoteAgeMs = 1000) => ({
  markQ64: BigInt(Math.round((usd / sol) * 1e9 / 10 ** decimals * Q)).toString(), decimals, quoteAgeMs,
});

test("paperUsd: BONK-like 1.2e-5 USD at SOL 150, 5 decimals, within 1e-9 relative", () => {
  const u = paperUsd(rowFor(1.2e-5, 150, 5), 150);
  assert.ok(Math.abs(u - 1.2e-5) / 1.2e-5 < 1e-9, String(u));
  const q = usdToMarkQ64(u);
  assert.ok(q > 0n);
});

test("paperUsd: tiny prices and extreme decimals stay finite and positive", () => {
  for (const d of [0, 6, 9, 18]) {
    const u = paperUsd(rowFor(1e-8, 150, d), 150);
    assert.ok(u !== null && u > 0 && Number.isFinite(u));
    // the row's own integer quantisation bounds the error: one Q64 unit of markQ64 (relevant at 18 decimals, where markQ64 is ~12)
    const q = Number(BigInt(rowFor(1e-8, 150, d).markQ64));
    assert.ok(Math.abs(u - 1e-8) / 1e-8 <= 1 / q + 1e-9, `${d}: ${u}`);
  }
});

test("paperUsd: stale (>= 30000 ms) or unusable -> null", () => {
  assert.equal(PAPER_FRESH_MS, 30_000);
  assert.equal(paperUsd(rowFor(1, 150, 6, 30_000), 150), null);
  assert.equal(paperUsd(rowFor(1, 150, 6, 29_999), 150) !== null, true);
  assert.equal(paperUsd(rowFor(1, 150, 6, NaN), 150), null);
  assert.equal(paperUsd(rowFor(1, 150, 6, -1), 150), null);
  assert.equal(paperUsd({ ...rowFor(1, 150, 6), markQ64: "0" }, 150), null);
  assert.equal(paperUsd({ ...rowFor(1, 150, 6), markQ64: "abc" }, 150), null);
  assert.equal(paperUsd({ ...rowFor(1, 150, 6), markQ64: null }, 150), null);
  for (const s of [0, NaN, -1, Infinity]) assert.equal(paperUsd(rowFor(1, 150, 6), s), null);
  assert.equal(paperUsd({ ...rowFor(1, 150, 6), decimals: -1 }, 150), null);
  assert.equal(paperUsd({ ...rowFor(1, 150, 6), decimals: 1.5 }, 150), null);
});

test("paperUsd: tradable is irrelevant", () => {
  assert.notEqual(paperUsd({ ...rowFor(1, 150, 6), tradable: false }, 150), null);
});

test("fetchPaperMarkets: maps mint -> row, defaults decimals to 6, skips junk, throws on a down service", async () => {
  const seen = [];
  const f = async (url) => {
    seen.push(String(url));
    return new Response(JSON.stringify({ paper: true, total: 3, markets: [
      { mint, markQ64: "123", decimals: 5, quoteAgeMs: 10, tradable: false },
      { mint: "other", markQ64: "9", quoteAgeMs: 5 },
      { symbol: "nomint" }, null,
    ] }), { status: 200 });
  };
  const m = await fetchPaperMarkets("http://paper:8080/", f);
  assert.match(seen[0], /^http:\/\/paper:8080\/paper\/markets\?limit=500$/);
  assert.equal(m.get(mint).decimals, 5);
  assert.equal(m.get("other").decimals, 6);
  assert.equal(m.size, 2);
  await assert.rejects(fetchPaperMarkets("http://x", async () => new Response("no", { status: 503 })), /503/);
  await assert.rejects(fetchPaperMarkets("http://x", async () => { throw new Error("down"); }), /down/);
  await assert.rejects(fetchPaperMarkets("http://x", async () => new Response("{}", { status: 200 })), /markets/);
});

test("hlMids: SOL, BTC, ETH from one request, mid preferred, mark fallback", async () => {
  const ctx = (px, mid) => ({ markPx: px, midPx: mid, openInterest: "1", dayNtlVlm: "1" });
  const u = (name) => ({ name, szDecimals: 2, maxLeverage: 20 });
  let calls = 0;
  const fetchJson = async () => { calls++; return [{ universe: [u("BTC"), u("ETH"), u("SOL"), u("DOGE")] }, [ctx("65000", "65001.5"), ctx("3000", null), ctx("150", "150.25"), ctx("0.1", "0.1")]]; };
  const m = await hlMids(fetchJson);
  assert.equal(calls, 1);
  assert.deepEqual([...m.keys()].sort(), ["BTC", "ETH", "SOL"]);
  assert.ok(Math.abs(m.get("BTC") - 65001.5) < 1e-6);
  assert.ok(Math.abs(m.get("ETH") - 3000) < 1e-6);
  assert.ok(Math.abs(m.get("SOL") - 150.25) < 1e-6);
  await assert.rejects(hlMids(async () => { throw new Error("hl down"); }), /hl down/);
  const noSol = async () => [{ universe: [u("BTC")] }, [ctx("1", "1")]];
  assert.deepEqual([...(await hlMids(noSol)).keys()], ["BTC"]);
});

test("parseSources: fixed:<usd> holds a price; non-positive, non-finite and garbage prices throw", () => {
  const m = parseSources(`1:hl:SOL,4:fixed:0.0031,5:fixed:2,6:fixed:1e-8`);
  assert.deepEqual(m.get(4), { kind: "fixed", usd: 0.0031 });
  assert.deepEqual(m.get(5), { kind: "fixed", usd: 2 });
  assert.deepEqual(m.get(6), { kind: "fixed", usd: 1e-8 });
  for (const b of ["4:fixed:", "4:fixed:0", "4:fixed:-1", "4:fixed:abc", "4:fixed:Infinity", "4:fixed:NaN", "4:fixed:0x10", "4:fixed:1e999", "4:fixed:1e-30", "4:fixed:1:2"]) {
    assert.throws(() => parseSources(b), /ZK_MARKET_SOURCES/, b);
  }
});

import { finalMarkRefusal, markUsd, MAX_MARK_JUMP } from "../dist/zk/admin-guards.js";
test("final-mark guards: >20% jump (the program's per-update bound) and a fresh mark are refused; a stale, close price passes; --force overrides", () => {
  const cur = usdToMarkQ64(0.0042);
  const base = { usd: 0.0036, currentMarkQ64: cur, markSlot: 1000n, slot: 5000n, maxMarkAgeSlots: 300n, force: false };
  assert.ok(Math.abs(markUsd(cur) - 0.0042) < 1e-12);
  assert.equal(finalMarkRefusal(base), null);
  assert.match(finalMarkRefusal({ ...base, usd: 0.0001 }), /more than 20% away/);
  assert.match(finalMarkRefusal({ ...base, usd: 0.0064 }), /more than 20% away/);
  assert.match(finalMarkRefusal({ ...base, usd: 0.0031 }), /more than 20% away/, "26% is more than one set_mark may move");
  assert.equal(finalMarkRefusal({ ...base, usd: 0.0042 * 1.19 }), null);
  assert.equal(MAX_MARK_JUMP, 0.2);
  assert.match(finalMarkRefusal({ ...base, slot: 1200n }), /fresh/);
  assert.match(finalMarkRefusal({ ...base, slot: 1300n }), /fresh/); // exactly max_mark_age old is still fresh
  assert.equal(finalMarkRefusal({ ...base, slot: 1301n }), null);
  assert.equal(finalMarkRefusal({ ...base, usd: 0.0001, slot: 1200n, force: true }), null);
});

import { readKeypairFile } from "../dist/zk/admin-guards.js";
test("item 15: a missing or unreadable keypair file says 'cannot read <flag> file'; a bad one says 'not a JSON byte array'; contents are never quoted", () => {
  const dir = mkdtempSync(join(tmpdir(), "zkkp-"));
  const kp = Keypair.generate();
  const good = join(dir, "good.json"); writeFileSync(good, JSON.stringify(Array.from(kp.secretKey)));
  assert.ok(readKeypairFile(good, "--keypair").publicKey.equals(kp.publicKey));
  assert.throws(() => readKeypairFile(join(dir, "nope.json"), "--keypair"), (e) => e.message === "cannot read --keypair file");
  assert.throws(() => readKeypairFile(join(dir, "nope.json"), "--admin-keypair"), (e) => e.message === "cannot read --admin-keypair file");
  mkdirSync(join(dir, "adir"));
  assert.throws(() => readKeypairFile(join(dir, "adir"), "--keypair"), (e) => e.message === "cannot read --keypair file", "EISDIR");
  for (const code of ["ENOENT", "EACCES"]) {
    const read = () => { throw Object.assign(new Error(`${code}: open '/secret/path/with-contents'`), { code }); };
    assert.throws(() => readKeypairFile("/x", "--keypair", read), (e) => e.message === "cannot read --keypair file" && !/secret/.test(e.message + (e.cause ?? "")), code);
  }
  const bad = join(dir, "bad.json"); writeFileSync(bad, "super-secret-contents");
  assert.throws(() => readKeypairFile(bad, "--keypair"), (e) => e.message === "--keypair file is not a JSON byte array" && !/super-secret/.test(e.message));
  const short = join(dir, "short.json"); writeFileSync(short, "[1,2,3]");
  assert.throws(() => readKeypairFile(short, "--admin-keypair"), (e) => e.message === "--admin-keypair file is not a JSON byte array");
});

test("item 15: both scripts report a missing keypair file as 'cannot read ... file' (offline: nothing is sent)", () => {
  const dir = mkdtempSync(join(tmpdir(), "zkkp-"));
  const missing = join(dir, "missing.json");
  const pk = Keypair.generate().publicKey.toBase58();
  const base = ["--rpc", "http://127.0.0.1:1", "--program", pk, "--market-id", "2"];
  const admin = spawnSync(process.execPath, [new URL("../scripts/zk-market-admin.mjs", import.meta.url).pathname, "close-opens", ...base, "--keypair", missing, "--address", pk], { encoding: "utf8", cwd: dir });
  assert.notEqual(admin.status, 0);
  assert.match(admin.stderr, /cannot read --keypair file/);
  const init = spawnSync(process.execPath, [new URL("../scripts/zk-devnet-init.mjs", import.meta.url).pathname, ...base, "--mint", pk, "--keypair", missing, "--tier", "memecoin"], { encoding: "utf8", cwd: dir });
  assert.notEqual(init.status, 0);
  assert.match(init.stderr, /cannot read --keypair file/);
  const good = join(dir, "good.json"); writeFileSync(good, JSON.stringify(Array.from(Keypair.generate().secretKey)));
  const init2 = spawnSync(process.execPath, [new URL("../scripts/zk-devnet-init.mjs", import.meta.url).pathname, ...base, "--mint", pk, "--keypair", good, "--admin-keypair", missing, "--tier", "memecoin"], { encoding: "utf8", cwd: dir });
  assert.match(init2.stderr, /cannot read --admin-keypair file/);
});

import { planMarkSteps, MARK_FULL_STEP_SLOTS } from "../dist/zk/keeper.js";
test("final-mark walk: a far target is reached in bounded steps, each at most 20% of the one before, ending exactly on the target", () => {
  assert.equal(MARK_FULL_STEP_SLOTS, 20n);
  const cur = usdToMarkQ64(0.0042), tgt = usdToMarkQ64(0.0031);
  const steps = planMarkSteps(cur, tgt);
  assert.equal(steps.length, 2);
  assert.equal(steps.at(-1), tgt);
  let prev = cur;
  for (const q of steps) { assert.ok((q > prev ? q - prev : prev - q) * 10_000n <= prev * 2000n); prev = q; }
  assert.deepEqual(planMarkSteps(cur, cur * 11n / 10n), [cur * 11n / 10n], "inside the bound: one update");
  assert.deepEqual(planMarkSteps(cur, cur), []);
  const up = planMarkSteps(usdToMarkQ64(1), usdToMarkQ64(1000));
  assert.ok(up.length >= 38 && up.length <= 40, `${up.length} steps for x1000`);
  assert.equal(up.at(-1), usdToMarkQ64(1000));
});

// ---- OC-04: an optional check source on an entry ------------------------------------------------------------------------------------
const FEED = "0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
const mint2 = Keypair.generate().publicKey.toBase58();

test("OC-04 parseSources: `primary|kind:value` adds a check source; the old syntax is unchanged (no extra fields)", () => {
  const m = parseSources(`1:hl:SOL,2:hl:BTC|pyth:${FEED.toUpperCase().replace("0X", "0x")},4:paper:${mint}|jup:${mint2},5:paper:${mint}|hl:SOL`);
  assert.deepEqual(m.get(1), { kind: "hl", coin: "SOL" });
  assert.deepEqual(m.get(2), { kind: "hl", coin: "BTC", check: { kind: "pyth", feedId: FEED } });
  assert.deepEqual(m.get(4), { kind: "paper", mint, check: { kind: "jup", mint: mint2 } });
  assert.deepEqual(m.get(5), { kind: "paper", mint, check: { kind: "hl", coin: "SOL" } });
});

test("OC-04 parseSources: `~bps` overrides the default deviation (hl/pyth 200, paper 500) and needs a check source", () => {
  const m = parseSources(`1:hl:SOL|pyth:${FEED}~150,4:paper:${mint}|jup:${mint2}~300`);
  assert.equal(m.get(1).maxDevBps, 150);
  assert.equal(m.get(4).maxDevBps, 300);
  assert.equal(maxDeviationBps(parseSources(`1:hl:SOL|pyth:${FEED}`).get(1)), 200);
  assert.equal(maxDeviationBps(parseSources(`4:paper:${mint}|jup:${mint2}`).get(4)), 500);
  assert.equal(maxDeviationBps(m.get(4)), 300);
  for (const bad of [`1:hl:SOL~100`, `1:hl:SOL|pyth:${FEED}~0`, `1:hl:SOL|pyth:${FEED}~1001`, `4:paper:${mint}|jup:${mint2}~2001`, `1:hl:SOL|pyth:${FEED}~1.5`, `1:hl:SOL|pyth:${FEED}~`, `1:hl:SOL|pyth:${FEED}~1~2`, `1:hl:SOL|pyth:${FEED}~-5`]) {
    assert.throws(() => parseSources(bad), /ZK_MARKET_SOURCES/, bad);
  }
});

test("OC-04 parseSources: a bad check source is rejected exactly like a bad primary; fixed and pyth primaries take none", () => {
  const bad = [
    `1:hl:SOL|`, `1:hl:SOL|hl`, `1:hl:SOL|hl:`, `1:hl:SOL|hl:b@d`, `1:hl:SOL|pyth:0x12`, `1:hl:SOL|pyth:0x${"0".repeat(64)}`, `1:hl:SOL|paper:notamint`,
    `1:hl:SOL|jup:notamint`, `1:hl:SOL|fixed:1`, `1:hl:SOL|bogus:x`, `1:hl:SOL|hl:SOL|hl:BTC`, `1:hl:SOL|hl:SOL:x`,
    `1:fixed:2|hl:SOL`, `1:pyth:${FEED}|hl:SOL`, `|hl:SOL`,
  ];
  for (const b of bad) assert.throws(() => parseSources(b), /ZK_MARKET_SOURCES/, b);
});

test("OC-04 round 1 parseSources: a check is never the primary itself, and never paper", () => {
  for (const b of [`1:hl:SOL|hl:SOL`, `4:paper:${mint}|paper:${mint}`, `4:paper:${mint}|paper:${mint2}`, `1:hl:SOL|paper:${mint}`, `1:hl:BTC|hl:BTC`]) {
    assert.throws(() => parseSources(b), /ZK_MARKET_SOURCES/, b);
  }
  assert.ok(parseSources(`4:paper:${mint}|jup:${mint}`).get(4).check, "the same mint on Jupiter is a different source");
  assert.ok(parseSources(`4:paper:${mint}|pyth:${FEED}`).get(4).check);
});

test("OC-04 round 1 parseSources: ~bps caps at 1000 for hl and 2000 for paper primaries", () => {
  assert.equal(parseSources(`1:hl:SOL|pyth:${FEED}~1000`).get(1).maxDevBps, 1000);
  assert.throws(() => parseSources(`1:hl:SOL|pyth:${FEED}~1001`), /ZK_MARKET_SOURCES/);
  assert.equal(parseSources(`4:paper:${mint}|jup:${mint2}~2000`).get(4).maxDevBps, 2000);
  assert.throws(() => parseSources(`4:paper:${mint}|jup:${mint2}~2001`), /ZK_MARKET_SOURCES/);
});

test("OC-04 round 1 parseSources: an hl check coin outside SOL, BTC, ETH is rejected at parse time", () => {
  assert.throws(() => parseSources(`1:hl:SOL|hl:DOGE`), /ZK_MARKET_SOURCES/);
  assert.ok(parseSources(`1:hl:SOL|hl:BTC`).get(1).check);
});

test("OC-04 round 1: the SOL, BTC and ETH Pyth feed ids in docs/zk-devnet.md are accepted and match the repo's SOL id", async () => {
  const { readFileSync } = await import("node:fs");
  const doc = readFileSync(new URL("../../docs/zk-devnet.md", import.meta.url), "utf8");
  const ids = {
    SOL: "0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
    BTC: "0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43",
    ETH: "0xff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace",
  };
  const { SOL_USD_FEED_ID } = await import("../dist/pyth.js");
  assert.equal(SOL_USD_FEED_ID, ids.SOL);
  for (const [c, id] of Object.entries(ids)) {
    assert.ok(doc.includes(id), `${c} feed id is in the docs`);
    assert.equal(parseSources(`1:hl:${c}|pyth:${id}`).get(1).check.feedId, id);
  }
});
