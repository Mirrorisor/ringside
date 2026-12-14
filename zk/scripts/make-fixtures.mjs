// Generates tests/fixtures/zk/*.json: groth16-solana-format proofs + public signals + full meta (every input and key).
// Needs `npm run setup:dev` first (zk/build/*.wasm, *_final.zkey).
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import * as snarkjs from 'snarkjs';
import { Keypair, PublicKey } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { repoRoot, zkRoot, buildDir, vkeyDir, rd } from './common.mjs';
import { splitKey, toBytes32BE } from '../spec/encode.mjs';
import { commitment, openOk, healthyOverRange, payout } from '../spec/math.mjs';
import { CURVE } from '../spec/curve.mjs';
// The groth16-solana byte layout below is BN254's (32-byte coordinates).
if (CURVE.name !== 'bn254') throw new Error(`make-fixtures.mjs: the on-chain proof format for ${CURVE.name} is not written yet`);

const P = rd(path.join(zkRoot, 'spec/test-params.json'));
const B = (x) => BigInt(x);

// ---- derived keys (Ruling R2) ----
const programId = new PublicKey(P.programId);
const owner = Keypair.fromSeed(Uint8Array.from(P.ownerSeed)).publicKey;
const mint = Keypair.fromSeed(Uint8Array.from(P.mintSeed)).publicKey;
const u32le = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(Number(n)); return b; };
const u64le = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(B(n)); return b; };
const [market] = PublicKey.findProgramAddressSync([Buffer.from('zkmarket'), u32le(P.marketId)], programId);
const [account] = PublicKey.findProgramAddressSync(
  [Buffer.from('zkacct'), market.toBuffer(), owner.toBuffer(), u64le(P.accountId)], programId);
const dest = getAssociatedTokenAddressSync(mint, owner, false, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID);
const keys = {
  programId: programId.toBase58(), market: market.toBase58(), owner: owner.toBase58(), mint: mint.toBase58(),
  account: account.toBase58(), dest: dest.toBase58(),
};
const [accountHi, accountLo] = splitKey(account.toBytes());
const [ownerHi, ownerLo] = splitKey(owner.toBytes());
const [destHi, destLo] = splitKey(dest.toBytes());

// ---- shared values ----
const mark = B(P.mark);
const openFee = B(P.openFee);
const C = B(P.tiers[1]) - openFee; // tier index 1
const N = 2997000000n;
const Fmax = B(P.Fmax);
assert.equal(Fmax, (B(P.maxRatePerHour) * B(P.rangeLifetimeSecs)) / 3600n);
const range = (w) => P.ranges.find((r) => r.widthBps === String(w));
const base = { ownerSecret: B(P.ownerSecret), salt: B(P.salt), N, C };
const mk = (side) => ({ ...base, side, commitment: commitment({ ...base, side }) });

const fixtures = {};
const open = (side) => {
  const r = range(1500);
  const inp = {
    ...mk(side), bandLo: B(P.bandLo), bandHi: B(P.bandHi), lo: B(r.lo), hi: B(r.hi), Fmax,
    maintBps: B(P.maintBps), maxLev: B(P.maxLev), maxNotional: B(P.maxNotional), seq: 0n, paramsVersion: B(P.paramsVersion),
  };
  assert.equal(openOk(inp), true, 'spec must accept open');
  return { circuit: 'open', inp, widthBps: 1500 };
};
fixtures.open_long_ok = open(0n);
fixtures.open_short_ok = open(1n);

{
  const r = range(2500);
  // Refresh budgets the lifetime headroom plus the funding that can accrue between proving and landing.
  const FmaxRefresh = B(P.FmaxRefresh);
  assert.equal(FmaxRefresh, Fmax + (B(P.maxRatePerHour) * B(P.refreshSlackSecs)) / 3600n);
  const inp = { ...mk(0n), E: mark, Isnap: 0n, Inow: 0n, Fmax: FmaxRefresh, lo: B(r.lo), hi: B(r.hi), maintBps: B(P.maintBps),
    seq: 1n, paramsVersion: B(P.paramsVersion) };
  assert.equal(healthyOverRange({ ...inp, Inow: 0n, Isnap: 0n }), true, 'spec must accept refresh');
  fixtures.refresh_ok = { circuit: 'refresh', inp, widthBps: 2500 };
}
const settle = (M) => {
  const s = { ...mk(0n), E: mark, M, Isnap: 0n, Iclose: 0n };
  const Pay = payout({ ...s, maxPayoutMult: B(P.maxPayoutMult) });
  return { circuit: 'settle', inp: { ...s, P: Pay, maxPayoutMult: B(P.maxPayoutMult), seq: 1n, paramsVersion: B(P.paramsVersion) } };
};
fixtures.settle_win = settle((mark * 11000n) / 10000n);
fixtures.settle_loss_zero = settle((mark * 5000n) / 10000n);
assert.ok(fixtures.settle_win.inp.P > C, 'win pays more than collateral');
assert.equal(fixtures.settle_loss_zero.inp.P, 0n, 'deep loss pays zero');

// ---- proving + groth16-solana encoding ----
const be32 = (x) => Array.from(toBytes32BE(BigInt(x)));
const FQ = 21888242871839275222246405745257275088696311157297823662689037894645226208583n;
const g1 = (p) => [...be32(p[0]), ...be32(p[1])];
const g1neg = (p) => [...be32(p[0]), ...be32((FQ - BigInt(p[1])) % FQ)];
const g2 = (p) => [p[0][1], p[0][0], p[1][1], p[1][0]].flatMap(be32); // x.c1||x.c0||y.c1||y.c0

const outDir = path.join(repoRoot, 'tests/fixtures/zk');
fs.mkdirSync(outDir, { recursive: true });
const str = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v.toString()]));

for (const [name, { circuit, inp, widthBps }] of Object.entries(fixtures)) {
  const input = { ...inp, accountHi, accountLo, ownerHi, ownerLo, ...(circuit === 'settle' ? { destHi, destLo } : {}) };
  const { proof, publicSignals } = await snarkjs.groth16.fullProve(
    Object.fromEntries(Object.entries(input).map(([k, v]) => [k, v.toString()])),
    path.join(buildDir, `${circuit}_js/${circuit}.wasm`), path.join(buildDir, `${circuit}_final.zkey`));
  assert.equal(await snarkjs.groth16.verify(rd(path.join(vkeyDir, `${circuit}_vkey.json`)), publicSignals, proof), true);
  const fx = {
    proof_a: g1neg(proof.pi_a), proof_b: g2(proof.pi_b), proof_c: g1(proof.pi_c),
    public: publicSignals.map(be32),
    meta: {
      circuit, name, note: 'DEV fixture; proof_a is negated for groth16-solana. inputs = every public+private circuit input except the hi/lo key halves, which derive from keys.',
      inputs: { ...str(inp), ...(widthBps ? { widthBps: String(widthBps) } : {}) },
      keys, keyHalves: str({ accountHi, accountLo, ownerHi, ownerLo, ...(circuit === 'settle' ? { destHi, destLo } : {}) }),
      testParams: 'zk/spec/test-params.json', marketId: P.marketId, accountId: P.accountId,
    },
  };
  fs.writeFileSync(path.join(outDir, `${name}.json`), JSON.stringify(fx));
  console.log('fixture', name, 'ok');
}
process.exit(0); // snarkjs keeps its wasm worker threads alive
