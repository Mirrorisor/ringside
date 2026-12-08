/**
 * Private market: the position layout the client encrypts, and which fields are public vs hidden.
 *
 * SOURCE OF TRUTH (until the private-market program exists): the Arcium spike in
 * /workspace/ringside-arcium/liqcheck (commit 0c5d81b), `encrypted-ixs/src/lib.rs::Position` and
 * `programs/liqcheck/src/lib.rs::{open_position, EncPosition, Market}`. The spike's `open_position` takes
 * exactly 5 ciphertexts in this order: side u8, collateral u64, size_usd u64, entry_price_q64 u128,
 * funding_snapshot i128. Change this file (and its test) when the real program's interface lands.
 * No DOM or browser globals.
 */

export const SIDE_LONG = 0, SIDE_SHORT = 1;
export type Side = "long" | "short";

/** The secret part of a position, in the circuit's field order. USD amounts are USDC base units (6 dp). */
export interface PositionPlaintext {
  side: 0 | 1;
  collateral: bigint;      // u64
  sizeUsd: bigint;         // u64
  entryPriceQ64: bigint;   // u128, Q64.64
  fundingSnapshot: bigint; // i128
}

type Kind = { name: keyof PositionPlaintext; bits: number; signed: boolean };
/** Circuit order. Do not reorder: the MXE reads ciphertext i as field i. */
export const POSITION_FIELDS: readonly Kind[] = [
  { name: "side", bits: 8, signed: false },
  { name: "collateral", bits: 64, signed: false },
  { name: "sizeUsd", bits: 64, signed: false },
  { name: "entryPriceQ64", bits: 128, signed: false },
  { name: "fundingSnapshot", bits: 128, signed: true },
];
export const POSITION_CT_COUNT = POSITION_FIELDS.length; // 5, `ciphertexts: [[u8; 32]; 5]`

/** Curve25519 base field p = 2^255 - 19 (Arcium's Rescue cipher works over it). */
export const FIELD_P = (1n << 255n) - 19n;

/**
 * Plaintext -> field elements, with range checks per Rust type. Signed values map to p + v (field negation).
 * OPEN QUESTION: Arcium's own encoder (`encodeAsRescueEncryptable`) is not exported; p + v is the usual field
 * mapping and matches its `decodeRescueDecryptedToBigInt` description, but must be confirmed with an Arcis test
 * that feeds a negative funding_snapshot through `open_position`.
 */
export function encodePosition(p: PositionPlaintext): bigint[] {
  if (p.side !== 0 && p.side !== 1) throw new Error("side must be 0 (long) or 1 (short)");
  return POSITION_FIELDS.map(({ name, bits, signed }) => {
    const v = BigInt(p[name]);
    if (signed) {
      const lim = 1n << BigInt(bits - 1);
      if (v < -lim || v >= lim) throw new Error(`${name} out of i${bits} range`);
      return v < 0n ? FIELD_P + v : v;
    }
    if (v < 0n || v >= 1n << BigInt(bits)) throw new Error(`${name} out of u${bits} range`);
    return v;
  });
}

export function decodePosition(fields: bigint[]): PositionPlaintext {
  if (fields.length !== POSITION_CT_COUNT) throw new Error(`expected ${POSITION_CT_COUNT} fields, got ${fields.length}`);
  const signed = (v: bigint) => (v > FIELD_P / 2n ? v - FIELD_P : v);
  const side = Number(fields[0]);
  if (side !== 0 && side !== 1) throw new Error("decrypted side is not 0/1 (wrong key?)");
  return { side: side as 0 | 1, collateral: fields[1], sizeUsd: fields[2], entryPriceQ64: fields[3], fundingSnapshot: signed(fields[4]) };
}

// ---------------------------------------------------------------------------------------------------------------
// Visibility. One table drives both the UI labels and the tests, so the screen cannot claim more privacy than
// the program gives. Based on the spike program; re-check when the private-market program lands.
// ---------------------------------------------------------------------------------------------------------------
export type Visibility =
  | "public"            // anyone can read it on chain
  | "hidden"            // ciphertext on chain (Enc<Mxe>); nobody, including the owner, reads it from chain
  | "revealed-on-liq"   // hidden while open; the Liquidated event publishes it if the position is liquidated
  | "local";            // never on chain in any form; computed in this browser only

export interface FieldVisibility { key: string; label: string; vis: Visibility; note: string }

export const POSITION_VISIBILITY: readonly FieldVisibility[] = [
  { key: "owner", label: "Owner wallet", vis: "public", note: "EncPosition.owner is the paying wallet, in plaintext." },
  { key: "market", label: "Market", vis: "public", note: "EncPosition.market." },
  { key: "id", label: "Position id", vis: "public", note: "PDA seed [position, market, id]." },
  { key: "state", label: "Status / timing", vis: "public", note: "Opening, open, rejected or liquidated, plus the slot a check is pending since." },
  { key: "side", label: "Side (long/short)", vis: "revealed-on-liq", note: "Encrypted to the MXE." },
  { key: "collateral", label: "Margin (collateral)", vis: "revealed-on-liq", note: "Encrypted to the MXE. NOTE: if USDC moves in a public token transfer the amount leaks there; the spike moves no tokens." },
  { key: "sizeUsd", label: "Size", vis: "revealed-on-liq", note: "Encrypted to the MXE." },
  { key: "entryPriceQ64", label: "Entry price", vis: "revealed-on-liq", note: "Encrypted, but it is the public mark at open time, so the open slot narrows it down." },
  { key: "fundingSnapshot", label: "Funding snapshot", vis: "revealed-on-liq", note: "Encrypted, but equal to the public funding index at open time." },
  { key: "liqPrice", label: "Liquidation price", vis: "local", note: "Never on chain. Computed in your browser from your own decrypted order." },
  { key: "pnl", label: "Unrealised PnL", vis: "local", note: "Computed in your browser only." },
];

export const MARKET_VISIBILITY: readonly FieldVisibility[] = [
  { key: "mark", label: "Mark price", vis: "public", note: "Market.mark_q64." },
  { key: "funding", label: "Funding index", vis: "public", note: "Market.funding_index." },
  { key: "params", label: "Max leverage / maintenance", vis: "public", note: "Market.max_leverage, maintenance_bps." },
  { key: "count", label: "Open positions (count)", vis: "public", note: "Market.open_positions. With very few traders the count itself identifies them." },
  { key: "pending", label: "Pending MPC checks", vis: "public", note: "Market.pending, reduce_only after a stall." },
];
