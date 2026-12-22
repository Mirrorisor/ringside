// The program's BLS12-381 proof encoding, as zk/spec/bls12381.mjs: compressed Zcash / IETF points, 48-byte big-endian
// Fq elements, Fq2 as c1 then c0, flags in the top bits of the first byte (0x80 compressed, 0x40 infinity, 0x20 the
// larger y). The wire proof is -A (48) || B (96) || C (48) = 192 bytes.
import { ZK_CURVES } from "./curve.js";

const Q = ZK_CURVES.bls12381.q;
const FQ_BYTES = 48;

function fq(x: bigint): Uint8Array {
  if (x < 0n || x >= Q) throw new Error("bls12381: coordinate out of range");
  const out = new Uint8Array(FQ_BYTES);
  let t = x;
  for (let i = FQ_BYTES - 1; i >= 0; i--) { out[i] = Number(t & 0xffn); t >>= 8n; }
  return out;
}
const larger = (y: bigint) => y > Q - y;

/** snarkjs G1 point [x, y, z] -> compressed 48 bytes; `negate` encodes -P. */
export function g1Compressed(p: string[], negate = false): Uint8Array {
  if (BigInt(p[2]) === 0n) { const b = new Uint8Array(FQ_BYTES); b[0] = 0xc0; return b; }
  if (BigInt(p[2]) !== 1n) throw new Error("bls12381: G1 point not affine");
  const x = BigInt(p[0]);
  let y = BigInt(p[1]);
  if (negate) y = (Q - y) % Q;
  const b = fq(x);
  b[0] |= 0x80 | (larger(y) ? 0x20 : 0);
  return b;
}

/** snarkjs G2 point [[x0, x1], [y0, y1], [z0, z1]] -> compressed 96 bytes (x.c1 || x.c0). */
export function g2Compressed(p: string[][]): Uint8Array {
  if (BigInt(p[2][0]) === 0n && BigInt(p[2][1]) === 0n) { const b = new Uint8Array(2 * FQ_BYTES); b[0] = 0xc0; return b; }
  if (BigInt(p[2][0]) !== 1n || BigInt(p[2][1]) !== 0n) throw new Error("bls12381: G2 point not affine");
  const [x0, x1, y0, y1] = [p[0][0], p[0][1], p[1][0], p[1][1]].map((v) => BigInt(v));
  const b = new Uint8Array(2 * FQ_BYTES);
  b.set(fq(x1), 0);
  b.set(fq(x0), FQ_BYTES);
  const sign = y1 !== 0n ? larger(y1) : larger(y0);
  b[0] |= 0x80 | (sign ? 0x20 : 0);
  return b;
}
