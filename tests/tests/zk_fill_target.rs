//! OC-07: each pending open has one fill price, fixed by the price source's history (on Authority markets the first mark-ring entry
//! after the request), so the outcome is the same whoever fills and whenever. A refund returns the whole tier; an open executed after
//! the window opens and requests its close at once (the late path). `resolve_stuck_open` is the authority's backstop.

mod zk_common;
use zk_common::*;

use ringside_zk_perps as zk;
use solana_sdk::signature::{Keypair, Signer};
use zk::testing::{test_params, TEST_MARK_Q64};
use zk::{Status, ZkError, STUCK_OPEN_SLOTS};

const A: u128 = TEST_MARK_Q64;

/// The test tier (1,000 USDC, open fee 1 USDC).
fn tier() -> u64 {
    test_params().tiers[TIER as usize]
}

impl Env {
    /// Requests account 1 with the long fixture; returns (request_slot, earliest, window_end).
    async fn request_one(&mut self) -> (u64, u64, u64) {
        let f = open_fixture("open_long_ok");
        self.request(1, &f, TIER).await.unwrap();
        let r = self.account(1).await.request_slot;
        let earliest = r + test_params().fill_delay_slots;
        (r, earliest, earliest + test_params().open_window_slots)
    }

    async fn fill_as(&mut self, id: u64, filler: &Keypair) -> Result<(), solana_program_test::BanksClientError> {
        let ix = self.fill_ix_as(id, filler.pubkey());
        self.send(&[ix], &[filler]).await
    }

    async fn resolve_stuck_as(&mut self, id: u64, signer: &Keypair) -> Result<(), solana_program_test::BanksClientError> {
        let ix = self.resolve_stuck_ix(id, signer.pubkey());
        self.send(&[ix], &[signer]).await
    }

    /// Posts 65 marks after slot `r`, so the 64-entry ring no longer holds the first mark after the request.
    async fn wrap_ring_after(&mut self, r: u64) {
        for i in 1..=65u64 {
            self.at(r + i, A).await;
        }
    }

    async fn to_slot(&mut self, slot: u64) {
        let ts = self.ctx.banks_client.get_sysvar::<solana_sdk::clock::Clock>().await.unwrap().unix_timestamp;
        self.ctx.warp_to_slot(slot).unwrap();
        self.set_ts(ts).await;
    }

    /// Asserts account 1 ended in a full refund (tier back, insurance untouched, no liability left).
    /// After `resolve_stuck_open`: the collateral is back and the open fee is insurance.
    async fn assert_collateral_refund(&mut self) {
        let a = self.account(1).await;
        assert_eq!(a.status, Status::Done);
        assert_eq!(a.close_mark_q64, 0);
        let fee = test_params().open_fee;
        assert_eq!(self.token_balance(self.owner_usdc).await, 10_000 * USDC - fee, "the collateral is back, the open fee is not");
        let m = self.market().await;
        assert_eq!(m.insurance, fee, "the open fee is kept as insurance");
        assert_eq!((m.liable_accounts, m.liable_payout_total, m.liable_tier_total, m.open_accounts), (0, 0, 0, 0));
    }

    async fn assert_full_refund(&mut self, insurance_before: u64) {
        let a = self.account(1).await;
        assert_eq!(a.status, Status::Done);
        assert_eq!(a.close_mark_q64, 0, "P0 is not left behind as a close mark");
        assert_eq!(self.token_balance(self.owner_usdc).await, 10_000 * USDC, "the whole tier, open fee included, is back");
        let m = self.market().await;
        assert_eq!(m.insurance, insurance_before, "the open fee is not kept");
        assert_eq!((m.liable_accounts, m.liable_payout_total, m.liable_tier_total, m.open_accounts), (0, 0, 0, 0));
    }
}

#[tokio::test]
async fn fill_price_is_the_first_mark_after_the_request() {
    let mut env = setup().await;
    env.ready().await;
    let (r, _, _) = env.request_one().await;
    let x1 = A * 10_020 / 10_000;
    env.at(r + 5, x1).await;
    env.at(r + 60, A * 9_990 / 10_000).await;
    env.to_slot(r + 70).await;
    env.fill(1).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.entry_q64), (Status::Open, x1));
    assert_eq!((a.close_mark_q64, a.close_index), (0, 0));
}

#[tokio::test]
async fn fill_too_early_and_not_yet_published() {
    let mut env = setup().await;
    env.ready().await;
    let (r, earliest, window_end) = env.request_one().await;
    env.to_slot(r + 5).await;
    assert_eq!(custom_err(env.fill(1).await.unwrap_err()), code(ZkError::FillTooEarly));
    env.to_slot(earliest).await;
    assert_eq!(custom_err(env.fill(1).await.unwrap_err()), code(ZkError::PriceNotNewer));
    env.to_slot(window_end).await;
    assert_eq!(custom_err(env.fill(1).await.unwrap_err()), code(ZkError::PriceNotNewer));
    assert_eq!(env.account(1).await.status, Status::PendingOpen);
}

#[tokio::test]
async fn no_mark_in_window_refunds_the_open_fee() {
    let mut env = setup().await;
    env.ready().await;
    let liable0 = env.market().await.liable_payout_total;
    let (_, _, window_end) = env.request_one().await;
    env.to_slot(window_end + 1).await;
    env.fill(1).await.unwrap();
    env.assert_full_refund(0).await;
    assert_eq!(env.market().await.liable_payout_total, liable0);
}

#[tokio::test]
async fn mark_only_after_window_is_a_refund_not_a_fill() {
    let mut env = setup().await;
    env.ready().await;
    let (_, _, window_end) = env.request_one().await;
    env.at(window_end + 1, A).await; // inside the band, but after the window: proof that no mark came in time
    env.fill(1).await.unwrap();
    env.assert_full_refund(0).await;
}

#[tokio::test]
async fn first_mark_outside_band_refunds_even_if_later_marks_return() {
    let mut env = setup().await;
    env.ready().await;
    let (r, earliest, _) = env.request_one().await;
    env.at(r + 5, A * 10_500 / 10_000).await;
    env.at(r + 7, A).await;
    env.to_slot(earliest).await;
    env.fill(1).await.unwrap();
    env.assert_full_refund(0).await;
    env.warp(1).await;
    assert_eq!(custom_err(env.fill(1).await.unwrap_err()), code(ZkError::WrongStatus));
}

#[tokio::test]
async fn unfilled_open_after_window_opens_late_and_requests_close() {
    let mut env = setup().await;
    env.ready().await;
    let (r, _, window_end) = env.request_one().await;
    env.at(r + 5, A).await;
    env.to_slot(window_end + 5).await;
    env.fill(1).await.unwrap();
    let a = env.account(1).await;
    let slot = env.slot().await;
    assert_eq!((a.status, a.entry_q64, a.request_slot), (Status::PendingClose, A, slot));
    assert_eq!((a.close_mark_q64, a.close_index, a.out_of_range_since), (0, 0, 0), "Authority P0 is 0");
    let m = env.market().await;
    assert_eq!((m.open_accounts, m.insurance), (1, test_params().open_fee), "the open fee is earned as for any open");
    assert_eq!(env.token_balance(env.owner_usdc).await, 10_000 * USDC - tier());
    // The usual close fill follows.
    let close = A * 10_010 / 10_000;
    env.at(slot + test_params().fill_delay_slots, close).await;
    env.fill_close(1).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.close_mark_q64), (Status::Closed, close));
}

#[tokio::test]
async fn late_path_never_returns_the_open_fee() {
    let mut env = setup().await;
    env.ready().await;
    let (r, _, window_end) = env.request_one().await;
    env.at(r + 5, A).await;
    env.to_slot(window_end + 5).await;
    let auth = env.authority.insecure_clone();
    assert_eq!(custom_err(env.resolve_stuck_as(1, &auth).await.unwrap_err()), code(ZkError::OpenNotStuck));
    let o = env.owner.insecure_clone();
    env.fill_as(1, &o).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::PendingClose);
    assert_eq!(env.token_balance(env.owner_usdc).await, 10_000 * USDC - tier(), "no fill pays the owner anything");
    assert_eq!(env.market().await.insurance, test_params().open_fee);
}

#[tokio::test]
async fn legacy_request_before_ext_init_refunds_in_full() {
    let mut env = setup().await;
    env.ready().await;
    let (r, earliest, _) = env.request_one().await;
    // As if the extension had been created after the request (a request made under the old binary).
    env.force_ext(|e| e.init_slot = r + 1).await;
    env.at(r + 5, A).await;
    env.to_slot(earliest).await;
    env.fill(1).await.unwrap();
    env.assert_full_refund(0).await;
}

#[tokio::test]
async fn ring_wrap_needs_the_authority_backstop() {
    let mut env = setup().await;
    env.ready().await;
    let (r, _, window_end) = env.request_one().await;
    for i in 1..=65u64 {
        env.at(r + i, A).await;
    }
    env.to_slot(r + 70).await;
    assert_eq!(custom_err(env.fill(1).await.unwrap_err()), code(ZkError::MarkHistoryWrapped));
    let stranger = Keypair::new();
    assert_eq!(custom_err(env.resolve_stuck_as(1, &stranger).await.unwrap_err()), code(ZkError::Unauthorized));
    let auth = env.authority.insecure_clone();
    env.to_slot(window_end + STUCK_OPEN_SLOTS).await;
    assert_eq!(custom_err(env.resolve_stuck_as(1, &auth).await.unwrap_err()), code(ZkError::OpenNotStuck));
    env.to_slot(window_end + STUCK_OPEN_SLOTS + 1).await;
    env.resolve_stuck_as(1, &auth).await.unwrap();
    env.assert_collateral_refund().await;    env.assert_conserved().await;
}

/// A-M1: while the fill price can still be shown from the ring, the backstop is refused; the request is ended by `fill_open`.
#[tokio::test]
async fn authority_stuck_open_with_the_ring_not_wrapped_is_refused() {
    let mut env = setup().await;
    env.ready().await;
    let (r, _, window_end) = env.request_one().await;
    // The fill price exists and is inside the band, but nobody fills the request.
    env.at(r + 3, A * 10_010 / 10_000).await;
    env.to_slot(window_end + STUCK_OPEN_SLOTS + 1).await;
    let auth = env.authority.insecure_clone();
    assert_eq!(custom_err(env.resolve_stuck_as(1, &auth).await.unwrap_err()), code(ZkError::FillEvidenceAvailable));
    assert_eq!(env.account(1).await.status, Status::PendingOpen, "nothing moved");
    env.assert_conserved().await;
    // The request is still ended by the deterministic fill (late path: it opens at the first mark and requests its close).
    env.fill(1).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.entry_q64), (Status::PendingClose, A * 10_010 / 10_000));
    env.assert_conserved().await;
}

/// The same with no mark posted at all after the request: `fill_open` proves the refund, so the backstop is not needed.
#[tokio::test]
async fn authority_stuck_open_with_no_mark_posted_is_refused_and_fill_open_refunds_in_full() {
    let mut env = setup().await;
    env.ready().await;
    let (_, _, window_end) = env.request_one().await;
    env.to_slot(window_end + STUCK_OPEN_SLOTS + 1).await;
    let auth = env.authority.insecure_clone();
    assert_eq!(custom_err(env.resolve_stuck_as(1, &auth).await.unwrap_err()), code(ZkError::FillEvidenceAvailable));
    env.fill(1).await.unwrap();
    env.assert_full_refund(0).await;
    env.assert_conserved().await;
}

/// A-M1: a request made before the market's extension cannot be shown from the ring: the backstop keeps the legacy refund
/// (collateral back, open fee to insurance).
#[tokio::test]
async fn legacy_stuck_open_returns_the_collateral_only() {
    let mut env = setup().await;
    env.ready().await;
    let (r, _, window_end) = env.request_one().await;
    env.force_ext(|e| e.init_slot = r + 1).await;
    env.to_slot(window_end + STUCK_OPEN_SLOTS + 1).await;
    let auth = env.authority.insecure_clone();
    env.resolve_stuck_as(1, &auth).await.unwrap();
    env.assert_collateral_refund().await;
    env.assert_conserved().await;
}

#[tokio::test]
async fn resolve_stuck_open_refunds_to_the_claim_account_when_the_owner_has_none() {
    let mut env = setup().await;
    env.ready().await;
    let (r, _, window_end) = env.request_one().await;
    env.wrap_ring_after(r).await;
    let owner_usdc = env.owner_usdc;
    env.drop_token_account(owner_usdc).await;
    env.to_slot(window_end + STUCK_OPEN_SLOTS + 1).await;
    let auth = env.authority.insecure_clone();
    env.resolve_stuck_as(1, &auth).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Done);
    assert_eq!(env.claim_balance(&env.owner.pubkey()).await, Some(tier() - test_params().open_fee));
    env.assert_conserved().await;
    // A second call finds nothing pending.
    env.warp(1).await;
    assert_eq!(custom_err(env.resolve_stuck_as(1, &auth).await.unwrap_err()), code(ZkError::WrongStatus));
}

/// Z-OC7a / Z-OC7b: the same history gives the same entry and the same insurance delta for every caller and execution slot; only the
/// side of the window decides Open or PendingClose, and no case pays the open fee back.
#[tokio::test]
async fn fill_open_outcome_is_independent_of_slot_and_caller() {
    let x1 = A * 10_030 / 10_000;
    for offset in [0u64, 1, 300, 301, 350] {
        for caller in 0..3 {
            let mut env = setup().await;
            env.ready().await;
            let (r, earliest, window_end) = env.request_one().await;
            env.at(r + 3, x1).await;
            env.at(r + 8, A * 9_950 / 10_000).await; // a later mark never matters
            let at = earliest + offset;
            env.to_slot(at).await;
            match caller {
                0 => env.fill(1).await.unwrap(), // the keeper (the transaction's payer)
                1 => {
                    let o = env.owner.insecure_clone();
                    env.fill_as(1, &o).await.unwrap()
                }
                _ => env.fill_as(1, &Keypair::new()).await.unwrap(),
            }
            let a = env.account(1).await;
            let want = if at <= window_end { Status::Open } else { Status::PendingClose };
            assert_eq!((a.status, a.entry_q64), (want, x1), "offset {offset} caller {caller}");
            assert_eq!(env.market().await.insurance, test_params().open_fee, "offset {offset} caller {caller}");
            assert_eq!(env.token_balance(env.owner_usdc).await, 10_000 * USDC - tier(), "offset {offset} caller {caller}");
        }
    }
}
