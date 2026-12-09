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

#[cfg(feature = "test-hooks")]
#[derive(Accounts)]
pub struct CheckProof<'info> {
    pub payer: Signer<'info>,
}
