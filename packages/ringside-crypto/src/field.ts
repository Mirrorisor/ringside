// SPDX-License-Identifier: Apache-2.0
// Arithmetic in F_p, p = 2^255 - 19 (the Curve25519 base field).
//
// Constant-time note: JavaScript BigInt operations are NOT constant time (their
// running time depends on operand size). This module avoids branches and early
// exits that depend on secret values, and only branches on public values such
// as exponents and lengths. See README.md, "Constant-time caveats".

/** The field modulus p = 2^255 - 19. */
export const P: bigint = (1n << 255n) - 19n;

/** Reduce any bigint (including negatives) into [0, p) without a sign branch. */
export function mod(a: bigint): bigint {
  return ((a % P) + P) % P;
}

export function add(a: bigint, b: bigint): bigint {
  return (a + b) % P;
}

export function sub(a: bigint, b: bigint): bigint {
  return (a - b + P) % P;
}

export function mul(a: bigint, b: bigint): bigint {
  return (a * b) % P;
}

/**
 * a^e mod p for a PUBLIC exponent e (the S-box exponents alpha and 1/alpha).
 * Left-to-right square-and-multiply: the loop shape depends only on e, never
 * on the (possibly secret) base.
 */
export function powPublic(a: bigint, e: bigint): bigint {
  let r = 1n;
  const bits = e.toString(2);
  for (let i = 0; i < bits.length; i++) {
    r = (r * r) % P;
    if (bits.charCodeAt(i) === 49 /* '1' */) r = (r * a) % P;
  }
  return r;
}

/** Multiplicative inverse via Fermat (a^(p-2)); a must be non-zero. Used only on public constants. */
export function inv(a: bigint): bigint {
  if (mod(a) === 0n) throw new RangeError('inverse of zero');
  return powPublic(mod(a), P - 2n);
}

/** x^-1 mod n for public values (extended Euclid). */
export function invMod(x: bigint, n: bigint): bigint {
  let [r0, r1] = [((x % n) + n) % n, n];
  let [s0, s1] = [1n, 0n];
  while (r1 !== 0n) {
    const q = r0 / r1;
    [r0, r1] = [r1, r0 - q * r1];
    [s0, s1] = [s1, s0 - q * s1];
  }
  if (r0 !== 1n) throw new RangeError('not invertible');
  return ((s0 % n) + n) % n;
}

/** Matrix-vector product over F_p (fixed loop bounds). */
export function matVec(m: readonly (readonly bigint[])[], v: readonly bigint[]): bigint[] {
  const out = new Array<bigint>(m.length);
  for (let i = 0; i < m.length; i++) {
    let acc = 0n;
    const row = m[i]!;
    for (let j = 0; j < v.length; j++) acc += row[j]! * v[j]!;
    out[i] = acc % P;
  }
  return out;
}

/** Little-endian bytes -> bigint (no reduction). */
export function bytesToBigIntLE(bytes: Uint8Array): bigint {
  let v = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) v = (v << 8n) | BigInt(bytes[i]!);
  return v;
}

/** bigint -> little-endian bytes of fixed length; throws if it does not fit. */
export function bigIntToBytesLE(value: bigint, length: number): Uint8Array {
  if (value < 0n) throw new RangeError('negative value');
  const out = new Uint8Array(length);
  let v = value;
  for (let i = 0; i < length; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  if (v !== 0n) throw new RangeError(`value does not fit in ${length} bytes`);
  return out;
}

/** Overwrite a byte buffer with zeros (best effort; JS may hold other copies). */
export function wipe(...bufs: (Uint8Array | undefined | null)[]): void {
  for (const b of bufs) if (b) b.fill(0);
}

/** Overwrite a bigint array with zeros (best effort; bigints themselves are immutable). */
export function wipeBig(arr: bigint[] | undefined | null): void {
  if (arr) for (let i = 0; i < arr.length; i++) arr[i] = 0n;
}

/** Constant-time-style equality of two byte arrays of equal length (no early exit). */
export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}
