//! ZK perps markets priced by Pyth: the mark is read from the feed's sponsored push-oracle account, and a
//! fill only counts a price published after the request (a price the requester could already see would
//! hand them a free look-back).

mod zk_common;
use zk_common::*;

use anchor_lang::InstructionData;
use ringside_perps::pyth;
use solana_sdk::{
    account::{Account, AccountSharedData},
    compute_budget::ComputeBudgetInstruction,
    instruction::{AccountMeta, Instruction},
    pubkey::Pubkey,
    signature::Signer,
};
use ringside_zk_perps as zk;
use zk::testing::{test_params, TEST_MARKET_ID, TEST_MARK_Q64};
use zk::{PriceSource, Status, ZkError};

const FEED: [u8; 32] = [0xe6; 32];
const T0: i64 = 1_800_000_000;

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

#[tokio::test]
async fn pyth_market_opens_and_closes_only_at_prices_published_after_the_request() {
    let mut env = setup().await;
    env.init_pyth_market().await;
    assert_eq!(env.market().await.price_source, PriceSource::Pyth(FEED));

    // Request at T0 against the price published at T0.
    env.post(T0).await;
    let f = open_fixture("open_long_ok");
    let o = env.owner.insecure_clone();
    let ix = priced(env.request_ix(1, &f, TIER), feed_key());
    env.send(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix], &[&o]).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.closed_ts), (Status::PendingOpen, T0), "the request time is kept until a close fill");

    // After the fill delay, an update published in the request's second (already visible to the requester)
    // is posted: posted after the request, but not unknown at it.
    env.step(10, T0 + 4).await;
    env.post(T0).await;
    fails_with(env.send(&[priced(env.fill_ix(1), feed_key())], &[]).await, ZkError::PriceNotNewer);

    // OC-07: a newer update that is not the first one after the request is not the fill price, in any account; and a price account is
    // needed at all.
    let decoy = Pubkey::new_unique();
    env.inject(decoy, chained(T0 + 3, T0 + 2)).await;
    fails_with(env.send(&[priced(env.fill_ix(1), decoy)], &[]).await, ZkError::NotFillTarget);
    fails_with(env.send(&[env.fill_ix(1)], &[]).await, ZkError::BadPriceAccount);

    // The first update published after the request fills at that price. (A new slot first, so the transaction is not
    // the identical one that already failed.)
    env.step(1, T0 + 4).await;
    env.inject(feed_key(), chained(T0 + 3, T0)).await;
    env.send(&[priced(env.fill_ix(1), feed_key())], &[]).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.entry_q64), (Status::Open, TEST_MARK_Q64));

    // Close: request at T0 + 10, then the same rule for the close price.
    env.step(1, T0 + 10).await;
    let life = env.life(1).await;
    env.send(&[priced(env.request_close_ix(1, o.pubkey(), life), feed_key())], &[&o]).await.unwrap();
    assert_eq!(env.account(1).await.closed_ts, T0 + 10);
    env.step(10, T0 + 14).await;
    env.post(T0 + 9).await;
    fails_with(env.send(&[priced(env.fill_close_ix(1), feed_key())], &[]).await, ZkError::PriceNotNewer);
    env.step(1, T0 + 14).await;
    // The first update after the request (published at T0 + 11, after the one at T0 + 10 the request read).
    env.inject(feed_key(), chained(T0 + 11, T0 + 10)).await;
    env.send(&[priced(env.fill_close_ix(1), feed_key())], &[]).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.close_mark_q64, a.closed_ts), (Status::Closed, TEST_MARK_Q64, T0 + 14));
}

#[tokio::test]
async fn pyth_market_refuses_stale_prices_and_cannot_change_source() {
    let mut env = setup().await;
    env.init_pyth_market().await;

    // Published more than two minutes ago: refused at request, even though it was just posted.
    env.post(T0 - 121).await;
    let f = open_fixture("open_long_ok");
    let o = env.owner.insecure_clone();
    let ix = priced(env.request_ix(1, &f, TIER), feed_key());
    fails_with(env.send(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix], &[&o]).await, ZkError::StaleMark);

    // Posted longer ago than max_mark_age_slots (150): refused too.
    env.post(T0).await;
    env.step(151, T0 + 60).await;
    let ix = priced(env.request_ix(1, &f, TIER), feed_key());
    fails_with(env.send(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix], &[&o]).await, ZkError::StaleMark);

    // The authority can neither post a mark nor switch the market off Pyth.
    let a = env.authority.insecure_clone();
    let ix = env.authority_ix(a.pubkey(), zk::instruction::SetMark { mark_q64: TEST_MARK_Q64 }.data());
    fails_with(env.send(&[ix], &[&a]).await, ZkError::NotAuthorityPriced);
    let ix = env.authority_ix(a.pubkey(), zk::instruction::SetParams { params: test_params() }.data());
    fails_with(env.send(&[ix], &[&a]).await, ZkError::PriceSourceImmutable);
}

/// The open proof takes about a minute and a Pyth price changes on every update, so the band proved around the
/// price the trader read must still open when the price moved a little since: within half the band's half-width
/// (the test market's band is +/-1%, so 0.5%). Further, the band is refused, as is any band that is not the
/// exact band of some price.
#[tokio::test]
async fn pyth_open_accepts_a_band_proved_around_a_price_that_has_since_moved_a_little() {
    let mut env = setup().await;
    env.init_pyth_market().await;
    let f = open_fixture("open_long_ok"); // band and range proved around $1.00
    let o = env.owner.insecure_clone();
    let cu = || ComputeBudgetInstruction::set_compute_unit_limit(400_000);

    // $1.006: 0.6% away, more than half the 1% band's half-width.
    env.post_price(100_600_000, T0).await;
    fails_with(env.send(&[cu(), priced(env.request_ix(1, &f, TIER), feed_key())], &[&o]).await, ZkError::BadBand);
    // $0.994 the other way.
    env.step(1, T0 + 1).await;
    env.post_price(99_400_000, T0 + 1).await;
    fails_with(env.send(&[cu(), priced(env.request_ix(1, &f, TIER), feed_key())], &[&o]).await, ZkError::BadBand);

    // A band that is not the exact band of any price is still refused near the price it was meant for.
    env.step(1, T0 + 2).await;
    env.post_price(100_000_000, T0 + 2).await;
    let mut bad = open_fixture("open_long_ok");
    bad.band_hi += 1;
    fails_with(env.send(&[cu(), priced(env.request_ix(1, &bad, TIER), feed_key())], &[&o]).await, ZkError::BadBand);

    // $1.004: 0.4% away. Opens, and fills at the newer price, inside the proved band and range.
    env.step(1, T0 + 3).await;
    env.post_price(100_400_000, T0 + 3).await;
    env.send(&[cu(), priced(env.request_ix(1, &f, TIER), feed_key())], &[&o]).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.band_lo, a.band_hi), (Status::PendingOpen, f.band_lo, f.band_hi));
    env.step(10, T0 + 8).await;
    env.inject(feed_key(), raw_update(FEED, 100_450_000, 100_000, T0 + 7, T0 + 3, true)).await;
    env.send(&[priced(env.fill_ix(1), feed_key())], &[]).await.unwrap();
    let a = env.account(1).await;
    assert_eq!(a.status, Status::Open);
    assert_eq!(a.entry_q64, (100_450_000u128 << 64) / 100_000_000);
}

#[tokio::test]
async fn pyth_request_stores_the_publish_time_it_saw() {
    let mut env = setup().await;
    env.init_pyth_market().await;
    env.inject(feed_key(), chained(T0 - 2, T0 - 3)).await;
    env.pyth_request().await;
    let a = env.account(1).await;
    assert_eq!((a.status, a.close_mark_q64, a.closed_ts), (Status::PendingOpen, (T0 - 2) as u128, T0));
    env.step(10, T0 + 5).await;
    env.inject(feed_key(), chained(T0 + 1, T0 - 2)).await;
    env.fill_with(feed_key()).await.unwrap();
    assert_eq!(env.account(1).await.close_mark_q64, 0, "an open zeroes P0");

    // A close request stores the publish time it read...
    env.step(1, T0 + 10).await;
    env.inject(feed_key(), chained(T0 + 8, T0 + 1)).await;
    let o = env.owner.insecure_clone();
    let life = env.life(1).await;
    env.send(&[priced(env.request_close_ix(1, o.pubkey(), life), feed_key())], &[&o]).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.close_mark_q64), (Status::PendingClose, (T0 + 8) as u128));

    // ...and 0 when the price was skipped as stale.
    let mut env = setup().await;
    env.init_pyth_market().await;
    env.inject(feed_key(), chained(T0, T0 - 1)).await;
    env.pyth_request().await;
    env.step(10, T0 + 5).await;
    env.inject(feed_key(), chained(T0 + 1, T0)).await;
    env.fill_with(feed_key()).await.unwrap();
    env.step(1, T0 + 500).await;
    let o = env.owner.insecure_clone();
    let life = env.life(1).await;
    env.send(&[priced(env.request_close_ix(1, o.pubkey(), life), feed_key())], &[&o]).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.close_mark_q64), (Status::PendingClose, 0));
}

#[tokio::test]
async fn pyth_fill_needs_the_first_update_after_the_request() {
    let mut env = setup().await;
    env.init_pyth_market().await;
    env.inject(feed_key(), chained(T0, T0 - 1)).await;
    env.pyth_request().await;
    env.step(10, T0 + 5).await;
    // Newer, but a later link of the chain than the first update after the request.
    env.inject(feed_key(), chained(T0 + 2, T0 + 1)).await;
    fails_with(env.fill_with(feed_key()).await, ZkError::NotFillTarget);
    // Not newer.
    env.step(1, T0 + 5).await;
    env.inject(feed_key(), chained(T0, T0 - 1)).await;
    fails_with(env.fill_with(feed_key()).await, ZkError::PriceNotNewer);
    // The right link, but only partially verified, or for another feed.
    let partial = Pubkey::new_unique();
    env.inject(partial, raw_update(FEED, 100_000_000, 100_000, T0 + 1, T0, false)).await;
    fails_with(env.fill_with(partial).await, ZkError::BadPriceAccount);
    let other = Pubkey::new_unique();
    env.inject(other, raw_update([0x11; 32], 100_000_000, 100_000, T0 + 1, T0, true)).await;
    assert!(env.ctx.banks_client.get_account(other).await.unwrap().is_some(), "the other feed's update exists, so the feed id check is what refuses it");
    fails_with(env.fill_with(other).await, ZkError::BadPriceAccount);
    // A receiver account not owned by the receiver is refused.
    let fake = Pubkey::new_unique();
    let acc = Account { lamports: 10_000_000, data: chained(T0 + 1, T0), owner: Pubkey::new_unique(), executable: false, rent_epoch: u64::MAX };
    env.ctx.set_account(&fake, &AccountSharedData::from(acc));
    fails_with(env.fill_with(fake).await, ZkError::BadPriceAccount);

    // The fill price posted to a non-pinned receiver account, 100 s after it was published, still fills: no age rule on a fill price.
    let a = env.account(1).await;
    let now = env.slot().await;
    env.step(a.request_slot + 10 + 250 - now, T0 + 101).await;
    let hist = Pubkey::new_unique();
    env.inject(hist, raw_update(FEED, 100_100_000, 100_000, T0 + 1, T0, true)).await;
    env.fill_with(hist).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.entry_q64), (Status::Open, zk::pyth_q64(100_100_000, -8).unwrap()));
}

/// ZKP-06: the validator clock lags Pyth at the request. A price published after the request's validator time but before the price
/// the request read is not unknown at the request, so it is not the fill price, for opens and closes alike.
#[tokio::test]
async fn zkp06_clock_lag_cannot_fill_at_a_price_published_before_the_request() {
    let p0 = T0;
    let mut env = setup().await;
    env.init_pyth_market().await;
    env.set_ts(p0 - 5).await;
    env.inject(feed_key(), chained(p0, p0 - 1)).await;
    env.pyth_request().await;
    let a = env.account(1).await;
    assert_eq!((a.closed_ts, a.close_mark_q64), (p0 - 5, p0 as u128));
    env.step(10, p0 + 2).await;
    // Published after the validator's request time, before P0: the old rule (publish > closed_ts) would have taken it.
    let lagged = Pubkey::new_unique();
    env.inject(lagged, chained(p0 - 2, p0 - 3)).await;
    fails_with(env.fill_with(lagged).await, ZkError::PriceNotNewer);
    env.inject(feed_key(), chained(p0 + 1, p0)).await;
    env.fill_with(feed_key()).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Open);

    // The same skew on a close: P0' = p0 + 50 with the validator at p0 + 45.
    env.step(1, p0 + 45).await;
    env.inject(feed_key(), chained(p0 + 50, p0 + 49)).await;
    let o = env.owner.insecure_clone();
    let life = env.life(1).await;
    env.send(&[priced(env.request_close_ix(1, o.pubkey(), life), feed_key())], &[&o]).await.unwrap();
    env.step(10, p0 + 52).await;
    env.inject(feed_key(), chained(p0 + 48, p0 + 47)).await;
    fails_with(env.send(&[priced(env.fill_close_ix(1), feed_key())], &[]).await, ZkError::PriceNotNewer);
    env.step(1, p0 + 53).await;
    env.inject(feed_key(), chained(p0 + 51, p0 + 50)).await;
    env.send(&[priced(env.fill_close_ix(1), feed_key())], &[]).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Closed);
}

#[tokio::test]
async fn pyth_no_update_within_sixty_seconds_refunds_in_full() {
    let mut env = setup().await;
    env.init_pyth_market().await;
    env.inject(feed_key(), chained(T0, T0 - 1)).await;
    env.pyth_request().await;
    env.step(10, T0 + 70).await;
    let hist = Pubkey::new_unique();
    env.inject(hist, chained(T0 + 61, T0)).await;
    env.fill_with(hist).await.unwrap();
    env.assert_full_refund().await;
}

#[tokio::test]
async fn pyth_unusable_target_refunds_in_full() {
    let mut env = setup().await;
    env.init_pyth_market().await;
    env.inject(feed_key(), chained(T0, T0 - 1)).await;
    env.pyth_request().await;
    env.step(10, T0 + 5).await;
    // The fill price has a 3% confidence interval: unusable, so the request is over, from whichever account shows it.
    let hist = Pubkey::new_unique();
    env.inject(hist, raw_update(FEED, 100_000_000, 3_000_000, T0 + 1, T0, true)).await;
    env.fill_with(hist).await.unwrap();
    env.assert_full_refund().await;
}

#[tokio::test]
async fn pyth_dead_source_refunds_only_if_the_feed_never_moved() {
    let mut env = setup().await;
    env.init_pyth_market().await;
    env.inject(feed_key(), chained(T0, T0 - 1)).await;
    env.pyth_request().await;
    let deadline = env.account(1).await.request_slot + 10 + 4 * 150;
    env.step(10, T0 + 5).await;
    fails_with(env.fill_with(feed_key()).await, ZkError::PriceNotNewer);
    let now = env.slot().await;
    env.step(deadline - now, T0 + 300).await;
    // Another account showing the same old update proves nothing about the feed.
    let old = Pubkey::new_unique();
    env.inject(old, chained(T0, T0 - 1)).await;
    fails_with(env.fill_with(old).await, ZkError::PriceNotNewer);
    env.fill_with(feed_key()).await.unwrap();
    env.assert_full_refund().await;

    // If the pinned account has moved past the request, the fill price exists and must be shown instead.
    let mut env = setup().await;
    env.init_pyth_market().await;
    env.inject(feed_key(), chained(T0, T0 - 1)).await;
    env.pyth_request().await;
    let deadline = env.account(1).await.request_slot + 10 + 4 * 150;
    let now = env.slot().await;
    env.step(deadline + 1 - now, T0 + 300).await;
    env.inject(feed_key(), chained(T0 + 299, T0 + 298)).await;
    fails_with(env.fill_with(feed_key()).await, ZkError::NotFillTarget);
    assert_eq!(env.account(1).await.status, Status::PendingOpen);
}

#[tokio::test]
async fn pyth_late_path_opens_at_the_target() {
    let mut env = setup().await;
    env.init_pyth_market().await;
    env.inject(feed_key(), chained(T0, T0 - 1)).await;
    env.pyth_request().await;
    let window_end = env.account(1).await.request_slot + 10 + 300;
    let now = env.slot().await;
    env.step(window_end + 1 - now, T0 + 200).await;
    let hist = Pubkey::new_unique();
    env.inject(hist, raw_update(FEED, 100_200_000, 100_000, T0 + 1, T0, true)).await;
    env.fill_with(hist).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.entry_q64), (Status::PendingClose, zk::pyth_q64(100_200_000, -8).unwrap()));
    assert_eq!(a.close_mark_q64 & !zk::LATE_CLOSE_FLAG, (T0 + 1) as u128, "the late close's P0 is the fill price's publish time");
    assert!(a.close_requested_by_program(), "and the close is marked as the program's");
    assert_eq!(env.market().await.insurance, test_params().open_fee);
}

// ---- the stuck-open backstop on Pyth markets ---------------------------------------------------------------------------------------

/// The program cannot prove that no qualifying update exists, so on Pyth the authority's backstop stays available after
/// `STUCK_OPEN_SLOTS` and returns the whole tier, open fee included. The trader cannot call it. The refund removes only the fee bonus of
/// holding a request back: while only the operator's keeper posts Pyth fills, the operator still chooses between a late fill and
/// this refund after the stuck period.
#[tokio::test]
async fn pyth_stuck_open_refunds_the_full_tier() {
    // The feed account exists from genesis: program-test cannot make a long warp after a new account is injected with `set_account`.
    let mut data = chained(T0, T0 - 1);
    data[125..133].copy_from_slice(&1u64.to_le_bytes());
    let feed = Account { lamports: 10_000_000, data, owner: pyth::RECEIVER, executable: false, rent_epoch: u64::MAX };
    let mut env = setup_with(vec![(feed_key(), feed)]).await;
    env.init_pyth_market().await;
    env.pyth_request().await;
    let r = env.account(1).await.request_slot;
    let p = test_params();
    let window_end = r + p.fill_delay_slots + p.open_window_slots;
    let auth = env.authority.insecure_clone();
    let ix = env.resolve_stuck_ix(1, auth.pubkey());
    // Not stuck yet.
    env.warp(1).await;
    fails_with(env.send(&[ix], &[&auth]).await, ZkError::OpenNotStuck);
    // Stuck: the full tier comes back and insurance is untouched.
    let ts = T0 + 5;
    env.ctx.warp_to_slot(window_end + zk::STUCK_OPEN_SLOTS + 1).unwrap();
    env.set_ts(ts).await;
    let ix = env.resolve_stuck_ix(1, auth.pubkey());
    env.send(&[ix], &[&auth]).await.unwrap();
    env.assert_full_refund().await;
    env.assert_conserved().await;
    // Only the authority can call it.
    env.warp(1).await;
    let stranger = solana_sdk::signature::Keypair::new();
    let ix = env.resolve_stuck_ix(1, stranger.pubkey());
    fails_with(env.send(&[ix], &[&stranger]).await, ZkError::Unauthorized);
}
