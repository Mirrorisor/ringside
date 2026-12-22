// Positions opened under an earlier proof version: the page keeps them apart and offers one thing, the owner's refund.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Keypair, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { zkProgram, currentProofVersion, marketPda, accountPda, vaultPda, claimPda } from "../dist/zk/program.js";
import { currentProofVersion as keeperVersion } from "../dist/zk/keeper.js";
import { initialState, reduce, outdatedView } from "../dist/zk/page/state.js";
import { refundOutdatedPosition } from "../dist/zk/page/outdated.js";
import { COPY } from "../dist/zk/page/copy.js";
import { friendlyError, outdatedCodes } from "../dist/zk/page/errors.js";

const idl = JSON.parse(readFileSync(new URL("../../target/idl/ringside_zk_perps.json", import.meta.url)));
const programId = new PublicKey(idl.address);
const wallet = Keypair.generate().publicKey;
const program = zkProgram({ connection: {}, publicKey: wallet, wallet: { publicKey: wallet } }, programId, idl);

test("the page and the keeper read the same current proof version from the IDL", () => {
  assert.equal(currentProofVersion(program), 1);
  assert.equal(keeperVersion, currentProofVersion);
});

const chain = (o = {}) => ({
  account: "OutA", accountId: 1n, status: "open", collateral: 99_000_000n, openFeePaid: 1_000_000n, entryQ64: 1n << 70n,
  lo: 1n, hi: 2n, rangeExpiry: 90_000, outOfRangeSince: 0n, graceSlots: 300n, closeMarkQ64: 0n, closedTs: 0,
  closeFee: 500_000n, fundingSnapshot: 0n, closeIndex: 0n, maxPayoutMult: 10, forfeitPenaltyBps: 1000, claimWindowSecs: 604_800, settleWindowSecs: 2_592_000, ...o,
});
const memo = { side: 0, N: 297_000_000n, tierIndex: 0, widthBps: 1500 };
const ready = (entries) => {
  let s = reduce(initialState({ ok: true, markets: [{ id: 1, coin: "SOL" }] }), { type: "connected", address: "T" });
  s = reduce(s, { type: "keys-ready" });
  return reduce(s, { type: "scanned", entries });
};
const old = (o, m = memo) => ({ chain: chain(o), memo: m, outdated: true, marketId: 1 });

test("an outdated position is its own list, whether or not its memo opens", () => {
  const s = ready([old(), old({ account: "OutB", accountId: 2n }, null)]);
  assert.deepEqual(s.outdated.map((p) => p.account), ["OutA", "OutB"]);
  assert.deepEqual([s.positions, s.preUpgrade, s.notYours, s.reclaimable], [[], [], [], []], "nothing that refreshes, closes, settles or shares can see it");
});

test("outdated positions follow updates, removal and disconnect", () => {
  let s = ready([old()]);
  s = reduce(s, { type: "account-updated", entry: old({ status: "done" }) });
  assert.equal(s.outdated.length, 1);
  assert.equal(s.outdated[0].chain.status, "done");
  assert.deepEqual(reduce(s, { type: "account-gone", account: "OutA" }).outdated, []);
  assert.deepEqual(reduce(s, { type: "disconnect" }).outdated, []);
});

test("what the owner gets back follows the program: the whole tier before the fill, else the collateral less a recorded penalty", () => {
  const view = (o) => outdatedView(ready([old(o)]), ready([old(o)]).outdated[0]);
  assert.deepEqual([view({ status: "pendingOpen" }).refund, view({ status: "pendingOpen" }).penalty], [100_000_000n, 0n]);
  for (const status of ["open", "pendingClose", "closed"]) assert.deepEqual([view({ status }).refund, view({ status }).penalty], [99_000_000n, 0n], status);
  assert.deepEqual([view({ status: "forfeited" }).refund, view({ status: "forfeited" }).penalty], [89_000_000n, 10_000_000n]);
  assert.equal(view({ status: "forfeited", forfeitPenaltyBps: 20_000 }).refund, 0n, "the penalty is bounded by the collateral");
  assert.equal(view({ status: "done" }).canReclaim, true);
  assert.equal(view({ status: "done" }).canRefund, false);
  assert.equal(view({ status: "open" }).canRefund, true);
  assert.equal(view({ status: "open" }).canReclaim, false);
  const busy = reduce(ready([old()]), { type: "busy", label: "x" });
  assert.equal(outdatedView(busy, busy.outdated[0]).canRefund, false, "one action at a time");
});

const MINT = Keypair.generate().publicKey;
const marketId = 1, accountId = 7n;
const account = accountPda(programId, marketPda(programId, marketId), wallet, accountId);
function deps(over = {}, onChain = {}) {
  const log = [];
  return {
    log,
    d: {
      program, owner: wallet, marketId, account,
      fetchAccount: async () => ({ owner: wallet, accountId: { toString: () => String(accountId) }, proofVersion: 0, status: { open: {} }, ...onChain }),
      fetchMarket: async () => ({ usdcMint: MINT }),
      simulate: async (ixs) => { log.push(["simulate", ixs]); return { err: null }; },
      send: async (ixs) => { log.push(["send", ixs]); return "sig"; },
      ...over,
    },
  };
}

test("the refund is simulated, then sent, and pays only the connected owner", async () => {
  const { d, log } = deps();
  await refundOutdatedPosition(d);
  assert.deepEqual(log.map((x) => x[0]), ["simulate", "send"]);
  assert.strictEqual(log[0][1], log[1][1], "what was simulated is what is sent");
  const ixs = log[1][1];
  const ix = ixs.find((i) => i.programId.equals(programId));
  assert.equal(program.coder.instruction.decode(ix.data).name, "refundOutdated");
  const names = idl.instructions.find((i) => i.name === "refund_outdated").accounts.map((a) => a.name);
  const key = (n) => ix.keys[names.indexOf(n)].pubkey.toBase58();
  const market = marketPda(programId, marketId);
  const ata = getAssociatedTokenAddressSync(MINT, wallet);
  assert.equal(key("caller"), wallet.toBase58());
  assert.equal(key("account"), account.toBase58());
  assert.equal(key("owner_usdc"), ata.toBase58());
  assert.equal(key("claim"), claimPda(programId, market, wallet).toBase58());
  assert.equal(key("vault"), vaultPda(programId, market).toBase58());
  assert.ok(ixs.every((i) => i.keys.filter((k) => k.isSigner).every((k) => k.pubkey.equals(wallet))), "only the connected wallet signs");
  // The other instruction creates the owner's own token account if it is missing.
  assert.equal(ixs.length, 2);
  assert.equal(ixs[0].keys[1].pubkey.toBase58(), ata.toBase58());
  assert.equal(ixs[0].keys[2].pubkey.toBase58(), wallet.toBase58());
});

test("nothing is sent when the simulation fails", async () => {
  const { d, log } = deps({ simulate: async () => ({ err: { InstructionError: [1, { Custom: 6056 }] } }) });
  await assert.rejects(refundOutdatedPosition(d), (e) => e.message === COPY.outdatedRefused);
  assert.deepEqual(log, []);
});

test("nothing is simulated for another wallet's account, a current or finished position, or an address that does not match", async () => {
  const cases = [
    [{}, { owner: Keypair.generate().publicKey }],
    [{}, { proofVersion: 1 }],
    [{}, { status: { done: {} } }],
    [{ account: Keypair.generate().publicKey }, {}],
  ];
  for (const [over, onChain] of cases) {
    const { d, log } = deps(over, onChain);
    await assert.rejects(refundOutdatedPosition(d), undefined, JSON.stringify([over, onChain]));
    assert.deepEqual(log, []);
  }
});

test("the page: the refund runs only from its button, under the busy flag, and the scan sorts outdated accounts first", () => {
  const main = readFileSync(new URL("../app/private/main.ts", import.meta.url), "utf8");
  assert.equal([...main.matchAll(/doRefundOutdated\(/g)].length, 2, "the function and one handler");
  assert.match(main, /refundOutdated: \(a: string\) => void doRefundOutdated\(a\)/);
  const a = main.indexOf("async function doRefundOutdated("), body = main.slice(a, main.indexOf("\n}\n", a));
  assert.match(body, /await run\("/, "run() holds the busy flag");
  assert.match(body, /refundOutdatedPosition\(\{/);
  assert.match(body, /simulateTransaction\(/);
  assert.match(body, /owner: external!\.owner|const owner = external!\.owner/);
  const scan = main.slice(main.indexOf("async function scan("), main.indexOf("async function readMarkets("));
  assert.ok(scan.indexOf("currentProofVersion(") > 0 && scan.indexOf("outdated: true") < scan.indexOf("openMemo("), "no memo is needed to refund");
  const view = readFileSync(new URL("../app/private/view.ts", import.meta.url), "utf8");
  assert.match(view, /disabled: !v\.canRefund, onclick: \(\) => hd\.refundOutdated\(p\.account\)/);
  assert.match(view, /s\.outdated\.map\(/);
});

test("the copy is plain and a refused instruction on an outdated position says what to do", () => {
  assert.match(COPY.outdatedBody, /collateral/);
  assert.match(COPY.outdatedBody, /no profit or loss/);
  const codes = outdatedCodes(idl);
  assert.deepEqual(codes, [6055]);
  assert.equal(friendlyError("custom program error: 0x17a7", [], [], [], codes), COPY.proofOutdated);
  assert.equal(friendlyError("Error Code: ProofOutdated", [], [], [], codes), COPY.proofOutdated);
});
