//! Refresh delegation: an owner lets another wallet (a keeper) move a live position's range while the
//! owner is offline. The delegate can only refresh; everything else stays owner-only.

mod zk_common;
use zk_common::*;

use anchor_lang::{AccountSerialize, InstructionData, ToAccountMetas};
use solana_program_test::BanksClientError;
use solana_sdk::{
    account::{Account, AccountSharedData},
    compute_budget::ComputeBudgetInstruction,
    instruction::Instruction,
    pubkey::Pubkey,
    signature::{Keypair, Signer},
    system_program,
};

use ringside_zk_perps as zk;
use zk::testing::TEST_MARK_Q64;
use zk::{Status, ZkError, ZkProof, ZkRefresher};

const HAS_ONE: u32 = anchor_lang::error::ErrorCode::ConstraintHasOne as u32;
const NOT_INITIALIZED: u32 = anchor_lang::error::ErrorCode::AccountNotInitialized as u32;
const SEEDS: u32 = anchor_lang::error::ErrorCode::ConstraintSeeds as u32;

fn entry_key(account: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"zkrefresher", account.as_ref()], &zk::ID).0
}

fn set_ix(env: &Env, id: u64, signer: Pubkey, refresher: Pubkey, account_created_slot: u64) -> Instruction {
    let account = env.account_key(id);
    Instruction {
        program_id: zk::ID,
        accounts: zk::accounts::SetRefresher {
            owner: signer,
            account,
            refresher_entry: entry_key(&account),
            system_program: system_program::ID,
        }
        .to_account_metas(None),
        data: zk::instruction::SetRefresher { refresher, account_created_slot }.data(),
    }
}

fn clear_ix(env: &Env, id: u64, signer: Pubkey, account_created_slot: u64) -> Instruction {
    Instruction {
        program_id: zk::ID,
        accounts: zk::accounts::ClearRefresher { owner: signer, refresher_entry: entry_key(&env.account_key(id)) }.to_account_metas(None),
        data: zk::instruction::ClearRefresher { account_created_slot }.data(),
    }
}

fn delegated_ix(env: &Env, id: u64, signer: Pubkey, lo: u128, hi: u128, i_proof: u128, proof: ZkProof) -> Instruction {
    let account = env.account_key(id);
    Instruction {
        program_id: zk::ID,
        accounts: zk::accounts::RefreshDelegated { refresher: signer, market: env.market, account, refresher_entry: entry_key(&account) }
            .to_account_metas(None),
        data: zk::instruction::RefreshDelegated { lo, hi, i_proof, proof }.data(),
    }
}

async fn set(env: &mut Env, refresher: Pubkey) -> Result<(), BanksClientError> {
    let o = env.owner.insecure_clone();
    let life = env.life(1).await;
    let ix = set_ix(env, 1, o.pubkey(), refresher, life);
    env.send(&[ix], &[&o]).await
}

async fn refresh_as(env: &mut Env, signer: &Keypair) -> Result<(), BanksClientError> {
    let f = refresh_fixture();
    let ix = delegated_ix(env, 1, signer.pubkey(), f.lo, f.hi, f.i_now, f.proof);
    env.send(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix], &[signer]).await
}

/// The `refresh_ok` fixture's state, ten minutes on, with a fresh mark.
async fn ready_to_refresh(env: &mut Env) {
    env.open_for_refresh().await;
    env.advance_clock(600).await;
    env.set_mark(TEST_MARK_Q64).await;
}

async fn entry(env: &mut Env) -> Option<ZkRefresher> {
    let key = entry_key(&env.account_key(1));
    let acc = env.ctx.banks_client.get_account(key).await.unwrap()?;
    Some(anchor_lang::AccountDeserialize::try_deserialize(&mut acc.data.as_slice()).unwrap())
}

#[tokio::test]
async fn delegate_moves_the_range_without_the_owner_signing() {
    let mut env = setup().await;
    ready_to_refresh(&mut env).await;
    let keeper = Keypair::new();
    set(&mut env, keeper.pubkey()).await.unwrap();
    let e = entry(&mut env).await.expect("entry exists");
    let a0 = env.account(1).await;
    assert_eq!((e.account, e.owner, e.refresher, e.commitment), (env.account_key(1), env.owner.pubkey(), keeper.pubkey(), a0.commitment));

    refresh_as(&mut env, &keeper).await.unwrap();
    let f = refresh_fixture();
    let a = env.account(1).await;
    assert_eq!((a.lo, a.hi, a.seq, a.status), (f.lo, f.hi, 2, Status::Open));
    assert!(a.range_expiry > a0.range_expiry, "expiry moved forward");
    assert_eq!((a.entry_q64, a.collateral, a.owner), (a0.entry_q64, a0.collateral, a0.owner), "position untouched");

    // The same proof cannot be replayed by the delegate or the owner: seq moved.
    env.warp(1).await;
    env.set_mark(TEST_MARK_Q64).await;
    let err = refresh_as(&mut env, &keeper).await.unwrap_err();
    assert_eq!(custom_err(err), code(ZkError::BadProof));
}

#[tokio::test]
async fn owner_refresh_still_works_with_a_delegate_set() {
    let mut env = setup().await;
    ready_to_refresh(&mut env).await;
    set(&mut env, Keypair::new().pubkey()).await.unwrap();
    let o = env.owner.insecure_clone();
    env.refresh(1, &o, &refresh_fixture()).await.unwrap();
    assert_eq!(env.account(1).await.seq, 2);
}

#[tokio::test]
async fn a_wallet_that_is_not_the_delegate_cannot_refresh() {
    let mut env = setup().await;
    ready_to_refresh(&mut env).await;
    // No delegate at all.
    let stranger = Keypair::new();
    let err = refresh_as(&mut env, &stranger).await.unwrap_err();
    assert_eq!(custom_err(err), NOT_INITIALIZED);
    // A delegate, but someone else signs. The refresh below is byte-for-byte the one refused above; a new slot gives it a new
    // blockhash so the bank runs it instead of returning the cached result for the same signature.
    set(&mut env, Keypair::new().pubkey()).await.unwrap();
    env.warp(1).await;
    let err = refresh_as(&mut env, &stranger).await.unwrap_err();
    assert_eq!(custom_err(err), HAS_ONE);
    assert_eq!(env.account(1).await.seq, 1);
}

#[tokio::test]
async fn only_the_owner_sets_a_delegate_and_not_to_themselves() {
    let mut env = setup().await;
    ready_to_refresh(&mut env).await;
    let o = env.owner.pubkey();
    let err = set(&mut env, o).await.unwrap_err();
    assert_eq!(custom_err(err), code(ZkError::RefresherIsOwner));

    // A stranger names themselves as the delegate of the owner's position.
    let thief = Keypair::new();
    env.ctx.set_account(&thief.pubkey(), &AccountSharedData::from(Account { lamports: 10_000_000_000, owner: system_program::ID, ..Account::default() }));
    let life = env.life(1).await;
    let ix = set_ix(&env, 1, thief.pubkey(), thief.pubkey(), life);
    let err = env.send(&[ix], &[&thief]).await.unwrap_err();
    assert!([HAS_ONE, SEEDS].contains(&custom_err(err)), "refused by the owner or seeds check");
    assert!(entry(&mut env).await.is_none());
}

#[tokio::test]
async fn a_second_delegate_needs_the_first_cleared() {
    let mut env = setup().await;
    ready_to_refresh(&mut env).await;
    let first = Keypair::new();
    set(&mut env, first.pubkey()).await.unwrap();
    env.warp(1).await;
    assert!(set(&mut env, Keypair::new().pubkey()).await.is_err(), "the entry already exists");
    assert_eq!(entry(&mut env).await.unwrap().refresher, first.pubkey());
}

#[tokio::test]
async fn clear_ends_the_delegation_and_returns_the_rent() {
    let mut env = setup().await;
    ready_to_refresh(&mut env).await;
    let keeper = Keypair::new();
    set(&mut env, keeper.pubkey()).await.unwrap();
    let o = env.owner.insecure_clone();
    let before = env.ctx.banks_client.get_balance(o.pubkey()).await.unwrap();

    // A stranger cannot clear it.
    let stranger = Keypair::new();
    let life = env.life(1).await;
    let ix = clear_ix(&env, 1, stranger.pubkey(), life);
    let err = env.send(&[ix], &[&stranger]).await.unwrap_err();
    assert_eq!(custom_err(err), HAS_ONE);

    let ix = clear_ix(&env, 1, o.pubkey(), life);
    env.send(&[ix], &[&o]).await.unwrap();
    assert!(entry(&mut env).await.is_none());
    assert!(env.ctx.banks_client.get_balance(o.pubkey()).await.unwrap() > before, "rent back to the owner");

    let err = refresh_as(&mut env, &keeper).await.unwrap_err();
    assert_eq!(custom_err(err), NOT_INITIALIZED);
}

#[tokio::test]
async fn a_delegate_set_for_an_earlier_position_at_the_same_address_is_refused() {
    let mut env = setup().await;
    ready_to_refresh(&mut env).await;
    // An entry left over from an earlier position that used this account id: same address, other commitment.
    let keeper = Keypair::new();
    let account = env.account_key(1);
    let key = entry_key(&account);
    let (_, bump) = Pubkey::find_program_address(&[b"zkrefresher", account.as_ref()], &zk::ID);
    let account_created_slot = env.life(1).await;
    let stale = ZkRefresher { account, owner: env.owner.pubkey(), refresher: keeper.pubkey(), commitment: [7u8; 32], bump, account_created_slot, _reserved: [0; 32] };
    let mut data = Vec::new();
    stale.try_serialize(&mut data).unwrap();
    env.ctx.set_account(&key, &AccountSharedData::from(Account { lamports: 10_000_000_000, data, owner: zk::ID, ..Account::default() }));

    let err = refresh_as(&mut env, &keeper).await.unwrap_err();
    assert_eq!(custom_err(err), code(ZkError::RefresherStale));
    assert_eq!(env.account(1).await.seq, 1);
}

#[tokio::test]
async fn the_delegate_cannot_close_the_position() {
    let mut env = setup().await;
    ready_to_refresh(&mut env).await;
    let keeper = Keypair::new();
    set(&mut env, keeper.pubkey()).await.unwrap();
    let err = env.request_close(1, &keeper).await.unwrap_err();
    assert_eq!(custom_err(err), HAS_ONE);
    assert_eq!(env.account(1).await.status, Status::Open);
}

#[tokio::test]
async fn a_delegate_cannot_be_set_once_the_position_is_closing() {
    let mut env = setup().await;
    ready_to_refresh(&mut env).await;
    let o = env.owner.insecure_clone();
    env.request_close(1, &o).await.unwrap();
    let err = set(&mut env, Keypair::new().pubkey()).await.unwrap_err();
    assert_eq!(custom_err(err), code(ZkError::WrongStatus));
}

/// A position reopened at the same address with the same side and size still gets a new commitment (its salt is fresh), so a delegate
/// set for the earlier one cannot refresh it.
#[tokio::test]
async fn reopened_account_does_not_match_an_old_delegate() {
    let mut env = setup().await;
    ready_to_refresh(&mut env).await;
    let keeper = Keypair::new();
    set(&mut env, keeper.pubkey()).await.unwrap();
    // The first position ends and its account is closed; the delegate entry stays behind.
    let o = env.owner.insecure_clone();
    env.make_outdated(1).await;
    env.refund_outdated(1, &o).await.unwrap();
    let life = env.life(1).await;
    let ix = env.close_account_ix(1, o.pubkey(), life);
    env.send(&[ix], &[&o]).await.unwrap();
    env.warp(1).await;
    env.set_mark(TEST_MARK_Q64).await;
    env.request(1, &open_fixture("open_long_ok"), TIER).await.unwrap();
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64).await;
    env.fill(1).await.unwrap();
    // The fixtures hold one opening, so what a fresh salt changes is written in.
    env.force_account(1, |a| a.commitment[31] ^= 1).await;
    env.warp(1).await;
    env.set_mark(TEST_MARK_Q64).await;
    let err = refresh_as(&mut env, &keeper).await.unwrap_err();
    assert_eq!(custom_err(err), code(ZkError::RefresherStale));
    assert_eq!(env.account(1).await.seq, 1);
}

/// The same opening in an account created at a later slot: the delegate set for the earlier one cannot refresh it.
#[tokio::test]
async fn a_delegate_applies_to_the_account_it_was_set_for_even_with_the_same_commitment() {
    let mut env = setup().await;
    ready_to_refresh(&mut env).await;
    let keeper = Keypair::new();
    set(&mut env, keeper.pubkey()).await.unwrap();
    env.force_account(1, |a| a.created_slot += 1).await;
    let err = refresh_as(&mut env, &keeper).await.unwrap_err();
    assert_eq!(custom_err(err), code(ZkError::RefresherStale));
}
