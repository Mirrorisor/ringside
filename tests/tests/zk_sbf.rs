//! M5: the zk program as built for SBF, run under program-test, with the compute units of its heaviest paths checked against the
//! budgets the client sets (400k for proof-verifying instructions, the 200k default otherwise). A stack-frame overflow in SBF also
//! fails these at run time. Ignored by default: they need the SBF build.
//! Run: scripts/check-zk-sbf.sh (builds, checks stack warnings, then runs these), or after a build:
//!   cd tests && cargo test --test zk_sbf -- --ignored --nocapture

mod zk_common;
use zk_common::*;

use solana_sdk::{
    compute_budget::ComputeBudgetInstruction, instruction::Instruction, signature::Keypair, signature::Signer, transaction::Transaction,
};
use ringside_zk_perps as zk;
use zk::testing::{test_params, TEST_MARK_Q64};
use zk::Status;

const PROOF_BUDGET: u64 = 400_000;
const DEFAULT_BUDGET: u64 = 200_000;

/// Simulates `ixs` (with a 1.4M limit, so the measurement is not cut off), prints and returns the units used, then sends them for real.
async fn measured(env: &mut Env, what: &str, ixs: &[Instruction], signers: &[&Keypair]) -> u64 {
    let payer = env.ctx.payer.insecure_clone();
    let mut all: Vec<&Keypair> = vec![&payer];
    all.extend_from_slice(signers);
    let mut with_limit = vec![ComputeBudgetInstruction::set_compute_unit_limit(1_400_000)];
    with_limit.extend_from_slice(ixs);
    let bh = env.ctx.banks_client.get_latest_blockhash().await.unwrap();
    let tx = Transaction::new_signed_with_payer(&with_limit, Some(&payer.pubkey()), &all, bh);
    let sim = env.ctx.banks_client.simulate_transaction(tx.clone()).await.unwrap();
    sim.result.clone().expect("simulation ok").unwrap_or_else(|e| panic!("{what}: {e:?}"));
    let units = sim.simulation_details.expect("details").units_consumed;
    println!("CU {what}: {units}");
    env.ctx.banks_client.process_transaction(tx).await.unwrap();
    units
}

#[tokio::test]
#[ignore = "needs the SBF build (scripts/check-zk-sbf.sh)"]
async fn sbf_request_and_fill_open_fit_their_budgets() {
    let mut env = setup_sbf().await;
    env.ready().await;
    let f = open_fixture("open_long_ok");
    let ix = env.request_ix(1, &f, TIER);
    let o = env.owner.insecure_clone();
    assert!(measured(&mut env, "request_open", &[ix], &[&o]).await <= PROOF_BUDGET);
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64).await;
    let ix = env.fill_ix(1);
    assert!(measured(&mut env, "fill_open (open)", &[ix], &[]).await <= DEFAULT_BUDGET);
    assert_eq!(env.account(1).await.status, Status::Open);
}

#[tokio::test]
#[ignore = "needs the SBF build (scripts/check-zk-sbf.sh)"]
async fn sbf_refund_into_a_new_claim_account_fits_the_default_budget() {
    let mut env = setup_sbf().await;
    env.ready().await;
    let f = open_fixture("open_long_ok");
    env.request(1, &f, TIER).await.unwrap();
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64 / 100 * 102).await; // out of band: refund
    let key = env.owner_usdc;
    let lamports = env.ctx.banks_client.get_account(key).await.unwrap().unwrap().lamports;
    env.ctx.set_account(&key, &solana_sdk::account::Account { lamports, owner: solana_sdk::system_program::ID, ..Default::default() }.into());
    let ix = env.fill_ix(1);
    assert!(measured(&mut env, "fill_open (refund, new claim account)", &[ix], &[]).await <= DEFAULT_BUDGET);
    assert_eq!(env.account(1).await.status, Status::Done);
    assert!(env.claim_balance(&env.owner.pubkey()).await.unwrap() > 0);
}

#[tokio::test]
#[ignore = "needs the SBF build (scripts/check-zk-sbf.sh)"]
async fn sbf_settle_fits_the_proof_budget() {
    let mut env = setup_sbf().await;
    let (p, proof) = settle_fixture("settle_win");
    env.closed_at(TEST_MARK_Q64 * 11_000 / 10_000).await;
    let o = env.owner.insecure_clone();
    let ix = env.settle_ix(1, o.pubkey(), env.owner_usdc, p, proof);
    assert!(measured(&mut env, "settle", &[ix], &[&o]).await <= PROOF_BUDGET);
}

#[tokio::test]
#[ignore = "needs the SBF build (scripts/check-zk-sbf.sh)"]
async fn sbf_forfeit_and_observe_scan_the_ring_within_the_default_budget() {
    let mut env = setup_sbf().await;
    let since = env.open_and_out_of_range().await;
    let lo = env.account(1).await.lo;
    // Fill most of the ring with out-of-range marks during grace, observed often enough for the gap rule.
    let n = 40u64;
    for i in 1..=n {
        env.at(since + 7 * i, lo - 1).await;
        if i % 10 == 0 {
            env.mark_oor(1).await.unwrap();
        }
    }
    env.at(since + test_params().grace_slots, lo - 1).await;
    env.mark_oor(1).await.unwrap();
    let ix = env.observe_in_range_ix(1);
    let payer = env.ctx.payer.insecure_clone();
    let bh = env.ctx.banks_client.get_latest_blockhash().await.unwrap();
    let tx = Transaction::new_signed_with_payer(&[ix], Some(&payer.pubkey()), &[&payer], bh);
    let sim = env.ctx.banks_client.simulate_transaction(tx).await.unwrap();
    let units = sim.simulation_details.expect("details").units_consumed;
    println!("CU observe_in_range (full scan, refused): {units}");
    assert!(sim.result.unwrap().is_err(), "every mark was out of range");
    assert!(units <= DEFAULT_BUDGET);
    let ix = env.forfeit_ix(1, env.authority_usdc);
    assert!(measured(&mut env, "forfeit (ring scan)", &[ix], &[]).await <= DEFAULT_BUDGET);
    assert_eq!(env.account(1).await.status, Status::Forfeited);
}
