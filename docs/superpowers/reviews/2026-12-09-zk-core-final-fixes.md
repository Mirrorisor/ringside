# Final fix-wave report

Commits (author/committer Mirrorisor, no co-author or AI lines, not pushed):
- eb5802b test-params.json + make-params.mjs: settleWindowSecs 2592000, bandBps 100 (R1 equality test updated in testing.rs).
- ba1315d program + tests, all findings (state.rs, lib.rs, testing.rs, tests/zk.rs, zk_common). One commit: the findings touch the same functions, so a per-finding split was not clean.
- b6e57a0 docs: Leaks rows in zk/README.md and the spec, forfeit-observation audit note.
- 767b3c6 regenerated mainnet IDL (no trailing newline, no check_proof).

## Per finding
- C1: `settle_window_secs` on MarketParams/ZkMarket/ZkAccount (validated > 0, snapshotted at request_open and fill_open). `sweep_unclaimed` accepts Forfeited (claim window) or Closed (`now > closed_ts + settle_window`). `settle` on Closed needs `now <= closed_ts + settle_window` (else ClaimWindowClosed). Tests: c1_abandoned_loser_is_swept..., c1_settle_on_a_closed_account_works_inside_the_window_and_fails_after_it.
- I1: `liable_tier_total` (add at request_open, subtract in `release(liability, tier)`); cap `(total+tier)*max_lev*1e4 <= lp*mult` in request_open and lp_withdraw. Test i1_oi_cap_sums_the_tiers_and_lp_withdraw_respects_it (the 100 USDC request that the old count-based rule admitted is refused; lp_withdraw refused with OiCapReached).
- I2: price_source immutable (PriceSourceImmutable); raising max_rate_per_hour with open_accounts > 0 refused (RateRaiseWithOpenPositions); `out_of_range` is also true on params_version mismatch. Tests i2_* (2).
- I3: `current_mark` returns (mark, price_slot); fill_open and fill_close require price_slot > request_slot (PriceNotNewer); fill_open refunds at the deadline (request + delay + 4*max_age) for stale or not-newer prices; PerpsMarket needs max_mark_age_slots >= ringside_perps::TWAP_WINDOW_SLOTS (750). Test i3_*, unit test for validate. Note: for a fresh-but-not-newer price the deadline branch is in practice unreachable (age >= 4*max_age is stale), so the stale refund path covers it (existing test).
- I4: `oor_price_slot`. mark_out_of_range sets it on each out-of-range observation and RESTARTS the clock if the gap since the last observation exceeds max_mark_age_slots (needed in addition to the forfeit check: otherwise a griefer's mark call after the oscillation refreshes oor_price_slot and forfeit fires at once). forfeit (after the grace check) resets and returns Ok on a gap. Test i4_oscillation_*.
- I5: `band_bps`; request_open requires exact floor band; range centre tolerance 5% of half-width. Test i5_*, unit test range_grid_rules. Leaks rows added (README + spec).
- M2: validate_params rejects widths >= 10000, oi mult 0, grace 0, fill delay 0, band_bps 0/>=10000, settle window <= 0, and Authority source unless `devnet` feature or cfg(test) (so unit tests in the crate still validate test_params). Unit test validate_params_lower_bounds_and_source_rules; the non-devnet Authority rejection is cfg-only and not exercised by a test.
- M8: `emit_private_ok` called at fill_open, fill_close, forfeit; doc comment fixed.

## Existing tests changed (legitimately)
- Forfeit tests (forfeit_one_slot_before_grace..., keeper_reward..., expiry_with_the_mark_inside..., mark_returning_into_range..., late_claim x2, claim_after_the_window..., set_params_after_fill_changing...): the keeper must observe continuously now, so jumps via `env.at(since+N, ..)` became `env.observe_until(..)` (new helper in zk_common: set_mark + mark_out_of_range every 100 slots). Assertions unchanged.
- zk_common/testing: nothing else. Fixtures untouched (not regenerated; band at mark 2^64 equals the floor formula).
- Side effect (M3): the documented workaround oi_insurance_mult_bps = 0 is now rejected by validate_params.

## Commands and output
- `cargo test -p ringside_zk_perps`: 11 passed.
- `cd tests && cargo test`: flow 63, zk 48, zk_attacks 9 passed (includes verify_cu_on_sbf on a rebuilt test-hooks SBF), 0 failed.
- `cd zk && npm test`: 53 pass, 0 fail.
- PATH=/tmp/shim:solana bin: `anchor build -p ringside_zk_perps` (mainnet) Finished, no stack-offset lines; `cargo build-sbf --features devnet` Finished, none; `--features test-hooks` Finished, none.
