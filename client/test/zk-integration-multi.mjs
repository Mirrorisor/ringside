// End-to-end ZK private perps on a local validator, MULTI-MARKET + FAUCET:
//   market 1 = SOL (major tier, price from a stub Hyperliquid), market 2 = a memecoin (memecoin tier, price from a stub paper API);
//   a fresh wallet claims from the in-process faucet, opens on the memecoin market at exactly maxLeverage(), one keeper pass
//   (one scan, one batched set_mark tx for both markets) fills it, then close, settle. Secrets scan as in zk-integration.mjs.
//   npm run test:zk-int-multi   (needs the devnet-feature .so: set ZK_LOCALNET_SO to the v0 build, see scripts/zk-localnet.mjs)
import assert from "node:assert/strict";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AnchorProvider, Wallet } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { getAccount, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  signInMessage, deriveKeys, newOpening, openWitness, settleWitness, prove, terminateProver, payout, rangeAround,
  zkProgram, marketPda, accountPda, setMarkIx, requestOpenIx, requestCloseIx, settleIx, closeAccountIx,
} from "../dist/zk/index.js";
import { maxLeverage, openLeverageCap, openOk } from "../dist/zk/math.js";
import { usdToMarkQ64, scanZk, runPass, fetchMarkets, MultiMarkBot, defaultFeeds, sendMarks } from "../dist/zk/keeper.js";
import { paperUsd } from "../dist/zk/sources.js";
import { Faucet, CLAIM_USDC, CLAIM_SOL } from "../dist/zk/faucet.js";
import { createFaucetServer, solanaFaucetChain } from "../dist/zk/faucet-server.js";
import { claimMessage, utcDay } from "../dist/zk/faucet-claim.js";
import { startLocalnet, fundedKeypair, setupUsdc, IDL } from "../scripts/zk-localnet.mjs";

const idl = JSON.parse(readFileSync(IDL, "utf8"));
const here = path.dirname(new URL(import.meta.url).pathname);
const build = new URL("../../zk/build/", import.meta.url).pathname;
const files = (c) => ({ wasm: `${build}${c}_js/${c}.wasm`, zkey: `${build}${c}_final.zkey` });
const big = (x) => BigInt(x.toString());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (m) => console.info(`[zk-int-multi] ${m}`);
const be32 = (x) => Uint8Array.from(Buffer.from(BigInt(x).toString(16).padStart(64, "0"), "hex"));

// ---- capture everything that leaves this process (fetch bodies, console output) --------------------------------------------------
const captured = [];    // strings: request bodies, console lines
const capturedBin = []; // decoded transaction bytes of every sendTransaction
const rpcLog = [];      // every JSON-RPC method sent, in order
const note = (s) => { captured.push(s); };
function record(body) {
  if (body == null) return;
  const s = typeof body === "string" ? body : Buffer.isBuffer(body) || body instanceof Uint8Array ? Buffer.from(body).toString("latin1") : String(body);
  note(s);
  try {
    const j = JSON.parse(s);
    for (const r of Array.isArray(j) ? j : [j]) {
      if (typeof r?.method === "string") rpcLog.push(r.method);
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
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const b58 = (u8) => { let n = 0n; for (const b of u8) n = (n << 8n) | BigInt(b); let o = ""; while (n > 0n) { o = B58[Number(n % 58n)] + o; n /= 58n; } for (const b of u8) { if (b === 0) o = "1" + o; else break; } return o; };
/** Key material held as bytes (memoKey, keypair secret keys): [label, bytes]. Registered once known; scanned in every encoding below. */
const keyBytes = [];
function keyNeedles() {
  const out = [];
  for (const [label, k] of keyBytes) {
    const b = Buffer.from(k);
    out.push([`${label} base64`, b.toString("base64")], [`${label} base64url`, b.toString("base64url")], [`${label} base58`, b58(k)], [`${label} hex`, b.toString("hex")],
      [`${label} json-array`, JSON.stringify(Array.from(k))], [`${label} comma-list`, Array.from(k).join(",")]);
  }
  return out;
}
/** Returns the list of leaks: every needle found in a captured string or decoded transaction. */
function scan(secrets) {
  const hits = [];
  const text = captured.join("\n");
  for (const [label, n] of keyNeedles()) if (text.includes(n)) hits.push(`${label} in text`);
  for (const [label, k] of keyBytes) {
    const b = Buffer.from(k);
    if (capturedBin.some((t) => t.includes(b))) hits.push(`${label} raw bytes in tx bytes`);
    if (Buffer.from(text, "latin1").includes(b)) hits.push(`${label} raw bytes in text bytes`);
    for (const [enc, n] of [["base64", b.toString("base64")], ["base58", b58(k)], ["hex", b.toString("hex")]]) {
      if (capturedBin.some((t) => t.includes(Buffer.from(n)) )) hits.push(`${label} ${enc} in tx bytes`);
    }
  }
  for (const [label, n] of forbiddenNeedles(secrets)) if (text.includes(n)) hits.push(`${label} in text`);
  for (const [label, n] of byteNeedles(secrets)) {
    if (capturedBin.some((b) => b.includes(n))) hits.push(`${label} in tx bytes`);
    if (Buffer.from(text, "latin1").includes(n)) hits.push(`${label} in text bytes`);
  }
  return hits;
}

// ---- stub price services (local http servers) ---------------------------------------------------------------------------------------
function listen(handler) {
  return new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, "127.0.0.1", () => resolve({ server: s, url: `http://127.0.0.1:${s.address().port}` }));
  });
}
const hlAsset = (name, px) => [{ name, maxLeverage: 20, szDecimals: 2 }, { markPx: px, midPx: px, oraclePx: px, openInterest: "1000", dayNtlVlm: "1000000", funding: "0.0000125", prevDayPx: px }];

async function main() {
  step("starting validator");
  const net = await startLocalnet();
  const { url, programId } = net;
  const tmp = mkdtempSync(path.join(tmpdir(), "zk-multi-"));
  const stubs = [];
  const cleanup = async () => { await terminateProver(); for (const s of stubs) s.close(); rmSync(tmp, { recursive: true, force: true }); await net.stop(); };
  try {
    await run(url, programId, tmp, stubs, net.admin);
  } finally {
    globalThis.fetch = realFetch;
    for (const k of Object.keys(logs)) console[k] = logs[k];
    await cleanup();
  }
}

async function run(url, programId, tmp, stubs, upgradeAuthority) {
  const conn = new Connection(url, { commitment: "confirmed", fetch: capFetch });
  const send = async (ixs, signers) => {
    try { return await sendAndConfirmTransaction(conn, new Transaction().add(...ixs), signers, { commitment: "confirmed" }); }
    catch (e) { throw new Error(`tx failed: ${e.message?.split("\n")[0]}\n${(e.logs ?? e.transactionLogs ?? []).join("\n")}`); }
  };
  const progFor = (kp) => zkProgram(new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" }), programId, idl);
  // Bounded: a stalled validator (or a slot target that is never reached) fails the run in 60 s instead of hanging it.
  const waitSlot = async (target, timeoutMs = 60_000) => {
    const t0 = Date.now();
    while ((await conn.getSlot("confirmed")) < target) {
      if (Date.now() - t0 > timeoutMs) throw new Error(`timed out after ${timeoutMs / 1000} s waiting for slot ${target}`);
      await sleep(150);
    }
  };

  // authority = market authority = keeper signer (the keeper key posts the marks); faucet key holds the test USDC and SOL
  const authority = await fundedKeypair(conn, 20);
  const faucetKp = await fundedKeypair(conn, 10);
  const { mint, atas } = await setupUsdc(conn, authority, [[authority.publicKey, 1_300_000_000_000n], [faucetKp.publicKey, 5_000_000_000n]]);
  const keeperUsdc = atas.get(authority.publicKey.toBase58());
  const SOL_ID = 1, MEME_ID = 2;
  const memeMint = Keypair.generate().publicKey.toBase58(); // the paper API's mint for the memecoin
  const sources = `${SOL_ID}:hl:SOL,${MEME_ID}:paper:${memeMint}`;

  // ---- init both markets with the real init script (tier presets) -------------------------------------------------------------------
  step("init markets with scripts/zk-devnet-init.mjs (1: major tier, 2: memecoin tier)");
  const keyFile = path.join(tmp, "authority.json");
  writeFileSync(keyFile, JSON.stringify(Array.from(authority.secretKey)), { mode: 0o600 });
  const adminFile = path.join(tmp, "upgrade-authority.json"); // the deploy wallet in the runbook: a different key from the market authority
  writeFileSync(adminFile, JSON.stringify(Array.from(upgradeAuthority.secretKey)), { mode: 0o600 });
  const noAdmin = spawnSync(process.execPath, [path.join(here, "../scripts/zk-devnet-init.mjs"), "--rpc", url, "--program", programId.toBase58(), "--keypair", keyFile,
    "--mint", mint.toBase58(), "--market-id", String(MEME_ID), "--tier", "memecoin"], { encoding: "utf8", cwd: tmp });
  assert.notEqual(noAdmin.status, 0, "a market cannot be created without the upgrade authority's signature");
  assert.match(noAdmin.stderr, /upgrade authority/);
  for (const [id, tier] of [[SOL_ID, "major"], [MEME_ID, "memecoin"]]) {
    const r = spawnSync(process.execPath, [path.join(here, "../scripts/zk-devnet-init.mjs"), "--rpc", url, "--program", programId.toBase58(), "--keypair", keyFile,
      "--admin-keypair", adminFile, "--mint", mint.toBase58(), "--market-id", String(id), "--tier", tier], { encoding: "utf8", cwd: tmp });
    assert.equal(r.status, 0, `init market ${id} failed: ${(r.stderr || "").split("\n")[0]}`);
  }
  const authProg = progFor(authority);
  const mk1 = await authProg.account.zkMarket.fetch(marketPda(programId, SOL_ID));
  const mk2 = await authProg.account.zkMarket.fetch(marketPda(programId, MEME_ID));
  assert.equal(mk1.maxLev, 5);
  assert.deepEqual([mk2.maxLev, mk2.maintBps, mk2.bandBps, Number(mk2.graceSlots), Number(mk2.maxNotional), mk2.maxPayoutMult], [3, 1000, 200, 150, 3_000_000_000, 10]);
  assert.deepEqual(mk2.rangeWidthsBps, [1500, 2500, 4000]);
  assert.deepEqual(mk2.tiers.map(Number), [50_000_000, 100_000_000, 1_000_000_000]);
  assert.equal(big(mk1.lpCapital), 1_000_000_000_000n);
  assert.equal(big(mk2.lpCapital), 300_000_000_000n);

  // ---- stub Hyperliquid and stub paper API ---------------------------------------------------------------------------------------------
  const solUsd = 150;
  // memecoin: 0.0042 USD per token, 6 decimals: paper markQ64 = lamports per base unit in Q64 = usd / solUsd / 10^(dec-9)
  const memeUsd0 = 0.0042;
  const memeQ64 = (usd) => BigInt(Math.round((usd / solUsd / 10 ** (6 - 9)) * 2 ** 40)) << 24n;
  const state = { memeUsd: memeUsd0, paperDown: true, hlHits: 0, paperHits: 0, quoteAgeMs: 1500 };
  const hl = await listen((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      state.hlHits++;
      assert.equal(JSON.parse(b).type, "metaAndAssetCtxs");
      const rows = [hlAsset("BTC", "90000.0"), hlAsset("ETH", "3000.0"), hlAsset("SOL", String(solUsd.toFixed(1)))];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ universe: rows.map((r) => r[0]) }, rows.map((r) => r[1])]));
    });
  });
  const paper = await listen((req, res) => {
    state.paperHits++;
    assert.ok(req.url.startsWith("/paper/markets"));
    if (state.paperDown) { res.writeHead(503); return res.end("down"); }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ markets: [
      { mint: memeMint, markQ64: memeQ64(state.memeUsd).toString(), spotQ64: "1", decimals: 6, quoteAgeMs: state.quoteAgeMs, tradable: false },
      { mint: Keypair.generate().publicKey.toBase58(), markQ64: "5", decimals: 6, quoteAgeMs: 100, tradable: true },
    ] }));
  });
  stubs.push(hl.server, paper.server);

  // ---- the keeper pass, as keeper-cli's loop does it: ONE scan, the mark-bot tick, then runPass ----------------------------------------
  let clock = 1_000_000;
  const keeperLog = [];
  const bot = new MultiMarkBot({
    sources: (await import("../dist/zk/sources.js")).parseSources(sources), signer: authority.publicKey, log: (m) => keeperLog.push(m),
    ...defaultFeeds({ hlUrl: `${hl.url}/info`, paperUrl: paper.url }), nowMs: () => clock,
    send: async (marks) => { await sendMarks(conn, authProg, authority, marks, (m) => keeperLog.push(m)); },
  });
  const setMarkDisc = Buffer.from(idl.instructions.find((i) => i.name === "set_mark").discriminator);
  const keeperProg = authProg;
  const ids = [SOL_ID, MEME_ID];
  async function keeperPass(dtMs = 60_000) {
    clock += dtMs; // 60 s: the mark-bot's per-market interval and heartbeat elapse (marks re-post); 1 s: nothing is due, the pass only plays the markets
    const r0 = rpcLog.length, t0 = capturedBin.length;
    let sc = await scanZk(conn, keeperProg, ids);
    const tick = await bot.tick(sc.markets);
    if (tick.posted.length) { const fresh = await fetchMarkets(conn, keeperProg, ids); sc = { ...sc, markets: fresh.markets, missing: fresh.missing }; }
    const rs = await runPass(conn, keeperProg, sc, authority, { log: (m) => console.info(`[keeper] ${m}`) });
    const gpa = rpcLog.slice(r0).filter((m) => m === "getProgramAccounts").length;
    const markTxs = capturedBin.slice(t0).map((b) => Transaction.from(b))
      .map((t) => t.instructions.filter((i) => i.programId.equals(programId) && Buffer.from(i.data).subarray(0, 8).equals(setMarkDisc)).length).filter((n) => n > 0);
    return { posted: tick.posted.sort(), rs, gpa, markTxs };
  }
  const chainMark = async (id) => big((await authProg.account.zkMarket.fetch(marketPda(programId, id))).markQ64);

  step("pass 1: paper API down -> only the SOL market posts, the memecoin market is skipped (not fatal)");
  let p = await keeperPass();
  assert.deepEqual(p.posted, [SOL_ID]);
  assert.equal(p.gpa, 1);
  assert.deepEqual(p.markTxs, [1], "pass 1 sends exactly one set_mark transaction, carrying one set_mark (SOL only)");
  assert.equal(await chainMark(SOL_ID), usdToMarkQ64(solUsd));
  assert.equal(await chainMark(MEME_ID), 0n);
  assert.ok(keeperLog.some((l) => /paper service unavailable/.test(l)));
  assert.equal(state.hlHits, 1, "one Hyperliquid request per tick");

  // ---- faucet: a fresh wallet claims ----------------------------------------------------------------------------------------------------------
  step("faucet: fresh wallet claims 1,000 test USDC + 0.05 SOL over HTTP");
  const trader = Keypair.generate();
  assert.equal(await conn.getBalance(trader.publicKey), 0);
  const traderUsdc = getAssociatedTokenAddressSync(mint, trader.publicKey);
  assert.equal(await conn.getAccountInfo(traderUsdc), null, "no token account before the claim");
  const faucet = new Faucet({ chain: solanaFaucetChain(conn, faucetKp, mint), storePath: path.join(tmp, "claims.json"), pollMs: 250, log: (m) => console.info(m) });
  const fserver = createFaucetServer({ faucet, log: (m) => console.info(m) });
  await new Promise((r) => fserver.listen(0, "127.0.0.1", r));
  stubs.push(fserver);
  const faucetUrl = `http://127.0.0.1:${fserver.address().port}`;
  const claimFor = async (wallet, signer, day = utcDay(Date.now())) => {
    const sig = Buffer.from(ed25519.sign(new TextEncoder().encode(claimMessage(wallet.toBase58(), day)), signer.secretKey.slice(0, 32))).toString("base64");
    const r = await fetch(`${faucetUrl}/zk-faucet/claim`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ wallet: wallet.toBase58(), day, signature: sig }) });
    return { status: r.status, body: await r.json() };
  };
  const stranger = Keypair.generate();
  const forged = await claimFor(trader.publicKey, stranger); // another wallet's signature
  assert.equal(forged.status, 401);
  assert.equal(await conn.getBalance(trader.publicKey), 0, "a forged claim pays nothing");
  const c1 = await claimFor(trader.publicKey, trader);
  assert.equal(c1.status, 200, JSON.stringify(c1.body));
  assert.deepEqual([c1.body.usdc, c1.body.sol], [CLAIM_USDC, CLAIM_SOL]);
  assert.equal((await getAccount(conn, traderUsdc)).amount, 1_000_000_000n, "1,000 test USDC, ATA created by the faucet");
  assert.equal(await conn.getBalance(trader.publicKey), 50_000_000, "0.05 SOL");
  const c2 = await claimFor(trader.publicKey, trader);
  assert.equal(c2.status, 429);
  assert.equal(c2.body.error, "already_claimed");
  assert.equal((await getAccount(conn, traderUsdc)).amount, 1_000_000_000n, "a second claim the same day pays nothing");

  // ---- both markets get marks in ONE pass ------------------------------------------------------------------------------------------------------
  step("pass 2: paper API up -> one scan, ONE transaction carrying both set_mark instructions");
  state.paperDown = false;
  p = await keeperPass();
  assert.deepEqual(p.posted, [SOL_ID, MEME_ID]);
  assert.equal(p.gpa, 1, "exactly one getProgramAccounts scan in the pass");
  assert.deepEqual(p.markTxs, [2], "both marks in a single transaction");
  const solRow = { markQ64: memeQ64(memeUsd0).toString(), decimals: 6, quoteAgeMs: 1500 };
  const expectMeme = usdToMarkQ64(paperUsd(solRow, solUsd));
  assert.equal(await chainMark(MEME_ID), expectMeme);
  assert.ok(Math.abs(Number(expectMeme) / 2 ** 64 - memeUsd0) / memeUsd0 < 1e-9, "memecoin mark is USD x 2^64 (tradable=false does not matter)");
  assert.equal(await chainMark(SOL_ID), usdToMarkQ64(solUsd));

  // ---- keys + open at exactly max leverage on the memecoin market -------------------------------------------------------------------------------
  const MID = MEME_ID, market = marketPda(programId, MID);
  const traderProg = progFor(trader);
  const msg = signInMessage(programId, "devnet");
  const signature = ed25519.sign(msg, trader.secretKey.slice(0, 32));
  const { masterSecret, memoKey } = await deriveKeys(signature);
  const accountId = 1n;
  const account = accountPda(programId, market, trader.publicKey, accountId);
  const side = 1, tierIndex = 0, widthBps = 2500; // memecoin, 25% range, SHORT: the old entry = mark bound said 2.6x, the circuit accepts 2.4x
  let m = await authProg.account.zkMarket.fetch(market);
  const tier = big(m.tiers[tierIndex]);
  const C = tier - big(m.openFee);
  const fmaxCap = (big(m.maxRatePerHour) * big(m.rangeLifetimeSecs)) / 3600n;
  const capArgs = { side, mark: big(m.markQ64), bandBps: m.bandBps, widthBps, C, Fmax: fmaxCap, maintBps: m.maintBps, maxLev: m.maxLev, maxNotional: big(m.maxNotional) };
  const cap = openLeverageCap(capArgs);
  assert.equal(cap, 2.4, "memecoin tier, 25% range, short: 2.4x (the page's cap is the circuit's boundary)");
  assert.equal(maxLeverage(widthBps, "short", m.maintBps, m.maxLev), 2.6, "the old optimistic bound (entry = mark) would have offered 2.6x");
  const tenths = (L) => BigInt(Math.round(L * 10));
  const N = (C * tenths(cap)) / 10n;
  const { memo, posSecret, salt, commitment: cm } = await newOpening({ masterSecret, memoKey }, account, { side, N, tierIndex, widthBps });
  assert.equal(N * 10n, C * tenths(cap), "N = C x L exactly");
  for (const [label, kp] of [["faucet", faucetKp], ["authority", authority]]) {
    keyBytes.push([`${label} secretKey`, kp.secretKey], [`${label} secretKey[0..32]`, kp.secretKey.slice(0, 32)]);
  }
  keyBytes.push(["memoKey", memoKey]);
  const secrets = [["masterSecret", masterSecret, 32], ["posSecret", posSecret, 32], ["salt", salt, 32], ["N", N, 8]];
  assert.deepEqual(scan(secrets), [], "nothing has leaked before the secrets are used");
  note(`oops ${posSecret.toString()}`);
  assert.ok(scan(secrets).length > 0, "scanner detects a planted secret");
  captured.pop();
  for (const [label] of keyBytes) { // every key encoding is caught when planted (text); raw bytes when planted in a transaction buffer
    const k = keyBytes.find(([l]) => l === label)[1];
    for (const plant of [JSON.stringify(Array.from(k)), Buffer.from(k).toString("base64"), b58(k), Buffer.from(k).toString("hex")]) {
      note(`oops ${plant}`);
      assert.ok(scan(secrets).some((h) => h.startsWith(label)), `scanner catches ${label} planted as ${plant.slice(0, 6)}..`);
      captured.pop();
    }
    capturedBin.push(Buffer.concat([Buffer.from([1, 2, 3]), Buffer.from(k)]));
    assert.ok(scan(secrets).some((h) => h.startsWith(label) && /raw bytes/.test(h)), `scanner catches raw ${label} in a transaction`);
    capturedBin.pop();
    // the same key written into the transaction bytes as base64 / base58 / hex text (the scanner's other three transaction branches)
    for (const [enc, plant] of [["base64", Buffer.from(k).toString("base64")], ["base58", b58(k)], ["hex", Buffer.from(k).toString("hex")]]) {
      capturedBin.push(Buffer.concat([Buffer.from([1, 2, 3]), Buffer.from(plant), Buffer.from([4, 5])]));
      assert.ok(scan(secrets).includes(`${label} ${enc} in tx bytes`), `scanner catches ${label} as ${enc} text inside transaction bytes`);
      capturedBin.pop();
    }
  }
  assert.deepEqual(scan(secrets), [], "planted leaks removed");

  step(`open on market ${MID}: ${cap}x short, width ${widthBps} bps, C=${C}`);
  const mark0 = big(m.markQ64);
  const band = rangeAround(mark0, m.bandBps);
  const range0 = rangeAround(mark0, widthBps);
  const fmax = (big(m.maxRatePerHour) * big(m.rangeLifetimeSecs)) / 3600n;
  const base = { posSecret, salt, side, N, C, account, owner: trader.publicKey, seq: 0n, paramsVersion: BigInt(m.paramsVersion) };
  const openArgs = { bandLo: band.lo, bandHi: band.hi, lo: range0.lo, hi: range0.hi, Fmax: fmax, maintBps: BigInt(m.maintBps), maxLev: BigInt(m.maxLev), maxNotional: big(m.maxNotional) };

  // one tenth above the cap: the client check refuses it, and the prover cannot make a proof of an unhealthy range
  const over = Math.round((cap + 0.1) * 10) / 10;
  const Nover = (C * tenths(over)) / 10n;
  assert.ok(openOk({ side, N, C, ...openArgs, maintBps: m.maintBps, maxLev: m.maxLev, maxNotional: big(m.maxNotional) }), "client openOk accepts the cap");
  assert.ok(!openOk({ side, N: Nover, C, ...openArgs, maintBps: m.maintBps, maxLev: m.maxLev, maxNotional: big(m.maxNotional) }), "client openOk refuses the next tenth");
  const wOver = await openWitness({ ...base, N: Nover, ...openArgs }).then((w) => w, (e) => { throw new Error(`witness for ${over}x could not be built: ${e.message}`); });
  // the circuit's own health constraint (GeqBig inside HealthAt inside Open) fails; a missing wasm/zkey or a malformed witness would not match this
  await assert.rejects(prove("open", wOver, files("open")), (e) => /Assert Failed[\s\S]*GeqBig[\s\S]*HealthAt[\s\S]*Open_/.test(String(e?.message)), `the open circuit's health constraint rejects ${over}x`);
  // same files and witness shape, at the cap: proved below (control that the rejection is the constraint, not the setup)
  step(`${over}x is refused (client check and prover); ${cap}x proceeds`);

  const openW = await openWitness({ ...base, ...openArgs });
  const openProof = await prove("open", openW, files("open"));
  await send(await requestOpenIx(traderProg, {
    marketId: MID, owner: trader.publicKey, accountId, ownerUsdc: traderUsdc, commitment: be32(cm), tierIndex,
    bandLo: band.lo, bandHi: band.hi, lo: range0.lo, hi: range0.hi, proof: openProof, memo,
  }), [trader]);
  let a = await traderProg.account.zkAccount.fetch(account);
  assert.deepEqual(Object.keys(a.status), ["pendingOpen"]);
  step("open proof at max leverage accepted on chain");

  step("pass 3: keeper re-posts both marks in one tx (one scan); the fill follows in the same or the next pass");
  await waitSlot(Number(a.requestSlot) + Number(m.fillDelaySlots) + 2);
  // The CLI loop plans a pass from the slot of its scan, taken before the marks it just posted, so a fill that needs that fresh mark lands in the next pass.
  p = await keeperPass();
  assert.equal(p.gpa, 1);
  assert.deepEqual(p.markTxs, [2]);
  let fills = p.rs.get(MID).sent;
  for (let i = 0; i < 3 && fills === 0; i++) { p = await keeperPass(1_000); assert.equal(p.gpa, 1); assert.deepEqual(p.markTxs, []); fills += p.rs.get(MID).sent; assert.equal(p.rs.get(MID).failed, 0); }
  assert.ok(fills >= 1, "keeper filled the open");
  a = await traderProg.account.zkAccount.fetch(account);
  assert.deepEqual(Object.keys(a.status), ["open"]);
  const E = big(a.entryQ64);
  assert.equal(E, expectMeme);

  // ---- close and settle -----------------------------------------------------------------------------------------------------------------------
  step("request_close; memecoin -1%; keeper fills the close");
  await send(await requestCloseIx(traderProg, { marketId: MID, owner: trader.publicKey, accountId, accountCreatedSlot: BigInt((await traderProg.account.zkAccount.fetch(account)).createdSlot.toString()) }), [trader]);
  a = await traderProg.account.zkAccount.fetch(account);
  state.memeUsd = memeUsd0 * 0.99; // a short: the price falls 1%
  await waitSlot(Number(a.requestSlot) + Number(m.fillDelaySlots) + 2);
  let closes = 0;
  for (let i = 0; i < 4 && closes === 0; i++) { p = await keeperPass(i === 0 ? 60_000 : 1_000); assert.equal(p.gpa, 1); closes += p.rs.get(MID).sent; assert.equal(p.rs.get(MID).failed, 0); }
  assert.ok(closes >= 1, "keeper filled the close");
  a = await traderProg.account.zkAccount.fetch(account);
  assert.deepEqual(Object.keys(a.status), ["closed"]);
  assert.ok(big(a.closeMarkQ64) < E, "closed below entry");

  step("settle");
  const P = payout({ side, N, C: big(a.collateral), E, M: big(a.closeMarkQ64), Iclose: big(a.closeIndex), Isnap: big(a.fundingSnapshot), maxPayoutMult: BigInt(a.maxPayoutMult) });
  assert.ok(P > C, "a 2.4x short that gained 1% pays more than its collateral");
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
  a = await traderProg.account.zkAccount.fetch(account);
  assert.deepEqual(Object.keys(a.status), ["done"]);
  await send(await closeAccountIx(traderProg, { marketId: MID, owner: trader.publicKey, accountId, accountCreatedSlot: BigInt((await traderProg.account.zkAccount.fetch(account)).createdSlot.toString()) }), [trader]);
  assert.equal(await traderProg.account.zkAccount.fetchNullable(account), null);

  // ---- wind-down of the dead memecoin market with scripts/zk-market-admin.mjs --------------------------------------------------------------
  step("zk-market-admin: final-mark and close-opens on the memecoin market");
  const memePda = marketPda(programId, MEME_ID);
  const admin = (...args) => spawnSync(process.execPath, [path.join(here, "../scripts/zk-market-admin.mjs"), ...args, "--rpc", url, "--program", programId.toBase58(), "--keypair", keyFile, "--market-id", String(MEME_ID), "--address", memePda.toBase58()], { encoding: "utf8", cwd: tmp });
  const snap = (m) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x))]));
  const beforeAdm = await authProg.account.zkMarket.fetch(memePda);
  const finalUsd = 0.0031;
  const markNow = async () => big((await authProg.account.zkMarket.fetch(memePda)).markQ64);
  // refusals first: nothing may change on chain
  const solPda = marketPda(programId, SOL_ID);
  const typo = spawnSync(process.execPath, [path.join(here, "../scripts/zk-market-admin.mjs"), "final-mark", "--rpc", url, "--program", programId.toBase58(), "--keypair", keyFile, "--market-id", String(SOL_ID), "--address", memePda.toBase58(), "--usd", "150"], { encoding: "utf8", cwd: tmp });
  assert.notEqual(typo.status, 0, "an id that does not match --address is refused");
  assert.match(typo.stderr, /is not market 1/);
  const noAddr = spawnSync(process.execPath, [path.join(here, "../scripts/zk-market-admin.mjs"), "close-opens", "--rpc", url, "--program", programId.toBase58(), "--keypair", keyFile, "--market-id", String(MEME_ID)], { encoding: "utf8", cwd: tmp });
  assert.match(noAddr.stderr, /--address is required/);
  const solBefore = big((await authProg.account.zkMarket.fetch(solPda)).markQ64);
  const freshMark = await markNow();
  await send(await setMarkIx(authProg, { marketId: MEME_ID, authority: authority.publicKey, markQ64: freshMark }), [authority]); // make the mark fresh right now
  const fresh = admin("final-mark", "--usd", "0.0036"); // inside one update's 20% bound, so only freshness stops it
  assert.notEqual(fresh.status, 0, "a fresh mark is not overwritten without --force");
  assert.match(fresh.stderr, /fresh/);
  const typoUsd = admin("final-mark", "--usd", "0.0001");
  assert.match(typoUsd.stderr, /more than 20% away/);
  assert.equal(big((await authProg.account.zkMarket.fetch(solPda)).markQ64), solBefore, "the other market's mark never moved");
  const badKey = path.join(tmp, "notakey.json"); writeFileSync(badKey, "super-secret-contents", { mode: 0o600 });
  const bk = spawnSync(process.execPath, [path.join(here, "../scripts/zk-market-admin.mjs"), "close-opens", "--rpc", url, "--program", programId.toBase58(), "--keypair", badKey, "--market-id", String(MEME_ID), "--address", memePda.toBase58()], { encoding: "utf8", cwd: tmp });
  assert.match(bk.stderr, /keypair file is not a JSON byte array/);
  assert.ok(!bk.stderr.includes("super-secret") && !bk.stdout.includes("super-secret"), "the key file's contents are never quoted");
  const gone = spawnSync(process.execPath, [path.join(here, "../scripts/zk-market-admin.mjs"), "close-opens", "--rpc", url, "--program", programId.toBase58(), "--keypair", path.join(tmp, "missing.json"), "--market-id", String(MEME_ID), "--address", memePda.toBase58()], { encoding: "utf8", cwd: tmp });
  assert.match(gone.stderr, /cannot read --keypair file/, "a missing key file is not called a bad JSON array");
  const fm = admin("final-mark", "--usd", String(finalUsd), "--force"); // ~26% below the mark: walked in two bounded set_marks
  assert.equal(fm.status, 0, `final-mark failed: ${(fm.stderr || "").split("\n")[0]}`);
  const afterMark = await authProg.account.zkMarket.fetch(memePda);
  assert.equal(big(afterMark.markQ64), usdToMarkQ64(finalUsd), "on-chain mark is the final price");
  assert.notEqual(big(afterMark.markQ64), big(beforeAdm.markQ64));
  const co = admin("close-opens");
  assert.equal(co.status, 0, `close-opens failed: ${(co.stderr || "").split("\n")[0]}`);
  const afterAdm = await authProg.account.zkMarket.fetch(memePda);
  assert.equal(big(beforeAdm.openWindowSlots), 300n);
  assert.equal(big(afterAdm.openWindowSlots), 1n, "open window shrunk to the minimum validate_params accepts");
  assert.equal(afterAdm.paramsVersion, beforeAdm.paramsVersion + 1, "one set_params");
  const sb = snap(afterMark), sa = snap(afterAdm);
  for (const k of Object.keys(sb)) if (!["openWindowSlots", "paramsVersion", "lastFundingTs"].includes(k)) assert.equal(sa[k], sb[k], `${k} unchanged by close-opens`);
  for (const k of ["maxLev", "maintBps", "bandBps", "tiers", "rangeWidthsBps", "lpCapital", "authority", "usdcMint", "maxPayoutMult", "openFee", "closeFee", "keeperReward"]) assert.equal(snap(afterAdm)[k], snap(beforeAdm)[k], `${k} unchanged`);
  assert.equal(admin("close-opens").status, 0, "a second close-opens is a no-op");
  assert.notEqual(spawnSync(process.execPath, [path.join(here, "../scripts/zk-market-admin.mjs"), "close-opens", "--rpc", url, "--program", programId.toBase58(), "--keypair", keyFile, "--market-id", "99", "--address", marketPda(programId, 99).toBase58()], { encoding: "utf8", cwd: tmp }).status, 0, "an unreadable market is refused");

  // ---- nothing secret left the device ---------------------------------------------------------------------------------------------------------
  step(`scanning ${captured.length} captured strings and ${capturedBin.length} transactions for secrets`);
  assert.ok(captured.length > 50 && capturedBin.length > 8, "capture actually saw traffic");
  assert.deepEqual(scan(secrets), [], "no masterSecret / posSecret / salt / N in any request body, transaction or console output");
  console.info(`[zk-int-multi] PASS: memecoin ${cap}x short, open P=${P} (paid ${P - fee}), entry ${E}, close ${big(a.closeMarkQ64)}`);
}

main().then(() => process.exit(0), (e) => { console.error(e instanceof Error ? e.stack : e); process.exit(1); });
