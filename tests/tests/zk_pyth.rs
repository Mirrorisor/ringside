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
    let price: i64 = 100_000_000;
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

    async fn init_pyth_market(&mut self) {
        let mut p = test_params();
        p.price_source = PriceSource::Pyth(FEED);
        let a = self.authority.insecure_clone();
        let ix = self.init_ix_with(TEST_MARKET_ID, p, a.pubkey(), a.pubkey());
        self.send(&[ix], &[&a]).await.unwrap();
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
    env.request_close(1, &o).await.unwrap();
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
