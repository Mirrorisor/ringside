//! Ringside ZK perps: private perpetual positions, proven with Groth16 and verified on chain.
//! This module set is the skeleton: the market, funding, LP capital and proof verification.

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};

pub mod inputs;
pub mod state;
pub mod verify;
pub mod vk;
#[cfg(any(test, feature = "test-hooks"))]
pub mod testing;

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

    /// Replaces the parameters and bumps `params_version`, which invalidates every outstanding proof.
    pub fn set_params(ctx: Context<AuthorityOnly>, params: MarketParams) -> Result<()> {
        validate_params(&params)?;
        let m = &mut ctx.accounts.market;
        m.apply(&params);
        m.params_version = m.params_version.checked_add(1).ok_or(ZkError::Overflow)?;
        // New tiers or payout multiple must stay covered by LP capital.
        require!((m.lp_capital as u128) >= reserve(m), ZkError::BelowReserve);
        Ok(())
    }

    /// Permissionless: `funding_index += rate_per_hour * dt / 3600` (rate capped at the maximum).
    /// The index never decreases. Sub-unit remainders are kept by not moving the clock for a zero step.
    pub fn crank_funding(ctx: Context<CrankFunding>) -> Result<()> {
        let m = &mut ctx.accounts.market;
        let now = Clock::get()?.unix_timestamp;
        let dt = now.saturating_sub(m.last_funding_ts);
        if dt <= 0 {
            return Ok(());
        }
        let rate = m.rate_per_hour.min(m.max_rate_per_hour);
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
    ) -> Result<()> {
        let clock = Clock::get()?;
        let m = &mut ctx.accounts.market;
        require!((tier_index as usize) < m.tiers.len(), ZkError::BadTier);
        let tier = m.tiers[tier_index as usize];
        let mark = current_mark(m, ctx.remaining_accounts, clock.slot)?;
        require!(band_lo <= band_hi && band_lo <= mark && mark <= band_hi && band_hi < (1u128 << PRICE_BITS), ZkError::BadBand);
        require!(range_on_grid(m, lo, hi, mark), ZkError::BadRange);

        // Every liable account (pending ones too) counts against the cap, a superset of open ones.
        let next = m.liable_accounts.checked_add(1).ok_or(ZkError::Overflow)?;
        let need = (next as u128) * (tier as u128) * (m.max_lev as u128) * 10_000;
        require!(need <= (m.lp_capital as u128) * (m.oi_insurance_mult_bps as u128), ZkError::OiCapReached);
        m.liable_accounts = next;
        // The LP must be able to cover the maximum payout of every liable account.
        require!((m.lp_capital as u128) >= reserve(m), ZkError::BelowReserve);

        let collateral = tier.checked_sub(m.open_fee).ok_or(ZkError::BadParams)?;
        let inputs = inputs::open_inputs(&inputs::OpenPublic {
            commitment,
            c: collateral,
            band_lo,
            band_hi,
            lo,
            hi,
            fmax: fmax(m),
            maint_bps: m.maint_bps,
            max_lev: m.max_lev,
            max_notional: m.max_notional,
            account: &ctx.accounts.account.key(),
            owner: &ctx.accounts.owner.key(),
            seq: 0,
            params_version: m.params_version,
        });
        verify(&vk::OPEN_VK, &proof, &inputs)?;

        let a = &mut ctx.accounts.account;
        a.market = m.key();
        a.owner = ctx.accounts.owner.key();
        a.account_id = account_id;
        a.commitment = commitment;
        a.tier_index = tier_index;
        a.collateral = collateral;
        a.open_fee_paid = m.open_fee;
        a.params_version = m.params_version;
        a.entry_q64 = 0;
        a.funding_snapshot = 0;
        a.lo = lo;
        a.hi = hi;
        a.range_expiry = 0;
        a.out_of_range_since = 0;
        a.seq = 1;
        a.status = Status::PendingOpen;
        a.band_lo = band_lo;
        a.band_hi = band_hi;
        a.request_slot = clock.slot;
        a.close_mark_q64 = 0;
        a.close_index = 0;
        a.closed_ts = 0;
        a.bump = ctx.bumps.account;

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

    /// Permissionless, after the fill delay. Opens at the current mark if it is inside the proven band
    /// and range and the parameters are unchanged; otherwise refunds the full escrow and marks `Done`.
    pub fn fill_open(ctx: Context<FillOpen>) -> Result<()> {
        let clock = Clock::get()?;
        let m = &mut ctx.accounts.market;
        let a = &mut ctx.accounts.account;
        require!(a.status == Status::PendingOpen, ZkError::WrongStatus);
        require!(clock.slot >= a.request_slot.saturating_add(m.fill_delay_slots), ZkError::FillTooEarly);
        // A stale price errors (the keeper retries) until the stale deadline, after which the escrow
        // is refunded so the owner is never stuck behind a dead price source.
        let mark = match current_mark(m, ctx.remaining_accounts, clock.slot) {
            Ok(mark) => Some(mark),
            Err(Error::AnchorError(e)) if e.error_code_number == ERROR_CODE_OFFSET + ZkError::StaleMark as u32 => {
                let deadline = a
                    .request_slot
                    .saturating_add(m.fill_delay_slots)
                    .saturating_add(m.max_mark_age_slots.saturating_mul(4));
                require!(clock.slot >= deadline, ZkError::StaleMark);
                None
            }
            Err(e) => return Err(e),
        };
        let provable = mark.is_some_and(|mark| {
            a.params_version == m.params_version && a.band_lo <= mark && mark <= a.band_hi && a.lo <= mark && mark <= a.hi
        });
        if provable {
            let mark = mark.unwrap_or_default();
            a.entry_q64 = mark;
            a.funding_snapshot = m.funding_index;
            a.range_expiry = clock.unix_timestamp.checked_add(m.range_lifetime_secs).ok_or(ZkError::Overflow)?;
            a.out_of_range_since = 0;
            a.status = Status::Open;
            // The open fee is earned only now; a refund never touches insurance.
            m.insurance = m.insurance.checked_add(a.open_fee_paid).ok_or(ZkError::Overflow)?;
            m.open_accounts = m.open_accounts.checked_add(1).ok_or(ZkError::Overflow)?;
            emit!(PrivateOk { market: m.key(), open_accounts: m.open_accounts, private_ok: m.open_accounts >= m.min_private_positions });
            return Ok(());
        }
        // Refund exactly what was paid, fee included.
        let refund = a.collateral.checked_add(a.open_fee_paid).ok_or(ZkError::Overflow)?;
        a.status = Status::Done;
        m.liable_accounts = m.liable_accounts.checked_sub(1).ok_or(ZkError::Overflow)?;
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
    /// refresh proof cannot be replayed; it also binds the current `params_version` and funding index.
    pub fn refresh(ctx: Context<Refresh>, lo: u128, hi: u128, proof: ZkProof) -> Result<()> {
        let clock = Clock::get()?;
        let m = &ctx.accounts.market;
        let a = &mut ctx.accounts.account;
        require!(a.status == Status::Open, ZkError::WrongStatus);
        let mark = current_mark(m, ctx.remaining_accounts, clock.slot)?;
        require!(range_on_grid(m, lo, hi, mark), ZkError::BadRange);
        let inputs = inputs::refresh_inputs(&inputs::RefreshPublic {
            commitment: a.commitment,
            c: a.collateral,
            e: a.entry_q64,
            i_snap: a.funding_snapshot,
            i_now: m.funding_index,
            fmax: fmax(m),
            lo,
            hi,
            maint_bps: m.maint_bps,
            account: &a.key(),
            owner: &ctx.accounts.owner.key(),
            seq: a.seq,
            params_version: m.params_version,
        });
        verify(&vk::REFRESH_VK, &proof, &inputs)?;
        a.seq = a.seq.checked_add(1).ok_or(ZkError::Overflow)?;
        a.lo = lo;
        a.hi = hi;
        a.range_expiry = clock.unix_timestamp.checked_add(m.range_lifetime_secs).ok_or(ZkError::Overflow)?;
        a.out_of_range_since = 0;
        a.params_version = m.params_version;
        Ok(())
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
    #[account(seeds = [ZK_MARKET_SEED, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, ZkMarket>>,
    #[account(
        mut, has_one = market, has_one = owner,
        seeds = [ZK_ACCOUNT_SEED, market.key().as_ref(), account.owner.as_ref(), &account.account_id.to_le_bytes()], bump = account.bump
    )]
    pub account: Box<Account<'info, ZkAccount>>,
}

#[event]
pub struct PrivateOk {
    pub market: Pubkey,
    pub open_accounts: u32,
    pub private_ok: bool,
}

#[cfg(feature = "test-hooks")]
#[derive(Accounts)]
pub struct CheckProof<'info> {
    pub payer: Signer<'info>,
}
