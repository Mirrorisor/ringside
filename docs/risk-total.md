# Keyless risk total spec (R PR0)

Status: draft, for review. Written 14 Dec 2026 against main `6b7ec33`; the reserve stop, the per-market settings and the account layout
were updated on 24 Dec 2026 against main `a74f848`. A program change for devnet upgrade 3; no circuit change, so the setup ceremony is
untouched. It ships only if gate A in the simulation (R PR2) passes (decision 2).

Without the reserve stop in section 4 the rule fails gate A's proposed line on SOL, BTC and ETH. With it all three meet the line, on
minute prices from 2021 to 2026 (`docs/risk-sim.md`; the stop on withdrawals was tested in crashes and rallies, not over full years).
SOL stays on today's rule for real money (section 7).

Today the private book reserves **10 times every tier**, so one LP dollar backs ten cents of collateral. This spec replaces that with a
public worst-case total worked out from fields that are already public, so the LP vault gets about **4.3 times today's room on SOL and
4.7 times on BTC and ETH** with no decryption key anywhere (about 5 times before the reserve stop). It fixes the Nmax formula, the
per-account bound, margin g, when the total is updated, the reserve stop, stress mode and the shortfall rule, with worked numbers.

The maths is code: `zk/spec/riskbound.mjs`, tested in `zk/test/riskbound.test.mjs` against the circuit's own check in
`zk/spec/math.mjs`. The program port (R PR3) must match these vectors.

Sources: the private book build plan and the attack review (Claude Docs, 13 Dec 2026), and the code at main.

## 1. Code facts the design rests on

At `6b7ec33`, `programs/ringside_zk_perps/src`:

- `reserve(m)` is `liable_payout_total`, the sum over live accounts of `max_liability() = (collateral + open_fee_paid) × max_payout_mult`
  (10), so the tier times 10.
- `request_open` adds the liability **at request**, before the fill, and requires `lp_capital >= reserve(m)` there.
  `lp_withdraw` keeps `lp_capital >= reserve(m)`. `fill_open` (refund path), `sweep_unclaimed` and `settle` release it.
- The OI cap is `liable_tier_total × max_lev × 10,000 <= lp_capital × oi_insurance_mult_bps`. With the pilot's 5 and 50,000 that is
  tiers ≤ LP capital, so today the reserve binds, not the OI cap.
- `settle` sets `lp_capital = lp_capital + collateral - p` and refuses with `BelowReserve` if that goes negative: a short vault today
  means a winner cannot settle at all.
- The open circuit proves `healthyAt` at the four corners `E ∈ {bandLo, bandHi}`, `m ∈ {lo, hi}`, with `N ≤ C × maxLev` and
  `N ≤ maxNotional` (`zk/spec/math.mjs`, `openOk`). `C` is the collateral (tier minus open fee), `N` the notional.
- The refresh circuit proves `healthyAt` at the new `lo` and `hi` for the actual entry and the accrued funding.
- The funding index never falls, and funding is charged to both sides, so funding only lowers a payout.
- Band, range, collateral, maintenance, `Fmax`, `max_lev`, `max_notional` and, after fill, `entry_q64` are all public.

Changed since, at `a74f848`:

- Insurance can be lent into `lp_capital` when the reserve is short (`top_up_reserve`, at `request_open` and `set_params`). The loan is
  recorded in `ins_lent` and repaid before LP money leaves.
- `ZkMarket` has no spare bytes. New market fields go in `ZkMarketExt`, which has 22 left. `ZkAccount` has 7 left.

## 2. Nmax

For each side the program works out the largest notional any valid open proof for that side could hide. The health check is linear
in `N`:

```
healthyAt holds  <=>  N × D(side, E, m) <= C × F × E × BPS
D(side, E, m) = Fmax × E × BPS − s × (m − E) × BPS × F + m × maintBps × F        (s = +1 long, −1 short)
```

So

```
Nmax(side) = min( C × maxLev, maxNotional, min over the four corners with D > 0 of floor(C × F × E × BPS / D) )
```

and 0 if that is below 1 (the side cannot open). This is exactly the set `openOk` accepts: the test checks `openOk(Nmax)` and
`!openOk(Nmax + 1)` for both sides at every pilot width and tier, and on 2,000 random parameter sets.

The account stores **both** `nmax_long` and `nmax_short`, since the side is hidden. Storing one per side costs 8 bytes and is tighter
than one shared value, because each side's bound uses its own far edge (section 3).

Optional tightening (open question 3): the refresh proof shows health at the new range for the actual entry, so a refresh could lower
each side's Nmax (`nmaxAtRefresh`). It never raises it. It helps the losing side only, so it changes little; the simulation should say
whether it is worth the compute.

## 3. The live bound

```
bound_long  = C + ceil( nmax_long  × (max(hi − E, 0) + g × E) / E )
bound_short = C + ceil( nmax_short × (max(E − lo, 0) + g × E) / E )
bound       = min( max(bound_long, bound_short), tier × max_payout_mult )
```

`E` is the entry. This is the most the position could be paid while the mark stays inside its public range plus margin g, before
funding. The test checks that every `N ≤ Nmax` pays at most the bound at the far edge stretched by g. It counts the collateral in, as
today's `max_liability` does (see open question 2).

**Margin g** (decision 3): 5% on Pyth markets (SOL, BTC, ETH), 15% on TWAP-priced launch markets, stored per market as `g_bps`. Launch
markets do not use it yet (section 7). The minute-price runs keep 5%: payments above the bound came to at most 0.6% of the vault in a
year at the stops of section 4, and margins of 8% to 15% cost another 7% to 16% of the room. That holds only while the collateral is
counted in the bound (section 9, item 2).

**When it is set:**

| Instruction | What happens to the account's bound |
| --- | --- |
| `request_open` | Nmax for both sides from the band and range; bound reserved at the **worst entry in the band** (`boundAtRequest`), so the reserve check stays where it is today, now against the reserve stop (section 4) |
| `fill_open` | Recomputed at the actual entry; never higher than the request's |
| `refresh`, `refresh_delegated`, watchtower `refresh_ladder` | Recomputed for the new range (and Nmax tightened if open question 3 says yes) |
| `request_close`, `forfeit` | Kept until settle or sweep; the payout is still owed |
| `settle`, `sweep_unclaimed`, refund at `fill_open` | Released |

Each update touches one account: the market total moves by `new_bound − old_bound`. The account keeps `bound` so the release is exact.

The market keeps `risk_total` (replaces `liable_payout_total` for new accounts) and `reserve(m)` returns it. Old accounts keep tier ×
10 until they close: their `bound_version` is 0 and their bound is `max_liability()`. No migration.

## 4. The reserve stop, stress mode and the shortfall rule

**The reserve stop.** Each market on the range rule has a `stop_bps`: 8,500 on SOL, 9,000 on BTC and ETH. New opens and LP withdrawals
are refused when they would leave more than that share of the LPs' own money reserved:

```
own_lp = lp_capital − ins_lent
allowed  <=>  risk_total × 10,000 <= own_lp × stop_bps        (both sides as they would be after the instruction)
```

- **Opens:** checked at `request_open`, with the new bound at the worst entry in the band. `fill_open` needs no second check, since it
  never raises the bound.
- **LP withdrawals:** `lp_withdraw` repays lent insurance first, then checks. Any later way to take LP money out (LP shares, for example)
  makes the same check. A stop on opens alone does not work: LPs leaving in a crash would fill the vault to 100% by themselves.
- **Lent insurance does not count** as LP money here, and a market on the range rule does not top up from insurance to admit an open.
  Otherwise a loan would raise the room that the stop is there to hold back.
- **Refreshes, closes, forfeits and settles ignore the stop.** A refresh, or a loss to the LPs, can carry the total past it. That is what
  the space between the stop and 100% is for.
- **Refusals** return an error of their own, `ReserveStopReached`, added at the end of the list so no existing code changes number.
- **Markets on today's rule** (section 7) keep today's check, `lp_capital >= reserve`, with lent insurance counted as it is now.
- `stop_bps` is between 1 and 10,000, and a market cannot move to the range rule without one. Changing it affects only later
  opens and withdrawals, never a live position.

The LP can take out at most `own_lp − ceil(risk_total × 10,000 / stop_bps)`, and the page should show that figure.

**Trigger** (attack review risk 9): stress mode depends only on the bound against LP capital, never on a count of accounts.

```
stressed = risk_total > lp_capital
```

The stop does not move the trigger: stress still starts at 100%, so it stays the measure gate A uses.

It is worked out after every update and emitted as `StressChanged { market, stressed, risk_total, lp_capital }`.

**In stress mode** (decision 4): new opens and LP withdrawals are refused (the reserve stop already does this from a lower level),
refreshes always go through, so no winner is forced out. Closes and settles go through.

**Shortfall at settle** (decision 5). When `lp_capital + collateral < p`:

1. The insurance fund pays the gap, as far as it can.
2. Whatever is left becomes a claim: a `Claim` account (`["zkclaim", market, account]`) records the amount owed and its place in the
   market's queue (`claims_head`, `claims_tail`).
3. The settle pays what is available and completes, so the position is Done and the winner holds a claim, instead of today's
   `BelowReserve` refusal.
4. Open fees, close fees and new LP deposits go to the oldest claim first, through a permissionless `pay_claims` crank, before
   `lp_capital` grows.

The LP deposit page carries a plain notice that withdrawals pause whenever the reserve stop is reached, which in a busy market can be
often, and that in a long one-way move LPs also wait behind the claims queue (attack review).

## 5. Worked numbers

Pilot parameters (`zk/spec/test-params.json`): 1% band, 10% maintenance, `Fmax` 2.4e9 (24 h of funding headroom), `max_lev` 5,
1,000 USDC tier, g = 5%. All figures are times the collateral; today's reserve is 10 times the tier.

| Range width | Nmax long | Nmax short | Bound at request | Bound at fill (entry at mark) | Bound after a 30% move, range re-centred |
| --- | --- | --- | --- | --- | --- |
| ±15% | 4.08 | 3.56 | 1.86 | 1.81 | 3.22 |
| ±25% | 2.99 | 2.55 | 1.93 | 1.89 | 3.02 |
| ±40% | 2.13 | 1.79 | 1.99 | 1.96 | 2.85 |

So at open one fully reserved LP dollar backs about 0.5 dollars of collateral instead of 0.1, and still about 0.3 after a 30% move in the
trader's favour. New opens stop earlier, at the reserve stop, so in practice it is 0.43 to 0.46 on SOL and 0.45 to 0.48 on BTC and ETH
(the stop divided by the bound at request). With the bound at about 1.8 times collateral, the OI cap (tiers ≤ LP capital) stays slack.
These rows are a test, so a change to the formula changes the table.

## 6. Account and market layout

Appended to `ZkAccount` (shared with the payouts rent-payer field in one layout version, devnet upgrade 3):

| Field | Type | Meaning |
| --- | --- | --- |
| `bound_version` | u8 | 0 = tier × 10 (old accounts), 1 = range bound |
| `nmax_long`, `nmax_short` | u64 each | Section 2 (notional is below 2^48) |
| `bound` | u64 | Current bound, section 3 |

That is 25 bytes, and `ZkAccount` has 7 spare.

For the market: `bound_version` u8 (the rule new positions get), `risk_total` u128, `g_bps` u16, `stop_bps` u16, `stressed` bool,
`bound_fee_bps` u16, `max_share_bps` u16, `claims_head` u64, `claims_tail` u64, `claims_owed` u64. That is 50 bytes. They go in
`ZkMarketExt`, because `ZkMarket` has no room, and the extension has 22 spare. So both accounts need more reserved bytes at the next
devnet restart, or a resize later. A zeroed extension reads as `bound_version` 0, so a market nobody has configured keeps today's rule.

## 7. Settings per market, and the changes from the attack review

| Market | Rule for new positions | `g_bps` | `stop_bps` |
| --- | --- | --- | --- |
| BTC, ETH | range | 500 | 9,000 |
| SOL on devnet | range | 500 | 8,500 |
| SOL with real money | today's, tier × 10 | not used | not used |
| Launch markets | today's, tier × 10, until the conditions below | 1,500 once they move | to be simulated before they move |

- **SOL with real money keeps tier × 10** until LPs earn something that covers a rally like 2021 or 2023. In January 2023, with 80% of
  simulated traders long, the range rule at an 85% stop had the vault down about 44% at its lowest, against 12% under today's rule. Sides
  are hidden, so the program cannot cap one side, and neither the stop nor g fixes this.
- **Launch markets keep tier × 10.** Markets priced from a Ringside perps TWAP keep `bound_version` 0 until the zk launch fill rule in
  the opening batch plan is live and a devnet simulation shows the lag is closed. Only then do they move to g = 15%. Pyth markets are
  unaffected.
- **Charge for bound used.** The open fee includes `bound × bound_fee_bps / 10,000`, worked out at request from the reserved bound, so
  wide ranges cost more.
- **Cap one account's share.** `bound ≤ max_share_bps × lp_capital / 10,000` at request.
- **Stress triggers on liabilities**, as in section 4.
- **Plain notice to LPs**, as in section 4.
- **Audit item.** The auditor checks that the Nmax recorded on chain equals `nmaxAtOpen` for the same inputs, that the vectors
  in `zk/test/riskbound.test.mjs` pass against the Rust port, and that no path takes LP money out past the reserve stop.

Tests the reserve stop needs in the program PRs (R PR3 and R PR4): an open and a withdrawal exactly at the stop pass and one unit over
fail; a refresh past the stop goes through; lent insurance is repaid first and never adds room; a market on today's rule behaves as it
does now; and a changed `stop_bps` leaves live positions alone.

## 8. Decisions built in

Decided 13 Dec 2026: park the encrypted live totals behind gate B (1); the range total if gate A passes (2); g = 5% Pyth, 15% TWAP (3);
stress mode with refreshes allowed (4); insurance first, then a claims queue paid from fees and new LP money (5); delayed realised skew
per market per day once at least 10 positions closed (6, R PR1); gate B at 1.5 times on SOL, BTC and ETH plus the owner's yes to a
committee for those markets only (7).

Added 24 Dec 2026 from the minute-price runs, at the owner's request: the reserve stop on opens and LP withdrawals (85% on SOL, 90% on BTC
and ETH), g kept at 5%, and today's rule for SOL with real money.

## 9. Open, not decided here

1. **The charge and the share cap.** The review asked for a charge that "rises with the share of the keyless total a position takes"
   and a cap on "a set share of a market's keyless total". Measuring against the market total makes the first opener on an empty
   market pay or be refused the most, so this spec measures against the bound itself and against LP capital. Which reading is meant,
   and the values of `bound_fee_bps` and `max_share_bps`, are for the simulation and the owner.
2. **Gross or net.** LP capital pays only `p − collateral` at settle (the collateral is already in the vault), so counting `C` inside
   the bound, as the plan and today's `max_liability` do, reserves the collateral twice. Dropping it would give roughly another 2 times
   room. Kept gross here, to match the plan, and the simulation now backs it: g = 5% is enough because of that slack, and without it an
   all-long SOL rally (August 2021) left the vault short.
3. **Tighten Nmax at refresh**, section 2.
4. **Do insurance and the claims queue count toward the trigger?** The reserve stop leaves lent insurance out (section 4). The stress
   trigger still uses `lp_capital`, which now includes it, so the two differ while a loan is out. The claims queue counts in neither.
5. **Pyth gaps during grace** (plan risk table): answered for g. Gaps past 5% do happen during grace, but they cost little (section 3), so
   g and grace stay. Real Pyth prices and network delays are still untested.
6. **What decides gate A.** The plan says "rare" and the 1% line is a proposal. `docs/risk-sim.md` proposes four more marks (peak, longest
   spell, a vault floor of 70%, payments above the bound). At these settings SOL fails the 70% floor in 2021 and 2023, and BTC and ETH
   fail it in the harsher test. Whether that floor is part of the gate is the owner's call.
7. **What LP income lets SOL move to the range rule with real money.** Funding is zero in the pilot, and open fees, close fees and
   forfeit penalties go to insurance, not to LPs. In the runs, 30% a year of funding covered BTC and ETH in every year, but SOL still lost
   money in 2021 and 2023 at 45%.
8. **Changing parameters in stress.** `set_params` requires `lp_capital >= reserve`, so under this rule it is refused while a market is in
   stress, and that includes raising the funding rate. Keep that, or let through changes that do not add risk.

## 10. Corrections to the plan

- The plan computes Nmax and the bound at `fill_open`. The reserve check runs at `request_open`, before the entry is known, so the
  bound must be reserved there at the worst entry in the band and lowered at fill. Nmax itself depends only on the band and range, so it
  is fixed at request.
- The plan stores one Nmax "for either side". Two values (long and short) are tighter at no cost in trust.
- The plan stops opens and withdrawals only when the total passes LP money. On minute prices that fails gate A's line on every market, so
  both now stop earlier (section 4).
- The plan lists the pilot page's leverage as 4.0, 2.9 and 2.1 times. The exact Nmax at the 25% and 40% widths is 2.99 and 2.13; the
  page rounds down.
- Today a short vault makes `settle` fail. The claims queue in section 4 is a new instruction path, not only a rule, and needs its own
  tests in R PR4.
