// The curve setting (spec/curve.json) and the range bounds every circuit relies on, checked on both curves,
// so the circuits stay sound whichever curve they are compiled for.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBn128, buildBls12381 } from 'ffjavascript';
import { CURVE, CURVES, bitLength, maxCompareBits } from '../spec/curve.mjs';

const zkRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const circuitFiles = ['circuits/open.circom', 'circuits/refresh.circom', 'circuits/settle.circom', 'circuits/lib/common.circom'];
const sources = circuitFiles.map((f) => [f, fs.readFileSync(path.join(zkRoot, f), 'utf8')]);

// Every literal width a circuit instantiates: GeqBig(n) and LessThan(n) compare, Bits(n) and Num2Bits(n) range-check.
function widths(kind) {
  const out = [];
  const re = new RegExp(`\\b${kind}\\((\\d+)\\)`, 'g');
  for (const [file, src] of sources) for (const m of src.matchAll(re)) out.push({ file, n: Number(m[1]) });
  return out;
}

test('spec/curve.json names a known curve and CURVE follows it', () => {
  const setting = JSON.parse(fs.readFileSync(path.join(zkRoot, 'spec/curve.json'), 'utf8')).curve;
  assert.ok(CURVES[setting]);
  assert.equal(CURVE, CURVES[setting]);
});

test('curve constants match ffjavascript (the library snarkjs proves with)', async () => {
  for (const [name, build] of [['bn254', buildBn128], ['bls12381', buildBls12381]]) {
    const c = await build(true);
    try {
      assert.equal(CURVES[name].r, BigInt(c.r.toString()), `${name} r`);
      assert.equal(CURVES[name].q, BigInt(c.q.toString()), `${name} q`);
      assert.equal(CURVES[name].fqBytes, Math.ceil(bitLength(CURVES[name].q) / 8), `${name} coordinate bytes`);
    } finally {
      await c.terminate();
    }
  }
  assert.equal(bitLength(CURVES.bn254.r), 254);
  assert.equal(bitLength(CURVES.bls12381.r), 255);
});

for (const curve of Object.values(CURVES)) {
  test(`${curve.name}: every comparison width fits (LessThan needs 2^(n+1) < r, circomlib caps n at 252)`, () => {
    const found = [...widths('GeqBig'), ...widths('LessThan')];
    assert.ok(found.length >= 5, 'expected to find the comparisons');
    for (const { file, n } of found) {
      assert.ok(n <= maxCompareBits(curve), `${file}: width ${n} > ${maxCompareBits(curve)} on ${curve.name}`);
      assert.ok(1n << BigInt(n + 1) < curve.r, `${file}: 2^${n + 1} >= r on ${curve.name}`);
    }
  });

  test(`${curve.name}: every range check is unique (2^n < r, so Num2Bits has one decomposition)`, () => {
    const found = [...widths('Bits'), ...widths('Num2Bits')];
    assert.ok(found.length >= 5, 'expected to find the range checks');
    for (const { file, n } of found) assert.ok(1n << BigInt(n) < curve.r, `${file}: Bits(${n}) on ${curve.name}`);
  });
}

test('HealthAt: both sides stay below 2^240 at the input bounds, so GeqBig(240) never wraps on either curve', () => {
  // Bounds from HealthAt: N < 2^48, C < 2^48, E,m < 2^96, dI,Fmax < 2^80, maintBps < 2^14.
  const max = (bits) => (1n << BigInt(bits)) - 1n;
  const F = 10n ** 12n;
  const B = 10n ** 4n;
  const [N, C, E, m, dI, Fmax, maint] = [max(48), max(48), max(96), max(96), max(80), max(80), max(14)];
  const lhs = C * E * F * B + N * m * B * F; // largest left side (either side selection)
  const rhs = N * (dI + Fmax) * E * B + N * m * B * F + N * m * maint * F; // largest right side
  assert.ok(lhs < 1n << 240n, 'left side');
  assert.ok(rhs < 1n << 240n, 'right side');
  for (const curve of Object.values(CURVES)) assert.ok(1n << 241n < curve.r, curve.name);
});
