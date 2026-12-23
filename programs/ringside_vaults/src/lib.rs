//! Ringside mandate vaults: pooled USDC behind one manager, who trades private positions on ringside_zk_perps
//! under public rules the chain checks before every open (docs/vaults.md).
//!
//! This is the skeleton (V PR2): the vault, its data-less authority and USDC account, shares with the same
//! virtual offset as the public perps LP, `create_vault` with a mandate and the manager's stake, deposits and
//! withdrawals at flat points, and tighten-only mandates and lower-only fees. Positions (V PR3), the public
//! mandate checks (V PR4) and epochs, fees and the floor exit (V PR5) build on it.

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};

pub mod state;

pub use state::*;

// Placeholder program id: run `anchor keys sync` with the real program keypair before the first deploy.
declare_id!("FwsZUsZt6vTCPVwj8bYFCkfEpYjTP5mWjAq86GAi5A3J");

/// Vaults are devnet-only until the outside audit: a build without `devnet` refuses `create_vault`, so no vault
/// can exist there. `vault-tests` allows it for the native program tests.
pub const VAULTS_ENABLED: bool = cfg!(any(feature = "devnet", feature = "vault-tests"));
#[cfg(all(target_os = "solana", feature = "vault-tests", not(feature = "devnet")))]
compile_error!("vault-tests is for native tests: a deployed build without devnet must refuse to create a vault");

#[program]
pub mod ringside_vaults {
    use super::*;

    /// Creates a vault with its mandate and fee terms, and takes the manager's stake as the first deposit.
    pub fn create_vault(ctx: Context<CreateVault>, vault_id: u64, mandate: Mandate, fees: FeeTerms, stake: u64) -> Result<()> {
        require!(VAULTS_ENABLED, VaultError::NotEnabled);
        require!(mandate.validate(), VaultError::BadMandate);
        require!(fees.validate(), VaultError::BadFees);
        require!(stake >= MIN_MANAGER_STAKE, VaultError::StakeTooLow);
        let now = Clock::get()?.unix_timestamp;
        let shares = shares_for(0, 0, stake).ok_or(VaultError::MathOverflow)?;
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.manager_usdc.to_account_info(),
                    to: ctx.accounts.vault_usdc.to_account_info(),
                    authority: ctx.accounts.manager.to_account_info(),
                },
            ),
            stake,
        )?;
        let v = &mut ctx.accounts.vault;
        v.manager = ctx.accounts.manager.key();
        v.vault_id = vault_id;
        v.usdc_mint = ctx.accounts.usdc_mint.key();
        v.usdc = ctx.accounts.vault_usdc.key();
        v.mandate = mandate;
        v.fees = fees;
        v.total_shares = shares;
        v.manager_shares = shares;
        v.open_positions = 0;
        v.hwm_per_share_q64 = price_per_share_q64(shares, stake);
        v.day = now.div_euclid(86_400);
        v.day_start_floor = stake;
        v.day_reopens = 0;
        v.epoch = 0;
        v.epoch_start_ts = now;
        v.status = VaultStatus::Active;
        v.created_ts = now;
        v.bump = ctx.bumps.vault;
        v.authority_bump = ctx.bumps.vault_authority;
        v.usdc_bump = ctx.bumps.vault_usdc;
        v.version = ACCOUNT_VERSION;
        let d = &mut ctx.accounts.manager_depositor;
        d.vault = v.key();
        d.wallet = v.manager;
        d.shares = shares;
        d.hwm_per_share_q64 = v.hwm_per_share_q64;
        d.bump = ctx.bumps.manager_depositor;
        d.version = ACCOUNT_VERSION;
        emit!(VaultCreated { vault: v.key(), manager: v.manager, vault_id, stake, shares });
        Ok(())
    }

    /// Deposits at a flat point, at the exact share price. Refused while positions are open (decision 2), once
    /// the vault winds down, and when it would leave the manager under 5% of shares.
    pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> {
        require!(amount > 0, VaultError::ZeroAmount);
        let v = &mut ctx.accounts.vault;
        require!(v.status == VaultStatus::Active, VaultError::WindingDown);
        require!(v.is_flat(), VaultError::NotFlat);
        let assets = ctx.accounts.vault_usdc.amount;
        mark_high_water(v, assets);
        let shares = shares_for(v.total_shares, assets, amount).ok_or(VaultError::MathOverflow)?;
        require!(shares > 0, VaultError::DustDeposit);
        let wallet = ctx.accounts.wallet.key();
        let total = v.total_shares.checked_add(shares).ok_or(VaultError::MathOverflow)?;
        let manager_shares = if wallet == v.manager { v.manager_shares.checked_add(shares).ok_or(VaultError::MathOverflow)? } else { v.manager_shares };
        require!(stake_rule_holds(total, manager_shares), VaultError::ManagerStakeRule);
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.wallet_usdc.to_account_info(),
                    to: ctx.accounts.vault_usdc.to_account_info(),
                    authority: ctx.accounts.wallet.to_account_info(),
                },
            ),
            amount,
        )?;
        v.total_shares = total;
        v.manager_shares = manager_shares;
        let d = &mut ctx.accounts.depositor;
        if d.wallet == Pubkey::default() {
            d.vault = v.key();
            d.wallet = wallet;
            d.bump = ctx.bumps.depositor;
            d.version = ACCOUNT_VERSION;
        }
        // F-V1: every deposit moves the depositor's mark to the share-weighted average of the old mark (on the
        // shares held) and the current price (on the new shares); with no shares held it restarts at the price.
        let price = price_per_share_q64(v.total_shares, assets.saturating_add(amount));
        d.hwm_per_share_q64 = weighted_hwm_q64(d.hwm_per_share_q64, d.shares, price, shares).ok_or(VaultError::MathOverflow)?;
        d.shares = d.shares.checked_add(shares).ok_or(VaultError::MathOverflow)?;
        emit!(Deposited { vault: v.key(), wallet, amount, shares });
        Ok(())
    }

    /// Withdraws at a flat point, at the exact share price. With epochs (V PR5) this becomes the queued exit at
    /// the epoch flip, and the floor exit is added for leaving while positions are open.
    pub fn withdraw(ctx: Context<Withdraw>, shares: u64) -> Result<()> {
        require!(shares > 0, VaultError::ZeroAmount);
        let wallet = ctx.accounts.wallet.key();
        let v = &mut ctx.accounts.vault;
        require!(v.is_flat(), VaultError::NotFlat);
        let d = &mut ctx.accounts.depositor;
        require!(shares <= d.shares, VaultError::InsufficientShares);
        let assets = ctx.accounts.vault_usdc.amount;
        mark_high_water(v, assets);
        let amount = assets_for(v.total_shares, assets, shares).ok_or(VaultError::MathOverflow)?;
        let total = v.total_shares - shares;
        let manager_shares = if wallet == v.manager { v.manager_shares - shares } else { v.manager_shares };
        require!(stake_rule_holds(total, manager_shares), VaultError::ManagerStakeRule);
        d.shares -= shares;
        v.total_shares = total;
        v.manager_shares = manager_shares;
        let vault_key = v.key();
        let seeds: &[&[u8]] = &[VAULT_AUTH_SEED, vault_key.as_ref(), &[v.authority_bump]];
        if amount > 0 {
            token::transfer(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.to_account_info(),
                    Transfer {
                        from: ctx.accounts.vault_usdc.to_account_info(),
                        to: ctx.accounts.wallet_usdc.to_account_info(),
                        authority: ctx.accounts.vault_authority.to_account_info(),
                    },
                    &[seeds],
                ),
                amount,
            )?;
        }
        emit!(Withdrawn { vault: vault_key, wallet, amount, shares });
        Ok(())
    }

    /// Replaces the mandate with one that is the same or tighter in every rule (decision 6).
    pub fn tighten_mandate(ctx: Context<ManagerOnly>, next: Mandate) -> Result<()> {
        let v = &mut ctx.accounts.vault;
        require!(next.validate(), VaultError::BadMandate);
        require!(v.mandate.is_tightened_by(&next), VaultError::LoosensMandate);
        v.mandate = next;
        emit!(MandateTightened { vault: v.key() });
        Ok(())
    }

    /// Replaces the fee terms with lower or equal ones (decision 5).
    pub fn lower_fees(ctx: Context<ManagerOnly>, next: FeeTerms) -> Result<()> {
        let v = &mut ctx.accounts.vault;
        require!(next.validate(), VaultError::BadFees);
        require!(v.fees.is_lowered_to(&next), VaultError::RaisesFee);
        v.fees = next;
        emit!(FeesLowered { vault: v.key(), mgmt_fee_bps_per_year: next.mgmt_fee_bps_per_year, perf_fee_bps: next.perf_fee_bps });
        Ok(())
    }
}

/// Raises the vault's high-water mark to the current share price (only ever up). Called at flat points, where
/// the USDC balance is the whole value.
fn mark_high_water(v: &mut Vault, assets: u64) {
    let p = price_per_share_q64(v.total_shares, assets);
    if p > v.hwm_per_share_q64 {
        v.hwm_per_share_q64 = p;
    }
}

#[derive(Accounts)]
#[instruction(vault_id: u64)]
pub struct CreateVault<'info> {
    #[account(mut)]
    pub manager: Signer<'info>,
    #[account(
        init, payer = manager, space = 8 + Vault::INIT_SPACE,
        seeds = [VAULT_SEED, manager.key().as_ref(), &vault_id.to_le_bytes()], bump
    )]
    pub vault: Box<Account<'info, Vault>>,
    /// CHECK: data-less program address; it owns the vault's USDC and (V PR3) its private positions.
    #[account(seeds = [VAULT_AUTH_SEED, vault.key().as_ref()], bump)]
    pub vault_authority: UncheckedAccount<'info>,
    pub usdc_mint: Account<'info, Mint>,
    #[account(
        init, payer = manager, seeds = [VAULT_USDC_SEED, vault.key().as_ref()], bump,
        token::mint = usdc_mint, token::authority = vault_authority
    )]
    pub vault_usdc: Account<'info, TokenAccount>,
    #[account(
        init, payer = manager, space = 8 + Depositor::INIT_SPACE,
        seeds = [DEPOSITOR_SEED, vault.key().as_ref(), manager.key().as_ref()], bump
    )]
    pub manager_depositor: Account<'info, Depositor>,
    #[account(mut, token::mint = usdc_mint, token::authority = manager)]
    pub manager_usdc: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Deposit<'info> {
    #[account(mut)]
    pub wallet: Signer<'info>,
    #[account(mut, seeds = [VAULT_SEED, vault.manager.as_ref(), &vault.vault_id.to_le_bytes()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [VAULT_USDC_SEED, vault.key().as_ref()], bump = vault.usdc_bump)]
    pub vault_usdc: Account<'info, TokenAccount>,
    #[account(
        init_if_needed, payer = wallet, space = 8 + Depositor::INIT_SPACE,
        seeds = [DEPOSITOR_SEED, vault.key().as_ref(), wallet.key().as_ref()], bump
    )]
    pub depositor: Account<'info, Depositor>,
    #[account(mut, token::mint = vault.usdc_mint, token::authority = wallet)]
    pub wallet_usdc: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Withdraw<'info> {
    pub wallet: Signer<'info>,
    #[account(mut, seeds = [VAULT_SEED, vault.manager.as_ref(), &vault.vault_id.to_le_bytes()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    /// CHECK: the vault's data-less authority; signs the payout.
    #[account(seeds = [VAULT_AUTH_SEED, vault.key().as_ref()], bump = vault.authority_bump)]
    pub vault_authority: UncheckedAccount<'info>,
    #[account(mut, seeds = [VAULT_USDC_SEED, vault.key().as_ref()], bump = vault.usdc_bump)]
    pub vault_usdc: Account<'info, TokenAccount>,
    #[account(
        mut, seeds = [DEPOSITOR_SEED, vault.key().as_ref(), wallet.key().as_ref()], bump = depositor.bump,
        has_one = wallet, has_one = vault
    )]
    pub depositor: Account<'info, Depositor>,
    #[account(mut, token::mint = vault.usdc_mint)]
    pub wallet_usdc: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct ManagerOnly<'info> {
    pub manager: Signer<'info>,
    #[account(
        mut, seeds = [VAULT_SEED, vault.manager.as_ref(), &vault.vault_id.to_le_bytes()], bump = vault.bump,
        has_one = manager @ VaultError::Unauthorized
    )]
    pub vault: Box<Account<'info, Vault>>,
}

#[event]
pub struct VaultCreated {
    pub vault: Pubkey,
    pub manager: Pubkey,
    pub vault_id: u64,
    pub stake: u64,
    pub shares: u64,
}

#[event]
pub struct Deposited {
    pub vault: Pubkey,
    pub wallet: Pubkey,
    pub amount: u64,
    pub shares: u64,
}

#[event]
pub struct Withdrawn {
    pub vault: Pubkey,
    pub wallet: Pubkey,
    pub amount: u64,
    pub shares: u64,
}

#[event]
pub struct MandateTightened {
    pub vault: Pubkey,
}

#[event]
pub struct FeesLowered {
    pub vault: Pubkey,
    pub mgmt_fee_bps_per_year: u16,
    pub perf_fee_bps: u16,
}
