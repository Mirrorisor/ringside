//! ZKP-04: refunds never block. A refund goes to the owner's token account when it can take it and otherwise to a program-held
//! claim account (`["zkclaim", market, owner]`) that the owner empties with `withdraw_claim`.
//! Run: cd tests && cargo test --features devnet --test zk_claim

mod zk_common;
use zk_common::*;

use solana_sdk::{
    program_pack::Pack,
    pubkey::Pubkey,
    signature::{Keypair, Signer},
    system_instruction,
};

use ringside_zk_perps as zk;
use zk::testing::TEST_MARK_Q64;
use zk::{Status, ZkError};

const CLAIM_SPACE: usize = spl_token::state::Account::LEN;

async fn lamports(env: &mut Env, key: Pubkey) -> u64 {
    env.ctx.banks_client.get_balance(key).await.unwrap()
}

async fn tier_of(env: &mut Env, id: u64) -> u64 {
    let a = env.account(id).await;
    a.collateral + a.open_fee_paid
}

/// An independent check of INV-Z1 and Z1b (the harness checks them after every transaction as well): the vault holds exactly
/// lp + insurance + the escrow of the non-Done accounts, and lp covers the liabilities. Claim balances are outside the vault.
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

#[tokio::test]
async fn refund_goes_to_owner_token_account_when_usable() {
    let mut env = setup().await;
    env.ready().await;
    env.request_then_leave_band().await;
    let before = env.token_balance(env.owner_usdc).await;
    let tier = tier_of(&mut env, 1).await;
    env.fill(1).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Done);
    assert_eq!(env.token_balance(env.owner_usdc).await, before + tier);
    let owner = env.owner.pubkey();
    assert_eq!(env.claim_balance(&owner).await, None, "no claim account was created, so no rent was spent");
    assert_eq!(env.market().await.liable_payout_total, 0);
    assert_invariants(&mut env).await;
}

#[tokio::test]
async fn refund_to_frozen_owner_account_goes_to_claim() {
    let mut env = setup().await;
    env.ready().await;
    env.request_then_leave_band().await;
    let owner_usdc = env.owner_usdc;
    let before = env.token_balance(owner_usdc).await;
    let tier = tier_of(&mut env, 1).await;
    env.freeze_token_account(owner_usdc).await;
    env.fill(1).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Done);
    assert_eq!(env.token_balance(owner_usdc).await, before, "the frozen account is untouched");
    assert_eq!(env.claim_balance(&env.owner.pubkey()).await, Some(tier));
    assert_eq!(env.market().await.liable_payout_total, 0);
    assert_invariants(&mut env).await;
}

#[tokio::test]
async fn refund_to_another_owners_token_account_is_refused() {
    // A filler cannot steer a refund to a wallet of their own by naming it as the owner's account, nor (M4) into the claim account.
    let mut env = setup().await;
    env.ready().await;
    env.request_then_leave_band().await;
    let thief = Keypair::new();
    let theirs = Pubkey::new_unique();
    env.ctx.set_account(&theirs, &packed_token(thief.pubkey(), 0).into());
    let mut ix = env.fill_ix(1);
    for m in ix.accounts.iter_mut().filter(|m| m.pubkey == env.owner_usdc) {
        m.pubkey = theirs;
    }
    let e = env.send(&[ix], &[]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::RefundAccountNotOwners));
    assert_eq!(env.token_balance(theirs).await, 0);
    assert_eq!(env.claim_balance(&env.owner.pubkey()).await, None);
    assert_eq!(env.account(1).await.status, Status::PendingOpen);
}

#[tokio::test]
async fn a_claim_account_that_is_not_the_owners_pda_is_refused() {
    let mut env = setup().await;
    env.ready().await;
    env.request_then_leave_band().await;
    let wrong = env.claim_key(&Pubkey::new_unique());
    let right = env.claim_key(&env.owner.pubkey());
    let mut ix = env.fill_ix(1);
    for m in ix.accounts.iter_mut().filter(|m| m.pubkey == right) {
        m.pubkey = wrong;
    }
    let e = env.send(&[ix], &[]).await.unwrap_err();
    assert_eq!(custom_err(e), anchor_lang::error::ErrorCode::ConstraintSeeds as u32);
    assert_eq!(env.account(1).await.status, Status::PendingOpen);
}

#[tokio::test]
async fn withdraw_claim_pays_owner_and_leaves_account_open() {
    let mut env = setup().await;
    env.ready().await;
    env.request_then_leave_band().await;
    let (owner, owner_usdc) = (env.owner.insecure_clone(), env.owner_usdc);
    let tier = tier_of(&mut env, 1).await;
    env.freeze_token_account(owner_usdc).await;
    env.fill(1).await.unwrap();
    assert_eq!(env.claim_balance(&owner.pubkey()).await, Some(tier));

    // The owner's own account is still frozen, so they take the claim to a fresh token account.
    let fresh = Pubkey::new_unique();
    env.ctx.set_account(&fresh, &packed_token(owner.pubkey(), 0).into());

    // A stranger cannot take it: not as themselves (their claim PDA does not exist), nor by naming the owner's claim account.
    let stranger = Keypair::new();
    let stranger_usdc = Pubkey::new_unique();
    env.ctx.set_account(&stranger_usdc, &packed_token(stranger.pubkey(), 0).into());
    let ix = env.withdraw_claim_ix(stranger.pubkey(), stranger_usdc);
    assert!(env.send(&[ix], &[&stranger]).await.is_err());
    let mut ix = env.withdraw_claim_ix(stranger.pubkey(), stranger_usdc);
    let (own, victim) = (env.claim_key(&stranger.pubkey()), env.claim_key(&owner.pubkey()));
    for m in ix.accounts.iter_mut().filter(|m| m.pubkey == own) {
        m.pubkey = victim;
    }
    let e = env.send(&[ix], &[&stranger]).await.unwrap_err();
    assert_eq!(custom_err(e), anchor_lang::error::ErrorCode::ConstraintSeeds as u32);
    assert_eq!(env.token_balance(stranger_usdc).await, 0);
    assert_eq!(env.claim_balance(&owner.pubkey()).await, Some(tier));

    // The owner cannot send it to a token account of someone else.
    let ix = env.withdraw_claim_ix(owner.pubkey(), stranger_usdc);
    let e = env.send(&[ix], &[&owner]).await.unwrap_err();
    assert_eq!(custom_err(e), anchor_lang::error::ErrorCode::ConstraintTokenOwner as u32);

    let ix = env.withdraw_claim_ix(owner.pubkey(), fresh);
    env.send(&[ix], &[&owner]).await.unwrap();
    assert_eq!(env.token_balance(fresh).await, tier);
    assert_eq!(env.claim_balance(&owner.pubkey()).await, Some(0), "the claim account stays open, empty");
    env.warp(1).await;
    let ix = env.withdraw_claim_ix(owner.pubkey(), fresh);
    let e = env.send(&[ix], &[&owner]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::NothingToClaim));
    assert_invariants(&mut env).await;
}

#[tokio::test]
async fn claim_rent_is_paid_by_the_filler_once() {
    let mut env = setup().await;
    env.ready().await;
    let filler = Keypair::new();
    let payer = env.ctx.payer.insecure_clone();
    let fund = system_instruction::transfer(&payer.pubkey(), &filler.pubkey(), 5 * SOL);
    env.send(&[fund], &[]).await.unwrap();
    let rent = env.ctx.banks_client.get_rent().await.unwrap().minimum_balance(CLAIM_SPACE);
    let (owner, owner_usdc) = (env.owner.insecure_clone(), env.owner_usdc);

    env.request_then_leave_band().await;
    let tier1 = tier_of(&mut env, 1).await;
    env.freeze_token_account(owner_usdc).await;
    let before = lamports(&mut env, filler.pubkey()).await;
    let ix = env.fill_ix_as(1, filler.pubkey());
    env.send(&[ix], &[&filler]).await.unwrap();
    assert_eq!(before - lamports(&mut env, filler.pubkey()).await, rent, "the filler paid the claim account's rent");
    assert_eq!(env.claim_balance(&owner.pubkey()).await, Some(tier1));

    // Second refund to the same owner: same claim account, no rent.
    let life = env.life(1).await;
    let ix = env.close_account_ix(1, owner.pubkey(), life);
    env.send(&[ix], &[&owner]).await.unwrap();
    env.warp(1).await;
    env.set_mark(TEST_MARK_Q64).await;
    // The owner's account is frozen: thaw it to escrow the second request, then freeze it again before the refund.
    let bal = env.token_balance(owner_usdc).await;
    env.ctx.set_account(&owner_usdc, &packed_token(owner.pubkey(), bal).into());
    env.request_then_leave_band().await;
    env.freeze_token_account(owner_usdc).await;
    let before = lamports(&mut env, filler.pubkey()).await;
    let ix = env.fill_ix_as(1, filler.pubkey());
    env.send(&[ix], &[&filler]).await.unwrap();
    assert_eq!(before, lamports(&mut env, filler.pubkey()).await, "the second refund costs the filler nothing");
    assert_eq!(env.claim_balance(&owner.pubkey()).await, Some(2 * tier1), "credits accumulate in the same account");
    assert_invariants(&mut env).await;
}

#[tokio::test]
async fn lamports_sent_to_the_claim_address_do_not_block_the_refund() {
    // Anyone can send lamports to the claim PDA's address ahead of time, which makes `create_account` fail on it.
    let mut env = setup().await;
    env.ready().await;
    env.request_then_leave_band().await;
    let owner_usdc = env.owner_usdc;
    let tier = tier_of(&mut env, 1).await;
    env.freeze_token_account(owner_usdc).await;
    let claim = env.claim_key(&env.owner.pubkey());
    let payer = env.ctx.payer.pubkey();
    // The smallest gift the runtime lets a system account hold (rent-exempt for no data): `create_account` would now fail on this address.
    let gift = env.ctx.banks_client.get_rent().await.unwrap().minimum_balance(0);
    let griefer_gift = system_instruction::transfer(&payer, &claim, gift);
    env.send(&[griefer_gift], &[]).await.unwrap();
    env.fill(1).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Done);
    assert_eq!(env.claim_balance(&env.owner.pubkey()).await, Some(tier));
}

#[tokio::test]
async fn vault_invariant_holds_with_claims() {
    // After each step: vault == lp + insurance + escrow, lp >= liabilities, and a claim balance never enters the ledger.
    let mut env = setup().await;
    env.ready().await;
    assert_invariants(&mut env).await;
    let f = open_fixture("open_long_ok");
    env.request(1, &f, TIER).await.unwrap();
    assert_invariants(&mut env).await;
    let owner_usdc = env.owner_usdc;
    env.drop_token_account(owner_usdc).await;
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64 * 10_500 / 10_000).await;
    let before = env.market().await;
    env.fill(1).await.unwrap();
    assert_invariants(&mut env).await;
    let after = env.market().await;
    assert_eq!((after.lp_capital, after.insurance), (before.lp_capital, before.insurance), "a full refund leaves lp and insurance alone");
    let owner = env.owner.insecure_clone();
    env.ctx.set_account(&owner_usdc, &packed_token(owner.pubkey(), 0).into());
    let ix = env.withdraw_claim_ix(owner.pubkey(), owner_usdc);
    env.send(&[ix], &[&owner]).await.unwrap();
    assert_invariants(&mut env).await;
    let m = env.market().await;
    assert_eq!(env.token_balance(env.vault).await, m.lp_capital + m.insurance);
}
