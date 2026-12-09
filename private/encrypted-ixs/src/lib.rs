//! Ringside private market: Arcis (MPC) circuits.
//!
//! Every circuit is a branch-free transcription of the function with the same
//! name in `ringside_private_math` (the plaintext spec); tests at the bottom
//! evaluate the compiled circuits against the spec.
//!
//! * Account state `{free, pos, collateral}` and the market `Book` are
//!   `Enc<Mxe, _>`: only the MPC cluster, jointly, can decrypt them.
//! * `basis` (= mark - index at open) is public and passed in plaintext.
//! * Every circuit that writes an account also (a) re-encrypts the account
//!   plus a fresh MPC-generated salt to the owner's x25519 view key
//!   (`Enc<Shared, Opening>`, so the owner can always read their live state),
//!   and (b) reveals `SHA3-256(free‖pos‖collateral‖salt‖tag)`, which the
//!   program stores; with the opening the owner can exit without MPC.
//! * Orders are `Enc<Shared, Order>` and carry a binding tag that must equal
//!   the program's plaintext `expected_binding` (anti-replay, crypto H-1).
use arcis::*;

#[encrypted]
mod circuits {
    use arcis::*;

    const S: i128 = 1_000_000_000;
    const BPS: i128 = 10_000;

    #[derive(Copy, Clone)]
    pub struct Account {
        pub free: i128,
        pub pos: i128,
        pub collateral: i128,
    }

    #[derive(Copy, Clone)]
    pub struct Book {
        pub liabilities: i128,
        pub long_qty: i128,
        pub short_qty: i128,
        pub sum_pos_basis: i128,
    }

    #[derive(Copy, Clone)]
    pub struct Order {
        pub side: u8,
        pub qty: u64,
        pub collateral: u64,
        pub binding: u128,
    }

    /// What the owner can decrypt with their view key.
    #[derive(Copy, Clone)]
    pub struct Opening {
        pub free: i128,
        pub pos: i128,
        pub collateral: i128,
        pub salt: u128,
    }

    /// Revealed by account-writing circuits.
    #[derive(Copy, Clone)]
    pub struct Pub {
        pub ok: bool,
        pub commit_lo: u128,
        pub commit_hi: u128,
    }

    #[derive(Copy, Clone)]
    pub struct LiqPub {
        pub liquidated: bool,
        pub full: bool,
        pub fee_paid: bool,
        pub commit_lo: u128,
        pub commit_hi: u128,
    }

    fn sel(c: bool, a: i128, b: i128) -> i128 {
        if c { a } else { b }
    }

    fn abs(x: i128) -> i128 {
        if x < 0 { -x } else { x }
    }

    fn equity(a: &Account, basis: i128, mark: i128, index: i128) -> i128 {
        a.collateral + a.pos * ((mark - index) - basis)
    }

    fn liq_test(a: &Account, basis: i128, mark: i128, index: i128, maintenance_bps: i128) -> bool {
        let lhs = equity(a, basis, mark, index) * BPS;
        let rhs = abs(a.pos) * mark * maintenance_bps;
        a.pos != 0 && lhs < rhs
    }

    /// SHA3-256(free ‖ pos ‖ collateral ‖ salt ‖ tag), 16-byte LE each, as two LE u128 halves.
    fn commit(a: &Account, salt: u128, tag: u128) -> (u128, u128) {
        let parts = [a.free.to_le_bytes(), a.pos.to_le_bytes(), a.collateral.to_le_bytes(), salt.to_le_bytes(), tag.to_le_bytes()];
        let mut msg = [0u8; 80];
        for j in 0..5 {
            for i in 0..16 {
                msg[16 * j + i] = parts[j][i];
            }
        }
        let d = SHA3_256::new().digest(&msg);
        let mut lo: u128 = 0;
        let mut hi: u128 = 0;
        // Horner, most significant byte first (little-endian halves)
        for i in 0..16 {
            lo = lo * 256 + (d[15 - i] as u128);
            hi = hi * 256 + (d[31 - i] as u128);
        }
        (lo, hi)
    }

    fn opening(a: &Account, salt: u128) -> Opening {
        Opening { free: a.free, pos: a.pos, collateral: a.collateral, salt }
    }

    /// Remove the whole position and credit clamp(raw, 0, cap).
    fn settle_full(a: &Account, b: &Book, basis: i128, raw: i128, vault_s: i128) -> (Account, Book) {
        // cap >= 0 whenever liabilities <= vault (always, by construction); clamped anyway
        // so an unreachable state can never credit a negative amount (found by the differential test).
        let cap_raw = vault_s - (b.liabilities - a.collateral);
        let cap = sel(cap_raw < 0, 0, cap_raw);
        let lo = sel(raw < 0, 0, raw);
        let credit = sel(lo > cap, cap, lo);
        let is_long = a.pos > 0;
        let na = Account { free: a.free + credit, pos: 0, collateral: 0 };
        let nb = Book {
            liabilities: b.liabilities + credit - a.collateral,
            long_qty: sel(is_long, b.long_qty - a.pos, b.long_qty),
            short_qty: sel(is_long, b.short_qty, b.short_qty + a.pos),
            sum_pos_basis: b.sum_pos_basis - a.pos * basis,
        };
        (na, nb)
    }

    /// A zero book for a new market.
    #[instruction]
    pub fn init_book(market_id: u32) -> Enc<Mxe, Book> {
        let _ = market_id;
        Mxe::get().from_arcis(Book { liabilities: 0, long_qty: 0, short_qty: 0, sum_pos_basis: 0 })
    }

    /// First deposit: creates the trader's encrypted account.
    #[instruction]
    pub fn init_account(
        book_ctxt: Enc<Mxe, Book>,
        view: Shared,
        amount: u64,
        tag: u128,
    ) -> (Enc<Mxe, Account>, Enc<Mxe, Book>, Enc<Shared, Opening>, Pub) {
        let b = book_ctxt.to_arcis();
        let x = (amount as i128) * S;
        let a = Account { free: x, pos: 0, collateral: 0 };
        let nb = Book { liabilities: b.liabilities + x, long_qty: b.long_qty, short_qty: b.short_qty, sum_pos_basis: b.sum_pos_basis };
        let salt = ArcisRNG::gen_integer_from_width(128);
        let (lo, hi) = commit(&a, salt, tag);
        let p = Pub { ok: true, commit_lo: lo, commit_hi: hi };
        (Mxe::get().from_arcis(a), Mxe::get().from_arcis(nb), view.from_arcis(opening(&a, salt)), p.reveal())
    }

    #[instruction]
    pub fn deposit(
        acct_ctxt: Enc<Mxe, Account>,
        book_ctxt: Enc<Mxe, Book>,
        view: Shared,
        amount: u64,
        tag: u128,
    ) -> (Enc<Mxe, Account>, Enc<Mxe, Book>, Enc<Shared, Opening>, Pub) {
        let a = acct_ctxt.to_arcis();
        let b = book_ctxt.to_arcis();
        let x = (amount as i128) * S;
        let na = Account { free: a.free + x, pos: a.pos, collateral: a.collateral };
        let nb = Book { liabilities: b.liabilities + x, long_qty: b.long_qty, short_qty: b.short_qty, sum_pos_basis: b.sum_pos_basis };
        let salt = ArcisRNG::gen_integer_from_width(128);
        let (lo, hi) = commit(&na, salt, tag);
        let p = Pub { ok: true, commit_lo: lo, commit_hi: hi };
        (Mxe::get().from_arcis(na), Mxe::get().from_arcis(nb), view.from_arcis(opening(&na, salt)), p.reveal())
    }

    #[instruction]
    pub fn withdraw(
        acct_ctxt: Enc<Mxe, Account>,
        book_ctxt: Enc<Mxe, Book>,
        view: Shared,
        amount: u64,
        vault: u64,
        tag: u128,
    ) -> (Enc<Mxe, Account>, Enc<Mxe, Book>, Enc<Shared, Opening>, Pub) {
        let a = acct_ctxt.to_arcis();
        let b = book_ctxt.to_arcis();
        let x = (amount as i128) * S;
        let ok = amount > 0 && amount <= vault && x <= a.free;
        let na = Account { free: sel(ok, a.free - x, a.free), pos: a.pos, collateral: a.collateral };
        let nb = Book { liabilities: sel(ok, b.liabilities - x, b.liabilities), long_qty: b.long_qty, short_qty: b.short_qty, sum_pos_basis: b.sum_pos_basis };
        let salt = ArcisRNG::gen_integer_from_width(128);
        let (lo, hi) = commit(&na, salt, tag);
        let p = Pub { ok, commit_lo: lo, commit_hi: hi };
        (Mxe::get().from_arcis(na), Mxe::get().from_arcis(nb), view.from_arcis(opening(&na, salt)), p.reveal())
    }

    /// Open at the public mark captured at queue time. `ok` depends only on
    /// the order, the trader's own account and public inputs (no OI check:
    /// the OI cap is the public position count, red-team P-1).
    #[instruction]
    pub fn open_position(
        acct_ctxt: Enc<Mxe, Account>,
        book_ctxt: Enc<Mxe, Book>,
        order_ctxt: Enc<Shared, Order>,
        view: Shared,
        mark: u128,
        index: i128,
        max_leverage: u64,
        max_qty: u64,
        expected_binding: u128,
        tag: u128,
    ) -> (Enc<Mxe, Account>, Enc<Mxe, Book>, Enc<Shared, Opening>, Pub) {
        let a = acct_ctxt.to_arcis();
        let b = book_ctxt.to_arcis();
        let o = order_ctxt.to_arcis();
        let m = mark as i128;
        let col = (o.collateral as i128) * S;
        let q = o.qty as i128;
        let is_long = o.side == 0;
        let ok = o.binding == expected_binding
            && a.pos == 0
            && o.side <= 1
            && o.qty > 0
            && o.qty <= max_qty
            && o.collateral > 0
            && col <= a.free
            && m > 0
            && q * m <= col * (max_leverage as i128);
        let pos = sel(is_long, q, -q);
        let basis = m - index;
        let na = Account {
            free: sel(ok, a.free - col, a.free),
            pos: sel(ok, pos, a.pos),
            collateral: sel(ok, col, a.collateral),
        };
        let nb = Book {
            liabilities: b.liabilities,
            long_qty: sel(ok && is_long, b.long_qty + q, b.long_qty),
            short_qty: sel(ok && !is_long, b.short_qty + q, b.short_qty),
            sum_pos_basis: sel(ok, b.sum_pos_basis + pos * basis, b.sum_pos_basis),
        };
        let salt = ArcisRNG::gen_integer_from_width(128);
        let (lo, hi) = commit(&na, salt, tag);
        let p = Pub { ok, commit_lo: lo, commit_hi: hi };
        (Mxe::get().from_arcis(na), Mxe::get().from_arcis(nb), view.from_arcis(opening(&na, salt)), p.reveal())
    }

    #[instruction]
    pub fn close_position(
        acct_ctxt: Enc<Mxe, Account>,
        book_ctxt: Enc<Mxe, Book>,
        view: Shared,
        basis: i128,
        mark: u128,
        index: i128,
        vault: u64,
        tag: u128,
    ) -> (Enc<Mxe, Account>, Enc<Mxe, Book>, Enc<Shared, Opening>, Pub) {
        let a = acct_ctxt.to_arcis();
        let b = book_ctxt.to_arcis();
        let ok = a.pos != 0;
        let eq = equity(&a, basis, mark as i128, index);
        let (sa, sb) = settle_full(&a, &b, basis, eq, (vault as i128) * S);
        let na = if ok { sa } else { a };
        let nb = if ok { sb } else { b };
        let salt = ArcisRNG::gen_integer_from_width(128);
        let (lo, hi) = commit(&na, salt, tag);
        let p = Pub { ok, commit_lo: lo, commit_hi: hi };
        (Mxe::get().from_arcis(na), Mxe::get().from_arcis(nb), view.from_arcis(opening(&na, salt)), p.reveal())
    }

    /// Private liquidation at the mark captured at queue time (red-team RT-04:
    /// the callback applies this output as is; it never re-checks at a later
    /// mark). Healthy: state unchanged, reveals all-false flags.
    #[instruction]
    pub fn liquidate(
        acct_ctxt: Enc<Mxe, Account>,
        book_ctxt: Enc<Mxe, Book>,
        view: Shared,
        basis: i128,
        mark: u128,
        index: i128,
        vault: u64,
        maintenance_bps: u64,
        liq_fee: u64,
        partial_liq: bool,
        tag: u128,
    ) -> (Enc<Mxe, Account>, Enc<Mxe, Book>, Enc<Shared, Opening>, LiqPub) {
        let a = acct_ctxt.to_arcis();
        let b = book_ctxt.to_arcis();
        let m = mark as i128;
        let mb = maintenance_bps as i128;
        let liq = liq_test(&a, basis, m, index, mb);

        let fee_s = (liq_fee as i128) * S;
        let vault_s = (vault as i128) * S;
        let fee_vault_ok = vault >= liq_fee;
        let vault_after_fee_s = if fee_vault_ok { vault_s - fee_s } else { 0 };

        // partial candidate: close ceil-half of the lots
        let pc = a.pos - a.pos / 2;
        let realized = pc * ((m - index) - basis);
        let tp = realized - fee_s;
        let rest = Account { free: a.free, pos: a.pos - pc, collateral: a.collateral + tp };
        let l_after = b.liabilities + tp;
        let partial_ok = partial_liq
            && abs(a.pos) >= 2
            && fee_vault_ok
            && rest.collateral > 0
            && !liq_test(&rest, basis, m, index, mb)
            && l_after <= vault_after_fee_s;
        let is_long = a.pos > 0;
        let pb = Book {
            liabilities: l_after,
            long_qty: sel(is_long, b.long_qty - pc, b.long_qty),
            short_qty: sel(is_long, b.short_qty, b.short_qty + pc),
            sum_pos_basis: b.sum_pos_basis - pc * basis,
        };

        // full candidate (fee from the trader's equity first, pool second)
        let eq = equity(&a, basis, m, index);
        let fee_ok = fee_vault_ok && vault_after_fee_s >= b.liabilities - a.collateral;
        let raw = sel(fee_ok, eq - fee_s, eq);
        let vs = sel(fee_ok, vault_after_fee_s, vault_s);
        let (fa, fb) = settle_full(&a, &b, basis, raw, vs);

        let do_partial = liq && partial_ok;
        let do_full = liq && !partial_ok;
        let na = if do_partial { rest } else if do_full { fa } else { a };
        let nb = if do_partial { pb } else if do_full { fb } else { b };
        let salt = ArcisRNG::gen_integer_from_width(128);
        let (lo, hi) = commit(&na, salt, tag);
        let out = LiqPub { liquidated: liq, full: do_full, fee_paid: do_partial || (do_full && fee_ok), commit_lo: lo, commit_hi: hi };
        (Mxe::get().from_arcis(na), Mxe::get().from_arcis(nb), view.from_arcis(opening(&na, salt)), out.reveal())
    }

    /// Reveal-to-owner: re-encrypt the live account to the owner's (possibly
    /// new) view key and refresh the commitment. Changes nothing else.
    #[instruction]
    pub fn refresh_view(
        acct_ctxt: Enc<Mxe, Account>,
        view: Shared,
        tag: u128,
    ) -> (Enc<Mxe, Account>, Enc<Shared, Opening>, Pub) {
        let a = acct_ctxt.to_arcis();
        let salt = ArcisRNG::gen_integer_from_width(128);
        let (lo, hi) = commit(&a, salt, tag);
        let p = Pub { ok: true, commit_lo: lo, commit_hi: hi };
        (Mxe::get().from_arcis(a), view.from_arcis(opening(&a, salt)), p.reveal())
    }

    /// LP withdrawal check: reveals only ok (rate-limited by the program).
    #[instruction]
    pub fn lp_withdraw_check(book_ctxt: Enc<Mxe, Book>, mark: u128, index: i128, vault: u64, amount: u64) -> bool {
        let b = book_ctxt.to_arcis();
        let upnl = (b.long_qty - b.short_qty) * ((mark as i128) - index) - b.sum_pos_basis;
        let up = sel(upnl < 0, 0, upnl);
        let rem = ((vault as i128) - (amount as i128)) * S;
        let ok = amount > 0 && amount <= vault && rem >= b.liabilities + up;
        ok.reveal()
    }
}

#[cfg(test)]
mod tests {
    //! Differential tests: compiled circuits vs the plaintext spec
    //! (`ringside_private_math`), including commitments and owner openings.
    use super::circuits::*;
    use arcis::{testing::*, *};
    use ringside_private_math as spec;

    fn to_c(a: &spec::Account) -> Account { Account { free: a.free, pos: a.pos, collateral: a.collateral } }
    fn to_cb(b: &spec::Book) -> Book { Book { liabilities: b.liabilities, long_qty: b.long_qty, short_qty: b.short_qty, sum_pos_basis: b.sum_pos_basis } }
    fn from_c(a: &Account, basis: i128) -> spec::Account { spec::Account { free: a.free, pos: a.pos, collateral: a.collateral, basis: if a.pos == 0 { 0 } else { basis } } }
    fn from_cb(b: &Book) -> spec::Book { spec::Book { liabilities: b.liabilities, long_qty: b.long_qty, short_qty: b.short_qty, sum_pos_basis: b.sum_pos_basis } }

    fn pk() -> ArcisX25519Pubkey { ArcisX25519Pubkey::from_base58(b"11111111111111111111111111111111") }
    fn view() -> Shared { Shared::new(pk()) }

    /// The revealed commitment must equal SHA3 over the opening the owner received.
    fn check_commit(o: &Opening, tag: u128, lo: u128, hi: u128) {
        let a = spec::Account { free: o.free, pos: o.pos, collateral: o.collateral, basis: 0 };
        let c = spec::commitment(&a, o.salt, tag);
        let want_lo = u128::from_le_bytes(c[0..16].try_into().unwrap());
        let want_hi = u128::from_le_bytes(c[16..32].try_into().unwrap());
        assert_eq!((lo, hi), (want_lo, want_hi), "commitment != SHA3(opening)");
    }

    struct Rng(u64);
    impl Rng {
        fn n(&mut self, m: u64) -> u64 { self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407); (self.0 >> 11) % m.max(1) }
        fn pick<T: Copy>(&mut self, xs: &[T]) -> T { xs[self.n(xs.len() as u64) as usize] }
    }

    fn cases() -> usize { std::env::var("CIRCUIT_CASES").ok().and_then(|v| v.parse().ok()).unwrap_or(24) }

    fn params(lev: u64) -> spec::Params {
        spec::Params { max_leverage: lev, max_qty: spec::MAX_QTY, max_positions: 1000, maintenance_bps: 0, liq_fee: 0, partial_liq: false }
    }

    /// A random reachable account/book pair, often near max leverage.
    fn gen(r: &mut Rng, mark: u128) -> (spec::Account, spec::Book) {
        let lev = r.pick(&[1u64, 5, 10, 20, 50]);
        let qty = r.pick(&[1u64, 2, 3, 1_000, 1_000_000_007, spec::MAX_QTY]);
        let need = ((qty as u128 * mark).div_ceil(spec::S as u128 * lev as u128)) as u64;
        let col = need.max(1) + r.n(3);
        let (a, b) = spec::deposit(&spec::Account::default(), &spec::Book::default(), col + r.n(1_000_000));
        let o = spec::Order { side: r.n(2) as u8, qty, collateral: col, binding: 0 };
        // negative indexes on purpose: negative i128 encodings (UI request c)
        let (a2, b2, ok) = spec::open(&a, &b, &o, 0, mark, r.n(1_000_000) as i128 - 900_000, &params(lev));
        if ok && r.n(5) != 0 { (a2, b2) } else { (a, b) }
    }

    #[test]
    fn liquidate_matches_spec() {
        let ix = get_instruction("liquidate");
        let mut r = Rng(0x1234_5678);
        let mut seen = [0usize; 3];
        for k in 0..cases() {
            let mark0 = r.pick(&[1u128, 1_000_000_000, 123_456_789_012, spec::MAX_MARK / 3]);
            let (a, b) = gen(&mut r, mark0);
            let mark = r.pick(&[mark0, mark0 * 99 / 100, mark0 * 95 / 100, mark0 * 105 / 100, mark0 * 80 / 100, (mark0 * 1000).min(spec::MAX_MARK), 1]).max(1);
            let index = r.pick(&[0i128, 1, -1, 1_000_000, -(1 << 40)]);
            let vault = r.pick(&[0u64, 1, (b.liabilities / spec::S) as u64, (b.liabilities / spec::S) as u64 + 1_000_000, u64::MAX / 2]);
            let mbps = r.pick(&[1u64, 250, 500, 2_000, 4_999]);
            let fee = r.pick(&[0u64, 1, 1_000_000]);
            let partial = r.n(2) == 0;
            let tag = k as u128 * 0x9e37_79b9;
            let p = spec::Params { maintenance_bps: mbps, liq_fee: fee, partial_liq: partial, ..params(1) };
            let (wa, wb, wout) = spec::liquidate(&a, &b, mark, index, vault, &p);
            let (ga, gb, gv, out): (Enc<Mxe, Account>, Enc<Mxe, Book>, Enc<Shared, Opening>, LiqPub) =
                ix.eval(&(Mxe::get().from_arcis(to_c(&a)), Mxe::get().from_arcis(to_cb(&b)), view(), a.basis, mark, index, vault, mbps, fee, partial, tag));
            let (ga, gb, gv) = (ga.to_arcis(), gb.to_arcis(), gv.to_arcis());
            assert_eq!((from_c(&ga, a.basis), from_cb(&gb)), (wa, wb), "state a={a:?} b={b:?} mark={mark} idx={index} vault={vault} mbps={mbps} fee={fee} partial={partial}");
            assert_eq!((out.liquidated, out.full, out.fee_paid), (wout.liquidated, wout.full, wout.fee_paid));
            assert_eq!((gv.free, gv.pos, gv.collateral), (ga.free, ga.pos, ga.collateral), "owner opening != stored state");
            check_commit(&gv, tag, out.commit_lo, out.commit_hi);
            seen[if !wout.liquidated { 0 } else if wout.full { 1 } else { 2 }] += 1;
        }
        println!("liquidate cases healthy/full/partial: {seen:?}");
    }

    #[test]
    fn open_close_withdraw_deposit_match_spec() {
        let open = get_instruction("open_position");
        let close = get_instruction("close_position");
        let wd = get_instruction("withdraw");
        let dep = get_instruction("deposit");
        let mut r = Rng(42);
        for k in 0..cases() {
            let mark = r.pick(&[1u128, 1_000_000_000, spec::MAX_MARK]);
            let index = r.pick(&[0i128, 7, -(1 << 50)]);
            let free = r.pick(&[0u64, 1, 1_000_000, 1 << 40]);
            let (a, b) = spec::deposit(&spec::Account::default(), &spec::Book::default(), free);
            let binding = 0xABCD_0000 + k as u128;
            let expected = if r.n(4) == 0 { binding ^ 1 } else { binding };
            let o = spec::Order { side: r.pick(&[0u8, 1, 2]), qty: r.pick(&[0u64, 1, 999, spec::MAX_QTY, spec::MAX_QTY + 1]), collateral: r.pick(&[0u64, 1, free, free + 1, free / 3]), binding };
            let p = params(r.pick(&[1u64, 10, 100]));
            let (wa, wb, wok) = spec::open(&a, &b, &o, expected, mark, index, &p);
            let eo = Shared::new(pk()).from_arcis(Order { side: o.side, qty: o.qty, collateral: o.collateral, binding: o.binding });
            let (ga, gb, gv, pb): (Enc<Mxe, Account>, Enc<Mxe, Book>, Enc<Shared, Opening>, Pub) =
                open.eval(&(Mxe::get().from_arcis(to_c(&a)), Mxe::get().from_arcis(to_cb(&b)), eo, view(), mark, index, p.max_leverage, p.max_qty, expected, 5u128));
            let (ga, gb, gv) = (ga.to_arcis(), gb.to_arcis(), gv.to_arcis());
            assert_eq!((from_c(&ga, wa.basis), from_cb(&gb), pb.ok), (wa, wb, wok), "open {o:?} expected={expected} mark={mark} p={p:?}");
            check_commit(&gv, 5, pb.commit_lo, pb.commit_hi);

            let mark2 = r.pick(&[mark, mark * 2, (mark / 2).max(1), 1]).min(spec::MAX_MARK);
            let vault = r.pick(&[0u64, free, free * 3, u64::MAX / 4]);
            let (wa2, wb2, wok2) = spec::close(&wa, &wb, mark2, index + 3, vault);
            let (ga2, gb2, _gv2, pb2): (Enc<Mxe, Account>, Enc<Mxe, Book>, Enc<Shared, Opening>, Pub) =
                close.eval(&(Mxe::get().from_arcis(to_c(&wa)), Mxe::get().from_arcis(to_cb(&wb)), view(), wa.basis, mark2, index + 3, vault, 6u128));
            assert_eq!((from_c(&ga2.to_arcis(), 0), from_cb(&gb2.to_arcis()), pb2.ok), (wa2, wb2, wok2), "close");

            let amt = r.pick(&[0u64, 1, free, free + 1]);
            let (wa3, wb3, wok3) = spec::withdraw(&wa2, &wb2, amt, vault);
            let (ga3, gb3, _gv3, pb3): (Enc<Mxe, Account>, Enc<Mxe, Book>, Enc<Shared, Opening>, Pub) =
                wd.eval(&(Mxe::get().from_arcis(to_c(&wa2)), Mxe::get().from_arcis(to_cb(&wb2)), view(), amt, vault, 7u128));
            assert_eq!((from_c(&ga3.to_arcis(), 0), from_cb(&gb3.to_arcis()), pb3.ok), (wa3, wb3, wok3), "withdraw");

            let (wa4, wb4) = spec::deposit(&wa3, &wb3, 5);
            let (ga4, gb4, gv4, pb4): (Enc<Mxe, Account>, Enc<Mxe, Book>, Enc<Shared, Opening>, Pub) =
                dep.eval(&(Mxe::get().from_arcis(to_c(&wa3)), Mxe::get().from_arcis(to_cb(&wb3)), view(), 5u64, 8u128));
            assert_eq!((from_c(&ga4.to_arcis(), 0), from_cb(&gb4.to_arcis())), (wa4, wb4), "deposit");
            check_commit(&gv4.to_arcis(), 8, pb4.commit_lo, pb4.commit_hi);
        }
    }

    #[test]
    fn lp_withdraw_check_matches_spec() {
        let ix = get_instruction("lp_withdraw_check");
        let mut r = Rng(7);
        for _ in 0..cases() {
            let mark0 = r.pick(&[1_000_000_000u128, 77]);
            let (_a, b) = gen(&mut r, mark0);
            let mark = r.pick(&[mark0, mark0 * 2, (mark0 / 2).max(1)]);
            let vault = r.pick(&[0u64, (b.liabilities / spec::S) as u64, (b.liabilities / spec::S) as u64 * 3 + 10]);
            let amt = r.pick(&[0u64, 1, vault, vault + 1, vault / 2]);
            let want = spec::lp_withdraw_ok(&b, mark, 0, vault, amt);
            let got: bool = ix.eval(&(Mxe::get().from_arcis(to_cb(&b)), mark, 0i128, vault, amt));
            assert_eq!(got, want, "b={b:?} mark={mark} vault={vault} amt={amt}");
        }
    }

    /// Reveal-leak check (red-team RT-05 / crypto M-4): for any healthy
    /// account the revealed flags are the same constant, whatever the hidden
    /// size, side, collateral or distance to the line, and the state is unchanged.
    #[test]
    fn healthy_reveal_is_constant() {
        let ix = get_instruction("liquidate");
        let mut r = Rng(99);
        let mut n = 0;
        while n < cases().min(12) {
            let (a, b) = gen(&mut r, 1_000_000_000);
            if a.pos == 0 || spec::is_liquidatable(&a, 1_000_000_000, 0, 500) { continue; }
            let (ga, _gb, _gv, out): (Enc<Mxe, Account>, Enc<Mxe, Book>, Enc<Shared, Opening>, LiqPub) =
                ix.eval(&(Mxe::get().from_arcis(to_c(&a)), Mxe::get().from_arcis(to_cb(&b)), view(), a.basis, 1_000_000_000u128, 0i128, u64::MAX / 2, 500u64, 1u64, true, 1u128));
            assert!(!out.liquidated && !out.full && !out.fee_paid);
            assert_eq!(from_c(&ga.to_arcis(), a.basis), a);
            n += 1;
        }
    }

    /// UI request (c): negative i128 values (short positions, negative
    /// funding indexes) survive Enc<Mxe>/Enc<Shared> round trips and the
    /// owner opening, so a client decoding `v < 0` as `p + v` (p = 2^255-19)
    /// gets the right number. Also a refresh_view round trip.
    #[test]
    fn negative_values_and_refresh_view() {
        let ix = get_instruction("refresh_view");
        let a = Account { free: 3, pos: -(spec::MAX_QTY as i128), collateral: 1 };
        let (ga, gv, p): (Enc<Mxe, Account>, Enc<Shared, Opening>, Pub) = ix.eval(&(Mxe::get().from_arcis(a), view(), 42u128));
        let (ga, gv) = (ga.to_arcis(), gv.to_arcis());
        assert_eq!((ga.free, ga.pos, ga.collateral), (3, -(spec::MAX_QTY as i128), 1));
        assert_eq!((gv.free, gv.pos, gv.collateral), (3, -(spec::MAX_QTY as i128), 1));
        check_commit(&gv, 42, p.commit_lo, p.commit_hi);
        // a short opened at a negative index: basis = mark - index > mark
        let open = get_instruction("open_position");
        let (a0, b0) = spec::deposit(&spec::Account::default(), &spec::Book::default(), 1_000_000);
        let o = spec::Order { side: 1, qty: 1_000, collateral: 1_000, binding: 9 };
        let (wa, wb, _) = spec::open(&a0, &b0, &o, 9, 1_000_000_000, -(1 << 60), &params(10));
        let eo = Shared::new(pk()).from_arcis(Order { side: 1, qty: 1_000, collateral: 1_000, binding: 9 });
        let (ga, gb, _gv, pb): (Enc<Mxe, Account>, Enc<Mxe, Book>, Enc<Shared, Opening>, Pub) =
            open.eval(&(Mxe::get().from_arcis(to_c(&a0)), Mxe::get().from_arcis(to_cb(&b0)), eo, view(), 1_000_000_000u128, -(1i128 << 60), 10u64, spec::MAX_QTY, 9u128, 1u128));
        assert!(pb.ok);
        assert_eq!(from_c(&ga.to_arcis(), wa.basis), wa);
        assert_eq!(from_cb(&gb.to_arcis()), wb);
        assert!(wb.sum_pos_basis < 0);
    }

    /// Partial liquidation path (the random cases rarely land in its window):
    /// the spec's partial-then-full scenario, step by step through the circuit.
    #[test]
    fn partial_then_full_matches_spec() {
        let ix = get_instruction("liquidate");
        let p = spec::Params { maintenance_bps: 500, liq_fee: 1, partial_liq: true, ..params(10) };
        let mark = 1_000_000_000u128;
        let (a, b) = spec::deposit(&spec::Account::default(), &spec::Book::default(), 20_000_000);
        let o = spec::Order { side: 0, qty: 100_000_000, collateral: 10_000_000, binding: 0 };
        let (a, b, ok) = spec::open(&a, &b, &o, 0, mark, 0, &p);
        assert!(ok);
        let mut cur = (a, b);
        for (k, m) in [mark * 94 / 100, mark * 85 / 100].into_iter().enumerate() {
            let (wa, wb, wout) = spec::liquidate(&cur.0, &cur.1, m, 0, 1_000_000_000, &p);
            let (ga, gb, _gv, out): (Enc<Mxe, Account>, Enc<Mxe, Book>, Enc<Shared, Opening>, LiqPub) =
                ix.eval(&(Mxe::get().from_arcis(to_c(&cur.0)), Mxe::get().from_arcis(to_cb(&cur.1)), view(), cur.0.basis, m, 0i128, 1_000_000_000u64, 500u64, 1u64, true, 3u128));
            assert_eq!((from_c(&ga.to_arcis(), cur.0.basis), from_cb(&gb.to_arcis())), (wa, wb), "step {k}");
            assert_eq!((out.liquidated, out.full, out.fee_paid), (wout.liquidated, wout.full, wout.fee_paid));
            if k == 0 { assert!(out.liquidated && !out.full, "first step must be partial"); }
            if k == 1 { assert!(out.liquidated && out.full); }
            cur = (wa, wb);
        }
    }

    /// Short-side partial liquidation (ceil-half of a negative position).
    #[test]
    fn partial_short_matches_spec() {
        let ix = get_instruction("liquidate");
        let p = spec::Params { maintenance_bps: 500, liq_fee: 0, partial_liq: true, ..params(10) };
        let mark = 1_000_000_000u128;
        let (a, b) = spec::deposit(&spec::Account::default(), &spec::Book::default(), 20_000_000);
        let o = spec::Order { side: 1, qty: 100_000_001, collateral: 10_000_001, binding: 0 };
        let (a, b, ok) = spec::open(&a, &b, &o, 0, mark, -7, &p);
        assert!(ok);
        let m = mark * 106 / 100;
        let (wa, wb, wout) = spec::liquidate(&a, &b, m, -7, 1_000_000_000, &p);
        assert!(wout.liquidated && !wout.full);
        let (ga, gb, _gv, out): (Enc<Mxe, Account>, Enc<Mxe, Book>, Enc<Shared, Opening>, LiqPub) =
            ix.eval(&(Mxe::get().from_arcis(to_c(&a)), Mxe::get().from_arcis(to_cb(&b)), view(), a.basis, m, -7i128, 1_000_000_000u64, 500u64, 0u64, true, 4u128));
        assert_eq!((from_c(&ga.to_arcis(), a.basis), from_cb(&gb.to_arcis())), (wa, wb));
        assert_eq!((out.liquidated, out.full, out.fee_paid), (wout.liquidated, wout.full, wout.fee_paid));
        assert_eq!(wa.pos, -50_000_000);
    }
}
