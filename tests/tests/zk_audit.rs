//! Independent audit PoCs, kept after the fixes. Each test keeps its PoC setup and now asserts that the
//! attack FAILS (or the safe outcome). Tests named `doc_*` document accepted limitations (L-1, L-3) and
//! assert the current behaviour on purpose.
//! Run: cd tests && cargo test --test zk_audit -- --nocapture

mod zk_common;
use zk_common::*;

use anchor_lang::{InstructionData, ToAccountMetas};
use solana_program_test::BanksClientError;
use solana_sdk::{
    compute_budget::ComputeBudgetInstruction,
    instruction::Instruction,
    signature::{Keypair, Signer},
    system_program,
};

use ringside_zk_perps as zk;
use zk::testing::{test_params, TEST_MARKET_ID, TEST_MARK_Q64};
use zk::{MarketParams, Status, ZkError};

async fn ts(env: &mut Env) -> i64 {
    env.ctx.banks_client.get_sysvar::<solana_sdk::clock::Clock>().await.unwrap().unix_timestamp
}

fn init_with(env: &Env, params: MarketParams) -> Instruction {
    env.init_ix_with(TEST_MARKET_ID, params, env.authority.pubkey(), env.authority.pubkey())
}

async fn set_params(env: &mut Env, p: MarketParams) -> Result<(), BanksClientError> {
    let a = env.authority.insecure_clone();
    let ix = env.authority_ix(a.pubkey(), zk::instruction::SetParams { params: p }.data());
    env.send(&[ix], &[&a]).await
}

/// A permissionless `crank_funding`, made unique (distinct tx) by a compute-limit nonce.
async fn crank(env: &mut Env, nonce: u32) {
    let ix = env.crank_ix();
    env.send(&[ComputeBudgetInstruction::set_compute_unit_limit(200_000 + nonce), ix], &[]).await.unwrap();
}

/// Market with a positive borrow rate (the realistic configuration). The open fixtures stay valid: they
/// bind Fmax (max rate x lifetime), not the current rate.
fn rated_params() -> MarketParams {
    let mut p = test_params();
    p.rate_per_hour = p.max_rate_per_hour; // 1e8 per hour = 27,777.7 index units per second
    p
}

// =====================================================================================
// H-1  refresh used to bind the exact on-chain funding index at landing time
// =====================================================================================

/// Position 1 open at funding index 0 on a market that pays a positive rate, with the clock held at t0.
async fn rated_open(env: &mut Env) -> i64 {
    let t0 = ts(env).await;
    let ix = init_with(env, rated_params());
    let ext = env.init_ext_ix();
    let a = env.authority.insecure_clone();
    env.send(&[ix, ext], &[&a]).await.unwrap();
    env.set_mark(TEST_MARK_Q64).await;
    let ix = env.deposit_ix(300_000 * USDC);
    env.send(&[ix], &[&a]).await.unwrap();
    env.warp(1).await;
    env.set_ts(t0).await;
    let f = open_fixture("open_long_ok");
    env.request(1, &f, TIER).await.unwrap();
    env.warp(10).await;
    env.set_ts(t0).await;
    env.set_mark(TEST_MARK_Q64).await;
    env.fill(1).await.unwrap();
    assert_eq!(env.account(1).await.funding_snapshot, 0);
    env.warp(1).await;
    t0
}

/// Part A (was: a stranger's crank changed the index a refresh had to prove). Now the same proof lands
/// whoever cranked and whenever, because the program accepts an index inside the slack.
#[tokio::test]
async fn h1a_third_party_cranks_no_longer_spoil_a_refresh_proof() {
    let mut idx = vec![];
    for griefer_cranks in [false, true] {
        let mut env = setup().await;
        let t0 = rated_open(&mut env).await;
        if griefer_cranks {
            for (i, dt) in [1i64, 2, 3].into_iter().enumerate() {
                env.set_ts(t0 + dt).await;
                crank(&mut env, 1 + i as u32).await;
            }
        }
        env.set_ts(t0 + 4).await;
        env.set_mark(TEST_MARK_Q64).await;
        let o = env.owner.insecure_clone();
        env.refresh(1, &o, &refresh_fixture()).await.unwrap();
        assert_eq!(env.account(1).await.seq, 2);
        idx.push(env.market().await.funding_index);
    }
    println!("index at landing without griefer = {}, with three griefer cranks = {} (both accepted)", idx[0], idx[1]);
}

/// Part B (was: valid only in the exact second it targets). Now valid for `refresh_slack_secs` = 120 s
/// of funding at the maximum rate; older than that fails with `ProofIndexOutOfSlack`.
#[tokio::test]
async fn h1b_refresh_proof_lands_inside_the_slack_and_fails_outside_it() {
    for (delay_secs, ok) in [(0i64, true), (1, true), (60, true), (120, true), (121, false)] {
        let mut env = setup().await;
        let t0 = rated_open(&mut env).await;
        env.set_ts(t0 + delay_secs).await;
        env.set_mark(TEST_MARK_Q64).await;
        let o = env.owner.insecure_clone();
        let r = env.refresh(1, &o, &refresh_fixture()).await;
        if ok {
            r.unwrap();
        } else {
            let e = r.unwrap_err();
            assert_eq!(custom_err(e), code(ZkError::ProofIndexOutOfSlack), "a proof older than the slack is refused");
        }
    }
}

// =====================================================================================
// M-1  set_params used to make every live position forfeitable (and refresh impossible)
// =====================================================================================

#[tokio::test]
async fn m1_unrelated_param_change_no_longer_forfeits_a_healthy_in_range_position() {
    let mut env = setup().await;
    let (p, proof) = settle_fixture("settle_win");
    env.open_for_refresh().await;
    let win = TEST_MARK_Q64 * 11_000 / 10_000; // inside the position's range [0.85, 1.15], position in profit
    let mut np = test_params();
    (np.open_fee, np.keeper_reward) = (2 * USDC, 2 * USDC);
    set_params(&mut env, np).await.unwrap();
    env.warp(1).await;
    env.set_mark(win).await;
    env.mark_oor(1).await.unwrap();
    assert_eq!(env.account(1).await.out_of_range_since, 0, "no grace clock starts");
    let s = env.slot().await;
    env.observe_until(s + 300, win).await;
    let e = env.forfeit(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::NotOutOfRange), "SAFE: 300 slots later it still cannot be forfeited");
    // The owner closes normally and pays no penalty.
    let o = env.owner.insecure_clone();
    env.request_close(1, &o).await.unwrap();
    let s = env.slot().await;
    env.at(s + 10, win).await;
    env.fill_close(1).await.unwrap();
    let before = env.token_balance(env.owner_usdc).await;
    env.warp(1).await;
    env.settle(1, &o, env.owner_usdc, p, proof).await.unwrap();
    assert_eq!(env.token_balance(env.owner_usdc).await - before, p - 500_000, "full normal payout, no 10% penalty");
}

#[tokio::test]
async fn m1b_a_hostile_maint_and_width_change_cannot_make_refresh_impossible() {
    let mut env = setup().await;
    env.open_for_refresh().await;
    let mut np = test_params();
    np.maint_bps = 16_383;
    np.range_widths_bps = [9_999, 9_998, 9_997];
    set_params(&mut env, np).await.unwrap();
    env.warp(1).await;
    env.set_mark(TEST_MARK_Q64).await;
    let o = env.owner.insecure_clone();
    env.refresh(1, &o, &refresh_fixture()).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.seq, a.maint_bps, a.params_version), (2, 1000, 1), "the position keeps its opening terms");
}

// =====================================================================================
// M-2  PendingClose used to be immune to forfeit
// =====================================================================================

#[tokio::test]
async fn m2_request_close_no_longer_escapes_forfeit() {
    let mut env = setup().await;
    let (p_win, proof_win) = settle_fixture("settle_win");
    let (p_loss, proof_loss) = settle_fixture("settle_loss_zero");
    assert_eq!(p_loss, 0);
    env.open_for_refresh().await;
    let crash = TEST_MARK_Q64 / 2; // long is wiped out: equity < 0, far outside the range
    env.set_mark(crash).await;
    env.mark_oor(1).await.unwrap();
    let since = env.account(1).await.out_of_range_since;
    env.observe_until(since + 300, crash).await;
    // The keeper's forfeit is front-run by the owner's request_close; the clock keeps running.
    let o = env.owner.insecure_clone();
    env.request_close(1, &o).await.unwrap();
    assert_eq!(env.market().await.open_accounts, 1);
    env.forfeit(1).await.unwrap();
    let (a, m) = (env.account(1).await, env.market().await);
    assert_eq!(a.status, Status::Forfeited, "SAFE: forfeited from PendingClose");
    assert_eq!((a.close_mark_q64, m.open_accounts), (crash, 0), "closed at the crash mark, counted once");
    // The trader cannot wait for a recovery any more: the close mark is fixed at the crash.
    let s = env.slot().await;
    env.at(s + 50_000, TEST_MARK_Q64 * 11_000 / 10_000).await;
    let e = env.fill_close(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::WrongStatus));
    env.warp(1).await;
    let e = env.settle(1, &o, env.owner_usdc, p_win, proof_win).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BadProof), "the winning proof is for another close mark");
    let before = env.token_balance(env.owner_usdc).await;
    env.settle(1, &o, env.owner_usdc, 0, proof_loss).await.unwrap();
    assert_eq!(env.token_balance(env.owner_usdc).await, before, "wiped-out position is paid nothing");
}

/// mark_out_of_range also works on PendingClose (the clock can start after request_close).
#[tokio::test]
async fn m2b_mark_out_of_range_accepts_pending_close() {
    let mut env = setup().await;
    env.open_for_refresh().await;
    let o = env.owner.insecure_clone();
    env.request_close(1, &o).await.unwrap();
    let lo = env.account(1).await.lo;
    env.set_mark(lo - 1).await;
    env.mark_oor(1).await.unwrap();
    assert!(env.account(1).await.out_of_range_since > 0);
}

// =====================================================================================
// M-3  a pending open used to have no expiry
// =====================================================================================

#[tokio::test]
async fn m3_pending_open_expires_and_late_fill_cannot_open_at_a_later_mark() {
    let mut env = setup().await;
    env.ready().await;
    let f = open_fixture("open_long_ok");
    env.request(1, &f, TIER).await.unwrap();
    let s = env.slot().await;
    env.at(s + 100_000, TEST_MARK_Q64 * 2).await; // far outside the band; no keeper called fill
    assert_eq!(env.account(1).await.status, Status::PendingOpen);
    // The owner tries to fill when the mark is back where he wants it.
    let s = env.slot().await;
    env.at(s + 10, TEST_MARK_Q64 * 10_050 / 10_000).await;
    env.fill(1).await.unwrap();
    let a = env.account(1).await;
    // OC-07: the fill price is the first mark after the request (2x, posted after the window), so the outcome was fixed before the owner
    // looked: a refund, whoever calls and whenever. The refund carries the open fee, and no position opens at the later mark.
    assert_eq!(a.status, Status::Done, "SAFE: no position opened after the window");
    assert_eq!(env.token_balance(env.owner_usdc).await, 10_000 * USDC, "the whole tier back: the outcome left no choice");
    assert_eq!(env.market().await.insurance, 0);
}

// =====================================================================================
// L-1  (documented limitation) in-range intervals shorter than max_mark_age are invisible
// =====================================================================================

#[tokio::test]
async fn l1_position_back_in_range_inside_the_grace_is_no_longer_forfeited() {
    let mut env = setup().await;
    let since = env.open_and_out_of_range().await;
    let a = env.account(1).await;
    // Back inside the range for ~100 slots (one third of the grace), nobody calls mark_out_of_range...
    env.at(since + 1, TEST_MARK_Q64).await;
    env.at(since + 100, TEST_MARK_Q64).await;
    // ...out again just before the freshness bound, observed by the keeper.
    env.at(since + 140, a.lo - 1).await;
    env.mark_oor(1).await.unwrap();
    assert_eq!(env.account(1).await.out_of_range_since, since, "clock not restarted");
    env.observe_until(since + 300, a.lo - 1).await;
    // ZKP-05: the in-range marks are in the mark ring, so the forfeit resets the clock instead.
    env.forfeit(1).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.out_of_range_since), (Status::Open, 0), "SAFE: only ~160 of the 300 grace slots were out of range");
}

// =====================================================================================
// L-4 (audit "L-2")  Done accounts used to keep their rent forever
// =====================================================================================

#[tokio::test]
async fn l_rent_done_account_can_be_closed_and_the_rent_returns_to_the_owner() {
    let mut env = setup().await;
    let (p, proof) = settle_fixture("settle_win");
    env.closed_at(TEST_MARK_Q64 * 11_000 / 10_000).await;
    let o = env.owner.insecure_clone();
    env.settle(1, &o, env.owner_usdc, p, proof).await.unwrap();
    let key = env.account_key(1);
    let rent = env.ctx.banks_client.get_account(key).await.unwrap().unwrap().lamports;
    assert!(rent > 0);
    let before = env.ctx.banks_client.get_balance(o.pubkey()).await.unwrap();
    let life = env.life(1).await;
    let ix = env.close_account_ix(1, o.pubkey(), life);
    env.send(&[ix], &[&o]).await.unwrap();
    assert!(env.ctx.banks_client.get_account(key).await.unwrap().is_none());
    assert_eq!(env.ctx.banks_client.get_balance(o.pubkey()).await.unwrap(), before + rent, "SAFE: {rent} lamports returned");
}

// =====================================================================================
// L-3  (documented limitation) fill_close has no fallback when the price source dies
// =====================================================================================

#[tokio::test]
async fn doc_l3_known_limitation_pending_close_is_stuck_without_a_fresh_price() {
    let mut env = setup().await;
    env.open_for_refresh().await;
    let o = env.owner.insecure_clone();
    env.request_close(1, &o).await.unwrap();
    env.warp(1_000_000).await; // the price source died (no new mark)
    let e = env.fill_close(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::PriceNotNewer));
    let e = env.forfeit(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::StaleMark), "forfeit needs a fresh price too");
    assert_eq!(env.account(1).await.status, Status::PendingClose, "documented: escrow frozen until a price returns");
}

// =====================================================================================
// L-2 (audit "L-4")  forfeit with keeper_usdc = the vault used to strand insurance
// =====================================================================================

#[tokio::test]
async fn l_keeper_forfeit_paying_the_vault_to_itself_is_refused() {
    use solana_sdk::transaction::Transaction;
    let mut env = setup().await;
    env.open_for_refresh().await;
    let lo = env.account(1).await.lo;
    env.set_mark(lo - 1).await;
    env.mark_oor(1).await.unwrap();
    let since = env.account(1).await.out_of_range_since;
    env.observe_until(since + 300, lo - 1).await;
    let ins0 = env.market().await.insurance;
    let ix = env.forfeit_ix(1, env.vault); // keeper wallet = the vault
    let payer = env.ctx.payer.insecure_clone();
    let bh = env.ctx.banks_client.get_latest_blockhash().await.unwrap();
    let tx = Transaction::new_signed_with_payer(&[ix], Some(&payer.pubkey()), &[&payer], bh);
    let e = env.ctx.banks_client.process_transaction(tx).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::KeeperIsVault));
    assert_eq!(env.account(1).await.status, Status::Open);
    assert_eq!(env.market().await.insurance, ins0, "insurance untouched");
    // an honest keeper wallet still works
    env.forfeit(1).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Forfeited);
}

// keep the unused-import lint quiet for helpers only some tests use
#[allow(dead_code)]
fn _unused(_: Keypair) {}
