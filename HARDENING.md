# Hardening and local run (branch `harden-and-run`)

Local work only: nothing was pushed, no PR opened, no devnet/mainnet/DigitalOcean contact. Base: `f649f11`. Commits are authored `Grok Bot <grokbot@users.noreply.local>` (repo-local git config; no identity was configured on the box). Re-author before publishing.

Inputs: `/workspace/ringside-review/REVIEW.md` (findings 1-9) and `/workspace/ringside-fuzz/FUZZ-REPORT.md` (confirmed 1, 2, 3, 5 plus a NEW self-ADL bug; 4 = Low).

## Fixes, one commit each

| # | Fix | Commit | Status |
|---|-----|--------|--------|
| prep | Append `Vault.net_oi_total/unrealised_profit`, `Market.open_positions/units_long/units_short/upnl_snap`; `resize_vault`; resize script updated (market 336 B, vault 174 B) | `2a8dadb` | done |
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
curl -sSfL https://release.anza.xyz/stable/install -o agave-install.sh && sh agave-install.sh v2.3.13
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"       # solana-cli 2.3.13 (Agave); cargo build-sbf pulls platform-tools v1.48 on first use
cargo install anchor-cli --version 0.31.1 --locked                              # Anchor.toml pins 0.31.1; ~8 min
# Node 20+ for the client:  (cd client && npm ci)
```
`bzip2` is required (platform-tools is a .tar.bz2); without it `cargo build-sbf` fails at "tar (child): bzip2: Cannot exec".

## Build and run
```
anchor build                      # SBF .so in target/deploy (ringside_launch 593,120 B, ringside_perps ~897 kB); -> OK
# NOT `cargo build-sbf` at the workspace root: feature unification (perps depends on launch with `cpi`) strips launch's entrypoint (896-byte .so).
# Per program it is fine: cargo build-sbf --manifest-path programs/ringside_perps/Cargo.toml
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
* `deposit_liquidity`, `withdraw_liquidity` (completion), `deposit_to_treasury` and `compound_protocol_fees` (every instruction that mints or redeems shares at the NAV)
  take EVERY market with open interest as remaining accounts, once each (`check_upnl_fresh`). They fail with `MarketsMissing` (count differs from `Vault.oi_markets`), `BadMarketAccount`
  (not a market, or duplicated) or `StaleSnapshot` (a market with open interest was last refreshed more than `UPNL_MAX_AGE_SLOTS` = 750 slots, one TWAP window, ago).
  `request_withdrawal` is not gated: it only records a price, and completion pays the LOWER of that and the completion price.
* Why remaining accounts and not a vault-level "oldest slot": the oldest of N snapshots cannot be maintained incrementally, and "the keeper cranks all markets in one transaction" cannot be checked on chain.
* Keeper (`client/src/keeper.ts`): it already cranks every market about once a minute (5x inside the bound); `compoundFees` now passes `lpFreshnessAccounts(markets)`. Any UI or script that
  deposits or completes a withdrawal must pass the same list (exported helper `lpFreshnessAccounts`). The bound is satisfied only while the keeper runs: with it down, LP deposits and withdrawals pause (exits are delayed, not lost; positions can still be closed).

Migration: markets grow from 336 to 345 bytes, the vault from 174 to 178 (`resize_market`, `resize_vault`; `client/scripts/resize-accounts.ts` updated, Rust size pins updated, IDL regenerated).
`oi_markets` starts at 0 on a resized vault, so a market that already holds open interest is not counted and would make every LP call fail with `MarketsMissing` (fails closed).
As before: close positions (or redeploy) before upgrading a market that has open interest.
Trade-off: the transaction carries one account per market with open interest (about 360 bytes of account data each is NOT in the tx; only a 32-byte key plus the loaded size); with many active markets use a lookup table.

Tests: `hardening_stale_upnl_snapshot_blocks_lp_deposit_and_withdrawal_completion` (native flow: omitted / duplicated / non-market account refused, fresh allowed, a winner appears while the keeper is
down and a deposit and a withdrawal completion are refused after one window, a crank makes both succeed at the lower NAV); Rust units for the `oi_markets` counter and `upnl_slot`;
`lpFreshnessAccounts` and the `hasOi` decoder in the client tests.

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
