# Private book risk simulation (risk total R PR2)

Status: first run, 14 Dec 2026, on **synthetic** price paths. **Gate A is not decided by it**: the result is not robust across seeds,
SOL fails the proposed line, and the range rule loses a large share of the LP vault in the model. It needs a rerun on real Pyth
candles.

Rerun on 23 Dec 2026 with the same figures (the pilot parameters are unchanged); the output now also gives the LP loss and the
number of seeds over the line.

Script: `sim/private_book.py`; results: `sim/results-private-book.json`. It holds itself to the spec's worked numbers
(`docs/risk-total.md` section 5) before it runs.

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
