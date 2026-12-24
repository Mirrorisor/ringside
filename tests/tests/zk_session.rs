//! Session keys: the owner hands a short-lived key a float of USDC and a set of caps. The key can open
//! positions for the owner inside those caps, and refresh, close and settle the owner's positions, until the
//! session expires or is revoked. It can never move money anywhere but the vault and the owner.

mod zk_common;
use zk_common::*;

use anchor_lang::{AccountDeserialize, AccountSerialize, InstructionData, Space, ToAccountMetas};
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
use zk::{Status, ZkAccount, ZkError, ZkProof, ZkSession};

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
    max_per_open: u64,
    slots: u64,
    float: u64,
    manage_all: bool,
}

fn terms(env: &Env) -> Terms {
    terms_for(env.market)
}

fn terms_for(market: Pubkey) -> Terms {
    Terms { markets: vec![market], max_tier_index: TIER, max_opens: 3, max_per_open: 100_000 * USDC, slots: 10_000, float: 2_500 * USDC, manage_all: false }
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
            max_per_open: t.max_per_open,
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

/// The session that opened account `id` (its PDA and creation slot), if a session did.
async fn opener(env: &mut Env, id: u64) -> Option<(Pubkey, u64)> {
    env.account(id).await.opener()
}

async fn account_len(env: &mut Env, id: u64) -> usize {
    env.ctx.banks_client.get_account(env.account_key(id)).await.unwrap().unwrap().data.len()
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
            ext: env.ext_key(),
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
    let account_created_slot = env.life(1).await;
    let ix = Instruction {
        program_id: zk::ID,
        accounts: position_accounts(env, key.pubkey(), session_owner, 1),
        data: zk::instruction::RequestCloseSession { session_created_slot: created, account_created_slot }.data(),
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

fn revoke_ix_at(signer: Pubkey, owner: Pubkey, key: Pubkey, owner_usdc: Pubkey, created: u64) -> Instruction {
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
        data: zk::instruction::RevokeSession { session_created_slot: created }.data(),
    }
}

/// A revoke naming the session's current creation slot; `to` is where the float goes (the owner's wallet by default).
async fn revoke_now(env: &mut Env, signer: Pubkey, owner: Pubkey, key: Pubkey, to: Option<Pubkey>) -> Instruction {
    let created = created_slot(env, &owner, &key).await;
    revoke_ix_at(signer, owner, key, to.unwrap_or(env.owner_usdc), created)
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
    assert_eq!((s.listed().to_vec(), s.max_tier_index, s.max_opens, s.opens), (vec![env.market], TIER, 3, 0));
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
    let ix = revoke_now(&mut env, key.pubkey(), o, key.pubkey(), None).await;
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
    env.warp(1).await;
    let o = env.owner.insecure_clone();
    let session_addr = session_key_of(&o.pubkey(), &key.pubkey());
    let float_addr = float_key_of(&session_addr);

    // A stranger cannot revoke.
    let stranger = funded(&mut env).await;
    let ix = revoke_now(&mut env, stranger.pubkey(), o.pubkey(), key.pubkey(), None).await;
    assert_eq!(custom_err(env.send(&[ix], &[&stranger]).await.unwrap_err()), code(ZkError::Unauthorized));
    // The session key cannot send the float to its own wallet, or the rent to itself.
    let theirs = wallet(&mut env, key.pubkey(), 0).await;
    let ix = revoke_now(&mut env, key.pubkey(), o.pubkey(), key.pubkey(), Some(theirs)).await;
    assert_eq!(custom_err(env.send(&[ix], &[&key]).await.unwrap_err()), TOKEN_OWNER);
    let mut ix = revoke_now(&mut env, key.pubkey(), o.pubkey(), key.pubkey(), None).await;
    ix.accounts[1].pubkey = key.pubkey();
    assert!([HAS_ONE, SEEDS].contains(&custom_err(env.send(&[ix], &[&key]).await.unwrap_err())));

    let usdc = env.token_balance(env.owner_usdc).await;
    let sol = env.ctx.banks_client.get_balance(o.pubkey()).await.unwrap();
    let ix = revoke_now(&mut env, o.pubkey(), o.pubkey(), key.pubkey(), None).await;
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
    let life = env.life(1).await;
    let ix = env.request_close_ix(1, k, life);
    assert!([HAS_ONE, SEEDS].contains(&custom_err(env.send(&[ix], &[&key]).await.unwrap_err())));
    let f = refresh_fixture();
    let ix = env.refresh_ix(1, k, f.lo, f.hi, f.i_now, f.proof);
    assert!([HAS_ONE, SEEDS].contains(&custom_err(env.send(&[ix], &[&key]).await.unwrap_err())));
    let life = env.life(1).await;
    let ix = env.close_account_ix(1, k, life);
    assert!([HAS_ONE, SEEDS].contains(&custom_err(env.send(&[ix], &[&key]).await.unwrap_err())));
    let account = env.account_key(1);
    let entry = Pubkey::find_program_address(&[b"zkrefresher", account.as_ref()], &zk::ID).0;
    let account_created_slot = env.life(1).await;
    let ix = Instruction {
        program_id: zk::ID,
        accounts: zk::accounts::SetRefresher { owner: k, account, refresher_entry: entry, system_program: system_program::ID }
            .to_account_metas(None),
        data: zk::instruction::SetRefresher { refresher: k, account_created_slot }.data(),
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
        data: zk::instruction::PutKeyringEnvelope { expected_version: 0, envelope: [0u8; 105] }.data(),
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

// ---- the session's mint ----

/// Rewrites the mint the stored session of `key` names.
async fn set_session_mint(env: &mut Env, key: &Keypair, mint: Pubkey) {
    let at = session_key_of(&env.owner.pubkey(), &key.pubkey());
    let mut acc = env.ctx.banks_client.get_account(at).await.unwrap().unwrap();
    acc.data[75..107].copy_from_slice(mint.as_ref());
    env.ctx.set_account(&at, &acc.into());
}

#[tokio::test]
async fn a_session_acts_only_on_markets_of_its_mint() {
    let mut env = setup().await;
    let key = session_open_filled(&mut env).await;
    let o = env.owner.pubkey();
    set_session_mint(&mut env, &key, Pubkey::new_unique()).await;
    env.advance_clock(600).await;
    env.set_mark(TEST_MARK_Q64).await;
    assert_eq!(custom_err(refresh(&mut env, &key).await.unwrap_err()), code(ZkError::SessionWrongMint));
    assert_eq!(custom_err(request_close(&mut env, &key, o).await.unwrap_err()), code(ZkError::SessionWrongMint));
    assert_eq!((env.account(1).await.status, env.account(1).await.seq), (Status::Open, 1));

    let mut env = setup().await;
    let key = closed_by_session(&mut env).await;
    let dest = env.owner_usdc;
    set_session_mint(&mut env, &key, Pubkey::new_unique()).await;
    assert_eq!(custom_err(settle(&mut env, &key, dest).await.unwrap_err()), code(ZkError::SessionWrongMint));
    assert_eq!(env.account(1).await.status, Status::Closed);
}

#[tokio::test]
async fn a_reused_account_address_carries_its_own_opener() {
    let mut env = setup().await;
    let key = session_open_filled(&mut env).await;
    let o = env.owner.insecure_clone();
    let session = session_key_of(&o.pubkey(), &key.pubkey());
    let created = created_slot(&mut env, &o.pubkey(), &key.pubkey()).await;
    let first = env.account(1).await;
    assert_eq!(first.opener(), Some((session, created)));
    assert_eq!(first.created_slot, first.request_slot, "the account's own creation slot");
    env.request_close(1, &o).await.unwrap();
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64 * 11_000 / 10_000).await;
    env.fill_close(1).await.unwrap();
    let dest = env.owner_usdc;
    settle(&mut env, &key, dest).await.unwrap();
    // The owner closes it and opens the same account number again: no opener, and another creation slot.
    env.set_mark(TEST_MARK_Q64).await;
    let life = env.life(1).await;
    let close = env.close_account_ix(1, o.pubkey(), life);
    let f = open_fixture("open_long_ok");
    let request = env.request_ix(1, &f, TIER);
    env.send(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), close, request], &[&o]).await.unwrap();
    let next = env.account(1).await;
    assert_eq!(next.opener(), None);
    assert_eq!((next.opener_session, next.opener_created_slot), (Pubkey::default(), 0));
    assert!(next.created_slot > first.created_slot);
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
    // ZKP-05: the fill's in-range mark must sit in an earlier slot than the clock's start, or the ring shows the position in range.
    env.warp(1).await;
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
    let ix = revoke_now(&mut env, o.pubkey(), o.pubkey(), key.pubkey(), None).await;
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
    assert_eq!(opener(&mut env, 1).await, None);
}

#[tokio::test]
async fn zkp03_manage_all_never_lets_the_session_request_a_close_on_a_position_it_did_not_open() {
    let mut env = setup().await;
    let m = env.market;
    let key = scoped_session(&mut env, vec![m], TIER, true).await;
    let o = env.owner.pubkey();
    // A close request needs no proof, so the key alone could make it: refused even with manage_all.
    assert_eq!(custom_err(request_close(&mut env, &key, o).await.unwrap_err()), code(ZkError::SessionNotOpener));
    assert_eq!(env.account(1).await.status, Status::Open);
    // A refresh needs a proof of the opening, which only someone given it can make; manage_all still allows that.
    env.advance_clock(600).await;
    env.set_mark(TEST_MARK_Q64).await;
    refresh(&mut env, &key).await.unwrap();
    assert_eq!(env.account(1).await.seq, 2);
}

#[tokio::test]
async fn zkp03_a_session_manages_what_it_opened_and_another_session_does_not() {
    let mut env = setup().await;
    let key = session_open_filled(&mut env).await;
    let session = session_key_of(&env.owner.pubkey(), &key.pubkey());
    let opk = env.owner.pubkey();
    let created = created_slot(&mut env, &opk, &key.pubkey()).await;
    assert_eq!(opener(&mut env, 1).await, Some((session, created)));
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
    // A refresh is signed now (as a durable-nonce transaction would be) and held back.
    let f = refresh_fixture();
    let stale = Instruction {
        program_id: zk::ID,
        accounts: position_accounts(&env, key.pubkey(), o.pubkey(), 1),
        data: zk::instruction::RefreshSession { lo: f.lo, hi: f.hi, i_proof: f.i_now, proof: f.proof, session_created_slot: old_slot }.data(),
    };
    // The owner revokes and grants the same key again. The new grant did not open the position, so it gets
    // manage_all, to isolate the staleness check.
    let ix = revoke_now(&mut env, o.pubkey(), o.pubkey(), key.pubkey(), None).await;
    env.send(&[ix], &[&o]).await.unwrap();
    env.warp(5).await;
    let t = Terms { manage_all: true, ..terms(&env) };
    let expiry = env.slot().await + t.slots;
    let ix = create_ix(o.pubkey(), env.owner_usdc, mint_key(), key.pubkey(), &t, expiry);
    env.send(&[ix], &[&o]).await.unwrap();
    assert_ne!(created_slot(&mut env, &o.pubkey(), &key.pubkey()).await, old_slot);
    env.advance_clock(600).await;
    env.set_mark(TEST_MARK_Q64).await;
    let budget = ComputeBudgetInstruction::set_compute_unit_limit(400_000);
    assert_eq!(custom_err(env.send(&[budget, stale], &[&key]).await.unwrap_err()), code(ZkError::SessionStale));
    assert_eq!(env.account(1).await.seq, 1);
    // The same request naming the new creation slot works.
    refresh(&mut env, &key).await.unwrap();
    assert_eq!(env.account(1).await.seq, 2);
}

// ---- fix round 1 ----

#[tokio::test]
async fn c1_owner_opened_accounts_have_no_opener_through_the_whole_lifecycle() {
    let mut env = setup().await;
    env.closed_at(TEST_MARK_Q64 * 11_000 / 10_000).await;
    // An account the owner opened has no opener, and is the same size as any other.
    assert_eq!(account_len(&mut env, 1).await, 8 + ZkAccount::INIT_SPACE);
    assert_eq!(opener(&mut env, 1).await, None);
    let o = env.owner.insecure_clone();
    let (p, proof) = settle_fixture("settle_win");
    let dest = env.owner_usdc;
    env.send(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), env.settle_ix(1, o.pubkey(), dest, p, proof)], &[&o]).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Done);
    let life = env.life(1).await;
    let ix = env.close_account_ix(1, o.pubkey(), life);
    env.send(&[ix], &[&o]).await.unwrap();
    assert!(env.ctx.banks_client.get_account(env.account_key(1)).await.unwrap().is_none());
}

#[tokio::test]
async fn c1_a_session_opened_account_keeps_its_opener_through_the_whole_lifecycle() {
    let mut env = setup().await;
    let opk = env.owner.pubkey();
    let key = session_open_filled(&mut env).await;
    let session = session_key_of(&env.owner.pubkey(), &key.pubkey());
    let created = created_slot(&mut env, &opk, &key.pubkey()).await;
    let want = Some((session, created));
    assert_eq!(account_len(&mut env, 1).await, 8 + ZkAccount::INIT_SPACE);
    assert_eq!(opener(&mut env, 1).await, want, "after open and fill");
    let o = env.owner.pubkey();
    request_close(&mut env, &key, o).await.unwrap();
    assert_eq!(opener(&mut env, 1).await, want, "after request_close");
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64 * 11_000 / 10_000).await;
    env.fill_close(1).await.unwrap();
    assert_eq!(opener(&mut env, 1).await, want, "after fill_close");
    let dest = env.owner_usdc;
    settle(&mut env, &key, dest).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Done);
    assert_eq!(opener(&mut env, 1).await, want, "after settle");
    assert_eq!(account_len(&mut env, 1).await, 8 + ZkAccount::INIT_SPACE);
    // The owner closes it and the rent comes back.
    let ow = env.owner.insecure_clone();
    let life = env.life(1).await;
    let ix = env.close_account_ix(1, ow.pubkey(), life);
    env.send(&[ix], &[&ow]).await.unwrap();
    assert!(env.ctx.banks_client.get_account(env.account_key(1)).await.unwrap().is_none());
}

#[tokio::test]
async fn c1_the_opener_survives_a_refresh() {
    let mut env = setup().await;
    let key = session_open_filled(&mut env).await;
    let before = opener(&mut env, 1).await;
    assert!(before.is_some());
    env.advance_clock(600).await;
    env.set_mark(TEST_MARK_Q64).await;
    refresh(&mut env, &key).await.unwrap();
    assert_eq!(env.account(1).await.seq, 2);
    assert_eq!(opener(&mut env, 1).await, before);
}

#[tokio::test]
async fn m1_a_session_cannot_be_revoked_in_the_slot_it_was_created_in() {
    let mut env = setup().await;
    let m = env.market;
    env.ready().await;
    let t = terms_for(m);
    let key = create(&mut env, &t).await.unwrap();
    let o = env.owner.insecure_clone();
    let ix = revoke_now(&mut env, o.pubkey(), o.pubkey(), key.pubkey(), None).await;
    assert_eq!(custom_err(env.send(&[ix.clone()], &[&o]).await.unwrap_err()), code(ZkError::SessionTooNew));
    env.warp(1).await;
    env.send(&[ix], &[&o]).await.unwrap();
}

#[tokio::test]
async fn m2_a_stale_revoke_cannot_hit_a_recreated_session() {
    let mut env = setup().await;
    let m = env.market;
    env.ready().await;
    let t = terms_for(m);
    let key = create(&mut env, &t).await.unwrap();
    let o = env.owner.insecure_clone();
    env.warp(2).await;
    let old = created_slot(&mut env, &o.pubkey(), &key.pubkey()).await;
    let stale = revoke_ix_at(o.pubkey(), o.pubkey(), key.pubkey(), env.owner_usdc, old);
    let ix = revoke_ix_at(o.pubkey(), o.pubkey(), key.pubkey(), env.owner_usdc, old);
    env.send(&[ix], &[&o]).await.unwrap();
    env.warp(2).await;
    let expiry = env.slot().await + t.slots;
    let ix = create_ix(o.pubkey(), env.owner_usdc, mint_key(), key.pubkey(), &t, expiry);
    env.send(&[ix], &[&o]).await.unwrap();
    env.warp(2).await;
    assert_eq!(custom_err(env.send(&[stale], &[&o]).await.unwrap_err()), code(ZkError::SessionStale));
    assert!(session(&mut env, &key).await.is_some(), "the new session is untouched");
}

#[tokio::test]
async fn m3_a_stale_created_slot_is_refused_on_open() {
    let mut env = setup().await;
    let m = env.market;
    let opk = env.owner.pubkey();
    env.ready().await;
    let t = terms_for(m);
    let key = create(&mut env, &t).await.unwrap();
    let created = created_slot(&mut env, &opk, &key.pubkey()).await;
    let f = open_fixture("open_long_ok");
    let ix = open_ix(&env, key.pubkey(), env.owner.pubkey(), 1, &f, TIER, created + 1);
    let r = env.send(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix], &[&key]).await;
    assert_eq!(custom_err(r.unwrap_err()), code(ZkError::SessionStale));
}

/// A position 1 the SESSION opened and settled-ready (closed and filled), then the session's terms are
/// replaced by a second session `other` for the same owner, to test settle scoping.
async fn closed_by_session(env: &mut Env) -> Keypair {
    let key = session_open_filled(env).await;
    let o = env.owner.pubkey();
    request_close(env, &key, o).await.unwrap();
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64 * 11_000 / 10_000).await;
    env.fill_close(1).await.unwrap();
    key
}

#[tokio::test]
async fn m3_settle_session_is_scoped_by_market_tier_and_opener() {
    // Another market, manage_all: refused by market.
    let mut env = setup().await;
    let m = env.market;
    env.closed_at(TEST_MARK_Q64 * 11_000 / 10_000).await;
    let dest = env.owner_usdc;
    let key = create(&mut env, &Terms { markets: vec![Pubkey::new_unique()], max_tier_index: 0, manage_all: true, float: USDC, ..terms_for(m) }).await.unwrap();
    assert_eq!(custom_err(settle(&mut env, &key, dest).await.unwrap_err()), code(ZkError::SessionMarketNotListed));
    // Right market, tier cap below the position's, manage_all: refused by tier.
    let key = create(&mut env, &Terms { markets: vec![m], max_tier_index: 0, manage_all: true, float: USDC, ..terms_for(m) }).await.unwrap();
    assert_eq!(custom_err(settle(&mut env, &key, dest).await.unwrap_err()), code(ZkError::SessionTierTooHigh));
    // Right market and tier but the owner opened it and manage_all is off: refused by opener.
    let key = create(&mut env, &terms_for(m)).await.unwrap();
    assert_eq!(custom_err(settle(&mut env, &key, dest).await.unwrap_err()), code(ZkError::SessionNotOpener));
    assert_eq!(env.account(1).await.status, Status::Closed);
    // With manage_all it settles.
    let key = create(&mut env, &Terms { manage_all: true, ..terms_for(m) }).await.unwrap();
    settle(&mut env, &key, dest).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Done);
}

#[tokio::test]
async fn m3_another_session_cannot_settle_what_a_session_opened() {
    let mut env = setup().await;
    let m = env.market;
    let first = closed_by_session(&mut env).await;
    let dest = env.owner_usdc;
    let other = create(&mut env, &terms_for(m)).await.unwrap();
    assert_eq!(custom_err(settle(&mut env, &other, dest).await.unwrap_err()), code(ZkError::SessionNotOpener));
    settle(&mut env, &first, dest).await.unwrap();
}

#[tokio::test]
async fn m5_a_regranted_session_cannot_manage_positions_an_earlier_grant_opened() {
    let mut env = setup().await;
    let m = env.market;
    let key = session_open_filled(&mut env).await;
    let o = env.owner.insecure_clone();
    env.warp(2).await;
    let ix = revoke_now(&mut env, o.pubkey(), o.pubkey(), key.pubkey(), None).await;
    env.send(&[ix], &[&o]).await.unwrap();
    env.warp(2).await;
    let t = terms_for(m);
    let expiry = env.slot().await + t.slots;
    let ix = create_ix(o.pubkey(), env.owner_usdc, mint_key(), key.pubkey(), &t, expiry);
    env.send(&[ix], &[&o]).await.unwrap();
    // Same key, same PDA, new grant: position 1 belongs to the old grant.
    assert_eq!(custom_err(request_close(&mut env, &key, o.pubkey()).await.unwrap_err()), code(ZkError::SessionNotOpener));
    assert_eq!(env.account(1).await.status, Status::Open);
}

#[tokio::test]
async fn m3_poc_a_foreign_session_closes_the_owners_position_and_the_sweep_never_happens() {
    let mut env = setup().await;
    let m = env.market;
    env.open_for_refresh().await;
    let o = env.owner.pubkey();
    let key = create(&mut env, &Terms { markets: vec![Pubkey::new_unique()], max_tier_index: 0, float: USDC, ..terms_for(m) }).await.unwrap();
    // The close is refused at the request, so the owner keeps the position and it can still be refreshed.
    assert_eq!(custom_err(request_close(&mut env, &key, o).await.unwrap_err()), code(ZkError::SessionMarketNotListed));
    assert_eq!(env.account(1).await.status, Status::Open);
    let ow = env.owner.insecure_clone();
    let f = refresh_fixture();
    env.advance_clock(600).await;
    env.set_mark(TEST_MARK_Q64).await;
    env.refresh(1, &ow, &f).await.unwrap();
    // Nothing for a keeper to fill or sweep.
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64).await;
    assert!(env.fill_close(1).await.is_err());
    env.advance_clock(test_settle_window() + 1).await;
    assert!(env.sweep(1).await.is_err());
    assert_eq!(env.account(1).await.status, Status::Open);
}

fn test_settle_window() -> i64 {
    zk::testing::test_params().settle_window_secs
}

// ---- F-Z3: settle_session refuses a payout above collateral * max_payout_mult before the proof ----

async fn settle_with(
    env: &mut Env,
    key: &Keypair,
    dest: Pubkey,
    p: u64,
    proof: ZkProof,
) -> Result<(), BanksClientError> {
    let created = created_slot(env, &env.owner.pubkey(), &key.pubkey()).await;
    let ix = settle_ix(env, key.pubkey(), dest, p, proof, created);
    env.send(
        &[
            ComputeBudgetInstruction::set_compute_unit_limit(400_000),
            ix,
        ],
        &[key],
    )
    .await
}

/// Rewrites fields of the stored account 1 (to move its own cap snapshot).
async fn force_account_1(env: &mut Env, f: impl FnOnce(&mut ZkAccount)) {
    let key = env.account_key(1);
    let mut acc = env
        .ctx
        .banks_client
        .get_account(key)
        .await
        .unwrap()
        .expect("account exists");
    let mut a = ZkAccount::try_deserialize(&mut acc.data.as_slice()).unwrap();
    f(&mut a);
    let mut data = Vec::new();
    a.try_serialize(&mut data).unwrap();
    acc.data[..data.len()].copy_from_slice(&data);
    env.ctx.set_account(&key, &AccountSharedData::from(acc));
}

fn cap_of(a: &ZkAccount) -> u64 {
    ((a.collateral as u128) * (a.max_payout_mult as u128)) as u64
}

#[tokio::test]
async fn fz3_settle_session_over_cap_is_refused_before_the_proof() {
    let mut env = setup().await;
    let key = closed_by_session(&mut env).await;
    let dest = env.owner_usdc;
    // Any proof will do: none of the amounts below is the one it was made for.
    let (_, junk) = settle_fixture("settle_win");
    let a = env.account(1).await;
    assert_eq!(a.status, Status::Closed);
    let cap = cap_of(&a);
    assert_eq!(cap, 999 * USDC * 10);
    let mult = a.max_payout_mult;
    let (lp0, vault0, owner0) = (
        env.market().await.lp_capital,
        env.token_balance(env.vault).await,
        env.token_balance(dest).await,
    );

    // One unit above the cap: the cap answers, so it ran before the proof.
    let e = settle_with(&mut env, &key, dest, cap + 1, junk)
        .await
        .unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::PayoutAboveCap));
    for p in [cap * 26 / 10, u64::MAX] {
        let e = settle_with(&mut env, &key, dest, p, junk)
            .await
            .unwrap_err();
        assert_eq!(custom_err(e), code(ZkError::PayoutAboveCap));
    }
    // Exactly at the cap the cap passes and the proof is what fails.
    let e = settle_with(&mut env, &key, dest, cap, junk)
        .await
        .unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BadProof));

    // The cap is the account's own snapshot: lowering its multiple lowers the cap.
    force_account_1(&mut env, |a| a.max_payout_mult = 2).await;
    let low = a.collateral * 2;
    let e = settle_with(&mut env, &key, dest, low + 1, junk)
        .await
        .unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::PayoutAboveCap));
    let e = settle_with(&mut env, &key, dest, low, junk)
        .await
        .unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BadProof));
    force_account_1(&mut env, |a| a.max_payout_mult = mult).await;

    // Nothing moved.
    assert_eq!(env.account(1).await.status, Status::Closed);
    assert_eq!(env.market().await.lp_capital, lp0);
    assert_eq!(env.token_balance(env.vault).await, vault0);
    assert_eq!(env.token_balance(dest).await, owner0);
}

#[tokio::test]
async fn fz3_settle_session_within_the_cap_succeeds() {
    let mut env = setup().await;
    let key = closed_by_session(&mut env).await;
    let dest = env.owner_usdc;
    let (p, proof) = settle_fixture("settle_win");
    let a = env.account(1).await;
    assert_eq!(a.status, Status::Closed);
    assert!(p <= cap_of(&a), "the fixture payout is within the cap");
    let before = env.token_balance(dest).await;
    settle_with(&mut env, &key, dest, p, proof).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Done);
    assert_eq!(
        env.token_balance(dest).await,
        before + p - a.close_fee.min(p)
    );
}

#[tokio::test]
async fn fz3_a_valid_proof_above_the_cap_is_refused_by_the_cap() {
    let mut env = setup().await;
    let key = closed_by_session(&mut env).await;
    let dest = env.owner_usdc;
    let (p, proof) = settle_fixture("settle_win");
    // Lower the account's own cap below the proven payout: the valid proof is refused by the cap.
    force_account_1(&mut env, |a| {
        a.max_payout_mult = 1;
        a.collateral = p - 1;
    })
    .await;
    assert_eq!(cap_of(&env.account(1).await), p - 1);
    let e = settle_with(&mut env, &key, dest, p, proof)
        .await
        .unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::PayoutAboveCap));
    assert_eq!(env.account(1).await.status, Status::Closed);
}

#[tokio::test]
async fn fz3_settle_session_for_an_owner_opened_position_with_manage_all_is_capped_too() {
    let mut env = setup().await;
    let m = env.market;
    env.closed_at(TEST_MARK_Q64 * 11_000 / 10_000).await;
    let dest = env.owner_usdc;
    let key = create(
        &mut env,
        &Terms {
            manage_all: true,
            ..terms_for(m)
        },
    )
    .await
    .unwrap();
    let (p, proof) = settle_fixture("settle_win");
    let (_, junk) = settle_fixture("settle_win");
    let cap = cap_of(&env.account(1).await);
    let e = settle_with(&mut env, &key, dest, cap + 1, junk)
        .await
        .unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::PayoutAboveCap));
    let e = settle_with(&mut env, &key, dest, cap, junk)
        .await
        .unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BadProof));
    assert_eq!(env.account(1).await.status, Status::Closed);
    settle_with(&mut env, &key, dest, p, proof).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Done);
}

#[tokio::test]
async fn fz3_session_scope_is_checked_before_the_cap() {
    let mut env = setup().await;
    let first = closed_by_session(&mut env).await;
    let m = env.market;
    let dest = env.owner_usdc;
    let (_, junk) = settle_fixture("settle_win");
    let over = cap_of(&env.account(1).await) + 1;
    // Another session of the owner that did not open the position: refused by the session terms, not the cap.
    let other = create(&mut env, &terms_for(m)).await.unwrap();
    let e = settle_with(&mut env, &other, dest, over, junk)
        .await
        .unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::SessionNotOpener));
    let e = settle_with(&mut env, &first, dest, over, junk)
        .await
        .unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::PayoutAboveCap));
    assert_eq!(env.account(1).await.status, Status::Closed);
}

// ---- S-H1: session opens and session close requests go through the same checks as the owner's ----

/// Account 1 does not exist (a refused open stores nothing).
async fn no_account_1(env: &mut Env) -> bool {
    env.ctx.banks_client.get_account(env.account_key(1)).await.unwrap().is_none()
}

#[tokio::test]
async fn sh1_a_session_cannot_open_on_a_paused_market() {
    let mut env = setup().await;
    env.ready().await;
    let t = terms(&env);
    let key = create(&mut env, &t).await.unwrap();
    let a = env.authority.insecure_clone();
    let ix = env.authority_ix(a.pubkey(), zk::instruction::SetPaused { paused: true }.data());
    env.send(&[ix], &[&a]).await.unwrap();

    // CR-05: refused like the owner's request_open, before the proof; nothing moves out of the float.
    let e = open(&mut env, &key, 1, TIER).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::MarketPaused));
    assert!(no_account_1(&mut env).await);
    assert_eq!(float(&mut env, &key).await, 2_500 * USDC);
    assert_eq!(session(&mut env, &key).await.unwrap().opens, 0, "a refused open uses none of the session's opens");

    // Unpaused, the same session opens.
    env.warp(1).await;
    let ix = env.authority_ix(a.pubkey(), zk::instruction::SetPaused { paused: false }.data());
    env.send(&[ix], &[&a]).await.unwrap();
    env.set_mark(TEST_MARK_Q64).await;
    open(&mut env, &key, 1, TIER).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::PendingOpen);
}

#[tokio::test]
async fn sh1_a_session_open_near_the_funding_limit_is_refused() {
    let mut env = setup().await;
    env.ready().await;
    let t = terms(&env);
    let key = create(&mut env, &t).await.unwrap();
    let m = env.market().await;
    let (fm, slack) = (zk::fmax(&m), zk::refresh_slack(m.max_rate_per_hour, m.refresh_slack_secs));

    // F-Z4: one unit past the headroom is refused, as for request_open.
    env.force_market(|m| m.funding_index = zk::INDEX_MAX - fm - slack + 1).await;
    let e = open(&mut env, &key, 1, TIER).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::FundingNearLimit));
    assert!(no_account_1(&mut env).await);

    // The index is accrued to now before the check: a stored value one hour of funding inside the headroom, on a market nobody
    // cranked for that hour, is refused on the accrued value.
    let rate = m.max_rate_per_hour;
    env.force_market(|m| {
        m.rate_per_hour = rate;
        m.funding_index = zk::INDEX_MAX - fm - slack - 1;
        m.last_funding_ts -= 3600;
    })
    .await;
    env.warp(1).await;
    env.set_mark(TEST_MARK_Q64).await;
    let e = open(&mut env, &key, 1, TIER).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::FundingNearLimit), "refused on the accrued index, not the stored one");
    assert!(no_account_1(&mut env).await);

    // Exactly at the headroom (accrued to now, rate 0): the session opens.
    env.force_market(|m| {
        m.rate_per_hour = 0;
        m.funding_index = zk::INDEX_MAX - fm - slack;
    })
    .await;
    env.warp(1).await;
    env.set_mark(TEST_MARK_Q64).await;
    open(&mut env, &key, 1, TIER).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::PendingOpen);
}

#[tokio::test]
async fn sh1_a_session_open_tops_up_the_reserve_from_insurance() {
    // ZKP-09: LP 5 USDC short of the 10,000 USDC reserve of one 1,000 USDC request; 100 USDC of insurance.
    const RESERVE: u64 = 10_000 * USDC;
    let mut env = setup().await;
    env.short_market(RESERVE - 5 * USDC, 100 * USDC).await;
    let t = terms(&env);
    let key = create(&mut env, &t).await.unwrap();
    open(&mut env, &key, 1, TIER).await.unwrap();
    let (m, x) = (env.market().await, env.ext().await);
    assert_eq!(m.liable_payout_total, RESERVE as u128);
    assert_eq!(m.lp_capital, RESERVE, "the LP is topped up to exactly the reserve");
    assert_eq!((m.insurance, x.ins_lent), (95 * USDC, 5 * USDC), "insurance lent exactly the deficit");
    env.assert_conserved().await;
}

/// Position 1, opened by a session and filled, with the mark now below its range and no clock running.
async fn session_open_then_out_of_range(env: &mut Env) -> (Keypair, u128) {
    let key = session_open_filled(env).await;
    let lo = env.account(1).await.lo;
    env.set_mark(lo - 1).await;
    assert_eq!(env.account(1).await.out_of_range_since, 0);
    (key, lo)
}

#[tokio::test]
async fn sh1_a_session_close_request_starts_the_out_of_range_clock_like_request_close() {
    let mut env = setup().await;
    let (key, lo) = session_open_then_out_of_range(&mut env).await;
    let o = env.owner.pubkey();
    request_close(&mut env, &key, o).await.unwrap();
    let a = env.account(1).await;
    assert_eq!(a.status, Status::PendingClose);
    assert!(a.out_of_range_since != 0 && a.out_of_range_since == a.request_slot, "ZKP-02: the request itself started the clock");

    // So the keeper's later observation does not move the clock past the request, and the forfeit pays the penalty.
    env.warp(1).await;
    env.mark_oor(1).await.unwrap();
    let since = env.account(1).await.out_of_range_since;
    assert_eq!(since, a.request_slot);
    env.observe_until(since + test_params_grace(), lo - 1).await;
    env.forfeit(1).await.unwrap();
    let (a, m) = (env.account(1).await, env.market().await);
    assert_eq!(a.status, Status::Forfeited);
    assert_eq!((a.forfeit_penalty_bps, a.claim_window_secs), (m.forfeit_penalty_bps, m.claim_window_secs), "no relief for a late exit");
}

#[tokio::test]
async fn sh1_a_session_close_request_resets_a_clock_the_price_left_unobserved() {
    let mut env = setup().await;
    let (key, lo) = session_open_then_out_of_range(&mut env).await;
    env.mark_oor(1).await.unwrap();
    assert_ne!(env.account(1).await.out_of_range_since, 0);
    env.warp(20).await;
    env.set_mark(TEST_MARK_Q64).await; // back in range, unobserved
    let o = env.owner.pubkey();
    request_close(&mut env, &key, o).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.out_of_range_since, a.oor_since_src()), (Status::PendingClose, 0, 0), "the request saw it in range");
    // Out of range again after the request: the honest closer keeps the relief.
    env.warp(20).await;
    env.set_mark(lo - 1).await;
    env.mark_oor(1).await.unwrap();
    let since = env.account(1).await.out_of_range_since;
    env.observe_until(since + test_params_grace(), lo - 1).await;
    env.forfeit(1).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.forfeit_penalty_bps), (Status::Forfeited, 0));
}

fn test_params_grace() -> u64 {
    zk::testing::test_params().grace_slots
}

// ---- Session-opened positions take main's fill, refund and backstop paths unchanged ----

/// Moves to `slot` without moving the wall clock backwards.
async fn to_slot(env: &mut Env, slot: u64) {
    let ts = env.ctx.banks_client.get_sysvar::<solana_sdk::clock::Clock>().await.unwrap().unix_timestamp;
    env.ctx.warp_to_slot(slot).unwrap();
    env.set_ts(ts).await;
}

#[tokio::test]
async fn a_session_opened_refund_goes_to_the_owners_claim_when_their_account_cannot_take_it() {
    let mut env = setup().await;
    env.ready().await;
    let t = terms(&env);
    let key = create(&mut env, &t).await.unwrap();
    open(&mut env, &key, 1, TIER).await.unwrap();
    let float_before = float(&mut env, &key).await;
    let owner_usdc = env.owner_usdc;
    let owner_before = env.token_balance(owner_usdc).await;
    env.freeze_token_account(owner_usdc).await;
    // The first mark after the request is outside the proven band: the fill refunds the whole tier (ZKP-04 routing).
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64 / 2).await;
    env.fill(1).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.close_mark_q64), (Status::Done, 0));
    assert_eq!(env.token_balance(owner_usdc).await, owner_before, "the frozen account is untouched");
    assert_eq!(env.claim_balance(&env.owner.pubkey()).await, Some(TIER_USDC), "the owner's claim account holds the tier");
    assert_eq!(float(&mut env, &key).await, float_before, "nothing goes back to the float");
}

#[tokio::test]
async fn a_session_opened_request_filled_after_its_window_opens_late_and_keeps_its_opener() {
    let mut env = setup().await;
    env.ready().await;
    let t = terms(&env);
    let key = create(&mut env, &t).await.unwrap();
    open(&mut env, &key, 1, TIER).await.unwrap();
    let opened_by = opener(&mut env, 1).await;
    assert!(opened_by.is_some());
    let r = env.account(1).await.request_slot;
    let p = zk::testing::test_params();
    let window_end = r + p.fill_delay_slots + p.open_window_slots;
    env.at(r + 5, TEST_MARK_Q64).await;
    to_slot(&mut env, window_end + 5).await;
    env.fill(1).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.entry_q64), (Status::PendingClose, TEST_MARK_Q64), "OC-07 late path: opened at the fill price, close requested");
    assert_eq!(opener(&mut env, 1).await, opened_by, "the opener survives the fill");
    // The close fills (permissionless), and the session that opened it still manages it: settle_session passes the session's scope and
    // reaches the cap and then the proof, while another session of the owner's is refused as not the opener.
    to_slot(&mut env, window_end + 5 + p.fill_delay_slots).await;
    env.set_mark(TEST_MARK_Q64).await;
    env.fill_close(1).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Closed);
    env.warp(1).await;
    let dest = env.owner_usdc;
    let (_, junk) = settle_fixture("settle_win");
    let cap = cap_of(&env.account(1).await);
    let t = terms(&env);
    let other = create(&mut env, &t).await.unwrap();
    assert_eq!(custom_err(settle_with(&mut env, &other, dest, cap, junk).await.unwrap_err()), code(ZkError::SessionNotOpener));
    assert_eq!(custom_err(settle_with(&mut env, &key, dest, cap + 1, junk).await.unwrap_err()), code(ZkError::PayoutAboveCap));
    assert_eq!(custom_err(settle_with(&mut env, &key, dest, cap, junk).await.unwrap_err()), code(ZkError::BadProof));
    assert_eq!(env.account(1).await.status, Status::Closed);
}

#[tokio::test]
async fn resolve_stuck_open_refunds_a_session_opened_request_to_the_owner() {
    let mut env = setup().await;
    env.ready().await;
    let t = terms(&env);
    let key = create(&mut env, &t).await.unwrap();
    open(&mut env, &key, 1, TIER).await.unwrap();
    let float_before = float(&mut env, &key).await;
    let owner_before = env.token_balance(env.owner_usdc).await;
    let r = env.account(1).await.request_slot;
    let p = zk::testing::test_params();
    // The ring wraps past the request, so the fill price can no longer be shown and only the authority's backstop ends it.
    for i in 1..=65u64 {
        env.at(r + i, TEST_MARK_Q64).await;
    }
    to_slot(&mut env, r + 70).await;
    assert_eq!(custom_err(env.fill(1).await.unwrap_err()), code(ZkError::MarkHistoryWrapped));
    let window_end = r + p.fill_delay_slots + p.open_window_slots;
    to_slot(&mut env, window_end + zk::STUCK_OPEN_SLOTS + 1).await;
    let auth = env.authority.insecure_clone();
    let ix = env.resolve_stuck_ix(1, auth.pubkey());
    env.send(&[ix], &[&auth]).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Done);
    assert_eq!(env.token_balance(env.owner_usdc).await, owner_before + TIER_USDC - p.open_fee, "the collateral goes to the owner");
    assert_eq!(float(&mut env, &key).await, float_before, "not to the float");
}

// ---- the proof system a session-opened account belongs to ----

/// 8 + `ZkAccount`: the same whoever opened it.
const SESSION_ACCOUNT_LEN: usize = 8 + ZkAccount::INIT_SPACE;

#[tokio::test]
async fn a_session_open_carries_the_current_proof_version() {
    let mut env = setup().await;
    let key = session_open_filled(&mut env).await;
    let a = env.account(1).await;
    assert_eq!((a.proof_version, a.keys_fingerprint, a._reserved), (zk::PROOF_VERSION, zk::KEYS_FINGERPRINT, [0u8; 71]));
    assert_eq!(account_len(&mut env, 1).await, SESSION_ACCOUNT_LEN);
    assert!(opener(&mut env, 1).await.is_some());
    env.advance_clock(600).await;
    env.set_mark(TEST_MARK_Q64).await;
    refresh(&mut env, &key).await.unwrap();
}

#[tokio::test]
async fn a_session_cannot_move_an_outdated_position() {
    let mut env = setup().await;
    let key = session_open_filled(&mut env).await;
    env.make_outdated(1).await;
    let o = env.owner.pubkey();
    env.advance_clock(600).await;
    env.set_mark(TEST_MARK_Q64).await;
    let e = refresh(&mut env, &key).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::ProofOutdated));
    let e = request_close(&mut env, &key, o).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::ProofOutdated));
    assert_eq!(env.account(1).await.status, Status::Open);

    let mut env = setup().await;
    let key = closed_by_session(&mut env).await;
    env.make_outdated(1).await;
    let dest = env.owner_usdc;
    let e = settle(&mut env, &key, dest).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::ProofOutdated));
    assert_eq!(env.account(1).await.status, Status::Closed);
}

/// `refund_outdated` on account 1: the escrow goes to the owner, the session float gets nothing, and the opener stays.
async fn refunds_the_owner_not_the_float(env: &mut Env, key: &Keypair, caller: &Keypair, want: u64) {
    let opened_by = opener(env, 1).await;
    assert!(opened_by.is_some());
    let owner0 = env.token_balance(env.owner_usdc).await;
    let float0 = float(env, key).await;
    env.refund_outdated(1, caller).await.unwrap();
    assert_eq!(env.token_balance(env.owner_usdc).await - owner0, want);
    assert_eq!(float(env, key).await, float0);
    assert_eq!(env.account(1).await.status, Status::Done);
    assert_eq!(account_len(env, 1).await, SESSION_ACCOUNT_LEN);
    assert_eq!(opener(env, 1).await, opened_by);
    env.assert_ledger().await;
    let o = env.owner.insecure_clone();
    let life = env.life(1).await;
    let ix = env.close_account_ix(1, o.pubkey(), life);
    env.send(&[ix], &[&o]).await.unwrap();
    assert!(env.ctx.banks_client.get_account(env.account_key(1)).await.unwrap().is_none());
}

#[tokio::test]
async fn an_outdated_session_position_is_refunded_to_the_owner() {
    let mut env = setup().await;
    env.ready().await;
    let t = terms(&env);
    let key = create(&mut env, &t).await.unwrap();
    open(&mut env, &key, 1, TIER).await.unwrap();
    env.make_outdated(1).await;
    // A pending open is refunded by anyone at once.
    let stranger = funded(&mut env).await;
    refunds_the_owner_not_the_float(&mut env, &key, &stranger, TIER_USDC).await;

    let mut env = setup().await;
    let key = session_open_filled(&mut env).await;
    env.make_outdated(1).await;
    let collateral = env.account(1).await.collateral;
    // A filled position is the owner's to end until their windows pass; the session key is no more than anyone else.
    let e = env.refund_outdated(1, &key).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::ClaimWindowOpen));
    env.warp(1).await;
    let owner = env.owner.insecure_clone();
    refunds_the_owner_not_the_float(&mut env, &key, &owner, collateral).await;
}

#[tokio::test]
async fn a_fill_of_an_outdated_session_request_refunds_the_owner() {
    let mut env = setup().await;
    env.ready().await;
    let t = terms(&env);
    let key = create(&mut env, &t).await.unwrap();
    open(&mut env, &key, 1, TIER).await.unwrap();
    env.make_outdated(1).await;
    let owner0 = env.token_balance(env.owner_usdc).await;
    let float0 = float(&mut env, &key).await;
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64).await;
    env.fill(1).await.unwrap();
    assert_eq!(env.token_balance(env.owner_usdc).await - owner0, TIER_USDC);
    assert_eq!(float(&mut env, &key).await, float0);
    assert_eq!(env.account(1).await.status, Status::Done);
}

// ---- disable, the per-open cap, revoke by the session key, and the versioned layout ----

fn disable_ix(signer: Pubkey, owner: Pubkey, key: Pubkey, created: u64) -> Instruction {
    Instruction {
        program_id: zk::ID,
        accounts: zk::accounts::DisableSession { owner: signer, session: session_key_of(&owner, &key) }.to_account_metas(None),
        data: zk::instruction::DisableSession { session_created_slot: created }.data(),
    }
}

async fn disable(env: &mut Env, key: &Keypair) {
    let o = env.owner.insecure_clone();
    let ix = disable_ix(o.pubkey(), o.pubkey(), key.pubkey(), read_created(env, key).await);
    env.send(&[ix], &[&o]).await.unwrap();
}

/// Sets the float account's token state (the mint's freeze authority can freeze it at any time).
async fn freeze_float(env: &mut Env, key: &Keypair, frozen: bool) {
    let at = float_key_of(&session_key_of(&env.owner.pubkey(), &key.pubkey()));
    let mut a = env.ctx.banks_client.get_account(at).await.unwrap().unwrap();
    let mut t = spl_token::state::Account::unpack(&a.data).unwrap();
    t.state = if frozen { spl_token::state::AccountState::Frozen } else { spl_token::state::AccountState::Initialized };
    spl_token::state::Account::pack(t, &mut a.data).unwrap();
    env.ctx.set_account(&at, &a.into());
}

/// Rewrites the raw session account.
async fn patch_session(env: &mut Env, key: &Keypair, f: impl FnOnce(&mut Vec<u8>)) {
    let at = session_key_of(&env.owner.pubkey(), &key.pubkey());
    let mut a = env.ctx.banks_client.get_account(at).await.unwrap().unwrap();
    f(&mut a.data);
    env.ctx.set_account(&at, &a.into());
}

#[tokio::test]
async fn the_owner_disables_a_session_without_moving_money_and_revokes_later() {
    let mut env = setup().await;
    let key = session_open_filled(&mut env).await;
    let o = env.owner.insecure_clone();
    freeze_float(&mut env, &key, true).await;
    // With the float frozen the one-step revoke fails.
    let ix = revoke_now(&mut env, o.pubkey(), o.pubkey(), key.pubkey(), None).await;
    assert!(env.send(&[ix], &[&o]).await.is_err());
    // Nobody but the owner disables.
    let ix = disable_ix(key.pubkey(), o.pubkey(), key.pubkey(), read_created(&mut env, &key).await);
    assert_eq!(custom_err(env.send(&[ix], &[&key]).await.unwrap_err()), HAS_ONE);
    let held = float(&mut env, &key).await;
    env.warp(1).await;
    disable(&mut env, &key).await;
    assert_eq!(float(&mut env, &key).await, held, "no money moved");
    let expired = code(ZkError::SessionExpired);
    assert_eq!(custom_err(open(&mut env, &key, 2, TIER).await.unwrap_err()), expired);
    assert_eq!(custom_err(request_close(&mut env, &key, o.pubkey()).await.unwrap_err()), expired);
    env.advance_clock(600).await;
    env.set_mark(TEST_MARK_Q64).await;
    assert_eq!(custom_err(refresh(&mut env, &key).await.unwrap_err()), expired);
    let dest = env.owner_usdc;
    assert_eq!(custom_err(settle(&mut env, &key, dest).await.unwrap_err()), expired);
    // Later, once the float can move again, revoke returns it.
    freeze_float(&mut env, &key, false).await;
    let before = env.token_balance(env.owner_usdc).await;
    env.warp(1).await;
    let ix = revoke_now(&mut env, o.pubkey(), o.pubkey(), key.pubkey(), None).await;
    env.send(&[ix], &[&o]).await.unwrap();
    assert_eq!(env.token_balance(env.owner_usdc).await, before + held);
}

#[tokio::test]
async fn disable_names_the_slot_the_session_was_created_in() {
    let mut env = setup().await;
    env.ready().await;
    let t = terms(&env);
    let key = create(&mut env, &t).await.unwrap();
    let o = env.owner.insecure_clone();
    let first = read_created(&mut env, &key).await;
    // In the creation slot: another slot is refused, the session's own works.
    assert_eq!(env.slot().await, first);
    let ix = disable_ix(o.pubkey(), o.pubkey(), key.pubkey(), first + 1);
    assert_eq!(custom_err(env.send(&[ix], &[&o]).await.unwrap_err()), code(ZkError::SessionStale));
    let ix = disable_ix(o.pubkey(), o.pubkey(), key.pubkey(), first);
    env.send(&[ix], &[&o]).await.unwrap();
    assert_eq!(session(&mut env, &key).await.unwrap().expiry_slot, 0);
    // A disable names one grant: here the second one at the same address has its own creation slot.
    env.warp(1).await;
    let ix = revoke_now(&mut env, o.pubkey(), o.pubkey(), key.pubkey(), None).await;
    env.send(&[ix], &[&o]).await.unwrap();
    env.warp(2).await;
    let expiry = env.slot().await + t.slots;
    let ix = create_ix(o.pubkey(), env.owner_usdc, mint_key(), key.pubkey(), &t, expiry);
    env.send(&[ix], &[&o]).await.unwrap();
    let ix = disable_ix(o.pubkey(), o.pubkey(), key.pubkey(), first);
    assert_eq!(custom_err(env.send(&[ix], &[&o]).await.unwrap_err()), code(ZkError::SessionStale));
    assert_eq!(session(&mut env, &key).await.unwrap().expiry_slot, expiry);
}

#[tokio::test]
async fn the_owner_alone_refreshes_and_closes_session_positions_after_disable_or_expiry() {
    for disabled in [true, false] {
        let mut env = setup().await;
        let key = session_open_filled(&mut env).await;
        if disabled {
            disable(&mut env, &key).await;
        } else {
            let at = session(&mut env, &key).await.unwrap().expiry_slot;
            to_slot(&mut env, at + 1).await;
        }
        let o = env.owner.insecure_clone();
        env.advance_clock(600).await;
        env.set_mark(TEST_MARK_Q64).await;
        let f = refresh_fixture();
        env.refresh(1, &o, &f).await.unwrap();
        assert_eq!(env.account(1).await.seq, 2, "disabled: {disabled}");
        env.warp(1).await;
        env.request_close(1, &o).await.unwrap();
        assert_eq!(env.account(1).await.status, Status::PendingClose, "disabled: {disabled}");
    }
}

#[tokio::test]
async fn one_open_takes_no_more_than_the_session_allows() {
    let mut env = setup().await;
    env.ready().await;
    let zero = Terms { max_per_open: 0, ..terms(&env) };
    assert_eq!(custom_err(create(&mut env, &zero).await.unwrap_err()), code(ZkError::SessionBadTerms));
    // The tier is what leaves the float, open fee included.
    let under = Terms { max_per_open: TIER_USDC - 1, ..terms(&env) };
    let key = create(&mut env, &under).await.unwrap();
    assert_eq!(custom_err(open(&mut env, &key, 1, TIER).await.unwrap_err()), code(ZkError::SessionAmountTooHigh));
    let exact = Terms { max_per_open: TIER_USDC, ..terms(&env) };
    let key = create(&mut env, &exact).await.unwrap();
    open(&mut env, &key, 1, TIER).await.unwrap();
    assert_eq!(float(&mut env, &key).await, 2_500 * USDC - TIER_USDC);
}

#[tokio::test]
async fn the_session_key_revokes_only_into_the_owners_associated_account() {
    let mut env = setup().await;
    env.ready().await;
    let t = terms(&env);
    let key = create(&mut env, &t).await.unwrap();
    env.warp(1).await;
    let o = env.owner.pubkey();
    let other = wallet(&mut env, o, 0).await;
    let ix = revoke_now(&mut env, key.pubkey(), o, key.pubkey(), Some(other)).await;
    assert_eq!(custom_err(env.send(&[ix], &[&key]).await.unwrap_err()), code(ZkError::SessionWrongDest));
    let ix = revoke_now(&mut env, key.pubkey(), o, key.pubkey(), None).await;
    env.send(&[ix], &[&key]).await.unwrap();
    // The owner may choose any account of theirs.
    let key = create(&mut env, &t).await.unwrap();
    env.warp(1).await;
    let ow = env.owner.insecure_clone();
    let ix = revoke_now(&mut env, o, o, key.pubkey(), Some(other)).await;
    env.send(&[ix], &[&ow]).await.unwrap();
    assert_eq!(env.token_balance(other).await, t.float);
}

#[tokio::test]
async fn revoke_and_disable_read_only_the_leading_fields() {
    let mut env = setup().await;
    env.ready().await;
    let t = terms(&env);
    let o = env.owner.insecure_clone();
    // Everything after `expiry_slot` unreadable as this build's struct: both still work.
    let key = create(&mut env, &t).await.unwrap();
    env.warp(1).await;
    patch_session(&mut env, &key, |d| d[123..].fill(0xff)).await;
    disable(&mut env, &key).await;
    env.warp(1).await;
    let ix = revoke_ix_at(o.pubkey(), o.pubkey(), key.pubkey(), env.owner_usdc, read_created(&mut env, &key).await);
    env.send(&[ix], &[&o]).await.unwrap();
    // Revoke needs nothing past `created_slot`.
    let key = create(&mut env, &t).await.unwrap();
    let created = read_created(&mut env, &key).await;
    env.warp(1).await;
    patch_session(&mut env, &key, |d| d.truncate(115)).await;
    let ix = revoke_ix_at(o.pubkey(), o.pubkey(), key.pubkey(), env.owner_usdc, created);
    env.send(&[ix], &[&o]).await.unwrap();
    assert!(session(&mut env, &key).await.is_none());
}

/// `created_slot` read by position, so it works on a patched account.
async fn read_created(env: &mut Env, key: &Keypair) -> u64 {
    let at = session_key_of(&env.owner.pubkey(), &key.pubkey());
    let a = env.ctx.banks_client.get_account(at).await.unwrap().unwrap();
    u64::from_le_bytes(a.data[107..115].try_into().unwrap())
}

#[tokio::test]
async fn a_session_of_an_unknown_version_is_refused() {
    let mut env = setup().await;
    env.ready().await;
    let t = terms(&env);
    let key = create(&mut env, &t).await.unwrap();
    assert_eq!(session(&mut env, &key).await.unwrap().version, zk::SESSION_VERSION);
    env.warp(1).await;
    patch_session(&mut env, &key, |d| d[8] = 2).await;
    let unknown = code(ZkError::SessionUnknownVersion);
    assert_eq!(custom_err(open(&mut env, &key, 1, TIER).await.unwrap_err()), unknown);
    let o = env.owner.insecure_clone();
    let ix = revoke_now(&mut env, o.pubkey(), o.pubkey(), key.pubkey(), None).await;
    assert_eq!(custom_err(env.send(&[ix], &[&o]).await.unwrap_err()), unknown);
    let ix = disable_ix(o.pubkey(), o.pubkey(), key.pubkey(), read_created(&mut env, &key).await);
    assert_eq!(custom_err(env.send(&[ix], &[&o]).await.unwrap_err()), unknown);
}

/// A session's close request names the position's creation slot as well as the session's.
#[tokio::test]
async fn a_session_close_request_names_the_account_it_is_for() {
    let mut env = setup().await;
    env.ready().await;
    let t = terms(&env);
    let key = create(&mut env, &t).await.unwrap();
    open(&mut env, &key, 1, TIER).await.unwrap();
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64).await;
    env.fill(1).await.unwrap();
    let o = env.owner.pubkey();
    let session = env.ctx.banks_client.get_account(session_key_of(&o, &key.pubkey())).await.unwrap().unwrap();
    let created = ZkSession::try_deserialize(&mut session.data.as_slice()).unwrap().created_slot;
    let life = env.life(1).await;
    for (named, expected) in [(life + 1, Some(code(ZkError::AccountStale))), (life, None)] {
        let ix = Instruction {
            program_id: zk::ID,
            accounts: position_accounts(&env, key.pubkey(), o, 1),
            data: zk::instruction::RequestCloseSession { session_created_slot: created, account_created_slot: named }.data(),
        };
        let got = env.send(&[ix], &[&key]).await.err().map(custom_err);
        assert_eq!(got, expected);
    }
    assert_eq!(env.account(1).await.status, Status::PendingClose);
}
