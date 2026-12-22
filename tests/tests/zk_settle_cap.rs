//! F-Z3: `settle` refuses a payout above `collateral * max_payout_mult` before it looks at the proof.
//! The audit's own test needed the verifier bypassed; here the proof is junk on purpose, so the order of the checks is
//! what shows the cap is enforced on chain.
//! Run: cd tests && cargo test --test zk_settle_cap

mod zk_common;
use zk_common::*;

use ringside_zk_perps::testing::TEST_MARK_Q64;
use ringside_zk_perps::{Status, ZkError};

#[tokio::test]
async fn settle_over_cap_is_refused_before_the_proof() {
    let mut env = setup().await;
    // Any proof will do: neither amount below is the one it was made for.
    let (_, junk) = settle_fixture("settle_win");
    env.closed_at(TEST_MARK_Q64 * 11_000 / 10_000).await;
    let a = env.account(1).await;
    assert_eq!(a.status, Status::Closed);
    let cap = a.collateral * a.max_payout_mult as u64;
    assert_eq!(cap, 999 * USDC * 10);
    let o = env.owner.insecure_clone();
    let (lp0, vault0) = (env.market().await.lp_capital, env.token_balance(env.vault).await);

    // One unit above the cap: the cap answers, so it ran before the proof.
    let e = env.settle(1, &o, env.owner_usdc, cap + 1, junk).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::PayoutAboveCap));
    // The audit's shape: a payout of 2.6 x the cap, and the widest value.
    for p in [cap * 26 / 10, u64::MAX] {
        let e = env.settle(1, &o, env.owner_usdc, p, junk).await.unwrap_err();
        assert_eq!(custom_err(e), code(ZkError::PayoutAboveCap));
    }
    // Exactly at the cap the cap passes and the proof is what fails.
    let e = env.settle(1, &o, env.owner_usdc, cap, junk).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BadProof));

    // Nothing moved.
    assert_eq!(env.account(1).await.status, Status::Closed);
    assert_eq!(env.market().await.lp_capital, lp0);
    assert_eq!(env.token_balance(env.vault).await, vault0);
}
