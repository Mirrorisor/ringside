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
const curve = (extra = {}) => ({ key: addr(4), mint: MINT, creator: CREATOR, openingStatus: OPENING_CROSSED, windowEndSlot: 0n, devDepositLamports: 0n, complete: false, ...extra });
const deposit = (i) => ({ key: addr(10_000 + i), mint: MINT, buyer: addr(20_000 + i), lamports: 1n, claimed: false, limitStep: 0 });
const claimsIn = (ixs) => ixs.filter((i) => i.programAddress === LAUNCH_PROGRAM && i.accounts.length === 10).map((i) => i.accounts[4].address);
const createsIn = (ixs) => ixs.filter((i) => i.programAddress === ATA_PROGRAM);

/** A chain of `deposits`; `fails(ixs)` rejects a transaction, `gone` names buyers with no token account. */
function world({ deposits, curves = [curve()], fails = () => false, gone = () => false }) {
  const w = { sends: [], now: 1_000_000, deposits, gone: new Set(), inFlight: 0, maxInFlight: 0 };
  w.io = {
    scan: async () => ({ curves, deposits: w.deposits, slot: 1_000n }),
    recipients: async () => ({ fee: addr(5), insurance: addr(6) }),
    missingAccounts: async (accounts) => {
      const absent = new Set(await Promise.all(w.deposits.filter((d) => gone(d)).map((d) => ata(d.buyer, d.mint))));
      return new Set(accounts.filter((a) => absent.has(a)));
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
