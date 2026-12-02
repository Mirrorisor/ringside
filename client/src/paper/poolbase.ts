/**
 * Shared pieces of the external-pool code (external.ts and the per-venue decoders in venues.ts): key validation, the decoded-pool shape and the
 * reject error. Pure, no I/O.
 */
import { b58, type ExternalInfo } from "./prices.js";

export type Venue = ExternalInfo["venue"];
export const VENUE_LABEL: Record<Venue, string> = { pumpswap: "PumpSwap", "raydium-cpswap": "Raydium CP-Swap", "raydium-amm": "Raydium AMM", "meteora-damm2": "Meteora DAMM v2", "meteora-dlmm": "Meteora DLMM" };
export const WSOL = "So11111111111111111111111111111111111111112";

export class PoolReject extends Error {
  constructor(public code: string, detail?: string) { super(detail ? `${code}: ${detail}` : code); }
}

// ---- base58 / key validation -------------------------------------------------------------------------------------
const ALPHA = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** 32 bytes, or null when `s` is not base58 of exactly 32 bytes. */
export function decodePubkey(s: unknown): Uint8Array | null {
  if (typeof s !== "string" || s.length < 32 || s.length > 44) return null;
  let n = 0n;
  for (const c of s) { const i = ALPHA.indexOf(c); if (i < 0) return null; n = n * 58n + BigInt(i); }
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0 && n > 0n; i--) { out[i] = Number(n & 0xffn); n >>= 8n; }
  if (n > 0n) return null;
  const zeros = s.length - s.replace(/^1+/, "").length;
  let lead = 0; while (lead < 32 && out[lead] === 0) lead++;
  return lead === zeros ? out : null; // the canonical encoding only (leading 1s match leading zero bytes)
}
export const isPoolAddress = (s: unknown): boolean => decodePubkey(s) !== null && s !== "11111111111111111111111111111111";
/** A decoded pubkey: 32 bytes, not the all-zero default key. */
export function keyAt(d: Uint8Array, o: number, what: string): string {
  const b = d.subarray(o, o + 32);
  if (b.length !== 32 || b.every((x) => x === 0)) throw new PoolReject("bad_pool_data", `${what} is not a valid key`);
  const s = b58(b);
  if (!isPoolAddress(s)) throw new PoolReject("bad_pool_data", `${what} is not a valid key`);
  return s;
}
export const hasDisc = (d: Uint8Array, p: Uint8Array | number[]) => d.length >= 8 && p.every((x, i) => d[i] === x);
export const dv = (d: Uint8Array) => new DataView(d.buffer, d.byteOffset, d.byteLength);
export const u128At = (d: Uint8Array, o: number): bigint => { const v = dv(d); return v.getBigUint64(o, true) | (v.getBigUint64(o + 8, true) << 64n); };

export interface DecodedPool {
  venue: Venue;
  baseMint: string; quoteMint: string; baseVault: string; quoteVault: string;
  /** Decimals stored in the pool state itself (CP-Swap, Raydium AMM v4), null where the pool does not hold them. */
  baseDecimals: number | null; quoteDecimals: number | null;
  /** Fees accrued inside each vault, subtracted from the balance to get the liquidity (CP-Swap: protocol + fund + creator fees; PumpSwap: protocol_fees + creator_fees; Raydium AMM v4: need_take_pnl; DAMM v2 / DLMM: protocol fees). */
  baseFees: bigint; quoteFees: bigint;
  /**
   * Signed amount added to the quote vault balance to PRICE the pool (PumpSwap `virtual_quote_reserves`, i128; 0 for CP-Swap). Per pump.fun's
   * pump-swap-sdk (types/sdk.ts, Pool.protocolFees): "vault balance + virtualQuoteReserves still prices the pool, but only
   * vault balance - protocolFees - creatorFees is liquidity".
   */
  quotePriceAdjust: bigint;
  /** Signed amount added to the TOKEN vault balance to price the pool: a reversed PumpSwap pool (WSOL as base) carries its virtual reserves on the token side. */
  basePriceAdjust?: bigint;
  /**
   * Set by venues that do not price from the vault balances (Meteora DAMM v2, DLMM): the pool's own price, already oriented as lamports per raw
   * token unit in Q64 (what `spotFromReserves` returns for the other venues).
   */
  spotQ64?: bigint;
}
