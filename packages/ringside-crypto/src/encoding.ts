// SPDX-License-Identifier: Apache-2.0
// Scalars <-> field elements, as Arcium's public docs describe for Arcis types:
// each u8..u128 / i8..i128 / bool value is one element of F_{2^255-19}; signed values wrap
// modulo p (docs: BaseField25519::from_i8(-1) is p - 1). Floats and packed (Pack<T>) layouts
// are NOT covered here because the docs do not pin down their encoding.

import { P } from './field.js';

type Num = number | bigint;

function toBig(v: Num, what: string): bigint {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number' && Number.isSafeInteger(v)) return BigInt(v);
  throw new TypeError(`${what}: expected a bigint or a safe integer`);
}

function unsigned(bits: number) {
  const max = (1n << BigInt(bits)) - 1n;
  return (v: Num): bigint => {
    const x = toBig(v, `u${bits}`);
    if (x < 0n || x > max) throw new RangeError(`u${bits} out of range`);
    return x;
  };
}

function signed(bits: number) {
  const min = -(1n << BigInt(bits - 1));
  const max = (1n << BigInt(bits - 1)) - 1n;
  return (v: Num): bigint => {
    const x = toBig(v, `i${bits}`);
    if (x < min || x > max) throw new RangeError(`i${bits} out of range`);
    return ((x % P) + P) % P;
  };
}

/** Encode scalars as field elements (bigints in [0, p)). */
export const toField = {
  u8: unsigned(8),
  u16: unsigned(16),
  u32: unsigned(32),
  u64: unsigned(64),
  u128: unsigned(128),
  i8: signed(8),
  i16: signed(16),
  i32: signed(32),
  i64: signed(64),
  i128: signed(128),
  bool: (b: boolean): bigint => (b ? 1n : 0n),
  /** A raw field element / big integer; must already be in [0, p). */
  field: (v: Num): bigint => {
    const x = toBig(v, 'field');
    if (x < 0n || x >= P) throw new RangeError('field element out of range');
    return x;
  },
} as const;

function fromUnsigned(bits: number) {
  const max = (1n << BigInt(bits)) - 1n;
  return (f: bigint): bigint => {
    if (f < 0n || f > max) throw new RangeError(`value does not fit u${bits}`);
    return f;
  };
}

function fromSigned(bits: number) {
  const min = -(1n << BigInt(bits - 1));
  const max = (1n << BigInt(bits - 1)) - 1n;
  return (f: bigint): bigint => {
    if (f < 0n || f >= P) throw new RangeError('field element out of range');
    const x = f > (P - 1n) / 2n ? f - P : f;
    if (x < min || x > max) throw new RangeError(`value does not fit i${bits}`);
    return x;
  };
}

/** Decode field elements back to scalars (range-checked; throws instead of silently truncating). */
export const fromField = {
  u8: fromUnsigned(8),
  u16: fromUnsigned(16),
  u32: fromUnsigned(32),
  u64: fromUnsigned(64),
  u128: fromUnsigned(128),
  i8: fromSigned(8),
  i16: fromSigned(16),
  i32: fromSigned(32),
  i64: fromSigned(64),
  i128: fromSigned(128),
  bool: (f: bigint): boolean => {
    if (f !== 0n && f !== 1n) throw new RangeError('not a bool field element');
    return f === 1n;
  },
  field: (f: bigint): bigint => {
    if (f < 0n || f >= P) throw new RangeError('field element out of range');
    return f;
  },
} as const;
