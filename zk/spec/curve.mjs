// The proof curve, from spec/curve.json. Everything that depends on the curve reads it from here:
// the circom prime, the snarkjs curve name, the scalar field r (circuit and Poseidon field) and the
// base field q (proof point coordinates).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CURVES = Object.freeze({
  bn254: Object.freeze({
    name: 'bn254',
    circomPrime: 'bn128',
    snarkjs: 'bn128',
    // scalar field (circuit field)
    r: 21888242871839275222246405745257275088548364400416034343698204186575808495617n,
    // base field (point coordinates)
    q: 21888242871839275222246405745257275088696311157297823662689037894645226208583n,
    fqBytes: 32,
  }),
  bls12381: Object.freeze({
    name: 'bls12381',
    circomPrime: 'bls12381',
    snarkjs: 'bls12381',
    r: 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001n,
    q: 0x1a0111ea397fe69a4b1ba7b6434bacd764774b84f38512bf6730d2a0f6b0f6241eabfffeb153ffffb9feffffffffaaabn,
    fqBytes: 48,
  }),
});

const here = path.dirname(fileURLToPath(import.meta.url));
const setting = JSON.parse(fs.readFileSync(path.join(here, 'curve.json'), 'utf8')).curve;
if (!CURVES[setting]) throw new Error(`spec/curve.json: unknown curve ${setting}`);

/** The curve every circuit, key and proof in this repo is built for. */
export const CURVE = CURVES[setting];
export const FIELD = CURVE.r;

/** Number of bits in r (bn254: 254, bls12381: 255). */
export const bitLength = (x) => x.toString(2).length;

/**
 * Largest n for which circomlib's LessThan(n) / our GeqBig(n) is sound on a curve: LessThan computes
 * in + 2^n - in2 and reads bit n, so it needs 2^(n+1) < r; circomlib also asserts n <= 252.
 */
export const maxCompareBits = (curve = CURVE) => Math.min(252, bitLength(curve.r) - 2);
