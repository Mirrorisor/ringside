//! An account address can be used again after `close_account`. `ZkAccount::created_slot`, the slot the account was created in, tells
//! each use apart: it is set by the open request, nothing changes it afterwards, and two uses of one address never share it.

mod zk_common;
use zk_common::*;

use solana_sdk::{compute_budget::ComputeBudgetInstruction, signature::Signer};

use ringside_zk_perps as zk;
use zk::testing::TEST_MARK_Q64;
use zk::{Status, ZkAccount, ZkError};

/// Closes the finished account 1 and requests it again, both in one transaction.
async fn close_and_request_again(env: &mut Env) -> ZkAccount {
    let o = env.owner.insecure_clone();
    let f = open_fixture("open_long_ok");
    let life = env.life(1).await;
    let ixs = [ComputeBudgetInstruction::set_compute_unit_limit(400_000), env.close_account_ix(1, o.pubkey(), life), env.request_ix(1, &f, TIER)];
    env.send(&ixs, &[&o]).await.unwrap();
    env.account(1).await
}

/// Account 1, created at `first`, is finished: the next use of its address has a later creation slot.
async fn next_life_has_a_later_slot(env: &mut Env, first: u64) {
    let done = env.account(1).await;
    assert_eq!((done.status, done.created_slot), (Status::Done, first));
    assert!(env.slot().await > first, "it finished after the slot it was created in");
    env.set_mark(TEST_MARK_Q64).await;
    let now = env.slot().await;
    let next = close_and_request_again(env).await;
    assert_eq!((next.status, next.created_slot), (Status::PendingOpen, now));
    assert!(next.created_slot > first);
}

async fn requested(env: &mut Env) -> u64 {
    env.ready().await;
    let f = open_fixture("open_long_ok");
    let now = env.slot().await;
    env.request(1, &f, TIER).await.unwrap();
    assert_eq!(env.account(1).await.created_slot, now);
    now
}

#[tokio::test]
async fn the_creation_slot_is_kept_for_the_whole_life() {
    let mut env = setup().await;
    env.open_for_refresh().await;
    let a = env.account(1).await;
    let first = a.created_slot;
    assert_eq!(first, a.request_slot, "set by the open request");
    let o = env.owner.insecure_clone();
    env.request_close(1, &o).await.unwrap();
    let a = env.account(1).await;
    assert!(a.request_slot > first, "the close request has its own slot");
    assert_eq!(a.created_slot, first);
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64 * 11_000 / 10_000).await;
    env.fill_close(1).await.unwrap();
    assert_eq!(env.account(1).await.created_slot, first);
    let (p, proof) = settle_fixture("settle_win");
    let dest = env.owner_usdc;
    env.settle(1, &o, dest, p, proof).await.unwrap();
    next_life_has_a_later_slot(&mut env, first).await;
}

/// Nothing ends or removes an account in the slot it was created in. (`refund_outdated` is not listed: an account is outdated only
/// after a program upgrade, and an upgraded program cannot be invoked before the slot after the upgrade.)
#[tokio::test]
async fn an_account_cannot_be_finished_in_the_slot_it_was_created_in() {
    let mut env = setup().await;
    let first = requested(&mut env).await;
    let (o, auth) = (env.owner.insecure_clone(), env.authority.insecure_clone());
    let wrong = code(ZkError::WrongStatus);
    assert_eq!(custom_err(env.fill(1).await.unwrap_err()), code(ZkError::FillTooEarly));
    let ix = env.resolve_stuck_ix(1, auth.pubkey());
    assert_eq!(custom_err(env.send(&[ix], &[&auth]).await.unwrap_err()), code(ZkError::OpenNotStuck));
    let (_, proof) = settle_fixture("settle_win");
    let dest = env.owner_usdc;
    assert_eq!(custom_err(env.settle(1, &o, dest, 0, proof).await.unwrap_err()), wrong);
    assert_eq!(custom_err(env.forfeit(1).await.unwrap_err()), wrong);
    assert_eq!(custom_err(env.sweep(1).await.unwrap_err()), wrong);
    let life = env.life(1).await;
    let ix = env.close_account_ix(1, o.pubkey(), life);
    assert_eq!(custom_err(env.send(&[ix], &[&o]).await.unwrap_err()), wrong);
    assert_eq!(env.slot().await, first, "all of it in the creation slot");
}

#[tokio::test]
async fn a_new_life_after_a_refund_at_the_fill() {
    let mut env = setup().await;
    env.ready().await;
    env.request_then_leave_band().await;
    let first = env.account(1).await.created_slot;
    env.fill(1).await.unwrap();
    next_life_has_a_later_slot(&mut env, first).await;
}

#[tokio::test]
async fn a_new_life_after_the_authority_ends_a_stuck_open() {
    let mut env = setup().await;
    let first = requested(&mut env).await;
    let p = zk::testing::test_params();
    // The mark ring wraps past the request, so only the authority can end it.
    for i in 1..=65 {
        env.at(first + i, TEST_MARK_Q64).await;
    }
    env.at(first + p.fill_delay_slots + p.open_window_slots + zk::STUCK_OPEN_SLOTS + 1, TEST_MARK_Q64).await;
    let auth = env.authority.insecure_clone();
    let ix = env.resolve_stuck_ix(1, auth.pubkey());
    env.send(&[ix], &[&auth]).await.unwrap();
    next_life_has_a_later_slot(&mut env, first).await;
}

#[tokio::test]
async fn a_new_life_after_a_forfeit_and_sweep() {
    let mut env = setup().await;
    let since = env.open_and_out_of_range().await;
    let a = env.account(1).await;
    let (first, lo) = (a.created_slot, a.lo);
    env.observe_until(since + 300, lo - 1).await;
    env.forfeit(1).await.unwrap();
    let window = env.account(1).await.claim_window_secs;
    env.advance_clock(window + 1).await;
    env.sweep(1).await.unwrap();
    next_life_has_a_later_slot(&mut env, first).await;
}

#[tokio::test]
async fn a_new_life_after_a_refund_of_an_outdated_account() {
    let mut env = setup().await;
    let first = requested(&mut env).await;
    // As after an upgrade, which takes effect no sooner than the next slot.
    env.warp(1).await;
    env.make_outdated(1).await;
    let o = env.owner.insecure_clone();
    env.refund_outdated(1, &o).await.unwrap();
    next_life_has_a_later_slot(&mut env, first).await;
}
