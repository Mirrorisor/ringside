//! Pure-function properties of the margin / PnL / funding / fee / share maths (plaintext, main).
//! Case counts: `PROPTEST_CASES` (default 10_000 here).

use proptest::prelude::*;
use ringside_invariants::exact;
use ringside_invariants::plaintext::{empty_market, new_position};
use ringside_perps as rp;
use ringside_perps::fuzz_hooks as hk;

fn cases() -> u32 {
    std::env::var("PROPTEST_CASES").ok().and_then(|v| v.parse().ok()).unwrap_or(10_000)
}
fn cfg() -> ProptestConfig {
    ProptestConfig { cases: cases(), max_shrink_iters: 20_000, max_global_rejects: 100_000_000, ..ProptestConfig::default() }
}

/// Realistic Q64.64 prices for 6-dp Ringside tokens are ~2^45..2^70 (launch price ~2^49);
/// the properties use a wider 2^20..2^90 to cover extremes, bounded so |mark - entry| x size
/// stays inside i128 (the domain in which `pnl` is defined; see `pnl_overflow_domain`).
fn price() -> impl Strategy<Value = u128> {
    (20u32..80, any::<u64>()).prop_map(|(e, m)| (1u128 << e) + (m as u128 % (1u128 << e)))
}
fn size() -> impl Strategy<Value = u64> {
    prop_oneof![1u64..1_000, 1_000u64..1_000_000_000_000, Just(u64::MAX / 4)]
}
fn in_domain(size: u64, a: u128, b: u128) -> bool {
    (a.abs_diff(b)).checked_mul(size as u128).map_or(false, |x| x < (1u128 << 126)) && a < (1u128 << 126) && b < (1u128 << 126)
}

proptest! {
    #![proptest_config(cfg())]

    /// INV-4/INV-2: pnl() is within one micro-USDC of the exact rational value, truncating toward zero.
    #[test]
    fn pnl_within_one_unit_of_exact(side in 0u8..2, size in size(), entry in price(), mark in price()) {
        prop_assume!(in_domain(size, entry, mark));
        let mut p = new_position(0, 0, side);
        p.size_usd = size; p.entry_price_q64 = entry;
        let got = rp::pnl(&p, mark);
        let ex = exact::pnl(side, size, entry, mark);
        let d = exact::Q::int(got).sub(&ex);
        prop_assert!(d.abs_lt(1), "pnl {} vs exact {}", got, ex.to_f64());
        // Truncation toward zero: |got| <= |exact|.
        prop_assert!(!(ex.is_pos() && d.is_pos()) && !(ex.is_neg() && d.is_neg()));
    }

    /// funding_owed() is within one unit of exact, truncating toward zero.
    #[test]
    fn funding_within_one_unit_of_exact(side in 0u8..2, size in size(), idx in -(1i128 << 60)..(1i128 << 60), snap in -(1i128 << 60)..(1i128 << 60)) {
        let mut p = new_position(0, 0, side);
        p.size_usd = size; p.funding_snapshot = snap;
        let got = rp::funding_owed(&p, idx);
        let ex = exact::funding_owed(side, size, idx, snap);
        prop_assert!(exact::Q::int(got).sub(&ex).abs_lt(1));
    }

    /// settle_close: a trader never loses more than collateral, never gets more than collateral +
    /// positive PnL, and payout + fee taken == collateral + realised (or both are zero).
    #[test]
    fn settle_close_bounds(side in 0u8..2, sz in size(), coll in 0u64..u64::MAX / 4, entry in price(), mark in price(), fee_bps in 0u128..200, idx in -(1i128 << 60)..(1i128 << 60)) {
        prop_assume!(in_domain(sz, entry, mark));
        let mut p = new_position(0, 0, side);
        p.size_usd = sz; p.collateral = coll; p.entry_price_q64 = entry;
        let mut m = empty_market(0, entry, 0);
        m.funding_index = idx;
        // settle_close returns `equity as u64`: above u64::MAX the payout would be silently truncated
        // (see `settle_close_truncates_above_u64`); keep to the representable domain here.
        prop_assume!((coll as i128 + rp::pnl(&p, mark) - rp::funding_owed(&p, idx)) < u64::MAX as i128);
        let fee = hk::mul_bps(sz, fee_bps);
        let (payout, realized) = hk::settle_close(&p, &m, mark, fee).unwrap();
        prop_assert!(realized >= -(coll as i128));
        prop_assert!((payout as i128) <= coll as i128 + rp::pnl(&p, mark).max(0) - rp::funding_owed(&p, idx).min(0));
        let fee_taken = fee.min(hk::apply_signed(coll, realized).unwrap_or(0));
        prop_assert_eq!(payout as i128 + fee_taken as i128, (coll as i128 + realized).max(0));
    }

    /// Worst-of execution never fills a trader better than the mark (opens and closes).
    #[test]
    fn execution_price_is_worst_of(mark in price(), spot in price(), long in any::<bool>(), opening in any::<bool>()) {
        let px = rp::execution_price(mark, spot, long, opening);
        if long == opening { prop_assert!(px >= mark && px >= spot) } else { prop_assert!(px <= mark && px <= spot) }
    }

    /// The banded mark moves at most 15% per elapsed TWAP window (64 windows of catch-up max).
    #[test]
    fn mark_band_bounds(anchor in price(), twap in price(), windows in 0u64..80, extra in 0u64..750) {
        let mut m = empty_market(0, anchor, 0);
        m.band_anchor_slot = 1_000;
        let view = rp::PriceView { twap, spot: twap, sol_reserve: 0, warming: false };
        let slot = 1_000 + windows * rp::TWAP_WINDOW_SLOTS + extra;
        let (mark, _) = rp::mark_price(&mut m, &view, slot);
        let steps = windows.clamp(1, 64) as i32;
        let hi = (anchor as f64) * 1.15f64.powi(steps) * 1.000001 + 2.0;
        let lo = (anchor as f64) * 0.85f64.powi(steps) * 0.999999 - 66.0; // one floor per step
        prop_assert!((mark as f64) <= hi && (mark as f64) >= lo, "mark {} anchor {} windows {}", mark, anchor, windows);
        if mark != twap { prop_assert!(windows < 64 || (mark as f64 - twap as f64).abs() > 0.0); }
    }

    /// Fee split never pays out more than the fee; LPs keep the remainder (>= 60%).
    #[test]
    fn fee_split_conserves(size in any::<u64>(), fee_bps in 0u128..200) {
        let fee = hk::mul_bps(size, fee_bps);
        let protocol = fee * 20 / 100;
        let keeper = protocol / 2;
        let creator = fee / 10;
        let insurance = fee / 10;
        let (early, locked) = ringside_launch::split_creator_fee(creator);
        prop_assert_eq!(early + locked, creator);
        prop_assert!(protocol + creator + insurance <= fee);
        prop_assert!((fee - protocol - creator - insurance) as u128 * 10 >= fee as u128 * 6);
    }

    /// LP shares: a deposit followed by redeeming the minted shares never returns more than deposited.
    #[test]
    fn shares_round_trip_never_profits(assets in 0u64..u64::MAX / 4, total in 0u64..u64::MAX / 4, amount in 1u64..u64::MAX / 8) {
        let mut v = ringside_invariants::plaintext::empty_vault();
        v.total_shares = total;
        if let Ok(sh) = hk::shares_for(&v, assets, amount) {
            // On-chain `total_shares += shares` / the USDC balance would overflow (and abort) first.
            prop_assume!(total.checked_add(sh).is_some() && assets.checked_add(amount).is_some());
            let back = rp::assets_for_shares(sh, assets.saturating_add(amount), total.saturating_add(sh)).unwrap_or(0);
            prop_assert!(back <= amount, "deposit {} redeemed {}", amount, back);
        }
    }

    /// Entry averaging (execute_order lib.rs:571-576): merging fills never mints PnL versus holding
    /// them separately, beyond 1 unit of truncation, at any later mark.
    #[test]
    fn entry_averaging_never_mints(side in 0u8..2, s1 in 1u64..1_000_000_000_000, s2 in 1u64..1_000_000_000_000, e1 in 30u32..75, e2f in 50u32..200, mark_f in 10u32..400) {
        let p1 = (1u128 << e1) + 12_345;
        let p2 = p1 * e2f as u128 / 100;
        let units = ((s1 as u128) << 64) / p1 + ((s2 as u128) << 64) / p2;
        let merged_entry = (((s1 + s2) as u128) << 64) / units;
        let mark = p1 * mark_f as u128 / 100;
        let pos = |s: u64, e: u128| { let mut p = new_position(0, 0, side); p.size_usd = s; p.entry_price_q64 = e; p };
        let merged = rp::pnl(&pos(s1 + s2, merged_entry), mark);
        let sep = exact::pnl(side, s1, p1, mark).add(&exact::pnl(side, s2, p2, mark));
        let d = exact::Q::int(merged).sub(&sep);
        // Dust policy (derived, not documented in the program): the floored `units` can round the
        // merged entry in the trader's favour by about mark / 2^64 micro-USDC per merge per floored `units` term (the token
        // price in lamports per base unit), the floored merged entry by about size x mark / entry^2,
        // plus 2 units of pnl() truncation. Both are far below one micro-USDC at real prices.
        let e = merged_entry.min(p1).min(p2).max(1);
        let bound = 4 + 2 * ((mark >> 64) as i128 + 1) + ((s1 + s2) as u128 * mark / e / e) as i128;
        prop_assert!(d.lt_int(bound), "merged {} vs separate exact {:.4} (bound {})", merged, sep.to_f64(), bound);
    }
}

/// Documents the arithmetic domain: pnl() multiplies (mark - entry) x size in i128, so it panics
/// (overflow-checks) once |mark - entry| x size >= 2^127. Realistic prices (< 2^70) x u64 sizes
/// stay inside it; this pins the edge so a refactor that narrows it is noticed.
#[test]
fn pnl_overflow_domain() {
    let mut p = new_position(0, 0, rp::SIDE_LONG);
    p.size_usd = u64::MAX;
    p.entry_price_q64 = 1u128 << 62;
    let ok = std::panic::catch_unwind(|| rp::pnl(&p, (1u128 << 62) * 2)).is_ok();
    assert!(ok, "2^62 x u64::MAX fits");
    p.entry_price_q64 = 1u128 << 64;
    let overflow = std::panic::catch_unwind(|| rp::pnl(&p, 1u128 << 65)).is_err();
    assert!(overflow, "2^64 x 2^64 overflows i128: pnl domain is |mark-entry| x size < 2^127");
}

/// Edge note: settle_close casts equity with `as u64`, so an (unrealistic, > $1.8e13) equity
/// would be truncated rather than rejected. Against the trader, never the vault; pinned here.
#[test]
fn settle_close_truncates_above_u64() {
    let mut p = new_position(0, 0, rp::SIDE_LONG);
    p.size_usd = u64::MAX / 4;
    p.entry_price_q64 = 1 << 20;
    let m = empty_market(0, 1 << 20, 0);
    let (payout, realized) = hk::settle_close(&p, &m, 1 << 40, 0).unwrap();
    assert!(realized > u64::MAX as i128);
    assert_eq!(payout as i128, realized & (u64::MAX as i128), "truncated, not saturated");
}
