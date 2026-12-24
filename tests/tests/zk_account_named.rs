//! An instruction that acts on a position without a proof names the account's creation slot (`ZkAccount::created_slot`), and the
//! program checks it: `request_close`, `request_close_session` (zk_session.rs), `close_account`, `set_refresher` and
//! `clear_refresher`. `clear_refresher` does not load the account, which may be closed by then: it checks the slot its entry
//! recorded.

mod zk_common;
use zk_common::*;

use anchor_lang::{system_program, AccountDeserialize, InstructionData, ToAccountMetas};
use solana_program_test::BanksClientError;
use solana_sdk::{
    instruction::Instruction,
    pubkey::Pubkey,
    signature::{Keypair, Signer},
};

use ringside_zk_perps as zk;
use zk::testing::TEST_MARK_Q64;
use zk::{Status, ZkError, ZkRefresher};

fn entry_key(env: &Env) -> Pubkey {
    Pubkey::find_program_address(&[b"zkrefresher", env.account_key(1).as_ref()], &zk::ID).0
}

async fn set(env: &mut Env, refresher: Pubkey, account_created_slot: u64) -> Result<(), BanksClientError> {
    let o = env.owner.insecure_clone();
    let ix = Instruction {
        program_id: zk::ID,
        accounts: zk::accounts::SetRefresher {
            owner: o.pubkey(),
            account: env.account_key(1),
            refresher_entry: entry_key(env),
            system_program: system_program::ID,
        }
        .to_account_metas(None),
        data: zk::instruction::SetRefresher { refresher, account_created_slot }.data(),
    };
    env.send(&[ix], &[&o]).await
}

async fn clear(env: &mut Env, account_created_slot: u64) -> Result<(), BanksClientError> {
    let o = env.owner.insecure_clone();
    let ix = Instruction {
        program_id: zk::ID,
        accounts: zk::accounts::ClearRefresher { owner: o.pubkey(), refresher_entry: entry_key(env) }.to_account_metas(None),
        data: zk::instruction::ClearRefresher { account_created_slot }.data(),
    };
    env.send(&[ix], &[&o]).await
}

#[tokio::test]
async fn request_close_names_the_account_it_is_for() {
    let mut env = setup().await;
    env.open_for_refresh().await;
    let o = env.owner.insecure_clone();
    let life = env.life(1).await;
    for other in [life - 1, life + 1, 0] {
        let ix = env.request_close_ix(1, o.pubkey(), other);
        assert_eq!(custom_err(env.send(&[ix], &[&o]).await.unwrap_err()), code(ZkError::AccountStale));
    }
    assert_eq!(env.account(1).await.status, Status::Open);
    let ix = env.request_close_ix(1, o.pubkey(), life);
    env.send(&[ix], &[&o]).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::PendingClose);
}

/// A close request or a close of the account made for one use of an address does not apply to the next one.
#[tokio::test]
async fn what_names_an_earlier_account_does_not_apply_to_a_later_one() {
    let mut env = setup().await;
    env.open_for_refresh().await;
    let o = env.owner.insecure_clone();
    let first = env.life(1).await;
    env.make_outdated(1).await;
    env.refund_outdated(1, &o).await.unwrap();
    let ix = env.close_account_ix(1, o.pubkey(), first + 1);
    assert_eq!(custom_err(env.send(&[ix], &[&o]).await.unwrap_err()), code(ZkError::AccountStale));
    let ix = env.close_account_ix(1, o.pubkey(), first);
    env.send(&[ix], &[&o]).await.unwrap();

    env.warp(1).await;
    env.set_mark(TEST_MARK_Q64).await;
    env.request(1, &open_fixture("open_long_ok"), TIER).await.unwrap();
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64).await;
    env.fill(1).await.unwrap();
    assert!(env.life(1).await > first);
    let ix = env.request_close_ix(1, o.pubkey(), first);
    assert_eq!(custom_err(env.send(&[ix], &[&o]).await.unwrap_err()), code(ZkError::AccountStale));
    assert_eq!(env.account(1).await.status, Status::Open);
}

#[tokio::test]
async fn a_refresh_delegate_is_set_and_cleared_for_a_named_account() {
    let mut env = setup().await;
    env.open_for_refresh().await;
    let life = env.life(1).await;
    let keeper = Keypair::new().pubkey();
    assert_eq!(custom_err(set(&mut env, keeper, life + 1).await.unwrap_err()), code(ZkError::AccountStale));
    let key = entry_key(&env);
    assert!(env.ctx.banks_client.get_account(key).await.unwrap().is_none());

    set(&mut env, keeper, life).await.unwrap();
    let data = env.ctx.banks_client.get_account(key).await.unwrap().unwrap().data;
    assert_eq!(data.len(), 177, "discriminator, three keys, commitment, bump, creation slot and 32 reserved bytes");
    let e = ZkRefresher::try_deserialize(&mut data.as_slice()).unwrap();
    assert_eq!((e.account_created_slot, e._reserved), (life, [0u8; 32]));
    assert_eq!(&data[137..145], &life.to_le_bytes()[..]);

    assert_eq!(custom_err(clear(&mut env, life + 1).await.unwrap_err()), code(ZkError::AccountStale));
    clear(&mut env, life).await.unwrap();
    assert!(env.ctx.banks_client.get_account(key).await.unwrap().is_none());
}

/// The entry stays after `close_account`, and is still cleared by the slot it recorded.
#[tokio::test]
async fn a_refresh_delegate_is_cleared_after_its_account_is_closed() {
    let mut env = setup().await;
    env.open_for_refresh().await;
    let o = env.owner.insecure_clone();
    let life = env.life(1).await;
    set(&mut env, Keypair::new().pubkey(), life).await.unwrap();
    env.make_outdated(1).await;
    env.refund_outdated(1, &o).await.unwrap();
    let ix = env.close_account_ix(1, o.pubkey(), life);
    env.send(&[ix], &[&o]).await.unwrap();
    clear(&mut env, life).await.unwrap();
}
