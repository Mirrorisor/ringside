//! Ringside perps program.
//!
//! Peer-to-pool perpetuals on every Ringside token from the moment it launches.
//! One USDC vault is the counterparty to all markets. Each market's mark price
//! is the TWAP from the token's own bonding curve, clamped to a band, and each
//! market has a hard loss budget after which it becomes reduce-only and
//! profitable positions can be auto-deleveraged.
//!
//! Contracts are quanto: PnL = notional x (mark / entry - 1), where prices are
//! in SOL per token, paid in USDC. A SOL/USD price is only used to size the
//! Tier 0 open-interest cap from the curve's SOL reserve.

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};
use ringside_launch::{raydium, Curve};

// Devnet keeps its original program ID; every other build (mainnet, native tests) uses the mainnet one.
#[cfg(feature = "devnet")]
declare_id!("DsZ69w3q25nRmAzJCRBMLbwZWN6NyVbYipTWsCAUsg1F");
#[cfg(not(feature = "devnet"))]
declare_id!("FdgkU8W4pGfMHSxbL3ZAfAVmuKkP7vRogdZuF3NzRnLw");

pub const BPS: u128 = 10_000;
pub const TWAP_WINDOW_SLOTS: u64 = 750; // ~5 minutes
pub const BAND_BPS: u128 = 1_500; // mark moves at most 15% per window
pub const FILL_DELAY_SLOTS: u64 = 2;
pub const ORDER_EXPIRY_SLOTS: u64 = 150;
/// Opening queue (PR 13, devnet only until the outside audit and a risk review):
/// increases requested during a launch's opening window fill together right
/// after its cross, at the cross price, pro rata per side under a cap.
/// Slots after the cross during which queued orders fill; later ones are refunded,
/// and new increases on the market wait while queued orders are left (bounded by this).
pub const OPENING_FILL_SLOTS: u64 = 50;
/// Each side's opening interest is capped at this share of the market's OI cap
/// at the first fill (and never above the skew cap). Equal to one account's share,
/// so a single queued order is never cut by the account cap more than by the ratio.
pub const OPENING_OI_BPS: u128 = MAX_ACCOUNT_SHARE_BPS;
/// Queued orders fill only while the mark is within this distance of the cross price.
pub const OPENING_FILL_BAND_BPS: u128 = 500;
/// A queued order's owner may cancel it only this long after requesting it: the
/// longest window (750 slots) plus the usual expiry. Before that anyone can clear it
/// through `execute_order`, which refunds it once the fill slots have passed.
pub const OPENING_CANCEL_SLOTS: u64 = 750 + ORDER_EXPIRY_SLOTS;
pub const FUNDING_SCALE: i128 = 1_000_000_000_000; // 1e12
pub const FUNDING_BASE_PER_HOUR: i128 = 500_000_000; // 0.05% at full skew
pub const FUNDING_MAX_PER_HOUR: i128 = 5_000_000_000; // 0.5%
pub const LIQ_REWARD_BPS: u128 = 100; // 1% of notional
pub const LIQ_REWARD_MAX: u64 = 500_000_000; // $500 (6 dp)
pub const MAX_ACCOUNT_SHARE_BPS: u128 = 2_000; // one account <= 20% of OI cap
pub const SOL_PRICE_MAX_AGE: i64 = 120;
/// Default Tier 0 OI cap per side as bps of virtual curve SOL: 1 x the 1% curve
/// fee. The risk model (sim/) found 3x already pays a patient attacker in a
/// quiet market. Governance can raise it with `set_risk_params`.
pub const DEFAULT_TIER0_CAP_BPS: u16 = 100;
/// The vault's net exposure (long OI - short OI) is held to 25% of the cap.
pub const DEFAULT_SKEW_CAP_BPS: u16 = 2_500;
/// Each side's open interest may reach this multiple of the market cap. The
/// vault only carries the long-short imbalance, which the skew cap still limits
/// to 25% of the cap, so balanced markets can trade twice as much at the same
/// vault risk. Replay on real launches (sim/gross_check.py): 2x doubles fees with
/// unchanged tail losses; 3x worsened the worst case under heavy one-sided demand.
pub const GROSS_CAP_MULT: u64 = 2;
/// Each market's per-side open interest is also capped at this share of LP
/// assets, whatever the pool behind it could support: the cap used to come only
/// from the market's SOL reserve, so a deep pool and a small vault allowed
/// positions far larger than the capital that pays them (review finding 1,
/// confirmed by the fuzz harness). The skew cap (25% of this) then bounds the
/// net exposure one market puts on LPs to 1.25% of LP assets per market.
pub const LP_OI_CAP_BPS: u128 = 500;
/// The vault's net exposure across all markets (`Vault.net_oi_total`) may not
/// exceed this share of LP assets: a new open that raises a market's net
/// exposure is refused above it, and an LP withdrawal that would leave less LP
/// capital than it requires is refused. (Per-market caps cannot be enumerated
/// by a withdrawal, which sees one vault, so the check is vault-wide.) 40 Tier 0
/// markets at the 1.25%-of-LP net limit each add up to exactly this.
pub const MAX_NET_UTIL_BPS: u128 = 5_000;
/// ADL requires the caller to pass every other open position of the market (so the
/// ranking is proven, not trusted) while the market has at most this many; above it
/// the old partial check applies, because that many accounts no longer fit in one
/// transaction and ADL must stay possible in a crisis.
pub const ADL_FULL_ORDER_MAX: u32 = 20;
/// Upper bound for `set_risk_params`. Devnet curves are 60x smaller (0.5
/// virtual SOL), so the devnet build allows a proportionally larger share.
#[cfg(not(feature = "devnet"))]
pub const MAX_TIER0_CAP_BPS: u16 = 1_000;
#[cfg(feature = "devnet")]
pub const MAX_TIER0_CAP_BPS: u16 = 60_000;
/// TWAP window for graduated markets, read from Raydium's observations.
pub const POOL_TWAP_SECONDS: u64 = 300;

/// Pyth pull-oracle price accounts: SOL/USD for the vault, and any feed for other programs (`read_price`).
pub mod pyth {
    use anchor_lang::prelude::*;
    pub const RECEIVER: Pubkey = pubkey!("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");
    /// 0xef0d8b6f…b56d, from pyth.network/developers/price-feed-ids
    pub const SOL_USD_FEED_ID: [u8; 32] = [
        0xef, 0x0d, 0x8b, 0x6f, 0xda, 0x2c, 0xeb, 0xa4, 0x1d, 0xa1, 0x5d, 0x40, 0x95, 0xd1, 0xda, 0x39,
        0x2a, 0x0d, 0x2f, 0x8e, 0xd0, 0xc6, 0xc7, 0xbc, 0x0f, 0x4c, 0xfa, 0xc8, 0xc2, 0x80, 0xb5, 0x6d,
    ];
    pub const PRICE_UPDATE_V2_DISC: [u8; 8] = [34, 241, 35, 99, 157, 126, 244, 205];
    /// Accept any update the vault would still treat as fresh. Pyth's sponsored
    /// Solana feeds push on a 1-minute heartbeat, so 60 s rejected late pushes.
    pub const MAX_AGE_SECONDS: i64 = super::SOL_PRICE_MAX_AGE;
    /// Refuse a price whose confidence interval is wider than 2% of it.
    pub const MAX_CONF_BPS: u128 = 200;

    /// Pyth's push oracle: the sponsored ("shard") price accounts are its PDAs, and it only ever writes an
    /// update newer than the one the account holds.
    pub const PUSH_ORACLE: Pubkey = pubkey!("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");
    /// Length of a Full-verification PriceUpdateV2 up to and including `posted_slot`.
    pub const PRICE_UPDATE_V2_MIN_LEN: usize = 133;

    /// A fully verified Pyth price for one feed, as stored in a PriceUpdateV2.
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub struct PriceUpdate {
        pub price: i64,
        pub conf: u64,
        pub exponent: i32,
        pub publish_time: i64,
        /// Solana slot the update was written to this account.
        pub posted_slot: u64,
    }

    /// Why a price account was refused: `Stale` can be cured by a newer update, `Bad` cannot.
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub enum PriceFault {
        Bad,
        Stale,
    }

    /// The push oracle's price account for `feed_id` on `shard` (seeds: shard u16 le, feed id).
    pub fn feed_account(shard: u16, feed_id: &[u8; 32]) -> Pubkey {
        Pubkey::find_program_address(&[&shard.to_le_bytes(), feed_id], &PUSH_ORACLE).0
    }

    /// Parses a PriceUpdateV2 for any feed and applies the checks every caller needs: Full verification,
    /// `feed_id`, a positive price, published at most `MAX_AGE_SECONDS` before `now` (and not more than
    /// 5 s after it), and a confidence interval no wider than `MAX_CONF_BPS` of the price.
    /// Layout: disc(8) write_authority(32) verification(1, Full=1) feed_id(32) price i64, conf u64,
    /// exponent i32, publish_time i64, prev_publish_time i64, ema_price i64, ema_conf u64, posted_slot u64.
    /// The caller checks the account's owner (and, if it pins one, its address).
    pub fn read_price(data: &[u8], feed_id: &[u8; 32], now: i64) -> core::result::Result<PriceUpdate, PriceFault> {
        if data.len() < PRICE_UPDATE_V2_MIN_LEN || data[..8] != PRICE_UPDATE_V2_DISC {
            return Err(PriceFault::Bad);
        }
        // Partial verification (variant 0) carries an extra byte; only Full is accepted.
        if data[40] != 1 {
            return Err(PriceFault::Bad);
        }
        let o = 41;
        if data[o..o + 32] != feed_id[..] {
            return Err(PriceFault::Bad);
        }
        let u8s = |a: usize| -> [u8; 8] { data[a..a + 8].try_into().unwrap() };
        let u = PriceUpdate {
            price: i64::from_le_bytes(u8s(o + 32)),
            conf: u64::from_le_bytes(u8s(o + 40)),
            exponent: i32::from_le_bytes(data[o + 48..o + 52].try_into().unwrap()),
            publish_time: i64::from_le_bytes(u8s(o + 52)),
            posted_slot: u64::from_le_bytes(u8s(o + 84)),
        };
        if u.price <= 0 {
            return Err(PriceFault::Bad);
        }
        if now.saturating_sub(u.publish_time) > MAX_AGE_SECONDS || u.publish_time > now.saturating_add(5) {
            return Err(PriceFault::Stale);
        }
        if (u.conf as u128) * 10_000 > (u.price as u128) * MAX_CONF_BPS {
            return Err(PriceFault::Bad);
        }
        Ok(u)
    }

    /// Parses a PriceUpdateV2 and returns (SOL/USD with 6 decimals, publish time).
    pub fn read_sol_usd(data: &[u8], now: i64) -> Result<(u64, i64)> {
        let u = read_price(data, &SOL_USD_FEED_ID, now).map_err(|f| match f {
            PriceFault::Bad => error!(super::PerpsError::BadOracle),
            PriceFault::Stale => error!(super::PerpsError::StaleSolPrice),
        })?;
        let shift = 6 + u.exponent;
        let e6 = if shift >= 0 {
            (u.price as u128).checked_mul(10u128.checked_pow(shift as u32).ok_or(super::PerpsError::BadOracle)?)
        } else {
            10u128.checked_pow((-shift) as u32).map(|d| (u.price as u128) / d).or(Some(0))
        }
        .ok_or(super::PerpsError::BadOracle)?;
        require!(e6 > 0 && e6 < u64::MAX as u128, super::PerpsError::BadOracle);
        Ok((e6 as u64, u.publish_time))
    }
}

pub const SEED_VAULT: &[u8] = b"vault";
pub const SEED_VAULT_USDC: &[u8] = b"vault_usdc";
pub const SEED_MARKET: &[u8] = b"market";
pub const SEED_POSITION: &[u8] = b"position";
pub const SEED_ORDER: &[u8] = b"order";
pub const SEED_LP: &[u8] = b"lp";
pub const SEED_WITHDRAWAL: &[u8] = b"withdrawal";
pub const SEED_REGISTRY: &[u8] = b"registry";
pub const SEED_RETIRED: &[u8] = b"retired";
pub const SEED_TREASURY: &[u8] = b"treasury";
/// LP withdrawals wait this long after the request, still sharing the vault's
/// PnL, so an LP can't exit ahead of losses that are about to be realised.
#[cfg(not(feature = "devnet"))]
pub const WITHDRAW_DELAY_SECONDS: i64 = 24 * 3_600;
#[cfg(feature = "devnet")]
pub const WITHDRAW_DELAY_SECONDS: i64 = 120;
/// After cancelling a withdrawal request (or letting one expire unclaimed) an
/// LP can't request again for this long, so cancel and re-request can't keep a
/// claimable exit open half of the time.
#[cfg(not(feature = "devnet"))]
pub const WITHDRAWAL_RECANCEL_COOLDOWN: i64 = 24 * 3_600;
#[cfg(feature = "devnet")]
pub const WITHDRAWAL_RECANCEL_COOLDOWN: i64 = 120;
/// An unlocked withdrawal request can be completed only this long after it
/// unlocks. After that it has expired: it must be requested again (which
/// restarts the delay), so an LP can't keep an always-open exit.
#[cfg(not(feature = "devnet"))]
pub const WITHDRAWAL_WINDOW_SECONDS: i64 = 24 * 3_600;
#[cfg(feature = "devnet")]
pub const WITHDRAWAL_WINDOW_SECONDS: i64 = 600;
/// Virtual shares and assets in every share/asset conversion (ERC-4626 style
/// offset): the first share is never worth more than a sliver, so donating USDC
/// to an empty or tiny vault cannot make later deposits round to nothing.
pub const VIRTUAL_SHARES: u128 = 1_000;
pub const VIRTUAL_ASSETS: u128 = 1;
/// A market in ADL mode leaves it once its net trader profit is back under this
/// share of its budget (the budget itself flips it on, so this is hysteresis).
pub const ADL_CLEAR_BPS: i128 = 8_000;
/// At most this many Tier 0 markets live at once: 40 x 0.25% budget = 10% of the vault.
pub const DEFAULT_MAX_LIVE_TIER0: u32 = 40;
/// Length of the volume window (~7 days) a Tier 0 market must stay quiet for to be retired.
pub const RETIRE_IDLE_SLOTS: u64 = 7 * 24 * 3_600 * 1_000 / 400;
/// A Tier 0 market can be retired when the curve's volume over the window is below
/// this, measured in growth of `Curve.creator_fees_locked` (the 80% of the creator
/// fee, which every curve trade adds to and nothing but a forfeit or a post-sellout
/// claim lowers). At the 30 bps creator fee that is 5 SOL of gross curve volume
/// (5e9 x 30 / 10_000 x 80% = 12e6). Devnet curves are 60x smaller (0.5 virtual SOL).
#[cfg(not(feature = "devnet"))]
pub const RETIRE_MAX_VOLUME_FEES: u64 = 12_000_000;
#[cfg(feature = "devnet")]
pub const RETIRE_MAX_VOLUME_FEES: u64 = 200_000;

#[derive(Clone, Copy)]
pub struct TierParams {
    pub max_leverage: u128,
    pub maintenance_bps: u128,
    pub fee_bps: u128,
    pub budget_bps: u128,
}

pub fn tier_params(tier: u8) -> TierParams {
    match tier {
        0 => TierParams { max_leverage: 2, maintenance_bps: 2_000, fee_bps: 30, budget_bps: 25 },
        1 => TierParams { max_leverage: 5, maintenance_bps: 800, fee_bps: 15, budget_bps: 100 },
        _ => TierParams { max_leverage: 10, maintenance_bps: 400, fee_bps: 8, budget_bps: 300 },
    }
}

#[program]
pub mod ringside_perps {
    use super::*;

    pub fn initialize_vault(ctx: Context<InitializeVault>, price_authority: Pubkey) -> Result<()> {
        let v = &mut ctx.accounts.vault;
        v.authority = ctx.accounts.authority.key();
        v.price_authority = price_authority;
        v.usdc_mint = ctx.accounts.usdc_mint.key();
        v.total_shares = 0;
        v.trader_collateral = 0;
        v.reserved = 0;
        v.protocol_fees = 0;
        v.sol_usd_e6 = 0;
        v.sol_usd_ts = 0;
        v.tier0_cap_bps = DEFAULT_TIER0_CAP_BPS;
        v.skew_cap_bps = DEFAULT_SKEW_CAP_BPS;
        v.paused = false;
        v.bump = ctx.bumps.vault;
        v.net_oi_total = 0;
        v.unrealised_profit = 0;
        v.lp_needed_sweep = 0;
        v.lp_needed_checked = 0;
        v.lp_needed_epoch = 0;
        Ok(())
    }

    pub fn set_risk_params(ctx: Context<AdminVault>, tier0_cap_bps: u16, skew_cap_bps: u16) -> Result<()> {
        require!(tier0_cap_bps > 0 && tier0_cap_bps <= MAX_TIER0_CAP_BPS && skew_cap_bps > 0 && skew_cap_bps <= 10_000, PerpsError::BadArgs);
        ctx.accounts.vault.tier0_cap_bps = tier0_cap_bps;
        ctx.accounts.vault.skew_cap_bps = skew_cap_bps;
        Ok(())
    }

    /// Permissionless: copies Pyth's SOL/USD into the vault after checking the
    /// account owner, feed id, full verification, age (120 s, the vault's own limit) and confidence (2%).
    /// Older prices than the stored one are ignored.
    pub fn refresh_sol_price(ctx: Context<RefreshSolPrice>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let (price_e6, ts) = pyth::read_sol_usd(&ctx.accounts.price_update.try_borrow_data()?, now)?;
        let v = &mut ctx.accounts.vault;
        if ts > v.sol_usd_ts {
            v.sol_usd_e6 = price_e6;
            v.sol_usd_ts = ts;
        }
        Ok(())
    }

    /// Admin: who may push a SOL price by hand. On mainnet set this to a key
    /// nobody holds, so only Pyth can move the price.
    /// Admin handover, step 1: the current authority names its successor
    /// (on mainnet, the Squads multisig vault). Nothing changes until step 2.
    pub fn propose_authority(ctx: Context<ProposeAuthority>, new_authority: Pubkey) -> Result<()> {
        let p = &mut ctx.accounts.pending;
        p.new_authority = new_authority;
        p.bump = ctx.bumps.pending;
        emit!(AuthorityProposed { new_authority });
        Ok(())
    }

    /// Step 2: the successor signs to accept, so a typo can't hand the
    /// protocol to a key nobody holds.
    pub fn accept_authority(ctx: Context<AcceptAuthority>) -> Result<()> {
        require_keys_eq!(ctx.accounts.pending.new_authority, ctx.accounts.new_authority.key(), PerpsError::NotPendingAuthority);
        ctx.accounts.vault.authority = ctx.accounts.new_authority.key();
        emit!(AuthorityAccepted { authority: ctx.accounts.new_authority.key() });
        Ok(())
    }

    pub fn set_price_authority(ctx: Context<AdminVault>, price_authority: Pubkey) -> Result<()> {
        ctx.accounts.vault.price_authority = price_authority;
        Ok(())
    }

    /// Fallback price push by the price authority (devnet; disabled on mainnet
    /// by setting the authority to an unheld key).
    pub fn set_sol_price(ctx: Context<SetSolPrice>, price_e6: u64) -> Result<()> {
        require!(price_e6 > 0, PerpsError::BadPrice);
        let v = &mut ctx.accounts.vault;
        v.sol_usd_e6 = price_e6;
        v.sol_usd_ts = Clock::get()?.unix_timestamp;
        Ok(())
    }

    /// Admin: pauses or resumes new risk. While paused: no new or larger
    /// positions (`request_order` increase, and `execute_order` refunds queued
    /// increases), no LP deposits (`deposit_liquidity`, `deposit_to_treasury`).
    /// Still allowed: close and reduce orders, cancel_order, liquidations, ADL,
    /// every LP withdrawal step, funding and band cranks, price refreshes,
    /// fee claims and compounding, market admin and graduation.
    pub fn set_paused(ctx: Context<AdminVault>, paused: bool) -> Result<()> {
        ctx.accounts.vault.paused = paused;
        emit!(PausedSet { paused });
        Ok(())
    }

    pub fn deposit_liquidity(ctx: Context<Liquidity>, amount: u64) -> Result<()> {
        require!(!ctx.accounts.vault.paused, PerpsError::Paused);
        require!(amount > 0, PerpsError::ZeroAmount);
        require_upnl_checkpoint(&ctx.accounts.vault, ctx.remaining_accounts, Clock::get()?.slot)?;
        let assets = lp_assets(&ctx.accounts.vault, ctx.accounts.vault_usdc.amount);
        let v = &mut ctx.accounts.vault;
        let shares = shares_for(v, assets, amount)?;
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.owner_usdc.to_account_info(),
                    to: ctx.accounts.vault_usdc.to_account_info(),
                    authority: ctx.accounts.owner.to_account_info(),
                },
            ),
            amount,
        )?;
        v.total_shares += shares;
        let lp = &mut ctx.accounts.lp;
        lp.owner = ctx.accounts.owner.key();
        lp.shares += shares;
        lp.bump = ctx.bumps.lp;
        Ok(())
    }

    /// Step 1 of a withdrawal: moves shares out of the LP account into a
    /// request that unlocks after WITHDRAW_DELAY_SECONDS. The shares stay in
    /// total_shares, so they keep sharing the vault's PnL until paid out.
    /// Adding to an open request, or requesting again after one expired,
    /// restarts its timer and re-records the share price: the whole request is
    /// then paid at the lower of that price and the price at completion.
    pub fn request_withdrawal(ctx: Context<RequestWithdrawal>, shares: u64) -> Result<()> {
        require!(shares > 0 && shares <= ctx.accounts.lp.shares, PerpsError::ZeroAmount);
        let now = Clock::get()?.unix_timestamp;
        let assets = lp_assets(&ctx.accounts.vault, ctx.accounts.vault_usdc.amount);
        let total_shares = ctx.accounts.vault.total_shares;
        ctx.accounts.lp.shares -= shares;
        let r = &mut ctx.accounts.request;
        // Cooldown after a cancel, or after a request expired unclaimed (counts as a cancel at its expiry).
        let since = if r.shares == 0 {
            Some(r.cancel_ts)
        } else {
            let expiry = r.unlock_ts.saturating_add(WITHDRAWAL_WINDOW_SECONDS);
            (now > expiry).then_some(expiry)
        };
        if let Some(t) = since {
            require!(now >= t.saturating_add(WITHDRAWAL_RECANCEL_COOLDOWN), PerpsError::WithdrawalCooldown);
        }
        r.owner = ctx.accounts.owner.key();
        r.shares += shares;
        r.unlock_ts = now + WITHDRAW_DELAY_SECONDS;
        r.request_assets = assets;
        r.request_total_shares = total_shares;
        r.bump = ctx.bumps.request;
        emit!(WithdrawalRequested { owner: r.owner, shares: r.shares, unlock_ts: r.unlock_ts });
        Ok(())
    }

    /// Puts a pending request's shares back in the LP account. The request
    /// account stays (empty) to remember when it was cancelled: the next
    /// request must wait WITHDRAWAL_RECANCEL_COOLDOWN.
    pub fn cancel_withdrawal(ctx: Context<CancelWithdrawal>) -> Result<()> {
        let r = &mut ctx.accounts.request;
        require!(r.shares > 0, PerpsError::ZeroAmount);
        ctx.accounts.lp.shares += r.shares;
        r.shares = 0;
        r.cancel_ts = Clock::get()?.unix_timestamp;
        Ok(())
    }

    /// Step 2: once unlocked, and for WITHDRAWAL_WINDOW_SECONDS after that,
    /// pays the request's shares at the LOWER of the vault's value per share
    /// when requested and now. A later gain stays with the remaining LPs, a
    /// later loss is borne by the leaver. Requests resized from the old layout
    /// have no recorded price and are paid at the current one.
    pub fn withdraw_liquidity(ctx: Context<CompleteWithdrawal>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let r = &ctx.accounts.request;
        let shares = r.shares;
        require!(now >= r.unlock_ts, PerpsError::WithdrawalLocked);
        require!(now <= r.unlock_ts.saturating_add(WITHDRAWAL_WINDOW_SECONDS), PerpsError::WithdrawalExpired);
        require!(shares > 0, PerpsError::ZeroAmount);
        require_upnl_checkpoint(&ctx.accounts.vault, ctx.remaining_accounts, Clock::get()?.slot)?;
        let assets = lp_assets(&ctx.accounts.vault, ctx.accounts.vault_usdc.amount);
        let mut amount = assets_for_shares(shares, assets, ctx.accounts.vault.total_shares)?;
        if r.request_total_shares > 0 {
            amount = amount.min(assets_for_shares(shares, r.request_assets, r.request_total_shares)?);
        }
        // LPs can't leave the open interest unbacked: what remains (valued net of open winners' profit,
        // `lp_assets`) must still cover it under the limits opens and ADL use (F1): the vault-wide net
        // limit, and every market's per-side cap, realised budget and unrealised-profit guard (`lp_needed`).
        let remaining = assets.saturating_sub(amount);
        require!(net_within_lp(ctx.accounts.vault.net_oi_total, remaining), PerpsError::OiUtilization);
        require!(remaining >= withdrawal_lp_needed(&ctx.accounts.vault, ctx.remaining_accounts)?, PerpsError::OiUtilization);
        ctx.accounts.vault.total_shares -= shares;
        pay_from_vault(&ctx.accounts.vault, &ctx.accounts.vault_usdc, &ctx.accounts.owner_usdc, &ctx.accounts.token_program, amount)?;
        Ok(())
    }

    /// Permissionless: opens a Tier 0 market for any Ringside curve.
    pub fn create_market(ctx: Context<CreateMarket>) -> Result<()> {
        let clock = Clock::get()?;
        let curve = &ctx.accounts.curve;
        require!(!curve.complete, PerpsError::CurveGraduated);
        // A market made during the opening window takes queued orders only
        // (`request_opening_order`) and re-anchors at the cross price once the cross
        // happens (`anchor_at_cross`), so it never trades at the launch price.
        let in_window = curve.opening_status == ringside_launch::OPENING_WINDOW;
        let reg = &mut ctx.accounts.registry;
        if reg.max_live_tier0 == 0 {
            reg.max_live_tier0 = DEFAULT_MAX_LIVE_TIER0;
            reg.bump = ctx.bumps.registry;
        }
        require!(reg.live_tier0 < reg.max_live_tier0, PerpsError::MarketLimit);
        reg.live_tier0 += 1;
        let m = &mut ctx.accounts.market;
        m.mint = curve.mint;
        m.curve = curve.key();
        m.creator = curve.creator;
        m.tier = 0;
        m.created_slot = clock.slot;
        m.oi_long = 0;
        m.oi_short = 0;
        m.oi_cap_override = 0;
        m.funding_index = 0;
        m.last_funding_ts = clock.unix_timestamp;
        m.band_anchor_q64 = band_anchor_at_create(curve, clock.slot);
        m.band_anchor_slot = clock.slot;
        m.trader_net_pnl = 0;
        m.insurance = 0;
        m.creator_fees = 0;
        m.creator_fees_locked = 0;
        m.pool = Pubkey::default();
        m.grad_price_q64 = 0;
        m.vol_snap_slot = clock.slot;
        m.vol_snap_fees = curve.creator_fees_locked;
        m.opening_end_slot = if in_window { curve.window_end_slot } else { 0 };
        m.open_positions = 0;
        m.units_long = 0;
        m.units_short = 0;
        m.upnl_snap = 0;
        m.reduce_only = false;
        m.adl_mode = false;
        m.bump = ctx.bumps.market;
        emit!(MarketCreated { mint: m.mint, slot: clock.slot });
        Ok(())
    }

    /// Step 1 of a trade: escrow collateral and record the request.
    /// A keeper fills it at the first mark at least FILL_DELAY_SLOTS later.
    pub fn request_order(ctx: Context<RequestOrder>, args: OrderArgs) -> Result<()> {
        require!(args.side <= 1 && args.kind <= 1, PerpsError::BadArgs);
        // Every order carries a price bound: an unbounded order could be filled
        // by anyone at whatever price the market shows at that moment.
        require!(args.acceptable_price_q64 > 0, PerpsError::AcceptablePriceRequired);
        let slot = Clock::get()?.slot;
        // During the opening window an increase goes through `request_opening_order`.
        require!(args.kind != ORDER_INCREASE || slot >= ctx.accounts.market.opening_end_slot, PerpsError::UseOpeningQueue);

        if args.kind == ORDER_INCREASE {
            require!(!ctx.accounts.vault.paused, PerpsError::Paused);
            require!(args.size_usd > 0 && args.collateral > 0, PerpsError::ZeroAmount);
            require!(!ctx.accounts.market.reduce_only, PerpsError::ReduceOnly);
            token::transfer(
                CpiContext::new(
                    ctx.accounts.token_program.to_account_info(),
                    Transfer {
                        from: ctx.accounts.owner_usdc.to_account_info(),
                        to: ctx.accounts.vault_usdc.to_account_info(),
                        authority: ctx.accounts.owner.to_account_info(),
                    },
                ),
                args.collateral,
            )?;
            ctx.accounts.vault.trader_collateral += args.collateral;
        } else {
            require!(ctx.accounts.position.size_usd > 0, PerpsError::NoPosition);
        }

        let p = &mut ctx.accounts.position;
        if p.owner == Pubkey::default() {
            p.owner = ctx.accounts.owner.key();
            p.market = ctx.accounts.market.key();
            p.side = args.side;
            p.bump = ctx.bumps.position;
        }

        let o = &mut ctx.accounts.order;
        o.owner = ctx.accounts.owner.key();
        o.market = ctx.accounts.market.key();
        o.side = args.side;
        o.kind = args.kind;
        o.collateral = if args.kind == ORDER_INCREASE { args.collateral } else { 0 };
        o.size_usd = args.size_usd;
        o.acceptable_price_q64 = args.acceptable_price_q64;
        o.request_slot = slot;
        o.bump = ctx.bumps.order;
        o.rent_payer = ctx.accounts.payer.key();
        o.opening = false;
        Ok(())
    }

    /// Opening queue (PR 13): an increase requested during the launch's opening
    /// window. Its collateral is escrowed now; it fills right after the cross at the
    /// cross price, pro rata with the other queued orders on its side under the
    /// side's opening cap (`execute_order`). Public orders only: private (ZK)
    /// markets have no queue.
    pub fn request_opening_order(ctx: Context<RequestOpeningOrder>, args: OrderArgs) -> Result<()> {
        require!(args.side <= 1 && args.kind == ORDER_INCREASE, PerpsError::BadArgs);
        require!(args.acceptable_price_q64 > 0, PerpsError::AcceptablePriceRequired);
        require!(args.size_usd > 0 && args.collateral > 0, PerpsError::ZeroAmount);
        let slot = Clock::get()?.slot;
        let m = &mut ctx.accounts.market;
        require!(slot < m.opening_end_slot, PerpsError::OpeningQueueClosed);
        require!(!ctx.accounts.vault.paused, PerpsError::Paused);
        require!(!m.reduce_only, PerpsError::ReduceOnly);
        // Size counts toward the side's pro-rata total, so it has to be backed now:
        // within the tier's leverage on the escrowed collateral.
        require!((args.collateral as u128) * tier_params(m.tier).max_leverage >= args.size_usd as u128, PerpsError::Leverage);
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.owner_usdc.to_account_info(),
                    to: ctx.accounts.vault_usdc.to_account_info(),
                    authority: ctx.accounts.owner.to_account_info(),
                },
            ),
            args.collateral,
        )?;
        ctx.accounts.vault.trader_collateral += args.collateral;
        let side = args.side as usize;
        m.queued_usd[side] = m.queued_usd[side].saturating_add(args.size_usd);
        m.queued_orders += 1;

        let p = &mut ctx.accounts.position;
        if p.owner == Pubkey::default() {
            p.owner = ctx.accounts.owner.key();
            p.market = m.key();
            p.side = args.side;
            p.bump = ctx.bumps.position;
        }
        let o = &mut ctx.accounts.order;
        o.owner = ctx.accounts.owner.key();
        o.market = m.key();
        o.side = args.side;
        o.kind = ORDER_INCREASE;
        o.collateral = args.collateral;
        o.size_usd = args.size_usd;
        o.acceptable_price_q64 = args.acceptable_price_q64;
        o.request_slot = slot;
        o.bump = ctx.bumps.order;
        o.rent_payer = ctx.accounts.payer.key();
        o.opening = true;
        emit!(OpeningOrderQueued { owner: o.owner, market: o.market, side: o.side, size_usd: o.size_usd, collateral: o.collateral });
        Ok(())
    }

    /// Owner can reclaim escrowed collateral from an order no keeper filled.
    pub fn cancel_order(ctx: Context<CancelOrder>) -> Result<()> {
        let slot = Clock::get()?.slot;
        let o = &ctx.accounts.order;
        // A queued order is part of its side's pro-rata total until it is filled or
        // refunded, so its owner can't pull it out around the cross.
        let wait = if o.opening { OPENING_CANCEL_SLOTS } else { ORDER_EXPIRY_SLOTS };
        require!(slot >= o.request_slot + wait, PerpsError::NotExpired);
        let amount = ctx.accounts.order.collateral;
        if amount > 0 {
            ctx.accounts.vault.trader_collateral -= amount;
            pay_from_vault(&ctx.accounts.vault, &ctx.accounts.vault_usdc, &ctx.accounts.owner_usdc, &ctx.accounts.token_program, amount)?;
        }
        Ok(())
    }

    /// Step 2: keeper fills an order at the delayed, banded TWAP mark.
    pub fn execute_order(ctx: Context<ExecuteOrder>) -> Result<()> {
        let clock = Clock::get()?;
        let order = &ctx.accounts.order;
        require!(clock.slot >= order.request_slot + FILL_DELAY_SLOTS, PerpsError::TooEarly);
        let cross_slot = ctx.accounts.curve.opened_slot;
        let expired = if order.opening {
            // A queued order waits for the cross, then has OPENING_FILL_SLOTS to fill.
            require!(ctx.accounts.curve.opening_status == ringside_launch::OPENING_CROSSED, PerpsError::OpeningNotCrossed);
            // Every way out of this call (fill or refund) closes the order.
            ctx.accounts.market.queued_orders = ctx.accounts.market.queued_orders.saturating_sub(1);
            clock.slot >= cross_slot + OPENING_FILL_SLOTS
        } else {
            clock.slot >= order.request_slot + ORDER_EXPIRY_SLOTS
        };
        if expired {
            // An expired order is never filled: the price it was placed against is
            // stale, and a late fill would let anyone choose the moment. Anyone may
            // clear it, and the escrow always goes back to the owner (cancel_order
            // is the owner's own route to the same refund).
            let vault = &mut ctx.accounts.vault;
            refund_order(vault, order, &ctx.accounts.vault_usdc, &ctx.accounts.owner_usdc, &ctx.accounts.token_program, REJECT_EXPIRED)?;
            return Ok(());
        }
        let vault_balance = ctx.accounts.vault_usdc.amount;
        let lp_value = lp_assets(&ctx.accounts.vault, vault_balance);

        // Paused (after the expiry check above, so an expired order still reports as
        // expired): an increase queued before the pause is refunded, not filled.
        if order.kind == ORDER_INCREASE && ctx.accounts.vault.paused {
            let vault = &mut ctx.accounts.vault;
            refund_order(vault, order, &ctx.accounts.vault_usdc, &ctx.accounts.owner_usdc, &ctx.accounts.token_program, REJECT_PAUSED)?;
            return Ok(());
        }

        // A market exists only for a curve without a window or after its cross, so this
        // is a guard, not a path: no increase fills at a launch price nobody can trade at.
        require!(
            order.kind != ORDER_INCREASE || ctx.accounts.curve.opening_status != ringside_launch::OPENING_WINDOW,
            PerpsError::OpeningNotCrossed
        );
        let market = &mut ctx.accounts.market;
        // New increases wait while the opening queue fills, so they can't take its room.
        require!(
            order.opening || order.kind != ORDER_INCREASE || !opening_queue_busy(market, &ctx.accounts.curve, clock.slot),
            PerpsError::OpeningQueueBusy
        );
        anchor_at_cross(market, &ctx.accounts.curve);
        let view = price_view(market, &ctx.accounts.curve, ctx.remaining_accounts, clock.slot, clock.unix_timestamp)?;
        accrue_funding(market, &ctx.accounts.vault, view.sol_reserve, clock.unix_timestamp)?;
        let (mark, clamped) = mark_price(market, &view, clock.slot);
        let tp = tier_params(market.tier);
        let pos = &mut ctx.accounts.position;
        let vault = &mut ctx.accounts.vault;
        let is_long = order.side == SIDE_LONG;
        let px = if order.opening {
            // Every queued order fills at the one price the batch discovered.
            let cross = ctx.accounts.curve.cross_price_q64();
            if !within_bps(mark, cross, OPENING_FILL_BAND_BPS) {
                refund_order(vault, order, &ctx.accounts.vault_usdc, &ctx.accounts.owner_usdc, &ctx.accounts.token_program, REJECT_PRICE)?;
                return Ok(());
            }
            if !market.opening_set {
                // First queued fill: fix each side's fill ratio from the queue totals and
                // the caps now, so the order the keeper fills them in changes nothing.
                let lp_value = lp_assets(vault, ctx.accounts.vault_usdc.amount);
                let cap = oi_cap(market, vault, view.sol_reserve, clock.unix_timestamp)?.min(lp_oi_cap(lp_value));
                let side_cap = opening_side_cap(cap, vault.skew_cap_bps);
                market.opening_fill_bps = [opening_fill_bps(side_cap, market.queued_usd[0]), opening_fill_bps(side_cap, market.queued_usd[1])];
                market.opening_set = true;
                emit!(OpeningFillSet {
                    market: market.key(),
                    price_q64: cross,
                    queued_long_usd: market.queued_usd[0],
                    queued_short_usd: market.queued_usd[1],
                    fill_bps_long: market.opening_fill_bps[0],
                    fill_bps_short: market.opening_fill_bps[1],
                });
            }
            cross
        } else {
            execution_price(mark, view.spot, is_long, order.kind == ORDER_INCREASE)
        };

        // Always bounded: request_order refuses a zero price.
        let within = if (order.kind == ORDER_INCREASE) == is_long {
            px <= order.acceptable_price_q64
        } else {
            px >= order.acceptable_price_q64
        };
        if !within {
            // Refund instead of failing so the keeper can always clear the queue.
            refund_order(vault, order, &ctx.accounts.vault_usdc, &ctx.accounts.owner_usdc, &ctx.accounts.token_program, REJECT_PRICE)?;
            return Ok(());
        }
        // A graduated pool has no price history yet: it is priced at the curve's
        // final price, which is fine for closing but not for taking on new risk.
        if order.kind == ORDER_INCREASE && view.warming {
            refund_order(vault, order, &ctx.accounts.vault_usdc, &ctx.accounts.owner_usdc, &ctx.accounts.token_program, REJECT_WARMUP)?;
            return Ok(());
        }

        if order.kind == ORDER_INCREASE {
            // A sold-out curve trades again once its market has graduated to the pool price.
            require!(!market.reduce_only && !clamped && (market.tier >= 1 || !ctx.accounts.curve.complete), PerpsError::ReduceOnly);
            // Volatility guard (see docs/vol-risk.md, on-chain subset): while the TWAP has moved far from its reference of 5-10 minutes ago,
            // new risk gets smaller caps, lower leverage and a fee surcharge. Closes never do.
            roll_vol_ref(market, view.twap, clock.slot);
            let vp = vol_params(vol_level(view.twap, vol_baseline(market, view.twap)));
            let cap = oi_cap(market, vault, view.sol_reserve, clock.unix_timestamp)?.min(lp_oi_cap(lp_value));
            let cap = (cap as u128 * vp.cap_bps / BPS) as u64;
            // A queued order fills at its side's ratio, and never past one account's share
            // of the cap; the collateral that isn't used goes back to its owner.
            let (size_usd, collateral) = if order.opening {
                let room = ((cap as u128) * MAX_ACCOUNT_SHARE_BPS / BPS) as u64;
                opening_fill(order.size_usd, order.collateral, market.opening_fill_bps[order.side as usize], room.saturating_sub(pos.size_usd))
            } else {
                (order.size_usd, order.collateral)
            };
            if size_usd == 0 {
                refund_order(vault, order, &ctx.accounts.vault_usdc, &ctx.accounts.owner_usdc, &ctx.accounts.token_program, REJECT_OPENING_CAP)?;
                return Ok(());
            }
            let fee = mul_bps(size_usd, tp.fee_bps + vp.fee_surcharge_bps);
            // F2: collateral that can't even pay the open fee is refunded, not an arithmetic abort that
            // would block the keeper until the order expires. Checked before anything is realised.
            let owed_now = if pos.size_usd > 0 { funding_owed(pos, market.funding_index) } else { 0 };
            if (pos.collateral as i128) - owed_now + (collateral as i128) < fee as i128 {
                refund_order(vault, order, &ctx.accounts.vault_usdc, &ctx.accounts.owner_usdc, &ctx.accounts.token_program, REJECT_COLLATERAL)?;
                return Ok(());
            }
            let unused = order.collateral - collateral;
            if unused > 0 {
                vault.trader_collateral -= unused;
                pay_from_vault(vault, &ctx.accounts.vault_usdc, &ctx.accounts.owner_usdc, &ctx.accounts.token_program, unused)?;
            }
            // Realise funding into collateral before changing size.
            if pos.size_usd > 0 {
                let owed = funding_owed(pos, market.funding_index);
                pos.collateral = apply_signed(pos.collateral, -owed)?;
                vault.trader_collateral = apply_signed(vault.trader_collateral, -owed)?;
            }
            let new_collateral = pos.collateral + collateral - fee;
            let new_size = pos.size_usd + size_usd;
            require!((new_collateral as u128) * tp.max_leverage.min(vp.max_leverage) >= new_size as u128, PerpsError::Leverage);

            let side_oi = if is_long { market.oi_long } else { market.oi_short };
            require!(side_oi + size_usd <= cap.saturating_mul(GROSS_CAP_MULT), PerpsError::OiCap);
            require!((new_size as u128) * BPS <= (cap as u128) * MAX_ACCOUNT_SHARE_BPS, PerpsError::AccountCap);
            let delta = if is_long { size_usd as i128 } else { -(size_usd as i128) };
            let net_after = market.oi_long as i128 - market.oi_short as i128 + delta;
            // An order that reduces the net exposure is never refused for it, even when a tightened
            // cap (volatility guard, small vault) leaves the market above the skew limit.
            let net_before = (market.oi_long as i128 - market.oi_short as i128).unsigned_abs();
            require!(net_after.unsigned_abs() <= net_before || net_after.unsigned_abs() * BPS <= (cap as u128) * vault.skew_cap_bps as u128, PerpsError::SkewCap);

            let (old_size, old_entry, net0) = (pos.size_usd, pos.entry_price_q64, net_oi(market));
            pos.entry_price_q64 = if pos.size_usd == 0 {
                px
            } else {
                let units = ((pos.size_usd as u128) << 64) / pos.entry_price_q64 + ((size_usd as u128) << 64) / px;
                // F3: dust sizes at a high price floor both terms to 0: no average to take, use the fill price.
                if units == 0 { px } else { ((new_size as u128) << 64) / units }
            };
            pos.size_usd = new_size;
            pos.collateral = new_collateral;
            pos.funding_snapshot = market.funding_index;
            pos.opened_slot = clock.slot;
            if is_long { market.oi_long += size_usd } else { market.oi_short += size_usd }
            sync_position(vault, market, order.side, (old_size, old_entry), (pos.size_usd, pos.entry_price_q64), net0);
            // Only an open that adds net exposure is gated; one that reduces it never is.
            require!(net_oi(market) <= net0 || net_within_lp(vault.net_oi_total, lp_value), PerpsError::OiUtilization);

            vault.trader_collateral -= fee;
            distribute_fee(vault, market, fee, &ctx.accounts.vault_usdc, &ctx.accounts.keeper_usdc, &ctx.accounts.token_program)?;
            emit!(PositionChanged { owner: pos.owner, market: pos.market, side: pos.side, size_usd: pos.size_usd, collateral: pos.collateral, mark_q64: px });
        } else {
            // Full close.
            let fee = mul_bps(pos.size_usd, tp.fee_bps);
            let (payout, realized) = settle_close(pos, market, px, fee)?;
            vault.trader_collateral -= pos.collateral;
            market.trader_net_pnl += realized;
            let net0 = net_oi(market);
            if is_long { market.oi_long -= pos.size_usd } else { market.oi_short -= pos.size_usd }
            sync_position(vault, market, order.side, (pos.size_usd, pos.entry_price_q64), (0, 0), net0);
            let fee_taken = fee.min(apply_signed(pos.collateral, realized).unwrap_or(0));
            distribute_fee(vault, market, fee_taken, &ctx.accounts.vault_usdc, &ctx.accounts.keeper_usdc, &ctx.accounts.token_program)?;
            ctx.accounts.vault_usdc.reload()?; // the keeper's fee share left it
            let (payout, shortfall) = lp_backed_payout(vault, ctx.accounts.vault_usdc.amount, payout);
            let realized = book_shortfall(market, pos, realized, shortfall);
            pay_from_vault(vault, &ctx.accounts.vault_usdc, &ctx.accounts.owner_usdc, &ctx.accounts.token_program, payout)?;
            emit!(PositionClosed { owner: pos.owner, market: pos.market, side: pos.side, realized_pnl: realized as i64, payout, mark_q64: px, reason: 0 });
            reset_position(pos);
        }

        cover_with_insurance(vault, market);
        refresh_upnl(vault, market, mark, clock.slot);
        check_budget(market, lp_value);
        Ok(())
    }

    /// Permissionless liquidation of an under-margined position.
    pub fn liquidate(ctx: Context<Liquidate>) -> Result<()> {
        let clock = Clock::get()?;
        let lp_value = lp_assets(&ctx.accounts.vault, ctx.accounts.vault_usdc.amount);
        let market = &mut ctx.accounts.market;
        anchor_at_cross(market, &ctx.accounts.curve);
        let view = price_view(market, &ctx.accounts.curve, ctx.remaining_accounts, clock.slot, clock.unix_timestamp)?;
        accrue_funding(market, &ctx.accounts.vault, view.sol_reserve, clock.unix_timestamp)?;
        let (mark, _) = mark_price(market, &view, clock.slot);
        let tp = tier_params(market.tier);
        let pos = &mut ctx.accounts.position;
        require!(pos.size_usd > 0, PerpsError::NoPosition);

        // Eligibility and settlement use the MARK only. The pool/curve spot can be moved inside
        // one transaction (swap, liquidate, swap back), so it must never decide a liquidation:
        // the mark is a 5-minute TWAP clamped to the 15% band, which a single slot cannot move.
        let lp = mark;
        let equity = (pos.collateral as i128) + pnl(pos, lp) - funding_owed(pos, market.funding_index);
        let maintenance = (mul_bps(pos.size_usd, tp.maintenance_bps)) as i128;
        require!(equity < maintenance, PerpsError::Healthy);

        let equity_left = equity.max(0) as u64;
        let reward = (mul_bps(pos.size_usd, LIQ_REWARD_BPS)).min(LIQ_REWARD_MAX).min(equity_left);
        let to_insurance = equity_left - reward;
        // The trader keeps nothing. Remaining equity goes to the keeper and the
        // market's insurance; the vault keeps the rest of the collateral.
        let vault = &mut ctx.accounts.vault;
        vault.trader_collateral -= pos.collateral;
        market.trader_net_pnl += (equity_left as i128) - (pos.collateral as i128);
        market.insurance += to_insurance;
        vault.reserved += to_insurance;
        let net0 = net_oi(market);
        if pos.side == SIDE_LONG { market.oi_long -= pos.size_usd } else { market.oi_short -= pos.size_usd }
        sync_position(vault, market, pos.side, (pos.size_usd, pos.entry_price_q64), (0, 0), net0);
        pay_from_vault(vault, &ctx.accounts.vault_usdc, &ctx.accounts.keeper_usdc, &ctx.accounts.token_program, reward)?;
        emit!(PositionClosed { owner: pos.owner, market: pos.market, side: pos.side, realized_pnl: -(pos.collateral as i64), payout: 0, mark_q64: lp, reason: 1 });
        reset_position(pos);
        cover_with_insurance(vault, market);
        refresh_upnl(vault, market, mark, clock.slot);
        check_budget(market, lp_value);
        Ok(())
    }

    /// Auto-deleverage a profitable position at the mark, with no fee, while the
    /// market is in ADL mode. Anyone may call it, and the program cannot list a
    /// market's positions, so it cannot force the most profitable one first.
    /// What it enforces: the call first re-checks the budget (a recovered market
    /// leaves ADL mode and the call returns without closing anything), and any
    /// other positions the caller passes after the price accounts (remaining
    /// accounts; Tier 1+ markets put the 4 pool accounts first) must have a
    /// profit ratio (PnL net of funding / collateral) no higher than the target's.
    /// The keeper passes the next-ranked positions. A caller who omits them is
    /// still limited to profitable positions, at the mark, in ADL mode only.
    pub fn auto_deleverage(ctx: Context<Liquidate>) -> Result<()> {
        let clock = Clock::get()?;
        let market = &mut ctx.accounts.market;
        let vault = &mut ctx.accounts.vault;
        let was_adl = market.adl_mode;
        // The price comes first, and the market's unrealised profit (`upnl_snap`) and the LP value are
        // refreshed at it BEFORE the budget check. Both used to be read from the last crank, so a stale
        // snapshot (the price moved back since) let anyone push a healthy market into ADL and a sticky
        // reduce-only. `lp_assets` subtracts `vault.unrealised_profit`, which the refresh changes.
        anchor_at_cross(market, &ctx.accounts.curve);
        let view = price_view(market, &ctx.accounts.curve, ctx.remaining_accounts, clock.slot, clock.unix_timestamp)?;
        accrue_funding(market, vault, view.sol_reserve, clock.unix_timestamp)?;
        let (mark, _) = mark_price(market, &view, clock.slot);
        refresh_upnl(vault, market, mark, clock.slot);
        let lp_value = lp_assets(vault, ctx.accounts.vault_usdc.amount);
        cover_with_insurance(vault, market);
        // F1: the budget includes unrealised profit (`upnl_snap`, just refreshed at the mark), so a market
        // whose open winners outgrew it enters ADL here, without waiting for a fill to notice.
        check_budget(market, lp_value);
        if !market.adl_mode {
            require!(was_adl, PerpsError::NotAdl);
            return Ok(()); // recovered: mode cleared, nobody is deleveraged
        }
        let pos_key = ctx.accounts.position.key();
        let pos = &mut ctx.accounts.position;
        require!(pos.size_usd > 0 && pnl(pos, mark) > 0, PerpsError::NotProfitable);

        let target = profit_ratio(pos, mark, market.funding_index);
        let skip = if market.tier == 0 { 0 } else { 4 };
        // While the market has few enough open positions (and a trustworthy count: markets
        // from before `open_positions` read 0) the caller must prove the ranking by passing
        // EVERY other open position, each once: then the target really is the most profitable.
        let enforce = market.open_positions > 0 && market.open_positions <= ADL_FULL_ORDER_MAX;
        let mut seen: Vec<Pubkey> = Vec::new();
        let mut open_others: u32 = 0;
        for info in ctx.remaining_accounts.iter().skip(skip) {
            require_keys_eq!(*info.owner, crate::ID, PerpsError::AdlWrongTarget);
            let other = Position::try_deserialize(&mut &info.try_borrow_data()?[..])?;
            require!(other.market == market.key(), PerpsError::AdlWrongTarget);
            if enforce {
                require!(*info.key != pos_key && !seen.contains(info.key), PerpsError::AdlWrongTarget);
                seen.push(*info.key);
            }
            if other.size_usd > 0 {
                require!(profit_ratio(&other, mark, market.funding_index) <= target, PerpsError::AdlWrongTarget);
                open_others += 1;
            }
        }
        if enforce {
            require!(open_others + 1 == market.open_positions, PerpsError::AdlIncomplete);
        }

        // Fills at the worse of mark and spot for the trader, like any other close: at the
        // raw mark a trader could exit through ADL at a stale mark that is better than spot
        // (fuzz: +$360 from LPs when spot was 25% under the mark) and skip the fill delay.
        let px = execution_price(mark, view.spot, pos.side == SIDE_LONG, false);
        let (payout, realized) = settle_close(pos, market, px, 0)?;
        vault.trader_collateral -= pos.collateral;
        market.trader_net_pnl += realized;
        let net0 = net_oi(market);
        if pos.side == SIDE_LONG { market.oi_long -= pos.size_usd } else { market.oi_short -= pos.size_usd }
        sync_position(vault, market, pos.side, (pos.size_usd, pos.entry_price_q64), (0, 0), net0);
        let (payout, shortfall) = lp_backed_payout(vault, ctx.accounts.vault_usdc.amount, payout);
        let realized = book_shortfall(market, pos, realized, shortfall);
        // RT-02: the owner can close their USDC account (or hand it to someone else) to dodge ADL, so
        // the payout only goes there when it is a live USDC account of theirs. Otherwise it stays in
        // the vault as the flat position's collateral (still trader money, not LP assets) for the
        // owner to take with `claim_settlement`.
        let paid = is_owner_usdc_account(&ctx.accounts.owner_usdc, &vault.usdc_mint, &pos.owner);
        if paid {
            pay_token_from_vault(vault, &ctx.accounts.vault_usdc, &ctx.accounts.owner_usdc.to_account_info(), &ctx.accounts.token_program, payout)?;
        }
        emit!(PositionClosed { owner: pos.owner, market: pos.market, side: pos.side, realized_pnl: realized as i64, payout, mark_q64: px, reason: 2 });
        reset_position(pos);
        if !paid && payout > 0 {
            pos.collateral = payout;
            vault.trader_collateral += payout;
            emit!(SettlementCredited { owner: pos.owner, market: pos.market, side: pos.side, amount: payout });
        }
        cover_with_insurance(vault, market);
        refresh_upnl(vault, market, mark, clock.slot);
        Ok(())
    }

    /// The owner takes what ADL credited to their flat position because their USDC account could
    /// not receive it (closed, or no longer theirs: see `auto_deleverage`). Works while paused.
    pub fn claim_settlement(ctx: Context<ClaimSettlement>) -> Result<()> {
        let pos = &mut ctx.accounts.position;
        require!(pos.size_usd == 0, PerpsError::PositionOpen);
        let amount = pos.collateral;
        require!(amount > 0, PerpsError::ZeroAmount);
        pos.collateral = 0;
        let vault = &mut ctx.accounts.vault;
        vault.trader_collateral -= amount;
        pay_from_vault(vault, &ctx.accounts.vault_usdc, &ctx.accounts.owner_usdc, &ctx.accounts.token_program, amount)?;
        emit!(SettlementClaimed { owner: pos.owner, market: pos.market, side: pos.side, amount });
        Ok(())
    }

    /// Permissionless crank: accrues funding and rolls the band anchor.
    pub fn crank_funding(ctx: Context<CrankFunding>) -> Result<()> {
        let clock = Clock::get()?;
        crank_market(&mut ctx.accounts.vault, &mut ctx.accounts.market, &ctx.accounts.curve, ctx.remaining_accounts, &clock)
    }

    /// Permissionless: one batch of the unrealised-profit CHECKPOINT (see `sweep_begin`). Remaining
    /// accounts are one group per market, no market twice: `[market (writable), its curve]` for a
    /// Tier 0 market, `[market (writable), curve, pool, observation, token vault, wSOL vault]` for a
    /// graduated one (the same accounts `crank_funding` takes). Every market in the batch gets the full
    /// `crank_funding` refresh (funding, band, TWAP mark, unrealised-profit snapshot), so the snapshot is
    /// real. Markets with open interest are counted once per sweep; when all of them have been, the
    /// vault's `upnl_checked_slot` moves to the sweep's start and LP deposits, withdrawal completions,
    /// treasury deposits and fee compounds work for `UPNL_MAX_AGE_SLOTS` without being given any market.
    /// `start` begins a new sweep (ignored while the current one is younger than `SWEEP_RESTART_SLOTS`,
    /// so a griefer cannot keep resetting a sweep the keeper is part-way through).
    pub fn checkpoint_upnl(ctx: Context<CheckpointUpnl>, start: bool) -> Result<()> {
        let clock = Clock::get()?;
        let rem = ctx.remaining_accounts;
        require!(!rem.is_empty(), PerpsError::BadMarketAccount);
        let v = &mut ctx.accounts.vault;
        sweep_begin(v, clock.slot, start);
        let mut seen: Vec<Pubkey> = Vec::with_capacity(rem.len() / 2);
        let mut i = 0;
        while i < rem.len() {
            i += checkpoint_market(v, &rem[i..], &mut seen, &clock)?;
        }
        sweep_finish(v);
        Ok(())
    }

    /// Permissionless: once the token's curve has migrated to Raydium, move its
    /// market to Tier 1. Prices then come from the pool's TWAP (remaining
    /// accounts: pool state, observation, token vault, wSOL vault).
    pub fn graduate_market(ctx: Context<GraduateMarket>) -> Result<()> {
        let clock = Clock::get()?;
        require!(ctx.accounts.curve.migrated && ctx.accounts.market.tier == 0, PerpsError::NotGraduated);
        if ctx.accounts.retired.data_is_empty() {
            let reg = &mut ctx.accounts.registry;
            reg.live_tier0 = reg.live_tier0.saturating_sub(1);
        }
        let was_retired = !ctx.accounts.retired.data_is_empty();
        let m = &mut ctx.accounts.market;
        m.tier = 1;
        // The curve's final price: where the pool opens, and what the market is
        // priced at (opens blocked) until the pool has a full TWAP window of history.
        let c = &ctx.accounts.curve;
        m.grad_price_q64 = ((c.virtual_sol as u128) << 64) / c.virtual_tokens as u128;
        // Fix the pool once. Curves migrate into ringside_launch's own pool PDA.
        // The one exception is a curve that migrated before that change: its
        // pool is Raydium's canonical one, accepted only while the launch PDA
        // holds no pool (remaining account 4, a system-owned or empty account).
        let mint = ctx.accounts.curve.mint;
        let launch_pool = ringside_launch::launch_pool_address(&mint);
        let first = ctx.remaining_accounts.first().ok_or(PerpsError::BadPool)?;
        m.pool = if *first.key == launch_pool {
            launch_pool
        } else {
            let legacy = ctx.remaining_accounts.get(4).ok_or(PerpsError::BadPool)?;
            require!(
                *first.key == raydium::canonical_pool_address(mint)
                    && *legacy.key == launch_pool
                    && *legacy.owner != raydium::CPMM_PROGRAM,
                PerpsError::BadPool
            );
            *first.key
        };
        // Validates the pool accounts.
        let view = price_view(m, &ctx.accounts.curve, ctx.remaining_accounts, clock.slot, clock.unix_timestamp)?;
        // The band restarts at the curve's final price. It's fixed by the
        // sellout itself (nobody can push it), and migrate opens the pool at
        // exactly that price. Any pool trading since is then followed at most
        // 15% per window.
        m.band_anchor_q64 = m.grad_price_q64;
        m.band_anchor_slot = clock.slot;
        // Keep an admin's reduce-only setting. Retirement also sets the flag, and
        // that one ends here: the market is live again at Tier 1.
        m.reduce_only = m.adl_mode || (m.reduce_only && !was_retired);
        emit!(MarketGraduated { mint: m.mint, pool: ctx.remaining_accounts[0].key(), price_q64: view.twap });
        Ok(())
    }

    /// Permissionless: frees the Tier 0 slot of a dead launch. Allowed when the
    /// curve hasn't sold out, the market has no open interest and the curve has
    /// been quiet: either no trade at all for ~7 days, or less than
    /// RETIRE_MAX_VOLUME_FEES of volume (creator-fee growth, see `roll_volume_window`)
    /// over a window of at least ~7 days. Dust trades therefore don't keep a slot
    /// alive. The market becomes reduce-only (it can still graduate later).
    pub fn retire_market(ctx: Context<RetireMarket>) -> Result<()> {
        let slot = Clock::get()?.slot;
        let m = &mut ctx.accounts.market;
        let c = &ctx.accounts.curve;
        require!(
            m.tier == 0 && !c.complete && m.oi_long == 0 && m.oi_short == 0 && (slot.saturating_sub(c.last_slot) >= RETIRE_IDLE_SLOTS || volume_window_quiet(m, c, slot)),
            PerpsError::NotRetirable
        );
        m.reduce_only = true;
        let reg = &mut ctx.accounts.registry;
        reg.live_tier0 = reg.live_tier0.saturating_sub(1);
        ctx.accounts.retired.market = m.key();
        ctx.accounts.retired.bump = ctx.bumps.retired;
        Ok(())
    }

    /// Admin: retires any Tier 0 market with no open interest at once, whatever
    /// its volume or the state of its curve (spam, or a market the admin wants
    /// off). Same effects as `retire_market`.
    pub fn admin_retire_market(ctx: Context<AdminRetireMarket>) -> Result<()> {
        let m = &mut ctx.accounts.market;
        require!(m.tier == 0 && m.oi_long == 0 && m.oi_short == 0, PerpsError::NotRetirable);
        m.reduce_only = true;
        let reg = &mut ctx.accounts.registry;
        reg.live_tier0 = reg.live_tier0.saturating_sub(1);
        ctx.accounts.retired.market = m.key();
        ctx.accounts.retired.bump = ctx.bumps.retired;
        Ok(())
    }

    /// Admin: how many Tier 0 markets may be live at once.
    pub fn set_market_limit(ctx: Context<SetMarketLimit>, max_live_tier0: u32) -> Result<()> {
        require!(max_live_tier0 > 0, PerpsError::BadArgs);
        ctx.accounts.registry.max_live_tier0 = max_live_tier0;
        Ok(())
    }

    /// Admin: lower any market's OI cap (0 = no override) or make it reduce-only,
    /// e.g. to keep perps off the protocol's own token. Takes effect on new
    /// opens; existing positions can always close.
    pub fn set_market_limits(ctx: Context<AdminMarket>, oi_cap_override: u64, reduce_only: bool) -> Result<()> {
        let m = &mut ctx.accounts.market;
        m.oi_cap_override = oi_cap_override;
        m.reduce_only = reduce_only || m.adl_mode;
        emit!(MarketLimitsSet { market: m.key(), oi_cap_override, reduce_only: m.reduce_only });
        Ok(())
    }

    /// Permissionless (the keeper runs it): turns ALL accrued protocol fees into
    /// vault liquidity owned by the treasury's LP account (set_treasury),
    /// at the vault's current share price. Nothing moves: the fees stop being
    /// reserved and start backing trades. The treasury takes fees as cash by
    /// claiming them first (claim_protocol_fees, admin only).
    pub fn compound_protocol_fees(ctx: Context<CompoundProtocolFees>) -> Result<()> {
        require_upnl_checkpoint(&ctx.accounts.vault, ctx.remaining_accounts, Clock::get()?.slot)?;
        let assets = lp_assets(&ctx.accounts.vault, ctx.accounts.vault_usdc.amount);
        let v = &mut ctx.accounts.vault;
        let amount = v.protocol_fees;
        require!(amount > 0, PerpsError::ZeroAmount);
        let shares = shares_for(v, assets, amount)?;
        v.protocol_fees -= amount;
        v.reserved -= amount;
        v.total_shares += shares;
        let lp = &mut ctx.accounts.treasury_lp;
        lp.owner = ctx.accounts.treasury_config.treasury;
        lp.shares += shares;
        lp.bump = ctx.bumps.treasury_lp;
        emit!(ProtocolFeesCompounded { amount, shares });
        Ok(())
    }

    /// Admin: names the treasury, the owner of protocol-owned LP shares. Set it
    /// to the multisig vault, so withdrawing the treasury's liquidity needs a
    /// multisig vote while deposits (below) can come from a hot key.
    pub fn set_treasury(ctx: Context<SetTreasury>, treasury: Pubkey) -> Result<()> {
        let c = &mut ctx.accounts.treasury_config;
        c.treasury = treasury;
        c.bump = ctx.bumps.treasury_config;
        emit!(TreasurySet { treasury });
        Ok(())
    }

    /// Anyone (the treasury sweep's hot key) deposits USDC whose shares go to
    /// the treasury's LP account, never the depositor's.
    pub fn deposit_to_treasury(ctx: Context<DepositToTreasury>, amount: u64) -> Result<()> {
        require!(!ctx.accounts.vault.paused, PerpsError::Paused);
        require!(amount > 0, PerpsError::ZeroAmount);
        require_upnl_checkpoint(&ctx.accounts.vault, ctx.remaining_accounts, Clock::get()?.slot)?;
        let assets = lp_assets(&ctx.accounts.vault, ctx.accounts.vault_usdc.amount);
        let v = &mut ctx.accounts.vault;
        let shares = shares_for(v, assets, amount)?;
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.depositor_usdc.to_account_info(),
                    to: ctx.accounts.vault_usdc.to_account_info(),
                    authority: ctx.accounts.depositor.to_account_info(),
                },
            ),
            amount,
        )?;
        v.total_shares += shares;
        let lp = &mut ctx.accounts.treasury_lp;
        lp.owner = ctx.accounts.treasury_config.treasury;
        lp.shares += shares;
        lp.bump = ctx.bumps.treasury_lp;
        emit!(TreasuryDeposit { depositor: ctx.accounts.depositor.key(), amount, shares });
        Ok(())
    }

    /// Admin: pays accumulated protocol fees out to the treasury.
    pub fn claim_protocol_fees(ctx: Context<ClaimProtocolFees>, amount: u64) -> Result<()> {
        let v = &mut ctx.accounts.vault;
        require!(amount > 0 && amount <= v.protocol_fees, PerpsError::ZeroAmount);
        v.protocol_fees -= amount;
        v.reserved -= amount;
        pay_from_vault(&ctx.accounts.vault, &ctx.accounts.vault_usdc, &ctx.accounts.treasury_usdc, &ctx.accounts.token_program, amount)
    }

    /// Admin: promote a graduated market to Tier 2 and optionally cap its OI.
    pub fn set_market_tier(ctx: Context<AdminMarket>, tier: u8, oi_cap_override: u64) -> Result<()> {
        require!(tier >= 1 && tier <= 2 && ctx.accounts.market.tier >= 1, PerpsError::BadArgs);
        let m = &mut ctx.accounts.market;
        m.tier = tier;
        m.oi_cap_override = oi_cap_override;
        Ok(())
    }

    /// Pays the creator `creator_fees` (the early 20%) at any time, plus
    /// `creator_fees_locked` once the market's curve has graduated.
    pub fn claim_creator_fees(ctx: Context<ClaimCreator>) -> Result<()> {
        let m = &mut ctx.accounts.market;
        let mut amount = m.creator_fees;
        m.creator_fees = 0;
        if ctx.accounts.curve.complete {
            amount = amount.checked_add(m.creator_fees_locked).ok_or(ProgramError::ArithmeticOverflow)?;
            m.creator_fees_locked = 0;
        }
        require!(amount > 0, PerpsError::ZeroAmount);
        ctx.accounts.vault.reserved -= amount;
        pay_from_vault(&ctx.accounts.vault, &ctx.accounts.vault_usdc, &ctx.accounts.creator_usdc, &ctx.accounts.token_program, amount)
    }

    /// Permissionless. Once the market's curve is `CREATOR_FEE_FORFEIT_SECONDS`
    /// old and has not graduated, moves the market's locked creator fees into
    /// `vault.protocol_fees` (compoundable into treasury LP shares). No USDC
    /// moves and `vault.reserved` is unchanged: both buckets are part of it.
    pub fn forfeit_creator_fees(ctx: Context<ForfeitCreator>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let curve = &ctx.accounts.curve;
        let forfeit_ts = curve.created_ts.checked_add(ringside_launch::CREATOR_FEE_FORFEIT_SECONDS).ok_or(ProgramError::ArithmeticOverflow)?;
        require!(!curve.complete && now >= forfeit_ts, PerpsError::NotForfeitable);
        let m = &mut ctx.accounts.market;
        let amount = m.creator_fees_locked;
        require!(amount > 0, PerpsError::ZeroAmount);
        m.creator_fees_locked = 0;
        ctx.accounts.vault.protocol_fees += amount;
        emit!(CreatorFeesForfeited { mint: m.mint, amount });
        Ok(())
    }

    /// Permissionless migration helper: grows a `Market` created before
    /// `creator_fees_locked` existed to the current size (the payer funds the
    /// extra rent; new bytes are zero). No-op if already large enough.
    pub fn resize_market(ctx: Context<ResizeMarket>) -> Result<()> {
        let info = ctx.accounts.market.to_account_info();
        require_keys_eq!(*info.owner, crate::ID, anchor_lang::error::ErrorCode::AccountOwnedByWrongProgram);
        let mint = {
            let data = info.try_borrow_data()?;
            require!(data.len() >= 8 + 32, anchor_lang::error::ErrorCode::AccountDiscriminatorNotFound);
            require!(data[..8] == *Market::DISCRIMINATOR, anchor_lang::error::ErrorCode::AccountDiscriminatorMismatch);
            Pubkey::new_from_array(data[8..40].try_into().unwrap())
        };
        let (expected, _) = Pubkey::find_program_address(&[SEED_MARKET, mint.as_ref()], &crate::ID);
        require_keys_eq!(expected, info.key(), anchor_lang::error::ErrorCode::ConstraintSeeds);
        let new_len = 8 + Market::INIT_SPACE;
        if info.data_len() >= new_len {
            return Ok(());
        }
        // Rent for the extra bytes only: the account also holds real SOL / fee balances,
        // so comparing the new minimum with its total lamports would charge nothing.
        let rent = Rent::get()?;
        let needed = rent.minimum_balance(new_len).saturating_sub(rent.minimum_balance(info.data_len()));
        if needed > 0 {
            anchor_lang::system_program::transfer(
                CpiContext::new(
                    ctx.accounts.system_program.to_account_info(),
                    anchor_lang::system_program::Transfer { from: ctx.accounts.payer.to_account_info(), to: info.clone() },
                ),
                needed,
            )?;
        }
        info.resize(new_len)?;
        Ok(())
    }

    /// Permissionless migration helper: grows a `Vault` created before the
    /// `net_oi_total` / `unrealised_profit` counters existed. New bytes are zero.
    /// No-op if already large enough. NOTE: the counters then start at 0, so
    /// positions opened before the upgrade are not in them (see HARDENING.md).
    pub fn resize_vault(ctx: Context<ResizeVault>) -> Result<()> {
        let info = ctx.accounts.vault.to_account_info();
        require_keys_eq!(*info.owner, crate::ID, anchor_lang::error::ErrorCode::AccountOwnedByWrongProgram);
        {
            let data = info.try_borrow_data()?;
            require!(data.len() >= 8, anchor_lang::error::ErrorCode::AccountDiscriminatorNotFound);
            require!(data[..8] == *Vault::DISCRIMINATOR, anchor_lang::error::ErrorCode::AccountDiscriminatorMismatch);
        }
        let (expected, _) = Pubkey::find_program_address(&[SEED_VAULT], &crate::ID);
        require_keys_eq!(expected, info.key(), anchor_lang::error::ErrorCode::ConstraintSeeds);
        let new_len = 8 + Vault::INIT_SPACE;
        if info.data_len() >= new_len {
            return Ok(());
        }
        let rent = Rent::get()?;
        let needed = rent.minimum_balance(new_len).saturating_sub(rent.minimum_balance(info.data_len()));
        if needed > 0 {
            anchor_lang::system_program::transfer(
                CpiContext::new(
                    ctx.accounts.system_program.to_account_info(),
                    anchor_lang::system_program::Transfer { from: ctx.accounts.payer.to_account_info(), to: info.clone() },
                ),
                needed,
            )?;
        }
        info.resize(new_len)?;
        Ok(())
    }

    /// Permissionless migration helper: grows a `WithdrawalRequest` made before
    /// the request-time price fields existed. New bytes are zero, which reads as
    /// "no recorded price" (paid at the current one). No-op if already large enough.
    pub fn resize_withdrawal(ctx: Context<ResizeWithdrawal>) -> Result<()> {
        let info = ctx.accounts.request.to_account_info();
        require_keys_eq!(*info.owner, crate::ID, anchor_lang::error::ErrorCode::AccountOwnedByWrongProgram);
        let owner = {
            let data = info.try_borrow_data()?;
            require!(data.len() >= 8 + 32, anchor_lang::error::ErrorCode::AccountDiscriminatorNotFound);
            require!(data[..8] == *WithdrawalRequest::DISCRIMINATOR, anchor_lang::error::ErrorCode::AccountDiscriminatorMismatch);
            Pubkey::new_from_array(data[8..40].try_into().unwrap())
        };
        let (expected, _) = Pubkey::find_program_address(&[SEED_WITHDRAWAL, owner.as_ref()], &crate::ID);
        require_keys_eq!(expected, info.key(), anchor_lang::error::ErrorCode::ConstraintSeeds);
        let new_len = 8 + WithdrawalRequest::INIT_SPACE;
        if info.data_len() >= new_len {
            return Ok(());
        }
        let rent = Rent::get()?;
        let needed = rent.minimum_balance(new_len).saturating_sub(rent.minimum_balance(info.data_len()));
        if needed > 0 {
            anchor_lang::system_program::transfer(
                CpiContext::new(
                    ctx.accounts.system_program.to_account_info(),
                    anchor_lang::system_program::Transfer { from: ctx.accounts.payer.to_account_info(), to: info.clone() },
                ),
                needed,
            )?;
        }
        info.resize(new_len)?;
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Pricing, funding, risk
// ---------------------------------------------------------------------------

pub const SIDE_LONG: u8 = 0;
pub const SIDE_SHORT: u8 = 1;
pub const ORDER_INCREASE: u8 = 0;
pub const ORDER_CLOSE: u8 = 1;

/// Worst-of execution. The TWAP mark lags spot, so filling at the mark alone
/// lets anyone who watches spot trade against a price they already know is
/// stale. The risk model found that this lag alone made the vault lose money at
/// every cap. Opening fills at the worse of mark and spot for the trader,
/// closing too. Liquidations and ADL use the mark only (never spot): spot can be
/// moved within one transaction, so letting it decide a liquidation would let an
/// attacker liquidate healthy positions and swap back.
pub fn execution_price(mark: u128, spot: u128, is_long: bool, opening: bool) -> u128 {
    if is_long == opening { mark.max(spot) } else { mark.min(spot) }
}

/// A market made during its launch's opening window (`opening_end_slot > 0`) was
/// anchored before any price existed. The first time anything prices it after the
/// cross, its band anchor moves to the cross price and its volatility references
/// restart, so neither compares the market with the launch price nobody traded at.
pub fn anchor_at_cross(m: &mut Market, curve: &Curve) {
    if m.opening_end_slot == 0 || curve.opening_status != ringside_launch::OPENING_CROSSED || m.band_anchor_slot >= curve.opened_slot {
        return;
    }
    m.band_anchor_q64 = curve.cross_price_q64();
    m.band_anchor_slot = curve.opened_slot;
    m.vol_ref_q64 = 0;
    m.vol_ref_slot = 0;
    m.vol_prev_q64 = 0;
}

/// True while queued opening orders are left and still inside their fill slots:
/// other increases wait (at most OPENING_FILL_SLOTS after the cross).
pub fn opening_queue_busy(m: &Market, curve: &Curve, slot: u64) -> bool {
    m.queued_orders > 0 && curve.opening_status == ringside_launch::OPENING_CROSSED && slot < curve.opened_slot + OPENING_FILL_SLOTS
}

/// Each side's opening cap: OPENING_OI_BPS of the market's OI cap, never above the
/// skew cap, so a queue on one side only can still fill in full up to it.
pub fn opening_side_cap(cap: u64, skew_cap_bps: u16) -> u64 {
    ((cap as u128) * OPENING_OI_BPS.min(skew_cap_bps as u128) / BPS) as u64
}

/// The share (bps) of every queued order on a side that fills: all of it when the
/// side's queue fits its cap, else cap / queue, rounded down so the side never
/// goes over.
pub fn opening_fill_bps(side_cap: u64, queued: u64) -> u16 {
    if queued == 0 {
        return BPS as u16;
    }
    ((side_cap as u128) * BPS / (queued as u128)).min(BPS) as u16
}

/// A queued order's fill: its size at the side's ratio, no larger than `room`
/// (what is left of one account's share), and the collateral in the same
/// proportion (rounded down: leverage never rises).
pub fn opening_fill(size: u64, collateral: u64, fill_bps: u16, room: u64) -> (u64, u64) {
    let filled = (((size as u128) * fill_bps as u128 / BPS) as u64).min(room);
    if size == 0 {
        return (0, 0);
    }
    (filled, ((collateral as u128) * filled as u128 / size as u128) as u64)
}

/// True when `a` is within `bps` of `b`.
pub fn within_bps(a: u128, b: u128, bps: u128) -> bool {
    a.abs_diff(b).saturating_mul(BPS) <= b.saturating_mul(bps)
}

/// On-chain subset of the paper engine's volatility overlay (docs/vol-risk.md). The paper
/// engine measures 1-minute closes over 15/60 minutes; the program has no price history, so
/// the level here comes from how far the current 5-minute TWAP has moved from the market's own
/// reference TWAP one to two windows (5-10 minutes) ago (stateless apart from `roll_vol_ref`,
/// no hysteresis, no market-age floor, no per-position maintenance floor, no ADL-clear override).
/// Spot is NOT an input: it can be moved inside one transaction, so a spot-based level could be
/// griefed (push a market to L3, cut other traders' caps and raise their fees, swap back). A TWAP
/// cannot be moved in one slot. Thresholds are the same bps as before (now applied to a TWAP move,
/// which is more sensitive than the old spot-to-TWAP distance) and have NOT been backtested.
pub fn vol_level(twap: u128, baseline: u128) -> u8 {
    let (hi, lo) = (twap.max(baseline), twap.min(baseline));
    if lo == 0 {
        return 3;
    }
    let beyond = |bps: u128| hi * BPS > lo * (BPS + bps);
    if beyond(3_000) { 3 } else if beyond(1_500) { 2 } else if beyond(1_000) { 1 } else { 0 }
}

/// How long (slots) a volatility reference is kept before it becomes the "previous" one: one TWAP window.
pub const VOL_REF_SLOTS: u64 = TWAP_WINDOW_SLOTS;

/// Keeps the market's volatility reference: the TWAP as of at most one window ago, and the one before it.
/// Called from `execute_order` and `crank_funding`. A reference older than two windows is dropped (no
/// look-back until the next full window), so an idle market never compares against an ancient price.
pub fn roll_vol_ref(m: &mut Market, twap: u128, slot: u64) {
    if twap == 0 {
        return;
    }
    if m.vol_ref_slot == 0 {
        m.vol_ref_q64 = twap;
        m.vol_ref_slot = slot;
        m.vol_prev_q64 = 0;
        return;
    }
    let age = slot.saturating_sub(m.vol_ref_slot);
    if age >= VOL_REF_SLOTS {
        m.vol_prev_q64 = if age < 2 * VOL_REF_SLOTS { m.vol_ref_q64 } else { 0 };
        m.vol_ref_q64 = twap;
        m.vol_ref_slot = slot;
    }
}

/// The TWAP the volatility level is measured against: the previous reference, else the current one
/// (a market with no history yet reads level 0).
pub fn vol_baseline(m: &Market, twap: u128) -> u128 {
    if m.vol_prev_q64 > 0 { m.vol_prev_q64 } else if m.vol_ref_q64 > 0 { m.vol_ref_q64 } else { twap }
}

pub struct VolParams {
    /// Multiplier on every OI cap, bps.
    pub cap_bps: u128,
    /// Upper bound on leverage for new or increased positions.
    pub max_leverage: u128,
    /// Extra open fee (through the usual fee split), bps.
    pub fee_surcharge_bps: u128,
}

/// Same table as docs/vol-risk.md (levels L0-L3), minus the maintenance floor.
pub fn vol_params(level: u8) -> VolParams {
    match level {
        0 => VolParams { cap_bps: 10_000, max_leverage: u128::MAX, fee_surcharge_bps: 0 },
        1 => VolParams { cap_bps: 6_000, max_leverage: 5, fee_surcharge_bps: 10 },
        2 => VolParams { cap_bps: 3_500, max_leverage: 3, fee_surcharge_bps: 30 },
        _ => VolParams { cap_bps: 1_500, max_leverage: 2, fee_surcharge_bps: 75 },
    }
}

/// A new market's band anchor. The curve's TWAP, not its instantaneous price: whoever
/// calls first can't pump, create and sell back to park the anchor far from fair value.
/// A curve that has traded for less than one window has no real history (in its
/// opening slot the "TWAP" is the live price): anchor at the price it opened at, the
/// post-cross spot for a launch with an opening window and the launch price without.
/// Anchoring a big batch at the launch price instead would put the first TWAP above
/// the band and refuse opens, as after a snipe.
pub fn band_anchor_at_create(curve: &Curve, slot: u64) -> u128 {
    if slot.saturating_sub(curve.trading_opened_slot()) < TWAP_WINDOW_SLOTS {
        curve.cross_price_q64()
    } else {
        curve.twap_q64(slot, TWAP_WINDOW_SLOTS)
    }
}

/// Where a market's prices come from: its own bonding curve (Tier 0) or,
/// after graduation, its Raydium CPMM pool.
pub struct PriceView {
    pub twap: u128,
    pub spot: u128,
    /// SOL backing the price (virtual curve SOL, or the pool's SOL), sizing OI caps.
    pub sol_reserve: u64,
    /// True while a graduated market's pool has no observation history covering
    /// the TWAP window: `twap` is then the fixed fallback price, not the pool's.
    pub warming: bool,
}

pub fn price_view(m: &Market, curve: &Curve, rem: &[AccountInfo], slot: u64, now: i64) -> Result<PriceView> {
    if m.tier == 0 {
        return Ok(PriceView { twap: curve.twap_q64(slot, TWAP_WINDOW_SLOTS), spot: curve.last_price_q64, sol_reserve: curve.virtual_sol_lamports(), warming: false });
    }
    let mut v = pool_view(curve.mint, expected_pool(m, curve.mint), warmup_price(m), rem, now)?;
    // RT-01: the vault balance can be raised inside the very transaction that fills an order
    // (permissionless, price-neutral Raydium deposit -> execute_order -> withdraw), so caps
    // never see more SOL than the burned graduation liquidity holds at the TWAP.
    v.sol_reserve = v.sol_reserve.min(graduated_sol_reserve(curve, v.twap));
    Ok(v)
}

/// SOL that a graduated market's PERMANENT pool liquidity holds at `twap_q64`: what OI caps are
/// sized from after graduation (taken as the minimum with the pool's live SOL, see `price_view`).
///
/// `migrate` opens the pool with `pool_sol` lamports at the curve's final price `p_g` and burns
/// every LP token, so that liquidity can never leave. On a constant-product pool its SOL at price
/// `p` is `pool_sol * sqrt(p / p_g)`. Both inputs are fixed or time-weighted: the curve's final
/// virtual reserves never change after the sellout, and the pool TWAP (from Raydium's observation
/// history, never the live price) cannot be moved inside one transaction. Anything else in the
/// vaults (a flash deposit, liquidity someone added earlier and can pull at any time, a swap made
/// in the same transaction) does not raise the caps; less SOL in the pool still lowers them.
///
/// `pool_sol` is reconstructed from the curve: `real_sol` at the sellout is `virtual_sol -
/// INITIAL_VIRTUAL_SOL` (`migrate` zeroes `real_sol`), less the LARGEST graduation fee allowed
/// and the pool-creation reserve, so it never overstates the pool (mainnet: ~0.6% under it, the
/// devnet build ~4%). LP fees Raydium adds to the pool over time are not counted either.
pub fn graduated_sol_reserve(curve: &Curve, twap_q64: u128) -> u64 {
    let raised = curve.virtual_sol.saturating_sub(ringside_launch::INITIAL_VIRTUAL_SOL);
    let pool_sol = raised
        .saturating_sub(ringside_launch::max_graduation_fee(raised))
        .saturating_sub(ringside_launch::POOL_CREATION_RESERVE);
    if curve.virtual_tokens == 0 {
        return 0;
    }
    let grad_q64 = ((curve.virtual_sol as u128) << 64) / curve.virtual_tokens as u128;
    let root_grad = isqrt_u128(grad_q64);
    if root_grad == 0 {
        return 0;
    }
    ((pool_sol as u128) * isqrt_u128(twap_q64) / root_grad).min(u64::MAX as u128) as u64
}

/// Floor square root (Newton's method; no float, no std `isqrt` on the SBF toolchain).
pub fn isqrt_u128(n: u128) -> u128 {
    if n < 2 {
        return n;
    }
    let mut x = 1u128 << ((128 - n.leading_zeros()).div_ceil(2));
    loop {
        let y = (x + n / x) >> 1;
        if y >= x {
            return x;
        }
        x = y;
    }
}

/// The price a graduated market keeps until its pool has TWAP history: the
/// curve's final price stored at `graduate_market`. Markets that graduated
/// before it was stored use their band anchor, the last banded mark.
pub fn warmup_price(m: &Market) -> u128 {
    if m.grad_price_q64 > 0 { m.grad_price_q64 } else { m.band_anchor_q64 }
}

/// The pool a Tier 1+ market must price from: the key stored at graduation or,
/// for markets that graduated before one was stored, Raydium's canonical pool
/// (where those curves migrated). New markets always store a key, so the
/// canonical address (which anyone can create) is never accepted for them.
pub fn expected_pool(m: &Market, mint: Pubkey) -> Pubkey {
    if m.pool == Pubkey::default() { raydium::canonical_pool_address(mint) } else { m.pool }
}

fn token_amount(a: &AccountInfo) -> Result<u64> {
    let d = a.try_borrow_data()?;
    require!(d.len() >= 72, PerpsError::BadPool);
    Ok(u64::from_le_bytes(d[64..72].try_into().unwrap()))
}

/// Raydium PoolState offsets (8-byte discriminator, then packed): the fee fields
/// that sit in the vaults but are not pool liquidity. protocol and fund fees are
/// u64 pairs at 341/357 (token 0 then token 1, 8 bytes each); the creator fees are the pair at
/// 397. Older pool accounts hold zeros at 397 (padding there).
const POOL_FEES_END: usize = 413;
pub fn pool_fee_total(d: &[u8], token_1: bool) -> u64 {
    let at = |o: usize| u64::from_le_bytes(d[o + if token_1 { 8 } else { 0 }..o + if token_1 { 16 } else { 8 }].try_into().unwrap());
    at(341).saturating_add(at(357)).saturating_add(at(397))
}

/// Reads a graduated token's price from its Raydium CPMM pool. remaining
/// accounts: [pool_state, observation_state, token vault, wSOL vault]; the pool
/// must be `pool_key` and the rest are PDAs of Raydium derived from it.
/// Vault balances are net of the pool's accrued protocol, fund and creator fees,
/// as Raydium itself prices. The mark never takes the pool's instantaneous
/// price: `twap` comes from the observation history only, or is `warm_price`
/// (flagged `warming`) while that history does not yet cover the window; if the
/// newest observation is older than the window the last TWAP over real
/// observations is used, also flagged `warming`.
pub fn pool_view(mint: Pubkey, pool_key: Pubkey, warm_price: u128, rem: &[AccountInfo], now: i64) -> Result<PriceView> {
    require!(rem.len() >= 4, PerpsError::BadPool);
    let (pool, obs, tok_vault, sol_vault) = (&rem[0], &rem[1], &rem[2], &rem[3]);
    let wsol = anchor_spl::token::spl_token::native_mint::ID;
    let vault_pda = |m: &Pubkey| Pubkey::find_program_address(&[raydium::POOL_VAULT_SEED, pool.key.as_ref(), m.as_ref()], &raydium::CPMM_PROGRAM).0;
    require!(*pool.key == pool_key && *pool.owner == raydium::CPMM_PROGRAM, PerpsError::BadPool);
    require!(*obs.key == raydium::observation_address(*pool.key) && *obs.owner == raydium::CPMM_PROGRAM, PerpsError::BadPool);
    require!(*tok_vault.key == vault_pda(&mint) && *sol_vault.key == vault_pda(&wsol), PerpsError::BadPool);
    let token_is_0 = mint < wsol;
    let (tok_fees, sol_fees) = {
        let d = pool.try_borrow_data()?;
        require!(d.len() >= POOL_FEES_END, PerpsError::BadPool);
        (pool_fee_total(&d, !token_is_0), pool_fee_total(&d, token_is_0))
    };
    let tokens = token_amount(tok_vault)?.saturating_sub(tok_fees);
    let sol = token_amount(sol_vault)?.saturating_sub(sol_fees);
    require!(tokens > 0 && sol > 0, PerpsError::BadPool);
    let spot_x32 = ((sol as u128) << 32) / tokens as u128;
    let twap_x32 = pool_twap_obs(&obs.try_borrow_data()?, token_is_0, now as u64);
    Ok(match twap_x32 {
        // Real observations spanning the window, newest one fresh: normal.
        Some((t, last)) if now as u64 - last <= POOL_TWAP_SECONDS => PriceView { twap: t << 32, spot: spot_x32 << 32, sol_reserve: sol, warming: false },
        // Stale: the last TWAP over real observations, but no new opens until a swap refreshes it.
        Some((t, _)) => PriceView { twap: t << 32, spot: spot_x32 << 32, sol_reserve: sol, warming: true },
        None => PriceView { twap: warm_price, spot: spot_x32 << 32, sol_reserve: sol, warming: true },
    })
}

/// TWAP of the token's price in lamports per base unit (x32) from Raydium's
/// ObservationState (packed, zero-copy):
/// disc 8 | initialized u8 | observation_index u16 | pool 32 |
/// 100 x (block_timestamp u64, cum_token_0_price_x32 u128, cum_token_1_price_x32 u128) | padding.
/// Observation k holds the cumulative price up to its own timestamp (written
/// at most every 15 s, on swaps, with the pre-swap price; the first swap only
/// stamps a zero cumulative). The average is taken ONLY between real
/// observations: from the newest one at least POOL_TWAP_SECONDS older than the
/// newest observation, to the newest observation. It is never extended past
/// the newest observation (that would let one short observed interval stand
/// for the whole window), nor at the live pool price. Returns the TWAP and the
/// newest observation's timestamp, or None while the history does not span a
/// full window of real observations.
pub fn pool_twap_obs(d: &[u8], token_is_0: bool, now: u64) -> Option<(u128, u64)> {
    const N: usize = 100;
    const BASE: usize = 8 + 1 + 2 + 32;
    if d.len() < BASE + N * 40 || d[8] == 0 {
        return None;
    }
    let latest = u16::from_le_bytes([d[9], d[10]]) as usize % N;
    let ts = |k: usize| u64::from_le_bytes(d[BASE + k * 40..BASE + k * 40 + 8].try_into().unwrap());
    let cum = |k: usize| {
        let o = BASE + k * 40 + 8 + if token_is_0 { 0 } else { 16 };
        u128::from_le_bytes(d[o..o + 16].try_into().unwrap())
    };
    let t_latest = ts(latest);
    if t_latest == 0 || t_latest > now {
        return None;
    }
    let cutoff = t_latest.saturating_sub(POOL_TWAP_SECONDS);
    let mut start: Option<(u64, u128)> = None;
    for k in 0..N {
        let t = ts(k);
        if t != 0 && t <= cutoff && start.map_or(true, |b| t > b.0) {
            start = Some((t, cum(k)));
        }
    }
    let (t, c) = start?;
    Some((cum(latest).wrapping_sub(c) / (t_latest - t) as u128, t_latest))
}

/// `pool_twap_obs` when it is also fresh: the newest observation is at most
/// POOL_TWAP_SECONDS old. None otherwise.
pub fn pool_twap_x32(d: &[u8], token_is_0: bool, now: u64) -> Option<u128> {
    pool_twap_obs(d, token_is_0, now).filter(|(_, t)| now - t <= POOL_TWAP_SECONDS).map(|(p, _)| p)
}

/// TWAP clamped to +/-15% of the band anchor. The anchor moves at most 15%
/// per elapsed window, catching up over every window since it was last
/// touched, so a quiet market is never stuck. Returns (mark, was_clamped).
pub fn mark_price(m: &mut Market, view: &PriceView, slot: u64) -> (u128, bool) {
    let twap = view.twap;
    let elapsed = slot.saturating_sub(m.band_anchor_slot) / TWAP_WINDOW_SLOTS;
    let mut anchor = m.band_anchor_q64;
    for _ in 1..elapsed.min(64) {
        anchor = clamp_band(twap, anchor);
    }
    let mark = clamp_band(twap, anchor);
    if elapsed > 0 {
        m.band_anchor_q64 = mark;
        m.band_anchor_slot += elapsed * TWAP_WINDOW_SLOTS;
    }
    (mark, mark != twap)
}

fn clamp_band(price: u128, anchor: u128) -> u128 {
    price.clamp(anchor * (BPS - BAND_BPS) / BPS, anchor * (BPS + BAND_BPS) / BPS)
}

/// The curve's volume proxy: `creator_fees_locked` grows with every curve trade
/// (80% of the creator fee) and only falls on a forfeit or a post-sellout claim.
/// Cheap to read, no per-trade hook needed in the launch program, and wash
/// volume costs its fees.
///
/// A Tier 0 market keeps a window start (slot and proxy value). It is retirable
/// once the window is at least RETIRE_IDLE_SLOTS old and the proxy grew by less
/// than RETIRE_MAX_VOLUME_FEES. A proxy that fell (forfeit) is never "quiet".
pub fn volume_window_quiet(m: &Market, c: &Curve, slot: u64) -> bool {
    m.vol_snap_slot > 0
        && slot.saturating_sub(m.vol_snap_slot) >= RETIRE_IDLE_SLOTS
        && c.creator_fees_locked >= m.vol_snap_fees
        && c.creator_fees_locked - m.vol_snap_fees < RETIRE_MAX_VOLUME_FEES
}

/// Run by `crank_funding`: starts the window if there is none (markets created
/// before it existed), restarts it after the proxy fell, and rolls it forward
/// when a full window has passed with enough volume (a quiet window is left
/// alone so the market stays retirable).
pub fn roll_volume_window(m: &mut Market, c: &Curve, slot: u64) {
    let f = c.creator_fees_locked;
    let restart = m.vol_snap_slot == 0
        || f < m.vol_snap_fees
        || (slot.saturating_sub(m.vol_snap_slot) >= RETIRE_IDLE_SLOTS && f - m.vol_snap_fees >= RETIRE_MAX_VOLUME_FEES);
    if restart {
        m.vol_snap_slot = slot;
        m.vol_snap_fees = f;
    }
}

/// Quanto PnL in USDC (6 dp): notional x (mark / entry - 1), sign by side.
pub fn pnl(p: &Position, mark: u128) -> i128 {
    if p.size_usd == 0 {
        return 0;
    }
    let size = p.size_usd as i128;
    let change = (mark as i128 - p.entry_price_q64 as i128) * size / p.entry_price_q64 as i128;
    if p.side == SIDE_LONG { change } else { -change }
}

pub fn funding_owed(p: &Position, index: i128) -> i128 {
    let owed = (p.size_usd as i128) * (index - p.funding_snapshot) / FUNDING_SCALE;
    if p.side == SIDE_LONG { owed } else { -owed }
}

fn accrue_funding(m: &mut Market, v: &Vault, sol_reserve: u64, now: i64) -> Result<()> {
    let dt = now - m.last_funding_ts;
    if dt <= 0 {
        return Ok(());
    }
    // If the SOL price is stale, fall back to the larger side so funding stays bounded.
    let cap = oi_cap(m, v, sol_reserve, now).unwrap_or(0).max(m.oi_long.max(m.oi_short)).max(1) as i128;
    let skew = m.oi_long as i128 - m.oi_short as i128;
    let rate = (FUNDING_BASE_PER_HOUR * skew / cap).clamp(-FUNDING_MAX_PER_HOUR, FUNDING_MAX_PER_HOUR);
    m.funding_index += rate * dt as i128 / 3_600;
    m.last_funding_ts = now;
    Ok(())
}

/// Per-side OI cap in USDC (6 dp): a share of the SOL behind the price
/// (virtual curve SOL at Tier 0, the pool's SOL after graduation), valued in
/// USD, optionally lowered by the market's override.
pub fn oi_cap(m: &Market, v: &Vault, sol_reserve: u64, now: i64) -> Result<u64> {
    require!(v.sol_usd_e6 > 0 && now - v.sol_usd_ts <= SOL_PRICE_MAX_AGE, PerpsError::StaleSolPrice);
    // lamports (1e9) x usd_e6 / 1e9 = usd_e6.
    let reserve_usd = (sol_reserve as u128) * (v.sol_usd_e6 as u128) / 1_000_000_000;
    let cap = (reserve_usd * v.tier0_cap_bps as u128 / BPS) as u64;
    Ok(if m.oi_cap_override > 0 { cap.min(m.oi_cap_override) } else { cap })
}

/// Per-side OI ceiling from LP capital: `LP_OI_CAP_BPS` of LP assets.
pub fn lp_oi_cap(lp_value: u64) -> u64 {
    (lp_value as u128 * LP_OI_CAP_BPS / BPS) as u64
}

/// Insurance is spent as soon as the market has a net loss to cover: after every
/// settlement (close, liquidation, ADL) the market's insurance is applied to its
/// net trader profit (`trader_net_pnl`, what LPs have lost on this market), and
/// that profit falls by the same amount. The USDC stays in the vault but leaves
/// `reserved`, so it becomes LP assets: LPs bear a payout, or a bad-debt gap,
/// only once the market's insurance is used up. Afterwards a market has either no
/// insurance or no net trader profit, so `trader_net_pnl` is net of insurance
/// and `check_budget` never counts money that has not been spent.
fn cover_with_insurance(v: &mut Vault, m: &mut Market) {
    if m.trader_net_pnl <= 0 || m.insurance == 0 {
        return;
    }
    let spend = (m.insurance as u128).min(m.trader_net_pnl as u128) as u64;
    m.insurance -= spend;
    v.reserved -= spend;
    m.trader_net_pnl -= spend as i128;
    emit!(InsuranceSpent { mint: m.mint, amount: spend });
}

/// Past its budget (a share of LP value) a market goes reduce-only and into ADL.
/// ADL mode ends when net trader profit is back under ADL_CLEAR_BPS of the budget
/// (checked wherever the budget is: fills, liquidations and ADL calls). The
/// reduce-only flag stays until the admin lifts it with `set_market_limits`,
/// because it may also have been set by hand.
///
/// F1 solvency guard: the market also goes into ADL while its open winners' unrealised profit
/// (`upnl_snap`, net of its insurance) exceeds what LPs would still own after paying every open winner
/// (`lp_value` = `lp_assets`), i.e. before that profit can outgrow the LP capital behind it. It clears with
/// the budget, once that profit is back under ADL_CLEAR_BPS of `lp_value`. Realised profit alone keeps
/// using the budget, so ordinary winning streaks are not deleveraged.
fn check_budget(m: &mut Market, lp_value: u64) {
    let budget = (lp_value as u128 * tier_params(m.tier).budget_bps / BPS) as i128;
    let upnl = m.upnl_snap as i128;
    if m.trader_net_pnl > budget || upnl > lp_value as i128 {
        m.reduce_only = true;
        if !m.adl_mode {
            m.adl_mode = true;
            emit!(BudgetExhausted { mint: m.mint, trader_net_pnl: m.trader_net_pnl as i64 });
        }
    } else if m.adl_mode && m.trader_net_pnl * (BPS as i128) <= budget * ADL_CLEAR_BPS && upnl * (BPS as i128) <= lp_value as i128 * ADL_CLEAR_BPS {
        m.adl_mode = false;
        emit!(AdlCleared { mint: m.mint, trader_net_pnl: m.trader_net_pnl as i64 });
    }
}

/// F1: the LP assets market `m` needs behind it to stay within the limits a withdrawal must keep:
/// its larger side within GROSS_CAP_MULT x `lp_oi_cap` (the open-time cap), its realised net trader
/// profit within its budget, and its unrealised profit within the solvency guard (`check_budget`).
/// Rounded up, so `lp >= lp_needed(m)` implies all three hold.
pub fn lp_needed(m: &Market) -> u64 {
    let side = m.oi_long.max(m.oi_short) as u128;
    let for_side = (side * BPS).div_ceil(LP_OI_CAP_BPS * GROSS_CAP_MULT as u128);
    let for_budget = if m.trader_net_pnl > 0 { (m.trader_net_pnl as u128 * BPS).div_ceil(tier_params(m.tier).budget_bps) } else { 0 };
    let need = for_side.max(for_budget).max(m.upnl_snap as u128);
    need.min(u64::MAX as u128) as u64
}

/// Unrealised profit net of funding per unit of collateral (x1e6), for ADL ordering.
fn profit_ratio(p: &Position, mark: u128, funding_index: i128) -> i128 {
    (pnl(p, mark) - funding_owed(p, funding_index)) * 1_000_000 / (p.collateral.max(1) as i128)
}

/// F1: books an unpaid part of a settlement's profit (`lp_backed_payout`). The trader's realised PnL and the
/// market's net trader profit fall by it (it was never paid), and the market goes reduce-only and into ADL.
fn book_shortfall(m: &mut Market, p: &Position, realized: i128, shortfall: u64) -> i128 {
    if shortfall == 0 {
        return realized;
    }
    m.trader_net_pnl -= shortfall as i128;
    m.reduce_only = true;
    if !m.adl_mode {
        m.adl_mode = true;
        emit!(BudgetExhausted { mint: m.mint, trader_net_pnl: m.trader_net_pnl.min(i64::MAX as i128) as i64 });
    }
    emit!(PayoutShortfall { owner: p.owner, market: p.market, side: p.side, shortfall });
    realized - shortfall as i128
}

/// Returns (payout to trader, realised PnL to trader net of funding, floored
/// at losing all collateral). Fee is deducted from the payout.
fn settle_close(p: &Position, m: &Market, mark: u128, fee: u64) -> Result<(u64, i128)> {
    let gross = pnl(p, mark) - funding_owed(p, m.funding_index);
    let realized = gross.max(-(p.collateral as i128));
    let equity = (p.collateral as i128 + realized - fee as i128).max(0);
    Ok((equity as u64, realized))
}

/// `OrderRejected.reason`: the fill price was outside the order's bound.
pub const REJECT_PRICE: u8 = 0;
/// The order had expired.
pub const REJECT_EXPIRED: u8 = 1;
/// A new open or increase on a pool with no price history yet.
pub const REJECT_WARMUP: u8 = 2;
/// An increase queued before the vault was paused.
pub const REJECT_PAUSED: u8 = 3;
/// F2: an increase whose collateral (with the position's, net of funding) is below its open fee.
pub const REJECT_COLLATERAL: u8 = 4;
/// A queued opening order with nothing left to fill: its side's opening cap was zero,
/// or its owner's account share was used up.
pub const REJECT_OPENING_CAP: u8 = 5;

/// Returns an order's escrowed collateral to its owner and reports the rejection.
fn refund_order<'info>(
    vault: &mut Account<'info, Vault>,
    order: &OrderRequest,
    vault_usdc: &Account<'info, TokenAccount>,
    owner_usdc: &Account<'info, TokenAccount>,
    token_program: &Program<'info, Token>,
    reason: u8,
) -> Result<()> {
    if order.collateral > 0 {
        vault.trader_collateral -= order.collateral;
        pay_from_vault(vault, vault_usdc, owner_usdc, token_program, order.collateral)?;
    }
    emit!(OrderRejected { owner: order.owner, market: order.market, reason });
    Ok(())
}

fn reset_position(p: &mut Position) {
    p.size_usd = 0;
    p.collateral = 0;
    p.entry_price_q64 = 0;
    p.funding_snapshot = 0;
}

/// Splits a trading fee: 60% stays with LPs, 20% protocol (half of that to
/// the executing keeper), 10% creator, 10% market insurance.
fn distribute_fee<'info>(
    v: &mut Account<'info, Vault>,
    m: &mut Market,
    fee: u64,
    vault_usdc: &Account<'info, TokenAccount>,
    keeper_usdc: &Account<'info, TokenAccount>,
    token_program: &Program<'info, Token>,
) -> Result<()> {
    let protocol = fee * 20 / 100;
    let keeper = protocol / 2;
    let creator = fee / 10;
    let insurance = fee / 10;
    // The creator's share is split 20/80: early (claimable now) and locked
    // (claimable at graduation, forfeited to protocol_fees after 30 days). Both
    // stay in `reserved`, so the total added to it is unchanged.
    let (creator_early, creator_locked) = ringside_launch::split_creator_fee(creator);
    v.protocol_fees += protocol - keeper;
    m.creator_fees += creator_early;
    m.creator_fees_locked += creator_locked;
    m.insurance += insurance;
    v.reserved += protocol - keeper + creator + insurance;
    pay_from_vault(v, vault_usdc, keeper_usdc, token_program, keeper)
}

/// Shares minted for `amount` USDC at the vault's current share price, with
/// VIRTUAL_SHARES / VIRTUAL_ASSETS added to the pool (rounds down: the vault
/// keeps the remainder). Refused while shares exist but no assets back them:
/// a new depositor would be minted against worthless old shares.
fn shares_for(v: &Vault, assets: u64, amount: u64) -> Result<u64> {
    require!(v.total_shares == 0 || assets > 0, PerpsError::VaultHasNoAssets);
    let shares = (amount as u128) * (v.total_shares as u128 + VIRTUAL_SHARES) / (assets as u128 + VIRTUAL_ASSETS);
    let shares = u64::try_from(shares).map_err(|_| ProgramError::ArithmeticOverflow)?;
    require!(shares > 0, PerpsError::ZeroAmount);
    Ok(shares)
}

/// USDC paid for `shares` out of a pool of `assets` and `total_shares`, with the
/// same virtual offset as `shares_for` (rounds down: the vault keeps the remainder).
pub fn assets_for_shares(shares: u64, assets: u64, total_shares: u64) -> Result<u64> {
    let amount = (shares as u128) * (assets as u128 + VIRTUAL_ASSETS) / (total_shares as u128 + VIRTUAL_SHARES);
    Ok(u64::try_from(amount).map_err(|_| ProgramError::ArithmeticOverflow)?)
}

/// USDC that belongs to LPs: balance minus trader collateral, reserved
/// fees/insurance, and traders' unrealised profit (`Vault.unrealised_profit`,
/// the sum of every market's last snapshot, see `refresh_upnl`). Unrealised
/// trader LOSSES are not credited (they would need per-position collateral
/// floors): LP value is conservative, never above what LPs could withdraw.
pub fn lp_assets(v: &Vault, balance: u64) -> u64 {
    balance
        .saturating_sub(v.trader_collateral)
        .saturating_sub(v.reserved)
        .saturating_sub(v.unrealised_profit)
}

/// F1: the LP assets the markets need behind them (`lp_needed`), for `withdraw_liquidity`. With remaining
/// accounts (already checked by `check_upnl_fresh` to be every market with open interest, freshly
/// refreshed) it is read from them; without, from the newest complete checkpoint sweep
/// (`lp_needed_checked`, raised by every refresh since), which must be the one `upnl_checked_slot` refers to.
pub fn withdrawal_lp_needed(v: &Vault, rem: &[AccountInfo]) -> Result<u64> {
    if !rem.is_empty() {
        let mut max = 0u64;
        for info in rem {
            let m = Market::try_deserialize(&mut &info.try_borrow_data()?[..]).map_err(|_| error!(PerpsError::BadMarketAccount))?;
            max = max.max(lp_needed(&m));
        }
        return Ok(max);
    }
    if v.oi_markets == 0 {
        return Ok(0);
    }
    require!(v.lp_needed_epoch != 0 && v.lp_needed_epoch == v.upnl_checked_slot, PerpsError::StaleCheckpoint);
    Ok(v.lp_needed_checked)
}

/// F1: what a settlement may pay out without touching other traders' collateral (`trader_collateral`,
/// which no longer includes the settling position) or `reserved` fees and insurance: the vault's USDC
/// balance less both. Returns (paid, shortfall). A shortfall is the LP vault's insolvency on this
/// market: the trader is paid what LPs own and the rest of the profit is not paid (socialised onto the
/// winner closing last; ADL, which the market is put into, normally closes winners before this).
pub fn lp_backed_payout(v: &Vault, balance: u64, payout: u64) -> (u64, u64) {
    let free = balance.saturating_sub(v.trader_collateral).saturating_sub(v.reserved);
    let paid = payout.min(free);
    (paid, payout - paid)
}

/// True when `net_oi_total` fits within `MAX_NET_UTIL_BPS` of `lp_value`.
pub fn net_within_lp(net_oi_total: u64, lp_value: u64) -> bool {
    (net_oi_total as u128) * BPS <= (lp_value as u128) * MAX_NET_UTIL_BPS
}

/// |oi_long - oi_short|: the net exposure the vault carries on this market.
pub fn net_oi(m: &Market) -> u64 {
    m.oi_long.abs_diff(m.oi_short)
}

/// Size per unit of entry price, Q64.64: what `Market.units_*` sum over positions.
pub fn pos_units(size: u64, entry_q64: u128) -> u128 {
    if size == 0 || entry_q64 == 0 { 0 } else { ((size as u128) << 64) / entry_q64 }
}

/// Keeps a market's and the vault's aggregates in step with one position's
/// change from `old` to `new` (size, entry price). Call after `oi_long/oi_short`
/// were updated; `net0` is `net_oi(market)` from before that update.
pub fn sync_position(v: &mut Vault, m: &mut Market, side: u8, old: (u64, u128), new: (u64, u128), net0: u64) {
    let (ou, nu) = (pos_units(old.0, old.1), pos_units(new.0, new.1));
    let units = if side == SIDE_LONG { &mut m.units_long } else { &mut m.units_short };
    *units = units.saturating_sub(ou).saturating_add(nu);
    if old.0 == 0 && new.0 > 0 {
        m.open_positions = m.open_positions.saturating_add(1);
    } else if old.0 > 0 && new.0 == 0 {
        m.open_positions = m.open_positions.saturating_sub(1);
    }
    v.net_oi_total = v.net_oi_total.saturating_sub(net0).saturating_add(net_oi(m));
    let active = m.oi_long > 0 || m.oi_short > 0;
    if active != m.oi_counted {
        m.oi_counted = active;
        v.oi_markets = if active { v.oi_markets.saturating_add(1) } else { v.oi_markets.saturating_sub(1) };
        if !active {
            // Gone from the active set: it no longer counts toward the sweep, and if it regains open
            // interest it must be refreshed again (sweep invariant, see `sweep_begin`).
            if v.checkpoint_epoch_slot != 0 && m.checkpoint_epoch == v.checkpoint_epoch_slot {
                v.checkpoint_count = v.checkpoint_count.saturating_sub(1);
            }
            m.checkpoint_epoch = 0;
        }
    }
}

/// Traders' unrealised profit on a market at `mark`, from the aggregates:
/// long PnL = mark x sum(size/entry) - sum(size), short PnL = sum(size) - mark x
/// sum(size/entry). Each side counts only when positive (losers are not credited,
/// and a loser's loss beyond its collateral is not netted against winners).
/// Insurance already earmarked for this market covers part of it.
pub fn unrealised_profit_at(m: &Market, mark: u128) -> u64 {
    let value = |units: u128| units.checked_mul(mark).map(|x| x >> 64).unwrap_or(u128::MAX >> 1);
    let long = value(m.units_long).saturating_sub(m.oi_long as u128);
    let short = (m.oi_short as u128).saturating_sub(value(m.units_short));
    u64::try_from(long.saturating_add(short).saturating_sub(m.insurance as u128)).unwrap_or(u64::MAX)
}

/// Recomputes this market's contribution to `Vault.unrealised_profit`.
pub fn refresh_upnl(v: &mut Vault, m: &mut Market, mark: u128, slot: u64) {
    let new = unrealised_profit_at(m, mark);
    v.unrealised_profit = v.unrealised_profit.saturating_sub(m.upnl_snap).saturating_add(new);
    m.upnl_snap = new;
    m.upnl_slot = slot;
    note_lp_needed(v, m);
}

/// How old (slots) a market's unrealised-profit snapshot may be when LP shares are priced.
/// One TWAP window (about 5 minutes); the keeper cranks every market about once a minute.
pub const UPNL_MAX_AGE_SLOTS: u64 = TWAP_WINDOW_SLOTS;

/// LP pricing guard. `Vault.unrealised_profit` is a sum of per-market snapshots that only move when
/// the market is traded, liquidated, ADL'd or cranked, so a stalled keeper leaves it stale and shares
/// would be priced off a wrong NAV. `rem` must be EVERY market with open interest (each once) and
/// each must have been refreshed within `UPNL_MAX_AGE_SLOTS`. Markets without open interest may
/// be passed and are ignored.
pub fn check_upnl_fresh(v: &Vault, rem: &[AccountInfo], slot: u64) -> Result<()> {
    let mut seen: Vec<Pubkey> = Vec::new();
    let mut active: u32 = 0;
    for info in rem {
        require_keys_eq!(*info.owner, crate::ID, PerpsError::BadMarketAccount);
        require!(!seen.contains(info.key), PerpsError::BadMarketAccount);
        seen.push(*info.key);
        let m = Market::try_deserialize(&mut &info.try_borrow_data()?[..]).map_err(|_| error!(PerpsError::BadMarketAccount))?;
        if m.oi_long > 0 || m.oi_short > 0 {
            active += 1;
            require!(slot.saturating_sub(m.upnl_slot) <= UPNL_MAX_AGE_SLOTS, PerpsError::StaleSnapshot);
        }
    }
    require!(active == v.oi_markets, PerpsError::MarketsMissing);
    Ok(())
}

/// What the LP-pricing instructions require. Without remaining accounts: no market has open
/// interest, or the vault's checkpoint (`checkpoint_upnl`) is no older than `UPNL_MAX_AGE_SLOTS`.
/// With remaining accounts: the older direct check (`check_upnl_fresh`), for callers that pass every
/// active market and would rather not wait for a checkpoint. Nobody is ever forced to pass markets.
pub fn require_upnl_checkpoint(v: &Vault, rem: &[AccountInfo], slot: u64) -> Result<()> {
    if !rem.is_empty() {
        return check_upnl_fresh(v, rem, slot);
    }
    if v.oi_markets == 0 {
        return Ok(());
    }
    require!(checkpoint_fresh(v, slot), PerpsError::StaleCheckpoint);
    Ok(())
}

pub fn checkpoint_fresh(v: &Vault, slot: u64) -> bool {
    v.upnl_checked_slot > 0 && slot.saturating_sub(v.upnl_checked_slot) <= UPNL_MAX_AGE_SLOTS
}

/// A running sweep can be restarted (`start = true`) once it is this old.
pub const SWEEP_RESTART_SLOTS: u64 = UPNL_MAX_AGE_SLOTS / 4;

/// THE CHECKPOINT. LP pricing needs every market with open interest to have a recent unrealised-profit
/// snapshot, but a transaction cannot carry every market (anyone can open dust in many), so the
/// markets are refreshed in batches over several transactions (`checkpoint_upnl`) and the vault
/// remembers the result.
///
/// A sweep starts at `checkpoint_epoch_slot` (the slot of its first batch). `Market.checkpoint_epoch`
/// records which sweep last counted a market. INVARIANT, between instructions:
///   `checkpoint_count` = number of markets with `oi_counted` whose `checkpoint_epoch` equals the
///   sweep's epoch (so each was refreshed by this sweep, at a slot >= the epoch),
/// kept by three rules: (1) the sweep counts a market only when it has open interest and its
/// `checkpoint_epoch` differs, right after refreshing it (so no market counts twice); (2) a market
/// that loses its open interest is uncounted and its `checkpoint_epoch` cleared (`sync_position`), so
/// when it regains open interest, and a market that gains OI mid-sweep in the first place, has to be
/// refreshed (again) to count; (3) a new sweep resets the count to 0, and as epochs are distinct
/// slots no market's old stamp can equal the new epoch. `oi_markets` is the number of `oi_counted`
/// markets, so `checkpoint_count == oi_markets` means every active market was refreshed at or after
/// the epoch, and only then does `upnl_checked_slot` advance (to the epoch, the OLDEST refresh in the
/// sweep). A market that opens after completion is refreshed by the opening trade itself.
///
/// Begins or continues a sweep at `slot`. A sweep older than `UPNL_MAX_AGE_SLOTS` (or none) is
/// replaced; `start` replaces one that is at least `SWEEP_RESTART_SLOTS` old. A restart in the slot
/// of the current epoch is a no-op.
pub fn sweep_begin(v: &mut Vault, slot: u64, start: bool) {
    let age = slot.saturating_sub(v.checkpoint_epoch_slot);
    let none = v.checkpoint_epoch_slot == 0;
    let replace = none || age > UPNL_MAX_AGE_SLOTS || (start && age >= SWEEP_RESTART_SLOTS);
    if replace && v.checkpoint_epoch_slot != slot.max(1) {
        v.checkpoint_epoch_slot = slot.max(1);
        v.checkpoint_count = 0;
        v.lp_needed_sweep = 0;
    }
}

/// Call right after `m` was refreshed in the current sweep.
pub fn sweep_note(v: &mut Vault, m: &mut Market) {
    if m.oi_counted && m.checkpoint_epoch != v.checkpoint_epoch_slot {
        m.checkpoint_epoch = v.checkpoint_epoch_slot;
        v.checkpoint_count = v.checkpoint_count.saturating_add(1);
    }
}

/// Moves `upnl_checked_slot` once every active market was counted by this sweep.
pub fn sweep_finish(v: &mut Vault) {
    if v.checkpoint_count == v.oi_markets {
        v.upnl_checked_slot = v.upnl_checked_slot.max(v.checkpoint_epoch_slot);
        if v.upnl_checked_slot == v.checkpoint_epoch_slot {
            v.lp_needed_checked = v.lp_needed_sweep;
            v.lp_needed_epoch = v.checkpoint_epoch_slot;
        }
    }
}

/// F1: records a refreshed market's `lp_needed` for the withdrawal check.
pub fn note_lp_needed(v: &mut Vault, m: &Market) {
    let need = lp_needed(m);
    v.lp_needed_sweep = v.lp_needed_sweep.max(need);
    v.lp_needed_checked = v.lp_needed_checked.max(need);
}

/// The refresh `crank_funding` does, shared with the checkpoint.
#[inline(never)]
fn crank_market(v: &mut Vault, m: &mut Market, curve: &Curve, rem: &[AccountInfo], clock: &Clock) -> Result<()> {
    anchor_at_cross(m, curve);
    let view = price_view(m, curve, rem, clock.slot, clock.unix_timestamp)?;
    accrue_funding(m, v, view.sol_reserve, clock.unix_timestamp)?;
    let (mark, _) = mark_price(m, &view, clock.slot);
    // Keeps the vault's unrealised-profit deduction fresh for markets nobody trades in.
    refresh_upnl(v, m, mark, clock.slot);
    roll_vol_ref(m, view.twap, clock.slot);
    if m.tier == 0 {
        roll_volume_window(m, curve, clock.slot);
    }
    Ok(())
}

#[inline(never)]
fn load_curve(info: &AccountInfo) -> Result<Box<Curve>> {
    require_keys_eq!(*info.owner, ringside_launch::ID, PerpsError::BadMarketAccount);
    Ok(Box::new(Curve::try_deserialize(&mut &info.try_borrow_data()?[..]).map_err(|_| error!(PerpsError::BadMarketAccount))?))
}

/// One market group of a `checkpoint_upnl` batch at the start of `rem`: refreshes it, counts it and
/// saves it. Returns how many accounts the group used.
#[inline(never)]
fn checkpoint_market(v: &mut Vault, rem: &[AccountInfo], seen: &mut Vec<Pubkey>, clock: &Clock) -> Result<usize> {
    let info = &rem[0];
    require_keys_eq!(*info.owner, crate::ID, PerpsError::BadMarketAccount);
    require!(info.is_writable && !seen.contains(info.key), PerpsError::BadMarketAccount);
    seen.push(*info.key);
    let mut m = Box::new(Market::try_deserialize(&mut &info.try_borrow_data()?[..]).map_err(|_| error!(PerpsError::BadMarketAccount))?);
    let curve_info = rem.get(1).ok_or(error!(PerpsError::BadMarketAccount))?;
    require_keys_eq!(*curve_info.key, m.curve, PerpsError::BadMarketAccount);
    let curve = load_curve(curve_info)?;
    let used = if m.tier == 0 { 2 } else { 6 };
    require!(rem.len() >= used, PerpsError::BadPool);
    crank_market(v, &mut m, &curve, &rem[2..used], clock)?;
    sweep_note(v, &mut m);
    let mut data = info.try_borrow_mut_data()?;
    m.try_serialize(&mut &mut data[..])?;
    Ok(used)
}

fn pay_from_vault<'info>(
    v: &Account<'info, Vault>,
    from: &Account<'info, TokenAccount>,
    to: &Account<'info, TokenAccount>,
    token_program: &Program<'info, Token>,
    amount: u64,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let seeds: &[&[&[u8]]] = &[&[SEED_VAULT, &[v.bump]]];
    token::transfer(
        CpiContext::new_with_signer(
            token_program.to_account_info(),
            Transfer { from: from.to_account_info(), to: to.to_account_info(), authority: v.to_account_info() },
            seeds,
        ),
        amount,
    )
}

/// `pay_from_vault` to an account that is not deserialized as a `TokenAccount` (checked by the caller).
fn pay_token_from_vault<'info>(
    v: &Account<'info, Vault>,
    from: &Account<'info, TokenAccount>,
    to: &AccountInfo<'info>,
    token_program: &Program<'info, Token>,
    amount: u64,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let seeds: &[&[&[u8]]] = &[&[SEED_VAULT, &[v.bump]]];
    token::transfer(
        CpiContext::new_with_signer(
            token_program.to_account_info(),
            Transfer { from: from.to_account_info(), to: to.clone(), authority: v.to_account_info() },
            seeds,
        ),
        amount,
    )
}

/// True if `info` is an initialized, unfrozen SPL token account for `mint` owned by `owner`:
/// one a payout to `owner` can be sent to. Never errors.
pub fn is_owner_usdc_account(info: &AccountInfo, mint: &Pubkey, owner: &Pubkey) -> bool {
    use anchor_spl::token::spl_token::{self, state::{Account as SplAccount, AccountState}};
    use anchor_lang::solana_program::program_pack::Pack;
    if *info.owner != spl_token::ID || info.data_len() != SplAccount::LEN {
        return false;
    }
    let Ok(data) = info.try_borrow_data() else { return false };
    match SplAccount::unpack(&data) {
        Ok(a) => a.mint == *mint && a.owner == *owner && a.state == AccountState::Initialized,
        Err(_) => false,
    }
}

fn mul_bps(amount: u64, bps: u128) -> u64 {
    ((amount as u128) * bps / BPS) as u64
}

fn apply_signed(value: u64, delta: i128) -> Result<u64> {
    let r = value as i128 + delta;
    require!(r >= 0, PerpsError::Insolvent);
    Ok(r as u64)
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

#[account]
#[derive(InitSpace)]
pub struct Vault {
    pub authority: Pubkey,
    pub price_authority: Pubkey,
    pub usdc_mint: Pubkey,
    pub total_shares: u64,
    /// USDC posted by traders (open positions and pending orders).
    pub trader_collateral: u64,
    /// Protocol fees, creator fees and insurance not yet paid out.
    pub reserved: u64,
    pub protocol_fees: u64,
    pub sol_usd_e6: u64,
    pub sol_usd_ts: i64,
    pub tier0_cap_bps: u16,
    pub skew_cap_bps: u16,
    pub paused: bool,
    pub bump: u8,
    /// Sum over markets of |oi_long - oi_short|: the net exposure the vault
    /// carries. APPENDED after `bump` (`resize_vault` grows older vaults; a
    /// resized vault starts at 0, so positions opened before the upgrade are not
    /// counted). Gates opens and LP withdrawals.
    pub net_oi_total: u64,
    /// Sum over markets of `Market.upnl_snap`: traders' unrealised profit the
    /// vault would owe, deducted from LP assets. APPENDED after `net_oi_total`.
    pub unrealised_profit: u64,
    /// Number of markets with open interest (each market's `oi_counted` flag). LP
    /// deposits and withdrawals must be given exactly these markets (as remaining
    /// accounts) so their `upnl_slot` freshness can be checked. APPENDED after
    /// `unrealised_profit`; a resized vault starts at 0.
    pub oi_markets: u32,
    /// Start slot of the current unrealised-profit sweep (`checkpoint_upnl`, see `sweep_begin`); 0 = none.
    /// APPENDED after `oi_markets`.
    pub checkpoint_epoch_slot: u64,
    /// Markets with open interest counted by the current sweep. APPENDED.
    pub checkpoint_count: u32,
    /// Start of the newest COMPLETE sweep: every market with open interest was refreshed at or after
    /// this slot. LP pricing needs it within `UPNL_MAX_AGE_SLOTS`. APPENDED.
    pub upnl_checked_slot: u64,
    /// F1: the largest `lp_needed` of any market, as seen by the sweep in progress (reset when a sweep
    /// starts, raised by every market it refreshes). APPENDED: a resized vault reads 0, and
    /// `lp_needed_epoch` 0 then refuses checkpoint-path withdrawals until a sweep completes.
    pub lp_needed_sweep: u64,
    /// `lp_needed_sweep` of the newest complete sweep, raised by every refresh since (cranks, fills):
    /// what `withdraw_liquidity` checks the remaining LP assets against when no markets are passed. APPENDED.
    pub lp_needed_checked: u64,
    /// The sweep epoch `lp_needed_checked` belongs to (equals `upnl_checked_slot` when current). APPENDED.
    pub lp_needed_epoch: u64,
}

#[account]
#[derive(InitSpace)]
pub struct WithdrawalRequest {
    pub owner: Pubkey,
    pub shares: u64,
    pub unlock_ts: i64,
    pub bump: u8,
    /// LP assets and total shares when the request was made (the share price it
    /// can't be paid above). APPENDED after `bump`: requests made before these
    /// existed need `resize_withdrawal`, and read as zero = no recorded price.
    pub request_assets: u64,
    pub request_total_shares: u64,
    /// When the request was last cancelled (0 = never). APPENDED: requests
    /// from before need `resize_withdrawal`, and read as never cancelled.
    pub cancel_ts: i64,
}

#[account]
#[derive(InitSpace)]
pub struct Registry {
    pub live_tier0: u32,
    pub max_live_tier0: u32,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Retired {
    pub market: Pubkey,
    pub bump: u8,
}

/// Who owns protocol-owned liquidity (set by the vault authority).
#[account]
#[derive(InitSpace)]
pub struct TreasuryConfig {
    pub treasury: Pubkey,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct LpAccount {
    pub owner: Pubkey,
    pub shares: u64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Market {
    pub mint: Pubkey,
    pub curve: Pubkey,
    pub creator: Pubkey,
    pub tier: u8,
    pub created_slot: u64,
    pub oi_long: u64,
    pub oi_short: u64,
    pub oi_cap_override: u64,
    pub funding_index: i128,
    pub last_funding_ts: i64,
    pub band_anchor_q64: u128,
    pub band_anchor_slot: u64,
    /// Realised PnL paid to traders net of losses (positive = vault lost).
    pub trader_net_pnl: i128,
    pub insurance: u64,
    pub creator_fees: u64,
    pub reduce_only: bool,
    pub adl_mode: bool,
    pub bump: u8,
    /// Locked 80% of creator fees. APPENDED after `bump`: markets created
    /// before this field existed need `resize_market`.
    pub creator_fees_locked: u64,
    /// The Raydium pool this market prices from, fixed once at `graduate_market`.
    /// APPENDED after `creator_fees_locked` (`resize_market` grows older
    /// markets). All zero = no stored pool: a Tier 0 market, or one that
    /// graduated before this field existed, whose pool is Raydium's
    /// canonical address for the mint (see `expected_pool`).
    pub pool: Pubkey,
    /// The curve's final price (Q64.64), set at `graduate_market`: what a
    /// graduated market is priced at until its pool has TWAP history. APPENDED
    /// after `pool`. Zero for Tier 0 markets and for markets that graduated before
    /// it existed (they fall back to the band anchor, see `warmup_price`).
    pub grad_price_q64: u128,
    /// Start of the retirement volume window: slot and the curve's
    /// `creator_fees_locked` then. APPENDED after `grad_price_q64`. Zero slot =
    /// not started (the keeper's `crank_funding` starts it).
    pub vol_snap_slot: u64,
    pub vol_snap_fees: u64,
    /// Open positions (size > 0) in this market. APPENDED after `vol_snap_fees`
    /// (`resize_market` grows older markets; they start at 0 = unknown, which
    /// disables the complete-ADL-ordering check).
    pub open_positions: u32,
    /// Sum of size / entry price (Q64.64 fixed point: (size << 64) / entry) over
    /// open long / short positions. With `oi_*` this gives the market's aggregate
    /// unrealised PnL at any mark in O(1). APPENDED after `open_positions`.
    pub units_long: u128,
    pub units_short: u128,
    /// This market's last-computed unrealised trader profit (net of its
    /// insurance), already included in `Vault.unrealised_profit`. APPENDED.
    pub upnl_snap: u64,
    /// Slot of the last `refresh_upnl` for this market. APPENDED after `upnl_snap`.
    pub upnl_slot: u64,
    /// True while this market is counted in `Vault.oi_markets` (it has open interest). APPENDED.
    pub oi_counted: bool,
    /// Reference TWAP for the volatility level, and the slot it was taken. Rolled forward at most once per
    /// `VOL_REF_SLOTS` (`roll_vol_ref`). APPENDED after `oi_counted`; zero = not started.
    pub vol_ref_q64: u128,
    pub vol_ref_slot: u64,
    /// The reference before the last roll (0 when that is older than two windows). The level compares the
    /// current TWAP with this, so it always looks back one to two windows. APPENDED.
    pub vol_prev_q64: u128,
    /// Epoch of the checkpoint sweep that last counted this market (0 = none, or it left the active set
    /// since). APPENDED after `vol_prev_q64`; `resize_market` grows older markets.
    pub checkpoint_epoch: u64,
    /// Opening queue (PR 13). APPENDED after `checkpoint_epoch`. The launch's
    /// `window_end_slot` for a market made during its opening window, else 0
    /// (markets made after the cross, and older markets once resized).
    pub opening_end_slot: u64,
    /// Total size queued per side (long, short): the denominator of the pro-rata fill.
    pub queued_usd: [u64; 2],
    /// Queued orders not yet filled or refunded.
    pub queued_orders: u32,
    /// True once the first queued order filled and fixed `opening_fill_bps`.
    pub opening_set: bool,
    /// Share (bps) of every queued order that fills, per side.
    pub opening_fill_bps: [u16; 2],
}

#[account]
#[derive(InitSpace)]
pub struct Position {
    pub owner: Pubkey,
    pub market: Pubkey,
    pub side: u8,
    /// Margin of an open position. On a flat one (`size_usd == 0`) it is an ADL payout the owner's
    /// USDC account could not receive (RT-02), claimable with `claim_settlement` and used as margin
    /// by the owner's next open on this position. Counted in `Vault::trader_collateral` either way.
    pub collateral: u64,
    pub size_usd: u64,
    pub entry_price_q64: u128,
    pub funding_snapshot: i128,
    pub opened_slot: u64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct OrderRequest {
    pub owner: Pubkey,
    pub market: Pubkey,
    pub side: u8,
    pub kind: u8,
    pub collateral: u64,
    pub size_usd: u64,
    pub acceptable_price_q64: u128,
    pub request_slot: u64,
    pub bump: u8,
    pub rent_payer: Pubkey,
    /// Requested during the opening window (`request_opening_order`). APPENDED:
    /// upgrade with no orders open, since a shorter account doesn't read.
    pub opening: bool,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct OrderArgs {
    pub side: u8,
    pub kind: u8,
    pub collateral: u64,
    pub size_usd: u64,
    pub acceptable_price_q64: u128,
}

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

#[derive(Accounts)]
pub struct InitializeVault<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(init, payer = authority, space = 8 + Vault::INIT_SPACE, seeds = [SEED_VAULT], bump)]
    pub vault: Box<Account<'info, Vault>>,
    pub usdc_mint: Box<Account<'info, Mint>>,
    /// This program's ProgramData account, which the upgradeable loader keeps at
    /// the PDA of the program id and which names the upgrade authority. Only that
    /// authority may initialize: whoever calls first becomes vault admin and
    /// picks the USDC mint.
    #[account(
        seeds = [crate::ID.as_ref()], bump, seeds::program = anchor_lang::solana_program::bpf_loader_upgradeable::ID,
        constraint = program_data.upgrade_authority_address == Some(authority.key()) @ PerpsError::NotUpgradeAuthority
    )]
    pub program_data: Account<'info, ProgramData>,
    #[account(init, payer = authority, seeds = [SEED_VAULT_USDC], bump, token::mint = usdc_mint, token::authority = vault)]
    pub vault_usdc: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AdminVault<'info> {
    pub authority: Signer<'info>,
    #[account(mut, seeds = [SEED_VAULT], bump = vault.bump, has_one = authority)]
    pub vault: Account<'info, Vault>,
}

pub const SEED_PENDING_AUTHORITY: &[u8] = b"pending_authority";

/// A proposed admin handover, waiting for the successor to accept.
#[account]
#[derive(InitSpace)]
pub struct PendingAuthority {
    pub new_authority: Pubkey,
    pub bump: u8,
}

#[derive(Accounts)]
pub struct ProposeAuthority<'info> {
    pub authority: Signer<'info>,
    #[account(seeds = [SEED_VAULT], bump = vault.bump, has_one = authority)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(init_if_needed, payer = payer, space = 8 + PendingAuthority::INIT_SPACE, seeds = [SEED_PENDING_AUTHORITY], bump)]
    pub pending: Box<Account<'info, PendingAuthority>>,
    pub system_program: Program<'info, System>,
    /// Pays rent for `pending`. Separate from `authority` so an admin that can sign but
    /// can't pay (a PDA owned by another program, e.g. a Winternitz post-quantum vault,
    /// whose account carries data) can still hand authority on. Grants no power.
    #[account(mut)]
    pub payer: Signer<'info>,
}

#[derive(Accounts)]
pub struct AcceptAuthority<'info> {
    #[account(mut)]
    pub new_authority: Signer<'info>,
    #[account(mut, seeds = [SEED_VAULT], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [SEED_PENDING_AUTHORITY], bump = pending.bump, close = new_authority)]
    pub pending: Box<Account<'info, PendingAuthority>>,
}

#[derive(Accounts)]
pub struct RefreshSolPrice<'info> {
    #[account(mut, seeds = [SEED_VAULT], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    /// CHECK: Pyth PriceUpdateV2, owner checked here and contents in pyth::read_sol_usd.
    #[account(owner = pyth::RECEIVER)]
    pub price_update: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct GraduateMarket<'info> {
    #[account(mut, has_one = curve)]
    pub market: Box<Account<'info, Market>>,
    pub curve: Box<Account<'info, Curve>>,
    #[account(mut, seeds = [SEED_REGISTRY], bump = registry.bump)]
    pub registry: Box<Account<'info, Registry>>,
    /// CHECK: exists only if the market was retired (its slot already freed).
    #[account(seeds = [SEED_RETIRED, market.key().as_ref()], bump)]
    pub retired: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct RetireMarket<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, has_one = curve)]
    pub market: Box<Account<'info, Market>>,
    pub curve: Box<Account<'info, Curve>>,
    #[account(mut, seeds = [SEED_REGISTRY], bump = registry.bump)]
    pub registry: Box<Account<'info, Registry>>,
    #[account(init, payer = payer, space = 8 + Retired::INIT_SPACE, seeds = [SEED_RETIRED, market.key().as_ref()], bump)]
    pub retired: Box<Account<'info, Retired>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AdminRetireMarket<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(seeds = [SEED_VAULT], bump = vault.bump, has_one = authority)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut)]
    pub market: Box<Account<'info, Market>>,
    #[account(mut, seeds = [SEED_REGISTRY], bump = registry.bump)]
    pub registry: Box<Account<'info, Registry>>,
    #[account(init, payer = authority, space = 8 + Retired::INIT_SPACE, seeds = [SEED_RETIRED, market.key().as_ref()], bump)]
    pub retired: Box<Account<'info, Retired>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SetMarketLimit<'info> {
    pub authority: Signer<'info>,
    #[account(seeds = [SEED_VAULT], bump = vault.bump, has_one = authority)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [SEED_REGISTRY], bump = registry.bump)]
    pub registry: Box<Account<'info, Registry>>,
}

#[derive(Accounts)]
pub struct RequestWithdrawal<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(seeds = [SEED_VAULT], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(seeds = [SEED_VAULT_USDC], bump)]
    pub vault_usdc: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [SEED_LP, owner.key().as_ref()], bump = lp.bump, has_one = owner)]
    pub lp: Box<Account<'info, LpAccount>>,
    #[account(init_if_needed, payer = owner, space = 8 + WithdrawalRequest::INIT_SPACE, seeds = [SEED_WITHDRAWAL, owner.key().as_ref()], bump)]
    pub request: Box<Account<'info, WithdrawalRequest>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CancelWithdrawal<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut, seeds = [SEED_LP, owner.key().as_ref()], bump = lp.bump, has_one = owner)]
    pub lp: Box<Account<'info, LpAccount>>,
    #[account(mut, seeds = [SEED_WITHDRAWAL, owner.key().as_ref()], bump = request.bump, has_one = owner)]
    pub request: Box<Account<'info, WithdrawalRequest>>,
}

#[derive(Accounts)]
pub struct CompleteWithdrawal<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut, seeds = [SEED_VAULT], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [SEED_VAULT_USDC], bump)]
    pub vault_usdc: Box<Account<'info, TokenAccount>>,
    #[account(mut, close = owner, seeds = [SEED_WITHDRAWAL, owner.key().as_ref()], bump = request.bump, has_one = owner)]
    pub request: Box<Account<'info, WithdrawalRequest>>,
    #[account(mut, token::mint = vault.usdc_mint, token::authority = owner)]
    pub owner_usdc: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct SetSolPrice<'info> {
    pub price_authority: Signer<'info>,
    #[account(mut, seeds = [SEED_VAULT], bump = vault.bump, has_one = price_authority)]
    pub vault: Account<'info, Vault>,
}

#[derive(Accounts)]
pub struct Liquidity<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut, seeds = [SEED_VAULT], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [SEED_VAULT_USDC], bump)]
    pub vault_usdc: Box<Account<'info, TokenAccount>>,
    #[account(init_if_needed, payer = owner, space = 8 + LpAccount::INIT_SPACE, seeds = [SEED_LP, owner.key().as_ref()], bump)]
    pub lp: Box<Account<'info, LpAccount>>,
    #[account(mut, token::mint = vault.usdc_mint, token::authority = owner)]
    pub owner_usdc: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CreateMarket<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [ringside_launch::SEED_CURVE, curve.mint.as_ref()], bump = curve.bump, seeds::program = ringside_launch::ID)]
    pub curve: Box<Account<'info, Curve>>,
    #[account(init, payer = payer, space = 8 + Market::INIT_SPACE, seeds = [SEED_MARKET, curve.mint.as_ref()], bump)]
    pub market: Box<Account<'info, Market>>,
    #[account(init_if_needed, payer = payer, space = 8 + Registry::INIT_SPACE, seeds = [SEED_REGISTRY], bump)]
    pub registry: Box<Account<'info, Registry>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(args: OrderArgs)]
pub struct RequestOrder<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    /// Pays rent for the order (refunded to it on fill or cancel) and, the
    /// first time, for the position. The relayer signs here so a fresh trading
    /// account needs no SOL. Can be the owner.
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [SEED_VAULT], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [SEED_VAULT_USDC], bump)]
    pub vault_usdc: Box<Account<'info, TokenAccount>>,
    pub market: Box<Account<'info, Market>>,
    #[account(
        init_if_needed, payer = payer, space = 8 + Position::INIT_SPACE,
        seeds = [SEED_POSITION, owner.key().as_ref(), market.key().as_ref(), &[args.side]], bump
    )]
    pub position: Box<Account<'info, Position>>,
    #[account(
        init, payer = payer, space = 8 + OrderRequest::INIT_SPACE,
        seeds = [SEED_ORDER, owner.key().as_ref(), market.key().as_ref(), &[args.side]], bump
    )]
    pub order: Box<Account<'info, OrderRequest>>,
    #[account(mut, token::mint = vault.usdc_mint, token::authority = owner)]
    pub owner_usdc: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(args: OrderArgs)]
pub struct RequestOpeningOrder<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    /// Pays rent for the order and, the first time, the position, as in `request_order`.
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [SEED_VAULT], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [SEED_VAULT_USDC], bump)]
    pub vault_usdc: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub market: Box<Account<'info, Market>>,
    #[account(
        init_if_needed, payer = payer, space = 8 + Position::INIT_SPACE,
        seeds = [SEED_POSITION, owner.key().as_ref(), market.key().as_ref(), &[args.side]], bump
    )]
    pub position: Box<Account<'info, Position>>,
    #[account(
        init, payer = payer, space = 8 + OrderRequest::INIT_SPACE,
        seeds = [SEED_ORDER, owner.key().as_ref(), market.key().as_ref(), &[args.side]], bump
    )]
    pub order: Box<Account<'info, OrderRequest>>,
    #[account(mut, token::mint = vault.usdc_mint, token::authority = owner)]
    pub owner_usdc: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CancelOrder<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut, seeds = [SEED_VAULT], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [SEED_VAULT_USDC], bump)]
    pub vault_usdc: Box<Account<'info, TokenAccount>>,
    /// CHECK: receives the order's rent back.
    #[account(mut, address = order.rent_payer)]
    pub rent_payer: UncheckedAccount<'info>,
    #[account(mut, close = rent_payer, has_one = owner)]
    pub order: Box<Account<'info, OrderRequest>>,
    #[account(mut, token::mint = vault.usdc_mint, token::authority = owner)]
    pub owner_usdc: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct ExecuteOrder<'info> {
    pub keeper: Signer<'info>,
    #[account(mut, seeds = [SEED_VAULT], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [SEED_VAULT_USDC], bump)]
    pub vault_usdc: Box<Account<'info, TokenAccount>>,
    #[account(mut, has_one = curve)]
    pub market: Box<Account<'info, Market>>,
    pub curve: Box<Account<'info, Curve>>,
    /// CHECK: rent from the closed order goes back to whoever paid it.
    #[account(mut, address = order.rent_payer)]
    pub rent_payer: UncheckedAccount<'info>,
    #[account(mut, close = rent_payer, has_one = market)]
    pub order: Box<Account<'info, OrderRequest>>,
    #[account(
        mut,
        seeds = [SEED_POSITION, order.owner.as_ref(), market.key().as_ref(), &[order.side]], bump = position.bump
    )]
    pub position: Box<Account<'info, Position>>,
    #[account(mut, token::mint = vault.usdc_mint, token::authority = order.owner)]
    pub owner_usdc: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = vault.usdc_mint)]
    pub keeper_usdc: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct Liquidate<'info> {
    pub keeper: Signer<'info>,
    #[account(mut, seeds = [SEED_VAULT], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [SEED_VAULT_USDC], bump)]
    pub vault_usdc: Box<Account<'info, TokenAccount>>,
    #[account(mut, has_one = curve)]
    pub market: Box<Account<'info, Market>>,
    pub curve: Box<Account<'info, Curve>>,
    #[account(mut, has_one = market)]
    pub position: Box<Account<'info, Position>>,
    /// CHECK: RT-02. The owner's USDC account. `liquidate` ignores it (the owner is paid nothing);
    /// `auto_deleverage` pays its payout here only if it is a live USDC token account of
    /// `position.owner` (`is_owner_usdc_account`), and otherwise credits it to the flat position
    /// (`claim_settlement`). Never constrained, so closing it, or handing it to another owner,
    /// can't block a liquidation or ADL. Kept in the list so the accounts don't change.
    #[account(mut)]
    pub owner_usdc: UncheckedAccount<'info>,
    #[account(mut, token::mint = vault.usdc_mint)]
    pub keeper_usdc: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct ClaimSettlement<'info> {
    pub owner: Signer<'info>,
    #[account(mut, seeds = [SEED_VAULT], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [SEED_VAULT_USDC], bump)]
    pub vault_usdc: Box<Account<'info, TokenAccount>>,
    #[account(mut, has_one = owner)]
    pub position: Box<Account<'info, Position>>,
    #[account(mut, token::mint = vault.usdc_mint, token::authority = owner)]
    pub owner_usdc: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct CrankFunding<'info> {
    #[account(mut, seeds = [SEED_VAULT], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, has_one = curve)]
    pub market: Box<Account<'info, Market>>,
    pub curve: Box<Account<'info, Curve>>,
}

#[derive(Accounts)]
pub struct CheckpointUpnl<'info> {
    #[account(mut, seeds = [SEED_VAULT], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
}

#[derive(Accounts)]
pub struct AdminMarket<'info> {
    pub authority: Signer<'info>,
    #[account(seeds = [SEED_VAULT], bump = vault.bump, has_one = authority)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, has_one = curve)]
    pub market: Box<Account<'info, Market>>,
    pub curve: Box<Account<'info, Curve>>,
}

#[derive(Accounts)]
pub struct CompoundProtocolFees<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [SEED_VAULT], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(seeds = [SEED_VAULT_USDC], bump)]
    pub vault_usdc: Box<Account<'info, TokenAccount>>,
    #[account(seeds = [SEED_TREASURY], bump = treasury_config.bump)]
    pub treasury_config: Box<Account<'info, TreasuryConfig>>,
    /// The treasury's LP account, whoever pays for the call.
    #[account(init_if_needed, payer = payer, space = 8 + LpAccount::INIT_SPACE, seeds = [SEED_LP, treasury_config.treasury.as_ref()], bump)]
    pub treasury_lp: Box<Account<'info, LpAccount>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SetTreasury<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(seeds = [SEED_VAULT], bump = vault.bump, has_one = authority)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(init_if_needed, payer = authority, space = 8 + TreasuryConfig::INIT_SPACE, seeds = [SEED_TREASURY], bump)]
    pub treasury_config: Box<Account<'info, TreasuryConfig>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct DepositToTreasury<'info> {
    #[account(mut)]
    pub depositor: Signer<'info>,
    #[account(mut, seeds = [SEED_VAULT], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [SEED_VAULT_USDC], bump)]
    pub vault_usdc: Box<Account<'info, TokenAccount>>,
    #[account(seeds = [SEED_TREASURY], bump = treasury_config.bump)]
    pub treasury_config: Box<Account<'info, TreasuryConfig>>,
    #[account(init_if_needed, payer = depositor, space = 8 + LpAccount::INIT_SPACE, seeds = [SEED_LP, treasury_config.treasury.as_ref()], bump)]
    pub treasury_lp: Box<Account<'info, LpAccount>>,
    #[account(mut, token::mint = vault.usdc_mint, token::authority = depositor)]
    pub depositor_usdc: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ClaimProtocolFees<'info> {
    pub authority: Signer<'info>,
    #[account(mut, seeds = [SEED_VAULT], bump = vault.bump, has_one = authority)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [SEED_VAULT_USDC], bump)]
    pub vault_usdc: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = vault.usdc_mint)]
    pub treasury_usdc: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct ClaimCreator<'info> {
    pub creator: Signer<'info>,
    #[account(mut, seeds = [SEED_VAULT], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [SEED_VAULT_USDC], bump)]
    pub vault_usdc: Box<Account<'info, TokenAccount>>,
    #[account(mut, has_one = creator)]
    pub market: Box<Account<'info, Market>>,
    #[account(mut, token::mint = vault.usdc_mint, token::authority = creator)]
    pub creator_usdc: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    /// The market's launch curve; read for graduation. Appended last.
    #[account(address = market.curve, seeds = [ringside_launch::SEED_CURVE, curve.mint.as_ref()], bump = curve.bump, seeds::program = ringside_launch::ID)]
    pub curve: Box<Account<'info, Curve>>,
}

#[derive(Accounts)]
pub struct ForfeitCreator<'info> {
    #[account(mut, seeds = [SEED_VAULT], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, has_one = curve)]
    pub market: Box<Account<'info, Market>>,
    #[account(seeds = [ringside_launch::SEED_CURVE, curve.mint.as_ref()], bump = curve.bump, seeds::program = ringside_launch::ID)]
    pub curve: Box<Account<'info, Curve>>,
}

#[derive(Accounts)]
pub struct ResizeWithdrawal<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    /// CHECK: owner, discriminator and PDA seeds are verified in the handler,
    /// because an account too small for `WithdrawalRequest` cannot be deserialized.
    #[account(mut)]
    pub request: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ResizeVault<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    /// CHECK: owner, discriminator and PDA seeds are verified in the handler,
    /// because an account too small for `Vault` cannot be deserialized.
    #[account(mut)]
    pub vault: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ResizeMarket<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    /// CHECK: owner, discriminator and PDA seeds are verified in the handler,
    /// because an account too small for `Market` cannot be deserialized.
    #[account(mut)]
    pub market: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

// ---------------------------------------------------------------------------
// Events and errors
// ---------------------------------------------------------------------------

#[event]
pub struct AuthorityProposed {
    pub new_authority: Pubkey,
}

#[event]
pub struct AuthorityAccepted {
    pub authority: Pubkey,
}

#[event]
pub struct TreasurySet {
    pub treasury: Pubkey,
}

#[event]
pub struct TreasuryDeposit {
    pub depositor: Pubkey,
    pub amount: u64,
    pub shares: u64,
}

#[event]
pub struct MarketCreated {
    pub mint: Pubkey,
    pub slot: u64,
}

#[event]
pub struct PositionChanged {
    pub owner: Pubkey,
    pub market: Pubkey,
    pub side: u8,
    pub size_usd: u64,
    pub collateral: u64,
    pub mark_q64: u128,
}

#[event]
pub struct PositionClosed {
    pub owner: Pubkey,
    pub market: Pubkey,
    pub side: u8,
    pub realized_pnl: i64,
    pub payout: u64,
    pub mark_q64: u128,
    /// 0 = close, 1 = liquidation, 2 = ADL
    pub reason: u8,
}

/// F1: a settlement's profit the LP vault could not pay without using other traders' collateral or
/// reserved fees/insurance; the trader was paid `payout` (in `PositionClosed`) and not this.
#[event]
pub struct PayoutShortfall {
    pub owner: Pubkey,
    pub market: Pubkey,
    pub side: u8,
    pub shortfall: u64,
}

/// RT-02: an ADL payout the owner's USDC account could not receive, kept on the flat position.
#[event]
pub struct SettlementCredited {
    pub owner: Pubkey,
    pub market: Pubkey,
    pub side: u8,
    pub amount: u64,
}

/// RT-02: the owner took a credited ADL payout (`claim_settlement`).
#[event]
pub struct SettlementClaimed {
    pub owner: Pubkey,
    pub market: Pubkey,
    pub side: u8,
    pub amount: u64,
}

#[event]
pub struct OpeningOrderQueued {
    pub owner: Pubkey,
    pub market: Pubkey,
    pub side: u8,
    pub size_usd: u64,
    pub collateral: u64,
}

#[event]
pub struct OpeningFillSet {
    pub market: Pubkey,
    pub price_q64: u128,
    pub queued_long_usd: u64,
    pub queued_short_usd: u64,
    pub fill_bps_long: u16,
    pub fill_bps_short: u16,
}

#[event]
pub struct OrderRejected {
    pub owner: Pubkey,
    pub market: Pubkey,
    pub reason: u8,
}

#[event]
pub struct MarketLimitsSet {
    pub market: Pubkey,
    pub oi_cap_override: u64,
    pub reduce_only: bool,
}

#[event]
pub struct ProtocolFeesCompounded {
    pub amount: u64,
    pub shares: u64,
}

#[event]
pub struct CreatorFeesForfeited {
    pub mint: Pubkey,
    pub amount: u64,
}

#[event]
pub struct WithdrawalRequested {
    pub owner: Pubkey,
    pub shares: u64,
    pub unlock_ts: i64,
}

#[event]
pub struct MarketGraduated {
    pub mint: Pubkey,
    pub pool: Pubkey,
    pub price_q64: u128,
}

#[event]
pub struct PausedSet {
    pub paused: bool,
}

#[event]
pub struct InsuranceSpent {
    pub mint: Pubkey,
    pub amount: u64,
}

#[event]
pub struct AdlCleared {
    pub mint: Pubkey,
    pub trader_net_pnl: i64,
}

#[event]
pub struct BudgetExhausted {
    pub mint: Pubkey,
    pub trader_net_pnl: i64,
}

#[error_code]
pub enum PerpsError {
    #[msg("Only the proposed new authority can accept")]
    NotPendingAuthority,
    #[msg("Program is paused")]
    Paused,
    #[msg("Invalid arguments")]
    BadArgs,
    #[msg("Amount must be greater than zero")]
    ZeroAmount,
    #[msg("Price must be positive")]
    BadPrice,
    #[msg("SOL/USD price is stale")]
    StaleSolPrice,
    #[msg("Market is reduce-only")]
    ReduceOnly,
    #[msg("Curve has graduated; use the AMM oracle")]
    CurveGraduated,
    #[msg("Order cannot be filled yet")]
    TooEarly,
    #[msg("Order has not expired")]
    NotExpired,
    #[msg("Leverage above the tier maximum")]
    Leverage,
    #[msg("Open interest cap reached")]
    OiCap,
    #[msg("Position above the per-account cap")]
    AccountCap,
    #[msg("Vault net exposure would exceed the skew cap")]
    SkewCap,
    #[msg("No open position")]
    NoPosition,
    #[msg("Position is above maintenance margin")]
    Healthy,
    #[msg("Market is not in ADL mode")]
    NotAdl,
    #[msg("Position is not profitable")]
    NotProfitable,
    #[msg("Collateral would go negative")]
    Insolvent,
    #[msg("Pyth price account is invalid, unverified or too uncertain")]
    BadOracle,
    #[msg("Raydium pool accounts are missing or don't match this token")]
    BadPool,
    #[msg("Curve has not migrated, or the market already graduated")]
    NotGraduated,
    #[msg("Withdrawal is still in its waiting period")]
    WithdrawalLocked,
    #[msg("Too many Tier 0 markets are live; retire idle ones or wait for graduations")]
    MarketLimit,
    #[msg("Market can't be retired: it has open interest, its curve sold out, or its curve volume over the last 7 days is above the threshold")]
    NotRetirable,
    #[msg("Deprecated, unused: the 7-day creator fee lock was replaced by the 20/80 split")]
    CreatorFeesLocked,
    #[msg("Creator fees can be forfeited only 30 days after launch, if the curve has not graduated")]
    NotForfeitable,
    #[msg("Only the program's upgrade authority can initialize it")]
    NotUpgradeAuthority,
    #[msg("Every order needs a non-zero acceptable price")]
    AcceptablePriceRequired,
    #[msg("The withdrawal request expired; request again")]
    WithdrawalExpired,
    #[msg("The vault has shares but no LP assets; deposits are refused")]
    VaultHasNoAssets,
    #[msg("A passed position has a higher profit ratio than the ADL target")]
    AdlWrongTarget,
    #[msg("Withdrawal re-request is on cooldown after a cancel or an expired request")]
    WithdrawalCooldown,
    #[msg("Net open interest would exceed the share of LP assets allowed to back it")]
    OiUtilization,
    #[msg("ADL needs every other open position of the market passed, so the ranking can be checked")]
    AdlIncomplete,
    #[msg("A market with open interest has a stale unrealised-profit snapshot; crank it first")]
    StaleSnapshot,
    #[msg("Pass every market with open interest (once each) as remaining accounts")]
    MarketsMissing,
    #[msg("A remaining account is not a Ringside market, or is passed twice")]
    BadMarketAccount,
    #[msg("The unrealised-profit checkpoint is stale: run checkpoint_upnl over every market with open interest first")]
    StaleCheckpoint,
    /// Appended (RT-02): codes of the variants above are unchanged.
    #[msg("The position is still open: close it first")]
    PositionOpen,
    #[msg("The launch is still in its opening window: wait for the cross")]
    OpeningNotCrossed,
    /// Appended (PR 13).
    #[msg("The launch is in its opening window: queue the order with request_opening_order")]
    UseOpeningQueue,
    #[msg("The opening window has closed: use request_order")]
    OpeningQueueClosed,
    #[msg("Queued opening orders are still filling: try again in a few slots")]
    OpeningQueueBusy,
}

/// Off-chain test hooks: thin public wrappers over the program's private pure helpers so the
/// property/invariant harness in `tests-invariants/` exercises the real arithmetic instead of a
/// copy. Compiled only with the `fuzz-hooks` feature, never in the SBF program.
#[cfg(feature = "fuzz-hooks")]
pub mod fuzz_hooks {
    use super::*;
    pub fn settle_close(p: &Position, m: &Market, mark: u128, fee: u64) -> Result<(u64, i128)> { super::settle_close(p, m, mark, fee) }
    pub fn accrue_funding(m: &mut Market, v: &Vault, sol_reserve: u64, now: i64) -> Result<()> { super::accrue_funding(m, v, sol_reserve, now) }
    pub fn cover_with_insurance(v: &mut Vault, m: &mut Market) { super::cover_with_insurance(v, m) }
    pub fn check_budget(m: &mut Market, lp_value: u64) { super::check_budget(m, lp_value) }
    pub fn profit_ratio(p: &Position, mark: u128, funding_index: i128) -> i128 { super::profit_ratio(p, mark, funding_index) }
    pub fn shares_for(v: &Vault, assets: u64, amount: u64) -> Result<u64> { super::shares_for(v, assets, amount) }
    pub fn mul_bps(amount: u64, bps: u128) -> u64 { super::mul_bps(amount, bps) }
    pub fn apply_signed(value: u64, delta: i128) -> Result<u64> { super::apply_signed(value, delta) }
    pub fn reset_position(p: &mut Position) { super::reset_position(p) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn isqrt_is_the_floor_square_root() {
        for n in [0u128, 1, 2, 3, 4, 15, 16, 17, 99, 100, 1 << 64, (1 << 64) + 1, u64::MAX as u128, u128::MAX, u128::MAX - 1] {
            let r = isqrt_u128(n);
            assert!(r.checked_mul(r).map_or(false, |sq| sq <= n), "{n}: {r}");
            assert!((r + 1).checked_mul(r + 1).map_or(true, |sq| sq > n), "{n}: {r}");
        }
    }

    /// RT-01: the graduated reserve follows the TWAP like the burned pool liquidity (sqrt of the price
    /// move) and starts just under the SOL `migrate` puts in the pool.
    #[test]
    fn graduated_reserve_tracks_the_burned_liquidity_at_the_twap() {
        use ringside_launch::{Observation, OBSERVATIONS};
        let mut c = Curve {
            mint: Pubkey::default(), creator: Pubkey::default(), name: String::new(), symbol: String::new(), uri: String::new(),
            virtual_sol: 1, virtual_tokens: 1, real_sol: 0, real_tokens: 0, creator_fees_owed: 0, dev_locked_tokens: 0, dev_unlock_ts: 0,
            complete: true, migrated: true, created_slot: 0, created_ts: 0, price_cumulative: 0, last_price_q64: 0, last_slot: 0,
            observations: [Observation::default(); OBSERVATIONS], obs_index: 0, obs_count: 1, bump: 0, creator_fees_locked: 0,
            window_end_slot: 0, batch_cap_tokens: 0, batch_gross_lamports: 0, batch_depositors: 0, batch_tokens_out: 0,
            batch_spent_lamports: 0, opened_slot: 0, dev_deposit_lamports: 0, opening_status: ringside_launch::OPENING_NONE, batch_step_lamports: [0; 32],
        };
        let k = (ringside_launch::INITIAL_VIRTUAL_SOL as u128) * (ringside_launch::INITIAL_VIRTUAL_TOKENS as u128);
        c.virtual_tokens = ringside_launch::INITIAL_VIRTUAL_TOKENS - ringside_launch::CURVE_SUPPLY;
        c.virtual_sol = (k / c.virtual_tokens as u128) as u64;
        let raised = ringside_launch::graduation_raised_lamports();
        let actual_pool_sol = raised - 1_000_000 - ringside_launch::POOL_CREATION_RESERVE; // a small configured fee
        let p_g = ((c.virtual_sol as u128) << 64) / c.virtual_tokens as u128;
        let at_grad = graduated_sol_reserve(&c, p_g);
        assert!(at_grad <= actual_pool_sol && at_grad * 100 >= actual_pool_sol * 90, "{at_grad} vs {actual_pool_sol}");
        // 4x the price: the pool's SOL doubles; a quarter: it halves.
        let up = graduated_sol_reserve(&c, p_g * 4);
        let down = graduated_sol_reserve(&c, p_g / 4);
        assert!(up.abs_diff(2 * at_grad) <= at_grad / 1_000_000 + 2, "{up} vs 2x {at_grad}");
        assert!(down.abs_diff(at_grad / 2) <= at_grad / 1_000_000 + 2, "{down} vs half {at_grad}");
        // No overflow at absurd prices; zero price, zero reserve.
        let _ = graduated_sol_reserve(&c, u128::MAX);
        assert_eq!(graduated_sol_reserve(&c, 0), 0);
    }

    fn opening_curve(status: u8, opened_slot: u64, batch_tokens_out: u64) -> Curve {
        use ringside_launch::{Observation, OBSERVATIONS};
        Curve {
            mint: Pubkey::default(), creator: Pubkey::default(), name: String::new(), symbol: String::new(), uri: String::new(),
            virtual_sol: 1, virtual_tokens: 1, real_sol: 0, real_tokens: 0, creator_fees_owed: 0, dev_locked_tokens: 0, dev_unlock_ts: 0,
            complete: false, migrated: false, created_slot: 0, created_ts: 0, price_cumulative: 0, last_price_q64: 0, last_slot: 0,
            observations: [Observation::default(); OBSERVATIONS], obs_index: 0, obs_count: 1, bump: 0, creator_fees_locked: 0,
            window_end_slot: 300, batch_cap_tokens: 0, batch_gross_lamports: 0, batch_depositors: 0, batch_tokens_out,
            batch_spent_lamports: 0, opened_slot, dev_deposit_lamports: 0, opening_status: status, batch_step_lamports: [0; 32],
        }
    }

    #[test]
    fn opening_fill_ratio_is_pro_rata_and_never_over_the_cap() {
        assert_eq!(opening_fill_bps(1_000, 0), 10_000, "an empty side fills in full");
        assert_eq!(opening_fill_bps(1_000, 800), 10_000, "a queue under the cap fills in full");
        assert_eq!(opening_fill_bps(1_000, 4_000), 2_500);
        assert_eq!(opening_fill_bps(0, 4_000), 0, "no cap: nothing fills");
        assert_eq!(opening_fill_bps(1, 3), 3_333, "rounded down");
        // Whatever the split, the filled sizes on a side add up to the cap at most.
        for (cap, sizes) in [(1_000u64, vec![333u64, 333, 334, 1_000]), (7, vec![1, 1, 1, 1, 1, 1, 1, 1, 1]), (999_999, vec![u64::MAX / 4, 1, 77])] {
            let queued = sizes.iter().fold(0u64, |a, b| a.saturating_add(*b));
            let bps = opening_fill_bps(cap, queued);
            let filled: u128 = sizes.iter().map(|s| opening_fill(*s, *s / 2, bps, u64::MAX).0 as u128).sum();
            assert!(filled <= cap as u128, "{filled} > {cap}");
        }
    }

    #[test]
    fn opening_fill_keeps_the_collateral_in_proportion() {
        assert_eq!(opening_fill(1_000, 500, 10_000, u64::MAX), (1_000, 500));
        assert_eq!(opening_fill(1_000, 500, 2_500, u64::MAX), (250, 125));
        assert_eq!(opening_fill(1_000, 500, 2_500, 100), (100, 50), "an account's share caps it");
        assert_eq!(opening_fill(1_000, 500, 0, u64::MAX), (0, 0));
        assert_eq!(opening_fill(3, 2, 10_000, 1), (1, 0), "collateral rounds down: leverage never rises");
        assert_eq!(opening_fill(0, 0, 10_000, 5), (0, 0));
    }

    #[test]
    fn opening_side_cap_stays_under_the_skew_cap() {
        assert_eq!(opening_side_cap(10_000, 2_500), 2_000, "OPENING_OI_BPS");
        assert_eq!(opening_side_cap(10_000, 1_000), 1_000, "a tighter skew cap wins");
        // A one-sided queue filled to its side cap passes the execute-time skew check.
        let cap = 1_234_567u64;
        let side = opening_side_cap(cap, DEFAULT_SKEW_CAP_BPS);
        assert!((side as u128) * BPS <= (cap as u128) * DEFAULT_SKEW_CAP_BPS as u128);
        assert!((side as u128) * BPS <= (cap as u128) * MAX_ACCOUNT_SHARE_BPS);
    }

    #[test]
    fn a_queued_order_cannot_be_cancelled_before_the_longest_window_and_its_fill_slots() {
        let longest = *ringside_launch::OPENING_WINDOW_CHOICES.iter().max().unwrap();
        assert!(OPENING_CANCEL_SLOTS >= longest + ORDER_EXPIRY_SLOTS);
        assert!(ORDER_EXPIRY_SLOTS >= OPENING_FILL_SLOTS);
    }

    #[test]
    fn within_bps_measures_from_the_reference() {
        assert!(within_bps(105, 100, 500) && within_bps(95, 100, 500));
        assert!(!within_bps(106, 100, 500) && !within_bps(94, 100, 500));
        assert!(within_bps(u128::MAX, u128::MAX, 0));
    }

    #[test]
    fn a_window_market_reanchors_at_the_cross_once() {
        let mut m = market(0);
        m.opening_end_slot = 300;
        (m.band_anchor_q64, m.band_anchor_slot) = (77, 10);
        (m.vol_ref_q64, m.vol_ref_slot, m.vol_prev_q64) = (5, 6, 7);
        // Before the cross nothing moves.
        anchor_at_cross(&mut m, &opening_curve(ringside_launch::OPENING_WINDOW, 0, 0));
        assert_eq!((m.band_anchor_q64, m.band_anchor_slot, m.vol_ref_q64), (77, 10, 5));
        let crossed = opening_curve(ringside_launch::OPENING_CROSSED, 305, 50_000_000_000_000);
        anchor_at_cross(&mut m, &crossed);
        assert_eq!((m.band_anchor_q64, m.band_anchor_slot), (crossed.cross_price_q64(), 305));
        assert!(m.band_anchor_q64 > ringside_launch::initial_price_q64(), "a batch that bought moves the price up");
        assert_eq!((m.vol_ref_q64, m.vol_ref_slot, m.vol_prev_q64), (0, 0, 0));
        // Later windows move the anchor as usual; the cross never resets it again.
        m.band_anchor_slot = 305 + TWAP_WINDOW_SLOTS;
        m.band_anchor_q64 = 99;
        anchor_at_cross(&mut m, &crossed);
        assert_eq!(m.band_anchor_q64, 99);
        // A market made after the cross (or before PR 13) is never touched.
        let mut later = market(0);
        later.band_anchor_q64 = 42;
        anchor_at_cross(&mut later, &crossed);
        assert_eq!(later.band_anchor_q64, 42);
    }

    #[test]
    fn the_queue_holds_other_increases_only_for_its_fill_slots() {
        let mut m = market(0);
        let crossed = opening_curve(ringside_launch::OPENING_CROSSED, 305, 1);
        assert!(!opening_queue_busy(&m, &crossed, 306), "nothing queued");
        m.queued_orders = 2;
        assert!(opening_queue_busy(&m, &crossed, 306));
        assert!(!opening_queue_busy(&m, &crossed, 305 + OPENING_FILL_SLOTS), "after the fill slots, never");
        assert!(!opening_queue_busy(&m, &opening_curve(ringside_launch::OPENING_WINDOW, 0, 0), 10), "before the cross the window guard applies");
    }

    fn pos(side: u8, size: u64, collateral: u64, entry: u128) -> Position {
        Position { owner: Pubkey::default(), market: Pubkey::default(), side, collateral, size_usd: size, entry_price_q64: entry, funding_snapshot: 0, opened_slot: 0, bump: 0 }
    }

    #[test]
    fn quanto_pnl_tracks_percentage_move() {
        let entry = 100u128 << 56;
        let long = pos(SIDE_LONG, 1_000_000_000, 500_000_000, entry); // $1,000 at 2x
        let short = pos(SIDE_SHORT, 1_000_000_000, 500_000_000, entry);
        let up10 = entry * 110 / 100;
        assert_eq!(pnl(&long, up10), 100_000_000);
        assert_eq!(pnl(&short, up10), -100_000_000);
    }

    #[test]
    fn close_never_pays_below_zero() {
        let entry = 1u128 << 64;
        let p = pos(SIDE_LONG, 1_000_000_000, 500_000_000, entry);
        let m = Market {
            mint: Pubkey::default(), curve: Pubkey::default(), creator: Pubkey::default(), tier: 0, created_slot: 0,
            oi_long: 0, oi_short: 0, oi_cap_override: 0, funding_index: 0, last_funding_ts: 0,
            band_anchor_q64: entry, band_anchor_slot: 0, trader_net_pnl: 0, insurance: 0, creator_fees: 0,
            reduce_only: false, adl_mode: false, bump: 0, creator_fees_locked: 0, pool: Pubkey::default(),
            grad_price_q64: 0, vol_snap_slot: 0, vol_snap_fees: 0, open_positions: 0, units_long: 0, units_short: 0, upnl_snap: 0, upnl_slot: 0, oi_counted: false, vol_ref_q64: 0, vol_ref_slot: 0, vol_prev_q64: 0, checkpoint_epoch: 0,
            opening_end_slot: 0, queued_usd: [0; 2], queued_orders: 0, opening_set: false, opening_fill_bps: [0; 2],
        };
        let (payout, realized) = settle_close(&p, &m, entry / 10, 3_000_000).unwrap();
        assert_eq!(payout, 0);
        assert_eq!(realized, -500_000_000);
    }

    fn pos_at(side: u8, size: u64, entry: u128) -> Position {
        let mut p = pos(side, size, size / 2, entry);
        p.entry_price_q64 = entry;
        p
    }

    #[test]
    fn aggregate_unrealised_profit_matches_the_per_position_sum() {
        let q = 1u128 << 64;
        let mut v = vault(1);
        let mut m = market(0);
        let mut net;
        // two longs (entry 1.0 and 2.0), one short (entry 1.5)
        let book = [(SIDE_LONG, 100_000_000u64, q), (SIDE_LONG, 50_000_000, 2 * q), (SIDE_SHORT, 90_000_000, q * 3 / 2)];
        for (side, size, entry) in book {
            net = net_oi(&m);
            if side == SIDE_LONG { m.oi_long += size } else { m.oi_short += size }
            sync_position(&mut v, &mut m, side, (0, 0), (size, entry), net);
        }
        assert_eq!(m.open_positions, 3);
        assert_eq!(v.net_oi_total, 60_000_000); // |150 - 90|
        for mark in [q / 2, q, q * 3 / 2, 2 * q, 5 * q] {
            let exact: i128 = book.iter().map(|&(side, size, entry)| pnl(&pos_at(side, size, entry), mark)).sum();
            let long: i128 = book.iter().filter(|b| b.0 == SIDE_LONG).map(|&(s, z, e)| pnl(&pos_at(s, z, e), mark)).sum();
            let short: i128 = book.iter().filter(|b| b.0 == SIDE_SHORT).map(|&(s, z, e)| pnl(&pos_at(s, z, e), mark)).sum();
            let want = long.max(0) + short.max(0);
            let got = unrealised_profit_at(&m, mark) as i128;
            assert!((got - want).abs() <= 3, "mark {mark}: aggregate {got} vs per-position {want} (net {exact})");
        }
        // close everything: aggregates return to zero
        for (side, size, entry) in book {
            net = net_oi(&m);
            if side == SIDE_LONG { m.oi_long -= size } else { m.oi_short -= size }
            sync_position(&mut v, &mut m, side, (size, entry), (0, 0), net);
        }
        assert_eq!((m.open_positions, m.units_long, m.units_short, v.net_oi_total), (0, 0, 0, 0));
    }

    #[test]
    fn unrealised_profit_is_deducted_from_lp_assets_and_insurance_offsets_it() {
        let q = 1u128 << 64;
        let mut v = vault(1);
        let mut m = market(0);
        m.oi_long = 100_000_000;
        m.units_long = pos_units(100_000_000, q);
        assert_eq!(unrealised_profit_at(&m, 2 * q), 100_000_000);
        m.insurance = 30_000_000;
        assert_eq!(unrealised_profit_at(&m, 2 * q), 70_000_000);
        assert_eq!(unrealised_profit_at(&m, q / 2), 0, "losses are not credited");
        refresh_upnl(&mut v, &mut m, 2 * q, 7);
        assert_eq!(v.unrealised_profit, 70_000_000);
        assert_eq!(lp_assets(&v, 1_000_000_000), 930_000_000);
        // a second refresh replaces the snapshot instead of adding to it
        refresh_upnl(&mut v, &mut m, q, 8);
        assert_eq!((v.unrealised_profit, m.upnl_snap), (0, 0));
    }

    #[test]
    fn oi_markets_counts_each_market_once_while_it_has_open_interest() {
        let q = 1u128 << 64;
        let (mut v, mut m1, mut m2) = (vault(1), market(0), market(0));
        let mut open = |v: &mut Vault, m: &mut Market, side: u8, size: u64| {
            let net = net_oi(m);
            if side == SIDE_LONG { m.oi_long += size } else { m.oi_short += size }
            sync_position(v, m, side, (0, 0), (size, q), net);
        };
        open(&mut v, &mut m1, SIDE_LONG, 100);
        open(&mut v, &mut m1, SIDE_SHORT, 50); // same market again: still one
        assert_eq!((v.oi_markets, m1.oi_counted), (1, true));
        open(&mut v, &mut m2, SIDE_SHORT, 10);
        assert_eq!(v.oi_markets, 2);
        let net = net_oi(&m1);
        m1.oi_long = 0; m1.oi_short = 0;
        sync_position(&mut v, &mut m1, SIDE_LONG, (100, q), (0, 0), net);
        assert_eq!((v.oi_markets, m1.oi_counted), (1, false));
    }

    /// Opens (side, size) on `m` the way a fill does.
    fn open_oi(v: &mut Vault, m: &mut Market, size: u64) {
        let net = net_oi(m);
        m.oi_long += size;
        sync_position(v, m, SIDE_LONG, (0, 0), (size, 1u128 << 64), net);
    }
    fn close_oi(v: &mut Vault, m: &mut Market) {
        let (net, size) = (net_oi(m), m.oi_long);
        m.oi_long = 0;
        sync_position(v, m, SIDE_LONG, (size, 1u128 << 64), (0, 0), net);
    }
    /// One refresh-and-count, as `checkpoint_market` does after `crank_market`.
    fn sweep_refresh(v: &mut Vault, m: &mut Market, slot: u64) {
        refresh_upnl(v, m, 1u128 << 64, slot);
        sweep_note(v, m);
    }

    #[test]
    fn sweep_completes_only_when_every_active_market_was_refreshed_in_it() {
        let (mut v, mut ms) = (vault(1), vec![market(0), market(0), market(0)]);
        for m in ms.iter_mut() { open_oi(&mut v, m, 10); }
        let mut idle = market(0); // no open interest: refreshed, never counted
        assert_eq!(v.oi_markets, 3);
        sweep_begin(&mut v, 1_000, true);
        assert_eq!(v.checkpoint_epoch_slot, 1_000);
        sweep_refresh(&mut v, &mut ms[0], 1_000);
        sweep_refresh(&mut v, &mut idle, 1_000);
        sweep_refresh(&mut v, &mut ms[1], 1_001);
        sweep_refresh(&mut v, &mut ms[1], 1_002); // refreshed twice: counted once
        sweep_finish(&mut v);
        assert_eq!((v.checkpoint_count, v.upnl_checked_slot), (2, 0));
        sweep_begin(&mut v, 1_003, false); // continues
        sweep_refresh(&mut v, &mut ms[2], 1_003);
        sweep_finish(&mut v);
        assert_eq!((v.checkpoint_count, v.upnl_checked_slot), (3, 1_000), "the OLDEST refresh in the sweep");
        assert!(checkpoint_fresh(&v, 1_000 + UPNL_MAX_AGE_SLOTS));
        assert!(!checkpoint_fresh(&v, 1_001 + UPNL_MAX_AGE_SLOTS));
        assert!(!checkpoint_fresh(&vault(1), 5), "never swept");
    }

    #[test]
    fn a_market_that_loses_open_interest_mid_sweep_cannot_stand_in_for_one_not_yet_refreshed() {
        let (mut v, mut a, mut b) = (vault(1), market(0), market(0));
        open_oi(&mut v, &mut a, 10);
        open_oi(&mut v, &mut b, 10);
        sweep_begin(&mut v, 500, true);
        sweep_refresh(&mut v, &mut a, 500);
        close_oi(&mut v, &mut a); // oi_markets 2 -> 1, and a's count is withdrawn
        assert_eq!((v.oi_markets, v.checkpoint_count, a.checkpoint_epoch), (1, 0, 0));
        sweep_finish(&mut v);
        assert_eq!(v.upnl_checked_slot, 0, "b was never refreshed: not complete");
        // a reopens: it counts again only after another refresh.
        open_oi(&mut v, &mut a, 5);
        sweep_finish(&mut v);
        assert_eq!((v.oi_markets, v.checkpoint_count, v.upnl_checked_slot), (2, 0, 0));
        sweep_refresh(&mut v, &mut b, 501);
        sweep_finish(&mut v);
        assert_eq!(v.upnl_checked_slot, 0);
        sweep_refresh(&mut v, &mut a, 502);
        sweep_finish(&mut v);
        assert_eq!((v.checkpoint_count, v.upnl_checked_slot), (2, 500));
    }

    #[test]
    fn a_market_that_gains_open_interest_mid_sweep_must_be_refreshed_to_complete_it() {
        let (mut v, mut a, mut late) = (vault(1), market(0), market(0));
        open_oi(&mut v, &mut a, 10);
        sweep_begin(&mut v, 700, true);
        sweep_refresh(&mut v, &mut a, 700);
        sweep_refresh(&mut v, &mut late, 700); // flat when refreshed: not counted
        open_oi(&mut v, &mut late, 3);
        sweep_finish(&mut v);
        assert_eq!((v.oi_markets, v.checkpoint_count, v.upnl_checked_slot), (2, 1, 0));
        sweep_refresh(&mut v, &mut late, 710);
        sweep_finish(&mut v);
        assert_eq!(v.upnl_checked_slot, 700);
    }

    #[test]
    fn sweeps_restart_when_stale_or_asked_but_not_in_the_same_slot_or_too_soon() {
        let mut v = vault(1);
        let mut a = market(0);
        open_oi(&mut v, &mut a, 10);
        sweep_begin(&mut v, 100, false);
        sweep_refresh(&mut v, &mut a, 100);
        assert_eq!((v.checkpoint_epoch_slot, v.checkpoint_count), (100, 1));
        sweep_begin(&mut v, 100, true); // same slot: no-op
        sweep_begin(&mut v, 100 + SWEEP_RESTART_SLOTS - 1, true); // too young to restart
        assert_eq!((v.checkpoint_epoch_slot, v.checkpoint_count), (100, 1));
        sweep_begin(&mut v, 100 + SWEEP_RESTART_SLOTS, false); // not asked, not stale
        assert_eq!(v.checkpoint_epoch_slot, 100);
        sweep_begin(&mut v, 100 + SWEEP_RESTART_SLOTS, true);
        assert_eq!((v.checkpoint_epoch_slot, v.checkpoint_count), (100 + SWEEP_RESTART_SLOTS, 0));
        // The market must be counted again by the new sweep.
        sweep_refresh(&mut v, &mut a, 100 + SWEEP_RESTART_SLOTS);
        assert_eq!(v.checkpoint_count, 1);
        sweep_begin(&mut v, 100 + SWEEP_RESTART_SLOTS + UPNL_MAX_AGE_SLOTS + 1, false); // older than the max age
        assert_eq!(v.checkpoint_count, 0);
        sweep_begin(&mut v, 0, false);
        assert!(v.checkpoint_epoch_slot > 0, "epoch 0 means no sweep, so a real sweep never uses it");
    }

    #[test]
    fn refresh_upnl_records_the_slot_of_the_snapshot() {
        let q = 1u128 << 64;
        let (mut v, mut m) = (vault(1), market(0));
        assert_eq!(m.upnl_slot, 0);
        refresh_upnl(&mut v, &mut m, q, 12_345);
        assert_eq!(m.upnl_slot, 12_345);
        assert_eq!(UPNL_MAX_AGE_SLOTS, TWAP_WINDOW_SLOTS);
    }

    #[test]
    fn net_utilisation_is_at_most_half_of_lp_assets() {
        assert!(net_within_lp(0, 0));
        assert!(net_within_lp(500, 1_000));
        assert!(!net_within_lp(501, 1_000));
        assert!(!net_within_lp(1, 0), "no LP assets: no open interest");
    }

    #[test]
    fn vol_reference_rolls_once_per_window_and_looks_back_one_to_two_windows() {
        let mut m = market(0);
        let w = VOL_REF_SLOTS;
        assert_eq!(vol_baseline(&m, 500), 500, "no history: the baseline is the TWAP itself, level 0");
        roll_vol_ref(&mut m, 1_000, 10);
        assert_eq!((m.vol_ref_q64, m.vol_ref_slot, m.vol_prev_q64), (1_000, 10, 0));
        assert_eq!(vol_level(1_000, vol_baseline(&m, 1_000)), 0);
        // a price that moves inside the window does not touch the reference, and the spot-free level reads the
        // distance to it (here the first reference is the baseline)
        roll_vol_ref(&mut m, 1_400, 10 + w - 1);
        assert_eq!((m.vol_ref_q64, m.vol_prev_q64), (1_000, 0));
        assert_eq!(vol_level(1_400, vol_baseline(&m, 1_400)), 3);
        // at one window the reference becomes the previous one, and the new TWAP the reference
        roll_vol_ref(&mut m, 1_400, 10 + w);
        assert_eq!((m.vol_ref_q64, m.vol_prev_q64, m.vol_ref_slot), (1_400, 1_000, 10 + w));
        assert_eq!(vol_baseline(&m, 1_400), 1_000);
        // after two idle windows the old reference is dropped instead of being compared against
        roll_vol_ref(&mut m, 1_450, 10 + w + 2 * w);
        assert_eq!((m.vol_ref_q64, m.vol_prev_q64), (1_450, 0));
        assert_eq!(vol_level(1_450, vol_baseline(&m, 1_450)), 0);
        // a zero TWAP never becomes a reference
        roll_vol_ref(&mut m, 0, 10 + 10 * w);
        assert_eq!(m.vol_ref_q64, 1_450);
    }

    #[test]
    fn vol_levels_follow_the_twap_to_baseline_distance_both_ways() {
        let t = 1_000_000u128;
        assert_eq!(vol_level(t, t), 0);
        assert_eq!(vol_level(t, 1_090_000), 0);
        assert_eq!(vol_level(t, 1_110_000), 1);
        assert_eq!(vol_level(t, 1_200_000), 2);
        assert_eq!(vol_level(t, 1_400_000), 3);
        // down moves count symmetrically: the distance is measured against the lower price
        assert_eq!(vol_level(1_110_000, t), 1);
        assert_eq!(vol_level(1_400_000, t), 3);
        assert_eq!(vol_level(t, 0), 3);
        let (l0, l3) = (vol_params(0), vol_params(3));
        assert_eq!((l0.cap_bps, l0.fee_surcharge_bps), (10_000, 0));
        assert_eq!((l3.cap_bps, l3.max_leverage, l3.fee_surcharge_bps), (1_500, 2, 75));
        // tightening is monotone
        for l in 0..3 {
            let (a, b) = (vol_params(l), vol_params(l + 1));
            assert!(b.cap_bps < a.cap_bps && b.max_leverage <= a.max_leverage && b.fee_surcharge_bps > a.fee_surcharge_bps);
        }
    }

    #[test]
    fn lp_oi_cap_is_five_percent_of_lp_assets() {
        assert_eq!(lp_oi_cap(1_000 * 1_000_000), 50 * 1_000_000);
        assert_eq!(lp_oi_cap(0), 0);
        assert_eq!(lp_oi_cap(u64::MAX), (u64::MAX as u128 * 500 / 10_000) as u64);
    }

    #[test]
    fn tier0_cap_is_one_percent_of_virtual_sol() {
        // 30 virtual SOL at $150 = $4,500 -> 1% = $45.
        let vsol_usd: u128 = 30_000_000_000u128 * 150_000_000 / 1_000_000_000;
        assert_eq!((vsol_usd * DEFAULT_TIER0_CAP_BPS as u128 / BPS) as u64, 45_000_000);
    }

    fn vault(total_shares: u64) -> Vault {
        Vault {
            authority: Pubkey::default(), price_authority: Pubkey::default(), usdc_mint: Pubkey::default(), total_shares,
            trader_collateral: 0, reserved: 0, protocol_fees: 0, sol_usd_e6: 0, sol_usd_ts: 0, tier0_cap_bps: 0, skew_cap_bps: 0,
            paused: false, bump: 0, net_oi_total: 0, unrealised_profit: 0, oi_markets: 0, checkpoint_epoch_slot: 0, checkpoint_count: 0, upnl_checked_slot: 0, lp_needed_sweep: 0, lp_needed_checked: 0, lp_needed_epoch: 0,
        }
    }

    fn market(tier: u8) -> Market {
        Market {
            mint: Pubkey::default(), curve: Pubkey::default(), creator: Pubkey::default(), tier, created_slot: 0,
            oi_long: 0, oi_short: 0, oi_cap_override: 0, funding_index: 0, last_funding_ts: 0,
            band_anchor_q64: 0, band_anchor_slot: 0, trader_net_pnl: 0, insurance: 0, creator_fees: 0,
            reduce_only: false, adl_mode: false, bump: 0, creator_fees_locked: 0, pool: Pubkey::default(), grad_price_q64: 0, vol_snap_slot: 0, vol_snap_fees: 0, open_positions: 0, units_long: 0, units_short: 0, upnl_snap: 0, upnl_slot: 0, oi_counted: false, vol_ref_q64: 0, vol_ref_slot: 0, vol_prev_q64: 0, checkpoint_epoch: 0,
            opening_end_slot: 0, queued_usd: [0; 2], queued_orders: 0, opening_set: false, opening_fill_bps: [0; 2],
        }
    }

    #[test]
    fn f1_payout_never_reaches_other_traders_collateral_or_reserved() {
        let mut v = vault(1);
        (v.trader_collateral, v.reserved) = (5_000, 300);
        assert_eq!(lp_backed_payout(&v, 10_000, 4_000), (4_000, 0), "LPs own 4,700: paid in full");
        assert_eq!(lp_backed_payout(&v, 10_000, 6_000), (4_700, 1_300), "capped at LP-owned funds");
        assert_eq!(lp_backed_payout(&v, 5_000, 100), (0, 100), "vault already short: nothing paid");
    }

    #[test]
    fn f1_lp_needed_covers_the_open_time_cap_budget_and_open_profit() {
        let mut m = market(1);
        m.oi_long = 1_000;
        // Side cap: 1,000 <= 2 x 5% of LP  =>  LP >= 10,000.
        assert_eq!(lp_needed(&m), 10_000);
        assert!(m.oi_long <= lp_oi_cap(lp_needed(&m)) * GROSS_CAP_MULT && m.oi_long > lp_oi_cap(lp_needed(&m) - 20) * GROSS_CAP_MULT);
        m.trader_net_pnl = 150; // budget 1% (Tier 1)  =>  LP >= 15,000
        assert_eq!(lp_needed(&m), 15_000);
        m.upnl_snap = 20_000; // the solvency guard  =>  LP >= 20,000
        assert_eq!(lp_needed(&m), 20_000);
        // The guard trips ADL above that, and clears below 80% of it.
        let mut m2 = market(1);
        m2.upnl_snap = 20_000;
        check_budget(&mut m2, 19_999);
        assert!(m2.adl_mode && m2.reduce_only);
        check_budget(&mut m2, 20_000);
        assert!(m2.adl_mode, "hysteresis: still on");
        check_budget(&mut m2, 25_000);
        assert!(!m2.adl_mode);
    }

    #[test]
    fn donation_to_a_tiny_vault_cannot_round_a_victim_to_nothing() {
        // Attacker: 1 unit in, then $1,000,000 donated straight to the vault.
        let mut v = vault(0);
        let attacker = shares_for(&v, 0, 1).unwrap();
        v.total_shares = attacker;
        let donated_assets = 1 + 1_000_000 * 1_000_000;
        // Victim deposits $1,000. Their rounding loss is at most one share's worth
        // (the donation is huge, so a share is too), never the whole deposit...
        let victim = shares_for(&v, donated_assets, 1_000 * 1_000_000).unwrap();
        let one_share = assets_for_shares(1, donated_assets, v.total_shares).unwrap() + 1;
        v.total_shares += victim;
        let after = donated_assets + 1_000 * 1_000_000;
        let victim_value = assets_for_shares(victim, after, v.total_shares).unwrap();
        let victim_loss = 1_000 * 1_000_000 - victim_value;
        assert!(victim_loss <= 2 * one_share, "victim lost {victim_loss}, a share is {one_share}");
        // ...and the attack costs the attacker far more than it takes: the virtual
        // shares absorb about half of the donation (a factor of about VIRTUAL_SHARES).
        let cost = 1 + 1_000_000 * 1_000_000u64;
        let attacker_value = assets_for_shares(attacker, after, v.total_shares).unwrap();
        let attacker_loss = cost.saturating_sub(attacker_value);
        assert!(attacker_loss > 500 * victim_loss, "attacker loses {attacker_loss} to cost the victim {victim_loss}");
    }

    #[test]
    fn a_realistic_donation_costs_the_victim_nothing_visible() {
        // Donating $1,000 to a vault holding one unit: the victim's $1,000 deposit keeps its value to the cent.
        let mut v = vault(0);
        v.total_shares = shares_for(&v, 0, 1).unwrap();
        let donated = 1 + 1_000 * 1_000_000;
        let victim = shares_for(&v, donated, 1_000 * 1_000_000).unwrap();
        let after_assets = donated + 1_000 * 1_000_000;
        let value = assets_for_shares(victim, after_assets, v.total_shares + victim).unwrap();
        assert!(value + 1_000_000 >= 1_000 * 1_000_000, "victim got {value}");
    }

    #[test]
    fn deposits_are_refused_when_shares_have_no_assets_behind_them() {
        assert!(shares_for(&vault(5_000), 0, 1_000_000).is_err());
        assert!(shares_for(&vault(0), 0, 1_000_000).is_ok(), "an empty vault takes its first deposit");
    }

    #[test]
    fn share_conversions_round_in_the_vaults_favour() {
        let v = vault(1_234_567);
        let (assets, amount) = (7_654_321u64, 333_333u64);
        let shares = shares_for(&v, assets, amount).unwrap();
        // Redeeming what a deposit minted never returns more than was put in.
        let back = assets_for_shares(shares, assets + amount, v.total_shares + shares).unwrap();
        assert!(back <= amount, "{back} > {amount}");
        // A full redemption leaves a remainder behind rather than overdrawing.
        assert!(assets_for_shares(1_234_567, assets, 1_234_567).unwrap() <= assets);
    }

    #[test]
    fn insurance_is_spent_on_net_profit_before_lps_and_budget_ignores_unspent_cash() {
        let mut v = vault(0);
        let mut m = market(0);
        m.insurance = 300;
        v.reserved = 300;
        m.trader_net_pnl = 1_000;
        cover_with_insurance(&mut v, &mut m);
        assert_eq!((m.insurance, v.reserved, m.trader_net_pnl), (0, 0, 700), "all 300 spent, LPs bear the other 700");
        // Insurance larger than the loss: only the loss is covered.
        m.insurance = 900;
        v.reserved = 900;
        m.trader_net_pnl = 200;
        cover_with_insurance(&mut v, &mut m);
        assert_eq!((m.insurance, v.reserved, m.trader_net_pnl), (700, 700, 0));
        // Nothing to cover when traders are net losers: insurance stays.
        m.trader_net_pnl = -50;
        cover_with_insurance(&mut v, &mut m);
        assert_eq!((m.insurance, m.trader_net_pnl), (700, -50));
    }

    #[test]
    fn adl_mode_sets_at_the_budget_and_clears_below_eighty_percent_of_it() {
        let mut m = market(0); // budget 0.25% of LP value
        let lp = 1_000_000_000u64; // budget 2_500_000
        m.trader_net_pnl = 2_500_001;
        check_budget(&mut m, lp);
        assert!(m.adl_mode && m.reduce_only);
        m.trader_net_pnl = 2_400_000; // under budget, above 80%
        check_budget(&mut m, lp);
        assert!(m.adl_mode, "hysteresis: still in ADL");
        m.trader_net_pnl = 2_000_000; // exactly 80%
        check_budget(&mut m, lp);
        assert!(!m.adl_mode, "cleared");
        assert!(m.reduce_only, "the market stays reduce-only until the admin lifts it");
        // LPs leaving can push a market over its budget again; refilling clears it.
        check_budget(&mut m, lp / 2);
        assert!(m.adl_mode);
        check_budget(&mut m, lp * 2);
        assert!(!m.adl_mode);
    }

    #[test]
    fn worst_of_execution_never_favours_the_trader() {
        let (mark, spot) = (100u128, 120u128);
        assert_eq!(execution_price(mark, spot, true, true), 120); // open long: pay the higher
        assert_eq!(execution_price(mark, spot, true, false), 100); // close long: get the lower
        assert_eq!(execution_price(mark, spot, false, true), 100); // open short: sell at the lower
        assert_eq!(execution_price(mark, spot, false, false), 120); // close short: buy back at the higher
    }
}

#[cfg(test)]
mod oracle_tests {
    use super::*;

    /// Live devnet SOL/USD PriceUpdateV2 (7UVim…), fetched 2026-11-25.
    const LIVE: &str = "IvEjY51+9M1gMUcENA3t3zcf1CRyFI8kjp0abRpesqw6zYt/1dayQwHvDYtv2izrpB2hXUCV0do5Kg0vjtDGx7wPTPrIwoC1beSQlZkBAAAA6KlZAAAAAAD4////SU8GawAAAABITwZrAAAAAIhIKZsBAAAAAHpOAAAAAAAePlofAAAAAAA=";
    const PUBLISHED: i64 = 1_795_575_625;

    fn b64(s: &str) -> Vec<u8> {
        const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let (mut out, mut buf, mut bits) = (Vec::new(), 0u32, 0u32);
        for c in s.bytes().filter(|c| *c != b'=') {
            buf = (buf << 6) | T.iter().position(|x| *x == c).unwrap() as u32;
            bits += 6;
            if bits >= 8 { bits -= 8; out.push((buf >> bits) as u8); buf &= (1 << bits) - 1; }
        }
        out
    }

    #[test]
    fn reads_live_pyth_account() {
        let d = b64(LIVE);
        let (px, ts) = pyth::read_sol_usd(&d, PUBLISHED + 10).unwrap();
        assert_eq!(px, 68_716_833); // $68.716833 (price 6871683300, expo -8)
        assert_eq!(ts, PUBLISHED);
    }

    #[test]
    fn refuses_stale_wrong_feed_partial_and_wide() {
        let d = b64(LIVE);
        assert!(pyth::read_sol_usd(&d, PUBLISHED + 90).is_ok(), "a late sponsored push (90 s) still counts");
        assert!(pyth::read_sol_usd(&d, PUBLISHED + 121).is_err(), "stale");
        let mut f = d.clone(); f[41] ^= 1;
        assert!(pyth::read_sol_usd(&f, PUBLISHED).is_err(), "other feed");
        let mut p = d.clone(); p[40] = 0;
        assert!(pyth::read_sol_usd(&p, PUBLISHED).is_err(), "partial verification");
        let mut w = d.clone(); w[81..89].copy_from_slice(&(200_000_000u64).to_le_bytes());
        assert!(pyth::read_sol_usd(&w, PUBLISHED).is_err(), "conf 3%");
        let mut z = d; z[0] = 0;
        assert!(pyth::read_sol_usd(&z, PUBLISHED).is_err(), "not a PriceUpdateV2");
    }

    #[test]
    fn read_price_works_for_any_feed() {
        let d = b64(LIVE);
        let u = pyth::read_price(&d, &pyth::SOL_USD_FEED_ID, PUBLISHED + 10).unwrap();
        assert_eq!((u.price, u.conf, u.exponent, u.publish_time), (6_871_683_300, 5_876_200, -8, PUBLISHED));
        assert_eq!(u.posted_slot, 526_007_838);
        // Same bytes relabelled as another feed: read with that feed's id, refused with SOL's.
        let btc: [u8; 32] = [0xe6; 32];
        let mut o = d.clone();
        o[41..73].copy_from_slice(&btc);
        assert_eq!(pyth::read_price(&o, &btc, PUBLISHED).unwrap().price, 6_871_683_300);
        assert_eq!(pyth::read_price(&o, &pyth::SOL_USD_FEED_ID, PUBLISHED), Err(pyth::PriceFault::Bad));
        assert_eq!(pyth::read_price(&d, &pyth::SOL_USD_FEED_ID, PUBLISHED + 121), Err(pyth::PriceFault::Stale));
        assert_eq!(pyth::read_price(&d, &pyth::SOL_USD_FEED_ID, PUBLISHED - 6), Err(pyth::PriceFault::Stale), "from the future");
        assert_eq!(pyth::read_price(&d[..132], &pyth::SOL_USD_FEED_ID, PUBLISHED), Err(pyth::PriceFault::Bad), "no posted_slot");
        let mut n = d.clone();
        n[73..81].copy_from_slice(&0i64.to_le_bytes());
        assert_eq!(pyth::read_price(&n, &pyth::SOL_USD_FEED_ID, PUBLISHED), Err(pyth::PriceFault::Bad), "zero price");
    }

    #[test]
    fn sponsored_feed_account_is_the_push_oracle_pda() {
        assert_eq!(
            pyth::feed_account(0, &pyth::SOL_USD_FEED_ID),
            pubkey!("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE"),
            "the SOL/USD sponsored account the keeper already reads"
        );
    }

    /// Builds an ObservationState the way Raydium writes it: `steps` are
    /// (time, price from then on); observation i is stamped at step i with the
    /// cumulative up to that moment.
    fn observations(steps: &[(u64, u128)]) -> Vec<u8> {
        let mut d = vec![0u8; 8 + 1 + 2 + 32 + 100 * 40 + 32];
        d[8] = 1;
        let mut cum = 0u128;
        for (i, (t, _)) in steps.iter().enumerate() {
            if i > 0 {
                cum += steps[i - 1].1 * (t - steps[i - 1].0) as u128;
            }
            let o = 43 + i * 40;
            d[o..o + 8].copy_from_slice(&t.to_le_bytes());
            d[o + 8..o + 24].copy_from_slice(&cum.to_le_bytes());
        }
        d[9..11].copy_from_slice(&((steps.len() - 1) as u16).to_le_bytes());
        d
    }

    #[test]
    fn pool_twap_averages_real_observations_over_the_last_five_minutes() {
        // Steps are (time, price from then on); each observation closes the previous step's interval.
        let steps: Vec<(u64, u128)> = (0..20).map(|k| (1_000 + k * 60, 100)).chain([(2_200, 200)]).collect();
        let d = observations(&steps);
        assert_eq!(pool_twap_x32(&d, true, 2_260), Some(100));
        // One more observation: the price was 200 over 2200..2230. The TWAP runs from the
        // newest observation at least 300 s before the newest (1900) to the newest (2230),
        // and does not depend on `now`.
        let mut steps2 = steps.clone();
        steps2.push((2_230, 100));
        let d = observations(&steps2);
        // cum(2230) - cum(1900) = 100*(2200-1900) + 200*30 = 36_000; / 330
        assert_eq!(pool_twap_x32(&d, true, 2_260), Some(36_000 / 330));
        assert_eq!(pool_twap_x32(&d, true, 2_500), Some(36_000 / 330));
    }

    #[test]
    fn a_pump_held_for_one_observation_is_averaged_then_banded() {
        let mut steps: Vec<(u64, u128)> = (0..20).map(|k| (1_000 + k * 60, 100)).collect();
        steps.push((2_200, 10_000)); // 100x pump...
        steps.push((2_215, 100)); // ...back by the next observation (15 s)
        let d = observations(&steps);
        let twap = pool_twap_x32(&d, true, 2_260).unwrap();
        // cum(2215)-cum(1900): 100*(2200-1900) + 10_000*15 = 180_000 over 315 s
        assert_eq!(twap, 180_000 / 315);
        // The TWAP alone moves ~6x; the band is what holds the mark to +15%.
        let mark = clamp_band(twap << 32, 100u128 << 32);
        assert!(mark <= (115u128 << 32), "mark {}", mark >> 32);
    }

    /// N1: price 100, pumped to 200 for 15 s, back to 100, then no swaps. The newest observed
    /// interval (200) must not stand for the quiet time after it.
    #[test]
    fn n1_a_short_pump_followed_by_quiet_is_not_extrapolated() {
        let mut steps: Vec<(u64, u128)> = (0..20).map(|k| (1_000 + k * 60, 100)).collect();
        steps.push((2_200, 200));
        steps.push((2_215, 100));
        let d = observations(&steps);
        let (twap, last) = pool_twap_obs(&d, true, 2_515).unwrap();
        assert_eq!(last, 2_215);
        assert!(twap < 110, "twap {twap} stays near 100 (true 100)");
        // And it is stale (flagged warming by pool_view) rather than served as fresh.
        assert_eq!(pool_twap_x32(&d, true, 2_515), Some(twap), "exactly one window old is still fresh");
        assert_eq!(pool_twap_x32(&d, true, 2_516), None, "older than the window: stale");
        assert_eq!(pool_twap_x32(&d, true, 5_000), None);
    }

    #[test]
    fn no_or_short_history_has_no_twap() {
        let mut d = vec![0u8; 8 + 1 + 2 + 32 + 100 * 40 + 32];
        assert_eq!(pool_twap_x32(&d, true, 5_000), None);
        d[8] = 1;
        assert_eq!(pool_twap_x32(&d, true, 5_000), None, "initialized but empty");
        // Raydium's first observation only (zero cumulative at the first swap).
        let d = observations(&[(1_000, 100)]);
        assert_eq!(pool_twap_x32(&d, true, 1_010), None, "no interval to price from");
        // Two observations but they do not span the window.
        let d = observations(&[(4_900, 100), (4_950, 100)]);
        assert_eq!(pool_twap_x32(&d, true, 5_000), None, "history shorter than 300 s");
        let d = observations(&[(4_700, 100), (4_950, 100)]);
        assert_eq!(pool_twap_x32(&d, true, 5_000), None, "250 s of real observations");
        // Spans the window once the observations are 300 s apart.
        let d = observations(&[(4_600, 100), (4_900, 100)]);
        assert_eq!(pool_twap_x32(&d, true, 4_900), Some(100));
    }

    #[test]
    fn a_stale_newest_observation_is_not_fresh() {
        let d = observations(&[(1_000, 100), (1_100, 100), (1_200, 100), (1_300, 100)]);
        assert_eq!(pool_twap_obs(&d, true, 4_800), Some((100, 1_300)), "last TWAP over real observations");
        assert_eq!(pool_twap_x32(&d, true, 4_800), None, "but not fresh");
    }

    #[test]
    fn pool_fee_total_reads_raydium_fee_fields() {
        let mut d = vec![0u8; 637];
        let put = |d: &mut Vec<u8>, o: usize, v: u64| d[o..o + 8].copy_from_slice(&v.to_le_bytes());
        put(&mut d, 341, 1); put(&mut d, 349, 2); // protocol 0 / 1
        put(&mut d, 357, 10); put(&mut d, 365, 20); // fund 0 / 1
        put(&mut d, 397, 100); put(&mut d, 405, 200); // creator 0 / 1
        assert_eq!(pool_fee_total(&d, false), 111);
        assert_eq!(pool_fee_total(&d, true), 222);
    }

    #[test]
    fn retirement_windows() {
        let mut m = Market {
            mint: Pubkey::default(), curve: Pubkey::default(), creator: Pubkey::default(), tier: 0, created_slot: 0,
            oi_long: 0, oi_short: 0, oi_cap_override: 0, funding_index: 0, last_funding_ts: 0,
            band_anchor_q64: 1, band_anchor_slot: 0, trader_net_pnl: 0, insurance: 0, creator_fees: 0,
            reduce_only: false, adl_mode: false, bump: 0, creator_fees_locked: 0, pool: Pubkey::default(),
            grad_price_q64: 0, vol_snap_slot: 0, vol_snap_fees: 0, open_positions: 0, units_long: 0, units_short: 0, upnl_snap: 0, upnl_slot: 0, oi_counted: false, vol_ref_q64: 0, vol_ref_slot: 0, vol_prev_q64: 0, checkpoint_epoch: 0,
            opening_end_slot: 0, queued_usd: [0; 2], queued_orders: 0, opening_set: false, opening_fill_bps: [0; 2],
        };
        use ringside_launch::{Curve, Observation, OBSERVATIONS};
        let mut c = Curve {
            mint: Pubkey::default(), creator: Pubkey::default(), name: String::new(), symbol: String::new(), uri: String::new(),
            virtual_sol: 1, virtual_tokens: 1, real_sol: 0, real_tokens: 0, creator_fees_owed: 0, dev_locked_tokens: 0, dev_unlock_ts: 0,
            complete: false, migrated: false, created_slot: 0, created_ts: 0, price_cumulative: 0, last_price_q64: 0, last_slot: 0,
            observations: [Observation::default(); OBSERVATIONS], obs_index: 0, obs_count: 1, bump: 0, creator_fees_locked: 0,
            window_end_slot: 0, batch_cap_tokens: 0, batch_gross_lamports: 0, batch_depositors: 0, batch_tokens_out: 0,
            batch_spent_lamports: 0, opened_slot: 0, dev_deposit_lamports: 0, opening_status: ringside_launch::OPENING_NONE, batch_step_lamports: [0; 32],
        };
        // No window started: not quiet, and a crank starts it.
        assert!(!volume_window_quiet(&m, &c, 10 * RETIRE_IDLE_SLOTS));
        roll_volume_window(&mut m, &c, 1_000);
        assert_eq!((m.vol_snap_slot, m.vol_snap_fees), (1_000, 0));
        // Not old enough.
        assert!(!volume_window_quiet(&m, &c, 1_000 + RETIRE_IDLE_SLOTS - 1));
        // Dust below the threshold keeps it quiet.
        c.creator_fees_locked = RETIRE_MAX_VOLUME_FEES - 1;
        assert!(volume_window_quiet(&m, &c, 1_000 + RETIRE_IDLE_SLOTS));
        // At the threshold it is active; a crank after a full window restarts the window.
        c.creator_fees_locked = RETIRE_MAX_VOLUME_FEES;
        assert!(!volume_window_quiet(&m, &c, 1_000 + RETIRE_IDLE_SLOTS));
        roll_volume_window(&mut m, &c, 1_000 + RETIRE_IDLE_SLOTS);
        assert_eq!((m.vol_snap_slot, m.vol_snap_fees), (1_000 + RETIRE_IDLE_SLOTS, RETIRE_MAX_VOLUME_FEES));
        // A quiet full window is left alone, so the market stays retirable.
        let (s0, f0) = (m.vol_snap_slot, m.vol_snap_fees);
        roll_volume_window(&mut m, &c, s0 + 5 * RETIRE_IDLE_SLOTS);
        assert_eq!((m.vol_snap_slot, m.vol_snap_fees), (s0, f0));
        // A fall in the proxy (forfeit) is never quiet and restarts the window.
        c.creator_fees_locked = 0;
        assert!(!volume_window_quiet(&m, &c, s0 + 5 * RETIRE_IDLE_SLOTS));
        roll_volume_window(&mut m, &c, s0 + 5 * RETIRE_IDLE_SLOTS);
        assert_eq!((m.vol_snap_slot, m.vol_snap_fees), (s0 + 5 * RETIRE_IDLE_SLOTS, 0));
    }
}

#[cfg(test)]
mod layout_fixture {
    use super::*;
    use anchor_lang::AccountSerialize;

    /// Prints serialized accounts so the TypeScript keeper's decoders can be
    /// checked against the real layout (client/test/layout.mjs).
    #[test]
    fn print_fixtures() {
        let k = |b: u8| Pubkey::new_from_array([b; 32]);
        let mut out = Vec::new();
        Market {
            mint: k(1), curve: k(2), creator: k(3), tier: 1, created_slot: 9, oi_long: 10, oi_short: 11, oi_cap_override: 12,
            funding_index: -13, last_funding_ts: 14, band_anchor_q64: 15u128 << 64, band_anchor_slot: 16, trader_net_pnl: -17,
            insurance: 18, creator_fees: 19, reduce_only: true, adl_mode: true, bump: 254, creator_fees_locked: 20, pool: k(21), grad_price_q64: (22u128 << 64) + 1, vol_snap_slot: 23, vol_snap_fees: 24, open_positions: 25, units_long: 26, units_short: 27, upnl_snap: 28, upnl_slot: 29, oi_counted: true, vol_ref_q64: 30, vol_ref_slot: 31, vol_prev_q64: 32, checkpoint_epoch: 33,
            opening_end_slot: 34, queued_usd: [35, 36], queued_orders: 37, opening_set: true, opening_fill_bps: [38, 39],
        }.try_serialize(&mut out).unwrap();
        println!("MARKET {}", out.iter().map(|b| format!("{b:02x}")).collect::<String>());
        let mut out = Vec::new();
        Vault {
            authority: k(1), price_authority: k(2), usdc_mint: k(3), total_shares: 4, trader_collateral: 5, reserved: 6, protocol_fees: 7, sol_usd_e6: 8, sol_usd_ts: 9,
            tier0_cap_bps: 10, skew_cap_bps: 11, paused: false, bump: 255, net_oi_total: 12, unrealised_profit: 13, oi_markets: 14,
            checkpoint_epoch_slot: 15, checkpoint_count: 16, upnl_checked_slot: 17, lp_needed_sweep: 18, lp_needed_checked: 19, lp_needed_epoch: 20,
        }.try_serialize(&mut out).unwrap();
        println!("VAULT {}", out.iter().map(|b| format!("{b:02x}")).collect::<String>());
        let mut out = Vec::new();
        Position { owner: k(4), market: k(5), side: 1, collateral: 6, size_usd: 7, entry_price_q64: (8u128 << 64) + 3, funding_snapshot: -9, opened_slot: 10, bump: 255 }
            .try_serialize(&mut out).unwrap();
        println!("POSITION {}", out.iter().map(|b| format!("{b:02x}")).collect::<String>());
        let mut out = Vec::new();
        OrderRequest { owner: k(6), market: k(7), side: 0, kind: 1, collateral: 2, size_usd: 3, acceptable_price_q64: 4, request_slot: 12345, bump: 1, rent_payer: k(8), opening: true }
            .try_serialize(&mut out).unwrap();
        println!("ORDER {}", out.iter().map(|b| format!("{b:02x}")).collect::<String>());
    }
    /// `client/scripts/resize-accounts.ts` hard-codes this size to find accounts that
    /// predate the `pool` field. Update both together.
    #[test]
    fn market_account_size_matches_resize_script() {
        assert_eq!(8 + Market::INIT_SPACE, 426);
    }
    /// Same for `VAULT_LEN`.
    #[test]
    fn vault_account_size_matches_resize_script() {
        assert_eq!(8 + Vault::INIT_SPACE, 222);
    }
    /// Same for `WITHDRAWAL_LEN` in `client/scripts/resize-accounts.ts`.
    #[test]
    fn withdrawal_request_size_matches_resize_script() {
        assert_eq!(8 + WithdrawalRequest::INIT_SPACE, 81);
    }

}
