// Cheaper positions plan, PR 1: when the page settles and reclaims rent in one transaction.
import { test } from "node:test";
import assert from "node:assert/strict";
import { settleCloseDecision, isWalletRefusal } from "../dist/zk/page/settleclose.js";

const A = "Acct1111111111111111111111111111111111111111";
const B = "Acct2222222222222222222222222222222222222222";
const feed = (over = {}) => ({ positions: [], theses: [], ...over });
const pos = (account) => ({ account, owner: "o", market: "m", coin: "SOL", side: 0, N: "1", tier: 0, entryQ64: "1", revealedAt: 1 });
const thesis = (over) => ({ id: 1, wallet: "w", coin: "SOL", text: "t", target: null, invalidation: null, account: null, createdAt: 1, ...over });

test("without the social service nothing reads the account after close, so it closes", () => {
  assert.deepEqual(settleCloseDecision(A, { socialOn: false, feed: null, revealed: [] }), { close: true });
});

test("a feed that shows nothing about the account closes it", () => {
  const f = feed({ positions: [pos(B)], theses: [thesis({ account: B }), thesis({ sealed: { account: B, proved: null } })] });
  assert.deepEqual(settleCloseDecision(A, { socialOn: true, feed: f, revealed: [] }), { close: true });
});

test("an unread feed keeps the account (settle alone, reclaim button stays)", () => {
  assert.deepEqual(settleCloseDecision(A, { socialOn: true, feed: null, revealed: [] }), { close: false, reason: "feed-unknown" });
});

test("a public position keeps its account so its closed PnL stays on the feed", () => {
  assert.deepEqual(settleCloseDecision(A, { socialOn: true, feed: feed({ positions: [pos(A)] }), revealed: [] }), { close: false, reason: "public" });
  assert.deepEqual(settleCloseDecision(A, { socialOn: true, feed: null, revealed: [A] }), { close: false, reason: "public" });
});

test("a thesis citing or sealed on the account keeps it, so the side can still be proved", () => {
  assert.deepEqual(settleCloseDecision(A, { socialOn: true, feed: feed({ theses: [thesis({ account: A })] }), revealed: [] }), { close: false, reason: "thesis" });
  assert.deepEqual(settleCloseDecision(A, { socialOn: true, feed: feed({ theses: [thesis({ sealed: { account: A, proved: null } })] }), revealed: [] }), { close: false, reason: "thesis" });
  assert.deepEqual(settleCloseDecision(A, { socialOn: true, feed: feed({ theses: [thesis({ sealed: { account: A, proved: { side: 0, at: 2 } } })] }), revealed: [] }), { close: false, reason: "thesis" });
});

test("only a wallet refusal stops the settle-alone retry", () => {
  for (const m of ["User rejected the request.", "Transaction declined", "Request denied by user", "cancelled"]) assert.equal(isWalletRefusal(new Error(m)), true, m);
  for (const m of ["The transaction failed on chain.", "Simulation failed: custom program error: 0x1771", "blockhash not found"]) assert.equal(isWalletRefusal(new Error(m)), false, m);
});
