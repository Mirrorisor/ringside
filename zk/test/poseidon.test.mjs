// Poseidon on BLS12-381: the parameter generator, the JS spec, the circom template and the client must agree.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildPoseidon } from 'circomlibjs';
import { CURVES } from '../spec/curve.mjs';
import { grainParams, roundNumbers, roundUpToMultiple, minpolyCondition, charPoly, isIrreducible, krylovRank, noShortSubspaceTrails } from '../spec/poseidon-grain.mjs';
import { DOMAINS, domainValue } from '../spec/domains.mjs';
import { poseidon } from '../spec/poseidon.mjs';
import { loadParams, permute, hash } from '../spec/poseidon-ref.mjs';
import { buildParams, OUTPUTS, WIDTHS } from '../scripts/make-poseidon.mjs';
import { load } from './helpers/tester.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BLS = loadParams(JSON.parse(fs.readFileSync(path.join(root, 'spec/poseidon-bls12381.json'), 'utf8')));
const BN_RP = { 2: 56, 3: 57, 4: 56, 5: 60 }; // circomlib's N_ROUNDS_P for t = 2..5

// The Poseidon authors' published test vectors for the BLS12-381 scalar field (hadeshash,
// code/test_vectors.txt: poseidonperm_x5_255_3 and poseidonperm_x5_255_5), permutation of [0, 1, ..., t-1].
const REFERENCE_VECTORS = {
  3: ['0x28ce19420fc246a05553ad1e8c98f5c9d67166be2c18e9e4cb4b4e317dd2a78a',
    '0x51f3e312c95343a896cfd8945ea82ba956c1118ce9b9859b6ea56637b4b1ddc4',
    '0x3b2b69139b235626a0bfb56c9527ae66a7bf486ad8c11c14d1da0c69bbe0f79a'],
  5: ['0x2a918b9c9f9bd7bb509331c81e297b5707f6fc7393dcee1b13901a0b22202e18',
    '0x65ebf8671739eeb11fb217f2d5c5bf4a0c3f210e3f3cd3b08b5db75675d797f7',
    '0x2cc176fc26bc70737a696a9dfd1b636ce360ee76926d182390cdb7459cf585ce',
    '0x4dc4e29d283afd2a491fe6aef122b9a968e74eff05341f3cc23fda1781dcb566',
    '0x03ff622da276830b9451b88b85e6184fd6ae15c8ab3ee25a5667be8592cce3b1'],
};

describe('parameter generator', () => {
  test('reproduces circomlib BN254 Poseidon constants exactly (t = 2..5)', async () => {
    // circomlibjs's package exports hide src/, so load the constants file by path.
    const ref = (await import(pathToFileURL(path.join(root, 'node_modules/circomlibjs/src/poseidon_constants.js')).href)).default;
    for (const t of WIDTHS) {
      const { C, M } = grainParams({ p: CURVES.bn254.r, t, RF: 8, RP: BN_RP[t] });
      assert.deepEqual(C, ref.C[t - 2].map((x) => BigInt(x)), `C, t=${t}`);
      assert.deepEqual(M, ref.M[t - 2].map((row) => row.map((x) => BigInt(x))), `M, t=${t}`);
    }
  });

  test('round numbers match circomlib on BN254 and give R_F 8 on BLS12-381', () => {
    for (const t of WIDTHS) {
      const bn = roundNumbers({ n: 254, t });
      assert.equal(bn.RF, 8);
      assert.equal(roundUpToMultiple(bn.RP, t), BN_RP[t], `BN254 t=${t}`);
      const bls = roundNumbers({ n: 255, t });
      assert.equal(bls.RF, 8);
      assert.equal(BLS.instances[t].RP, roundUpToMultiple(bls.RP, t), `BLS12-381 t=${t}`);
    }
    assert.deepEqual(WIDTHS.map((t) => BLS.instances[t].RP), [56, 57, 56, 60]);
  });

  test('BLS12-381 parameters reproduce the reference test vectors', () => {
    for (const [t, want] of Object.entries(REFERENCE_VECTORS)) {
      const got = permute([...Array(Number(t)).keys()].map(BigInt), BLS);
      assert.deepEqual(got.map((x) => '0x' + x.toString(16).padStart(64, '0')), want, `t=${t}`);
    }
  });

  test('generated files are up to date', () => {
    const params = buildParams(CURVES.bls12381);
    for (const [rel, render] of Object.entries(OUTPUTS)) {
      assert.equal(fs.readFileSync(path.join(root, rel), 'utf8'), render(params), `${rel}: run node scripts/make-poseidon.mjs`);
    }
  });

  test('MDS matrices: invertible, and the minimal-polynomial check recorded as computed', () => {
    const p = CURVES.bls12381.r;
    for (const t of WIDTHS) {
      const { M, minpolyCondition: recorded } = buildParams(CURVES.bls12381).instances[t];
      assert.notEqual(charPoly(M, p)[0], 0n, `M invertible, t=${t}`);
      assert.equal(minpolyCondition(M, p), recorded);
    }
    // Irreducibility test sanity: (x - 1)(x - 2) is reducible; on BN254 the t = 2..4 matrices pass, as circomlib's do.
    assert.equal(isIrreducible([2n, p - 3n, 1n], p), false);
    for (const t of [2, 3, 4]) {
      const { M } = grainParams({ p: CURVES.bn254.r, t, RF: 8, RP: BN_RP[t] });
      assert.equal(minpolyCondition(M, CURVES.bn254.r), true, `BN254 t=${t}`);
    }
  });
});

describe('MDS subspace trails', () => {
  // With one S-box per partial round, a subspace passes it only if it contains e0 or has first coordinate zero.
  // If e0 generates the whole space under M^r and under its transpose, no proper subspace of either kind is
  // invariant under M^r. Checked for r = 1..4t.
  test('every committed matrix has no subspace trail of period up to 4t', () => {
    const p = CURVES.bls12381.r;
    for (const t of WIDTHS) assert.equal(noShortSubspaceTrails(BLS.instances[t].M, p), true, `t=${t}`);
  });

  test('planted weak matrices are caught', () => {
    const p = CURVES.bls12381.r;
    // e1 is an invariant line with x0 = 0.
    const inactive = [[1n, 0n, 1n], [1n, 2n, 1n], [1n, 0n, 3n]];
    // e0 is an invariant line, so the S-box subspace maps to itself.
    const absorbing = [[2n, 1n, 1n], [0n, 1n, 1n], [0n, 1n, 3n]];
    // a swap of e1 and e2 is harmless for M but M^2 is the identity.
    const periodic = [[0n, 1n, 0n], [1n, 0n, 0n], [0n, 0n, 1n]];
    for (const M of [inactive, absorbing, periodic]) assert.equal(noShortSubspaceTrails(M, p), false);
    assert.equal(krylovRank([[2n, 0n], [0n, 3n]], [1n, 1n], p), 2);
    assert.equal(krylovRank([[2n, 0n], [0n, 3n]], [1n, 0n], p), 1);
  });
});

describe('JS spec', () => {
  test('with circomlib parameters it equals circomlib Poseidon (1 to 4 inputs)', async () => {
    const circomlib = await buildPoseidon();
    const bn = { p: CURVES.bn254.r, RF: 8, instances: {} };
    for (const t of WIDTHS) bn.instances[t] = { RP: BN_RP[t], ...grainParams({ p: CURVES.bn254.r, t, RF: 8, RP: BN_RP[t] }) };
    for (let n = 1; n <= 4; n++) {
      const inputs = Array.from({ length: n }, (_, i) => 1234567n * BigInt(i + 3) ** 40n % CURVES.bn254.r);
      assert.equal(hash(inputs, bn, 0n), circomlib.F.toObject(circomlib(inputs)), `${n} inputs`);
    }
  });

  test('rejects inputs outside the field', () => {
    assert.throws(() => hash([CURVES.bls12381.r], BLS, 0n), /not a field element/);
    assert.throws(() => hash([-1n], BLS, 0n), /not a field element/);
  });
});

describe('circom template', () => {
  // circom (wasm build) resolves includes relative to the including file, so the BN254 check circuit is written
  // next to the other test circuits, in a folder removed afterwards.
  const tmp = fs.mkdtempSync(path.join(root, 'test/circuits/tmp-poseidon-'));
  after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const inputsFor = (n, p, seed) => Array.from({ length: n }, (_, i) => (BigInt(seed) * 0x9e3779b97f4a7c15n ** BigInt(i + 2)) % p);

  for (let n = 1; n <= 4; n++) {
    test(`BLS12-381, ${n} input(s): matches the JS spec`, async () => {
      const c = await load(`t_PoseidonRefBls${n}.circom`, { prime: 'bls12381' });
      for (const seed of [0, 1, 77]) {
        const inputs = inputsFor(n, CURVES.bls12381.r, seed);
        const w = await c.calculateWitness({ inputs }, true);
        await c.checkConstraints(w);
        assert.equal(w[1], hash(inputs, BLS, 0n));
      }
      assert.equal(c.constraints.length, 3 * (8 * (n + 1) + BLS.instances[n + 1].RP));
    });
  }

  test('BN254 with circomlib constants: equals circomlib Poseidon(4)', async () => {
    const bn = { p: CURVES.bn254.r, RF: 8, instances: { 5: { RP: 60, ...grainParams({ p: CURVES.bn254.r, t: 5, RF: 8, RP: 60 }) } } };
    const { renderCircom } = await import('../scripts/make-poseidon.mjs');
    const consts = renderCircom({ ...bn, instances: Object.fromEntries(WIDTHS.map((t) => [t, t === 5 ? bn.instances[5] : { RP: BN_RP[t], ...grainParams({ p: CURVES.bn254.r, t, RF: 8, RP: BN_RP[t] }) }])) });
    fs.writeFileSync(path.join(tmp, 'consts.circom'), consts);
    fs.writeFileSync(path.join(tmp, 'main.circom'), `pragma circom 2.1.0;\ninclude "../../../circuits/lib/poseidon_ref.circom";\ninclude "consts.circom";\ncomponent main = PoseidonRef(4, 0);\n`);
    const c = await load(path.join(tmp, 'main.circom'), { prime: 'bn128' });
    const circomlib = await buildPoseidon();
    const inputs = inputsFor(4, CURVES.bn254.r, 5);
    const w = await c.calculateWitness({ inputs }, true);
    await c.checkConstraints(w);
    assert.equal(w[1], circomlib.F.toObject(circomlib(inputs)));
  });
});

// Vectors shared with the client test (client/test/zk-curve.test.mjs). Untagged rows keep the reference values;
// tagged rows cover every registry name at 1 to 4 inputs, the same inputs under two tags, and the known answers.
const R = CURVES.bls12381.r;
export const SHARED_INPUTS = [[1n], [1n, 2n], [1n, 2n, 3n], [1n, 2n, 3n, 4n], [R - 1n, 0n, 7n, 2n ** 200n]];
const EDGES = [[R - 1n], [0n, 1n], [0n, 1n, R - 1n], [R - 1n, 0n, 1n, R - 1n]];
const COMMIT = 'ringside/zk/commit/v1';
const POSSECRET = 'ringside/zk/possecret/v1';
function vectorRows() {
  const row = (name, inputs) => {
    const tag = name ? domainValue(name) : 0n;
    return {
      ...(name ? { name } : {}), domain: name ? '0x' + tag.toString(16) : '0',
      inputs: inputs.map((x) => '0x' + x.toString(16)), out: '0x' + hash(inputs, BLS, tag).toString(16),
    };
  };
  return [
    ...SHARED_INPUTS.map((inputs) => row(null, inputs)),
    row(null, [1n, 0n, 3n, 4n]),
    ...DOMAINS.flatMap((d) => EDGES.map((inputs) => row(d.name, inputs))),
    row(POSSECRET, [1n, 2n, 3n]),
    row(COMMIT, [1n, 0n, 3n, 4n]),
    row(POSSECRET, [1n, 0n, 3n, 4n]),
  ];
}
const vectorsFile = path.join(root, 'spec/poseidon-bls12381-vectors.json');

test('shared vectors file is up to date', () => {
  const want = vectorRows();
  if (process.env.WRITE_VECTORS) fs.writeFileSync(vectorsFile, JSON.stringify(want, null, 1) + '\n');
  assert.deepEqual(JSON.parse(fs.readFileSync(vectorsFile, 'utf8')), want);
});

// Computed apart from the repository's code.
test('known answers', () => {
  assert.equal(poseidon(POSSECRET, [1n, 2n, 3n]), 0x1d25f87e12c75a136f4cc86d61e4cce1f9b3450520e85b9d90ce918712c8de07n);
  assert.equal(poseidon(COMMIT, [1n, 0n, 3n, 4n]), 0x153e01ac3c8ebf08660b9bd9572e94ba1141aaffdd0240a714ba60265960a48bn);
  assert.equal(hash([1n, 0n, 3n, 4n], BLS, 0n), 0x3cf3fd2abb37adefeaa929f5097a48752338db0a9c508a261c67f799d9c8555fn);
});

describe('tagged vectors in circom', () => {
  const tmp = fs.mkdtempSync(path.join(root, 'test/circuits/tmp-domains-'));
  after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const fnName = (name) => `DOMAIN_${name.split('/')[2].toUpperCase()}()`;

  for (const name of [COMMIT, POSSECRET, 'ringside/zk/nullifier/v1']) {
    for (let n = 1; n <= 4; n++) {
      test(`${name}, ${n} input(s): circom equals the shared vectors`, async () => {
        const file = path.join(tmp, `${name.split('/')[2]}${n}.circom`);
        fs.writeFileSync(file, `pragma circom 2.1.0;\ninclude "../../../circuits/lib/poseidon_ref.circom";\ninclude "../../../circuits/lib/poseidon_constants_bls12381.circom";\ninclude "../../../circuits/lib/domains.circom";\ncomponent main = PoseidonRef(${n}, ${fnName(name)});\n`);
        const c = await load(file, { prime: 'bls12381' });
        const rows = vectorRows().filter((v) => v.name === name && v.inputs.length === n);
        assert.ok(rows.length > 0);
        for (const v of rows) {
          const w = await c.calculateWitness({ inputs: v.inputs.map(BigInt) }, true);
          await c.checkConstraints(w);
          assert.equal(w[1], BigInt(v.out));
        }
        assert.equal(c.constraints.length, 3 * (8 * (n + 1) + BLS.instances[n + 1].RP), 'the tag costs no constraints');
      });
    }
  }
});
