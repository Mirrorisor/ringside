//! Exact (arbitrary precision rational) references for the integer maths, so rounding can be
//! measured instead of re-derived with the same integer code.

use num_bigint::BigInt;
use num_integer::Integer;
use num_traits::{Signed, Zero};

/// A rational n / d with d > 0.
#[derive(Clone, Debug)]
pub struct Q {
    pub n: BigInt,
    pub d: BigInt,
}

impl Q {
    pub fn int(v: i128) -> Q {
        Q { n: BigInt::from(v), d: BigInt::from(1) }
    }
    pub fn add(&self, o: &Q) -> Q {
        Q { n: &self.n * &o.d + &o.n * &self.d, d: &self.d * &o.d }
    }
    pub fn neg(&self) -> Q {
        Q { n: -&self.n, d: self.d.clone() }
    }
    pub fn sub(&self, o: &Q) -> Q {
        self.add(&o.neg())
    }
    /// self - integer v, as a rational.
    pub fn minus_int(&self, v: i128) -> Q {
        self.sub(&Q::int(v))
    }
    pub fn is_neg(&self) -> bool {
        self.n.is_negative()
    }
    pub fn is_pos(&self) -> bool {
        self.n.is_positive()
    }
    pub fn is_zero(&self) -> bool {
        self.n.is_zero()
    }
    /// |self| < k (integer).
    pub fn abs_lt(&self, k: i128) -> bool {
        self.n.abs() < BigInt::from(k) * &self.d
    }
    /// self < v
    pub fn lt_int(&self, v: i128) -> bool {
        self.n < BigInt::from(v) * &self.d
    }
    pub fn floor(&self) -> BigInt {
        self.n.div_floor(&self.d)
    }
    pub fn to_f64(&self) -> f64 {
        let f = |b: &BigInt| b.to_string().parse::<f64>().unwrap_or(f64::NAN);
        f(&self.n) / f(&self.d)
    }
}

/// Trader PnL in USDC units: size x (mark / entry - 1), negated for shorts (pnl(), lib.rs:1350).
pub fn pnl(side: u8, size: u64, entry: u128, mark: u128) -> Q {
    if size == 0 {
        return Q::int(0);
    }
    let n = (BigInt::from(mark) - BigInt::from(entry)) * BigInt::from(size);
    let q = Q { n, d: BigInt::from(entry) };
    if side == 0 { q } else { q.neg() }
}

/// Funding owed by the trader (positive = trader pays), funding_owed(), lib.rs:1359.
pub fn funding_owed(side: u8, size: u64, index: i128, snapshot: i128) -> Q {
    let n = BigInt::from(size) * (BigInt::from(index) - BigInt::from(snapshot));
    let q = Q { n, d: BigInt::from(ringside_perps::FUNDING_SCALE) };
    if side == 0 { q } else { q.neg() }
}

/// Exact equity at `mark`: collateral + pnl - funding owed.
pub fn equity(side: u8, size: u64, collateral: u64, entry: u128, mark: u128, index: i128, snapshot: i128) -> Q {
    Q::int(collateral as i128).add(&pnl(side, size, entry, mark)).sub(&funding_owed(side, size, index, snapshot))
}
