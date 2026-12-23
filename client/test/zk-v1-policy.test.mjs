// v1 transactions at the three services that pay fees: refused unless switched on, and when on, held to the same caps as legacy and v0.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AccountRole, appendTransactionMessageInstructions, compileTransaction, createTransactionMessage, generateKeyPairSigner,
  getBase64EncodedWireTransaction, getCompiledTransactionMessageDecoder, getCompiledTransactionMessageEncoder, getTransactionDecoder, getTransactionEncoder, partiallySignTransaction, pipe, setTransactionMessageConfig, setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import { createHash } from "node:crypto";
import { decodeWire } from "../dist/txpolicy.js";
import { Sponsor, SPONSOR_PROGRAMS as P, DEFAULT_POLICY } from "../dist/sponsor.js";
import { Relayer, PROGRAMS, DEFAULT_LIMITS } from "../dist/relayer.js";
import { Facilitator, X402_NETWORKS, DEVNET_USDC, MEMO_PROGRAM } from "../dist/facilitator.js";
import { MemorySpent, MemoryBudget, MemoryPending } from "../dist/budget.js";

const W = AccountRole.WRITABLE, WS = AccountRole.WRITABLE_SIGNER, R = AccountRole.READONLY, RS = AccountRole.READONLY_SIGNER;
const meta = (address, role) => ({ address, role });
const addrs = async (n) => Promise.all(Array.from({ length: n }, async () => (await generateKeyPairSigner()).address));
const le = (n, bytes) => { const b = Buffer.alloc(bytes); bytes === 4 ? b.writeUInt32LE(Number(n)) : b.writeBigUInt64LE(BigInt(n)); return [...b]; };
const LIMITS = { computeUnitLimit: 200_000, loadedAccountsDataSizeLimit: 1 << 20 };
const NONCE = "q_0123456789abcdefXYZ";

async function build({ version = 1, feePayer, instructions, signers, config }) {
  let msg = pipe(
    createTransactionMessage({ version }),
    (m) => setTransactionMessageFeePayer(feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k", lastValidBlockHeight: 100n }, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  if (config) msg = setTransactionMessageConfig(config, msg);
  const signed = await partiallySignTransaction(signers.map((x) => x.keyPair), compileTransaction(msg));
  return getBase64EncodedWireTransaction(signed);
}
const cuLimit = (n) => ({ programAddress: P.computeBudget, accounts: [], data: new Uint8Array([2, ...le(n, 4)]) });
const pumpBuy = async (u) => ({ programAddress: P.pump, accounts: [...(await addrs(6)).map((a) => meta(a, W)), meta(u, WS)], data: new Uint8Array([102, 6, 61, 18, 1, 218, 235, 234, ...le(1000, 8), ...le(1000, 8)]) });
const requestOrder = async (owner, payer) => ({
  programAddress: PROGRAMS.perps,
  accounts: [meta(owner, WS), meta(payer, WS), ...(await addrs(8)).map((a) => meta(a, W))],
  data: new Uint8Array([...createHash("sha256").update("global:request_order").digest().subarray(0, 8), ...new Uint8Array(41)]),
});

function rpc() {
  const calls = { sent: 0, simulated: 0, fee: 0 };
  return {
    calls,
    getBalance: () => ({ send: async () => ({ value: 1_000_000_000n }) }),
    getFeeForMessage: () => ({ send: async () => { calls.fee++; return { value: 5_000n }; } }),
    simulateTransaction: () => ({ send: async () => { calls.simulated++; return { value: { err: null, accounts: [{ lamports: 999_995_000n }], logs: [] } }; } }),
    sendTransaction: () => ({ send: async () => { calls.sent++; return "Sig"; } }),
    isBlockhashValid: () => ({ send: async () => ({ value: true }) }),
    getSignatureStatuses: () => ({ send: async () => ({ value: [{ err: null, confirmationStatus: "confirmed" }] }) }),
  };
}
async function setup() {
  const [fee, user] = [await generateKeyPairSigner(), await generateKeyPairSigner()];
  return { fee, user, F: fee.address, U: user.address, rpc: rpc() };
}
const sponsorOf = (s, policy) => new Sponsor(s.rpc, s.fee, { disabled: () => false, confirm: { pollMs: 1, timeoutMs: 1_000 }, ...(policy ? { policy } : {}) });
const ON = { acceptV1: true };
const buyWire = async (s, config = LIMITS, extra = []) => build({ feePayer: s.F, instructions: [...extra, await pumpBuy(s.U)], signers: [s.user], config });

test("off by default: the shared decoder, the sponsor, the relayer and the facilitator all refuse v1", async () => {
  const s = await setup();
  assert.equal(DEFAULT_POLICY.acceptV1, false);
  assert.equal(decodeWire(await buyWire(s), s.F).code, "unsupported_version");

  assert.equal((await sponsorOf(s).sponsor(await buyWire(s), "c")).code, "unsupported_version");

  const relayer = new Relayer(s.rpc, s.fee);
  const order = await build({ feePayer: s.F, instructions: [await requestOrder(s.U, s.F)], signers: [s.user], config: { ...LIMITS, priorityFeeLamports: 100n } });
  assert.equal((await relayer.sponsor(order, "c")).code, "unsupported_version");

  const [treasury, treasuryUsdc, src] = await addrs(3);
  const f = new Facilitator(s.rpc, s.fee, {
    config: { network: X402_NETWORKS.devnet, usdcMint: DEVNET_USDC, usdcDecimals: 6, treasury, treasuryUsdc },
    spent: new MemorySpent(), budget: new MemoryBudget(), pending: new MemoryPending(), log: () => {},
  });
  const transfer = { programAddress: P.token, accounts: [meta(src, W), meta(DEVNET_USDC, R), meta(treasuryUsdc, W), meta(s.U, RS)], data: new Uint8Array([12, ...le(1_000_000, 8), 6]) };
  const memo = { programAddress: MEMO_PROGRAM, accounts: [meta(s.U, RS)], data: new TextEncoder().encode(NONCE) };
  const pay = await build({ feePayer: s.F, instructions: [cuLimit(100_000), transfer, memo], signers: [s.user], config: { ...LIMITS, priorityFeeLamports: 5_000n } });
  assert.equal(f.inspect(pay, 1_000_000n, NONCE).code, "unsupported_version");

  assert.equal(s.rpc.calls.fee + s.rpc.calls.simulated + s.rpc.calls.sent, 0);
});

test("switched on: the sponsor sends a buy whose limits sit in the message", async () => {
  const s = await setup();
  const out = await sponsorOf(s, ON).sponsor(await buyWire(s, { ...LIMITS, priorityFeeLamports: 2_000n }), "c");
  assert.equal(out.ok, true, out.code);
  assert.equal(s.rpc.calls.sent, 1);
});

test("switched on: the sponsor holds the flat fee and compute limit to its caps, before any RPC call", async () => {
  const s = await setup();
  const code = async (config) => (await sponsorOf(s, ON).sponsor(await buyWire(s, config), "c")).code;
  assert.equal(await code({ ...LIMITS, priorityFeeLamports: DEFAULT_POLICY.maxPriorityFeeLamports + 1n }), "priority_fee_too_high");
  // Under the lamport cap, but over the price-per-unit cap for so small a limit.
  assert.equal(await code({ ...LIMITS, computeUnitLimit: 1_000, priorityFeeLamports: 1_000n }), "priority_fee_too_high");
  assert.equal(await code({ ...LIMITS, computeUnitLimit: DEFAULT_POLICY.maxComputeUnits + 1 }), "compute_units_too_high");
  assert.equal(s.rpc.calls.simulated, 0);
});

test("switched on: a v1 message must set both limits, carry no compute budget instruction and no heap request", async () => {
  const s = await setup();
  const code = async (wire) => decodeWire(wire, s.F, { acceptV1: true }).code;
  assert.equal(await code(await buyWire(s, { computeUnitLimit: 200_000 })), "v1_limits");
  assert.equal(await code(await buyWire(s, { loadedAccountsDataSizeLimit: 1024 })), "v1_limits");
  assert.equal(await code(await buyWire(s, LIMITS, [cuLimit(1)])), "compute_budget_in_v1");
  assert.equal(await code(await buyWire(s, { ...LIMITS, heapSize: 64 * 1024 })), "v1_config");
  const good = decodeWire(await buyWire(s, { ...LIMITS, priorityFeeLamports: 7n }), s.F, { acceptV1: true });
  assert.equal(good.ok, true, good.code);
  assert.deepEqual(good.v1, { ...LIMITS, priorityFeeLamports: 7n });
});

test("switched on: bytes that do not re-encode to the same message are refused", async () => {
  const s = await setup();
  const raw = Buffer.from(await buyWire(s), "base64");
  assert.equal(raw[0], 0x81);
  // Message first, signatures last: slip extra bytes in between.
  const cut = raw.length - 2 * 64;
  const padded = Buffer.concat([raw.subarray(0, cut), Buffer.alloc(3, 9), raw.subarray(cut)]);
  const d = decodeWire(padded.toString("base64"), s.F, { acceptV1: true });
  assert.equal(d.ok, false);
  assert.equal(d.code, "malformed");
  const v2 = Buffer.from(raw); v2[0] = 0x82;
  assert.equal(decodeWire(v2.toString("base64"), s.F, { acceptV1: true }).ok, false);
});

test("switched on: the sponsor's fee-payer rules apply to v1", async () => {
  const s = await setup();
  const transfer = { programAddress: P.system, accounts: [meta(s.F, WS), meta(s.U, W)], data: new Uint8Array([...le(2, 4), ...le(1_000_000, 8)]) };
  const out = await sponsorOf(s, ON).sponsor(await buyWire(s, LIMITS, [transfer]), "c");
  assert.equal(out.code, "fee_payer_transfer_source");
  assert.equal(s.rpc.calls.sent, 0);
});

test("switched on: the relayer applies its instruction rules and fee cap to v1", async () => {
  const s = await setup();
  const relayer = new Relayer(s.rpc, s.fee, { acceptV1: true });
  const order = async (config, extra = []) => build({ feePayer: s.F, instructions: [await requestOrder(s.U, s.F), ...extra], signers: [s.user], config });
  // The cap covers both signatures and the flat fee.
  const over = await relayer.sponsor(await order({ ...LIMITS, priorityFeeLamports: DEFAULT_LIMITS.maxFeeLamports - 9_999n }), "c");
  assert.equal(over.code, "fee_too_high");
  assert.equal(s.rpc.calls.fee, 0);
  const transfer = { programAddress: P.system, accounts: [meta(s.F, WS), meta(s.U, W)], data: new Uint8Array([...le(2, 4), ...le(1, 8)]) };
  assert.equal((await relayer.sponsor(await order(LIMITS, [transfer]), "c")).code, "program");
  const out = await relayer.sponsor(await order({ ...LIMITS, priorityFeeLamports: 1_000n }), "c");
  assert.equal(out.ok, true, out.code);
});

/** The same transaction with one account or program index of its first instruction pointing past the account list. */
function outOfRange(wire, what) {
  const tx = getTransactionDecoder().decode(Buffer.from(wire, "base64"));
  const m = structuredClone(getCompiledTransactionMessageDecoder().decode(tx.messageBytes));
  if (m.version === 1) {
    if (what === "account") m.instructionPayloads[0].instructionAccountIndices[0] = 200;
    else m.instructionHeaders[0].programAccountIndex = 200;
  } else if (what === "account") m.instructions[0].accountIndices[0] = 200;
  else m.instructions[0].programAddressIndex = 200;
  const messageBytes = getCompiledTransactionMessageEncoder().encode(m);
  return Buffer.from(getTransactionEncoder().encode({ messageBytes, signatures: tx.signatures })).toString("base64");
}

test("CH-L-1: an index past the account list is a refusal from the decoder, the sponsor and the relayer", async () => {
  for (const version of ["legacy", 0, 1]) for (const what of ["account", "program"]) {
    const s = await setup();
    const config = version === 1 ? LIMITS : undefined;
    const label = `${version} ${what}`;
    const buy = outOfRange(await build({ version, feePayer: s.F, instructions: [await pumpBuy(s.U)], signers: [s.user], config }), what);
    assert.equal(decodeWire(buy, s.F, { acceptV1: true }).code, "malformed", label);
    const sponsored = await sponsorOf(s, ON).sponsor(buy, "c");
    assert.equal(sponsored.code, "malformed", label);
    assert.equal(sponsored.status, 400, label);
    const order = outOfRange(await build({ version, feePayer: s.F, instructions: [await requestOrder(s.U, s.F)], signers: [s.user], config }), what);
    const relayed = await new Relayer(s.rpc, s.fee, { acceptV1: true }).sponsor(order, "c");
    assert.equal(relayed.code, "malformed", label);
    assert.equal(s.rpc.calls.sent, 0);
  }
});
