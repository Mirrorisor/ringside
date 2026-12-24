# Security fixes

Findings from the pre-audit review and what changed. Each entry: what, fix, test.

## F1 (critical): the token's Raydium pool could be taken before `migrate`

**What.** `migrate` created the pool at Raydium's canonical pool address for the token. Raydium's `initialize` is permissionless, so anyone could occupy that address first and `migrate` would then fail for that token.

**Fix.**
- The pool now lives at a PDA of the launch program: seeds `[b"raydium_pool", mint]` (`SEED_RAYDIUM_POOL`, `launch_pool_address(mint)`). `migrate` signs Raydium's `initialize` with the pool-creator seeds and the pool seeds together, so `pool_state` signs. Raydium accepts a non-canonical pool account only when it signs, and only the launch program can sign for this address. Raydium also handles an address that was pre-funded with lamports.
- Everything Raydium derives from the pool (LP mint, token vaults, observation account) is seeded from the pool address and follows it.
- `raydium::pool_address` is renamed `raydium::canonical_pool_address`; new graduations never use it.
- perps stores the pool in `Market.pool` (appended after `creator_fees_locked`, 32 bytes, `Market` is now 260 bytes) at `graduate_market`, and every later price read must use that key. `graduate_market` accepts the launch pool, or the canonical pool only for a curve that migrated before this change: it requires the launch pool address to be passed as a fifth account and to hold no Raydium pool. Markets whose `pool` is all zero (graduated before the field existed) read the canonical pool, as before.
- Clients (keeper, app, `graduation.ts`, `graduation-devnet.ts`) take the pool from `Market.pool`, falling back to the launch pool and then the canonical pool.

**Upgrade.** Existing `Market` accounts need `resize_market` (permissionless, `client/scripts/resize-accounts.ts`, run by `scripts/upgrade.sh`) before the upgraded keeper and relayer start. No re-initialization is needed.

**Tests.** `tests-graduation/tests/pool_address.rs`: migrate succeeds into the launch pool when the canonical pool already exists; migrate succeeds with the pool address and Raydium's derived addresses pre-funded; an outsider cannot create a pool at the launch address; a market that graduated before `pool` was stored keeps the canonical pool; the canonical fallback is refused once a launch pool exists. `graduation.rs` runs the full flow on the new address. `tests/` covers `resize_market` for the new size.

## F3 (high): anyone could initialize the programs first

**What.** `initialize_global` (launch) and `initialize_vault` (perps) could be called by any signer. The first caller became admin, set the fee and insurance recipients, and chose the vault's USDC mint.

**Fix.** Both instructions now take the program's ProgramData account (the upgradeable loader's account at the PDA of the program id, `seeds = [program_id]` under `BPFLoaderUpgradeab1e...`) and require its `upgrade_authority_address` to equal the signing `authority`. This is the same check as the usual `Program` plus `ProgramData` pattern, without the extra `Program` account. A frozen program (no upgrade authority) cannot be initialized. New error `NotUpgradeAuthority` in both programs.

**Scripts.** `init-mainnet.ts` and `bootstrap-devnet.ts` pass the ProgramData account. Because the deployer key is the upgrade authority until it is handed over, initialize first and then move the upgrade authority to the multisig (`scripts/mainnet.sh` lists the new order). When Global or the vault already exist, `init-mainnet.ts` compares every identifying field (admin, fee recipient, insurance recipient, migration authority, fees, USDC mint, price authority, paused) and aborts on any difference.

**Tests.** `tests/tests/flow.rs`: a stranger, the wrong program's ProgramData, a made-up account, an unsigned authority and a frozen program are all refused and nothing is created; the upgrade authority succeeds. The programs run natively in program-test, so the tests write a ProgramData account in the loader's real layout; the program code is unchanged.

## F8 (medium): the launch admin could set any graduation fee

**What.** `set_fees` accepted any launch and graduation fee. `migrate` is permissionless and pays the graduation fee out of the SOL the curve raised, so a fee close to the raise would divert it, and a slightly higher one would make every migration fail. There was also no setter for the recipients or rates, and `migration_authority` was stored but never read.

**Fix.**
- Hard caps in the launch program, enforced by `set_fees` and `initialize_global`: launch fee at most `MAX_LAUNCH_FEE_LAMPORTS` (0.5 SOL); graduation fee at most `MAX_GRADUATION_FEE_LAMPORTS` (2 SOL, 0.1 SOL with the `devnet` feature) and at most `MAX_GRADUATION_FEE_BPS_OF_RAISED` (10%) of the SOL a sold-out curve raises (`graduation_raised_lamports()`, about 87.9 SOL mainnet, 1.46 SOL devnet). The caps sit above the values in use (mainnet 0.02 and 1.5 SOL, devnet 0.05 SOL). Trade fees stay capped at 5% in total (`MAX_TOTAL_TRADE_FEE_BPS`, the sum is now computed in u64).
- `migrate` also clamps the stored fee to the same bound (`graduation_split`), so a value stored before the caps cannot drain a curve.
- Recipients and fee rates have no setter and are fixed at `initialize_global`; a timelocked change was left out as not small enough to add safely. `init-mainnet.ts` now refuses the deployer key or the system address as a recipient, checks its own fees against the caps and prints that the recipients are final. `migration_authority` is kept for layout compatibility and documented as unused.
- New errors, appended at the end of `LaunchError`: `GraduationFeeAboveCap`, `LaunchFeeAboveCap`. No account layout change.

**Tests.** `tests/tests/flow.rs`: fees above the caps (including "raise minus 0.2 SOL" and `u64::MAX`) fail and change nothing, the caps themselves succeed, a stranger cannot call `set_fees`, `initialize_global` refuses an over-cap fee. Unit tests: the caps for both feature sets, and `migrate`'s split leaves the pool funded at the maximum fee on a real sell-out.

## F12 (low): the Raydium create-pool fee was assumed to fit the 0.2 SOL reserve

**What.** `migrate` keeps `POOL_CREATION_RESERVE` (0.2 SOL) for Raydium's create-pool fee (0.15 SOL) and rents. If Raydium raised the fee, the pool creation would fail with an opaque Raydium error.

**Fix.** `migrate` reads `create_pool_fee` from Raydium's AmmConfig and fails first with `PoolReserveTooSmall` if the fee plus `RAYDIUM_RENT_ALLOWANCE` (0.05 SOL) no longer fits the reserve. The constants are documented where they are defined, and the README says to upgrade the program with a larger reserve if that happens. New error `PoolReserveTooSmall`, appended last. No other behaviour change.

**Tests.** Unit: the fee is read correctly from the bytes of the live devnet config (0.15 SOL), a short account is rejected, the boundary of the check.

## Info items

- **Last buy off by one lamport.** On the buy that sells out the curve, `quote_buy` rounded the gross amount up and could charge 1 lamport more than the buyer offered. It is now capped at the offered amount (the surplus is fee). Unit test sweeps offers around the finishing price on five curve states.
- **Docs aligned with code.** SOL/USD may be up to 120 s old (`SOL_PRICE_MAX_AGE`, the README said 60 s); the OI cap default on chain is 1% and `init-mainnet.ts` sets 1.5%. `docs/creator-fee-lock.md` is marked as approved by the founder (2026-11-27).

## Ops: forfeit scan starting point

**What.** The first `treasury.ts forfeits` run with no state file read the launch program's entire signature history.

**Fix.** With no state file the scan now refuses unless `FORFEIT_START_SIGNATURE` (becomes the cursor) or `FORFEIT_START_SLOT` (older transactions are ignored, remembered in the state file as `startSlot`) is set; setting both, or a malformed value, is an error. An existing state file always wins. Logic in `client/src/forfeits.ts` (`parseStart`, `seedState`, `limitToSlot`).

**Tests.** `client/test/forfeits.test.mjs`: refusal message, signature and slot seeding (also surviving an empty scan), existing state wins, input validation, slot trimming.

## F7 (medium): anyone could fill an order at any later time, and the app set no price limit

**What.** `execute_order` is open to any signer and only had a minimum age; the 150-slot expiry gated only the owner's cancel. The app sent an acceptable price of 0, which the program read as "no limit".

**Fix.**
- `request_order` refuses a zero `acceptable_price_q64` for every order, open or close (new error `AcceptablePriceRequired`). `execute_order` always checks the bound; the fill logic is unchanged (worst of mark and spot, caps for an increase long or a close short, floors for the others).
- `execute_order` never fills an order at or after `request_slot + ORDER_EXPIRY_SLOTS`. It refunds the escrow to the owner and closes the order instead (`OrderRejected`, reason 1), so anyone can clear an expired order and the keeper's queue cannot stick. `cancel_order` (owner, same slot threshold) still works. `OrderRejected.reason`: 0 price outside the bound, 1 expired, 2 new open on a pool with no history (F6), 3 increase queued before a pause (F5).
- App: the order ticket has a slippage setting (default 1%, at most 5%, `DEFAULT_SLIPPAGE_BPS` / `MAX_SLIPPAGE_BPS` in `client/src/perps/math.ts`). The acceptable price is the current fill price (worse of mark and spot) moved by it, for opens and closes, and the ticket shows the limit. `buildOrderInstruction` refuses an order with no non-zero bound and slippage above 5%. The copy engine bounds perp orders the same way (slippage capped at 5%) and refuses to build one with no reference price. The devnet scripts bound at 50% around the market's band anchor.

**Upgrade.** None for accounts. An order placed before the upgrade with a zero bound is handled by the fill rule `within` (programs/ringside_perps/src/lib.rs, `execute_order`): a zero-bound increase LONG and a zero-bound close SHORT are refunded; a zero-bound increase SHORT and a zero-bound close LONG are filled with no price limit. Only orders queued inside their 150 slots (~60 s) around the upgrade can be in that state.

**Tests.** `tests/tests/flow.rs`: `orders_need_a_non_zero_acceptable_price`, `a_price_outside_the_bound_refunds_the_order`, `an_expired_order_is_never_filled_and_always_refundable` (refund by execute, by the owner's cancel, and a fill just inside the expiry). `client/test/perps.test.mjs`: builder and slippage rules.

## F6 (medium): the pool TWAP fell back to the live pool price

**What.** `pool_twap_x32` returned the instantaneous pool price when there was no observation history, only Raydium's first observation, or the newest observation was over 300 s old, and it extended the cumulative to now at the live price. It also read raw vault balances, which include Raydium's accrued fees and any donation.

**Fix.**
- The mark never uses the live pool price. `pool_twap_x32` now returns a TWAP only when an observation at least 300 s old exists and the newest observation has a predecessor to take a price from; the cumulative is extended from the newest observation to now at the last observed price (the average over the newest observed interval), so a stale newest observation or a donation cannot move it.
- Until then (a fresh graduation) the market is priced at the curve's final price, stored at `graduate_market` in `Market.grad_price_q64` (markets that graduated before it existed use their band anchor). `PriceView.warming` is set, closes work at that price with the band applied, and an open or increase is refunded at fill (`OrderRejected`, reason 2).
- Vault balances are net of the pool's accrued protocol, fund and creator fees (PoolState offsets 341, 357, 397; older pool accounts hold zero at 397) wherever they are used: spot, the OI cap's SOL reserve. Spot still takes part in the worst-of fill, which can only make a fill worse for the trader.
- `Market` grows by `grad_price_q64`, `vol_snap_slot`, `vol_snap_fees` (see F4), 292 bytes in all. The app and `client/src/perps/pool.ts` mirror the rules.

**Upgrade.** Run `resize_market` on every market (`client/scripts/resize-accounts.ts`, run by `scripts/upgrade.sh`; `MARKET_LEN` is now 292) before the keeper and relayer restart. The new fields read as zero. Pools that are already graduated need observation history to open again: any swap, then 5 minutes.

**Tests.** `tests-graduation/tests/pool_twap.rs`: a swap and crank in one transaction on a fresh pool do not move the mark; opens are refused until the pool has history, then fill, and a position opened before graduation closes with no history; the mark follows the TWAP once history exists; a donation to both vaults does not move the mark; the fee offsets match Raydium's real `PoolState`. `graduation.rs` follows the mark through a dump with the extra observation. Unit tests in `lib.rs` cover the TWAP edge cases.

## F4 (high): the Tier 0 market cap could be filled cheaply

**What.** `create_market` is permissionless and a slot freed only on graduation or after 7 days with no curve trade at all, so a dust trade kept a slot alive.

**Fix.**
- Volume based retirement. A Tier 0 market keeps a window start (`vol_snap_slot`, `vol_snap_fees`: the slot and the curve's `creator_fees_locked` then). That counter grows with every curve trade and only falls on a forfeit or a post-sellout claim, so it is a cheap volume proxy that needs nothing from the launch program. `retire_market` is allowed with no open interest when the window is at least `RETIRE_IDLE_SLOTS` (~7 days) old and the counter grew by less than `RETIRE_MAX_VOLUME_FEES` (12,000,000 lamports on mainnet, about 5 SOL of volume at the 30 bps creator fee; 200,000 on devnet), or, as before, when the curve has had no trade for that long. A fall in the counter is never quiet. `crank_funding` starts the window when there is none and rolls it forward after a full window with enough volume.
- New `admin_retire_market`: the vault authority retires any Tier 0 market with no open interest at any time.
- Not done: a minimum curve depth at `create_market`. The launch flow creates the token and the market back to back, and a depth check at creation would not stop an attacker from buying in and selling out afterwards. The volume rule is what makes holding a slot cost money.

**Upgrade.** `resize_market` (above). A market created before the upgrade starts its window at the keeper's next `crank_funding`; the old no-trade-for-7-days rule still applies to it meanwhile.

**Tests.** `tests/tests/flow.rs`: `retire_by_volume_dust_does_not_keep_a_slot_alive`, `retire_by_volume_real_volume_keeps_the_market`, `retire_requires_no_open_interest_and_admin_retires_any_flat_market`; unit test `retirement_windows`.

## F11 (low): `graduate_market` wiped an admin's reduce-only setting

**What.** `graduate_market` set `reduce_only = adl_mode`.

**Fix.** It now keeps the flag: `reduce_only = adl_mode || (reduce_only && market was not retired)`. Retirement also sets the flag and ends at graduation, because the market is live again at Tier 1.

**Tests.** `tests-graduation/tests/pool_twap.rs`: `graduation_keeps_an_admin_reduce_only_setting`, `graduation_clears_only_the_retirement_flag`.

## F13 (low): the first `create_market` caller set the band anchor from the instantaneous curve price

**What.** The anchor was `curve.last_price_q64`, so pumping the curve, creating the market and selling back parked the band far from fair value.

**Fix.** The anchor is the curve's TWAP over the 750-slot window (`curve.twap_q64`, the same read Tier 0 pricing uses).

**Tests.** `tests/tests/flow.rs`: `market_anchor_is_the_curve_twap_not_its_instantaneous_price`.

## F2 (high): an unlocked LP withdrawal request was a permanent, free exit

**What.** `withdraw_liquidity` only required `now >= unlock_ts`. A request never expired, its shares kept earning, and cancelling was free, so after one request and the 24 h wait an LP could leave instantly at any later moment, for example ahead of a large trader profit or ADL (LP assets exclude unrealised trader PnL).

**Fix.**
- Claim window: a request can be completed from `unlock_ts` to `unlock_ts + WITHDRAWAL_WINDOW_SECONDS` (24 h; 600 s with the `devnet` feature). After that it is expired: completing fails with `WithdrawalExpired`, and requesting again restarts the delay (the shares stay in the request until completed or cancelled).
- Lower-of price: `request_withdrawal` records the vault's LP assets and total shares (`request_assets`, `request_total_shares`, appended to `WithdrawalRequest`). `withdraw_liquidity` pays the lower of the value of the shares at that recorded price and at the current one. A gain after the request stays with the remaining LPs; a loss is borne by the leaver. Any later `request_withdrawal` on the same request refreshes the recorded price and restarts the delay, so it can only be re-recorded at a cost of another wait.
- `request_withdrawal` now takes `vault` and `vault_usdc` (read-only) to read the price.

**Upgrade.** `WithdrawalRequest` grew by 16 bytes (73 bytes with the discriminator; 81 after N5 below). Existing requests must be grown with the permissionless `resize_withdrawal` (`client/scripts/resize-accounts.ts` does it, run by `scripts/upgrade.sh`); a stored `request_total_shares` of zero means "no recorded price" and is paid at the current price. Requests made before the upgrade have normally passed their window and need a new request anyway; they can be cancelled after the resize.

**Tests.** `tests/tests/flow.rs`: `f2_expired_withdrawal_cannot_complete_and_re_request_restarts_the_delay` (last second of the window pays, the next is refused, re-request is locked again and burns exactly the request's shares) and `f2_withdrawal_pays_the_lower_of_request_and_completion_price` (price up and price down).

## F9 (medium): first-depositor and empty-vault share inflation

**What.** `shares_for` minted 1:1 into an empty vault and whenever LP assets were zero. An attacker could deposit one unit, donate USDC straight to the vault's token account, and leave the next depositor with about one share; and a vault with shares but no assets minted new deposits against worthless old shares.

**Fix.** Every share/asset conversion adds `VIRTUAL_SHARES = 1_000` and `VIRTUAL_ASSETS = 1` to the pool (`shares_for` on deposit, `assets_for_shares` on redeem), both rounding down so the vault keeps the remainder. Donated USDC is mostly absorbed by the virtual shares, so the attack loses money and a victim's rounding loss is under one share. Deposits (`deposit_liquidity`, `deposit_to_treasury`) and `compound_protocol_fees` are refused with `VaultHasNoAssets` while shares exist but LP assets are zero. Share counts are `u64`, so a vault's shares are checked against overflow (about 18 billion USDC at the initial price of 1 unit per thousand shares).

**Operational.** The virtual shares make the attack cost about 1000x the victim's loss but do not remove it for the very first real depositor, so `init-mainnet.ts` makes a seed deposit itself (`SEED_DEPOSIT_USDC`, default 1000) with `deposit_to_treasury` right after `set_treasury` and before the admin handover. The shares are minted to the treasury (the multisig), so they are protocol-owned and the deployer key cannot withdraw them. The vault is never announced or opened before it. The script checks the wallet's USDC before sending anything and skips the deposit when `total_shares > 0`.

**Upgrade.** None for accounts. On a vault whose shares were minted 1:1, the virtual shares own `VIRTUAL_SHARES / (total_shares + VIRTUAL_SHARES)` of the pool (0.0001% of a $1,000 vault), so share values drop by that much on upgrade.

**Tests.** Unit: donation attack, zero-asset refusal, rounding in the vault's favour (`programs/ringside_perps`). `tests/tests/flow.rs`: `f9_donation_to_an_empty_vault_does_not_steal_the_next_deposit`, `f9_vault_with_shares_but_no_assets_refuses_deposits`.

## F5 (medium): perps could never be paused, and insurance was never spent

**What.** `vault.paused` was only ever written to false. `market.insurance` only grew, was excluded from LP assets, yet `check_budget` counted it as offsetting trader profit.

**Fix.**
- `set_paused(paused)` (vault admin). While paused: `request_order` increases and `deposit_liquidity` / `deposit_to_treasury` fail with `Paused`, and `execute_order` refunds an increase queued before the pause (`OrderRejected`, reason 3). Still allowed: close and reduce orders (request and fill), `cancel_order`, `liquidate`, `auto_deleverage`, all three LP withdrawal steps, `crank_funding`, `refresh_sol_price`, `compound_protocol_fees`, fee claims, market admin calls and `graduate_market`. (`request_order` used to refuse closes too once paused.)
- Insurance rule: after every settlement (close, liquidation, ADL) the market's insurance is applied to its net trader profit `trader_net_pnl` (what LPs have lost on that market, including losses beyond a trader's collateral): `spend = min(insurance, trader_net_pnl)` leaves `market.insurance` and `vault.reserved` and reduces `trader_net_pnl` by the same amount. The USDC stays in the vault and becomes LP assets, so LPs bear a payout only after the market's insurance is used up. Afterwards a market has no insurance or no net profit, so `trader_net_pnl` is net of insurance, `check_budget` compares it directly with the budget, and unspent insurance never offsets anything. `vault.reserved` stays equal to protocol fees + creator fees + insurance. New events `PausedSet`, `InsuranceSpent`.

**Upgrade.** No layout change. Existing markets' `trader_net_pnl` is gross of insurance until their next settlement, when the rule applies to all of it.

**Tests.** `f5_pause_is_admin_only_blocks_opens_and_deposits_but_not_exits` (non-admin refused; opens, deposits blocked; queued increase refunded; close, withdrawal, liquidation allowed; resume) and `f5_insurance_pays_a_profitable_close_before_lps_do` (LP assets change by exactly the insurance spent, with and without insurance). Unit tests cover the sweep and budget.

## F10 (low): ADL mode never cleared, and anyone could ADL any winner

**What.** The budget compares lifetime net trader profit with the current LP value, so LP withdrawals alone could tip a market into ADL for good, and in ADL anyone could force-close any profitable position at the mark.

**Fix.**
- `check_budget` clears `adl_mode` when `trader_net_pnl` is at or under 80% of the budget (`ADL_CLEAR_BPS`), wherever it runs (fills, liquidations) and at the start of `auto_deleverage`, which then returns without closing anything. `reduce_only` stays set (it can also be set by hand); the admin lifts it with `set_market_limits(…, false)`.
- ADL ordering cannot be enforced on chain: the program cannot list a market's positions, and a caller can always omit a better one. What is enforced: remaining accounts after the price accounts (Tier 1+: after the 4 pool accounts) are other positions of the same market, and each must have a profit ratio (PnL net of funding / collateral) no higher than the target's, else `AdlWrongTarget`. The keeper passes the next-ranked positions and retries without them if its estimate disagrees with the real mark. There is no keeper role on chain to restrict the call to. ADL still pays at the mark (better than the worst-of fill of a voluntary close) and charges no fee, so a forced close costs the target only its future upside.

**Tests.** `f10_adl_mode_clears_once_the_market_recovers_and_not_before` (hysteresis, clearing call closes nobody, admin reopens) and `f10_adl_rejects_a_target_when_a_higher_profit_ratio_position_is_passed`. Unit test for the budget and hysteresis. `client/test/adl-rank.test.mjs` for the keeper's order.

## N1 (medium): the pool TWAP extended the newest observed interval over the rest of the window

**What.** `pool_twap_x32` extended the cumulative from the newest observation to now at the price of the newest observed interval. A short pool move recorded by the last observation then stood for the whole window while the pool stayed quiet.

**Fix.** The TWAP is taken only between real observations: from the newest observation at least `POOL_TWAP_SECONDS` (300 s) older than the newest one, to the newest one (`pool_twap_obs`), so it always spans at least a full window of real observations and never extends past the newest. If there is no such pair the market is warming as before. If the newest observation is more than 300 s old the market is also `warming` (opens and increases are refunded; closes, liquidations and ADL work) and is priced from the last TWAP over real observations; any swap makes it fresh again. No account layout change. `client/src/perps/pool.ts` and the app mirror it (`poolTwapObs`).

**Tests.** `n1_a_short_pool_manipulation_then_quiet_does_not_set_the_mark_and_blocks_opens` (tests-graduation, real Raydium), `n1_a_short_pump_followed_by_quiet_is_not_extrapolated` and the other `pool_twap` unit tests, and the client `pool TWAP` test.

## N2 (low): the band anchor in a token's creation slot was the live price

**What.** For a curve younger than one TWAP window, `Curve::twap_q64` is the live price (in the creation slot) or an average that is mostly the live price, so a same-slot buy, `create_market`, sell sequence could set the anchor.

**Fix.** `create_market` anchors at the curve's launch price (`ringside_launch::initial_price_q64()`, the virtual reserves at launch) when `slot - created_slot < TWAP_WINDOW_SLOTS`, and at the curve TWAP after that.

**Tests.** `n2_young_curve_anchors_at_the_launch_price` (tests/flow.rs). Test setups that create a market now first let the curve age one window.

## N3 (info): upgrade note for zero-bound orders was wrong for shorts

The F7 upgrade note above now describes the fill rule as coded: of the orders queued with a zero bound, the increase SHORT is filled with no floor and the close SHORT is refunded (the increase LONG is refunded and the close LONG filled).

## N4 (info): `pool_fee_total` comment offsets

The comment said 349/365; the code reads the token 0 halves at 341/357 (349/365 are token 1's). Comment only.

## N5 (medium): cancel and re-request kept a withdrawal claimable half of the time

**What.** `cancel_withdrawal` was free and immediate, so an LP could cancel and re-request every 48 hours and always hold a claimable request for half of the time.

**Fix.** After a cancel the next `request_withdrawal` must wait `WITHDRAWAL_RECANCEL_COOLDOWN` (24 h; 120 s with the `devnet` feature, like the delay). An unclaimed request that passed its window counts as a cancel at its expiry. `cancel_withdrawal` no longer closes the request account: it empties it and stores `cancel_ts`, a new `i64` appended to `WithdrawalRequest` (81 bytes with the discriminator). Adding to an open request, and a first request, have no cooldown. New error `WithdrawalCooldown` (last in `PerpsError`).

**Upgrade.** Run `resize_withdrawal` on existing requests (`client/scripts/resize-accounts.ts`; `WITHDRAWAL_LEN` is now 81); `cancel_ts` reads as zero (never cancelled).

**Tests.** `n5_cancel_then_re_request_waits_out_the_cooldown`, `n5_adding_to_an_open_request_and_a_first_request_have_no_cooldown`, and `f2_expired_withdrawal_cannot_complete_and_re_request_restarts_the_delay` (expiry cooldown); the layout pin is `withdrawal_request_size_matches_resize_script`.

## Z1 (critical): private fills on a launch market used the lagging band anchor

**What.** A ZK market priced from a ringside_perps market (`PriceSource::PerpsMarket`) filled opens and closes at the perps market's `band_anchor_q64`. The anchor follows the TWAP by at most 15% per 750-slot window, and only when the perps market is touched, while the token trades on the curve at its live price. Anyone who saw the price move could ask to open on the side the anchor was about to follow, and close once it had (attack review of 13 Dec 2026, risk 1). Public perps charge the worse of mark and spot; the ZK program never learns the side, so it cannot.

**Fix.** On these markets `fill_open` and `fill_close` also read the curve (and the pool, observation and vaults from tier 1, as perps' `price_view` does), and fill only while both the TWAP and the spot price lie inside the market's `band_bps` around the anchor they fill at. Otherwise they fail with the new error `SpotOutsideBand` (appended to `ZkError` after the keyring errors, followed by `StaleAnchor`) and the keeper retries. The TWAP check stops one transaction from pushing spot back to the anchor for the fill. An open that never gets a current anchor ends at the end of its window by the existing path (collateral back, open fee to insurance); a pending close waits and is still watched for range. `forfeit` is unchanged: liquidations use the mark, as in public perps. Remaining accounts for fills on these markets are now `[perps market, curve, pool, observation, token vault, wSOL vault]` (the last four from tier 1). No account layout or `MarketParams` change.

**Not in this fix.** The keeper fill reward, the launch-market open-interest cap and the three-window wait after the cross from the same plan. The keeper does not serve perps-priced ZK markets yet, and the page only closes Tier 0 ones (it cranks the perps market in the same transaction).

**Still disabled (ZKP-01).** `validate_params` still refuses a `PerpsMarket` source with `PriceSourceDisabled`, so `init_market` cannot create a launch market (and `set_params` cannot change a market's source at all). Only the `request_open` refusal was lifted. Before a reviewed program upgrade lifts the creation refusal:
- a launch keeper must observe every launch position at least once per `max_mark_age_slots` (otherwise a gap restarts the out-of-range clock after a late close request, which then gets the penalty waiver) and crank before it fills;
- `max_mark_age_slots` must be capped at `TWAP_WINDOW_SLOTS` (750) for launch markets, or `current_mark` must refuse an anchor a crank would roll, because `forfeit` and `mark_out_of_range` still read a fresh but unrolled anchor;
- `keeper_reward <= open_fee + close_fee` must be enforced or on the deploy checklist (the program now enforces `keeper_reward <= open_fee`, and a forfeit pays at most the fee the position paid);
- the page must be able to close graduated (Tier 1) launch markets;
- the target cluster must be checked for existing `PerpsMarket` markets, since `request_open` no longer refuses them.

**Tests.** `state.rs` unit tests (`within_band_is_the_floored_band_around_the_anchor`, `launch_fill_rule_*`) and `tests/tests/zk_launch_fill.rs`: an open is refused while spot or the TWAP is 5% from the anchor, without the curve or with another market's curve, and fills at the anchor once both are inside the band; an open that never gets there expires with its window; a close waits the same way and fills at the caught-up anchor.

## F-Z3: `settle` checks the payout cap on chain

**What.** A settle payout is now bounded by the program itself, not only by the settle circuit: no account is paid more than its own cap.

**Fix.** `settle` first checks `p <= collateral * max_payout_mult` (the account's own snapshot, computed in `u128`) and fails with the new error `PayoutAboveCap` before it reads the proof. A forged settle can then take at most that account's own cap, which is already reserved. No account layout or argument change.

**Tests.** `payout_cap_is_collateral_times_mult` (unit, including the widest operands) and `settle_over_cap_is_refused_before_the_proof` in `tests/tests/zk_settle_cap.rs`: on a Closed account with a junk proof, `C * M + 1` gives `PayoutAboveCap` and `C * M` gives `BadProof`, so the cap runs before the verifier.

## F-Z4: the funding rate is bounded over 50 years and the funding index saturates

**What.** The cumulative funding index stays within the circuits' 2^80 limit: parameter validation bounds the rate over a long horizon, the index saturates instead of failing, and new positions are refused close to the limit.

**Fix.**
- `validate_params` requires `max_rate_per_hour * FUNDING_HORIZON_SECS / 3600 <= INDEX_MAX` (50 years; `INDEX_MAX = 2^80 - 1`). Pilot values pass by many orders of magnitude, and lowering the rate through `set_params` is always valid.
- `accrue_funding` saturates at `INDEX_MAX` and no longer fails on size, so `crank_funding`, `set_params`, `fill_open`, `fill_close`, `forfeit` and `refresh` keep working. A saturated index under-charges funding from then on, a cost to the LP of a misconfigured market.
- `request_open` refuses new positions with the new error `FundingNearLimit` when `funding_index + fmax + refresh_slack` would pass `INDEX_MAX`. The check runs before the proof; `fill_open` does not repeat it, and `refresh` stays allowed.

**Errors.** `PayoutAboveCap` and `FundingNearLimit` are appended to `ZkError` after `StaleAnchor`. Match them by name, not by number.

**Tests.** Unit: `validate_params_bounds_rate_by_fifty_years`, `accrue_funding_saturates_at_the_index_limit`. Integration, in `tests/tests/zk_funding_limit.rs`: `fz4_saturated_index_keeps_close_forfeit_and_set_params_alive` and `request_open_refused_near_the_funding_limit`.

## ZKP-04: refunds no longer depend on the owner's token account

**What.** A refund that cannot be paid to the owner's USDC account is now held for the owner in a claim account, and the request ends either way.

**Fix.**
- Every refund releases the reserve and the OI share first, then routes the money. It goes to `owner_usdc` when that account is usable (token program, initialized, the market's USDC mint, owned by the owner, not frozen), and otherwise to the owner's **claim account** `["zkclaim", market, owner]`: a program-held USDC token account whose authority is the market PDA, created on demand and paid by the filler (one account per market and owner, never closed by the program, so its rent cannot be farmed).
- `withdraw_claim` (new, signed by the owner) moves the whole claim balance to a USDC account of the owner's. A zero balance gives `NothingToClaim`. It works for any account status and touches no market accounting.
- Claim balances are outside the vault, so the vault identity `vault = lp_capital + insurance + escrow` is unchanged.
- A request that nobody can fill is ended by the deterministic fill (OC-07 below) or, at worst, `resolve_stuck_open`; in every case its liability is released when it ends. See also M4 below (only the owner's ATA can fall back to the claim account).

**Client.** `claimPda` and `withdrawClaimIx` in `client/src/zk/program.ts`. The page reads each listed market's claim account and shows a "Refund waiting" row with a **Withdraw** button, which creates the wallet's USDC account in the same transaction when it is missing.

**Tests.** `zkp04_refund_path_blocked_by_missing_owner_token_account` and `zkp04b_dead_request_without_owner_token_account_stays_liable_forever` (in `zk_audit_1215.rs`, now asserting the fixed behaviour), and `tests/tests/zk_claim.rs`: `refund_goes_to_owner_token_account_when_usable`, `refund_to_frozen_owner_account_goes_to_claim`, `withdraw_claim_pays_owner_and_leaves_account_open`, `claim_rent_is_paid_by_the_filler_once`, `lamports_sent_to_the_claim_address_do_not_block_the_refund`, `a_claim_account_that_is_not_the_owners_pda_is_refused`, `vault_invariant_holds_with_claims`. Page: `a claim balance shows a withdraw row per market, and a withdrawn claim drops it`.

## ZKP-09: insurance tops up the payout reserve, is repaid first, and has a capped, delayed sweep

**What.** Insurance now lends to LP capital when the payout reserve would be short, is repaid before LP withdrawals, and can be moved to LP capital only through a delayed, capped sweep.

**Fix.**
- **Top-up.** When `request_open` or `set_params` would leave `lp_capital` below the payout reserve, insurance lends the shortfall to `lp_capital` (keeping 10 keeper rewards) before the `BelowReserve` check; the OI-cap check runs after the top-up. The amount lent is recorded in `ZkMarketExt.ins_lent` and an `InsuranceTopUp` event is emitted.
- **Repay.** Lent insurance is senior to the LP. `lp_withdraw` repays it first (as much as `lp_capital` above the reserve allows), and `repay_insurance` is a permissionless crank that does the same. If every liability has ended and `lp_capital` is 0, the loan is written off (`InsuranceWrittenOff`).
- **Capped, delayed sweep.** The authority can move insurance to `lp_capital` only through `propose_insurance_sweep(amount)`, then `execute_insurance_sweep` after `INSURANCE_SWEEP_DELAY_SECS` (7 days; 1 hour in devnet builds), or `cancel_insurance_sweep`. One sweep is pending at a time, nothing can be swept while insurance is lent, and each sweep moves at most half of the insurance above a floor of max(50 keeper rewards, 1% of escrowed tiers). See also M2 and M3 below.
- All of these move value between `lp_capital` and `insurance` only, so the vault identity is unchanged.

**Errors.** `SweepPending`, `SweepNotReady` and `SweepAboveCap` are appended. Match by name.

**Client.** Builders in `client/src/zk/program.ts`. `client/scripts/zk-market-admin.mjs` has `propose-sweep`, `cancel-sweep`, `execute-sweep` and `repay`, and the keeper runs `repay_insurance` when lent insurance can be repaid, or written off once nothing is liable and LP capital is 0. After a repay lands it waits an hour before the next one for that market; a failed repay is tried again on the next pass.

**Tests.** `tests/tests/zk_insurance.rs`: `insurance_tops_up_the_reserve_when_lp_is_short`, `top_up_also_lets_the_oi_cap_see_the_topped_up_capital`, `top_up_keeps_ten_keeper_rewards`, `lp_withdraw_repays_lent_insurance_first`, `lp_withdraw_is_limited_to_capital_above_the_reserve`, `repay_insurance_crank_is_permissionless_and_idempotent`, `lent_insurance_absorbs_payouts_and_is_written_off`, `insurance_sweep_waits_for_its_delay_and_is_capped`, `insurance_sweep_refused_while_insurance_is_lent`, `insurance_sweep_with_nothing_above_floor_fails`, `insurance_sweep_floor_holds_with_a_live_request`. Keeper: the repay crank tests in `client/test/zk-keeper.test.mjs`.

## OC-07 and ZKP-06: each private open has one fill price, fixed by the price source's history

**What.** A pending open now fills at the first price its source published after the request, whoever fills it and whenever. A request that cannot open at that price is refunded, and on Pyth markets "after the request" is measured in Pyth's own publish times.

**Fix.**
- Each pending open has one fill price, fixed by the price source's own history. On Authority markets it is the first mark-ring entry (`ZkMarketExt`) posted after the request slot. On Pyth markets it is the unique update of the feed with `prev_publish_time <= T_req < publish_time`, read from any account owned by the Pyth receiver (a filler may post the historical update). `T_req = max(P0, closed_ts)`, where P0 is the publish time of the price the request read (ZKP-06).
- Outcome: no fill price in the window (Authority: none before `window_end`; Pyth: published more than `PYTH_TARGET_MAX_SECS` = 60 s after `T_req`), an unusable price, a price outside the proven band or range, or changed parameters refund the whole tier, open fee included. Otherwise the position opens at the fill price. Executed after the window it opens and its close is requested in the same instruction (the late path).
- `fill_close` uses the same `T_req` rule for its "newer price" check.
- Close fills are deterministic too: a pending close is filled at the first price its source published after the request, whoever fills it and whenever. On Authority markets that is the first mark-ring entry posted after the request slot; on Pyth markets the unique update of the feed with `prev_publish_time <= T_req < publish_time`, passed from any receiver account (a filler may post the historical update). A close price that has since gone stale still fills. `fill_close` takes the market's `ext` account now. An Authority close whose first mark the ring can no longer show (a request older than the extension, or a ring that wrapped past it) falls back to the current-mark rule. A Pyth close whose one target update is unusable (confidence over 2%, price <= 0, or not representable) can never fill, so `fill_close`, given that update, puts the account back to Open instead (see "Unusable Pyth close target" below); a close that keeps a relief (see below) stays pending and is forfeited with it. PerpsMarket markets keep the current-mark rule. Tests: `tests/tests/zk_close_target.rs`.
- `resolve_stuck_open` (authority only, new): after `STUCK_OPEN_SLOTS` (about a day) past the window it ends a pending open that `fill_open` cannot end with proof. On Authority markets it is allowed only when the fill price can no longer be shown on chain (the 64-entry ring wrapped past the request, or the request is older than the market's extension), and then returns the collateral while the open fee goes to insurance; while the ring still shows the price it fails with `FillEvidenceAvailable` and anyone ends the request with `fill_open`. On Pyth markets the program cannot prove that no qualifying update exists, so it stays available after the delay and returns the whole tier, open fee included. Only the authority can call it, so the trader has no option. The full refund removes only the fee bonus. Traders can post the Pyth fill from the page (see "Trader-posted Pyth fills" below), but through the operator's proxy, so this is only partly addressed (see "Before mainnet" in `docs/zk-devnet.md`). On Authority markets the authority also controls when the ring wraps (devnet only), so the backstop there trusts the authority as the mark setter is trusted. On PerpsMarket markets (none can be created) it is refused with `PriceSourceDisabled`; their `fill_open` always ends a request itself. A request that `fill_open` refunds still gets the whole tier back.
- The late path opens at the fill price and requests the close at once. It does not observe the price at execution, so the range, its expiry and funding do not apply between the fill price and the execution; the payout is still capped at collateral times the cap multiple, and the close fills at the next newer price.
- An `OpenResolved` event records each outcome (Open, LateOpen, Refund).
- PerpsMarket markets, which can no longer be created, keep the old rule.

**Account reuse, no layout change.** While an account is pending, `close_mark_q64` holds P0 (0 if unknown or not Pyth). The open zeroes it, and every refund leaves it 0. `fill_open` also takes `ext` now.

**Errors.** `NotFillTarget`, `MarkHistoryWrapped` and `OpenNotStuck` are appended after `NothingToClaim`; `FillEvidenceAvailable` is appended after `MarketPaused`. `PriceNotNewer` also means "the fill price has not been published yet". Match by name.

**Tests.** Unit: `authority_open_target_is_the_first_ring_entry_after_the_request`, `pyth_open_target_is_the_unique_update_after_the_request`, `request_time_is_the_later_of_p0_and_the_validator_time`. Integration: `tests/tests/zk_fill_target.rs` (first mark wins, refunds carry the fee, late path, legacy refund, ring wrap and the backstop, `authority_stuck_open_with_the_ring_not_wrapped_is_refused`, `legacy_stuck_open_returns_the_collateral_only`, and `pyth_stuck_open_refunds_the_full_tier` in `zk_pyth.rs`, outcome independent of slot and caller) and the Pyth cases in `tests/tests/zk_pyth.rs` (P0 stored, chain rule, ZKP-06 clock lag for opens and closes, 60 s rule, unusable fill price, dead source, late path).

**Client (OC-07).** `client/src/zk/filltarget.ts` computes the same fill price as the program (the ring entry, or the Pyth update found through Hermes' history and posted with the Pyth receiver before the fill). The keeper fills a pending open only once its fill price exists or its window has passed, and reports (hourly) any pending open still unfilled a minute past its window. With `ZK_RESOLVE_STUCK=1` and the authority key it runs `resolve_stuck_open`; on Pyth markets only when Hermes answers but no longer has the fill price (if Hermes has it, the request is filled at it; if Hermes cannot be reached, nothing is done that pass). The keeper decides on the signed update it posts (the binary Hermes returns, decoded and checked against the feed id), not on Hermes' JSON. Pyth fills need Hermes (`PYTH_API_KEY`), except the refund of a dead source.
- On Authority markets the page offers a **Fill it now** button for its owner's pending open about 12 s after the earliest fill slot if nobody has filled it. Nothing is sent until the owner clicks; the fill is simulated first and the wallet is asked only if the simulation passes. The button is not offered on Pyth markets (the keeper fills those), for a request in the `resolve_stuck_open` range, or after the program has answered `MarkHistoryWrapped`, `NotFillTarget` or `WrongStatus`.
- Every Pyth update the keeper posts is closed afterwards, whether the post or the instruction that used it succeeded or failed (rent returns to the keeper). `npm run zk:keeper -- --pyth-cleanup` closes any posted accounts left by an interrupted run; the keeper also does this at startup and hourly when Hermes is configured.
- Tests: `client/test/zk-filltarget.test.mjs`, the planning and build tests in `zk-keeper.test.mjs`, and the fill-button tests in `zk-page.test.mjs`.

## ZKP-05: forfeit checks every mark posted during grace, and in-range evidence resets the grace clock

**What.** A position is forfeited only if the price stayed out of its range for the whole grace period. On Authority markets `forfeit` checks the mark history itself; on Pyth markets anyone can reset a running clock with a later in-range price update.

**Fix.**
- **Authority markets.** Before forfeiting, `forfeit` scans every mark-ring entry posted at or after `out_of_range_since`. One inside `[lo, hi]`, or a ring that no longer reaches back to the clock's start (it wrapped, or the clock started before the market's extension), resets the clock and returns Ok instead of forfeiting. The existing checks (out of range now, grace elapsed, the gap rule, the ZKP-02 relief) run unchanged after it. A clock started by expiry counts every later entry as out.
- **Pyth markets.** `observe_in_range` (new, permissionless) resets a running clock given one Full-verified update of the feed, from any receiver-owned account, published after the update that started the clock, no later than `range_expiry` and five seconds past the validator time, with usable confidence and a price inside the range. On Authority markets it applies the same ring rule as `forfeit`; PerpsMarket markets get `PriceSourceDisabled`.
- `observe_range` stays the only thing that starts the clock. When it starts or restarts it, it records the source time (the Pyth publish time, else the validator time) as `oor_since_src`. A clock started because the range expired records no earlier than `range_expiry`, so a price published before the expiry is never evidence for it. A refresh, a gap and in-range evidence reset all three clock fields.
- On Pyth markets the reset needs someone to post the evidence. Ringside's keeper does this for every running Pyth clock (it needs Hermes access, `PYTH_API_KEY`); the page posts fills only and does not defend. With no defender running, a Pyth position can still be forfeited after a grace period that was not continuously out of range. On Authority markets the check is in `forfeit` itself and needs no defender.
- Operational note: the ring holds 64 marks. An Authority market that posts more than 64 marks inside one grace period can never show a continuous run, so forfeits keep resetting (fail-safe toward the trader). Keep the mark cadence well under that.

**Account reuse, no layout change.** While an account is Open or PendingClose with a running clock, `close_index` holds `oor_since_src`. A clock started before this release has 0 there: `observe_in_range` refuses it (`NotInRange`) until it restarts, and the forfeit ring check still applies because it uses slots. `forfeit` also takes `ext` now.

**Errors.** `NotInRange` is appended after `OpenNotStuck`. Match by name.

**Tests.** Unit: `ring_grace_verdict_scans_every_mark_since_the_clock_started`, `observe_range_records_the_source_time_only_when_the_clock_starts`, `an_expiry_started_clock_records_no_earlier_than_the_expiry`. Integration: `tests/tests/zk_observe.rs` (evidence from before an expiry refused, continuous forfeit, ring wrap resets, Pyth evidence resets, stale, out-of-range, unusable, future and expired evidence refused, source time recorded, ZKP-02 relief after a reset, legacy clock), the port `zkp05_selective_out_of_range_observation_forfeits_a_mostly_in_range_position` in `zk_audit_1215.rs`, and `zk_audit.rs` `l1_position_back_in_range_inside_the_grace_is_no_longer_forfeited` (it documented this limitation and now asserts the fix).

**Client (ZKP-05).** On Pyth markets the keeper scans Hermes' history for every running clock, from where its last scan stopped up to five seconds before the chain's time, and posts the first in-range update it finds with `observe_in_range`. It does this whatever its own price, and before any forfeit. It forfeits a Pyth position only after a complete scan found no in-range update. A Hermes error is retried with backoff; if it persists, the keeper logs an alert, sends nothing, and asks for the same second again next pass. A Pyth market without `PYTH_API_KEY` gets no fills, defends or forfeits from the keeper, and it logs that once. Tests: the defender and forfeit tests in `client/test/zk-keeper.test.mjs` and the evidence-scan tests in `zk-filltarget.test.mjs`.

## Review follow-ups to the market extension, insurance and claim changes (M2 to M6)

- **M2: a ready sweep proposal expires.** `execute_insurance_sweep` runs only within `INSURANCE_SWEEP_WINDOW_SECS` after the eta (1 day; 1 hour in devnet builds). Later it fails with `SweepExpired`, and an expired proposal no longer blocks `propose_insurance_sweep`, which starts a new full delay.
- **M3: lowering `keeper_reward` does not lower a pending sweep's floor.** The proposal records the keeper reward (`ZkMarketExt.sweep_floor_reward`, taken from `_reserved`, size unchanged), and the floor counts the larger of that and the current reward. A lower reward reaches the floor only through a sweep proposed after the change, so a full delay later. This bounds timing, not the authority: an authority that lowers `keeper_reward` and then proposes still lowers the floor after one full, public delay, down to 1% of escrowed tiers.
- **M4: a filler cannot route a refund to the claim account.** A refund goes to `owner_usdc` when it is usable, and to the claim account only when `owner_usdc` is the owner's associated token account and cannot take it. Any other account fails with `RefundAccountNotOwners`. The owner still cannot block a refund: the ATA address always works.
- **M5: SBF checks.** `scripts/check-zk-sbf.sh` builds the deploy artifact (SBPFv3) and a default-arch build, fails on stack-frame warnings, and runs `tests/tests/zk_sbf.rs` against the SBF program: compute units of request_open (also with an insurance top-up), settle, fill_open (Authority open, refund into a new claim account, and the Pyth late path), and forfeit and observe_in_range scanning a full 64-entry mark ring, against the client's budgets. CI runs the same tests on the devnet build. Since the BLS12-381 switch, program-test cannot run the proof paths; `scripts/check-zk-compute.sh` (CI job `zk-compute`) measures every action on a local 4.3.0 validator instead. Since 22 Dec it also measures a Pyth-priced market (open, fill in the window and on the late path, close, out of range, forfeit), with a local stand-in for the Pyth receiver (`local-e2e/mock-pyth-receiver`).
- **M6: a test that every instruction taking the extension refuses another market's** (`another_markets_ext_account_is_refused`: set_mark, request_open, fill_open, forfeit, observe_in_range, resolve_stuck_open, set_params, lp_withdraw, the three sweep instructions and repay_insurance).

**Errors.** `SweepExpired` and `RefundAccountNotOwners` are appended after `NotInRange`. Match by name.

**Tests.** `insurance_sweep_expires_after_its_window`, `lowering_the_keeper_reward_does_not_lower_a_pending_sweeps_floor`, `a_filler_cannot_route_a_refund_to_the_claim_account` (zk.rs, renamed from `fill_refund_goes_only_to_the_owners_token_account`), `refund_to_another_owners_token_account_is_refused` (zk_claim.rs, was `..._goes_to_claim`), `another_markets_ext_account_is_refused`, the `zk_sbf.rs` checks, and unit tests `sweep_floor_keeps_the_reward_from_the_proposal` and `sweep_window_is_one_day_off_devnet_and_one_hour_on_it`.

## Unusable Pyth close target, and the stuck-open backstop

**What.** (1) On a Pyth market a pending close has exactly one update that can be its price. When that update is unusable, no later update can replace it, so the close could never fill and the position stayed exposed. (2) `resolve_stuck_open` could end a request whose fill price was still available.

**Fix.**
- `fill_close` on a Pyth market, given the update that satisfies `prev_publish_time <= T_req < publish_time` when it is unusable, first observes the range from the pinned feed account (`rem[1]`) exactly as `mark_out_of_range` would, on a price no older than a fill accepts (30 s; an observation alone accepts 120 s, but a revert gives up the chance of relief, so it uses the fresher rule). The grace clock starts or restarts as the rules say. It then puts the account back from `PendingClose` to Open (event `CloseReverted`) unless the program requested the close itself (the late path of `fill_open`, marked by bit 127 of `close_mark_q64` while pending) or a ZKP-02 relief applies to it (the clock started after the request, and the request was made before the range expired). A close that gets the relief stays pending, the call returns Ok (an error would undo the observation), and a later forfeit carries the relief. A close that cannot get it (the position was already out of range when the close was requested, or the range had expired) is reverted, so the owner can refresh or request again. With no fresh pinned price nothing changes. Anyone may call it. Any other update still gives `NotFillTarget` or `PriceNotNewer`.
- The revert undoes the close request (status, and P0 in `close_mark_q64`, 0 while Open). The grace clock fields are not touched by the revert itself. `request_slot` and `closed_ts` are not read while the account is Open and are written again by the next request.
- Why it is no option for the owner: the owner does not choose whether the target is unusable, and the revert returns them to the position they already held; a usable target still closes at that price.
- `resolve_stuck_open`: see the OC-07 section (Authority needs lost evidence, Pyth refunds the whole tier, PerpsMarket refused).

**Invariant wording.** Every pending open ends exactly once, in Open, PendingClose (late) or Done. The open fee goes to insurance when it ends in Open or PendingClose, and also on Authority markets when the backstop ends it after the evidence was lost; a Pyth backstop refund returns it.

**Errors.** `FillEvidenceAvailable` is appended after `MarketPaused`. Match by name. No layout change; `close_mark_q64` uses its top bit as the late-path mark while a close is pending (the Unix times stored there never reach it).

**Tests.** Unit: `pyth_close_target_unusable_is_only_the_unusable_target`, `revert_close_restores_open_and_leaves_the_grace_clock`, `close_forfeit_relief_needs_a_close_pending_before_the_clock_started`. Integration: `zk_close_target.rs` (`pyth_close_at_an_unusable_target_reverts_to_open_and_the_owner_can_close_again`, the usable and non-target cases, and the unobserved-range-break, expired, late-path, out-of-range-request and missing-feed cases), `zk_fill_target.rs`, `zk_pyth.rs`.

**Client.** `fill_close` on Pyth now takes the pinned feed account as `rem[1]` (after the update in `rem[0]`); the keeper passes it. The keeper posts the close target from Hermes whether or not it is usable, so its `fillClose` is also the revert. For a close that stays pending it stops retrying once it has found the target unusable, and plans `mark_out_of_range` and `forfeit` for it as for an Open account; the forfeit waits until the fill is known to fail, so a usable target is never raced by a forfeit. The keeper logs an alert for each close it expects the program to send back to Open. `FillEvidenceAvailable` is a benign keeper error. The page forgets a cached late-open label once the account leaves PendingClose.

## Trader-posted Pyth fills

Traders can now post the Pyth update that fills their own pending open or close from the `/private` page. The keeper still posts and fills as before.

**Partly addressed.** A trader's fill no longer needs the keeper, but the update still comes through the operator's proxy, with the operator's key, feed list and limits. The operator can still delay or withhold it, so the item stays open before mainnet.

- The page gets updates from a same-origin proxy (`/hermes/*`, service `zk-hermes-proxy`), which holds the Hermes key server-side and forwards only the price-at-a-time endpoint for configured feeds and recent times, with per-client, per-network and overall rate limits and bounded replies. The content security policy is unchanged.
- The page uses the keeper's fill-target rule on the signed update bytes and posts nothing that fails it. Before each wallet prompt the transaction is simulated, decoded from its bytes and checked: only the expected Wormhole, Pyth receiver and ZK program instructions with the expected accounts, the buffer creation they need, and the compute budget.
- The temporary accounts are closed afterwards, also when a step failed, so their rent returns to the trader. If that does not happen (for example the tab is closed midway), the page offers to close them on the next visit from the same browser, with the same check: only a close back to the trader's wallet.
- Off unless the page is built with `VITE_ZK_HERMES_PROXY=1`. A wallet change during a fill stops it: nothing more is asked of the wallet and nothing already signed is sent.
- A close whose target price is unusable is left to the keeper, and so are defending running grace clocks and forfeits.
