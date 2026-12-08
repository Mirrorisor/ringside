//! Proptest strategies and the generic sequence runner. Nothing here knows which engine it drives.

use proptest::prelude::*;

use crate::engine::*;
use crate::invariants::{self, Ledger};

pub const TRADERS: u32 = 12;
pub const LP0: Actor = 100;
pub const LPS: u32 = 3;
pub const KEEPER: Actor = 200;
pub const WALLET: u64 = 10_000_000_000_000; // $10M each (6 dp)

#[derive(Clone, Debug)]
pub enum Op {
    Advance(u64),
    /// A sustained trend: `windows` TWAP windows, each moving the TWAP by `bps` and cranking, so
    /// the banded mark follows (drives big unrealised PnL, ADL mode, solvency stress).
    Ramp { market: usize, bps: i32, windows: u8 },
    /// Moves the TWAP by `twap_bps` (relative) and sets spot = twap x (1 + spot_bps).
    Price { market: usize, twap_bps: i32, spot_bps: i32 },
    LpDeposit { lp: u32, amount: u64 },
    LpRequest { lp: u32, pct: u8 },
    LpWithdraw { lp: u32 },
    /// request_order(increase) and, if `fill`, wait FILL_DELAY_SLOTS and execute it.
    Open { trader: u32, market: usize, side: u8, collateral: u64, lev_x10: u32, fill: bool },
    Close { trader: u32, market: usize, side: u8, fill: bool },
    Execute { trader: u32, market: usize, side: u8 },
    Cancel { trader: u32, market: usize, side: u8 },
    Crank { market: usize },
    Liquidate { trader: u32, market: usize, side: u8 },
    LiquidatePartial { trader: u32, market: usize, side: u8 },
    Adl { trader: u32, market: usize, side: u8 },
    Reveal { trader: u32, market: usize, side: u8 },
    /// Keeper sweep: try to liquidate every open position on the market.
    LiqSweep { market: usize },
    /// Keeper ADL loop: while the market is in ADL mode, deleverage the top-ranked profitable
    /// position (at most `max` times).
    AdlSweep { market: usize, max: u8 },
    /// `hours` of time, cranking the market every hour (funding accrues on a skewed book).
    FundingAccrue { market: usize, hours: u8 },
}

#[derive(Clone, Debug)]
pub struct Setup {
    pub markets: Vec<MarketCfg>,
    pub lp_seed: u64,
}

pub fn setup_strategy() -> impl Strategy<Value = Setup> {
    let market = (0u8..3, 30u32..70, 13u64..16).prop_map(|(tier, p, r)| MarketCfg { tier, price_q64: 1u128 << p, sol_reserve: 10u64.pow(r as u32) });
    (prop::collection::vec(market, 1..3), log_u64(1_000_000_000, 20_000_000_000_000)).prop_map(|(markets, lp_seed)| Setup { markets, lp_seed })
}

pub fn op_strategy(n_markets: usize) -> impl Strategy<Value = Op> {
    let m = 0..n_markets;
    let t = 0..TRADERS;
    let side = 0u8..2;
    prop_oneof![
        3 => (1u64..2_000).prop_map(Op::Advance),
        1 => Just(Op::Advance(90_000)),     // ~10 h: funding and band catch-up
        1 => Just(Op::Advance(250_000)),    // > 24 h: LP withdrawal unlocks
        4 => (m.clone(), -1_400i32..1_400, -300i32..300).prop_map(|(market, twap_bps, spot_bps)| Op::Price { market, twap_bps, spot_bps }),
        2 => (m.clone(), prop_oneof![-1_400i32..-500, 500i32..1_400], 1u8..12).prop_map(|(market, bps, windows)| Op::Ramp { market, bps, windows }),
        1 => (m.clone(), -6_000i32..15_000, -2_500i32..2_500).prop_map(|(market, twap_bps, spot_bps)| Op::Price { market, twap_bps, spot_bps }),
        2 => (0..LPS, log_u64(1_000_000, 1_000_000_000_000)).prop_map(|(lp, amount)| Op::LpDeposit { lp, amount }),
        1 => (0..LPS, 1u8..=100).prop_map(|(lp, pct)| Op::LpRequest { lp, pct }),
        1 => (0..LPS).prop_map(|lp| Op::LpWithdraw { lp }),
        8 => (t.clone(), m.clone(), side.clone(), log_u64(1, 50_000_000_000), prop_oneof![3 => 1u32..21, 1 => 1u32..120], prop::bool::weighted(0.85))
            .prop_map(|(trader, market, side, collateral, lev_x10, fill)| Op::Open { trader, market, side, collateral, lev_x10, fill }),
        4 => (t.clone(), m.clone(), side.clone(), prop::bool::weighted(0.85)).prop_map(|(trader, market, side, fill)| Op::Close { trader, market, side, fill }),
        2 => (t.clone(), m.clone(), side.clone()).prop_map(|(trader, market, side)| Op::Execute { trader, market, side }),
        1 => (t.clone(), m.clone(), side.clone()).prop_map(|(trader, market, side)| Op::Cancel { trader, market, side }),
        2 => m.clone().prop_map(|market| Op::Crank { market }),
        4 => (t.clone(), m.clone(), side.clone()).prop_map(|(trader, market, side)| Op::Liquidate { trader, market, side }),
        1 => (t.clone(), m.clone(), side.clone()).prop_map(|(trader, market, side)| Op::LiquidatePartial { trader, market, side }),
        2 => (t.clone(), m.clone(), side.clone()).prop_map(|(trader, market, side)| Op::Adl { trader, market, side }),
        1 => (t, m, side).prop_map(|(trader, market, side)| Op::Reveal { trader, market, side }),
    ]
}

/// Op mixes for the campaign. `Mixed` is the original `op_strategy`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Profile {
    Mixed,
    /// Heavy LP deposit / withdrawal-request / withdrawal churn interleaved with trading and time.
    LpChurn,
    /// Skewed books held over long funding periods, with increases that realise funding.
    Funding,
    /// Liquidation cascades: many leveraged positions on one side, sharp adverse moves inside the
    /// TWAP band, keeper liquidation and ADL sweeps after every window.
    Cascade,
    /// All of the above blocks mixed together.
    Everything,
}
pub const PROFILES: [Profile; 5] = [Profile::Mixed, Profile::LpChurn, Profile::Funding, Profile::Cascade, Profile::Everything];

fn single(n_markets: usize) -> BoxedStrategy<Vec<Op>> {
    op_strategy(n_markets).prop_map(|o| vec![o]).boxed()
}

fn lp_ops(n_markets: usize) -> BoxedStrategy<Vec<Op>> {
    let m = 0..n_markets;
    prop_oneof![
        3 => (0..LPS, log_u64(1_000_000, 2_000_000_000_000)).prop_map(|(lp, amount)| vec![Op::LpDeposit { lp, amount }]),
        3 => (0..LPS, 1u8..=100).prop_map(|(lp, pct)| vec![Op::LpRequest { lp, pct }]),
        3 => (0..LPS).prop_map(|lp| vec![Op::LpWithdraw { lp }]),
        // A full cycle with trading time in between: deposit, request, > 24 h of funding, withdraw.
        2 => (0..LPS, log_u64(1_000_000, 2_000_000_000_000), 1u8..=100, m, 25u8..40).prop_map(|(lp, amount, pct, market, hours)| vec![
            Op::LpDeposit { lp, amount }, Op::LpRequest { lp, pct }, Op::FundingAccrue { market, hours }, Op::LpWithdraw { lp }
        ]),
    ]
    .boxed()
}

fn funding_block(n_markets: usize) -> BoxedStrategy<Vec<Op>> {
    (0..n_markets, 0u8..2, 2u32..TRADERS, log_u64(10_000_000, 5_000_000_000), 10u32..30, 1u8..60, prop::bool::ANY)
        .prop_map(|(market, side, n, collateral, lev_x10, hours, close)| {
            let mut v: Vec<Op> = (0..n).map(|t| Op::Open { trader: t, market, side, collateral: collateral / (1 + t as u64 % 3), lev_x10, fill: true }).collect();
            v.push(Op::Open { trader: n % TRADERS, market, side: 1 - side, collateral: collateral / 4 + 1, lev_x10: 10, fill: true });
            v.push(Op::FundingAccrue { market, hours });
            // Increases realise the accrued funding into collateral.
            v.push(Op::Open { trader: 0, market, side, collateral: collateral / 10 + 1_000_000, lev_x10: 10, fill: true });
            v.push(Op::Open { trader: n % TRADERS, market, side: 1 - side, collateral: collateral / 10 + 1_000_000, lev_x10: 10, fill: true });
            v.push(Op::LiqSweep { market });
            if close {
                v.extend((0..n).map(|t| Op::Close { trader: t, market, side, fill: true }));
            }
            v
        })
        .boxed()
}

fn cascade_block(n_markets: usize) -> BoxedStrategy<Vec<Op>> {
    (0..n_markets, 0u8..2, 3u32..TRADERS, log_u64(10_000_000, 5_000_000_000), 12u32..100, 300i32..1_450, 1u8..8, prop::bool::weighted(0.3))
        .prop_map(|(market, side, n, collateral, lev_x10, drop, windows, rebound)| {
            let mut v: Vec<Op> = (0..n)
                .map(|t| Op::Open { trader: t, market, side, collateral: collateral * (1 + t as u64 % 4) / 2 + 1, lev_x10: (lev_x10 - (t * 3).min(lev_x10 - 10)).max(10), fill: true })
                .collect();
            // Counterparties on the other side: they become ADL targets when the cascade pays them.
            v.push(Op::Open { trader: n % TRADERS, market, side: 1 - side, collateral, lev_x10: 20, fill: true });
            v.push(Op::Open { trader: (n + 1) % TRADERS, market, side: 1 - side, collateral: collateral / 2 + 1, lev_x10: 30, fill: true });
            let adverse = if side == SIDE_LONG { -drop } else { drop };
            for _ in 0..windows {
                v.push(Op::Ramp { market, bps: adverse, windows: 1 });
                v.push(Op::LiqSweep { market });
                v.push(Op::AdlSweep { market, max: 4 });
            }
            if rebound {
                v.push(Op::Ramp { market, bps: -adverse, windows: 2 });
                v.push(Op::LiqSweep { market });
            }
            v.push(Op::Close { trader: n % TRADERS, market, side: 1 - side, fill: true });
            v.push(Op::AdlSweep { market, max: 8 });
            v
        })
        .boxed()
}

pub fn block_strategy(n_markets: usize, p: Profile) -> BoxedStrategy<Vec<Op>> {
    let u = |v: Vec<(u32, BoxedStrategy<Vec<Op>>)>| proptest::strategy::Union::new_weighted(v).boxed();
    match p {
        Profile::Mixed => single(n_markets),
        Profile::LpChurn => u(vec![(5, single(n_markets)), (4, lp_ops(n_markets)), (1, funding_block(n_markets))]),
        Profile::Funding => u(vec![(4, single(n_markets)), (3, funding_block(n_markets)), (1, lp_ops(n_markets))]),
        Profile::Cascade => u(vec![(3, single(n_markets)), (3, cascade_block(n_markets)), (1, lp_ops(n_markets))]),
        Profile::Everything => u(vec![(6, single(n_markets)), (2, lp_ops(n_markets)), (2, funding_block(n_markets)), (2, cascade_block(n_markets))]),
    }
}

/// A scenario made of blocks (single ops or composite cascades / LP cycles / funding periods),
/// flattened. Shrinking removes whole blocks, then the op-deletion pass in `shrink` removes ops.
pub fn profile_strategy(max_blocks: usize, p: Profile) -> impl Strategy<Value = (Setup, Vec<Op>)> {
    setup_strategy().prop_flat_map(move |s| {
        let n = s.markets.len();
        (Just(s), prop::collection::vec(block_strategy(n, p), 1..max_blocks).prop_map(|b| b.into_iter().flatten().collect::<Vec<Op>>()))
    })
}

pub fn scenario_strategy(max_ops: usize) -> impl Strategy<Value = (Setup, Vec<Op>)> {
    setup_strategy().prop_flat_map(move |s| {
        let n = s.markets.len();
        (Just(s), prop::collection::vec(op_strategy(n), 1..max_ops))
    })
}

/// Log-uniform u64 in [lo, hi): sizes and amounts spread evenly over orders of magnitude.
pub fn log_u64(lo: u64, hi: u64) -> impl Strategy<Value = u64> {
    let (a, b) = ((lo.max(1) as f64).ln(), (hi as f64).ln());
    (0.0f64..1.0).prop_map(move |t| ((a + (b - a) * t).exp() as u64).clamp(lo, hi.saturating_sub(1).max(lo)))
}

fn bps(v: u128, b: i32) -> u128 {
    (v.saturating_mul((10_000 + b as i64).max(1) as u128) / 10_000).max(1)
}

#[derive(Clone, Debug, Default)]
pub struct RunOpts {
    /// Fail on INV-1s (mark-to-market solvency) too, not only count it.
    pub strict_mtm: bool,
    /// Count breaks classified as the known F1 (see `classify_known`) instead of failing, and keep
    /// checking every other invariant for the rest of the run, so new breaks stand out.
    pub tolerate_known: bool,
}

/// Classifies an INV-1 cash-solvency break as the known F1 (tests/regressions.rs): it happened in
/// an op whose settlements paid traders more realised profit than the LP equity before the op,
/// i.e. a winner was paid out of collateral/escrow/reserved because LP capital ran out. Anything
/// else (including INV-1 breaks without such a payout) is a NEW break.
pub fn classify_known(err: &str, before: &crate::engine::Snapshot, events: &[Event]) -> Option<&'static str> {
    if !err.starts_with("INV-1 insolvent") {
        return None;
    }
    let profit: i128 = events.iter().filter_map(|e| if let Event::Settled(s) = e { Some(s.realized.max(0)) } else { None }).sum();
    (profit > invariants::lp_equity(before)).then_some("F1")
}

/// Builds the engine state for `setup` (markets, funded wallets, a first LP deposit).
pub fn init<E: PerpsEngine>(e: &mut E, setup: &Setup, l: &mut Ledger) {
    for m in &setup.markets {
        e.new_market(*m);
    }
    for t in 0..TRADERS {
        e.mint_to(t, WALLET);
        l.minted += WALLET as u128;
    }
    for i in 0..LPS {
        e.mint_to(LP0 + i, WALLET);
        l.minted += WALLET as u128;
    }
    e.advance(1);
    if e.lp_deposit(LP0, setup.lp_seed).is_ok() {
        l.lp_deposits += setup.lp_seed as u128;
    }
    e.take_events();
}

/// Inputs that hit the two known execute_order panics (see tests/regressions.rs): an increase
/// whose collateral is below its fee (`pos.collateral + order.collateral - fee` underflows,
/// lib.rs:554), and a second fill on a dust position where both `(size << 64) / price` terms are 0
/// (division by zero, lib.rs:575). Skipped by default so sequences keep exploring; set
/// `RINGSIDE_FUZZ_KNOWN_PANICS=1` to include them.
pub fn known_panic(collateral: u64, size: u64, held_size: u64, px: u128) -> bool {
    if std::env::var("RINGSIDE_FUZZ_KNOWN_PANICS").map_or(false, |v| v == "1") {
        return false;
    }
    let max_fee = ((size as u128) * 105 / 10_000) as u64; // tier fee <= 30 bps + vol surcharge <= 75 bps
    let dust = |s: u64| s > 0 && ((s as u128) << 64) / px.max(1) == 0;
    collateral <= max_fee || (held_size > 0 && (dust(size) || dust(held_size)))
}

/// The keeper fills after the delay; if the fill reverts, the order sits until it expires and the
/// keeper's next execute refunds it (what the real keeper loop does).
fn fill_or_expire<E: PerpsEngine>(e: &mut E, trader: Actor, market: MarketId, side: u8) {
    e.advance(ringside_perps::FILL_DELAY_SLOTS);
    if e.execute_order(KEEPER, trader, market, side).is_err() {
        e.advance(ringside_perps::ORDER_EXPIRY_SLOTS);
        let _ = e.execute_order(KEEPER, trader, market, side);
    }
}

/// The open position with the highest profit ratio (PnL net of funding per collateral).
fn best_adl_target<E: PerpsEngine>(e: &E, market: MarketId) -> Option<(Actor, u8)> {
    let snap = e.snapshot();
    let mk = &snap.markets[market];
    snap.positions
        .iter()
        .filter(|p| p.market == market && p.size_usd > 0)
        .map(|p| {
            let eq = crate::exact::pnl(p.side, p.size_usd, p.entry_q64, mk.mark_q64)
                .sub(&crate::exact::funding_owed(p.side, p.size_usd, mk.funding_index, p.funding_snapshot));
            (eq.to_f64() / p.collateral.max(1) as f64, p.trader, p.side)
        })
        .max_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal))
        .map(|(_, t, s)| (t, s))
}

/// Applies one op. Returns (LP USDC in, LP USDC out).
pub fn apply<E: PerpsEngine>(e: &mut E, op: &Op) -> (u64, u64) {
    let wide = |side: u8, increase: bool| if (side == SIDE_LONG) == increase { u128::MAX } else { 1 };
    match *op {
        Op::Advance(s) => e.advance(s),
        Op::Ramp { market, bps: b, windows } => {
            for _ in 0..windows {
                let mark = e.snapshot().markets[market].mark_q64.max(1);
                let twap = bps(mark, b).min(1u128 << 100);
                e.set_price(market, twap, twap);
                e.advance(ringside_perps::TWAP_WINDOW_SLOTS);
                let _ = e.crank(market);
            }
        }
        Op::Price { market, twap_bps, spot_bps } => {
            let snap = e.snapshot();
            let mv = &snap.markets[market];
            // Recover the feed TWAP from the engine's spot/mark is not possible generically; move
            // relative to the current mark (the mark is what the band anchors on).
            let twap = bps(mv.mark_q64.max(1), twap_bps).min(1u128 << 100);
            let spot = bps(twap, spot_bps).min(1u128 << 100);
            e.set_price(market, twap, spot);
        }
        Op::LpDeposit { lp, amount } => {
            if let Ok(_) = e.lp_deposit(LP0 + lp, amount) {
                return (amount, 0);
            }
        }
        Op::LpRequest { lp, pct } => {
            let sh = e.snapshot().lp_shares.get(&(LP0 + lp)).copied().unwrap_or(0);
            let _ = e.lp_request_withdrawal(LP0 + lp, ((sh as u128 * pct as u128) / 100) as u64);
        }
        Op::LpWithdraw { lp } => {
            if let Ok(a) = e.lp_withdraw(LP0 + lp) {
                return (0, a);
            }
        }
        Op::Open { trader, market, side, collateral, lev_x10, fill } => {
            let size = ((collateral as u128 * lev_x10 as u128) / 10).min(u64::MAX as u128) as u64;
            let snap = e.snapshot();
            let held = snap.positions.iter().find(|p| p.trader == trader && p.market == market && p.side == side).map_or(0, |p| p.size_usd);
            // Worst case fill price: the higher of mark and spot (x1.2 margin for the band move).
            let px = snap.markets[market].mark_q64.max(snap.markets[market].spot_q64).saturating_mul(12) / 10;
            if known_panic(collateral, size.max(1), held, px) {
                return (0, 0);
            }
            let o = OrderReq { trader, market, side, kind: 0, collateral, size_usd: size.max(1), acceptable_price_q64: wide(side, true) };
            if e.request_order(o).is_ok() && fill {
                fill_or_expire(e, trader, market, side);
            }
        }
        Op::Close { trader, market, side, fill } => {
            let o = OrderReq { trader, market, side, kind: 1, collateral: 0, size_usd: 0, acceptable_price_q64: wide(side, false) };
            if e.request_order(o).is_ok() && fill {
                fill_or_expire(e, trader, market, side);
            }
        }
        Op::Execute { trader, market, side } => {
            let _ = e.execute_order(KEEPER, trader, market, side);
        }
        Op::Cancel { trader, market, side } => {
            let _ = e.cancel_order(trader, market, side);
        }
        Op::Crank { market } => {
            let _ = e.crank(market);
        }
        Op::Liquidate { trader, market, side } => {
            let _ = e.liquidate(KEEPER, trader, market, side);
        }
        Op::LiquidatePartial { trader, market, side } => {
            let _ = e.liquidate_partial(KEEPER, trader, market, side);
        }
        Op::Adl { trader, market, side } => {
            // Half the time the keeper targets the top-ranked profitable position (what the real
            // keeper does), otherwise the op's own (possibly wrong) target.
            let (mut t, mut sd) = (trader, side);
            if trader % 2 == 0 {
                if let Some((bt, bs)) = best_adl_target(e, market) {
                    (t, sd) = (bt, bs);
                }
            }
            let _ = e.auto_deleverage(KEEPER, t, market, sd);
        }
        Op::Reveal { trader, market, side } => {
            let _ = e.reveal(trader, market, side);
        }
        Op::LiqSweep { market } => {
            let snap = e.snapshot();
            for p in snap.positions.iter().filter(|p| p.market == market && p.size_usd > 0) {
                let _ = e.liquidate(KEEPER, p.trader, market, p.side);
            }
        }
        Op::AdlSweep { market, max } => {
            for _ in 0..max {
                if !e.snapshot().markets[market].adl_mode {
                    break;
                }
                let Some((t, sd)) = best_adl_target(e, market) else { break };
                if e.auto_deleverage(KEEPER, t, market, sd).is_err() {
                    break;
                }
            }
        }
        Op::FundingAccrue { market, hours } => {
            for _ in 0..hours {
                e.advance(9_000);
                let _ = e.crank(market);
            }
        }
    }
    (0, 0)
}

/// Runs a scenario on a fresh engine, checking every invariant after every op.
pub fn run<E: PerpsEngine>(mut e: E, setup: &Setup, ops: &[Op], opts: &RunOpts) -> Result<Ledger, String> {
    let mut l = Ledger::default();
    init(&mut e, setup, &mut l);
    invariants::check_state(&e.snapshot(), &l).map_err(|m| format!("after init: {m}"))?;
    for (i, op) in ops.iter().enumerate() {
        let before = e.snapshot();
        let (lp_in, lp_out) = apply(&mut e, op);
        l.lp_deposits += lp_in as u128;
        l.lp_withdrawals += lp_out as u128;
        let events = e.take_events();
        let after = e.snapshot();
        l.ops_total += 1;
        if let Err(m) = invariants::check_step(&before, &after, &events, lp_in, lp_out, &mut l) {
            match (opts.tolerate_known, classify_known(&m, &before, &events)) {
                (true, Some(tag)) => {
                    *l.known.entry(tag).or_default() += 1;
                    // Once insolvent the cash check would fire on every later op; keep all others.
                    l.skip_inv1 = true;
                }
                _ => return Err(format!("op #{i} {op:?}: {m}")),
            }
        }
        let short = invariants::mtm_shortfall(&after);
        if short > 0 {
            l.insolvent_mtm_states += 1;
            if opts.strict_mtm {
                return Err(format!("op #{i} {op:?}: INV-1s mark-to-market shortfall {short}"));
            }
        }
    }
    Ok(l)
}
