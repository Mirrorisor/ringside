// Private market client modules (INTERFACE.md v1 layout, PROVISIONAL): layout, payloads and tags, real Arcium cipher, per-position
// key derivation (determinism, separation, fallback vault), local maths, account decoders, stub program + reveal-to-owner, loader.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, hkdfSync, sign, randomBytes } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { RescueCipher, x25519 } from "@arcium-hq/client";
import * as P from "../dist/private/index.js";
import { ArciumDevCipher } from "../dist/private/adapters/arcium-dev.js";

const arcium = new ArciumDevCipher();
const wallet = () => { const { publicKey, privateKey } = generateKeyPairSync("ed25519"); return { addr: new PublicKey(publicKey.export({ format: "der", type: "spki" }).subarray(-32)).toBase58(), sign: async (m) => new Uint8Array(sign(null, Buffer.from(m), privateKey)) }; };
const memStore = () => { const m = new Map(); return { get: (k) => m.get(k) ?? null, set: (k, v) => m.set(k, v), m }; };
const SITE = "app.ringsideperps.com";
const bytesEq = (a, b) => Buffer.from(a).equals(Buffer.from(b));
const MARKET = P.marketPda(1).toBase58();

// ------------------------------------------------------------------------------------------------- layout
test("layout: marked provisional; INTERFACE.md's fixed MXE byte offsets hold; placeholder program id is a valid key", () => {
  assert.equal(P.LAYOUT.provisional, true); assert.equal(P.REVEAL.provisional, true);
  assert.equal(new PublicKey(P.PROVISIONAL_PROGRAM_ID).toBytes().length, 32);
  const off = (schema, name, szs) => { let o = 8; for (const [n, t] of schema) { if (n === name) return o; o += t.startsWith("ct") ? 32 * Number(t.slice(2)) : szs[t]; } };
  const szs = { u8: 1, bool: 1, u32: 4, u64: 8, u128: 16, i128: 16, pubkey: 32, b32: 32 };
  assert.equal(off(P.PRIV_MARKET_SCHEMA, "bookNonce", szs), P.MXE_STATE_OFFSET.market.start);
  assert.equal(off(P.PRIV_MARKET_SCHEMA, "version", szs), 8 + P.MXE_STATE_OFFSET.market.len, "market book is bytes 8..8+16+128");
  assert.equal(off(P.PRIV_ACCOUNT_SCHEMA, "nonce", szs), 8);
  assert.equal(off(P.PRIV_ACCOUNT_SCHEMA, "ctVersion", szs), 8 + P.MXE_STATE_OFFSET.account.len, "account state is bytes 8..8+16+96");
  assert.deepEqual(P.ORDER_FIELDS.map((f) => f.name), ["side", "qty", "collateral", "binding"]);
  assert.equal(P.ORDER_CT_COUNT, 4); assert.equal(P.VIEW_CT_COUNT, 4);
});

test("visibility table: secrets never labelled public; owner, basis, commitment honestly public; liq price local", () => {
  const v = (k) => P.ACCOUNT_VISIBILITY.find((x) => x.key === k).vis;
  for (const k of ["side", "size", "collateral", "free", "order"]) assert.equal(v(k), "hidden", k);
  for (const k of ["owner", "accountId", "amounts", "ops", "basis", "commitment"]) assert.equal(v(k), "public", k);
  for (const k of ["liqPrice", "pnl"]) assert.equal(v(k), "local", k);
  assert.equal(P.MARKET_VISIBILITY.find((x) => x.key === "book").vis, "hidden");
  assert.equal(P.MARKET_VISIBILITY.find((x) => x.key === "count").vis, "public");
});

test("low-anonymity threshold: program value wins, then config, then a clearly named provisional default", () => {
  assert.deepEqual(P.anonymityThreshold({ fromProgram: 12, fromConfig: 3 }), { value: 12, source: "program" });
  assert.deepEqual(P.anonymityThreshold({ fromConfig: 3 }), { value: 3, source: "config" });
  assert.deepEqual(P.anonymityThreshold({}), { value: P.DEFAULT_MIN_OPEN_POSITIONS, source: "provisional-default" });
  assert.equal(P.anonymityThreshold({ fromProgram: 0, fromConfig: -1 }).source, "provisional-default", "junk is ignored");
});

// ------------------------------------------------------------------------------------------------- payloads, tags
test("order and view payloads: Rust ranges, negative i128 as p + v, wrong-key garbage is rejected", () => {
  const o = { side: 1, qty: 12345n, collateral: 1_000_000n, binding: (1n << 128n) - 1n };
  assert.deepEqual(P.decodeOrder(P.encodeOrder(o)), o);
  assert.throws(() => P.encodeOrder({ ...o, side: 2 }).length && P.decodeOrder(P.encodeOrder({ ...o, side: 1 }).map((x, i) => (i === 0 ? 2n : x))), /side/);
  assert.throws(() => P.encodeOrder({ ...o, qty: 1n << 64n }), /qty out of u64/);
  assert.throws(() => P.encodeOrder({ ...o, binding: 1n << 128n }), /binding out of u128/);
  const v = { free: 5n * P.S, pos: -777n, collateral: 9n, salt: 42n };
  assert.equal(P.encodeView(v)[1], P.FIELD_P - 777n);
  assert.deepEqual(P.decodeView(P.encodeView(v)), v);
  assert.throws(() => P.decodeView([P.FIELD_P / 2n - 5n, 0n, 0n, 0n]), /out of range/);
});

test("binding and tags equal sha256 of the preimages in INTERFACE.md", async () => {
  const program = new PublicKey(randomBytes(32)).toBase58(), market = new PublicKey(randomBytes(32)).toBase58(), account = new PublicKey(randomBytes(32)).toBase58(), owner = new PublicKey(randomBytes(32)).toBase58();
  const le8 = (n) => Buffer.from(P.bigIntToLe(n, 8));
  const k = (s) => new PublicKey(s).toBuffer();
  const h = (...p) => P.leToBigInt(createHash("sha256").update(Buffer.concat(p)).digest().subarray(0, 16));
  assert.equal(await P.orderBinding({ programId: program, market, account, owner, seq: 7n }), h(Buffer.from("ringside/open/v1"), k(program), k(market), k(account), k(owner), le8(7n)));
  assert.equal(await P.viewNonceFor(account, 9n), h(Buffer.from("ringside/view/v1"), k(account), le8(9n)));
  assert.equal(await P.commitTagFor(account, 9n), h(Buffer.from("ringside/commit/v1"), k(account), le8(9n)));
  assert.notEqual(await P.viewNonceFor(account, 9n), await P.viewNonceFor(account, 10n));
});

// ------------------------------------------------------------------------------------------------- ciphers
test("real Arcium cipher: byte-identical to the Arcium client, MXE side reads it, a wrong key does not", () => {
  assert.equal(arcium.real, true);
  const mxe = arcium.randomKeypair(), client = arcium.randomKeypair();
  const fields = P.encodeOrder({ side: 0, qty: 99n, collateral: 5_000_000n, binding: 123n });
  const nonce = Uint8Array.from({ length: 16 }, (_, i) => i * 5 + 1);
  const sealed = arcium.encrypt(fields, client.secretKey, mxe.publicKey, nonce);
  P.checkSealed(sealed, 4);
  assert.deepEqual(sealed.ciphertexts, new RescueCipher(x25519.getSharedSecret(client.secretKey, mxe.publicKey)).encrypt(fields, nonce));
  assert.deepEqual(P.decodeOrder(arcium.decrypt(sealed, mxe.secretKey, client.publicKey)), { side: 0, qty: 99n, collateral: 5_000_000n, binding: 123n });
  assert.throws(() => P.decodeOrder(arcium.decrypt(sealed, arcium.randomKeypair().secretKey, client.publicKey)));
  assert.notDeepEqual(arcium.encrypt(fields, client.secretKey, mxe.publicKey).ciphertexts, sealed.ciphertexts, "fresh nonce, fresh ciphertext");
});

test("mock cipher: same shape, says it is not real", () => {
  const c = new P.MockCipher(); assert.equal(c.real, false);
  const a = arcium.randomKeypair();
  const fields = P.encodeOrder({ side: 1, qty: 1n, collateral: 1n, binding: 1n });
  const m = c.encrypt(fields, a.secretKey, a.publicKey), r = arcium.encrypt(fields, a.secretKey, a.publicKey);
  P.checkSealed(m, 4); assert.deepEqual(Object.keys(m).sort(), Object.keys(r).sort());
  assert.deepEqual(c.decrypt(m), fields);
});

test("one interface, swappable adapters: version, adapter name, identical HKDF derivation, same wire shape", async () => {
  const mock = new P.MockCipher();
  for (const c of [arcium, mock]) {
    assert.equal(c.version, P.CIPHER_INTERFACE_VERSION);
    for (const f of ["randomKeypair", "publicKeyFor", "deriveKey", "encrypt", "decrypt"]) assert.equal(typeof c[f], "function", `${c.adapter}.${f}`);
  }
  assert.deepEqual([arcium.adapter, mock.adapter], ["arcium-dev", "mock"]);
  const root = randomBytes(64), salt = Uint8Array.from(P.bigIntToLe(7n, 16));
  const [a, m] = [await arcium.deriveKey(root, salt, "info"), await mock.deriveKey(root, salt, "info")];
  assert.ok(bytesEq(a.secretKey, m.secretKey), "the derived secret does not depend on the adapter");
  assert.ok(bytesEq(a.secretKey, await P.hkdfSha256(root, salt, "info")));
  assert.ok(!bytesEq(a.secretKey, (await arcium.deriveKey(root, salt, "other")).secretKey));
  // cross-check against an independent HKDF implementation (node:crypto) so the derivation is pinned to the standard
  const ref = Buffer.from(hkdfSync("sha256", root, salt, "ringside/private/v1|view", 32));
  assert.equal(Buffer.from(await P.hkdfSha256(root, salt, "ringside/private/v1|view")).toString("hex"), ref.toString("hex"));
});

test("loader: devnet/localnet only; the mock loads without the real library", async () => {
  await assert.rejects(P.loadCipher("arcium", "mainnet-beta"), /devnet\/localnet only/);
  assert.throws(() => P.assertDevnetOnly("mainnet"));
  assert.equal((await P.loadCipher("mock", "localnet")).real, false);
  await assert.rejects(P.loadCipher("ringside", "devnet"), /not integrated yet/);
  const real = await P.loadCipher("arcium", "devnet");
  assert.equal(real.scheme, "arcium-rescue-x25519"); assert.equal(await P.loadCipher("arcium", "devnet"), real, "loaded once");
});

// ------------------------------------------------------------------------------------------------- keys
const ref = (w, accountId = 11n, cluster = "devnet") => ({ cluster, wallet: w.addr, market: MARKET, accountId });
const unlock = (w, r, extra = {}) => P.unlockPosition({ ref: r, site: SITE, sign: w.sign, cipher: arcium, store: extra.store ?? memStore(), vault: extra.vault, create: true, ...extra });
const vaultFor = (store) => new P.LocalKeyVault(store, P.memoryWrapKey());

test("derivation message: domain separated, names the site and position, says it is not a transaction", () => {
  const m = P.derivationMessage(ref({ addr: "WALLET" }, 5n), SITE);
  for (const s of [/NOT a transaction/, /Site: app\.ringsideperps\.com/, /Wallet: WALLET/, /Account: 5/, /Key version: 1/, /Domain: ringside\/private\/v1/, /Anyone who gets this exact signature/, /never from a link/])
    assert.match(m, s);
  assert.notEqual(m, P.derivationMessage(ref({ addr: "WALLET" }, 6n), SITE));
  assert.notEqual(P.derivationMessage(ref({ addr: "WALLET" }, 5n), SITE), P.derivationMessage(ref({ addr: "WALLET" }, 5n), "evil.example"));
  assert.match(P.probeMessage("W", "devnet", SITE), /NOT a transaction/);
  assert.notEqual(P.probeMessage("W", "devnet", SITE), P.derivationMessage(ref({ addr: "W" }), SITE), "the probe signature is not a position signature");
});

test("derivation is deterministic: same wallet and position give the same keys, on a fresh device too", async () => {
  const w = wallet();
  const k1 = await unlock(w, ref(w)), k2 = await unlock(w, ref(w));
  assert.equal(k1.source, "wallet-signature");
  assert.ok(bytesEq((await k1.view()).secretKey, (await k2.view()).secretKey));
  assert.ok(bytesEq((await k1.order(3n)).secretKey, (await k2.order(3n)).secretKey));
  const v = await k1.view();
  assert.ok(bytesEq(v.publicKey, x25519.getPublicKey(v.secretKey)));
  assert.equal(P.positionNonce(11n).length, 16);
});

test("derivation is separated: per position, per purpose, per order, per wallet, per cluster, per site", async () => {
  const w = wallet(), w2 = wallet();
  const base = await unlock(w, ref(w));
  const all = [
    await base.view(), await base.order(1n), await base.order(2n),
    await (await unlock(w, ref(w, 12n))).view(),               // another position of the same wallet
    await (await unlock(w2, ref(w2))).view(),                  // another wallet
    await (await unlock(w, ref(w, 11n, "localnet"))).view(),   // another cluster
    await (await P.unlockPosition({ ref: ref(w), site: "evil.example", sign: w.sign, cipher: arcium, store: memStore(), create: true })).view(), // another site
  ].map((k) => Buffer.from(k.secretKey).toString("hex"));
  assert.equal(new Set(all).size, all.length, "every derived key is distinct");
  assert.ok(!bytesEq((await base.view()).secretKey, (await base.order(1n)).publicKey));
});

test("the key is bound to the on-chain view key: mismatch is refused", async () => {
  const w = wallet(), other = wallet();
  const k = await unlock(w, ref(w)); const view = (await k.view()).publicKey;
  await unlock(w, ref(w), { expectViewPubkey: view });
  await assert.rejects(unlock(other, { ...ref(w) }, { expectViewPubkey: view }), /does not match/);
  await assert.rejects(unlock(w, ref(w, 12n), { expectViewPubkey: view }), /does not match/);
});

test("determinism probe: deterministic wallet is remembered; a wallet with random signatures is detected", async () => {
  const w = wallet(), store = memStore(); let n = 0;
  const counting = async (m) => { n++; return w.sign(m); };
  assert.equal(await P.walletIsDeterministic(counting, w.addr, "devnet", SITE, store), true); assert.equal(n, 2, "asks twice");
  assert.equal(await P.walletIsDeterministic(counting, w.addr, "devnet", SITE, store), true); assert.equal(n, 2, "remembered");
  const flaky = async () => new Uint8Array(randomBytes(64));
  assert.equal(await P.walletIsDeterministic(flaky, w.addr, "devnet", SITE, memStore()), false);
});

test("fallback path (non-deterministic wallet): per-position local key, stable on re-unlock, separated, encrypted at rest", async () => {
  const w = wallet(), store = memStore(), vault = vaultFor(store);
  const flaky = async () => new Uint8Array(randomBytes(64));
  const args = (r, create = true) => ({ ref: r, site: SITE, sign: flaky, cipher: arcium, store, vault, create });
  const a1 = await P.unlockPosition(args(ref(w, 1n))), a1b = await P.unlockPosition(args(ref(w, 1n))), a2 = await P.unlockPosition(args(ref(w, 2n)));
  assert.equal(a1.source, "local-vault");
  assert.ok(bytesEq((await a1.view()).secretKey, (await a1b.view()).secretKey), "same position, same key, though signatures differ every time");
  assert.ok(bytesEq((await a1.order(4n)).secretKey, (await a1b.order(4n)).secretKey));
  assert.ok(!bytesEq((await a1.view()).secretKey, (await a2.view()).secretKey), "separated between positions");
  assert.ok(!bytesEq((await a1.view()).secretKey, (await a1.order(1n)).secretKey));
  // at rest: the stored record never contains the secret, and is AES-GCM with the position id as AAD
  const id = P.positionId(ref(w, 1n)), raw = store.get(P.VAULT_PREFIX + id);
  const rec = JSON.parse(raw); assert.equal(rec.alg, "AES-256-GCM"); assert.equal(rec.iv.length, 24); assert.equal(rec.ct.length, (32 + 16) * 2);
  const secret = Buffer.from(await vault.get(id, false)).toString("hex");
  assert.ok(!raw.includes(secret), "plaintext secret is not in the stored record");
  // wrong view key is caught
  await assert.rejects(P.unlockPosition({ ...args(ref(w, 1n)), expectViewPubkey: (await a2.view()).publicKey }), /does not match/);
});

test("vault: authenticated (tamper, record swap) and refuses to invent a key for an existing position", async () => {
  const store = memStore(), vault = vaultFor(store);
  await vault.get("p1", true); await vault.get("p2", true);
  await assert.rejects(vault.get("p3", false), /no local key/);
  const k = (id) => P.VAULT_PREFIX + id;
  const rec = JSON.parse(store.get(k("p1"))); rec.ct = rec.ct.slice(0, -2) + (rec.ct.endsWith("00") ? "01" : "00");
  store.set(k("p1"), JSON.stringify(rec));
  await assert.rejects(vault.get("p1", false), /Could not decrypt/);
  store.set(k("p1"), store.get(k("p2")));   // p2's record presented as p1: AAD differs
  await assert.rejects(vault.get("p1", false), /Could not decrypt/);
  assert.equal((await vault.get("p2", false)).length, 32);
  // a different browser profile's wrap key cannot read it
  await assert.rejects(new P.LocalKeyVault(store, P.memoryWrapKey()).get("p2", false), /Could not decrypt/);
  store.set(k("p9"), "not json"); await assert.rejects(vault.get("p9", false), /corrupt/);
});

// ------------------------------------------------------------------------------------------------- maths
test("liquidation maths: boundary is exact for long and short; sizing never breaks the margin rule", () => {
  const mark = 1_500_000_000_000n, index = 2_000_000_000n, maint = 800n;
  for (const side of [1n, -1n]) for (const lev of [1n, 2n, 5n]) {
    if (side > 0n && lev === 1n) continue; // an unlevered long cannot be liquidated above mark ~0
    const collateral = 100_000_000n * P.S, qty = (100_000_000n * lev * P.S) / mark;
    const a = { collateral, pos: side * qty, basis: mark - index };
    const lm = P.liquidationMark(a, index, maint);
    assert.ok(lm !== null);
    assert.equal(P.isLiquidatable(a, lm, index, maint), true);
    assert.equal(P.isLiquidatable(a, side > 0n ? lm + 1n : lm - 1n, index, maint), false);
    if (side > 0n) assert.ok(lm < mark); else assert.ok(lm > mark);
    assert.equal(P.isLiquidatable(a, mark, index, maint), false, "healthy at entry");
  }
  assert.equal(P.liquidationMark({ collateral: 1n, pos: 0n, basis: 0n }, 0n, maint), null);
  assert.equal(P.liquidationMark({ collateral: 100_000_000n * P.S, pos: (100_000_000n * P.S) / mark, basis: mark - index }, index, maint), null, "unlevered long: no liquidation mark");
  const a = { collateral: 10n * P.S, pos: 100n, basis: 0n };
  assert.equal(P.pnlMicro(a, 1000n * P.S, 0n), 100n * 1000n - 0n, "pos*(mark-index-basis)/S");
  for (const lev of [1, 2.5, 5, 9]) {
    const q = P.sizeOrder(100_000_000n, lev, mark, 5n, 1n << 44n);
    assert.ok(q * mark <= 100_000_000n * P.S * 5n, `lev ${lev}`); assert.ok(q > 0n);
  }
  assert.equal(P.sizeOrder(100_000_000n, 3, mark, 5n, 7n), 7n, "capped by max_qty"); assert.equal(P.sizeOrder(0n, 3, mark, 5n, 7n), 0n);
});

// ------------------------------------------------------------------------------------------------- decoders, PDAs
test("account decoders are schema-driven: round trip, discriminator check once set, PDAs per INTERFACE.md seeds", () => {
  const k = () => new PublicKey(randomBytes(32)).toBase58();
  const ct = (n) => Array.from({ length: n }, (_, i) => new Array(32).fill(i + 1));
  const acct = { nonce: 77n, ct: ct(3), ctVersion: 1, owner: k(), market: k(), accountId: 42n, viewPubkey: Uint8Array.from(randomBytes(32)), viewNonce: 5n, viewCt: ct(4), commitment: Uint8Array.from(randomBytes(32)), commitSeq: 3n, basis: -9n, seq: 4n, pendingDeposit: 0n, owed: 1n, claim: 2n, claimed: true, escapePaid: false, bump: 255 };
  const data = P.encodeBySchema(acct, P.PRIV_ACCOUNT_SCHEMA);
  assert.equal(data.length, P.schemaSize(P.PRIV_ACCOUNT_SCHEMA));
  const d = P.decodePrivAccount("addr", data);
  assert.deepEqual([d.owner, d.accountId, d.basis, d.seq, d.claimed, d.ctVersion], [acct.owner, 42n, -9n, 4n, true, 1]);
  assert.deepEqual(d.ct, acct.ct); assert.deepEqual(d.viewCt, acct.viewCt);
  const mk = { bookNonce: 1n, bookCt: ct(4), version: 1, authority: k(), id: 1, mint: k(), vault: k(), maxLeverage: 5n, maxQty: 1n << 44n, maxOiQty: 99n, maintenanceBps: 800n, liqFee: 5n, partialLiq: true, mark: 1n << 60n, index: -123n, markSlot: 1n, maxMarkAgeSlots: 150n, vaultFree: 1n, owedTotal: 0n, lpCapital: -5n, feesPaid: 0n, mode: 1, busy: true, pendingKind: 4, pendingComp: k(), pendingAccount: k(), pendingSinceSlot: 9n, lastCallbackSlot: 8n, stallSlots: 150n, escapeAfterSlots: 1n, escapeWindowSlots: 2n, escapeStartSlot: 0n, escapeMark: 0n, escapeIndex: 0n, totalClaims: 0n, vaultAtEscapeClose: 0n, bookReady: true, nAccounts: 5n, nOpen: 3n, opsDone: 6n, liquidations: 0n, bump: 254 };
  const m = P.decodePrivMarket("m", P.encodeBySchema(mk, P.PRIV_MARKET_SCHEMA));
  assert.deepEqual([m.index, m.lpCapital, m.mode, P.marketMode(m), m.busy, m.nOpen, m.maintenanceBps], [-123n, -5n, 1, "reduce-only", true, 3n, 800n]);
  assert.throws(() => P.decodePrivAccount("a", data.slice(0, 100)), /too short/);
  P.DISCRIMINATORS.account = [1, 2, 3, 4, 5, 6, 7, 8];
  try { assert.throws(() => P.decodePrivAccount("a", data), /not a PrivAccount/); } finally { P.DISCRIMINATORS.account = null; }
  const owner = new PublicKey(randomBytes(32));
  assert.equal(P.accountPda(MARKET, owner, 42n).toBase58(), PublicKey.findProgramAddressSync([Buffer.from("pacct"), new PublicKey(MARKET).toBuffer(), owner.toBuffer(), Buffer.from(P.bigIntToLe(42n, 8))], new PublicKey(P.PROVISIONAL_PROGRAM_ID))[0].toBase58());
  assert.equal(P.marketPda(1).toBase58(), PublicKey.findProgramAddressSync([Buffer.from("pmarket"), Buffer.from([1, 0, 0, 0])], new PublicKey(P.PROVISIONAL_PROGRAM_ID))[0].toBase58());
});

// ------------------------------------------------------------------------------------------------- stub program and reveal-to-owner
async function setup(cipher = arcium) {
  const mxe = cipher.randomKeypair();
  const stub = new P.StubPrivateMarketClient({ cipher, mxe, callbackMs: 0 });
  const w = wallet(), store = memStore(), vault = vaultFor(store);
  const ctx = { stub, w, store, vault, mxePub: mxe.publicKey, cipher };
  ctx.keys = async (accountId) => P.unlockPosition({ ref: { cluster: "localnet", wallet: w.addr, market: (await stub.market(1)).address, accountId }, site: SITE, sign: w.sign, cipher, store, vault, create: true });
  ctx.openAccount = async (accountId, amountMicro = 500_000_000n) => { const k = await ctx.keys(accountId); await stub.openAccount({ owner: w.addr, marketId: 1, accountId, viewPubkey: (await k.view()).publicKey, amountMicro }); return k; };
  ctx.order = async (k, accountId, { side = 0, collateral = 100_000_000n, lev = 3, binding } = {}) => {
    const m = await stub.market(1), acct = (await stub.accountsOf(w.addr)).find((a) => a.accountId === accountId);
    const qty = P.sizeOrder(collateral, lev, m.mark, m.maxLeverage, m.maxQty);
    const kp = await k.order(acct.seq);
    const b = binding ?? await P.orderBinding({ programId: stub.programId, market: m.address, account: acct.address, owner: w.addr, seq: acct.seq });
    const s = cipher.encrypt(P.encodeOrder({ side, qty, collateral, binding: b }), kp.secretKey, ctx.mxePub);
    return { qty, args: { owner: w.addr, marketId: 1, accountId, clientPubkey: kp.publicKey, clientNonce: s.nonceU128, orderCt: s.ciphertexts } };
  };
  return ctx;
}
const lastOk = async (c, kind) => (await c.stub.opResults(c.w.addr)).filter((r) => r.kind === kind).at(-1)?.ok;

test("stub program: open account, open position with the program's binding; only ok is public, hidden state stays opaque", async () => {
  const c = await setup(); const k = await c.openAccount(1n);
  assert.equal(await lastOk(c, "open_account"), true);
  const { args } = await c.order(k, 1n); await c.stub.openPosition(args);
  assert.equal(await lastOk(c, "open"), true);
  const [a] = await c.stub.accountsOf(c.w.addr), m = await c.stub.market(1);
  assert.equal(a.basis, m.mark - m.index, "the program sets basis = mark - index, the client never supplies it");
  assert.equal(m.nOpen, 4n); assert.equal(m.busy, false);
  assert.equal(a.ct.length, 3); assert.ok(a.ct.every((x) => x.length === 32));
  assert.ok(!JSON.stringify(a, (_, v) => (typeof v === "bigint" ? String(v) : v)).includes('"side"'), "no side/size field on the public account");
});

test("stub program: wrong binding, replayed nonce, over-leverage, insufficient free balance, and a concurrent op are all refused", async () => {
  const c = await setup(); const k = await c.openAccount(1n, 150_000_000n);
  await c.stub.openPosition((await c.order(k, 1n, { binding: 5n })).args);
  assert.equal(await lastOk(c, "open"), false, "bad binding -> ok=false");
  const good = await c.order(k, 1n, { collateral: 200_000_000n });
  await c.stub.openPosition(good.args);
  assert.equal(await lastOk(c, "open"), false, "collateral above free balance -> ok=false");
  const replay = await c.order(k, 1n); await c.stub.openPosition(replay.args);
  assert.equal(await lastOk(c, "open"), true);
  await assert.rejects(c.stub.openPosition(replay.args), /already used/);
  // over leverage: hand-built oversized qty
  const c2 = await setup(); const k2 = await c2.openAccount(2n); const m = await c2.stub.market(1);
  const o = await c2.order(k2, 2n); const acct = (await c2.stub.accountsOf(c2.w.addr))[0];
  const kp = await k2.order(acct.seq + 0n);
  const big = c2.cipher.encrypt(P.encodeOrder({ side: 0, qty: P.sizeOrder(100_000_000n, 5, m.mark, 5n, 1n << 44n) * 2n, collateral: 100_000_000n, binding: await P.orderBinding({ programId: c2.stub.programId, market: m.address, account: acct.address, owner: c2.w.addr, seq: acct.seq }) }), kp.secretKey, c2.mxePub);
  await c2.stub.openPosition({ ...o.args, clientPubkey: kp.publicKey, clientNonce: big.nonceU128, orderCt: big.ciphertexts });
  assert.equal(await lastOk(c2, "open"), false, "over max leverage -> ok=false");
  // concurrency: one MPC op in flight per market
  const slow = new P.StubPrivateMarketClient({ cipher: arcium, mxe: arcium.randomKeypair(), callbackMs: 50 });
  const ek = arcium.randomKeypair();
  const A = new PublicKey(randomBytes(32)).toBase58();
  await slow.openAccount({ owner: A, marketId: 1, accountId: 1n, viewPubkey: ek.publicKey, amountMicro: 1n });
  await assert.rejects(slow.openAccount({ owner: A, marketId: 1, accountId: 2n, viewPubkey: ek.publicKey, amountMicro: 1n }), /in flight/);
  assert.equal((await slow.market(1)).busy, true);
});

test("reveal-to-owner: nothing readable before reveal; after reveal only the owner's per-position key decrypts it; staleness is detectable", async () => {
  const c = await setup(); const k = await c.openAccount(1n);
  const { args, qty } = await c.order(k, 1n, { side: 1, collateral: 80_000_000n, lev: 2 }); await c.stub.openPosition(args);
  let [a] = await c.stub.accountsOf(c.w.addr);
  assert.equal(a.viewNonce, 0n, "no reveal yet: the view slot is empty");
  assert.notEqual(a.viewNonce, await P.viewNonceFor(a.address, a.seq));
  await c.stub.requestReveal({ owner: c.w.addr, marketId: 1, accountId: 1n });
  assert.equal(await lastOk(c, "reveal"), true);
  [a] = await c.stub.accountsOf(c.w.addr);
  assert.equal(a.viewNonce, await P.viewNonceFor(a.address, a.seq), "revealed copy is current");
  const view = P.decodeView(arcium.decrypt({ ciphertexts: a.viewCt, nonce: P.nonceBytes(a.viewNonce) }, (await k.view()).secretKey, c.mxePub));
  assert.equal(view.pos, -qty, "short, size in lots"); assert.equal(view.collateral, 80_000_000n * P.S); assert.equal(view.free, 420_000_000n * P.S);
  // someone else (another wallet's key for the same account id, or the same wallet's key for another position) learns nothing
  const w2 = wallet();
  const other = await P.unlockPosition({ ref: { cluster: "localnet", wallet: w2.addr, market: a.market, accountId: 1n }, site: SITE, sign: w2.sign, cipher: arcium, store: memStore(), create: true });
  const otherView = (await other.view()).secretKey, siblingView = (await (await c.keys(2n)).view()).secretKey;
  assert.throws(() => P.decodeView(arcium.decrypt({ ciphertexts: a.viewCt, nonce: P.nonceBytes(a.viewNonce) }, otherView, c.mxePub)));
  assert.throws(() => P.decodeView(arcium.decrypt({ ciphertexts: a.viewCt, nonce: P.nonceBytes(a.viewNonce) }, siblingView, c.mxePub)));
  // a later op makes the revealed copy stale
  await c.stub.requestReveal({ owner: c.w.addr, marketId: 1, accountId: 1n });
  const [b] = await c.stub.accountsOf(c.w.addr); assert.ok(b.seq > a.seq);
  assert.equal(b.viewNonce, await P.viewNonceFor(b.address, b.seq));
  await assert.rejects(c.stub.requestReveal({ owner: c.w.addr, marketId: 1, accountId: 99n }), /No such/);
});

test("stub: owners only see their own accounts; works with the mock cipher too", async () => {
  const c = await setup(new P.MockCipher()); await c.openAccount(1n);
  assert.equal((await c.stub.accountsOf(c.w.addr)).length, 1);
  assert.equal((await c.stub.accountsOf("someone-else")).length, 0);
  assert.equal((await c.stub.opResults("someone-else")).length, 0);
});
