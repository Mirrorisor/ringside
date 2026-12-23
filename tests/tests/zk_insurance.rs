//! ZKP-09: insurance tops up the payout reserve, is repaid ahead of LP withdrawals, and is swept to LP capital only in capped,
//! delayed steps. Run: cd tests && cargo test --features devnet --test zk_insurance

mod zk_common;
use zk_common::*;

use anchor_lang::InstructionData;
use solana_sdk::signature::{Keypair, Signer};

use ringside_zk_perps as zk;
use zk::testing::TEST_MARK_Q64;
use zk::testing::test_params;
use zk::{Status, ZkError, INSURANCE_SWEEP_DELAY_SECS, INSURANCE_SWEEP_WINDOW_SECS};

/// The 1,000 USDC tier's reserve: tier x max_payout_mult (10).
const RESERVE: u64 = 10_000 * USDC;

/// INV-Z1 and Z1b, computed here independently of the harness's own check.
async fn assert_invariants(env: &mut Env) {
    let m = env.market().await;
    let mut escrow = 0u128;
    for id in 1..=3u64 {
        if env.ctx.banks_client.get_account(env.account_key(id)).await.unwrap().is_none() {
            continue;
        }
        let a = env.account(id).await;
        escrow += match a.status {
            Status::Done => 0,
            Status::PendingOpen => (a.collateral + a.open_fee_paid) as u128,
            _ => a.collateral as u128,
        };
    }
    let vault = env.token_balance(env.vault).await as u128;
    assert_eq!(vault, m.lp_capital as u128 + m.insurance as u128 + escrow, "INV-Z1");
    assert!(m.lp_capital as u128 >= m.liable_payout_total, "INV-Z1b");
}

/// A new slot with the wall clock unchanged, so a repeated identical transaction is not dropped as already processed.
async fn tick(env: &mut Env) {
    let ts = env.ctx.banks_client.get_sysvar::<solana_sdk::clock::Clock>().await.unwrap().unix_timestamp;
    env.warp(1).await;
    env.set_ts(ts).await;
}

async fn propose(env: &mut Env, signer: &Keypair, amount: u64) -> Result<(), solana_program_test::BanksClientError> {
    tick(env).await;
    let ix = env.authority_ix(signer.pubkey(), zk::instruction::ProposeInsuranceSweep { amount }.data());
    env.send(&[ix], &[signer]).await
}

async fn cancel(env: &mut Env, signer: &Keypair) -> Result<(), solana_program_test::BanksClientError> {
    tick(env).await;
    let ix = env.authority_ix(signer.pubkey(), zk::instruction::CancelInsuranceSweep {}.data());
    env.send(&[ix], &[signer]).await
}

async fn execute(env: &mut Env, signer: &Keypair) -> Result<(), solana_program_test::BanksClientError> {
    tick(env).await;
    let ix = env.authority_ix(signer.pubkey(), zk::instruction::ExecuteInsuranceSweep {}.data());
    env.send(&[ix], &[signer]).await
}

#[tokio::test]
async fn insurance_tops_up_the_reserve_when_lp_is_short() {
    let mut env = setup().await;
    // LP 5 USDC short of the 10,000 USDC reserve of one 1,000 USDC request; 100 USDC of insurance from earlier fees.
    env.short_market(RESERVE - 5 * USDC, 100 * USDC).await;
    let f = open_fixture("open_long_ok");
    env.request(1, &f, TIER).await.unwrap();
    let (m, e) = (env.market().await, env.ext().await);
    assert_eq!(m.liable_payout_total, RESERVE as u128);
    assert_eq!(m.lp_capital, RESERVE, "lp is topped up to exactly the reserve");
    assert_eq!(m.insurance, 95 * USDC, "insurance fell by exactly the deficit");
    assert_eq!(e.ins_lent, 5 * USDC);
    assert_invariants(&mut env).await;
}

#[tokio::test]
async fn top_up_also_lets_the_oi_cap_see_the_topped_up_capital() {
    // LP of 100 USDC alone cannot carry a 1,000 USDC tier at 5x (the cap needs 1,000 USDC of capital); with the top-up it can.
    let mut env = setup().await;
    env.short_market(100 * USDC, 9_950 * USDC).await;
    let f = open_fixture("open_long_ok");
    env.request(1, &f, TIER).await.unwrap();
    let (m, e) = (env.market().await, env.ext().await);
    assert_eq!((m.lp_capital, e.ins_lent), (RESERVE, RESERVE - 100 * USDC));
    assert_eq!(m.insurance, 50 * USDC);
    assert_invariants(&mut env).await;
}

#[tokio::test]
async fn top_up_keeps_ten_keeper_rewards() {
    let mut env = setup().await;
    // 12 USDC of insurance with a 1 USDC keeper reward: only 2 USDC can be lent, against a 5 USDC deficit.
    env.short_market(RESERVE - 5 * USDC, 12 * USDC).await;
    let f = open_fixture("open_long_ok");
    let e = env.request(1, &f, TIER).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BelowReserve));
    // The failed request changed nothing.
    let (m, x) = (env.market().await, env.ext().await);
    assert_eq!((m.insurance, m.lp_capital, x.ins_lent), (12 * USDC, RESERVE - 5 * USDC, 0));
    assert_invariants(&mut env).await;
}

/// Account 1 requested with 5 USDC lent, then refunded (pushed out of its band), so nothing is liable any more.
async fn lent_then_released(env: &mut Env) {
    env.short_market(RESERVE - 5 * USDC, 100 * USDC).await;
    env.request_then_leave_band().await;
    assert_eq!(env.ext().await.ins_lent, 5 * USDC);
    env.fill(1).await.unwrap();
    let m = env.market().await;
    assert_eq!((m.liable_payout_total, m.lp_capital, m.insurance), (0, RESERVE, 95 * USDC));
}

#[tokio::test]
async fn lp_withdraw_repays_lent_insurance_first() {
    let mut env = setup().await;
    lent_then_released(&mut env).await;
    // The LP cannot take the lent 5 USDC: the withdraw limit is net of the repay.
    let e = env.lp_withdraw(RESERVE).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BelowReserve));
    let before = env.token_balance(env.authority_usdc).await;
    env.lp_withdraw(RESERVE - 5 * USDC).await.unwrap();
    let (m, e) = (env.market().await, env.ext().await);
    assert_eq!((m.lp_capital, m.insurance, e.ins_lent), (0, 100 * USDC, 0), "insurance is whole again");
    assert_eq!(env.token_balance(env.authority_usdc).await, before + RESERVE - 5 * USDC);
    assert_invariants(&mut env).await;
}

#[tokio::test]
async fn lp_withdraw_is_limited_to_capital_above_the_reserve() {
    let mut env = setup().await;
    env.short_market(RESERVE - 5 * USDC + 50 * USDC, 100 * USDC).await;
    let f = open_fixture("open_long_ok");
    env.request(1, &f, TIER).await.unwrap();
    // Not short, so nothing was lent; the LP can take only the 45 USDC above the reserve.
    assert_eq!(env.ext().await.ins_lent, 0);
    let e = env.lp_withdraw(45 * USDC + 1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BelowReserve));
    env.lp_withdraw(45 * USDC).await.unwrap();
    assert_invariants(&mut env).await;
}

#[tokio::test]
async fn repay_insurance_crank_is_permissionless_and_idempotent() {
    let mut env = setup().await;
    env.short_market(RESERVE - 5 * USDC, 100 * USDC).await;
    let f = open_fixture("open_long_ok");
    env.request(1, &f, TIER).await.unwrap();
    // While the reserve needs it, the crank repays nothing.
    env.repay_insurance().await.unwrap();
    assert_eq!(env.ext().await.ins_lent, 5 * USDC);
    // Let the request end, so the LP holds capital above the (now zero) reserve.
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64 * 10_500 / 10_000).await;
    env.fill(1).await.unwrap();
    // Anyone can crank it (the test payer is a stranger to the market).
    env.repay_insurance().await.unwrap();
    let (m, e) = (env.market().await, env.ext().await);
    assert_eq!((m.lp_capital, m.insurance, e.ins_lent), (RESERVE - 5 * USDC, 100 * USDC, 0));
    env.warp(1).await;
    env.repay_insurance().await.unwrap();
    let (m2, e2) = (env.market().await, env.ext().await);
    assert_eq!((m2.lp_capital, m2.insurance, e2.ins_lent), (m.lp_capital, m.insurance, 0), "a second crank changes nothing");
    assert_invariants(&mut env).await;
}

#[tokio::test]
async fn lent_insurance_absorbs_payouts_and_is_written_off() {
    let mut env = setup().await;
    // 100 USDC of LP capital, the rest of the 10,000 USDC reserve lent from insurance.
    env.short_market(100 * USDC, 9_950 * USDC).await;
    let f = open_fixture("open_long_ok");
    env.request(1, &f, TIER).await.unwrap();
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64).await;
    env.fill(1).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Open);
    let lent = env.ext().await.ins_lent;
    assert_eq!(lent, RESERVE - 100 * USDC);

    // The position wins: the payout leaves LP capital (which holds the lent insurance) below what was lent.
    env.warp(1).await;
    let o = env.owner.insecure_clone();
    env.request_close(1, &o).await.unwrap();
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64 * 11_000 / 10_000).await;
    env.fill_close(1).await.unwrap();
    let (p, proof) = settle_fixture("settle_win");
    env.settle(1, &o, env.owner_usdc, p, proof).await.unwrap();
    let m = env.market().await;
    assert_eq!(m.liable_accounts, 0);
    let lp_after = m.lp_capital;
    assert!(lp_after < lent, "the payout used up more than the LP's own capital");
    assert_invariants(&mut env).await;

    // The crank repays what is left of the capital and writes off the rest: that insurance has been paid out.
    let ins_before = m.insurance;
    env.repay_insurance().await.unwrap();
    let (m, e) = (env.market().await, env.ext().await);
    assert_eq!((m.lp_capital, e.ins_lent), (0, 0));
    assert_eq!(m.insurance, ins_before + lp_after, "only the remaining capital came back");
    assert_invariants(&mut env).await;
}

#[tokio::test]
async fn insurance_sweep_waits_for_its_delay_and_is_capped() {
    let mut env = setup().await;
    env.short_market(RESERVE, 250 * USDC).await; // floor 50 USDC (50 keeper rewards): half the 200 above it is 100
    let (a, stranger) = (env.authority.insecure_clone(), Keypair::new());
    let payer = env.ctx.payer.insecure_clone();
    let fund = solana_sdk::system_instruction::transfer(&payer.pubkey(), &stranger.pubkey(), SOL);
    env.send(&[fund], &[]).await.unwrap();

    // Only the authority proposes, cancels or executes.
    let e = propose(&mut env, &stranger, 150 * USDC).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::Unauthorized));
    let e = propose(&mut env, &a, 0).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::ZeroAmount));

    let now = env.ctx.banks_client.get_sysvar::<solana_sdk::clock::Clock>().await.unwrap().unix_timestamp;
    propose(&mut env, &a, 150 * USDC).await.unwrap();
    let x = env.ext().await;
    assert_eq!(x.sweep_amount, 150 * USDC);
    assert!(x.sweep_eta >= now + INSURANCE_SWEEP_DELAY_SECS && x.sweep_eta <= now + INSURANCE_SWEEP_DELAY_SECS + 60);
    let e = propose(&mut env, &a, 1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::SweepPending));
    let e = cancel(&mut env, &stranger).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::Unauthorized));

    // Before the eta: not ready.
    let e = execute(&mut env, &a).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::SweepNotReady));
    let eta = env.ext().await.sweep_eta;
    env.set_ts(eta - 1).await;
    let e = execute(&mut env, &a).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::SweepNotReady));

    // Cancel clears; a new proposal is allowed.
    cancel(&mut env, &a).await.unwrap();
    assert_eq!(env.ext().await.sweep_amount, 0);
    let e = execute(&mut env, &a).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::SweepNotReady), "nothing pending");
    propose(&mut env, &a, 150 * USDC).await.unwrap();
    let eta = env.ext().await.sweep_eta;

    // At the eta only the authority can run it, and it moves min(amount, cap).
    env.set_ts(eta).await;
    let e = execute(&mut env, &stranger).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::Unauthorized));
    let before = env.market().await;
    execute(&mut env, &a).await.unwrap();
    let (m, x) = (env.market().await, env.ext().await);
    assert_eq!(m.insurance, before.insurance - 100 * USDC, "capped at half the excess over the floor");
    assert_eq!(m.lp_capital, before.lp_capital + 100 * USDC);
    assert!(m.insurance >= 50 * USDC, "insurance stays above its floor");
    assert_eq!((x.sweep_amount, x.sweep_eta), (0, 0));
    assert_invariants(&mut env).await;

    // A smaller proposal moves exactly what was asked.
    propose(&mut env, &a, 10 * USDC).await.unwrap();
    let eta = env.ext().await.sweep_eta;
    env.set_ts(eta).await;
    execute(&mut env, &a).await.unwrap();
    assert_eq!(env.market().await.insurance, 140 * USDC);
    assert_invariants(&mut env).await;
}

#[tokio::test]
async fn insurance_sweep_refused_while_insurance_is_lent() {
    let mut env = setup().await;
    env.short_market(RESERVE - 5 * USDC, 300 * USDC).await;
    let a = env.authority.insecure_clone();
    let f = open_fixture("open_long_ok");
    env.request(1, &f, TIER).await.unwrap();
    assert_eq!(env.ext().await.ins_lent, 5 * USDC);
    propose(&mut env, &a, 100 * USDC).await.unwrap();
    let eta = env.ext().await.sweep_eta;
    env.set_ts(eta).await;
    let e = execute(&mut env, &a).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::SweepNotReady));

    // Once the request has ended and the loan is repaid, the sweep goes through.
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64 * 10_500 / 10_000).await;
    env.set_ts(eta).await;
    env.fill(1).await.unwrap();
    env.repay_insurance().await.unwrap();
    assert_eq!(env.ext().await.ins_lent, 0);
    execute(&mut env, &a).await.unwrap();
    assert_invariants(&mut env).await;
}

#[tokio::test]
async fn insurance_sweep_with_nothing_above_floor_fails() {
    let mut env = setup().await;
    env.short_market(RESERVE, 50 * USDC).await; // exactly the floor of 50 keeper rewards
    let a = env.authority.insecure_clone();
    propose(&mut env, &a, 10 * USDC).await.unwrap();
    let eta = env.ext().await.sweep_eta;
    env.set_ts(eta).await;
    let e = execute(&mut env, &a).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::SweepAboveCap));
    assert_eq!(env.market().await.insurance, 50 * USDC);
}

#[tokio::test]
async fn insurance_sweep_floor_holds_with_a_live_request() {
    // 1% of a 1,000 USDC tier is 10 USDC, below 50 rewards (50 USDC): the keeper-reward floor still rules. The 1%-of-tiers branch needs
    // a tier above the 1,000 USDC fixtures and is covered by the unit tests; here one live request leaves the floor at 50 USDC.
    let mut env = setup().await;
    env.short_market(RESERVE, 120 * USDC).await;
    let a = env.authority.insecure_clone();
    let f = open_fixture("open_long_ok");
    env.request(1, &f, TIER).await.unwrap();
    propose(&mut env, &a, 1_000 * USDC).await.unwrap();
    let eta = env.ext().await.sweep_eta;
    env.set_ts(eta).await;
    let before = env.market().await;
    execute(&mut env, &a).await.unwrap();
    assert_eq!(env.market().await.insurance, before.insurance - 35 * USDC, "half of 70 above the 50 USDC floor");
    assert_invariants(&mut env).await;
}

// M2: a proposal that reached its eta is executable for a limited window, then expires.
#[tokio::test]
async fn insurance_sweep_expires_after_its_window() {
    let mut env = setup().await;
    env.short_market(RESERVE, 250 * USDC).await;
    let a = env.authority.insecure_clone();
    propose(&mut env, &a, 10 * USDC).await.unwrap();
    let eta = env.ext().await.sweep_eta;
    // Past the window: refused, and it no longer blocks a new proposal.
    env.set_ts(eta + INSURANCE_SWEEP_WINDOW_SECS + 1).await;
    let e = execute(&mut env, &a).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::SweepExpired));
    propose(&mut env, &a, 20 * USDC).await.unwrap();
    let x = env.ext().await;
    assert_eq!(x.sweep_amount, 20 * USDC);
    assert!(x.sweep_eta >= eta + INSURANCE_SWEEP_WINDOW_SECS + INSURANCE_SWEEP_DELAY_SECS, "a new full delay");
    // Its own delay applies; the last second of its window still executes.
    let e = execute(&mut env, &a).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::SweepNotReady));
    env.set_ts(x.sweep_eta + INSURANCE_SWEEP_WINDOW_SECS).await;
    let before = env.market().await.insurance;
    execute(&mut env, &a).await.unwrap();
    assert_eq!(env.market().await.insurance, before - 20 * USDC);
    assert_invariants(&mut env).await;
}

// M3: lowering keeper_reward does not lower the floor of a sweep already proposed.
#[tokio::test]
async fn lowering_the_keeper_reward_does_not_lower_a_pending_sweeps_floor() {
    let mut env = setup().await;
    env.short_market(RESERVE, 250 * USDC).await; // floor 50 USDC (50 rewards of 1 USDC): cap 100
    let a = env.authority.insecure_clone();
    propose(&mut env, &a, 200 * USDC).await.unwrap();
    assert_eq!(env.ext().await.sweep_floor_reward, test_params().keeper_reward);
    let mut p = test_params();
    p.keeper_reward = 0;
    tick(&mut env).await;
    let ix = env.authority_ix(a.pubkey(), zk::instruction::SetParams { params: p }.data());
    env.send(&[ix], &[&a]).await.unwrap();
    assert_eq!(env.market().await.keeper_reward, 0);
    let eta = env.ext().await.sweep_eta;
    env.set_ts(eta).await;
    let before = env.market().await.insurance;
    execute(&mut env, &a).await.unwrap();
    let m = env.market().await;
    assert_eq!(before - m.insurance, 100 * USDC, "still capped against the floor of the reward at proposal time");
    assert!(m.insurance >= 50 * USDC);
    assert_eq!(env.ext().await.sweep_floor_reward, 0, "cleared with the sweep");
    // A sweep proposed after the change, a full delay later, uses the new reward.
    propose(&mut env, &a, 200 * USDC).await.unwrap();
    let eta = env.ext().await.sweep_eta;
    env.set_ts(eta).await;
    let before = env.market().await.insurance;
    execute(&mut env, &a).await.unwrap();
    assert_eq!(before - env.market().await.insurance, before / 2, "floor 0 now (no escrowed tiers): half of everything");
    assert_invariants(&mut env).await;
}
