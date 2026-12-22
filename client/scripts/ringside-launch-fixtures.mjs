#!/usr/bin/env node
/**
 * Writes client/test/fixtures/helius/ringside-launch-*.json: Helius enhanced transactions for the
 * Ringside launch program (devnet build), used by test/indexer.test.mjs.
 *
 * These are CONSTRUCTED, not recorded: devnet RPC was not reachable when they were made. Swap them
 * for recorded devnet transactions (Helius `GET /v0/transactions`) when available. What is faithful:
 * instruction data is encoded here byte by byte from target/idl/ringside_launch.json (Anchor
 * discriminator + Borsh arguments) and from the System / SPL Token instruction layouts, with an
 * encoder that shares no code with the decoder under test; account lists follow the IDL's account
 * order; amounts follow the program's curve and fee math (programs/ringside_launch/src/lib.rs,
 * devnet constants, fees 50/30/20 bps as in scripts/bootstrap-devnet.ts); `accountData` balance
 * changes are the sum of every lamport and token movement in each transaction. Addresses other than
 * well-known programs are derived from labels and are not real PDAs.
 *
 * Plain node, no packages: node client/scripts/ringside-launch-fixtures.mjs
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const OUT = new URL("../test/fixtures/helius/", import.meta.url);
const IDL = JSON.parse(readFileSync(new URL("../../target/idl/ringside_launch.json", import.meta.url), "utf8"));

// ---- encoding ---------------------------------------------------------------------------------
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58(bytes) {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let s = "";
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; s = "1" + s; }
  return s;
}
const u8 = (v) => [v & 0xff];
const u16 = (v) => [v & 0xff, (v >>> 8) & 0xff];
const u32 = (v) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
const u64 = (v) => { let x = BigInt(v); const o = []; for (let i = 0; i < 8; i++) { o.push(Number(x & 0xffn)); x >>= 8n; } return o; };
const str = (s) => { const b = [...Buffer.from(s, "utf8")]; return [...u32(b.length), ...b]; };
const key = (label) => b58(createHash("sha256").update(`ringside-fixture:${label}`).digest());
const sig = (label) => b58(createHash("sha512").update(`ringside-fixture-sig:${label}`).digest());
const pubkeyBytes = (k) => { let n = 0n; for (const c of k) n = n * 58n + BigInt(B58.indexOf(c)); const o = []; for (let i = 0; i < 32; i++) { o.unshift(Number(n & 0xffn)); n >>= 8n; } return o; };

const idlIx = (name) => { const ix = IDL.instructions.find((i) => i.name === name); if (!ix) throw new Error(name); return ix; };
/** Anchor instruction data: discriminator from the IDL, then Borsh-encoded args in IDL order. */
function anchorData(name, args) {
  const ix = idlIx(name);
  const out = [...ix.discriminator];
  const enc = (type, v) => {
    if (type === "u64") return u64(v);
    if (type === "u16") return u16(v);
    if (type === "string") return str(v);
    if (type === "bool") return u8(v ? 1 : 0);
    if (type?.defined) {
      const t = IDL.types.find((x) => x.name === type.defined.name);
      // Fields left undefined are left out: the launches made before the opening batch use the old
      // CreateTokenArgs, which ends at dev_buy_lamports (window_slots and cap_bps came later).
      const fields = t.type.fields;
      const n = fields.findIndex((f) => v[f.name] === undefined);
      if (n >= 0 && fields.slice(n).some((f) => v[f.name] !== undefined)) throw new Error(`${type.defined.name}: only trailing fields may be left out`);
      return fields.slice(0, n < 0 ? fields.length : n).flatMap((f) => enc(f.type, v[f.name]));
    }
    throw new Error(`unsupported ${JSON.stringify(type)}`);
  };
  for (const a of ix.args) out.push(...enc(a.type, args[a.name]));
  return b58(out);
}
/** The instruction's accounts in IDL order, from a name -> address map. */
function anchorAccounts(name, map) {
  return idlIx(name).accounts.map((a) => { if (!map[a.name]) throw new Error(`${name}: no ${a.name}`); return map[a.name]; });
}

// ---- addresses --------------------------------------------------------------------------------
const PROGRAM = "AfZWCTaDQEC9CVTwXkH7pFtDXs4RtLWCK5godexWQDVH"; // devnet launch program (src/programids.ts)
const SYSTEM = "11111111111111111111111111111111";
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const ATA = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const METAPLEX = "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s";
const COMPUTE = "ComputeBudget111111111111111111111111111111";
const WSOL = "So11111111111111111111111111111111111111112";
const RENT = "SysvarRent111111111111111111111111111111111";
const CPMM = "DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb"; // devnet Raydium CPMM (lib.rs raydium::CPMM_PROGRAM)
const AMM_CONFIG = "5MxLgy9oPdTC3YgkiePHqr3EoCRD9uLVYRQS2ANAs7wy";
const CREATE_POOL_FEE = "3oE58BKVt8KuYkGxx8zBojugnymWmBiyafWgMrnb6eYy";

const A = {
  global: key("global"), feeRecipient: key("fee_recipient"), insurance: key("insurance_recipient"),
  creator: key("creator"), sniper: key("sniper"), bundler: key("bundler"), whale: key("whale"), keeper: key("keeper"),
};
/** Per-mint accounts. */
function launchAccounts(label) {
  return { mint: key(`${label}:mint`), curve: key(`${label}:curve`), vault: key(`${label}:curve_token_vault`), devLock: key(`${label}:dev_lock_vault`), metadata: key(`${label}:metadata`) };
}
const ata = (owner, mint) => key(`ata:${owner}:${mint}`);

// ---- curve math (programs/ringside_launch/src/lib.rs, devnet build) ---------------------------
const ONE_TOKEN = 1_000_000n;
const VSOL0 = 500_000_000n;
const VTOK0 = 1_073_000_000n * ONE_TOKEN;
const CURVE_SUPPLY = 800_000_000n * ONE_TOKEN;
const BPS = 10_000n;
const FEES = { protocol: 50n, creator: 30n, insurance: 20n };
const TOTAL_BPS = FEES.protocol + FEES.creator + FEES.insurance;
const ceilDiv = (a, b) => (a + b - 1n) / b;
const mulBps = (x, b) => (x * b) / BPS;
const LAUNCH_FEE = 20_000_000n; // scripts/bootstrap-devnet.ts: LAMPORTS_PER_SOL / 50
const RENT_TOKEN_ACCOUNT = 2_039_280n;
const RENT_MINT = 1_461_600n;
const RENT_CURVE = 4_844_640n; // illustrative
const RENT_METADATA = 5_616_720n;

function newCurve() { return { vs: VSOL0, vt: VTOK0, realSol: 0n, realTokens: CURVE_SUPPLY }; }
function quoteBuy(c, solIn) {
  let gross = solIn;
  let net = gross - (gross * TOTAL_BPS) / BPS;
  const k = c.vs * c.vt;
  let out = c.vt - ceilDiv(k, c.vs + net);
  if (out > c.realTokens) {
    out = c.realTokens;
    const targetY = c.vt - out;
    net = ceilDiv(k, targetY) - c.vs;
    gross = ceilDiv(net * BPS, BPS - TOTAL_BPS);
    if (gross > solIn) gross = solIn;
  }
  const protocol = mulBps(gross, FEES.protocol);
  const creator = mulBps(gross, FEES.creator);
  const insurance = gross - net - protocol - creator;
  return { out, gross, net, protocol, creator, insurance };
}
function applyBuy(c, q) { c.vs += q.net; c.vt -= q.out; c.realSol += q.net; c.realTokens -= q.out; }
function quoteSell(c, tokensIn) {
  const gross = c.vs - ceilDiv(c.vs * c.vt, c.vt + tokensIn);
  const protocol = mulBps(gross, FEES.protocol);
  const creator = mulBps(gross, FEES.creator);
  const insurance = mulBps(gross, FEES.insurance);
  return { gross, protocol, creator, insurance, net: gross - protocol - creator - insurance };
}
function applySell(c, tokensIn, q) { c.vs -= q.gross; c.vt += tokensIn; c.realSol -= q.gross; c.realTokens += tokensIn; }

// ---- transaction builder ----------------------------------------------------------------------
class Tx {
  constructor({ label, slot, timestamp, feePayer, fee = 5000 }) {
    Object.assign(this, { label, slot, timestamp, feePayer, fee });
    this.instructions = [];
    this.nativeTransfers = [];
    this.tokenTransfers = [];
    this.lamports = new Map([[feePayer, -BigInt(fee)]]);
    this.tokens = new Map(); // token account -> { owner, mint, delta }
    this.order = [feePayer];
    this.cur = null; // inner list being filled
  }
  see(...accts) { for (const a of accts) if (a && !this.order.includes(a)) this.order.push(a); }
  lam(a, d) { this.see(a); this.lamports.set(a, (this.lamports.get(a) ?? 0n) + d); }
  top(programId, accounts, data) {
    const ix = { accounts, data, programId, innerInstructions: [] };
    this.instructions.push(ix);
    this.see(...accounts, programId);
    this.cur = ix.innerInstructions;
    return ix;
  }
  inner(programId, accounts, data) { this.cur.push({ accounts, data, programId }); this.see(...accounts, programId); }
  /** System transfer (tag 2) or createAccount (tag 0) as a CPI of the current top-level instruction. */
  sys(from, to, lamports, { create = false, space = 165, owner = TOKEN, top = false } = {}) {
    const data = create ? b58([...u32(0), ...u64(lamports), ...u64(space), ...pubkeyBytes(owner)]) : b58([...u32(2), ...u64(lamports)]);
    if (top) this.top(SYSTEM, [from, to], data); else this.inner(SYSTEM, [from, to], data);
    this.nativeTransfers.push({ fromUserAccount: from, toUserAccount: to, amount: Number(lamports) });
    this.lam(from, -lamports); this.lam(to, lamports);
  }
  /** Lamports moved by a program editing balances directly: no instruction, no Helius native transfer. */
  direct(from, to, lamports) { this.lam(from, -lamports); this.lam(to, lamports); }
  tokAcct(acct, owner, mint) { if (!this.tokens.has(acct)) this.tokens.set(acct, { owner, mint, delta: 0n }); this.see(acct); return this.tokens.get(acct); }
  /** SPL Token Transfer (tag 3). */
  tok(source, sourceOwner, dest, destOwner, authority, mint, amount) {
    this.inner(TOKEN, [source, dest, authority], b58([3, ...u64(amount)]));
    this.tokenTransfers.push({ fromTokenAccount: source, toTokenAccount: dest, fromUserAccount: sourceOwner, toUserAccount: destOwner, tokenAmount: Number(amount) / 1e6, mint, tokenStandard: "Fungible" });
    this.tokAcct(source, sourceOwner, mint).delta -= amount;
    this.tokAcct(dest, destOwner, mint).delta += amount;
  }
  /** Anchor `init` of an associated token account through the ATA program. */
  initAta(payer, acct, owner, mint) {
    this.inner(ATA, [payer, acct, owner, mint, SYSTEM, TOKEN], b58([0]));
    this.inner(TOKEN, [mint], b58([21, 7, 0]));
    this.sys(payer, acct, RENT_TOKEN_ACCOUNT, { create: true });
    this.inner(TOKEN, [acct], b58([22]));
    this.inner(TOKEN, [acct, mint], b58([18, ...pubkeyBytes(owner)]));
    this.tokAcct(acct, owner, mint);
  }
  build(extra = {}) {
    const accountData = this.order.map((a) => ({
      account: a,
      nativeBalanceChange: Number(this.lamports.get(a) ?? 0n),
      tokenBalanceChanges: this.tokens.has(a) && this.tokens.get(a).delta !== 0n
        ? [{ userAccount: this.tokens.get(a).owner, tokenAccount: a, rawTokenAmount: { tokenAmount: String(this.tokens.get(a).delta), decimals: 6 }, mint: this.tokens.get(a).mint }]
        : [],
    }));
    return {
      description: "", type: "UNKNOWN", source: "UNKNOWN", fee: this.fee, feePayer: this.feePayer,
      signature: sig(this.label), slot: this.slot, timestamp: this.timestamp,
      nativeTransfers: this.nativeTransfers, tokenTransfers: this.tokenTransfers, accountData,
      transactionError: null, instructions: this.instructions, events: {}, ...extra,
    };
  }
}

const SLOT = 431_000_000;
const TS = 1_797_100_000;
const expect = {}; // printed for the test's expected values

function computeBudget(tx) {
  tx.top(COMPUTE, [], b58([2, ...u32(200_000)]));
  tx.top(COMPUTE, [], b58([3, ...u64(100_000)]));
}

/** create_token, optionally with a dev buy. Returns the curve after it. */
function createToken(tx, L, creator, devBuy, { cpiOnly = false, windowSlots, capBps } = {}) {
  const c = newCurve();
  const accounts = anchorAccounts("create_token", {
    creator, global: A.global, mint: L.mint, curve: L.curve, curve_token_vault: L.vault, dev_lock_vault: L.devLock,
    fee_recipient: A.feeRecipient, insurance_recipient: A.insurance, metadata: L.metadata, token_metadata_program: METAPLEX,
    token_program: TOKEN, associated_token_program: ATA, system_program: SYSTEM,
  });
  tx.top(PROGRAM, accounts, anchorData("create_token", { args: { name: "Ringside Test", symbol: "RTEST", uri: "https://example.invalid/rtest.json", dev_buy_lamports: devBuy, window_slots: windowSlots, cap_bps: capBps } }));
  // Anchor `init` constraints, in declaration order.
  tx.sys(creator, L.mint, RENT_MINT, { create: true, space: 82 });
  tx.inner(TOKEN, [L.mint], b58([20, 6, ...pubkeyBytes(L.curve), 0]));
  tx.sys(creator, L.curve, RENT_CURVE, { create: true, space: 688, owner: PROGRAM });
  tx.initAta(creator, L.vault, L.curve, L.mint);
  tx.sys(creator, L.devLock, RENT_TOKEN_ACCOUNT, { create: true });
  tx.inner(TOKEN, [L.devLock, L.mint], b58([18, ...pubkeyBytes(L.curve)]));
  tx.tokAcct(L.devLock, L.curve, L.mint);
  // Handler: launch fee, mint the supply, metadata, revoke minting.
  tx.sys(creator, A.feeRecipient, LAUNCH_FEE);
  tx.inner(TOKEN, [L.mint, L.vault, L.curve], b58([7, ...u64(1_000_000_000n * ONE_TOKEN)]));
  tx.tokenTransfers.push({ fromTokenAccount: "", toTokenAccount: L.vault, fromUserAccount: "", toUserAccount: L.curve, tokenAmount: 1_000_000_000, mint: L.mint, tokenStandard: "Fungible" });
  tx.tokAcct(L.vault, L.curve, L.mint).delta += 1_000_000_000n * ONE_TOKEN;
  tx.inner(METAPLEX, [L.metadata, L.mint, L.curve, creator, L.curve, SYSTEM], b58([33, ...str("Ringside Test"), ...str("RTEST")]));
  tx.sys(creator, L.metadata, RENT_METADATA);
  tx.inner(TOKEN, [L.mint, L.curve], b58([6, 0, 0]));
  if (devBuy > 0n && windowSlots > 0n) {
    // With a window the dev buy is the batch's first deposit: SOL to the curve, tokens at claim_open_dev.
    tx.sys(creator, L.curve, devBuy);
  } else if (devBuy > 0n) {
    const q = quoteBuy(c, devBuy);
    tx.sys(creator, L.curve, q.net + q.creator);
    tx.sys(creator, A.feeRecipient, q.protocol);
    tx.sys(creator, A.insurance, q.insurance);
    applyBuy(c, q);
    tx.tok(L.vault, L.curve, L.devLock, L.curve, L.curve, L.mint, q.out);
    c.devTokens = q.out;
  }
  return c;
}

/** buy as a top-level instruction (with ATA creation when `newAta`). */
function buy(tx, L, c, trader, solIn, { newAta = true, slippageBps = 100n } = {}) {
  const q = quoteBuy(c, solIn);
  const minOut = (q.out * (BPS - slippageBps)) / BPS;
  const traderAta = ata(trader, L.mint);
  const accounts = anchorAccounts("buy", {
    trader, global: A.global, mint: L.mint, curve: L.curve, curve_token_vault: L.vault, trader_token_account: traderAta,
    fee_recipient: A.feeRecipient, insurance_recipient: A.insurance, token_program: TOKEN, associated_token_program: ATA, system_program: SYSTEM,
  });
  tx.top(PROGRAM, accounts, anchorData("buy", { sol_in: solIn, min_tokens_out: minOut }));
  if (newAta) tx.initAta(trader, traderAta, trader, L.mint);
  tx.sys(trader, L.curve, q.net + q.creator);
  if (q.protocol > 0n) tx.sys(trader, A.feeRecipient, q.protocol);
  if (q.insurance > 0n) tx.sys(trader, A.insurance, q.insurance);
  applyBuy(c, q);
  tx.tok(L.vault, L.curve, traderAta, trader, L.curve, L.mint, q.out);
  return { ...q, minOut };
}

function sell(tx, L, c, trader, tokensIn, slippageBps = 100n) {
  const q = quoteSell(c, tokensIn);
  const minSolOut = (q.net * (BPS - slippageBps)) / BPS;
  const traderAta = ata(trader, L.mint);
  const accounts = anchorAccounts("sell", {
    trader, global: A.global, mint: L.mint, curve: L.curve, curve_token_vault: L.vault, trader_token_account: traderAta,
    fee_recipient: A.feeRecipient, insurance_recipient: A.insurance, token_program: TOKEN, associated_token_program: ATA, system_program: SYSTEM,
  });
  tx.top(PROGRAM, accounts, anchorData("sell", { tokens_in: tokensIn, min_sol_out: minSolOut }));
  tx.tok(traderAta, trader, L.vault, L.curve, trader, L.mint, tokensIn);
  applySell(c, tokensIn, q);
  // Proceeds leave the curve by direct lamport edits (sub_lamports / add_lamports).
  tx.direct(L.curve, trader, q.net);
  tx.direct(L.curve, A.feeRecipient, q.protocol);
  tx.direct(L.curve, A.insurance, q.insurance);
  return { ...q, minSolOut };
}

const wrap = (txs) => ({
  _source: "CONSTRUCTED, not recorded: Helius enhanced transactions for the Ringside launch program (devnet build), built by client/scripts/ringside-launch-fixtures.mjs from target/idl/ringside_launch.json and the program's curve math. Swap for recorded devnet transactions when available.",
  txs,
});
const write = (name, txs) => writeFileSync(new URL(`ringside-launch-${name}.json`, OUT), JSON.stringify(wrap(txs), null, 2) + "\n");

// ---- launch A: plain create, then a same-slot sniper buy, then two sells ------------------------
const LA = launchAccounts("A");
const createPlain = new Tx({ label: "create-plain", slot: SLOT, timestamp: TS, feePayer: A.creator });
computeBudget(createPlain);
const curveA = createToken(createPlain, LA, A.creator, 0n);
expect.createPlain = { mint: LA.mint, creator: A.creator };

// ---- launch B: create with a dev buy ------------------------------------------------------------
const LB = launchAccounts("B");
const createDev = new Tx({ label: "create-dev-buy", slot: SLOT + 10, timestamp: TS + 4, feePayer: A.creator });
computeBudget(createDev);
const DEV_BUY = 20_000_000n;
const curveB = createToken(createDev, LB, A.creator, DEV_BUY);
expect.createDev = { mint: LB.mint, devBuyLamports: DEV_BUY, devTokensRaw: curveB.devTokens };

write("create", [createPlain.build(), createDev.build()]);

// Sniper buy of launch A in the creation slot (fee paid by the sniper, ATA created in the buy).
const sniperBuy = new Tx({ label: "buy-sniper", slot: SLOT, timestamp: TS, feePayer: A.sniper, fee: 105_000 });
computeBudget(sniperBuy);
const qSnipe = buy(sniperBuy, LA, curveA, A.sniper, 300_000_000n);
expect.sniperBuy = { gross: qSnipe.gross, out: qSnipe.out, minOut: qSnipe.minOut };

// Launch C: a curve one buy away from selling out (its earlier trades are not part of the fixtures).
const LC = launchAccounts("C");
const curveC = newCurve();
{
  const left = 2_500_000n * ONE_TOKEN;
  curveC.vt = VTOK0 - (CURVE_SUPPLY - left);
  curveC.vs = ceilDiv(VSOL0 * VTOK0, curveC.vt);
  curveC.realTokens = left;
  curveC.realSol = curveC.vs - VSOL0;
}
const lastBuy = new Tx({ label: "buy-last", slot: SLOT + 9000, timestamp: TS + 3600, feePayer: A.whale });
const qLast = buy(lastBuy, LC, curveC, A.whale, 1_000_000_000n, { newAta: false });
expect.lastBuy = { solIn: 1_000_000_000n, gross: qLast.gross, out: qLast.out };
write("buy", [sniperBuy.build(), lastBuy.build()]);

// Sells of launch A by the sniper: part of the bag, then the rest with the token account closed.
const sniperTokens = qSnipe.out;
const sell1 = new Tx({ label: "sell-part", slot: SLOT + 150, timestamp: TS + 60, feePayer: A.sniper });
computeBudget(sell1);
const part = sniperTokens / 3n;
const qs1 = sell(sell1, LA, curveA, A.sniper, part);
const sell2 = new Tx({ label: "sell-rest-close", slot: SLOT + 300, timestamp: TS + 120, feePayer: A.sniper });
const qs2 = sell(sell2, LA, curveA, A.sniper, sniperTokens - part);
const sniperAta = ata(A.sniper, LA.mint);
sell2.top(TOKEN, [sniperAta, A.sniper, A.sniper], b58([9]));
sell2.direct(sniperAta, A.sniper, RENT_TOKEN_ACCOUNT);
expect.sells = [{ tokensIn: part, net: qs1.net, minSolOut: qs1.minSolOut }, { tokensIn: sniperTokens - part, net: qs2.net, minSolOut: qs2.minSolOut }];
write("sell", [sell1.build(), sell2.build()]);

// ---- migrate launch C after it sold out -------------------------------------------------------
const migrateTx = new Tx({ label: "migrate", slot: SLOT + 9100, timestamp: TS + 3640, feePayer: A.keeper, fee: 5000 });
computeBudget(migrateTx);
const pool = key("C:pool_state");
const poolCreator = key("C:pool_creator");
const migAccounts = anchorAccounts("migrate", {
  payer: A.keeper, global: A.global, curve: LC.curve, mint: LC.mint, wsol_mint: WSOL, curve_token_vault: LC.vault, fee_recipient: A.feeRecipient,
  pool_creator: poolCreator, creator_token: key("C:creator_token"), creator_wsol: key("C:creator_wsol"), cpmm_program: CPMM, amm_config: AMM_CONFIG,
  cpmm_authority: key("cpmm_authority"), pool_state: pool, lp_mint: key("C:lp_mint"), creator_lp_token: key("C:creator_lp_token"),
  token_0_vault: key("C:token_0_vault"), token_1_vault: key("C:token_1_vault"), create_pool_fee: CREATE_POOL_FEE, observation_state: key("C:observation_state"),
  token_program: TOKEN, associated_token_program: ATA, system_program: SYSTEM, rent: RENT,
});
migrateTx.top(PROGRAM, migAccounts, anchorData("migrate", {}));
const poolTokens = 150_000_000n * ONE_TOKEN;
migrateTx.direct(LC.curve, poolCreator, curveC.realSol - 1_500_000n);
migrateTx.tok(LC.vault, LC.curve, key("C:creator_token"), poolCreator, LC.curve, LC.mint, poolTokens);
migrateTx.inner(CPMM, [poolCreator, AMM_CONFIG, key("cpmm_authority"), pool, LC.mint, WSOL, key("C:lp_mint")], b58([175, 175, 109, 31, 13, 152, 155, 237, ...u64(poolTokens), ...u64(1n), ...u64(0n)]));
migrateTx.tok(key("C:creator_token"), poolCreator, key("C:token_0_vault"), key("cpmm_authority"), poolCreator, LC.mint, poolTokens);
expect.migrate = { mint: LC.mint, pool };
write("migrate", [migrateTx.build()]);

// ---- a failed buy (slippage) ------------------------------------------------------------------
const failed = new Tx({ label: "buy-failed", slot: SLOT + 1, timestamp: TS, feePayer: A.bundler });
{
  const traderAta = ata(A.bundler, LA.mint);
  const accounts = anchorAccounts("buy", {
    trader: A.bundler, global: A.global, mint: LA.mint, curve: LA.curve, curve_token_vault: LA.vault, trader_token_account: traderAta,
    fee_recipient: A.feeRecipient, insurance_recipient: A.insurance, token_program: TOKEN, associated_token_program: ATA, system_program: SYSTEM,
  });
  failed.top(PROGRAM, accounts, anchorData("buy", { sol_in: 100_000_000n, min_tokens_out: 900_000_000n * ONE_TOKEN }));
}
write("failed", [failed.build({ transactionError: { InstructionError: [0, { Custom: 6006 }] } })]);

// ---- instructions the decoder must skip ---------------------------------------------------------
const claim = new Tx({ label: "claim-creator-fees", slot: SLOT + 500, timestamp: TS + 200, feePayer: A.creator });
claim.top(PROGRAM, anchorAccounts("claim_creator_fees", { creator: A.creator, curve: LA.curve }), anchorData("claim_creator_fees", {}));
claim.direct(LA.curve, A.creator, 1_234_567n);
const garbage = new Tx({ label: "garbage-data", slot: SLOT + 501, timestamp: TS + 201, feePayer: A.creator });
garbage.top(PROGRAM, [A.creator, LA.curve], "0OIl");
const truncated = new Tx({ label: "truncated-buy", slot: SLOT + 502, timestamp: TS + 202, feePayer: A.creator });
truncated.top(PROGRAM, [A.creator, A.global, LA.mint], b58([...idlIx("buy").discriminator, 1, 2, 3, 4]));
write("unknown", [claim.build(), garbage.build(), truncated.build()]);

// ---- a bundled launch: create + dev buy, a creator buy and a second wallet's buy in one tx ------
const LD = launchAccounts("D");
const bundle = new Tx({ label: "bundle", slot: SLOT + 20, timestamp: TS + 8, feePayer: A.creator, fee: 25_000 });
computeBudget(bundle);
const curveD = createToken(bundle, LD, A.creator, DEV_BUY);
const qbCreator = buy(bundle, LD, curveD, A.creator, 50_000_000n);
const qbBundler = buy(bundle, LD, curveD, A.bundler, 70_000_000n);
expect.bundle = { mint: LD.mint, devTokens: curveD.devTokens, creatorBuy: { gross: qbCreator.gross, out: qbCreator.out }, bundlerBuy: { gross: qbBundler.gross, out: qbBundler.out } };
write("bundle", [bundle.build()]);

// ---- an opening batch: windowed create with a dev deposit, two deposits, the claims, a market buy ----
// Launch E opens with a 300-slot window and the 25% cap. The creator's dev buy and two buyers' deposits
// all land in the creation slot (three wallets, one slot: a bundle if the batch counted). The first
// claim after the window crosses the batch (one buy for the lot at one price; the cap binds, so part
// of the SOL comes back); every claim pays its tokens out of the curve vault by a token transfer and
// its refund and the deposit account's rent by direct lamport edits. A market buy follows the cross.
const LE = launchAccounts("E");
const WINDOW = 300n;
const CAP_BPS = 2500;
const DEPOSITS = { dev: 20_000_000n, sniper: 150_000_000n, bundler: 100_000_000n };
const RENT_DEPOSIT = 1_336_320n; // illustrative
const deposit = (owner) => key(`E:deposit:${owner}`);

const createWin = new Tx({ label: "create-windowed", slot: SLOT + 40, timestamp: TS + 16, feePayer: A.creator });
computeBudget(createWin);
const curveE = createToken(createWin, LE, A.creator, DEPOSITS.dev, { windowSlots: WINDOW, capBps: CAP_BPS });

function depositOpen(tx, L, buyer, lamports) {
  const buyerAta = ata(buyer, L.mint);
  const accounts = anchorAccounts("deposit_open", {
    buyer, global: A.global, mint: L.mint, curve: L.curve, deposit: deposit(buyer), buyer_token_account: buyerAta,
    token_program: TOKEN, associated_token_program: ATA, system_program: SYSTEM,
  });
  tx.top(PROGRAM, accounts, anchorData("deposit_open", { lamports }));
  tx.sys(buyer, deposit(buyer), RENT_DEPOSIT, { create: true, space: 90, owner: PROGRAM });
  tx.initAta(buyer, buyerAta, buyer, L.mint);
  tx.sys(buyer, L.curve, lamports);
}
const depSniper = new Tx({ label: "deposit-sniper", slot: SLOT + 40, timestamp: TS + 16, feePayer: A.sniper });
depositOpen(depSniper, LE, A.sniper, DEPOSITS.sniper);
const depBundler = new Tx({ label: "deposit-bundler", slot: SLOT + 40, timestamp: TS + 16, feePayer: A.bundler });
depositOpen(depBundler, LE, A.bundler, DEPOSITS.bundler);

// The cross: one buy of the whole batch, its fill held to the cap (25% of the curve supply).
const batchGross = DEPOSITS.dev + DEPOSITS.sniper + DEPOSITS.bundler;
const capTokens = (CURVE_SUPPLY * BigInt(CAP_BPS)) / BPS;
const qCross = quoteBuy({ ...curveE, realTokens: capTokens }, batchGross);
applyBuy(curveE, qCross);
const unspent = batchGross - qCross.gross;
const share = (lamports) => ({ tokens: (lamports * qCross.out) / batchGross, refund: (lamports * unspent) / batchGross });

const claims = new Tx({ label: "claims", slot: SLOT + 40 + Number(WINDOW), timestamp: TS + 16 + 120, feePayer: A.keeper, fee: 15_000 });
function claimOpen(tx, L, buyer, lamports, { first = false } = {}) {
  const buyerAta = ata(buyer, L.mint);
  const accounts = anchorAccounts("claim_open", {
    caller: A.keeper, global: A.global, curve: L.curve, deposit: deposit(buyer), buyer, curve_token_vault: L.vault,
    buyer_token_account: buyerAta, fee_recipient: A.feeRecipient, insurance_recipient: A.insurance, token_program: TOKEN,
  });
  tx.top(PROGRAM, accounts, anchorData("claim_open", {}));
  const { tokens, refund } = share(lamports);
  tx.tok(L.vault, L.curve, buyerAta, buyer, L.curve, L.mint, tokens);
  tx.direct(L.curve, buyer, refund);
  if (first) { tx.direct(L.curve, A.feeRecipient, qCross.protocol); tx.direct(L.curve, A.insurance, qCross.insurance); }
  tx.direct(deposit(buyer), buyer, RENT_DEPOSIT);
  return { tokens, refund };
}
const claimSniper = claimOpen(claims, LE, A.sniper, DEPOSITS.sniper, { first: true });
const claimBundler = claimOpen(claims, LE, A.bundler, DEPOSITS.bundler);
claims.top(PROGRAM, anchorAccounts("claim_open_dev", {
  caller: A.keeper, global: A.global, curve: LE.curve, creator: A.creator, curve_token_vault: LE.vault, dev_lock_vault: LE.devLock,
  fee_recipient: A.feeRecipient, insurance_recipient: A.insurance, token_program: TOKEN,
}), anchorData("claim_open_dev", {}));
const claimDev = share(DEPOSITS.dev);
claims.tok(LE.vault, LE.curve, LE.devLock, LE.curve, LE.curve, LE.mint, claimDev.tokens);
claims.direct(LE.curve, A.creator, claimDev.refund);

const marketBuy = new Tx({ label: "buy-after-cross", slot: SLOT + 40 + Number(WINDOW) + 1, timestamp: TS + 16 + 121, feePayer: A.whale });
const qMarket = buy(marketBuy, LE, curveE, A.whale, 50_000_000n);
expect.opening = {
  mint: LE.mint, windowSlots: WINDOW, capBps: CAP_BPS, deposits: DEPOSITS, crossTokens: qCross.out, crossGross: qCross.gross, unspent,
  claims: { sniper: claimSniper, bundler: claimBundler, dev: claimDev }, marketBuy: { gross: qMarket.gross, out: qMarket.out },
};
write("opening", [createWin.build(), depSniper.build(), depBundler.build(), claims.build(), marketBuy.build()]);

console.log(JSON.stringify({ accounts: A, expect }, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2));
