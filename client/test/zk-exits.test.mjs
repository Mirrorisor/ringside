// Sealed stops plan PRs 0 and 2: exit hashing against the shared vectors, openings, storage and backup.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  exitLeaf, exitCommit, exitOpenings, commitFromOpening, exitCrossed, clampExits, newExits,
  saveExits, loadExits, forgetExits, encryptExitsBackup, decryptExitsBackup, EXIT_DOWN, EXIT_UP,
} from "../dist/zk/exits.js";

const vectors = JSON.parse(readFileSync(new URL("../../docs/exits-vectors.json", import.meta.url))).vectors;
const unhex = (s) => Uint8Array.from(Buffer.from(s, "hex"));
const hex = (b) => Buffer.from(b).toString("hex");
const fromVec = (v) => ({ account: unhex(v.account), downQ64: BigInt(v.down_q64), upQ64: BigInt(v.up_q64), saltDown: unhex(v.salt_down), saltUp: unhex(v.salt_up) });
const Q = 1n << 64n;

test("leaves and exit_commit match the shared vectors", async () => {
  for (const v of vectors) {
    const e = fromVec(v);
    assert.equal(hex(await exitLeaf(e.account, EXIT_DOWN, e.downQ64, e.saltDown)), v.leaf_down, v.name);
    assert.equal(hex(await exitLeaf(e.account, EXIT_UP, e.upQ64, e.saltUp)), v.leaf_up, v.name);
    assert.equal(hex(await exitCommit(e)), v.exit_commit, v.name);
  }
});

test("each opening rebuilds the commit, and a wrong salt or price does not", async () => {
  const e = fromVec(vectors[0]);
  const c = hex(await exitCommit(e));
  const { down, up } = await exitOpenings(e);
  assert.equal(hex(await commitFromOpening(e.account, down)), c);
  assert.equal(hex(await commitFromOpening(e.account, up)), c);
  assert.notEqual(hex(await commitFromOpening(e.account, { ...down, priceQ64: down.priceQ64 + 1n })), c);
  assert.notEqual(hex(await commitFromOpening(e.account, { ...up, salt: new Uint8Array(32) })), c);
  assert.notEqual(hex(await commitFromOpening(new Uint8Array(32).fill(5), down)), c);
});

test("crossing rule and clamping", () => {
  assert.ok(exitCrossed(EXIT_DOWN, 90n, 90n) && exitCrossed(EXIT_DOWN, 90n, 89n) && !exitCrossed(EXIT_DOWN, 90n, 91n));
  assert.ok(exitCrossed(EXIT_UP, 110n, 110n) && exitCrossed(EXIT_UP, 110n, 111n) && !exitCrossed(EXIT_UP, 110n, 109n));
  assert.deepEqual(clampExits(50n, 200n, 80n, 120n), { downQ64: 80n, upQ64: 120n });
  assert.deepEqual(clampExits(90n, 110n, 80n, 120n), { downQ64: 90n, upQ64: 110n });
});

test("bad inputs are refused", async () => {
  const e = fromVec(vectors[0]);
  await assert.rejects(exitCommit({ ...e, downQ64: e.upQ64 }), /below/);
  await assert.rejects(exitLeaf(new Uint8Array(31), EXIT_DOWN, 1n, e.saltDown), /32 bytes/);
  await assert.rejects(exitLeaf(e.account, EXIT_DOWN, -1n, e.saltDown), /range/);
  await assert.rejects(exitLeaf(e.account, EXIT_DOWN, 1n << 128n, e.saltDown), /range/);
});

test("new exits get fresh salts, so a change makes a different commit", async () => {
  const a = new Uint8Array(32).fill(4);
  const x = newExits(a, 90n * Q, 110n * Q), y = newExits(a, 90n * Q, 110n * Q);
  assert.notEqual(hex(x.saltDown), hex(y.saltDown));
  assert.notEqual(hex(await exitCommit(x)), hex(await exitCommit(y)));
});

test("local storage round trip and forget", () => {
  const m = new Map(); const kv = { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) };
  const e = fromVec(vectors[1]);
  saveExits(kv, e);
  const back = loadExits(kv, e.account);
  assert.equal(back.downQ64, e.downQ64); assert.equal(hex(back.saltUp), hex(e.saltUp));
  forgetExits(kv, e.account);
  assert.equal(loadExits(kv, e.account), null);
});

test("exits are recovered from the encrypted backup, and only with the right key", async () => {
  const e = fromVec(vectors[1]);
  const key = new Uint8Array(32).fill(7);
  const blob = await encryptExitsBackup(e, key);
  assert.ok(!blob.includes(vectors[1].salt_down) && !blob.includes(vectors[1].down_q64));
  const back = await decryptExitsBackup(blob, key);
  assert.equal(hex(await exitCommit(back)), vectors[1].exit_commit);
  await assert.rejects(decryptExitsBackup(blob, new Uint8Array(32).fill(8)), /could not be opened/);
});
