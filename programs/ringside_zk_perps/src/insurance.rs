//! ZKP-09: insurance. It backs the payout reserve as a top-up, is repaid ahead of LP withdrawals, and can be swept to
//! LP capital only in capped, delayed steps. Everything here moves value between `lp_capital` and `insurance`
//! (the vault never changes), so the vault identity `vault = lp + insurance + escrow` holds by construction.
use crate::state::{reserve, ZkMarket, ZkMarketExt};

/// Seconds between proposing an insurance sweep and executing it. Mainnet value: 7 days (the pilot's claim window).
/// A `devnet` build uses 1 hour, since the pilot's LP and authority are one party.
pub const fn sweep_delay_secs(devnet: bool) -> i64 {
    if devnet {
        3_600
    } else {
        604_800
    }
}
pub const INSURANCE_SWEEP_DELAY_SECS: i64 = sweep_delay_secs(cfg!(feature = "devnet"));
// A build without `devnet` must carry the 7-day delay (checked when that build compiles).
#[cfg(not(feature = "devnet"))]
const _: () = assert!(INSURANCE_SWEEP_DELAY_SECS == 604_800);

/// How long a sweep stays executable after its eta (M2): a proposal nobody executed in time expires and a new one has to be made,
/// with a new delay. 1 day; 1 hour in devnet builds.
pub const fn sweep_window_secs(devnet: bool) -> i64 {
    if devnet {
        3_600
    } else {
        86_400
    }
}
pub const INSURANCE_SWEEP_WINDOW_SECS: i64 = sweep_window_secs(cfg!(feature = "devnet"));

/// Whether the pending sweep (if any) has passed its execution window.
pub fn sweep_expired(ext: &ZkMarketExt, now: i64) -> bool {
    ext.sweep_amount > 0 && now > ext.sweep_eta.saturating_add(INSURANCE_SWEEP_WINDOW_SECS)
}

/// A sweep moves at most this share of the insurance above the floor.
pub const INSURANCE_SWEEP_MAX_BPS: u128 = 5_000;
/// The floor insurance keeps: at least this many keeper rewards...
pub const INSURANCE_FLOOR_REWARDS: u128 = 50;
/// ...and at least this share (bps) of the escrowed tiers.
pub const INSURANCE_FLOOR_TIER_BPS: u128 = 100;
/// A reserve top-up leaves this many keeper rewards in insurance.
pub const INSURANCE_TOPUP_KEEP_REWARDS: u64 = 10;

/// The insurance a sweep must leave: `max(50 keeper rewards, 1% of the escrowed tiers)`. The keeper reward counted is the larger of
/// the current one and `reward_floor`, the reward when the sweep was proposed (M3): lowering the reward lowers the floor only for
/// sweeps proposed afterwards, so never sooner than one sweep delay.
pub fn insurance_floor(m: &ZkMarket, reward_floor: u64) -> u128 {
    let reward = m.keeper_reward.max(reward_floor) as u128;
    (INSURANCE_FLOOR_REWARDS * reward).max(m.liable_tier_total * INSURANCE_FLOOR_TIER_BPS / 10_000)
}

/// The most one sweep can move now: half of the insurance above the floor.
pub fn sweep_cap(m: &ZkMarket, reward_floor: u64) -> u64 {
    let excess = (m.insurance as u128).saturating_sub(insurance_floor(m, reward_floor));
    (excess * INSURANCE_SWEEP_MAX_BPS / 10_000) as u64
}

/// The top-up the reserve needs and insurance can give: `min(reserve - lp, insurance - 10 keeper rewards)`.
pub fn top_up_amount(m: &ZkMarket) -> u64 {
    let short = reserve(m).saturating_sub(m.lp_capital as u128);
    let spare = m.insurance.saturating_sub(INSURANCE_TOPUP_KEEP_REWARDS.saturating_mul(m.keeper_reward));
    short.min(spare as u128) as u64
}

/// Moves insurance into `lp_capital` when the reserve exceeds it; returns the amount moved (0 = none).
/// `d <= insurance` and `ins_lent + d` is at most the insurance ever lent, so neither add can overflow in practice;
/// they are checked anyway and a failure leaves both balances unchanged.
pub fn top_up(m: &mut ZkMarket, ext: &mut ZkMarketExt) -> Option<u64> {
    let d = top_up_amount(m);
    if d == 0 {
        return Some(0);
    }
    let lp = m.lp_capital.checked_add(d)?;
    let lent = ext.ins_lent.checked_add(d)?;
    m.insurance -= d;
    m.lp_capital = lp;
    ext.ins_lent = lent;
    Some(d)
}

/// Senior repayment: lent insurance comes back out of the LP capital above the reserve. Returns the amount repaid.
pub fn repay(m: &mut ZkMarket, ext: &mut ZkMarketExt) -> u64 {
    let r = ext.ins_lent.min(m.lp_capital.saturating_sub(reserve(m).min(u64::MAX as u128) as u64));
    m.lp_capital -= r;
    m.insurance = m.insurance.saturating_add(r);
    ext.ins_lent -= r;
    r
}

/// With nothing liable and no LP capital left, the lent insurance has been paid out: forgive it. Returns the amount.
pub fn write_off(m: &ZkMarket, ext: &mut ZkMarketExt) -> u64 {
    if m.liable_accounts == 0 && ext.ins_lent > 0 && m.lp_capital == 0 {
        std::mem::take(&mut ext.ins_lent)
    } else {
        0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use anchor_lang::{AccountDeserialize, Discriminator, Space};

    fn zeroed<T: AccountDeserialize + Discriminator + Space>() -> T {
        let mut d = T::DISCRIMINATOR.to_vec();
        d.extend(vec![0u8; T::INIT_SPACE]);
        T::try_deserialize(&mut &d[..]).unwrap_or_else(|_| panic!("zeroed account"))
    }

    fn market(lp: u64, ins: u64, liable_payout: u128, liable_tier: u128, keeper: u64) -> ZkMarket {
        let mut m = zeroed::<ZkMarket>();
        m.lp_capital = lp;
        m.insurance = ins;
        m.liable_payout_total = liable_payout;
        m.liable_tier_total = liable_tier;
        m.keeper_reward = keeper;
        m.liable_accounts = u32::from(liable_payout > 0);
        m
    }

    #[test]
    fn sweep_delay_is_seven_days_off_devnet_and_one_hour_on_it() {
        assert_eq!(sweep_delay_secs(false), 7 * 24 * 3600);
        assert_eq!(sweep_delay_secs(true), 3_600);
        // The constant follows the build: unit tests run with `--features devnet`.
        assert_eq!(INSURANCE_SWEEP_DELAY_SECS, sweep_delay_secs(cfg!(feature = "devnet")));
    }

    #[test]
    fn floor_is_the_larger_of_fifty_rewards_and_one_percent_of_tiers() {
        // 50 rewards = 50 USDC; 1% of 10,000 USDC of tiers = 100 USDC.
        assert_eq!(insurance_floor(&market(0, 0, 0, 1_000_000_000, 1_000_000), 0), 50_000_000);
        assert_eq!(insurance_floor(&market(0, 0, 0, 10_000_000_000, 1_000_000), 0), 100_000_000);
        assert_eq!(insurance_floor(&market(0, 0, 0, 0, 1_000_000), 0), 50_000_000);
    }

    #[test]
    fn sweep_floor_keeps_the_reward_from_the_proposal() {
        // Reward lowered to 0 after the proposal: the floor still counts the proposal's reward.
        let m = market(0, 250_000_000, 0, 0, 0);
        assert_eq!(insurance_floor(&m, 1_000_000), 50_000_000);
        assert_eq!(sweep_cap(&m, 1_000_000), 100_000_000);
        assert_eq!(sweep_cap(&m, 0), 125_000_000, "a sweep proposed after the change uses the new reward");
        // A higher current reward wins.
        assert_eq!(insurance_floor(&market(0, 0, 0, 0, 2_000_000), 1_000_000), 100_000_000);
    }

    #[test]
    fn sweep_window_is_one_day_off_devnet_and_one_hour_on_it() {
        assert_eq!(sweep_window_secs(false), 86_400);
        assert_eq!(sweep_window_secs(true), 3_600);
    }

    #[test]
    fn sweep_cap_is_half_the_excess_over_the_floor() {
        let m = market(0, 250_000_000, 0, 0, 1_000_000); // floor 50 USDC, excess 200
        assert_eq!(sweep_cap(&m, 0), 100_000_000);
        assert_eq!(sweep_cap(&market(0, 50_000_000, 0, 0, 1_000_000), 0), 0, "at the floor");
        assert_eq!(sweep_cap(&market(0, 10_000_000, 0, 0, 1_000_000), 0), 0, "below the floor");
        assert_eq!(sweep_cap(&market(0, 51_000_001, 0, 0, 1_000_000), 0), 500_000, "rounds down");
    }

    #[test]
    fn top_up_covers_the_shortfall_and_keeps_ten_rewards() {
        let mut ext = zeroed::<ZkMarketExt>();
        let mut m = market(90, 1_000_000_000, 100, 0, 1_000_000);
        assert_eq!(top_up(&mut m, &mut ext), Some(10));
        assert_eq!((m.lp_capital, m.insurance, ext.ins_lent), (100, 999_999_990, 10));
        // Not short: nothing moves.
        assert_eq!(top_up(&mut m, &mut ext), Some(0));
        // Short by more than insurance can spare: stops at ten rewards.
        let mut m = market(0, 12_000_000, 50_000_000, 0, 1_000_000);
        let mut ext = zeroed::<ZkMarketExt>();
        assert_eq!(top_up(&mut m, &mut ext), Some(2_000_000));
        assert_eq!(m.insurance, 10_000_000);
        // Already below ten rewards: gives nothing.
        let mut m = market(0, 9_000_000, 50_000_000, 0, 1_000_000);
        assert_eq!(top_up(&mut m, &mut ext), Some(0));
        assert_eq!(m.insurance, 9_000_000);
    }

    #[test]
    fn repay_returns_only_what_the_lp_holds_above_the_reserve() {
        let mut ext = zeroed::<ZkMarketExt>();
        ext.ins_lent = 30;
        let mut m = market(110, 5, 100, 0, 1);
        assert_eq!(repay(&mut m, &mut ext), 10);
        assert_eq!((m.lp_capital, m.insurance, ext.ins_lent), (100, 15, 20));
        assert_eq!(repay(&mut m, &mut ext), 0, "idempotent when lp == reserve");
        m.lp_capital = 500;
        assert_eq!(repay(&mut m, &mut ext), 20, "never more than was lent");
        assert_eq!(ext.ins_lent, 0);
    }

    #[test]
    fn write_off_needs_no_liability_and_no_lp_capital() {
        let mut ext = zeroed::<ZkMarketExt>();
        ext.ins_lent = 7;
        assert_eq!(write_off(&market(0, 0, 100, 0, 1), &mut ext), 0, "liable accounts remain");
        assert_eq!(write_off(&market(5, 0, 0, 0, 1), &mut ext), 0, "LP still holds capital");
        assert_eq!(write_off(&market(0, 0, 0, 0, 1), &mut ext), 7);
        assert_eq!(ext.ins_lent, 0);
    }

    /// §5.1: once F-Z3 holds (`p <= C*M`) and the reserve is covered (`lp >= L >= T*M`), a settle leaves
    /// `lp + C - p >= L - T*M`, so insurance never has to pay at settle. Checked over a deterministic sweep
    /// of the domain (no proptest dependency in this crate).
    #[test]
    fn settle_never_needs_insurance() {
        let mut x: u64 = 0x9E37_79B9_7F4A_7C15;
        let mut next = move || {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            x
        };
        for _ in 0..20_000 {
            let t = (next() % (1u64 << 48)).max(1);
            let c = next() % t + 1; // 1 <= C <= T
            let mult = (next() % 1000 + 1) as u128;
            let p = (next() as u128) % (c as u128 * mult + 1); // p <= C*M
            let l = (t as u128 * mult) + (next() as u128 % (1u128 << 60)); // L >= T*M
            let lp = l + (next() as u128 % (1u128 << 60)); // lp >= L
            let lp_after = lp + c as u128 - p;
            let l_after = l - t as u128 * mult;
            assert!(lp_after >= l_after, "t={t} c={c} mult={mult} p={p}");
        }
    }
}
