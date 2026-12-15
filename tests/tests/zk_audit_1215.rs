//! Audit 15 Dec 2026 (report only): proof-of-concept tests for FINDINGS-zkperps.md.
//! Each test PASSES when the issue it describes is present.

mod zk_common;
use zk_common::*;

use anchor_lang::{AccountDeserialize, AccountSerialize, Discriminator, InstructionData, Space, ToAccountMetas};
use ringside_launch::{Curve, Observation};
use ringside_perps::Market as PerpsMarket;
use solana_sdk::{
    account::{Account, AccountSharedData},
    compute_budget::ComputeBudgetInstruction,
    instruction::{AccountMeta, Instruction},
    pubkey::Pubkey,
    signature::{Keypair, Signer},
    system_program,
};
use ringside_zk_perps as zk;
use zk::testing::{test_params, TEST_MARKET_ID, TEST_MARK_Q64};
use zk::{PriceSource, Status, ZkError};

const A: u128 = TEST_MARK_Q64;

// ---------- session helpers (copied from zk_session.rs, which keeps them private) ----------

fn session_key_of(owner: &Pubkey, key: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"zksess", owner.as_ref(), key.as_ref()], &zk::ID).0
}
fn float_key_of(session: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"zksessfloat", session.as_ref()], &zk::ID).0
}
async fn funded(env: &mut Env) -> Keypair {
    let k = Keypair::new();
    let payer = env.ctx.payer.pubkey();
    env.send(&[solana_sdk::system_instruction::transfer(&payer, &k.pubkey(), 10 * SOL)], &[]).await.unwrap();
    k
}

/// The owner creates a session for a new key, listing only "markets" and a 1 USDC float.
async fn tiny_session(env: &mut Env, markets: Vec<Pubkey>) -> Keypair {
    let key = funded(env).await;
    let expiry = env.slot().await + 10_000;
    let o = env.owner.insecure_clone();
    let session = session_key_of(&o.pubkey(), &key.pubkey());
    let ix = Instruction {
        program_id: zk::ID,
        accounts: zk::accounts::CreateSession {
            owner: o.pubkey(),
            session,
            mint: mint_key(),
            float_account: float_key_of(&session),
            owner_usdc: env.owner_usdc,
            token_program: spl_token::ID,
            system_program: system_program::ID,
        }
        .to_account_metas(None),
        data: zk::instruction::CreateSession { session_key: key.pubkey(), markets, max_tier_index: 0, max_opens: 1, expiry_slot: expiry, float: USDC }
            .data(),
    };
    env.send(&[ix], &[&o]).await.unwrap();
    key
}

fn session_close_ix(env: &Env, key: Pubkey, id: u64) -> Instruction {
    Instruction {
        program_id: zk::ID,
        accounts: zk::accounts::SessionPosition {
            session_key: key,
            session: session_key_of(&env.owner.pubkey(), &key),
            market: env.market,
            account: env.account_key(id),
        }
        .to_account_metas(None),
        data: zk::instruction::RequestCloseSession {}.data(),
    }
}

// ---------- ZKP-03: a session scoped to another market, with a 1 USDC float, closes the owner's big position ----------

#[tokio::test]
async fn zkp03_session_for_another_market_closes_owner_position_and_it_can_be_swept() {
    let mut env = setup().await;
    // Account 1: opened by the OWNER (not the session) with the 1,000 USDC tier, filled, open.
    env.open_for_refresh().await;
    let collateral = env.account(1).await.collateral;

    // The owner hands an app a session that may open only on some OTHER market, tier 0, once, with a 1 USDC float.
    let other_market = Pubkey::new_unique();
    let key = tiny_session(&mut env, vec![other_market]).await;

    // The leaked key asks to close the owner's 1,000 USDC position on THIS market: accepted.
    let ix = session_close_ix(&env, key.pubkey(), 1);
    env.send(&[ix], &[&key]).await.expect("session key closes a position outside its market list");
    assert_eq!(env.account(1).await.status, Status::PendingClose);

    // The owner can no longer refresh (only Open positions refresh) and there is no way back to Open.
    let o = env.owner.insecure_clone();
    let f = refresh_fixture();
    let r = env.refresh(1, &o, &f).await;
    assert_eq!(custom_err(r.unwrap_err()), code(ZkError::WrongStatus));

    // A keeper fills the close; if the owner (offline: that is why they use a session) does not settle within the settle window,
    // anyone sweeps the whole escrow (and any winnings) to the LP.
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64).await;
    env.fill_close(1).await.unwrap();
    let lp_before = env.market().await.lp_capital;
    env.advance_clock(test_params().settle_window_secs + 1).await;
    env.sweep(1).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Done);
    assert_eq!(env.market().await.lp_capital, lp_before + collateral, "owner's 999 USDC went to the LP, far above the 1 USDC float");
}

// ---------- launch-market helpers (copied from zk_launch_fill.rs) ----------

struct Launch {
    perps: Pubkey,
    curve: Pubkey,
}
fn zeroed<T: AccountDeserialize + Discriminator>(space: usize) -> T {
    let mut d = T::DISCRIMINATOR.to_vec();
    d.extend(vec![0u8; space]);
    T::try_deserialize(&mut &d[..]).unwrap_or_else(|_| panic!("zeroed account"))
}
fn packed<T: AccountSerialize>(v: &T, space: usize, owner: Pubkey) -> AccountSharedData {
    let mut data = vec![0u8; 8 + space];
    let mut w = &mut data[..];
    v.try_serialize(&mut w).unwrap();
    AccountSharedData::from(Account { lamports: 10_000_000, data, owner, executable: false, rent_epoch: u64::MAX })
}
fn with(mut ix: Instruction, keys: &[Pubkey]) -> Instruction {
    ix.accounts.extend(keys.iter().map(|k| AccountMeta::new_readonly(*k, false)));
    ix
}
async fn launch_at(env: &mut Env, l: &Launch, anchor: u128, twap: u128, spot: u128) {
    let slot = env.slot().await;
    let mut pm: PerpsMarket = zeroed(PerpsMarket::INIT_SPACE);
    pm.curve = l.curve;
    pm.band_anchor_q64 = anchor;
    pm.band_anchor_slot = slot;
    env.ctx.set_account(&l.perps, &packed(&pm, PerpsMarket::INIT_SPACE, ringside_perps::ID));
    let mut c: Curve = zeroed(Curve::INIT_SPACE);
    c.virtual_sol = 1;
    c.virtual_tokens = 1;
    c.last_price_q64 = spot;
    c.last_slot = slot;
    c.price_cumulative = twap;
    c.observations[0] = Observation { slot: slot - 1, cumulative: 0 };
    c.obs_count = 1;
    env.ctx.set_account(&l.curve, &packed(&c, Curve::INIT_SPACE, ringside_launch::ID));
}
async fn step(env: &mut Env, slots: u64) {
    for _ in 0..slots {
        env.warp(1).await;
    }
}

// ---------- ZKP-02: a closing position on a launch-priced market cannot be closed or refreshed, but can be forfeited ----------

#[tokio::test]
async fn zkp02_pending_close_is_stuck_by_the_launch_rule_and_forfeited_with_penalty() {
    let mut env = setup().await;
    let l = Launch { perps: Pubkey::new_unique(), curve: Pubkey::new_unique() };
    env.warp(1).await;
    launch_at(&mut env, &l, A, A, A).await;
    let mut p = test_params();
    p.price_source = PriceSource::PerpsMarket(l.perps);
    p.max_mark_age_slots = ringside_perps::TWAP_WINDOW_SLOTS;
    let a = env.authority.insecure_clone();
    let ix = env.init_ix_with(TEST_MARKET_ID, p, a.pubkey(), a.pubkey());
    env.send(&[ix], &[&a]).await.unwrap();
    let ix = env.deposit_ix(300_000 * USDC);
    env.send(&[ix], &[&a]).await.unwrap();
    let f = open_fixture("open_long_ok");
    let o = env.owner.insecure_clone();
    let ix = with(env.request_ix(1, &f, TIER), &[l.perps]);
    env.send(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix], &[&o]).await.unwrap();
    step(&mut env, 10).await;
    launch_at(&mut env, &l, A, A, A).await;
    env.send(&[with(env.fill_ix(1), &[l.perps, l.curve])], &[]).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Open);

    // The owner asks to close. The token then dumps: the anchor trails below the position's lo, and spot runs >1% (band) ahead of it.
    step(&mut env, 1).await;
    env.request_close(1, &o).await.unwrap();
    step(&mut env, 10).await;
    let lo = env.account(1).await.lo;
    let anchor = lo - 1;
    let spot = anchor * 9_500 / 10_000;
    launch_at(&mut env, &l, anchor, anchor, spot).await;
    // The close cannot fill (launch fill rule) ...
    let r = env.send(&[with(env.fill_close_ix(1), &[l.perps, l.curve])], &[]).await;
    assert_eq!(custom_err(r.unwrap_err()), code(ZkError::SpotOutsideBand));
    // ... the owner cannot refresh a PendingClose position ...
    let rf = refresh_fixture();
    let r = env.refresh(1, &o, &rf).await;
    assert!(r.is_err(), "refresh of a PendingClose position must fail");
    // ... but the out-of-range clock runs at the anchor alone and the position is forfeited after the grace period.
    env.send(&[with(env.oor_ix(1), &[l.perps])], &[]).await.unwrap();
    step(&mut env, test_params().grace_slots).await;
    let r = env.send(&[with(env.fill_close_ix(1), &[l.perps, l.curve])], &[]).await;
    assert_eq!(custom_err(r.unwrap_err()), code(ZkError::SpotOutsideBand), "still cannot close");
    let ix = with(env.forfeit_ix(1, env.authority_usdc), &[l.perps]);
    env.send(&[ix], &[]).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Forfeited, "the owner asked to close and is forfeited (10% tier penalty on claim)");
}

// ---------- ZKP-05: selective observation forfeits a position that was back in range between observations ----------

#[tokio::test]
async fn zkp05_selective_out_of_range_observation_forfeits_a_mostly_in_range_position() {
    let mut env = setup().await;
    let since = env.open_and_out_of_range().await;
    let lo = env.account(1).await.lo;
    // The price dips just below lo every ~100 slots and sits back in range in between. A hostile keeper calls mark_out_of_range only
    // on the dips; nobody happens to observe the in-range spells. The gap rule (<= 150 slots) is satisfied every time.
    let mut s = since;
    while s + 100 < since + test_params().grace_slots {
        env.at(s + 50, A).await; // back in range (mark == centre), unobserved
        env.at(s + 100, lo - 1).await; // dip
        env.mark_oor(1).await.unwrap();
        s += 100;
    }
    env.at(s + 50, A).await;
    env.at(since + test_params().grace_slots, lo - 1).await;
    env.forfeit(1).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Forfeited);
}


// ---------- ZKP-04: an owner without a token account turns "refund" into "wait", and a dead request stays liable forever ----------

async fn drop_token_account(env: &mut Env, key: Pubkey) {
    let acc = env.ctx.banks_client.get_account(key).await.unwrap().unwrap();
    // Same lamports (bank totals unchanged), no longer a token account: what closing it looks like to the program.
    env.ctx.set_account(&key, &AccountSharedData::from(Account { lamports: acc.lamports, data: vec![], owner: system_program::ID, executable: false, rent_epoch: 0 }));
}

#[tokio::test]
async fn zkp04_refund_path_blocked_by_missing_owner_token_account() {
    let mut env = setup().await;
    env.ready().await;
    let f = open_fixture("open_long_ok");
    env.request(1, &f, TIER).await.unwrap();
    let reserved = env.market().await.liable_payout_total;
    assert!(reserved > 0);
    let owner_usdc = env.owner_usdc;
    drop_token_account(&mut env, owner_usdc).await;

    // After the delay the mark is 5% up, outside the proven band: the fill must refund, but cannot, so the request just waits.
    env.warp(10).await;
    env.set_mark(A * 10_500 / 10_000).await;
    assert!(env.fill(1).await.is_err(), "refund needs the owner's token account");
    assert_eq!(env.account(1).await.status, Status::PendingOpen);
    // Back inside the band later in the window: it opens. The owner chose 'open later at a band price' instead of the refund.
    env.warp(100).await;
    env.set_mark(A).await;
    env.fill(1).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Open);

}

#[tokio::test]
async fn zkp04b_dead_request_without_owner_token_account_stays_liable_forever() {
    let mut env = setup().await;
    env.ready().await;
    let f = open_fixture("open_long_ok");
    env.request(1, &f, TIER).await.unwrap();
    let liable = env.market().await.liable_payout_total;
    let owner_usdc = env.owner_usdc;
    drop_token_account(&mut env, owner_usdc).await;
    // Past the open window and the stale deadline: every fill now has to refund, and none can.
    env.warp(10 + test_params().open_window_slots + 4 * test_params().max_mark_age_slots + 10).await;
    env.set_mark(A).await;
    assert!(env.fill(1).await.is_err());
    assert_eq!(env.account(1).await.status, Status::PendingOpen);
    assert_eq!(env.market().await.liable_payout_total, liable, "LP reserve and OI cap stay consumed with no cost to the owner");
}
