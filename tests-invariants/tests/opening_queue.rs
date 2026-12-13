//! Opening queue properties for `ringside_perps` (PR 13), on the program's own fill functions
//! (`opening_side_cap`, `opening_fill_bps`, `opening_fill`).
//!
//! For random queues (up to 60 orders per side, sizes up to u64-scale) under random caps:
//! - a side never fills past its opening cap, whatever the queue;
//! - a side whose queue fits its cap fills every order in full;
//! - every order on a side fills the same share (to one unit of rounding), so the order the
//!   keeper takes them in changes nothing;
//! - the collateral used is in the same proportion as the size and never more than escrowed,
//!   so a fill's leverage is never above the order's.

use proptest::prelude::*;
use ringside_perps::{opening_fill, opening_fill_bps, opening_side_cap, BPS, MAX_ACCOUNT_SHARE_BPS};

fn queue() -> impl Strategy<Value = Vec<(u64, u64)>> {
    prop::collection::vec((1u64..=1u64 << 50, 1u64..=4u64), 0..60).prop_map(|v| v.into_iter().map(|(size, lev)| (size, size / lev + 1)).collect())
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(2_000))]

    #[test]
    fn queued_fills_stay_under_the_side_cap_and_are_pro_rata(q in queue(), cap in 0u64..=1u64 << 52, skew in 0u16..=10_000) {
        let side_cap = opening_side_cap(cap, skew);
        prop_assert!((side_cap as u128) * BPS <= (cap as u128) * MAX_ACCOUNT_SHARE_BPS.min(skew as u128));
        let queued = q.iter().fold(0u64, |a, (s, _)| a.saturating_add(*s));
        let bps = opening_fill_bps(side_cap, queued);
        let mut filled: u128 = 0;
        for &(size, col) in &q {
            let (f, c) = opening_fill(size, col, bps, u64::MAX);
            prop_assert!(f <= size && c <= col);
            // Same share for everyone, to rounding.
            prop_assert_eq!(f as u128, (size as u128) * bps as u128 / BPS);
            // Collateral in proportion, rounded down: leverage never rises.
            prop_assert!((c as u128) * (size as u128) <= (col as u128) * (f as u128));
            prop_assert!((col as u128) * (f as u128) < (c as u128 + 1) * (size as u128));
            filled += f as u128;
        }
        prop_assert!(filled <= side_cap as u128, "{} > {}", filled, side_cap);
        if queued <= side_cap {
            prop_assert_eq!(bps as u128, BPS);
            prop_assert_eq!(filled, queued as u128);
        }
    }

    #[test]
    fn an_accounts_room_only_ever_cuts_a_fill(size in 1u64..=1u64 << 50, col in 1u64..=1u64 << 50, bps in 0u16..=10_000, room in 0u64..=1u64 << 51) {
        let (free, _) = opening_fill(size, col, bps, u64::MAX);
        let (f, c) = opening_fill(size, col, bps, room);
        prop_assert_eq!(f, free.min(room));
        prop_assert!((c as u128) * (size as u128) <= (col as u128) * (f as u128));
    }
}
