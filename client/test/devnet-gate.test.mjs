// A devnet-only service keeps asking the RPC which cluster it serves (AG-L2), and a failed read at start disables only what needs devnet (I8).
import test from "node:test";
import assert from "node:assert/strict";
import { devnetGate } from "../dist/devnet-gate.js";
import { MAINNET_GENESIS_HASH, DEVNET_GENESIS_HASH } from "../dist/cluster.js";

async function gate(first) {
  let answer = first;
  const g = await devnetGate(async () => { if (answer === null) throw new Error("down"); return answer; }, { everyMs: 1_000_000, log: () => {} });
  return { g, set: async (a) => { answer = a; await g.check(); return g.ok(); } };
}

test("on devnet it is open; another cluster closes it at once; three failed reads in a row close it", async () => {
  const { g, set } = await gate(DEVNET_GENESIS_HASH);
  assert.deepEqual([g.ok(), g.first], [true, "devnet"]);
  assert.equal(await set(MAINNET_GENESIS_HASH), false);
  assert.equal(await set(null), false, "a failed read never opens it");
  assert.equal(await set(DEVNET_GENESIS_HASH), true);
  assert.equal(await set("SomeOtherGenesis"), false);
  assert.equal(await set(DEVNET_GENESIS_HASH), true);
  assert.equal(await set(null), true);
  assert.equal(await set(null), true);
  assert.equal(await set(null), false);
  assert.equal(await set(DEVNET_GENESIS_HASH), true);
  g.stop();
});

test("a failed read at start leaves it closed until the RPC answers devnet", async () => {
  const { g, set } = await gate(null);
  assert.deepEqual([g.ok(), g.first], [false, "unreadable"]);
  assert.equal(await set(DEVNET_GENESIS_HASH), true);
  g.stop();
});

test("a read that hangs counts as failed", async () => {
  const g = await devnetGate(() => new Promise(() => {}), { everyMs: 1_000_000, timeoutMs: 20, log: () => {} });
  assert.deepEqual([g.ok(), g.first], [false, "unreadable"]);
  g.stop();
});
