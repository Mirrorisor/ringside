// Private market client: field layout, real Arcium encryption round trips, mock cipher shape, owner key derivation,
// local liquidation maths (same cases as the spike's Arcis test), spike account decoders and the stub client.
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { RescueCipher, x25519, deserializeLE } from "@arcium-hq/client";
import * as P from "../dist/private/index.js";
import { ArciumOrderCipher, arciumMxeDecrypt } from "../dist/private/arcium.js";

const Q64 = 1n << 64n;
const pos = (o = {}) => ({ side: 0, collateral: 500_000_000n, sizeUsd: 1_000_000_000n, entryPriceQ64: Q64 / 1_000_000n, fundingSnapshot: 2_000_000_000n, ...o });
const edWallet = () => { const { publicKey, privateKey } = generateKeyPairSync("ed25519"); return { addr: new PublicKey(publicKey.export({ format: "der", type: "spki" }).subarray(-32)).toBase58(), sign: async (m) => new Uint8Array(sign(null, Buffer.from(m), privateKey)) }; };
const memStore = () => { const m = new Map(); return { get: (k) => m.get(k) ?? null, set: (k, v) => m.set(k, v), m }; };

test("field layout matches the spike's open_position: 5 fields, circuit order, Rust ranges", () => {
  assert.deepEqual(P.POSITION_FIELDS.map((f) => f.name), ["side", "collateral", "sizeUsd", "entryPriceQ64", "fundingSnapshot"]);
  assert.equal(P.POSITION_CT_COUNT, 5);
  const p = pos({ fundingSnapshot: -123n });
  const f = P.encodePosition(p);
  assert.equal(f[4], P.FIELD_P - 123n, "negative i128 maps to p + v");
  assert.deepEqual(P.decodePosition(f), p);
  assert.throws(() => P.encodePosition(pos({ collateral: 1n << 64n })), /collateral out of u64/);
  assert.throws(() => P.encodePosition(pos({ sizeUsd: -1n })), /sizeUsd out of u64/);
  assert.throws(() => P.encodePosition(pos({ side: 2 })), /side/);
  assert.throws(() => P.encodePosition(pos({ fundingSnapshot: 1n << 127n })), /i128/);
});

test("real Arcium cipher: MXE side decrypts what the client encrypted; ciphertext hides the values", () => {
  const c = new ArciumOrderCipher();
  assert.equal(c.real, true); assert.equal(c.scheme, "arcium-rescue-x25519");
  const mxeSecret = x25519.utils.randomSecretKey(), mxePub = x25519.getPublicKey(mxeSecret);
  const client = c.randomKeypair();
  const p = pos({ side: 1, fundingSnapshot: -5n });
  const o = c.encryptPosition(p, mxePub, client);
  P.checkShape(o);
  assert.equal(o.nonceU128, deserializeLE(o.nonce), "nonce u128 is Arcium's deserializeLE of the 16 bytes");
  assert.deepEqual(arciumMxeDecrypt(o, mxeSecret), p);
  assert.deepEqual(c.decryptPosition(o, mxePub, client), p, "the owner (same client key) can read their own order");
  const plainBlocks = P.encodePosition(p).map((f) => P.bigIntToLe(f, 32));
  for (let i = 0; i < 5; i++) assert.notDeepEqual(o.ciphertexts[i], plainBlocks[i]);
  const o2 = c.encryptPosition(p, mxePub, client);
  assert.notDeepEqual(o2.ciphertexts, o.ciphertexts, "fresh nonce, fresh ciphertext");
});

test("real Arcium cipher is byte-identical to the spike's bench client (x25519 -> RescueCipher.encrypt)", () => {
  const c = new ArciumOrderCipher();
  const mxePub = x25519.getPublicKey(x25519.utils.randomSecretKey());
  const client = c.randomKeypair();
  const nonce = new Uint8Array(16).map((_, i) => i * 7 + 1);
  const p = pos();
  const ours = c.encryptPosition(p, mxePub, client, nonce);
  const spike = new RescueCipher(x25519.getSharedSecret(client.secretKey, mxePub)).encrypt([BigInt(p.side), p.collateral, p.sizeUsd, p.entryPriceQ64, p.fundingSnapshot], nonce);
  assert.deepEqual(ours.ciphertexts, spike);
});

test("another wallet's key cannot decrypt an order", () => {
  const c = new ArciumOrderCipher();
  const mxePub = x25519.getPublicKey(x25519.utils.randomSecretKey());
  const o = c.encryptPosition(pos(), mxePub, c.randomKeypair());
  let readable = false;
  try { readable = JSON.stringify(c.decryptPosition(o, mxePub, c.randomKeypair()), (_, v) => String(v)) === JSON.stringify(pos(), (_, v) => String(v)); } catch { /* garbage side -> throws */ }
  assert.equal(readable, false);
});

test("mock cipher has the same shape, says it is not real, and round-trips", () => {
  const c = new P.MockOrderCipher();
  assert.equal(c.real, false); assert.equal(c.scheme, "mock-insecure");
  const k = c.randomKeypair();
  const o = c.encryptPosition(pos(), new Uint8Array(32), k);
  P.checkShape(o);
  assert.deepEqual(c.decryptPosition(o, new Uint8Array(32), k), pos());
  assert.deepEqual(Object.keys(o).sort(), Object.keys(new ArciumOrderCipher().encryptPosition(pos(), x25519.getPublicKey(x25519.utils.randomSecretKey()), new ArciumOrderCipher().randomKeypair())).sort());
});

test("owner key: one deterministic signature -> same x25519 key; per wallet; message is explicit; detects a changed key", async () => {
  const c = new ArciumOrderCipher();
  const w = edWallet(), w2 = edWallet();
  const store = memStore();
  const msgs = [];
  const signer = async (m) => { msgs.push(new TextDecoder().decode(m)); return w.sign(m); };
  const k1 = await P.deriveOwnerKey(signer, w.addr, "devnet", c, store);
  const k2 = await P.deriveOwnerKey(signer, w.addr, "devnet", c, store);
  assert.deepEqual(k1, k2);
  assert.deepEqual(k1.publicKey, x25519.getPublicKey(k1.secretKey));
  assert.match(msgs[0], /not a transaction/); assert.match(msgs[0], new RegExp(w.addr)); assert.match(msgs[0], /Key version: 1/);
  const k3 = await P.deriveOwnerKey(w2.sign, w2.addr, "devnet", c, store);
  assert.notDeepEqual(k3.secretKey, k1.secretKey);
  assert.notDeepEqual((await P.deriveOwnerKey(w.sign, w.addr, "localnet", c)).secretKey, k1.secretKey, "cluster-separated");
  for (const v of store.m.values()) assert.equal(v.length, 64, "only the public key (hex) is stored");
  const flaky = async () => new Uint8Array(64).map(() => Math.floor(Math.random() * 256));
  const s2 = memStore();
  await P.deriveOwnerKey(flaky, w.addr, "devnet", c, s2);
  await assert.rejects(P.deriveOwnerKey(flaky, w.addr, "devnet", c, s2), /not deterministic/);
  // the owner's stable key decrypts their own order later
  const mxePub = x25519.getPublicKey(x25519.utils.randomSecretKey());
  const o = c.encryptPosition(pos(), mxePub, k1);
  assert.deepEqual(c.decryptPosition(o, mxePub, await P.deriveOwnerKey(w.sign, w.addr, "devnet", c)), pos());
});

test("local liquidation maths matches the spike's 8 hand cases (encrypted-ixs tests)", () => {
  const entry = Q64 / 1_000_000n;
  const cases = [
    [0, 500_000_000n, 1_000_000_000n, entry, 0n, entry, 0n, 2_000n, false],
    [0, 500_000_000n, 1_000_000_000n, entry, 0n, entry * 70n / 100n, 0n, 2_000n, false],
    [0, 500_000_000n, 1_000_000_000n, entry, 0n, entry * 69n / 100n, 0n, 2_000n, true],
    [1, 100_000_000n, 1_000_000_000n, entry, 0n, entry * 110n / 100n, 0n, 400n, true],
    [1, 100_000_000n, 1_000_000_000n, entry, 0n, entry * 95n / 100n, 0n, 400n, false],
    [0, 200_000_000n, 1_000_000_000n, entry, 0n, entry, 900_000_000_000_000n, 800n, true],
    [1, 200_000_000n, 1_000_000_000n, entry, 0n, entry, 900_000_000_000_000n, 800n, false],
    [0, 0n, 0n, 0n, 0n, entry, 0n, 2_000n, false],
  ];
  for (const [side, collateral, sizeUsd, entryPriceQ64, fundingSnapshot, mark, idx, mbps, want] of cases)
    assert.equal(P.isLiquidatable({ side, collateral, sizeUsd, entryPriceQ64, fundingSnapshot }, mark, idx, mbps), want, `side ${side} col ${collateral} mark ${mark}`);
});

test("liquidation price is the exact boundary for longs and shorts", () => {
  for (const side of [0, 1]) for (const lev of [1n, 2n, 5n]) {
    const p = pos({ side, sizeUsd: 500_000_000n * lev, fundingSnapshot: 0n });
    const m = P.liquidationMarkQ64(p, 1_000_000n, 800n);
    assert.ok(m !== null);
    assert.equal(P.isLiquidatable(p, m, 1_000_000n, 800n), true);
    assert.equal(P.isLiquidatable(p, side === 0 ? m + 1n : m - 1n, 1_000_000n, 800n), false);
    if (side === 0) assert.ok(m < p.entryPriceQ64); else assert.ok(m > p.entryPriceQ64);
  }
  assert.equal(P.liquidationMarkQ64(pos({ sizeUsd: 0n }), 0n, 800n), null);
});

function encodeAccount(disc, parts) {
  const out = [...disc];
  for (const [kind, v] of parts) {
    if (kind === "bytes") out.push(...v);
    else if (kind === "u8") out.push(Number(v));
    else { const n = { u32: 4, u64: 8, u128: 16, i128: 16 }[kind]; out.push(...P.bigIntToLe(BigInt.asUintN(n * 8, BigInt(v)), n)); }
  }
  return Uint8Array.from(out);
}

test("decoders read the spike's EncPosition and Market layouts", () => {
  const owner = new PublicKey(new Uint8Array(32).fill(7)), market = P.marketPda(1);
  const ct = Array.from({ length: 5 }, (_, i) => new Array(32).fill(i + 1));
  const data = encodeAccount(P.DISC.EncPosition, [["u128", 99n], ...ct.map((c) => ["bytes", c]), ["bytes", owner.toBytes()], ["bytes", market.toBytes()], ["u64", 42n], ["u8", 1], ["u64", 0n], ["u64", 5n], ["u8", 254]]);
  const p = P.decodeEncPosition("x", data);
  assert.deepEqual([p.owner, p.market, p.id, p.state, p.mxeNonce, p.pendingOffset], [owner.toBase58(), market.toBase58(), 42n, "open", 99n, 5n]);
  assert.deepEqual(p.mxeCiphertexts, ct);
  const mdata = encodeAccount(P.DISC.Market, [["bytes", owner.toBytes()], ["u32", 1], ["u64", 800n], ["u64", 5n], ["u64", 150n], ["u128", Q64], ["i128", -7n], ["u64", 10n], ["u8", 1], ["u32", 3], ["u32", 1], ["u64", 4n], ["u64", 2n], ["u64", 11n], ["u8", 255]]);
  const m = P.decodeMarket("m", mdata);
  assert.deepEqual([m.id, m.maintenanceBps, m.maxLeverage, m.markQ64, m.fundingIndex, m.reduceOnly, m.openPositions, m.pending, m.liquidations], [1, 800n, 5n, Q64, -7n, true, 3, 1, 2n]);
  assert.throws(() => P.decodeMarket("m", data), /not a Market/);
  assert.equal(P.positionPda(market, 42n).toBase58(), PublicKey.findProgramAddressSync([Buffer.from("position"), market.toBuffer(), Buffer.from(P.bigIntToLe(42n, 8))], new PublicKey(P.SPIKE_PROGRAM_ID))[0].toBase58());
});

test("open_position args have the spike IDL's shape", () => {
  const c = new P.MockOrderCipher();
  const o = c.encryptPosition(pos(), new Uint8Array(32), c.randomKeypair());
  const a = P.openPositionArgs(o, 3n, 77n);
  assert.deepEqual(Object.keys(a), ["computationOffset", "posId", "ciphertexts", "pubkey", "nonce"]);
  assert.equal(a.ciphertexts.length, 5); assert.equal(a.pubkey.length, 32); assert.equal(a.nonce, o.nonceU128);
  assert.throws(() => P.openPositionArgs({ ...o, ciphertexts: o.ciphertexts.slice(1) }, 3n), /shape/);
});

test("stub client: opening -> open via the margin check, over-leverage rejected, owners only see their own orders", async () => {
  const c = new ArciumOrderCipher();
  const mxeSecret = x25519.utils.randomSecretKey();
  const stub = new P.StubPrivateMarketClient({ mxe: { publicKey: x25519.getPublicKey(mxeSecret), decrypt: (o) => arciumMxeDecrypt(o, mxeSecret) }, callbackMs: 0 });
  const m = await stub.market(1);
  const me = c.randomKeypair();
  const ok = await stub.openPosition({ owner: "A", marketId: 1, order: c.encryptPosition(pos({ sizeUsd: 2_500_000_000n }), await stub.mxePublicKey(), me) });
  const bad = await stub.openPosition({ owner: "A", marketId: 1, order: c.encryptPosition(pos({ sizeUsd: 2_500_000_001n }), await stub.mxePublicKey(), me) });
  await stub.openPosition({ owner: "B", marketId: 1, order: c.encryptPosition(pos(), await stub.mxePublicKey(), c.randomKeypair()) });
  const mine = await stub.positionsOf("A");
  assert.deepEqual(mine.map((p) => [p.id, p.state]), [[ok.positionId, "open"], [bad.positionId, "rejected"]]);
  assert.equal(mine[0].mxeCiphertexts.length, 5);
  const orders = await stub.submittedOrders("A");
  assert.equal(orders.length, 2);
  assert.deepEqual(c.decryptPosition(orders[0].order, m.address && (await stub.mxePublicKey()), me).sizeUsd, 2_500_000_000n);
  assert.equal((await stub.market(1)).openPositions, m.openPositions + 2);
});

test("visibility table: every secret field is labelled, nothing secret is called public", () => {
  const keys = P.POSITION_VISIBILITY.map((v) => v.key);
  for (const f of P.POSITION_FIELDS) {
    assert.ok(keys.includes(f.name), `${f.name} labelled`);
    assert.notEqual(P.POSITION_VISIBILITY.find((v) => v.key === f.name).vis, "public");
  }
  assert.equal(P.POSITION_VISIBILITY.find((v) => v.key === "owner").vis, "public", "owner is public in the spike: the UI must say so");
  assert.equal(P.POSITION_VISIBILITY.find((v) => v.key === "liqPrice").vis, "local");
});
