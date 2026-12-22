//! Opening batch properties for `ringside_launch`, on the program's own quote and
//! book functions (`quote_cross`, `apply_cross`, `claim_amounts`, `quote_buy`).
//!
//! For random windows of deposits (a dev buy and up to 40 buyers) under every cap:
//! - the cross never buys more than the cap, and buys exactly the cap when it binds;
//! - below the cap the cross is the same as one buy of the whole batch, fees included;
//! - the cross's fees add up to what it spent, and what it spent never passes the deposits;
//! - claims never pay out more tokens or SOL than the cross left, and the dust they leave
//!   on the curve is under one unit per depositor;
//! - every depositor pays the same average price, to rounding;
//! - each deposit is split into spent plus refund, to rounding;
//! - the dev's share never passes 5% of supply when the dev buy passed `create_token`'s check;
//! - after the cross the curve's books match a curve that took the batch as one buy,
//!   and later buys keep the constant product from falling.
//!
//! With limit prices (PR 12), for random windows whose deposits each name a limit step:
//! - the steps fill from the top: above the marginal step nothing is refunded, below it
//!   nothing is bought;
//! - the batch's average curve price never passes the marginal step's limit;
//! - the cross never spends more than the deposits nor buys more than the cap;
//! - claims never pay out more tokens or SOL than the cross left, dust under one unit
//!   per depositor, and every filled lamport pays one price, to rounding.

use proptest::prelude::*;
use ringside_launch::{
    claim_amounts, claim_amounts_at, opening_cap_tokens, opening_limit_bps, BPS, OPENING_LIMIT_STEPS, OPENING_NO_LIMIT_STEP, Curve, Global, Observation, CURVE_SUPPLY, INITIAL_VIRTUAL_SOL, INITIAL_VIRTUAL_TOKENS, MAX_DEV_BUY_TOKENS,
    MIN_OPENING_DEPOSIT_LAMPORTS, OBSERVATIONS, OPENING_CROSSED, OPENING_NONE, OPENING_WINDOW,
};
use anchor_lang::prelude::Pubkey;

const SOL: u64 = 1_000_000_000;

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
    let mut c = Curve {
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
    };
    c.last_price_q64 = c.spot_price_q64();
    c
}

const CAPS: [u16; 4] = [1_000, 2_000, 3_000, 4_000];
const WINDOW_END: u64 = 300;

#[derive(Debug, Clone)]
struct Window {
    cap_bps: u16,
    dev: u64,
    deposits: Vec<u64>,
}

/// Deposits from the minimum up to 50 SOL, skewed small, with now and then one whale.
fn deposit() -> impl Strategy<Value = u64> {
    prop_oneof![
        6 => MIN_OPENING_DEPOSIT_LAMPORTS..SOL,
        3 => SOL..10 * SOL,
        1 => 10 * SOL..50 * SOL,
    ]
}

fn window() -> impl Strategy<Value = Window> {
    (
        proptest::sample::select(CAPS.to_vec()),
        prop_oneof![2 => Just(0u64), 1 => 1u64..2 * SOL],
        proptest::collection::vec(deposit(), 0..40),
    )
        .prop_map(|(cap_bps, dev, deposits)| Window { cap_bps, dev, deposits })
}

/// A curve at the end of its window, built the way `create_token` and `deposit_open` book it.
/// Returns None when the dev buy would have been refused at `create_token`.
fn booked(w: &Window, g: &Global) -> Option<Curve> {
    let mut c = fresh_curve();
    c.opening_status = OPENING_WINDOW;
    c.window_end_slot = WINDOW_END;
    c.batch_cap_tokens = opening_cap_tokens(w.cap_bps);
    if w.dev > 0 {
        let (alone, _) = c.quote_buy(w.dev, g).ok()?;
        if alone > MAX_DEV_BUY_TOKENS {
            return None;
        }
        c.dev_deposit_lamports = w.dev;
        c.batch_gross_lamports = w.dev;
        c.batch_depositors = 1;
    }
    for d in &w.deposits {
        c.batch_gross_lamports += d;
        c.batch_depositors += 1;
    }
    Some(c)
}

fn all_deposits(w: &Window) -> Vec<u64> {
    let mut v = w.deposits.clone();
    if w.dev > 0 {
        v.push(w.dev);
    }
    v
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 2_000, ..ProptestConfig::default() })]

    #[test]
    fn the_cross_respects_the_cap_and_its_fees_add_up(w in window()) {
        let g = global();
        let Some(c) = booked(&w, &g) else { return Ok(()) };
        let (out, fees) = c.quote_cross(&g).unwrap();
        prop_assert!(out <= c.batch_cap_tokens, "cross bought {out} over the cap {}", c.batch_cap_tokens);
        prop_assert!(fees.gross_in <= c.batch_gross_lamports);
        prop_assert_eq!(fees.gross_in, fees.net_in + fees.protocol + fees.creator + fees.insurance);
        if c.batch_gross_lamports == 0 {
            prop_assert_eq!((out, fees.gross_in), (0, 0));
            return Ok(());
        }
        let (alone, alone_fees) = c.quote_buy(c.batch_gross_lamports, &g).unwrap();
        if alone <= c.batch_cap_tokens {
            // Below the cap: exactly one buy of the whole batch.
            prop_assert_eq!(out, alone);
            prop_assert_eq!(fees.gross_in, c.batch_gross_lamports);
            prop_assert_eq!(
                (fees.net_in, fees.protocol, fees.creator, fees.insurance),
                (alone_fees.net_in, alone_fees.protocol, alone_fees.creator, alone_fees.insurance)
            );
        } else {
            // The cap binds: the cross buys exactly the cap, what it spent buys at least the
            // cap as a plain buy, and a tenth of a percent less would not (fee rounding aside).
            prop_assert_eq!(out, c.batch_cap_tokens);
            prop_assert!(fees.gross_in < c.batch_gross_lamports);
            let (full, _) = c.quote_buy(fees.gross_in, &g).unwrap();
            prop_assert!(full >= c.batch_cap_tokens, "{} buys only {full}", fees.gross_in);
            let less = fees.gross_in - fees.gross_in / 1_000 - 4;
            let (short, _) = c.quote_buy(less, &g).unwrap();
            prop_assert!(short < c.batch_cap_tokens, "the cross overpaid: {less} already buys {short}");
        }
    }

    #[test]
    fn claims_never_pay_more_than_the_cross_left_and_everyone_pays_one_price(w in window()) {
        let g = global();
        let Some(mut c) = booked(&w, &g) else { return Ok(()) };
        let (out, fees) = c.quote_cross(&g).unwrap();
        c.apply_cross(out, &fees, WINDOW_END).unwrap();
        prop_assert_eq!(c.opening_status, OPENING_CROSSED);
        prop_assert_eq!((c.batch_tokens_out, c.batch_spent_lamports), (out, fees.gross_in));
        let deposits = all_deposits(&w);
        if deposits.is_empty() {
            return Ok(());
        }
        let unspent = c.batch_gross_lamports - c.batch_spent_lamports;
        let (mut tokens, mut refunds) = (0u64, 0u64);
        for &d in &deposits {
            let (t, r) = claim_amounts(d, &c).unwrap();
            tokens += t;
            refunds += r;
            // Spent plus refund is the deposit, to one lamport of rounding each way.
            let spent_share = (d as u128 * c.batch_spent_lamports as u128 / c.batch_gross_lamports as u128) as u64;
            prop_assert!(d - (spent_share + r) <= 1, "deposit {d} split into {spent_share} + {r}");
            // One price: this deposit's tokens per lamport spent matches the batch's, to rounding.
            if spent_share > 0 && t > 0 {
                let mine = t as u128 * c.batch_spent_lamports as u128;
                let batch = out as u128 * spent_share as u128;
                let tol = (out as u128).max(c.batch_spent_lamports as u128) * 2;
                prop_assert!(mine.abs_diff(batch) <= tol, "price differs: {mine} vs {batch}");
            }
        }
        let n = deposits.len() as u64;
        prop_assert!(tokens <= out && out - tokens < n, "tokens {tokens} of {out}, {n} depositors");
        prop_assert!(refunds <= unspent && unspent - refunds < n, "refunds {refunds} of {unspent}");
    }

    #[test]
    fn the_dev_share_stays_under_five_percent(w in window()) {
        let g = global();
        let Some(mut c) = booked(&w, &g) else { return Ok(()) };
        if w.dev == 0 {
            return Ok(());
        }
        let (out, fees) = c.quote_cross(&g).unwrap();
        c.apply_cross(out, &fees, WINDOW_END).unwrap();
        let (t, _) = claim_amounts(w.dev, &c).unwrap();
        prop_assert!(t <= MAX_DEV_BUY_TOKENS, "dev share {t} over the 5% bound");
    }

    #[test]
    fn after_the_cross_the_curve_is_the_batch_as_one_buy_and_trades_on(w in window(), later in proptest::collection::vec(MIN_OPENING_DEPOSIT_LAMPORTS..5 * SOL, 0..10)) {
        let g = global();
        let Some(mut c) = booked(&w, &g) else { return Ok(()) };
        let (out, fees) = c.quote_cross(&g).unwrap();
        c.apply_cross(out, &fees, WINDOW_END).unwrap();

        // The same books as a fresh curve that took the cross's spend as one buy.
        let mut reference = fresh_curve();
        if out > 0 {
            reference.apply_buy(fees.net_in, out, fees.creator, WINDOW_END).unwrap();
        }
        prop_assert_eq!((c.virtual_sol, c.virtual_tokens), (reference.virtual_sol, reference.virtual_tokens));
        prop_assert_eq!((c.real_sol, c.real_tokens), (reference.real_sol, reference.real_tokens));
        prop_assert_eq!(c.real_tokens, CURVE_SUPPLY - out);
        prop_assert_eq!(c.creator_fees_owed + c.creator_fees_locked, fees.creator);
        // The price history starts at the cross.
        prop_assert_eq!((c.obs_count, c.last_slot), (1, WINDOW_END));
        prop_assert_eq!(c.last_price_q64, c.spot_price_q64());

        // Later buys: the constant product never falls and the curve never sells past its supply.
        let mut k = c.virtual_sol as u128 * c.virtual_tokens as u128;
        let mut slot = WINDOW_END;
        for sol_in in later {
            if c.complete {
                break;
            }
            slot += 1;
            let Ok((t, f)) = c.quote_buy(sol_in, &g) else { break };
            if t == 0 {
                continue;
            }
            c.apply_buy(f.net_in, t, f.creator, slot).unwrap();
            let k2 = c.virtual_sol as u128 * c.virtual_tokens as u128;
            prop_assert!(k2 >= k, "k fell from {k} to {k2}");
            k = k2;
            prop_assert!(c.real_tokens <= CURVE_SUPPLY);
            if c.real_tokens == 0 {
                c.complete = true;
            }
        }
    }
}

#[derive(Debug, Clone)]
struct LimitWindow {
    cap_bps: u16,
    deposits: Vec<(u64, u8)>,
}

fn limit_window() -> impl Strategy<Value = LimitWindow> {
    let step = prop_oneof![2 => Just(OPENING_NO_LIMIT_STEP), 3 => 0u8..OPENING_LIMIT_STEPS as u8];
    (proptest::sample::select(CAPS.to_vec()), proptest::collection::vec((deposit(), step), 1..40))
        .prop_map(|(cap_bps, deposits)| LimitWindow { cap_bps, deposits })
}

fn booked_limits(w: &LimitWindow) -> Curve {
    let mut c = fresh_curve();
    c.opening_status = OPENING_WINDOW;
    c.window_end_slot = WINDOW_END;
    c.batch_cap_tokens = opening_cap_tokens(w.cap_bps);
    for &(d, step) in &w.deposits {
        c.batch_gross_lamports += d;
        c.batch_depositors += 1;
        c.batch_step_lamports[step as usize] += d;
    }
    c
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 2_000, ..ProptestConfig::default() })]

    #[test]
    fn limit_prices_fill_from_the_top_and_hold_the_average(w in limit_window()) {
        let g = global();
        let mut c = booked_limits(&w);
        let gross = c.batch_gross_lamports;
        let (out, fees) = c.quote_cross(&g).unwrap();
        prop_assert!(fees.gross_in <= gross);
        prop_assert!(out <= c.batch_cap_tokens);
        prop_assert_eq!(fees.gross_in, fees.net_in + fees.protocol + fees.creator + fees.insurance);
        c.apply_cross(out, &fees, WINDOW_END + 1).unwrap();
        let spent = c.batch_spent_lamports;
        let (m, filled) = c.cross_marginal();
        if spent > 0 {
            // Average curve price (net of fees) at or under the marginal step's limit.
            let n = fees.net_in as u128;
            let limit_net = INITIAL_VIRTUAL_SOL as u128 * (opening_limit_bps(m) - BPS) as u128 / BPS as u128;
            prop_assert!(n <= limit_net, "net {} past the step {} limit {}", n, m, limit_net);
            prop_assert!(filled > 0 && filled <= c.step_total(m as usize));
        }
        let mut tokens_paid: u64 = 0;
        let mut refunds: u64 = 0;
        for &(d, step) in &w.deposits {
            let (t, r) = claim_amounts_at(d, step, &c).unwrap();
            prop_assert!(r <= d);
            if spent > 0 && step > m {
                prop_assert_eq!(r, 0, "a step above the marginal one is filled in full");
            }
            if step < m || spent == 0 {
                prop_assert_eq!((t, r), (0, d), "a step below the marginal one gets nothing");
            }
            if spent > 0 && d > r {
                // One price for every filled lamport, to rounding.
                let lhs = t as u128 * spent as u128;
                let rhs = (d - r) as u128 * out as u128;
                let tol = 2 * (out as u128 + spent as u128);
                prop_assert!(lhs.abs_diff(rhs) <= tol, "price off: {} vs {}", lhs, rhs);
            }
            tokens_paid += t;
            refunds += r;
        }
        let n = w.deposits.len() as u64;
        prop_assert!(tokens_paid <= out);
        prop_assert!(out - tokens_paid <= n, "token dust {}", out - tokens_paid);
        let unspent = gross - spent;
        prop_assert!(refunds <= unspent);
        prop_assert!(unspent - refunds <= n, "SOL dust {}", unspent - refunds);
    }

    #[test]
    fn with_no_limits_the_split_is_the_plain_pro_rata_one(w in window()) {
        let g = global();
        let Some(mut c) = booked(&w, &g) else { return Ok(()); };
        let (out, fees) = c.quote_cross(&g).unwrap();
        c.apply_cross(out, &fees, WINDOW_END + 1).unwrap();
        for d in all_deposits(&w) {
            prop_assert_eq!(claim_amounts(d, &c).unwrap(), claim_amounts_at(d, OPENING_NO_LIMIT_STEP, &c).unwrap());
        }
    }
}
