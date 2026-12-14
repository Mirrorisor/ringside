// Agent access plan PR 1: the local kit's SDK, against a fake chain and a fake prover.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";
import { AgentKit, SpendGuard } from "../dist/agent/kit.js";
import { loadSecrets, kitKeys } from "../dist/agent/node.js";
import { zkProgram, marketPda, accountPda, deriveKeys, sealMemo, commitment, positionSecrets, signInMessage } from "../dist/zk/index.js";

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

function fakeChain(accounts = new Map()) {
  const sent = [];
  return {
    sent,
    market: async () => ({ raw: rawMarket, markQ64: rawMarket.markQ64, now: 10_000, remaining: [] }),
    account: async (pk) => accounts.get(pk.toBase58()) ?? null,
    marketIdOf: async (m) => (m.equals(marketPda(programId, 1)) ? 1 : null),
    owned: async () => [...accounts].map(([k, account]) => ({ publicKey: new PublicKey(k), account })),
    send: async (ixs) => { sent.push(ixs); return `sig${sent.length}`; },
  };
}
const kit = (chain, o = {}) => new AgentKit({ cluster: "devnet", program, chain, prover: { prove: async () => proof }, owner, keys, keyKind: "wallet", guard, ...o });
const q = { marketId: 1, side: "long", tierIndex: 0, leverage: 2, widthIndex: 0 };

test("a plain wallet is refused on mainnet", () => {
  assert.throws(() => kit(fakeChain(), { cluster: "mainnet" }), /devnet only/);
  assert.doesNotThrow(() => kit(fakeChain(), { cluster: "mainnet", keyKind: "session" }));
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
  const sec = await positionSecrets(keys.masterSecret, pk);
  const N = 198_000_000n;
  const cm = await commitment(sec.posSecret, 0, N, sec.salt);
  const be = Buffer.from(cm.toString(16).padStart(64, "0"), "hex");
  return [pk.toBase58(), {
    market, owner, accountId: 7n, commitment: [...be], memo: sealMemo(keys.memoKey, pk, { side: 0, N, tierIndex: 0, widthBps: 1500 }), status,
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
