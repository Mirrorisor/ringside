//! Fuzz + invariant suite for the private market maths.
//!
//! A whole market (LP, vault, up to 6 traders) is driven through random
//! operation sequences, including oracle extremes (mark 1 and MAX_MARK, 1000x
//! gaps), funding shocks, dust amounts and bounds-maximal sizes. After every
//! step the global invariants are checked. Overflow checks are on, so any
//! arithmetic overflow anywhere in the spec fails the run.
//!
//! Invariants (I1..I9) are listed in `check()`.
use proptest::prelude::*;
use proptest::strategy::ValueTree;
use ringside_private_math::*;

const N: usize = 6;

#[derive(Clone, Debug)]
enum Op {
    LpDeposit(u64),
    LpWithdraw(u64),
    Deposit(usize, u64),
    Withdraw(usize, u64),
    Open(usize, u8, u64, u64),
    Close(usize),
    Liquidate(usize),
    /// new mark selector: (kind, value)
    Mark(u8, u64),
    Funding(i64),
}

struct World {
    p: Params,
    accts: [Account; N],
    book: Book,
    vault: u64,
    lp_capital: i128,
    fees_paid: i128,
    deposited: [i128; N],
    withdrawn: [i128; N],
    mark: u128,
    index: i128,
    stats: Stats,
    /// Soak mode: only +-1% mark steps (keeps positions alive near the maintenance line).
    gentle: bool,
    seq: u128,
}

#[derive(Default, Debug)]
struct Stats { opens: u32, closes: u32, liq_full: u32, liq_partial: u32, fee_unpaid: u32, clamped: u32, healthy_checks: u32 }

impl World {
    fn new(p: Params, mark: u128) -> Self {
        World { p, accts: [Account::default(); N], book: Book::default(), vault: 0, lp_capital: 0, fees_paid: 0,
            deposited: [0; N], withdrawn: [0; N], mark, index: 0, stats: Stats::default(), gentle: false, seq: 0 }
    }

    fn apply(&mut self, op: &Op) {
        match *op {
            Op::LpDeposit(x) => {
                let x = x % MAX_TRANSFER + 1;
                if self.vault.checked_add(x).is_none() { return; }
                self.vault += x; self.lp_capital += x as i128;
            }
            Op::LpWithdraw(x) => {
                if lp_withdraw_ok(&self.book, self.mark, self.index, self.vault, x) {
                    self.vault -= x; self.lp_capital -= x as i128;
                    // I-LP: after an approved LP withdrawal every trader could close at mark and be paid in full.
                    assert!(self.vault as i128 * S >= self.book.liabilities + unrealized_trader_pnl(&self.book, self.mark, self.index).max(0));
                }
            }
            Op::Deposit(i, x) => {
                let x = x % MAX_TRANSFER + 1;
                if self.vault.checked_add(x).is_none() { return; }
                let (a, b) = deposit(&self.accts[i], &self.book, x);
                self.accts[i] = a; self.book = b; self.vault += x; self.deposited[i] += x as i128;
            }
            Op::Withdraw(i, x) => {
                let (a, b, ok) = withdraw(&self.accts[i], &self.book, x, self.vault);
                if ok {
                    self.accts[i] = a; self.book = b; self.vault -= x; self.withdrawn[i] += x as i128;
                } else {
                    assert_eq!((a, b), (self.accts[i], self.book), "rejected withdraw must not change state");
                }
            }
            Op::Open(i, side, qty, col) => {
                // Gentle mode opens near max leverage so the +-1% walk reaches the maintenance line.
                let (qty, col) = if self.gentle {
                    let q = qty % 1_000_000_000 + 1;
                    let need = (q as u128 * self.mark).div_ceil(S as u128 * self.p.max_leverage as u128) as u64;
                    (q, need.max(1) + col % 3)
                } else { (qty, col) };
                let o = Order { side: side % 3, qty, collateral: col, binding: self.seq };
                // 1 in 16 orders are replays/forgeries (wrong binding): must be rejected with no state change.
                let expected = if qty % 16 == 5 { self.seq ^ 1 } else { self.seq };
                self.seq += 1;
                let n_open = self.accts.iter().filter(|a| a.pos != 0).count() as u64;
                if !rules::open_allowed(n_open, self.p.max_positions) { return; }
                let (a, b, ok) = open(&self.accts[i], &self.book, &o, expected, self.mark, self.index, &self.p);
                // RT P-1 regression: `ok` must not depend on the book (other traders' state).
                let (_, _, ok_empty_book) = open(&self.accts[i], &Book::default(), &o, expected, self.mark, self.index, &self.p);
                assert_eq!(ok, ok_empty_book, "open ok leaks book state");
                if expected != o.binding { assert!(!ok); }
                if ok {
                    self.stats.opens += 1;
                    // I9: a freshly opened position is never liquidatable (initial margin > maintenance).
                    assert!(!is_liquidatable(&a, self.mark, self.index, self.p.maintenance_bps));
                } else {
                    assert_eq!((a, b), (self.accts[i], self.book));
                }
                self.accts[i] = a; self.book = b;
            }
            Op::Close(i) => {
                let before = self.accts[i];
                let eq = equity(&before, self.mark, self.index);
                let (a, b, ok) = close(&before, &self.book, self.mark, self.index, self.vault);
                if ok {
                    self.stats.closes += 1;
                    let credit = a.free - before.free;
                    // I8: never pay more than equity, never take more than collateral;
                    // unclamped closes pay exactly the textbook PnL.
                    assert!(credit >= 0 && credit <= eq.max(0));
                    let cap = self.vault as i128 * S - (self.book.liabilities - before.collateral);
                    if eq >= 0 && eq <= cap { assert_eq!(credit, eq, "unclamped close must pay exact equity"); }
                    if credit < eq.max(0) { self.stats.clamped += 1; }
                }
                self.accts[i] = a; self.book = b;
            }
            Op::Liquidate(i) => {
                let before = self.accts[i];
                let was_liq = is_liquidatable(&before, self.mark, self.index, self.p.maintenance_bps);
                let (a, b, out) = liquidate(&before, &self.book, self.mark, self.index, self.vault, &self.p);
                // I7 (reveal): healthy accounts reveal exactly the constant all-false output and do not change.
                if !was_liq {
                    self.stats.healthy_checks += 1;
                    assert_eq!(out, LiqOut::default());
                    assert_eq!((a, b), (before, self.book));
                } else {
                    assert!(out.liquidated);
                    if std::env::var("DBG").is_ok() && self.p.partial_liq { eprintln!("liq qty={} eq={} maint={} fee={} vault={} L={}", before.pos, equity(&before, self.mark, self.index), before.pos.abs()*(self.mark as i128)*(self.p.maintenance_bps as i128)/BPS, self.p.liq_fee as i128*S, self.vault, self.book.liabilities); }
                    if out.full { self.stats.liq_full += 1; assert_eq!(a.pos, 0); } else {
                        self.stats.liq_partial += 1;
                        assert!(a.pos != 0 && a.pos.signum() == before.pos.signum() && a.pos.abs() < before.pos.abs());
                        assert!(!is_liquidatable(&a, self.mark, self.index, self.p.maintenance_bps), "partial must restore health");
                    }
                    if out.fee_paid { self.vault -= self.p.liq_fee; self.fees_paid += self.p.liq_fee as i128; } else { self.stats.fee_unpaid += 1; }
                }
                self.accts[i] = a; self.book = b;
            }
            Op::Mark(kind, v) => {
                let kind = if self.gentle { 4 } else { kind };
                let m = match kind % 8 {
                    0 => 1,
                    1 => MAX_MARK,
                    2 => (self.mark * 1000).min(MAX_MARK),          // 1000x pump gap
                    3 => (self.mark / 1000).max(1),                  // 99.9% dump gap
                    4 | 5 => {
                        // +-1% walk (lands positions between maintenance/2 and maintenance: partial-liquidation window)
                        let bp = (v % 201) as u128;
                        (self.mark * (9_900 + bp) / 10_000).clamp(1, MAX_MARK)
                    }
                    _ => {
                        // +-20% walk
                        let bp = (v % 4001) as u128; // 0..4000
                        (self.mark * (8000 + bp) / 10_000).clamp(1, MAX_MARK)
                    }
                };
                self.mark = m;
            }
            Op::Funding(d) => {
                // Mostly realistic (+-0.1% of a 1e9 mark per step); 1 in 8 a shock of up to +-2^43 per lot.
                let d = if !self.gentle && d % 8 == 0 { (d as i128) >> 20 } else { (d as i128) % 1_000_001 };
                self.index = (self.index + d).clamp(-MAX_FUNDING_INDEX, MAX_FUNDING_INDEX);
            }
        }
        self.check();
    }

    fn check(&self) {
        let b = &self.book;
        let mut agg = Book::default();
        let mut trader_pnl = 0i128;
        for i in 0..N {
            let a = &self.accts[i];
            assert!(a.free >= 0, "free went negative");
            if a.pos == 0 {
                assert_eq!((a.collateral, a.basis), (0, 0));
            } else {
                assert!(a.collateral > 0 && a.pos.abs() <= MAX_QTY as i128);
                if a.pos > 0 { agg.long_qty += a.pos } else { agg.short_qty -= a.pos }
                agg.sum_pos_basis += a.pos * a.basis;
            }
            agg.liabilities += a.free + a.collateral;
            trader_pnl += a.free + a.collateral - self.deposited[i] * S + self.withdrawn[i] * S;
        }
        // I1+I2: the encrypted book equals the sums over accounts (no value created or lost inside MPC).
        assert_eq!(*b, agg, "I1/I2 book != sum of accounts");
        // I3: solvency, the vault always covers every trader claim.
        assert!(b.liabilities <= self.vault as i128 * S, "I3 insolvent: L={} vault={}", b.liabilities, self.vault);
        // I4/I5: conservation. Pool PnL measured from public token flows only:
        //   pool = vault - L - lp_capital + fees_paid  (scaled)
        // and sum of realised trader PnL + pool PnL == 0.
        let pool_pnl = self.vault as i128 * S - b.liabilities - self.lp_capital * S + self.fees_paid * S;
        assert_eq!(trader_pnl + pool_pnl, 0, "I5 conservation");
        // I6: coarse OI cap: per side OI <= max_positions * max_qty.
        let open_n = self.accts.iter().filter(|a| a.pos != 0).count() as i128;
        assert!(open_n <= self.p.max_positions as i128);
        assert!(b.long_qty <= open_n * self.p.max_qty as i128 && b.short_qty <= open_n * self.p.max_qty as i128);
        assert!(b.long_qty >= 0 && b.short_qty >= 0);
        // I7: escape (MPC-free exit) at the current mark: pro-rata payouts never exceed the vault,
        // and when the vault covers every claim each trader gets exactly their claim.
        let claims: Vec<u64> = self.accts.iter().map(|a| escape_claim(a, self.mark, self.index)).collect();
        let total: u128 = claims.iter().map(|&c| c as u128).sum();
        let paid: u128 = claims.iter().map(|&c| escape_payout(c, total, self.vault) as u128).sum();
        assert!(paid <= self.vault as u128, "I7 escape overpays");
        if total <= self.vault as u128 { assert_eq!(paid, total); }
    }
}

fn amount() -> impl Strategy<Value = u64> {
    prop_oneof![0u64..10, 1u64..1_000_000_000, any::<u64>(), Just(MAX_TRANSFER), Just(u64::MAX)]
}
fn qty() -> impl Strategy<Value = u64> {
    prop_oneof![0u64..4, 1u64..1_000_000_000, Just(MAX_QTY), Just(MAX_QTY + 1), any::<u64>()]
}

fn op() -> impl Strategy<Value = Op> {
    let i = 0usize..N;
    prop_oneof![
        1 => amount().prop_map(Op::LpDeposit),
        1 => amount().prop_map(Op::LpWithdraw),
        3 => (i.clone(), amount()).prop_map(|(i, x)| Op::Deposit(i, x)),
        2 => (i.clone(), amount()).prop_map(|(i, x)| Op::Withdraw(i, x)),
        4 => (i.clone(), 0u8..3, qty(), amount()).prop_map(|(i, s, q, c)| Op::Open(i, s, q, c)),
        2 => i.clone().prop_map(Op::Close),
        4 => i.clone().prop_map(Op::Liquidate),
        4 => (any::<u8>(), any::<u64>()).prop_map(|(k, v)| Op::Mark(k, v)),
        2 => any::<i64>().prop_map(Op::Funding),
    ]
}

fn params() -> impl Strategy<Value = Params> {
    (1u64..=MAX_LEVERAGE, 1u64..=MAX_QTY, 1u64..8, any::<u64>(), 0u64..10_000_000, any::<bool>())
        // initial margin must exceed maintenance: maintenance_bps * max_leverage < BPS
        .prop_map(|(max_leverage, max_qty, max_positions, m, liq_fee, partial_liq)| Params {
            max_leverage, max_qty, max_positions, maintenance_bps: 1 + m % (9_999 / max_leverage), liq_fee, partial_liq,
        })
}

proptest! {
    #![proptest_config(ProptestConfig { cases: std::env::var("PROPTEST_CASES").ok().and_then(|v| v.parse().ok()).unwrap_or(512), max_shrink_iters: 4096, .. ProptestConfig::default() })]

    #[test]
    fn market_invariants_hold(p in params(), mark0 in prop_oneof![Just(1u128), 1u128..=MAX_MARK, Just(MAX_MARK)], ops in prop::collection::vec(op(), 1..250)) {
        let mut w = World::new(p, mark0);
        for o in &ops { w.apply(o); }
    }
}

/// Deterministic long-run soak (seeded), reports how often each path ran.
#[test]
fn soak_paths_are_exercised() {
    use proptest::test_runner::{Config, TestRunner, RngAlgorithm, TestRng};
    let mut runner = TestRunner::new_with_rng(Config::default(), TestRng::from_seed(RngAlgorithm::ChaCha, &[7u8; 32]));
    let mut tot = Stats::default();
    let iters: usize = std::env::var("SOAK_ITERS").ok().and_then(|v| v.parse().ok()).unwrap_or(300);
    for it in 0..iters {
        let mut p = params().new_tree(&mut runner).unwrap().current();
        if it % 2 == 0 { p.partial_liq = true; p.liq_fee %= 1_000; }
        let ops = prop::collection::vec(op(), 200..400).new_tree(&mut runner).unwrap().current();
        let mut w = World::new(p, 1_000_000_000);
        w.gentle = it % 2 == 0;
        for o in &ops { w.apply(o); }
        tot.opens += w.stats.opens; tot.closes += w.stats.closes; tot.liq_full += w.stats.liq_full;
        tot.liq_partial += w.stats.liq_partial; tot.fee_unpaid += w.stats.fee_unpaid; tot.clamped += w.stats.clamped;
        tot.healthy_checks += w.stats.healthy_checks;
    }
    println!("soak {iters} markets: {tot:?}");
    assert!(tot.opens > 0 && tot.liq_full > 0 && tot.liq_partial > 0 && tot.healthy_checks > 0);
}

/// Rounding farm: open/close at an unchanged mark, repeated, can never grow free.
#[test]
fn no_rounding_farm() {
    let p = Params { max_leverage: 20, max_qty: MAX_QTY, max_positions: 1000, maintenance_bps: 250, liq_fee: 0, partial_liq: true };
    let (mut a, mut b) = deposit(&Account::default(), &Book::default(), 1_000);
    for k in 1..2000u64 {
        let mark = 1 + (k * 7919) as u128 % 1_000_003;
        let (a1, b1, ok) = open(&a, &b, &Order { side: (k % 2) as u8, qty: k % 97 + 1, collateral: 1, binding: 0 }, 0, mark, k as i128, &p);
        let (a2, b2, _) = close(&a1, &b1, mark, k as i128, 1_000);
        if ok { assert!(a2.free <= a.free); }
        a = a2; b = b2;
    }
    assert_eq!(a.free, 1_000 * S);
    assert_eq!(b.liabilities, 1_000 * S);
}

/// Withdrawals are whole micro-USDC: dust (< S) can never be withdrawn.
#[test]
fn dust_is_not_withdrawable() {
    let a = Account { free: S - 1, ..Account::default() };
    let b = Book { liabilities: S - 1, ..Book::default() };
    assert!(!withdraw(&a, &b, 1, 10).2);
}

/// Bounds-maximal position: largest qty at largest mark with max funding swing
/// does not overflow i128 in any formula (equity*BPS, maintenance product).
#[test]
fn extreme_bounds_do_not_overflow() {
    let q = MAX_QTY as i128;
    for &basis in &[1 - MAX_FUNDING_INDEX * -1, 1 + MAX_FUNDING_INDEX, MAX_MARK as i128 + MAX_FUNDING_INDEX] {
        for &pos in &[q, -q] {
            let a = Account { free: 0, pos, collateral: (u64::MAX as i128) * S, basis };
            for &(m, idx) in &[(MAX_MARK, MAX_FUNDING_INDEX), (1, MAX_FUNDING_INDEX), (MAX_MARK, -MAX_FUNDING_INDEX), (1, -MAX_FUNDING_INDEX)] {
                let _ = is_liquidatable(&a, m, idx, 9_999);
                let b = Book { liabilities: 0, long_qty: q, short_qty: q, sum_pos_basis: 2 * q * basis };
                let _ = unrealized_trader_pnl(&b, m, idx);
                let b1 = Book { liabilities: a.collateral, long_qty: q, short_qty: q, sum_pos_basis: pos * basis };
                let _ = liquidate(&a, &b1, m, idx, u64::MAX, &Params { max_leverage: 1, max_qty: MAX_QTY, max_positions: 1000, maintenance_bps: 9_999, liq_fee: u64::MAX, partial_liq: true });
                let _ = close(&a, &b1, m, idx, u64::MAX);
            }
        }
    }
}

/// Partial liquidation: equity between maintenance/2 (+fee) and maintenance
/// closes ceil-half and leaves a healthy remainder; deeper goes full.
#[test]
fn partial_then_full() {
    let p = Params { max_leverage: 10, max_qty: MAX_QTY, max_positions: 1000, maintenance_bps: 500, liq_fee: 1, partial_liq: true };
    let mark = 1_000_000_000u128; // 1 micro per lot
    let (a, b) = deposit(&Account::default(), &Book::default(), 20_000_000);
    // 100 USDC notional, 10 USDC margin (10x). Maintenance = 5 USDC.
    let (a, b, ok) = open(&a, &b, &Order { side: LONG, qty: 100_000_000, collateral: 10_000_000, binding: 0 }, 0, mark, 0, &p);
    assert!(ok);
    let vault = 1_000_000_000;
    // -6%: equity 4 USDC < maint 4.7 -> partial (rest equity ~4 >= 2.35)
    let m1 = mark * 94 / 100;
    let (a1, b1, out) = liquidate(&a, &b, m1, 0, vault, &p);
    assert_eq!(out, LiqOut { liquidated: true, full: false, fee_paid: true });
    assert_eq!(a1.pos, 50_000_000);
    assert!(!is_liquidatable(&a1, m1, 0, 500));
    // -9.8% more: deep underwater -> full
    let m2 = mark * 85 / 100;
    let (a2, b2, out) = liquidate(&a1, &b1, m2, 0, vault, &p);
    assert!(out.liquidated && out.full);
    assert_eq!(a2.pos, 0);
    assert_eq!(b2.liabilities, a2.free);
    let _ = b2;
}

/// Commitments bind every field: flipping any field, the salt or the tag changes it.
#[test]
fn commitment_binds_fields() {
    let a = Account { free: 5, pos: -3, collateral: 7, basis: 0 };
    let c = commitment(&a, 11, 13);
    assert_ne!(c, commitment(&Account { free: 6, ..a }, 11, 13));
    assert_ne!(c, commitment(&Account { pos: 3, ..a }, 11, 13));
    assert_ne!(c, commitment(&Account { collateral: 8, ..a }, 11, 13));
    assert_ne!(c, commitment(&a, 12, 13));
    assert_ne!(c, commitment(&a, 11, 14));
    // known-answer vector shared with the circuit and program tests
    let z = commitment(&Account::default(), 0, 0);
    println!("sha3(0^80) = {}", z.iter().map(|b| format!("{b:02x}")).collect::<String>());
}

// ---------------------------------------------------------------- review regressions
// One test per red-team / crypto-review item that the spec or the public rules cover.

/// Crypto H-1 / RT: a replayed or malleated order (any binding other than the
/// expected one) is rejected and changes nothing, whatever its fields are, so
/// `ok` carries no information about a victim's order.
#[test]
fn reg_h1_replayed_order_reveals_nothing() {
    let p = Params { max_leverage: 10, max_qty: MAX_QTY, max_positions: 10, maintenance_bps: 500, liq_fee: 0, partial_liq: false };
    let (a, b) = deposit(&Account::default(), &Book::default(), 1_000_000_000);
    for &(qty, col) in &[(1u64, 1u64), (1_000_000, 1_000_000), (MAX_QTY, u64::MAX), (0, 0)] {
        let o = Order { side: LONG, qty, collateral: col, binding: 77 };
        let (a2, b2, ok) = open(&a, &b, &o, 78, 1_000_000_000, 0, &p);
        assert!(!ok);
        assert_eq!((a2, b2), (a, b));
    }
}

/// RT-03 / crypto C-1: entry and funding snapshot come from the public mark
/// and index; collateral can only come from deposited `free`.
#[test]
fn reg_rt03_entry_and_collateral_are_program_set() {
    let p = Params { max_leverage: 10, max_qty: MAX_QTY, max_positions: 10, maintenance_bps: 500, liq_fee: 0, partial_liq: false };
    let (a, b) = deposit(&Account::default(), &Book::default(), 100);
    // more collateral than deposited: rejected
    assert!(!open(&a, &b, &Order { side: LONG, qty: 1, collateral: 101, binding: 0 }, 0, 1_000_000_000, 0, &p).2);
    let (a2, _, ok) = open(&a, &b, &Order { side: SHORT, qty: 1, collateral: 100, binding: 0 }, 0, 1_234, -55, &p);
    assert!(ok);
    assert_eq!(a2.basis, 1_234 + 55, "basis must be mark - index at open");
    assert_eq!(a2.collateral, 100 * S);
    assert_eq!(a2.free, 0);
}

/// RT P-1: open's `ok` never depends on open interest (checked in the fuzz
/// loop too); the coarse cap is the public position count.
#[test]
fn reg_p1_open_ok_independent_of_oi() {
    let p = Params { max_leverage: 10, max_qty: 1_000, max_positions: 2, maintenance_bps: 500, liq_fee: 0, partial_liq: false };
    let (a, _) = deposit(&Account::default(), &Book::default(), 1_000_000);
    let o = Order { side: LONG, qty: 1_000, collateral: 1_000, binding: 0 };
    let full = Book { liabilities: 1 << 90, long_qty: 1 << 44, short_qty: 1 << 44, sum_pos_basis: 0 };
    assert_eq!(open(&a, &Book::default(), &o, 0, 1_000_000_000, 0, &p).2, open(&a, &full, &o, 0, 1_000_000_000, 0, &p).2);
    assert!(rules::open_allowed(1, 2));
    assert!(!rules::open_allowed(2, 2));
}

/// RT-05: fixed-size escrow buckets.
#[test]
fn reg_rt05_amounts_are_bucketed() {
    assert!(rules::amount_ok(100_000_000, 100_000_000));
    assert!(rules::amount_ok(300_000_000, 100_000_000));
    assert!(!rules::amount_ok(150_000_000, 100_000_000));
    assert!(!rules::amount_ok(0, 100_000_000));
    assert!(!rules::amount_ok(100, 0));
}

/// RT-05 item 4: one liquidation check per account per mark update.
#[test]
fn reg_rt05_liquidation_oracle_rate_limited() {
    assert!(rules::liq_check_allowed(10, 0));
    assert!(!rules::liq_check_allowed(10, 10), "second check at the same mark must be refused");
    assert!(rules::liq_check_allowed(11, 10));
}

/// RT P-1 (lp side): LP withdrawal checks are rate-limited.
#[test]
fn reg_p1_lp_check_rate_limited() {
    assert!(rules::lp_withdraw_allowed(5, 0, 1000));
    assert!(!rules::lp_withdraw_allowed(500, 100, 1000));
    assert!(rules::lp_withdraw_allowed(1100, 100, 1000));
}

/// RT-04 / crypto M-1: stale pending ops can be cancelled, escape opens after
/// a sustained stall, and marks must be fresh when an op is queued.
#[test]
fn reg_rt04_stuck_pending_is_recoverable() {
    assert!(!rules::cancel_allowed(true, 100, 50, 100));
    assert!(rules::cancel_allowed(true, 151, 50, 100));
    assert!(!rules::cancel_allowed(false, 10_000, 50, 100));
    assert!(!rules::escape_allowed(0, 1_000_000, 0, 10));
    assert!(!rules::escape_allowed(500, 900, 400, 1_000));
    assert!(rules::escape_allowed(500, 1_501, 400, 1_000));
    assert!(rules::mark_fresh(110, 100, 10));
    assert!(!rules::mark_fresh(111, 100, 10));
    assert!(!rules::mark_fresh(5, 0, 10));
}

/// RT P-3: parameter and mark bounds keep every circuit product < 2^123.
#[test]
fn reg_p3_bounds_enforced() {
    assert!(!rules::mark_ok(0, 0));
    assert!(!rules::mark_ok(MAX_MARK + 1, 0));
    assert!(!rules::mark_ok(1, MAX_FUNDING_INDEX + 1));
    assert!(rules::mark_ok(MAX_MARK, -MAX_FUNDING_INDEX));
    let ok = Params { max_leverage: 10, max_qty: MAX_QTY, max_positions: 1, maintenance_bps: 999, liq_fee: 0, partial_liq: true };
    assert!(rules::params_ok(&ok));
    assert!(!rules::params_ok(&Params { maintenance_bps: 1000, ..ok }), "initial margin must exceed maintenance");
    assert!(!rules::params_ok(&Params { max_qty: MAX_QTY + 1, ..ok }));
    // worst-case magnitude of the largest product in any circuit
    let worst = (MAX_QTY as f64) * ((MAX_MARK as f64) + 2.0 * (MAX_FUNDING_INDEX as f64) + MAX_MARK as f64) * 10_000.0;
    assert!(worst < 2f64.powi(123));
}

/// Crypto H-4: escape payouts are pro-rata and never exceed the vault.
#[test]
fn reg_h4_escape_payout_bounded() {
    assert_eq!(escape_payout(50, 100, 100), 50);
    assert_eq!(escape_payout(50, 200, 100), 25);
    assert_eq!(escape_payout(u64::MAX, u64::MAX as u128 * 3, u64::MAX), u64::MAX / 3);
}

/// Spike verdict: OI caps sized to insurance, minimum positions before "private".
#[test]
fn reg_spike_oi_sized_to_insurance() {
    // 1 USDC notional per position at mark 1e9 scaled/lot, qty 1e6 lots; insurance 10 USDC at 1x
    assert!(rules::oi_within_insurance(9, 1_000_000, 1_000_000_000, 10_000_000, 10_000));
    assert!(!rules::oi_within_insurance(10, 1_000_000, 1_000_000_000, 10_000_000, 10_000));
    assert!(!rules::oi_within_insurance(0, 1, 1, 0, 10_000), "no insurance, no OI");
    assert!(!rules::oi_within_insurance(u64::MAX, MAX_QTY, MAX_MARK, 1, 10_000), "overflow must refuse");
    assert!(!rules::private_ok(2, 3));
    assert!(rules::private_ok(3, 3));
}
