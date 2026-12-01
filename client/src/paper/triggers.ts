/**
 * Pure rules for PAPER stop-loss / take-profit levels (no I/O, shared by the service and the UI). Prices are Q64 lamports per base unit,
 * the same units as the engine's mark. A long's stop-loss sits below the reference price(s) and its take-profit above; a short is the reverse.
 */
export type TriggerKind = "sl" | "tp";

/** Why `price` is not a valid `kind` level for a position on `side` (0 long, 1 short) against the reference prices (the current mark, and the limit price for a limit order); null when valid. */
export function triggerProblem(side: 0 | 1, kind: TriggerKind, price: bigint, refs: bigint[]): string | null {
  if (price <= 0n) return "must be a positive price";
  if (!refs.length) return null;
  const lo = refs.reduce((a, b) => (b < a ? b : a)), hi = refs.reduce((a, b) => (b > a ? b : a));
  const below = (side === 0) === (kind === "sl"); // long SL and short TP sit below
  if (below) return price < lo ? null : `must be below the ${refs.length > 1 ? "mark and limit price" : "current mark"} for a ${side === 0 ? "long" : "short"}`;
  return price > hi ? null : `must be above the ${refs.length > 1 ? "mark and limit price" : "current mark"} for a ${side === 0 ? "long" : "short"}`;
}

/** True when the mark has reached the level: a long's stop-loss at or below, take-profit at or above; a short is the reverse. */
export function triggerHit(side: 0 | 1, kind: TriggerKind, mark: bigint, price: bigint): boolean {
  const downward = (side === 0) === (kind === "sl");
  return downward ? mark <= price : mark >= price;
}

/** A resting limit order that opens or increases `side` fills when the mark has crossed the limit: a long buys at or below it, a short sells at or above it. */
export const limitCrossed = (side: 0 | 1, mark: bigint, limit: bigint): boolean => (side === 0 ? mark <= limit : mark >= limit);
