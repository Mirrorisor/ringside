# Final whole-branch review — ZK private perps core (21395c1..3701a14)

Reviewer: final security review, read-only. Scope: `zk/circuits/**`, `zk/spec/math.mjs`, `programs/ringside_zk_perps/src/**`,
the ledger (`progress.md`) and its deferred items. Fixture JSON and `package-lock.json` were skipped. I did not rebuild or rerun
anything: the implementers report all suites green. Done in one pass: circuits first, then the program's instructions one by one,
then the leaks.

## Strengths

- **The circuits hold up.** Every hidden and public integer is range-checked. I recomputed the widths: HealthAt lhs < 2^199,
  rhs < 2^239 under GeqBig(240); Settle Vpos < 2^185, Vneg < 2^225, capD and qD < 2^200, r < 2^137. None of them can wrap.
  The only `<--` lines are `neg` and `q` in `settle.circom:161,180`. Both are fully constrained: `neg` is Bool, and the ordering
  is checked by GeqBig(226). `q` gets Bits(64), `q·capHit = 0` and `0 ≤ diff − qD < D` through Bits(137) plus LessThan(137).
  `capHit` is derived, not a witness. So P is exactly `min(floor(max(0,num)/D), cap)`. That matches `math.mjs` `payout` and the
  Global formula. HealthAt has no E·m term, so checking the four corners is sound.
- **Public inputs are rebuilt from state everywhere** (`lib.rs:161-176, 297-311, 432-446`). `p` is the only value the caller
  supplies, and the proof binds it. `groth16-solana 0.3.1` `verify()` rejects inputs ≥ r. The proofs bind account, owner,
  dest, seq and params_version. `dest` is also constrained to `token::authority = account.owner` (`lib.rs:679`).
- **Money accounting is consistent.** The vault always equals lp_capital + insurance + escrow, where pending fees count as
  escrow. `liable_payout_total` is added (tier × mult at request) and released (`(collateral+open_fee_paid) × a.max_payout_mult`)
  with the same value on every path. Settle's signed LP update cannot go negative while `lp_capital ≥ Σ liabilities`, because
  `P − C ≤ C·mult`. The status machine has no double-settle, settle-before-close, sweep-twice or forfeit-of-non-Open hole.
  `settle` and `sweep` exclude each other on the claim window.
- Exit terms (fee, penalty, window, grace, payout cap) are snapshotted per account, so `set_params` cannot cut a live
  winner's payout. `check_proof` is feature-gated and absent from the committed IDL. Release builds have `overflow-checks = true`.

## Issues

### Critical

**C1. A Closed account that is never settled locks its escrow and its payout reserve forever**
- `lib.rs:333-347` (fill_close → `Closed`), `lib.rs:423-427` (settle is the only exit from `Closed`), `lib.rs:408-418`
  (sweep accepts `Forfeited` only).
- Exploit or failure: a loser's proof yields P = 0. They get nothing for settling, so a rational loser never does, and a lost
  device has the same effect. The collateral never reaches `lp_capital`. `liable_accounts` and `liable_payout_total`
  (tier × max_payout_mult, 10× the tier in the test params) are never released. Each abandoned loser permanently
  1. reserves 10× its tier of LP capital, which `lp_withdraw` and `set_params` can then never use;
  2. takes a slot in the OI cap, which counts `liable_accounts`.

  About half of all closes are losers, so the market reaches `OiCapReached` / `BelowReserve` and stops opening. An attacker can
  also do this on purpose for the price of the tier.
- Smallest fix: let `sweep_unclaimed` also accept `Closed` once `now > closed_ts + claim_window_secs`, with the same body:
  credit the collateral to LP and release the liability. Better: snapshot a separate, longer `settle_window_secs` for clean
  closes. Add a test, and add it to the Leaks/UX copy: "settle within N days or your payout goes to the LP".

### Important

**I1. The OI cap multiplies the requester's tier by the account count, not the sum of the tiers (decision 7)**
- `lib.rs:150-152`: `need = (liable_accounts+1) · tier · max_lev · 1e4`, where `tier` is the current request's tier.
- Failure: if nine 10,000-USDC positions fill the cap, a 100-USDC request still passes, because need = 10 × 100 × …. The cap
  is meant to bound total notional. LP solvency still holds through the reserve check at `:158`, so funds are not at risk. But
  the published OI bound is not what the program enforces. In addition, `lp_withdraw` (`:104-109`) checks only the reserve,
  not the OI cap (spec, item 5).
- Fix:
  - Keep `liable_tier_total: u128` on ZkMarket: add the tier at request, subtract it in `release`.
  - Require `(liable_tier_total + tier) · max_lev · 1e4 ≤ lp_capital · oi_insurance_mult_bps`.
  - Apply the same check in `lp_withdraw`.

**I2. Admin `set_params` can change the price source, and the funding budget, under live positions; the param change does not start the grace clock (decision 5)**
- `state.rs:160-181` (`apply` overwrites `price_source`, `max_rate_per_hour`, `rate_per_hour`, `max_mark_age_slots`), `lib.rs:65-75`,
  `state.rs:276-278` (`out_of_range` ignores `params_version`).
- Failure:
  1. **Price source.** The authority can repoint `PriceSource::PerpsMarket(key)` at any other perps market. Every open position
     is then marked against a different token, so the authority can forfeit them or fill pending closes at an arbitrary mark.
  2. **Funding budget.** Raising `max_rate_per_hour` and `rate_per_hour` charges live positions more funding than their proofs
     budgeted with the old Fmax. Accounts can then go below maintenance inside their "proven" range, which is bad debt the
     design says cannot occur.
  3. **Spec mismatch.** The spec says a param change starts every account's grace clock. Nothing does that: old-params
     accounts run until expiry, up to 24 h.
- Fix:
  - Make `price_source` immutable after `init_market`, or changeable only when `liable_accounts == 0`.
  - In `out_of_range`, also return true when `a.params_version != m.params_version`. Then `mark_out_of_range` starts grace and
    a refresh re-proves under the new params.
  - Alternatively, forbid raising `max_rate_per_hour` while `open_accounts > 0`.

**I3. Fills are a predictable-price option, and with these params the PerpsMarket mark is stale most of the time**
- `state.rs:318-326` (mark = raw `band_anchor_q64`), `lib.rs:224-229, 333-338` (fill at any slot ≥ request+delay, with no
  deadline), `ringside_perps/src/lib.rs:1406-1418` (the anchor moves only at 750-slot window boundaries, by at most 15%, toward
  a TWAP that anyone can read in advance).
- Failure:
  - **Arbitrage.** Before a window boundary everyone can compute the next anchor, which is `clamp(twap, anchor)`. A trader
    requests a long when the TWAP is ≥15% above the anchor. They (or the keeper) fill at the old anchor after the 10-slot
    delay. They request a close after the jump and settle a near-riskless +15% × leverage gain from the LP. Whoever calls
    the perps crank also picks when the anchor moves. The plan's claimed defences ("fill delay, band and open fee") do not
    stop this, because the price is known in advance and is not stale noise.
  - **Staleness.** `band_anchor_slot` is window-aligned: `+= elapsed·750`. So `slot − band_anchor_slot` runs from 0 to 749 even
    with constant cranking. With `max_mark_age_slots = 150` (test-params), a PerpsMarket mark is fresh only about 20% of the
    time. Fills, refreshes and forfeits error the rest of the time.
- Fix, before any PerpsMarket-priced pilot market:
  - Fill only at a price that was unknown at request time: require `band_anchor_slot > request_slot` at fill, and add a fill
    deadline that refunds or force-fills.
  - For PerpsMarket sources, validate `max_mark_age_slots ≥ TWAP_WINDOW_SLOTS`.
  - Note: Authority-priced devnet markets avoid the arbitrage, but they give the admin full control of the mark (see M6).

**I4. Grace clock oscillation: forfeit can fire with no fresh grace period (ledger T11 deferred-for-audit, confirmed)**
- `lib.rs:352-366, 371-379`.
- Exploit:
  1. The mark leaves the range for one window. A griefer calls `mark_out_of_range`, which sets `out_of_range_since`.
  2. The mark returns and nobody resets the clock.
  3. Hours later the mark pokes out for one slot. `forfeit` succeeds at once, with no fresh grace.

  The owner loses 10% of the tier and the position.
- Smallest on-chain fix (PerpsMarket and Authority sources both expose a price slot):
  - Store `oor_price_slot`, the `price_slot` seen at the last out-of-range observation.
  - `mark_out_of_range` refreshes it while the account stays out of range.
  - `forfeit` requires `current price_slot − oor_price_slot ≤ one window` (Authority: ≤ `max_mark_age_slots`). Otherwise it
    resets the clock instead of forfeiting.

  This forces continuous out-of-range observation, and the liveness burden falls on the keeper, not the trader. Until then,
  the Ringside reset keeper must run from day one of the pilot.

**I5. Free band width and range skew leak leverage, and sometimes side, beyond the Leaks table**
- `lib.rs:146` (any `band_lo ≤ mark ≤ band_hi` is accepted and stored publicly in `ZkAccount.band_lo/hi`), `state.rs:298-302`
  (centre may sit up to 25% of the half-width from the mark).
- Failure:
  - **Band width.** The open proof must hold at all four band × range corners, so the widest band a position can prove
    shrinks as leverage rises. Any client that chooses the band from the position (e.g. "widest feasible slippage") publishes
    a leverage estimate finer than the grid bucket.
  - **Range skew.** A client that skews the range toward the liquidation side (more room below for a long) publishes the side.
  - **Refresh widths.** With public entry and mark, the widths a trader can still refresh into after a large move separate
    winners from losers, which reveals the side. The Leaks table says only that the liquidation price is outside the range.
    That understates this, against the anti-goal "claiming more privacy than we have".
- Fix:
  - Make the band a fixed public ratio around the mark (a market param, checked in `request_open`).
  - Tighten the centre tolerance to what mark drift between proof and submission needs.
  - Bind Plan 2's client to a deterministic range and width policy: the width is fixed at open and refresh reuses it.
  - Add a Leaks row: "range width over time vs public entry can indicate side after large moves".

### Minor

- **M1** `lib.rs:452-463`: the late-claim penalty goes entirely to insurance. Spec decision 6 says keeper and insurance. Either
  split it or amend the spec.
- **M2** `state.rs:332-350` `validate_params` accepts values the program cannot use:
  - `range_widths_bps ≥ 10_000`, which `range_on_grid` silently rejects;
  - `oi_insurance_mult_bps = 0`, which blocks all opens;
  - `grace_slots = 0`, which allows mark+forfeit in one tx;
  - `fill_delay_slots = 0`;
  - an `Authority` source in a non-devnet build, where the mark is stale forever.

  Add lower bounds and reject these.
- **M3** No reduce-only or pause flag, which the plan's `request_open` called for (ledger T8 deferred). The workaround is
  `set_params` with `oi_insurance_mult_bps = 0`. That works, but it refunds every pending open and is undocumented.
- **M4** No owner cancel of `PendingOpen` (ledger T8 deferred). This is mitigated because `fill_open` is permissionless: the
  owner can self-fill or refund after the delay, or after the stale deadline.
- **M5** `fill_close` (`lib.rs:333-347`) has no stale-price fallback. A `PendingClose` waits as long as the price source is
  dead. It cannot be forfeited, so this is safe, but it is stuck.
- **M6** Devnet `set_mark` lets the authority forfeit any position, or pay its own positions the cap, by moving the mark. That
  is acceptable for the pilot because LP capital is Ringside's, but the pilot copy must say so plainly.
- **M7** Funding accrued after `range_expiry` (grace + keeper latency) is outside the Fmax budget. It is small, but it should
  be counted in the insurance sizing for Plan 3.
- **M8** `state.rs:136`: the doc comment on `open_accounts` says "or later, until Done". The code decrements at fill_close and
  forfeit. `PrivateOk` is not emitted on decrements, so indexers see a stale `private_ok`.
- **M9** `ZkAccount`s are never closed after `Done`, so rent is lost and the account_id cannot be reused. Add a `close =
  owner` on a final instruction, or document this.
- **M10** The commitment is not re-randomised on refresh. The spec says "new commitment (new salt)"; the plan dropped it. It is
  harmless, because the account is already linkable, but the spec should be updated to match.
- **M11** Ledger note "pending open fees sit in vault outside insurance": verified correct, and `assert_conserved` counts them.
  Informational only.

## Ledger triage: what must be fixed before the devnet pilot

| Ledger item | Verdict |
|---|---|
| T11 forfeit clock oscillation (deferred for audit) | **Fix before the pilot** (I4). The on-chain fix is small. At minimum the reset keeper must be live and monitored from day one. |
| Note "PerpsMarket source uses band_anchor_q64" | **Fix before any PerpsMarket-priced pilot market** (I3). Authority-priced markets may launch without it. |
| T8 no reduce-only flag | Not blocking. Document the `oi_insurance_mult_bps = 0` workaround (M3). |
| T8 no owner cancel of PendingOpen | Not blocking (M4). |
| T8 pending fees outside insurance | Not a defect (M11). |
| T12 carry `check_proof` | Done: feature-gated, not in IDL. |
| Rulings R4/R5/R6 | Implemented correctly. |

The new findings to fix before the pilot are **C1** (it will lock the market in normal use), **I1** and **I2** (price-source
immutability and starting grace on a params bump). I5 can go to Plan 2's client work, but the Leaks-table row belongs in the
pilot copy.

## Declined to judge

- Calibrating grace, maintenance and widths against `/data/backtest`. That is Plan 3.
- Trusted-setup quality. It is a labelled DEV single-contributor setup, as decision 13 says.
- Proving time on phones, the memo and key derivation, and the UI. Those are Plan 2.
- Funding as a symmetric borrow fee rather than premium-based. That is a documented v1 simplification.
- Whether the payout cap (`max_payout_mult`) is economically fair to large winners. That is a product decision.
- Arcium and `ringside_perps` behaviour beyond the fields read as a price source.

## Assessment

**Ready for the devnet pilot? With fixes.** The circuits are sound and the proof binding and money accounting are solid. C1 will
predictably lock up the market in ordinary use. I1, I2, I3 (for PerpsMarket sources) and I4 are cheap fixes that close real
holes between the spec's promises and what the program enforces.
