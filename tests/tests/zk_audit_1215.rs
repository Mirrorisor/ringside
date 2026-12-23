//! Audit 15 Dec 2026: proof-of-concept tests, ported so they prove the fixes. Each keeps its original name and its original
//! exploit steps, and now asserts that the exploit fails.
//! Run: cd tests && cargo test --features devnet --test zk_audit_1215
//!
//! ZKP-05: a forfeit checks every mark posted during grace, so one in-range spell resets the clock.
//! ZKP-04: a refund cannot be blocked by the owner's token account, and a request that ends is no longer liable.

mod zk_common;
use zk_common::*;

use ringside_zk_perps as zk;
use zk::testing::{test_params, TEST_MARK_Q64};
use solana_sdk::signature::Signer;
use zk::Status;

const A: u128 = TEST_MARK_Q64;

#[tokio::test]
async fn zkp04_refund_path_blocked_by_missing_owner_token_account() {
    let mut env = setup().await;
    env.ready().await;
    let f = open_fixture("open_long_ok");
    env.request(1, &f, TIER).await.unwrap();
    let reserved = env.market().await.liable_payout_total;
    assert!(reserved > 0);
    let owner_usdc = env.owner_usdc;
    env.drop_token_account(owner_usdc).await;

    // After the delay the mark is 5% up, outside the proven band: the fill must refund. It no longer needs the owner's token account:
    // the refund lands in the owner's claim account and the request ends.
    env.warp(10).await;
    env.set_mark(A * 10_500 / 10_000).await;
    env.fill(1).await.expect("the refund does not need the owner's token account");
    let a = env.account(1).await;
    assert_eq!(a.status, Status::Done);
    let tier = a.collateral + a.open_fee_paid;
    assert_eq!(env.claim_balance(&env.owner.pubkey()).await, Some(tier), "the whole tier is waiting in the claim account");
    assert_eq!(env.market().await.liable_payout_total, 0, "the reserve is released at the refund");

    // The 'open later at a band price' choice is gone: the request is over.
    env.warp(100).await;
    env.set_mark(A).await;
    let e = env.fill(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(zk::ZkError::WrongStatus));
    assert_eq!(env.account(1).await.status, Status::Done);

    // The owner can take the refund as soon as they have a token account again.
    env.ctx.set_account(&owner_usdc, &packed_token(env.owner.pubkey(), 0).into());
    let o = env.owner.insecure_clone();
    let ix = env.withdraw_claim_ix(o.pubkey(), owner_usdc);
    env.send(&[ix], &[&o]).await.unwrap();
    assert_eq!(env.token_balance(owner_usdc).await, tier);
    assert_eq!(env.claim_balance(&o.pubkey()).await, Some(0));
}

#[tokio::test]
async fn zkp04b_dead_request_without_owner_token_account_stays_liable_forever() {
    let mut env = setup().await;
    env.ready().await;
    let f = open_fixture("open_long_ok");
    env.request(1, &f, TIER).await.unwrap();
    let liable = env.market().await.liable_payout_total;
    let insurance0 = env.market().await.insurance;
    let owner_usdc = env.owner_usdc;
    env.drop_token_account(owner_usdc).await;
    // Past the open window and the stale deadline. The only mark after the request comes after the window, so the fill price is a
    // refund (OC-07), and now one can be paid.
    env.warp(10 + test_params().open_window_slots + 4 * test_params().max_mark_age_slots + 10).await;
    env.set_mark(A).await;
    env.fill(1).await.expect("a dead request ends even though the owner has no token account");
    let a = env.account(1).await;
    assert_eq!(a.status, Status::Done);
    let m = env.market().await;
    assert_eq!(m.liable_payout_total, liable - (a.collateral as u128 + a.open_fee_paid as u128) * a.max_payout_mult as u128, "no longer liable");
    assert_eq!((m.liable_accounts, m.liable_tier_total), (0, 0));
    // OC-07: a refund returns the open fee too, so the claim is the full tier and insurance is unchanged.
    assert_eq!(m.insurance, insurance0);
    assert_eq!(env.claim_balance(&env.owner.pubkey()).await, Some(a.collateral + a.open_fee_paid));
    assert_eq!(a.close_mark_q64, 0);
}

// ---------- ZKP-05: selective observation forfeits a position that was back in range between observations ----------

#[tokio::test]
async fn zkp05_selective_out_of_range_observation_forfeits_a_mostly_in_range_position() {
    let mut env = setup().await;
    let since = env.open_and_out_of_range().await;
    let lo = env.account(1).await.lo;
    // The price dips just below lo every ~100 slots and sits back in range in between. A hostile keeper calls mark_out_of_range only
    // on the dips; nobody happens to observe the in-range spells. The gap rule (<= 150 slots) is satisfied every time.
    let mut s = since;
    while s + 100 < since + test_params().grace_slots {
        env.at(s + 50, A).await; // back in range (mark == centre), unobserved
        env.at(s + 100, lo - 1).await; // dip
        env.mark_oor(1).await.unwrap();
        s += 100;
    }
    env.at(s + 50, A).await;
    env.at(since + test_params().grace_slots, lo - 1).await;
    // Fixed: the in-range marks are in the ring, so the forfeit resets the clock (Ok) and the position stays open.
    env.forfeit(1).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.out_of_range_since, a.close_index), (Status::Open, 0, 0));
}
