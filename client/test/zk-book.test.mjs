// Private book indexer (risk total plan, R PR1): instruction decoding, side and size from the settle payout,
// daily realised skew once k positions settled, and the /zk/skew routes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { decodeZkTx, gatedCloseState, inferSideSize, ixDiscriminator, rpcCloseState, zkBookSettings, zkIxTable, ZkBook } from "../dist/indexer/zk-book.js";
import { createIndexerServer } from "../dist/indexer/server.js";
import { SqliteStore } from "../dist/indexer/store.js";
import { anchor } from "../dist/perps/anchor.js";
import { DEVNET_GENESIS_HASH, MAINNET_GENESIS_HASH } from "../dist/cluster.js";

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
  assert.equal(table.size, 12);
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

// ---------------------------------------------------------------------------------------------------------------------------------
// On top of main: refunds and reverted closes, what may be published, and how the service is switched on.

const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const DAY = Date.UTC(2026, 11, 10) / 1000;
const settledAt = (day, h = 12) => day + h * 3600;

/** `long` longs and `short` shorts of 1,000 USDC each, settled at `ts`, as events; their close states go into `states`. */
function positions(states, market, long, short, ts) {
  const out = [];
  for (const [side, count, M] of [[0n, long, Q * 110n], [1n, short, Q * 90n]]) {
    for (let i = 0; i < count; i++) {
      const account = addr();
      const st = { C: 1_000_000_000n, E: Q * 100n, M, Iclose: 0n, Isnap: 0n, maxPayoutMult: 10n };
      states.set(account, st);
      out.push({ kind: "settle", signature: `s-${account}`, ts, market, account, p: payout({ side, N: 1_000_000_000n, ...st }) });
    }
  }
  return out;
}

function clockedBook(o) {
  const states = new Map(), clock = { t: DAY };
  const book = new ZkBook({ closeState: async (a) => states.get(a) ?? null, now: () => clock.t, ...o });
  return { book, states, clock };
}

test("decodeZkTx: a fill_open that pays out of the vault is a refund, and the refund instructions are followed", async () => {
  const market = addr(), account = addr();
  const opened = ixFor("fill_open", market, account);
  const refunded = { ...ixFor("fill_open", market, addr()), innerInstructions: [{ programId: TOKEN_PROGRAM, accounts: [], data: "" }] };
  const events = decodeZkTx({ signature: "r1", timestamp: DAY, instructions: [opened, refunded, ixFor("refund_outdated", market, addr()), ixFor("resolve_stuck_open", market, addr())] }, PROGRAM, table);
  assert.deepEqual(events.map((e) => [e.kind, !!e.refund]), [["fill_open", false], ["fill_open", true], ["refund_outdated", true], ["resolve_stuck_open", true]]);
  const { book } = closedBook(1);
  book.add(events);
  await book.idle();
  assert.deepEqual(book.activity(market), [{ day: "2026-12-10", opens: 1, closes: 0, forfeits: 0, settles: 0, refunds: 3 }]);
});

test("rpcCloseState: only a closed, forfeited or settled account has a close mark", async () => {
  const coder = new anchor.BorshAccountsCoder(idl);
  const BN = anchor.BN;
  const fields = idl.types.find((t) => t.name === "ZkAccount").type.fields;
  const zero = (type) => {
    if (type === "pubkey") return new anchor.web3.PublicKey(new Uint8Array(32));
    if (type === "u8" || type === "u16" || type === "u32") return 0;
    if (type.array) return Array(type.array[1]).fill(0);
    if (type.defined) return { Open: {} };
    return new BN(0);
  };
  const accounts = new Map();
  const put = async (status, mark, owner = PROGRAM) => {
    const rec = Object.fromEntries(fields.map((f) => [f.name, zero(f.type)]));
    Object.assign(rec, { status: { [status]: {} }, collateral: new BN(5), entry_q64: new BN(7), close_mark_q64: new BN(mark), close_index: new BN(3), funding_snapshot: new BN(2), max_payout_mult: 10, created_slot: new BN(41) });
    const key = addr();
    accounts.set(key, { owner, data: [(await coder.encode("ZkAccount", rec)).toString("base64"), "base64"], lamports: 1, executable: false, rentEpoch: 0 });
    return key;
  };
  const rpc = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const { id, params } = JSON.parse(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { context: { slot: 1 }, value: accounts.get(params[0]) ?? null } }));
    });
  });
  await new Promise((r) => rpc.listen(0, "127.0.0.1", r));
  try {
    const read = rpcCloseState({ rpcUrl: `http://127.0.0.1:${rpc.address().port}`, programId: PROGRAM, idl });
    for (const status of ["Closed", "Forfeited", "Done"]) {
      assert.deepEqual(await read(await put(status, 9)), { C: 5n, E: 7n, M: 9n, Iclose: 3n, Isnap: 2n, maxPayoutMult: 10n, life: 41n }, status);
    }
    // While a close is pending, close_mark_q64 holds the request time, not a mark.
    for (const status of ["PendingOpen", "Open", "PendingClose"]) assert.equal(await read(await put(status, 1_765_000_000)), null, status);
    assert.equal(await read(await put("Done", 0)), null, "a refunded account has no close mark");
    assert.equal(await read(await put("Closed", 9, addr())), null, "another program's account");
  } finally { rpc.close(); }
});

test("skew: a day is published only once it is over, and never changes after that", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zkbook-"));
  try {
    const file = join(dir, "book.json");
    const { book, states, clock } = clockedBook({ k: 10, file });
    const market = addr();
    clock.t = settledAt(DAY, 13);
    book.add(positions(states, market, 6, 6, settledAt(DAY)));
    await book.idle();
    assert.deepEqual(book.skew(market), [], "the day is still running");
    clock.t = DAY + 86_400 + 60;
    assert.deepEqual(book.skew(market), [], "just after midnight late events may still arrive");
    clock.t = DAY + 86_400 + 3_600;
    const first = book.skew(market);
    assert.equal(first.length, 1);
    assert.equal(first[0].settled, 12);
    // A later arrival for a published day would be the difference between two answers, so it is left out.
    book.add(positions(states, market, 1, 0, settledAt(DAY, 23)));
    await book.idle();
    assert.deepEqual(book.skew(market), first);
    const again = new ZkBook({ k: 10, file, closeState: async () => null, now: () => clock.t });
    assert.deepEqual(again.skew(market), first);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("skew: at k = 10 a day with fewer than 3 positions on either side is withheld", async () => {
  for (const [long, short, published] of [[9, 1, false], [8, 2, false], [2, 8, false], [10, 0, false], [0, 10, false], [7, 3, true], [3, 7, true]]) {
    const { book, states, clock } = clockedBook({ k: 10 });
    const market = addr();
    book.add(positions(states, market, long, short, settledAt(DAY)));
    await book.idle();
    clock.t = DAY + 2 * 86_400;
    assert.equal(book.skew(market).length, published ? 1 : 0, `${long} long, ${short} short`);
  }
});

test("the book file is readable by its owner only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zkbook-"));
  try {
    const file = join(dir, "book.json");
    const { book, states } = clockedBook({ k: 10, file });
    book.add(positions(states, addr(), 1, 0, settledAt(DAY)));
    await book.idle();
    assert.equal(statSync(file).mode & 0o777, 0o600);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("zkBookSettings: off unless INDEXER_ZK_BOOK=1, and then it needs the RPC, the IDL, a file and k of at least 10", () => {
  const all = { INDEXER_ZK_BOOK: "1", INDEXER_ZK_PROGRAM_ID: PROGRAM, INDEXER_ZK_IDL: "/idl.json", INDEXER_RPC_URL: "http://rpc", INDEXER_ZK_BOOK_FILE: "/book.json" };
  assert.deepEqual(zkBookSettings(all), { programId: PROGRAM, idlPath: "/idl.json", rpcUrl: "http://rpc", file: "/book.json", k: 10 });
  assert.equal(zkBookSettings({ ...all, INDEXER_ZK_SKEW_K: "25" }).k, 25);
  assert.equal(zkBookSettings({}), null);
  // The agent read API uses the same three variables: they alone must not switch the book on.
  assert.equal(zkBookSettings({ ...all, INDEXER_ZK_BOOK: undefined }), null);
  assert.equal(zkBookSettings({ ...all, INDEXER_ZK_BOOK: "true" }), null);
  for (const name of ["INDEXER_ZK_PROGRAM_ID", "INDEXER_ZK_IDL", "INDEXER_RPC_URL", "INDEXER_ZK_BOOK_FILE"]) {
    assert.throws(() => zkBookSettings({ ...all, [name]: "" }), new RegExp(name), name);
  }
  for (const k of ["9", "1", "0", "-1", "ten"]) assert.throws(() => zkBookSettings({ ...all, INDEXER_ZK_SKEW_K: k }), /INDEXER_ZK_SKEW_K/, k);
});

/** A node that answers the genesis hash. */
async function node(genesis) {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(body).id, result: genesis }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

/** Starts the indexer and resolves once it listens (with its port) or exits. */
function indexer(env) {
  return new Promise((resolve) => {
    const port = 20_000 + Math.floor(Math.random() * 20_000);
    const p = spawn(process.execPath, [new URL("../dist/indexer/main.js", import.meta.url).pathname], { env: { PATH: process.env.PATH, INDEXER_PORT: String(port), HELIUS_WEBHOOK_SECRET: "s".repeat(16), ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const done = (up) => { clearTimeout(timer); resolve({ up, port, out, kill: () => p.kill("SIGKILL") }); };
    const timer = setTimeout(() => done(false), 20_000);
    const read = (d) => { out += d; if (/listening on/.test(out)) done(true); };
    p.stdout.on("data", read);
    p.stderr.on("data", read);
    p.on("exit", () => done(false));
  });
}

test("indexer service: the agent read API's settings alone do not serve /zk/skew; INDEXER_ZK_BOOK=1 does, on devnet only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zkbook-"));
  const devnet = await node(DEVNET_GENESIS_HASH), mainnet = await node(MAINNET_GENESIS_HASH);
  const base = { INDEXER_ZK_PROGRAM_ID: PROGRAM, INDEXER_ZK_IDL: new URL("../../target/idl/ringside_zk_perps.json", import.meta.url).pathname, INDEXER_RPC_URL: devnet.url };
  const status = async (s) => (await fetch(`http://127.0.0.1:${s.port}/zk/skew`)).status;
  const running = [];
  try {
    for (const [extra, want] of [[{}, 404], [{ INDEXER_ZK_BOOK: "1", INDEXER_ZK_BOOK_FILE: join(dir, "book.json") }, 200]]) {
      const s = await indexer({ ...base, INDEXER_DB: join(dir, `${want}.db`), ...extra });
      running.push(s);
      assert.ok(s.up, s.out);
      assert.equal(await status(s), want);
    }
    const s = await indexer({ ...base, INDEXER_RPC_URL: mainnet.url, INDEXER_DB: join(dir, "m.db"), INDEXER_ZK_BOOK: "1", INDEXER_ZK_BOOK_FILE: join(dir, "m.json") });
    running.push(s);
    assert.equal(s.up, false);
    assert.match(s.out, /devnet only/);
  } finally {
    for (const s of running) s.kill();
    devnet.server.close(); mainnet.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("server: /zk/skew answers 503 while the cluster is not confirmed as devnet", async () => {
  const { book } = closedBook(10);
  const server = createIndexerServer({ store: new SqliteStore(":memory:"), webhookSecret: "s3cret", rateLimit: false, agentEnabled: () => false, zkBook: { book, programId: PROGRAM, table } });
  server.listen(0);
  await new Promise((r) => server.once("listening", r));
  try {
    for (const path of ["/zk/skew", `/zk/skew/${addr()}`]) assert.equal((await fetch(`http://127.0.0.1:${server.address().port}${path}`)).status, 503, path);
  } finally { server.close(); }
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Failed account reads, restarts and bad input.

const PUBLISHABLE = DAY + 2 * 86_400;
const until = async (what, fn) => { for (let i = 0; i < 200; i++) { if (fn()) return; await new Promise((r) => setTimeout(r, 10)); } assert.fail(what); };

/** A book whose reads of the accounts in `failing` throw, as an RPC does when it limits or drops a request. */
function flakyBook(o = {}) {
  const states = new Map(), failing = new Set(), clock = { t: PUBLISHABLE };
  const closeState = async (a) => { if (failing.has(a)) throw new Error("429 Too Many Requests"); return states.get(a) ?? null; };
  const book = new ZkBook({ k: 10, closeState, now: () => clock.t, retryMs: 10, ...o });
  return { book, states, failing, clock, closeState };
}

test("a failed account read keeps the settle and holds the whole day until it is read", async () => {
  const { book, states, failing } = flakyBook();
  const market = addr();
  const events = positions(states, market, 7, 7, settledAt(DAY));
  failing.add(events[0].account);
  book.add(events);
  await book.idle();
  assert.deepEqual(book.skew(market), [], "13 of 14 are known, and the day must not be published without the other");
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(book.skew(market), [], "still failing");
  failing.clear();
  await until("published after the retry", () => book.skew(market).length === 1);
  assert.equal(book.skew(market)[0].settled, 14);
});

test("a settle still unread at a restart is read afterwards, and the day waits for it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zkbook-"));
  try {
    const file = join(dir, "book.json");
    const first = flakyBook({ file, retryMs: 600_000 });
    const market = addr();
    const events = positions(first.states, market, 6, 6, settledAt(DAY));
    first.failing.add(events[0].account);
    first.book.add(events);
    await first.book.idle();
    first.book.stop();
    let fail = true;
    const again = new ZkBook({ k: 10, file, retryMs: 10, now: () => PUBLISHABLE, closeState: async (a) => { if (fail) throw new Error("down"); return first.states.get(a) ?? null; } });
    await again.idle();
    assert.deepEqual(again.skew(market), []);
    fail = false;
    await until("published after the restart", () => again.skew(market).length === 1);
    assert.equal(again.skew(market)[0].settled, 12);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a settle that a failed read lost for good leaves its day unpublished, also after a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zkbook-"));
  try {
    const file = join(dir, "book.json");
    const { book, states, failing } = flakyBook({ file });
    const market = addr();
    const events = positions(states, market, 7, 7, settledAt(DAY));
    failing.add(events[0].account);
    book.add(events);
    await book.idle();
    states.delete(events[0].account); // the owner closed the account before it could be read
    failing.clear();
    await new Promise((r) => setTimeout(r, 80));
    await book.idle();
    assert.deepEqual(book.skew(market), []);
    assert.deepEqual(new ZkBook({ k: 10, file, closeState: async () => null, now: () => PUBLISHABLE }).skew(market), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a retried read does not take the state of a later position in the same account", async () => {
  const { book, states, failing } = flakyBook();
  const market = addr();
  const events = positions(states, market, 7, 7, settledAt(DAY));
  const { account } = events[0];
  failing.add(account);
  book.add(events);
  await book.idle();
  book.add([{ kind: "request_open", signature: "reuse", ts: settledAt(DAY, 13), market, account }]);
  failing.clear();
  await new Promise((r) => setTimeout(r, 80));
  await book.idle();
  assert.deepEqual(book.skew(market), []);
});

test("a read that never answers times out and does not stall the queue", async () => {
  const states = new Map();
  let hang = true;
  const book = new ZkBook({ k: 10, readTimeoutMs: 20, retryMs: 10, now: () => PUBLISHABLE, closeState: (a) => (hang ? new Promise(() => {}) : Promise.resolve(states.get(a) ?? null)) });
  const market = addr();
  book.add(positions(states, market, 5, 5, settledAt(DAY)));
  setTimeout(() => { hang = false; }, 30);
  await until("published once reads answer", () => book.skew(market).length === 1);
});

test("gatedCloseState: no read while the cluster is not confirmed as devnet", async () => {
  let ok = false, reads = 0;
  const read = gatedCloseState(async () => { reads++; return null; }, () => ok);
  await assert.rejects(read(addr()), /devnet/);
  assert.equal(reads, 0);
  ok = true;
  assert.equal(await read(addr()), null);
  assert.equal(reads, 1);
});

test("inferSideSize: a range too wide to say the size is unknown", () => {
  const E = Q * 100_000n;
  const st = { C: 999_000_000n, E, M: E + E / 100_000_000n, Iclose: 0n, Isnap: 0n, maxPayoutMult: 10n };
  for (const N of [1_000_000n, 4_000_000_000n]) {
    const got = inferSideSize(payout({ side: 0n, N, ...st }), st);
    assert.equal(got.side, null, `${N}: ${got.nLo}..${got.nHi}`);
  }
});

test("a bad timestamp is skipped, and the book never fails the webhook", async () => {
  const market = addr();
  for (const timestamp of ["x", 1e18, -5]) assert.deepEqual(decodeZkTx({ signature: "s", timestamp, instructions: [ixFor("fill_open", market, addr())] }, PROGRAM, table), [], String(timestamp));
  const broken = { add: () => { throw new Error("disk full"); } };
  const server = createIndexerServer({ store: new SqliteStore(":memory:"), webhookSecret: "s3cret", rateLimit: false, zkBook: { book: broken, programId: PROGRAM, table } });
  server.listen(0);
  await new Promise((r) => server.once("listening", r));
  try {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/webhooks/helius`, { method: "POST", headers: { authorization: "s3cret", "content-type": "application/json" }, body: JSON.stringify([{ signature: "a".repeat(88), timestamp: 1_765_000_000, instructions: [ixFor("fill_open", market, addr())] }]) });
    assert.equal(r.status, 200);
  } finally { server.close(); }
});

test("a book file that cannot be read stops the start; only a missing one is empty", () => {
  const dir = mkdtempSync(join(tmpdir(), "zkbook-"));
  try {
    assert.throws(() => new ZkBook({ file: dir, closeState: async () => null }), /EISDIR/);
    assert.deepEqual(new ZkBook({ file: join(dir, "none.json"), closeState: async () => null }).markets(), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("events are kept across a restart without waiting for a settle", () => {
  const dir = mkdtempSync(join(tmpdir(), "zkbook-"));
  try {
    const file = join(dir, "book.json"), market = addr();
    new ZkBook({ file, closeState: async () => null }).add([{ kind: "fill_open", signature: "o", ts: DAY, market, account: addr() }]);
    assert.deepEqual(new ZkBook({ file, closeState: async () => null }).activity(market).map((d) => d.opens), [1]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a restart before a settle was read, with the account gone, leaves the day unpublished", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zkbook-"));
  try {
    const file = join(dir, "book.json"), states = new Map(), market = addr();
    const events = positions(states, market, 7, 7, settledAt(DAY));
    const first = new ZkBook({ k: 10, file, closeState: () => new Promise(() => {}), readTimeoutMs: 1 });
    first.add(events); // the process goes away with every settle still unread
    states.delete(events[0].account); // and one account is closed before the next one can read it
    const again = new ZkBook({ k: 10, file, now: () => PUBLISHABLE, closeState: async (a) => states.get(a) ?? null });
    await again.idle();
    assert.deepEqual(again.skew(market), []);
    first.stop();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a failed read at the close fill is remembered across a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zkbook-"));
  try {
    const file = join(dir, "book.json");
    const first = flakyBook({ file });
    const market = addr();
    const events = positions(first.states, market, 7, 7, settledAt(DAY));
    const { account } = events[0];
    first.failing.add(account);
    first.book.add([{ kind: "fill_close", signature: "close", ts: settledAt(DAY), market, account }]);
    await first.book.idle();
    first.states.delete(account);
    const again = new ZkBook({ k: 10, file, now: () => PUBLISHABLE, closeState: async (a) => first.states.get(a) ?? null });
    again.add(events);
    await again.idle();
    assert.deepEqual(again.skew(market), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- the session instructions ----

test("decodeZkTx: a session's close request and settle count as the owner's do", () => {
  const market = addr(), account = addr();
  const tx = { signature: "s-session", timestamp: 1_765_000_000, instructions: [
    ixFor("request_close_session", market, account, u64(1n)),
    ixFor("settle_session", market, account, Buffer.concat([u64(4321n), Buffer.alloc(264)])),
    ixFor("refresh_session", market, account), // not followed
  ] };
  const ev = decodeZkTx(tx, PROGRAM, table);
  assert.deepEqual(ev.map((e) => [e.kind, e.account, e.market]), [["request_close", account, market], ["settle", account, market]]);
  assert.equal(ev[1].p, 4321n);
  assert.deepEqual(decodeZkTx({ ...tx, instructions: [ixFor("request_open_session", market, account)] }, PROGRAM, table).map((e) => e.kind), ["request_open"]);
});

test("a session's open at an address marks it reused, so an unread settle never takes the new position's state", async () => {
  const market = addr(), account = addr();
  let fail = true;
  const st = { C: 1_000_000_000n, E: Q * 100n, M: Q * 120n, Iclose: 0n, Isnap: 0n, maxPayoutMult: 10n };
  const book = new ZkBook({ k: 1, retryMs: 10, closeState: async () => { if (fail) throw new Error("down"); return st; } });
  book.add(decodeZkTx({ signature: "a", timestamp: 1_765_000_000, instructions: [ixFor("settle_session", market, account, u64(payout({ side: 0n, N: 4_000_000_000n, ...st })))] }, PROGRAM, table));
  await book.idle();
  book.add(decodeZkTx({ signature: "b", timestamp: 1_765_000_010, instructions: [ixFor("request_open_session", market, account)] }, PROGRAM, table));
  fail = false;
  await until("the settle is given up", () => book.skew(market).length === 0 && book.activity(market).length === 1);
  await new Promise((r) => setTimeout(r, 80));
  await book.idle();
  assert.deepEqual(book.skew(market), []);
  book.stop();
});

test("an IDL without sessions is still followed", () => {
  const plainIdl = { ...idl, instructions: idl.instructions.filter((i) => !i.name.endsWith("_session")) };
  assert.equal(zkIxTable(plainIdl).size, 9);
  assert.equal(table.size, 12);
});

// ---- an account address used again ----

/** A close that the payout pins to a long, with the account's creation slot. */
function known(life) {
  const st = { C: 1_000_000_000n, E: Q * 100n, M: Q * 110n, Iclose: 10n, Isnap: 0n, maxPayoutMult: 10n, life };
  return { st, p: payout({ side: 0n, N: 2_000_000_000n, ...st }) };
}

test("decodeZkTx keeps the transaction's slot", () => {
  const [ev] = decodeZkTx({ signature: "s", slot: 77, timestamp: 1, instructions: [ixFor("fill_close", addr(), addr())] }, PROGRAM, table);
  assert.equal(ev.slot, 77);
});

test("ZkBook: a settle is read only from an account created before it", async () => {
  for (const [life, side] of [[199n, "long"], [200n, null], [300n, null]]) {
    const { st, p } = known(life);
    const dir = mkdtempSync(join(tmpdir(), "zkbook-life-"));
    const file = join(dir, "book.json");
    const book = new ZkBook({ k: 3, file, closeState: async () => st });
    book.add([{ kind: "settle", signature: "s", ts: 1, slot: 200, market: addr(), account: addr(), p }]);
    await book.idle();
    assert.equal(JSON.parse(readFileSync(file, "utf8")).settled[0].side, side, `created in ${life}`);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ZkBook: a cached close goes when a later account is requested at the address", async () => {
  const { st, p } = known(100n);
  const market = addr(), account = addr();
  let gone = false;
  const dir = mkdtempSync(join(tmpdir(), "zkbook-life-"));
  const file = join(dir, "book.json");
  const book = new ZkBook({ k: 3, file, closeState: async () => (gone ? null : st) });
  book.add([{ kind: "fill_close", signature: "c", ts: 1, slot: 110, market, account }]);
  await book.idle();
  gone = true;
  book.add([{ kind: "request_open", signature: "o", ts: 2, slot: 150, market, account }]);
  book.add([{ kind: "settle", signature: "s", ts: 3, slot: 200, market, account, p }]);
  await book.idle();
  assert.equal(JSON.parse(readFileSync(file, "utf8")).settled[0].side, null);
  rmSync(dir, { recursive: true, force: true });
});

