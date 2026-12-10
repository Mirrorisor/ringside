import { BN } from "../perps/anchor.js";
import type { MarketParams } from "./pilot-params.js";

/** The `initMarket` / `setParams` params argument (anchor camelCase, BN for u64/i64/u128). Authority price source (the only one a devnet build allows). */
export function anchorParams(P: MarketParams) {
  const bn = (x: bigint | number | string) => new BN(String(x));
  return {
    priceSource: { authority: {} }, maxMarkAgeSlots: bn(P.maxMarkAgeSlots), ratePerHour: bn(P.ratePerHour), maxRatePerHour: bn(P.maxRatePerHour),
    rangeLifetimeSecs: bn(P.rangeLifetimeSecs), rangeWidthsBps: [...P.rangeWidthsBps], graceSlots: bn(P.graceSlots), fillDelaySlots: bn(P.fillDelaySlots),
    claimWindowSecs: bn(P.claimWindowSecs), settleWindowSecs: bn(P.settleWindowSecs), bandBps: P.bandBps, maintBps: P.maintBps, maxLev: P.maxLev,
    maxNotional: bn(P.maxNotional), maxPayoutMult: P.maxPayoutMult, tiers: P.tiers.map(bn), openFee: bn(P.openFee), closeFee: bn(P.closeFee),
    keeperReward: bn(P.keeperReward), forfeitPenaltyBps: P.forfeitPenaltyBps, minPrivatePositions: P.minPrivatePositions,
    oiInsuranceMultBps: P.oiInsuranceMultBps, refreshSlackSecs: bn(P.refreshSlackSecs), openWindowSlots: bn(P.openWindowSlots),
  };
}

/** The chain account's current params as `MarketParams` (bigint); throws if a field is missing, so a failed or partial read never turns into a write. */
export function paramsFromAccount(a: Record<string, any>): MarketParams {
  const big = (k: string): bigint => { const v = a?.[k]; if (v === undefined || v === null) throw new Error(`market account has no ${k}`); return BigInt(v.toString()); };
  const num = (k: string): number => { const v = a?.[k]; if (typeof v !== "number") throw new Error(`market account has no ${k}`); return v; };
  const arr = <T>(k: string, f: (x: any) => T): T[] => { const v = a?.[k]; if (!Array.isArray(v) || v.length !== 3) throw new Error(`market account has no ${k}`); return v.map(f); };
  if (!a?.priceSource || !("authority" in a.priceSource)) throw new Error("market is not authority-priced");
  return {
    priceSource: "authority", maxMarkAgeSlots: big("maxMarkAgeSlots"), ratePerHour: big("ratePerHour"), maxRatePerHour: big("maxRatePerHour"),
    rangeLifetimeSecs: big("rangeLifetimeSecs"), rangeWidthsBps: arr("rangeWidthsBps", Number), graceSlots: big("graceSlots"), fillDelaySlots: big("fillDelaySlots"),
    claimWindowSecs: big("claimWindowSecs"), settleWindowSecs: big("settleWindowSecs"), bandBps: num("bandBps"), maintBps: num("maintBps"), maxLev: num("maxLev"),
    maxNotional: big("maxNotional"), maxPayoutMult: num("maxPayoutMult"), tiers: arr("tiers", (x) => BigInt(x.toString())), openFee: big("openFee"), closeFee: big("closeFee"),
    keeperReward: big("keeperReward"), forfeitPenaltyBps: num("forfeitPenaltyBps"), minPrivatePositions: num("minPrivatePositions"),
    oiInsuranceMultBps: num("oiInsuranceMultBps"), refreshSlackSecs: big("refreshSlackSecs"), openWindowSlots: big("openWindowSlots"),
  };
}
