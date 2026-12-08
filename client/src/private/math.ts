/**
 * Local-only maths on the owner's own REVEALED position. Transcribed from INTERFACE.md / ringside_private_math (`equity`,
 * `is_liquidatable`), scaled units (S = 1e9 per micro-USDC), i128 semantics via bigint. Nothing here is sent anywhere.
 * No DOM or browser globals.
 */
import { BPS, S } from "./layout.js";

/** What the maths needs: the revealed `collateral`/`pos` (scaled) and the PUBLIC `basis`. */
export interface Pos { collateral: bigint; pos: bigint; basis: bigint }
const abs = (x: bigint) => (x < 0n ? -x : x);

/** collateral + pos * ((mark − index) − basis), scaled units; negative = bad debt. */
export const equity = (a: Pos, mark: bigint, index: bigint) => a.collateral + a.pos * ((mark - index) - a.basis);
/** Unrealised PnL in micro-USDC (truncating). Funding is inside (mark − index). */
export const pnlMicro = (a: Pos, mark: bigint, index: bigint) => (a.pos * ((mark - index) - a.basis)) / S;
/** |pos| * mark / S, micro-USDC. */
export const notionalMicro = (a: Pos, mark: bigint) => (abs(a.pos) * mark) / S;
export const isLiquidatable = (a: Pos, mark: bigint, index: bigint, maintenanceBps: bigint) =>
  a.pos !== 0n && equity(a, mark, index) * BPS < abs(a.pos) * mark * maintenanceBps;

/**
 * The liquidation mark at the current funding index: for a long the highest liquidatable mark, for a short the lowest (scaled units per
 * lot). null when there is no position, or a long that is not liquidatable even at mark 1. Exact (binary search on the same predicate
 * as the circuit), because the condition is monotone in mark.
 */
export function liquidationMark(a: Pos, index: bigint, maintenanceBps: bigint): bigint | null {
  if (a.pos === 0n) return null;
  const liq = (m: bigint) => isLiquidatable(a, m, index, maintenanceBps);
  if (a.pos > 0n) {
    if (!liq(1n)) return null;
    let lo = 1n, hi = 2n;
    while (liq(hi)) hi *= 2n;
    while (hi - lo > 1n) { const mid = (lo + hi) / 2n; if (liq(mid)) lo = mid; else hi = mid; }
    return lo;
  }
  let hi = 1n;
  if (liq(1n)) return 1n;
  while (!liq(hi)) hi *= 2n;
  let lo = hi / 2n;
  while (hi - lo > 1n) { const mid = (lo + hi) / 2n; if (liq(mid)) hi = mid; else lo = mid; }
  return hi;
}

/**
 * Order sizing for the ticket: lots for `collateralMicro` at `leverage` (e.g. 3.5), at `mark`, capped by the market's max leverage and
 * max_qty. Guarantees qty*mark <= collateral*S*maxLeverage, the circuit's initial-margin test.
 */
export function sizeOrder(collateralMicro: bigint, leverage: number, mark: bigint, maxLeverage: bigint, maxQty: bigint): bigint {
  if (collateralMicro <= 0n || mark <= 0n || !(leverage >= 1)) return 0n;
  const levMilli = BigInt(Math.floor(leverage * 1000));
  let q = (collateralMicro * S * levMilli) / (mark * 1000n);
  const byLev = (collateralMicro * S * maxLeverage) / mark;
  if (q > byLev) q = byLev;
  if (q > maxQty) q = maxQty;
  return q;
}
/** USDC per lot from the scaled mark (1 scaled unit = 1e-15 USDC). */
export const markToUsdc = (mark: bigint) => Number(mark) / 1e15;
export const microToUsdc = (m: bigint) => Number(m) / 1e6;
