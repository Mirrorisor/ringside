//! Mandate vaults skeleton (V PR2): create, deposit and withdraw at flat points, the manager stake rule, and
//! tighten-only mandates and lower-only fees, on a local bank with the program running natively.
//!
//! Vaults are devnet-only, so run the full set with `cargo test --test vaults --features vault-tests`. Without the
//! feature the program is built as for mainnet and only the refusal to create a vault is checked.

use anchor_lang::{AccountDeserialize, AccountSerialize, InstructionData, ToAccountMetas};
use ringside_vaults as rv;
use rv::{Depositor, FeeTerms, Mandate, Vault, VaultError, VaultStatus};
use solana_program_test::{processor, BanksClientError, ProgramTest, ProgramTestContext};
use solana_sdk::{
    account::Account,
    account_info::AccountInfo,
    entrypoint::ProgramResult,
    instruction::{Instruction, InstructionError},
    program_pack::Pack,
    pubkey::Pubkey,
    signature::{Keypair, Signer},
    system_program,
    transaction::{Transaction, TransactionError},
};

const SOL: u64 = 1_000_000_000;
const USDC: u64 = 1_000_000;

fn vaults_entry(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    // Anchor's entry wants one lifetime for the slice and its items.
    let accounts: &[AccountInfo] = unsafe { std::mem::transmute(accounts) };
    rv::entry(program_id, accounts, data)
}

fn mint_key() -> Pubkey {
    Keypair::new_from_array([5u8; 32]).pubkey()
}

fn packed_mint() -> Account {
    let m = spl_token::state::Mint { mint_authority: None.into(), supply: 0, decimals: 6, is_initialized: true, freeze_authority: None.into() };
    let mut data = vec![0u8; spl_token::state::Mint::LEN];
    spl_token::state::Mint::pack(m, &mut data).unwrap();
    Account { lamports: SOL, data, owner: spl_token::ID, executable: false, rent_epoch: 0 }
}

fn packed_token(mint: Pubkey, owner: Pubkey, amount: u64) -> Account {
    let t = spl_token::state::Account {
        mint,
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

fn custom_err(e: BanksClientError) -> u32 {
    match e.unwrap() {
        TransactionError::InstructionError(_, InstructionError::Custom(c)) => c,
        other => panic!("expected a custom program error, got {other:?}"),
    }
}

fn code(e: VaultError) -> u32 {
    anchor_lang::error::ERROR_CODE_OFFSET + e as u32
}

fn mandate() -> Mandate {
    let mut markets = [Pubkey::default(); rv::MAX_MARKETS];
    markets[0] = Pubkey::new_from_array([1; 32]);
    markets[1] = Pubkey::new_from_array([2; 32]);
    Mandate {
        markets,
        max_tier_index: 1,
        max_positions: 6,
        max_positions_per_market: 2,
        max_lev_bps: 30_000,
        max_notional: 5_000 * USDC,
        allowed_sides: 3,
        max_drawdown_bps: 2_000,
        daily_loss_bps: 500,
        max_daily_reopens: 4,
        max_hold_secs: 72 * 3_600,
        min_hold_secs: 600,
        max_market_share_bps: 2_500,
        epoch_secs: 7 * 86_400,
    }
}

const FEES: FeeTerms = FeeTerms { mgmt_fee_bps_per_year: 200, perf_fee_bps: 2_000 };

struct User {
    key: Keypair,
    usdc: Pubkey,
}

/// The ProgramData address of `program_id` (the upgradeable loader's PDA of the program id).
fn program_data_of(program_id: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[program_id.as_ref()], &solana_sdk::bpf_loader_upgradeable::id()).0
}

/// A ProgramData account as the upgradeable loader keeps it for a deployed program.
fn program_data_account(authority: Pubkey) -> Account {
    use solana_sdk::bpf_loader_upgradeable::{self, UpgradeableLoaderState};
    let mut data = bincode::serialize(&UpgradeableLoaderState::ProgramData { slot: 0, upgrade_authority_address: Some(authority) }).unwrap();
    data.resize(UpgradeableLoaderState::size_of_programdata_metadata(), 0);
    Account { lamports: SOL, data, owner: bpf_loader_upgradeable::id(), executable: false, rent_epoch: 0 }
}

fn config() -> Pubkey {
    Pubkey::find_program_address(&[rv::CONFIG_SEED], &rv::ID).0
}
fn pending_authority() -> Pubkey {
    Pubkey::find_program_address(&[rv::PENDING_AUTHORITY_SEED], &rv::ID).0
}

/// A second mock token, and one with 9 decimals.
fn other_mint() -> Pubkey {
    Keypair::new_from_array([6u8; 32]).pubkey()
}
fn nine_decimal_mint() -> Pubkey {
    Keypair::new_from_array([7u8; 32]).pubkey()
}
fn token_2022_mint() -> Pubkey {
    Keypair::new_from_array([8u8; 32]).pubkey()
}
/// A six-decimal mint whose accounts somebody can freeze.
fn freezable_mint() -> Pubkey {
    Keypair::new_from_array([9u8; 32]).pubkey()
}

struct Env {
    ctx: ProgramTestContext,
    /// The program's upgrade authority.
    admin: Keypair,
    manager: User,
    alice: User,
    bob: User,
    vault_id: u64,
}

impl Env {
    /// A bank with the program deployed and its config initialized for the mock USDC mint.
    async fn new() -> Env {
        let mut env = Env::uninitialized().await;
        let admin = env.admin.insecure_clone();
        let ix = env.init_config_ix(admin.pubkey(), mint_key());
        env.send(&[ix], &[&admin]).await.unwrap();
        env
    }

    async fn uninitialized() -> Env {
        let mut pt = ProgramTest::default();
        pt.prefer_bpf(false);
        pt.add_program("ringside_vaults", rv::ID, processor!(vaults_entry));
        pt.add_account(mint_key(), packed_mint());
        pt.add_account(other_mint(), packed_mint());
        let mut nine = packed_mint();
        nine.data[44] = 9;
        pt.add_account(nine_decimal_mint(), nine);
        let mut freezable = packed_mint();
        // COption tag and key of the freeze authority, the last 36 bytes of a mint.
        freezable.data[46] = 1;
        freezable.data[50..82].copy_from_slice(&[15u8; 32]);
        pt.add_account(freezable_mint(), freezable);
        pt.add_account(token_2022_mint(), Account { owner: anchor_spl::token_2022::ID, ..packed_mint() });
        let admin = Keypair::new_from_array([14u8; 32]);
        pt.add_account(admin.pubkey(), Account { lamports: 100 * SOL, owner: system_program::ID, ..Account::default() });
        pt.add_account(program_data_of(&rv::ID), program_data_account(admin.pubkey()));
        let mut users = Vec::new();
        for seed in [11u8, 12, 13] {
            let key = Keypair::new_from_array([seed; 32]);
            let usdc = Pubkey::new_unique();
            pt.add_account(key.pubkey(), Account { lamports: 100 * SOL, owner: system_program::ID, ..Account::default() });
            pt.add_account(usdc, packed_token(mint_key(), key.pubkey(), 1_000_000 * USDC));
            users.push(User { key, usdc });
        }
        let ctx = pt.start_with_context().await;
        let bob = users.pop().unwrap();
        let alice = users.pop().unwrap();
        let manager = users.pop().unwrap();
        Env { ctx, admin, manager, alice, bob, vault_id: 1 }
    }

    fn vault(&self) -> Pubkey {
        Pubkey::find_program_address(&[rv::VAULT_SEED, self.manager.key.pubkey().as_ref(), &self.vault_id.to_le_bytes()], &rv::ID).0
    }
    fn authority(&self) -> Pubkey {
        Pubkey::find_program_address(&[rv::VAULT_AUTH_SEED, self.vault().as_ref()], &rv::ID).0
    }
    fn vault_usdc(&self) -> Pubkey {
        Pubkey::find_program_address(&[rv::VAULT_USDC_SEED, self.vault().as_ref()], &rv::ID).0
    }
    fn depositor(&self, wallet: &Pubkey) -> Pubkey {
        Pubkey::find_program_address(&[rv::DEPOSITOR_SEED, self.vault().as_ref(), wallet.as_ref()], &rv::ID).0
    }

    async fn send(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> Result<(), BanksClientError> {
        let payer = self.ctx.payer.insecure_clone();
        let mut all: Vec<&Keypair> = vec![&payer];
        all.extend_from_slice(signers);
        // A fresh blockhash each time, so a retried identical instruction is a new transaction and not a cached result.
        let bh = self.ctx.get_new_latest_blockhash().await.unwrap();
        let tx = Transaction::new_signed_with_payer(ixs, Some(&payer.pubkey()), &all, bh);
        self.ctx.banks_client.process_transaction(tx).await?;
        self.assert_backed().await;
        Ok(())
    }

    /// After every successful step, shares never claim more than the USDC backs, and the share totals add up.
    async fn assert_backed(&mut self) {
        let Some(v) = self.try_vault_state().await else { return };
        let assets = self.usdc_balance(self.vault_usdc()).await;
        let claimable = rv::assets_for(v.total_shares, assets, v.total_shares).unwrap();
        assert!(claimable <= assets, "shares claim {claimable} of {assets}");
        let mut sum = 0u64;
        for w in [self.manager.key.pubkey(), self.alice.key.pubkey(), self.bob.key.pubkey()] {
            if let Some(d) = self.try_depositor(&w).await {
                sum += d.shares;
            }
        }
        assert_eq!(sum, v.total_shares, "depositor shares must add up to the total");
        let m = self.try_depositor(&self.manager.key.pubkey()).await.map(|d| d.shares).unwrap_or(0);
        assert_eq!(m, v.manager_shares);
    }

    async fn try_vault_state(&mut self) -> Option<Vault> {
        let acc = self.ctx.banks_client.get_account(self.vault()).await.unwrap()?;
        Some(Vault::try_deserialize(&mut acc.data.as_slice()).unwrap())
    }
    async fn vault_state(&mut self) -> Vault {
        self.try_vault_state().await.expect("vault exists")
    }
    async fn try_depositor(&mut self, wallet: &Pubkey) -> Option<Depositor> {
        let acc = self.ctx.banks_client.get_account(self.depositor(wallet)).await.unwrap()?;
        Some(Depositor::try_deserialize(&mut acc.data.as_slice()).unwrap())
    }
    async fn usdc_balance(&mut self, a: Pubkey) -> u64 {
        let acc = self.ctx.banks_client.get_account(a).await.unwrap().unwrap();
        spl_token::state::Account::unpack(&acc.data).unwrap().amount
    }

    fn create_ix(&self, mandate: Mandate, fees: FeeTerms, stake: u64) -> Instruction {
        let manager = self.manager.key.pubkey();
        Instruction {
            program_id: rv::ID,
            accounts: rv::accounts::CreateVault {
                manager,
                vault: self.vault(),
                vault_authority: self.authority(),
                usdc_mint: mint_key(),
                vault_usdc: self.vault_usdc(),
                manager_depositor: self.depositor(&manager),
                manager_usdc: self.manager.usdc,
                token_program: spl_token::ID,
                system_program: system_program::ID,
                config: config(),
            }
            .to_account_metas(None),
            data: rv::instruction::CreateVault { vault_id: self.vault_id, mandate, fees, stake }.data(),
        }
    }

    fn init_config_ix(&self, authority: Pubkey, mint: Pubkey) -> Instruction {
        Instruction {
            program_id: rv::ID,
            accounts: rv::accounts::InitializeConfig {
                authority,
                config: config(),
                usdc_mint: mint,
                program_data: program_data_of(&rv::ID),
                system_program: system_program::ID,
            }
            .to_account_metas(None),
            data: rv::instruction::InitializeConfig {}.data(),
        }
    }

    fn set_paused_ix(&self, authority: Pubkey, paused: bool) -> Instruction {
        Instruction {
            program_id: rv::ID,
            accounts: rv::accounts::AdminOnly { authority, config: config() }.to_account_metas(None),
            data: rv::instruction::SetPaused { paused }.data(),
        }
    }

    fn propose_ix(&self, authority: Pubkey, new_authority: Pubkey) -> Instruction {
        Instruction {
            program_id: rv::ID,
            accounts: rv::accounts::ProposeAuthority {
                authority,
                config: config(),
                pending: pending_authority(),
                system_program: system_program::ID,
                payer: self.ctx.payer.pubkey(),
            }
            .to_account_metas(None),
            data: rv::instruction::ProposeAuthority { new_authority }.data(),
        }
    }

    fn accept_ix(&self, new_authority: Pubkey) -> Instruction {
        Instruction {
            program_id: rv::ID,
            accounts: rv::accounts::AcceptAuthority { new_authority, config: config(), pending: pending_authority() }.to_account_metas(None),
            data: rv::instruction::AcceptAuthority {}.data(),
        }
    }

    async fn config_state(&mut self) -> rv::Config {
        let acc = self.ctx.banks_client.get_account(config()).await.unwrap().expect("config exists");
        rv::Config::try_deserialize(&mut acc.data.as_slice()).unwrap()
    }

    async fn create(&mut self, stake: u64) {
        let ix = self.create_ix(mandate(), FEES, stake);
        let m = self.manager.key.insecure_clone();
        self.send(&[ix], &[&m]).await.unwrap();
    }

    fn deposit_ix(&self, who: &User, amount: u64) -> Instruction {
        let wallet = who.key.pubkey();
        Instruction {
            program_id: rv::ID,
            accounts: rv::accounts::Deposit {
                wallet,
                vault: self.vault(),
                vault_usdc: self.vault_usdc(),
                depositor: self.depositor(&wallet),
                wallet_usdc: who.usdc,
                token_program: spl_token::ID,
                system_program: system_program::ID,
                config: config(),
            }
            .to_account_metas(None),
            data: rv::instruction::Deposit { amount, min_shares: 0 }.data(),
        }
    }

    fn withdraw_ix(&self, who: &User, shares: u64) -> Instruction {
        let wallet = who.key.pubkey();
        Instruction {
            program_id: rv::ID,
            accounts: rv::accounts::Withdraw {
                wallet,
                vault: self.vault(),
                vault_authority: self.authority(),
                vault_usdc: self.vault_usdc(),
                depositor: self.depositor(&wallet),
                wallet_usdc: who.usdc,
                token_program: spl_token::ID,
            }
            .to_account_metas(None),
            data: rv::instruction::Withdraw { shares }.data(),
        }
    }

    fn manager_ix(&self, signer: Pubkey, data: Vec<u8>) -> Instruction {
        Instruction { program_id: rv::ID, accounts: rv::accounts::ManagerOnly { manager: signer, vault: self.vault() }.to_account_metas(None), data }
    }

    async fn deposit(&mut self, who: u8, amount: u64) -> Result<(), BanksClientError> {
        let (ix, k) = match who {
            0 => (self.deposit_ix(&self.manager, amount), self.manager.key.insecure_clone()),
            1 => (self.deposit_ix(&self.alice, amount), self.alice.key.insecure_clone()),
            _ => (self.deposit_ix(&self.bob, amount), self.bob.key.insecure_clone()),
        };
        self.send(&[ix], &[&k]).await
    }

    async fn withdraw(&mut self, who: u8, shares: u64) -> Result<(), BanksClientError> {
        let (ix, k) = match who {
            0 => (self.withdraw_ix(&self.manager, shares), self.manager.key.insecure_clone()),
            1 => (self.withdraw_ix(&self.alice, shares), self.alice.key.insecure_clone()),
            _ => (self.withdraw_ix(&self.bob, shares), self.bob.key.insecure_clone()),
        };
        self.send(&[ix], &[&k]).await
    }

    /// Rewrites stored vault fields directly, to stand in for state that V PR3 and PR5 will produce.
    async fn patch_vault(&mut self, f: impl FnOnce(&mut Vault)) {
        let key = self.vault();
        let mut acc = self.ctx.banks_client.get_account(key).await.unwrap().unwrap();
        let mut v = Vault::try_deserialize(&mut acc.data.as_slice()).unwrap();
        f(&mut v);
        let mut data = Vec::new();
        v.try_serialize(&mut data).unwrap();
        acc.data[..data.len()].copy_from_slice(&data);
        self.ctx.set_account(&key, &acc.into());
    }

    /// Takes USDC out of the vault's token account without a withdrawal (stands in for a trading loss).
    async fn patch_usdc_out(&mut self, amount: u64) {
        let key = self.vault_usdc();
        let mut acc = self.ctx.banks_client.get_account(key).await.unwrap().unwrap();
        let bal = u64::from_le_bytes(acc.data[64..72].try_into().unwrap());
        acc.data[64..72].copy_from_slice(&(bal - amount).to_le_bytes());
        self.ctx.set_account(&key, &acc.into());
    }

    /// Sends USDC straight to the vault's token account, bypassing the program (a donation).
    async fn donate(&mut self, amount: u64) {
        let ix = spl_token::instruction::transfer(&spl_token::ID, &self.bob.usdc, &self.vault_usdc(), &self.bob.key.pubkey(), &[], amount).unwrap();
        let k = self.bob.key.insecure_clone();
        self.send(&[ix], &[&k]).await.unwrap();
    }
}

/// Devnet only: a build without `devnet` (and without `vault-tests`) refuses to create a vault.
#[cfg(not(feature = "vault-tests"))]
#[tokio::test]
async fn a_build_without_devnet_refuses_to_create_a_vault() {
    let mut env = Env::new().await;
    let m = env.manager.key.insecure_clone();
    let ix = env.create_ix(mandate(), FEES, 100 * USDC);
    assert_eq!(custom_err(env.send(&[ix], &[&m]).await.unwrap_err()), code(VaultError::NotEnabled));
    assert!(env.try_vault_state().await.is_none(), "no vault account was left behind");
}

#[cfg(feature = "vault-tests")]
#[tokio::test]
async fn create_vault_takes_the_stake_and_owns_its_usdc_through_the_authority() {
    let mut env = Env::new().await;
    env.create(100 * USDC).await;
    let v = env.vault_state().await;
    assert_eq!(v.manager, env.manager.key.pubkey());
    assert_eq!(v.mandate, mandate());
    assert_eq!(v.fees, FEES);
    assert_eq!(v.status, VaultStatus::Active);
    assert_eq!(v.open_positions, 0);
    assert_eq!(v.total_shares, 100 * USDC * 1_000);
    assert_eq!(v.manager_shares, v.total_shares);
    assert_eq!(env.usdc_balance(env.vault_usdc()).await, 100 * USDC);
    let acc = env.ctx.banks_client.get_account(env.vault_usdc()).await.unwrap().unwrap();
    let t = spl_token::state::Account::unpack(&acc.data).unwrap();
    assert_eq!(t.owner, env.authority(), "only the vault authority can move the vault's USDC");
    assert_eq!(t.mint, mint_key());
    // The authority is data-less: nothing is created at its address.
    assert!(env.ctx.banks_client.get_account(env.authority()).await.unwrap().is_none());
}

#[cfg(feature = "vault-tests")]
#[tokio::test]
async fn create_vault_refuses_a_small_stake_a_bad_mandate_and_high_fees() {
    let mut env = Env::new().await;
    let m = env.manager.key.insecure_clone();
    let ix = env.create_ix(mandate(), FEES, 99 * USDC);
    assert_eq!(custom_err(env.send(&[ix], &[&m]).await.unwrap_err()), code(VaultError::StakeTooLow));
    let mut bad = mandate();
    bad.max_drawdown_bps = 9_000;
    let ix = env.create_ix(bad, FEES, 100 * USDC);
    assert_eq!(custom_err(env.send(&[ix], &[&m]).await.unwrap_err()), code(VaultError::BadMandate));
    let ix = env.create_ix(mandate(), FeeTerms { mgmt_fee_bps_per_year: 300, perf_fee_bps: 0 }, 100 * USDC);
    assert_eq!(custom_err(env.send(&[ix], &[&m]).await.unwrap_err()), code(VaultError::BadFees));
}

#[cfg(feature = "vault-tests")]
#[tokio::test]
async fn deposits_and_withdrawals_at_a_flat_point_pay_the_exact_share_price() {
    let mut env = Env::new().await;
    env.create(1_000 * USDC).await;
    env.deposit(1, 5_000 * USDC).await.unwrap();
    env.deposit(2, 2_000 * USDC).await.unwrap();
    assert_eq!(env.usdc_balance(env.vault_usdc()).await, 8_000 * USDC);

    // A gain lands in the vault (as a settled payout will in V PR3): every holder's shares are worth more.
    env.donate(800 * USDC).await;
    let alice_shares = env.try_depositor(&env.alice.key.pubkey()).await.unwrap().shares;
    let before = env.usdc_balance(env.alice.usdc).await;
    env.withdraw(1, alice_shares).await.unwrap();
    let got = env.usdc_balance(env.alice.usdc).await - before;
    // 5,000 of 8,000 plus 5/8 of the 800 gain, less at most a rounding sliver to the vault.
    assert!(got <= 5_500 * USDC && got >= 5_500 * USDC - 10, "alice got {got}");
    assert_eq!(env.try_depositor(&env.alice.key.pubkey()).await.unwrap().shares, 0);

    // The high-water mark rose with the gain.
    let v = env.vault_state().await;
    assert!(v.hwm_per_share_q64 > rv::price_per_share_q64(1_000 * USDC * 1_000, 1_000 * USDC));

    // Nobody withdraws shares they don't hold.
    let bob_shares = env.try_depositor(&env.bob.key.pubkey()).await.unwrap().shares;
    assert_eq!(custom_err(env.withdraw(2, bob_shares + 1).await.unwrap_err()), code(VaultError::InsufficientShares));
    assert_eq!(custom_err(env.deposit(2, 0).await.unwrap_err()), code(VaultError::ZeroAmount));
}

/// F-V1: a depositor who leaves entirely and comes back at a higher share price restarts their
/// mark at that price, so they never owe a performance fee on gains made while they held nothing.
#[cfg(feature = "vault-tests")]
#[tokio::test]
async fn a_depositor_who_exits_and_re_enters_higher_restarts_their_mark() {
    let mut env = Env::new().await;
    env.create(1_000 * USDC).await;
    env.deposit(1, 5_000 * USDC).await.unwrap();
    let first = env.try_depositor(&env.alice.key.pubkey()).await.unwrap();
    env.deposit(2, 1_000 * USDC).await.unwrap();

    env.donate(700 * USDC).await;
    let shares = first.shares;
    env.withdraw(1, shares).await.unwrap();
    assert_eq!(env.try_depositor(&env.alice.key.pubkey()).await.unwrap().shares, 0);

    // The price keeps rising while Alice holds nothing, then she re-enters.
    env.donate(900 * USDC).await;
    env.deposit(1, 3_000 * USDC).await.unwrap();
    let v = env.vault_state().await;
    let assets = env.usdc_balance(env.vault_usdc()).await;
    let price_now = rv::price_per_share_q64(v.total_shares, assets);
    let again = env.try_depositor(&env.alice.key.pubkey()).await.unwrap();
    assert!(again.hwm_per_share_q64 > first.hwm_per_share_q64, "the old mark is gone");
    assert_eq!(again.hwm_per_share_q64, price_now, "the mark restarts at the price she entered at");
}

/// F-V1: topping up moves the mark to the share-weighted average of the old mark and the new price.
#[cfg(feature = "vault-tests")]
#[tokio::test]
async fn a_top_up_moves_the_mark_to_the_share_weighted_average() {
    let mut env = Env::new().await;
    env.create(1_000 * USDC).await;
    env.deposit(1, 4_000 * USDC).await.unwrap();
    let a = env.try_depositor(&env.alice.key.pubkey()).await.unwrap();

    env.donate(1_250 * USDC).await;
    env.deposit(1, 2_000 * USDC).await.unwrap();
    let v = env.vault_state().await;
    let assets = env.usdc_balance(env.vault_usdc()).await;
    let b = env.try_depositor(&env.alice.key.pubkey()).await.unwrap();
    let top_up = b.shares - a.shares;
    let price_now = rv::price_per_share_q64(v.total_shares, assets);
    assert!(price_now > a.hwm_per_share_q64 && top_up > 0);

    let expected = (a.hwm_per_share_q64 * a.shares as u128 + price_now * top_up as u128) / b.shares as u128;
    assert!(b.hwm_per_share_q64.abs_diff(expected) <= 1, "mark {} expected {}", b.hwm_per_share_q64, expected);
    assert!(b.hwm_per_share_q64 > a.hwm_per_share_q64 && b.hwm_per_share_q64 < price_now);

    // A top-up below the old mark pulls it down the same way (the price fell back after a loss).
    env.patch_usdc_out(1_500 * USDC).await;
    env.deposit(1, 1_000 * USDC).await.unwrap();
    let c = env.try_depositor(&env.alice.key.pubkey()).await.unwrap();
    let v = env.vault_state().await;
    let assets = env.usdc_balance(env.vault_usdc()).await;
    let price_low = rv::price_per_share_q64(v.total_shares, assets);
    assert!(price_low < b.hwm_per_share_q64);
    let added = c.shares - b.shares;
    let expected = (b.hwm_per_share_q64 * b.shares as u128 + price_low * added as u128) / c.shares as u128;
    assert!(c.hwm_per_share_q64.abs_diff(expected) <= 1, "mark {} expected {}", c.hwm_per_share_q64, expected);
}

/// Placeholder for V PR5, which adds the performance fee: with a depositor in profit, a deposit followed by a
/// withdrawal of the same shares must not lower the fee owed. That holds only if the fee is charged at the
/// deposit price before the mark is blended (see `weighted_hwm_q64`).
#[cfg(feature = "vault-tests")]
#[tokio::test]
#[ignore = "V PR5: needs the performance fee"]
async fn pr5_round_trip_cannot_lower_the_fee_owed() {
    unimplemented!("charge the fee, then deposit and withdraw in one transaction, and compare the fee owed");
}

#[cfg(feature = "vault-tests")]
#[tokio::test]
async fn nothing_moves_in_or_out_while_positions_are_open() {
    let mut env = Env::new().await;
    env.create(1_000 * USDC).await;
    env.deposit(1, 1_000 * USDC).await.unwrap();
    env.patch_vault(|v| v.open_positions = 1).await;
    assert_eq!(custom_err(env.deposit(1, 100 * USDC).await.unwrap_err()), code(VaultError::NotFlat));
    assert_eq!(custom_err(env.withdraw(1, 1).await.unwrap_err()), code(VaultError::NotFlat));
    env.patch_vault(|v| v.open_positions = 0).await;
    env.withdraw(1, 1).await.unwrap();
}

#[cfg(feature = "vault-tests")]
#[tokio::test]
async fn a_winding_down_vault_takes_no_deposits_but_lets_everyone_out() {
    let mut env = Env::new().await;
    env.create(1_000 * USDC).await;
    env.deposit(1, 1_000 * USDC).await.unwrap();
    env.patch_vault(|v| v.status = VaultStatus::WindingDown).await;
    assert_eq!(custom_err(env.deposit(2, 100 * USDC).await.unwrap_err()), code(VaultError::WindingDown));
    let s = env.try_depositor(&env.alice.key.pubkey()).await.unwrap().shares;
    env.withdraw(1, s).await.unwrap();
    let s = env.try_depositor(&env.manager.key.pubkey()).await.unwrap().shares;
    env.withdraw(0, s).await.unwrap();
    assert_eq!(env.vault_state().await.total_shares, 0);
}

#[cfg(feature = "vault-tests")]
#[tokio::test]
async fn the_manager_keeps_five_percent_while_others_are_in() {
    let mut env = Env::new().await;
    env.create(100 * USDC).await;
    // 100 USDC is 5% of 2,000: a 1,900 deposit is the most another depositor can add.
    assert_eq!(custom_err(env.deposit(1, 1_901 * USDC).await.unwrap_err()), code(VaultError::ManagerStakeRule));
    env.deposit(1, 1_900 * USDC).await.unwrap();
    // The manager can't take any stake out while Alice is in.
    assert_eq!(custom_err(env.withdraw(0, 1_000).await.unwrap_err()), code(VaultError::ManagerStakeRule));
    // The manager can add more, which lets more in.
    env.deposit(0, 100 * USDC).await.unwrap();
    env.deposit(2, 1_500 * USDC).await.unwrap();
    // Once the others leave, the manager may leave too.
    let s = env.try_depositor(&env.alice.key.pubkey()).await.unwrap().shares;
    env.withdraw(1, s).await.unwrap();
    let s = env.try_depositor(&env.bob.key.pubkey()).await.unwrap().shares;
    env.withdraw(2, s).await.unwrap();
    let s = env.try_depositor(&env.manager.key.pubkey()).await.unwrap().shares;
    env.withdraw(0, s).await.unwrap();
}

#[cfg(feature = "vault-tests")]
#[tokio::test]
async fn a_donation_before_the_first_outside_deposit_does_not_take_it() {
    let mut env = Env::new().await;
    env.create(100 * USDC).await;
    // The manager donates 100,000 USDC to inflate the price ahead of Alice.
    let ix = spl_token::instruction::transfer(&spl_token::ID, &env.manager.usdc, &env.vault_usdc(), &env.manager.key.pubkey(), &[], 100_000 * USDC).unwrap();
    let m = env.manager.key.insecure_clone();
    env.send(&[ix], &[&m]).await.unwrap();
    // The stake rule now counts in shares, and the manager holds all of them.
    env.deposit(1, 1_000 * USDC).await.unwrap();
    let s = env.try_depositor(&env.alice.key.pubkey()).await.unwrap().shares;
    let before = env.usdc_balance(env.alice.usdc).await;
    env.withdraw(1, s).await.unwrap();
    let back = env.usdc_balance(env.alice.usdc).await - before;
    assert!(back >= 1_000 * USDC - 10, "alice got back {back}");
}

#[cfg(feature = "vault-tests")]
#[tokio::test]
async fn only_the_manager_tightens_and_nobody_loosens_or_raises_fees() {
    let mut env = Env::new().await;
    env.create(100 * USDC).await;
    let m = env.manager.key.insecure_clone();
    let stranger = env.alice.key.insecure_clone();

    let mut tight = mandate();
    tight.max_positions = 3;
    tight.max_lev_bps = 20_000;
    let ix = env.manager_ix(stranger.pubkey(), rv::instruction::TightenMandate { next: tight }.data());
    assert_eq!(custom_err(env.send(&[ix], &[&stranger]).await.unwrap_err()), code(VaultError::Unauthorized));
    let ix = env.manager_ix(m.pubkey(), rv::instruction::TightenMandate { next: tight }.data());
    env.send(&[ix], &[&m]).await.unwrap();
    assert_eq!(env.vault_state().await.mandate, tight);
    // Back to the original is a loosening now.
    let ix = env.manager_ix(m.pubkey(), rv::instruction::TightenMandate { next: mandate() }.data());
    assert_eq!(custom_err(env.send(&[ix], &[&m]).await.unwrap_err()), code(VaultError::LoosensMandate));

    let lower = FeeTerms { mgmt_fee_bps_per_year: 100, perf_fee_bps: 1_500 };
    let ix = env.manager_ix(m.pubkey(), rv::instruction::LowerFees { next: lower }.data());
    env.send(&[ix], &[&m]).await.unwrap();
    assert_eq!(env.vault_state().await.fees, lower);
    let ix = env.manager_ix(m.pubkey(), rv::instruction::LowerFees { next: FEES }.data());
    assert_eq!(custom_err(env.send(&[ix], &[&m]).await.unwrap_err()), code(VaultError::RaisesFee));
}

#[cfg(feature = "vault-tests")]
#[tokio::test]
async fn vault_and_depositor_accounts_carry_a_version_byte_and_spare_bytes() {
    let mut env = Env::new().await;
    env.create(100 * USDC).await;
    env.deposit(1, 100 * USDC).await.unwrap();
    // 8 discriminator + the fields, then one version byte and zeroed room for later fields.
    for (key, fields, spare) in [(env.vault(), 496, 120), (env.depositor(&env.alice.key.pubkey()), 105, 32)] {
        let data = env.ctx.banks_client.get_account(key).await.unwrap().unwrap().data;
        assert_eq!(data.len(), 8 + fields + 1 + spare);
        assert_eq!(data[8 + fields], 1, "version");
        assert!(data[8 + fields + 1..].iter().all(|b| *b == 0));
    }
}

// ---- Config: the upgrade authority, the mint, pause and handover ----

#[tokio::test]
async fn only_the_upgrade_authority_initializes_the_config_and_only_once() {
    let mut env = Env::uninitialized().await;
    let admin = env.admin.insecure_clone();
    let stranger = env.alice.key.insecure_clone();
    let ix = env.init_config_ix(stranger.pubkey(), mint_key());
    assert_eq!(custom_err(env.send(&[ix], &[&stranger]).await.unwrap_err()), code(VaultError::NotUpgradeAuthority));
    let ix = env.init_config_ix(admin.pubkey(), mint_key());
    env.send(&[ix], &[&admin]).await.unwrap();
    let c = env.config_state().await;
    assert_eq!((c.authority, c.usdc_mint, c.paused, c.version), (admin.pubkey(), mint_key(), false, 1));
    let acc = env.ctx.banks_client.get_account(config()).await.unwrap().unwrap();
    assert_eq!(acc.data.len(), 8 + 32 + 32 + 1 + 1 + 1 + 64);
    let ix = env.init_config_ix(admin.pubkey(), other_mint());
    assert!(env.send(&[ix], &[&admin]).await.is_err(), "a second initialize must fail");
    assert_eq!(env.config_state().await.usdc_mint, mint_key());
}

#[tokio::test]
async fn the_config_mint_must_be_a_six_decimal_spl_token_mint() {
    let mut env = Env::uninitialized().await;
    let admin = env.admin.insecure_clone();
    let ix = env.init_config_ix(admin.pubkey(), nine_decimal_mint());
    assert_eq!(custom_err(env.send(&[ix], &[&admin]).await.unwrap_err()), code(VaultError::WrongMint));
    // A freeze authority could stop every withdrawal.
    let ix = env.init_config_ix(admin.pubkey(), freezable_mint());
    assert_eq!(custom_err(env.send(&[ix], &[&admin]).await.unwrap_err()), code(VaultError::FreezableMint));
    // A Token-2022 mint is refused by the account type, so no extension can reach a vault.
    let ix = env.init_config_ix(admin.pubkey(), token_2022_mint());
    let wrong_owner = anchor_lang::error::ErrorCode::AccountOwnedByWrongProgram as u32;
    assert_eq!(custom_err(env.send(&[ix], &[&admin]).await.unwrap_err()), wrong_owner);
}

#[cfg(feature = "vault-tests")]
#[tokio::test]
async fn a_vault_takes_only_the_configured_mint_and_the_spl_token_program() {
    let mut env = Env::new().await;
    let m = env.manager.key.insecure_clone();
    // The manager's own account for another mint: everything else in the instruction is consistent with it.
    let other_usdc = Pubkey::new_unique();
    env.ctx.set_account(&other_usdc, &packed_token(other_mint(), m.pubkey(), 1_000 * USDC).into());
    let mut ix = env.create_ix(mandate(), FEES, 100 * USDC);
    for meta in ix.accounts.iter_mut() {
        if meta.pubkey == mint_key() {
            meta.pubkey = other_mint();
        } else if meta.pubkey == env.manager.usdc {
            meta.pubkey = other_usdc;
        }
    }
    assert_eq!(custom_err(env.send(&[ix], &[&m]).await.unwrap_err()), code(VaultError::WrongMint));
    assert!(env.try_vault_state().await.is_none());

    let mut ix = env.create_ix(mandate(), FEES, 100 * USDC);
    for meta in ix.accounts.iter_mut().filter(|a| a.pubkey == spl_token::ID) {
        meta.pubkey = anchor_spl::token_2022::ID;
    }
    let wrong_program = anchor_lang::error::ErrorCode::InvalidProgramId as u32;
    assert_eq!(custom_err(env.send(&[ix], &[&m]).await.unwrap_err()), wrong_program);
}

#[cfg(feature = "vault-tests")]
#[tokio::test]
async fn a_pause_stops_new_money_and_never_stops_a_withdrawal() {
    let mut env = Env::new().await;
    env.create(1_000 * USDC).await;
    env.deposit(1, 1_000 * USDC).await.unwrap();
    let admin = env.admin.insecure_clone();
    let stranger = env.alice.key.insecure_clone();
    let ix = env.set_paused_ix(stranger.pubkey(), true);
    assert_eq!(custom_err(env.send(&[ix], &[&stranger]).await.unwrap_err()), code(VaultError::Unauthorized));
    let ix = env.set_paused_ix(admin.pubkey(), true);
    env.send(&[ix], &[&admin]).await.unwrap();

    assert_eq!(custom_err(env.deposit(1, 100 * USDC).await.unwrap_err()), code(VaultError::Paused));
    assert_eq!(custom_err(env.deposit(0, 100 * USDC).await.unwrap_err()), code(VaultError::Paused));
    env.vault_id = 2;
    let m = env.manager.key.insecure_clone();
    let ix = env.create_ix(mandate(), FEES, 100 * USDC);
    assert_eq!(custom_err(env.send(&[ix], &[&m]).await.unwrap_err()), code(VaultError::Paused));
    env.vault_id = 1;

    let s = env.try_depositor(&env.alice.key.pubkey()).await.unwrap().shares;
    env.withdraw(1, s).await.unwrap();
    let ix = env.set_paused_ix(admin.pubkey(), false);
    env.send(&[ix], &[&admin]).await.unwrap();
    env.deposit(1, 100 * USDC).await.unwrap();
}

#[tokio::test]
async fn the_authority_is_handed_over_in_two_steps() {
    let mut env = Env::new().await;
    let admin = env.admin.insecure_clone();
    let next = env.alice.key.insecure_clone();
    let other = env.bob.key.insecure_clone();
    let ix = env.propose_ix(other.pubkey(), other.pubkey());
    assert_eq!(custom_err(env.send(&[ix], &[&other]).await.unwrap_err()), code(VaultError::Unauthorized));
    let ix = env.propose_ix(admin.pubkey(), next.pubkey());
    env.send(&[ix], &[&admin]).await.unwrap();
    assert_eq!(env.config_state().await.authority, admin.pubkey(), "proposing changes nothing yet");
    let ix = env.accept_ix(other.pubkey());
    assert_eq!(custom_err(env.send(&[ix], &[&other]).await.unwrap_err()), code(VaultError::NotPendingAuthority));
    let ix = env.accept_ix(next.pubkey());
    env.send(&[ix], &[&next]).await.unwrap();
    assert_eq!(env.config_state().await.authority, next.pubkey());
    assert!(env.ctx.banks_client.get_account(pending_authority()).await.unwrap().is_none(), "the proposal is closed");
    let ix = env.set_paused_ix(admin.pubkey(), true);
    assert_eq!(custom_err(env.send(&[ix], &[&admin]).await.unwrap_err()), code(VaultError::Unauthorized));
    let ix = env.set_paused_ix(next.pubkey(), true);
    env.send(&[ix], &[&next]).await.unwrap();
    assert!(env.config_state().await.paused);
}

// ---- Dust and account substitution ----

#[cfg(feature = "vault-tests")]
#[tokio::test]
async fn a_deposit_that_would_mint_no_shares_is_refused() {
    let mut env = Env::new().await;
    env.create(100 * USDC).await;
    // A donation large enough that one micro-USDC buys less than a share.
    env.donate(200_000 * USDC).await;
    assert_eq!(custom_err(env.deposit(0, 1).await.unwrap_err()), code(VaultError::DustDeposit));
}

#[cfg(feature = "vault-tests")]
#[tokio::test]
async fn another_vaults_usdc_and_another_wallets_shares_cannot_be_substituted() {
    let mut env = Env::new().await;
    env.create(1_000 * USDC).await;
    env.deposit(1, 1_000 * USDC).await.unwrap();
    let (first_usdc, first_vault) = (env.vault_usdc(), env.vault());
    env.vault_id = 2;
    env.create(1_000 * USDC).await;
    let second_usdc = env.vault_usdc();
    env.vault_id = 1;
    assert_eq!(env.vault(), first_vault);
    let seeds = anchor_lang::error::ErrorCode::ConstraintSeeds as u32;

    // The first vault's shares redeemed against the second vault's money.
    let alice = env.alice.key.insecure_clone();
    let mut ix = env.withdraw_ix(&env.alice, 1_000);
    for meta in ix.accounts.iter_mut().filter(|a| a.pubkey == first_usdc) {
        meta.pubkey = second_usdc;
    }
    assert_eq!(custom_err(env.send(&[ix], &[&alice]).await.unwrap_err()), seeds);

    // Bob redeeming Alice's depositor account.
    let bob = env.bob.key.insecure_clone();
    let (alices, bobs) = (env.depositor(&alice.pubkey()), env.depositor(&bob.pubkey()));
    let mut ix = env.withdraw_ix(&env.bob, 1_000);
    for meta in ix.accounts.iter_mut().filter(|a| a.pubkey == bobs) {
        meta.pubkey = alices;
    }
    assert_eq!(custom_err(env.send(&[ix], &[&bob]).await.unwrap_err()), seeds);
}

// ---- Minimum shares, the stake minimum, closing to deposits, the payout account and the peak price ----

#[cfg(feature = "vault-tests")]
impl Env {
    fn deposit_min_ix(&self, who: &User, amount: u64, min_shares: u64) -> Instruction {
        let mut ix = self.deposit_ix(who, amount);
        ix.data = rv::instruction::Deposit { amount, min_shares }.data();
        ix
    }
    async fn shares_of(&mut self, wallet: Pubkey) -> u64 {
        self.try_depositor(&wallet).await.map(|d| d.shares).unwrap_or(0)
    }
}

/// VA-R2: the depositor names the fewest shares they accept.
#[cfg(feature = "vault-tests")]
#[tokio::test]
async fn a_deposit_below_the_minimum_shares_is_refused() {
    let mut env = Env::new().await;
    env.create(1_000 * USDC).await;
    let v = env.vault_state().await;
    let quoted = rv::shares_for(v.total_shares, 1_000 * USDC, 200 * USDC).unwrap();
    // The price moves between the quote and the deposit.
    env.donate(100 * USDC).await;
    let alice = env.alice.key.insecure_clone();
    let ix = env.deposit_min_ix(&env.alice, 200 * USDC, quoted);
    assert_eq!(custom_err(env.send(&[ix], &[&alice]).await.unwrap_err()), code(VaultError::TooFewShares));
    let now = rv::shares_for(v.total_shares, 1_100 * USDC, 200 * USDC).unwrap();
    let ix = env.deposit_min_ix(&env.alice, 200 * USDC, now + 1);
    assert_eq!(custom_err(env.send(&[ix], &[&alice]).await.unwrap_err()), code(VaultError::TooFewShares));
    let ix = env.deposit_min_ix(&env.alice, 200 * USDC, now);
    env.send(&[ix], &[&alice]).await.unwrap();
    assert_eq!(env.shares_of(alice.pubkey()).await, now);
}

/// VA-R3: below the shares that the minimum stake bought at the start, no outside deposit; every exit stays open.
#[cfg(feature = "vault-tests")]
#[tokio::test]
async fn the_minimum_stake_keeps_applying_in_shares_and_never_blocks_an_exit() {
    let mut env = Env::new().await;
    env.create(200 * USDC).await;
    env.deposit(1, 1_000 * USDC).await.unwrap();
    env.withdraw(1, 1_000).await.unwrap();
    let alice = env.alice.key.pubkey();
    let manager = env.manager.key.pubkey();
    let a = env.shares_of(alice).await;
    env.withdraw(1, a).await.unwrap();
    // Alone, the manager goes down to one share less than the minimum.
    let m = env.shares_of(manager).await;
    env.withdraw(0, m - rv::MIN_MANAGER_SHARES + 1).await.unwrap();
    // A donation makes those shares worth far more than 100 USDC; the minimum is counted in shares, so it does not help.
    env.donate(1_000 * USDC).await;
    assert_eq!(custom_err(env.deposit(1, 100 * USDC).await.unwrap_err()), code(VaultError::StakeTooLow));
    // The manager can restore it, and then others can come in.
    env.deposit(0, 5 * USDC).await.unwrap();
    assert!(env.shares_of(manager).await >= rv::MIN_MANAGER_SHARES - 1);
    env.deposit(0, 5 * USDC).await.unwrap();
    env.deposit(1, 100 * USDC).await.unwrap();
    // With Alice in, the manager drops below the minimum (still above 5%): no deposit, and Alice still leaves.
    let m = env.shares_of(manager).await;
    env.withdraw(0, m - rv::MIN_MANAGER_SHARES / 2).await.unwrap();
    assert_eq!(custom_err(env.deposit(1, USDC).await.unwrap_err()), code(VaultError::StakeTooLow));
    // Exits never depend on it.
    let a = env.shares_of(alice).await;
    env.withdraw(1, a).await.unwrap();
    let m = env.shares_of(manager).await;
    env.withdraw(0, m).await.unwrap();
}

#[test]
fn the_minimum_manager_shares_are_what_the_minimum_stake_buys_at_creation() {
    assert_eq!(Some(rv::MIN_MANAGER_SHARES), rv::shares_for(0, 0, rv::MIN_MANAGER_STAKE));
}

/// VA-R5: the manager can close a vault to outside deposits. Exits are unaffected.
#[cfg(feature = "vault-tests")]
#[tokio::test]
async fn the_manager_can_close_the_vault_to_new_deposits() {
    let mut env = Env::new().await;
    env.create(100 * USDC).await;
    env.deposit(1, 500 * USDC).await.unwrap();
    let m = env.manager.key.insecure_clone();
    let stranger = env.bob.key.insecure_clone();
    let ix = env.manager_ix(stranger.pubkey(), rv::instruction::SetDepositsClosed { closed: true }.data());
    assert_eq!(custom_err(env.send(&[ix], &[&stranger]).await.unwrap_err()), code(VaultError::Unauthorized));
    let ix = env.manager_ix(m.pubkey(), rv::instruction::SetDepositsClosed { closed: true }.data());
    env.send(&[ix], &[&m]).await.unwrap();
    assert_eq!(custom_err(env.deposit(2, 100 * USDC).await.unwrap_err()), code(VaultError::DepositsClosed));
    assert_eq!(custom_err(env.deposit(1, 100 * USDC).await.unwrap_err()), code(VaultError::DepositsClosed));
    env.deposit(0, 100 * USDC).await.unwrap();
    let a = env.shares_of(env.alice.key.pubkey()).await;
    env.withdraw(1, a).await.unwrap();
    let ix = env.manager_ix(m.pubkey(), rv::instruction::SetDepositsClosed { closed: false }.data());
    env.send(&[ix], &[&m]).await.unwrap();
    env.deposit(2, 100 * USDC).await.unwrap();
}

/// VA-R9: the vault's own USDC account is not a payout account.
#[cfg(feature = "vault-tests")]
#[tokio::test]
async fn a_withdrawal_cannot_pay_into_the_vaults_own_account() {
    let mut env = Env::new().await;
    env.create(100 * USDC).await;
    env.deposit(1, 500 * USDC).await.unwrap();
    let alice = env.alice.key.insecure_clone();
    let shares = env.shares_of(alice.pubkey()).await;
    let (mine, vaults) = (env.alice.usdc, env.vault_usdc());
    let mut ix = env.withdraw_ix(&env.alice, shares);
    for meta in ix.accounts.iter_mut().filter(|a| a.pubkey == mine) {
        meta.pubkey = vaults;
    }
    assert_eq!(custom_err(env.send(&[ix], &[&alice]).await.unwrap_err()), code(VaultError::PayoutToVault));
    assert_eq!(env.shares_of(alice.pubkey()).await, shares);
    env.withdraw(1, shares).await.unwrap();
}

/// An emptied vault starts its peak price again; one that is winding down stays wound down.
#[cfg(feature = "vault-tests")]
#[tokio::test]
async fn an_emptied_vault_restarts_its_peak_price_and_a_winding_down_one_is_not_revived() {
    let mut env = Env::new().await;
    env.create(100 * USDC).await;
    env.donate(1_000 * USDC).await;
    env.deposit(0, 100 * USDC).await.unwrap();
    let peak = env.vault_state().await.hwm_per_share_q64;
    // A trading loss, then everybody leaves.
    env.patch_usdc_out(1_199 * USDC).await;
    let m = env.shares_of(env.manager.key.pubkey()).await;
    env.withdraw(0, m).await.unwrap();
    env.deposit(0, 300 * USDC).await.unwrap();
    let v = env.vault_state().await;
    let assets = env.usdc_balance(env.vault_usdc()).await;
    assert_eq!(v.hwm_per_share_q64, rv::price_per_share_q64(v.total_shares, assets));
    assert!(v.hwm_per_share_q64 < peak);

    let m = env.shares_of(env.manager.key.pubkey()).await;
    env.withdraw(0, m).await.unwrap();
    env.patch_vault(|v| v.status = VaultStatus::WindingDown).await;
    let before = env.vault_state().await;
    assert_eq!(custom_err(env.deposit(0, 300 * USDC).await.unwrap_err()), code(VaultError::WindingDown));
    let after = env.vault_state().await;
    assert_eq!((after.status, after.hwm_per_share_q64), (VaultStatus::WindingDown, before.hwm_per_share_q64));
}

/// VG-2: a withdrawal pays an account of the wallet that signs it.
#[cfg(feature = "vault-tests")]
#[tokio::test]
async fn a_withdrawal_pays_only_the_wallets_own_account() {
    let mut env = Env::new().await;
    env.create(100 * USDC).await;
    env.deposit(1, 500 * USDC).await.unwrap();
    let alice = env.alice.key.insecure_clone();
    let shares = env.shares_of(alice.pubkey()).await;
    let (mine, bobs) = (env.alice.usdc, env.bob.usdc);
    let mut ix = env.withdraw_ix(&env.alice, shares);
    for meta in ix.accounts.iter_mut().filter(|a| a.pubkey == mine) {
        meta.pubkey = bobs;
    }
    let not_the_owner = anchor_lang::error::ErrorCode::ConstraintTokenOwner as u32;
    assert_eq!(custom_err(env.send(&[ix], &[&alice]).await.unwrap_err()), not_the_owner);
    assert_eq!(env.shares_of(alice.pubkey()).await, shares);
    // Any account of hers will do.
    let second = Pubkey::new_unique();
    env.ctx.set_account(&second, &packed_token(mint_key(), alice.pubkey(), 0).into());
    let mut ix = env.withdraw_ix(&env.alice, shares);
    for meta in ix.accounts.iter_mut().filter(|a| a.pubkey == mine) {
        meta.pubkey = second;
    }
    env.send(&[ix], &[&alice]).await.unwrap();
    assert!(env.usdc_balance(second).await >= 500 * USDC - 1);
}

/// VG-3: neither a new mandate nor a tightened one can hold a position for a whole trading period or longer.
#[cfg(feature = "vault-tests")]
#[tokio::test]
async fn the_minimum_holding_time_stays_below_the_trading_period() {
    let mut env = Env::new().await;
    let m = env.manager.key.insecure_clone();
    let mut open_ended = mandate();
    open_ended.max_hold_secs = 0;
    let mut long = open_ended;
    long.min_hold_secs = long.epoch_secs;
    let ix = env.create_ix(long, FEES, 100 * USDC);
    assert_eq!(custom_err(env.send(&[ix], &[&m]).await.unwrap_err()), code(VaultError::BadMandate));

    let ix = env.create_ix(open_ended, FEES, 100 * USDC);
    env.send(&[ix], &[&m]).await.unwrap();
    for secs in [open_ended.epoch_secs, i64::MAX] {
        long.min_hold_secs = secs;
        let ix = env.manager_ix(m.pubkey(), rv::instruction::TightenMandate { next: long }.data());
        assert_eq!(custom_err(env.send(&[ix], &[&m]).await.unwrap_err()), code(VaultError::BadMandate));
    }
    long.min_hold_secs = open_ended.epoch_secs - 1;
    let ix = env.manager_ix(m.pubkey(), rv::instruction::TightenMandate { next: long }.data());
    env.send(&[ix], &[&m]).await.unwrap();
    assert_eq!(env.vault_state().await.mandate, long);
}

/// VG-4: the day's starting mark is a share price, so money moving in or out does not count as a gain or a loss.
#[cfg(feature = "vault-tests")]
#[tokio::test]
async fn deposits_and_withdrawals_do_not_move_the_days_starting_mark() {
    let mut env = Env::new().await;
    env.create(1_000 * USDC).await;
    let start = env.vault_state().await.day_start_price_q64;
    assert_eq!(start, rv::price_per_share_q64(1_000 * USDC * 1_000, 1_000 * USDC));
    // How far the price now is from the day's start, in parts per billion.
    async fn drift(env: &mut Env) -> u128 {
        let v = env.vault_state().await;
        let assets = env.usdc_balance(env.vault_usdc()).await;
        rv::price_per_share_q64(v.total_shares, assets).abs_diff(v.day_start_price_q64) * 1_000_000_000 / v.day_start_price_q64
    }
    env.deposit(1, 9_000 * USDC).await.unwrap();
    assert_eq!(env.vault_state().await.day_start_price_q64, start);
    assert_eq!(drift(&mut env).await, 0, "ten times the money, no gain");
    let a = env.shares_of(env.alice.key.pubkey()).await;
    env.withdraw(1, a / 2).await.unwrap();
    assert_eq!(drift(&mut env).await, 0, "nearly half the money gone, no loss");
    // A real loss shows in full: 5% of the assets is 5% of the price.
    let assets = env.usdc_balance(env.vault_usdc()).await;
    env.patch_usdc_out(assets / 20).await;
    assert!(drift(&mut env).await.abs_diff(50_000_000) <= 1);

    // An emptied vault starts its day again with its peak.
    let a = env.shares_of(env.alice.key.pubkey()).await;
    env.withdraw(1, a).await.unwrap();
    let m = env.shares_of(env.manager.key.pubkey()).await;
    env.withdraw(0, m).await.unwrap();
    env.deposit(0, 300 * USDC).await.unwrap();
    let v = env.vault_state().await;
    assert_eq!(v.day_start_price_q64, v.hwm_per_share_q64);
}
