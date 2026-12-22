//! End-to-end flow on a local bank (solana-program-test), with both Ringside
//! programs running natively and the real SPL Token / ATA programs as BPF:
//! launch -> buy on the curve -> LP deposit -> perp market -> open long after
//! the fill delay -> caps enforced -> close -> payout.

use anchor_lang::{AccountDeserialize, AccountSerialize, InstructionData, ToAccountMetas};
use anchor_spl::associated_token::get_associated_token_address;
use solana_program_test::{processor, BanksClientError, ProgramTest, ProgramTestContext};
use solana_sdk::{
    account::Account,
    account_info::AccountInfo,
    entrypoint::ProgramResult,
    instruction::{Instruction, InstructionError},
    program_pack::Pack,
    pubkey::Pubkey,
    signature::{Keypair, Signer},
    system_instruction, system_program,
    transaction::{Transaction, TransactionError},
};

use ringside_launch as launch;
use ringside_perps as perps;

const SOL: u64 = 1_000_000_000;
const USDC: u64 = 1_000_000;

fn launch_entry(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    // Anchor's entry wants one lifetime for the slice and its items.
    let accounts: &[AccountInfo] = unsafe { std::mem::transmute(accounts) };
    launch::entry(program_id, accounts, data)
}

fn perps_entry(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let accounts: &[AccountInfo] = unsafe { std::mem::transmute(accounts) };
    perps::entry(program_id, accounts, data)
}

/// Creates the ProgramData account the upgradeable loader keeps for a deployed
/// program (at the PDA of the program id, owned by the loader), naming
/// `authority` as upgrade authority. The programs run natively in program-test,
/// which creates none of its own; their `initialize_*` instructions read it
/// exactly as on chain (same code, same account layout).
fn program_data_account(authority: Option<Pubkey>) -> Account {
    use solana_sdk::bpf_loader_upgradeable::{self, UpgradeableLoaderState};
    let mut data = bincode::serialize(&UpgradeableLoaderState::ProgramData { slot: 0, upgrade_authority_address: authority }).unwrap();
    data.extend_from_slice(&[0u8; 32]); // stand-in for the ELF bytes
    Account { lamports: 1_000_000_000, data, owner: bpf_loader_upgradeable::id(), executable: false, rent_epoch: 0 }
}

/// Changes a running bank's upgrade authority for `program_id` (None = frozen).
fn set_upgrade_authority(ctx: &mut ProgramTestContext, program_id: Pubkey, authority: Option<Pubkey>) {
    ctx.set_account(&program_data_of(program_id), &solana_sdk::account::AccountSharedData::from(program_data_account(authority)));
}

/// The ProgramData address of `program_id`.
fn program_data_of(program_id: Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[program_id.as_ref()], &solana_sdk::bpf_loader_upgradeable::id()).0
}

struct Env {
    ctx: ProgramTestContext,
    authority: Keypair,
    fee_recipient: Pubkey,
    insurance: Pubkey,
    migration: Pubkey,
    usdc_mint: Keypair,
    /// Slots the Clock sysvar runs ahead of the bank (`skip_clock_slots`).
    slot_skew: u64,
}

async fn setup() -> Env {
    let mut pt = ProgramTest::default();
    pt.prefer_bpf(false);
    pt.add_program("ringside_launch", launch::ID, processor!(launch_entry));
    pt.add_program("ringside_perps", perps::ID, processor!(perps_entry));
    pt.add_program("mpl_token_metadata", launch::metaplex::PROGRAM, processor!(metaplex_entry));
    let authority = Keypair::new();
    let (fee_recipient, insurance, migration) = (Pubkey::new_unique(), Pubkey::new_unique(), Pubkey::new_unique());
    for k in [authority.pubkey(), fee_recipient, insurance, migration] {
        pt.add_account(k, Account { lamports: 100 * SOL, owner: system_program::ID, ..Account::default() });
    }
    for id in [launch::ID, perps::ID] {
        pt.add_account(program_data_of(id), program_data_account(Some(authority.pubkey())));
    }
    let ctx = pt.start_with_context().await;
    Env { ctx, authority, fee_recipient, insurance, migration, usdc_mint: Keypair::new(), slot_skew: 0 }
}

impl Env {
    async fn send(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> Result<(), BanksClientError> {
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
        self.ctx.banks_client.process_transaction(tx).await
    }

    async fn get<T: AccountDeserialize>(&mut self, key: Pubkey) -> T {
        let acc = self.ctx.banks_client.get_account(key).await.unwrap().expect("account exists");
        T::try_deserialize(&mut acc.data.as_slice()).unwrap()
    }

    async fn token_balance(&mut self, key: Pubkey) -> u64 {
        let acc = self.ctx.banks_client.get_account(key).await.unwrap().unwrap();
        spl_token::state::Account::unpack(&acc.data).unwrap().amount
    }

    async fn warp(&mut self, slots: u64) {
        let now = self.ctx.banks_client.get_root_slot().await.unwrap();
        self.ctx.warp_to_slot(now + slots).unwrap();
        if self.slot_skew > 0 {
            let mut clock: solana_sdk::clock::Clock = self.ctx.banks_client.get_sysvar().await.unwrap();
            clock.slot += self.slot_skew;
            self.ctx.set_sysvar(&clock);
        }
    }

    /// Runs the Clock sysvar's slot `slots` ahead from now on (every later `warp` keeps the skew). Cheaper than `warp` for
    /// long jumps when many accounts have been written: the bank trips over open files.
    async fn skip_clock_slots(&mut self, slots: u64) {
        self.slot_skew += slots;
        self.warp(1).await;
    }

    async fn advance_clock(&mut self, seconds: i64) {
        let mut clock: solana_sdk::clock::Clock = self.ctx.banks_client.get_sysvar().await.unwrap();
        clock.unix_timestamp += seconds;
        self.ctx.set_sysvar(&clock);
    }

    /// Sets the bank clock to `ts` (unix seconds) and moves one slot, so the next
    /// transaction gets a fresh blockhash and sees the new time.
    async fn set_time(&mut self, ts: i64) {
        self.warp(1).await;
        let clock: solana_sdk::clock::Clock = self.ctx.banks_client.get_sysvar().await.unwrap();
        self.advance_clock(ts - clock.unix_timestamp).await;
    }

    async fn lamports(&mut self, key: Pubkey) -> u64 {
        self.ctx.banks_client.get_balance(key).await.unwrap()
    }

    /// Rewrites `key` as an account `by` bytes shorter (how it looked before a field was
    /// appended), with lamports reduced by the rent difference so it is still rent-exact.
    async fn shrink_account(&mut self, key: Pubkey, by: usize) {
        let mut acc = self.ctx.banks_client.get_account(key).await.unwrap().unwrap();
        let rent = self.ctx.banks_client.get_rent().await.unwrap();
        let old_len = acc.data.len();
        acc.data.truncate(old_len - by);
        acc.lamports -= rent.minimum_balance(old_len) - rent.minimum_balance(old_len - by);
        self.ctx.set_account(&key, &solana_sdk::account::AccountSharedData::from(acc));
    }

    async fn fund(&mut self, to: Pubkey, lamports: u64) {
        let payer = self.ctx.payer.pubkey();
        self.send(&[system_instruction::transfer(&payer, &to, lamports)], &[]).await.unwrap();
    }

    async fn usdc_account(&mut self, owner: &Pubkey, amount: u64) -> Pubkey {
        let ata = get_associated_token_address(owner, &self.usdc_mint.pubkey());
        let payer = self.ctx.payer.pubkey();
        let mint = self.usdc_mint.pubkey();
        let auth = self.authority.insecure_clone();
        let mut ixs = vec![spl_associated_token_account::instruction::create_associated_token_account(
            &payer, owner, &mint, &spl_token::ID,
        )];
        if amount > 0 {
            ixs.push(spl_token::instruction::mint_to(&spl_token::ID, &mint, &ata, &auth.pubkey(), &[], amount).unwrap());
        }
        if amount > 0 {
            self.send(&ixs, &[&auth]).await.unwrap();
        } else {
            self.send(&ixs, &[]).await.unwrap();
        }
        ata
    }
}

fn custom_error(e: BanksClientError) -> u32 {
    match e.unwrap() {
        TransactionError::InstructionError(_, InstructionError::Custom(c)) => c,
        other => panic!("unexpected error {other:?}"),
    }
}

/// Stand-in for Metaplex Token Metadata in native tests: checks what Ringside
/// controls (CreateMetadataAccountV3 tag, metadata PDA, signers) and creates
/// the metadata account. The real program accepted the same bytes in a devnet
/// simulation (see README).
fn mock_metaplex(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    use solana_sdk::program::invoke_signed;
    use solana_sdk::program_error::ProgramError;
    if data.first() != Some(&33) || accounts.len() < 6 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let (metadata, mint, mint_auth, payer, update_auth, system) = (&accounts[0], &accounts[1], &accounts[2], &accounts[3], &accounts[4], &accounts[5]);
    let (pda, bump) = Pubkey::find_program_address(&[b"metadata", program_id.as_ref(), mint.key.as_ref()], program_id);
    if *metadata.key != pda || !mint_auth.is_signer || !payer.is_signer || !update_auth.is_signer || !metadata.data_is_empty() {
        return Err(ProgramError::InvalidArgument);
    }
    let space = data.len();
    invoke_signed(
        &solana_sdk::system_instruction::create_account(payer.key, metadata.key, 10_000_000, space as u64, program_id),
        &[payer.clone(), metadata.clone(), system.clone()],
        &[&[b"metadata", program_id.as_ref(), mint.key.as_ref(), &[bump]]],
    )?;
    metadata.try_borrow_mut_data()?.copy_from_slice(data);
    Ok(())
}
fn metaplex_entry(p: &Pubkey, a: &[AccountInfo], d: &[u8]) -> ProgramResult {
    let a: &[AccountInfo] = unsafe { std::mem::transmute(a) };
    mock_metaplex(p, a, d)
}

#[tokio::test]
async fn launch_trade_and_perps_end_to_end() {
    let mut env = setup().await;
    let authority = env.authority.insecure_clone();
    let creator = Keypair::new();
    let trader = Keypair::new();
    let keeper = Keypair::new();
    let lp = Keypair::new();
    // The relayer pays the trader's order rent; the trader's account holds no SOL beyond fees.
    let sponsor = Keypair::new();
    for k in [creator.pubkey(), trader.pubkey(), keeper.pubkey(), lp.pubkey(), sponsor.pubkey()] {
        env.fund(k, 50 * SOL).await;
    }

    // --- USDC test mint -----------------------------------------------------
    let usdc = env.usdc_mint.insecure_clone();
    let rent = env.ctx.banks_client.get_rent().await.unwrap();
    let payer = env.ctx.payer.pubkey();
    env.send(
        &[
            system_instruction::create_account(&payer, &usdc.pubkey(), rent.minimum_balance(82), 82, &spl_token::ID),
            spl_token::instruction::initialize_mint(&spl_token::ID, &usdc.pubkey(), &authority.pubkey(), None, 6).unwrap(),
        ],
        &[&usdc],
    )
    .await
    .unwrap();

    // --- Launch program ------------------------------------------------------
    let (global, _) = Pubkey::find_program_address(&[launch::SEED_GLOBAL], &launch::ID);
    env.send(
        &[Instruction {
            program_id: launch::ID,
            accounts: launch::accounts::InitializeGlobal { authority: authority.pubkey(), global, program_data: program_data_of(launch::ID), system_program: system_program::ID }
                .to_account_metas(None),
            data: launch::instruction::InitializeGlobal {
                params: launch::GlobalParams {
                    fee_recipient: env.fee_recipient,
                    insurance_recipient: env.insurance,
                    migration_authority: env.migration,
                    launch_fee_lamports: SOL / 50,
                    graduation_fee_lamports: 3 * SOL / 2,
                    protocol_fee_bps: 50,
                    creator_fee_bps: 30,
                    insurance_fee_bps: 20,
                },
            }
            .data(),
        }],
        &[&authority],
    )
    .await
    .unwrap();

    let mint = Keypair::new();
    let (curve, _) = Pubkey::find_program_address(&[launch::SEED_CURVE, mint.pubkey().as_ref()], &launch::ID);
    let (dev_lock, _) = Pubkey::find_program_address(&[launch::SEED_DEV_LOCK, mint.pubkey().as_ref()], &launch::ID);
    let curve_vault = get_associated_token_address(&curve, &mint.pubkey());
    let fee_before = env.ctx.banks_client.get_balance(env.fee_recipient).await.unwrap();
    env.send(
        &[Instruction {
            program_id: launch::ID,
            accounts: launch::accounts::CreateToken {
                creator: creator.pubkey(),
                global,
                mint: mint.pubkey(),
                curve,
                curve_token_vault: curve_vault,
                dev_lock_vault: dev_lock,
                fee_recipient: env.fee_recipient,
                insurance_recipient: env.insurance,
                metadata: launch::metaplex::metadata_address(&mint.pubkey()), token_metadata_program: launch::metaplex::PROGRAM, token_program: spl_token::ID,
                associated_token_program: spl_associated_token_account::ID,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
            data: launch::instruction::CreateToken {
                args: launch::CreateTokenArgs {
                    name: "Night Moth".into(),
                    symbol: "MOTH".into(),
                    uri: "https://example.com/moth.json".into(),
                    dev_buy_lamports: SOL / 2,
                    window_slots: 0,
                    cap_bps: 0,
                },
            }
            .data(),
        }],
        &[&creator, &mint],
    )
    .await
    .unwrap();
    let meta = env.ctx.banks_client.get_account(launch::metaplex::metadata_address(&mint.pubkey())).await.unwrap().expect("metadata created");
    assert_eq!(meta.owner, launch::metaplex::PROGRAM);
    assert_eq!(meta.data, launch::metaplex::create_v3_data("Night Moth", "MOTH", "https://example.com/moth.json"), "name, symbol, uri; immutable");

    let c: launch::Curve = env.get(curve).await;
    assert!(c.dev_locked_tokens > 0 && c.dev_locked_tokens < launch::MAX_DEV_BUY_TOKENS);
    assert_eq!(env.token_balance(dev_lock).await, c.dev_locked_tokens);
    let mint_acc = env.ctx.banks_client.get_account(mint.pubkey()).await.unwrap().unwrap();
    let mint_state = spl_token::state::Mint::unpack(&mint_acc.data).unwrap();
    assert!(mint_state.mint_authority.is_none(), "mint authority revoked");
    assert_eq!(mint_state.supply, launch::TOTAL_SUPPLY);
    let fee_after = env.ctx.banks_client.get_balance(env.fee_recipient).await.unwrap();
    assert!(fee_after - fee_before >= SOL / 50, "launch fee paid");

    // Trader buys 5 SOL on the curve.
    let trader_tokens = get_associated_token_address(&trader.pubkey(), &mint.pubkey());
    let (fee_recipient, insurance, mint_key) = (env.fee_recipient, env.insurance, mint.pubkey());
    let trade_accounts = move |who: Pubkey, who_ata: Pubkey| launch::accounts::Trade {
        trader: who,
        global,
        mint: mint_key,
        curve,
        curve_token_vault: curve_vault,
        trader_token_account: who_ata,
        fee_recipient,
        insurance_recipient: insurance,
        token_program: spl_token::ID,
        associated_token_program: spl_associated_token_account::ID,
        system_program: system_program::ID,
    };
    env.send(
        &[Instruction {
            program_id: launch::ID,
            accounts: trade_accounts(trader.pubkey(), trader_tokens).to_account_metas(None),
            data: launch::instruction::Buy { sol_in: 5 * SOL, min_tokens_out: 1 }.data(),
        }],
        &[&trader],
    )
    .await
    .unwrap();
    let bought = env.token_balance(trader_tokens).await;
    assert!(bought > 100_000_000 * launch::ONE_TOKEN, "got {bought}");
    let c: launch::Curve = env.get(curve).await;
    let curve_lamports = env.ctx.banks_client.get_balance(curve).await.unwrap();
    assert!(curve_lamports >= c.real_sol + c.creator_fees_owed + c.creator_fees_locked, "curve account holds the SOL it owes");

    // --- Perps vault and market ------------------------------------------------
    let (vault, _) = Pubkey::find_program_address(&[perps::SEED_VAULT], &perps::ID);
    let (vault_usdc, _) = Pubkey::find_program_address(&[perps::SEED_VAULT_USDC], &perps::ID);
    env.send(
        &[
            Instruction {
                program_id: perps::ID,
                accounts: perps::accounts::InitializeVault {
                    authority: authority.pubkey(),
                    vault,
                    usdc_mint: usdc.pubkey(),
                    program_data: program_data_of(perps::ID),
                    vault_usdc,
                    token_program: spl_token::ID,
                    system_program: system_program::ID,
                }
                .to_account_metas(None),
                data: perps::instruction::InitializeVault { price_authority: authority.pubkey() }.data(),
            },
            Instruction {
                program_id: perps::ID,
                accounts: perps::accounts::SetSolPrice { price_authority: authority.pubkey(), vault }.to_account_metas(None),
                data: perps::instruction::SetSolPrice { price_e6: 150 * USDC }.data(),
            },
        ],
        &[&authority],
    )
    .await
    .unwrap();

    let lp_usdc = env.usdc_account(&lp.pubkey(), 10_000 * USDC).await;
    let (lp_acc, _) = Pubkey::find_program_address(&[perps::SEED_LP, lp.pubkey().as_ref()], &perps::ID);
    env.send(
        &[Instruction {
            program_id: perps::ID,
            accounts: perps::accounts::Liquidity {
                owner: lp.pubkey(),
                vault,
                vault_usdc,
                lp: lp_acc,
                owner_usdc: lp_usdc,
                token_program: spl_token::ID,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
            data: perps::instruction::DepositLiquidity { amount: 10_000 * USDC }.data(),
        }],
        &[&lp],
    )
    .await
    .unwrap();
    assert_eq!(env.token_balance(vault_usdc).await, 10_000 * USDC);

    let (market, _) = Pubkey::find_program_address(&[perps::SEED_MARKET, mint.pubkey().as_ref()], &perps::ID);
    let (registry, _) = Pubkey::find_program_address(&[perps::SEED_REGISTRY], &perps::ID);
    env.warp(perps::TWAP_WINDOW_SLOTS).await; // a curve younger than one window anchors at its launch price (N2)
    env.send(
        &[Instruction {
            program_id: perps::ID,
            accounts: perps::accounts::CreateMarket { payer: keeper.pubkey(), curve, market, registry, system_program: system_program::ID }
                .to_account_metas(None),
            data: perps::instruction::CreateMarket {}.data(),
        }],
        &[&keeper],
    )
    .await
    .unwrap();

    // Tier 0 cap: 1% of virtual SOL x $150. ~35.4 vSOL -> ~$53 per side.
    let c: launch::Curve = env.get(curve).await;
    let cap = (c.virtual_sol as u128 * 150 * USDC as u128 / SOL as u128 / 100) as u64;
    assert!(cap > 50 * USDC && cap < 56 * USDC, "cap {cap}");

    // --- Trader opens a long --------------------------------------------------
    let trader_usdc = env.usdc_account(&trader.pubkey(), 100 * USDC).await;
    let keeper_usdc = env.usdc_account(&keeper.pubkey(), 0).await;
    let (position, _) = Pubkey::find_program_address(
        &[perps::SEED_POSITION, trader.pubkey().as_ref(), market.as_ref(), &[perps::SIDE_LONG]],
        &perps::ID,
    );
    let (order, _) = Pubkey::find_program_address(
        &[perps::SEED_ORDER, trader.pubkey().as_ref(), market.as_ref(), &[perps::SIDE_LONG]],
        &perps::ID,
    );
    let request = |kind: u8, collateral: u64, size: u64| Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::RequestOrder {
            owner: trader.pubkey(),
            payer: sponsor.pubkey(),
            vault,
            vault_usdc,
            market,
            position,
            order,
            owner_usdc: trader_usdc,
            token_program: spl_token::ID,
            system_program: system_program::ID,
        }
        .to_account_metas(None),
        data: perps::instruction::RequestOrder {
            args: perps::OrderArgs { side: perps::SIDE_LONG, kind, collateral, size_usd: size, acceptable_price_q64: if kind == perps::ORDER_INCREASE { u128::MAX } else { 1 } },
        }
        .data(),
    };
    let execute = Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::ExecuteOrder {
            keeper: keeper.pubkey(),
            vault,
            vault_usdc,
            market,
            curve,
            rent_payer: sponsor.pubkey(),
            order,
            position,
            owner_usdc: trader_usdc,
            keeper_usdc,
            token_program: spl_token::ID,
        }
        .to_account_metas(None),
        data: perps::instruction::ExecuteOrder {}.data(),
    };

    // Too big for one account (20% of ~$53 = ~$10.6): rejected at fill.
    env.send(&[request(perps::ORDER_INCREASE, 11 * USDC, 20 * USDC)], &[&trader, &sponsor]).await.unwrap();
    env.warp(5).await;
    let err = env.send(&[execute.clone()], &[&keeper]).await.unwrap_err();
    assert_eq!(custom_error(err), perps::PerpsError::AccountCap as u32 + 6000);
    // Owner cancels after expiry and gets the collateral back.
    env.warp(perps::ORDER_EXPIRY_SLOTS + 1).await;
    env.send(
        &[Instruction {
            program_id: perps::ID,
            accounts: perps::accounts::CancelOrder {
                owner: trader.pubkey(),
                vault,
                vault_usdc,
                rent_payer: sponsor.pubkey(),
                order,
                owner_usdc: trader_usdc,
                token_program: spl_token::ID,
            }
            .to_account_metas(None),
            data: perps::instruction::CancelOrder {}.data(),
        }],
        &[&trader],
    )
    .await
    .unwrap();
    assert_eq!(env.token_balance(trader_usdc).await, 100 * USDC);

    // A $10 long at ~2x (collateral covers the fee too): fills only after the delay.
    let sponsor_before = env.ctx.banks_client.get_balance(sponsor.pubkey()).await.unwrap();
    env.send(&[request(perps::ORDER_INCREASE, 5_100_000, 10 * USDC)], &[&trader, &sponsor]).await.unwrap();
    let err = env.send(&[execute.clone()], &[&keeper]).await.unwrap_err();
    assert_eq!(custom_error(err), perps::PerpsError::TooEarly as u32 + 6000);
    env.warp(3).await;
    env.send(&[execute.clone()], &[&keeper]).await.unwrap();
    // The order's rent came back to the sponsor; only the position's rent stays spent.
    let sponsor_after = env.ctx.banks_client.get_balance(sponsor.pubkey()).await.unwrap();
    assert_eq!(sponsor_after, sponsor_before, "position rent was paid on the first request, order rent refunded");

    let p: perps::Position = env.get(position).await;
    assert_eq!(p.size_usd, 10 * USDC);
    assert_eq!(p.collateral, 5_100_000 - 30_000); // minus 0.30% fee
    let m: perps::Market = env.get(market).await;
    assert_eq!(m.oi_long, 10 * USDC);
    assert_eq!(env.token_balance(keeper_usdc).await, 3_000); // half of the 20% protocol share

    // Healthy positions can't be liquidated.
    let liq = Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::Liquidate {
            keeper: keeper.pubkey(),
            vault,
            vault_usdc,
            market,
            curve,
            position,
            owner_usdc: trader_usdc,
            keeper_usdc,
            token_program: spl_token::ID,
        }
        .to_account_metas(None),
        data: perps::instruction::Liquidate {}.data(),
    };
    let err = env.send(&[liq.clone()], &[&keeper]).await.unwrap_err();
    assert_eq!(custom_error(err), perps::PerpsError::Healthy as u32 + 6000);

    // --- Close ------------------------------------------------------------------
    env.warp(10).await;
    env.send(&[request(perps::ORDER_CLOSE, 0, 0)], &[&trader, &sponsor]).await.unwrap();
    env.warp(3).await;
    let before = env.token_balance(trader_usdc).await;
    env.send(&[execute.clone()], &[&keeper]).await.unwrap();
    let after = env.token_balance(trader_usdc).await;
    let payout = after - before;
    // Price barely moved: payout is collateral minus the close fee, give or take PnL.
    assert!(payout > 4_950_000 && payout < 5_200_000, "payout {payout}");
    let p: perps::Position = env.get(position).await;
    assert_eq!(p.size_usd, 0);
    let m: perps::Market = env.get(market).await;
    assert_eq!(m.oi_long, 0);
    let v: perps::Vault = env.get(vault).await;
    assert_eq!(v.trader_collateral, 0, "no collateral left stranded");
    // Vault balance = LP deposit + fees kept; nothing lost to rounding.
    let bal = env.token_balance(vault_usdc).await;
    let keeper_got = env.token_balance(keeper_usdc).await;
    assert_eq!(bal + payout + keeper_got, 10_000 * USDC + 5_100_000, "USDC is conserved");

    // --- Skew cap, then a crash and a liquidation -----------------------------
    // A whale buys 20 SOL, which also raises the cap (it scales with virtual SOL).
    let whale = Keypair::new();
    env.fund(whale.pubkey(), 50 * SOL).await;
    let whale_tokens = get_associated_token_address(&whale.pubkey(), &mint.pubkey());
    env.send(
        &[Instruction {
            program_id: launch::ID,
            accounts: trade_accounts(whale.pubkey(), whale_tokens).to_account_metas(None),
            data: launch::instruction::Buy { sol_in: 20 * SOL, min_tokens_out: 1 }.data(),
        }],
        &[&whale],
    )
    .await
    .unwrap();
    let crank = Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::CrankFunding { vault, market, curve }.to_account_metas(None),
        data: perps::instruction::CrankFunding {}.data(),
    };
    // Let the band catch up with the new price: a 2.5x move at 15% per
    // window takes ~7 windows (~35 minutes), and new positions wait until then.
    for _ in 0..8 {
        env.warp(perps::TWAP_WINDOW_SLOTS + 10).await;
        env.send(&[crank.clone()], &[]).await.unwrap();
    }
    env.send(&[Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::SetSolPrice { price_authority: authority.pubkey(), vault }.to_account_metas(None),
        data: perps::instruction::SetSolPrice { price_e6: 150 * USDC }.data(),
    }], &[&authority]).await.unwrap();

    // Trader goes long $10 again.
    env.send(&[request(perps::ORDER_INCREASE, 5_100_000, 10 * USDC)], &[&trader, &sponsor]).await.unwrap();
    env.warp(3).await;
    env.send(&[execute.clone()], &[&keeper]).await.unwrap();

    // A second account adds $12 long: the vault would be net long $22,
    // above 25% of the ~$82 cap, so the skew cap stops it.
    let t2 = Keypair::new();
    env.fund(t2.pubkey(), 5 * SOL).await;
    let t2_usdc = env.usdc_account(&t2.pubkey(), 100 * USDC).await;
    let (pos2, _) = Pubkey::find_program_address(&[perps::SEED_POSITION, t2.pubkey().as_ref(), market.as_ref(), &[perps::SIDE_LONG]], &perps::ID);
    let (ord2, _) = Pubkey::find_program_address(&[perps::SEED_ORDER, t2.pubkey().as_ref(), market.as_ref(), &[perps::SIDE_LONG]], &perps::ID);
    env.send(&[Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::RequestOrder { owner: t2.pubkey(), payer: t2.pubkey(), vault, vault_usdc, market, position: pos2, order: ord2, owner_usdc: t2_usdc, token_program: spl_token::ID, system_program: system_program::ID }.to_account_metas(None),
        data: perps::instruction::RequestOrder { args: perps::OrderArgs { side: perps::SIDE_LONG, kind: perps::ORDER_INCREASE, collateral: 7 * USDC, size_usd: 12 * USDC, acceptable_price_q64: u128::MAX } }.data(),
    }], &[&t2]).await.unwrap();
    env.warp(3).await;
    let err = env.send(&[Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::ExecuteOrder { keeper: keeper.pubkey(), vault, vault_usdc, market, curve, rent_payer: t2.pubkey(), order: ord2, position: pos2, owner_usdc: t2_usdc, keeper_usdc, token_program: spl_token::ID }.to_account_metas(None),
        data: perps::instruction::ExecuteOrder {}.data(),
    }], &[&keeper]).await.unwrap_err();
    assert_eq!(custom_error(err), perps::PerpsError::SkewCap as u32 + 6000);

    // The whale dumps everything. Spot crashes at once; the mark can only
    // follow 15% per window, so liquidation waits for the band to move.
    let whale_bal = env.token_balance(whale_tokens).await;
    env.send(&[Instruction {
        program_id: launch::ID,
        accounts: trade_accounts(whale.pubkey(), whale_tokens).to_account_metas(None),
        data: launch::instruction::Sell { tokens_in: whale_bal, min_sol_out: 1 }.data(),
    }], &[&whale]).await.unwrap();
    env.warp(3).await;
    let err = env.send(&[liq.clone()], &[&keeper]).await.unwrap_err();
    assert_eq!(custom_error(err), perps::PerpsError::Healthy as u32 + 6000, "no instant liquidation on a spot wick");

    let mut liquidated = false;
    for _ in 0..10 {
        env.warp(perps::TWAP_WINDOW_SLOTS + 10).await;
        env.send(&[crank.clone()], &[]).await.unwrap();
        if env.send(&[liq.clone()], &[&keeper]).await.is_ok() {
            liquidated = true;
            break;
        }
    }
    assert!(liquidated, "position liquidated once the mark caught up");
    let p: perps::Position = env.get(position).await;
    assert_eq!(p.size_usd, 0);
    let m: perps::Market = env.get(market).await;
    assert_eq!(m.oi_long, 0);
    assert!(m.insurance > 0, "leftover equity went to the market's insurance");
    let v: perps::Vault = env.get(vault).await;
    assert_eq!(v.trader_collateral, 7 * USDC, "only t2's escrowed order collateral remains");

    // --- LP withdrawal: request, 24 h wait, then paid at the vault's value then ---
    let (request, _) = Pubkey::find_program_address(&[perps::SEED_WITHDRAWAL, lp.pubkey().as_ref()], &perps::ID);
    let lp_state: perps::LpAccount = env.get(lp_acc).await;
    let half = lp_state.shares / 2;
    let req_ix = Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::RequestWithdrawal { owner: lp.pubkey(), vault, vault_usdc, lp: lp_acc, request, system_program: system_program::ID }.to_account_metas(None),
        data: perps::instruction::RequestWithdrawal { shares: half }.data(),
    };
    env.send(&[req_ix], &[&lp]).await.unwrap();
    let v_before: perps::Vault = env.get(vault).await;
    let lp_after_req: perps::LpAccount = env.get(lp_acc).await;
    assert_eq!(lp_after_req.shares, lp_state.shares - half, "requested shares leave the LP account");
    assert_eq!(v_before.total_shares, lp_state.shares, "but stay in the vault's share count, sharing PnL");
    let withdraw = Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::CompleteWithdrawal {
            owner: lp.pubkey(), vault, vault_usdc, request, owner_usdc: lp_usdc, token_program: spl_token::ID,
        }.to_account_metas(None),
        data: perps::instruction::WithdrawLiquidity {}.data(),
    };
    let err = env.send(&[withdraw.clone()], &[&lp]).await.unwrap_err();
    assert_eq!(custom_error(err), perps::PerpsError::WithdrawalLocked as u32 + 6000, "no instant withdrawal");
    env.advance_clock(perps::WITHDRAW_DELAY_SECONDS + 1).await;
    env.warp(2).await;
    let vault_bal = env.token_balance(vault_usdc).await;
    let expected = perps::assets_for_shares(half, perps::lp_assets(&v_before, vault_bal), v_before.total_shares).unwrap();
    let usdc_before = env.token_balance(lp_usdc).await;
    env.send(&[withdraw], &[&lp]).await.unwrap();
    assert_eq!(env.token_balance(lp_usdc).await - usdc_before, expected, "paid at the vault's value at completion");
    assert!(env.ctx.banks_client.get_account(request).await.unwrap().is_none(), "request closed, rent back");
    let v_after: perps::Vault = env.get(vault).await;
    assert_eq!(v_after.total_shares, lp_state.shares - half);

    // --- Tier 0 registry: the market holds a slot until it graduates or is retired ---
    let reg: perps::Registry = env.get(registry).await;
    assert_eq!((reg.live_tier0, reg.max_live_tier0), (1, perps::DEFAULT_MAX_LIVE_TIER0));
    let (retired, _) = Pubkey::find_program_address(&[perps::SEED_RETIRED, market.as_ref()], &perps::ID);
    let retire = Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::RetireMarket { payer: keeper.pubkey(), market, curve, registry, retired, system_program: system_program::ID }.to_account_metas(None),
        data: perps::instruction::RetireMarket {}.data(),
    };
    let err = env.send(&[retire.clone()], &[&keeper]).await.unwrap_err();
    assert_eq!(custom_error(err), perps::PerpsError::NotRetirable as u32 + 6000, "the curve traded recently");
    env.warp(perps::RETIRE_IDLE_SLOTS).await;
    env.send(&[retire.clone()], &[&keeper]).await.unwrap();
    let reg: perps::Registry = env.get(registry).await;
    assert_eq!(reg.live_tier0, 0, "slot freed");
    let m: perps::Market = env.get(market).await;
    assert!(m.reduce_only, "retired market is reduce-only");
    env.warp(1).await;
    assert!(env.send(&[retire], &[&keeper]).await.is_err(), "retires once");

    // The admin can lower the limit; a full registry refuses new markets.
    env.send(&[Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::SetMarketLimit { authority: authority.pubkey(), vault, registry }.to_account_metas(None),
        data: perps::instruction::SetMarketLimit { max_live_tier0: 1 }.data(),
    }], &[&authority]).await.unwrap();
    let reg: perps::Registry = env.get(registry).await;
    assert_eq!(reg.max_live_tier0, 1);

    // --- Protocol fees: the treasury can claim some as cash (admin only), and
    // anyone can compound the rest into treasury-owned vault liquidity ---
    let v0: perps::Vault = env.get(vault).await;
    assert!(v0.protocol_fees > 1, "trades earned protocol fees");
    let treasury_usdc = env.usdc_account(&authority.pubkey(), 0).await;
    let cash = v0.protocol_fees / 2;
    let claim = |who: &Keypair, to: Pubkey, amount: u64| Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::ClaimProtocolFees { authority: who.pubkey(), vault, vault_usdc, treasury_usdc: to, token_program: spl_token::ID }.to_account_metas(None),
        data: perps::instruction::ClaimProtocolFees { amount }.data(),
    };
    let stranger = Keypair::new();
    env.fund(stranger.pubkey(), SOL).await;
    let stranger_usdc = env.usdc_account(&stranger.pubkey(), 0).await;
    assert!(env.send(&[claim(&stranger, stranger_usdc, cash)], &[&stranger]).await.is_err(), "only the admin claims fees as cash");
    env.send(&[claim(&authority, treasury_usdc, cash)], &[&authority]).await.unwrap();
    assert_eq!(env.token_balance(treasury_usdc).await, cash);

    // The treasury is its own key (on mainnet the multisig's vault), set by the admin.
    let treasury = Keypair::new();
    let (treasury_config, _) = Pubkey::find_program_address(&[perps::SEED_TREASURY], &perps::ID);
    let set_treasury = |who: &Keypair| Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::SetTreasury { authority: who.pubkey(), vault, treasury_config, system_program: system_program::ID }.to_account_metas(None),
        data: perps::instruction::SetTreasury { treasury: treasury.pubkey() }.data(),
    };
    assert!(env.send(&[set_treasury(&stranger)], &[&stranger]).await.is_err(), "only the admin names the treasury");
    env.send(&[set_treasury(&authority)], &[&authority]).await.unwrap();
    let (treasury_lp, _) = Pubkey::find_program_address(&[perps::SEED_LP, treasury.pubkey().as_ref()], &perps::ID);

    let v1: perps::Vault = env.get(vault).await;
    let bal1 = env.token_balance(vault_usdc).await;
    let price1 = perps::lp_assets(&v1, bal1) as f64 / v1.total_shares as f64;
    let compound = |lp: Pubkey| Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::CompoundProtocolFees { payer: stranger.pubkey(), vault, vault_usdc, treasury_config, treasury_lp: lp, system_program: system_program::ID }.to_account_metas(None),
        data: perps::instruction::CompoundProtocolFees {}.data(),
    };
    env.send(&[compound(treasury_lp)], &[&stranger]).await.unwrap();
    let v2: perps::Vault = env.get(vault).await;
    let tlp: perps::LpAccount = env.get(treasury_lp).await;
    assert_eq!(v2.protocol_fees, 0, "all remaining fees compounded");
    assert_eq!(tlp.owner, treasury.pubkey(), "shares belong to the treasury, whoever called");
    assert_eq!(v2.total_shares, v1.total_shares + tlp.shares);
    let price2 = perps::lp_assets(&v2, bal1) as f64 / v2.total_shares as f64;
    assert!((price2 / price1 - 1.0).abs() < 1e-6, "existing LPs neither gain nor lose: {price1} vs {price2}");
    // A payer can't redirect the shares to its own LP account.
    env.warp(1).await;
    let (own_lp, _) = Pubkey::find_program_address(&[perps::SEED_LP, stranger.pubkey().as_ref()], &perps::ID);
    assert!(env.send(&[compound(own_lp)], &[&stranger]).await.is_err());

    // A hot key deposits USDC for the treasury: the shares go to the treasury, not the depositor.
    let sweeper = Keypair::new();
    env.fund(sweeper.pubkey(), SOL).await;
    let sweeper_usdc = env.usdc_account(&sweeper.pubkey(), 3 * USDC).await;
    let deposit = |lp: Pubkey, amount: u64| Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::DepositToTreasury { depositor: sweeper.pubkey(), vault, vault_usdc, treasury_config, treasury_lp: lp, depositor_usdc: sweeper_usdc, token_program: spl_token::ID, system_program: system_program::ID }.to_account_metas(None),
        data: perps::instruction::DepositToTreasury { amount }.data(),
    };
    let (sweeper_lp, _) = Pubkey::find_program_address(&[perps::SEED_LP, sweeper.pubkey().as_ref()], &perps::ID);
    assert!(env.send(&[deposit(sweeper_lp, USDC)], &[&sweeper]).await.is_err(), "can't deposit into its own LP this way");
    let before: perps::LpAccount = env.get(treasury_lp).await;
    env.send(&[deposit(treasury_lp, 3 * USDC)], &[&sweeper]).await.unwrap();
    let after: perps::LpAccount = env.get(treasury_lp).await;
    assert!(after.shares > before.shares, "treasury got the shares");
    assert_eq!(env.token_balance(sweeper_usdc).await, 0);
    let v3: perps::Vault = env.get(vault).await;
    let price3 = perps::lp_assets(&v3, env.token_balance(vault_usdc).await) as f64 / v3.total_shares as f64;
    assert!((price3 / price2 - 1.0).abs() < 1e-6, "deposit at the share price: {price2} vs {price3}");

    // --- Admin market limits (e.g. keep perps off the protocol's own token) ---
    let limits = |cap: u64, ro: bool| Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::AdminMarket { authority: authority.pubkey(), vault, market, curve }.to_account_metas(None),
        data: perps::instruction::SetMarketLimits { oi_cap_override: cap, reduce_only: ro }.data(),
    };
    env.send(&[limits(5 * USDC, false)], &[&authority]).await.unwrap();
    let m: perps::Market = env.get(market).await;
    assert_eq!((m.oi_cap_override, m.reduce_only), (5 * USDC, false));
    env.warp(1).await;
    env.send(&[limits(0, true)], &[&authority]).await.unwrap();
    let m: perps::Market = env.get(market).await;
    assert!(m.reduce_only);

    // --- Admin handover to a multisig: propose, then the successor accepts ---
    let multisig = Keypair::new();
    env.fund(multisig.pubkey(), SOL).await;
    let (perps_pending, _) = Pubkey::find_program_address(&[perps::SEED_PENDING_AUTHORITY], &perps::ID);
    let (launch_pending, _) = Pubkey::find_program_address(&[launch::SEED_PENDING_AUTHORITY], &launch::ID);
    let propose_perps = |who: &Keypair| Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::ProposeAuthority { authority: who.pubkey(), vault, pending: perps_pending, system_program: system_program::ID, payer: who.pubkey() }.to_account_metas(None),
        data: perps::instruction::ProposeAuthority { new_authority: multisig.pubkey() }.data(),
    };
    let accept_perps = |who: &Keypair| Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::AcceptAuthority { new_authority: who.pubkey(), vault, pending: perps_pending }.to_account_metas(None),
        data: perps::instruction::AcceptAuthority {}.data(),
    };
    assert!(env.send(&[propose_perps(&stranger)], &[&stranger]).await.is_err(), "only the admin proposes");
    env.send(&[propose_perps(&authority)], &[&authority]).await.unwrap();
    assert!(env.send(&[accept_perps(&stranger)], &[&stranger]).await.is_err(), "only the proposed key accepts");
    env.send(&[accept_perps(&multisig)], &[&multisig]).await.unwrap();
    let v: perps::Vault = env.get(vault).await;
    assert_eq!(v.authority, multisig.pubkey());
    env.warp(1).await;
    assert!(env.send(&[limits(0, false)], &[&authority]).await.is_err(), "the old admin is out");

    let propose_launch = Instruction {
        program_id: launch::ID,
        accounts: launch::accounts::ProposeAuthority { authority: authority.pubkey(), global, pending: launch_pending, system_program: system_program::ID, payer: authority.pubkey() }.to_account_metas(None),
        data: launch::instruction::ProposeAuthority { new_authority: multisig.pubkey() }.data(),
    };
    env.send(&[propose_launch], &[&authority]).await.unwrap();
    env.send(&[Instruction {
        program_id: launch::ID,
        accounts: launch::accounts::AcceptAuthority { new_authority: multisig.pubkey(), global, pending: launch_pending }.to_account_metas(None),
        data: launch::instruction::AcceptAuthority {}.data(),
    }], &[&multisig]).await.unwrap();
    let g: launch::Global = env.get(global).await;
    assert_eq!(g.authority, multisig.pubkey());
    let _ = (env.migration, dev_lock);
}

// --- Creator fee lock ---------------------------------------------------------

struct Launched {
    env: Env,
    creator: Keypair,
    trader: Keypair,
    mint: Pubkey,
    curve: Pubkey,
    buy_ix: Box<dyn Fn(u64) -> Instruction>,
    sell_ix: Box<dyn Fn(u64) -> Instruction>,
    global: Pubkey,
}

/// Initializes the launch program, creates a token with no dev buy and funds a trader.
async fn launch_only() -> Launched {
    launch_with(0, 0, 0).await.unwrap()
}

/// `launch_only` with the opening-window arguments and a dev buy. Err is create_token's custom error.
async fn launch_with(window_slots: u64, cap_bps: u16, dev_buy_lamports: u64) -> Result<Launched, u32> {
    let mut env = setup().await;
    let authority = env.authority.insecure_clone();
    let creator = Keypair::new();
    let trader = Keypair::new();
    env.fund(creator.pubkey(), 5 * SOL).await;
    env.fund(trader.pubkey(), 300 * SOL).await;
    let (global, _) = Pubkey::find_program_address(&[launch::SEED_GLOBAL], &launch::ID);
    env.send(
        &[Instruction {
            program_id: launch::ID,
            accounts: launch::accounts::InitializeGlobal { authority: authority.pubkey(), global, program_data: program_data_of(launch::ID), system_program: system_program::ID }
                .to_account_metas(None),
            data: launch::instruction::InitializeGlobal {
                params: launch::GlobalParams {
                    fee_recipient: env.fee_recipient,
                    insurance_recipient: env.insurance,
                    migration_authority: env.migration,
                    launch_fee_lamports: SOL / 50,
                    graduation_fee_lamports: 3 * SOL / 2,
                    protocol_fee_bps: 50,
                    creator_fee_bps: 30,
                    insurance_fee_bps: 20,
                },
            }
            .data(),
        }],
        &[&authority],
    )
    .await
    .unwrap();
    let mint = Keypair::new();
    let mint_key = mint.pubkey();
    let (curve, _) = Pubkey::find_program_address(&[launch::SEED_CURVE, mint_key.as_ref()], &launch::ID);
    let (dev_lock, _) = Pubkey::find_program_address(&[launch::SEED_DEV_LOCK, mint_key.as_ref()], &launch::ID);
    let curve_vault = get_associated_token_address(&curve, &mint_key);
    let (fee_recipient, insurance) = (env.fee_recipient, env.insurance);
    env.send(
        &[Instruction {
            program_id: launch::ID,
            accounts: launch::accounts::CreateToken {
                creator: creator.pubkey(),
                global,
                mint: mint_key,
                curve,
                curve_token_vault: curve_vault,
                dev_lock_vault: dev_lock,
                fee_recipient,
                insurance_recipient: insurance,
                metadata: launch::metaplex::metadata_address(&mint_key),
                token_metadata_program: launch::metaplex::PROGRAM,
                token_program: spl_token::ID,
                associated_token_program: spl_associated_token_account::ID,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
            data: launch::instruction::CreateToken {
                args: launch::CreateTokenArgs {
                    name: "Lock".into(),
                    symbol: "LOCK".into(),
                    uri: "https://example.com/lock.json".into(),
                    dev_buy_lamports,
                    window_slots,
                    cap_bps,
                },
            }
            .data(),
        }],
        &[&creator, &mint],
    )
    .await
    .map_err(custom_error)?;
    let trader_key = trader.pubkey();
    let trader_tokens = get_associated_token_address(&trader_key, &mint_key);
    let buy_ix = Box::new(move |sol_in: u64| Instruction {
        program_id: launch::ID,
        accounts: launch::accounts::Trade {
            trader: trader_key,
            global,
            mint: mint_key,
            curve,
            curve_token_vault: curve_vault,
            trader_token_account: trader_tokens,
            fee_recipient,
            insurance_recipient: insurance,
            token_program: spl_token::ID,
            associated_token_program: spl_associated_token_account::ID,
            system_program: system_program::ID,
        }
        .to_account_metas(None),
        data: launch::instruction::Buy { sol_in, min_tokens_out: 1 }.data(),
    });
    let sell_ix = Box::new(move |tokens_in: u64| Instruction {
        program_id: launch::ID,
        accounts: launch::accounts::Trade {
            trader: trader_key,
            global,
            mint: mint_key,
            curve,
            curve_token_vault: curve_vault,
            trader_token_account: trader_tokens,
            fee_recipient,
            insurance_recipient: insurance,
            token_program: spl_token::ID,
            associated_token_program: spl_associated_token_account::ID,
            system_program: system_program::ID,
        }
        .to_account_metas(None),
        data: launch::instruction::Sell { tokens_in, min_sol_out: 0 }.data(),
    });
    Ok(Launched { env, creator, trader, mint: mint_key, curve, buy_ix, sell_ix, global })
}

fn claim_ix(creator: Pubkey, curve: Pubkey) -> Instruction {
    Instruction {
        program_id: launch::ID,
        accounts: launch::accounts::ClaimCreatorFees { creator, curve }.to_account_metas(None),
        data: launch::instruction::ClaimCreatorFees {}.data(),
    }
}

fn forfeit_ix(global: Pubkey, curve: Pubkey, fee_recipient: Pubkey) -> Instruction {
    Instruction {
        program_id: launch::ID,
        accounts: launch::accounts::ForfeitCreatorFees { global, curve, fee_recipient }.to_account_metas(None),
        data: launch::instruction::ForfeitCreatorFees {}.data(),
    }
}

fn resize_curve_ix(payer: Pubkey, curve: Pubkey) -> Instruction {
    Instruction {
        program_id: launch::ID,
        accounts: launch::accounts::ResizeCurve { payer, curve, system_program: system_program::ID }.to_account_metas(None),
        data: launch::instruction::ResizeCurve {}.data(),
    }
}

/// Lamports the curve account must hold: rent + real SOL + both creator-fee buckets + opening
/// deposits not spent by the cross (all of them before it; the refunds after it).
async fn curve_lamports_expected(env: &mut Env, c: &launch::Curve) -> u64 {
    let rent = env.ctx.banks_client.get_rent().await.unwrap();
    rent.minimum_balance(8 + <launch::Curve as anchor_lang::Space>::INIT_SPACE)
        + c.real_sol
        + c.creator_fees_owed
        + c.creator_fees_locked
        + (c.batch_gross_lamports - c.batch_spent_lamports)
}

#[tokio::test]
async fn creator_fee_split_is_20_80_floor_and_exact() {
    let mut l = launch_only().await;
    let curve = l.curve;
    let trader = l.trader.insecure_clone();
    // 1_000_000_500 gross: fee = 3_000_001 (floor of 3_000_001.5), early = floor(20%) = 600_000, locked = 2_400_001.
    let ix = (l.buy_ix)(1_000_000_500);
    l.env.send(&[ix], &[&trader]).await.unwrap();
    let c: launch::Curve = l.env.get(curve).await;
    assert_eq!(launch::CREATOR_FEE_EARLY_BPS, 2_000);
    assert_eq!(c.creator_fees_owed, 600_000, "early = floor(fee * 20%)");
    assert_eq!(c.creator_fees_locked, 2_400_001, "the rounding remainder goes to locked");
    assert_eq!(c.creator_fees_owed + c.creator_fees_locked, 3_000_001, "split sums to the fee exactly");
    assert_eq!(l.env.lamports(curve).await, curve_lamports_expected(&mut l.env, &c).await);

    // A second, round buy: 5 SOL -> fee 15_000_000 -> 3_000_000 / 12_000_000.
    let ix = (l.buy_ix)(5 * SOL);
    l.env.send(&[ix], &[&trader]).await.unwrap();
    let c2: launch::Curve = l.env.get(curve).await;
    assert_eq!(c2.creator_fees_owed - c.creator_fees_owed, 3_000_000);
    assert_eq!(c2.creator_fees_locked - c.creator_fees_locked, 12_000_000);
    assert_eq!(l.env.lamports(curve).await, curve_lamports_expected(&mut l.env, &c2).await);

    // A sell books its creator fee with the same split, and the lamports still add up.
    let tokens = l.env.token_balance(get_associated_token_address(&trader.pubkey(), &l.mint)).await / 3;
    let gross = c2.quote_sell_gross(tokens).unwrap();
    let fee = gross * 30 / 10_000;
    l.env.warp(1).await;
    let ix = (l.sell_ix)(tokens);
    l.env.send(&[ix], &[&trader]).await.unwrap();
    let c3: launch::Curve = l.env.get(curve).await;
    let (d_owed, d_locked) = (c3.creator_fees_owed - c2.creator_fees_owed, c3.creator_fees_locked - c2.creator_fees_locked);
    assert_eq!(d_owed, fee * 2_000 / 10_000);
    assert_eq!(d_owed + d_locked, fee);
    assert!(fee % 5 != 0 || d_locked == fee - d_owed);
    assert_eq!(l.env.lamports(curve).await, curve_lamports_expected(&mut l.env, &c3).await);
}

#[tokio::test]
async fn creator_early_share_claimable_right_after_launch_locked_not_paid() {
    let mut l = launch_only().await;
    let (creator, curve) = (l.creator.insecure_clone(), l.curve);
    let trader = l.trader.insecure_clone();
    let ix = (l.buy_ix)(5 * SOL);
    l.env.send(&[ix], &[&trader]).await.unwrap();
    let c: launch::Curve = l.env.get(curve).await;
    assert!(!c.complete);
    let (early, locked) = (c.creator_fees_owed, c.creator_fees_locked);
    assert!(early > 0 && locked > early);

    let before = l.env.lamports(creator.pubkey()).await;
    let curve_before = l.env.lamports(curve).await;
    l.env.send(&[claim_ix(creator.pubkey(), curve)], &[&creator]).await.unwrap();
    assert_eq!(l.env.lamports(creator.pubkey()).await - before, early, "only the early share is paid");
    assert_eq!(curve_before - l.env.lamports(curve).await, early);
    let c1: launch::Curve = l.env.get(curve).await;
    assert_eq!((c1.creator_fees_owed, c1.creator_fees_locked), (0, locked), "locked share untouched");
    assert_eq!(l.env.lamports(curve).await, curve_lamports_expected(&mut l.env, &c1).await);

    // Nothing more to claim until graduation: ZeroAmount.
    l.env.warp(1).await;
    let e = l.env.send(&[claim_ix(creator.pubkey(), curve)], &[&creator]).await.unwrap_err();
    assert_eq!(custom_error(e), launch::LaunchError::ZeroAmount as u32 + 6000);
    // Even 29 days in, the locked share stays locked.
    l.env.set_time(c.created_ts + launch::CREATOR_FEE_FORFEIT_SECONDS - 1).await;
    let e = l.env.send(&[claim_ix(creator.pubkey(), curve)], &[&creator]).await.unwrap_err();
    assert_eq!(custom_error(e), launch::LaunchError::ZeroAmount as u32 + 6000);
    assert_eq!(l.env.get::<launch::Curve>(curve).await.creator_fees_locked, locked);
}

#[tokio::test]
async fn creator_claim_after_graduation_pays_everything() {
    let mut l = launch_only().await;
    let (creator, curve) = (l.creator.insecure_clone(), l.curve);
    let trader = l.trader.insecure_clone();
    let ix = (l.buy_ix)(5 * SOL);
    l.env.send(&[ix], &[&trader]).await.unwrap();
    // Buy more than the curve holds: the last buy is capped and the curve completes.
    let ix = (l.buy_ix)(250 * SOL);
    l.env.send(&[ix], &[&trader]).await.unwrap();
    let c: launch::Curve = l.env.get(curve).await;
    assert!(c.complete, "curve sold out");
    let clock: solana_sdk::clock::Clock = l.env.ctx.banks_client.get_sysvar().await.unwrap();
    assert!(clock.unix_timestamp < c.created_ts + launch::CREATOR_FEE_FORFEIT_SECONDS, "well inside the 30 days");
    let total = c.creator_fees_owed + c.creator_fees_locked;
    assert!(c.creator_fees_owed > 0 && c.creator_fees_locked > 0);
    let before = l.env.lamports(creator.pubkey()).await;
    l.env.send(&[claim_ix(creator.pubkey(), curve)], &[&creator]).await.unwrap();
    assert_eq!(l.env.lamports(creator.pubkey()).await - before, total, "early and locked are both paid");
    let c1: launch::Curve = l.env.get(curve).await;
    assert_eq!((c1.creator_fees_owed, c1.creator_fees_locked), (0, 0));
    assert_eq!(l.env.lamports(curve).await, curve_lamports_expected(&mut l.env, &c1).await, "curve keeps rent + real_sol");
}

#[tokio::test]
async fn forfeit_after_30_days_moves_exactly_the_locked_amount() {
    let mut l = launch_only().await;
    let (creator, curve, global) = (l.creator.insecure_clone(), l.curve, l.global);
    let fee_recipient = l.env.fee_recipient;
    let trader = l.trader.insecure_clone();
    let ix = (l.buy_ix)(5 * SOL);
    l.env.send(&[ix], &[&trader]).await.unwrap();
    let c: launch::Curve = l.env.get(curve).await;
    let (early, locked) = (c.creator_fees_owed, c.creator_fees_locked);
    let not_forfeitable = launch::LaunchError::NotForfeitable as u32 + 6000;
    let forfeit_at = c.created_ts + launch::CREATOR_FEE_FORFEIT_SECONDS;

    // Right after launch, and one second early: refused, nothing moves.
    let e = l.env.send(&[forfeit_ix(global, curve, fee_recipient)], &[]).await.unwrap_err();
    assert_eq!(custom_error(e), not_forfeitable);
    l.env.set_time(forfeit_at - 1).await;
    let e = l.env.send(&[forfeit_ix(global, curve, fee_recipient)], &[]).await.unwrap_err();
    assert_eq!(custom_error(e), not_forfeitable);
    assert_eq!(l.env.get::<launch::Curve>(curve).await.creator_fees_locked, locked);

    // At 30 days, anyone (here: only the bank's fee payer signs) can forfeit.
    l.env.set_time(forfeit_at).await;
    let fr_before = l.env.lamports(fee_recipient).await;
    let curve_before = l.env.lamports(curve).await;
    l.env.send(&[forfeit_ix(global, curve, fee_recipient)], &[]).await.unwrap();
    assert_eq!(l.env.lamports(fee_recipient).await - fr_before, locked, "fee_recipient gets exactly the locked amount");
    assert_eq!(curve_before - l.env.lamports(curve).await, locked);
    let c1: launch::Curve = l.env.get(curve).await;
    assert_eq!((c1.creator_fees_owed, c1.creator_fees_locked), (early, 0), "early share untouched, locked zeroed");
    assert_eq!(l.env.lamports(curve).await, curve_lamports_expected(&mut l.env, &c1).await);

    // Second forfeit: nothing left, ZeroAmount.
    l.env.warp(1).await;
    let e = l.env.send(&[forfeit_ix(global, curve, fee_recipient)], &[]).await.unwrap_err();
    assert_eq!(custom_error(e), launch::LaunchError::ZeroAmount as u32 + 6000);

    // The creator can still claim the early share, and keeps accruing after the forfeit.
    let before = l.env.lamports(creator.pubkey()).await;
    l.env.send(&[claim_ix(creator.pubkey(), curve)], &[&creator]).await.unwrap();
    assert_eq!(l.env.lamports(creator.pubkey()).await - before, early);
}

#[tokio::test]
async fn forfeit_on_graduated_curve_fails() {
    let mut l = launch_only().await;
    let (curve, global) = (l.curve, l.global);
    let fee_recipient = l.env.fee_recipient;
    let trader = l.trader.insecure_clone();
    let ix = (l.buy_ix)(250 * SOL);
    l.env.send(&[ix], &[&trader]).await.unwrap();
    let c: launch::Curve = l.env.get(curve).await;
    assert!(c.complete);
    l.env.set_time(c.created_ts + launch::CREATOR_FEE_FORFEIT_SECONDS + 10).await;
    let fr_before = l.env.lamports(fee_recipient).await;
    let e = l.env.send(&[forfeit_ix(global, curve, fee_recipient)], &[]).await.unwrap_err();
    assert_eq!(custom_error(e), launch::LaunchError::NotForfeitable as u32 + 6000);
    assert_eq!(l.env.lamports(fee_recipient).await, fr_before);
    assert_eq!(l.env.get::<launch::Curve>(curve).await.creator_fees_locked, c.creator_fees_locked);
}

#[tokio::test]
async fn forfeit_rejects_wrong_fee_recipient_and_wrong_curve() {
    let mut l = launch_only().await;
    let (curve, global) = (l.curve, l.global);
    let fee_recipient = l.env.fee_recipient;
    let trader = l.trader.insecure_clone();
    let ix = (l.buy_ix)(5 * SOL);
    l.env.send(&[ix], &[&trader]).await.unwrap();
    let c: launch::Curve = l.env.get(curve).await;
    l.env.set_time(c.created_ts + launch::CREATOR_FEE_FORFEIT_SECONDS + 10).await;

    // Redirecting to the insurance wallet, the creator, or a random key: ConstraintAddress.
    let other = Pubkey::new_unique();
    for wrong in [l.env.insurance, l.creator.pubkey(), other] {
        let e = l.env.send(&[forfeit_ix(global, curve, wrong)], &[]).await.unwrap_err();
        assert_eq!(custom_error(e), anchor_lang::error::ErrorCode::ConstraintAddress as u32);
    }
    // An account that is not a curve (here the global config) in the curve slot.
    let e = l.env.send(&[forfeit_ix(global, global, fee_recipient)], &[]).await.unwrap_err();
    assert_eq!(custom_error(e), anchor_lang::error::ErrorCode::AccountDiscriminatorMismatch as u32);
    // A curve-shaped copy at an address that is not the curve PDA: seeds fail.
    let fake = Pubkey::new_unique();
    let real = l.env.ctx.banks_client.get_account(curve).await.unwrap().unwrap();
    l.env.ctx.set_account(&fake, &solana_sdk::account::AccountSharedData::from(real));
    let e = l.env.send(&[forfeit_ix(global, fake, fee_recipient)], &[]).await.unwrap_err();
    assert_eq!(custom_error(e), anchor_lang::error::ErrorCode::ConstraintSeeds as u32);
    assert_eq!(l.env.get::<launch::Curve>(curve).await.creator_fees_locked, c.creator_fees_locked, "nothing moved");
    // The right accounts work.
    l.env.send(&[forfeit_ix(global, curve, fee_recipient)], &[]).await.unwrap();
}

#[tokio::test]
async fn resize_curve_grows_old_account_and_is_noop_on_new_one() {
    let mut l = launch_only().await;
    let curve = l.curve;
    let trader = l.trader.insecure_clone();
    let ix = (l.buy_ix)(5 * SOL);
    l.env.send(&[ix], &[&trader]).await.unwrap();
    let payer = l.env.ctx.payer.pubkey();
    let full_len = 8 + <launch::Curve as anchor_lang::Space>::INIT_SPACE;
    let before: launch::Curve = l.env.get(curve).await;
    let lamports_new = l.env.lamports(curve).await;

    // No-op on a current-size account: same data, same lamports.
    let data_new = l.env.ctx.banks_client.get_account(curve).await.unwrap().unwrap().data;
    l.env.send(&[resize_curve_ix(payer, curve)], &[]).await.unwrap();
    let acc = l.env.ctx.banks_client.get_account(curve).await.unwrap().unwrap();
    assert_eq!((acc.data.len(), acc.lamports), (full_len, lamports_new));
    assert_eq!(acc.data, data_new);

    // Make it an old-size account, from before creator_fees_locked, the opening-window
    // fields and the limit-step totals: those fields did not exist, so their bytes (the
    // last TAIL of the serialized struct; strings are variable-length, so that is inside
    // the slack) are zero, and the account is TAIL bytes short with rent for that size.
    // Then resize it.
    const TAIL: usize = 8 + 8 * 8 + 1 + 8 * launch::OPENING_LIMIT_STEPS;
    let mut raw = l.env.ctx.banks_client.get_account(curve).await.unwrap().unwrap();
    let mut ser = Vec::new();
    before.try_serialize(&mut ser).unwrap();
    let n = ser.len();
    assert_eq!(&raw.data[n - TAIL..n - TAIL + 8], &before.creator_fees_locked.to_le_bytes());
    assert_eq!(before.opening_status, launch::OPENING_NONE);
    raw.data[n - TAIL..n].fill(0);
    l.env.ctx.set_account(&curve, &solana_sdk::account::AccountSharedData::from(raw));
    l.env.shrink_account(curve, TAIL).await;
    let short = l.env.ctx.banks_client.get_account(curve).await.unwrap().unwrap();
    assert_eq!(short.data.len(), full_len - TAIL);
    l.env.warp(1).await;
    let payer_before = l.env.lamports(payer).await;
    l.env.send(&[resize_curve_ix(payer, curve)], &[]).await.unwrap();
    let grown = l.env.ctx.banks_client.get_account(curve).await.unwrap().unwrap();
    assert_eq!(grown.data.len(), full_len);
    assert_eq!(grown.lamports, lamports_new, "payer funded exactly the rent for the extra bytes");
    assert!(payer_before - l.env.lamports(payer).await >= lamports_new - short.lamports);
    assert_eq!(&grown.data[..full_len - TAIL], &short.data[..], "existing bytes untouched");
    assert_eq!(&grown.data[full_len - TAIL..], &[0u8; TAIL], "new bytes are zero");
    let after: launch::Curve = l.env.get(curve).await;
    assert_eq!(after.creator_fees_locked, 0, "the new field reads 0 on a migrated account");
    assert_eq!(after.opening_status, launch::OPENING_NONE, "an old curve has no opening window");
    assert_eq!((after.window_end_slot, after.batch_gross_lamports, after.dev_deposit_lamports), (0, 0, 0));
    assert_eq!(after.creator_fees_owed, before.creator_fees_owed);
    assert_eq!(after.real_sol, before.real_sol);
    // Resizing again is a no-op.
    l.env.warp(1).await;
    l.env.send(&[resize_curve_ix(payer, curve)], &[]).await.unwrap();
    assert_eq!(l.env.lamports(curve).await, lamports_new);

    // Not a curve: wrong owner, wrong discriminator, or a curve-shaped copy off the PDA.
    let fee_recipient = l.env.fee_recipient;
    let e = l.env.send(&[resize_curve_ix(payer, fee_recipient)], &[]).await.unwrap_err();
    assert_eq!(custom_error(e), anchor_lang::error::ErrorCode::AccountOwnedByWrongProgram as u32);
    let e = l.env.send(&[resize_curve_ix(payer, l.global)], &[]).await.unwrap_err();
    assert_eq!(custom_error(e), anchor_lang::error::ErrorCode::AccountDiscriminatorMismatch as u32);
    let fake = Pubkey::new_unique();
    let mut copy = l.env.ctx.banks_client.get_account(curve).await.unwrap().unwrap();
    copy.data.truncate(full_len - TAIL);
    l.env.ctx.set_account(&fake, &solana_sdk::account::AccountSharedData::from(copy));
    let e = l.env.send(&[resize_curve_ix(payer, fake)], &[]).await.unwrap_err();
    assert_eq!(custom_error(e), anchor_lang::error::ErrorCode::ConstraintSeeds as u32);
}

// --- Accounts created before the opening batch ----------------------------------

/// The bytes the opening batch appends after `creator_fees_locked`: 8 u64 fields, the status byte and the limit steps.
const OPENING_TAIL: usize = 8 * 8 + 1 + 8 * launch::OPENING_LIMIT_STEPS;

/// Turns a curve into the layout a curve without a window had before the opening batch (1219 bytes).
async fn make_pre_opening_curve(env: &mut Env, curve: Pubkey) -> Vec<u8> {
    let parsed: launch::Curve = env.get(curve).await;
    let mut ser = Vec::new();
    parsed.try_serialize(&mut ser).unwrap();
    let n = ser.len();
    let mut raw = env.ctx.banks_client.get_account(curve).await.unwrap().unwrap();
    raw.data[n - OPENING_TAIL..n].fill(0);
    env.ctx.set_account(&curve, &solana_sdk::account::AccountSharedData::from(raw));
    env.shrink_account(curve, OPENING_TAIL).await;
    let short = env.ctx.banks_client.get_account(curve).await.unwrap().unwrap().data;
    assert_eq!(short.len(), 1219);
    short
}

#[tokio::test]
async fn a_curve_from_before_the_opening_batch_needs_resize_curve_and_then_trades_as_before() {
    let mut l = launch_only().await;
    let curve = l.curve;
    let trader = l.trader.insecure_clone();
    let ix = (l.buy_ix)(5 * SOL);
    l.env.send(&[ix], &[&trader]).await.unwrap();
    let before: launch::Curve = l.env.get(curve).await;
    let lamports = l.env.lamports(curve).await;
    let short = make_pre_opening_curve(&mut l.env, curve).await;

    // Until it is resized the upgraded program cannot load it.
    l.env.warp(1).await;
    let ix = (l.buy_ix)(SOL);
    let e = l.env.send(&[ix], &[&trader]).await.unwrap_err();
    assert_eq!(custom_error(e), anchor_lang::error::ErrorCode::AccountDidNotDeserialize as u32);

    let payer = l.env.ctx.payer.pubkey();
    l.env.send(&[resize_curve_ix(payer, curve)], &[]).await.unwrap();
    let grown = l.env.ctx.banks_client.get_account(curve).await.unwrap().unwrap();
    assert_eq!(&grown.data[..short.len()], &short[..], "existing bytes untouched");
    assert_eq!(grown.lamports, lamports);
    let after: launch::Curve = l.env.get(curve).await;
    assert_eq!((after.opening_status, after.window_end_slot, after.opened_slot), (launch::OPENING_NONE, 0, 0));
    assert_eq!(after.creator_fees_locked, before.creator_fees_locked);
    assert_eq!((after.real_sol, after.real_tokens), (before.real_sol, before.real_tokens));
    assert_eq!(after.trading_opened_slot(), after.created_slot, "no window: it opened at creation");

    l.env.warp(1).await;
    let ix = (l.buy_ix)(SOL + 1);
    l.env.send(&[ix], &[&trader]).await.unwrap();
    let ix = (l.sell_ix)(1_000_000);
    l.env.send(&[ix], &[&trader]).await.unwrap();
}

#[tokio::test]
async fn a_market_from_before_the_opening_batch_is_unchanged_and_works_once_its_curve_is_resized() {
    let (mut l, fx) = perps_market().await;
    let (creator, curve) = (l.creator.insecure_clone(), l.curve);
    // The opening batch adds no Market field: a market created before it is already the current size.
    let market = l.env.ctx.banks_client.get_account(fx.market).await.unwrap().unwrap().data;
    assert_eq!(market.len(), 393);
    make_pre_opening_curve(&mut l.env, curve).await;

    l.env.warp(1).await;
    assert!(l.env.send(&[perps_claim_ix(creator.pubkey(), &fx, curve)], &[&creator]).await.is_err(), "the curve is not resized yet");
    let payer = l.env.ctx.payer.pubkey();
    l.env.send(&[resize_curve_ix(payer, curve)], &[]).await.unwrap();
    assert_eq!(l.env.ctx.banks_client.get_account(fx.market).await.unwrap().unwrap().data, market);
    l.env.warp(1).await;
    let tweak = system_instruction::transfer(&payer, &creator.pubkey(), 1);
    l.env.send(&[perps_claim_ix(creator.pubkey(), &fx, curve), tweak], &[&creator]).await.unwrap();
}

// --- Opening windows are devnet-only --------------------------------------------

/// A launch without a window: create with a dev buy, a buy and a sell. Every number the trade leaves behind,
/// with the curve account's rent (which depends on its size) taken out.
async fn no_window_scenario() -> [u128; 14] {
    let mut l = launch_with(0, 0, SOL / 10).await.unwrap();
    let (curve, trader, creator) = (l.curve, l.trader.insecure_clone(), l.creator.pubkey());
    let ix = (l.buy_ix)(5 * SOL);
    l.env.send(&[ix], &[&trader]).await.unwrap();
    let ix = (l.sell_ix)(1_000_000 * 1_000_000);
    l.env.send(&[ix], &[&trader]).await.unwrap();
    let c: launch::Curve = l.env.get(curve).await;
    assert_eq!(c.dev_unlock_ts - c.created_ts, launch::DEV_LOCK_SECONDS);
    let len = l.env.ctx.banks_client.get_account(curve).await.unwrap().unwrap().data.len();
    let rent = l.env.ctx.banks_client.get_rent().await.unwrap().minimum_balance(len);
    let ata = get_associated_token_address(&trader.pubkey(), &l.mint);
    let (fee_recipient, insurance) = (l.env.fee_recipient, l.env.insurance);
    [
        c.virtual_sol as u128, c.virtual_tokens as u128, c.real_sol as u128, c.real_tokens as u128,
        c.creator_fees_owed as u128, c.creator_fees_locked as u128, c.dev_locked_tokens as u128, c.last_price_q64,
        l.env.token_balance(ata).await as u128,
        (l.env.lamports(curve).await - rent) as u128,
        (l.env.lamports(creator).await + rent) as u128,
        l.env.lamports(trader.pubkey()).await as u128,
        l.env.lamports(fee_recipient).await as u128,
        l.env.lamports(insurance).await as u128,
    ]
}

/// `window_slots = 0` leaves exactly what a launch on main left before the opening batch: these numbers were
/// recorded by running the same scenario against main's program (faa557e).
#[tokio::test]
async fn a_launch_without_a_window_behaves_as_it_did_before_the_opening_batch() {
    assert_eq!(
        no_window_scenario().await,
        [35010879581, 919428485834119, 5010879581, 646428485834119, 3082872, 12331489, 3529253463570, 702432810573905,
         150042260702311, 5026293942, 4864459840, 295035699936, 100045690602, 100010276240]
    );
}

/// Run by a plain `cargo test`, which builds the launch program as for mainnet.
#[cfg(not(feature = "opening-tests"))]
#[tokio::test]
async fn a_build_without_devnet_refuses_every_opening_window() {
    for window in launch::OPENING_WINDOW_CHOICES {
        for dev_buy in [0, SOL / 10] {
            let err = launch_with(window, launch::MAX_OPENING_CAP_BPS, dev_buy).await.err();
            assert_eq!(err, Some(6000 + launch::LaunchError::OpeningNotEnabled as u32), "{window} slots, dev buy {dev_buy}");
        }
    }
}

/// Every other batch instruction needs a windowed curve, so none does anything on a curve without one.
#[tokio::test]
async fn batch_instructions_fail_cleanly_on_a_curve_without_a_window() {
    let mut l = launch_only().await;
    let (global, mint, curve) = (l.global, l.mint, l.curve);
    let trader = l.trader.insecure_clone();
    let creator = l.creator.insecure_clone();
    let no_window = 6000 + launch::LaunchError::NoOpeningWindow as u32;
    let before = l.env.ctx.banks_client.get_account(curve).await.unwrap().unwrap();
    let closed = 6000 + launch::LaunchError::OpeningWindowClosed as u32;
    for ix in [deposit_open_ix(trader.pubkey(), global, mint, SOL), deposit_open_limit_ix(trader.pubkey(), global, mint, SOL, 3)] {
        let e = l.env.send(&[ix], &[&trader]).await.unwrap_err();
        assert_eq!(custom_error(e), closed);
    }
    let e = l.env.send(&[cross_open_ix(global, curve, l.env.fee_recipient, l.env.insurance)], &[]).await.unwrap_err();
    assert_eq!(custom_error(e), no_window);
    // No deposit account can exist for a claim to read.
    let e = l.env.send(&[claim_open_ix(trader.pubkey(), global, mint, trader.pubkey(), get_associated_token_address(&trader.pubkey(), &mint), l.env.fee_recipient, l.env.insurance)], &[&trader]).await.unwrap_err();
    assert_eq!(custom_error(e), anchor_lang::error::ErrorCode::AccountNotInitialized as u32);
    let e = l.env.send(&[claim_open_dev_ix(trader.pubkey(), global, mint, creator.pubkey(), l.env.fee_recipient, l.env.insurance)], &[&trader]).await.unwrap_err();
    assert!([no_window, 6000 + launch::LaunchError::NothingToClaim as u32].contains(&custom_error(e)));
    let after = l.env.ctx.banks_client.get_account(curve).await.unwrap().unwrap();
    assert_eq!((after.data, after.lamports), (before.data, before.lamports));
}

// --- Opening window (opening batch, part 3) ------------------------------------

fn deposit_open_ix(buyer: Pubkey, global: Pubkey, mint: Pubkey, lamports: u64) -> Instruction {
    let (curve, _) = Pubkey::find_program_address(&[launch::SEED_CURVE, mint.as_ref()], &launch::ID);
    let (deposit, _) = Pubkey::find_program_address(&[launch::SEED_OPENING_DEPOSIT, mint.as_ref(), buyer.as_ref()], &launch::ID);
    Instruction {
        program_id: launch::ID,
        accounts: launch::accounts::DepositOpen {
            buyer,
            global,
            mint,
            curve,
            deposit,
            buyer_token_account: get_associated_token_address(&buyer, &mint),
            token_program: spl_token::ID,
            associated_token_program: spl_associated_token_account::ID,
            system_program: system_program::ID,
        }
        .to_account_metas(None),
        data: launch::instruction::DepositOpen { lamports }.data(),
    }
}

fn deposit_open_limit_ix(buyer: Pubkey, global: Pubkey, mint: Pubkey, lamports: u64, limit_step: u8) -> Instruction {
    let mut ix = deposit_open_ix(buyer, global, mint, lamports);
    ix.data = launch::instruction::DepositOpenLimit { lamports, limit_step }.data();
    ix
}

fn cross_open_ix(global: Pubkey, curve: Pubkey, fee_recipient: Pubkey, insurance_recipient: Pubkey) -> Instruction {
    Instruction {
        program_id: launch::ID,
        accounts: launch::accounts::CrossOpen { global, curve, fee_recipient, insurance_recipient }.to_account_metas(None),
        data: launch::instruction::CrossOpen {}.data(),
    }
}

fn claim_open_ix(caller: Pubkey, global: Pubkey, mint: Pubkey, buyer: Pubkey, buyer_token_account: Pubkey, fee_recipient: Pubkey, insurance_recipient: Pubkey) -> Instruction {
    let (curve, _) = Pubkey::find_program_address(&[launch::SEED_CURVE, mint.as_ref()], &launch::ID);
    let (deposit, _) = Pubkey::find_program_address(&[launch::SEED_OPENING_DEPOSIT, mint.as_ref(), buyer.as_ref()], &launch::ID);
    Instruction {
        program_id: launch::ID,
        accounts: launch::accounts::ClaimOpen {
            caller,
            global,
            curve,
            deposit,
            buyer,
            curve_token_vault: get_associated_token_address(&curve, &mint),
            buyer_token_account,
            fee_recipient,
            insurance_recipient,
            token_program: spl_token::ID,
        }
        .to_account_metas(None),
        data: launch::instruction::ClaimOpen {}.data(),
    }
}

fn claim_open_dev_ix(caller: Pubkey, global: Pubkey, mint: Pubkey, creator: Pubkey, fee_recipient: Pubkey, insurance_recipient: Pubkey) -> Instruction {
    let (curve, _) = Pubkey::find_program_address(&[launch::SEED_CURVE, mint.as_ref()], &launch::ID);
    let (dev_lock_vault, _) = Pubkey::find_program_address(&[launch::SEED_DEV_LOCK, mint.as_ref()], &launch::ID);
    Instruction {
        program_id: launch::ID,
        accounts: launch::accounts::ClaimOpenDev {
            caller,
            global,
            curve,
            creator,
            curve_token_vault: get_associated_token_address(&curve, &mint),
            dev_lock_vault,
            fee_recipient,
            insurance_recipient,
            token_program: spl_token::ID,
        }
        .to_account_metas(None),
        data: launch::instruction::ClaimOpenDev {}.data(),
    }
}

fn launch_err(e: launch::LaunchError) -> u32 {
    e as u32 + 6000
}

#[tokio::test]
#[cfg_attr(not(feature = "opening-tests"), ignore = "opens a window: run with --features opening-tests")]
async fn windowed_launch_takes_deposits_then_crosses() {
    let mut l = launch_with(300, 2_500, SOL).await.unwrap();
    let (curve, mint, global) = (l.curve, l.mint, l.global);
    let trader = l.trader.insecure_clone();
    let c: launch::Curve = l.env.get(curve).await;
    assert_eq!(c.opening_status, launch::OPENING_WINDOW);
    assert_eq!(c.window_end_slot, c.created_slot + 300);
    assert_eq!(c.batch_cap_tokens, 200_000_000 * launch::ONE_TOKEN, "25% of the curve supply");
    // The dev buy waits in the batch like any other deposit: nothing bought, nothing locked yet.
    assert_eq!((c.dev_deposit_lamports, c.batch_gross_lamports, c.batch_depositors), (SOL, SOL, 1));
    assert_eq!((c.real_sol, c.dev_locked_tokens, c.virtual_sol), (0, 0, launch::INITIAL_VIRTUAL_SOL));
    assert_eq!(c.opened_slot, 0, "trading opens at the cross");
    assert_eq!(l.env.lamports(curve).await, curve_lamports_expected(&mut l.env, &c).await);

    // Buys and sells wait for the cross.
    let e = l.env.send(&[(l.buy_ix)(SOL)], &[&trader]).await.unwrap_err();
    assert_eq!(custom_error(e), launch_err(launch::LaunchError::OpeningWindowOpen));
    let e = l.env.send(&[(l.sell_ix)(1)], &[&trader]).await.unwrap_err();
    assert_eq!(custom_error(e), launch_err(launch::LaunchError::OpeningWindowOpen));

    // Deposits add up per buyer; the second one does not count a new depositor.
    let buyer = trader.pubkey();
    let trader_before = l.env.lamports(buyer).await;
    l.env.send(&[deposit_open_ix(buyer, global, mint, SOL / 2)], &[&trader]).await.unwrap();
    l.env.send(&[deposit_open_ix(buyer, global, mint, SOL / 4)], &[&trader]).await.unwrap();
    let (dep, _) = Pubkey::find_program_address(&[launch::SEED_OPENING_DEPOSIT, mint.as_ref(), buyer.as_ref()], &launch::ID);
    let d: launch::OpeningDeposit = l.env.get(dep).await;
    assert_eq!((d.mint, d.buyer, d.lamports, d.claimed), (mint, buyer, 3 * SOL / 4, false));
    assert!(trader_before - l.env.lamports(buyer).await >= 3 * SOL / 4, "the deposit left the buyer");
    let c: launch::Curve = l.env.get(curve).await;
    assert_eq!((c.batch_gross_lamports, c.batch_depositors), (SOL + 3 * SOL / 4, 2));
    assert_eq!(l.env.lamports(curve).await, curve_lamports_expected(&mut l.env, &c).await, "deposits sit on the curve");
    assert_eq!(l.env.token_balance(get_associated_token_address(&buyer, &mint)).await, 0, "tokens come at the cross");

    // Too small.
    let e = l.env.send(&[deposit_open_ix(buyer, global, mint, launch::MIN_OPENING_DEPOSIT_LAMPORTS - 1)], &[&trader]).await.unwrap_err();
    assert_eq!(custom_error(e), launch_err(launch::LaunchError::OpeningDepositTooSmall));

    // No cross before the window is over.
    let (fee_recipient, insurance) = (l.env.fee_recipient, l.env.insurance);
    let e = l.env.send(&[cross_open_ix(global, curve, fee_recipient, insurance)], &[]).await.unwrap_err();
    assert_eq!(custom_error(e), launch_err(launch::LaunchError::OpeningWindowOpen));

    // Once the window has closed, deposits are refused and anyone can cross.
    l.env.warp(301).await;
    let e = l.env.send(&[deposit_open_ix(buyer, global, mint, SOL)], &[&trader]).await.unwrap_err();
    assert_eq!(custom_error(e), launch_err(launch::LaunchError::OpeningWindowClosed));
    let (fees_before, insurance_before) = (l.env.lamports(fee_recipient).await, l.env.lamports(insurance).await);
    l.env.send(&[cross_open_ix(global, curve, fee_recipient, insurance)], &[]).await.unwrap();
    let x: launch::Curve = l.env.get(curve).await;
    assert_eq!(x.opening_status, launch::OPENING_CROSSED);
    assert!(x.opened_slot >= x.window_end_slot);
    assert_eq!(x.batch_spent_lamports, x.batch_gross_lamports, "under the cap the whole batch is spent");
    assert!(x.batch_tokens_out > 0 && x.batch_tokens_out < x.batch_cap_tokens);
    assert_eq!(x.real_tokens, launch::CURVE_SUPPLY - x.batch_tokens_out);
    assert_eq!((x.obs_count, x.observations[0].slot), (1, x.opened_slot), "price history starts at the cross");
    let protocol = l.env.lamports(fee_recipient).await - fees_before;
    let insured = l.env.lamports(insurance).await - insurance_before;
    assert_eq!(protocol, x.batch_spent_lamports * 50 / 10_000);
    assert_eq!(x.real_sol + protocol + insured + x.creator_fees_owed + x.creator_fees_locked, x.batch_spent_lamports);
    assert_eq!(l.env.lamports(curve).await, curve_lamports_expected(&mut l.env, &x).await);
    assert_eq!(l.env.token_balance(get_associated_token_address(&buyer, &mint)).await, 0, "tokens come at claim");

    // A second cross is refused; trading is open.
    l.env.warp(1).await;
    let e = l.env.send(&[cross_open_ix(global, curve, fee_recipient, insurance)], &[]).await.unwrap_err();
    assert_eq!(custom_error(e), launch_err(launch::LaunchError::NoOpeningWindow));
    l.env.send(&[(l.buy_ix)(SOL)], &[&trader]).await.unwrap();
    let y: launch::Curve = l.env.get(curve).await;
    assert!(y.real_sol > x.real_sol);
    assert_eq!(l.env.lamports(curve).await, curve_lamports_expected(&mut l.env, &y).await);
}

#[tokio::test]
#[cfg_attr(not(feature = "opening-tests"), ignore = "opens a window: run with --features opening-tests")]
async fn first_buy_after_the_window_crosses_inline() {
    let mut l = launch_with(150, 2_500, 0).await.unwrap();
    let (curve, mint, global) = (l.curve, l.mint, l.global);
    let trader = l.trader.insecure_clone();
    let depositor = Keypair::new();
    l.env.fund(depositor.pubkey(), 3 * SOL).await;
    l.env.send(&[deposit_open_ix(depositor.pubkey(), global, mint, 2 * SOL)], &[&depositor]).await.unwrap();
    l.env.warp(151).await;
    // No keeper: the trader's buy runs the cross first, then buys at the post-cross price.
    l.env.send(&[(l.buy_ix)(SOL)], &[&trader]).await.unwrap();
    let c: launch::Curve = l.env.get(curve).await;
    assert_eq!(c.opening_status, launch::OPENING_CROSSED);
    assert_eq!(c.batch_spent_lamports, 2 * SOL);
    let trader_tokens = l.env.token_balance(get_associated_token_address(&trader.pubkey(), &mint)).await;
    assert!(trader_tokens > 0);
    assert!(c.batch_tokens_out > trader_tokens, "the batch bought first, at the lower price: 2 SOL buys more than 1 SOL after it");
    assert_eq!(c.real_tokens, launch::CURVE_SUPPLY - c.batch_tokens_out - trader_tokens);
    assert_eq!(l.env.lamports(curve).await, curve_lamports_expected(&mut l.env, &c).await);
}

#[tokio::test]
#[cfg_attr(not(feature = "opening-tests"), ignore = "opens a window: run with --features opening-tests")]
async fn cross_stops_at_the_cap_and_keeps_the_rest_for_refunds() {
    let mut l = launch_with(150, 1_000, 0).await.unwrap(); // 10% cap: 80M tokens, about 2.4 SOL
    let (curve, mint, global) = (l.curve, l.mint, l.global);
    let trader = l.trader.insecure_clone();
    l.env.send(&[deposit_open_ix(trader.pubkey(), global, mint, 10 * SOL)], &[&trader]).await.unwrap();
    l.env.warp(151).await;
    let (fee_recipient, insurance) = (l.env.fee_recipient, l.env.insurance);
    l.env.send(&[cross_open_ix(global, curve, fee_recipient, insurance)], &[]).await.unwrap();
    let c: launch::Curve = l.env.get(curve).await;
    assert_eq!(c.batch_tokens_out, 80_000_000 * launch::ONE_TOKEN, "exactly the cap");
    assert!(c.batch_spent_lamports < 3 * SOL && c.batch_spent_lamports > 2 * SOL, "spent {}", c.batch_spent_lamports);
    assert_eq!(c.virtual_tokens, launch::INITIAL_VIRTUAL_TOKENS - c.batch_tokens_out);
    // The unspent 7-odd SOL stays on the curve for the claims, apart from real_sol.
    assert_eq!(l.env.lamports(curve).await, curve_lamports_expected(&mut l.env, &c).await);
}

#[tokio::test]
#[cfg_attr(not(feature = "opening-tests"), ignore = "opens a window: run with --features opening-tests")]
async fn empty_window_crosses_to_an_open_curve() {
    let mut l = launch_with(150, 2_500, 0).await.unwrap();
    let (curve, global) = (l.curve, l.global);
    let before: launch::Curve = l.env.get(curve).await;
    l.env.warp(151).await;
    let (fee_recipient, insurance) = (l.env.fee_recipient, l.env.insurance);
    l.env.send(&[cross_open_ix(global, curve, fee_recipient, insurance)], &[]).await.unwrap();
    let c: launch::Curve = l.env.get(curve).await;
    assert_eq!((c.opening_status, c.batch_tokens_out, c.batch_spent_lamports), (launch::OPENING_CROSSED, 0, 0));
    assert_eq!((c.virtual_sol, c.real_sol), (before.virtual_sol, 0));
    assert_eq!(c.last_price_q64, before.last_price_q64);
    let trader = l.trader.insecure_clone();
    l.env.send(&[(l.buy_ix)(SOL)], &[&trader]).await.unwrap();
}

/// The whole opening batch: dev buy and three depositors, a 10% cap so the batch is cut back,
/// claims pushed by a keeper (the first one crosses), each paid pro rata, nothing paid twice.
#[tokio::test]
#[cfg_attr(not(feature = "opening-tests"), ignore = "opens a window: run with --features opening-tests")]
async fn opening_batch_lifecycle_pays_every_depositor_pro_rata() {
    let mut l = launch_with(150, 1_000, SOL).await.unwrap();
    let (curve, mint, global) = (l.curve, l.mint, l.global);
    let (fee_recipient, insurance) = (l.env.fee_recipient, l.env.insurance);
    let creator = l.creator.pubkey();
    let keeper = l.env.ctx.payer.pubkey();
    let (a, b) = (Keypair::new(), Keypair::new());
    l.env.fund(a.pubkey(), 5 * SOL).await;
    l.env.fund(b.pubkey(), 5 * SOL).await;
    let trader = l.trader.insecure_clone();
    let deposits = [(a.insecure_clone(), 2 * SOL), (b.insecure_clone(), 3 * SOL), (trader.insecure_clone(), SOL / 2)];
    for (who, lamports) in &deposits {
        l.env.send(&[deposit_open_ix(who.pubkey(), global, mint, *lamports)], &[who]).await.unwrap();
    }
    let ata = |k: &Pubkey| get_associated_token_address(k, &mint);
    for (who, _) in &deposits {
        let ix = spl_associated_token_account::instruction::create_associated_token_account_idempotent(&keeper, &who.pubkey(), &mint, &spl_token::ID);
        l.env.send(&[ix], &[]).await.unwrap();
    }

    // No claim in the window.
    let e = l.env.send(&[claim_open_ix(keeper, global, mint, a.pubkey(), ata(&a.pubkey()), fee_recipient, insurance)], &[]).await.unwrap_err();
    assert_eq!(custom_error(e), launch_err(launch::LaunchError::OpeningWindowOpen));

    l.env.warp(151).await;
    let vault = get_associated_token_address(&curve, &mint);
    let vault_before = l.env.token_balance(vault).await;
    // The first claim crosses.
    let a_before = l.env.lamports(a.pubkey()).await;
    l.env.send(&[claim_open_ix(keeper, global, mint, a.pubkey(), ata(&a.pubkey()), fee_recipient, insurance)], &[]).await.unwrap();
    let c: launch::Curve = l.env.get(curve).await;
    assert_eq!(c.opening_status, launch::OPENING_CROSSED);
    assert_eq!(c.batch_tokens_out, 80_000_000 * launch::ONE_TOKEN, "the 10% cap binds");
    let (a_tokens, a_refund) = launch::claim_amounts(2 * SOL, &c).unwrap();
    assert!(a_refund > SOL / 2, "most of a's SOL comes back: the cap cut the batch");
    assert_eq!(l.env.token_balance(ata(&a.pubkey())).await, a_tokens);
    assert!(l.env.lamports(a.pubkey()).await >= a_before + a_refund, "refund plus the deposit account's rent");

    // Claimed once only, and only into the depositor's own token account.
    l.env.warp(1).await;
    let e = l.env.send(&[claim_open_ix(keeper, global, mint, a.pubkey(), ata(&a.pubkey()), fee_recipient, insurance)], &[]).await.unwrap_err();
    assert_eq!(custom_error(e), anchor_lang::error::ErrorCode::AccountNotInitialized as u32);
    assert!(l.env.send(&[claim_open_ix(keeper, global, mint, b.pubkey(), ata(&a.pubkey()), fee_recipient, insurance)], &[]).await.is_err());

    let mut paid_tokens = a_tokens;
    let mut refunds = a_refund;
    for (who, lamports) in &deposits[1..] {
        l.env.send(&[claim_open_ix(keeper, global, mint, who.pubkey(), ata(&who.pubkey()), fee_recipient, insurance)], &[]).await.unwrap();
        let (t, r) = launch::claim_amounts(*lamports, &c).unwrap();
        assert_eq!(l.env.token_balance(ata(&who.pubkey())).await, t);
        paid_tokens += t;
        refunds += r;
    }

    // The dev buy goes to the dev lock vault, locked for 7 days.
    let creator_before = l.env.lamports(creator).await;
    l.env.send(&[claim_open_dev_ix(keeper, global, mint, creator, fee_recipient, insurance)], &[]).await.unwrap();
    let (dev_tokens, dev_refund) = launch::claim_amounts(SOL, &c).unwrap();
    let (dev_lock, _) = Pubkey::find_program_address(&[launch::SEED_DEV_LOCK, mint.as_ref()], &launch::ID);
    assert_eq!(l.env.token_balance(dev_lock).await, dev_tokens);
    assert_eq!(l.env.lamports(creator).await, creator_before + dev_refund);
    let d: launch::Curve = l.env.get(curve).await;
    assert_eq!((d.dev_locked_tokens, d.dev_deposit_lamports), (dev_tokens, 0));
    assert!(d.dev_unlock_ts > 0);
    l.env.warp(1).await;
    let e = l.env.send(&[claim_open_dev_ix(keeper, global, mint, creator, fee_recipient, insurance)], &[]).await.unwrap_err();
    assert_eq!(custom_error(e), launch_err(launch::LaunchError::NothingToClaim));
    paid_tokens += dev_tokens;
    refunds += dev_refund;

    // Everything the cross bought went out, less dust under one unit per depositor, which stays on the curve.
    assert!(paid_tokens <= c.batch_tokens_out && c.batch_tokens_out - paid_tokens < 4);
    assert_eq!(l.env.token_balance(vault).await, vault_before - paid_tokens);
    assert_eq!(d.real_tokens, launch::CURVE_SUPPLY - c.batch_tokens_out, "claims don't touch the curve's reserves");
    let unspent = c.batch_gross_lamports - c.batch_spent_lamports;
    assert!(refunds <= unspent && unspent - refunds < 4);
    let rent = l.env.ctx.banks_client.get_rent().await.unwrap().minimum_balance(8 + <launch::Curve as anchor_lang::Space>::INIT_SPACE);
    assert_eq!(l.env.lamports(curve).await, rent + d.real_sol + d.creator_fees_owed + d.creator_fees_locked + (unspent - refunds));
}

/// H2: a curve that opened through a window takes no sells until `SELL_PAUSE_SLOTS` after the
/// cross. A sell cannot be what crosses; buys and claims stay open.
#[tokio::test]
#[cfg_attr(not(feature = "opening-tests"), ignore = "opens a window: run with --features opening-tests")]
async fn selling_waits_out_the_pause_after_the_cross() {
    let mut l = launch_with(150, 2_500, 0).await.unwrap();
    let (curve, mint, global) = (l.curve, l.mint, l.global);
    let (trader, other) = (l.trader.insecure_clone(), Keypair::new());
    l.env.fund(other.pubkey(), 10 * SOL).await;
    for who in [&trader, &other] {
        l.env.send(&[deposit_open_ix(who.pubkey(), global, mint, 2 * SOL)], &[who]).await.unwrap();
    }
    let (fee, insurance) = (l.env.fee_recipient, l.env.insurance);
    let keeper = l.env.ctx.payer.pubkey();
    let ata = get_associated_token_address(&trader.pubkey(), &mint);
    let claim = |who: Pubkey| claim_open_ix(keeper, global, mint, who, get_associated_token_address(&who, &mint), fee, insurance);
    let paused = launch_err(launch::LaunchError::SellingPaused);

    // Window over, not crossed: a sell does not cross.
    l.env.warp(151).await;
    let e = l.env.send(&[(l.sell_ix)(1)], &[&trader]).await.unwrap_err();
    assert_eq!(custom_error(e), paused);
    // Nor can a claim and a sell of what it delivers go in one transaction.
    l.env.warp(1).await;
    let e = l.env.send(&[claim(trader.pubkey()), (l.sell_ix)(launch::ONE_TOKEN)], &[&trader]).await.unwrap_err();
    assert_eq!(custom_error(e), paused);
    let c: launch::Curve = l.env.get(curve).await;
    assert_eq!(c.opening_status, launch::OPENING_WINDOW, "nothing happened");

    l.env.warp(1).await;
    l.env.send(&[claim(trader.pubkey())], &[]).await.unwrap();
    let opened = l.env.get::<launch::Curve>(curve).await.opened_slot;
    l.env.send(&[(l.buy_ix)(SOL)], &[&trader]).await.expect("buys stay open");
    l.env.send(&[claim(other.pubkey())], &[]).await.expect("claims stay open");
    let held = l.env.token_balance(ata).await;
    assert!(held > 0);

    l.env.ctx.warp_to_slot(opened + launch::SELL_PAUSE_SLOTS - 1).unwrap();
    let e = l.env.send(&[(l.sell_ix)(held)], &[&trader]).await.unwrap_err();
    assert_eq!(custom_error(e), paused, "the last paused slot");
    l.env.ctx.warp_to_slot(opened + launch::SELL_PAUSE_SLOTS).unwrap();
    l.env.send(&[(l.sell_ix)(held)], &[&trader]).await.expect("selling is open");
    assert_eq!(l.env.token_balance(ata).await, 0);
}

/// M3: a pause stops every path that would cross a batch, the claims included. Once a
/// batch has crossed, its claims keep working in a pause.
#[tokio::test]
#[cfg_attr(not(feature = "opening-tests"), ignore = "opens a window: run with --features opening-tests")]
async fn a_pause_refuses_every_cross_and_leaves_claims_of_a_crossed_batch() {
    let mut l = launch_with(150, 2_500, SOL / 2).await.unwrap();
    let (curve, mint, global) = (l.curve, l.mint, l.global);
    let (creator, a, b) = (l.creator.pubkey(), l.trader.insecure_clone(), Keypair::new());
    l.env.fund(b.pubkey(), 10 * SOL).await;
    let authority = l.env.authority.insecure_clone();
    let pause = |paused: bool| Instruction {
        program_id: launch::ID,
        accounts: launch::accounts::AdminOnly { authority: authority.pubkey(), global }.to_account_metas(None),
        data: launch::instruction::SetPaused { paused }.data(),
    };
    for who in [&a, &b] {
        l.env.send(&[deposit_open_ix(who.pubkey(), global, mint, SOL)], &[who]).await.unwrap();
    }
    let (fee, insurance) = (l.env.fee_recipient, l.env.insurance);
    let keeper = l.env.ctx.payer.pubkey();
    let claim = |who: &Keypair| claim_open_ix(keeper, global, mint, who.pubkey(), get_associated_token_address(&who.pubkey(), &mint), fee, insurance);
    l.env.warp(151).await;
    l.env.send(&[pause(true)], &[&authority]).await.unwrap();

    let paused = launch_err(launch::LaunchError::Paused);
    for ix in [cross_open_ix(global, curve, fee, insurance), claim(&a), claim_open_dev_ix(keeper, global, mint, creator, fee, insurance)] {
        l.env.warp(1).await;
        let e = l.env.send(&[ix], &[]).await.unwrap_err();
        assert_eq!(custom_error(e), paused);
    }
    let c: launch::Curve = l.env.get(curve).await;
    assert_eq!(c.opening_status, launch::OPENING_WINDOW, "nothing crossed");

    l.env.send(&[pause(false)], &[&authority]).await.unwrap();
    l.env.warp(1).await;
    l.env.send(&[cross_open_ix(global, curve, fee, insurance)], &[]).await.unwrap();
    l.env.warp(1).await;
    l.env.send(&[pause(true)], &[&authority]).await.unwrap();
    l.env.send(&[claim(&a)], &[]).await.unwrap();
    l.env.send(&[claim_open_dev_ix(keeper, global, mint, creator, fee, insurance)], &[]).await.unwrap();
}

/// F-L2: the creator can't deposit into their own opening batch, so the dev buy is the only
/// way in for the creator's wallet and stays under the 5% cap and the 7-day lock.
#[tokio::test]
#[cfg_attr(not(feature = "opening-tests"), ignore = "opens a window: run with --features opening-tests")]
async fn creator_cannot_deposit_into_own_opening_batch() {
    let mut l = launch_with(150, 2_500, SOL / 2).await.unwrap();
    let (curve, mint, global) = (l.curve, l.mint, l.global);
    let creator = l.creator.insecure_clone();
    l.env.fund(creator.pubkey(), 150 * SOL).await;
    let before: launch::Curve = l.env.get(curve).await;
    for ix in [
        deposit_open_ix(creator.pubkey(), global, mint, 150 * SOL),
        deposit_open_limit_ix(creator.pubkey(), global, mint, 150 * SOL, 0),
    ] {
        let e = l.env.send(&[ix], &[&creator]).await.unwrap_err();
        assert_eq!(custom_error(e), launch_err(launch::LaunchError::CreatorCannotDeposit));
    }
    let after: launch::Curve = l.env.get(curve).await;
    assert_eq!((after.batch_gross_lamports, after.batch_depositors), (before.batch_gross_lamports, before.batch_depositors));
    // Anyone else still deposits.
    let other = l.trader.insecure_clone();
    l.env.send(&[deposit_open_ix(other.pubkey(), global, mint, SOL)], &[&other]).await.unwrap();
}

/// Limit prices (opening batch, part 12): the no-limit deposits fill in full, a deposit
/// with a 1.06x limit fills only up to that average price, and one with a 1.015x limit,
/// below what the deposits above it already pay, fills nothing and gets all its SOL back.
#[tokio::test]
#[cfg_attr(not(feature = "opening-tests"), ignore = "opens a window: run with --features opening-tests")]
async fn limit_prices_fill_from_the_top_and_hold_the_average_under_the_limit() {
    let mut l = launch_with(150, 2_500, SOL).await.unwrap();
    let (curve, mint, global) = (l.curve, l.mint, l.global);
    let (fee_recipient, insurance) = (l.env.fee_recipient, l.env.insurance);
    let keeper = l.env.ctx.payer.pubkey();
    let (a, b, c) = (Keypair::new(), Keypair::new(), Keypair::new());
    for k in [&a, &b, &c] {
        l.env.fund(k.pubkey(), 5 * SOL).await;
    }
    const B_STEP: u8 = 3; // 1.06x the launch price
    const C_STEP: u8 = 0; // 1.015x
    assert_eq!((launch::opening_limit_bps(B_STEP), launch::opening_limit_bps(C_STEP)), (10_600, 10_150));

    // No limit for a (plain deposit_open); b's limit set by its first deposit and kept.
    l.env.send(&[deposit_open_ix(a.pubkey(), global, mint, SOL / 5)], &[&a]).await.unwrap();
    let e = l.env.send(&[deposit_open_limit_ix(b.pubkey(), global, mint, 2 * SOL, 32)], &[&b]).await.unwrap_err();
    assert_eq!(custom_error(e), launch_err(launch::LaunchError::BadOpeningLimit));
    l.env.send(&[deposit_open_limit_ix(b.pubkey(), global, mint, 2 * SOL, B_STEP)], &[&b]).await.unwrap();
    l.env.warp(1).await;
    let e = l.env.send(&[deposit_open_limit_ix(b.pubkey(), global, mint, SOL, B_STEP + 1)], &[&b]).await.unwrap_err();
    assert_eq!(custom_error(e), launch_err(launch::LaunchError::OpeningLimitChanged));
    let e = l.env.send(&[deposit_open_ix(b.pubkey(), global, mint, SOL)], &[&b]).await.unwrap_err();
    assert_eq!(custom_error(e), launch_err(launch::LaunchError::OpeningLimitChanged), "a plain deposit is the no-limit step");
    l.env.send(&[deposit_open_limit_ix(b.pubkey(), global, mint, SOL, B_STEP)], &[&b]).await.unwrap();
    l.env.send(&[deposit_open_limit_ix(c.pubkey(), global, mint, SOL, C_STEP)], &[&c]).await.unwrap();

    let w: launch::Curve = l.env.get(curve).await;
    let top = launch::OPENING_NO_LIMIT_STEP as usize;
    assert_eq!(w.batch_step_lamports[top], SOL + SOL / 5, "the dev buy and a's deposit have no limit");
    assert_eq!((w.batch_step_lamports[B_STEP as usize], w.batch_step_lamports[C_STEP as usize]), (3 * SOL, SOL));
    assert_eq!((w.batch_gross_lamports, w.batch_depositors), (SOL + SOL / 5 + 4 * SOL, 4));
    let (bd, _) = Pubkey::find_program_address(&[launch::SEED_OPENING_DEPOSIT, mint.as_ref(), b.pubkey().as_ref()], &launch::ID);
    let b_dep: launch::OpeningDeposit = l.env.get(bd).await;
    assert_eq!((b_dep.lamports, b_dep.limit_step), (3 * SOL, B_STEP));

    l.env.warp(151).await;
    l.env.send(&[cross_open_ix(global, curve, fee_recipient, insurance)], &[]).await.unwrap();
    let x: launch::Curve = l.env.get(curve).await;
    let g: launch::Global = l.env.get(global).await;
    // The 1.06x limit binds before the cap: the cross spends exactly b's limit budget.
    assert_eq!(x.batch_spent_lamports, w.limit_gross(B_STEP as usize, &g));
    assert!(x.batch_tokens_out < x.batch_cap_tokens);
    let (marginal, filled) = x.cross_marginal();
    assert_eq!((marginal, filled), (B_STEP, x.batch_spent_lamports - (SOL + SOL / 5)));
    assert!(filled > 0 && filled < 3 * SOL, "b fills in part");
    // The batch's average curve price (net of fees) is at most 1.06x the launch price,
    // to within one raw token of rounding.
    let net = (x.virtual_sol - launch::INITIAL_VIRTUAL_SOL) as u128;
    let lhs = net * launch::INITIAL_VIRTUAL_TOKENS as u128 * 10_000;
    let rhs = launch::opening_limit_bps(B_STEP) as u128 * launch::INITIAL_VIRTUAL_SOL as u128 * (x.batch_tokens_out as u128 + 1);
    assert!(lhs <= rhs, "average above the limit: {lhs} > {rhs}");

    let ata = |k: &Pubkey| get_associated_token_address(k, &mint);
    let mut paid = 0u64;
    let mut refunds = 0u64;
    for (who, lamports, step) in [(&a, SOL / 5, launch::OPENING_NO_LIMIT_STEP), (&b, 3 * SOL, B_STEP), (&c, SOL, C_STEP)] {
        let before = l.env.lamports(who.pubkey()).await;
        l.env.send(&[claim_open_ix(keeper, global, mint, who.pubkey(), ata(&who.pubkey()), fee_recipient, insurance)], &[]).await.unwrap();
        let (t, r) = launch::claim_amounts_at(lamports, step, &x).unwrap();
        assert_eq!(l.env.token_balance(ata(&who.pubkey())).await, t);
        assert!(l.env.lamports(who.pubkey()).await >= before + r);
        paid += t;
        refunds += r;
        match step {
            B_STEP => assert!(t > 0 && r > 0 && r < lamports),
            C_STEP => assert_eq!((t, r), (0, SOL), "below the marginal step: all SOL back"),
            _ => assert_eq!(r, 0, "above the marginal step: filled in full"),
        }
    }
    l.env.send(&[claim_open_dev_ix(keeper, global, mint, l.creator.pubkey(), fee_recipient, insurance)], &[]).await.unwrap();
    let (dev_t, dev_r) = launch::claim_amounts(SOL, &x).unwrap();
    assert_eq!(dev_r, 0, "the dev buy has no limit and fills in full");
    paid += dev_t;
    refunds += dev_r;
    assert!(paid <= x.batch_tokens_out && x.batch_tokens_out - paid < 4);
    let unspent = x.batch_gross_lamports - x.batch_spent_lamports;
    assert!(refunds <= unspent && unspent - refunds < 4);
}

#[tokio::test]
async fn curve_without_window_refuses_deposits() {
    let mut l = launch_only().await;
    let (mint, global) = (l.mint, l.global);
    let trader = l.trader.insecure_clone();
    let c: launch::Curve = l.env.get(l.curve).await;
    assert_eq!(c.opening_status, launch::OPENING_NONE);
    assert_eq!(c.opened_slot, c.created_slot, "a launch without a window opens at once");
    let e = l.env.send(&[deposit_open_ix(trader.pubkey(), global, mint, SOL)], &[&trader]).await.unwrap_err();
    assert_eq!(custom_error(e), launch_err(launch::LaunchError::OpeningWindowClosed));
    l.env.send(&[(l.buy_ix)(SOL)], &[&trader]).await.unwrap();
}

#[tokio::test]
#[cfg_attr(not(feature = "opening-tests"), ignore = "opens a window: run with --features opening-tests")]
async fn opening_window_arguments_are_checked() {
    use launch::LaunchError as E;
    for (window, cap, dev, want) in [
        (200, 2_500, 0, E::BadOpeningWindow),
        (300, 2_501, 0, E::BadOpeningCap),
        (300, 4_000, 0, E::BadOpeningCap),
        (300, 4_001, 0, E::BadOpeningCap),
        (300, 999, 0, E::BadOpeningCap),
        (0, 2_500, 0, E::BadOpeningCap),
        // About 66M tokens on the fresh mainnet curve: over the 5% dev limit, window or not.
        (300, 2_500, 2 * SOL, E::DevBuyTooLarge),
    ] {
        let want = launch_err(want);
        match launch_with(window, cap, dev).await {
            Err(code) => assert_eq!(code, want, "window {window}, cap {cap}, dev {dev}"),
            Ok(_) => panic!("window {window}, cap {cap}, dev {dev} was accepted"),
        }
    }
    for window in [150, 750] {
        let l = launch_with(window, 1_000, 0).await.unwrap();
        let mut env = l.env;
        let c: launch::Curve = env.get(l.curve).await;
        assert_eq!((c.window_end_slot - c.created_slot, c.batch_cap_tokens), (window, 80_000_000 * launch::ONE_TOKEN));
        assert_eq!((c.batch_depositors, c.batch_gross_lamports), (0, 0), "no dev buy, no deposit");
    }
}

// --- Perps creator fee lock -----------------------------------------------------

struct PerpsFx {
    vault: Pubkey,
    vault_usdc: Pubkey,
    market: Pubkey,
    creator_usdc: Pubkey,
    keeper: Keypair,
    lp: Keypair,
    sponsor: Keypair,
    trader_usdc: Pubkey,
    keeper_usdc: Pubkey,
    lp_usdc: Pubkey,
    lp_acc: Pubkey,
    position: Pubkey,
    order: Pubkey,
}

/// On top of `launch_only`: USDC mint, perps vault with LP liquidity, a market for
/// the launched token, and one filled $8 long so the market has accrued creator fees.
async fn perps_with_accrued_fees(l: &mut Launched) -> PerpsFx {
    let authority = l.env.authority.insecure_clone();
    let (keeper, lp, sponsor) = (Keypair::new(), Keypair::new(), Keypair::new());
    for k in [keeper.pubkey(), lp.pubkey(), sponsor.pubkey()] {
        l.env.fund(k, 10 * SOL).await;
    }
    let usdc = l.env.usdc_mint.insecure_clone();
    let rent = l.env.ctx.banks_client.get_rent().await.unwrap();
    let payer = l.env.ctx.payer.pubkey();
    l.env
        .send(
            &[
                system_instruction::create_account(&payer, &usdc.pubkey(), rent.minimum_balance(82), 82, &spl_token::ID),
                spl_token::instruction::initialize_mint(&spl_token::ID, &usdc.pubkey(), &authority.pubkey(), None, 6).unwrap(),
            ],
            &[&usdc],
        )
        .await
        .unwrap();
    let (vault, _) = Pubkey::find_program_address(&[perps::SEED_VAULT], &perps::ID);
    let (vault_usdc, _) = Pubkey::find_program_address(&[perps::SEED_VAULT_USDC], &perps::ID);
    l.env
        .send(
            &[
                Instruction {
                    program_id: perps::ID,
                    accounts: perps::accounts::InitializeVault {
                        authority: authority.pubkey(),
                        vault,
                        program_data: program_data_of(perps::ID),
                        usdc_mint: usdc.pubkey(),
                        vault_usdc,
                        token_program: spl_token::ID,
                        system_program: system_program::ID,
                    }
                    .to_account_metas(None),
                    data: perps::instruction::InitializeVault { price_authority: authority.pubkey() }.data(),
                },
                Instruction {
                    program_id: perps::ID,
                    accounts: perps::accounts::SetSolPrice { price_authority: authority.pubkey(), vault }.to_account_metas(None),
                    data: perps::instruction::SetSolPrice { price_e6: 150 * USDC }.data(),
                },
            ],
            &[&authority],
        )
        .await
        .unwrap();
    let lp_usdc = l.env.usdc_account(&lp.pubkey(), 10_000 * USDC).await;
    let (lp_acc, _) = Pubkey::find_program_address(&[perps::SEED_LP, lp.pubkey().as_ref()], &perps::ID);
    l.env
        .send(
            &[Instruction {
                program_id: perps::ID,
                accounts: perps::accounts::Liquidity {
                    owner: lp.pubkey(),
                    vault,
                    vault_usdc,
                    lp: lp_acc,
                    owner_usdc: lp_usdc,
                    token_program: spl_token::ID,
                    system_program: system_program::ID,
                }
                .to_account_metas(None),
                data: perps::instruction::DepositLiquidity { amount: 10_000 * USDC }.data(),
            }],
            &[&lp],
        )
        .await
        .unwrap();
    let curve = l.curve;
    let (market, _) = Pubkey::find_program_address(&[perps::SEED_MARKET, l.mint.as_ref()], &perps::ID);
    let (registry, _) = Pubkey::find_program_address(&[perps::SEED_REGISTRY], &perps::ID);
    l.env.warp(perps::TWAP_WINDOW_SLOTS).await; // a curve younger than one window anchors at its launch price (N2)
    l.env
        .send(
            &[Instruction {
                program_id: perps::ID,
                accounts: perps::accounts::CreateMarket { payer: keeper.pubkey(), curve, market, registry, system_program: system_program::ID }
                    .to_account_metas(None),
                data: perps::instruction::CreateMarket {}.data(),
            }],
            &[&keeper],
        )
        .await
        .unwrap();

    // Trader opens a $8 long (inside the 20% per-account cap); the keeper fills it.
    let trader = l.trader.insecure_clone();
    let trader_usdc = l.env.usdc_account(&trader.pubkey(), 100 * USDC).await;
    let keeper_usdc = l.env.usdc_account(&keeper.pubkey(), 0).await;
    let (position, _) = Pubkey::find_program_address(
        &[perps::SEED_POSITION, trader.pubkey().as_ref(), market.as_ref(), &[perps::SIDE_LONG]],
        &perps::ID,
    );
    let (order, _) = Pubkey::find_program_address(
        &[perps::SEED_ORDER, trader.pubkey().as_ref(), market.as_ref(), &[perps::SIDE_LONG]],
        &perps::ID,
    );
    l.env
        .send(
            &[Instruction {
                program_id: perps::ID,
                accounts: perps::accounts::RequestOrder {
                    owner: trader.pubkey(),
                    payer: sponsor.pubkey(),
                    vault,
                    vault_usdc,
                    market,
                    position,
                    order,
                    owner_usdc: trader_usdc,
                    token_program: spl_token::ID,
                    system_program: system_program::ID,
                }
                .to_account_metas(None),
                data: perps::instruction::RequestOrder {
                    args: perps::OrderArgs { side: perps::SIDE_LONG, kind: perps::ORDER_INCREASE, collateral: 4_300_000, size_usd: 8 * USDC, acceptable_price_q64: u128::MAX },
                }
                .data(),
            }],
            &[&trader, &sponsor],
        )
        .await
        .unwrap();
    l.env.warp(5).await;
    l.env
        .send(
            &[Instruction {
                program_id: perps::ID,
                accounts: perps::accounts::ExecuteOrder {
                    keeper: keeper.pubkey(),
                    vault,
                    vault_usdc,
                    market,
                    curve,
                    rent_payer: sponsor.pubkey(),
                    order,
                    position,
                    owner_usdc: trader_usdc,
                    keeper_usdc,
                    token_program: spl_token::ID,
                }
                .to_account_metas(None),
                data: perps::instruction::ExecuteOrder {}.data(),
            }],
            &[&keeper],
        )
        .await
        .unwrap();
    let creator = l.creator.pubkey();
    let creator_usdc = l.env.usdc_account(&creator, 0).await;
    let m: perps::Market = l.env.get(market).await;
    assert_eq!(m.creator_fees + m.creator_fees_locked, 2_400, "creator gets 10% of the 24_000 fee on an $8 open at 0.30%");
    PerpsFx { vault, vault_usdc, market, creator_usdc, keeper, lp, sponsor, trader_usdc, keeper_usdc, lp_usdc, lp_acc, position, order }
}

fn perps_claim_ix(creator: Pubkey, fx: &PerpsFx, curve: Pubkey) -> Instruction {
    Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::ClaimCreator {
            creator,
            vault: fx.vault,
            vault_usdc: fx.vault_usdc,
            market: fx.market,
            creator_usdc: fx.creator_usdc,
            token_program: spl_token::ID,
            curve,
        }
        .to_account_metas(None),
        data: perps::instruction::ClaimCreatorFees {}.data(),
    }
}

fn perps_forfeit_ix(fx: &PerpsFx, curve: Pubkey) -> Instruction {
    Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::ForfeitCreator { vault: fx.vault, market: fx.market, curve }.to_account_metas(None),
        data: perps::instruction::ForfeitCreatorFees {}.data(),
    }
}

fn resize_market_ix(payer: Pubkey, market: Pubkey) -> Instruction {
    Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::ResizeMarket { payer, market, system_program: system_program::ID }.to_account_metas(None),
        data: perps::instruction::ResizeMarket {}.data(),
    }
}

/// Launches, buys 5 SOL of the token, then opens a perps market with one filled order.
async fn perps_market() -> (Launched, PerpsFx) {
    let mut l = launch_only().await;
    let buy = (l.buy_ix)(5 * SOL);
    let trader = l.trader.insecure_clone();
    l.env.send(&[buy], &[&trader]).await.unwrap();
    let fx = perps_with_accrued_fees(&mut l).await;
    (l, fx)
}

/// Every reserved USDC is accounted for: protocol fees + both creator buckets + market insurance
/// (a single market, no liquidations).
async fn assert_reserved_consistent(l: &mut Launched, fx: &PerpsFx) {
    let v: perps::Vault = l.env.get(fx.vault).await;
    let m: perps::Market = l.env.get(fx.market).await;
    assert_eq!(v.reserved, v.protocol_fees + m.creator_fees + m.creator_fees_locked + m.insurance, "vault.reserved matches its buckets");
}

#[tokio::test]
async fn perps_creator_fee_split_is_20_80() {
    let (mut l, fx) = perps_market().await;
    let m: perps::Market = l.env.get(fx.market).await;
    // $8 open at 0.30% = 24_000 fee; creator 10% = 2_400; early 20% = 480, locked 1_920.
    assert_eq!(m.creator_fees, 480);
    assert_eq!(m.creator_fees_locked, 1_920);
    assert_eq!(m.creator_fees + m.creator_fees_locked, 2_400, "split sums to the creator share exactly");
    assert_reserved_consistent(&mut l, &fx).await;
}

#[tokio::test]
async fn perps_early_share_claimable_right_after_launch_locked_not_paid() {
    let (mut l, fx) = perps_market().await;
    let (creator, curve) = (l.creator.insecure_clone(), l.curve);
    assert!(!l.env.get::<launch::Curve>(curve).await.complete);
    let v0: perps::Vault = l.env.get(fx.vault).await;
    let usdc_before = l.env.token_balance(fx.vault_usdc).await;
    l.env.send(&[perps_claim_ix(creator.pubkey(), &fx, curve)], &[&creator]).await.unwrap();
    assert_eq!(l.env.token_balance(fx.creator_usdc).await, 480, "only the early share is paid");
    assert_eq!(usdc_before - l.env.token_balance(fx.vault_usdc).await, 480);
    assert_eq!(l.env.get::<perps::Vault>(fx.vault).await.reserved, v0.reserved - 480);
    let m: perps::Market = l.env.get(fx.market).await;
    assert_eq!((m.creator_fees, m.creator_fees_locked), (0, 1_920));
    assert_reserved_consistent(&mut l, &fx).await;

    // Nothing more: ZeroAmount, even 29 days in.
    let c: launch::Curve = l.env.get(curve).await;
    l.env.set_time(c.created_ts + launch::CREATOR_FEE_FORFEIT_SECONDS - 1).await;
    let e = l.env.send(&[perps_claim_ix(creator.pubkey(), &fx, curve)], &[&creator]).await.unwrap_err();
    assert_eq!(custom_error(e), perps::PerpsError::ZeroAmount as u32 + 6000);
}

#[tokio::test]
async fn perps_claim_after_graduation_pays_everything() {
    let (mut l, fx) = perps_market().await;
    let (creator, curve) = (l.creator.insecure_clone(), l.curve);
    let trader = l.trader.insecure_clone();
    let big = (l.buy_ix)(250 * SOL);
    l.env.send(&[big], &[&trader]).await.unwrap();
    let c: launch::Curve = l.env.get(curve).await;
    assert!(c.complete);
    let clock: solana_sdk::clock::Clock = l.env.ctx.banks_client.get_sysvar().await.unwrap();
    assert!(clock.unix_timestamp < c.created_ts + launch::CREATOR_FEE_FORFEIT_SECONDS);
    let v0: perps::Vault = l.env.get(fx.vault).await;
    let usdc_before = l.env.token_balance(fx.vault_usdc).await;
    l.env.send(&[perps_claim_ix(creator.pubkey(), &fx, curve)], &[&creator]).await.unwrap();
    assert_eq!(l.env.token_balance(fx.creator_usdc).await, 2_400, "early + locked");
    assert_eq!(usdc_before - l.env.token_balance(fx.vault_usdc).await, 2_400);
    assert_eq!(l.env.get::<perps::Vault>(fx.vault).await.reserved, v0.reserved - 2_400);
    let m: perps::Market = l.env.get(fx.market).await;
    assert_eq!((m.creator_fees, m.creator_fees_locked), (0, 0));
    assert_reserved_consistent(&mut l, &fx).await;
}

#[tokio::test]
async fn perps_forfeit_after_30_days_moves_locked_into_protocol_fees_then_compounds() {
    let (mut l, fx) = perps_market().await;
    let (creator, curve) = (l.creator.insecure_clone(), l.curve);
    let authority = l.env.authority.insecure_clone();
    let c: launch::Curve = l.env.get(curve).await;
    let forfeit_at = c.created_ts + launch::CREATOR_FEE_FORFEIT_SECONDS;
    let not_forfeitable = perps::PerpsError::NotForfeitable as u32 + 6000;
    let v0: perps::Vault = l.env.get(fx.vault).await;

    // Early and one second short: refused, nothing changes.
    let e = l.env.send(&[perps_forfeit_ix(&fx, curve)], &[]).await.unwrap_err();
    assert_eq!(custom_error(e), not_forfeitable);
    l.env.set_time(forfeit_at - 1).await;
    let e = l.env.send(&[perps_forfeit_ix(&fx, curve)], &[]).await.unwrap_err();
    assert_eq!(custom_error(e), not_forfeitable);
    assert_eq!(l.env.get::<perps::Market>(fx.market).await.creator_fees_locked, 1_920);

    // At 30 days: exactly the locked amount moves; no USDC moves; reserved is unchanged.
    l.env.set_time(forfeit_at).await;
    let usdc_before = l.env.token_balance(fx.vault_usdc).await;
    l.env.send(&[perps_forfeit_ix(&fx, curve)], &[]).await.unwrap();
    let v1: perps::Vault = l.env.get(fx.vault).await;
    let m: perps::Market = l.env.get(fx.market).await;
    assert_eq!(v1.protocol_fees, v0.protocol_fees + 1_920);
    assert_eq!(v1.reserved, v0.reserved, "both buckets are reserved, so reserved does not change");
    assert_eq!((m.creator_fees, m.creator_fees_locked), (480, 0));
    assert_eq!(l.env.token_balance(fx.vault_usdc).await, usdc_before, "no token transfer");
    assert_reserved_consistent(&mut l, &fx).await;

    // Second forfeit: nothing left.
    l.env.warp(1).await;
    let e = l.env.send(&[perps_forfeit_ix(&fx, curve)], &[]).await.unwrap_err();
    assert_eq!(custom_error(e), perps::PerpsError::ZeroAmount as u32 + 6000);

    // The treasury compounds protocol fees (now including the forfeit) into LP shares.
    let treasury = Keypair::new();
    let (treasury_config, _) = Pubkey::find_program_address(&[perps::SEED_TREASURY], &perps::ID);
    let (treasury_lp, _) = Pubkey::find_program_address(&[perps::SEED_LP, treasury.pubkey().as_ref()], &perps::ID);
    l.env
        .send(
            &[Instruction {
                program_id: perps::ID,
                accounts: perps::accounts::SetTreasury { authority: authority.pubkey(), vault: fx.vault, treasury_config, system_program: system_program::ID }
                    .to_account_metas(None),
                data: perps::instruction::SetTreasury { treasury: treasury.pubkey() }.data(),
            }],
            &[&authority],
        )
        .await
        .unwrap();
    let payer = l.env.ctx.payer.pubkey();
    l.env
        .send(
            &[with_market(Instruction {
                program_id: perps::ID,
                accounts: perps::accounts::CompoundProtocolFees { payer, vault: fx.vault, vault_usdc: fx.vault_usdc, treasury_config, treasury_lp, system_program: system_program::ID }
                    .to_account_metas(None),
                data: perps::instruction::CompoundProtocolFees {}.data(),
            }, fx.market)],
            &[],
        )
        .await
        .unwrap();
    let v2: perps::Vault = l.env.get(fx.vault).await;
    let tlp: perps::LpAccount = l.env.get(treasury_lp).await;
    assert_eq!(v2.protocol_fees, 0);
    assert_eq!(v2.reserved, v1.reserved - v1.protocol_fees, "compounding releases exactly the protocol fees (incl. forfeit)");
    assert!(tlp.shares > 0 && tlp.owner == treasury.pubkey());
    assert_reserved_consistent(&mut l, &fx).await;

    // The early share is still the creator's.
    l.env.send(&[perps_claim_ix(creator.pubkey(), &fx, curve)], &[&creator]).await.unwrap();
    assert_eq!(l.env.token_balance(fx.creator_usdc).await, 480);
    assert_reserved_consistent(&mut l, &fx).await;
}

#[tokio::test]
async fn perps_forfeit_on_graduated_curve_fails() {
    let (mut l, fx) = perps_market().await;
    let curve = l.curve;
    let trader = l.trader.insecure_clone();
    let big = (l.buy_ix)(250 * SOL);
    l.env.send(&[big], &[&trader]).await.unwrap();
    let c: launch::Curve = l.env.get(curve).await;
    assert!(c.complete);
    l.env.set_time(c.created_ts + launch::CREATOR_FEE_FORFEIT_SECONDS + 10).await;
    let e = l.env.send(&[perps_forfeit_ix(&fx, curve)], &[]).await.unwrap_err();
    assert_eq!(custom_error(e), perps::PerpsError::NotForfeitable as u32 + 6000);
    assert_eq!(l.env.get::<perps::Market>(fx.market).await.creator_fees_locked, 1_920);
}

/// A second launched token (its curve is complete after a 250 SOL buy) used as the "wrong curve".
async fn create_second_token(l: &mut Launched) -> Pubkey {
    let (global, creator) = (l.global, l.creator.insecure_clone());
    let mint2 = Keypair::new();
    let m2 = mint2.pubkey();
    let (curve2, _) = Pubkey::find_program_address(&[launch::SEED_CURVE, m2.as_ref()], &launch::ID);
    let (dev_lock2, _) = Pubkey::find_program_address(&[launch::SEED_DEV_LOCK, m2.as_ref()], &launch::ID);
    let curve_vault2 = get_associated_token_address(&curve2, &m2);
    let (fee_recipient, insurance) = (l.env.fee_recipient, l.env.insurance);
    l.env
        .send(
            &[Instruction {
                program_id: launch::ID,
                accounts: launch::accounts::CreateToken {
                    creator: creator.pubkey(),
                    global,
                    mint: m2,
                    curve: curve2,
                    curve_token_vault: curve_vault2,
                    dev_lock_vault: dev_lock2,
                    fee_recipient,
                    insurance_recipient: insurance,
                    metadata: launch::metaplex::metadata_address(&m2),
                    token_metadata_program: launch::metaplex::PROGRAM,
                    token_program: spl_token::ID,
                    associated_token_program: spl_associated_token_account::ID,
                    system_program: system_program::ID,
                }
                .to_account_metas(None),
                data: launch::instruction::CreateToken {
                    args: launch::CreateTokenArgs { name: "Other".into(), symbol: "OTH".into(), uri: "https://example.com/o.json".into(), dev_buy_lamports: 0, window_slots: 0, cap_bps: 0 },
                }
                .data(),
            }],
            &[&creator, &mint2],
        )
        .await
        .unwrap();
    curve2
}

#[tokio::test]
async fn perps_forfeit_rejects_wrong_curve() {
    let (mut l, fx) = perps_market().await;
    let curve = l.curve;
    let curve2 = create_second_token(&mut l).await;
    let c: launch::Curve = l.env.get(curve).await;
    l.env.set_time(c.created_ts + launch::CREATOR_FEE_FORFEIT_SECONDS + 10).await;
    // Another token's (valid, non-graduated, aged) curve: rejected by the market's `curve` link.
    let e = l.env.send(&[perps_forfeit_ix(&fx, curve2)], &[]).await.unwrap_err();
    assert_eq!(custom_error(e), anchor_lang::error::ErrorCode::ConstraintHasOne as u32);
    // A non-curve account in the curve slot.
    let e = l.env.send(&[perps_forfeit_ix(&fx, fx.vault)], &[]).await.unwrap_err();
    assert!(custom_error(e) >= 2000, "rejected by account validation");
    assert_eq!(l.env.get::<perps::Market>(fx.market).await.creator_fees_locked, 1_920, "nothing moved");
    l.env.send(&[perps_forfeit_ix(&fx, curve)], &[]).await.unwrap();
}

#[tokio::test]
async fn resize_market_grows_old_account_and_is_noop_on_new_one() {
    let (mut l, fx) = perps_market().await;
    let payer = l.env.ctx.payer.pubkey();
    let market = fx.market;
    let full_len = 8 + <perps::Market as anchor_lang::Space>::INIT_SPACE;
    let before: perps::Market = l.env.get(market).await;
    let lamports_new = l.env.lamports(market).await;
    let data_new = l.env.ctx.banks_client.get_account(market).await.unwrap().unwrap().data;

    // No-op on a current-size market.
    l.env.send(&[resize_market_ix(payer, market)], &[]).await.unwrap();
    let acc = l.env.ctx.banks_client.get_account(market).await.unwrap().unwrap();
    assert_eq!((acc.data.len(), acc.lamports), (full_len, lamports_new));
    assert_eq!(acc.data, data_new);

    // Old layout (before `pool`, `grad_price_q64` and the volume window were appended): Market has no slack, so it no longer
    // deserializes until resized.
    l.env.shrink_account(market, 121).await;
    let short = l.env.ctx.banks_client.get_account(market).await.unwrap().unwrap();
    assert!(perps::Market::try_deserialize(&mut short.data.as_slice()).is_err(), "old-size market cannot be read");
    l.env.warp(1).await;
    l.env.send(&[resize_market_ix(payer, market)], &[]).await.unwrap();
    let grown = l.env.ctx.banks_client.get_account(market).await.unwrap().unwrap();
    assert_eq!(grown.data.len(), full_len);
    assert_eq!(grown.lamports, lamports_new, "payer funded the rent for the extra bytes");
    assert_eq!(&grown.data[..full_len - 121], &short.data[..]);
    assert_eq!(&grown.data[full_len - 121..], &[0u8; 121]);
    let after: perps::Market = l.env.get(market).await;
    assert_eq!(after.pool, Pubkey::default(), "new field reads zero: no stored pool");
    assert_eq!((after.grad_price_q64, after.vol_snap_slot, after.vol_snap_fees), (0, 0, 0), "the later fields read zero too");
    assert_eq!(after.creator_fees_locked, before.creator_fees_locked);
    assert_eq!((after.creator_fees, after.insurance, after.curve), (before.creator_fees, before.insurance, before.curve));
    // The grown market is usable: the early share is claimable.
    let (creator, curve) = (l.creator.insecure_clone(), l.curve);
    l.env.send(&[perps_claim_ix(creator.pubkey(), &fx, curve)], &[&creator]).await.unwrap();

    // Wrong owner / discriminator / PDA.
    l.env.warp(1).await;
    let e = l.env.send(&[resize_market_ix(payer, l.env.fee_recipient)], &[]).await.unwrap_err();
    assert_eq!(custom_error(e), anchor_lang::error::ErrorCode::AccountOwnedByWrongProgram as u32);
    let e = l.env.send(&[resize_market_ix(payer, fx.vault)], &[]).await.unwrap_err();
    assert_eq!(custom_error(e), anchor_lang::error::ErrorCode::AccountDiscriminatorMismatch as u32);
    let fake = Pubkey::new_unique();
    let mut copy = l.env.ctx.banks_client.get_account(market).await.unwrap().unwrap();
    copy.data.truncate(full_len - 121);
    l.env.ctx.set_account(&fake, &solana_sdk::account::AccountSharedData::from(copy));
    let e = l.env.send(&[resize_market_ix(payer, fake)], &[]).await.unwrap_err();
    assert_eq!(custom_error(e), anchor_lang::error::ErrorCode::ConstraintSeeds as u32);
}

#[tokio::test]
async fn perps_claim_rejects_another_tokens_curve() {
    let mut l = launch_only().await;
    let (creator, curve) = (l.creator.insecure_clone(), l.curve);
    let fx = perps_with_accrued_fees(&mut l).await;
    let curve2 = create_second_token(&mut l).await;
    // Age the clock past 30 days so the OTHER curve would satisfy any time rule too; only the
    // address constraint can reject it.
    l.env.advance_clock(launch::CREATOR_FEE_FORFEIT_SECONDS + 10).await;
    l.env.warp(1).await;

    let early = l.env.get::<perps::Market>(fx.market).await.creator_fees;
    let e = l.env.send(&[perps_claim_ix(creator.pubkey(), &fx, curve2)], &[&creator]).await.unwrap_err();
    assert_eq!(custom_error(e), anchor_lang::error::ErrorCode::ConstraintAddress as u32);
    assert_eq!(l.env.get::<perps::Market>(fx.market).await.creator_fees, early);
    // The right curve works at that point.
    l.env.send(&[perps_claim_ix(creator.pubkey(), &fx, curve)], &[&creator]).await.unwrap();
}

// ---------------------------------------------------------------------------
// Initialization is limited to the program's upgrade authority
// ---------------------------------------------------------------------------

fn global_params(env: &Env) -> launch::GlobalParams {
    launch::GlobalParams {
        fee_recipient: env.fee_recipient,
        insurance_recipient: env.insurance,
        migration_authority: env.migration,
        launch_fee_lamports: SOL / 50,
        graduation_fee_lamports: 3 * SOL / 2,
        protocol_fee_bps: 50,
        creator_fee_bps: 30,
        insurance_fee_bps: 20,
    }
}

fn init_global_ix(env: &Env, signer: Pubkey, program_data: Pubkey) -> Instruction {
    let (global, _) = Pubkey::find_program_address(&[launch::SEED_GLOBAL], &launch::ID);
    Instruction {
        program_id: launch::ID,
        accounts: launch::accounts::InitializeGlobal { authority: signer, global, program_data, system_program: system_program::ID }
            .to_account_metas(None),
        data: launch::instruction::InitializeGlobal { params: global_params(env) }.data(),
    }
}

fn init_vault_ix(signer: Pubkey, usdc: Pubkey, program_data: Pubkey) -> Instruction {
    let (vault, _) = Pubkey::find_program_address(&[perps::SEED_VAULT], &perps::ID);
    let (vault_usdc, _) = Pubkey::find_program_address(&[perps::SEED_VAULT_USDC], &perps::ID);
    Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::InitializeVault {
            authority: signer, vault, usdc_mint: usdc, program_data, vault_usdc,
            token_program: spl_token::ID, system_program: system_program::ID,
        }
        .to_account_metas(None),
        data: perps::instruction::InitializeVault { price_authority: signer }.data(),
    }
}

async fn make_usdc(env: &mut Env) -> Pubkey {
    let usdc = env.usdc_mint.insecure_clone();
    let rent = env.ctx.banks_client.get_rent().await.unwrap();
    let payer = env.ctx.payer.pubkey();
    env.send(
        &[
            system_instruction::create_account(&payer, &usdc.pubkey(), rent.minimum_balance(82), 82, &spl_token::ID),
            spl_token::instruction::initialize_mint(&spl_token::ID, &usdc.pubkey(), &payer, None, 6).unwrap(),
        ],
        &[&usdc],
    )
    .await
    .unwrap();
    usdc.pubkey()
}

const LAUNCH_NOT_UPGRADE_AUTH: u32 = 6000 + launch::LaunchError::NotUpgradeAuthority as u32;
const PERPS_NOT_UPGRADE_AUTH: u32 = 6000 + perps::PerpsError::NotUpgradeAuthority as u32;

#[tokio::test]
async fn initialize_global_only_by_the_upgrade_authority() {
    let mut env = setup().await;
    let attacker = Keypair::new();
    env.fund(attacker.pubkey(), 10 * SOL).await;
    let launch_pd = program_data_of(launch::ID);

    // A stranger who signs for themselves is refused...
    let ix = init_global_ix(&env, attacker.pubkey(), launch_pd);
    assert_eq!(custom_error(env.send(&[ix], &[&attacker]).await.unwrap_err()), LAUNCH_NOT_UPGRADE_AUTH);
    // ...as is one who passes the other program's ProgramData (its authority is the real one, so
    // only the address check catches this) or an account of their own making.
    let ix = init_global_ix(&env, attacker.pubkey(), program_data_of(perps::ID));
    assert!(env.send(&[ix], &[&attacker]).await.is_err());
    let fake = Keypair::new();
    let ix = init_global_ix(&env, attacker.pubkey(), fake.pubkey());
    assert!(env.send(&[ix], &[&attacker]).await.is_err());
    // The real upgrade authority's address is not enough without its signature.
    let real = env.authority.pubkey();
    let mut ix = init_global_ix(&env, real, launch_pd);
    ix.accounts[0].is_signer = false;
    assert!(env.send(&[ix], &[]).await.is_err());
    let (global, _) = Pubkey::find_program_address(&[launch::SEED_GLOBAL], &launch::ID);
    assert!(env.ctx.banks_client.get_account(global).await.unwrap().is_none(), "nothing was initialized");

    // A program whose upgrade authority was dropped (frozen) cannot be initialized by anyone.
    set_upgrade_authority(&mut env.ctx, launch::ID, None);
    let authority = env.authority.insecure_clone();
    let ix = init_global_ix(&env, authority.pubkey(), launch_pd);
    assert_eq!(custom_error(env.send(&[ix], &[&authority]).await.unwrap_err()), LAUNCH_NOT_UPGRADE_AUTH);

    // The upgrade authority succeeds, and becomes admin.
    set_upgrade_authority(&mut env.ctx, launch::ID, Some(authority.pubkey()));
    env.warp(1).await;
    let ix = init_global_ix(&env, authority.pubkey(), launch_pd);
    env.send(&[ix], &[&authority]).await.unwrap();
    let g: launch::Global = env.get(global).await;
    assert_eq!(g.authority, authority.pubkey());
    assert_eq!(g.fee_recipient, env.fee_recipient);
}

#[tokio::test]
async fn initialize_vault_only_by_the_upgrade_authority() {
    let mut env = setup().await;
    let attacker = Keypair::new();
    env.fund(attacker.pubkey(), 10 * SOL).await;
    let usdc = make_usdc(&mut env).await;
    let perps_pd = program_data_of(perps::ID);

    let ix = init_vault_ix(attacker.pubkey(), usdc, perps_pd);
    assert_eq!(custom_error(env.send(&[ix], &[&attacker]).await.unwrap_err()), PERPS_NOT_UPGRADE_AUTH);
    // The launch program's ProgramData names the real authority too, but sits at the wrong address.
    let ix = init_vault_ix(env.authority.pubkey(), usdc, program_data_of(launch::ID));
    let authority = env.authority.insecure_clone();
    assert!(env.send(&[ix], &[&authority]).await.is_err());
    let (vault, _) = Pubkey::find_program_address(&[perps::SEED_VAULT], &perps::ID);
    assert!(env.ctx.banks_client.get_account(vault).await.unwrap().is_none(), "nothing was initialized");

    let ix = init_vault_ix(authority.pubkey(), usdc, perps_pd);
    env.send(&[ix], &[&authority]).await.unwrap();
    let v: perps::Vault = env.get(vault).await;
    assert_eq!(v.authority, authority.pubkey());
    assert_eq!(v.usdc_mint, usdc);
}

// --- Market and order hardening (F4, F7, F11-adjacent, F13) ---------------------------

fn create_market_ix(payer: Pubkey, curve: Pubkey, market: Pubkey, registry: Pubkey) -> Instruction {
    Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::CreateMarket { payer, curve, market, registry, system_program: system_program::ID }.to_account_metas(None),
        data: perps::instruction::CreateMarket {}.data(),
    }
}

fn retire_ix(payer: Pubkey, market: Pubkey, curve: Pubkey) -> Instruction {
    let (registry, _) = Pubkey::find_program_address(&[perps::SEED_REGISTRY], &perps::ID);
    let (retired, _) = Pubkey::find_program_address(&[perps::SEED_RETIRED, market.as_ref()], &perps::ID);
    Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::RetireMarket { payer, market, curve, registry, retired, system_program: system_program::ID }.to_account_metas(None),
        data: perps::instruction::RetireMarket {}.data(),
    }
}

fn admin_retire_ix(authority: Pubkey, market: Pubkey) -> Instruction {
    let (vault, _) = Pubkey::find_program_address(&[perps::SEED_VAULT], &perps::ID);
    let (registry, _) = Pubkey::find_program_address(&[perps::SEED_REGISTRY], &perps::ID);
    let (retired, _) = Pubkey::find_program_address(&[perps::SEED_RETIRED, market.as_ref()], &perps::ID);
    Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::AdminRetireMarket { authority, vault, market, registry, retired, system_program: system_program::ID }.to_account_metas(None),
        data: perps::instruction::AdminRetireMarket {}.data(),
    }
}

fn crank_ix(fx: &PerpsFx, curve: Pubkey) -> Instruction {
    Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::CrankFunding { vault: fx.vault, market: fx.market, curve }.to_account_metas(None),
        data: perps::instruction::CrankFunding {}.data(),
    }
}

const PERPS_ERR: u32 = 6000;

/// Vault with liquidity, a SOL price and a market on the launched token, with no orders.
async fn perps_empty_market(l: &mut Launched) -> PerpsFx {
    let authority = l.env.authority.insecure_clone();
    let (keeper, lp) = (Keypair::new(), Keypair::new());
    for k in [keeper.pubkey(), lp.pubkey()] {
        l.env.fund(k, 10 * SOL).await;
    }
    let usdc = l.env.usdc_mint.insecure_clone();
    let rent = l.env.ctx.banks_client.get_rent().await.unwrap();
    let payer = l.env.ctx.payer.pubkey();
    l.env
        .send(
            &[
                system_instruction::create_account(&payer, &usdc.pubkey(), rent.minimum_balance(82), 82, &spl_token::ID),
                spl_token::instruction::initialize_mint(&spl_token::ID, &usdc.pubkey(), &authority.pubkey(), None, 6).unwrap(),
            ],
            &[&usdc],
        )
        .await
        .unwrap();
    let (vault, _) = Pubkey::find_program_address(&[perps::SEED_VAULT], &perps::ID);
    let (vault_usdc, _) = Pubkey::find_program_address(&[perps::SEED_VAULT_USDC], &perps::ID);
    l.env
        .send(
            &[
                Instruction {
                    program_id: perps::ID,
                    accounts: perps::accounts::InitializeVault {
                        authority: authority.pubkey(), vault, program_data: program_data_of(perps::ID), usdc_mint: usdc.pubkey(), vault_usdc,
                        token_program: spl_token::ID, system_program: system_program::ID,
                    }
                    .to_account_metas(None),
                    data: perps::instruction::InitializeVault { price_authority: authority.pubkey() }.data(),
                },
                Instruction {
                    program_id: perps::ID,
                    accounts: perps::accounts::SetSolPrice { price_authority: authority.pubkey(), vault }.to_account_metas(None),
                    data: perps::instruction::SetSolPrice { price_e6: 150 * USDC }.data(),
                },
            ],
            &[&authority],
        )
        .await
        .unwrap();
    let lp_usdc = l.env.usdc_account(&lp.pubkey(), 10_000 * USDC).await;
    let (lp_acc, _) = Pubkey::find_program_address(&[perps::SEED_LP, lp.pubkey().as_ref()], &perps::ID);
    l.env
        .send(
            &[Instruction {
                program_id: perps::ID,
                accounts: perps::accounts::Liquidity { owner: lp.pubkey(), vault, vault_usdc, lp: lp_acc, owner_usdc: lp_usdc, token_program: spl_token::ID, system_program: system_program::ID }
                    .to_account_metas(None),
                data: perps::instruction::DepositLiquidity { amount: 10_000 * USDC }.data(),
            }],
            &[&lp],
        )
        .await
        .unwrap();
    let (market, _) = Pubkey::find_program_address(&[perps::SEED_MARKET, l.mint.as_ref()], &perps::ID);
    let (registry, _) = Pubkey::find_program_address(&[perps::SEED_REGISTRY], &perps::ID);
    let ix = create_market_ix(keeper.pubkey(), l.curve, market, registry);
    l.env.send(&[ix], &[&keeper]).await.unwrap();
    let creator_usdc = l.env.usdc_account(&l.creator.pubkey(), 0).await;
    // No order exists in this fixture: the order-related fields are placeholders (tests that need
    // them use `perps_market`).
    let none = Pubkey::default();
    PerpsFx { vault, vault_usdc, market, creator_usdc, keeper, lp, sponsor: Keypair::new(), trader_usdc: none, keeper_usdc: none, lp_usdc, lp_acc, position: none, order: none }
}

/// A fresh trader with USDC, and instruction builders for their order on `fx.market`.
struct Orderer {
    trader: Keypair,
    usdc: Pubkey,
    keeper: Keypair,
    keeper_usdc: Pubkey,
    position: Pubkey,
    order: Pubkey,
}

impl Orderer {
    async fn new(l: &mut Launched, fx: &PerpsFx, side: u8) -> Orderer {
        let (trader, keeper) = (Keypair::new(), Keypair::new());
        for k in [trader.pubkey(), keeper.pubkey()] {
            l.env.fund(k, 5 * SOL).await;
        }
        let usdc = l.env.usdc_account(&trader.pubkey(), 100 * USDC).await;
        let keeper_usdc = l.env.usdc_account(&keeper.pubkey(), 0).await;
        let (position, _) = Pubkey::find_program_address(&[perps::SEED_POSITION, trader.pubkey().as_ref(), fx.market.as_ref(), &[side]], &perps::ID);
        let (order, _) = Pubkey::find_program_address(&[perps::SEED_ORDER, trader.pubkey().as_ref(), fx.market.as_ref(), &[side]], &perps::ID);
        Orderer { trader, usdc, keeper, keeper_usdc, position, order }
    }
    fn request(&self, fx: &PerpsFx, side: u8, kind: u8, collateral: u64, size: u64, acceptable: u128) -> Instruction {
        Instruction {
            program_id: perps::ID,
            accounts: perps::accounts::RequestOrder {
                owner: self.trader.pubkey(), payer: self.trader.pubkey(), vault: fx.vault, vault_usdc: fx.vault_usdc, market: fx.market,
                position: self.position, order: self.order, owner_usdc: self.usdc, token_program: spl_token::ID, system_program: system_program::ID,
            }
            .to_account_metas(None),
            data: perps::instruction::RequestOrder { args: perps::OrderArgs { side, kind, collateral, size_usd: size, acceptable_price_q64: acceptable } }.data(),
        }
    }
    fn execute(&self, fx: &PerpsFx, curve: Pubkey) -> Instruction {
        Instruction {
            program_id: perps::ID,
            accounts: perps::accounts::ExecuteOrder {
                keeper: self.keeper.pubkey(), vault: fx.vault, vault_usdc: fx.vault_usdc, market: fx.market, curve, rent_payer: self.trader.pubkey(),
                order: self.order, position: self.position, owner_usdc: self.usdc, keeper_usdc: self.keeper_usdc, token_program: spl_token::ID,
            }
            .to_account_metas(None),
            data: perps::instruction::ExecuteOrder {}.data(),
        }
    }
    fn cancel(&self, fx: &PerpsFx) -> Instruction {
        Instruction {
            program_id: perps::ID,
            accounts: perps::accounts::CancelOrder {
                owner: self.trader.pubkey(), vault: fx.vault, vault_usdc: fx.vault_usdc, rent_payer: self.trader.pubkey(), order: self.order,
                owner_usdc: self.usdc, token_program: spl_token::ID,
            }
            .to_account_metas(None),
            data: perps::instruction::CancelOrder {}.data(),
        }
    }
}

#[tokio::test]
async fn orders_need_a_non_zero_acceptable_price() {
    let (mut l, fx) = perps_market().await;
    let o = Orderer::new(&mut l, &fx, perps::SIDE_LONG).await;
    let bad_open = o.request(&fx, perps::SIDE_LONG, perps::ORDER_INCREASE, 4_300_000, 8 * USDC, 0);
    let err = l.env.send(&[bad_open], &[&o.trader]).await.unwrap_err();
    assert_eq!(custom_error(err), PERPS_ERR + perps::PerpsError::AcceptablePriceRequired as u32, "open");
    let bad_close = o.request(&fx, perps::SIDE_LONG, perps::ORDER_CLOSE, 0, 0, 0);
    let err = l.env.send(&[bad_close], &[&o.trader]).await.unwrap_err();
    assert_eq!(custom_error(err), PERPS_ERR + perps::PerpsError::AcceptablePriceRequired as u32, "close");
    assert!(l.env.ctx.banks_client.get_account(o.order).await.unwrap().is_none(), "no order was created");
    assert_eq!(l.env.token_balance(o.usdc).await, 100 * USDC, "nothing was escrowed");
}

#[tokio::test]
async fn a_price_outside_the_bound_refunds_the_order() {
    let (mut l, fx) = perps_market().await;
    let o = Orderer::new(&mut l, &fx, perps::SIDE_LONG).await;
    // A long open must fill at or below the bound: 1 is below any price.
    let req = o.request(&fx, perps::SIDE_LONG, perps::ORDER_INCREASE, 4_300_000, 8 * USDC, 1);
    l.env.send(&[req], &[&o.trader]).await.unwrap();
    assert_eq!(l.env.token_balance(o.usdc).await, 100 * USDC - 4_300_000);
    l.env.warp(5).await;
    let exec = o.execute(&fx, l.curve);
    l.env.send(&[exec], &[&o.keeper]).await.unwrap();
    assert_eq!(l.env.token_balance(o.usdc).await, 100 * USDC, "refunded, not failed");
    let p: perps::Position = l.env.get(o.position).await;
    assert_eq!(p.size_usd, 0);
    assert!(l.env.ctx.banks_client.get_account(o.order).await.unwrap().is_none(), "order cleared");
}

#[tokio::test]
async fn an_expired_order_is_never_filled_and_always_refundable() {
    let (mut l, fx) = perps_market().await;
    let o = Orderer::new(&mut l, &fx, perps::SIDE_LONG).await;
    let vault_before: perps::Vault = l.env.get(fx.vault).await;
    let req = o.request(&fx, perps::SIDE_LONG, perps::ORDER_INCREASE, 4_300_000, 8 * USDC, u128::MAX);
    l.env.send(&[req.clone()], &[&o.trader]).await.unwrap();
    l.env.warp(perps::ORDER_EXPIRY_SLOTS + 5).await;
    // A later fill, at a price of the filler's choosing, is refused: the order only refunds.
    let exec = o.execute(&fx, l.curve);
    l.env.send(&[exec], &[&o.keeper]).await.unwrap();
    let p: perps::Position = l.env.get(o.position).await;
    assert_eq!(p.size_usd, 0, "no position was opened");
    assert_eq!(l.env.token_balance(o.usdc).await, 100 * USDC, "escrow back with the owner");
    let v: perps::Vault = l.env.get(fx.vault).await;
    assert_eq!(v.trader_collateral, vault_before.trader_collateral, "vault accounting restored");
    assert!(l.env.ctx.banks_client.get_account(o.order).await.unwrap().is_none());

    // The owner's own cancel path refunds an expired order too.
    l.env.warp(1).await;
    l.env.send(&[req], &[&o.trader]).await.unwrap();
    let err = l.env.send(&[o.cancel(&fx)], &[&o.trader]).await.unwrap_err();
    assert_eq!(custom_error(err), PERPS_ERR + perps::PerpsError::NotExpired as u32);
    l.env.warp(perps::ORDER_EXPIRY_SLOTS + 1).await;
    l.env.send(&[o.cancel(&fx)], &[&o.trader]).await.unwrap();
    assert_eq!(l.env.token_balance(o.usdc).await, 100 * USDC);
    // Just inside the expiry a fill still works (a short, which also reduces the vault's net exposure).
    let s = Orderer::new(&mut l, &fx, perps::SIDE_SHORT).await;
    l.env.send(&[s.request(&fx, perps::SIDE_SHORT, perps::ORDER_INCREASE, 4_300_000, 8 * USDC, 1)], &[&s.trader]).await.unwrap();
    l.env.warp(perps::ORDER_EXPIRY_SLOTS - 20).await;
    l.env.send(&[s.execute(&fx, l.curve)], &[&s.keeper]).await.unwrap();
    let p: perps::Position = l.env.get(s.position).await;
    assert_eq!(p.size_usd, 8 * USDC);
}

#[tokio::test]
async fn market_anchor_is_the_curve_twap_not_its_instantaneous_price() {
    let mut l = launch_only().await;
    let trader = l.trader.insecure_clone();
    let c0: launch::Curve = l.env.get(l.curve).await;
    let p0 = c0.last_price_q64;
    // The curve sits at its opening price for a window, then a large buy pumps spot in the same slot the market is created.
    l.env.warp(perps::TWAP_WINDOW_SLOTS - 50).await;
    let buy = (l.buy_ix)(20 * SOL);
    let keeper = Keypair::new();
    l.env.fund(keeper.pubkey(), 5 * SOL).await;
    let (market, _) = Pubkey::find_program_address(&[perps::SEED_MARKET, l.mint.as_ref()], &perps::ID);
    let (registry, _) = Pubkey::find_program_address(&[perps::SEED_REGISTRY], &perps::ID);
    let create = create_market_ix(keeper.pubkey(), l.curve, market, registry);
    l.env.send(&[buy, create], &[&trader, &keeper]).await.unwrap();
    let c: launch::Curve = l.env.get(l.curve).await;
    let m: perps::Market = l.env.get(market).await;
    assert!(c.last_price_q64 > p0 * 2, "spot was pumped");
    assert!(m.band_anchor_q64 >= p0 && m.band_anchor_q64 < p0 + p0 / 50, "anchor {} is the TWAP near {}, not spot {}", m.band_anchor_q64, p0, c.last_price_q64);
}

/// N2: in the token's creation slot (and for a curve younger than one window) the band anchor is the
/// curve's launch price, not the live price a same-slot buy/create/sell bundle could inflate.
#[tokio::test]
async fn n2_young_curve_anchors_at_the_launch_price() {
    let mut l = launch_only().await;
    let trader = l.trader.insecure_clone();
    let buy = (l.buy_ix)(20 * SOL);
    let keeper = Keypair::new();
    l.env.fund(keeper.pubkey(), 5 * SOL).await;
    let (market, _) = Pubkey::find_program_address(&[perps::SEED_MARKET, l.mint.as_ref()], &perps::ID);
    let (registry, _) = Pubkey::find_program_address(&[perps::SEED_REGISTRY], &perps::ID);
    let create = create_market_ix(keeper.pubkey(), l.curve, market, registry);
    l.env.send(&[buy, create], &[&trader, &keeper]).await.unwrap();
    let c: launch::Curve = l.env.get(l.curve).await;
    let m: perps::Market = l.env.get(market).await;
    assert!(c.last_price_q64 > launch::initial_price_q64() * 2, "spot was pumped in the creation slot");
    assert_eq!(m.band_anchor_q64, launch::initial_price_q64(), "anchored at the launch price");
}

/// Opening batch: a market waits for the cross and then for the sell pause, and anchors at the
/// post-cross spot. Not the launch price (a big batch would put the first TWAP above the band and
/// refuse opens) and not a spot pumped during the pause. Nothing can sell during the pause, so the
/// price history since the cross holds only the cross price and buys above it.
#[tokio::test]
#[cfg_attr(not(feature = "opening-tests"), ignore = "opens a window: run with --features opening-tests")]
async fn market_waits_for_the_cross_and_the_pause_and_anchors_at_the_post_cross_spot() {
    for bought_in_pause in [0, 20 * SOL] {
        let mut l = launch_with(150, 2_500, 0).await.unwrap();
        let trader = l.trader.insecure_clone();
        let (mint, global, curve) = (l.mint, l.global, l.curve);
        l.env.send(&[deposit_open_ix(trader.pubkey(), global, mint, 8 * SOL)], &[&trader]).await.unwrap();
        let keeper = Keypair::new();
        l.env.fund(keeper.pubkey(), 5 * SOL).await;
        let (market, _) = Pubkey::find_program_address(&[perps::SEED_MARKET, mint.as_ref()], &perps::ID);
        let (registry, _) = Pubkey::find_program_address(&[perps::SEED_REGISTRY], &perps::ID);
        let create = create_market_ix(keeper.pubkey(), curve, market, registry);
        let not_ready = perps::PerpsError::OpeningNotCrossed as u32 + 6000;

        // In the window, and after it but before anyone crossed: refused.
        let e = l.env.send(&[create.clone()], &[&keeper]).await.unwrap_err();
        assert_eq!(custom_error(e), not_ready);
        l.env.warp(151).await;
        let e = l.env.send(&[create.clone()], &[&keeper]).await.unwrap_err();
        assert_eq!(custom_error(e), not_ready);

        // Crossed, and refused until selling opens.
        let (fee_recipient, insurance) = (l.env.fee_recipient, l.env.insurance);
        let e = l.env.send(&[cross_open_ix(global, curve, fee_recipient, insurance), create.clone()], &[&keeper]).await.unwrap_err();
        assert_eq!(custom_error(e), not_ready);
        l.env.warp(1).await;
        l.env.send(&[cross_open_ix(global, curve, fee_recipient, insurance)], &[]).await.unwrap();
        let opened = l.env.get::<launch::Curve>(curve).await.opened_slot;
        if bought_in_pause > 0 {
            l.env.send(&[(l.buy_ix)(bought_in_pause)], &[&trader]).await.unwrap();
        }
        l.env.ctx.warp_to_slot(opened + launch::SELL_PAUSE_SLOTS - 1).unwrap();
        let e = l.env.send(&[create.clone()], &[&keeper]).await.unwrap_err();
        assert_eq!(custom_error(e), not_ready);
        let at = opened + launch::SELL_PAUSE_SLOTS;
        l.env.ctx.warp_to_slot(at).unwrap();
        l.env.send(&[create], &[&keeper]).await.unwrap();

        let c: launch::Curve = l.env.get(curve).await;
        let m: perps::Market = l.env.get(market).await;
        assert!(c.cross_price_q64() > launch::initial_price_q64() * 4 / 3, "an 8 SOL batch lifts the price about 1.5x");
        assert_eq!(m.band_anchor_q64, c.cross_price_q64(), "anchored at the post-cross spot");
        let twap = c.twap_q64(at, perps::TWAP_WINDOW_SLOTS);
        if bought_in_pause == 0 {
            assert_eq!(twap, c.cross_price_q64(), "a quiet pause: the first mark is the cross price, inside the band");
        } else {
            assert!(c.last_price_q64 > m.band_anchor_q64 * 2, "pumped during the pause");
            assert!(twap > m.band_anchor_q64 * 115 / 100, "so the mark starts clamped and opens wait for the anchor");
        }
    }
}

#[tokio::test]
async fn retire_by_volume_dust_does_not_keep_a_slot_alive() {
    let mut l = launch_only().await;
    let trader = l.trader.insecure_clone();
    let fx = perps_empty_market(&mut l).await;
    let payer = Keypair::new();
    l.env.fund(payer.pubkey(), 5 * SOL).await;
    let m0: perps::Market = l.env.get(fx.market).await;
    assert!(m0.vol_snap_slot > 0, "the window starts at creation");

    // Dust trades every day (about 0.01 SOL, far below the volume threshold) keep the curve "recently traded".
    let retire = retire_ix(payer.pubkey(), fx.market, l.curve);
    let day = perps::RETIRE_IDLE_SLOTS / 7;
    for _ in 0..6 {
        l.env.warp(day).await;
        l.env.send(&[(l.buy_ix)(10_000_000)], &[&trader]).await.unwrap();
    }
    l.env.warp(day - 10).await;
    l.env.send(&[(l.buy_ix)(10_000_000)], &[&trader]).await.unwrap();
    let err = l.env.send(&[retire.clone()], &[&payer]).await.unwrap_err();
    assert_eq!(custom_error(err), PERPS_ERR + perps::PerpsError::NotRetirable as u32, "window still short");
    l.env.warp(20).await;
    l.env.send(&[(l.buy_ix)(10_000_000)], &[&trader]).await.unwrap();
    let c: launch::Curve = l.env.get(l.curve).await;
    let m: perps::Market = l.env.get(fx.market).await;
    assert!(c.creator_fees_locked - m.vol_snap_fees < perps::RETIRE_MAX_VOLUME_FEES);
    l.env.send(&[retire.clone()], &[&payer]).await.unwrap();
    let m: perps::Market = l.env.get(fx.market).await;
    assert!(m.reduce_only);
    let reg: perps::Registry = l.env.get(Pubkey::find_program_address(&[perps::SEED_REGISTRY], &perps::ID).0).await;
    assert_eq!(reg.live_tier0, 0, "slot freed");
}

#[tokio::test]
async fn retire_by_volume_real_volume_keeps_the_market() {
    let mut l = launch_only().await;
    let trader = l.trader.insecure_clone();
    let fx = perps_empty_market(&mut l).await;
    let payer = Keypair::new();
    l.env.fund(payer.pubkey(), 5 * SOL).await;
    let retire = retire_ix(payer.pubkey(), fx.market, l.curve);
    l.env.warp(perps::RETIRE_IDLE_SLOTS - 100).await;
    // 10 SOL of volume in the window (creator-fee proxy ~24M lamports vs a 12M threshold).
    l.env.send(&[(l.buy_ix)(10 * SOL)], &[&trader]).await.unwrap();
    l.env.warp(200).await;
    let err = l.env.send(&[retire.clone()], &[&payer]).await.unwrap_err();
    assert_eq!(custom_error(err), PERPS_ERR + perps::PerpsError::NotRetirable as u32);
    // A crank after the window rolls it forward, so the next window needs its own quiet week.
    let crank = crank_ix(&fx, l.curve);
    l.env.send(&[crank], &[]).await.unwrap();
    let m: perps::Market = l.env.get(fx.market).await;
    let c: launch::Curve = l.env.get(l.curve).await;
    assert_eq!(m.vol_snap_fees, c.creator_fees_locked);
    l.env.warp(1).await;
    let err = l.env.send(&[retire.clone()], &[&payer]).await.unwrap_err();
    assert_eq!(custom_error(err), PERPS_ERR + perps::PerpsError::NotRetirable as u32);
    // Trading in the new window keeps it dust-level: retirable once that window is a week old.
    l.env.warp(perps::RETIRE_IDLE_SLOTS - 10).await;
    l.env.send(&[(l.buy_ix)(10_000_000)], &[&trader]).await.unwrap();
    l.env.warp(20).await;
    l.env.send(&[retire], &[&payer]).await.unwrap();
}

#[tokio::test]
async fn retire_requires_no_open_interest_and_admin_retires_any_flat_market() {
    let (mut l, fx) = perps_market().await; // $8 long open
    let authority = l.env.authority.insecure_clone();
    let reg_key = Pubkey::find_program_address(&[perps::SEED_REGISTRY], &perps::ID).0;
    let err = l.env.send(&[admin_retire_ix(authority.pubkey(), fx.market)], &[&authority]).await.unwrap_err();
    assert_eq!(custom_error(err), PERPS_ERR + perps::PerpsError::NotRetirable as u32, "open interest blocks the admin too");

    let mut l2 = launch_only().await;
    let fx2 = perps_empty_market(&mut l2).await;
    let authority = l2.env.authority.insecure_clone();
    let stranger = Keypair::new();
    l2.env.fund(stranger.pubkey(), 5 * SOL).await;
    // Not the admin: refused. The curve is brand new, so permissionless retirement is refused as well.
    let err = l2.env.send(&[admin_retire_ix(stranger.pubkey(), fx2.market)], &[&stranger]).await.unwrap_err();
    assert!(custom_error(err) != 0);
    let err = l2.env.send(&[retire_ix(stranger.pubkey(), fx2.market, l2.curve)], &[&stranger]).await.unwrap_err();
    assert_eq!(custom_error(err), PERPS_ERR + perps::PerpsError::NotRetirable as u32);
    let before: perps::Registry = l2.env.get(reg_key).await;
    assert_eq!(before.live_tier0, 1);
    l2.env.send(&[admin_retire_ix(authority.pubkey(), fx2.market)], &[&authority]).await.unwrap();
    let after: perps::Registry = l2.env.get(reg_key).await;
    assert_eq!(after.live_tier0, 0, "slot freed at once");
    let m: perps::Market = l2.env.get(fx2.market).await;
    assert!(m.reduce_only);
    l2.env.warp(1).await;
    assert!(l2.env.send(&[admin_retire_ix(authority.pubkey(), fx2.market)], &[&authority]).await.is_err(), "retires once");
}

fn set_fees_ix(authority: Pubkey, global: Pubkey, launch_fee: u64, graduation_fee: u64) -> Instruction {
    Instruction {
        program_id: launch::ID,
        accounts: launch::accounts::AdminOnly { authority, global }.to_account_metas(None),
        data: launch::instruction::SetFees { launch_fee_lamports: launch_fee, graduation_fee_lamports: graduation_fee }.data(),
    }
}

#[tokio::test]
async fn set_fees_above_the_caps_fails_and_at_the_caps_succeeds() {
    let mut l = launch_only().await;
    let (global, authority) = (l.global, l.env.authority.insecure_clone());
    let max_grad = launch::max_graduation_fee(launch::graduation_raised_lamports());
    let max_launch = launch::MAX_LAUNCH_FEE_LAMPORTS;
    // Mainnet build: 2 SOL, far below 10% of the ~87.9 SOL a curve raises.
    assert_eq!(max_grad, 2 * SOL);

    for (lf, gf, err) in [
        (max_launch, max_grad + 1, launch::LaunchError::GraduationFeeAboveCap),
        (max_launch + 1, max_grad, launch::LaunchError::LaunchFeeAboveCap),
        (0, 80 * SOL, launch::LaunchError::GraduationFeeAboveCap), // "real_sol - 0.2 SOL": would drain the raise
        (0, u64::MAX, launch::LaunchError::GraduationFeeAboveCap),
    ] {
        let e = l.env.send(&[set_fees_ix(authority.pubkey(), global, lf, gf)], &[&authority]).await.unwrap_err();
        assert_eq!(custom_error(e), err as u32 + 6000);
    }
    let g: launch::Global = l.env.get(global).await;
    assert_eq!((g.launch_fee_lamports, g.graduation_fee_lamports), (SOL / 50, 3 * SOL / 2), "failed calls change nothing");

    l.env.send(&[set_fees_ix(authority.pubkey(), global, max_launch, max_grad)], &[&authority]).await.unwrap();
    let g: launch::Global = l.env.get(global).await;
    assert_eq!((g.launch_fee_lamports, g.graduation_fee_lamports), (max_launch, max_grad));
    l.env.send(&[set_fees_ix(authority.pubkey(), global, 0, 0)], &[&authority]).await.unwrap();

    // Only the admin can call it at all.
    let stranger = Keypair::new();
    l.env.fund(stranger.pubkey(), SOL).await;
    assert!(l.env.send(&[set_fees_ix(stranger.pubkey(), global, 0, 0)], &[&stranger]).await.is_err());
}

#[tokio::test]
async fn initialize_global_refuses_fees_above_the_caps() {
    let mut env = setup().await;
    let authority = env.authority.insecure_clone();
    let program_data = program_data_of(launch::ID);
    let mut bad = global_params(&env);
    bad.graduation_fee_lamports = launch::max_graduation_fee(launch::graduation_raised_lamports()) + 1;
    let (global, _) = Pubkey::find_program_address(&[launch::SEED_GLOBAL], &launch::ID);
    let ix = Instruction {
        program_id: launch::ID,
        accounts: launch::accounts::InitializeGlobal { authority: authority.pubkey(), global, program_data, system_program: system_program::ID }.to_account_metas(None),
        data: launch::instruction::InitializeGlobal { params: bad }.data(),
    };
    let e = env.send(&[ix], &[&authority]).await.unwrap_err();
    assert_eq!(custom_error(e), launch::LaunchError::GraduationFeeAboveCap as u32 + 6000);
    env.send(&[init_global_ix(&env, authority.pubkey(), program_data)], &[&authority]).await.unwrap();
}

// ---------------------------------------------------------------------------
// LP / pause / insurance / ADL fixes (docs/security-fixes.md F2, F9, F5, F10)
// ---------------------------------------------------------------------------


fn perr(e: perps::PerpsError) -> u32 {
    PERPS_ERR + e as u32
}

/// Rewrites an account through `f` (same size), to put the vault or a position in a
/// state that would otherwise need a long market simulation.
async fn edit<T: AccountSerialize + AccountDeserialize>(env: &mut Env, key: Pubkey, f: impl FnOnce(&mut T)) {
    let mut acc = env.ctx.banks_client.get_account(key).await.unwrap().unwrap();
    let mut v = T::try_deserialize(&mut acc.data.as_slice()).unwrap();
    f(&mut v);
    let mut out = Vec::new();
    v.try_serialize(&mut out).unwrap();
    // CR-07: positions created by this release carry 32 extra bytes (the recorded rent payer); keep them.
    assert!(out.len() <= acc.data.len());
    acc.data[..out.len()].copy_from_slice(&out);
    env.ctx.set_account(&key, &solana_sdk::account::AccountSharedData::from(acc));
}

/// Mints USDC straight into `to` (the test's mint authority is the admin).
async fn mint_usdc(env: &mut Env, to: Pubkey, amount: u64) {
    let auth = env.authority.insecure_clone();
    let mint = env.usdc_mint.pubkey();
    env.send(&[spl_token::instruction::mint_to(&spl_token::ID, &mint, &to, &auth.pubkey(), &[], amount).unwrap()], &[&auth]).await.unwrap();
}

fn pda_position(owner: &Pubkey, market: &Pubkey, side: u8) -> Pubkey {
    Pubkey::find_program_address(&[perps::SEED_POSITION, owner.as_ref(), market.as_ref(), &[side]], &perps::ID).0
}
fn pda_order(owner: &Pubkey, market: &Pubkey, side: u8) -> Pubkey {
    Pubkey::find_program_address(&[perps::SEED_ORDER, owner.as_ref(), market.as_ref(), &[side]], &perps::ID).0
}
fn pda_withdrawal(owner: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[perps::SEED_WITHDRAWAL, owner.as_ref()], &perps::ID).0
}
fn pda_lp(owner: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[perps::SEED_LP, owner.as_ref()], &perps::ID).0
}

fn deposit_ix(vault: Pubkey, vault_usdc: Pubkey, owner: Pubkey, owner_usdc: Pubkey, amount: u64) -> Instruction {
    Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::Liquidity {
            owner, vault, vault_usdc, lp: pda_lp(&owner), owner_usdc, token_program: spl_token::ID, system_program: system_program::ID,
        }
        .to_account_metas(None),
        data: perps::instruction::DepositLiquidity { amount }.data(),
    }
}

/// Appends the market a LP deposit / withdrawal completion must be given (every market with open interest).
fn with_market(mut ix: Instruction, market: Pubkey) -> Instruction {
    ix.accounts.push(solana_sdk::instruction::AccountMeta::new_readonly(market, false));
    ix
}

fn request_withdrawal_ix(vault: Pubkey, vault_usdc: Pubkey, owner: Pubkey, shares: u64) -> Instruction {
    Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::RequestWithdrawal {
            owner, vault, vault_usdc, lp: pda_lp(&owner), request: pda_withdrawal(&owner), system_program: system_program::ID,
        }
        .to_account_metas(None),
        data: perps::instruction::RequestWithdrawal { shares }.data(),
    }
}

fn complete_withdrawal_ix(vault: Pubkey, vault_usdc: Pubkey, owner: Pubkey, owner_usdc: Pubkey) -> Instruction {
    Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::CompleteWithdrawal { owner, vault, vault_usdc, request: pda_withdrawal(&owner), owner_usdc, token_program: spl_token::ID }
            .to_account_metas(None),
        data: perps::instruction::WithdrawLiquidity {}.data(),
    }
}

fn set_paused_ix(vault: Pubkey, authority: Pubkey, paused: bool) -> Instruction {
    Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::AdminVault { authority, vault }.to_account_metas(None),
        data: perps::instruction::SetPaused { paused }.data(),
    }
}

/// The widest acceptable price for an order (a bound is required, not a limit these tests care about).
fn loosest_bound(side: u8, kind: u8) -> u128 {
    if (kind == perps::ORDER_INCREASE) == (side == perps::SIDE_LONG) { u128::MAX } else { 1 }
}

fn order_ix(l: &Launched, fx: &PerpsFx, owner: Pubkey, owner_usdc: Pubkey, side: u8, kind: u8, collateral: u64, size_usd: u64) -> Instruction {
    Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::RequestOrder {
            owner,
            payer: fx.sponsor.pubkey(),
            vault: fx.vault,
            vault_usdc: fx.vault_usdc,
            market: fx.market,
            position: pda_position(&owner, &fx.market, side),
            order: pda_order(&owner, &fx.market, side),
            owner_usdc,
            token_program: spl_token::ID,
            system_program: system_program::ID,
        }
        .to_account_metas(None),
        data: perps::instruction::RequestOrder { args: perps::OrderArgs { side, kind, collateral, size_usd, acceptable_price_q64: loosest_bound(side, kind) } }.data(),
    }
    .tap(|_| { let _ = l; })
}

fn execute_ix(l: &Launched, fx: &PerpsFx, owner: Pubkey, owner_usdc: Pubkey, side: u8) -> Instruction {
    Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::ExecuteOrder {
            keeper: fx.keeper.pubkey(),
            vault: fx.vault,
            vault_usdc: fx.vault_usdc,
            market: fx.market,
            curve: l.curve,
            rent_payer: fx.sponsor.pubkey(),
            order: pda_order(&owner, &fx.market, side),
            position: pda_position(&owner, &fx.market, side),
            owner_usdc,
            keeper_usdc: fx.keeper_usdc,
            token_program: spl_token::ID,
        }
        .to_account_metas(None),
        data: perps::instruction::ExecuteOrder {}.data(),
    }
}

fn position_ix(l: &Launched, fx: &PerpsFx, position: Pubkey, owner_usdc: Pubkey, liquidate: bool) -> Instruction {
    Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::Liquidate {
            keeper: fx.keeper.pubkey(),
            vault: fx.vault,
            vault_usdc: fx.vault_usdc,
            market: fx.market,
            curve: l.curve,
            position,
            owner_usdc,
            keeper_usdc: fx.keeper_usdc,
            token_program: spl_token::ID,
        }
        .to_account_metas(None),
        data: if liquidate { perps::instruction::Liquidate {}.data() } else { perps::instruction::AutoDeleverage {}.data() },
    }
}

trait Tap: Sized {
    fn tap(self, f: impl FnOnce(&Self)) -> Self {
        f(&self);
        self
    }
}
impl Tap for Instruction {}

/// The LP's USDC value of `shares` right now (what an immediate redemption would pay).
async fn lp_value_of(l: &mut Launched, fx: &PerpsFx, shares: u64) -> u64 {
    let v: perps::Vault = l.env.get(fx.vault).await;
    let bal = l.env.token_balance(fx.vault_usdc).await;
    perps::assets_for_shares(shares, perps::lp_assets(&v, bal), v.total_shares).unwrap()
}

// --- F2: the claim window and the lower-of price ------------------------------

fn cancel_withdrawal_ix(owner: Pubkey) -> Instruction {
    Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::CancelWithdrawal { owner, lp: pda_lp(&owner), request: pda_withdrawal(&owner) }.to_account_metas(None),
        data: perps::instruction::CancelWithdrawal {}.data(),
    }
}

#[tokio::test]
async fn n5_cancel_then_re_request_waits_out_the_cooldown() {
    let (mut l, fx) = perps_market().await;
    let lp = fx.lp.insecure_clone();
    let shares = (l.env.get::<perps::LpAccount>(fx.lp_acc).await).shares / 4;
    let req_ix = || request_withdrawal_ix(fx.vault, fx.vault_usdc, lp.pubkey(), shares);
    // Each repeated attempt gets a distinct message (the bank would otherwise see the same transaction again).
    let tweak = |n: u64| system_instruction::transfer(&lp.pubkey(), &fx.lp_usdc, n);
    l.env.send(&[req_ix()], &[&lp]).await.unwrap();
    l.env.send(&[cancel_withdrawal_ix(lp.pubkey())], &[&lp]).await.unwrap();
    let t = l.env.ctx.banks_client.get_sysvar::<solana_sdk::clock::Clock>().await.unwrap().unix_timestamp;
    let r: perps::WithdrawalRequest = l.env.get(pda_withdrawal(&lp.pubkey())).await;
    assert_eq!((r.shares, r.cancel_ts), (0, t));
    // Cancelling twice is refused; an immediate re-request too, also in the same transaction.
    let err = l.env.send(&[cancel_withdrawal_ix(lp.pubkey()), tweak(1)], &[&lp]).await.unwrap_err();
    assert_eq!(custom_error(err), perr(perps::PerpsError::ZeroAmount));
    let err = l.env.send(&[req_ix(), tweak(2)], &[&lp]).await.unwrap_err();
    assert_eq!(custom_error(err), perr(perps::PerpsError::WithdrawalCooldown));
    l.env.set_time(t + perps::WITHDRAWAL_RECANCEL_COOLDOWN - 1).await;
    let err = l.env.send(&[req_ix(), tweak(3)], &[&lp]).await.unwrap_err();
    assert_eq!(custom_error(err), perr(perps::PerpsError::WithdrawalCooldown), "one second early");
    l.env.set_time(t + perps::WITHDRAWAL_RECANCEL_COOLDOWN).await;
    l.env.send(&[req_ix()], &[&lp]).await.unwrap();
    let r: perps::WithdrawalRequest = l.env.get(pda_withdrawal(&lp.pubkey())).await;
    assert_eq!(r.shares, shares);
}

#[tokio::test]
async fn n5_adding_to_an_open_request_and_a_first_request_have_no_cooldown() {
    let (mut l, fx) = perps_market().await;
    let lp = fx.lp.insecure_clone();
    let shares = (l.env.get::<perps::LpAccount>(fx.lp_acc).await).shares / 4;
    l.env.send(&[request_withdrawal_ix(fx.vault, fx.vault_usdc, lp.pubkey(), shares)], &[&lp]).await.unwrap();
    l.env.warp(2).await;
    l.env.send(&[request_withdrawal_ix(fx.vault, fx.vault_usdc, lp.pubkey(), shares)], &[&lp]).await.unwrap();
    let r: perps::WithdrawalRequest = l.env.get(pda_withdrawal(&lp.pubkey())).await;
    assert_eq!((r.shares, r.cancel_ts), (2 * shares, 0));
}

#[tokio::test]
async fn f2_expired_withdrawal_cannot_complete_and_re_request_restarts_the_delay() {
    let (mut l, fx) = perps_market().await;
    let lp = fx.lp.insecure_clone();
    let lp_state: perps::LpAccount = l.env.get(fx.lp_acc).await;
    let (a, b) = (lp_state.shares / 4, lp_state.shares / 4);
    let t0 = l.env.ctx.banks_client.get_sysvar::<solana_sdk::clock::Clock>().await.unwrap().unix_timestamp;
    l.env.send(&[request_withdrawal_ix(fx.vault, fx.vault_usdc, lp.pubkey(), a)], &[&lp]).await.unwrap();
    let unlock = t0 + perps::WITHDRAW_DELAY_SECONDS;
    let done = with_market(complete_withdrawal_ix(fx.vault, fx.vault_usdc, lp.pubkey(), fx.lp_usdc), fx.market);

    // Last second of the window still pays; the second after it is expired.
    l.env.set_time(unlock + perps::WITHDRAWAL_WINDOW_SECONDS + 1).await;
    let err = l.env.send(&[done.clone()], &[&lp]).await.unwrap_err();
    assert_eq!(custom_error(err), perr(perps::PerpsError::WithdrawalExpired), "expired request cannot be completed");
    // The shares are still in the request: cancel is free and returns them.
    let req: perps::WithdrawalRequest = l.env.get(pda_withdrawal(&lp.pubkey())).await;
    assert_eq!(req.shares, a);

    // An expired request counts as a cancel at its expiry: requesting again must wait out the cooldown.
    let expiry = unlock + perps::WITHDRAWAL_WINDOW_SECONDS;
    let err = l.env.send(&[request_withdrawal_ix(fx.vault, fx.vault_usdc, lp.pubkey(), b)], &[&lp]).await.unwrap_err();
    assert_eq!(custom_error(err), perr(perps::PerpsError::WithdrawalCooldown), "cooldown after expiry");
    l.env.set_time(expiry + perps::WITHDRAWAL_RECANCEL_COOLDOWN - 1).await;
    let err = l.env.send(&[request_withdrawal_ix(fx.vault, fx.vault_usdc, lp.pubkey(), b)], &[&lp]).await.unwrap_err();
    assert_eq!(custom_error(err), perr(perps::PerpsError::WithdrawalCooldown), "one second early");
    // Requesting again restarts the delay (and adds to the request).
    let now = expiry + perps::WITHDRAWAL_RECANCEL_COOLDOWN;
    l.env.set_time(now).await;
    l.env.send(&[request_withdrawal_ix(fx.vault, fx.vault_usdc, lp.pubkey(), b)], &[&lp]).await.unwrap();
    let req: perps::WithdrawalRequest = l.env.get(pda_withdrawal(&lp.pubkey())).await;
    assert_eq!((req.shares, req.unlock_ts), (a + b, now + perps::WITHDRAW_DELAY_SECONDS));
    l.env.warp(1).await;
    let err = l.env.send(&[done.clone()], &[&lp]).await.unwrap_err();
    assert_eq!(custom_error(err), perr(perps::PerpsError::WithdrawalLocked), "locked again");
    l.env.set_time(req.unlock_ts + perps::WITHDRAWAL_WINDOW_SECONDS).await; // last valid second
    let usdc_before = l.env.token_balance(fx.lp_usdc).await;
    let shares_before: perps::Vault = l.env.get(fx.vault).await;
    l.env.send(&[done], &[&lp]).await.unwrap();
    assert!(l.env.token_balance(fx.lp_usdc).await > usdc_before);
    let v: perps::Vault = l.env.get(fx.vault).await;
    assert_eq!(v.total_shares, shares_before.total_shares - (a + b), "exactly the request's shares were burned");
}

#[tokio::test]
async fn f2_withdrawal_pays_the_lower_of_request_and_completion_price() {
    // Price rises after the request: the leaver does not share the gain.
    let (mut l, fx) = perps_market().await;
    let lp = fx.lp.insecure_clone();
    let shares = (l.env.get::<perps::LpAccount>(fx.lp_acc).await).shares / 2;
    let v0: perps::Vault = l.env.get(fx.vault).await;
    let bal0 = l.env.token_balance(fx.vault_usdc).await;
    let at_request = perps::assets_for_shares(shares, perps::lp_assets(&v0, bal0), v0.total_shares).unwrap();
    l.env.send(&[request_withdrawal_ix(fx.vault, fx.vault_usdc, lp.pubkey(), shares)], &[&lp]).await.unwrap();
    mint_usdc(&mut l.env, fx.vault_usdc, 5_000 * USDC).await; // vault gains $5,000
    let now_value = lp_value_of(&mut l, &fx, shares).await;
    assert!(now_value > at_request + 1_000 * USDC, "completion price is much higher");
    l.env.advance_clock(perps::WITHDRAW_DELAY_SECONDS + 1).await;
    l.env.warp(2).await;
    let before = l.env.token_balance(fx.lp_usdc).await;
    l.env.send(&[with_market(complete_withdrawal_ix(fx.vault, fx.vault_usdc, lp.pubkey(), fx.lp_usdc), fx.market)], &[&lp]).await.unwrap();
    assert_eq!(l.env.token_balance(fx.lp_usdc).await - before, at_request, "paid at the request-time price");

    // Price falls after the request: the leaver takes the loss.
    let (mut l, fx) = perps_market().await;
    let lp = fx.lp.insecure_clone();
    let shares = (l.env.get::<perps::LpAccount>(fx.lp_acc).await).shares / 2;
    let v0: perps::Vault = l.env.get(fx.vault).await;
    let bal0 = l.env.token_balance(fx.vault_usdc).await;
    let at_request = perps::assets_for_shares(shares, perps::lp_assets(&v0, bal0), v0.total_shares).unwrap();
    l.env.send(&[request_withdrawal_ix(fx.vault, fx.vault_usdc, lp.pubkey(), shares)], &[&lp]).await.unwrap();
    edit::<perps::Vault>(&mut l.env, fx.vault, |v| v.trader_collateral += 4_000 * USDC).await; // LP assets drop by $4,000
    let now_value = lp_value_of(&mut l, &fx, shares).await;
    assert!(now_value + 1_000 * USDC < at_request, "completion price is much lower");
    l.env.advance_clock(perps::WITHDRAW_DELAY_SECONDS + 1).await;
    l.env.warp(2).await;
    let before = l.env.token_balance(fx.lp_usdc).await;
    l.env.send(&[with_market(complete_withdrawal_ix(fx.vault, fx.vault_usdc, lp.pubkey(), fx.lp_usdc), fx.market)], &[&lp]).await.unwrap();
    assert_eq!(l.env.token_balance(fx.lp_usdc).await - before, now_value, "paid at the completion price");
    let v: perps::Vault = l.env.get(fx.vault).await;
    assert_eq!(v.total_shares, v0.total_shares - shares);
}

// --- F9: share inflation --------------------------------------------------------

async fn empty_vault(env: &mut Env) -> (Pubkey, Pubkey) {
    let authority = env.authority.insecure_clone();
    let usdc = env.usdc_mint.insecure_clone();
    let rent = env.ctx.banks_client.get_rent().await.unwrap();
    let payer = env.ctx.payer.pubkey();
    env.send(
        &[
            system_instruction::create_account(&payer, &usdc.pubkey(), rent.minimum_balance(82), 82, &spl_token::ID),
            spl_token::instruction::initialize_mint(&spl_token::ID, &usdc.pubkey(), &authority.pubkey(), None, 6).unwrap(),
        ],
        &[&usdc],
    )
    .await
    .unwrap();
    let (vault, _) = Pubkey::find_program_address(&[perps::SEED_VAULT], &perps::ID);
    let (vault_usdc, _) = Pubkey::find_program_address(&[perps::SEED_VAULT_USDC], &perps::ID);
    env.send(&[init_vault_ix(authority.pubkey(), usdc.pubkey(), program_data_of(perps::ID))], &[&authority]).await.unwrap();
    (vault, vault_usdc)
}

#[tokio::test]
async fn f9_donation_to_an_empty_vault_does_not_steal_the_next_deposit() {
    let mut env = setup().await;
    let (vault, vault_usdc) = empty_vault(&mut env).await;
    let (attacker, victim) = (Keypair::new(), Keypair::new());
    env.fund(attacker.pubkey(), SOL).await;
    env.fund(victim.pubkey(), SOL).await;
    let a_usdc = env.usdc_account(&attacker.pubkey(), 1_000_001 * USDC).await;
    let v_usdc = env.usdc_account(&victim.pubkey(), 1_000 * USDC).await;
    // 1 unit in, then the rest donated straight to the vault's token account.
    env.send(&[deposit_ix(vault, vault_usdc, attacker.pubkey(), a_usdc, 1)], &[&attacker]).await.unwrap();
    env.send(
        &[spl_token::instruction::transfer(&spl_token::ID, &a_usdc, &vault_usdc, &attacker.pubkey(), &[], 1_000_000 * USDC).unwrap()],
        &[&attacker],
    )
    .await
    .unwrap();
    env.send(&[deposit_ix(vault, vault_usdc, victim.pubkey(), v_usdc, 1_000 * USDC)], &[&victim]).await.unwrap();

    let v: perps::Vault = env.get(vault).await;
    let bal = env.token_balance(vault_usdc).await;
    let assets = perps::lp_assets(&v, bal);
    let vs: perps::LpAccount = env.get(pda_lp(&victim.pubkey())).await;
    let as_: perps::LpAccount = env.get(pda_lp(&attacker.pubkey())).await;
    assert!(vs.shares > 0);
    let victim_value = perps::assets_for_shares(vs.shares, assets, v.total_shares).unwrap();
    let attacker_value = perps::assets_for_shares(as_.shares, assets, v.total_shares).unwrap();
    // The victim's rounding loss is at most about one share (worth ~$0.5M here because the
    // donation is $1M), and the attacker pays 500x or more of that to cause it.
    let one_share = perps::assets_for_shares(1, assets, v.total_shares).unwrap() + 1;
    let victim_loss = 1_000 * USDC - victim_value;
    assert!(victim_loss <= 2 * one_share, "victim lost {victim_loss}, a share is {one_share}");
    let attacker_loss = (1_000_001 * USDC).saturating_sub(attacker_value);
    assert!(attacker_loss > 500 * victim_loss, "attacker lost {attacker_loss} to cost the victim {victim_loss}");
    assert!(victim_value + attacker_value <= assets, "never pays out more than the vault holds");
}

#[tokio::test]
async fn f9_vault_with_shares_but_no_assets_refuses_deposits() {
    let mut env = setup().await;
    let (vault, vault_usdc) = empty_vault(&mut env).await;
    let (lp, late) = (Keypair::new(), Keypair::new());
    env.fund(lp.pubkey(), SOL).await;
    env.fund(late.pubkey(), SOL).await;
    let lp_usdc = env.usdc_account(&lp.pubkey(), 100 * USDC).await;
    let late_usdc = env.usdc_account(&late.pubkey(), 100 * USDC).await;
    env.send(&[deposit_ix(vault, vault_usdc, lp.pubkey(), lp_usdc, 100 * USDC)], &[&lp]).await.unwrap();
    // Trader profit (modelled as collateral owed) leaves the LPs with nothing.
    edit::<perps::Vault>(&mut env, vault, |v| v.trader_collateral = 100 * USDC).await;
    let v: perps::Vault = env.get(vault).await;
    assert_eq!(perps::lp_assets(&v, env.token_balance(vault_usdc).await), 0);
    let err = env.send(&[deposit_ix(vault, vault_usdc, late.pubkey(), late_usdc, 10 * USDC)], &[&late]).await.unwrap_err();
    assert_eq!(custom_error(err), perr(perps::PerpsError::VaultHasNoAssets));
    assert_eq!(env.token_balance(late_usdc).await, 100 * USDC, "nothing moved");
}

// --- F5: pause and insurance -----------------------------------------------------

#[tokio::test]
async fn f5_pause_is_admin_only_blocks_opens_and_deposits_but_not_exits() {
    let (mut l, fx) = perps_market().await;
    let (admin, lp, trader) = (l.env.authority.insecure_clone(), fx.lp.insecure_clone(), l.trader.insecure_clone());
    let sponsor = fx.sponsor.insecure_clone();
    let keeper = fx.keeper.insecure_clone();

    // Only the vault admin can pause.
    let err = l.env.send(&[set_paused_ix(fx.vault, trader.pubkey(), true)], &[&trader]).await.unwrap_err();
    assert_eq!(custom_error(err), 2001, "has_one authority");
    assert!(!(l.env.get::<perps::Vault>(fx.vault).await).paused);

    // An increase queued before the pause (short side, escrows collateral).
    let before = l.env.token_balance(fx.trader_usdc).await;
    l.env.send(&[order_ix(&l, &fx, trader.pubkey(), fx.trader_usdc, perps::SIDE_SHORT, perps::ORDER_INCREASE, 3 * USDC, 4 * USDC)], &[&trader, &sponsor]).await.unwrap();
    assert_eq!(l.env.token_balance(fx.trader_usdc).await, before - 3 * USDC);

    l.env.send(&[set_paused_ix(fx.vault, admin.pubkey(), true)], &[&admin]).await.unwrap();
    assert!((l.env.get::<perps::Vault>(fx.vault).await).paused);

    // New increase orders and LP deposits are refused.
    l.env.warp(1).await;
    let err = l.env.send(&[order_ix(&l, &fx, trader.pubkey(), fx.trader_usdc, perps::SIDE_LONG, perps::ORDER_INCREASE, 3 * USDC, 4 * USDC)], &[&trader, &sponsor]).await.unwrap_err();
    assert_eq!(custom_error(err), perr(perps::PerpsError::Paused));
    let err = l.env.send(&[with_market(deposit_ix(fx.vault, fx.vault_usdc, lp.pubkey(), fx.lp_usdc, USDC), fx.market)], &[&lp]).await.unwrap_err();
    assert_eq!(custom_error(err), perr(perps::PerpsError::Paused));

    // The queued increase is refunded when the keeper reaches it, not filled.
    l.env.warp(5).await;
    l.env.send(&[execute_ix(&l, &fx, trader.pubkey(), fx.trader_usdc, perps::SIDE_SHORT)], &[&keeper]).await.unwrap();
    assert_eq!(l.env.token_balance(fx.trader_usdc).await, before, "collateral refunded");
    let p: perps::Position = l.env.get(pda_position(&trader.pubkey(), &fx.market, perps::SIDE_SHORT)).await;
    assert_eq!(p.size_usd, 0);

    // Closing still works: request and fill.
    l.env.warp(1).await;
    l.env.send(&[order_ix(&l, &fx, trader.pubkey(), fx.trader_usdc, perps::SIDE_LONG, perps::ORDER_CLOSE, 0, 0)], &[&trader, &sponsor]).await.unwrap();
    l.env.warp(5).await;
    l.env.send(&[execute_ix(&l, &fx, trader.pubkey(), fx.trader_usdc, perps::SIDE_LONG)], &[&keeper]).await.unwrap();
    assert_eq!((l.env.get::<perps::Position>(fx.position).await).size_usd, 0, "closed while paused");

    // LP withdrawal runs both steps while paused.
    let shares = (l.env.get::<perps::LpAccount>(fx.lp_acc).await).shares / 10;
    l.env.send(&[request_withdrawal_ix(fx.vault, fx.vault_usdc, lp.pubkey(), shares)], &[&lp]).await.unwrap();
    l.env.advance_clock(perps::WITHDRAW_DELAY_SECONDS + 1).await;
    l.env.warp(2).await;
    let lp_before = l.env.token_balance(fx.lp_usdc).await;
    l.env.send(&[with_market(complete_withdrawal_ix(fx.vault, fx.vault_usdc, lp.pubkey(), fx.lp_usdc), fx.market)], &[&lp]).await.unwrap();
    assert!(l.env.token_balance(fx.lp_usdc).await > lp_before);

    // Liquidation runs while paused: open a position first (unpause), break it, pause, liquidate.
    l.env.send(&[set_paused_ix(fx.vault, admin.pubkey(), false)], &[&admin]).await.unwrap();
    // The withdrawal wait made the SOL price stale; push a fresh one (price authority = admin).
    l.env.send(&[Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::SetSolPrice { price_authority: admin.pubkey(), vault: fx.vault }.to_account_metas(None),
        data: perps::instruction::SetSolPrice { price_e6: 150 * USDC }.data(),
    }], &[&admin]).await.unwrap();
    l.env.warp(1).await;
    l.env.send(&[order_ix(&l, &fx, trader.pubkey(), fx.trader_usdc, perps::SIDE_LONG, perps::ORDER_INCREASE, 4_300_000, 8 * USDC)], &[&trader, &sponsor]).await.unwrap();
    l.env.warp(5).await;
    l.env.send(&[execute_ix(&l, &fx, trader.pubkey(), fx.trader_usdc, perps::SIDE_LONG)], &[&keeper]).await.unwrap();
    edit::<perps::Position>(&mut l.env, fx.position, |p| p.entry_price_q64 *= 3).await; // deep underwater
    l.env.send(&[set_paused_ix(fx.vault, admin.pubkey(), true)], &[&admin]).await.unwrap();
    l.env.warp(1).await;
    l.env.send(&[position_ix(&l, &fx, fx.position, fx.trader_usdc, true)], &[&keeper]).await.unwrap();
    assert_eq!((l.env.get::<perps::Position>(fx.position).await).size_usd, 0, "liquidated while paused");

    // Resuming reopens deposits.
    l.env.send(&[set_paused_ix(fx.vault, admin.pubkey(), false)], &[&admin]).await.unwrap();
    l.env.warp(1).await;
    l.env.send(&[with_market(deposit_ix(fx.vault, fx.vault_usdc, lp.pubkey(), fx.lp_usdc, USDC), fx.market)], &[&lp]).await.unwrap();
}

#[tokio::test]
async fn f5_insurance_pays_a_profitable_close_before_lps_do() {
    // Close the same winning position twice (fresh markets): once with $5 of
    // insurance, once with none. LPs lose exactly the insurance spent less.
    let mut lp_loss = Vec::new();
    let mut spent_seen = 0;
    for insurance in [0u64, 5 * USDC] {
        let (mut l, fx) = perps_market().await;
        let trader = l.trader.insecure_clone();
        let (sponsor, keeper) = (fx.sponsor.insecure_clone(), fx.keeper.insecure_clone());
        if insurance > 0 {
            mint_usdc(&mut l.env, fx.vault_usdc, insurance).await;
            edit::<perps::Market>(&mut l.env, fx.market, |m| m.insurance += insurance).await;
            edit::<perps::Vault>(&mut l.env, fx.vault, |v| v.reserved += insurance).await;
        }
        assert_reserved_consistent(&mut l, &fx).await;
        // Make the long a winner: entry at half the price, so about +$8 on $8.
        edit::<perps::Position>(&mut l.env, fx.position, |p| p.entry_price_q64 /= 2).await;
        l.env.warp(1).await;
        l.env.send(&[order_ix(&l, &fx, trader.pubkey(), fx.trader_usdc, perps::SIDE_LONG, perps::ORDER_CLOSE, 0, 0)], &[&trader, &sponsor]).await.unwrap();
        l.env.warp(5).await;
        let (lp0, pos): (u64, perps::Position) = {
            let v: perps::Vault = l.env.get(fx.vault).await;
            let b = l.env.token_balance(fx.vault_usdc).await;
            (perps::lp_assets(&v, b), l.env.get(fx.position).await)
        };
        let m0: perps::Market = l.env.get(fx.market).await;
        let t0 = l.env.token_balance(fx.trader_usdc).await;
        l.env.send(&[execute_ix(&l, &fx, trader.pubkey(), fx.trader_usdc, perps::SIDE_LONG)], &[&keeper]).await.unwrap();
        let payout = l.env.token_balance(fx.trader_usdc).await - t0;
        let fee = 24_000u64; // 0.30% of $8
        let realized = payout as i128 + fee as i128 - pos.collateral as i128;
        assert!(realized > 7 * USDC as i128, "a real win: {realized}");
        let (lp1, m1) = {
            let v: perps::Vault = l.env.get(fx.vault).await;
            let b = l.env.token_balance(fx.vault_usdc).await;
            (perps::lp_assets(&v, b), l.env.get::<perps::Market>(fx.market).await)
        };
        let spent = (m0.insurance + 2_400) as i128 - m1.insurance as i128; // 2,400 = the close fee's insurance cut
        assert_eq!(m1.trader_net_pnl, m0.trader_net_pnl + realized - spent, "net profit is net of insurance spent");
        if insurance > 0 {
            assert_eq!(m1.insurance, 0, "all of it went before any LP money");
            assert_eq!(spent, (insurance + 4_800) as i128);
            spent_seen = spent;
        } else {
            assert_eq!(spent, 4_800, "the open fee's and the close fee's insurance cuts, applied at once");
        }
        // LP assets: +60% of the fee, minus the winnings, plus insurance spent.
        assert_eq!(lp1 as i128 - lp0 as i128, 14_400 - (realized - spent));
        assert_reserved_consistent(&mut l, &fx).await;
        lp_loss.push((realized, spent));
    }
    assert!(spent_seen > 5 * USDC as i128 && lp_loss[1].1 > lp_loss[0].1);
}

// --- F10: ADL ---------------------------------------------------------------------

async fn into_adl(l: &mut Launched, fx: &PerpsFx, net_pnl: i128) {
    edit::<perps::Market>(&mut l.env, fx.market, |m| {
        m.trader_net_pnl = net_pnl;
        m.reduce_only = true;
        m.adl_mode = true;
    })
    .await;
}

#[tokio::test]
async fn f10_adl_mode_clears_once_the_market_recovers_and_not_before() {
    let (mut l, fx) = perps_market().await;
    let (admin, lp, keeper) = (l.env.authority.insecure_clone(), fx.lp.insecure_clone(), fx.keeper.insecure_clone());
    // Budget is 0.25% of ~$10,000 = $25. Net trader profit of $24: still in ADL, above 80% of the budget.
    into_adl(&mut l, &fx, 24 * USDC as i128).await;
    // The position is profitable at the mark; with the budget spent that is what ADL closes. Make it not so
    // here (loss), so a call that does nothing can't be mistaken for one that closes it.
    edit::<perps::Position>(&mut l.env, fx.position, |p| p.entry_price_q64 *= 2).await;
    let adl = position_ix(&l, &fx, fx.position, fx.trader_usdc, false);
    l.env.warp(1).await;
    let err = l.env.send(&[adl.clone()], &[&keeper]).await.unwrap_err();
    assert_eq!(custom_error(err), perr(perps::PerpsError::NotProfitable), "no profitable target, still in ADL mode");
    assert!((l.env.get::<perps::Market>(fx.market).await).adl_mode);

    // LPs deposit: the budget grows ($40,000 more, budget $125), $24 is now under 80% of it.
    let big = l.env.usdc_account(&admin.pubkey(), 40_000 * USDC).await;
    l.env.send(&[with_market(deposit_ix(fx.vault, fx.vault_usdc, admin.pubkey(), big, 40_000 * USDC), fx.market)], &[&admin]).await.unwrap();
    l.env.warp(1).await;
    l.env.send(&[adl.clone()], &[&keeper]).await.unwrap();
    let m: perps::Market = l.env.get(fx.market).await;
    assert!(!m.adl_mode, "ADL mode cleared");
    assert!(m.reduce_only, "still reduce-only until the admin lifts it");
    assert_eq!((l.env.get::<perps::Position>(fx.position).await).size_usd, 8 * USDC, "nobody was deleveraged by the clearing call");
    l.env.warp(1).await;
    let err = l.env.send(&[adl], &[&keeper]).await.unwrap_err();
    assert_eq!(custom_error(err), perr(perps::PerpsError::NotAdl));

    // The admin reopens the market.
    l.env.send(&[Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::AdminMarket { authority: admin.pubkey(), vault: fx.vault, market: fx.market, curve: l.curve }.to_account_metas(None),
        data: perps::instruction::SetMarketLimits { oi_cap_override: 0, reduce_only: false }.data(),
    }], &[&admin]).await.unwrap();
    assert!(!(l.env.get::<perps::Market>(fx.market).await).reduce_only);

    // Hysteresis: between 80% and 100% of the budget a market that is in ADL stays there.
    let _ = lp;
    into_adl(&mut l, &fx, 110 * USDC as i128).await; // budget is ~$125: 88%
    edit::<perps::Position>(&mut l.env, fx.position, |p| p.entry_price_q64 /= 3).await; // winning again
    l.env.warp(1).await;
    // (ADL call itself closes the winner here; the mode stays on.)
    let adl = position_ix(&l, &fx, fx.position, fx.trader_usdc, false);
    l.env.send(&[adl], &[&keeper]).await.unwrap();
    assert!((l.env.get::<perps::Market>(fx.market).await).adl_mode, "88% of budget: still ADL");
}

#[tokio::test]
async fn f10_adl_rejects_a_target_when_a_higher_profit_ratio_position_is_passed() {
    let (mut l, fx) = perps_market().await;
    let (keeper, sponsor) = (fx.keeper.insecure_clone(), fx.sponsor.insecure_clone());
    // A second trader opens a short in the same market (keeps the net exposure inside the skew cap).
    let t2 = Keypair::new();
    l.env.fund(t2.pubkey(), SOL).await;
    let t2_usdc = l.env.usdc_account(&t2.pubkey(), 100 * USDC).await;
    l.env.warp(1).await;
    l.env.send(&[order_ix(&l, &fx, t2.pubkey(), t2_usdc, perps::SIDE_SHORT, perps::ORDER_INCREASE, 4 * USDC, 6 * USDC)], &[&t2, &sponsor]).await.unwrap();
    l.env.warp(5).await;
    l.env.send(&[execute_ix(&l, &fx, t2.pubkey(), t2_usdc, perps::SIDE_SHORT)], &[&keeper]).await.unwrap();
    let p2 = pda_position(&t2.pubkey(), &fx.market, perps::SIDE_SHORT);
    // Both winning: the first (trader) by far more per unit of collateral.
    edit::<perps::Position>(&mut l.env, fx.position, |p| p.entry_price_q64 /= 2).await; // ~+$8 on ~$4.3
    edit::<perps::Position>(&mut l.env, p2, |p| p.entry_price_q64 = p.entry_price_q64 * 125 / 100).await; // short, ~+$1.2 on ~$4
    into_adl(&mut l, &fx, 30 * USDC as i128).await; // over the $25 budget

    let mut low = position_ix(&l, &fx, p2, t2_usdc, false);
    low.accounts.push(solana_sdk::instruction::AccountMeta::new_readonly(fx.position, false));
    l.env.warp(1).await;
    let err = l.env.send(&[low], &[&keeper]).await.unwrap_err();
    assert_eq!(custom_error(err), perr(perps::PerpsError::AdlWrongTarget), "a better target was passed");
    assert_eq!((l.env.get::<perps::Position>(p2).await).size_usd, 6 * USDC);

    // The right order: highest ratio first, with the other passed as evidence.
    let mut high = position_ix(&l, &fx, fx.position, fx.trader_usdc, false);
    high.accounts.push(solana_sdk::instruction::AccountMeta::new_readonly(p2, false));
    let before = l.env.token_balance(fx.trader_usdc).await;
    l.env.warp(1).await;
    l.env.send(&[high], &[&keeper]).await.unwrap();
    assert_eq!((l.env.get::<perps::Position>(fx.position).await).size_usd, 0, "target deleveraged");
    assert!(l.env.token_balance(fx.trader_usdc).await > before + 7 * USDC, "paid at the mark with its profit, no fee");
    // A passed account that isn't a position of this program is refused.
    let mut junk = position_ix(&l, &fx, p2, t2_usdc, false);
    junk.accounts.push(solana_sdk::instruction::AccountMeta::new_readonly(fx.vault, false));
    l.env.warp(1).await;
    assert!(l.env.send(&[junk], &[&keeper]).await.is_err());
}

#[tokio::test]
async fn resize_withdrawal_grows_an_old_request_and_it_is_paid_at_the_current_price() {
    let (mut l, fx) = perps_market().await;
    let lp = fx.lp.insecure_clone();
    let shares = (l.env.get::<perps::LpAccount>(fx.lp_acc).await).shares / 2;
    l.env.send(&[request_withdrawal_ix(fx.vault, fx.vault_usdc, lp.pubkey(), shares)], &[&lp]).await.unwrap();
    let request = pda_withdrawal(&lp.pubkey());
    let payer = l.env.ctx.payer.pubkey();
    let resize = |key: Pubkey| Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::ResizeWithdrawal { payer, request: key, system_program: system_program::ID }.to_account_metas(None),
        data: perps::instruction::ResizeWithdrawal {}.data(),
    };
    // No-op on a current-size request.
    let len = l.env.ctx.banks_client.get_account(request).await.unwrap().unwrap().data.len();
    assert_eq!(len, 81);
    l.env.send(&[resize(request)], &[]).await.unwrap();
    // Old layout: 16 bytes shorter. It can't be read until resized. (No slot warps after the
    // shrink: it destroys lamports, which a warp's bank hash check would trip over.)
    l.env.advance_clock(perps::WITHDRAW_DELAY_SECONDS + 1).await;
    l.env.warp(2).await;
    l.env.shrink_account(request, 24).await;
    let done = with_market(complete_withdrawal_ix(fx.vault, fx.vault_usdc, lp.pubkey(), fx.lp_usdc), fx.market);
    assert!(l.env.send(&[done.clone()], &[&lp]).await.is_err(), "old-size request fails to load");
    // Only this program's withdrawal requests can be resized.
    assert!(l.env.send(&[resize(fx.market)], &[]).await.is_err());
    l.env.send(&[resize(request)], &[]).await.unwrap();
    let r: perps::WithdrawalRequest = l.env.get(request).await;
    assert_eq!((r.shares, r.request_assets, r.request_total_shares), (shares, 0, 0), "no recorded price");
    mint_usdc(&mut l.env, fx.vault_usdc, 5_000 * USDC).await; // a gain after the request still counts: there is no recorded price
    let now_value = lp_value_of(&mut l, &fx, shares).await;
    let before = l.env.token_balance(fx.lp_usdc).await;
    // A different message (extra 1-lamport transfer) so the bank doesn't see the failed attempt again.
    let tweak = system_instruction::transfer(&payer, &lp.pubkey(), 1);
    l.env.send(&[done, tweak], &[&lp]).await.unwrap();
    assert_eq!(l.env.token_balance(fx.lp_usdc).await - before, now_value);
}


// --- Hardening: OI cap sized from LP capital --------------------------------------

/// Sets the vault's LP assets to exactly `target` by raising `reserved` (no USDC moves).
async fn set_lp_assets(l: &mut Launched, fx: &PerpsFx, target: u64) {
    let bal = l.env.token_balance(fx.vault_usdc).await;
    edit::<perps::Vault>(&mut l.env, fx.vault, |v| v.reserved = bal - v.trader_collateral - target).await;
}

async fn second_trader(l: &mut Launched, fx: &PerpsFx, side: u8) -> (Keypair, Pubkey) {
    let t = Keypair::new();
    l.env.fund(t.pubkey(), SOL).await;
    let usdc = l.env.usdc_account(&t.pubkey(), 100 * USDC).await;
    let _ = (fx, side);
    (t, usdc)
}

#[tokio::test]
async fn hardening_oi_cap_follows_lp_capital_not_just_pool_reserve() {
    // Same market, same $8 order from a second trader. With $10,000 of LP assets it fills (control);
    // with $100 the LP-based cap ($5 per side) refuses it, although the pool-based cap ($45) would not.
    for (lp_assets, should_fill) in [(10_000 * USDC, true), (100 * USDC, false)] {
        let (mut l, fx) = perps_market().await;
        let (sponsor, keeper) = (fx.sponsor.insecure_clone(), fx.keeper.insecure_clone());
        let (t2, t2_usdc) = second_trader(&mut l, &fx, perps::SIDE_SHORT).await;
        set_lp_assets(&mut l, &fx, lp_assets).await;
        l.env.warp(1).await;
        l.env.send(&[order_ix(&l, &fx, t2.pubkey(), t2_usdc, perps::SIDE_SHORT, perps::ORDER_INCREASE, 4_300_000, 8 * USDC)], &[&t2, &sponsor]).await.unwrap();
        l.env.warp(5).await;
        let res = l.env.send(&[execute_ix(&l, &fx, t2.pubkey(), t2_usdc, perps::SIDE_SHORT)], &[&keeper]).await;
        if should_fill {
            res.unwrap();
            assert_eq!((l.env.get::<perps::Position>(pda_position(&t2.pubkey(), &fx.market, perps::SIDE_SHORT)).await).size_usd, 8 * USDC);
        } else {
            assert_eq!(custom_error(res.unwrap_err()), perr(perps::PerpsError::AccountCap), "20% of the LP-based cap is $1");
            let m: perps::Market = l.env.get(fx.market).await;
            assert_eq!(m.oi_short, 0, "nothing was opened");
        }
    }
}

#[tokio::test]
async fn hardening_oi_cap_refuses_everything_once_lp_assets_are_gone() {
    let (mut l, fx) = perps_market().await;
    let (sponsor, keeper) = (fx.sponsor.insecure_clone(), fx.keeper.insecure_clone());
    let (t2, t2_usdc) = second_trader(&mut l, &fx, perps::SIDE_SHORT).await;
    set_lp_assets(&mut l, &fx, 0).await;
    l.env.warp(1).await;
    l.env.send(&[order_ix(&l, &fx, t2.pubkey(), t2_usdc, perps::SIDE_SHORT, perps::ORDER_INCREASE, 4 * USDC, 1 * USDC)], &[&t2, &sponsor]).await.unwrap();
    l.env.warp(5).await;
    let err = l.env.send(&[execute_ix(&l, &fx, t2.pubkey(), t2_usdc, perps::SIDE_SHORT)], &[&keeper]).await.unwrap_err();
    assert_eq!(custom_error(err), perr(perps::PerpsError::OiCap));
}

// --- Hardening: unrealised trader profit in LP NAV ----------------------------------

/// Makes the fixture's $8 long a +$8 winner consistently: entry halved and the market's
/// size/entry aggregate doubled with it (what an on-chain price doubling would have produced).
async fn make_winner(l: &mut Launched, fx: &PerpsFx) {
    edit::<perps::Position>(&mut l.env, fx.position, |p| p.entry_price_q64 /= 2).await;
    edit::<perps::Market>(&mut l.env, fx.market, |m| m.units_long *= 2).await;
}

#[tokio::test]
async fn hardening_lp_share_price_includes_unrealised_trader_profit() {
    let (mut l, fx) = perps_market().await;
    let (admin, keeper, trader) = (l.env.authority.insecure_clone(), fx.keeper.insecure_clone(), l.trader.insecure_clone());
    let m0: perps::Market = l.env.get(fx.market).await;
    assert_eq!((m0.open_positions, m0.oi_long, m0.upnl_snap), (1, 8 * USDC, 0));
    assert!(m0.units_long > 0);
    let v0: perps::Vault = l.env.get(fx.vault).await;
    assert_eq!((v0.net_oi_total, v0.unrealised_profit), (8 * USDC, 0));
    let nav_before = lp_value_of(&mut l, &fx, 1_000_000_000).await;

    make_winner(&mut l, &fx).await;
    // Nothing is touched yet: the snapshot is stale, the NAV unchanged.
    assert_eq!(lp_value_of(&mut l, &fx, 1_000_000_000).await, nav_before);
    l.env.warp(1).await;
    l.env.send(&[crank_ix(&fx, l.curve)], &[]).await.unwrap();
    let (v1, m1): (perps::Vault, perps::Market) = (l.env.get(fx.vault).await, l.env.get(fx.market).await);
    assert_eq!(v1.unrealised_profit, m1.upnl_snap);
    assert!(m1.upnl_snap > 6 * USDC && m1.upnl_snap <= 8 * USDC, "about +$8 less insurance: {}", m1.upnl_snap);
    let nav_after = lp_value_of(&mut l, &fx, 1_000_000_000).await;
    assert!(nav_after < nav_before, "LP value per share fell by the winner's unrealised profit");
    let bal = l.env.token_balance(fx.vault_usdc).await;
    assert_eq!(perps::lp_assets(&v0, bal) - perps::lp_assets(&v1, bal), v1.unrealised_profit);

    // A depositor now enters at the lower NAV: more shares per dollar than before the winner existed.
    let big = l.env.usdc_account(&admin.pubkey(), 1_000 * USDC).await;
    l.env.send(&[with_market(deposit_ix(fx.vault, fx.vault_usdc, admin.pubkey(), big, 1_000 * USDC), fx.market)], &[&admin]).await.unwrap();
    let minted = (l.env.get::<perps::Vault>(fx.vault).await).total_shares - v1.total_shares;
    let fair_before = 1_000 * USDC as u128 * (v0.total_shares as u128 + perps::VIRTUAL_SHARES) / (perps::lp_assets(&v0, bal) as u128 + perps::VIRTUAL_ASSETS);
    assert!(minted as u128 > fair_before, "shares minted {minted} > {fair_before}: the depositor does not get the winner's profit for free");

    // Closing realises it: the snapshot and the aggregates go back to zero.
    l.env.warp(1).await;
    l.env.send(&[order_ix(&l, &fx, trader.pubkey(), fx.trader_usdc, perps::SIDE_LONG, perps::ORDER_CLOSE, 0, 0)], &[&trader, &fx.sponsor.insecure_clone()]).await.unwrap();
    l.env.warp(5).await;
    l.env.send(&[execute_ix(&l, &fx, trader.pubkey(), fx.trader_usdc, perps::SIDE_LONG)], &[&keeper]).await.unwrap();
    let (v2, m2): (perps::Vault, perps::Market) = (l.env.get(fx.vault).await, l.env.get(fx.market).await);
    assert_eq!((v2.unrealised_profit, v2.net_oi_total, m2.upnl_snap, m2.open_positions, m2.units_long, m2.oi_long), (0, 0, 0, 0, 0, 0));
}

// --- Hardening: LP withdrawals and opens respect open interest ---------------------

#[tokio::test]
async fn hardening_lp_cannot_withdraw_the_capital_behind_open_interest() {
    let (mut l, fx) = perps_market().await; // $8 net long open, LP assets about $10,000
    let lp = fx.lp.insecure_clone();
    let all = (l.env.get::<perps::LpAccount>(fx.lp_acc).await).shares;
    // (fuzz scenario s3: the only LP withdraws 100% with open interest.)
    l.env.send(&[request_withdrawal_ix(fx.vault, fx.vault_usdc, lp.pubkey(), all)], &[&lp]).await.unwrap();
    l.env.advance_clock(perps::WITHDRAW_DELAY_SECONDS + 1).await;
    l.env.warp(2).await;
    let err = l.env.send(&[with_market(complete_withdrawal_ix(fx.vault, fx.vault_usdc, lp.pubkey(), fx.lp_usdc), fx.market)], &[&lp]).await.unwrap_err();
    assert_eq!(custom_error(err), perr(perps::PerpsError::OiUtilization));
    assert_eq!((l.env.get::<perps::Vault>(fx.vault).await).total_shares, all, "nothing left the vault");

    // F1: a part that would leave about $20 passes the vault-wide net limit ($8 of net OI needs >= $16)
    // but not the open-time cap: the $8 long side needs GROSS_CAP_MULT x 5% of the LP assets left, so
    // >= $80. Refused too.
    l.env.send(&[cancel_withdrawal_ix(lp.pubkey())], &[&lp]).await.unwrap();
    l.env.advance_clock(perps::WITHDRAWAL_RECANCEL_COOLDOWN + 1).await;
    let part = all - all / 500; // leaves about $20
    l.env.send(&[request_withdrawal_ix(fx.vault, fx.vault_usdc, lp.pubkey(), part)], &[&lp]).await.unwrap();
    l.env.advance_clock(perps::WITHDRAW_DELAY_SECONDS + 1).await;
    l.env.warp(2).await;
    let err = l.env.send(&[with_market(complete_withdrawal_ix(fx.vault, fx.vault_usdc, lp.pubkey(), fx.lp_usdc), fx.market)], &[&lp]).await.unwrap_err();
    assert_eq!(custom_error(err), perr(perps::PerpsError::OiUtilization));

    // Cancel and ask for a part that leaves enough LP capital (about $200): it pays.
    l.env.send(&[cancel_withdrawal_ix(lp.pubkey())], &[&lp]).await.unwrap();
    l.env.advance_clock(perps::WITHDRAWAL_RECANCEL_COOLDOWN + 1).await;
    let part = all - all / 50; // leaves about $200
    l.env.send(&[request_withdrawal_ix(fx.vault, fx.vault_usdc, lp.pubkey(), part)], &[&lp]).await.unwrap();
    l.env.advance_clock(perps::WITHDRAW_DELAY_SECONDS + 1).await;
    l.env.warp(2).await;
    let before = l.env.token_balance(fx.lp_usdc).await;
    l.env.send(&[with_market(complete_withdrawal_ix(fx.vault, fx.vault_usdc, lp.pubkey(), fx.lp_usdc), fx.market)], &[&lp]).await.unwrap();
    assert!(l.env.token_balance(fx.lp_usdc).await - before > 9_700 * USDC);
}

#[tokio::test]
async fn hardening_opens_that_add_net_exposure_stop_at_the_vault_wide_limit() {
    let (mut l, fx) = perps_market().await;
    let (sponsor, keeper) = (fx.sponsor.insecure_clone(), fx.keeper.insecure_clone());
    // Pretend other markets already carry $5,000 of net OI against ~$10,000 of LP assets (exactly 50%).
    edit::<perps::Vault>(&mut l.env, fx.vault, |v| v.net_oi_total = 5_000 * USDC).await;
    // A second long adds net exposure: refused. A short reduces it: allowed.
    for (side, ok) in [(perps::SIDE_LONG, false), (perps::SIDE_SHORT, true)] {
        let (t, usdc) = second_trader(&mut l, &fx, side).await;
        l.env.warp(1).await;
        l.env.send(&[order_ix(&l, &fx, t.pubkey(), usdc, side, perps::ORDER_INCREASE, 1_100_000, 2 * USDC)], &[&t, &sponsor]).await.unwrap();
        l.env.warp(5).await;
        let res = l.env.send(&[execute_ix(&l, &fx, t.pubkey(), usdc, side)], &[&keeper]).await;
        if ok {
            res.unwrap();
        } else {
            assert_eq!(custom_error(res.unwrap_err()), perr(perps::PerpsError::OiUtilization));
        }
    }
}

// --- Hardening: ADL fills at the worse of mark and spot ----------------------------

#[tokio::test]
async fn hardening_adl_fills_at_the_worse_of_mark_and_spot_not_the_raw_mark() {
    // Fuzz finding: in ADL mode a winning long could exit at a stale mark above spot (no worse-of, no delay).
    let mut payouts = Vec::new();
    for dump_spot in [false, true] {
        let (mut l, fx) = perps_market().await;
        let (keeper, trader) = (fx.keeper.insecure_clone(), l.trader.insecure_clone());
        make_winner(&mut l, &fx).await;
        into_adl(&mut l, &fx, 30 * USDC as i128).await; // over the $25 budget
        if dump_spot {
            // The curve's spot falls well below its (5-minute) TWAP, so below the mark.
            let tokens = l.env.token_balance(get_associated_token_address(&trader.pubkey(), &l.mint)).await / 2;
            l.env.warp(1).await;
            let ix = (l.sell_ix)(tokens);
            l.env.send(&[ix], &[&trader]).await.unwrap();
        }
        let c: launch::Curve = l.env.get(l.curve).await;
        let pos: perps::Position = l.env.get(fx.position).await;
        let before = l.env.token_balance(fx.trader_usdc).await;
        l.env.warp(1).await;
        l.env.send(&[position_ix(&l, &fx, fx.position, fx.trader_usdc, false)], &[&keeper]).await.unwrap();
        let payout = l.env.token_balance(fx.trader_usdc).await - before;
        if dump_spot {
            // equity at spot: collateral + size * (spot - entry) / entry
            let pnl_at_spot = (pos.size_usd as i128) * (c.last_price_q64 as i128 - pos.entry_price_q64 as i128) / pos.entry_price_q64 as i128;
            let expect = pos.collateral as i128 + pnl_at_spot;
            assert!((payout as i128 - expect).abs() < 20_000, "paid at spot: {payout} vs {expect}");
        }
        payouts.push(payout);
    }
    assert!(payouts[1] + USDC / 2 < payouts[0], "dumped spot pays less than the stale mark would have: {payouts:?}");
}

// --- Hardening: ADL must prove its ordering -----------------------------------------

#[tokio::test]
async fn hardening_adl_requires_every_other_open_position_to_prove_the_ranking() {
    let (mut l, fx) = perps_market().await; // trader: $8 long
    let (keeper, sponsor) = (fx.keeper.insecure_clone(), fx.sponsor.insecure_clone());
    let t2 = Keypair::new();
    let t3 = Keypair::new();
    for (t, side, coll, size) in [(&t2, perps::SIDE_SHORT, 4 * USDC, 6 * USDC), (&t3, perps::SIDE_LONG, 1_100_000, 2 * USDC)] {
        l.env.fund(t.pubkey(), SOL).await;
        let usdc = l.env.usdc_account(&t.pubkey(), 100 * USDC).await;
        l.env.warp(1).await;
        l.env.send(&[order_ix(&l, &fx, t.pubkey(), usdc, side, perps::ORDER_INCREASE, coll, size)], &[t, &sponsor]).await.unwrap();
        l.env.warp(5).await;
        l.env.send(&[execute_ix(&l, &fx, t.pubkey(), usdc, side)], &[&keeper]).await.unwrap();
    }
    let (p1, p2, p3) = (fx.position, pda_position(&t2.pubkey(), &fx.market, perps::SIDE_SHORT), pda_position(&t3.pubkey(), &fx.market, perps::SIDE_LONG));
    let m: perps::Market = l.env.get(fx.market).await;
    assert_eq!(m.open_positions, 3);
    // Profit ratios: p1 (about +$8 on $4.3) > p2 (about +$1.2 on $4) > p3 (about +$0.2 on $1.1).
    edit::<perps::Position>(&mut l.env, p1, |p| p.entry_price_q64 /= 2).await;
    edit::<perps::Position>(&mut l.env, p2, |p| p.entry_price_q64 = p.entry_price_q64 * 125 / 100).await;
    edit::<perps::Position>(&mut l.env, p3, |p| p.entry_price_q64 = p.entry_price_q64 * 9 / 10).await;
    into_adl(&mut l, &fx, 30 * USDC as i128).await;

    let usdc2 = get_associated_token_address(&t2.pubkey(), &l.env.usdc_mint.pubkey());
    let usdc3 = get_associated_token_address(&t3.pubkey(), &l.env.usdc_mint.pubkey());
    // The fuzz case: the lowest-ratio target with NO others passed used to succeed.
    assert_eq!(send_adl(&mut l, &fx, p3, usdc3, &[], &keeper).await.unwrap_err(), perr(perps::PerpsError::AdlIncomplete));
    // The best target with only one of the two others passed: incomplete.
    assert_eq!(send_adl(&mut l, &fx, p1, fx.trader_usdc, &[p2], &keeper).await.unwrap_err(), perr(perps::PerpsError::AdlIncomplete));
    // Everyone passed, but a better target exists.
    assert_eq!(send_adl(&mut l, &fx, p3, usdc3, &[p1, p2], &keeper).await.unwrap_err(), perr(perps::PerpsError::AdlWrongTarget));
    assert_eq!(send_adl(&mut l, &fx, p2, usdc2, &[p3, p1], &keeper).await.unwrap_err(), perr(perps::PerpsError::AdlWrongTarget));
    // Padding with a duplicate (or the target itself) to fake completeness is refused.
    assert_eq!(send_adl(&mut l, &fx, p1, fx.trader_usdc, &[p2, p2], &keeper).await.unwrap_err(), perr(perps::PerpsError::AdlWrongTarget));
    assert_eq!(send_adl(&mut l, &fx, p1, fx.trader_usdc, &[p1, p2], &keeper).await.unwrap_err(), perr(perps::PerpsError::AdlWrongTarget));
    assert_eq!((l.env.get::<perps::Market>(fx.market).await).open_positions, 3, "nothing was deleveraged");
    // The right target with the full set goes through, and the count follows.
    send_adl(&mut l, &fx, p1, fx.trader_usdc, &[p3, p2], &keeper).await.unwrap();
    assert_eq!((l.env.get::<perps::Market>(fx.market).await).open_positions, 2);
    // Next: p2 is best of two; only the single remaining other is required.
    assert_eq!(send_adl(&mut l, &fx, p2, usdc2, &[], &keeper).await.unwrap_err(), perr(perps::PerpsError::AdlIncomplete));
    send_adl(&mut l, &fx, p2, usdc2, &[p3], &keeper).await.unwrap();
    // The last position: nothing to compare against.
    send_adl(&mut l, &fx, p3, usdc3, &[], &keeper).await.unwrap();
    let (m, v): (perps::Market, perps::Vault) = (l.env.get(fx.market).await, l.env.get(fx.vault).await);
    assert_eq!((m.open_positions, m.oi_long, m.oi_short, v.net_oi_total), (0, 0, 0, 0));
}

fn adl_ix(l: &Launched, fx: &PerpsFx, pos: Pubkey, owner_usdc: Pubkey, others: &[Pubkey]) -> Instruction {
    let mut ix = position_ix(l, fx, pos, owner_usdc, false);
    ix.accounts.extend(others.iter().map(|k| solana_sdk::instruction::AccountMeta::new_readonly(*k, false)));
    ix
}

async fn send_adl(l: &mut Launched, fx: &PerpsFx, pos: Pubkey, owner_usdc: Pubkey, others: &[Pubkey], keeper: &Keypair) -> Result<(), u32> {
    let ix = adl_ix(l, fx, pos, owner_usdc, others);
    l.env.warp(1).await;
    l.env.send(&[ix], &[keeper]).await.map_err(custom_error)
}

// --- Hardening: liquidation sees a fast crash (bounded) ------------------------------

/// Dumps half the trader's tokens on the curve: spot falls far below the lagging TWAP mark.
async fn dump_spot(l: &mut Launched, divisor: u64) -> u128 {
    let trader = l.trader.insecure_clone();
    let tokens = l.env.token_balance(get_associated_token_address(&trader.pubkey(), &l.mint)).await / divisor;
    l.env.warp(1).await;
    let ix = (l.sell_ix)(tokens);
    l.env.send(&[ix], &[&trader]).await.unwrap();
    (l.env.get::<launch::Curve>(l.curve).await).last_price_q64
}

async fn set_position_collateral(l: &mut Launched, fx: &PerpsFx, collateral: u64) {
    let old = (l.env.get::<perps::Position>(fx.position).await).collateral;
    edit::<perps::Position>(&mut l.env, fx.position, |p| p.collateral = collateral).await;
    edit::<perps::Vault>(&mut l.env, fx.vault, |v| v.trader_collateral = v.trader_collateral - old + collateral).await;
}

#[tokio::test]
async fn hardening_same_slot_spot_move_cannot_liquidate_a_healthy_position() {
    let healthy = perr(perps::PerpsError::Healthy);
    // Maintenance on the $8 Tier 0 long is 20% = $1.60. Equity $1.80 at the mark: healthy.
    let (mut l, fx) = perps_market().await;
    let keeper = fx.keeper.insecure_clone();
    let trader = l.trader.insecure_clone();
    set_position_collateral(&mut l, &fx, 1_800_000).await;
    l.env.warp(1).await;
    let liq = position_ix(&l, &fx, fx.position, fx.trader_usdc, true);
    assert_eq!(custom_error(l.env.send(&[liq.clone()], &[&keeper]).await.unwrap_err()), healthy, "control: healthy at the mark");

    // The attack: dump the token on the curve and liquidate in the SAME transaction (swap, liquidate; the swap back would follow).
    let entry = (l.env.get::<perps::Position>(fx.position).await).entry_price_q64;
    let tokens = l.env.token_balance(get_associated_token_address(&trader.pubkey(), &l.mint)).await;
    l.env.warp(1).await;
    let dump = (l.sell_ix)(tokens);
    let err = l.env.send(&[dump, liq.clone()], &[&trader, &keeper]).await.unwrap_err();
    assert_eq!(custom_error(err), healthy, "a same-transaction spot dump cannot make a healthy position liquidatable");
    assert_eq!((l.env.get::<perps::Position>(fx.position).await).size_usd, 8 * USDC);

    // Same with the dump already landed earlier in the slot, however deep it is (spot far under entry).
    let spot = dump_spot(&mut l, 1).await;
    assert!(spot < entry / 10 * 9, "spot is more than 10% below entry: {spot} vs {entry}");
    let err = l.env.send(&[liq], &[&keeper]).await.unwrap_err();
    assert_eq!(custom_error(err), healthy, "the mark, not spot, decides");

    // Control: a position that really is under water at the mark is still liquidated.
    let (mut l, fx) = perps_market().await;
    let keeper = fx.keeper.insecure_clone();
    set_position_collateral(&mut l, &fx, 1_000_000).await;
    l.env.warp(1).await;
    l.env.send(&[position_ix(&l, &fx, fx.position, fx.trader_usdc, true)], &[&keeper]).await.unwrap();
    assert_eq!((l.env.get::<perps::Position>(fx.position).await).size_usd, 0);
}

// --- Hardening: LP pricing needs fresh unrealised-profit snapshots -----------------

#[tokio::test]
async fn hardening_stale_upnl_snapshot_blocks_lp_deposit_and_withdrawal_completion() {
    let (mut l, fx) = perps_market().await; // $8 long open: market.upnl_slot was set by the fill
    let (admin, lp) = (l.env.authority.insecure_clone(), fx.lp.insecure_clone());
    let (stale, bad) = (perr(perps::PerpsError::StaleSnapshot), perr(perps::PerpsError::BadMarketAccount));
    let (v0, m0): (perps::Vault, perps::Market) = (l.env.get(fx.vault).await, l.env.get(fx.market).await);
    assert_eq!((v0.oi_markets, m0.oi_counted), (1, true));
    let big = l.env.usdc_account(&admin.pubkey(), 3_000 * USDC).await;
    let dep = |markets: &[Pubkey]| {
        let mut ix = deposit_ix(fx.vault, fx.vault_usdc, admin.pubkey(), big, 100 * USDC);
        for m in markets { ix = with_market(ix, *m); }
        ix
    };

    // Without a checkpoint and without markets there is nothing to price off; with markets the caller
    // must name every market with open interest, once each, and only markets.
    l.env.warp(1).await;
    assert_eq!(custom_error(l.env.send(&[dep(&[])], &[&admin]).await.unwrap_err()), perr(perps::PerpsError::StaleCheckpoint), "no checkpoint, no markets");
    l.env.warp(1).await;
    assert_eq!(custom_error(l.env.send(&[dep(&[fx.market, fx.market])], &[&admin]).await.unwrap_err()), bad, "same market twice");
    l.env.warp(1).await;
    assert_eq!(custom_error(l.env.send(&[dep(&[fx.vault])], &[&admin]).await.unwrap_err()), bad, "not a market");
    l.env.warp(1).await;
    l.env.send(&[dep(&[fx.market])], &[&admin]).await.unwrap(); // fresh: allowed

    // The market moves in the traders' favour while the keeper is down: nothing refreshes the snapshot.
    make_winner(&mut l, &fx).await;
    let part = (l.env.get::<perps::LpAccount>(fx.lp_acc).await).shares / 100;
    l.env.send(&[request_withdrawal_ix(fx.vault, fx.vault_usdc, lp.pubkey(), part)], &[&lp]).await.unwrap(); // the request itself is not gated
    l.env.advance_clock(perps::WITHDRAW_DELAY_SECONDS + 1).await;
    l.env.warp(perps::UPNL_MAX_AGE_SLOTS + 50).await;
    let nav_stale = lp_value_of(&mut l, &fx, 1_000_000_000).await;
    let err = l.env.send(&[dep(&[fx.market])], &[&admin]).await.unwrap_err();
    assert_eq!(custom_error(err), stale, "a deposit would be priced off a snapshot that is more than one window old");
    let done = with_market(complete_withdrawal_ix(fx.vault, fx.vault_usdc, lp.pubkey(), fx.lp_usdc), fx.market);
    assert_eq!(custom_error(l.env.send(&[done.clone()], &[&lp]).await.unwrap_err()), stale, "and so would a withdrawal");

    // A fresh crank makes both possible again, now at the true (lower) NAV.
    l.env.send(&[crank_ix(&fx, l.curve)], &[]).await.unwrap();
    assert!(lp_value_of(&mut l, &fx, 1_000_000_000).await < nav_stale, "the crank brought the winner's profit into the NAV");
    l.env.warp(1).await;
    l.env.send(&[dep(&[fx.market])], &[&admin]).await.unwrap();
    l.env.warp(1).await;
    l.env.send(&[done], &[&lp]).await.unwrap();
}

// --- Hardening: the unrealised-profit checkpoint (LP exits never need every market) ----

/// `checkpoint_upnl` over `groups` of (market, curve) for Tier 0 markets.
fn checkpoint_ix(vault: Pubkey, start: bool, groups: &[(Pubkey, Pubkey)]) -> Instruction {
    let mut accounts = perps::accounts::CheckpointUpnl { vault }.to_account_metas(None);
    for (m, c) in groups {
        accounts.push(solana_sdk::instruction::AccountMeta::new(*m, false));
        accounts.push(solana_sdk::instruction::AccountMeta::new_readonly(*c, false));
    }
    Instruction { program_id: perps::ID, accounts, data: perps::instruction::CheckpointUpnl { start }.data() }
}

/// Copies the market and its curve to `n - 1` new keys (each market with its own curve, as in life), so that
/// `n` markets have open interest, and sets the vault's counter to match. Returns all (market, curve) pairs.
async fn many_markets(l: &mut Launched, fx: &PerpsFx, n: usize) -> Vec<(Pubkey, Pubkey)> {
    let mut out = vec![(fx.market, l.curve)];
    let (market_acc, curve_acc) = (
        l.env.ctx.banks_client.get_account(fx.market).await.unwrap().unwrap(),
        l.env.ctx.banks_client.get_account(l.curve).await.unwrap().unwrap(),
    );
    for _ in 1..n {
        let (mk, ck) = (Pubkey::new_unique(), Pubkey::new_unique());
        let mut m = market_acc.clone();
        let mut mm = perps::Market::try_deserialize(&mut m.data.as_slice()).unwrap();
        mm.curve = ck;
        m.data.clear();
        mm.try_serialize(&mut m.data).unwrap();
        l.env.ctx.set_account(&mk, &solana_sdk::account::AccountSharedData::from(m));
        l.env.ctx.set_account(&ck, &solana_sdk::account::AccountSharedData::from(curve_acc.clone()));
        out.push((mk, ck));
    }
    edit::<perps::Vault>(&mut l.env, fx.vault, |v| v.oi_markets = n as u32).await;
    out
}

async fn send_checkpoint(l: &mut Launched, fx: &PerpsFx, start: bool, groups: &[(Pubkey, Pubkey)]) -> Result<(), u32> {
    l.env.warp(1).await;
    l.env.send(&[checkpoint_ix(fx.vault, start, groups)], &[]).await.map_err(custom_error)
}

#[tokio::test]
async fn checkpoint_lets_lps_exit_with_sixty_markets_open_and_refuses_a_stale_one() {
    let (mut l, fx) = perps_market().await;
    let lp = fx.lp.insecure_clone();
    let markets = many_markets(&mut l, &fx, 60).await;
    let stale = perr(perps::PerpsError::StaleCheckpoint);
    let part = (l.env.get::<perps::LpAccount>(fx.lp_acc).await).shares / 100;
    l.env.send(&[request_withdrawal_ix(fx.vault, fx.vault_usdc, lp.pubkey(), part)], &[&lp]).await.unwrap();
    l.env.advance_clock(perps::WITHDRAW_DELAY_SECONDS + 1).await;
    let done = complete_withdrawal_ix(fx.vault, fx.vault_usdc, lp.pubkey(), fx.lp_usdc);

    // No checkpoint yet: the exit is refused, and nobody has to (or could) pass 60 markets.
    l.env.warp(1).await;
    assert_eq!(custom_error(l.env.send(&[done.clone()], &[&lp]).await.unwrap_err()), stale);

    // Sweep in batches of ten (six transactions). Until the last one lands the exit stays refused.
    for (i, batch) in markets.chunks(10).enumerate() {
        send_checkpoint(&mut l, &fx, i == 0, batch).await.unwrap();
        let v: perps::Vault = l.env.get(fx.vault).await;
        assert_eq!(v.checkpoint_count as usize, (i + 1) * 10);
        if i == 0 || i == 4 {
            assert_eq!(v.upnl_checked_slot, 0);
            l.env.warp(1).await;
            assert_eq!(custom_error(l.env.send(&[done.clone()], &[&lp]).await.unwrap_err()), stale, "sweep incomplete after batch {i}");
        }
    }
    let v: perps::Vault = l.env.get(fx.vault).await;
    assert_eq!((v.upnl_checked_slot, v.oi_markets), (v.checkpoint_epoch_slot, 60));
    for (m, _) in &markets {
        let m: perps::Market = l.env.get(*m).await;
        assert_eq!((m.checkpoint_epoch, m.upnl_slot >= v.checkpoint_epoch_slot), (v.checkpoint_epoch_slot, true));
    }
    l.env.warp(1).await;
    let usdc_before = l.env.token_balance(fx.lp_usdc).await;
    l.env.send(&[done.clone()], &[&lp]).await.unwrap();
    assert!(l.env.token_balance(fx.lp_usdc).await > usdc_before, "the withdrawal was paid");

    // A deposit works under the same checkpoint, with no market passed either.
    let admin = l.env.authority.insecure_clone();
    let big = l.env.usdc_account(&admin.pubkey(), 3_000 * USDC).await;
    l.env.warp(1).await;
    l.env.send(&[deposit_ix(fx.vault, fx.vault_usdc, admin.pubkey(), big, 100 * USDC)], &[&admin]).await.unwrap();
}

#[tokio::test]
async fn checkpoint_older_than_one_window_is_refused_until_a_new_sweep_completes() {
    let (mut l, fx) = perps_market().await;
    let markets = many_markets(&mut l, &fx, 3).await;
    let admin = l.env.authority.insecure_clone();
    let big = l.env.usdc_account(&admin.pubkey(), 3_000 * USDC).await;
    let dep = deposit_ix(fx.vault, fx.vault_usdc, admin.pubkey(), big, 100 * USDC);
    send_checkpoint(&mut l, &fx, true, &markets).await.unwrap();
    let epoch = (l.env.get::<perps::Vault>(fx.vault).await).checkpoint_epoch_slot;
    l.env.warp(1).await;
    l.env.send(&[dep.clone()], &[&admin]).await.unwrap(); // within the window
    l.env.skip_clock_slots(perps::UPNL_MAX_AGE_SLOTS + 50).await;
    assert_eq!(custom_error(l.env.send(&[dep.clone()], &[&admin]).await.unwrap_err()), perr(perps::PerpsError::StaleCheckpoint));
    // The old sweep is past its age, so the next batch begins a new one even without `start`.
    send_checkpoint(&mut l, &fx, false, &markets[..2]).await.unwrap();
    let v: perps::Vault = l.env.get(fx.vault).await;
    assert!(v.checkpoint_epoch_slot > epoch);
    assert_eq!((v.checkpoint_count, v.upnl_checked_slot), (2, epoch), "partial: still the old, stale checkpoint");
    l.env.warp(1).await;
    assert_eq!(custom_error(l.env.send(&[dep.clone()], &[&admin]).await.unwrap_err()), perr(perps::PerpsError::StaleCheckpoint));
    send_checkpoint(&mut l, &fx, false, &markets[2..]).await.unwrap();
    l.env.warp(1).await;
    l.env.send(&[dep], &[&admin]).await.unwrap();
}

#[tokio::test]
async fn checkpoint_is_not_complete_while_a_market_that_gained_open_interest_mid_sweep_is_unrefreshed() {
    let (mut l, fx) = perps_market().await;
    let lp = fx.lp.insecure_clone();
    let markets = many_markets(&mut l, &fx, 60).await;
    let late = markets[3].0; // refreshed in the first batch while flat, then it opens
    edit::<perps::Market>(&mut l.env, late, |m| { m.oi_long = 0; m.oi_counted = false; m.units_long = 0; m.open_positions = 0; }).await;
    edit::<perps::Vault>(&mut l.env, fx.vault, |v| v.oi_markets = 59).await;
    let part = (l.env.get::<perps::LpAccount>(fx.lp_acc).await).shares / 100;
    l.env.send(&[request_withdrawal_ix(fx.vault, fx.vault_usdc, lp.pubkey(), part)], &[&lp]).await.unwrap();
    l.env.advance_clock(perps::WITHDRAW_DELAY_SECONDS + 1).await;
    let done = complete_withdrawal_ix(fx.vault, fx.vault_usdc, lp.pubkey(), fx.lp_usdc);

    send_checkpoint(&mut l, &fx, true, &markets[..10]).await.unwrap();
    assert_eq!((l.env.get::<perps::Vault>(fx.vault).await).checkpoint_count, 9, "the flat market is refreshed but not counted");
    // The market opens (as an execute_order would: counted in oi_markets, snapshot refreshed at the open).
    edit::<perps::Market>(&mut l.env, late, |m| { m.oi_long = 5 * USDC; m.oi_counted = true; }).await;
    edit::<perps::Vault>(&mut l.env, fx.vault, |v| v.oi_markets = 60).await;
    for batch in markets[10..].chunks(10) {
        send_checkpoint(&mut l, &fx, false, batch).await.unwrap();
    }
    let v: perps::Vault = l.env.get(fx.vault).await;
    assert_eq!((v.checkpoint_count, v.oi_markets, v.upnl_checked_slot), (59, 60, 0), "59 of 60 active markets refreshed: not complete");
    l.env.warp(1).await;
    assert_eq!(custom_error(l.env.send(&[done.clone()], &[&lp]).await.unwrap_err()), perr(perps::PerpsError::StaleCheckpoint));
    // Refreshing it completes the sweep.
    send_checkpoint(&mut l, &fx, false, &markets[3..4]).await.unwrap();
    let v: perps::Vault = l.env.get(fx.vault).await;
    assert_eq!((v.checkpoint_count, v.upnl_checked_slot == v.checkpoint_epoch_slot && v.upnl_checked_slot > 0), (60, true));
    l.env.warp(1).await;
    l.env.send(&[done], &[&lp]).await.unwrap();
}

#[tokio::test]
async fn checkpoint_refuses_duplicates_and_accounts_that_are_not_ringside_markets() {
    let (mut l, fx) = perps_market().await;
    let markets = many_markets(&mut l, &fx, 3).await;
    let bad = perr(perps::PerpsError::BadMarketAccount);
    let usdc_mint = l.env.usdc_mint.pubkey();
    let (m0, c0) = markets[0];
    let (m1, c1) = markets[1];
    let slot0 = (l.env.get::<perps::Vault>(fx.vault).await).checkpoint_epoch_slot;
    assert_eq!(slot0, 0);
    assert_eq!(send_checkpoint(&mut l, &fx, true, &[]).await.unwrap_err(), bad, "an empty batch");
    assert_eq!(send_checkpoint(&mut l, &fx, true, &[(m0, c0), (m1, c1), (m0, c0)]).await.unwrap_err(), bad, "the same market twice");
    assert_eq!(send_checkpoint(&mut l, &fx, true, &[(m0, c0), (m1, c0)]).await.unwrap_err(), bad, "a market with another market's curve");
    assert_eq!(send_checkpoint(&mut l, &fx, true, &[(fx.vault, c0)]).await.unwrap_err(), bad, "a Ringside account that is not a market");
    assert_eq!(send_checkpoint(&mut l, &fx, true, &[(usdc_mint, c0)]).await.unwrap_err(), bad, "an account of another program");
    assert_eq!(send_checkpoint(&mut l, &fx, true, &[(fx.lp_usdc, c0)]).await.unwrap_err(), bad, "a token account");
    assert_eq!(send_checkpoint(&mut l, &fx, true, &[(m0, fx.vault)]).await.unwrap_err(), bad, "a curve that is not a launch account");
    // A read-only market cannot be refreshed.
    let mut ix = checkpoint_ix(fx.vault, true, &[(m0, c0)]);
    ix.accounts[1].is_writable = false;
    l.env.warp(1).await;
    assert_eq!(custom_error(l.env.send(&[ix], &[]).await.unwrap_err()), bad, "market passed read-only");
    // A failed batch changes nothing, and a valid one still works afterwards.
    let v: perps::Vault = l.env.get(fx.vault).await;
    assert_eq!((v.checkpoint_epoch_slot, v.checkpoint_count, v.upnl_checked_slot), (0, 0, 0));
    send_checkpoint(&mut l, &fx, true, &markets).await.unwrap();
    let v: perps::Vault = l.env.get(fx.vault).await;
    assert_eq!((v.checkpoint_count, v.oi_markets, v.upnl_checked_slot == v.checkpoint_epoch_slot), (3, 3, true));
}

// --- Hardening: volatility guard on new risk (on-chain subset of the paper overlay) --

#[tokio::test]
async fn hardening_same_transaction_spot_move_cannot_change_the_vol_level() {
    let (mut l, fx) = perps_market().await; // $8 long open
    let (sponsor, keeper, trader) = (fx.sponsor.insecure_clone(), fx.keeper.insecure_clone(), l.trader.insecure_clone());
    let sell = |l: &Launched, tokens: u64| (l.sell_ix)(tokens);
    // Start the market's volatility reference, then queue a second trader's $8 short (it needs the fill delay).
    l.env.warp(1).await;
    l.env.send(&[crank_ix(&fx, l.curve)], &[]).await.unwrap();
    let m0: perps::Market = l.env.get(fx.market).await;
    assert!(m0.vol_ref_slot > 0 && m0.vol_ref_q64 > 0, "the crank started the reference");
    let (t2, usdc2) = second_trader(&mut l, &fx, perps::SIDE_SHORT).await;
    l.env.warp(1).await;
    l.env.send(&[order_ix(&l, &fx, t2.pubkey(), usdc2, perps::SIDE_SHORT, perps::ORDER_INCREASE, 4_300_000, 8 * USDC)], &[&t2, &sponsor]).await.unwrap();
    l.env.warp(5).await;
    // The grief: dump the whole curve and fill the order in the SAME transaction. With the old spot-based level this
    // was level 3 (cap cut to 15%), and the $8 order failed with AccountCap; now the level is read from the TWAP.
    let entry = (l.env.get::<perps::Position>(fx.position).await).entry_price_q64;
    let tokens = l.env.token_balance(get_associated_token_address(&trader.pubkey(), &l.mint)).await;
    let fill = execute_ix(&l, &fx, t2.pubkey(), usdc2, perps::SIDE_SHORT);
    l.env.send(&[sell(&l, tokens), fill], &[&trader, &keeper]).await.unwrap();
    let curve: launch::Curve = l.env.get(l.curve).await;
    assert!(curve.last_price_q64 < entry / 10 * 8, "spot really fell more than 20% in that transaction (old level 2 or 3): {} vs {entry}", curve.last_price_q64);
    let p: perps::Position = l.env.get(pda_position(&t2.pubkey(), &fx.market, perps::SIDE_SHORT)).await;
    assert!(p.size_usd == 8 * USDC, "the $8 short was filled in full: no level-3 cap");
    assert_eq!(p.collateral, 4_300_000 - 8 * USDC * 30 / 10_000, "and paid the normal 0.30% fee, no surcharge");
}

#[tokio::test]
async fn hardening_vol_guard_shrinks_caps_and_adds_fee_after_a_sustained_move() {
    let (mut l, fx) = perps_market().await; // $8 long open
    let (sponsor, keeper) = (fx.sponsor.insecure_clone(), fx.keeper.insecure_clone());
    l.env.warp(1).await;
    l.env.send(&[crank_ix(&fx, l.curve)], &[]).await.unwrap(); // starts the reference at the pre-crash TWAP
    let ref0 = (l.env.get::<perps::Market>(fx.market).await).vol_ref_q64;
    // A 10% fall (spot at 0.90 of the entry): inside the 15% band, so opens are not refused as "clamped" and only the guard acts.
    let spot = dump_spot(&mut l, 3).await;
    assert!(spot < ref0 / 10 * 91 && spot > ref0 / 10 * 8, "spot about 10% down: {spot} vs {ref0}");
    // The price stays down for more than one window: the TWAP follows it and the level reads the sustained move.
    l.env.warp(perps::VOL_REF_SLOTS + 20).await;
    let (t2, usdc2) = second_trader(&mut l, &fx, perps::SIDE_SHORT).await;
    l.env.warp(1).await;
    l.env.send(&[order_ix(&l, &fx, t2.pubkey(), usdc2, perps::SIDE_SHORT, perps::ORDER_INCREASE, 4_300_000, 8 * USDC)], &[&t2, &sponsor]).await.unwrap();
    l.env.warp(5).await;
    // 1. A $8 open is refused: level 1 cuts the cap to 60% ($27), so the 20% account share is $5.40.
    let err = l.env.send(&[execute_ix(&l, &fx, t2.pubkey(), usdc2, perps::SIDE_SHORT)], &[&keeper]).await.unwrap_err();
    assert_eq!(custom_error(err), perr(perps::PerpsError::AccountCap));
    // 2. A $4 short fits, and pays the level-1 surcharge: 0.30% + 0.10% = 0.40% of $4.
    let (t3, usdc3) = second_trader(&mut l, &fx, perps::SIDE_SHORT).await;
    l.env.warp(1).await;
    l.env.send(&[order_ix(&l, &fx, t3.pubkey(), usdc3, perps::SIDE_SHORT, perps::ORDER_INCREASE, 2_300_000, 4 * USDC)], &[&t3, &sponsor]).await.unwrap();
    l.env.warp(5).await;
    l.env.send(&[execute_ix(&l, &fx, t3.pubkey(), usdc3, perps::SIDE_SHORT)], &[&keeper]).await.unwrap();
    let p: perps::Position = l.env.get(pda_position(&t3.pubkey(), &fx.market, perps::SIDE_SHORT)).await;
    assert_eq!(p.collateral, 2_300_000 - 16_000, "fee charged with the surcharge");
    let m1: perps::Market = l.env.get(fx.market).await;
    assert_eq!(m1.vol_prev_q64, ref0, "the level was measured against the pre-crash reference, not against spot");
    // 3. Closing is never restricted or surcharged by the guard.
    let trader = l.trader.insecure_clone();
    l.env.warp(1).await;
    l.env.send(&[order_ix(&l, &fx, trader.pubkey(), fx.trader_usdc, perps::SIDE_LONG, perps::ORDER_CLOSE, 0, 0)], &[&trader, &sponsor]).await.unwrap();
    l.env.warp(5).await;
    l.env.send(&[execute_ix(&l, &fx, trader.pubkey(), fx.trader_usdc, perps::SIDE_LONG)], &[&keeper]).await.unwrap();
    assert_eq!((l.env.get::<perps::Position>(fx.position).await).size_usd, 0, "the long closed");
}

// --- F1 (fuzz): payouts never use other traders' collateral or reserved funds ---------

/// Leaves only `free` of LP-owned USDC in the vault by booking the rest as reserved (as if fees and
/// insurance had piled up): balance - trader_collateral - reserved == free.
async fn leave_lp_owned(l: &mut Launched, fx: &PerpsFx, free: u64) {
    let b = l.env.token_balance(fx.vault_usdc).await;
    edit::<perps::Vault>(&mut l.env, fx.vault, |v| v.reserved = b - v.trader_collateral - free).await;
}

#[tokio::test]
async fn fuzz_f1_winning_close_is_paid_only_from_lp_owned_funds() {
    let (mut l, fx) = perps_market().await;
    let trader = l.trader.insecure_clone();
    let (sponsor, keeper) = (fx.sponsor.insecure_clone(), fx.keeper.insecure_clone());
    // A winner (entry at half the price: about +$8 on $8) on a vault with $3 of LP-owned funds.
    edit::<perps::Position>(&mut l.env, fx.position, |p| p.entry_price_q64 /= 2).await;
    leave_lp_owned(&mut l, &fx, 3 * USDC).await;
    l.env.warp(1).await;
    l.env.send(&[order_ix(&l, &fx, trader.pubkey(), fx.trader_usdc, perps::SIDE_LONG, perps::ORDER_CLOSE, 0, 0)], &[&trader, &sponsor]).await.unwrap();
    l.env.warp(5).await;
    let pos: perps::Position = l.env.get(fx.position).await;
    let t0 = l.env.token_balance(fx.trader_usdc).await;
    l.env.send(&[execute_ix(&l, &fx, trader.pubkey(), fx.trader_usdc, perps::SIDE_LONG)], &[&keeper]).await.unwrap();
    let payout = l.env.token_balance(fx.trader_usdc).await - t0;
    // Owed: collateral + ~$8 - fee. Paid: the collateral back plus what LPs owned, not the rest.
    assert!(payout < pos.collateral + 4 * USDC, "paid {payout}: more than LP-owned funds allowed");
    assert!(payout > pos.collateral, "the trader still gets what the vault can pay: {payout}");
    // INV-1: every other trader's collateral and every reserved unit are still in the vault.
    let (v, m): (perps::Vault, perps::Market) = (l.env.get(fx.vault).await, l.env.get(fx.market).await);
    assert!(l.env.token_balance(fx.vault_usdc).await >= v.trader_collateral + v.reserved, "vault below its liabilities");
    assert!(m.adl_mode && m.reduce_only, "a shortfall puts the market into ADL");
}

#[tokio::test]
async fn fuzz_f1_adl_starts_when_open_profit_outgrows_the_lp_capital() {
    let (mut l, fx) = perps_market().await;
    let keeper = fx.keeper.insecure_clone();
    // The $8 long is up about $8; LPs own $5 net of nothing else. Not in ADL yet (no fill noticed it).
    edit::<perps::Position>(&mut l.env, fx.position, |p| p.entry_price_q64 /= 2).await;
    edit::<perps::Market>(&mut l.env, fx.market, |m| {
        m.units_long *= 2; // the market's aggregate follows the edited entry
    })
    .await;
    leave_lp_owned(&mut l, &fx, 5 * USDC).await;
    l.env.warp(1).await;
    l.env.send(&[crank_ix(&fx, l.curve)], &[]).await.unwrap();
    let m: perps::Market = l.env.get(fx.market).await;
    assert!(!m.adl_mode && m.upnl_snap > 5 * USDC, "open profit {} outgrew LP capital, ADL not yet on", m.upnl_snap);
    // The keeper's ADL call notices it (it used to need adl_mode set first: NotAdl) and deleverages.
    send_adl(&mut l, &fx, fx.position, fx.trader_usdc, &[], &keeper).await.unwrap();
    let (m, p): (perps::Market, perps::Position) = (l.env.get(fx.market).await, l.env.get(fx.position).await);
    assert!(m.reduce_only && p.size_usd == 0);
    let v: perps::Vault = l.env.get(fx.vault).await;
    assert!(l.env.token_balance(fx.vault_usdc).await >= v.trader_collateral + v.reserved);
}

#[tokio::test]
async fn fuzz_f1_adl_still_refuses_a_healthy_market() {
    let (mut l, fx) = perps_market().await;
    let keeper = fx.keeper.insecure_clone();
    edit::<perps::Position>(&mut l.env, fx.position, |p| p.entry_price_q64 /= 2).await;
    edit::<perps::Market>(&mut l.env, fx.market, |m| m.units_long *= 2).await;
    l.env.warp(1).await;
    l.env.send(&[crank_ix(&fx, l.curve)], &[]).await.unwrap();
    // $8 of open profit against ~$10,000 of LP assets: no ADL.
    assert_eq!(send_adl(&mut l, &fx, fx.position, fx.trader_usdc, &[], &keeper).await.unwrap_err(), perr(perps::PerpsError::NotAdl));
}

#[tokio::test]
async fn fuzz_f1_stale_snapshot_cannot_force_adl() {
    let (mut l, fx) = perps_market().await;
    let keeper = fx.keeper.insecure_clone();
    // A healthy market (the $8 long is at its entry, no profit) whose stored snapshot is stale: it still
    // records far more open profit than the LP capital, as if the price had been up and moved back since
    // the last crank. The snapshot alone must not start ADL (it used to, before the price was refreshed).
    let big = 50_000 * USDC;
    edit::<perps::Market>(&mut l.env, fx.market, |m| m.upnl_snap = big).await;
    edit::<perps::Vault>(&mut l.env, fx.vault, |v| v.unrealised_profit += big).await;
    l.env.warp(1).await;
    assert_eq!(send_adl(&mut l, &fx, fx.position, fx.trader_usdc, &[], &keeper).await.unwrap_err(), perr(perps::PerpsError::NotAdl));
    let (m, p): (perps::Market, perps::Position) = (l.env.get(fx.market).await, l.env.get(fx.position).await);
    assert!(!m.adl_mode && !m.reduce_only, "a stale snapshot forced the market into ADL / reduce-only");
    assert!(p.size_usd > 0, "nobody was deleveraged");
}

// --- F2 (fuzz): an increase whose collateral can't pay its fee is refunded --------------

#[tokio::test]
async fn fuzz_f2_increase_with_collateral_below_fee_is_refunded() {
    let (mut l, fx) = perps_market().await;
    let (sponsor, keeper) = (fx.sponsor.insecure_clone(), fx.keeper.insecure_clone());
    let (t, usdc) = second_trader(&mut l, &fx, perps::SIDE_SHORT).await;
    let before = l.env.token_balance(usdc).await;
    l.env.warp(1).await;
    // 1 micro-USDC of collateral for $1 of size: the open fee (0.30%, 3,000) is more than the collateral.
    l.env.send(&[order_ix(&l, &fx, t.pubkey(), usdc, perps::SIDE_SHORT, perps::ORDER_INCREASE, 1, USDC)], &[&t, &sponsor]).await.unwrap();
    l.env.warp(5).await;
    // It used to abort ("attempt to subtract with overflow") and block the keeper until expiry.
    l.env.send(&[execute_ix(&l, &fx, t.pubkey(), usdc, perps::SIDE_SHORT)], &[&keeper]).await.unwrap();
    assert_eq!(l.env.token_balance(usdc).await, before, "collateral refunded");
    let p: perps::Position = l.env.get(pda_position(&t.pubkey(), &fx.market, perps::SIDE_SHORT)).await;
    assert_eq!(p.size_usd, 0);
}

// --- RT-02 regression (red-team PoC, grok/redteam-liq-owner-ata) -------------------------
// `Liquidate` required the owner's USDC account (token::authority = position.owner) although
// `liquidate` never pays the owner, so a trader who closed their USDC ATA could not be
// liquidated by the keeper (AccountNotInitialized), and the most profitable trader could dodge
// ADL the same way. `owner_usdc` is now unchecked by `liquidate`; `auto_deleverage` pays it only
// when it is a live USDC account of the owner, and otherwise credits the payout to the (flat)
// position, which the owner takes with `claim_settlement`.

/// Empties and closes the trader's USDC ATA (a burn here; moving it to another wallet works the same).
async fn close_trader_usdc(l: &mut Launched, fx: &PerpsFx) {
    let trader = l.trader.insecure_clone();
    let bal = l.env.token_balance(fx.trader_usdc).await;
    let usdc = l.env.usdc_mint.pubkey();
    l.env.send(&[
        spl_token::instruction::burn(&spl_token::ID, &fx.trader_usdc, &usdc, &trader.pubkey(), &[], bal).unwrap(),
        spl_token::instruction::close_account(&spl_token::ID, &fx.trader_usdc, &trader.pubkey(), &trader.pubkey(), &[]).unwrap(),
    ], &[&trader]).await.unwrap();
    assert!(l.env.ctx.banks_client.get_account(fx.trader_usdc).await.unwrap().is_none());
}

#[tokio::test]
async fn rt02_closing_owner_usdc_ata_does_not_block_liquidation() {
    let (mut l, fx) = perps_market().await; // $8 Tier 0 long open
    let keeper = fx.keeper.insecure_clone();
    set_position_collateral(&mut l, &fx, 1_000_000).await; // under water at the mark (maintenance $1.60)
    close_trader_usdc(&mut l, &fx).await;

    // What the keeper sends: the owner's (now closed) ATA address. Liquidation goes through.
    l.env.warp(1).await;
    let liq = position_ix(&l, &fx, fx.position, fx.trader_usdc, true);
    l.env.send(&[liq], &[&keeper]).await.unwrap();
    let p: perps::Position = l.env.get(fx.position).await;
    assert_eq!((p.size_usd, p.collateral), (0, 0), "liquidated; the trader keeps nothing");
    assert!(l.env.ctx.banks_client.get_account(fx.trader_usdc).await.unwrap().is_none(), "nothing was created for the owner");
}

/// A profitable position in a market in ADL mode (net trader profit far over the budget).
async fn adl_target(l: &mut Launched, fx: &PerpsFx) {
    into_adl(l, fx, 110 * USDC as i128).await; // budget ~$25
    edit::<perps::Position>(&mut l.env, fx.position, |p| p.entry_price_q64 /= 3).await; // winning
}

#[tokio::test]
async fn rt02_closing_owner_usdc_ata_does_not_dodge_adl_payout_is_claimable() {
    let (mut l, fx) = perps_market().await;
    let keeper = fx.keeper.insecure_clone();
    let trader = l.trader.insecure_clone();
    adl_target(&mut l, &fx).await;
    close_trader_usdc(&mut l, &fx).await;

    let (v0, vault_bal0) = (l.env.get::<perps::Vault>(fx.vault).await, l.env.token_balance(fx.vault_usdc).await);
    let collateral0 = (l.env.get::<perps::Position>(fx.position).await).collateral;
    send_adl(&mut l, &fx, fx.position, fx.trader_usdc, &[], &keeper).await.expect("ADL goes through with the owner's ATA closed");
    let p: perps::Position = l.env.get(fx.position).await;
    assert_eq!(p.size_usd, 0, "deleveraged");
    let credited = p.collateral;
    assert!(credited > collateral0, "the profitable payout is credited to the flat position: {credited}");
    assert_eq!(l.env.token_balance(fx.vault_usdc).await, vault_bal0, "no USDC left the vault");
    let v1: perps::Vault = l.env.get(fx.vault).await;
    assert_eq!(v1.trader_collateral, v0.trader_collateral - collateral0 + credited, "the credit stays trader money, not LP assets");
    assert!((l.env.get::<perps::Market>(fx.market).await).adl_mode);

    // The owner takes it whenever they have a USDC account again; it can't be claimed twice.
    let usdc = l.env.usdc_mint.pubkey();
    let payer = l.env.ctx.payer.pubkey();
    l.env.send(&[spl_associated_token_account::instruction::create_associated_token_account_idempotent(&payer, &trader.pubkey(), &usdc, &spl_token::ID)], &[]).await.unwrap();
    let claim = claim_settlement_ix(&fx, trader.pubkey(), fx.trader_usdc, perps::SIDE_LONG, l.mint);
    l.env.send(&[claim.clone()], &[&trader]).await.unwrap();
    assert_eq!(l.env.token_balance(fx.trader_usdc).await, credited);
    assert_eq!(l.env.token_balance(fx.vault_usdc).await, vault_bal0 - credited);
    assert_eq!((l.env.get::<perps::Position>(fx.position).await).collateral, 0);
    assert_eq!((l.env.get::<perps::Vault>(fx.vault).await).trader_collateral, v1.trader_collateral - credited);
    l.env.warp(1).await;
    let e = l.env.send(&[claim], &[&trader]).await.unwrap_err();
    assert_eq!(custom_error(e), perr(perps::PerpsError::ZeroAmount));

    // Only the owner can claim, and never from an open position.
    let (mut l, fx) = perps_market().await;
    let stranger = fx.lp.insecure_clone();
    let lp_usdc = fx.lp_usdc;
    let e = l.env.send(&[claim_settlement_ix(&fx, stranger.pubkey(), lp_usdc, perps::SIDE_LONG, l.mint)], &[&stranger]).await.unwrap_err();
    assert!(matches!(e.unwrap(), TransactionError::InstructionError(_, _)), "a stranger's claim is refused");
    let trader = l.trader.insecure_clone();
    let e = l.env.send(&[claim_settlement_ix(&fx, trader.pubkey(), fx.trader_usdc, perps::SIDE_LONG, l.mint)], &[&trader]).await.unwrap_err();
    assert_eq!(custom_error(e), perr(perps::PerpsError::PositionOpen));
}

/// A classic SPL token account (ATAs included) can be handed to another owner with SetAuthority, which
/// would also block an ATA-based payout for good (the address is taken). ADL then credits as well,
/// and never pays the account's new owner.
#[tokio::test]
async fn rt02_owner_usdc_handed_to_someone_else_is_credited_not_paid() {
    let (mut l, fx) = perps_market().await;
    let keeper = fx.keeper.insecure_clone();
    let trader = l.trader.insecure_clone();
    adl_target(&mut l, &fx).await;
    let other = Keypair::new();
    l.env.send(&[spl_token::instruction::set_authority(&spl_token::ID, &fx.trader_usdc, Some(&other.pubkey()), spl_token::instruction::AuthorityType::AccountOwner, &trader.pubkey(), &[]).unwrap()], &[&trader]).await.unwrap();
    let bal0 = l.env.token_balance(fx.trader_usdc).await;
    send_adl(&mut l, &fx, fx.position, fx.trader_usdc, &[], &keeper).await.expect("ADL goes through");
    assert_eq!(l.env.token_balance(fx.trader_usdc).await, bal0, "the account's new owner is not paid");
    let p: perps::Position = l.env.get(fx.position).await;
    assert!(p.size_usd == 0 && p.collateral > 0, "credited to the position");
}

#[tokio::test]
async fn rt02_adl_still_pays_a_live_owner_account_directly() {
    let (mut l, fx) = perps_market().await;
    let keeper = fx.keeper.insecure_clone();
    adl_target(&mut l, &fx).await;
    let bal0 = l.env.token_balance(fx.trader_usdc).await;
    send_adl(&mut l, &fx, fx.position, fx.trader_usdc, &[], &keeper).await.unwrap();
    let p: perps::Position = l.env.get(fx.position).await;
    assert_eq!((p.size_usd, p.collateral), (0, 0), "nothing credited");
    assert!(l.env.token_balance(fx.trader_usdc).await > bal0, "paid straight to the owner");
}

fn claim_settlement_ix(fx: &PerpsFx, owner: Pubkey, owner_usdc: Pubkey, side: u8, mint: Pubkey) -> Instruction {
    let market = Pubkey::find_program_address(&[perps::SEED_MARKET, mint.as_ref()], &perps::ID).0;
    assert_eq!(market, fx.market);
    let position = Pubkey::find_program_address(&[perps::SEED_POSITION, owner.as_ref(), market.as_ref(), &[side]], &perps::ID).0;
    Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::ClaimSettlement { owner, vault: fx.vault, vault_usdc: fx.vault_usdc, position, owner_usdc, token_program: spl_token::ID }
            .to_account_metas(None),
        data: perps::instruction::ClaimSettlement {}.data(),
    }
}

// ---- CR-07: close_position returns a flat position's rent ----

fn close_position_ix(signer: Pubkey, owner: Pubkey, market: Pubkey, side: u8, rent_payer: Pubkey) -> Instruction {
    Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::ClosePosition {
            signer,
            position: pda_position(&owner, &market, side),
            order: pda_order(&owner, &market, side),
            rent_payer,
        }
        .to_account_metas(None),
        data: perps::instruction::ClosePosition {}.data(),
    }
}

fn cancel_ix(fx: &PerpsFx, owner: Pubkey, owner_usdc: Pubkey, side: u8) -> Instruction {
    Instruction {
        program_id: perps::ID,
        accounts: perps::accounts::CancelOrder {
            owner,
            vault: fx.vault,
            vault_usdc: fx.vault_usdc,
            rent_payer: fx.sponsor.pubkey(),
            order: pda_order(&owner, &fx.market, side),
            owner_usdc,
            token_program: spl_token::ID,
        }
        .to_account_metas(None),
        data: perps::instruction::CancelOrder {}.data(),
    }
}

#[tokio::test]
async fn close_position_returns_rent_to_the_recorded_payer_once_flat() {
    let mut l = launch_only().await;
    let fx = perps_with_accrued_fees(&mut l).await;
    let trader = l.trader.insecure_clone();
    let sponsor = fx.sponsor.insecure_clone();
    let side = perps::SIDE_LONG;
    let pos_key = fx.position;
    let acc = l.env.ctx.banks_client.get_account(pos_key).await.unwrap().unwrap();
    assert_eq!(acc.data.len(), perps::POSITION_LEN_WITH_PAYER, "new positions carry the payer tail");
    assert_eq!(perps::position_rent_payer(&acc.data), Some(sponsor.pubkey()));
    let rent = acc.lamports;

    // Still open: refused.
    let err = l.env.send(&[close_position_ix(trader.pubkey(), trader.pubkey(), fx.market, side, sponsor.pubkey())], &[&trader]).await.unwrap_err();
    assert_eq!(custom_error(err), perr(perps::PerpsError::PositionOpen));

    l.env.warp(5).await;
    l.env.send(&[order_ix(&l, &fx, trader.pubkey(), fx.trader_usdc, side, perps::ORDER_CLOSE, 0, 0)], &[&trader, &sponsor]).await.unwrap();

    // Fill the close: the position is flat.
    l.env.warp(3).await;
    l.env.send(&[execute_ix(&l, &fx, trader.pubkey(), fx.trader_usdc, side)], &[&fx.keeper]).await.unwrap();
    let p: perps::Position = l.env.get(pos_key).await;
    assert_eq!((p.size_usd, p.collateral), (0, 0));
    let acc = l.env.ctx.banks_client.get_account(pos_key).await.unwrap().unwrap();
    assert_eq!(perps::position_rent_payer(&acc.data), Some(sponsor.pubkey()), "the tail survives fills");

    // A stranger cannot close it.
    let stranger = Keypair::new();
    l.env.fund(stranger.pubkey(), SOL).await;
    let err = l.env.send(&[close_position_ix(stranger.pubkey(), trader.pubkey(), fx.market, side, sponsor.pubkey())], &[&stranger]).await.unwrap_err();
    assert_eq!(custom_error(err), perr(perps::PerpsError::NotPositionCloser));
    // Rent cannot be sent anywhere but the recorded payer.
    let err = l.env.send(&[close_position_ix(trader.pubkey(), trader.pubkey(), fx.market, side, trader.pubkey())], &[&trader]).await.unwrap_err();
    assert_eq!(custom_error(err), perr(perps::PerpsError::WrongRentPayer));

    // The sponsor (recorded payer) closes it and gets the rent back.
    let before = l.env.ctx.banks_client.get_balance(sponsor.pubkey()).await.unwrap();
    l.env.send(&[close_position_ix(sponsor.pubkey(), trader.pubkey(), fx.market, side, sponsor.pubkey())], &[&sponsor]).await.unwrap();
    assert!(l.env.ctx.banks_client.get_account(pos_key).await.unwrap().is_none(), "position closed");
    let after = l.env.ctx.banks_client.get_balance(sponsor.pubkey()).await.unwrap();
    assert_eq!(after, before + rent, "rent back to the payer");

    // The owner can trade again: the position is recreated, with the payer recorded again.
    l.env.send(&[order_ix(&l, &fx, trader.pubkey(), fx.trader_usdc, side, perps::ORDER_INCREASE, 4_300_000, 8 * USDC)], &[&trader, &sponsor]).await.unwrap();
    let acc = l.env.ctx.banks_client.get_account(pos_key).await.unwrap().unwrap();
    assert_eq!(perps::position_rent_payer(&acc.data), Some(sponsor.pubkey()));
    // An open order blocks closing even a flat position.
    let err = l.env.send(&[close_position_ix(trader.pubkey(), trader.pubkey(), fx.market, side, sponsor.pubkey())], &[&trader]).await.unwrap_err();
    assert_eq!(custom_error(err), perr(perps::PerpsError::OrderPending));
    l.env.warp(perps::ORDER_EXPIRY_SLOTS + 1).await;
    l.env.send(&[cancel_ix(&fx, trader.pubkey(), fx.trader_usdc, side)], &[&trader]).await.unwrap();
    // Flat (never filled) and no order: the owner can close it too.
    let p: perps::Position = l.env.get(pos_key).await;
    assert_eq!(p.size_usd, 0);
    let rent = l.env.ctx.banks_client.get_account(pos_key).await.unwrap().unwrap().lamports;
    let before = l.env.ctx.banks_client.get_balance(sponsor.pubkey()).await.unwrap();
    l.env.send(&[close_position_ix(trader.pubkey(), trader.pubkey(), fx.market, side, sponsor.pubkey())], &[&trader]).await.unwrap();
    let after = l.env.ctx.banks_client.get_balance(sponsor.pubkey()).await.unwrap();
    assert_eq!(after, before + rent);
}

#[tokio::test]
async fn close_position_legacy_position_without_payer_returns_rent_to_owner_and_keeps_unclaimed_settlement() {
    let mut l = launch_only().await;
    let fx = perps_with_accrued_fees(&mut l).await;
    let trader = l.trader.insecure_clone();
    let sponsor = fx.sponsor.insecure_clone();
    let side = perps::SIDE_LONG;
    let pos_key = fx.position;
    l.env.warp(5).await;
    l.env.send(&[order_ix(&l, &fx, trader.pubkey(), fx.trader_usdc, side, perps::ORDER_CLOSE, 0, 0)], &[&trader, &sponsor]).await.unwrap();
    l.env.warp(3).await;
    l.env.send(&[execute_ix(&l, &fx, trader.pubkey(), fx.trader_usdc, side)], &[&fx.keeper]).await.unwrap();

    // An unclaimed settlement (RT-02) on the flat position must not be lost.
    edit::<perps::Position>(&mut l.env, pos_key, |p| p.collateral = 1_000).await;
    let err = l.env.send(&[close_position_ix(trader.pubkey(), trader.pubkey(), fx.market, side, sponsor.pubkey())], &[&trader]).await.unwrap_err();
    assert_eq!(custom_error(err), perr(perps::PerpsError::SettlementUnclaimed));
    edit::<perps::Position>(&mut l.env, pos_key, |p| p.collateral = 0).await;

    // Make it look like a position created before this release: old size, no payer tail.
    let mut acc = l.env.ctx.banks_client.get_account(pos_key).await.unwrap().unwrap();
    acc.data.truncate(perps::POSITION_LEN);
    let rent = l.env.ctx.banks_client.get_rent().await.unwrap().minimum_balance(perps::POSITION_LEN);
    acc.lamports = rent;
    l.env.ctx.set_account(&pos_key, &acc.into());
    // The next close is byte-for-byte the transaction refused above; a new slot gives it a new blockhash so the
    // bank runs it instead of returning the cached result for the same signature.
    l.env.warp(1).await;
    let err = l.env.send(&[close_position_ix(trader.pubkey(), trader.pubkey(), fx.market, side, sponsor.pubkey())], &[&trader]).await.unwrap_err();
    assert_eq!(custom_error(err), perr(perps::PerpsError::WrongRentPayer), "legacy rent goes to the owner");
    let before = l.env.ctx.banks_client.get_balance(trader.pubkey()).await.unwrap();
    l.env.send(&[close_position_ix(trader.pubkey(), trader.pubkey(), fx.market, side, trader.pubkey())], &[&trader]).await.unwrap();
    assert!(l.env.ctx.banks_client.get_account(pos_key).await.unwrap().is_none());
    let after = l.env.ctx.banks_client.get_balance(trader.pubkey()).await.unwrap();
    // The trader paid the transaction fee (the payer wallet signs too, but the fee comes from the tx payer).
    let fee_paid = before + rent - after;
    assert!(fee_paid < rent, "owner received the legacy rent (fee {fee_paid})");
}

// --- A-H1: positions created before CR-07 (130 bytes) keep working ------------------

/// Rewrites the fixture's open position into the pre-CR-07 layout: 130 bytes, no payer tail, rent for 130 bytes.
async fn make_legacy_position(l: &mut Launched, pos_key: Pubkey) {
    let mut acc = l.env.ctx.banks_client.get_account(pos_key).await.unwrap().unwrap();
    acc.data.truncate(perps::POSITION_LEN);
    acc.lamports = l.env.ctx.banks_client.get_rent().await.unwrap().minimum_balance(perps::POSITION_LEN);
    l.env.ctx.set_account(&pos_key, &acc.into());
    let back = l.env.ctx.banks_client.get_account(pos_key).await.unwrap().unwrap();
    assert_eq!(back.data.len(), 130, "fixture is the old layout");
}

#[tokio::test]
async fn a_h1_legacy_130_byte_open_position_can_be_closed_with_an_order() {
    let (mut l, fx) = perps_market().await;
    let trader = l.trader.insecure_clone();
    let sponsor = fx.sponsor.insecure_clone();
    make_legacy_position(&mut l, fx.position).await;
    let before = l.env.ctx.banks_client.get_account(fx.position).await.unwrap().unwrap();
    let sponsor_before = l.env.ctx.banks_client.get_balance(sponsor.pubkey()).await.unwrap();
    let order_rent = l.env.ctx.banks_client.get_rent().await.unwrap().minimum_balance(8 + <perps::OrderRequest as anchor_lang::Space>::INIT_SPACE);

    l.env.skip_clock_slots(5).await;
    l.env.send(&[order_ix(&l, &fx, trader.pubkey(), fx.trader_usdc, perps::SIDE_LONG, perps::ORDER_CLOSE, 0, 0)], &[&trader, &sponsor]).await.unwrap();
    // Nobody is charged for the position: the payer only funds the order.
    let acc = l.env.ctx.banks_client.get_account(fx.position).await.unwrap().unwrap();
    assert_eq!(acc.data.len(), 130, "a legacy position is read as it is, not grown");
    assert_eq!(acc.lamports, before.lamports);
    assert_eq!(perps::position_rent_payer(&acc.data), None);
    let sponsor_after = l.env.ctx.banks_client.get_balance(sponsor.pubkey()).await.unwrap();
    assert_eq!(sponsor_before - sponsor_after, order_rent);

    l.env.skip_clock_slots(3).await;
    l.env.send(&[execute_ix(&l, &fx, trader.pubkey(), fx.trader_usdc, perps::SIDE_LONG)], &[&fx.keeper]).await.unwrap();
    assert_eq!((l.env.get::<perps::Position>(fx.position).await).size_usd, 0, "flat");
}

#[tokio::test]
async fn a_h1_legacy_130_byte_open_position_can_be_increased() {
    let (mut l, fx) = perps_market().await;
    let trader = l.trader.insecure_clone();
    let sponsor = fx.sponsor.insecure_clone();
    make_legacy_position(&mut l, fx.position).await;
    let old: perps::Position = l.env.get(fx.position).await;

    l.env.skip_clock_slots(5).await;
    l.env.send(&[order_ix(&l, &fx, trader.pubkey(), fx.trader_usdc, perps::SIDE_LONG, perps::ORDER_INCREASE, 1_000_000, 2 * USDC)], &[&trader, &sponsor]).await.unwrap();
    l.env.skip_clock_slots(3).await;
    l.env.send(&[execute_ix(&l, &fx, trader.pubkey(), fx.trader_usdc, perps::SIDE_LONG)], &[&fx.keeper]).await.unwrap();
    let p: perps::Position = l.env.get(fx.position).await;
    assert_eq!(p.size_usd, old.size_usd + 2 * USDC);
    assert_eq!(p.owner, trader.pubkey());
    let acc = l.env.ctx.banks_client.get_account(fx.position).await.unwrap().unwrap();
    assert_eq!(acc.data.len(), 130);
}

#[tokio::test]
async fn a_h1_legacy_130_byte_open_position_can_be_liquidated_and_closed_afterwards() {
    let (mut l, fx) = perps_market().await;
    let keeper = fx.keeper.insecure_clone();
    let trader = l.trader.insecure_clone();
    make_legacy_position(&mut l, fx.position).await;
    set_position_collateral(&mut l, &fx, 1_000_000).await;
    l.env.warp(1).await;
    l.env.send(&[position_ix(&l, &fx, fx.position, fx.trader_usdc, true)], &[&keeper]).await.unwrap();
    assert_eq!((l.env.get::<perps::Position>(fx.position).await).size_usd, 0);
    // The flat legacy position is closed by its owner, who gets the rent back (no payer is recorded).
    l.env.send(&[close_position_ix(trader.pubkey(), trader.pubkey(), fx.market, perps::SIDE_LONG, trader.pubkey())], &[&trader]).await.unwrap();
    assert!(l.env.ctx.banks_client.get_account(fx.position).await.unwrap().is_none());
}

#[tokio::test]
async fn a_h1_a_new_position_is_still_created_at_162_bytes_with_the_payer_recorded() {
    let (mut l, fx) = perps_market().await;
    let trader = l.trader.insecure_clone();
    let sponsor = fx.sponsor.insecure_clone();
    // The other side has no position yet.
    l.env.skip_clock_slots(5).await;
    l.env.send(&[order_ix(&l, &fx, trader.pubkey(), fx.trader_usdc, perps::SIDE_SHORT, perps::ORDER_INCREASE, 1_000_000, 2 * USDC)], &[&trader, &sponsor]).await.unwrap();
    let key = pda_position(&trader.pubkey(), &fx.market, perps::SIDE_SHORT);
    let acc = l.env.ctx.banks_client.get_account(key).await.unwrap().unwrap();
    assert_eq!(acc.data.len(), perps::POSITION_LEN_WITH_PAYER);
    assert_eq!(perps::position_rent_payer(&acc.data), Some(sponsor.pubkey()));
}

#[tokio::test]
async fn a_h1_a_position_address_that_was_sent_lamports_first_can_still_be_created() {
    let (mut l, fx) = perps_market().await;
    let trader = l.trader.insecure_clone();
    let sponsor = fx.sponsor.insecure_clone();
    let key = pda_position(&trader.pubkey(), &fx.market, perps::SIDE_SHORT);
    l.env.send(&[system_instruction::transfer(&sponsor.pubkey(), &key, 1_000_000)], &[&sponsor]).await.unwrap();
    l.env.skip_clock_slots(5).await;
    l.env.send(&[order_ix(&l, &fx, trader.pubkey(), fx.trader_usdc, perps::SIDE_SHORT, perps::ORDER_INCREASE, 1_000_000, 2 * USDC)], &[&trader, &sponsor]).await.unwrap();
    let acc = l.env.ctx.banks_client.get_account(key).await.unwrap().unwrap();
    assert_eq!(acc.data.len(), perps::POSITION_LEN_WITH_PAYER);
    assert_eq!(acc.owner, perps::ID);
    assert_eq!(perps::position_rent_payer(&acc.data), Some(sponsor.pubkey()));
}
