//! Positions opened under an earlier proof version (`vk::PROOF_VERSION`). After an upgrade that retires their proofs they are
//! "outdated": every instruction that needs a proof or runs a deadline refuses them, and `refund_outdated` returns the owner's
//! collateral with no profit or loss. An upgrade is simulated by rewriting the stored version.
//! Run: cd tests && cargo test --test zk_proof_version

mod zk_common;
use zk_common::*;

use anchor_lang::{InstructionData, ToAccountMetas};
use solana_program_test::BanksClientError;
use solana_sdk::{
    account::Account,
    compute_budget::ComputeBudgetInstruction,
    instruction::Instruction,
    pubkey::Pubkey,
    signature::{Keypair, Signer},
    system_instruction, system_program,
};

use ringside_zk_perps as zk;
use zk::testing::TEST_MARK_Q64;
use zk::{Status, ZkError, KEYS_FINGERPRINT, PROOF_VERSION};

const LIVE: [Status; 5] = [Status::PendingOpen, Status::Open, Status::PendingClose, Status::Closed, Status::Forfeited];
/// 10% of the 1,000 USDC tier.
const PENALTY: u64 = 100 * USDC;

/// A market with account 1 (the 1,000 USDC tier) in `status`, under the current proof version.
async fn env_at(status: Status) -> Env {
    let mut env = setup().await;
    match status {
        Status::PendingOpen => {
            env.ready().await;
            env.request(1, &open_fixture("open_long_ok"), TIER).await.unwrap();
        }
        Status::Open => env.open_for_refresh().await,
        Status::PendingClose => {
            env.open_for_refresh().await;
            let o = env.owner.insecure_clone();
            env.request_close(1, &o).await.unwrap();
        }
        Status::Closed => env.closed_at(settle_mark()).await,
        Status::Forfeited => {
            let since = env.open_and_out_of_range().await;
            let lo = env.account(1).await.lo;
            env.observe_until(since + 300, lo - 1).await;
            env.forfeit(1).await.unwrap();
        }
        Status::Done => {
            env.ready().await;
            env.request_then_leave_band().await;
            env.fill(1).await.unwrap();
        }
    }
    assert_eq!(env.account(1).await.status, status);
    env.assert_ledger().await;
    env
}

async fn outdated_at(status: Status) -> Env {
    let mut env = env_at(status).await;
    env.make_outdated(1).await;
    env
}

/// The two ways an upgrade retires proofs while the other mark stays the same: other keys under the same number (two branches both
/// counted to it), and a new number for the same keys (the public inputs changed).
#[derive(Clone, Copy, Debug)]
enum Retired {
    OtherKeys,
    OtherVersion,
}
const RETIRED: [Retired; 2] = [Retired::OtherKeys, Retired::OtherVersion];

async fn retired_at(status: Status, how: Retired) -> Env {
    let mut env = env_at(status).await;
    env.force_account(1, |a| match how {
        Retired::OtherKeys => a.keys_fingerprint[7] ^= 1,
        Retired::OtherVersion => a.proof_version += 1,
    })
    .await;
    env
}

/// The close mark the `settle_win` fixture was proved for.
fn settle_mark() -> u128 {
    TEST_MARK_Q64 * 11_000 / 10_000
}

async fn funded_key(env: &mut Env) -> Keypair {
    let k = Keypair::new();
    let payer = env.ctx.payer.insecure_clone();
    env.send(&[system_instruction::transfer(&payer.pubkey(), &k.pubkey(), SOL)], &[]).await.unwrap();
    k
}

async fn now(env: &mut Env) -> i64 {
    env.ctx.banks_client.get_sysvar::<solana_sdk::clock::Clock>().await.unwrap().unix_timestamp
}

/// A new slot (so a new blockhash) with the wall clock unchanged.
async fn tick(env: &mut Env) {
    let ts = now(env).await;
    env.warp(1).await;
    env.set_ts(ts).await;
}

/// Everything a refused instruction must leave alone: the market, its extension, the account, the vault and the owner's tokens.
async fn snapshot(env: &mut Env) -> Vec<Option<Vec<u8>>> {
    let claim = env.claim_key(&env.owner.pubkey());
    let mut out = Vec::new();
    for k in [env.market, env.ext_key(), env.account_key(1), env.vault, env.owner_usdc, env.authority_usdc, claim] {
        out.push(env.ctx.banks_client.get_account(k).await.unwrap().map(|a| a.data));
    }
    out
}

fn refresher_key(env: &Env) -> Pubkey {
    Pubkey::find_program_address(&[b"zkrefresher", env.account_key(1).as_ref()], &zk::ID).0
}

fn set_refresher_ix(env: &Env, refresher: Pubkey, account_created_slot: u64) -> Instruction {
    Instruction {
        program_id: zk::ID,
        accounts: zk::accounts::SetRefresher {
            owner: env.owner.pubkey(),
            account: env.account_key(1),
            refresher_entry: refresher_key(env),
            system_program: system_program::ID,
        }
        .to_account_metas(None),
        data: zk::instruction::SetRefresher { refresher, account_created_slot }.data(),
    }
}

fn refresh_delegated_ix(env: &Env, delegate: Pubkey) -> Instruction {
    let f = refresh_fixture();
    Instruction {
        program_id: zk::ID,
        accounts: zk::accounts::RefreshDelegated {
            refresher: delegate,
            market: env.market,
            account: env.account_key(1),
            refresher_entry: refresher_key(env),
        }
        .to_account_metas(None),
        data: zk::instruction::RefreshDelegated { lo: f.lo, hi: f.hi, i_proof: f.i_now, proof: f.proof }.data(),
    }
}

/// Puts a delegate entry for account 1 in place, as an earlier `set_refresher` would have left it.
async fn plant_delegate(env: &mut Env, delegate: Pubkey) {
    use anchor_lang::AccountSerialize;
    let (key, bump) = Pubkey::find_program_address(&[b"zkrefresher", env.account_key(1).as_ref()], &zk::ID);
    let e = zk::ZkRefresher {
        account: env.account_key(1),
        owner: env.owner.pubkey(),
        refresher: delegate,
        commitment: env.account(1).await.commitment,
        bump,
        account_created_slot: env.life(1).await,
        _reserved: [0; 32],
    };
    let mut data = Vec::new();
    e.try_serialize(&mut data).unwrap();
    env.ctx.set_account(&key, &Account { lamports: SOL, data, owner: zk::ID, ..Account::default() }.into());
}

#[tokio::test]
async fn new_positions_carry_the_current_proof_version() {
    let mut env = env_at(Status::PendingOpen).await;
    assert_ne!(PROOF_VERSION, 0, "0 is never a version");
    let key = env.account_key(1);
    let data = env.ctx.banks_client.get_account(key).await.unwrap().unwrap().data;
    assert_eq!(data.len(), 563);
    assert_eq!(data[435], PROOF_VERSION);
    assert_eq!(data[436..444], KEYS_FINGERPRINT);
    assert_eq!(data[444..484], [0u8; 40], "no opener");
    assert_eq!(data[492..563], [0u8; 71]);
    // The fill keeps it.
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64).await;
    env.fill(1).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.proof_version, a.keys_fingerprint, a._reserved), (Status::Open, PROOF_VERSION, KEYS_FINGERPRINT, [0u8; 71]));
}

/// Every instruction of the refusal table, on an outdated account in every status: `ProofOutdated`, with nothing changed. The
/// proofs are the ones that would verify in the matching status, so only the version stands in the way.
#[tokio::test]
async fn outdated_account_refuses_every_proof_and_timing_instruction() {
    let (win, settle_proof) = settle_fixture("settle_win");
    let rf = refresh_fixture();
    for (status, how) in LIVE.into_iter().chain([Status::Done]).flat_map(|s| RETIRED.map(|how| (s, how))) {
        let mut env = retired_at(status, how).await;
        let (o, a) = (env.owner.insecure_clone(), env.authority.insecure_clone());
        let (delegate, none) = (Keypair::new(), Keypair::new().pubkey());
        let life = env.life(1).await;
        let set = set_refresher_ix(&env, none, life);
        let calls: Vec<(&str, Instruction, Vec<&Keypair>)> = vec![
            ("set_refresher", set, vec![&o]),
            ("refresh", env.refresh_ix(1, o.pubkey(), rf.lo, rf.hi, rf.i_now, rf.proof), vec![&o]),
            ("refresh_delegated", refresh_delegated_ix(&env, delegate.pubkey()), vec![&delegate]),
            ("request_close", env.request_close_ix(1, o.pubkey(), life), vec![&o]),
            ("fill_close", env.fill_close_ix(1), vec![]),
            ("settle", env.settle_ix(1, o.pubkey(), env.owner_usdc, win, settle_proof), vec![&o]),
            ("mark_out_of_range", env.oor_ix(1), vec![]),
            ("observe_in_range", env.observe_in_range_ix(1), vec![]),
            ("forfeit", env.forfeit_ix(1, env.authority_usdc), vec![]),
            ("sweep_unclaimed", env.sweep_ix(1), vec![]),
            ("resolve_stuck_open", env.resolve_stuck_ix(1, a.pubkey()), vec![&a]),
        ];
        for (name, ix, signers) in calls {
            if name == "refresh_delegated" {
                plant_delegate(&mut env, delegate.pubkey()).await;
            }
            let before = snapshot(&mut env).await;
            let budget = ComputeBudgetInstruction::set_compute_unit_limit(400_000);
            let e = env.send(&[budget, ix], &signers).await.expect_err(name);
            assert_eq!(custom_err(e), code(ZkError::ProofOutdated), "{name} on {status:?}, {how:?}");
            assert_eq!(snapshot(&mut env).await, before, "{name} on {status:?} changed something");
        }
        env.assert_ledger().await;
    }
}

/// The control for the test above: the same settle and refresh go through once the version is the program's own again.
#[tokio::test]
async fn restoring_the_version_restores_the_position() {
    let mut env = outdated_at(Status::Closed).await;
    let o = env.owner.insecure_clone();
    let (p, proof) = settle_fixture("settle_win");
    let dest = env.owner_usdc;
    assert_eq!(custom_err(env.settle(1, &o, dest, p, proof).await.unwrap_err()), code(ZkError::ProofOutdated));
    env.force_account(1, |a| (a.proof_version, a.keys_fingerprint) = (PROOF_VERSION, KEYS_FINGERPRINT)).await;
    tick(&mut env).await;
    env.settle(1, &o, dest, p, proof).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Done);
    env.assert_ledger().await;

    let mut env = outdated_at(Status::Open).await;
    let o = env.owner.insecure_clone();
    env.force_account(1, |a| (a.proof_version, a.keys_fingerprint) = (PROOF_VERSION, KEYS_FINGERPRINT)).await;
    env.refresh(1, &o, &refresh_fixture()).await.unwrap();
    assert_eq!(env.account(1).await.seq, 2);
}

#[tokio::test]
async fn sweep_and_forfeit_cannot_take_outdated_escrow() {
    for (status, how) in [Status::Open, Status::PendingClose, Status::Closed, Status::Forfeited].into_iter().flat_map(|s| RETIRED.map(|how| (s, how))) {
        let mut env = retired_at(status, how).await;
        // Out of range with the grace period long over, the range expired and both windows ended.
        env.force_account(1, |a| {
            if matches!(a.status, Status::Open | Status::PendingClose) {
                (a.out_of_range_since, a.oor_price_slot, a.close_index) = (1, 1, 1);
            }
        })
        .await;
        let slot = env.slot().await;
        env.at(slot + 1_000, 1u128 << 60).await;
        env.advance_clock(400 * 86_400).await;
        let lp = env.market().await.lp_capital;
        let e = env.forfeit(1).await.unwrap_err();
        assert_eq!(custom_err(e), code(ZkError::ProofOutdated), "forfeit on {status:?}");
        let e = env.sweep(1).await.unwrap_err();
        assert_eq!(custom_err(e), code(ZkError::ProofOutdated), "sweep on {status:?}");

        let (o, before, a) = (env.owner.insecure_clone(), env.token_balance(env.owner_usdc).await, env.account(1).await);
        env.refund_outdated(1, &o).await.unwrap();
        let penalty = if status == Status::Forfeited { PENALTY } else { 0 };
        assert_eq!(env.token_balance(env.owner_usdc).await, before + a.collateral - penalty, "{status:?}");
        assert_eq!(env.market().await.lp_capital, lp);
        env.assert_ledger().await;
    }
}

#[tokio::test]
async fn outdated_pending_open_refunds_the_whole_tier() {
    // Through fill_open: at the price it would have opened at, then with no price posted at all.
    for post_mark in [true, false] {
        let mut env = outdated_at(Status::PendingOpen).await;
        let before = env.token_balance(env.owner_usdc).await;
        let m0 = env.market().await;
        let e = env.fill(1).await.unwrap_err();
        assert_eq!(custom_err(e), code(ZkError::FillTooEarly));
        env.warp(10).await;
        if post_mark {
            env.set_mark(TEST_MARK_Q64).await;
        }
        env.fill(1).await.unwrap();
        let (a, m) = (env.account(1).await, env.market().await);
        assert_eq!((a.status, a.entry_q64, a.close_mark_q64), (Status::Done, 0, 0), "never opens");
        assert_eq!(env.token_balance(env.owner_usdc).await, before + 1_000 * USDC, "whole tier, fee included");
        assert_eq!((m.insurance, m.lp_capital, m.open_accounts), (m0.insurance, m0.lp_capital, 0));
        env.assert_ledger().await;
    }
    // Through refund_outdated: by a stranger, in the very next slot.
    let mut env = outdated_at(Status::PendingOpen).await;
    let before = env.token_balance(env.owner_usdc).await;
    let stranger = funded_key(&mut env).await;
    env.refund_outdated(1, &stranger).await.unwrap();
    assert_eq!(env.token_balance(env.owner_usdc).await, before + 1_000 * USDC);
    assert_eq!(env.account(1).await.status, Status::Done);
    env.assert_ledger().await;
}

/// On the other price sources too: no price account is passed, and the legacy rule keeps no fee.
#[tokio::test]
async fn outdated_pending_open_needs_no_price_on_any_source() {
    for source in [zk::PriceSource::Pyth([7; 32]), zk::PriceSource::PerpsMarket(Pubkey::new_unique())] {
        let mut env = outdated_at(Status::PendingOpen).await;
        env.force_price_source(source).await;
        let (before, insurance) = (env.token_balance(env.owner_usdc).await, env.market().await.insurance);
        env.warp(5_000).await;
        env.fill(1).await.unwrap();
        assert_eq!(env.token_balance(env.owner_usdc).await, before + 1_000 * USDC, "{source:?}");
        assert_eq!(env.market().await.insurance, insurance);
        env.assert_ledger().await;
    }
}

#[tokio::test]
async fn owner_refund_amount_by_status() {
    for status in LIVE {
        let mut env = outdated_at(status).await;
        let o = env.owner.insecure_clone();
        let (a0, m0, vault0) = (env.account(1).await, env.market().await, env.token_balance(env.vault).await);
        let before = env.token_balance(env.owner_usdc).await;
        assert_eq!((a0.collateral, a0.open_fee_paid), (999 * USDC, USDC));
        let (refund, penalty) = match status {
            Status::PendingOpen => (1_000 * USDC, 0),
            Status::Forfeited => (999 * USDC - PENALTY, PENALTY),
            _ => (999 * USDC, 0),
        };
        env.refund_outdated(1, &o).await.unwrap();

        let (a, m) = (env.account(1).await, env.market().await);
        assert_eq!(env.token_balance(env.owner_usdc).await - before, refund, "{status:?}");
        assert_eq!(vault0 - env.token_balance(env.vault).await, refund, "{status:?}");
        assert_eq!((a.status, a.close_mark_q64), (Status::Done, 0), "{status:?}");
        assert_eq!(m.lp_capital, m0.lp_capital, "{status:?}: the LP neither pays nor gains");
        assert_eq!(m.insurance, m0.insurance + penalty, "{status:?}");
        assert_eq!((m.open_accounts, m.liable_accounts, m.liable_tier_total, m.liable_payout_total), (0, 0, 0, 0), "{status:?}");
        env.assert_ledger().await;

        // The rent comes back as usual, and the address can be used again, now under the current version.
        let life = env.life(1).await;
        let ix = env.close_account_ix(1, o.pubkey(), life);
        env.send(&[ix], &[&o]).await.unwrap();
        env.warp(1).await;
        env.set_mark(TEST_MARK_Q64).await;
        env.request(1, &open_fixture("open_long_ok"), TIER).await.unwrap();
        assert_eq!(env.account(1).await.proof_version, PROOF_VERSION);
        env.assert_ledger().await;
    }
}

/// A forfeit with the ZKP-02 relief recorded no penalty, so the refund takes none; a 100% penalty leaves nothing to pay out.
#[tokio::test]
async fn forfeited_refund_takes_exactly_the_recorded_penalty() {
    for (bps, penalty) in [(0u16, 0u64), (1, 100_000), (9_990, 999 * USDC), (10_000, 999 * USDC)] {
        let mut env = outdated_at(Status::Forfeited).await;
        env.force_account(1, |a| a.forfeit_penalty_bps = bps).await;
        let (o, before, m0) = (env.owner.insecure_clone(), env.token_balance(env.owner_usdc).await, env.market().await);
        env.refund_outdated(1, &o).await.unwrap();
        assert_eq!(env.token_balance(env.owner_usdc).await, before + 999 * USDC - penalty, "{bps} bps");
        assert_eq!(env.market().await.insurance, m0.insurance + penalty, "{bps} bps");
        env.assert_ledger().await;
    }
}

#[tokio::test]
async fn stranger_cannot_refund_early_and_never_receives_funds() {
    for status in [Status::Open, Status::PendingClose, Status::Closed, Status::Forfeited] {
        for long_claim in [false, true] {
            let mut env = outdated_at(status).await;
            if long_claim {
                // The later of the two windows counts for a close, whichever it is; only the claim window for a forfeit.
                env.force_account(1, |a| (a.claim_window_secs, a.settle_window_secs) = (a.settle_window_secs, a.claim_window_secs)).await;
            }
            let a = env.account(1).await;
            let deadline = match status {
                Status::Open => a.range_expiry + a.claim_window_secs,
                // The owner's own window to claim, and no longer.
                Status::Forfeited => a.closed_ts + a.claim_window_secs,
                _ => a.closed_ts + a.settle_window_secs.max(a.claim_window_secs),
            };
            let stranger = funded_key(&mut env).await;
            let theirs = Pubkey::new_unique();
            env.ctx.set_account(&theirs, &packed_token(stranger.pubkey(), 0).into());
            let before = env.token_balance(env.owner_usdc).await;

            // The market authority is a stranger here like anyone else.
            let authority = env.authority.insecure_clone();
            for ts in [now(&mut env).await, deadline] {
                env.set_ts(ts).await;
                for who in [&stranger, &authority] {
                    let snap = snapshot(&mut env).await;
                    let e = env.refund_outdated(1, who).await.unwrap_err();
                    assert_eq!(custom_err(e), code(ZkError::ClaimWindowOpen), "{status:?}");
                    assert_eq!(snapshot(&mut env).await, snap);
                }
                tick(&mut env).await;
            }

            env.set_ts(deadline + 1).await;
            // Not into the stranger's account, nor the vault, nor a claim account that is not the owner's.
            for bad in [theirs, env.vault, env.claim_key(&stranger.pubkey())] {
                let mut ix = env.refund_outdated_ix(1, stranger.pubkey());
                env.redirect_owner_usdc(&mut ix, bad);
                let e = env.send(&[ix], &[&stranger]).await.unwrap_err();
                assert_eq!(custom_err(e), code(ZkError::RefundAccountNotOwners));
            }
            let (right, wrong) = (env.claim_key(&env.owner.pubkey()), env.claim_key(&stranger.pubkey()));
            let mut ix = env.refund_outdated_ix(1, stranger.pubkey());
            ix.accounts.iter_mut().filter(|m| m.pubkey == right).for_each(|m| m.pubkey = wrong);
            let e = env.send(&[ix], &[&stranger]).await.unwrap_err();
            assert_eq!(custom_err(e), anchor_lang::error::ErrorCode::ConstraintSeeds as u32);

            env.refund_outdated(1, &stranger).await.unwrap();
            let penalty = if status == Status::Forfeited { PENALTY } else { 0 };
            assert_eq!(env.token_balance(env.owner_usdc).await, before + a.collateral - penalty, "{status:?}");
            assert_eq!(env.token_balance(theirs).await, 0);
            env.assert_ledger().await;
        }
    }
}

#[tokio::test]
async fn refund_twice_is_refused() {
    for status in LIVE {
        let mut env = outdated_at(status).await;
        let o = env.owner.insecure_clone();
        env.refund_outdated(1, &o).await.unwrap();
        tick(&mut env).await;
        let snap = snapshot(&mut env).await;
        let e = env.refund_outdated(1, &o).await.unwrap_err();
        assert_eq!(custom_err(e), code(ZkError::WrongStatus), "{status:?}");
        // Nor through the other ways out of a position.
        env.warp(400).await;
        let e = env.fill(1).await.unwrap_err();
        assert_eq!(custom_err(e), code(ZkError::WrongStatus), "{status:?}");
        env.advance_clock(400 * 86_400).await;
        assert!(env.sweep(1).await.is_err());
        assert_eq!(snapshot(&mut env).await, snap, "{status:?}");
    }
}

#[tokio::test]
async fn current_position_cannot_be_refunded() {
    for status in LIVE.into_iter().chain([Status::Done]) {
        let mut env = env_at(status).await;
        let o = env.owner.insecure_clone();
        let stranger = funded_key(&mut env).await;
        for wait in [0, 400 * 86_400] {
            env.advance_clock(wait).await;
            tick(&mut env).await;
            for who in [&o, &stranger] {
                let snap = snapshot(&mut env).await;
                let e = env.refund_outdated(1, who).await.unwrap_err();
                assert_eq!(custom_err(e), code(ZkError::ProofNotOutdated), "{status:?}");
                assert_eq!(snapshot(&mut env).await, snap);
            }
        }
    }
}

/// Outdated means "another version", not "an older one": a build put back after a bad upgrade refunds what the newer one opened.
#[tokio::test]
async fn a_later_version_is_outdated_too() {
    let mut env = env_at(Status::Open).await;
    env.force_account(1, |a| a.proof_version = PROOF_VERSION + 1).await;
    let o = env.owner.insecure_clone();
    let e = env.request_close(1, &o).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::ProofOutdated));
    env.refund_outdated(1, &o).await.unwrap();
    env.assert_ledger().await;
}

#[tokio::test]
async fn refund_goes_to_claim_when_owner_account_is_frozen() {
    for closed in [false, true] {
        for status in LIVE {
            let mut env = outdated_at(status).await;
            let (o, usdc, a) = (env.owner.insecure_clone(), env.owner_usdc, env.account(1).await);
            let refund = match status {
                Status::PendingOpen => a.collateral + a.open_fee_paid,
                Status::Forfeited => a.collateral - PENALTY,
                _ => a.collateral,
            };
            if closed {
                env.drop_token_account(usdc).await;
            } else {
                env.freeze_token_account(usdc).await;
            }
            env.refund_outdated(1, &o).await.unwrap();
            assert_eq!(env.claim_balance(&o.pubkey()).await, Some(refund), "{status:?}");
            assert_eq!(env.account(1).await.status, Status::Done);
            env.assert_ledger().await;
            // The owner takes it from there to any account of theirs, once.
            let fresh = Pubkey::new_unique();
            env.ctx.set_account(&fresh, &packed_token(o.pubkey(), 0).into());
            let ix = env.withdraw_claim_ix(o.pubkey(), fresh);
            env.send(&[ix], &[&o]).await.unwrap();
            assert_eq!(env.token_balance(fresh).await, refund);
            env.assert_ledger().await;
        }
    }
}

/// Neither a pause nor a market authority handover, half done or complete, holds up a refund or a pending open's fill_open refund.
#[tokio::test]
async fn pause_and_handover_do_not_block_the_refund() {
    for handed_over in [false, true] {
        for status in LIVE {
            let mut env = outdated_at(status).await;
            let (a, o) = (env.authority.insecure_clone(), env.owner.insecure_clone());
            let next = funded_key(&mut env).await;
            let pause = env.authority_ix(a.pubkey(), zk::instruction::SetPaused { paused: true }.data());
            let propose = env.authority_ix(a.pubkey(), zk::instruction::ProposeMarketAuthority { new_authority: next.pubkey() }.data());
            env.send(&[pause, propose], &[&a]).await.unwrap();
            if handed_over {
                let ix = Instruction {
                    program_id: zk::ID,
                    accounts: zk::accounts::AcceptMarketAuthority { new_authority: next.pubkey(), market: env.market, ext: env.ext_key() }
                        .to_account_metas(None),
                    data: zk::instruction::AcceptMarketAuthority {}.data(),
                };
                env.send(&[ix], &[&next]).await.unwrap();
            }
            assert!(env.ext().await.paused);
            if status == Status::PendingOpen && handed_over {
                env.warp(10).await;
                env.fill(1).await.unwrap();
            } else {
                env.refund_outdated(1, &o).await.unwrap();
            }
            assert_eq!(env.account(1).await.status, Status::Done);
            env.assert_ledger().await;
        }
    }
}

/// ZKP-09: insurance lent to the reserve stays on the books through the refund and is then repaid in full from the freed capital.
#[tokio::test]
async fn an_insurance_loan_survives_the_refund_and_is_repaid() {
    let reserve = 10_000 * USDC;
    for open in [false, true] {
        let mut env = setup().await;
        env.short_market(reserve - 5 * USDC, 100 * USDC).await;
        env.request(1, &open_fixture("open_long_ok"), TIER).await.unwrap();
        if open {
            env.warp(10).await;
            env.set_mark(TEST_MARK_Q64).await;
            env.fill(1).await.unwrap();
        }
        let earned = if open { USDC } else { 0 };
        assert_eq!(env.ext().await.ins_lent, 5 * USDC);
        env.make_outdated(1).await;
        let o = env.owner.insecure_clone();
        env.refund_outdated(1, &o).await.unwrap();
        let (m, e) = (env.market().await, env.ext().await);
        assert_eq!((m.lp_capital, m.insurance, e.ins_lent), (reserve, 95 * USDC + earned, 5 * USDC), "the loan is untouched");
        env.assert_ledger().await;
        env.repay_insurance().await.unwrap();
        let (m, e) = (env.market().await, env.ext().await);
        assert_eq!((m.lp_capital, m.insurance, e.ins_lent), (reserve - 5 * USDC, 100 * USDC + earned, 0));
        env.assert_ledger().await;
    }
}

/// Outdated and current positions side by side: each refund releases its own share only, and the current one still settles.
#[tokio::test]
async fn refunds_leave_other_positions_alone() {
    let mut env = env_at(Status::Closed).await;
    // Copies of a current position at other addresses, one per status, as an upgrade would find them. (The fixtures' proofs bind
    // account 1, so the copies are written with their share of the escrow and the counters.)
    let template = env.account(1).await;
    let statuses = [Status::Open, Status::PendingClose, Status::Forfeited, Status::PendingOpen];
    for (i, status) in statuses.into_iter().enumerate() {
        let id = 2 + i as u64;
        let mut a = template.clone();
        let bump = Pubkey::find_program_address(&[b"zkacct", env.market.as_ref(), env.owner.pubkey().as_ref(), &id.to_le_bytes()], &zk::ID).1;
        (a.account_id, a.bump, a.status, a.proof_version) = (id, bump, status, 0);
        env.plant_account(id, &a).await;
        env.assert_ledger().await;
    }
    let o = env.owner.insecure_clone();
    for id in [4u64, 2, 5, 3] {
        let before = env.account(1).await;
        env.refund_outdated(id, &o).await.unwrap();
        env.assert_ledger().await;
        assert_eq!(env.account(1).await.status, before.status);
    }
    assert_eq!(env.market().await.liable_accounts, 1);
    let (p, proof) = settle_fixture("settle_win");
    let dest = env.owner_usdc;
    env.settle(1, &o, dest, p, proof).await.unwrap();
    env.assert_ledger().await;
    assert_eq!(env.market().await.liable_accounts, 0);
}

/// Another market's vault or account cannot be mixed into a refund.
#[tokio::test]
async fn refund_accounts_must_belong_together() {
    let mut env = outdated_at(Status::Open).await;
    let o = env.owner.insecure_clone();
    let good = env.refund_outdated_ix(1, o.pubkey());
    for (name, key) in [("market", env.market), ("account", env.account_key(1)), ("vault", env.vault), ("mint", mint_key())] {
        let mut ix = good.clone();
        ix.accounts.iter_mut().filter(|m| m.pubkey == key).for_each(|m| m.pubkey = env.owner_usdc);
        assert!(env.send(&[ix], &[&o]).await.is_err(), "{name}");
    }
    let mut unsigned = good.clone();
    unsigned.accounts[0].is_signer = false;
    let r: Result<(), BanksClientError> = env.send(&[unsigned], &[]).await;
    assert!(r.is_err(), "naming the owner without their signature");
    assert_eq!(env.account(1).await.status, Status::Open);
    env.send(&[good], &[&o]).await.unwrap();
}

/// Rent and the delegate entry are still the owner's to take back.
#[tokio::test]
async fn clear_refresher_and_close_account_work_as_before() {
    let mut env = outdated_at(Status::Open).await;
    let o = env.owner.insecure_clone();
    plant_delegate(&mut env, Pubkey::new_unique()).await;
    let account_created_slot = env.life(1).await;
    let ix = Instruction {
        program_id: zk::ID,
        accounts: zk::accounts::ClearRefresher { owner: o.pubkey(), refresher_entry: refresher_key(&env) }.to_account_metas(None),
        data: zk::instruction::ClearRefresher { account_created_slot }.data(),
    };
    env.send(&[ix], &[&o]).await.unwrap();
    let life = env.life(1).await;
    let ix = env.close_account_ix(1, o.pubkey(), life);
    let e = env.send(&[ix], &[&o]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::WrongStatus), "not before the refund");
    env.refund_outdated(1, &o).await.unwrap();
    tick(&mut env).await;
    let life = env.life(1).await;
    let ix = env.close_account_ix(1, o.pubkey(), life);
    env.send(&[ix], &[&o]).await.unwrap();
}
