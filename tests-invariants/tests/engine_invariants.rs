//! Stateful sequence fuzzing of the instruction handlers through the `PerpsEngine` trait.
//! Every test is generic: add an engine to `engines!` below to run the same suite against it.
//! Case counts: `PROPTEST_CASES` (default 2_000 sequences of up to `MAX_OPS` ops).

use proptest::prelude::*;
use ringside_invariants::engine::*;
use ringside_invariants::exact;
use ringside_invariants::plaintext::PlaintextEngine;
use ringside_invariants::strategies::*;

const MAX_OPS: usize = 120;

fn cases(default: u32) -> u32 {
    std::env::var("PROPTEST_CASES").ok().and_then(|v| v.parse().ok()).unwrap_or(default)
}
fn cfg(default: u32) -> ProptestConfig {
    ProptestConfig { cases: cases(default), max_shrink_iters: 50_000, max_global_rejects: 1_000_000, ..ProptestConfig::default() }
}

/// INV-1 (cash), INV-2, INV-3, INV-4, INV-5 after every op of random sequences.
pub fn sequences_hold_invariants<E: PerpsEngine>(make: fn() -> E, setup: &Setup, ops: &[Op]) -> Result<(), TestCaseError> {
    run(make(), setup, ops, &RunOpts::default()).map(|_| ()).map_err(TestCaseError::fail)
}

/// The same invariants over the campaign profiles (LP churn, funding, liquidation cascades, all),
/// with known F1 hits counted rather than failing so a new break stands out.
pub fn profile_sequences_hold_invariants<E: PerpsEngine>(make: fn() -> E, setup: &Setup, ops: &[Op]) -> Result<(), TestCaseError> {
    run(make(), setup, ops, &RunOpts { tolerate_known: true, ..Default::default() }).map(|_| ()).map_err(TestCaseError::fail)
}

/// INV-1s: after every op, every position could be closed at the mark out of vault cash.
pub fn sequences_stay_mtm_solvent<E: PerpsEngine>(make: fn() -> E, setup: &Setup, ops: &[Op]) -> Result<(), TestCaseError> {
    run(make(), setup, ops, &RunOpts { strict_mtm: true, ..Default::default() }).map(|_| ()).map_err(TestCaseError::fail)
}

/// INV-4: opening then closing at an unchanged price (no time for funding) never returns more than
/// was posted, for any tier, size, leverage and price.
pub fn round_trip_never_mints<E: PerpsEngine>(make: fn() -> E, tier: u8, p_exp: u32, side: u8, collateral: u64, lev_x10: u32, legs: u8) -> Result<(), TestCaseError> {
    let mut e = make();
    let setup = Setup { markets: vec![MarketCfg { tier, price_q64: 1u128 << p_exp, sol_reserve: 10u64.pow(15) }], lp_seed: 1_000_000_000_000 };
    let mut l = Default::default();
    init(&mut e, &setup, &mut l);
    let w0 = e.snapshot().wallets[&0];
    for _ in 0..legs {
        apply(&mut e, &Op::Open { trader: 0, market: 0, side, collateral, lev_x10, fill: true });
    }
    apply(&mut e, &Op::Close { trader: 0, market: 0, side, fill: true });
    let w1 = e.snapshot().wallets[&0];
    let pending: u64 = e.snapshot().pending_collateral.values().sum();
    // Zero tolerance would fail on F4 (tests/regressions.rs: merged short entries round up by
    // about price_q64 / 2^64 micro-USDC per floored term, two per merge). Bound it here so anything bigger is caught.
    let dust = (legs as u64 - 1) * 2 * (((1u128 << p_exp) >> 64) as u64 + 1); // two floored terms per merge
    prop_assert!(w1 + pending <= w0 + dust, "trader gained {} on a flat round trip (dust bound {})", (w1 + pending) as i128 - w0 as i128, dust);
    Ok(())
}

/// INV-3: a liquidation succeeds exactly when the position's equity at the mark is below
/// maintenance; and the exact (rational) equity agrees whenever it succeeds.
pub fn liquidation_iff_underwater<E: PerpsEngine>(make: fn() -> E, tier: u8, side: u8, collateral: u64, lev_x10: u32, moves: Vec<i32>, hours: u64) -> Result<(), TestCaseError> {
    let mut e = make();
    let p0 = 1u128 << 49;
    let setup = Setup { markets: vec![MarketCfg { tier, price_q64: p0, sol_reserve: 10u64.pow(15) }], lp_seed: 1_000_000_000_000 };
    let mut l = Default::default();
    init(&mut e, &setup, &mut l);
    apply(&mut e, &Op::Open { trader: 0, market: 0, side, collateral, lev_x10, fill: true });
    // A counter-position so funding has skew both ways sometimes.
    apply(&mut e, &Op::Open { trader: 1, market: 0, side: 1 - side, collateral: collateral / 3 + 1, lev_x10: 10, fill: true });
    for (i, mv) in moves.iter().enumerate() {
        apply(&mut e, &Op::Price { market: 0, twap_bps: *mv, spot_bps: 0 });
        e.advance(if i == 0 { hours * 9_000 } else { 750 });
        let snap = e.snapshot();
        let Some(p) = snap.positions.iter().find(|p| p.trader == 0 && p.size_usd > 0).cloned() else { return Ok(()) };
        // Recompute what liquidate will see: accrue funding and band the mark (crank does both).
        let _ = e.crank(0);
        let snap = e.snapshot();
        let m = &snap.markets[0];
        let eq = exact::equity(p.side, p.size_usd, p.collateral, p.entry_q64, m.mark_q64, m.funding_index, p.funding_snapshot);
        let maint = ringside_perps::fuzz_hooks::mul_bps(p.size_usd, ringside_perps::tier_params(tier).maintenance_bps) as i128;
        let r = e.liquidate(KEEPER, 0, 0, side);
        match r {
            Ok(_) => prop_assert!(eq.lt_int(maint), "liquidated with exact equity {:.3} >= maintenance {}", eq.to_f64(), maint),
            Err(EngineError::Reverted(msg)) => {
                prop_assert!(msg.contains("Healthy"), "unexpected revert {msg}");
                // Engine equity truncates toward the trader, so it may call a position healthy whose
                // exact equity is below maintenance by < 2 units — never more.
                prop_assert!(!eq.lt_int(maint - 2), "refused an underwater position: exact equity {:.3} < maintenance {}", eq.to_f64(), maint);
            }
            Err(EngineError::Unsupported) => unreachable!(),
        }
    }
    Ok(())
}

/// INV-4: execute_order never panics (every outcome is a fill, a refund, or a clean revert), for
/// any collateral and size the request instruction accepts.
pub fn execute_never_panics<E: PerpsEngine + std::panic::UnwindSafe>(make: fn() -> E, tier: u8, side: u8, collateral: u64, size: u64, pre: Option<(u64, u32)>) -> Result<(), TestCaseError> {
    let r = std::panic::catch_unwind(move || {
        let mut e = make();
        let setup = Setup { markets: vec![MarketCfg { tier, price_q64: 1u128 << 49, sol_reserve: 10u64.pow(15) }], lp_seed: 1_000_000_000_000 };
        let mut l = Default::default();
        init(&mut e, &setup, &mut l);
        if let Some((c, lev)) = pre {
            apply(&mut e, &Op::Open { trader: 0, market: 0, side, collateral: c, lev_x10: lev, fill: true });
        }
        let acc = if side == SIDE_LONG { u128::MAX } else { 1 };
        let held = e.snapshot().positions.iter().find(|p| p.trader == 0).map_or(0, |p| p.size_usd);
        if known_panic(collateral, size, held, (1u128 << 49) * 2) {
            return;
        }
        if e.request_order(OrderReq { trader: 0, market: 0, side, kind: 0, collateral, size_usd: size, acceptable_price_q64: acc }).is_ok() {
            e.advance(2);
            let _ = e.execute_order(KEEPER, 0, 0, side);
        }
    });
    prop_assert!(r.is_ok(), "execute_order panicked");
    Ok(())
}

macro_rules! engines {
    ($($modname:ident => $make:expr),* $(,)?) => {$(
        mod $modname {
            use super::*;
            fn make() -> impl PerpsEngine + std::panic::UnwindSafe { $make }
            proptest! {
                #![proptest_config(cfg(2_000))]
                #[test]
                fn sequences_hold_invariants((setup, ops) in scenario_strategy(MAX_OPS)) {
                    super::sequences_hold_invariants(make, &setup, &ops)?;
                }
            }
            proptest! {
                #![proptest_config(cfg(500))]
                #[test]
                fn lp_churn_sequences((setup, ops) in profile_strategy(60, Profile::LpChurn)) {
                    super::profile_sequences_hold_invariants(make, &setup, &ops)?;
                }
                #[test]
                fn funding_sequences((setup, ops) in profile_strategy(40, Profile::Funding)) {
                    super::profile_sequences_hold_invariants(make, &setup, &ops)?;
                }
                #[test]
                fn cascade_sequences((setup, ops) in profile_strategy(30, Profile::Cascade)) {
                    super::profile_sequences_hold_invariants(make, &setup, &ops)?;
                }
                #[test]
                fn everything_sequences((setup, ops) in profile_strategy(60, Profile::Everything)) {
                    super::profile_sequences_hold_invariants(make, &setup, &ops)?;
                }
            }
            proptest! {
                #![proptest_config(cfg(10_000))]
                #[test]
                fn round_trip_never_mints(tier in 0u8..3, p_exp in 30u32..72, side in 0u8..2, collateral in log_u64(1, 10_000_000_000), lev_x10 in 1u32..100, legs in 1u8..4) {
                    super::round_trip_never_mints(make, tier, p_exp, side, collateral, lev_x10, legs)?;
                }
                #[test]
                fn liquidation_iff_underwater(tier in 0u8..3, side in 0u8..2, collateral in log_u64(1_000_000, 10_000_000_000), lev_x10 in 10u32..100, moves in prop::collection::vec(-1_500i32..1_500, 1..12), hours in 0u64..48) {
                    super::liquidation_iff_underwater(make, tier, side, collateral, lev_x10, moves, hours)?;
                }
                #[test]
                fn execute_never_panics(tier in 0u8..3, side in 0u8..2, collateral in log_u64(1, 1_000_000_000_000), size in log_u64(1, 100_000_000_000), pre in prop::option::of((log_u64(1_000_000, 10_000_000_000), 5u32..20))) {
                    super::execute_never_panics(make, tier, side, collateral, size, pre)?;
                }
            }
            proptest! {
                // Mark-to-market solvency is an economic property (it depends on caps vs LP capital),
                // not guaranteed by the code: run on demand (`--ignored`), findings in README.md.
                #![proptest_config(cfg(2_000))]
                #[test]
                #[ignore]
                fn sequences_stay_mtm_solvent((setup, ops) in scenario_strategy(MAX_OPS)) {
                    super::sequences_stay_mtm_solvent(make, &setup, &ops)?;
                }
            }
        }
    )*};
}

engines! {
    plaintext => PlaintextEngine::new(),
    // encrypted => EncryptedEngine::new(),   // see README.md: "Adding the encrypted adapter"
}
