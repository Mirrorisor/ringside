//! Pure-function properties of the ZK perps program (`ringside_zk_perps`): funding accrual, the authority mark-move bound, the
//! mark ring, the grace clock, the price band and range grid the client builds, Pyth price conversion, the payout cap, and the
//! fixed account layouts the client and keeper read. Case counts: `PROPTEST_CASES` (default 10_000 here).

use anchor_lang::{AccountDeserialize, AccountSerialize, Discriminator, Space};
use proptest::prelude::*;
use ringside_zk_perps as zk;
use zk::{MarkEntry, Status, ZkAccount, ZkMarket, ZkMarketExt, INDEX_MAX, KEYS_FINGERPRINT, PROOF_VERSION, INSURANCE_TOPUP_KEEP_REWARDS, MARK_RING_LEN, PRICE_BITS};

fn cases() -> u32 {
    std::env::var("PROPTEST_CASES").ok().and_then(|v| v.parse().ok()).unwrap_or(10_000)
}
fn cfg() -> ProptestConfig {
    ProptestConfig { cases: cases(), max_shrink_iters: 20_000, max_global_rejects: 10_000_000, ..ProptestConfig::default() }
}

/// A zeroed account of type `T`, as the program creates it (discriminator then zeros).
fn zeroed<T: AccountDeserialize + Discriminator + Space>() -> T {
    let mut raw = T::DISCRIMINATOR.to_vec();
    raw.extend(vec![0u8; T::INIT_SPACE]);
    T::try_deserialize(&mut &raw[..]).unwrap()
}
fn serialized<T: AccountSerialize>(v: &T) -> Vec<u8> {
    let mut out = Vec::new();
    v.try_serialize(&mut out).unwrap();
    out
}

/// Q64 prices the program accepts: 1 <= p < 2^96. Realistic marks are near 2^64 (1 USD); this covers 2^40..2^95.
fn price() -> impl Strategy<Value = u128> {
    (40u32..95, any::<u64>()).prop_map(|(e, m)| (1u128 << e) + (m as u128 % (1u128 << e)))
}

fn market(rate: u128, max_rate: u128, index: u128, ts: i64) -> ZkMarket {
    let mut m: ZkMarket = zeroed();
    m.rate_per_hour = rate;
    m.max_rate_per_hour = max_rate;
    m.funding_index = index;
    m.last_funding_ts = ts;
    m
}

proptest! {
    #![proptest_config(cfg())]

    /// The funding index never decreases, never passes INDEX_MAX, and its clock never goes back, whatever order of times it sees.
    #[test]
    fn funding_index_is_monotone_and_bounded(
        rate in 0u128..(1u128 << 70), max_rate in 0u128..(1u128 << 70), start in 0u128..INDEX_MAX,
        steps in prop::collection::vec(-100_000i64..10_000_000, 1..40),
    ) {
        let mut m = market(rate, max_rate, start, 1_700_000_000);
        let mut now = 1_700_000_000i64;
        for dt in steps {
            now = now.saturating_add(dt);
            let (i0, t0) = (m.funding_index, m.last_funding_ts);
            zk::accrue_funding(&mut m, now).unwrap();
            prop_assert!(m.funding_index >= i0 && m.funding_index <= INDEX_MAX);
            prop_assert!(m.last_funding_ts >= t0);
        }
    }

    /// Splitting an accrual in two charges at most one unit less than one accrual over the whole span, and never more:
    /// a zero step keeps the clock (so its remainder carries), a non-zero step drops a remainder below one unit.
    #[test]
    fn funding_split_loses_at_most_one_unit_per_cut(
        rate in 0u128..(1u128 << 60), start in 0u128..(1u128 << 70), cuts in prop::collection::vec(1i64..2_000_000, 1..20),
    ) {
        let t0 = 1_700_000_000i64;
        let mut split = market(rate, u128::MAX, start, t0);
        let mut now = t0;
        for c in &cuts {
            now += c;
            zk::accrue_funding(&mut split, now).unwrap();
        }
        let mut whole = market(rate, u128::MAX, start, t0);
        zk::accrue_funding(&mut whole, now).unwrap();
        prop_assert!(split.funding_index <= whole.funding_index);
        prop_assert!(whole.funding_index - split.funding_index <= cuts.len() as u128 - 1);
    }

    /// The rate used is capped at max_rate_per_hour: one hour adds exactly min(rate, max) (below the index limit).
    #[test]
    fn funding_rate_is_capped(rate in 0u128..(1u128 << 60), max_rate in 0u128..(1u128 << 60)) {
        let mut m = market(rate, max_rate, 0, 0);
        zk::accrue_funding(&mut m, 3600).unwrap();
        prop_assert_eq!(m.funding_index, rate.min(max_rate));
    }

    /// OC-04: an unchanged mark is always accepted; in the same slot (or with the clock behind) no change is accepted.
    #[test]
    fn mark_move_same_slot_and_unchanged(old in price(), new in price(), old_slot in 0u64..1_000_000, back in 0u64..1_000) {
        prop_assert!(zk::check_mark_move(old, old_slot, old, old_slot.saturating_sub(back)).is_ok());
        prop_assume!(new != old);
        prop_assert!(zk::check_mark_move(old, old_slot, new, old_slot.saturating_sub(back)).is_err());
    }

    /// OC-04: after 20 slots or more the cap is 20%: a move of floor(old/5) passes and one unit more fails (moves of one unit
    /// always pass once a slot has passed).
    #[test]
    fn mark_move_caps_at_twenty_percent(old in price(), slots in 20u64..10_000, up in any::<bool>()) {
        let d = old / 5;
        let at = |d: u128| if up { old + d } else { old - d };
        prop_assert!(zk::check_mark_move(old, 0, at(d), slots).is_ok());
        prop_assert!(zk::check_mark_move(old, 0, at(d + 1), slots).is_err());
        prop_assert!(zk::check_mark_move(old, 0, at(1), 1).is_ok());
    }

    /// OC-04: the allowed move only grows with elapsed slots and shrinks with the size of the move.
    #[test]
    fn mark_move_is_monotone(old in price(), d in 0u128..(1u128 << 90), e in 1u64..40) {
        prop_assume!(d < old);
        let new = old - d;
        if zk::check_mark_move(old, 0, new, e).is_ok() {
            prop_assert!(zk::check_mark_move(old, 0, new, e + 1).is_ok());
            prop_assert!(zk::check_mark_move(old, 0, old - d / 2, e).is_ok());
        }
    }

    /// The mark ring keeps the latest entry as `last_mark`, only appends strictly later slots, and the entries it holds are the
    /// last min(n, 64) postings in slot order.
    #[test]
    fn mark_ring_keeps_the_latest_postings_in_order(posts in prop::collection::vec((0u64..5, price()), 1..200)) {
        let mut ext: ZkMarketExt = zeroed();
        let mut slot = 1u64;
        let mut accepted: Vec<MarkEntry> = Vec::new();
        for (gap, q) in posts {
            slot += gap;
            let before = (ext.mark_seq, ext.marks);
            let appended = ext.push_mark(slot, q);
            prop_assert_eq!(appended, accepted.last().is_none_or(|e| slot > e.slot));
            if appended {
                accepted.push(MarkEntry { slot, q64: q });
            } else {
                prop_assert_eq!((ext.mark_seq, ext.marks), before);
            }
            prop_assert_eq!(ext.last_mark(), accepted.last().copied());
        }
        let n = accepted.len().min(MARK_RING_LEN);
        let held: Vec<MarkEntry> = (0..n as u64).map(|k| ext.marks[((ext.mark_seq - n as u64 + k) % MARK_RING_LEN as u64) as usize]).collect();
        prop_assert_eq!(&held[..], &accepted[accepted.len() - n..]);
    }

    /// The grace clock: an in-range, unexpired observation stops it (all three fields 0); an out-of-range one starts it at a
    /// non-zero slot with a non-zero source time, and later out-of-range observations without a gap leave its start alone.
    #[test]
    fn grace_clock_starts_once_and_resets_in_range(
        lo in price(), width in 1u128..(1u128 << 60), below in any::<bool>(), slot in 0u64..1_000_000, max_age in 1u64..1_000,
        later in prop::collection::vec(0u64..1_000, 1..10), src in 0i64..2_000_000_000,
    ) {
        let hi = lo.saturating_add(width).min((1u128 << PRICE_BITS) - 1);
        prop_assume!(lo > 1 && hi > lo);
        let mut a: ZkAccount = zeroed();
        (a.lo, a.hi, a.range_expiry) = (lo, hi, i64::MAX);
        let out = if below { lo - 1 } else { hi + 1 };
        a.observe_range(out, slot, max_age, slot, 0, src);
        prop_assert!(a.out_of_range_since >= 1 && a.oor_since_src() >= 1 && a.oor_price_slot == slot);
        let (since, since_src) = (a.out_of_range_since, a.close_index);
        let mut s = slot;
        for step in later {
            let step = step.min(max_age);
            s += step;
            a.observe_range(out, s, max_age, s, 0, src + 1);
            prop_assert_eq!((a.out_of_range_since, a.close_index), (since, since_src), "no gap: the clock keeps its start");
        }
        a.observe_range(lo, s + 1, max_age, s + 1, 0, src);
        prop_assert_eq!((a.out_of_range_since, a.oor_price_slot, a.close_index), (0, 0, 0));
        // The edges are inside the range.
        prop_assert!(!a.out_of_range(lo, 0) && !a.out_of_range(hi, 0));
    }

    /// A clock started by the range expiring records a source time no earlier than the expiry.
    #[test]
    fn expiry_clock_never_predates_the_expiry(expiry in 1i64..2_000_000_000, late in 1i64..1_000_000, src in 0i64..2_000_000_000) {
        let mut a: ZkAccount = zeroed();
        (a.lo, a.hi, a.range_expiry) = (10, 1_000, expiry);
        a.observe_range(500, 7, 100, 7, expiry + late, src);
        prop_assert!(a.out_of_range_since == 7 && a.oor_since_src() >= expiry);
    }

    /// The band the client builds from an anchor price (floored `a*(1e4-b)/1e4`, `a*(1e4+b)/1e4`) is accepted at that anchor,
    /// and at any mark within half the band's half-width of it, while a mark outside the band never is.
    #[test]
    fn client_band_is_accepted(a in price(), b in 1u16..2_000, off in 0u128..9_000) {
        let (down, up) = (10_000 - b as u128, 10_000 + b as u128);
        let (lo, hi) = (a * down / 10_000, a * up / 10_000);
        prop_assume!(hi < (1u128 << PRICE_BITS));
        prop_assert!(zk::band_near(b, lo, hi, a));
        // a mark up to 90% of half the half-width below the anchor (the allowance is measured against the mark)
        let mark = a - a * b as u128 / 20_000 * off / 10_000;
        prop_assert!(zk::band_near(b, lo, hi, mark));
        prop_assert!(!zk::band_near(b, lo, hi, lo - 1) && !zk::band_near(b, lo, hi, hi + 1));
        prop_assert!(zk::within_band(b, a, lo) && zk::within_band(b, a, hi) && zk::within_band(b, a, a));
        prop_assert!(!zk::within_band(b, a, lo - 1) && !zk::within_band(b, a, hi + 1));
    }

    /// A range of one of the market's widths, centred on the mark as the client builds it, is on the grid.
    #[test]
    fn client_range_is_on_the_grid(mark in price(), pick in 0usize..3) {
        let widths = [1500u16, 2500, 4000];
        let w = widths[pick] as u128;
        let (lo, hi) = (mark * (10_000 - w) / 10_000, mark * (10_000 + w) / 10_000);
        prop_assume!(hi < (1u128 << PRICE_BITS));
        prop_assert!(zk::range_on_grid(&widths, lo, hi, mark));
        prop_assert!(!zk::range_on_grid(&widths, hi, lo, mark), "reversed bounds are refused");
    }

    /// Pyth prices: `price x 10^exp` as Q64, defined exactly when the price is positive and the result is in [1, 2^96)
    /// (floored for negative exponents), and monotone in the price.
    #[test]
    fn pyth_prices_convert_exactly(p in any::<i64>(), q in any::<i64>(), exp in -18i32..=6) {
        let expected = |p: i64| -> Option<u128> {
            if p <= 0 { return None; }
            let v = if exp < 0 {
                ((p as u128) << 64) / 10u128.pow(exp.unsigned_abs())
            } else {
                let whole = (p as u128).checked_mul(10u128.pow(exp as u32))?;
                if whole >= 1u128 << (PRICE_BITS - 64) { return None; }
                whole << 64
            };
            (v >= 1 && v < (1u128 << PRICE_BITS)).then_some(v)
        };
        prop_assert_eq!(zk::pyth_q64(p, exp), expected(p));
        if let (Some(a), Some(b)) = (zk::pyth_q64(p.min(q), exp), zk::pyth_q64(p.max(q), exp)) {
            prop_assert!(a <= b);
        }
    }

    /// ZKP-09 insurance moves value only between `lp_capital` and `insurance`: a top-up or a repayment keeps their sum, a top-up
    /// never lifts LP capital past the reserve nor leaves insurance below its keep (10 keeper rewards), a repayment never takes LP
    /// capital below the reserve nor repays more than was lent, and a repayment right after a top-up repays nothing.
    #[test]
    fn insurance_moves_conserve_value(
        lp in 0u64..(1u64 << 50), ins in 0u64..(1u64 << 50), reward in 0u64..(1u64 << 30), reserve in 0u128..(1u128 << 51), lent in 0u64..(1u64 << 50),
    ) {
        let mut m: ZkMarket = zeroed();
        (m.lp_capital, m.insurance, m.keeper_reward, m.liable_payout_total) = (lp, ins, reward, reserve);
        let mut ext: ZkMarketExt = zeroed();
        ext.ins_lent = lent;
        let sum = m.lp_capital as u128 + m.insurance as u128;

        let d = zk::top_up(&mut m, &mut ext).unwrap();
        prop_assert_eq!(m.lp_capital as u128 + m.insurance as u128, sum);
        prop_assert_eq!(ext.ins_lent, lent + d);
        if d > 0 {
            prop_assert!(m.lp_capital as u128 <= reserve.max(lp as u128), "top-up past the reserve");
            prop_assert!(m.insurance >= INSURANCE_TOPUP_KEEP_REWARDS.saturating_mul(reward).min(ins), "top-up below the keep");
            // Right after a top-up the LP capital is at or under the reserve, so nothing is repaid.
            let (lp1, ins1, lent1) = (m.lp_capital, m.insurance, ext.ins_lent);
            prop_assert_eq!(zk::repay(&mut m, &mut ext), 0);
            prop_assert_eq!((m.lp_capital, m.insurance, ext.ins_lent), (lp1, ins1, lent1));
        }

        let (lp2, lent2) = (m.lp_capital, ext.ins_lent);
        let r = zk::repay(&mut m, &mut ext);
        prop_assert_eq!(m.lp_capital as u128 + m.insurance as u128, sum, "repay conserves (no saturation at these sizes)");
        prop_assert!(r <= lent2 && ext.ins_lent == lent2 - r);
        prop_assert!(m.lp_capital as u128 >= reserve.min(lp2 as u128), "repay took LP capital below the reserve");
    }

    /// A sweep never takes insurance below its floor, and moves at most half of what is above it.
    #[test]
    fn insurance_sweep_respects_the_floor(ins in 0u64..(1u64 << 50), reward in 0u64..(1u64 << 30), floor_reward in 0u64..(1u64 << 30), tiers in 0u128..(1u128 << 60)) {
        let mut m: ZkMarket = zeroed();
        (m.insurance, m.keeper_reward, m.liable_tier_total) = (ins, reward, tiers);
        let floor = zk::insurance_floor(&m, floor_reward);
        let cap = zk::sweep_cap(&m, floor_reward);
        prop_assert!(cap as u128 * 2 <= (ins as u128).saturating_sub(floor));
        prop_assert!(ins as u128 - cap as u128 >= floor.min(ins as u128));
        // Lowering the current reward never lowers the floor below the proposal-time reward's.
        let mut lower = m.clone();
        lower.keeper_reward = 0;
        prop_assert!(zk::insurance_floor(&lower, floor_reward) >= zk::insurance_floor(&lower, 0));
    }

    /// F-Z3: the payout cap is exactly p <= collateral * max_payout_mult, with no overflow at the extremes.
    #[test]
    fn payout_cap_is_exact(p in any::<u64>(), c in any::<u64>(), m in any::<u16>()) {
        prop_assert_eq!(zk::payout_within_cap(p, c, m), (p as u128) <= (c as u128) * (m as u128));
    }

    /// The extension keeps its size and the byte offsets the client reads (CR-04 pending authority at 1625..1657, CR-05 paused at
    /// 1657), and round-trips any field values.
    #[test]
    fn market_ext_layout_round_trips(key in any::<[u8; 32]>(), paused in any::<bool>(), seq in any::<u64>(), reward in any::<u64>(), slot in any::<u64>(), q in any::<u128>()) {
        let mut e: ZkMarketExt = zeroed();
        e.pending_authority = anchor_lang::prelude::Pubkey::new_from_array(key);
        e.paused = paused;
        e.mark_seq = seq;
        e.sweep_floor_reward = reward;
        e.marks[MARK_RING_LEN - 1] = MarkEntry { slot, q64: q };
        let raw = serialized(&e);
        prop_assert_eq!(raw.len(), 8 + 1736);
        prop_assert_eq!(&raw[1625..1657], &key[..]);
        prop_assert_eq!(raw[1657], paused as u8);
        prop_assert!(raw[1658..].iter().all(|b| *b == 0), "reserved bytes stay zero");
        let back = ZkMarketExt::try_deserialize(&mut &raw[..]).unwrap();
        prop_assert_eq!(serialized(&back), raw);
    }

    /// ZkAccount and ZkMarket keep the sizes the client and keeper decode (8 + 555 and 8 + 449) for any field values. The proof
    /// version is byte 435, right after the fields the first devnet program id had, then the key fingerprint, the opener and the creation slot; the
    /// last 71 bytes stay zero.
    #[test]
    fn account_and_market_sizes_are_fixed(c in any::<u64>(), lo in any::<u128>(), hi in any::<u128>(), idx in any::<u128>(), seq in any::<u64>(), version in prop_oneof![Just(PROOF_VERSION), any::<u8>()], keys in prop_oneof![Just(KEYS_FINGERPRINT), any::<[u8; 8]>()], session in any::<[u8; 32]>(), slot in any::<u64>(), born in any::<u64>()) {
        let mut a: ZkAccount = zeroed();
        (a.collateral, a.lo, a.hi, a.close_index, a.seq) = (c, lo, hi, idx, seq);
        (a.proof_version, a.keys_fingerprint) = (version, keys);
        (a.opener_created_slot, a.created_slot) = (slot, born);
        a.opener_session = anchor_lang::prelude::Pubkey::new_from_array(session);
        let raw = serialized(&a);
        prop_assert_eq!(raw.len(), 8 + 555);
        prop_assert_eq!(raw[435], version);
        prop_assert_eq!(&raw[436..444], &keys[..]);
        prop_assert_eq!(&raw[444..476], &session[..]);
        prop_assert_eq!(&raw[476..484], &slot.to_le_bytes()[..]);
        prop_assert_eq!(&raw[484..492], &born.to_le_bytes()[..]);
        prop_assert!(raw[492..].iter().all(|b| *b == 0), "reserved bytes stay zero");
        let current = version == PROOF_VERSION && keys == KEYS_FINGERPRINT;
        prop_assert_eq!(a.proof_outdated(), !current);
        prop_assert_eq!(a.require_current_proof().is_err(), !current);
        prop_assert_eq!(serialized(&ZkAccount::try_deserialize(&mut &raw[..]).unwrap()), raw);
        let mut m: ZkMarket = zeroed();
        (m.funding_index, m.mark_q64, m.mark_slot) = (idx, hi, seq);
        let raw = serialized(&m);
        prop_assert_eq!(raw.len(), 8 + 449);
        prop_assert_eq!(serialized(&ZkMarket::try_deserialize(&mut &raw[..]).unwrap()), raw);
    }
}

// ---- outdated positions: a model of one market with many accounts ----

const T0: i64 = 1_800_000_000;
const STATUSES: [Status; 6] = [Status::PendingOpen, Status::Open, Status::PendingClose, Status::Closed, Status::Forfeited, Status::Done];

/// One market with its accounts and the vault's token balance. Refunds, the insurance loan and `release` are the program's own
/// functions; the token transfers are the model's.
struct Model {
    m: ZkMarket,
    ext: ZkMarketExt,
    accounts: Vec<ZkAccount>,
    vault: u128,
    /// What left the vault for each account's owner.
    paid: Vec<u64>,
    /// LP capital less what insurance lent it.
    lp_own: i128,
}

fn escrow(a: &ZkAccount) -> u128 {
    match a.status {
        Status::Done => 0,
        Status::PendingOpen => a.tier(),
        _ => a.collateral as u128,
    }
}

impl Model {
    fn check(&self) -> Result<(), TestCaseError> {
        let m = &self.m;
        let live: Vec<&ZkAccount> = self.accounts.iter().filter(|a| a.status != Status::Done).collect();
        let held: u128 = live.iter().map(|a| escrow(a)).sum();
        prop_assert_eq!(self.vault, m.lp_capital as u128 + m.insurance as u128 + held, "INV-Z1");
        prop_assert!(m.lp_capital as u128 >= m.liable_payout_total, "INV-Z1b");
        prop_assert_eq!(m.liable_accounts as usize, live.len());
        prop_assert_eq!(m.liable_tier_total, live.iter().map(|a| a.tier()).sum::<u128>());
        prop_assert_eq!(m.liable_payout_total, live.iter().map(|a| a.max_liability()).sum::<u128>());
        prop_assert_eq!(m.open_accounts as usize, live.iter().filter(|a| matches!(a.status, Status::Open | Status::PendingClose)).count());
        prop_assert_eq!(m.lp_capital as i128 - self.ext.ins_lent as i128, self.lp_own, "the LP's own capital changes only by a current account's end");
        Ok(())
    }
}

#[derive(Clone, Debug)]
enum Op {
    /// `refund_outdated` on account `i` at `T0 + at`.
    Refund { i: usize, by_owner: bool, at: i64 },
    /// `sweep_unclaimed` on account `i`, long after every window.
    Sweep { i: usize },
    /// An upgrade: account `i`'s keys, or its version alone, stop being the program's.
    Outdate { i: usize, keys: bool },
    TopUp,
    Repay,
}

fn op() -> impl Strategy<Value = Op> {
    let i = 0usize..8;
    prop_oneof![
        6 => (i.clone(), any::<bool>(), 0i64..6_000_000).prop_map(|(i, by_owner, at)| Op::Refund { i, by_owner, at }),
        2 => i.clone().prop_map(|i| Op::Sweep { i }),
        2 => (i, any::<bool>()).prop_map(|(i, keys)| Op::Outdate { i, keys }),
        1 => Just(Op::TopUp),
        1 => Just(Op::Repay),
    ]
}

/// The fields of a stored account the refund rules read (`ZkAccount` has no `Debug`, which a failing case needs).
#[derive(Clone, Debug)]
struct Spec {
    status: Status,
    collateral: u64,
    fee: u64,
    mult: u16,
    bps: u16,
    version: u8,
    keys: [u8; 8],
    claim: i64,
    settle: i64,
    closed: i64,
    expiry: i64,
}

impl Spec {
    fn build(&self) -> ZkAccount {
        let mut a: ZkAccount = zeroed();
        a.status = self.status;
        (a.collateral, a.open_fee_paid, a.max_payout_mult, a.forfeit_penalty_bps) = (self.collateral, self.fee, self.mult, self.bps);
        (a.claim_window_secs, a.settle_window_secs) = (self.claim, self.settle);
        (a.closed_ts, a.range_expiry, a.proof_version) = (T0 + self.closed, T0 + self.expiry, self.version);
        a.keys_fingerprint = self.keys;
        a.close_mark_q64 = 77;
        a
    }
}

prop_compose! {
    fn account()(
        status in 0usize..6, collateral in 0u64..(1u64 << 48), fee in 0u64..(1u64 << 32), mult in 1u16..100, bps in 0u16..=10_000,
        version in prop_oneof![3 => Just(PROOF_VERSION), 1 => any::<u8>()], keys in prop_oneof![3 => Just(KEYS_FINGERPRINT), 1 => any::<[u8; 8]>()], claim in 1i64..3_000_000, settle in 1i64..3_000_000,
        closed in 0i64..100_000, expiry in 0i64..100_000,
    ) -> Spec {
        Spec { status: STATUSES[status], collateral, fee, mult, bps, version, keys, claim, settle, closed, expiry }
    }
}

proptest! {
    #![proptest_config(cfg())]

    /// Any order of refunds (by the owner or a stranger, early or late), sweeps, upgrades and insurance moves over accounts in every
    /// status: the vault identity, the reserve and every counter hold after each step; an outdated account's escrow leaves only as its
    /// owner's refund, of the amount its state fixes, once; a current account is never refunded.
    #[test]
    fn outdated_refunds_keep_the_books(
        accounts in prop::collection::vec(account(), 1..8), spare in 0u64..(1u64 << 40), insurance in 0u64..(1u64 << 40), lent in 0u64..(1u64 << 40),
        reward in 0u64..(1u64 << 20), ops in prop::collection::vec(op(), 1..40),
    ) {
        let accounts: Vec<ZkAccount> = accounts.iter().map(Spec::build).collect();
        let mut m: ZkMarket = zeroed();
        for a in accounts.iter().filter(|a| a.status != Status::Done) {
            m.liable_accounts += 1;
            m.liable_tier_total += a.tier();
            m.liable_payout_total += a.max_liability();
            m.open_accounts += u32::from(matches!(a.status, Status::Open | Status::PendingClose));
        }
        m.lp_capital = m.liable_payout_total as u64 + spare;
        (m.insurance, m.keeper_reward) = (insurance, reward);
        let mut ext: ZkMarketExt = zeroed();
        ext.ins_lent = lent.min(m.lp_capital);
        let vault = m.lp_capital as u128 + insurance as u128 + accounts.iter().map(escrow).sum::<u128>();
        let lp_own = m.lp_capital as i128 - ext.ins_lent as i128;
        let paid = vec![0; accounts.len()];
        let mut w = Model { m, ext, accounts, vault, paid, lp_own };
        w.check()?;

        for op in ops {
            match op {
                Op::Refund { i, by_owner, at } => {
                    let i = i % w.accounts.len();
                    let (before, m0) = (w.accounts[i].clone(), serialized(&w.m));
                    let (outdated, status, now) = (before.proof_outdated(), before.status, T0 + at);
                    let penalty = if status == Status::Forfeited {
                        (before.tier() * before.forfeit_penalty_bps as u128 / 10_000).min(before.collateral as u128) as u64
                    } else { 0 };
                    let early = !by_owner && match status {
                        Status::PendingOpen => false,
                        Status::Open => now <= before.range_expiry + before.claim_window_secs,
                        Status::Forfeited => now <= before.closed_ts + before.claim_window_secs,
                        _ => now <= before.closed_ts + before.claim_window_secs.max(before.settle_window_secs),
                    };
                    match w.m.end_outdated(&mut w.accounts[i], by_owner, now) {
                        Ok(refund) => {
                            prop_assert!(outdated && status != Status::Done && !early);
                            prop_assert_eq!(refund as u128 + penalty as u128, escrow(&before), "the whole escrow, less the recorded penalty");
                            prop_assert_eq!(w.paid[i], 0, "refunded once");
                            prop_assert_eq!((w.accounts[i].status, w.accounts[i].close_mark_q64), (Status::Done, 0));
                            w.paid[i] = refund;
                            w.vault -= refund as u128;
                        }
                        Err(_) => {
                            prop_assert!(!outdated || status == Status::Done || early);
                            prop_assert_eq!(serialized(&w.m), m0, "a refusal changes nothing");
                            prop_assert_eq!(serialized(&w.accounts[i]), serialized(&before));
                        }
                    }
                }
                Op::Sweep { i } => {
                    let i = i % w.accounts.len();
                    let a = &mut w.accounts[i];
                    // What the instruction does, behind the program's own guard.
                    if a.require_current_proof().is_ok() && matches!(a.status, Status::Closed | Status::Forfeited) {
                        w.m.lp_capital += a.collateral;
                        w.lp_own += a.collateral as i128;
                        w.m.release(a.max_liability(), a.tier()).unwrap();
                        a.status = Status::Done;
                    }
                }
                Op::Outdate { i, keys } => {
                    let i = i % w.accounts.len();
                    if keys {
                        w.accounts[i].keys_fingerprint[0] ^= 1;
                    } else {
                        w.accounts[i].proof_version = PROOF_VERSION.wrapping_add(1);
                    }
                }
                Op::TopUp => { zk::top_up(&mut w.m, &mut w.ext).unwrap(); }
                Op::Repay => { zk::repay(&mut w.m, &mut w.ext); }
            }
            w.check()?;
        }
        // Whatever is still outdated can be ended by its owner now, and once nothing is liable the loan is repaid as far as the capital goes.
        for i in 0..w.accounts.len() {
            w.accounts[i].proof_version = 0;
            if w.accounts[i].status != Status::Done {
                let refund = w.m.end_outdated(&mut w.accounts[i], true, T0).unwrap();
                w.vault -= refund as u128;
                w.check()?;
            }
        }
        prop_assert_eq!((w.m.open_accounts, w.m.liable_accounts, w.m.liable_tier_total, w.m.liable_payout_total), (0, 0, 0, 0));
        zk::repay(&mut w.m, &mut w.ext);
        prop_assert!(w.ext.ins_lent == 0 || w.m.lp_capital == 0);
        w.check()?;
    }

    /// The windows never overflow, and the owner is never held to one.
    #[test]
    fn a_refund_deadline_never_wraps(spec in account(), window in any::<i64>(), ts in any::<i64>(), far in any::<i64>(), near in prop::option::of(-2i64..=2)) {
        let mut a = spec.build();
        let now = near.map_or(far, |off| ts.saturating_add(window).saturating_add(off));
        prop_assume!(a.status != Status::Done && window > 0 && ts >= 0);
        (a.claim_window_secs, a.settle_window_secs, a.closed_ts, a.range_expiry, a.proof_version) = (window, 1, ts, ts, 0);
        let mut m: ZkMarket = zeroed();
        (m.open_accounts, m.liable_accounts, m.liable_tier_total, m.liable_payout_total) = (1, 1, a.tier(), a.max_liability());
        let late = a.status == Status::PendingOpen || now as i128 > ts as i128 + window as i128;
        prop_assert_eq!(m.clone().end_outdated(&mut a.clone(), false, now).is_ok(), late);
        prop_assert!(m.end_outdated(&mut a, true, now).is_ok());
    }
}
