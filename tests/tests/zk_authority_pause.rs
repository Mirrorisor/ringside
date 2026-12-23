//! CR-04 two-step ZK market authority handover, and CR-05 the ZK market pause.
//! Run: cd tests && cargo test --test zk_authority_pause

mod zk_common;
use zk_common::*;

use anchor_lang::{InstructionData, ToAccountMetas};
use solana_sdk::instruction::Instruction;
use solana_sdk::pubkey::Pubkey;
use solana_sdk::signature::{Keypair, Signer};

use ringside_zk_perps as zk;
use zk::Status;
use zk::testing::{test_params, TEST_MARK_Q64};
use zk::ZkError;

impl Env {
    fn propose_ix(&self, authority: Pubkey, new_authority: Pubkey) -> Instruction {
        self.authority_ix(authority, zk::instruction::ProposeMarketAuthority { new_authority }.data())
    }

    fn accept_ix(&self, new_authority: Pubkey) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::AcceptMarketAuthority { new_authority, market: self.market, ext: self.ext_key() }.to_account_metas(None),
            data: zk::instruction::AcceptMarketAuthority {}.data(),
        }
    }

    fn pause_ix(&self, authority: Pubkey, paused: bool) -> Instruction {
        self.authority_ix(authority, zk::instruction::SetPaused { paused }.data())
    }

    fn set_params_ix(&self, authority: Pubkey) -> Instruction {
        self.authority_ix(authority, zk::instruction::SetParams { params: test_params() }.data())
    }
}

async fn fund(env: &mut Env, keys: &[Pubkey]) {
    let payer = env.ctx.payer.insecure_clone();
    let ixs: Vec<_> = keys.iter().map(|k| solana_sdk::system_instruction::transfer(&payer.pubkey(), k, SOL)).collect();
    env.send(&ixs, &[]).await.unwrap();
}

#[tokio::test]
async fn handover_proposes_overwrites_cancels_and_accepts() {
    let mut env = setup().await;
    env.ready().await;
    let a = env.authority.insecure_clone();
    let (b, c, stranger) = (Keypair::new(), Keypair::new(), Keypair::new());
    fund(&mut env, &[b.pubkey(), c.pubkey(), stranger.pubkey()]).await;
    assert_eq!(env.ext().await.pending_authority, Pubkey::default());

    // Propose B.
    let ix = env.propose_ix(a.pubkey(), b.pubkey());
    env.send(&[ix], &[&a]).await.unwrap();
    assert_eq!(env.ext().await.pending_authority, b.pubkey());
    assert_eq!(env.market().await.authority, a.pubkey(), "nothing changes until step 2");

    // Overwrite with C: B can no longer accept.
    let ix = env.propose_ix(a.pubkey(), c.pubkey());
    env.send(&[ix], &[&a]).await.unwrap();
    assert_eq!(env.ext().await.pending_authority, c.pubkey());
    let ix = env.accept_ix(b.pubkey());
    let e = env.send(&[ix], &[&b]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::NotPendingMarketAuthority));

    // Cancel: propose the default key. Nobody can accept afterwards.
    let ix = env.propose_ix(a.pubkey(), Pubkey::default());
    env.send(&[ix], &[&a]).await.unwrap();
    assert_eq!(env.ext().await.pending_authority, Pubkey::default());
    let ix = env.accept_ix(c.pubkey());
    let e = env.send(&[ix], &[&c]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::NotPendingMarketAuthority));
    let ix = env.accept_ix(stranger.pubkey());
    let e = env.send(&[ix], &[&stranger]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::NotPendingMarketAuthority));

    // Propose C again, then C accepts.
    let ix = env.propose_ix(a.pubkey(), c.pubkey());
    env.send(&[ix], &[&a]).await.unwrap();
    let ext_before = env.ext_key();
    let acc = env.ctx.banks_client.get_account(ext_before).await.unwrap().unwrap();
    assert_eq!(acc.data.len(), 8 + 1672, "extension size unchanged");
    let ix = env.accept_ix(c.pubkey());
    env.send(&[ix], &[&c]).await.unwrap();
    assert_eq!(env.market().await.authority, c.pubkey());
    assert_eq!(env.ext().await.pending_authority, Pubkey::default(), "proposal cleared");

    // The new authority can set_params; the old one and a stranger cannot.
    let ix = env.set_params_ix(c.pubkey());
    env.send(&[ix], &[&c]).await.unwrap();
    let ix = env.set_params_ix(a.pubkey());
    let e = env.send(&[ix], &[&a]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::Unauthorized));
    // The old authority cannot propose again either.
    let ix = env.propose_ix(a.pubkey(), a.pubkey());
    let e = env.send(&[ix], &[&a]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::Unauthorized));
    // A replayed accept fails: the proposal is gone.
    let ix = env.accept_ix(c.pubkey());
    assert!(env.send(&[ix], &[&c]).await.is_err());
}

#[tokio::test]
async fn handover_rejects_unauthorized_propose_and_wrong_acceptor() {
    let mut env = setup().await;
    env.ready().await;
    let a = env.authority.insecure_clone();
    let (b, stranger) = (Keypair::new(), Keypair::new());
    fund(&mut env, &[b.pubkey(), stranger.pubkey()]).await;

    // A stranger signing as the authority cannot propose.
    let ix = env.propose_ix(stranger.pubkey(), stranger.pubkey());
    let e = env.send(&[ix], &[&stranger]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::Unauthorized));
    assert_eq!(env.ext().await.pending_authority, Pubkey::default());

    let ix = env.propose_ix(a.pubkey(), b.pubkey());
    env.send(&[ix], &[&a]).await.unwrap();
    // Neither a stranger nor the current authority can accept on B's behalf.
    let ix = env.accept_ix(stranger.pubkey());
    let e = env.send(&[ix], &[&stranger]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::NotPendingMarketAuthority));
    let ix = env.accept_ix(a.pubkey());
    let e = env.send(&[ix], &[&a]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::NotPendingMarketAuthority));
    assert_eq!(env.market().await.authority, a.pubkey());
    // The current authority still controls the market while the proposal waits.
    let ix = env.set_params_ix(a.pubkey());
    env.send(&[ix], &[&a]).await.unwrap();
    let ix = env.accept_ix(b.pubkey());
    env.send(&[ix], &[&b]).await.unwrap();
    assert_eq!(env.market().await.authority, b.pubkey());
}

#[tokio::test]
async fn paused_market_refuses_request_open_only_and_resumes_after_unpause() {
    let mut env = setup().await;
    env.ready().await;
    let a = env.authority.insecure_clone();
    let o = env.owner.insecure_clone();
    let f = open_fixture("open_long_ok");
    // Account 1 requested, still pending when the market is paused.
    env.request(1, &f, TIER).await.unwrap();
    let version = env.market().await.params_version;

    // Only the authority can pause.
    let ix = env.pause_ix(o.pubkey(), true);
    let e = env.send(&[ix], &[&o]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::Unauthorized));
    let ix = env.pause_ix(a.pubkey(), true);
    env.send(&[ix], &[&a]).await.unwrap();
    assert!(env.ext().await.paused);
    assert_eq!(env.market().await.params_version, version, "pausing does not bump params_version");

    // request_open is refused (checked before the proof).
    let e = env.request(3, &f, TIER).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::MarketPaused));

    // The pending open made before the pause still fills.
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64).await;
    env.fill(1).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Open);

    // refresh works while paused.
    env.advance_clock(600).await;
    env.warp(1).await;
    env.set_mark(TEST_MARK_Q64).await;
    let r = refresh_fixture();
    env.refresh(1, &o, &r).await.unwrap();
    assert_eq!(env.account(1).await.seq, 2);

    // request_close and fill_close work while paused.
    env.request_close(1, &o).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::PendingClose);
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64).await;
    env.fill_close(1).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Closed);

    // Still paused: no new opens.
    let e = env.request(3, &f, TIER).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::MarketPaused));

    // Unpause.
    let ix = env.pause_ix(a.pubkey(), false);
    env.send(&[ix], &[&a]).await.unwrap();
    assert!(!env.ext().await.paused);
    assert_eq!(env.market().await.params_version, version);
}

#[tokio::test]
async fn settle_and_forfeit_keep_working_while_paused() {
    let mut env = setup().await;
    env.closed_at(TEST_MARK_Q64 * 11_000 / 10_000).await;
    let a = env.authority.insecure_clone();
    let o = env.owner.insecure_clone();
    let ix = env.pause_ix(a.pubkey(), true);
    env.send(&[ix], &[&a]).await.unwrap();
    let (p, proof) = settle_fixture("settle_win");
    env.settle(1, &o, env.owner_usdc, p, proof).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Done);

    // Forfeit while paused, on a fresh market.
    let mut env = setup().await;
    let since = env.open_and_out_of_range().await;
    let a = env.authority.insecure_clone();
    let ix = env.pause_ix(a.pubkey(), true);
    env.send(&[ix], &[&a]).await.unwrap();
    let lo = env.account(1).await.lo;
    let grace = env.market().await.grace_slots;
    env.observe_until(since + grace, lo - 1).await;
    env.forfeit(1).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Forfeited);
}

#[tokio::test]
async fn request_open_works_again_after_unpausing() {
    let mut env = setup().await;
    env.ready().await;
    let a = env.authority.insecure_clone();
    let f = open_fixture("open_long_ok");
    let ix = env.pause_ix(a.pubkey(), true);
    env.send(&[ix], &[&a]).await.unwrap();
    let e = env.request(1, &f, TIER).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::MarketPaused));
    let ix = env.pause_ix(a.pubkey(), false);
    env.send(&[ix], &[&a]).await.unwrap();
    env.warp(1).await;
    env.request(1, &f, TIER).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::PendingOpen);
    // Pausing again still lets that pending open be refunded or filled by fill_open.
    let ix = env.pause_ix(a.pubkey(), true);
    env.send(&[ix], &[&a]).await.unwrap();
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64).await;
    env.fill(1).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Open);
}
