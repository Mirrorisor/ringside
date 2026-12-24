use anchor_lang::prelude::*;
use ringside_launch::Curve;
use ringside_perps::pyth;
use ringside_perps::Market as PerpsMarket;

use crate::proof::{KEYS_FINGERPRINT, PROOF_VERSION};

pub const ZK_MARKET_SEED: &[u8] = b"zkmarket";
pub const ZK_VAULT_SEED: &[u8] = b"zkvault";

/// Hard bounds shared with the circuits (see globals): prices `< 2^96`, notional/collateral `< 2^48`,
/// funding index and `Fmax` `< 2^80`, bps `< 2^14`, `maxLev <= 100`.
pub const PRICE_BITS: u32 = 96;
/// OC-04: `set_mark` (devnet builds) moves an existing mark by at most this many bps per slot since the last mark...
pub const MAX_MARK_MOVE_BPS_PER_SLOT: u128 = 100;
/// ...and by at most this many bps in one update, however long it has been.
pub const MAX_MARK_MOVE_BPS: u128 = 2_000;
pub const AMOUNT_BITS: u32 = 48;
pub const INDEX_BITS: u32 = 80;
/// The largest funding index value: the circuits range-check indices below 2^80.
pub const INDEX_MAX: u128 = (1u128 << INDEX_BITS) - 1;
/// F-Z4: `validate_params` bounds `max_rate_per_hour` so the index cannot reach `INDEX_MAX` within 50 years (50 x 365.25 d).
pub const FUNDING_HORIZON_SECS: i64 = 1_577_880_000;
pub const BPS_BITS: u32 = 14;
pub const MAX_LEV_LIMIT: u16 = 100;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug, InitSpace)]
pub enum PriceSource {
    /// Mark = `band_anchor_q64` of this `ringside_perps` market account.
    PerpsMarket(Pubkey),
    /// Mark = `mark_q64`, set by the authority (`set_mark`, devnet builds only).
    Authority,
    /// Mark = Pyth's price for this feed id, in its quote currency (USD for the crypto feeds), Q64. Read
    /// from the feed's sponsored push-oracle account (shard 0), which only ever moves to newer prices.
    /// Same size as `PerpsMarket`.
    Pyth([u8; 32]),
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
/// `["zkmktext", market]`: the market's extension account (mark history, insurance bookkeeping).
pub const ZK_MARKET_EXT_SEED: &[u8] = b"zkmktext";
/// `["zkclaim", market, owner]`: the owner's claim token account for refunds their own token account could not take (ZKP-04).
pub const ZK_CLAIM_SEED: &[u8] = b"zkclaim";
/// How many authority marks `ZkMarketExt` keeps: the last 64 distinct postings, in slot order.
pub const MARK_RING_LEN: usize = 64;

pub const ZK_REFRESHER_SEED: &[u8] = b"zkrefresher";

/// A refresh delegate for one position (`["zkrefresher", account]`). The delegate may call
/// `refresh_delegated`, which moves the range only, and nothing else: it cannot request a close, settle or
/// move money. It still needs the position's opening to make the proof, which the owner hands over off chain.
/// `commitment` and `account_created_slot` pin the delegation to the position it was set for: a position
/// opened later at the same address (same `account_id`) has its own.
#[account]
#[derive(InitSpace)]
pub struct ZkRefresher {
    pub account: Pubkey,
    pub owner: Pubkey,
    pub refresher: Pubkey,
    pub commitment: [u8; 32],
    pub bump: u8,
    /// The position account's `created_slot` when the delegate was set: the delegation applies to that account only.
    pub account_created_slot: u64,
    /// Zeroed; room for later fields without a resize.
    pub _reserved: [u8; 32],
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

/// One private position. Side and size are never stored, only the commitment to them; the entry mark
/// is stored in `entry_q64` from the fill on.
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
    /// Unix time of the close fill (`fill_close` or `forfeit`). While `PendingOpen` or `PendingClose` it holds
    /// the unix time of the request instead: a Pyth price must have been published after it to fill.
    pub closed_ts: i64,
    pub bump: u8,
    /// The proof version (`vk::PROOF_VERSION`) this position was opened under. 0 is never valid.
    pub proof_version: u8,
    /// The fingerprint of the verifying keys (`vk::KEYS_FINGERPRINT`) this position was opened under. Two key sets that were given the
    /// same version number still differ here.
    pub keys_fingerprint: [u8; 8],
    /// The session that opened this position (its PDA), or the default key for one the owner opened.
    pub opener_session: Pubkey,
    /// The slot that session was created in; 0 for one the owner opened.
    pub opener_created_slot: u64,
    /// The slot this account was created in: set by the open request and never changed after. An account address used again
    /// after `close_account` gets a later one.
    pub created_slot: u64,
    /// Zeroed; room for later fields without a resize.
    pub _reserved: [u8; 71],
}

/// One authority mark posting in `ZkMarketExt::marks`.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug, Default, InitSpace)]
pub struct MarkEntry {
    pub slot: u64,
    pub q64: u128,
}

/// Per-market extension (`["zkmktext", market]`), created by `init_market_ext`: the fields that only the instructions which load it
/// need. 8 + 1736 bytes.
#[account]
#[derive(InitSpace)]
pub struct ZkMarketExt {
    pub market: Pubkey,
    /// The slot `init_market_ext` ran: the mark ring is complete from this slot on.
    pub init_slot: u64,
    /// Insurance currently moved into `lp_capital` to back the payout reserve (ZKP-09). Repaid ahead of LP withdrawals.
    pub ins_lent: u64,
    /// The pending insurance sweep (0 = none) and the time it may run.
    pub sweep_amount: u64,
    pub sweep_eta: i64,
    /// Marks appended since init; entry `i` lives at `marks[i % MARK_RING_LEN]`.
    pub mark_seq: u64,
    pub marks: [MarkEntry; MARK_RING_LEN],
    pub bump: u8,
    /// The keeper reward when the pending sweep was proposed; its floor counts at least this reward (M3).
    pub sweep_floor_reward: u64,
    /// CR-04: the proposed next market authority (two-step handover), or the default key when none is proposed. Account bytes 1625..1657.
    pub pending_authority: Pubkey,
    /// CR-05: while set, request_open is refused; every other instruction (fills, refunds, refresh, close, settle, forfeit)
    /// keeps working so traders can always leave. Account byte 1657.
    pub paused: bool,
    /// Zeroed; room for later fields without a resize.
    pub _reserved: [u8; 86],
}

impl ZkMarketExt {
    /// The most recent ring entry, if any.
    pub fn last_mark(&self) -> Option<MarkEntry> {
        (self.mark_seq > 0).then(|| self.marks[((self.mark_seq - 1) % MARK_RING_LEN as u64) as usize])
    }

    /// Appends a mark posted at `slot` if it is a new posting (a later slot than the last entry, or the ring is empty).
    /// Returns whether it appended. OC-04 allows only an unchanged mark in the same slot, which appends nothing.
    pub fn push_mark(&mut self, slot: u64, q64: u128) -> bool {
        if self.last_mark().is_some_and(|e| slot <= e.slot) {
            return false;
        }
        self.marks[(self.mark_seq % MARK_RING_LEN as u64) as usize] = MarkEntry { slot, q64 };
        self.mark_seq = self.mark_seq.saturating_add(1);
        true
    }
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
    /// Zeroed; room for later fields without a resize.
    pub _reserved: [u8; 64],
}

impl ZkMarket {
    /// An account became `Done`: its escrow no longer needs a payout reserve (Rulings R4, R6).
    pub fn release(&mut self, liability: u128, tier: u128) -> Result<()> {
        self.liable_accounts = self.liable_accounts.checked_sub(1).ok_or(ZkError::Overflow)?;
        self.liable_tier_total = self.liable_tier_total.checked_sub(tier).ok_or(ZkError::Overflow)?;
        self.liable_payout_total = self.liable_payout_total.checked_sub(liability).ok_or(ZkError::Overflow)?;
        Ok(())
    }

    /// The bookkeeping of `refund_outdated`: ends an outdated position and returns what its owner gets back. The amount depends only on
    /// what the account already records, never on a price or on who calls or when. `by_owner`: the owner signed; anyone else has to wait
    /// (`outdated_refund_opens_after`). The money is the account's own escrow, so `lp_capital` does not move; a forfeited position's
    /// recorded penalty goes to insurance, as at settle. Nothing is changed when this errors in a transaction (it is rolled back).
    pub fn end_outdated(&mut self, a: &mut ZkAccount, by_owner: bool, now: i64) -> Result<u64> {
        require!(a.proof_outdated(), ZkError::ProofNotOutdated);
        let (refund, penalty) = match a.status {
            // Never opened: the whole tier, open fee included, as every `fill_open` refund.
            Status::PendingOpen => (a.collateral.checked_add(a.open_fee_paid).ok_or(ZkError::Overflow)?, 0),
            Status::Open | Status::PendingClose | Status::Closed => (a.collateral, 0),
            Status::Forfeited => {
                let penalty = a.late_claim_penalty(a.collateral);
                (a.collateral - penalty, penalty)
            }
            Status::Done => return err!(ZkError::WrongStatus),
        };
        if !by_owner {
            require!(a.outdated_refund_opens_after().is_none_or(|t| now > t), ZkError::ClaimWindowOpen);
        }
        if matches!(a.status, Status::Open | Status::PendingClose) {
            self.open_accounts = self.open_accounts.checked_sub(1).ok_or(ZkError::Overflow)?;
        }
        self.insurance = self.insurance.checked_add(penalty).ok_or(ZkError::Overflow)?;
        self.release(a.max_liability(), a.tier())?;
        // Neither a close mark nor P0 describes a refund: a Done account's close_mark_q64 is 0 after one.
        a.close_mark_q64 = 0;
        a.status = Status::Done;
        Ok(refund)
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
    #[msg("this price source is disabled")]
    PriceSourceDisabled,
    #[msg("the new mark moves too far from the last one for the slots elapsed")]
    MarkMoveTooLarge,
    #[msg("keyring envelope has an unknown kind, or an id that does not fit its kind")]
    KeyringBadEnvelope,
    #[msg("the keyring already holds six envelopes")]
    KeyringFull,
    #[msg("two keyring envelopes have the same kind and id")]
    KeyringDuplicateEnvelope,
    #[msg("no keyring envelope has that kind and id")]
    KeyringEnvelopeNotFound,
    #[msg("a keyring must keep at least one envelope")]
    KeyringNeedsEnvelope,
    #[msg("the keyring changed since it was read; read it again")]
    KeyringStale,
    #[msg("the launch price has moved outside the band around the mark; the fill waits for the mark to catch up")]
    SpotOutsideBand,
    #[msg("the launch anchor is stale or not rolled to the current window: crank the perps market in the same transaction before asking to close")]
    StaleAnchor,
    #[msg("the proven payout is above the account's collateral times its payout multiple")]
    PayoutAboveCap,
    #[msg("the funding index is too close to its limit for a new position")]
    FundingNearLimit,
    #[msg("an insurance sweep is already pending")]
    SweepPending,
    #[msg("no insurance sweep is ready (none pending, delay not over, or insurance is backing the reserve)")]
    SweepNotReady,
    #[msg("nothing to sweep: insurance is at or below its floor")]
    SweepAboveCap,
    #[msg("the claim balance is zero")]
    NothingToClaim,
    #[msg("this price update is not the request's fill price (the first update after the request)")]
    NotFillTarget,
    #[msg("the request's fill price is no longer in the market's mark history")]
    MarkHistoryWrapped,
    #[msg("the open request is not stuck long enough for the authority to refund it")]
    OpenNotStuck,
    #[msg("the price given does not show the position back in range after its clock started")]
    NotInRange,
    #[msg("the pending insurance sweep was not executed in time and has expired")]
    SweepExpired,
    #[msg("a refund goes to the owner's token account, or to their claim account only when their associated token account cannot take it")]
    RefundAccountNotOwners,
    /// Appended (CR-04): codes of the variants above are unchanged.
    #[msg("only the proposed new market authority can accept the handover")]
    NotPendingMarketAuthority,
    /// Appended (CR-05).
    #[msg("the market is paused: no new open requests")]
    MarketPaused,
    /// Appended: the stuck-open backstop.
    #[msg("the request's fill price can still be shown on chain: it is ended by fill_open, not by the backstop")]
    FillEvidenceAvailable,
    /// Appended: a position whose proofs an upgrade retired.
    #[msg("this position was opened under an earlier proof version: use refund_outdated")]
    ProofOutdated,
    #[msg("this position was opened under the current proof version: it has nothing to refund here")]
    ProofNotOutdated,
    /// Appended (sessions): the session errors follow every earlier code, so none of those moves.
    #[msg("a session key must be a real key other than the owner")]
    SessionBadKey,
    #[msg("session terms out of range: 1 to 4 distinct markets, at least one open and a float above zero")]
    SessionBadTerms,
    #[msg("a session must end after the current slot and within about 7 days")]
    SessionBadExpiry,
    #[msg("this session has expired")]
    SessionExpired,
    #[msg("this session may not open on that market")]
    SessionMarketNotListed,
    #[msg("this session may not open at that tier")]
    SessionTierTooHigh,
    #[msg("this session has used all its opens")]
    SessionOpensUsed,
    #[msg("the position does not belong to this session's owner")]
    SessionWrongOwner,
    #[msg("the market's mint is not the session float's mint")]
    SessionWrongMint,
    #[msg("the session float cannot pay this tier")]
    SessionFloatTooLow,
    #[msg("this session did not open the position and may not manage all of the owner's positions")]
    SessionNotOpener,
    #[msg("a session settles only into the owner's associated token account")]
    SessionWrongDest,
    #[msg("the session was re-created since this request was signed")]
    SessionStale,
    #[msg("a session cannot be revoked in the slot it was created in")]
    SessionTooNew,
    #[msg("sessions are not enabled in this build")]
    SessionsDisabled,
    #[msg("this session may not take that much for one open")]
    SessionAmountTooHigh,
    #[msg("this session was written by a newer program version")]
    SessionUnknownVersion,
    #[msg("the instruction names another creation slot than this account's; read the account again")]
    AccountStale,
}

/// Moves the funding index to `now` (`rate_per_hour` capped at the maximum, never decreasing). Every
/// instruction that reads the index calls this first, so no proof or settlement uses a stale one.
/// Sub-unit remainders are kept by not moving the clock on a zero step, except at rate 0 (nothing to keep,
/// and a later rate change must not apply retroactively). F-Z4: the index saturates at `INDEX_MAX` and this never errors on size, so a
/// misconfigured market under-charges funding from then on instead of freezing every instruction that accrues.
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
    let delta = rate.saturating_mul(dt as u128) / 3600;
    let next = m.funding_index.saturating_add(delta).min(INDEX_MAX);
    if delta > 0 || next == INDEX_MAX {
        m.funding_index = next;
        m.last_funding_ts = now;
    }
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

/// F-Z3: whether a proven payout `p` stays within `collateral * max_payout_mult` (the account's own snapshot).
pub fn payout_within_cap(p: u64, collateral: u64, max_payout_mult: u16) -> bool {
    (p as u128) <= (collateral as u128) * (max_payout_mult as u128)
}

impl ZkAccount {
    /// The session that opened this position and the slot that session was created in; `None` for one the owner opened.
    pub fn opener(&self) -> Option<(Pubkey, u64)> {
        (self.opener_session != Pubkey::default()).then_some((self.opener_session, self.opener_created_slot))
    }

    /// What this account can at most be paid: its tier (collateral plus open fee) times its own cap multiple.
    pub fn max_liability(&self) -> u128 {
        (self.collateral as u128 + self.open_fee_paid as u128) * (self.max_payout_mult as u128)
    }

    /// Whether this position was opened under another proof version or other verifying keys than the program carries now, so none of its
    /// proofs can verify. Either difference is enough: the version is a hand-counted number, so two key sets can share one, and the keys
    /// can stay while the public inputs change. True from the first slot after such an upgrade, with no operator step. Only a refund can end it (`refund_outdated`, or `fill_open`
    /// while the open is pending).
    pub fn proof_outdated(&self) -> bool {
        self.proof_version != PROOF_VERSION || self.keys_fingerprint != KEYS_FINGERPRINT
    }

    /// Every instruction that needs a proof, or moves a position along towards one, calls this first: an outdated position must not run
    /// into a deadline its owner can no longer meet.
    pub fn require_current_proof(&self) -> Result<()> {
        require!(!self.proof_outdated(), ZkError::ProofOutdated);
        Ok(())
    }

    /// When someone other than the owner may send an outdated position's refund: strictly after this time, or at once (`None`) for a
    /// pending open. The owner's own window to claim or settle runs out first, so an owner who would rather wait for the old build is not
    /// cut short, while an owner who never returns does not hold LP reserve for good. A forfeited position waits for its claim window
    /// only: if the old build came back after that, the owner could not claim any more and anyone could sweep the collateral.
    pub fn outdated_refund_opens_after(&self) -> Option<i64> {
        match self.status {
            Status::PendingOpen => None,
            Status::Open => Some(self.range_expiry.saturating_add(self.claim_window_secs)),
            Status::Forfeited => Some(self.closed_ts.saturating_add(self.claim_window_secs)),
            _ => Some(self.closed_ts.saturating_add(self.settle_window_secs.max(self.claim_window_secs))),
        }
    }

    /// The late-claim penalty of a forfeited position: `tier x forfeit_penalty_bps`, bounded by `left`, what there is to take it from.
    pub fn late_claim_penalty(&self, left: u64) -> u64 {
        (self.tier() * (self.forfeit_penalty_bps as u128) / 10_000).min(left as u128) as u64
    }

    /// Out of range now: mark below `lo` or above `hi` (the edges are inside), or the range has expired.
    /// A parameter change does not start any clock: a live position keeps the risk terms it opened under.
    pub fn out_of_range(&self, mark: u128, now: i64) -> bool {
        mark < self.lo || mark > self.hi || now > self.range_expiry
    }

    // One observation of the mark against the range: the grace clock's only starter (`mark_out_of_range` and `request_close` both call it).
    // Out of range starts the clock, or restarts it after a gap in observation (the position may have been back in range unseen); back
    // in range and unexpired resets it. Slot 0 means "in range", so a started clock never stores 0. ZKP-05: starting or restarting the
    // clock also records `src_time` (the price's source time: Pyth publish time, otherwise the validator time) in `close_index`, which
    // holds oor_since_src while Open or PendingClose (0 = not running, or a clock started before this release). A clock started by expiry
    // records no earlier than `range_expiry`, so a price from before the expiry is never in-range evidence for it.
    pub fn observe_range(&mut self, mark: u128, price_slot: u64, max_mark_age_slots: u64, slot: u64, now: i64, src_time: i64) {
        if self.out_of_range(mark, now) {
            let gap = price_slot.saturating_sub(self.oor_price_slot) > max_mark_age_slots;
            if self.out_of_range_since == 0 || gap {
                self.out_of_range_since = slot.max(1);
                let src = if now > self.range_expiry { src_time.max(self.range_expiry) } else { src_time };
                self.close_index = src.max(1) as u128;
            }
            self.oor_price_slot = price_slot;
        } else {
            self.reset_grace_clock();
        }
    }

    /// ZKP-02: whether a forced close of this `PendingClose` position carries no penalty and keeps the longer settle window. The close was
    /// requested before the grace clock started and before the range expired. (`closed_ts` holds the request time while pending.)
    pub fn close_forfeit_relief(&self) -> bool {
        self.status == Status::PendingClose && self.out_of_range_since > self.request_slot && self.closed_ts <= self.range_expiry
    }

    /// Whether the program requested this pending close itself (the late path), not the owner.
    pub fn close_requested_by_program(&self) -> bool {
        self.close_mark_q64 & LATE_CLOSE_FLAG != 0
    }

    /// Puts a `PendingClose` account back to Open when its one close target proved unusable. It undoes what `request_close` set
    /// for the close itself: the status and P0 (`close_mark_q64`, 0 while Open). The grace clock (`out_of_range_since`,
    /// `oor_price_slot`, `close_index`) is left exactly as it stands, as a `mark_out_of_range` call would leave it, so a revert neither
    /// starts, resets nor dodges a clock. `request_slot` and `closed_ts` are not read while Open (the next `request_close`, `fill_close`
    /// or `forfeit` writes them) and the values from before the request are not kept anywhere, so they stay as they are.
    pub fn revert_close(&mut self) {
        self.status = Status::Open;
        self.close_mark_q64 = 0;
    }

    /// Stops the grace clock (in range again, a gap, or in-range evidence): all three of its fields go to 0.
    pub fn reset_grace_clock(&mut self) {
        self.out_of_range_since = 0;
        self.oor_price_slot = 0;
        self.close_index = 0;
    }

    /// ZKP-05: the source time of the observation that started the running grace clock (`close_index` while Open or PendingClose).
    pub fn oor_since_src(&self) -> i64 {
        self.close_index.min(i64::MAX as u128) as i64
    }

    /// The tier this account escrowed (collateral plus open fee).
    pub fn tier(&self) -> u128 {
        self.collateral as u128 + self.open_fee_paid as u128
    }
}

/// Whether `[lo, hi]` is the market's price band around some anchor price `a` close to `mark`: `lo` and `hi`
/// are exactly `a*(1e4-b)/1e4` and `a*(1e4+b)/1e4` (floored, as the client computes them), `mark` is inside,
/// and `a` is within half the band's half-width of `mark` (`|a - mark| * 2e4 <= mark * b`). The anchor is the
/// price the trader read before proving, which takes about a minute: a price that moved less than that in
/// between still opens, instead of failing whenever the mark changed (a Pyth price changes every update).
/// The band stays a fixed public function of a price, so its width says nothing about the position, and a
/// fill still needs the fill price inside it. With `a == mark` this is the exact band the program used to require.
pub fn band_near(band_bps: u16, lo: u128, hi: u128, mark: u128) -> bool {
    let b = band_bps as u128;
    if b == 0 || b >= 10_000 || lo > hi || hi >= (1u128 << PRICE_BITS) || mark < lo || mark > hi {
        return false;
    }
    let (down, up) = (10_000 - b, 10_000 + b);
    // `floor(a*up/1e4) == hi` holds for at most one integer `a` (up > 1e4): the smallest `a` with
    // `a*up >= hi*1e4`. hi < 2^96, so every product below fits u128.
    let a = (hi * 10_000).div_ceil(up);
    a * up / 10_000 == hi && a * down / 10_000 == lo && a.abs_diff(mark) * 20_000 <= mark * b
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

/// Pyth prices older than this (by publish time) are stale, the same limit the perps vault uses for SOL/USD.
pub const PYTH_MAX_AGE_SECS: i64 = pyth::MAX_AGE_SECONDS;

/// A mark price and when the price source observed it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Mark {
    /// Q64, `1 <= q64 < 2^96`.
    pub q64: u128,
    /// The slot the price source observed it at (for Pyth: the slot the update was posted).
    pub slot: u64,
    /// Pyth only: the price's publish time.
    pub publish_ts: Option<i64>,
}

impl Mark {
    /// Whether this price was unknown when a request was made at `request_slot` / `request_ts`: observed in a
    /// later slot and, for Pyth, also published after the request. Posting alone is not enough, because an
    /// update published before the request (a price the requester could already see) can still be posted after it.
    pub fn newer_than(&self, request_slot: u64, request_ts: i64) -> bool {
        self.slot > request_slot && self.publish_ts.is_none_or(|t| t > request_ts)
    }
}

/// A positive Pyth price `price x 10^exponent` as Q64, if it is below `2^96`.
pub fn pyth_q64(price: i64, exponent: i32) -> Option<u128> {
    if price <= 0 {
        return None;
    }
    let p = price as u128; // < 2^63
    let q = if exponent >= 0 {
        let whole = p.checked_mul(10u128.checked_pow(exponent as u32)?)?;
        if whole >= 1u128 << (PRICE_BITS - 64) {
            return None;
        }
        whole << 64
    } else {
        // p << 64 < 2^127; 10^38 is the largest power of ten in a u128, and anything smaller rounds to 0 anyway.
        (p << 64) / 10u128.checked_pow(exponent.unsigned_abs()).unwrap_or(u128::MAX)
    };
    (q >= 1 && q < (1u128 << PRICE_BITS)).then_some(q)
}

/// The current mark price (Q64), `1 <= mark < 2^96`, and the slot the price source observed it at.
/// - `PerpsMarket(key)`: `rem[0]` must be that account, owned by the perps program and a perps `Market`;
///   mark = its `band_anchor_q64`, at most `max_mark_age_slots` old.
/// - `Authority`: the stored mark, same freshness.
/// - `Pyth(feed)`: `rem[0]` must be the feed's push-oracle account (shard 0), owned by the Pyth receiver, fully
///   verified, confidence within 2%, published at most `PYTH_MAX_AGE_SECS` ago and posted at most
///   `max_mark_age_slots` ago.
pub fn current_mark(market: &ZkMarket, rem: &[AccountInfo], slot: u64, now: i64) -> Result<Mark> {
    let (q64, price_slot, publish_ts) = match market.price_source {
        PriceSource::Authority => (market.mark_q64, market.mark_slot, None),
        PriceSource::PerpsMarket(key) => {
            let ai = rem.first().ok_or(ZkError::BadPriceAccount)?;
            require_keys_eq!(ai.key(), key, ZkError::BadPriceAccount);
            require_keys_eq!(*ai.owner, ringside_perps::ID, ZkError::BadPriceAccount);
            let pm = PerpsMarket::try_deserialize(&mut &ai.try_borrow_data()?[..]).map_err(|_| error!(ZkError::BadPriceAccount))?;
            (pm.band_anchor_q64, pm.band_anchor_slot, None)
        }
        PriceSource::Pyth(feed_id) => {
            let ai = rem.first().ok_or(ZkError::BadPriceAccount)?;
            // Pinned to the push-oracle account: anyone can post a verified update to an account of their own,
            // older ones included, which would let a caller pick among recent prices.
            require_keys_eq!(ai.key(), pinned_feed_account(&feed_id), ZkError::BadPriceAccount);
            require_keys_eq!(*ai.owner, pyth::RECEIVER, ZkError::BadPriceAccount);
            let u = pyth::read_price(&ai.try_borrow_data()?, &feed_id, now).map_err(|f| match f {
                pyth::PriceFault::Stale => error!(ZkError::StaleMark),
                pyth::PriceFault::Bad => error!(ZkError::BadPriceAccount),
            })?;
            let q = pyth_q64(u.price, u.exponent).ok_or(ZkError::BadMark)?;
            (q, u.posted_slot, Some(u.publish_time))
        }
    };
    check_fresh(slot, price_slot, market.max_mark_age_slots)?;
    require!(q64 >= 1 && q64 < (1u128 << PRICE_BITS), ZkError::BadMark);
    Ok(Mark { q64, slot: price_slot, publish_ts })
}

/// On Pyth, how long ago the price a fill (open or close) or a forfeit uses may have been published. Tighter than `PYTH_MAX_AGE_SECS`, which
/// still bounds requests, refreshes and observations: the push oracle takes any genuine update newer than the one it holds, so whoever fills
/// can choose among the updates of the last `PYTH_MAX_AGE_SECS` and post the one that suits them. A shorter window leaves less to choose from.
pub const PYTH_FILL_MAX_AGE_SECS: i64 = 30;

/// `current_mark` for a fill or a forfeit: on Pyth the price must also have been published at most `PYTH_FILL_MAX_AGE_SECS` ago (`StaleMark`
/// otherwise, so a fill retries, and a pending open still refunds at its stale deadline).
pub fn fill_mark(market: &ZkMarket, rem: &[AccountInfo], slot: u64, now: i64) -> Result<Mark> {
    let mk = current_mark(market, rem, slot, now)?;
    if let Some(t) = mk.publish_ts {
        require!(now.saturating_sub(t) <= PYTH_FILL_MAX_AGE_SECS, ZkError::StaleMark);
    }
    Ok(mk)
}

/// OC-07: a Pyth fill price must be published within this many seconds of the request time (Pyth publishes about every 0.4 s, so a
/// longer gap means the feed halted). The first update after the request published later than this is a full refund.
pub const PYTH_TARGET_MAX_SECS: i64 = 60;
/// OC-07: slots after the open window before the authority may refund a pending open whose fill price can no longer be shown on chain
/// (`resolve_stuck_open`; about one day).
pub const STUCK_OPEN_SLOTS: u64 = 216_000;

/// `pyth::feed_account(0, &pyth::SOL_USD_FEED_ID)`, worked out ahead of time. Finding a pinned account's address searches for its bump at run
/// time, about 1,500 compute units a try, and SOL/USD's takes four tries: about 6,000 units on every instruction that reads its price.
pub const SOL_USD_PINNED_FEED: Pubkey = pubkey!("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");

/// The account a Pyth market pins its price to: the push oracle's shard-0 account for `feed_id` (SOL/USD's from the constant above).
pub fn pinned_feed_account(feed_id: &[u8; 32]) -> Pubkey {
    if *feed_id == pyth::SOL_USD_FEED_ID {
        SOL_USD_PINNED_FEED
    } else {
        pyth::feed_account(0, feed_id)
    }
}

/// A Full-verified Pyth PriceUpdateV2 as stored, with no age or confidence check (`parse_pyth_update`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PythUpdate {
    pub price: i64,
    pub conf: u64,
    pub exponent: i32,
    pub publish_time: i64,
    pub prev_publish_time: i64,
}

impl PythUpdate {
    /// The price as Q64 if it is usable: positive, confidence within 2% (`pyth::MAX_CONF_BPS`), and representable below 2^96.
    pub fn usable_q64(&self) -> Option<u128> {
        if self.price <= 0 || (self.conf as u128) * 10_000 > (self.price as u128) * pyth::MAX_CONF_BPS {
            return None;
        }
        pyth_q64(self.price, self.exponent)
    }
}

/// Parses a PriceUpdateV2 for `feed_id` held by `ai`: any account owned by the Pyth receiver (the pinned shard-0 account, or one a
/// caller posted a historical update to). Requires the discriminator, Full verification and the feed id; no age check.
/// Layout as in `pyth::read_price`; `prev_publish_time` is at offset 41 + 60.
pub fn parse_pyth_update(ai: &AccountInfo, feed_id: &[u8; 32]) -> Result<PythUpdate> {
    require_keys_eq!(*ai.owner, pyth::RECEIVER, ZkError::BadPriceAccount);
    let data = ai.try_borrow_data()?;
    require!(data.len() >= pyth::PRICE_UPDATE_V2_MIN_LEN && data[..8] == pyth::PRICE_UPDATE_V2_DISC, ZkError::BadPriceAccount);
    require!(data[40] == 1, ZkError::BadPriceAccount);
    let o = 41;
    require!(data[o..o + 32] == feed_id[..], ZkError::BadPriceAccount);
    let u8s = |a: usize| -> [u8; 8] { data[a..a + 8].try_into().unwrap() };
    Ok(PythUpdate {
        price: i64::from_le_bytes(u8s(o + 32)),
        conf: u64::from_le_bytes(u8s(o + 40)),
        exponent: i32::from_le_bytes(data[o + 48..o + 52].try_into().unwrap()),
        publish_time: i64::from_le_bytes(u8s(o + 52)),
        prev_publish_time: i64::from_le_bytes(u8s(o + 60)),
    })
}

/// The time a Pyth fill price must be published after (ZKP-06): the later of the publish time the request read (P0, kept in
/// `close_mark_q64` while pending; 0 if unknown) and the validator time of the request (`closed_ts` while pending).
pub fn request_time(a: &ZkAccount) -> i64 {
    ((a.close_mark_q64 & !LATE_CLOSE_FLAG).min(i64::MAX as u128) as i64).max(a.closed_ts)
}

/// Bit 127 of `close_mark_q64` while a Pyth close is pending: set when the program itself requested the close (the late path of
/// `fill_open`), not the owner. P0 is a Unix time, so it never uses that bit. A close the program requested is never sent back to Open.
pub const LATE_CLOSE_FLAG: u128 = 1 << 127;

/// What a pending open resolves to (OC-07): open at the fill price, or a full refund.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OpenTarget {
    /// The fill price (Q64) and its source time (Pyth publish time; 0 for Authority).
    Price(u128, i64),
    Refund,
}

/// Whether the mark ring has wrapped past a request: its oldest entry is already after `request_slot`, so the first mark after the
/// request is no longer shown (`fill_open` answers `MarkHistoryWrapped`).
pub fn authority_ring_wrapped(ext: &ZkMarketExt, request_slot: u64) -> bool {
    let len = MARK_RING_LEN as u64;
    let first = ext.mark_seq - ext.mark_seq.min(len);
    ext.mark_seq > len && ext.marks[(first % len) as usize].slot > request_slot
}

/// On an Authority market, whether the evidence for a pending open's fill price is lost for good: the request predates the
/// extension (legacy), or the ring wrapped past it. Only then may the authority's backstop end the request. While it is not lost,
/// anyone can end the request with `fill_open`.
pub fn authority_open_evidence_lost(ext: &ZkMarketExt, request_slot: u64) -> bool {
    request_slot < ext.init_slot || authority_ring_wrapped(ext, request_slot)
}

/// Authority: the fill price is the first mark-ring entry with `slot > request_slot`. See `resolve_open_target`.
pub fn authority_open_target(ext: &ZkMarketExt, request_slot: u64, window_end: u64, slot: u64) -> Result<OpenTarget> {
    // Legacy: the ring may lack the postings between the request and the extension's creation, and a refund-only outcome is no option.
    if request_slot < ext.init_slot {
        return Ok(OpenTarget::Refund);
    }
    if authority_ring_wrapped(ext, request_slot) {
        return err!(ZkError::MarkHistoryWrapped);
    }
    let len = MARK_RING_LEN as u64;
    let first = ext.mark_seq - ext.mark_seq.min(len);
    let found = (first..ext.mark_seq).map(|i| ext.marks[(i % len) as usize]).find(|e| e.slot > request_slot);
    match found {
        Some(e) if e.slot <= window_end => Ok(OpenTarget::Price(e.q64, 0)),
        Some(_) => Ok(OpenTarget::Refund),
        None if slot > window_end => Ok(OpenTarget::Refund),
        None => err!(ZkError::PriceNotNewer),
    }
}

/// The close price of a pending close (deterministic close fills): the first price its source published after the request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CloseTarget {
    /// The close price (Q64).
    Price(u128),
    /// The first price after the request can no longer be shown from the mark ring (the request predates the extension, or the ring
    /// wrapped past it). The caller falls back to the current-mark rule.
    NotShown,
}

/// Authority: the close price is the first mark-ring entry with a slot after the request, whenever it is filled.
pub fn authority_close_target(ext: &ZkMarketExt, request_slot: u64) -> Result<CloseTarget> {
    if request_slot < ext.init_slot {
        return Ok(CloseTarget::NotShown);
    }
    if authority_ring_wrapped(ext, request_slot) {
        return Ok(CloseTarget::NotShown);
    }
    let len = MARK_RING_LEN as u64;
    let first = ext.mark_seq - ext.mark_seq.min(len);
    match (first..ext.mark_seq).map(|i| ext.marks[(i % len) as usize]).find(|e| e.slot > request_slot) {
        Some(e) => Ok(CloseTarget::Price(e.q64)),
        None => err!(ZkError::PriceNotNewer),
    }
}

/// Pyth: the close price is the unique update of the feed with prev_publish_time <= t_req < publish_time, read from any receiver
/// account, whenever it is filled. An unusable one (non-positive, confidence over 2%, not representable) is BadMark: the close waits
/// and the position is still watched for range.
pub fn pyth_close_target(u: &PythUpdate, t_req: i64) -> Result<u128> {
    if u.prev_publish_time <= t_req && t_req < u.publish_time {
        return u.usable_q64().ok_or_else(|| error!(ZkError::BadMark));
    }
    if u.publish_time <= t_req {
        return err!(ZkError::PriceNotNewer);
    }
    err!(ZkError::NotFillTarget)
}

/// Whether `u` is provably the close target of a request made at `t_req` (the one update with `prev_publish_time <= t_req <
/// publish_time`) and cannot be used as a price (confidence over 2%, price <= 0, or not representable). Any other update, usable or
/// not, is not.
pub fn pyth_close_target_unusable(u: &PythUpdate, t_req: i64) -> bool {
    u.prev_publish_time <= t_req && t_req < u.publish_time && u.usable_q64().is_none()
}

/// What the mark ring says about a running grace clock on an Authority market (ZKP-05).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RingVerdict {
    /// Every mark posted since the clock started was out of range.
    AllOut,
    /// A mark posted since the clock started was inside the range: the position was back in range during grace.
    InRange,
    /// The ring no longer reaches back to the clock's start (it wrapped, or the clock started before the ring existed).
    NotCovered,
}

/// ZKP-05: checks every ring entry posted at or after `a.out_of_range_since`. An entry counts as in range when its price is inside
/// `[lo, hi]`, unless the clock was started by expiry (`oor_since_src > range_expiry`), when every later entry counts as out.
pub fn ring_grace_verdict(ext: &ZkMarketExt, a: &ZkAccount) -> RingVerdict {
    let since = a.out_of_range_since;
    let len = MARK_RING_LEN as u64;
    let first = ext.mark_seq - ext.mark_seq.min(len);
    if since < ext.init_slot || (ext.mark_seq > len && ext.marks[(first % len) as usize].slot > since) {
        return RingVerdict::NotCovered;
    }
    if a.oor_since_src() > a.range_expiry {
        return RingVerdict::AllOut;
    }
    let back_in = (first..ext.mark_seq)
        .map(|i| ext.marks[(i % len) as usize])
        .any(|e| e.slot >= since && a.lo <= e.q64 && e.q64 <= a.hi);
    if back_in {
        RingVerdict::InRange
    } else {
        RingVerdict::AllOut
    }
}

/// Pyth: the fill price is the unique update `u` of the feed with `u.prev_publish_time <= t_req < u.publish_time`, read from any
/// receiver account (`pinned`: it is the feed's shard-0 account). See `resolve_open_target`.
pub fn pyth_open_target(u: &PythUpdate, pinned: bool, t_req: i64, stale_deadline_passed: bool) -> Result<OpenTarget> {
    if u.prev_publish_time <= t_req && t_req < u.publish_time {
        if u.publish_time > t_req.saturating_add(PYTH_TARGET_MAX_SECS) {
            return Ok(OpenTarget::Refund);
        }
        return Ok(match u.usable_q64() {
            Some(q) => OpenTarget::Price(q, u.publish_time),
            None => OpenTarget::Refund,
        });
    }
    if u.publish_time <= t_req {
        // The feed has not moved since the request: wait, until the stale deadline shows the source dead.
        if pinned && stale_deadline_passed {
            return Ok(OpenTarget::Refund);
        }
        return err!(ZkError::PriceNotNewer);
    }
    err!(ZkError::NotFillTarget)
}

/// OC-07: the deterministic outcome of a pending open, the same for every caller and every slot `>= earliest`. Authority markets read
/// the mark ring; Pyth markets read the update in `rem[0]`. PerpsMarket markets keep the legacy rule (the caller handles them).
pub fn resolve_open_target(m: &ZkMarket, ext: &ZkMarketExt, a: &ZkAccount, rem: &[AccountInfo], slot: u64) -> Result<OpenTarget> {
    let earliest = a.request_slot.saturating_add(m.fill_delay_slots);
    let window_end = earliest.saturating_add(m.open_window_slots);
    match m.price_source {
        PriceSource::Authority => authority_open_target(ext, a.request_slot, window_end, slot),
        PriceSource::Pyth(feed_id) => {
            let ai = rem.first().ok_or(ZkError::BadPriceAccount)?;
            let u = parse_pyth_update(ai, &feed_id)?;
            let deadline = earliest.saturating_add(m.max_mark_age_slots.saturating_mul(4));
            let (t_req, deadline_passed) = (request_time(a), slot >= deadline);
            // Whether `ai` is the pinned account matters only for an update not newer than the request once the stale deadline has passed
            // (see `pyth_open_target`), so the address is only worked out then.
            let pinned = deadline_passed && u.publish_time <= t_req && ai.key() == pinned_feed_account(&feed_id);
            pyth_open_target(&u, pinned, t_req, deadline_passed)
        }
        PriceSource::PerpsMarket(_) => err!(ZkError::PriceSourceDisabled),
    }
}

/// Whether `price` sits inside the market's band around `anchor`: `[anchor*(1e4-b)/1e4, anchor*(1e4+b)/1e4]`, floored as `band_near`
/// computes a band. Both prices are `< 2^96` here, so the products fit u128.
pub fn within_band(band_bps: u16, anchor: u128, price: u128) -> bool {
    let b = band_bps as u128;
    if b >= 10_000 || anchor >= (1u128 << PRICE_BITS) || price >= (1u128 << PRICE_BITS) {
        return false;
    }
    anchor * (10_000 - b) / 10_000 <= price && price <= anchor * (10_000 + b) / 10_000
}

/// The launch fill rule (attack review, risk 1), for a fill at `mark` on a `PerpsMarket`-priced market; any other source passes.
///
/// There the mark is the perps market's band anchor, which trails the token's price: it follows the TWAP by at most 15% per 750-slot
/// window, and only moves when the perps market is touched. Anyone who sees the price move knows where the anchor goes next, so a fill
/// at the anchor is a free option against the LP. Public perps close that gap by charging the worse of mark and spot for the trader. A
/// private fill cannot, because the program never learns the position's side. So it fills only while the anchor is current: the perps
/// market's TWAP (which one transaction cannot move) and its spot (which the TWAP trails) must both sit inside the market's band
/// (`band_bps`) around the anchor. The move the anchor still has to make is then at most the band, which is smaller than the fees of
/// trading on it. Otherwise this errors with `SpotOutsideBand` and the keeper retries; an open that never gets a current anchor
/// expires at the end of its open window as usual. Forfeits do not use this rule: like public perps' liquidations they price at the
/// mark alone, since spot can be pushed inside one transaction to force or block one.
///
/// Remaining accounts after the perps market (`rem[0]`, checked by `current_mark`): its curve (`rem[1]`, owned by `ringside_launch`)
/// and, once the market has graduated (tier 1 and up), the four Raydium pool accounts `ringside_perps::price_view` reads
/// (`[pool, observation, token vault, wSOL vault]`).
pub fn check_fill_price(market: &ZkMarket, rem: &[AccountInfo], mark: u128, slot: u64, now: i64) -> Result<()> {
    let PriceSource::PerpsMarket(key) = market.price_source else { return Ok(()) };
    let pm_info = rem.first().ok_or(ZkError::BadPriceAccount)?;
    require_keys_eq!(pm_info.key(), key, ZkError::BadPriceAccount);
    require_keys_eq!(*pm_info.owner, ringside_perps::ID, ZkError::BadPriceAccount);
    let pm = Box::new(PerpsMarket::try_deserialize(&mut &pm_info.try_borrow_data()?[..]).map_err(|_| error!(ZkError::BadPriceAccount))?);
    let curve_info = rem.get(1).ok_or(ZkError::BadPriceAccount)?;
    require_keys_eq!(curve_info.key(), pm.curve, ZkError::BadPriceAccount);
    require_keys_eq!(*curve_info.owner, ringside_launch::ID, ZkError::BadPriceAccount);
    let curve = Box::new(Curve::try_deserialize(&mut &curve_info.try_borrow_data()?[..]).map_err(|_| error!(ZkError::BadPriceAccount))?);
    let view = ringside_perps::price_view(&pm, &curve, &rem[2..], slot, now).map_err(|_| error!(ZkError::BadPriceAccount))?;
    require!(
        within_band(market.band_bps, mark, view.twap) && within_band(market.band_bps, mark, view.spot),
        ZkError::SpotOutsideBand
    );
    Ok(())
}

/// Whether a `current_mark` error is the price being stale (as opposed to a wrong or unreadable account).
pub fn is_stale_mark(e: &Error) -> bool {
    matches!(e, Error::AnchorError(e) if e.error_code_number == anchor_lang::error::ERROR_CODE_OFFSET + ZkError::StaleMark as u32)
}

/// Whether a `current_mark` error means the market's own price source has no usable price right now, as
/// opposed to the caller passing a wrong account. A stale price always counts. On Pyth, a fully read but unusable
/// update in the pinned push-oracle account counts too (confidence over 2%, not fully verified, or a price that
/// does not fit): that account is the only one fills may read, so nobody can do better than it until Pyth posts again.
pub fn no_usable_price(e: &Error, market: &ZkMarket, rem: &[AccountInfo]) -> bool {
    let Error::AnchorError(e) = e else { return false };
    let is = |z: ZkError| e.error_code_number == anchor_lang::error::ERROR_CODE_OFFSET + z as u32;
    if is(ZkError::StaleMark) {
        return true;
    }
    let PriceSource::Pyth(feed_id) = market.price_source else { return false };
    (is(ZkError::BadPriceAccount) || is(ZkError::BadMark))
        && rem.first().is_some_and(|ai| ai.key() == pinned_feed_account(&feed_id) && *ai.owner == pyth::RECEIVER)
}

/// OC-04: bounds the move of an authority-posted mark. The first mark (`old_mark == 0`) is free (the caller has
/// already range-checked it). Later the relative move must be at most
/// `min(MAX_MARK_MOVE_BPS_PER_SLOT * elapsed_slots, MAX_MARK_MOVE_BPS)` bps of the old mark, where `elapsed_slots`
/// is `now_slot - old_slot` and is 0 when the clock is at or behind the stored slot: in the same slot NO change is
/// allowed (every `set_mark` stamps the slot, so a floor of 1 would let one transaction chain many 1% moves). An
/// unchanged value is always accepted (it only refreshes the slot). From one elapsed slot on, a move of one unit is
/// always allowed, so a tiny mark cannot freeze. Integer maths only: marks are below 2^96, so `diff * 10_000` fits in u128.
pub fn check_mark_move(old_mark: u128, old_slot: u64, new_mark: u128, now_slot: u64) -> Result<()> {
    if old_mark == 0 {
        return Ok(());
    }
    let diff = old_mark.abs_diff(new_mark);
    if diff == 0 {
        return Ok(());
    }
    let elapsed = now_slot.saturating_sub(old_slot) as u128;
    require!(elapsed >= 1, ZkError::MarkMoveTooLarge);
    let allowed_bps = MAX_MARK_MOVE_BPS_PER_SLOT.saturating_mul(elapsed).min(MAX_MARK_MOVE_BPS);
    let lhs = diff.checked_mul(10_000).ok_or(ZkError::Overflow)?;
    let rhs = old_mark.checked_mul(allowed_bps).ok_or(ZkError::Overflow)?;
    require!(lhs <= rhs || diff <= 1, ZkError::MarkMoveTooLarge);
    Ok(())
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
    require!(p.open_fee < min_tier && p.close_fee < min_tier && p.keeper_reward <= p.open_fee, ZkError::BadParams);
    require!(p.forfeit_penalty_bps <= 10_000, ZkError::BadParams);
    require!(p.rate_per_hour <= p.max_rate_per_hour, ZkError::BadParams);
    require!(p.range_lifetime_secs > 0 && p.claim_window_secs > 0 && p.settle_window_secs > 0, ZkError::BadParams);
    require!(p.max_mark_age_slots >= 1 && p.refresh_slack_secs > 0 && p.open_window_slots >= 1, ZkError::BadParams);
    require!(p.oi_insurance_mult_bps >= 1 && p.grace_slots >= 1 && p.fill_delay_slots >= 1, ZkError::BadParams);
    match p.price_source {
        // ZKP-01: new PerpsMarket markets stay refused on every build. The launch-pricing and close fixes (ZKP-02) are in, but
        // lifting this needs, first: a launch keeper that observes every launch position at least once per `max_mark_age_slots`
        // and cranks before it fills; `max_mark_age_slots` capped at `TWAP_WINDOW_SLOTS` (750) for launch markets; and `forfeit` and
        // `mark_out_of_range` no longer reading a fresh but unrolled anchor (see docs/security-fixes.md, Z1).
        PriceSource::PerpsMarket(_) => return err!(ZkError::PriceSourceDisabled),
        // An authority mark can only be posted by `set_mark`, which exists in devnet builds only.
        #[cfg(not(any(feature = "devnet", test)))]
        PriceSource::Authority => return err!(ZkError::BadParams),
        #[cfg(any(feature = "devnet", test))]
        PriceSource::Authority => {}
        PriceSource::Pyth(feed_id) => require!(feed_id != [0u8; 32], ZkError::BadParams),
    }
    let f = p.max_rate_per_hour.checked_mul(p.range_lifetime_secs as u128).ok_or(ZkError::BadParams)? / 3600;
    require!(f < (1u128 << INDEX_BITS), ZkError::BadParams);
    // The refresh proof budgets lifetime + slack; both stay inside the circuit's index width.
    let g = p.max_rate_per_hour.checked_mul(p.refresh_slack_secs as u128).ok_or(ZkError::BadParams)? / 3600;
    require!(f.checked_add(g).ok_or(ZkError::BadParams)? < (1u128 << INDEX_BITS), ZkError::BadParams);
    // F-Z4: the index (cumulative, never reset) cannot reach its limit within the funding horizon.
    require!(
        p.max_rate_per_hour.checked_mul(FUNDING_HORIZON_SECS as u128).ok_or(ZkError::BadParams)? / 3600 <= INDEX_MAX,
        ZkError::BadParams
    );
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
        assert_eq!(current_mark(&m, &[], 1150, 0).unwrap(), Mark { q64: 1u128 << 64, slot: 1000, publish_ts: None });
        assert!(current_mark(&m, &[], 1151, 0).is_err(), "one slot too old");
        assert!(current_mark(&m, &[], 999, 0).is_err(), "mark from the future");
        m.mark_q64 = 0;
        assert!(current_mark(&m, &[], 1000, 0).is_err());
        m.mark_q64 = 1u128 << 96;
        assert!(current_mark(&m, &[], 1000, 0).is_err());
    }

    #[test]
    fn perps_market_source_checks_key_owner_discriminator_and_age() {
        let key = Pubkey::new_unique();
        let m = market(PriceSource::PerpsMarket(key));
        let ok = with_perps(key, ringside_perps::ID, 5 << 64, 2000, |rem| current_mark(&m, rem, 2150, 0));
        assert_eq!(ok.unwrap(), Mark { q64: 5u128 << 64, slot: 2000, publish_ts: None });
        assert!(with_perps(key, ringside_perps::ID, 5 << 64, 2000, |rem| current_mark(&m, rem, 2151, 0)).is_err());
        assert!(with_perps(Pubkey::new_unique(), ringside_perps::ID, 5 << 64, 2000, |rem| current_mark(&m, rem, 2000, 0)).is_err(), "wrong key");
        assert!(with_perps(key, Pubkey::new_unique(), 5 << 64, 2000, |rem| current_mark(&m, rem, 2000, 0)).is_err(), "wrong owner");
        assert!(current_mark(&m, &[], 2000, 0).is_err(), "missing account");
        // right key and owner but not a perps Market (wrong discriminator)
        let mut raw = vec![7u8; 8 + PerpsMarket::INIT_SPACE];
        let mut lamports = 1u64;
        let owner = ringside_perps::ID;
        let ai = AccountInfo::new(&key, false, false, &mut lamports, &mut raw, &owner, false, 0);
        assert!(current_mark(&m, &[ai], 2000, 0).is_err());
    }

    const FEED: [u8; 32] = [0xe6; 32];
    const PUBLISHED: i64 = 1_800_000_000;

    /// A Full-verification PriceUpdateV2 for `feed`: `price x 10^exponent`, 0.1% confidence.
    fn pyth_update(feed: [u8; 32], price: i64, exponent: i32, publish_time: i64, posted_slot: u64) -> Vec<u8> {
        let mut d = pyth::PRICE_UPDATE_V2_DISC.to_vec();
        d.extend([0u8; 32]); // write authority
        d.push(1); // Full
        d.extend(feed);
        d.extend(price.to_le_bytes());
        d.extend((price as u64 / 1000).to_le_bytes());
        d.extend(exponent.to_le_bytes());
        d.extend(publish_time.to_le_bytes());
        d.extend((publish_time - 1).to_le_bytes());
        d.extend(price.to_le_bytes());
        d.extend((price as u64 / 1000).to_le_bytes());
        d.extend(posted_slot.to_le_bytes());
        d.push(0);
        assert_eq!(d.len(), 134);
        d
    }

    fn with_pyth<R>(key: Pubkey, owner: Pubkey, mut raw: Vec<u8>, f: impl FnOnce(&[AccountInfo]) -> R) -> R {
        let mut lamports = 1u64;
        let ai = AccountInfo::new(&key, false, false, &mut lamports, &mut raw, &owner, false, 0);
        f(&[ai])
    }

    #[test]
    fn pyth_q64_converts_exponents() {
        assert_eq!(pyth_q64(100_000_000, -8), Some(1u128 << 64), "$1.00000000");
        assert_eq!(pyth_q64(9_712_345_678_901, -8), Some((9_712_345_678_901u128 << 64) / 100_000_000), "BTC-sized");
        assert_eq!(pyth_q64(3, 2), Some(300u128 << 64));
        assert_eq!(pyth_q64(1, -20), None, "rounds to 0");
        assert_eq!(pyth_q64(1, 10), None, "10^10 is over 2^32 whole units");
        assert_eq!(pyth_q64(i64::MAX, 30), None);
        assert_eq!(pyth_q64(0, 0), None);
        assert_eq!(pyth_q64(-5, 0), None);
        assert_eq!(pyth_q64(1, i32::MIN), None);
    }

    #[test]
    fn fill_mark_takes_only_a_pyth_price_published_in_the_last_30_seconds() {
        let mut m = market(PriceSource::Pyth(FEED));
        m.max_mark_age_slots = 150;
        let key = pyth::feed_account(0, &FEED);
        let u = pyth_update(FEED, 100_000_000, -8, PUBLISHED, 2000);
        let at = |now: i64| with_pyth(key, pyth::RECEIVER, u.clone(), |rem| fill_mark(&m, rem, 2010, now));
        assert_eq!(at(PUBLISHED + PYTH_FILL_MAX_AGE_SECS).unwrap().publish_ts, Some(PUBLISHED));
        match at(PUBLISHED + PYTH_FILL_MAX_AGE_SECS + 1) {
            Err(Error::AnchorError(a)) => assert_eq!(a.error_code_number, ERROR_CODE_OFFSET + ZkError::StaleMark as u32),
            other => panic!("expected StaleMark, got {other:?}"),
        }
        // Requests and observations still take it, up to PYTH_MAX_AGE_SECS.
        assert!(with_pyth(key, pyth::RECEIVER, u.clone(), |rem| current_mark(&m, rem, 2010, PUBLISHED + 60)).is_ok());
        // Other price sources have no publish time and are unchanged.
        let mut a = market(PriceSource::Authority);
        a.max_mark_age_slots = 150;
        a.mark_q64 = 1u128 << 64;
        a.mark_slot = 2000;
        assert_eq!(fill_mark(&a, &[], 2010, PUBLISHED + 10_000).unwrap(), current_mark(&a, &[], 2010, PUBLISHED + 10_000).unwrap());
    }

    #[test]
    fn pyth_source_pins_the_feed_account_and_checks_age_and_confidence() {
        let mut m = market(PriceSource::Pyth(FEED));
        m.max_mark_age_slots = 150;
        let key = pyth::feed_account(0, &FEED);
        let good = pyth_update(FEED, 100_000_000, -8, PUBLISHED, 2000);
        let ok = with_pyth(key, pyth::RECEIVER, good.clone(), |rem| current_mark(&m, rem, 2150, PUBLISHED + 10));
        assert_eq!(ok.unwrap(), Mark { q64: 1u128 << 64, slot: 2000, publish_ts: Some(PUBLISHED) });
        let err = |r: Result<Mark>, e: ZkError| match r {
            Err(Error::AnchorError(a)) => assert_eq!(a.error_code_number, ERROR_CODE_OFFSET + e as u32),
            other => panic!("expected {e:?}, got {other:?}"),
        };
        err(with_pyth(key, pyth::RECEIVER, good.clone(), |rem| current_mark(&m, rem, 2151, PUBLISHED)), ZkError::StaleMark);
        err(with_pyth(key, pyth::RECEIVER, good.clone(), |rem| current_mark(&m, rem, 2000, PUBLISHED + 121)), ZkError::StaleMark);
        // The same verified update in any other account (one a caller could post old prices to) is refused.
        err(with_pyth(Pubkey::new_unique(), pyth::RECEIVER, good.clone(), |rem| current_mark(&m, rem, 2000, PUBLISHED)), ZkError::BadPriceAccount);
        err(with_pyth(pyth::feed_account(1, &FEED), pyth::RECEIVER, good.clone(), |rem| current_mark(&m, rem, 2000, PUBLISHED)), ZkError::BadPriceAccount);
        err(with_pyth(key, Pubkey::new_unique(), good.clone(), |rem| current_mark(&m, rem, 2000, PUBLISHED)), ZkError::BadPriceAccount);
        err(current_mark(&m, &[], 2000, PUBLISHED), ZkError::BadPriceAccount);
        let other_feed = pyth_update([0xef; 32], 100_000_000, -8, PUBLISHED, 2000);
        err(with_pyth(key, pyth::RECEIVER, other_feed, |rem| current_mark(&m, rem, 2000, PUBLISHED)), ZkError::BadPriceAccount);
        let mut wide = good.clone();
        wide[81..89].copy_from_slice(&3_000_000u64.to_le_bytes()); // 3%
        err(with_pyth(key, pyth::RECEIVER, wide, |rem| current_mark(&m, rem, 2000, PUBLISHED)), ZkError::BadPriceAccount);
        let mut partial = good;
        partial[40] = 0;
        err(with_pyth(key, pyth::RECEIVER, partial, |rem| current_mark(&m, rem, 2000, PUBLISHED)), ZkError::BadPriceAccount);
        let huge = pyth_update(FEED, 1, 10, PUBLISHED, 2000);
        err(with_pyth(key, pyth::RECEIVER, huge, |rem| current_mark(&m, rem, 2000, PUBLISHED)), ZkError::BadMark);
    }

    #[test]
    fn a_pyth_price_must_be_published_after_the_request() {
        let posted_late = Mark { q64: 1, slot: 101, publish_ts: Some(PUBLISHED) };
        assert!(posted_late.newer_than(100, PUBLISHED - 1));
        assert!(!posted_late.newer_than(100, PUBLISHED), "published in the request's second");
        assert!(!posted_late.newer_than(100, PUBLISHED + 30), "published before the request, posted after it");
        assert!(!posted_late.newer_than(101, PUBLISHED - 1), "posted in the request's slot");
        let authority = Mark { q64: 1, slot: 101, publish_ts: None };
        assert!(authority.newer_than(100, i64::MAX), "slot rule only for the other sources");
    }

    #[test]
    fn pyth_source_needs_a_feed_and_fits_the_old_space() {
        let mut p = crate::testing::test_params();
        p.price_source = PriceSource::Pyth(FEED);
        validate_params(&p).unwrap();
        p.price_source = PriceSource::Pyth([0u8; 32]);
        assert!(validate_params(&p).is_err());
        // Every variant has the same size.
        assert_eq!(PriceSource::INIT_SPACE, 1 + 32);
        let key = Pubkey::new_unique();
        let old = PriceSource::PerpsMarket(key).try_to_vec().unwrap();
        assert_eq!((old.len(), old[0]), (33, 0));
        assert_eq!(PriceSource::try_from_slice(&old).unwrap(), PriceSource::PerpsMarket(key));
        assert_eq!(PriceSource::Authority.try_to_vec().unwrap(), vec![1]);
        assert_eq!(PriceSource::Pyth(FEED).try_to_vec().unwrap()[0], 2, "new variant appended, old tags unchanged");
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

    /// The band of anchor `a` (as the client computes it).
    fn band(a: u128, b: u128) -> (u128, u128) {
        (a * (10_000 - b) / 10_000, a * (10_000 + b) / 10_000)
    }

    #[test]
    fn band_near_accepts_the_band_of_a_price_within_half_its_half_width() {
        for (anchor, b) in [(1u128 << 64, 100u16), (150u128 << 64, 100), (3 * (1u128 << 60) + 12_345, 200), (12_345_678_901u128, 37), ((1u128 << 96) / 2 + 7, 100)] {
            let bb = b as u128;
            let (lo, hi) = band(anchor, bb);
            // the exact band at the mark, as before
            assert!(band_near(b, lo, hi, anchor), "{anchor} {b}");
            // the mark moved up to half the half-width either way (measured against the mark): still the band of a nearby price
            let tol = anchor * bb / 20_000;
            for mark in [anchor + tol, anchor - tol * 99 / 100, anchor + tol / 3, anchor - tol / 7] {
                assert!(band_near(b, lo, hi, mark), "{anchor} {b} moved to {mark}");
            }
            // moved further: refused
            for mark in [anchor + tol + tol / 50 + 2, anchor - tol - tol / 50 - 2] {
                assert!(!band_near(b, lo, hi, mark), "{anchor} {b} moved too far to {mark}");
            }
            // not the band of any price: off by one at either edge, or another width
            for (l, h) in [(lo - 1, hi), (lo + 1, hi), (lo, hi + 1), (lo, hi - 1), (lo, lo), band(anchor, bb + 1)] {
                let a = (h * 10_000).div_ceil(10_000 + bb);
                if a * (10_000 + bb) / 10_000 == h && a * (10_000 - bb) / 10_000 == l {
                    continue; // happens to be another anchor's exact band
                }
                assert!(!band_near(b, l, h, anchor), "{anchor} {b}: {l}..{h}");
            }
            assert!(!band_near(b, hi, lo, anchor), "reversed");
        }
        let (lo, hi) = band(1 << 64, 100);
        assert!(!band_near(0, lo, hi, 1 << 64));
        assert!(!band_near(10_000, lo, hi, 1 << 64));
        assert!(!band_near(100, lo, 1 << 96, 1 << 64), "edge past the price range");
        assert!(!band_near(100, lo, u128::MAX, 1 << 64), "no overflow");
        assert!(!band_near(100, lo, hi, hi + 1), "mark above the band");
        assert!(!band_near(100, lo, hi, lo - 1), "mark below the band");
    }

    /// Every band accepted near `mark` is the exact band of one price, and exactly the anchors within
    /// tolerance are accepted (a brute force over a window of anchors).
    #[test]
    fn band_near_matches_a_brute_force_over_anchors() {
        let b = 100u128;
        let mark = (1u128 << 64) + 987_654_321;
        let tol = mark * b / 20_000;
        for a in (mark - tol - 50..=mark - tol + 50).chain(mark + tol - 50..=mark + tol + 50).chain(mark - 50..=mark + 50) {
            let (lo, hi) = band(a, b);
            let near = a.abs_diff(mark) * 20_000 <= mark * b;
            assert_eq!(band_near(b as u16, lo, hi, mark), near, "anchor {a}");
        }
    }

    #[test]
    fn keeper_reward_is_at_most_the_open_fee() {
        let mut p = crate::testing::test_params();
        for open_fee in [0, p.open_fee] {
            p.open_fee = open_fee;
            p.keeper_reward = open_fee;
            validate_params(&p).unwrap();
            p.keeper_reward = open_fee + 1;
            assert_eq!(validate_params(&p).unwrap_err(), error!(ZkError::BadParams));
        }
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
        // ZKP-01: a perps source is refused whatever its freshness bound
        let mut p = ok;
        p.price_source = PriceSource::PerpsMarket(Pubkey::new_unique());
        for age in [1, ringside_perps::TWAP_WINDOW_SLOTS - 1, ringside_perps::TWAP_WINDOW_SLOTS, 100_000] {
            p.max_mark_age_slots = age;
            assert_eq!(validate_params(&p).unwrap_err(), error!(ZkError::PriceSourceDisabled));
        }
    }

    #[test]
    fn mark_move_is_bounded_per_slot_and_per_update() {
        let old: u128 = 1_000_000;
        let ok = |new: u128, slots: u64| check_mark_move(old, 100, new, 100 + slots).is_ok();
        // the first mark is free
        assert!(check_mark_move(0, 0, 1, 1).is_ok());
        assert!(check_mark_move(0, 0, (1u128 << 96) - 1, 1).is_ok());
        // 1% after 1 slot passes, 5% after 1 slot fails, a 20% move after 20 slots passes, 21% fails
        assert!(ok(1_010_000, 1) && !ok(1_010_001, 1));
        assert!(!ok(1_050_000, 1));
        assert!(ok(1_200_000, 20) && !ok(1_210_000, 20));
        // downward is the same: -1% after 1 slot, -20% after 20 slots, not -21%, not -5% after 1 slot
        assert!(ok(990_000, 1) && !ok(989_999, 1));
        assert!(ok(800_000, 20) && !ok(790_000, 20));
        assert!(!ok(950_000, 1));
        // the per-update cap holds however long it has been
        assert!(ok(1_200_000, 1_000_000) && !ok(1_200_001, 1_000_000));
        // the same slot allows NO change (not even 1 unit); an unchanged value is accepted
        assert!(!ok(1_000_001, 0) && !ok(999_999, 0) && !ok(1_010_000, 0));
        assert!(ok(1_000_000, 0));
        // a clock behind the stored slot is the same as zero elapsed
        assert!(check_mark_move(old, 500, 1_000_001, 100).is_err() && check_mark_move(old, 500, old, 100).is_ok());
        // tiny marks: one unit per elapsed slot, never frozen, still nothing in the same slot
        assert!(check_mark_move(3, 0, 4, 1).is_ok() && check_mark_move(3, 0, 2, 1).is_ok());
        assert!(check_mark_move(3, 0, 5, 1).is_err());
        assert!(check_mark_move(3, 0, 4, 0).is_err());
        assert!(check_mark_move(5, 0, 6, 1).is_ok() && check_mark_move(5, 0, 7, 1).is_err());
        // extreme values do not overflow
        let top = (1u128 << 96) - 1;
        assert!(check_mark_move(top, 0, 1, u64::MAX).is_err());
        assert!(check_mark_move(top, 0, top - top / 5, u64::MAX).is_ok());
        assert_eq!(check_mark_move(old, 0, 2_000_000, 1).unwrap_err(), error!(ZkError::MarkMoveTooLarge));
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

    #[test]
    fn within_band_is_the_floored_band_around_the_anchor() {
        let a = 1u128 << 64;
        let (lo, hi) = (a * 9_900 / 10_000, a * 10_100 / 10_000);
        assert!(within_band(100, a, a));
        assert!(within_band(100, a, lo) && within_band(100, a, hi), "edges are inside");
        assert!(!within_band(100, a, lo - 1) && !within_band(100, a, hi + 1));
        assert!(within_band(0, a, a) && !within_band(0, a, a + 1), "a zero band takes only the anchor itself");
        assert!(!within_band(10_000, a, a), "a band of 100% or more is refused");
        assert!(!within_band(100, 1u128 << 96, 1u128 << 96) && !within_band(100, a, 1u128 << 96), "prices must fit the circuits' width");
    }

    fn zk_code(e: Error) -> u32 {
        match e {
            Error::AnchorError(a) => a.error_code_number,
            Error::ProgramError(p) => panic!("expected a ZkError, got {p:?}"),
        }
    }

    fn zk_err(z: ZkError) -> u32 {
        anchor_lang::error::ERROR_CODE_OFFSET + z as u32
    }

    /// A launch curve at `spot` (Q64) whose TWAP over the last window is `twap`, at slot `slot`: one observation one slot back holding
    /// `twap` for that slot.
    fn curve_bytes(spot: u128, twap: u128, slot: u64) -> Vec<u8> {
        let mut c = Curve::try_deserialize(&mut &{
            let mut d = Curve::DISCRIMINATOR.to_vec();
            d.extend(vec![0u8; Curve::INIT_SPACE]);
            d
        }[..])
        .unwrap();
        c.virtual_sol = 1;
        c.virtual_tokens = 1;
        c.last_price_q64 = spot;
        c.last_slot = slot;
        c.price_cumulative = twap;
        c.observations[0] = ringside_launch::Observation { slot: slot - 1, cumulative: 0 };
        c.obs_count = 1;
        let mut raw = vec![0u8; 8 + Curve::INIT_SPACE];
        let mut w = &mut raw[..];
        c.try_serialize(&mut w).unwrap();
        raw
    }

    fn perps_bytes(curve: Pubkey, anchor: u128, anchor_slot: u64, tier: u8) -> Vec<u8> {
        let mut pm = PerpsMarket::try_deserialize(&mut &{
            let mut d = PerpsMarket::DISCRIMINATOR.to_vec();
            d.extend(vec![0u8; PerpsMarket::INIT_SPACE]);
            d
        }[..])
        .unwrap();
        pm.curve = curve;
        pm.tier = tier;
        pm.band_anchor_q64 = anchor;
        pm.band_anchor_slot = anchor_slot;
        let mut raw = vec![0u8; 8 + PerpsMarket::INIT_SPACE];
        let mut w = &mut raw[..];
        pm.try_serialize(&mut w).unwrap();
        raw
    }

    struct Launch {
        pm_key: Pubkey,
        curve_key: Pubkey,
        pm_owner: Pubkey,
        curve_owner: Pubkey,
        pm: Vec<u8>,
        curve: Vec<u8>,
    }

    impl Launch {
        /// A Tier 0 perps market anchored at `anchor` (at `slot`) on a curve at `spot` with TWAP `twap`.
        fn new(anchor: u128, twap: u128, spot: u128, slot: u64) -> Self {
            let curve_key = Pubkey::new_unique();
            Launch {
                pm_key: Pubkey::new_unique(),
                curve_key,
                pm_owner: ringside_perps::ID,
                curve_owner: ringside_launch::ID,
                pm: perps_bytes(curve_key, anchor, slot, 0),
                curve: curve_bytes(spot, twap, slot),
            }
        }

        /// `check_fill_price` with the perps market and the curve passed (only the perps market when `with_curve` is false).
        fn check(&mut self, m: &ZkMarket, mark: u128, slot: u64, with_curve: bool) -> Result<()> {
            let (mut l1, mut l2) = (1u64, 1u64);
            let pm = AccountInfo::new(&self.pm_key, false, false, &mut l1, &mut self.pm, &self.pm_owner, false, 0);
            let curve = AccountInfo::new(&self.curve_key, false, false, &mut l2, &mut self.curve, &self.curve_owner, false, 0);
            let rem = if with_curve { vec![pm, curve] } else { vec![pm] };
            check_fill_price(m, &rem, mark, slot, 0)
        }
    }

    #[test]
    fn launch_fill_rule_fills_only_while_twap_and_spot_sit_in_the_band() {
        let a = 1u128 << 64;
        let slot = 10_000;
        let mut l = Launch::new(a, a, a, slot);
        let mut m = market(PriceSource::PerpsMarket(l.pm_key));
        m.band_bps = 100;
        // The curve agrees with the anchor: the fill goes ahead.
        l.check(&m, a, slot, true).unwrap();
        // One unit past the band's top edge, in spot or in the TWAP, is refused.
        let edge = a * 10_100 / 10_000;
        for (twap, spot) in [(a, edge + 1), (edge + 1, a)] {
            let mut l = Launch::new(a, twap, spot, slot);
            m.price_source = PriceSource::PerpsMarket(l.pm_key);
            assert_eq!(zk_code(l.check(&m, a, slot, true).unwrap_err()), zk_err(ZkError::SpotOutsideBand));
        }
        // Spot ran ahead (the move a trader can see before the anchor follows): refused, whichever way it went.
        for spot in [a * 10_500 / 10_000, a * 9_500 / 10_000] {
            let mut l = Launch::new(a, a, spot, slot);
            m.price_source = PriceSource::PerpsMarket(l.pm_key);
            assert_eq!(zk_code(l.check(&m, a, slot, true).unwrap_err()), zk_err(ZkError::SpotOutsideBand));
        }
        // Spot pushed back next to the anchor inside the transaction, but the TWAP (which one transaction cannot move) is still away:
        // refused. This is also the anchor held back by the 15% per window clamp.
        for twap in [a * 11_500 / 10_000, a * 8_500 / 10_000] {
            let mut l = Launch::new(a, twap, a, slot);
            m.price_source = PriceSource::PerpsMarket(l.pm_key);
            assert_eq!(zk_code(l.check(&m, a, slot, true).unwrap_err()), zk_err(ZkError::SpotOutsideBand));
        }
        // Both inside the band, at its edges: fills.
        let mut l = Launch::new(a, a * 10_100 / 10_000, a * 9_900 / 10_000, slot);
        m.price_source = PriceSource::PerpsMarket(l.pm_key);
        l.check(&m, a, slot, true).unwrap();
        // A wider band lets the same divergence through: the band is the market's own `band_bps`.
        let mut l = Launch::new(a, a, a * 10_500 / 10_000, slot);
        m.price_source = PriceSource::PerpsMarket(l.pm_key);
        assert!(l.check(&m, a, slot, true).is_err());
        m.band_bps = 500;
        l.check(&m, a, slot, true).unwrap();
    }

    #[test]
    fn launch_fill_rule_checks_the_perps_market_and_its_curve() {
        let a = 1u128 << 64;
        let slot = 10_000;
        let bad = zk_err(ZkError::BadPriceAccount);
        let mut l = Launch::new(a, a, a, slot);
        let mut m = market(PriceSource::PerpsMarket(l.pm_key));
        m.band_bps = 100;
        assert_eq!(zk_code(l.check(&m, a, slot, false).unwrap_err()), bad, "the curve is required");
        // Another curve than the perps market's own.
        l.curve_key = Pubkey::new_unique();
        assert_eq!(zk_code(l.check(&m, a, slot, true).unwrap_err()), bad, "wrong curve key");
        // The right key but not owned by the launch program.
        let mut l = Launch::new(a, a, a, slot);
        m.price_source = PriceSource::PerpsMarket(l.pm_key);
        l.curve_owner = Pubkey::new_unique();
        assert_eq!(zk_code(l.check(&m, a, slot, true).unwrap_err()), bad, "wrong curve owner");
        // Not a curve (wrong discriminator).
        let mut l = Launch::new(a, a, a, slot);
        m.price_source = PriceSource::PerpsMarket(l.pm_key);
        l.curve.iter_mut().take(8).for_each(|b| *b = 7);
        assert_eq!(zk_code(l.check(&m, a, slot, true).unwrap_err()), bad, "not a curve");
        // Another perps market than the zk market's source.
        let mut l = Launch::new(a, a, a, slot);
        m.price_source = PriceSource::PerpsMarket(Pubkey::new_unique());
        assert_eq!(zk_code(l.check(&m, a, slot, true).unwrap_err()), bad, "wrong perps market");
        // A graduated market prices from its Raydium pool: without the pool accounts the fill cannot go ahead.
        let mut l = Launch::new(a, a, a, slot);
        l.pm = perps_bytes(l.curve_key, a, slot, 1);
        m.price_source = PriceSource::PerpsMarket(l.pm_key);
        assert_eq!(zk_code(l.check(&m, a, slot, true).unwrap_err()), bad, "graduated market without its pool");
    }

    /// `ZkMarket` is 8 + 449 bytes: its fields, then 64 reserved bytes from account byte 393.
    #[test]
    fn zk_market_layout_is_pinned() {
        assert_eq!(ZkMarket::INIT_SPACE, 449);
        let mut m: ZkMarket = AccountDeserialize::try_deserialize_unchecked(&mut &[&[0u8; 8][..], &[0u8; 449]].concat()[..]).unwrap();
        (m.bump, m._reserved) = (1, [2; 64]);
        let mut raw = Vec::new();
        m.try_serialize(&mut raw).unwrap();
        assert_eq!(raw.len(), 457);
        assert_eq!(raw[392], 1, "the bump keeps its byte");
        assert!(raw[393..].iter().all(|b| *b == 2));
    }

    /// `ZkAccount` is 8 + 555 bytes: the position's fields, the proof version and key fingerprint, the opener, the account's creation
    /// slot and 71 reserved bytes.
    #[test]
    fn zk_account_layout_is_pinned() {
        assert_eq!(ZkAccount::INIT_SPACE, 555);
        let mut a = zero_account();
        a.market = Pubkey::new_from_array([1; 32]);
        a.owner = Pubkey::new_from_array([2; 32]);
        a.account_id = u64::from_le_bytes([3; 8]);
        a.commitment = [4; 32];
        a.memo = [5; 64];
        a.tier_index = 6;
        a.collateral = u64::from_le_bytes([7; 8]);
        a.entry_q64 = u128::from_le_bytes([8; 16]);
        a.status = Status::Done;
        a.closed_ts = i64::from_le_bytes([9; 8]);
        a.bump = 10;
        a.proof_version = 11;
        a.keys_fingerprint = [13; 8];
        a.opener_session = Pubkey::new_from_array([14; 32]);
        a.opener_created_slot = u64::from_le_bytes([15; 8]);
        a.created_slot = u64::from_le_bytes([16; 8]);
        a._reserved = [12; 71];
        let mut raw = Vec::new();
        a.try_serialize(&mut raw).unwrap();
        assert_eq!(raw.len(), 563);
        let at = |from: usize, n: usize, v: u8| assert!(raw[from..from + n].iter().all(|b| *b == v), "bytes {from}..{}", from + n);
        at(8, 32, 1);
        at(40, 32, 2);
        at(72, 8, 3);
        at(80, 32, 4);
        at(112, 64, 5);
        at(176, 1, 6);
        at(177, 8, 7);
        at(257, 16, 8);
        at(353, 1, Status::Done as u8);
        at(426, 8, 9);
        at(434, 1, 10);
        at(435, 1, 11);
        at(436, 8, 13);
        at(444, 32, 14);
        at(476, 8, 15);
        at(484, 8, 16);
        at(492, 71, 12);
    }

    #[test]
    fn outdated_when_the_version_or_the_keys_differ() {
        let mut a = zero_account();
        assert!(a.proof_outdated(), "a zeroed account is never current");
        for (version, keys, outdated) in [
            (PROOF_VERSION, KEYS_FINGERPRINT, false),
            (PROOF_VERSION + 1, KEYS_FINGERPRINT, true),
            (PROOF_VERSION, [0; 8], true),
            (PROOF_VERSION + 1, [0; 8], true),
        ] {
            (a.proof_version, a.keys_fingerprint) = (version, keys);
            assert_eq!((a.proof_outdated(), a.require_current_proof().is_err()), (outdated, outdated));
        }
        // Every byte of the fingerprint counts.
        for i in 0..8 {
            (a.proof_version, a.keys_fingerprint) = (PROOF_VERSION, KEYS_FINGERPRINT);
            a.keys_fingerprint[i] ^= 1;
            assert!(a.proof_outdated(), "byte {i}");
        }
    }

    /// The layout the upgrade gate reads from a built program, and what new positions are stamped with.
    #[test]
    fn proof_marker_holds_the_version_and_the_fingerprint() {
        use crate::proof::{current_proof, PROOF_MARKER, PROOF_MARKER_MAGIC};
        assert_eq!(PROOF_MARKER[..24], PROOF_MARKER_MAGIC);
        assert_eq!(PROOF_MARKER[24], PROOF_VERSION);
        assert_eq!(PROOF_MARKER[25..], KEYS_FINGERPRINT);
        assert_eq!(current_proof(), (PROOF_VERSION, KEYS_FINGERPRINT));
    }

    /// `PROOF_VERSION` belongs to the keys in vk.rs: the last entry of the append-only zk/spec/proof-versions.json names both. New keys
    /// without a new version would leave open positions with proofs that cannot verify and nothing marking them.
    #[test]
    fn proof_version_is_the_recorded_one_for_these_keys() {
        let p = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../zk/spec/proof-versions.json");
        let j: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap();
        let last = j.as_array().unwrap().last().unwrap();
        assert_eq!(last["version"].as_u64().unwrap(), PROOF_VERSION as u64);
        assert_ne!(PROOF_VERSION, 0);
        let mut bytes: Vec<u8> = Vec::new();
        for vk in [&crate::vk::OPEN_VK, &crate::vk::REFRESH_VK, &crate::vk::SETTLE_VK] {
            bytes.extend(vk.alpha_g1);
            bytes.extend(vk.beta_g2);
            bytes.extend(vk.gamma_g2);
            bytes.extend(vk.delta_g2);
            vk.ic.iter().for_each(|p| bytes.extend(p));
        }
        let hash = anchor_lang::solana_program::hash::hash(&bytes).to_bytes();
        let hex: String = hash.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(last["sha256"].as_str().unwrap(), hex);
        assert_eq!(hash[..8], KEYS_FINGERPRINT);
    }

    #[test]
    fn zk_market_ext_layout() {
        assert_eq!(MarkEntry::INIT_SPACE, 24);
        // market 32 + init_slot 8 + ins_lent 8 + sweep_amount 8 + sweep_eta 8 + mark_seq 8 + 64 x 24 + bump 1 + sweep_floor_reward 8 +
        // pending_authority 32 + paused 1 + reserved 86
        assert_eq!(ZkMarketExt::INIT_SPACE, 32 + 8 + 8 + 8 + 8 + 8 + MARK_RING_LEN * 24 + 1 + 8 + 32 + 1 + 86);
        assert_eq!(ZkMarketExt::INIT_SPACE, 1736);
    }

    /// CR-04 / CR-05: pending_authority, paused and the reserved bytes are at fixed offsets.
    #[test]
    fn ext_handover_pause_and_reserved_bytes_are_at_fixed_offsets() {
        let d = ZkMarketExt::DISCRIMINATOR.to_vec();
        let mut raw = d.clone();
        raw.extend(vec![0u8; ZkMarketExt::INIT_SPACE]);
        let e = ZkMarketExt::try_deserialize(&mut &raw[..]).unwrap();
        assert_eq!((e.pending_authority, e.paused, e._reserved), (Pubkey::default(), false, [0u8; 86]));
        let key = Pubkey::new_from_array([7u8; 32]);
        let mut raw = d;
        raw.extend(vec![0u8; ZkMarketExt::INIT_SPACE]);
        raw[1625..1657].copy_from_slice(key.as_ref());
        raw[1657] = 1;
        assert_eq!(raw.len(), 1744);
        raw[1658..1744].fill(9);
        let e = ZkMarketExt::try_deserialize(&mut &raw[..]).unwrap();
        assert_eq!((e.pending_authority, e.paused, e._reserved), (key, true, [9u8; 86]));
        let mut out = Vec::new();
        e.try_serialize(&mut out).unwrap();
        assert_eq!(out, raw);
    }

    fn ext() -> ZkMarketExt {
        ZkMarketExt::try_deserialize(&mut &{
            let mut d = ZkMarketExt::DISCRIMINATOR.to_vec();
            d.extend(vec![0u8; ZkMarketExt::INIT_SPACE]);
            d
        }[..])
        .unwrap_or_else(|_| panic!("zeroed ext"))
    }

    #[test]
    fn mark_ring_appends_one_entry_per_slot_and_wraps() {
        let mut e = ext();
        assert_eq!(e.last_mark(), None);
        assert!(e.push_mark(10, 100), "the first posting always appends");
        assert!(!e.push_mark(10, 100), "same slot: nothing");
        assert!(!e.push_mark(9, 100), "an earlier slot never appends");
        assert!(e.push_mark(11, 100), "an unchanged mark in a later slot is a posting");
        assert_eq!((e.mark_seq, e.last_mark()), (2, Some(MarkEntry { slot: 11, q64: 100 })));
        // Entry i lives at i % 64; after 70 postings the first 6 are overwritten.
        let mut e = ext();
        for i in 0..70u64 {
            assert!(e.push_mark(1 + i, 1000 + i as u128));
        }
        assert_eq!(e.mark_seq, 70);
        assert_eq!(e.marks[0], MarkEntry { slot: 65, q64: 1064 });
        assert_eq!(e.marks[5], MarkEntry { slot: 70, q64: 1069 });
        assert_eq!(e.marks[6], MarkEntry { slot: 7, q64: 1006 });
        assert_eq!(e.last_mark(), Some(MarkEntry { slot: 70, q64: 1069 }));
    }

    #[test]
    fn payout_cap_is_collateral_times_mult() {
        let (c, mult) = (999_000_000u64, 10u16);
        let cap = (c as u128 * mult as u128) as u64;
        assert!(payout_within_cap(cap, c, mult));
        assert!(payout_within_cap(0, c, mult));
        assert!(!payout_within_cap(cap + 1, c, mult));
        // The widest operands do not overflow: C = 2^48 - 1, M = u16::MAX.
        let c = (1u64 << AMOUNT_BITS) - 1;
        let cap = c as u128 * u16::MAX as u128;
        assert!(cap > u64::MAX as u128 / 4 && cap < u64::MAX as u128);
        assert!(payout_within_cap(cap as u64, c, u16::MAX));
        assert!(!payout_within_cap(cap as u64 + 1, c, u16::MAX));
        assert!(!payout_within_cap(u64::MAX, c, u16::MAX));
        // Zero collateral or multiple: nothing above 0 is payable.
        assert!(!payout_within_cap(1, 0, 10));
        assert!(!payout_within_cap(1, 1, 0));
    }

    #[test]
    fn validate_params_bounds_rate_by_fifty_years() {
        let mut p = crate::testing::test_params();
        let limit = INDEX_MAX * 3600 / FUNDING_HORIZON_SECS as u128;
        p.max_rate_per_hour = limit;
        validate_params(&p).unwrap();
        p.max_rate_per_hour = limit + 1;
        assert_eq!(validate_params(&p).unwrap_err(), error!(ZkError::BadParams));
        // The rate the audit showed being accepted (it only bounded one lifetime).
        p.max_rate_per_hour = INDEX_MAX * 3600 / 86_520 - 1;
        assert_eq!(validate_params(&p).unwrap_err(), error!(ZkError::BadParams));
        // Multiplication overflow is a BadParams, not a panic.
        p.max_rate_per_hour = u128::MAX;
        assert_eq!(validate_params(&p).unwrap_err(), error!(ZkError::BadParams));
        // Pilot values stay far inside the bound.
        p.max_rate_per_hour = 100_000_000;
        validate_params(&p).unwrap();
    }

    #[test]
    fn accrue_funding_saturates_at_the_index_limit() {
        let mut m = market(PriceSource::Authority);
        m.funding_index = INDEX_MAX - 9;
        m.rate_per_hour = 1_000_000_000_000;
        m.max_rate_per_hour = 1_000_000_000_000;
        m.last_funding_ts = 1_000;
        accrue_funding(&mut m, 1_000 + 86_520).unwrap();
        assert_eq!(m.funding_index, INDEX_MAX);
        assert_eq!(m.last_funding_ts, 1_000 + 86_520);
        // A second call is a no-op Ok.
        accrue_funding(&mut m, 1_000 + 2 * 86_520).unwrap();
        assert_eq!(m.funding_index, INDEX_MAX);
        // rate x dt overflowing u128 saturates and does not error.
        let mut m = market(PriceSource::Authority);
        m.funding_index = 5;
        m.rate_per_hour = u128::MAX;
        m.max_rate_per_hour = u128::MAX;
        m.last_funding_ts = 0;
        accrue_funding(&mut m, 1_000_000).unwrap();
        assert_eq!(m.funding_index, INDEX_MAX);
        assert_eq!(m.last_funding_ts, 1_000_000);
        // Below the limit it still adds exactly.
        let mut m = market(PriceSource::Authority);
        m.rate_per_hour = 3_600;
        m.max_rate_per_hour = 3_600;
        m.last_funding_ts = 0;
        accrue_funding(&mut m, 10).unwrap();
        assert_eq!(m.funding_index, 10);
    }

    #[test]
    fn launch_fill_rule_leaves_other_price_sources_alone() {
        for source in [PriceSource::Authority, PriceSource::Pyth([1; 32])] {
            let mut m = market(source);
            m.band_bps = 100;
            check_fill_price(&m, &[], 1u128 << 64, 10_000, 0).unwrap();
        }
    }
    fn target_code(r: Result<OpenTarget>) -> std::result::Result<OpenTarget, u32> {
        r.map_err(zk_code)
    }

    /// OC-07, Authority: the fill price is the first ring entry after the request. These vectors are mirrored by the client's
    /// filltarget tests.
    #[test]
    fn authority_open_target_is_the_first_ring_entry_after_the_request() {
        let mut e = ext();
        e.init_slot = 100;
        let (req, end) = (200u64, 510u64);
        // Nothing posted yet: wait inside the window, refund after it.
        assert_eq!(target_code(authority_open_target(&e, req, end, 300)), Err(zk_err(ZkError::PriceNotNewer)));
        assert_eq!(target_code(authority_open_target(&e, req, end, 511)), Ok(OpenTarget::Refund));
        e.push_mark(150, 7);
        e.push_mark(200, 8); // the request's own slot is not after it
        assert_eq!(target_code(authority_open_target(&e, req, end, 300)), Err(zk_err(ZkError::PriceNotNewer)));
        e.push_mark(205, 9);
        e.push_mark(260, 10);
        assert_eq!(target_code(authority_open_target(&e, req, end, 300)), Ok(OpenTarget::Price(9, 0)));
        assert_eq!(target_code(authority_open_target(&e, req, end, 9_999)), Ok(OpenTarget::Price(9, 0)), "the same later");
        // First entry after the window: refund.
        let mut late = ext();
        late.init_slot = 100;
        late.push_mark(511, 9);
        assert_eq!(target_code(authority_open_target(&late, req, end, 600)), Ok(OpenTarget::Refund));
        late.init_slot = 201;
        assert_eq!(target_code(authority_open_target(&late, req, end, 600)), Ok(OpenTarget::Refund), "legacy request");
        // Wrapped: 65 entries after the request, the target may be gone.
        let mut w = ext();
        w.init_slot = 100;
        for i in 1..=65u64 {
            w.push_mark(req + i, i as u128);
        }
        assert_eq!(target_code(authority_open_target(&w, req, end, 300)), Err(zk_err(ZkError::MarkHistoryWrapped)));
        // Wrapped, but the oldest retained entry is not after the request: the target is still there.
        let mut k = ext();
        k.init_slot = 100;
        for i in 0..70u64 {
            k.push_mark(req - 10 + i, i as u128);
        }
        assert_eq!(target_code(authority_open_target(&k, req, end, 300)), Ok(OpenTarget::Price(11, 0)));
    }

    fn upd(publish_time: i64, prev_publish_time: i64, conf: u64) -> PythUpdate {
        PythUpdate { price: 100_000_000, conf, exponent: -8, publish_time, prev_publish_time }
    }

    /// OC-07, Pyth: exactly the update with prev <= T_req < publish is the fill price.
    #[test]
    fn pyth_open_target_is_the_unique_update_after_the_request() {
        let t = 1_000;
        let q = 1u128 << 64;
        assert_eq!(target_code(pyth_open_target(&upd(1_001, 1_000, 1), false, t, false)), Ok(OpenTarget::Price(q, 1_001)));
        assert_eq!(target_code(pyth_open_target(&upd(1_005, 990, 1), true, t, false)), Ok(OpenTarget::Price(q, 1_005)));
        assert_eq!(target_code(pyth_open_target(&upd(1_060, 1_000, 1), false, t, false)), Ok(OpenTarget::Price(q, 1_060)), "60 s is in time");
        assert_eq!(target_code(pyth_open_target(&upd(1_061, 1_000, 1), false, t, false)), Ok(OpenTarget::Refund), "61 s is not");
        assert_eq!(target_code(pyth_open_target(&upd(1_001, 1_000, 3_000_000), false, t, false)), Ok(OpenTarget::Refund), "3% conf");
        let mut neg = upd(1_001, 1_000, 1);
        neg.price = -1;
        assert_eq!(target_code(pyth_open_target(&neg, false, t, false)), Ok(OpenTarget::Refund));
        // A later link of the chain, or one at the request's own second.
        assert_eq!(target_code(pyth_open_target(&upd(1_002, 1_001, 1), true, t, true)), Err(zk_err(ZkError::NotFillTarget)));
        assert_eq!(target_code(pyth_open_target(&upd(1_000, 999, 1), false, t, true)), Err(zk_err(ZkError::PriceNotNewer)));
        // The feed never moved: only the pinned account past the stale deadline proves it.
        assert_eq!(target_code(pyth_open_target(&upd(1_000, 999, 1), true, t, false)), Err(zk_err(ZkError::PriceNotNewer)));
        assert_eq!(target_code(pyth_open_target(&upd(1_000, 999, 1), true, t, true)), Ok(OpenTarget::Refund));
    }

    #[test]
    fn sol_usd_pinned_feed_is_the_push_oracle_account() {
        assert_eq!(SOL_USD_PINNED_FEED, pyth::feed_account(0, &pyth::SOL_USD_FEED_ID));
        assert_eq!(pinned_feed_account(&pyth::SOL_USD_FEED_ID), SOL_USD_PINNED_FEED);
        assert_eq!(pinned_feed_account(&FEED), pyth::feed_account(0, &FEED), "other feeds are derived");
        // current_mark on a SOL/USD market takes that account and no other.
        let mut m = market(PriceSource::Pyth(pyth::SOL_USD_FEED_ID));
        m.max_mark_age_slots = 150;
        let good = pyth_update(pyth::SOL_USD_FEED_ID, 100_000_000, -8, PUBLISHED, 2000);
        let ok = with_pyth(SOL_USD_PINNED_FEED, pyth::RECEIVER, good.clone(), |rem| current_mark(&m, rem, 2010, PUBLISHED + 10));
        assert_eq!(ok.unwrap().publish_ts, Some(PUBLISHED));
        for key in [pyth::feed_account(1, &pyth::SOL_USD_FEED_ID), Pubkey::new_unique()] {
            match with_pyth(key, pyth::RECEIVER, good.clone(), |rem| current_mark(&m, rem, 2010, PUBLISHED + 10)) {
                Err(Error::AnchorError(a)) => assert_eq!(a.error_code_number, ERROR_CODE_OFFSET + ZkError::BadPriceAccount as u32),
                other => panic!("expected BadPriceAccount, got {other:?}"),
            }
        }
    }

    /// The dead-source refund still needs the pinned account once the address is only worked out on that path.
    #[test]
    fn resolve_open_target_refunds_a_dead_source_only_from_the_pinned_account() {
        for feed in [pyth::SOL_USD_FEED_ID, FEED] {
            let mut m = market(PriceSource::Pyth(feed));
            m.max_mark_age_slots = 150;
            m.fill_delay_slots = 10;
            m.open_window_slots = 300;
            let mut a = ZkAccount::try_deserialize(&mut &{
                let mut d = ZkAccount::DISCRIMINATOR.to_vec();
                d.extend(vec![0u8; ZkAccount::INIT_SPACE]);
                d
            }[..])
            .unwrap_or_else(|_| panic!("zeroed account"));
            a.request_slot = 100;
            a.closed_ts = PUBLISHED;
            let deadline = 100 + 10 + 4 * 150;
            // Published at the request's own second: not newer than the request.
            let stale = pyth_update(feed, 100_000_000, -8, PUBLISHED, 90);
            let at = |key: Pubkey, slot: u64| target_code(with_pyth(key, pyth::RECEIVER, stale.clone(), |rem| resolve_open_target(&m, &ext(), &a, rem, slot)));
            let pinned = pinned_feed_account(&feed);
            assert_eq!(at(pinned, deadline), Ok(OpenTarget::Refund), "pinned, past the deadline");
            assert_eq!(at(pinned, deadline - 1), Err(zk_err(ZkError::PriceNotNewer)), "pinned, before the deadline");
            assert_eq!(at(Pubkey::new_unique(), deadline), Err(zk_err(ZkError::PriceNotNewer)), "another account never proves it");
            assert_eq!(at(pyth::feed_account(1, &feed), deadline + 1_000), Err(zk_err(ZkError::PriceNotNewer)), "nor another shard");
            // The next update after the request fills from any account, before or after the deadline.
            let mut next = pyth_update(feed, 100_000_000, -8, PUBLISHED + 1, 90);
            next[101..109].copy_from_slice(&PUBLISHED.to_le_bytes());
            for (key, slot) in [(Pubkey::new_unique(), 110), (pinned, deadline + 5)] {
                let r = target_code(with_pyth(key, pyth::RECEIVER, next.clone(), |rem| resolve_open_target(&m, &ext(), &a, rem, slot)));
                assert_eq!(r, Ok(OpenTarget::Price(1u128 << 64, PUBLISHED + 1)));
            }
        }
    }

    #[test]
    fn request_time_is_the_later_of_p0_and_the_validator_time() {
        let mut a = ZkAccount::try_deserialize(&mut &{
            let mut d = ZkAccount::DISCRIMINATOR.to_vec();
            d.extend(vec![0u8; ZkAccount::INIT_SPACE]);
            d
        }[..])
        .unwrap_or_else(|_| panic!("zeroed account"));
        a.closed_ts = 100;
        assert_eq!(request_time(&a), 100, "legacy P0 = 0");
        a.close_mark_q64 = 120;
        assert_eq!(request_time(&a), 120);
        a.close_mark_q64 = 90;
        assert_eq!(request_time(&a), 100);
    }
    #[test]
    fn ring_grace_verdict_scans_every_mark_since_the_clock_started() {
        let mut e = ext();
        e.init_slot = 100;
        let mut a = ZkAccount::try_deserialize(&mut &{
            let mut d = ZkAccount::DISCRIMINATOR.to_vec();
            d.extend(vec![0u8; ZkAccount::INIT_SPACE]);
            d
        }[..])
        .unwrap();
        (a.lo, a.hi, a.range_expiry) = (90, 110, 1_000);
        a.out_of_range_since = 200;
        a.close_index = 500; // oor_since_src
        // An in-range mark before the clock started does not count; out-of-range marks after it keep it running.
        e.push_mark(150, 100);
        e.push_mark(200, 80);
        e.push_mark(250, 120);
        assert_eq!(ring_grace_verdict(&e, &a), RingVerdict::AllOut);
        // One mark inside the range during grace: back in range.
        e.push_mark(260, 95);
        assert_eq!(ring_grace_verdict(&e, &a), RingVerdict::InRange);
        // A clock started by expiry: every later mark counts as out.
        a.close_index = 1_001;
        assert_eq!(ring_grace_verdict(&e, &a), RingVerdict::AllOut);
        // A clock older than the ring: it cannot be checked.
        a.out_of_range_since = 99;
        assert_eq!(ring_grace_verdict(&e, &a), RingVerdict::NotCovered);
        // A wrapped ring whose oldest entry is newer than the clock's start: the same.
        a.out_of_range_since = 200;
        for i in 0..MARK_RING_LEN as u64 {
            e.push_mark(300 + i, 80);
        }
        assert_eq!(ring_grace_verdict(&e, &a), RingVerdict::NotCovered);
    }

    #[test]
    fn observe_range_records_the_source_time_only_when_the_clock_starts() {
        let mut a = ZkAccount::try_deserialize(&mut &{
            let mut d = ZkAccount::DISCRIMINATOR.to_vec();
            d.extend(vec![0u8; ZkAccount::INIT_SPACE]);
            d
        }[..])
        .unwrap();
        (a.lo, a.hi, a.range_expiry) = (90, 110, i64::MAX);
        a.observe_range(80, 10, 150, 10, 0, 777);
        assert_eq!((a.out_of_range_since, a.oor_since_src()), (10, 777));
        a.observe_range(80, 50, 150, 50, 0, 800);
        assert_eq!((a.out_of_range_since, a.oor_since_src()), (10, 777), "a running clock keeps its start");
        a.observe_range(80, 300, 150, 300, 0, 900);
        assert_eq!((a.out_of_range_since, a.oor_since_src()), (300, 900), "a gap restarts it");
        a.observe_range(100, 310, 150, 310, 0, 910);
        assert_eq!((a.out_of_range_since, a.oor_price_slot, a.close_index), (0, 0, 0));
    }

    #[test]
    fn an_expiry_started_clock_records_no_earlier_than_the_expiry() {
        let mut a = ZkAccount::try_deserialize(&mut &{
            let mut d = ZkAccount::DISCRIMINATOR.to_vec();
            d.extend(vec![0u8; ZkAccount::INIT_SPACE]);
            d
        }[..])
        .unwrap();
        (a.lo, a.hi, a.range_expiry) = (90, 110, 1_000);
        // In range but expired, observed with a price published 100 s before the expiry: the clock's source time is the expiry.
        a.observe_range(100, 10, 150, 10, 1_005, 900);
        assert_eq!((a.out_of_range_since, a.oor_since_src()), (10, 1_000));
        a.reset_grace_clock();
        // A price published after the expiry keeps its own time.
        a.observe_range(100, 20, 150, 20, 1_020, 1_010);
        assert_eq!(a.oor_since_src(), 1_010);
        a.reset_grace_clock();
        // Out of range and unexpired: unchanged rule.
        a.observe_range(80, 30, 150, 30, 990, 950);
        assert_eq!(a.oor_since_src(), 950);
    }

    fn zero_account() -> ZkAccount {
        let mut d = ZkAccount::DISCRIMINATOR.to_vec();
        d.extend(vec![0u8; ZkAccount::INIT_SPACE]);
        ZkAccount::try_deserialize(&mut &d[..]).unwrap()
    }

    fn upd4(price: i64, conf: u64, publish: i64, prev: i64) -> PythUpdate {
        PythUpdate { price, conf, exponent: -8, publish_time: publish, prev_publish_time: prev }
    }

    #[test]
    fn pyth_close_target_unusable_is_only_the_unusable_target() {
        // The target (prev <= t < publish) with a wide confidence, a zero price or a negative one.
        assert!(pyth_close_target_unusable(&upd4(100_000_000, 3_000_000, 11, 10), 10));
        assert!(pyth_close_target_unusable(&upd4(0, 1, 11, 10), 10));
        assert!(pyth_close_target_unusable(&upd4(-5, 1, 11, 9), 10));
        // A usable target is not.
        assert!(!pyth_close_target_unusable(&upd4(100_000_000, 100_000, 11, 10), 10));
        // An unusable update that is not the target (later, or not after the request) is not.
        assert!(!pyth_close_target_unusable(&upd4(0, 1, 31, 30), 10));
        assert!(!pyth_close_target_unusable(&upd4(0, 1, 10, 9), 10));
    }

    #[test]
    fn revert_close_restores_open_and_leaves_the_grace_clock() {
        let mut a = zero_account();
        (a.status, a.close_mark_q64, a.request_slot, a.closed_ts) = (Status::PendingClose, 77, 50, 1_000);
        (a.out_of_range_since, a.oor_price_slot, a.close_index) = (60, 61, 999);
        a.revert_close();
        assert_eq!((a.status, a.close_mark_q64), (Status::Open, 0));
        assert_eq!((a.out_of_range_since, a.oor_price_slot, a.close_index), (60, 61, 999), "the clock is untouched");
    }

    #[test]
    fn close_forfeit_relief_needs_a_close_pending_before_the_clock_started() {
        let mut a = zero_account();
        (a.status, a.request_slot, a.closed_ts, a.range_expiry, a.out_of_range_since) = (Status::PendingClose, 50, 1_000, 2_000, 60);
        assert!(a.close_forfeit_relief());
        a.out_of_range_since = 40; // the clock started before the request
        assert!(!a.close_forfeit_relief());
        a.out_of_range_since = 60;
        a.closed_ts = 3_000; // requested after the range expired
        assert!(!a.close_forfeit_relief());
        a.closed_ts = 1_000;
        a.status = Status::Open;
        assert!(!a.close_forfeit_relief());
    }

    #[test]
    fn the_late_close_flag_is_not_part_of_the_request_time() {
        let mut a = zero_account();
        (a.close_mark_q64, a.closed_ts) = (1_000, 900);
        assert_eq!((request_time(&a), a.close_requested_by_program()), (1_000, false));
        a.close_mark_q64 |= LATE_CLOSE_FLAG;
        assert_eq!((request_time(&a), a.close_requested_by_program()), (1_000, true));
        a.revert_close();
        assert!(!a.close_requested_by_program());
    }
}
