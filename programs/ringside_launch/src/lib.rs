//! Ringside launch program.
//!
//! Mints a fixed-supply token, sells 800M of it on a constant-product bonding
//! curve over virtual reserves, keeps an on-chain TWAP accumulator that the
//! perps program reads as its oracle, and graduates the curve once it sells out.

use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Mint, SetAuthority, Token, TokenAccount, Transfer};

// Devnet keeps its original program ID; every other build (mainnet, native tests) uses the mainnet one.
#[cfg(feature = "devnet")]
declare_id!("AfZWCTaDQEC9CVTwXkH7pFtDXs4RtLWCK5godexWQDVH");
#[cfg(not(feature = "devnet"))]
declare_id!("93SNU1SHESDHoMkHqyd24wy7NMnRSxJvvpvHWj3UEf7w");

pub const DECIMALS: u8 = 6;
pub const ONE_TOKEN: u64 = 1_000_000;
pub const TOTAL_SUPPLY: u64 = 1_000_000_000 * ONE_TOKEN;
pub const CURVE_SUPPLY: u64 = 800_000_000 * ONE_TOKEN;
pub const MIGRATION_SUPPLY: u64 = TOTAL_SUPPLY - CURVE_SUPPLY;
/// 30 virtual SOL on mainnet. The `devnet` build uses 0.5 so a curve can be
/// sold out (and graduation tested) with ~1.5 devnet SOL.
#[cfg(not(feature = "devnet"))]
pub const INITIAL_VIRTUAL_SOL: u64 = 30 * 1_000_000_000;
#[cfg(feature = "devnet")]
pub const INITIAL_VIRTUAL_SOL: u64 = 500_000_000;
pub const INITIAL_VIRTUAL_TOKENS: u64 = 1_073_000_000 * ONE_TOKEN;
/// A fresh curve's price (virtual reserves at launch), Q64.
pub fn initial_price_q64() -> u128 {
    ((INITIAL_VIRTUAL_SOL as u128) << 64) / (INITIAL_VIRTUAL_TOKENS as u128)
}
pub const MAX_DEV_BUY_TOKENS: u64 = 50_000_000 * ONE_TOKEN; // 5% of supply
pub const DEV_LOCK_SECONDS: i64 = 7 * 24 * 60 * 60;
pub const BPS: u64 = 10_000;
/// Share of each creator fee the creator can claim at any time (20%, floor).
/// The rest is `creator_fees_locked`: claimable only once the curve graduates.
pub const CREATOR_FEE_EARLY_BPS: u64 = 2_000;
/// If the curve has not graduated this long after launch, anyone may forfeit the
/// locked creator fees to the ecosystem (`forfeit_creator_fees`).
pub const CREATOR_FEE_FORFEIT_SECONDS: i64 = 30 * 24 * 3600;

/// Observations kept for TWAP reads. One is written at most every
/// `OBSERVATION_SPACING` slots, so 32 cover at least 800 slots (~5.3 min).
pub const OBSERVATIONS: usize = 32;
pub const OBSERVATION_SPACING: u64 = 25;

// ---------------------------------------------------------------------------
// Opening window (opening batch plan, PR 3)
// ---------------------------------------------------------------------------
//
// For its first minutes a launch takes SOL deposits instead of trades. When the
// window ends, one cross (PR 4) buys from the curve with every deposit at once,
// and each depositor claims pro-rata tokens and any unused SOL (PR 5).

/// `Curve::opening_status`: no window (old curves after `resize_curve`, and
/// launches created with `window_slots = 0`). The curve trades as before.
pub const OPENING_NONE: u8 = 0;
/// Deposits only; `buy` and `sell` are refused.
pub const OPENING_WINDOW: u8 = 1;
/// The batch has been crossed; the curve trades normally.
pub const OPENING_CROSSED: u8 = 2;

/// The window lengths a creator can pick: about 1, 2 and 5 minutes at 400 ms a slot.
pub const OPENING_WINDOW_CHOICES: [u64; 3] = [150, 300, 750];
/// Default the launch page offers (decided 11 Dec 2026).
pub const DEFAULT_OPENING_WINDOW_SLOTS: u64 = 300;
/// Bounds on the batch cap, as a share of `CURVE_SUPPLY`. 25% (decided) keeps a
/// depositor's worst-case average price at about 1.23x the launch price before fees, and
/// the price right after the cross at about 1.23x that average.
pub const MIN_OPENING_CAP_BPS: u16 = 1_000;
pub const MAX_OPENING_CAP_BPS: u16 = 2_500;
pub const DEFAULT_OPENING_CAP_BPS: u16 = 2_500;
/// Slots after the cross during which the curve takes no sells: about 2 minutes.
pub const SELL_PAUSE_SLOTS: u64 = 300;
/// Smallest single deposit. Each deposit pays its own account rent, so this
/// only stops dust spam. The devnet curve is 60x smaller.
#[cfg(not(feature = "devnet"))]
pub const MIN_OPENING_DEPOSIT_LAMPORTS: u64 = 10_000_000;
#[cfg(feature = "devnet")]
pub const MIN_OPENING_DEPOSIT_LAMPORTS: u64 = 1_000_000;

pub const SEED_OPENING_DEPOSIT: &[u8] = b"open_dep";

// ---- Limit prices (opening batch PR 12) ----
/// A deposit names the highest average price it will pay from a fixed grid of
/// `OPENING_LIMIT_STEPS` steps. Step `i` allows a batch average curve price (before
/// fees) of at most `opening_limit_bps(i)` / 10_000 times the launch price.
pub const OPENING_LIMIT_STEPS: usize = 32;
/// Grid spacing: 1.5% of the launch price per step, so step 0 is 1.015x and step 31 is 1.48x.
pub const OPENING_LIMIT_STEP_BPS: u64 = 150;
/// The top step, 1.48x the launch price. No batch can reach it (the 25% cap holds the
/// average to about 1.23x), so a deposit at this step has no limit in effect: plain
/// `deposit_open` and the dev buy book here.
pub const OPENING_NO_LIMIT_STEP: u8 = (OPENING_LIMIT_STEPS - 1) as u8;

/// Highest batch average curve price for a limit step, in bps of the launch price.
pub fn opening_limit_bps(step: u8) -> u64 {
    BPS + OPENING_LIMIT_STEP_BPS * (step as u64 + 1)
}

/// Opening windows are devnet-only until the outside audit: a build without
/// `devnet` refuses `window_slots != 0`. `opening-tests` opens them for the native
/// program tests, which run on mainnet constants.
pub const OPENING_ENABLED: bool = cfg!(any(feature = "devnet", feature = "opening-tests"));
#[cfg(all(target_os = "solana", feature = "opening-tests", not(feature = "devnet")))]
compile_error!("opening-tests is for native tests: a deployed build without devnet must refuse opening windows");

/// Checks `CreateTokenArgs.window_slots` and `cap_bps`. A window must be one of
/// the choices, with a cap inside the bounds; `window_slots = 0` (cap 0) is a
/// launch without a window. Whether this build allows windows at all is
/// `OPENING_ENABLED`, checked by `create_token`.
pub fn check_opening_args(window_slots: u64, cap_bps: u16) -> Result<()> {
    if window_slots == 0 {
        require!(cap_bps == 0, LaunchError::BadOpeningCap);
        return Ok(());
    }
    require!(OPENING_WINDOW_CHOICES.contains(&window_slots), LaunchError::BadOpeningWindow);
    require!((MIN_OPENING_CAP_BPS..=MAX_OPENING_CAP_BPS).contains(&cap_bps), LaunchError::BadOpeningCap);
    Ok(())
}

/// Tokens the batch may buy at most for a cap in bps of `CURVE_SUPPLY`.
pub fn opening_cap_tokens(cap_bps: u16) -> u64 {
    ((CURVE_SUPPLY as u128) * (cap_bps as u128) / (BPS as u128)) as u64
}

pub const SEED_GLOBAL: &[u8] = b"global";
pub const SEED_CURVE: &[u8] = b"curve";
pub const SEED_DEV_LOCK: &[u8] = b"dev_lock";
pub const SEED_POOL_CREATOR: &[u8] = b"pool_creator";
/// The token's Raydium pool lives at a PDA of THIS program, not at Raydium's
/// canonical pool address (which anyone can create first). Raydium accepts a
/// non-canonical pool account when it signs, and only this program can sign
/// for this address.
pub const SEED_RAYDIUM_POOL: &[u8] = b"raydium_pool";

/// Address of the Raydium pool `migrate` creates for `mint`.
pub fn launch_pool_address(mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[SEED_RAYDIUM_POOL, mint.as_ref()], &crate::ID).0
}
/// Lamports kept back from the raised SOL to pay Raydium's create-pool fee
/// (0.15 SOL) and the rent for the pool's accounts.
///
/// This DEPENDS ON RAYDIUM: the fee is `create_pool_fee` in Raydium's AmmConfig and
/// Raydium can change it. `migrate` reads it and fails with `PoolReserveTooSmall`
/// (before moving anything) if `fee + RAYDIUM_RENT_ALLOWANCE` no longer fits in this
/// reserve. If Raydium raises the fee, raise this constant and upgrade the program
/// (README, Graduation); curves that already sold out can then be migrated.
pub const POOL_CREATION_RESERVE: u64 = 200_000_000;
/// Rent for the pool, observation, LP mint, vault and LP token accounts that Raydium
/// creates at the pool creator's expense (about 0.044 SOL), with a small margin.
pub const RAYDIUM_RENT_ALLOWANCE: u64 = 50_000_000;
/// Byte offset of `create_pool_fee` in Raydium's AmmConfig account:
/// discriminator 8, bump 1, disable_create_pool 1, index 2, trade/protocol/fund rates 3 x 8.
pub const AMM_CONFIG_CREATE_POOL_FEE_OFFSET: usize = 36;

/// Upper bounds on what `set_fees` / `initialize_global` accept, so a compromised or
/// careless admin cannot divert the SOL a curve raised or make `migrate` fail.
/// The graduation fee is paid out of the raised SOL at `migrate`, which anyone can call.
/// Mainnet raises about 87.9 SOL, the fee is 1.5 SOL (cap 2 SOL); the devnet build raises
/// about 1.46 SOL, the fee is 0.05 SOL (cap 0.1 SOL).
#[cfg(not(feature = "devnet"))]
pub const MAX_GRADUATION_FEE_LAMPORTS: u64 = 2_000_000_000;
#[cfg(feature = "devnet")]
pub const MAX_GRADUATION_FEE_LAMPORTS: u64 = 100_000_000;
/// ...and never more than this share of what the curve raises (10%), so the pool is always funded.
pub const MAX_GRADUATION_FEE_BPS_OF_RAISED: u64 = 1_000;
/// Launch fee cap (mainnet value 0.02 SOL).
pub const MAX_LAUNCH_FEE_LAMPORTS: u64 = 500_000_000;
/// Cap on protocol + creator + insurance trade fees together (5%); mainnet uses 1%.
pub const MAX_TOTAL_TRADE_FEE_BPS: u64 = 500;

/// SOL a curve has raised (`real_sol`) when it sells out, before any sells: the constant
/// product moves the virtual SOL from INITIAL_VIRTUAL_SOL to k / (virtual tokens left).
pub const fn graduation_raised_lamports() -> u64 {
    let k = (INITIAL_VIRTUAL_SOL as u128) * (INITIAL_VIRTUAL_TOKENS as u128);
    (k / ((INITIAL_VIRTUAL_TOKENS - CURVE_SUPPLY) as u128) - INITIAL_VIRTUAL_SOL as u128) as u64
}

/// Largest graduation fee allowed for a curve that raised `raised` lamports.
pub fn max_graduation_fee(raised: u64) -> u64 {
    MAX_GRADUATION_FEE_LAMPORTS.min(((raised as u128) * (MAX_GRADUATION_FEE_BPS_OF_RAISED as u128) / BPS as u128) as u64)
}

/// Validates the fee settings against the caps above (used by `initialize_global` and `set_fees`).
fn check_fee_caps(launch_fee: u64, graduation_fee: u64) -> Result<()> {
    require!(launch_fee <= MAX_LAUNCH_FEE_LAMPORTS, LaunchError::LaunchFeeAboveCap);
    require!(graduation_fee <= max_graduation_fee(graduation_raised_lamports()), LaunchError::GraduationFeeAboveCap);
    Ok(())
}

/// Splits a sold-out curve's `real_sol` into (graduation fee, SOL for the pool). The fee is the
/// configured one, clamped to the caps, so a value stored before they existed cannot drain a curve.
fn graduation_split(configured_fee: u64, real_sol: u64) -> Result<(u64, u64)> {
    let fee = configured_fee.min(max_graduation_fee(real_sol));
    let after_fee = real_sol - fee;
    require!(after_fee > POOL_CREATION_RESERVE + 1_000_000, LaunchError::NotEnoughToMigrate);
    Ok((fee, after_fee - POOL_CREATION_RESERVE))
}

/// Raydium's current create-pool fee from its AmmConfig account data.
fn raydium_create_pool_fee(config_data: &[u8]) -> Option<u64> {
    let o = AMM_CONFIG_CREATE_POOL_FEE_OFFSET;
    Some(u64::from_le_bytes(config_data.get(o..o + 8)?.try_into().ok()?))
}

/// True if the reserve covers Raydium's create-pool fee plus the rent it charges.
fn reserve_covers_raydium(create_pool_fee: u64) -> bool {
    create_pool_fee.checked_add(RAYDIUM_RENT_ALLOWANCE).map_or(false, |need| need <= POOL_CREATION_RESERVE)
}

/// Raydium CPMM (constant-product AMM) addresses. Checked against
/// raydium-cp-swap's lib.rs and live devnet accounts.
/// Metaplex Token Metadata: every launched token gets immutable metadata, so
/// wallets and explorers show its name, symbol and image.
pub mod metaplex {
    use anchor_lang::prelude::*;
    pub const PROGRAM: Pubkey = pubkey!("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
    pub const SEED: &[u8] = b"metadata";
    pub const CREATE_METADATA_V3: u8 = 33;

    pub fn metadata_address(mint: &Pubkey) -> Pubkey {
        Pubkey::find_program_address(&[SEED, PROGRAM.as_ref(), mint.as_ref()], &PROGRAM).0
    }

    /// CreateMetadataAccountV3 data: DataV2 { name, symbol, uri,
    /// seller_fee_basis_points: 0, creators/collection/uses: None },
    /// is_mutable: false, collection_details: None (borsh).
    pub fn create_v3_data(name: &str, symbol: &str, uri: &str) -> Vec<u8> {
        let mut d = vec![CREATE_METADATA_V3];
        for s in [name, symbol, uri] {
            d.extend_from_slice(&(s.len() as u32).to_le_bytes());
            d.extend_from_slice(s.as_bytes());
        }
        d.extend_from_slice(&0u16.to_le_bytes()); // seller_fee_basis_points
        d.extend_from_slice(&[0, 0, 0]); // creators, collection, uses: None
        d.push(0); // is_mutable: false
        d.push(0); // collection_details: None
        d
    }
}

pub mod raydium {
    use anchor_lang::prelude::*;
    #[cfg(not(feature = "devnet"))]
    pub const CPMM_PROGRAM: Pubkey = pubkey!("CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C");
    #[cfg(feature = "devnet")]
    pub const CPMM_PROGRAM: Pubkey = pubkey!("DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb");
    /// AmmConfig index 0 (0.25% trade fee).
    #[cfg(not(feature = "devnet"))]
    pub const AMM_CONFIG: Pubkey = pubkey!("D4FPEruKEHrG5TenZ2mpDGEfu1iUvTiqBxvpU8HLBvC2");
    #[cfg(feature = "devnet")]
    pub const AMM_CONFIG: Pubkey = pubkey!("5MxLgy9oPdTC3YgkiePHqr3EoCRD9uLVYRQS2ANAs7wy");
    #[cfg(not(feature = "devnet"))]
    pub const CREATE_POOL_FEE: Pubkey = pubkey!("DNXgeM9EiiaAbaWvwjHj9fQQLAX5ZsfHyvmYUNRAdNC8");
    #[cfg(feature = "devnet")]
    pub const CREATE_POOL_FEE: Pubkey = pubkey!("3oE58BKVt8KuYkGxx8zBojugnymWmBiyafWgMrnb6eYy");
    pub const AUTH_SEED: &[u8] = b"vault_and_lp_mint_auth_seed";
    pub const POOL_SEED: &[u8] = b"pool";
    pub const POOL_LP_MINT_SEED: &[u8] = b"pool_lp_mint";
    pub const POOL_VAULT_SEED: &[u8] = b"pool_vault";
    pub const OBSERVATION_SEED: &[u8] = b"observation";
    /// sha256("global:initialize")[..8]
    pub const INITIALIZE_IX: [u8; 8] = [175, 175, 109, 31, 13, 152, 155, 237];

    /// (token_0, token_1): Raydium requires token_0 < token_1.
    pub fn order(a: Pubkey, b: Pubkey) -> (Pubkey, Pubkey) {
        if a < b { (a, b) } else { (b, a) }
    }
    /// Raydium's CANONICAL pool address for the mint. Anyone can create a pool
    /// there, so Ringside does not use it for new graduations (see
    /// `launch_pool_address`); only markets graduated before that change still read it.
    pub fn canonical_pool_address(mint: Pubkey) -> Pubkey {
        let (t0, t1) = order(mint, anchor_spl::token::spl_token::native_mint::ID);
        Pubkey::find_program_address(&[POOL_SEED, AMM_CONFIG.as_ref(), t0.as_ref(), t1.as_ref()], &CPMM_PROGRAM).0
    }
    pub fn observation_address(pool: Pubkey) -> Pubkey {
        Pubkey::find_program_address(&[OBSERVATION_SEED, pool.as_ref()], &CPMM_PROGRAM).0
    }
}

#[program]
pub mod ringside_launch {
    use super::*;

    /// `fee_recipient` and `insurance_recipient` are fixed here: there is no setter, so on
    /// mainnet they must be the treasury / multisig from the start (`init-mainnet.ts` checks).
    pub fn initialize_global(ctx: Context<InitializeGlobal>, params: GlobalParams) -> Result<()> {
        require!(
            params.protocol_fee_bps as u64 + params.creator_fee_bps as u64 + params.insurance_fee_bps as u64 <= MAX_TOTAL_TRADE_FEE_BPS,
            LaunchError::FeeTooHigh
        );
        check_fee_caps(params.launch_fee_lamports, params.graduation_fee_lamports)?;
        let g = &mut ctx.accounts.global;
        g.authority = ctx.accounts.authority.key();
        g.fee_recipient = params.fee_recipient;
        g.insurance_recipient = params.insurance_recipient;
        g.migration_authority = params.migration_authority;
        g.launch_fee_lamports = params.launch_fee_lamports;
        g.graduation_fee_lamports = params.graduation_fee_lamports;
        g.protocol_fee_bps = params.protocol_fee_bps;
        g.creator_fee_bps = params.creator_fee_bps;
        g.insurance_fee_bps = params.insurance_fee_bps;
        g.paused = false;
        g.bump = ctx.bumps.global;
        Ok(())
    }

    /// Creates the mint, mints the whole supply to the curve, revokes the mint
    /// authority, opens the curve and optionally performs a locked dev buy.
    pub fn create_token(ctx: Context<CreateToken>, args: CreateTokenArgs) -> Result<()> {
        let global = &ctx.accounts.global;
        require!(!global.paused, LaunchError::Paused);
        require!(args.name.len() <= 32 && args.symbol.len() <= 10 && args.uri.len() <= 200, LaunchError::MetadataTooLong);
        check_opening_args(args.window_slots, args.cap_bps)?;
        require!(args.window_slots == 0 || OPENING_ENABLED, LaunchError::OpeningNotEnabled);

        // Launch fee to the protocol.
        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                system_program::Transfer {
                    from: ctx.accounts.creator.to_account_info(),
                    to: ctx.accounts.fee_recipient.to_account_info(),
                },
            ),
            global.launch_fee_lamports,
        )?;

        let mint_key = ctx.accounts.mint.key();
        let curve_bump = ctx.bumps.curve;
        let signer_seeds: &[&[&[u8]]] = &[&[SEED_CURVE, mint_key.as_ref(), &[curve_bump]]];

        // Mint the full supply to the curve's token vault.
        token::mint_to(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                token::MintTo {
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.curve_token_vault.to_account_info(),
                    authority: ctx.accounts.curve.to_account_info(),
                },
                signer_seeds,
            ),
            TOTAL_SUPPLY,
        )?;

        // Immutable Metaplex metadata, signed by the curve as mint authority
        // (it still is, until the next step) and as update authority.
        create_metadata(&ctx.accounts, &args.name, &args.symbol, &args.uri, signer_seeds)?;

        // No further minting, ever.
        token::set_authority(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                SetAuthority {
                    current_authority: ctx.accounts.curve.to_account_info(),
                    account_or_mint: ctx.accounts.mint.to_account_info(),
                },
                signer_seeds,
            ),
            token::spl_token::instruction::AuthorityType::MintTokens,
            None,
        )?;

        let clock = Clock::get()?;
        let curve = &mut ctx.accounts.curve;
        curve.mint = mint_key;
        curve.creator = ctx.accounts.creator.key();
        curve.name = args.name;
        curve.symbol = args.symbol;
        curve.uri = args.uri;
        curve.virtual_sol = INITIAL_VIRTUAL_SOL;
        curve.virtual_tokens = INITIAL_VIRTUAL_TOKENS;
        curve.real_sol = 0;
        curve.real_tokens = CURVE_SUPPLY;
        curve.creator_fees_owed = 0;
        curve.creator_fees_locked = 0;
        curve.complete = false;
        curve.migrated = false;
        curve.created_slot = clock.slot;
        curve.created_ts = clock.unix_timestamp;
        curve.last_slot = clock.slot;
        curve.last_price_q64 = curve.spot_price_q64();
        curve.price_cumulative = 0;
        curve.obs_index = 0;
        curve.observations[0] = Observation { slot: clock.slot, cumulative: 0 };
        curve.obs_count = 1;
        curve.bump = curve_bump;
        let windowed = args.window_slots > 0;
        if windowed {
            curve.opening_status = OPENING_WINDOW;
            curve.window_end_slot = clock.slot.checked_add(args.window_slots).ok_or(LaunchError::MathOverflow)?;
            curve.batch_cap_tokens = opening_cap_tokens(args.cap_bps);
        } else {
            curve.opening_status = OPENING_NONE;
            curve.opened_slot = clock.slot;
        }

        // Optional dev buy. Without a window it buys at once and is held in a
        // time-locked vault. With a window it is the batch's first deposit, at the
        // same price as everyone (its tokens go to the same vault at claim, PR 5).
        if args.dev_buy_lamports > 0 && windowed {
            // The same 5% bound as a direct dev buy: what this SOL would buy alone on
            // the fresh curve. The batch's average price is never below that (a larger
            // buy on the curve costs more per token, and the cap only lowers the fill),
            // so the creator's pro-rata share can never pass 5% of supply.
            let (tokens_alone, _) = curve.quote_buy(args.dev_buy_lamports, global)?;
            require!(tokens_alone <= MAX_DEV_BUY_TOKENS, LaunchError::DevBuyTooLarge);
            send_lamports(
                &ctx.accounts.system_program.to_account_info(),
                &ctx.accounts.creator.to_account_info(),
                &curve.to_account_info(),
                args.dev_buy_lamports,
            )?;
            curve.dev_deposit_lamports = args.dev_buy_lamports;
            curve.batch_gross_lamports = args.dev_buy_lamports;
            curve.batch_step_lamports[OPENING_NO_LIMIT_STEP as usize] = args.dev_buy_lamports;
            curve.batch_depositors = 1;
            emit!(OpeningDeposited {
                mint: mint_key,
                buyer: curve.creator,
                lamports: args.dev_buy_lamports,
                deposit_lamports: args.dev_buy_lamports,
                batch_gross_lamports: curve.batch_gross_lamports,
                dev: true,
                slot: clock.slot,
                limit_step: OPENING_NO_LIMIT_STEP,
            });
        } else if args.dev_buy_lamports > 0 {
            let (tokens_out, fees) = curve.quote_buy(args.dev_buy_lamports, global)?;
            require!(tokens_out <= MAX_DEV_BUY_TOKENS, LaunchError::DevBuyTooLarge);
            pay_buy(
                &ctx.accounts.creator.to_account_info(),
                &curve.to_account_info(),
                &ctx.accounts.fee_recipient.to_account_info(),
                &ctx.accounts.insurance_recipient.to_account_info(),
                &ctx.accounts.system_program.to_account_info(),
                args.dev_buy_lamports,
                &fees,
            )?;
            curve.apply_buy(fees.net_in, tokens_out, fees.creator, clock.slot)?;
            token::transfer(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.to_account_info(),
                    Transfer {
                        from: ctx.accounts.curve_token_vault.to_account_info(),
                        to: ctx.accounts.dev_lock_vault.to_account_info(),
                        authority: curve.to_account_info(),
                    },
                    signer_seeds,
                ),
                tokens_out,
            )?;
            curve.dev_locked_tokens = tokens_out;
            curve.dev_unlock_ts = clock.unix_timestamp + DEV_LOCK_SECONDS;
        }

        emit!(TokenCreated {
            mint: mint_key,
            creator: curve.creator,
            dev_locked_tokens: curve.dev_locked_tokens,
            slot: clock.slot,
        });
        Ok(())
    }

    pub fn buy(ctx: Context<Trade>, sol_in: u64, min_tokens_out: u64) -> Result<()> {
        require!(!ctx.accounts.global.paused, LaunchError::Paused);
        let clock = Clock::get()?;
        let global = &ctx.accounts.global;
        let curve = &mut ctx.accounts.curve;
        require!(!curve.complete, LaunchError::CurveComplete);

        let mut cross_fees = (0, 0);
        if curve.opening_status == OPENING_WINDOW {
            // The window has to be over; then the first trade crosses the batch itself,
            // so trading never waits on a keeper.
            require!(clock.slot >= curve.window_end_slot, LaunchError::OpeningWindowOpen);
            cross_fees = run_cross(
                curve,
                global,
                clock.slot,
            )?;
        }

        let (tokens_out, fees) = curve.quote_buy(sol_in, global)?;
        require!(tokens_out > 0 && tokens_out >= min_tokens_out, LaunchError::Slippage);

        pay_buy(
            &ctx.accounts.trader.to_account_info(),
            &curve.to_account_info(),
            &ctx.accounts.fee_recipient.to_account_info(),
            &ctx.accounts.insurance_recipient.to_account_info(),
            &ctx.accounts.system_program.to_account_info(),
            fees.gross_in,
            &fees,
        )?;
        curve.apply_buy(fees.net_in, tokens_out, fees.creator, clock.slot)?;

        let mint_key = curve.mint;
        let seeds: &[&[&[u8]]] = &[&[SEED_CURVE, mint_key.as_ref(), &[curve.bump]]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.curve_token_vault.to_account_info(),
                    to: ctx.accounts.trader_token_account.to_account_info(),
                    authority: curve.to_account_info(),
                },
                seeds,
            ),
            tokens_out,
        )?;

        if curve.real_tokens == 0 {
            curve.complete = true;
            emit!(CurveCompleted { mint: mint_key, real_sol: curve.real_sol, slot: clock.slot });
        }
        pay_cross_fees(
            &curve.to_account_info(),
            &ctx.accounts.fee_recipient.to_account_info(),
            &ctx.accounts.insurance_recipient.to_account_info(),
            cross_fees,
        )?;
        emit!(TradeEvent {
            mint: mint_key,
            trader: ctx.accounts.trader.key(),
            is_buy: true,
            sol_amount: fees.gross_in,
            token_amount: tokens_out,
            price_q64: curve.last_price_q64,
            slot: clock.slot,
        });
        Ok(())
    }

    pub fn sell(ctx: Context<Trade>, tokens_in: u64, min_sol_out: u64) -> Result<()> {
        require!(!ctx.accounts.global.paused, LaunchError::Paused);
        let clock = Clock::get()?;
        let global = &ctx.accounts.global;
        let curve = &mut ctx.accounts.curve;
        require!(!curve.complete, LaunchError::CurveComplete);
        // A sell never crosses a batch: the pause starts at the cross, so it could not go through.
        require!(curve.opening_status != OPENING_WINDOW || clock.slot >= curve.window_end_slot, LaunchError::OpeningWindowOpen);
        require!(!curve.sells_paused(clock.slot), LaunchError::SellingPaused);
        require!(tokens_in > 0, LaunchError::ZeroAmount);

        let gross = curve.quote_sell_gross(tokens_in)?;
        require!(gross <= curve.real_sol, LaunchError::InsufficientLiquidity);
        let protocol = mul_bps(gross, global.protocol_fee_bps)?;
        let creator_fee = mul_bps(gross, global.creator_fee_bps)?;
        let insurance = mul_bps(gross, global.insurance_fee_bps)?;
        let net_out = gross - protocol - creator_fee - insurance;
        require!(net_out >= min_sol_out, LaunchError::Slippage);

        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.trader_token_account.to_account_info(),
                    to: ctx.accounts.curve_token_vault.to_account_info(),
                    authority: ctx.accounts.trader.to_account_info(),
                },
            ),
            tokens_in,
        )?;

        curve.accumulate(clock.slot);
        curve.virtual_sol = curve.virtual_sol.checked_sub(gross).ok_or(LaunchError::MathOverflow)?;
        curve.virtual_tokens = curve.virtual_tokens.checked_add(tokens_in).ok_or(LaunchError::MathOverflow)?;
        curve.real_sol -= gross;
        curve.real_tokens = curve.real_tokens.checked_add(tokens_in).ok_or(LaunchError::MathOverflow)?;
        curve.add_creator_fee(creator_fee)?;
        curve.last_price_q64 = curve.spot_price_q64();
        curve.record_observation(clock.slot);

        // SOL leaves the program-owned curve account directly.
        let curve_ai = curve.to_account_info();
        curve_ai.sub_lamports(net_out + protocol + insurance)?;
        ctx.accounts.trader.to_account_info().add_lamports(net_out)?;
        ctx.accounts.fee_recipient.to_account_info().add_lamports(protocol)?;
        ctx.accounts.insurance_recipient.to_account_info().add_lamports(insurance)?;

        emit!(TradeEvent {
            mint: curve.mint,
            trader: ctx.accounts.trader.key(),
            is_buy: false,
            sol_amount: gross,
            token_amount: tokens_in,
            price_q64: curve.last_price_q64,
            slot: clock.slot,
        });
        Ok(())
    }

    /// Adds SOL to the caller's deposit in a launch's opening batch. Works only
    /// while the window is open (`slot < window_end_slot`); deposits can't be
    /// withdrawn, so a deposit is real demand. The SOL sits in the curve account,
    /// booked in `batch_gross_lamports` and kept apart from `real_sol`. Creates the
    /// buyer's token account now, so a keeper can pay the claim into it later.
    pub fn deposit_open(ctx: Context<DepositOpen>, lamports: u64) -> Result<()> {
        book_deposit(ctx, lamports, OPENING_NO_LIMIT_STEP)
    }

    /// `deposit_open` with a limit price: the deposit fills only while the batch's
    /// average curve price stays at or under `opening_limit_bps(limit_step)` of the
    /// launch price; what doesn't fill comes back at claim. Higher limits fill first.
    /// A buyer's deposit keeps the limit it was opened with: adding to it with another
    /// limit is refused.
    pub fn deposit_open_limit(ctx: Context<DepositOpen>, lamports: u64, limit_step: u8) -> Result<()> {
        require!((limit_step as usize) < OPENING_LIMIT_STEPS, LaunchError::BadOpeningLimit);
        book_deposit(ctx, lamports, limit_step)
    }

    /// Crosses a launch's opening batch once its window is over: the whole batch
    /// buys from the curve in one step, up to the cap, at one average price. Anyone
    /// can call it (the keeper does); the first buy or sell after the window does the
    /// same thing inline. Touches only the curve, never the deposit accounts. After
    /// it the curve trades as today and its price history starts at the cross.
    pub fn cross_open(ctx: Context<CrossOpen>) -> Result<()> {
        require!(!ctx.accounts.global.paused, LaunchError::Paused);
        let slot = Clock::get()?.slot;
        let curve = &mut ctx.accounts.curve;
        require!(!curve.complete, LaunchError::CurveComplete);
        require!(curve.opening_status == OPENING_WINDOW, LaunchError::NoOpeningWindow);
        require!(slot >= curve.window_end_slot, LaunchError::OpeningWindowOpen);
        let fees = run_cross(
            curve,
            &ctx.accounts.global,
            slot,
        )?;
        pay_cross_fees(
            &curve.to_account_info(),
            &ctx.accounts.fee_recipient.to_account_info(),
            &ctx.accounts.insurance_recipient.to_account_info(),
            fees,
        )
    }

    /// Pays one depositor's share of the opening batch: deposit x tokens bought /
    /// batch total in tokens, and deposit x unspent / batch total back in SOL, both
    /// floored, so the claims never pay out more than the cross left. Permissionless
    /// (the keeper pushes every claim right after the cross); the tokens can only go
    /// to the depositor's own token account and the SOL and the deposit account's rent
    /// only to the depositor. Crosses first if nobody has. Works after graduation too:
    /// migration only moves the migration supply and `real_sol`.
    pub fn claim_open(ctx: Context<ClaimOpen>) -> Result<()> {
        let slot = Clock::get()?.slot;
        let curve = &mut ctx.accounts.curve;
        let cross_fees = cross_if_due(curve, &ctx.accounts.global, slot)?;
        let deposit = &mut ctx.accounts.deposit;
        require!(!deposit.claimed, LaunchError::NothingToClaim);
        let (tokens, refund) = claim_amounts_at(deposit.lamports, deposit.limit_step, curve)?;
        deposit.claimed = true;
        pay_claim(
            curve,
            &ctx.accounts.curve_token_vault.to_account_info(),
            &ctx.accounts.buyer_token_account.to_account_info(),
            &ctx.accounts.buyer.to_account_info(),
            &ctx.accounts.token_program.to_account_info(),
            tokens,
            refund,
        )?;
        pay_cross_fees(
            &curve.to_account_info(),
            &ctx.accounts.fee_recipient.to_account_info(),
            &ctx.accounts.insurance_recipient.to_account_info(),
            cross_fees,
        )?;
        emit!(OpeningClaimed {
            mint: curve.mint,
            buyer: deposit.buyer,
            deposit_lamports: deposit.lamports,
            tokens,
            refund_lamports: refund,
            dev: false,
            slot,
        });
        Ok(())
    }

    /// The creator's dev buy from an opening batch, claimed like any deposit but into
    /// the dev lock vault, locked for `DEV_LOCK_SECONDS` from the claim. Permissionless.
    /// The deposit was held to 5% of supply at `create_token` and the batch price is never
    /// below that, so the share fits; the `min` only guards that bound.
    pub fn claim_open_dev(ctx: Context<ClaimOpenDev>) -> Result<()> {
        let clock = Clock::get()?;
        let curve = &mut ctx.accounts.curve;
        let cross_fees = cross_if_due(curve, &ctx.accounts.global, clock.slot)?;
        let dev = curve.dev_deposit_lamports;
        require!(dev > 0, LaunchError::NothingToClaim);
        let (tokens, refund) = claim_amounts(dev, curve)?;
        let tokens = tokens.min(MAX_DEV_BUY_TOKENS);
        curve.dev_deposit_lamports = 0;
        curve.dev_locked_tokens = tokens;
        curve.dev_unlock_ts = clock.unix_timestamp.checked_add(DEV_LOCK_SECONDS).ok_or(LaunchError::MathOverflow)?;
        pay_claim(
            curve,
            &ctx.accounts.curve_token_vault.to_account_info(),
            &ctx.accounts.dev_lock_vault.to_account_info(),
            &ctx.accounts.creator.to_account_info(),
            &ctx.accounts.token_program.to_account_info(),
            tokens,
            refund,
        )?;
        pay_cross_fees(
            &curve.to_account_info(),
            &ctx.accounts.fee_recipient.to_account_info(),
            &ctx.accounts.insurance_recipient.to_account_info(),
            cross_fees,
        )?;
        emit!(OpeningClaimed {
            mint: curve.mint,
            buyer: curve.creator,
            deposit_lamports: dev,
            tokens,
            refund_lamports: refund,
            dev: true,
            slot: clock.slot,
        });
        Ok(())
    }

    /// Pays the creator `creator_fees_owed` (the early 20%) at any time, plus
    /// `creator_fees_locked` once the curve has graduated.
    pub fn claim_creator_fees(ctx: Context<ClaimCreatorFees>) -> Result<()> {
        let curve = &mut ctx.accounts.curve;
        let mut amount = curve.creator_fees_owed;
        curve.creator_fees_owed = 0;
        if curve.complete {
            amount = amount.checked_add(curve.creator_fees_locked).ok_or(LaunchError::MathOverflow)?;
            curve.creator_fees_locked = 0;
        }
        require!(amount > 0, LaunchError::ZeroAmount);
        curve.to_account_info().sub_lamports(amount)?;
        ctx.accounts.creator.to_account_info().add_lamports(amount)?;
        Ok(())
    }

    /// Permissionless. Once the curve is `CREATOR_FEE_FORFEIT_SECONDS` old and
    /// has not graduated, moves the locked creator fees to the protocol's
    /// `fee_recipient` and zeroes them. The early share stays claimable.
    pub fn forfeit_creator_fees(ctx: Context<ForfeitCreatorFees>) -> Result<()> {
        let curve = &mut ctx.accounts.curve;
        let now = Clock::get()?.unix_timestamp;
        let forfeit_ts = curve
            .created_ts
            .checked_add(CREATOR_FEE_FORFEIT_SECONDS)
            .ok_or(LaunchError::MathOverflow)?;
        require!(!curve.complete && now >= forfeit_ts, LaunchError::NotForfeitable);
        let amount = curve.creator_fees_locked;
        require!(amount > 0, LaunchError::ZeroAmount);
        curve.creator_fees_locked = 0;
        curve.to_account_info().sub_lamports(amount)?;
        ctx.accounts.fee_recipient.to_account_info().add_lamports(amount)?;
        emit!(CreatorFeesForfeited { mint: curve.mint, amount });
        Ok(())
    }

    /// Permissionless migration helper: grows a `Curve` created before
    /// `creator_fees_locked`, the opening-window fields or the limit-price steps existed to the current
    /// size (the payer funds the extra rent). New bytes are zero, so the new
    /// fields read 0: `opening_status = OPENING_NONE` and `window_end_slot = 0`,
    /// meaning no window, so an old curve keeps trading exactly as before. No-op
    /// if the account is already large enough.
    pub fn resize_curve(ctx: Context<ResizeCurve>) -> Result<()> {
        let info = ctx.accounts.curve.to_account_info();
        require_keys_eq!(*info.owner, crate::ID, anchor_lang::error::ErrorCode::AccountOwnedByWrongProgram);
        let mint = {
            let data = info.try_borrow_data()?;
            require!(data.len() >= 8 + 32, anchor_lang::error::ErrorCode::AccountDiscriminatorNotFound);
            require!(data[..8] == *Curve::DISCRIMINATOR, anchor_lang::error::ErrorCode::AccountDiscriminatorMismatch);
            Pubkey::new_from_array(data[8..40].try_into().unwrap())
        };
        let (expected, _) = Pubkey::find_program_address(&[SEED_CURVE, mint.as_ref()], &crate::ID);
        require_keys_eq!(expected, info.key(), anchor_lang::error::ErrorCode::ConstraintSeeds);
        let new_len = 8 + Curve::INIT_SPACE;
        if info.data_len() >= new_len {
            return Ok(());
        }
        // Rent for the extra bytes only: the account also holds real SOL / fee balances,
        // so comparing the new minimum with its total lamports would charge nothing.
        let rent = Rent::get()?;
        let needed = rent.minimum_balance(new_len).saturating_sub(rent.minimum_balance(info.data_len()));
        if needed > 0 {
            system_program::transfer(
                CpiContext::new(
                    ctx.accounts.system_program.to_account_info(),
                    system_program::Transfer { from: ctx.accounts.payer.to_account_info(), to: info.clone() },
                ),
                needed,
            )?;
        }
        info.resize(new_len)?;
        Ok(())
    }

    pub fn release_dev_lock(ctx: Context<ReleaseDevLock>) -> Result<()> {
        let curve = &mut ctx.accounts.curve;
        let now = Clock::get()?.unix_timestamp;
        require!(now >= curve.dev_unlock_ts, LaunchError::StillLocked);
        let amount = curve.dev_locked_tokens;
        require!(amount > 0, LaunchError::ZeroAmount);
        curve.dev_locked_tokens = 0;
        let mint_key = curve.mint;
        let seeds: &[&[&[u8]]] = &[&[SEED_CURVE, mint_key.as_ref(), &[curve.bump]]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.dev_lock_vault.to_account_info(),
                    to: ctx.accounts.creator_token_account.to_account_info(),
                    authority: curve.to_account_info(),
                },
                seeds,
            ),
            amount,
        )?;
        Ok(())
    }

    /// Permissionless graduation. Once the curve has sold out, creates a
    /// Raydium CPMM pool (token / wSOL) seeded with the raised SOL (minus the
    /// graduation fee and Raydium's costs) and the 200M reserve tokens, then
    /// burns every LP token so the liquidity can never be pulled.
    ///
    /// A system-owned PDA (`pool_creator`) acts as Raydium's `creator`, because
    /// Raydium pays rent and its fee from the creator with system transfers.
    pub fn migrate(ctx: Context<Migrate>) -> Result<()> {
        let curve = load_curve(&ctx.accounts.curve)?;
        require!(curve.mint == ctx.accounts.mint.key(), LaunchError::MigrationFailed);
        // A pool would be a way round the sell pause, so a curve that sells out during it waits.
        require!(curve.complete && !curve.migrated && !curve.sells_paused, LaunchError::NotReadyToMigrate);
        let mint = curve.mint;
        check_reserve(&ctx.accounts.amm_config)?;
        let (fee, pool_sol) = graduation_split(ctx.accounts.global.graduation_fee_lamports, curve.real_sol)?;
        // Open the pool at the curve's final price: pool_sol / tokens equal to
        // virtual_sol / virtual_tokens. Reserve tokens it doesn't need are burned,
        // so fees never show up as a price gap at graduation.
        let tokens_to_pool = ((pool_sol as u128) * (curve.virtual_tokens as u128) / (curve.virtual_sol as u128))
            .min(MIGRATION_SUPPLY as u128) as u64;
        require!(tokens_to_pool > 0, LaunchError::NotEnoughToMigrate);
        mark_curve_migrated(&ctx.accounts.curve)?;

        // Each step runs in its own function: SBF gives every call frame 4 KB of
        // stack, and one handler doing all of this overflowed it on chain.
        let creator_seeds: &[&[&[u8]]] = &[&[SEED_POOL_CREATOR, mint.as_ref(), &[ctx.bumps.pool_creator]]];
        let curve_bump = ctx.bumps.curve;
        migrate_sol(&ctx.accounts, fee, pool_sol, creator_seeds)?;
        migrate_tokens(&ctx.accounts, tokens_to_pool, &[&[SEED_CURVE, mint.as_ref(), &[curve_bump]]])?;
        let wsol = anchor_spl::token::spl_token::native_mint::ID;
        let (amount_0, amount_1) = if mint < wsol { (tokens_to_pool, pool_sol) } else { (pool_sol, tokens_to_pool) };
        create_raydium_pool(&ctx.accounts, mint < wsol, amount_0, amount_1, creator_seeds, ctx.bumps.pool_state)?;
        let lp_amount = burn_lp_and_sweep(&ctx.accounts, creator_seeds)?;

        emit!(Migrated { mint, sol_to_pool: pool_sol, tokens_to_pool, pool: ctx.accounts.pool_state.key(), lp_burned: lp_amount });
        Ok(())
    }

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
        require_keys_eq!(ctx.accounts.pending.new_authority, ctx.accounts.new_authority.key(), LaunchError::NotPendingAuthority);
        ctx.accounts.global.authority = ctx.accounts.new_authority.key();
        emit!(AuthorityAccepted { authority: ctx.accounts.new_authority.key() });
        Ok(())
    }

    /// Admin: launch and graduation fee, within the hard caps (`MAX_LAUNCH_FEE_LAMPORTS`,
    /// `max_graduation_fee`). The recipients, the trade fee rates and `migration_authority`
    /// are fixed at `initialize_global` (README, Fees).
    pub fn set_fees(ctx: Context<AdminOnly>, launch_fee_lamports: u64, graduation_fee_lamports: u64) -> Result<()> {
        check_fee_caps(launch_fee_lamports, graduation_fee_lamports)?;
        let g = &mut ctx.accounts.global;
        g.launch_fee_lamports = launch_fee_lamports;
        g.graduation_fee_lamports = graduation_fee_lamports;
        Ok(())
    }

    pub fn set_paused(ctx: Context<AdminOnly>, paused: bool) -> Result<()> {
        ctx.accounts.global.paused = paused;
        Ok(())
    }
}


/// Books a deposit into the opening batch at a limit step (see `deposit_open` and
/// `deposit_open_limit`). The deposit account is created by the accounts struct; a
/// fresh one (buyer unset) takes the step, an existing one must already have it.
fn book_deposit(ctx: Context<DepositOpen>, lamports: u64, limit_step: u8) -> Result<()> {
    require!(!ctx.accounts.global.paused, LaunchError::Paused);
    require!(lamports >= MIN_OPENING_DEPOSIT_LAMPORTS, LaunchError::OpeningDepositTooSmall);
    // F-L2: only the dev buy (bounded and locked) is the creator's way into the batch.
    require!(ctx.accounts.buyer.key() != ctx.accounts.curve.creator, LaunchError::CreatorCannotDeposit);
    let slot = Clock::get()?.slot;
    {
        let curve = &ctx.accounts.curve;
        require!(curve.opening_status == OPENING_WINDOW && slot < curve.window_end_slot, LaunchError::OpeningWindowClosed);
    }
    system_program::transfer(
        CpiContext::new(
            ctx.accounts.system_program.to_account_info(),
            system_program::Transfer {
                from: ctx.accounts.buyer.to_account_info(),
                to: ctx.accounts.curve.to_account_info(),
            },
        ),
        lamports,
    )?;
    let buyer = ctx.accounts.buyer.key();
    let curve = &mut ctx.accounts.curve;
    let deposit = &mut ctx.accounts.deposit;
    if deposit.buyer == Pubkey::default() {
        deposit.mint = curve.mint;
        deposit.buyer = buyer;
        deposit.bump = ctx.bumps.deposit;
        deposit.limit_step = limit_step;
        curve.batch_depositors = curve.batch_depositors.checked_add(1).ok_or(LaunchError::MathOverflow)?;
    }
    require!(deposit.limit_step == limit_step, LaunchError::OpeningLimitChanged);
    deposit.lamports = deposit.lamports.checked_add(lamports).ok_or(LaunchError::MathOverflow)?;
    curve.batch_gross_lamports = curve.batch_gross_lamports.checked_add(lamports).ok_or(LaunchError::MathOverflow)?;
    let step = &mut curve.batch_step_lamports[limit_step as usize];
    *step = step.checked_add(lamports).ok_or(LaunchError::MathOverflow)?;
    emit!(OpeningDeposited {
        mint: curve.mint,
        buyer,
        lamports,
        deposit_lamports: deposit.lamports,
        batch_gross_lamports: curve.batch_gross_lamports,
        dev: false,
        slot,
        limit_step,
    });
    Ok(())
}

// ---------------------------------------------------------------------------
// Fee handling
// ---------------------------------------------------------------------------

pub struct BuyFees {
    pub gross_in: u64,
    pub net_in: u64,
    pub protocol: u64,
    pub creator: u64,
    pub insurance: u64,
}

fn mul_bps(amount: u64, bps: u16) -> Result<u64> {
    Ok(((amount as u128) * (bps as u128) / BPS as u128) as u64)
}

/// The cross: quote the batch, book it on the curve and emit `OpeningCrossed`.
/// Returns the protocol and insurance fees, which the caller pays out of the
/// deposits held by the curve account with `pay_cross_fees` after its own CPIs
/// (moving lamports before a CPI that doesn't carry the recipients unbalances it).
/// The creator fee stays booked on the curve like a buy's; the unspent part of the
/// deposits stays on the curve for the claims.
#[inline(never)]
fn run_cross<'info>(
    curve: &mut Account<'info, Curve>,
    global: &Global,
    slot: u64,
) -> Result<(u64, u64)> {
    let (tokens_out, fees) = curve.quote_cross(global)?;
    curve.apply_cross(tokens_out, &fees, slot)?;
    let (marginal_step, marginal_filled_lamports) = curve.cross_marginal();
    emit!(OpeningCrossed {
        mint: curve.mint,
        batch_gross_lamports: curve.batch_gross_lamports,
        spent_lamports: fees.gross_in,
        tokens_out,
        depositors: curve.batch_depositors,
        protocol_fee: fees.protocol,
        creator_fee: fees.creator,
        insurance_fee: fees.insurance,
        price_q64: curve.last_price_q64,
        slot,
        marginal_step,
        marginal_filled_lamports,
    });
    Ok((fees.protocol, fees.insurance))
}

/// Pays the cross's protocol and insurance fees from the curve account. Call it after
/// the instruction's last CPI.
fn pay_cross_fees<'info>(
    curve: &AccountInfo<'info>,
    fee_recipient: &AccountInfo<'info>,
    insurance_recipient: &AccountInfo<'info>,
    (protocol, insurance): (u64, u64),
) -> Result<()> {
    let paid_out = protocol.checked_add(insurance).ok_or(LaunchError::MathOverflow)?;
    if paid_out == 0 {
        return Ok(());
    }
    curve.sub_lamports(paid_out)?;
    fee_recipient.add_lamports(protocol)?;
    insurance_recipient.add_lamports(insurance)?;
    Ok(())
}

/// Crosses inside a claim when the window is over and nobody crossed yet; refuses a
/// claim during the window.
/// Returns the cross's fees for `pay_cross_fees` (zero when the batch had already crossed).
fn cross_if_due<'info>(curve: &mut Account<'info, Curve>, global: &Global, slot: u64) -> Result<(u64, u64)> {
    let mut fees = (0, 0);
    if curve.opening_status == OPENING_WINDOW {
        require!(slot >= curve.window_end_slot, LaunchError::OpeningWindowOpen);
        // A pause stops every cross; claims of a batch that already crossed go on.
        require!(!global.paused, LaunchError::Paused);
        fees = run_cross(curve, global, slot)?;
    }
    require!(curve.opening_status == OPENING_CROSSED, LaunchError::NoOpeningWindow);
    Ok(fees)
}

/// One no-limit deposit's share of a crossed batch (the dev buy, `deposit_open`):
/// `claim_amounts_at` at `OPENING_NO_LIMIT_STEP`.
pub fn claim_amounts(deposit: u64, curve: &Curve) -> Result<(u64, u64)> {
    claim_amounts_at(deposit, OPENING_NO_LIMIT_STEP, curve)
}

/// One deposit's share of a crossed batch at its limit step: (tokens, refund lamports),
/// both floored. The cross filled the steps from the top down (see `Curve::quote_cross`):
/// steps above the marginal one in full, the marginal one pro rata, the ones below not
/// at all. Every filled lamport pays the same average price, so tokens are pro rata to
/// the SOL spent. When every deposit is at one step this is the plain pro-rata split:
/// deposit x tokens bought / batch, and deposit x unspent / batch back.
pub fn claim_amounts_at(deposit: u64, limit_step: u8, curve: &Curve) -> Result<(u64, u64)> {
    require!((limit_step as usize) < OPENING_LIMIT_STEPS, LaunchError::BadOpeningLimit);
    let step_total = curve.step_total(limit_step as usize);
    require!(step_total > 0 && deposit <= step_total, LaunchError::MathOverflow);
    let spent = curve.batch_spent_lamports as u128;
    let out = curve.batch_tokens_out as u128;
    let d = deposit as u128;
    let (marginal, filled) = curve.cross_marginal();
    let (tokens, refund) = if spent == 0 {
        (0, d)
    } else if limit_step > marginal {
        (d * out / spent, 0)
    } else if limit_step == marginal {
        let t = step_total as u128;
        let filled = filled as u128;
        // The marginal step's share of the tokens first, so no product passes u128.
        let step_tokens = filled * out / spent;
        (d * step_tokens / t, d * (t - filled) / t)
    } else {
        (0, d)
    };
    Ok((tokens as u64, refund as u64))
}

/// Tokens from the curve vault to `to`, signed by the curve; SOL from the curve to `refund_to`.
#[inline(never)]
fn pay_claim<'info>(
    curve: &Account<'info, Curve>,
    vault: &AccountInfo<'info>,
    to: &AccountInfo<'info>,
    refund_to: &AccountInfo<'info>,
    token_program: &AccountInfo<'info>,
    tokens: u64,
    refund: u64,
) -> Result<()> {
    if tokens > 0 {
        let mint = curve.mint;
        let seeds: &[&[&[u8]]] = &[&[SEED_CURVE, mint.as_ref(), &[curve.bump]]];
        token::transfer(
            CpiContext::new_with_signer(
                token_program.clone(),
                Transfer { from: vault.clone(), to: to.clone(), authority: curve.to_account_info() },
                seeds,
            ),
            tokens,
        )?;
    }
    if refund > 0 {
        curve.to_account_info().sub_lamports(refund)?;
        refund_to.add_lamports(refund)?;
    }
    Ok(())
}

fn pay_buy<'info>(
    payer: &AccountInfo<'info>,
    curve: &AccountInfo<'info>,
    fee_recipient: &AccountInfo<'info>,
    insurance_recipient: &AccountInfo<'info>,
    system: &AccountInfo<'info>,
    _gross: u64,
    fees: &BuyFees,
) -> Result<()> {
    let send = |to: &AccountInfo<'info>, amount: u64| -> Result<()> {
        if amount == 0 {
            return Ok(());
        }
        system_program::transfer(
            CpiContext::new(system.clone(), system_program::Transfer { from: payer.clone(), to: to.clone() }),
            amount,
        )
    };
    // Net SOL and the creator's share stay in the curve account.
    send(curve, fees.net_in + fees.creator)?;
    send(fee_recipient, fees.protocol)?;
    send(insurance_recipient, fees.insurance)?;
    Ok(())
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

#[account]
#[derive(InitSpace)]
pub struct Global {
    pub authority: Pubkey,
    pub fee_recipient: Pubkey,
    pub insurance_recipient: Pubkey,
    /// UNUSED: stored at init but checked nowhere (`migrate` is permissionless). Kept
    /// because removing it would change the account layout; it grants no power.
    pub migration_authority: Pubkey,
    pub launch_fee_lamports: u64,
    pub graduation_fee_lamports: u64,
    pub protocol_fee_bps: u16,
    pub creator_fee_bps: u16,
    pub insurance_fee_bps: u16,
    pub paused: bool,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, InitSpace)]
pub struct Observation {
    pub slot: u64,
    pub cumulative: u128,
}

#[account]
#[derive(InitSpace)]
pub struct Curve {
    pub mint: Pubkey,
    pub creator: Pubkey,
    #[max_len(32)]
    pub name: String,
    #[max_len(10)]
    pub symbol: String,
    #[max_len(200)]
    pub uri: String,
    pub virtual_sol: u64,
    pub virtual_tokens: u64,
    pub real_sol: u64,
    pub real_tokens: u64,
    pub creator_fees_owed: u64,
    pub dev_locked_tokens: u64,
    pub dev_unlock_ts: i64,
    pub complete: bool,
    pub migrated: bool,
    pub created_slot: u64,
    pub created_ts: i64,
    /// TWAP accumulator: sum of price_q64 * slots, wrapping.
    pub price_cumulative: u128,
    pub last_price_q64: u128,
    pub last_slot: u64,
    pub observations: [Observation; OBSERVATIONS],
    pub obs_index: u8,
    pub obs_count: u8,
    pub bump: u8,
    /// The 80% of creator fees held until graduation. APPENDED after `bump`:
    /// curves created before this field existed need `resize_curve`.
    pub creator_fees_locked: u64,
    // ---- Opening window. APPENDED after `creator_fees_locked`: older curves
    // ---- need `resize_curve`, after which every field below reads 0 (no window).
    /// First slot after the window; 0 when the curve has no window.
    pub window_end_slot: u64,
    /// Most tokens the cross may buy (`cap_bps` of `CURVE_SUPPLY`).
    pub batch_cap_tokens: u64,
    /// SOL deposited into the batch, the dev deposit included. Held in the
    /// curve account, not in `real_sol`.
    pub batch_gross_lamports: u64,
    /// Deposit records in the batch (each `OpeningDeposit`, plus the dev deposit).
    pub batch_depositors: u64,
    /// Tokens the cross bought (set by the cross, PR 4).
    pub batch_tokens_out: u64,
    /// Gross SOL the cross spent, fees included (set by the cross, PR 4).
    pub batch_spent_lamports: u64,
    /// Slot the curve opened for trading: the cross slot, or the creation slot
    /// for a launch without a window. 0 on curves created before this field.
    pub opened_slot: u64,
    /// The creator's dev buy, booked as a deposit when the launch has a window.
    pub dev_deposit_lamports: u64,
    /// `OPENING_NONE`, `OPENING_WINDOW` or `OPENING_CROSSED`.
    pub opening_status: u8,
    // ---- Limit prices (PR 12). APPENDED after `opening_status`: older curves need
    // ---- `resize_curve` again; zeros mean every deposit has no limit.
    /// Deposited SOL per limit step (index = step, `OPENING_NO_LIMIT_STEP` at the top).
    pub batch_step_lamports: [u64; 32],
}

/// One buyer's deposit in a launch's opening batch.
#[account]
#[derive(InitSpace)]
pub struct OpeningDeposit {
    pub mint: Pubkey,
    pub buyer: Pubkey,
    /// Total SOL deposited.
    pub lamports: u64,
    /// Set once the pro-rata tokens and refund are paid (PR 5).
    pub claimed: bool,
    pub bump: u8,
    /// Limit step (PR 12): the highest batch average price this deposit pays is
    /// `opening_limit_bps(limit_step)` of the launch price. `OPENING_NO_LIMIT_STEP`
    /// for a deposit made with `deposit_open`.
    pub limit_step: u8,
}

/// Splits a creator fee into (early, locked). `early` is floored, so rounding
/// goes to the locked side and early + locked == fee exactly.
pub fn split_creator_fee(fee: u64) -> (u64, u64) {
    let early = ((fee as u128) * (CREATOR_FEE_EARLY_BPS as u128) / (BPS as u128)) as u64;
    (early, fee - early)
}

impl Curve {
    /// Books a creator fee that stays in the curve's lamports: the early share
    /// to `creator_fees_owed`, the rest to `creator_fees_locked`.
    pub fn add_creator_fee(&mut self, fee: u64) -> Result<()> {
        let (early, locked) = split_creator_fee(fee);
        self.creator_fees_owed = self.creator_fees_owed.checked_add(early).ok_or(LaunchError::MathOverflow)?;
        self.creator_fees_locked = self.creator_fees_locked.checked_add(locked).ok_or(LaunchError::MathOverflow)?;
        Ok(())
    }

    /// Spot price in lamports per base unit, Q64.64.
    pub fn spot_price_q64(&self) -> u128 {
        ((self.virtual_sol as u128) << 64) / (self.virtual_tokens as u128)
    }

    pub fn k(&self) -> u128 {
        (self.virtual_sol as u128) * (self.virtual_tokens as u128)
    }

    pub fn quote_buy(&self, sol_in: u64, g: &Global) -> Result<(u64, BuyFees)> {
        require!(sol_in > 0, LaunchError::ZeroAmount);
        let total_bps = (g.protocol_fee_bps + g.creator_fee_bps + g.insurance_fee_bps) as u64;
        let mut gross = sol_in;
        let mut net = gross - gross * total_bps / BPS;
        let k = self.k();
        let x = self.virtual_sol as u128;
        let y = self.virtual_tokens as u128;
        let new_y = ceil_div(k, x + net as u128);
        let mut out = (y - new_y) as u64;

        // Last buy: cap at the remaining curve supply and charge only what's needed.
        if out > self.real_tokens {
            out = self.real_tokens;
            let target_y = y - out as u128;
            let needed_net = (ceil_div(k, target_y) - x) as u64;
            net = needed_net;
            gross = ceil_div((needed_net as u128) * BPS as u128, (BPS - total_bps) as u128) as u64;
            // Rounding up can land 1 lamport above what the buyer offered; `needed_net` is at
            // most the net of `sol_in`, so charging `sol_in` still covers it (the rest is fee).
            gross = gross.min(sol_in);
        }
        let protocol = mul_bps(gross, g.protocol_fee_bps)?;
        let creator = mul_bps(gross, g.creator_fee_bps)?;
        let insurance = gross - net - protocol - creator;
        Ok((out, BuyFees { gross_in: gross, net_in: net, protocol, creator, insurance }))
    }

    pub fn quote_sell_gross(&self, tokens_in: u64) -> Result<u64> {
        let k = self.k();
        let new_x = ceil_div(k, self.virtual_tokens as u128 + tokens_in as u128);
        Ok((self.virtual_sol as u128 - new_x) as u64)
    }

    pub fn apply_buy(&mut self, net_in: u64, tokens_out: u64, creator_fee: u64, slot: u64) -> Result<()> {
        self.accumulate(slot);
        self.virtual_sol = self.virtual_sol.checked_add(net_in).ok_or(LaunchError::MathOverflow)?;
        self.virtual_tokens = self.virtual_tokens.checked_sub(tokens_out).ok_or(LaunchError::MathOverflow)?;
        self.real_sol = self.real_sol.checked_add(net_in).ok_or(LaunchError::MathOverflow)?;
        self.real_tokens = self.real_tokens.checked_sub(tokens_out).ok_or(LaunchError::MathOverflow)?;
        self.add_creator_fee(creator_fee)?;
        self.last_price_q64 = self.spot_price_q64();
        self.record_observation(slot);
        Ok(())
    }

    /// SOL booked at a limit step. Deposits the steps don't account for (a curve
    /// resized in the middle of a window by the PR 11 program) count as no-limit.
    pub fn step_total(&self, step: usize) -> u64 {
        let t = self.batch_step_lamports[step];
        if step == OPENING_NO_LIMIT_STEP as usize {
            let booked: u64 = self.batch_step_lamports.iter().fold(0u64, |a, &b| a.saturating_add(b));
            t.saturating_add(self.batch_gross_lamports.saturating_sub(booked))
        } else {
            t
        }
    }

    /// Most gross SOL the batch may spend so that its average curve price (before
    /// fees) stays at or under `step`'s limit. On x * y = k the average price of a buy
    /// of net SOL n from the launch reserves is (x + n) / y, so the limit L (a multiple
    /// of the launch price x / y) allows n <= x * (L - 1): no root, no search. The gross
    /// is the largest whose net after fees is at most that.
    pub fn limit_gross(&self, step: usize, g: &Global) -> u64 {
        let total_bps = (g.protocol_fee_bps + g.creator_fee_bps + g.insurance_fee_bps) as u128;
        let net = (self.virtual_sol as u128) * ((opening_limit_bps(step as u8) - BPS) as u128) / BPS as u128;
        (net * BPS as u128 / (BPS as u128 - total_bps)).min(u64::MAX as u128) as u64
    }

    /// What the opening cross spends at most, before the cap: walk the limit steps
    /// from the top, adding each step's deposits, and stop at the first step whose
    /// limit the deposits above it already pass (that step and every one below it get
    /// nothing). The last step added is the marginal one: the budget is its limit or
    /// the total so far, whichever is lower. Empty steps impose nothing. O(32).
    pub fn cross_budget(&self, g: &Global) -> u64 {
        let mut above: u64 = 0;
        let mut budget: u64 = 0;
        for step in (0..OPENING_LIMIT_STEPS).rev() {
            let t = self.step_total(step);
            if t == 0 {
                continue;
            }
            let limit = self.limit_gross(step, g);
            if above > limit {
                break;
            }
            let with = above.saturating_add(t);
            budget = with.min(limit);
            above = with;
        }
        budget
    }

    /// The marginal step of a crossed batch and the SOL filled from it, read from what
    /// the cross spent: the steps fill from the top, so the marginal step is the
    /// highest one whose total, with everything above, reaches the spend. (The top
    /// step and 0 for an empty spend.)
    pub fn cross_marginal(&self) -> (u8, u64) {
        let spent = self.batch_spent_lamports;
        let mut above: u64 = 0;
        for step in (0..OPENING_LIMIT_STEPS).rev() {
            let t = self.step_total(step);
            if t == 0 {
                continue;
            }
            if above.saturating_add(t) >= spent {
                return (step as u8, spent.saturating_sub(above));
            }
            above = above.saturating_add(t);
        }
        (OPENING_NO_LIMIT_STEP, 0)
    }

    /// What the opening cross buys: the deposits the limit prices let in
    /// (`cross_budget`) through `quote_buy`, or exactly `batch_cap_tokens` when that
    /// would buy more, charging only the gross that needs (the rest of the deposits is
    /// refunded at claim). With no limits in play (every deposit at the top step) this
    /// is the whole batch. An empty batch buys nothing.
    pub fn quote_cross(&self, g: &Global) -> Result<(u64, BuyFees)> {
        if self.batch_gross_lamports == 0 {
            return Ok((0, BuyFees { gross_in: 0, net_in: 0, protocol: 0, creator: 0, insurance: 0 }));
        }
        let gross_in = self.cross_budget(g);
        if gross_in == 0 {
            return Ok((0, BuyFees { gross_in: 0, net_in: 0, protocol: 0, creator: 0, insurance: 0 }));
        }
        let (out, fees) = self.quote_buy(gross_in, g)?;
        let cap = self.batch_cap_tokens;
        if out <= cap {
            return Ok((out, fees));
        }
        // The net SOL that moves the curve down by exactly `cap` tokens, and the gross
        // that pays it after fees. It never exceeds the batch (the whole batch buys more
        // than the cap); rounding up can land 1 lamport above, as in `quote_buy`'s last buy.
        let total_bps = (g.protocol_fee_bps + g.creator_fee_bps + g.insurance_fee_bps) as u64;
        let k = self.k();
        let x = self.virtual_sol as u128;
        let y = self.virtual_tokens as u128;
        let net = (ceil_div(k, y - cap as u128) - x) as u64;
        let gross = (ceil_div((net as u128) * BPS as u128, (BPS - total_bps) as u128) as u64).min(gross_in);
        let protocol = mul_bps(gross, g.protocol_fee_bps)?;
        let creator = mul_bps(gross, g.creator_fee_bps)?;
        let insurance = gross
            .checked_sub(net)
            .and_then(|f| f.checked_sub(protocol))
            .and_then(|f| f.checked_sub(creator))
            .ok_or(LaunchError::MathOverflow)?;
        Ok((cap, BuyFees { gross_in: gross, net_in: net, protocol, creator, insurance }))
    }

    /// Books the cross on the curve as one buy, stores the batch totals, opens trading
    /// and restarts the price history at the post-cross spot, so the TWAP never averages
    /// in a launch price nobody could trade at.
    pub fn apply_cross(&mut self, tokens_out: u64, fees: &BuyFees, slot: u64) -> Result<()> {
        if tokens_out > 0 {
            self.apply_buy(fees.net_in, tokens_out, fees.creator, slot)?;
        } else {
            self.accumulate(slot);
        }
        self.batch_tokens_out = tokens_out;
        self.batch_spent_lamports = fees.gross_in;
        self.opening_status = OPENING_CROSSED;
        self.opened_slot = slot;
        self.last_price_q64 = self.spot_price_q64();
        self.last_slot = slot;
        self.obs_index = 0;
        self.observations[0] = Observation { slot, cumulative: self.price_cumulative };
        self.obs_count = 1;
        Ok(())
    }

    /// Spot price right after the opening cross, Q64.64: the price the batch
    /// discovered, kept apart from `last_price_q64`, which later trades move. Nothing
    /// trades on a curve before its cross, so the curve then still sat at its launch
    /// reserves; the cross moved it down by `batch_tokens_out` along x * y = k. The
    /// launch price when nothing was bought (no window, or an empty one).
    pub fn cross_price_q64(&self) -> u128 {
        if self.opening_status != OPENING_CROSSED || self.batch_tokens_out == 0 {
            return initial_price_q64();
        }
        let y = (INITIAL_VIRTUAL_TOKENS - self.batch_tokens_out) as u128;
        let x = ceil_div((INITIAL_VIRTUAL_SOL as u128) * (INITIAL_VIRTUAL_TOKENS as u128), y);
        (x << 64) / y
    }

    /// Whether the curve takes no sells at `slot`: a launch with a window, from its creation
    /// until `SELL_PAUSE_SLOTS` after its cross. Never a curve without a window, which
    /// includes every curve from before the opening batch.
    pub fn sells_paused(&self, slot: u64) -> bool {
        match self.opening_status {
            OPENING_NONE => false,
            OPENING_WINDOW => true,
            _ => slot < self.opened_slot.saturating_add(SELL_PAUSE_SLOTS),
        }
    }

    /// Slot the curve opened for trading: its cross, or its creation for a curve
    /// without a window (resized curves from before the window read `opened_slot` 0).
    pub fn trading_opened_slot(&self) -> u64 {
        if self.opening_status == OPENING_NONE {
            self.created_slot
        } else {
            self.opened_slot
        }
    }

    /// Rolls the accumulator forward to `slot` at the last price.
    pub fn accumulate(&mut self, slot: u64) {
        let dt = slot.saturating_sub(self.last_slot) as u128;
        self.price_cumulative = self.price_cumulative.wrapping_add(self.last_price_q64.wrapping_mul(dt));
        self.last_slot = slot;
    }

    fn record_observation(&mut self, slot: u64) {
        let newest = self.observations[self.obs_index as usize];
        if slot < newest.slot + OBSERVATION_SPACING {
            return;
        }
        self.obs_index = ((self.obs_index as usize + 1) % OBSERVATIONS) as u8;
        self.observations[self.obs_index as usize] = Observation { slot, cumulative: self.price_cumulative };
        self.obs_count = (self.obs_count as usize + 1).min(OBSERVATIONS) as u8;
    }

    /// Cumulative price as of `slot`, without mutating state.
    pub fn cumulative_at(&self, slot: u64) -> u128 {
        let dt = slot.saturating_sub(self.last_slot) as u128;
        self.price_cumulative.wrapping_add(self.last_price_q64.wrapping_mul(dt))
    }

    /// Time-weighted average price over roughly `window` slots ending at `now`.
    /// Uses the newest observation at least `window` old; a younger curve
    /// averages over its whole life. Returns spot if no time has passed.
    pub fn twap_q64(&self, now: u64, window: u64) -> u128 {
        let cutoff = now.saturating_sub(window);
        let mut best: Option<Observation> = None;
        let mut oldest: Option<Observation> = None;
        for i in 0..self.obs_count as usize {
            let o = self.observations[i];
            if o.slot <= cutoff && best.map_or(true, |b| o.slot > b.slot) {
                best = Some(o);
            }
            if oldest.map_or(true, |b| o.slot < b.slot) {
                oldest = Some(o);
            }
        }
        let start = match best.or(oldest) {
            Some(o) => o,
            None => return self.last_price_q64,
        };
        if now <= start.slot {
            return self.last_price_q64;
        }
        self.cumulative_at(now).wrapping_sub(start.cumulative) / ((now - start.slot) as u128)
    }

    /// Virtual SOL reserve, used by the perps program to size Tier 0 OI caps.
    pub fn virtual_sol_lamports(&self) -> u64 {
        self.virtual_sol
    }
}

fn ceil_div(a: u128, b: u128) -> u128 {
    (a + b - 1) / b
}

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct GlobalParams {
    pub fee_recipient: Pubkey,
    pub insurance_recipient: Pubkey,
    /// UNUSED: stored at init but checked nowhere (`migrate` is permissionless). Kept
    /// because removing it would change the account layout; it grants no power.
    pub migration_authority: Pubkey,
    pub launch_fee_lamports: u64,
    pub graduation_fee_lamports: u64,
    pub protocol_fee_bps: u16,
    pub creator_fee_bps: u16,
    pub insurance_fee_bps: u16,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct CreateTokenArgs {
    pub name: String,
    pub symbol: String,
    pub uri: String,
    pub dev_buy_lamports: u64,
    /// Opening window length in slots: one of `OPENING_WINDOW_CHOICES`, or 0 for
    /// no window (temporary, see `check_opening_args`).
    pub window_slots: u64,
    /// Batch cap in bps of `CURVE_SUPPLY`, within the bounds; 0 with no window.
    pub cap_bps: u16,
}

#[derive(Accounts)]
pub struct InitializeGlobal<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(init, payer = authority, space = 8 + Global::INIT_SPACE, seeds = [SEED_GLOBAL], bump)]
    pub global: Account<'info, Global>,
    /// This program's ProgramData account, which the upgradeable loader keeps at
    /// the PDA of the program id and which names the upgrade authority. Only that
    /// authority may initialize: whoever calls first sets the fee recipients and
    /// becomes admin.
    #[account(
        seeds = [crate::ID.as_ref()], bump, seeds::program = anchor_lang::solana_program::bpf_loader_upgradeable::ID,
        constraint = program_data.upgrade_authority_address == Some(authority.key()) @ LaunchError::NotUpgradeAuthority
    )]
    pub program_data: Account<'info, ProgramData>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CreateToken<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(seeds = [SEED_GLOBAL], bump = global.bump)]
    pub global: Box<Account<'info, Global>>,
    #[account(init, payer = creator, mint::decimals = DECIMALS, mint::authority = curve)]
    pub mint: Box<Account<'info, Mint>>,
    #[account(init, payer = creator, space = 8 + Curve::INIT_SPACE, seeds = [SEED_CURVE, mint.key().as_ref()], bump)]
    pub curve: Box<Account<'info, Curve>>,
    #[account(init, payer = creator, associated_token::mint = mint, associated_token::authority = curve)]
    pub curve_token_vault: Box<Account<'info, TokenAccount>>,
    #[account(
        init, payer = creator,
        seeds = [SEED_DEV_LOCK, mint.key().as_ref()], bump,
        token::mint = mint, token::authority = curve
    )]
    pub dev_lock_vault: Box<Account<'info, TokenAccount>>,
    /// CHECK: checked against global.
    #[account(mut, address = global.fee_recipient)]
    pub fee_recipient: UncheckedAccount<'info>,
    /// CHECK: checked against global.
    #[account(mut, address = global.insurance_recipient)]
    pub insurance_recipient: UncheckedAccount<'info>,
    /// CHECK: the token's Metaplex metadata PDA, created by the CPI.
    #[account(mut, seeds = [metaplex::SEED, metaplex::PROGRAM.as_ref(), mint.key().as_ref()], bump, seeds::program = metaplex::PROGRAM)]
    pub metadata: UncheckedAccount<'info>,
    /// CHECK: Metaplex Token Metadata program.
    #[account(address = metaplex::PROGRAM)]
    pub token_metadata_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Trade<'info> {
    #[account(mut)]
    pub trader: Signer<'info>,
    #[account(seeds = [SEED_GLOBAL], bump = global.bump)]
    pub global: Box<Account<'info, Global>>,
    pub mint: Box<Account<'info, Mint>>,
    #[account(mut, seeds = [SEED_CURVE, mint.key().as_ref()], bump = curve.bump, has_one = mint)]
    pub curve: Box<Account<'info, Curve>>,
    #[account(mut, associated_token::mint = mint, associated_token::authority = curve)]
    pub curve_token_vault: Box<Account<'info, TokenAccount>>,
    #[account(init_if_needed, payer = trader, associated_token::mint = mint, associated_token::authority = trader)]
    pub trader_token_account: Box<Account<'info, TokenAccount>>,
    /// CHECK: checked against global.
    #[account(mut, address = global.fee_recipient)]
    pub fee_recipient: UncheckedAccount<'info>,
    /// CHECK: checked against global.
    #[account(mut, address = global.insurance_recipient)]
    pub insurance_recipient: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct DepositOpen<'info> {
    #[account(mut)]
    pub buyer: Signer<'info>,
    #[account(seeds = [SEED_GLOBAL], bump = global.bump)]
    pub global: Box<Account<'info, Global>>,
    pub mint: Box<Account<'info, Mint>>,
    #[account(mut, seeds = [SEED_CURVE, mint.key().as_ref()], bump = curve.bump, has_one = mint)]
    pub curve: Box<Account<'info, Curve>>,
    #[account(
        init_if_needed, payer = buyer, space = 8 + OpeningDeposit::INIT_SPACE,
        seeds = [SEED_OPENING_DEPOSIT, mint.key().as_ref(), buyer.key().as_ref()], bump
    )]
    pub deposit: Box<Account<'info, OpeningDeposit>>,
    #[account(init_if_needed, payer = buyer, associated_token::mint = mint, associated_token::authority = buyer)]
    pub buyer_token_account: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ClaimOpen<'info> {
    /// Anyone; the keeper pushes claims.
    pub caller: Signer<'info>,
    #[account(seeds = [SEED_GLOBAL], bump = global.bump)]
    pub global: Box<Account<'info, Global>>,
    #[account(mut, seeds = [SEED_CURVE, curve.mint.as_ref()], bump = curve.bump)]
    pub curve: Box<Account<'info, Curve>>,
    #[account(
        mut, close = buyer,
        seeds = [SEED_OPENING_DEPOSIT, curve.mint.as_ref(), deposit.buyer.as_ref()], bump = deposit.bump
    )]
    pub deposit: Box<Account<'info, OpeningDeposit>>,
    /// CHECK: the depositor; gets the refund and the deposit account's rent.
    #[account(mut, address = deposit.buyer)]
    pub buyer: UncheckedAccount<'info>,
    #[account(mut, associated_token::mint = curve.mint, associated_token::authority = curve)]
    pub curve_token_vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, associated_token::mint = curve.mint, associated_token::authority = buyer)]
    pub buyer_token_account: Box<Account<'info, TokenAccount>>,
    /// CHECK: checked against global.
    #[account(mut, address = global.fee_recipient)]
    pub fee_recipient: UncheckedAccount<'info>,
    /// CHECK: checked against global.
    #[account(mut, address = global.insurance_recipient)]
    pub insurance_recipient: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct ClaimOpenDev<'info> {
    /// Anyone; the keeper pushes claims.
    pub caller: Signer<'info>,
    #[account(seeds = [SEED_GLOBAL], bump = global.bump)]
    pub global: Box<Account<'info, Global>>,
    #[account(mut, seeds = [SEED_CURVE, curve.mint.as_ref()], bump = curve.bump, has_one = creator)]
    pub curve: Box<Account<'info, Curve>>,
    /// CHECK: the curve's creator; gets the refund.
    #[account(mut)]
    pub creator: UncheckedAccount<'info>,
    #[account(mut, associated_token::mint = curve.mint, associated_token::authority = curve)]
    pub curve_token_vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [SEED_DEV_LOCK, curve.mint.as_ref()], bump)]
    pub dev_lock_vault: Box<Account<'info, TokenAccount>>,
    /// CHECK: checked against global.
    #[account(mut, address = global.fee_recipient)]
    pub fee_recipient: UncheckedAccount<'info>,
    /// CHECK: checked against global.
    #[account(mut, address = global.insurance_recipient)]
    pub insurance_recipient: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct CrossOpen<'info> {
    #[account(seeds = [SEED_GLOBAL], bump = global.bump)]
    pub global: Box<Account<'info, Global>>,
    #[account(mut, seeds = [SEED_CURVE, curve.mint.as_ref()], bump = curve.bump)]
    pub curve: Box<Account<'info, Curve>>,
    /// CHECK: checked against global.
    #[account(mut, address = global.fee_recipient)]
    pub fee_recipient: UncheckedAccount<'info>,
    /// CHECK: checked against global.
    #[account(mut, address = global.insurance_recipient)]
    pub insurance_recipient: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct ClaimCreatorFees<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(mut, seeds = [SEED_CURVE, curve.mint.as_ref()], bump = curve.bump, has_one = creator)]
    pub curve: Account<'info, Curve>,
}

#[derive(Accounts)]
pub struct ForfeitCreatorFees<'info> {
    #[account(seeds = [SEED_GLOBAL], bump = global.bump)]
    pub global: Box<Account<'info, Global>>,
    #[account(mut, seeds = [SEED_CURVE, curve.mint.as_ref()], bump = curve.bump)]
    pub curve: Box<Account<'info, Curve>>,
    /// CHECK: checked against global.
    #[account(mut, address = global.fee_recipient)]
    pub fee_recipient: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct ResizeCurve<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    /// CHECK: owner, discriminator and PDA seeds are verified in the handler,
    /// because an account too small for `Curve` cannot be deserialized.
    #[account(mut)]
    pub curve: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ReleaseDevLock<'info> {
    pub creator: Signer<'info>,
    #[account(mut, seeds = [SEED_CURVE, curve.mint.as_ref()], bump = curve.bump, has_one = creator)]
    pub curve: Box<Account<'info, Curve>>,
    #[account(mut, seeds = [SEED_DEV_LOCK, curve.mint.as_ref()], bump)]
    pub dev_lock_vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = curve.mint, token::authority = creator)]
    pub creator_token_account: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

/// CreateMetadataAccountV3 with the curve PDA as mint and update authority.
#[inline(never)]
fn create_metadata<'info>(a: &CreateToken<'info>, name: &str, symbol: &str, uri: &str, curve_seeds: &[&[&[u8]]]) -> Result<()> {
    let ix = anchor_lang::solana_program::instruction::Instruction {
        program_id: metaplex::PROGRAM,
        accounts: vec![
            AccountMeta::new(a.metadata.key(), false),
            AccountMeta::new_readonly(a.mint.key(), false),
            AccountMeta::new_readonly(a.curve.key(), true),
            AccountMeta::new(a.creator.key(), true),
            AccountMeta::new_readonly(a.curve.key(), true),
            AccountMeta::new_readonly(a.system_program.key(), false),
        ],
        data: metaplex::create_v3_data(name, symbol, uri),
    };
    anchor_lang::solana_program::program::invoke_signed(
        &ix,
        &[
            a.metadata.to_account_info(), a.mint.to_account_info(), a.curve.to_account_info(),
            a.creator.to_account_info(), a.system_program.to_account_info(), a.token_metadata_program.to_account_info(),
        ],
        curve_seeds,
    )?;
    Ok(())
}

// --- Migration steps (see `migrate`) ----------------------------------------------

/// The curve fields migrate needs, copied out so the full account never sits
/// in migrate's stack frame.
struct CurveForMigration {
    mint: Pubkey,
    complete: bool,
    migrated: bool,
    real_sol: u64,
    virtual_sol: u64,
    virtual_tokens: u64,
    sells_paused: bool,
}

/// System transfer of `lamports` from a signer. Its own frame keeps the CPI's
/// stack use out of `create_token`, which is close to the SBF limit.
#[inline(never)]
fn send_lamports<'info>(system: &AccountInfo<'info>, from: &AccountInfo<'info>, to: &AccountInfo<'info>, lamports: u64) -> Result<()> {
    system_program::transfer(
        CpiContext::new(system.clone(), system_program::Transfer { from: from.clone(), to: to.clone() }),
        lamports,
    )
}

#[inline(never)]
fn load_curve(info: &UncheckedAccount) -> Result<CurveForMigration> {
    let data = info.try_borrow_data()?;
    let c = Box::new(Curve::try_deserialize(&mut &data[..])?);
    Ok(CurveForMigration {
        mint: c.mint,
        complete: c.complete,
        migrated: c.migrated,
        real_sol: c.real_sol,
        virtual_sol: c.virtual_sol,
        virtual_tokens: c.virtual_tokens,
        sells_paused: c.sells_paused(Clock::get()?.slot),
    })
}

#[inline(never)]
fn mark_curve_migrated(info: &UncheckedAccount) -> Result<()> {
    let mut data = info.try_borrow_mut_data()?;
    let mut c = Box::new(Curve::try_deserialize(&mut &data[..])?);
    c.real_sol = 0;
    c.migrated = true;
    let mut out: &mut [u8] = &mut data[..];
    c.try_serialize(&mut out)?;
    Ok(())
}

/// SOL out of the curve. The runtime checks lamport sums across the accounts of
/// each cross-program call, so every account changed by hand rides along on the
/// next call: everything moves to the pool-creator PDA, the system program (which
/// accepts extra accounts) pays the fee with the curve attached, then funds wSOL.
#[inline(never)]
fn migrate_sol<'info>(a: &Migrate<'info>, fee: u64, pool_sol: u64, creator_seeds: &[&[&[u8]]]) -> Result<()> {
    create_creator_ata(a, &a.creator_token, &a.mint.to_account_info())?;
    create_creator_ata(a, &a.creator_wsol, &a.wsol_mint.to_account_info())?;
    let total = fee + POOL_CREATION_RESERVE + pool_sol;
    a.curve.to_account_info().sub_lamports(total)?;
    a.pool_creator.add_lamports(total)?;
    let mut pay_fee = anchor_lang::solana_program::system_instruction::transfer(&a.pool_creator.key(), &a.fee_recipient.key(), fee);
    pay_fee.accounts.push(AccountMeta::new(a.curve.key(), false));
    anchor_lang::solana_program::program::invoke_signed(
        &pay_fee,
        &[a.pool_creator.to_account_info(), a.fee_recipient.to_account_info(), a.curve.to_account_info(), a.system_program.to_account_info()],
        creator_seeds,
    )?;
    anchor_lang::system_program::transfer(
        CpiContext::new_with_signer(
            a.system_program.to_account_info(),
            anchor_lang::system_program::Transfer { from: a.pool_creator.to_account_info(), to: a.creator_wsol.to_account_info() },
            creator_seeds,
        ),
        pool_sol,
    )?;
    token::sync_native(CpiContext::new(a.token_program.to_account_info(), token::SyncNative { account: a.creator_wsol.to_account_info() }))
}

/// Fails with a clear error if Raydium's create-pool fee no longer fits the reserve.
#[inline(never)]
fn check_reserve(amm_config: &UncheckedAccount) -> Result<()> {
    let fee = raydium_create_pool_fee(&amm_config.try_borrow_data()?).ok_or(LaunchError::MigrationFailed)?;
    require!(reserve_covers_raydium(fee), LaunchError::PoolReserveTooSmall);
    Ok(())
}

/// The pool creator's associated token account for `mint`, paid by the caller.
#[inline(never)]
fn create_creator_ata<'info>(a: &Migrate<'info>, ata: &UncheckedAccount<'info>, mint: &AccountInfo<'info>) -> Result<()> {
    anchor_spl::associated_token::create_idempotent(CpiContext::new(
        a.associated_token_program.to_account_info(),
        anchor_spl::associated_token::Create {
            payer: a.payer.to_account_info(),
            associated_token: ata.to_account_info(),
            authority: a.pool_creator.to_account_info(),
            mint: mint.clone(),
            system_program: a.system_program.to_account_info(),
            token_program: a.token_program.to_account_info(),
        },
    ))
}

/// Reserve tokens to the pool creator; the part the pool doesn't need is burned.
#[inline(never)]
fn migrate_tokens<'info>(a: &Migrate<'info>, tokens_to_pool: u64, curve_seeds: &[&[&[u8]]]) -> Result<()> {
    let burn_amount = MIGRATION_SUPPLY - tokens_to_pool;
    if burn_amount > 0 {
        token::burn(
            CpiContext::new_with_signer(
                a.token_program.to_account_info(),
                token::Burn { mint: a.mint.to_account_info(), from: a.curve_token_vault.to_account_info(), authority: a.curve.to_account_info() },
                curve_seeds,
            ),
            burn_amount,
        )?;
    }
    token::transfer(
        CpiContext::new_with_signer(
            a.token_program.to_account_info(),
            Transfer { from: a.curve_token_vault.to_account_info(), to: a.creator_token.to_account_info(), authority: a.curve.to_account_info() },
            curve_seeds,
        ),
        tokens_to_pool,
    )
}

/// Raydium CPMM initialize, signed by the pool-creator PDA and by the pool
/// account itself (a PDA of this program, see `SEED_RAYDIUM_POOL`).
#[inline(never)]
fn create_raydium_pool<'info>(a: &Migrate<'info>, mint_first: bool, amount_0: u64, amount_1: u64, creator_seeds: &[&[&[u8]]], pool_bump: u8) -> Result<()> {
    let (mint_0, mint_1) = if mint_first { (a.mint.to_account_info(), a.wsol_mint.to_account_info()) } else { (a.wsol_mint.to_account_info(), a.mint.to_account_info()) };
    let (creator_0, creator_1) = if mint_first {
        (a.creator_token.to_account_info(), a.creator_wsol.to_account_info())
    } else {
        (a.creator_wsol.to_account_info(), a.creator_token.to_account_info())
    };
    let metas = vec![
        AccountMeta::new(a.pool_creator.key(), true),
        AccountMeta::new_readonly(a.amm_config.key(), false),
        AccountMeta::new_readonly(a.cpmm_authority.key(), false),
        AccountMeta::new(a.pool_state.key(), true),
        AccountMeta::new_readonly(mint_0.key(), false),
        AccountMeta::new_readonly(mint_1.key(), false),
        AccountMeta::new(a.lp_mint.key(), false),
        AccountMeta::new(creator_0.key(), false),
        AccountMeta::new(creator_1.key(), false),
        AccountMeta::new(a.creator_lp_token.key(), false),
        AccountMeta::new(a.token_0_vault.key(), false),
        AccountMeta::new(a.token_1_vault.key(), false),
        AccountMeta::new(a.create_pool_fee.key(), false),
        AccountMeta::new(a.observation_state.key(), false),
        AccountMeta::new_readonly(a.token_program.key(), false),
        AccountMeta::new_readonly(a.token_program.key(), false),
        AccountMeta::new_readonly(a.token_program.key(), false),
        AccountMeta::new_readonly(a.associated_token_program.key(), false),
        AccountMeta::new_readonly(a.system_program.key(), false),
        AccountMeta::new_readonly(a.rent.key(), false),
    ];
    let mut data = raydium::INITIALIZE_IX.to_vec();
    data.extend_from_slice(&amount_0.to_le_bytes());
    data.extend_from_slice(&amount_1.to_le_bytes());
    data.extend_from_slice(&0u64.to_le_bytes()); // open_time: now
    let infos = vec![
        a.pool_creator.to_account_info(), a.amm_config.to_account_info(), a.cpmm_authority.to_account_info(),
        a.pool_state.to_account_info(), mint_0, mint_1, a.lp_mint.to_account_info(),
        creator_0, creator_1, a.creator_lp_token.to_account_info(),
        a.token_0_vault.to_account_info(), a.token_1_vault.to_account_info(), a.create_pool_fee.to_account_info(),
        a.observation_state.to_account_info(), a.token_program.to_account_info(), a.associated_token_program.to_account_info(),
        a.system_program.to_account_info(), a.rent.to_account_info(), a.cpmm_program.to_account_info(),
    ];
    let mint_key = a.mint.key();
    let pool_seeds: &[&[u8]] = &[SEED_RAYDIUM_POOL, mint_key.as_ref(), &[pool_bump]];
    anchor_lang::solana_program::program::invoke_signed(
        &anchor_lang::solana_program::instruction::Instruction { program_id: raydium::CPMM_PROGRAM, accounts: metas, data },
        &infos,
        &[creator_seeds[0], pool_seeds],
    )?;
    Ok(())
}

/// Burns every LP token the pool creator received and sends what's left of the
/// creation reserve to the protocol. Returns the LP amount burned.
#[inline(never)]
fn burn_lp_and_sweep<'info>(a: &Migrate<'info>, creator_seeds: &[&[&[u8]]]) -> Result<u64> {
    let lp_amount = {
        let d = a.creator_lp_token.try_borrow_data()?;
        require!(d.len() >= 72, LaunchError::MigrationFailed);
        u64::from_le_bytes(d[64..72].try_into().unwrap())
    };
    token::burn(
        CpiContext::new_with_signer(
            a.token_program.to_account_info(),
            token::Burn { mint: a.lp_mint.to_account_info(), from: a.creator_lp_token.to_account_info(), authority: a.pool_creator.to_account_info() },
            creator_seeds,
        ),
        lp_amount,
    )?;
    let left = a.pool_creator.lamports();
    if left > 0 {
        anchor_lang::system_program::transfer(
            CpiContext::new_with_signer(
                a.system_program.to_account_info(),
                anchor_lang::system_program::Transfer { from: a.pool_creator.to_account_info(), to: a.fee_recipient.to_account_info() },
                creator_seeds,
            ),
            left,
        )?;
    }
    Ok(lp_amount)
}

#[derive(Accounts)]
pub struct Migrate<'info> {
    /// Anyone (a keeper) can graduate a sold-out curve; pays for two token accounts.
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [SEED_GLOBAL], bump = global.bump)]
    pub global: Box<Account<'info, Global>>,
    /// CHECK: the token's curve (PDA of this program, so ours). Read and
    /// updated in load/mark helpers: deserializing it here put try_accounts over
    /// SBF's 4 KB stack frame.
    #[account(mut, seeds = [SEED_CURVE, mint.key().as_ref()], bump)]
    pub curve: UncheckedAccount<'info>,
    #[account(mut)]
    pub mint: Box<Account<'info, Mint>>,
    #[account(address = anchor_spl::token::spl_token::native_mint::ID)]
    pub wsol_mint: Box<Account<'info, Mint>>,
    #[account(mut, associated_token::mint = mint, associated_token::authority = curve)]
    pub curve_token_vault: Box<Account<'info, TokenAccount>>,
    /// CHECK: checked against global.
    #[account(mut, address = global.fee_recipient)]
    pub fee_recipient: UncheckedAccount<'info>,
    /// System-owned PDA that acts as Raydium's pool creator.
    #[account(mut, seeds = [SEED_POOL_CREATOR, mint.key().as_ref()], bump)]
    pub pool_creator: SystemAccount<'info>,
    /// CHECK: pool creator's token ATA, created (idempotently) in migrate_sol;
    /// the associated-token program verifies the address. Not `init_if_needed`:
    /// that codegen pushed try_accounts past SBF's 4 KB stack frame.
    #[account(mut)]
    pub creator_token: UncheckedAccount<'info>,
    /// CHECK: pool creator's wSOL ATA, created like creator_token.
    #[account(mut)]
    pub creator_wsol: UncheckedAccount<'info>,
    /// CHECK: Raydium CPMM program.
    #[account(address = raydium::CPMM_PROGRAM)]
    pub cpmm_program: UncheckedAccount<'info>,
    /// CHECK: Raydium config, fixed address.
    #[account(address = raydium::AMM_CONFIG)]
    pub amm_config: UncheckedAccount<'info>,
    /// CHECK: Raydium vault and LP mint authority PDA.
    #[account(seeds = [raydium::AUTH_SEED], bump, seeds::program = raydium::CPMM_PROGRAM)]
    pub cpmm_authority: UncheckedAccount<'info>,
    /// CHECK: this program's pool PDA for the mint (`launch_pool_address`); it
    /// signs Raydium's initialize, so nobody else can create the pool first.
    #[account(mut, seeds = [SEED_RAYDIUM_POOL, mint.key().as_ref()], bump)]
    pub pool_state: UncheckedAccount<'info>,
    /// CHECK: created by Raydium.
    #[account(mut, seeds = [raydium::POOL_LP_MINT_SEED, pool_state.key().as_ref()], bump, seeds::program = raydium::CPMM_PROGRAM)]
    pub lp_mint: UncheckedAccount<'info>,
    /// CHECK: created by Raydium as the pool creator's LP associated token account.
    #[account(mut)]
    pub creator_lp_token: UncheckedAccount<'info>,
    /// CHECK: created by Raydium.
    #[account(mut)]
    pub token_0_vault: UncheckedAccount<'info>,
    /// CHECK: created by Raydium.
    #[account(mut)]
    pub token_1_vault: UncheckedAccount<'info>,
    /// CHECK: Raydium's create-pool fee receiver, fixed address.
    #[account(mut, address = raydium::CREATE_POOL_FEE)]
    pub create_pool_fee: UncheckedAccount<'info>,
    /// CHECK: created by Raydium.
    #[account(mut, address = raydium::observation_address(pool_state.key()))]
    pub observation_state: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
    /// CHECK: rent sysvar, passed through to Raydium.
    #[account(address = anchor_lang::solana_program::sysvar::rent::ID)]
    pub rent: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct AdminOnly<'info> {
    pub authority: Signer<'info>,
    #[account(mut, seeds = [SEED_GLOBAL], bump = global.bump, has_one = authority)]
    pub global: Account<'info, Global>,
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
    #[account(seeds = [SEED_GLOBAL], bump = global.bump, has_one = authority)]
    pub global: Box<Account<'info, Global>>,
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
    #[account(mut, seeds = [SEED_GLOBAL], bump = global.bump)]
    pub global: Box<Account<'info, Global>>,
    #[account(mut, seeds = [SEED_PENDING_AUTHORITY], bump = pending.bump, close = new_authority)]
    pub pending: Box<Account<'info, PendingAuthority>>,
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
pub struct TokenCreated {
    pub mint: Pubkey,
    pub creator: Pubkey,
    pub dev_locked_tokens: u64,
    pub slot: u64,
}

#[event]
pub struct TradeEvent {
    pub mint: Pubkey,
    pub trader: Pubkey,
    pub is_buy: bool,
    pub sol_amount: u64,
    pub token_amount: u64,
    pub price_q64: u128,
    pub slot: u64,
}

#[event]
pub struct OpeningClaimed {
    pub mint: Pubkey,
    pub buyer: Pubkey,
    pub deposit_lamports: u64,
    pub tokens: u64,
    pub refund_lamports: u64,
    /// True for the creator's dev buy, paid into the dev lock vault.
    pub dev: bool,
    pub slot: u64,
}

#[event]
pub struct OpeningCrossed {
    pub mint: Pubkey,
    /// All deposits, the dev buy included.
    pub batch_gross_lamports: u64,
    /// What the cross spent, fees included; the rest is refunded at claim.
    pub spent_lamports: u64,
    /// Tokens bought for the batch, shared pro rata at claim.
    pub tokens_out: u64,
    pub depositors: u64,
    pub protocol_fee: u64,
    pub creator_fee: u64,
    pub insurance_fee: u64,
    /// Spot price right after the cross, Q64.64; trading and the TWAP start here.
    pub price_q64: u128,
    pub slot: u64,
    /// Limit step filled in part (steps above it filled in full, below it not at all).
    pub marginal_step: u8,
    /// SOL filled from the marginal step's deposits.
    pub marginal_filled_lamports: u64,
}

#[event]
pub struct OpeningDeposited {
    pub mint: Pubkey,
    pub buyer: Pubkey,
    /// This deposit.
    pub lamports: u64,
    /// The buyer's total deposit so far.
    pub deposit_lamports: u64,
    /// The batch total so far.
    pub batch_gross_lamports: u64,
    /// True for the creator's dev buy booked at `create_token`.
    pub dev: bool,
    pub slot: u64,
    /// The deposit's limit step (`OPENING_NO_LIMIT_STEP` when it has none).
    pub limit_step: u8,
}

#[event]
pub struct CreatorFeesForfeited {
    pub mint: Pubkey,
    pub amount: u64,
}

#[event]
pub struct CurveCompleted {
    pub mint: Pubkey,
    pub real_sol: u64,
    pub slot: u64,
}

#[event]
pub struct Migrated {
    pub mint: Pubkey,
    pub sol_to_pool: u64,
    pub tokens_to_pool: u64,
    pub pool: Pubkey,
    pub lp_burned: u64,
}

#[error_code]
pub enum LaunchError {
    #[msg("Only the proposed new authority can accept")]
    NotPendingAuthority,
    #[msg("Program is paused")]
    Paused,
    #[msg("Total fee is too high")]
    FeeTooHigh,
    #[msg("Name, symbol or URI too long")]
    MetadataTooLong,
    #[msg("Dev buy exceeds 5% of supply")]
    DevBuyTooLarge,
    #[msg("Curve has sold out")]
    CurveComplete,
    #[msg("Slippage limit exceeded")]
    Slippage,
    #[msg("Amount must be greater than zero")]
    ZeroAmount,
    #[msg("Not enough SOL in the curve")]
    InsufficientLiquidity,
    #[msg("Math overflow")]
    MathOverflow,
    #[msg("Dev tokens are still locked")]
    StillLocked,
    #[msg("Curve is not complete, is already migrated, or selling has not opened yet")]
    NotReadyToMigrate,
    #[msg("Not enough SOL raised to create the pool")]
    NotEnoughToMigrate,
    #[msg("Pool creation did not produce LP tokens")]
    MigrationFailed,
    #[msg("Deprecated, unused: the 7-day creator fee lock was replaced by the 20/80 split")]
    CreatorFeesLocked,
    #[msg("Creator fees can be forfeited only 30 days after launch, if the curve has not graduated")]
    NotForfeitable,
    #[msg("Only the program's upgrade authority can initialize it")]
    NotUpgradeAuthority,
    #[msg("Graduation fee is above the cap")]
    GraduationFeeAboveCap,
    #[msg("Launch fee is above the cap")]
    LaunchFeeAboveCap,
    #[msg("Raydium's create-pool fee plus rent no longer fits the pool creation reserve; the program needs an upgrade")]
    PoolReserveTooSmall,
    #[msg("The opening window must be 150, 300 or 750 slots (about 1, 2 or 5 minutes)")]
    BadOpeningWindow,
    #[msg("The opening batch cap must be 10% to 25% of the curve supply, or 0 with no window")]
    BadOpeningCap,
    #[msg("The launch is in its opening window: deposit instead of trading")]
    OpeningWindowOpen,
    #[msg("The opening window is closed")]
    OpeningWindowClosed,
    #[msg("Opening deposit is below the minimum")]
    OpeningDepositTooSmall,
    #[msg("No opening window to cross: the launch has none, or it has crossed")]
    NoOpeningWindow,
    #[msg("Nothing to claim")]
    NothingToClaim,
    #[msg("The limit step must be 0 to 31")]
    BadOpeningLimit,
    #[msg("This deposit already has another limit price: deposit from another wallet or with the same limit")]
    OpeningLimitChanged,
    #[msg("The creator can't deposit into their own opening batch: the dev buy is the creator's deposit")]
    CreatorCannotDeposit,
    #[msg("Opening windows are not enabled in this build: launch with window_slots = 0")]
    OpeningNotEnabled,
    #[msg("Selling opens about 2 minutes after the opening batch crosses")]
    SellingPaused,
}

#[cfg(test)]
mod metaplex_tests {
    use super::*;
    #[test]
    fn create_v3_layout() {
        let d = metaplex::create_v3_data("Ab", "C", "u");
        assert_eq!(d, vec![33, 2, 0, 0, 0, b'A', b'b', 1, 0, 0, 0, b'C', 1, 0, 0, 0, b'u', 0, 0, 0, 0, 0, 0, 0]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn global() -> Global {
        Global {
            authority: Pubkey::default(),
            fee_recipient: Pubkey::default(),
            insurance_recipient: Pubkey::default(),
            migration_authority: Pubkey::default(),
            launch_fee_lamports: 20_000_000,
            graduation_fee_lamports: 1_500_000_000,
            protocol_fee_bps: 50,
            creator_fee_bps: 30,
            insurance_fee_bps: 20,
            paused: false,
            bump: 255,
        }
    }

    fn fresh_curve() -> Curve {
        Curve {
            mint: Pubkey::default(),
            creator: Pubkey::default(),
            name: String::new(),
            symbol: String::new(),
            uri: String::new(),
            virtual_sol: INITIAL_VIRTUAL_SOL,
            virtual_tokens: INITIAL_VIRTUAL_TOKENS,
            real_sol: 0,
            real_tokens: CURVE_SUPPLY,
            creator_fees_owed: 0,
            dev_locked_tokens: 0,
            dev_unlock_ts: 0,
            complete: false,
            migrated: false,
            created_slot: 0,
            created_ts: 0,
            price_cumulative: 0,
            last_price_q64: 0,
            last_slot: 0,
            observations: [Observation::default(); OBSERVATIONS],
            obs_index: 0,
            obs_count: 1,
            bump: 255,
            creator_fees_locked: 0,
            window_end_slot: 0,
            batch_cap_tokens: 0,
            batch_gross_lamports: 0,
            batch_depositors: 0,
            batch_tokens_out: 0,
            batch_spent_lamports: 0,
            opened_slot: 0,
            dev_deposit_lamports: 0,
            opening_status: OPENING_NONE,
            batch_step_lamports: [0; 32],
        }
    }

    /// Checks that the Curve in client/test/fixtures/layout.txt, which client/test/layout.mjs
    /// decodes, is what the program serializes, and prints it (line `CURVE <hex>`).
    #[test]
    fn print_curve_fixture() {
        use anchor_lang::AccountSerialize;
        let mut c = fresh_curve();
        c.virtual_sol = 30_000_000_000; // the committed bytes are the same in every build
        c.mint = Pubkey::new_from_array([1; 32]);
        c.name = "Name".into();
        c.symbol = "SYM".into();
        c.uri = "https://example.com/m.json".into();
        c.complete = false;
        c.migrated = true;
        c.created_ts = 1_700_000_000;
        c.creator_fees_locked = 424_242;
        c.window_end_slot = 4_242;
        c.opening_status = OPENING_WINDOW;
        let mut out = Vec::new();
        c.try_serialize(&mut out).unwrap();
        let line = format!("CURVE {}", out.iter().map(|b| format!("{b:02x}")).collect::<String>());
        println!("{line}");
        assert!(include_str!("../../../client/test/fixtures/layout.txt").lines().any(|l| l == line), "update client/test/fixtures/layout.txt");
    }

    #[test]
    fn creator_fee_split_floors_early_and_sums_exactly() {
        for fee in [0u64, 1, 4, 5, 6, 9, 10, 1_234_567, u64::MAX] {
            let (early, locked) = split_creator_fee(fee);
            assert_eq!(early as u128, fee as u128 * 2_000 / 10_000);
            assert_eq!(early + locked, fee);
        }
        assert_eq!(split_creator_fee(5), (1, 4));
        assert_eq!(split_creator_fee(4), (0, 4));
    }

    #[test]
    fn graduation_raises_about_88_sol() {
        let g = global();
        let mut c = fresh_curve();
        c.last_price_q64 = c.spot_price_q64();
        let (out, fees) = c.quote_buy(500 * 1_000_000_000, &g).unwrap();
        assert_eq!(out, CURVE_SUPPLY);
        c.apply_buy(fees.net_in, out, fees.creator, 10).unwrap();
        let raised = c.real_sol as f64 / 1e9;
        assert!((raised - 87.912).abs() < 0.01, "raised {raised}");
    }

    #[test]
    fn round_trip_costs_only_fees() {
        let g = global();
        let mut c = fresh_curve();
        let (out, fees) = c.quote_buy(5_000_000_000, &g).unwrap();
        c.apply_buy(fees.net_in, out, fees.creator, 1).unwrap();
        let gross_back = c.quote_sell_gross(out).unwrap();
        // Without fees the round trip returns (almost exactly) the net SOL put in.
        assert!(fees.net_in - gross_back <= 1);
    }

    #[test]
    fn twap_lags_a_pump() {
        let g = global();
        let mut c = fresh_curve();
        c.last_price_q64 = c.spot_price_q64();
        let p0 = c.last_price_q64;
        // Quiet for 1,000 slots, then a big buy.
        let (out, fees) = c.quote_buy(20_000_000_000, &g).unwrap();
        c.apply_buy(fees.net_in, out, fees.creator, 1_000).unwrap();
        let spot = c.last_price_q64;
        let twap = c.twap_q64(1_010, 750);
        assert!(spot > p0 * 2);
        assert!(twap < p0 + (spot - p0) / 10, "TWAP should barely move 10 slots after the pump");
    }
    /// `client/scripts/resize-accounts.ts` hard-codes this size to find accounts that
    /// predate `creator_fees_locked` or the opening-window fields. Update both together.
    #[test]
    fn curve_account_size_matches_resize_script() {
        // 1219 before the opening window, plus 8 u64 fields and the status byte, plus
        // the 32 limit-step totals (PR 12).
        assert_eq!(8 + Curve::INIT_SPACE, 1219 + 8 * 8 + 1 + 8 * OPENING_LIMIT_STEPS);
        assert_eq!(8 + Curve::INIT_SPACE, 1540);
    }

    #[test]
    fn opening_deposit_size() {
        assert_eq!(8 + OpeningDeposit::INIT_SPACE, 8 + 32 + 32 + 8 + 1 + 1 + 1);
    }

    // ---- opening window (PR 3) ----

    #[test]
    fn opening_args_accept_the_choices_and_bounds_only() {
        for w in OPENING_WINDOW_CHOICES {
            for cap in [MIN_OPENING_CAP_BPS, 2_500, MAX_OPENING_CAP_BPS] {
                assert!(check_opening_args(w, cap).is_ok(), "{w} slots, {cap} bps");
            }
            assert!(check_opening_args(w, 0).is_err(), "a window needs a cap");
            assert!(check_opening_args(w, MIN_OPENING_CAP_BPS - 1).is_err());
            assert!(check_opening_args(w, MAX_OPENING_CAP_BPS + 1).is_err());
            assert!(check_opening_args(w, u16::MAX).is_err());
        }
        assert!(check_opening_args(0, 0).is_ok(), "no window, for now");
        assert!(check_opening_args(0, DEFAULT_OPENING_CAP_BPS).is_err(), "a cap without a window");
        for w in [1u64, 149, 151, 299, 301, 600, 749, 751, 1_500, u64::MAX] {
            assert!(check_opening_args(w, DEFAULT_OPENING_CAP_BPS).is_err(), "{w} slots");
        }
        assert!(OPENING_WINDOW_CHOICES.contains(&DEFAULT_OPENING_WINDOW_SLOTS));
        assert!(check_opening_args(DEFAULT_OPENING_WINDOW_SLOTS, DEFAULT_OPENING_CAP_BPS).is_ok());
    }

    #[test]
    fn opening_cap_is_a_share_of_curve_supply_and_stays_below_it() {
        assert_eq!(opening_cap_tokens(2_500), 200_000_000 * ONE_TOKEN);
        assert_eq!(opening_cap_tokens(2_500), 200_000_000 * ONE_TOKEN);
        assert_eq!(opening_cap_tokens(1_000), 80_000_000 * ONE_TOKEN);
        // The cross can never sell out the curve: the largest cap is under the supply.
        assert!(opening_cap_tokens(MAX_OPENING_CAP_BPS) < CURVE_SUPPLY);
    }

    /// The cap table (mainnet curve): 25% costs about 6.94 SOL gross, the batch pays about
    /// 1.23x the launch price on average before fees, and spot ends about 1.51x.
    #[cfg(not(feature = "devnet"))]
    #[test]
    fn the_cap_costs_what_was_decided() {
        let g = global();
        let c = fresh_curve();
        let cap = opening_cap_tokens(DEFAULT_OPENING_CAP_BPS);
        // Price of exactly `cap` tokens: the net SOL that moves y down by `cap`.
        let (x, y) = (c.virtual_sol as u128, c.virtual_tokens as u128);
        let net = ceil_div(c.k(), y - cap as u128) - x;
        let gross = net as f64 / 0.99;
        assert!((gross / 1e9 - 6.94).abs() < 0.01, "gross {}", gross / 1e9);
        let p0 = x as f64 / y as f64;
        let avg = net as f64 / cap as f64;
        let spot_after = (x + net) as f64 / (y - cap as u128) as f64;
        assert!((avg / p0 - 1.229).abs() < 0.005, "average {}", avg / p0);
        assert!((spot_after / p0 - 1.511).abs() < 0.005, "spot {}", spot_after / p0);
        // Geometric mean: spot / average == average / launch.
        assert!(((spot_after / avg) / (avg / p0) - 1.0).abs() < 1e-6);
    }

    /// The client's quote preview (client/src/opening.ts) is checked against the same vectors,
    /// so the program and the preview agree to the lamport.
    #[test]
    fn opening_vectors_match_the_client() {
        let g = global();
        let (mut crosses, mut claims) = (0, 0);
        for line in include_str!("../../../client/test/fixtures/opening-vectors.txt").lines() {
            let mut f = line.split_whitespace();
            let kind = f.next();
            if !matches!(kind, Some("cross") | Some("claim")) {
                continue;
            }
            let n: Vec<u128> = f.map(|x| x.parse().unwrap()).collect();
            match kind {
                Some("cross") => {
                    let mut c = fresh_curve();
                    c.virtual_sol = n[0] as u64;
                    c.virtual_tokens = n[1] as u64;
                    c.real_tokens = n[2] as u64;
                    c.batch_gross_lamports = n[3] as u64;
                    c.batch_cap_tokens = opening_cap_tokens(n[4] as u16);
                    let (out, fees) = c.quote_cross(&g).unwrap();
                    let got = [out, fees.gross_in, fees.net_in, fees.protocol, fees.creator, fees.insurance].map(|v| v as u128);
                    assert_eq!(&got[..], &n[5..11], "{line}");
                    crosses += 1;
                }
                Some("claim") => {
                    let mut c = fresh_curve();
                    c.batch_gross_lamports = n[1] as u64;
                    c.batch_spent_lamports = n[2] as u64;
                    c.batch_tokens_out = n[3] as u64;
                    let (t, r) = claim_amounts(n[0] as u64, &c).unwrap();
                    assert_eq!([t as u128, r as u128], [n[4], n[5]], "{line}");
                    claims += 1;
                }
                _ => {}
            }
        }
        assert!(crosses > 50 && claims > 20);
    }

    #[test]
    fn limit_vectors_match_the_client() {
        let g = global();
        let mut n = 0;
        for line in include_str!("../../../client/test/fixtures/opening-vectors.txt").lines() {
            let f: Vec<&str> = line.split_whitespace().collect();
            if f.first() != Some(&"lcross") {
                continue;
            }
            let num = |i: usize| f[i].parse::<u64>().unwrap();
            let mut c = fresh_curve();
            c.virtual_sol = num(1);
            c.virtual_tokens = num(2);
            c.real_tokens = num(3);
            c.opening_status = OPENING_WINDOW;
            c.batch_cap_tokens = opening_cap_tokens(num(4) as u16);
            for d in f[5].split(',') {
                let (s, v) = d.split_once(':').unwrap();
                let (s, v): (usize, u64) = (s.parse().unwrap(), v.parse().unwrap());
                c.batch_step_lamports[s] += v;
                c.batch_gross_lamports += v;
            }
            let (out, fees) = c.quote_cross(&g).unwrap();
            c.apply_cross(out, &fees, 1).unwrap();
            let (m, filled) = c.cross_marginal();
            let got = [out, fees.gross_in, fees.net_in, fees.protocol, fees.creator, fees.insurance, m as u64, filled];
            let want: Vec<u64> = (6..14).map(num).collect();
            assert_eq!(&got[..], &want[..], "{line}");
            for claim in &f[14..] {
                let p: Vec<u64> = claim.split(':').map(|x| x.parse().unwrap()).collect();
                let step = p[0] as u8;
                let got = claim_amounts_at(c.step_total(step as usize), step, &c).unwrap();
                assert_eq!(got, (p[1], p[2]), "{line} step {step}");
            }
            n += 1;
        }
        assert!(n >= 10, "{n} limit vectors");
    }

    fn windowed(gross: u64, cap_bps: u16) -> Curve {
        let mut c = fresh_curve();
        c.last_price_q64 = c.spot_price_q64();
        c.opening_status = OPENING_WINDOW;
        c.window_end_slot = 300;
        c.batch_cap_tokens = opening_cap_tokens(cap_bps);
        c.batch_gross_lamports = gross;
        c
    }

    #[test]
    fn cross_below_the_cap_is_one_buy_of_the_whole_batch() {
        let g = global();
        for gross in [1u64, 10_000_000, 1_000_000_000, 5_000_000_000] {
            let c = windowed(gross, 2_500);
            let (out, fees) = c.quote_cross(&g).unwrap();
            let (buy_out, buy_fees) = c.quote_buy(gross, &g).unwrap();
            assert_eq!(out, buy_out);
            assert_eq!(fees.gross_in, gross, "below the cap the whole batch is spent");
            assert_eq!((fees.net_in, fees.protocol, fees.creator, fees.insurance), (buy_fees.net_in, buy_fees.protocol, buy_fees.creator, buy_fees.insurance));
        }
    }

    #[test]
    fn cross_above_the_cap_buys_exactly_the_cap_and_spends_less() {
        let g = global();
        for (gross, cap_bps) in [(13_000_000_000u64, 2_500u16), (50_000_000_000, 2_500), (400_000_000_000, 2_500), (3_000_000_000, 1_000), (7_000_000_000, 2_500)] {
            let c = windowed(gross, cap_bps);
            let cap = opening_cap_tokens(cap_bps);
            let (out, fees) = c.quote_cross(&g).unwrap();
            assert_eq!(out, cap, "gross {gross}");
            assert!(fees.gross_in <= gross);
            assert_eq!(fees.gross_in, fees.net_in + fees.protocol + fees.creator + fees.insurance);
            // Fees match a normal buy of the same gross to within rounding.
            assert_eq!(fees.protocol, mul_bps(fees.gross_in, g.protocol_fee_bps).unwrap());
            assert_eq!(fees.creator, mul_bps(fees.gross_in, g.creator_fee_bps).unwrap());
            let mut after = c.clone();
            after.apply_cross(out, &fees, 400).unwrap();
            assert_eq!(after.virtual_tokens, INITIAL_VIRTUAL_TOKENS - cap, "the cap binds exactly");
        }
        // The 25% row: about 6.94 SOL spent.
        let (_, fees) = windowed(50_000_000_000, 2_500).quote_cross(&g).unwrap();
        assert!((fees.gross_in as f64 / 1e9 - 6.94).abs() < 0.01, "spent {}", fees.gross_in);
    }

    #[test]
    fn cross_opens_trading_and_restarts_price_history() {
        let g = global();
        let mut c = windowed(2_000_000_000, 2_500);
        c.batch_depositors = 3;
        // Some history from the window: an observation and an accumulator that would
        // otherwise average the launch price into the TWAP.
        c.accumulate(150);
        c.record_observation(150);
        let (out, fees) = c.quote_cross(&g).unwrap();
        c.apply_cross(out, &fees, 310).unwrap();
        assert_eq!(c.opening_status, OPENING_CROSSED);
        assert_eq!(c.opened_slot, 310);
        assert_eq!((c.batch_tokens_out, c.batch_spent_lamports), (out, 2_000_000_000));
        assert_eq!(c.real_sol, fees.net_in);
        assert_eq!(c.real_tokens, CURVE_SUPPLY - out);
        assert_eq!(c.creator_fees_owed + c.creator_fees_locked, fees.creator);
        assert_eq!(c.last_price_q64, c.spot_price_q64());
        assert_eq!((c.obs_count, c.obs_index, c.observations[0].slot, c.last_slot), (1, 0, 310, 310));
        assert!(c.last_price_q64 > fresh_curve().spot_price_q64());
        // The TWAP right after the cross, and over any window, is the post-cross spot.
        assert_eq!(c.twap_q64(310, 300), c.last_price_q64);
        assert_eq!(c.twap_q64(900, 300), c.last_price_q64);
    }

    /// Spent plus refund equals each deposit (to the lamport, before flooring); the sum of
    /// claims never exceeds what the cross bought or left; the dust is under one unit per
    /// depositor; fees match a normal buy of the same size.
    #[test]
    fn claims_split_the_batch_pro_rata_and_never_overpay() {
        let g = global();
        let cases: [&[u64]; 5] = [
            &[1_000_000_000],
            &[10_000_000, 10_000_000, 10_000_000],
            &[3_333_333_333, 1_000_000_007, 12_345_678_901, 10_000_000],
            &[40_000_000_000, 7, 999_999_999, 2_500_000_000, 10_000_001],
            &[500_000_000_000, 1_000_000_000],
        ];
        for (n, deps) in cases.iter().enumerate() {
            for cap_bps in [1_000u16, 2_500] {
                let gross: u64 = deps.iter().sum();
                let mut c = windowed(gross, cap_bps);
                c.batch_depositors = deps.len() as u64;
                let (out, fees) = c.quote_cross(&g).unwrap();
                c.apply_cross(out, &fees, 400).unwrap();
                let unspent = gross - c.batch_spent_lamports;
                let (mut tokens, mut refunds) = (0u64, 0u64);
                for &d in deps.iter() {
                    let (t, r) = claim_amounts(d, &c).unwrap();
                    // What this deposit spent (its share of the spend) plus its refund is the
                    // deposit, up to the floor.
                    let spent_share = (d as u128 * c.batch_spent_lamports as u128 / gross as u128) as u64;
                    assert!(d - spent_share - r <= 1, "case {n}: deposit {d}");
                    tokens += t;
                    refunds += r;
                }
                assert!(tokens <= c.batch_tokens_out && refunds <= unspent, "case {n}");
                let k = deps.len() as u64;
                assert!(c.batch_tokens_out - tokens < k, "case {n}: token dust {}", c.batch_tokens_out - tokens);
                assert!(unspent - refunds < k, "case {n}: lamport dust {}", unspent - refunds);
            }
        }
        // A claim never takes more than the whole batch.
        let mut c = windowed(1_000_000_000, 2_500);
        let (out, fees) = c.quote_cross(&g).unwrap();
        c.apply_cross(out, &fees, 400).unwrap();
        assert!(claim_amounts(1_000_000_001, &c).is_err());
        assert_eq!(claim_amounts(1_000_000_000, &c).unwrap(), (out, 0), "one depositor below the cap gets everything");
    }

    #[test]
    fn the_dev_share_stays_under_five_percent() {
        let g = global();
        let dev = 1_400_000_000; // close to the largest dev buy the fresh curve allows
        let (alone, _) = fresh_curve().quote_buy(dev, &g).unwrap();
        assert!(alone <= MAX_DEV_BUY_TOKENS);
        for others in [0u64, 10_000_000, 5_000_000_000, 100_000_000_000] {
            let mut c = windowed(dev + others, 2_500);
            let (out, fees) = c.quote_cross(&g).unwrap();
            c.apply_cross(out, &fees, 400).unwrap();
            let (t, _) = claim_amounts(dev, &c).unwrap();
            assert!(t <= alone && t <= MAX_DEV_BUY_TOKENS, "others {others}");
        }
    }

    #[test]
    fn cross_price_is_the_spot_right_after_the_cross() {
        let g = global();
        for (gross, cap_bps) in [(1u64, 2_500u16), (500_000_000, 2_500), (2_000_000_000, 2_500), (50_000_000_000, 2_500), (5_000_000_000, 1_000)] {
            let mut c = windowed(gross, cap_bps);
            assert_eq!(c.cross_price_q64(), initial_price_q64(), "before the cross");
            let (out, fees) = c.quote_cross(&g).unwrap();
            c.apply_cross(out, &fees, 400).unwrap();
            // Equal up to the 1-lamport rounding in x: far below one part in 10^9.
            let (a, b) = (c.cross_price_q64(), c.last_price_q64);
            let diff = a.abs_diff(b);
            assert!(diff * 1_000_000_000 <= b, "gross {gross}: {a} vs {b}");
            // Later trades move the spot, not the cross price.
            let before = c.cross_price_q64();
            let (o2, f2) = c.quote_buy(3_000_000_000, &g).unwrap();
            c.apply_buy(f2.net_in, o2, f2.creator, 500).unwrap();
            assert_eq!(c.cross_price_q64(), before);
            assert!(c.last_price_q64 > before);
        }
        let mut c = windowed(0, 2_500);
        let (out, fees) = c.quote_cross(&g).unwrap();
        c.apply_cross(out, &fees, 400).unwrap();
        assert_eq!(c.cross_price_q64(), initial_price_q64(), "an empty batch leaves the launch price");
        assert_eq!(fresh_curve().cross_price_q64(), initial_price_q64(), "no window");
    }

    #[test]
    fn trading_opens_at_creation_without_a_window_and_at_the_cross_with_one() {
        let mut c = fresh_curve();
        c.created_slot = 77;
        assert_eq!(c.trading_opened_slot(), 77, "opened_slot 0 on a resized curve");
        let g = global();
        let mut w = windowed(1_000_000_000, 2_500);
        w.created_slot = 5;
        let (out, fees) = w.quote_cross(&g).unwrap();
        w.apply_cross(out, &fees, 305).unwrap();
        assert_eq!(w.trading_opened_slot(), 305);
    }

    #[test]
    fn sells_pause_only_for_a_curve_that_opened_through_a_window() {
        // No window, which is also every curve from before the batch: never, whatever the slot
        // fields hold.
        let mut c = fresh_curve();
        for (created, opened) in [(0, 0), (1_000, 0), (1_000, 1_000)] {
            (c.created_slot, c.opened_slot) = (created, opened);
            for slot in [0, 1, 1_000, u64::MAX] {
                assert!(!c.sells_paused(slot), "created {created}, opened {opened}, slot {slot}");
            }
        }
        let g = global();
        let mut w = windowed(1_000_000_000, MAX_OPENING_CAP_BPS);
        assert!(w.sells_paused(u64::MAX), "not crossed yet");
        let (out, fees) = w.quote_cross(&g).unwrap();
        w.apply_cross(out, &fees, 305).unwrap();
        assert!(w.sells_paused(305) && w.sells_paused(305 + SELL_PAUSE_SLOTS - 1));
        assert!(!w.sells_paused(305 + SELL_PAUSE_SLOTS));
    }

    #[test]
    fn empty_cross_only_opens_trading() {
        let g = global();
        let mut c = windowed(0, 2_500);
        let (out, fees) = c.quote_cross(&g).unwrap();
        assert_eq!((out, fees.gross_in, fees.net_in, fees.protocol, fees.creator, fees.insurance), (0, 0, 0, 0, 0, 0));
        c.apply_cross(out, &fees, 305).unwrap();
        assert_eq!((c.opening_status, c.opened_slot), (OPENING_CROSSED, 305));
        assert_eq!((c.virtual_sol, c.virtual_tokens, c.real_sol), (INITIAL_VIRTUAL_SOL, INITIAL_VIRTUAL_TOKENS, 0));
        assert_eq!(c.last_price_q64, fresh_curve().spot_price_q64());
    }

    /// The dev deposit's 5% bound holds through the batch: at the batch's average price a
    /// deposit never gets more tokens than it would buying alone on the fresh curve.
    #[test]
    fn a_deposit_never_gets_more_than_buying_alone() {
        let g = global();
        let c = fresh_curve();
        let dev = 1_000_000_000u64;
        let (alone, _) = c.quote_buy(dev, &g).unwrap();
        for others in [0u64, 1, 10_000_000, 2_000_000_000, 12_000_000_000, 400_000_000_000] {
            let total = dev + others;
            let (mut out, _) = c.quote_buy(total, &g).unwrap();
            // When the cap binds, the batch buys exactly the cap and the share is pro-rata.
            out = out.min(opening_cap_tokens(DEFAULT_OPENING_CAP_BPS));
            let share = (out as u128 * dev as u128 / total as u128) as u64;
            assert!(share <= alone, "others {others}: share {share} > alone {alone}");
        }
    }


    // ---- F8: fee caps ----

    #[test]
    fn fee_caps_accept_the_configured_values_and_the_caps_but_nothing_above() {
        let raised = graduation_raised_lamports();
        #[cfg(not(feature = "devnet"))]
        {
            assert!((raised as f64 / 1e9 - 87.912).abs() < 0.01);
            assert!(check_fee_caps(20_000_000, 1_500_000_000).is_ok(), "mainnet values");
            assert_eq!(max_graduation_fee(raised), 2_000_000_000);
        }
        #[cfg(feature = "devnet")]
        {
            assert!(check_fee_caps(20_000_000, 50_000_000).is_ok(), "devnet values");
            assert_eq!(max_graduation_fee(raised), 100_000_000);
        }
        let max = max_graduation_fee(raised);
        assert!(check_fee_caps(MAX_LAUNCH_FEE_LAMPORTS, max).is_ok());
        assert!(check_fee_caps(0, 0).is_ok());
        assert!(check_fee_caps(MAX_LAUNCH_FEE_LAMPORTS + 1, 0).is_err());
        assert!(check_fee_caps(0, max + 1).is_err());
        assert!(check_fee_caps(0, raised - 1_000_000).is_err(), "a fee of nearly everything raised");
        assert!(check_fee_caps(0, u64::MAX).is_err());
    }

    #[test]
    fn migrate_leaves_the_pool_funded_at_the_max_fee() {
        let raised = graduation_raised_lamports();
        let max = max_graduation_fee(raised);
        let (fee, pool_sol) = graduation_split(max, raised).unwrap();
        assert_eq!(fee, max);
        assert_eq!(fee + POOL_CREATION_RESERVE + pool_sol, raised);
        assert!(pool_sol >= raised / 2, "the pool gets most of the raise: {pool_sol} of {raised}");
        // A stored fee above the cap (set before the caps existed) is clamped, not paid.
        let (fee, pool_sol) = graduation_split(raised - POOL_CREATION_RESERVE - 2_000_000, raised).unwrap();
        assert_eq!(fee, max);
        assert!(pool_sol > 0);
        // Same through an actual sell-out of a fresh curve.
        let mut c = fresh_curve();
        c.last_price_q64 = c.spot_price_q64();
        let (out, fees) = c.quote_buy(500 * 1_000_000_000, &global()).unwrap();
        c.apply_buy(fees.net_in, out, fees.creator, 1).unwrap();
        assert_eq!(c.real_tokens, 0);
        assert!(c.real_sol.abs_diff(raised) < 10, "real {} vs const {}", c.real_sol, raised);
        let (fee, pool_sol) = graduation_split(u64::MAX, c.real_sol).unwrap();
        assert_eq!(fee, max_graduation_fee(c.real_sol));
        assert!(pool_sol > 0 && fee <= c.real_sol / 10);
    }

    // ---- limit prices (PR 12) ----

    #[test]
    fn limit_grid_runs_from_1_015x_to_1_48x_and_the_top_never_binds() {
        assert_eq!(OPENING_LIMIT_STEPS, 32);
        assert_eq!(opening_limit_bps(0), 10_150);
        assert_eq!(opening_limit_bps(OPENING_NO_LIMIT_STEP), 14_800);
        for s in 1..OPENING_LIMIT_STEPS as u8 {
            assert_eq!(opening_limit_bps(s) - opening_limit_bps(s - 1), OPENING_LIMIT_STEP_BPS);
        }
        // The highest average any batch can pay is the price of the largest cap: on
        // x * y = k that is y0 / (y0 - cap) times the launch price, about 1.229x for 25%.
        let worst = (INITIAL_VIRTUAL_TOKENS as u128) * BPS as u128 / (INITIAL_VIRTUAL_TOKENS - opening_cap_tokens(MAX_OPENING_CAP_BPS)) as u128;
        assert!(worst < opening_limit_bps(OPENING_NO_LIMIT_STEP) as u128, "worst {worst} bps");
        let c = windowed(1_000 * 1_000_000_000, MAX_OPENING_CAP_BPS);
        let g = global();
        let (_, cap_fees) = c.quote_cross(&g).unwrap();
        assert!(c.limit_gross(OPENING_NO_LIMIT_STEP as usize, &g) > cap_fees.gross_in, "the top step's budget passes the cap's cost");
    }

    #[test]
    fn limit_budget_keeps_the_average_at_or_under_the_limit() {
        let g = global();
        let c = fresh_curve();
        for step in 0..OPENING_LIMIT_STEPS {
            let gross = c.limit_gross(step, &g);
            let (out, fees) = c.quote_buy(gross, &g).unwrap();
            // net / out <= L * x0 / y0, to one raw token.
            let lhs = (fees.net_in as u128) * (INITIAL_VIRTUAL_TOKENS as u128) * BPS as u128;
            let rhs = (opening_limit_bps(step as u8) as u128) * (INITIAL_VIRTUAL_SOL as u128) * (out as u128 + 1);
            assert!(lhs <= rhs, "step {step}");
            // And it is the largest such gross: a tenth of a percent more passes the limit.
            let more = gross + gross / 1_000 + 2;
            let (out2, f2) = c.quote_buy(more, &g).unwrap();
            let lhs2 = (f2.net_in as u128) * (INITIAL_VIRTUAL_TOKENS as u128) * BPS as u128;
            let rhs2 = (opening_limit_bps(step as u8) as u128) * (INITIAL_VIRTUAL_SOL as u128) * (out2 as u128);
            assert!(lhs2 > rhs2, "step {step}: budget not tight");
        }
    }

    fn with_steps(steps: &[(u8, u64)], cap_bps: u16) -> Curve {
        let mut c = windowed(0, cap_bps);
        for &(step, lamports) in steps {
            c.batch_step_lamports[step as usize] += lamports;
            c.batch_gross_lamports += lamports;
        }
        c
    }

    #[test]
    fn with_every_deposit_at_one_step_the_cross_is_the_plain_batch() {
        // All at the top step, or unassigned (a curve resized mid-window): the same cross.
        let g = global();
        for gross in [5_000_000_000u64, 50_000_000_000] {
            let plain = windowed(gross, MAX_OPENING_CAP_BPS);
            let top = with_steps(&[(OPENING_NO_LIMIT_STEP, gross)], MAX_OPENING_CAP_BPS);
            let (a, fa) = plain.quote_cross(&g).unwrap();
            let (b, fb) = top.quote_cross(&g).unwrap();
            assert_eq!((a, fa.gross_in, fa.net_in), (b, fb.gross_in, fb.net_in));
        }
    }

    #[test]
    fn steps_fill_from_the_top_the_marginal_one_pro_rata() {
        let g = global();
        let sol = 1_000_000_000u64;
        // 1 SOL no limit, 3 SOL at 1.06x, 1 SOL at 1.015x, 25% cap (6.9 SOL) far away.
        let mut c = with_steps(&[(OPENING_NO_LIMIT_STEP, sol), (3, 3 * sol), (0, sol)], MAX_OPENING_CAP_BPS);
        let budget = c.cross_budget(&g);
        assert_eq!(budget, c.limit_gross(3, &g), "the 1.06x limit binds");
        let (out, fees) = c.quote_cross(&g).unwrap();
        assert_eq!(fees.gross_in, budget);
        c.apply_cross(out, &fees, 10).unwrap();
        let (m, filled) = c.cross_marginal();
        assert_eq!((m, filled), (3, budget - sol));
        let (t_top, r_top) = claim_amounts_at(sol, OPENING_NO_LIMIT_STEP, &c).unwrap();
        let (t_mid, r_mid) = claim_amounts_at(3 * sol, 3, &c).unwrap();
        let (t_low, r_low) = claim_amounts_at(sol, 0, &c).unwrap();
        assert_eq!(r_top, 0);
        assert_eq!((t_low, r_low), (0, sol));
        assert!(t_mid > 0 && r_mid == 3 * sol - filled);
        // One price: tokens per lamport spent are the same for the full and the partial fill.
        let top_rate = t_top as f64 / sol as f64;
        let mid_rate = t_mid as f64 / filled as f64;
        assert!((top_rate / mid_rate - 1.0).abs() < 1e-9);
        assert!(t_top + t_mid <= out && out - (t_top + t_mid) < 3);
        // A step with a limit below what the steps above already pay gets nothing; with
        // enough room the low step joins too.
        let roomy = with_steps(&[(OPENING_NO_LIMIT_STEP, sol / 10), (0, sol)], MAX_OPENING_CAP_BPS);
        assert_eq!(roomy.cross_budget(&g), roomy.limit_gross(0, &g));
    }

    #[test]
    fn the_cap_cuts_the_top_steps_last() {
        let g = global();
        let sol = 1_000_000_000u64;
        // 10% cap costs about 2.44 SOL. 2 SOL no limit, 5 SOL at the 1.18x step (whose
        // budget is past the cap): the cap leaves the no-limit deposits whole.
        let mut c = with_steps(&[(OPENING_NO_LIMIT_STEP, 2 * sol), (11, 5 * sol)], MIN_OPENING_CAP_BPS);
        let (out, fees) = c.quote_cross(&g).unwrap();
        assert_eq!(out, c.batch_cap_tokens);
        c.apply_cross(out, &fees, 10).unwrap();
        let (m, filled) = c.cross_marginal();
        assert_eq!((m, filled), (11, fees.gross_in - 2 * sol));
        assert_eq!(claim_amounts_at(2 * sol, OPENING_NO_LIMIT_STEP, &c).unwrap().1, 0);
        // And past the cap with the top alone: everyone at the top is cut pro rata.
        let mut d = with_steps(&[(OPENING_NO_LIMIT_STEP, 5 * sol), (11, 5 * sol)], MIN_OPENING_CAP_BPS);
        let (out, fees) = d.quote_cross(&g).unwrap();
        d.apply_cross(out, &fees, 10).unwrap();
        assert_eq!(d.cross_marginal(), (OPENING_NO_LIMIT_STEP, fees.gross_in));
        assert_eq!(claim_amounts_at(5 * sol, 11, &d).unwrap(), (0, 5 * sol));
    }

    #[test]
    fn claims_check_the_step() {
        let c = with_steps(&[(OPENING_NO_LIMIT_STEP, 1_000_000_000)], MAX_OPENING_CAP_BPS);
        assert!(claim_amounts_at(1, 32, &c).is_err());
        assert!(claim_amounts_at(1, 5, &c).is_err(), "nothing booked at that step");
        assert!(claim_amounts_at(1_000_000_001, OPENING_NO_LIMIT_STEP, &c).is_err());
    }

    // ---- F12: reserve ----

    #[test]
    fn reserve_covers_raydiums_current_fee_and_refuses_a_higher_one() {
        // First 44 bytes of the live devnet AmmConfig (create_pool_fee = 0.15 SOL).
        let hex = "daf42168cbcb2b6ffd000000c409000000000000c0d4010000000000409c00000000000080d1f00800000000";
        let data: Vec<u8> = (0..hex.len() / 2).map(|i| u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).unwrap()).collect();
        assert_eq!(raydium_create_pool_fee(&data), Some(150_000_000));
        assert_eq!(raydium_create_pool_fee(&data[..43]), None, "short data");
        assert!(reserve_covers_raydium(150_000_000));
        assert!(reserve_covers_raydium(POOL_CREATION_RESERVE - RAYDIUM_RENT_ALLOWANCE));
        assert!(!reserve_covers_raydium(POOL_CREATION_RESERVE - RAYDIUM_RENT_ALLOWANCE + 1));
        assert!(!reserve_covers_raydium(u64::MAX));
    }

    // ---- last buy never charges more than offered ----

    #[test]
    fn final_buy_never_charges_more_than_offered() {
        let g = global();
        let mut checked = 0;
        // Several pre-sales, so the finishing buy lands on different roundings.
        for first_buy in [80_000_000_000u64, 85_123_456_789, 70_000_000_001, 86_500_000_000, 87_000_000_000] {
            let mut c = fresh_curve();
            c.last_price_q64 = c.spot_price_q64();
            let (out, fees) = c.quote_buy(first_buy, &g).unwrap();
            c.apply_buy(fees.net_in, out, fees.creator, 1).unwrap();
            // What it costs to buy out the rest, then offers on both sides of that.
            let (rest, f) = c.quote_buy(500 * 1_000_000_000, &g).unwrap();
            assert_eq!(rest, c.real_tokens);
            for offer in f.gross_in.saturating_sub(300)..f.gross_in + 300 {
                let (out, q) = c.quote_buy(offer, &g).unwrap();
                assert!(q.gross_in <= offer, "charged {} for an offer of {offer}", q.gross_in);
                assert_eq!(q.protocol + q.creator + q.insurance + q.net_in, q.gross_in, "fees add up");
                if out == rest { assert!(q.gross_in <= f.gross_in); checked += 1; }
            }
        }
        assert!(checked > 100, "the sweep must include finishing buys: {checked}");
    }
}
