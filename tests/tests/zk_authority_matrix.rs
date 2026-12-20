//! CR-04 / CR-05, every authority instruction at once: after a market authority handover the old key is refused by each
//! instruction the authority controls and the new key passes the authority check on each; a pause set before the handover
//! survives it and only the new authority can lift it; a proposal on one market cannot be accepted on another.
//! Run: cd tests && cargo test --test zk_authority_matrix

mod zk_common;
use zk_common::*;

use anchor_lang::{InstructionData, ToAccountMetas};
use solana_program_test::BanksClientError;
use solana_sdk::instruction::{Instruction, InstructionError};
use solana_sdk::pubkey::Pubkey;
use solana_sdk::signature::{Keypair, Signer};
use solana_sdk::transaction::TransactionError;

use ringside_zk_perps as zk;
use zk::testing::{test_params, TEST_MARK_Q64};
use zk::ZkError;

/// The custom program error of a failed transaction, if it failed with one.
fn custom(r: Result<(), BanksClientError>) -> Option<u32> {
    match r {
        Ok(()) => None,
        Err(e) => match e.unwrap() {
            TransactionError::InstructionError(_, InstructionError::Custom(c)) => Some(c),
            other => panic!("expected a custom program error, got {other:?}"),
        },
    }
}

impl Env {
    fn accept_ix_on(&self, new_authority: Pubkey, market: Pubkey, ext: Pubkey) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::AcceptMarketAuthority { new_authority, market, ext }.to_account_metas(None),
            data: zk::instruction::AcceptMarketAuthority {}.data(),
        }
    }

    fn lp_withdraw_ix(&self, authority: Pubkey, destination: Pubkey, amount: u64) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::LpWithdraw { authority, market: self.market, ext: self.ext_key(), vault: self.vault, destination, token_program: spl_token::ID }
                .to_account_metas(None),
            data: zk::instruction::LpWithdraw { amount }.data(),
        }
    }

    /// Each instruction the market authority controls, signed by `who` (lp_withdraw pays into `dest`).
    fn authority_calls(&self, who: Pubkey, dest: Pubkey) -> Vec<(&'static str, Instruction)> {
        vec![
            ("set_mark", self.authority_ix(who, zk::instruction::SetMark { mark_q64: TEST_MARK_Q64 }.data())),
            ("set_params", self.authority_ix(who, zk::instruction::SetParams { params: test_params() }.data())),
            ("set_paused", self.authority_ix(who, zk::instruction::SetPaused { paused: false }.data())),
            ("propose_market_authority", self.authority_ix(who, zk::instruction::ProposeMarketAuthority { new_authority: Pubkey::default() }.data())),
            ("propose_insurance_sweep", self.authority_ix(who, zk::instruction::ProposeInsuranceSweep { amount: 1 }.data())),
            ("cancel_insurance_sweep", self.authority_ix(who, zk::instruction::CancelInsuranceSweep {}.data())),
            ("execute_insurance_sweep", self.authority_ix(who, zk::instruction::ExecuteInsuranceSweep {}.data())),
            ("lp_withdraw", self.lp_withdraw_ix(who, dest, 1)),
        ]
    }

    async fn hand_over(&mut self, to: &Keypair) {
        let a = self.authority.insecure_clone();
        let ix = self.authority_ix(a.pubkey(), zk::instruction::ProposeMarketAuthority { new_authority: to.pubkey() }.data());
        self.send(&[ix], &[&a]).await.unwrap();
        let ix = self.accept_ix_on(to.pubkey(), self.market, self.ext_key());
        self.send(&[ix], &[to]).await.unwrap();
        assert_eq!(self.market().await.authority, to.pubkey());
    }

    async fn funded(&mut self) -> (Keypair, Pubkey) {
        let k = Keypair::new();
        let payer = self.ctx.payer.insecure_clone();
        self.send(&[solana_sdk::system_instruction::transfer(&payer.pubkey(), &k.pubkey(), SOL)], &[]).await.unwrap();
        let dest = Pubkey::new_unique();
        self.ctx.set_account(&dest, &packed_token(k.pubkey(), 0).into());
        (k, dest)
    }
}

#[tokio::test]
async fn after_a_handover_the_old_key_is_refused_everywhere_and_the_new_key_passes_the_authority_check() {
    let mut env = setup().await;
    env.ready().await;
    let old = env.authority.insecure_clone();
    let old_dest = Pubkey::new_unique();
    env.ctx.set_account(&old_dest, &packed_token(old.pubkey(), 0).into());
    let (new, new_dest) = env.funded().await;
    env.hand_over(&new).await;

    for (name, ix) in env.authority_calls(old.pubkey(), old_dest) {
        env.warp(1).await;
        let got = custom(env.send(&[ix], &[&old]).await);
        assert_eq!(got, Some(code(ZkError::Unauthorized)), "{name}: the old authority must be refused");
    }
    for (name, ix) in env.authority_calls(new.pubkey(), new_dest) {
        env.warp(1).await;
        // The call may still fail for its own reasons (no sweep pending, nothing to withdraw yet), never on authority.
        let got = custom(env.send(&[ix], &[&new]).await);
        assert_ne!(got, Some(code(ZkError::Unauthorized)), "{name}: the new authority must pass the authority check");
    }
    assert_eq!(env.token_balance(old_dest).await, 0, "the old authority withdrew nothing");
}

#[tokio::test]
async fn a_pause_survives_the_handover_and_only_the_new_authority_lifts_it() {
    let mut env = setup().await;
    env.ready().await;
    let old = env.authority.insecure_clone();
    let ix = env.authority_ix(old.pubkey(), zk::instruction::SetPaused { paused: true }.data());
    env.send(&[ix], &[&old]).await.unwrap();
    let (new, _) = env.funded().await;
    env.hand_over(&new).await;
    assert!(env.ext().await.paused, "the pause is not cleared by a handover");

    let ix = env.authority_ix(old.pubkey(), zk::instruction::SetPaused { paused: false }.data());
    assert_eq!(custom(env.send(&[ix], &[&old]).await), Some(code(ZkError::Unauthorized)));
    assert!(env.ext().await.paused);
    let ix = env.authority_ix(new.pubkey(), zk::instruction::SetPaused { paused: false }.data());
    env.send(&[ix], &[&new]).await.unwrap();
    assert!(!env.ext().await.paused);
}

#[tokio::test]
async fn a_proposal_on_one_market_cannot_be_accepted_on_another() {
    let mut env = setup().await;
    env.ready().await;
    let a = env.authority.insecure_clone();
    // A second market with the same authority, and its extension.
    let (m1, v1, ext1) = (env.market, env.vault, env.ext_key());
    let second = 2u32;
    let market2 = Pubkey::find_program_address(&[zk::ZK_MARKET_SEED, &second.to_le_bytes()], &zk::ID).0;
    env.market = market2;
    env.vault = Pubkey::find_program_address(&[zk::ZK_VAULT_SEED, market2.as_ref()], &zk::ID).0;
    let ext2 = env.ext_key();
    let (init, init_ext) = (env.init_ix_with(second, test_params(), a.pubkey(), a.pubkey()), env.init_ext_ix());
    env.send(&[init, init_ext], &[&a]).await.unwrap();
    (env.market, env.vault) = (m1, v1);
    assert_eq!(env.ext_key(), ext1);

    // Propose B on market 1 only.
    let (b, _) = env.funded().await;
    let ix = env.authority_ix(a.pubkey(), zk::instruction::ProposeMarketAuthority { new_authority: b.pubkey() }.data());
    env.send(&[ix], &[&a]).await.unwrap();

    // B cannot take market 2: its own extension has no proposal, and market 1's extension does not belong to it.
    let ix = env.accept_ix_on(b.pubkey(), market2, ext2);
    assert_eq!(custom(env.send(&[ix], &[&b]).await), Some(code(ZkError::NotPendingMarketAuthority)));
    let ix = env.accept_ix_on(b.pubkey(), market2, env.ext_key());
    assert!(env.send(&[ix], &[&b]).await.is_err(), "another market's extension is refused");
    env.market = market2;
    assert_eq!(env.market().await.authority, a.pubkey());
    env.market = m1;
    // On market 1 the proposal still works.
    let ix = env.accept_ix_on(b.pubkey(), env.market, env.ext_key());
    env.send(&[ix], &[&b]).await.unwrap();
    assert_eq!(env.market().await.authority, b.pubkey());
}
