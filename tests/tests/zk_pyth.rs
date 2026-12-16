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

    // The same newer price in an account other than the feed's push-oracle account is refused.
    let decoy = Pubkey::new_unique();
    let slot = env.slot().await;
    env.post_to(decoy, T0 + 3, slot);
    fails_with(env.send(&[priced(env.fill_ix(1), decoy)], &[]).await, ZkError::BadPriceAccount);
    fails_with(env.send(&[env.fill_ix(1)], &[]).await, ZkError::BadPriceAccount);

    // A price published after the request fills at that price. (A new slot first, so the transaction is not
    // the identical one that already failed.)
    env.step(1, T0 + 4).await;
    env.post(T0 + 3).await;
    env.send(&[priced(env.fill_ix(1), feed_key())], &[]).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.entry_q64), (Status::Open, TEST_MARK_Q64));

    // Close: request at T0 + 10, then the same rule for the close price.
    env.step(1, T0 + 10).await;
    env.send(&[priced(env.request_close_ix(1, o.pubkey()), feed_key())], &[&o]).await.unwrap();
    assert_eq!(env.account(1).await.closed_ts, T0 + 10);
    env.step(10, T0 + 14).await;
    env.post(T0 + 9).await;
    fails_with(env.send(&[priced(env.fill_close_ix(1), feed_key())], &[]).await, ZkError::PriceNotNewer);
    env.step(1, T0 + 14).await;
    env.post(T0 + 13).await;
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
    env.post_price(100_450_000, T0 + 7).await;
    env.send(&[priced(env.fill_ix(1), feed_key())], &[]).await.unwrap();
    let a = env.account(1).await;
    assert_eq!(a.status, Status::Open);
    assert_eq!(a.entry_q64, (100_450_000u128 << 64) / 100_000_000);
}

/// A feed that keeps posting updates too uncertain to use must not lock an escrow: like a stale feed, past the
/// stale deadline the fill refunds the full tier. A wrong account holding such an update never counts.
#[tokio::test]
async fn pyth_fill_past_the_deadline_refunds_when_the_feed_has_no_usable_price() {
    let mut env = setup().await;
    env.init_pyth_market().await;
    env.post(T0).await;
    let f = open_fixture("open_long_ok");
    let o = env.owner.insecure_clone();
    let ix = priced(env.request_ix(1, &f, TIER), feed_key());
    env.send(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix], &[&o]).await.unwrap();
    let a = env.account(1).await;
    let deadline = a.request_slot + 10 + 4 * 150;

    // Before the deadline the keeper is told to retry.
    env.step(10, T0 + 5).await;
    env.post_wide_to(feed_key(), T0 + 4).await;
    fails_with(env.send(&[priced(env.fill_ix(1), feed_key())], &[]).await, ZkError::BadPriceAccount);
    assert_eq!(env.account(1).await.status, Status::PendingOpen);

    // Past it, a decoy account with the same unusable update is still refused...
    let now = env.slot().await;
    env.step(deadline + 1 - now, T0 + 300).await;
    let decoy = Pubkey::new_unique();
    env.post_wide_to(decoy, T0 + 299).await;
    fails_with(env.send(&[priced(env.fill_ix(1), decoy)], &[]).await, ZkError::BadPriceAccount);
    // ...and the feed's own account refunds the whole tier, open fee included.
    env.post_wide_to(feed_key(), T0 + 299).await;
    env.send(&[priced(env.fill_ix(1), feed_key())], &[]).await.unwrap();
    let m = env.market().await;
    assert_eq!(env.account(1).await.status, Status::Done);
    assert_eq!(env.token_balance(env.owner_usdc).await, 10_000 * USDC);
    assert_eq!((m.liable_accounts, m.open_accounts, m.insurance), (0, 0, 0));
}

/// Fills take only a price published in the last 30 s (requests still take up to 120 s), so whoever fills has little choice among
/// recent updates to post.
#[tokio::test]
async fn pyth_fill_needs_a_price_published_in_the_last_30_seconds() {
    let mut env = setup().await;
    env.init_pyth_market().await;
    env.post(T0).await;
    let f = open_fixture("open_long_ok");
    let o = env.owner.insecure_clone();
    let ix = priced(env.request_ix(1, &f, TIER), feed_key());
    env.send(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix], &[&o]).await.unwrap();

    // Published after the request but 31 s before the fill: the keeper is told to retry.
    env.step(10, T0 + 40).await;
    env.post(T0 + 9).await;
    fails_with(env.send(&[priced(env.fill_ix(1), feed_key())], &[]).await, ZkError::StaleMark);
    assert_eq!(env.account(1).await.status, Status::PendingOpen);

    // 30 s old: fills.
    env.step(1, T0 + 40).await;
    env.post(T0 + 10).await;
    env.send(&[priced(env.fill_ix(1), feed_key())], &[]).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Open);
}
