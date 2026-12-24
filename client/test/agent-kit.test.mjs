// Agent access plan PR 1: the local kit's SDK, against a fake chain and a fake prover.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, chmodSync, existsSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";
import { AgentKit, SpendGuard } from "../dist/agent/kit.js";
import { loadSecrets, kitKeys, nodeProver, assertKitCluster, anchorChain, parseGuard } from "../dist/agent/node.js";
import * as snarkjs from "snarkjs";
import { generateKeyPairSigner } from "@solana/kit";
import { buildExactPayment } from "../dist/credits/kit.js";
import { PaidReads, DEVNET_READ_PRICE } from "../dist/indexer/agent-paid.js";
import { HostedMcp } from "../dist/indexer/agent-mcp.js";
import { DEVNET_USDC, X402_NETWORKS } from "../dist/facilitator.js";
import { MAINNET_GENESIS_HASH, DEVNET_GENESIS_HASH } from "../dist/cluster.js";
import { zkProgram, marketPda, accountPda, deriveKeys, newOpening, positionOpening, openMemo, commitment, signInMessage, terminateProver } from "../dist/zk/index.js";

const Q = 1n << 64n;
const idl = JSON.parse(readFileSync(new URL("../../target/idl/ringside_zk_perps.json", import.meta.url)));
const programId = Keypair.generate().publicKey;
const owner = Keypair.generate().publicKey;
const program = zkProgram({ connection: {}, publicKey: owner, wallet: { publicKey: owner } }, programId, idl);
const mint = Keypair.generate().publicKey;
const rawMarket = {
  id: 1, markQ64: 100n * Q, fundingIndex: 0n, maxLev: 5, maintBps: 1000, maxNotional: 50_000_000_000n, bandBps: 100,
  tiers: [100_000_000n, 1_000_000_000n, 10_000_000_000n], openFee: 1_000_000n, rangeWidthsBps: [1500, 2500, 4000],
  forfeitPenaltyBps: 1000, closeFee: 500_000n, rangeLifetimeSecs: 86_400, maxRatePerHour: 100_000_000n, openAccounts: 0, minPrivatePositions: 0,
  paramsVersion: 1, usdcMint: mint, lastFundingTs: 0, ratePerHour: 0n,
};
const keys = await deriveKeys(new Uint8Array(64).fill(3));
const proof = { a: new Uint8Array(64), b: new Uint8Array(128), c: new Uint8Array(64), publicSignals: [] };
const guard = { maxCollateralPerOpen: 200_000_000n, maxOpensPerDay: 2, maxOpenCollateral: 300_000_000n };

const slotNamed = (ix) => { const d = program.coder.instruction.decode(ix.data).data; return String(d.account_created_slot ?? d.accountCreatedSlot); };
function fakeChain(accounts = new Map()) {
  const sent = [];
  return {
    sent,
    market: async () => ({ raw: rawMarket, markQ64: rawMarket.markQ64, now: 10_000, remaining: [] }),
    account: async (pk) => accounts.get(pk.toBase58()) ?? null,
    marketIdOf: async (m) => (m.equals(marketPda(programId, 1)) ? 1 : null),
    owned: async () => [...accounts].map(([k, account]) => ({ publicKey: new PublicKey(k), account })),
    send: async (ixs) => { sent.push(ixs); return `sig${sent.length}`; },
    proofStatus: async () => ({ status: "match" }),
    simulate: async () => ({ err: null }),
    closeAccess: async () => ({ remaining: [], pre: [] }),
    spendOf: async () => ({ err: null, spent: 0n }),
    expired: async () => false,
  };
}
const kit = (chain, o = {}) => new AgentKit({ cluster: "devnet", program, chain, prover: { prove: async () => proof }, owner, keys, keyKind: "wallet", guard, ...o });
const q = { marketId: 1, side: "long", tierIndex: 0, leverage: 2, widthIndex: 0 };

test("the kit is refused on mainnet with every kind of key", () => {
  for (const keyKind of ["wallet", "session", "vault-trader"]) assert.throws(() => kit(fakeChain(), { cluster: "mainnet", keyKind }), /devnet only/, keyKind);
  assert.doesNotThrow(() => kit(fakeChain(), { cluster: "localnet" }));
});

test("quote gives collateral and size and sends nothing", async () => {
  const c = fakeChain();
  const r = await kit(c).quote(q);
  assert.equal(r.ok, true);
  assert.equal(r.collateral, "99000000");
  assert.equal(r.notional, "198000000");
  assert.equal(r.widthBps, 1500);
  assert.equal(c.sent.length, 0);
});

test("open asks first; a no sends nothing", async () => {
  const c = fakeChain(); const asked = [];
  await assert.rejects(kit(c, { confirm: async (w) => { asked.push(w); return false; } }).open(q), /did not confirm/);
  assert.equal(asked.length, 1); assert.match(asked[0], /long on market 1/);
  assert.equal(c.sent.length, 0);
});

test("open proves and sends request_open to this program; the guard counts it", async () => {
  const c = fakeChain(); const k = kit(c, { confirm: async () => true });
  const r = await k.open(q);
  assert.equal(c.sent.length, 1);
  assert.ok(c.sent[0].some((ix) => ix.programId.equals(programId)));
  assert.ok(new PublicKey(r.account));
  assert.equal(JSON.stringify(r).includes("posSecret"), false);
  await k.open(q);
  await assert.rejects(k.open(q), /limit of opens/);
});

test("the spending guard refuses above the per-open and open-at-once limits", async () => {
  const g = new SpendGuard(guard, () => 0);
  assert.match(g.check(300_000_000n, 0n), /per-open/);
  assert.match(g.check(150_000_000n, 200_000_000n), /open at once/);
  assert.equal(g.check(100_000_000n, 0n), null);
  await assert.rejects(kit(fakeChain()).open({ ...q, tierIndex: 1 }), /per-open/);
});

async function ourAccount(status = { open: {} }) {
  const market = marketPda(programId, 1);
  const pk = accountPda(programId, market, owner, 7n);
  const N = 198_000_000n;
  const op = await newOpening(keys, pk, { side: 0, N, tierIndex: 0, widthBps: 1500 });
  const be = Buffer.from(op.commitment.toString(16).padStart(64, "0"), "hex");
  return [pk.toBase58(), {
    market, owner, accountId: 7n, createdSlot: 321n, commitment: [...be], memo: op.memo, status,
    collateral: 99_000_000n, lo: 85n * Q, hi: 115n * Q, rangeExpiry: 90_000, entryQ64: 100n * Q, fundingSnapshot: 0n, closeIndex: 0n, closeMarkQ64: 110n * Q,
    seq: 1n, paramsVersion: 1, maintBps: 1000, rangeLifetimeSecs: 86_400n, refreshSlackSecs: 0n, maxPayoutMult: 10,
  }];
}

test("positions opens this key's memo and gives side, size and range health only", async () => {
  const [k, a] = await ourAccount();
  const p = await kit(fakeChain(new Map([[k, a]]))).positions();
  assert.equal(p.length, 1);
  assert.equal(p[0].side, "long"); assert.equal(p[0].notional, "198000000"); assert.equal(p[0].inRange, true);
  assert.deepEqual(Object.keys(p[0]).sort(), ["account", "collateral", "hi", "inRange", "lo", "markQ64", "marketId", "notional", "rangeExpiry", "side", "status"]);
});

test("close asks first and refuses a position of another key; settle waits for the close", async () => {
  const [k, a] = await ourAccount();
  const c = fakeChain(new Map([[k, a]]));
  await assert.rejects(kit(c).settle(k), /not ready to settle/);
  const r = await kit(c, { confirm: async () => true }).close(k);
  assert.equal(slotNamed(c.sent[0].at(-1)), "321", "the close names the account read");
  assert.equal(r.signature, "sig1");
  const other = new Map([[k, { ...a, owner: Keypair.generate().publicKey }]]);
  await assert.rejects(kit(fakeChain(other)).close(k), /another key/);
});

test("refresh proves a new range and sends it", async () => {
  const [k, a] = await ourAccount();
  const c = fakeChain(new Map([[k, a]]));
  await kit(c).refresh(k);
  assert.equal(c.sent.length, 1);
});

test("the secrets file must be outside the work folder and mode 600; keys match a wallet's own sign-in", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-"));
  const kp = Keypair.generate();
  const f = join(dir, "secrets.json");
  writeFileSync(f, JSON.stringify({ cluster: "devnet", rpc: "http://x", programId: programId.toBase58(), keypair: [...kp.secretKey] }));
  chmodSync(f, 0o644);
  assert.throws(() => loadSecrets(f, "/nowhere"), /owner only/);
  chmodSync(f, 0o600);
  assert.throws(() => loadSecrets(f, dir), /outside the working folder/);
  assert.equal(loadSecrets(f, "/nowhere").cluster, "devnet");
  const { sign } = await import("node:crypto");
  const { createPrivateKey } = await import("node:crypto");
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(kp.secretKey.slice(0, 32))]);
  const sig = sign(null, Buffer.from(signInMessage(programId, "devnet")), createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" }));
  const a = await kitKeys(kp, programId, "devnet"), b = await deriveKeys(new Uint8Array(sig));
  assert.equal(a.masterSecret, b.masterSecret);
});

// ---- what main changed since the kit was written ----------------------------------------------------------------------------------

const noProver = { prove: async () => assert.fail("nothing is to be proved") };

test("an open sends the memo whose nonce its commitment was made with, and never the same one twice", async () => {
  const c = fakeChain(); const k = kit(c);
  const sent = [];
  for (let i = 0; i < 2; i++) {
    const r = await k.open(q);
    const { data } = program.coder.instruction.decode(Buffer.from(c.sent[i].at(-1).data));
    const account = new PublicKey(r.account), memo = Uint8Array.from(data.memo);
    const plain = openMemo(keys.memoKey, account, memo);
    const { posSecret, salt } = await positionOpening(keys, account, memo);
    assert.equal(Buffer.from(data.commitment).toString("hex"), (await commitment(posSecret, plain.side, plain.N, salt)).toString(16).padStart(64, "0"));
    sent.push([Buffer.from(memo.subarray(0, 24)).toString("hex"), salt]);
  }
  assert.notEqual(sent[0][0], sent[1][0]);
  assert.notEqual(sent[0][1], sent[1][1]);
});

test("nothing is opened against a program whose proofs do not match, or cannot be read", async () => {
  for (const status of ["mismatch", "unreadable"]) {
    const c = { ...fakeChain(), proofStatus: async () => ({ status, why: "other keys" }) };
    await assert.rejects(kit(c, { prover: noProver }).open(q), /proofs/, status);
    assert.equal(c.sent.length, 0);
  }
});

const oldProofs = { proofVersion: 250, keysFingerprint: [1, 2, 3, 4, 5, 6, 7, 8] };
const holding = async (status, extra = {}) => {
  const [k, a] = await ourAccount(status);
  return { k, a: { ...a, ...extra }, chain: (o = {}) => ({ ...fakeChain(new Map([[k, { ...a, ...extra }]])), ...o }) };
};

test("an outdated position is listed as such, and is refunded instead of proved", async () => {
  for (const [status, call] of [[{ open: {} }, "refresh"], [{ open: {} }, "close"], [{ closed: {} }, "settle"]]) {
    const h = await holding(status, oldProofs);
    const c = h.chain();
    const k = kit(c, { prover: noProver });
    assert.equal((await k.positions())[0].outdated, true);
    await assert.rejects(k[call](h.k), /refund/, call);
    assert.equal(c.sent.length, 0);
  }
});

test("refund asks, then returns an outdated position's collateral with refund_outdated; a current one is refused", async () => {
  const h = await holding({ open: {} }, oldProofs);
  const c = h.chain(); const asked = [];
  await assert.rejects(kit(c, { confirm: async () => false }).refund(h.k), /did not confirm/);
  assert.equal(c.sent.length, 0);
  await kit(c, { prover: noProver, confirm: async (w) => { asked.push(w); return true; } }).refund(h.k);
  assert.match(asked[0], /back/);
  assert.equal(program.coder.instruction.decode(Buffer.from(c.sent[0].at(-1).data)).name, "refundOutdated");
  const cur = await holding({ open: {} });
  const c2 = cur.chain();
  await assert.rejects(kit(c2).refund(cur.k), /not outdated|current/);
  assert.equal(c2.sent.length, 0);
});

test("a close request carries the market's price accounts, and the crank in front where the chain port gives one", async () => {
  const h = await holding({ open: {} });
  const feed = Keypair.generate().publicKey, crank = Keypair.generate().publicKey;
  const pre = { programId: crank, keys: [], data: Buffer.alloc(0) };
  const c = h.chain({ closeAccess: async () => ({ remaining: [feed], pre: [pre] }) });
  await kit(c).close(h.k);
  assert.equal(c.sent[0][0], pre);
  assert.ok(c.sent[0].at(-1).keys.some((m) => m.pubkey.equals(feed)));
});

test("an open is refused on a market run by another key than the one the kit trusts", async () => {
  const authority = Keypair.generate().publicKey;
  const c = fakeChain();
  const mk = c.market;
  c.market = async (id) => ({ ...(await mk(id)), raw: { ...rawMarket, authority: Keypair.generate().publicKey } });
  await assert.rejects(kit(c, { prover: noProver, expectedAuthority: authority.toBase58() }).open(q), /authority|trust/i);
  assert.equal(c.sent.length, 0);
  c.market = async (id) => ({ ...(await mk(id)), raw: { ...rawMarket, authority } });
  await kit(c, { expectedAuthority: authority.toBase58() }).open(q);
  assert.equal(c.sent.length, 1);
});

// ---- one spending limit -------------------------------------------------------------------------------------------------------------

const roomy = { maxCollateralPerOpen: 200_000_000n, maxOpensPerDay: 50, maxOpenCollateral: 10_000_000_000n };
const ledger = () => join(mkdtempSync(join(tmpdir(), "spend-")), "spend-guard.json");

test("an open counts collateral and fee against the day's USDC limit, and is refused before asking or proving when over it", async () => {
  const c = fakeChain(); let asked = 0;
  const k = kit(c, { guard: { ...roomy, maxUsdcPerDay: 150_000_000n }, confirm: async () => { asked++; return true; } });
  await k.open(q); // 99 collateral + 1 fee
  assert.equal(k.guard.spentToday(), 100_000_000n);
  await assert.rejects(k.open(q), /daily spending limit/);
  assert.equal(asked, 1);
  assert.equal(c.sent.length, 1);
});

test("with no daily limit given, a day's spending stops at the open-at-once limit", () => {
  const g = new SpendGuard(guard, () => 0);
  g.reserve(300_000_000n);
  assert.throws(() => g.reserve(1n), /daily spending limit/);
});

test("the day's spending survives a restart, ages out after 24 hours, and a damaged ledger counts as spent", () => {
  const file = ledger(); let t = 1_000_000_000;
  const make = () => new SpendGuard({ ...roomy, maxUsdcPerDay: 100n }, () => t, file);
  const release = make().reserve(60n);
  assert.throws(() => make().reserve(50n), /daily spending limit/);
  release();
  make().reserve(100n);
  t += 86_400_001;
  make().reserve(100n);
  writeFileSync(file, "{not json");
  assert.throws(() => make().reserve(1n), /daily spending limit/);
  writeFileSync(file, JSON.stringify({ v: 1, opens: [], spends: [[t, "-500"]] }));
  assert.throws(() => make().reserve(1n), /daily spending limit/);
});

// The hosted MCP's quote for a paid read, signed with the kit: one limit for opens, credits and paid reads.
const wallet = await generateKeyPairSigner();
const feePayer = (await generateKeyPairSigner()).address, treasury = (await generateKeyPairSigner()).address;
const lifetime = { blockhash: "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k", lastValidBlockHeight: 100n };
const paidReads = () => new PaidReads({ cluster: "devnet", price: DEVNET_READ_PRICE, usdcMint: DEVNET_USDC, treasury, feePayer,
  quoteSecret: "x".repeat(32), quoteTtlSeconds: 120, publicUrl: "https://api.example/" }, { settle: async (p, r) => ({ success: true, payer: "P", transaction: "S", network: r.network, amount: r.amount }) });

test("a paid read over the hosted MCP spends the same day's limit as an open", async () => {
  const k = kit(fakeChain(), { guard: { ...roomy, maxUsdcPerDay: 100_000_000n + DEVNET_READ_PRICE } });
  const reads = paidReads();
  const server = new HostedMcp({ markets: { markets: async () => [] }, programId: programId.toBase58(), cluster: "devnet", paidReads: reads });
  const rpc = (meta) => server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "markets", arguments: {}, ...(meta ? { _meta: meta } : {}) } }, { overLimit: true });
  const quote = (await rpc()).result._meta["x402/payment-required"].accepts[0];
  const paid = await rpc({ "x402/payment": await buildExactPayment(quote, wallet, lifetime, { limit: k.guard }) });
  assert.ok(paid.result._meta["x402/payment-response"]);
  assert.equal(k.guard.spentToday(), DEVNET_READ_PRICE);
  await k.open(q);
  const next = (await rpc()).result._meta["x402/payment-required"].accepts[0];
  await assert.rejects(buildExactPayment(next, wallet, lifetime, { limit: k.guard }), /daily spending limit/);
});

test("the kit signs no payment without a limit, for mainnet, or in another token", async () => {
  const g = new SpendGuard(roomy);
  const req = paidReads().requirements();
  await assert.rejects(buildExactPayment(req, wallet, lifetime), /limit/);
  await assert.rejects(buildExactPayment({ ...req, network: X402_NETWORKS.mainnet }, wallet, lifetime, { limit: g }), /devnet/);
  await assert.rejects(buildExactPayment({ ...req, asset: treasury }, wallet, lifetime, { limit: g }), /USDC/);
  assert.equal(g.spentToday(), 0n);
});

test("the kit's process refuses a mainnet RPC, or one that is not what the secrets file says", async () => {
  const is = (h) => async () => h;
  await assert.rejects(assertKitCluster("devnet", is(MAINNET_GENESIS_HASH)), /devnet only/);
  await assert.rejects(assertKitCluster("localnet", is(MAINNET_GENESIS_HASH)), /devnet only/);
  await assert.rejects(assertKitCluster("mainnet", is(DEVNET_GENESIS_HASH)), /devnet only/);
  await assert.rejects(assertKitCluster("devnet", is("SomeOtherGenesis")), /devnet/);
  await assert.rejects(assertKitCluster("devnet", async () => { throw new Error("down"); }), /devnet/);
  await assertKitCluster("devnet", is(DEVNET_GENESIS_HASH));
  await assertKitCluster("localnet", is("SomeOtherGenesis"));
  await assert.rejects(assertKitCluster("localnet", async () => { throw new Error("down"); }), /could not be read/);
});

// ---- the kit's own limits and files --------------------------------------------------------------------------------------------------

test("the chain port signs nothing when the cluster cannot be read, and asks again each time", async () => {
  let genesis = async () => { throw new Error("down"); }, reads = 0, built = 0;
  const connection = {
    getGenesisHash: () => { reads++; return genesis(); },
    getLatestBlockhash: async () => { built++; throw new Error("reached the send"); },
  };
  const ix = [{ programId: program.programId, keys: [], data: Buffer.alloc(0) }];
  for (const declared of ["devnet", "localnet"]) {
    const port = anchorChain(connection, program, Keypair.generate(), declared);
    genesis = async () => { throw new Error("down"); };
    await assert.rejects(port.send(ix), /could not be read/);
    genesis = async () => "SomeOtherGenesis";
    if (declared === "devnet") await assert.rejects(port.send(ix), /confirmed as devnet/);
    else await assert.rejects(port.send(ix), /reached the send/);
    genesis = async () => DEVNET_GENESIS_HASH;
    await assert.rejects(port.send(ix), /reached the send/);
    genesis = async () => MAINNET_GENESIS_HASH;
    await assert.rejects(port.send(ix), /devnet only/);
  }
  assert.equal(reads, 8);
  assert.equal(built, 3);
});

test("a second kit on the same spending file is refused until the first lets go", () => {
  const ledgerFile = join(mkdtempSync(join(tmpdir(), "kit-lock-")), "data", "spend-guard.json");
  const first = kit(fakeChain(), { ledgerFile });
  assert.throws(() => kit(fakeChain(), { ledgerFile }), /holds/);
  first.release();
  kit(fakeChain(), { ledgerFile }).release();
});

test("the kit quotes and opens only on the markets in its list", async () => {
  const c = fakeChain(); const asked = [];
  const k = kit(c, { marketIds: [1], confirm: async (w) => { asked.push(w); return true; } });
  await assert.rejects(k.quote({ ...q, marketId: 7 }), /not in the kit's list/);
  await assert.rejects(k.open({ ...q, marketId: 7 }), /not in the kit's list/);
  assert.equal(asked.length + c.sent.length, 0);
  await k.open(q);
});

test("a market of an authority the kit does not trust is refused before anyone is asked", async () => {
  const asked = [];
  await assert.rejects(kit(fakeChain(), { expectedAuthority: Keypair.generate().publicKey.toBase58(), confirm: async (w) => { asked.push(w); return true; } }).open(q), /authority/);
  assert.equal(asked.length, 0);
});

test("a guard with a missing or malformed limit is refused, never unlimited", () => {
  const good = { maxCollateralPerOpen: "200000000", maxOpensPerDay: 2, maxOpenCollateral: "300000000" };
  assert.deepEqual(parseGuard(good), guard);
  assert.equal(parseGuard({ ...good, maxUsdcPerDay: 0 }).maxUsdcPerDay, 0n);
  assert.equal(parseGuard({ ...good, maxLamportsPerDay: "7" }).maxLamportsPerDay, 7n);
  for (const bad of [
    undefined, {}, { ...good, maxOpensPerDay: undefined }, { ...good, maxOpensPerDay: "2" }, { ...good, maxOpensPerDay: -1 }, { ...good, maxOpensPerDay: 1.5 },
    { ...good, maxCollateralPerOpen: undefined }, { ...good, maxOpenCollateral: "1e9" }, { ...good, maxUsdcPerDay: "" }, { ...good, maxUsdcPerDay: -1 },
    { ...good, maxOpenPerDay: 2 },
  ]) assert.throws(() => parseGuard(bad), /guard/, JSON.stringify(bad));
  assert.throws(() => new SpendGuard({ maxCollateralPerOpen: 1n, maxOpenCollateral: 1n }), /guard/);
  assert.equal(new SpendGuard({ ...guard, maxUsdcPerDay: 0n }).overDaily(1n) === null, false);
});

test("a clock that jumps forward and back does not erase what was spent", () => {
  const file = join(mkdtempSync(join(tmpdir(), "kit-clock-")), "spend-guard.json");
  const day = 86_400_000; let now = 100 * day;
  const g = new SpendGuard({ ...guard, maxUsdcPerDay: 100n }, () => now, file);
  g.reserve(100n);
  now += 2 * day;
  g.reserve(1n);
  now -= 2 * day;
  assert.throws(() => g.reserve(1n), /daily spending limit/);
  assert.equal(g.spentToday(), 100n, "the refused reading is the whole budget");
  now += 3 * day;
  assert.equal(g.spentToday(), 0n);
});

test("the daily SOL limit covers opens with their rent, and refreshes, and keeps enough back to close", async () => {
  const rent = 4_809_360n;
  const two = fakeChain();
  const k = kit(two, { guard: { ...roomy, maxLamportsPerDay: rent + 5_000n + 1_000_000n } });
  await k.open(q);
  await assert.rejects(k.open(q), /SOL/);
  assert.equal(two.sent.length, 1);

  const [key, a] = await ourAccount();
  const c = fakeChain(new Map([[key, a]]));
  const r = kit(c, { guard: { ...roomy, maxLamportsPerDay: 210_000n } });
  await r.refresh(key);
  await r.refresh(key);
  await assert.rejects(r.refresh(key), /SOL/);
  await r.close(key);
  assert.equal(c.sent.length, 3);
});

test("an open that is proven never to have landed gives its SOL back", async () => {
  const c = timingOut();
  const k = kit(c, { guard: { ...roomy, maxLamportsPerDay: 4_814_360n + 1_000_000n } });
  await assert.rejects(k.open(q), /timed out/);
  c.expired = async () => true;
  await assert.rejects(k.open(q), /timed out/);
  assert.equal(c.sent.length, 2);
});

test("reclaim closes a settled account of this key and nothing else", async () => {
  const [key, done] = await ourAccount({ done: {} });
  const c = fakeChain(new Map([[key, done]]));
  await kit(c).reclaim(key);
  assert.equal(c.sent.length, 1);
  assert.equal(c.sent[0][0].programId.equals(programId), true);
  assert.equal(slotNamed(c.sent[0][0]), "321");
  const [k2, open] = await ourAccount();
  await assert.rejects(kit(fakeChain(new Map([[k2, open]]))).reclaim(k2), /not settled/);
  const [k3, theirs] = await ourAccount({ done: {} });
  await assert.rejects(kit(fakeChain(new Map([[k3, { ...theirs, owner: Keypair.generate().publicKey }]]))).reclaim(k3), /another key/);
});

test("a damaged secrets file is refused without quoting any of it", () => {
  const f = join(mkdtempSync(join(tmpdir(), "kit-bad-")), "s.json");
  writeFileSync(f, '{"keypair":[23,60,97,,134,171,2]}', { mode: 0o600 });
  assert.throws(() => loadSecrets(f, "/nowhere"), (e) => /not valid JSON/.test(e.message) && !/23|134|\[/.test(e.message));
});

// ---- limits do not come back after a whole position cycle (AG2-H1) ------------------------------------------------------------------

/** A position account of this key at `pk`, as the chain would hold it. */
async function positionAt(pk) {
  const op = await newOpening(keys, pk, { side: 0, N: 198_000_000n, tierIndex: 0, widthBps: 1500 });
  const [, template] = await ourAccount();
  return { ...template, commitment: [...Buffer.from(op.commitment.toString(16).padStart(64, "0"), "hex")], memo: op.memo };
}
const accountIndex = idl.instructions.find((i) => i.name === "request_open").accounts.findIndex((a) => a.name === "account");

/** A chain that keeps the accounts opens create. Every blockhash is already expired when asked. `how.timeout`: the send lands but throws. */
function living(how = {}) {
  const accounts = new Map();
  const c = fakeChain(accounts);
  c.expired = async () => true;
  c.opens = [];
  c.send = async (ixs, built) => {
    built?.({ lastValid: 500 });
    c.sent.push(ixs);
    const open = ixs.find((ix) => ix.programId.equals(programId) && ix.keys.length === 8);
    if (built && open) {
      const pk = open.keys[accountIndex].pubkey;
      accounts.set(pk.toBase58(), await positionAt(pk));
      c.opens.push(pk.toBase58());
      if (how.timeout) throw new Error("confirmation timed out");
    }
    return `sig${c.sent.length}`;
  };
  c.accounts = accounts;
  return c;
}
const oneADay = { ...roomy, maxOpensPerDay: 1, maxUsdcPerDay: 100_000_000n };

/** Close, fill, settle, mark done and reclaim, as the kit's own tools do it. */
async function finish(k, c, account) {
  await k.close(account);
  c.accounts.get(account).status = { closed: {} };
  await k.settle(account);
  c.accounts.get(account).status = { done: {} };
  await k.reclaim(account);
  c.accounts.delete(account);
}

for (const timeout of [false, true]) {
  test(`open, close, settle, reclaim gives no limit back, over several tries and a restart (${timeout ? "the open's result unknown" : "normal send"})`, async () => {
    const how = { timeout }, c = living(how);
    const ledgerFile = join(mkdtempSync(join(tmpdir(), "kit-cycle-")), "spend-guard.json");
    let k = kit(c, { guard: oneADay, ledgerFile });
    if (timeout) await assert.rejects(k.open(q), /timed out/);
    else await k.open(q);
    await finish(k, c, c.opens[0]);
    for (let i = 0; i < 3; i++) await assert.rejects(k.open(q), /limit/);
    k.release();
    k = kit(c, { guard: oneADay, ledgerFile });
    await assert.rejects(k.open(q), /limit/);
    assert.equal(c.opens.length, 1);
    assert.equal(k.guard.spentToday(), 100_000_000n);
    k.release();
  });
}

test("a position seen only by refund or reclaim is counted as landed", async () => {
  const c = living({ timeout: true });
  const k = kit(c, { guard: oneADay });
  await assert.rejects(k.open(q), /timed out/);
  c.accounts.get(c.opens[0]).status = { done: {} };
  await k.reclaim(c.opens[0]);
  c.accounts.clear();
  await assert.rejects(k.open(q), /limit/);
});

test("an RPC that lags behind a sent open, list and account both, gives nothing back", async () => {
  const c = living();
  c.owned = async () => [];
  c.account = async () => null;
  const k = kit(c, { guard: oneADay });
  await k.open(q);
  await assert.rejects(k.open(q), /limit/);
  assert.equal(c.opens.length, 1);
});

test("an open that fails before anything is built gives its reservation back (AG2-L1)", async () => {
  const c = fakeChain();
  let fail = true;
  const send = c.send;
  c.send = async (ixs, built) => { if (fail) throw new Error("the cluster could not be read"); built?.({ lastValid: 500 }); return send(ixs); };
  const k = kit(c, { guard: oneADay });
  await assert.rejects(k.open(q), /could not be read/);
  assert.equal(k.guard.spentToday(), 0n);
  fail = false;
  await k.open(q);
});

// ---- an exit is never held back by the kit's own records (AG2-M1) -------------------------------------------------------------------

const DAY = 86_400_000;
/** A chain holding one position of this key, and a kit on a spending file with a settable clock. */
async function holdingWith(status = { open: {} }, o = {}) {
  const [key, a] = await ourAccount(status);
  const c = fakeChain(new Map([[key, a]]));
  const clock = { t: 100 * DAY }, warned = [];
  const ledgerFile = join(mkdtempSync(join(tmpdir(), "kit-exit-")), "spend-guard.json");
  const k = kit(c, { guard: roomy, ledgerFile, now: () => clock.t, warn: (w) => warned.push(w), ...o });
  return { k, c, key, a, clock, warned, ledgerFile };
}
const broken = {
  "a damaged record": (h) => writeFileSync(h.ledgerFile, "{not json"),
  "a record from the future": (h) => writeFileSync(h.ledgerFile, JSON.stringify({ v: 2, opens: [], spends: [], sol: [[h.clock.t + DAY, "5000"]] })),
  "a record that cannot be written": (h) => { h.k.guard.lock = { assertHeld() { throw new Error("disk full"); } }; },
};

test("a loop of failing exits is held when the record cannot be written, so none is counted", async () => {
  const h = await holdingWith({ open: {} }, { guard: roomy });
  broken["a record that cannot be written"](h);
  h.c.send = async () => { throw new Error("rpc down"); };
  await assert.rejects(h.k.close(h.key), /rpc down/);
  await assert.rejects(h.k.close(h.key), /30 s/);
  h.clock.t += 30_000;
  await assert.rejects(h.k.close(h.key), /rpc down/);
});

for (const [name, damage] of Object.entries(broken)) {
  test(`close, settle and refresh still go with ${name}, with a warning; opens do not`, async () => {
    for (const [op, status] of [["close", { open: {} }], ["refresh", { open: {} }], ["settle", { closed: {} }], ["reclaim", { done: {} }]]) {
      const h = await holdingWith(status, { guard: roomy });
      damage(h);
      await h.k[op](h.key);
      assert.equal(h.c.sent.length, 1, op);
      assert.ok(h.warned.length > 0, `${op} warns`);
      await assert.rejects(h.k.open(q), /record|limit|disk full/);
      assert.equal(h.c.sent.length, 1);
      h.k.release();
    }
  });
}

test("a refused open names the damaged record", async () => {
  const h = await holdingWith();
  writeFileSync(h.ledgerFile, "{not json");
  await assert.rejects(h.k.open(q), (e) => /cannot be read/.test(e.message) && e.message.includes("spend-guard.json"));
  h.k.release();
});

test("refund still goes with a damaged record or the allowance spent", async () => {
  for (const [name, damage] of [["spent", () => {}], ...Object.entries(broken)]) {
    const h = await holdingWith({ open: {} }, { guard: { ...roomy, maxLamportsPerDay: 0n } });
    Object.assign(h.a, oldProofs);
    damage(h);
    await h.k.refund(h.key);
    assert.equal(h.c.sent.length, 1, name);
    assert.ok(h.warned.length > 0, name);
    h.k.release();
  }
});

test("with the allowance spent, a failing exit is held for 30 seconds per position and then tried again", async () => {
  const h = await holdingWith({ open: {} }, { guard: { ...roomy, maxLamportsPerDay: 0n } });
  const send = h.c.send;
  let down = true, tries = 0;
  h.c.send = async (ixs) => { tries++; if (down) throw new Error("rpc down"); return send(ixs); };
  await assert.rejects(h.k.close(h.key), /rpc down/);
  await assert.rejects(h.k.close(h.key), /30 s/);
  assert.equal(tries, 1);
  h.clock.t += 30_000;
  down = false;
  await h.k.close(h.key);
  h.k.release();
});

test("with the allowance spent, a needed refresh goes and a redundant one waits", async () => {
  const h = await holdingWith({ open: {} }, { guard: { ...roomy, maxLamportsPerDay: 0n } });
  const sent = () => h.c.sent.length;
  await h.k.refresh(h.key);
  await assert.rejects(h.k.refresh(h.key), /SOL/);
  h.clock.t += 600_000;
  await h.k.refresh(h.key);
  assert.equal(sent(), 2);
  for (const needed of [() => { h.a.hi = 99n * Q; }, () => { h.a.hi = 115n * Q; h.a.rangeExpiry = 10_000 + 3_000; }]) {
    needed();
    await assert.rejects(h.k.refresh(h.key), /SOL/, "not within a minute of the last one");
    h.clock.t += 60_000;
    await h.k.refresh(h.key);
  }
  assert.equal(sent(), 4);
  h.k.release();
});

test("a failing send inside the allowance can be retried at once", async () => {
  const h = await holdingWith();
  h.c.send = async () => { throw new Error("rpc down"); };
  await assert.rejects(h.k.close(h.key), /rpc down/);
  await assert.rejects(h.k.close(h.key), /rpc down/);
  h.k.release();
});

// ---- the user is told when refreshes run low or are refused ------------------------------------------------------------------------

test("refreshes running low or refused say so, with the time left in range, in the result and on stderr", async () => {
  // 200,000 lamports are kept back for exits: this leaves three refreshes.
  const h = await holdingWith({ open: {} }, { guard: { ...roomy, maxLamportsPerDay: 215_000n } });
  h.a.rangeExpiry = 10_000 + 7_500;
  const first = await h.k.refresh(h.key);
  assert.match(first.warning, /2 refreshes left/);
  assert.match(first.warning, /in range/);
  assert.match(h.warned.at(-1), /2 refreshes left/);
  await h.k.refresh(h.key);
  await h.k.refresh(h.key);
  await assert.rejects(h.k.refresh(h.key), (e) => /SOL/.test(e.message) && /2 h 5 min left/.test(e.message) && e.message.length <= 300 && !e.message.includes("\n"));
  assert.match(h.warned.at(-1), /2 h 5 min left/);
  h.c.send = async () => { throw new Error("rpc down"); };
  h.clock.t += 600_000;
  h.a.hi = 99n * Q;
  await assert.rejects(h.k.refresh(h.key), /rpc down.*outside its range/);
  h.k.release();
});

test("plenty of refreshes left gives no warning", async () => {
  const h = await holdingWith();
  assert.equal((await h.k.refresh(h.key)).warning, undefined);
  assert.equal(h.warned.length, 0);
  h.k.release();
});

// ---- real proofs ----------------------------------------------------------------------------------------------------------------------

const build = new URL("../../zk/build/", import.meta.url).pathname;
const noKeys = !existsSync(`${build}open_final.zkey`) && "zk/build (DEV proving keys) not present";
after(() => terminateProver());

test("the kit's open, refresh and settle prove with the current circuit files and verify against the program's keys", { skip: noKeys }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "circuits-"));
  for (const c of ["open", "refresh", "settle"]) { symlinkSync(`${build}${c}_js/${c}.wasm`, `${dir}/${c}.wasm`); symlinkSync(`${build}${c}_final.zkey`, `${dir}/${c}_final.zkey`); }
  const real = nodeProver(dir);
  const proved = [];
  const prover = { prove: async (c, w) => {
    const { proof: p, publicSignals } = await snarkjs.groth16.fullProve(w, `${dir}/${c}.wasm`, `${dir}/${c}_final.zkey`);
    const vk = JSON.parse(readFileSync(new URL(`../../zk/spec/vkeys/${c}_vkey.json`, import.meta.url)));
    assert.equal(await snarkjs.groth16.verify(vk, publicSignals, p), true, c);
    const out = await real.prove(c, w);
    assert.deepEqual(out.publicSignals, publicSignals);
    proved.push(c);
    return out;
  } };
  await kit(fakeChain(), { prover }).open(q);
  const openPos = await holding({ open: {} });
  await kit(openPos.chain(), { prover }).refresh(openPos.k);
  const closed = await holding({ closed: {} });
  await kit(closed.chain(), { prover }).settle(closed.k);
  assert.deepEqual(proved, ["open", "refresh", "settle"]);
});

test("the real chain port signs and simulates nothing on a mainnet RPC, whatever was declared", async () => {
  let touched = 0;
  const connection = { getGenesisHash: async () => MAINNET_GENESIS_HASH, getLatestBlockhash: async () => { touched++; throw new Error("not reached"); } };
  const port = anchorChain(connection, program, Keypair.generate());
  await assert.rejects(port.send([]), /devnet only/);
  await assert.rejects(port.simulate([]), /devnet only/);
  assert.equal(touched, 0);
});

test("what a transaction takes is read from the token account before and in the simulation", async () => {
  const account = (amount) => { const d = Buffer.alloc(165); d.writeBigUInt64LE(amount, 64); return d; };
  let after = account(400_000_000n), asked;
  const connection = {
    getGenesisHash: async () => DEVNET_GENESIS_HASH,
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 9 }),
    getAccountInfo: async () => ({ data: account(500_000_000n) }),
    simulateTransaction: async (_tx, config) => { asked = config; return { value: { err: null, accounts: after ? [{ data: [after.toString("base64"), "base64"] }] : null } }; },
  };
  const signer = Keypair.generate(), ata = Keypair.generate().publicKey;
  const port = anchorChain(connection, program, signer);
  const ix = [{ programId: program.programId, keys: [], data: Buffer.alloc(0) }];
  assert.deepEqual(await port.spendOf(ix, ata), { err: null, spent: 100_000_000n });
  assert.deepEqual(asked.accounts.addresses, [ata.toBase58()]);
  after = null;
  assert.ok((await port.spendOf(ix, ata)).err, "no balance in the answer is not an approval");
});

// ---- the yes is for exactly what is sent (AG-M1) ------------------------------------------------------------------------------------

/** A chain whose market can be changed while a test runs. `reads` counts market reads. */
function moving(change = {}) {
  const c = fakeChain();
  const state = { raw: { ...rawMarket, ...change }, reads: 0 };
  c.market = async () => { state.reads++; c.onRead?.(state); return { raw: state.raw, markQ64: state.raw.markQ64, now: 10_000, remaining: [] }; };
  return { c, state };
}
const dearer = { tiers: [1_000_000_000n, 1_000_000_000n, 10_000_000_000n], openFee: 901_000_000n, paramsVersion: 2 };

test("the question shows the market, side, size, collateral, fee, the total taken and the rent", async () => {
  const asked = [];
  await kit(fakeChain(), { confirm: async (w) => { asked.push(w); return true; } }).open(q);
  for (const part of [/long on market 1/, /size 198 USDC/, /2x/, /collateral 99 USDC/, /open fee 1 USDC/, /100 USDC is taken/, /rent 0\.00\d+ SOL/]) assert.match(asked[0], part);
});

for (const [when, at] of [["while the user is asked", "ask"], ["between the quote and the proof", 2], ["while proving", "prove"], ["just before sending", "send"]]) {
  test(`a tier, fee or version change ${when} is refused, and nothing is sent`, async () => {
    const { c, state } = moving();
    let proved = false;
    if (at === 2) c.onRead = (s) => { if (s.reads === 2) s.raw = { ...s.raw, ...dearer }; };
    if (at === "send") c.onRead = (s) => { if (proved && s.reads >= 4) s.raw = { ...s.raw, ...dearer }; };
    const k = kit(c, {
      guard: { ...roomy },
      confirm: async () => { if (at === "ask") state.raw = { ...state.raw, tiers: [400_000_000n, 1n, 1n] , paramsVersion: 2 }; return true; },
      prover: { prove: async () => { proved = true; if (at === "prove") state.raw = { ...state.raw, ...dearer }; return proof; } },
    });
    await assert.rejects(k.open(q), /changed since/);
    assert.equal(c.sent.length, 0);
    assert.equal(k.guard.spentToday(), 0n);
  });
}

test("a change of the market's authority after the yes is refused too", async () => {
  const { c, state } = moving({ authority: Keypair.generate().publicKey });
  const k = kit(c, { confirm: async () => { state.raw = { ...state.raw, authority: Keypair.generate().publicKey }; return true; } });
  await assert.rejects(k.open(q), /changed since/);
  assert.equal(c.sent.length, 0);
});

test("a simulation that takes more than the approved total, or fails, sends nothing", async () => {
  for (const [answer, why] of [[{ err: null, spent: 100_000_001n }, /more than/], [{ err: { InstructionError: [1, "x"] }, spent: 0n }, /simulation/]]) {
    const c = { ...fakeChain(), spendOf: async () => answer };
    const k = kit(c);
    await assert.rejects(k.open(q), why);
    assert.equal(c.sent.length, 0);
    assert.equal(k.guard.spentToday(), 0n);
  }
});

test("the per-open limit counts the fee", async () => {
  const { c } = moving({ tiers: [300_000_000n, 1_000_000_000n, 10_000_000_000n], openFee: 150_000_000n });
  await assert.rejects(kit(c, { guard: { ...roomy, maxCollateralPerOpen: 200_000_000n } }).open(q), /per-open/);
});

// ---- opens per day and collateral open at once (AG-M2) --------------------------------------------------------------------------------

const five = async (k) => (await Promise.allSettled([1, 2, 3, 4, 5].map(() => k.open(q)))).filter((r) => r.status === "fulfilled").length;

test("five opens at once cannot pass the opens-per-day limit", async () => {
  const c = fakeChain();
  assert.equal(await five(kit(c, { guard: { ...roomy, maxOpensPerDay: 1 } })), 1);
  assert.equal(c.sent.length, 1);
});

test("five opens at once cannot pass the collateral-open-at-once limit", async () => {
  const c = fakeChain();
  assert.equal(await five(kit(c, { guard: { ...roomy, maxOpenCollateral: 150_000_000n, maxUsdcPerDay: 10_000_000_000n } })), 1);
  assert.equal(c.sent.length, 1);
});

const timingOut = () => {
  const c = fakeChain();
  c.send = async (ixs, built) => { c.sent.push(ixs); built?.({ lastValid: 500 }); throw new Error("confirmation timed out"); };
  return c;
};

test("a send that times out stays counted while the chain has not shown its outcome", async () => {
  const c = timingOut();
  const k = kit(c, { guard: { ...roomy, maxOpensPerDay: 1 } });
  await assert.rejects(k.open(q), /timed out/);
  await assert.rejects(k.open(q), /limit of opens/);
  assert.equal(c.sent.length, 1);
  assert.equal(k.guard.spentToday(), 100_000_000n);
});

test("once the blockhash has expired with no account on chain, the reservation is given back", async () => {
  const c = timingOut();
  const k = kit(c, { guard: { ...roomy, maxOpensPerDay: 1 } });
  await assert.rejects(k.open(q), /timed out/);
  c.expired = async (lastValid) => { assert.equal(lastValid, 500); return true; };
  await assert.rejects(k.open(q), /timed out/);
  assert.equal(c.sent.length, 2);
  assert.equal(k.guard.spentToday(), 100_000_000n);
});

test("an open that did land is counted from the chain, not twice", async () => {
  const accounts = new Map();
  const c = fakeChain(accounts);
  const k = kit(c, { guard: { ...roomy, maxOpenCollateral: 200_000_000n, maxUsdcPerDay: 10_000_000_000n } });
  const first = await k.open(q);
  accounts.set(first.account, (await ourAccount({ pendingOpen: {} }))[1]);
  await k.open(q); // 99 on chain + 99 reserved would be over 200 if counted twice
  assert.equal(c.sent.length, 2);
});

test("the question names the price, and a price that moved past the market's band since is refused", async () => {
  for (const [to, refused] of [[102n * Q, true], [98n * Q, true], [100n * Q + Q / 2n, false]]) {
    const { c, state } = moving(), asked = [];
    const approve = async (what) => { asked.push(what); state.raw = { ...state.raw, markQ64: to }; return true; };
    const k = kit(c, { guard: roomy });
    if (refused) await assert.rejects(k.open(q, approve), /price moved/);
    else await k.open(q, approve);
    assert.match(asked[0], /price near 100\b/);
    assert.equal(c.sent.length, refused ? 0 : 1);
  }
});

test("the rent of a position account is the same whoever opens it: 128 bytes of overhead plus the account", async () => {
  const { accountRent } = await import("../dist/agent/kit.js");
  const program = { account: { zkAccount: { size: 563 } } };
  assert.equal(accountRent(program), 691n * 6_960n);
});
