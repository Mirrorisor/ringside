//! Session keys: the owner hands a short-lived key a float of USDC and a set of caps. The key can open
//! positions for the owner inside those caps, and refresh, close and settle the owner's positions, until the
//! session expires or is revoked. It can never move money anywhere but the vault and the owner.

mod zk_common;
use zk_common::*;

use anchor_lang::{AccountDeserialize, InstructionData, ToAccountMetas};
use solana_program_test::BanksClientError;
use solana_sdk::{
    account::{Account, AccountSharedData},
    compute_budget::ComputeBudgetInstruction,
    instruction::Instruction,
    program_pack::Pack,
    pubkey::Pubkey,
    signature::{Keypair, Signer},
    system_program,
};

use ringside_zk_perps as zk;
use zk::testing::TEST_MARK_Q64;
use zk::{Status, ZkError, ZkProof, ZkSession};

const HAS_ONE: u32 = anchor_lang::error::ErrorCode::ConstraintHasOne as u32;
const NOT_INITIALIZED: u32 = anchor_lang::error::ErrorCode::AccountNotInitialized as u32;
const SEEDS: u32 = anchor_lang::error::ErrorCode::ConstraintSeeds as u32;
const TOKEN_OWNER: u32 = anchor_lang::error::ErrorCode::ConstraintTokenOwner as u32;

/// 1,000 USDC: the tier the fixtures were proved for (index 1).
const TIER_USDC: u64 = 1_000 * USDC;

fn session_key_of(owner: &Pubkey, key: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"zksess", owner.as_ref(), key.as_ref()], &zk::ID).0
}

fn float_key_of(session: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"zksessfloat", session.as_ref()], &zk::ID).0
}

fn token_of(mint: Pubkey, owner: Pubkey, amount: u64) -> Account {
    let t = spl_token::state::Account {
        mint,
        owner,
        amount,
        delegate: None.into(),
        state: spl_token::state::AccountState::Initialized,
        is_native: None.into(),
        delegated_amount: 0,
        close_authority: None.into(),
    };
    let mut data = vec![0u8; spl_token::state::Account::LEN];
    spl_token::state::Account::pack(t, &mut data).unwrap();
    Account { lamports: SOL, data, owner: spl_token::ID, executable: false, rent_epoch: 0 }
}

/// Writes `acct` at `key`, taking its lamports from the payer, so the bank's total lamports stay the same
/// (a slot warp checks them; `set_account` alone would create lamports).
async fn put(env: &mut Env, key: Pubkey, acct: Account) {
    let payer = env.ctx.payer.pubkey();
    let mut p = env.ctx.banks_client.get_account(payer).await.unwrap().unwrap();
    let old = env.ctx.banks_client.get_balance(key).await.unwrap();
    p.lamports = p.lamports + old - acct.lamports;
    env.ctx.set_account(&payer, &AccountSharedData::from(p));
    env.ctx.set_account(&key, &AccountSharedData::from(acct));
}

/// A fresh wallet with 10 SOL for rent and fees, sent by the payer.
async fn funded(env: &mut Env) -> Keypair {
    let k = Keypair::new();
    let payer = env.ctx.payer.pubkey();
    env.send(&[solana_sdk::system_instruction::transfer(&payer, &k.pubkey(), 10 * SOL)], &[]).await.unwrap();
    k
}

/// A token account of the market's mint owned by `owner`, holding `amount`.
async fn wallet(env: &mut Env, owner: Pubkey, amount: u64) -> Pubkey {
    let key = Pubkey::new_unique();
    put(env, key, token_of(mint_key(), owner, amount)).await;
    key
}

struct Terms {
    markets: Vec<Pubkey>,
    max_tier_index: u8,
    max_opens: u16,
    slots: u64,
    float: u64,
    manage_all: bool,
}

fn terms(env: &Env) -> Terms {
    Terms { markets: vec![env.market], max_tier_index: TIER, max_opens: 3, slots: 10_000, float: 2_500 * USDC, manage_all: false }
}

#[allow(clippy::too_many_arguments)]
fn create_ix(owner: Pubkey, owner_usdc: Pubkey, mint: Pubkey, key: Pubkey, t: &Terms, expiry_slot: u64) -> Instruction {
    let session = session_key_of(&owner, &key);
    Instruction {
        program_id: zk::ID,
        accounts: zk::accounts::CreateSession {
            owner,
            session,
            mint,
            float_account: float_key_of(&session),
            owner_usdc,
            token_program: spl_token::ID,
            system_program: system_program::ID,
        }
        .to_account_metas(None),
        data: zk::instruction::CreateSession {
            session_key: key,
            markets: t.markets.clone(),
            max_tier_index: t.max_tier_index,
            max_opens: t.max_opens,
            expiry_slot,
            float: t.float,
            manage_all: t.manage_all,
        }
        .data(),
    }
}

/// The owner creates a session for a new, funded key.
async fn create(env: &mut Env, t: &Terms) -> Result<Keypair, BanksClientError> {
    let key = funded(env).await;
    let expiry = env.slot().await + t.slots;
    let o = env.owner.insecure_clone();
    let ix = create_ix(o.pubkey(), env.owner_usdc, mint_key(), key.pubkey(), t, expiry);
    env.send(&[ix], &[&o]).await?;
    Ok(key)
}

/// The slot the session of `owner` and `key` was created in, as the session key would read it.
async fn created_slot(env: &mut Env, owner: &Pubkey, key: &Pubkey) -> u64 {
    // A revoked or missing session has no creation slot to name; 0 lets the account checks report it.
    let acc = env.ctx.banks_client.get_account(session_key_of(owner, key)).await.unwrap();
    acc.map(|a| ZkSession::try_deserialize(&mut a.data.as_slice()).unwrap().created_slot).unwrap_or(0)
}

#[allow(clippy::too_many_arguments)]
fn open_ix(env: &Env, key: Pubkey, owner: Pubkey, id: u64, f: &OpenFixture, tier_index: u8, created: u64) -> Instruction {
    let session = session_key_of(&owner, &key);
    let account = Pubkey::find_program_address(&[b"zkacct", env.market.as_ref(), owner.as_ref(), &id.to_le_bytes()], &zk::ID).0;
    Instruction {
        program_id: zk::ID,
        accounts: zk::accounts::RequestOpenSession {
            session_key: key,
            session,
            market: env.market,
            account,
            vault: env.vault,
            float_account: float_key_of(&session),
            token_program: spl_token::ID,
            system_program: system_program::ID,
        }
        .to_account_metas(None),
        data: zk::instruction::RequestOpenSession {
            account_id: id,
            commitment: f.commitment,
            tier_index,
            band_lo: f.band_lo,
            band_hi: f.band_hi,
            lo: f.lo,
            hi: f.hi,
            proof: f.proof,
            memo: [0u8; 64],
            session_created_slot: created,
        }
        .data(),
    }
}

async fn open(env: &mut Env, key: &Keypair, id: u64, tier_index: u8) -> Result<(), BanksClientError> {
    let f = open_fixture("open_long_ok");
    let created = created_slot(env, &env.owner.pubkey(), &key.pubkey()).await;
    let ix = open_ix(env, key.pubkey(), env.owner.pubkey(), id, &f, tier_index, created);
    env.send(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix], &[key]).await
}

fn position_accounts(env: &Env, key: Pubkey, session_owner: Pubkey, id: u64) -> Vec<solana_sdk::instruction::AccountMeta> {
    zk::accounts::SessionPosition {
        session_key: key,
        session: session_key_of(&session_owner, &key),
        market: env.market,
        account: env.account_key(id),
    }
    .to_account_metas(None)
}

async fn refresh(env: &mut Env, key: &Keypair) -> Result<(), BanksClientError> {
    let f = refresh_fixture();
    let created = created_slot(env, &env.owner.pubkey(), &key.pubkey()).await;
    let ix = Instruction {
        program_id: zk::ID,
        accounts: position_accounts(env, key.pubkey(), env.owner.pubkey(), 1),
        data: zk::instruction::RefreshSession { lo: f.lo, hi: f.hi, i_proof: f.i_now, proof: f.proof, session_created_slot: created }.data(),
    };
    env.send(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix], &[key]).await
}

async fn request_close(env: &mut Env, key: &Keypair, session_owner: Pubkey) -> Result<(), BanksClientError> {
    // A session that does not exist has no creation slot to name; any value reaches the account check.
    let acc = env.ctx.banks_client.get_account(session_key_of(&session_owner, &key.pubkey())).await.unwrap();
    let created = acc.map(|a| ZkSession::try_deserialize(&mut a.data.as_slice()).unwrap().created_slot).unwrap_or(0);
    let ix = Instruction {
        program_id: zk::ID,
        accounts: position_accounts(env, key.pubkey(), session_owner, 1),
        data: zk::instruction::RequestCloseSession { session_created_slot: created }.data(),
    };
    env.send(&[ix], &[key]).await
}

fn settle_ix(env: &Env, key: Pubkey, dest: Pubkey, p: u64, proof: ZkProof, created: u64) -> Instruction {
    let session = session_key_of(&env.owner.pubkey(), &key);
    Instruction {
        program_id: zk::ID,
        accounts: zk::accounts::SettleSession {
            session_key: key,
            session,
            market: env.market,
            account: env.account_key(1),
            vault: env.vault,
            dest,
            token_program: spl_token::ID,
        }
        .to_account_metas(None),
        data: zk::instruction::SettleSession { p, proof, session_created_slot: created }.data(),
    }
}

async fn settle(env: &mut Env, key: &Keypair, dest: Pubkey) -> Result<(), BanksClientError> {
    let (p, proof) = settle_fixture("settle_win");
    let created = created_slot(env, &env.owner.pubkey(), &key.pubkey()).await;
    let ix = settle_ix(env, key.pubkey(), dest, p, proof, created);
    env.send(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix], &[key]).await
}

fn revoke_ix(signer: Pubkey, owner: Pubkey, key: Pubkey, owner_usdc: Pubkey) -> Instruction {
    let session = session_key_of(&owner, &key);
    Instruction {
        program_id: zk::ID,
        accounts: zk::accounts::RevokeSession {
            signer,
            owner,
            session,
            float_account: float_key_of(&session),
            owner_usdc,
            token_program: spl_token::ID,
        }
        .to_account_metas(None),
        data: zk::instruction::RevokeSession {}.data(),
    }
}

async fn session(env: &mut Env, key: &Keypair) -> Option<ZkSession> {
    let acc = env.ctx.banks_client.get_account(session_key_of(&env.owner.pubkey(), &key.pubkey())).await.unwrap()?;
    Some(ZkSession::try_deserialize(&mut acc.data.as_slice()).unwrap())
}

async fn float(env: &mut Env, key: &Keypair) -> u64 {
    let f = float_key_of(&session_key_of(&env.owner.pubkey(), &key.pubkey()));
    env.token_balance(f).await
}

/// Market ready; a session with the default terms opens account 1 for the owner and a keeper fills it.
async fn session_open_filled(env: &mut Env) -> Keypair {
    env.ready().await;
    let t = terms(env);
    let key = create(env, &t).await.unwrap();
    open(env, &key, 1, TIER).await.unwrap();
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64).await;
    env.fill(1).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Open);
    env.warp(1).await;
    key
}

#[tokio::test]
async fn create_moves_the_float_and_keeps_the_terms() {
    let mut env = setup().await;
    env.ready().await;
    let before = env.token_balance(env.owner_usdc).await;
    let t = terms(&env);
    let now = env.slot().await;
    let key = create(&mut env, &t).await.unwrap();
    let s = session(&mut env, &key).await.expect("session exists");
    assert_eq!((s.owner, s.session_key, s.mint), (env.owner.pubkey(), key.pubkey(), mint_key()));
    assert_eq!((s.markets.clone(), s.max_tier_index, s.max_opens, s.opens), (vec![env.market], TIER, 3, 0));
    assert!(s.expiry_slot >= now + t.slots);
    assert_eq!(float(&mut env, &key).await, t.float);
    assert_eq!(env.token_balance(env.owner_usdc).await, before - t.float);
}

#[tokio::test]
async fn create_refuses_bad_terms() {
    let mut env = setup().await;
    env.ready().await;
    let o = env.owner.insecure_clone();
    let now = env.slot().await;
    let t = terms(&env);

    // The owner as their own session key.
    let ix = create_ix(o.pubkey(), env.owner_usdc, mint_key(), o.pubkey(), &t, now + 100);
    assert_eq!(custom_err(env.send(&[ix], &[&o]).await.unwrap_err()), code(ZkError::SessionBadKey));

    // Longer than about 7 days.
    let ix = create_ix(o.pubkey(), env.owner_usdc, mint_key(), Pubkey::new_unique(), &t, now + zk::SESSION_MAX_SLOTS + 10);
    assert_eq!(custom_err(env.send(&[ix], &[&o]).await.unwrap_err()), code(ZkError::SessionBadExpiry));

    // Five markets, or none.
    let five = Terms { markets: (0..5).map(|_| Pubkey::new_unique()).collect(), ..terms(&env) };
    let ix = create_ix(o.pubkey(), env.owner_usdc, mint_key(), Pubkey::new_unique(), &five, now + 100);
    assert_eq!(custom_err(env.send(&[ix], &[&o]).await.unwrap_err()), code(ZkError::SessionBadTerms));
    let none = Terms { markets: vec![], ..terms(&env) };
    let ix = create_ix(o.pubkey(), env.owner_usdc, mint_key(), Pubkey::new_unique(), &none, now + 100);
    assert_eq!(custom_err(env.send(&[ix], &[&o]).await.unwrap_err()), code(ZkError::SessionBadTerms));

    // Someone else's wallet as the float's source.
    let stranger = funded(&mut env).await;
    let theirs = wallet(&mut env, stranger.pubkey(), 5_000 * USDC).await;
    let ix = create_ix(o.pubkey(), theirs, mint_key(), Pubkey::new_unique(), &t, now + 100);
    assert_eq!(custom_err(env.send(&[ix], &[&o]).await.unwrap_err()), TOKEN_OWNER);
}

#[tokio::test]
async fn the_session_opens_for_the_owner_from_the_float() {
    let mut env = setup().await;
    env.ready().await;
    let t = terms(&env);
    let key = create(&mut env, &t).await.unwrap();
    let owner_before = env.token_balance(env.owner_usdc).await;
    let key_sol = env.ctx.banks_client.get_balance(key.pubkey()).await.unwrap();

    open(&mut env, &key, 1, TIER).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.owner, a.status), (env.owner.pubkey(), Status::PendingOpen));
    assert_eq!(float(&mut env, &key).await, 2_500 * USDC - TIER_USDC, "the tier came from the float");
    assert_eq!(env.token_balance(env.owner_usdc).await, owner_before, "not from the owner's wallet");
    assert!(env.ctx.banks_client.get_balance(key.pubkey()).await.unwrap() < key_sol, "the session key paid the rent");
    assert_eq!(session(&mut env, &key).await.unwrap().opens, 1);

    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64).await;
    env.fill(1).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Open);
}

#[tokio::test]
async fn opens_outside_the_terms_are_refused() {
    let mut env = setup().await;
    env.ready().await;

    // A market the session does not list.
    let elsewhere = Terms { markets: vec![Pubkey::new_unique()], ..terms(&env) };
    let key = create(&mut env, &elsewhere).await.unwrap();
    assert_eq!(custom_err(open(&mut env, &key, 1, TIER).await.unwrap_err()), code(ZkError::SessionMarketNotListed));

    // A tier above the cap.
    let small = Terms { max_tier_index: 0, ..terms(&env) };
    let key = create(&mut env, &small).await.unwrap();
    assert_eq!(custom_err(open(&mut env, &key, 1, TIER).await.unwrap_err()), code(ZkError::SessionTierTooHigh));

    // A float that cannot pay the tier.
    let thin = Terms { float: TIER_USDC - 1, ..terms(&env) };
    let key = create(&mut env, &thin).await.unwrap();
    assert_eq!(custom_err(open(&mut env, &key, 1, TIER).await.unwrap_err()), code(ZkError::SessionFloatTooLow));

    // Every open used.
    let one = Terms { max_opens: 1, ..terms(&env) };
    let key = create(&mut env, &one).await.unwrap();
    open(&mut env, &key, 1, TIER).await.unwrap();
    assert_eq!(custom_err(open(&mut env, &key, 2, TIER).await.unwrap_err()), code(ZkError::SessionOpensUsed));
    assert_eq!(float(&mut env, &key).await, 2_500 * USDC - TIER_USDC);
    assert!(env.ctx.banks_client.get_account(env.account_key(2)).await.unwrap().is_none());
}

#[tokio::test]
async fn an_expired_session_can_only_be_revoked() {
    let mut env = setup().await;
    let key = session_open_filled(&mut env).await;
    let expiry = session(&mut env, &key).await.unwrap().expiry_slot;
    env.at(expiry, TEST_MARK_Q64).await;

    assert_eq!(custom_err(open(&mut env, &key, 2, TIER).await.unwrap_err()), code(ZkError::SessionExpired));
    assert_eq!(custom_err(refresh(&mut env, &key).await.unwrap_err()), code(ZkError::SessionExpired));
    let o = env.owner.pubkey();
    assert_eq!(custom_err(request_close(&mut env, &key, o).await.unwrap_err()), code(ZkError::SessionExpired));
    let dest = env.owner_usdc;
    assert_eq!(custom_err(settle(&mut env, &key, dest).await.unwrap_err()), code(ZkError::SessionExpired));

    // The owner's own instructions still work on the position the session opened.
    let owner = env.owner.insecure_clone();
    env.request_close(1, &owner).await.unwrap();

    let before = env.token_balance(env.owner_usdc).await;
    let ix = revoke_ix(key.pubkey(), o, key.pubkey(), env.owner_usdc);
    env.send(&[ix], &[&key]).await.unwrap();
    assert_eq!(env.token_balance(env.owner_usdc).await, before + 2_500 * USDC - TIER_USDC);
}

#[tokio::test]
async fn revoke_returns_the_float_and_rent_to_the_owner() {
    let mut env = setup().await;
    env.ready().await;
    let t = terms(&env);
    let key = create(&mut env, &t).await.unwrap();
    open(&mut env, &key, 1, TIER).await.unwrap();
    let o = env.owner.insecure_clone();
    let session_addr = session_key_of(&o.pubkey(), &key.pubkey());
    let float_addr = float_key_of(&session_addr);

    // A stranger cannot revoke.
    let stranger = funded(&mut env).await;
    let ix = revoke_ix(stranger.pubkey(), o.pubkey(), key.pubkey(), env.owner_usdc);
    assert_eq!(custom_err(env.send(&[ix], &[&stranger]).await.unwrap_err()), code(ZkError::Unauthorized));
    // The session key cannot send the float to its own wallet, or the rent to itself.
    let theirs = wallet(&mut env, key.pubkey(), 0).await;
    let ix = revoke_ix(key.pubkey(), o.pubkey(), key.pubkey(), theirs);
    assert_eq!(custom_err(env.send(&[ix], &[&key]).await.unwrap_err()), TOKEN_OWNER);
    let mut ix = revoke_ix(key.pubkey(), o.pubkey(), key.pubkey(), env.owner_usdc);
    ix.accounts[1].pubkey = key.pubkey();
    assert!([HAS_ONE, SEEDS].contains(&custom_err(env.send(&[ix], &[&key]).await.unwrap_err())));

    let usdc = env.token_balance(env.owner_usdc).await;
    let sol = env.ctx.banks_client.get_balance(o.pubkey()).await.unwrap();
    let ix = revoke_ix(o.pubkey(), o.pubkey(), key.pubkey(), env.owner_usdc);
    env.send(&[ix], &[&o]).await.unwrap();
    assert_eq!(env.token_balance(env.owner_usdc).await, usdc + 2_500 * USDC - TIER_USDC, "rest of the float back");
    assert!(env.ctx.banks_client.get_balance(o.pubkey()).await.unwrap() > sol, "rent back to the owner");
    assert!(env.ctx.banks_client.get_account(session_addr).await.unwrap().is_none());
    assert!(env.ctx.banks_client.get_account(float_addr).await.unwrap().is_none());

    // The key can do nothing more; the position it opened is the owner's and goes on.
    env.warp(1).await;
    assert_eq!(custom_err(open(&mut env, &key, 2, TIER).await.unwrap_err()), NOT_INITIALIZED);
    assert_eq!(env.account(1).await.status, Status::PendingOpen);
}

#[tokio::test]
async fn refunds_go_to_the_owner_not_the_float() {
    let mut env = setup().await;
    env.ready().await;
    let t = terms(&env);
    let key = create(&mut env, &t).await.unwrap();
    open(&mut env, &key, 1, TIER).await.unwrap();
    let owner_before = env.token_balance(env.owner_usdc).await;
    let float_before = float(&mut env, &key).await;
    // The mark leaves the proven band before the fill, so the fill refunds the whole tier.
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64 / 2).await;
    env.fill(1).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Done);
    assert_eq!(env.token_balance(env.owner_usdc).await, owner_before + TIER_USDC);
    assert_eq!(float(&mut env, &key).await, float_before);
}

#[tokio::test]
async fn the_session_refreshes_the_owners_position() {
    let mut env = setup().await;
    let key = session_open_filled(&mut env).await;
    env.advance_clock(600).await;
    env.set_mark(TEST_MARK_Q64).await;
    refresh(&mut env, &key).await.unwrap();
    assert_eq!(env.account(1).await.seq, 2);
}

#[tokio::test]
async fn the_session_closes_and_settles_only_into_the_owners_wallet() {
    let mut env = setup().await;
    let key = session_open_filled(&mut env).await;
    let o = env.owner.pubkey();
    request_close(&mut env, &key, o).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::PendingClose);
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64 * 11_000 / 10_000).await;
    env.fill_close(1).await.unwrap();

    // Any wallet but the owner's associated token account is refused: the session key's own, a stranger's.
    let mine = wallet(&mut env, key.pubkey(), 0).await;
    assert_eq!(custom_err(settle(&mut env, &key, mine).await.unwrap_err()), code(ZkError::SessionWrongDest));
    let stranger = Pubkey::new_unique();
    let theirs = wallet(&mut env, stranger, 0).await;
    assert_eq!(custom_err(settle(&mut env, &key, theirs).await.unwrap_err()), code(ZkError::SessionWrongDest));
    // OC-20: another token account of the owner's is refused too; only the owner's associated token account is paid.
    let other = wallet(&mut env, o, 0).await;
    assert_eq!(custom_err(settle(&mut env, &key, other).await.unwrap_err()), code(ZkError::SessionWrongDest));

    let before = env.token_balance(env.owner_usdc).await;
    let dest = env.owner_usdc;
    settle(&mut env, &key, dest).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Done);
    assert!(env.token_balance(env.owner_usdc).await > before, "the payout reached the owner");
    assert_eq!(env.token_balance(mine).await, 0);
}

#[tokio::test]
async fn the_session_key_cannot_use_owner_only_instructions() {
    let mut env = setup().await;
    let key = session_open_filled(&mut env).await;
    let k = key.pubkey();

    // The plain owner instructions take the owner as signer; the session key is refused by them all.
    let ix = env.request_close_ix(1, k);
    assert!([HAS_ONE, SEEDS].contains(&custom_err(env.send(&[ix], &[&key]).await.unwrap_err())));
    let f = refresh_fixture();
    let ix = env.refresh_ix(1, k, f.lo, f.hi, f.i_now, f.proof);
    assert!([HAS_ONE, SEEDS].contains(&custom_err(env.send(&[ix], &[&key]).await.unwrap_err())));
    let ix = env.close_account_ix(1, k);
    assert!([HAS_ONE, SEEDS].contains(&custom_err(env.send(&[ix], &[&key]).await.unwrap_err())));
    let account = env.account_key(1);
    let entry = Pubkey::find_program_address(&[b"zkrefresher", account.as_ref()], &zk::ID).0;
    let ix = Instruction {
        program_id: zk::ID,
        accounts: zk::accounts::SetRefresher { owner: k, account, refresher_entry: entry, system_program: system_program::ID }
            .to_account_metas(None),
        data: zk::instruction::SetRefresher { refresher: k }.data(),
    };
    assert!([HAS_ONE, SEEDS].contains(&custom_err(env.send(&[ix], &[&key]).await.unwrap_err())));
    // LP capital is the authority's only.
    let mut ix = env.withdraw_ix(1);
    ix.accounts[0].pubkey = k;
    assert!(env.send(&[ix], &[&key]).await.is_err());
    // The owner's keyring is out of reach: its address is derived from the signer.
    let keyring = Pubkey::find_program_address(&[b"zkkeyring", env.owner.pubkey().as_ref()], &zk::ID).0;
    let ix = Instruction {
        program_id: zk::ID,
        accounts: zk::accounts::KeyringOwner { owner: k, keyring }.to_account_metas(None),
        data: zk::instruction::PutKeyringEnvelope { envelope: [0u8; 105] }.data(),
    };
    assert!(env.send(&[ix], &[&key]).await.is_err());
    assert_eq!(env.account(1).await.status, Status::Open);
}

#[tokio::test]
async fn a_session_cannot_touch_another_owners_positions() {
    let mut env = setup().await;
    env.open_for_refresh().await;
    // Another owner, with their own session.
    let other = funded(&mut env).await;
    let other_usdc = wallet(&mut env, other.pubkey(), 5_000 * USDC).await;
    let key = funded(&mut env).await;
    let expiry = env.slot().await + 1_000;
    let ix = create_ix(other.pubkey(), other_usdc, mint_key(), key.pubkey(), &terms(&env), expiry);
    env.send(&[ix], &[&other]).await.unwrap();

    // Their session against the first owner's position.
    let err = request_close(&mut env, &key, other.pubkey()).await.unwrap_err();
    assert_eq!(custom_err(err), code(ZkError::SessionWrongOwner));
    // Pointing at a session of the first owner that does not exist.
    let o = env.owner.pubkey();
    assert_eq!(custom_err(request_close(&mut env, &key, o).await.unwrap_err()), NOT_INITIALIZED);
    assert_eq!(env.account(1).await.status, Status::Open);
}

#[tokio::test]
async fn a_session_of_another_mint_cannot_open() {
    let mut env = setup().await;
    env.ready().await;
    let other_mint = Pubkey::new_unique();
    put(&mut env, other_mint, packed_mint()).await;
    let o = env.owner.insecure_clone();
    let theirs = Pubkey::new_unique();
    put(&mut env, theirs, token_of(other_mint, o.pubkey(), 5_000 * USDC)).await;
    let key = funded(&mut env).await;
    let expiry = env.slot().await + 1_000;
    let ix = create_ix(o.pubkey(), theirs, other_mint, key.pubkey(), &terms(&env), expiry);
    env.send(&[ix], &[&o]).await.unwrap();
    assert_eq!(custom_err(open(&mut env, &key, 1, TIER).await.unwrap_err()), code(ZkError::SessionWrongMint));
}

// ---- attack: a leaked session key ----

#[tokio::test]
async fn a_leaked_key_loses_at_most_the_float_through_open_and_forfeit() {
    let mut env = setup().await;
    env.ready().await;
    let t = Terms { float: 1_500 * USDC, max_opens: 5, ..terms(&env) };
    let key = create(&mut env, &t).await.unwrap();
    let owner_before = env.token_balance(env.owner_usdc).await;
    let loot = wallet(&mut env, key.pubkey(), 0).await;

    // The thief opens, lets the position run out of range and forfeits it as the keeper.
    open(&mut env, &key, 1, TIER).await.unwrap();
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64).await;
    env.fill(1).await.unwrap();
    let lo = env.account(1).await.lo;
    env.set_mark(lo - 1).await;
    env.mark_oor(1).await.unwrap();
    let since = env.account(1).await.out_of_range_since;
    env.observe_until(since + 300, lo - 1).await;
    let ix = env.forfeit_ix(1, loot);
    env.send(&[ix], &[]).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Forfeited);
    let reward = env.token_balance(loot).await;
    assert!(reward <= env.market().await.keeper_reward, "the thief gets the keeper reward at most");

    // The float now cannot pay another tier, whatever the opens cap says.
    env.warp(1).await;
    assert_eq!(custom_err(open(&mut env, &key, 2, TIER).await.unwrap_err()), code(ZkError::SessionFloatTooLow));
    assert_eq!(float(&mut env, &key).await, 500 * USDC);

    // The owner revokes and gets the rest back; the owner's own wallet was never touched by the key.
    let o = env.owner.insecure_clone();
    let ix = revoke_ix(o.pubkey(), o.pubkey(), key.pubkey(), env.owner_usdc);
    env.send(&[ix], &[&o]).await.unwrap();
    assert_eq!(env.token_balance(env.owner_usdc).await, owner_before + 500 * USDC);
    assert_eq!(env.account(1).await.owner, o.pubkey(), "the forfeited position is still the owner's to claim");
}

// ---- ZKP-03 / OC-18: session terms apply to close, refresh and settle, not only to opens ----

/// A session listing only `markets`, opened with the given tier cap and `manage_all`, plus the owner's own
/// position 1 (opened directly, filled, open).
async fn scoped_session(env: &mut Env, markets: Vec<Pubkey>, max_tier_index: u8, manage_all: bool) -> Keypair {
    env.open_for_refresh().await;
    let t = Terms { markets, max_tier_index, manage_all, float: USDC, ..terms(env) };
    create(env, &t).await.unwrap()
}

#[tokio::test]
async fn zkp03_session_for_another_market_cannot_close_or_refresh_the_owners_position() {
    let mut env = setup().await;
    let key = scoped_session(&mut env, vec![Pubkey::new_unique()], 0, true).await;
    let o = env.owner.pubkey();
    // Even with manage_all, the position's market must be one of the session's.
    assert_eq!(custom_err(request_close(&mut env, &key, o).await.unwrap_err()), code(ZkError::SessionMarketNotListed));
    env.advance_clock(600).await;
    env.set_mark(TEST_MARK_Q64).await;
    assert_eq!(custom_err(refresh(&mut env, &key).await.unwrap_err()), code(ZkError::SessionMarketNotListed));
    assert_eq!(env.account(1).await.status, Status::Open);
}

#[tokio::test]
async fn zkp03_session_below_the_positions_tier_cannot_close_it() {
    let mut env = setup().await;
    // The position is tier 1; the session may only open tier 0 and (manage_all) lists the right market.
    let m = env.market;
    let key = scoped_session(&mut env, vec![m], 0, true).await;
    let o = env.owner.pubkey();
    assert_eq!(custom_err(request_close(&mut env, &key, o).await.unwrap_err()), code(ZkError::SessionTierTooHigh));
    assert_eq!(env.account(1).await.status, Status::Open);
}

#[tokio::test]
async fn zkp03_session_cannot_touch_a_position_it_did_not_open_unless_the_owner_allows_it() {
    let mut env = setup().await;
    // Right market and tier, but the owner opened position 1 directly and did not set manage_all.
    let m = env.market;
    let key = scoped_session(&mut env, vec![m], TIER, false).await;
    let o = env.owner.pubkey();
    assert_eq!(custom_err(request_close(&mut env, &key, o).await.unwrap_err()), code(ZkError::SessionNotOpener));
    env.advance_clock(600).await;
    env.set_mark(TEST_MARK_Q64).await;
    assert_eq!(custom_err(refresh(&mut env, &key).await.unwrap_err()), code(ZkError::SessionNotOpener));
    assert_eq!(env.account(1).await.status, Status::Open);
    assert_eq!(env.account(1).await.opened_by_session, Pubkey::default());
}

#[tokio::test]
async fn zkp03_manage_all_lets_the_session_close_a_position_inside_its_terms() {
    let mut env = setup().await;
    let m = env.market;
    let key = scoped_session(&mut env, vec![m], TIER, true).await;
    let o = env.owner.pubkey();
    request_close(&mut env, &key, o).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::PendingClose);
}

#[tokio::test]
async fn zkp03_a_session_manages_what_it_opened_and_another_session_does_not() {
    let mut env = setup().await;
    let key = session_open_filled(&mut env).await;
    let session = session_key_of(&env.owner.pubkey(), &key.pubkey());
    assert_eq!(env.account(1).await.opened_by_session, session);
    // A second session with the same terms (no manage_all) did not open position 1.
    let t = terms(&env);
    let other = create(&mut env, &t).await.unwrap();
    let o = env.owner.pubkey();
    assert_eq!(custom_err(request_close(&mut env, &other, o).await.unwrap_err()), code(ZkError::SessionNotOpener));
    request_close(&mut env, &key, o).await.unwrap();
}

// ---- OC-19: a request signed for a revoked session cannot land on a re-created one ----

#[tokio::test]
async fn oc19_a_request_signed_before_revoke_and_recreate_is_refused() {
    let mut env = setup().await;
    let key = session_open_filled(&mut env).await;
    let o = env.owner.insecure_clone();
    let old_slot = created_slot(&mut env, &o.pubkey(), &key.pubkey()).await;
    // The close request is signed now (as a durable-nonce transaction would be) and held back.
    let stale = Instruction {
        program_id: zk::ID,
        accounts: position_accounts(&env, key.pubkey(), o.pubkey(), 1),
        data: zk::instruction::RequestCloseSession { session_created_slot: old_slot }.data(),
    };
    // The owner revokes, later grants the same key again with manage_all-free terms; the position is the new session's
    // to manage only if it opened it, so make the new session manage_all to isolate the staleness check.
    let ix = revoke_ix(o.pubkey(), o.pubkey(), key.pubkey(), env.owner_usdc);
    env.send(&[ix], &[&o]).await.unwrap();
    env.warp(5).await;
    let t = Terms { manage_all: true, ..terms(&env) };
    let expiry = env.slot().await + t.slots;
    let ix = create_ix(o.pubkey(), env.owner_usdc, mint_key(), key.pubkey(), &t, expiry);
    env.send(&[ix], &[&o]).await.unwrap();
    assert_ne!(created_slot(&mut env, &o.pubkey(), &key.pubkey()).await, old_slot);
    assert_eq!(custom_err(env.send(&[stale], &[&key]).await.unwrap_err()), code(ZkError::SessionStale));
    assert_eq!(env.account(1).await.status, Status::Open);
    // The same request naming the new creation slot works.
    request_close(&mut env, &key, o.pubkey()).await.unwrap();
}
