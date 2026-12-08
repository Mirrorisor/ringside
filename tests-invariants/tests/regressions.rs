//! Minimal deterministic repros of every invariant break the fuzzers found on main @ 9712bd8.
//! Each is `#[ignore]`d while it still fails, so CI stays green; run them with
//! `cargo test --release --test regressions -- --ignored`. Remove the `#[ignore]` once fixed.

use ringside_invariants::engine::*;
use ringside_invariants::invariants;
use ringside_invariants::plaintext::{new_position, PlaintextEngine};
use ringside_invariants::strategies::*;
use ringside_perps as rp;

fn one_market(tier: u8, price_q64: u128, lp: u64) -> (PlaintextEngine, invariants::Ledger) {
    let mut e = PlaintextEngine::new();
    let setup = Setup { markets: vec![MarketCfg { tier, price_q64, sol_reserve: 10u64.pow(15) }], lp_seed: lp };
    let mut l = Default::default();
    init(&mut e, &setup, &mut l);
    (e, l)
}

/// F1 (INV-1, vault solvency) — a winning close is paid out of other traders' escrowed collateral.
///
/// Fault: no on-chain bound ties traders' *unrealised* profit to LP capital after the open:
/// `check_budget` (lib.rs:1418) only looks at realised `trader_net_pnl`, so ADL / reduce-only never
/// trigger on a running winner; `withdraw_liquidity` (lib.rs:352-371) only requires
/// `net_oi_total <= 50%` of the remaining LP assets, far looser than the per-market caps that
/// applied at open (account <= 20% and skew <= 25% of 5% of LP); and `pay_from_vault`
/// (lib.rs:1736) pays from the single vault token account, which also holds trader collateral,
/// pending-order escrow and `reserved` fees/insurance.
/// Repro (fuzzer-shrunk, 9 ops + 2): Tier 1 market at 2^48, LP $2,987.85, LP2 deposits $490,134.23
/// and requests 93%, 24h+ later trader 0 opens a $2,339.38 2x long, the price trends up ~17x over
/// ~33 TWAP windows (each window within the 15% band), LP2 completes its withdrawal mid-trend,
/// trader 1 escrows a $5,000 order, trader 0 closes.
/// Expected: vault_usdc >= trader_collateral + reserved. Observed: vault_usdc 5,000.777091 <
/// trader_collateral 5,000.000000 + reserved 1.403630 — short 0.626539 USDC: trader 0's payout used
/// trader 1's escrow and the reserved fees/insurance. The shortfall grows with the gain until the
/// payout exceeds the whole token account, at which point the winner's close reverts (unpayable)
/// instead: either way the last party out is not paid in full.
#[test]
#[ignore = "F1: fails on main — unrealised profit is not bounded by LP capital (see README)"]
fn f1_winner_paid_from_other_traders_collateral() {
    let setup = Setup { markets: vec![MarketCfg { tier: 1, price_q64: 281_474_976_710_656, sol_reserve: 10_000_000_000_000 }], lp_seed: 2_987_845_634 };
    let ops = vec![
        Op::LpDeposit { lp: 2, amount: 490_134_227_412 },
        Op::LpRequest { lp: 2, pct: 93 },
        Op::Advance(250_000),
        Op::Open { trader: 0, market: 0, side: 0, collateral: 1_169_691_754, lev_x10: 20, fill: true },
        Op::Ramp { market: 0, bps: 714, windows: 11 },
        Op::LpWithdraw { lp: 2 },
        Op::Ramp { market: 0, bps: 1_088, windows: 7 },
        Op::Ramp { market: 0, bps: 937, windows: 8 },
        Op::Ramp { market: 0, bps: 1_039, windows: 7 },
        // Another trader's collateral sitting in escrow, then the winner exits.
        Op::Open { trader: 1, market: 0, side: 1, collateral: 5_000_000_000, lev_x10: 10, fill: false },
        Op::Close { trader: 0, market: 0, side: 0, fill: true },
    ];
    let r = run(PlaintextEngine::new(), &setup, &ops, &RunOpts::default());
    assert!(r.is_ok(), "{}", r.unwrap_err());
}

/// The campaign classifier recognises the F1 repro as the known F1 (so it doesn't mask new breaks
/// as "known" or report F1 as new). Not ignored: this passes on main.
#[test]
fn f1_repro_is_classified_as_known_f1() {
    let setup = Setup { markets: vec![MarketCfg { tier: 1, price_q64: 281_474_976_710_656, sol_reserve: 10_000_000_000_000 }], lp_seed: 2_987_845_634 };
    let ops = vec![
        Op::LpDeposit { lp: 2, amount: 490_134_227_412 },
        Op::LpRequest { lp: 2, pct: 93 },
        Op::Advance(250_000),
        Op::Open { trader: 0, market: 0, side: 0, collateral: 1_169_691_754, lev_x10: 20, fill: true },
        Op::Ramp { market: 0, bps: 714, windows: 11 },
        Op::LpWithdraw { lp: 2 },
        Op::Ramp { market: 0, bps: 1_088, windows: 7 },
        Op::Ramp { market: 0, bps: 937, windows: 8 },
        Op::Ramp { market: 0, bps: 1_039, windows: 7 },
        Op::Open { trader: 1, market: 0, side: 1, collateral: 5_000_000_000, lev_x10: 10, fill: false },
        Op::Close { trader: 0, market: 0, side: 0, fill: true },
    ];
    let l = run(PlaintextEngine::new(), &setup, &ops, &RunOpts { tolerate_known: true, ..Default::default() }).expect("only the known F1 break");
    assert_eq!(l.known.get("F1"), Some(&1));
}

/// F1, the fuzzer's shrunk form as found: the mark-to-market check (INV-1s: every position could
/// close at the mark out of vault cash) fails first, before anyone closes.
#[test]
#[ignore = "F1: mark-to-market shortfall under the same fuzzer scenario (see README)"]
fn f1_mtm_shortfall_minimal() {
    let setup = Setup { markets: vec![MarketCfg { tier: 1, price_q64: 281_474_976_710_656, sol_reserve: 10_000_000_000_000 }], lp_seed: 2_987_845_634 };
    let ops = vec![
        Op::LpDeposit { lp: 2, amount: 490_134_227_412 },
        Op::LpRequest { lp: 2, pct: 93 },
        Op::Advance(250_000),
        Op::Open { trader: 0, market: 0, side: 0, collateral: 1_169_691_754, lev_x10: 20, fill: true },
        Op::Ramp { market: 0, bps: 714, windows: 11 },
        Op::LpWithdraw { lp: 2 },
        Op::Ramp { market: 0, bps: 1_088, windows: 7 },
        Op::Ramp { market: 0, bps: 937, windows: 8 },
        Op::Ramp { market: 0, bps: 1_039, windows: 7 },
    ];
    let r = run(PlaintextEngine::new(), &setup, &ops, &RunOpts { strict_mtm: true, ..Default::default() });
    assert!(r.is_ok(), "{}", r.unwrap_err());
}

/// F2 (INV-4, no panic) — execute_order panics when an increase's collateral is below its fee.
/// Fault: `let new_collateral = pos.collateral + order.collateral - fee;` (lib.rs:554, execute_order)
/// is unchecked u64 arithmetic; with `overflow-checks = true` the program aborts instead of
/// refunding or returning `Leverage`. `request_order` accepts any collateral > 0, so anyone can
/// queue an order that makes the keeper's execute (and any batch it is in) fail until it expires
/// (150 slots), then the expiry path refunds it. Liveness/grief only; no funds at risk.
/// Repro: Tier 0, fresh position, collateral 1 (1 micro-USDC), size 667 (fee = 667 x 30 bps = 2).
/// Expected: a clean refund or `Leverage` error. Observed: "attempt to subtract with overflow".
#[test]
#[ignore = "F2: fails on main — execute_order underflows when collateral < fee"]
fn f2_increase_with_collateral_below_fee_panics() {
    let (mut e, _) = one_market(0, 1u128 << 49, 1_000_000_000_000);
    e.request_order(OrderReq { trader: 0, market: 0, side: SIDE_LONG, kind: 0, collateral: 1, size_usd: 667, acceptable_price_q64: u128::MAX }).unwrap();
    e.advance(rp::FILL_DELAY_SLOTS);
    let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| e.execute_order(KEEPER, 0, 0, SIDE_LONG)));
    assert!(r.is_ok(), "execute_order panicked instead of refunding/rejecting");
}

/// F3 (INV-4, no panic) — a second fill on a dust position divides by zero.
/// Fault: entry averaging `units = (size << 64) / entry + (order.size << 64) / px;
/// entry = (new_size << 64) / units` (lib.rs:574-575) — both terms floor to 0 when
/// size x 2^64 < price (price above `size` lamports per token base unit), so `units == 0`.
/// Repro: Tier 2 at price 2^65 (2 lamports per base unit), increase size 1 (collateral 1), then a
/// second increase of size 1. Expected: fill or clean error. Observed: "attempt to divide by zero".
/// Grief only (keeper execute aborts until expiry).
#[test]
#[ignore = "F3: fails on main — entry averaging divides by zero on dust sizes"]
fn f3_second_fill_on_dust_position_divides_by_zero() {
    let (mut e, _) = one_market(2, 1u128 << 65, 1_000_000_000_000);
    for _ in 0..2 {
        e.request_order(OrderReq { trader: 0, market: 0, side: SIDE_LONG, kind: 0, collateral: 1, size_usd: 1, acceptable_price_q64: u128::MAX }).unwrap();
        e.advance(rp::FILL_DELAY_SLOTS);
        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| e.execute_order(KEEPER, 0, 0, SIDE_LONG)));
        assert!(r.is_ok(), "execute_order panicked");
    }
}

/// F4 (INV-4 round trip / INV-2 dust direction) — merging fills rounds a short's entry UP.
/// Fault: entry averaging floors `units` (lib.rs:574), which raises the merged entry; a higher
/// entry favours shorts. Gain per merge is about price_q64 / 2^64 micro-USDC (the token price in
/// lamports per base unit), so at real prices it is < 64 micro-USDC per increase and far below the
/// transaction fee — informational, but it breaks the zero-tolerance "round trips never mint".
/// Repro: Tier 2, price 2^65, short, two increases of size 15 / collateral 2 (fee rounds to 0),
/// close at the same price. Expected: wallet <= start. Observed: +1 micro-USDC.
#[test]
#[ignore = "F4: fails on main — dust: merged short entry rounds in the trader's favour"]
fn f4_dust_short_round_trip_mints() {
    let (mut e, _) = one_market(2, 1u128 << 65, 1_000_000_000_000);
    let w0 = e.snapshot().wallets[&0];
    for _ in 0..2 {
        e.request_order(OrderReq { trader: 0, market: 0, side: SIDE_SHORT, kind: 0, collateral: 2, size_usd: 15, acceptable_price_q64: 1 }).unwrap();
        e.advance(rp::FILL_DELAY_SLOTS);
        e.execute_order(KEEPER, 0, 0, SIDE_SHORT).unwrap();
    }
    e.request_order(OrderReq { trader: 0, market: 0, side: SIDE_SHORT, kind: 1, collateral: 0, size_usd: 0, acceptable_price_q64: u128::MAX }).unwrap();
    e.advance(rp::FILL_DELAY_SLOTS);
    e.execute_order(KEEPER, 0, 0, SIDE_SHORT).unwrap();
    let w1 = e.snapshot().wallets[&0];
    assert!(w1 <= w0, "flat round trip minted {} micro-USDC", w1 - w0);
}

/// F5 (INV-2 dust direction) — `pnl()` and `funding_owed()` truncate toward zero, so a LOSING
/// trader loses up to 1 micro-USDC less per term than the exact value (the protocol absorbs it).
/// Bounded at < 2 micro-USDC per settlement by `invariants::check_settlement`; this pins the
/// direction. Repro: long size 1 at entry 3 x 2^64 closed at mark 2 x 2^64: exact -1/3, booked 0.
#[test]
#[ignore = "F5: informational — loss-side truncation favours the trader by < 1 unit per term"]
fn f5_loss_side_truncation_favours_trader() {
    let mut p = new_position(0, 0, SIDE_LONG);
    p.size_usd = 1;
    p.entry_price_q64 = 3u128 << 64;
    let booked = rp::pnl(&p, 2u128 << 64);
    assert!(booked <= -1, "booked {booked}, exact -0.333: protocol-favoured rounding would book -1");
}
