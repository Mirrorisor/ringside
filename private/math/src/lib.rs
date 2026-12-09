//! # Ringside private market: reference maths (plaintext spec)
//!
//! This crate is the single source of truth for the private market's numbers.
//! The Arcis (MPC) circuits in `../encrypted-ixs` evaluate exactly these
//! functions over secret-shared values; their tests compare the compiled
//! circuits against this crate. The fuzz/invariant suite in `tests/` attacks
//! this crate directly.
//!
//! ## Design choices that matter for MPC
//! * **No secret division anywhere.** A position stores `qty` (lots) and the
//!   `entry_mark`, not a USD size and an entry price, so PnL is
//!   `qty * (mark - entry_mark)`: multiplication by a public mark only. Margin
//!   and maintenance checks are cross-multiplied (`a*BPS < b*bps`). The only
//!   divisions are by the public constant 2 (partial liquidation, ceil-half).
//! * **Exact accounting.** All balances are kept in *scaled* units
//!   (`S` = 1e9 scaled units per micro-USDC), so PnL and funding are exact
//!   integers. Rounding happens only at withdrawal, which takes whole
//!   micro-USDC and leaves any dust as a liability of the trader. Nothing ever
//!   rounds in anyone's favour, so there is nothing to farm.
//! * **Solvency by construction.** Every credit to a trader is clamped so that
//!   total trader liabilities never exceed the vault's token balance.
//!
//! ## Units
//! * `qty`: lots (u64, `1..=MAX_QTY`).
//! * `mark`, `entry_mark`: scaled units per lot (`1..=MAX_MARK`); value of a
//!   position at mark = `qty * mark` scaled units.
//! * `funding_index`: cumulative funding in scaled units per lot; a rise means
//!   longs pay (shorts receive). `|index| <= MAX_FUNDING_INDEX`.
//! * token amounts (deposit, withdraw, vault, fees): micro-USDC (u64).

pub const S: i128 = 1_000_000_000;
pub const BPS: i128 = 10_000;
pub const MAX_QTY: u64 = 1 << 44;
pub const MAX_MARK: u128 = 1 << 56;
pub const MAX_FUNDING_INDEX: i128 = 1 << 61;
/// Largest single deposit / withdrawal accepted by the program (micro-USDC, ~1.1e9 USD).
pub const MAX_TRANSFER: u64 = 1 << 50;
pub const MAX_LEVERAGE: u64 = 100;

pub const LONG: u8 = 0;
pub const SHORT: u8 = 1;

/// One trader's private state (stored only as `Enc<Mxe, Account>` on chain:
/// 4 ciphertexts). `pos == 0` means "no open position"; then `collateral` and
/// `basis` are zero.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Account {
    /// Free (withdrawable) collateral, scaled units.
    pub free: i128,
    /// Signed position in lots: > 0 long, < 0 short. `|pos| <= MAX_QTY`.
    pub pos: i128,
    /// Margin locked in the position, scaled units (> 0 while open).
    pub collateral: i128,
    /// `entry_mark - funding_index_at_entry`, scaled units per lot. PnL
    /// (price and funding together) is `pos * ((mark - index) - basis)`, so
    /// one field carries both the entry price and the funding snapshot.
    pub basis: i128,
}

/// Market-wide private aggregates (stored only as `Enc<Mxe, Book>`: 4 ciphertexts).
/// The pool's (LP/insurance) PnL is not stored: it is
/// `vault*S - liabilities - lp_capital*S + fees_paid*S` (all public except
/// `liabilities`), so it is exactly as private as `liabilities`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Book {
    /// Sum over traders of `free + collateral`, scaled.
    pub liabilities: i128,
    /// Open interest per side, lots.
    pub long_qty: i128,
    pub short_qty: i128,
    /// Sum over open positions of `pos * basis`.
    pub sum_pos_basis: i128,
}

/// The trader's encrypted order (`Enc<Shared, Order>`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Order {
    pub side: u8,
    pub qty: u64,
    /// Margin to lock, micro-USDC (taken from `free`).
    pub collateral: u64,
    /// Anti-replay binding (crypto review H-1): `binding_tag(program, market,
    /// account, owner, seq)`. The program passes the expected value in
    /// plaintext; a mismatch forces `ok = false` and changes nothing, so a
    /// replayed or malleated order ciphertext reveals nothing about its fields.
    pub binding: u128,
}

/// Public per-market parameters (plaintext circuit inputs).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Params {
    pub max_leverage: u64,
    pub max_qty: u64,
    /// Coarse public OI cap: at most this many open positions per market, so
    /// open interest per side <= max_positions * max_qty. (Red-team P-1: the
    /// circuit no longer checks a secret OI total against a trader-chosen
    /// size, so `ok` is not an oracle on the book.) Enforced by the program
    /// from the public position count, see `rules::open_allowed`.
    pub max_positions: u64,
    pub maintenance_bps: u64,
    /// Flat liquidation reward paid to the liquidator, micro-USDC.
    pub liq_fee: u64,
    pub partial_liq: bool,
}

/// Public outputs of `liquidate` (the only things revealed).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct LiqOut {
    pub liquidated: bool,
    /// true: the position was fully closed; false with `liquidated`: half closed.
    pub full: bool,
    /// The program pays `liq_fee` from the vault to the liquidator iff true.
    pub fee_paid: bool,
}

#[inline]
fn abs(x: i128) -> i128 {
    if x < 0 { -x } else { x }
}

/// Equity of a position at `mark`, scaled units (may be negative = bad debt).
pub fn equity(a: &Account, mark: u128, index: i128) -> i128 {
    a.collateral + a.pos * ((mark as i128 - index) - a.basis)
}

/// `equity < maintenance`, maintenance = `|pos|*mark*maintenance_bps/BPS`,
/// cross-multiplied (no division).
pub fn is_liquidatable(a: &Account, mark: u128, index: i128, maintenance_bps: u64) -> bool {
    a.pos != 0 && equity(a, mark, index) * BPS < abs(a.pos) * (mark as i128) * (maintenance_bps as i128)
}

/// Add (or with negative `dpos`, remove) lots with a given basis to the book.
fn book_move(b: &mut Book, dpos: i128, basis: i128, long: bool) {
    if long { b.long_qty += dpos } else { b.short_qty -= dpos }
    b.sum_pos_basis += dpos * basis;
}

/// First deposit or top-up. The program checks `0 < amount <= MAX_TRANSFER`
/// and moves the tokens before queueing.
pub fn deposit(a: &Account, b: &Book, amount: u64) -> (Account, Book) {
    let (mut a, mut b) = (*a, *b);
    let x = amount as i128 * S;
    a.free += x;
    b.liabilities += x;
    (a, b)
}

/// Withdraw whole micro-USDC from `free`. `vault` is the vault's token balance
/// before the transfer. Revealed: ok.
pub fn withdraw(a: &Account, b: &Book, amount: u64, vault: u64) -> (Account, Book, bool) {
    let x = amount as i128 * S;
    let ok = amount > 0 && x <= a.free && amount <= vault;
    if !ok {
        return (*a, *b, false);
    }
    let (mut a, mut b) = (*a, *b);
    a.free -= x;
    b.liabilities -= x;
    (a, b, true)
}

/// Open a position at the public mark. Revealed: ok.
pub fn open(a: &Account, b: &Book, o: &Order, expected_binding: u128, mark: u128, index: i128, p: &Params) -> (Account, Book, bool) {
    let col = o.collateral as i128 * S;
    let q = o.qty as i128;
    // `ok` depends only on the order and the trader's own account (plus public
    // inputs), never on other traders' state.
    let ok = o.binding == expected_binding
        && a.pos == 0
        && o.side <= SHORT
        && o.qty > 0
        && o.qty <= p.max_qty
        && o.collateral > 0
        && col <= a.free
        && mark > 0
        && q * (mark as i128) <= col * p.max_leverage as i128;
    if !ok {
        return (*a, *b, false);
    }
    let (mut a, mut b) = (*a, *b);
    let pos = if o.side == LONG { q } else { -q };
    a.free -= col;
    a.pos = pos;
    a.collateral = col;
    a.basis = mark as i128 - index;
    book_move(&mut b, pos, a.basis, o.side == LONG);
    (a, b, true)
}

/// Remove the whole position, crediting `raw` (clamped to `[0, cap]`) to free,
/// where `cap = vault_s - (liabilities - collateral)` keeps liabilities <= vault.
fn settle_full(a: &Account, b: &Book, raw: i128, vault_s: i128) -> (Account, Book) {
    let (mut a, mut b) = (*a, *b);
    let cap = vault_s - (b.liabilities - a.collateral);
    let credit = raw.max(0).min(cap.max(0));
    b.liabilities += credit - a.collateral;
    book_move(&mut b, -a.pos, a.basis, a.pos > 0);
    a.free += credit;
    a.pos = 0;
    a.collateral = 0;
    a.basis = 0;
    (a, b)
}

/// Close the whole position at the public mark. `vault` = vault token balance.
/// A profit the vault cannot cover is clamped (the trader receives at most
/// what keeps `liabilities <= vault`). Revealed: ok.
pub fn close(a: &Account, b: &Book, mark: u128, index: i128, vault: u64) -> (Account, Book, bool) {
    if a.pos == 0 {
        return (*a, *b, false);
    }
    let eq = equity(a, mark, index);
    let (a2, b2) = settle_full(a, b, eq, vault as i128 * S);
    (a2, b2, true)
}

/// Private liquidation. Healthy accounts are returned unchanged and reveal
/// `LiqOut::default()` (all false). Underwater accounts are partially
/// (ceil-half, if enabled and it restores health) or fully closed; the flat fee
/// is charged to the trader's equity first, then the pool.
pub fn liquidate(a: &Account, b: &Book, mark: u128, index: i128, vault: u64, p: &Params) -> (Account, Book, LiqOut) {
    if !is_liquidatable(a, mark, index, p.maintenance_bps) {
        return (*a, *b, LiqOut::default());
    }
    let fee_s = p.liq_fee as i128 * S;
    let vault_s = vault as i128 * S;
    let fee_vault_ok = vault >= p.liq_fee;
    let vault_after_fee_s = if fee_vault_ok { vault_s - fee_s } else { 0 };

    // --- partial: close pc = ceil-half of the lots (same sign as pos), keep the rest.
    if p.partial_liq && abs(a.pos) >= 2 {
        let pc = a.pos - a.pos / 2;
        let realized = pc * ((mark as i128 - index) - a.basis);
        let trader_pnl = realized - fee_s;
        let rest = Account { pos: a.pos - pc, collateral: a.collateral + trader_pnl, ..*a };
        let l_after = b.liabilities + trader_pnl;
        let healthy_after = rest.collateral > 0 && !is_liquidatable(&rest, mark, index, p.maintenance_bps);
        if fee_vault_ok && healthy_after && l_after <= vault_after_fee_s {
            let mut b2 = *b;
            b2.liabilities = l_after;
            book_move(&mut b2, -pc, a.basis, a.pos > 0);
            return (rest, b2, LiqOut { liquidated: true, full: false, fee_paid: true });
        }
    }

    // --- full
    let eq = equity(a, mark, index);
    let fee_ok = fee_vault_ok && vault_after_fee_s >= b.liabilities - a.collateral;
    let (a2, b2) = if fee_ok {
        settle_full(a, b, eq - fee_s, vault_after_fee_s)
    } else {
        settle_full(a, b, eq, vault_s)
    };
    (a2, b2, LiqOut { liquidated: true, full: true, fee_paid: fee_ok })
}

/// Sum of open trader PnL (price + funding) at `mark`, from the aggregates.
pub fn unrealized_trader_pnl(b: &Book, mark: u128, index: i128) -> i128 {
    (b.long_qty - b.short_qty) * (mark as i128 - index) - b.sum_pos_basis
}

/// LP withdrawal check (revealed: ok). Keeps `vault - amount` covering every
/// trader liability plus the traders' net open profit at mark.
pub fn lp_withdraw_ok(b: &Book, mark: u128, index: i128, vault: u64, amount: u64) -> bool {
    let upnl = unrealized_trader_pnl(b, mark, index).max(0);
    amount > 0 && amount <= vault && (vault - amount) as i128 * S >= b.liabilities + upnl
}

/// Public rate limits and coarse limits enforced by the program before it
/// queues an MPC op (red-team RT-04/RT-05/P-1, crypto H-1/M-1). Plain
/// functions so they are unit-tested here and called verbatim by the program.
pub mod rules {
    /// Deposits and withdrawals must be whole multiples of `unit` micro-USDC
    /// (fixed-size escrow buckets: amounts reveal only a bucket count).
    pub fn amount_ok(amount: u64, unit: u64) -> bool {
        unit > 0 && amount > 0 && amount % unit == 0 && amount <= super::MAX_TRANSFER
    }
    /// Coarse public OI cap: a new position is allowed while fewer than
    /// `max_positions` are open.
    pub fn open_allowed(n_open: u64, max_positions: u64) -> bool {
        n_open < max_positions
    }
    /// OI cap sized to the insurance fund (spike verdict): the worst-case
    /// notional of all open positions after this open, `(n_open+1) * max_qty * mark`
    /// (scaled), must not exceed `insurance * S * mult_bps / 10_000`. All public,
    /// so it reveals nothing about individual sizes. `insurance` is the LP's net
    /// capital in micro-USDC (the pool's hidden PnL is not used).
    pub fn oi_within_insurance(n_open: u64, max_qty: u64, mark: u128, insurance: i128, mult_bps: u64) -> bool {
        if insurance <= 0 { return false; }
        let worst = (n_open as u128 + 1).checked_mul(max_qty as u128).and_then(|x| x.checked_mul(mark));
        let limit = (insurance as u128).checked_mul(super::S as u128).and_then(|x| x.checked_mul(mult_bps as u128)).map(|x| x / 10_000);
        match (worst, limit) {
            (Some(w), Some(l)) => w <= l,
            (None, _) => false,
            (Some(_), None) => true,
        }
    }
    /// A market counts as private only with at least `min` open positions;
    /// below that the program publishes `private_ok = false` as a warning.
    pub fn private_ok(n_open: u64, min: u64) -> bool {
        n_open >= min
    }
    /// One liquidation check per account per mark update: repeated "healthy"
    /// answers cannot be farmed at one mark, and every answer is at a mark the
    /// whole market saw (the same bit an honest keeper scan would reveal).
    pub fn liq_check_allowed(mark_slot: u64, last_checked_mark_slot: u64) -> bool {
        mark_slot > last_checked_mark_slot
    }
    /// LP withdrawal checks are an oracle on `liabilities + upnl`; allow one
    /// attempt per `cooldown` slots (1 bit per cooldown).
    pub fn lp_withdraw_allowed(now: u64, last_attempt: u64, cooldown: u64) -> bool {
        last_attempt == 0 || now >= last_attempt.saturating_add(cooldown)
    }
    /// Ops need a fresh mark (RT-04: circuits settle at the mark captured at
    /// queue time, so the mark must be recent when queued).
    pub fn mark_fresh(now: u64, mark_slot: u64, max_age: u64) -> bool {
        mark_slot > 0 && now <= mark_slot.saturating_add(max_age)
    }
    /// A pending op older than `stall_slots` may be cancelled by anyone.
    pub fn cancel_allowed(busy: bool, now: u64, pending_since: u64, stall_slots: u64) -> bool {
        busy && now > pending_since.saturating_add(stall_slots)
    }
    /// Escape mode: MPC has produced no callback for `escape_after` slots
    /// while an op was pending (or was cancelled for stalling).
    pub fn escape_allowed(stalled_since: u64, now: u64, last_callback: u64, escape_after: u64) -> bool {
        stalled_since > 0 && now > last_callback.max(stalled_since).saturating_add(escape_after)
    }
    /// Market parameters sanity: initial margin above maintenance, bounded sizes.
    pub fn params_ok(p: &super::Params) -> bool {
        p.max_leverage >= 1
            && p.max_leverage <= super::MAX_LEVERAGE
            && p.maintenance_bps >= 1
            && p.maintenance_bps * p.max_leverage < 10_000
            && p.max_qty >= 1
            && p.max_qty <= super::MAX_QTY
            && p.max_positions >= 1
    }
    pub fn mark_ok(mark: u128, index: i128) -> bool {
        mark >= 1 && mark <= super::MAX_MARK && index >= -super::MAX_FUNDING_INDEX && index <= super::MAX_FUNDING_INDEX
    }
}

/// Ciphertext / commitment format version. v1 = Arcium 0.16 Rescue-CTR under
/// x25519 (not post-quantum), SHA3-256 commitments.
pub const CT_VERSION: u8 = 1;

/// Commitment to an account's private fields, revealed by every circuit that
/// writes the account and stored next to the ciphertext. The owner also gets
/// the opening (fields + salt) encrypted to their own key, so they can exit
/// without MPC (`escape_claim`). `tag` = `commit_tag(account, seq)`.
///
/// Preimage (80 bytes): free ‖ pos ‖ collateral ‖ salt ‖ tag, each 16-byte
/// little-endian two's complement.
pub fn commitment(a: &Account, salt: u128, tag: u128) -> [u8; 32] {
    use sha3::{Digest, Sha3_256};
    let mut h = Sha3_256::new();
    h.update(a.free.to_le_bytes());
    h.update(a.pos.to_le_bytes());
    h.update(a.collateral.to_le_bytes());
    h.update(salt.to_le_bytes());
    h.update(tag.to_le_bytes());
    h.finalize().into()
}

/// MPC-free exit (crypto review H-4). After the market enters escape mode the
/// owner reveals the opening; the program checks it against the stored
/// commitment and records this claim: free + equity at the frozen mark,
/// floored at 0, in whole micro-USDC (round down).
pub fn escape_claim(a: &Account, mark: u128, index: i128) -> u64 {
    let total = a.free + if a.pos == 0 { 0 } else { equity(a, mark, index).max(0) };
    let micro = total / S;
    if micro > u64::MAX as i128 { u64::MAX } else { micro as u64 }
}

/// Pro-rata escape payout once the claim window has closed: everyone is paid
/// in full if the vault covers all claims, else `claim * vault / total`
/// (floor). Sum of payouts never exceeds `vault`.
pub fn escape_payout(claim: u64, total_claims: u128, vault_at_close: u64) -> u64 {
    if total_claims <= vault_at_close as u128 {
        claim
    } else {
        ((claim as u128) * (vault_at_close as u128) / total_claims) as u64
    }
}

#[cfg(test)]
mod unit {
    use super::*;
    const P: Params = Params { max_leverage: 10, max_qty: MAX_QTY, max_positions: 1000, maintenance_bps: 500, liq_fee: 1_000_000, partial_liq: false };

    #[test]
    fn open_close_round_trip_is_exact() {
        let (a, b) = deposit(&Account::default(), &Book::default(), 100_000_000);
        let mark = 2_000_000_000u128; // 2 micro-USDC per lot
        let o = Order { side: LONG, qty: 100_000_000, collateral: 50_000_000, binding: 9 };
        assert!(!open(&a, &b, &o, 8, mark, 0, &P).2, "wrong binding must fail");
        let (a, b, ok) = open(&a, &b, &o, 9, mark, 0, &P);
        assert!(ok);
        let (a, b, ok) = close(&a, &b, mark * 11 / 10, 0, 1_000_000_000);
        assert!(ok);
        // +10% on 200 USDC notional = +20 USDC
        assert_eq!(a.free, 120_000_000 * S);
                assert_eq!(b.liabilities, a.free);
    }

    #[test]
    fn exact_maintenance_boundary() {
        let mark = 1_000_000_000u128;
        // qty 1e6 lots @ 1 micro = 1 USDC notional... use collateral exactly at maintenance
        let a = Account { free: 0, pos: 1_000_000, collateral: 0, basis: mark as i128 };
        let maint = (a.pos as i128) * (mark as i128) * 500 / BPS;
        let at = Account { collateral: maint, ..a };
        let below = Account { collateral: maint - 1, ..a };
        assert!(!is_liquidatable(&at, mark, 0, 500));
        assert!(is_liquidatable(&below, mark, 0, 500));
    }
}
