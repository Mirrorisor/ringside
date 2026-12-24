import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { loadConfigFromFile } from "vite";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { fillCloseIx, fillOpenIx, zkProgram } from "../dist/zk/index.js";
import { ZK_FILL_CU_LIMITS } from "../dist/zk/program.js";
import { createHermesProxy } from "../dist/zk/hermes-proxy.js";
import { PythFillStopped, WORMHOLE_ID, checkPythTransactions, proxyHermes, pythSelfFill } from "../dist/zk/page/pythfill.js";
import { closeInstructions, leftoversFor, liveLeftovers, recoverLeftovers, rememberLeftover, LEFTOVER_SETTLE_MS } from "../dist/zk/page/pythleftovers.js";
import { PYTH_RECEIVER } from "../dist/zk/pythmark.js";

const require_ = createRequire(import.meta.url);
const { PythSolanaReceiver } = require_("@pythnetwork/pyth-solana-receiver");
const idl = JSON.parse(readFileSync(new URL("../../target/idl/ringside_zk_perps.json", import.meta.url), "utf8"));
const PROGRAM = new PublicKey(idl.address);
const FEED = "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
const T_REQ = 1_000_000;
const wallet = Keypair.generate();

/** A Hermes accumulator update with a signed VAA (13 signatures unless said) and one price message. */
function accumulator({ publish = T_REQ + 1, prev = T_REQ, conf = 1_000n, feed = FEED, updates = 1, signatures = 13 } = {}) {
  const vaa = Buffer.alloc(6 + signatures * 66 + 133, 7);
  vaa[0] = 1; vaa.writeUInt32BE(4, 1); vaa[5] = signatures;
  const m = Buffer.alloc(85);
  Buffer.from(feed, "hex").copy(m, 1);
  m.writeBigInt64BE(15_000_000_000n, 33); m.writeBigUInt64BE(conf, 41); m.writeInt32BE(-8, 49);
  m.writeBigInt64BE(BigInt(publish), 53); m.writeBigInt64BE(BigInt(prev), 61); m.writeBigInt64BE(15_000_000_000n, 69); m.writeBigUInt64BE(conf, 77);
  const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
  const one = Buffer.concat([u16(m.length), m, Buffer.from([10]), Buffer.alloc(200, 3)]);
  return { vaa, message: m, b64: Buffer.concat([Buffer.from("504e415501000000", "hex"), u16(vaa.length), vaa, Buffer.from([updates]), ...Array(updates).fill(one)]).toString("base64") };
}

const conn = new Connection("http://127.0.0.1:1");
conn.getMinimumBalanceForRentExemption = async (n) => (n + 128) * 6960;
const receiver = new PythSolanaReceiver({ connection: conn, wallet: { publicKey: wallet.publicKey, signTransaction: async (t) => t, signAllTransactions: async (t) => t } });
const program = zkProgram({ connection: conn, publicKey: wallet.publicKey }, PROGRAM, idl);
const acct = { marketId: 1, owner: wallet.publicKey, accountId: 7n };
const usdcMint = Keypair.generate().publicKey, ownerUsdc = Keypair.generate().publicKey;
const pinned = Keypair.generate().publicKey;
const fillOpen = async (pu) => (await fillOpenIx(program, { ...acct, remaining: [pu], filler: wallet.publicKey, usdcMint, ownerUsdc }))[0];
const fillClose = async (pu) => (await fillCloseIx(program, { ...acct, remaining: [pu, pinned] }))[0];

/** The real proxy in front of a mocked Hermes. */
async function viaProxy(update, o = {}) {
  const seen = [];
  const server = createHermesProxy({ apiKey: "k-test", feeds: new Set([FEED]), now: () => (T_REQ + 60) * 1000, fetch: async (url) => {
    seen.push(String(url));
    if (o.down) throw new Error("down");
    return new Response(JSON.stringify({ binary: { encoding: "base64", data: [update.b64] } }), { status: 200, headers: { "content-type": "application/json" } });
  } });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  server.unref();
  return { seen, hermes: proxyHermes(`http://127.0.0.1:${server.address().port}/hermes`), close: () => { server.closeAllConnections(); server.close(); } };
}

/** A chain that records what was simulated, signed and sent. */
function fakeChain(o = {}) {
  const log = [], sent = [], live = new Set();
  return {
    log, sent, live,
    chain: {
      latestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 10 }),
      simulate: async () => { log.push("simulate"); return { err: o.simErrAt === log.filter((x) => x === "simulate").length ? "x" : null, logs: o.logs ?? [] }; },
      send: async (bytes) => {
        log.push("send"); const tx = Transaction.from(bytes); sent.push(tx);
        if (o.failAt === sent.length) throw new Error("send failed");
        for (const ix of tx.instructions) {
          const is = (program, name) => ix.programId.equals(program) && ix.data.subarray(0, 8).equals(disc(name));
          if (ix.programId.equals(SystemProgram.programId)) live.add(ix.keys[1].pubkey.toBase58());
          if (is(PYTH_RECEIVER, "post_update")) live.add(ix.keys[4].pubkey.toBase58());
          if (is(PYTH_RECEIVER, "reclaim_rent") || is(WORMHOLE_ID, "close_encoded_vaa")) live.delete(ix.keys[1].pubkey.toBase58());
        }
      },
      exists: async (keys) => keys.map((k) => live.has(k.toBase58())),
    },
  };
}
const disc = (n) => createHash("sha256").update(`global:${n}`).digest().subarray(0, 8);

const run = (p, chain, o = {}) => pythSelfFill({
  kind: "open", hermes: p.hermes, feedHex: FEED, tReq: T_REQ, receiver: o.receiver ?? receiver, chain, wallet: wallet.publicKey, zkProgramId: PROGRAM,
  sign: o.sign ?? (async (tx) => { o.signed?.push(tx); tx.partialSign(wallet); return tx; }), consumer: o.consumer ?? fillOpen, sleep: async () => {}, store: o.store, still: o.still,
});

for (const [kind, consumer, name] of [["open", fillOpen, "fill_open"], ["close", fillClose, "fill_close"]]) {
  test(`a Pyth self-${kind} through the proxy posts the checked update, fills, and closes what it posted`, async () => {
    const u = accumulator();
    const p = await viaProxy(u);
    const f = fakeChain();
    const res = await pythSelfFill({ kind, hermes: p.hermes, feedHex: FEED, tReq: T_REQ, receiver, chain: f.chain, wallet: wallet.publicKey, zkProgramId: PROGRAM, sign: async (tx) => { f.log.push("sign"); tx.partialSign(wallet); return tx; }, consumer });
    assert.match(p.seen[0], new RegExp(`/v2/updates/price/${T_REQ + 1}\\?`));
    const ixs = f.sent.flatMap((t) => t.instructions).filter((i) => !i.programId.toBase58().startsWith("ComputeBudget"));
    const w = WORMHOLE_ID.toBase58(), r = PYTH_RECEIVER.toBase58(), z = PROGRAM.toBase58(), s = SystemProgram.programId.toBase58();
    const programs = ixs.map((i) => i.programId.toBase58());
    assert.deepEqual(programs.filter((x, i) => x !== programs[i - 1]), [s, w, r, z, w, r], "post, fill, then close");
    const fill = ixs.find((i) => i.programId.equals(PROGRAM));
    assert.deepEqual([...fill.data], [...disc(name)]);
    const post = ixs.find((i) => i.programId.equals(PYTH_RECEIVER));
    assert.ok(post.data.includes(u.message), "the posted message is the checked one");
    assert.ok(fill.keys.some((k) => k.pubkey.equals(post.keys[4].pubkey)), "the fill reads the posted account");
    for (const t of f.sent) { assert.ok(t.feePayer.equals(wallet.publicKey)); assert.ok(t.verifySignatures()); assert.ok(t.serialize().length <= 1232); }
    // Every signature request follows a passing simulation.
    assert.ok(f.log.includes("sign"));
    f.log.forEach((e, i) => { if (e === "sign") assert.equal(f.log[i - 1], "simulate"); });
    assert.equal(f.live.size, 0, "rent accounts closed");
    assert.equal(res.closed, true);
    p.close();
  });
}

test("posted accounts are closed when the fill fails", async () => {
  const p = await viaProxy(accumulator());
  const f = fakeChain({ failAt: 2 });
  await assert.rejects(() => run(p, f.chain), /send failed/);
  assert.equal(f.live.size, 0);
  p.close();
});

test("a failing simulation stops before the wallet is asked", async () => {
  const p = await viaProxy(accumulator());
  const f = fakeChain({ simErrAt: 1 });
  const signed = [];
  await assert.rejects(() => run(p, f.chain, { signed }), PythFillStopped);
  assert.equal(signed.length, 0);
  assert.equal(f.sent.length, 0);
  p.close();
});

test("an update that fails the target check is never posted", async () => {
  for (const u of [accumulator({ prev: T_REQ + 1, publish: T_REQ + 2 }), accumulator({ publish: T_REQ, prev: T_REQ - 1 }), accumulator({ feed: "11".repeat(32) }), accumulator({ updates: 2 })]) {
    const p = await viaProxy(u);
    const f = fakeChain();
    const signed = [];
    await assert.rejects(() => run(p, f.chain, { signed }), PythFillStopped);
    assert.equal(signed.length + f.sent.length, 0);
    p.close();
  }
});

test("a close whose target price is unusable is left to the keeper", async () => {
  const p = await viaProxy(accumulator({ conf: 10_000_000_000n }));
  const f = fakeChain();
  await assert.rejects(() => pythSelfFill({ kind: "close", hermes: p.hermes, feedHex: FEED, tReq: T_REQ, receiver, chain: f.chain, wallet: wallet.publicKey, zkProgramId: PROGRAM, sign: async (t) => t, consumer: fillClose }), /keeper/i);
  assert.equal(f.sent.length, 0);
  p.close();
});

test("with the proxy down the user is told the keeper will fill", async () => {
  const p = await viaProxy(accumulator(), { down: true });
  const f = fakeChain();
  await assert.rejects(() => run(p, f.chain), (e) => e instanceof PythFillStopped && /keeper will fill/i.test(e.message));
  assert.equal(f.sent.length, 0);
  p.close();
});

test("a foreign instruction, wherever it comes from, is refused before signing", async () => {
  const p = await viaProxy(accumulator());
  const thief = Keypair.generate().publicKey;
  const transfer = SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: thief, lamports: 1 });
  const tampered = (mutate) => ({ newTransactionBuilder: (c) => {
    const b = receiver.newTransactionBuilder(c);
    const build = b.buildLegacyTransactions.bind(b);
    b.buildLegacyTransactions = (a) => { const txs = build(a); mutate(txs); return txs; };
    return b;
  } });
  const find = (t, program) => t.flatMap((b) => b.tx.instructions).find((i) => i.programId.equals(program));
  const cases = [
    (t) => t.at(-1).tx.add(transfer),
    (t) => t[0].tx.add(new TransactionInstruction({ programId: thief, keys: [], data: Buffer.alloc(0) })),
    (t) => { find(t, PROGRAM).keys[2].pubkey = thief; },
    (t) => { find(t, PYTH_RECEIVER).keys[2].pubkey = thief; },
    (t) => { find(t, SystemProgram.programId).data.writeBigUInt64LE(10n ** 9n, 4); },
  ];
  for (const mutate of cases) {
    const f = fakeChain();
    const signed = [];
    await assert.rejects(() => run(p, f.chain, { receiver: tampered(mutate), signed }), /refusing to sign/i);
    assert.equal(signed.length + f.sent.length, 0);
  }
  const f = fakeChain();
  await assert.rejects(() => run(p, f.chain, { consumer: async () => transfer }), /refusing to sign/i);
  assert.equal(f.sent.length, 0);
  assert.equal(typeof checkPythTransactions, "function");
  p.close();
});

const cuLimit = (tx) => tx.instructions.find((i) => i.programId.equals(ComputeBudgetProgram.programId) && i.data[0] === 2).data.readUInt32LE(1);

test("each transaction's compute limit covers its own work: the signatures in this VAA and the measured fill", async () => {
  for (const [kind, consumer, fillCu] of [["open", fillOpen, ZK_FILL_CU_LIMITS.fillOpen], ["close", fillClose, ZK_FILL_CU_LIMITS.fillClose]]) {
    for (const signatures of [3, 13]) {
      const p = await viaProxy(accumulator({ signatures }));
      const f = fakeChain();
      await pythSelfFill({ kind, hermes: p.hermes, feedHex: FEED, tReq: T_REQ, receiver, chain: f.chain, wallet: wallet.publicKey, zkProgramId: PROGRAM, sign, consumer, sleep: async () => {} });
      const has = (t, program, name) => t.instructions.some((i) => i.programId.equals(program) && (!name || i.data.subarray(0, 8).equals(disc(name))));
      const verify = f.sent.find((t) => has(t, WORMHOLE_ID, "verify_encoded_vaa_v1"));
      const fill = f.sent.find((t) => has(t, PROGRAM));
      // secp256k1_recover costs 25,000 units a signature.
      assert.ok(cuLimit(verify) >= 25_000 * signatures + 30_000, `verify with ${signatures}: ${cuLimit(verify)}`);
      assert.ok(cuLimit(fill) >= fillCu);
      assert.ok(cuLimit(fill) <= fillCu + 40_000 + 25_000 * signatures + 130_000, `not a blanket limit: ${cuLimit(fill)}`);
      for (const t of f.sent.slice(0, -1)) assert.ok(cuLimit(t) <= 1_400_000);
      p.close();
    }
  }
});

test("a wallet that changes during the fill is asked for nothing more, and nothing it already signed is sent", async () => {
  const p = await viaProxy(accumulator());
  const gone = () => { throw new Error("wallet changed"); };
  // Changed before the first prompt.
  let f = fakeChain(), signed = [];
  await assert.rejects(() => run(p, f.chain, { signed, still: gone }), /wallet changed/);
  assert.equal(signed.length + f.sent.length, 0);
  // Changed while the wallet was open: signed, not sent.
  let changed = false;
  f = fakeChain(); const store = memStore();
  await assert.rejects(() => run(p, f.chain, { store, still: () => { if (changed) gone(); }, sign: async (tx) => { changed = true; return sign(tx); } }), /wallet changed/);
  assert.equal(f.sent.length, 0);
  assert.equal(leftoversFor(store, wallet.publicKey).length, 0, "nothing can land");
  // Changed after the first transaction: no further prompt, the clean-up included, and the accounts stay on record.
  f = fakeChain(); let prompts = 0;
  const after = memStore();
  await assert.rejects(() => run(p, f.chain, { store: after, still: () => { if (f.sent.length) gone(); }, sign: async (tx) => { prompts++; return sign(tx); } }), /wallet changed/);
  assert.equal(prompts, 1);
  assert.equal(f.sent.length, 1);
  assert.equal(leftoversFor(after, wallet.publicKey).length, 1);
  await assert.rejects(() => recoverLeftovers({ store: after, wallet: wallet.publicKey, chain: f.chain, sign: async (tx) => { prompts++; return sign(tx); }, still: gone }), /wallet changed/);
  assert.equal(prompts, 1);
  p.close();
});

const memStore = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) }; };
const sign = async (tx) => { tx.partialSign(wallet); return tx; };

test("the clean-up instructions are the receiver SDK's own", async () => {
  const b = receiver.newTransactionBuilder({ closeUpdateAccounts: false });
  await b.addPostPriceUpdates([accumulator().b64]);
  const sdk = b.closeInstructions.map((c) => c.instruction);
  const vaaKey = sdk[0].keys[1].pubkey, priceKey = sdk[1].keys[1].pubkey;
  const flat = (ixs) => ixs.map((i) => [i.programId.toBase58(), i.data.toString("hex"), i.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable])]);
  assert.deepEqual(flat(closeInstructions(wallet.publicKey, vaaKey, priceKey, [true, true])), flat(sdk));
});

test("the temporary addresses are saved before the first prompt and forgotten once both accounts are gone", async () => {
  const p = await viaProxy(accumulator());
  const f = fakeChain(), store = memStore();
  const atPrompt = [];
  await run(p, f.chain, { store, sign: async (tx) => { atPrompt.push(leftoversFor(store, wallet.publicKey).length); return sign(tx); } });
  assert.equal(atPrompt[0], 1);
  assert.equal(leftoversFor(store, wallet.publicKey).length, 0);
  p.close();
});

test("a declined first prompt leaves nothing to recover", async () => {
  const p = await viaProxy(accumulator());
  const store = memStore();
  await assert.rejects(() => run(p, fakeChain().chain, { store, sign: async () => { throw new Error("declined"); } }), /declined/);
  assert.equal(leftoversFor(store, wallet.publicKey).length, 0);
  p.close();
});

test("rent left behind is remembered and recovered on the next visit, back to the wallet only", async () => {
  const p = await viaProxy(accumulator());
  const f = fakeChain(), store = memStore();
  let prompts = 0;
  // The user declines the clean-up prompt (the last one).
  const res = await run(p, f.chain, { store, sign: async (tx) => { if (tx.instructions.some((i) => i.data.equals(disc("reclaim_rent")))) throw new Error("declined"); prompts++; return sign(tx); } });
  assert.equal(res.closed, false);
  assert.ok(prompts > 0);
  assert.equal(f.live.size, 2);
  assert.equal((await liveLeftovers({ store, wallet: wallet.publicKey, chain: f.chain })).length, 1);
  assert.equal(leftoversFor(store, Keypair.generate().publicKey).length, 0, "only this wallet's");
  const before = f.sent.length;
  assert.equal(await recoverLeftovers({ store, wallet: wallet.publicKey, chain: f.chain, sign }), 0);
  assert.equal(f.sent.length, before + 1);
  const ixs = f.sent.at(-1).instructions.filter((i) => !i.programId.toBase58().startsWith("ComputeBudget"));
  for (const i of ixs) assert.ok(i.keys[0].pubkey.equals(wallet.publicKey));
  assert.equal(f.live.size, 0);
  assert.equal(leftoversFor(store, wallet.publicKey).length, 0);
  p.close();
});

test("a send that may still land keeps its entry until it is old enough to be sure", async () => {
  const p = await viaProxy(accumulator());
  const f = fakeChain({ failAt: 1 }), store = memStore();
  await assert.rejects(() => run(p, f.chain, { store }), /send failed/);
  assert.equal(leftoversFor(store, wallet.publicKey).length, 1);
  const at0 = leftoversFor(store, wallet.publicKey)[0].at;
  assert.equal((await liveLeftovers({ store, wallet: wallet.publicKey, chain: f.chain, now: () => at0 + 1000 })).length, 0);
  assert.equal(leftoversFor(store, wallet.publicKey).length, 1);
  await liveLeftovers({ store, wallet: wallet.publicKey, chain: f.chain, now: () => at0 + LEFTOVER_SETTLE_MS + 1 });
  assert.equal(leftoversFor(store, wallet.publicKey).length, 0);
  p.close();
});

test("damaged or unavailable storage does not break anything", async () => {
  const bad = { getItem: () => "{not json", setItem: () => { throw new Error("quota"); } };
  assert.deepEqual(leftoversFor(bad, wallet.publicKey), []);
  rememberLeftover(bad, { wallet: wallet.publicKey.toBase58(), encodedVaa: "x", priceUpdate: "y", at: 1 });
  const junk = memStore();
  rememberLeftover(junk, { wallet: wallet.publicKey.toBase58(), encodedVaa: "not a key", priceUpdate: "y", at: 1 });
  assert.deepEqual(leftoversFor(junk, wallet.publicKey), []);
});

test("a build without the Hermes proxy setting leaves the receiver SDK out of the page", async () => {
  const client = fileURLToPath(new URL("../", import.meta.url));
  const had = process.env.VITE_ZK_HERMES_PROXY;
  const alias = async (value) => {
    if (value === undefined) delete process.env.VITE_ZK_HERMES_PROXY; else process.env.VITE_ZK_HERMES_PROXY = value;
    return (await loadConfigFromFile({ command: "build", mode: "production" }, `${client}vite.config.ts`, client, "silent")).config.resolve.alias["@pythnetwork/pyth-solana-receiver"];
  };
  try {
    for (const off of [undefined, "", "0", "true"]) assert.match(await alias(off), /src[\\/]zk[\\/]page[\\/]pyth-off\.ts$/, String(off));
    assert.equal(await alias("1"), undefined, "the same value the page reads");
  } finally { if (had === undefined) delete process.env.VITE_ZK_HERMES_PROXY; else process.env.VITE_ZK_HERMES_PROXY = had; }
});
