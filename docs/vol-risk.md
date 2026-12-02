# Volatility risk overlay (paper prototype)

Status: implemented in the PAPER engine (`client/src/paper/volrisk.ts`, `engine.ts`, `service.ts`, `backtest.ts`). The on-chain
program (`programs/ringside_perps`) has a STATELESS SUBSET since the `harden-and-run` work: see "On-chain subset" at the end. This file states the rules precisely so the rest can be ported.

## Why

A 72-hour backtest of 28 real memecoins through the paper engine showed the LP vault profitable on most coins and losing heavily on parabolic
pumps (HOOD 22.9x, XTEN 10.9x, Grok AI 6.2x): at the live x20 cap scale -$71k on those three, 40.7% max drawdown, $20.7k bad debt against
$6.2k fee income. The bad debt came from shorts whose liquidation price was jumped within a minute. The overlay shrinks exposure while a coin moves fast.

## Inputs (all integers; no clock, no randomness)

* `closes[k]`: the 1-minute closes of the market's mark, oldest first, one per minute, forward-filled over gaps, at least 91 (shorter is fine, windows clip).
  The LAST element is the live price of the current minute (the live spot in the service). Nothing after "now" is ever read (no look-ahead).
  Service: `history.ts` candles (marks), 15-minute ring not used. Backtest: the engine's mark at the end of each past minute, the minute's spot for the current one.
* `ageMin`: minutes since the pool was first seen, or unknown. Ringside curve: its on-chain creation time. External pool: its first recorded candle
  (the 24 h ring; the 7 d ring when older than 23 h). Hyperliquid: not used. Unknown or never recorded = no age floor.
* `tier`: pools use the program tiers 0-2; Hyperliquid majors are paper tier 3.

## Measures at minute t

* `move15`, `move60`: the largest `|ln(p_t / p_{t-k})|`, k = 1..15 / 1..60. Tested against a threshold T (percent) WITHOUT logarithms:
  `p_t * 10000 > min(window) * (10000 + T*100)` or `max(window) * 10000 > p_t * (10000 + T*100)`. So "+20%" means up 20% or down to 1/1.2 (-16.7%).
  The window is the k previous closes (clipped at the start of history).
* `ewma1m`: EWMA of the 1-minute absolute log returns over the last 60 returns, seeded with the first one, `e += (r - e) * 4389 / 65536`
  (half-life 10 minutes), with `r = 2|b - a| * 1e6 / (a + b)` in ppm (|ln(b/a)| to the third order). Pools only.

## Level (pools: Solana external pools and Ringside markets)

Raw level from moves: L1 if `move60 > 20%` or `ewma1m > 1.5%`; L2 if `move60 > 50%` or `move15 > 25%`; L3 if `move60 > 100%` or `move15 > 50%`.

Hysteresis: moves-level(t) = max of the raw levels of the 30 minutes t-29..t. It rises at once and falls only after 30 minutes in a row below it.

Age floor (applied after the hysteresis, not held): age < 24 h gives at least L1; age < 2 h at least L2.

level = max(moves-level, age floor).

## Level (Hyperliquid majors, tier 3)

Only extreme moves: L2 if `move60 > 15%`, L3 if `move60 > 30%`. No L1, no ewma, no move15, no age rule. Same 30-minute hold.

## Parameters per level

| | L0 | L1 | L2 | L3 |
|---|---|---|---|---|
| cap multiplier (oiCap, sideCap, accountCap, skewCap) | 1 | 0.6 | 0.35 | 0.15 |
| max leverage | tier max | min(tier, 5) | min(tier, 3) | min(tier, 2) |
| open-fee surcharge | 0 | +10 bps | +30 bps | +75 bps |
| maintenance floor for NEW / INCREASED positions | tier | tier +100 bps | tier +250 bps | tier +500 bps |
| ADL clear threshold (share of the budget) | 80% | 80% | 80% | 60% |

Hyperliquid majors (milder): L2: caps 0.8, max leverage min(tier, 10), surcharge +5 bps, maintenance +50 bps, ADL 80%.
L3: caps 0.5, max leverage min(tier, 5), surcharge +15 bps, maintenance +150 bps, ADL 70%. The venue's own max leverage still applies (min).

## What the engine does with it (`PriceView.risk`)

`risk = { level, capBps, maxLeverage, feeSurchargeBps, maintenanceFloorBps (absolute), adlClearBps }`. Absent, or neutral, the engine behaves exactly as before
(a digest of a fixed scenario pinned from the pre-overlay commit is a test).

* OPEN and INCREASE: `cap = floor(cap * capBps / 10000)` before the three checks (side OI vs 2 x cap, account share 20%, skew); leverage check uses
  min(tier, venue limit, risk.maxLeverage); fee = `size * (tier fee + feeSurchargeBps) / 10000`, the WHOLE fee through `distributeFee` unchanged
  (60% LPs / 20% protocol incl. keeper / 10% creator or LPs / 10% insurance); the surcharge part is tracked in `ledger.feesSurcharge`.
* Maintenance: the position stores `maintenanceBps = max(its current or the tier's, risk.maintenanceFloorBps)` when that is above the tier's. Liquidation
  (`health`), the shown liquidation price and the ticket preview use the position's own value. Existing positions KEEP their maintenance until they are
  increased (an increase under a higher floor raises the whole position's maintenance); it never falls while the position lives, and is cleared on a full close.
  A reduce keeps it.
* ADL: `check_budget` clears ADL mode when `net trader pnl * 10000 <= budget * adlClearBps` (default constant `ADL_CLEAR_BPS = 8000` is unchanged; the view supplies the override).
  Trip condition (over budget -> reduce-only + ADL) is unchanged.
* NEVER touched: closes, reduces (full and partial), liquidations, ADL closes, the band and the mark. Funding is touched only by the risk-scaled funding below (it still divides by the UNSCALED cap).
  They are never blocked and never pay the surcharge, in a reduce-only market too.
* Quotes and room (`openRoom`, `quote`) apply the scaled caps, so the API's `limits.*Cap`, `limits.maxLeverage` and `room` reflect the overlay.

## Service / API / UI

`risk: {level, label (Normal / Elevated / Volatile / Extreme), reasons[], maxLeverage, feeSurchargeBps, capBps, maintenanceFloorBps, holdLeftMin, enabled}` on every market row and detail
(public). `limits` gain `feeSurchargeBps` and `maintenanceFloorBps`. A refused order says why when the overlay tightened the limit. The ticket shows
"Volatile · max 3x · fees +0.30%", expandable to the reasons ("+64% in the last hour", "pool is 40 min old"). `PAPER_VOL_RISK=0` disables everything (default on).

## Porting notes

* The on-chain mark is a TWAP clamped to +-15% of a band anchor, so it lags a jump; the paper service appends the live spot to the mark history for the current minute.
  A program needs an equivalent of the 60 closes (e.g. a ring of 61 per-minute marks written by the keeper crank) and the pool's creation time.
* Per position `maintenance_bps: u16`; `PriceView.risk` becomes a market-level `risk_level` written by the crank (or computed from the ring); the level table above is the only other state.
* Pool age: first-seen is service knowledge; for a program use the pool/curve creation slot.
* Bounds: a level change takes effect on the next open; resting orders are re-checked at fill.

## Backtest

`node dist/paper/cli/memecoin-backtest-cli.js --in FILE --cap-mult 20 --vol-risk on|off` (default on; `--pool-age auto|fresh|old`). The report adds minutes by risk level,
surcharge charged and entries cut or refused by the overlay. Pool age in a replay: a pool whose first candle is after the dataset's first (born in the window) counts as
new from its first candle; others are older than the window.

Synthetic check (`parabolicDataset(1)`: 4 parabolic pumps peaking at x12-x26 in 3-6 h then a crash, 8 normal coins, cap-mult 20, all four strategies): see `test/paper-volrisk.test.mjs`
for the asserted numbers (bad debt down >= 60%, worst LP drawdown down >= 40%, normal coins' fee income within 10%).

## Risk-scaled funding and the per-market LP exposure cap (paper; added after the Grok AI run)

Why: on the real-data run the overlay cut bad debt from $20.7k to $3.3k at cap-mult 20, but the LP's worst drawdown stayed at 41% on "Grok AI" (a deep pool, ~65,775 SOL,
6.2x over ~7 h). Longs opened BEFORE the pump rode it, and limits on new opens cannot touch open positions. Two mechanisms act on what is already open. Both need the
overlay on (the levels); `PAPER_VOL_RISK=0` turns both off, `PAPER_VOL_FUNDING=0` only the funding, `PAPER_LP_CAP_BPS=0` only the cap. Neither is in the program yet.

### 1. Risk-scaled funding

The program's rate is `rate = FUNDING_BASE (0.05%/h) x (oiLong - oiShort) / cap`, clamped to +-FUNDING_MAX (0.5%/h), `cap` = the UNSCALED per-side OI cap (or the larger side if above it).
The overlay multiplies it by the level's multiplier and clamps to the level's per-hour cap (stored on `RiskOverride.fundingMult` / `fundingMaxPerHour`):

| | L0 | L1 | L2 | L3 |
|---|---|---|---|---|
| pools: multiplier | x1 | x3 | x8 | x20 |
| pools: per-hour cap (% of notional) | 0.5% | 0.6% | 0.8% | 1.0% |
| Hyperliquid majors: multiplier | x1 | x1 | x3 | x6 |
| majors: per-hour cap | 0.5% | 0.5% | 0.6% | 0.8% |

`rate = clamp(BASE x mult x (oiLong - oiShort) / cap, -capLevel, +capLevel)`; positive = longs pay. Because `cap` grows to the larger side, the skew share is at most 100%, so the
largest natural rate is `mult x 0.05%/h` (L3: exactly the 1%/h cap, so the cap is a safety bound and a larger multiplier is the thing to change). It applies only while the level holds
(volrisk's 30-minute hysteresis is the hold). Each accrual charges the whole interval since the last one at the rate of the level at THAT accrual (the crank runs every few seconds); a
program should accrue on every crank and every order, as it does now. Majors: Hyperliquid's own funding is NOT used by the paper engine (`HlAsset.funding` is informational), so
majors use the engine's skew funding with their milder table.

Where the money goes: unchanged. `fundingIndex` only changes the amount; `funding_owed` is realised into collateral on increase / reduce and netted into the payout on close, liquidation
and ADL. Longs pay `rate x oiLong`, shorts receive `rate x oiShort`, so the LP vault (the counterparty to the net skew) receives `rate x (oiLong - oiShort)` and every unit paid is
received by someone (test: LP gain = fee share + net funding; traders' realised = -(net funding) at a flat price).

Honest limit: the rate is normalised by the OI cap, not by the vault. For a deep pool the cap is far above what the vault can carry, so in the Grok-like run (12 longs of $600 x3
against a cap of ~$2M) funding is a rounding error (the LP's funding income rises from $0.97 to $1.17 over the whole run). It bites on a one-sided book that is a large share of the cap. To make it
matter at LP scale, normalise by `min(cap, k x LP value)` - a separate decision, not done here.

### 2. Per-market LP exposure cap

`lpExposure(positions, market, mark)`: the LP's mark-to-market on one market = the sum over open positions of PnL net of accrued funding, a loser floored at its collateral (what the traders
would take out of the vault if all closed at the mark). `lossUsd > 0` = LP down. Trips when `lossUsd x 10000 > lpValue x capBps` with `lpValue = lp_assets(vault)`.
Default `capBps`: 800 (8%) at L0-L1, 500 (5%) at L2-L3 (majors: 500 only at L3); configurable (`PAPER_LP_CAP_BPS="800,500"`, `L` or `L,H`, 0 = off; backtest `--lp-cap-bps`).

When tripped (`checkLpCap`, run by the crank before ADL): `market.lpCapSide` = the side whose positions hold the larger unrealised gain (the crowded side). That side is reduce-only: opens and
increases are refused (`LpCap`, API `lp_cap`, room limit `lp_cap`); the other side may open (it shrinks the skew); closes, reduces, liquidations never blocked. Its most profitable positions
(`adlRanking`, the same profit-ratio order as the budget ADL) are closed one at a time through the EXISTING `autoDeleverage`: at the mark, no fee, no penalty, counted in
`ledger.adls` (and `ledger.lpCapAdls`, `ledger.lpCapTrips`), at most 25 per crank pass, until the loss is under 80% of the limit (same hysteresis as the budget); then the flag clears.
The fill gets `adlReason: "lp_cap"` and the store's trade row is `kind: "adl"`; the UI shows "Auto-deleveraged at $X (market over its risk limit)" for every ADL.
Everything is keyed by `view.lpCap`: absent = the old path (the pinned digest test).

Interaction with the per-market loss budget (`check_budget`, tier `budgetBps`, 80% clear): the budget looks at REALISED net trader PnL (`traderNetPnl`) and flips the whole market to
reduce-only + ADL of any profitable position; the cap looks at OPEN mark-to-market and restricts one side. They share the ADL close. An ADL close realises the winner's profit into
`traderNetPnl`, so cap ADLs push the budget up and can trip it (then the market is reduce-only both sides and `autoDeleverage` runs as the budget ADL; the first fill reports
`lp_cap`, later ones may not). The cap therefore bounds the unrealised loss still riding on the market; what ADL already realised stays an LP loss, bounded by the budget.

Porting: the program needs the MTM without a position scan: per side keep `S = sum(size / entry)` (Q64) next to `oi`; the side's MTM is `mark x S - oi` (sign by side), ignoring the collateral
floor and funding (conservative: it overstates the LP's loss). The crank trips the flag and calls `auto_deleverage` for the top positions; `lp_cap_side: Option<u8>` on the market.

### Backtest

`--vol-funding on|off` (default on) and `--lp-cap-bps L[,H]` (default 800,500, 0 = off), both needing `--vol-risk on`. `--strategies holder` (opt-in) opens a long at minute 30+5k and keeps it
(until -30% from its peak): the longs that ride a pump. `grokDataset()` = one coin, 65,775 SOL, calm for 24 h, x6.2 over 7 h. Report adds LP net funding income, cap trips and cap ADL closes.
Asserted in `test/paper-vol-funding.test.mjs` (12 holders of $600 x3 plus the default momentum traders, cap-mult 20, $100k vault): cap + funding ON vs overlay only: LP max drawdown down >= 40%.

## On-chain subset (programs/ringside_perps: `vol_level`, `vol_params`, used by `execute_order` for opens/increases)

What is on-chain: the level table's cap multiplier (1 / 0.6 / 0.35 / 0.15), max leverage (tier / 5 / 3 / 2) and open-fee surcharge (0 / +10 / +30 / +75 bps, through the normal fee
split) for NEW or INCREASED positions only. Closes, reduces, liquidations and ADL are never touched. An order that reduces a market's net exposure is not refused by the (tightened) skew cap.

How the level is chosen (differs from the paper engine, because the program has no price history): the market keeps a reference TWAP (`Market.vol_ref_q64`, rolled at most once per
5-minute window by `execute_order` and `crank_funding`) and the one before it (`vol_prev_q64`). The level is the distance between the current 5-minute TWAP and the previous reference
(5 to 10 minutes back; the current reference while there is no previous one; no look-back after two idle windows): L1 beyond 10%, L2 beyond 15%, L3 beyond 30% (measured against the
lower price, so up and down are symmetric). SPOT IS NOT AN INPUT: it can be moved inside one transaction, so a spot-based level could be griefed (push a market to L3, cut other traders'
caps and raise their fees, swap back); the TWAP cannot be moved in one slot. A market whose mark is clamped by the 15% band, or whose pool is warming, already refuses new opens
(so in practice L2/L3 coincide with that clamp and L1 is the band the guard adds on its own).

Not on-chain (the documented gap): the 1-minute close history (`move15`/`move60`/`ewma1m`), the 30-minute hysteresis, the pool-age floor, the per-position maintenance floor,
risk-scaled funding, the per-level ADL clear threshold and the per-market LP cap overlay. The on-chain thresholds are applied to a TWAP move (about the paper's move itself, so more sensitive than before) and have not been backtested.
