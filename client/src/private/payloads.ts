/**
 * Plaintext <-> field-element encoding for the ciphertext payloads in layout.ts, plus the program's public tags.
 * Pure functions plus WebCrypto sha256; no DOM.
 */
import { ORDER_FIELDS, VIEW_FIELDS, TAGS, type PayloadField } from "./layout.js";
import { PublicKey } from "@solana/web3.js";

/** Curve25519 base field p = 2^255 - 19 (Arcium's Rescue cipher works over it). */
export const FIELD_P = (1n << 255n) - 19n;

/**
 * Value -> field element with Rust-type range checks. Signed values map to p + v (field negation).
 * OPEN QUESTION (for Arcium/crypto): @arcium-hq/client does not export its encoder (`encodeAsRescueEncryptable`) and
 * INTERFACE.md does not say how i128 is encoded; p + v is the standard field mapping and is PROVISIONAL until an Arcis test
 * feeds a negative `pos` (a short) through a circuit and reads it back.
 */
export function encodeFields(fields: readonly PayloadField[], values: Record<string, bigint | number>): bigint[] {
  return fields.map(({ name, bits, signed }) => {
    if (!(name in values)) throw new Error(`missing field ${name}`);
    const v = BigInt(values[name]);
    if (signed) {
      const lim = 1n << BigInt(bits - 1);
      if (v < -lim || v >= lim) throw new Error(`${name} out of i${bits} range`);
      return v < 0n ? FIELD_P + v : v;
    }
    if (v < 0n || v >= 1n << BigInt(bits)) throw new Error(`${name} out of u${bits} range`);
    return v;
  });
}
export function decodeFields(fields: readonly PayloadField[], elems: readonly bigint[]): Record<string, bigint> {
  if (elems.length !== fields.length) throw new Error(`expected ${fields.length} fields, got ${elems.length}`);
  const out: Record<string, bigint> = {};
  fields.forEach(({ name, bits, signed }, i) => {
    const e = elems[i];
    if (signed) { const v = e > FIELD_P / 2n ? e - FIELD_P : e; const lim = 1n << BigInt(bits - 1); if (v < -lim || v >= lim) throw new Error(`${name} out of range (wrong key?)`); out[name] = v; }
    else { if (e < 0n || e >= 1n << BigInt(bits)) throw new Error(`${name} out of range (wrong key?)`); out[name] = e; }
  });
  return out;
}

export interface Order { side: 0 | 1; qty: bigint; collateral: bigint; binding: bigint }
export const encodeOrder = (o: Order) => encodeFields(ORDER_FIELDS, { ...o });
export function decodeOrder(e: readonly bigint[]): Order {
  const r = decodeFields(ORDER_FIELDS, e);
  if (r.side > 1n) throw new Error("side out of range (wrong key?)");
  return { side: Number(r.side) as 0 | 1, qty: r.qty, collateral: r.collateral, binding: r.binding };
}
/** The owner's revealed state, scaled units (see S). `pos > 0` long, `< 0` short. */
export interface ViewState { free: bigint; pos: bigint; collateral: bigint; salt: bigint }
export const encodeView = (v: ViewState) => encodeFields(VIEW_FIELDS, { ...v });
export const decodeView = (e: readonly bigint[]): ViewState => decodeFields(VIEW_FIELDS, e) as unknown as ViewState;

// ------------------------------------------------------------------ bytes helpers
export function leToBigInt(b: ArrayLike<number>): bigint { let v = 0n; for (let i = b.length - 1; i >= 0; i--) v = (v << 8n) | BigInt(b[i]); return v; }
export function bigIntToLe(v: bigint, len: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < len; i++) { out.push(Number(v & 0xffn)); v >>= 8n; }
  if (v !== 0n) throw new Error("value does not fit");
  return out;
}
export const u64le = (n: bigint) => Uint8Array.from(bigIntToLe(n, 8));
export const concat = (...p: Uint8Array[]) => { const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length; } return o; };
const utf8 = (s: string) => new TextEncoder().encode(s);
export async function sha256(...parts: Uint8Array[]): Promise<Uint8Array> {
  return new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", Uint8Array.from(concat(...parts))));
}
const key32 = (k: string | PublicKey) => (typeof k === "string" ? new PublicKey(k) : k).toBytes();

// ------------------------------------------------------------------ program tags (INTERFACE.md "Order ciphertext" and "Tags")
/** `binding = u128_le(sha256("ringside/open/v1" ‖ program_id ‖ market ‖ account ‖ owner ‖ seq_le8)[0..16])`; `seq` = PrivAccount.seq before the call. */
export async function orderBinding(a: { programId: string; market: string; account: string; owner: string; seq: bigint }): Promise<bigint> {
  const h = await sha256(utf8(TAGS.binding), key32(a.programId), key32(a.market), key32(a.account), key32(a.owner), u64le(a.seq));
  return leToBigInt(h.slice(0, 16));
}
/** `view_nonce(account, seq) = u128_le(sha256("ringside/view/v1" ‖ account ‖ seq_le8)[0..16])`. A revealed copy is current iff its view_nonce equals this at the account's current seq. */
export async function viewNonceFor(account: string, seq: bigint): Promise<bigint> {
  return leToBigInt((await sha256(utf8(TAGS.view), key32(account), u64le(seq))).slice(0, 16));
}
export async function commitTagFor(account: string, seq: bigint): Promise<bigint> {
  return leToBigInt((await sha256(utf8(TAGS.commit), key32(account), u64le(seq))).slice(0, 16));
}
