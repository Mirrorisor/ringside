import BN from "bn.js";
import { watchedEntry } from "../dist/zk/watchtower-chain.js";
import { existsSync } from "node:fs";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Keypair, PublicKey, ComputeBudgetProgram } from "@solana/web3.js";
import * as snarkjs from "snarkjs";
import { openWitness, refreshWitness, settleWitness } from "../dist/zk/inputs.js";
import { prove, encodeProof, terminateProver } from "../dist/zk/prove.js";
import { proofToWire } from "../../zk/spec/bls12381.mjs";
import { zkProgram, requestOpenIx, fillOpenIx, resolveStuckOpenIx, withdrawClaimIx, initMarketExtIx, setMarkIx, lpWithdrawIx, repayInsuranceIx, proposeInsuranceSweepIx, cancelInsuranceSweepIx, executeInsuranceSweepIx, settleIx, refreshIx, setRefresherIx, clearRefresherIx, requestCloseIx, closeAccountIx, refreshDelegatedIx, refresherPda, marketPda, marketExtPda, claimPda, accountPda, vaultPda } from "../dist/zk/program.js";
import { splitKey } from "../../zk/spec/encode.mjs";

const fx = (n) => JSON.parse(readFileSync(new URL(`../../tests/fixtures/zk/${n}.json`, import.meta.url)));
const vk = (c) => JSON.parse(readFileSync(new URL(`../../zk/spec/vkeys/${c}_vkey.json`, import.meta.url)));
const idl = JSON.parse(readFileSync(new URL("../../target/idl/ringside_zk_perps.json", import.meta.url)));
const build = new URL("../../zk/build/", import.meta.url).pathname;
// The DEV proving keys (zk/build) are generated locally and never committed, so CI skips the proving tests;
// the local-validator run (npm run test:zk-int) proves on chain wherever they exist.
const noKeys = !existsSync(new URL("open_final.zkey", `file://${build}`)) && "zk/build (DEV proving keys) not present";
const files = (c) => ({ wasm: `${build}${c}_js/${c}.wasm`, zkey: `${build}${c}_final.zkey` });
const B = (x) => BigInt(x);
const pk = (s) => new PublicKey(s);
const bytes = (x) => { let h = B(x).toString(16).padStart(64, "0"); return Array.from(Buffer.from(h, "hex")); };
after(() => terminateProver());

const common = (m) => ({
  posSecret: B(m.inputs.ownerSecret), salt: B(m.inputs.salt), side: B(m.inputs.side), N: B(m.inputs.N), C: B(m.inputs.C),
  account: pk(m.keys.account), owner: pk(m.keys.owner), seq: B(m.inputs.seq), paramsVersion: B(m.inputs.paramsVersion),
});
const pub = (circuit, w, names) => names.map((n) => w[n].toString());
const ORDER = {
  open: ["commitment","C","bandLo","bandHi","lo","hi","Fmax","maintBps","maxLev","maxNotional","accountHi","accountLo","ownerHi","ownerLo","seq","paramsVersion"],
  refresh: ["commitment","C","E","Isnap","Inow","Fmax","lo","hi","maintBps","accountHi","accountLo","ownerHi","ownerLo","seq","paramsVersion"],
  settle: ["commitment","C","E","M","Isnap","Iclose","P","maxPayoutMult","accountHi","accountLo","ownerHi","ownerLo","destHi","destLo","seq","paramsVersion"],
};
const decimals = (f) => f.public.map((a) => BigInt("0x" + Buffer.from(a).toString("hex")).toString());

async function build_(name) {
  const f = fx(name), m = f.meta, i = m.inputs, c = common(m);
  if (m.circuit === "open") {
    return { f, w: await openWitness({ ...c, bandLo: B(i.bandLo), bandHi: B(i.bandHi), lo: B(i.lo), hi: B(i.hi), Fmax: B(i.Fmax),
      maintBps: B(i.maintBps), maxLev: B(i.maxLev), maxNotional: B(i.maxNotional) }) };
  }
  if (m.circuit === "refresh") {
    return { f, w: await refreshWitness({ ...c, E: B(i.E), Isnap: B(i.Isnap), Inow: B(i.Inow), Fmax: B(i.Fmax), lo: B(i.lo), hi: B(i.hi), maintBps: B(i.maintBps) }) };
  }
  return { f, w: await settleWitness({ ...c, E: B(i.E), M: B(i.M), Isnap: B(i.Isnap), Iclose: B(i.Iclose), P: B(i.P), maxPayoutMult: B(i.maxPayoutMult), dest: pk(m.keys.dest) }) };
}

for (const name of ["open_long_ok", "open_short_ok", "refresh_ok", "settle_win", "settle_loss_zero"]) {
  test(`${name}: witness rebuilt from fixture meta gives the fixture's public signals`, async () => {
    const { f, w } = await build_(name);
    assert.deepEqual(pub(f.meta.circuit, w, ORDER[f.meta.circuit]), decimals(f));
    assert.ok(w.ownerSecret !== undefined && w.salt !== undefined && w.side !== undefined && w.N !== undefined);
    assert.equal(w.posSecret, undefined);
  });
}

for (const name of ["open_long_ok", "refresh_ok", "settle_win"]) {
  test(`${name}: prove() verifies against zk/spec/vkeys and matches the fixture byte layout`, { skip: noKeys }, async () => {
    const { f, w } = await build_(name);
    const c = f.meta.circuit;
    const out = await prove(c, w, files(c));
    assert.equal(out.a.length, 48); assert.equal(out.b.length, 96); assert.equal(out.c.length, 48);
    assert.deepEqual(out.publicSignals, decimals(f));
    // A proof made with the same keys verifies, and the client's wire encoding of it equals the zk spec's
    // (the program accepts the spec's encoding: programs/ringside_zk_perps verify_bls tests and the fixtures).
    const { proof, publicSignals } = await snarkjs.groth16.fullProve(w, files(c).wasm, files(c).zkey);
    assert.equal(await snarkjs.groth16.verify(vk(c), publicSignals, proof), true);
    const mine = encodeProof(proof), spec = proofToWire(proof);
    assert.deepEqual([mine.a, mine.b, mine.c].map((x) => Buffer.from(x).toString("hex")), [spec.a, spec.b, spec.c].map((x) => Buffer.from(x).toString("hex")));
    // the fixture has the same layout
    assert.equal(f.proof_a.length, 48); assert.equal(f.proof_b.length, 96); assert.equal(f.proof_c.length, 48);
  });
}

test("prove() accepts Uint8Array artifacts (browser path)", { skip: noKeys }, async () => {
  const { f, w } = await build_("settle_loss_zero");
  const fl = files("settle");
  const out = await prove("settle", w, { wasm: new Uint8Array(readFileSync(fl.wasm)), zkey: new Uint8Array(readFileSync(fl.zkey)) });
  assert.deepEqual(out.publicSignals, decimals(f));
});

const wallet = Keypair.generate();
const programId = pk(fx("open_long_ok").meta.keys.programId);
const provider = { connection: {}, publicKey: wallet.publicKey, wallet: { publicKey: wallet.publicKey } };

test("PDA helpers match the fixture keys", () => {
  const m = fx("open_long_ok").meta;
  const market = marketPda(programId, 1);
  assert.equal(market.toBase58(), m.keys.market);
  assert.equal(accountPda(programId, market, pk(m.keys.owner), B(m.accountId)).toBase58(), m.keys.account);
  assert.notEqual(vaultPda(programId, market).toBase58(), market.toBase58());
});

test("requestOpenIx account metas match the program's RequestOpen order", async () => {
  const m = fx("open_long_ok").meta;
  const owner = pk(m.keys.owner);
  const program = zkProgram(provider, programId, idl);
  assert.equal(program.programId.toBase58(), programId.toBase58());
  const market = pk(m.keys.market);
  const ownerUsdc = Keypair.generate().publicKey;
  const proof = { a: new Uint8Array(48).fill(1), b: new Uint8Array(96).fill(2), c: new Uint8Array(48).fill(3) };
  const memo = new Uint8Array(64).fill(9);
  const ixs = await requestOpenIx(program, {
    owner, marketId: 1, accountId: B(m.accountId), ownerUsdc, commitment: Uint8Array.from(bytes(m.inputs.commitment)), tierIndex: 1,
    bandLo: B(m.inputs.bandLo), bandHi: B(m.inputs.bandHi), lo: B(m.inputs.lo), hi: B(m.inputs.hi), proof, memo,
  });
  assert.equal(ixs.length, 2);
  const cu = ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 });
  assert.deepEqual(ixs[0].data, cu.data);
  assert.equal(ixs[0].programId.toBase58(), cu.programId.toBase58());
  const ix = ixs[1];
  assert.equal(ix.programId.toBase58(), programId.toBase58());
  const reqOpen = idl.instructions.find((i) => i.name === "request_open");
  assert.deepEqual(ix.keys.map((k) => [k.isSigner, k.isWritable]), reqOpen.accounts.map((a) => [!!a.signer, !!a.writable]));
  const [mk, ac, vt] = [market, pk(m.keys.account), vaultPda(programId, market)];
  const ext = marketExtPda(programId, market);
  assert.deepEqual(ix.keys.slice(0, 6).map((k) => k.pubkey.toBase58()), [owner, mk, ac, ext, vt, ownerUsdc].map((x) => x.toBase58()));
  assert.equal(ix.keys[6].pubkey.toBase58(), "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
  assert.equal(ix.keys[7].pubkey.toBase58(), "11111111111111111111111111111111");
  const dec = program.coder.instruction.decode(Buffer.from(ix.data));
  assert.equal(dec.name, "requestOpen");
  assert.equal(dec.data.tierIndex, 1);
  assert.equal(dec.data.accountId.toString(), m.accountId);
  assert.equal(dec.data.proof.a.length, 48);
  assert.deepEqual(Array.from(dec.data.memo), Array.from(memo));
});

test("settleIx and refreshIx carry a compute budget; price accounts go in remaining accounts", async () => {
  const m = fx("settle_win").meta;
  const program = zkProgram(provider, programId, idl);
  const proof = { a: new Uint8Array(48), b: new Uint8Array(96), c: new Uint8Array(48) };
  const price = Keypair.generate().publicKey;
  const s = await settleIx(program, { owner: pk(m.keys.owner), marketId: 1, accountId: 1n, dest: pk(m.keys.dest), p: 1298699999n, proof, remaining: [price] });
  assert.equal(s.length, 2);
  assert.equal(s[1].keys.length, 7);
  assert.equal(s[1].keys[6].pubkey.toBase58(), price.toBase58());
  const r = await refreshIx(program, { owner: pk(m.keys.owner), marketId: 1, accountId: 1n, lo: 1n, hi: 2n, iProof: 0n, proof });
  assert.equal(r.length, 2);
  assert.equal(r[1].keys.length, 3);
});

test("refresh delegation: the delegate signs, the entry PDA hangs off the position account", async () => {
  const m = fx("settle_win").meta;
  const program = zkProgram(provider, programId, idl);
  const proof = { a: new Uint8Array(48), b: new Uint8Array(96), c: new Uint8Array(48) };
  const owner = pk(m.keys.owner);
  const keeper = Keypair.generate().publicKey;
  const account = accountPda(programId, marketPda(programId, 1), owner, 1n);
  const entry = refresherPda(programId, account);
  assert.equal(entry.toBase58(), PublicKey.findProgramAddressSync([Buffer.from("zkrefresher"), account.toBuffer()], programId)[0].toBase58());

  const [set] = await setRefresherIx(program, { owner, marketId: 1, accountId: 1n, refresher: keeper, accountCreatedSlot: 321n });
  assert.deepEqual(set.keys.map((k) => [k.pubkey.toBase58(), k.isSigner]).slice(0, 3),
    [[owner.toBase58(), true], [account.toBase58(), false], [entry.toBase58(), false]]);
  const named = (ix) => String(program.coder.instruction.decode(ix.data).data.account_created_slot ?? program.coder.instruction.decode(ix.data).data.accountCreatedSlot);
  assert.equal(program.coder.instruction.decode(set.data).data.refresher.toBase58(), keeper.toBase58());
  assert.equal(named(set), "321");

  const [clear] = await clearRefresherIx(program, { owner, marketId: 1, accountId: 1n, accountCreatedSlot: 322n });
  assert.equal(named(clear), "322");
  const base = { owner, marketId: 1, accountId: 1n };
  assert.equal(named((await requestCloseIx(program, { ...base, accountCreatedSlot: 323n }))[0]), "323");
  assert.equal(named((await closeAccountIx(program, { ...base, accountCreatedSlot: 324n }))[0]), "324");
  await assert.rejects(async () => closeAccountIx(program, base), /creation slot/);
  assert.deepEqual(clear.keys.map((k) => k.pubkey.toBase58()), [owner.toBase58(), entry.toBase58()]);

  const price = Keypair.generate().publicKey;
  const d = await refreshDelegatedIx(program, { owner, refresher: keeper, marketId: 1, accountId: 1n, lo: 1n, hi: 2n, iProof: 0n, proof, remaining: [price] });
  assert.equal(d.length, 2, "compute budget first");
  assert.deepEqual(d[1].keys.map((k) => [k.pubkey.toBase58(), k.isSigner]),
    [[keeper.toBase58(), true], [marketPda(programId, 1).toBase58(), false], [account.toBase58(), false], [entry.toBase58(), false], [price.toBase58(), false]]);
  assert.ok(!d[1].keys.some((k) => k.pubkey.equals(owner)), "the owner does not sign or appear");
});

test("fillOpenIx and withdrawClaimIx account metas match the program's order, with the claim PDA", async () => {
  const m = fx("open_long_ok").meta;
  const owner = pk(m.keys.owner);
  const program = zkProgram(provider, programId, idl);
  const market = pk(m.keys.market);
  const [ownerUsdc, filler, usdcMint, dest] = [0, 1, 2, 3].map(() => Keypair.generate().publicKey);
  const claim = claimPda(programId, market, owner);
  const [fill] = await fillOpenIx(program, { owner, marketId: 1, accountId: B(m.accountId), filler, usdcMint, ownerUsdc });
  const fo = idl.instructions.find((i) => i.name === "fill_open");
  assert.deepEqual(fo.accounts.map((a) => a.name), ["filler", "market", "account", "vault", "ext", "usdc_mint", "owner_usdc", "claim", "token_program", "system_program"]);
  assert.deepEqual(fill.keys.map((k) => [k.isSigner, k.isWritable]), fo.accounts.map((a) => [!!a.signer, !!a.writable]));
  assert.deepEqual(fill.keys.map((k) => k.pubkey.toBase58()).slice(0, 8),
    [filler, market, pk(m.keys.account), vaultPda(programId, market), marketExtPda(programId, market), usdcMint, ownerUsdc, claim].map((x) => x.toBase58()));
  // OC-07: the authority's backstop takes the same refund accounts, with the authority as signer.
  const authority = Keypair.generate().publicKey;
  const [rs] = await resolveStuckOpenIx(program, { owner, marketId: 1, accountId: B(m.accountId), authority, usdcMint, ownerUsdc });
  const ro = idl.instructions.find((i) => i.name === "resolve_stuck_open");
  assert.deepEqual(ro.accounts.map((a) => a.name), ["authority", "market", "account", "vault", "ext", "usdc_mint", "owner_usdc", "claim", "token_program", "system_program"]);
  assert.deepEqual(rs.keys.map((k) => [k.isSigner, k.isWritable]), ro.accounts.map((a) => [!!a.signer, !!a.writable]));
  assert.deepEqual(rs.keys.slice(0, 8).map((k) => k.pubkey.toBase58()),
    [authority, market, pk(m.keys.account), vaultPda(programId, market), marketExtPda(programId, market), usdcMint, ownerUsdc, claim].map((x) => x.toBase58()));
  const [wd] = await withdrawClaimIx(program, { owner, marketId: 1, dest });
  const wo = idl.instructions.find((i) => i.name === "withdraw_claim");
  assert.deepEqual(wo.accounts.map((a) => a.name), ["owner", "market", "claim", "dest", "token_program"]);
  assert.deepEqual(wd.keys.map((k) => [k.isSigner, k.isWritable]), wo.accounts.map((a) => [!!a.signer, !!a.writable]));
  assert.deepEqual(wd.keys.slice(0, 4).map((k) => k.pubkey.toBase58()), [owner, market, claim, dest].map((x) => x.toBase58()));
  assert.equal(program.coder.instruction.decode(Buffer.from(wd.data)).name, "withdrawClaim");
});

test("market-level builders pass the ext account and encode their arguments", async () => {
  const program = zkProgram(provider, programId, idl);
  const authority = Keypair.generate().publicKey;
  const market = marketPda(programId, 1);
  const ext = marketExtPda(programId, market);
  const keys = (ix) => ix.keys.map((k) => k.pubkey.toBase58());
  const [init] = await initMarketExtIx(program, { marketId: 1, authority });
  assert.deepEqual(keys(init).slice(0, 3), [authority, market, ext].map((x) => x.toBase58()));
  const [mark] = await setMarkIx(program, { marketId: 1, authority, markQ64: 1n << 64n });
  assert.deepEqual(keys(mark), [authority, market, ext].map((x) => x.toBase58()));
  const dest = Keypair.generate().publicKey;
  const [lw] = await lpWithdrawIx(program, { marketId: 1, authority, destination: dest, amount: 5n });
  assert.deepEqual(keys(lw).slice(0, 3), [authority, market, ext].map((x) => x.toBase58()));
  const [rp] = await repayInsuranceIx(program, { marketId: 1 });
  assert.deepEqual(keys(rp), [market, ext].map((x) => x.toBase58()));
  const [pr] = await proposeInsuranceSweepIx(program, { marketId: 1, authority, amount: 7n });
  assert.equal(program.coder.instruction.decode(Buffer.from(pr.data)).data.amount.toString(), "7");
  assert.deepEqual(keys(pr), [authority, market, ext].map((x) => x.toBase58()));
  const [ca] = await cancelInsuranceSweepIx(program, { marketId: 1, authority });
  const [ex] = await executeInsuranceSweepIx(program, { marketId: 1, authority });
  assert.deepEqual([ca, ex].map((i) => program.coder.instruction.decode(Buffer.from(i.data)).name), ["cancelInsuranceSweep", "executeInsuranceSweep"]);
});

test("a refresh delegate entry is 177 bytes and carries the creation slot it was set for", async () => {
  const coder = zkProgram(provider, programId, idl).coder.accounts;
  const k = Keypair.generate().publicKey;
  const data = await coder.encode("zkRefresher", { account: k, owner: k, refresher: k, commitment: Array(32).fill(7), bump: 1, accountCreatedSlot: new BN("321"), _reserved: Array(32).fill(0) });
  assert.equal(data.length, 177);
  const e = watchedEntry(coder.decode("zkRefresher", data));
  assert.equal(e.accountCreatedSlot, 321n);
});
