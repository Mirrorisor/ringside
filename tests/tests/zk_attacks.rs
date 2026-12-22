//! Attack suite for the ZK perps program: every test mounts an attack and asserts the instruction
//! is refused (or, for the funding crank, that it gains nothing). Shared helpers live in zk_common.

mod zk_common;
use zk_common::*;

use anchor_lang::{AccountSerialize, InstructionData, ToAccountMetas};
use solana_sdk::{
    account::Account,
    pubkey::Pubkey,
    signature::{Keypair, Signer},
    system_program,
};

use ringside_zk_perps as zk;
use zk::testing::{test_params, TEST_MARK_Q64};
use zk::{Status, ZkError};

#[tokio::test]
async fn open_proof_replayed_on_a_second_market() {
    let mut env = setup().await;
    // Market id 2 with identical parameters, mark and LP funding. The fixture proof is bound to the
    // account PDA under market 1 (the account key includes the market), so it cannot verify here.
    let (market2, _) = Pubkey::find_program_address(&[b"zkmarket", &2u32.to_le_bytes()], &zk::ID);
    let (vault2, _) = Pubkey::find_program_address(&[b"zkvault", market2.as_ref()], &zk::ID);
    let (market1, vault1) = (env.market, env.vault);
    env.market = market2;
    env.vault = vault2;
    let init = init_ix_for(&env, 2);
    let a = env.authority.insecure_clone();
    let ext = env.init_ext_ix();
    env.send(&[init, ext], &[&a]).await.unwrap();
    env.set_mark(TEST_MARK_Q64).await;
    let ix = env.deposit_ix(300_000 * USDC);
    env.send(&[ix], &[&a]).await.unwrap();
    env.warp(1).await;
    assert_eq!(env.market().await.params_version, 1);

    let f = open_fixture("open_long_ok");
    let e = env.request(1, &f, TIER).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BadProof));
    assert_eq!(env.market().await.liable_accounts, 0);
    assert_eq!(env.token_balance(env.owner_usdc).await, 10_000 * USDC, "nothing escrowed");

    // Control: the same proof is good on the market it was made for.
    env.market = market1;
    env.vault = vault1;
    env.ready().await;
    env.request(1, &f, TIER).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::PendingOpen);
}

/// Builds the init_market instruction for another market id (env.market / env.vault must already point at it).
fn init_ix_for(env: &Env, id: u32) -> solana_sdk::instruction::Instruction {
    env.init_ix_with(id, test_params(), env.authority.pubkey(), env.authority.pubkey())
}

/// Points env at market `id` and returns its (market, vault).
fn point_at(env: &mut Env, id: u32) -> (Pubkey, Pubkey) {
    let (market, _) = Pubkey::find_program_address(&[b"zkmarket", &id.to_le_bytes()], &zk::ID);
    let (vault, _) = Pubkey::find_program_address(&[b"zkvault", market.as_ref()], &zk::ID);
    env.market = market;
    env.vault = vault;
    (market, vault)
}

/// Gives `key` 10 SOL so a failure below is the program's refusal, not a payer that cannot cover rent.
fn fund(env: &mut Env, key: &Pubkey) {
    env.ctx.set_account(key, &solana_sdk::account::AccountSharedData::new(10_000_000_000, 0, &solana_sdk::system_program::ID));
}

#[tokio::test]
async fn market_id_squatted_by_someone_who_is_not_the_upgrade_authority() {
    let mut env = setup().await;
    point_at(&mut env, 2);
    let squatter = Keypair::new();
    fund(&mut env, &squatter.pubkey()); // a real squatter can pay rent; the refusal must not depend on being broke
    let payer = env.ctx.payer.insecure_clone();
    let ix = env.init_ix_with(2, test_params(), payer.pubkey(), squatter.pubkey());
    let e = env.send(&[ix], &[&squatter]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::NotUpgradeAuthority));
    assert!(env.ctx.banks_client.get_account(env.market).await.unwrap().is_none(), "market id 2 is still free");

    // Signing as admin with the squatter's own key named as the market authority is refused the same way.
    let ix = env.init_ix_with(2, test_params(), squatter.pubkey(), squatter.pubkey());
    let e = env.send(&[ix], &[&squatter]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::NotUpgradeAuthority));

    // The upgrade authority can co-sign a market whose authority is another key (the devnet split: deploy wallet + market authority).
    let ix = env.init_ix_with(2, test_params(), payer.pubkey(), env.authority.pubkey());
    let a = env.authority.insecure_clone();
    env.send(&[ix], &[&a]).await.unwrap();
    assert_eq!(env.market().await.authority, payer.pubkey());
}

#[tokio::test]
async fn market_cannot_be_created_once_the_program_is_frozen() {
    let mut env = setup().await;
    env.ctx.set_account(&program_data_of(&zk::ID), &solana_sdk::account::AccountSharedData::from(program_data_account(None)));
    let ix = env.init_ix();
    let a = env.authority.insecure_clone();
    let e = env.send(&[ix], &[&a]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::NotUpgradeAuthority));
}

#[tokio::test]
async fn market_created_with_another_programs_program_data() {
    let mut env = setup().await;
    // A ProgramData account at another program's address naming the attacker is not this program's.
    let attacker = Keypair::new();
    fund(&mut env, &attacker.pubkey());
    let other = Pubkey::new_unique();
    env.ctx.set_account(&program_data_of(&other), &solana_sdk::account::AccountSharedData::from(program_data_account(Some(attacker.pubkey()))));
    let mut ix = env.init_ix_with(zk::testing::TEST_MARKET_ID, test_params(), attacker.pubkey(), attacker.pubkey());
    for m in ix.accounts.iter_mut() {
        if m.pubkey == program_data_of(&zk::ID) {
            m.pubkey = program_data_of(&other);
        }
    }
    let e = env.send(&[ix], &[&attacker]).await.unwrap_err();
    assert_eq!(custom_err(e), anchor_lang::error::ErrorCode::ConstraintSeeds as u32);
}

#[tokio::test]
async fn refresh_proof_from_account_a_on_account_b_of_the_same_owner() {
    let mut env = setup().await;
    env.open_for_refresh().await;
    env.set_mark(TEST_MARK_Q64).await;
    env.warp(1).await;
    // Account 2: an exact copy of the open account 1 under the owner's account id 2 (state planted
    // directly, since no open proof exists for id 2). Only failing transactions follow, so the
    // double-counted escrow never meets the conservation check.
    let mut a2 = env.account(1).await;
    a2.account_id = 2;
    let (key2, bump) = Pubkey::find_program_address(
        &[b"zkacct", env.market.as_ref(), env.owner.pubkey().as_ref(), &2u64.to_le_bytes()],
        &zk::ID,
    );
    assert_eq!(key2, env.account_key(2));
    a2.bump = bump;
    let mut data = Vec::new();
    a2.try_serialize(&mut data).unwrap();
    let src = env.ctx.banks_client.get_account(env.account_key(1)).await.unwrap().unwrap();
    data.resize(src.data.len(), 0);
    env.ctx.set_account(&key2, &Account { lamports: src.lamports, data, owner: zk::ID, executable: false, rent_epoch: 0 }.into());
    assert_eq!(env.account(2).await.status, Status::Open);

    // refresh_ok was proved for account 1; the same owner presents it for account 2.
    let f = refresh_fixture();
    let o = env.owner.insecure_clone();
    let e = env.refresh(2, &o, &f).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BadProof));
    let b = env.account(2).await;
    assert_eq!((b.seq, b.lo, b.hi), (1, a2.lo, a2.hi), "account B untouched");
}

#[tokio::test]
async fn settle_proof_with_p_inflated_by_one() {
    let mut env = setup().await;
    let (p, proof) = settle_fixture("settle_win");
    env.closed_at(TEST_MARK_Q64 * 11_000 / 10_000).await;
    let o = env.owner.insecure_clone();
    let lp0 = env.market().await.lp_capital;
    let e = env.settle(1, &o, env.owner_usdc, p + 1, proof).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BadProof));
    assert_eq!(env.account(1).await.status, Status::Closed);
    assert_eq!(env.token_balance(env.owner_usdc).await, 9_000 * USDC);
    assert_eq!(env.market().await.lp_capital, lp0);
    env.settle(1, &o, env.owner_usdc, p, proof).await.unwrap();
}

#[tokio::test]
async fn settle_proof_from_before_a_params_change() {
    let mut env = setup().await;
    let (p, proof) = settle_fixture("settle_win");
    env.closed_at(TEST_MARK_Q64 * 11_000 / 10_000).await;
    let o = env.owner.insecure_clone();
    // The authority changes parameters (version 2) and the position is re-proved under them, which
    // stamps the new version on the account (planted here: refresh needs a version-2 proof).
    let a = env.authority.insecure_clone();
    let mut np = test_params();
    np.maint_bps = 1200;
    let ix = env.authority_ix(a.pubkey(), zk::instruction::SetParams { params: np }.data());
    env.send(&[ix], &[&a]).await.unwrap();
    assert_eq!(env.market().await.params_version, 2);
    let mut acc = env.account(1).await;
    acc.params_version = 2;
    let key = env.account_key(1);
    let src = env.ctx.banks_client.get_account(key).await.unwrap().unwrap();
    let mut data = Vec::new();
    acc.try_serialize(&mut data).unwrap();
    data.resize(src.data.len(), 0);
    env.ctx.set_account(&key, &Account { data, ..src }.into());
    env.warp(1).await;
    // The settle proof from before the change binds version 1: refused.
    let e = env.settle(1, &o, env.owner_usdc, p, proof).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BadProof));
    assert_eq!(env.account(1).await.status, Status::Closed);
    assert_eq!(env.token_balance(env.owner_usdc).await, 9_000 * USDC);
}

#[tokio::test]
async fn forfeit_inside_range_before_expiry() {
    let mut env = setup().await;
    env.open_for_refresh().await;
    // Freshly opened, mark in range, clock never started.
    let e = env.forfeit(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::NotOutOfRange));
    // Mark leaves the range and the clock starts; then the mark comes back in and the grace passes.
    let (lo, grace) = (env.account(1).await.lo, env.market().await.grace_slots);
    env.set_mark(lo - 1).await;
    env.mark_oor(1).await.unwrap();
    let since = env.account(1).await.out_of_range_since;
    assert!(since > 0);
    env.at(since + grace + 5, TEST_MARK_Q64).await;
    let e = env.forfeit(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::NotOutOfRange));
    assert_eq!(env.account(1).await.status, Status::Open);
    assert_eq!(env.market().await.open_accounts, 1);
}

#[tokio::test]
async fn request_open_with_lo_hi_not_containing_the_mark() {
    let mut env = setup().await;
    env.ready().await;
    // same grid ratio, shifted up and down so the mark is outside
    for shift_up in [true, false] {
        let mut bad = open_fixture("open_long_ok");
        if shift_up {
            bad.lo += bad.lo / 2;
            bad.hi += bad.hi / 2;
        } else {
            bad.lo -= bad.lo / 3;
            bad.hi -= bad.hi / 3;
        }
        let e = env.request(1, &bad, TIER).await.unwrap_err();
        assert_eq!(custom_err(e), code(ZkError::BadRange), "shift_up={shift_up}");
    }
    assert_eq!(env.market().await.liable_accounts, 0);
    assert_eq!(env.token_balance(env.owner_usdc).await, 10_000 * USDC);
}

#[tokio::test]
async fn set_mark_from_a_non_authority() {
    let mut env = setup().await;
    env.init_market().await;
    env.set_mark(TEST_MARK_Q64).await;
    let stranger = Keypair::new();
    let ix = env.authority_ix(stranger.pubkey(), zk::instruction::SetMark { mark_q64: TEST_MARK_Q64 * 2 }.data());
    let e = env.send(&[ix], &[&stranger]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::Unauthorized));
    assert_eq!(env.market().await.mark_q64, TEST_MARK_Q64);
    // set_params and the other authority-only call are shut to strangers too
    let ix = env.authority_ix(stranger.pubkey(), zk::instruction::SetParams { params: test_params() }.data());
    let e = env.send(&[ix], &[&stranger]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::Unauthorized));
    assert_eq!(env.market().await.params_version, 1);
}

#[tokio::test]
async fn lp_withdraw_by_non_authority_while_public_lp_is_false() {
    let mut env = setup().await;
    env.ready().await;
    assert!(!env.market().await.public_lp);
    // The depositor wallet is the authority; a stranger tries to drain the vault to their own account.
    let stranger = Keypair::new();
    let theirs = Pubkey::new_unique();
    env.ctx.set_account(&theirs, &packed_token(stranger.pubkey(), 0).into());
    let ix = solana_sdk::instruction::Instruction {
        program_id: zk::ID,
        accounts: zk::accounts::LpWithdraw {
            authority: stranger.pubkey(),
            market: env.market,
            ext: env.ext_key(),
            vault: env.vault,
            destination: theirs,
            token_program: spl_token::ID,
        }
        .to_account_metas(None),
        data: zk::instruction::LpWithdraw { amount: USDC }.data(),
    };
    let e = env.send(&[ix], &[&stranger]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::Unauthorized));
    assert_eq!(env.token_balance(theirs).await, 0);
    assert_eq!(env.market().await.lp_capital, 300_000 * USDC);
}

#[tokio::test]
async fn crank_funding_twice_in_one_second_adds_nothing() {
    let mut env = setup().await;
    env.init_market().await;
    let a = env.authority.insecure_clone();
    let mut p = test_params();
    p.rate_per_hour = 50_000_000;
    let ix = env.authority_ix(a.pubkey(), zk::instruction::SetParams { params: p }.data());
    env.send(&[ix], &[&a]).await.unwrap();
    env.warp(1).await;
    env.advance_clock(3600).await;
    let ix = env.crank_ix();
    env.send(&[ix], &[]).await.unwrap();
    let m1 = env.market().await;
    assert!(m1.funding_index > 0);
    // Hammer the crank at an unchanged wall-clock second: neither the index nor its clock moves.
    for _ in 0..3 {
        env.warp(1).await;
        let ts = env.ctx.banks_client.get_sysvar::<solana_sdk::clock::Clock>().await.unwrap().unix_timestamp;
        env.set_ts(ts.min(m1.last_funding_ts)).await; // pin to the second of the last accrual
        let ix = env.crank_ix();
        env.send(&[ix], &[]).await.unwrap();
        let m = env.market().await;
        assert_eq!((m.funding_index, m.last_funding_ts), (m1.funding_index, m1.last_funding_ts));
    }
}
