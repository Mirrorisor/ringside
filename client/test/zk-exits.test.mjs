// Sealed stops plan PRs 0 and 2: exit hashing against the shared vectors, openings, storage and backup.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import crypto from "node:crypto";
import {
  exitLeaf, exitCommit, exitOpenings, commitFromOpening, exitCrossed, clampExits, newExits,
  saveExits, loadExits, forgetExits, encryptExitsBackup, openExitsBackup, leafPreimage, EXIT_DOWN, EXIT_UP, EXIT_LEAF_DOMAIN, EXIT_COMMIT_DOMAIN,
} from "../dist/zk/exits.js";
import { PublicKey } from "@solana/web3.js";
import { exitsBackupKey } from "../dist/zk/keys.js";

const file = JSON.parse(readFileSync(new URL("../../docs/exits-vectors.json", import.meta.url)));
const vectors = file.vectors;
const registry = JSON.parse(readFileSync(new URL("../../zk/spec/domains.json", import.meta.url)));
const memoKey = new Uint8Array(32).fill(7);
const unhex = (s) => Uint8Array.from(Buffer.from(s, "hex"));
const hex = (b) => Buffer.from(b).toString("hex");
const fromVec = (v) => ({ account: unhex(v.account), version: 1n, downQ64: BigInt(v.down_q64), upQ64: BigInt(v.up_q64), saltDown: unhex(v.salt_down), saltUp: unhex(v.salt_up) });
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

function kv() {
  const m = new Map();
  return { m, getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) };
}

test("both hashes are tagged with their own names from the domain registry", () => {
  for (const [name, arity] of [[EXIT_LEAF_DOMAIN, 4], [EXIT_COMMIT_DOMAIN, 2]]) {
    const entry = registry.find((d) => d.name === name);
    assert.deepEqual(entry, { name, arity, status: "reserved", hash: "sha256" });
  }
  assert.equal(file.leafDomain, EXIT_LEAF_DOMAIN);
  assert.equal(file.commitDomain, EXIT_COMMIT_DOMAIN);
  const e = fromVec(vectors[0]);
  const p = leafPreimage(e.account, EXIT_DOWN, e.downQ64, e.saltDown);
  assert.equal(Buffer.from(p.subarray(0, EXIT_LEAF_DOMAIN.length)).toString(), EXIT_LEAF_DOMAIN);
  assert.equal(p.length, EXIT_LEAF_DOMAIN.length + 32 + 1 + 16 + 32);
});

test("local storage holds only the encrypted form, and forget removes it", async () => {
  const s = kv(), e = fromVec(vectors[1]);
  await saveExits(s, e, memoKey);
  const all = [...s.m].flat().join();
  for (const plain of [vectors[1].salt_down, vectors[1].salt_up, vectors[1].down_q64, vectors[1].up_q64]) assert.ok(!all.includes(plain));
  const back = await loadExits(s, e.account, memoKey);
  assert.equal(back.status, "ok");
  assert.equal(back.exits.downQ64, e.downQ64); assert.equal(back.exits.version, 1n); assert.equal(hex(back.exits.saltUp), hex(e.saltUp));
  forgetExits(s, e.account);
  assert.deepEqual(await loadExits(s, e.account, memoKey), { status: "none" });
});

test("a backup opens with the same key and position only", async () => {
  const e = fromVec(vectors[0]);
  const blob = await encryptExitsBackup(e, memoKey);
  assert.equal((await openExitsBackup(blob, memoKey, e.account)).exits.upQ64, e.upQ64);
  assert.deepEqual(await openExitsBackup(blob, new Uint8Array(32).fill(8), e.account), { status: "cannot-open" });
  assert.deepEqual(await openExitsBackup(blob, memoKey, new Uint8Array(32).fill(9)), { status: "cannot-open" });
  for (const bad of ["", "{", "{}", '{"v":9}', '{"v":1,"iv":"zz","ct":""}'])
    assert.deepEqual(await openExitsBackup(bad, memoKey, e.account), { status: "cannot-open" }, bad);
});

test("the key is the exits backup key of that position", async () => {
  const e = fromVec(vectors[0]);
  const { iv, ct } = JSON.parse(await encryptExitsBackup(e, memoKey));
  const key = crypto.createDecipheriv("aes-256-gcm", exitsBackupKey(memoKey, new PublicKey(e.account)), unhex(iv));
  const all = unhex(ct);
  key.setAAD(Buffer.concat([Buffer.from("ringside-exits-backup-v1"), e.account]));
  key.setAuthTag(all.subarray(all.length - 16));
  assert.ok(Buffer.concat([key.update(all.subarray(0, all.length - 16)), key.final()]).includes(Buffer.from(e.saltDown)));
});

test("every backup has the same length, whatever the prices, the version or the exits set", async () => {
  const a = new Uint8Array(32).fill(4), MAX = (1n << 128n) - 1n;
  const shapes = [[0n, MAX], [0n, 110n * Q], [90n * Q, MAX], [150n * Q, 220n * Q], [90_000n * Q, 120_000n * Q], [1n, 2n], [MAX - 1n, MAX]];
  const sizes = new Set();
  for (const [d, u] of shapes)
    for (const previous of [0n, 10n ** 18n]) {
      const blob = await encryptExitsBackup(newExits(a, d, u, previous), memoKey);
      sizes.add(`${blob.length}/${JSON.parse(blob).ct.length}`);
    }
  assert.equal(sizes.size, 1, [...sizes].join(" "));
});

test("an older backup, or one the chain does not match, is reported as such and gives no exits", async () => {
  const a = new Uint8Array(32).fill(4);
  const first = newExits(a, 90n * Q, 110n * Q), second = newExits(a, 95n * Q, 110n * Q, first.version);
  assert.equal(first.version, 1n); assert.equal(second.version, 2n);
  const old = await encryptExitsBackup(first, memoKey), now = await encryptExitsBackup(second, memoKey);
  assert.deepEqual(await openExitsBackup(old, memoKey, a, { minVersion: 2n }), { status: "older", version: 1n });
  assert.equal((await openExitsBackup(now, memoKey, a, { minVersion: 2n })).status, "ok");
  const commit = await exitCommit(second);
  assert.deepEqual(await openExitsBackup(old, memoKey, a, { commit }), { status: "mismatch", version: 1n });
  assert.equal((await openExitsBackup(now, memoKey, a, { commit })).status, "ok");
});

test("saving never replaces newer exits, or an entry that cannot be opened", async () => {
  const s = kv(), a = new Uint8Array(32).fill(4);
  const first = newExits(a, 90n * Q, 110n * Q), second = newExits(a, 95n * Q, 110n * Q, first.version);
  await saveExits(s, second, memoKey);
  await assert.rejects(saveExits(s, first, memoKey), /newer/);
  await assert.rejects(saveExits(s, newExits(a, 1n, 2n, first.version), memoKey), /newer/);
  await saveExits(s, second, memoKey); // the same exits again
  const kept = [...s.m.values()][0];
  await assert.rejects(saveExits(s, newExits(a, 1n, 2n, 5n), new Uint8Array(32).fill(8)), /cannot be opened/);
  assert.equal([...s.m.values()][0], kept);
  assert.deepEqual(await loadExits(s, a, memoKey, { minVersion: 3n }), { status: "older", version: 2n });
});

test("clamping that would leave no gap between the exits is refused with its own message", () => {
  assert.throws(() => clampExits(50n, 60n, 80n, 120n), /same side of the watchtower band/);
  assert.throws(() => clampExits(130n, 140n, 80n, 120n), /same side of the watchtower band/);
});

test("the shared vectors agree with a second implementation that does not use exits.ts", () => {
  const le = (v) => { const b = Buffer.alloc(16); b.writeBigUInt64LE(BigInt.asUintN(64, BigInt(v))); b.writeBigUInt64LE(BigInt(v) >> 64n, 8); return b; };
  const sha = (...p) => crypto.createHash("sha256").update(Buffer.concat(p)).digest("hex");
  for (const v of vectors) {
    const leaf = (dir, price, salt) => sha(Buffer.from("ringside/zk/exitleaf/v1"), unhex(v.account), Buffer.from([dir]), le(price), unhex(salt));
    const d = leaf(0, v.down_q64, v.salt_down), u = leaf(1, v.up_q64, v.salt_up);
    assert.deepEqual([d, u, sha(Buffer.from("ringside/zk/exitcommit/v1"), unhex(d), unhex(u))], [v.leaf_down, v.leaf_up, v.exit_commit], v.name);
  }
});
