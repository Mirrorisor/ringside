# Opening batch, phase 0: measurement (13 Dec 2026)

Status: code done, real data not yet run. This is PR 2 of the opening batch plan ("Phase 0 Measure"): what snipers and bundles take in the first minutes of a pump.fun launch today, and what the same buy flow would clear at in an opening batch with windows of 1, 2 and 5 minutes and caps of 25% and 40%. The numbers below are the curve math (exact) and a run on a **synthetic** test set. The real-data numbers come from running the fetch script on your own machine (see "Run it on real data"), because trade-level data could not be fetched from the machine this was built on.

Decided design being checked (11 Dec 2026): window on for every launch, creator picks 1, 2 or 5 minutes, default 2 minutes (300 slots); open deposits, no cancel; cap 40% of the curve supply (320M tokens) with pro rata above it; the dev buy joins the batch; the perp starts at the post-cross spot.

## Files

| File | What it does |
|---|---|
| `sim/opening_batch.py` | The analysis. Input: launches with their trades (format in its docstring). Output: JSON of distributions across launches. Runs its own self-check first. |
| `sim/fetch_pumpfun_trades.py` | Builds the input from GeckoTerminal's public API by watching new pump.fun pools live. Standard library only. Not run here. |
| `sim/opening_batch_synthetic.py` | Deterministic synthetic launches (seed 20261213): quiet, organic, hard-sniped, huge demand. A test set, not data. |
| `sim/opening-batch-synthetic.json` | The synthetic input it writes (committed so the results reproduce exactly). |
| `sim/results-opening-batch-synthetic.json` | The analysis of the synthetic input. |

## Method

**Snipes and bundles** use the indexer's definitions exactly (`client/src/indexer/flags.ts`): a buy at most 2 slots after the start slot (the launch slot if known, else the first trade) is a snipe, the creator excluded; a slot where 3 or more distinct wallets bought is a bundle, and every wallet in it is a bundle wallet (flags.ts does not exclude the creator there). Bundles are looked for in the first 5 minutes. Groups: snipers, bundlers, creator, early (snipers or bundlers, creator removed) and others.

**Measurement**, at 1, 2 and 5 minutes after the start, per group: share of buy SOL and of tokens bought; average price against the launch price; share of their tokens already sold; profit (sells + tokens held × curve spot − SOL paid), with held tokens valued both at spot and by selling them all at once into the curve after fees. The edge a batch removes is reported directly: `price_edge_vs_others` (how much cheaper per token the group bought than everyone else in the same horizon) and `pnl_pct_minus_others` (profit per SOL above everyone else's). Spot is rebuilt from the net tokens bought on the curve; `trades_on_curve_share` checks each trade's price against that rebuild.

**Batch replay**, for windows of 1, 2 and 5 minutes × caps of 25% and 40%: every buy inside the window becomes a deposit of the SOL it paid; sells inside the window are dropped (trading is closed until the cross) and their SOL is reported; buys under the 0.01 SOL minimum are dropped. The cross is done in integer lamports and token base units, mirroring `Curve::quote_buy`: constant product on 30 virtual SOL and 1.073B virtual tokens, 1% fee on SOL in; if the tokens out would exceed the cap it buys exactly the cap and spends only the gross that needs; each depositor gets `deposit × tokens_out / gross` tokens and `deposit − deposit × spent / gross` lamports back, both floored. Every batch is checked: spent + refund = deposit for each depositor, tokens paid out ≤ tokens bought ≤ cap, dust at most one unit per depositor, and below the cap the whole deposit is spent.

**Assumptions** (why the batch side is an estimate, not a forecast):
- Static demand: the batch gets exactly the SOL really spent in the window. In a real batch, snipers may stay away, others may deposit more (refunds above the cap make that cheap), and nobody sees a move to chase.
- The dev buy joins the batch as a plain deposit; the replay counts how often the creator's pro-rata share would exceed 5% of supply but does not model the refund of the excess.
- Profit in the batch is marked at the post-cross spot, where every depositor has the same paper gain (spot / average − 1). It is not an edge, and a launch whose window really ended far above the post-cross spot would see the refunded demand buy right after the cross.
- Trade SOL amounts are taken as what the buyer paid; if a source reports them before pump.fun's fee, deposits are about 1% low.

## Cap table (computed, mainnet curve)

`python3 sim/opening_batch.py --self-check` computes this from the integer cross and asserts it against the plan's table.

| Cap (share of 800M curve tokens) | Gross SOL to buy it | Net SOL into the curve | Average vs launch (net) | Average incl. 1% fee | Spot after the cross | Share of the 87.9 SOL sell-out raise | Devnet gross SOL |
|---|---|---|---|---|---|---|---|
| 10% (80M) | 2.44 | 2.42 | 1.081x | 1.092x | 1.168x | 2.75% | 0.041 |
| 25% (200M) | 6.94 | 6.87 | 1.229x | 1.242x | 1.511x | 7.82% | 0.116 |
| 40% (320M), decided | 12.88 | 12.75 | 1.425x | 1.439x | 2.031x | 14.50% | 0.215 |

This matches the plan's table (2.4 / 6.9 / 12.9 SOL; 1.08x / 1.23x / 1.43x; 1.17x / 1.51x / 2.03x; 2.7% / 7.8% / 14.5%) to its rounding. Three notes:
- The plan's averages are net of the fee and its raise share is net SOL over the net sell-out raise. What a depositor pays per token, fee included, is 1.44x the launch price at the 40% cap, so the page's worst case should read "at most 1.44x" rather than 1.43x (inferred).
- 10%: 2.749% of the raise, which the plan rounded to 2.7%.
- The net average equals the geometric mean of the launch and post-cross prices to six digits, as the plan says. A perp anchored at the average would start clamped once spot / average exceeds 1.15, which is a batch above about 17.5% of the curve tokens (4.5 SOL net).

## Synthetic run: SYNTHETIC, not evidence about real launches

Everything in this section comes from `sim/opening_batch_synthetic.py` (seed 20261213): 12 made-up launches, 3 of each kind, traded on the curve by a random flow the script defines. They show that the code does what it should on four shapes of launch. They say nothing about how often each shape happens on pump.fun, how large real snipes are, or how often the cap would bind.

Reproduce: `cd sim && python3 opening_batch_synthetic.py && python3 opening_batch.py opening-batch-synthetic.json results-opening-batch-synthetic.json`

The kinds: **quiet** (dev buy, about 10 small buys over 5 minutes, about 2 SOL in 2 minutes); **organic** (dev buy, about 90 buys through the 5 minutes, sometimes one early buyer in slot 2, about 7 SOL in 2 minutes); **sniped** (dev buy and a 5-wallet bundle in slot 0, 6 snipers in slots 1 and 2, most of them sold after 30 to 150 s, about 15 SOL in 2 minutes); **huge** (dev buy, 4-wallet bundle in slot 0, 10 snipers, heavy front-loaded demand, about 50 SOL in 2 minutes).

What snipers took in the first 2 minutes (SYNTHETIC; medians over the 3 launches of each kind):

| Kind | Buy SOL in 2 min | Snipers' share of buy SOL / tokens | Snipers' average vs launch | Other buyers' average above the snipers' | Snipers' profit per SOL above other buyers' | Snipers' tokens already sold |
|---|---|---|---|---|---|---|
| quiet | 1.7 | no snipers | | | | |
| organic | 7.0 | 2.5% / 2.9% (2 of 3 launches) | 1.09x | 20% | +24 points | 0% |
| sniped | 15.1 | 68% / 68% | 1.48x | 20% | +28 points | 72% |
| huge | 52.9 | 54% / 67% | 2.08x | 95% | +95 points | 45% |

The creator's dev buy, the one guaranteed snipe, paid 1.05x the launch price; other buyers in the first 2 minutes paid 38% more per token than it did (median over all 12 launches).

What the same flow would have cleared at (SYNTHETIC; batch average including the fee, and post-cross spot, against the launch price):

| Kind | Window | Cap | Cap binds | Refund share when it binds | Batch average | Post-cross spot | Real spot at window end |
|---|---|---|---|---|---|---|---|
| quiet | 2 min | 25% or 40% | 0 of 3 | | 1.07x | 1.12x | 1.12x |
| organic | 1 min | 25% or 40% | 0 of 3 | | 1.14x | 1.28x | 1.28x |
| organic | 2 min | 25% | 2 of 3 | 8% | 1.24x | 1.51x | 1.48x |
| organic | 2 min | 40% | 0 of 3 | | 1.24x | 1.51x | 1.48x |
| organic | 5 min | 40% | 3 of 3 | 24% | 1.44x | 2.03x | 2.13x |
| sniped | 1 min | 40% | 2 of 3 | 8% | 1.44x | 2.03x | 1.66x |
| sniped | 2 min | 25% | 3 of 3 | 54% | 1.24x | 1.51x | 1.43x |
| sniped | 2 min | 40% | 2 of 3 | 17% | 1.44x | 2.03x | 1.43x |
| huge | 1 min | 40% | 3 of 3 | 70% | 1.44x | 2.03x | 3.76x |
| huge | 2 min | 25% | 3 of 3 | 87% | 1.24x | 1.51x | 3.63x |
| huge | 2 min | 40% | 3 of 3 | 76% | 1.44x | 2.03x | 3.63x |
| huge | 5 min | 40% | 3 of 3 | 78% | 1.44x | 2.03x | 3.27x |

Across all 12 at the decided setting (2 minutes, 40%): the cap binds on 5 of 12 (42%). In the sniped launches the snipers' own average was 1.03x what the batch would have charged them (their slot-0 buying moved the price against themselves), while other buyers in those windows paid about 24% more than the batch average (1.78x vs 1.44x the launch price): the batch moves the timing edge from the snipers to the later buyers. In the huge launches the snipers' average was 2.08x the launch price, 1.45x the capped batch average, yet other buyers paid about twice what the snipers did; the batch charges everyone 1.44x and refunds three quarters of the deposits. A perp anchored at the batch average would have started clamped in 9 of 12 (75%), which supports anchoring at the post-cross spot as decided.

Two patterns from the synthetic set that real data should confirm or refute:
- Where demand is far above the cap (huge), the batch clears at the cap's 1.44x while the real market went to 3.3 to 3.8x, and about three quarters of the deposits are refunded. Those refunds would buy right after the cross, so the first open minutes would see a jump, and over-depositing is close to free. This is the case limit prices (phase 3) are for.
- In the sniped shape the snipers sold most of their tokens inside 2 minutes (72%) and their profit edge over other buyers was already there at 1 minute.

## Run it on real data

On a machine with internet (standard library Python 3, plus numpy for the analysis):

```
cd sim
# watch new pump.fun pools for up to 6 hours and keep the first 6 minutes of trades of 100 launches
python3 fetch_pumpfun_trades.py --launches 100 --out pumpfun-launches.json
# better: add a Solana RPC so the creator and creation slot are known and slots can be used
python3 fetch_pumpfun_trades.py --launches 100 --out pumpfun-launches.json --rpc https://api.mainnet-beta.solana.com
python3 opening_batch.py pumpfun-launches.json results-opening-batch.json
```

Before reading the results, check the data gates in the output: `skipped_incomplete` (launches whose trades could not be shown to join up), `modes` (slots or time), and `trades_on_curve_share` (median should be 0.9 or more; lower means the amounts or the curve shape differ from what the script assumes). Limits of the source, also in the fetch script's docstring: GeckoTerminal returns at most the newest 300 trades of a pool, so the script polls live and marks a launch incomplete if a gap is possible; it has whole-second timestamps, and its block_number is used as the slot only when checked against the RPC's creation slot (otherwise snipes and bundles are measured by time, and time-mode bundle counts are an upper bound); without `--rpc` the creator is unknown and the dev buy counts as a snipe; it only sees pools GeckoTerminal lists as new while it runs.

Then replace the synthetic tables above with the real ones (the same rows from `all`), and fill the next section's checks.

## What would change the decided defaults

The design stays; these would change the numbers (window default, cap), and any change would go back to the founder first. Thresholds are proposals to agree before reading the real data, so the data can't be read to fit (inferred).

- **Default window 2 minutes → 1 minute** if, on real launches, snipers make their edge in the first minute: median `sniper_edge_at_1m_over_5m` at least as high as `sniper_edge_at_2m_over_5m`, and snipers' `sold_share` at 1 minute above 0.5. Then the second minute protects few additional buyers from the snipers and costs every creator a minute.
- **Default window → 5 minutes**, or at least pushing creators towards it, if snipers mostly hold past 2 minutes (`sold_share` at 2 minutes below 0.25) and their edge keeps growing to 5 minutes (`sniper_edge_at_2m_over_5m` median below 0.5), and minutes 2 to 5 carry more buy SOL than minutes 0 to 2.
- **Limit prices (phase 3) sooner** if the 40% cap binds on more than 10% of launches at the 2-minute window (`batch.w2m_cap40.cap_binds_share`), or if, when it binds, the median refund share is above 50% and the real spot at the window's end is above 1.5× the post-cross spot. Both mean deposits stop being honest demand and the cross leaves a gap the first open buyers fill.
- **Cap 40% → 25%** if the 25% cap binds on fewer than 5% of launches at 2 minutes: the depositor's worst case then drops from 1.44x to 1.24x the launch price at little cost. **Cap above 40%** only together with limit prices, since the worst case without them rises fast (spot after the cross is already 2.03x at 40%).
- **Dev buy rule**: if `dev_over_5pct_share` is material, the 5% refund path in claim_open needs to be tested on large dev deposits first.
- **Perp anchor**: `avg_anchor_would_clamp_share` says how often anchoring at the batch average would have clamped; a high value confirms the decided post-cross-spot anchor.
- **Not enough data**: fewer than 50 complete launches, or median `trades_on_curve_share` below 0.9, means no default changes on this run.

## Real-data results

Not run yet. Fill in from `results-opening-batch.json` after the run above: source, date, number of launches (complete and skipped), mode, and the same two tables as the synthetic section, plus the checks of the previous section.
