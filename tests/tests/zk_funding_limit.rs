//! F-Z4: the funding index saturates at `INDEX_MAX` instead of freezing the market, and new opens are refused near the limit.
//! Run: cd tests && cargo test --test zk_funding_limit

mod zk_common;
use zk_common::*;

use anchor_lang::{AccountDeserialize, AccountSerialize, Discriminator, InstructionData, Space};
use solana_program_test::BanksClientError;
use solana_sdk::{compute_budget::ComputeBudgetInstruction, signature::Signer};

use ringside_zk_perps as zk;
use zk::testing::{test_params, TEST_MARK_Q64};
use zk::{fmax, refresh_slack, Status, ZkAccount, ZkError, INDEX_MAX};

async fn set_params(env: &mut Env, p: zk::MarketParams) -> Result<(), BanksClientError> {
    let a = env.authority.insecure_clone();
    let ix = env.authority_ix(a.pubkey(), zk::instruction::SetParams { params: p }.data());
    env.send(&[ix], &[&a]).await
}

/// A zeroed `ZkAccount` at account 2's address (status 0, no collateral), present from genesis so `clone_open_account` only overwrites it.
fn placeholder_for_account_2() -> (solana_sdk::pubkey::Pubkey, solana_sdk::account::Account) {
    let owner = solana_sdk::signature::Keypair::new_from_array([9u8; 32]).pubkey();
    let market = solana_sdk::pubkey::Pubkey::find_program_address(&[b"zkmarket", &zk::testing::TEST_MARKET_ID.to_le_bytes()], &zk::ID).0;
    let key = solana_sdk::pubkey::Pubkey::find_program_address(&[b"zkacct", market.as_ref(), owner.as_ref(), &2u64.to_le_bytes()], &zk::ID).0;
    let mut data = ZkAccount::DISCRIMINATOR.to_vec();
    data.extend(vec![0u8; ZkAccount::INIT_SPACE]);
    (key, solana_sdk::account::Account { lamports: 10 * SOL, data, owner: zk::ID, executable: false, rent_epoch: 0 })
}

/// Copies open account 1 to account id 2 (same owner and market) and funds the vault for its escrow, so a second position exists without a
/// second proof (the fixtures are bound to account 1). Only `fill_close` and `forfeit` run on it, and neither takes a proof.
async fn clone_open_account(env: &mut Env) {
    let a1 = env.account(1).await;
    let mut a2 = a1.clone();
    a2.account_id = 2;
    env.force_account(2, |a| *a = a2).await;
    let tier = (a1.collateral + a1.open_fee_paid) as u128;
    let mult = a1.max_payout_mult as u128;
    env.force_market(|m| {
        m.open_accounts += 1;
        m.liable_accounts += 1;
        m.liable_tier_total += tier;
        m.liable_payout_total += tier * mult;
    })
    .await;
    let mut v = env.ctx.banks_client.get_account(env.vault).await.unwrap().unwrap();
    let mut tok = <spl_token::state::Account as solana_sdk::program_pack::Pack>::unpack(&v.data).unwrap();
    tok.amount += a1.collateral;
    <spl_token::state::Account as solana_sdk::program_pack::Pack>::pack(tok, &mut v.data).unwrap();
    env.ctx.set_account(&env.vault, &v.into());
    env.assert_conserved().await;
}

#[tokio::test]
async fn fz4_saturated_index_keeps_close_forfeit_and_set_params_alive() {
    let mut env = setup_with(vec![placeholder_for_account_2()]).await;
    env.open_for_refresh().await;
    clone_open_account(&mut env).await;
    let lo = env.account(1).await.lo;
    let grace = env.market().await.grace_slots;

    // The audit's accepted rate: validate_params now refuses it, so it is written straight into the market.
    let bad_rate = INDEX_MAX * 3600 / 86_520 - 1;
    env.force_market(|m| {
        m.rate_per_hour = bad_rate;
        m.max_rate_per_hour = bad_rate;
    })
    .await;
    let mut p = test_params();
    p.rate_per_hour = bad_rate;
    p.max_rate_per_hour = bad_rate;
    let e = set_params(&mut env, p).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BadParams), "validate_params refuses the rate");

    // Account 1 asks to close; account 2 goes out of range with its clock started.
    let o = env.owner.insecure_clone();
    env.request_close(1, &o).await.unwrap();
    env.set_mark(lo - 1).await;
    env.mark_oor(2).await.unwrap();
    let since = env.account(2).await.out_of_range_since;
    assert!(since > 0);

    // Past the point where the old accrual overflowed. The market's accrual clock is moved back rather than the bank clock
    // forward: the same elapsed time, without the range expiring or the bank clock jumping (a big forward jump makes later
    // warps in program-test unreliable).
    env.force_market(|m| m.last_funding_ts -= 86_520 + 600).await;
    let ix = env.crank_ix();
    env.send(&[ComputeBudgetInstruction::set_compute_unit_limit(200_000), ix], &[]).await.unwrap();
    let m = env.market().await;
    assert_eq!(m.funding_index, INDEX_MAX);
    assert_eq!(m.last_funding_ts, env.ctx.banks_client.get_sysvar::<solana_sdk::clock::Clock>().await.unwrap().unix_timestamp);

    // Close fill on a saturated index.
    let now = env.slot().await;
    env.at(now + 10, lo - 1).await;
    env.fill_close(1).await.unwrap();
    let a1 = env.account(1).await;
    assert_eq!((a1.status, a1.close_index), (Status::Closed, INDEX_MAX));

    // Forfeit after grace, observed as a keeper would (a fresh mark and an observation at least every 100 slots).
    let target = since + grace;
    loop {
        let now = env.slot().await;
        if target <= now + 100 {
            break;
        }
        env.at(now + 100, lo - 1).await;
        env.mark_oor(2).await.unwrap();
    }
    env.at(target, lo - 1).await;
    env.forfeit(2).await.unwrap();
    assert_eq!(env.account(2).await.status, Status::Forfeited);

    // A new open is refused near the limit (checked before the proof, so a fixture proof for another id is enough).
    let f = open_fixture("open_long_ok");
    let now = env.slot().await;
    env.at(now + 1, TEST_MARK_Q64).await;
    let e = env.request(3, &f, TIER).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::FundingNearLimit));

    // The authority can still recover the market by lowering the rate.
    let mut p = test_params();
    p.rate_per_hour = 0;
    p.max_rate_per_hour = 0;
    set_params(&mut env, p).await.unwrap();
    let m = env.market().await;
    assert_eq!((m.rate_per_hour, m.max_rate_per_hour, m.funding_index), (0, 0, INDEX_MAX));
}

#[tokio::test]
async fn request_open_refused_near_the_funding_limit() {
    let mut env = setup().await;
    env.ready().await;
    let m = env.market().await;
    let (fm, slack) = (fmax(&m), refresh_slack(m.max_rate_per_hour, m.refresh_slack_secs));
    assert!(fm > 0 && slack > 0);
    let f = open_fixture("open_long_ok");

    // One unit past the headroom: refused, and nothing is stored.
    env.force_market(|m| m.funding_index = INDEX_MAX - fm - slack + 1).await;
    let e = env.request(1, &f, TIER).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::FundingNearLimit));
    assert!(env.ctx.banks_client.get_account(env.account_key(1)).await.unwrap().is_none());

    // Exactly at the headroom: the funding check passes and the request goes ahead as normal.
    env.force_market(|m| m.funding_index = INDEX_MAX - fm - slack).await;
    env.set_mark(TEST_MARK_Q64).await;
    env.request(1, &f, TIER).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::PendingOpen);
}

/// `request_open` accrues the funding index to now before the near-limit check, so a market nobody has cranked cannot let a
/// request through on a stale (lower) stored index.
#[tokio::test]
async fn request_open_accrues_funding_before_the_near_limit_check() {
    let mut env = setup().await;
    env.ready().await;
    let m = env.market().await;
    let (fm, slack) = (fmax(&m), refresh_slack(m.max_rate_per_hour, m.refresh_slack_secs));
    let rate = m.max_rate_per_hour;
    assert!(rate >= 3600);
    let f = open_fixture("open_long_ok");

    // The stored index sits exactly one hour of funding below the limit's headroom, and the market has not been cranked for that hour.
    // The stored value passes the check; the accrued one is `rate` past the headroom.
    let one_hour = rate; // rate_per_hour x 3600 s / 3600
    env.force_market(|m| {
        m.rate_per_hour = rate;
        m.funding_index = INDEX_MAX - fm - slack - 1;
        m.last_funding_ts -= 3600;
    })
    .await;
    let e = env.request(1, &f, TIER).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::FundingNearLimit), "refused on the accrued index, not the stored one");
    assert!(env.ctx.banks_client.get_account(env.account_key(1)).await.unwrap().is_none());

    // Control: with the stored index two hours of funding below the headroom the accrued one (about one hour closer) still fits, so the
    // request goes ahead, and the index is accrued by the request.
    let stored = INDEX_MAX - fm - slack - 2 * one_hour;
    env.force_market(|m| m.funding_index = stored).await;
    env.set_mark(TEST_MARK_Q64).await;
    env.request(1, &f, TIER).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::PendingOpen);
    let m = env.market().await;
    assert!(m.funding_index >= stored + one_hour && m.funding_index <= INDEX_MAX - fm - slack, "request_open accrued the index to now");
}

/// The same request sent again right after a state change runs again: `send` must not reuse the first one's blockhash, or the bank
/// answers with the first result.
#[tokio::test]
async fn a_repeated_send_sees_the_new_state() {
    let mut env = setup().await;
    env.ready().await;
    let f = open_fixture("open_long_ok");
    env.force_market(|m| m.funding_index = INDEX_MAX).await;
    for round in 0..60 {
        env.force_ext(|e| e.paused = round % 2 == 1).await;
        let expected = if round % 2 == 1 { ZkError::MarketPaused } else { ZkError::FundingNearLimit };
        let e = env.request(1, &f, TIER).await.unwrap_err();
        assert_eq!(custom_err(e), code(expected), "round {round}");
    }
}
