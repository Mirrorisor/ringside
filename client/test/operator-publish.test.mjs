import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";
import { createPublicKey, verify } from "node:crypto";
import { STATEMENT_PREFIX } from "../dist/operator/statement.js";
import { listHash } from "../dist/operator/listfile.js";
import { kuboPublisher, publishList } from "../dist/operator/publish.js";
import { fileKey } from "../dist/operator/keystore.js";

const bytes = new TextEncoder().encode('{"version":1}');
const mem = (name, { corrupt = false, fail = false } = {}) => {
  const store = new Map();
  return { name, store, put: async (b) => { if (fail) throw new Error("down"); const ref = `ref${store.size}`; store.set(ref, corrupt ? new Uint8Array([1]) : b); return { where: name, ref }; }, get: async (r) => store.get(r) };
};

test("publish: every copy is read back and checked before the root may be posted", async () => {
  const ipfs = mem("ipfs"), arweave = mem("arweave");
  const out = await publishList(bytes, listHash(bytes), [ipfs, arweave]);
  assert.deepEqual(out.map((p) => p.where), ["ipfs", "arweave"]);
  await assert.rejects(publishList(bytes, new Uint8Array(32), [ipfs]), /do not match/);
  await assert.rejects(publishList(bytes, listHash(bytes), [mem("ipfs", { corrupt: true })]), /ipfs/);
  await assert.rejects(publishList(bytes, listHash(bytes), [mem("ipfs"), mem("arweave", { fail: true })]), /arweave/);
  assert.equal((await publishList(bytes, listHash(bytes), [mem("ipfs"), mem("arweave", { fail: true })], ["ipfs"])).length, 1, "only required ones must succeed");
  await assert.rejects(publishList(bytes, listHash(bytes), [mem("ipfs")], ["ipfs", "arweave"]), /arweave/, "a required publisher that is not set up counts as failed");
});

test("publish: the kubo publisher adds with pinning and CID v1, and reads back with cat", async () => {
  const calls = [];
  const fake = async (url, init) => {
    calls.push(url);
    if (url.includes("/add?")) return new Response(JSON.stringify({ Hash: "bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy" }));
    return new Response(bytes);
  };
  const p = kuboPublisher("http://127.0.0.1:5001/", fake);
  const at = await p.put(bytes);
  assert.equal(at.where, "ipfs");
  assert.ok(calls[0].startsWith("http://127.0.0.1:5001/api/v0/add?pin=true&cid-version=1"));
  assert.deepEqual(await p.get(at.ref), bytes);
  await assert.rejects(kuboPublisher("http://x", async () => new Response(JSON.stringify({}), { status: 500 })).put(bytes), /ipfs add/);
});

test("postman key: devnet file key only, outside the repo, owner-only, and it signs statements", async () => {
  const dir = mkdtempSync(join(tmpdir(), "postman-"));
  const kp = Keypair.generate();
  const path = join(dir, "postman.json");
  writeFileSync(path, JSON.stringify([...kp.secretKey]));
  chmodSync(path, 0o644);
  assert.throws(() => fileKey(path, "devnet"), /readable by others/);
  chmodSync(path, 0o600);
  assert.throws(() => fileKey(path, "mainnet"), /devnet only/);
  const k = fileKey(path, "devnet");
  assert.ok(k.publicKey.equals(kp.publicKey));
  const message = Uint8Array.from([...STATEMENT_PREFIX, 1, 2, 3]);
  const pub = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), kp.publicKey.toBuffer()]), format: "der", type: "spki" });
  assert.ok(verify(null, message, pub, await k.signMessage(message)));
  assert.throws(() => fileKey(new URL("../package.json", import.meta.url).pathname, "devnet"), /inside the repository/);
});
