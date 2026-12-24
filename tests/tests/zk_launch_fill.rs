//! The launch fill rule: a ZK market priced from a ringside_perps market fills opens and closes only while the perps market's TWAP and
//! spot both sit inside the market's band around the anchor it fills at. The anchor trails the token's price (at most 15% per TWAP
//! window), so without the rule anyone who sees the price move could open on the side the anchor is about to follow (attack review,
//! risk 1). The program never learns the side, so it cannot charge the worse of anchor and spot as public perps do; it waits instead.

mod zk_common;
use zk_common::*;

use anchor_lang::{AccountDeserialize, AccountSerialize, Discriminator, Space};
use ringside_launch::{Curve, Observation};
use ringside_perps::Market as PerpsMarket;
use solana_sdk::{
    account::{Account, AccountSharedData},
    compute_budget::ComputeBudgetInstruction,
    instruction::{AccountMeta, Instruction},
    pubkey::Pubkey,
    signature::Signer,
};
use ringside_zk_perps as zk;
use zk::testing::{test_params, TEST_MARKET_ID, TEST_MARK_Q64};
use zk::{PriceSource, Status, ZkError};

/// The anchor every fixture proof was made around (1.0 in Q64).
const A: u128 = TEST_MARK_Q64;

fn up(bps: u128) -> u128 {
    A * (10_000 + bps) / 10_000
}

fn down(bps: u128) -> u128 {
    A * (10_000 - bps) / 10_000
}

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

impl Env {
    /// Writes the perps market (anchored at `anchor`, observed now) and its curve (spot `spot`, TWAP `twap` over the last slot), as the
    /// launch and perps programs would leave them.
    async fn launch_at(&mut self, l: &Launch, anchor: u128, twap: u128, spot: u128) {
        self.launch_at_aged(l, anchor, twap, spot, 0).await;
    }

    /// As `launch_at`, but the anchor was last moved `age` slots ago (no one has cranked the perps market since).
    async fn launch_at_aged(&mut self, l: &Launch, anchor: u128, twap: u128, spot: u128, age: u64) {
        let slot = self.slot().await;
        let mut pm: PerpsMarket = zeroed(PerpsMarket::INIT_SPACE);
        pm.curve = l.curve;
        pm.band_anchor_q64 = anchor;
        pm.band_anchor_slot = slot - age;
        self.ctx.set_account(&l.perps, &packed(&pm, PerpsMarket::INIT_SPACE, ringside_perps::ID));
        let mut c: Curve = zeroed(Curve::INIT_SPACE);
        c.virtual_sol = 1;
        c.virtual_tokens = 1;
        c.last_price_q64 = spot;
        c.last_slot = slot;
        c.price_cumulative = twap;
        c.observations[0] = Observation { slot: slot - 1, cumulative: 0 };
        c.obs_count = 1;
        self.ctx.set_account(&l.curve, &packed(&c, Curve::INIT_SPACE, ringside_launch::ID));
    }

    /// A market priced from a fresh perps market at the fixtures' anchor, the LP funded.
    async fn init_launch_market(&mut self) -> Launch {
        // A perps anchor moves once per TWAP window, so the freshness bound is at least one window.
        self.init_launch_market_with(ringside_perps::TWAP_WINDOW_SLOTS).await
    }

    /// As `init_launch_market`, with the given freshness bound for the anchor.
    async fn init_launch_market_with(&mut self, max_mark_age_slots: u64) -> Launch {
        let l = Launch { perps: Pubkey::new_unique(), curve: Pubkey::new_unique() };
        self.warp(1).await;
        self.launch_at(&l, A, A, A).await;
        // `init_market` refuses a PerpsMarket source (ZKP-01), so the market is created on the Authority source and then rewritten.
        let mut p = test_params();
        p.max_mark_age_slots = max_mark_age_slots;
        let a = self.authority.insecure_clone();
        let ix = self.init_ix_with(TEST_MARKET_ID, p, a.pubkey(), a.pubkey());
        let ext = self.init_ext_ix();
        self.send(&[ix, ext], &[&a]).await.unwrap();
        self.force_price_source(PriceSource::PerpsMarket(l.perps)).await;
        let ix = self.deposit_ix(300_000 * USDC);
        self.send(&[ix], &[&a]).await.unwrap();
        l
    }

    /// Requests the fixtures' long open (account 1) against the anchor.
    async fn request_launch_open(&mut self, l: &Launch) {
        let f = open_fixture("open_long_ok");
        let o = self.owner.insecure_clone();
        // Requests read only the anchor: the rule is about fills.
        let ix = with(self.request_ix(1, &f, TIER), &[l.perps]);
        self.send(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix], &[&o]).await.unwrap();
    }

    /// The owner's close request on a launch market: it reads the anchor, like the out-of-range observation.
    async fn request_close_on(&mut self, id: u64, owner: &solana_sdk::signature::Keypair, l: &Launch) {
        let life = self.life(id).await;
        let ix = with(self.request_close_ix(id, owner.pubkey(), life), &[l.perps]);
        self.send(&[ix], &[owner]).await.unwrap();
    }

    /// Moves one slot at a time (a longer warp right after `set_account` upsets solana-program-test's accounts-hash cache).
    async fn step(&mut self, slots: u64) {
        for _ in 0..slots {
            self.warp(1).await;
        }
    }
}

fn with(mut ix: Instruction, keys: &[Pubkey]) -> Instruction {
    ix.accounts.extend(keys.iter().map(|k| AccountMeta::new_readonly(*k, false)));
    ix
}

fn fails_with(r: Result<(), solana_program_test::BanksClientError>, e: ZkError) {
    assert_eq!(custom_err(r.expect_err("must fail")), code(e));
}

#[tokio::test]
async fn private_open_on_a_launch_waits_for_the_anchor_to_catch_up() {
    let mut env = setup().await;
    let l = env.init_launch_market().await;
    env.request_launch_open(&l).await;

    // After the fill delay the token is 5% up, and the anchor (which the fill would use) has not followed yet. Filling now would hand
    // the long the move for free: refused, and the keeper retries.
    env.step(10).await;
    env.launch_at(&l, A, A, up(500)).await;
    fails_with(env.send(&[with(env.fill_ix(1), &[l.perps, l.curve])], &[]).await, ZkError::SpotOutsideBand);
    // The same 5% the other way is refused too: the program does not know the side, so it waits either way.
    env.step(1).await;
    env.launch_at(&l, A, A, down(500)).await;
    fails_with(env.send(&[with(env.fill_ix(1), &[l.perps, l.curve])], &[]).await, ZkError::SpotOutsideBand);

    // Spot pushed back next to the anchor (one transaction can do that), but the TWAP is still 5% away: refused.
    env.step(1).await;
    env.launch_at(&l, A, up(500), A).await;
    fails_with(env.send(&[with(env.fill_ix(1), &[l.perps, l.curve])], &[]).await, ZkError::SpotOutsideBand);

    // The curve is needed for a fill, and it must be this perps market's own.
    env.step(1).await;
    env.launch_at(&l, A, A, A).await;
    fails_with(env.send(&[with(env.fill_ix(1), &[l.perps])], &[]).await, ZkError::BadPriceAccount);
    let other = Launch { perps: Pubkey::new_unique(), curve: Pubkey::new_unique() };
    env.launch_at(&other, A, A, A).await;
    env.launch_at(&l, A, A, A).await;
    fails_with(env.send(&[with(env.fill_ix(1), &[l.perps, other.curve])], &[]).await, ZkError::BadPriceAccount);
    assert_eq!(env.account(1).await.status, Status::PendingOpen, "nothing was refunded or opened");

    // Once the TWAP and spot sit inside the 1% band around the anchor, the open fills at the anchor.
    env.step(1).await;
    env.launch_at(&l, A, up(50), down(50)).await;
    env.send(&[with(env.fill_ix(1), &[l.perps, l.curve])], &[]).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.entry_q64), (Status::Open, A));
}

#[tokio::test]
async fn an_open_that_never_gets_a_current_anchor_expires_with_its_window() {
    let mut env = setup().await;
    let l = env.init_launch_market().await;
    env.request_launch_open(&l).await;
    let a = env.account(1).await;
    let insurance = env.market().await.insurance;
    let before = env.token_balance(env.owner_usdc).await;

    // Spot stays 5% away through the whole open window: every fill is refused.
    env.step(10).await;
    env.launch_at(&l, A, A, up(500)).await;
    fails_with(env.send(&[with(env.fill_ix(1), &[l.perps, l.curve])], &[]).await, ZkError::SpotOutsideBand);

    // After the window the request ends as any request that was not filled in time: the collateral comes back and the open fee goes
    // to insurance, so a request is still not a free option on the entry time.
    env.step(test_params().open_window_slots + 1).await;
    env.launch_at(&l, A, A, up(500)).await;
    env.send(&[with(env.fill_ix(1), &[l.perps, l.curve])], &[]).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Done);
    assert_eq!(env.token_balance(env.owner_usdc).await, before + a.collateral);
    assert_eq!(env.market().await.insurance, insurance + a.open_fee_paid);
}

#[tokio::test]
async fn private_close_on_a_launch_waits_for_the_anchor_to_catch_up() {
    let mut env = setup().await;
    let l = env.init_launch_market().await;
    env.request_launch_open(&l).await;
    env.step(10).await;
    env.launch_at(&l, A, A, A).await;
    env.send(&[with(env.fill_ix(1), &[l.perps, l.curve])], &[]).await.unwrap();

    // The token drops 5% and the long asks to close at the anchor that has not followed yet.
    env.step(1).await;
    let o = env.owner.insecure_clone();
    env.request_close_on(1, &o, &l).await;
    env.step(10).await;
    env.launch_at(&l, A, A, down(500)).await;
    fails_with(env.send(&[with(env.fill_close_ix(1), &[l.perps, l.curve])], &[]).await, ZkError::SpotOutsideBand);
    env.step(1).await;
    env.launch_at(&l, A, down(500), A).await;
    fails_with(env.send(&[with(env.fill_close_ix(1), &[l.perps, l.curve])], &[]).await, ZkError::SpotOutsideBand);
    fails_with(env.send(&[with(env.fill_close_ix(1), &[l.perps])], &[]).await, ZkError::BadPriceAccount);
    assert_eq!(env.account(1).await.status, Status::PendingClose, "the close waits; the position is still watched for range");

    // The anchor caught up to the new price: the close fills there.
    env.step(1).await;
    let new_anchor = down(500);
    env.launch_at(&l, new_anchor, new_anchor, new_anchor).await;
    env.send(&[with(env.fill_close_ix(1), &[l.perps, l.curve])], &[]).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.close_mark_q64), (Status::Closed, new_anchor));
}

/// A launch-priced market with the fixtures' long open (account 1) filled and a close requested; the anchor then trails below the
/// position's `lo` and spot runs outside the band, so the close cannot fill (the launch fill rule).
async fn pending_close_stuck_by_the_launch_rule(env: &mut Env) -> Launch {
    let l = env.init_launch_market().await;
    env.request_launch_open(&l).await;
    env.step(10).await;
    env.launch_at(&l, A, A, A).await;
    env.send(&[with(env.fill_ix(1), &[l.perps, l.curve])], &[]).await.unwrap();
    env.step(1).await;
    let o = env.owner.insecure_clone();
    env.request_close_on(1, &o, &l).await;
    env.step(10).await;
    let anchor = env.account(1).await.lo - 1;
    env.launch_at(&l, anchor, anchor, anchor * 9_500 / 10_000).await;
    fails_with(env.send(&[with(env.fill_close_ix(1), &[l.perps, l.curve])], &[]).await, ZkError::SpotOutsideBand);
    l
}

#[tokio::test]
async fn pending_close_stuck_by_the_launch_rule_is_forfeited_without_penalty() {
    let mut env = setup().await;
    let l = pending_close_stuck_by_the_launch_rule(&mut env).await;
    // The owner cannot refresh a PendingClose position and the close cannot fill, but liquidation prices at the mark alone.
    let o = env.owner.insecure_clone();
    assert!(env.refresh(1, &o, &refresh_fixture()).await.is_err());
    env.send(&[with(env.oor_ix(1), &[l.perps])], &[]).await.unwrap();
    env.step(test_params().grace_slots).await;
    let anchor = env.account(1).await.lo - 1;
    env.launch_at(&l, anchor, anchor, anchor * 9_500 / 10_000).await;
    let ix = with(env.forfeit_ix(1, env.authority_usdc), &[l.perps]);
    env.send(&[ix], &[]).await.unwrap();
    let a = env.account(1).await;
    assert_eq!(a.status, Status::Forfeited);
    // The clock started after the close request: no late-claim penalty, and the settle window instead of the claim window.
    assert_eq!(a.forfeit_penalty_bps, 0);
    assert_eq!(a.claim_window_secs, test_params().settle_window_secs);
}

#[tokio::test]
async fn pending_close_with_a_running_clock_is_forfeited_when_spot_leaves_the_band() {
    let mut env = setup().await;
    let l = env.init_launch_market().await;
    env.request_launch_open(&l).await;
    env.step(10).await;
    env.launch_at(&l, A, A, A).await;
    env.send(&[with(env.fill_ix(1), &[l.perps, l.curve])], &[]).await.unwrap();
    env.step(1).await;
    let o = env.owner.insecure_clone();
    env.request_close_on(1, &o, &l).await;
    env.step(10).await;
    // The anchor is below lo but spot and TWAP agree with it: the close could fill, and the clock runs.
    let anchor = env.account(1).await.lo - 1;
    env.launch_at(&l, anchor, anchor, anchor).await;
    env.send(&[with(env.oor_ix(1), &[l.perps])], &[]).await.unwrap();
    assert_ne!(env.account(1).await.out_of_range_since, 0);
    env.step(test_params().grace_slots).await;
    // Spot then runs away from the anchor: the close is refused, but the forfeit still goes through.
    env.launch_at(&l, anchor, anchor, anchor * 9_500 / 10_000).await;
    let ix = with(env.forfeit_ix(1, env.authority_usdc), &[l.perps]);
    env.send(&[ix], &[]).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.forfeit_penalty_bps), (Status::Forfeited, 0));
}

#[tokio::test]
async fn a_close_requested_after_the_clock_started_still_pays_the_penalty() {
    let mut env = setup().await;
    let l = env.init_launch_market().await;
    env.request_launch_open(&l).await;
    env.step(10).await;
    env.launch_at(&l, A, A, A).await;
    env.send(&[with(env.fill_ix(1), &[l.perps, l.curve])], &[]).await.unwrap();
    env.step(1).await;
    // Out of range with the clock running, and only then does the owner ask to close.
    let anchor = env.account(1).await.lo - 1;
    env.launch_at(&l, anchor, anchor, anchor).await;
    env.send(&[with(env.oor_ix(1), &[l.perps])], &[]).await.unwrap();
    env.step(2).await;
    env.launch_at(&l, anchor, anchor, anchor * 9_500 / 10_000).await;
    let o = env.owner.insecure_clone();
    env.request_close_on(1, &o, &l).await;
    env.step(test_params().grace_slots).await;
    env.launch_at(&l, anchor, anchor, anchor * 9_500 / 10_000).await;
    let ix = with(env.forfeit_ix(1, env.authority_usdc), &[l.perps]);
    env.send(&[ix], &[]).await.unwrap();
    let a = env.account(1).await;
    assert_eq!(a.status, Status::Forfeited);
    assert_eq!(a.forfeit_penalty_bps, test_params().forfeit_penalty_bps, "closing late is no relief");
    assert_eq!(a.claim_window_secs, test_params().claim_window_secs);
}

#[tokio::test]
async fn pushing_spot_out_of_the_band_cannot_block_a_forfeit() {
    let mut env = setup().await;
    let l = env.init_launch_market().await;
    env.request_launch_open(&l).await;
    env.step(10).await;
    env.launch_at(&l, A, A, A).await;
    env.send(&[with(env.fill_ix(1), &[l.perps, l.curve])], &[]).await.unwrap();
    env.step(1).await;
    let anchor = env.account(1).await.lo - 1;
    env.launch_at(&l, anchor, anchor, anchor).await;
    env.send(&[with(env.oor_ix(1), &[l.perps])], &[]).await.unwrap();
    env.step(test_params().grace_slots).await;
    // The owner trades spot out of the band (and may ask to close): liquidation prices at the mark alone and still goes through.
    env.launch_at(&l, anchor, anchor, anchor * 9_500 / 10_000).await;
    let o = env.owner.insecure_clone();
    env.request_close_on(1, &o, &l).await;
    let ix = with(env.forfeit_ix(1, env.authority_usdc), &[l.perps]);
    env.send(&[ix], &[]).await.unwrap();
    let a = env.account(1).await;
    assert_eq!(a.status, Status::Forfeited);
    assert_eq!(a.forfeit_penalty_bps, test_params().forfeit_penalty_bps, "the clock predates the close request");
}

#[tokio::test]
async fn a_close_requested_after_the_mark_left_range_but_before_anyone_observed_it_pays_the_penalty() {
    let mut env = setup().await;
    let l = env.init_launch_market().await;
    env.request_launch_open(&l).await;
    env.step(10).await;
    env.launch_at(&l, A, A, A).await;
    env.send(&[with(env.fill_ix(1), &[l.perps, l.curve])], &[]).await.unwrap();
    env.step(1).await;
    // The anchor trails a crash below lo and spot runs further, so the close cannot fill. Nobody has called mark_out_of_range yet.
    let anchor = env.account(1).await.lo - 1;
    env.launch_at(&l, anchor, anchor, anchor * 9_500 / 10_000).await;
    assert_eq!(env.account(1).await.out_of_range_since, 0);
    // The owner asks to close first: the request itself starts the clock, and is not refused.
    let o = env.owner.insecure_clone();
    env.request_close_on(1, &o, &l).await;
    let a = env.account(1).await;
    assert_eq!(a.status, Status::PendingClose);
    assert_ne!(a.out_of_range_since, 0, "the request started the clock");
    // The first observation by anyone, then grace, then the forfeit.
    env.step(1).await;
    env.send(&[with(env.oor_ix(1), &[l.perps])], &[]).await.unwrap();
    env.step(test_params().grace_slots).await;
    env.launch_at(&l, anchor, anchor, anchor * 9_500 / 10_000).await;
    let ix = with(env.forfeit_ix(1, env.authority_usdc), &[l.perps]);
    env.send(&[ix], &[]).await.unwrap();
    let a = env.account(1).await;
    assert_eq!(a.status, Status::Forfeited);
    assert_eq!(a.forfeit_penalty_bps, test_params().forfeit_penalty_bps, "a late close pays the penalty");
    assert_eq!(a.claim_window_secs, test_params().claim_window_secs, "and gets the normal claim window");
}

/// A launch market with a position open and no clock running, in a state where the anchor can be made stale (slots well past one window).
async fn open_launch_position(env: &mut Env) -> Launch {
    open_launch_position_with(env, ringside_perps::TWAP_WINDOW_SLOTS).await
}

/// As `open_launch_position`, with the given freshness bound for the anchor.
async fn open_launch_position_with(env: &mut Env, max_mark_age_slots: u64) -> Launch {
    env.warp(2 * ringside_perps::TWAP_WINDOW_SLOTS + 50).await;
    let l = env.init_launch_market_with(max_mark_age_slots).await;
    env.request_launch_open(&l).await;
    env.step(10).await;
    env.launch_at(&l, A, A, A).await;
    env.send(&[with(env.fill_ix(1), &[l.perps, l.curve])], &[]).await.unwrap();
    env.step(1).await;
    l
}

const STALE: u64 = ringside_perps::TWAP_WINDOW_SLOTS + 1;

#[tokio::test]
async fn a_stale_anchor_refuses_the_close_request() {
    let mut env = setup().await;
    let l = open_launch_position(&mut env).await;
    let anchor = env.account(1).await.lo - 1;
    env.launch_at_aged(&l, anchor, anchor, anchor * 9_500 / 10_000, STALE).await;
    let o = env.owner.insecure_clone();
    let life = env.life(1).await;
    let ix = with(env.request_close_ix(1, o.pubkey(), life), &[l.perps]);
    fails_with(env.send(&[ix], &[&o]).await, ZkError::StaleAnchor);
    assert_eq!(env.account(1).await.status, Status::Open, "nothing was requested");
}

#[tokio::test]
async fn crank_then_close_starts_the_clock_at_the_request_and_the_exit_is_late() {
    let mut env = setup().await;
    let l = open_launch_position(&mut env).await;
    let anchor = env.account(1).await.lo - 1;
    env.launch_at_aged(&l, anchor, anchor, anchor * 9_500 / 10_000, STALE).await;
    // The crank (modelled as the anchor being rolled to the current window) and then the request.
    env.launch_at(&l, anchor, anchor, anchor * 9_500 / 10_000).await;
    let o = env.owner.insecure_clone();
    env.request_close_on(1, &o, &l).await;
    let a = env.account(1).await;
    assert_eq!((a.status, a.out_of_range_since), (Status::PendingClose, a.request_slot));
    env.step(1).await;
    env.send(&[with(env.oor_ix(1), &[l.perps])], &[]).await.unwrap();
    env.step(test_params().grace_slots).await;
    env.launch_at(&l, anchor, anchor, anchor * 9_500 / 10_000).await;
    env.send(&[with(env.forfeit_ix(1, env.authority_usdc), &[l.perps])], &[]).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.forfeit_penalty_bps), (Status::Forfeited, test_params().forfeit_penalty_bps));
}

#[tokio::test]
async fn requesting_while_the_anchor_is_stale_and_cranking_afterwards_no_longer_earns_the_waiver() {
    let mut env = setup().await;
    let l = open_launch_position(&mut env).await;
    let anchor = env.account(1).await.lo - 1;
    env.launch_at_aged(&l, anchor, anchor, anchor * 9_500 / 10_000, STALE).await;
    let o = env.owner.insecure_clone();
    let life = env.life(1).await;
    let ix = with(env.request_close_ix(1, o.pubkey(), life), &[l.perps]);
    fails_with(env.send(&[ix], &[&o]).await, ZkError::StaleAnchor);
    // Someone cranks, and the position is observed out of range: the clock predates any request the owner can now make.
    env.step(1).await;
    env.launch_at(&l, anchor, anchor, anchor * 9_500 / 10_000).await;
    env.send(&[with(env.oor_ix(1), &[l.perps])], &[]).await.unwrap();
    env.step(2).await;
    env.launch_at(&l, anchor, anchor, anchor * 9_500 / 10_000).await;
    env.request_close_on(1, &o, &l).await;
    env.step(test_params().grace_slots).await;
    env.launch_at(&l, anchor, anchor, anchor * 9_500 / 10_000).await;
    env.send(&[with(env.forfeit_ix(1, env.authority_usdc), &[l.perps])], &[]).await.unwrap();
    assert_eq!(env.account(1).await.forfeit_penalty_bps, test_params().forfeit_penalty_bps);
}

/// The anchor is fresh (`age <= max_mark_age_slots`) but a crank in this slot would roll it: the request must not read it.
#[tokio::test]
async fn an_anchor_a_crank_would_roll_refuses_the_close_request() {
    let mut env = setup().await;
    let l = open_launch_position(&mut env).await;
    // Just in range on the old anchor; the TWAP has fallen far enough that the next roll would leave the position out of range.
    let lo = env.account(1).await.lo;
    env.launch_at_aged(&l, lo, lo / 2, lo / 2, ringside_perps::TWAP_WINDOW_SLOTS).await;
    let o = env.owner.insecure_clone();
    let life = env.life(1).await;
    let ix = with(env.request_close_ix(1, o.pubkey(), life), &[l.perps]);
    fails_with(env.send(&[ix], &[&o]).await, ZkError::StaleAnchor);
    assert_eq!(env.account(1).await.status, Status::Open, "nothing was requested");
}

/// A longer freshness bound does not let the request read an anchor from an earlier window, and the late exit still pays.
#[tokio::test]
async fn a_longer_freshness_bound_does_not_reopen_the_unrolled_anchor() {
    let mut env = setup().await;
    let max_age = 2 * ringside_perps::TWAP_WINDOW_SLOTS;
    let l = open_launch_position_with(&mut env, max_age).await;
    let lo = env.account(1).await.lo;
    let o = env.owner.insecure_clone();
    for age in [ringside_perps::TWAP_WINDOW_SLOTS, 1_000, max_age] {
        env.launch_at_aged(&l, lo, lo / 2, lo / 2, age).await;
        let life = env.life(1).await;
        let ix = with(env.request_close_ix(1, o.pubkey(), life), &[l.perps]);
        fails_with(env.send(&[ix], &[&o]).await, ZkError::StaleAnchor);
        assert_eq!(env.account(1).await.status, Status::Open, "age {age}: nothing was requested");
        env.step(1).await;
    }
    // Someone cranks: the roll moves the anchor below lo, stamped in the current window, and the position is observed out of range.
    let anchor = lo - 1;
    env.launch_at_aged(&l, anchor, anchor, anchor * 9_500 / 10_000, 1).await;
    env.send(&[with(env.oor_ix(1), &[l.perps])], &[]).await.unwrap();
    env.step(1).await;
    env.launch_at_aged(&l, anchor, anchor, anchor * 9_500 / 10_000, 2).await;
    env.request_close_on(1, &o, &l).await;
    env.step(test_params().grace_slots).await;
    env.launch_at(&l, anchor, anchor, anchor * 9_500 / 10_000).await;
    env.send(&[with(env.forfeit_ix(1, env.authority_usdc), &[l.perps])], &[]).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.forfeit_penalty_bps), (Status::Forfeited, test_params().forfeit_penalty_bps), "the late close pays");
}

/// What a crank leaves: the anchor rolled to `old + k * window`, so up to one window minus a slot old. The request in the same
/// transaction reads it and passes.
#[tokio::test]
async fn crank_then_close_passes_with_the_oldest_anchor_a_crank_leaves() {
    let mut env = setup().await;
    let l = open_launch_position_with(&mut env, 2 * ringside_perps::TWAP_WINDOW_SLOTS).await;
    env.launch_at_aged(&l, A, A, A, ringside_perps::TWAP_WINDOW_SLOTS - 1).await;
    let o = env.owner.insecure_clone();
    env.request_close_on(1, &o, &l).await;
    let a = env.account(1).await;
    assert_eq!((a.status, a.out_of_range_since), (Status::PendingClose, 0), "in range on the current anchor: no clock");
}

// ---- S-H1: a session's close request on a launch market follows the same anchor rule as the owner's ----

/// The owner grants a session (this market, tier cap TIER) to a new key and account 1 is marked as opened by it (the opener fields),
/// so the session may ask to close it. Returns the key and the session's creation slot.
async fn session_holding_account_1(env: &mut Env) -> (solana_sdk::signature::Keypair, u64) {
    use anchor_lang::{AccountDeserialize, InstructionData, ToAccountMetas};
    let key = solana_sdk::signature::Keypair::new();
    let o = env.owner.insecure_clone();
    let session = Pubkey::find_program_address(&[b"zksess", o.pubkey().as_ref(), key.pubkey().as_ref()], &zk::ID).0;
    let float_account = Pubkey::find_program_address(&[b"zksessfloat", session.as_ref()], &zk::ID).0;
    let expiry_slot = env.slot().await + 10_000;
    let ix = Instruction {
        program_id: zk::ID,
        accounts: zk::accounts::CreateSession {
            owner: o.pubkey(),
            session,
            mint: mint_key(),
            float_account,
            owner_usdc: env.owner_usdc,
            token_program: spl_token::ID,
            system_program: solana_sdk::system_program::ID,
        }
        .to_account_metas(None),
        data: zk::instruction::CreateSession {
            session_key: key.pubkey(),
            markets: vec![env.market],
            max_tier_index: TIER,
            max_opens: 1,
            max_per_open: 100_000 * USDC,
            expiry_slot,
            float: USDC,
            manage_all: false,
        }
        .data(),
    };
    env.send(&[ix], &[&o]).await.unwrap();
    let acc = env.ctx.banks_client.get_account(session).await.unwrap().unwrap();
    let created = zk::ZkSession::try_deserialize(&mut acc.data.as_slice()).unwrap().created_slot;
    env.force_account(1, |a| (a.opener_session, a.opener_created_slot) = (session, created)).await;
    (key, created)
}

fn request_close_session_ix(env: &Env, key: Pubkey, created: u64, account_created_slot: u64) -> Instruction {
    use anchor_lang::{InstructionData, ToAccountMetas};
    let session = Pubkey::find_program_address(&[b"zksess", env.owner.pubkey().as_ref(), key.as_ref()], &zk::ID).0;
    Instruction {
        program_id: zk::ID,
        accounts: zk::accounts::SessionPosition { session_key: key, session, market: env.market, account: env.account_key(1) }
            .to_account_metas(None),
        data: zk::instruction::RequestCloseSession { session_created_slot: created, account_created_slot }.data(),
    }
}

#[tokio::test]
async fn sh1_a_stale_anchor_refuses_the_session_close_request() {
    let mut env = setup().await;
    let l = open_launch_position(&mut env).await;
    let (key, created) = session_holding_account_1(&mut env).await;
    env.step(1).await;
    let anchor = env.account(1).await.lo - 1;
    env.launch_at_aged(&l, anchor, anchor, anchor * 9_500 / 10_000, STALE).await;
    let life = env.life(1).await;
    let ix = with(request_close_session_ix(&env, key.pubkey(), created, life), &[l.perps]);
    fails_with(env.send(&[ix], &[&key]).await, ZkError::StaleAnchor);
    assert_eq!(env.account(1).await.status, Status::Open, "nothing was requested");

    // An anchor a crank in this slot would roll is refused too.
    env.step(1).await;
    let lo = env.account(1).await.lo;
    env.launch_at_aged(&l, lo, lo / 2, lo / 2, ringside_perps::TWAP_WINDOW_SLOTS).await;
    let life = env.life(1).await;
    let ix = with(request_close_session_ix(&env, key.pubkey(), created, life), &[l.perps]);
    fails_with(env.send(&[ix], &[&key]).await, ZkError::StaleAnchor);
    assert_eq!(env.account(1).await.status, Status::Open);
}

#[tokio::test]
async fn sh1_crank_then_session_close_starts_the_clock_at_the_request() {
    let mut env = setup().await;
    let l = open_launch_position(&mut env).await;
    let (key, created) = session_holding_account_1(&mut env).await;
    env.step(1).await;
    // The crank (the anchor rolled to the current window, below lo) and then the session's request.
    let anchor = env.account(1).await.lo - 1;
    env.launch_at(&l, anchor, anchor, anchor * 9_500 / 10_000).await;
    let life = env.life(1).await;
    let ix = with(request_close_session_ix(&env, key.pubkey(), created, life), &[l.perps]);
    env.send(&[ix], &[&key]).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.out_of_range_since), (Status::PendingClose, a.request_slot));
    env.step(1).await;
    env.send(&[with(env.oor_ix(1), &[l.perps])], &[]).await.unwrap();
    env.step(test_params().grace_slots).await;
    env.launch_at(&l, anchor, anchor, anchor * 9_500 / 10_000).await;
    env.send(&[with(env.forfeit_ix(1, env.authority_usdc), &[l.perps])], &[]).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.forfeit_penalty_bps), (Status::Forfeited, test_params().forfeit_penalty_bps));
}
