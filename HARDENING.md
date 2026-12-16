# Hardening and local run (branch `harden-and-run`)

Local work only: nothing was pushed, no PR opened, no devnet/mainnet/DigitalOcean contact. Base: `f649f11`. Commits are authored `Grok Bot <grokbot@users.noreply.local>` (repo-local git config; no identity was configured on the box). Re-author before publishing.

Inputs: `/workspace/ringside-review/REVIEW.md` (findings 1-9) and `/workspace/ringside-fuzz/FUZZ-REPORT.md` (confirmed 1, 2, 3, 5 plus a NEW self-ADL bug; 4 = Low).

## Fixes, one commit each

| # | Fix | Commit | Status |
|---|-----|--------|--------|
| prep | Append `Vault.net_oi_total/unrealised_profit`, `Market.open_positions/units_long/units_short/upnl_snap`; `resize_vault`; resize script updated (market 336 B, vault 174 B; now 393 / 198, see finding 2) | `2a8dadb` | done |
| a | OI cap = min(pool cap, 5% of LP assets) (`LP_OI_CAP_BPS`) | `68a449e` | done |
| d | LP assets deduct traders' unrealised profit (O(1) per-market aggregates) | `4977d25` | done, debit side only (see gaps) |
| e | LP withdrawal refused if remaining LP assets < 2x vault net OI (`OiUtilization`); opens that add net exposure obey the same vault-wide limit | `a9c11ab` | done |
| ADL-self | ADL fills at worse of mark/spot (fuzz: self-ADL +$360) | `cd668ba` | done; ADL stays fee-free |
| f | ADL must pass every other open position (<=20 open positions), no duplicates (`AdlIncomplete`) | `476c62c` | done, partial above 20 |
| c | Liquidation judged at worse of mark/spot, bounded to 5% from the mark | `8704835` | SUPERSEDED: spot removed from liquidation, see "Security review fixes" below |
| b | Stateless on-chain subset of the vol overlay (caps x1/.6/.35/.15, leverage tier/5/3/2, fee +0/10/30/75 bps) on opens only; reducing orders bypass the skew cap | `7cca3f3` | partial, gap documented in `docs/vol-risk.md` |
| client | Keeper passes the full ADL set, vault writable in crank; IDL regenerated | `294d6c3` | done |
| g | Tier 0 slot spam, oracle staleness | not done | see below |

## Tests (all green at the branch tip)
- `cargo test -p ringside_perps -p ringside_launch`: 12 launch + 30 perps unit (was 23; +7: LP cap, aggregates == per-position sum, insurance offset, net utilisation, liquidation price bounds, vol levels, vault size pin).
- `cd tests && cargo test` (solana-program-test, native): 48 (was 39; +9 `hardening_*` flow tests: OI cap at LP $10k/$100/$0, NAV drops by unrealised profit then zeroes on close, full LP exit refused and partial exit pays, opens at vault-wide limit, ADL worse-of (fails on the old code: 12.27 vs 9.93 USDC), ADL ordering proof incl. no-others/partial/duplicate/self padding, liquidation bound both ways, vol guard).
- `cd tests-graduation && cargo test`: 16 pass (unchanged).
- `cd client && npx tsc --noEmit && npm test`: clean, 749 pass.
- Fuzz scenarios mapped to regression tests: s1 -> OI cap tests; s3 -> `hardening_lp_cannot_withdraw...`; s5 ordering + self-ADL -> the two ADL tests; (2) NAV -> `hardening_lp_share_price...`. I did not re-run the fuzz harness itself against the new code (it is a verbatim copy of the old lib.rs, so it would need re-copying).

## Honest gaps and design notes
- (d) Unrealised trader LOSSES are not credited, so the "depositor buys cheap while traders are underwater" direction of finding 4 is only bounded (by the new OI caps, roughly <=5% of LP), not removed. Snapshots refresh on fills, liquidations, ADL and `crank_funding`; a market nobody touches or cranks is stale until the keeper cranks it. Aggregates ignore funding and net winners and losers within a side.
- (e) The check is vault-wide (net OI total vs LP assets), not per market: a withdrawal cannot enumerate markets. It is only enforced at withdrawal completion.
- (f) Above 20 open positions in a market (tx size) or on a market resized from before the counter (count 0), the old partial check applies.
- **Migration:** upgrading a deployed vault/markets needs `resize_vault` / `resize_market` (`client/scripts/resize-accounts.ts` does both), but the new counters start at 0, so positions open at upgrade time are NOT in `net_oi_total`, `units_*`, `open_positions` or the unrealised profit. On devnet: close all positions first, or redeploy fresh state. Do not upgrade a mainnet vault with open interest without a one-off resync.
- (c) The fuzz run rated this finding Low (lag alone costs the vault nothing; it is a free option). A real circuit breaker was not added.
- (b) The level is read from the TWAP against its own reference 5-10 minutes back (no spot), not from 1-minute history; no hysteresis, age floor, maintenance floor, risk-scaled funding. Thresholds are not backtested. The on-chain layout has no per-position maintenance field, so the maintenance floor needs another migration.
- (g) NOT done. Oracle staleness: the keeper pushes SOL/USD every 60 s and the check is 120 s; tightening to 60 s would make opens fail between pushes. Tier 0 slot spam: a minimum-curve-liquidity gate in `create_market` would need buys added to ~6 test fixtures; admin already has `admin_retire_market` and `set_market_limit`. Neither was cheap and safe, so they are left.
- Not audited. Native tests mock Metaplex; the local-validator run uses `local-e2e/mock-metaplex` (a copy of that mock), not the real program. ADL (with its `Vec`) was exercised natively, not on the validator.
- `anchor build` rewrites `target/idl/*.json` with different formatting; `local-e2e/run.sh` restores the committed IDL. IDL semantics were checked equal.

## Toolchain (Ubuntu 22.04/24.04, as on the box: Debian 13, x86_64)
```
sudo apt-get update && sudo apt-get install -y build-essential pkg-config libssl-dev libudev-dev bzip2 curl git
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y        # box has rustc 1.96.0; repo needs >= 1.84
sh -c "$(curl -sSfL https://release.anza.xyz/v4.3.0/install)"
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"       # solana-cli 4.3.0 (Agave); cargo build-sbf pulls platform-tools v1.57 on first use
cargo install anchor-cli --version 0.31.3 --locked                              # Anchor.toml pins 0.31.3; ~8 min
# Node 20+ for the client:  (cd client && npm ci)
```
`bzip2` is required (platform-tools is a .tar.bz2); without it `cargo build-sbf` fails at "tar (child): bzip2: Cannot exec".

**SBPFv3.** Since SIMD-0500 (devnet early Dec 2026, mainnet 10 Dec 2026) the loader refuses to deploy, upgrade or finalize any program that is not SBPFv3, with "Detected sbpf_version required by the executable which are not enabled". Running programs are unaffected. Anchor 0.31.3 passes `--arch v3` to `cargo build-sbf` by default but defaults to platform-tools v1.46.1, which is too old for these crates, so every build passes `--tools-version v1.57`. `readelf -h target/deploy/<program>.so | grep Flags` must show `0x3`; the deploy scripts check this (`scripts/sbf-common.sh`) and refuse anything else. A refused deploy leaves its buffer account holding SOL: `solana program close --buffers` gets it back.

## Build and run
```
anchor build -p ringside_launch --tools-version v1.57 && anchor build -p ringside_perps --tools-version v1.57   # SBPFv3 .so in target/deploy (ringside_launch 593,120 B, ringside_perps ~897 kB); -> OK
# A plain `anchor build` now FAILS on ringside_zk_perps ("DEV verifying keys in a non-devnet build") while vk.rs holds the dev keys (CIR-1).
# The zk program builds for devnet only: anchor build -p ringside_zk_perps --tools-version v1.57 -- --features devnet
# and its tests run with: cargo test -p ringside_zk_perps --features devnet
# NOT `cargo build-sbf` at the workspace root: feature unification (perps depends on launch with `cpi`) strips launch's entrypoint (896-byte .so).
# Per program it is fine: cargo build-sbf --arch v3 --tools-version v1.57 --manifest-path programs/ringside_perps/Cargo.toml
local-e2e/run.sh                  # builds, starts solana-test-validator on 127.0.0.1:8899 with both programs (upgradeable, authority = local wallet) + mock Metaplex, runs client/scripts/e2e-local.ts
```
Result of `local-e2e/run.sh` on this box (SBF programs on a real local validator): **E2E OK**. Flow: init launch config -> test USDC -> vault + $5,000 LP -> launch token (0.1 SOL dev buy) -> buy -> `create_market` -> a $20 long refused with `AccountCap` and refunded after expiry -> $5 long filled (`open_positions` 1, `net_oi_total` $5) -> `crank_funding` with writable vault (snapshot = vault total) -> `resize_vault` no-op -> `request_withdrawal` (completion is 24 h away on this build) -> close ($2.57 back of $2.60 collateral after fees) -> all aggregates back to 0. Log: `/workspace/ringside-work-tools/e2e-run.log`.

Run the test suites:
```
cargo test -p ringside_perps -p ringside_launch
(cd tests && cargo test)
(cd tests-graduation && cargo test)
(cd client && npx tsc --noEmit && npm test)
```
(Earlier, before `libssl-dev` was installed, `OPENSSL_NO_VENDOR=1` plus lib/include dirs was needed; with libssl-dev installed no env vars are needed.)

## Security review fixes (branch `grok/security-fixes`)

Review of the merged hardening found three issues. One commit each.

### 1. MEDIUM: liquidation no longer reads spot (option a: mark only)

`liquidate` used `liquidation_price(is_long, mark, view.spot)`: the worse of mark and spot, up to 5% from the mark. Spot is the pool/curve price of the same slot, so an
attacker could swap to move it, liquidate positions within 5% of maintenance for the keeper reward, and swap back, paying only swap fees. Now eligibility, the settlement
price and the `PositionClosed` price are all the MARK (5-minute TWAP clamped to the 15% band), as before the `8704835` change. `liquidation_price` and `LIQ_SPOT_PULL_BPS` are deleted.

Why mark-only and not a "spot must be beyond the mark for N slots" field (1b) or a short TWAP (1c): a stored "deviated since slot" can be set in one transaction by an attacker and
survives the swap back, so it needs an extra "still deviating" proof the program cannot get without history; the pool exposes only its 5-minute observation window. Mark-only has no
new state and no new attack surface.

Trade-off (accepted): the "catch a crash up to 5% early" safeguard is gone. A crash faster than the mark's 15%-per-window band is liquidated late, so some bad debt can reach the
insurance and the vault. The remaining defences are unchanged: the per-market loss budget with ADL, insurance, OI caps, and the volatility guard on new risk (finding 3).

Test: `hardening_same_slot_spot_move_cannot_liquidate_a_healthy_position` (native flow): a position with equity above maintenance at the mark cannot be liquidated by a sell
on the curve in the SAME transaction, nor by a deep dump already landed; a position under water at the mark is still liquidated. It fails on the previous code.

### 2. LOW: LP pricing refuses a stale unrealised-profit snapshot

`Vault.unrealised_profit` is the sum of per-market `upnl_snap`, refreshed only when a market is traded, liquidated, ADL'd or cranked. With the keeper down while a market moves,
`lp_assets` was wrong and shares were priced off it. Now:

* `Market.upnl_slot` (set by every `refresh_upnl`), `Market.oi_counted` and `Vault.oi_markets` (number of markets with open interest, kept by `sync_position`) are appended.
* `deposit_liquidity`, `withdraw_liquidity` (completion), `deposit_to_treasury` and `compound_protocol_fees` (every instruction that mints or redeems shares at the NAV) require a fresh
  CHECKPOINT: `slot - Vault.upnl_checked_slot <= UPNL_MAX_AGE_SLOTS` (750 slots, one TWAP window), else `StaleCheckpoint`. They are passed no markets. (A caller that passes every market with open
  interest as remaining accounts still gets the older direct check, `check_upnl_fresh`: `MarketsMissing` / `BadMarketAccount` / `StaleSnapshot`. It is optional; nobody has to.)
  `request_withdrawal` is not gated: it only records a price, and completion pays the LOWER of that and the completion price.
* Why a checkpoint and not "pass every market" (the first version of this fix): anyone can open dust positions in many markets, so the list of active markets outgrew a transaction and
  blocked every LP exit. The checkpoint moves that work into batches over many transactions that anyone can send.
* `checkpoint_upnl(start)` is permissionless. Its remaining accounts are one group per market (no market twice): `[market (writable), curve]`, plus the four pool accounts for a graduated
  market, the same accounts `crank_funding` takes. Each market gets the full `crank_funding` refresh (shared `crank_market`: funding, band, TWAP mark, `refresh_upnl`, vol reference), so the
  snapshot is real, not a slot stamp. Accounts are validated (Ringside-owned and decodable as a `Market`, writable, not repeated, curve matches, pool accounts checked as in `crank_funding`);
  anything else is `BadMarketAccount` / `BadPool` and the whole batch reverts.
* Sweep state: `Vault.checkpoint_epoch_slot` (start of the current sweep, 0 = none), `Vault.checkpoint_count`, `Vault.upnl_checked_slot` (start of the newest COMPLETE sweep) and
  `Market.checkpoint_epoch` (the sweep that last counted the market). **Invariant:** `checkpoint_count` is the number of markets with `oi_counted` whose `checkpoint_epoch` equals the sweep's
  epoch, i.e. that were refreshed by this sweep. A refresh counts a market once (only when it is active and its stamp differs); a market that loses its open interest is uncounted and its stamp
  cleared in `sync_position`, so one that gains (or regains) open interest mid-sweep counts only after it is refreshed; a new sweep resets the count (epochs are distinct slots, so old stamps never
  match). `Vault.oi_markets` is the number of `oi_counted` markets, so `checkpoint_count == oi_markets` means every active market was refreshed at or after the epoch, and only then
  `upnl_checked_slot` moves to the epoch (the OLDEST refresh in the sweep; it never moves backwards). A market that opens after completion is refreshed by its opening fill. When in doubt the sweep
  stays incomplete and the keeper (or anyone) runs another batch.
* A new sweep starts when there is none, when the current one is older than `UPNL_MAX_AGE_SLOTS`, or on `start = true` once the current one is at least `SWEEP_RESTART_SLOTS` (187) old. The last rule is
  anti-griefing: otherwise anyone could pass `start = true` every slot and keep resetting a sweep the keeper is half-way through. A restart in the epoch's own slot is a no-op.
* Keeper (`client/src/keeper.ts`): every two minutes (inside half the window) `checkpointSweep` re-reads the markets, runs `checkpoint_upnl` over those with open interest in batches of at most
  8 markets and 24 accounts (a Tier 0 market is 2 accounts, a graduated one 6; no lookup table needed), the first with `start = true`, requests 1.4M compute units per batch, and sweeps once more if a
  market gained open interest meanwhile. `compoundFees` sweeps first when the checkpoint is stale. LP and treasury helpers pass no markets. The keeper's own per-market `crank_funding` stays (funding for
  idle markets). With the keeper down the checkpoint expires after one window and LP deposits and withdrawal completions pause until someone sweeps (exits are delayed, not lost; positions can still be closed).

Migration: markets grow to 393 bytes and the vault to 198 (`resize_market`, `resize_vault`; `client/scripts/resize-accounts.ts` and the Rust size pins updated, IDL regenerated). Every market must be
resized before it can be swept (an undecodable market fails its batch). `oi_markets` starts at 0 on a resized vault, so a market that already holds open interest is not counted (fails closed for
the direct check; the checkpoint counts only what `oi_markets` counts). As before: close positions (or redeploy) before upgrading a market that has open interest.

Tests: native flow `checkpoint_lets_lps_exit_with_sixty_markets_open_and_refuses_a_stale_one` (60 markets with open interest: exit refused with no checkpoint and after 5 of 6 batches of ten, works after
the sixth; deposit too), `checkpoint_older_than_one_window_is_refused_until_a_new_sweep_completes`, `checkpoint_is_not_complete_while_a_market_that_gained_open_interest_mid_sweep_is_unrefreshed`,
`checkpoint_refuses_duplicates_and_accounts_that_are_not_ringside_markets` (empty batch, duplicate, wrong curve, vault / token / foreign accounts, read-only market; a failed batch changes nothing),
and the older `hardening_stale_upnl_snapshot_blocks_lp_deposit_and_withdrawal_completion` (direct path). Rust units for the sweep (`sweep_begin/note/finish`: once-per-sweep counting, oldest refresh
wins, OI lost or gained mid-sweep, restart rules) and the `oi_markets` counter; `checkpointBatches` and the vault layout offsets in the client tests.

### 3. LOW: the volatility level no longer reads spot (option c variant: TWAP against a TWAP reference)

`vol_level(view.twap, view.spot)` let anyone push a market to L3 for one transaction (swap, fill, swap back), cutting other traders' caps and leverage and raising their open fee.
Now the level is `vol_level(twap, baseline)`: `Market.vol_ref_q64/vol_ref_slot` keep the TWAP as of at most one window ago and `vol_prev_q64` the one before it (`roll_vol_ref`, run by
`execute_order` and `crank_funding`, at most once per `VOL_REF_SLOTS` = 750 slots). The baseline is the previous reference (1-2 windows back), else the current one, so a market with no history reads L0
and an idle market (> 2 windows) drops its stale reference instead of comparing against it. A TWAP cannot be moved in one slot, so a same-transaction spot move changes nothing.

Why this and not "spot counts only after N slots" (1b): the "deviated since" marker would be set by the attacker's own transaction and survive the swap back, and the program cannot prove the deviation
was continuous. The pool's own history is only the 5-minute observation window, so a separate "short-window TWAP" has nothing to read; the reference is stored on the market instead.

Trade-offs: (a) fast-crash sensitivity of the guard is gone. A spot crash that the TWAP has not followed yet no longer tightens caps (opens still fill at the worse of mark and spot, and a market whose mark is
clamped by the 15% band refuses new opens); with the band, L2 and L3 now almost coincide with that clamp and L1 (10-15% TWAP move) is where the guard acts alone. (b) The thresholds are the same bps applied to a
TWAP move, which is more sensitive than the old spot-to-TWAP distance for a steady move (a 10% TWAP move now needs about a 10% move, was about 20%); not backtested. Raise them if memecoins trip L1 too often.

Migration: market 345 to 385 bytes (`resize_market`, `MARKET_LEN` in the resize script, IDL regenerated). New fields read zero until the first order or crank starts the reference (level 0 meanwhile).

Tests: `hardening_same_transaction_spot_move_cannot_change_the_vol_level` (native flow: the curve is dumped by more than 20% and a $8 open is filled in the SAME transaction: it is not capped and pays the normal 0.30%;
it fails with `AccountCap` if the level reads spot) and `hardening_vol_guard_shrinks_caps_and_adds_fee_after_a_sustained_move` (a 10% fall held for more than a window: cap cut, +0.10% fee, closes untouched); Rust unit
`vol_reference_rolls_once_per_window_and_looks_back_one_to_two_windows`.

## Post-quantum hardening (branch `grok/pq-hardening`)

- Caddy pinned to `2.11.9@sha256:4851e54a…` (`deploy/Dockerfile`), TLS 1.3 only (`deploy/Caddyfile`) so every HTTPS handshake uses X25519MLKEM768. `scripts/check-pq-tls.sh` and the `pq-tls` workflow (pinned image on every PR, live site daily) assert it.
- `PAPER_PSEUDONYM_SECRET` must be at least 32 bytes (was 16). The SESSION_SECRET-derived default is unchanged.
- `deploy/backup.sh` age-encrypts backups when `/opt/ringside/backup-age.pub` exists (post-quantum `age1pq1` recipient, age 1.3 or later), leaving no plaintext on disk.
- The full posture, what's still classical (wallets, Pyth, the TLS certificate, Arcium client encryption) and the honest claim are in [docs/security.md](docs/security.md).

## Fuzz findings F1 / F2 / F3 (branch `grok/fix-f1-solvency`)

Repros: `tests-invariants/tests/regressions.rs` (`f1_winner_paid_from_other_traders_collateral`,
`f2_*`, `f3_*`, now un-ignored) and `tests/tests/flow.rs` (`fuzz_f1_*`, `fuzz_f2_*`, and the extended
`hardening_lp_cannot_withdraw_the_capital_behind_open_interest`). Each fails on main and passes here.

### F1 (MEDIUM): a winning close could be paid from other traders' collateral and reserved funds

- **Payout cap (the guarantee).** `execute_order` (close) and `auto_deleverage` pay at most the vault's
  LP-owned USDC: token balance less `trader_collateral` (every other position's collateral and every
  pending order's escrow) and `reserved` (protocol/creator fees, insurance) - `lp_backed_payout`. Any
  profit beyond that is not paid: realised PnL and the market's `trader_net_pnl` drop by it, the market
  goes reduce-only and into ADL, and `PayoutShortfall { owner, market, side, shortfall }` is emitted.
  This is a socialised loss on the winner who closes when LPs have nothing left. ADL (below) normally
  closes winners before it comes to that. Chosen over separate token accounts (buckets) because buckets
  would change every instruction's accounts and need a token migration, while the cap gives the same
  INV-1 guarantee (`vault_usdc >= trader_collateral + reserved`) with no account changes.
- **ADL solvency guard.** `check_budget` also turns ADL on when a market's unrealised winner profit
  (`upnl_snap`, net of its insurance) exceeds `lp_assets` (LP assets after paying every open winner),
  and clears it only below ADL_CLEAR_BPS of that. Realised profit keeps using the tier budget. Counting
  unrealised profit against the small tier budget (0.25-3% of LP) instead was rejected: a 10% move on a
  fully used market would deleverage it. `auto_deleverage` now checks the budget itself, so the keeper
  can start ADL on a market no fill has looked at (it no longer needs `adl_mode` already set). The keeper
  probes markets not in ADL at most once a minute (`ADL_PROBE_EVERY_MS`).
- **Withdrawals use the open-time caps and count unrealised profit.** As before, the amount is priced
  off `lp_assets` (net of unrealised winner profit) and must keep `net_oi_total` within 50%. Also, the LP
  assets left must cover `lp_needed` of every market: each side within GROSS_CAP_MULT x `lp_oi_cap` (the
  open-time cap), realised profit within the budget, and unrealised profit within the guard. With
  markets passed, these values are read from them. Without markets (checkpoint path), the vault keeps
  the maximum seen by the latest complete sweep (`lp_needed_checked`), raised by every refresh since.

### F2 / F3 (LOW): execute_order aborts

- F2: an increase whose collateral (plus the position's, net of funding) is below its open fee is
  refunded with the new reason `REJECT_COLLATERAL = 4`. It no longer underflows and blocks the keeper.
  The check runs before funding is realised.
- F3: entry averaging uses the fill price when both `(size << 64) / price` terms floor to 0. It no
  longer divides by zero.

### Interface and migration

- `Vault` gains three appended u64s (`lp_needed_sweep`, `lp_needed_checked`, `lp_needed_epoch`):
  198 -> 222 bytes. Event `PayoutShortfall` and constant `REJECT_COLLATERAL` are new. No instruction's
  accounts or arguments change. IDL regenerated; `VAULT_LEN` in `client/scripts/resize-accounts.ts` and
  the Rust size pin updated.
- **Upgrade order:** upgrade the program, then immediately run `client/scripts/resize-accounts.ts`
  (`resize_vault`). Until the vault is resized, every instruction that loads it fails to deserialize. A
  resized vault reads `lp_needed_epoch = 0`, so withdrawals that pass no markets (checkpoint path) are
  refused with `StaleCheckpoint` until the keeper's next complete sweep. Withdrawals that pass every
  market, and deposits, work at once.
- **Open positions:** no new per-position or per-market aggregate is introduced. `lp_needed` is computed
  from fields markets already keep up to date. So existing devnet markets with open positions do NOT
  need closing or redeploying for this change, unlike the earlier counter migrations above. Expect
  side effects right after the upgrade: a market whose open profit already exceeds the LP net assets
  enters ADL on the keeper's next probe, and LP withdrawals that would leave a market under-backed are
  refused (`OiUtilization`).

## Red-team RT-01 / RT-02 (branch `grok/fix-rt01-rt02`)

- **RT-01, graduated caps from flash liquidity.** A Tier 1+ market's OI, per-account and skew caps were sized from the pool's live wSOL balance, which a permissionless,
  price-neutral Raydium deposit raises inside the transaction that fills the order (deposit, `execute_order`, withdraw: 3x the account cap, for free). `price_view` now
  uses `min(live pool SOL, graduated_sol_reserve(curve, twap))`: the SOL the burned graduation liquidity holds at the pool TWAP (`pool_sol_at_graduation x sqrt(twap / p_grad)`,
  reconstructed from the curve's final virtual reserves with the largest allowed graduation fee, so never above the real pool). A flash deposit, liquidity someone added
  earlier (it can leave at any time), or a swap in the same transaction no longer raises the caps; a thinner pool still lowers them. Funding uses the same figure.
  Chosen over a stored, rate-limited reserve or an LP lock because it needs no new account field, no migration and no change to any instruction's accounts.
  Residual: Tier 0 caps still use the curve's virtual SOL, which a buy raises (costs the curve's fees, moves the spot the open is filled against); not changed here.
- **RT-02, liquidation and ADL blocked by the owner's USDC account.** `Liquidate.owner_usdc` was constrained to a token account of the owner although `liquidate`
  never pays the owner, so closing it made the keeper's liquidation fail (`AccountNotInitialized`). It is now unchecked by `liquidate`. `auto_deleverage` (same accounts)
  pays its payout there only when it is a live USDC account of the owner; otherwise (closed, or handed to someone else with SetAuthority, which a classic SPL ATA allows)
  the payout stays in the vault as the flat position's `collateral`, still counted in `trader_collateral`, and the owner takes it with the new `claim_settlement`
  (also sponsored by the relayer; the app shows a Claim row). An ATA created by the program would not do: its owner can be reassigned and its address then stays taken.
  The keeper logs failed simulations, no longer stops the liquidation scan on an error, and in ADL skips a failing position instead of `break`ing (only `NotAdl` ends the pass).
- **Interface:** no account changes on existing instructions (`owner_usdc` keeps its slot, so old and new keepers both work). Added: `claim_settlement`, error `PositionOpen`
  (appended, other codes unchanged), events `SettlementCredited` / `SettlementClaimed`. IDL regenerated.
- **Migration:** none. No account layout changes and no new counters, so markets with open positions can be upgraded in place; positions are untouched. After the upgrade,
  new opens on graduated markets can see lower caps (never higher).
- **Tests:** `rt01_flash_liquidity_does_not_inflate_tier1_caps_in_one_transaction` (tests-graduation, real Raydium CPMM), `rt02_*` (tests/flow.rs: liquidation with a closed
  ATA, ADL with a closed ATA then `claim_settlement`, ADL with a reassigned ATA, ADL to a live account), unit tests for `isqrt_u128` and `graduated_sol_reserve`, client tests for
  the ADL pass, `claim_settlement` instruction and relayer policy. The RT-01 and RT-02 PoC tests fail on main and pass here.
