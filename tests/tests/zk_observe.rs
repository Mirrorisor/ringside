//! ZKP-05: a position is forfeited only if the price stayed out of its range for the whole grace period.
//! Authority markets: the forfeit checks every mark posted during grace (the mark ring). Pyth markets: anyone can post in-range
//! evidence published after the clock started (observe_in_range).

mod zk_common;
use zk_common::*;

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

const A: u128 = TEST_MARK_Q64;
const FEED: [u8; 32] = [0xe6; 32];
const T0: i64 = 1_800_000_000;
/// $1.00 (8 decimals): inside the proved range.
const IN: i64 = 100_000_000;

/// A PriceUpdateV2 for `FEED` at `price` with confidence `conf`, published at `publish` after an update at `prev` (Full verification).
fn pyth_update(price: i64, conf: u64, publish: i64, prev: i64) -> Vec<u8> {
    let mut d = pyth::PRICE_UPDATE_V2_DISC.to_vec();
    d.extend([0u8; 32]);
    d.push(1);
    d.extend(FEED);
    d.extend(price.to_le_bytes());
    d.extend(conf.to_le_bytes());
    d.extend((-8i32).to_le_bytes());
    d.extend(publish.to_le_bytes());
    d.extend(prev.to_le_bytes());
    d.extend(price.to_le_bytes());
    d.extend(conf.to_le_bytes());
    d.extend(0u64.to_le_bytes());
    d.push(0);
    d
}

fn feed_key() -> Pubkey {
    pyth::feed_account(0, &FEED)
}

fn priced(mut ix: Instruction, key: Pubkey) -> Instruction {
    ix.accounts.push(AccountMeta::new_readonly(key, false));
    ix
}

fn fails_with(r: Result<(), solana_program_test::BanksClientError>, e: ZkError) {
    assert_eq!(custom_err(r.expect_err("must fail")), code(e));
}

impl Env {
    /// Writes an update to `key` owned by the Pyth receiver, stamped as posted in the current slot.
    async fn inject(&mut self, key: Pubkey, mut data: Vec<u8>) {
        let slot = self.slot().await;
        data[125..133].copy_from_slice(&slot.to_le_bytes());
        let acc = Account { lamports: 10_000_000, data, owner: pyth::RECEIVER, executable: false, rent_epoch: u64::MAX };
        self.ctx.set_account(&key, &AccountSharedData::from(acc));
    }

    /// One slot at a time (see zk_pyth.rs), then the clock at `ts`.
    async fn step(&mut self, slots: u64, ts: i64) {
        for _ in 0..slots {
            self.warp(1).await;
        }
        self.set_ts(ts).await;
    }

    /// A Pyth market with account 1 open at $1, then marked out of range by an update published at T0 + 10.
    async fn pyth_open_out_of_range(&mut self) {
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
        self.inject(feed_key(), pyth_update(IN, 100_000, T0, T0 - 1)).await;
        let f = open_fixture("open_long_ok");
        let o = self.owner.insecure_clone();
        let ix = priced(self.request_ix(1, &f, TIER), feed_key());
        self.send(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix], &[&o]).await.unwrap();
        self.step(10, T0 + 4).await;
        self.inject(feed_key(), pyth_update(IN, 100_000, T0 + 3, T0)).await;
        let ix = priced(self.fill_ix(1), feed_key());
        self.send(&[ix], &[]).await.unwrap();
        assert_eq!(self.account(1).await.status, Status::Open);
        self.step(1, T0 + 10).await;
        let out = self.out_price().await;
        self.pyth_oor(out, T0 + 10, T0 + 3).await;
        let a = self.account(1).await;
        assert!(a.out_of_range_since > 0);
        assert_eq!(a.close_index, (T0 + 10) as u128, "oor_since_src is the publish time that started the clock");
    }

    /// Posts `price` published at `publish` to the feed account and sends mark_out_of_range with it.
    async fn pyth_oor(&mut self, price: i64, publish: i64, prev: i64) {
        self.inject(feed_key(), pyth_update(price, 100_000, publish, prev)).await;
        let ix = priced(self.oor_ix(1), feed_key());
        self.send(&[ix], &[]).await.unwrap();
    }

    /// observe_in_range with an update at a fresh receiver account.
    async fn observe_with(&mut self, data: Vec<u8>) -> Result<(), solana_program_test::BanksClientError> {
        let key = Pubkey::new_unique();
        self.inject(key, data).await;
        let ix = priced(self.observe_in_range_ix(1), key);
        self.send(&[ix], &[]).await
    }

    /// A price (8 decimals) just below account 1's `lo`.
    async fn out_price(&mut self) -> i64 {
        let lo = self.account(1).await.lo;
        ((lo * 100_000_000) >> 64) as i64 - 1_000
    }

    async fn assert_clock_reset(&mut self) {
        let a = self.account(1).await;
        assert_eq!((a.out_of_range_since, a.oor_price_slot, a.close_index), (0, 0, 0), "clock reset");
    }
}

// ---------------------------------------------------------------- Authority: the ring check in forfeit

#[tokio::test]
async fn ring_check_allows_a_genuinely_continuous_forfeit() {
    let mut env = setup().await;
    let since = env.open_and_out_of_range().await;
    let lo = env.account(1).await.lo;
    env.observe_until(since + test_params().grace_slots, lo - 1).await;
    fails_with(env.observe_in_range(1).await, ZkError::NotInRange);
    env.forfeit(1).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Forfeited, "every mark during grace was out of range");
}

#[tokio::test]
async fn ring_check_resets_when_history_cannot_cover_the_grace_window() {
    let mut env = setup().await;
    let since = env.open_and_out_of_range().await;
    let lo = env.account(1).await.lo;
    // 65 more marks, all out of range: the ring (64 entries) no longer reaches the clock's start.
    for i in 1..=65u64 {
        env.at(since + 4 * i, lo - 1).await;
        if i % 20 == 0 {
            env.mark_oor(1).await.unwrap();
        }
    }
    env.at(since + test_params().grace_slots, lo - 1).await;
    env.mark_oor(1).await.unwrap();
    env.forfeit(1).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Open, "not verifiable, so not forfeited");
    env.assert_clock_reset().await;
}

#[tokio::test]
async fn observe_in_range_on_pending_close_keeps_zkp02_relief_correct() {
    let mut env = setup().await;
    env.open_for_refresh().await;
    let o = env.owner.insecure_clone();
    env.request_close(1, &o).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::PendingClose);
    let lo = env.account(1).await.lo;
    let s0 = env.slot().await;
    // Out, then back in range (a ring entry), shown by observe_in_range.
    env.at(s0 + 5, lo - 1).await;
    env.mark_oor(1).await.unwrap();
    let since1 = env.account(1).await.out_of_range_since;
    assert!(since1 > 0);
    env.at(since1 + 50, A).await;
    env.observe_in_range(1).await.unwrap();
    env.assert_clock_reset().await;
    // Out again for a full grace: forfeited, and the relief is computed on this run (it started after the close request).
    env.at(since1 + 60, lo - 1).await;
    env.mark_oor(1).await.unwrap();
    let since2 = env.account(1).await.out_of_range_since;
    assert_eq!(since2, since1 + 60);
    env.observe_until(since2 + test_params().grace_slots, lo - 1).await;
    env.forfeit(1).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.forfeit_penalty_bps), (Status::Forfeited, 0));
}

#[tokio::test]
async fn legacy_running_clock_has_no_in_range_proof() {
    let mut env = setup().await;
    let since = env.open_and_out_of_range().await;
    let lo = env.account(1).await.lo;
    // A clock started before this release has no source time.
    env.force_account(1, |a| a.close_index = 0).await;
    env.at(since + 50, A).await;
    fails_with(env.observe_in_range(1).await, ZkError::NotInRange);
    // The forfeit ring check uses slots, so it still sees the in-range mark.
    env.observe_until(since + test_params().grace_slots, lo - 1).await;
    env.forfeit(1).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Open);
    env.assert_clock_reset().await;
}

// ---------------------------------------------------------------- Pyth: observe_in_range

#[tokio::test]
async fn mark_out_of_range_records_the_source_time() {
    let mut env = setup().await;
    env.pyth_open_out_of_range().await;
    let since = env.account(1).await.out_of_range_since;
    // Still out: the clock keeps running with its original source time.
    env.step(1, T0 + 12).await;
    let out = env.out_price().await;
    env.pyth_oor(out, T0 + 12, T0 + 10).await;
    let a = env.account(1).await;
    assert_eq!((a.out_of_range_since, a.close_index), (since, (T0 + 10) as u128));
    // Back in range: everything resets.
    env.step(1, T0 + 14).await;
    env.pyth_oor(IN, T0 + 14, T0 + 12).await;
    env.assert_clock_reset().await;
}

#[tokio::test]
async fn observe_in_range_resets_with_a_later_in_range_pyth_update() {
    let mut env = setup().await;
    env.pyth_open_out_of_range().await;
    env.step(1, T0 + 12).await;
    // Anyone can post an in-range update published after the clock started, from any receiver account.
    env.observe_with(pyth_update(IN, 100_000, T0 + 11, T0 + 10)).await.unwrap();
    env.assert_clock_reset().await;
    assert_eq!(env.account(1).await.status, Status::Open);
}

/// A clock started because the range expired records no earlier than the expiry, even when the pinned price was published before it:
/// an in-range price from before the expiry is not evidence for it.
#[tokio::test]
async fn an_expiry_started_clock_takes_no_evidence_from_before_the_expiry() {
    let mut env = setup().await;
    env.pyth_open_out_of_range().await;
    env.step(1, T0 + 12).await;
    env.observe_with(pyth_update(IN, 100_000, T0 + 11, T0 + 10)).await.unwrap();
    env.assert_clock_reset().await;
    env.force_account(1, |a| a.range_expiry = T0 + 20).await;
    env.step(1, T0 + 25).await;
    // In range, but expired by validator time; the pinned price was published before the expiry.
    env.pyth_oor(IN, T0 + 15, T0 + 11).await;
    let a = env.account(1).await;
    assert!(a.out_of_range_since > 0, "expiry starts the clock");
    assert_eq!(a.close_index, (T0 + 20) as u128, "the clock's source time is the expiry");
    fails_with(env.observe_with(pyth_update(IN, 100_000, T0 + 18, T0 + 15)).await, ZkError::NotInRange);
    fails_with(env.observe_with(pyth_update(IN, 100_000, T0 + 22, T0 + 18)).await, ZkError::NotInRange);
}

#[tokio::test]
async fn observe_in_range_refuses_stale_out_of_range_or_expired_evidence() {
    let mut env = setup().await;
    env.pyth_open_out_of_range().await;
    env.step(1, T0 + 12).await;
    // Published no later than the update that started the clock.
    fails_with(env.observe_with(pyth_update(IN, 100_000, T0 + 10, T0 + 9)).await, ZkError::NotInRange);
    // Out of range.
    let out = env.out_price().await;
    fails_with(env.observe_with(pyth_update(out, 100_000, T0 + 11, T0 + 10)).await, ZkError::NotInRange);
    // Confidence 3%: unusable.
    fails_with(env.observe_with(pyth_update(IN, 3_000_000, T0 + 11, T0 + 10)).await, ZkError::NotInRange);
    // Published in the future.
    fails_with(env.observe_with(pyth_update(IN, 100_000, T0 + 18, T0 + 10)).await, ZkError::NotInRange);
    // Published after the range expired.
    let expiry = env.account(1).await.range_expiry;
    env.force_account(1, |a| a.range_expiry = T0 + 11).await;
    fails_with(env.observe_with(pyth_update(IN, 100_000, T0 + 12, T0 + 11)).await, ZkError::NotInRange);
    env.force_account(1, |a| a.range_expiry = expiry).await;
    assert!(env.account(1).await.out_of_range_since > 0, "still running");
    // The same evidence with the real expiry is accepted.
    env.observe_with(pyth_update(IN, 100_000, T0 + 12, T0 + 11)).await.unwrap();
    env.assert_clock_reset().await;
}
