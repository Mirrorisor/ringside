//! # ringside_private_perps (DEVNET PILOT ONLY: not for mainnet, see docs/TRUST.md)
//!
//! A perps market whose positions are encrypted on chain and liquidated
//! privately by the Arcium MPC cluster. See `private/INTERFACE.md`,
//! `private/docs/ARCHITECTURE.md` and `private/docs/TRUST.md`.
//!
//! * The numbers are specified by `ringside_private_math` (plaintext spec);
//!   the circuits in `private/encrypted-ixs` mirror it and are tested against it.
//! * One MPC op is in flight per market (`busy`), because every op reads and
//!   rewrites the encrypted market book.
//! * Callbacks apply the MPC output as is: every circuit gets the public mark,
//!   index and vault captured at queue time, so no later mark move can make a
//!   callback fail (red-team RT-04). A callback that is not for the pending
//!   computation is ignored, and a stuck op can be cancelled (`cancel_stale`).
//! * Every account-writing op stores a SHA3 commitment to the new private
//!   state, and the owner receives the opening encrypted to their view key, so
//!   owners can exit without MPC in escape mode (crypto review H-4).
use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};
use arcium_anchor::prelude::*;
use arcium_client::idl::arcium::types::CallbackAccount;
use ringside_private_math::{self as spec, rules};

const COMP_DEF_OFFSET_INIT_BOOK: u32 = comp_def_offset("init_book");
const COMP_DEF_OFFSET_INIT_ACCOUNT: u32 = comp_def_offset("init_account");
const COMP_DEF_OFFSET_DEPOSIT: u32 = comp_def_offset("deposit");
const COMP_DEF_OFFSET_WITHDRAW: u32 = comp_def_offset("withdraw");
const COMP_DEF_OFFSET_OPEN_POSITION: u32 = comp_def_offset("open_position");
const COMP_DEF_OFFSET_CLOSE_POSITION: u32 = comp_def_offset("close_position");
const COMP_DEF_OFFSET_LIQUIDATE: u32 = comp_def_offset("liquidate");
const COMP_DEF_OFFSET_REFRESH_VIEW: u32 = comp_def_offset("refresh_view");
const COMP_DEF_OFFSET_LP_WITHDRAW_CHECK: u32 = comp_def_offset("lp_withdraw_check");

pub const SEED_MARKET: &[u8] = b"pmarket";
pub const SEED_VAULT: &[u8] = b"pvault";
pub const SEED_ACCOUNT: &[u8] = b"pacct";
pub const SEED_NONCE: &[u8] = b"pnonce";
pub const SEED_REWARD: &[u8] = b"preward";

/// Byte offsets of MXE ciphertexts read by the MPC nodes (after the 8-byte discriminator + 16-byte nonce).
pub const CT_OFFSET: u32 = 8 + 16;
pub const ACCT_CT_LEN: u32 = 32 * 3;
pub const BOOK_CT_LEN: u32 = 32 * 4;

pub const MODE_NORMAL: u8 = 0;
pub const MODE_REDUCE_ONLY: u8 = 1;
pub const MODE_ESCAPE: u8 = 2;

pub const KIND_INIT_BOOK: u8 = 0;
pub const KIND_OPEN_ACCOUNT: u8 = 1;
pub const KIND_DEPOSIT: u8 = 2;
pub const KIND_WITHDRAW: u8 = 3;
pub const KIND_OPEN: u8 = 4;
pub const KIND_CLOSE: u8 = 5;
pub const KIND_LIQUIDATE: u8 = 6;
pub const KIND_LP_WITHDRAW: u8 = 7;
pub const KIND_REFRESH: u8 = 8;

declare_id!("FcX9EeStutiQa63KGzp2VVUFv9L6CVa3CjxMqboebsMF");

// ---------------------------------------------------------------- tags

fn sha3_16(parts: &[&[u8]]) -> u128 {
    use sha3::{Digest, Sha3_256};
    let mut h = Sha3_256::new();
    for p in parts {
        h.update(p);
    }
    let d: [u8; 32] = h.finalize().into();
    u128::from_le_bytes(d[0..16].try_into().unwrap())
}
/// Anti-replay binding the order ciphertext must carry (crypto H-1).
pub fn binding_tag(market: &Pubkey, account: &Pubkey, owner: &Pubkey, seq: u64) -> u128 {
    sha3_16(&[b"ringside/open/v1", crate::ID.as_ref(), market.as_ref(), account.as_ref(), owner.as_ref(), &seq.to_le_bytes()])
}
pub fn commit_tag(account: &Pubkey, seq: u64) -> u128 {
    sha3_16(&[b"ringside/commit/v1", crate::ID.as_ref(), account.as_ref(), &seq.to_le_bytes()])
}
/// Nonce for the owner-view output of op `seq`: distinct per (account, seq), so a view key never reuses a nonce.
pub fn view_nonce(account: &Pubkey, seq: u64) -> u128 {
    sha3_16(&[b"ringside/view/v1", crate::ID.as_ref(), account.as_ref(), &seq.to_le_bytes()])
}

#[arcium_program]
pub mod ringside_private_perps {
    use super::*;

    pub fn init_init_book_comp_def(ctx: Context<InitInitBookCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, None)?;
        Ok(())
    }
    pub fn init_init_account_comp_def(ctx: Context<InitInitAccountCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, None)?;
        Ok(())
    }
    pub fn init_deposit_comp_def(ctx: Context<InitDepositCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, None)?;
        Ok(())
    }
    pub fn init_withdraw_comp_def(ctx: Context<InitWithdrawCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, None)?;
        Ok(())
    }
    pub fn init_open_position_comp_def(ctx: Context<InitOpenPositionCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, None)?;
        Ok(())
    }
    pub fn init_close_position_comp_def(ctx: Context<InitClosePositionCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, None)?;
        Ok(())
    }
    pub fn init_liquidate_comp_def(ctx: Context<InitLiquidateCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, None)?;
        Ok(())
    }
    pub fn init_refresh_view_comp_def(ctx: Context<InitRefreshViewCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, None)?;
        Ok(())
    }
    pub fn init_lp_withdraw_check_comp_def(ctx: Context<InitLpWithdrawCheckCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, None)?;
        Ok(())
    }

    // ------------------------------------------------------------ admin

    #[allow(clippy::too_many_arguments)]
    pub fn create_market(
        ctx: Context<CreateMarket>,
        id: u32,
        max_leverage: u64,
        max_qty: u64,
        max_positions: u64,
        maintenance_bps: u64,
        liq_fee: u64,
        partial_liq: bool,
        deposit_unit: u64,
        min_private_positions: u64,
        oi_insurance_mult_bps: u64,
        timing: MarketTiming,
    ) -> Result<()> {
        let p = spec::Params { max_leverage, max_qty, max_positions, maintenance_bps, liq_fee, partial_liq };
        require!(rules::params_ok(&p), PErr::BadParams);
        require!(deposit_unit > 0 && timing.stall_slots > 0 && timing.escape_window_slots > 0, PErr::BadParams);
        let m = &mut ctx.accounts.market;
        m.ct_version = spec::CT_VERSION;
        m.authority = ctx.accounts.authority.key();
        m.id = id;
        m.mint = ctx.accounts.mint.key();
        m.vault = ctx.accounts.vault.key();
        m.max_leverage = max_leverage;
        m.max_qty = max_qty;
        m.max_positions = max_positions;
        m.maintenance_bps = maintenance_bps;
        m.liq_fee = liq_fee;
        m.partial_liq = partial_liq;
        m.deposit_unit = deposit_unit;
        m.min_private_positions = min_private_positions;
        m.oi_insurance_mult_bps = oi_insurance_mult_bps;
        m.timing = timing;
        m.bump = ctx.bumps.market;
        m.vault_bump = ctx.bumps.vault;
        Ok(())
    }

    /// Oracle stand-in (PR #8's mark/funding crank in the real product). Bounds-checked (red-team P-3).
    pub fn set_mark(ctx: Context<AuthMarket>, mark: u128, index: i128) -> Result<()> {
        let m = &mut ctx.accounts.market;
        require!(m.mode != MODE_ESCAPE, PErr::EscapeMode);
        require!(rules::mark_ok(mark, index), PErr::BadMark);
        m.mark = mark;
        m.index = index;
        m.mark_slot = Clock::get()?.slot;
        Ok(())
    }

    /// Clear reduce-only (not escape: escape is final).
    pub fn set_mode(ctx: Context<AuthMarket>, mode: u8) -> Result<()> {
        let m = &mut ctx.accounts.market;
        require!(m.mode != MODE_ESCAPE && mode != MODE_ESCAPE && mode <= MODE_REDUCE_ONLY, PErr::EscapeMode);
        m.mode = mode;
        Ok(())
    }

    pub fn lp_deposit(ctx: Context<LpDeposit>, amount: u64) -> Result<()> {
        let m = &mut ctx.accounts.market;
        require!(m.mode != MODE_ESCAPE, PErr::EscapeMode);
        require!(amount > 0, PErr::BadAmount);
        token::transfer(
            CpiContext::new(ctx.accounts.token_program.key(), Transfer {
                from: ctx.accounts.payer_token.to_account_info(),
                to: ctx.accounts.vault.to_account_info(),
                authority: ctx.accounts.authority.to_account_info(),
            }),
            amount,
        )?;
        m.vault_free = m.vault_free.checked_add(amount).ok_or(PErr::Overflow)?;
        m.lp_capital += amount as i128;
        Ok(())
    }

    // ------------------------------------------------------------ MPC ops (queue)

    pub fn init_book(ctx: Context<InitBook>, computation_offset: u64) -> Result<()> {
        let m = &mut ctx.accounts.market;
        require_keys_eq!(m.authority, ctx.accounts.payer.key(), PErr::NotAuthority);
        require!(!m.book_ready, PErr::AlreadyInit);
        begin(m, KIND_INIT_BOOK, Pubkey::default(), ctx.accounts.computation_account.key())?;
        let args = ArgBuilder::new().plaintext_u32(m.id).build();
        let cb = InitBookCallback::callback_ix(computation_offset, &ctx.accounts.mxe_account, &[cb_acc(m.key())])?;
        ctx.accounts.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        queue_computation(ctx.accounts, computation_offset, args, vec![cb], 1, 0, 0)?;
        Ok(())
    }

    /// Create a trader account with a first deposit. `account_id` should be random
    /// (not sequential) and `view_pubkey` a fresh x25519 key for this account only.
    pub fn open_account(ctx: Context<OpenAccount>, computation_offset: u64, account_id: u64, view_pubkey: [u8; 32], amount: u64) -> Result<()> {
        let now = Clock::get()?.slot;
        {
            let m = &ctx.accounts.market;
            require!(m.book_ready, PErr::NotInit);
            require!(m.mode == MODE_NORMAL, PErr::ReduceOnly);
            require!(rules::amount_ok(amount, m.deposit_unit), PErr::BadAmount);
        }
        token::transfer(
            CpiContext::new(ctx.accounts.token_program.key(), Transfer {
                from: ctx.accounts.payer_token.to_account_info(),
                to: ctx.accounts.vault.to_account_info(),
                authority: ctx.accounts.payer.to_account_info(),
            }),
            amount,
        )?;
        let akey = ctx.accounts.account.key();
        let a = &mut ctx.accounts.account;
        a.ct_version = spec::CT_VERSION;
        a.owner = ctx.accounts.payer.key();
        a.market = ctx.accounts.market.key();
        a.account_id = account_id;
        a.view_pubkey = view_pubkey;
        a.bump = ctx.bumps.account;
        a.pending_deposit = amount;
        let seq = next_seq(a);
        let m = &mut ctx.accounts.market;
        m.vault_free = m.vault_free.checked_add(amount).ok_or(PErr::Overflow)?;
        m.n_accounts += 1;
        begin(m, KIND_OPEN_ACCOUNT, akey, ctx.accounts.computation_account.key())?;
        let _ = now;
        let args = ArgBuilder::new()
            .plaintext_u128(m.book_nonce)
            .account(m.key(), CT_OFFSET, BOOK_CT_LEN)
            .x25519_pubkey(view_pubkey)
            .plaintext_u128(view_nonce(&akey, seq))
            .plaintext_u64(amount)
            .plaintext_u128(commit_tag(&akey, seq))
            .build();
        let cb = InitAccountCallback::callback_ix(computation_offset, &ctx.accounts.mxe_account, &[cb_acc(m.key()), cb_acc(akey)])?;
        ctx.accounts.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        queue_computation(ctx.accounts, computation_offset, args, vec![cb], 1, 0, 0)?;
        Ok(())
    }

    pub fn deposit(ctx: Context<Deposit>, computation_offset: u64, amount: u64) -> Result<()> {
        {
            let m = &ctx.accounts.market;
            require!(m.mode == MODE_NORMAL, PErr::ReduceOnly);
            require!(rules::amount_ok(amount, m.deposit_unit), PErr::BadAmount);
        }
        token::transfer(
            CpiContext::new(ctx.accounts.token_program.key(), Transfer {
                from: ctx.accounts.payer_token.to_account_info(),
                to: ctx.accounts.vault.to_account_info(),
                authority: ctx.accounts.payer.to_account_info(),
            }),
            amount,
        )?;
        let akey = ctx.accounts.account.key();
        let a = &mut ctx.accounts.account;
        a.pending_deposit = amount;
        let seq = next_seq(a);
        let (nonce, view_pk) = (a.nonce, a.view_pubkey);
        let m = &mut ctx.accounts.market;
        m.vault_free = m.vault_free.checked_add(amount).ok_or(PErr::Overflow)?;
        begin(m, KIND_DEPOSIT, akey, ctx.accounts.computation_account.key())?;
        let args = ArgBuilder::new()
            .plaintext_u128(nonce)
            .account(akey, CT_OFFSET, ACCT_CT_LEN)
            .plaintext_u128(m.book_nonce)
            .account(m.key(), CT_OFFSET, BOOK_CT_LEN)
            .x25519_pubkey(view_pk)
            .plaintext_u128(view_nonce(&akey, seq))
            .plaintext_u64(amount)
            .plaintext_u128(commit_tag(&akey, seq))
            .build();
        let cb = DepositCallback::callback_ix(computation_offset, &ctx.accounts.mxe_account, &[cb_acc(m.key()), cb_acc(akey)])?;
        ctx.accounts.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        queue_computation(ctx.accounts, computation_offset, args, vec![cb], 1, 0, 0)?;
        Ok(())
    }

    pub fn withdraw(ctx: Context<Withdraw>, computation_offset: u64, amount: u64) -> Result<()> {
        let now = Clock::get()?.slot;
        let akey = ctx.accounts.account.key();
        {
            let m = &ctx.accounts.market;
            require!(m.mode != MODE_ESCAPE, PErr::EscapeMode);
            require!(rules::amount_ok(amount, m.deposit_unit), PErr::BadAmount);
            let _ = now;
        }
        let a = &mut ctx.accounts.account;
        a.pending_amount = amount;
        let seq = next_seq(a);
        let (nonce, view_pk) = (a.nonce, a.view_pubkey);
        let m = &mut ctx.accounts.market;
        begin(m, KIND_WITHDRAW, akey, ctx.accounts.computation_account.key())?;
        let args = ArgBuilder::new()
            .plaintext_u128(nonce)
            .account(akey, CT_OFFSET, ACCT_CT_LEN)
            .plaintext_u128(m.book_nonce)
            .account(m.key(), CT_OFFSET, BOOK_CT_LEN)
            .x25519_pubkey(view_pk)
            .plaintext_u128(view_nonce(&akey, seq))
            .plaintext_u64(amount)
            .plaintext_u64(m.vault_free)
            .plaintext_u128(commit_tag(&akey, seq))
            .build();
        let cb = WithdrawCallback::callback_ix(computation_offset, &ctx.accounts.mxe_account, &[cb_acc(m.key()), cb_acc(akey)])?;
        ctx.accounts.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        queue_computation(ctx.accounts, computation_offset, args, vec![cb], 1, 0, 0)?;
        Ok(())
    }

    /// Open a position. `order_ct` = Enc<Shared>{side: u8, qty: u64, collateral: u64, binding: u128}
    /// under `x25519(fresh client secret, MXE key)` with `client_nonce`; binding = `binding_tag(market, account, owner, account.seq)`.
    pub fn open_position(ctx: Context<OpenPosition>, computation_offset: u64, client_pubkey: [u8; 32], client_nonce: u128, order_ct: [[u8; 32]; 4]) -> Result<()> {
        let now = Clock::get()?.slot;
        let akey = ctx.accounts.account.key();
        let owner = ctx.accounts.payer.key();
        {
            let m = &ctx.accounts.market;
            require!(m.mode == MODE_NORMAL, PErr::ReduceOnly);
            require!(rules::mark_fresh(now, m.mark_slot, m.timing.max_mark_age_slots), PErr::StaleMark);
            require!(rules::open_allowed(m.n_open, m.max_positions), PErr::MarketFull);
            require!(rules::oi_within_insurance(m.n_open, m.max_qty, m.mark, m.lp_capital, m.oi_insurance_mult_bps), PErr::InsuranceCap);
        }
        ctx.accounts.nonce_guard.bump = ctx.bumps.nonce_guard;
        let mkey = ctx.accounts.market.key();
        let a = &mut ctx.accounts.account;
        let seq = next_seq(a);
        let (nonce, view_pk) = (a.nonce, a.view_pubkey);
        let m = &mut ctx.accounts.market;
        m.pending_mark = m.mark;
        m.pending_index = m.index;
        begin(m, KIND_OPEN, akey, ctx.accounts.computation_account.key())?;
        let args = ArgBuilder::new()
            .plaintext_u128(nonce)
            .account(akey, CT_OFFSET, ACCT_CT_LEN)
            .plaintext_u128(m.book_nonce)
            .account(mkey, CT_OFFSET, BOOK_CT_LEN)
            .x25519_pubkey(client_pubkey)
            .plaintext_u128(client_nonce)
            .encrypted_u8(order_ct[0])
            .encrypted_u64(order_ct[1])
            .encrypted_u64(order_ct[2])
            .encrypted_u128(order_ct[3])
            .x25519_pubkey(view_pk)
            .plaintext_u128(view_nonce(&akey, seq))
            .plaintext_u128(m.mark)
            .plaintext_i128(m.index)
            .plaintext_u64(m.max_leverage)
            .plaintext_u64(m.max_qty)
            .plaintext_u128(binding_tag(&mkey, &akey, &owner, seq))
            .plaintext_u128(commit_tag(&akey, seq))
            .build();
        let cb = OpenPositionCallback::callback_ix(computation_offset, &ctx.accounts.mxe_account, &[cb_acc(mkey), cb_acc(akey)])?;
        ctx.accounts.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        queue_computation(ctx.accounts, computation_offset, args, vec![cb], 1, 0, 0)?;
        Ok(())
    }

    pub fn close_position(ctx: Context<ClosePosition>, computation_offset: u64) -> Result<()> {
        let now = Clock::get()?.slot;
        let akey = ctx.accounts.account.key();
        {
            let m = &ctx.accounts.market;
            require!(m.mode != MODE_ESCAPE, PErr::EscapeMode);
            require!(rules::mark_fresh(now, m.mark_slot, m.timing.max_mark_age_slots), PErr::StaleMark);
        }
        let a = &mut ctx.accounts.account;
        require!(a.has_position, PErr::NoPosition);
        let seq = next_seq(a);
        let (nonce, view_pk, basis) = (a.nonce, a.view_pubkey, a.basis);
        let m = &mut ctx.accounts.market;
        begin(m, KIND_CLOSE, akey, ctx.accounts.computation_account.key())?;
        let args = ArgBuilder::new()
            .plaintext_u128(nonce)
            .account(akey, CT_OFFSET, ACCT_CT_LEN)
            .plaintext_u128(m.book_nonce)
            .account(m.key(), CT_OFFSET, BOOK_CT_LEN)
            .x25519_pubkey(view_pk)
            .plaintext_u128(view_nonce(&akey, seq))
            .plaintext_i128(basis)
            .plaintext_u128(m.mark)
            .plaintext_i128(m.index)
            .plaintext_u64(m.vault_free)
            .plaintext_u128(commit_tag(&akey, seq))
            .build();
        let cb = ClosePositionCallback::callback_ix(computation_offset, &ctx.accounts.mxe_account, &[cb_acc(m.key()), cb_acc(akey)])?;
        ctx.accounts.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        queue_computation(ctx.accounts, computation_offset, args, vec![cb], 1, 0, 0)?;
        Ok(())
    }

    /// Permissionless private liquidation check. At most one check per account per
    /// mark update (red-team RT-05: "healthy" answers can't be farmed at one mark).
    pub fn liquidate(ctx: Context<Liquidate>, computation_offset: u64) -> Result<()> {
        let now = Clock::get()?.slot;
        let akey = ctx.accounts.account.key();
        let liquidator = ctx.accounts.payer.key();
        {
            let m = &ctx.accounts.market;
            require!(m.mode != MODE_ESCAPE, PErr::EscapeMode);
            require!(rules::mark_fresh(now, m.mark_slot, m.timing.max_mark_age_slots), PErr::StaleMark);
        }
        let mark_slot = ctx.accounts.market.mark_slot;
        let r = &mut ctx.accounts.reward;
        if r.market == Pubkey::default() {
            r.market = ctx.accounts.market.key();
            r.liquidator = liquidator;
            r.bump = ctx.bumps.reward;
        }
        let rkey = r.key();
        let a = &mut ctx.accounts.account;
        require!(a.has_position, PErr::NoPosition);
        require!(rules::liq_check_allowed(mark_slot, a.last_liq_mark_slot), PErr::CheckedAtThisMark);
        a.last_liq_mark_slot = mark_slot;
        let seq = next_seq(a);
        let (nonce, view_pk, basis) = (a.nonce, a.view_pubkey, a.basis);
        let m = &mut ctx.accounts.market;
        begin(m, KIND_LIQUIDATE, akey, ctx.accounts.computation_account.key())?;
        let args = ArgBuilder::new()
            .plaintext_u128(nonce)
            .account(akey, CT_OFFSET, ACCT_CT_LEN)
            .plaintext_u128(m.book_nonce)
            .account(m.key(), CT_OFFSET, BOOK_CT_LEN)
            .x25519_pubkey(view_pk)
            .plaintext_u128(view_nonce(&akey, seq))
            .plaintext_i128(basis)
            .plaintext_u128(m.mark)
            .plaintext_i128(m.index)
            .plaintext_u64(m.vault_free)
            .plaintext_u64(m.maintenance_bps)
            .plaintext_u64(m.liq_fee)
            .plaintext_bool(m.partial_liq)
            .plaintext_u128(commit_tag(&akey, seq))
            .build();
        let cb = LiquidateCallback::callback_ix(computation_offset, &ctx.accounts.mxe_account, &[cb_acc(m.key()), cb_acc(akey), cb_acc(rkey)])?;
        ctx.accounts.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        queue_computation(ctx.accounts, computation_offset, args, vec![cb], 1, 0, 0)?;
        Ok(())
    }

    /// Reveal-to-owner: re-encrypt the live account to a (new) view key.
    pub fn refresh_view(ctx: Context<RefreshView>, computation_offset: u64, new_view_pubkey: [u8; 32]) -> Result<()> {
        let akey = ctx.accounts.account.key();
        require!(ctx.accounts.market.mode != MODE_ESCAPE, PErr::EscapeMode);
        let a = &mut ctx.accounts.account;
        a.view_pubkey = new_view_pubkey;
        let seq = next_seq(a);
        let nonce = a.nonce;
        let m = &mut ctx.accounts.market;
        begin(m, KIND_REFRESH, akey, ctx.accounts.computation_account.key())?;
        let args = ArgBuilder::new()
            .plaintext_u128(nonce)
            .account(akey, CT_OFFSET, ACCT_CT_LEN)
            .x25519_pubkey(new_view_pubkey)
            .plaintext_u128(view_nonce(&akey, seq))
            .plaintext_u128(commit_tag(&akey, seq))
            .build();
        let cb = RefreshViewCallback::callback_ix(computation_offset, &ctx.accounts.mxe_account, &[cb_acc(m.key()), cb_acc(akey)])?;
        ctx.accounts.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        queue_computation(ctx.accounts, computation_offset, args, vec![cb], 1, 0, 0)?;
        Ok(())
    }

    /// LP withdrawal, checked privately against liabilities + traders' open profit.
    /// One attempt per `lp_cooldown_slots` (red-team P-1).
    pub fn lp_withdraw(ctx: Context<LpWithdraw>, computation_offset: u64, amount: u64) -> Result<()> {
        let now = Clock::get()?.slot;
        let m = &mut ctx.accounts.market;
        require_keys_eq!(m.authority, ctx.accounts.payer.key(), PErr::NotAuthority);
        require!(m.mode != MODE_ESCAPE, PErr::EscapeMode);
        require!(rules::mark_fresh(now, m.mark_slot, m.timing.max_mark_age_slots), PErr::StaleMark);
        require!(rules::lp_withdraw_allowed(now, m.last_lp_attempt_slot, m.timing.lp_cooldown_slots), PErr::Cooldown);
        require!(amount > 0, PErr::BadAmount);
        m.last_lp_attempt_slot = now;
        m.pending_amount = amount;
        begin(m, KIND_LP_WITHDRAW, Pubkey::default(), ctx.accounts.computation_account.key())?;
        let args = ArgBuilder::new()
            .plaintext_u128(m.book_nonce)
            .account(m.key(), CT_OFFSET, BOOK_CT_LEN)
            .plaintext_u128(m.mark)
            .plaintext_i128(m.index)
            .plaintext_u64(m.vault_free)
            .plaintext_u64(amount)
            .build();
        let cb = LpWithdrawCheckCallback::callback_ix(computation_offset, &ctx.accounts.mxe_account, &[cb_acc(m.key())])?;
        ctx.accounts.sign_pda_account.bump = ctx.bumps.sign_pda_account;
        queue_computation(ctx.accounts, computation_offset, args, vec![cb], 1, 0, 0)?;
        Ok(())
    }

    // ------------------------------------------------------------ callbacks

    #[arcium_callback(encrypted_ix = "init_book")]
    pub fn init_book_callback(ctx: Context<InitBookCallback>, output: SignedComputationOutputs<InitBookOutput>) -> Result<()> {
        let m = &mut ctx.accounts.market;
        if !finish(m, &ctx.accounts.computation_account.key(), None)? { return Ok(()); }
        match output.verify_output(&ctx.accounts.cluster_account, &ctx.accounts.computation_account) {
            Ok(InitBookOutput { field_0 }) => {
                m.book_nonce = field_0.nonce;
                m.book_ct = field_0.ciphertexts;
                m.book_ready = true;
                ok_event(m, None, KIND_INIT_BOOK, true);
            }
            Err(_) => abort_event(m, None, KIND_INIT_BOOK),
        }
        Ok(())
    }

    #[arcium_callback(encrypted_ix = "init_account")]
    pub fn init_account_callback(ctx: Context<InitAccountCallback>, output: SignedComputationOutputs<InitAccountOutput>) -> Result<()> {
        let (m, a) = (&mut ctx.accounts.market, &mut ctx.accounts.account);
        if !finish(m, &ctx.accounts.computation_account.key(), Some(&a.key()))? { return Ok(()); }
        match output.verify_output(&ctx.accounts.cluster_account, &ctx.accounts.computation_account) {
            Ok(InitAccountOutput { field_0: o }) => {
                store_state(m, a, o.field_0.nonce, o.field_0.ciphertexts, o.field_1.nonce, o.field_1.ciphertexts, o.field_2.nonce, o.field_2.ciphertexts, o.field_3.field_1, o.field_3.field_2);
                a.pending_deposit = 0;
                a.initialized = true;
                ok_event(m, Some(a.key()), KIND_OPEN_ACCOUNT, true);
            }
            Err(_) => { refund_deposit(m, a); abort_event(m, Some(a.key()), KIND_OPEN_ACCOUNT) }
        }
        Ok(())
    }

    #[arcium_callback(encrypted_ix = "deposit")]
    pub fn deposit_callback(ctx: Context<DepositCallback>, output: SignedComputationOutputs<DepositOutput>) -> Result<()> {
        let (m, a) = (&mut ctx.accounts.market, &mut ctx.accounts.account);
        if !finish(m, &ctx.accounts.computation_account.key(), Some(&a.key()))? { return Ok(()); }
        match output.verify_output(&ctx.accounts.cluster_account, &ctx.accounts.computation_account) {
            Ok(DepositOutput { field_0: o }) => {
                store_state(m, a, o.field_0.nonce, o.field_0.ciphertexts, o.field_1.nonce, o.field_1.ciphertexts, o.field_2.nonce, o.field_2.ciphertexts, o.field_3.field_1, o.field_3.field_2);
                a.pending_deposit = 0;
                ok_event(m, Some(a.key()), KIND_DEPOSIT, true);
            }
            Err(_) => { refund_deposit(m, a); abort_event(m, Some(a.key()), KIND_DEPOSIT) }
        }
        Ok(())
    }

    #[arcium_callback(encrypted_ix = "withdraw")]
    pub fn withdraw_callback(ctx: Context<WithdrawCallback>, output: SignedComputationOutputs<WithdrawOutput>) -> Result<()> {
        let (m, a) = (&mut ctx.accounts.market, &mut ctx.accounts.account);
        if !finish(m, &ctx.accounts.computation_account.key(), Some(&a.key()))? { return Ok(()); }
        match output.verify_output(&ctx.accounts.cluster_account, &ctx.accounts.computation_account) {
            Ok(WithdrawOutput { field_0: o }) => {
                store_state(m, a, o.field_0.nonce, o.field_0.ciphertexts, o.field_1.nonce, o.field_1.ciphertexts, o.field_2.nonce, o.field_2.ciphertexts, o.field_3.field_1, o.field_3.field_2);
                let ok = o.field_3.field_0;
                if ok {
                    let amt = a.pending_amount;
                    m.vault_free = m.vault_free.saturating_sub(amt);
                    m.owed_total = m.owed_total.saturating_add(amt);
                    a.owed = a.owed.saturating_add(amt);
                }
                a.pending_amount = 0;
                ok_event(m, Some(a.key()), KIND_WITHDRAW, ok);
            }
            Err(_) => { a.pending_amount = 0; abort_event(m, Some(a.key()), KIND_WITHDRAW) }
        }
        Ok(())
    }

    #[arcium_callback(encrypted_ix = "open_position")]
    pub fn open_position_callback(ctx: Context<OpenPositionCallback>, output: SignedComputationOutputs<OpenPositionOutput>) -> Result<()> {
        let (m, a) = (&mut ctx.accounts.market, &mut ctx.accounts.account);
        if !finish(m, &ctx.accounts.computation_account.key(), Some(&a.key()))? { return Ok(()); }
        match output.verify_output(&ctx.accounts.cluster_account, &ctx.accounts.computation_account) {
            Ok(OpenPositionOutput { field_0: o }) => {
                store_state(m, a, o.field_0.nonce, o.field_0.ciphertexts, o.field_1.nonce, o.field_1.ciphertexts, o.field_2.nonce, o.field_2.ciphertexts, o.field_3.field_1, o.field_3.field_2);
                let ok = o.field_3.field_0;
                if ok {
                    // entry and funding snapshot are the public mark/index captured at queue time (RT-03)
                    a.basis = m.pending_mark as i128 - m.pending_index;
                    a.has_position = true;
                    m.n_open += 1;
                }
                ok_event(m, Some(a.key()), KIND_OPEN, ok);
            }
            Err(_) => abort_event(m, Some(a.key()), KIND_OPEN),
        }
        Ok(())
    }

    #[arcium_callback(encrypted_ix = "close_position")]
    pub fn close_position_callback(ctx: Context<ClosePositionCallback>, output: SignedComputationOutputs<ClosePositionOutput>) -> Result<()> {
        let (m, a) = (&mut ctx.accounts.market, &mut ctx.accounts.account);
        if !finish(m, &ctx.accounts.computation_account.key(), Some(&a.key()))? { return Ok(()); }
        match output.verify_output(&ctx.accounts.cluster_account, &ctx.accounts.computation_account) {
            Ok(ClosePositionOutput { field_0: o }) => {
                store_state(m, a, o.field_0.nonce, o.field_0.ciphertexts, o.field_1.nonce, o.field_1.ciphertexts, o.field_2.nonce, o.field_2.ciphertexts, o.field_3.field_1, o.field_3.field_2);
                let ok = o.field_3.field_0;
                if ok {
                    a.has_position = false;
                    a.basis = 0;
                    m.n_open = m.n_open.saturating_sub(1);
                }
                ok_event(m, Some(a.key()), KIND_CLOSE, ok);
            }
            Err(_) => abort_event(m, Some(a.key()), KIND_CLOSE),
        }
        Ok(())
    }

    #[arcium_callback(encrypted_ix = "liquidate")]
    pub fn liquidate_callback(ctx: Context<LiquidateCallback>, output: SignedComputationOutputs<LiquidateOutput>) -> Result<()> {
        let (m, a, r) = (&mut ctx.accounts.market, &mut ctx.accounts.account, &mut ctx.accounts.reward);
        if !finish(m, &ctx.accounts.computation_account.key(), Some(&a.key()))? { return Ok(()); }
        match output.verify_output(&ctx.accounts.cluster_account, &ctx.accounts.computation_account) {
            Ok(LiquidateOutput { field_0: o }) => {
                store_state(m, a, o.field_0.nonce, o.field_0.ciphertexts, o.field_1.nonce, o.field_1.ciphertexts, o.field_2.nonce, o.field_2.ciphertexts, o.field_3.field_3, o.field_3.field_4);
                let (liquidated, full, fee_paid) = (o.field_3.field_0, o.field_3.field_1, o.field_3.field_2);
                if liquidated {
                    if full {
                        a.has_position = false;
                        a.basis = 0;
                        m.n_open = m.n_open.saturating_sub(1);
                    }
                    if fee_paid {
                        m.vault_free = m.vault_free.saturating_sub(m.liq_fee);
                        m.owed_total = m.owed_total.saturating_add(m.liq_fee);
                        m.fees_paid = m.fees_paid.saturating_add(m.liq_fee);
                        r.owed = r.owed.saturating_add(m.liq_fee);
                    }
                    m.liquidations += 1;
                    emit!(Liquidated { market: m.key(), account: a.key(), full, fee_paid, slot: Clock::get()?.slot });
                }
                ok_event(m, Some(a.key()), KIND_LIQUIDATE, liquidated);
            }
            Err(_) => abort_event(m, Some(a.key()), KIND_LIQUIDATE),
        }
        Ok(())
    }

    #[arcium_callback(encrypted_ix = "refresh_view")]
    pub fn refresh_view_callback(ctx: Context<RefreshViewCallback>, output: SignedComputationOutputs<RefreshViewOutput>) -> Result<()> {
        let (m, a) = (&mut ctx.accounts.market, &mut ctx.accounts.account);
        if !finish(m, &ctx.accounts.computation_account.key(), Some(&a.key()))? { return Ok(()); }
        match output.verify_output(&ctx.accounts.cluster_account, &ctx.accounts.computation_account) {
            Ok(RefreshViewOutput { field_0: o }) => {
                a.nonce = o.field_0.nonce;
                a.ct = o.field_0.ciphertexts;
                a.view_nonce = o.field_1.nonce;
                a.view_ct = o.field_1.ciphertexts;
                set_commitment(a, o.field_2.field_1, o.field_2.field_2);
                ok_event(m, Some(a.key()), KIND_REFRESH, true);
            }
            Err(_) => abort_event(m, Some(a.key()), KIND_REFRESH),
        }
        Ok(())
    }

    #[arcium_callback(encrypted_ix = "lp_withdraw_check")]
    pub fn lp_withdraw_check_callback(ctx: Context<LpWithdrawCheckCallback>, output: SignedComputationOutputs<LpWithdrawCheckOutput>) -> Result<()> {
        let m = &mut ctx.accounts.market;
        if !finish(m, &ctx.accounts.computation_account.key(), None)? { return Ok(()); }
        match output.verify_output(&ctx.accounts.cluster_account, &ctx.accounts.computation_account) {
            Ok(LpWithdrawCheckOutput { field_0: ok }) => {
                if ok {
                    let amt = m.pending_amount;
                    m.vault_free = m.vault_free.saturating_sub(amt);
                    m.owed_total = m.owed_total.saturating_add(amt);
                    m.lp_owed = m.lp_owed.saturating_add(amt);
                    m.lp_capital -= amt as i128;
                }
                m.pending_amount = 0;
                ok_event(m, None, KIND_LP_WITHDRAW, ok);
            }
            Err(_) => { m.pending_amount = 0; abort_event(m, None, KIND_LP_WITHDRAW) }
        }
        Ok(())
    }

    // ------------------------------------------------------------ payouts

    /// Transfer a trader's owed tokens (withdrawals, refunds).
    pub fn claim(ctx: Context<Claim>) -> Result<()> {
        let amt = ctx.accounts.account.owed;
        require!(amt > 0, PErr::NothingOwed);
        ctx.accounts.account.owed = 0;
        pay_out(&mut ctx.accounts.market, &ctx.accounts.vault, &ctx.accounts.dest, &ctx.accounts.token_program, amt, true)
    }

    pub fn claim_reward(ctx: Context<ClaimReward>) -> Result<()> {
        let amt = ctx.accounts.reward.owed;
        require!(amt > 0, PErr::NothingOwed);
        ctx.accounts.reward.owed = 0;
        pay_out(&mut ctx.accounts.market, &ctx.accounts.vault, &ctx.accounts.dest, &ctx.accounts.token_program, amt, true)
    }

    pub fn claim_lp(ctx: Context<ClaimLp>) -> Result<()> {
        let amt = ctx.accounts.market.lp_owed;
        require!(amt > 0, PErr::NothingOwed);
        ctx.accounts.market.lp_owed = 0;
        pay_out(&mut ctx.accounts.market, &ctx.accounts.vault, &ctx.accounts.dest, &ctx.accounts.token_program, amt, true)
    }

    // ------------------------------------------------------------ liveness and escape

    /// Anyone: drop a pending op older than `stall_slots` (red-team RT-04, crypto M-1).
    /// The account's seq was already bumped at queue time and `pending_comp` is
    /// cleared, so a late callback for it is ignored. A pending deposit is
    /// refunded. The market goes reduce-only.
    pub fn cancel_stale(ctx: Context<CancelStale>) -> Result<()> {
        let now = Clock::get()?.slot;
        let m = &mut ctx.accounts.market;
        require!(rules::cancel_allowed(m.busy, now, m.pending_since_slot, m.timing.stall_slots), PErr::NotStalled);
        if m.pending_account != Pubkey::default() {
            let a = ctx.accounts.account.as_mut().ok_or(PErr::WrongAccount)?;
            require_keys_eq!(a.key(), m.pending_account, PErr::WrongAccount);
            refund_deposit(m, a);
            a.pending_amount = 0;
        }
        if m.pending_kind == KIND_LP_WITHDRAW { m.pending_amount = 0; }
        emit!(Stalled { market: m.key(), kind: m.pending_kind, pending_since_slot: m.pending_since_slot, slot: now });
        m.busy = false;
        m.pending_comp = Pubkey::default();
        m.pending_account = Pubkey::default();
        m.stalls += 1;
        if m.stalled_since == 0 { m.stalled_since = now; }
        if m.mode == MODE_NORMAL { m.mode = MODE_REDUCE_ONLY; }
        Ok(())
    }

    /// Anyone: after a sustained MPC stall, freeze the market for MPC-free exit (crypto H-4).
    pub fn enter_escape(ctx: Context<Permissionless>) -> Result<()> {
        let now = Clock::get()?.slot;
        let m = &mut ctx.accounts.market;
        require!(m.mode != MODE_ESCAPE, PErr::EscapeMode);
        require!(!m.busy, PErr::Busy);
        require!(rules::escape_allowed(m.stalled_since, now, m.last_callback_slot, m.timing.escape_after_slots), PErr::NotStalled);
        m.mode = MODE_ESCAPE;
        m.escape_start_slot = now;
        m.escape_vault = m.vault_free;
        emit!(EscapeStarted { market: m.key(), slot: now, mark: m.mark, index: m.index });
        Ok(())
    }

    /// Owner reveals the opening of the latest commitment (from `view_ct`) and records a claim
    /// = free + max(0, equity at the frozen mark). Reveals this account's state publicly.
    pub fn escape_claim(ctx: Context<EscapeClaim>, free: i128, pos: i128, collateral: i128, salt: u128) -> Result<()> {
        let now = Clock::get()?.slot;
        let m = &mut ctx.accounts.market;
        require!(m.mode == MODE_ESCAPE, PErr::NotEscape);
        require!(now <= m.escape_start_slot.saturating_add(m.timing.escape_window_slots), PErr::WindowClosed);
        let a = &mut ctx.accounts.account;
        require!(a.initialized && !a.claimed, PErr::AlreadyClaimed);
        let st = spec::Account { free, pos, collateral, basis: a.basis };
        let c = spec::commitment(&st, salt, commit_tag(&a.key(), a.commit_seq));
        require!(c == a.commitment, PErr::BadOpening);
        let claim = spec::escape_claim(&st, m.mark, m.index);
        a.claimed = true;
        a.claim = claim;
        m.total_claims = m.total_claims.saturating_add(claim as u128);
        emit!(EscapeClaimed { market: m.key(), account: a.key(), claim });
        Ok(())
    }

    /// After the window: pro-rata payout of the claim.
    pub fn escape_withdraw(ctx: Context<EscapeWithdraw>) -> Result<()> {
        let now = Clock::get()?.slot;
        let (claim, total, vault) = {
            let m = &ctx.accounts.market;
            require!(m.mode == MODE_ESCAPE, PErr::NotEscape);
            require!(now > m.escape_start_slot.saturating_add(m.timing.escape_window_slots), PErr::WindowOpen);
            let a = &ctx.accounts.account;
            require!(a.claimed && !a.escape_paid, PErr::NothingOwed);
            (a.claim, m.total_claims, m.escape_vault)
        };
        let amt = spec::escape_payout(claim, total, vault);
        ctx.accounts.account.escape_paid = true;
        pay_out(&mut ctx.accounts.market, &ctx.accounts.vault, &ctx.accounts.dest, &ctx.accounts.token_program, amt, false)
    }

    /// After the window: the LP takes what is left after every payable claim.
    pub fn lp_escape_withdraw(ctx: Context<ClaimLp>) -> Result<()> {
        let now = Clock::get()?.slot;
        let amt = {
            let m = &mut ctx.accounts.market;
            require!(m.mode == MODE_ESCAPE, PErr::NotEscape);
            require!(now > m.escape_start_slot.saturating_add(m.timing.escape_window_slots), PErr::WindowOpen);
            require!(!m.lp_escape_paid, PErr::NothingOwed);
            m.lp_escape_paid = true;
            let payable = m.total_claims.min(m.escape_vault as u128) as u64;
            m.escape_vault.saturating_sub(payable)
        };
        pay_out(&mut ctx.accounts.market, &ctx.accounts.vault, &ctx.accounts.dest, &ctx.accounts.token_program, amt, false)
    }
}

// ---------------------------------------------------------------- helpers

fn cb_acc(pubkey: Pubkey) -> CallbackAccount {
    CallbackAccount { pubkey, is_writable: true }
}

fn next_seq(a: &mut PrivAccount) -> u64 {
    let s = a.seq;
    a.seq += 1;
    a.pending_seq = s;
    s
}

fn begin(m: &mut Account<'_, PrivMarket>, kind: u8, account: Pubkey, comp: Pubkey) -> Result<()> {
    require!(!m.busy, PErr::Busy);
    let now = Clock::get()?.slot;
    m.busy = true;
    m.pending_kind = kind;
    m.pending_account = account;
    m.pending_comp = comp;
    m.pending_since_slot = now;
    emit!(OpQueued { market: m.key(), account, kind, slot: now });
    Ok(())
}

/// Common callback prologue. Returns false (ignore, but succeed) for a callback
/// that is not the market's pending computation: cancelled or duplicate.
fn finish(m: &mut Account<'_, PrivMarket>, comp: &Pubkey, account: Option<&Pubkey>) -> Result<bool> {
    if !m.busy || m.pending_comp != *comp || account.map_or(false, |k| *k != m.pending_account) {
        emit!(StaleCallback { market: m.key(), computation: *comp });
        return Ok(false);
    }
    m.busy = false;
    m.pending_comp = Pubkey::default();
    m.pending_account = Pubkey::default();
    Ok(true)
}

fn ok_event(m: &mut Account<'_, PrivMarket>, account: Option<Pubkey>, kind: u8, ok: bool) {
    let slot = Clock::get().map(|c| c.slot).unwrap_or_default();
    let latency_slots = slot.saturating_sub(m.pending_since_slot);
    m.last_callback_slot = slot;
    m.stalled_since = 0;
    m.ops_done += 1;
    let private_ok = rules::private_ok(m.n_open, m.min_private_positions);
    m.private_ok = private_ok;
    emit!(OpDone { market: m.key(), account: account.unwrap_or_default(), kind, ok, slot, latency_slots, private_ok });
}

/// Aborted computation (verify_output failed): state unchanged, op dropped.
fn abort_event(m: &mut Account<'_, PrivMarket>, account: Option<Pubkey>, kind: u8) {
    let slot = Clock::get().map(|c| c.slot).unwrap_or_default();
    m.aborts += 1;
    emit!(OpAborted { market: m.key(), account: account.unwrap_or_default(), kind, slot });
}

fn refund_deposit(m: &mut PrivMarket, a: &mut PrivAccount) {
    let d = a.pending_deposit;
    if d > 0 {
        a.pending_deposit = 0;
        m.vault_free = m.vault_free.saturating_sub(d);
        m.owed_total = m.owed_total.saturating_add(d);
        a.owed = a.owed.saturating_add(d);
    }
}

fn set_commitment(a: &mut PrivAccount, lo: u128, hi: u128) {
    a.commitment[0..16].copy_from_slice(&lo.to_le_bytes());
    a.commitment[16..32].copy_from_slice(&hi.to_le_bytes());
    a.commit_seq = a.pending_seq;
}

#[allow(clippy::too_many_arguments)]
fn store_state(m: &mut PrivMarket, a: &mut PrivAccount, an: u128, act: [[u8; 32]; 3], bn: u128, bct: [[u8; 32]; 4], vn: u128, vct: [[u8; 32]; 4], lo: u128, hi: u128) {
    a.nonce = an;
    a.ct = act;
    m.book_nonce = bn;
    m.book_ct = bct;
    a.view_nonce = vn;
    a.view_ct = vct;
    set_commitment(a, lo, hi);
}

fn pay_out<'info>(m: &mut Account<'info, PrivMarket>, vault: &Account<'info, TokenAccount>, dest: &Account<'info, TokenAccount>, token_program: &Program<'info, Token>, amt: u64, from_owed: bool) -> Result<()> {
    if from_owed {
        m.owed_total = m.owed_total.checked_sub(amt).ok_or(PErr::Overflow)?;
    }
    if amt == 0 { return Ok(()); }
    let id = m.id.to_le_bytes();
    let seeds: &[&[u8]] = &[SEED_MARKET, &id, &[m.bump]];
    token::transfer(
        CpiContext::new_with_signer(token_program.key(), Transfer {
            from: vault.to_account_info(),
            to: dest.to_account_info(),
            authority: m.to_account_info(),
        }, &[seeds]),
        amt,
    )
}

// ---------------------------------------------------------------- state

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, InitSpace)]
pub struct MarketTiming {
    /// A pending op older than this may be cancelled.
    pub stall_slots: u64,
    /// No callback for this long after a stall: escape mode may start.
    pub escape_after_slots: u64,
    /// Escape claim window.
    pub escape_window_slots: u64,
    /// Ops are refused when the mark is older than this.
    pub max_mark_age_slots: u64,
    /// One LP withdrawal check per this many slots.
    pub lp_cooldown_slots: u64,
}

#[account]
#[derive(InitSpace)]
pub struct PrivMarket {
    // Keep book_nonce + book_ct first: the MPC nodes read them by byte offset.
    pub book_nonce: u128,
    pub book_ct: [[u8; 32]; 4],
    pub ct_version: u8,
    pub authority: Pubkey,
    pub id: u32,
    pub mint: Pubkey,
    pub vault: Pubkey,
    pub max_leverage: u64,
    pub max_qty: u64,
    pub max_positions: u64,
    pub maintenance_bps: u64,
    pub liq_fee: u64,
    pub partial_liq: bool,
    pub deposit_unit: u64,
    pub min_private_positions: u64,
    /// OI cap sized to the insurance fund: worst-case open notional <= lp_capital * this / 10000.
    pub oi_insurance_mult_bps: u64,
    /// Public warning flag: false while fewer than `min_private_positions` are open
    /// (aggregates and timing then say a lot about individual positions).
    pub private_ok: bool,
    pub timing: MarketTiming,
    pub mark: u128,
    pub index: i128,
    pub mark_slot: u64,
    /// Vault tokens minus everything owed but not yet claimed: the `vault` the circuits see.
    pub vault_free: u64,
    pub owed_total: u64,
    pub lp_owed: u64,
    pub lp_capital: i128,
    pub fees_paid: u64,
    pub mode: u8,
    pub book_ready: bool,
    pub busy: bool,
    pub pending_kind: u8,
    pub pending_comp: Pubkey,
    pub pending_account: Pubkey,
    pub pending_since_slot: u64,
    pub pending_mark: u128,
    pub pending_index: i128,
    pub pending_amount: u64,
    pub last_callback_slot: u64,
    pub last_lp_attempt_slot: u64,
    pub stalled_since: u64,
    pub escape_start_slot: u64,
    pub escape_vault: u64,
    pub total_claims: u128,
    pub lp_escape_paid: bool,
    pub n_accounts: u64,
    pub n_open: u64,
    pub ops_done: u64,
    pub liquidations: u64,
    pub stalls: u64,
    pub aborts: u64,
    pub bump: u8,
    pub vault_bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct PrivAccount {
    // Keep nonce + ct first: the MPC nodes read them by byte offset.
    pub nonce: u128,
    /// Enc<Mxe>{free: i128, pos: i128, collateral: i128}
    pub ct: [[u8; 32]; 3],
    pub ct_version: u8,
    pub owner: Pubkey,
    pub market: Pubkey,
    pub account_id: u64,
    pub view_pubkey: [u8; 32],
    /// Enc<Shared>{free, pos, collateral: i128, salt: u128} to view_pubkey
    pub view_nonce: u128,
    pub view_ct: [[u8; 32]; 4],
    /// SHA3-256(free‖pos‖collateral‖salt‖commit_tag(account, commit_seq))
    pub commitment: [u8; 32],
    pub commit_seq: u64,
    /// Public: mark - index at open (0 when flat).
    pub basis: i128,
    pub has_position: bool,
    pub initialized: bool,
    pub seq: u64,
    pub pending_seq: u64,
    pub pending_deposit: u64,
    pub pending_amount: u64,
    pub last_liq_mark_slot: u64,
    pub owed: u64,
    pub claim: u64,
    pub claimed: bool,
    pub escape_paid: bool,
    pub bump: u8,
}

/// Marks a (client x25519 pubkey, nonce) pair as used (crypto L-1/H-1).
#[account]
#[derive(InitSpace)]
pub struct NonceGuard {
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct LiqReward {
    pub market: Pubkey,
    pub liquidator: Pubkey,
    pub owed: u64,
    pub bump: u8,
}

// ---------------------------------------------------------------- plain accounts

#[derive(Accounts)]
#[instruction(id: u32)]
pub struct CreateMarket<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(init, payer = authority, space = 8 + PrivMarket::INIT_SPACE, seeds = [SEED_MARKET, &id.to_le_bytes()], bump)]
    pub market: Box<Account<'info, PrivMarket>>,
    pub mint: Box<Account<'info, Mint>>,
    #[account(init, payer = authority, seeds = [SEED_VAULT, market.key().as_ref()], bump, token::mint = mint, token::authority = market)]
    pub vault: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AuthMarket<'info> {
    pub authority: Signer<'info>,
    #[account(mut, has_one = authority @ PErr::NotAuthority)]
    pub market: Box<Account<'info, PrivMarket>>,
}

#[derive(Accounts)]
pub struct Permissionless<'info> {
    pub caller: Signer<'info>,
    #[account(mut)]
    pub market: Box<Account<'info, PrivMarket>>,
}

#[derive(Accounts)]
pub struct LpDeposit<'info> {
    pub authority: Signer<'info>,
    #[account(mut, has_one = authority @ PErr::NotAuthority, has_one = vault)]
    pub market: Box<Account<'info, PrivMarket>>,
    #[account(mut, token::mint = market.mint, token::authority = authority)]
    pub payer_token: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub vault: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct Claim<'info> {
    pub owner: Signer<'info>,
    #[account(mut, has_one = vault)]
    pub market: Box<Account<'info, PrivMarket>>,
    #[account(mut, has_one = market @ PErr::WrongMarket, has_one = owner @ PErr::NotOwner)]
    pub account: Box<Account<'info, PrivAccount>>,
    #[account(mut)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = market.mint)]
    pub dest: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct ClaimReward<'info> {
    pub liquidator: Signer<'info>,
    #[account(mut, has_one = vault)]
    pub market: Box<Account<'info, PrivMarket>>,
    #[account(mut, has_one = market @ PErr::WrongMarket, has_one = liquidator @ PErr::NotOwner)]
    pub reward: Box<Account<'info, LiqReward>>,
    #[account(mut)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = market.mint)]
    pub dest: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct ClaimLp<'info> {
    pub authority: Signer<'info>,
    #[account(mut, has_one = authority @ PErr::NotAuthority, has_one = vault)]
    pub market: Box<Account<'info, PrivMarket>>,
    #[account(mut)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = market.mint)]
    pub dest: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct CancelStale<'info> {
    pub caller: Signer<'info>,
    #[account(mut)]
    pub market: Box<Account<'info, PrivMarket>>,
    #[account(mut, has_one = market @ PErr::WrongMarket)]
    pub account: Option<Box<Account<'info, PrivAccount>>>,
}

#[derive(Accounts)]
pub struct EscapeClaim<'info> {
    pub owner: Signer<'info>,
    #[account(mut)]
    pub market: Box<Account<'info, PrivMarket>>,
    #[account(mut, has_one = market @ PErr::WrongMarket, has_one = owner @ PErr::NotOwner)]
    pub account: Box<Account<'info, PrivAccount>>,
}

#[derive(Accounts)]
pub struct EscapeWithdraw<'info> {
    pub owner: Signer<'info>,
    #[account(mut, has_one = vault)]
    pub market: Box<Account<'info, PrivMarket>>,
    #[account(mut, has_one = market @ PErr::WrongMarket, has_one = owner @ PErr::NotOwner)]
    pub account: Box<Account<'info, PrivAccount>>,
    #[account(mut)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = market.mint)]
    pub dest: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

// ---------------------------------------------------------------- Arcium accounts (generated)

#[init_computation_definition_accounts("init_book", payer)]
#[derive(Accounts)]
pub struct InitInitBookCompDef<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    #[account(mut)]
    /// CHECK: comp_def_account, checked by arcium program.
    pub comp_def_account: UncheckedAccount<'info>,
    #[account(mut, address = derive_mxe_lut_pda!(mxe_account.lut_offset_slot))]
    /// CHECK: address_lookup_table, checked by arcium program.
    pub address_lookup_table: UncheckedAccount<'info>,
    #[account(address = LUT_PROGRAM_ID)]
    /// CHECK: lut_program is the Address Lookup Table program.
    pub lut_program: UncheckedAccount<'info>,
    pub arcium_program: Program<'info, Arcium>,
    pub system_program: Program<'info, System>,
}

#[queue_computation_accounts("init_book", payer)]
#[derive(Accounts)]
#[instruction(computation_offset: u64)]
pub struct InitBook<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(init_if_needed, space = 9, payer = payer, seeds = [&SIGN_PDA_SEED], bump, address = derive_sign_pda!())]
    pub sign_pda_account: Box<Account<'info, ArciumSignerAccount>>,
    #[account(address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    #[account(mut, address = derive_mempool_pda!(mxe_account))]
    /// CHECK: mempool_account, checked by the arcium program.
    pub mempool_account: UncheckedAccount<'info>,
    #[account(mut, address = derive_execpool_pda!(mxe_account))]
    /// CHECK: executing_pool, checked by the arcium program.
    pub executing_pool: UncheckedAccount<'info>,
    #[account(mut, address = derive_comp_pda!(computation_offset, mxe_account))]
    /// CHECK: computation_account, checked by the arcium program.
    pub computation_account: UncheckedAccount<'info>,
    #[account(address = derive_comp_def_pda!(COMP_DEF_OFFSET_INIT_BOOK))]
    pub comp_def_account: Box<Account<'info, ComputationDefinitionAccount>>,
    #[account(mut, address = derive_cluster_pda!(mxe_account))]
    pub cluster_account: Box<Account<'info, Cluster>>,
    #[account(mut, address = ARCIUM_FEE_POOL_ACCOUNT_ADDRESS)]
    pub pool_account: Box<Account<'info, FeePool>>,
    #[account(mut, address = ARCIUM_CLOCK_ACCOUNT_ADDRESS)]
    pub clock_account: Box<Account<'info, ClockAccount>>,
    pub system_program: Program<'info, System>,
    pub arcium_program: Program<'info, Arcium>,
    #[account(mut, seeds = [SEED_MARKET, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, PrivMarket>>,
}

#[callback_accounts("init_book")]
#[derive(Accounts)]
pub struct InitBookCallback<'info> {
    pub arcium_program: Program<'info, Arcium>,
    #[account(address = derive_comp_def_pda!(COMP_DEF_OFFSET_INIT_BOOK))]
    pub comp_def_account: Box<Account<'info, ComputationDefinitionAccount>>,
    #[account(address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    /// CHECK: address validated by the Arcium program; verify_output reads it.
    pub computation_account: UncheckedAccount<'info>,
    #[account(address = derive_cluster_pda!(mxe_account))]
    pub cluster_account: Box<Account<'info, Cluster>>,
    #[account(address = ::arcium_anchor::solana_instructions_sysvar::ID)]
    /// CHECK: instructions_sysvar, checked by the account constraint
    pub instructions_sysvar: UncheckedAccount<'info>,
    #[account(mut)]
    pub market: Box<Account<'info, PrivMarket>>,
}

#[init_computation_definition_accounts("init_account", payer)]
#[derive(Accounts)]
pub struct InitInitAccountCompDef<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    #[account(mut)]
    /// CHECK: comp_def_account, checked by arcium program.
    pub comp_def_account: UncheckedAccount<'info>,
    #[account(mut, address = derive_mxe_lut_pda!(mxe_account.lut_offset_slot))]
    /// CHECK: address_lookup_table, checked by arcium program.
    pub address_lookup_table: UncheckedAccount<'info>,
    #[account(address = LUT_PROGRAM_ID)]
    /// CHECK: lut_program is the Address Lookup Table program.
    pub lut_program: UncheckedAccount<'info>,
    pub arcium_program: Program<'info, Arcium>,
    pub system_program: Program<'info, System>,
}

#[queue_computation_accounts("init_account", payer)]
#[derive(Accounts)]
#[instruction(computation_offset: u64, account_id: u64)]
pub struct OpenAccount<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(init_if_needed, space = 9, payer = payer, seeds = [&SIGN_PDA_SEED], bump, address = derive_sign_pda!())]
    pub sign_pda_account: Box<Account<'info, ArciumSignerAccount>>,
    #[account(address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    #[account(mut, address = derive_mempool_pda!(mxe_account))]
    /// CHECK: mempool_account, checked by the arcium program.
    pub mempool_account: UncheckedAccount<'info>,
    #[account(mut, address = derive_execpool_pda!(mxe_account))]
    /// CHECK: executing_pool, checked by the arcium program.
    pub executing_pool: UncheckedAccount<'info>,
    #[account(mut, address = derive_comp_pda!(computation_offset, mxe_account))]
    /// CHECK: computation_account, checked by the arcium program.
    pub computation_account: UncheckedAccount<'info>,
    #[account(address = derive_comp_def_pda!(COMP_DEF_OFFSET_INIT_ACCOUNT))]
    pub comp_def_account: Box<Account<'info, ComputationDefinitionAccount>>,
    #[account(mut, address = derive_cluster_pda!(mxe_account))]
    pub cluster_account: Box<Account<'info, Cluster>>,
    #[account(mut, address = ARCIUM_FEE_POOL_ACCOUNT_ADDRESS)]
    pub pool_account: Box<Account<'info, FeePool>>,
    #[account(mut, address = ARCIUM_CLOCK_ACCOUNT_ADDRESS)]
    pub clock_account: Box<Account<'info, ClockAccount>>,
    pub system_program: Program<'info, System>,
    pub arcium_program: Program<'info, Arcium>,
    #[account(mut, seeds = [SEED_MARKET, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, PrivMarket>>,
    #[account(init, payer = payer, space = 8 + PrivAccount::INIT_SPACE,
        seeds = [SEED_ACCOUNT, market.key().as_ref(), payer.key().as_ref(), &account_id.to_le_bytes()], bump)]
    pub account: Box<Account<'info, PrivAccount>>,
    #[account(mut, token::mint = market.mint, token::authority = payer)]
    pub payer_token: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = market.vault)]
    pub vault: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[callback_accounts("init_account")]
#[derive(Accounts)]
pub struct InitAccountCallback<'info> {
    pub arcium_program: Program<'info, Arcium>,
    #[account(address = derive_comp_def_pda!(COMP_DEF_OFFSET_INIT_ACCOUNT))]
    pub comp_def_account: Box<Account<'info, ComputationDefinitionAccount>>,
    #[account(address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    /// CHECK: address validated by the Arcium program; verify_output reads it.
    pub computation_account: UncheckedAccount<'info>,
    #[account(address = derive_cluster_pda!(mxe_account))]
    pub cluster_account: Box<Account<'info, Cluster>>,
    #[account(address = ::arcium_anchor::solana_instructions_sysvar::ID)]
    /// CHECK: instructions_sysvar, checked by the account constraint
    pub instructions_sysvar: UncheckedAccount<'info>,
    #[account(mut)]
    pub market: Box<Account<'info, PrivMarket>>,
    #[account(mut)]
    pub account: Box<Account<'info, PrivAccount>>,
}

#[init_computation_definition_accounts("deposit", payer)]
#[derive(Accounts)]
pub struct InitDepositCompDef<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    #[account(mut)]
    /// CHECK: comp_def_account, checked by arcium program.
    pub comp_def_account: UncheckedAccount<'info>,
    #[account(mut, address = derive_mxe_lut_pda!(mxe_account.lut_offset_slot))]
    /// CHECK: address_lookup_table, checked by arcium program.
    pub address_lookup_table: UncheckedAccount<'info>,
    #[account(address = LUT_PROGRAM_ID)]
    /// CHECK: lut_program is the Address Lookup Table program.
    pub lut_program: UncheckedAccount<'info>,
    pub arcium_program: Program<'info, Arcium>,
    pub system_program: Program<'info, System>,
}

#[queue_computation_accounts("deposit", payer)]
#[derive(Accounts)]
#[instruction(computation_offset: u64)]
pub struct Deposit<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(init_if_needed, space = 9, payer = payer, seeds = [&SIGN_PDA_SEED], bump, address = derive_sign_pda!())]
    pub sign_pda_account: Box<Account<'info, ArciumSignerAccount>>,
    #[account(address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    #[account(mut, address = derive_mempool_pda!(mxe_account))]
    /// CHECK: mempool_account, checked by the arcium program.
    pub mempool_account: UncheckedAccount<'info>,
    #[account(mut, address = derive_execpool_pda!(mxe_account))]
    /// CHECK: executing_pool, checked by the arcium program.
    pub executing_pool: UncheckedAccount<'info>,
    #[account(mut, address = derive_comp_pda!(computation_offset, mxe_account))]
    /// CHECK: computation_account, checked by the arcium program.
    pub computation_account: UncheckedAccount<'info>,
    #[account(address = derive_comp_def_pda!(COMP_DEF_OFFSET_DEPOSIT))]
    pub comp_def_account: Box<Account<'info, ComputationDefinitionAccount>>,
    #[account(mut, address = derive_cluster_pda!(mxe_account))]
    pub cluster_account: Box<Account<'info, Cluster>>,
    #[account(mut, address = ARCIUM_FEE_POOL_ACCOUNT_ADDRESS)]
    pub pool_account: Box<Account<'info, FeePool>>,
    #[account(mut, address = ARCIUM_CLOCK_ACCOUNT_ADDRESS)]
    pub clock_account: Box<Account<'info, ClockAccount>>,
    pub system_program: Program<'info, System>,
    pub arcium_program: Program<'info, Arcium>,
    #[account(mut, seeds = [SEED_MARKET, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, PrivMarket>>,
    #[account(mut, has_one = market @ PErr::WrongMarket, constraint = account.owner == payer.key() @ PErr::NotOwner)]
    pub account: Box<Account<'info, PrivAccount>>,
    #[account(mut, token::mint = market.mint, token::authority = payer)]
    pub payer_token: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = market.vault)]
    pub vault: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[callback_accounts("deposit")]
#[derive(Accounts)]
pub struct DepositCallback<'info> {
    pub arcium_program: Program<'info, Arcium>,
    #[account(address = derive_comp_def_pda!(COMP_DEF_OFFSET_DEPOSIT))]
    pub comp_def_account: Box<Account<'info, ComputationDefinitionAccount>>,
    #[account(address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    /// CHECK: address validated by the Arcium program; verify_output reads it.
    pub computation_account: UncheckedAccount<'info>,
    #[account(address = derive_cluster_pda!(mxe_account))]
    pub cluster_account: Box<Account<'info, Cluster>>,
    #[account(address = ::arcium_anchor::solana_instructions_sysvar::ID)]
    /// CHECK: instructions_sysvar, checked by the account constraint
    pub instructions_sysvar: UncheckedAccount<'info>,
    #[account(mut)]
    pub market: Box<Account<'info, PrivMarket>>,
    #[account(mut)]
    pub account: Box<Account<'info, PrivAccount>>,
}

#[init_computation_definition_accounts("withdraw", payer)]
#[derive(Accounts)]
pub struct InitWithdrawCompDef<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    #[account(mut)]
    /// CHECK: comp_def_account, checked by arcium program.
    pub comp_def_account: UncheckedAccount<'info>,
    #[account(mut, address = derive_mxe_lut_pda!(mxe_account.lut_offset_slot))]
    /// CHECK: address_lookup_table, checked by arcium program.
    pub address_lookup_table: UncheckedAccount<'info>,
    #[account(address = LUT_PROGRAM_ID)]
    /// CHECK: lut_program is the Address Lookup Table program.
    pub lut_program: UncheckedAccount<'info>,
    pub arcium_program: Program<'info, Arcium>,
    pub system_program: Program<'info, System>,
}

#[queue_computation_accounts("withdraw", payer)]
#[derive(Accounts)]
#[instruction(computation_offset: u64)]
pub struct Withdraw<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(init_if_needed, space = 9, payer = payer, seeds = [&SIGN_PDA_SEED], bump, address = derive_sign_pda!())]
    pub sign_pda_account: Box<Account<'info, ArciumSignerAccount>>,
    #[account(address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    #[account(mut, address = derive_mempool_pda!(mxe_account))]
    /// CHECK: mempool_account, checked by the arcium program.
    pub mempool_account: UncheckedAccount<'info>,
    #[account(mut, address = derive_execpool_pda!(mxe_account))]
    /// CHECK: executing_pool, checked by the arcium program.
    pub executing_pool: UncheckedAccount<'info>,
    #[account(mut, address = derive_comp_pda!(computation_offset, mxe_account))]
    /// CHECK: computation_account, checked by the arcium program.
    pub computation_account: UncheckedAccount<'info>,
    #[account(address = derive_comp_def_pda!(COMP_DEF_OFFSET_WITHDRAW))]
    pub comp_def_account: Box<Account<'info, ComputationDefinitionAccount>>,
    #[account(mut, address = derive_cluster_pda!(mxe_account))]
    pub cluster_account: Box<Account<'info, Cluster>>,
    #[account(mut, address = ARCIUM_FEE_POOL_ACCOUNT_ADDRESS)]
    pub pool_account: Box<Account<'info, FeePool>>,
    #[account(mut, address = ARCIUM_CLOCK_ACCOUNT_ADDRESS)]
    pub clock_account: Box<Account<'info, ClockAccount>>,
    pub system_program: Program<'info, System>,
    pub arcium_program: Program<'info, Arcium>,
    #[account(mut, seeds = [SEED_MARKET, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, PrivMarket>>,
    #[account(mut, has_one = market @ PErr::WrongMarket, constraint = account.owner == payer.key() @ PErr::NotOwner)]
    pub account: Box<Account<'info, PrivAccount>>,
}

#[callback_accounts("withdraw")]
#[derive(Accounts)]
pub struct WithdrawCallback<'info> {
    pub arcium_program: Program<'info, Arcium>,
    #[account(address = derive_comp_def_pda!(COMP_DEF_OFFSET_WITHDRAW))]
    pub comp_def_account: Box<Account<'info, ComputationDefinitionAccount>>,
    #[account(address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    /// CHECK: address validated by the Arcium program; verify_output reads it.
    pub computation_account: UncheckedAccount<'info>,
    #[account(address = derive_cluster_pda!(mxe_account))]
    pub cluster_account: Box<Account<'info, Cluster>>,
    #[account(address = ::arcium_anchor::solana_instructions_sysvar::ID)]
    /// CHECK: instructions_sysvar, checked by the account constraint
    pub instructions_sysvar: UncheckedAccount<'info>,
    #[account(mut)]
    pub market: Box<Account<'info, PrivMarket>>,
    #[account(mut)]
    pub account: Box<Account<'info, PrivAccount>>,
}

#[init_computation_definition_accounts("open_position", payer)]
#[derive(Accounts)]
pub struct InitOpenPositionCompDef<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    #[account(mut)]
    /// CHECK: comp_def_account, checked by arcium program.
    pub comp_def_account: UncheckedAccount<'info>,
    #[account(mut, address = derive_mxe_lut_pda!(mxe_account.lut_offset_slot))]
    /// CHECK: address_lookup_table, checked by arcium program.
    pub address_lookup_table: UncheckedAccount<'info>,
    #[account(address = LUT_PROGRAM_ID)]
    /// CHECK: lut_program is the Address Lookup Table program.
    pub lut_program: UncheckedAccount<'info>,
    pub arcium_program: Program<'info, Arcium>,
    pub system_program: Program<'info, System>,
}

#[queue_computation_accounts("open_position", payer)]
#[derive(Accounts)]
#[instruction(computation_offset: u64, client_pubkey: [u8; 32], client_nonce: u128)]
pub struct OpenPosition<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(init_if_needed, space = 9, payer = payer, seeds = [&SIGN_PDA_SEED], bump, address = derive_sign_pda!())]
    pub sign_pda_account: Box<Account<'info, ArciumSignerAccount>>,
    #[account(address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    #[account(mut, address = derive_mempool_pda!(mxe_account))]
    /// CHECK: mempool_account, checked by the arcium program.
    pub mempool_account: UncheckedAccount<'info>,
    #[account(mut, address = derive_execpool_pda!(mxe_account))]
    /// CHECK: executing_pool, checked by the arcium program.
    pub executing_pool: UncheckedAccount<'info>,
    #[account(mut, address = derive_comp_pda!(computation_offset, mxe_account))]
    /// CHECK: computation_account, checked by the arcium program.
    pub computation_account: UncheckedAccount<'info>,
    #[account(address = derive_comp_def_pda!(COMP_DEF_OFFSET_OPEN_POSITION))]
    pub comp_def_account: Box<Account<'info, ComputationDefinitionAccount>>,
    #[account(mut, address = derive_cluster_pda!(mxe_account))]
    pub cluster_account: Box<Account<'info, Cluster>>,
    #[account(mut, address = ARCIUM_FEE_POOL_ACCOUNT_ADDRESS)]
    pub pool_account: Box<Account<'info, FeePool>>,
    #[account(mut, address = ARCIUM_CLOCK_ACCOUNT_ADDRESS)]
    pub clock_account: Box<Account<'info, ClockAccount>>,
    pub system_program: Program<'info, System>,
    pub arcium_program: Program<'info, Arcium>,
    #[account(mut, seeds = [SEED_MARKET, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, PrivMarket>>,
    #[account(mut, has_one = market @ PErr::WrongMarket, constraint = account.owner == payer.key() @ PErr::NotOwner)]
    pub account: Box<Account<'info, PrivAccount>>,
    #[account(init, payer = payer, space = 8 + NonceGuard::INIT_SPACE,
        seeds = [SEED_NONCE, client_pubkey.as_ref(), &client_nonce.to_le_bytes()], bump)]
    pub nonce_guard: Box<Account<'info, NonceGuard>>,
}

#[callback_accounts("open_position")]
#[derive(Accounts)]
pub struct OpenPositionCallback<'info> {
    pub arcium_program: Program<'info, Arcium>,
    #[account(address = derive_comp_def_pda!(COMP_DEF_OFFSET_OPEN_POSITION))]
    pub comp_def_account: Box<Account<'info, ComputationDefinitionAccount>>,
    #[account(address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    /// CHECK: address validated by the Arcium program; verify_output reads it.
    pub computation_account: UncheckedAccount<'info>,
    #[account(address = derive_cluster_pda!(mxe_account))]
    pub cluster_account: Box<Account<'info, Cluster>>,
    #[account(address = ::arcium_anchor::solana_instructions_sysvar::ID)]
    /// CHECK: instructions_sysvar, checked by the account constraint
    pub instructions_sysvar: UncheckedAccount<'info>,
    #[account(mut)]
    pub market: Box<Account<'info, PrivMarket>>,
    #[account(mut)]
    pub account: Box<Account<'info, PrivAccount>>,
}

#[init_computation_definition_accounts("close_position", payer)]
#[derive(Accounts)]
pub struct InitClosePositionCompDef<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    #[account(mut)]
    /// CHECK: comp_def_account, checked by arcium program.
    pub comp_def_account: UncheckedAccount<'info>,
    #[account(mut, address = derive_mxe_lut_pda!(mxe_account.lut_offset_slot))]
    /// CHECK: address_lookup_table, checked by arcium program.
    pub address_lookup_table: UncheckedAccount<'info>,
    #[account(address = LUT_PROGRAM_ID)]
    /// CHECK: lut_program is the Address Lookup Table program.
    pub lut_program: UncheckedAccount<'info>,
    pub arcium_program: Program<'info, Arcium>,
    pub system_program: Program<'info, System>,
}

#[queue_computation_accounts("close_position", payer)]
#[derive(Accounts)]
#[instruction(computation_offset: u64)]
pub struct ClosePosition<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(init_if_needed, space = 9, payer = payer, seeds = [&SIGN_PDA_SEED], bump, address = derive_sign_pda!())]
    pub sign_pda_account: Box<Account<'info, ArciumSignerAccount>>,
    #[account(address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    #[account(mut, address = derive_mempool_pda!(mxe_account))]
    /// CHECK: mempool_account, checked by the arcium program.
    pub mempool_account: UncheckedAccount<'info>,
    #[account(mut, address = derive_execpool_pda!(mxe_account))]
    /// CHECK: executing_pool, checked by the arcium program.
    pub executing_pool: UncheckedAccount<'info>,
    #[account(mut, address = derive_comp_pda!(computation_offset, mxe_account))]
    /// CHECK: computation_account, checked by the arcium program.
    pub computation_account: UncheckedAccount<'info>,
    #[account(address = derive_comp_def_pda!(COMP_DEF_OFFSET_CLOSE_POSITION))]
    pub comp_def_account: Box<Account<'info, ComputationDefinitionAccount>>,
    #[account(mut, address = derive_cluster_pda!(mxe_account))]
    pub cluster_account: Box<Account<'info, Cluster>>,
    #[account(mut, address = ARCIUM_FEE_POOL_ACCOUNT_ADDRESS)]
    pub pool_account: Box<Account<'info, FeePool>>,
    #[account(mut, address = ARCIUM_CLOCK_ACCOUNT_ADDRESS)]
    pub clock_account: Box<Account<'info, ClockAccount>>,
    pub system_program: Program<'info, System>,
    pub arcium_program: Program<'info, Arcium>,
    #[account(mut, seeds = [SEED_MARKET, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, PrivMarket>>,
    #[account(mut, has_one = market @ PErr::WrongMarket, constraint = account.owner == payer.key() @ PErr::NotOwner)]
    pub account: Box<Account<'info, PrivAccount>>,
}

#[callback_accounts("close_position")]
#[derive(Accounts)]
pub struct ClosePositionCallback<'info> {
    pub arcium_program: Program<'info, Arcium>,
    #[account(address = derive_comp_def_pda!(COMP_DEF_OFFSET_CLOSE_POSITION))]
    pub comp_def_account: Box<Account<'info, ComputationDefinitionAccount>>,
    #[account(address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    /// CHECK: address validated by the Arcium program; verify_output reads it.
    pub computation_account: UncheckedAccount<'info>,
    #[account(address = derive_cluster_pda!(mxe_account))]
    pub cluster_account: Box<Account<'info, Cluster>>,
    #[account(address = ::arcium_anchor::solana_instructions_sysvar::ID)]
    /// CHECK: instructions_sysvar, checked by the account constraint
    pub instructions_sysvar: UncheckedAccount<'info>,
    #[account(mut)]
    pub market: Box<Account<'info, PrivMarket>>,
    #[account(mut)]
    pub account: Box<Account<'info, PrivAccount>>,
}

#[init_computation_definition_accounts("liquidate", payer)]
#[derive(Accounts)]
pub struct InitLiquidateCompDef<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    #[account(mut)]
    /// CHECK: comp_def_account, checked by arcium program.
    pub comp_def_account: UncheckedAccount<'info>,
    #[account(mut, address = derive_mxe_lut_pda!(mxe_account.lut_offset_slot))]
    /// CHECK: address_lookup_table, checked by arcium program.
    pub address_lookup_table: UncheckedAccount<'info>,
    #[account(address = LUT_PROGRAM_ID)]
    /// CHECK: lut_program is the Address Lookup Table program.
    pub lut_program: UncheckedAccount<'info>,
    pub arcium_program: Program<'info, Arcium>,
    pub system_program: Program<'info, System>,
}

#[queue_computation_accounts("liquidate", payer)]
#[derive(Accounts)]
#[instruction(computation_offset: u64)]
pub struct Liquidate<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(init_if_needed, space = 9, payer = payer, seeds = [&SIGN_PDA_SEED], bump, address = derive_sign_pda!())]
    pub sign_pda_account: Box<Account<'info, ArciumSignerAccount>>,
    #[account(address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    #[account(mut, address = derive_mempool_pda!(mxe_account))]
    /// CHECK: mempool_account, checked by the arcium program.
    pub mempool_account: UncheckedAccount<'info>,
    #[account(mut, address = derive_execpool_pda!(mxe_account))]
    /// CHECK: executing_pool, checked by the arcium program.
    pub executing_pool: UncheckedAccount<'info>,
    #[account(mut, address = derive_comp_pda!(computation_offset, mxe_account))]
    /// CHECK: computation_account, checked by the arcium program.
    pub computation_account: UncheckedAccount<'info>,
    #[account(address = derive_comp_def_pda!(COMP_DEF_OFFSET_LIQUIDATE))]
    pub comp_def_account: Box<Account<'info, ComputationDefinitionAccount>>,
    #[account(mut, address = derive_cluster_pda!(mxe_account))]
    pub cluster_account: Box<Account<'info, Cluster>>,
    #[account(mut, address = ARCIUM_FEE_POOL_ACCOUNT_ADDRESS)]
    pub pool_account: Box<Account<'info, FeePool>>,
    #[account(mut, address = ARCIUM_CLOCK_ACCOUNT_ADDRESS)]
    pub clock_account: Box<Account<'info, ClockAccount>>,
    pub system_program: Program<'info, System>,
    pub arcium_program: Program<'info, Arcium>,
    #[account(mut, seeds = [SEED_MARKET, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, PrivMarket>>,
    #[account(mut, has_one = market @ PErr::WrongMarket)]
    pub account: Box<Account<'info, PrivAccount>>,
    #[account(init_if_needed, payer = payer, space = 8 + LiqReward::INIT_SPACE,
        seeds = [SEED_REWARD, market.key().as_ref(), payer.key().as_ref()], bump)]
    pub reward: Box<Account<'info, LiqReward>>,
}

#[callback_accounts("liquidate")]
#[derive(Accounts)]
pub struct LiquidateCallback<'info> {
    pub arcium_program: Program<'info, Arcium>,
    #[account(address = derive_comp_def_pda!(COMP_DEF_OFFSET_LIQUIDATE))]
    pub comp_def_account: Box<Account<'info, ComputationDefinitionAccount>>,
    #[account(address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    /// CHECK: address validated by the Arcium program; verify_output reads it.
    pub computation_account: UncheckedAccount<'info>,
    #[account(address = derive_cluster_pda!(mxe_account))]
    pub cluster_account: Box<Account<'info, Cluster>>,
    #[account(address = ::arcium_anchor::solana_instructions_sysvar::ID)]
    /// CHECK: instructions_sysvar, checked by the account constraint
    pub instructions_sysvar: UncheckedAccount<'info>,
    #[account(mut)]
    pub market: Box<Account<'info, PrivMarket>>,
    #[account(mut)]
    pub account: Box<Account<'info, PrivAccount>>,
    #[account(mut)]
    pub reward: Box<Account<'info, LiqReward>>,
}

#[init_computation_definition_accounts("refresh_view", payer)]
#[derive(Accounts)]
pub struct InitRefreshViewCompDef<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    #[account(mut)]
    /// CHECK: comp_def_account, checked by arcium program.
    pub comp_def_account: UncheckedAccount<'info>,
    #[account(mut, address = derive_mxe_lut_pda!(mxe_account.lut_offset_slot))]
    /// CHECK: address_lookup_table, checked by arcium program.
    pub address_lookup_table: UncheckedAccount<'info>,
    #[account(address = LUT_PROGRAM_ID)]
    /// CHECK: lut_program is the Address Lookup Table program.
    pub lut_program: UncheckedAccount<'info>,
    pub arcium_program: Program<'info, Arcium>,
    pub system_program: Program<'info, System>,
}

#[queue_computation_accounts("refresh_view", payer)]
#[derive(Accounts)]
#[instruction(computation_offset: u64)]
pub struct RefreshView<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(init_if_needed, space = 9, payer = payer, seeds = [&SIGN_PDA_SEED], bump, address = derive_sign_pda!())]
    pub sign_pda_account: Box<Account<'info, ArciumSignerAccount>>,
    #[account(address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    #[account(mut, address = derive_mempool_pda!(mxe_account))]
    /// CHECK: mempool_account, checked by the arcium program.
    pub mempool_account: UncheckedAccount<'info>,
    #[account(mut, address = derive_execpool_pda!(mxe_account))]
    /// CHECK: executing_pool, checked by the arcium program.
    pub executing_pool: UncheckedAccount<'info>,
    #[account(mut, address = derive_comp_pda!(computation_offset, mxe_account))]
    /// CHECK: computation_account, checked by the arcium program.
    pub computation_account: UncheckedAccount<'info>,
    #[account(address = derive_comp_def_pda!(COMP_DEF_OFFSET_REFRESH_VIEW))]
    pub comp_def_account: Box<Account<'info, ComputationDefinitionAccount>>,
    #[account(mut, address = derive_cluster_pda!(mxe_account))]
    pub cluster_account: Box<Account<'info, Cluster>>,
    #[account(mut, address = ARCIUM_FEE_POOL_ACCOUNT_ADDRESS)]
    pub pool_account: Box<Account<'info, FeePool>>,
    #[account(mut, address = ARCIUM_CLOCK_ACCOUNT_ADDRESS)]
    pub clock_account: Box<Account<'info, ClockAccount>>,
    pub system_program: Program<'info, System>,
    pub arcium_program: Program<'info, Arcium>,
    #[account(mut, seeds = [SEED_MARKET, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, PrivMarket>>,
    #[account(mut, has_one = market @ PErr::WrongMarket, constraint = account.owner == payer.key() @ PErr::NotOwner)]
    pub account: Box<Account<'info, PrivAccount>>,
}

#[callback_accounts("refresh_view")]
#[derive(Accounts)]
pub struct RefreshViewCallback<'info> {
    pub arcium_program: Program<'info, Arcium>,
    #[account(address = derive_comp_def_pda!(COMP_DEF_OFFSET_REFRESH_VIEW))]
    pub comp_def_account: Box<Account<'info, ComputationDefinitionAccount>>,
    #[account(address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    /// CHECK: address validated by the Arcium program; verify_output reads it.
    pub computation_account: UncheckedAccount<'info>,
    #[account(address = derive_cluster_pda!(mxe_account))]
    pub cluster_account: Box<Account<'info, Cluster>>,
    #[account(address = ::arcium_anchor::solana_instructions_sysvar::ID)]
    /// CHECK: instructions_sysvar, checked by the account constraint
    pub instructions_sysvar: UncheckedAccount<'info>,
    #[account(mut)]
    pub market: Box<Account<'info, PrivMarket>>,
    #[account(mut)]
    pub account: Box<Account<'info, PrivAccount>>,
}

#[init_computation_definition_accounts("lp_withdraw_check", payer)]
#[derive(Accounts)]
pub struct InitLpWithdrawCheckCompDef<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    #[account(mut)]
    /// CHECK: comp_def_account, checked by arcium program.
    pub comp_def_account: UncheckedAccount<'info>,
    #[account(mut, address = derive_mxe_lut_pda!(mxe_account.lut_offset_slot))]
    /// CHECK: address_lookup_table, checked by arcium program.
    pub address_lookup_table: UncheckedAccount<'info>,
    #[account(address = LUT_PROGRAM_ID)]
    /// CHECK: lut_program is the Address Lookup Table program.
    pub lut_program: UncheckedAccount<'info>,
    pub arcium_program: Program<'info, Arcium>,
    pub system_program: Program<'info, System>,
}

#[queue_computation_accounts("lp_withdraw_check", payer)]
#[derive(Accounts)]
#[instruction(computation_offset: u64)]
pub struct LpWithdraw<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(init_if_needed, space = 9, payer = payer, seeds = [&SIGN_PDA_SEED], bump, address = derive_sign_pda!())]
    pub sign_pda_account: Box<Account<'info, ArciumSignerAccount>>,
    #[account(address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    #[account(mut, address = derive_mempool_pda!(mxe_account))]
    /// CHECK: mempool_account, checked by the arcium program.
    pub mempool_account: UncheckedAccount<'info>,
    #[account(mut, address = derive_execpool_pda!(mxe_account))]
    /// CHECK: executing_pool, checked by the arcium program.
    pub executing_pool: UncheckedAccount<'info>,
    #[account(mut, address = derive_comp_pda!(computation_offset, mxe_account))]
    /// CHECK: computation_account, checked by the arcium program.
    pub computation_account: UncheckedAccount<'info>,
    #[account(address = derive_comp_def_pda!(COMP_DEF_OFFSET_LP_WITHDRAW_CHECK))]
    pub comp_def_account: Box<Account<'info, ComputationDefinitionAccount>>,
    #[account(mut, address = derive_cluster_pda!(mxe_account))]
    pub cluster_account: Box<Account<'info, Cluster>>,
    #[account(mut, address = ARCIUM_FEE_POOL_ACCOUNT_ADDRESS)]
    pub pool_account: Box<Account<'info, FeePool>>,
    #[account(mut, address = ARCIUM_CLOCK_ACCOUNT_ADDRESS)]
    pub clock_account: Box<Account<'info, ClockAccount>>,
    pub system_program: Program<'info, System>,
    pub arcium_program: Program<'info, Arcium>,
    #[account(mut, seeds = [SEED_MARKET, &market.id.to_le_bytes()], bump = market.bump)]
    pub market: Box<Account<'info, PrivMarket>>,
}

#[callback_accounts("lp_withdraw_check")]
#[derive(Accounts)]
pub struct LpWithdrawCheckCallback<'info> {
    pub arcium_program: Program<'info, Arcium>,
    #[account(address = derive_comp_def_pda!(COMP_DEF_OFFSET_LP_WITHDRAW_CHECK))]
    pub comp_def_account: Box<Account<'info, ComputationDefinitionAccount>>,
    #[account(address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    /// CHECK: address validated by the Arcium program; verify_output reads it.
    pub computation_account: UncheckedAccount<'info>,
    #[account(address = derive_cluster_pda!(mxe_account))]
    pub cluster_account: Box<Account<'info, Cluster>>,
    #[account(address = ::arcium_anchor::solana_instructions_sysvar::ID)]
    /// CHECK: instructions_sysvar, checked by the account constraint
    pub instructions_sysvar: UncheckedAccount<'info>,
    #[account(mut)]
    pub market: Box<Account<'info, PrivMarket>>,
}


// ---------------------------------------------------------------- events / errors

#[event]
pub struct OpQueued { pub market: Pubkey, pub account: Pubkey, pub kind: u8, pub slot: u64 }
#[event]
pub struct OpDone { pub market: Pubkey, pub account: Pubkey, pub kind: u8, pub ok: bool, pub slot: u64, pub latency_slots: u64, pub private_ok: bool }
#[event]
pub struct OpAborted { pub market: Pubkey, pub account: Pubkey, pub kind: u8, pub slot: u64 }
#[event]
pub struct StaleCallback { pub market: Pubkey, pub computation: Pubkey }
/// No side, size, price or equity: only that it happened.
#[event]
pub struct Liquidated { pub market: Pubkey, pub account: Pubkey, pub full: bool, pub fee_paid: bool, pub slot: u64 }
#[event]
pub struct Stalled { pub market: Pubkey, pub kind: u8, pub pending_since_slot: u64, pub slot: u64 }
#[event]
pub struct EscapeStarted { pub market: Pubkey, pub slot: u64, pub mark: u128, pub index: i128 }
#[event]
pub struct EscapeClaimed { pub market: Pubkey, pub account: Pubkey, pub claim: u64 }

#[error_code]
pub enum PErr {
    #[msg("Bad market parameters")] BadParams,
    #[msg("Mark or index out of bounds")] BadMark,
    #[msg("Amount must be a positive multiple of the deposit unit")] BadAmount,
    #[msg("Not the market authority")] NotAuthority,
    #[msg("Not the account owner")] NotOwner,
    #[msg("Account belongs to another market")] WrongMarket,
    #[msg("Wrong account for the pending op")] WrongAccount,
    #[msg("An MPC op is already pending on this market")] Busy,
    #[msg("Book already initialised")] AlreadyInit,
    #[msg("Book not initialised")] NotInit,
    #[msg("Market is reduce-only")] ReduceOnly,
    #[msg("Market is in escape mode")] EscapeMode,
    #[msg("Market is not in escape mode")] NotEscape,
    #[msg("Mark is stale")] StaleMark,
    #[msg("Market has the maximum number of open positions")] MarketFull,
    #[msg("Open interest would exceed the insurance-sized cap")] InsuranceCap,
    #[msg("No open position")] NoPosition,
    #[msg("Already checked at this mark")] CheckedAtThisMark,
    #[msg("LP withdrawal cooldown")] Cooldown,
    #[msg("Nothing owed")] NothingOwed,
    #[msg("Not stalled long enough")] NotStalled,
    #[msg("Escape window closed")] WindowClosed,
    #[msg("Escape window still open")] WindowOpen,
    #[msg("Already claimed")] AlreadyClaimed,
    #[msg("Opening does not match the stored commitment")] BadOpening,
    #[msg("Arithmetic overflow")] Overflow,
}
