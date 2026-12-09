use anchor_lang::prelude::*;
use ringside_perps::Market as PerpsMarket;

pub const ZK_MARKET_SEED: &[u8] = b"zkmarket";
pub const ZK_VAULT_SEED: &[u8] = b"zkvault";

/// Hard bounds shared with the circuits (see globals): prices `< 2^96`, notional/collateral `< 2^48`,
/// funding index and `Fmax` `< 2^80`, bps `< 2^14`, `maxLev <= 100`.
pub const PRICE_BITS: u32 = 96;
pub const AMOUNT_BITS: u32 = 48;
pub const INDEX_BITS: u32 = 80;
pub const BPS_BITS: u32 = 14;
pub const MAX_LEV_LIMIT: u16 = 100;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug, InitSpace)]
pub enum PriceSource {
    /// Mark = `band_anchor_q64` of this `ringside_perps` market account.
    PerpsMarket(Pubkey),
    /// Mark = `mark_q64`, set by the authority (`set_mark`, devnet builds only).
    Authority,
}

/// The settable part of a market (`init_market`, `set_params`).
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub struct MarketParams {
    pub price_source: PriceSource,
    pub max_mark_age_slots: u64,
    pub rate_per_hour: u128,
    pub max_rate_per_hour: u128,
    pub range_lifetime_secs: i64,
    pub range_widths_bps: [u16; 3],
    pub grace_slots: u64,
    pub fill_delay_slots: u64,
    pub claim_window_secs: i64,
    pub maint_bps: u16,
    pub max_lev: u16,
    pub max_notional: u64,
    pub max_payout_mult: u16,
    pub tiers: [u64; 3],
    pub open_fee: u64,
    pub close_fee: u64,
    pub keeper_reward: u64,
    pub forfeit_penalty_bps: u16,
    pub min_private_positions: u32,
    pub oi_insurance_mult_bps: u16,
}

#[account]
#[derive(InitSpace)]
pub struct ZkMarket {
    /// Market number in the PDA seeds (`["zkmarket", id u32 le]`).
    pub id: u32,
    pub authority: Pubkey,
    pub usdc_mint: Pubkey,
    pub price_source: PriceSource,
    /// Authority-source mark (Q64) and the slot `set_mark` stored it.
    pub mark_q64: u128,
    pub mark_slot: u64,
    pub max_mark_age_slots: u64,
    /// Cumulative borrow-fee index, `FUNDING_SCALE = 1e12`, non-decreasing, `< 2^80`.
    pub funding_index: u128,
    pub last_funding_ts: i64,
    pub rate_per_hour: u128,
    pub max_rate_per_hour: u128,
    pub range_lifetime_secs: i64,
    pub range_widths_bps: [u16; 3],
    pub grace_slots: u64,
    pub fill_delay_slots: u64,
    pub claim_window_secs: i64,
    pub maint_bps: u16,
    pub max_lev: u16,
    pub max_notional: u64,
    pub max_payout_mult: u16,
    pub tiers: [u64; 3],
    pub open_fee: u64,
    pub close_fee: u64,
    pub keeper_reward: u64,
    pub forfeit_penalty_bps: u16,
    pub lp_capital: u64,
    pub insurance: u64,
    pub open_accounts: u32,
    pub min_private_positions: u32,
    pub oi_insurance_mult_bps: u16,
    /// Bumped by every `set_params`; bound into every proof so old proofs die with old parameters.
    pub params_version: u32,
    /// While false only the authority may move LP capital.
    pub public_lp: bool,
    pub bump: u8,
}

impl ZkMarket {
    pub fn apply(&mut self, p: &MarketParams) {
        self.price_source = p.price_source;
        self.max_mark_age_slots = p.max_mark_age_slots;
        self.rate_per_hour = p.rate_per_hour;
        self.max_rate_per_hour = p.max_rate_per_hour;
        self.range_lifetime_secs = p.range_lifetime_secs;
        self.range_widths_bps = p.range_widths_bps;
        self.grace_slots = p.grace_slots;
        self.fill_delay_slots = p.fill_delay_slots;
        self.claim_window_secs = p.claim_window_secs;
        self.maint_bps = p.maint_bps;
        self.max_lev = p.max_lev;
        self.max_notional = p.max_notional;
        self.max_payout_mult = p.max_payout_mult;
        self.tiers = p.tiers;
        self.open_fee = p.open_fee;
        self.close_fee = p.close_fee;
        self.keeper_reward = p.keeper_reward;
        self.forfeit_penalty_bps = p.forfeit_penalty_bps;
        self.min_private_positions = p.min_private_positions;
        self.oi_insurance_mult_bps = p.oi_insurance_mult_bps;
    }
}

#[error_code]
pub enum ZkError {
    #[msg("proof does not verify")]
    BadProof,
    #[msg("parameter out of range")]
    BadParams,
    #[msg("not the market authority")]
    Unauthorized,
    #[msg("this market is not priced by the authority")]
    NotAuthorityPriced,
    #[msg("set_mark is only available in devnet builds")]
    DevnetOnly,
    #[msg("mark out of range")]
    BadMark,
    #[msg("mark is stale")]
    StaleMark,
    #[msg("price account missing, wrong key or wrong owner")]
    BadPriceAccount,
    #[msg("withdrawal would leave LP capital below the payout reserve")]
    BelowReserve,
    #[msg("amount must be positive")]
    ZeroAmount,
    #[msg("arithmetic overflow")]
    Overflow,
    #[msg("funding index out of range")]
    FundingOverflow,
}

/// `max_rate_per_hour * range_lifetime_secs / 3600`: the index headroom every proof budgets.
pub fn fmax(m: &ZkMarket) -> u128 {
    // Params validation keeps this below 2^80, so the multiplication cannot overflow u128.
    m.max_rate_per_hour * (m.range_lifetime_secs.max(0) as u128) / 3600
}

/// Payout reserve: every open account could win its tier's maximum payout.
pub fn reserve(m: &ZkMarket) -> u128 {
    let max_tier = m.tiers.iter().copied().max().unwrap_or(0) as u128;
    (m.open_accounts as u128) * max_tier * (m.max_payout_mult as u128)
}

fn check_fresh(slot: u64, price_slot: u64, max_age: u64) -> Result<()> {
    let age = slot.checked_sub(price_slot).ok_or(ZkError::StaleMark)?;
    require!(age <= max_age, ZkError::StaleMark);
    Ok(())
}

/// The current mark price (Q64), `1 <= mark < 2^96`.
/// - `PerpsMarket(key)`: `rem[0]` must be that account, owned by the perps program and a perps `Market`;
///   mark = its `band_anchor_q64`, at most `max_mark_age_slots` old.
/// - `Authority`: the stored mark, same freshness.
pub fn current_mark(market: &ZkMarket, rem: &[AccountInfo], slot: u64) -> Result<u128> {
    let (mark, price_slot) = match market.price_source {
        PriceSource::Authority => (market.mark_q64, market.mark_slot),
        PriceSource::PerpsMarket(key) => {
            let ai = rem.first().ok_or(ZkError::BadPriceAccount)?;
            require_keys_eq!(ai.key(), key, ZkError::BadPriceAccount);
            require_keys_eq!(*ai.owner, ringside_perps::ID, ZkError::BadPriceAccount);
            let pm = PerpsMarket::try_deserialize(&mut &ai.try_borrow_data()?[..]).map_err(|_| error!(ZkError::BadPriceAccount))?;
            (pm.band_anchor_q64, pm.band_anchor_slot)
        }
    };
    check_fresh(slot, price_slot, market.max_mark_age_slots)?;
    require!(mark >= 1 && mark < (1u128 << PRICE_BITS), ZkError::BadMark);
    Ok(mark)
}

/// Rejects parameters the circuits or the accounting cannot represent.
pub fn validate_params(p: &MarketParams) -> Result<()> {
    let amt = 1u64 << AMOUNT_BITS;
    let bps = 1u16 << BPS_BITS;
    let min_tier = p.tiers.iter().copied().min().unwrap_or(0);
    require!(p.tiers.iter().all(|t| *t >= 1 && *t < amt), ZkError::BadParams);
    require!(p.range_widths_bps.iter().all(|w| *w >= 1 && *w < bps), ZkError::BadParams);
    require!(p.maint_bps >= 1 && p.maint_bps < bps, ZkError::BadParams);
    require!(p.max_lev >= 1 && p.max_lev <= MAX_LEV_LIMIT, ZkError::BadParams);
    require!(p.max_notional >= 1 && p.max_notional < amt, ZkError::BadParams);
    require!(p.max_payout_mult >= 1, ZkError::BadParams);
    require!(p.open_fee < min_tier && p.close_fee < min_tier && p.keeper_reward < min_tier, ZkError::BadParams);
    require!(p.forfeit_penalty_bps <= 10_000, ZkError::BadParams);
    require!(p.rate_per_hour <= p.max_rate_per_hour, ZkError::BadParams);
    require!(p.range_lifetime_secs > 0 && p.claim_window_secs > 0, ZkError::BadParams);
    require!(p.max_mark_age_slots >= 1, ZkError::BadParams);
    let f = p.max_rate_per_hour.checked_mul(p.range_lifetime_secs as u128).ok_or(ZkError::BadParams)? / 3600;
    require!(f < (1u128 << INDEX_BITS), ZkError::BadParams);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn market(source: PriceSource) -> ZkMarket {
        let mut m = ZkMarket::try_deserialize(&mut &{
            let mut d = ZkMarket::DISCRIMINATOR.to_vec();
            d.extend(vec![0u8; 8 + ZkMarket::INIT_SPACE]);
            d
        }[..])
        .unwrap_or_else(|_| panic!("zeroed market"));
        m.price_source = source;
        m.max_mark_age_slots = 150;
        m
    }

    /// Runs `f` with a perps `Market` account at `key` (owner `owner`) whose anchor is `q64` at `slot`.
    fn with_perps<R>(key: Pubkey, owner: Pubkey, q64: u128, slot: u64, f: impl FnOnce(&[AccountInfo]) -> R) -> R {
        let mut raw = vec![0u8; 8 + PerpsMarket::INIT_SPACE];
        let mut pm = PerpsMarket::try_deserialize(&mut &{
            let mut d = PerpsMarket::DISCRIMINATOR.to_vec();
            d.extend(vec![0u8; PerpsMarket::INIT_SPACE]);
            d
        }[..])
        .unwrap();
        pm.band_anchor_q64 = q64;
        pm.band_anchor_slot = slot;
        let mut w = &mut raw[..];
        pm.try_serialize(&mut w).unwrap();
        let mut lamports = 1u64;
        let ai = AccountInfo::new(&key, false, false, &mut lamports, &mut raw, &owner, false, 0);
        f(&[ai])
    }

    #[test]
    fn authority_mark_must_be_fresh_and_in_range() {
        let mut m = market(PriceSource::Authority);
        m.mark_q64 = 1u128 << 64;
        m.mark_slot = 1000;
        assert_eq!(current_mark(&m, &[], 1150).unwrap(), 1u128 << 64);
        assert!(current_mark(&m, &[], 1151).is_err(), "one slot too old");
        assert!(current_mark(&m, &[], 999).is_err(), "mark from the future");
        m.mark_q64 = 0;
        assert!(current_mark(&m, &[], 1000).is_err());
        m.mark_q64 = 1u128 << 96;
        assert!(current_mark(&m, &[], 1000).is_err());
    }

    #[test]
    fn perps_market_source_checks_key_owner_discriminator_and_age() {
        let key = Pubkey::new_unique();
        let m = market(PriceSource::PerpsMarket(key));
        let ok = with_perps(key, ringside_perps::ID, 5 << 64, 2000, |rem| current_mark(&m, rem, 2150));
        assert_eq!(ok.unwrap(), 5u128 << 64);
        assert!(with_perps(key, ringside_perps::ID, 5 << 64, 2000, |rem| current_mark(&m, rem, 2151)).is_err());
        assert!(with_perps(Pubkey::new_unique(), ringside_perps::ID, 5 << 64, 2000, |rem| current_mark(&m, rem, 2000)).is_err(), "wrong key");
        assert!(with_perps(key, Pubkey::new_unique(), 5 << 64, 2000, |rem| current_mark(&m, rem, 2000)).is_err(), "wrong owner");
        assert!(current_mark(&m, &[], 2000).is_err(), "missing account");
        // right key and owner but not a perps Market (wrong discriminator)
        let mut raw = vec![7u8; 8 + PerpsMarket::INIT_SPACE];
        let mut lamports = 1u64;
        let owner = ringside_perps::ID;
        let ai = AccountInfo::new(&key, false, false, &mut lamports, &mut raw, &owner, false, 0);
        assert!(current_mark(&m, &[ai], 2000).is_err());
    }

    #[test]
    fn reserve_and_fmax() {
        let mut m = market(PriceSource::Authority);
        m.tiers = [100, 1000, 10_000];
        m.max_payout_mult = 10;
        m.open_accounts = 3;
        assert_eq!(reserve(&m), 300_000);
        m.max_rate_per_hour = 100_000_000;
        m.range_lifetime_secs = 86_400;
        assert_eq!(fmax(&m), 2_400_000_000);
    }
}
