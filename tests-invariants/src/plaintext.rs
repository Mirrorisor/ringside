//! Adapter for the plaintext perps program on main (`programs/ringside_perps`).
//!
//! Every formula comes from the program crate itself: the public maths (`pnl`, `funding_owed`,
//! `execution_price`, `mark_price`, `sync_position`, `unrealised_profit_at`, `lp_assets`,
//! `assets_for_shares`, vol guard, caps...) and, through the `fuzz-hooks` feature, the private pure
//! helpers (`settle_close`, `accrue_funding`, `cover_with_insurance`, `check_budget`,
//! `shares_for`, `mul_bps`, `apply_signed`, `profit_ratio`). Only the instruction handler *bodies*
//! (which need Anchor contexts and SPL CPIs) are re-typed here, statement for statement and in the
//! same order, with line references to `programs/ringside_perps/src/lib.rs` on main @ 9712bd8.
//! SPL transfers are modelled as wallet moves that fail (revert) on insufficient balance, and a
//! failed instruction rolls back all state, as on Solana. Account constraints and CPIs are not
//! modelled; prices are fed in directly (TWAP and spot) instead of from a curve or Raydium pool.

use std::collections::BTreeMap;

use anchor_lang::prelude::Pubkey;
use ringside_perps as rp;
use ringside_perps::fuzz_hooks as hk;
use rp::{Market, OrderRequest, Position, PriceView, Vault, WithdrawalRequest};

use crate::engine::*;

/// Unix time per slot.
pub const SLOT_MS: i64 = 400;

#[derive(Clone)]
pub struct MarketState {
    pub m: Market,
    pub twap: u128,
    pub spot: u128,
    pub sol_reserve: u64,
    pub curve_complete: bool,
}

#[derive(Clone)]
pub struct PlaintextEngine {
    pub vault: Vault,
    pub vault_usdc: u64,
    pub markets: Vec<MarketState>,
    pub positions: BTreeMap<(Actor, MarketId, u8), Position>,
    pub orders: BTreeMap<(Actor, MarketId, u8), OrderRequest>,
    pub lp: BTreeMap<Actor, u64>,
    pub withdrawals: BTreeMap<Actor, WithdrawalRequest>,
    pub wallets: BTreeMap<Actor, u64>,
    pub slot: u64,
    pub now: i64,
    pub events: Vec<Event>,
    /// SOL/USD (6 dp) the price authority keeps fresh.
    pub sol_usd_e6: u64,
}

fn err(e: anchor_lang::error::Error) -> EngineError {
    EngineError::Reverted(format!("{e:?}"))
}
fn rev(s: &str) -> EngineError {
    EngineError::Reverted(s.to_string())
}
macro_rules! req {
    ($c:expr, $msg:expr) => {
        if !($c) {
            return Err(rev($msg));
        }
    };
}

pub fn key_of(tag: u8, id: u64) -> Pubkey {
    let mut b = [0u8; 32];
    b[0] = tag;
    b[1..9].copy_from_slice(&id.to_le_bytes());
    Pubkey::new_from_array(b)
}

pub fn empty_market(tier: u8, price: u128, id: usize) -> Market {
    Market {
        mint: key_of(1, id as u64),
        curve: key_of(2, id as u64),
        creator: key_of(3, id as u64),
        tier,
        created_slot: 0,
        oi_long: 0,
        oi_short: 0,
        oi_cap_override: 0,
        funding_index: 0,
        last_funding_ts: 0,
        band_anchor_q64: price,
        band_anchor_slot: 0,
        trader_net_pnl: 0,
        insurance: 0,
        creator_fees: 0,
        reduce_only: false,
        adl_mode: false,
        bump: 0,
        creator_fees_locked: 0,
        pool: Pubkey::default(),
        grad_price_q64: if tier > 0 { price } else { 0 },
        vol_snap_slot: 0,
        vol_snap_fees: 0,
        open_positions: 0,
        units_long: 0,
        units_short: 0,
        upnl_snap: 0,
        upnl_slot: 0,
        oi_counted: false,
        vol_ref_q64: 0,
        vol_ref_slot: 0,
        vol_prev_q64: 0,
        checkpoint_epoch: 0,
        opening_end_slot: 0,
        queued_usd: [0; 2],
        queued_orders: 0,
        opening_set: false,
        opening_fill_bps: [0; 2],
    }
}

pub fn empty_vault() -> Vault {
    Vault {
        authority: key_of(9, 0),
        price_authority: key_of(9, 1),
        usdc_mint: key_of(9, 2),
        total_shares: 0,
        trader_collateral: 0,
        reserved: 0,
        protocol_fees: 0,
        sol_usd_e6: 150_000_000,
        sol_usd_ts: 0,
        tier0_cap_bps: rp::DEFAULT_TIER0_CAP_BPS,
        skew_cap_bps: rp::DEFAULT_SKEW_CAP_BPS,
        paused: false,
        bump: 0,
        net_oi_total: 0,
        unrealised_profit: 0,
        oi_markets: 0,
        checkpoint_epoch_slot: 0,
        checkpoint_count: 0,
        upnl_checked_slot: 0,
        lp_needed_sweep: 0,
        lp_needed_checked: 0,
        lp_needed_epoch: 0,
    }
}

pub fn new_position(owner: Actor, market: MarketId, side: u8) -> Position {
    Position {
        owner: key_of(4, owner as u64),
        market: key_of(1, market as u64),
        side,
        collateral: 0,
        size_usd: 0,
        entry_price_q64: 0,
        funding_snapshot: 0,
        opened_slot: 0,
        bump: 0,
    }
}

impl Default for PlaintextEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl PlaintextEngine {
    pub fn new() -> Self {
        let start_ts = 1_800_000_000;
        let mut vault = empty_vault();
        vault.sol_usd_ts = start_ts;
        PlaintextEngine {
            vault,
            vault_usdc: 0,
            markets: vec![],
            positions: BTreeMap::new(),
            orders: BTreeMap::new(),
            lp: BTreeMap::new(),
            withdrawals: BTreeMap::new(),
            wallets: BTreeMap::new(),
            slot: 1_000,
            now: start_ts,
            events: vec![],
            sol_usd_e6: 150_000_000,
        }
    }

    /// Runs `f` as one transaction: on error every change is rolled back.
    fn tx<T>(&mut self, f: impl FnOnce(&mut Self) -> EResult<T>) -> EResult<T> {
        let backup = self.clone();
        let r = f(self);
        if r.is_err() {
            *self = backup;
        }
        r
    }

    /// SPL transfer out of the vault (pay_from_vault, lib.rs:1736): fails on insufficient balance.
    fn pay_from_vault(&mut self, to: Actor, amount: u64) -> EResult<()> {
        if amount == 0 {
            return Ok(());
        }
        req!(self.vault_usdc >= amount, "SPL: insufficient funds in vault_usdc");
        self.vault_usdc -= amount;
        *self.wallets.entry(to).or_default() += amount;
        Ok(())
    }

    fn transfer_in(&mut self, from: Actor, amount: u64) -> EResult<()> {
        let w = self.wallets.entry(from).or_default();
        req!(*w >= amount, "SPL: insufficient funds in owner_usdc");
        *w -= amount;
        self.vault_usdc += amount;
        Ok(())
    }

    fn view(&self, mi: MarketId) -> PriceView {
        let ms = &self.markets[mi];
        PriceView { twap: ms.twap, spot: ms.spot, sol_reserve: ms.sol_reserve, warming: false }
    }

    /// distribute_fee (lib.rs:1481), the pure part plus the keeper transfer.
    fn distribute_fee(&mut self, mi: MarketId, fee: u64, keeper_to: Actor) -> EResult<()> {
        let protocol = fee * 20 / 100;
        let keeper = protocol / 2;
        let creator = fee / 10;
        let insurance = fee / 10;
        let (creator_early, creator_locked) = ringside_launch::split_creator_fee(creator);
        let m = &mut self.markets[mi].m;
        self.vault.protocol_fees += protocol - keeper;
        m.creator_fees += creator_early;
        m.creator_fees_locked += creator_locked;
        m.insurance += insurance;
        self.vault.reserved += protocol - keeper + creator + insurance;
        self.events.push(Event::FeeSplit { market: mi, fee, protocol: protocol - keeper, keeper, creator, insurance });
        self.pay_from_vault(keeper_to, keeper)
    }

    fn cover(&mut self, mi: MarketId) {
        let before = self.markets[mi].m.insurance;
        hk::cover_with_insurance(&mut self.vault, &mut self.markets[mi].m);
        let spent = before - self.markets[mi].m.insurance;
        if spent > 0 {
            self.events.push(Event::InsuranceSpent { market: mi, amount: spent });
        }
    }

    /// The mark a crank would compute now, without mutating state.
    pub fn peek_mark(&self, mi: MarketId) -> u128 {
        let mut m = self.markets[mi].m.clone();
        rp::mark_price(&mut m, &self.view(mi), self.slot).0
    }

    /// A keeper's checkpoint sweep: refreshes every market with open interest at the current slot,
    /// which is what `checkpoint_upnl` gives `require_upnl_checkpoint` for LP operations.
    fn keeper_sweep(&mut self) -> EResult<()> {
        for mi in 0..self.markets.len() {
            self.crank_inner(mi)?;
        }
        Ok(())
    }

    /// crank_market (lib.rs:1696) minus the Tier 0 retirement volume window.
    fn crank_inner(&mut self, mi: MarketId) -> EResult<()> {
        let view = self.view(mi);
        let (now, slot) = (self.now, self.slot);
        let ms = &mut self.markets[mi];
        hk::accrue_funding(&mut ms.m, &self.vault, view.sol_reserve, now).map_err(err)?;
        let (mark, _) = rp::mark_price(&mut ms.m, &view, slot);
        rp::refresh_upnl(&mut self.vault, &mut ms.m, mark, slot);
        rp::roll_vol_ref(&mut ms.m, view.twap, slot);
        Ok(())
    }

    /// book_shortfall (lib.rs, F1).
    fn book_shortfall(&mut self, mi: MarketId, realized: i128, shortfall: u64) -> i128 {
        if shortfall == 0 {
            return realized;
        }
        let m = &mut self.markets[mi].m;
        m.trader_net_pnl -= shortfall as i128;
        m.reduce_only = true;
        m.adl_mode = true;
        realized - shortfall as i128
    }

    fn refund_order(&mut self, key: (Actor, MarketId, u8), reason: u8) -> EResult<FillOutcome> {
        let order = self.orders.remove(&key).expect("order");
        if order.collateral > 0 {
            self.vault.trader_collateral -= order.collateral;
            self.pay_from_vault(key.0, order.collateral)?;
        }
        Ok(FillOutcome::Refunded(reason))
    }

    /// execute_order (lib.rs:488-610).
    fn execute_inner(&mut self, keeper: Actor, key: (Actor, MarketId, u8)) -> EResult<FillOutcome> {
        let (trader, mi, side) = key;
        let order = self.orders.get(&key).cloned().ok_or_else(|| rev("AccountNotInitialized: order"))?;
        let slot = self.slot;
        req!(slot >= order.request_slot + rp::FILL_DELAY_SLOTS, "TooEarly");
        if slot >= order.request_slot + rp::ORDER_EXPIRY_SLOTS {
            return self.refund_order(key, rp::REJECT_EXPIRED);
        }
        let vault_balance = self.vault_usdc;
        let lp_value = rp::lp_assets(&self.vault, vault_balance);
        if order.kind == rp::ORDER_INCREASE && self.vault.paused {
            return self.refund_order(key, rp::REJECT_PAUSED);
        }
        let view = self.view(mi);
        let now = self.now;
        hk::accrue_funding(&mut self.markets[mi].m, &self.vault, view.sol_reserve, now).map_err(err)?;
        let (mark, clamped) = rp::mark_price(&mut self.markets[mi].m, &view, slot);
        let tier = self.markets[mi].m.tier;
        let tp = rp::tier_params(tier);
        let is_long = order.side == rp::SIDE_LONG;
        let px = rp::execution_price(mark, view.spot, is_long, order.kind == rp::ORDER_INCREASE);
        let within = if (order.kind == rp::ORDER_INCREASE) == is_long { px <= order.acceptable_price_q64 } else { px >= order.acceptable_price_q64 };
        if !within {
            return self.refund_order(key, rp::REJECT_PRICE);
        }
        if order.kind == rp::ORDER_INCREASE && view.warming {
            return self.refund_order(key, rp::REJECT_WARMUP);
        }
        let mut pos = self.positions.get(&key).cloned().expect("position created at request");
        let outcome;
        if order.kind == rp::ORDER_INCREASE {
            let curve_complete = self.markets[mi].curve_complete;
            {
                let market = &self.markets[mi].m;
                req!(!market.reduce_only && !clamped && (market.tier >= 1 || !curve_complete), "ReduceOnly");
            }
            rp::roll_vol_ref(&mut self.markets[mi].m, view.twap, slot);
            let vp = rp::vol_params(rp::vol_level(view.twap, rp::vol_baseline(&self.markets[mi].m, view.twap)));
            let fee = hk::mul_bps(order.size_usd, tp.fee_bps + vp.fee_surcharge_bps);
            // F2 (lib.rs execute_order): refund collateral that can't pay the open fee.
            let owed_now = if pos.size_usd > 0 { rp::funding_owed(&pos, self.markets[mi].m.funding_index) } else { 0 };
            if (pos.collateral as i128) - owed_now + (order.collateral as i128) < fee as i128 {
                return self.refund_order(key, rp::REJECT_COLLATERAL);
            }
            let mut funding_realised = 0;
            if pos.size_usd > 0 {
                let owed = rp::funding_owed(&pos, self.markets[mi].m.funding_index);
                pos.collateral = hk::apply_signed(pos.collateral, -owed).map_err(err)?;
                self.vault.trader_collateral = hk::apply_signed(self.vault.trader_collateral, -owed).map_err(err)?;
                funding_realised = owed;
                self.events.push(Event::FundingRealised { trader, market: mi, side, owed });
            }
            // lib.rs:554 — plain u64 arithmetic exactly as on-chain (overflow-checks = true).
            let new_collateral = pos.collateral + order.collateral - fee;
            let new_size = pos.size_usd + order.size_usd;
            req!((new_collateral as u128) * tp.max_leverage.min(vp.max_leverage) >= new_size as u128, "Leverage");
            let cap = rp::oi_cap(&self.markets[mi].m, &self.vault, view.sol_reserve, now).map_err(err)?.min(rp::lp_oi_cap(lp_value));
            let cap = (cap as u128 * vp.cap_bps / rp::BPS) as u64;
            let market = &mut self.markets[mi].m;
            let side_oi = if is_long { market.oi_long } else { market.oi_short };
            req!(side_oi + order.size_usd <= cap.saturating_mul(rp::GROSS_CAP_MULT), "OiCap");
            req!((new_size as u128) * rp::BPS <= (cap as u128) * rp::MAX_ACCOUNT_SHARE_BPS, "AccountCap");
            let delta = if is_long { order.size_usd as i128 } else { -(order.size_usd as i128) };
            let net_after = market.oi_long as i128 - market.oi_short as i128 + delta;
            let net_before = (market.oi_long as i128 - market.oi_short as i128).unsigned_abs();
            req!(
                net_after.unsigned_abs() <= net_before || net_after.unsigned_abs() * rp::BPS <= (cap as u128) * self.vault.skew_cap_bps as u128,
                "SkewCap"
            );
            let (old_size, old_entry, net0) = (pos.size_usd, pos.entry_price_q64, rp::net_oi(market));
            pos.entry_price_q64 = if pos.size_usd == 0 {
                px
            } else {
                let units = ((pos.size_usd as u128) << 64) / pos.entry_price_q64 + ((order.size_usd as u128) << 64) / px;
                if units == 0 { px } else { ((new_size as u128) << 64) / units } // F3
            };
            pos.size_usd = new_size;
            pos.collateral = new_collateral;
            pos.funding_snapshot = market.funding_index;
            pos.opened_slot = slot;
            if is_long { market.oi_long += order.size_usd } else { market.oi_short += order.size_usd }
            rp::sync_position(&mut self.vault, market, order.side, (old_size, old_entry), (pos.size_usd, pos.entry_price_q64), net0);
            
            req!(rp::net_oi(market) <= net0 || rp::net_within_lp(self.vault.net_oi_total, lp_value), "OiUtilization");
            self.vault.trader_collateral -= fee;
            self.distribute_fee(mi, fee, keeper)?;
            outcome = FillOutcome::Increased { fee, funding_realised };
        } else {
            let fee = hk::mul_bps(pos.size_usd, tp.fee_bps);
            let market = &mut self.markets[mi].m;
            let (payout, realized) = hk::settle_close(&pos, market, px, fee).map_err(err)?;
            self.vault.trader_collateral -= pos.collateral;
            market.trader_net_pnl += realized;
            let net0 = rp::net_oi(market);
            if is_long { market.oi_long -= pos.size_usd } else { market.oi_short -= pos.size_usd }
            rp::sync_position(&mut self.vault, market, order.side, (pos.size_usd, pos.entry_price_q64), (0, 0), net0);
            let fee_taken = fee.min(hk::apply_signed(pos.collateral, realized).unwrap_or(0));
            let funding_index = market.funding_index;
            self.distribute_fee(mi, fee_taken, keeper)?;
            let (payout, shortfall) = rp::lp_backed_payout(&self.vault, self.vault_usdc, payout);
            let realized = self.book_shortfall(mi, realized, shortfall);
            self.pay_from_vault(trader, payout)?;
            self.events.push(Event::Settled(Settlement {
                kind: SettleKind::Close,
                trader,
                market: mi,
                side,
                size_before: pos.size_usd,
                size_after: 0,
                collateral_before: pos.collateral,
                entry_q64: pos.entry_price_q64,
                funding_snapshot: pos.funding_snapshot,
                funding_index,
                mark_q64: mark,
                px_q64: px,
                tier,
                realized,
                fee_charged: fee_taken,
                payout,
                keeper_reward: 0,
                to_insurance: 0,
                shortfall,
            }));
            hk::reset_position(&mut pos);
            outcome = FillOutcome::Closed;
        }
        self.positions.insert(key, pos);
        self.orders.remove(&key);
        self.cover(mi);
        let ms = &mut self.markets[mi];
        rp::refresh_upnl(&mut self.vault, &mut ms.m, mark, slot);
        hk::check_budget(&mut ms.m, lp_value);
        Ok(outcome)
    }

    /// liquidate (lib.rs:612-661).
    fn liquidate_inner(&mut self, keeper: Actor, key: (Actor, MarketId, u8)) -> EResult<Settlement> {
        let (trader, mi, side) = key;
        let lp_value = rp::lp_assets(&self.vault, self.vault_usdc);
        let view = self.view(mi);
        let (now, slot) = (self.now, self.slot);
        hk::accrue_funding(&mut self.markets[mi].m, &self.vault, view.sol_reserve, now).map_err(err)?;
        let (mark, _) = rp::mark_price(&mut self.markets[mi].m, &view, slot);
        let tier = self.markets[mi].m.tier;
        let tp = rp::tier_params(tier);
        let mut pos = self.positions.get(&key).cloned().ok_or_else(|| rev("AccountNotInitialized: position"))?;
        req!(pos.size_usd > 0, "NoPosition");
        let market = &mut self.markets[mi].m;
        let equity = (pos.collateral as i128) + rp::pnl(&pos, mark) - rp::funding_owed(&pos, market.funding_index);
        let maintenance = hk::mul_bps(pos.size_usd, tp.maintenance_bps) as i128;
        req!(equity < maintenance, "Healthy");
        let equity_left = equity.max(0) as u64;
        let reward = hk::mul_bps(pos.size_usd, rp::LIQ_REWARD_BPS).min(rp::LIQ_REWARD_MAX).min(equity_left);
        let to_insurance = equity_left - reward;
        self.vault.trader_collateral -= pos.collateral;
        market.trader_net_pnl += (equity_left as i128) - (pos.collateral as i128);
        market.insurance += to_insurance;
        self.vault.reserved += to_insurance;
        let net0 = rp::net_oi(market);
        if pos.side == rp::SIDE_LONG { market.oi_long -= pos.size_usd } else { market.oi_short -= pos.size_usd }
        rp::sync_position(&mut self.vault, market, pos.side, (pos.size_usd, pos.entry_price_q64), (0, 0), net0);
        let funding_index = market.funding_index;
        self.pay_from_vault(keeper, reward)?;
        let s = Settlement {
            kind: SettleKind::Liquidation,
            trader,
            market: mi,
            side,
            size_before: pos.size_usd,
            size_after: 0,
            collateral_before: pos.collateral,
            entry_q64: pos.entry_price_q64,
            funding_snapshot: pos.funding_snapshot,
            funding_index,
            mark_q64: mark,
            px_q64: mark,
            tier,
            realized: (equity_left as i128) - (pos.collateral as i128),
            fee_charged: 0,
            payout: 0,
            keeper_reward: reward,
            to_insurance,
            shortfall: 0,
        };
        // Plaintext: the liquidated position is published in PositionClosed — that is its reveal.
        self.events.push(Event::Revealed { trader, market: mi, side, equity, maintenance });
        self.events.push(Event::Settled(s.clone()));
        hk::reset_position(&mut pos);
        self.positions.insert(key, pos);
        self.cover(mi);
        let ms = &mut self.markets[mi];
        rp::refresh_upnl(&mut self.vault, &mut ms.m, mark, slot);
        hk::check_budget(&mut ms.m, lp_value);
        Ok(s)
    }

    /// auto_deleverage (lib.rs:663-723). The keeper passes every other open position (the honest
    /// ranking proof the real keeper gives). `Ok(None)` = the market had recovered: ADL mode cleared
    /// and nobody was deleveraged (the instruction still succeeds and keeps that state change).
    fn adl_inner(&mut self, key: (Actor, MarketId, u8)) -> EResult<Option<Settlement>> {
        let (trader, mi, side) = key;
        let was_adl = self.markets[mi].m.adl_mode;
        // Price first, then the unrealised profit and LP value at that mark, then the budget check
        // (a stale snapshot must not be able to start ADL).
        let view = self.view(mi);
        let (now, slot) = (self.now, self.slot);
        hk::accrue_funding(&mut self.markets[mi].m, &self.vault, view.sol_reserve, now).map_err(err)?;
        let (mark, _) = rp::mark_price(&mut self.markets[mi].m, &view, slot);
        rp::refresh_upnl(&mut self.vault, &mut self.markets[mi].m, mark, slot);
        let lp_value = rp::lp_assets(&self.vault, self.vault_usdc);
        self.cover(mi);
        hk::check_budget(&mut self.markets[mi].m, lp_value);
        if !self.markets[mi].m.adl_mode {
            req!(was_adl, "NotAdl");
            return Ok(None);
        }
        let mut pos = self.positions.get(&key).cloned().ok_or_else(|| rev("AccountNotInitialized: position"))?;
        req!(pos.size_usd > 0 && rp::pnl(&pos, mark) > 0, "NotProfitable");
        let market_fi = self.markets[mi].m.funding_index;
        let target = hk::profit_ratio(&pos, mark, market_fi);
        let open_positions = self.markets[mi].m.open_positions;
        let enforce = open_positions > 0 && open_positions <= rp::ADL_FULL_ORDER_MAX;
        let mut open_others: u32 = 0;
        for (k, other) in self.positions.iter() {
            if k.1 != mi || *k == key || other.size_usd == 0 {
                continue;
            }
            req!(hk::profit_ratio(other, mark, market_fi) <= target, "AdlWrongTarget");
            open_others += 1;
        }
        if enforce {
            req!(open_others + 1 == open_positions, "AdlIncomplete");
        }
        let tier = self.markets[mi].m.tier;
        let px = rp::execution_price(mark, view.spot, pos.side == rp::SIDE_LONG, false);
        let market = &mut self.markets[mi].m;
        let (payout, realized) = hk::settle_close(&pos, market, px, 0).map_err(err)?;
        self.vault.trader_collateral -= pos.collateral;
        market.trader_net_pnl += realized;
        let net0 = rp::net_oi(market);
        if pos.side == rp::SIDE_LONG { market.oi_long -= pos.size_usd } else { market.oi_short -= pos.size_usd }
        rp::sync_position(&mut self.vault, market, pos.side, (pos.size_usd, pos.entry_price_q64), (0, 0), net0);
        let funding_index = market.funding_index;
        let (payout, shortfall) = rp::lp_backed_payout(&self.vault, self.vault_usdc, payout);
        let realized = self.book_shortfall(mi, realized, shortfall);
        self.pay_from_vault(trader, payout)?;
        let s = Settlement {
            kind: SettleKind::Adl,
            trader,
            market: mi,
            side,
            size_before: pos.size_usd,
            size_after: 0,
            collateral_before: pos.collateral,
            entry_q64: pos.entry_price_q64,
            funding_snapshot: pos.funding_snapshot,
            funding_index,
            mark_q64: mark,
            px_q64: px,
            tier,
            realized,
            fee_charged: 0,
            payout,
            keeper_reward: 0,
            to_insurance: 0,
            shortfall,
        };
        self.events.push(Event::Settled(s.clone()));
        hk::reset_position(&mut pos);
        self.positions.insert(key, pos);
        self.cover(mi);
        let ms = &mut self.markets[mi];
        rp::refresh_upnl(&mut self.vault, &mut ms.m, mark, slot);
        Ok(Some(s))
    }
}

impl PerpsEngine for PlaintextEngine {
    fn name(&self) -> &'static str {
        "plaintext-main"
    }
    fn capabilities(&self) -> Capabilities {
        Capabilities { partial_liquidation: false, reveal: false, adl: true }
    }
    fn mint_to(&mut self, who: Actor, amount: u64) {
        *self.wallets.entry(who).or_default() += amount;
    }
    fn new_market(&mut self, cfg: MarketCfg) -> MarketId {
        let id = self.markets.len();
        let mut m = empty_market(cfg.tier, cfg.price_q64, id);
        m.created_slot = self.slot;
        m.band_anchor_slot = self.slot;
        m.last_funding_ts = self.now;
        self.markets.push(MarketState { m, twap: cfg.price_q64, spot: cfg.price_q64, sol_reserve: cfg.sol_reserve, curve_complete: false });
        id
    }
    fn advance(&mut self, slots: u64) {
        self.slot += slots;
        self.now += (slots as i64 * SLOT_MS) / 1_000;
        self.vault.sol_usd_e6 = self.sol_usd_e6;
        self.vault.sol_usd_ts = self.now;
    }
    fn set_price(&mut self, market: MarketId, twap_q64: u128, spot_q64: u128) {
        let ms = &mut self.markets[market];
        ms.twap = twap_q64;
        ms.spot = spot_q64;
    }
    /// deposit_liquidity (lib.rs:276).
    fn lp_deposit(&mut self, lp: Actor, amount: u64) -> EResult<u64> {
        self.tx(|s| {
            req!(!s.vault.paused, "Paused");
            req!(amount > 0, "ZeroAmount");
            s.keeper_sweep()?;
            let assets = rp::lp_assets(&s.vault, s.vault_usdc);
            let shares = hk::shares_for(&s.vault, assets, amount).map_err(err)?;
            s.transfer_in(lp, amount)?;
            s.vault.total_shares += shares;
            *s.lp.entry(lp).or_default() += shares;
            Ok(shares)
        })
    }
    /// request_withdrawal (lib.rs:308).
    fn lp_request_withdrawal(&mut self, lp: Actor, shares: u64) -> EResult<()> {
        self.tx(|s| {
            let have = s.lp.get(&lp).copied().unwrap_or(0);
            req!(shares > 0 && shares <= have, "ZeroAmount");
            let now = s.now;
            let assets = rp::lp_assets(&s.vault, s.vault_usdc);
            let total_shares = s.vault.total_shares;
            *s.lp.get_mut(&lp).unwrap() -= shares;
            let r = s.withdrawals.entry(lp).or_insert_with(|| WithdrawalRequest {
                owner: key_of(5, lp as u64),
                shares: 0,
                unlock_ts: 0,
                bump: 0,
                request_assets: 0,
                request_total_shares: 0,
                cancel_ts: 0,
            });
            let since = if r.shares == 0 {
                Some(r.cancel_ts)
            } else {
                let expiry = r.unlock_ts.saturating_add(rp::WITHDRAWAL_WINDOW_SECONDS);
                (now > expiry).then_some(expiry)
            };
            if let Some(t) = since {
                req!(now >= t.saturating_add(rp::WITHDRAWAL_RECANCEL_COOLDOWN), "WithdrawalCooldown");
            }
            r.shares += shares;
            r.unlock_ts = now + rp::WITHDRAW_DELAY_SECONDS;
            r.request_assets = assets;
            r.request_total_shares = total_shares;
            Ok(())
        })
    }
    /// withdraw_liquidity (lib.rs:352). The request account stays (shares go to 0) — the program
    /// closes it on completion; modelled as a fresh request next time.
    fn lp_withdraw(&mut self, lp: Actor) -> EResult<u64> {
        self.tx(|s| {
            let now = s.now;
            let r = s.withdrawals.get(&lp).cloned().ok_or_else(|| rev("AccountNotInitialized: request"))?;
            let shares = r.shares;
            req!(now >= r.unlock_ts, "WithdrawalLocked");
            req!(now <= r.unlock_ts.saturating_add(rp::WITHDRAWAL_WINDOW_SECONDS), "WithdrawalExpired");
            req!(shares > 0, "ZeroAmount");
            s.keeper_sweep()?;
            let assets = rp::lp_assets(&s.vault, s.vault_usdc);
            let mut amount = rp::assets_for_shares(shares, assets, s.vault.total_shares).map_err(err)?;
            if r.request_total_shares > 0 {
                amount = amount.min(rp::assets_for_shares(shares, r.request_assets, r.request_total_shares).map_err(err)?);
            }
            let remaining = assets.saturating_sub(amount);
            req!(rp::net_within_lp(s.vault.net_oi_total, remaining), "OiUtilization");
            // F1: every market's lp_needed against what remains (direct path: every market passed, fresh).
            let need = s.markets.iter().map(|x| rp::lp_needed(&x.m)).max().unwrap_or(0);
            req!(remaining >= need, "OiUtilization");
            s.vault.total_shares -= shares;
            s.pay_from_vault(lp, amount)?;
            s.withdrawals.remove(&lp);
            Ok(amount)
        })
    }
    /// request_order (lib.rs:426).
    fn request_order(&mut self, o: OrderReq) -> EResult<()> {
        self.tx(|s| {
            req!(o.side <= 1 && o.kind <= 1, "BadArgs");
            req!(o.acceptable_price_q64 > 0, "AcceptablePriceRequired");
            req!(o.market < s.markets.len(), "BadMarket");
            let key = (o.trader, o.market, o.side);
            req!(!s.orders.contains_key(&key), "order account already in use");
            if o.kind == rp::ORDER_INCREASE {
                req!(!s.vault.paused, "Paused");
                req!(o.size_usd > 0 && o.collateral > 0, "ZeroAmount");
                req!(!s.markets[o.market].m.reduce_only, "ReduceOnly");
                s.transfer_in(o.trader, o.collateral)?;
                s.vault.trader_collateral += o.collateral;
            } else {
                let size = s.positions.get(&key).map(|p| p.size_usd).unwrap_or(0);
                req!(size > 0, "NoPosition");
            }
            s.positions.entry(key).or_insert_with(|| new_position(o.trader, o.market, o.side));
            s.orders.insert(
                key,
                OrderRequest {
                    owner: key_of(4, o.trader as u64),
                    market: key_of(1, o.market as u64),
                    side: o.side,
                    kind: o.kind,
                    collateral: if o.kind == rp::ORDER_INCREASE { o.collateral } else { 0 },
                    size_usd: o.size_usd,
                    acceptable_price_q64: o.acceptable_price_q64,
                    request_slot: s.slot,
                    bump: 0,
                    rent_payer: Pubkey::default(),
                    opening: false,
                },
            );
            Ok(())
        })
    }
    fn execute_order(&mut self, keeper: Actor, trader: Actor, market: MarketId, side: u8) -> EResult<FillOutcome> {
        self.tx(|s| s.execute_inner(keeper, (trader, market, side)))
    }
    /// cancel_order (lib.rs:476).
    fn cancel_order(&mut self, trader: Actor, market: MarketId, side: u8) -> EResult<()> {
        self.tx(|s| {
            let key = (trader, market, side);
            let o = s.orders.get(&key).cloned().ok_or_else(|| rev("AccountNotInitialized: order"))?;
            req!(s.slot >= o.request_slot + rp::ORDER_EXPIRY_SLOTS, "NotExpired");
            if o.collateral > 0 {
                s.vault.trader_collateral -= o.collateral;
                s.pay_from_vault(trader, o.collateral)?;
            }
            s.orders.remove(&key);
            Ok(())
        })
    }
    fn crank(&mut self, market: MarketId) -> EResult<()> {
        self.tx(|s| s.crank_inner(market))
    }
    fn liquidate(&mut self, keeper: Actor, trader: Actor, market: MarketId, side: u8) -> EResult<Settlement> {
        self.tx(|s| s.liquidate_inner(keeper, (trader, market, side)))
    }
    fn auto_deleverage(&mut self, _keeper: Actor, trader: Actor, market: MarketId, side: u8) -> EResult<Option<Settlement>> {
        self.tx(|s| s.adl_inner((trader, market, side)))
    }
    fn snapshot(&self) -> Snapshot {
        let markets = (0..self.markets.len())
            .map(|i| {
                let m = &self.markets[i].m;
                MarketView {
                    tier: m.tier,
                    oi_long: m.oi_long,
                    oi_short: m.oi_short,
                    funding_index: m.funding_index,
                    insurance: m.insurance,
                    creator_fees: m.creator_fees,
                    creator_fees_locked: m.creator_fees_locked,
                    trader_net_pnl: m.trader_net_pnl,
                    upnl_snap: m.upnl_snap,
                    units_long: m.units_long,
                    units_short: m.units_short,
                    open_positions: m.open_positions,
                    adl_mode: m.adl_mode,
                    reduce_only: m.reduce_only,
                    mark_q64: self.peek_mark(i),
                    spot_q64: self.markets[i].spot,
                }
            })
            .collect();
        Snapshot {
            vault_usdc: self.vault_usdc,
            trader_collateral: self.vault.trader_collateral,
            reserved: self.vault.reserved,
            protocol_fees: self.vault.protocol_fees,
            unrealised_profit: self.vault.unrealised_profit,
            total_shares: self.vault.total_shares,
            net_oi_total: self.vault.net_oi_total,
            oi_markets: self.vault.oi_markets,
            markets,
            positions: self
                .positions
                .iter()
                .filter(|(_, p)| p.size_usd > 0 || p.collateral > 0)
                .map(|(k, p)| PositionView {
                    trader: k.0,
                    market: k.1,
                    side: k.2,
                    size_usd: p.size_usd,
                    collateral: p.collateral,
                    entry_q64: p.entry_price_q64,
                    funding_snapshot: p.funding_snapshot,
                })
                .collect(),
            pending_collateral: self.orders.iter().map(|(k, o)| (*k, o.collateral)).collect(),
            lp_shares: self.lp.clone(),
            withdrawal_shares: self.withdrawals.iter().map(|(k, r)| (*k, r.shares)).collect(),
            wallets: self.wallets.clone(),
        }
    }
    fn take_events(&mut self) -> Vec<Event> {
        std::mem::take(&mut self.events)
    }
}
