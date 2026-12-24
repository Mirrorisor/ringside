//! Shared helpers for the ZK perps flow and attack tests (moved out of zk.rs unchanged).
#![allow(dead_code, unused_imports)]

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
use zk::{Status, ZkAccount, ZkError, ZkMarket, ZkMarketExt, ZkProof};

pub const SOL: u64 = 1_000_000_000;
pub const USDC: u64 = 1_000_000;

pub fn zk_entry(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    // Anchor's entry wants one lifetime for the slice and its items.
    let accounts: &[AccountInfo] = unsafe { std::mem::transmute(accounts) };
    zk::entry(program_id, accounts, data)
}

pub fn mint_key() -> Pubkey {
    Keypair::new_from_array([5u8; 32]).pubkey()
}

pub struct Env {
    pub ctx: ProgramTestContext,
    pub authority: Keypair,
    pub authority_usdc: Pubkey,
    pub market: Pubkey,
    pub vault: Pubkey,
    pub owner: Keypair,
    pub owner_usdc: Pubkey,
}

pub fn packed_mint() -> Account {
    let m = spl_token::state::Mint { mint_authority: None.into(), supply: 0, decimals: 6, is_initialized: true, freeze_authority: None.into() };
    let mut data = vec![0u8; spl_token::state::Mint::LEN];
    spl_token::state::Mint::pack(m, &mut data).unwrap();
    Account { lamports: SOL, data, owner: spl_token::ID, executable: false, rent_epoch: 0 }
}

pub fn packed_token(owner: Pubkey, amount: u64) -> Account {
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

/// The ProgramData address of `program_id` (the upgradeable loader's PDA of the program id).
pub fn program_data_of(program_id: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[program_id.as_ref()], &solana_sdk::bpf_loader_upgradeable::id()).0
}

/// A ProgramData account as the upgradeable loader keeps it for a deployed program, naming `authority` as
/// upgrade authority (None = frozen). program-test runs the program natively and creates none of its own.
pub fn program_data_account(authority: Option<Pubkey>) -> Account {
    use solana_sdk::bpf_loader_upgradeable::{self, UpgradeableLoaderState};
    let mut data = bincode::serialize(&UpgradeableLoaderState::ProgramData { slot: 0, upgrade_authority_address: authority }).unwrap();
    data.extend_from_slice(&[0u8; 32]); // stand-in for the ELF bytes
    Account { lamports: SOL, data, owner: bpf_loader_upgradeable::id(), executable: false, rent_epoch: 0 }
}

pub async fn setup() -> Env {
    setup_with(vec![]).await
}

/// `setup` with extra accounts present from genesis (program-test cannot warp after a *new* account is injected with `set_account`).
pub async fn setup_with(extra: Vec<(Pubkey, Account)>) -> Env {
    setup_inner(extra, false).await
}

/// `setup` running the built SBF program (`SBF_OUT_DIR`, else `target/deploy`) instead of the native processor, so compute units
/// and the SBF stack are real (M5). program-test 2.3 cannot load an SBPFv3 build: use a default-arch build, as
/// `scripts/check-zk-sbf.sh` and CI's `anchor build` do.
pub async fn setup_sbf() -> Env {
    if std::env::var_os("SBF_OUT_DIR").is_none() && std::env::var_os("BPF_OUT_DIR").is_none() {
        std::env::set_var("SBF_OUT_DIR", concat!(env!("CARGO_MANIFEST_DIR"), "/../target/deploy"));
    }
    setup_inner(vec![], true).await
}

async fn setup_inner(extra: Vec<(Pubkey, Account)>, sbf: bool) -> Env {
    let mut pt = ProgramTest::default();
    pt.prefer_bpf(sbf);
    if sbf {
        pt.add_program("ringside_zk_perps", zk::ID, None);
    } else {
        pt.add_program("ringside_zk_perps", zk::ID, processor!(zk_entry));
    }
    let authority = Keypair::new();
    let authority_usdc = Pubkey::new_unique();
    pt.add_account(authority.pubkey(), Account { lamports: 100 * SOL, owner: system_program::ID, ..Account::default() });
    // The market authority is also the program's upgrade authority here, so it can co-sign init_market as admin.
    pt.add_account(program_data_of(&zk::ID), program_data_account(Some(authority.pubkey())));
    pt.add_account(mint_key(), packed_mint());
    pt.add_account(authority_usdc, packed_token(authority.pubkey(), 1_000_000 * USDC));
    // The fixtures' owner (seed 9s) with SOL for rent and 10,000 USDC.
    let owner = Keypair::new_from_array([9u8; 32]);
    // The fixtures' settle proofs bind the owner's associated token account as the payout wallet.
    let owner_usdc = spl_associated_token_account::get_associated_token_address(&owner.pubkey(), &mint_key());
    pt.add_account(owner.pubkey(), Account { lamports: 100 * SOL, owner: system_program::ID, ..Account::default() });
    pt.add_account(owner_usdc, packed_token(owner.pubkey(), 10_000 * USDC));
    for (k, a) in extra {
        pt.add_account(k, a);
    }
    let ctx = pt.start_with_context().await;
    let (market, _) = Pubkey::find_program_address(&[b"zkmarket", &TEST_MARKET_ID.to_le_bytes()], &zk::ID);
    let (vault, _) = Pubkey::find_program_address(&[b"zkvault", market.as_ref()], &zk::ID);
    Env { ctx, authority, authority_usdc, market, vault, owner, owner_usdc }
}

impl Env {
    pub async fn send(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> Result<(), BanksClientError> {
        let payer = self.ctx.payer.insecure_clone();
        let mut all: Vec<&Keypair> = vec![&payer];
        all.extend_from_slice(signers);
        let bh = self.ctx.banks_client.get_latest_blockhash().await.unwrap();
        let mut tx = Transaction::new_signed_with_payer(ixs, Some(&payer.pubkey()), &all, bh);
        // A transaction byte-for-byte equal to one already processed (same instructions, signers and blockhash) is not run
        // again: the bank returns the first result for that signature. Tests that repeat a call after changing state would then
        // see a stale result, so take a newer blockhash whenever the signature has been seen.
        if self.ctx.banks_client.get_transaction_status(tx.signatures[0]).await.unwrap().is_some() {
            // Newer than `bh`: the context compares with the blockhash it last remembered, which may be older than that.
            self.ctx.last_blockhash = bh;
            let fresh = self.ctx.get_new_latest_blockhash().await.unwrap();
            tx = Transaction::new_signed_with_payer(ixs, Some(&payer.pubkey()), &all, fresh);
        }
        self.ctx.banks_client.process_transaction(tx).await?;
        // After every successful step the vault must still match the ledger.
        self.assert_conserved().await;
        Ok(())
    }

    /// vault USDC == lp_capital + insurance + the escrow of every non-Done account
    /// (PendingOpen: tier = collateral + open fee; later statuses: collateral, the fee is insurance by then).
    pub async fn assert_conserved(&mut self) {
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
        assert_eq!(vault, m.lp_capital as u128 + m.insurance as u128 + escrow, "INV-Z1: vault must equal lp + insurance + escrow");
        assert!(m.lp_capital as u128 >= m.liable_payout_total, "INV-Z1b: lp_capital must cover liable_payout_total");
    }

    pub async fn market(&mut self) -> ZkMarket {
        let acc = self.ctx.banks_client.get_account(self.market).await.unwrap().expect("market exists");
        ZkMarket::try_deserialize(&mut acc.data.as_slice()).unwrap()
    }

    pub async fn token_balance(&mut self, key: Pubkey) -> u64 {
        let acc = self.ctx.banks_client.get_account(key).await.unwrap().unwrap();
        spl_token::state::Account::unpack(&acc.data).unwrap().amount
    }

    pub async fn warp(&mut self, slots: u64) {
        let now = self.ctx.banks_client.get_root_slot().await.unwrap();
        self.ctx.warp_to_slot(now + slots).unwrap();
    }

    pub async fn advance_clock(&mut self, seconds: i64) {
        let mut clock: solana_sdk::clock::Clock = self.ctx.banks_client.get_sysvar().await.unwrap();
        clock.unix_timestamp += seconds;
        self.ctx.set_sysvar(&clock);
    }

    pub fn init_ix(&self) -> Instruction {
        self.init_ix_with(TEST_MARKET_ID, test_params(), self.authority.pubkey(), self.authority.pubkey())
    }

    /// init_market for `id` at `self.market` / `self.vault`, with `authority` as the market authority and `admin` as the co-signer
    /// the program checks against its upgrade authority.
    pub fn init_ix_with(&self, id: u32, params: zk::MarketParams, authority: Pubkey, admin: Pubkey) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::InitMarket {
                authority,
                admin,
                program_data: program_data_of(&zk::ID),
                market: self.market,
                usdc_mint: mint_key(),
                vault: self.vault,
                token_program: spl_token::ID,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
            data: zk::instruction::InitMarket { id, params }.data(),
        }
    }

    /// Creates the market and its extension account (the admin script sends both in one transaction).
    pub async fn init_market(&mut self) {
        let ix = self.init_ix();
        let ext = self.init_ext_ix();
        let a = self.authority.insecure_clone();
        self.send(&[ix, ext], &[&a]).await.unwrap();
    }

    pub fn ext_key(&self) -> Pubkey {
        Pubkey::find_program_address(&[b"zkmktext", self.market.as_ref()], &zk::ID).0
    }

    pub fn init_ext_ix(&self) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::InitMarketExt {
                authority: self.authority.pubkey(),
                market: self.market,
                ext: self.ext_key(),
                system_program: system_program::ID,
            }
            .to_account_metas(None),
            data: zk::instruction::InitMarketExt {}.data(),
        }
    }

    pub async fn ext(&mut self) -> ZkMarketExt {
        let acc = self.ctx.banks_client.get_account(self.ext_key()).await.unwrap().expect("ext exists");
        ZkMarketExt::try_deserialize(&mut acc.data.as_slice()).unwrap()
    }

    /// Rewrites fields of the stored extension account.
    pub async fn force_ext(&mut self, f: impl FnOnce(&mut ZkMarketExt)) {
        let key = self.ext_key();
        let mut acc = self.ctx.banks_client.get_account(key).await.unwrap().expect("ext exists");
        let mut e = ZkMarketExt::try_deserialize(&mut acc.data.as_slice()).unwrap();
        f(&mut e);
        let mut data = Vec::new();
        e.try_serialize(&mut data).unwrap();
        acc.data[..data.len()].copy_from_slice(&data);
        self.ctx.set_account(&key, &acc.into());
    }

    /// `set_mark`, `set_params` and the insurance sweep instructions: authority, market, ext.
    pub fn authority_ix(&self, authority: Pubkey, data: Vec<u8>) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::AuthorityWithExt { authority, market: self.market, ext: self.ext_key() }.to_account_metas(None),
            data,
        }
    }

    pub fn crank_ix(&self) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::CrankFunding { market: self.market }.to_account_metas(None),
            data: zk::instruction::CrankFunding {}.data(),
        }
    }

    pub fn deposit_ix(&self, amount: u64) -> Instruction {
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

    pub fn withdraw_ix(&self, amount: u64) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::LpWithdraw {
                authority: self.authority.pubkey(),
                market: self.market,
                ext: self.ext_key(),
                vault: self.vault,
                destination: self.authority_usdc,
                token_program: spl_token::ID,
            }
            .to_account_metas(None),
            data: zk::instruction::LpWithdraw { amount }.data(),
        }
    }

    /// The real `set_mark` instruction. Returns its result, so tests can assert on the OC-04 move bound.
    pub async fn try_set_mark(&mut self, mark: u128) -> Result<(), BanksClientError> {
        let a = self.authority.insecure_clone();
        let ix = self.authority_ix(a.pubkey(), zk::instruction::SetMark { mark_q64: mark }.data());
        self.send(&[ix], &[&a]).await
    }

    /// Posts a mark for a test scenario. Goes through the real instruction; a move larger than the OC-04 bound
    /// (many scenarios here jump the price by more than 20% in one step) is written straight into the market
    /// account instead, stamped with the current slot exactly as the instruction would.
    pub async fn set_mark(&mut self, mark: u128) {
        match self.try_set_mark(mark).await {
            Ok(()) => {}
            Err(e) => match e.unwrap() {
                TransactionError::InstructionError(_, InstructionError::Custom(c)) if c == code(ZkError::MarkMoveTooLarge) => self.force_mark(mark).await,
                other => panic!("set_mark: {other:?}"),
            },
        }
    }

    /// Rewrites the stored price source of the market account (a market of a kind `init_market` no longer creates).
    pub async fn force_price_source(&mut self, ps: zk::PriceSource) {
        let mut acc = self.ctx.banks_client.get_account(self.market).await.unwrap().expect("market exists");
        let mut m = ZkMarket::try_deserialize(&mut acc.data.as_slice()).unwrap();
        m.price_source = ps;
        let mut data = Vec::new();
        m.try_serialize(&mut data).unwrap();
        acc.data[..data.len()].copy_from_slice(&data);
        self.ctx.set_account(&self.market, &acc.into());
    }

    pub async fn force_mark(&mut self, mark: u128) {
        let clock: solana_sdk::clock::Clock = self.ctx.banks_client.get_sysvar().await.unwrap();
        let mut acc = self.ctx.banks_client.get_account(self.market).await.unwrap().expect("market exists");
        let mut m = ZkMarket::try_deserialize(&mut acc.data.as_slice()).unwrap();
        m.mark_q64 = mark;
        m.mark_slot = clock.slot;
        let mut data = Vec::new();
        m.try_serialize(&mut data).unwrap();
        acc.data[..data.len()].copy_from_slice(&data);
        self.ctx.set_account(&self.market, &acc.into());
        // The real instruction appends every new posting to the mark ring, so a forced one does too.
        if self.ctx.banks_client.get_account(self.ext_key()).await.unwrap().is_some() {
            self.force_ext(|e| {
                e.push_mark(clock.slot, mark);
            })
            .await;
        }
    }

    pub fn account_key(&self, id: u64) -> Pubkey {
        Pubkey::find_program_address(&[b"zkacct", self.market.as_ref(), self.owner.pubkey().as_ref(), &id.to_le_bytes()], &zk::ID).0
    }

    pub async fn account(&mut self, id: u64) -> ZkAccount {
        let key = self.account_key(id);
        let acc = self.ctx.banks_client.get_account(key).await.unwrap().expect("account exists");
        ZkAccount::try_deserialize(&mut acc.data.as_slice()).unwrap()
    }

    pub fn request_ix(&self, id: u64, f: &OpenFixture, tier_index: u8) -> Instruction {
        self.request_ix_memo(id, f, tier_index, [0u8; 64])
    }

    pub fn request_ix_memo(&self, id: u64, f: &OpenFixture, tier_index: u8, memo: [u8; 64]) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::RequestOpen {
                owner: self.owner.pubkey(),
                market: self.market,
                account: self.account_key(id),
                ext: self.ext_key(),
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
                memo,
            }
            .data(),
        }
    }

    pub async fn request(&mut self, id: u64, f: &OpenFixture, tier_index: u8) -> Result<(), BanksClientError> {
        let ix = self.request_ix(id, f, tier_index);
        let o = self.owner.insecure_clone();
        self.send(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix], &[&o]).await
    }

    /// `fill_open` by the test payer (the keeper), refunding to the owner's usual token account.
    pub fn fill_ix(&self, id: u64) -> Instruction {
        self.fill_ix_as(id, self.ctx.payer.pubkey())
    }

    /// `fill_open` with `filler` as the signer that pays any claim-account rent (it must sign the transaction).
    pub fn fill_ix_as(&self, id: u64, filler: Pubkey) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::FillOpen {
                filler,
                market: self.market,
                account: self.account_key(id),
                vault: self.vault,
                ext: self.ext_key(),
                usdc_mint: mint_key(),
                owner_usdc: self.owner_usdc,
                claim: self.claim_key(&self.owner.pubkey()),
                token_program: spl_token::ID,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
            data: zk::instruction::FillOpen {}.data(),
        }
    }

    /// Names `to` instead of the owner's usual token account in a `fill_open` instruction (what a keeper or a griefing filler could do).
    pub fn redirect_owner_usdc(&self, ix: &mut Instruction, to: Pubkey) {
        for m in ix.accounts.iter_mut().filter(|m| m.pubkey == self.owner_usdc) {
            m.pubkey = to;
        }
    }

    /// The owner's claim token account for this market.
    pub fn claim_key(&self, owner: &Pubkey) -> Pubkey {
        Pubkey::find_program_address(&[b"zkclaim", self.market.as_ref(), owner.as_ref()], &zk::ID).0
    }

    /// The claim balance, or `None` if the claim account does not exist.
    pub async fn claim_balance(&mut self, owner: &Pubkey) -> Option<u64> {
        let key = self.claim_key(owner);
        let acc = self.ctx.banks_client.get_account(key).await.unwrap()?;
        Some(spl_token::state::Account::unpack(&acc.data).unwrap().amount)
    }

    /// What closing a token account looks like to the program: same lamports, no data, owned by the system program.
    pub async fn drop_token_account(&mut self, key: Pubkey) {
        let acc = self.ctx.banks_client.get_account(key).await.unwrap().unwrap();
        self.ctx.set_account(&key, &Account { lamports: acc.lamports, data: vec![], owner: system_program::ID, executable: false, rent_epoch: 0 }.into());
    }

    /// Freezes a token account (the mint's freeze authority did).
    pub async fn freeze_token_account(&mut self, key: Pubkey) {
        let mut acc = self.ctx.banks_client.get_account(key).await.unwrap().unwrap();
        let mut t = spl_token::state::Account::unpack(&acc.data).unwrap();
        t.state = spl_token::state::AccountState::Frozen;
        spl_token::state::Account::pack(t, &mut acc.data).unwrap();
        self.ctx.set_account(&key, &acc.into());
    }

    pub fn withdraw_claim_ix(&self, signer: Pubkey, dest: Pubkey) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::WithdrawClaim {
                owner: signer,
                market: self.market,
                claim: self.claim_key(&signer),
                dest,
                token_program: spl_token::ID,
            }
            .to_account_metas(None),
            data: zk::instruction::WithdrawClaim {}.data(),
        }
    }

    /// `resolve_stuck_open` signed by `signer` (the market authority, or someone else to test the refusal).
    pub fn resolve_stuck_ix(&self, id: u64, signer: Pubkey) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::ResolveStuckOpen {
                authority: signer,
                market: self.market,
                account: self.account_key(id),
                vault: self.vault,
                ext: self.ext_key(),
                usdc_mint: mint_key(),
                owner_usdc: self.owner_usdc,
                claim: self.claim_key(&self.owner.pubkey()),
                token_program: spl_token::ID,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
            data: zk::instruction::ResolveStuckOpen {}.data(),
        }
    }

    pub fn repay_insurance_ix(&self) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::RepayInsurance { market: self.market, ext: self.ext_key() }.to_account_metas(None),
            data: zk::instruction::RepayInsurance {}.data(),
        }
    }

    pub async fn fill(&mut self, id: u64) -> Result<(), BanksClientError> {
        let ix = self.fill_ix(id);
        self.send(&[ix], &[]).await
    }

    /// Market initialised, mark set, LP funded (300,000 USDC).
    pub async fn ready(&mut self) {
        self.init_market().await;
        self.set_mark(TEST_MARK_Q64).await;
        let a = self.authority.insecure_clone();
        let ix = self.deposit_ix(300_000 * USDC);
        self.send(&[ix], &[&a]).await.unwrap();
        self.warp(1).await;
    }

    pub fn refresh_ix(&self, id: u64, signer: Pubkey, lo: u128, hi: u128, i_proof: u128, proof: ZkProof) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::Refresh { owner: signer, market: self.market, account: self.account_key(id) }.to_account_metas(None),
            data: zk::instruction::Refresh { lo, hi, i_proof, proof }.data(),
        }
    }

    /// Account 1 opened and filled with funding index 0 and no crank: the state `refresh_ok` was proved for.
    pub async fn open_for_refresh(&mut self) {
        self.ready().await;
        let f = open_fixture("open_long_ok");
        self.request(1, &f, TIER).await.unwrap();
        self.warp(10).await;
        self.set_mark(TEST_MARK_Q64).await;
        self.fill(1).await.unwrap();
        assert_eq!(self.account(1).await.status, Status::Open);
        self.warp(1).await;
    }

    pub async fn refresh(&mut self, id: u64, signer: &Keypair, f: &OpenFixture) -> Result<(), BanksClientError> {
        let ix = self.refresh_ix(id, signer.pubkey(), f.lo, f.hi, f.i_now, f.proof);
        self.send(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix], &[signer]).await
    }

    pub fn check_proof_ix(&self, kind: u8, proof: ZkProof, inputs: Vec<[u8; 32]>) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::CheckProof { payer: self.ctx.payer.pubkey() }.to_account_metas(None),
            data: zk::instruction::CheckProof { kind, proof, inputs }.data(),
        }
    }
}

pub fn custom_err(e: BanksClientError) -> u32 {
    match e.unwrap() {
        TransactionError::InstructionError(_, InstructionError::Custom(c)) => c,
        other => panic!("expected a custom program error, got {other:?}"),
    }
}

pub fn code(e: ZkError) -> u32 {
    anchor_lang::error::ERROR_CODE_OFFSET + e as u32
}

pub fn fixture(name: &str) -> (ZkProof, Vec<[u8; 32]>) {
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
pub struct OpenFixture {
    pub proof: ZkProof,
    pub commitment: [u8; 32],
    pub band_lo: u128,
    pub band_hi: u128,
    pub lo: u128,
    pub hi: u128,
    /// The funding index the proof was made for (public input `Inow`; 0 for open fixtures, which have none).
    pub i_now: u128,
}

pub fn open_fixture(name: &str) -> OpenFixture {
    let (proof, inputs) = fixture(name);
    let n = |i: usize| u128::from_be_bytes(inputs[i][16..].try_into().unwrap());
    OpenFixture { proof, commitment: inputs[0], band_lo: n(2), band_hi: n(3), lo: n(4), hi: n(5), i_now: 0 }
}

/// The fixtures were proved for the 1,000 USDC tier (index 1): C = 1,000 - 1 USDC fee.
pub const TIER: u8 = 1;

/// `refresh_ok` fixture as an `OpenFixture` (commitment, lo, hi and proof; same input slots 0, 6, 7).
pub fn refresh_fixture() -> OpenFixture {
    let (proof, inputs) = fixture("refresh_ok");
    let n = |i: usize| u128::from_be_bytes(inputs[i][16..].try_into().unwrap());
    OpenFixture { proof, commitment: inputs[0], band_lo: 0, band_hi: 0, lo: n(6), hi: n(7), i_now: n(4) }
}
// ---- Task 10: close and settle ----

pub fn settle_fixture(name: &str) -> (u64, ZkProof) {
    let (proof, inputs) = fixture(name);
    (u64::from_be_bytes(inputs[6][24..].try_into().unwrap()), proof)
}

impl Env {
    /// The creation slot of account `id` as stored (`created_slot`), or 0 when there is no account to name.
    pub async fn life(&mut self, id: u64) -> u64 {
        let key = self.account_key(id);
        let acc = self.ctx.banks_client.get_account(key).await.unwrap();
        acc.and_then(|a| ZkAccount::try_deserialize(&mut a.data.as_slice()).ok()).map_or(0, |a| a.created_slot)
    }

    pub fn request_close_ix(&self, id: u64, signer: Pubkey, account_created_slot: u64) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::RequestClose { owner: signer, market: self.market, account: self.account_key(id) }.to_account_metas(None),
            data: zk::instruction::RequestClose { account_created_slot }.data(),
        }
    }

    pub async fn request_close(&mut self, id: u64, signer: &Keypair) -> Result<(), BanksClientError> {
        let life = self.life(id).await;
        let ix = self.request_close_ix(id, signer.pubkey(), life);
        self.send(&[ix], &[signer]).await
    }

    pub fn fill_close_ix(&self, id: u64) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::FillClose { market: self.market, ext: self.ext_key(), account: self.account_key(id) }.to_account_metas(None),
            data: zk::instruction::FillClose {}.data(),
        }
    }

    pub async fn fill_close(&mut self, id: u64) -> Result<(), BanksClientError> {
        let ix = self.fill_close_ix(id);
        self.send(&[ix], &[]).await
    }

    pub fn settle_ix(&self, id: u64, signer: Pubkey, dest: Pubkey, p: u64, proof: ZkProof) -> Instruction {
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

    pub async fn settle(&mut self, id: u64, signer: &Keypair, dest: Pubkey, p: u64, proof: ZkProof) -> Result<(), BanksClientError> {
        let ix = self.settle_ix(id, signer.pubkey(), dest, p, proof);
        self.send(&[ComputeBudgetInstruction::set_compute_unit_limit(400_000), ix], &[signer]).await
    }

    /// The state the settle fixtures were proved for: a long opened and filled at the mark (seq 1,
    /// funding 0), then closed at `close_mark`.
    pub async fn closed_at(&mut self, close_mark: u128) {
        self.open_for_refresh().await;
        let o = self.owner.insecure_clone();
        self.request_close(1, &o).await.unwrap();
        assert_eq!(self.account(1).await.status, Status::PendingClose);
        self.warp(10).await;
        self.set_mark(close_mark).await;
        self.fill_close(1).await.unwrap();
    }
}

pub fn fixture_key(name: &str, key: &str) -> String {
    let p = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/zk").join(format!("{name}.json"));
    let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap();
    v["meta"]["keys"][key].as_str().unwrap().to_string()
}

// ---- Task 11: forfeit, late claim, sweep ----

impl Env {
    pub fn oor_ix(&self, id: u64) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::MarkOutOfRange { market: self.market, account: self.account_key(id) }.to_account_metas(None),
            data: zk::instruction::MarkOutOfRange {}.data(),
        }
    }

    pub async fn mark_oor(&mut self, id: u64) -> Result<(), BanksClientError> {
        let ix = self.oor_ix(id);
        self.send(&[ix], &[]).await
    }

    /// `observe_in_range` for account `id` (ZKP-05); Pyth callers push the update account onto it.
    pub fn observe_in_range_ix(&self, id: u64) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::ObserveInRange { market: self.market, account: self.account_key(id), ext: self.ext_key() }.to_account_metas(None),
            data: zk::instruction::ObserveInRange {}.data(),
        }
    }

    pub async fn observe_in_range(&mut self, id: u64) -> Result<(), BanksClientError> {
        let ix = self.observe_in_range_ix(id);
        self.send(&[ix], &[]).await
    }

    pub fn forfeit_ix(&self, id: u64, keeper_usdc: Pubkey) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::Forfeit {
                market: self.market,
                account: self.account_key(id),
                vault: self.vault,
                ext: self.ext_key(),
                keeper_usdc,
                token_program: spl_token::ID,
            }
            .to_account_metas(None),
            data: zk::instruction::Forfeit {}.data(),
        }
    }

    pub async fn forfeit(&mut self, id: u64) -> Result<(), BanksClientError> {
        let ix = self.forfeit_ix(id, self.authority_usdc);
        self.send(&[ix], &[]).await
    }

    pub fn sweep_ix(&self, id: u64) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::SweepUnclaimed { market: self.market, account: self.account_key(id) }.to_account_metas(None),
            data: zk::instruction::SweepUnclaimed {}.data(),
        }
    }

    pub async fn sweep(&mut self, id: u64) -> Result<(), BanksClientError> {
        let ix = self.sweep_ix(id);
        self.send(&[ix], &[]).await
    }

    pub async fn slot(&mut self) -> u64 {
        self.ctx.banks_client.get_root_slot().await.unwrap()
    }

    /// Moves to `slot` and posts `mark` there (so it is fresh).
    pub async fn at(&mut self, slot: u64, mark: u128) {
        let ts = self.ctx.banks_client.get_sysvar::<solana_sdk::clock::Clock>().await.unwrap().unix_timestamp;
        self.ctx.warp_to_slot(slot).unwrap();
        self.set_ts(ts).await; // warping must not move wall-clock time backwards
        self.set_mark(mark).await;
    }

    pub async fn set_ts(&mut self, ts: i64) {
        let mut clock: solana_sdk::clock::Clock = self.ctx.banks_client.get_sysvar().await.unwrap();
        clock.unix_timestamp = ts;
        self.ctx.set_sysvar(&clock);
    }

    /// Moves to `slot` the way a keeper would while an out-of-range position waits out its grace: a fresh
    /// mark and a `mark_out_of_range` call at least every 100 slots (the freshness bound is 150), then a
    /// final fresh mark at `slot` (no marking call there, so the caller can forfeit or fail).
    pub async fn observe_until(&mut self, slot: u64, mark: u128) {
        loop {
            let now = self.slot().await;
            if slot <= now + 100 {
                break;
            }
            self.at(now + 100, mark).await;
            self.mark_oor(1).await.unwrap();
        }
        self.at(slot, mark).await;
    }

    /// Account 1 open, then marked out of range by a mark below `lo`; returns the slot it was marked at.
    pub async fn open_and_out_of_range(&mut self) -> u64 {
        self.open_for_refresh().await;
        let lo = self.account(1).await.lo;
        self.set_mark(lo - 1).await;
        self.mark_oor(1).await.unwrap();
        let since = self.account(1).await.out_of_range_since;
        assert!(since > 0);
        since
    }
}

// ---- audit fixes: close_account ----

impl Env {
    pub fn close_account_ix(&self, id: u64, signer: Pubkey, account_created_slot: u64) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::CloseAccount { owner: signer, account: self.account_key(id) }.to_account_metas(None),
            data: zk::instruction::CloseAccount { account_created_slot }.data(),
        }
    }
}

// ---- F-Z3 / F-Z4: forcing stored state ----

impl Env {
    /// Rewrites fields of the stored market account (values `validate_params` or the instructions would refuse, such as a
    /// funding rate beyond the 50-year bound or an index near its limit).
    pub async fn force_market(&mut self, f: impl FnOnce(&mut ZkMarket)) {
        let mut acc = self.ctx.banks_client.get_account(self.market).await.unwrap().expect("market exists");
        let mut m = ZkMarket::try_deserialize(&mut acc.data.as_slice()).unwrap();
        f(&mut m);
        let mut data = Vec::new();
        m.try_serialize(&mut data).unwrap();
        acc.data[..data.len()].copy_from_slice(&data);
        self.ctx.set_account(&self.market, &acc.into());
    }

    /// Rewrites fields of the stored account `id`.
    pub async fn force_account(&mut self, id: u64, f: impl FnOnce(&mut ZkAccount)) {
        let key = self.account_key(id);
        let mut acc = self.ctx.banks_client.get_account(key).await.unwrap().expect("account exists");
        let mut a = ZkAccount::try_deserialize(&mut acc.data.as_slice()).unwrap();
        f(&mut a);
        let mut data = Vec::new();
        a.try_serialize(&mut data).unwrap();
        acc.data[..data.len()].copy_from_slice(&data);
        self.ctx.set_account(&key, &acc.into());
    }
}

// ---- ZKP-09 / ZKP-04: insurance and claim helpers ----

impl Env {
    /// Credits `amount` to the market's insurance and to the vault together (as earlier fees would have), so the vault identity still holds.
    pub async fn donate_insurance(&mut self, amount: u64) {
        self.force_market(|m| m.insurance += amount).await;
        let mut v = self.ctx.banks_client.get_account(self.vault).await.unwrap().unwrap();
        let mut tok = spl_token::state::Account::unpack(&v.data).unwrap();
        tok.amount += amount;
        spl_token::state::Account::pack(tok, &mut v.data).unwrap();
        self.ctx.set_account(&self.vault, &v.into());
        self.assert_conserved().await;
    }

    /// A market with `lp_usdc` of LP capital and `insurance_usdc` of insurance, and the mark set: for the reserve top-up tests.
    pub async fn short_market(&mut self, lp_usdc: u64, insurance_usdc: u64) {
        self.init_market().await;
        self.set_mark(TEST_MARK_Q64).await;
        let a = self.authority.insecure_clone();
        let ix = self.deposit_ix(lp_usdc);
        self.send(&[ix], &[&a]).await.unwrap();
        self.donate_insurance(insurance_usdc).await;
        self.warp(1).await;
    }

    pub async fn lp_withdraw(&mut self, amount: u64) -> Result<(), BanksClientError> {
        let a = self.authority.insecure_clone();
        let ix = self.withdraw_ix(amount);
        self.send(&[ix], &[&a]).await
    }

    pub async fn repay_insurance(&mut self) -> Result<(), BanksClientError> {
        let ix = self.repay_insurance_ix();
        self.send(&[ix], &[]).await
    }

    /// Account 1 requested (the 1,000 USDC tier) and then pushed out of its band by a mark 5% up, so the next fill refunds it in full.
    pub async fn request_then_leave_band(&mut self) {
        let f = open_fixture("open_long_ok");
        self.request(1, &f, TIER).await.unwrap();
        self.warp(10).await;
        self.set_mark(TEST_MARK_Q64 * 10_500 / 10_000).await;
    }
}

// ---- outdated positions (refund_outdated) ----

impl Env {
    /// `refund_outdated` signed by `caller`, naming the owner's usual token account.
    pub fn refund_outdated_ix(&self, id: u64, caller: Pubkey) -> Instruction {
        Instruction {
            program_id: zk::ID,
            accounts: zk::accounts::RefundOutdated {
                caller,
                market: self.market,
                account: self.account_key(id),
                vault: self.vault,
                usdc_mint: mint_key(),
                owner_usdc: self.owner_usdc,
                claim: self.claim_key(&self.owner.pubkey()),
                token_program: spl_token::ID,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
            data: zk::instruction::RefundOutdated {}.data(),
        }
    }

    pub async fn refund_outdated(&mut self, id: u64, caller: &Keypair) -> Result<(), BanksClientError> {
        let ix = self.refund_outdated_ix(id, caller.pubkey());
        self.send(&[ix], &[caller]).await
    }

    /// What a program upgrade with new verifying keys does to a stored position: neither its version nor its keys are the program's.
    pub async fn make_outdated(&mut self, id: u64) {
        self.force_account(id, |a| (a.proof_version, a.keys_fingerprint) = (0, [0; 8])).await;
    }

    /// Writes `a` at account `id` with its share of the escrow, the open count and the liabilities, as if it had been opened normally.
    pub async fn plant_account(&mut self, id: u64, a: &ZkAccount) {
        let mut data = Vec::new();
        a.try_serialize(&mut data).unwrap();
        self.ctx.set_account(&self.account_key(id), &Account { lamports: SOL, data, owner: zk::ID, ..Account::default() }.into());
        let (tier, liability) = (a.tier(), a.max_liability());
        let is_open = matches!(a.status, Status::Open | Status::PendingClose);
        self.force_market(|m| {
            m.liable_accounts += 1;
            m.liable_tier_total += tier;
            m.liable_payout_total += liability;
            m.open_accounts += u32::from(is_open);
        })
        .await;
        let mut v = self.ctx.banks_client.get_account(self.vault).await.unwrap().unwrap();
        let mut tok = spl_token::state::Account::unpack(&v.data).unwrap();
        tok.amount += if a.status == Status::PendingOpen { tier as u64 } else { a.collateral };
        spl_token::state::Account::pack(tok, &mut v.data).unwrap();
        self.ctx.set_account(&self.vault, &v.into());
    }

    /// The market's counters recomputed from the stored accounts: every open-interest, open-account and liability counter must equal
    /// what the accounts add up to (so nothing was released twice or not at all), besides INV-Z1 and Z1b.
    pub async fn assert_ledger(&mut self) {
        self.assert_conserved().await;
        let m = self.market().await;
        let (mut open, mut liable, mut tiers, mut payouts) = (0u32, 0u32, 0u128, 0u128);
        for id in 1..=8u64 {
            let Some(acc) = self.ctx.banks_client.get_account(self.account_key(id)).await.unwrap() else { continue };
            let a = ZkAccount::try_deserialize(&mut acc.data.as_slice()).unwrap();
            if a.status == Status::Done {
                continue;
            }
            liable += 1;
            tiers += a.tier();
            payouts += a.max_liability();
            open += u32::from(matches!(a.status, Status::Open | Status::PendingClose));
        }
        assert_eq!(
            (m.open_accounts, m.liable_accounts, m.liable_tier_total, m.liable_payout_total),
            (open, liable, tiers, payouts),
            "market counters must equal the accounts' sums"
        );
    }
}
