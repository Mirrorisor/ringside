// The keeper's opening crank: its own loop beside the main one, bounded work per pass, backoff per
// deposit and a capped spend on token accounts. Everything is a stub: nothing is sent anywhere.
import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddressDecoder } from "@solana/kit";
import { OpeningCrank } from "../dist/openingcrank.js";
import { OPENING_CROSSED, OPENING_WINDOW, createAtaIdempotentIx } from "../dist/opening.js";
import { ATA_PROGRAM, LAUNCH_PROGRAM, ata } from "../dist/graduation.js";
import { Keeper } from "../dist/keeper.js";

const addr = (n) => { const b = new Uint8Array(32); new DataView(b.buffer).setUint32(0, n); b[31] = 1; return getAddressDecoder().decode(b); };
const MINT = addr(1), CALLER = addr(2), CREATOR = addr(3);
const OTHER = addr(99);
const curve = (extra = {}) => ({ key: addr(4), mint: MINT, creator: CREATOR, openingStatus: OPENING_CROSSED, windowEndSlot: 0n, openedSlot: 0n, devDepositLamports: 0n, complete: false, ...extra });
const deposit = (i) => ({ key: addr(10_000 + i), mint: MINT, buyer: addr(20_000 + i), lamports: 1n, claimed: false, limitStep: 0 });
const claimsIn = (ixs) => ixs.filter((i) => i.programAddress === LAUNCH_PROGRAM && i.accounts.length === 10).map((i) => i.accounts[4].address);
const createsIn = (ixs) => ixs.filter((i) => i.programAddress === ATA_PROGRAM);

/** A chain of `deposits`; `fails(ixs)` rejects a transaction, `gone` names buyers with no token account. */
function world({ deposits, curves = [curve()], fails = () => false, gone = () => false, foreign = () => false }) {
  const w = { sends: [], now: 1_000_000, slot: 1_000n, paused: false, deposits, inFlight: 0, maxInFlight: 0 };
  const atas = new Map();
  w.io = {
    scan: async () => ({ curves, deposits: w.deposits, slot: w.slot }),
    recipients: async () => ({ fee: addr(5), insurance: addr(6), paused: w.paused }),
    // Who each token account belongs to; null where there is none.
    tokenOwners: async (accounts) => {
      for (const d of w.deposits) if (!atas.has(d.key)) atas.set(d.key, await ata(d.buyer, d.mint));
      const by = new Map(w.deposits.map((d) => [atas.get(d.key), d]));
      return accounts.map((a) => { const d = by.get(a); return !d || gone(d) ? null : foreign(d) ? OTHER : d.buyer; });
    },
    send: async (ixs) => {
      w.sends.push(ixs);
      w.maxInFlight = Math.max(w.maxInFlight, ++w.inFlight);
      await new Promise((r) => setImmediate(r));
      w.inFlight--;
      if (fails(ixs)) throw new Error("refused");
      const paid = new Set(claimsIn(ixs));
      w.deposits = w.deposits.filter((d) => !paid.has(d.buyer));
    },
  };
  w.crank = (opts = {}) => new OpeningCrank(w.io, CALLER, { now: () => w.now, log: () => {}, ...opts });
  w.passes = async (crank, n, everyMs = 10_000) => {
    const sizes = [];
    for (let i = 0; i < n; i++) { const before = w.sends.length; await crank.pass(); sizes.push(w.sends.length - before); w.now += everyMs; }
    return sizes;
  };
  return w;
}

test("claims go out grouped, with a bounded number in flight and a cap on sends per pass", async () => {
  const w = world({ deposits: Array.from({ length: 300 }, (_, i) => deposit(i)) });
  const sizes = await w.passes(w.crank({ maxSends: 20, concurrency: 4 }), 3);
  assert.deepEqual(sizes, [20, 20, 10], "300 claims, 6 to a transaction");
  assert.ok(w.maxInFlight > 1 && w.maxInFlight <= 4, `${w.maxInFlight} in flight`);
  assert.equal(w.deposits.length, 0);
});

test("1,000 failing deposits: every pass is capped and later passes send almost nothing", async () => {
  const w = world({ deposits: Array.from({ length: 1000 }, (_, i) => deposit(i)), fails: () => true });
  const crank = w.crank({ maxSends: 50 });
  const sizes = await w.passes(crank, 300);
  assert.ok(Math.max(...sizes) <= 50, `${Math.max(...sizes)} sends in one pass`);
  const late = sizes.slice(-30).reduce((a, b) => a + b, 0) / 30;
  assert.ok(late < 8, `${late} sends a pass, long after every deposit has failed`);
});

test("a failed group is retried one claim at a time and never split again; the others are not held up", async () => {
  const bad = deposit(3);
  const w = world({ deposits: Array.from({ length: 12 }, (_, i) => deposit(i)), fails: (ixs) => claimsIn(ixs).includes(bad.buyer) });
  const crank = w.crank();
  await w.passes(crank, 1);
  assert.deepEqual(w.deposits.map((d) => d.buyer), [bad.buyer]);
  const after = w.sends.length;
  await w.passes(crank, 100);
  const retries = w.sends.slice(after);
  assert.ok(retries.length >= 1 && retries.length <= 6, `${retries.length} retries in 1,000 s: the backoff grows`);
  assert.ok(retries.every((ixs) => claimsIn(ixs).length === 1));
});

test("never two passes at once", async () => {
  const w = world({ deposits: [deposit(0)] });
  const crank = w.crank();
  await Promise.all([crank.pass(), crank.pass(), crank.pass()]);
  assert.equal(w.sends.length, 1);
});

test("a missing token account is recreated once per deposit, and only a few in a pass", async () => {
  const all = Array.from({ length: 10 }, (_, i) => deposit(i));
  const w = world({ deposits: all, gone: () => true, fails: () => false });
  await w.passes(w.crank({ maxCreates: 3 }), 1);
  assert.equal(w.sends.filter((s) => createsIn(s).length).length, 3, "three rents this pass");
  assert.ok(w.sends.every((s) => createsIn(s).length === 1 && claimsIn(s).length === 1), "create and claim in one transaction; no claim that cannot pay is sent");

  // The owner closes it again and the deposit is still there: the keeper does not pay a second time.
  const one = world({ deposits: [deposit(0)], gone: () => true });
  const crank = one.crank();
  await crank.pass();
  one.deposits = [deposit(0)];
  const before = one.sends.length;
  await one.passes(crank, 50);
  assert.equal(one.sends.length, before, "nothing more is sent");
});

test("the spend on token accounts is also capped per hour", async () => {
  const w = world({ deposits: Array.from({ length: 100 }, (_, i) => deposit(i)), gone: () => true });
  const crank = w.crank({ maxCreates: 3, maxCreatesPerHour: 7 });
  await w.passes(crank, 10);
  assert.equal(w.sends.flatMap(createsIn).length, 7);
  w.now += 3_600_000;
  await w.passes(crank, 1);
  assert.equal(w.sends.flatMap(createsIn).length, 10);
});

test("the create instruction is the idempotent one, paid by the caller", async () => {
  const ix = await createAtaIdempotentIx(CALLER, CREATOR, MINT);
  assert.equal(ix.programAddress, ATA_PROGRAM);
  assert.deepEqual([...ix.data], [1]);
  assert.deepEqual(ix.accounts.slice(0, 4).map((a) => a.address), [CALLER, await ata(CREATOR, MINT), CREATOR, MINT]);
});

test("a due cross and the creator's claim are sent, and back off too", async () => {
  const w = world({ deposits: [], curves: [curve({ openingStatus: OPENING_WINDOW, devDepositLamports: 5n })], fails: () => true });
  const results = [];
  w.io.result = (key, ok) => results.push([key, ok]);
  const crank = w.crank();
  await crank.pass();
  assert.equal(w.sends.length, 2);
  assert.deepEqual(results.map(([k, ok]) => [k.split(":")[0], ok]).sort(), [["cross", false], ["devclaim", false]]);
  await crank.pass();
  assert.equal(w.sends.length, 2, "backed off");
});

/** A keeper over an RPC stub that records what it is asked. */
function stubKeeper() {
  const asked = [];
  const rpc = new Proxy({}, { get: (_, method) => (...args) => ({ send: async () => { asked.push({ method, args }); return method === "getSlot" ? 1n : []; } }) });
  const keeper = new Keeper(rpc, {}, { address: CALLER }, MINT);
  keeper.steps = new Set(["opening"]);
  return { keeper, asked };
}

test("the keeper's main loop does none of the opening work", async () => {
  const { keeper, asked } = stubKeeper();
  await keeper.tick();
  assert.ok(!asked.some((a) => JSON.stringify(a.args, (_, v) => (typeof v === "bigint" ? String(v) : v)).includes('"dataSize"')), "no deposit scan in a tick");
});

test("the keeper's opening loop runs beside the main loop: a send that hangs stops nothing", async () => {
  const { keeper } = stubKeeper();
  let sends = 0;
  const w = world({ deposits: [deposit(0)] });
  w.io.send = () => { sends++; return new Promise(() => {}); };
  const stop = keeper.startOpeningLoop(w.crank(), 1);
  await keeper.tick();
  await new Promise((r) => setTimeout(r, 20));
  await keeper.tick();
  stop();
  assert.equal(sends, 1, "one pass is still waiting and no second one started");
});

// ---- token accounts that belong to someone else ----
const buyersOf = (ds) => new Set(ds.map((d) => d.buyer));
const many = (from, n, extra = {}) => Array.from({ length: n }, (_, i) => ({ ...deposit(from + i), ...extra }));
/** A batch that has just crossed: its curve is in the sell pause. */
const pausing = () => curve({ openedSlot: 900n });

for (const [honest, bad] of [[600, 0], [500, 100], [200, 1000]]) {
  test(`${honest} honest claims and ${bad} to a token account given away: the honest ones are paid well inside the pause`, async () => {
    // The bad ones first, and spread among the honest ones, as account order may have them.
    const good = many(0, honest), spoiled = many(honest, bad);
    const all = [...spoiled, ...good].sort((a, b) => (a.key < b.key ? -1 : 1));
    const isBad = buyersOf(spoiled);
    const w = world({ deposits: all, curves: [pausing()], foreign: (d) => isBad.has(d.buyer), fails: (ixs) => claimsIn(ixs).some((b) => isBad.has(b)) });
    const crank = w.crank();
    await w.passes(crank, 3);
    assert.equal(w.deposits.filter((d) => !isBad.has(d.buyer)).length, 0, "all paid within three passes (30 s)");
    assert.ok(w.sends.every((ixs) => claimsIn(ixs).every((b) => !isBad.has(b))), "nothing is sent for an account that cannot be paid into");
    assert.ok(w.maxInFlight <= 4);
  });
}

test("a token account given back is paid once its backoff is over", async () => {
  let given = true;
  const w = world({ deposits: [deposit(0)], foreign: () => given });
  const crank = w.crank();
  await w.passes(crank, 2);
  assert.equal(w.sends.length, 0);
  given = false;
  await w.passes(crank, 10);
  assert.equal(w.sends.length, 1);
});

test("the send cap is higher while a batch is in its sell pause, and only then", async () => {
  const during = world({ deposits: many(0, 1200), curves: [pausing()] });
  assert.deepEqual(await during.passes(during.crank({ maxSends: 20, maxSendsInPause: 120 }), 1), [120]);
  const after = world({ deposits: many(0, 1200), curves: [curve({ openedSlot: 700n })] });
  assert.deepEqual(await after.passes(after.crank({ maxSends: 20, maxSendsInPause: 120 }), 1), [20]);
});

test("the claims of a failed group wait behind the groups not tried yet", async () => {
  const all = many(0, 60).sort((a, b) => (a.buyer < b.buyer ? -1 : 1));
  const bad = all[0];
  const w = world({ deposits: all, fails: (ixs) => claimsIn(ixs).includes(bad.buyer) });
  await w.passes(w.crank({ concurrency: 1 }), 1);
  const sizes = w.sends.map((ixs) => claimsIn(ixs).length);
  assert.deepEqual(sizes.slice(0, 10), Array(10).fill(6), "every group first");
  assert.deepEqual(sizes.slice(10), Array(6).fill(1));
});

// ---- a paused program ----
test("while the program is paused nothing is sent and nothing counts as a failure; it resumes at once", async () => {
  let refuse = true;
  const w = world({ deposits: [deposit(0)], curves: [curve({ openingStatus: OPENING_WINDOW })], fails: () => refuse });
  const results = [];
  w.io.result = (key, ok) => results.push(ok);
  const crank = w.crank();
  w.paused = true;
  await w.passes(crank, 100, 60_000);
  assert.deepEqual([w.sends.length, results.length], [0, 0]);
  w.paused = false;
  refuse = false;
  await w.passes(crank, 1);
  assert.equal(w.deposits.length, 0);
});

test("a send refused because the pause began under it is not a failure either", async () => {
  const w = world({ deposits: [deposit(0)], curves: [curve({ openingStatus: OPENING_WINDOW })] });
  const send = w.io.send;
  const results = [];
  w.io.result = (key, ok) => results.push(ok);
  w.io.send = async () => { throw Object.assign(new Error("simulation failed"), { context: { logs: ["Program log: AnchorError occurred. Error Code: Paused. Error Number: 6000."] } }); };
  const crank = w.crank();
  await crank.pass();
  assert.deepEqual(results, []);
  w.io.send = send;
  w.now += 1_000;
  await crank.pass();
  assert.equal(w.deposits.length, 0, "no backoff to sit out");
});

test("backoffs built up before a pause are dropped when it is lifted", async () => {
  let refuse = true;
  const w = world({ deposits: [deposit(0)], fails: () => refuse });
  const crank = w.crank();
  await w.passes(crank, 10, 3_600_000);
  w.paused = true;
  await crank.pass();
  w.paused = false;
  refuse = false;
  w.now += 1_000;
  await crank.pass();
  assert.equal(w.deposits.length, 0);
});

// ---- the allowance for recreating token accounts ----
const mintOf = (ixs) => createsIn(ixs)[0].accounts[3].address;

test("one coin cannot use up the allowance: coins take turns", async () => {
  const OTHER_MINT = addr(7);
  const block = many(0, 100), honest = many(100, 5, { mint: OTHER_MINT });
  const w = world({ deposits: [...block, ...honest], curves: [curve(), curve({ key: addr(8), mint: OTHER_MINT })], gone: () => true });
  await w.passes(w.crank(), 4);
  const paid = w.sends.filter((s) => createsIn(s).length);
  assert.equal(paid.filter((s) => mintOf(s) === OTHER_MINT).length, 5, "all five within four passes");
});

test("one block of accounts cannot use up the allowance: depositors are not taken in account order", async () => {
  const block = many(0, 100), honest = many(100, 20);
  let seed = 1;
  const random = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
  const w = world({ deposits: [...block, ...honest], gone: () => true });
  await w.passes(w.crank({ random }), 12);
  const wanted = buyersOf(honest);
  const served = w.sends.flatMap(claimsIn).filter((b) => wanted.has(b)).length;
  assert.equal(w.sends.flatMap(createsIn).length, 30, "the total cap stands");
  assert.ok(served >= 1, "some of those listed last are served in the first hour");
});

test("the keeper reads the pause from the launch global and clears the creator-claim alert like the cross one", async () => {
  const global = Buffer.alloc(160);
  global[158] = 1;
  const rpc = new Proxy({}, { get: () => () => ({ send: async () => ({ value: { data: [global.toString("base64"), "base64"] } }) }) });
  const keeper = new Keeper(rpc, {}, { address: CALLER }, MINT);
  const io = keeper.openingIO();
  assert.equal((await io.recipients()).paused, true);
  global[158] = 0;
  assert.equal((await io.recipients()).paused, false);
  io.result(`devclaim:${MINT}`, false, "refused");
  io.result(`cross:${MINT}`, false, "refused");
  io.planned({ cross: [], claims: [], devClaims: [] });
  assert.deepEqual([...keeper.crankFailures].map(([, v]) => v.count), [0, 0]);
});

test("the keeper asks who owns each token account", async () => {
  const owner = Buffer.alloc(32, 7);
  const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
  const rpc = new Proxy({}, { get: () => () => ({ send: async () => ({ value: [{ owner: TOKEN, data: [owner.toString("base64"), "base64"] }, null, { owner: "11111111111111111111111111111111", data: ["", "base64"] }] }) }) });
  const io = new Keeper(rpc, {}, { address: CALLER }, MINT).openingIO();
  assert.deepEqual(await io.tokenOwners([addr(1), addr(2), addr(3)]), [getAddressDecoder().decode(owner), null, null]);
});
