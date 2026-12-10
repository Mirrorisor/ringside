# ZK private perps — Part 3: richer devnet pilot (10 Dec 2026)

Status: draft for founder approval. Builds on the live devnet pilot (program `5W81v1Lj…PbUM`, market 1 = SOL, keeper + page on the droplet).

## Why
The founder wants a richer **devnet** pilot — more markets, including memecoins, and testers who can start without the founder minting USDC for each of them. Mainnet preparation (Pyth, public LPs, the real ceremony) is explicitly later.

## Goals
- 5 memecoin markets + BTC and ETH alongside SOL, each its own private market on the existing program.
- Memecoin prices on devnet that track real mainnet prices with the same guards the paper app uses.
- A tester can get test USDC (and a little devnet SOL for fees) from the page, rate-limited.
- Memecoin risk settings grounded in the existing 28-coin backtest data.
- No change to the paper app's behaviour, and no new key on the social server that can move prices or markets.

## Non-goals
- Pyth or any on-chain price source; public LPs; the multi-contributor ceremony; mainnet anything.
- Auto-listing coins (founder chose a fixed list).
- Program changes (the program already supports many markets and the Authority source).

## Anti-goals
- A compromise of the social server being able to set prices, change market params or drain market LP capital.
- Testers being able to drain the faucet (Sybil) faster than the founder can notice.

## Approaches considered
- **Memecoin prices:** (a) mark-bot reads the paper app's live market prices on the droplet (chosen: already TWAP-banded, staleness-checked, no new external dependency); (b) GeckoTerminal/DEX APIs directly (new rate limits and a second price pipeline); (c) on-chain pool reads (impossible on devnet: pools are mainnet-only).
- **Market list:** fixed list chosen by the founder (chosen) vs auto-mirror (markets cannot be deleted with open positions; churn needs LP and keeper attention).
- **Faucet funds:** (a) separate faucet wallet holding only test USDC and some devnet SOL, used by the social server (chosen); (b) give the server the mint/market authority key (rejected: anti-goal).

## Design
### Markets
- Market ids: 1 = SOL (exists), 2 = BTC, 3 = ETH, 4–8 = five memecoins.
- **Coin selection:** a droplet script reads the paper app's markets, ranks tradable memecoins by 24h volume and on-chain liquidity, prints the top 5 with mint, liquidity, volume and pool age; the founder confirms before any market is created.
- **Params:** majors reuse the SOL pilot params. Memecoins use a memecoin tier: max_lev 3, maint 1500 bps, range widths 2500/4000/6000, band 200 bps, grace 150 slots, tiers 100/1,000 USDC only (no 10,000 tier), max_notional 3,000 USDC, max_payout_mult 10. A calibration CLI (below) may tighten or loosen these per coin before init; the founder sees the numbers.
- LP seed per market: majors 1,000,000 test USDC; memecoins 300,000 each (supports 30,000 USDC aggregate collateral at max payout).
- Units: mark_q64 = round(USD price × 2^64) for every market (unit-agnostic program; memecoin prices of ~1e-5 USD still have ~2^47 resolution).

### Prices (mark-bot)
- One keeper process for all markets: `keeper-cli --markets 1,2,3,…` with a per-market source map in `zk.env`: `ZK_MARKET_SOURCES=1:hl:SOL,2:hl:BTC,3:hl:ETH,4:paper:<mint>,…`.
- `hl:<coin>` = Hyperliquid mid (existing). `paper:<mint>` = the paper app's live mark for that mint, read from the paper service on the droplet's internal network (`http://social:8791/paper/markets`), used only if the paper market is tradable and its quote age < 60 s; otherwise the bot skips (the market goes stale after `max_mark_age`, fills pause, nothing breaks).
- Same rate limit and heartbeat as today (20 s, 40 s heartbeat).

### Page
- Market picker: the page fetches `GET /social/zk/markets` (server lists `ZK_MARKETS` with id, coin, address, tier/params summary and whether a price is fresh). No rebuild to add a coin.
- Per-market copy for memecoins: lower leverage, wider ranges, shorter grace, plainly stated.

### Faucet
- `POST /social/zk/faucet` (SIWS session): sends 1,000 test USDC and 0.05 devnet SOL to the session wallet from a **faucet wallet** (new keypair, mounted read-only into social as `/run/zk/faucet.json`, devnet only; holds only test USDC and SOL; is NOT the mint, market or upgrade authority).
- Limits: 1 claim per wallet per 24 h; global cap 50 claims per day; the page shows remaining today. Faucet balance low → the endpoint answers "faucet empty" and logs one line.
- The founder refills the faucet wallet with `spl-token transfer` / SOL from the faucet site.

### Calibration CLI
- `node dist/paper/cli/zk-calibrate-cli.js --data /data/backtest --coins <mints>` on the droplet: for each coin, from the recorded price paths, computes the worst move over (TWAP lag + grace) windows and reports, per candidate (maint, widths, grace), the share of windows where a position proven healthy over its range would end below zero equity before forfeit. Target ≤ 0.5%. Output: a table and a suggested params line per coin. Advisory only; init uses what the founder accepts.

### Init
- `zk-devnet-init.mjs` gains `--market-id`, `--tier memecoin|major` and `--params-file` (calibrated values), mints LP from the authority (mint authority) as today.

## Testing
- Unit: source-map parsing; paper source refuses stale/untradable quotes; mark conversion for tiny prices; faucet limits (per wallet, global, empty wallet), faucet never uses a non-faucet key; `/zk/markets` lists only `ZK_MARKETS`.
- Local-validator e2e: two markets (SOL via stub HL, a memecoin via stub paper API) opened, filled and settled by one keeper; faucet claim funds a fresh wallet that then opens on the memecoin market.
- Calibration CLI on a small fixture of recorded paths.

## Leaks / limits (added to the page and runbook)
- Memecoin prices on devnet come from the paper app's view of mainnet pools, posted by Ringside's bot: the admin controls them.
- The faucet makes Sybil wallets cheap; caps bound the damage on devnet only.

## Left to the builder
Exact UI of the market picker; how the keeper batches multi-market RPC reads; calibration window details within the stated method.

## Decisions after the builder review (Claude's calls)
1. **Memecoin USD price** = paper `markQ64` (Q64 lamports per base unit) × 10^(decimals−9) × Hyperliquid SOL/USD mid (already fetched by the bot); one conversion function, unit-tested. `spotQ64` is never used.
2. **Freshness, not `tradable`:** the bot posts the paper `markQ64` whenever its `quoteAgeMs` < 30 s, even if `tradable` is false for warming/clamping (the paper mark is already band-clamped), so memecoin markets don't freeze in pumps and dumps. Stale > 30 s → skip. **Dead market policy (runbook):** after 24 h without a fresh price, the founder posts a final mark with `set_mark` so positions can close/forfeit, then retires the market (no new opens via a tiny `open_window_slots`).
3. **Leverage vs range width:** health at the range edge requires `1 − L·w ≥ L·(1±w)·maint`, so wide ranges cap leverage. Memecoin tier: max_lev 3, maint 1000 bps, widths 1500/2500/4000, band 200 bps, grace 150 slots. The page computes and shows the maximum leverage per (width, side) and never offers more. Calibration tunes maint, widths and max_lev together.
4. **Memecoin tiers** 50/100/1,000 USDC; open fee 0.5 USDC, close fee 0.25, keeper reward 0.5; max_notional 3,000 USDC; every other param = the SOL pilot's.
5. **RPC load:** the keeper does one `getProgramAccounts` scan for all markets per pass (interval 10 s) and batches all `set_mark` calls into one transaction per pass (same authority). `ZK_RPC_URL` may point at a keyed devnet RPC.
6. **Faucet lives in the `zk-keeper` service, not social:** an internal HTTP endpoint on the keeper container (port 8792, compose profile `zk`), routed by Caddy at `/zk-faucet/*` (only answers when the profile runs). Claim = wallet signature over `Ringside devnet faucet v1\nwallet: <w>\nday: <YYYY-MM-DD UTC>` (no session needed). Limits: 1 per wallet per day, 2 per IP per day, 50 per day globally. Claims are recorded (pending → sent) before sending, so a crash can't double-pay. All markets share the existing test-USDC mint. Faucet keypair mounted only into `zk-keeper`; social is untouched.
7. **Calibration flow:** select coins → `memecoin-fetch-cli` their history into `/data/backtest/` → `zk-calibrate-cli` reads the existing JSON format (SOL-per-token minute candles; gaps skipped) → founder accepts params → init. A coin with no fetchable history gets the default memecoin tier.
8. `/zk/markets` (social) reads each listed market's params and mark freshness from chain (cached 10 s).
