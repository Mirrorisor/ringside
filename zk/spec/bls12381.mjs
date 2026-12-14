// BLS12-381 point encodings for the on-chain verifier (Solana's BLS12-381 syscalls, SIMD-0388, big-endian mode):
// the Zcash / IETF serialization. Fq elements are 48 bytes big-endian; an Fq2 element is c1 then c0.
//   G1 uncompressed: x || y (96 bytes), G2 uncompressed: x.c1 || x.c0 || y.c1 || y.c0 (192 bytes).
//   Compressed: x only, with flags in the top 3 bits of the first byte: 0x80 compressed, 0x40 point at infinity,
//   0x20 y is the larger of y and -y (for Fq2, compare c1, or c0 when c1 is 0).
// Ringside's proof on the wire is compressed: -A (48) || B (96) || C (48) = 192 bytes, A negated as groth16-solana does.
import { CURVES } from './curve.mjs';

const Q = CURVES.bls12381.q;
const R = CURVES.bls12381.r;
const FQ = 48;

const big = (x) => BigInt(x);
function fq(x) {
  const v = big(x);
  if (v < 0n || v >= Q) throw new Error('bls12381: coordinate out of range');
  const out = new Uint8Array(FQ);
  let t = v;
  for (let i = FQ - 1; i >= 0; i--) { out[i] = Number(t & 0xffn); t >>= 8n; }
  return out;
}
const cat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const larger = (y) => y > Q - y; // y is the lexicographically larger of y, -y (y != 0)

// snarkjs points: G1 [x, y, z] (affine when z = 1, infinity when z = 0); G2 [[x0, x1], [y0, y1], [z0, z1]].
const isInfG1 = (p) => big(p[2]) === 0n;
const isInfG2 = (p) => big(p[2][0]) === 0n && big(p[2][1]) === 0n;
function affineG1(p) {
  if (big(p[2]) !== 1n) throw new Error('bls12381: G1 point not affine');
  return [big(p[0]), big(p[1])];
}
function affineG2(p) {
  if (big(p[2][0]) !== 1n || big(p[2][1]) !== 0n) throw new Error('bls12381: G2 point not affine');
  return [[big(p[0][0]), big(p[0][1])], [big(p[1][0]), big(p[1][1])]];
}

export function g1Uncompressed(p) {
  if (isInfG1(p)) { const b = new Uint8Array(2 * FQ); b[0] = 0x40; return b; }
  const [x, y] = affineG1(p);
  return cat(fq(x), fq(y));
}
export function g2Uncompressed(p) {
  if (isInfG2(p)) { const b = new Uint8Array(4 * FQ); b[0] = 0x40; return b; }
  const [[x0, x1], [y0, y1]] = affineG2(p);
  return cat(fq(x1), fq(x0), fq(y1), fq(y0));
}
export function g1Compressed(p) {
  if (isInfG1(p)) { const b = new Uint8Array(FQ); b[0] = 0xc0; return b; }
  const [x, y] = affineG1(p);
  const b = fq(x);
  b[0] |= 0x80 | (larger(y) ? 0x20 : 0);
  return b;
}
export function g2Compressed(p) {
  if (isInfG2(p)) { const b = new Uint8Array(2 * FQ); b[0] = 0xc0; return b; }
  const [[x0, x1], [y0, y1]] = affineG2(p);
  const b = cat(fq(x1), fq(x0));
  const sign = y1 !== 0n ? larger(y1) : larger(y0);
  b[0] |= 0x80 | (sign ? 0x20 : 0);
  return b;
}
export function negG1(p) {
  if (isInfG1(p)) return p;
  const [x, y] = affineG1(p);
  return [x.toString(), ((Q - y) % Q).toString(), '1'];
}

/** snarkjs Groth16 proof -> Ringside's 192-byte compressed wire proof {a: -A, b: B, c: C}. */
export function proofToWire(proof) {
  return { a: g1Compressed(negG1(proof.pi_a)), b: g2Compressed(proof.pi_b), c: g1Compressed(proof.pi_c) };
}

/** snarkjs verification key -> the program's verifying key: uncompressed points, IC[0..=n]. */
export function vkToProgram(vk) {
  if (vk.curve !== 'bls12381' || vk.protocol !== 'groth16') throw new Error('vkToProgram: need a BLS12-381 Groth16 key');
  return {
    nPublic: vk.nPublic,
    alpha_g1: g1Uncompressed(vk.vk_alpha_1),
    beta_g2: g2Uncompressed(vk.vk_beta_2),
    gamma_g2: g2Uncompressed(vk.vk_gamma_2),
    delta_g2: g2Uncompressed(vk.vk_delta_2),
    ic: vk.IC.map(g1Uncompressed),
  };
}

/** A public input as the program passes it: 32 bytes big-endian, below the scalar field order. */
export function scalarBE(x) {
  const v = big(x);
  if (v < 0n || v >= R) throw new Error('bls12381: public input not below r');
  const out = new Uint8Array(32);
  let t = v;
  for (let i = 31; i >= 0; i--) { out[i] = Number(t & 0xffn); t >>= 8n; }
  return out;
}
