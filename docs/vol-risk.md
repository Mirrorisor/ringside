# Volatility risk overlay (paper prototype)

Status: implemented in the PAPER engine only (`client/src/paper/volrisk.ts`, `engine.ts`, `service.ts`, `backtest.ts`). The on-chain
program (`programs/ringside_perps`) is NOT changed. This file states the rules precisely so they can be ported later.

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
* NEVER touched: closes, reduces (full and partial), liquidations, ADL closes, funding (the funding rate keeps using the unscaled cap), the band and the mark.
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
