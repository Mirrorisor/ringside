// Settle and reclaim rent in one transaction (cheaper positions).
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { settleCloseDecision, sendSettle, sharedAccounts } from "../dist/zk/page/settleclose.js";
import { createSocialApi } from "../dist/zk/page/social.js";
import { buildMessage, newNonce } from "../dist/social/siws.js";
const WALLET = "Wallet1111111111111111111111111111111111111";
const signInText = buildMessage({ domain: "d.example", wallet: WALLET, nonce: newNonce(), issuedAt: Date.UTC(2026, 11, 11), expiresAt: Date.UTC(2026, 11, 11, 0, 5) });
import { zkProgram, settleIx, settleAndCloseIx, closeAccountIx } from "../dist/zk/program.js";

const A = "Acct1111111111111111111111111111111111111111";
const B = "Acct2222222222222222222222222222222222222222";
const feed = (over = {}) => ({ positions: [], theses: [], complete: true, ...over });
const pos = (account) => ({ account });
const thesis = (over) => ({ id: 1, account: null, ...over });
const decide = (x) => settleCloseDecision(A, { socialOn: true, feed: feed(), revealed: [], given: [], ...x });

test("without the social service the page cannot tell whether a position was shared, so the account is kept", () => {
  assert.deepEqual(decide({ socialOn: false, feed: null, given: null }), { close: false, reason: "shares-unknown" });
});

test("a position shared privately keeps its account", () => {
  assert.deepEqual(decide({ given: [B, A] }), { close: false, reason: "shared" });
  assert.deepEqual(decide({ given: [B] }), { close: true });
});

test("an unknown share list keeps the account", () => {
  assert.deepEqual(decide({ given: null }), { close: false, reason: "shares-unknown" });
});

test("the share list is known only from a signed-in, complete and successful read", async () => {
  const api = (over = {}) => ({ signedIn: true, shares: async () => ({ given: [{ account: B }], givenComplete: true }), ...over });
  assert.deepEqual(await sharedAccounts(api()), [B]);
  assert.equal(await sharedAccounts(null), null, "no social service");
  let asked = 0;
  assert.equal(await sharedAccounts(api({ signedIn: false, shares: async () => { asked++; } })), null, "signed out");
  assert.equal(asked, 0);
  assert.equal(await sharedAccounts(api({ shares: async () => { throw new Error("unreachable"); } })), null);
  assert.equal(await sharedAccounts(api({ shares: async () => ({ given: [], givenComplete: false }) })), null);
});

test("the social client says whether it read the whole share list", async () => {
  const answer = async (body) => {
    const fetch = async (url) => ({ status: 200, json: async () => (String(url).endsWith("/auth/nonce") ? { message: signInText } : String(url).endsWith("/auth/verify") ? { token: "t" } : body) });
    const api = createSocialApi({ base: "http://s", domain: "d.example", fetch, sign: async () => new Uint8Array(64) });
    await api.signIn(WALLET);
    return (await api.shares()).givenComplete;
  };
  const row = { account: A, viewer: B, sharedAt: 1 };
  assert.equal(await answer({ received: [], given: [row] }), true);
  assert.equal(await answer({ received: [], given: [] }), true);
  assert.equal(await answer({ received: [] }), false);
  assert.equal(await answer({ received: [], given: [row, { viewer: B }] }), false);
});

test("a complete feed that shows nothing about the account closes it", () => {
  const f = feed({ positions: [pos(B)], theses: [thesis({ account: B }), thesis({ sealed: { account: B, proved: null } })] });
  assert.deepEqual(decide({ feed: f }), { close: true });
});

test("an unread feed keeps the account", () => {
  assert.deepEqual(decide({ feed: null }), { close: false, reason: "feed-unknown" });
});

test("a feed that may be cut off at its limit (or does not say) keeps the account", () => {
  assert.deepEqual(decide({ feed: feed({ complete: false }) }), { close: false, reason: "feed-partial" });
  assert.deepEqual(decide({ feed: { positions: [], theses: [] } }), { close: false, reason: "feed-partial" });
});

test("a public position keeps its account", () => {
  assert.deepEqual(decide({ feed: feed({ positions: [pos(A)] }) }), { close: false, reason: "public" });
  assert.deepEqual(decide({ feed: null, revealed: [A] }), { close: false, reason: "public" });
});

test("a thesis citing or sealed on the account keeps it", () => {
  for (const t of [thesis({ account: A }), thesis({ sealed: { account: A, proved: null } }), thesis({ sealed: { account: A, proved: { side: 0, at: 2 } } })]) {
    assert.deepEqual(decide({ feed: feed({ theses: [t] }) }), { close: false, reason: "thesis" });
  }
});

const deps = (o = {}) => {
  const log = { simulated: [], sent: [] };
  return {
    log,
    d: {
      close: o.close ?? true,
      alone: async () => ["settle"],
      combined: async () => ["settle", "close"],
      simulate: async (ixs) => { log.simulated.push(ixs.join("+")); if (o.simThrows) throw new Error("rpc"); return { err: o.simErr ?? null }; },
      send: async (ixs) => { log.sent.push(ixs.join("+")); if (o.sendThrows) throw new Error("User rejected"); },
    },
  };
};

test("sends settle and close as one transaction when allowed and it simulates", async () => {
  const { d, log } = deps();
  assert.equal(await sendSettle(d), "closed");
  assert.deepEqual(log.sent, ["settle+close"]);
});

test("settles alone without simulating when the account must be kept", async () => {
  const { d, log } = deps({ close: false });
  assert.equal(await sendSettle(d), "settled");
  assert.deepEqual([log.simulated, log.sent], [[], ["settle"]]);
});

test("settles alone when the combined transaction would fail or cannot be checked, with one wallet prompt", async () => {
  for (const o of [{ simErr: { InstructionError: [2, "x"] } }, { simThrows: true }]) {
    const { d, log } = deps(o);
    assert.equal(await sendSettle(d), "settled");
    assert.deepEqual(log.sent, ["settle"]);
  }
});

test("a send that fails is never sent again: refusal, timeout or chain error reach the user", async () => {
  const { d, log } = deps({ sendThrows: true });
  await assert.rejects(sendSettle(d), /User rejected/);
  assert.deepEqual(log.sent, ["settle+close"]);
});

test("the combined instructions are the settle's followed by the ordinary close", async () => {
  const idl = JSON.parse(readFileSync(new URL("../../target/idl/ringside_zk_perps.json", import.meta.url)));
  const owner = Keypair.generate().publicKey;
  const program = zkProgram({ connection: {} }, new PublicKey(idl.address), idl);
  const p = { owner, marketId: 1, accountId: 7n, accountCreatedSlot: 500n, dest: Keypair.generate().publicKey, p: 1n, proof: { a: new Uint8Array(48), b: new Uint8Array(96), c: new Uint8Array(48) } };
  const alone = await settleIx(program, p), both = await settleAndCloseIx(program, p), [close] = await closeAccountIx(program, p);
  assert.equal(both.length, alone.length + 1);
  assert.deepEqual(both.at(-2).data, alone.at(-1).data);
  assert.deepEqual(both.at(-1), close);
});

test("nothing is signed if the wallet changed while the settlement was being prepared", async () => {
  for (const close of [true, false]) {
    let same = true, sent = 0;
    const d = {
      close,
      alone: async () => { same = false; return ["settle"]; },
      combined: async () => ["settle", "close"],
      simulate: async () => { same = false; return { err: null }; },
      send: async () => { sent++; },
      still: () => { if (!same) throw new Error("wallet changed"); },
    };
    await assert.rejects(sendSettle(d), /wallet changed/);
    assert.equal(sent, 0, `close=${close}`);
  }
});
