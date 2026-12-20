//! `ZkMarketExt`: creation, and the mark ring `set_mark` appends to.
//! Run: cd tests && cargo test --features devnet --test zk_market_ext

mod zk_common;
use zk_common::*;

use anchor_lang::InstructionData;
use solana_sdk::compute_budget::ComputeBudgetInstruction;
use solana_sdk::pubkey::Pubkey;
use solana_sdk::signature::{Keypair, Signer};

use ringside_zk_perps as zk;
use zk::testing::{test_params, TEST_MARKET_ID, TEST_MARK_Q64};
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
    assert_eq!((e.sweep_floor_reward, e.pending_authority, e.paused, e._reserved), (0, Pubkey::default(), false, [0u8; 22]));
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

// M6: every instruction that takes the market extension refuses another market's.
#[tokio::test]
async fn another_markets_ext_account_is_refused() {
    let mut env = setup().await;
    env.open_for_refresh().await; // market TEST_MARKET_ID with account 1 open
    // A second market (same authority) with its own extension.
    let a = env.authority.insecure_clone();
    let (m1, v1) = (env.market, env.vault);
    let id2 = TEST_MARKET_ID + 1;
    env.market = solana_sdk::pubkey::Pubkey::find_program_address(&[b"zkmarket", &id2.to_le_bytes()], &zk::ID).0;
    env.vault = solana_sdk::pubkey::Pubkey::find_program_address(&[b"zkvault", env.market.as_ref()], &zk::ID).0;
    let ix = env.init_ix_with(id2, test_params(), a.pubkey(), a.pubkey());
    let ext = env.init_ext_ix();
    env.send(&[ix, ext], &[&a]).await.unwrap();
    let other = env.ext_key();
    (env.market, env.vault) = (m1, v1);
    let own = env.ext_key();
    assert_ne!(own, other);

    let swap = |mut ix: solana_sdk::instruction::Instruction| {
        for m in ix.accounts.iter_mut().filter(|m| m.pubkey == own) {
            m.pubkey = other;
        }
        ix
    };
    let refused = |e: solana_program_test::BanksClientError| {
        let c = custom_err(e);
        // ConstraintHasOne (2001) or ConstraintSeeds (2006): either way the account is not this market's.
        assert!(c == 2001 || c == 2006, "unexpected error {c}");
    };
    let lo = env.account(1).await.lo;
    let ix = swap(env.authority_ix(a.pubkey(), zk::instruction::SetMark { mark_q64: lo - 1 }.data()));
    refused(env.send(&[ix], &[&a]).await.unwrap_err());
    let ix = swap(env.authority_ix(a.pubkey(), zk::instruction::ProposeInsuranceSweep { amount: 1 }.data()));
    refused(env.send(&[ix], &[&a]).await.unwrap_err());
    let ix = swap(env.observe_in_range_ix(1));
    refused(env.send(&[ix], &[]).await.unwrap_err());
    let ix = swap(env.forfeit_ix(1, env.authority_usdc));
    refused(env.send(&[ix], &[]).await.unwrap_err());
    let ix = swap(env.fill_ix(1));
    refused(env.send(&[ix], &[]).await.unwrap_err());
    let ix = swap(env.resolve_stuck_ix(1, a.pubkey()));
    refused(env.send(&[ix], &[&a]).await.unwrap_err());
    let o = env.owner.insecure_clone();
    let ix = swap(env.request_ix(2, &open_fixture("open_long_ok"), TIER));
    refused(env.send(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix], &[&o]).await.unwrap_err());
    let ix = swap(env.authority_ix(a.pubkey(), zk::instruction::SetParams { params: test_params() }.data()));
    refused(env.send(&[ix], &[&a]).await.unwrap_err());
    let ix = swap(env.withdraw_ix(1));
    refused(env.send(&[ix], &[&a]).await.unwrap_err());
    let ix = swap(env.authority_ix(a.pubkey(), zk::instruction::CancelInsuranceSweep {}.data()));
    refused(env.send(&[ix], &[&a]).await.unwrap_err());
    let ix = swap(env.authority_ix(a.pubkey(), zk::instruction::ExecuteInsuranceSweep {}.data()));
    refused(env.send(&[ix], &[&a]).await.unwrap_err());
    let ix = swap(env.repay_insurance_ix());
    refused(env.send(&[ix], &[]).await.unwrap_err());
    // With its own extension the same set_mark goes through.
    env.set_mark(TEST_MARK_Q64 + 1).await;
}
