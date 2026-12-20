//! Ringside ZK perps: private perpetual positions, proven with Groth16 and verified on chain.
//! This module set is the skeleton: the market, funding, LP capital and proof verification.

use anchor_lang::prelude::*;
use anchor_spl::token::{self, CloseAccount as CloseTokenAccount, Mint, Token, TokenAccount, Transfer};

pub mod inputs;
pub mod keyring;
pub mod session;
pub mod state;
pub mod verify;
pub mod vk;
#[cfg(any(test, feature = "test-hooks"))]
pub mod testing;

pub use keyring::*;
pub use session::*;
pub use state::*;
pub use verify::{verify, ZkProof};

declare_id!("ELWP3hF8aae8fkdDrA8bzG22U6bK27WoAfYa2orEV2pF");

#[program]
pub mod ringside_zk_perps {
    use super::*;

    pub fn init_market(ctx: Context<InitMarket>, id: u32, params: MarketParams) -> Result<()> {
        validate_params(&params)?;
        let m = &mut ctx.accounts.market;
        let now = Clock::get()?.unix_timestamp;
        m.id = id;
        m.authority = ctx.accounts.authority.key();
        m.usdc_mint = ctx.accounts.usdc_mint.key();
        m.mark_q64 = 0;
        m.mark_slot = 0;
        m.funding_index = 0;
        m.last_funding_ts = now;
        m.lp_capital = 0;
        m.insurance = 0;
        m.open_accounts = 0;
        m.liable_accounts = 0;
        m.liable_payout_total = 0;
        m.liable_tier_total = 0;
        m.params_version = 1;
        m.public_lp = false;
        m.bump = ctx.bumps.market;
        m.apply(&params);
        Ok(())
    }

    /// Sets the stored mark of an Authority-priced market. Devnet builds only.
    pub fn set_mark(ctx: Context<AuthorityOnly>, mark_q64: u128) -> Result<()> {
        #[cfg(not(feature = "devnet"))]
        {
            let _ = (&ctx, mark_q64);
            return err!(ZkError::DevnetOnly);
        }
        #[cfg(feature = "devnet")]
        {
            let m = &mut ctx.accounts.market;
            require!(m.price_source == PriceSource::Authority, ZkError::NotAuthorityPriced);
            require!(mark_q64 >= 1 && mark_q64 < (1u128 << PRICE_BITS), ZkError::BadMark);
            m.mark_q64 = mark_q64;
            m.mark_slot = Clock::get()?.slot;
            Ok(())
        }
    }

    /// Replaces the parameters and bumps `params_version`, which invalidates every outstanding open request.
    /// Live positions keep the risk and exit terms they opened under; new terms apply to new positions only.
    pub fn set_params(ctx: Context<AuthorityOnly>, params: MarketParams) -> Result<()> {
        validate_params(&params)?;
        let m = &mut ctx.accounts.market;
        require!(params.price_source == m.price_source, ZkError::PriceSourceImmutable);
        // Open positions proved their funding headroom (Fmax) under the current maximum rate.
        require!(m.open_accounts == 0 || params.max_rate_per_hour <= m.max_rate_per_hour, ZkError::RateRaiseWithOpenPositions);
        // Time so far accrues at the old rate; the new rate only applies from now.
        accrue_funding(m, Clock::get()?.unix_timestamp)?;
        m.apply(&params);
        m.params_version = m.params_version.checked_add(1).ok_or(ZkError::Overflow)?;
        // New tiers or payout multiple must stay covered by LP capital.
        require!((m.lp_capital as u128) >= reserve(m), ZkError::BelowReserve);
        Ok(())
    }

    /// Permissionless: `funding_index += rate_per_hour * dt / 3600` (rate capped at the maximum).
    /// The index never decreases. Sub-unit remainders are kept by not moving the clock for a zero step.
    pub fn crank_funding(ctx: Context<CrankFunding>) -> Result<()> {
        accrue_funding(&mut ctx.accounts.market, Clock::get()?.unix_timestamp)
    }

    pub fn lp_deposit(ctx: Context<LpDeposit>, amount: u64) -> Result<()> {
        require!(amount > 0, ZkError::ZeroAmount);
        let m = &mut ctx.accounts.market;
        if !m.public_lp {
            require_keys_eq!(ctx.accounts.depositor.key(), m.authority, ZkError::Unauthorized);
        }
        m.lp_capital = m.lp_capital.checked_add(amount).ok_or(ZkError::Overflow)?;
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.depositor_usdc.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.depositor.to_account_info(),
                },
            ),
            amount,
        )
    }

    /// Authority only while `public_lp == false`. Leaves `lp_capital >= reserve`.
    pub fn lp_withdraw(ctx: Context<LpWithdraw>, amount: u64) -> Result<()> {
        require!(amount > 0, ZkError::ZeroAmount);
        let m = &mut ctx.accounts.market;
        require_keys_eq!(ctx.accounts.authority.key(), m.authority, ZkError::Unauthorized);
        m.lp_capital = m.lp_capital.checked_sub(amount).ok_or(ZkError::BelowReserve)?;
        require!((m.lp_capital as u128) >= reserve(m), ZkError::BelowReserve);
        // The published OI bound must keep holding for the capital that stays.
        require!(
            m.liable_tier_total * (m.max_lev as u128) * 10_000 <= (m.lp_capital as u128) * (m.oi_insurance_mult_bps as u128),
            ZkError::OiCapReached
        );
        let id = m.id.to_le_bytes();
        let seeds: &[&[u8]] = &[ZK_MARKET_SEED, &id, &[m.bump]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.vault.to_account_info(),
                    to: ctx.accounts.destination.to_account_info(),
                    authority: ctx.accounts.market.to_account_info(),
                },
                &[seeds],
            ),
            amount,
        )
    }

    /// The owner escrows `tiers[tier_index]` and submits an open proof. Nothing is opened yet: a keeper
    /// fills it after `fill_delay_slots`, at the then-current mark, only if that mark is still inside the
    /// proven band and range (otherwise `fill_open` refunds).
    #[allow(clippy::too_many_arguments)]
    pub fn request_open(
        ctx: Context<RequestOpen>,
        account_id: u64,
        commitment: [u8; 32],
        tier_index: u8,
        band_lo: u128,
        band_hi: u128,
        lo: u128,
        hi: u128,
        proof: ZkProof,
        memo: [u8; 64],
    ) -> Result<()> {
        let owner = ctx.accounts.owner.key();
        let bump = ctx.bumps.account;
        let terms = OpenTerms { account_id, commitment, tier_index, band_lo, band_hi, lo, hi, memo };
        let tier = do_request_open(&mut ctx.accounts.market, &mut ctx.accounts.account, owner, bump, ctx.remaining_accounts, &terms, &proof)?;

        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.owner_usdc.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.owner.to_account_info(),
                },
            ),
            tier,
        )
    }

    /// Permissionless, inside the fill window `[request + fill_delay, request + fill_delay + open_window]`.
    /// Opens at the current mark if it is inside the proven band and range and the parameters are
    /// unchanged; otherwise refunds the full escrow and marks `Done`. After the window (with a usable
    /// price) the position is not opened: the collateral is refunded and the open fee goes to insurance,
    /// so a request is not a free option on the entry time. A stale or not-newer price keeps returning
    /// the full tier once the stale deadline passes.
    pub fn fill_open(ctx: Context<FillOpen>) -> Result<()> {
        let clock = Clock::get()?;
        let m = &mut ctx.accounts.market;
        let a = &mut ctx.accounts.account;
        require!(a.status == Status::PendingOpen, ZkError::WrongStatus);
        let earliest = a.request_slot.saturating_add(m.fill_delay_slots);
        require!(clock.slot >= earliest, ZkError::FillTooEarly);
        accrue_funding(m, clock.unix_timestamp)?;
        let window_end = earliest.saturating_add(m.open_window_slots);
        // A price that is stale, or was observed no later than the request (the fill price must be unknown
        // when the owner asks), errors so the keeper retries, until the stale deadline; after it the escrow is
        // refunded in full so the owner is never stuck behind a dead or frozen price source.
        let deadline = earliest.saturating_add(m.max_mark_age_slots.saturating_mul(4));
        let mark = match current_mark(m, ctx.remaining_accounts, clock.slot, clock.unix_timestamp) {
            Ok(mk) if mk.newer_than(a.request_slot, a.closed_ts) => Some(mk.q64),
            Ok(_) => {
                require!(clock.slot >= deadline, ZkError::PriceNotNewer);
                None
            }
            Err(Error::AnchorError(e)) if e.error_code_number == ERROR_CODE_OFFSET + ZkError::StaleMark as u32 => {
                require!(clock.slot >= deadline, ZkError::StaleMark);
                None
            }
            Err(e) => return Err(e),
        };
        let expired = mark.is_some() && clock.slot > window_end;
        let provable = !expired
            && mark.is_some_and(|mark| {
                a.params_version == m.params_version && a.band_lo <= mark && mark <= a.band_hi && a.lo <= mark && mark <= a.hi
            });
        if provable {
            let mark = mark.unwrap_or_default();
            a.entry_q64 = mark;
            a.max_payout_mult = m.max_payout_mult;
            a.close_fee = m.close_fee;
            a.forfeit_penalty_bps = m.forfeit_penalty_bps;
            a.claim_window_secs = m.claim_window_secs;
            a.settle_window_secs = m.settle_window_secs;
            a.grace_slots = m.grace_slots;
            // Risk terms the position proves its health under for the rest of its life (params_version is equal here).
            a.maint_bps = m.maint_bps;
            a.range_widths_bps = m.range_widths_bps;
            a.range_lifetime_secs = m.range_lifetime_secs;
            a.refresh_slack_secs = m.refresh_slack_secs;
            a.funding_snapshot = m.funding_index;
            a.range_expiry = clock.unix_timestamp.checked_add(m.range_lifetime_secs).ok_or(ZkError::Overflow)?;
            a.out_of_range_since = 0;
            a.oor_price_slot = 0;
            a.status = Status::Open;
            // The open fee is earned only now; a refund never touches insurance (except after the window).
            m.insurance = m.insurance.checked_add(a.open_fee_paid).ok_or(ZkError::Overflow)?;
            m.open_accounts = m.open_accounts.checked_add(1).ok_or(ZkError::Overflow)?;
            emit_private_ok(m.key(), m);
            return Ok(());
        }
        // Refund what was paid; after the window the open fee is forfeited to insurance.
        let refund = if expired {
            m.insurance = m.insurance.checked_add(a.open_fee_paid).ok_or(ZkError::Overflow)?;
            a.collateral
        } else {
            a.collateral.checked_add(a.open_fee_paid).ok_or(ZkError::Overflow)?
        };
        a.status = Status::Done;
        m.release(a.max_liability(), a.tier())?;
        let id = m.id.to_le_bytes();
        let seeds: &[&[u8]] = &[ZK_MARKET_SEED, &id, &[m.bump]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.vault.to_account_info(),
                    to: ctx.accounts.owner_usdc.to_account_info(),
                    authority: ctx.accounts.market.to_account_info(),
                },
                &[seeds],
            ),
            refund,
        )
    }

    /// Owner only. Proves the position stays healthy over a new range around the current mark, then
    /// moves the range and resets the expiry. The proof binds `seq`, which is then incremented, so a
    /// refresh proof cannot be replayed. It is made under the position's own snapshotted terms (maintenance
    /// margin, range grid, lifetime, `params_version`), so a later `set_params` does not affect it.
    ///
    /// `i_proof` is the funding index the proof was made for (public input `Inow`). It may lag the on-chain
    /// index by at most `slack = max_rate_per_hour * refresh_slack_secs / 3600`, and the proof's `Fmax` is
    /// the position's headroom plus that slack, so the funding that accrues between proving and landing
    /// (including other people's cranks) is budgeted and cannot spoil the proof.
    pub fn refresh(ctx: Context<Refresh>, lo: u128, hi: u128, i_proof: u128, proof: ZkProof) -> Result<()> {
        let key = ctx.accounts.account.key();
        do_refresh(&mut ctx.accounts.market, &mut ctx.accounts.account, key, ctx.remaining_accounts, lo, hi, i_proof, &proof)
    }

    /// Owner only: lets `refresher` move this position's range with `refresh_delegated`, for example a
    /// keeper that refreshes while the owner is offline. One delegate per position; call again to replace it
    /// after `clear_refresher`. The delegate gets no other power over the position.
    pub fn set_refresher(ctx: Context<SetRefresher>, refresher: Pubkey) -> Result<()> {
        let a = &ctx.accounts.account;
        require!(refresher != a.owner, ZkError::RefresherIsOwner);
        require!(matches!(a.status, Status::PendingOpen | Status::Open), ZkError::WrongStatus);
        let r = &mut ctx.accounts.refresher_entry;
        r.account = a.key();
        r.owner = a.owner;
        r.refresher = refresher;
        r.commitment = a.commitment;
        r.bump = ctx.bumps.refresher_entry;
        Ok(())
    }

    /// Owner only: removes the delegate and returns the rent. Works after the position is closed too.
    pub fn clear_refresher(_ctx: Context<ClearRefresher>) -> Result<()> {
        Ok(())
    }

    /// The position's refresh delegate only: the same as `refresh`. The proof still binds the position's
    /// owner, account, `seq` and terms, so it is exactly the proof the owner would have sent.
    pub fn refresh_delegated(ctx: Context<RefreshDelegated>, lo: u128, hi: u128, i_proof: u128, proof: ZkProof) -> Result<()> {
        require!(ctx.accounts.refresher_entry.commitment == ctx.accounts.account.commitment, ZkError::RefresherStale);
        let key = ctx.accounts.account.key();
        do_refresh(&mut ctx.accounts.market, &mut ctx.accounts.account, key, ctx.remaining_accounts, lo, hi, i_proof, &proof)
    }

    /// Owner only: asks to close. A keeper fills it after the fill delay at the then-current mark.
    pub fn request_close(ctx: Context<RequestClose>) -> Result<()> {
        do_request_close(&mut ctx.accounts.account)
    }

    /// Permissionless, after the fill delay: records the close mark and the (freshly accrued) funding
    /// index. The position stops counting toward open interest; its tier stays escrowed until `settle`.
    pub fn fill_close(ctx: Context<FillClose>) -> Result<()> {
        let clock = Clock::get()?;
        let m = &mut ctx.accounts.market;
        let a = &mut ctx.accounts.account;
        require!(a.status == Status::PendingClose, ZkError::WrongStatus);
        require!(clock.slot >= a.request_slot.saturating_add(m.fill_delay_slots), ZkError::FillTooEarly);
        let mk = current_mark(m, ctx.remaining_accounts, clock.slot, clock.unix_timestamp)?;
        // The close mark must be unknown at request time, like the open fill price.
        require!(mk.newer_than(a.request_slot, a.closed_ts), ZkError::PriceNotNewer);
        let mark = mk.q64;
        accrue_funding(m, clock.unix_timestamp)?;
        a.close_mark_q64 = mark;
        a.close_index = m.funding_index;
        a.closed_ts = clock.unix_timestamp;
        a.status = Status::Closed;
        m.open_accounts = m.open_accounts.checked_sub(1).ok_or(ZkError::Overflow)?;
        emit_private_ok(m.key(), m);
        Ok(())
    }

    /// Permissionless. Starts the grace clock when an open (or closing) position is out of range (mark below `lo` or
    /// above `hi`, or the range has expired) and resets it when it is back in range and unexpired.
    /// Marking an already-started clock changes nothing.
    pub fn mark_out_of_range(ctx: Context<MarkOutOfRange>) -> Result<()> {
        let clock = Clock::get()?;
        let a = &mut ctx.accounts.account;
        // PendingClose counts too: asking to close does not stop the liquidation clock.
        require!(a.status == Status::Open || a.status == Status::PendingClose, ZkError::WrongStatus);
        let m = &ctx.accounts.market;
        let Mark { q64: mark, slot: price_slot, .. } = current_mark(m, ctx.remaining_accounts, clock.slot, clock.unix_timestamp)?;
        if a.out_of_range(mark, clock.unix_timestamp) {
            // 0 means "in range", so never store slot 0. A gap in observation (the position may have been
            // back in range unseen) restarts the clock instead of continuing it.
            let gap = price_slot.saturating_sub(a.oor_price_slot) > m.max_mark_age_slots;
            if a.out_of_range_since == 0 || gap {
                a.out_of_range_since = clock.slot.max(1);
            }
            a.oor_price_slot = price_slot;
        } else {
            a.out_of_range_since = 0;
            a.oor_price_slot = 0;
        }
        Ok(())
    }

    /// Permissionless forced close of an open or closing (`PendingClose`) position that stayed out of range (or expired) for `grace_slots`.
    /// Same bookkeeping as `fill_close` at the current mark; the owner keeps the right to claim (with the
    /// penalty) until the claim window ends. The keeper is paid `keeper_reward` (or what insurance holds).
    pub fn forfeit(ctx: Context<Forfeit>) -> Result<()> {
        let clock = Clock::get()?;
        let m = &mut ctx.accounts.market;
        let a = &mut ctx.accounts.account;
        // A pending close is not an escape from liquidation: it is forfeited the same way (it is counted in
        // `open_accounts` until `fill_close` or this forfeit, so the decrement below matches either way).
        require!(a.status == Status::Open || a.status == Status::PendingClose, ZkError::WrongStatus);
        let Mark { q64: mark, slot: price_slot, .. } = current_mark(m, ctx.remaining_accounts, clock.slot, clock.unix_timestamp)?;
        accrue_funding(m, clock.unix_timestamp)?;
        require!(a.out_of_range_since != 0 && a.out_of_range(mark, clock.unix_timestamp), ZkError::NotOutOfRange);
        require!(clock.slot.saturating_sub(a.out_of_range_since) >= a.grace_slots, ZkError::GraceNotElapsed);
        // The grace period must have been observed continuously. If the last out-of-range observation is
        // older than the freshness bound, the position may have been back in range unseen: restart the
        // clock instead of forfeiting. (Returns Ok: an error would revert the reset.)
        if price_slot.saturating_sub(a.oor_price_slot) > m.max_mark_age_slots {
            a.out_of_range_since = 0;
            a.oor_price_slot = 0;
            return Ok(());
        }
        a.close_mark_q64 = mark;
        a.close_index = m.funding_index;
        a.closed_ts = clock.unix_timestamp;
        a.status = Status::Forfeited;
        m.open_accounts = m.open_accounts.checked_sub(1).ok_or(ZkError::Overflow)?;
        emit_private_ok(m.key(), m);
        let reward = m.keeper_reward.min(m.insurance);
        m.insurance -= reward;
        if reward == 0 {
            return Ok(());
        }
        let id = m.id.to_le_bytes();
        let seeds: &[&[u8]] = &[ZK_MARKET_SEED, &id, &[m.bump]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.vault.to_account_info(),
                    to: ctx.accounts.keeper_usdc.to_account_info(),
                    authority: ctx.accounts.market.to_account_info(),
                },
                &[seeds],
            ),
            reward,
        )
    }

    /// Permissionless, once the owner's window is over: the claim window of a forfeited position, or the
    /// settle window of a closed one nobody settled (a losing proof pays nothing, so it may never come).
    /// The unclaimed collateral goes to LP capital, the liability is released and the account is done
    /// (a second sweep fails on the status).
    pub fn sweep_unclaimed(ctx: Context<SweepUnclaimed>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let m = &mut ctx.accounts.market;
        let a = &mut ctx.accounts.account;
        let window = match a.status {
            Status::Forfeited => a.claim_window_secs,
            Status::Closed => a.settle_window_secs,
            _ => return err!(ZkError::WrongStatus),
        };
        require!(now > a.closed_ts.saturating_add(window), ZkError::ClaimWindowOpen);
        m.lp_capital = m.lp_capital.checked_add(a.collateral).ok_or(ZkError::Overflow)?;
        m.release(a.max_liability(), a.tier())?;
        a.status = Status::Done;
        Ok(())
    }

    /// Owner only. `p` is the proven payout before the close fee; the proof binds it together with the
    /// commitment, entry, close mark, funding snapshot and close index, the account, owner, destination
    /// wallet, `seq` and `params_version`. Pays `p - close_fee` (never below 0) to `dest`.
    pub fn settle(ctx: Context<Settle>, p: u64, proof: ZkProof) -> Result<()> {
        let owner = ctx.accounts.owner.key();
        let dest = ctx.accounts.dest.key();
        let payout = do_settle(&mut ctx.accounts.market, &mut ctx.accounts.account, owner, dest, p, &proof)?;
        let m = &ctx.accounts.market;
        if payout == 0 {
            return Ok(());
        }
        let id = m.id.to_le_bytes();
        let seeds: &[&[u8]] = &[ZK_MARKET_SEED, &id, &[m.bump]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.vault.to_account_info(),
                    to: ctx.accounts.dest.to_account_info(),
                    authority: ctx.accounts.market.to_account_info(),
                },
                &[seeds],
            ),
            payout,
        )
    }

    /// Owner only: closes a `Done` account and returns its rent to the owner (the `account_id` can be reused).
    pub fn close_account(_ctx: Context<CloseAccount>) -> Result<()> {
        Ok(())
    }

    /// Owner only: creates the owner's keyring (`["zkkeyring", owner]`) with its salt, sealed secrets and 1 to
    /// 6 envelopes. The owner pays the rent for the full six. See `keyring.rs` for what the bytes hold.
    pub fn init_keyring(ctx: Context<InitKeyring>, salt: [u8; 32], secrets: [u8; 106], envelopes: Vec<[u8; 105]>) -> Result<()> {
        check_salt(&salt)?;
        check_envelope_set(&envelopes)?;
        let k = &mut ctx.accounts.keyring;
        k.owner = ctx.accounts.owner.key();
        k.version = 0;
        k.salt = salt;
        k.secrets = secrets;
        k.envelopes = envelopes;
        k.bump = ctx.bumps.keyring;
        Ok(())
    }

    /// Owner only: replaces the envelope with the same kind and id, or adds one (six at most).
    pub fn put_keyring_envelope(ctx: Context<KeyringOwner>, envelope: [u8; 105]) -> Result<()> {
        let k = &mut ctx.accounts.keyring;
        keyring::put_envelope(&mut k.envelopes, envelope)?;
        bump_version(k)
    }

    /// Owner only: removes the envelope with this kind and id. The last envelope cannot be removed.
    pub fn remove_keyring_envelope(ctx: Context<KeyringOwner>, kind: u8, id: [u8; 32]) -> Result<()> {
        let k = &mut ctx.accounts.keyring;
        keyring::remove_envelope(&mut k.envelopes, kind, id)?;
        bump_version(k)
    }

    /// Owner only: replaces the sealed secrets (a new root secret, or dropping the previous one), under the
    /// same keyring key. `expected_version` must be the version the client read.
    pub fn set_keyring_secrets(ctx: Context<KeyringOwner>, expected_version: u64, secrets: [u8; 106]) -> Result<()> {
        let k = &mut ctx.accounts.keyring;
        require!(k.version == expected_version, ZkError::KeyringStale);
        k.secrets = secrets;
        bump_version(k)
    }

    /// Owner only: replaces the salt, the sealed secrets and every envelope at once, for a new keyring key
    /// (after a device is lost or exposed). `expected_version` must be the version the client read.
    pub fn rekey_keyring(
        ctx: Context<KeyringOwner>,
        expected_version: u64,
        salt: [u8; 32],
        secrets: [u8; 106],
        envelopes: Vec<[u8; 105]>,
    ) -> Result<()> {
        check_salt(&salt)?;
        check_envelope_set(&envelopes)?;
        let k = &mut ctx.accounts.keyring;
        require!(k.version == expected_version, ZkError::KeyringStale);
        k.salt = salt;
        k.secrets = secrets;
        k.envelopes = envelopes;
        bump_version(k)
    }

    /// Owner only: deletes the keyring and returns its rent. Whatever it sealed can no longer be opened from
    /// chain, so the page should only offer this once no position needs it.
    pub fn close_keyring(_ctx: Context<CloseKeyring>) -> Result<()> {
        Ok(())
    }

    /// Owner only: creates a session for `session_key` (see `session.rs`) and moves `float` from `owner_usdc`
    /// into the session's float account. The session works until `expiry_slot` (at most about 7 days ahead).
    #[allow(clippy::too_many_arguments)]
    pub fn create_session(
        ctx: Context<CreateSession>,
        session_key: Pubkey,
        markets: Vec<Pubkey>,
        max_tier_index: u8,
        max_opens: u16,
        expiry_slot: u64,
        float: u64,
        manage_all: bool,
    ) -> Result<()> {
        let slot = Clock::get()?.slot;
        let owner = ctx.accounts.owner.key();
        check_session_terms(&owner, &session_key, &markets, max_opens, expiry_slot, float, slot)?;
        let s = &mut ctx.accounts.session;
        s.owner = owner;
        s.session_key = session_key;
        s.mint = ctx.accounts.mint.key();
        s.markets = markets;
        s.max_tier_index = max_tier_index;
        s.max_opens = max_opens;
        s.opens = 0;
        s.expiry_slot = expiry_slot;
        s.bump = ctx.bumps.session;
        s.float_bump = ctx.bumps.float_account;
        s.manage_all = manage_all;
        s.created_slot = slot;
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.owner_usdc.to_account_info(),
                    to: ctx.accounts.float_account.to_account_info(),
                    authority: ctx.accounts.owner.to_account_info(),
                },
            ),
            float,
        )
    }

    /// The owner or the session key, at any time (expired or not): returns what is left of the float to
    /// `owner_usdc`, and the rent of the float account and the session to the owner. Positions the session
    /// opened stay the owner's.
    pub fn revoke_session(ctx: Context<RevokeSession>, session_created_slot: u64) -> Result<()> {
        let s = &ctx.accounts.session;
        let signer = ctx.accounts.signer.key();
        require!(signer == s.owner || signer == s.session_key, ZkError::Unauthorized);
        s.check_created(session_created_slot)?;
        // A re-created session is always in a strictly later slot, so `created_slot` tells grants apart.
        require!(Clock::get()?.slot > s.created_slot, ZkError::SessionTooNew);
        let bump = [s.bump];
        let seeds: &[&[u8]] = &[ZK_SESSION_SEED, s.owner.as_ref(), s.session_key.as_ref(), &bump];
        let left = ctx.accounts.float_account.amount;
        if left > 0 {
            token::transfer(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.to_account_info(),
                    Transfer {
                        from: ctx.accounts.float_account.to_account_info(),
                        to: ctx.accounts.owner_usdc.to_account_info(),
                        authority: ctx.accounts.session.to_account_info(),
                    },
                    &[seeds],
                ),
                left,
            )?;
        }
        token::close_account(CpiContext::new_with_signer(
            ctx.accounts.token_program.to_account_info(),
            CloseTokenAccount {
                account: ctx.accounts.float_account.to_account_info(),
                destination: ctx.accounts.owner.to_account_info(),
                authority: ctx.accounts.session.to_account_info(),
            },
            &[seeds],
        ))
    }

    /// The session key only: `request_open` for the session's owner, inside the session's terms, paid from
    /// the float. The proof binds the owner exactly as if the owner had sent it.
    #[allow(clippy::too_many_arguments)]
    pub fn request_open_session(
        ctx: Context<RequestOpenSession>,
        account_id: u64,
        commitment: [u8; 32],
        tier_index: u8,
        band_lo: u128,
        band_hi: u128,
        lo: u128,
        hi: u128,
        proof: ZkProof,
        memo: [u8; 64],
        session_created_slot: u64,
    ) -> Result<()> {
        let slot = Clock::get()?.slot;
        let market_key = ctx.accounts.market.key();
        ctx.accounts.session.check_created(session_created_slot)?;
        require!(ctx.accounts.market.usdc_mint == ctx.accounts.session.mint, ZkError::SessionWrongMint);
        // The float must cover the tier; checked before the (costly) proof so a drained session fails cheaply.
        let tier = *ctx.accounts.market.tiers.get(tier_index as usize).ok_or(ZkError::BadTier)?;
        require!(ctx.accounts.float_account.amount >= tier, ZkError::SessionFloatTooLow);
        let s = &mut ctx.accounts.session;
        s.take_open(&market_key, tier_index, slot)?;
        let owner = s.owner;
        let session_key = s.session_key;
        let session_bump = s.bump;
        let bump = ctx.bumps.account;
        let terms = OpenTerms { account_id, commitment, tier_index, band_lo, band_hi, lo, hi, memo };
        let paid = do_request_open(&mut ctx.accounts.market, &mut ctx.accounts.account, owner, bump, ctx.remaining_accounts, &terms, &proof)?;
        require!(paid == tier, ZkError::BadTier);
        {
            // Record the opener in the tail (the account was created with room for it, zero-filled).
            let ai = ctx.accounts.account.to_account_info();
            let mut data = ai.try_borrow_mut_data()?;
            let at = OPENER_TAIL_AT;
            data[at..at + 32].copy_from_slice(ctx.accounts.session.key().as_ref());
            data[at + 32..at + OPENER_TAIL_LEN].copy_from_slice(&ctx.accounts.session.created_slot.to_le_bytes());
        }
        let sb = [session_bump];
        let seeds: &[&[u8]] = &[ZK_SESSION_SEED, owner.as_ref(), session_key.as_ref(), &sb];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.float_account.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.session.to_account_info(),
                },
                &[seeds],
            ),
            tier,
        )
    }

    /// The session key only, while the session lasts: `refresh` for a position of the owner's that the session may manage.
    pub fn refresh_session(
        ctx: Context<SessionPosition>,
        lo: u128,
        hi: u128,
        i_proof: u128,
        proof: ZkProof,
        session_created_slot: u64,
    ) -> Result<()> {
        check_session_action(&ctx.accounts.session, &ctx.accounts.account, session_created_slot)?;
        let key = ctx.accounts.account.key();
        do_refresh(&mut ctx.accounts.market, &mut ctx.accounts.account, key, ctx.remaining_accounts, lo, hi, i_proof, &proof)
    }

    /// The session key only, while the session lasts: `request_close` for a position of the owner's that the session may manage.
    pub fn request_close_session(ctx: Context<SessionPosition>, session_created_slot: u64) -> Result<()> {
        check_session_action(&ctx.accounts.session, &ctx.accounts.account, session_created_slot)?;
        do_request_close(&mut ctx.accounts.account)
    }

    /// The session key only, while the session lasts: `settle` for a position of the owner's that the session may manage. `dest` must
    /// be the owner's associated token account for the market's mint, and the proof binds the owner and `dest` as for `settle`.
    pub fn settle_session(ctx: Context<SettleSession>, p: u64, proof: ZkProof, session_created_slot: u64) -> Result<()> {
        check_session_action(&ctx.accounts.session, &ctx.accounts.account, session_created_slot)?;
        // F-Z3: the cap comes before the proof, so a payout above it is refused whatever the proof says.
        let a = &ctx.accounts.account;
        require!(payout_within_cap(p, a.collateral, a.max_payout_mult), ZkError::PayoutAboveCap);
        let owner = ctx.accounts.session.owner;
        let dest = ctx.accounts.dest.key();
        let payout = do_settle(&mut ctx.accounts.market, &mut ctx.accounts.account, owner, dest, p, &proof)?;
        if payout == 0 {
            return Ok(());
        }
        let m = &ctx.accounts.market;
        let id = m.id.to_le_bytes();
        let seeds: &[&[u8]] = &[ZK_MARKET_SEED, &id, &[m.bump]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.vault.to_account_info(),
                    to: ctx.accounts.dest.to_account_info(),
                    authority: ctx.accounts.market.to_account_info(),
                },
                &[seeds],
            ),
            payout,
        )
    }

    /// TEST ONLY (feature `test-hooks`): verifies a proof against caller-supplied public inputs.
    /// `kind`: 0 open (16 inputs), 1 refresh (15), 2 settle (16). Not part of any deployed build.
    #[cfg(feature = "test-hooks")]
    pub fn check_proof(_ctx: Context<CheckProof>, kind: u8, proof: ZkProof, inputs: Vec<[u8; 32]>) -> Result<()> {
        fn arr<const N: usize>(v: &[[u8; 32]]) -> Result<[[u8; 32]; N]> {
            v.try_into().map_err(|_| error!(ZkError::BadProof))
        }
        match kind {
            0 => verify(&vk::OPEN_VK, &proof, &arr::<16>(&inputs)?),
            1 => verify(&vk::REFRESH_VK, &proof, &arr::<15>(&inputs)?),
            2 => verify(&vk::SETTLE_VK, &proof, &arr::<16>(&inputs)?),
            _ => err!(ZkError::BadProof),
        }
    }
}

#[derive(Accounts)]
#[instruction(id: u32)]
pub struct InitMarket<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    /// The program's upgrade authority. It co-signs every new market, so nobody else can take a market id
    /// (the market address depends on the id alone). It may be the same key as `authority`.
    pub admin: Signer<'info>,
    /// This program's ProgramData account, which the upgradeable loader keeps at the PDA of the program id
    /// and which names the upgrade authority. If it names anyone but `admin`, the whole instruction fails and no market is created.
    #[account(
        seeds = [crate::ID.as_ref()], bump, seeds::program = anchor_lang::solana_program::bpf_loader_upgradeable::ID,
        constraint = program_data.upgrade_authority_address == Some(admin.key()) @ ZkError::NotUpgradeAuthority
    )]
    pub program_data: Account<'info, ProgramData>,
    #[account(init, payer = authority, space = 8 + ZkMarket::INIT_SPACE, seeds = [ZK_MARKET_SEED, &id.to_le_bytes()], bump)]
    pub market: Account<'info, ZkMarket>,
    pub usdc_mint: Account<'info, Mint>,
    #[account(
        init, payer = authority, seeds = [ZK_VAULT_SEED, market.key().as_ref()], bump,
        token::mint = usdc_mint, token::authority = market
    )]
    pub vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AuthorityOnly<'info> {
    pub authority: Signer<'info>,
    #[account(mut, seeds = [ZK_MARKET_SEED, &market.id.to_le_bytes()], bump = market.bump, has_one = authority @ ZkError::Unauthorized)]
    pub market: Account<'info, ZkMarket>,
}

#[derive(Accounts)]
pub struct CrankFunding<'info> {
    #[account(mut, seeds = [ZK_MARKET_SEED, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Account<'info, ZkMarket>,
}

#[derive(Accounts)]
pub struct LpDeposit<'info> {
    pub depositor: Signer<'info>,
    #[account(mut, seeds = [ZK_MARKET_SEED, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Account<'info, ZkMarket>,
    #[account(mut, seeds = [ZK_VAULT_SEED, market.key().as_ref()], bump)]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut, token::mint = market.usdc_mint, token::authority = depositor)]
    pub depositor_usdc: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct LpWithdraw<'info> {
    pub authority: Signer<'info>,
    #[account(mut, seeds = [ZK_MARKET_SEED, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Account<'info, ZkMarket>,
    #[account(mut, seeds = [ZK_VAULT_SEED, market.key().as_ref()], bump)]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut, token::mint = market.usdc_mint)]
    pub destination: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
#[instruction(account_id: u64)]
pub struct RequestOpen<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut, seeds = [ZK_MARKET_SEED, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, ZkMarket>>,
    #[account(
        init, payer = owner, space = 8 + ZkAccount::INIT_SPACE,
        seeds = [ZK_ACCOUNT_SEED, market.key().as_ref(), owner.key().as_ref(), &account_id.to_le_bytes()], bump
    )]
    pub account: Box<Account<'info, ZkAccount>>,
    #[account(mut, seeds = [ZK_VAULT_SEED, market.key().as_ref()], bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = market.usdc_mint, token::authority = owner)]
    pub owner_usdc: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct FillOpen<'info> {
    #[account(mut, seeds = [ZK_MARKET_SEED, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, ZkMarket>>,
    #[account(
        mut, has_one = market,
        seeds = [ZK_ACCOUNT_SEED, market.key().as_ref(), account.owner.as_ref(), &account.account_id.to_le_bytes()], bump = account.bump
    )]
    pub account: Box<Account<'info, ZkAccount>>,
    #[account(mut, seeds = [ZK_VAULT_SEED, market.key().as_ref()], bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = market.usdc_mint, token::authority = account.owner)]
    pub owner_usdc: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct Refresh<'info> {
    pub owner: Signer<'info>,
    #[account(mut, seeds = [ZK_MARKET_SEED, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, ZkMarket>>,
    #[account(
        mut, has_one = market, has_one = owner,
        seeds = [ZK_ACCOUNT_SEED, market.key().as_ref(), account.owner.as_ref(), &account.account_id.to_le_bytes()], bump = account.bump
    )]
    pub account: Box<Account<'info, ZkAccount>>,
}

#[derive(Accounts)]
pub struct SetRefresher<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        has_one = owner,
        seeds = [ZK_ACCOUNT_SEED, account.market.as_ref(), owner.key().as_ref(), &account.account_id.to_le_bytes()], bump = account.bump
    )]
    pub account: Box<Account<'info, ZkAccount>>,
    #[account(
        init, payer = owner, space = 8 + ZkRefresher::INIT_SPACE,
        seeds = [ZK_REFRESHER_SEED, account.key().as_ref()], bump
    )]
    pub refresher_entry: Account<'info, ZkRefresher>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ClearRefresher<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        mut, close = owner, has_one = owner,
        seeds = [ZK_REFRESHER_SEED, refresher_entry.account.as_ref()], bump = refresher_entry.bump
    )]
    pub refresher_entry: Account<'info, ZkRefresher>,
}

#[derive(Accounts)]
pub struct RefreshDelegated<'info> {
    pub refresher: Signer<'info>,
    #[account(mut, seeds = [ZK_MARKET_SEED, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, ZkMarket>>,
    #[account(
        mut, has_one = market,
        seeds = [ZK_ACCOUNT_SEED, market.key().as_ref(), account.owner.as_ref(), &account.account_id.to_le_bytes()], bump = account.bump
    )]
    pub account: Box<Account<'info, ZkAccount>>,
    #[account(
        has_one = refresher, has_one = account,
        seeds = [ZK_REFRESHER_SEED, account.key().as_ref()], bump = refresher_entry.bump
    )]
    pub refresher_entry: Account<'info, ZkRefresher>,
}

#[derive(Accounts)]
pub struct RequestClose<'info> {
    pub owner: Signer<'info>,
    #[account(seeds = [ZK_MARKET_SEED, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, ZkMarket>>,
    #[account(
        mut, has_one = market, has_one = owner,
        seeds = [ZK_ACCOUNT_SEED, market.key().as_ref(), account.owner.as_ref(), &account.account_id.to_le_bytes()], bump = account.bump
    )]
    pub account: Box<Account<'info, ZkAccount>>,
}

#[derive(Accounts)]
pub struct FillClose<'info> {
    #[account(mut, seeds = [ZK_MARKET_SEED, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, ZkMarket>>,
    #[account(
        mut, has_one = market,
        seeds = [ZK_ACCOUNT_SEED, market.key().as_ref(), account.owner.as_ref(), &account.account_id.to_le_bytes()], bump = account.bump
    )]
    pub account: Box<Account<'info, ZkAccount>>,
}

#[derive(Accounts)]
pub struct MarkOutOfRange<'info> {
    #[account(seeds = [ZK_MARKET_SEED, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, ZkMarket>>,
    #[account(
        mut, has_one = market,
        seeds = [ZK_ACCOUNT_SEED, market.key().as_ref(), account.owner.as_ref(), &account.account_id.to_le_bytes()], bump = account.bump
    )]
    pub account: Box<Account<'info, ZkAccount>>,
}

#[derive(Accounts)]
pub struct Forfeit<'info> {
    #[account(mut, seeds = [ZK_MARKET_SEED, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, ZkMarket>>,
    #[account(
        mut, has_one = market,
        seeds = [ZK_ACCOUNT_SEED, market.key().as_ref(), account.owner.as_ref(), &account.account_id.to_le_bytes()], bump = account.bump
    )]
    pub account: Box<Account<'info, ZkAccount>>,
    #[account(mut, seeds = [ZK_VAULT_SEED, market.key().as_ref()], bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    /// The keeper's reward wallet (any token account of the market's mint except the vault itself, which
    /// would debit insurance without moving funds).
    #[account(mut, token::mint = market.usdc_mint, constraint = keeper_usdc.key() != vault.key() @ ZkError::KeeperIsVault)]
    pub keeper_usdc: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct CloseAccount<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        mut, close = owner, has_one = owner, constraint = account.status == Status::Done @ ZkError::WrongStatus,
        seeds = [ZK_ACCOUNT_SEED, account.market.as_ref(), owner.key().as_ref(), &account.account_id.to_le_bytes()], bump = account.bump
    )]
    pub account: Box<Account<'info, ZkAccount>>,
}

#[derive(Accounts)]
pub struct SweepUnclaimed<'info> {
    #[account(mut, seeds = [ZK_MARKET_SEED, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, ZkMarket>>,
    #[account(
        mut, has_one = market,
        seeds = [ZK_ACCOUNT_SEED, market.key().as_ref(), account.owner.as_ref(), &account.account_id.to_le_bytes()], bump = account.bump
    )]
    pub account: Box<Account<'info, ZkAccount>>,
}

#[derive(Accounts)]
pub struct Settle<'info> {
    pub owner: Signer<'info>,
    #[account(mut, seeds = [ZK_MARKET_SEED, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, ZkMarket>>,
    #[account(
        mut, has_one = market, has_one = owner,
        seeds = [ZK_ACCOUNT_SEED, market.key().as_ref(), account.owner.as_ref(), &account.account_id.to_le_bytes()], bump = account.bump
    )]
    pub account: Box<Account<'info, ZkAccount>>,
    #[account(mut, seeds = [ZK_VAULT_SEED, market.key().as_ref()], bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    /// The payout wallet: a token account of the market's mint owned by the account's owner; bound into the proof.
    #[account(mut, token::mint = market.usdc_mint, token::authority = account.owner)]
    pub dest: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

/// What the trader asks for in an open request (the arguments of `request_open`).
pub struct OpenTerms {
    pub account_id: u64,
    pub commitment: [u8; 32],
    pub tier_index: u8,
    pub band_lo: u128,
    pub band_hi: u128,
    pub lo: u128,
    pub hi: u128,
    pub memo: [u8; 64],
}

/// What every session action on an existing position checks: the session is live and current, and the position
/// is one it may manage.
fn check_session_action(session: &Account<ZkSession>, account: &Account<ZkAccount>, created_slot: u64) -> Result<()> {
    session.check_live(Clock::get()?.slot)?;
    session.check_created(created_slot)?;
    let ai = account.to_account_info();
    let opener = read_opener(&ai.try_borrow_data()?);
    session.check_manage(&session.key(), account, opener)
}

/// The body of `request_open` and `request_open_session`: checks the request against the market and the
/// proof, reserves the liability and fills in the new account for `owner`. Returns the tier the caller
/// must move into the vault.
fn do_request_open(
    m: &mut Account<ZkMarket>,
    a: &mut Account<ZkAccount>,
    owner: Pubkey,
    bump: u8,
    remaining: &[AccountInfo],
    t: &OpenTerms,
    proof: &ZkProof,
) -> Result<u64> {
    let clock = Clock::get()?;
    require!((t.tier_index as usize) < m.tiers.len(), ZkError::BadTier);
    let tier = m.tiers[t.tier_index as usize];
    let mark = current_mark(m, remaining, clock.slot, clock.unix_timestamp)?.q64;
    // The band is a fixed public function of a price within half its half-width of the mark (the price the
    // trader read before proving, not chosen from the position), so it leaks nothing.
    require!(band_near(m.band_bps, t.band_lo, t.band_hi, mark), ZkError::BadBand);
    require!(range_on_grid(&m.range_widths_bps, t.lo, t.hi, mark), ZkError::BadRange);

    // Every liable account (pending ones too) counts against the cap, a superset of open ones.
    let next = m.liable_accounts.checked_add(1).ok_or(ZkError::Overflow)?;
    let tier_total = m.liable_tier_total.checked_add(tier as u128).ok_or(ZkError::Overflow)?;
    let need = tier_total * (m.max_lev as u128) * 10_000;
    require!(need <= (m.lp_capital as u128) * (m.oi_insurance_mult_bps as u128), ZkError::OiCapReached);
    m.liable_accounts = next;
    m.liable_tier_total = tier_total;
    m.liable_payout_total = m.liable_payout_total
        .checked_add((tier as u128) * (m.max_payout_mult as u128))
        .ok_or(ZkError::Overflow)?;
    // The LP must be able to cover the maximum payout of every liable account.
    require!((m.lp_capital as u128) >= reserve(m), ZkError::BelowReserve);

    let collateral = tier.checked_sub(m.open_fee).ok_or(ZkError::BadParams)?;
    let inputs = inputs::open_inputs(&inputs::OpenPublic {
        commitment: t.commitment,
        c: collateral,
        band_lo: t.band_lo,
        band_hi: t.band_hi,
        lo: t.lo,
        hi: t.hi,
        fmax: fmax(m),
        maint_bps: m.maint_bps,
        max_lev: m.max_lev,
        max_notional: m.max_notional,
        account: &a.key(),
        owner: &owner,
        seq: 0,
        params_version: m.params_version,
    });
    verify(&vk::OPEN_VK, proof, &inputs)?;

    a.market = m.key();
    a.owner = owner;
    a.account_id = t.account_id;
    a.commitment = t.commitment;
    // Client-encrypted recovery note; stored verbatim, never read or verified by the program.
    a.memo = t.memo;
    a.tier_index = t.tier_index;
    a.collateral = collateral;
    a.open_fee_paid = m.open_fee;
    a.params_version = m.params_version;
    a.max_payout_mult = m.max_payout_mult;
    a.close_fee = m.close_fee;
    a.forfeit_penalty_bps = m.forfeit_penalty_bps;
    a.claim_window_secs = m.claim_window_secs;
    a.settle_window_secs = m.settle_window_secs;
    a.grace_slots = m.grace_slots;
    a.entry_q64 = 0;
    a.funding_snapshot = 0;
    a.lo = t.lo;
    a.hi = t.hi;
    a.range_expiry = 0;
    a.out_of_range_since = 0;
    a.oor_price_slot = 0;
    a.seq = 1;
    a.status = Status::PendingOpen;
    a.band_lo = t.band_lo;
    a.band_hi = t.band_hi;
    a.request_slot = clock.slot;
    a.close_mark_q64 = 0;
    a.close_index = 0;
    // Until a close fill, the request time (a Pyth fill needs a price published after it).
    a.closed_ts = clock.unix_timestamp;
    a.bump = bump;
    Ok(tier)
}

/// The body of `request_close` and `request_close_session`.
fn do_request_close(a: &mut ZkAccount) -> Result<()> {
    require!(a.status == Status::Open, ZkError::WrongStatus);
    let clock = Clock::get()?;
    a.status = Status::PendingClose;
    a.request_slot = clock.slot;
    // Until the close fill, the request time (a Pyth fill needs a price published after it).
    a.closed_ts = clock.unix_timestamp;
    Ok(())
}

/// The body of `settle` and `settle_session`: checks the settle proof for `owner` and `dest`, books the fee,
/// penalty and LP result and marks the account done. Returns what the caller must pay from the vault to `dest`.
fn do_settle(m: &mut Account<ZkMarket>, a: &mut Account<ZkAccount>, owner: Pubkey, dest: Pubkey, p: u64, proof: &ZkProof) -> Result<u64> {
    let forfeited = a.status == Status::Forfeited;
    require!(a.status == Status::Closed || forfeited, ZkError::WrongStatus);
    let now = Clock::get()?.unix_timestamp;
    let window = if forfeited { a.claim_window_secs } else { a.settle_window_secs };
    require!(now <= a.closed_ts.saturating_add(window), ZkError::ClaimWindowClosed);
    let inputs = inputs::settle_inputs(&inputs::SettlePublic {
        commitment: a.commitment,
        c: a.collateral,
        e: a.entry_q64,
        m: a.close_mark_q64,
        i_snap: a.funding_snapshot,
        i_close: a.close_index,
        p,
        max_payout_mult: a.max_payout_mult,
        account: &a.key(),
        owner: &owner,
        dest: &dest,
        seq: a.seq,
        params_version: a.params_version,
    });
    verify(&vk::SETTLE_VK, proof, &inputs)?;

    // The close fee comes out of the payout; when the payout is smaller, all of it is the fee.
    // A late claim on a forfeited position also loses `tier x forfeit_penalty_bps`, bounded by what is left.
    let fee = a.close_fee.min(p);
    let penalty = if forfeited {
        let tier = (a.collateral as u128) + (a.open_fee_paid as u128);
        ((tier * (a.forfeit_penalty_bps as u128) / 10_000).min((p - fee) as u128)) as u64
    } else {
        0
    };
    let taken = fee + penalty;
    let payout = p - taken;
    let lp = (m.lp_capital as i128) + (a.collateral as i128) - (p as i128);
    require!(lp >= 0 && lp <= u64::MAX as i128, ZkError::BelowReserve);
    m.lp_capital = lp as u64;
    m.insurance = m.insurance.checked_add(taken).ok_or(ZkError::Overflow)?;
    m.release(a.max_liability(), a.tier())?;
    a.seq = a.seq.checked_add(1).ok_or(ZkError::Overflow)?;
    a.status = Status::Done;
    Ok(payout)
}

/// The body of `refresh` and `refresh_delegated`. Proof inputs bind `a.owner`, which the callers have
/// already tied to the signer (owner) or to the delegate entry (delegate).
fn do_refresh(
    m: &mut ZkMarket,
    a: &mut ZkAccount,
    account_key: Pubkey,
    remaining: &[AccountInfo],
    lo: u128,
    hi: u128,
    i_proof: u128,
    proof: &ZkProof,
) -> Result<()> {
    let clock = Clock::get()?;
    require!(a.status == Status::Open, ZkError::WrongStatus);
    let mark = current_mark(m, remaining, clock.slot, clock.unix_timestamp)?.q64;
    require!(range_on_grid(&a.range_widths_bps, lo, hi, mark), ZkError::BadRange);
    accrue_funding(m, clock.unix_timestamp)?;
    let slack = refresh_slack(m.max_rate_per_hour, a.refresh_slack_secs);
    require!(i_proof <= m.funding_index && m.funding_index - i_proof <= slack, ZkError::ProofIndexOutOfSlack);
    let inputs = inputs::refresh_inputs(&inputs::RefreshPublic {
        commitment: a.commitment,
        c: a.collateral,
        e: a.entry_q64,
        i_snap: a.funding_snapshot,
        i_now: i_proof,
        fmax: fmax_for(m.max_rate_per_hour, a.range_lifetime_secs).checked_add(slack).ok_or(ZkError::Overflow)?,
        lo,
        hi,
        maint_bps: a.maint_bps,
        account: &account_key,
        owner: &a.owner,
        seq: a.seq,
        params_version: a.params_version,
    });
    verify(&vk::REFRESH_VK, proof, &inputs)?;
    a.seq = a.seq.checked_add(1).ok_or(ZkError::Overflow)?;
    a.lo = lo;
    a.hi = hi;
    a.range_expiry = clock.unix_timestamp.checked_add(a.range_lifetime_secs).ok_or(ZkError::Overflow)?;
    a.out_of_range_since = 0;
    a.oor_price_slot = 0;
    Ok(())
}

fn emit_private_ok(market: Pubkey, m: &ZkMarket) {
    emit!(PrivateOk { market, open_accounts: m.open_accounts, private_ok: m.open_accounts >= m.min_private_positions });
}

#[event]
pub struct PrivateOk {
    pub market: Pubkey,
    pub open_accounts: u32,
    pub private_ok: bool,
}

#[derive(Accounts)]
pub struct InitKeyring<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(init, payer = owner, space = 8 + ZkKeyring::INIT_SPACE, seeds = [ZK_KEYRING_SEED, owner.key().as_ref()], bump)]
    pub keyring: Box<Account<'info, ZkKeyring>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct KeyringOwner<'info> {
    pub owner: Signer<'info>,
    #[account(mut, has_one = owner, seeds = [ZK_KEYRING_SEED, owner.key().as_ref()], bump = keyring.bump)]
    pub keyring: Box<Account<'info, ZkKeyring>>,
}

#[derive(Accounts)]
pub struct CloseKeyring<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut, close = owner, has_one = owner, seeds = [ZK_KEYRING_SEED, owner.key().as_ref()], bump = keyring.bump)]
    pub keyring: Box<Account<'info, ZkKeyring>>,
}

#[cfg(feature = "test-hooks")]
#[derive(Accounts)]
pub struct CheckProof<'info> {
    pub payer: Signer<'info>,
}

#[derive(Accounts)]
#[instruction(session_key: Pubkey)]
pub struct CreateSession<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        init, payer = owner, space = 8 + ZkSession::INIT_SPACE,
        seeds = [ZK_SESSION_SEED, owner.key().as_ref(), session_key.as_ref()], bump
    )]
    pub session: Box<Account<'info, ZkSession>>,
    pub mint: Box<Account<'info, Mint>>,
    #[account(
        init, payer = owner, seeds = [ZK_SESSION_FLOAT_SEED, session.key().as_ref()], bump,
        token::mint = mint, token::authority = session
    )]
    pub float_account: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = mint, token::authority = owner)]
    pub owner_usdc: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RevokeSession<'info> {
    /// The owner or the session key.
    pub signer: Signer<'info>,
    /// CHECK: receives the rent; must be the session's owner (checked by `has_one`).
    #[account(mut)]
    pub owner: UncheckedAccount<'info>,
    #[account(
        mut, close = owner, has_one = owner,
        seeds = [ZK_SESSION_SEED, session.owner.as_ref(), session.session_key.as_ref()], bump = session.bump
    )]
    pub session: Box<Account<'info, ZkSession>>,
    #[account(mut, seeds = [ZK_SESSION_FLOAT_SEED, session.key().as_ref()], bump = session.float_bump)]
    pub float_account: Box<Account<'info, TokenAccount>>,
    /// Where the rest of the float goes: a token account of the float's mint owned by the session's owner.
    #[account(mut, token::mint = session.mint, token::authority = session.owner)]
    pub owner_usdc: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
#[instruction(account_id: u64)]
pub struct RequestOpenSession<'info> {
    /// Signs and pays the new account's rent.
    #[account(mut)]
    pub session_key: Signer<'info>,
    #[account(
        mut, has_one = session_key,
        seeds = [ZK_SESSION_SEED, session.owner.as_ref(), session_key.key().as_ref()], bump = session.bump
    )]
    pub session: Box<Account<'info, ZkSession>>,
    #[account(mut, seeds = [ZK_MARKET_SEED, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, ZkMarket>>,
    #[account(
        init, payer = session_key, space = OPENER_TAIL_AT + OPENER_TAIL_LEN,
        seeds = [ZK_ACCOUNT_SEED, market.key().as_ref(), session.owner.as_ref(), &account_id.to_le_bytes()], bump
    )]
    pub account: Box<Account<'info, ZkAccount>>,
    #[account(mut, seeds = [ZK_VAULT_SEED, market.key().as_ref()], bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [ZK_SESSION_FLOAT_SEED, session.key().as_ref()], bump = session.float_bump)]
    pub float_account: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

/// `refresh_session` and `request_close_session`: the session key acting on one of the owner's positions.
#[derive(Accounts)]
pub struct SessionPosition<'info> {
    pub session_key: Signer<'info>,
    #[account(
        has_one = session_key,
        seeds = [ZK_SESSION_SEED, session.owner.as_ref(), session_key.key().as_ref()], bump = session.bump
    )]
    pub session: Box<Account<'info, ZkSession>>,
    #[account(mut, seeds = [ZK_MARKET_SEED, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, ZkMarket>>,
    #[account(
        mut, has_one = market, constraint = account.owner == session.owner @ ZkError::SessionWrongOwner,
        seeds = [ZK_ACCOUNT_SEED, market.key().as_ref(), account.owner.as_ref(), &account.account_id.to_le_bytes()], bump = account.bump
    )]
    pub account: Box<Account<'info, ZkAccount>>,
}

#[derive(Accounts)]
pub struct SettleSession<'info> {
    pub session_key: Signer<'info>,
    #[account(
        has_one = session_key,
        seeds = [ZK_SESSION_SEED, session.owner.as_ref(), session_key.key().as_ref()], bump = session.bump
    )]
    pub session: Box<Account<'info, ZkSession>>,
    #[account(mut, seeds = [ZK_MARKET_SEED, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, ZkMarket>>,
    #[account(
        mut, has_one = market, constraint = account.owner == session.owner @ ZkError::SessionWrongOwner,
        seeds = [ZK_ACCOUNT_SEED, market.key().as_ref(), account.owner.as_ref(), &account.account_id.to_le_bytes()], bump = account.bump
    )]
    pub account: Box<Account<'info, ZkAccount>>,
    #[account(mut, seeds = [ZK_VAULT_SEED, market.key().as_ref()], bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    /// The payout wallet: the position owner's associated token account for the market's mint; bound into the proof.
    #[account(
        mut, token::mint = market.usdc_mint, token::authority = account.owner,
        address = anchor_spl::associated_token::get_associated_token_address(&account.owner, &market.usdc_mint) @ ZkError::SessionWrongDest
    )]
    pub dest: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}
