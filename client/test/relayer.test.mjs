// Policy and server tests for the fee relayer, against a fake RPC.
// Run: npx tsc --outDir dist && node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  AccountRole,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  partiallySignTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import { getTransactInstructionAsync, TransactWithdrawal } from "@heliuslabs/spr/instructions";
import { SHIELDED_POOL_CPI_AUTHORITY } from "@heliuslabs/spr/interface";
import { Relayer, PROGRAMS, createRelayerServer, sponsoredMintsFor, poolSplWithdrawalAmount, DEFAULT_LIMITS } from "../dist/relayer.js";

const SYSTEM = "11111111111111111111111111111111";
const disc = (n) => new Uint8Array(createHash("sha256").update(`global:${n}`).digest().subarray(0, 8));
const W = AccountRole.WRITABLE, WS = AccountRole.WRITABLE_SIGNER, R = AccountRole.READONLY;
const meta = (address, role) => ({ address, role });
const someAddrs = async (n) => Promise.all(Array.from({ length: n }, async () => (await generateKeyPairSigner()).address));

function fakeRpc({ spend = 2_100_000n, fee = 5_000n, simErr = null } = {}) {
  const calls = { sent: 0 };
  const balance = 1_000_000_000n;
  return {
    calls,
    getBalance: () => ({ send: async () => ({ value: balance }) }),
    getFeeForMessage: () => ({ send: async () => ({ value: fee }) }),
    simulateTransaction: () => ({ send: async () => ({ value: { err: simErr, accounts: [{ lamports: balance - spend }], logs: [] } }) }),
    sendTransaction: () => ({ send: async () => { calls.sent++; return "FakeSig" + calls.sent; } }),
  };
}

async function build({ feePayer, instructions, signers }) {
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k", lastValidBlockHeight: 100n }, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  const tx = compileTransaction(msg);
  const signed = signers.length ? await partiallySignTransaction(signers.map((s) => s.keyPair), tx) : tx;
  return getBase64EncodedWireTransaction(signed);
}

async function requestOrderIx(owner, payer) {
  const rest = await someAddrs(8);
  return {
    programAddress: PROGRAMS.perps,
    accounts: [meta(owner, WS), meta(payer, WS), ...rest.map((a) => meta(a, W))],
    data: new Uint8Array([...disc("request_order"), ...new Uint8Array(41)]),
  };
}

async function setup(rpcOpts) {
  const relayerSigner = await generateKeyPairSigner();
  const trader = await generateKeyPairSigner();
  const rpc = fakeRpc(rpcOpts);
  const relayer = new Relayer(rpc, relayerSigner);
  return { relayer, relayerSigner, trader, rpc, R: relayerSigner.address, T: trader.address };
}

test("sponsors a request_order where the relayer pays rent", async () => {
  const { relayer, trader, rpc, R, T } = await setup();
  const wire = await build({ feePayer: R, instructions: [await requestOrderIx(T, R)], signers: [trader] });
  const out = await relayer.sponsor(wire, "c:test");
  assert.equal(out.ok, true, out.code);
  assert.equal(out.spentLamports, 2_100_000n);
  assert.equal(rpc.calls.sent, 1);
});

test("refuses when the relayer is not the fee payer", async () => {
  const { relayer, trader, T, R } = await setup();
  const wire = await build({ feePayer: T, instructions: [await requestOrderIx(T, R)], signers: [trader] });
  assert.equal((await relayer.sponsor(wire, "c")).code, "fee_payer");
});

test("refuses a system transfer out of the relayer", async () => {
  const { relayer, trader, R, T } = await setup();
  const ix = { programAddress: SYSTEM, accounts: [meta(R, WS), meta(T, W)], data: new Uint8Array([2, 0, 0, 0, 0, 202, 154, 59, 0, 0, 0, 0]) };
  const wire = await build({ feePayer: R, instructions: [await requestOrderIx(T, R), ix], signers: [trader] });
  const out = await relayer.sponsor(wire, "c");
  assert.equal(out.code, "program");
});

test("refuses the relayer as a token transfer authority", async () => {
  const { relayer, trader, R, T } = await setup();
  const [src, dst] = await someAddrs(2);
  const ix = { programAddress: PROGRAMS.token, accounts: [meta(src, W), meta(dst, W), meta(R, WS)], data: new Uint8Array([3, 1, 0, 0, 0, 0, 0, 0, 0]) };
  const wire = await build({ feePayer: R, instructions: [ix, await requestOrderIx(T, T)], signers: [trader] });
  assert.equal((await relayer.sponsor(wire, "c")).code, "relayer_authority");
});

test("refuses the relayer in the owner slot of request_order", async () => {
  const { relayer, R } = await setup();
  const wire = await build({ feePayer: R, instructions: [await requestOrderIx(R, R)], signers: [] });
  assert.equal((await relayer.sponsor(wire, "c")).code, "relayer_position");
});

test("refuses other perps instructions and unknown programs", async () => {
  const { relayer, trader, R, T } = await setup();
  const liq = { programAddress: PROGRAMS.perps, accounts: [meta(T, WS)], data: disc("liquidate") };
  let wire = await build({ feePayer: R, instructions: [liq], signers: [trader] });
  assert.equal((await relayer.sponsor(wire, "c")).code, "perps_instruction");
  const [other] = await someAddrs(1);
  wire = await build({ feePayer: R, instructions: [{ programAddress: other, accounts: [meta(T, WS)], data: new Uint8Array([0]) }], signers: [trader] });
  assert.equal((await relayer.sponsor(wire, "c")).code, "program");
});

test("sponsors claim_settlement (an ADL payout credited to a flat position, RT-02) but never with the relayer in it", async () => {
  const { relayer, trader, R, T } = await setup();
  const claim = (who) => ({ programAddress: PROGRAMS.perps, accounts: [meta(T, WS), meta(who, W)], data: disc("claim_settlement") });
  let wire = await build({ feePayer: R, instructions: [claim(T)], signers: [trader] });
  assert.equal((await relayer.sponsor(wire, "c")).ok, true);
  wire = await build({ feePayer: R, instructions: [claim(R)], signers: [trader] });
  assert.equal((await relayer.sponsor(wire, "c")).code, "relayer_position");
});

test("only CreateIdempotent is sponsored on the ATA program", async () => {
  const { relayer, trader, R, T, mint } = await setupMint();
  const [ata] = await someAddrs(1);
  const ix = (data) => ({ ...ataIx(R, ata, T, mint), data: new Uint8Array(data) });
  let wire = await build({ feePayer: R, instructions: [ix([0]), claimIx(T)], signers: [trader] });
  assert.equal((await relayer.sponsor(wire, "c")).code, "ata_instruction");
  wire = await build({ feePayer: R, instructions: [ix([1]), claimIx(T)], signers: [trader] });
  assert.equal((await relayer.sponsor(wire, "c")).ok, true);
});

test("refuses when the trading account has not signed", async () => {
  const { relayer, R, T } = await setup();
  const wire = await build({ feePayer: R, instructions: [await requestOrderIx(T, R)], signers: [] });
  assert.equal((await relayer.sponsor(wire, "c")).code, "missing_signature");
});

test("refuses when simulation shows too much spent", async () => {
  const { relayer, trader, R, T, rpc } = await setup({ spend: 10_000_000n });
  const wire = await build({ feePayer: R, instructions: [await requestOrderIx(T, R)], signers: [trader] });
  assert.equal((await relayer.sponsor(wire, "c")).code, "spend_too_high");
  assert.equal(rpc.calls.sent, 0);
});

test("refuses a failing simulation and a high fee", async () => {
  let s = await setup({ simErr: { InstructionError: [0, { Custom: 6005 }] } });
  let wire = await build({ feePayer: s.R, instructions: [await requestOrderIx(s.T, s.R)], signers: [s.trader] });
  assert.equal((await s.relayer.sponsor(wire, "c")).code, "simulation_failed");
  s = await setup({ fee: 1_000_000n });
  wire = await build({ feePayer: s.R, instructions: [await requestOrderIx(s.T, s.R)], signers: [s.trader] });
  assert.equal((await s.relayer.sponsor(wire, "c")).code, "fee_too_high");
});

test("rate-limits one trading account and its daily budget", async () => {
  const { relayer, trader, R, T } = await setup({ spend: 1_000n });
  const wire = await build({ feePayer: R, instructions: [await requestOrderIx(T, R)], signers: [trader] });
  for (let i = 0; i < 20; i++) assert.equal((await relayer.sponsor(wire, `c:${i}`)).ok, true);
  assert.equal((await relayer.sponsor(wire, "c:new")).code, "account_rate");
  const s2 = await setup({ spend: 4_000_000n });
  const w2 = await build({ feePayer: s2.R, instructions: [await requestOrderIx(s2.T, s2.R)], signers: [s2.trader] });
  for (let i = 0; i < 4; i++) assert.equal((await s2.relayer.sponsor(w2, `c:${i}`)).ok, true);
  assert.equal((await s2.relayer.sponsor(w2, "c:x")).code, "account_budget");
});

test("client keys are salted hashes, not IPs", async () => {
  const { relayer } = await setup();
  const k = await relayer.clientKey("203.0.113.7");
  // A random-salted hex HMAC can contain "203" by chance, so check the shape and that the IP itself is absent.
  assert.match(k, /^c:[0-9a-f]{32}$/);
  assert.ok(!k.includes("203.0.113.7"));
  assert.equal(k, await relayer.clientKey("203.0.113.7"));
});

test("HTTP server sponsors and refuses", async () => {
  const { relayer, trader, R, T } = await setup();
  const server = createRelayerServer(relayer).listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const info = await (await fetch(`${base}/v1/info`)).json();
    assert.equal(info.relayer, R);
    const wire = await build({ feePayer: R, instructions: [await requestOrderIx(T, R)], signers: [trader] });
    let res = await fetch(`${base}/v1/sponsor`, { method: "POST", body: JSON.stringify({ transaction: wire }) });
    assert.equal(res.status, 200);
    assert.match((await res.json()).signature, /^FakeSig/);
    res = await fetch(`${base}/v1/sponsor`, { method: "POST", body: "not json" });
    assert.equal(res.status, 400);
    res = await fetch(`${base}/v1/sponsor`, { method: "POST", body: "x".repeat(20_000) });
    assert.equal(res.status, 413);
  } finally {
    server.close();
  }
});

// ---------------------------------------------------------------------------
// OC-05: ATA rent and Rings account positions
// ---------------------------------------------------------------------------

const ataIx = (R, ata, owner, mint) => ({
  programAddress: PROGRAMS.ata,
  accounts: [meta(R, WS), meta(ata, W), meta(owner, R), meta(mint, R), meta(SYSTEM, R), meta(PROGRAMS.token, R)],
  data: new Uint8Array([1]),
});
const poolIx = (tag, accounts) => ({ programAddress: PROGRAMS.shieldedPool, accounts, data: new Uint8Array([tag, 0, 0, 0]) });

async function setupMint(rpcOpts) {
  const s = await setup(rpcOpts);
  const [mint] = await someAddrs(1);
  const relayer = new Relayer(s.rpc, s.relayerSigner, { sponsoredMints: [mint] });
  return { ...s, relayer, mint };
}

const claimIx = (owner) => ({ programAddress: PROGRAMS.perps, accounts: [meta(owner, WS), meta(owner, W)], data: disc("claim_settlement") });

/** A real Rings transact instruction (SDK builder, dummy proof) withdrawing `amount` of `mint` to `ata`. */
async function ringsWithdrawal({ payer, owner, mint, ata, amount }) {
  const [inputTree, outputTree, iface] = await someAddrs(3);
  return getTransactInstructionAsync({
    payer: { address: payer },
    inputTree,
    outputTree,
    ownerSigners: [{ address: owner }],
    withdrawal: TransactWithdrawal.spl({ mint, splTokenInterface: iface, recipientTokenAccount: ata, tokenProgram: PROGRAMS.token }),
    data: {
      expiryUnixTs: 0n,
      txViewingPk: new Uint8Array(33),
      salt: new Uint8Array(16),
      interfaceTransfers: [{ kind: "splWithdrawal", amount, splInterfaceBump: 254 }],
      outputs: [],
      messages: [],
      privateTxHash: new Uint8Array(32),
      circuit: { kind: "confidentialSigner", inputs: 1, outputs: 2, publicAssetSlots: 1 },
      proof: { a: new Uint8Array(32), b: new Uint8Array(128), c: new Uint8Array(32) },
      inputs: [{ nullifierHash: new Uint8Array(32).fill(7), treeIndex: 0 }],
      treeContexts: [{ utxoTreeRootIndex: 0, nullifierTreeRootIndex: 0 }],
    },
  });
}

test("OC-05: the pool's CPI authority constant and the withdrawal amount parser match the SDK", async () => {
  const { R, T, mint } = await setupMint();
  const [ata] = await someAddrs(1);
  const ix = await ringsWithdrawal({ payer: R, owner: T, mint, ata, amount: 7_654_321n });
  assert.equal(poolSplWithdrawalAmount(ix.data), 7_654_321n);
  assert.ok(ix.accounts.some((a) => a.address === SHIELDED_POOL_CPI_AUTHORITY));
  assert.equal(ix.accounts.findIndex((a) => a.address === ata), ix.accounts.findIndex((a) => a.address === mint) + 2);
});

test("OC-05: refuses to pay rent for an ATA of an arbitrary mint, even next to a settlement claim", async () => {
  const { relayer, trader, R, T } = await setupMint();
  const [ata, junkMint] = await someAddrs(2);
  const wire = await build({ feePayer: R, instructions: [ataIx(R, ata, T, junkMint), claimIx(T)], signers: [trader] });
  assert.equal((await relayer.sponsor(wire, "c")).code, "ata_mint");
});

test("OC-05: refuses an ATA of the right mint with nothing behind it", async () => {
  const { relayer, R, T, mint } = await setupMint();
  const [ata] = await someAddrs(1);
  const wire = await build({ feePayer: R, instructions: [ataIx(R, ata, T, mint)], signers: [] });
  assert.equal((await relayer.sponsor(wire, "c")).code, "ata_unpaired");
});

test("OC-05: refuses an ATA whose owner is not the signer of the claim in the same transaction", async () => {
  const { relayer, trader, R, T, mint } = await setupMint();
  const [ata, victim] = await someAddrs(2);
  const wire = await build({ feePayer: R, instructions: [ataIx(R, ata, victim, mint), claimIx(T)], signers: [trader] });
  assert.equal((await relayer.sponsor(wire, "c")).code, "ata_unpaired");
});

test("OC-05: still sponsors a settlement claim with its own USDC ATA, and counts the rent as spend", async () => {
  const { relayer, trader, R, T, mint, rpc } = await setupMint({ spend: 2_044_280n });
  const [ata] = await someAddrs(1);
  const wire = await build({ feePayer: R, instructions: [ataIx(R, ata, T, mint), claimIx(T)], signers: [trader] });
  const out = await relayer.sponsor(wire, "c:ip1");
  assert.equal(out.ok, true, out.code);
  assert.equal(rpc.calls.sent, 1);
  // The simulated balance drop already includes the 2,039,280 lamports of ATA rent, so every counter carries it.
  assert.equal(out.spentLamports, 2_044_280n);
  assert.equal(await relayer.budget.spentToday("global"), 2_044_280n);
  assert.equal(await relayer.budget.spentToday("c:ip1"), 2_044_280n);
});

test("OC-05 farming route 1: an ATA next to a decrease (or any) order is not sponsored", async () => {
  const { relayer, trader, R, T, mint } = await setupMint();
  const [ata] = await someAddrs(1);
  const wire = await build({ feePayer: R, instructions: [ataIx(R, ata, T, mint), await requestOrderIx(T, R)], signers: [trader] });
  assert.equal((await relayer.sponsor(wire, "c")).code, "ata_unpaired");
});

test("OC-05 farming route 2: an increase order plus a funding transfer does not buy an ATA", async () => {
  const { relayer, trader, R, T, mint } = await setupMint();
  const [ata, src] = await someAddrs(2);
  const fund = { programAddress: PROGRAMS.token, accounts: [meta(src, W), meta(ata, W), meta(T, AccountRole.READONLY_SIGNER)], data: new Uint8Array([3, 1, 0, 0, 0, 0, 0, 0, 0]) };
  const wire = await build({ feePayer: R, instructions: [ataIx(R, ata, T, mint), fund, await requestOrderIx(T, R)], signers: [trader] });
  assert.equal((await relayer.sponsor(wire, "c")).code, "ata_unpaired");
});

test("OC-05 farming route 3: a Rings dust withdrawal does not buy an ATA; a real one into the ATA does", async () => {
  const { relayer, trader, R, T, mint } = await setupMint();
  const [ata, other] = await someAddrs(2);
  const send = async (amount, target = ata) =>
    relayer.sponsor(await build({ feePayer: R, instructions: [ataIx(R, ata, T, mint), await ringsWithdrawal({ payer: R, owner: T, mint, ata: target, amount })], signers: [trader] }), `c:${amount}:${target}`);
  assert.equal((await send(1_000_000n)).code, "ata_unpaired");
  assert.equal((await send(4_999_999n)).code, "ata_unpaired");
  assert.equal((await send(5_000_000n, other)).code, "ata_unpaired", "the ATA must be the transact's recipient slot");
  assert.equal((await send(5_000_000n)).ok, true);
});

test("OC-05: the Rings minimum is configurable", async () => {
  const s = await setup();
  const [mint, ata] = await someAddrs(2);
  const relayer = new Relayer(s.rpc, s.relayerSigner, { sponsoredMints: [mint], ringsMinWithdrawal: 20_000_000n });
  const wire = await build({ feePayer: s.R, instructions: [ataIx(s.R, ata, s.T, mint), await ringsWithdrawal({ payer: s.R, owner: s.T, mint, ata, amount: 10_000_000n })], signers: [s.trader] });
  assert.equal((await relayer.sponsor(wire, "c")).code, "ata_unpaired");
});

test("OC-05: a per-client daily lamport cap stops one IP that rotates trading accounts", async () => {
  assert.equal(DEFAULT_LIMITS.perClientDailyLamports, 50_000_000n);
  const s = await setup({ spend: 4_000_000n });
  const relayer = new Relayer(s.rpc, s.relayerSigner, { limits: { perClientDailyLamports: 10_000_000n } });
  for (let i = 0; i < 2; i++) {
    const t = await generateKeyPairSigner(); // a fresh trading account each time
    const wire = await build({ feePayer: s.R, instructions: [await requestOrderIx(t.address, s.R)], signers: [t] });
    assert.equal((await relayer.sponsor(wire, "c:one-ip")).ok, true);
  }
  const t = await generateKeyPairSigner();
  const wire = await build({ feePayer: s.R, instructions: [await requestOrderIx(t.address, s.R)], signers: [t] });
  assert.equal((await relayer.sponsor(wire, "c:one-ip")).code, "client_budget");
  assert.equal((await relayer.sponsor(wire, "c:other-ip")).ok, true);
});

test("M1: SPONSORED_MINTS defaults from the cluster; a non-mainnet cluster without it has no default", () => {
  assert.deepEqual(sponsoredMintsFor("mainnet", undefined), ["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"]);
  assert.equal(sponsoredMintsFor("devnet", undefined), undefined);
  assert.equal(sponsoredMintsFor("devnet", "  "), undefined);
  assert.deepEqual(sponsoredMintsFor("devnet", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v, 11111111111111111111111111111111"), ["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "11111111111111111111111111111111"]);
});

test("OC-05: the relayer key at a non-fee-payer position of a Rings instruction is refused", async () => {
  const { relayer, trader, R, T } = await setup();
  const [a, b, c] = await someAddrs(3);
  const at = (tag, i) => {
    const accounts = [meta(a, W), meta(b, W), meta(c, W), meta(a, W), meta(b, W), meta(T, AccountRole.READONLY_SIGNER)];
    accounts[i] = meta(R, WS);
    return poolIx(tag, accounts);
  };
  for (const [tag, i, ok] of [[16, 0, true], [16, 3, false], [16, 1, false], [15, 0, false], [15, 1, false], [17, 2, true], [17, 0, false], [22, 0, false], [7, 0, false], [99, 0, false]]) {
    const wire = await build({ feePayer: R, instructions: [at(tag, i)], signers: [trader] });
    const out = await relayer.sponsor(wire, `c:${tag}:${i}`);
    assert.equal(out.ok === true, ok, `tag ${tag} relayer at ${i}: ${out.code}`);
    if (!ok) assert.equal(out.code, "relayer_position");
  }
});

test("OC-05: the registry may charge the relayer only as the payer of register", async () => {
  const { relayer, trader, R, T } = await setup();
  const [rec] = await someAddrs(1);
  const reg = (tag, accounts) => ({ programAddress: PROGRAMS.userRegistry, accounts, data: new Uint8Array([tag, 0]) });
  let wire = await build({ feePayer: R, instructions: [reg(0, [meta(rec, W), meta(T, AccountRole.READONLY_SIGNER), meta(R, WS), meta(SYSTEM, R)])], signers: [trader] });
  assert.equal((await relayer.sponsor(wire, "c1")).ok, true);
  wire = await build({ feePayer: R, instructions: [reg(0, [meta(rec, W), meta(R, WS), meta(T, WS), meta(SYSTEM, R)])], signers: [trader] });
  assert.equal((await relayer.sponsor(wire, "c2")).code, "relayer_position");
  wire = await build({ feePayer: R, instructions: [reg(2, [meta(rec, W), meta(R, WS)])], signers: [] });
  assert.equal((await relayer.sponsor(wire, "c3")).code, "relayer_position");
});

test("M1: SPONSORED_MINTS=none is an explicit empty list: no ATA is sponsored, orders still are", async () => {
  assert.deepEqual(sponsoredMintsFor("devnet", "none"), []);
  assert.deepEqual(sponsoredMintsFor("mainnet", " NONE "), []);
  const s = await setup();
  const relayer = new Relayer(s.rpc, s.relayerSigner, { sponsoredMints: sponsoredMintsFor("devnet", "none") });
  const [ata, mint] = await someAddrs(2);
  let wire = await build({ feePayer: s.R, instructions: [ataIx(s.R, ata, s.T, mint), claimIx(s.T)], signers: [s.trader] });
  assert.equal((await relayer.sponsor(wire, "c")).code, "ata_mint");
  wire = await build({ feePayer: s.R, instructions: [await requestOrderIx(s.T, s.R)], signers: [s.trader] });
  assert.equal((await relayer.sponsor(wire, "c")).ok, true);
});

test("client keys: one store gives one salt; a second layer needs a 32+ character secret", async () => {
  const s = await setup();
  const { MemoryBudget } = await import("../dist/budget.js");
  const store = new MemoryBudget();
  const a = new Relayer(s.rpc, s.relayerSigner, { budget: store });
  const b = new Relayer(s.rpc, s.relayerSigner, { budget: store });
  assert.equal(await a.clientKey("203.0.113.7"), await b.clientKey("203.0.113.7"), "same store, same salt");
  assert.notEqual(await a.clientKey("203.0.113.7"), await a.clientKey("203.0.113.8"));
  const other = new Relayer(s.rpc, s.relayerSigner, { budget: new MemoryBudget() });
  assert.notEqual(await a.clientKey("203.0.113.7"), await other.clientKey("203.0.113.7"), "a different store has a different random salt");
  const secret = "x".repeat(32);
  const withSecret = new Relayer(s.rpc, s.relayerSigner, { budget: store, ipSecret: secret });
  assert.notEqual(await withSecret.clientKey("203.0.113.7"), await a.clientKey("203.0.113.7"));
  assert.match(await withSecret.clientKey("203.0.113.7"), /^c:[0-9a-f]{32}$/);
  const again = new Relayer(s.rpc, s.relayerSigner, { budget: new MemoryBudget(), ipSecret: secret });
  assert.notEqual(await again.clientKey("203.0.113.7"), await withSecret.clientKey("203.0.113.7"), "the same secret over a different salt gives different keys: the secret alone recreates nothing");
  assert.throws(() => new Relayer(s.rpc, s.relayerSigner, { ipSecret: "short" }), /at least 32/);
});
