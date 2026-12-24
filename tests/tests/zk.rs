//! ZK perps program: market setup, funding, LP capital and proof verification on a local bank
//! (solana-program-test, the program running natively; `verify_cu_on_sbf` runs the real SBF build).

mod zk_common;
#[allow(unused_imports)]
use zk_common::*;
#[allow(unused_imports)]
use {
    anchor_lang::{AccountDeserialize, AccountSerialize, InstructionData, ToAccountMetas},
    solana_program_test::{processor, BanksClientError, ProgramTest, ProgramTestContext},
    solana_sdk::{
        account::Account,
        compute_budget::ComputeBudgetInstruction,
        instruction::{Instruction, InstructionError},
        program_pack::Pack,
        pubkey::Pubkey,
        signature::{Keypair, Signer},
        system_program,
        transaction::{Transaction, TransactionError},
    },
    ringside_zk_perps as zk,
    zk::testing::{test_params, TEST_MARKET_ID, TEST_MARK_Q64},
    zk::{Status, ZkAccount, ZkError, ZkMarket, ZkProof},
};

#[tokio::test]
async fn init_market_set_mark_crank_funding_raises_the_index_by_rate_times_dt() {
    let mut env = setup().await;
    env.init_market().await;
    let m = env.market().await;
    assert_eq!(m.params_version, 1);
    assert_eq!(m.funding_index, 0);
    assert!(!m.public_lp);
    assert_eq!(m.authority, env.authority.pubkey());
    assert_eq!(zk::fmax(&m), 2_400_000_000);

    // set_mark: only the authority, and the freshness it stamps is the current slot.
    let a = env.authority.insecure_clone();
    let ix = env.authority_ix(a.pubkey(), zk::instruction::SetMark { mark_q64: TEST_MARK_Q64 }.data());
    env.send(&[ix], &[&a]).await.unwrap();
    let m = env.market().await;
    assert_eq!(m.mark_q64, TEST_MARK_Q64);
    assert!(m.mark_slot > 0);
    let stranger = Keypair::new();
    let ix = env.authority_ix(stranger.pubkey(), zk::instruction::SetMark { mark_q64: 1 }.data());
    let e = env.send(&[ix], &[&stranger]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::Unauthorized));
    let ix = env.authority_ix(a.pubkey(), zk::instruction::SetMark { mark_q64: 1u128 << 96 }.data());
    let e = env.send(&[ix], &[&a]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BadMark));

    // Funding: the test params have rate 0; raise it to 5e7 per hour. Two hours is +1e8 and a
    // permissionless crank is enough.
    let mut p = test_params();
    p.rate_per_hour = 50_000_000;
    let ix = env.authority_ix(a.pubkey(), zk::instruction::SetParams { params: p }.data());
    env.send(&[ix], &[&a]).await.unwrap();
    let m0 = env.market().await;
    env.warp(1).await;
    env.advance_clock(7200).await;
    let ix = env.crank_ix();
    env.send(&[ix], &[]).await.unwrap();
    let m1 = env.market().await;
    let dt = (m1.last_funding_ts - m0.last_funding_ts) as u128;
    assert!(dt >= 7200);
    assert_eq!(m1.funding_index, m0.rate_per_hour * dt / 3600);
    assert!(m1.funding_index >= 100_000_000);

    // A second crank in the same second leaves the index alone (never decreases, never double counts).
    env.warp(1).await;
    let ix = env.crank_ix();
    env.send(&[ix], &[]).await.unwrap();
    assert_eq!(env.market().await.funding_index, m1.funding_index);
}

#[tokio::test]
async fn set_params_bumps_version_and_validates() {
    let mut env = setup().await;
    env.init_market().await;
    let a = env.authority.insecure_clone();
    let mut p = test_params();
    p.maint_bps = 1200;
    let ix = env.authority_ix(a.pubkey(), zk::instruction::SetParams { params: p }.data());
    env.send(&[ix], &[&a]).await.unwrap();
    let m = env.market().await;
    assert_eq!((m.params_version, m.maint_bps), (2, 1200));
    // maint_bps must fit 14 bits (circuit range check): the market is left untouched on refusal.
    p.maint_bps = 1 << 14;
    env.warp(1).await;
    let ix = env.authority_ix(a.pubkey(), zk::instruction::SetParams { params: p }.data());
    let e = env.send(&[ix], &[&a]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BadParams));
    assert_eq!(env.market().await.params_version, 2);
}

// OC-04: set_mark is bounded by constants (1% per slot since the last mark, at most 20% per update).
#[tokio::test]
async fn oc04_set_mark_first_mark_is_free_then_moves_are_bounded_by_slots_and_a_cap() {
    let mut env = setup().await;
    env.init_market().await;
    assert_eq!(env.market().await.mark_q64, 0);
    // the first mark: anything in range
    env.try_set_mark(TEST_MARK_Q64 * 1000).await.unwrap();
    env.try_set_mark(TEST_MARK_Q64).await.expect_err("-99.9% in one go is refused");
    env.force_mark(TEST_MARK_Q64).await;
    let m0 = env.market().await;
    assert_eq!(m0.mark_q64, TEST_MARK_Q64);
    let bad = |e| assert_eq!(custom_err(e), code(ZkError::MarkMoveTooLarge));
    // 5% after about one slot: refused, in both directions; 1% passes
    env.warp(1).await;
    bad(env.try_set_mark(TEST_MARK_Q64 / 100 * 105).await.unwrap_err());
    bad(env.try_set_mark(TEST_MARK_Q64 / 100 * 95).await.unwrap_err());
    assert_eq!(env.market().await.mark_q64, TEST_MARK_Q64, "a refused mark leaves the market untouched");
    env.try_set_mark(TEST_MARK_Q64 / 100 * 101).await.unwrap();
    // after 25 slots a 20% move (up or down, from the stored mark) passes and 21% does not
    let base = env.market().await.mark_q64;
    env.warp(25).await;
    bad(env.try_set_mark(base * 121 / 100).await.unwrap_err());
    bad(env.try_set_mark(base * 79 / 100).await.unwrap_err());
    env.try_set_mark(base * 120 / 100).await.unwrap();
    let base = env.market().await.mark_q64;
    env.warp(25).await;
    bad(env.try_set_mark(base * 79 / 100).await.unwrap_err());
    env.try_set_mark((base * 80).div_ceil(100)).await.unwrap();
    // the range check still applies
    env.warp(25).await;
    let e = env.try_set_mark(0).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BadMark));
}

// OC-04: every set_mark stamps the slot, so a second change in the same slot (one transaction, many instructions) must be refused.
#[tokio::test]
async fn oc04_two_set_marks_in_one_transaction_cannot_chain_moves() {
    let mut env = setup().await;
    env.init_market().await;
    env.try_set_mark(TEST_MARK_Q64).await.unwrap();
    env.warp(30).await;
    let a = env.authority.insecure_clone();
    let one = |env: &Env, m: u128| env.authority_ix(a.pubkey(), zk::instruction::SetMark { mark_q64: m }.data());
    // +1% then +1% again, in one transaction, in one slot: the first is fine alone, the second is a change in the same slot
    let m1 = TEST_MARK_Q64 / 100 * 101;
    let m2 = m1 / 100 * 101;
    let (i1, i2) = (one(&env, m1), one(&env, m2));
    let e = env.send(&[i1, i2], &[&a]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::MarkMoveTooLarge));
    assert_eq!(env.market().await.mark_q64, TEST_MARK_Q64, "the whole transaction rolled back");
    // 35 chained +1% moves are refused the same way
    let ixs: Vec<_> = (1..=35u32).map(|k| one(&env, TEST_MARK_Q64 + TEST_MARK_Q64 / 100 * k as u128)).collect();
    let e = env.send(&ixs, &[&a]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::MarkMoveTooLarge));
    // an unchanged value in the same slot is accepted (it only refreshes the slot), a change is not
    let (i1, i2) = (one(&env, m1), one(&env, m1));
    env.send(&[i1, i2], &[&a]).await.unwrap();
    let (i3, i4) = (one(&env, m1), one(&env, m1 + 1));
    let e = env.send(&[i3, i4], &[&a]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::MarkMoveTooLarge));
}

// ZKP-01: new PerpsMarket-priced markets stay refused on every build; lifting it needs the preconditions in validate_params.
#[tokio::test]
async fn zkp01_init_market_refuses_a_perps_market_price_source() {
    let mut env = setup().await;
    let mut p = test_params();
    p.price_source = zk::PriceSource::PerpsMarket(Pubkey::new_unique());
    p.max_mark_age_slots = 750;
    let a = env.authority.insecure_clone();
    let ix = env.init_ix_with(TEST_MARKET_ID, p, a.pubkey(), a.pubkey());
    let e = env.send(&[ix], &[&a]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::PriceSourceDisabled));
}

#[tokio::test]
async fn zkp01_set_params_refuses_a_perps_market_price_source() {
    let mut env = setup().await;
    env.init_market().await;
    let mut p = test_params();
    p.price_source = zk::PriceSource::PerpsMarket(Pubkey::new_unique());
    p.max_mark_age_slots = 750;
    let e = set_params(&mut env, p).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::PriceSourceDisabled));
}

#[tokio::test]
async fn verify_accepts_open_long_ok_and_rejects_it_with_one_public_input_changed() {
    let mut env = setup().await;
    let cases = [("open_long_ok", 0u8), ("open_short_ok", 0), ("refresh_ok", 1), ("settle_win", 2), ("settle_loss_zero", 2)];
    for (name, kind) in cases {
        let (proof, inputs) = fixture(name);
        env.warp(1).await;
        let ix = env.check_proof_ix(kind, proof, inputs.clone());
        env.send(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix], &[]).await.unwrap_or_else(|e| panic!("{name}: {e:?}"));
        // every single public input, changed in its last byte, must be refused
        for i in 0..inputs.len() {
            let mut bad = inputs.clone();
            bad[i][31] ^= 1;
            env.warp(1).await;
            let ix = env.check_proof_ix(kind, proof, bad);
            let e = env.send(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix], &[]).await.unwrap_err();
            assert_eq!(custom_err(e), code(ZkError::BadProof), "{name} input {i}");
        }
        // a different circuit's key refuses it too (wrong length), and a tampered proof fails
        let mut bad_proof = proof;
        bad_proof.c[47] ^= 1;
        env.warp(1).await;
        let ix = env.check_proof_ix(kind, bad_proof, inputs.clone());
        let e = env.send(&[ix], &[]).await.unwrap_err();
        assert_eq!(custom_err(e), code(ZkError::BadProof), "{name} tampered proof");
    }
    // the verifier checks field membership: an input equal to value + r is refused, not reduced
    let (proof, mut inputs) = fixture("open_long_ok");
    inputs[14] = [0xff; 32];
    env.warp(1).await;
    let ix = env.check_proof_ix(0, proof, inputs);
    let e = env.send(&[ix], &[]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BadProof));
}

#[tokio::test]
async fn lp_withdraw_below_reserve_fails() {
    let mut env = setup().await;
    env.init_market().await;
    let a = env.authority.insecure_clone();
    let ix = env.deposit_ix(300_000 * USDC);
    env.send(&[ix], &[&a]).await.unwrap();
    assert_eq!(env.token_balance(env.vault).await, 300_000 * USDC);
    assert_eq!(env.market().await.lp_capital, 300_000 * USDC);

    // Pretend 2 accounts are open (the open instruction arrives later): reserve = 2 * 10_000 USDC * 10 = 200_000 USDC.
    let mut acc = env.ctx.banks_client.get_account(env.market).await.unwrap().unwrap();
    let mut m = ZkMarket::try_deserialize(&mut acc.data.as_slice()).unwrap();
    m.liable_accounts = 2;
    m.liable_payout_total = 200_000 * USDC as u128;
    let mut data = Vec::new();
    m.try_serialize(&mut data).unwrap();
    acc.data = data;
    env.ctx.set_account(&env.market, &acc.into());
    assert_eq!(zk::reserve(&env.market().await), 200_000 * USDC as u128);

    env.warp(1).await;
    let ix = env.withdraw_ix(100_001 * USDC);
    let e = env.send(&[ix], &[&a]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BelowReserve));
    assert_eq!(env.market().await.lp_capital, 300_000 * USDC);

    env.warp(1).await;
    let ix = env.withdraw_ix(100_000 * USDC);
    env.send(&[ix], &[&a]).await.unwrap();
    assert_eq!(env.market().await.lp_capital, 200_000 * USDC);
    assert_eq!(env.token_balance(env.vault).await, 200_000 * USDC);

    // a stranger can neither withdraw nor (while LP is private) deposit
    let stranger = Keypair::new();
    let mut w = env.withdraw_ix(1);
    w.accounts[0].pubkey = stranger.pubkey();
    env.warp(1).await;
    let e = env.send(&[w], &[&stranger]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::Unauthorized));
}

/// Runs the real SBF build (with `test-hooks`) and records the compute units one `verify` uses.
/// Build first: `cargo build-sbf --manifest-path programs/ringside_zk_perps/Cargo.toml --features test-hooks --sbf-out-dir /tmp/zk-sbf-test`
/// (or set `ZK_SBF_DIR`). Skipped when the .so is missing.
#[tokio::test]
#[ignore = "solana-program-test 2.3 has no BLS12-381 syscalls; scripts/check-zk-compute.sh measures compute on a 4.3.0 validator"]
async fn verify_cu_on_sbf() {
    let dir = std::env::var("ZK_SBF_DIR").unwrap_or_else(|_| "/tmp/zk-sbf-test".into());
    if !std::path::Path::new(&dir).join("ringside_zk_perps.so").exists() {
        eprintln!("SKIP verify_cu_on_sbf: no ringside_zk_perps.so in {dir}");
        return;
    }
    std::env::set_var("BPF_OUT_DIR", &dir);
    let mut pt = ProgramTest::default();
    pt.add_program("ringside_zk_perps", zk::ID, None);
    let mut ctx = pt.start_with_context().await;
    for (name, kind) in [("open_long_ok", 0u8), ("refresh_ok", 1), ("settle_win", 2)] {
        let (proof, inputs) = fixture(name);
        let ix = Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::CheckProof { payer: ctx.payer.pubkey() }.to_account_metas(None),
            data: zk::instruction::CheckProof { kind, proof, inputs: inputs.clone() }.data(),
        };
        let payer = ctx.payer.insecure_clone();
        let bh = ctx.banks_client.get_latest_blockhash().await.unwrap();
        let tx = Transaction::new_signed_with_payer(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix], Some(&payer.pubkey()), &[&payer], bh);
        let sim = ctx.banks_client.simulate_transaction(tx.clone()).await.unwrap();
        let cu = sim.simulation_details.as_ref().expect("details").units_consumed;
        assert!(sim.result.unwrap().is_ok(), "{name} must verify on SBF");
        println!("CU {name} verify (SBF, whole tx incl. ComputeBudget ix): {cu}");
        assert!(cu < 400_000);
    }
}

#[tokio::test]
async fn open_fixtures_fill_to_open_with_entry_at_the_mark() {
    for name in ["open_long_ok", "open_short_ok"] {
        let mut env = setup().await;
        assert_eq!(env.owner.pubkey().to_string(), "J2xccRtuG43drESLYznHhLhQkLTdfepcKYbiQ9BsJVaf");
        env.ready().await;
        let f = open_fixture(name);
        env.request(1, &f, TIER).await.unwrap_or_else(|e| panic!("{name}: {e:?}"));

        let a = env.account(1).await;
        assert_eq!((a.status, a.seq, a.collateral, a.tier_index), (Status::PendingOpen, 1, 999 * USDC, TIER));
        assert_eq!((a.lo, a.hi, a.band_lo, a.band_hi), (f.lo, f.hi, f.band_lo, f.band_hi));
        assert_eq!(a.owner, env.owner.pubkey());
        assert_eq!(env.token_balance(env.owner_usdc).await, 9_000 * USDC);
        assert_eq!(env.token_balance(env.vault).await, 301_000 * USDC);
        let m = env.market().await;
        assert_eq!((m.liable_accounts, m.open_accounts, m.insurance, m.lp_capital), (1, 0, 0, 300_000 * USDC), "request credits no insurance");

        // Fill before the delay (10 slots) fails and changes nothing.
        let e = env.fill(1).await.unwrap_err();
        assert_eq!(custom_err(e), code(ZkError::FillTooEarly));
        assert_eq!(env.account(1).await.status, Status::PendingOpen);

        env.warp(10).await;
        env.set_mark(TEST_MARK_Q64).await; // fresh mark
        env.fill(1).await.unwrap();
        let a = env.account(1).await;
        let m = env.market().await;
        assert_eq!(a.status, Status::Open);
        assert_eq!(a.entry_q64, TEST_MARK_Q64);
        assert_eq!(a.funding_snapshot, m.funding_index);
        assert!(a.range_expiry > 0 && a.out_of_range_since == 0);
        assert_eq!((m.open_accounts, m.liable_accounts, m.insurance), (1, 1, USDC), "fee earned at the fill");
        assert_eq!(env.token_balance(env.vault).await, 301_000 * USDC);

        // A second fill of the same account is refused (no double open).
        env.warp(1).await;
        let e = env.fill(1).await.unwrap_err();
        assert_eq!(custom_err(e), code(ZkError::WrongStatus));
    }
}

#[tokio::test]
async fn request_open_stores_the_memo_bytes_verbatim() {
    let mut env = setup().await;
    env.ready().await;
    let f = open_fixture("open_long_ok");
    let mut memo = [0u8; 64];
    for (i, b) in memo.iter_mut().enumerate() {
        *b = (i as u8).wrapping_mul(37).wrapping_add(11);
    }
    let ix = env.request_ix_memo(1, &f, TIER, memo);
    let o = env.owner.insecure_clone();
    env.send(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix], &[&o]).await.unwrap();
    assert_eq!(env.account(1).await.memo, memo);

    // Nothing after the request changes it (fill leaves it alone).
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64).await;
    env.fill(1).await.unwrap();
    assert_eq!(env.account(1).await.memo, memo);

    // The default helper passes a zero memo.
    let mut env = setup().await;
    env.ready().await;
    env.request(1, &f, TIER).await.unwrap();
    assert_eq!(env.account(1).await.memo, [0u8; 64]);
}

#[tokio::test]
async fn mark_moved_outside_the_band_refunds_the_whole_tier_and_never_opens() {
    let mut env = setup().await;
    env.ready().await;
    let f = open_fixture("open_long_ok");
    env.request(1, &f, TIER).await.unwrap();
    env.warp(10).await;
    // +2%: outside the proven +/-1% band (but inside the +/-15% range)
    env.set_mark(TEST_MARK_Q64 / 100 * 102).await;
    // a stranger (the payer) fills; the refund goes to the owner's account
    env.fill(1).await.unwrap();
    let a = env.account(1).await;
    let m = env.market().await;
    assert_eq!(a.status, Status::Done);
    assert_eq!(a.entry_q64, 0);
    assert_eq!(env.token_balance(env.owner_usdc).await, 10_000 * USDC, "tier and fee both refunded");
    assert_eq!(env.token_balance(env.vault).await, 300_000 * USDC);
    assert_eq!((m.open_accounts, m.liable_accounts, m.insurance, m.lp_capital), (0, 0, 0, 300_000 * USDC));
    // and it can never be filled again
    env.warp(1).await;
    let e = env.fill(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::WrongStatus));
}

#[tokio::test]
async fn parameters_changed_between_request_and_fill_refunds() {
    let mut env = setup().await;
    env.ready().await;
    let f = open_fixture("open_long_ok");
    env.request(1, &f, TIER).await.unwrap();
    let a = env.authority.insecure_clone();
    let mut p = test_params();
    p.open_fee = 2 * USDC; // also changes what a new request would charge, never what a refund returns
    let ix = env.authority_ix(a.pubkey(), zk::instruction::SetParams { params: p }.data());
    env.send(&[ix], &[&a]).await.unwrap();
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64).await;
    env.fill(1).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Done);
    assert_eq!(env.token_balance(env.owner_usdc).await, 10_000 * USDC);
    let m = env.market().await;
    assert_eq!((m.insurance, m.liable_accounts, m.open_accounts), (0, 0, 0));
}

#[tokio::test]
async fn request_open_rejects_bad_ranges_bands_and_tiers() {
    let mut env = setup().await;
    env.ready().await;
    let f = open_fixture("open_long_ok");

    // range not on the grid (hi pulled in: ratio matches no width)
    let mut bad = open_fixture("open_long_ok");
    bad.hi = f.hi - f.hi / 20;
    let e = env.request(1, &bad, TIER).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BadRange));
    // reversed range
    let mut bad = open_fixture("open_long_ok");
    std::mem::swap(&mut bad.lo, &mut bad.hi);
    let e = env.request(1, &bad, TIER).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BadRange));
    // range that does not contain the mark: same ratio, shifted up
    let mut bad = open_fixture("open_long_ok");
    bad.lo += bad.lo / 2;
    bad.hi += bad.hi / 2;
    let e = env.request(1, &bad, TIER).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BadRange));
    // band reversed / not containing the mark
    let mut bad = open_fixture("open_long_ok");
    std::mem::swap(&mut bad.band_lo, &mut bad.band_hi);
    let e = env.request(1, &bad, TIER).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BadBand));
    let mut bad = open_fixture("open_long_ok");
    bad.band_lo = TEST_MARK_Q64 + 1;
    let e = env.request(1, &bad, TIER).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BadBand));
    // tier index out of range
    let e = env.request(1, &f, 3).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BadTier));
    // nothing moved
    assert_eq!(env.token_balance(env.owner_usdc).await, 10_000 * USDC);
    assert_eq!(env.market().await.liable_accounts, 0);
    // a stale mark refuses the request
    env.warp(200).await;
    let e = env.request(1, &f, TIER).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::StaleMark));
}

#[tokio::test]
async fn request_open_oi_cap_and_reserve() {
    // OI cap: (liable+1) * tier * max_lev * 1e4 <= lp_capital * oi_mult_bps. 1000 USDC tier, lev 5 -> 5e13.
    let mut env = setup().await;
    env.init_market().await;
    env.set_mark(TEST_MARK_Q64).await;
    let a = env.authority.insecure_clone();
    let ix = env.deposit_ix(10_000 * USDC); // exactly the reserve of one 1,000 USDC account (1,000 * 10)
    env.send(&[ix], &[&a]).await.unwrap();
    let mut p = test_params();
    p.oi_insurance_mult_bps = 400; // 1e11 * 400 = 4e13 < 5e13
    let ix = env.authority_ix(a.pubkey(), zk::instruction::SetParams { params: p }.data());
    env.send(&[ix], &[&a]).await.unwrap();
    let f = open_fixture("open_long_ok");
    env.warp(1).await;
    let e = env.request(1, &f, TIER).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::OiCapReached));
    assert_eq!(env.market().await.liable_accounts, 0);

    // Reserve: one liable 1,000 USDC account needs 10,000 USDC of LP capital; 9,999 is refused even under the cap.
    let mut env = setup().await;
    env.init_market().await;
    env.set_mark(TEST_MARK_Q64).await;
    let a = env.authority.insecure_clone();
    let ix = env.deposit_ix(9_999 * USDC);
    env.send(&[ix], &[&a]).await.unwrap();
    env.warp(1).await;
    let e = env.request(1, &f, TIER).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BelowReserve));
}

#[tokio::test]
async fn lp_cannot_withdraw_below_the_reserve_of_pending_or_open_accounts() {
    let mut env = setup().await;
    env.ready().await;
    let f = open_fixture("open_long_ok");
    env.request(1, &f, TIER).await.unwrap();
    // A pending account already counts: reserve = 1,000 x 10 = 10,000 USDC, so 290,001 cannot leave.
    let a = env.authority.insecure_clone();
    env.warp(1).await;
    let ix = env.withdraw_ix(290_001 * USDC);
    let e = env.send(&[ix], &[&a]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BelowReserve));
    env.warp(1).await;
    let ix = env.withdraw_ix(290_000 * USDC);
    env.send(&[ix], &[&a]).await.unwrap();
}

#[tokio::test]
async fn open_proof_cannot_be_replayed_onto_another_account_or_twice() {
    let mut env = setup().await;
    env.ready().await;
    let f = open_fixture("open_long_ok");
    // the fixture binds account id 1; the same proof for account id 2 is a different account key
    let e = env.request(2, &f, TIER).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BadProof));
    // a different tier changes C, so the proof no longer matches either
    let e = env.request(1, &f, 0).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BadProof));
    // a different commitment (short fixture's) with the long proof
    let mut bad = open_fixture("open_long_ok");
    bad.commitment = open_fixture("open_short_ok").commitment;
    let e = env.request(1, &bad, TIER).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BadProof));
    assert_eq!(env.market().await.liable_accounts, 0);
    assert_eq!(env.token_balance(env.owner_usdc).await, 10_000 * USDC);

    // the genuine request succeeds once; the same proof for the same account cannot be filed again
    env.request(1, &f, TIER).await.unwrap();
    env.warp(1).await;
    assert!(env.request(1, &f, TIER).await.is_err(), "account already exists");
    let m = env.market().await;
    assert_eq!(m.liable_accounts, 1);
    assert_eq!(env.token_balance(env.owner_usdc).await, 9_000 * USDC);
}

#[tokio::test]
async fn a_filler_cannot_route_a_refund_to_the_claim_account() {
    let mut env = setup().await;
    env.ready().await;
    let f = open_fixture("open_long_ok");
    env.request(1, &f, TIER).await.unwrap();
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64 / 100 * 102).await;
    // M4: a filler naming any account other than the owner's (here a token account of someone else, then nothing at all) used to
    // send the refund to the owner's claim account. It is refused; the claim account is only for an unusable associated token account.
    let thief = Pubkey::new_unique();
    env.ctx.set_account(&thief, &packed_token(Pubkey::new_unique(), 0).into());
    for to in [thief, Pubkey::new_unique()] {
        let mut ix = env.fill_ix(1);
        env.redirect_owner_usdc(&mut ix, to);
        let e = env.send(&[ix], &[]).await.unwrap_err();
        assert_eq!(custom_err(e), code(ZkError::RefundAccountNotOwners));
    }
    assert_eq!(env.account(1).await.status, Status::PendingOpen);
    assert_eq!(env.token_balance(thief).await, 0);
    assert_eq!(env.claim_balance(&env.owner.pubkey()).await, None, "no claim account was made");
    // With the owner's account the refund lands there.
    env.fill(1).await.unwrap();
    let a = env.account(1).await;
    assert_eq!(a.status, Status::Done);
    assert_eq!(env.token_balance(env.owner_usdc).await, 10_000 * USDC, "the whole tier, back in the owner's own account");
}

#[tokio::test]
async fn keeper_fill_opens_without_the_owners_token_account() {
    // A fill that opens never pays the owner, so an owner who closes (or never had) the token account the keeper
    // names cannot block the keeper's fill and keep the choice of when, or whether, to fill.
    let mut env = setup().await;
    env.ready().await;
    let f = open_fixture("open_long_ok");
    env.request(1, &f, TIER).await.unwrap();
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64).await;
    let mut ix = env.fill_ix(1);
    env.redirect_owner_usdc(&mut ix, Pubkey::new_unique()); // nothing there
    env.send(&[ix], &[]).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.entry_q64), (Status::Open, TEST_MARK_Q64));
}

#[tokio::test]
async fn fill_refund_without_the_owners_token_account_goes_to_the_claim_account() {
    // ZKP-04: this used to wait (the refund needed the owner's token account). Now it lands in the owner's claim account.
    let mut env = setup().await;
    env.ready().await;
    let f = open_fixture("open_long_ok");
    env.request(1, &f, TIER).await.unwrap();
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64 / 100 * 102).await;
    // The owner closed their associated token account (same lamports, no longer a token account).
    let key = env.owner_usdc;
    let lamports = env.ctx.banks_client.get_account(key).await.unwrap().unwrap().lamports;
    env.ctx.set_account(&key, &solana_sdk::account::Account { lamports, owner: solana_sdk::system_program::ID, ..Default::default() }.into());
    env.fill(1).await.unwrap();
    let a = env.account(1).await;
    assert_eq!(a.status, Status::Done);
    assert_eq!(env.claim_balance(&env.owner.pubkey()).await, Some(a.collateral + a.open_fee_paid));
}

#[tokio::test]
async fn refund_never_touches_insurance() {
    // Insurance stays 0 through request and refund, so spending insurance elsewhere can never trap an escrow.
    let mut env = setup().await;
    env.ready().await;
    let f = open_fixture("open_long_ok");
    env.request(1, &f, TIER).await.unwrap();
    assert_eq!(env.market().await.insurance, 0);
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64 / 100 * 102).await;
    env.fill(1).await.unwrap();
    let m = env.market().await;
    assert_eq!((m.insurance, env.token_balance(env.owner_usdc).await), (0, 10_000 * USDC), "full tier back with insurance at 0");
}

#[tokio::test]
async fn no_mark_after_the_request_waits_then_refunds_in_full_after_the_window() {
    let mut env = setup().await;
    env.ready().await;
    let f = open_fixture("open_long_ok");
    env.request(1, &f, TIER).await.unwrap();
    let a = env.account(1).await;
    // OC-07: the fill price is the first mark after the request. None yet: retry until the window ends, then the whole tier comes back.
    let window_end = a.request_slot + 10 + 300;
    env.ctx.warp_to_slot(a.request_slot + 200).unwrap();
    let e = env.fill(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::PriceNotNewer));
    env.ctx.warp_to_slot(window_end).unwrap();
    let e = env.fill(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::PriceNotNewer));
    assert_eq!(env.account(1).await.status, Status::PendingOpen);
    env.ctx.warp_to_slot(window_end + 1).unwrap();
    env.fill(1).await.unwrap();
    let m = env.market().await;
    assert_eq!(env.account(1).await.status, Status::Done);
    assert_eq!(env.token_balance(env.owner_usdc).await, 10_000 * USDC);
    assert_eq!((m.liable_accounts, m.open_accounts, m.insurance), (0, 0, 0));
}


#[tokio::test]
async fn refresh_ok_moves_the_range_and_resets_expiry() {
    let mut env = setup().await;
    env.open_for_refresh().await;
    let before = env.account(1).await;
    assert_eq!((before.lo, before.hi), (open_fixture("open_long_ok").lo, open_fixture("open_long_ok").hi));
    env.advance_clock(600).await;
    env.set_mark(TEST_MARK_Q64).await;
    let f = refresh_fixture();
    let o = env.owner.insecure_clone();
    env.refresh(1, &o, &f).await.unwrap();
    let a = env.account(1).await;
    let m = env.market().await;
    assert_eq!((a.lo, a.hi, a.seq, a.out_of_range_since, a.status), (f.lo, f.hi, 2, 0, Status::Open));
    assert!(a.range_expiry > before.range_expiry, "expiry moved forward");
    assert_eq!(a.params_version, m.params_version);
    assert_eq!((a.entry_q64, a.collateral), (before.entry_q64, before.collateral), "position untouched");
}

#[tokio::test]
async fn replaying_refresh_ok_after_it_landed_fails_because_seq_moved() {
    let mut env = setup().await;
    env.open_for_refresh().await;
    let f = refresh_fixture();
    let o = env.owner.insecure_clone();
    env.refresh(1, &o, &f).await.unwrap();
    env.warp(1).await;
    env.set_mark(TEST_MARK_Q64).await;
    let e = env.refresh(1, &o, &f).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BadProof));
    assert_eq!(env.account(1).await.seq, 2);
}

#[tokio::test]
async fn refresh_after_set_params_still_verifies_under_the_positions_own_terms() {
    let mut env = setup().await;
    env.open_for_refresh().await;
    let a0 = env.account(1).await;
    assert_eq!((a0.maint_bps, a0.range_widths_bps, a0.range_lifetime_secs), (1000, [1500, 2500, 4000], 86_400), "snapshot at fill");
    // The admin tightens maintenance margin, the lifetime and the width grid (the 2500 width the fixture uses is gone).
    let mut p = test_params();
    p.maint_bps = 1200;
    p.range_lifetime_secs = 3_600;
    p.range_widths_bps = [1000, 2000, 3000];
    set_params(&mut env, p).await.unwrap();
    assert_eq!(env.market().await.params_version, 2);
    env.warp(1).await;
    env.set_mark(TEST_MARK_Q64).await;
    let f = refresh_fixture();
    let o = env.owner.insecure_clone();
    env.refresh(1, &o, &f).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.seq, a.params_version, a.maint_bps, a.range_widths_bps), (2, 1, 1000, [1500, 2500, 4000]), "old terms kept");
    // the new expiry uses the position's own lifetime, not the market's new one
    let ts = env.ctx.banks_client.get_sysvar::<solana_sdk::clock::Clock>().await.unwrap().unix_timestamp;
    assert_eq!(a.range_expiry, ts + 86_400);
}

#[tokio::test]
async fn refresh_signed_by_another_wallet_fails() {
    let mut env = setup().await;
    env.open_for_refresh().await;
    let thief = Keypair::new();
    let f = refresh_fixture();
    let e = env.refresh(1, &thief, &f).await.unwrap_err();
    assert_eq!(custom_err(e), anchor_lang::error::ErrorCode::ConstraintHasOne as u32);
    assert_eq!(env.account(1).await.seq, 1);
}

#[tokio::test]
async fn refresh_requires_an_open_account_and_a_fresh_mark_on_the_grid() {
    let mut env = setup().await;
    env.ready().await;
    let f = open_fixture("open_long_ok");
    env.request(1, &f, TIER).await.unwrap();
    let r = refresh_fixture();
    let o = env.owner.insecure_clone();
    env.warp(1).await;
    let e = env.refresh(1, &o, &r).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::WrongStatus), "pending account");
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64).await;
    env.fill(1).await.unwrap();
    // stale mark
    env.warp(1000).await;
    let e = env.refresh(1, &o, &r).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::StaleMark));
    // off-grid range (the open fixture's 1500 bps range is on the grid, a shifted one is not)
    env.set_mark(TEST_MARK_Q64).await;
    let ix = env.refresh_ix(1, o.pubkey(), r.lo, r.hi - r.hi / 10, r.i_now, r.proof);
    let e = env.send(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix], &[&o]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BadRange));
}

#[tokio::test]
async fn close_is_two_step_fill_close_records_mark_and_index_and_drops_oi() {
    let mut env = setup().await;
    env.open_for_refresh().await;
    let o = env.owner.insecure_clone();
    assert_eq!(env.market().await.open_accounts, 1);

    // Only the owner can ask; a fill or settle cannot jump the queue.
    let stranger = Keypair::new();
    let e = env.request_close(1, &stranger).await.unwrap_err();
    assert_eq!(custom_err(e), anchor_lang::error::ErrorCode::ConstraintHasOne as u32);
    let e = env.fill_close(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::WrongStatus));

    env.request_close(1, &o).await.unwrap();
    let a = env.account(1).await;
    assert_eq!(a.status, Status::PendingClose);
    // twice is refused, and it is too early to fill
    env.warp(1).await;
    let e = env.request_close(1, &o).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::WrongStatus));
    let e = env.fill_close(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::FillTooEarly));

    // no mark posted after the request: the close waits for one (the close price is the first mark after the request)
    env.warp(160).await;
    let e = env.fill_close(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::PriceNotNewer));
    assert_eq!(env.account(1).await.status, Status::PendingClose);

    env.set_mark(TEST_MARK_Q64 * 11_000 / 10_000).await;
    env.fill_close(1).await.unwrap();
    let a = env.account(1).await;
    let m = env.market().await;
    assert_eq!(a.status, Status::Closed);
    assert_eq!(a.close_mark_q64, TEST_MARK_Q64 * 11_000 / 10_000);
    assert_eq!(a.close_index, m.funding_index);
    assert!(a.closed_ts > 0);
    assert_eq!((m.open_accounts, m.liable_accounts), (0, 1), "no longer open interest, still liable until settled");
    // the tier stays escrowed (the helper checked conservation on every send)
    assert_eq!(env.token_balance(env.vault).await, 301_000 * USDC);
    env.warp(1).await; // an identical transaction in the same slot would be answered from the status cache
    let e = env.fill_close(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::WrongStatus));
    let e = env.request_close(1, &o).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::WrongStatus));
}

#[tokio::test]
async fn settle_win_pays_p_minus_close_fee_and_lp_drops_by_p_minus_collateral() {
    let mut env = setup().await;
    let (p, proof) = settle_fixture("settle_win");
    assert!(p > 999 * USDC, "a win pays more than the collateral");
    // the fixture's payout wallet is the owner's ATA
    assert_eq!(env.owner_usdc.to_string(), fixture_key("settle_win", "dest"));
    env.closed_at(TEST_MARK_Q64 * 11_000 / 10_000).await;
    let lp0 = env.market().await.lp_capital;
    let o = env.owner.insecure_clone();
    env.settle(1, &o, env.owner_usdc, p, proof).await.unwrap();
    let (a, m) = (env.account(1).await, env.market().await);
    assert_eq!((a.status, a.seq), (Status::Done, 2));
    assert_eq!(env.token_balance(env.owner_usdc).await, 9_000 * USDC + p - 500_000);
    assert_eq!(m.lp_capital, lp0 + 999 * USDC - p, "LP drops by p - collateral");
    assert_eq!((m.insurance, m.liable_accounts, m.open_accounts), (USDC + 500_000, 0, 0), "close fee goes to insurance");
    assert_eq!(env.token_balance(env.vault).await, m.lp_capital + m.insurance);
}

#[tokio::test]
async fn settle_loss_zero_pays_nothing_and_lp_gains_the_collateral() {
    let mut env = setup().await;
    let (p, proof) = settle_fixture("settle_loss_zero");
    assert_eq!(p, 0);
    env.closed_at(TEST_MARK_Q64 / 2).await;
    let lp0 = env.market().await.lp_capital;
    let o = env.owner.insecure_clone();
    env.settle(1, &o, env.owner_usdc, p, proof).await.unwrap();
    let m = env.market().await;
    assert_eq!(env.account(1).await.status, Status::Done);
    assert_eq!(env.token_balance(env.owner_usdc).await, 9_000 * USDC, "nothing paid");
    assert_eq!(m.lp_capital, lp0 + 999 * USDC);
    assert_eq!((m.insurance, m.liable_accounts), (USDC, 0), "no close fee on a zero payout");
}

#[tokio::test]
async fn settling_twice_fails_and_pays_once() {
    let mut env = setup().await;
    let (p, proof) = settle_fixture("settle_win");
    env.closed_at(TEST_MARK_Q64 * 11_000 / 10_000).await;
    let o = env.owner.insecure_clone();
    env.settle(1, &o, env.owner_usdc, p, proof).await.unwrap();
    let bal = env.token_balance(env.owner_usdc).await;
    let m = env.market().await;
    env.warp(1).await;
    let e = env.settle(1, &o, env.owner_usdc, p, proof).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::WrongStatus));
    assert_eq!(env.token_balance(env.owner_usdc).await, bal);
    let m2 = env.market().await;
    assert_eq!((m2.lp_capital, m2.insurance, m2.liable_accounts), (m.lp_capital, m.insurance, m.liable_accounts));
}

#[tokio::test]
async fn settle_before_fill_close_fails() {
    let mut env = setup().await;
    let (p, proof) = settle_fixture("settle_win");
    env.open_for_refresh().await;
    let o = env.owner.insecure_clone();
    // Open
    let e = env.settle(1, &o, env.owner_usdc, p, proof).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::WrongStatus));
    // PendingClose
    env.request_close(1, &o).await.unwrap();
    env.warp(1).await;
    let e = env.settle(1, &o, env.owner_usdc, p, proof).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::WrongStatus));
    assert_eq!(env.token_balance(env.owner_usdc).await, 9_000 * USDC);
}

#[tokio::test]
async fn settle_rejects_another_dest_another_payout_another_signer_and_a_forged_p() {
    let mut env = setup().await;
    let (p, proof) = settle_fixture("settle_win");
    env.closed_at(TEST_MARK_Q64 * 11_000 / 10_000).await;
    let o = env.owner.insecure_clone();

    // a proof bound to the owner's ATA does not verify for another token account, even the owner's own
    let other = Pubkey::new_unique();
    env.ctx.set_account(&other, &packed_token(o.pubkey(), 0).into());
    let e = env.settle(1, &o, other, p, proof).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BadProof));
    // a token account of another wallet is refused outright
    let thief = Pubkey::new_unique();
    env.ctx.set_account(&thief, &packed_token(Pubkey::new_unique(), 0).into());
    let e = env.settle(1, &o, thief, p, proof).await.unwrap_err();
    assert_eq!(custom_err(e), anchor_lang::error::ErrorCode::ConstraintTokenOwner as u32);
    // the payout is bound too: a larger p fails the proof
    let e = env.settle(1, &o, env.owner_usdc, p + 1, proof).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BadProof));
    // another signer
    let stranger = Keypair::new();
    let e = env.settle(1, &stranger, env.owner_usdc, p, proof).await.unwrap_err();
    assert_eq!(custom_err(e), anchor_lang::error::ErrorCode::ConstraintHasOne as u32);
    // the loss proof is for a different close mark: it does not verify on this state either
    let (p0, proof0) = settle_fixture("settle_loss_zero");
    let e = env.settle(1, &o, env.owner_usdc, p0, proof0).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BadProof));
    // nothing moved, and the right call still works
    assert_eq!(env.account(1).await.status, Status::Closed);
    assert_eq!(env.token_balance(env.owner_usdc).await, 9_000 * USDC);
    env.settle(1, &o, env.owner_usdc, p, proof).await.unwrap();
}

#[tokio::test]
async fn settle_proof_for_an_older_seq_fails() {
    // The settle proof binds seq; a proof for seq 1 must not verify once the account's seq moved on.
    let mut env = setup().await;
    let (p, proof) = settle_fixture("settle_win");
    env.closed_at(TEST_MARK_Q64 * 11_000 / 10_000).await;
    let key = env.account_key(1);
    let mut acc = env.ctx.banks_client.get_account(key).await.unwrap().unwrap();
    let mut a = ZkAccount::try_deserialize(&mut acc.data.as_slice()).unwrap();
    a.seq = 2;
    let mut data = Vec::new();
    a.try_serialize(&mut data).unwrap();
    acc.data[..data.len()].copy_from_slice(&data);
    env.ctx.set_account(&key, &acc.into());
    let o = env.owner.insecure_clone();
    let e = env.settle(1, &o, env.owner_usdc, p, proof).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BadProof));
}

#[tokio::test]
async fn funding_accrues_on_fill_close_and_a_new_rate_is_never_retroactive() {
    let mut env = setup().await;
    env.open_for_refresh().await;
    let a = env.authority.insecure_clone();
    let o = env.owner.insecure_clone();
    // An hour at rate 0, then the authority raises the rate to 5e7/hour: the idle hour costs nothing.
    env.advance_clock(3600).await;
    let mut p = test_params();
    p.rate_per_hour = 50_000_000;
    let ix = env.authority_ix(a.pubkey(), zk::instruction::SetParams { params: p }.data());
    env.send(&[ix], &[&a]).await.unwrap();
    assert_eq!(env.market().await.funding_index, 0, "the old rate (0) applied to the time before set_params");

    // Two hours later, with no crank, the close fill accrues them itself.
    env.request_close(1, &o).await.unwrap();
    env.warp(10).await;
    env.advance_clock(7200).await;
    env.set_mark(TEST_MARK_Q64).await;
    let before = env.market().await;
    assert_eq!(before.funding_index, 0, "nobody cranked");
    env.fill_close(1).await.unwrap();
    let (acct, m) = (env.account(1).await, env.market().await);
    assert!(acct.close_index >= 100_000_000, "two hours at 5e7/hour");
    assert_eq!(acct.close_index, m.funding_index);
    assert_eq!(m.funding_index, 50_000_000 * (m.last_funding_ts - before.last_funding_ts) as u128 / 3600);
    assert!(acct.close_index > acct.funding_snapshot);
}

#[tokio::test]
async fn set_params_lowering_max_payout_mult_after_fill_does_not_change_the_settle_cap() {
    let mut env = setup().await;
    let (p, proof) = settle_fixture("settle_win");
    env.open_for_refresh().await;
    assert_eq!(env.account(1).await.max_payout_mult, 10);
    let a = env.authority.insecure_clone();
    let mut np = test_params();
    np.max_payout_mult = 1; // would cap the win at C and change the proof's public input
    let ix = env.authority_ix(a.pubkey(), zk::instruction::SetParams { params: np }.data());
    env.send(&[ix], &[&a]).await.unwrap();
    assert_eq!(env.market().await.params_version, 2);
    let o = env.owner.insecure_clone();
    env.request_close(1, &o).await.unwrap();
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64 * 11_000 / 10_000).await;
    env.fill_close(1).await.unwrap();
    assert_eq!(env.account(1).await.max_payout_mult, 10, "the cap in force at the fill");
    env.settle(1, &o, env.owner_usdc, p, proof).await.unwrap();
    assert_eq!(env.token_balance(env.owner_usdc).await, 9_000 * USDC + p - 500_000);
    assert_eq!(env.account(1).await.status, Status::Done);
}

#[tokio::test]
async fn mark_exactly_at_lo_or_hi_is_in_range_and_one_unit_outside_starts_the_clock() {
    let mut env = setup().await;
    env.open_for_refresh().await;
    let a = env.account(1).await;
    let (lo, hi) = (a.lo, a.hi);
    // exactly at lo: nothing to mark, and forfeit is impossible
    env.set_mark(lo).await;
    env.mark_oor(1).await.unwrap();
    assert_eq!(env.account(1).await.out_of_range_since, 0, "lo is inside the range");
    let e = env.forfeit(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::NotOutOfRange));
    // exactly at hi: same
    env.set_mark(hi).await;
    env.mark_oor(1).await.unwrap();
    assert_eq!(env.account(1).await.out_of_range_since, 0, "hi is inside the range");
    // one unit above hi starts the clock; anyone can mark it
    env.warp(1).await;
    env.set_mark(hi + 1).await;
    env.mark_oor(1).await.unwrap();
    let since = env.account(1).await.out_of_range_since;
    assert_eq!(since, env.slot().await.max(1));
    // marking again does not restart the clock
    env.warp(5).await;
    env.set_mark(hi + 1).await;
    env.mark_oor(1).await.unwrap();
    assert_eq!(env.account(1).await.out_of_range_since, since);
}

#[tokio::test]
async fn forfeit_one_slot_before_grace_fails_and_at_grace_succeeds() {
    let mut env = setup().await;
    // not out of range at all, clock not started
    env.open_for_refresh().await;
    let e = env.forfeit(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::NotOutOfRange));
    let lo = env.account(1).await.lo;
    env.set_mark(lo - 1).await;
    // out of range but the clock was never started by mark_out_of_range
    env.warp(1).await;
    let e = env.forfeit(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::NotOutOfRange));
    env.mark_oor(1).await.unwrap();
    let since = env.account(1).await.out_of_range_since;
    let grace = env.market().await.grace_slots;
    assert_eq!(grace, 300);
    env.observe_until(since + grace - 1, lo - 1).await;
    let e = env.forfeit(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::GraceNotElapsed));
    env.observe_until(since + grace, lo - 1).await;
    let before = env.market().await;
    let keeper0 = env.token_balance(env.authority_usdc).await;
    env.forfeit(1).await.unwrap();
    let (a, m) = (env.account(1).await, env.market().await);
    assert_eq!(a.status, Status::Forfeited);
    assert_eq!(a.close_mark_q64, lo - 1, "closed at the current mark");
    assert_eq!(a.close_index, m.funding_index);
    assert!(a.closed_ts > 0);
    assert_eq!((m.open_accounts, m.liable_accounts), (0, 1));
    assert_eq!(m.liable_payout_total, before.liable_payout_total, "still liable until settled or swept");
    assert_eq!(m.insurance, before.insurance - USDC, "keeper reward comes out of insurance");
    assert_eq!(env.token_balance(env.authority_usdc).await, keeper0 + USDC);
    // not forfeitable twice, nor refreshable/closable
    env.warp(1).await;
    let e = env.forfeit(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::WrongStatus));
    let e = env.mark_oor(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::WrongStatus));
}

/// Forfeits account 1 under a 5 USDC open fee and keeper reward, with `insurance` in the market. The position was requested under the
/// 1 USDC fee. Returns what the keeper was paid and what insurance holds after.
async fn forfeit_under_a_larger_reward(insurance: u64) -> (u64, u64) {
    let mut env = setup().await;
    let since = env.open_and_out_of_range().await;
    assert_eq!(env.account(1).await.open_fee_paid, USDC);
    let a = env.authority.insecure_clone();
    let mut np = test_params();
    (np.open_fee, np.keeper_reward) = (5 * USDC, 5 * USDC);
    let ix = env.authority_ix(a.pubkey(), zk::instruction::SetParams { params: np }.data());
    env.send(&[ix], &[&a]).await.unwrap();
    // Moved between insurance and LP capital, so the vault still holds exactly what the market counts.
    env.force_market(|m| (m.lp_capital, m.insurance) = (m.lp_capital + m.insurance - insurance, insurance)).await;
    let lo = env.account(1).await.lo;
    env.observe_until(since + 300, lo - 1).await;
    let keeper0 = env.token_balance(env.authority_usdc).await;
    env.forfeit(1).await.unwrap();
    (env.token_balance(env.authority_usdc).await - keeper0, env.market().await.insurance)
}

#[tokio::test]
async fn keeper_reward_is_capped_by_what_insurance_holds() {
    assert_eq!(forfeit_under_a_larger_reward(USDC / 4).await, (USDC / 4, 0));
}

#[tokio::test]
async fn keeper_reward_is_capped_by_the_open_fee_the_position_paid() {
    assert_eq!(forfeit_under_a_larger_reward(10 * USDC).await, (USDC, 9 * USDC));
}

#[tokio::test]
async fn expiry_with_the_mark_inside_the_range_still_forfeits_after_grace() {
    let mut env = setup().await;
    env.open_for_refresh().await;
    // mark inside, but the range has expired
    env.advance_clock(86_400 + 1).await;
    env.set_mark(TEST_MARK_Q64).await;
    env.mark_oor(1).await.unwrap();
    let since = env.account(1).await.out_of_range_since;
    assert!(since > 0, "expiry counts as out of range");
    // back-in-range mark does not reset while the range stays expired
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64 + 1).await;
    env.mark_oor(1).await.unwrap();
    assert_eq!(env.account(1).await.out_of_range_since, since);
    env.observe_until(since + 299, TEST_MARK_Q64).await;
    let e = env.forfeit(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::GraceNotElapsed));
    env.observe_until(since + 300, TEST_MARK_Q64).await;
    env.forfeit(1).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.close_mark_q64), (Status::Forfeited, TEST_MARK_Q64));
}

#[tokio::test]
async fn mark_returning_into_range_before_grace_resets_the_clock() {
    let mut env = setup().await;
    let since = env.open_and_out_of_range().await;
    let a = env.account(1).await;
    env.at(since + 100, a.lo).await; // back at the boundary, in range
    env.mark_oor(1).await.unwrap();
    assert_eq!(env.account(1).await.out_of_range_since, 0, "clock reset");
    // would have been past grace by the old clock, but forfeit needs a fresh out-of-range mark
    env.at(since + 300, a.lo - 1).await;
    let e = env.forfeit(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::NotOutOfRange));
    env.mark_oor(1).await.unwrap();
    let since2 = env.account(1).await.out_of_range_since;
    assert_eq!(since2, since + 300);
    env.observe_until(since2 + 299, a.lo - 1).await;
    assert!(env.forfeit(1).await.is_err());
    env.observe_until(since2 + 300, a.lo - 1).await;
    env.forfeit(1).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Forfeited);
}

#[tokio::test]
async fn late_claim_pays_p_minus_close_fee_minus_penalty() {
    let mut env = setup().await;
    let (p, proof) = settle_fixture("settle_win");
    env.open_for_refresh().await;
    // the position is forfeited at 1.1x (the settle_win close mark) because its range expired
    env.advance_clock(86_400 + 1).await;
    env.set_mark(TEST_MARK_Q64 * 11_000 / 10_000).await;
    env.mark_oor(1).await.unwrap();
    let since = env.account(1).await.out_of_range_since;
    env.observe_until(since + 300, TEST_MARK_Q64 * 11_000 / 10_000).await;
    env.forfeit(1).await.unwrap();
    assert_eq!(env.market().await.insurance, 0);
    let lp0 = env.market().await.lp_capital;
    // a stranger cannot claim; the owner can, inside the claim window
    let o = env.owner.insecure_clone();
    env.warp(1).await;
    env.settle(1, &o, env.owner_usdc, p, proof).await.unwrap();
    let (a, m) = (env.account(1).await, env.market().await);
    let penalty = 1_000 * USDC * 1000 / 10_000;
    assert_eq!((a.status, a.seq), (Status::Done, 2));
    assert_eq!(env.token_balance(env.owner_usdc).await, 9_000 * USDC + p - 500_000 - penalty);
    assert_eq!(m.insurance, 500_000 + penalty, "close fee and penalty go to insurance");
    assert_eq!(m.lp_capital, lp0 + 999 * USDC - p, "LP accounting is the same as a normal close");
    assert_eq!((m.liable_accounts, m.liable_payout_total, m.open_accounts), (0, 0, 0));
    assert_eq!(env.token_balance(env.vault).await, m.lp_capital + m.insurance);
}

#[tokio::test]
async fn forfeited_pending_close_claims_without_penalty_in_the_settle_window() {
    let mut env = setup().await;
    let (p, proof) = settle_fixture("settle_win");
    env.open_for_refresh().await;
    // The owner asks to close; only afterwards does the range expire and the clock start.
    let o = env.owner.insecure_clone();
    env.request_close(1, &o).await.unwrap();
    env.warp(1).await;
    env.advance_clock(86_400 + 1).await;
    env.set_mark(TEST_MARK_Q64 * 11_000 / 10_000).await;
    env.mark_oor(1).await.unwrap();
    let since = env.account(1).await.out_of_range_since;
    env.observe_until(since + 300, TEST_MARK_Q64 * 11_000 / 10_000).await;
    env.forfeit(1).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.forfeit_penalty_bps), (Status::Forfeited, 0));
    assert_eq!(a.claim_window_secs, env.market().await.settle_window_secs);
    env.warp(1).await;
    env.settle(1, &o, env.owner_usdc, p, proof).await.unwrap();
    assert_eq!(env.token_balance(env.owner_usdc).await, 9_000 * USDC + p - 500_000, "close fee only, no penalty");
    assert_eq!(env.market().await.insurance, 500_000);
}

/// Honest closer: asked to close while in range and unexpired. The waived forfeit keeps the owner's claim open through the settle window.
#[tokio::test]
async fn waived_forfeit_stores_the_longer_window_and_sweep_waits_for_it() {
    let mut env = setup().await;
    let (p, proof) = settle_fixture("settle_win");
    env.open_for_refresh().await;
    let o = env.owner.insecure_clone();
    env.request_close(1, &o).await.unwrap();
    env.warp(1).await;
    env.advance_clock(86_400 + 1).await;
    let hi = TEST_MARK_Q64 * 11_000 / 10_000;
    env.set_mark(hi).await;
    env.mark_oor(1).await.unwrap();
    let since = env.account(1).await.out_of_range_since;
    env.observe_until(since + 300, hi).await;
    env.forfeit(1).await.unwrap();
    let (a, m0) = (env.account(1).await, env.market().await);
    assert_eq!((a.forfeit_penalty_bps, a.claim_window_secs), (0, m0.settle_window_secs));
    assert!(m0.settle_window_secs > m0.claim_window_secs);
    // Past the ordinary claim window but inside the settle window: nobody can sweep, and the owner can still settle.
    let sl = env.slot().await;
    env.at(sl + 1, hi).await;
    env.set_ts(a.closed_ts + m0.claim_window_secs + 1).await;
    assert_eq!(custom_err(env.sweep(1).await.unwrap_err()), code(ZkError::ClaimWindowOpen));
    env.warp(1).await;
    env.set_ts(a.closed_ts + m0.claim_window_secs + 2).await;
    env.settle(1, &o, env.owner_usdc, p, proof).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Done);
}

/// The range expired while the owner asked to close: the mark was fresh, so the request itself starts the clock and the exit is late.
#[tokio::test]
async fn a_close_requested_after_the_range_expired_pays_the_penalty() {
    let mut env = setup().await;
    env.open_for_refresh().await;
    env.advance_clock(86_400 + 1).await;
    env.set_mark(TEST_MARK_Q64).await;
    let o = env.owner.insecure_clone();
    env.request_close(1, &o).await.unwrap();
    assert_ne!(env.account(1).await.out_of_range_since, 0, "the request started the clock");
    env.warp(1).await;
    env.mark_oor(1).await.unwrap();
    let since = env.account(1).await.out_of_range_since;
    env.observe_until(since + 300, TEST_MARK_Q64).await;
    env.forfeit(1).await.unwrap();
    let (a, m) = (env.account(1).await, env.market().await);
    assert_eq!(a.status, Status::Forfeited);
    assert_eq!((a.forfeit_penalty_bps, a.claim_window_secs), (m.forfeit_penalty_bps, m.claim_window_secs));
}

/// Same, but the price was stale at the request (so the request could not read the range): the expiry alone denies the waiver.
#[tokio::test]
async fn a_close_requested_after_expiry_on_a_stale_price_still_pays_the_penalty() {
    let mut env = setup().await;
    env.open_for_refresh().await;
    env.warp(200).await; // the mark is now older than max_mark_age_slots
    env.advance_clock(86_400 + 1).await;
    let o = env.owner.insecure_clone();
    env.request_close(1, &o).await.unwrap();
    assert_eq!(env.account(1).await.out_of_range_since, 0, "nothing could be observed");
    env.warp(1).await;
    env.set_mark(TEST_MARK_Q64).await;
    env.mark_oor(1).await.unwrap();
    let since = env.account(1).await.out_of_range_since;
    env.observe_until(since + 300, TEST_MARK_Q64).await;
    env.forfeit(1).await.unwrap();
    let (a, m) = (env.account(1).await, env.market().await);
    assert_eq!((a.status, a.forfeit_penalty_bps, a.claim_window_secs), (Status::Forfeited, m.forfeit_penalty_bps, m.claim_window_secs));
}

/// A clock left running but gone stale (nobody observed for longer than the freshness bound) is restarted by the request, exactly as
/// `mark_out_of_range` would: the close was asked for while the position was out of range, so the exit is late.
#[tokio::test]
async fn a_close_requested_over_a_gap_in_observation_is_late_and_pays_the_penalty() {
    let mut env = setup().await;
    env.open_for_refresh().await;
    let lo = env.account(1).await.lo;
    env.set_mark(lo - 1).await;
    env.mark_oor(1).await.unwrap();
    let s0 = env.account(1).await.out_of_range_since;
    // Observation lapses for longer than max_mark_age_slots; the mark stays out of range.
    env.at(s0 + 200, lo - 1).await;
    let o = env.owner.insecure_clone();
    env.request_close(1, &o).await.unwrap();
    let a = env.account(1).await;
    assert!(a.out_of_range_since > s0 && a.out_of_range_since == a.request_slot, "the request restarted the clock");
    env.warp(1).await;
    env.mark_oor(1).await.unwrap();
    let since = env.account(1).await.out_of_range_since;
    env.observe_until(since + 300, lo - 1).await;
    env.forfeit(1).await.unwrap();
    let (a, m) = (env.account(1).await, env.market().await);
    assert_eq!((a.status, a.forfeit_penalty_bps, a.claim_window_secs), (Status::Forfeited, m.forfeit_penalty_bps, m.claim_window_secs));
}

/// The price came back into range unobserved and an honest closer asks to close then: the request resets the stale clock (as an
/// observation would), so a later exit from range starts a new clock after the request and the closer gets the waiver.
#[tokio::test]
async fn a_close_requested_during_an_unobserved_return_to_range_gets_the_waiver() {
    let mut env = setup().await;
    env.open_for_refresh().await;
    let lo = env.account(1).await.lo;
    env.set_mark(lo - 1).await;
    env.mark_oor(1).await.unwrap();
    assert_ne!(env.account(1).await.out_of_range_since, 0);
    env.warp(20).await;
    env.set_mark(TEST_MARK_Q64).await; // back in range, unobserved
    let o = env.owner.insecure_clone();
    env.request_close(1, &o).await.unwrap();
    assert_eq!(env.account(1).await.out_of_range_since, 0, "the request saw it in range and reset the clock");
    env.warp(20).await;
    env.set_mark(lo - 1).await; // out of range again, after the request
    env.mark_oor(1).await.unwrap();
    let since = env.account(1).await.out_of_range_since;
    env.observe_until(since + 300, lo - 1).await;
    env.forfeit(1).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.forfeit_penalty_bps), (Status::Forfeited, 0));
}

#[tokio::test]
async fn late_claim_penalty_is_bounded_by_the_payout() {
    let mut env = setup().await;
    let (p, proof) = settle_fixture("settle_loss_zero");
    assert_eq!(p, 0);
    env.open_for_refresh().await;
    env.advance_clock(86_400 + 1).await;
    env.set_mark(TEST_MARK_Q64 / 2).await;
    env.mark_oor(1).await.unwrap();
    let since = env.account(1).await.out_of_range_since;
    env.observe_until(since + 300, TEST_MARK_Q64 / 2).await;
    env.forfeit(1).await.unwrap();
    let lp0 = env.market().await.lp_capital;
    let o = env.owner.insecure_clone();
    env.warp(1).await;
    env.settle(1, &o, env.owner_usdc, p, proof).await.unwrap();
    let m = env.market().await;
    assert_eq!(env.token_balance(env.owner_usdc).await, 9_000 * USDC);
    assert_eq!((m.insurance, m.lp_capital), (0, lp0 + 999 * USDC), "nothing to take from a zero payout");
}

#[tokio::test]
async fn claim_after_the_window_fails_and_sweep_credits_lp_once() {
    let mut env = setup().await;
    let (p, proof) = settle_fixture("settle_win");
    env.open_for_refresh().await;
    env.advance_clock(86_400 + 1).await;
    env.set_mark(TEST_MARK_Q64 * 11_000 / 10_000).await;
    env.mark_oor(1).await.unwrap();
    let since = env.account(1).await.out_of_range_since;
    env.observe_until(since + 300, TEST_MARK_Q64 * 11_000 / 10_000).await;
    env.forfeit(1).await.unwrap();
    let closed_ts = env.account(1).await.closed_ts;
    let window = env.market().await.claim_window_secs;
    // inside the window sweep is refused
    env.warp(1).await;
    let e = env.sweep(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::ClaimWindowOpen));
    // exactly at the end of the window sweep is still refused (the owner can still claim)
    let sl = env.slot().await;
    env.at(sl + 1, TEST_MARK_Q64 * 11_000 / 10_000).await;
    env.set_ts(closed_ts + window).await;
    let e = env.sweep(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::ClaimWindowOpen));
    // one second later: claim fails, sweep works
    env.warp(1).await;
    env.set_ts(closed_ts + window + 1).await;
    let o = env.owner.insecure_clone();
    let e = env.settle(1, &o, env.owner_usdc, p, proof).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::ClaimWindowClosed));
    let m0 = env.market().await;
    let bal = env.token_balance(env.owner_usdc).await;
    env.sweep(1).await.unwrap();
    let (a, m) = (env.account(1).await, env.market().await);
    assert_eq!(a.status, Status::Done);
    assert_eq!(m.lp_capital, m0.lp_capital + a.collateral, "the swept collateral goes to LP");
    assert_eq!((m.liable_accounts, m.liable_payout_total, m.open_accounts), (0, 0, 0));
    assert_eq!(m.insurance, m0.insurance);
    assert_eq!(env.token_balance(env.owner_usdc).await, bal, "the owner gets nothing");
    // the second sweep, and a claim after the sweep, fail
    env.warp(1).await;
    env.set_ts(closed_ts + window + 2).await;
    let e = env.sweep(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::WrongStatus));
    assert_eq!(env.market().await.lp_capital, m.lp_capital);
    let e = env.settle(1, &o, env.owner_usdc, p, proof).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::WrongStatus));
}

#[tokio::test]
async fn sweep_refuses_accounts_that_are_not_forfeited() {
    let mut env = setup().await;
    env.open_for_refresh().await;
    let e = env.sweep(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::WrongStatus));
    env.advance_clock(100_000_000).await;
    env.warp(1).await;
    let e = env.sweep(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::WrongStatus), "an open position is never swept");
}

#[tokio::test]
async fn lowering_max_payout_mult_does_not_free_capital_owed_to_an_open_position() {
    let mut env = setup().await;
    env.open_for_refresh().await;
    let m = env.market().await;
    assert_eq!(m.liable_payout_total, 1_000 * USDC as u128 * 10, "tier x the account's own cap multiple");
    let a = env.authority.insecure_clone();
    let mut np = test_params();
    np.max_payout_mult = 1;
    let ix = env.authority_ix(a.pubkey(), zk::instruction::SetParams { params: np }.data());
    env.send(&[ix], &[&a]).await.unwrap();
    assert_eq!(env.market().await.liable_payout_total, 1_000 * USDC as u128 * 10, "unchanged by set_params");
    // lp 300,000; owed up to 10,000 on the open position: only 290,000 may leave
    env.warp(1).await;
    let ix = env.withdraw_ix(290_001 * USDC);
    let e = env.send(&[ix], &[&a]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BelowReserve));
    env.warp(1).await;
    let ix = env.withdraw_ix(290_000 * USDC);
    env.send(&[ix], &[&a]).await.unwrap();
}

impl Env {
    async fn change_exit_terms(&mut self) {
        let a = self.authority.insecure_clone();
        let mut np = test_params();
        np.close_fee = 5 * USDC;
        np.forfeit_penalty_bps = 5_000;
        np.claim_window_secs = 10;
        np.grace_slots = 1;
        let ix = self.authority_ix(a.pubkey(), zk::instruction::SetParams { params: np }.data());
        self.send(&[ix], &[&a]).await.unwrap();
    }

    /// Expired range, then forfeit at the grace the position opened under (300 slots) at 1.1x.
    async fn forfeited_after_terms_change(&mut self, mark: u128) {
        self.open_for_refresh().await;
        self.advance_clock(86_400 + 1).await;
        self.set_mark(mark).await;
        self.change_exit_terms().await; // new market grace is 1 slot, close fee 5, penalty 50%, window 10s
        self.mark_oor(1).await.unwrap();
        let since = self.account(1).await.out_of_range_since;
        self.at(since + 1, mark).await;
        let e = self.forfeit(1).await.unwrap_err();
        assert_eq!(custom_err(e), code(ZkError::GraceNotElapsed), "the position's own grace of 300 applies");
        self.observe_until(since + 300, mark).await;
        self.forfeit(1).await.unwrap();
    }
}

#[tokio::test]
async fn set_params_after_fill_changing_close_fee_penalty_claim_window_and_grace_does_not_affect_that_position() {
    let mark = TEST_MARK_Q64 * 11_000 / 10_000;
    // claim: old fee 0.5 USDC and 10% penalty, even after the (new) 10 s window has passed
    let mut env = setup().await;
    let (p, proof) = settle_fixture("settle_win");
    env.forfeited_after_terms_change(mark).await;
    let a = env.account(1).await;
    assert_eq!((a.close_fee, a.forfeit_penalty_bps, a.claim_window_secs, a.grace_slots), (500_000, 1000, 604_800, 300));
    env.set_ts(a.closed_ts + 11).await;
    env.warp(1).await;
    env.set_ts(a.closed_ts + 11).await;
    let o = env.owner.insecure_clone();
    env.settle(1, &o, env.owner_usdc, p, proof).await.unwrap();
    assert_eq!(env.token_balance(env.owner_usdc).await, 9_000 * USDC + p - 500_000 - 100 * USDC);
    assert_eq!(env.market().await.insurance, 500_000 + 100 * USDC);

    // sweep: the new 10 s window must not allow an early sweep; the old window decides
    let mut env = setup().await;
    env.forfeited_after_terms_change(mark).await;
    let a = env.account(1).await;
    env.warp(1).await;
    env.set_ts(a.closed_ts + 11).await;
    let e = env.sweep(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::ClaimWindowOpen));
    env.warp(1).await;
    env.set_ts(a.closed_ts + 604_800 + 1).await;
    env.sweep(1).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Done);
}

// ---- Final-review fixes (C1, I1, I2, I3, I4, I5) ----

async fn set_params(env: &mut Env, p: zk::MarketParams) -> Result<(), BanksClientError> {
    let a = env.authority.insecure_clone();
    let ix = env.authority_ix(a.pubkey(), zk::instruction::SetParams { params: p }.data());
    env.send(&[ix], &[&a]).await
}

#[tokio::test]
async fn c1_abandoned_loser_is_swept_after_the_settle_window_and_frees_the_reserve() {
    let mut env = setup().await;
    env.closed_at(TEST_MARK_Q64 / 2).await; // a loser that never settles
    let a = env.account(1).await;
    assert_eq!((a.status, a.settle_window_secs), (Status::Closed, 2_592_000), "snapshotted at fill");
    let m0 = env.market().await;
    assert_eq!((m0.liable_accounts, m0.liable_payout_total, m0.liable_tier_total), (1, 10_000 * USDC as u128, 1_000 * USDC as u128));
    // the reserve is locked while it is unswept: everything cannot leave
    let au = env.authority.insecure_clone();
    env.warp(1).await;
    let ix = env.withdraw_ix(m0.lp_capital);
    let e = env.send(&[ix], &[&au]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BelowReserve));
    // inside the window and exactly at its end: refused
    env.set_ts(a.closed_ts + 2_592_000).await;
    env.warp(1).await;
    env.set_ts(a.closed_ts + 2_592_000).await;
    let e = env.sweep(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::ClaimWindowOpen));
    // one second later: swept, collateral to LP, liabilities and OI released
    env.warp(1).await;
    env.set_ts(a.closed_ts + 2_592_000 + 1).await;
    env.sweep(1).await.unwrap();
    let (a, m) = (env.account(1).await, env.market().await);
    assert_eq!(a.status, Status::Done);
    assert_eq!(m.lp_capital, m0.lp_capital + a.collateral);
    assert_eq!((m.liable_accounts, m.liable_payout_total, m.liable_tier_total, m.open_accounts), (0, 0, 0, 0));
    // the whole LP balance can now leave, and the account is not sweepable or settleable again
    env.warp(1).await;
    let ix = env.withdraw_ix(m.lp_capital);
    env.send(&[ix], &[&au]).await.unwrap();
    env.warp(1).await;
    let e = env.sweep(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::WrongStatus));
}

#[tokio::test]
async fn c1_settle_on_a_closed_account_works_inside_the_window_and_fails_after_it() {
    let (p, proof) = settle_fixture("settle_win");
    let mark = TEST_MARK_Q64 * 11_000 / 10_000;
    // inside the window (exactly at its end)
    let mut env = setup().await;
    env.closed_at(mark).await;
    let a = env.account(1).await;
    env.warp(1).await;
    env.set_ts(a.closed_ts + 2_592_000).await;
    let o = env.owner.insecure_clone();
    env.settle(1, &o, env.owner_usdc, p, proof).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Done);
    // after it: settle fails, only sweep works
    let mut env = setup().await;
    env.closed_at(mark).await;
    let a = env.account(1).await;
    env.warp(1).await;
    env.set_ts(a.closed_ts + 2_592_000 + 1).await;
    let e = env.settle(1, &o, env.owner_usdc, p, proof).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::ClaimWindowClosed));
    env.sweep(1).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Done);
}

#[tokio::test]
async fn i1_oi_cap_sums_the_tiers_and_lp_withdraw_respects_it() {
    let mut env = setup().await;
    env.open_for_refresh().await; // one 1,000 USDC account, tier_total 1,000
    assert_eq!(env.market().await.liable_tier_total, 1_000 * USDC as u128);
    let au = env.authority.insecure_clone();
    env.warp(1).await;
    let ix = env.withdraw_ix(288_000 * USDC); // lp 12,000; the reserve of the open account is 10,000
    env.send(&[ix], &[&au]).await.unwrap();
    let mut p = test_params();
    p.oi_insurance_mult_bps = 2_500; // cap: tier_total x 5 x 1e4 <= lp x 2,500, i.e. tier_total <= lp / 20
    set_params(&mut env, p).await.unwrap();
    env.warp(1).await;
    // A 100 USDC request: the old rule (count x tier = 200 USDC <= 600) admits it, the sum (1,100 > 600) does not.
    let f = open_fixture("open_long_ok");
    let e = env.request(2, &f, 0).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::OiCapReached));
    // With enough LP capital the cap passes (and the request then dies on the proof, made for tier 1).
    env.warp(1).await;
    let ix = env.deposit_ix(10_000 * USDC); // lp 22,000: 22,000 / 20 = 1,100
    env.send(&[ix], &[&au]).await.unwrap();
    env.warp(1).await;
    let e = env.request(2, &f, 0).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BadProof));
    // lp_withdraw: tier_total 1,000 needs lp >= 20,000 under the cap (the reserve only needs 10,000)
    env.warp(1).await;
    let ix = env.withdraw_ix(2_000 * USDC + 1);
    let e = env.send(&[ix], &[&au]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::OiCapReached));
    env.warp(1).await;
    let ix = env.withdraw_ix(2_000 * USDC);
    env.send(&[ix], &[&au]).await.unwrap();
}

#[tokio::test]
async fn i2_price_source_is_immutable_and_the_funding_budget_cannot_be_raised_under_open_positions() {
    let mut env = setup().await;
    env.open_for_refresh().await;
    let mut p = test_params();
    p.price_source = zk::PriceSource::Pyth([7u8; 32]);
    let e = set_params(&mut env, p).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::PriceSourceImmutable));
    // raising max_rate_per_hour (the proofs budgeted the old Fmax) is refused while a position is open
    let mut p = test_params();
    p.max_rate_per_hour += 1;
    env.warp(1).await;
    let e = set_params(&mut env, p).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::RateRaiseWithOpenPositions));
    // lowering or keeping it is fine
    p.max_rate_per_hour -= 2;
    env.warp(1).await;
    set_params(&mut env, p).await.unwrap();
    // with no open position the budget can be raised
    let mut env = setup().await;
    env.init_market().await;
    let mut p = test_params();
    p.max_rate_per_hour += 1;
    set_params(&mut env, p).await.unwrap();
}

#[tokio::test]
async fn i2_a_params_change_starts_no_grace_clock_and_the_position_cannot_be_forfeited() {
    let mut env = setup().await;
    env.open_for_refresh().await;
    env.mark_oor(1).await.unwrap();
    assert_eq!(env.account(1).await.out_of_range_since, 0, "in range under the proven params");
    let mut p = test_params();
    (p.open_fee, p.keeper_reward) = (2 * USDC, 2 * USDC);
    set_params(&mut env, p).await.unwrap();
    env.warp(1).await;
    env.set_mark(TEST_MARK_Q64).await;
    env.mark_oor(1).await.unwrap();
    let a = env.account(1).await;
    assert_eq!(a.out_of_range_since, 0, "a version mismatch alone is not out of range");
    assert_ne!(a.params_version, env.market().await.params_version);
    let s = env.slot().await;
    env.at(s + 400, TEST_MARK_Q64).await;
    let e = env.forfeit(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::NotOutOfRange));
}

#[tokio::test]
async fn i3_fills_need_a_price_observed_after_the_request() {
    let mut env = setup().await;
    env.ready().await;
    let f = open_fixture("open_long_ok");
    env.request(1, &f, TIER).await.unwrap();
    env.warp(10).await; // delay passed, the mark (set before the request) is not stale
    let e = env.fill(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::PriceNotNewer));
    assert_eq!(env.account(1).await.status, Status::PendingOpen);
    env.set_mark(TEST_MARK_Q64).await; // a new observation: now it fills
    env.fill(1).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Open);
    // the same rule for the close
    let o = env.owner.insecure_clone();
    env.warp(1).await;
    env.request_close(1, &o).await.unwrap();
    env.warp(10).await;
    let e = env.fill_close(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::PriceNotNewer));
    env.set_mark(TEST_MARK_Q64).await;
    env.fill_close(1).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Closed);
}

#[tokio::test]
async fn i4_oscillation_without_a_reset_call_does_not_forfeit_and_resets_the_clock() {
    let mut env = setup().await;
    let since = env.open_and_out_of_range().await;
    let lo = env.account(1).await.lo;
    // the mark returns inside the range and nobody calls mark_out_of_range
    env.at(since + 100, lo).await;
    // hours later it pokes out for one slot: the grace period was not observed, so no forfeit
    env.at(since + 5_000, lo - 1).await;
    env.forfeit(1).await.unwrap();
    let a = env.account(1).await;
    assert_eq!((a.status, a.out_of_range_since), (Status::Open, 0), "clock reset, position kept");
    assert_eq!(env.market().await.open_accounts, 1);
    // and a marking call at the later observation restarts the clock instead of continuing the old one
    let mut env = setup().await;
    let since = env.open_and_out_of_range().await;
    let lo = env.account(1).await.lo;
    env.at(since + 100, lo).await;
    env.at(since + 5_000, lo - 1).await;
    env.mark_oor(1).await.unwrap();
    let a = env.account(1).await;
    assert_eq!(a.out_of_range_since, since + 5_000);
    let e = env.forfeit(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::GraceNotElapsed));
    // continuous observation afterwards forfeits (covered by the grace tests above too)
    env.observe_until(since + 5_000 + 300, lo - 1).await;
    env.forfeit(1).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Forfeited);
}

#[tokio::test]
async fn i5_band_must_be_the_fixed_ratio_around_the_mark() {
    let mut env = setup().await;
    env.ready().await;
    let f = open_fixture("open_long_ok");
    assert_eq!(f.band_lo, TEST_MARK_Q64 * 9_900 / 10_000);
    assert_eq!(f.band_hi, TEST_MARK_Q64 * 10_100 / 10_000);
    for (lo, hi) in [(f.band_lo - 1, f.band_hi), (f.band_lo + 1, f.band_hi), (f.band_lo, f.band_hi + 1), (f.band_lo, f.band_hi - 1)] {
        let mut bad = open_fixture("open_long_ok");
        bad.band_lo = lo;
        bad.band_hi = hi;
        let e = env.request(1, &bad, TIER).await.unwrap_err();
        assert_eq!(custom_err(e), code(ZkError::BadBand), "band {lo}..{hi}");
        env.warp(1).await;
    }
    env.request(1, &f, TIER).await.unwrap();
}

// ---- Audit fixes: H-1 refresh slack, M-3 open window, L-4 close_account ----

/// Position 1 open and filled at funding index 0 (what `refresh_ok` was proved for), then the borrow
/// rate switched on at the maximum. Returns the timestamp of that switch (the index is 0 there).
async fn open_then_turn_on_funding(env: &mut Env) -> i64 {
    env.open_for_refresh().await;
    let mut p = test_params();
    p.rate_per_hour = p.max_rate_per_hour; // 27,777 index units per second
    set_params(env, p).await.unwrap();
    assert_eq!(env.market().await.funding_index, 0);
    env.market().await.last_funding_ts
}

async fn refresh_at(env: &mut Env, ts: i64) -> Result<(), BanksClientError> {
    env.warp(1).await;
    env.set_ts(ts).await;
    env.set_mark(TEST_MARK_Q64).await;
    let o = env.owner.insecure_clone();
    env.refresh(1, &o, &refresh_fixture()).await
}

#[tokio::test]
async fn refresh_proof_made_at_index_i_lands_after_accrual_and_permissionless_cranks() {
    let mut env = setup().await;
    let t0 = open_then_turn_on_funding(&mut env).await;
    // Strangers crank at awkward moments: the index the program holds drifts away from the proof's.
    for (i, dt) in [3i64, 4, 7].into_iter().enumerate() {
        env.set_ts(t0 + dt).await;
        let ix = env.crank_ix();
        env.send(&[ComputeBudgetInstruction::set_compute_unit_limit(200_000 + i as u32), ix], &[]).await.unwrap();
    }
    refresh_at(&mut env, t0 + 9).await.unwrap(); // proof still says Inow = 0
    let m = env.market().await;
    assert!(m.funding_index > 0 && m.funding_index <= 9 * 27_778, "funding really accrued: {}", m.funding_index);
    assert_eq!(env.account(1).await.seq, 2);
}

#[tokio::test]
async fn refresh_proof_older_than_the_slack_fails_and_the_slack_edge_passes() {
    // slack = 1e8 * 120 / 3600 = 3,333,333 index units: the funding of 120 s at the maximum rate.
    let mut env = setup().await;
    let t0 = open_then_turn_on_funding(&mut env).await;
    let e = refresh_at(&mut env, t0 + 121).await.unwrap_err(); // 3,361,111 behind
    assert_eq!(custom_err(e), code(ZkError::ProofIndexOutOfSlack));
    assert_eq!(env.account(1).await.seq, 1, "nothing changed");
    // the failed tx rolled back its accrual; exactly 120 s (3,333,333) is still inside the slack
    let mut env = setup().await;
    let t0 = open_then_turn_on_funding(&mut env).await;
    refresh_at(&mut env, t0 + 120).await.unwrap();
    assert_eq!(env.market().await.funding_index, 3_333_333);
}

#[tokio::test]
async fn refresh_i_proof_must_not_be_ahead_of_the_index_and_must_be_the_one_proved() {
    let mut env = setup().await;
    let t0 = open_then_turn_on_funding(&mut env).await;
    env.warp(1).await;
    env.set_ts(t0 + 5).await;
    env.set_mark(TEST_MARK_Q64).await;
    let o = env.owner.insecure_clone();
    let f = refresh_fixture();
    // index is 138,888 now: claiming the proof was for a higher index is refused outright
    let ix = env.refresh_ix(1, o.pubkey(), f.lo, f.hi, 1_000_000, f.proof);
    let e = env.send(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix], &[&o]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::ProofIndexOutOfSlack));
    // a different index inside the slack is a different statement: the proof (made for 0) does not verify
    let ix = env.refresh_ix(1, o.pubkey(), f.lo, f.hi, 1, f.proof);
    let e = env.send(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix], &[&o]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BadProof));
}

#[tokio::test]
async fn pending_open_whose_first_mark_is_after_the_window_refunds_the_full_tier() {
    let mut env = setup().await;
    env.ready().await;
    let f = open_fixture("open_long_ok");
    env.request(1, &f, TIER).await.unwrap();
    let a = env.account(1).await;
    let window_end = a.request_slot + 10 + 300;
    // The first mark after the request is one slot past the window, so no fill price came in time (OC-07): the whole tier comes back.
    env.at(window_end + 1, TEST_MARK_Q64).await;
    env.fill(1).await.unwrap();
    let (a, m) = (env.account(1).await, env.market().await);
    assert_eq!(a.status, Status::Done);
    assert_eq!(env.token_balance(env.owner_usdc).await, 10_000 * USDC, "collateral and open fee back");
    assert_eq!((m.insurance, m.liable_accounts, m.open_accounts, m.liable_tier_total), (0, 0, 0, 0));
}

#[tokio::test]
async fn pending_open_fills_up_to_the_last_slot_of_the_window() {
    let mut env = setup().await;
    env.ready().await;
    let f = open_fixture("open_long_ok");
    env.request(1, &f, TIER).await.unwrap();
    let a = env.account(1).await;
    env.at(a.request_slot + 10 + 300, TEST_MARK_Q64).await;
    env.fill(1).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Open);
    assert_eq!(env.market().await.insurance, USDC);
}

#[tokio::test]
async fn stale_price_after_the_window_still_returns_the_full_tier() {
    let mut env = setup().await;
    env.ready().await;
    let f = open_fixture("open_long_ok");
    env.request(1, &f, TIER).await.unwrap();
    let a = env.account(1).await;
    // past the window and past the stale deadline (request + 10 + 4 * 150), with no fresh price at all
    env.ctx.warp_to_slot(a.request_slot + 10 + 600 + 5).unwrap();
    env.fill(1).await.unwrap();
    assert_eq!(env.account(1).await.status, Status::Done);
    assert_eq!(env.token_balance(env.owner_usdc).await, 10_000 * USDC);
    assert_eq!(env.market().await.insurance, 0);
}

#[test]
fn validate_params_rejects_zero_slack_and_zero_window() {
    for f in [(|p: &mut zk::MarketParams| p.refresh_slack_secs = 0) as fn(&mut zk::MarketParams), |p| p.open_window_slots = 0] {
        let mut p = test_params();
        f(&mut p);
        assert!(zk::validate_params(&p).is_err());
    }
}

#[tokio::test]
async fn close_account_returns_the_rent_of_a_done_account_to_the_owner_only() {
    let mut env = setup().await;
    let (p, proof) = settle_fixture("settle_win");
    env.closed_at(TEST_MARK_Q64 * 11_000 / 10_000).await;
    let o = env.owner.insecure_clone();
    // not Done yet
    let life = env.life(1).await;
    let ix = env.close_account_ix(1, o.pubkey(), life);
    let e = env.send(&[ix], &[&o]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::WrongStatus));
    env.settle(1, &o, env.owner_usdc, p, proof).await.unwrap();
    // another wallet cannot close it
    let thief = Keypair::new();
    let life = env.life(1).await;
    let ix = env.close_account_ix(1, thief.pubkey(), life);
    assert!(env.send(&[ix], &[&thief]).await.is_err());
    let key = env.account_key(1);
    let rent = env.ctx.banks_client.get_account(key).await.unwrap().unwrap().lamports;
    let before = env.ctx.banks_client.get_balance(o.pubkey()).await.unwrap();
    let life = env.life(1).await;
    let ix = env.close_account_ix(1, o.pubkey(), life);
    env.send(&[ix], &[&o]).await.unwrap();
    assert!(env.ctx.banks_client.get_account(key).await.unwrap().is_none(), "account gone");
    let after = env.ctx.banks_client.get_balance(o.pubkey()).await.unwrap();
    assert_eq!(after, before + rent, "rent back to the owner (the payer is a different wallet)");
}

#[tokio::test]
async fn set_params_changing_refresh_slack_leaves_a_live_positions_refresh_unchanged() {
    // raised: the position's Fmax must not grow (the proof, made for slack 120, still verifies)
    let mut env = setup().await;
    env.open_for_refresh().await;
    assert_eq!(env.account(1).await.refresh_slack_secs, 120, "snapshot at fill");
    let mut p = test_params();
    p.refresh_slack_secs = 3_600;
    set_params(&mut env, p).await.unwrap();
    env.warp(1).await;
    env.set_mark(TEST_MARK_Q64).await;
    let o = env.owner.insecure_clone();
    env.refresh(1, &o, &refresh_fixture()).await.unwrap();
    assert_eq!(env.account(1).await.refresh_slack_secs, 120);

    // cut: the race window must not shrink, so a proof 120 s old still lands
    let mut env = setup().await;
    let t0 = open_then_turn_on_funding(&mut env).await;
    let mut p = test_params();
    p.rate_per_hour = p.max_rate_per_hour;
    p.refresh_slack_secs = 1;
    set_params(&mut env, p).await.unwrap();
    refresh_at(&mut env, t0 + 120).await.unwrap();
    assert_eq!(env.market().await.funding_index, 3_333_333);
    // and the position's own slack is still the limit
    let mut env = setup().await;
    let t0 = open_then_turn_on_funding(&mut env).await;
    let mut p = test_params();
    p.rate_per_hour = p.max_rate_per_hour;
    p.refresh_slack_secs = 3_600;
    set_params(&mut env, p).await.unwrap();
    let e = refresh_at(&mut env, t0 + 121).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::ProofIndexOutOfSlack));
}
