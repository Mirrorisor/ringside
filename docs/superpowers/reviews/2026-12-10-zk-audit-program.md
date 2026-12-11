# Independent audit: `ringside_zk_perps` (branch `zk-design` @ 1f066b4)

Scope: `programs/ringside_zk_perps/src/{lib,state,inputs,verify,vk}.rs`, the three circuits (read to check what the
program's public inputs actually bind), and the parts of `programs/ringside_perps` that the price source reads.
Method: I read everything cold and wrote PoC tests in `tests/tests/zk_audit.rs`. Each PoC asserts that the attack
**succeeds**, so a passing test confirms the finding. I read the prior internal review only after finishing (last section).

```
cd tests && RUST_LOG=error cargo test --test zk_audit -- --nocapture --test-threads=1
test h1a_third_party_crank_changes_the_index_a_refresh_must_prove ... ok
test h1b_refresh_proof_is_valid_only_in_the_exact_second_it_targets ... ok
test l1_position_back_in_range_inside_the_grace_is_still_forfeited ... ok
test l2_done_account_keeps_its_rent_forever ... ok
test l3_pending_close_is_stuck_forever_without_a_fresh_price ... ok
test l4_forfeit_paying_the_vault_to_itself_strands_insurance ... ok
test m1_unrelated_param_change_forfeits_a_healthy_in_range_position_and_costs_the_penalty ... ok
test m2_request_close_escapes_forfeit_and_the_trader_picks_the_exit_later ... ok
test m3_pending_open_has_no_expiry_and_the_owner_chooses_when_it_fills ... ok
test result: ok. 9 passed; 0 failed
  stdout: index at t0+2 without griefer = 55555, with one griefer crank at t0+1 = 55554
          refresh 1s late: BadProof (index at landing = 27777)
          normal close would pay 1298199999, after the param-change forfeit the owner gets 1198199999
          liquidatable at 0.5x (payout 0), escaped via PendingClose, paid 1298199999
          filled 100010 slots after the request
          insurance 1000000 -> 0, vault 301000000000 -> 301000000000
          Done account still holds 3306000 lamports of rent
```
The existing suites still pass (`--test zk`: 48 ok, `--test zk_attacks`: 9 ok).

## Summary

| Severity | Count |
|---|---|
| Critical | 0 |
| High | 1 |
| Medium | 3 |
| Low | 4 |
| Info | 9 |

No path lets someone steal from the vault, settle another person's account, redirect a payout, or double-settle, sweep or refund.
Public inputs are rebuilt from state. `groth16-solana 0.3.1` `verify()` rejects inputs ≥ r. The circuits are sound: I re-checked the bit
widths, and the two `<--` hints in settle are fully constrained. On every path I traced, `liable_*` adds and releases matching values.
The real weaknesses are in **liveness and liquidation**: the trader's safety mechanism (refresh) is fragile, and the LP's safety
mechanism (forfeit) can be escaped.

---

## High

### H-1 `refresh` binds the exact on-chain funding index at landing, so with any positive rate a refresh proof is a one-second lottery that anyone can spoil
- **Where:** `lib.rs:321-337`. `accrue_funding` runs, then the proof's public `Inow` is set to `m.funding_index` (`lib.rs:327`). `accrue_funding`
  floors each step and moves the clock only on a non-zero step (`state.rs:258-277`).
- **Why it breaks:** the trader proves on their device (seconds), against an `Inow` they must predict for the exact second the tx lands.
  The index also depends on the history of accruals, not only on time: every `crank_funding` (permissionless), `fill_open`, `fill_close`,
  `forfeit`, other traders' `refresh` and `set_params` floor the step differently. A proof made for second T is `BadProof` at T+1, and also
  at T when someone else accrued in between.
- **Exploit (grief into forfeit):**
  1. The victim's range is left or expires (`out_of_range` becomes true; anyone calls `mark_out_of_range`). The victim has `grace_slots` (300 ≈ 2 min) to refresh.
  2. The griefer sends `crank_funding` every slot or two, choosing at random whether to send it. Each crank changes the floor path, so the victim cannot predict `Inow`.
  3. Every refresh the victim sends fails with `BadProof`. When grace runs out, the griefer (or any keeper) calls `forfeit`. The victim is force-closed and loses 10% of the tier on the late claim.
  Cost: a few hundred base-fee transactions per victim (≈1-2 SOL over a 2-minute grace) plus the keeper reward back. Even with no attacker,
  ordinary market activity makes refresh unreliable whenever `rate_per_hour > 0`. All shipped tests use `rate_per_hour = 0`, which is why this never showed up.
- **PoC:** `h1a_third_party_crank_changes_the_index_a_refresh_must_prove`. Two identical markets reach the same second; one stranger crank makes the index 55554 instead of 55555.
  `h1b_refresh_proof_is_valid_only_in_the_exact_second_it_targets`. The control refresh lands in second t0 and succeeds. The same proof one second later fails with `BadProof`.
- **Smallest fix:** let the trader supply `i_now` as an instruction argument and require `m.funding_index <= i_now < 2^80` (optionally
  `i_now <= m.funding_index + fmax(m)`). Health is monotone in `dI`, so proving with a larger `Inow` is conservative. Bind that `i_now` in the
  proof, and keep `a.funding_snapshot` unchanged as today. (A plain tolerance on the program side does not work; the value has to be an input.)

## Medium

### M-1 Any `set_params`, even a fee tweak, lets anyone forfeit every open position after about 2 minutes, with the 10% penalty; a hostile admin can make refresh impossible
- **Where:** `state.rs:301` (`out_of_range` is true on `params_version` mismatch), `lib.rs:66-79` (no notice period, no timelock), `lib.rs:500-505` (penalty).
- **Exploit:**
  1. The authority changes `keeper_reward` (or any field).
  2. Any keeper calls `mark_out_of_range` on every account. The grace clock starts even though the mark is inside every proven range.
  3. 300 slots later, `forfeit` closes every position whose owner did not refresh in time (offline, asleep, or blocked by H-1).
     Each owner can only late-claim, at `p - close_fee - 10% tier`.
  A malicious authority can also raise `maint_bps` (up to 16383) or the grid widths (up to 9999 bps). Then no leveraged position can prove
  health at all, so every account is forfeited whatever its owner does, and the admin collects the keeper rewards.
- **PoC:** `m1_unrelated_param_change_forfeits_a_healthy_in_range_position_and_costs_the_penalty`. The only change is the keeper reward. The mark stays at +10% inside the range. The position is forfeited and the owner gets 1198.2 USDC instead of 1298.2 USDC.
- **Smallest fix:** treat the version mismatch as out of range only when health-relevant fields changed (`maint_bps`, `fmax`, `range_widths_bps`). Give that case its own long grace
  (hours, snapshotted), and waive the forfeit penalty when the only trigger was the version mismatch. Put `set_params` behind a timelock
  or bound the per-change delta of `maint_bps` and the widths.

### M-2 `request_close` puts a position beyond liquidation: `PendingClose` cannot be forfeited and has no deadline or keeper incentive
- **Where:** `lib.rs:349-355` (Open → PendingClose, with no check on range or grace), `lib.rs:384,409` (`mark_out_of_range` and `forfeit` require `Open`),
  `lib.rs:359-376` (`fill_close`: permissionless, no reward, no deadline).
- **Exploit:**
  1. A long is wiped out (mark 0.5×, equity < 0) and the keeper is about to forfeit.
  2. The owner front-runs with `request_close`. `forfeit` and `mark_out_of_range` now fail with `WrongStatus`.
  3. Nobody is paid to call `fill_close`, so unless the operator's own keeper fills it at once, the position stays open with no range, expiry
     or grace. The owner calls `fill_close` when the mark suits them (the PoC waits 50,000 slots for a recovery to 1.1×), then settles as a winner.
  This turns the liquidation into a free option paid by the LP. It also skips the 10% forfeit penalty. The PoC trader would have received 0 at forfeit, and is paid 1298.2 USDC.
- **PoC:** `m2_request_close_escapes_forfeit_and_the_trader_picks_the_exit_later`.
- **Smallest fix:** let `forfeit` also accept `PendingClose` when the out-of-range clock is running, which means keeping the grace clock alive in `PendingClose`.
  Better still: record the close at the first price newer than the request. Store the first newer `(mark, index)` that any caller observes,
  or bound the fill to `request_slot + fill_delay + one window` and close at the mark at that bound. Pay `fill_close` a small keeper reward.

### M-3 Fills have no expiry while prices are fresh and refunds return the fee: a pending open is a free option on entry timing at a lagging TWAP anchor
- **Where:** `lib.rs:242-309`. The only deadline is for stale or not-newer prices. A fresh price inside band and range fills at any later time, and outside it
  refunds `collateral + open_fee_paid`. The fill price is the raw perps `band_anchor_q64` (`state.rs:352`), a window-aligned, clamped TWAP
  whose next value anyone can compute before the boundary (`ringside_perps/src/lib.rs:1406-1418`). The `price_slot > request_slot` rule does
  not make the price unknown, only later.
- **Exploit:** the owner requests and runs their own filler. They fill when the spot-vs-TWAP lag favours the side they committed to (for example, spot jumps late in a window
  so the next anchor stays within ±band while later anchors will catch up). Whenever the anchor leaves the band, any fill refunds in full,
  fee included, so failed attempts cost only rent and transaction fees. If no keeper calls `fill_open` promptly, the owner can wait indefinitely
  (PoC: 100,010 slots) for a favourable entry. The spec's "worst of mark and spot" is not implemented (README v1 note).
- **PoC (no-expiry part):** `m3_pending_open_has_no_expiry_and_the_owner_chooses_when_it_fills`. The economic part is argued from the code, not proven: "suspected" for magnitude.
- **Smallest fix:** settle the fill at the **first** newer price. Either refund if `clock.slot > request_slot + fill_delay + one window`, or record the
  first newer anchor on any call. Keep the open fee on refunds caused by band exit. Implement worst-of(mark, spot) before memecoin markets go live.

## Low

### L-1 In-range intervals shorter than `max_mark_age_slots` are invisible to the grace clock
- `lib.rs:386-399, 417`. The gap test compares price slots only. A position that returns inside its range between keeper observations keeps
  its original `out_of_range_since`. With the PerpsMarket source, `max_mark_age_slots` has a lower bound (750) but no upper bound. If it is
  set to ≥ 1500, a whole window back in range is skipped.
- PoC `l1_position_back_in_range_inside_the_grace_is_still_forfeited`: the position is back in range for about 140 of its 300 grace slots and is forfeited anyway.
- Fix: validate `max_mark_age_slots < 2 * TWAP_WINDOW_SLOTS` for perps sources. For the Authority source, reset when `mark_slot` advanced and the mark is
  in range (have `set_mark` bump a counter that `mark_out_of_range` checks), or document that the owner's app must call `mark_out_of_range` itself.

### L-2 `forfeit` may pay the keeper reward to the vault itself: insurance is debited and nothing moves, which breaks the vault == ledger invariant
- `lib.rs:697-699`. `keeper_usdc` is any token account of the mint, including `vault`. An SPL self-transfer succeeds without moving funds.
- PoC `l4_forfeit_paying_the_vault_to_itself_strands_insurance`: insurance goes from 1 USDC to 0, the vault is unchanged, and the result is
  `vault = lp + insurance + escrow + 1 USDC` (stranded; no instruction can recover it). Repeating this empties insurance, so honest keepers go unpaid.
- Fix: add `constraint = keeper_usdc.key() != vault.key()`.

### L-3 `fill_close` has no fallback when the price source dies
- `lib.rs:365-367`. `fill_open` refunds after a deadline, but a `PendingClose` waits forever: no settle, no forfeit, no sweep. `price_source` is
  immutable, so if the price source dies for good, every closing escrow and its LP reserve are frozen.
- PoC `l3_pending_close_is_stuck_forever_without_a_fresh_price`.
- Fix: after `request_slot + fill_delay + 4*max_age`, close at the last valid stored mark, or allow an authority-gated emergency mark with a timelock.

### L-4 `Done` accounts are never closed
- No `close =` anywhere. Each position leaves about 0.0033 SOL of rent locked (PoC `l2_done_account_keeps_its_rent_forever`), and the `account_id` can never be reused.
- Fix: in `settle`, `sweep_unclaimed` and the refund path, close to the owner (or to the payer recorded at request).

## Info
1. **Insurance is a sink.** It collects open fees, close fees and penalties, and only keeper rewards ever leave it. Nothing covers the LP, and nothing lets the authority withdraw it. The spec says the penalty is split between the keeper and insurance; the code sends it all to insurance.
2. **The fill/refund destination is chosen by the keeper** (`lib.rs:635`): any token account whose authority is the owner, including one an attacker
   created for the owner. The owner still controls it, but may not notice it.
3. **Front-running by moving the anchor.** Cranking the perps market at a window boundary just before a trader's `request_open` or `refresh` lands changes the
   mark, which fails `BadBand` or `BadRange`. This is limited to once per window, but it compounds H-1 during grace.
4. **Range choice leaks.** The trader picks one of three grid widths plus a ±5%-of-half-width centre offset. A client that picks the widest provable width publishes a
   leverage bucket, and an offset can reveal side. The Leaks table row "band and range are fixed functions of the mark" is true for the
   band only. The client policy must fix the width and centre.
5. **Spec deviations.** The commitment excludes C, basis and seq, and is never re-salted. No `memo` is stored, so an owner who loses the device loses the
   ability to settle and the escrow is swept after 30 days. `min_private_positions` is only emitted, never enforced.
6. **Perps coupling.** The zk program ignores the perps `PriceView.warming` flag (stale pool), so it opens and fills at a TWAP that perps itself
   refuses to open on. The perps `Market` layout is read through the crate, so a perps upgrade that reorders fields silently changes the mark.
7. **Unbudgeted funding.** Funding accrued during the grace after `range_expiry` is outside the `Fmax` budget.
8. **Market squatting.** `init_market` is permissionless, so anyone can squat a market id or create look-alike markets with their own authority.
9. **DEV keys.** The single-contributor verifying keys mean whoever ran the setup can forge any proof and drain the vault (labelled; mainnet blocker).

---

## What the prior internal review missed

I read `docs/superpowers/reviews/2026-12-09-zk-core-final-review.md` and `-final-fixes.md` after finishing the analysis above.

- **H-1 (funding-index binding) is not mentioned at all.** The review and the fix wave ran everything with `rate_per_hour = 0`, so refresh with a
  moving index was never exercised.
- **M-1 was created by the fix for prior I2.** "A param change starts the grace clock" was implemented with no notice period, no separate grace and no
  penalty waiver, so every routine `set_params` became a mass-forfeit event. The admin-abuse angle (raising `maint_bps` or the widths so refresh is impossible) is not discussed.
- **M-2: the review got this backwards.** Prior M5 says a stuck `PendingClose` "cannot be forfeited, so this is safe". Being impossible to forfeit is the
  vulnerability: `request_close` is a liquidation escape and a free exit-timing option.
- **M-3 was only partly fixed.** Prior I3 asked for "a fill deadline that refunds or force-fills". The fix added a deadline only for stale or not-newer
  prices, so a fresh price still has no expiry. The fixes doc itself notes that the not-newer branch is effectively unreachable. "Newer than the request" does not
  mean "unpredictable at request" for a window-aligned clamped TWAP.
- **L-1:** the I4 fix closes oscillation across a gap longer than `max_mark_age_slots`, but not shorter in-range intervals. It also has no upper bound on
  `max_mark_age_slots` for perps sources.
- **L-2** (keeper wallet = vault breaks conservation) is not mentioned. The review states "the vault always equals lp_capital + insurance + escrow".
- The review's claim that the money accounting is consistent and the circuits are sound held up under my independent re-check (no Critical found).
