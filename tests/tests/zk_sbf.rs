//! M5: the zk program as built for SBF, run under program-test, with the compute units of its heaviest paths checked against the
//! budgets the client sets (400k for proof-verifying instructions, the 200k default otherwise). A stack-frame overflow in SBF also
//! fails these at run time. Ignored by default: they need the SBF build.
//!
//! Since the switch to BLS12-381 these cannot run: every case opens a position with a proof, and the verifier calls Solana's
//! BLS12-381 syscalls (SIMD-0388), which this program-test (2.3) does not provide. The compute checks now run the SBPFv3 build on a
//! local solana-test-validator 4.3.0 (scripts/check-zk-compute.sh, CI job `zk-compute`), including forfeit over a full mark ring
//! an open with an insurance top-up and a fill refunding into a new claim account, and on a Pyth-priced market (a local stand-in writes
//! the price updates): open, fill in the window and on the late path, close, out of range and forfeit. They are kept here for when the
//! test suite moves to a program-test with those syscalls.
//!   cd tests && cargo test --test zk_sbf -- --ignored --nocapture

mod zk_common;
use zk_common::*;

use ringside_perps::pyth;
use solana_sdk::{
    account::{Account, AccountSharedData},
    compute_budget::ComputeBudgetInstruction,
    instruction::{AccountMeta, Instruction},
    pubkey::Pubkey,
    signature::Keypair,
    signature::Signer,
    transaction::Transaction,
};
use ringside_zk_perps as zk;
use zk::testing::{test_params, TEST_MARKET_ID, TEST_MARK_Q64};
use zk::{PriceSource, Status, MARK_RING_LEN};

const FEED: [u8; 32] = [0xe6; 32];
const T0: i64 = 1_800_000_000;

/// A Full-verified PriceUpdateV2 for `FEED` at `price` (8 decimals), published at `publish` after an update at `prev`, posted at `slot`.
fn pyth_update(price: i64, publish: i64, prev: i64, slot: u64) -> Vec<u8> {
    let mut d = pyth::PRICE_UPDATE_V2_DISC.to_vec();
    d.extend([0u8; 32]);
    d.push(1);
    d.extend(FEED);
    d.extend(price.to_le_bytes());
    d.extend(100_000u64.to_le_bytes());
    d.extend((-8i32).to_le_bytes());
    d.extend(publish.to_le_bytes());
    d.extend(prev.to_le_bytes());
    d.extend(price.to_le_bytes());
    d.extend(100_000u64.to_le_bytes());
    d.extend(slot.to_le_bytes());
    d
}

async fn inject(env: &mut Env, key: Pubkey, price: i64, publish: i64, prev: i64) {
    let slot = env.slot().await;
    let acc = Account { lamports: 10_000_000, data: pyth_update(price, publish, prev, slot), owner: pyth::RECEIVER, executable: false, rent_epoch: u64::MAX };
    env.ctx.set_account(&key, &AccountSharedData::from(acc));
}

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
    // Worst case: every one of the ring's entries is an out-of-range mark posted since the clock started (the first at `since`, the
    // last at the end of grace), observed often enough for the gap rule, so both scans read the whole ring.
    let n = MARK_RING_LEN as u64 - 2;
    let step = test_params().grace_slots / (n + 1);
    assert!(step >= 1);
    for i in 1..=n {
        env.at(since + step * i, lo - 1).await;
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
    println!("CU observe_in_range (whole ring, refused): {units}");
    assert!(sim.result.unwrap().is_err(), "every mark was out of range");
    assert!(units <= DEFAULT_BUDGET);
    let ix = env.forfeit_ix(1, env.authority_usdc);
    assert!(measured(&mut env, "forfeit (ring scan)", &[ix], &[]).await <= DEFAULT_BUDGET);
    assert_eq!(env.account(1).await.status, Status::Forfeited);
}

#[tokio::test]
#[ignore = "needs the SBF build (scripts/check-zk-sbf.sh)"]
async fn sbf_request_open_with_an_insurance_top_up_fits_the_proof_budget() {
    let mut env = setup_sbf().await;
    // LP 5 USDC short of the reserve of one request; insurance lends the difference.
    env.short_market(10_000 * USDC - 5 * USDC, 100 * USDC).await;
    let f = open_fixture("open_long_ok");
    let ix = env.request_ix(1, &f, TIER);
    let o = env.owner.insecure_clone();
    assert!(measured(&mut env, "request_open (insurance top-up)", &[ix], &[&o]).await <= PROOF_BUDGET);
    assert!(env.ext().await.ins_lent > 0, "the top-up ran");
}

#[tokio::test]
#[ignore = "needs the SBF build (scripts/check-zk-sbf.sh)"]
async fn sbf_pyth_late_fill_fits_the_default_budget() {
    let mut env = setup_sbf().await;
    let mut p = test_params();
    p.price_source = PriceSource::Pyth(FEED);
    let a = env.authority.insecure_clone();
    let ix = env.init_ix_with(TEST_MARKET_ID, p.clone(), a.pubkey(), a.pubkey());
    let ext = env.init_ext_ix();
    env.send(&[ix, ext], &[&a]).await.unwrap();
    let ix = env.deposit_ix(300_000 * USDC);
    env.send(&[ix], &[&a]).await.unwrap();
    env.warp(1).await;
    env.set_ts(T0).await;
    let feed = pyth::feed_account(0, &FEED);
    inject(&mut env, feed, 100_000_000, T0, T0 - 1).await;
    let f = open_fixture("open_long_ok");
    let o = env.owner.insecure_clone();
    let mut ix = env.request_ix(1, &f, TIER);
    ix.accounts.push(AccountMeta::new_readonly(feed, false));
    env.send(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix], &[&o]).await.unwrap();
    // Past the window: the late path (parse the update, open at it, request the close).
    let window_end = env.account(1).await.request_slot + p.fill_delay_slots + p.open_window_slots;
    while env.slot().await <= window_end {
        env.warp(1).await;
    }
    env.set_ts(T0 + 200).await;
    let hist = Pubkey::new_unique();
    inject(&mut env, hist, 100_200_000, T0 + 1, T0).await;
    let mut ix = env.fill_ix(1);
    ix.accounts.push(AccountMeta::new_readonly(hist, false));
    assert!(measured(&mut env, "fill_open (Pyth, late path)", &[ix], &[]).await <= DEFAULT_BUDGET);
    assert_eq!(env.account(1).await.status, Status::PendingClose);
}
