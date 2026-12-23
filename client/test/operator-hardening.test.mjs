// The list operator on top of main: tagged tree hashes, off unless asked for and devnet only, one canonical list encoding,
// signed statements, no going back to an older list, and careful handling of the key and the files.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";
import { ApprovedTree, poseidonTreeHash } from "../dist/operator/tree.js";
import { canonicalList, listHash, parseList } from "../dist/operator/listfile.js";
import { httpVendorScreen, ListOperator } from "../dist/operator/service.js";
import { kuboPublisher, publishList } from "../dist/operator/publish.js";
import { fileKey } from "../dist/operator/keystore.js";
import { signStatement, statementBytes, verifyStatement } from "../dist/operator/statement.js";
import { fileStore } from "../dist/operator/store.js";
import { poseidon } from "../dist/zk/field.js";
import { FIELD_P } from "../dist/zk/field.js";
import { DEVNET_GENESIS_HASH, MAINNET_GENESIS_HASH } from "../dist/cluster.js";

const sha = (s) => BigInt("0x" + createHash("sha256").update(s).digest("hex").slice(0, 60));
const hash = { leaf: async (a) => sha(`leaf:${a}`), node: async (a, b) => sha(`node:${a},${b}`) };
const tmp = () => mkdtempSync(join(tmpdir(), "operator-"));
const keyFile = (dir = tmp()) => {
  const kp = Keypair.generate(), path = join(dir, "postman.json");
  writeFileSync(path, JSON.stringify([...kp.secretKey]), { mode: 0o600 });
  return { kp, path };
};

function harness(over = {}) {
  const posts = [], published = [], saved = [], log = [];
  const clock = { t: 1_800_000_000 };
  const { kp, path } = keyFile();
  const deps = {
    env: { CLEAN_FUNDS_OPERATOR: "1" },
    genesisHash: async () => DEVNET_GENESIS_HASH,
    config: { cluster: "devnet", pool: "Pool1111", setId: 0, windowSecs: 0, minBatch: 1 },
    hash,
    signer: fileKey(path, "devnet"),
    publish: async (bytes, h, statement) => { published.push({ bytes, hash: h, statement }); },
    postRoot: async (root, h) => { posts.push({ root, hash: h }); return "sig"; },
    onChainListHash: async () => posts.at(-1)?.hash ?? null,
    save: async (s) => { saved.push(s); },
    audit: (r) => log.push(r),
    now: () => clock.t,
    ...over,
  };
  return { deps, posts, published, saved, log, clock, kp };
}
const dep = (i, label = BigInt(1000 + i)) => ({ depositIndex: BigInt(i), wallet: `Wallet${i}`, amount: 5n, label, slot: i });

test("tree: leaves and inner nodes are hashed in their own registry domains, the same as the spec's Poseidon", async () => {
  const spec = await import("../../zk/spec/poseidon.mjs");
  const h = poseidonTreeHash;
  assert.equal(await h.leaf(7n), spec.poseidon("ringside/zk/approvedleaf/v1", [7n]));
  assert.equal(await h.node(7n, 8n), spec.poseidon("ringside/zk/approvednode/v1", [7n, 8n]));
  assert.notEqual(await h.node(7n, 8n), await poseidon("ringside/zk/nullifier/v1", [7n, 8n]));
  const t = await ApprovedTree.create(h, 2);
  await t.set(0, 7n);
  const z = await h.node(0n, 0n);
  assert.equal(t.root(), await h.node(await h.node(await h.leaf(7n), 0n), z));
  assert.equal(t.leaf(0), await h.leaf(7n), "a label is hashed before it enters the tree");
  await assert.rejects(t.set(1, FIELD_P), /label/);
  await assert.rejects(t.set(1, -1n), /label/);
});

test("operator: off unless CLEAN_FUNDS_OPERATOR=1", async () => {
  for (const env of [{}, { CLEAN_FUNDS_OPERATOR: "true" }]) await assert.rejects(ListOperator.create(harness({ env }).deps), /CLEAN_FUNDS_OPERATOR/);
  const had = process.env.CLEAN_FUNDS_OPERATOR;
  delete process.env.CLEAN_FUNDS_OPERATOR;
  try {
    await assert.rejects(ListOperator.create(harness({ env: undefined }).deps), /CLEAN_FUNDS_OPERATOR/);
  } finally { if (had !== undefined) process.env.CLEAN_FUNDS_OPERATOR = had; }
});

test("operator: devnet only, as declared and as the RPC says, checked again before every publication", async () => {
  await assert.rejects(ListOperator.create(harness({ config: { cluster: "mainnet", pool: "P", setId: 0, windowSecs: 0, minBatch: 1 } }).deps), /devnet only/);
  await assert.rejects(ListOperator.create(harness({ genesisHash: async () => MAINNET_GENESIS_HASH }).deps), /devnet only/);
  let genesis = DEVNET_GENESIS_HASH;
  const h = harness({ genesisHash: async () => genesis });
  const op = await ListOperator.create(h.deps);
  op.see(dep(0));
  genesis = MAINNET_GENESIS_HASH;
  await assert.rejects(op.step(), /devnet only/);
  assert.equal(h.published.length + h.posts.length, 0);
});

test("operator: a label outside the field or a bad deposit index is not taken", async () => {
  const h = harness();
  const op = await ListOperator.create(h.deps);
  for (const [i, label] of [[0n, FIELD_P], [1n, -1n], [1n << 64n, 5n], [-1n, 6n]]) {
    op.see({ ...dep(0), depositIndex: i, label });
    assert.equal(op.state(i), undefined, `${i} ${label}`);
  }
});

test("operator: a removal made while a list is being published goes into the next one", async () => {
  let release, entered;
  const inPublish = new Promise((r) => { entered = r; });
  let block = false;
  const h = harness();
  const publish = h.deps.publish;
  h.deps.publish = async (...a) => { if (block) { block = false; entered(); await new Promise((r) => { release = r; }); } await publish(...a); };
  const op = await ListOperator.create(h.deps);
  op.see(dep(0));
  await op.step();
  op.see(dep(1));
  block = true;
  const stepping = op.step();
  await inPublish;
  const removing = op.remove(1000n, "STOLEN_FUNDS");
  release();
  await Promise.all([stepping, removing]);
  assert.equal((await op.step()).posted, true);
  assert.equal(parseList(h.published.at(-1).bytes).entries[0].reason, "STOLEN_FUNDS");
  await assert.rejects(op.remove(1001n, "MAYBE"), /reason/);
  await assert.rejects(op.remove(1001n, "REAPPROVED"), /reason/);
});

test("operator: a removal and an unposted change survive a restart", async () => {
  let fail = false;
  const h = harness();
  const post = h.deps.postRoot;
  h.deps.postRoot = async (...a) => { if (fail) throw new Error("rpc"); return post(...a); };
  const op = await ListOperator.create(h.deps);
  op.see(dep(0));
  await op.step();
  await op.remove(1000n, "LEGAL_ORDER");
  const again = await ListOperator.restore(h.deps, h.saved.at(-1));
  assert.equal(again.state(0n), "removed");
  fail = true;
  await assert.rejects(again.step(), /rpc/);
  fail = false;
  const third = await ListOperator.restore(h.deps, h.saved.at(-1));
  assert.equal((await third.step()).posted, true);
});

test("operator: a state older than what the chain holds posts nothing", async () => {
  const h = harness();
  const op = await ListOperator.create(h.deps);
  op.see(dep(0));
  await op.step();
  const old = op.snapshot();
  await op.remove(1000n, "STOLEN_FUNDS");
  await op.step();
  const posted = h.posts.length;
  const stale = await ListOperator.restore(h.deps, old);
  stale.see(dep(1));
  await assert.rejects(stale.step(), /older/);
  const empty = await ListOperator.create(h.deps);
  empty.see(dep(2));
  await assert.rejects(empty.step(), /older/);
  assert.equal(h.posts.length, posted);
});

test("operator: a post that landed but reported failure does not block later ones", async () => {
  let lose = false;
  const h = harness();
  const post = h.deps.postRoot;
  h.deps.postRoot = async (...a) => { const s = await post(...a); if (lose) throw new Error("timeout"); return s; };
  const op = await ListOperator.create(h.deps);
  lose = true;
  op.see(dep(0));
  await assert.rejects(op.step(), /timeout/);
  h.deps.publish = async () => { throw new Error("down"); };
  await assert.rejects(op.step(), /down/);
  h.deps.publish = async () => {};
  lose = false;
  assert.equal((await op.step()).posted, true);
});

test("operator: each publication carries a signed statement, renewed before it expires without a new root", async () => {
  const h = harness();
  const op = await ListOperator.create(h.deps);
  op.see(dep(0));
  await op.step();
  const want = { signer: h.kp.publicKey, cluster: "devnet", pool: "Pool1111", setId: 0, now: h.clock.t };
  const first = verifyStatement(h.published[0].statement, { ...want, listHash: h.published[0].hash });
  assert.equal(first.ok, true, first.problem);
  assert.equal((await op.step()).posted, false);
  assert.equal(h.published.length, 1);
  h.clock.t += 13 * 3_600;
  assert.equal((await op.step()).posted, false);
  assert.equal(h.published.length, 2);
  assert.equal(h.posts.length, 1);
  assert.deepEqual(h.published[1].bytes, h.published[0].bytes, "the same list, whose hash is on chain");
  const second = verifyStatement(h.published[1].statement, { ...want, now: h.clock.t, minSequence: first.statement.sequence + 1, listHash: h.published[0].hash });
  assert.equal(second.ok, true, second.problem);
});

test("statement: binds version, network, pool, set, sequence, list, root and expiry", async () => {
  const { kp, path } = keyFile();
  const key = fileKey(path, "devnet");
  const s = { version: 1, cluster: "devnet", pool: "Pool1111", setId: 0, sequence: 5, listHash: "ab".repeat(32), root: "cd".repeat(32), expiresAt: "2027-01-01T00:00:00Z" };
  const bytes = await signStatement(s, key);
  const want = { signer: kp.publicKey, cluster: "devnet", pool: "Pool1111", setId: 0, now: Date.parse("2026-12-31T00:00:00Z") / 1000, listHash: Buffer.from(s.listHash, "hex") };
  assert.deepEqual(verifyStatement(bytes, want).statement, s);
  const problem = (b, w = {}) => verifyStatement(b, { ...want, ...w }).problem;
  assert.equal(problem(bytes, { cluster: "mainnet" }), "cluster");
  assert.equal(problem(bytes, { pool: "Other" }), "pool");
  assert.equal(problem(bytes, { setId: 1 }), "set");
  assert.equal(problem(bytes, { now: Date.parse("2027-01-01T00:00:00Z") / 1000 }), "expired");
  assert.equal(problem(bytes, { minSequence: 6 }), "older");
  assert.equal(problem(bytes, { listHash: new Uint8Array(32) }), "list hash");
  assert.equal(problem(bytes, { signer: Keypair.generate().publicKey }), "signature");
  const text = new TextDecoder().decode(bytes);
  for (const [from, to] of [['"version":1', '"version":2'], ['"devnet"', '"mainnet"'], ['"sequence":5', '"sequence":6'], ["2027-01-01", "2028-01-01"], ["cdcd", "ceco"]]) {
    assert.notEqual(verifyStatement(new TextEncoder().encode(text.replace(from, to)), want).ok, true, from);
  }
  assert.equal(problem(new TextEncoder().encode(text.replace("{", "{ "))), "format");
  assert.equal(statementBytes(s)[0], 0xff, "never the start of a transaction message");
  await assert.rejects(key.signMessage(new TextEncoder().encode("anything else")), /statement/);
});

test("list file: one encoding per list, and no duplicate or ambiguous entries", async () => {
  const h = harness();
  const op = await ListOperator.create(h.deps);
  for (const i of [0, 1]) op.see(dep(i));
  await op.step();
  await op.remove(1000n, "HIGH_RISK");
  await op.reapprove(1000n);
  await op.step();
  const bytes = h.published.at(-1).bytes;
  const good = parseList(bytes);
  assert.deepEqual(canonicalList(good), bytes);
  const enc = (s) => new TextEncoder().encode(s);
  const text = new TextDecoder().decode(bytes);
  for (const [name, bad] of [
    ["a space", text.replace("{", "{ ")],
    ["an unknown key", text.replace('"version":1', '"version":1,"x":1')],
    ["a repeated key", text.replace('"setId":0', '"setId":1,"setId":0')],
    ["a trailing newline", text + "\n"],
  ]) assert.throws(() => parseList(enc(bad)), /canonical/, name);
  const change = (f) => { const c = structuredClone(good); f(c); return canonicalList(c); };
  for (const [name, f] of [
    ["a gap in the leaves", (c) => { c.entries[2].leaf = 7; }],
    ["one label on two live leaves", (c) => { c.entries[1].label = c.entries[2].label; c.entries[1].depositIndex = c.entries[2].depositIndex; }],
    ["one deposit with two labels", (c) => { c.entries[1].depositIndex = "0"; }],
    ["a label of 0", (c) => { c.entries[1].label = "0".repeat(64); }],
    ["a label outside the field", (c) => { c.entries[1].label = FIELD_P.toString(16).padStart(64, "0"); }],
    ["a leading zero", (c) => { c.entries[1].depositIndex = "01"; }],
    ["an unknown network", (c) => { c.cluster = "testnet"; }],
    ["a bad set", (c) => { c.setId = 256; }],
    ["a bad time", (c) => { c.generatedAt = "yesterday"; }],
  ]) assert.throws(() => parseList(change(f)), Error, name);
});

test("key: a broken key file is not echoed, and a key inside any git work tree is refused", () => {
  const dir = tmp(), path = join(dir, "bad.json");
  writeFileSync(path, "[211,187,SECRETBYTES", { mode: 0o600 });
  assert.throws(() => fileKey(path, "devnet"), (e) => !/211|SECRET/.test(`${e.message} ${e.stack} ${e.cause ?? ""}`) && /key file/.test(e.message));
  writeFileSync(path, "[1,2,3]", { mode: 0o600 });
  assert.throws(() => fileKey(path, "devnet"), /key file/);
  const other = tmp();
  mkdirSync(join(other, ".git"));
  const inside = keyFile(other);
  assert.throws(() => fileKey(inside.path, "devnet"), /repository/);
  const link = join(tmp(), "link.json");
  symlinkSync(inside.path, link);
  assert.throws(() => fileKey(link, "devnet"), /repository/);
});

test("publish: no publisher means no publication, redirects are not followed and only a CID is read back", async () => {
  const bytes = new TextEncoder().encode("x");
  await assert.rejects(publishList(bytes, listHash(bytes), []), /publishing failed/);
  await assert.rejects(publishList(bytes, listHash(bytes), [{ name: "ipfs", put: async () => { throw new Error("down"); }, get: async () => bytes }], []), /publishing failed/);
  for (const url of ["file:///etc/passwd", "http://user:pw@127.0.0.1:5001", "http://127.0.0.1:5001/?x=1", "not a url"]) assert.throws(() => kuboPublisher(url), /IPFS API/, url);
  const inits = [];
  const p = kuboPublisher("http://127.0.0.1:5001", async (url, init) => { inits.push(init); return new Response(JSON.stringify({ Hash: "bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy" })); });
  await p.put(bytes);
  await p.get("bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy");
  assert.deepEqual(inits.map((i) => i.redirect), ["error", "error"]);
  await assert.rejects(p.get("../../etc/passwd"), /ipfs cat/);
  assert.equal(inits.length, 2);
});

test("state file: written whole, owner only, and never replaced by an older one", async () => {
  const dir = tmp(), path = join(dir, "state.json");
  try {
    const store = fileStore(path);
    assert.equal(store.load(), null);
    await store.save('{"version":1,"sequence":2}');
    assert.equal(statSync(path).mode & 0o777, 0o600);
    await assert.rejects(store.save('{"version":1,"sequence":1}'), /older/);
    assert.equal(readFileSync(path, "utf8"), '{"version":1,"sequence":2}');
    await store.save('{"version":1,"sequence":2,"x":1}');
    chmodSync(path, 0o600);
    assert.deepEqual(readdirSync(dir), ["state.json"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Types, blocking and screening again, signing, and the smaller gaps.

const enc = (s) => new TextEncoder().encode(s);
const wallets = (answers) => async (w) => { const a = answers[w]; if (a === "down") throw new Error("vendor down"); return a ?? { allowed: true }; };

async function listed(n = 2) {
  const h = harness();
  const op = await ListOperator.create(h.deps);
  for (let i = 0; i < n; i++) op.see(dep(i));
  await op.step();
  return { h, op, bytes: h.published.at(-1).bytes };
}

test("list file: every field has one type", async () => {
  const { bytes } = await listed();
  const good = JSON.parse(new TextDecoder().decode(bytes));
  const cases = {
    root: (c) => { c.root = [c.root]; }, pool: (c) => { c.pool = ["Pool1111"]; }, setId: (c) => { c.setId = "0"; }, generatedAt: (c) => { c.generatedAt = [c.generatedAt]; },
    label: (c) => { c.entries[1].label = [c.entries[0].label]; }, depositIndex: (c) => { c.entries[1].depositIndex = 1; },
    leaf: (c) => { c.entries[0].leaf = "0"; }, approvedAt: (c) => { c.entries[0].approvedAt = [c.entries[0].approvedAt]; },
    "30 February": (c) => { c.entries[0].approvedAt = "2027-02-30T00:00:00Z"; },
  };
  for (const [name, change] of Object.entries(cases)) {
    const bad = structuredClone(good);
    change(bad);
    assert.throws(() => parseList(enc(JSON.stringify(bad))), Error, name);
  }
});

test("statement: typed fields, the chain's hash is required, and expiry is reported only when all else holds", async () => {
  const { kp, path } = keyFile();
  const key = fileKey(path, "devnet");
  const s = { version: 1, cluster: "devnet", pool: "Pool1111", setId: 0, sequence: 5, listHash: "ab".repeat(32), root: "cd".repeat(32), expiresAt: "2027-01-01T00:00:00Z" };
  const want = { signer: kp.publicKey, cluster: "devnet", pool: "Pool1111", setId: 0, now: Date.parse("2028-01-01T00:00:00Z") / 1000, listHash: Buffer.from(s.listHash, "hex") };
  for (const change of [{ listHash: [s.listHash] }, { root: [s.root] }, { setId: "0" }, { pool: ["Pool1111"] }]) {
    assert.equal(verifyStatement(await signStatement({ ...s, ...change }, key), want).problem, "format", Object.keys(change)[0]);
  }
  const bytes = await signStatement(s, key);
  assert.equal(verifyStatement(bytes, { ...want, listHash: undefined, now: 0 }).problem, "list hash");
  assert.equal(verifyStatement(bytes, { ...want, listHash: new Uint8Array(32) }).problem, "list hash");
  const late = verifyStatement(bytes, want);
  assert.equal(late.problem, "expired");
  assert.deepEqual(late.statement, s, "a device can warn and carry on");
});

test("operator: a waiting or ready deposit can be blocked", async () => {
  const h = harness({ config: { cluster: "devnet", pool: "Pool1111", setId: 0, windowSecs: 300, minBatch: 2 } });
  const op = await ListOperator.create(h.deps);
  op.see(dep(0));
  h.clock.t += 300;
  await op.step();
  assert.equal(op.state(0n), "ready");
  op.see(dep(1));
  await op.remove(1000n, "STOLEN_FUNDS");
  await op.remove(1001n, "LEGAL_ORDER");
  assert.deepEqual([op.state(0n), op.state(1n)], ["refused", "refused"]);
  assert.equal((await ListOperator.restore(h.deps, h.saved.at(-1))).state(1n), "refused");
  h.clock.t += 300;
  assert.equal((await op.step()).approved, 0);
  await assert.rejects(op.remove(1001n, "LEGAL_ORDER"), /not an approved/);
});

test("operator: a block that arrives while a step is screening keeps the deposit out", async () => {
  let release, entered;
  const screening = new Promise((r) => { entered = r; });
  const h = harness({ screen: async () => { entered(); await new Promise((r) => { release = r; }); return { allowed: true }; } });
  const op = await ListOperator.create(h.deps);
  op.see(dep(0));
  const stepping = op.step();
  await screening;
  const blocking = op.remove(1000n, "STOLEN_FUNDS");
  release();
  await Promise.all([stepping, blocking]);
  assert.equal(op.state(0n), "refused");
  assert.equal(h.published.length, 0);
});

test("operator: a deposit screened earlier is screened again before it is approved", async () => {
  const answers = {};
  const h = harness({ screen: wallets(answers), config: { cluster: "devnet", pool: "Pool1111", setId: 0, windowSecs: 0, minBatch: 3 } });
  const op = await ListOperator.create(h.deps);
  op.see(dep(0));
  op.see(dep(1));
  await op.step();
  answers.Wallet0 = { allowed: false, reason: "STOLEN_FUNDS" };
  answers.Wallet1 = "down";
  for (const i of [2, 3, 4]) op.see(dep(i));
  assert.equal((await op.step()).approved, 3);
  assert.deepEqual([0n, 1n, 2n].map((i) => op.state(i)), ["refused", "ready", "approved"]);
});

test("operator: an approval not yet published is screened again, and waits while the vendor cannot answer", async () => {
  const answers = {};
  let fail = true;
  const h = harness({ screen: wallets(answers) });
  const publish = h.deps.publish;
  h.deps.publish = async (...a) => { if (fail) throw new Error("down"); await publish(...a); };
  const op = await ListOperator.create(h.deps);
  op.see(dep(0));
  op.see(dep(1));
  await assert.rejects(op.step(), /down/);
  fail = false;
  answers.Wallet0 = "down";
  assert.equal((await op.step()).posted, false);
  assert.equal(h.published.length, 0);
  answers.Wallet0 = { allowed: false, reason: "SANCTIONS" };
  assert.equal((await op.step()).posted, true);
  assert.deepEqual(parseList(h.published[0].bytes).entries.map((e) => e.reason), ["SANCTIONS", null]);
});

test("operator: post_root is given the hash it replaces, and a retried list is not listed again", async () => {
  const seen = [];
  let fail = false;
  const h = harness();
  const post = h.deps.postRoot;
  h.deps.postRoot = async (root, hash, previous) => { seen.push(previous); if (fail) throw new Error("rpc"); return post(root, hash); };
  const op = await ListOperator.create(h.deps);
  op.see(dep(0));
  await op.step();
  op.see(dep(1));
  fail = true;
  for (let i = 0; i < 3; i++) { h.clock.t += 60; await assert.rejects(op.step(), /rpc/); }
  assert.equal(JSON.parse(op.snapshot()).pending.length, 1);
  fail = false;
  await op.step();
  assert.equal(seen[0], null);
  assert.deepEqual(seen.at(-1), h.posts[0].hash);
});

test("state: an earlier copy is refused though nothing was published since, and sequences are not reused", async () => {
  const dir = tmp();
  try {
    const store = fileStore(join(dir, "state.json"));
    const h = harness();
    h.deps.save = async (s) => { h.saved.push(s); await store.save(s); };
    const op = await ListOperator.create(h.deps);
    op.see(dep(0));
    await op.step();
    const before = h.saved.at(-1);
    await op.remove(1000n, "STOLEN_FUNDS");
    await assert.rejects(store.save(before), /older/);
    h.clock.t += 13 * 3_600;
    await op.step();
    const seq = JSON.parse(h.saved.at(-1)).sequence;
    const old = await ListOperator.restore({ ...h.deps, save: async () => {} }, before);
    h.clock.t += 13 * 3_600;
    old.see(dep(1));
    await assert.rejects(old.step(), /older/); // the chain moved on
    assert.ok(seq >= h.clock.t - 13 * 3_600, "a sequence never falls behind the clock, so an old copy does not reach a used one");
    await assert.rejects(ListOperator.restore({ ...h.deps, config: { ...h.deps.config, pool: "Other" } }, before), /another pool/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("tree: a failed hash leaves the tree as it was", async () => {
  let fail = false;
  const t = await ApprovedTree.create({ leaf: hash.leaf, node: async (a, b) => { if (fail) throw new Error("fault"); return hash.node(a, b); } });
  await t.append(5n);
  const root = t.root();
  fail = true;
  await assert.rejects(t.append(6n), /fault/);
  assert.deepEqual([t.size, t.root(), t.leaf(1)], [1, root, 0n]);
});

test("key: there is no transaction signing", async () => {
  const key = fileKey(keyFile().path, "devnet");
  assert.deepEqual(Object.keys(key).sort(), ["publicKey", "signMessage"]);
});

test("vendor: plain http only on this machine", () => {
  for (const url of ["http://vendor.example/check", "ftp://x", "nonsense"]) assert.throws(() => httpVendorScreen(url, "key"), /vendor address/, url);
  for (const url of ["https://vendor.example/check", "http://127.0.0.1:9/x", "http://localhost/x"]) assert.equal(typeof httpVendorScreen(url, "key"), "function");
});
