// Ringside private perps: end-to-end run on Arcium localnet (or devnet with RPC=...).
// Usage: ANCHOR_WALLET=~/.config/ringside-private/payer.json npx ts-node scripts/e2e.ts [all|core|stall]
// Writes one JSON line per op to results/e2e-<ts>.jsonl (latency, slots, fees, CU).
import * as anchor from "@anchor-lang/core";
import { randomBytes, createHash } from "crypto";
import * as fs from "fs";
import { execSync } from "child_process";
import {
  awaitComputationFinalization, getArciumEnv, getCompDefAccOffset, getArciumAccountBaseSeed, getArciumProgramId,
  getArciumProgram, uploadCircuit, RescueCipher, deserializeLE, getMXEPublicKey, getMXEAccAddress, getMempoolAccAddress,
  getCompDefAccAddress, getExecutingPoolAccAddress, getComputationAccAddress, getClusterAccAddress, getLookupTableAddress,
  x25519, claimComputationRent,
} from "@arcium-hq/client";
import { createMint, getOrCreateAssociatedTokenAccount, mintTo, getAccount, TOKEN_PROGRAM_ID } from "@solana/spl-token";

const { PublicKey, Keypair, SystemProgram, Transaction, LAMPORTS_PER_SOL } = anchor.web3;
type PK = anchor.web3.PublicKey;
const idl = JSON.parse(fs.readFileSync("target/idl/ringside_private_perps.json", "utf8"));
const wallet = Keypair.fromSecretKey(new Uint8Array(JSON.parse(fs.readFileSync(process.env.ANCHOR_WALLET!, "utf8"))));
const conn = new anchor.web3.Connection(process.env.RPC || "http://127.0.0.1:8899", "confirmed");
const provider = new anchor.AnchorProvider(conn, new anchor.Wallet(wallet), { commitment: "confirmed", skipPreflight: false });
anchor.setProvider(provider);
const program: any = new anchor.Program(idl, provider);
const arcium: any = getArciumProgram(provider);
const CL = getArciumEnv().arciumClusterOffset;
const PID: PK = program.programId;
const parser = new anchor.EventParser(PID, new anchor.BorshCoder(idl));
const S = 1_000_000_000n, USDC = 1_000_000n, P = (1n << 255n) - 19n;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync("results", { recursive: true });
const OUT = `results/e2e-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`;
const J = (o: any) => JSON.stringify(o, (_, v) => (typeof v === "bigint" ? v.toString() : v instanceof anchor.BN ? v.toString() : v instanceof PublicKey ? v.toBase58() : v));
const rec = (o: any) => { fs.appendFileSync(OUT, J(o) + "\n"); console.log(J(o)); };
const fails: string[] = [];
const check = (cond: boolean, what: string) => { rec({ check: what, pass: cond }); if (!cond) fails.push(what); };

// ---- market parameters: 1 lot = 1e-6 of an asset at $100 -> mark = 100 micro-USDC/lot = 1e11 scaled
const MARK0 = 100n * S;
const MARKET_ID = Number(process.env.MARKET_ID || Math.floor(Math.random() * 1e9));
const TIMING = { stallSlots: new anchor.BN(Number(process.env.STALL_SLOTS || 40)), escapeAfterSlots: new anchor.BN(Number(process.env.ESCAPE_AFTER || 20)),
  escapeWindowSlots: new anchor.BN(Number(process.env.ESCAPE_WINDOW || 30)), maxMarkAgeSlots: new anchor.BN(5000), lpCooldownSlots: new anchor.BN(10) };

const le = (n: bigint | number, bytes: number) => { const b = Buffer.alloc(bytes); let x = BigInt(n); for (let i = 0; i < bytes; i++) { b[i] = Number(x & 0xffn); x >>= 8n; } return b; };
const sha3_16 = (...parts: Buffer[]) => { const h = createHash("sha3-256"); parts.forEach((p) => h.update(p)); return BigInt("0x" + Buffer.from(h.digest().subarray(0, 16)).reverse().toString("hex")); };
const bindingTag = (m: PK, a: PK, o: PK, seq: bigint) => sha3_16(Buffer.from("ringside/open/v1"), PID.toBuffer(), m.toBuffer(), a.toBuffer(), o.toBuffer(), le(seq, 8));
const fdec = (x: bigint) => (x > P / 2n ? x - P : x);
const bn = (x: bigint | number) => new anchor.BN(x.toString());

const marketPda = () => PublicKey.findProgramAddressSync([Buffer.from("pmarket"), le(MARKET_ID, 4)], PID)[0];
const vaultPda = () => PublicKey.findProgramAddressSync([Buffer.from("pvault"), marketPda().toBuffer()], PID)[0];
const acctPda = (owner: PK, id: bigint) => PublicKey.findProgramAddressSync([Buffer.from("pacct"), marketPda().toBuffer(), owner.toBuffer(), le(id, 8)], PID)[0];
const noncePda = (pk: Uint8Array, nonce: bigint) => PublicKey.findProgramAddressSync([Buffer.from("pnonce"), Buffer.from(pk), le(nonce, 16)], PID)[0];
const rewardPda = (liq: PK) => PublicKey.findProgramAddressSync([Buffer.from("preward"), marketPda().toBuffer(), liq.toBuffer()], PID)[0];
const arciumAccs = (name: string, off: anchor.BN) => ({
  computationAccount: getComputationAccAddress(CL, off), clusterAccount: getClusterAccAddress(CL), mxeAccount: getMXEAccAddress(PID),
  mempoolAccount: getMempoolAccAddress(CL), executingPool: getExecutingPoolAccAddress(CL),
  compDefAccount: getCompDefAccAddress(PID, Buffer.from(getCompDefAccOffset(name)).readUInt32LE()),
});
const CIRCUITS = ["init_book", "init_account", "deposit", "withdraw", "open_position", "close_position", "liquidate", "refresh_view", "lp_withdraw_check"];

// Encryption via the clean-room Apache-2.0 client (origin/grok/crypto-client, packages/ringside-crypto), ESM.
// Build it once (npm ci && npm run build) and point RINGSIDE_CRYPTO at dist/index.js. Falls back to @arcium-hq/client.
let RC: any = null;
const esmImport = new Function("s", "return import(s)") as (s: string) => Promise<any>;
async function loadCrypto() {
  const p = process.env.RINGSIDE_CRYPTO || "/workspace/ringside-private-tools/ringside-crypto/dist/index.js";
  try { RC = await esmImport(p); rec({ op: "crypto", lib: "@ringside/crypto (clean-room)", path: p }); } catch (e: any) { rec({ op: "crypto", lib: "@arcium-hq/client (fallback)", err: String(e).slice(0, 120) }); }
}
const newKey = () => { if (RC) { const k = RC.generateKeyPair(); return { sk: k.secretKey, pk: k.publicKey }; } const sk = x25519.utils.randomSecretKey(); return { sk, pk: x25519.getPublicKey(sk) }; };
let MXE_PK: Uint8Array;
let mint: PK;
const fetchM = () => program.account.privMarket.fetch(marketPda());
const fetchA = (a: PK) => program.account.privAccount.fetch(a);

async function txInfo(sig: string) {
  for (let i = 0; i < 30; i++) {
    const t = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    if (t) return { slot: t.slot, fee: t.meta!.fee, cu: t.meta!.computeUnitsConsumed, err: t.meta!.err, events: [...parser.parseLogs(t.meta!.logMessages || [])], size: t.transaction.message.serialize ? undefined : undefined };
    await sleep(300);
  }
  return null;
}

// Queue one MPC op, wait for its callback, return metrics + callback events.
async function mpc(label: string, circuit: string, signer: anchor.web3.Keypair, build: (off: anchor.BN) => any, timeoutMs = 120_000) {
  const off = new anchor.BN(randomBytes(8), "hex");
  const b0 = await conn.getBalance(signer.publicKey);
  const t0 = Date.now();
  const qsig: string = await build(off).preInstructions([anchor.web3.ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 })]).signers([signer]).rpc({ commitment: "confirmed" });
  const t1 = Date.now();
  let csig: string | null = null, timedOut = false;
  try { csig = await awaitComputationFinalization(provider, off, PID, "confirmed", timeoutMs); } catch (e) { timedOut = true; }
  const t2 = Date.now();
  let dupFailed = 0;
  if (csig) { // several nodes race to submit the callback; take the successful one that ran our callback ix
    csig = null;
    for (let i = 0; i < 40 && !csig; i++) {
      const sigs = await conn.getSignaturesForAddress(getComputationAccAddress(CL, off), { limit: 20 }, "confirmed");
      dupFailed = sigs.filter((x) => x.err !== null).length;
      for (const sg of sigs.filter((x) => x.err === null && x.signature !== qsig)) {
        const t = await conn.getTransaction(sg.signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
        if ((t?.meta?.logMessages || []).some((l) => l.includes("Callback") && l.startsWith("Program log: Instruction:") && !l.includes("CallbackComputation"))) { csig = sg.signature; break; }
      }
      if (!csig) await sleep(250);
    }
  }
  const q = await txInfo(qsig);
  const c = csig ? await txInfo(csig) : null;
  const b1 = await conn.getBalance(signer.publicKey);
  let rent: number | null = null;
  if (csig && process.env.CLAIM !== "0") {
    try { const p2 = new anchor.AnchorProvider(conn, new anchor.Wallet(signer), { commitment: "confirmed" });
      await claimComputationRent(p2, CL, off, { commitment: "confirmed" }); rent = (await conn.getBalance(signer.publicKey)) - b1; } catch (e: any) { rent = null; }
  }
  const events = (c?.events || []).map((e: any) => ({ name: e.name, data: e.data }));
  const r = { op: label, circuit, msQueue: t1 - t0, msToCallback: t2 - t0, slots: c && q ? c.slot - q.slot : null, queueFee: q?.fee, queueCu: q?.cu,
    payerDeltaBeforeRentClaim: b1 - b0, rentRefund: rent, netPayerCost: rent !== null ? b0 - (b1 + rent) : null, callbackFee: c?.fee, callbackCu: c?.cu, callbackErr: c?.err ?? null,
    timedOut, dupFailedCallbacks: dupFailed, events: events.map((e: any) => e.name), off: off.toString() };
  rec(r);
  return { ...r, ev: events, off };
}

function opDone(r: any) { return r.ev.find((e: any) => e.name === "OpDone")?.data; }

class Trader {
  kp = Keypair.generate(); id = BigInt("0x" + randomBytes(8).toString("hex")); viewSk!: Uint8Array; viewPk!: Uint8Array; token!: PK; acct!: PK;
  constructor(public name: string) { this.acct = acctPda(this.kp.publicKey, this.id); const k = newKey(); this.viewSk = k.sk; this.viewPk = k.pk; }
  async view() {
    const a = await fetchA(this.acct);
    const nonce = le(BigInt(a.viewNonce.toString()), 16);
    const v: bigint[] = RC
      ? RC.openV1({ mxePublicKey: MXE_PK, clientSecretKey: this.viewSk, nonce, ciphertexts: a.viewCt.map((x: number[]) => Uint8Array.from(x)) })
      : new RescueCipher(x25519.getSharedSecret(this.viewSk, MXE_PK)).decrypt(a.viewCt, nonce);
    return { free: fdec(v[0]), pos: fdec(v[1]), collateral: fdec(v[2]), salt: v[3], a };
  }
}

async function fund(t: Trader, usdc: bigint) {
  const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: t.kp.publicKey, lamports: 2 * LAMPORTS_PER_SOL }));
  await provider.sendAndConfirm(tx);
  t.token = (await getOrCreateAssociatedTokenAccount(conn, wallet, mint, t.kp.publicKey)).address;
  await mintTo(conn, wallet, mint, t.token, wallet, usdc);
}

async function setMark(mark: bigint, index: bigint) {
  await program.methods.setMark(bn(mark), bn(index)).accounts({ authority: wallet.publicKey, market: marketPda() }).rpc();
}

async function initCompDefs() {
  const mxeAccount = getMXEAccAddress(PID);
  const mxeAcc = await arcium.account.mxeAccount.fetch(mxeAccount);
  const lut = getLookupTableAddress(PID, mxeAcc.lutOffsetSlot);
  for (const name of CIRCUITS) {
    const off = getCompDefAccOffset(name);
    const pda = PublicKey.findProgramAddressSync([getArciumAccountBaseSeed("ComputationDefinitionAccount"), PID.toBuffer(), off], getArciumProgramId())[0];
    const camel = name.replace(/_(\w)/g, (_, c) => c.toUpperCase());
    const t0 = Date.now();
    if (!(await conn.getAccountInfo(pda))) {
      await program.methods[`init${camel[0].toUpperCase()}${camel.slice(1)}CompDef`]().accounts({ compDefAccount: pda, payer: wallet.publicKey, mxeAccount, addressLookupTable: lut }).rpc({ commitment: "confirmed" });
    }
    const raw = fs.readFileSync(`build/${name}.arcis`);
    const sigs = await uploadCircuit(provider, name, PID, raw, false, 500, { skipPreflight: true, preflightCommitment: "confirmed", commitment: "confirmed" });
    rec({ op: "comp_def", name, ms: Date.now() - t0, uploadTxs: sigs.length, circuitBytes: raw.length, weight: JSON.parse(fs.readFileSync(`build/${name}.weight`, "utf8")).weight });
  }
}

const mkAccs = (t: Trader, extra: any = {}) => (off: anchor.BN, name: string) => ({ ...arciumAccs(name, off), payer: t.kp.publicKey, market: marketPda(), account: t.acct, ...extra });

async function openAccount(t: Trader, amount: bigint) {
  return mpc(`open_account:${t.name}`, "init_account", t.kp, (off) => program.methods.openAccount(off, bn(t.id), Array.from(t.viewPk), bn(amount))
    .accountsPartial({ ...mkAccs(t)(off, "init_account"), payerToken: t.token, vault: vaultPda(), tokenProgram: TOKEN_PROGRAM_ID }));
}
async function openPos(t: Trader, side: 0 | 1, qty: bigint, col: bigint, badBinding = false) {
  const a = await fetchA(t.acct);
  const seq = BigInt(a.seq.toString());
  let binding = bindingTag(marketPda(), t.acct, t.kp.publicKey, seq);
  if (badBinding) binding ^= 1n;
  let pk: Uint8Array, nonce: bigint, ct: number[][];
  if (RC) { // fresh ephemeral key per order, wiped after sealing
    const args = RC.toArciumArgs(RC.sealV1({ mxePublicKey: MXE_PK, plaintext: [RC.toField.u8(side), RC.toField.u64(qty), RC.toField.u64(col), RC.toField.u128(binding)] }));
    pk = Uint8Array.from(args.publicKey); nonce = args.nonce; ct = args.ciphertexts;
  } else {
    const sk = x25519.utils.randomSecretKey(); pk = x25519.getPublicKey(sk);
    const nonceB = randomBytes(16); nonce = deserializeLE(nonceB);
    ct = new RescueCipher(x25519.getSharedSecret(sk, MXE_PK)).encrypt([BigInt(side), qty, col, binding], nonceB);
  }
  return mpc(`open_position:${t.name}${badBinding ? ":bad_binding" : ""}`, "open_position", t.kp, (off) => program.methods.openPosition(off, Array.from(pk), bn(nonce), ct.map((x: any) => Array.from(x)))
    .accountsPartial({ ...mkAccs(t)(off, "open_position"), nonceGuard: noncePda(pk, nonce) }));
}

async function core(lp: { token: PK }, traders: { A: Trader; B: Trader; C: Trader }) {
  const { A, B, C } = traders;
  // accounts
  for (const [t, amt] of [[A, 50n], [B, 50n], [C, 20n]] as [Trader, bigint][]) {
    const r = await openAccount(t, amt * USDC);
    const v = await t.view();
    rec({ op: "view", who: t.name, free: v.free, pos: v.pos, collateral: v.collateral, opDone: opDone(r) });
    check(opDone(r)?.ok === true && v.free === amt * USDC * S && v.pos === 0n, `${t.name} open_account: view free=${amt} USDC`);
  }
  // deposit + withdraw on C
  {
    const r = await mpc("deposit:C", "deposit", C.kp, (off) => program.methods.deposit(off, bn(5n * USDC)).accountsPartial({ ...mkAccs(C)(off, "deposit"), payerToken: C.token, vault: vaultPda(), tokenProgram: TOKEN_PROGRAM_ID }));
    const v = await C.view(); check(opDone(r)?.ok === true && v.free === 25n * USDC * S, "C deposit 5 -> free 25");
    const w = await mpc("withdraw:C", "withdraw", C.kp, (off) => program.methods.withdraw(off, bn(10n * USDC)).accountsPartial(mkAccs(C)(off, "withdraw")));
    const v2 = await C.view(); const a = await fetchA(C.acct);
    check(opDone(w)?.ok === true && v2.free === 15n * USDC * S && BigInt(a.owed.toString()) === 10n * USDC, "C withdraw 10 -> owed 10, free 15");
    const b0 = (await getAccount(conn, C.token)).amount;
    await program.methods.claim().accounts({ owner: C.kp.publicKey, market: marketPda(), account: C.acct, vault: vaultPda(), dest: C.token, tokenProgram: TOKEN_PROGRAM_ID }).signers([C.kp]).rpc();
    check((await getAccount(conn, C.token)).amount - b0 === 10n * USDC, "C claim pays 10 USDC");
    const w2 = await mpc("withdraw:C:too_much", "withdraw", C.kp, (off) => program.methods.withdraw(off, bn(16n * USDC)).accountsPartial(mkAccs(C)(off, "withdraw")));
    check(opDone(w2)?.ok === false && (await C.view()).free === 15n * USDC * S, "C over-withdraw rejected (ok=false), state unchanged");
  }
  // opens: A long 1e6 lots ($100 notional, 5x on 20 USDC), B short 1e6 lots on 30 USDC
  await setMark(MARK0, 0n);
  const bad = await openPos(A, 0, 1_000_000n, 20n * USDC, true);
  check(opDone(bad)?.ok === false && (await A.view()).pos === 0n, "A open with wrong binding rejected");
  const oa = await openPos(A, 0, 1_000_000n, 20n * USDC);
  const va = await A.view();
  check(opDone(oa)?.ok === true && va.pos === 1_000_000n && va.collateral === 20n * USDC * S && va.free === 30n * USDC * S, "A long opened (pos 1e6, col 20)");
  const ob = await openPos(B, 1, 1_000_000n, 30n * USDC);
  const vb = await B.view();
  check(opDone(ob)?.ok === true && vb.pos === -1_000_000n, "B short opened (pos -1e6) -- negative decode p+v");
  const lev = await openPos(C, 0, 1_000_000n, 1n * USDC);
  check(opDone(lev)?.ok === false, "C open at 100x+ leverage rejected");
  // healthy liquidation check on A at the entry mark: no-op, reveals only liquidated=false
  const h = await mpc("liquidate:A:healthy", "liquidate", C.kp, (off) => program.methods.liquidate(off).accountsPartial({ ...arciumAccs("liquidate", off), payer: C.kp.publicKey, market: marketPda(), account: A.acct, reward: rewardPda(C.kp.publicKey) }));
  check(!h.ev.some((e: any) => e.name === "Liquidated") && (await A.view()).pos === 1_000_000n, "healthy A not liquidated");
  // repeated check at same mark refused (rate limit, RT-05)
  let refused = false;
  try { await mpc("liquidate:A:same_mark", "liquidate", C.kp, (off) => program.methods.liquidate(off).accountsPartial({ ...arciumAccs("liquidate", off), payer: C.kp.publicKey, market: marketPda(), account: A.acct, reward: rewardPda(C.kp.publicKey) })); } catch (e: any) { refused = String(e).includes("CheckedAtThisMark"); }
  check(refused, "second liquidation check at the same mark refused (CheckedAtThisMark)");
  // mark falls to 84 (+ small funding): A equity ~4 USDC < maint 4.2 -> partial liquidation
  await setMark(84n * S, 1000n);
  const p1 = await mpc("liquidate:A:partial", "liquidate", C.kp, (off) => program.methods.liquidate(off).accountsPartial({ ...arciumAccs("liquidate", off), payer: C.kp.publicKey, market: marketPda(), account: A.acct, reward: rewardPda(C.kp.publicKey) }));
  const l1 = p1.ev.find((e: any) => e.name === "Liquidated")?.data; const va2 = await A.view();
  check(!!l1 && l1.full === false && va2.pos === 500_000n, "A partially liquidated (pos 1e6 -> 5e5)");
  // mark falls to 70: A underwater -> full liquidation, bad debt absorbed by the pool
  await setMark(70n * S, 2000n);
  const p2 = await mpc("liquidate:A:full", "liquidate", C.kp, (off) => program.methods.liquidate(off).accountsPartial({ ...arciumAccs("liquidate", off), payer: C.kp.publicKey, market: marketPda(), account: A.acct, reward: rewardPda(C.kp.publicKey) }));
  const l2 = p2.ev.find((e: any) => e.name === "Liquidated")?.data; const va3 = await A.view();
  check(!!l2 && l2.full === true && va3.pos === 0n && va3.collateral === 0n, "A fully liquidated");
  try { await program.methods.claimReward().accounts({ liquidator: C.kp.publicKey, market: marketPda(), reward: rewardPda(C.kp.publicKey), vault: vaultPda(), dest: C.token, tokenProgram: TOKEN_PROGRAM_ID }).signers([C.kp]).rpc(); rec({ op: "claim_reward", ok: true }); } catch (e: any) { rec({ op: "claim_reward", err: String(e).slice(0, 200) }); }
  // B closes in profit: 1e6 lots * $30 move = 30 USDC profit minus funding
  const cb = await mpc("close_position:B", "close_position", B.kp, (off) => program.methods.closePosition(off).accountsPartial(mkAccs(B)(off, "close_position")));
  const vb2 = await B.view();
  const expectB = 50n * USDC * S + (-1_000_000n) * ((70n * S - 2000n) - BigInt(vb.a.basis.toString()));
  rec({ op: "B_after_close", free: vb2.free, expect: expectB });
  check(opDone(cb)?.ok === true && vb2.pos === 0n && vb2.free === expectB, "B close credits exact PnL incl. funding");
  const wb = await mpc("withdraw:B", "withdraw", B.kp, (off) => program.methods.withdraw(off, bn(79n * USDC)).accountsPartial(mkAccs(B)(off, "withdraw")));
  const b0 = (await getAccount(conn, B.token)).amount;
  await program.methods.claim().accounts({ owner: B.kp.publicKey, market: marketPda(), account: B.acct, vault: vaultPda(), dest: B.token, tokenProgram: TOKEN_PROGRAM_ID }).signers([B.kp]).rpc();
  check(opDone(wb)?.ok === true && (await getAccount(conn, B.token)).amount - b0 === 79n * USDC, "B withdraws 79 USDC of winnings");
  // refresh_view to a new key (owner key rotation)
  const nk = newKey(); const nsk = nk.sk; const npk = nk.pk;
  const rv = await mpc("refresh_view:B", "refresh_view", B.kp, (off) => program.methods.refreshView(off, Array.from(npk)).accountsPartial(mkAccs(B)(off, "refresh_view")));
  B.viewSk = nsk; B.viewPk = npk;
  check(opDone(rv)?.ok === true && (await B.view()).free === expectB - 79n * USDC * S, "refresh_view re-encrypts to a new key");
  // solvency: vault token balance covers all public liabilities
  const m = await fetchM(); const vbal = (await getAccount(conn, vaultPda())).amount;
  rec({ op: "market_state", vault: vbal, vaultFree: m.vaultFree, owedTotal: m.owedTotal, lpOwed: m.lpOwed, lpCapital: m.lpCapital, nOpen: m.nOpen, liquidations: m.liquidations, privateOk: m.privateOk });
  check(vbal === BigInt(m.vaultFree.toString()) + BigInt(m.owedTotal.toString()) + BigInt(m.lpOwed.toString()), "vault == vault_free + owed + lp_owed");
}

async function nodeContainers(): Promise<string[]> {
  return execSync("sudo -n docker ps --format '{{.Names}}'").toString().split("\n").filter((n) => /^artifacts-arx-node-/.test(n));
}

async function waitSlots(n: number) { const s0 = await conn.getSlot(); while ((await conn.getSlot()) <= s0 + n) await sleep(400); }

async function stall(lp: { token: PK }, traders: { A: Trader; B: Trader; C: Trader }) {
  const { B, C } = traders;
  // C opens a position so escape has a live position to settle
  await setMark(70n * S, 2000n);
  const o = await openPos(C, 1, 100_000n, 5n * USDC);
  check(opDone(o)?.ok === true, "C short opened before stall");
  const node = (await nodeContainers())[0];
  rec({ op: "stop_node", node });
  execSync(`sudo -n docker stop ${node}`);
  const before = await C.view();
  const off = new anchor.BN(randomBytes(8), "hex");
  const qs = await conn.getSlot();
  await program.methods.deposit(off, bn(1n * USDC)).accountsPartial({ ...mkAccs(C)(off, "deposit"), payerToken: C.token, vault: vaultPda(), tokenProgram: TOKEN_PROGRAM_ID }).preInstructions([anchor.web3.ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 })]).signers([C.kp]).rpc();
  rec({ op: "queued_during_stall", slot: qs });
  let busyErr = "";
  try { await openPos(B, 0, 1000n, 1n * USDC); } catch (e: any) { busyErr = String(e).includes("Busy") ? "Busy" : String(e).slice(0, 120); }
  check(busyErr === "Busy", "second op refused while one is pending (Busy)");
  await waitSlots(Number(TIMING.stallSlots) + 2);
  const t0 = Date.now();
  await program.methods.cancelStale().accounts({ caller: wallet.publicKey, market: marketPda(), account: C.acct }).rpc();
  const m = await fetchM(); const a = await fetchA(C.acct);
  check(!m.busy && m.mode === 1 && BigInt(a.owed.toString()) >= 1n * USDC, "cancel_stale clears pending op, reduce-only, refunds deposit to owed");
  await waitSlots(Number(TIMING.escapeAfterSlots) + 2);
  await program.methods.enterEscape().accounts({ caller: wallet.publicKey, market: marketPda() }).rpc();
  check((await fetchM()).mode === 2, "enter_escape after sustained stall");
  // MPC-free exit: owners reveal their commitment openings
  for (const t of [traders.A, B, C]) {
    const v = await t.view();
    try {
      await program.methods.escapeClaim(bn(v.free), bn(v.pos), bn(v.collateral), bn(v.salt)).accounts({ owner: t.kp.publicKey, market: marketPda(), account: t.acct }).signers([t.kp]).rpc();
      const aa = await fetchA(t.acct); rec({ op: "escape_claim", who: t.name, claim: aa.claim });
    } catch (e: any) { rec({ op: "escape_claim", who: t.name, err: String(e).slice(0, 200) }); fails.push(`escape_claim ${t.name}`); }
  }
  let forged = false;
  try { const v = await B.view(); await program.methods.escapeClaim(bn(v.free + 1n), bn(v.pos), bn(v.collateral), bn(v.salt)).accounts({ owner: B.kp.publicKey, market: marketPda(), account: B.acct }).signers([B.kp]).rpc(); } catch (e: any) { forged = String(e).includes("AlreadyClaimed") || String(e).includes("BadOpening"); }
  check(forged, "forged / repeated escape claim refused");
  await waitSlots(Number(TIMING.escapeWindowSlots) + 2);
  for (const t of [traders.A, B, C]) {
    try { const b0 = (await getAccount(conn, t.token)).amount;
      await program.methods.escapeWithdraw().accounts({ owner: t.kp.publicKey, market: marketPda(), account: t.acct, vault: vaultPda(), dest: t.token, tokenProgram: TOKEN_PROGRAM_ID }).signers([t.kp]).rpc();
      rec({ op: "escape_withdraw", who: t.name, paid: (await getAccount(conn, t.token)).amount - b0 });
    } catch (e: any) { rec({ op: "escape_withdraw", who: t.name, err: String(e).slice(0, 200) }); }
  }
  try { await program.methods.claim().accounts({ owner: C.kp.publicKey, market: marketPda(), account: C.acct, vault: vaultPda(), dest: C.token, tokenProgram: TOKEN_PROGRAM_ID }).signers([C.kp]).rpc(); rec({ op: "claim_refund_C", ok: true }); } catch (e: any) { rec({ op: "claim_refund_C", err: String(e).slice(0, 200) }); }
  try { await program.methods.lpEscapeWithdraw().accounts({ authority: wallet.publicKey, market: marketPda(), vault: vaultPda(), dest: lp.token, tokenProgram: TOKEN_PROGRAM_ID }).rpc(); rec({ op: "lp_escape_withdraw", ok: true }); } catch (e: any) { rec({ op: "lp_escape_withdraw", err: String(e).slice(0, 200) }); }
  const vbal = (await getAccount(conn, vaultPda())).amount;
  rec({ op: "vault_after_escape", vault: vbal, msStallToExit: Date.now() - t0, beforeStallC: before });
  check(vbal >= 0n, "vault non-negative after escape");
  execSync(`sudo -n docker start ${node}`);
  rec({ op: "restart_node", node, note: "spike: nodes lose MXE key material on restart; this market stays in escape mode" });
}

(async () => {
  const phase = process.argv[2] || "all";
  await loadCrypto();
  rec({ op: "start", program: PID, market: MARKET_ID, rpc: conn.rpcEndpoint, phase });
  for (let i = 0; i < 120 && !MXE_PK; i++) { try { const k = await getMXEPublicKey(provider, PID); if (k) MXE_PK = k; } catch {} if (!MXE_PK) await sleep(1000); }
  if (!MXE_PK) throw new Error("no MXE key");
  if ((await conn.getBalance(wallet.publicKey)) < 20 * LAMPORTS_PER_SOL) { try { await conn.confirmTransaction(await conn.requestAirdrop(wallet.publicKey, 100 * LAMPORTS_PER_SOL)); } catch {} }
  await initCompDefs();
  mint = await createMint(conn, wallet, wallet.publicKey, null, 6);
  const lpToken = (await getOrCreateAssociatedTokenAccount(conn, wallet, mint, wallet.publicKey)).address;
  await mintTo(conn, wallet, mint, lpToken, wallet, 10_000n * USDC);
  await program.methods.createMarket(MARKET_ID, bn(10), bn(1_000_000n), bn(64), bn(500), bn(USDC / 2n), true, bn(USDC), bn(3), bn(10_000), TIMING)
    .accounts({ authority: wallet.publicKey, mint, tokenProgram: TOKEN_PROGRAM_ID }).rpc();
  await program.methods.lpDeposit(bn(1000n * USDC)).accounts({ authority: wallet.publicKey, market: marketPda(), payerToken: lpToken, vault: vaultPda(), tokenProgram: TOKEN_PROGRAM_ID }).rpc();
  await mpc("init_book", "init_book", wallet, (off) => program.methods.initBook(off).accountsPartial({ ...arciumAccs("init_book", off), payer: wallet.publicKey, market: marketPda() }));
  const traders = { A: new Trader("A"), B: new Trader("B"), C: new Trader("C") };
  for (const t of Object.values(traders)) await fund(t, 200n * USDC);
  if (phase === "all" || phase === "core") await core({ token: lpToken }, traders);
  if (phase === "all" || phase === "stall") await stall({ token: lpToken }, traders);
  rec({ op: "done", fails, out: OUT });
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error(e); rec({ op: "crash", err: String(e?.stack || e).slice(0, 2000), logs: e?.logs }); process.exit(2); });
