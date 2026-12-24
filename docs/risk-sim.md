# Private book risk simulation (risk total R PR2)

Status: first run, 14 Dec 2026, on **synthetic** price paths. **Gate A is not decided by it**: the result is not robust across seeds,
SOL fails the proposed line, and the range rule loses a large share of the LP vault in the model. It needs a rerun on real Pyth
candles.

Rerun on 23 Dec 2026 with the same figures (the pilot parameters are unchanged); the output now also gives the LP loss and the
number of seeds over the line.

Script: `sim/private_book.py`; results: `sim/results-private-book.json`. It holds itself to the spec's worked numbers
(`docs/risk-total.md` section 5) before it runs.

**24 Dec 2026: run on real prices**, hourly and 15-minute from 2022 and then every minute from 2021; see the last two sections. The
range rule should not ship as written: on minute prices SOL, BTC and ETH all fail the 1% line. Recommended instead, with g kept at 5%:

- **No new opens and no LP withdrawals past 85% of LP capital reserved on SOL, or 90% on BTC and ETH.** Stopping opens alone is not
  enough, because LPs can still withdraw until the vault is fully reserved. This replaces the 95% stop on opens that an earlier version
  of this page pointed to.
- **SOL stays on today's rule for real money** until LPs earn something that covers a rally. No setting here fixes that loss.

The spec (`docs/risk-total.md`, sections 4 and 7) now carries these settings. It is still a draft, and nothing in the program has changed.

## What it compares

Four reserve rules on the same price paths and the same stream of would-be traders. Each rule admits its own book: an open goes in
only when the rule's total plus the new position's reserve fits within LP capital.

| Rule | Reserve per market |
| --- | --- |
| today | tier × 10 for every position |
| range | the sum of live bounds (spec section 3), g = 5% |
| netting | the range rule, netted with an exact live aggregate of side × size (what the parked committee route would give), capped at the range total |
| perfect | the actual worst total payout over one common move, knowing every side and size (a floor nobody can reach) |

## Result (365 days, 4 seeds, synthetic paths)

Capacity is average open collateral per LP dollar. Stress is the share of hours the rule's total is above LP capital.

| Market | today | range | netting | perfect | Range: hours in stress (worst seed) | Shortfalls |
| --- | --- | --- | --- | --- | --- | --- |
| SOL (85% vol) | 0.10 | 0.50 | 0.81 | 0.84 | 1.7% (1.9%) | none |
| BTC (50% vol) | 0.10 | 0.51 | 0.84 | 0.88 | 0.3% (0.4%) | none |
| ETH (65% vol) | 0.10 | 0.51 | 0.83 | 0.86 | 0.7% (0.9%) | none |

- The range rule gives about **5 times** today's room, as the spec worked out.
- Netting would add about another **1.6 times**, which is the most gate B's committee could unlock.
- Against a proposed gate A line of under 1% of hours in stress and no shortfall, these four seeds pass BTC and ETH and fail SOL.
  Twelve more seeds (below) do not bear out ETH. The plan gives no number for "rare"; the 1% line is a guess for the owner to set.
- Positions paid more than their bound (a move past range + g before the forfeit) were under one per year per market.

## Spread across seeds and LP loss

The same run on seeds 4 to 15 (`--first-seed 4 --seeds 12`, output in `sim/results-private-book-seeds-4-15.json`). Range rule,
synthetic paths; LP loss is the mean share of the 1,000,000 USDC starting vault lost over the year.

| Market | Hours in stress, 12 seeds: mean (worst) | Seeds over 1% | LP loss, range rule (seeds 0 to 3 / 4 to 15) | LP loss, today's rule |
| --- | --- | --- | --- | --- |
| SOL | 1.66% (3.63%) | 9 of 12 | 78% / 67% | 24% / 21% |
| BTC | 0.30% (0.81%) | 0 of 12 | 52% / 43% | 12% / 11% |
| ETH | 0.74% (1.77%) | 2 of 12 | 65% / 54% | 17% / 15% |

- **SOL fails** the proposed line. **ETH is undecided**: its mean is under the line and some seeds are over it. BTC is under it on
  all sixteen seeds.
- No shortfall in any run.
- The range rule loses about three to four times as much as today's rule, because it admits about five times the positions and the
  model charges no fees or funding.

## What this run cannot tell yet

- **The paths are synthetic**: fat-tailed hourly returns with trending regimes at SOL 85%, BTC 50%, ETH 65% annual vol. Real candles
  can be replayed with `python3 sim/fetch_pyth_candles.py` then `python3 sim/private_book.py --candles sim/data/pyth-hourly.json`.
  The Pyth host was not reachable from the session that built this, so the fetcher is untested.
- **Traders are harsh**: 65% follow the last day's trend at 50% to 100% of their Nmax, and 10% never refresh. With no fees or funding
  in the model, the LP loses money in every rule, which shrinks LP capital and pushes stress up. Fees and funding would lower stress.
- Launch (TWAP) markets are left out: none can be created on the private program today, and the risk total spec keeps them at
  tier × 10 (spec section 7).
- The insurance that the program now lends against the payout reserve, and refunds of refused or outdated positions, are not modelled.
- One-hour steps: a forfeit waits one hourly close out of range, longer than the pilot's grace of 300 slots.

## Real prices, hourly and 15-minute (24 Dec 2026)

Scripts: `sim/binance_candles.py` (prices) and `sim/private_book_real.py` (runs); results: `sim/results-private-book-real.json`.
Hourly Binance closes against USDT from 1 Jan 2022 to 23 Dec 2026, one missing hour filled with the last close. Each calendar year,
and the last 365 days, is its own run with a fresh 1,000,000 USDC vault per market. The stored synthetic results reproduce exactly
with the same code.

**Range rule, hours in stress, worst of four seeds** (a seed changes the simulated traders, not the prices):

| Market | 2022 | 2023 | 2024 | 2025 | Last 365 days | Under 1% |
| --- | --- | --- | --- | --- | --- | --- |
| SOL | 1.46% | 2.05% | 0.98% | 0.92% | 0.49% | FAIL |
| BTC | 0.37% | 0.33% | 0.25% | 0.11% | 0.24% | pass |
| ETH | 0.78% | 0.26% | 0.43% | 0.61% | 0.41% | pass |

**All four rules**, worst stress over the five periods. No run of any rule had a shortfall.

| Rule | SOL | BTC | ETH | Capacity |
| --- | --- | --- | --- | --- |
| today | 0% | 0% | 0% | 0.10 |
| range | 2.05% | 0.37% | 0.78% | 0.51 to 0.52 |
| netting | 4.26% | 1.10% | 1.59% | 0.87 to 0.88 |
| perfect | 1.47% | 0.18% | 0.32% | 0.89 to 0.91 |

**LP capital over the period**, mean of four seeds, range rule / today's rule. The model pays LPs no fees or funding:

| Period | SOL | BTC | ETH |
| --- | --- | --- | --- |
| 2022 | +7% / +2% | +3% / +1% | -2% / -1% |
| 2023 | -46% / -11% | -21% / -4% | -10% / -1% |
| 2024 | -1% / -2% | -11% / -3% | -16% / -3% |
| 2025 | +10% / +3% | +2% / +1% | +3% / +2% |
| Last 365 days | -2% / +1% | -4% / +1% | 0% / +1% |

### Checks outside the spec

- **Stopping opens early.** With new opens stopped at 95% of LP capital, the worst stress is 0.14% on SOL, 0.00% on BTC and 0.05% on
  ETH, and capacity is still about 4.9 times today's. At 90% SOL is at 0.06% and capacity about 4.7 times. This holds only while LPs
  don't withdraw, and minute prices need a lower stop on SOL (next section). It does not cut LP losses: SOL in 2023 still loses 43%.
- **The step length matters.** On 15-minute closes (2025 and the last 365 days only) the worst stress rises to 1.72% on SOL, 0.86% on
  BTC and 1.51% on ETH, so ETH fails too. With the 95% stop it is 0.06% on SOL and 0.00% on the others. The gate A line needs a stated step.
- **Trader behaviour** moves LP results, hardly stress: SOL in 2023 averages 1.8% of hours with no trend following and 2.2% with 90%,
  and the vault loses 42% and 54% (two seeds each).
- **Funding** at the program's ceiling (0.01% of notional an hour) leaves the vault ahead in every market and period, assuming traders
  keep coming at that price. SOL still fails on stress.

### What it does not cover

Traders and positions are still simulated, and the vault is always full. Moves inside a step are invisible, and an hourly step is
longer than the pilot's grace of 300 slots. LP deposits and withdrawals (the next section covers withdrawals), the claims queue, insurance loans, the bound fee and the
share cap are not modelled. The candles are a community copy of Binance's public data, not Pyth, and USDT is not exactly USD.

## Real prices, every minute (24 Dec 2026)

Scripts: `sim/minute_prices.py` (prices) and `sim/private_book_minute.py` (runs, needs numba); results:
`sim/results-private-book-minute.json`. The runner is a compiled port of the same simulation and gives the original's figures at hourly
steps. At minute steps a position is forfeited after 2 minutes out of range, close to the pilot's 300 slots, instead of an hour.

### How full the vault may get, and how wide g should be

Full years 2021 to 2026 (to 19 December), a fresh 1,000,000 USDC vault for each, worst year and seed. Each cell is SOL / BTC / ETH.
Wider margins were proposed in review: 12% to 15% on SOL, 8% to 10% on BTC and 10% to 12% on ETH, taken from the range edge.

| Range rule | Room against today | Hours in stress | Longest spell, hours | Peak total over LP capital |
| --- | --- | --- | --- | --- |
| As written | 5.1 / 5.2 / 5.2 times | 9.57% / 2.95% / 4.85% | 22.8 / 9.7 / 7.7 | 1.24 / 1.11 / 1.11 |
| Opens stop at 95% | 4.8 / 5.0 / 4.9 | 0.52% / 0.11% / 0.05% | 11.2 / 5.0 / 3.6 | 1.17 / 1.06 / 1.07 |
| Opens stop at 90% | 4.6 / 4.7 / 4.7 | 0.06% / 0.01% / 0.01% | 4.9 / 0.5 / 1.1 | 1.12 / 1.01 / 1.01 |
| Opens stop at 85% | 4.3 / 4.4 / 4.4 | 0.00% / 0.00% / 0.00% | 0.1 / 0 / 0 | 1.03 / 0.95 / 0.96 |
| 85%, lower wide margins | 3.8 / 4.1 / 4.0 | 0.00% / 0.00% / 0.00% | 0.1 / 0 / 0 | 1.04 / 0.95 / 0.95 |
| 85%, higher wide margins | 3.6 / 4.0 / 3.8 | 0.01% / 0.00% / 0.00% | 0.8 / 0 / 0 | 1.04 / 0.95 / 0.96 |

- **Every market fails as written.** The 1% line needs a stated step, and a minute is the honest one.
- **85% on SOL, 90% on BTC and ETH.** In a harsher test (90% trend followers, forfeits after 5 minutes at the worst price of the minute)
  SOL's longest spell is 6.6 hours at 90% and 1.2 hours at 85%. BTC and ETH stay at 1.8 hours or less at 90%.
- **g stays at 5%.** Prices do pass 5% within minutes, but payments above the bound came to at most 0.6% of the vault in a year (SOL in
  2021) and under 0.15% in each year since, at the recommended stops. Wider margins cost another 7% to 16% of the room for that.
- **The collateral stays in the bound** (open question 2 of the spec). It is the slack that makes 5% enough. Without it, an all-long SOL
  rally (August 2021) left the vault up to 87,000 USDC short.
- No full-year run, and no run of the stops above through the crashes below, had a shortfall.

### LPs leaving

The crashes of March 2020, May 2021, November 2022, August 2024 and October 2025, with 80% of traders on the winning side, opens stopped
at the recommended share, and LPs pulling out 5% of the vault an hour whenever they are allowed to:

| Withdrawals | Hours in stress, mean per crash and market | Longest spell |
| --- | --- | --- |
| None | 0 to 0.1 | under 10 minutes |
| Until the vault is fully reserved, as the spec had it before | 7.5 to 65 | 17 hours |
| Stopped at the same share as opens | 0 to 0.1 | under 10 minutes |

### What no setting fixes: LP losses in a crowded SOL rally

In January 2023, with 80% of traders long, the SOL vault was down 44% at its lowest, against 12% under today's rule, and spent about 10
hours in stress even at 85%. In August 2021 it was down 78%, against 29%. Sides are hidden, so the program cannot cap one side.

Over full years, at a 90% stop, mean change in the vault if both sides pay funding to it and traders keep coming at that price:

| Funding a year | BTC, worst year | ETH, worst year | SOL, 2021 | SOL, 2023 |
| --- | --- | --- | --- | --- |
| None, as in the pilot | -20% | -15% | -52% | -35% |
| 15% | -7% | -2% | -49% | -27% |
| 30% | +10% | +14% | -38% | -14% |
| 45% | +27% | +30% | -19% | -2% |

With traders picking sides at random and no funding, SOL still loses 58% in 2021 and 29% in 2023.

### Pass marks

The hours in stress alone hide how deep and how long a spell is. Proposed marks, on minute prices, beside the 1% line:

| Mark | At the recommended stops |
| --- | --- |
| Peak total at most 1.15 times LP capital | Pass, 1.07 at worst. A crowded SOL rally reaches 1.11 to 1.30 |
| At most 6 hours of stress in a row | Pass, 1.8 hours at worst. A crowded SOL rally fails |
| No shortfall, and the vault never below 70% | No shortfall. **The 70% floor fails** on SOL in 2021 and 2023, and on BTC and ETH in the harsher test |
| Under 0.05% of positions paid above their bound | Pass, 0.03%. SOL in 2021 reaches 0.08% in the harsher test |

### Limits

Traders are simulated, with two seeds for the full years and four for the crashes and rallies, and the vault is always full, which
overstates stress and losses. The recommended withdrawal stop is tested in the crashes and rallies, not over full years. Oracle and
network delays appear only as a longer grace. The claims queue, insurance loans, the bound fee and the share cap are still not modelled.
The candles are community copies of Binance's public data with no stated licence, so they are not in the repo. Pyth would differ slightly.
