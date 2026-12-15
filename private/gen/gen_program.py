# Generates private/programs/ringside_private_perps/src/lib.rs (handwritten logic + generated Arcium boilerplate).
import os
import os
HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "programs", "ringside_private_perps", "src", "lib.rs")
CIRCUITS = ["init_book","init_account","deposit","withdraw","open_position","close_position","liquidate","refresh_view","lp_withdraw_check"]
def camel(n): return "".join(w.capitalize() for w in n.split("_"))

ARC_QUEUE_FIELDS = '''    #[account(init_if_needed, space = 9, payer = payer, seeds = [&SIGN_PDA_SEED], bump, address = derive_sign_pda!())]
    pub sign_pda_account: Box<Account<'info, ArciumSignerAccount>>,
    #[account(address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    #[account(mut, address = derive_mempool_pda!(mxe_account))]
    /// CHECK: mempool_account, checked by the arcium program.
    pub mempool_account: UncheckedAccount<'info>,
    #[account(mut, address = derive_execpool_pda!(mxe_account))]
    /// CHECK: executing_pool, checked by the arcium program.
    pub executing_pool: UncheckedAccount<'info>,
    #[account(mut, address = derive_comp_pda!(computation_offset, mxe_account))]
    /// CHECK: computation_account, checked by the arcium program.
    pub computation_account: UncheckedAccount<'info>,
    #[account(address = derive_comp_def_pda!(COMP_DEF_OFFSET_{U}))]
    pub comp_def_account: Box<Account<'info, ComputationDefinitionAccount>>,
    #[account(mut, address = derive_cluster_pda!(mxe_account))]
    pub cluster_account: Box<Account<'info, Cluster>>,
    #[account(mut, address = ARCIUM_FEE_POOL_ACCOUNT_ADDRESS)]
    pub pool_account: Box<Account<'info, FeePool>>,
    #[account(mut, address = ARCIUM_CLOCK_ACCOUNT_ADDRESS)]
    pub clock_account: Box<Account<'info, ClockAccount>>,
    pub system_program: Program<'info, System>,
    pub arcium_program: Program<'info, Arcium>,
'''
ARC_CB_FIELDS = '''    pub arcium_program: Program<'info, Arcium>,
    #[account(address = derive_comp_def_pda!(COMP_DEF_OFFSET_{U}))]
    pub comp_def_account: Box<Account<'info, ComputationDefinitionAccount>>,
    #[account(address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    /// CHECK: address validated by the Arcium program; verify_output reads it.
    pub computation_account: UncheckedAccount<'info>,
    #[account(address = derive_cluster_pda!(mxe_account))]
    pub cluster_account: Box<Account<'info, Cluster>>,
    #[account(address = ::arcium_anchor::solana_instructions_sysvar::ID)]
    /// CHECK: instructions_sysvar, checked by the account constraint
    pub instructions_sysvar: UncheckedAccount<'info>,
'''
ARC_INIT = '''#[init_computation_definition_accounts("{n}", payer)]
#[derive(Accounts)]
pub struct Init{C}CompDef<'info> {{
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    #[account(mut)]
    /// CHECK: comp_def_account, checked by arcium program.
    pub comp_def_account: UncheckedAccount<'info>,
    #[account(mut, address = derive_mxe_lut_pda!(mxe_account.lut_offset_slot))]
    /// CHECK: address_lookup_table, checked by arcium program.
    pub address_lookup_table: UncheckedAccount<'info>,
    #[account(address = LUT_PROGRAM_ID)]
    /// CHECK: lut_program is the Address Lookup Table program.
    pub lut_program: UncheckedAccount<'info>,
    pub arcium_program: Program<'info, Arcium>,
    pub system_program: Program<'info, System>,
}}
'''

# extra accounts per queue struct and callback struct
MKT_MUT = "    #[account(mut, seeds = [SEED_MARKET, &market.id.to_le_bytes()], bump = market.bump)]\n    pub market: Box<Account<'info, PrivMarket>>,\n"
ACCT_OWNER = "    #[account(mut, has_one = market @ PErr::WrongMarket, constraint = account.owner == payer.key() @ PErr::NotOwner)]\n    pub account: Box<Account<'info, PrivAccount>>,\n"
ACCT_ANY = "    #[account(mut, has_one = market @ PErr::WrongMarket)]\n    pub account: Box<Account<'info, PrivAccount>>,\n"
TOKEN_IN = '''    #[account(mut, token::mint = market.mint, token::authority = payer)]
    pub payer_token: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = market.vault)]
    pub vault: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
'''
QUEUE_EXTRA = {
 "init_book": MKT_MUT,
 "init_account": MKT_MUT + '''    #[account(init, payer = payer, space = 8 + PrivAccount::INIT_SPACE,
        seeds = [SEED_ACCOUNT, market.key().as_ref(), payer.key().as_ref(), &account_id.to_le_bytes()], bump)]
    pub account: Box<Account<'info, PrivAccount>>,
''' + TOKEN_IN,
 "deposit": MKT_MUT + ACCT_OWNER + TOKEN_IN,
 "withdraw": MKT_MUT + ACCT_OWNER,
 "open_position": MKT_MUT + ACCT_OWNER + '''    #[account(init, payer = payer, space = 8 + NonceGuard::INIT_SPACE,
        seeds = [SEED_NONCE, client_pubkey.as_ref(), &client_nonce.to_le_bytes()], bump)]
    pub nonce_guard: Box<Account<'info, NonceGuard>>,
''',
 "close_position": MKT_MUT + ACCT_OWNER,
 "liquidate": MKT_MUT + ACCT_ANY + '''    #[account(init_if_needed, payer = payer, space = 8 + LiqReward::INIT_SPACE,
        seeds = [SEED_REWARD, market.key().as_ref(), payer.key().as_ref()], bump)]
    pub reward: Box<Account<'info, LiqReward>>,
''',
 "refresh_view": MKT_MUT + ACCT_OWNER,
 "lp_withdraw_check": MKT_MUT,
}
QUEUE_IXARGS = {
 "init_book": "computation_offset: u64",
 "init_account": "computation_offset: u64, account_id: u64",
 "deposit": "computation_offset: u64",
 "withdraw": "computation_offset: u64",
 "open_position": "computation_offset: u64, client_pubkey: [u8; 32], client_nonce: u128",
 "close_position": "computation_offset: u64",
 "liquidate": "computation_offset: u64",
 "refresh_view": "computation_offset: u64",
 "lp_withdraw_check": "computation_offset: u64",
}
STRUCT_NAME = {"init_book":"InitBook","init_account":"OpenAccount","deposit":"Deposit","withdraw":"Withdraw","open_position":"OpenPosition","close_position":"ClosePosition","liquidate":"Liquidate","refresh_view":"RefreshView","lp_withdraw_check":"LpWithdraw"}
CB_EXTRA = {
 "init_book": "    #[account(mut)]\n    pub market: Box<Account<'info, PrivMarket>>,\n",
 "lp_withdraw_check": "    #[account(mut)]\n    pub market: Box<Account<'info, PrivMarket>>,\n",
 "liquidate": "    #[account(mut)]\n    pub market: Box<Account<'info, PrivMarket>>,\n    #[account(mut)]\n    pub account: Box<Account<'info, PrivAccount>>,\n    #[account(mut)]\n    pub reward: Box<Account<'info, LiqReward>>,\n",
}
for n in CIRCUITS:
    CB_EXTRA.setdefault(n, "    #[account(mut)]\n    pub market: Box<Account<'info, PrivMarket>>,\n    #[account(mut)]\n    pub account: Box<Account<'info, PrivAccount>>,\n")

gen = []
for n in CIRCUITS:
    C, U = camel(n), n.upper()
    gen.append(ARC_INIT.format(n=n, C=C))
    gen.append(f'#[queue_computation_accounts("{n}", payer)]\n#[derive(Accounts)]\n#[instruction({QUEUE_IXARGS[n]})]\npub struct {STRUCT_NAME[n]}<\'info> {{\n    #[account(mut)]\n    pub payer: Signer<\'info>,\n' + ARC_QUEUE_FIELDS.replace("{U}", U) + QUEUE_EXTRA[n] + "}\n")
    gen.append(f'#[callback_accounts("{n}")]\n#[derive(Accounts)]\npub struct {C}Callback<\'info> {{\n' + ARC_CB_FIELDS.replace("{U}", U) + CB_EXTRA[n] + "}\n")

consts = "\n".join(f'const COMP_DEF_OFFSET_{n.upper()}: u32 = comp_def_offset("{n}");' for n in CIRCUITS)
init_fns = "\n".join(f'''    pub fn init_{n}_comp_def(ctx: Context<Init{camel(n)}CompDef>) -> Result<()> {{
        init_computation_def(ctx.accounts, None)?;
        Ok(())
    }}''' for n in CIRCUITS)

src = open(os.path.join(HERE, "program_body.rs")).read()
src = src.replace("//@@CONSTS@@", consts).replace("//@@INIT_FNS@@", init_fns).replace("//@@GENERATED@@", "\n".join(gen))
open(OUT, "w").write(src)
print("wrote", OUT, len(src.splitlines()), "lines")
