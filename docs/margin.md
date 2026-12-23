# Private portfolio margin spec (margin PR 0)

Status: draft, for review. Written 14 Dec 2026, stacked on the risk total spec (`docs/risk-total.md`) and its simulation
(`docs/risk-sim.md`), and brought up to the single-position program on 23 Dec 2026. No program or circuit change ships from this
PR. The circuit work (portfolio open, refresh, settle) and the program work are held until after the outside audit and until the
phone bench lands. The circuits are on BLS12-381 (`docs/zk-bls12381.md`).

Today each private position is its own account with its own collateral. A trader long SOL and short ETH posts two tiers. This spec
lets one hidden account hold **up to four legs in different markets against one collateral**, checked by one margin inequality in
the open circuit, so a hedged trader posts less and the LP vaults see the same worst-case bounds as today.

The maths is code: `zk/spec/portfolio.mjs`, tested in `zk/test/portfolio.test.mjs` against today's single-position check in
`zk/spec/math.mjs`. Circuits and the program must match those vectors.

## 1. Account layout

- **ZkPortfolio** (new account, one per portfolio): owner commitment, collateral tier and amount, status, open and close slots, and
  up to four **leg records**. Each leg record is public except side and size: market, leg tier, entry band `[bandLo, bandHi]`,
  range `[lo, hi]` and range expiry, funding snapshot, close mark and close index once closed.
- **Escrow**: one program-wide token account holds portfolio collateral. Per-market LP vaults never hold a portfolio's collateral,
  they only receive losses and pay capped gains at settle.
- **Commitment**: a Poseidon commitment to `[ownerSecret, salt, side_1, N_1, …, side_4, N_4]`, unused legs as `(0, 0)`. It takes
  its own tagged domain in `zk/spec/domains.json`, never the single position's and never an untagged hash. Nine inputs is more than
  the registry and the Poseidon instances take today (four), so the exact construction is open until margin PR 2.
- **Proof version**: like `ZkAccount`, the account records the proof version and the verifying keys' fingerprint, and a portfolio
  opened under other keys is ended by a refund, as `refund_outdated` does.
- **Collateral tiers**: 1,000 and 10,000 USDC (the 100 USDC tier stays single-position only). Each leg names a **leg tier** from its
  market's tier list; the leg tier sets that leg's caps and its reserve in its market, exactly as a single position of that tier.

## 2. Leg rules

- One to four legs, **no two in the same market**.
- Only markets with a Pyth or Authority mark can be legs. TWAP-priced markets (none can be created today) would stay
  single-position, because their wider margin g (15%) and manipulation exposure do not net. The portfolio's market list is public.
- Per leg: `1 ≤ N ≤ legTier × maxLev` and `N ≤ maxNotional`, the same caps as today with the leg tier as the base.
- The sum of leg tiers may exceed the collateral; the margin inequality is what binds.

## 3. The margin inequality

Today's check at one corner (`healthyAt`, with `fund = Inow − Isnap + Fmax`) rearranges to

    N × demand ≤ C × F × E × BPS,    demand = fund·E·BPS − s·(m − E)·BPS·F + m·maintBps·F

so the leg needs `N × demand / (E × BPS)` of the scaled collateral `C × F`. The portfolio check adds these needs:

    Σ_legs q_i ≤ C × F,    q_i = ceil(N_i × demand_i / (E_i × BPS)) at leg i's worst corner

**Worst corner.** Divided by `E`, the demand is `fund·BPS + (m/E)·F·(maintBps − s·BPS) + s·BPS·F`: linear in `m/E` with a
coefficient whose sign is `−s` (because `maintBps < BPS`). So a long is least healthy at the lowest `m/E`, `(E, m) = (bandHi, lo)`,
and a short at the highest, `(bandLo, hi)`. One corner per leg replaces the four corners today's circuit checks; the test suite
checks this against the all-corner product on random portfolios.

**Checked quotients.** The circuit cannot divide. Each `q_i` is a hidden witness, checked by multiplying back:
`q_i × den_i ≥ num_i` and `q_i × den_i < num_i + den_i`, with `den_i = E_i × BPS > 0`. That pins `q_i` to the ceiling: losses
round up, gains round toward zero, both against the trader. With one leg the check is exactly today's (an integer sum is at most
`C × F` exactly when the unrounded need is).

**No correlation credit.** Each leg is taken at its own worst corner, as if all markets move against the trader at once. At open
every leg's worst corner is a loss (the range straddles the entry), so the portfolio needs exactly what separate accounts sized
exactly would need. The saving at open is tier rounding and one open fee instead of one per leg. Gains count at **refresh**: once a
leg is far enough in profit that its new range sits wholly on the winning side of its entry, its `q_i` is negative and carries the
other legs. A scenario rule (one joint move per scenario) could release more collateral at open; margin PR 1 measures how much, and
what it costs the LPs, before anyone builds it.

**Refresh** proves the same inequality with each leg's actual entry, accrued funding and new range, one leg's range changing at a
time. A leg whose range expires uses today's grace rules.

## 4. Liquidation

If any leg is out of its range for the grace period (300 slots), anyone can forfeit the **whole** portfolio, as today. The keeper
reward and forfeit penalty are taken once from the collateral. Forfeiting one leg alone would need the circuit to prove the other
legs still healthy without the forfeited one, which leaks a size; not in scope.

## 5. Settle

At close every leg's P&L is public (as today, the payout reveals it per position). For each leg:

- A **winning** leg's market pays its gain, capped at `legTier × maxPayoutMult`, into the escrow.
- A **losing** leg's market is paid its loss from the escrow.
- The trader gets what is left, never below zero.

If collateral plus capped gains do not cover the losses, the losing markets share what is there **pro rata to their losses**
(floor, leftover base units one each in leg order) and the rest is a loss to their LPs, through each market's insurance first and
then the claims queue from the risk total spec. `settleFlows` in `portfolio.mjs` is the reference; it conserves
`Σ flows + payout = collateral` in every test case.

## 6. Reserves in each market

The risk total spec bounds each live position by what it could be paid. A leg's bound is the same formula with two changes:

- the leg could draw on the **whole** shared collateral, so its bound uses `C` capped by `legTier × maxLev` for the size, and
- its payout cap is `legTier × maxPayoutMult`.

So a portfolio adds to each market's risk total at most what a single position of the leg tier adds, and the shortfall rule above
keeps one market's losses from reaching another market's LPs beyond the losing leg's own claim.

## 7. Field sizes on BLS12-381

From `fieldBits()`, with `N < 2^36`, Q64.64 prices `< 2^96`, the funding term `< 2^80` and ranges no wider than ±50%:

| Value | Bits |
| --- | --- |
| one corner's demand | 192 |
| `num = N × demand` | 228 |
| multiply-back comparison | 229 |
| `|q_i|` | 118 |
| sum of four `q_i` against `C × F` | 120 |

Everything fits the 255-bit scalar field of BLS12-381 with a sign bit to spare. Today's single-leg comparison is about 240 bits; the
quotient form is smaller because the sum runs over quotients, not over the raw products.

## 8. Size and cost estimates (to be measured in margin PR 2)

- Today's open circuit is 5,559 constraints on BLS12-381 (`docs/zk-bls12381.md`). A four-leg portfolio open is estimated at
  **8,000 to 12,000** (estimate of 14 Dec, not redone): one corner per leg instead
  of four, plus four multiply-back checks and range checks on the quotients, plus a nine-input Poseidon.
- Public inputs: about 38 (per leg: market, band ends, range ends, leg tier, funding snapshot; plus commitment, collateral, slot), or
  about 22 if range ends are packed two to a field element.
- Phone proving time and devnet verify cost are measured in margin PR 2, which picks the number of legs (2, 3 or 4).

## 9. Attack notes

- **Hidden quotient forgery**: each `q_i` is range-checked to 120 bits and pinned by the two multiply-back inequalities, so a smaller
  `q_i` than the ceiling fails `q_i × den_i ≥ num_i`.
- **Same market twice** (long and short of one market to fake a hedge with uncapped sizes): refused by the program from the public
  market list.
- **Leg tier gaming** (small leg tier, large size): `N ≤ legTier × maxLev` is in the circuit; the reserve uses the leg tier.
- **Cross-market drain**: losses are paid from the escrow, never from another market's vault; gains are capped per leg.
- **Privacy**: the market list and leg tiers are public, so a portfolio reveals which markets one trader uses together. Sides and
  sizes stay hidden until settle, as today. Wallets should say so before opening.
- **Field overflow**: section 7; the circuit range-checks `N`, prices and the funding term to the bounds used there.

## 10. Margin PR plan

| PR | What | State |
| --- | --- | --- |
| 0 | this spec and `zk/spec/portfolio.mjs` with tests | this PR |
| 1 | risk simulation: collateral needed and LP shortfall in grace, separate tiers vs additive vs scenario rule, SOL/BTC/ETH | next |
| 2 | prototype portfolio open for 2, 3 and 4 legs on BLS12-381: constraints, phone proving time, devnet verify cost | held: needs the phone bench and a commitment construction |
| 3+ | circuits, program, client | after the audit |
