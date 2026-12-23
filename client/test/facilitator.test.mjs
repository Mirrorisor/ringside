// x402 facilitator (agents spec section 5): policy and attack tests against a fake RPC (no network).
// Run: npx tsc --outDir dist && node --test test/facilitator.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AccountRole,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  generateKeyPairSigner,
  getTransactionDecoder,
  getBase64EncodedWireTransaction,
  partiallySignTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import { Facilitator, X402_NETWORKS, MEMO_PROGRAM, DEVNET_USDC, createFacilitatorServer, nonceKey, balancedRpcPool } from "../dist/facilitator.js";
import { SPONSOR_PROGRAMS } from "../dist/sponsor.js";
import { MemorySpent, RedisSpent, MemoryBudget, MemoryPending, FilePending } from "../dist/budget.js";

const W = AccountRole.WRITABLE, WS = AccountRole.WRITABLE_SIGNER, R = AccountRole.READONLY, RS = AccountRole.READONLY_SIGNER;
const meta = (address, role) => ({ address, role });
const le32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return [...b]; };
const le64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return [...b]; };
const FEE = 5_000n;
const NETWORK = X402_NETWORKS.devnet;
const NONCE = "q_0123456789abcdefXYZ";

function fakeRpc({ spend = FEE, fee = FEE, simErr = null, chainErr = null, blockhashValid = true, status = "confirmed" } = {}) {
  const calls = { sent: 0, simulated: 0 };
  let statusNoErr = false, st = status, ce = chainErr, bv = blockhashValid, statusThrows = false, bvf = true, finalizedHeight = 1_000n, heightThrows = false;
  // Ledger coverage: the send slot (context of the settle-time getLatestBlockhash) and the node's lowest kept slot.
  let sendSlot = 500n, minLedger = 0n, minThrows = false, latestThrows = false;
  calls.minLedger = 0;
  calls.blocks = 0;
  calls.identity = 0;
  // A tiny chain: one block per slot, block height = slot - 400 - (skipped slots below it). "skipped" slots never had a
  // block (normal); "holes" are blocks the chain has but this node's ledger lacks (a gap after a restart from a snapshot).
  let identity = "NodeA", identityThrows = false, blocksThrows = false;
  const skipped = new Set(), holes = new Set(), unfetchable = new Set(), emptyData = new Set(), blockSigs = new Map(), blockErrs = new Map(), noMeta = new Set();
  calls.getBlock = 0;
  const heightOf = (slot) => { let h = slot - 400n; for (const k of skipped) if (k < slot) h--; return h; };
  const finalizedSlot = () => finalizedHeight + 400n + BigInt(skipped.size);
  const present = (slot) => slot <= finalizedSlot() && !skipped.has(slot) && !holes.has(slot) && slot >= (typeof minLedger === "function" ? minLedger() : minLedger);
  calls.blockhashCommitments = [];
  calls.statusHistory = [];
  const balance = 1_000_000_000n;
  return {
    calls,
    getBalance: () => ({ send: async () => ({ value: balance }) }),
    getFeeForMessage: () => ({ send: async () => ({ value: fee }) }),
    simulateTransaction: () => ({ send: async () => { calls.simulated++; return { value: { err: simErr, accounts: [{ lamports: balance - spend }], logs: [] } }; } }),
    sendTransaction: () => ({ send: async () => { calls.sent++; return "FakeSig" + calls.sent; } }),
    isBlockhashValid: (_h, c) => ({ send: async () => { calls.blockhashCommitments.push(c?.commitment); return { value: c?.commitment === "finalized" ? bvf : bv }; } }),
    getSignatureStatuses: (_s, c) => ({ send: async () => { if (statusThrows) throw new Error("429 Too Many Requests"); calls.statusHistory.push(!!c?.searchTransactionHistory); if (statusNoErr && st) return { value: [{ confirmationStatus: st }] }; return { value: [st === null && !ce ? null : { err: ce, confirmationStatus: st }] }; } }),
    setStatusNoErr: (v) => { statusNoErr = v; },
    setStatusThrows: (v) => { statusThrows = v; },
    getLatestBlockhash: () => ({ send: async () => { if (latestThrows) throw new Error("503"); return { context: { slot: sendSlot }, value: { blockhash: "x", lastValidBlockHeight: 1_150n } }; } }),
    getMinimumLedgerSlot: () => ({ send: async () => { calls.minLedger++; if (minThrows) throw new Error("503"); return typeof minLedger === "function" ? minLedger() : minLedger; } }),
    setMinLedger: (v) => { minLedger = v; },
    setMinThrows: (v) => { minThrows = v; },
    setLatestThrows: (v) => { latestThrows = v; },
    setSendSlot: (v) => { sendSlot = v; },
    getBlockHeight: () => ({ send: async () => { if (heightThrows) throw new Error("503"); return finalizedHeight; } }),
    setFinalizedHeight: (v) => { finalizedHeight = v; },
    setHeightThrows: (v) => { heightThrows = v; },
    getIdentity: () => ({ send: async () => { calls.identity++; if (identityThrows) throw new Error("503"); return { identity }; } }),
    setIdentity: (v) => { identity = v; },
    setIdentityThrows: (v) => { identityThrows = v; },
    getSlot: () => ({ send: async () => finalizedSlot() }),
    getBlocks: (a, b) => ({ send: async () => { calls.blocks++; if (blocksThrows) throw new Error("503"); const out = []; for (let x = BigInt(a); x <= BigInt(b); x++) if (present(x)) out.push(x); return out; } }),
    getBlock: (slot, cfg) => ({ send: async () => {
      calls.getBlock++;
      slot = BigInt(slot);
      if (!present(slot)) throw new Error("Block not available for slot " + slot);
      let parent = slot - 1n;
      while (parent >= 0n && skipped.has(parent)) parent--;
      if (unfetchable.has(slot)) throw new Error("Slot " + slot + " was skipped, or missing in long-term storage");
      // A block the node lists but whose transaction data is not there: no signatures field at all.
      if (emptyData.has(slot)) return { blockHeight: heightOf(slot), parentSlot: parent };
      if (cfg?.transactionDetails === "accounts") {
        // The same block with each transaction's meta (err), as the node returns it.
        return { blockHeight: heightOf(slot), parentSlot: parent, transactions: (blockSigs.get(slot) ?? []).map((sig) => ({ transaction: { signatures: [sig] }, meta: noMeta.has(sig) ? null : { err: blockErrs.get(sig) ?? null } })) };
      }
      return { blockHeight: heightOf(slot), parentSlot: parent, signatures: blockSigs.get(slot) ?? [] };
    } }),
    setBlockErr: (sig, err) => { blockErrs.set(sig, err); },
    setNoMeta: (sig) => { noMeta.add(sig); },
    setUnfetchable: (xs) => { unfetchable.clear(); xs.forEach((x) => unfetchable.add(x)); },
    setEmptyData: (xs) => { emptyData.clear(); xs.forEach((x) => emptyData.add(x)); },
    setBlockSigs: (slot, sigs) => { blockSigs.set(slot, sigs); },
    setSkipped: (xs) => { skipped.clear(); xs.forEach((x) => skipped.add(x)); },
    setHoles: (xs) => { holes.clear(); xs.forEach((x) => holes.add(x)); },
    setBlocksThrows: (v) => { blocksThrows = v; },
    setBlockhashFinalized: (v) => { bvf = v; },
    setStatus: (v) => { st = v; },
    setChainErr: (v) => { ce = v; },
    setBlockhashValid: (v) => { bv = v; },
  };
}

async function setup(rpcOpts = {}, extra = {}) {
  const feePayer = await generateKeyPairSigner();
  const agent = await generateKeyPairSigner();
  const [treasury, treasuryUsdc, agentUsdc] = await Promise.all([0, 1, 2].map(async () => (await generateKeyPairSigner()).address));
  const rpc = fakeRpc(rpcOpts);
  const lines = [];
  const alerts = [];
  const clock = { t: Date.now() };
  const f = new Facilitator(rpc, feePayer, {
    config: { network: NETWORK, usdcMint: DEVNET_USDC, usdcDecimals: 6, treasury, treasuryUsdc, ...(extra.config ?? {}) },
    spent: extra.spent ?? new MemorySpent(),
    budget: extra.budget ?? new MemoryBudget(),
    confirm: { timeoutMs: 50, pollMs: 5 },
    dropGapMs: 0,
    proofIntervalMs: 0,
    pinnedIdentity: "NodeA",
    alert: (m) => alerts.push(m),
    now: () => clock.t,
    log: (l) => lines.push(l),
    ...(extra.opts ?? {}),
  });
  const req = (over = {}) => ({
    scheme: "exact",
    network: NETWORK,
    amount: "1000000",
    asset: DEVNET_USDC,
    payTo: treasury,
    maxTimeoutSeconds: 60,
    extra: { feePayer: feePayer.address, nonce: NONCE },
    ...over,
  });
  const ixs = {
    limit: (n = 50_000) => ({ programAddress: SPONSOR_PROGRAMS.computeBudget, accounts: [], data: new Uint8Array([2, ...le32(n)]) }),
    price: (p = 1_000n) => ({ programAddress: SPONSOR_PROGRAMS.computeBudget, accounts: [], data: new Uint8Array([3, ...le64(p)]) }),
    transfer: ({ amount = 1_000_000n, mint = DEVNET_USDC, dest = treasuryUsdc, source = agentUsdc, authority = agent.address, decimals = 6 } = {}) => ({
      programAddress: SPONSOR_PROGRAMS.token,
      accounts: [meta(source, W), meta(mint, R), meta(dest, W), meta(authority, authority === feePayer.address ? WS : RS)],
      data: new Uint8Array([12, ...le64(amount), decimals]),
    }),
    memo: (text = NONCE, accounts = []) => ({ programAddress: MEMO_PROGRAM, accounts, data: new Uint8Array(Buffer.from(text, "utf8")) }),
  };
  const build = async (instructions, { signers = [agent], payer = feePayer.address } = {}) => {
    const msg = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(payer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k", lastValidBlockHeight: 100n }, m),
      (m) => appendTransactionMessageInstructions(instructions, m),
    );
    const tx = compileTransaction(msg);
    return getBase64EncodedWireTransaction(signers.length ? await partiallySignTransaction(signers.map((s) => s.keyPair), tx) : tx);
  };
  const payment = (wire, r = req()) => ({ x402Version: 2, accepted: r, payload: { transaction: wire }, resource: { url: "https://example.invalid/credits/buy" } });
  const good = () => build([ixs.limit(), ixs.price(), ixs.transfer(), ixs.memo()]);
  return { clock, f, rpc, feePayer, agent, treasury, treasuryUsdc, agentUsdc, req, ixs, build, payment, good, lines, alerts };
}

test("/supported names x402 v2 exact on devnet with this fee payer", async () => {
  const { f, feePayer } = await setup();
  assert.deepEqual(f.supported(), {
    kinds: [{ x402Version: 2, scheme: "exact", network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", extra: { feePayer: feePayer.address } }],
    extensions: [],
    signers: { "solana:*": [feePayer.address] },
  });
});

test("a correct payment verifies without sending or burning the nonce", async () => {
  const s = await setup();
  const v = await s.f.verify(s.payment(await s.good()), s.req());
  assert.deepEqual(v, { isValid: true, payer: s.agent.address });
  assert.equal(s.rpc.calls.sent, 0);
  assert.equal(s.rpc.calls.simulated, 1);
  assert.deepEqual(await s.f.verify(s.payment(await s.good()), s.req()), { isValid: true, payer: s.agent.address });
});

test("settle sends once, logs only signature, amount, payer and nonce, then refuses the same quote", async () => {
  const s = await setup();
  const out = await s.f.settle(s.payment(await s.good()), s.req());
  assert.deepEqual(out, { success: true, payer: s.agent.address, transaction: "FakeSig1", network: NETWORK, amount: "1000000" });
  assert.equal(s.lines.length, 1);
  const logged = JSON.parse(s.lines[0].replace("[facilitator] settled ", ""));
  assert.deepEqual(Object.keys(logged).sort(), ["amount", "nonce", "payer", "signature"]);
  assert.ok(!s.lines[0].includes("example.invalid"), "the resource bought is never logged");

  // OC-10: the same payer's byte-identical payment collects the same result again (a lost answer is recoverable).
  const again = await s.f.settle(s.payment(await s.good()), s.req());
  assert.deepEqual(again, out);
  assert.equal((await s.f.verify(s.payment(await s.good()), s.req())).invalidReason, "nonce_spent");
  assert.equal(s.rpc.calls.sent, 1);
});

test("two settles of one quote at once: only one is sent", async () => {
  const s = await setup();
  const w = await s.good();
  const outs = await Promise.all([s.f.settle(s.payment(w), s.req()), s.f.settle(s.payment(w), s.req()), s.f.settle(s.payment(w), s.req())]);
  // Twins of one transaction all get its one result (OC-10 m3, round 4); it is sent once.
  assert.ok(outs.every((o) => o.success && o.transaction === "FakeSig1"));
  assert.equal(s.rpc.calls.sent, 1);
});

test("the quote itself: version, scheme, network, asset, payTo, fee payer, amount floor, nonce, accepted", async () => {
  const s = await setup();
  const w = await s.good();
  const reason = async (p, r) => (await s.f.verify(p, r)).invalidReason;
  assert.equal(await reason({ ...s.payment(w), x402Version: 1 }, s.req()), "invalid_x402_version");
  assert.equal(await reason(s.payment(w, s.req({ scheme: "upto" })), s.req({ scheme: "upto" })), "invalid_scheme");
  assert.equal(await reason(s.payment(w, s.req({ network: X402_NETWORKS.mainnet })), s.req({ network: X402_NETWORKS.mainnet })), "invalid_network");
  assert.equal(await reason(s.payment(w, s.req({ asset: s.agentUsdc })), s.req({ asset: s.agentUsdc })), "invalid_asset");
  assert.equal(await reason(s.payment(w, s.req({ payTo: s.agent.address })), s.req({ payTo: s.agent.address })), "invalid_pay_to");
  const otherFee = s.req({ extra: { feePayer: s.agent.address, nonce: NONCE } });
  assert.equal(await reason(s.payment(w, otherFee), otherFee), "invalid_fee_payer");
  assert.equal(await reason(s.payment(w, s.req({ amount: "999" })), s.req({ amount: "999" })), "invalid_amount");
  assert.equal(await reason(s.payment(w, s.req({ amount: "1e6" })), s.req({ amount: "1e6" })), "invalid_amount");
  const shortNonce = s.req({ extra: { feePayer: s.feePayer.address, nonce: "short" } });
  assert.equal(await reason(s.payment(w, shortNonce), shortNonce), "invalid_nonce");
  // Signed against a cheaper quote than the one being settled.
  assert.equal(await reason(s.payment(w, s.req({ amount: "2000" })), s.req()), "accepted_mismatch");
  assert.equal(await reason({ ...s.payment(w), payload: {} }, s.req()), "invalid_payload");
});

test("the transfer: amount, destination, mint, decimals, authority", async () => {
  const s = await setup();
  const reason = async (ixs, o) => (await s.f.verify(s.payment(await s.build(ixs, o)), s.req())).invalidReason;
  const base = (t) => [s.ixs.limit(), t, s.ixs.memo()];
  assert.equal(await reason(base(s.ixs.transfer({ amount: 999_999n }))), "invalid_amount");
  assert.equal(await reason(base(s.ixs.transfer({ amount: 1_000_001n }))), "invalid_amount");
  assert.equal(await reason(base(s.ixs.transfer({ dest: s.agentUsdc, source: s.treasuryUsdc }))), "invalid_destination");
  assert.equal(await reason(base(s.ixs.transfer({ mint: s.treasury }))), "invalid_asset");
  assert.equal(await reason(base(s.ixs.transfer({ decimals: 9 }))), "invalid_decimals");
  // The facilitator as the transfer's owner: would make it pay.
  const viaPayer = [s.ixs.limit(), s.ixs.transfer({ authority: s.feePayer.address }), s.ixs.memo(NONCE, [meta(s.agent.address, RS)])];
  assert.match(await reason(viaPayer), /^fee_payer/);
});

test("the shape: one transfer, one memo with the nonce, compute caps, nothing else", async () => {
  const s = await setup();
  const reason = async (ixs, o) => (await s.f.verify(s.payment(await s.build(ixs, o)), s.req())).invalidReason;
  assert.equal(await reason([s.ixs.limit(), s.ixs.transfer()]), "no_memo");
  assert.equal(await reason([s.ixs.limit(), s.ixs.memo(NONCE, [meta(s.agent.address, RS)])]), "no_transfer");
  assert.equal(await reason([s.ixs.limit(), s.ixs.transfer(), s.ixs.memo("q_someoneElsesNonce0000")]), "invalid_memo");
  assert.equal(await reason([s.ixs.limit(), s.ixs.transfer(), s.ixs.memo(), s.ixs.memo()]), "extra_memo");
  assert.equal(await reason([s.ixs.limit(), s.ixs.transfer(), s.ixs.transfer(), s.ixs.memo()]), "extra_transfer");
  assert.equal(await reason([s.ixs.limit(), s.ixs.transfer(), s.ixs.memo(NONCE, [meta(s.treasury, R)])]), "invalid_memo");
  assert.equal(await reason([s.ixs.limit(250_000), s.ixs.transfer(), s.ixs.memo()]), "compute_units_too_high");
  assert.equal(await reason([s.ixs.transfer(), s.ixs.memo()]), "compute_units_too_high"); // default 2 x 200k
  assert.equal(await reason([s.ixs.limit(), s.ixs.price(300_000n), s.ixs.transfer(), s.ixs.memo()]), "priority_fee_too_high");
  assert.equal(await reason([s.ixs.limit(), s.ixs.limit(), s.ixs.transfer(), s.ixs.memo()]), "compute_budget_instruction");
  const sysTransfer = { programAddress: SPONSOR_PROGRAMS.system, accounts: [meta(s.agent.address, WS), meta(s.treasury, W)], data: new Uint8Array([2, 0, 0, 0, ...le64(1)]) };
  assert.equal(await reason([s.ixs.limit(), s.ixs.transfer(), s.ixs.memo(), sysTransfer]), "program_not_allowed");
  // Unsigned by the paying wallet, a third signer, or another fee payer.
  assert.equal(await reason([s.ixs.limit(), s.ixs.transfer(), s.ixs.memo()], { signers: [] }), "missing_signature");
  const third = await generateKeyPairSigner();
  const thirdIx = s.ixs.memo(NONCE, [meta(third.address, RS)]);
  assert.equal(await reason([s.ixs.limit(), s.ixs.transfer(), thirdIx], { signers: [s.agent, third] }), "signers");
  assert.equal(await reason([s.ixs.limit(), s.ixs.transfer(), s.ixs.memo()], { payer: s.agent.address }), "fee_payer");
});

test("simulation: the facilitator may lose the fee only, and a stale blockhash is refused", async () => {
  let s = await setup({ spend: FEE + 2_039_280n }); // e.g. an account it was made to fund
  assert.equal((await s.f.verify(s.payment(await s.good()), s.req())).invalidReason, "spend_too_high");
  s = await setup({ simErr: { InstructionError: [2, { Custom: 1 }] } });
  assert.equal((await s.f.verify(s.payment(await s.good()), s.req())).invalidReason, "simulation_failed");
  s = await setup({ blockhashValid: false });
  assert.equal((await s.f.verify(s.payment(await s.good()), s.req())).invalidReason, "stale_blockhash");
  s = await setup({ fee: 60_000n });
  assert.equal((await s.f.verify(s.payment(await s.good()), s.req())).invalidReason, "fee_too_high");
});

test("settle reports an on-chain failure or no confirmation as not settled, nonce still burned", async () => {
  let s = await setup({ chainErr: { InstructionError: [2, { Custom: 1 }] } });
  let out = await s.f.settle(s.payment(await s.good()), s.req());
  assert.equal(out.success, false);
  assert.equal(out.errorReason, "transaction_failed");
  assert.equal(out.transaction, "FakeSig1");
  assert.equal(s.lines.length, 0);
  s = await setup({ status: null });
  out = await s.f.settle(s.payment(await s.good()), s.req());
  assert.equal(out.errorReason, "unconfirmed");
  assert.equal(out.transaction, "FakeSig1");
});

test("OC-10: an unconfirmed settle can be re-polled with the same nonce and returns the stored result", async () => {
  const s = await setup({ status: null });
  const first = await s.f.settle(s.payment(await s.good()), s.req());
  assert.equal(first.errorReason, "unconfirmed");
  // Still unknown: the retry reports it again, without sending a second transaction.
  const again = await s.f.settle(s.payment(await s.good()), s.req());
  assert.equal(again.errorReason, "unconfirmed");
  assert.equal(again.transaction, "FakeSig1");
  // The transaction lands.
  s.rpc.setStatus("confirmed");
  const done = await s.f.settle(s.payment(await s.good()), s.req());
  assert.deepEqual(done, { success: true, payer: s.agent.address, transaction: "FakeSig1", network: NETWORK, amount: "1000000" });
  assert.equal(s.rpc.calls.sent, 1);
  // The confirmed record stays: a repeat of the same payment collects the same result again, and never sends again.
  assert.deepEqual(await s.f.settle(s.payment(await s.good()), s.req()), done);
  assert.equal(s.rpc.calls.sent, 1);
});

test("OC-10: an unconfirmed settle proven failed releases the nonce so the quote can be paid again", async () => {
  const s = await setup({ status: null });
  assert.equal((await s.f.settle(s.payment(await s.good()), s.req())).errorReason, "unconfirmed");
  s.rpc.setChainErr({ InstructionError: [0, "Custom"] });
  s.rpc.setStatus("confirmed");
  const failed = await s.f.settle(s.payment(await s.good()), s.req());
  assert.equal(failed.errorReason, "transaction_failed");
  s.rpc.setChainErr(null);
  s.rpc.setStatus("confirmed");
  // The dead payment itself keeps answering from its stored outcome; a fresh payment of the quote is accepted.
  assert.equal((await s.f.settle(s.payment(await s.good()), s.req())).errorReason, "transaction_failed");
  const paid = await s.f.settle(s.payment(await s.build([s.ixs.limit(), s.ixs.price(3_000n), s.ixs.transfer(), s.ixs.memo()])), s.req());
  assert.equal(paid.success, true);
  assert.equal(s.rpc.calls.sent, 2);
});

test("OC-10: an unconfirmed settle whose blockhash expired without landing releases the nonce", async () => {
  const s = await setup({ status: null });
  assert.equal((await s.f.settle(s.payment(await s.good()), s.req())).errorReason, "unconfirmed");
  // Not dropped while the finalized chain has not passed the last valid height (the quote's bound is 1,150) plus the 150-block margin.
  s.rpc.setFinalizedHeight(1_300n);
  assert.equal((await s.f.settle(s.payment(await s.good()), s.req())).errorReason, "unconfirmed");
  s.rpc.setFinalizedHeight(1_301n);
  const dropped = await s.f.settle(s.payment(await s.good()), s.req());
  assert.equal(dropped.errorReason, "transaction_dropped");
  s.rpc.setStatus("confirmed");
  assert.equal((await s.f.settle(s.payment(await s.build([s.ixs.limit(), s.ixs.price(3_000n), s.ixs.transfer(), s.ixs.memo()])), s.req())).success, true);
});

test("OC-10: retries at once after an unconfirmed settle all get the same result, and nothing is sent again", async () => {
  const s = await setup({ status: null });
  assert.equal((await s.f.settle(s.payment(await s.good()), s.req())).errorReason, "unconfirmed");
  s.rpc.setStatus("confirmed");
  const w = await s.good();
  const outs = await Promise.all([1, 2, 3].map(() => s.f.settle(s.payment(w), s.req())));
  assert.ok(outs.every((o) => o.success && o.transaction === "FakeSig1"));
  assert.equal(s.rpc.calls.sent, 1);
});

test("OC-10: another wallet cannot read the stored result of a nonce", async () => {
  const s = await setup({ status: null });
  assert.equal((await s.f.settle(s.payment(await s.good()), s.req())).errorReason, "unconfirmed");
  s.rpc.setStatus("confirmed");
  const other = await generateKeyPairSigner();
  const w = await s.build([s.ixs.limit(), s.ixs.transfer({ authority: other.address }), s.ixs.memo()], { signers: [other] });
  const out = await s.f.settle(s.payment(w), s.req());
  assert.equal(out.success, false);
  assert.equal(out.errorReason, "nonce_spent");
});

test("the daily fee budget stops settling once used, and the screen refuses a wallet", async () => {
  const budget = new MemoryBudget();
  let s = await setup({}, { budget, config: { dailyLamports: 54_000n, maxFeeLamports: 50_000n } });
  assert.equal((await s.f.settle(s.payment(await s.good()), s.req())).success, true);
  const n2 = s.req({ extra: { feePayer: s.feePayer.address, nonce: "q_secondQuoteNonce0001" } });
  const w2 = await s.build([s.ixs.limit(), s.ixs.transfer(), s.ixs.memo("q_secondQuoteNonce0001")]);
  assert.equal((await s.f.settle(s.payment(w2, n2), n2)).errorReason, "daily_budget");

  s = await setup({}, { opts: { screen: async () => false } });
  assert.equal((await s.f.verify(s.payment(await s.good()), s.req())).invalidReason, "screened");
  await assert.rejects(
    async () => new Facilitator(fakeRpc(), s.feePayer, { config: { network: X402_NETWORKS.mainnet, usdcMint: DEVNET_USDC, usdcDecimals: 6, treasury: s.treasury, treasuryUsdc: s.treasuryUsdc } }),
    /screen/,
  );
});

test("a spent store that fails counts as spent", async () => {
  const broken = { isSpent: async () => { throw new Error("down"); }, burn: async () => { throw new Error("down"); } };
  const s = await setup({}, { spent: broken });
  assert.equal((await s.f.verify(s.payment(await s.good()), s.req())).invalidReason, "spent_store_unavailable");
  assert.equal((await s.f.settle(s.payment(await s.good()), s.req())).errorReason, "spent_store_unavailable");
  assert.equal(s.rpc.calls.sent, 0);
});

test("spent stores burn once; Redis uses SET NX EX", async () => {
  const m = new MemorySpent();
  assert.equal(await m.burn("k", 10), true);
  assert.equal(await m.burn("k", 10), false);
  assert.equal(await m.isSpent("k"), true);
  const calls = [];
  const fakeRedis = { store: new Set(), async call(...a) { calls.push(a.map(String)); if (a[0] === "EXISTS") return this.store.has(a[1]) ? 1 : 0; if (this.store.has(a[1])) return null; this.store.add(a[1]); return "OK"; } };
  const r = new RedisSpent(fakeRedis, "t:");
  assert.equal(await r.burn("k", 2.5), true);
  assert.equal(await r.burn("k", 2.5), false);
  assert.equal(await r.isSpent("k"), true);
  assert.deepEqual(calls[0], ["SET", "t:k", "1", "NX", "EX", "3"]);
  assert.notEqual(nonceKey(X402_NETWORKS.devnet, NONCE), nonceKey(X402_NETWORKS.mainnet, NONCE));
});

test("HTTP: /supported is open, /verify and /settle need the token", async () => {
  const s = await setup();
  assert.throws(() => createFacilitatorServer(s.f, {}), /FACILITATOR_TOKEN/);
  assert.throws(() => createFacilitatorServer(s.f, { token: "short" }), /32 bytes/);
  const token = "t".repeat(40);
  const server = createFacilitatorServer(s.f, { token });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const sup = await (await fetch(`${base}/supported`)).json();
    assert.equal(sup.kinds[0].network, NETWORK);
    const body = JSON.stringify({ x402Version: 2, paymentPayload: s.payment(await s.good()), paymentRequirements: s.req() });
    assert.equal((await fetch(`${base}/verify`, { method: "POST", body })).status, 401);
    assert.equal((await fetch(`${base}/verify`, { method: "POST", body, headers: { authorization: "Bearer wrong" } })).status, 401);
    const ok = await fetch(`${base}/verify`, { method: "POST", body, headers: { authorization: `Bearer ${token}` } });
    assert.deepEqual(await ok.json(), { isValid: true, payer: s.agent.address });
    const settled = await (await fetch(`${base}/settle`, { method: "POST", body, headers: { authorization: `Bearer ${token}` } })).json();
    assert.equal(settled.success, true);
    assert.equal((await fetch(`${base}/settle`, { method: "POST", body: "{", headers: { authorization: `Bearer ${token}` } })).status, 400);
  } finally {
    server.close();
  }
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** The same payment with the paying wallet's signature replaced by junk (the nonce and message are public). */
function forge(wire, who, bytes = new Uint8Array(64).fill(7)) {
  const tx = getTransactionDecoder().decode(Buffer.from(wire, "base64"));
  return getBase64EncodedWireTransaction({ ...tx, signatures: { ...tx.signatures, [who]: bytes } });
}

test("OC-10 PoC A: a forged payer signature cannot collect a stored result", async () => {
  const s = await setup({ status: null });
  const real = await s.good();
  assert.equal((await s.f.settle(s.payment(real), s.req())).errorReason, "unconfirmed");
  s.rpc.setStatus("confirmed");
  const out = await s.f.settle(s.payment(forge(real, s.agent.address)), s.req());
  assert.equal(out.success, false);
  assert.equal(out.errorReason, "nonce_spent");
  // The genuine payment still collects, once.
  assert.equal((await s.f.settle(s.payment(real), s.req())).success, true);
});

test("OC-10 PoC A2: the same payer signature over a different message is refused", async () => {
  const s = await setup({ status: null });
  const real = await s.good();
  assert.equal((await s.f.settle(s.payment(real), s.req())).errorReason, "unconfirmed");
  s.rpc.setStatus("confirmed");
  const tx = getTransactionDecoder().decode(Buffer.from(real, "base64"));
  const other = await s.build([s.ixs.limit(), s.ixs.price(2_000n), s.ixs.transfer(), s.ixs.memo()]);
  const otherTx = getTransactionDecoder().decode(Buffer.from(other, "base64"));
  const spliced = getBase64EncodedWireTransaction({ ...otherTx, signatures: { ...otherTx.signatures, [s.agent.address]: tx.signatures[s.agent.address] } });
  assert.equal((await s.f.settle(s.payment(spliced), s.req())).errorReason, "nonce_spent");
});

test("OC-10 PoC G: a retry racing the first settle never calls it dropped; the first delivers and sends once", async () => {
  const s = await setup({ status: null }, { opts: { confirm: { timeoutMs: 300, pollMs: 5 } } });
  s.rpc.setFinalizedHeight(5_000n); // far past the last valid height: only the in-flight guard protects the nonce
  const w = await s.good();
  const first = s.f.settle(s.payment(w), s.req());
  await sleep(15);
  const retry = await s.f.settle(s.payment(w), s.req());
  assert.equal(retry.errorReason, "unconfirmed");
  s.rpc.setStatus("confirmed");
  const out = await first;
  assert.equal(out.success, true);
  assert.equal(s.rpc.calls.sent, 1);
  assert.deepEqual(await s.f.settle(s.payment(w), s.req()), out);
});

test("OC-10 I-B: the answer to the first settle is lost; the same payment collects the same result later, and a failing record write changes nothing", async () => {
  class FlakyPut extends MemoryPending { n = 0; async put(...a) { if (++this.n > 2) throw new Error("redis down"); return super.put(...a); } }
  const s = await setup({}, { opts: { pending: new FlakyPut() } });
  const w = await s.good();
  const lost = await s.f.settle(s.payment(w), s.req()); // the caller never sees this
  assert.equal(lost.success, true);
  const again = await s.f.settle(s.payment(w), s.req());
  assert.deepEqual(again, lost);
  assert.equal(s.rpc.calls.sent, 1);
  // Another wallet still gets nothing.
  const other = await generateKeyPairSigner();
  const ow = await s.build([s.ixs.limit(), s.ixs.transfer({ authority: other.address }), s.ixs.memo()], { signers: [other] });
  assert.equal((await s.f.settle(s.payment(ow), s.req())).errorReason, "nonce_spent");
});

test("OC-10 PoC C: an RPC error is not proof that the payment was dropped", async () => {
  const s = await setup({ status: null });
  const w = await s.good();
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "unconfirmed");
  s.rpc.setFinalizedHeight(5_000n);
  s.rpc.setStatusThrows(true);
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "unconfirmed");
  s.rpc.setStatusThrows(false);
  s.rpc.setHeightThrows(true);
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "unconfirmed");
  // Still held: a fresh payment of the same quote is not accepted.
  assert.equal((await s.f.settle(s.payment(await s.good()), s.req())).errorReason, "unconfirmed");
  s.rpc.setHeightThrows(false);
  assert.ok(s.rpc.calls.statusHistory.every((h) => h === true || h === false));
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "transaction_dropped");
  assert.ok(s.rpc.calls.statusHistory.includes(true));
});

test("OC-10 I-C (R5): a blockhash the finalized bank has not seen yet is not an expired one", async () => {
  // isBlockhashValid(finalized) is false for a too-new blockhash; the proof is block height, not that call.
  const s = await setup({ status: null }, { opts: { confirm: { timeoutMs: 300, pollMs: 5 } } });
  s.rpc.setBlockhashFinalized(false);
  const w = await s.good();
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "unconfirmed");
  s.rpc.setFinalizedHeight(1_100n); // inside the validity window
  const retry = await s.f.settle(s.payment(w), s.req());
  assert.equal(retry.errorReason, "unconfirmed");
  s.rpc.setStatus("confirmed");
  assert.equal((await s.f.settle(s.payment(w), s.req())).success, true);
});

test("OC-10: an error status below confirmed is not a failure (a processed fork can still drop it)", async () => {
  const s = await setup({ status: "processed", chainErr: { InstructionError: [0, "x"] } });
  const out = await s.f.settle(s.payment(await s.good()), s.req());
  assert.equal(out.errorReason, "unconfirmed");
  s.rpc.setStatus("confirmed");
  assert.equal((await s.f.settle(s.payment(await s.good()), s.req())).errorReason, "transaction_failed");
});

test("OC-10 m2: a confirmed payment is collectable even when the kill switch is on or the fee budget is used up", async () => {
  let off = false;
  const s = await setup({}, { opts: { disabled: () => off }, config: { dailyLamports: 54_000n, maxFeeLamports: 50_000n } });
  const w = await s.good();
  const first = await s.f.settle(s.payment(w), s.req());
  assert.equal(first.success, true);
  off = true;
  assert.deepEqual(await s.f.settle(s.payment(w), s.req()), first);
});

test("pending stores: add is atomic, memory is bounded, the file store survives a restart", async () => {
  const m = new MemoryPending(2);
  assert.deepEqual(await Promise.all([m.add("race", "1", 10), m.add("race", "2", 10)]), [true, false]);
  assert.equal(await m.add("a", "1", 10), true);
  assert.equal(await m.add("a", "2", 10), false);
  assert.equal(await m.get("a"), "1");
  await m.put("b", "2", 10);
  await m.put("c", "3", 10);
  assert.equal(await m.get("a"), null, "the oldest entry went when the cap was hit");
  const { mkdtempSync, statSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = `${mkdtempSync(`${tmpdir()}/pend-`)}/p.json`;
  const f1 = new FilePending(path);
  assert.equal(await f1.add("k", "v", 10), true);
  const f2 = new FilePending(path);
  assert.equal(await f2.get("k"), "v");
  assert.equal(await f2.add("k", "w", 10), false);
  await f2.put("x402:z", "zv", 10);
  assert.deepEqual(await f1.entries("x402:"), [["x402:z", "zv"]], "entries reads keys and values in one pass");
  await f2.del("x402:z");
  await f2.del("k");
  assert.equal(await f1.get("k"), null);
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("OC-10 P1: a landed payment is served days later even if the RPC's history no longer has it (the sweep stored the outcome)", async () => {
  const s = await setup({ status: null });
  const w = await s.good();
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "unconfirmed");
  // The transaction lands; the validity window passes; the sweep resolves the record while history is fresh.
  s.rpc.setStatus("confirmed");
  s.rpc.setFinalizedHeight(1_200n);
  assert.deepEqual(await s.f.sweep(), { checked: 1, resolved: 1 });
  // Three days later the RPC has forgotten the transaction entirely.
  s.rpc.setStatus(null);
  s.clock.t += 3 * 86_400_000;
  const calls = s.rpc.calls.statusHistory.length;
  const out = await s.f.settle(s.payment(w), s.req());
  assert.equal(out.success, true);
  assert.equal(s.rpc.calls.statusHistory.length, calls, "the stored outcome was read; no history lookup");
});

test("OC-10 P1b: resolve-on-touch stores the outcome too, and a drop is stored for the dead payment only", async () => {
  const s = await setup({ status: null });
  const w = await s.good();
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "unconfirmed");
  s.rpc.setFinalizedHeight(1_400n);
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "transaction_dropped");
  // A late retry of the dead payment reads the stored outcome (no lookup) and the nonce can be paid again.
  const calls = s.rpc.calls.statusHistory.length;
  s.clock.t += 3 * 86_400_000;
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "transaction_dropped");
  assert.equal(s.rpc.calls.statusHistory.length, calls);
  s.rpc.setStatus("confirmed");
  const fresh = await s.build([s.ixs.limit(), s.ixs.price(2_000n), s.ixs.transfer(), s.ixs.memo()]);
  assert.equal((await s.f.settle(s.payment(fresh), s.req())).success, true);
});

test("OC-10 P1c: an old unresolved record answers pending, never dropped, and the nonce stays held", async () => {
  const s = await setup({ status: null });
  const w = await s.good();
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "unconfirmed");
  s.rpc.setFinalizedHeight(9_999n);
  s.clock.t += 2 * 86_400_000; // older than the 1-day history window
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "unconfirmed");
  const other = await s.build([s.ixs.limit(), s.ixs.price(2_000n), s.ixs.transfer(), s.ixs.memo()]);
  assert.equal((await s.f.settle(s.payment(other), s.req())).errorReason, "nonce_spent");
  assert.deepEqual(await s.f.sweep(), { checked: 1, resolved: 0 });
});

test("OC-10 m1: a drop needs two agreeing reads; a lagging read in between keeps it pending", async () => {
  const s = await setup({ status: null }, { opts: { dropGapMs: 5 } });
  const w = await s.good();
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "unconfirmed");
  s.rpc.setFinalizedHeight(1_400n);
  // The second status read (after the gap) sees the transaction: it landed on a node the first read missed.
  let n = 0;
  const orig = s.rpc.getSignatureStatuses;
  s.rpc.getSignatureStatuses = (a, b) => (++n === 2 ? { send: async () => ({ value: [{ err: null, confirmationStatus: "confirmed" }] }) } : orig(a, b));
  assert.equal((await s.f.settle(s.payment(w), s.req())).success, true);
});

test("OC-10 P6 (facilitator): the loser of a burn race on the same transaction is told unconfirmed, not nonce_spent", async () => {
  const s = await setup({ status: null }, { opts: { confirm: { timeoutMs: 300, pollMs: 5 } } });
  const w = await s.good();
  const outs = await Promise.all([1, 2, 3].map(() => s.f.settle(s.payment(w), s.req())));
  s.rpc.setStatus("confirmed");
  assert.ok(outs.every((o) => o.errorReason !== "nonce_spent"), "no twin of the same transaction is told nonce_spent");
  assert.equal(s.rpc.calls.sent, 1);
  assert.equal((await s.f.settle(s.payment(w), s.req())).success, true);
});

// --- Fix round 4: a "not found" is drop evidence only where the node's ledger covers the send slot ---
const HOUR = 3_600_000;
const SLOTS_PER_HOUR = 9_000n; // 0.4 s slots

test("OC-10 r4 PoC F2: a 12 h outage against an RPC keeping 6 h of history answers unconfirmed, never dropped", async () => {
  const s = await setup({ status: null });
  const w = await s.good();
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "unconfirmed");
  // The transaction landed at once, but the facilitator was down for 12 h. The node keeps 6 h of ledger,
  // so its history starts well after the send slot (500) and it no longer knows the transaction.
  s.clock.t += 12 * HOUR;
  s.rpc.setFinalizedHeight(1_000n + 12n * SLOTS_PER_HOUR);
  s.rpc.setMinLedger(500n + 6n * SLOTS_PER_HOUR);
  assert.deepEqual(await s.f.sweep(), { checked: 1, resolved: 0 });
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "unconfirmed");
  // The nonce stays held: a second payment of the same quote is refused, and nothing more is sent.
  const other = await s.build([s.ixs.limit(), s.ixs.price(2_000n), s.ixs.transfer(), s.ixs.memo()]);
  assert.equal((await s.f.settle(s.payment(other), s.req())).errorReason, "nonce_spent");
  assert.equal(s.rpc.calls.sent, 1);
  assert.ok(s.rpc.calls.minLedger > 0, "the node's ledger coverage was checked");
});

test("OC-10 r4: a failover to a node booted from a newer snapshot answers unconfirmed", async () => {
  const s = await setup({ status: null });
  const w = await s.good();
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "unconfirmed");
  // A few minutes later the provider fails over to a node whose ledger starts at its snapshot, after the send slot.
  s.clock.t += 5 * 60_000;
  s.rpc.setFinalizedHeight(1_400n);
  s.rpc.setMinLedger(501n);
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "unconfirmed");
  assert.deepEqual(await s.f.sweep(), { checked: 1, resolved: 0 });
  // The failover lands between the two agreeing reads: the first read is covered, the second is not.
  let n = 0;
  s.rpc.setMinLedger(() => (++n % 2 === 1 ? 0n : 900n));
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "unconfirmed");
  // The node cannot say what it keeps: no proof either.
  s.rpc.setMinLedger(0n);
  s.rpc.setMinThrows(true);
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "unconfirmed");
  const other = await s.build([s.ixs.limit(), s.ixs.price(2_000n), s.ixs.transfer(), s.ixs.memo()]);
  assert.equal((await s.f.settle(s.payment(other), s.req())).errorReason, "nonce_spent");
  // The original node is back: the transaction is found and collected.
  s.rpc.setMinThrows(false);
  s.rpc.setStatus("confirmed");
  assert.equal((await s.f.settle(s.payment(w), s.req())).success, true);
});

test("OC-10 r4: a real drop still releases: the node covers the send slot on both reads and the blockhash expired at finalized", async () => {
  const s = await setup({ status: null });
  const w = await s.good();
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "unconfirmed");
  s.rpc.setMinLedger(500n); // at the send slot: covered
  s.rpc.setFinalizedHeight(1_301n);
  const before = s.rpc.calls.minLedger;
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "transaction_dropped");
  assert.equal(s.rpc.calls.minLedger - before, 2, "coverage is read with each of the two not-found reads");
  s.rpc.setStatus("confirmed");
  const fresh = await s.build([s.ixs.limit(), s.ixs.price(2_000n), s.ixs.transfer(), s.ixs.memo()]);
  assert.equal((await s.f.settle(s.payment(fresh), s.req())).success, true);
});

test("OC-10 r4 m2: the drop needs the finalized height past the bound plus a margin, for a bound read from a lagging node", async () => {
  const s = await setup({ status: null });
  const w = await s.good();
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "unconfirmed");
  s.rpc.setFinalizedHeight(1_200n); // past the stored bound (1,150), inside the margin
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "unconfirmed");
  s.rpc.setStatus("confirmed"); // it was still valid on the node that saw a later blockhash
  assert.equal((await s.f.settle(s.payment(w), s.req())).success, true);
});

test("OC-10 r4 m4: with no block-height bound or send slot, settle refuses before burning or sending, and a retry pays", async () => {
  const s = await setup();
  s.rpc.setLatestThrows(true);
  const w = await s.good();
  const out = await s.f.settle(s.payment(w), s.req());
  assert.equal(out.errorReason, "send_failed");
  assert.equal(s.rpc.calls.sent, 0);
  s.rpc.setLatestThrows(false);
  assert.equal((await s.f.settle(s.payment(w), s.req())).success, true);
  assert.equal(s.rpc.calls.sent, 1);
});

test("OC-10 r4 m3: a twin of the same transaction is told unconfirmed even when the winner's record write is slow", async () => {
  class SlowPut extends MemoryPending { async put(...a) { await sleep(30); return super.put(...a); } }
  const s = await setup({ status: null }, { opts: { pending: new SlowPut(), confirm: { timeoutMs: 300, pollMs: 5 } } });
  const w = await s.good();
  const outs = await Promise.all([1, 2, 3].map(() => s.f.settle(s.payment(w), s.req())));
  assert.deepEqual(outs.map((o) => o.errorReason), ["unconfirmed", "unconfirmed", "unconfirmed"]);
  assert.equal(s.rpc.calls.sent, 1);
});

test("OC-10 r4 m5: a stale resolver does not overwrite a newer payment's record or release its nonce", async () => {
  const s = await setup({ status: null }, { opts: { dropGapMs: 60, confirm: { timeoutMs: 120, pollMs: 5 } } });
  const a = await s.good();
  assert.equal((await s.f.settle(s.payment(a), s.req())).errorReason, "unconfirmed");
  s.rpc.setFinalizedHeight(1_400n);
  // Two retries of the dead payment A resolve it at once; the second is still in its gap when B arrives.
  const r1 = s.f.settle(s.payment(a), s.req());
  await sleep(20);
  const r2 = s.f.settle(s.payment(a), s.req());
  assert.equal((await r1).errorReason, "transaction_dropped");
  const b = await s.build([s.ixs.limit(), s.ixs.price(2_000n), s.ixs.transfer(), s.ixs.memo()]);
  const pb = s.f.settle(s.payment(b), s.req());
  await r2;
  assert.equal((await pb).errorReason, "unconfirmed");
  // B still holds the nonce: a third payment is refused and B's retry is still B's.
  const c = await s.build([s.ixs.limit(), s.ixs.price(3_000n), s.ixs.transfer(), s.ixs.memo()]);
  assert.equal((await s.f.settle(s.payment(c), s.req())).errorReason, "nonce_spent");
  assert.equal(s.rpc.calls.sent, 2);
  s.rpc.setFinalizedHeight(1_000n);
  s.rpc.setStatus("confirmed");
  assert.equal((await s.f.settle(s.payment(b), s.req())).success, true);
});

test("OC-10 r4 m5/m9: overlapping sweeps do not run twice, and the sweep reads records in one pass", async () => {
  class Counting extends MemoryPending { gets = 0; async get(k) { this.gets++; return super.get(k); } }
  const store = new Counting();
  const s = await setup({ status: null }, { opts: { pending: store, dropGapMs: 30 } });
  assert.equal((await s.f.settle(s.payment(await s.good()), s.req())).errorReason, "unconfirmed");
  s.rpc.setFinalizedHeight(1_400n);
  store.gets = 0;
  const [x, y] = await Promise.all([s.f.sweep(), s.f.sweep()]);
  assert.deepEqual([x, y].sort((p, q) => q.checked - p.checked), [{ checked: 1, resolved: 1 }, { checked: 0, resolved: 0 }]);
  // One read per record to guard the outcome write; the listing itself reads no record one by one.
  assert.ok(store.gets <= 1, `gets: ${store.gets}`);
});

test("OC-10 follow-up: RPC URLs that look like a load-balanced pool are named at startup; a pinned node is not", () => {
  for (const u of ["https://api.devnet.solana.com", "https://api.mainnet-beta.solana.com", "https://devnet.helius-rpc.com/?api-key=k", "https://x.solana-devnet.quiknode.pro/k/", "https://solana-devnet.g.alchemy.com/v2/k", "https://rpc.ankr.com/solana_devnet", "https://ringside.devnet.rpcpool.com/k"]) {
    assert.ok(balancedRpcPool(u), u);
  }
  for (const u of ["http://10.0.0.5:8899", "https://rpc-node-1.internal.example:8899", "not a url"]) assert.equal(balancedRpcPool(u), null, u);
});

// --- P-H1: the ledger and node checks run inside every drop proof, not only at startup ---

async function unconfirmed(s) {
  const w = await s.good();
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "unconfirmed");
  return w;
}

test("P-H1: a ledger hole inside the landing window, after startup, answers unconfirmed and holds the nonce", async () => {
  const s = await setup({ status: null });
  const w = await unconfirmed(s);
  // minimumLedgerSlot still looks fine (it covers the send slot), but the node lacks one block of the window.
  s.rpc.setMinLedger(0n);
  s.rpc.setFinalizedHeight(1_301n);
  s.rpc.setHoles([700n]);
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "unconfirmed");
  assert.deepEqual(await s.f.sweep(), { checked: 1, resolved: 0 });
  const other = await s.build([s.ixs.limit(), s.ixs.price(2_000n), s.ixs.transfer(), s.ixs.memo()]);
  assert.equal((await s.f.settle(s.payment(other), s.req())).errorReason, "nonce_spent");
  assert.ok(s.rpc.calls.blocks > 0, "the blocks of the landing window were read in the drop proof");
  // Gaps at either end of the window count too: a missing first block, and a missing last block.
  for (const hole of [500n, 1_550n, 1_580n]) {
    s.rpc.setHoles([hole]);
    assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "unconfirmed", "hole at " + hole);
  }
  // A node that cannot list the blocks proves nothing.
  s.rpc.setHoles([]);
  s.rpc.setBlocksThrows(true);
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "unconfirmed");
  // The hole is repaired: the proof now holds and the nonce is released.
  s.rpc.setBlocksThrows(false);
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "transaction_dropped");
});

test("P-H1: skipped slots (no block was ever produced) are not holes; a real drop with full coverage still releases", async () => {
  const s = await setup({ status: null });
  const w = await unconfirmed(s);
  s.rpc.setSkipped([510n, 511n, 900n, 1_200n]);
  s.rpc.setFinalizedHeight(1_301n);
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "transaction_dropped");
  const fresh = await s.build([s.ixs.limit(), s.ixs.price(2_000n), s.ixs.transfer(), s.ixs.memo()]);
  s.rpc.setStatus("confirmed");
  assert.equal((await s.f.settle(s.payment(fresh), s.req())).success, true, "the nonce was freed");
});

test("P-H1: the node's identity is checked against the one pinned at startup in every proof; a change answers unconfirmed and alerts", async () => {
  const s = await setup({ status: null });
  const w = await unconfirmed(s);
  s.rpc.setFinalizedHeight(1_301n);
  s.rpc.setIdentity("NodeB"); // a failover or a re-pointed DNS name after startup
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "unconfirmed");
  assert.ok(s.alerts.length >= 1 && /identity/i.test(s.alerts[0]), "an alert was raised");
  const other = await s.build([s.ixs.limit(), s.ixs.price(2_000n), s.ixs.transfer(), s.ixs.memo()]);
  assert.equal((await s.f.settle(s.payment(other), s.req())).errorReason, "nonce_spent");
  // A node whose identity cannot be read proves nothing either.
  s.rpc.setIdentity("NodeA");
  s.rpc.setIdentityThrows(true);
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "unconfirmed");
  // A swap between the two reads of one proof (the identity is read again after the second read and after the blocks).
  s.rpc.setIdentityThrows(false);
  let reads = 0;
  const real = s.rpc.getIdentity;
  s.rpc.getIdentity = () => ({ send: async () => { reads++; return reads >= 2 ? { identity: "NodeB" } : { identity: "NodeA" }; } });
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "unconfirmed");
  s.rpc.getIdentity = real;
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "transaction_dropped", "the pinned node is back: the proof holds");
});

// --- fix round 1: the proof reads every block of the window ---

test("P-H1-M: a block that is listed but cannot be fetched, or has no transaction data, answers unconfirmed", async () => {
  const s = await setup({ status: null });
  const w = await unconfirmed(s);
  s.rpc.setFinalizedHeight(1_301n);
  for (const slot of [900n, 501n, 1_549n]) {
    s.rpc.setUnfetchable([slot]);
    assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "unconfirmed", "unfetchable " + slot);
    s.rpc.setUnfetchable([]);
    s.rpc.setEmptyData([slot]);
    assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "unconfirmed", "no data " + slot);
    s.rpc.setEmptyData([]);
  }
  s.rpc.setUnfetchable([900n]);
  assert.deepEqual(await s.f.sweep(), { checked: 1, resolved: 0 });
  const other = await s.build([s.ixs.limit(), s.ixs.price(2_000n), s.ixs.transfer(), s.ixs.memo()]);
  assert.equal((await s.f.settle(s.payment(other), s.req())).errorReason, "nonce_spent");
  s.rpc.setUnfetchable([]);
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "transaction_dropped", "all blocks readable and clean: the proof holds");
});

test("P-H1-M: a signature found in a block of the window means landed, even when the status index says not found", async () => {
  const s = await setup({ status: null });
  const w = await unconfirmed(s);
  s.rpc.setFinalizedHeight(1_301n);
  s.rpc.setBlockSigs(1_000n, ["FakeSig1"]);
  const r = await s.f.settle(s.payment(w), s.req());
  assert.equal(r.success, true);
  assert.equal(r.transaction, "FakeSig1");
});

test("P-H1-L1: a hole between the stored last valid height and the margin above it answers unconfirmed", async () => {
  const s = await setup({ status: null });
  const w = await unconfirmed(s);
  s.rpc.setFinalizedHeight(1_301n);
  s.rpc.setHoles([1_590n]); // height 1,190: above the stored 1,150, inside the 150-block margin
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "unconfirmed");
  s.rpc.setHoles([]);
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "transaction_dropped");
});

test("P-H1-L2: the last status read comes after the block scan", async () => {
  const s = await setup({ status: null });
  const w = await unconfirmed(s);
  s.rpc.setFinalizedHeight(1_301n);
  const order = [];
  const gb = s.rpc.getBlocks, gs = s.rpc.getSignatureStatuses;
  s.rpc.getBlocks = (...a) => { order.push("blocks"); return gb(...a); };
  s.rpc.getSignatureStatuses = (...a) => { order.push("status"); return gs(...a); };
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "transaction_dropped");
  assert.ok(order.lastIndexOf("status") > order.lastIndexOf("blocks"), order.join(","));
});

// --- fix round 2 ---

test("F5r1-M2: a transaction that failed on chain and is found by the block scan is failed, never paid (the status read lags)", async () => {
  const s = await setup({ status: null });
  const w = await unconfirmed(s);
  s.rpc.setFinalizedHeight(1_301n);
  s.rpc.setBlockSigs(1_000n, ["FakeSig1"]);
  s.rpc.setBlockErr("FakeSig1", { InstructionError: [2, { Custom: 1 }] });
  const r = await s.f.settle(s.payment(w), s.req());
  assert.notEqual(r.success, true, "a failed payment is never reported paid");
  assert.equal(r.errorReason, "transaction_failed");
  // The nonce was released as not paid: the quote can be paid again.
  s.rpc.setBlockSigs(1_000n, []);
  s.rpc.setStatus("confirmed");
  const fresh = await s.build([s.ixs.limit(), s.ixs.price(2_000n), s.ixs.transfer(), s.ixs.memo()]);
  assert.equal((await s.f.settle(s.payment(fresh), s.req())).success, true);
});

test("F5r1-M2: a found transaction whose meta is missing is unproven; one that succeeded is landed; a failed status is failed", async () => {
  const s = await setup({ status: null });
  const w = await unconfirmed(s);
  s.rpc.setFinalizedHeight(1_301n);
  s.rpc.setBlockSigs(1_000n, ["FakeSig1"]);
  s.rpc.setNoMeta("FakeSig1");
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "unconfirmed");
  const s2 = await setup({ status: null });
  const w2 = await unconfirmed(s2);
  s2.rpc.setFinalizedHeight(1_301n);
  s2.rpc.setBlockSigs(1_000n, ["FakeSig1"]);
  assert.equal((await s2.f.settle(s2.payment(w2), s2.req())).success, true);
  const s3 = await setup({ status: "confirmed", chainErr: { InstructionError: [0, "x"] } });
  assert.equal((await s3.f.settle(s3.payment(await s3.good()), s3.req())).errorReason, "transaction_failed");
});

test("F5r1-M3: 40 concurrent retries of one record make one proof's worth of getBlock calls", async () => {
  const one = await setup({ status: null });
  const w1 = await unconfirmed(one);
  one.rpc.setFinalizedHeight(1_301n);
  assert.equal((await one.f.settle(one.payment(w1), one.req())).errorReason, "transaction_dropped");
  const perProof = one.rpc.calls.getBlock;
  assert.ok(perProof > 100);
  const s = await setup({ status: null });
  const w = await unconfirmed(s);
  s.rpc.setFinalizedHeight(1_301n);
  const outs = await Promise.all(Array.from({ length: 40 }, () => s.f.settle(s.payment(w), s.req())));
  assert.ok(outs.every((o) => o.errorReason === "transaction_dropped" || o.errorReason === "unconfirmed"));
  assert.ok(s.rpc.calls.getBlock <= perProof + 8, "getBlock calls: " + s.rpc.calls.getBlock + " vs one proof " + perProof);
});

test("F5r1-M3: a proof that ended unproven is not repeated within the interval, but a landed payment is still collected at once", async () => {
  const s = await setup({ status: null }, { opts: { proofIntervalMs: 60_000 } });
  const w = await unconfirmed(s);
  s.rpc.setFinalizedHeight(1_301n);
  s.rpc.setHoles([700n]);
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "unconfirmed");
  const n = s.rpc.calls.getBlock + s.rpc.calls.blocks;
  for (let i = 0; i < 5; i++) assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "unconfirmed");
  assert.equal(s.rpc.calls.getBlock + s.rpc.calls.blocks, n, "no further scans inside the interval");
  s.rpc.setStatus("confirmed");
  assert.equal((await s.f.settle(s.payment(w), s.req())).success, true, "the cheap status read still runs every time");
});

test("F5r1-M3: the number of proofs running at once is bounded", async () => {
  const s = await setup({ status: null }, { opts: { maxConcurrentProofs: 1 } });
  const NONCE2 = "q_0123456789abcdefXYA";
  const w1 = await unconfirmed(s);
  const w2 = await s.build([s.ixs.limit(), s.ixs.price(), s.ixs.transfer(), s.ixs.memo(NONCE2)]);
  const req2 = s.req({ extra: { feePayer: s.feePayer.address, nonce: NONCE2 } });
  assert.equal((await s.f.settle(s.payment(w2, req2), req2)).errorReason, "unconfirmed");
  s.rpc.setFinalizedHeight(1_301n);
  const outs = await Promise.all([s.f.settle(s.payment(w1), s.req()), s.f.settle(s.payment(w2, req2), req2)]);
  assert.deepEqual(outs.map((o) => o.errorReason).sort(), ["transaction_dropped", "unconfirmed"], "one proof ran, the other waited");
});

test("F5r1-L1: with minBlockSignatures set, a block with an empty list is not proof", async () => {
  const s = await setup({ status: null }, { opts: { minBlockSignatures: 1 } });
  const w = await unconfirmed(s);
  s.rpc.setFinalizedHeight(1_301n);
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "unconfirmed");
});

// --- fix round 3 ---

test("F5r2-L1: a status with no err field is unconfirmed, never paid, and never evidence of a drop", async () => {
  const s = await setup({ status: "finalized" });
  s.rpc.setStatusNoErr(true);
  const r = await s.f.settle(s.payment(await s.good()), s.req());
  assert.notEqual(r.success, true);
  assert.equal(r.errorReason, "unconfirmed");
  // A retry with history, after expiry, still never calls it paid or dropped.
  s.rpc.setFinalizedHeight(1_301n);
  const again = await s.f.settle(s.payment(await s.good()), s.req());
  assert.equal(again.errorReason, "unconfirmed");
  assert.deepEqual(await s.f.sweep(), { checked: 1, resolved: 0 });
  // The node answers properly again: now it is paid.
  s.rpc.setStatusNoErr(false);
  assert.equal((await s.f.settle(s.payment(await s.good()), s.req())).success, true);
});

test("F5r2-L3: one payer holds at most one proof slot, so a payer with many open records cannot starve others", async () => {
  const s = await setup({ status: null });
  const N2 = "q_0123456789abcdefXYA", N3 = "q_0123456789abcdefXYB";
  const w1 = await unconfirmed(s);
  const mk = async (nonce, signer) => {
    const r = s.req({ extra: { feePayer: s.feePayer.address, nonce } });
    const authority = signer.address;
    const wire = await s.build([s.ixs.limit(), s.ixs.price(), s.ixs.transfer({ authority }), s.ixs.memo(nonce)], { signers: [signer] });
    assert.equal((await s.f.settle(s.payment(wire, r), r)).errorReason, "unconfirmed");
    return [wire, r];
  };
  const [w2, r2] = await mk(N2, s.agent); // the same payer as the first record
  const other = await generateKeyPairSigner();
  const [w3, r3] = await mk(N3, other); // another payer
  s.rpc.setFinalizedHeight(1_301n);
  const outs = await Promise.all([s.f.settle(s.payment(w1), s.req()), s.f.settle(s.payment(w2, r2), r2), s.f.settle(s.payment(w3, r3), r3)]);
  const got = outs.map((o) => o.errorReason).sort();
  assert.deepEqual(got, ["transaction_dropped", "transaction_dropped", "unconfirmed"], "the second record of one payer waited; the other payer's proof ran");
  assert.equal(outs[2].errorReason, "transaction_dropped");
});

test("a spend record that fails once after the send is retried, and the payment still settles", async () => {
  for (const broken of [1, 2]) {
    const inner = new MemoryBudget();
    let fails = broken, recorded = 0;
    const budget = { daySalt: (d) => inner.daySalt(d), countLastHour: (k) => inner.countLastHour(k), spentToday: (k) => inner.spentToday(k),
      record: async (keys, v) => { if (fails-- > 0) throw new Error("redis command timed out"); recorded++; return inner.record(keys, v); } };
    const s = await setup({}, { budget });
    const out = await s.f.settle(s.payment(await s.good()), s.req());
    assert.equal(out.success, true, `${broken} failed writes`);
    assert.equal(recorded, broken === 1 ? 1 : 0);
  }
});

// --- AG-L12: the fee budget counts what the chain charged, and the priority fee is capped low ---

const spentOf = async (budget) => budget.spentToday("global");

test("AG-L12: a payment that never lands is not charged to the fee budget", async () => {
  const budget = new MemoryBudget();
  const s = await setup({ status: null }, { budget });
  const w = await unconfirmed(s);
  assert.equal(await spentOf(budget), 0n);
  s.rpc.setFinalizedHeight(1_301n);
  assert.equal((await s.f.settle(s.payment(w), s.req())).errorReason, "transaction_dropped");
  assert.equal(await spentOf(budget), 0n);
  const failing = await setup({}, { budget });
  failing.rpc.sendTransaction = () => ({ send: async () => { throw new Error("refused"); } });
  assert.equal((await failing.f.settle(failing.payment(await failing.good()), failing.req())).errorReason, "send_failed");
  assert.equal(await spentOf(budget), 0n);
});

test("AG-L12: a landed or failed payment is charged once, however it is found", async () => {
  for (const chainErr of [null, "InstructionError"]) {
    const budget = new MemoryBudget();
    const s = await setup({ chainErr }, { budget });
    const w = await s.good();
    await s.f.settle(s.payment(w), s.req());
    await s.f.settle(s.payment(w), s.req());
    assert.equal(await spentOf(budget), FEE, String(chainErr));
  }
  for (const by of ["retry", "sweep"]) {
    const budget = new MemoryBudget();
    const s = await setup({ status: null }, { budget });
    const w = await unconfirmed(s);
    s.rpc.setStatus("confirmed");
    if (by === "sweep") await s.f.sweep();
    assert.equal((await s.f.settle(s.payment(w), s.req())).success, true);
    await s.f.sweep();
    await s.f.settle(s.payment(w), s.req());
    assert.equal(await spentOf(budget), FEE, by);
  }
});

test("AG-L12: the priority fee cap keeps a settle's cost low", async () => {
  const s = await setup();
  const at = async (p) => (await s.f.verify(s.payment(await s.build([s.ixs.limit(200_000), s.ixs.price(p), s.ixs.transfer(), s.ixs.memo()])), s.req()));
  assert.equal((await at(25_000n)).isValid, true);
  assert.equal((await at(25_001n)).invalidReason, "priority_fee_too_high");
  assert.equal(s.f.config.maxFeeLamports, 15_000n);
});

test("at most 4 drop proofs run at once; the others wait for a later try", async () => {
  const s = await setup({ status: null });
  const records = [];
  for (let i = 0; i < 7; i++) {
    const signer = await generateKeyPairSigner(), nonce = `q_0123456789abcdefXY${i}`;
    const r = s.req({ extra: { feePayer: s.feePayer.address, nonce } });
    const wire = await s.build([s.ixs.limit(), s.ixs.price(), s.ixs.transfer({ authority: signer.address }), s.ixs.memo(nonce)], { signers: [signer] });
    assert.equal((await s.f.settle(s.payment(wire, r), r)).errorReason, "unconfirmed");
    records.push([wire, r]);
  }
  s.rpc.setFinalizedHeight(1_301n);
  let running = 0, most = 0;
  const gb = s.rpc.getBlocks;
  s.rpc.getBlocks = (...a) => ({ send: async () => { most = Math.max(most, ++running); await sleep(30); running--; return gb(...a).send(); } });
  const again = () => Promise.all(records.map(([w, r]) => s.f.settle(s.payment(w, r), r)));
  const first = (await again()).map((o) => o.errorReason);
  assert.equal(most, 4);
  assert.equal(first.filter((x) => x === "transaction_dropped").length, 4);
  assert.equal(first.filter((x) => x === "unconfirmed").length, 3);
  const later = await again();
  assert.ok(later.every((o) => o.errorReason === "transaction_dropped"), "the three that waited are proven on the next try");
  assert.equal(most, 4);
});

test("AG-L12: a payment whose outcome could not be stored is still charged once", async () => {
  class NoOutcome extends MemoryPending { async put(k, v, t) { if (v.includes('"outcome":"landed"')) throw new Error("down"); return super.put(k, v, t); } }
  const budget = new MemoryBudget();
  const s = await setup({}, { budget, opts: { pending: new NoOutcome() } });
  const w = await s.good();
  await s.f.settle(s.payment(w), s.req());
  await s.f.settle(s.payment(w), s.req());
  await s.f.sweep();
  assert.equal(await spentOf(budget), FEE);
});
