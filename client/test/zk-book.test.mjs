// Private book indexer (risk total plan, R PR1): instruction decoding, side and size from the settle payout,
// daily realised skew once k positions settled, and the /zk/skew routes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { decodeZkTx, inferSideSize, ixDiscriminator, zkIxTable, ZkBook } from "../dist/indexer/zk-book.js";
import { createIndexerServer } from "../dist/indexer/server.js";
import { SqliteStore } from "../dist/indexer/store.js";
import { anchor } from "../dist/perps/anchor.js";

const idl = JSON.parse(readFileSync(new URL("../../target/idl/ringside_zk_perps.json", import.meta.url)));
const table = zkIxTable(idl);
const bs58 = anchor.utils.bytes.bs58;
const F = 10n ** 12n;
const Q = 1n << 64n;
const PROGRAM = bs58.encode(createHash("sha256").update("zk-program").digest());
const addr = () => bs58.encode(randomBytes(32));

// The settle circuit's payout (zk/spec/math.mjs `payout`), repeated so this test needs no zk deps.
function payout({ side, N, C, E, M, Iclose, Isnap, maxPayoutMult }) {
  let num = (C * F - N * (Iclose - Isnap)) * E + (side === 0n ? 1n : -1n) * N * (M - E) * F;
  if (num < 0n) num = 0n;
  const p = num / (E * F);
  const cap = C * maxPayoutMult;
  return p > cap ? cap : p;
}

function ixData(name, extra = Buffer.alloc(0)) {
  return bs58.encode(Buffer.concat([Buffer.from(ixDiscriminator(name), "hex"), extra]));
}
function ixFor(name, market, account, extra) {
  const accts = idl.instructions.find((i) => i.name === name).accounts.map((a) => (a.name === "market" ? market : a.name === "account" ? account : addr()));
  return { programId: PROGRAM, accounts: accts, data: ixData(name, extra), innerInstructions: [] };
}
const u64 = (x) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(x); return b; };

test("discriminators match Anchor's sha256('global:<name>') and the IDL", () => {
  for (const ix of idl.instructions) {
    if (!ix.discriminator) continue;
    assert.equal(ixDiscriminator(ix.name), Buffer.from(ix.discriminator).toString("hex"), ix.name);
  }
  assert.equal(table.size, 7);
});

test("decodeZkTx: finds followed instructions, inner ones too, reads settle's p, skips failed and foreign", () => {
  const market = addr(), account = addr();
  const tx = {
    signature: "s1", timestamp: 1_765_000_000,
    instructions: [
      { programId: "Other1111111111111111111111111111111111111", accounts: [], data: ixData("settle", u64(5n)) },
      ixFor("fill_close", market, account),
      { programId: "Wrap11111111111111111111111111111111111111", accounts: [], data: "", innerInstructions: [ixFor("settle", market, account, Buffer.concat([u64(1234n), Buffer.alloc(256)]))] },
      ixFor("refresh", market, account), // not followed
    ],
  };
  const ev = decodeZkTx(tx, PROGRAM, table);
  assert.deepEqual(ev.map((e) => e.kind), ["fill_close", "settle"]);
  assert.equal(ev[1].p, 1234n);
  assert.equal(ev[1].market, market);
  assert.equal(ev[1].account, account);
  assert.deepEqual(decodeZkTx({ ...tx, transactionError: { x: 1 } }, PROGRAM, table), []);
  assert.deepEqual(decodeZkTx({ signature: "s", instructions: "junk" }, PROGRAM, table), []);
  assert.deepEqual(decodeZkTx({ signature: "s", instructions: [{ programId: PROGRAM, accounts: ["bad"], data: ixData("settle", u64(1n)) }] }, PROGRAM, table), []);
});

test("inferSideSize recovers side and notional from the settle payout on 3,000 random closes", () => {
  const widths = [];
  let solved = 0, clamped = 0, ambiguous = 0;
  for (let i = 0; i < 3000; i++) {
    const r = (n) => BigInt(Math.floor(Math.random() * n));
    const C = 90_000_000n + r(10_000_000_000);
    const N = 1n + r(Number(C * 5n));
    const side = r(2);
    const E = (Q * (1_000n + r(200_000))) / 1000n;
    const move = 700n + r(600); // -30% .. +30%
    const M = (E * move) / 1000n;
    const Isnap = r(1e9);
    const Iclose = Isnap + r(3e9);
    const st = { C, E, M, Iclose, Isnap, maxPayoutMult: 10n };
    const p = payout({ side, N, ...st });
    const got = inferSideSize(p, st);
    if (got.clamped) { clamped++; assert.equal(got.side, null); continue; }
    if (got.side === null) { ambiguous++; continue; }
    solved++;
    assert.equal(got.side, side === 0n ? "long" : "short", `side, case ${i}`);
    assert.ok(got.nLo <= N && N <= got.nHi, `N ${N} in [${got.nLo}, ${got.nHi}], case ${i}`);
    // every N in the range gives the same payout
    assert.equal(payout({ side, N: got.nLo, ...st }), p);
    assert.equal(payout({ side, N: got.nHi, ...st }), p);
    widths.push(Number(got.nHi - got.nLo) / Number(N));
  }
  assert.ok(solved > 2500, `solved ${solved}, clamped ${clamped}, ambiguous ${ambiguous}`);
  // A payout step of one base unit is about E / |M - E| of notional, so N is known to within a few
  // millionths of a USDC unit per percent of move: far finer than anything the skew needs.
  widths.sort((a, b) => a - b);
  assert.ok(widths[Math.floor(widths.length / 2)] < 1e-6, `median relative width ${widths[Math.floor(widths.length / 2)]}`);
});

test("inferSideSize: payout at 0 or at the cap only bounds N; no move and no funding cannot tell", () => {
  const st = { C: 1_000_000_000n, E: Q * 100n, M: Q * 100n, Iclose: 0n, Isnap: 0n, maxPayoutMult: 10n };
  assert.deepEqual(inferSideSize(0n, { ...st, M: Q * 50n }), { side: null, nLo: 0n, nHi: 0n, clamped: true });
  assert.deepEqual(inferSideSize(10_000_000_000n, { ...st, M: Q * 1000n }), { side: null, nLo: 0n, nHi: 0n, clamped: true });
  assert.equal(inferSideSize(1_000_000_000n, st).side, null);
});

function closedBook(k = 3) {
  const states = new Map();
  const book = new ZkBook({ k, closeState: async (a) => states.get(a) ?? null });
  return { book, states };
}

test("ZkBook: skew per UTC day only once k known sides settled; unknowns counted apart", async () => {
  const { book, states } = closedBook(3);
  const market = addr();
  const day1 = Date.UTC(2026, 11, 10, 12) / 1000, day2 = Date.UTC(2026, 11, 11, 12) / 1000;
  const E = Q * 100n, C = 1_000_000_000n;
  const mk = (side, N, M, ts) => {
    const account = addr();
    const st = { C, E, M, Iclose: 10n, Isnap: 0n, maxPayoutMult: 10n };
    states.set(account, st);
    const p = payout({ side, N, ...st });
    return [
      { kind: "fill_close", signature: `c-${account}`, ts, market, account },
      { kind: "settle", signature: `s-${account}`, ts, market, account, p },
    ];
  };
  const evs = [
    ...mk(0n, 2_000_000_000n, Q * 110n, day1), ...mk(0n, 3_000_000_000n, Q * 95n, day1), ...mk(1n, 1_000_000_000n, Q * 104n, day1),
    ...mk(0n, 5_000_000_000n, Q * 1000n, day1), // capped: unknown
    ...mk(1n, 1_000_000_000n, Q * 90n, day2), ...mk(1n, 1_000_000_000n, Q * 91n, day2), // only 2 on day 2: not published
  ];
  assert.equal(book.add(evs), evs.length);
  assert.equal(book.add(evs), 0, "replays are ignored");
  await book.idle();
  const days = book.skew(market);
  assert.equal(days.length, 1);
  assert.equal(days[0].day, "2026-12-10");
  assert.equal(days[0].settled, 3);
  assert.equal(days[0].unknown, 1);
  const long = BigInt(days[0].long), short = BigInt(days[0].short);
  assert.ok(long >= 4_999_000_000n && long <= 5_001_000_000n, `long ${long}`);
  assert.ok(short >= 999_000_000n && short <= 1_001_000_000n, `short ${short}`);
  assert.ok(days[0].netShare > 0.6 && days[0].netShare < 0.7);
  assert.deepEqual(book.activity(market).map((d) => [d.day, d.closes, d.settles]), [["2026-12-10", 4, 4], ["2026-12-11", 2, 2]]);
});

test("ZkBook: a settle whose account closed in the same transaction uses the state cached at the close fill; book survives a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zkbook-"));
  try {
    const file = join(dir, "book.json");
    const states = new Map();
    const book = new ZkBook({ k: 1, file, closeState: async (a) => states.get(a) ?? null });
    const market = addr(), account = addr();
    const st = { C: 1_000_000_000n, E: Q * 100n, M: Q * 120n, Iclose: 0n, Isnap: 0n, maxPayoutMult: 10n };
    states.set(account, st);
    book.add([{ kind: "forfeit", signature: "f1", ts: 1_765_000_000, market, account }]);
    await book.idle();
    states.delete(account); // closed with the settle
    const p = payout({ side: 1n, N: 4_000_000_000n, ...st });
    book.add([{ kind: "settle", signature: "s1", ts: 1_765_000_100, market, account, p }]);
    await book.idle();
    assert.equal(book.skew(market)[0].short !== "0", true);
    const again = new ZkBook({ k: 1, file, closeState: async () => null });
    assert.deepEqual(again.skew(market), book.skew(market));
    assert.equal(again.add([{ kind: "settle", signature: "s1", ts: 1_765_000_100, market, account, p }]), 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("server: webhook feeds the book and /zk/skew serves it; off unless configured", async () => {
  const SECRET = "s3cret";
  const { book, states } = closedBook(1);
  const market = addr(), account = addr();
  const st = { C: 1_000_000_000n, E: Q * 100n, M: Q * 105n, Iclose: 0n, Isnap: 0n, maxPayoutMult: 10n };
  states.set(account, st);
  const p = payout({ side: 0n, N: 2_000_000_000n, ...st });
  const server = createIndexerServer({ store: new SqliteStore(":memory:"), webhookSecret: SECRET, rateLimit: false, cacheTtlMs: 0, zkBook: { book, programId: PROGRAM, table } });
  const plain = createIndexerServer({ store: new SqliteStore(":memory:"), webhookSecret: SECRET, rateLimit: false });
  server.listen(0); plain.listen(0);
  await Promise.all([new Promise((r) => server.once("listening", r)), new Promise((r) => plain.once("listening", r))]);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const txs = [
      { signature: "a".repeat(88), timestamp: 1_765_000_000, instructions: [ixFor("fill_close", market, account)] },
      { signature: "b".repeat(88), timestamp: 1_765_000_050, instructions: [ixFor("settle", market, account, u64(p))] },
    ];
    const r = await fetch(`${base}/webhooks/helius`, { method: "POST", headers: { authorization: SECRET, "content-type": "application/json" }, body: JSON.stringify(txs) });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).zkEvents, 2);
    await book.idle();
    const s = await (await fetch(`${base}/zk/skew/${market}`)).json();
    assert.equal(s.k, 1);
    assert.equal(s.days.length, 1);
    assert.equal(s.days[0].short, "0");
    assert.equal(s.days[0].netShare, 1);
    assert.deepEqual((await (await fetch(`${base}/zk/skew`)).json()).markets, [market]);
    assert.equal((await fetch(`${base}/zk/skew/not-an-address`)).status, 400);
    assert.equal((await fetch(`http://127.0.0.1:${plain.address().port}/zk/skew/${market}`)).status, 404);
  } finally { server.close(); plain.close(); }
});
