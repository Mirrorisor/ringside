// End-to-end ZK private perps on a local validator: client-made proofs hit the real on-chain verifier.
//   npm run test:zk-int     (not part of `npm test`; needs the devnet-feature .so, see scripts/zk-localnet.mjs)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { AnchorProvider, Wallet } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAccount } from "@solana/spl-token";
import { ed25519 } from "@noble/curves/ed25519.js";
import { BN } from "../dist/perps/anchor.js";
import {
  signInMessage, deriveKeys, newOpening, positionOpening, commitment, openMemo, openWitness, refreshWitness, settleWitness,
  prove, terminateProver, needsRefresh, payout, rangeAround, zkProgram, marketPda, accountPda, vaultPda,
  requestOpenIx, refreshIx, requestCloseIx, settleIx, closeAccountIx, setMarkIx, initMarketExtIx,
} from "../dist/zk/index.js";
import { runOnce, usdToMarkQ64, scanZk, runPass, sendMarks, planMarkSteps } from "../dist/zk/keeper.js";
import { startLocalnet, fundedKeypair, setupUsdc, IDL } from "../scripts/zk-localnet.mjs";

const idl = JSON.parse(readFileSync(IDL, "utf8"));
const build = new URL("../../zk/build/", import.meta.url).pathname;
const files = (c) => ({ wasm: `${build}${c}_js/${c}.wasm`, zkey: `${build}${c}_final.zkey` });
const big = (x) => BigInt(x.toString());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (m) => console.info(`[zk-int] ${m}`);
const be32 = (x) => Uint8Array.from(Buffer.from(BigInt(x).toString(16).padStart(64, "0"), "hex"));

// ---- capture everything that leaves this process (fetch bodies, console output) --------------------------------------------------
const captured = [];   // strings: request bodies, console lines
const capturedBin = []; // decoded transaction bytes of every sendTransaction
const note = (s) => { captured.push(s); };
function record(body) {
  if (body == null) return;
  const s = typeof body === "string" ? body : Buffer.isBuffer(body) || body instanceof Uint8Array ? Buffer.from(body).toString("latin1") : String(body);
  note(s);
  try {
    const j = JSON.parse(s);
    for (const r of Array.isArray(j) ? j : [j]) {
      if (r?.method === "sendTransaction" && typeof r.params?.[0] === "string") {
        const enc = r.params[1]?.encoding ?? "base58";
        capturedBin.push(enc === "base64" ? Buffer.from(r.params[0], "base64") : Buffer.from(r.params[0], "latin1"));
      }
    }
  } catch { /* not JSON */ }
}
const realFetch = globalThis.fetch;
const capFetch = (url, init) => { record(init?.body); return realFetch(url, init); };
const logs = {};
for (const k of ["log", "info", "warn", "error", "debug"]) {
  logs[k] = console[k];
  console[k] = (...a) => { note(a.map((x) => (typeof x === "string" ? x : (() => { try { return JSON.stringify(x, (_, v) => (typeof v === "bigint" ? v.toString() : v)); } catch { return String(x); } })())).join(" ")); logs[k](...a); };
}
globalThis.fetch = capFetch;

function forbiddenNeedles(items) {
  const out = [];
  for (const [label, v, width] of items) {
    const b = BigInt(v);
    out.push([`${label} decimal`, b.toString()], [`${label} hex`, b.toString(16).padStart(width * 2, "0")], [`${label} hex(unpadded)`, "0x" + b.toString(16)]);
  }
  return out;
}
function byteNeedles(items) {
  const out = [];
  for (const [label, v, width] of items) {
    const be = Buffer.from(BigInt(v).toString(16).padStart(width * 2, "0"), "hex");
    out.push([`${label} BE bytes`, be], [`${label} LE bytes`, Buffer.from(be).reverse()]);
  }
  return out;
}
/** Returns the list of leaks: every needle found in a captured string or decoded transaction. */
function scan(secrets) {
  const hits = [];
  const text = captured.join("\n");
  for (const [label, n] of forbiddenNeedles(secrets)) if (text.includes(n)) hits.push(`${label} in text`);
  for (const [label, n] of byteNeedles(secrets)) {
    if (capturedBin.some((b) => b.includes(n))) hits.push(`${label} in tx bytes`);
    if (Buffer.from(text, "latin1").includes(n)) hits.push(`${label} in text bytes`);
  }
  return hits;
}

// ---- page logic (what the pilot page will do while open) -----------------------------------------------------------------------
async function main() {
  step("starting validator");
  const net = await startLocalnet();
  const { url, programId } = net;
  const cleanup = async () => { await terminateProver(); await net.stop(); };
  try {
    await run(url, programId, net.admin);
  } finally {
    globalThis.fetch = realFetch;
    for (const k of Object.keys(logs)) console[k] = logs[k];
    await cleanup();
  }
}

async function run(url, programId, admin) {
  const conn = new Connection(url, { commitment: "confirmed", fetch: capFetch });
  const send = async (ixs, signers) => {
    try { return await sendAndConfirmTransaction(conn, new Transaction().add(...ixs), signers, { commitment: "confirmed" }); }
    catch (e) { throw new Error(`tx failed: ${e.message?.split("\n")[0]}\n${(e.logs ?? e.transactionLogs ?? []).join("\n")}`); }
  };
  const progFor = (kp) => zkProgram(new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" }), programId, idl);

  const authority = await fundedKeypair(conn, 20);
  const trader = await fundedKeypair(conn, 5);
  const keeper = await fundedKeypair(conn, 5);
  const stranger = await fundedKeypair(conn, 5);
  const { mint, atas } = await setupUsdc(conn, authority, [
    [authority.publicKey, 200_000_000_000n], [trader.publicKey, 1_000_000_000n], [keeper.publicKey, 0n], [stranger.publicKey, 0n],
  ]);
  const traderUsdc = atas.get(trader.publicKey.toBase58());
  const keeperUsdc = atas.get(keeper.publicKey.toBase58());
  const MID = 1;
  const market = marketPda(programId, MID);
  const authProg = progFor(authority), traderProg = progFor(trader), keeperProg = progFor(keeper);
  // OC-04: set_mark moves at most 1% per slot elapsed (20% per update). Step towards the target, waiting out the slots each step needs.
  const setMark = async (usd) => {
    for (let i = 0; i < 20; i++) {
      const m = await authProg.account.zkMarket.fetch(market);
      const cur = BigInt(m.markQ64.toString()), target = usdToMarkQ64(usd);
      const next = cur === 0n ? target : planMarkSteps(cur, target)[0];
      if (next === undefined) return;
      if (cur !== 0n) { const diff = next > cur ? next - cur : cur - next; const need = Number((diff * 10_000n + cur * 100n - 1n) / (cur * 100n)); await waitSlot(Number(m.markSlot.toString()) + Math.max(1, need)); }
      await send(await setMarkIx(authProg, { marketId: MID, authority: authority.publicKey, markQ64: next }), [authority]);
      if (next === target) return;
    }
    throw new Error("setMark: target not reached");
  };
  const waitSlot = async (target) => { while ((await conn.getSlot("confirmed")) < target) await sleep(150); };
  const getMarket = async () => authProg.account.zkMarket.fetch(market);
  const getAcct = async (a) => traderProg.account.zkAccount.fetch(a);

  step("init_market (Authority price source) + lp_deposit");
  const bn = (x) => new BN(String(x));
  const params = {
    priceSource: { authority: {} }, maxMarkAgeSlots: bn(600), ratePerHour: bn(100_000_000), maxRatePerHour: bn(100_000_000),
    rangeLifetimeSecs: bn(86_400), rangeWidthsBps: [1500, 2500, 4000], graceSlots: bn(300), fillDelaySlots: bn(5),
    claimWindowSecs: bn(604_800), settleWindowSecs: bn(2_592_000), bandBps: 100, maintBps: 1000, maxLev: 5, maxNotional: bn(50_000_000_000),
    maxPayoutMult: 10, tiers: [bn(100_000_000), bn(1_000_000_000), bn(10_000_000_000)], openFee: bn(1_000_000), closeFee: bn(500_000),
    keeperReward: bn(1_000_000), forfeitPenaltyBps: 1000, minPrivatePositions: 5, oiInsuranceMultBps: 50_000, refreshSlackSecs: bn(120),
    openWindowSlots: bn(300),
  };
  // init_market is co-signed by the program's upgrade authority (the validator loads the program with `admin` as that authority).
  const programData = PublicKey.findProgramAddressSync([programId.toBuffer()], new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111"))[0];
  await authProg.methods.initMarket(MID, params).accountsPartial({
    authority: authority.publicKey, admin: admin.publicKey, programData, market, usdcMint: mint, vault: vaultPda(programId, market), tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
  }).signers([authority, admin]).rpc();
  await send(await initMarketExtIx(authProg, { marketId: MID, authority: authority.publicKey }), [authority]);
  await authProg.methods.lpDeposit(bn(100_000_000_000)).accountsPartial({
    depositor: authority.publicKey, market, vault: vaultPda(programId, market), depositorUsdc: atas.get(authority.publicKey.toBase58()), tokenProgram: TOKEN_PROGRAM_ID,
  }).signers([authority]).rpc();

  // ---- keys (trader's wallet signs the sign-in message; node stands in for the browser wallet) -------------------------------------
  const msg = signInMessage(programId, "devnet");
  const signature = ed25519.sign(msg, trader.secretKey.slice(0, 32));
  const { masterSecret, memoKey } = await deriveKeys(signature);
  const accountId = 1n;
  const account = accountPda(programId, market, trader.publicKey, accountId);
  const side = 0, N = 187_654_321n, tierIndex = 0, widthBps = 1500;
  const { memo, posSecret, salt, commitment: cm } = await newOpening({ masterSecret, memoKey }, account, { side, N, tierIndex, widthBps });
  const secrets = [["masterSecret", masterSecret, 32], ["posSecret", posSecret, 32], ["salt", salt, 32], ["N", N, 8]];
  assert.deepEqual(scan(secrets), [], "nothing has leaked before the secrets are used");
  // the scanner must catch a planted leak (guards against a vacuous pass)
  note(`oops ${posSecret.toString()}`);
  assert.ok(scan(secrets).length > 0, "scanner detects a planted secret");
  captured.pop();

  // ---- open: client proves in node, the program verifies --------------------------------------------------------------------------
  step("open: set_mark 100.37, prove open in node, request_open");
  await setMark(100.37);
  let m = await getMarket();
  const mark0 = big(m.markQ64);
  const band = rangeAround(mark0, m.bandBps);
  const range0 = rangeAround(mark0, widthBps);
  const tier = big(m.tiers[tierIndex]);
  const C = tier - big(m.openFee);
  const fmax = (big(m.maxRatePerHour) * big(m.rangeLifetimeSecs)) / 3600n;
  const base = { posSecret, salt, side, N, C, account, owner: trader.publicKey, seq: 0n, paramsVersion: BigInt(m.paramsVersion) };
  const openW = await openWitness({ ...base, bandLo: band.lo, bandHi: band.hi, lo: range0.lo, hi: range0.hi, Fmax: fmax, maintBps: BigInt(m.maintBps), maxLev: BigInt(m.maxLev), maxNotional: big(m.maxNotional) });
  const openProof = await prove("open", openW, files("open"));
  // control: the on-chain verifier really checks (a corrupted proof is rejected, atomically)
  const bad = { ...openProof, c: Uint8Array.from(openProof.c, (v, i) => (i === 31 ? v ^ 1 : v)) };
  await assert.rejects(
    send(await requestOpenIx(traderProg, {
      marketId: MID, owner: trader.publicKey, accountId, ownerUsdc: traderUsdc, commitment: be32(cm), tierIndex,
      bandLo: band.lo, bandHi: band.hi, lo: range0.lo, hi: range0.hi, proof: bad, memo,
    }), [trader]),
    /BadProof|InvalidProof|Proof|custom program error|invalid/i,
  );
  await send(await requestOpenIx(traderProg, {
    marketId: MID, owner: trader.publicKey, accountId, ownerUsdc: traderUsdc, commitment: be32(cm), tierIndex,
    bandLo: band.lo, bandHi: band.hi, lo: range0.lo, hi: range0.hi, proof: openProof, memo,
  }), [trader]);
  let a = await getAcct(account);
  assert.deepEqual(Object.keys(a.status), ["pendingOpen"]);
  step("open proof accepted on chain (request_open)");

  step("keeper fills the open");
  // multi-market path: batched set_mark, one program scan (a missing market id is skipped, not fatal), then the pass
  assert.equal(await sendMarks(conn, authProg, authority, [{ marketId: MID, markQ64: usdToMarkQ64(100.61) }]), 1);
  await waitSlot(Number(a.requestSlot) + 5 + 2);
  const zscan = await scanZk(conn, keeperProg, [MID, 4242]);
  assert.deepEqual(zscan.missing, [4242]);
  assert.equal(zscan.markets.get(MID).authority.toBase58(), authority.publicKey.toBase58());
  assert.equal(zscan.accounts.get(MID).length, 1);
  const rs = await runPass(conn, keeperProg, zscan, keeper, { log: (s) => console.info(`[keeper] ${s}`) });
  const r1 = rs.get(MID);
  assert.ok(r1.sent >= 1 && r1.failed === 0, `keeper fill: ${JSON.stringify(r1)}`);
  a = await getAcct(account);
  assert.deepEqual(Object.keys(a.status), ["open"]);
  const E = big(a.entryQ64);
  assert.equal(E, usdToMarkQ64(100.61));

  // ---- second device + wrong wallet (recover from chain alone) ------------------------------------------------------------------
  step("second device: re-derive from the same signature, scan by owner, open memo");
  const sig2 = ed25519.sign(msg, trader.secretKey.slice(0, 32));
  const dev2 = await deriveKeys(sig2);
  assert.equal(dev2.masterSecret, masterSecret);
  const mine = await traderProg.account.zkAccount.all([{ memcmp: { offset: 8 + 32, bytes: trader.publicKey.toBase58() } }]);
  assert.equal(mine.length, 1);
  const onchain = mine[0].account;
  const plain = openMemo(dev2.memoKey, mine[0].publicKey, Uint8Array.from(onchain.memo));
  assert.ok(plain, "memo decrypts on the second device");
  assert.deepEqual({ side: plain.side, N: plain.N, tierIndex: plain.tierIndex, widthBps: plain.widthBps }, { side, N, tierIndex, widthBps });
  const sec2 = await positionOpening(dev2, mine[0].publicKey, Uint8Array.from(onchain.memo));
  const cm2 = await commitment(sec2.posSecret, plain.side, plain.N, sec2.salt);
  assert.deepEqual(Array.from(be32(cm2)), Array.from(onchain.commitment), "recomputed commitment equals the on-chain one");
  const strangerSig = ed25519.sign(msg, stranger.secretKey.slice(0, 32));
  const other = await deriveKeys(strangerSig);
  assert.equal(openMemo(other.memoKey, account, Uint8Array.from(onchain.memo)), null, "a different wallet cannot open the memo");

  // ---- price moves: page logic refreshes at the same width ------------------------------------------------------------------------
  step("set_mark 112 -> page logic decides to refresh -> prove refresh with i_proof = funding_index");
  await setMark(112);
  m = await getMarket();
  const now = Number((await conn.getBlockTime(await conn.getSlot("confirmed"))) ?? Math.floor(Date.now() / 1000));
  assert.equal(needsRefresh({ mark: big(m.markQ64), lo: big(a.lo), hi: big(a.hi), rangeExpiry: Number(a.rangeExpiry), now }), true);
  m = await getMarket();
  const mark1 = big(m.markQ64);
  const range1 = rangeAround(mark1, plain.widthBps);
  const iProof = big(m.fundingIndex);
  const slack = (big(m.maxRatePerHour) * big(a.refreshSlackSecs)) / 3600n;
  const fmaxRefresh = (big(m.maxRatePerHour) * big(a.rangeLifetimeSecs)) / 3600n + slack;
  const refW = await refreshWitness({
    ...base, C: big(a.collateral), seq: big(a.seq), paramsVersion: BigInt(a.paramsVersion),
    E, Isnap: big(a.fundingSnapshot), Inow: iProof, Fmax: fmaxRefresh, lo: range1.lo, hi: range1.hi, maintBps: BigInt(a.maintBps),
  });
  const refProof = await prove("refresh", refW, files("refresh"));
  await send(await refreshIx(traderProg, { marketId: MID, owner: trader.publicKey, accountId, lo: range1.lo, hi: range1.hi, iProof, proof: refProof }), [trader]);
  a = await getAcct(account);
  assert.equal(big(a.lo), range1.lo);
  assert.equal(big(a.hi), range1.hi);
  assert.equal(Number(a.seq), 2);
  assert.equal(needsRefresh({ mark: mark1, lo: big(a.lo), hi: big(a.hi), rangeExpiry: Number(a.rangeExpiry), now }), false);
  step("refresh proof accepted on chain");

  // ---- close ------------------------------------------------------------------------------------------------------------------------
  step("request_close, set_mark 113.2, keeper fills the close");
  await setMark(112);
  await send(await requestCloseIx(traderProg, { marketId: MID, owner: trader.publicKey, accountId, accountCreatedSlot: BigInt((await traderProg.account.zkAccount.fetch(account)).createdSlot.toString()) }), [trader]);
  a = await getAcct(account);
  await setMark(113.2);
  await waitSlot(Number(a.requestSlot) + 5 + 2);
  const r2 = await runOnce(conn, keeperProg, MID, keeper, { keeperUsdc, log: (s) => console.info(`[keeper] ${s}`) });
  assert.ok(r2.sent >= 1 && r2.failed === 0, `keeper close: ${JSON.stringify(r2)}`);
  a = await getAcct(account);
  assert.deepEqual(Object.keys(a.status), ["closed"]);

  step("settle: client computes P (same maths as zk/spec/math.mjs), proves, program verifies");
  const P = payout({ side, N, C: big(a.collateral), E, M: big(a.closeMarkQ64), Iclose: big(a.closeIndex), Isnap: big(a.fundingSnapshot), maxPayoutMult: BigInt(a.maxPayoutMult) });
  assert.ok(P > 0n);
  const setW = await settleWitness({
    ...base, C: big(a.collateral), seq: big(a.seq), paramsVersion: BigInt(a.paramsVersion),
    E, M: big(a.closeMarkQ64), Isnap: big(a.fundingSnapshot), Iclose: big(a.closeIndex), P, maxPayoutMult: BigInt(a.maxPayoutMult), dest: traderUsdc,
  });
  const setProof = await prove("settle", setW, files("settle"));
  const before = (await getAccount(conn, traderUsdc)).amount;
  await send(await settleIx(traderProg, { marketId: MID, owner: trader.publicKey, accountId, dest: traderUsdc, p: P, proof: setProof }), [trader]);
  const after = (await getAccount(conn, traderUsdc)).amount;
  const fee = big(a.closeFee) < P ? big(a.closeFee) : P;
  assert.equal(after - before, P - fee, "payout received");
  a = await getAcct(account);
  assert.deepEqual(Object.keys(a.status), ["done"]);

  step("close_account");
  await send(await closeAccountIx(traderProg, { marketId: MID, owner: trader.publicKey, accountId, accountCreatedSlot: BigInt((await traderProg.account.zkAccount.fetch(account)).createdSlot.toString()) }), [trader]);
  assert.equal(await traderProg.account.zkAccount.fetchNullable(account), null);

  // ---- Review Focus 1: nothing secret left the device ---------------------------------------------------------------------------
  step(`scanning ${captured.length} captured strings and ${capturedBin.length} transactions for secrets`);
  assert.ok(captured.length > 50 && capturedBin.length > 5, "capture actually saw traffic");
  assert.deepEqual(scan(secrets), [], "no masterSecret / posSecret / salt / N in any request body, transaction or console output");
  console.info(`[zk-int] PASS: open P=${P} (paid ${P - fee}), entry ${E}, close ${big(a.closeMarkQ64)}`);
}

main().then(() => process.exit(0), (e) => { console.error(e instanceof Error ? e.stack : e); process.exit(1); });
