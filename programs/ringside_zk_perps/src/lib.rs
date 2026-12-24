//! Ringside ZK perps: private perpetual positions, proven with Groth16 and verified on chain.
//! This module set is the skeleton: the market, funding, LP capital and proof verification.

use anchor_lang::prelude::*;
use anchor_spl::token::{self, CloseAccount as CloseTokenAccount, Mint, Token, TokenAccount, Transfer};

pub mod bls;
pub mod inputs;
pub mod insurance;
pub mod keyring;
pub mod proof;
pub mod session;
pub mod state;
pub mod verify;
pub mod verify_bls;
pub mod vk;
#[cfg(any(test, feature = "test-hooks"))]
pub mod testing;

pub use insurance::*;
pub use keyring::*;
pub use proof::*;
pub use session::*;
pub use state::*;
pub use verify::{verify, ZkProof};

// CIR-1: the verifying keys in vk.rs come from a single-party dev setup, so only a devnet build may carry them. This
// also applies to `cargo test -p ringside_zk_perps`, which compiles the library too: pass `--features devnet`.
// `zk/scripts/export-vk.mjs --ceremony <dir>` writes VK_IS_DEV = false only after checking the ceremony files against
// the committed manifest (docs/zk-ceremony.md).
#[cfg(not(feature = "devnet"))]
const _: () = assert!(!vk::VK_IS_DEV, "DEV verifying keys in a non-devnet build");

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

    /// Authority only: creates the market's extension account (`["zkmktext", market]`), paid by the authority. It starts with an
    /// empty mark ring and records the slot it was created at. `init_market` is unchanged, so a new market takes both instructions.
    pub fn init_market_ext(ctx: Context<InitMarketExt>) -> Result<()> {
        let e = &mut ctx.accounts.ext;
        e.market = ctx.accounts.market.key();
        e.init_slot = Clock::get()?.slot;
        e.ins_lent = 0;
        e.sweep_amount = 0;
        e.sweep_eta = 0;
        e.mark_seq = 0;
        e.marks = [MarkEntry::default(); MARK_RING_LEN];
        e.bump = ctx.bumps.ext;
        e.sweep_floor_reward = 0;
        e.pending_authority = Pubkey::default();
        e.paused = false;
        e._reserved = [0u8; 86];
        Ok(())
    }

    /// Sets the stored mark of an Authority-priced market. Devnet builds only. After the first mark, a move is bounded
    /// by `MAX_MARK_MOVE_BPS_PER_SLOT` per elapsed slot and `MAX_MARK_MOVE_BPS` per update (OC-04). Every new posting is
    /// also appended to the market's mark ring (`ZkMarketExt`), at most one per slot.
    pub fn set_mark(ctx: Context<AuthorityWithExt>, mark_q64: u128) -> Result<()> {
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
            let slot = Clock::get()?.slot;
            // OC-04: the first mark is free; later ones are bounded by constants (no extra account fields).
            check_mark_move(m.mark_q64, m.mark_slot, mark_q64, slot)?;
            m.mark_q64 = mark_q64;
            m.mark_slot = slot;
            ctx.accounts.ext.push_mark(slot, mark_q64);
            Ok(())
        }
    }

    /// Replaces the parameters and bumps `params_version`, which invalidates every outstanding open request.
    /// Live positions keep the risk and exit terms they opened under; new terms apply to new positions only.
    pub fn set_params(ctx: Context<AuthorityWithExt>, params: MarketParams) -> Result<()> {
        validate_params(&params)?;
        let m = &mut ctx.accounts.market;
        require!(params.price_source == m.price_source, ZkError::PriceSourceImmutable);
        // Open positions proved their funding headroom (Fmax) under the current maximum rate.
        require!(m.open_accounts == 0 || params.max_rate_per_hour <= m.max_rate_per_hour, ZkError::RateRaiseWithOpenPositions);
        // Time so far accrues at the old rate; the new rate only applies from now.
        accrue_funding(m, Clock::get()?.unix_timestamp)?;
        m.apply(&params);
        m.params_version = m.params_version.checked_add(1).ok_or(ZkError::Overflow)?;
        // New tiers or payout multiple must stay covered by LP capital: insurance tops up a shortfall first (ZKP-09).
        top_up_reserve(m, &mut ctx.accounts.ext)?;
        require!((m.lp_capital as u128) >= reserve(m), ZkError::BelowReserve);
        Ok(())
    }

    /// CR-04, step 1. Authority only: names the next market authority (on mainnet, the multisig vault). Nothing changes until
    /// the successor accepts. Proposing again replaces an earlier proposal; proposing the default key cancels it.
    pub fn propose_market_authority(ctx: Context<AuthorityWithExt>, new_authority: Pubkey) -> Result<()> {
        ctx.accounts.ext.pending_authority = new_authority;
        emit!(MarketAuthorityProposed { market: ctx.accounts.market.key(), new_authority });
        Ok(())
    }

    /// CR-04, step 2: the proposed successor signs to accept, so a typo cannot hand the market to a key nobody holds.
    /// The new authority takes over every authority instruction; the old one loses them. The proposal is cleared.
    pub fn accept_market_authority(ctx: Context<AcceptMarketAuthority>) -> Result<()> {
        let ext = &mut ctx.accounts.ext;
        let signer = ctx.accounts.new_authority.key();
        require!(ext.pending_authority != Pubkey::default() && ext.pending_authority == signer, ZkError::NotPendingMarketAuthority);
        let m = &mut ctx.accounts.market;
        let previous = m.authority;
        m.authority = signer;
        ext.pending_authority = Pubkey::default();
        emit!(MarketAuthorityAccepted { market: m.key(), previous, authority: signer });
        Ok(())
    }

    /// CR-05. Authority only: pauses or resumes new open requests. Unlike set_params, this does not bump params_version,
    /// so pending opens are not refunded by it. While paused only request_open is refused.
    pub fn set_paused(ctx: Context<AuthorityWithExt>, paused: bool) -> Result<()> {
        ctx.accounts.ext.paused = paused;
        emit!(MarketPausedSet { market: ctx.accounts.market.key(), paused });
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
        // ZKP-09: insurance lent to the reserve is senior to the LP, so it is repaid before anything can leave.
        repay_lent_insurance(m, &mut ctx.accounts.ext);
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
        let acc = &mut *ctx.accounts;
        let tier = do_request_open(&mut acc.market, &mut acc.ext, &mut acc.account, owner, bump, ctx.remaining_accounts, &terms, &proof)?;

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

    /// Permissionless, from `request_slot + fill_delay_slots` on (OC-07). Each request has one fill price, fixed by the price source's own
    /// history: on Authority markets the first mark posted after the request (the mark ring), on Pyth the first update of the feed
    /// published after `max(P0, closed_ts)` (ZKP-06), passed in `rem[0]` from any receiver account. So the outcome is the same whoever
    /// calls and whenever:
    /// - no fill price in the window (none, or Pyth published more than `PYTH_TARGET_MAX_SECS` after the request), an unusable one, one
    ///   outside the proven band or range, or changed parameters: the full tier (open fee included) is refunded and the account is Done;
    /// - otherwise the position opens at the fill price. Executed after the window it opens and its close is requested at once (the
    ///   late path), so letting a request lapse is never a way out of an open.
    /// A refund goes to the owner's token account if it can take it and otherwise to their claim account (ZKP-04); the filler pays the
    /// rent of a claim account the first time. PerpsMarket markets (none can be created, ZKP-01) keep the legacy current-mark rule.
    ///
    /// A request made under an earlier proof version (`ZkAccount::proof_outdated`) never opens, since nobody could prove its close: it is
    /// refunded in full on every market, and no price account is read.
    pub fn fill_open(ctx: Context<FillOpen>) -> Result<()> {
        let clock = Clock::get()?;
        let m = &mut ctx.accounts.market;
        let a = &mut ctx.accounts.account;
        require!(a.status == Status::PendingOpen, ZkError::WrongStatus);
        let earliest = a.request_slot.saturating_add(m.fill_delay_slots);
        require!(clock.slot >= earliest, ZkError::FillTooEarly);
        accrue_funding(m, clock.unix_timestamp)?;
        let window_end = earliest.saturating_add(m.open_window_slots);
        let legacy = matches!(m.price_source, PriceSource::PerpsMarket(_));
        // The fill price and its source time, or None for a refund; and whether a refund forfeits the open fee (PerpsMarket legacy only).
        let (target, fee_forfeited) = if a.proof_outdated() {
            (None, false)
        } else if legacy {
            legacy_open_price(m, a, ctx.remaining_accounts, &clock, earliest, window_end)?
        } else {
            match resolve_open_target(m, &ctx.accounts.ext, a, ctx.remaining_accounts, clock.slot)? {
                OpenTarget::Price(q, t) => (Some((q, t)), false),
                OpenTarget::Refund => (None, false),
            }
        };
        let provable = target.filter(|&(q, _)| {
            a.params_version == m.params_version && a.band_lo <= q && q <= a.band_hi && a.lo <= q && q <= a.hi
        });
        if let Some((mark, src_time)) = provable {
            if legacy {
                // On a market priced from a ringside_perps market, open only while the anchor is current (the launch fill rule): otherwise
                // this errors and the keeper retries, and an open that never gets a current anchor expires at the end of its window.
                check_fill_price(m, ctx.remaining_accounts, mark, clock.slot, clock.unix_timestamp)?;
            }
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
            a.close_mark_q64 = 0;
            a.close_index = 0;
            a.status = Status::Open;
            let late = !legacy && clock.slot > window_end;
            if late {
                // The late path: what `request_close` does, without the owner. The close was requested in range and unexpired, so the ZKP-02
                // relief applies if it is forfeited before the close fills. P0 of this close is the fill price's source time.
                a.status = Status::PendingClose;
                a.request_slot = clock.slot;
                a.closed_ts = clock.unix_timestamp;
                a.close_mark_q64 = src_time.max(0) as u128;
                if matches!(m.price_source, PriceSource::Pyth(_)) {
                    // Marks the close as the program's, not the owner's: an unusable close target never sends it back to Open.
                    a.close_mark_q64 |= LATE_CLOSE_FLAG;
                }
            }
            // The open fee is earned only now; a refund never touches insurance (except a legacy expiry).
            m.insurance = m.insurance.checked_add(a.open_fee_paid).ok_or(ZkError::Overflow)?;
            m.open_accounts = m.open_accounts.checked_add(1).ok_or(ZkError::Overflow)?;
            emit_private_ok(m.key(), m);
            emit!(OpenResolved {
                account: a.key(),
                outcome: if late { OpenOutcome::LateOpen } else { OpenOutcome::Open },
                entry_q64: mark,
            });
            return Ok(());
        }
        // OC-07: a refund returns the whole tier, open fee included (a legacy PerpsMarket expiry still forfeits the fee to insurance).
        let refund = if fee_forfeited {
            m.insurance = m.insurance.checked_add(a.open_fee_paid).ok_or(ZkError::Overflow)?;
            a.collateral
        } else {
            a.collateral.checked_add(a.open_fee_paid).ok_or(ZkError::Overflow)?
        };
        // ZKP-04: nothing here depends on the owner's token account. The reserve and OI share are released first, then the money goes to
        // the owner's account if it can take it, and otherwise to their claim account (`withdraw_claim`), so a refund never blocks.
        a.status = Status::Done;
        // P0 is not a mark: a Done account's close_mark_q64 is 0 after a refund.
        a.close_mark_q64 = 0;
        m.release(a.max_liability(), a.tier())?;
        emit!(OpenResolved { account: a.key(), outcome: OpenOutcome::Refund, entry_q64: 0 });
        let terms = RefundTerms {
            market_key: m.key(),
            market_id: m.id.to_le_bytes(),
            market_bump: m.bump,
            usdc_mint: m.usdc_mint,
            owner: a.owner,
            claim_bump: ctx.bumps.claim,
        };
        let acc = &ctx.accounts;
        refund_to_owner_or_claim(
            &RefundAccounts {
                market: acc.market.to_account_info(),
                vault: acc.vault.to_account_info(),
                owner_usdc: acc.owner_usdc.to_account_info(),
                claim: acc.claim.to_account_info(),
                usdc_mint: acc.usdc_mint.to_account_info(),
                payer: acc.filler.to_account_info(),
                token_program: acc.token_program.to_account_info(),
                system_program: acc.system_program.to_account_info(),
            },
            &terms,
            refund,
        )
    }

    /// Authority only (OC-07 backstop): ends a pending open once `STUCK_OPEN_SLOTS` have passed after its open window, so no request
    /// stays liable forever (ZKP-04). It refunds without a fill price, so what it may do depends on what the program can prove:
    /// - Authority markets: only when the fill price can no longer be shown on chain, that is the mark ring wrapped past the request or
    ///   the request predates the market's extension (`FillEvidenceAvailable` otherwise: while the evidence exists anyone ends the
    ///   request with `fill_open`). It returns the collateral and the open fee goes to insurance, so waiting for it is never free.
    /// - Pyth markets: the program cannot prove that no qualifying update exists, so it is available after the delay and returns the
    ///   whole tier, open fee included. Only the authority can call it, so the trader has no option. The full refund removes only the fee
    ///   bonus: while only the operator's keeper can post Pyth fills, the operator still chooses between a late fill and this refund.
    /// - PerpsMarket markets (none can be created, ZKP-01): refused with `PriceSourceDisabled`. Their `fill_open` always ends a
    ///   request itself (a usable price or the expiry rule), so they never need it.
    pub fn resolve_stuck_open(ctx: Context<ResolveStuckOpen>) -> Result<()> {
        let clock = Clock::get()?;
        let m = &mut ctx.accounts.market;
        let a = &mut ctx.accounts.account;
        a.require_current_proof()?;
        require!(a.status == Status::PendingOpen, ZkError::WrongStatus);
        let window_end = a.request_slot.saturating_add(m.fill_delay_slots).saturating_add(m.open_window_slots);
        require!(clock.slot > window_end.saturating_add(STUCK_OPEN_SLOTS), ZkError::OpenNotStuck);
        let keep_fee = match m.price_source {
            PriceSource::Authority => {
                require!(authority_open_evidence_lost(&ctx.accounts.ext, a.request_slot), ZkError::FillEvidenceAvailable);
                true
            }
            PriceSource::Pyth(_) => false,
            PriceSource::PerpsMarket(_) => return err!(ZkError::PriceSourceDisabled),
        };
        // Authority: the collateral goes back and the open fee is kept as insurance (unlike a fill_open refund, which returns both).
        // Pyth: the whole tier goes back.
        let refund = if keep_fee {
            m.insurance = m.insurance.checked_add(a.open_fee_paid).ok_or(ZkError::Overflow)?;
            a.collateral
        } else {
            a.collateral.checked_add(a.open_fee_paid).ok_or(ZkError::Overflow)?
        };
        // ZKP-04: nothing here depends on the owner's token account. The reserve and OI share are released first, then the money goes to
        // the owner's account if it can take it, and otherwise to their claim account (`withdraw_claim`), so a refund never blocks.
        a.status = Status::Done;
        // P0 is not a mark: a Done account's close_mark_q64 is 0 after a refund.
        a.close_mark_q64 = 0;
        m.release(a.max_liability(), a.tier())?;
        emit!(OpenResolved { account: a.key(), outcome: OpenOutcome::Refund, entry_q64: 0 });
        let terms = RefundTerms {
            market_key: m.key(),
            market_id: m.id.to_le_bytes(),
            market_bump: m.bump,
            usdc_mint: m.usdc_mint,
            owner: a.owner,
            claim_bump: ctx.bumps.claim,
        };
        let acc = &ctx.accounts;
        refund_to_owner_or_claim(
            &RefundAccounts {
                market: acc.market.to_account_info(),
                vault: acc.vault.to_account_info(),
                owner_usdc: acc.owner_usdc.to_account_info(),
                claim: acc.claim.to_account_info(),
                usdc_mint: acc.usdc_mint.to_account_info(),
                payer: acc.authority.to_account_info(),
                token_program: acc.token_program.to_account_info(),
                system_program: acc.system_program.to_account_info(),
            },
            &terms,
            refund,
        )
    }

    /// Ends a position opened under an earlier proof version and returns its collateral to the owner, with no profit or loss. After an
    /// upgrade that changes the verifying keys no proof for it can verify, so it can neither refresh nor settle; every instruction that
    /// would run a deadline against it refuses it instead (`ProofOutdated`). `ProofNotOutdated` for a current position.
    /// - Pending open: the whole tier, open fee included. Forfeited: the collateral less the penalty already recorded, which goes to
    ///   insurance. Any other live status: the collateral. A `Done` position has nothing left (`WrongStatus`).
    /// - The owner may call at any time. Anyone else at once for a pending open, and otherwise only after the owner's windows
    ///   (`ZkAccount::outdated_refund_opens_after`; `ClaimWindowOpen` until then), so an absent owner does not hold LP reserve for ever.
    /// - Whoever calls, the money goes to the owner's token account, or to their claim account when that cannot take it (ZKP-04).
    ///
    /// It takes no price and no market extension, so neither a stale market nor a pause can hold it up.
    pub fn refund_outdated(ctx: Context<RefundOutdated>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let m = &mut ctx.accounts.market;
        let a = &mut ctx.accounts.account;
        let by_owner = ctx.accounts.caller.key() == a.owner;
        let was_open = m.open_accounts;
        let refund = m.end_outdated(a, by_owner, now)?;
        if m.open_accounts != was_open {
            emit_private_ok(m.key(), m);
        }
        emit!(OutdatedRefunded { account: a.key(), amount: refund });
        let terms = RefundTerms {
            market_key: m.key(),
            market_id: m.id.to_le_bytes(),
            market_bump: m.bump,
            usdc_mint: m.usdc_mint,
            owner: a.owner,
            claim_bump: ctx.bumps.claim,
        };
        let acc = &ctx.accounts;
        refund_to_owner_or_claim(
            &RefundAccounts {
                market: acc.market.to_account_info(),
                vault: acc.vault.to_account_info(),
                owner_usdc: acc.owner_usdc.to_account_info(),
                claim: acc.claim.to_account_info(),
                usdc_mint: acc.usdc_mint.to_account_info(),
                payer: acc.caller.to_account_info(),
                token_program: acc.token_program.to_account_info(),
                system_program: acc.system_program.to_account_info(),
            },
            &terms,
            refund,
        )
    }

    /// Owner only: withdraws the whole balance of the owner's claim account (refunds their own token account could not take) to `dest`.
    /// The claim account is never closed, so the next refund reuses it. It touches no market accounting.
    pub fn withdraw_claim(ctx: Context<WithdrawClaim>) -> Result<()> {
        let amount = ctx.accounts.claim.amount;
        require!(amount > 0, ZkError::NothingToClaim);
        let m = &ctx.accounts.market;
        let id = m.id.to_le_bytes();
        let seeds: &[&[u8]] = &[ZK_MARKET_SEED, &id, &[m.bump]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.claim.to_account_info(),
                    to: ctx.accounts.dest.to_account_info(),
                    authority: ctx.accounts.market.to_account_info(),
                },
                &[seeds],
            ),
            amount,
        )
    }

    /// Permissionless: repays insurance lent to the reserve out of LP capital above it, and writes the loan off when nothing is
    /// liable and the LP has nothing left (the insurance has then been paid out). Idempotent.
    pub fn repay_insurance(ctx: Context<RepayInsurance>) -> Result<()> {
        repay_lent_insurance(&mut ctx.accounts.market, &mut ctx.accounts.ext);
        Ok(())
    }

    /// Authority only: proposes moving up to `amount` of insurance to LP capital after `INSURANCE_SWEEP_DELAY_SECS` (7 days; 1 hour in
    /// devnet builds). One proposal at a time.
    pub fn propose_insurance_sweep(ctx: Context<AuthorityWithExt>, amount: u64) -> Result<()> {
        require!(amount > 0, ZkError::ZeroAmount);
        let now = Clock::get()?.unix_timestamp;
        let ext = &mut ctx.accounts.ext;
        // An expired proposal (M2) no longer blocks a new one.
        require!(ext.sweep_amount == 0 || sweep_expired(ext, now), ZkError::SweepPending);
        let eta = now.checked_add(INSURANCE_SWEEP_DELAY_SECS).ok_or(ZkError::Overflow)?;
        ext.sweep_amount = amount;
        ext.sweep_eta = eta;
        ext.sweep_floor_reward = ctx.accounts.market.keeper_reward;
        emit!(InsuranceSweepProposed { market: ext.market, amount, eta });
        Ok(())
    }

    /// Authority only: drops the pending sweep.
    pub fn cancel_insurance_sweep(ctx: Context<AuthorityWithExt>) -> Result<()> {
        let ext = &mut ctx.accounts.ext;
        ext.sweep_amount = 0;
        ext.sweep_eta = 0;
        ext.sweep_floor_reward = 0;
        Ok(())
    }

    /// Authority only, once the delay is over (and before the proposal expires, `INSURANCE_SWEEP_WINDOW_SECS` after its eta) and no
    /// insurance is lent to the reserve: moves `min(proposed, cap)` from insurance to LP
    /// capital, where the cap is half of the insurance above its floor (`max(50 keeper rewards, 1% of escrowed tiers)`).
    pub fn execute_insurance_sweep(ctx: Context<AuthorityWithExt>) -> Result<()> {
        let m = &mut ctx.accounts.market;
        let ext = &mut ctx.accounts.ext;
        let now = Clock::get()?.unix_timestamp;
        require!(ext.sweep_amount > 0 && now >= ext.sweep_eta, ZkError::SweepNotReady);
        // M2: a proposal is executable for INSURANCE_SWEEP_WINDOW_SECS after its eta, then it expires (propose again).
        require!(!sweep_expired(ext, now), ZkError::SweepExpired);
        // Insurance that is backing the reserve right now cannot leave: it has to be repaid first (`repay_insurance`).
        require!(ext.ins_lent == 0, ZkError::SweepNotReady);
        let cap = sweep_cap(m, ext.sweep_floor_reward);
        require!(cap > 0, ZkError::SweepAboveCap);
        let x = ext.sweep_amount.min(cap);
        m.lp_capital = m.lp_capital.checked_add(x).ok_or(ZkError::Overflow)?;
        m.insurance -= x;
        ext.sweep_amount = 0;
        ext.sweep_eta = 0;
        ext.sweep_floor_reward = 0;
        emit!(InsuranceSwept { market: ext.market, amount: x });
        Ok(())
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
    pub fn set_refresher(ctx: Context<SetRefresher>, refresher: Pubkey, account_created_slot: u64) -> Result<()> {
        let a = &ctx.accounts.account;
        require_account(a, account_created_slot)?;
        a.require_current_proof()?;
        require!(refresher != a.owner, ZkError::RefresherIsOwner);
        require!(matches!(a.status, Status::PendingOpen | Status::Open), ZkError::WrongStatus);
        let r = &mut ctx.accounts.refresher_entry;
        r.account = a.key();
        r.owner = a.owner;
        r.refresher = refresher;
        r.commitment = a.commitment;
        r.bump = ctx.bumps.refresher_entry;
        r.account_created_slot = a.created_slot;
        Ok(())
    }

    /// Owner only: removes the delegate and returns the rent. Works after the position is closed too, so it does not load the position:
    /// `account_created_slot` is checked against the one the entry recorded.
    pub fn clear_refresher(ctx: Context<ClearRefresher>, account_created_slot: u64) -> Result<()> {
        require!(ctx.accounts.refresher_entry.account_created_slot == account_created_slot, ZkError::AccountStale);
        Ok(())
    }

    /// The position's refresh delegate only: the same as `refresh`. The proof still binds the position's
    /// owner, account, `seq` and terms, so it is exactly the proof the owner would have sent.
    pub fn refresh_delegated(ctx: Context<RefreshDelegated>, lo: u128, hi: u128, i_proof: u128, proof: ZkProof) -> Result<()> {
        let (entry, a) = (&ctx.accounts.refresher_entry, &ctx.accounts.account);
        require!(entry.commitment == a.commitment && entry.account_created_slot == a.created_slot, ZkError::RefresherStale);
        let key = ctx.accounts.account.key();
        do_refresh(&mut ctx.accounts.market, &mut ctx.accounts.account, key, ctx.remaining_accounts, lo, hi, i_proof, &proof)
    }

    /// Owner only: asks to close. A keeper fills it after the fill delay at the then-current mark.
    /// On a market priced from an account, pass that account (as for `mark_out_of_range`): the request updates the out-of-range clock exactly as
    /// `mark_out_of_range` would (starts it, restarts it after a gap, resets it when back in range), so asking to close does not make a late
    /// exit look like an early one. A price the source cannot give right now is skipped (stale; on Pyth also an unusable update in the pinned
    /// feed account); any other price error fails the request. On a launch (`PerpsMarket`) market an anchor that is stale or not yet rolled to the
    /// current TWAP window fails with `StaleAnchor` instead: crank the perps market in the same transaction first.
    pub fn request_close(ctx: Context<RequestClose>, account_created_slot: u64) -> Result<()> {
        require_account(&ctx.accounts.account, account_created_slot)?;
        do_request_close(&ctx.accounts.market, &mut ctx.accounts.account, ctx.remaining_accounts)
    }

    /// Permissionless, after the fill delay: records the close mark and the (freshly accrued) funding
    /// index. The position stops counting toward open interest; its tier stays escrowed until `settle`.
    /// Like a pending open, a pending close has one close price, fixed by the price source's own history, so it is the same whoever
    /// fills and whenever: on Authority markets the first mark-ring entry posted after the request slot (from `ext`), on Pyth the first
    /// update of the feed published after `max(P0, closed_ts)` (ZKP-06), passed in `rem[0]` from any receiver account. When the ring can
    /// no longer show that mark (the request predates the extension, or the ring wrapped past it) an Authority close falls back to the
    /// current-mark rule. PerpsMarket markets (none can be created, ZKP-01) keep the current-mark rule.
    /// On Pyth, if the update given is provably this close's one target and is unusable (confidence over 2%, price <= 0, not
    /// representable), the close can never fill. The call then observes the range from the pinned feed account in `rem[1]` (as
    /// `mark_out_of_range` does, on a price no older than a fill accepts) and puts the account back to Open (`CloseReverted`; the owner
    /// can request again) unless the program requested the close itself (the late path) or a ZKP-02 relief applies to it, in which
    /// case the close stays pending and a later forfeit keeps the relief. With no usable pinned price nothing changes. It returns Ok.
    pub fn fill_close(ctx: Context<FillClose>) -> Result<()> {
        let clock = Clock::get()?;
        let m = &mut ctx.accounts.market;
        let a = &mut ctx.accounts.account;
        a.require_current_proof()?;
        require!(a.status == Status::PendingClose, ZkError::WrongStatus);
        require!(clock.slot >= a.request_slot.saturating_add(m.fill_delay_slots), ZkError::FillTooEarly);
        let current_rule = || -> Result<u128> {
            let mk = fill_mark(m, ctx.remaining_accounts, clock.slot, clock.unix_timestamp)?;
            // The close mark must be unknown at request time, like the open fill price. ZKP-06: on Pyth it must be published after
            // max(P0, closed_ts), so a lagging validator clock cannot admit a price the requester already saw.
            require!(mk.newer_than(a.request_slot, request_time(a)), ZkError::PriceNotNewer);
            Ok(mk.q64)
        };
        let mark = match m.price_source {
            PriceSource::Authority => match authority_close_target(&ctx.accounts.ext, a.request_slot)? {
                CloseTarget::Price(q) => q,
                CloseTarget::NotShown => current_rule()?,
            },
            PriceSource::Pyth(feed_id) => {
                let ai = ctx.remaining_accounts.first().ok_or(ZkError::BadPriceAccount)?;
                let u = parse_pyth_update(ai, &feed_id)?;
                // The one update that can be this close's price is unusable, so the close can never fill. The range is observed first,
                // exactly as `mark_out_of_range` would (the pinned feed account is `rem[1]`), so the grace clock starts or restarts as the
                // rules say. Then, unless the program itself requested the close (the late path), the close is put back to Open when no
                // ZKP-02 relief applies, so a revert never takes relief away: a close that gets it stays pending and a later forfeit
                // carries it. The observation uses the price age a fill or forfeit accepts (`fill_mark`, 30 s), not the 120 s of
                // `mark_out_of_range`: a revert gives up the chance of relief, so the price deciding it must be as recent as the ones that
                // end a position, which keeps a stale in-range price from being used ahead of a later break. With no such price nothing is
                // decided. The call returns Ok in every case (an error would undo the observation).
                if pyth_close_target_unusable(&u, request_time(a)) {
                    let seen = fill_mark(m, ctx.remaining_accounts.get(1..).unwrap_or(&[]), clock.slot, clock.unix_timestamp).ok();
                    if let Some(mk) = &seen {
                        a.observe_range(mk.q64, mk.slot, m.max_mark_age_slots, clock.slot, clock.unix_timestamp, mk.publish_ts.unwrap_or(clock.unix_timestamp));
                        if !a.close_requested_by_program() && !a.close_forfeit_relief() {
                            a.revert_close();
                            emit!(CloseReverted { account: a.key() });
                        }
                    }
                    return Ok(());
                }
                pyth_close_target(&u, request_time(a))?
            }
            PriceSource::PerpsMarket(_) => current_rule()?,
        };
        // The launch fill rule, as for opens: a close waits (the keeper retries) until the anchor is current. The position stays
        // PendingClose meanwhile, so it is still watched for range and can still be forfeited (see `forfeit` for the terms).
        check_fill_price(m, ctx.remaining_accounts, mark, clock.slot, clock.unix_timestamp)?;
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
        a.require_current_proof()?;
        // PendingClose counts too: asking to close does not stop the liquidation clock.
        require!(a.status == Status::Open || a.status == Status::PendingClose, ZkError::WrongStatus);
        let m = &ctx.accounts.market;
        let Mark { q64: mark, slot: price_slot, publish_ts } = current_mark(m, ctx.remaining_accounts, clock.slot, clock.unix_timestamp)?;
        a.observe_range(mark, price_slot, m.max_mark_age_slots, clock.slot, clock.unix_timestamp, publish_ts.unwrap_or(clock.unix_timestamp));
        Ok(())
    }

    /// Permissionless (ZKP-05): stops a running grace clock on proof that the position was back in range after the clock started.
    /// - Pyth: `rem[0]` is any Pyth receiver account holding a Full-verified update of the feed, published after the clock's start
    ///   (`oor_since_src`), no later than now + 5 s and no later than the range expiry, with a usable price inside `[lo, hi]`. Anyone can
    ///   post such an update from Pyth's history, so defenders (keeper, watchtower, page) can answer a selective observation.
    /// - Authority: a mark-ring entry posted at or after `out_of_range_since` inside `[lo, hi]` (no remaining accounts), by the same rule
    ///   `forfeit` applies.
    /// A clock started before this release (`oor_since_src == 0`) cannot be disproved until it restarts. It never starts a clock.
    pub fn observe_in_range(ctx: Context<ObserveInRange>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let m = &ctx.accounts.market;
        let a = &mut ctx.accounts.account;
        a.require_current_proof()?;
        require!(a.status == Status::Open || a.status == Status::PendingClose, ZkError::WrongStatus);
        require!(a.out_of_range_since != 0 && a.oor_since_src() != 0, ZkError::NotInRange);
        let shown = match m.price_source {
            PriceSource::Pyth(feed_id) => {
                let ai = ctx.remaining_accounts.first().ok_or(ZkError::BadPriceAccount)?;
                let u = parse_pyth_update(ai, &feed_id)?;
                u.publish_time > a.oor_since_src()
                    && u.publish_time <= now.saturating_add(5)
                    && u.publish_time <= a.range_expiry
                    && u.usable_q64().is_some_and(|q| a.lo <= q && q <= a.hi)
            }
            PriceSource::Authority => ring_grace_verdict(&ctx.accounts.ext, a) == RingVerdict::InRange,
            PriceSource::PerpsMarket(_) => return err!(ZkError::PriceSourceDisabled),
        };
        require!(shown, ZkError::NotInRange);
        a.reset_grace_clock();
        Ok(())
    }

    /// Permissionless forced close of an open or closing (`PendingClose`) position that stayed out of range (or expired) for `grace_slots`.
    /// Same bookkeeping as `fill_close` at the current mark, priced at the mark alone for every status (the launch fill rule does not
    /// apply); the owner keeps the right to claim (with the penalty) until the claim window ends. A `PendingClose` position whose close
    /// was requested while it was still in range and unexpired is forfeited with no penalty and the settle window instead.
    /// The keeper is paid `keeper_reward`, up to the open fee the position paid and to what insurance holds.
    pub fn forfeit(ctx: Context<Forfeit>) -> Result<()> {
        let clock = Clock::get()?;
        let m = &mut ctx.accounts.market;
        let a = &mut ctx.accounts.account;
        // An outdated position could not claim afterwards, so it is never forfeited: its collateral goes back with `refund_outdated`.
        a.require_current_proof()?;
        // A pending close is not an escape from liquidation: it is forfeited the same way (it is counted in
        // `open_accounts` until `fill_close` or this forfeit, so the decrement below matches either way).
        require!(a.status == Status::Open || a.status == Status::PendingClose, ZkError::WrongStatus);
        let Mark { q64: mark, slot: price_slot, .. } = fill_mark(m, ctx.remaining_accounts, clock.slot, clock.unix_timestamp)?;
        accrue_funding(m, clock.unix_timestamp)?;
        require!(a.out_of_range_since != 0 && a.out_of_range(mark, clock.unix_timestamp), ZkError::NotOutOfRange);
        require!(clock.slot.saturating_sub(a.out_of_range_since) >= a.grace_slots, ZkError::GraceNotElapsed);
        // The grace period must have been observed continuously. If the last out-of-range observation is
        // older than the freshness bound, the position may have been back in range unseen: restart the
        // clock instead of forfeiting. (Returns Ok: an error would revert the reset.)
        if price_slot.saturating_sub(a.oor_price_slot) > m.max_mark_age_slots {
            a.reset_grace_clock();
            return Ok(());
        }
        // ZKP-05: on an Authority market every mark posted during grace is in the ring. One inside the range means the position was back
        // in range, and a ring that no longer reaches the clock's start cannot show otherwise: either way the clock resets (Ok, as above).
        if m.price_source == PriceSource::Authority && ring_grace_verdict(&ctx.accounts.ext, a) != RingVerdict::AllOut {
            a.reset_grace_clock();
            return Ok(());
        }
        // A close that was already pending when the position left range (it was requested before the clock started and before the range
        // expired) is forfeited without the late-claim penalty and keeps the longer settle window (ZKP-02). A close requested after the
        // position was out of range gets no such relief. `closed_ts` still holds the request time here.
        if a.close_forfeit_relief() {
            a.forfeit_penalty_bps = 0;
            a.claim_window_secs = a.claim_window_secs.max(a.settle_window_secs);
        }
        a.close_mark_q64 = mark;
        a.close_index = m.funding_index;
        a.closed_ts = clock.unix_timestamp;
        a.status = Status::Forfeited;
        m.open_accounts = m.open_accounts.checked_sub(1).ok_or(ZkError::Overflow)?;
        emit_private_ok(m.key(), m);
        let reward = m.keeper_reward.min(a.open_fee_paid).min(m.insurance);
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
        // The owner of an outdated position had no way to settle or claim in time, so its escrow never goes to the LP.
        a.require_current_proof()?;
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
    pub fn close_account(ctx: Context<CloseAccount>, account_created_slot: u64) -> Result<()> {
        require_account(&ctx.accounts.account, account_created_slot)
    }

    /// Owner only: creates the owner's keyring (`["zkkeyring", owner]`) with its salt, sealed secrets and 1 to
    /// 6 envelopes. The owner pays the rent for the full six. See `keyring.rs` for what the bytes hold.
    pub fn init_keyring(ctx: Context<InitKeyring>, salt: [u8; 32], secrets: [u8; 106], envelopes: Vec<[u8; 105]>) -> Result<()> {
        check_salt(&salt)?;
        check_envelope_set(&envelopes)?;
        let k = &mut ctx.accounts.keyring;
        k.owner = ctx.accounts.owner.key();
        // Starts at the current slot times 2^20, so a keyring closed and created again starts past any version a
        // stale tab read, unless the old one saw over a million changes per elapsed slot.
        k.version = Clock::get()?.slot.checked_mul(KEYRING_VERSION_PER_SLOT).ok_or(ZkError::Overflow)?;
        k.salt = salt;
        k.secrets = secrets;
        k.envelopes = envelopes;
        k.bump = ctx.bumps.keyring;
        Ok(())
    }

    /// Owner only: replaces the envelope with the same kind and id, or adds one (six at most).
    /// `expected_version` must be the version the client read.
    pub fn put_keyring_envelope(ctx: Context<KeyringOwner>, expected_version: u64, envelope: [u8; 105]) -> Result<()> {
        let k = &mut ctx.accounts.keyring;
        require!(k.version == expected_version, ZkError::KeyringStale);
        keyring::put_envelope(&mut k.envelopes, envelope)?;
        bump_version(k)
    }

    /// Owner only: removes the envelope with this kind and id. The last envelope cannot be removed.
    /// `expected_version` must be the version the client read.
    pub fn remove_keyring_envelope(ctx: Context<KeyringOwner>, expected_version: u64, kind: u8, id: [u8; 32]) -> Result<()> {
        let k = &mut ctx.accounts.keyring;
        require!(k.version == expected_version, ZkError::KeyringStale);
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
    /// chain, so the page should only offer this once no position needs it. `expected_version` must be the
    /// version the client read.
    pub fn close_keyring(ctx: Context<CloseKeyring>, expected_version: u64) -> Result<()> {
        require!(ctx.accounts.keyring.version == expected_version, ZkError::KeyringStale);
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
        max_per_open: u64,
        expiry_slot: u64,
        float: u64,
        manage_all: bool,
    ) -> Result<()> {
        check_sessions_enabled(SESSIONS_ENABLED)?;
        let slot = Clock::get()?.slot;
        let owner = ctx.accounts.owner.key();
        check_session_terms(&owner, &session_key, &markets, max_opens, expiry_slot, float, max_per_open, slot)?;
        let s = &mut ctx.accounts.session;
        s.owner = owner;
        s.session_key = session_key;
        s.mint = ctx.accounts.mint.key();
        s.version = SESSION_VERSION;
        s.market_count = markets.len() as u8;
        s.markets = [Pubkey::default(); SESSION_MAX_MARKETS];
        s.markets[..markets.len()].copy_from_slice(&markets);
        s.max_per_open = max_per_open;
        s.reserved = [0; 64];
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

    /// Owner only: ends a session at once, without moving money (so it works even if the float account is frozen). The
    /// key can open and manage nothing afterwards. `revoke_session` returns the float and rent whenever that can be done.
    /// `session_created_slot` is the slot the session was created in; this works in that slot too.
    pub fn disable_session(ctx: Context<DisableSession>, session_created_slot: u64) -> Result<()> {
        let info = ctx.accounts.session.to_account_info();
        let s = load_session_head(&info)?;
        require_keys_eq!(ctx.accounts.owner.key(), s.owner, anchor_lang::error::ErrorCode::ConstraintHasOne);
        require!(s.created_slot == session_created_slot, ZkError::SessionStale);
        let mut data = info.try_borrow_mut_data()?;
        let expiry = data
            .get_mut(SESSION_EXPIRY_AT..SESSION_EXPIRY_AT + 8)
            .ok_or(anchor_lang::error::ErrorCode::AccountDidNotDeserialize)?;
        expiry.fill(0);
        Ok(())
    }

    /// The owner or the session key, at any time (expired, disabled or not): returns what is left of the float to
    /// `owner_usdc`, and the rent of the float account and the session to the owner. The session key may name only the
    /// owner's associated token account. Positions the session opened stay the owner's. Only the session's leading
    /// fields are read (`SessionHead`).
    pub fn revoke_session(ctx: Context<RevokeSession>, session_created_slot: u64) -> Result<()> {
        use anchor_lang::error::ErrorCode;
        let info = ctx.accounts.session.to_account_info();
        let s = load_session_head(&info)?;
        let signer = ctx.accounts.signer.key();
        require!(signer == s.owner || signer == s.session_key, ZkError::Unauthorized);
        require_keys_eq!(ctx.accounts.owner.key(), s.owner, ErrorCode::ConstraintHasOne);
        require!(s.created_slot == session_created_slot, ZkError::SessionStale);
        // A re-created session is always in a strictly later slot, so `created_slot` tells grants apart.
        require!(Clock::get()?.slot > s.created_slot, ZkError::SessionTooNew);
        let float = &ctx.accounts.float_account;
        let float_address =
            Pubkey::create_program_address(&[ZK_SESSION_FLOAT_SEED, info.key.as_ref(), &[s.float_bump]], &crate::ID)
                .map_err(|_| ErrorCode::ConstraintSeeds)?;
        require_keys_eq!(float.key(), float_address, ErrorCode::ConstraintSeeds);
        let to = &ctx.accounts.owner_usdc;
        require_keys_eq!(to.owner, s.owner, ErrorCode::ConstraintTokenOwner);
        require_keys_eq!(to.mint, float.mint, ErrorCode::ConstraintTokenMint);
        if signer != s.owner {
            let usual = anchor_spl::associated_token::get_associated_token_address(&s.owner, &float.mint);
            require_keys_eq!(to.key(), usual, ZkError::SessionWrongDest);
        }
        let bump = [s.bump];
        let seeds: &[&[u8]] = &[ZK_SESSION_SEED, s.owner.as_ref(), s.session_key.as_ref(), &bump];
        if float.amount > 0 {
            token::transfer(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.to_account_info(),
                    Transfer { from: float.to_account_info(), to: to.to_account_info(), authority: info.clone() },
                    &[seeds],
                ),
                float.amount,
            )?;
        }
        token::close_account(CpiContext::new_with_signer(
            ctx.accounts.token_program.to_account_info(),
            CloseTokenAccount {
                account: float.to_account_info(),
                destination: ctx.accounts.owner.to_account_info(),
                authority: info.clone(),
            },
            &[seeds],
        ))?;
        // Close the session: rent to the owner, after the token calls.
        let owner = ctx.accounts.owner.to_account_info();
        let rent = info.lamports();
        **owner.try_borrow_mut_lamports()? = owner.lamports().checked_add(rent).ok_or(ZkError::Overflow)?;
        **info.try_borrow_mut_lamports()? = 0;
        info.assign(&anchor_lang::system_program::ID);
        info.resize(0)?;
        Ok(())
    }

    /// The session key only: `request_open` for the session's owner, inside the session's terms, paid from
    /// the float. The proof binds the owner exactly as if the owner had sent it. The market checks are `request_open`'s own (the same
    /// helper): the pause, the funding limit, the reserve top-up from insurance and the P0 record all apply.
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
        check_sessions_enabled(SESSIONS_ENABLED)?;
        let slot = Clock::get()?.slot;
        let market_key = ctx.accounts.market.key();
        ctx.accounts.session.check_created(session_created_slot)?;
        require!(ctx.accounts.market.usdc_mint == ctx.accounts.session.mint, ZkError::SessionWrongMint);
        // The float must cover the tier; checked before the (costly) proof so a drained session fails cheaply.
        let tier = *ctx.accounts.market.tiers.get(tier_index as usize).ok_or(ZkError::BadTier)?;
        require!(ctx.accounts.float_account.amount >= tier, ZkError::SessionFloatTooLow);
        let s = &mut ctx.accounts.session;
        s.take_open(&market_key, tier_index, tier, slot)?;
        let owner = s.owner;
        let session_key = s.session_key;
        let session_bump = s.bump;
        let bump = ctx.bumps.account;
        let terms = OpenTerms { account_id, commitment, tier_index, band_lo, band_hi, lo, hi, memo };
        let acc = &mut *ctx.accounts;
        let paid = do_request_open(&mut acc.market, &mut acc.ext, &mut acc.account, owner, bump, ctx.remaining_accounts, &terms, &proof)?;
        require!(paid == tier, ZkError::BadTier);
        ctx.accounts.account.opener_session = ctx.accounts.session.key();
        ctx.accounts.account.opener_created_slot = ctx.accounts.session.created_slot;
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
        check_session_action(&ctx.accounts.session, &ctx.accounts.market, &ctx.accounts.account, session_created_slot)?;
        let key = ctx.accounts.account.key();
        do_refresh(&mut ctx.accounts.market, &mut ctx.accounts.account, key, ctx.remaining_accounts, lo, hi, i_proof, &proof)
    }

    /// The session key only, while the session lasts: `request_close` for a position of the owner's that the session may manage. It runs
    /// `request_close`'s own body, so pass the market's price account the same way: the request updates the out-of-range clock, and on a
    /// launch market a stale anchor fails with `StaleAnchor`.
    pub fn request_close_session(ctx: Context<SessionPosition>, session_created_slot: u64, account_created_slot: u64) -> Result<()> {
        check_session_action(&ctx.accounts.session, &ctx.accounts.market, &ctx.accounts.account, session_created_slot)?;
        require_account(&ctx.accounts.account, account_created_slot)?;
        // A close request needs no proof, so the key alone could make it: only for what this session opened, `manage_all` or not.
        ctx.accounts.session.check_opener(&ctx.accounts.session.key(), &ctx.accounts.account)?;
        do_request_close(&ctx.accounts.market, &mut ctx.accounts.account, ctx.remaining_accounts)
    }

    /// The session key only, while the session lasts: `settle` for a position of the owner's that the session may manage. `dest` must
    /// be the owner's associated token account for the market's mint, and the proof binds the owner and `dest` as for `settle`.
    pub fn settle_session(ctx: Context<SettleSession>, p: u64, proof: ZkProof, session_created_slot: u64) -> Result<()> {
        check_session_action(&ctx.accounts.session, &ctx.accounts.market, &ctx.accounts.account, session_created_slot)?;
        // F-Z3: `do_settle` checks the cap first, before the status, window and proof (after the session scope above).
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

/// For the instructions that act on a position without a proof: `named` is the creation slot the signer read on the account, so what
/// was signed for one use of an address applies to that use only.
fn require_account(a: &ZkAccount, named: u64) -> Result<()> {
    require!(a.created_slot == named, ZkError::AccountStale);
    Ok(())
}

#[derive(Accounts)]
pub struct InitMarketExt<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(seeds = [ZK_MARKET_SEED, &market.id.to_le_bytes()], bump = market.bump, has_one = authority @ ZkError::Unauthorized)]
    pub market: Box<Account<'info, ZkMarket>>,
    #[account(init, payer = authority, space = 8 + ZkMarketExt::INIT_SPACE, seeds = [ZK_MARKET_EXT_SEED, market.key().as_ref()], bump)]
    pub ext: Box<Account<'info, ZkMarketExt>>,
    pub system_program: Program<'info, System>,
}

/// The authority, the market and its extension account: `set_mark`, `set_params` and the insurance sweep instructions.
#[derive(Accounts)]
pub struct AuthorityWithExt<'info> {
    pub authority: Signer<'info>,
    #[account(mut, seeds = [ZK_MARKET_SEED, &market.id.to_le_bytes()], bump = market.bump, has_one = authority @ ZkError::Unauthorized)]
    pub market: Account<'info, ZkMarket>,
    #[account(mut, has_one = market, seeds = [ZK_MARKET_EXT_SEED, market.key().as_ref()], bump = ext.bump)]
    pub ext: Box<Account<'info, ZkMarketExt>>,
}

/// CR-04 step 2: the proposed successor, the market and its extension.
#[derive(Accounts)]
pub struct AcceptMarketAuthority<'info> {
    pub new_authority: Signer<'info>,
    #[account(mut, seeds = [ZK_MARKET_SEED, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, ZkMarket>>,
    #[account(mut, has_one = market, seeds = [ZK_MARKET_EXT_SEED, market.key().as_ref()], bump = ext.bump)]
    pub ext: Box<Account<'info, ZkMarketExt>>,
}

#[event]
pub struct MarketAuthorityProposed {
    pub market: Pubkey,
    pub new_authority: Pubkey,
}

#[event]
pub struct MarketAuthorityAccepted {
    pub market: Pubkey,
    pub previous: Pubkey,
    pub authority: Pubkey,
}

#[event]
pub struct MarketPausedSet {
    pub market: Pubkey,
    pub paused: bool,
}

#[derive(Accounts)]
pub struct RepayInsurance<'info> {
    #[account(mut, seeds = [ZK_MARKET_SEED, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, ZkMarket>>,
    #[account(mut, has_one = market, seeds = [ZK_MARKET_EXT_SEED, market.key().as_ref()], bump = ext.bump)]
    pub ext: Box<Account<'info, ZkMarketExt>>,
}

#[derive(Accounts)]
pub struct WithdrawClaim<'info> {
    pub owner: Signer<'info>,
    #[account(seeds = [ZK_MARKET_SEED, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, ZkMarket>>,
    #[account(
        mut, seeds = [ZK_CLAIM_SEED, market.key().as_ref(), owner.key().as_ref()], bump,
        token::mint = market.usdc_mint, token::authority = market
    )]
    pub claim: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = market.usdc_mint, token::authority = owner)]
    pub dest: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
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
    #[account(mut, has_one = market, seeds = [ZK_MARKET_EXT_SEED, market.key().as_ref()], bump = ext.bump)]
    pub ext: Box<Account<'info, ZkMarketExt>>,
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
    #[account(mut, has_one = market, seeds = [ZK_MARKET_EXT_SEED, market.key().as_ref()], bump = ext.bump)]
    pub ext: Box<Account<'info, ZkMarketExt>>,
    #[account(mut, seeds = [ZK_VAULT_SEED, market.key().as_ref()], bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = market.usdc_mint, token::authority = owner)]
    pub owner_usdc: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct FillOpen<'info> {
    /// Anyone. Pays the rent of the owner's claim account if a refund has to create it.
    #[account(mut)]
    pub filler: Signer<'info>,
    #[account(mut, seeds = [ZK_MARKET_SEED, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, ZkMarket>>,
    #[account(
        mut, has_one = market,
        seeds = [ZK_ACCOUNT_SEED, market.key().as_ref(), account.owner.as_ref(), &account.account_id.to_le_bytes()], bump = account.bump
    )]
    pub account: Box<Account<'info, ZkAccount>>,
    #[account(mut, seeds = [ZK_VAULT_SEED, market.key().as_ref()], bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    /// The market's extension: the mark ring a fill price on an Authority market is read from (OC-07).
    #[account(seeds = [ZK_MARKET_EXT_SEED, market.key().as_ref()], bump = ext.bump)]
    pub ext: Box<Account<'info, ZkMarketExt>>,
    #[account(address = market.usdc_mint)]
    pub usdc_mint: Box<Account<'info, Mint>>,
    /// CHECK: the owner's token account for refunds. It is read only to decide where a refund goes (it must be an initialised, unfrozen
    /// token account of the market's mint owned by the account's owner), and never fails the fill.
    #[account(mut)]
    pub owner_usdc: UncheckedAccount<'info>,
    /// CHECK: the owner's claim token account (`["zkclaim", market, owner]`), created by this instruction on the first refund it takes.
    #[account(mut, seeds = [ZK_CLAIM_SEED, market.key().as_ref(), account.owner.as_ref()], bump)]
    pub claim: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ResolveStuckOpen<'info> {
    /// The market authority. Pays the rent of the owner's claim account if the refund has to create it.
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(mut, has_one = authority @ ZkError::Unauthorized, seeds = [ZK_MARKET_SEED, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, ZkMarket>>,
    #[account(
        mut, has_one = market,
        seeds = [ZK_ACCOUNT_SEED, market.key().as_ref(), account.owner.as_ref(), &account.account_id.to_le_bytes()], bump = account.bump
    )]
    pub account: Box<Account<'info, ZkAccount>>,
    #[account(mut, seeds = [ZK_VAULT_SEED, market.key().as_ref()], bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(seeds = [ZK_MARKET_EXT_SEED, market.key().as_ref()], bump = ext.bump)]
    pub ext: Box<Account<'info, ZkMarketExt>>,
    #[account(address = market.usdc_mint)]
    pub usdc_mint: Box<Account<'info, Mint>>,
    /// CHECK: the owner's token account; read only to decide where the refund goes, as in `fill_open`.
    #[account(mut)]
    pub owner_usdc: UncheckedAccount<'info>,
    /// CHECK: the owner's claim token account (`["zkclaim", market, owner]`), created on demand.
    #[account(mut, seeds = [ZK_CLAIM_SEED, market.key().as_ref(), account.owner.as_ref()], bump)]
    pub claim: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RefundOutdated<'info> {
    /// The position's owner, or anyone once the owner's time is over. Pays the rent of the owner's claim account if the refund has to
    /// create it. Never receives any of the refund unless they are the owner.
    #[account(mut)]
    pub caller: Signer<'info>,
    #[account(mut, seeds = [ZK_MARKET_SEED, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, ZkMarket>>,
    #[account(
        mut, has_one = market,
        seeds = [ZK_ACCOUNT_SEED, market.key().as_ref(), account.owner.as_ref(), &account.account_id.to_le_bytes()], bump = account.bump
    )]
    pub account: Box<Account<'info, ZkAccount>>,
    #[account(mut, seeds = [ZK_VAULT_SEED, market.key().as_ref()], bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(address = market.usdc_mint)]
    pub usdc_mint: Box<Account<'info, Mint>>,
    /// CHECK: the owner's token account; read only to decide where the refund goes, as in `fill_open`.
    #[account(mut)]
    pub owner_usdc: UncheckedAccount<'info>,
    /// CHECK: the owner's claim token account (`["zkclaim", market, owner]`), created on demand.
    #[account(mut, seeds = [ZK_CLAIM_SEED, market.key().as_ref(), account.owner.as_ref()], bump)]
    pub claim: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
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
    /// The market's extension: the mark ring the close price on an Authority market is read from.
    #[account(seeds = [ZK_MARKET_EXT_SEED, market.key().as_ref()], bump = ext.bump)]
    pub ext: Box<Account<'info, ZkMarketExt>>,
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
pub struct ObserveInRange<'info> {
    #[account(seeds = [ZK_MARKET_SEED, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, ZkMarket>>,
    #[account(
        mut, has_one = market,
        seeds = [ZK_ACCOUNT_SEED, market.key().as_ref(), account.owner.as_ref(), &account.account_id.to_le_bytes()], bump = account.bump
    )]
    pub account: Box<Account<'info, ZkAccount>>,
    #[account(seeds = [ZK_MARKET_EXT_SEED, market.key().as_ref()], bump = ext.bump)]
    pub ext: Box<Account<'info, ZkMarketExt>>,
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
    /// The market's extension: on an Authority market the mark ring `forfeit` checks the grace window against (ZKP-05).
    #[account(seeds = [ZK_MARKET_EXT_SEED, market.key().as_ref()], bump = ext.bump)]
    pub ext: Box<Account<'info, ZkMarketExt>>,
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

/// The leading fields of a session account of this program, checked to be at the address they derive.
fn load_session_head(info: &AccountInfo) -> Result<SessionHead> {
    use anchor_lang::error::ErrorCode;
    require!(*info.owner != anchor_lang::system_program::ID, ErrorCode::AccountNotInitialized);
    require_keys_eq!(*info.owner, crate::ID, ErrorCode::AccountOwnedByWrongProgram);
    let head = SessionHead::read(&info.try_borrow_data()?)?;
    let address = Pubkey::create_program_address(
        &[ZK_SESSION_SEED, head.owner.as_ref(), head.session_key.as_ref(), &[head.bump]],
        &crate::ID,
    )
    .map_err(|_| ErrorCode::ConstraintSeeds)?;
    require_keys_eq!(*info.key, address, ErrorCode::ConstraintSeeds);
    Ok(head)
}

/// What every session action on an existing position checks: the session is live and current, the market is of the
/// session's mint, and the position is one it may manage.
fn check_session_action(session: &Account<ZkSession>, market: &ZkMarket, account: &Account<ZkAccount>, created_slot: u64) -> Result<()> {
    session.check_live(Clock::get()?.slot)?;
    session.check_created(created_slot)?;
    require!(market.usdc_mint == session.mint, ZkError::SessionWrongMint);
    session.check_manage(&session.key(), account)
}

/// The body of `request_open` and `request_open_session` (one copy, so the two cannot drift): checks the request against the market
/// and the proof, reserves the liability and fills in the new account for `owner`. Returns the tier the caller must move into the vault.
#[allow(clippy::too_many_arguments)]
fn do_request_open(
    m: &mut Account<ZkMarket>,
    ext: &mut ZkMarketExt,
    a: &mut Account<ZkAccount>,
    owner: Pubkey,
    bump: u8,
    remaining: &[AccountInfo],
    t: &OpenTerms,
    proof: &ZkProof,
) -> Result<u64> {
    let clock = Clock::get()?;
    // CR-05: a paused market takes no new open requests. Pending opens can still be filled or refunded.
    require!(!ext.paused, ZkError::MarketPaused);
    require!((t.tier_index as usize) < m.tiers.len(), ZkError::BadTier);
    let tier = m.tiers[t.tier_index as usize];
    // F-Z4: no new position near the index limit (before the proof; `fill_open` does not re-check). The index is accrued to now first,
    // so a market nobody has cranked cannot pass on a stale value.
    accrue_funding(m, clock.unix_timestamp)?;
    require!(
        m.funding_index + fmax(m) + refresh_slack(m.max_rate_per_hour, m.refresh_slack_secs) <= INDEX_MAX,
        ZkError::FundingNearLimit
    );
    let mk = current_mark(m, remaining, clock.slot, clock.unix_timestamp)?;
    let mark = mk.q64;
    // The band is a fixed public function of a price within half its half-width of the mark (the price the
    // trader read before proving, not chosen from the position), so it leaks nothing.
    require!(band_near(m.band_bps, t.band_lo, t.band_hi, mark), ZkError::BadBand);
    require!(range_on_grid(&m.range_widths_bps, t.lo, t.hi, mark), ZkError::BadRange);

    // Every liable account (pending ones too) counts against the cap, a superset of open ones.
    let next = m.liable_accounts.checked_add(1).ok_or(ZkError::Overflow)?;
    let tier_total = m.liable_tier_total.checked_add(tier as u128).ok_or(ZkError::Overflow)?;
    m.liable_accounts = next;
    m.liable_tier_total = tier_total;
    m.liable_payout_total = m.liable_payout_total
        .checked_add((tier as u128) * (m.max_payout_mult as u128))
        .ok_or(ZkError::Overflow)?;
    // ZKP-09: a reserve the LP cannot cover alone is topped up from insurance (keeping ten keeper rewards). The OI cap then sees the
    // topped-up capital; with no top-up nothing differs from before.
    top_up_reserve(m, ext)?;
    let need = tier_total * (m.max_lev as u128) * 10_000;
    require!(need <= (m.lp_capital as u128) * (m.oi_insurance_mult_bps as u128), ZkError::OiCapReached);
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
    // ZKP-06: while pending, close_mark_q64 holds P0, the Pyth publish time this request read (0 on other sources). The fill price
    // must be published after max(P0, closed_ts), so Pyth's own clock is used on both sides.
    a.close_mark_q64 = mk.publish_ts.map_or(0, |t| t.max(0) as u128);
    a.close_index = 0;
    // Until a close fill, the request time (a Pyth fill needs a price published after it).
    a.closed_ts = clock.unix_timestamp;
    a.bump = bump;
    (a.proof_version, a.keys_fingerprint) = current_proof();
    (a.opener_session, a.opener_created_slot) = (Pubkey::default(), 0);
    a.created_slot = clock.slot;
    a._reserved = [0; 71];
    Ok(tier)
}

/// The body of `request_close` and `request_close_session` (one copy). `remaining` is the market's price account, as for
/// `mark_out_of_range`: the request updates the out-of-range clock first (ZKP-02) and, on a launch market, refuses a stale or unrolled
/// anchor (`StaleAnchor`).
fn do_request_close(m: &ZkMarket, a: &mut ZkAccount, remaining: &[AccountInfo]) -> Result<()> {
    a.require_current_proof()?;
    require!(a.status == Status::Open, ZkError::WrongStatus);
    let clock = Clock::get()?;
    let mut p0: u128 = 0;
    match current_mark(m, remaining, clock.slot, clock.unix_timestamp) {
        // On a launch market the anchor must be in the current window (as a crank leaves it), not just fresh: a crank now would move it.
        Ok(Mark { slot: price_slot, .. })
            if matches!(m.price_source, PriceSource::PerpsMarket(_))
                && clock.slot.saturating_sub(price_slot) >= ringside_perps::TWAP_WINDOW_SLOTS =>
        {
            return err!(ZkError::StaleAnchor)
        }
        Ok(Mark { q64: mark, slot: price_slot, publish_ts }) => {
            p0 = publish_ts.map_or(0, |t| t.max(0) as u128);
            a.observe_range(mark, price_slot, m.max_mark_age_slots, clock.slot, clock.unix_timestamp, publish_ts.unwrap_or(clock.unix_timestamp))
        }
        // On a launch market a stale anchor is the normal state between cranks, and the owner could time the request for it: refuse.
        Err(e) if is_stale_mark(&e) && matches!(m.price_source, PriceSource::PerpsMarket(_)) => return err!(ZkError::StaleAnchor),
        Err(e) => {
            if !no_usable_price(&e, m, remaining) {
                return Err(e);
            }
        }
    }
    a.status = Status::PendingClose;
    a.request_slot = clock.slot;
    // Until the close fill, the request time (a Pyth fill needs a price published after it), and P0 (ZKP-06; 0 when no usable Pyth
    // price was read).
    a.closed_ts = clock.unix_timestamp;
    a.close_mark_q64 = p0;
    Ok(())
}

/// The body of `settle` and `settle_session` (one copy): checks the settle proof for `owner` and `dest`, books the fee, penalty and LP
/// result and marks the account done. Returns what the caller must pay from the vault to `dest`.
fn do_settle(m: &mut Account<ZkMarket>, a: &mut Account<ZkAccount>, owner: Pubkey, dest: Pubkey, p: u64, proof: &ZkProof) -> Result<u64> {
    a.require_current_proof()?;
    // F-Z3: the cap comes first, so a payout above it is refused whatever the proof says.
    require!(payout_within_cap(p, a.collateral, a.max_payout_mult), ZkError::PayoutAboveCap);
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
    let penalty = if forfeited { a.late_claim_penalty(p - fee) } else { 0 };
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
    a.require_current_proof()?;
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
    a.reset_grace_clock();
    Ok(())
}

/// The legacy fill rule, kept for PerpsMarket markets only (ZKP-01 keeps new ones from being created): the current mark, if fresh and
/// observed after the request. Returns (the fill price, whether a refund forfeits the open fee). After the window a usable price expires
/// the request (fee to insurance); with no usable price the full tier comes back once the stale deadline passes.
fn legacy_open_price(
    m: &ZkMarket,
    a: &ZkAccount,
    rem: &[AccountInfo],
    clock: &Clock,
    earliest: u64,
    window_end: u64,
) -> Result<(Option<(u128, i64)>, bool)> {
    let deadline = earliest.saturating_add(m.max_mark_age_slots.saturating_mul(4));
    let mark = match fill_mark(m, rem, clock.slot, clock.unix_timestamp) {
        Ok(mk) if mk.newer_than(a.request_slot, a.closed_ts) => Some(mk.q64),
        Ok(_) => {
            require!(clock.slot >= deadline, ZkError::PriceNotNewer);
            None
        }
        // No usable price from the market's own source: the keeper retries until the deadline, then the full tier comes back. A wrong
        // price account is never this case, so a caller cannot force the refund.
        Err(e) if no_usable_price(&e, m, rem) => {
            if clock.slot < deadline {
                return Err(e);
            }
            None
        }
        Err(e) => return Err(e),
    };
    match mark {
        Some(_) if clock.slot > window_end => Ok((None, true)),
        Some(q) => Ok((Some((q, 0)), false)),
        None => Ok((None, false)),
    }
}

fn emit_private_ok(market: Pubkey, m: &ZkMarket) {
    emit!(PrivateOk { market, open_accounts: m.open_accounts, private_ok: m.open_accounts >= m.min_private_positions });
}

/// ZKP-09: tops the reserve up from insurance when LP capital falls short of it (a no-op otherwise).
fn top_up_reserve(m: &mut ZkMarket, ext: &mut ZkMarketExt) -> Result<()> {
    let d = insurance::top_up(m, ext).ok_or(ZkError::Overflow)?;
    if d > 0 {
        emit!(InsuranceTopUp { market: ext.market, amount: d });
    }
    Ok(())
}

/// ZKP-09: repays lent insurance from LP capital above the reserve, then writes off what the LP can no longer repay.
fn repay_lent_insurance(m: &mut ZkMarket, ext: &mut ZkMarketExt) {
    insurance::repay(m, ext);
    let written_off = insurance::write_off(m, ext);
    if written_off > 0 {
        emit!(InsuranceWrittenOff { market: ext.market, amount: written_off });
    }
}

/// The accounts a refund moves money between.
struct RefundAccounts<'info> {
    market: AccountInfo<'info>,
    vault: AccountInfo<'info>,
    owner_usdc: AccountInfo<'info>,
    claim: AccountInfo<'info>,
    usdc_mint: AccountInfo<'info>,
    payer: AccountInfo<'info>,
    token_program: AccountInfo<'info>,
    system_program: AccountInfo<'info>,
}

/// What a refund needs to know about the market and the owner.
struct RefundTerms {
    market_key: Pubkey,
    market_id: [u8; 4],
    market_bump: u8,
    usdc_mint: Pubkey,
    owner: Pubkey,
    claim_bump: u8,
}

/// Whether `ai` is an initialised token account of `mint` owned by `owner` that is not frozen (so a transfer into it will land).
fn usable_token_account(ai: &AccountInfo, mint: &Pubkey, owner: &Pubkey) -> bool {
    if *ai.owner != token::ID {
        return false;
    }
    let Ok(data) = ai.try_borrow_data() else { return false };
    let Ok(t) = TokenAccount::try_deserialize(&mut &data[..]) else { return false };
    t.mint == *mint && t.owner == *owner && t.state != anchor_spl::token::spl_token::state::AccountState::Frozen
}

/// ZKP-04: pays `amount` out of the vault to the owner's token account if it can take it, and otherwise to the owner's claim token
/// account (`["zkclaim", market, owner]`, authority = the market PDA), which is created on demand with `payer` paying the rent and is
/// never closed, but only when `owner_usdc` is the owner's associated token account (M4). Nothing here can fail for a reason the owner controls. The claim account is outside the vault, so the vault identity
/// (`vault = lp + insurance + escrow`) is unchanged by where the refund lands.
fn refund_to_owner_or_claim(a: &RefundAccounts, t: &RefundTerms, amount: u64) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let market_seeds: &[&[u8]] = &[ZK_MARKET_SEED, &t.market_id, &[t.market_bump]];
    let to = if usable_token_account(&a.owner_usdc, &t.usdc_mint, &t.owner) {
        a.owner_usdc.clone()
    } else {
        // M4: the claim account is the fallback only for the owner's associated token account. Any other unusable account is refused,
        // so the caller cannot steer a refund away from an owner whose token account works.
        require_keys_eq!(
            a.owner_usdc.key(),
            anchor_spl::associated_token::get_associated_token_address(&t.owner, &t.usdc_mint),
            ZkError::RefundAccountNotOwners
        );
        if *a.claim.owner != token::ID {
            let claim_seeds: &[&[u8]] = &[ZK_CLAIM_SEED, t.market_key.as_ref(), t.owner.as_ref(), &[t.claim_bump]];
            let space = TokenAccount::LEN;
            let rent = Rent::get()?.minimum_balance(space);
            // Someone may have sent lamports to the address already, which would make `create_account` fail: top up, allocate and assign.
            if a.claim.lamports() < rent {
                anchor_lang::system_program::transfer(
                    CpiContext::new(
                        a.system_program.clone(),
                        anchor_lang::system_program::Transfer { from: a.payer.clone(), to: a.claim.clone() },
                    ),
                    rent - a.claim.lamports(),
                )?;
            }
            anchor_lang::system_program::allocate(
                CpiContext::new_with_signer(
                    a.system_program.clone(),
                    anchor_lang::system_program::Allocate { account_to_allocate: a.claim.clone() },
                    &[claim_seeds],
                ),
                space as u64,
            )?;
            anchor_lang::system_program::assign(
                CpiContext::new_with_signer(
                    a.system_program.clone(),
                    anchor_lang::system_program::Assign { account_to_assign: a.claim.clone() },
                    &[claim_seeds],
                ),
                &token::ID,
            )?;
            token::initialize_account3(CpiContext::new(
                a.token_program.clone(),
                token::InitializeAccount3 { account: a.claim.clone(), mint: a.usdc_mint.clone(), authority: a.market.clone() },
            ))?;
        }
        a.claim.clone()
    };
    token::transfer(
        CpiContext::new_with_signer(
            a.token_program.clone(),
            Transfer { from: a.vault.clone(), to, authority: a.market.clone() },
            &[market_seeds],
        ),
        amount,
    )
}

/// How a pending open ended (OC-07).
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum OpenOutcome {
    Open,
    /// Opened at the fill price after the window, with its close requested in the same instruction.
    LateOpen,
    Refund,
}

/// Emitted when a pending open ends (`fill_open`, `resolve_stuck_open`). `entry_q64` is 0 for a refund.
#[event]
pub struct OpenResolved {
    pub account: Pubkey,
    pub outcome: OpenOutcome,
    pub entry_q64: u128,
}

/// Emitted when `fill_close` puts a pending Pyth close back to Open because its one target update is unusable.
#[event]
pub struct CloseReverted {
    pub account: Pubkey,
}

/// Emitted when `refund_outdated` ends a position. `amount` is what the owner got back (micro-USDC).
#[event]
pub struct OutdatedRefunded {
    pub account: Pubkey,
    pub amount: u64,
}

#[event]
pub struct InsuranceTopUp {
    pub market: Pubkey,
    pub amount: u64,
}

#[event]
pub struct InsuranceWrittenOff {
    pub market: Pubkey,
    pub amount: u64,
}

#[event]
pub struct InsuranceSweepProposed {
    pub market: Pubkey,
    pub amount: u64,
    pub eta: i64,
}

#[event]
pub struct InsuranceSwept {
    pub market: Pubkey,
    pub amount: u64,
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
pub struct DisableSession<'info> {
    pub owner: Signer<'info>,
    /// CHECK: read and written by position (`SessionHead`).
    #[account(mut)]
    pub session: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct RevokeSession<'info> {
    /// The owner or the session key.
    pub signer: Signer<'info>,
    /// CHECK: receives the rent; must be the session's owner (checked in the handler).
    #[account(mut)]
    pub owner: UncheckedAccount<'info>,
    /// CHECK: read by position and checked in the handler (`load_session_head`), then closed.
    #[account(mut)]
    pub session: UncheckedAccount<'info>,
    #[account(mut)]
    pub float_account: Box<Account<'info, TokenAccount>>,
    /// Where the rest of the float goes: a token account of the float's mint owned by the session's owner.
    #[account(mut)]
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
        mut, has_one = session_key, constraint = session.version == SESSION_VERSION @ ZkError::SessionUnknownVersion,
        seeds = [ZK_SESSION_SEED, session.owner.as_ref(), session_key.key().as_ref()], bump = session.bump
    )]
    pub session: Box<Account<'info, ZkSession>>,
    #[account(mut, seeds = [ZK_MARKET_SEED, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, ZkMarket>>,
    #[account(
        init, payer = session_key, space = 8 + ZkAccount::INIT_SPACE,
        seeds = [ZK_ACCOUNT_SEED, market.key().as_ref(), session.owner.as_ref(), &account_id.to_le_bytes()], bump
    )]
    pub account: Box<Account<'info, ZkAccount>>,
    /// The market's extension, as for `request_open`: the pause flag and the insurance the reserve is topped up from.
    #[account(mut, has_one = market, seeds = [ZK_MARKET_EXT_SEED, market.key().as_ref()], bump = ext.bump)]
    pub ext: Box<Account<'info, ZkMarketExt>>,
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
        has_one = session_key, constraint = session.version == SESSION_VERSION @ ZkError::SessionUnknownVersion,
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
        has_one = session_key, constraint = session.version == SESSION_VERSION @ ZkError::SessionUnknownVersion,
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
