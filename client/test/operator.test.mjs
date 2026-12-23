import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ApprovedTree, poseidonTreeHash } from "../dist/operator/tree.js";
import { DEVNET_GENESIS_HASH } from "../dist/cluster.js";
import { canonicalList, checkList, listHash, parseList, treeFromList } from "../dist/operator/listfile.js";
import { ListOperator } from "../dist/operator/service.js";

const sha = (s) => BigInt("0x" + createHash("sha256").update(s).digest("hex").slice(0, 60));
const h2 = { leaf: async (a) => sha(`leaf:${a}`), node: async (a, b) => sha(`${a},${b}`) };
const config = { cluster: "devnet", pool: "Pool1111", setId: 0, windowSecs: 300, minBatch: 2 };

function harness(over = {}) {
  const log = [], posts = [], published = [];
  let t = 1_800_000_000;
  const deps = {
    config: { ...config, ...(over.config ?? {}) }, hash: h2, screen: over.screen,
    publish: async (bytes, hash) => { published.push({ bytes, hash }); },
    postRoot: over.postRoot ?? (async (root, hash) => { posts.push({ root, hash }); return "sig"; }),
    audit: (r) => log.push(r), now: () => t,
    env: { CLEAN_FUNDS_OPERATOR: "1" }, genesisHash: async () => DEVNET_GENESIS_HASH,
    signer: { signMessage: async () => new Uint8Array(64) },
    onChainListHash: async () => posts.at(-1)?.hash ?? null,
    save: async () => {},
  };
  return { deps, log, posts, published, advance: (s) => { t += s; } };
}
const dep = (i, label = BigInt(1000 + i)) => ({ depositIndex: BigInt(i), wallet: `Wallet${i}`, amount: 5_000_000n, label, slot: 10 + i });

async function verifyPath(tree, leaf, value, hash) {
  const { siblings, bits } = tree.path(leaf);
  let cur = value === 0n ? 0n : await hash.leaf(value);
  for (let l = 0; l < siblings.length; l++) cur = bits[l] ? await hash.node(siblings[l], cur) : await hash.node(cur, siblings[l]);
  return cur === tree.root();
}

test("approved tree: depth 20, paths check against the root, a removal zeroes a leaf, with the real Poseidon too", async () => {
  for (const hash of [h2, poseidonTreeHash]) {
    const t = await ApprovedTree.create(hash);
    const empty = t.root();
    assert.equal(await t.append(11n), 0);
    assert.equal(await t.append(22n), 1);
    assert.notEqual(t.root(), empty);
    assert.ok(await verifyPath(t, 1, 22n, hash));
    await t.set(0, 0n);
    assert.ok(await verifyPath(t, 0, 0n, hash));
    assert.ok(await verifyPath(t, 1, 22n, hash), "other leaves keep their paths");
    assert.equal(t.path(5).siblings.length, 20);
  }
  const t = await ApprovedTree.create(h2);
  await assert.rejects(t.set(2 ** 20, 1n), /range/);
});

test("operator: waits out the window, screens, and approves only in batches", async () => {
  const h = harness();
  const op = await ListOperator.create(h.deps);
  op.see(dep(0));
  assert.deepEqual(await op.step(), { screened: 0, refused: 0, approved: 0, held: 0, posted: false }, "inside the window");
  h.advance(300);
  const r1 = await op.step();
  assert.equal(r1.screened, 1);
  assert.equal(r1.held, 1, "one label is never approved alone");
  assert.equal(op.state(0n), "ready");
  op.see(dep(1));
  op.see(dep(1));
  h.advance(300);
  const r2 = await op.step();
  assert.equal(r2.approved, 2);
  assert.equal(r2.posted, true);
  assert.equal(h.posts.length, 1);
  assert.equal(h.published.length, 1, "the list is published before the root is posted");
  const list = parseList(h.published[0].bytes);
  assert.deepEqual(list.entries.map((e) => [e.leaf, e.depositIndex]), [[0, "0"], [1, "1"]]);
  assert.deepEqual(h.posts[0].hash, listHash(h.published[0].bytes));
  assert.deepEqual((await checkList(h.published[0].bytes, h.posts[0].hash, h.posts[0].root, h2)), { ok: true });
  assert.equal((await op.step()).posted, false, "no change, no new root");
});

test("operator: refusals, vendor errors and removals, all in the audit log", async () => {
  const answers = { Wallet0: { allowed: true }, Wallet1: { allowed: false, reason: "SANCTIONS" }, Wallet2: { allowed: true } };
  let down = true;
  const h = harness({ config: { minBatch: 1 }, screen: async (w) => { if (w === "Wallet2" && down) throw new Error("vendor down"); return answers[w]; } });
  const op = await ListOperator.create(h.deps);
  for (const i of [0, 1, 2]) op.see(dep(i));
  h.advance(300);
  const r = await op.step();
  assert.deepEqual([r.approved, r.refused], [1, 1]);
  assert.equal(op.state(1n), "refused");
  assert.equal(op.state(2n), "waiting", "a vendor error never approves");
  down = false;
  assert.equal((await op.step()).approved, 1);
  await op.remove(1000n, "STOLEN_FUNDS");
  await assert.rejects(op.remove(1001n, "STOLEN_FUNDS"), /not an approved/);
  const r3 = await op.step();
  assert.equal(r3.posted, true);
  const list = parseList(h.published.at(-1).bytes);
  const removed = list.entries.find((e) => e.depositIndex === "0");
  assert.equal(removed.reason, "STOLEN_FUNDS");
  assert.ok(removed.removedAt);
  const tree = await treeFromList(list, h2);
  assert.equal(tree.leaf(0), 0n);
  assert.equal(tree.root(), r3.root);
  assert.deepEqual(h.log.map((x) => x.event).filter((e) => e !== "seen"), ["screened", "screened", "screen-error", "approved", "posted", "screened", "approved", "posted", "removed", "posted"]);
  // Re-approving gives a new leaf and marks the old line.
  await op.reapprove(1000n);
  await op.step();
  const after = parseList(h.published.at(-1).bytes).entries.filter((e) => e.depositIndex === "0");
  assert.deepEqual(after.map((e) => [e.leaf, e.reason]), [[0, "REAPPROVED"], [2, null]]);
});

test("operator: a failed post is retried on the next step, and a snapshot restores the same root", async () => {
  let fail = true;
  const h = harness({ config: { minBatch: 1 }, postRoot: async () => { if (fail) throw new Error("rpc"); return "sig"; } });
  const op = await ListOperator.create(h.deps);
  op.see(dep(0));
  h.advance(300);
  await assert.rejects(op.step(), /rpc/);
  fail = false;
  const r = await op.step();
  assert.equal(r.posted, true);
  const again = await ListOperator.restore(h.deps, op.snapshot());
  assert.equal(canonicalList(again.list()).length, canonicalList(op.list()).length);
  assert.equal(again.list().root, op.list().root);
  assert.equal(again.state(0n), "approved");
});

test("list file: canonical bytes, strict parsing and the on-chain checks", async () => {
  const h = harness({ config: { minBatch: 1 } });
  const op = await ListOperator.create(h.deps);
  op.see(dep(0));
  h.advance(300);
  const { root } = await op.step();
  const bytes = h.published[0].bytes;
  assert.ok(!new TextDecoder().decode(bytes).includes(" "), "no spaces");
  assert.ok(new TextDecoder().decode(bytes).startsWith('{"version":1,"cluster":"devnet","pool":"Pool1111","setId":0,"root":'));
  assert.equal((await checkList(bytes, new Uint8Array(32), root, h2)).problem, "hash");
  const bad = new TextEncoder().encode(new TextDecoder().decode(bytes).replace('"reason":null', '"reason":"MAYBE"'));
  assert.throws(() => parseList(bad), /reason/);
  assert.equal((await checkList(bad, listHash(bad), root, h2)).ok, false);
});

test("vendor over HTTP: a usable answer passes through, anything else throws so the deposit waits", async () => {
  const { httpVendorScreen } = await import("../dist/operator/service.js");
  const fake = (status, body) => async (url, init) => { assert.deepEqual(JSON.parse(init.body), { addresses: ["W1"] }); return new Response(JSON.stringify(body), { status }); };
  assert.deepEqual(await httpVendorScreen("https://v", "k", fake(200, { allowed: false, reason: "SANCTIONS" }))("W1"), { allowed: false, reason: "SANCTIONS" });
  assert.deepEqual(await httpVendorScreen("https://v", "k", fake(200, { allowed: true, reason: "made-up" }))("W1"), { allowed: true });
  await assert.rejects(httpVendorScreen("https://v", "k", fake(500, { allowed: true }))("W1"));
  await assert.rejects(httpVendorScreen("https://v", "k", fake(200, { ok: 1 }))("W1"));
});
