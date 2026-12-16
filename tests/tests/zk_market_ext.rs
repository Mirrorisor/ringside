//! `ZkMarketExt`: creation, and the mark ring `set_mark` appends to.
//! Run: cd tests && cargo test --features devnet --test zk_market_ext

mod zk_common;
use zk_common::*;

use anchor_lang::InstructionData;
use solana_sdk::signature::{Keypair, Signer};

use ringside_zk_perps as zk;
use zk::testing::TEST_MARK_Q64;
use zk::{ZkError, MARK_RING_LEN};

#[tokio::test]
async fn init_market_ext_creates_an_empty_ring_stamped_with_the_slot() {
    let mut env = setup().await;
    let ix = env.init_ix();
    let a = env.authority.insecure_clone();
    env.send(&[ix], &[&a]).await.unwrap();
    env.warp(3).await;
    let slot = env.slot().await;
    let ix = env.init_ext_ix();
    env.send(&[ix], &[&a]).await.unwrap();
    let e = env.ext().await;
    assert_eq!(e.market, env.market);
    assert_eq!(e.init_slot, slot);
    assert_eq!((e.mark_seq, e.ins_lent, e.sweep_amount, e.sweep_eta), (0, 0, 0, 0));
    assert!(e.marks.iter().all(|m| m.slot == 0 && m.q64 == 0));
    assert_eq!(e._reserved, [0u8; 63]);
    let acc = env.ctx.banks_client.get_account(env.ext_key()).await.unwrap().unwrap();
    assert_eq!(acc.data.len(), 8 + 1672);
    assert_eq!(acc.owner, zk::ID);
}

#[tokio::test]
async fn init_market_ext_is_authority_only_and_runs_once() {
    let mut env = setup().await;
    let ix = env.init_ix();
    let a = env.authority.insecure_clone();
    env.send(&[ix], &[&a]).await.unwrap();
    // A stranger signing as the authority is refused.
    let stranger = Keypair::new();
    let mut ix = env.init_ext_ix();
    for m in ix.accounts.iter_mut().filter(|m| m.pubkey == a.pubkey()) {
        m.pubkey = stranger.pubkey();
    }
    let payer = env.ctx.payer.insecure_clone();
    let fund = solana_sdk::system_instruction::transfer(&payer.pubkey(), &stranger.pubkey(), SOL);
    env.send(&[fund], &[]).await.unwrap();
    let e = env.send(&[ix], &[&stranger]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::Unauthorized));
    let ix = env.init_ext_ix();
    env.send(&[ix], &[&a]).await.unwrap();
    env.warp(1).await;
    let ix = env.init_ext_ix();
    assert!(env.send(&[ix], &[&a]).await.is_err(), "the ext account cannot be created twice (it would reset the ring)");
}

#[tokio::test]
async fn set_mark_needs_the_ext_account() {
    let mut env = setup().await;
    let ix = env.init_ix();
    let a = env.authority.insecure_clone();
    env.send(&[ix], &[&a]).await.unwrap();
    let ix = env.authority_ix(a.pubkey(), zk::instruction::SetMark { mark_q64: TEST_MARK_Q64 }.data());
    let e = env.send(&[ix], &[&a]).await.unwrap_err();
    assert_eq!(custom_err(e), anchor_lang::error::ErrorCode::AccountNotInitialized as u32);
}

#[tokio::test]
async fn set_mark_appends_to_the_ring_once_per_slot() {
    let mut env = setup().await;
    env.init_market().await;
    let a = env.authority.insecure_clone();
    let post = |env: &Env, m: u128| env.authority_ix(a.pubkey(), zk::instruction::SetMark { mark_q64: m }.data());

    // First posting: appended.
    let s1 = env.slot().await;
    env.try_set_mark(TEST_MARK_Q64).await.unwrap();
    let e = env.ext().await;
    assert_eq!(e.mark_seq, 1);
    assert_eq!((e.marks[0].slot, e.marks[0].q64), (s1, TEST_MARK_Q64));

    // The same mark posted again in the same slot (the only same-slot post OC-04 allows): appends nothing.
    let (one, two) = (post(&env, TEST_MARK_Q64), post(&env, TEST_MARK_Q64));
    env.send(&[one, two], &[&a]).await.unwrap();
    assert_eq!(env.ext().await.mark_seq, 1);

    // A different mark in the same slot is refused by OC-04 and leaves the ring alone.
    let ix = post(&env, TEST_MARK_Q64 + (TEST_MARK_Q64 / 100));
    let e = env.send(&[ix], &[&a]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::MarkMoveTooLarge));
    assert_eq!(env.ext().await.mark_seq, 1);

    // The next slot: appended, even when unchanged.
    env.warp(1).await;
    let s2 = env.slot().await;
    env.try_set_mark(TEST_MARK_Q64).await.unwrap();
    env.warp(1).await;
    let s3 = env.slot().await;
    let moved = TEST_MARK_Q64 + TEST_MARK_Q64 / 200;
    env.try_set_mark(moved).await.unwrap();
    let e = env.ext().await;
    assert_eq!(e.mark_seq, 3);
    assert_eq!((e.marks[1].slot, e.marks[1].q64), (s2, TEST_MARK_Q64));
    assert_eq!((e.marks[2].slot, e.marks[2].q64), (s3, moved));
}

#[tokio::test]
async fn the_ring_keeps_the_last_sixty_four_postings() {
    let mut env = setup().await;
    env.init_market().await;
    let total = MARK_RING_LEN as u64 + 6;
    let mut posted = Vec::new();
    for i in 0..total {
        env.warp(1).await;
        // Half a percent up and down: inside the OC-04 bound for one slot.
        let m = if i % 2 == 0 { TEST_MARK_Q64 } else { TEST_MARK_Q64 + TEST_MARK_Q64 / 200 };
        let slot = env.slot().await;
        env.try_set_mark(m).await.unwrap();
        posted.push((slot, m));
    }
    let e = env.ext().await;
    assert_eq!(e.mark_seq, total);
    // Entry i lives at marks[i % 64]; the first 6 were overwritten by entries 64..70.
    for (i, (slot, m)) in posted.iter().enumerate() {
        if (i as u64) + (MARK_RING_LEN as u64) >= total {
            let at = e.marks[i % MARK_RING_LEN];
            assert_eq!((at.slot, at.q64), (*slot, *m), "entry {i}");
        }
    }
    assert_eq!(e.last_mark().map(|x| x.slot), Some(posted.last().unwrap().0));
}
