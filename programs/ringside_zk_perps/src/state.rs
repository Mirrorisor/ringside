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
    /// How long after a clean close the owner can still `settle` before anyone may sweep the escrow to the LP.
    pub settle_window_secs: i64,
    /// The public price band around the mark at request: `[mark*(1e4-band_bps)/1e4, mark*(1e4+band_bps)/1e4]`.
    pub band_bps: u16,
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
    /// Index headroom (seconds of the maximum rate) a refresh proof may lag the on-chain funding index by.
    pub refresh_slack_secs: i64,
    /// Slots after the earliest fill slot during which a pending open can still be filled.
    pub open_window_slots: u64,
}

pub const ZK_ACCOUNT_SEED: &[u8] = b"zkacct";

pub const ZK_REFRESHER_SEED: &[u8] = b"zkrefresher";

/// A refresh delegate for one position (`["zkrefresher", account]`). The delegate may call
/// `refresh_delegated`, which moves the range only, and nothing else: it cannot request a close, settle or
/// move money. It still needs the position's opening to make the proof, which the owner hands over off chain.
/// `commitment` pins the delegation to the position it was set for, so a new position opened later at the
/// same address (same `account_id`) does not inherit it.
#[account]
#[derive(InitSpace)]
pub struct ZkRefresher {
    pub account: Pubkey,
    pub owner: Pubkey,
    pub refresher: Pubkey,
    pub commitment: [u8; 32],
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug, InitSpace)]
pub enum Status {
    PendingOpen,
    Open,
    PendingClose,
    Closed,
    Forfeited,
    Done,
}

/// One private position. Side, size and entry are never stored, only the commitment to them.
#[account]
#[derive(InitSpace)]
pub struct ZkAccount {
    pub market: Pubkey,
    pub owner: Pubkey,
    /// Account number in the PDA seeds (`["zkacct", market, owner, account_id u64 le]`).
    pub account_id: u64,
    pub commitment: [u8; 32],
    /// Opaque 64 bytes the owner's device wrote at request (nonce ‖ AEAD ciphertext ‖ tag) so it can recover
    /// the position from chain alone. Stored verbatim; never interpreted or changed by any instruction.
    pub memo: [u8; 64],
    pub tier_index: u8,
    /// Micro-USDC after the open fee (the proof's public `C`).
    pub collateral: u64,
    /// The open fee paid at request (the market's fee can change before the fill; a refund returns this).
    pub open_fee_paid: u64,
    /// `params_version` the open proof was made under; a fill under other parameters refunds.
    pub params_version: u32,
    /// The payout cap multiple in force when the position opened (snapshotted at `fill_open`, never
    /// changed by `refresh`); settle binds this, so later `set_params` cannot cut a winner's payout.
    pub max_payout_mult: u16,
    /// Exit terms snapshotted at `fill_open` (never changed by `refresh` or `set_params`): the close fee,
    /// forfeit penalty, claim window and grace period this position lives under.
    pub close_fee: u64,
    pub forfeit_penalty_bps: u16,
    pub claim_window_secs: i64,
    pub settle_window_secs: i64,
    pub grace_slots: u64,
    /// Risk terms snapshotted at `fill_open` (never changed by `set_params`): `refresh` proves under these,
    /// so a parameter change cannot make a live position unprovable or forfeitable.
    pub maint_bps: u16,
    pub range_widths_bps: [u16; 3],
    pub range_lifetime_secs: i64,
    pub refresh_slack_secs: i64,
    pub entry_q64: u128,
    pub funding_snapshot: u128,
    pub lo: u128,
    pub hi: u128,
    pub range_expiry: i64,
    /// 0 = in range.
    pub out_of_range_since: u64,
    /// Price-source slot of the last out-of-range observation (`mark_out_of_range`); `forfeit` needs the
    /// observation to be continuous (no gap longer than `max_mark_age_slots`).
    pub oor_price_slot: u64,
    pub seq: u64,
    pub status: Status,
    pub band_lo: u128,
    pub band_hi: u128,
    pub request_slot: u64,
    pub close_mark_q64: u128,
    pub close_index: u128,
    pub closed_ts: i64,
    pub bump: u8,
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
    pub settle_window_secs: i64,
    pub band_bps: u16,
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
    /// Accounts counted for `private_ok`: status `Open` or `PendingClose` (decremented at `fill_close` and
    /// `forfeit`; `PrivateOk` is emitted on every change).
    pub open_accounts: u32,
    /// Accounts holding an unsettled escrow (every status except `Done`); sizes the payout reserve (Ruling R4).
    pub liable_accounts: u32,
    /// Sum over non-Done accounts of `tier x the account's own max_payout_mult` (Ruling R6): the exact
    /// amount the LP must keep for payouts, immune to later `set_params`.
    pub liable_payout_total: u128,
    /// Sum over non-Done accounts of their tier: the OI cap bounds `liable_tier_total x max_lev`.
    pub liable_tier_total: u128,
    pub min_private_positions: u32,
    pub oi_insurance_mult_bps: u16,
    pub refresh_slack_secs: i64,
    pub open_window_slots: u64,
    /// Bumped by every `set_params`; bound into every proof so old proofs die with old parameters.
    pub params_version: u32,
    /// While false only the authority may move LP capital.
    pub public_lp: bool,
    pub bump: u8,
}

impl ZkMarket {
    /// An account became `Done`: its escrow no longer needs a payout reserve (Rulings R4, R6).
    pub fn release(&mut self, liability: u128, tier: u128) -> Result<()> {
        self.liable_accounts = self.liable_accounts.checked_sub(1).ok_or(ZkError::Overflow)?;
        self.liable_tier_total = self.liable_tier_total.checked_sub(tier).ok_or(ZkError::Overflow)?;
        self.liable_payout_total = self.liable_payout_total.checked_sub(liability).ok_or(ZkError::Overflow)?;
        Ok(())
    }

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
        self.settle_window_secs = p.settle_window_secs;
        self.band_bps = p.band_bps;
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
        self.refresh_slack_secs = p.refresh_slack_secs;
        self.open_window_slots = p.open_window_slots;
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
    #[msg("range is not on the market's width grid around the current mark")]
    BadRange,
    #[msg("price band must contain the current mark")]
    BadBand,
    #[msg("tier index out of range")]
    BadTier,
    #[msg("open interest cap reached")]
    OiCapReached,
    #[msg("account is not in the right status")]
    WrongStatus,
    #[msg("fill delay has not passed")]
    FillTooEarly,
    #[msg("the position is in range and unexpired, or its out-of-range clock is not running")]
    NotOutOfRange,
    #[msg("the grace period has not elapsed")]
    GraceNotElapsed,
    #[msg("the claim window for this forfeited position is over")]
    ClaimWindowClosed,
    #[msg("the claim window is still open")]
    ClaimWindowOpen,
    #[msg("the price source cannot be changed after the market is created")]
    PriceSourceImmutable,
    #[msg("max_rate_per_hour cannot be raised while positions are open")]
    RateRaiseWithOpenPositions,
    #[msg("the price was observed before the request; wait for a newer one")]
    PriceNotNewer,
    #[msg("the funding index the proof was made for is ahead of, or too far behind, the current one")]
    ProofIndexOutOfSlack,
    #[msg("the keeper reward wallet cannot be the vault")]
    KeeperIsVault,
    #[msg("only the program's upgrade authority may create a market")]
    NotUpgradeAuthority,
    #[msg("the refresh delegate was set for an earlier position at this address")]
    RefresherStale,
    #[msg("the owner cannot be their own refresh delegate")]
    RefresherIsOwner,
}

/// Moves the funding index to `now` (`rate_per_hour` capped at the maximum, never decreasing). Every
/// instruction that reads the index calls this first, so no proof or settlement uses a stale one.
/// Sub-unit remainders are kept by not moving the clock on a zero step, except at rate 0 (nothing to keep,
/// and a later rate change must not apply retroactively).
pub fn accrue_funding(m: &mut ZkMarket, now: i64) -> Result<()> {
    let dt = now.saturating_sub(m.last_funding_ts);
    if dt <= 0 {
        return Ok(());
    }
    let rate = m.rate_per_hour.min(m.max_rate_per_hour);
    if rate == 0 {
        m.last_funding_ts = now;
        return Ok(());
    }
    let delta = rate.checked_mul(dt as u128).ok_or(ZkError::Overflow)? / 3600;
    if delta == 0 {
        return Ok(());
    }
    let next = m.funding_index.checked_add(delta).ok_or(ZkError::FundingOverflow)?;
    require!(next < (1u128 << INDEX_BITS), ZkError::FundingOverflow);
    m.funding_index = next;
    m.last_funding_ts = now;
    Ok(())
}

/// `max_rate_per_hour * lifetime_secs / 3600`: the index headroom a proof budgets.
pub fn fmax_for(max_rate_per_hour: u128, lifetime_secs: i64) -> u128 {
    // Params validation keeps this below 2^80, so the multiplication cannot overflow u128.
    max_rate_per_hour * (lifetime_secs.max(0) as u128) / 3600
}

/// The headroom an open proof budgets: the market's current lifetime.
pub fn fmax(m: &ZkMarket) -> u128 {
    fmax_for(m.max_rate_per_hour, m.range_lifetime_secs)
}

/// The funding that can accrue between a refresh proof being made and landing:
/// `max_rate_per_hour * refresh_slack_secs / 3600` (the position's own snapshotted seconds). `refresh` accepts a proof whose `Inow` lags the
/// on-chain index by at most this, and the proof's `Fmax` includes it.
pub fn refresh_slack(max_rate_per_hour: u128, refresh_slack_secs: i64) -> u128 {
    fmax_for(max_rate_per_hour, refresh_slack_secs)
}

/// Payout reserve: every account with an unsettled escrow could win its tier times the cap multiple it
/// opened under; summed per account so a later `set_params` cannot free that capital (Ruling R6).
pub fn reserve(m: &ZkMarket) -> u128 {
    m.liable_payout_total
}

impl ZkAccount {
    /// What this account can at most be paid: its tier (collateral plus open fee) times its own cap multiple.
    pub fn max_liability(&self) -> u128 {
        (self.collateral as u128 + self.open_fee_paid as u128) * (self.max_payout_mult as u128)
    }

    /// Out of range now: mark below `lo` or above `hi` (the edges are inside), or the range has expired.
    /// A parameter change does not start any clock: a live position keeps the risk terms it opened under.
    pub fn out_of_range(&self, mark: u128, now: i64) -> bool {
        mark < self.lo || mark > self.hi || now > self.range_expiry
    }

    /// The tier this account escrowed (collateral plus open fee).
    pub fn tier(&self) -> u128 {
        self.collateral as u128 + self.open_fee_paid as u128
    }
}

/// Whether `[lo, hi]` is one of the market's grid ranges around `mark`: `hi/lo` equals the
/// `(1e4+w)/(1e4-w)` ratio of some width `w` within 1 bps, `mark` is inside, and the centre is within
/// 5% of the half-width of `mark`. Order (`lo <= hi`) is enforced here too (circuits do not).
pub fn range_on_grid(widths: &[u16; 3], lo: u128, hi: u128, mark: u128) -> bool {
    if lo < 1 || lo > hi || hi >= (1u128 << PRICE_BITS) || mark < lo || mark > hi {
        return false;
    }
    // hi < 2^96 so hi * 1e4 fits u128
    let ratio = hi * 10_000 / lo;
    let ok_width = widths.iter().any(|w| {
        let w = *w as u128;
        if w >= 10_000 {
            return false;
        }
        let want = (10_000 + w) * 10_000 / (10_000 - w);
        ratio.abs_diff(want) <= 1
    });
    // centre within 5% of the half-width: |(lo+hi)/2 - mark| <= (hi-lo)/2 / 20, doubled to stay in integers
    let twice_centre = lo + hi;
    let twice_mark = mark * 2;
    let off = twice_centre.abs_diff(twice_mark);
    ok_width && off * 20 <= hi - lo
}

fn check_fresh(slot: u64, price_slot: u64, max_age: u64) -> Result<()> {
    let age = slot.checked_sub(price_slot).ok_or(ZkError::StaleMark)?;
    require!(age <= max_age, ZkError::StaleMark);
    Ok(())
}

/// The current mark price (Q64), `1 <= mark < 2^96`, and the slot the price source observed it at.
/// - `PerpsMarket(key)`: `rem[0]` must be that account, owned by the perps program and a perps `Market`;
///   mark = its `band_anchor_q64`, at most `max_mark_age_slots` old.
/// - `Authority`: the stored mark, same freshness.
pub fn current_mark(market: &ZkMarket, rem: &[AccountInfo], slot: u64) -> Result<(u128, u64)> {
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
    Ok((mark, price_slot))
}

/// Rejects parameters the circuits or the accounting cannot represent.
pub fn validate_params(p: &MarketParams) -> Result<()> {
    let amt = 1u64 << AMOUNT_BITS;
    let bps = 1u16 << BPS_BITS;
    let min_tier = p.tiers.iter().copied().min().unwrap_or(0);
    require!(p.tiers.iter().all(|t| *t >= 1 && *t < amt), ZkError::BadParams);
    require!(p.range_widths_bps.iter().all(|w| *w >= 1 && *w < 10_000), ZkError::BadParams);
    require!(p.band_bps >= 1 && p.band_bps < 10_000, ZkError::BadParams);
    require!(p.maint_bps >= 1 && p.maint_bps < bps, ZkError::BadParams);
    require!(p.max_lev >= 1 && p.max_lev <= MAX_LEV_LIMIT, ZkError::BadParams);
    require!(p.max_notional >= 1 && p.max_notional < amt, ZkError::BadParams);
    require!(p.max_payout_mult >= 1, ZkError::BadParams);
    require!(p.open_fee < min_tier && p.close_fee < min_tier && p.keeper_reward < min_tier, ZkError::BadParams);
    require!(p.forfeit_penalty_bps <= 10_000, ZkError::BadParams);
    require!(p.rate_per_hour <= p.max_rate_per_hour, ZkError::BadParams);
    require!(p.range_lifetime_secs > 0 && p.claim_window_secs > 0 && p.settle_window_secs > 0, ZkError::BadParams);
    require!(p.max_mark_age_slots >= 1 && p.refresh_slack_secs > 0 && p.open_window_slots >= 1, ZkError::BadParams);
    require!(p.oi_insurance_mult_bps >= 1 && p.grace_slots >= 1 && p.fill_delay_slots >= 1, ZkError::BadParams);
    match p.price_source {
        // The perps anchor moves once per TWAP window, so a shorter freshness bound would reject it most of the time.
        PriceSource::PerpsMarket(_) => require!(p.max_mark_age_slots >= ringside_perps::TWAP_WINDOW_SLOTS, ZkError::BadParams),
        // An authority mark can only be posted by `set_mark`, which exists in devnet builds only.
        #[cfg(not(any(feature = "devnet", test)))]
        PriceSource::Authority => return err!(ZkError::BadParams),
        #[cfg(any(feature = "devnet", test))]
        PriceSource::Authority => {}
    }
    let f = p.max_rate_per_hour.checked_mul(p.range_lifetime_secs as u128).ok_or(ZkError::BadParams)? / 3600;
    require!(f < (1u128 << INDEX_BITS), ZkError::BadParams);
    // The refresh proof budgets lifetime + slack; both stay inside the circuit's index width.
    let g = p.max_rate_per_hour.checked_mul(p.refresh_slack_secs as u128).ok_or(ZkError::BadParams)? / 3600;
    require!(f.checked_add(g).ok_or(ZkError::BadParams)? < (1u128 << INDEX_BITS), ZkError::BadParams);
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
        assert_eq!(current_mark(&m, &[], 1150).unwrap(), (1u128 << 64, 1000));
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
        assert_eq!(ok.unwrap(), (5u128 << 64, 2000));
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
    fn range_grid_rules() {
        let mut m = market(PriceSource::Authority);
        m.range_widths_bps = [1500, 2500, 4000];
        let mark = 1u128 << 64;
        let r = |w: u128| (mark * (10_000 - w) / 10_000, mark * (10_000 + w) / 10_000);
        for w in [1500u128, 2500, 4000] {
            let (lo, hi) = r(w);
            assert!(range_on_grid(&m.range_widths_bps, lo, hi, mark), "{w}");
        }
        let (lo, hi) = r(2000);
        assert!(!range_on_grid(&m.range_widths_bps, lo, hi, mark), "width not on grid");
        let (lo, hi) = r(1500);
        assert!(!range_on_grid(&m.range_widths_bps, hi, lo, mark), "reversed");
        assert!(!range_on_grid(&m.range_widths_bps, lo, hi, hi + 1), "mark above");
        assert!(!range_on_grid(&m.range_widths_bps, lo, hi, lo - 1), "mark below");
        // mark near the edge: inside but off-centre by more than 5% of the half-width
        assert!(!range_on_grid(&m.range_widths_bps, lo, hi, lo + (hi - lo) / 20));
        assert!(range_on_grid(&m.range_widths_bps, lo, hi, mark + (hi - lo) / 50));
        assert!(!range_on_grid(&m.range_widths_bps, lo, hi, mark + (hi - lo) / 10), "centre off by more than 5% of the half-width");
        assert!(!range_on_grid(&m.range_widths_bps, 0, hi, mark));
    }

    #[test]
    fn validate_params_lower_bounds_and_source_rules() {
        let ok = crate::testing::test_params();
        validate_params(&ok).unwrap();
        let bad = |f: &dyn Fn(&mut MarketParams)| {
            let mut p = ok;
            f(&mut p);
            assert!(validate_params(&p).is_err());
        };
        bad(&|p| p.range_widths_bps[2] = 10_000);
        bad(&|p| p.oi_insurance_mult_bps = 0);
        bad(&|p| p.grace_slots = 0);
        bad(&|p| p.fill_delay_slots = 0);
        bad(&|p| p.settle_window_secs = 0);
        bad(&|p| p.refresh_slack_secs = 0);
        bad(&|p| p.open_window_slots = 0);
        bad(&|p| p.band_bps = 0);
        bad(&|p| p.band_bps = 10_000);
        // a perps source needs a freshness bound of at least one TWAP window
        let mut p = ok;
        p.price_source = PriceSource::PerpsMarket(Pubkey::new_unique());
        p.max_mark_age_slots = ringside_perps::TWAP_WINDOW_SLOTS - 1;
        assert!(validate_params(&p).is_err());
        p.max_mark_age_slots = ringside_perps::TWAP_WINDOW_SLOTS;
        validate_params(&p).unwrap();
    }

    #[test]
    fn reserve_and_fmax() {
        let mut m = market(PriceSource::Authority);
        m.tiers = [100, 1000, 10_000];
        m.max_payout_mult = 10;
        m.liable_payout_total = 300_000;
        assert_eq!(reserve(&m), 300_000);
        m.max_rate_per_hour = 100_000_000;
        m.range_lifetime_secs = 86_400;
        assert_eq!(fmax(&m), 2_400_000_000);
    }
}
