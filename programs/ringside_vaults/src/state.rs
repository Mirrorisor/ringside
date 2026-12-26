//! Accounts, mandate and fee terms, and the share maths for mandate vaults (docs/vaults.md).

use anchor_lang::prelude::*;

pub const CONFIG_SEED: &[u8] = b"config";
pub const PENDING_AUTHORITY_SEED: &[u8] = b"pending_authority";
pub const VAULT_SEED: &[u8] = b"vault";
pub const VAULT_AUTH_SEED: &[u8] = b"vault_auth";
pub const VAULT_USDC_SEED: &[u8] = b"vault_usdc";
pub const DEPOSITOR_SEED: &[u8] = b"vdep";

/// Same virtual offset as the public perps LP (`ringside_perps::VIRTUAL_SHARES` / `VIRTUAL_ASSETS`), so the
/// first depositor cannot inflate the share price for the next one.
pub const VIRTUAL_SHARES: u128 = 1_000;
pub const VIRTUAL_ASSETS: u128 = 1;

pub const BPS: u64 = 10_000;
/// Written to every account at creation.
pub const ACCOUNT_VERSION: u8 = 1;
/// The mint's decimals: every amount here is micro-USDC.
pub const USDC_DECIMALS: u8 = 6;
pub const MAX_MARKETS: usize = 8;
/// The pilot has three tiers (100, 1,000 and 10,000 USDC).
pub const MAX_TIER_INDEX: u8 = 2;
pub const MAX_POSITIONS: u8 = 32;
pub const MIN_DRAWDOWN_BPS: u16 = 100;
pub const MAX_DRAWDOWN_BPS: u16 = 5_000;
pub const MIN_EPOCH_SECS: i64 = 3_600;
pub const MAX_EPOCH_SECS: i64 = 30 * 86_400;
/// Management fee cap: 2% a year (decision 5).
pub const MAX_MGMT_FEE_BPS: u16 = 200;
/// Performance fee cap: 20% above each depositor's high-water mark (decision 5).
pub const MAX_PERF_FEE_BPS: u16 = 2_000;
/// While anyone else holds shares the manager keeps at least 5% of them (decision 5).
pub const MANAGER_STAKE_BPS: u64 = 500;
/// Smallest stake a manager can create a vault with, micro-USDC (100 USDC).
pub const MIN_MANAGER_STAKE: u64 = 100_000_000;
/// The shares `MIN_MANAGER_STAKE` buys at creation. Others may deposit only while the manager holds at least these:
/// counted in shares, so a donation cannot meet it and a trading loss does not break it. No exit depends on it.
pub const MIN_MANAGER_SHARES: u64 = MIN_MANAGER_STAKE * VIRTUAL_SHARES as u64;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, Default, PartialEq, Eq, InitSpace)]
pub struct Mandate {
    /// Allowed private markets; `Pubkey::default()` marks an unused slot.
    pub markets: [Pubkey; MAX_MARKETS],
    pub max_tier_index: u8,
    pub max_positions: u8,
    pub max_positions_per_market: u8,
    /// Becomes `OwnerLimits.max_lev` in ringside_zk_perps (V PR1); the open proof enforces it.
    pub max_lev_bps: u32,
    /// Becomes `OwnerLimits.max_notional`, micro-USDC.
    pub max_notional: u64,
    /// Bit 0 long, bit 1 short. Checked by MandateCheck in phase 4.
    pub allowed_sides: u8,
    pub max_drawdown_bps: u16,
    /// 0 = off. At most `max_drawdown_bps`.
    pub daily_loss_bps: u16,
    /// Opens after a close in the same UTC day; `u16::MAX` = off (attack review's flip limit).
    pub max_daily_reopens: u16,
    /// 0 = off.
    pub max_hold_secs: i64,
    pub min_hold_secs: i64,
    pub max_market_share_bps: u16,
    pub epoch_secs: i64,
}

impl Mandate {
    pub fn market_count(&self) -> usize {
        self.markets.iter().filter(|m| **m != Pubkey::default()).count()
    }

    pub fn allows_market(&self, market: &Pubkey) -> bool {
        *market != Pubkey::default() && self.markets.contains(market)
    }

    pub fn validate(&self) -> bool {
        let mut seen: Vec<&Pubkey> = Vec::with_capacity(MAX_MARKETS);
        for m in self.markets.iter().filter(|m| **m != Pubkey::default()) {
            if seen.contains(&m) {
                return false;
            }
            seen.push(m);
        }
        !seen.is_empty()
            && self.max_tier_index <= MAX_TIER_INDEX
            && self.max_positions >= 1
            && self.max_positions <= MAX_POSITIONS
            && self.max_positions_per_market >= 1
            && self.max_positions_per_market <= self.max_positions
            && self.max_lev_bps >= BPS as u32
            && self.max_notional > 0
            && (1..=3).contains(&self.allowed_sides)
            && (MIN_DRAWDOWN_BPS..=MAX_DRAWDOWN_BPS).contains(&self.max_drawdown_bps)
            && self.daily_loss_bps <= self.max_drawdown_bps
            && self.max_hold_secs >= 0
            && self.min_hold_secs >= 0
            && (self.max_hold_secs == 0 || self.min_hold_secs < self.max_hold_secs)
            // With or without a maximum, every position can close within one trading period.
            && self.min_hold_secs < self.epoch_secs
            && self.max_market_share_bps >= 1
            && self.max_market_share_bps as u64 <= BPS
            && (MIN_EPOCH_SECS..=MAX_EPOCH_SECS).contains(&self.epoch_secs)
    }

    /// True when `next` is this mandate or tighter in every field (decision 6: fixed at creation, except
    /// tightening). A removed market, lower maximum, higher minimum, cleared side bit or lower loss limit
    /// tightens; anything else loosens. A turned-off limit (0, or `u16::MAX` for reopens) is the loosest.
    pub fn is_tightened_by(&self, next: &Mandate) -> bool {
        let markets_subset = next.markets.iter().filter(|m| **m != Pubkey::default()).all(|m| self.allows_market(m));
        let daily_loss_ok = match (self.daily_loss_bps, next.daily_loss_bps) {
            (0, _) => true,
            (_, 0) => false,
            (a, b) => b <= a,
        };
        let max_hold_ok = match (self.max_hold_secs, next.max_hold_secs) {
            (0, _) => true,
            (_, 0) => false,
            (a, b) => b <= a,
        };
        markets_subset
            && next.max_tier_index <= self.max_tier_index
            && next.max_positions <= self.max_positions
            && next.max_positions_per_market <= self.max_positions_per_market
            && next.max_lev_bps <= self.max_lev_bps
            && next.max_notional <= self.max_notional
            && next.allowed_sides & !self.allowed_sides == 0
            && next.max_drawdown_bps <= self.max_drawdown_bps
            && daily_loss_ok
            && next.max_daily_reopens <= self.max_daily_reopens
            && max_hold_ok
            && next.min_hold_secs >= self.min_hold_secs
            && next.max_market_share_bps <= self.max_market_share_bps
            // A shorter or longer trading period is neither tighter nor looser for depositors; it stays fixed.
            && next.epoch_secs == self.epoch_secs
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, Default, PartialEq, Eq, InitSpace)]
pub struct FeeTerms {
    pub mgmt_fee_bps_per_year: u16,
    pub perf_fee_bps: u16,
}

impl FeeTerms {
    pub fn validate(&self) -> bool {
        self.mgmt_fee_bps_per_year <= MAX_MGMT_FEE_BPS && self.perf_fee_bps <= MAX_PERF_FEE_BPS
    }

    /// Fees can only go down (decision 5).
    pub fn is_lowered_to(&self, next: &FeeTerms) -> bool {
        next.mgmt_fee_bps_per_year <= self.mgmt_fee_bps_per_year && next.perf_fee_bps <= self.perf_fee_bps
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, Default, PartialEq, Eq, InitSpace)]
#[repr(u8)]
pub enum VaultStatus {
    #[default]
    Active,
    /// Trading period over: opens stop until the vault is flat and the epoch flips (V PR5).
    Settling,
    /// Drawdown budget used: no more opens, ever; depositors leave at flat points.
    WindingDown,
}

/// The program's one config, created by the upgrade authority: who may pause, and the mock USDC every vault holds.
#[account]
#[derive(InitSpace)]
pub struct Config {
    pub authority: Pubkey,
    pub usdc_mint: Pubkey,
    /// While set, no new vault and no deposit; withdrawals keep working.
    pub paused: bool,
    pub bump: u8,
    /// Layout version (`ACCOUNT_VERSION`).
    pub version: u8,
    /// Zeroed; room for later fields without a resize.
    pub _reserved: [u8; 64],
}

/// A proposed authority handover, waiting for the successor to accept.
#[account]
#[derive(InitSpace)]
pub struct PendingAuthority {
    pub new_authority: Pubkey,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Vault {
    pub manager: Pubkey,
    pub vault_id: u64,
    pub usdc_mint: Pubkey,
    pub usdc: Pubkey,
    pub mandate: Mandate,
    pub fees: FeeTerms,
    /// Excludes the virtual offset.
    pub total_shares: u64,
    /// The manager's own shares, mirrored here for the stake rule.
    pub manager_shares: u64,
    /// Live positions (V PR3). 0 means flat.
    pub open_positions: u16,
    /// High-water mark of the share price, Q64 micro-USDC per share (drawdown budget).
    pub hwm_per_share_q64: u128,
    /// UTC day number of `day_start_price_q64`.
    pub day: i64,
    /// Share price at the first action of the day (daily loss limit), Q64 like the high-water mark. Per share, so
    /// deposits and withdrawals during the day do not move the limit.
    pub day_start_price_q64: u128,
    pub day_reopens: u16,
    pub epoch: u32,
    pub epoch_start_ts: i64,
    pub status: VaultStatus,
    pub created_ts: i64,
    pub bump: u8,
    pub authority_bump: u8,
    pub usdc_bump: u8,
    /// Layout version (`ACCOUNT_VERSION`).
    pub version: u8,
    /// Set by the manager: no deposit from anyone else. Withdrawals keep working.
    pub deposits_closed: bool,
    /// Zeroed; room for later fields without a resize.
    pub _reserved: [u8; 119],
}

impl Vault {
    pub fn is_flat(&self) -> bool {
        self.open_positions == 0
    }
}

#[account]
#[derive(InitSpace)]
pub struct Depositor {
    pub vault: Pubkey,
    pub wallet: Pubkey,
    pub shares: u64,
    /// Own high-water mark for the performance fee (V PR5), Q64 micro-USDC per share.
    pub hwm_per_share_q64: u128,
    /// USDC queued for the next flat point (V PR5).
    pub pending_deposit: u64,
    /// Shares queued for the next flat point (V PR5).
    pub pending_withdraw_shares: u64,
    pub bump: u8,
    /// Layout version (`ACCOUNT_VERSION`).
    pub version: u8,
    /// Zeroed; room for later fields without a resize.
    pub _reserved: [u8; 32],
}

#[error_code]
pub enum VaultError {
    #[msg("mandate out of range")]
    BadMandate,
    #[msg("fee terms out of range")]
    BadFees,
    #[msg("the vault has open positions")]
    NotFlat,
    #[msg("amount must be above zero")]
    ZeroAmount,
    #[msg("arithmetic overflow")]
    MathOverflow,
    #[msg("only the manager may do this")]
    Unauthorized,
    #[msg("wrong token mint")]
    WrongMint,
    #[msg("a mandate can only be tightened")]
    LoosensMandate,
    #[msg("fees can only be lowered")]
    RaisesFee,
    #[msg("manager stake below the minimum")]
    StakeTooLow,
    #[msg("the manager must keep 5% of shares while others are in")]
    ManagerStakeRule,
    #[msg("the vault is winding down")]
    WindingDown,
    #[msg("not enough shares")]
    InsufficientShares,
    #[msg("deposit too small to mint a share")]
    DustDeposit,
    #[msg("vaults can only be created on devnet builds")]
    NotEnabled,
    #[msg("the program is paused")]
    Paused,
    #[msg("only the program's upgrade authority may initialize it")]
    NotUpgradeAuthority,
    #[msg("not the proposed authority")]
    NotPendingAuthority,
    #[msg("fewer shares than the minimum asked for")]
    TooFewShares,
    #[msg("the manager has closed the vault to new deposits")]
    DepositsClosed,
    #[msg("the vault's own account cannot receive a withdrawal")]
    PayoutToVault,
    #[msg("the mint has a freeze authority")]
    FreezableMint,
}

/// Shares minted for `amount` micro-USDC when the vault holds `assets` and `total_shares` (rounds down: the
/// vault keeps the remainder).
pub fn shares_for(total_shares: u64, assets: u64, amount: u64) -> Option<u64> {
    let s = (amount as u128).checked_mul(total_shares as u128 + VIRTUAL_SHARES)? / (assets as u128 + VIRTUAL_ASSETS);
    u64::try_from(s).ok()
}

/// Micro-USDC paid for `shares` (rounds down: the vault keeps the remainder).
pub fn assets_for(total_shares: u64, assets: u64, shares: u64) -> Option<u64> {
    let a = (shares as u128).checked_mul(assets as u128 + VIRTUAL_ASSETS)? / (total_shares as u128 + VIRTUAL_SHARES);
    u64::try_from(a).ok()
}

/// Share price as Q64 micro-USDC per share, with the virtual offset.
pub fn price_per_share_q64(total_shares: u64, assets: u64) -> u128 {
    ((assets as u128 + VIRTUAL_ASSETS) << 64) / (total_shares as u128 + VIRTUAL_SHARES)
}

/// `x * mul / div` without overflow for `div > 0`, rounding down; None only if the result is over `u128`.
fn mul_div_floor(x: u128, mul: u64, div: u64) -> Option<u128> {
    if div == 0 {
        return None;
    }
    let (mul, div) = (mul as u128, div as u128);
    let (hi, lo) = (x >> 64, x & u64::MAX as u128);
    // x = hi * 2^64 + lo; every product below stays under 2^128 because mul and div are below 2^64.
    let hi_m = hi * mul;
    let (q_hi, r_hi) = (hi_m / div, hi_m % div);
    let lo_m = lo * mul;
    let (q_lo, r_lo) = (lo_m / div, lo_m % div);
    let (q_carry, r_carry) = ((r_hi << 64) / div, (r_hi << 64) % div);
    q_hi.checked_shl(64).filter(|v| v >> 64 == q_hi)?.checked_add(q_carry)?.checked_add(q_lo)?.checked_add((r_carry + r_lo) / div)
}

/// A depositor's high-water mark after adding `new_shares` bought at `price` to `old_shares` that carry `old_hwm`:
/// the share-weighted average of the two. With no old shares the mark restarts at the current price (a depositor
/// who left and re-enters owes nothing on gains made while out). Within 1 (Q64) of the exact average.
///
/// Rule for the performance fee (V PR5): a depositor's mark may only be blended right after their fee has been
/// charged at the deposit price, which leaves `price <= old_hwm`; never charge it after the blend. The same holds
/// for any other way shares are added (for example share transfers).
/// A blend below the old mark nets the old shares' loss against the new shares' gain; PR5 decides whether
/// that is the policy. The test `pr5_round_trip_cannot_lower_the_fee_owed` pins the rule once the fee exists.
pub fn weighted_hwm_q64(old_hwm: u128, old_shares: u64, price: u128, new_shares: u64) -> Option<u128> {
    if old_shares == 0 {
        return Some(price);
    }
    let total = old_shares.checked_add(new_shares)?;
    if price >= old_hwm {
        old_hwm.checked_add(mul_div_floor(price - old_hwm, new_shares, total)?)
    } else {
        old_hwm.checked_sub(mul_div_floor(old_hwm - price, new_shares, total)?)
    }
}

/// True when the manager may end up with `manager_shares` of `total_shares`: either nobody else is in, or the
/// manager keeps at least `MANAGER_STAKE_BPS` of all shares.
pub fn stake_rule_holds(total_shares: u64, manager_shares: u64) -> bool {
    total_shares == manager_shares || (manager_shares as u128) * BPS as u128 >= (total_shares as u128) * MANAGER_STAKE_BPS as u128
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mandate() -> Mandate {
        let mut markets = [Pubkey::default(); MAX_MARKETS];
        markets[0] = Pubkey::new_from_array([1; 32]);
        markets[1] = Pubkey::new_from_array([2; 32]);
        Mandate {
            markets,
            max_tier_index: 1,
            max_positions: 6,
            max_positions_per_market: 2,
            max_lev_bps: 30_000,
            max_notional: 5_000_000_000,
            allowed_sides: 3,
            max_drawdown_bps: 2_000,
            daily_loss_bps: 500,
            max_daily_reopens: 4,
            max_hold_secs: 72 * 3_600,
            min_hold_secs: 600,
            max_market_share_bps: 2_500,
            epoch_secs: 7 * 86_400,
        }
    }

    #[test]
    fn a_sensible_mandate_validates_and_broken_ones_do_not() {
        let m = mandate();
        assert!(m.validate());
        assert_eq!(m.market_count(), 2);
        let mut b = m;
        b.markets = [Pubkey::default(); MAX_MARKETS];
        assert!(!b.validate(), "no market");
        let mut b = m;
        b.markets[2] = b.markets[0];
        assert!(!b.validate(), "duplicate market");
        let mut b = m;
        b.max_tier_index = 3;
        assert!(!b.validate());
        let mut b = m;
        b.max_positions_per_market = 7;
        assert!(!b.validate());
        let mut b = m;
        b.allowed_sides = 0;
        assert!(!b.validate(), "no side");
        let mut b = m;
        b.daily_loss_bps = 2_001;
        assert!(!b.validate(), "daily loss above the drawdown budget");
        let mut b = m;
        b.min_hold_secs = b.max_hold_secs;
        assert!(!b.validate());
        // The minimum holding time stays below the trading period, with a maximum or without one.
        let mut b = m;
        b.max_hold_secs = 0;
        b.min_hold_secs = b.epoch_secs - 1;
        assert!(b.validate());
        b.min_hold_secs = b.epoch_secs;
        assert!(!b.validate(), "minimum hold of a whole period");
        b.min_hold_secs = i64::MAX;
        assert!(!b.validate());
        let mut b = m;
        b.epoch_secs = 60;
        assert!(!b.validate());
        let mut b = m;
        b.max_lev_bps = 9_999;
        assert!(!b.validate(), "leverage below 1x");
    }

    #[test]
    fn tightening_is_accepted_and_every_kind_of_loosening_is_refused() {
        let m = mandate();
        assert!(m.is_tightened_by(&m), "no change is fine");
        let mut t = m;
        t.markets[1] = Pubkey::default();
        t.max_positions = 4;
        t.max_lev_bps = 20_000;
        t.allowed_sides = 1;
        t.max_drawdown_bps = 1_000;
        t.daily_loss_bps = 200;
        t.max_daily_reopens = 2;
        t.max_hold_secs = 24 * 3_600;
        t.min_hold_secs = 1_200;
        assert!(m.is_tightened_by(&t));

        let loosen: Vec<Box<dyn Fn(&mut Mandate)>> = vec![
            Box::new(|x| x.markets[2] = Pubkey::new_from_array([3; 32])),
            Box::new(|x| x.max_tier_index = 2),
            Box::new(|x| x.max_positions = 7),
            Box::new(|x| x.max_positions_per_market = 3),
            Box::new(|x| x.max_lev_bps = 30_001),
            Box::new(|x| x.max_notional += 1),
            Box::new(|x| x.max_drawdown_bps = 2_001),
            Box::new(|x| x.daily_loss_bps = 0),
            Box::new(|x| x.daily_loss_bps = 501),
            Box::new(|x| x.max_daily_reopens = u16::MAX),
            Box::new(|x| x.max_hold_secs = 0),
            Box::new(|x| x.min_hold_secs = 599),
            Box::new(|x| x.max_market_share_bps = 2_501),
            Box::new(|x| x.epoch_secs = 86_400),
        ];
        for (i, f) in loosen.iter().enumerate() {
            let mut l = m;
            f(&mut l);
            assert!(!m.is_tightened_by(&l), "loosening #{i} must be refused");
        }
        let mut one_side = m;
        one_side.allowed_sides = 1;
        let mut other_side = m;
        other_side.allowed_sides = 2;
        assert!(!one_side.is_tightened_by(&other_side), "long only cannot become short only");
    }

    #[test]
    fn fees_only_go_down_and_are_capped() {
        let f = FeeTerms { mgmt_fee_bps_per_year: 200, perf_fee_bps: 2_000 };
        assert!(f.validate());
        assert!(!FeeTerms { mgmt_fee_bps_per_year: 201, perf_fee_bps: 0 }.validate());
        assert!(!FeeTerms { mgmt_fee_bps_per_year: 0, perf_fee_bps: 2_001 }.validate());
        assert!(f.is_lowered_to(&FeeTerms { mgmt_fee_bps_per_year: 100, perf_fee_bps: 2_000 }));
        let low = FeeTerms { mgmt_fee_bps_per_year: 100, perf_fee_bps: 1_000 };
        assert!(!low.is_lowered_to(&FeeTerms { mgmt_fee_bps_per_year: 101, perf_fee_bps: 1_000 }));
        assert!(!low.is_lowered_to(&FeeTerms { mgmt_fee_bps_per_year: 100, perf_fee_bps: 1_001 }));
    }

    #[test]
    fn first_deposit_mints_at_the_virtual_price_and_a_round_trip_never_gains() {
        // Empty vault: 1 USDC buys 1,000 shares per micro-USDC of the virtual asset.
        let s = shares_for(0, 0, 100_000_000).unwrap();
        assert_eq!(s, 100_000_000 * 1_000);
        // Out again at the same assets: never more than went in.
        let back = assets_for(s, 100_000_000, s).unwrap();
        assert!(back <= 100_000_000);
        for (total, assets, amount) in [(1u64, 1u64, 1u64), (1_000, 7, 3), (5_000_000, 123_456_789, 999_999), (u32::MAX as u64, 10, 1)] {
            let s = shares_for(total, assets, amount).unwrap();
            let a = assets_for(total + s, assets + amount, s).unwrap();
            assert!(a <= amount, "round trip gained: {total} {assets} {amount}");
        }
    }

    #[test]
    fn a_donation_cannot_steal_the_next_deposit() {
        // Attacker deposits 1 micro-USDC, then donates 1,000 USDC straight to the vault's USDC account.
        let s_att = shares_for(0, 0, 1).unwrap();
        let assets = 1 + 1_000_000_000;
        // A victim deposits 100 USDC.
        let s_vic = shares_for(s_att, assets, 100_000_000).unwrap();
        assert!(s_vic > 0, "victim must get shares");
        let total = s_att + s_vic;
        let after = assets + 100_000_000;
        let vic_out = assets_for(total, after, s_vic).unwrap();
        // The victim loses at most about 1% to rounding against the 1,000 virtual shares, not the deposit.
        assert!(vic_out >= 99_000_000, "victim got {vic_out}");
        // The attack costs the attacker far more than the victim loses: the virtual shares absorb the donation.
        let att_out = assets_for(total, after, s_att).unwrap();
        let attacker_loss = (1 + 1_000_000_000) - att_out;
        assert!(attacker_loss > 100 * (100_000_000 - vic_out), "attacker lost {attacker_loss}, victim {}", 100_000_000 - vic_out);
    }

    #[test]
    fn manager_stake_rule() {
        assert!(stake_rule_holds(100, 100), "manager alone");
        assert!(stake_rule_holds(0, 0));
        assert!(stake_rule_holds(1_000, 50), "exactly 5%");
        assert!(!stake_rule_holds(1_000, 49));
        assert!(stake_rule_holds(u64::MAX, u64::MAX / 20 + 1));
    }

    #[test]
    fn weighted_hwm_is_the_share_weighted_average() {
        // No old shares: the mark restarts at the current price, whatever the old mark was.
        assert_eq!(weighted_hwm_q64(900, 0, 500, 7), Some(500));
        // 100 shares at 1,000 plus 300 at 2,000 = 1,750.
        assert_eq!(weighted_hwm_q64(1_000, 100, 2_000, 300), Some(1_750));
        // Price below the old mark pulls it down by the new shares' weight.
        assert_eq!(weighted_hwm_q64(2_000, 300, 1_000, 100), Some(1_750));
        assert_eq!(weighted_hwm_q64(1_000, 5, 1_000, 5), Some(1_000));
        // Matches exact arithmetic where it fits in u128.
        for (h, os, p, ns) in [(12_345_678u128, 77u64, 99_999_999u128, 1_001u64), (99_999_999, 1_001, 12_345_678, 77), (1 << 60, 3, 5 << 60, 4)] {
            let exact = (h * os as u128 + p * ns as u128) / (os as u128 + ns as u128);
            let got = weighted_hwm_q64(h, os, p, ns).unwrap();
            assert!(got.abs_diff(exact) <= 1, "{got} vs {exact}");
        }
        // Big marks and share counts don't overflow: result stays between the two prices.
        let (h, p) = (price_per_share_q64(1, u64::MAX), 3u128 << 100);
        let got = weighted_hwm_q64(h, u64::MAX / 2, p, u64::MAX / 2).unwrap();
        assert!(got >= h.min(p) && got <= h.max(p));
        assert_eq!(weighted_hwm_q64(1, u64::MAX - 1, 2, 1), Some(1));
        assert_eq!(weighted_hwm_q64(5, u64::MAX, 6, 1), None, "share total overflows u64");
    }

    #[test]
    fn price_per_share_starts_at_one_thousandth() {
        assert_eq!(price_per_share_q64(0, 0), (1u128 << 64) / 1_000);
        assert!(price_per_share_q64(1_000_000, 2_000) > price_per_share_q64(1_000_000, 1_000));
    }
}
