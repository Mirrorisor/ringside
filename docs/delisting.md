# Delisting drained, broken and dead pools (paper markets)

Status: implemented in the PAPER client (`client/src/paper/external.ts`, `service.ts`, `engine.ts`, `store.ts`, `resolve.ts`, `setup.ts`).
Nothing here touches the on-chain programs or sends a transaction.

## Why

An external market is a real memecoin pool read over RPC. A pool can be rugged or abandoned: its SOL leaves, its vaults close, or nobody swaps in it any more.
Before this change such a market stayed listed with a frozen price whenever somebody held a position on it ("a pool somebody is exposed to is never dropped"), so
the position was stuck at a price that no longer existed (the Jellykit case: pool drained to ~0 SOL against the 300 SOL floor, price frozen). A market that
nothing can price must not be on the platform, and nobody should stay stuck in it.

## Rules (all in `DELIST_RULES`, `external.ts`; each can be set in the environment)

A pool is delisted when ONE of these holds, each as a SUSTAINED condition:

| Reason (`reason`) | Condition | Default | Env |
| --- | --- | --- | --- |
| `drained` | the pool's real SOL (vault balance net of fees) is under the liquidity floor on every read for this long, over at least 3 reads. Floor = `PAPER_EXTERNAL_MIN_LIQ_SOL` (300 SOL); a CONFIGURED pool (`PAPER_EXTERNAL_POOLS`) is exempt from the listing floor but is delisted under a tenth of it | 10 min | `PAPER_DELIST_LOW_LIQ_MIN` |
| `broken` | the pool cannot be priced for a pool-side reason on every read for this long (account gone, vault missing, SOL reserve empty, swaps disabled, no longer the verified pool, over at least 3 reads) | 15 min | `PAPER_DELIST_BROKEN_MIN` |
| `inactive` | the pool's two vault balances are EXACTLY unchanged (no swap at all) for this long | 12 h | `PAPER_DELIST_INACTIVE_HOURS` |

No flapping:

* A single healthy read (liquidity back over the floor, the pool readable again, a balance change) restarts the clock. A pool hovering around the floor
  (299 / 301 SOL), or one that dips for 9 minutes at a time, is never delisted. Tests: `no flapping`, `one bad read is not enough`.
* RPC errors and unreadable data say nothing about the pool: they neither advance nor reset the clock, so an RPC outage cannot delist anything.
  Instead a market whose price has not been read for 10 minutes (`LIST_STALE_MS`, `service.ts`) is simply hidden from the list until it is read again (positions stay open, nothing is settled).
* The three-reads minimum means one slow crank cannot delist on a single sample.

A delisted pool is BLOCKED for 24 h (`PAPER_DELIST_BLOCK_HOURS`): discovery, configured / pinned re-adds after a restart, "search any coin" and on-demand restores all
refuse it. The block list is rebuilt at start from the `paper_delisted` table. After the block it is only listed again if it passes the normal listing checks.

## Listing filters (never listed in the first place)

* Discovered or searched pool with real SOL under the floor (read on chain): refused, as before; now also a pool somebody holds is not dropped on a single read but goes through the clock above.
* A pool that was never priced in this process and that nobody holds is dropped on its first low read (it never became a market).
* "Search any coin" refuses a coin whose GeckoTerminal 24 h volume is under `PAPER_EXTERNAL_ONDEMAND_MIN_VOLUME_USD` (default $1,000; the coin "has almost no trading", 422 `inactive`).
  A missing volume figure is not held against a coin. Discovery already requires `PAPER_EXTERNAL_MIN_VOLUME_USD` ($100,000 24 h volume).
* A recently delisted pool: 422 `delisted` / `pool_unusable (delisted)`.
* Restored pinned pools (someone still holds a position after a restart) are no longer "configured": they get the full floor like any other pool.

## Admission: what a pool must prove before it is listed (and while it is)

Added after the Jellykit case: coins with huge volume but no real liquidity (rugged, drained, pump-and-dump) must never be admitted. Every number is an env setting.

| Check | Rule | Default | Env |
| --- | --- | --- | --- |
| Sustained real liquidity | a DISCOVERED pool is listed only once its real SOL (read on chain) was at or over the floor on EVERY read for this long, over at least 3 reads. One deep read proves nothing; a dip under the floor restarts the clock. A searched, configured or held pool is listed at once but cannot trade until it has held the same time (`warming` with an ETA) | 5 min | `PAPER_LIST_SUSTAIN_MIN` |
| Rug in progress | real SOL down by this much from its peak seen within the window is treated as drained even when what is left is over the floor (then delisted by the 10-minute rule). A 70% fall is not a rug; 82% is. The peak is what this process has seen (it resets on restart) | 80 % within 6 h | `PAPER_EXTERNAL_MAX_DROP_PCT`, `PAPER_EXTERNAL_DROP_WINDOW_HOURS` |
| Minimum pool age | a pool younger than this is not admitted (discovery and search), by GeckoTerminal's `pool_created_at` | 3 h | `PAPER_EXTERNAL_MIN_POOL_AGE_HOURS` |
| Volume sanity | 24 h volume more than this many times the pool's liquidity (USD, GeckoTerminal) is wash trading or a pump with no depth | 100x | `PAPER_EXTERNAL_MAX_TURNOVER` |
| 24 h crash | GeckoTerminal's 24 h price change at or under minus this percent: not admitted | 80 % | `PAPER_EXTERNAL_MAX_DROP_PCT` (same value as the rug check) |
| Minimum trading | searched coins need this much 24 h volume (see Listing filters) | $1,000 | `PAPER_EXTERNAL_ONDEMAND_MIN_VOLUME_USD` |

* Age, turnover and crash checks use GeckoTerminal's figures and apply ONLY when the figure is present (GeckoTerminal often reports 0 liquidity for busy PumpSwap pools, so a missing figure is never held against a pool);
  the on-chain floor, the sustained-liquidity rule and the rug check do not depend on it. Set any of them to `0` to switch it off.
* Holder counts: not used. Neither endpoint we call (pool lists, token pools) returns holder data and the app does not make a third request per coin; turnover and pool age stand in for it.
* Refusals from search are 422 with the code `too_new`, `suspicious_volume`, `crashed`, `inactive`, `low_liquidity` or `delisted`.
* Code: `poolpick.ts` (`listingProblem`, `LISTING_RULES`: shared by discovery and search, and by `pickPools`, which the memecoin backtest fetcher also calls without rules so the backtest is unchanged),
  `external.ts` (`ADMIT_RULES`, `sustained`, the `liquidity_collapse` check in `sampleOne`), `resolve.ts`.

## What happens to the market, positions and orders

1. The source removes the pool, queues a `DelistNotice` (mint, pool, symbol, decimals, reason, last healthy price) and the price cache forgets the quote at once.
   The market disappears from `GET /paper/markets` (signed in and anonymous) and from the UI market list.
2. The crank (`PaperService.delistMarket`, one SQLite transaction) then:
   * settles EVERY open position on the market with `engine.delistSettle` at the settlement price below, **no fee**, no band, no worst-of-spot. Equity is floored at zero (a loser
     never owes more than its collateral; any excess loss is booked as bad debt like in any close). Funding is settled as of the market's last accrual (a drained pool's reserve would distort the rate).
     Payout is capped at what the vault holds. Each settlement is a trade-log row of kind `delist` (fill price = settlement price, fee 0, PnL vs basis) so it shows in history and the closed-trades list ("(delisted)" and the note);
   * cancels every resting limit order on it and refunds the reserved collateral (order status `cancelled`, reason `market_delisted`);
   * stores a `paper_delisted` record (reason, detail, settlement price and its source, how many positions and orders), kept for ever so history can still show the coin's symbol and decimals.
3. If the transaction fails the notice stays queued and the next crank retries it. A restart in between re-adds the pool as pinned (positions still exist) and the clock runs again.
4. New orders on a delisted market (market or limit, any side, even a close) are refused: `409 market_delisted`. `GET /paper/markets/:mint` answers `410 market_delisted` with the reason.
   `GET /paper/delisted` (signed in) lists the 50 latest delisted markets and what was settled for the caller in the last 30 days. The UI shows the reason in place of the ticket.

## Settlement price (the choice)

The price is the pool's own **5-minute TWAP at the last healthy read** (liquidity over the floor, pool readable), i.e. the last valid pool price BEFORE the drain.
Not the frozen price, not the drained pool's price, not the engine's band-limited mark (which lags a fast move by design and would be an artificial price for a rugged coin),
and not a live upstream quote: no external service is called at settlement, so it is deterministic, testable and cannot be gamed through a third-party feed.
If the source never had a healthy read in this process (a restart straight into a drained pool), the fallback is the spot of the last read, then the market's last band
anchor (the last mark the engine persisted), then flat at the position's entry. `priceSource` in the record says which one was used (`twap`, `spot`, `anchor`).

Trade-off, stated plainly: after a rug the real token is worth ~0, so a long settled at the pre-drain price is paid more than a real holder would get, and a short is paid less. The paper LP vault
takes that difference. This is the safest honest choice for a paper product (traders did nothing wrong and cannot exit a market with no price); if abuse of it ever shows
(opening longs on a pool that is about to be drained), tighten the opening checks, not the settlement.

## Not covered

* The on-chain `ringside_perps` program is unchanged: this is paper-only.
* Hyperliquid markets are not affected (they already have their own delisting: reduce-only).
* Leaderboards count a `delist` settlement as a closing trade; the growth challenge, referral and admin statistics do not (a forced settlement is not a trade the user chose).
