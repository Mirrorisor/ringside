//! The pluggable engine interface. The invariant suite (`invariants.rs`) and the proptest
//! strategies (`strategies.rs`) only talk to a `PerpsEngine`, so the same suite runs against the
//! plaintext implementation on main (`plaintext::PlaintextEngine`) today and against the encrypted
//! private-market implementation later by adding one more adapter (see README.md).

use std::collections::BTreeMap;

/// Anyone holding USDC: traders, LPs, keepers. Plain ids; adapters map them to keys.
pub type Actor = u32;
pub type MarketId = usize;

pub const SIDE_LONG: u8 = 0;
pub const SIDE_SHORT: u8 = 1;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EngineError {
    /// The instruction failed and every state change was rolled back (a reverted transaction).
    Reverted(String),
    /// The engine does not implement this operation (e.g. partial liquidation on main).
    Unsupported,
}
pub type EResult<T> = Result<T, EngineError>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SettleKind {
    Close,
    Liquidation,
    PartialLiquidation,
    Adl,
}

/// What happened when an order was processed by `execute_order`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FillOutcome {
    /// Increase filled: new size/collateral/entry of the position.
    Increased { fee: u64, funding_realised: i128 },
    /// Close filled (see the `Settlement` event for numbers).
    Closed,
    /// Order refunded instead of filled (reason code as in the program's `REJECT_*`).
    Refunded(u8),
}

/// One settlement as the engine computed it. Inputs (`*_before`, mark, index) let the invariant
/// suite recompute the expected values independently with exact rationals.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Settlement {
    pub kind: SettleKind,
    pub trader: Actor,
    pub market: MarketId,
    pub side: u8,
    pub size_before: u64,
    pub size_after: u64,
    pub collateral_before: u64,
    pub entry_q64: u128,
    pub funding_snapshot: i128,
    pub funding_index: i128,
    /// Mark used for eligibility (liquidation/ADL); the fill price `px` is used for settlement.
    pub mark_q64: u128,
    pub px_q64: u128,
    pub tier: u8,
    /// Trader-side realised PnL net of funding, as booked by the engine.
    pub realized: i128,
    pub fee_charged: u64,
    pub payout: u64,
    pub keeper_reward: u64,
    pub to_insurance: u64,
    /// F1: profit the vault could not pay from LP-owned funds (`lp_backed_payout`); `realized` already
    /// excludes it (the trader was paid `payout`, not this).
    pub shortfall: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Event {
    Settled(Settlement),
    /// A private position was disclosed (encrypted engines). Plaintext engines emit one for every
    /// liquidation because the liquidated position's numbers are published in `PositionClosed`.
    Revealed { trader: Actor, market: MarketId, side: u8, equity: i128, maintenance: i128 },
    /// Fee split of one fill: protocol (vault), keeper (paid out), creator early/locked, insurance.
    FeeSplit { market: MarketId, fee: u64, protocol: u64, keeper: u64, creator: u64, insurance: u64 },
    InsuranceSpent { market: MarketId, amount: u64 },
    FundingRealised { trader: Actor, market: MarketId, side: u8, owed: i128 },
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PositionView {
    pub trader: Actor,
    pub market: MarketId,
    pub side: u8,
    pub size_usd: u64,
    pub collateral: u64,
    pub entry_q64: u128,
    pub funding_snapshot: i128,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct MarketView {
    pub tier: u8,
    pub oi_long: u64,
    pub oi_short: u64,
    pub funding_index: i128,
    pub insurance: u64,
    pub creator_fees: u64,
    pub creator_fees_locked: u64,
    pub trader_net_pnl: i128,
    pub upnl_snap: u64,
    pub units_long: u128,
    pub units_short: u128,
    pub open_positions: u32,
    pub adl_mode: bool,
    pub reduce_only: bool,
    /// The mark the engine would use right now (banded TWAP), without mutating state.
    pub mark_q64: u128,
    pub spot_q64: u128,
}

/// A plaintext view of the whole system. An encrypted adapter produces it through a
/// test-only decryption oracle (the suite never needs it on-chain).
#[derive(Clone, Debug, Default)]
pub struct Snapshot {
    pub vault_usdc: u64,
    pub trader_collateral: u64,
    pub reserved: u64,
    pub protocol_fees: u64,
    pub unrealised_profit: u64,
    pub total_shares: u64,
    pub net_oi_total: u64,
    pub oi_markets: u32,
    pub markets: Vec<MarketView>,
    pub positions: Vec<PositionView>,
    /// Escrowed collateral of pending increase orders, keyed by (trader, market, side).
    pub pending_collateral: BTreeMap<(Actor, MarketId, u8), u64>,
    pub lp_shares: BTreeMap<Actor, u64>,
    pub withdrawal_shares: BTreeMap<Actor, u64>,
    pub wallets: BTreeMap<Actor, u64>,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Capabilities {
    pub partial_liquidation: bool,
    pub reveal: bool,
    pub adl: bool,
}

#[derive(Clone, Copy, Debug)]
pub struct OrderReq {
    pub trader: Actor,
    pub market: MarketId,
    pub side: u8,
    /// 0 = increase, 1 = full close (program `ORDER_INCREASE` / `ORDER_CLOSE`).
    pub kind: u8,
    pub collateral: u64,
    pub size_usd: u64,
    pub acceptable_price_q64: u128,
}

/// Market configuration for `new_market`.
#[derive(Clone, Copy, Debug)]
pub struct MarketCfg {
    pub tier: u8,
    pub price_q64: u128,
    /// SOL (lamports) behind the price: sizes the per-side OI cap.
    pub sol_reserve: u64,
}

pub trait PerpsEngine {
    fn name(&self) -> &'static str;
    fn capabilities(&self) -> Capabilities;

    /// Gives an actor USDC out of thin air (test setup only; counted as external supply).
    fn mint_to(&mut self, who: Actor, amount: u64);
    fn new_market(&mut self, cfg: MarketCfg) -> MarketId;
    /// Moves the clock (slots; unix time advances 400 ms per slot) and refreshes the SOL price.
    fn advance(&mut self, slots: u64);
    /// Sets the market's price feed: the TWAP the mark is banded from and the spot price.
    fn set_price(&mut self, market: MarketId, twap_q64: u128, spot_q64: u128);

    fn lp_deposit(&mut self, lp: Actor, amount: u64) -> EResult<u64>;
    fn lp_request_withdrawal(&mut self, lp: Actor, shares: u64) -> EResult<()>;
    fn lp_withdraw(&mut self, lp: Actor) -> EResult<u64>;

    fn request_order(&mut self, o: OrderReq) -> EResult<()>;
    fn execute_order(&mut self, keeper: Actor, trader: Actor, market: MarketId, side: u8) -> EResult<FillOutcome>;
    fn cancel_order(&mut self, trader: Actor, market: MarketId, side: u8) -> EResult<()>;
    fn crank(&mut self, market: MarketId) -> EResult<()>;

    fn liquidate(&mut self, keeper: Actor, trader: Actor, market: MarketId, side: u8) -> EResult<Settlement>;
    fn liquidate_partial(&mut self, _keeper: Actor, _trader: Actor, _market: MarketId, _side: u8) -> EResult<Settlement> {
        Err(EngineError::Unsupported)
    }
    /// `Ok(None)`: the market had recovered, ADL mode cleared and nobody was deleveraged.
    fn auto_deleverage(&mut self, keeper: Actor, trader: Actor, market: MarketId, side: u8) -> EResult<Option<Settlement>>;
    /// Disclose a private position (encrypted engines). Must only succeed for liquidatable ones.
    fn reveal(&mut self, _trader: Actor, _market: MarketId, _side: u8) -> EResult<()> {
        Err(EngineError::Unsupported)
    }

    fn snapshot(&self) -> Snapshot;
    /// Events emitted since the last call (drained).
    fn take_events(&mut self) -> Vec<Event>;
}
