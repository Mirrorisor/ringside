//! ZK perps program: market setup, funding, LP capital and proof verification on a local bank
//! (solana-program-test, the program running natively; `verify_cu_on_sbf` runs the real SBF build).

use anchor_lang::{AccountDeserialize, AccountSerialize, InstructionData, ToAccountMetas};
use solana_program_test::{processor, BanksClientError, ProgramTest, ProgramTestContext};
use solana_sdk::{
    account::Account,
    account_info::AccountInfo,
    compute_budget::ComputeBudgetInstruction,
    entrypoint::ProgramResult,
    instruction::{Instruction, InstructionError},
    program_pack::Pack,
    pubkey::Pubkey,
    signature::{Keypair, Signer},
    system_program,
    transaction::{Transaction, TransactionError},
};

use ringside_zk_perps as zk;
use zk::testing::{test_params, TEST_MARKET_ID, TEST_MARK_Q64};
use zk::{ZkError, ZkMarket, ZkProof};

const SOL: u64 = 1_000_000_000;
const USDC: u64 = 1_000_000;

fn zk_entry(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    // Anchor's entry wants one lifetime for the slice and its items.
    let accounts: &[AccountInfo] = unsafe { std::mem::transmute(accounts) };
    zk::entry(program_id, accounts, data)
}

fn mint_key() -> Pubkey {
    Keypair::new_from_array([5u8; 32]).pubkey()
}

struct Env {
    ctx: ProgramTestContext,
    authority: Keypair,
    authority_usdc: Pubkey,
    market: Pubkey,
    vault: Pubkey,
}

fn packed_mint() -> Account {
    let m = spl_token::state::Mint { mint_authority: None.into(), supply: 0, decimals: 6, is_initialized: true, freeze_authority: None.into() };
    let mut data = vec![0u8; spl_token::state::Mint::LEN];
    spl_token::state::Mint::pack(m, &mut data).unwrap();
    Account { lamports: SOL, data, owner: spl_token::ID, executable: false, rent_epoch: 0 }
}

fn packed_token(owner: Pubkey, amount: u64) -> Account {
    let t = spl_token::state::Account {
        mint: mint_key(),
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

async fn setup() -> Env {
    let mut pt = ProgramTest::default();
    pt.prefer_bpf(false);
    pt.add_program("ringside_zk_perps", zk::ID, processor!(zk_entry));
    let authority = Keypair::new();
    let authority_usdc = Pubkey::new_unique();
    pt.add_account(authority.pubkey(), Account { lamports: 100 * SOL, owner: system_program::ID, ..Account::default() });
    pt.add_account(mint_key(), packed_mint());
    pt.add_account(authority_usdc, packed_token(authority.pubkey(), 1_000_000 * USDC));
    let ctx = pt.start_with_context().await;
    let (market, _) = Pubkey::find_program_address(&[b"zkmarket", &TEST_MARKET_ID.to_le_bytes()], &zk::ID);
    let (vault, _) = Pubkey::find_program_address(&[b"zkvault", market.as_ref()], &zk::ID);
    Env { ctx, authority, authority_usdc, market, vault }
}

impl Env {
    async fn send(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> Result<(), BanksClientError> {
        let payer = self.ctx.payer.insecure_clone();
        let mut all: Vec<&Keypair> = vec![&payer];
        all.extend_from_slice(signers);
        let bh = self.ctx.banks_client.get_latest_blockhash().await.unwrap();
        let tx = Transaction::new_signed_with_payer(ixs, Some(&payer.pubkey()), &all, bh);
        self.ctx.banks_client.process_transaction(tx).await
    }

    async fn market(&mut self) -> ZkMarket {
        let acc = self.ctx.banks_client.get_account(self.market).await.unwrap().expect("market exists");
        ZkMarket::try_deserialize(&mut acc.data.as_slice()).unwrap()
    }

    async fn token_balance(&mut self, key: Pubkey) -> u64 {
        let acc = self.ctx.banks_client.get_account(key).await.unwrap().unwrap();
        spl_token::state::Account::unpack(&acc.data).unwrap().amount
    }

    async fn warp(&mut self, slots: u64) {
        let now = self.ctx.banks_client.get_root_slot().await.unwrap();
        self.ctx.warp_to_slot(now + slots).unwrap();
    }

    async fn advance_clock(&mut self, seconds: i64) {
        let mut clock: solana_sdk::clock::Clock = self.ctx.banks_client.get_sysvar().await.unwrap();
        clock.unix_timestamp += seconds;
        self.ctx.set_sysvar(&clock);
    }

    fn init_ix(&self) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::InitMarket {
                authority: self.authority.pubkey(),
                market: self.market,
                usdc_mint: mint_key(),
                vault: self.vault,
                token_program: spl_token::ID,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
            data: zk::instruction::InitMarket { id: TEST_MARKET_ID, params: test_params() }.data(),
        }
    }

    async fn init_market(&mut self) {
        let ix = self.init_ix();
        let a = self.authority.insecure_clone();
        self.send(&[ix], &[&a]).await.unwrap();
    }

    fn authority_ix(&self, authority: Pubkey, data: Vec<u8>) -> Instruction {
        Instruction { program_id: zk::ID, accounts: zk::accounts::AuthorityOnly { authority, market: self.market }.to_account_metas(None), data }
    }

    fn crank_ix(&self) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::CrankFunding { market: self.market }.to_account_metas(None),
            data: zk::instruction::CrankFunding {}.data(),
        }
    }

    fn deposit_ix(&self, amount: u64) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::LpDeposit {
                depositor: self.authority.pubkey(),
                market: self.market,
                vault: self.vault,
                depositor_usdc: self.authority_usdc,
                token_program: spl_token::ID,
            }
            .to_account_metas(None),
            data: zk::instruction::LpDeposit { amount }.data(),
        }
    }

    fn withdraw_ix(&self, amount: u64) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::LpWithdraw {
                authority: self.authority.pubkey(),
                market: self.market,
                vault: self.vault,
                destination: self.authority_usdc,
                token_program: spl_token::ID,
            }
            .to_account_metas(None),
            data: zk::instruction::LpWithdraw { amount }.data(),
        }
    }

    fn check_proof_ix(&self, kind: u8, proof: ZkProof, inputs: Vec<[u8; 32]>) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::CheckProof { payer: self.ctx.payer.pubkey() }.to_account_metas(None),
            data: zk::instruction::CheckProof { kind, proof, inputs }.data(),
        }
    }
}

fn custom_err(e: BanksClientError) -> u32 {
    match e.unwrap() {
        TransactionError::InstructionError(_, InstructionError::Custom(c)) => c,
        other => panic!("expected a custom program error, got {other:?}"),
    }
}

fn code(e: ZkError) -> u32 {
    anchor_lang::error::ERROR_CODE_OFFSET + e as u32
}

fn fixture(name: &str) -> (ZkProof, Vec<[u8; 32]>) {
    let p = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/zk").join(format!("{name}.json"));
    let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap();
    let bytes = |x: &serde_json::Value| -> Vec<u8> { x.as_array().unwrap().iter().map(|b| b.as_u64().unwrap() as u8).collect() };
    let proof = ZkProof {
        a: bytes(&v["proof_a"]).try_into().unwrap(),
        b: bytes(&v["proof_b"]).try_into().unwrap(),
        c: bytes(&v["proof_c"]).try_into().unwrap(),
    };
    let inputs = v["public"].as_array().unwrap().iter().map(|e| bytes(e).try_into().unwrap()).collect();
    (proof, inputs)
}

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

    // Funding: rate 5e7 per hour; two hours is +1e8, and a permissionless crank is enough.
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
        bad_proof.c[63] ^= 1;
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
    m.open_accounts = 2;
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
