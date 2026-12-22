# Keyless risk total spec (R PR0)

Status: draft, for review. Written 14 Dec 2026 against main `6b7ec33`. A program change for devnet upgrade 3; no circuit change, so
the setup ceremony is untouched. It ships only if gate A in the simulation (R PR2) passes (decision 2).

Today the private book reserves **10 times every tier**, so one LP dollar backs ten cents of collateral. This spec replaces that with a
public worst-case total worked out from fields that are already public, so the LP vault gets about **5 times more room** at open with
no decryption key anywhere. It fixes the Nmax formula, the per-account bound, margin g, when the total is updated, stress mode and the
shortfall rule, with worked numbers.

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
markets do not use it yet (section 7).

**When it is set:**

| Instruction | What happens to the account's bound |
| --- | --- |
| `request_open` | Nmax for both sides from the band and range; bound reserved at the **worst entry in the band** (`boundAtRequest`), so the reserve check stays where it is today |
| `fill_open` | Recomputed at the actual entry; never higher than the request's |
| `refresh`, `refresh_delegated`, watchtower `refresh_ladder` | Recomputed for the new range (and Nmax tightened if open question 3 says yes) |
| `request_close`, `forfeit` | Kept until settle or sweep; the payout is still owed |
| `settle`, `sweep_unclaimed`, refund at `fill_open` | Released |

Each update touches one account: the market total moves by `new_bound − old_bound`. The account keeps `bound` so the release is exact.

The market keeps `risk_total` (replaces `liable_payout_total` for new accounts) and `reserve(m)` returns it. Old accounts keep tier ×
10 until they close: their `bound_version` is 0 and their bound is `max_liability()`. No migration.

## 4. Stress mode and the shortfall rule

**Trigger** (attack review risk 9): stress mode depends only on the bound against LP capital, never on a count of accounts.

```
stressed = risk_total > lp_capital
```

It is worked out after every update and emitted as `StressChanged { market, stressed, risk_total, lp_capital }`.

**In stress mode** (decision 4): new opens and LP withdrawals are refused (the existing `lp_capital >= reserve` checks already do
this), refreshes always go through, so no winner is forced out. Closes and settles go through.

**Shortfall at settle** (decision 5). When `lp_capital + collateral < p`:

1. The insurance fund pays the gap, as far as it can.
2. Whatever is left becomes a claim: a `Claim` account (`["zkclaim", market, account]`) records the amount owed and its place in the
   market's queue (`claims_head`, `claims_tail`).
3. The settle pays what is available and completes, so the position is Done and the winner holds a claim, instead of today's
   `BelowReserve` refusal.
4. Open fees, close fees and new LP deposits go to the oldest claim first, through a permissionless `pay_claims` crank, before
   `lp_capital` grows.

The LP deposit page carries a plain notice that in a long one-way move, withdrawals can pause and LPs wait behind the claims queue
(attack review).

## 5. Worked numbers

Pilot parameters (`zk/spec/test-params.json`): 1% band, 10% maintenance, `Fmax` 2.4e9 (24 h of funding headroom), `max_lev` 5,
1,000 USDC tier, g = 5%. All figures are times the collateral; today's reserve is 10 times the tier.

| Range width | Nmax long | Nmax short | Bound at request | Bound at fill (entry at mark) | Bound after a 30% move, range re-centred |
| --- | --- | --- | --- | --- | --- |
| ±15% | 4.08 | 3.56 | 1.86 | 1.81 | 3.22 |
| ±25% | 2.99 | 2.55 | 1.93 | 1.89 | 3.02 |
| ±40% | 2.13 | 1.79 | 1.99 | 1.96 | 2.85 |

So at open one LP dollar backs about 0.5 dollars of collateral instead of 0.1, and still about 0.3 after a 30% move in the trader's
favour. With the bound at about 1.8 times collateral, the OI cap (tiers ≤ LP capital) stays slack. These rows are a test, so a change
to the formula changes the table.

## 6. Account and market layout

Appended to `ZkAccount` (shared with the payouts rent-payer field in one layout version, devnet upgrade 3):

| Field | Type | Meaning |
| --- | --- | --- |
| `bound_version` | u8 | 0 = tier × 10 (old accounts), 1 = range bound |
| `nmax_long`, `nmax_short` | u64 each | Section 2 (notional is below 2^48) |
| `bound` | u64 | Current bound, section 3 |

Appended to `ZkMarket`: `risk_total` u128, `g_bps` u16, `stressed` bool, `bound_fee_bps` u16, `max_share_bps` u16, `claims_head` u64,
`claims_tail` u64, `claims_owed` u64.

## 7. Decided changes from the attack review

- **Launch markets keep tier × 10.** Markets priced from a Ringside perps TWAP keep `bound_version` 0 until the zk launch fill rule in
  the opening batch plan is live and a devnet simulation shows the lag is closed. Only then do they move to g = 15%. Pyth markets are
  unaffected.
- **Charge for bound used.** The open fee includes `bound × bound_fee_bps / 10,000`, worked out at request from the reserved bound, so
  wide ranges cost more.
- **Cap one account's share.** `bound ≤ max_share_bps × lp_capital / 10,000` at request.
- **Stress triggers on liabilities**, as in section 4.
- **Plain notice to LPs**, as in section 4.
- **Audit item.** The auditor checks that the Nmax recorded on chain equals `nmaxAtOpen` for the same inputs, and that the vectors
  in `zk/test/riskbound.test.mjs` pass against the Rust port.

## 8. Decisions built in

Decided 13 Dec 2026: park the encrypted live totals behind gate B (1); the range total if gate A passes (2); g = 5% Pyth, 15% TWAP (3);
stress mode with refreshes allowed (4); insurance first, then a claims queue paid from fees and new LP money (5); delayed realised skew
per market per day once at least 10 positions closed (6, R PR1); gate B at 1.5 times on SOL, BTC and ETH plus the owner's yes to a
committee for those markets only (7).

## 9. Open, not decided here

1. **The charge and the share cap.** The review asked for a charge that "rises with the share of the keyless total a position takes"
   and a cap on "a set share of a market's keyless total". Measuring against the market total makes the first opener on an empty
   market pay or be refused the most, so this spec measures against the bound itself and against LP capital. Which reading is meant,
   and the values of `bound_fee_bps` and `max_share_bps`, are for the simulation and the owner.
2. **Gross or net.** LP capital pays only `p − collateral` at settle (the collateral is already in the vault), so counting `C` inside
   the bound, as the plan and today's `max_liability` do, reserves the collateral twice. Dropping it would give roughly another 2 times
   room. Kept gross here, to match the plan.
3. **Tighten Nmax at refresh**, section 2.
4. **Do insurance and the claims queue count toward the trigger?** This spec uses LP capital only, which goes into stress sooner.
5. **Pyth gaps during grace** (plan risk table): if the simulation shows a gap past g = 5% during grace, raise g on Pyth markets or
   shorten grace.

## 10. Corrections to the plan

- The plan computes Nmax and the bound at `fill_open`. The reserve check runs at `request_open`, before the entry is known, so the
  bound must be reserved there at the worst entry in the band and lowered at fill. Nmax itself depends only on the band and range, so it
  is fixed at request.
- The plan stores one Nmax "for either side". Two values (long and short) are tighter at no cost in trust.
- The plan lists the pilot page's leverage as 4.0, 2.9 and 2.1 times. The exact Nmax at the 25% and 40% widths is 2.99 and 2.13; the
  page rounds down.
- Today a short vault makes `settle` fail. The claims queue in section 4 is a new instruction path, not only a rule, and needs its own
  tests in R PR4.
