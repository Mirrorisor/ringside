# Mandate vaults: design note (V PR0)

Status: design for devnet, mock USDC only. A build without the `devnet` feature refuses `create_vault`
(`vault-tests` allows it for the native tests only and does not build for SBF without `devnet`). Nothing here is on
any cluster yet. Mainnet waits for the outside
audit and a legal view on pooled funds (decision 8).

A mandate vault pools depositors' USDC behind one manager (a person or an AI agent). The manager trades
private positions on `ringside_zk_perps`; a new program, `ringside_vaults`, owns those positions through a
data-less program address and checks every public mandate rule before it calls `ringside_zk_perps`. The
strategy stays hidden; the rules, the money and the loss budget are public.

This note fixes the account layouts, the mandate fields, the share, fee and epoch rules and the PR order, so
the program PRs (V PR1 to PR5) have one reference. Source plan: "Ringside: mandate vaults build plan" (decided
11 and 12 Dec 2026) with the attack review's changes (decided 13 Dec 2026).

## What is checked where

| Rule | Example | Checked by | Proof |
|---|---|---|---|
| Allowed markets | up to 8 private markets | `ringside_vaults`, from `ZkAccount.market` | no |
| Largest tier | tier index 1 (1,000 USDC) | `ringside_vaults`, from `tier_index` | no |
| Most open positions | 6 in total, 2 per market | `ringside_vaults`, from its position count | no |
| Most leverage per position | 3x | open proof, with `OwnerLimits.max_lev` as `maxLev` | existing open proof |
| Largest notional per position | 5,000 USDC | open proof, with `OwnerLimits.max_notional` | existing open proof |
| Allowed sides | long only | `MandateCheck` (phase 4, V PR11 and PR12) | new small circuit |
| Drawdown budget | never below 80% of the high-water mark | `ringside_vaults`, from the floor (below) | no |
| Daily loss limit | share price at most 5% below the day's start | `ringside_vaults`, from the floor | no |
| Direction flips per day | at most 4 | `ringside_vaults`, from opens within the day (side is hidden, so this counts close-then-open turns; see below) | no |
| Holding time | close within 72 h; no close in the first 10 min | `ringside_vaults`, from open and close times; anyone may force a close after the limit | no |
| Share of a market | vault tiers at most 25% of the market's open-interest room | `ringside_vaults`, from `liable_tier_total` | no |

Only leverage, size and side touch hidden data. Everything else is read from public fields.

### The floor, and why the loss limits need no proof

A private position can lose at most its tier (collateral plus open fee), and the tier leaves the vault's USDC
account when the position opens. So the USDC still in the vault, counting every open position as worthless,
is a value the vault can never fall below. That is the floor:

    floor = vault_usdc.amount

Every open must keep, after the tier leaves:

    (floor - tier) / total_shares >= hwm_per_share * (1 - max_drawdown_bps / 10_000)     (drawdown budget)
    (floor - tier) / total_shares >= day_start_price * (1 - daily_loss_bps / 10_000)     (daily loss limit)

Both are per share, with the virtual offset, so a deposit or withdrawal during the day moves neither limit.
Both hold whatever the hidden positions are. The price is that they are conservative: a 20% budget allows at
most 20% of the vault at risk at once.

### Direction flips

Side is hidden, so the program cannot see a flip from long to short. The attack-review limit is enforced as a
cap on turnover: the number of opens in the current UTC day that follow a close in the same market. A manager
who wants to steer losses into a personal account by flipping needs turnover, and turnover is public. With
phase 4 (`MandateCheck`) the circuit can prove the side directly and the cap becomes exact.

## Accounts

All seeds are byte strings followed by keys or little-endian integers.

### `Config` — `["config"]`

One per program, created once by `initialize_config`, which only the program's upgrade authority may call.

| Field | Type | Notes |
|---|---|---|
| `authority` | Pubkey | may pause; handed over in two steps (`propose_authority`, `accept_authority`) |
| `usdc_mint` | Pubkey | the one mint every vault holds: a six-decimal SPL Token mint with no freeze authority (mock USDC). No setter |
| `paused` | bool | while set, no new vault and no deposit. Withdrawals are never paused |
| `bump`, `version` | u8 | |
| `_reserved` | [u8; 64] | zeroed, for later fields |

Token-2022 mints and the Token-2022 program are refused by the account types.

### `Vault` — `["vault", manager, vault_id u64]`

| Field | Type | Notes |
|---|---|---|
| `manager` | Pubkey | the manager's root key (passkey keyring in the client) |
| `vault_id` | u64 | lets one manager run several vaults |
| `usdc_mint` | Pubkey | the config's mint |
| `usdc` | Pubkey | the vault's USDC token account, owned by the vault authority |
| `mandate` | `Mandate` | below; fixed at creation, tighten only |
| `fees` | `FeeTerms` | below; lower only |
| `total_shares` | u64 | excludes the virtual offset |
| `manager_shares` | u64 | mirrors the manager's `Depositor.shares` for the stake rule |
| `open_positions` | u16 | live `VaultPosition`s; 0 means flat |
| `hwm_per_share_q64` | u128 | vault high-water mark per share (drawdown budget) |
| `day` | i64 | UTC day number of `day_start_price_q64` |
| `day_start_price_q64` | u128 | share price at the first action of the day (daily loss limit) |
| `day_reopens` | u16 | opens after a close today (direction-flip cap) |
| `epoch` | u32 | current epoch number |
| `epoch_start_ts` | i64 | start of the trading period |
| `status` | u8 | 0 Active, 1 Settling (opens stopped, waiting to be flat), 2 WindingDown (budget used: no more opens, ever) |
| `created_ts` | i64 | |
| `bump`, `authority_bump`, `usdc_bump` | u8 | |
| `version` | u8 | layout version, 1 |
| `deposits_closed` | bool | set by the manager: no deposit from anyone else (`set_deposits_closed`, reversible) |
| `_reserved` | [u8; 119] | zeroed, for later fields |

### Vault authority — `["vault_auth", vault]`

A program address with no data. It is the `owner` of every `ZkAccount` the vault opens, pays the tier and rent
from the vault, and owns the vault's USDC account, so a settled payout can land nowhere else.

### Vault USDC — `["vault_usdc", vault]`

An SPL token account for `usdc_mint` with `authority = vault authority`.

### `Mandate` (stored on `Vault`)

| Field | Type | Limit |
|---|---|---|
| `markets` | [Pubkey; 8] | `Pubkey::default()` = unused slot; at least one |
| `max_tier_index` | u8 | 0 to 2 |
| `max_positions` | u8 | 1 to 32 |
| `max_positions_per_market` | u8 | 1 to `max_positions` |
| `max_lev_bps` | u32 | becomes `OwnerLimits.max_lev`; tighter than the market's |
| `max_notional` | u64 | micro-USDC; becomes `OwnerLimits.max_notional` |
| `allowed_sides` | u8 | bit 0 long, bit 1 short; 3 = both (phase 4 checks it) |
| `max_drawdown_bps` | u16 | 100 to 5,000 |
| `daily_loss_bps` | u16 | 0 = off; at most `max_drawdown_bps` |
| `max_daily_reopens` | u16 | `u16::MAX` = off |
| `max_hold_secs` | i64 | 0 = off |
| `min_hold_secs` | i64 | below `max_hold_secs` when that is on, and always below `epoch_secs` |
| `max_market_share_bps` | u16 | share of the market's open-interest room |
| `epoch_secs` | i64 | trading period; 1 hour to 30 days, default 7 days |

Tightening means: a market removed, any maximum lowered, any minimum raised, a side bit cleared, a loss limit
lowered. Nothing can loosen after creation (decision 6). A raised minimum holding time applies to positions opened after it
(V PR4), so `VaultPosition` keeps the one it opened under.

### `FeeTerms` (stored on `Vault`)

| Field | Limit |
|---|---|
| `mgmt_fee_bps_per_year` | at most 200 (2%) |
| `perf_fee_bps` | at most 2,000 (20%) above each depositor's own high-water mark |

Both can only go down (decision 5).

### `Depositor` — `["vdep", vault, wallet]`

| Field | Type | Notes |
|---|---|---|
| `vault`, `wallet` | Pubkey | |
| `shares` | u64 | |
| `hwm_per_share_q64` | u128 | own high-water mark for the performance fee |
| `pending_deposit` | u64 | USDC queued for the next flat point (V PR5) |
| `pending_withdraw_shares` | u64 | shares queued for the next flat point (V PR5) |
| `bump`, `version` | u8 | |
| `_reserved` | [u8; 32] | zeroed, for later fields |

### `VaultPosition` — `["vpos", vault, zk_account]` (V PR3)

`zk_account`, `market`, `tier_index`, `tier_amount`, `open_ts`, `close_ts`, `status` (as the vault last saw
it), `bump`. Anyone can `sync` it from the `ZkAccount`; a synced, settled or swept position closes and its
rent goes back to the vault.

### `Trader` — `["vtrader", vault, key]` (V PR9)

Expiry (at most 7 days), daily open limit, caps tighter than the mandate, opens used today. Built on the
passkey plan's `ZkSession`.

### In `ringside_zk_perps`: `OwnerLimits` — `["zklimits", owner]` (V PR1)

`max_lev` and `max_notional` that `request_open` uses when they are tighter than the market's. Tighten only.
For a vault the owner is the vault authority, so the limit is keyed to the vault and fresh keys cannot step
around it. Self-set limits for ordinary traders move to the home tag or the passkey keyring (attack review).

## Shares

Shares use the same virtual offset as the public perps LP (`ringside_perps`: 1,000 virtual shares, 1 virtual
micro-USDC), so the first depositor cannot inflate the price for the next one:

    shares_out = amount * (total_shares + 1_000) / (assets + 1)          (rounds down: the vault keeps dust)
    usdc_out   = shares * (assets + 1) / (total_shares + 1_000)          (rounds down)

`assets` is the vault USDC balance at a flat point. A direct transfer into the vault USDC account raises the
price for everyone already in. A higher price also makes a later deposit's rounding larger, so every deposit
names the fewest shares it accepts (`min_shares`). The SDK quotes it from a fresh read (`depositFromChain`, 0.5%
tolerance) and refuses a deposit that rounding would cut by more than the tolerance. A withdrawal takes no
minimum amount.

## Money in and out

Deposits only at a flat point (`open_positions == 0`), at the exact share price (decision 2). Before epochs
exist (V PR2) a deposit at a flat point mints at once. With epochs (V PR5) deposits queue in
`Depositor.pending_deposit` and become shares when the epoch flips.

Two ways out:

| Way out | When | Price |
|---|---|---|
| At a flat point | the epoch flip (V PR5); before epochs, any flat point | exact value |
| Floor exit (V PR5) | any time | floor / total shares (with the virtual offset), open positions counted as worthless |

The floor exit pays out less than the exit is worth, so it never hurts the holders who stay.

A withdrawal pays only an account the withdrawing wallet owns, never the vault's own USDC account.

**Positions and other people's money.** A withdrawal needs a flat vault. Once positions exist (V PR3), a manager
who keeps one open would hold depositors in, so positions must not be used with other people's money before the
floor exit (V PR5) exists.

## Epochs (V PR5)

1. Active: the manager opens and closes within the mandate until `epoch_start_ts + epoch_secs`.
2. Settling: opens stop. Anyone may force a close of what is left (`vault_force_close`). Positions settle
   (manager, trader keys, or anyone with a valid proof).
3. Flat: `open_positions == 0`. Anyone calls `flip_epoch`: management fee for the elapsed time, performance
   fee per depositor above their own high-water mark, then queued withdrawals, then queued deposits, then the
   new epoch starts.

**Rule for the depositor mark.** Each deposit blends the depositor's `hwm_per_share_q64` into the share-weighted
average of the old mark (on the shares held) and the price (on the new shares); with no shares held the mark
restarts at the price. The performance fee must be charged at the deposit price *before* the blend, which
leaves price <= mark, and a blend happens at no other point. The
order in `flip_epoch` above (fee, then withdrawals, then deposits) keeps to this, and so must instant deposits
and any share transfer. PR5 carries the test `pr5_round_trip_cannot_lower_the_fee_owed` (a placeholder, ignored,
in `tests/tests/vaults.rs`). A blend below the old mark also nets the old shares' loss against the new shares'
gain, so the fee can be lower than per-lot accounting would charge; PR5 decides whether that is the policy.

**How the blended mark affects fees.** A depositor has one mark for all their shares, not one per deposit. The
fee on the old shares is charged before a top-up is blended in (the rule above). A top-up below the mark lowers it, so part of the old shares' loss is set against the new shares' gain: the depositor pays the same
or less than with a mark per deposit. A depositor who leaves entirely starts a new mark on return, so the fee is
due on every way out, the floor exit included. The deposit page says that the mark is blended.

A manager who will not settle can hold the flat point back by up to the 30-day settle window. The floor exit
stays open meanwhile, and the guardian (V PR10) can settle.

## Manager stake

- At creation the manager deposits a stake of at least `MIN_MANAGER_STAKE` (100 USDC on devnet).
- While anyone else holds shares, the manager keeps at least 5% of `total_shares`
  (`MANAGER_STAKE_BPS = 500`). Withdrawals, floor exits and transfers that would break it are refused.
- The stake can be withdrawn only at a flat point, and only below 5% once the manager is the only holder.
- The minimum keeps applying, counted in shares: others can deposit only while the manager holds at least
  `MIN_MANAGER_SHARES`, the shares that 100 USDC bought at the start. A donation cannot meet it and a trading loss
  does not break it. It blocks deposits only, never an exit. A vault emptied to the last share keeps a little dust,
  so buying the minimum again can cost more than 100 USDC.
- The manager can close the vault to new deposits (`set_deposits_closed`). This does not release the 5% that the
  manager must keep while others stay in; how a manager winds a vault down is still to be decided.
- When the last share is withdrawn, the vault's peak price (`hwm_per_share_q64`) starts again at the price of the
  next deposit, and so does the day's starting price. A vault that is winding down takes no deposit, so it is never revived.
- Performance fees are paid only above each depositor's high-water mark (attack review).

## Disclosure (attack review)

- Opt-in: a manager can share their personal positions with depositors through private sharing; the vault
  page shows whether they do.
- The deposit page states plainly that a manager's personal trades cannot be fully seen.
- An AI agent trades with its own short-lived trader key with a daily cap below the mandate, never the
  manager's key (V PR9).

## Events

`PausedSet`, `AuthorityProposed`, `AuthorityAccepted`, `VaultCreated`, `Deposited`, `Withdrawn`, `MandateTightened`, `FeesLowered`, `DepositsClosedSet`, `VaultOpened`, `VaultClosed`,
`PositionSynced`, `EpochFlipped`, `WindDownStarted`, `FloorExit`. The indexer's mandate report (V PR8) is built
from these and from `ZkAccount` state alone.

## Errors

`BadMandate`, `BadFees`, `NotFlat`, `ZeroAmount`, `MathOverflow`, `Unauthorized`, `WrongMint`,
`LoosensMandate`, `RaisesFee`, `StakeTooLow`, `ManagerStakeRule`, `WindingDown`, `InsufficientShares`,
`DustDeposit`, `NotEnabled`, `Paused`, `NotUpgradeAuthority`, `NotPendingAuthority`, `TooFewShares`,
`DepositsClosed`, `PayoutToVault`, `FreezableMint`. Codes are append-only.

## Deploying (devnet)

The program's id has one source, its `declare_id!`. `scripts/devnet.sh` copies it into the SDK, the IDL and
`Anchor.toml` after `anchor keys sync` (`client/scripts/vaults-id.mjs`) and stops if they still differ; commit the
result. The upgrade authority then creates the config once, `npx tsx scripts/init-vaults-config.ts <mint>` in
`client/`: it checks the cluster, the deployed program, the authority and the mint (six-decimal SPL Token, no freeze
authority), shows them and sends only after a "yes".

## Before mainnet

- Vault creation starts from an approved list of managers, not from anyone (the program has no list yet).
- The pause key (the config authority) is a multisig.
- The config refuses a mint with a freeze authority, which mainnet USDC has: decide how that is handled.
- The outside audit and the legal view above.

## PR order

| PR | What | Needs |
|---|---|---|
| V PR0 | this note | nothing |
| V PR1 | `OwnerLimits` in `ringside_zk_perps`; `request_open` uses the tighter caps; direction and loss fields stay in the vault | the zk_perps changes ahead of it in devnet upgrade 2 (launch fill rule, sessions, curve switch) |
| V PR2 | `ringside_vaults` skeleton: `Vault`, authority, USDC account, shares with the virtual offset, `create_vault` with mandate, deposits and withdrawals at flat points, tighten-only mandate and fees | V PR0 |
| V PR3 | `vault_open`, `vault_close`, `vault_refresh`, `vault_settle` by cross-program call; `VaultPosition`; `sync` | V PR1, V PR2 |
| V PR4 | public mandate checks: markets, tiers, counts, holding times with forced close, market share, drawdown budget, daily loss, reopen cap | V PR3 |
| V PR5 | epochs, floor exit, management and performance fees, manager stake rule | V PR3 |

Phases 2 to 5 (clients, keys, side check, research) are in the plan and are not repeated here.

## Tests each PR must carry

- Unit (native `cargo test`): share maths with the virtual offset, fee maths, floor and drawdown rule, epoch
  state machine.
- Program (`tests/tests/vaults.rs`, `solana-program-test` with the native processor): each instruction, each
  rule passing and failing.
- Attacks (`tests/tests/vault_attacks.rs`): payout to any account but the vault's; first-depositor inflation;
  deposit while positions are open; loosening a rule or raising a fee; stranger acting as manager.
- Invariants (`tests-invariants`): a floor exit never lowers what remaining holders get per share; shares
  never exceed what the USDC backs.

## Client SDK (V PR6)

`client/src/vaults/sdk.ts`: vault, authority, USDC and depositor addresses; instruction builders for `create_vault`, `deposit`,
`withdraw`, `tighten_mandate`, `lower_fees`, `set_deposits_closed` and the config instructions (anchor discriminator plus borsh, no IDL file needed); `Config`, `Vault` and `Depositor`
readers; the program's mandate, fee, tightening, share and stake-rule checks for previews; `depositFromChain` for the
minimum shares; numbers that do not fit their field are refused; and the vault master secret, with
position secrets made by the same Poseidon formula as a trader's own (the commitment salt is fresh per open). Still to come, after the outside audit: the vault authority as
a position owner in `ringside_zk_perps` (needs V PR1 and V PR3), and wrapping the master secret to trader keys and the guardian
(V PR9 and V PR10).

## Reports and verify-vault (V PR8)

`client/src/vaults/report.ts`: the vault program's events read from transaction logs (only lines emitted while the vault program
is the innermost running program count, so another program can't forge one; the transaction's `meta.err` decides whether it
took effect, and truncated logs are reported as unknown), a running per-vault ledger for the indexer (a vault is marked
incomplete when a transaction naming it cannot be read), a mandate
report with one plain line per rule, and the checks behind `verify-vault`. `node dist/vaults/verify-vault.js --rpc <url> --vault
<address>` reads only public data and checks that the account is the vault program's, sits at the address its manager and id give,
holds the mint the config names, keeps its USDC in its own account controlled by the vault authority, and that the mandate, fees and 5% stake rule hold. A frozen, delegated or closable USDC account, an unknown account
version or more manager shares than shares in total are problems; a pause, a winding-down vault and closed deposits are
printed, with the program id that was checked. Storing the
ledger in the indexer's database and serving it to the vault page comes with V PR7.
