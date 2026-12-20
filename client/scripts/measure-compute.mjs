// Measures what every ZK perps action costs on a local validator: compute units, transaction bytes, accounts and fees,
// one action per transaction (as the page and the keeper send them today) and batched (legacy and v1 transactions).
// This is PR 0 of the cheaper positions plan: the numbers that fix the compute limits and batch sizes of PRs 2, 3, 6 and 7.
//
//   npm run build && node scripts/measure-compute.mjs [--positions 24] [--out ../docs/measurements/zk-compute-local.json]
//
// Needs (same as `npm run test:zk-int`): solana-test-validator 4.3.0+ on PATH, the devnet-feature SBPFv3 build of
// ringside_zk_perps in target/deploy (anchor build -p ringside_zk_perps --tools-version v1.57 -- --features devnet) whose
// vk.rs matches the dev zkeys in zk/build (cd zk && npm run setup:dev). The market is Authority-priced (set_mark), so
// the Pyth price read of a Pyth market is not in these numbers.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { AnchorProvider, Wallet } from "@coral-xyz/anchor";
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, createTransferInstruction, createCloseAccountInstruction } from "@solana/spl-token";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  address, appendTransactionMessageInstructions, compileTransaction, createKeyPairFromBytes, createTransactionMessage,
  getBase64EncodedWireTransaction, pipe, setTransactionMessageConfig, setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash, signTransaction,
} from "@solana/kit";
import { BN } from "../dist/perps/anchor.js";
import {
  signInMessage, deriveKeys, positionSecrets, commitment, sealMemo, openWitness, refreshWitness, settleWitness,
  prove, terminateProver, payout, rangeAround, zkProgram, marketPda, accountPda, vaultPda,
  requestOpenIx, fillOpenIx, refreshIx, setRefresherIx, refreshDelegatedIx, requestCloseIx, fillCloseIx, settleIx,
  markOutOfRangeIx, forfeitIx, closeAccountIx, crankFundingIx, setMarkIx, initMarketExtIx, lpWithdrawIx, marketExtPda, claimPda,
} from "../dist/zk/index.js";
import { usdToMarkQ64, chunkIxsBySize, planMarkSteps } from "../dist/zk/keeper.js";
import { startLocalnet, fundedKeypair, setupUsdc, IDL, SO } from "./zk-localnet.mjs";

// ---- options -------------------------------------------------------------------------------------------------------------------
const argv = process.argv.slice(2);
const opt = (name, dflt) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : dflt; };
const POSITIONS = Number(opt("positions", "24"));
const OUT = opt("out", "");
if (POSITIONS < 24) throw new Error("--positions must be at least 24 (each phase uses its own positions)");

const idl = JSON.parse(readFileSync(IDL, "utf8"));
const build = new URL("../../zk/build/", import.meta.url).pathname;
const files = (c) => ({ wasm: `${build}${c}_js/${c}.wasm`, zkey: `${build}${c}_final.zkey` });
const big = (x) => BigInt(x.toString());
const bn = (x) => new BN(String(x));
const be32 = (x) => Uint8Array.from(Buffer.from(BigInt(x).toString(16).padStart(64, "0"), "hex"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (m) => console.info(`[measure] ${m}`);

const MARK_RING_LEN = 64; // programs/ringside_zk_perps/src/state.rs
const LEGACY_MAX = 1232, V1_MAX = 4096, V1_MAX_ACCOUNTS = 64, CU_MAX = 1_400_000;
const V1_LOADED_BYTES = 64 * 1024 * 1024; // v1 budgets zero loaded bytes when unset; the cap is set so loading never limits a measurement
const BUDGET_ID = ComputeBudgetProgram.programId;
const withoutBudget = (ixs) => ixs.filter((ix) => !ix.programId.equals(BUDGET_ID));
const budgetIx = (units) => ComputeBudgetProgram.setComputeUnitLimit({ units });

// ---- raw RPC (web3.js 1.x cannot read v1 transactions) -------------------------------------------------------------------------
let RPC_URL = "";
async function rpc(method, params) {
  const r = await fetch(RPC_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((x) => x.json());
  if (r.error) throw new Error(`${method}: ${JSON.stringify(r.error)}`);
  return r.result;
}
async function confirm(sig) {
  for (let i = 0; i < 200; i++) {
    const st = (await rpc("getSignatureStatuses", [[sig]])).value[0];
    if (st?.err) throw new Error(`transaction failed: ${JSON.stringify(st.err)}`);
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return;
    await sleep(150);
  }
  throw new Error(`not confirmed: ${sig}`);
}
async function txMeta(sig) {
  for (let i = 0; i < 40; i++) {
    const t = await rpc("getTransaction", [sig, { encoding: "base64", commitment: "confirmed", maxSupportedTransactionVersion: 1 }]);
    if (t) return t;
    await sleep(150);
  }
  throw new Error(`no transaction ${sig}`);
}
async function simulateLogs(b64) {
  const r = await rpc("simulateTransaction", [b64, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true }]);
  return r.value;
}

// ---- senders -------------------------------------------------------------------------------------------------------------------
const uniqueAccounts = (payer, ixs) => {
  const s = new Set([payer.toBase58()]);
  for (const ix of ixs) { s.add(ix.programId.toBase58()); for (const k of ix.keys) s.add(k.pubkey.toBase58()); }
  return s.size;
};

/** Sends a legacy transaction exactly as given (budget instructions included). */
async function sendLegacy(ixs, signers) {
  const { blockhash } = await rpc("getLatestBlockhash", [{ commitment: "confirmed" }]).then((r) => r.value);
  const tx = new Transaction({ feePayer: signers[0].publicKey, recentBlockhash: blockhash }).add(...ixs);
  tx.sign(...signers);
  const raw = tx.serialize();
  const b64 = raw.toString("base64");
  let sig;
  try { sig = await rpc("sendTransaction", [b64, { encoding: "base64", preflightCommitment: "confirmed" }]); }
  catch (e) { const sim = await simulateLogs(b64).catch(() => null); throw new Error(`${e.message}\n${(sim?.logs ?? []).slice(-12).join("\n")}`); }
  await confirm(sig);
  const t = await txMeta(sig);
  return { version: "legacy", bytes: raw.length, accounts: uniqueAccounts(signers[0].publicKey, ixs), cu: t.meta.computeUnitsConsumed, fee: t.meta.fee, sig };
}

const kitRole = (k) => (k.isSigner ? (k.isWritable ? 3 : 2) : (k.isWritable ? 1 : 0));
const toKitIx = (ix) => ({ programAddress: address(ix.programId.toBase58()), accounts: ix.keys.map((k) => ({ address: address(k.pubkey.toBase58()), role: kitRole(k) })), data: Uint8Array.from(ix.data) });

/** Builds and signs a v1 transaction (limits in the message, no compute-budget instructions). Returns the wire bytes. */
async function buildV1(ixs, signers, cuLimit) {
  const { blockhash, lastValidBlockHeight } = await rpc("getLatestBlockhash", [{ commitment: "confirmed" }]).then((r) => r.value);
  const msg = pipe(
    createTransactionMessage({ version: 1 }),
    (m) => setTransactionMessageFeePayer(address(signers[0].publicKey.toBase58()), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash, lastValidBlockHeight: BigInt(lastValidBlockHeight) }, m),
    (m) => appendTransactionMessageInstructions(withoutBudget(ixs).map(toKitIx), m),
    (m) => setTransactionMessageConfig({ computeUnitLimit: cuLimit, loadedAccountsDataSizeLimit: V1_LOADED_BYTES }, m),
  );
  const keyPairs = await Promise.all(signers.map((s) => createKeyPairFromBytes(s.secretKey)));
  const signed = await signTransaction(keyPairs, compileTransaction(msg));
  return getBase64EncodedWireTransaction(signed);
}
async function sendV1(ixs, signers, cuLimit = CU_MAX) {
  const b64 = await buildV1(ixs, signers, cuLimit);
  let sig;
  try { sig = await rpc("sendTransaction", [b64, { encoding: "base64", preflightCommitment: "confirmed" }]); }
  catch (e) { const sim = await simulateLogs(b64).catch(() => null); throw new Error(`${e.message}\n${(sim?.logs ?? []).slice(-12).join("\n")}`); }
  await confirm(sig);
  const t = await txMeta(sig);
  return { version: "v1", bytes: Buffer.from(b64, "base64").length, accounts: uniqueAccounts(signers[0].publicKey, withoutBudget(ixs)), cu: t.meta.computeUnitsConsumed, fee: t.meta.fee, sig };
}

// ---- results -------------------------------------------------------------------------------------------------------------------
const rows = [];
function record(action, how, n, r, note = "") {
  const row = { action, how, actions: n, version: r.version, bytes: r.bytes, accounts: r.accounts, cu: r.cu, cuPerAction: Math.round(r.cu / n), fee: r.fee, feePerAction: Math.round(r.fee / n), note };
  rows.push(row);
  step(`${action} [${how}, ${n} in ${r.version}]: ${r.cu} CU, ${r.bytes} B, ${r.accounts} accounts, fee ${r.fee}`);
  return row;
}

// ---- main ----------------------------------------------------------------------------------------------------------------------
async function main() {
  step("starting validator");
  const net = await startLocalnet();
  RPC_URL = net.url;
  try { await run(net); } finally { await terminateProver(); await net.stop(); }
}

async function run(net) {
  const { url, programId, admin } = net;
  const conn = new Connection(url, "confirmed");
  const progFor = (kp) => zkProgram(new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" }), programId, idl);
  const waitSlot = async (target) => { while ((await conn.getSlot("confirmed")) < target) await sleep(150); };

  // environment record
  const version = await rpc("getVersion", []);
  let features = null;
  try {
    const f = JSON.parse(execFileSync("solana", ["feature", "status", "--url", url, "--output", "json"], { encoding: "utf8", maxBuffer: 64 << 20 }));
    const list = f.features ?? [];
    const active = list.filter((x) => x.status?.type === "active" || x.status === "active" || x.status?.active !== undefined);
    features = { total: list.length, active: active.length, inactive: list.filter((x) => !active.includes(x)).map((x) => x.description ?? x.id) };
  } catch (e) { features = { error: String(e.message ?? e).split("\n")[0] }; }
  const so = readFileSync(SO);
  const elfFlags = so.readUInt32LE(0x30);
  step(`validator ${version["solana-core"]} (feature set ${version["feature-set"]}), program ELF e_flags 0x${elfFlags.toString(16)}`);

  // keys and USDC
  const authority = await fundedKeypair(conn, 50);
  const keeper = await fundedKeypair(conn, 20);
  const refresher = await fundedKeypair(conn, 20); // stands in for a watchtower
  const traders = [];
  for (let i = 0; i < POSITIONS; i++) traders.push(await fundedKeypair(conn, 2));
  const { mint, atas } = await setupUsdc(conn, authority, [
    [authority.publicKey, 500_000_000_000n], [keeper.publicKey, 0n], ...traders.map((t) => [t.publicKey, 2_000_000_000n]),
  ]);
  const keeperUsdc = atas.get(keeper.publicKey.toBase58());
  const MID = 1;
  const market = marketPda(programId, MID);
  const authProg = progFor(authority), keeperProg = progFor(keeper), refProg = progFor(refresher);
  const getMarket = () => authProg.account.zkMarket.fetch(market);
  const getAcct = (a) => authProg.account.zkAccount.fetch(a);

  step("init_market (Authority price source) + lp_deposit + init_market_ext");
  const params = {
    priceSource: { authority: {} }, maxMarkAgeSlots: bn(600), ratePerHour: bn(100_000_000), maxRatePerHour: bn(100_000_000),
    rangeLifetimeSecs: bn(86_400), rangeWidthsBps: [1500, 2500, 4000], graceSlots: bn(20), fillDelaySlots: bn(5),
    claimWindowSecs: bn(604_800), settleWindowSecs: bn(2_592_000), bandBps: 100, maintBps: 1000, maxLev: 5, maxNotional: bn(50_000_000_000),
    maxPayoutMult: 10, tiers: [bn(100_000_000), bn(1_000_000_000), bn(10_000_000_000)], openFee: bn(1_000_000), closeFee: bn(500_000),
    keeperReward: bn(1_000_000), forfeitPenaltyBps: 1000, minPrivatePositions: 5, oiInsuranceMultBps: 50_000, refreshSlackSecs: bn(120),
    openWindowSlots: bn(300),
  };
  const programData = PublicKey.findProgramAddressSync([programId.toBuffer()], new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111"))[0];
  await authProg.methods.initMarket(MID, params).accountsPartial({
    authority: authority.publicKey, admin: admin.publicKey, programData, market, usdcMint: mint, vault: vaultPda(programId, market), tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
  }).signers([authority, admin]).rpc();
  await authProg.methods.lpDeposit(bn(300_000_000_000)).accountsPartial({
    depositor: authority.publicKey, market, vault: vaultPda(programId, market), depositorUsdc: atas.get(authority.publicKey.toBase58()), tokenProgram: TOKEN_PROGRAM_ID,
  }).signers([authority]).rpc();
  // The market extension (mark ring) is required by set_mark and the Authority fills since it was added.
  await sendLegacy(await initMarketExtIx(authProg, { marketId: MID, authority: authority.publicKey }), [authority]);

  // OC-04: set_mark moves at most 1% per elapsed slot (20% per update), so a large move is posted in steps, waiting out the
  // slots each step needs. Only the last step is recorded.
  const setMark = async (usd, how = "") => {
    const target = usdToMarkQ64(usd);
    for (let i = 0; i < 40; i++) {
      const m = await getMarket();
      const cur = big(m.markQ64);
      const next = cur === 0n ? target : (planMarkSteps(cur, target)[0] ?? target);
      if (cur !== 0n && next !== cur) {
        const diff = next > cur ? next - cur : cur - next;
        const need = Number((diff * 10_000n + cur * 100n - 1n) / (cur * 100n));
        await waitSlot(Number(big(m.markSlot)) + Math.max(1, need));
      }
      const r = await sendLegacy(await setMarkIx(authProg, { marketId: MID, authority: authority.publicKey, markQ64: next }), [authority]);
      if (next === target) {
        if (how) record("set_mark", how, 1, r);
        return r;
      }
    }
    throw new Error("setMark: target not reached");
  };

  // one position per trader (different owners, as on devnet: each owner brings its own USDC account into a fill)
  const msg = signInMessage(programId, "devnet");
  const pos = [];
  for (const t of traders) {
    const { masterSecret, memoKey } = await deriveKeys(ed25519.sign(msg, t.secretKey.slice(0, 32)));
    const accountId = 1n;
    const account = accountPda(programId, market, t.publicKey, accountId);
    const { posSecret, salt } = await positionSecrets(masterSecret, account);
    pos.push({ t, prog: progFor(t), usdc: atas.get(t.publicKey.toBase58()), accountId, account, posSecret, salt, memoKey, side: pos.length % 2, N: 50_000_000n + BigInt(pos.length) * 1_000_003n, tierIndex: 0, widthBps: 1500 });
  }
  const acct = (p) => ({ marketId: MID, owner: p.t.publicKey, accountId: p.accountId });
  const baseW = (p, m) => ({ posSecret: p.posSecret, salt: p.salt, side: p.side, N: p.N, account: p.account, owner: p.t.publicKey });

  // ---- open -------------------------------------------------------------------------------------------------------------------
  step(`request_open x${POSITIONS} (owner signs; proof each)`);
  await setMark(100, "as sent today (authority)");
  let m = await getMarket();
  const mark0 = big(m.markQ64);
  const band = rangeAround(mark0, m.bandBps);
  const fmax = (big(m.maxRatePerHour) * big(m.rangeLifetimeSecs)) / 3600n;
  let lastRequestSlot = 0;
  for (const p of pos) {
    const range = rangeAround(mark0, p.widthBps);
    const C = big(m.tiers[p.tierIndex]) - big(m.openFee);
    const w = await openWitness({ ...baseW(p), C, seq: 0n, paramsVersion: BigInt(m.paramsVersion), bandLo: band.lo, bandHi: band.hi, lo: range.lo, hi: range.hi, Fmax: fmax, maintBps: BigInt(m.maintBps), maxLev: BigInt(m.maxLev), maxNotional: big(m.maxNotional) });
    const cm = await commitment(p.posSecret, p.side, p.N, p.salt);
    const memo = sealMemo(p.memoKey, p.account, { side: p.side, N: p.N, tierIndex: p.tierIndex, widthBps: p.widthBps });
    const proof = await prove("open", w, files("open"));
    const ixs = await requestOpenIx(p.prog, { ...acct(p), ownerUsdc: p.usdc, commitment: be32(cm), tierIndex: p.tierIndex, bandLo: band.lo, bandHi: band.hi, lo: range.lo, hi: range.hi, proof, memo });
    record("request_open", "as sent today (owner, 400k budget)", 1, await sendLegacy(ixs, [p.t]));
    const a = await getAcct(p.account);
    lastRequestSlot = Math.max(lastRequestSlot, Number(a.requestSlot));
  }
  const rentAccount = (await conn.getAccountInfo(pos[0].account));
  const rent = { zkAccountBytes: rentAccount.data.length, zkAccountLamports: rentAccount.lamports, zkAccountRentExempt: await conn.getMinimumBalanceForRentExemption(rentAccount.data.length) };

  // ---- fill_open ----------------------------------------------------------------------------------------------------------------
  step("fill_open: singles, a legacy batch, a v1 batch (keeper signs)");
  await setMark(100.2, "as sent today (authority)");
  await waitSlot(lastRequestSlot + 6);
  const fillOpen = async (p) => fillOpenIx(keeperProg, { ...acct(p), filler: keeper.publicKey, usdcMint: mint, ownerUsdc: p.usdc });
  const split = (list) => { const h = Math.ceil(list.length / 2); return [list.slice(0, h), list.slice(h)]; };
  const fillSet = pos.slice(2);
  const [fLegacy, fV1] = split(fillSet);
  record("fill_open", "as sent today (keeper, no budget ix)", 1, await sendLegacy(await fillOpen(pos[0]), [keeper]));
  record("fill_open", "single, v1", 1, await sendV1(await fillOpen(pos[1]), [keeper]));
  {
    const ixs = (await Promise.all(fLegacy.map(fillOpen))).flat();
    const fit = chunkIxsBySize(keeper.publicKey, [budgetIx(CU_MAX), ...ixs], LEGACY_MAX)[0].length - 1;
    const batch = ixs.slice(0, fit);
    record("fill_open", "batch, legacy", batch.length, await sendLegacy([budgetIx(CU_MAX), ...batch], [keeper]));
    for (const ix of ixs.slice(fit)) await sendLegacy([ix], [keeper]); // any that did not fit
  }
  record("fill_open", "batch, v1", fV1.length, await sendV1((await Promise.all(fV1.map(fillOpen))).flat(), [keeper]));
  for (const p of pos) {
    const a = await getAcct(p.account);
    if (!a.status.open) throw new Error(`position ${p.account.toBase58()} not open after the fills`);
    p.a = a;
  }

  // ---- refresh -------------------------------------------------------------------------------------------------------------------
  step("refresh: owner single; delegated single, legacy batch of 2, v1 batch");
  await setMark(101);
  m = await getMarket();
  const mark1 = big(m.markQ64);
  const refreshProof = async (p) => {
    const a = await getAcct(p.account);
    const range = rangeAround(mark1, p.widthBps);
    const iProof = big(m.fundingIndex);
    const slack = (big(m.maxRatePerHour) * big(a.refreshSlackSecs)) / 3600n;
    const Fmax = (big(m.maxRatePerHour) * big(a.rangeLifetimeSecs)) / 3600n + slack;
    const w = await refreshWitness({ ...baseW(p), C: big(a.collateral), seq: big(a.seq), paramsVersion: BigInt(a.paramsVersion), E: big(a.entryQ64), Isnap: big(a.fundingSnapshot), Inow: iProof, Fmax, lo: range.lo, hi: range.hi, maintBps: BigInt(a.maintBps) });
    return { lo: range.lo, hi: range.hi, iProof, proof: await prove("refresh", w, files("refresh")) };
  };
  record("refresh", "as sent today (owner, 400k budget)", 1, await sendLegacy(await refreshIx(pos[0].prog, { ...acct(pos[0]), ...(await refreshProof(pos[0])) }), [pos[0].t]));
  const delegated = pos.slice(1, 1 + 1 + 2 + 7); // 1 single, 2 legacy batch, 7 v1 batch
  for (const p of delegated) record("set_refresher", "as sent today (owner)", 1, await sendLegacy(await setRefresherIx(p.prog, { ...acct(p), refresher: refresher.publicKey }), [p.t]));
  const delIxs = async (p) => refreshDelegatedIx(refProg, { ...acct(p), refresher: refresher.publicKey, ...(await refreshProof(p)) });
  record("refresh_delegated", "as sent today (watchtower, 400k budget)", 1, await sendLegacy(await delIxs(delegated[0]), [refresher]));
  {
    const ixs = (await Promise.all(delegated.slice(1, 3).map(delIxs))).flatMap(withoutBudget);
    record("refresh_delegated", "batch, legacy", ixs.length, await sendLegacy([budgetIx(CU_MAX), ...ixs], [refresher]));
  }
  {
    const ixs = (await Promise.all(delegated.slice(3).map(delIxs))).flatMap(withoutBudget);
    try { record("refresh_delegated", "batch, v1", ixs.length, await sendV1(ixs, [refresher])); }
    catch (e) {
      step(`v1 batch of ${ixs.length} refreshes failed (${e.message.split("\n")[0]}); trying 6`);
      record("refresh_delegated", "batch, v1", 6, await sendV1(ixs.slice(0, 6), [refresher]), "7 did not fit");
    }
  }

  // ---- close ----------------------------------------------------------------------------------------------------------------------
  const closing = pos.slice(0, 12);
  step(`request_close x${closing.length}, fill_close singles and batches`);
  await setMark(101);
  lastRequestSlot = 0;
  for (const p of closing) {
    record("request_close", "as sent today (owner)", 1, await sendLegacy(await requestCloseIx(p.prog, acct(p)), [p.t]));
    lastRequestSlot = Math.max(lastRequestSlot, Number((await getAcct(p.account)).requestSlot));
  }
  await waitSlot(lastRequestSlot + 6);
  await setMark(101.5);
  const fillClose = (p) => fillCloseIx(keeperProg, acct(p));
  record("fill_close", "as sent today (keeper, no budget ix)", 1, await sendLegacy(await fillClose(closing[0]), [keeper]));
  record("fill_close", "single, v1", 1, await sendV1(await fillClose(closing[1]), [keeper]));
  {
    const [l, v] = split(closing.slice(2));
    record("fill_close", "batch, legacy", l.length, await sendLegacy([budgetIx(CU_MAX), ...(await Promise.all(l.map(fillClose))).flat()], [keeper]));
    record("fill_close", "batch, v1", v.length, await sendV1((await Promise.all(v.map(fillClose))).flat(), [keeper]));
  }

  // ---- settle and close_account ------------------------------------------------------------------------------------------------------
  step("settle then close_account (two transactions), and both in one transaction");
  const settleArgs = async (p) => {
    const a = await getAcct(p.account);
    const P = payout({ side: p.side, N: p.N, C: big(a.collateral), E: big(a.entryQ64), M: big(a.closeMarkQ64), Iclose: big(a.closeIndex), Isnap: big(a.fundingSnapshot), maxPayoutMult: BigInt(a.maxPayoutMult) });
    const w = await settleWitness({ ...baseW(p), C: big(a.collateral), seq: big(a.seq), paramsVersion: BigInt(a.paramsVersion), E: big(a.entryQ64), M: big(a.closeMarkQ64), Isnap: big(a.fundingSnapshot), Iclose: big(a.closeIndex), P, maxPayoutMult: BigInt(a.maxPayoutMult), dest: p.usdc });
    return { ...acct(p), dest: p.usdc, p: P, proof: await prove("settle", w, files("settle")) };
  };
  record("settle", "as sent today (owner, 400k budget)", 1, await sendLegacy(await settleIx(pos[0].prog, await settleArgs(pos[0])), [pos[0].t]));
  record("close_account", "as sent today (owner, Reclaim button)", 1, await sendLegacy(await closeAccountIx(pos[0].prog, acct(pos[0])), [pos[0].t]));
  {
    const ixs = [...(await settleIx(pos[1].prog, await settleArgs(pos[1]))), ...(await closeAccountIx(pos[1].prog, acct(pos[1])))];
    record("settle + close_account", "one legacy transaction (owner, 400k budget, PR 1)", 1, await sendLegacy(ixs, [pos[1].t]));
    if (await conn.getAccountInfo(pos[1].account)) throw new Error("settle + close_account left the account open");
  }

  // ---- out of range: mark_out_of_range and forfeit --------------------------------------------------------------------------------------
  const oor = pos.slice(12);
  step(`mark_out_of_range and forfeit x${oor.length} (mark moved to 150, outside every range; forfeits scan a full ring)`);
  await setMark(150);
  const markIx = (p) => markOutOfRangeIx(keeperProg, acct(p));
  const forfeit = (p) => forfeitIx(keeperProg, { ...acct(p), keeperUsdc });
  const [ml, mv] = split(oor.slice(2));
  record("mark_out_of_range", "as sent today (keeper, no budget ix)", 1, await sendLegacy(await markIx(oor[0]), [keeper]));
  record("mark_out_of_range", "single, v1", 1, await sendV1(await markIx(oor[1]), [keeper]));
  record("mark_out_of_range", "batch, legacy", ml.length, await sendLegacy([budgetIx(CU_MAX), ...(await Promise.all(ml.map(markIx))).flat()], [keeper]));
  record("mark_out_of_range", "batch, v1", mv.length, await sendV1((await Promise.all(mv.map(markIx))).flat(), [keeper]));
  // Worst case for forfeit's ring scan: the ring holds the 150 mark posted before the clocks started (its oldest entry, so the ring
  // still reaches every clock's start) and MARK_RING_LEN - 1 more out-of-range marks posted after, one per slot (an unchanged mark is
  // always accepted). Every forfeit then scans the whole ring. No mark is posted after these, or the oldest entry would drop out.
  for (let i = 0; i < MARK_RING_LEN - 1; i++) {
    const s0 = await conn.getSlot("confirmed");
    await waitSlot(s0 + 1);
    await setMark(150);
  }
  let since = 0;
  for (const p of oor) since = Math.max(since, Number((await getAcct(p.account)).outOfRangeSince));
  await waitSlot(since + Number(params.graceSlots) + 1);
  record("forfeit", "as sent today (keeper, no budget ix)", 1, await sendLegacy(await forfeit(oor[0]), [keeper]));
  record("forfeit", "single, v1", 1, await sendV1(await forfeit(oor[1]), [keeper]));
  record("forfeit", "batch, legacy", ml.length, await sendLegacy([budgetIx(CU_MAX), ...(await Promise.all(ml.map(forfeit))).flat()], [keeper]));
  record("forfeit", "batch, v1", mv.length, await sendV1((await Promise.all(mv.map(forfeit))).flat(), [keeper]));
  for (const p of oor) if (!(await getAcct(p.account)).status.forfeited) throw new Error(`position ${p.account.toBase58()} not forfeited`);

  // ---- market upkeep ----------------------------------------------------------------------------------------------------------------------
  record("crank_funding", "as sent today (anyone)", 1, await sendLegacy(await crankFundingIx(keeperProg, { marketId: MID }), [keeper]));

  // ---- request_open with an insurance top-up ----------------------------------------------------------------------------------------
  // The heaviest open: the LP is a few USDC short of the reserve the new position adds, so request_open lends from insurance first
  // (ZKP-09). pos[0]'s account was closed above, so it opens again at seq 0.
  {
    step("request_open with an insurance top-up (LP withdrawn to just under the reserve the open adds)");
    m = await getMarket();
    const liability = big(m.tiers[0]) * BigInt(m.maxPayoutMult);
    const spare = big(m.insurance) - 10n * big(m.keeperReward);
    const short = spare < 5_000_000n ? spare : 5_000_000n;
    if (short < 1n) throw new Error(`insurance holds too little to lend (${m.insurance})`);
    const target = big(m.liablePayoutTotal) + liability - short;
    await sendLegacy(await lpWithdrawIx(authProg, { marketId: MID, authority: authority.publicKey, destination: atas.get(authority.publicKey.toBase58()), amount: big(m.lpCapital) - target }), [authority]);
    const p = pos[0];
    const markNow = big(m.markQ64);
    const bandNow = rangeAround(markNow, m.bandBps), range = rangeAround(markNow, p.widthBps);
    const C = big(m.tiers[p.tierIndex]) - big(m.openFee);
    const w = await openWitness({ ...baseW(p), C, seq: 0n, paramsVersion: BigInt(m.paramsVersion), bandLo: bandNow.lo, bandHi: bandNow.hi, lo: range.lo, hi: range.hi, Fmax: fmax, maintBps: BigInt(m.maintBps), maxLev: BigInt(m.maxLev), maxNotional: big(m.maxNotional) });
    const cm = await commitment(p.posSecret, p.side, p.N, p.salt);
    const memo = sealMemo(p.memoKey, p.account, { side: p.side, N: p.N, tierIndex: p.tierIndex, widthBps: p.widthBps });
    const proof = await prove("open", w, files("open"));
    const ixs = await requestOpenIx(p.prog, { ...acct(p), ownerUsdc: p.usdc, commitment: be32(cm), tierIndex: p.tierIndex, bandLo: bandNow.lo, bandHi: bandNow.hi, lo: range.lo, hi: range.hi, proof, memo });
    record("request_open", "with an insurance top-up (owner, 400k budget)", 1, await sendLegacy(ixs, [p.t]));
    const ext = await authProg.account.zkMarketExt.fetch(marketExtPda(programId, market));
    if (big(ext.insLent) === 0n) throw new Error("the top-up did not run");
  }

  // ---- fill_open refunding into a new claim account ------------------------------------------------------------------------------
  // The heaviest fill: the fill price is outside the open's band, so the open is refunded, and the owner's token account is gone, so
  // the refund creates their claim account. pos[1]'s account was closed above, so it opens again at seq 0.
  {
    step("fill_open refunding into a new claim account (mark moved out of the band, owner's token account closed)");
    const p = pos[1];
    // The top-up above left the LP at the reserve: put capital back so this open passes the reserve check.
    await authProg.methods.lpDeposit(bn(10_000_000_000)).accountsPartial({
      depositor: authority.publicKey, market, vault: vaultPda(programId, market), depositorUsdc: atas.get(authority.publicKey.toBase58()), tokenProgram: TOKEN_PROGRAM_ID,
    }).signers([authority]).rpc();
    m = await getMarket();
    const markNow = big(m.markQ64);
    const bandNow = rangeAround(markNow, m.bandBps), range = rangeAround(markNow, p.widthBps);
    const C = big(m.tiers[p.tierIndex]) - big(m.openFee);
    const w = await openWitness({ ...baseW(p), C, seq: 0n, paramsVersion: BigInt(m.paramsVersion), bandLo: bandNow.lo, bandHi: bandNow.hi, lo: range.lo, hi: range.hi, Fmax: fmax, maintBps: BigInt(m.maintBps), maxLev: BigInt(m.maxLev), maxNotional: big(m.maxNotional) });
    const cm = await commitment(p.posSecret, p.side, p.N, p.salt);
    const memo = sealMemo(p.memoKey, p.account, { side: p.side, N: p.N, tierIndex: p.tierIndex, widthBps: p.widthBps });
    const proof = await prove("open", w, files("open"));
    await sendLegacy(await requestOpenIx(p.prog, { ...acct(p), ownerUsdc: p.usdc, commitment: be32(cm), tierIndex: p.tierIndex, bandLo: bandNow.lo, bandHi: bandNow.hi, lo: range.lo, hi: range.hi, proof, memo }), [p.t]);
    // The first mark after the request is 2% up, outside the 1% band: the fill refunds.
    await setMark(Number(markNow * 102n / 100n) / 2 ** 64);
    // Empty and close the owner's token account, so the refund has to go to a new claim account.
    const bal = BigInt((await conn.getTokenAccountBalance(p.usdc)).value.amount);
    const authUsdc = atas.get(authority.publicKey.toBase58());
    await sendLegacy([createTransferInstruction(p.usdc, authUsdc, p.t.publicKey, bal), createCloseAccountInstruction(p.usdc, p.t.publicKey, p.t.publicKey)], [p.t]);
    await waitSlot(Number((await getAcct(p.account)).requestSlot) + Number(params.fillDelaySlots) + 1);
    record("fill_open", "refund into a new claim account (keeper, no budget ix)", 1, await sendLegacy(await fillOpenIx(keeperProg, { ...acct(p), filler: keeper.publicKey, usdcMint: mint, ownerUsdc: p.usdc }), [keeper]));
    const a = await getAcct(p.account);
    if (!a.status.done) throw new Error(`expected a refund (Done), got ${JSON.stringify(a.status)}`);
    if (!(await conn.getAccountInfo(claimPda(programId, market, p.t.publicKey)))) throw new Error("the refund did not create the claim account");
  }

  // ---- how many fit in one transaction ---------------------------------------------------------------------------------------------------
  // Built for made-up owners (only addresses are derived), so every action brings its own position and owner accounts, as on devnet.
  step("capacity: how many of each action fit in one legacy and one v1 transaction");
  const fake = Array.from({ length: 80 }, () => ({ owner: Keypair.generate().publicKey, usdc: Keypair.generate().publicKey }));
  const perActionCu = (action) => {
    const b = rows.filter((r) => r.action === action && r.how.startsWith("batch")).map((r) => r.cuPerAction);
    return b.length ? Math.max(...b) : Math.max(...rows.filter((r) => r.action === action).map((r) => r.cuPerAction));
  };
  const builders = {
    fill_open: (f) => fillOpenIx(keeperProg, { marketId: MID, owner: f.owner, accountId: 1n, filler: keeper.publicKey, usdcMint: mint, ownerUsdc: f.usdc }),
    fill_close: (f) => fillCloseIx(keeperProg, { marketId: MID, owner: f.owner, accountId: 1n }),
    mark_out_of_range: (f) => markOutOfRangeIx(keeperProg, { marketId: MID, owner: f.owner, accountId: 1n }),
    forfeit: (f) => forfeitIx(keeperProg, { marketId: MID, owner: f.owner, accountId: 1n, keeperUsdc }),
    refresh_delegated: async (f) => withoutBudget(await refreshDelegatedIx(refProg, { marketId: MID, owner: f.owner, accountId: 1n, refresher: refresher.publicKey, lo: 1n << 70n, hi: 1n << 71n, iProof: 1n << 60n, proof: { a: new Uint8Array(64).fill(7), b: new Uint8Array(128).fill(7), c: new Uint8Array(64).fill(7) } })),
  };
  const capacity = {};
  for (const [action, mk] of Object.entries(builders)) {
    const payer = action === "refresh_delegated" ? refresher : keeper;
    const ixs = [];
    for (const f of fake) ixs.push(...withoutBudget(await mk(f)));
    const cu = perActionCu(action);
    const legacyBySize = chunkIxsBySize(payer.publicKey, [budgetIx(CU_MAX), ...ixs], LEGACY_MAX)[0].length - 1;
    let v1 = 0, v1Limit = "";
    for (let n = 1; n <= ixs.length; n++) {
      const list = ixs.slice(0, n);
      if (uniqueAccounts(payer.publicKey, list) > V1_MAX_ACCOUNTS) { v1Limit = "64 accounts"; break; }
      if (Buffer.from(await buildV1(list, [payer], CU_MAX), "base64").length > V1_MAX) { v1Limit = "4,096 bytes"; break; }
      if (n * cu > CU_MAX) { v1Limit = "1.4M compute units"; break; }
      v1 = n;
    }
    const legacy = Math.min(legacyBySize, Math.floor(CU_MAX / cu));
    capacity[action] = { cuPerAction: cu, legacy, legacyLimit: legacy < legacyBySize ? "1.4M compute units" : "1,232 bytes", v1, v1Limit };
    step(`${action}: ${legacy} per legacy transaction (${capacity[action].legacyLimit}), ${v1} per v1 (${v1Limit})`);
  }

  const out = {
    measured: new Date().toISOString(),
    where: "local solana-test-validator (not devnet)",
    validator: version, features,
    program: { so: path.relative(path.resolve(path.dirname(SO), "../.."), SO), sha256: createHash("sha256").update(so).digest("hex"), bytes: so.length, elfFlags: `0x${elfFlags.toString(16)}` },
    market: "Authority-priced (set_mark); Pyth markets add the price-account read to fill_open, fill_close, mark_out_of_range and forfeit",
    rent, rows, capacity,
  };
  if (OUT) { mkdirSync(path.dirname(OUT), { recursive: true }); writeFileSync(OUT, JSON.stringify(out, null, 2) + "\n"); step(`wrote ${OUT}`); }
  else console.log(JSON.stringify(out, null, 2));
}

main().then(() => process.exit(0), (e) => { console.error(e instanceof Error ? e.stack : e); process.exit(1); });
