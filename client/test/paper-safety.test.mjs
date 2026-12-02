// Token safety (docs/token-safety.md): the mint decoder (authorities, Token-2022 extensions), the refusal of unsafe tokens at admission and in search, the periodic
// re-check that delists a listed pool whose token turns dangerous (positions voided), holder concentration, and the GeckoTerminal trading checks (honeypot / wash
// signatures, impersonators). Fixtures are hand-built mint accounts and GeckoTerminal entries. No network.
// Run: npx tsc --outDir dist && node --test test/paper-safety.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { SAFETY_RULES, decodeMintSafety, mintProblem, holderProblem, scanHolders, LISTING_RULES, listingProblem, pickPools, parseGeckoPools, PoolReject } from "../dist/paper/external.js";
import { impersonates, KNOWN_TOKENS, readTx24 } from "../dist/paper/poolpick.js";
import { TOKEN_2022, SYSTEM_PROGRAM, EXT } from "../dist/paper/tokensafety.js";
import { world, key, raw, SOL, statusOf, paperWorld, tokenAcct, gecko } from "./external-harness.mjs";

const MIN = 60_000;
const FLOOR = 300n * SOL;
const rules = (o = {}) => ({ ...SAFETY_RULES, ...o });

// ---- fixtures: mint accounts ----
/** A classic SPL mint (82 bytes): `mintAuth` / `freeze` are pubkeys or null. */
function splMint({ decimals = 6, supply = 1_000_000_000_000n, mintAuth = null, freeze = null } = {}) {
  const d = Buffer.alloc(82);
  if (mintAuth) { d.writeUInt32LE(1, 0); raw(mintAuth).copy(d, 4); }
  d.writeBigUInt64LE(supply, 36); d[44] = decimals; d[45] = 1;
  if (freeze) { d.writeUInt32LE(1, 46); raw(freeze).copy(d, 50); }
  return d;
}
/** A Token-2022 mint: the 82-byte base, zero padding to 165, account type 1, then TLV extensions `[type, Buffer]`. */
function mint2022(base, exts = []) {
  const b = splMint(base), tlv = Buffer.concat(exts.map(([t, data]) => { const h = Buffer.alloc(4); h.writeUInt16LE(t, 0); h.writeUInt16LE(data.length, 2); return Buffer.concat([h, data]); }));
  const d = Buffer.alloc(166 + tlv.length); b.copy(d, 0); d[165] = 1; tlv.copy(d, 166);
  return d;
}
const keyBuf = (k) => (k ? raw(k) : Buffer.alloc(32));
const feeExt = ({ olderBps = 0, newerBps = 0 } = {}) => { const d = Buffer.alloc(108); d.writeUInt16LE(olderBps, 88); d.writeUInt16LE(newerBps, 106); return [EXT.TransferFeeConfig, d]; };
const hookExt = (program) => [EXT.TransferHook, Buffer.concat([keyBuf(null), keyBuf(program)])];
const delegateExt = (k) => [EXT.PermanentDelegate, keyBuf(k)];
const frozenExt = (state) => [EXT.DefaultAccountState, Buffer.from([state])];
const pausableExt = () => [EXT.Pausable, Buffer.concat([keyBuf(key()), Buffer.from([0])])];
const SPL = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

// ---- the decoder and the verdicts ----
test("mintProblem: a clean mint passes; a freeze authority, a mint authority and each dangerous Token-2022 extension is refused with its own reason", () => {
  const clean = decodeMintSafety(splMint(), SPL);
  assert.deepEqual([clean.program, clean.mintAuthority, clean.freezeAuthority, clean.supply, clean.transferFeeBps], ["spl-token", null, null, 1_000_000_000_000n, 0]);
  assert.equal(mintProblem(clean, SAFETY_RULES), null);
  const a = key();
  const freeze = decodeMintSafety(splMint({ freeze: a }), SPL); assert.equal(freeze.freezeAuthority, a); assert.match(mintProblem(freeze, SAFETY_RULES), /^freeze authority is set: .* cannot sell/);
  const mintAuth = decodeMintSafety(splMint({ mintAuth: a }), SPL); assert.equal(mintAuth.mintAuthority, a); assert.match(mintProblem(mintAuth, SAFETY_RULES), /^mint authority is set: .* unlimited new supply/);
  const t22 = (exts, base) => decodeMintSafety(mint2022(base, exts), TOKEN_2022);
  assert.equal(mintProblem(t22([]), SAFETY_RULES), null, "Token-2022 without extensions is fine");
  assert.equal(mintProblem(t22([[18, Buffer.alloc(64)]]), SAFETY_RULES), null, "metadata pointer: harmless");
  const pd = t22([delegateExt(a)]); assert.equal(pd.permanentDelegate, a); assert.match(mintProblem(pd, SAFETY_RULES), /permanent delegate/);
  assert.equal(mintProblem(t22([delegateExt(null)]), SAFETY_RULES), null, "a zero delegate means none");
  const hook = t22([hookExt(a)]); assert.equal(hook.transferHookProgram, a); assert.match(mintProblem(hook, SAFETY_RULES), /transfer hook/);
  assert.equal(mintProblem(t22([hookExt(null)]), SAFETY_RULES), null, "a hook with no program is disabled");
  assert.match(mintProblem(t22([[EXT.NonTransferable, Buffer.alloc(0)]]), SAFETY_RULES), /non-transferable/);
  assert.match(mintProblem(t22([frozenExt(2)]), SAFETY_RULES), /default-frozen/); assert.equal(mintProblem(t22([frozenExt(1)]), SAFETY_RULES), null, "default state initialised is fine");
  assert.match(mintProblem(t22([pausableExt()]), SAFETY_RULES), /pausable/);
  // authorities are read from a Token-2022 base too, and a clean mix of benign extensions still passes
  assert.match(mintProblem(t22([], { freeze: a }), SAFETY_RULES), /freeze authority/);
  assert.equal(mintProblem(t22([[18, Buffer.alloc(64)], feeExt({ olderBps: 50, newerBps: 50 }), [3, keyBuf(null)]]), SAFETY_RULES), null);
});
test("transfer fee: the larger of the fee in force and the scheduled one counts; over the limit (default 1%) is a sell tax; 0 switches it off", () => {
  const f = (o, n) => decodeMintSafety(mint2022({}, [feeExt({ olderBps: o, newerBps: n })]), TOKEN_2022);
  assert.equal(f(100, 100).transferFeeBps, 100); assert.equal(mintProblem(f(100, 100), SAFETY_RULES), null, "exactly the limit is allowed");
  assert.match(mintProblem(f(101, 0), SAFETY_RULES), /transfer fee of 1\.01% \(max 1\.00%\)/);
  assert.equal(f(0, 5_000).transferFeeBps, 5_000); assert.match(mintProblem(f(0, 5_000), SAFETY_RULES), /50\.00%/, "a scheduled hike is caught before it takes effect");
  assert.equal(mintProblem(f(0, 5_000), rules({ maxTransferFeeBps: 0 })), null);
  assert.equal(mintProblem(f(300, 300), rules({ maxTransferFeeBps: 300 })), null);
});
test("every safety check can be switched off with 0 and the others keep working", () => {
  const a = key(), m = (o, e) => decodeMintSafety(e ? mint2022(o, e) : splMint(o), e ? TOKEN_2022 : SPL);
  assert.equal(mintProblem(m({ freeze: a }), rules({ blockFreeze: 0 })), null);
  assert.equal(mintProblem(m({ mintAuth: a }), rules({ blockMintAuthority: 0 })), null);
  assert.match(mintProblem(m({ mintAuth: a, freeze: a }), rules({ blockFreeze: 0 })), /mint authority/);
  for (const e of [delegateExt(a), hookExt(a), [EXT.NonTransferable, Buffer.alloc(0)], frozenExt(2), pausableExt()]) assert.equal(mintProblem(m({}, [e]), rules({ blockDangerousExtensions: 0 })), null);
});
test("a malformed Token-2022 mint (truncated extension, bad header, bad option tag) cannot be decoded", () => {
  const good = mint2022({}, [feeExt()]);
  assert.throws(() => decodeMintSafety(good.subarray(0, good.length - 10), TOKEN_2022), /truncated/);
  const noHeader = Buffer.from(good); noHeader[165] = 2; assert.throws(() => decodeMintSafety(noHeader, TOKEN_2022), /extension header/);
  const badTag = Buffer.from(splMint()); badTag.writeUInt32LE(7, 0); assert.throws(() => decodeMintSafety(badTag, SPL), /option/);
  assert.throws(() => decodeMintSafety(Buffer.alloc(40), SPL), /not initialised/);
  assert.throws(() => decodeMintSafety(splMint().subarray(0, 82).fill(0, 45, 46), SPL), /not initialised/);
});

// ---- holder concentration ----
test("scanHolders / holderProblem: pool vaults, programs and burn addresses are not holders; one wallet over 30% or ten over 80% is refused", () => {
  const w = (n) => `w${n}`, isWallet = (o) => o.startsWith("w");
  const acct = (n, amount, owner = w(n)) => ({ address: `a${n}`, amount, owner });
  const supply = 1_000n;
  const spread = [acct(1, 100n), acct(2, 90n), acct(3, 80n), acct(4, 70n), acct(5, 60n)];
  assert.deepEqual(scanHolders(spread, supply, isWallet, new Set()), { topPct: 10, top10Pct: 40, wallets: 5 });
  assert.equal(holderProblem(scanHolders(spread, supply, isWallet, new Set()), SAFETY_RULES), null);
  // a pool vault (owner is a PDA, not a wallet), the pool's own base vault (excluded by address) and the incinerator are skipped
  const withPool = [acct(9, 600n, "pda"), acct(8, 200n), acct(7, 100n, "1nc1nerator11111111111111111111111111111111"), ...spread];
  const s = scanHolders(withPool, supply, (o) => isWallet(o), new Set(["a8"]));
  assert.deepEqual(s, { topPct: 10, top10Pct: 40, wallets: 5 });
  const one = scanHolders([acct(1, 350n), acct(2, 10n)], supply, isWallet, new Set()); assert.match(holderProblem(one, SAFETY_RULES), /^one wallet holds 35\.0% of the supply \(max 30%\)/);
  const ten = scanHolders(Array.from({ length: 10 }, (_, i) => acct(i, 85n)), supply, isWallet, new Set()); assert.match(holderProblem(ten, SAFETY_RULES), /^the top 10 wallets hold 85\.0%/);
  assert.equal(holderProblem(one, rules({ maxTopHolderPct: 0 })), null); assert.equal(holderProblem(ten, rules({ maxTop10Pct: 0 })), null);
  assert.equal(scanHolders(spread, 0n, isWallet, new Set()), null, "no supply, nothing to judge");
});

// ---- admission on chain: a pool whose token is unsafe is never listed ----
const mk = (w, o = {}) => w.source({ minLiqLamports: FLOOR, ...o });
async function minutes(w, src, n, p, sol = 500n * SOL) { for (let i = 0; i < n; i++) { w.setReserves(p, sol, 10n ** 12n + BigInt(w.now % 997)); w.now += MIN; w.slot += 150n; await src.tick(); } }
const setMint = (w, p, data, owner = SPL) => w.set(p.mint, data, owner);

test("admission: a freeze authority, a mint authority or a dangerous Token-2022 extension keeps a pool from ever being listed; a clean one is listed", async () => {
  const w = world(), src = mk(w), a = key();
  const clean = w.pump(500n * SOL, 10n ** 12n), freeze = w.pump(500n * SOL, 10n ** 12n), minty = w.pump(500n * SOL, 10n ** 12n), hook = w.pump(500n * SOL, 10n ** 12n), tax = w.pump(500n * SOL, 10n ** 12n);
  setMint(w, clean, splMint()); setMint(w, freeze, splMint({ freeze: a })); setMint(w, minty, splMint({ mintAuth: a }));
  setMint(w, hook, mint2022({}, [hookExt(a)]), TOKEN_2022); setMint(w, tax, mint2022({}, [feeExt({ olderBps: 0, newerBps: 900 })]), TOKEN_2022);
  const bad = [freeze, minty, hook, tax];
  src.addPools([clean, ...bad].map((p) => ({ pool: p.pool, symbol: "T" + p.pool.slice(0, 3) })), true); // configured: they are kept (not dropped) but stay unavailable
  for (let i = 0; i < 7; i++) { w.now += MIN; w.slot += 150n; await src.tick(); }
  assert.deepEqual(src.discoverQuotes().map((q) => q.external.pool), [clean.pool]);
  for (const p of bad) { assert.equal(statusOf(src, p.pool).state, "unavailable"); assert.equal(statusOf(src, p.pool).reason, "unsafe_token"); }
  // search path: inspect refuses with the reason in the message
  for (const [p, re] of [[freeze, /freeze authority/], [minty, /mint authority/], [hook, /transfer hook/], [tax, /transfer fee of 9\.00%/]]) await assert.rejects(() => src.inspect(p.pool), (e) => e instanceof PoolReject && e.code === "unsafe_token" && re.test(e.message));
  assert.equal((await src.inspect(clean.pool)).baseMint, clean.mint);
  // a discovered (not configured) pool that is unsafe is dropped for good, freeing its slot
  const d = w.pump(500n * SOL, 10n ** 12n); setMint(w, d, splMint({ freeze: a }));
  const src2 = mk(w); src2.addPools([{ pool: d.pool, symbol: "DISC" }]);
  await src2.tick(); assert.equal(src2.poolCount(), 0); assert.equal(src2.addPools([{ pool: d.pool, symbol: "DISC" }]), 0, "not re-added by a later discovery");
  // and the switches: with freeze/mint checks off the same pool is admitted
  const off = mk(w, { safety: { blockFreeze: 0, blockMintAuthority: 0 } }); off.addPools([{ pool: freeze.pool }, { pool: minty.pool }], true);
  await w.run(off, 2); assert.equal(statusOf(off, freeze.pool).reason, null); assert.equal(statusOf(off, minty.pool).reason, null);
});
test("a mint account that cannot be decoded is refused (fail-closed)", async () => {
  const w = world(), src = mk(w), p = w.pump(500n * SOL, 10n ** 12n);
  const m = Buffer.from(mint2022({}, [feeExt()])); setMint(w, p, m.subarray(0, m.length - 5), TOKEN_2022);
  await assert.rejects(() => src.inspect(p.pool), (e) => e instanceof PoolReject && e.code === "unsafe_token" && /cannot be decoded/.test(e.message));
});

// ---- the periodic re-check ----
test("re-check: a listed pool whose token turns dangerous (freeze authority re-enabled) is delisted after TWO unsafe reads in a row; one odd read never delists; RPC errors change nothing", async () => {
  const w = world(), src = mk(w, { safety: { recheckMs: 10 * MIN }, delist: { inactiveMs: 1e12 } }), p = w.pump(500n * SOL, 10n ** 12n);
  src.addOnDemand({ pool: p.pool, symbol: "JELLY" });
  await minutes(w, src, 6, p);
  assert.equal(src.discoverQuotes().length, 1);
  // a single bad read, then clean again: nothing
  setMint(w, p, splMint({ freeze: key() })); await minutes(w, src, 10, p);
  assert.deepEqual(src.takeDelisted(), []); assert.equal(src.poolCount(), 1);
  setMint(w, p, splMint()); await minutes(w, src, 10, p);
  setMint(w, p, splMint({ freeze: key() })); await minutes(w, src, 10, p);
  assert.deepEqual(src.takeDelisted(), [], "the earlier clean read reset the count: this is the first unsafe read again");
  // the RPC is down for a re-check: no change, no reset
  w.fail = true; await minutes(w, src, 10, p); w.fail = false;
  assert.deepEqual(src.takeDelisted(), []);
  await minutes(w, src, 10, p); // the second unsafe read in a row
  const [n, ...rest] = src.takeDelisted();
  assert.equal(rest.length, 0); assert.equal(n.reason, "unsafe"); assert.match(n.detail, /freeze authority is set/); assert.equal(n.mint, p.mint); assert.equal(n.pool, p.pool);
  assert.equal(src.poolCount(), 0, "delisted"); assert.equal(src.isBlocked(p.pool), true); assert.equal(src.discoverQuotes().length, 0);
});
test("re-check off (0): a token that turns dangerous is not looked at again", async () => {
  const w = world(), src = mk(w, { safety: { recheckMs: 0 } }), p = w.pump(500n * SOL, 10n ** 12n);
  src.addOnDemand({ pool: p.pool, symbol: "X" }); await minutes(w, src, 6, p);
  setMint(w, p, splMint({ freeze: key() })); await minutes(w, src, 60, p);
  assert.deepEqual(src.takeDelisted(), []); assert.equal(src.poolCount(), 1);
});
test("service: a token that turns unsafe is delisted and every open position is VOIDED (zero PnL, margin and fees back), 'token unsafe' in the log", async () => {
  const T = await paperWorld({ pools: [(w) => w.pump(2_000n * SOL, 10n ** 12n)], extOpts: { minLiqLamports: FLOOR, safety: { recheckMs: 5 * MIN } } });
  const p = T.made[0], mint = p.mint;
  try {
    await T.crank(62);
    const cash0 = (await T.call("GET", "/paper/account", { token: T.token })).json.cash;
    const o = (body) => T.call("POST", "/paper/orders", { token: T.token, body: { mint, side: "long", action: "open", collateral: "100", size: "200", acceptablePriceQ64: "999999999999999999999999999", ...body } });
    assert.equal((await o({})).json.status, "filled"); assert.equal((await o({ side: "short", acceptablePriceQ64: "1" })).json.status, "filled");
    assert.equal((await T.call("POST", "/paper/orders", { token: T.token, body: { mint, type: "limit", side: "long", action: "open", collateral: "50", size: "100", limitPriceQ64: "1" } })).status, 200);
    T.w.set(mint, splMint({ freeze: key() })); // the creator re-enables the freeze authority
    await T.crank(14, MIN);
    const after = (await T.call("GET", "/paper/account", { token: T.token })).json;
    assert.equal(after.positions.length, 0); assert.equal(after.cash, cash0, "margin, fees and the resting order's collateral all came back");
    const voids = (await T.call("GET", "/paper/trades?limit=10", { token: T.token })).json.trades.filter((t) => t.kind === "void");
    assert.equal(voids.length, 2);
    for (const t of voids) { assert.equal(Number(t.pnl), 0); assert.equal(Number(t.payout), 100); assert.equal(t.voidReason, "token unsafe"); assert.match(t.note, /^Voided: token unsafe\./); }
    const rec = T.pstore.getDelisted(mint); assert.equal(rec.reason, "unsafe"); assert.match(rec.detail, /freeze authority/);
    const d = (await T.call("GET", "/paper/delisted", { token: T.token })).json; assert.equal(d.markets[0].reasonText, "token unsafe"); assert.equal(d.mine.length, 2);
    const r = await T.call("POST", "/paper/orders", { token: T.token, body: { mint, side: "long", action: "open", collateral: "10", size: "20", acceptablePriceQ64: "999999999999999999999999999" } });
    assert.equal(r.status, 409); assert.equal(r.json.error.code, "market_delisted");
  } finally { T.close(); }
});

// ---- holder concentration, on chain ----
/** A token account of `mint` holding `amount`, owned by `owner` (offset 32). */
const held = (mint, owner, amount) => { const d = tokenAcct(mint, amount); raw(owner).copy(d, 32); return d; };
/** Registers the holders of `p`'s token: [pct of supply, kind]: "wallet" (system-owned owner), "pda" (owner is not a system account). Supply is 1e12. */
function holders(w, p, list) {
  setMint(w, p, splMint({ supply: 1_000_000_000_000n }));
  w.largest.set(p.mint, list.map(([pct, kind]) => {
    const addr = key(), owner = key(), amount = BigInt(pct) * 10_000_000_000n;
    w.set(addr, held(p.mint, owner, amount));
    if (kind === "wallet") w.set(owner, Buffer.alloc(0), SYSTEM_PROGRAM);
    return { address: addr, amount };
  }));
}
test("holders: a token where one wallet holds over 30% (or ten hold over 80%) is refused in search and never listed when discovered; vaults, PDAs and fail-open cases pass", async () => {
  const w = world(), src = mk(w);
  const whale = w.pump(500n * SOL, 10n ** 12n), spread = w.pump(500n * SOL, 10n ** 12n), pda = w.pump(500n * SOL, 10n ** 12n), top10 = w.pump(500n * SOL, 10n ** 12n), unknown = w.pump(500n * SOL, 10n ** 12n);
  holders(w, whale, [[45, "wallet"], [5, "wallet"]]);
  holders(w, spread, [[9, "wallet"], [8, "wallet"], [7, "wallet"], [6, "wallet"]]);
  holders(w, pda, [[70, "pda"], [8, "wallet"], [5, "wallet"]]); // the bulk sits in a program's account (the pool, a curve): not a holder
  holders(w, top10, Array.from({ length: 10 }, () => [9, "wallet"])); // ten wallets with 9% each: 90%
  await assert.rejects(() => src.inspect(whale.pool), (e) => e instanceof PoolReject && e.code === "concentrated_holders" && /one wallet holds 45\.0%/.test(e.message));
  await assert.rejects(() => src.inspect(top10.pool), (e) => e instanceof PoolReject && e.code === "concentrated_holders" && /top 10 wallets hold 90\.0%/.test(e.message));
  assert.ok(await src.inspect(spread.pool)); assert.ok(await src.inspect(pda.pool)); assert.ok(await src.inspect(unknown.pool), "no data = fail open");
  w.fail = true; assert.ok(await mk(w).inspect(spread.pool).catch(() => "rpc"), "an RPC failure is not a refusal for holders"); w.fail = false;
  // discovered pools: listed only after the scan; the whale is dropped for good, the others are listed
  const disc = mk(w); disc.addPools([whale, spread, pda].map((p) => ({ pool: p.pool, symbol: "D" + p.pool.slice(0, 3) })));
  for (let i = 0; i < 8; i++) { await minutes(w, disc, 1, whale); w.setReserves(spread, 500n * SOL, 10n ** 12n + BigInt(i)); w.setReserves(pda, 500n * SOL, 10n ** 12n + BigInt(i)); }
  assert.deepEqual(disc.discoverQuotes().map((q) => q.external.pool).sort(), [pda.pool, spread.pool].sort());
  assert.equal(disc.poolCount(), 2);
  // switches
  assert.ok(await mk(w, { safety: { maxTopHolderPct: 0, maxTop10Pct: 0 } }).inspect(whale.pool), "off");
  assert.ok(await mk(w, { safety: { maxTopHolderPct: 50 } }).inspect(whale.pool), "a looser limit");
});

// ---- GeckoTerminal trading checks ----
const tx = (buys, sells, buyers, sellers, traders = Math.max(buyers, sellers)) => ({ buys, sells, buyers, sellers, traders });
const NOW = 1_800_000_000_000;
test("listingProblem: the Jellykit signature (2017 wallets bought, 11 sold) is a honeypot signature; healthy flow, thin samples and missing data pass", () => {
  const r = LISTING_RULES;
  assert.match(listingProblem({ tx24: tx(27618, 13297, 2017, 11, 2017) }, r, NOW), /^honeypot_signature: 2017 wallets bought but only 11 sold \(under 5%\)/);
  assert.equal(listingProblem({ tx24: tx(5000, 4000, 800, 450, 900) }, r, NOW), null, "an ordinary busy token");
  assert.equal(listingProblem({ tx24: tx(40, 1, 38, 1) }, r, NOW), null, "fewer than 100 trades proves nothing");
  assert.equal(listingProblem({}, r, NOW), null, "no figures, no verdict");
  assert.match(listingProblem({ tx24: tx(900, 60, 400, 300, 450) }, r, NOW), /^one_sided_flow: 900 buys against 60 sells \(max 10x\)/);
  assert.match(listingProblem({ tx24: tx(400, 0, 10, 0, 10) }, r, NOW), /^one_sided_flow/, "no sells at all is infinite");
  assert.match(listingProblem({ tx24: tx(3000, 2900, 18, 17, 18) }, r, NOW), /^few_traders: only 18 wallets made 5900 trades/);
  assert.match(listingProblem({ tx24: tx(6000, 5500, 300, 250, 120) }, r, NOW), /^wash_trading: 96 trades per wallet \(max 50\)/);
  assert.equal(listingProblem({ tx24: tx(5000, 4000, 800, 450) }, { ...r, activityMinTrades: 0 }, NOW), null);
  assert.equal(listingProblem({ tx24: tx(27618, 13297, 2017, 11, 2017) }, { ...r, minSellerPct: 0 }, NOW), null);
  assert.equal(listingProblem({ tx24: tx(900, 60, 400, 300, 450) }, { ...r, maxBuySellRatio: 0 }, NOW), null);
  assert.equal(listingProblem({ tx24: tx(3000, 2900, 18, 17, 18) }, { ...r, minTraders: 0, maxTradesPerTrader: 0 }, NOW), null, "(a few wallets with that many trades also trips the wash check)");
  assert.equal(listingProblem({ tx24: tx(6000, 5500, 300, 250, 120) }, { ...r, maxTradesPerTrader: 0 }, NOW), null);
});
test("readTx24 reads GeckoTerminal's transactions.h24 (numbers or numeric strings) and ignores anything else", () => {
  assert.deepEqual(readTx24({ transactions: { h24: { buys: 27618, sells: "13297", buyers: 2017, sellers: 11, unique_traders: 2017 } } }), { buys: 27618, sells: 13297, buyers: 2017, sellers: 11, traders: 2017 });
  assert.deepEqual(readTx24({ transactions: { h24: { buys: 1, sells: 2, buyers: 1, sellers: 1 } } }), { buys: 1, sells: 2, buyers: 1, sellers: 1, traders: 0 });
  for (const bad of [{}, { transactions: {} }, { transactions: { h24: { buys: "x", sells: 1, buyers: 1, sellers: 1 } } }, { transactions: { h24: { buys: -1, sells: 1, buyers: 1, sellers: 1 } } }, { transactions: { h24: null } }]) assert.equal(readTx24(bad), undefined);
});
test("impersonators: a token reusing the ticker or name of a well-known one under another mint is refused; the real mint, unrelated names and the switch off pass", () => {
  const bonk = KNOWN_TOKENS.find((k) => k.ids.includes("bonk")).mint;
  assert.equal(impersonates(key(), "BONK", "Bonk"), "BONK"); assert.equal(impersonates(key(), "$WIF", "x"), "WIF"); assert.equal(impersonates(key(), "x", "dogwifhat"), "WIF"); assert.equal(impersonates(key(), "U.S.D.C", ""), "USDC"); assert.equal(impersonates(key(), "Official Trump", ""), "TRUMP");
  assert.equal(impersonates(bonk, "BONK", "Bonk"), null, "the real one"); assert.equal(impersonates(key(), "BONKER", "Bonk Inu"), null); assert.equal(impersonates(key(), "JELLY", "Jellykit"), null);
  assert.match(listingProblem({ mint: key(), symbol: "WIF", name: "WIF" }, LISTING_RULES, NOW), /^impersonator: reuses the name of WIF under a different mint/);
  assert.equal(listingProblem({ mint: key(), symbol: "WIF", name: "WIF" }, { ...LISTING_RULES, blockImpersonators: 0 }, NOW), null);
  assert.equal(listingProblem({ mint: bonk, symbol: "BONK", name: "Bonk" }, LISTING_RULES, NOW), null);
});
test("discovery: pickPools drops honeypot-signature pools and impersonators and keeps the rest; parseGeckoPools carries the trade counts", () => {
  const row = (sym, mint, o = {}) => ({ pool: key(), mint, symbol: sym, name: sym, volume24hUsd: 1e6, liquidityUsd: 2e5, createdMs: NOW - 86_400_000, ...o });
  const bonkMint = KNOWN_TOKENS.find((k) => k.ids.includes("bonk")).mint;
  const picked = pickPools([row("FINE", key(), { tx24: tx(5000, 4000, 800, 450, 900) }), row("JELLYKIT", key(), { tx24: tx(27618, 13297, 2017, 11, 2017) }), row("BONK", key()), row("BONK", bonkMint), row("NOTX", key())], { max: 10, rules: LISTING_RULES, nowMs: NOW });
  assert.deepEqual(picked.map((p) => p.symbol).sort(), ["BONK", "FINE", "NOTX"]); assert.equal(picked.find((p) => p.symbol === "BONK").mint, bonkMint);
  const [pool, mint] = [key(), key()];
  const page = gecko("pumpswap", [{ pool, mint, name: "JELLY / SOL", liq: "90000" }]);
  page.data[0].attributes.transactions = { h24: { buys: 27618, sells: 13297, buyers: 2017, sellers: 11, unique_traders: 2017 } };
  assert.deepEqual(parseGeckoPools(page, "pumpswap", 0)[0].tx24, { buys: 27618, sells: 13297, buyers: 2017, sellers: 11, traders: 2017 });
});
