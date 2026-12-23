# Private portfolio margin: simulation results (margin PR 1)

Status: draft. Run 14 Dec 2026 with `python3 sim/portfolio_margin.py` (365 days, 4 seeds, about 70,000 portfolios), output in
`sim/results-portfolio-margin.json`; rerun on 23 Dec 2026 with the same output, the pilot parameters being unchanged. **Synthetic correlated paths**, not real candles: rerun with `--candles` from
`sim/fetch_pyth_candles.py` before the numbers are used for a decision.

## Result

The additive rule in `docs/margin.md` posts **56% of the collateral** that the same legs need as separate accounts, with **no LP
loss** in any run. A scenario rule would post a little less once rounded to tiers (52%), but at exact collateral it left accounts
below maintenance with every leg still in range, which nothing can forfeit, and produced bad debt. Recommendation: keep the additive
rule; add finer portfolio tiers before considering any correlation credit.

| Rule | Collateral posted vs separate | Exact need vs separate | Accounts with bad debt | Hours below maintenance, all legs in range |
| --- | --- | --- | --- | --- |
| separate accounts (today) | 1.00 | 0.22 | 0 | 0 |
| additive (spec), 1,000 / 10,000 tiers | 0.56 | 0.22 | 0 | 0 |
| scenario, 1,000 / 10,000 tiers | 0.52 | 0.12 | 0 | 23 |
| additive at exact collateral | 0.22 | 0.22 | 0 | 0 |
| scenario at exact collateral | 0.12 | 0.12 | 10 (0.04 per 1,000 USDC posted) | 663 |

Hedged portfolios (a long and a short among the legs, 62% of the sample) post 18,200 USDC as separate accounts on average, 9,836 under
the additive rule and 9,148 under the scenario rule.

## What it means

- At open the additive rule needs exactly what separate accounts sized to the cent would need: every leg's worst corner is a loss.
  The whole saving today is **tier rounding and one open fee**. Separate legs each round up to 100, 1,000 or 10,000 USDC; the
  portfolio rounds once.
- The coarse portfolio tiers (1,000 and 10,000 USDC) still waste most of the room: posted collateral is 2.5 times the exact need.
  A 2,500 and 5,000 USDC tier would take more of it than any correlation credit, at no risk to the LPs. That is a parameter change
  for the spec, not a new rule.
- The scenario rule trusts 90 days of joint moves. Inside a range box that history did not cover, an account can sit below
  maintenance while no leg is out of range, so the forfeit trigger never fires and the LPs carry the loss. Making it safe would need
  a health-based liquidation that reveals sizes, which the private book is built to avoid.

## Model

- Markets SOL, BTC, ETH: hourly multivariate Student-t(3) returns with a shared scale (joint crashes), correlations BTC-ETH 0.80,
  BTC-SOL 0.70, ETH-SOL 0.75, annual vols 85%, 50%, 65%, and trending regimes per market.
- Two portfolios open per hour on average, two or three legs (three markets only), random sides, notional 300 to 8,000 USDC per leg,
  range widths 15, 25 or 40%, pilot band 1%, maintenance 10%, Fmax headroom in the margin check.
- Held one range lifetime (24 h) with no refresh. A leg out of range is forfeited after one hourly step of grace; bad debt is account
  equity below zero at forfeit or close. Funding is left out of P&L.
- Scenario rule: every 24 h joint return in the trailing 90 days, each clipped to its leg's range, at the worst band end.

## Caveats

- Synthetic paths. Real candles may have fatter joint tails, which would make the scenario rule worse, not better.
- No refresh, so the gain the additive rule gets at refresh (a leg in profit carrying the others) is not counted here.
- Four legs are not tested; there are three markets in the sample.
