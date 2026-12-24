//! Deterministic close fills: a pending close is filled at the first price its source published after the request, whoever fills it
//! and whenever, as a pending open is. Authority markets read the mark ring; Pyth markets read the first update after the request.

mod zk_common;

const FEED: [u8; 32] = [0xe6; 32];
const T0: i64 = 1_800_000_000;
const A: u128 = TEST_MARK_Q64;
use zk_common::*;

use ringside_perps::pyth;
use ringside_zk_perps as zk;
use solana_sdk::{account::{Account, AccountSharedData}, compute_budget::ComputeBudgetInstruction, instruction::{AccountMeta, Instruction}, pubkey::Pubkey, signature::Signer};
use zk::testing::{test_params, TEST_MARKET_ID, TEST_MARK_Q64};
use zk::{PriceSource, Status, ZkError};

/// A Full-verification PriceUpdateV2 for `FEED` at $1.00000000 (Q64 1 << 64), 0.1% confidence.
fn update(publish_time: i64, posted_slot: u64) -> Vec<u8> {
    update_at(100_000_000, publish_time, posted_slot)
}

/// The same at `price` (8 decimals).
fn update_at(price: i64, publish_time: i64, posted_slot: u64) -> Vec<u8> {
    let mut d = pyth::PRICE_UPDATE_V2_DISC.to_vec();
    d.extend([0u8; 32]);
    d.push(1);
    d.extend(FEED);
    d.extend(price.to_le_bytes());
    d.extend(100_000u64.to_le_bytes());
    d.extend((-8i32).to_le_bytes());
    d.extend(publish_time.to_le_bytes());
    d.extend((publish_time - 1).to_le_bytes());
    d.extend(price.to_le_bytes());
    d.extend(100_000u64.to_le_bytes());
    d.extend(posted_slot.to_le_bytes());
    d.push(0);
    d
}

/// Any PriceUpdateV2: `prev` is the previous update's publish time, `full` = Full verification (Partial otherwise).
fn raw_update(feed: [u8; 32], price: i64, conf: u64, publish_time: i64, prev: i64, full: bool) -> Vec<u8> {
    let mut d = pyth::PRICE_UPDATE_V2_DISC.to_vec();
    d.extend([0u8; 32]);
    d.push(u8::from(full));
    d.extend(feed);
    d.extend(price.to_le_bytes());
    d.extend(conf.to_le_bytes());
    d.extend((-8i32).to_le_bytes());
    d.extend(publish_time.to_le_bytes());
    d.extend(prev.to_le_bytes());
    d.extend(price.to_le_bytes());
    d.extend(conf.to_le_bytes());
    d.extend(0u64.to_le_bytes());
    d.push(0);
    d
}

/// $1.00 at 0.1% confidence, published at `publish` after an update at `prev`.
fn chained(publish: i64, prev: i64) -> Vec<u8> {
    raw_update(FEED, 100_000_000, 100_000, publish, prev, true)
}

fn feed_key() -> Pubkey {
    pyth::feed_account(0, &FEED)
}

impl Env {
    /// Writes an update to `key` (owned by the Pyth receiver), as a push would.
    fn post_to(&mut self, key: Pubkey, publish_time: i64, posted_slot: u64) {
        let acc = Account { lamports: 10_000_000, data: update(publish_time, posted_slot), owner: pyth::RECEIVER, executable: false, rent_epoch: u64::MAX };
        self.ctx.set_account(&key, &AccountSharedData::from(acc));
    }

    async fn post(&mut self, publish_time: i64) {
        let slot = self.slot().await;
        self.post_to(feed_key(), publish_time, slot);
    }

    /// Writes raw update bytes to `key`, owned by the Pyth receiver (a push, or a historical update a filler posted).
    /// The update is stamped as posted in the current slot.
    async fn inject(&mut self, key: Pubkey, mut data: Vec<u8>) {
        let slot = self.slot().await;
        data[125..133].copy_from_slice(&slot.to_le_bytes());
        let acc = Account { lamports: 10_000_000, data, owner: pyth::RECEIVER, executable: false, rent_epoch: u64::MAX };
        self.ctx.set_account(&key, &AccountSharedData::from(acc));
    }

    /// Requests account 1 against the feed account as it stands.
    async fn pyth_request(&mut self) {
        let f = open_fixture("open_long_ok");
        let o = self.owner.insecure_clone();
        let ix = priced(self.request_ix(1, &f, TIER), feed_key());
        self.send(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix], &[&o]).await.unwrap();
    }

    async fn fill_with(&mut self, key: Pubkey) -> Result<(), solana_program_test::BanksClientError> {
        let ix = priced(self.fill_ix(1), key);
        self.send(&[ix], &[]).await
    }

    async fn assert_full_refund(&mut self) {
        let a = self.account(1).await;
        assert_eq!((a.status, a.close_mark_q64), (Status::Done, 0));
        assert_eq!(self.token_balance(self.owner_usdc).await, 10_000 * USDC, "the whole tier, open fee included");
        let m = self.market().await;
        assert_eq!((m.liable_accounts, m.open_accounts, m.insurance), (0, 0, 0));
    }

    /// Posts a price other than $1 to the feed account.
    async fn post_price(&mut self, price: i64, publish_time: i64) {
        let slot = self.slot().await;
        let acc = Account { lamports: 10_000_000, data: update_at(price, publish_time, slot), owner: pyth::RECEIVER, executable: false, rent_epoch: u64::MAX };
        self.ctx.set_account(&feed_key(), &AccountSharedData::from(acc));
    }

    /// Writes a fresh update to `key` whose confidence is 3% of the price, too wide to use.
    async fn post_wide_to(&mut self, key: Pubkey, publish_time: i64) {
        let slot = self.slot().await;
        let mut data = update(publish_time, slot);
        data[81..89].copy_from_slice(&3_000_000u64.to_le_bytes()); // conf, after disc, authority, level, feed, price
        let acc = Account { lamports: 10_000_000, data, owner: pyth::RECEIVER, executable: false, rent_epoch: u64::MAX };
        self.ctx.set_account(&key, &AccountSharedData::from(acc));
    }

    async fn init_pyth_market(&mut self) {
        let mut p = test_params();
        p.price_source = PriceSource::Pyth(FEED);
        let a = self.authority.insecure_clone();
        let ix = self.init_ix_with(TEST_MARKET_ID, p, a.pubkey(), a.pubkey());
        let ext = self.init_ext_ix();
        self.send(&[ix, ext], &[&a]).await.unwrap();
        let ix = self.deposit_ix(300_000 * USDC);
        self.send(&[ix], &[&a]).await.unwrap();
        self.warp(1).await;
        self.set_ts(T0).await;
    }

    /// Moves `slots` ahead and sets the clock to `ts`. One slot per warp: a longer warp right after
    /// `set_account` created an account made solana-program-test's accounts-hash cache fail here.
    async fn step(&mut self, slots: u64, ts: i64) {
        for _ in 0..slots {
            self.warp(1).await;
        }
        self.set_ts(ts).await;
    }
}

fn priced(mut ix: Instruction, key: Pubkey) -> Instruction {
    ix.accounts.push(AccountMeta::new_readonly(key, false));
    ix
}

fn fails_with(r: Result<(), solana_program_test::BanksClientError>, e: ZkError) {
    assert_eq!(custom_err(r.expect_err("must fail")), code(e));
}

impl Env {

    async fn to_slot(&mut self, slot: u64) {
        let ts = self.ctx.banks_client.get_sysvar::<solana_sdk::clock::Clock>().await.unwrap().unix_timestamp;
        self.ctx.warp_to_slot(slot).unwrap();
        self.set_ts(ts).await;
    }

    async fn set_ext_init_slot(&mut self, slot: u64) {
        self.force_ext(|e| e.init_slot = slot).await;
    }
}

/// Opens account 1, then requests its close; returns the close request slot.
async fn open_and_request_close(env: &mut Env) -> u64 {
    env.open_for_refresh().await;
    let o = env.owner.insecure_clone();
    env.request_close(1, &o).await.unwrap();
    let a = env.account(1).await;
    assert_eq!(a.status, Status::PendingClose);
    a.request_slot
}

#[tokio::test]
async fn close_price_is_the_first_mark_after_the_request_whenever_it_is_filled() {
    let mut env = setup().await;
    let r = open_and_request_close(&mut env).await;
    let first = A * 10_010 / 10_000;
    env.at(r + 3, first).await;
    env.at(r + 8, A * 10_040 / 10_000).await;
    env.at(r + 20, A * 9_960 / 10_000).await;
    // Filled long after the request, with later marks posted: the close price is still the first mark after the request.
    env.to_slot(r + 40).await;
    env.fill_close(1).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.close_mark_q64), (Status::Closed, first));
}

#[tokio::test]
async fn close_price_does_not_depend_on_the_fill_slot() {
    let first = A * 10_010 / 10_000;
    let mut prices = vec![];
    for extra in [0u64, 5, 30] {
        let mut env = setup().await;
        let r = open_and_request_close(&mut env).await;
        env.at(r + 3, first).await;
        env.at(r + 6, A * 10_030 / 10_000).await;
        env.to_slot(r + 10 + extra).await;
        env.fill_close(1).await.unwrap();
        prices.push(env.account(1).await.close_mark_q64);
    }
    assert_eq!(prices, vec![first, first, first]);
}

#[tokio::test]
async fn close_waits_until_a_mark_is_posted_after_the_request() {
    let mut env = setup().await;
    let r = open_and_request_close(&mut env).await;
    env.to_slot(r + 12).await;
    fails_with(env.fill_close(1).await, ZkError::PriceNotNewer);
    // A heartbeat re-post of the same value after the request is a posting like any other: it is the close price.
    let after = A * 10_005 / 10_000;
    env.at(r + 15, after).await;
    env.to_slot(r + 18).await;
    env.fill_close(1).await.unwrap();
    assert_eq!(env.account(1).await.close_mark_q64, after);
}

#[tokio::test]
async fn close_fills_at_the_first_mark_even_when_it_has_gone_stale() {
    let mut env = setup().await;
    let r = open_and_request_close(&mut env).await;
    let first = A * 10_010 / 10_000;
    env.at(r + 2, first).await;
    // The source stops posting: the first mark after the request is still the close price.
    env.warp(1_000).await;
    env.fill_close(1).await.unwrap();
    assert_eq!(env.account(1).await.close_mark_q64, first);
}

#[tokio::test]
async fn close_requested_before_the_extension_existed_uses_the_current_mark() {
    let mut env = setup().await;
    let r = open_and_request_close(&mut env).await;
    // Make the request look older than the extension: the ring cannot show its first mark.
    env.set_ext_init_slot(r + 1).await;
    env.to_slot(r + 12).await;
    let now = A * 10_020 / 10_000;
    env.set_mark(now).await;
    env.fill_close(1).await.unwrap();
    assert_eq!(env.account(1).await.close_mark_q64, now);
}

#[tokio::test]
async fn close_whose_first_mark_left_the_ring_uses_the_current_mark() {
    let mut env = setup().await;
    let r = open_and_request_close(&mut env).await;
    let mut last = A;
    for i in 1..=70u64 {
        last = if i % 2 == 0 { A * 10_001 / 10_000 } else { A * 9_999 / 10_000 };
        env.at(r + i, last).await;
    }
    env.to_slot(r + 75).await;
    env.fill_close(1).await.unwrap();
    assert_eq!(env.account(1).await.close_mark_q64, last, "the ring wrapped past the request: current-mark fallback");
}

// ---- Deterministic close fills on Pyth ------------------------------------------------------------------------------------------

/// Opens account 1 on a Pyth market and requests its close at chain time t0 + 10 (the feed published at T0 + 10 then).
async fn pyth_open_and_request_close(env: &mut Env) {
    env.init_pyth_market().await;
    env.inject(feed_key(), chained(T0, T0 - 1)).await;
    env.pyth_request().await;
    env.step(10, T0 + 4).await;
    env.inject(feed_key(), chained(T0 + 1, T0)).await;
    env.fill_with(feed_key()).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Open);
    env.step(1, T0 + 10).await;
    env.inject(feed_key(), chained(T0 + 10, T0 + 9)).await;
    let o = env.owner.insecure_clone();
    let life = env.life(1).await;
    env.send(&[priced(env.request_close_ix(1, o.pubkey(), life), feed_key())], &[&o]).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::PendingClose);
}

/// `fill_close` with the update in `rem[0]` and the pinned feed account in `rem[1]` (read for the range observation of an unusable target).
async fn fill_close_with(env: &mut Env, key: Pubkey) -> Result<(), solana_program_test::BanksClientError> {
    let ix = priced(priced(env.fill_close_ix(1), key), feed_key());
    env.send(&[ix], &[]).await
}

#[tokio::test]
async fn pyth_close_price_is_the_first_update_after_the_request() {
    let mut env = setup().await;
    pyth_open_and_request_close(&mut env).await;
    env.step(10, T0 + 40).await;
    // A later update, posted to the pinned account long after: not the close price.
    env.inject(feed_key(), chained(T0 + 30, T0 + 29)).await;
    fails_with(fill_close_with(&mut env, feed_key()).await, ZkError::NotFillTarget);
    // Not published after the request.
    let old = Pubkey::new_unique();
    env.inject(old, chained(T0 + 10, T0 + 9)).await;
    fails_with(fill_close_with(&mut env, old).await, ZkError::PriceNotNewer);
    // No price account at all.
    fails_with(env.fill_close(1).await, ZkError::BadPriceAccount);
    // The first update after the request, posted by anyone to its own receiver account, 100 s after it was published.
    env.step(1, T0 + 111).await;
    let hist = Pubkey::new_unique();
    env.inject(hist, raw_update(FEED, 100_100_000, 100_000, T0 + 11, T0 + 10, true)).await;
    fill_close_with(&mut env, hist).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.close_mark_q64), (Status::Closed, zk::pyth_q64(100_100_000, -8).unwrap()));
}

#[tokio::test]
async fn pyth_close_refuses_a_partial_update_or_another_feed() {
    let mut env = setup().await;
    pyth_open_and_request_close(&mut env).await;
    env.step(10, T0 + 20).await;
    let partial = Pubkey::new_unique();
    env.inject(partial, raw_update(FEED, 100_000_000, 100_000, T0 + 11, T0 + 10, false)).await;
    fails_with(fill_close_with(&mut env, partial).await, ZkError::BadPriceAccount);
    let other = Pubkey::new_unique();
    env.inject(other, raw_update([0x11; 32], 100_000_000, 100_000, T0 + 11, T0 + 10, true)).await;
    fails_with(fill_close_with(&mut env, other).await, ZkError::BadPriceAccount);
}

/// The unusable updates a close target can be: confidence over 2%, price 0, a negative price.
fn unusable_targets(publish: i64, prev: i64) -> Vec<Vec<u8>> {
    vec![
        raw_update(FEED, 100_000_000, 3_000_000, publish, prev, true),
        raw_update(FEED, 0, 100_000, publish, prev, true),
        raw_update(FEED, -5, 100_000, publish, prev, true),
    ]
}

/// The one update that can be the close price is unusable. Anyone may send it to `fill_close`, which puts the account back
/// to Open (instead of leaving it PendingClose for good); the owner then asks again and closes at the next target.
#[tokio::test]
async fn pyth_close_at_an_unusable_target_reverts_to_open_and_the_owner_can_close_again() {
    for bad in unusable_targets(T0 + 11, T0 + 10) {
        let mut env = setup().await;
        pyth_open_and_request_close(&mut env).await;
        let before = env.account(1).await;
        let m0 = env.market().await;
        assert_eq!((before.status, before.close_mark_q64), (Status::PendingClose, (T0 + 10) as u128));
        env.step(10, T0 + 20).await;
        let hist = Pubkey::new_unique();
        env.inject(hist, bad).await;
        // Too early is still too early; a stranger's call then reverts it.
        fill_close_with(&mut env, hist).await.unwrap();
        let a = env.account(1).await;
        assert_eq!(a.status, Status::Open, "back to Open");
        assert_eq!(a.close_mark_q64, 0, "P0 is not left behind");
        assert_eq!((a.out_of_range_since, a.oor_price_slot, a.close_index), (0, 0, 0), "an in-range position has no clock");
        assert_eq!((a.collateral, a.entry_q64, a.lo, a.hi, a.range_expiry), (before.collateral, before.entry_q64, before.lo, before.hi, before.range_expiry));
        let m = env.market().await;
        assert_eq!((m.open_accounts, m.liable_payout_total, m.liable_tier_total, m.insurance), (m0.open_accounts, m0.liable_payout_total, m0.liable_tier_total, m0.insurance));
        env.assert_conserved().await;
        // The same update cannot be replayed, and a close cannot be filled on an Open account.
        env.warp(1).await;
        fails_with(fill_close_with(&mut env, hist).await, ZkError::WrongStatus);
        // The owner asks again, against the feed as it stands now, and the next target closes it.
        env.step(1, T0 + 30).await;
        env.inject(feed_key(), chained(T0 + 30, T0 + 29)).await;
        let o = env.owner.insecure_clone();
        let life = env.life(1).await;
        env.send(&[priced(env.request_close_ix(1, o.pubkey(), life), feed_key())], &[&o]).await.unwrap();
        assert_eq!(env.account(1).await.status, Status::PendingClose);
        env.step(10, T0 + 40).await;
        let next = Pubkey::new_unique();
        env.inject(next, raw_update(FEED, 100_200_000, 100_000, T0 + 31, T0 + 30, true)).await;
        fill_close_with(&mut env, next).await.unwrap();
        let a = env.account(1).await;
        assert_eq!((a.status, a.close_mark_q64), (Status::Closed, zk::pyth_q64(100_200_000, -8).unwrap()));
        env.assert_conserved().await;
    }
}

/// A usable target still closes (the revert is only for an unusable one).
#[tokio::test]
async fn pyth_close_at_a_usable_target_still_closes() {
    let mut env = setup().await;
    pyth_open_and_request_close(&mut env).await;
    env.step(10, T0 + 20).await;
    let good = Pubkey::new_unique();
    env.inject(good, chained(T0 + 11, T0 + 10)).await;
    fill_close_with(&mut env, good).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.close_mark_q64), (Status::Closed, TEST_MARK_Q64));
    env.assert_conserved().await;
}

/// An unusable update that is not the close target never reverts anything: it is the same error as a usable one.
#[tokio::test]
async fn pyth_close_non_target_unusable_updates_are_not_a_revert() {
    let mut env = setup().await;
    pyth_open_and_request_close(&mut env).await;
    env.step(10, T0 + 20).await;
    // Published after the target (prev > T_req): not the target.
    let later = Pubkey::new_unique();
    env.inject(later, raw_update(FEED, 100_000_000, 3_000_000, T0 + 30, T0 + 29, true)).await;
    fails_with(fill_close_with(&mut env, later).await, ZkError::NotFillTarget);
    // Not published after the request: the same as for any update.
    let old = Pubkey::new_unique();
    env.inject(old, raw_update(FEED, 0, 100_000, T0 + 10, T0 + 9, true)).await;
    fails_with(fill_close_with(&mut env, old).await, ZkError::PriceNotNewer);
    // Another feed, or a partial update, is refused before anything else.
    let other = Pubkey::new_unique();
    env.inject(other, raw_update([0x11; 32], 100_000_000, 3_000_000, T0 + 11, T0 + 10, true)).await;
    fails_with(fill_close_with(&mut env, other).await, ZkError::BadPriceAccount);
    let partial = Pubkey::new_unique();
    env.inject(partial, raw_update(FEED, 100_000_000, 3_000_000, T0 + 11, T0 + 10, false)).await;
    fails_with(fill_close_with(&mut env, partial).await, ZkError::BadPriceAccount);
    assert_eq!(env.account(1).await.status, Status::PendingClose);
}

/// An owner's close requested while the position was already out of range (its clock started before the request) can never get the
/// ZKP-02 relief. An unusable target then sends it back to Open, like any close without relief, so the owner can refresh or ask again;
/// the grace clock is exactly as the request left it.
#[tokio::test]
async fn pyth_close_requested_out_of_range_reverts_to_open_with_its_clock_alone() {
    let mut env = setup().await;
    env.init_pyth_market().await;
    env.inject(feed_key(), chained(T0, T0 - 1)).await;
    env.pyth_request().await;
    env.step(10, T0 + 4).await;
    env.inject(feed_key(), chained(T0 + 1, T0)).await;
    env.fill_with(feed_key()).await.unwrap();
    env.step(1, T0 + 10).await;
    let lo = env.account(1).await.lo;
    let out = ((lo * 100_000_000) >> 64) as i64 - 1_000;
    env.inject(feed_key(), raw_update(FEED, out, 100_000, T0 + 10, T0 + 9, true)).await;
    let o = env.owner.insecure_clone();
    let life = env.life(1).await;
    env.send(&[priced(env.request_close_ix(1, o.pubkey(), life), feed_key())], &[&o]).await.unwrap();
    let before = env.account(1).await;
    assert!(before.out_of_range_since > 0 && before.close_index == (T0 + 10) as u128, "the request started the clock");
    assert!(!before.close_forfeit_relief(), "a clock started by the request itself gives no relief");
    env.step(10, T0 + 20).await;
    let bad = Pubkey::new_unique();
    env.inject(bad, raw_update(FEED, 100_000_000, 3_000_000, T0 + 11, T0 + 10, true)).await;
    fill_close_with(&mut env, bad).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.close_mark_q64), (Status::Open, 0));
    assert_eq!((a.out_of_range_since, a.oor_price_slot, a.close_index), (before.out_of_range_since, before.oor_price_slot, before.close_index), "the running clock is untouched");
    env.assert_conserved().await;
}

/// A close requested after the range had expired can never get the relief either: an unusable target reverts it.
#[tokio::test]
async fn pyth_close_requested_after_expiry_reverts_to_open() {
    let mut env = setup().await;
    env.init_pyth_market().await;
    env.inject(feed_key(), chained(T0, T0 - 1)).await;
    env.pyth_request().await;
    env.step(10, T0 + 4).await;
    env.inject(feed_key(), chained(T0 + 1, T0)).await;
    env.fill_with(feed_key()).await.unwrap();
    let expiry = env.account(1).await.range_expiry;
    env.step(1, expiry + 10).await;
    env.inject(feed_key(), raw_update(FEED, 100_000_000, 100_000, expiry + 9, expiry + 8, true)).await;
    let o = env.owner.insecure_clone();
    let life = env.life(1).await;
    env.send(&[priced(env.request_close_ix(1, o.pubkey(), life), feed_key())], &[&o]).await.unwrap();
    let before = env.account(1).await;
    assert!(before.closed_ts > before.range_expiry && !before.close_forfeit_relief());
    env.step(10, expiry + 20).await;
    let bad = Pubkey::new_unique();
    env.inject(bad, raw_update(FEED, 100_000_000, 3_000_000, expiry + 11, expiry + 9, true)).await;
    fill_close_with(&mut env, bad).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.close_mark_q64), (Status::Open, 0));
    assert_eq!((a.out_of_range_since, a.close_index), (before.out_of_range_since, before.close_index), "the expiry clock is untouched");
    env.assert_conserved().await;
}

/// The revert is decided on a pinned price no older than a fill's (30 s), not the 120 s an observation accepts: a stale in-range
/// price cannot be used to send a close back to Open ahead of a later break out of range. The close stays pending, nothing changes.
#[tokio::test]
async fn pyth_unusable_target_is_not_reverted_on_a_pinned_price_older_than_a_fill_accepts() {
    let mut env = setup().await;
    pyth_open_and_request_close(&mut env).await; // the pinned account holds an in-range price published at T0 + 10
    env.step(10, T0 + 45).await; // 35 s old: fresh enough to observe (120 s), too old to fill or forfeit on (30 s)
    let bad = Pubkey::new_unique();
    env.inject(bad, raw_update(FEED, 100_000_000, 3_000_000, T0 + 11, T0 + 10, true)).await;
    let before = env.account(1).await;
    fill_close_with(&mut env, bad).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.out_of_range_since, a.close_mark_q64), (Status::PendingClose, before.out_of_range_since, before.close_mark_q64));
    // Once a fresh price is pinned, the same call reverts it.
    env.step(1, T0 + 46).await;
    env.inject(feed_key(), raw_update(FEED, 100_000_000, 100_000, T0 + 45, T0 + 10, true)).await;
    fill_close_with(&mut env, bad).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Open);
}

/// Runs a pending Pyth close out of range through its grace period with fresh observations, then forfeits it; returns the account.
async fn forfeit_after_grace(env: &mut Env, out: i64, mut ts: i64, mut prev: i64) -> zk::ZkAccount {
    let grace = test_params().grace_slots;
    let start = env.account(1).await.out_of_range_since;
    while env.slot().await < start + grace {
        env.step(100, ts + 100).await;
        ts += 100;
        env.inject(feed_key(), raw_update(FEED, out, 100_000, ts, prev, true)).await;
        prev = ts;
        env.send(&[priced(env.oor_ix(1), feed_key())], &[]).await.unwrap();
    }
    let ix = priced(env.forfeit_ix(1, env.authority_usdc), feed_key());
    env.send(&[ix], &[]).await.unwrap();
    env.account(1).await
}

/// The close was requested in range; the price then left the range but nobody had observed it. An unusable target must not be
/// reverted ahead of that observation: the call observes first, the clock starts after the request, and the close stays pending, so
/// the later forfeit keeps the ZKP-02 relief (no penalty, the longer settle window).
#[tokio::test]
async fn pyth_unusable_target_with_an_unobserved_range_break_keeps_the_relief() {
    let mut env = setup().await;
    pyth_open_and_request_close(&mut env).await;
    let request_slot = env.account(1).await.request_slot;
    env.step(10, T0 + 20).await;
    let lo = env.account(1).await.lo;
    let out = ((lo * 100_000_000) >> 64) as i64 - 1_000;
    env.inject(feed_key(), raw_update(FEED, out, 100_000, T0 + 20, T0 + 12, true)).await;
    assert_eq!(env.account(1).await.out_of_range_since, 0, "nobody has observed it");
    let bad = Pubkey::new_unique();
    env.inject(bad, raw_update(FEED, 100_000_000, 3_000_000, T0 + 11, T0 + 10, true)).await;
    fill_close_with(&mut env, bad).await.unwrap();
    let a = env.account(1).await;
    assert_eq!(a.status, Status::PendingClose, "not reverted");
    assert!(a.out_of_range_since > request_slot, "the call observed the range break, after the request");
    let f = forfeit_after_grace(&mut env, out, T0 + 20, T0 + 20).await;
    assert_eq!((f.status, f.forfeit_penalty_bps), (Status::Forfeited, 0), "the relief is kept");
    assert!(f.claim_window_secs >= f.settle_window_secs);
    env.assert_conserved().await;
}

/// The same for a close requested before the range expired and unusable-target fills after it did.
#[tokio::test]
async fn pyth_unusable_target_after_the_range_expired_keeps_the_relief() {
    let mut env = setup().await;
    pyth_open_and_request_close(&mut env).await;
    let request_slot = env.account(1).await.request_slot;
    let expiry = env.account(1).await.range_expiry;
    env.step(10, expiry + 50).await;
    env.inject(feed_key(), raw_update(FEED, 100_000_000, 100_000, expiry + 40, T0 + 12, true)).await;
    let bad = Pubkey::new_unique();
    env.inject(bad, raw_update(FEED, 100_000_000, 3_000_000, T0 + 11, T0 + 10, true)).await;
    fill_close_with(&mut env, bad).await.unwrap();
    let a = env.account(1).await;
    assert_eq!(a.status, Status::PendingClose, "expired: not reverted");
    assert!(a.out_of_range_since > request_slot, "the expiry clock started after the request");
    let f = forfeit_after_grace(&mut env, 100_000_000, expiry + 50, expiry + 40).await;
    assert_eq!((f.status, f.forfeit_penalty_bps), (Status::Forfeited, 0), "the relief is kept");
    env.assert_conserved().await;
}

/// A close the program requested itself (the late path) is never sent back to Open, in range or not.
#[tokio::test]
async fn pyth_late_path_close_is_never_reverted() {
    let mut env = setup().await;
    env.init_pyth_market().await;
    env.inject(feed_key(), chained(T0, T0 - 1)).await;
    env.pyth_request().await;
    let window_end = env.account(1).await.request_slot + 10 + 300;
    let now = env.slot().await;
    env.step(window_end + 1 - now, T0 + 200).await;
    let hist = Pubkey::new_unique();
    env.inject(hist, raw_update(FEED, 100_000_000, 100_000, T0 + 1, T0, true)).await;
    env.fill_with(hist).await.unwrap();
    let a = env.account(1).await;
    assert!(a.status == Status::PendingClose && a.close_requested_by_program());
    // The pinned feed is fresh and in range; the late close's one target is unusable.
    env.step(11, T0 + 210).await;
    env.inject(feed_key(), raw_update(FEED, 100_000_000, 100_000, T0 + 205, T0 + 201, true)).await;
    let bad = Pubkey::new_unique();
    env.inject(bad, raw_update(FEED, 100_000_000, 3_000_000, T0 + 201, T0 + 1, true)).await;
    fill_close_with(&mut env, bad).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::PendingClose);
    env.assert_conserved().await;
}

/// With no pinned feed account to observe the range from, nothing is decided: the close stays pending.
#[tokio::test]
async fn pyth_unusable_target_without_a_pinned_account_changes_nothing() {
    let mut env = setup().await;
    pyth_open_and_request_close(&mut env).await;
    env.step(10, T0 + 20).await;
    let bad = Pubkey::new_unique();
    env.inject(bad, raw_update(FEED, 100_000_000, 3_000_000, T0 + 11, T0 + 10, true)).await;
    let before = env.account(1).await;
    env.send(&[priced(env.fill_close_ix(1), bad)], &[]).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.out_of_range_since, a.close_mark_q64), (Status::PendingClose, before.out_of_range_since, before.close_mark_q64));
}

/// A revert does not wait for anything but the fill delay.
#[tokio::test]
async fn pyth_close_revert_is_not_available_before_the_fill_delay() {
    let mut env = setup().await;
    pyth_open_and_request_close(&mut env).await;
    let bad = Pubkey::new_unique();
    env.inject(bad, raw_update(FEED, 100_000_000, 3_000_000, T0 + 11, T0 + 10, true)).await;
    fails_with(fill_close_with(&mut env, bad).await, ZkError::FillTooEarly);
    assert_eq!(env.account(1).await.status, Status::PendingClose);
}

// ---- Sessions (A-M2 on a session-opened position): a session's close request is the owner's close request ----

struct Sess {
    key: solana_sdk::signature::Keypair,
    session: Pubkey,
    created: u64,
}

/// The owner grants a session on this market (tier cap TIER, 2 opens, 2,500 USDC float) to a new, funded key.
async fn grant_session(env: &mut Env) -> Sess {
    use anchor_lang::{AccountDeserialize, InstructionData, ToAccountMetas};
    let key = solana_sdk::signature::Keypair::new();
    let payer = env.ctx.payer.pubkey();
    env.send(&[solana_sdk::system_instruction::transfer(&payer, &key.pubkey(), 10 * SOL)], &[]).await.unwrap();
    let o = env.owner.insecure_clone();
    let session = Pubkey::find_program_address(&[b"zksess", o.pubkey().as_ref(), key.pubkey().as_ref()], &zk::ID).0;
    let float_account = Pubkey::find_program_address(&[b"zksessfloat", session.as_ref()], &zk::ID).0;
    let expiry_slot = env.slot().await + 10_000;
    let ix = Instruction {
        program_id: zk::ID,
        accounts: zk::accounts::CreateSession {
            owner: o.pubkey(),
            session,
            mint: mint_key(),
            float_account,
            owner_usdc: env.owner_usdc,
            token_program: spl_token::ID,
            system_program: solana_sdk::system_program::ID,
        }
        .to_account_metas(None),
        data: zk::instruction::CreateSession {
            session_key: key.pubkey(),
            markets: vec![env.market],
            max_tier_index: TIER,
            max_opens: 2,
            max_per_open: 100_000 * USDC,
            expiry_slot,
            float: 2_500 * USDC,
            manage_all: false,
        }
        .data(),
    };
    env.send(&[ix], &[&o]).await.unwrap();
    let acc = env.ctx.banks_client.get_account(session).await.unwrap().unwrap();
    let created = zk::ZkSession::try_deserialize(&mut acc.data.as_slice()).unwrap().created_slot;
    Sess { key, session, created }
}

/// `request_open_session` for account 1, priced from the pinned feed account.
async fn session_request(env: &mut Env, s: &Sess) {
    use anchor_lang::{InstructionData, ToAccountMetas};
    let f = open_fixture("open_long_ok");
    let float_account = Pubkey::find_program_address(&[b"zksessfloat", s.session.as_ref()], &zk::ID).0;
    let ix = Instruction {
        program_id: zk::ID,
        accounts: zk::accounts::RequestOpenSession {
            session_key: s.key.pubkey(),
            session: s.session,
            market: env.market,
            account: env.account_key(1),
            ext: env.ext_key(),
            vault: env.vault,
            float_account,
            token_program: spl_token::ID,
            system_program: solana_sdk::system_program::ID,
        }
        .to_account_metas(None),
        data: zk::instruction::RequestOpenSession {
            account_id: 1,
            commitment: f.commitment,
            tier_index: TIER,
            band_lo: f.band_lo,
            band_hi: f.band_hi,
            lo: f.lo,
            hi: f.hi,
            proof: f.proof,
            memo: [0u8; 64],
            session_created_slot: s.created,
        }
        .data(),
    };
    let ix = priced(ix, feed_key());
    env.send(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix], &[&s.key]).await.unwrap();
}

/// `request_close_session` for account 1, priced from the pinned feed account.
async fn session_close(env: &mut Env, s: &Sess) -> Result<(), solana_program_test::BanksClientError> {
    use anchor_lang::{InstructionData, ToAccountMetas};
    let account_created_slot = env.life(1).await;
    let ix = Instruction {
        program_id: zk::ID,
        accounts: zk::accounts::SessionPosition { session_key: s.key.pubkey(), session: s.session, market: env.market, account: env.account_key(1) }
            .to_account_metas(None),
        data: zk::instruction::RequestCloseSession { session_created_slot: s.created, account_created_slot }.data(),
    };
    env.send(&[priced(ix, feed_key())], &[&s.key]).await
}

/// The opener (session PDA, created slot) of account 1.
async fn opener_of_1(env: &mut Env) -> Option<(Pubkey, u64)> {
    env.account(1).await.opener()
}

/// As `pyth_open_and_request_close`, but the session opens account 1 and asks to close it.
async fn session_pyth_open_and_request_close(env: &mut Env) -> Sess {
    env.init_pyth_market().await;
    let s = grant_session(env).await;
    env.inject(feed_key(), chained(T0, T0 - 1)).await;
    session_request(env, &s).await;
    assert_eq!(opener_of_1(env).await, Some((s.session, s.created)));
    env.step(10, T0 + 4).await;
    env.inject(feed_key(), chained(T0 + 1, T0)).await;
    env.fill_with(feed_key()).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Open);
    env.step(1, T0 + 10).await;
    env.inject(feed_key(), chained(T0 + 10, T0 + 9)).await;
    session_close(env, &s).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.close_mark_q64), (Status::PendingClose, (T0 + 10) as u128), "P0 from the pinned feed, as for the owner");
    assert!(!a.close_requested_by_program(), "a session's request is the owner's request, not the program's");
    s
}

#[tokio::test]
async fn session_pyth_close_at_an_unusable_target_reverts_to_open_and_the_session_can_close_again() {
    for bad in unusable_targets(T0 + 11, T0 + 10) {
        let mut env = setup().await;
        let s = session_pyth_open_and_request_close(&mut env).await;
        let before = env.account(1).await;
        env.step(10, T0 + 20).await;
        let hist = Pubkey::new_unique();
        env.inject(hist, bad).await;
        fill_close_with(&mut env, hist).await.unwrap();
        let a = env.account(1).await;
        assert_eq!((a.status, a.close_mark_q64), (Status::Open, 0), "back to Open, as an owner's close is");
        assert_eq!((a.collateral, a.entry_q64, a.lo, a.hi), (before.collateral, before.entry_q64, before.lo, before.hi));
        assert_eq!(opener_of_1(&mut env).await, Some((s.session, s.created)), "the revert keeps the opener");
        env.assert_conserved().await;
        // The session asks again, and the next target closes it.
        env.step(1, T0 + 30).await;
        env.inject(feed_key(), chained(T0 + 30, T0 + 29)).await;
        session_close(&mut env, &s).await.unwrap();
        assert_eq!(env.account(1).await.status, Status::PendingClose);
        env.step(10, T0 + 40).await;
        let next = Pubkey::new_unique();
        env.inject(next, raw_update(FEED, 100_200_000, 100_000, T0 + 31, T0 + 30, true)).await;
        fill_close_with(&mut env, next).await.unwrap();
        let a = env.account(1).await;
        assert_eq!((a.status, a.close_mark_q64), (Status::Closed, zk::pyth_q64(100_200_000, -8).unwrap()));
        assert_eq!(opener_of_1(&mut env).await, Some((s.session, s.created)));
        env.assert_conserved().await;
    }
}

#[tokio::test]
async fn session_pyth_unusable_target_with_an_unobserved_range_break_keeps_the_relief() {
    let mut env = setup().await;
    session_pyth_open_and_request_close(&mut env).await;
    let request_slot = env.account(1).await.request_slot;
    env.step(10, T0 + 20).await;
    let lo = env.account(1).await.lo;
    let out = ((lo * 100_000_000) >> 64) as i64 - 1_000;
    env.inject(feed_key(), raw_update(FEED, out, 100_000, T0 + 20, T0 + 12, true)).await;
    let bad = Pubkey::new_unique();
    env.inject(bad, raw_update(FEED, 100_000_000, 3_000_000, T0 + 11, T0 + 10, true)).await;
    fill_close_with(&mut env, bad).await.unwrap();
    let a = env.account(1).await;
    assert_eq!(a.status, Status::PendingClose, "not reverted while the ZKP-02 relief applies");
    assert!(a.out_of_range_since > request_slot);
    let f = forfeit_after_grace(&mut env, out, T0 + 20, T0 + 20).await;
    assert_eq!((f.status, f.forfeit_penalty_bps), (Status::Forfeited, 0), "the relief is kept, as for the owner");
    env.assert_conserved().await;
}

/// The late path's flag (bit 127 of close_mark_q64) and the session's opener are different fields: a session-opened request
/// filled late carries the flag, keeps its opener, and its close is never reverted.
#[tokio::test]
async fn session_late_path_sets_the_flag_and_keeps_the_opener() {
    let mut env = setup().await;
    env.init_pyth_market().await;
    let s = grant_session(&mut env).await;
    env.inject(feed_key(), chained(T0, T0 - 1)).await;
    session_request(&mut env, &s).await;
    let window_end = env.account(1).await.request_slot + 10 + 300;
    let now = env.slot().await;
    env.step(window_end + 1 - now, T0 + 200).await;
    let hist = Pubkey::new_unique();
    env.inject(hist, raw_update(FEED, 100_000_000, 100_000, T0 + 1, T0, true)).await;
    env.fill_with(hist).await.unwrap();
    let a = env.account(1).await;
    assert!(a.status == Status::PendingClose && a.close_requested_by_program());
    assert_eq!(opener_of_1(&mut env).await, Some((s.session, s.created)), "the flag does not touch the opener");
    let raw = env.ctx.banks_client.get_account(env.account_key(1)).await.unwrap().unwrap().data;
    assert_eq!(raw.len(), 8 + <zk::ZkAccount as anchor_lang::Space>::INIT_SPACE);
    env.step(11, T0 + 210).await;
    env.inject(feed_key(), raw_update(FEED, 100_000_000, 100_000, T0 + 205, T0 + 201, true)).await;
    let bad = Pubkey::new_unique();
    env.inject(bad, raw_update(FEED, 100_000_000, 3_000_000, T0 + 201, T0 + 1, true)).await;
    fill_close_with(&mut env, bad).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::PendingClose, "never reverted");
    assert_eq!(opener_of_1(&mut env).await, Some((s.session, s.created)));
    env.assert_conserved().await;
}
