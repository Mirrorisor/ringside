//! Properties of the launch program's bonding-curve quotes (`Curve::quote_buy`, `Curve::quote_sell_gross`): fees add up, rounding
//! always favours the curve, a buy then a sell never profits, the last buy never takes more than the remaining supply, and quotes are
//! monotone. Case counts: `PROPTEST_CASES` (default 10_000 here).

use anchor_lang::{AccountDeserialize, Discriminator, Space};
use proptest::prelude::*;
use ringside_launch as rl;
use rl::{Curve, Global, BPS, CURVE_SUPPLY, INITIAL_VIRTUAL_SOL, INITIAL_VIRTUAL_TOKENS};

fn cases() -> u32 {
    std::env::var("PROPTEST_CASES").ok().and_then(|v| v.parse().ok()).unwrap_or(10_000)
}
fn cfg() -> ProptestConfig {
    ProptestConfig { cases: cases(), max_shrink_iters: 20_000, max_global_rejects: 10_000_000, ..ProptestConfig::default() }
}

fn zeroed<T: AccountDeserialize + Discriminator + Space>() -> T {
    let mut raw = T::DISCRIMINATOR.to_vec();
    raw.extend(vec![0u8; T::INIT_SPACE]);
    T::try_deserialize(&mut &raw[..]).unwrap()
}

fn global(protocol: u16, creator: u16, insurance: u16) -> Global {
    let mut g: Global = zeroed();
    (g.protocol_fee_bps, g.creator_fee_bps, g.insurance_fee_bps) = (protocol, creator, insurance);
    g
}

/// A fresh curve, then the given buys applied as the program applies them (net SOL in, tokens out).
fn curve_after(buys: &[u64], g: &Global) -> Curve {
    let mut c: Curve = zeroed();
    c.virtual_sol = INITIAL_VIRTUAL_SOL;
    c.virtual_tokens = INITIAL_VIRTUAL_TOKENS;
    c.real_tokens = CURVE_SUPPLY;
    for &b in buys {
        if c.real_tokens == 0 {
            break;
        }
        let (out, f) = c.quote_buy(b, g).unwrap();
        apply(&mut c, f.net_in, out);
    }
    c
}
fn apply(c: &mut Curve, net: u64, out: u64) {
    c.virtual_sol += net;
    c.virtual_tokens -= out;
    c.real_sol += net;
    c.real_tokens -= out;
}

fn fees() -> impl Strategy<Value = (u16, u16, u16)> {
    (0u16..300, 0u16..300, 0u16..300)
}
fn sol() -> impl Strategy<Value = u64> {
    prop_oneof![1u64..1_000, 1_000u64..1_000_000_000, 1_000_000_000u64..200_000_000_000]
}

proptest! {
    #![proptest_config(cfg())]

    /// A buy's fees add up to what it charges, it never charges more than offered, never sells more than the curve holds, and
    /// the curve's constant product never falls (rounding favours the curve).
    #[test]
    fn buy_fees_add_up_and_k_never_falls((p, cr, ins) in fees(), prior in prop::collection::vec(sol(), 0..8), sol_in in sol()) {
        let g = global(p, cr, ins);
        let c = curve_after(&prior, &g);
        prop_assume!(c.real_tokens > 0);
        let (out, f) = c.quote_buy(sol_in, &g).unwrap();
        prop_assert_eq!(f.gross_in, f.net_in + f.protocol + f.creator + f.insurance);
        prop_assert!(f.gross_in <= sol_in && f.net_in <= f.gross_in);
        prop_assert!(out <= c.real_tokens);
        let k0 = c.k();
        let mut after = c.clone();
        apply(&mut after, f.net_in, out);
        prop_assert!(after.k() >= k0, "k fell from {} to {}", k0, after.k());
        // Each fee is its share of the gross, floored, except insurance, which takes the rounding.
        prop_assert_eq!(f.protocol as u128, f.gross_in as u128 * p as u128 / BPS as u128);
        prop_assert_eq!(f.creator as u128, f.gross_in as u128 * cr as u128 / BPS as u128);
    }

    /// Buying then selling the same tokens straight back never returns more SOL than the buy put into the curve.
    #[test]
    fn buy_then_sell_never_profits((p, cr, ins) in fees(), prior in prop::collection::vec(sol(), 0..8), sol_in in sol()) {
        let g = global(p, cr, ins);
        let c = curve_after(&prior, &g);
        prop_assume!(c.real_tokens > 0);
        let (out, f) = c.quote_buy(sol_in, &g).unwrap();
        let mut after = c.clone();
        apply(&mut after, f.net_in, out);
        let back = after.quote_sell_gross(out).unwrap();
        prop_assert!(back <= f.net_in, "sold {} tokens back for {} after paying {} net", out, back, f.net_in);
    }

    /// More SOL in never buys fewer tokens; more tokens in never sells for less SOL.
    #[test]
    fn quotes_are_monotone((p, cr, ins) in fees(), prior in prop::collection::vec(sol(), 0..8), a in sol(), b in sol(), t1 in 0u64..CURVE_SUPPLY, t2 in 0u64..CURVE_SUPPLY) {
        let g = global(p, cr, ins);
        let c = curve_after(&prior, &g);
        prop_assume!(c.real_tokens > 0);
        let (lo, hi) = (a.min(b), a.max(b));
        prop_assert!(c.quote_buy(lo, &g).unwrap().0 <= c.quote_buy(hi, &g).unwrap().0);
        let (s1, s2) = (t1.min(t2), t1.max(t2));
        let (q1, q2) = (c.quote_sell_gross(s1).unwrap(), c.quote_sell_gross(s2).unwrap());
        prop_assert!(q1 <= q2 && q2 <= c.virtual_sol);
    }

    /// The buy that empties the curve sells exactly what is left, and its net SOL still keeps the constant product.
    #[test]
    fn last_buy_takes_exactly_the_rest((p, cr, ins) in fees(), prior in prop::collection::vec(sol(), 0..6)) {
        let g = global(p, cr, ins);
        let c = curve_after(&prior, &g);
        prop_assume!(c.real_tokens > 0);
        // 1,000,000 SOL: far more than any curve holds, well inside u64 for the fee maths.
        let (out, f) = c.quote_buy(1_000_000 * 1_000_000_000, &g).unwrap();
        prop_assert_eq!(out, c.real_tokens);
        let mut after = c.clone();
        apply(&mut after, f.net_in, out);
        prop_assert_eq!(after.real_tokens, 0);
        prop_assert!(after.k() >= c.k());
        prop_assert_eq!(f.gross_in, f.net_in + f.protocol + f.creator + f.insurance);
    }

    /// The creator fee split loses nothing: early + locked == fee, with the rounding on the locked side.
    #[test]
    fn creator_fee_split_conserves(fee in any::<u64>()) {
        let (early, locked) = rl::split_creator_fee(fee);
        prop_assert_eq!(early as u128 + locked as u128, fee as u128);
        prop_assert!(locked >= early || fee < 2);
    }
}

/// A zero buy is refused rather than quoted.
#[test]
fn zero_buy_is_refused() {
    let g = global(100, 50, 50);
    assert!(curve_after(&[], &g).quote_buy(0, &g).is_err());
}
