/**
 * PAPER risk tiers: the program's tiers 0–2 (perps/math.ts, unchanged) plus a paper-only tier 3 for Hyperliquid majors, whose deep
 * markets support more leverage than a memecoin pool. Tier 3 exists only in the paper engine; the on-chain program has no such tier.
 *   tier 3: up to 20x (still capped by Hyperliquid's own maxLeverage per coin), maintenance 2.5% (half the 5% initial margin at 20x),
 *           fee 0.05%, loss budget 3% of the LP vault per market.
 */
import { tierParams as programTierParams, type TierParams } from "../perps/math.js";

export const TIER_MAJORS = 3;
const MAJORS: TierParams = { maxLeverage: 20n, maintenanceBps: 250n, feeBps: 5n, budgetBps: 300n };
export function paperTierParams(tier: number): TierParams {
  return tier === TIER_MAJORS ? MAJORS : programTierParams(tier);
}
