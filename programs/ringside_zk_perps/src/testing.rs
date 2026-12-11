//! Test support (`cfg(test)` and the `test-hooks` feature only).
use crate::state::{MarketParams, PriceSource};

/// The values of `zk/spec/test-params.json` (a unit test asserts they match).
pub fn test_params() -> MarketParams {
    MarketParams {
        price_source: PriceSource::Authority,
        max_mark_age_slots: 150,
        rate_per_hour: 0,
        max_rate_per_hour: 100_000_000,
        range_lifetime_secs: 86_400,
        range_widths_bps: [1500, 2500, 4000],
        grace_slots: 300,
        fill_delay_slots: 10,
        claim_window_secs: 604_800,
        settle_window_secs: 2_592_000,
        band_bps: 100,
        maint_bps: 1000,
        max_lev: 5,
        max_notional: 50_000_000_000,
        max_payout_mult: 10,
        tiers: [100_000_000, 1_000_000_000, 10_000_000_000],
        open_fee: 1_000_000,
        close_fee: 500_000,
        keeper_reward: 1_000_000,
        forfeit_penalty_bps: 1000,
        min_private_positions: 5,
        oi_insurance_mult_bps: 50_000,
        refresh_slack_secs: 120,
        open_window_slots: 300,
    }
}

pub const TEST_MARKET_ID: u32 = 1;
pub const TEST_MARK_Q64: u128 = 18_446_744_073_709_551_616;
pub const TEST_PARAMS_VERSION: u32 = 1;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::{fmax, validate_params};
    use std::path::PathBuf;

    #[test]
    fn test_params_match_test_params_json() {
        let p = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../zk/spec/test-params.json");
        let j: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap();
        let s = |k: &str| -> u128 { j[k].as_str().unwrap().parse().unwrap() };
        let arr = |k: &str| -> Vec<u128> { j[k].as_array().unwrap().iter().map(|v| v.as_str().unwrap().parse().unwrap()).collect() };
        let t = test_params();
        assert_eq!(t.max_mark_age_slots as u128, s("maxMarkAgeSlots"));
        assert_eq!(t.rate_per_hour, s("ratePerHour"));
        assert_eq!(t.max_rate_per_hour, s("maxRatePerHour"));
        assert_eq!(t.range_lifetime_secs as u128, s("rangeLifetimeSecs"));
        assert_eq!(t.range_widths_bps.map(|x| x as u128).to_vec(), arr("rangeWidthsBps"));
        assert_eq!(t.grace_slots as u128, s("graceSlots"));
        assert_eq!(t.fill_delay_slots as u128, s("fillDelaySlots"));
        assert_eq!(t.claim_window_secs as u128, s("claimWindowSecs"));
        assert_eq!(t.settle_window_secs as u128, s("settleWindowSecs"));
        assert_eq!(t.band_bps as u128, s("bandBps"));
        assert_eq!(t.maint_bps as u128, s("maintBps"));
        assert_eq!(t.max_lev as u128, s("maxLev"));
        assert_eq!(t.max_notional as u128, s("maxNotional"));
        assert_eq!(t.max_payout_mult as u128, s("maxPayoutMult"));
        assert_eq!(t.tiers.map(|x| x as u128).to_vec(), arr("tiers"));
        assert_eq!(t.open_fee as u128, s("openFee"));
        assert_eq!(t.close_fee as u128, s("closeFee"));
        assert_eq!(t.keeper_reward as u128, s("keeperReward"));
        assert_eq!(t.forfeit_penalty_bps as u128, s("forfeitPenaltyBps"));
        assert_eq!(t.min_private_positions as u128, s("minPrivatePositions"));
        assert_eq!(t.oi_insurance_mult_bps as u128, s("oiInsuranceMultBps"));
        assert_eq!(t.refresh_slack_secs as u128, s("refreshSlackSecs"));
        assert_eq!(t.open_window_slots as u128, s("openWindowSlots"));
        assert_eq!(TEST_MARK_Q64, s("mark"));
        assert_eq!(TEST_MARKET_ID as u128, s("marketId"));
        assert_eq!(TEST_PARAMS_VERSION as u128, s("paramsVersion"));
        assert_eq!(t.max_rate_per_hour * t.range_lifetime_secs as u128 / 3600, s("Fmax"));
        assert_eq!(t.max_rate_per_hour * t.range_lifetime_secs as u128 / 3600 + t.max_rate_per_hour * t.refresh_slack_secs as u128 / 3600, s("FmaxRefresh"));
        validate_params(&t).unwrap();
        let _ = fmax; // fmax(ZkMarket) is covered by the flow tests
    }
}
