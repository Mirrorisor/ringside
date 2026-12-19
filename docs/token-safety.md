# Token safety: keeping honeypots and scam tokens off the paper platform

Status: implemented in the PAPER client (`client/src/paper/tokensafety.ts`, `poolpick.ts`, `external.ts`, `resolve.ts`, `setup.ts`). Researched 3 Dec 2026; sources at the end.
Nothing here touches the on-chain programs. Thresholds and the delisting side are in [docs/delisting.md](delisting.md).

## What the research says (how Solana token scams work, how they are detected)

| Scam | How it works | How it is detected |
| --- | --- | --- |
| **Freeze-authority honeypot** | The mint keeps a freeze authority: the creator freezes any holder's token account, so nobody can sell. | The mint account's freeze authority is not null. |
| **Mint-authority inflation** | The mint authority can print unlimited supply and dump it. | The mint authority is not null. |
| **Token-2022 traps** | Extensions change every transfer: *permanent delegate* (anyone-set address can move or burn any holder's tokens), *transfer hook* (a program runs on every transfer and can block sells), *non-transferable*, *default-frozen accounts*, *pausable* transfers, a *transfer fee* (a sell tax, possibly scheduled to rise later). | Decode the TLV extensions after byte 165 of the mint account. |
| **Sell-tax / fee tokens** | A Token-2022 transfer fee, or a hook, takes most of a sale. | The fee in force and the scheduled one (bps) on the mint. |
| **Pump-and-dump with fake volume (the Jellykit family)** | A few operators trade among their own wallets (or a bot swarm buys, nobody can or does sell) to print tens of millions of "volume" and top the trending lists. Liquidity is ~0, price is whatever the last print was. | Trading statistics: unique wallets vs trades, **buyers vs sellers**, buy/sell imbalance, volume far above liquidity. |
| **Wash trading** | Round-tripping between few wallets: many trades, few wallets, near-equal buy and sell volume, regular timing. | Trades per unique wallet, unique wallets overall, volume / liquidity (Birdeye: over about 50x is a flag), buy volume close to sell volume. Each signal is weak; they stack. |
| **Dev, bundler and sniper supply** | The creator buys with many fresh wallets in the launch block (a Jito bundle), snipers buy seconds later; they all sell into the first real buyers. The supply looks spread out when it is not. | Top-holder concentration with pools/curves/burn addresses excluded, creator balance, same-funder wallet clusters (needs an indexer: not feasible from our data). |
| **LP rug pull** | The creator withdraws the pool's liquidity. On pump.fun this is **not possible for the canonical pool**: the curve's liquidity migrates to PumpSwap atomically and the LP tokens are **burned**. Anyone can still create another pool for the same token, and Raydium/Meteora pools can have unlocked LP. | LP burned/locked status; on PumpSwap the real exit is *selling* (dev dump, bundles), so who holds the supply matters more than authorities. |
| **Copycat / impersonator** | A second token reuses a famous name, ticker and image. Nothing is wrong with its code: you bought the wrong mint. | Compare the mint against a list of known mints. Names and tickers prove nothing. |
| **Rug in progress** | Liquidity or price falls off a cliff within hours. | Liquidity history (already in `docs/delisting.md`: >80% in 6 h) and the 24 h price change. |

A clean mechanical check is a floor, not a guarantee: a creator with live authorities can change settings later, and a token can pass every check and still be dumped by a large holder.

## Which signals we already have, and which need an extra source

| Signal | Source | Cost | Status |
| --- | --- | --- | --- |
| Freeze authority, mint authority | **The base mint account we already read** for decimals (`getMultipleAccounts` in `checkStatic`) | none | **implemented** (admission + periodic re-check) |
| Token-2022 extensions: permanent delegate, transfer hook, non-transferable, default-frozen, pausable, transfer fee (current and scheduled) | same account (TLV after byte 165) | none | **implemented** |
| Unique traders, buyers, sellers, buys/sells counts (24 h) | **GeckoTerminal `transactions.h24`** (already fetched for discovery and search; DexScreener has buys/sells counts but no makers) | none | **implemented**: honeypot signature, one-sided flow, few traders, wash trading |
| Volume vs liquidity, pool age, 24 h price change | GeckoTerminal | none | implemented earlier (docs/delisting.md) |
| Top-holder and top-10 concentration | RPC `getTokenLargestAccounts` + owners via `getMultipleAccounts` | 3 calls per pool, once at listing | **implemented** (fail-open) |
| Impersonators of well-known tokens | a short list of mints in `poolpick.ts` (`KNOWN_TOKENS`) | none | **implemented, small list** |
| Token-2022 *pausable* and the other extensions' current state | mint account, re-read every 10 min | 1 batched call per 10 min | **implemented** (delists after two unsafe reads) |
| LP burned / locked | pool's LP mint supply and locker accounts (venue-specific) | extra decoding per venue | **not implemented** (see below) |
| Bundler / sniper / same-funder clusters, creator history | needs transaction history of the launch (an indexer such as RugCheck's insider graph, Bubblemaps, Helius) | extra source | **not feasible** from the data we call |
| Simulated sell (can a fresh wallet really sell?) | `simulateTransaction` of a swap built against the venue | large: per-venue swap building | **not implemented**; the signals above catch what it would (freeze, hooks, fees, no sellers) |
| Holder count | not in any endpoint we call | extra source | not available |

### RugCheck (api.rugcheck.xyz): evaluated, not used

* Keyless and free: `GET /v1/tokens/{mint}/report/summary` and `/report` answer without a key (tested 3 Dec 2026; the full report has mint/freeze authority, Token-2022 extensions, top holders with owners, LP lockers, creator balance, an insider graph and risks with scores).
* Limits: the free tier serves **cached** reports, about 1 request per second per IP (a response header showed a limit of 15), fresh reports and bulk lookups are paid. It is a third party with no SLA, so an outage or a changed schema must not decide who is listed.
* Decision: **not wired in.** Everything that catches a rug of the Jellykit kind (and the authority and extension scams) comes from data we already fetch; RugCheck's extra value (insider graphs, locker detail) is real but would add a hard dependency. If it is added later it should be **fail-open** (an outage never delists or refuses anything), **cached** per mint for hours, used only on admission (never in the crank), and only an explicit "rugged" flag or a danger-level authority/insider risk should refuse a coin.
* Note on Jellykit itself: RugCheck shows no authority problem for it (mint and freeze authority revoked, 100% LP "locked" because the pump.fun LP is burned); its only risk is "low liquidity". The honeypot signature (2017 wallets bought, 11 sold) is visible in GeckoTerminal's trade statistics, which is what the new check uses.

## What is implemented

All thresholds are `PAPER_*` environment settings (see `setup.ts`); `0` switches a check off. **Fail-closed** = when the data cannot be read or decoded the token is refused; **fail-open** = the check is skipped.

| Check | Refusal code | Default | Env | When data is missing |
| --- | --- | --- | --- | --- |
| Freeze authority set | `unsafe_token` | refuse | `PAPER_EXTERNAL_BLOCK_FREEZE=1` | fail-closed (an undecodable mint is refused) |
| Mint authority set | `unsafe_token` | refuse | `PAPER_EXTERNAL_BLOCK_MINT_AUTH=1` | fail-closed |
| Token-2022 permanent delegate, transfer hook with a program, non-transferable, default-frozen, pausable | `unsafe_token` | refuse | `PAPER_EXTERNAL_BLOCK_TOKEN2022_RISK=1` | fail-closed |
| Token-2022 transfer fee (larger of current and scheduled) above N bps | `unsafe_token` | 100 bps (1%) | `PAPER_EXTERNAL_MAX_TRANSFER_FEE_BPS` | fail-closed |
| One real wallet holds over N% of supply | `concentrated_holders` | 30% | `PAPER_EXTERNAL_MAX_TOP_HOLDER_PCT` | **fail-open** (RPC error, no data, no `getTokenLargestAccounts`) |
| The ten largest real wallets hold over N% | `concentrated_holders` | 80% | `PAPER_EXTERNAL_MAX_TOP10_PCT` | fail-open |
| Fewer than N% as many selling wallets as buying wallets (24 h) | `honeypot_signature` | 5% (needs 20+ buyers) | `PAPER_EXTERNAL_MIN_SELLER_PCT` | skipped when GeckoTerminal gives no counts |
| Buys more than N times sells (no sells = infinite) | `one_sided_flow` | 10x | `PAPER_EXTERNAL_MAX_BUY_SELL_RATIO` | skipped |
| Fewer than N unique wallets made the trades | `few_traders` | 25 | `PAPER_EXTERNAL_MIN_TRADERS` | skipped |
| More than N trades per unique wallet | `wash_trading` | 50 | `PAPER_EXTERNAL_MAX_TRADES_PER_TRADER` | skipped |
| (the four trading checks above only judge pools with at least N trades in 24 h) | | 100 | `PAPER_EXTERNAL_ACTIVITY_MIN_TRADES` | |
| Name or ticker of a well-known token under another mint | `impersonator` | refuse | `PAPER_EXTERNAL_BLOCK_IMPERSONATORS=1` | n/a |
| Periodic mint re-check of every listed pool | delist reason `unsafe` | every 10 min, 2 unsafe reads in a row | `PAPER_EXTERNAL_SAFETY_RECHECK_MIN` (0 = never) | RPC error: no change |

Where each applies: discovery (`pickPools`), "search any coin" (`resolve.ts`, the refusal text names the reason: "This coin is not admitted (freeze authority is set: ...)"), tracked pools (`checkStatic` on the pool's first read; configured pools too, their status shows `unsafe_token`), and the periodic re-check. A pool whose token turns unsafe while listed is **delisted and its open positions voided** (zero PnL, margin and fees returned, docs/delisting.md); its log row says "Voided: token unsafe". The re-check needs two unsafe reads in a row (about 10 to 20 minutes) so one odd read never delists; a pool that is also under the liquidity floor is handled by the liquidity rules first.

Live check, 3 Dec 2026: of the top PumpSwap pools by 24 h volume on GeckoTerminal, **most were this Jellykit family** (about 2,000 buyers, 10 to 40 sellers, tens of millions of dollars of volume, liquidity about 0). The honeypot signature check refuses them; in the sample of 48 top pools no ordinary pool tripped the activity checks.

## The opening batch on Ringside launches

Ringside's own launches can open with a deposit window instead of a race (how it works: README, "How a launch opens"). This section says what that changes for the risks in the table at the top.

What the window protects against:

* **Block-zero snipers and launch bundles buying cheaper than everyone else.** Nobody can buy on the curve during the window, and every deposit, the creator's included, gets the same price. Being first in the window, or landing several wallets in the creation slot, buys nothing extra. So the indexer leaves the batch out of its snipe and bundle flags.
* **The first buyers selling into the next ones at once.** Nobody holds tokens until the cross, and everyone in the batch gets them at the same moment and price.
* **The batch selling the curve out by itself.** Its fill is capped at 40% of the curve supply (the program accepts 10% to 40%; the app always asks for 40%), and the SOL the cap leaves unspent goes back to the depositors.
* **Paying more than you meant to.** A deposit can set a limit price (1.015x to 1.48x the launch price). If a big batch would push the average past it, the deposit fills only in part or not at all, and the rest comes back as SOL.
  Rounding (F-L1): the cross buys through `quote_buy`, which rounds the curve's new token reserve up, so the batch gets up to just under one token base unit fewer tokens than the exact curve amount. The limit is set from the exact amount, so the batch's average curve price can end up slightly above a limit step's limit, by less than one token base unit's worth of lamports.
* **The creator's dev buy.** It is a deposit at the batch price, held to the same 5% bound as a direct dev buy, and locked for 7 days from its claim. The creator's wallet can't add anything else to its batch deposit. It can still buy on the curve after the cross, with no bound and no lock, like anyone else.

What it does not protect against:

* **One person with many wallets.** Deposits are not tied to people, so the creator can still deposit from other wallets, with no bound and no lock. Someone who deposits a large share of the batch, from one wallet or many, gets that share of the tokens. Top-holder concentration still counts the claimed tokens, and the same-funder (insider) check still counts a deposit as a buy.
* **Selling after the claim.** Depositors can sell as soon as they have claimed, and a dev's tokens are only locked for 7 days.
* **Racing the cross.** The first market buys after the cross are an ordinary race. For a windowed launch the indexer starts its snipe clock at the first open-market trade.
* **A thin batch.** If few people deposit, the batch price is close to the launch price and the opening is no fairer than without a window.
* **Launches without a window.** The program still allows them, and they open as before.

Queued perp orders (devnet only, waiting on a risk review; README, step 6) add their own risks:

* **The vault takes the first side of a token with no price history.** Every queued order fills at the cross price, and that price is only as good as the batch behind it. Each side is capped at 20% of the market's OI cap and fills only while the mark is within 5% of the cross price, but a thin batch gives a weak price with real positions on it.
* **One person with many wallets can crowd a side.** Pro-rata filling cuts everyone on a side by the same share, so large queued orders dilute small ones. Queued size has to be backed by collateral at the tier's leverage, and the owner can't cancel before the queue is settled, but the collateral that isn't used is refunded, so crowding costs a wallet only the time its money is escrowed.
* **Other traders wait.** New increases on the market are refused until the queue is done, for up to 50 slots after the cross.

## Known gaps and trade-offs

* **Mint authority** is refused by default. Real memecoins launched through pump.fun revoke it; some legitimate tokens keep one (stake-pool LSTs, bridged assets: LSTs are excluded from discovery anyway). Set `PAPER_EXTERNAL_BLOCK_MINT_AUTH=0` to allow them.
* **LP burn/lock** is not checked: pump.fun/PumpSwap canonical pools burn their LP by design, and for the other venues the venue-specific locker decoding was judged too heavy for what the liquidity-history rules already catch (a pool whose liquidity is pulled falls under the floor or loses 80% from its peak and is delisted).
* **Holder concentration** treats an owner as a wallet only if it is a system-owned account; a token held mostly by a PDA the pool does not own (a locker, a vesting contract) is not counted. A scan is made once, at listing; later concentration is not re-checked.
* **Impersonators**: only about 15 well-known tokens, matched on normalised ticker or name. A fuller defence needs an outside token list.
* The trading statistics are GeckoTerminal's, 24 h, and untrusted: they only ever *refuse* a pool, never admit one. A token with a real market can look odd for the first day; the minimum pool age (3 h) and the 100-trade floor reduce that.
* The activity checks run on discovery and search, not on already-listed pools (24 h statistics swing too much to delist on a single reading); the mint re-check and the liquidity rules cover listed pools.

## Sources

* Solana docs, Token Extensions: <https://solana.com/developers/docs/tokens/extensions>; extension ids and layouts: <https://github.com/solana-program/token-2022/blob/main/interface/src/extension/mod.rs>
* Jumpbit, how to check if a Solana token is a rug (checklist, simulated sell): <https://jumpbit.io/en/resources/guides/how-to-check-if-a-solana-token-is-a-rug-simulated-sell-test>
* Jumpbit, Token-2022 scam traps: <https://jumpbit.io/en/resources/guides/token-2022-scam-traps-explained>
* SolKnife token scan reference (fail-closed, holder concentration caveats): <https://solknife.xyz/docs/check>
* pump.fun docs: bonding curve and PumpSwap migration (LP burned): <https://pump.fun/docs/bonding-curve>, <https://github.com/pump-fun/pump-public-docs/blob/main/docs/PUMP_PROGRAM_README.md>
* RugSignal and Rugsight, pump.fun checks (dev dumps, bundles, snipers, copycats, concentration with pools excluded): <https://rugsignal.com/guides/pump-fun-token-analysis>, <https://rugsight.rugsight.workers.dev/blog/how-to-check-if-a-pump-fun-token-is-a-rug>
* TrenchBay, bundler vs sniper: <https://trenchbay.com/blog/pump-fun-bundler-vs-sniper/>
* Wash trading: Birdeye detector <https://data.birdeye.so/docs/use-cases/risk-and-integrity/wash-trading-detector>, Bitquery signals <https://docs.bitquery.io/docs/usecases/wash-trading-signals/>, DIVINE makers/transactions ratio <https://divine.sh/docs/screener/technology/aegis/makers-transactions-ratio-checker>
* Copycat tokens: <https://traceme.dev/attacks/copycat-token>
* RugCheck API: <https://api.rugcheck.xyz/swagger/index.html>, free tier and limits <https://fluxrpc.com/docs/rugcheck/getting-started>, <https://rugcheck.xyz/api>
