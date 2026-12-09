import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { assertTransactionsAllowed, paperOnly } from "../dist/modes.js";

test("paper-only mode resolution: off unless explicitly on", () => {
  assert.equal(paperOnly(undefined), false);
  assert.equal(paperOnly(""), false);
  assert.equal(paperOnly("0"), false);
  assert.equal(paperOnly("maybe"), false);
  for (const v of ["1", "true", "YES", " on "]) assert.equal(paperOnly(v), true, v);
});

test("transaction guard throws in paper-only mode and is silent otherwise", () => {
  assert.throws(() => assertTransactionsAllowed(true, "signing a transaction"), /Paper trading only: signing a transaction is disabled/);
  assert.throws(() => assertTransactionsAllowed(true), /Paper trading only/);
  assert.doesNotThrow(() => assertTransactionsAllowed(false, "signing a transaction"));
});

const src = (p) => readFileSync(new URL(p, import.meta.url), "utf8");

test("paper-only entry never imports transaction code", () => {
  const entry = src("../app/paperonly.ts");
  for (const bad of ["@solana/web3.js", "@coral-xyz/anchor", "@solana/spl-token", "target/idl", "new Connection", "sendRawTransaction", "sponsorSend", "/relayer"])
    assert.ok(!entry.includes(bad), `paperonly.ts must not reference ${bad}`);
  assert.match(entry, /guardTx\("signing a transaction"\)/);
});

test("every transaction path in the app is guarded", () => {
  const api = src("../app/social/api.ts");
  assert.match(api, /sponsorSend[^]*?guardTx\(/);
  assert.match(api, /build: async[^]*?guardTx\(/);
  assert.match(api, /sent: [^]*?guardTx\(/);
  const main = src("../app/main.ts");
  assert.match(main, /async signTransaction<[^]*?guardTx\(/);
  // Every relayed transaction (orders, ADL-payout claims) goes through relay(), which guards before signing.
  assert.match(main, /async function relay\([^]*?guardTx\([^]*?partialSign\(trader\)/);
  assert.match(main, /sponsoredOrder[^]*?await relay\(/);
  assert.match(main, /sponsoredClaim[^]*?await relay\(/);
});
