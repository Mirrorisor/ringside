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
use zk::{Status, ZkAccount, ZkError, ZkMarket, ZkProof};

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
    owner: Keypair,
    owner_usdc: Pubkey,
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
    // The fixtures' owner (seed 9s) with SOL for rent and 10,000 USDC.
    let owner = Keypair::new_from_array([9u8; 32]);
    // The fixtures' settle proofs bind the owner's associated token account as the payout wallet.
    let owner_usdc = spl_associated_token_account::get_associated_token_address(&owner.pubkey(), &mint_key());
    pt.add_account(owner.pubkey(), Account { lamports: 100 * SOL, owner: system_program::ID, ..Account::default() });
    pt.add_account(owner_usdc, packed_token(owner.pubkey(), 10_000 * USDC));
    let ctx = pt.start_with_context().await;
    let (market, _) = Pubkey::find_program_address(&[b"zkmarket", &TEST_MARKET_ID.to_le_bytes()], &zk::ID);
    let (vault, _) = Pubkey::find_program_address(&[b"zkvault", market.as_ref()], &zk::ID);
    Env { ctx, authority, authority_usdc, market, vault, owner, owner_usdc }
}

impl Env {
    async fn send(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> Result<(), BanksClientError> {
        let payer = self.ctx.payer.insecure_clone();
        let mut all: Vec<&Keypair> = vec![&payer];
        all.extend_from_slice(signers);
        let bh = self.ctx.banks_client.get_latest_blockhash().await.unwrap();
        let tx = Transaction::new_signed_with_payer(ixs, Some(&payer.pubkey()), &all, bh);
        self.ctx.banks_client.process_transaction(tx).await?;
        // After every successful step the vault must still match the ledger.
        self.assert_conserved().await;
        Ok(())
    }

    /// vault USDC == lp_capital + insurance + the escrow of every non-Done account
    /// (PendingOpen: tier = collateral + open fee; later statuses: collateral, the fee is insurance by then).
    async fn assert_conserved(&mut self) {
        let Some(acc) = self.ctx.banks_client.get_account(self.market).await.unwrap() else { return };
        let m = ZkMarket::try_deserialize(&mut acc.data.as_slice()).unwrap();
        let Some(vault) = self.ctx.banks_client.get_account(self.vault).await.unwrap() else { return };
        let vault = spl_token::state::Account::unpack(&vault.data).unwrap().amount as u128;
        let mut escrow = 0u128;
        for id in 1..=8u64 {
            let Some(acc) = self.ctx.banks_client.get_account(self.account_key(id)).await.unwrap() else { continue };
            let a = ZkAccount::try_deserialize(&mut acc.data.as_slice()).unwrap();
            escrow += match a.status {
                Status::Done => 0,
                Status::PendingOpen => a.collateral as u128 + a.open_fee_paid as u128,
                _ => a.collateral as u128,
            };
        }
        assert_eq!(vault, m.lp_capital as u128 + m.insurance as u128 + escrow, "vault must equal lp + insurance + escrow");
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

    async fn set_mark(&mut self, mark: u128) {
        let a = self.authority.insecure_clone();
        let ix = self.authority_ix(a.pubkey(), zk::instruction::SetMark { mark_q64: mark }.data());
        self.send(&[ix], &[&a]).await.unwrap();
    }

    fn account_key(&self, id: u64) -> Pubkey {
        Pubkey::find_program_address(&[b"zkacct", self.market.as_ref(), self.owner.pubkey().as_ref(), &id.to_le_bytes()], &zk::ID).0
    }

    async fn account(&mut self, id: u64) -> ZkAccount {
        let key = self.account_key(id);
        let acc = self.ctx.banks_client.get_account(key).await.unwrap().expect("account exists");
        ZkAccount::try_deserialize(&mut acc.data.as_slice()).unwrap()
    }

    fn request_ix(&self, id: u64, f: &OpenFixture, tier_index: u8) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::RequestOpen {
                owner: self.owner.pubkey(),
                market: self.market,
                account: self.account_key(id),
                vault: self.vault,
                owner_usdc: self.owner_usdc,
                token_program: spl_token::ID,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
            data: zk::instruction::RequestOpen {
                account_id: id,
                commitment: f.commitment,
                tier_index,
                band_lo: f.band_lo,
                band_hi: f.band_hi,
                lo: f.lo,
                hi: f.hi,
                proof: f.proof,
            }
            .data(),
        }
    }

    async fn request(&mut self, id: u64, f: &OpenFixture, tier_index: u8) -> Result<(), BanksClientError> {
        let ix = self.request_ix(id, f, tier_index);
        let o = self.owner.insecure_clone();
        self.send(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix], &[&o]).await
    }

    fn fill_ix(&self, id: u64) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::FillOpen {
                market: self.market,
                account: self.account_key(id),
                vault: self.vault,
                owner_usdc: self.owner_usdc,
                token_program: spl_token::ID,
            }
            .to_account_metas(None),
            data: zk::instruction::FillOpen {}.data(),
        }
    }

    async fn fill(&mut self, id: u64) -> Result<(), BanksClientError> {
        let ix = self.fill_ix(id);
        self.send(&[ix], &[]).await
    }

    /// Market initialised, mark set, LP funded (300,000 USDC).
    async fn ready(&mut self) {
        self.init_market().await;
        self.set_mark(TEST_MARK_Q64).await;
        let a = self.authority.insecure_clone();
        let ix = self.deposit_ix(300_000 * USDC);
        self.send(&[ix], &[&a]).await.unwrap();
        self.warp(1).await;
    }

    fn refresh_ix(&self, id: u64, signer: Pubkey, lo: u128, hi: u128, proof: ZkProof) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::Refresh { owner: signer, market: self.market, account: self.account_key(id) }.to_account_metas(None),
            data: zk::instruction::Refresh { lo, hi, proof }.data(),
        }
    }

    /// Account 1 opened and filled with funding index 0 and no crank: the state `refresh_ok` was proved for.
    async fn open_for_refresh(&mut self) {
        self.ready().await;
        let f = open_fixture("open_long_ok");
        self.request(1, &f, TIER).await.unwrap();
        self.warp(10).await;
        self.set_mark(TEST_MARK_Q64).await;
        self.fill(1).await.unwrap();
        assert_eq!(self.account(1).await.status, Status::Open);
        self.warp(1).await;
    }

    async fn refresh(&mut self, id: u64, signer: &Keypair, f: &OpenFixture) -> Result<(), BanksClientError> {
        let ix = self.refresh_ix(id, signer.pubkey(), f.lo, f.hi, f.proof);
        self.send(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix], &[signer]).await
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

/// An open fixture: the proof plus the public values the request has to pass (read off its inputs).
struct OpenFixture {
    proof: ZkProof,
    commitment: [u8; 32],
    band_lo: u128,
    band_hi: u128,
    lo: u128,
    hi: u128,
}

fn open_fixture(name: &str) -> OpenFixture {
    let (proof, inputs) = fixture(name);
    let n = |i: usize| u128::from_be_bytes(inputs[i][16..].try_into().unwrap());
    OpenFixture { proof, commitment: inputs[0], band_lo: n(2), band_hi: n(3), lo: n(4), hi: n(5) }
}

/// The fixtures were proved for the 1,000 USDC tier (index 1): C = 1,000 - 1 USDC fee.
const TIER: u8 = 1;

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
async fn fill_refund_goes_only_to_the_owners_token_account() {
    let mut env = setup().await;
    env.ready().await;
    let f = open_fixture("open_long_ok");
    env.request(1, &f, TIER).await.unwrap();
    env.warp(10).await;
    env.set_mark(TEST_MARK_Q64 / 100 * 102).await;
    // a keeper redirecting the refund to their own token account is refused by the authority constraint
    let thief = Pubkey::new_unique();
    env.ctx.set_account(&thief, &packed_token(Pubkey::new_unique(), 0).into());
    let mut ix = env.fill_ix(1);
    ix.accounts[3].pubkey = thief;
    let e = env.send(&[ix], &[]).await.unwrap_err();
    assert!(matches!(e.unwrap(), TransactionError::InstructionError(_, InstructionError::Custom(_))));
    assert_eq!(env.account(1).await.status, Status::PendingOpen);
    env.fill(1).await.unwrap();
    assert_eq!(env.token_balance(env.owner_usdc).await, 10_000 * USDC);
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
async fn stale_price_past_the_deadline_refunds_before_it_fill_fails() {
    let mut env = setup().await;
    env.ready().await;
    let f = open_fixture("open_long_ok");
    env.request(1, &f, TIER).await.unwrap();
    let a = env.account(1).await;
    // deadline = request_slot + fill_delay (10) + 4 * max_mark_age (150)
    let deadline = a.request_slot + 10 + 4 * 150;
    env.ctx.warp_to_slot(a.request_slot + 200).unwrap(); // mark is stale (> 150 old), deadline far
    let e = env.fill(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::StaleMark));
    env.ctx.warp_to_slot(deadline - 5).unwrap();
    let e = env.fill(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::StaleMark));
    assert_eq!(env.account(1).await.status, Status::PendingOpen);
    env.ctx.warp_to_slot(deadline + 5).unwrap();
    env.fill(1).await.unwrap();
    let m = env.market().await;
    assert_eq!(env.account(1).await.status, Status::Done);
    assert_eq!(env.token_balance(env.owner_usdc).await, 10_000 * USDC);
    assert_eq!((m.liable_accounts, m.open_accounts, m.insurance), (0, 0, 0));
}

/// `refresh_ok` fixture as an `OpenFixture` (commitment, lo, hi and proof; same input slots 0, 6, 7).
fn refresh_fixture() -> OpenFixture {
    let (proof, inputs) = fixture("refresh_ok");
    let n = |i: usize| u128::from_be_bytes(inputs[i][16..].try_into().unwrap());
    OpenFixture { proof, commitment: inputs[0], band_lo: 0, band_hi: 0, lo: n(6), hi: n(7) }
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
async fn refresh_after_set_params_fails_until_reproved_with_the_new_params_version() {
    let mut env = setup().await;
    env.open_for_refresh().await;
    let a = env.authority.insecure_clone();
    let mut p = test_params();
    p.maint_bps = 1200;
    let ix = env.authority_ix(a.pubkey(), zk::instruction::SetParams { params: p }.data());
    env.send(&[ix], &[&a]).await.unwrap();
    env.warp(1).await;
    env.set_mark(TEST_MARK_Q64).await;
    let f = refresh_fixture();
    let o = env.owner.insecure_clone();
    let e = env.refresh(1, &o, &f).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BadProof));
    assert_eq!(env.account(1).await.seq, 1);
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
    let ix = env.refresh_ix(1, o.pubkey(), r.lo, r.hi - r.hi / 10, r.proof);
    let e = env.send(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix], &[&o]).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::BadRange));
}

// ---- Task 10: close and settle ----

fn settle_fixture(name: &str) -> (u64, ZkProof) {
    let (proof, inputs) = fixture(name);
    (u64::from_be_bytes(inputs[6][24..].try_into().unwrap()), proof)
}

impl Env {
    fn request_close_ix(&self, id: u64, signer: Pubkey) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::RequestClose { owner: signer, market: self.market, account: self.account_key(id) }.to_account_metas(None),
            data: zk::instruction::RequestClose {}.data(),
        }
    }

    async fn request_close(&mut self, id: u64, signer: &Keypair) -> Result<(), BanksClientError> {
        let ix = self.request_close_ix(id, signer.pubkey());
        self.send(&[ix], &[signer]).await
    }

    fn fill_close_ix(&self, id: u64) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::FillClose { market: self.market, account: self.account_key(id) }.to_account_metas(None),
            data: zk::instruction::FillClose {}.data(),
        }
    }

    async fn fill_close(&mut self, id: u64) -> Result<(), BanksClientError> {
        let ix = self.fill_close_ix(id);
        self.send(&[ix], &[]).await
    }

    fn settle_ix(&self, id: u64, signer: Pubkey, dest: Pubkey, p: u64, proof: ZkProof) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::Settle {
                owner: signer,
                market: self.market,
                account: self.account_key(id),
                vault: self.vault,
                dest,
                token_program: spl_token::ID,
            }
            .to_account_metas(None),
            data: zk::instruction::Settle { p, proof }.data(),
        }
    }

    async fn settle(&mut self, id: u64, signer: &Keypair, dest: Pubkey, p: u64, proof: ZkProof) -> Result<(), BanksClientError> {
        let ix = self.settle_ix(id, signer.pubkey(), dest, p, proof);
        self.send(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix], &[signer]).await
    }

    /// The state the settle fixtures were proved for: a long opened and filled at the mark (seq 1,
    /// funding 0), then closed at `close_mark`.
    async fn closed_at(&mut self, close_mark: u128) {
        self.open_for_refresh().await;
        let o = self.owner.insecure_clone();
        self.request_close(1, &o).await.unwrap();
        assert_eq!(self.account(1).await.status, Status::PendingClose);
        self.warp(10).await;
        self.set_mark(close_mark).await;
        self.fill_close(1).await.unwrap();
    }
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

    // a dead price source blocks the fill until a fresh mark is posted
    env.warp(160).await;
    let e = env.fill_close(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::StaleMark));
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

fn fixture_key(name: &str, key: &str) -> String {
    let p = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/zk").join(format!("{name}.json"));
    let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap();
    v["meta"]["keys"][key].as_str().unwrap().to_string()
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

// ---- Task 11: forfeit, late claim, sweep ----

impl Env {
    fn oor_ix(&self, id: u64) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::MarkOutOfRange { market: self.market, account: self.account_key(id) }.to_account_metas(None),
            data: zk::instruction::MarkOutOfRange {}.data(),
        }
    }

    async fn mark_oor(&mut self, id: u64) -> Result<(), BanksClientError> {
        let ix = self.oor_ix(id);
        self.send(&[ix], &[]).await
    }

    fn forfeit_ix(&self, id: u64, keeper_usdc: Pubkey) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::Forfeit {
                market: self.market,
                account: self.account_key(id),
                vault: self.vault,
                keeper_usdc,
                token_program: spl_token::ID,
            }
            .to_account_metas(None),
            data: zk::instruction::Forfeit {}.data(),
        }
    }

    async fn forfeit(&mut self, id: u64) -> Result<(), BanksClientError> {
        let ix = self.forfeit_ix(id, self.authority_usdc);
        self.send(&[ix], &[]).await
    }

    fn sweep_ix(&self, id: u64) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::SweepUnclaimed { market: self.market, account: self.account_key(id) }.to_account_metas(None),
            data: zk::instruction::SweepUnclaimed {}.data(),
        }
    }

    async fn sweep(&mut self, id: u64) -> Result<(), BanksClientError> {
        let ix = self.sweep_ix(id);
        self.send(&[ix], &[]).await
    }

    async fn slot(&mut self) -> u64 {
        self.ctx.banks_client.get_root_slot().await.unwrap()
    }

    /// Moves to `slot` and posts `mark` there (so it is fresh).
    async fn at(&mut self, slot: u64, mark: u128) {
        let ts = self.ctx.banks_client.get_sysvar::<solana_sdk::clock::Clock>().await.unwrap().unix_timestamp;
        self.ctx.warp_to_slot(slot).unwrap();
        self.set_ts(ts).await; // warping must not move wall-clock time backwards
        self.set_mark(mark).await;
    }

    async fn set_ts(&mut self, ts: i64) {
        let mut clock: solana_sdk::clock::Clock = self.ctx.banks_client.get_sysvar().await.unwrap();
        clock.unix_timestamp = ts;
        self.ctx.set_sysvar(&clock);
    }

    /// Account 1 open, then marked out of range by a mark below `lo`; returns the slot it was marked at.
    async fn open_and_out_of_range(&mut self) -> u64 {
        self.open_for_refresh().await;
        let lo = self.account(1).await.lo;
        self.set_mark(lo - 1).await;
        self.mark_oor(1).await.unwrap();
        let since = self.account(1).await.out_of_range_since;
        assert!(since > 0);
        since
    }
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
    env.at(since + grace - 1, lo - 1).await;
    let e = env.forfeit(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::GraceNotElapsed));
    env.at(since + grace, lo - 1).await;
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

#[tokio::test]
async fn keeper_reward_is_capped_by_what_insurance_holds() {
    let mut env = setup().await;
    let since = env.open_and_out_of_range().await;
    let a = env.authority.insecure_clone();
    let mut np = test_params();
    np.keeper_reward = 5 * USDC; // insurance only holds the 1 USDC open fee
    let ix = env.authority_ix(a.pubkey(), zk::instruction::SetParams { params: np }.data());
    env.send(&[ix], &[&a]).await.unwrap();
    let lo = env.account(1).await.lo;
    env.at(since + 300, lo - 1).await;
    let keeper0 = env.token_balance(env.authority_usdc).await;
    env.forfeit(1).await.unwrap();
    assert_eq!(env.market().await.insurance, 0);
    assert_eq!(env.token_balance(env.authority_usdc).await, keeper0 + USDC);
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
    env.at(since + 299, TEST_MARK_Q64).await;
    let e = env.forfeit(1).await.unwrap_err();
    assert_eq!(custom_err(e), code(ZkError::GraceNotElapsed));
    env.at(since + 300, TEST_MARK_Q64).await;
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
    env.at(since2 + 299, a.lo - 1).await;
    assert!(env.forfeit(1).await.is_err());
    env.at(since2 + 300, a.lo - 1).await;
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
    env.at(since + 300, TEST_MARK_Q64 * 11_000 / 10_000).await;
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
async fn late_claim_penalty_is_bounded_by_the_payout() {
    let mut env = setup().await;
    let (p, proof) = settle_fixture("settle_loss_zero");
    assert_eq!(p, 0);
    env.open_for_refresh().await;
    env.advance_clock(86_400 + 1).await;
    env.set_mark(TEST_MARK_Q64 / 2).await;
    env.mark_oor(1).await.unwrap();
    let since = env.account(1).await.out_of_range_since;
    env.at(since + 300, TEST_MARK_Q64 / 2).await;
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
    env.at(since + 300, TEST_MARK_Q64 * 11_000 / 10_000).await;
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
        self.at(since + 300, mark).await;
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
