# Ringside

A Solana token launchpad that gives every token a perpetual futures market from its first block. Tokens graduate to Raydium when their curve sells out, and Helius Solana Privacy Rings are wired in for shielded balances. Rings funding is currently linkable (the depositor can be tied to the trading account) and is disabled as a private path pending a ring-program redesign.

**Status: running end to end on devnet, not audited.** Don't deploy to mainnet with real funds until the launch checklist in the spec (Roadmap → Mainnet launch checklist) is complete.

## Security

This code is public and **unaudited**. Treat it as a reference for review, not something to deploy.

- **Report vulnerabilities privately.** Use GitHub's private vulnerability reporting on this repo (Security → Report a vulnerability). Please don't open public issues for security bugs. A paid bounty will run on Immunefi before mainnet deposits open.
- **Scope that matters most:** the graduation CPI into Raydium (lamport accounting, SBF stack frames), mark pricing (curve price, pool TWAP, the price band), Pyth parsing, LP share pricing and the withdrawal delay, per-market loss budgets and ADL, and the admin handover.
- **Mainnet keys:** upgrade authority, admin and treasury go to a Squads multisig; the manual SOL price authority goes to a key nobody holds. `initialize_global` and `initialize_vault` accept only the program's upgrade authority, so initialize first (deployer key) and then hand the upgrade authority to the multisig; `init-mainnet.ts` checks every field of anything already initialized. Fixes from the pre-audit review are listed in [docs/security-fixes.md](docs/security-fixes.md).
- **Transport, secrets, backups and post-quantum posture:** HTTPS is TLS 1.3 only with the post-quantum hybrid X25519MLKEM768 (checked in CI and daily against the live site), SSH is keys only with post-quantum key exchange, server secrets are 256-bit HMAC keys and backups are age-encrypted to a post-quantum recipient. User wallets stay Ed25519 until Solana's own migration, so this is "post-quantum encrypted, PQ-ready", not "quantum proof". See [docs/security.md](docs/security.md).
- **Paper-app privacy:** profiles are private by default, the leaderboard shows per-season pseudonyms instead of wallets (with a configurable delay), PnL cards never show a wallet and copy trading needs the leader's explicit opt-in; existing profiles were made private by a one-time migration. See [docs/privacy.md](docs/privacy.md). The on-chain programs are unchanged and public.
- **Privacy:** Rings funding is linkable today. With `@heliuslabs/spr` 0.9.0-alpha the shield-in deposit publishes the recipient's owner key and the withdrawal names it again, so anyone reading the chain can tie a trading account to its depositor, whichever key signs. `fundTradingAccount` therefore refuses, and `shieldIn`/`shieldOut` need `allowLinkable: true`. Do not present Rings funding as private until a ring-program design (owner hidden inside a ring) replaces it. Rings hide amounts, not who paid whom.
- **No licence.** All rights reserved; you may read the code, not reuse it.

## What works on devnet today

| Flow | Verified |
| --- | --- |
| Launch a token on the bonding curve, buy and sell | App click-through and smoke test |
| Perp market from launch: open and close through the relayer (trading account holds 0 SOL), keeper fills | App click-through, sponsored-order test |
| Linkable Rings plumbing test (not private): shield in, fund a fresh trading account, trade, shield out | `rings-devnet.ts` |
| Graduation: curve sells out → keeper migrates to a Raydium CPMM pool at the curve's final price, LP burned → perp market moves to Tier 1 and prices from the pool | `graduation-devnet.ts`, plus buy/sell on Raydium and a perp round trip on a graduated token in the app |
| SOL/USD from Pyth (sponsored feed, or the keeper's own verified update) | `graduation-devnet.ts` step 2 |

## How a launch opens

A token can open with an **opening batch** instead of a first-come race on the curve.

**Opening windows are devnet-only for now**, until an outside audit. A launch program built without the `devnet` feature refuses `create_token` with a window, and the app offers none on mainnet: there every launch opens at once.

1. **Window.** The creator picks a window when launching: 150, 300 or 750 slots (about 1, 2 or 5 minutes; the app's default is 2 minutes). The program also allows no window, which is the old instant opening. During the window nobody can buy or sell on the curve. Anyone can deposit SOL (`deposit_open`, at least 0.01 SOL on mainnet), and the creator's dev buy is a deposit too, at the same price as everyone.
2. **Cross.** Once the window has ended, anyone can cross the batch (`cross_open`; the keeper does it, and the first claim does it if nobody has). The whole batch is one buy on the curve at one price, with the normal fees. Its fill is capped at 25% of the curve supply (the program accepts a cap of 10% to 25%), so the batch alone can't sell the curve out. When the cap binds, the SOL it didn't spend goes back to the depositors pro rata. With the 25% cap the batch's average price, fees included, is at most about 1.24 times the launch price, and the price right after the cross at most about 1.51 times.
3. **Claims.** Each deposit claims its share of the tokens and of the unspent SOL (`claim_open`, permissionless, both floored). The tokens can only go to the depositor's own token account and the SOL and the deposit account's rent only to the depositor. The creator's share goes into the dev lock and stays locked for 7 days from the claim (`claim_open_dev`). That last claim fails if the creator's wallet is empty and the refund is under the rent minimum of an empty account (about 0.0009 SOL); sending the wallet a little SOL clears it.
4. **Limit prices.** A deposit can name the highest average price it will pay (`deposit_open_limit`), from 32 steps of 1.5% between 1.015 and 1.48 times the launch price (the app offers those a batch can reach, up to 1.225x); a plain deposit has no limit. The cross fills the highest limits first and stops where the batch's average curve price (before fees) would pass the limit of the next deposits in line: those fill in part, pro rata, and the ones below get all their SOL back. Every deposit that fills pays the same average price. A wallet's later deposits keep the limit of its first. The 25% cap still applies on top, and it cuts the lowest limits that fill first.
5. **Market.** The curve opens for ordinary buys at the cross. **Selling opens 300 slots (about 2 minutes) later**; claims stay open meanwhile. A sell during the pause is refused, and a sell never crosses a batch. The pause gives claims time to be paid (they are paid one at a time) and, with the 25% cap, reduces the edge of whoever sells first, without removing it: the price after the cross is above the batch average, and the first to sell after the pause gets the better price. A curve that sells out during the pause migrates once it is over. A coin that sells out before selling opens gets no perps market: none can be made before the pause is over, or for a curve that is sold out. The perps program refuses a new market or an increase order on a token until selling has opened. A market created within 750 slots of the cross starts its price band at the price right after the cross. Heavy buying during the pause can leave the average price outside the 15% band, so new perps positions wait for the band to catch up. If much of the batch is sold at once, the average price can sit outside the 15% band for a while, and new perps positions are refused until the band has caught up (it moves at most 15% per 750 slots).

**Pause.** While the launch program is paused nothing crosses a batch: `cross_open`, buys, sells and both claim instructions refuse, and no new deposit is taken. Deposits already made wait in the curve until it is unpaused. Claims of a batch that had already crossed keep working.

What this protects against, and what it doesn't, is in [docs/token-safety.md](docs/token-safety.md#the-opening-batch-on-ringside-launches).

## Layout

| Path | What it is |
| --- | --- |
| `programs/ringside_launch` | Token creation, opening batch (deposit window, one cross price, pro-rata claims), 800M-token constant-product bonding curve, TWAP accumulator, 7-day dev-buy lock, permissionless `migrate` into Raydium CPMM |
| `programs/ringside_perps` | USDC vault, per-token markets, two-step orders, funding, liquidation, risk budget, ADL, `graduate_market` (pool TWAP pricing), `refresh_sol_price` (Pyth) |
| `programs/ringside_vaults` | Mandate vaults (devnet only, not deployed): pooled mock USDC behind one manager, public mandate, manager stake rule; SDK and `verify-vault` in `client/src/vaults` ([docs/vaults.md](docs/vaults.md)) |
| `client/src/keeper.ts` | Fills orders, liquidates, cranks funding and the band, runs ADL, refreshes Pyth, migrates sold-out curves and graduates their markets, forfeits non-graduated creator fees after 30 days |
| `client/src/relayer.ts` | Fee relayer: co-signs for trading accounts after policy checks and a simulated spend cap |
| `client/src/rings.ts` | Rings rails: shield in, fund a trading account, shield out, shielded payouts. Linkable today; funding is disabled as a private path (see Privacy) |
| `client/src/graduation.ts`, `client/src/pyth.ts` | Raydium addresses and migrate/graduate instructions; Pyth poster |
| `client/app` | Devnet web app (Vite): launch, spot (curve or Raydium), perps via the relayer, positions, faucet |
| `tests/tests/flow.rs` | End-to-end test: launch, buy, LP deposit, market, caps, open, close, skew cap, crash and liquidation |
| `tests-graduation/` | Graduation tests (including the pool pre-creation and pre-funding cases) against Raydium's real CPMM program (vendored at b0b2a08) and byte copies of the live devnet config and fee accounts |
| `sim/` | `risk_sim.py` (synthetic model, manipulation study) and `replay.py` (replay of the program's rules on real pump.fun price paths) |

## Build and test

```sh
cargo test -p ringside_perps -p ringside_launch     # unit tests, incl. Pyth parsing on live account bytes and pool TWAP
(cd tests && cargo test)                           # end-to-end perps flow (launch built as for mainnet)
(cd tests && cargo test --test flow --features opening-tests)   # the same, with opening windows
cargo test -p ringside_vaults                      # vault unit tests
(cd tests && cargo test --test vaults --features vault-tests)   # vault program tests (vaults are devnet only)
(cd tests-graduation && cargo test)                # migrate into real Raydium CPMM, graduate_market, pool dump vs band
(cd client && npm i && npm test)                   # relayer policy, server and address tests (16)
python3 sim/replay.py sim/data/launch-data.json    # risk replay on real launch data, ~10 s
( . scripts/sbf-common.sh && require_sbf_toolchain && sbf_build -- --features devnet && require_sbpfv3 target/deploy/*.so )   # SBPFv3 build with the ELF check; check for stack-frame warnings. Plain `anchor build` emits SBPFv0, which devnet refuses
```

The `devnet` feature gives curves 0.5 virtual SOL (so a curve sells out for ~1.5 SOL), uses Raydium's devnet program and config, and allows larger caps for testing. Build without it for mainnet.

## Memecoin backtest

Replays real memecoin minute candles through the paper perps engine (`client/src/paper/engine.ts`) to see what the caps allow: position sizes over a coin's life, how often the +-15% band clamps or a market goes reduce-only or warming, liquidations and ADL, and LP vault P&L and worst drawdown against simple trader strategies (momentum, dip-buyer, shorter-of-pumps, random). Run from `~/ringside/client` (WSL):

```sh
npx tsx scripts/memecoin-fetch.ts --pools 30 --hours 72 --out memecoins.json                      # needs internet; GeckoTerminal free API, one request per 2.1 s
npx tsx scripts/memecoin-backtest.ts --in memecoins.json --cap-mult 1 --report backtest-report.md  # offline; also try --cap-mult 20 (production paper's scale)
npx tsx scripts/memecoin-backtest.ts --synthetic 20                                                # smoke run on generated pump-and-dump data
```

The scripts are thin wrappers over `client/src/paper/cli/memecoin-fetch-cli.ts` and `memecoin-backtest-cli.ts`, which the normal `tsc` build compiles to `dist/paper/cli/*.js`, so they also run inside the production container with plain `node` (the droplet commands are in `deploy/README.md`, section 7; output goes to `/data/backtest/`). The fetcher picks pools like production discovery does (`poolpick.ts`, shared): each dex's list sorted by `h24_volume_usd_desc`, SOL-quoted pools above the liquidity and volume floors, one pool per symbol so copycat tokens are dropped. The backtest reads its tiers from the paper engine, so `--tier 3` is the paper majors tier. `--help` lists the flags.

The fetcher is tested against hand-written fixtures of GeckoTerminal's documented v2 response shape; if it fails, the error names the missing field. Only SOL-quoted pools are kept. The caps are sized at the SOL price the data was fetched at unless you pass `--sol-usd`. The backtest uses one fresh vault per coin; its header in `client/src/paper/backtest.ts` lists the modelling and its limits. Output is a per-coin table, a totals section and the markdown report.

## Devnet

- `bash scripts/devnet.sh` — first-time setup: toolchain, wallet, build, deploy, smoke test.
- `bash scripts/upgrade.sh` — rebuilds with the devnet feature, **refuses to deploy if any function overflows the 4 KB SBF stack frame**, upgrades only programs that changed, restarts the keeper and relayer, and runs the graduation and Pyth test. It upgrades the launch program, resizes every curve, and only then upgrades perps. Do not deploy a zk build from this tree before the curves are resized (`zk-upgrade.sh` and `devnet.sh` check).
- `bash scripts/services.sh` / `scripts/app.sh` — keeper and relayer, then the web app on :5173. `services.sh start|stop|status indexer|social|sponsor` manages the backend services (see Services).
- On Windows, run these in WSL (Ubuntu) from a copy in the Linux home; the `.bat` launchers in Documents do that.

## Mainnet

`bash scripts/mainnet.sh` builds without the devnet feature, stops on stack warnings, and prints the deploy and configuration steps. `client/scripts/init-mainnet.ts` sets the launch fees, creates the vault, sets the OI cap to 1.5% (the program's default is 1%, so the script's 1.5% is what runs on mainnet) and the 25% skew limit, and hands the manual SOL price authority to a key nobody holds. It also seeds the vault in the same run: right after the vault and treasury exist, and before the admin handover, the deployer wallet pays `SEED_DEPOSIT_USDC` (default 1000) with `deposit_to_treasury`, so the LP shares belong to the multisig and the vault is never empty for outsiders (see F9 in the security fixes). Fund the deployer's USDC account first; the script refuses to start without it, and skips the deposit if the vault already has shares. Do not announce the vault or open deposits before that step has printed. It must be run by the programs' upgrade authority (the deployer key, before the handover to the multisig), refuses to run against a devnet RPC, and aborts if Global or the vault already exist with any different field. Run it only after the audits.

### Launch-day checklist

**Program IDs (decided).** Mainnet has its own program IDs, separate from devnet's: fresh keypairs were
generated offline on 2026-11-30. `ringside_launch` is `93SNU1SHESDHoMkHqyd24wy7NMnRSxJvvpvHWj3UEf7w` and
`ringside_perps` is `FdgkU8W4pGfMHSxbL3ZAfAVmuKkP7vRogdZuF3NzRnLw` (the default `declare_id!` in both
programs, `[programs.mainnet]` and `[programs.localnet]` in `Anchor.toml`). Devnet keeps its original IDs
(`AfZWCTaDQEC9CVTwXkH7pFtDXs4RtLWCK5godexWQDVH` and `DsZ69w3q25nRmAzJCRBMLbwZWN6NyVbYipTWsCAUsg1F`), selected by
the `devnet` feature. The keypair files stay offline: copy them from the offline backup into
`target/deploy/ringside_launch-keypair.json` and `target/deploy/ringside_perps-keypair.json` only for the
mainnet deploy, never commit them, and remove them afterwards. `scripts/mainnet.sh` refuses to continue
unless both match. The committed IDLs are the mainnet build, so on devnet the client takes the addresses from
`client/src/programids.ts` (the `NETWORK` env var, or `?network=` in the app), never from the IDL.

Have ready:
- **Deployer wallet:** about 15–20 SOL (both programs are ~1.5 MB; a deploy needs a temporary buffer
  as well), plus at least `SEED_DEPOSIT_USDC` (default 1000) USDC for the seed deposit.
- **Squads:** the multisig's *vault* address (not the multisig account).
- **Fee and insurance recipients:** treasury- or multisig-controlled; they can never be changed.
- **RPC and keepers:** a mainnet RPC; `PYTH_API_KEY`, `NETWORK=mainnet` and `ALERT_WEBHOOK_URL` for the
  two keepers.
- **The audited build hashes**, to compare with `sha256sum target/deploy/*.so` before deploying.

Easy to miss:
- **Admin handover is two-step.** `init-mainnet.ts` only *proposes* the multisig as admin of both
  programs. The multisig must then sign `accept_authority` for each program in Squads; until it does,
  the deployer key is still admin. This is separate from moving the upgrade authority (step 4 of
  `scripts/mainnet.sh`).
- **Order:** deploy, then `init-mainnet.ts` (dry run, then `CONFIRM=yes`) as the upgrade authority,
  including the seed deposit. Only then move the upgrade authorities, accept the admin handover in
  Squads, and start the keepers and relayer. Announce nothing before the seed deposit has printed.

### Launchpad-only release

The launch program can go to mainnet without the perps program. Four switches, each defaulting to the full release (perps on). In this mode `ringside_perps` is **not deployed** and nothing below touches it; neither Rust program changes.

| Where | Switch | Effect |
| --- | --- | --- |
| `scripts/mainnet.sh` | `LAUNCH_ONLY=1` | Checks the keypair of `ringside_launch` only and prints the deploy steps for it only. It still runs a plain `anchor build` for both programs, so the audited launch binary is the same one the full release builds. |
| `client/scripts/init-mainnet.ts` | `LAUNCH_ONLY=1` | Runs `initialize_global` (with its checks and the comparison with an existing account) and proposes the multisig as launch admin. Skips the vault, price authority, risk params, `set_treasury`, seed deposit, perps admin proposal, perps IDL/keypair checks and the deployer USDC preflight. The dry run says `launch-only`. `MULTISIG` is still required. |
| `client/src/keeper.ts` | `PERPS_ENABLED=0` | Keeps migrate, the creator-fee forfeit crank and their alerts (keeper SOL, relayer SOL, loop, crank failures). Skips orders, funding, liquidation, ADL, `graduate_market`, Pyth, `compound_protocol_fees`, perps forfeits and perps alerts, and logs one line saying so. It also turns itself off when the perps program account does not exist on the cluster (one `getAccountInfo` at startup; an RPC error does not count as "missing"). `USDC_MINT` is not needed. `scripts/services.sh` honours the same variable. |
| `client/app` | `VITE_PERPS=0` at build time, or `?perps=0` | Hides the perp ticket, positions, market limits, vault/LP and perps columns and the USDC creator-fee row and claim; "Launch" is a plain `create_token`; the perps IDL is never loaded and no perps PDA is derived. A `VITE_PERPS=0` build is final (the IDL is not in the bundle and a link cannot re-enable perps). Spot curve and pool trading, launch, creator SOL fees and the social layer stay. Market caps show in SOL, since SOL/USD comes from the perps vault. |

Launch-only build: `VITE_PERPS=0 VITE_NETWORK=mainnet npx vite build`; keeper: `PERPS_ENABLED=0 NETWORK=mainnet`. The relayer and sponsor allowlists still name the perps program ID; with no program deployed there that is inert, and spot and launch transactions are unaffected. The copy engine keeps perps copying off (it already is on mainnet).

## Operations

- **Alerts.** The keeper posts to `ALERT_WEBHOOK_URL` (Slack or Discord) when the SOL price is over 90 s old, an order sits 30+ slots past its fill delay, a market goes reduce-only or into ADL, the keeper or relayer drops below 0.2 SOL, the loop fails 5 times in a row, a forfeit, migrate or graduate_market send for one account fails 3 times in a row, or a migrated curve's market is still tier 0 more than 10 minutes after the migration. Each alert fires once and again when it clears (repeated hourly while open). `GET :8789/health` returns 503 when the loop hasn't succeeded for a minute.
- **Creator-fee forfeit.** The keeper forfeits the locked 80% of creator fees on curves that have not graduated 30 days after launch (every 10 minutes at most, `FORFEIT_EVERY_MS`; `FORFEIT_CRANK=0` turns it off).
- **Forfeited SOL becomes protocol-owned liquidity.** `npx tsx scripts/treasury.ts forfeits [--dry-run]` (also the first step of `sweep`) scans the launch program's finalized transactions for `CreatorFeesForfeited`, and when the running wallet is the `fee_recipient` swaps exactly the forfeited-but-unconverted SOL to USDC (mainnet, Jupiter, keeping `SOL_RESERVE`) and calls `deposit_to_treasury`. Cursor, running totals and processed signatures live in `FORFEIT_STATE_FILE` (default `./forfeit-state.json`; keep it between runs, it is the audit trail). `--dry-run` / `FORFEIT_DRY_RUN=1` reports without sending or writing. **First run:** with no state file it refuses to read the launch program's whole history; set `FORFEIT_START_SIGNATURE` (any launch-program transaction signature from before the first forfeit, which can only happen 30 days after the 20/80 upgrade; it becomes the cursor) or `FORFEIT_START_SLOT` (older transactions are ignored). Both are ignored once the state file exists.
- **Sponsorship fee.** With `FEE_RECOVERY_TREASURY` set, the relayer requires a small USDC transfer to that treasury in each sponsored order; the app adds it automatically from `/v1/info`.
- **Relayer ATA and per-IP settings.** `SPONSORED_MINTS` (comma list of the perps market's USDC mint) is required on any non-mainnet cluster; mainnet defaults to USDC. Use `SPONSORED_MINTS=none` for a launchpad-only deployment (no ATA is ever sponsored); `scripts/services.sh` passes the market's USDC when perps is on and `none` otherwise. `RINGS_MIN_SPONSORED_WITHDRAWAL` (base units, default 5 USDC) is the smallest Rings withdrawal whose ATA is created. Per-IP limits: 60 requests an hour and `perClientDailyLamports`, default 0.05 SOL a day (fee and rent included). Users behind a shared IP (office, mobile carrier NAT) can hit that cap and see `client_budget` refusals; it is configurable through `RelayerLimits.perClientDailyLamports`.
- **What the relayer keeps, and for how long.** Per trading account (`a:<address>`): hourly request times (entries count for an hour; the keys can linger 2 to 3 hours) and lamports spent per UTC day (2 days). Per client (`c:<hash>`): the same, where the hash is an HMAC of the IP under that day's salt, never the IP. With `REDIS_URL` the salt is 32 random bytes written on first use (not at start) with `SET NX` and a 26 hour expiry, re-read every minute, so every instance and restart that day shares it and the live store cannot recreate it after it expires; without Redis it is a random in-process salt, so per-IP limits reset on restart and are not shared. **A Redis snapshot or backup taken within those 26 hours keeps the salt and the `c:` keys permanently, and the IPv4 space can then be brute-forced against them. Exclude Redis from backups, or encrypt them.** `RELAYER_IP_SECRET` (32+ characters, optional) adds a second HMAC layer keyed by the secret (the old `RELAYER_IP_SALT` is ignored, and the relayer warns if it is still set). Hourly client entries are written separately with a random member and a score set forward by 1 second to 5 minutes, so a snapshot cannot match them to an account's entries by time, and the hourly limit is never looser. Daily lamport totals of a client and of an account can still be matched by amount, especially when one IP uses one account; this is not hidden. The separate sponsor service (`sponsor.ts`) still writes matching timestamps for client and user: known, out of scope for this fix. The relayer logs signatures and refusal codes, not IPs.
- **Protocol-owned liquidity ($RING).** The keeper compounds protocol fees into treasury LP shares hourly (`COMPOUND_PROTOCOL_FEES=0` turns it off). `npx tsx scripts/treasury.ts sweep` (treasury key as `ANCHOR_WALLET`, `RING_MINT` set) claims $RING's creator fees and deposits them; `treasury.ts limits <mint> 0 1` keeps $RING's market reduce-only. See the spec's $RING section.

## Services

The backend for the social trading app lives in `client/src`. Build once with `cd client && npm run build`, then run each service from `client/` with `node dist/<entry>.js`, or use `bash scripts/services.sh start|stop|status <service>...` (pid files and logs in `$LOG_DIR`, default `Documents/ringside-logs`). The script sets ports 8790 (indexer), 8791 (social), 8792 (sponsor) and 8793 (copy); the services' own defaults differ where noted, because 8787 is the relayer and 8788 the devnet faucet. Secrets come from the environment and are never printed by the script. "Required" means the process refuses to start without it.

**Safety defaults**

- **Session secret:** at least 32 bytes (`MIN_SECRET_BYTES` in `session.ts`); a shorter one stops the service at startup.
- **Token audiences:** the social backend mints three tokens per sign-in, with `aud` set to `social`, `copy` and `sponsor`. Each service accepts only its own audience, so a token for one service is useless at another. Tokens live 12 h (`SOCIAL_SESSION_TTL_SECONDS`) and `verifySessionToken` refuses any claiming more than 7 days.
- **Anonymous sponsor:** `SPONSOR_ALLOW_ANON=1` is for devnet only. It takes effect only when no session secret is set, and is refused when `RPC_URL` contains `mainnet`. Without a secret and without it, the sponsor will not start.
- **Copy perps:** `RINGSIDE_COPY_PERPS` is off unless it is exactly `1`. Even on, building a perp copy is refused when the copy RPC URL contains `mainnet` (devnet only).
- **CORS:** the sponsor and copy services take one exact origin; copy refuses `*`, the sponsor only warns. Social takes a comma-separated list of exact origins, no `*`.
- **Revocation gap:** logout is enforced only where the social store is injected; the sponsor and a separate copy process cannot see it, so the token lifetime bounds the exposure.

### Indexer (`client/src/indexer/main.ts`)

Receives Helius webhooks, stores trades, SOL transfers and launches in SQLite, and serves the feed, wallet stats, token risk flags and leaderboard. Payloads in Helius's enhanced-transaction format and in the newer parsed-events format are both parsed. Sponsor, relayer and fee wallets (`INDEXER_SPONSOR_ADDRESSES`) are never taken as the trader.

Run: `HELIUS_WEBHOOK_SECRET=... node dist/indexer/main.js`. Routes: `POST /webhooks/helius`, `GET /feed`, `/wallet/:addr`, `/token/:mint/flags`, `/leaderboard`, `/health`.

Opening batches: a deposit is stored as a buy with SOL and no tokens, and its claim as a buy with tokens, both with `source` `RINGSIDE_LAUNCH_BATCH` (a creator's windowed dev buy is a deposit too). The claim's `quoteAmount` is negative: the SOL it refunded, so cost basis and volume count what was really spent (never below zero). A claim that delivered no tokens is recorded as the whole deposit coming back; its coin is found from the curve, once the deposit is indexed. When the refund of a claim cannot be told apart from other balance changes in the transaction, that wallet's batch rows for the coin are left out of volume, cost and realised PnL (trade counts still include them; curve trades count as usual). The program's `OpeningClaimed` event is in the logs only, which the webhook payloads do not carry. A batch row is kept apart from a curve trade of the same coin in the same transaction (the trades table is keyed by `source` too; an older database is converted on start). A batch buy counts as two trades in trade counts. Launches keep their window (`launches.window_slots`, added to an older database on start). `/token/:mint/flags` leaves the batch out of snipers and bundles, gives `openingWindowSlots`, and for a windowed launch starts the snipe clock at the first open-market trade, because the market only opens at the cross.

| Variable | Default | Required | Purpose |
| --- | --- | --- | --- |
| `HELIUS_WEBHOOK_SECRET` | none | yes (16+ characters) | Compared with the webhook's `Authorization` header |
| `INDEXER_PORT` | `8787` (`services.sh`: `8790`) | no | HTTP port |
| `INDEXER_DB` | `./indexer.db` | no | SQLite file |
| `INDEXER_SPONSOR_ADDRESSES` | empty (warns) | no | Comma-separated wallets never taken as traders; SOL transfers to or from them are not stored |
| `INDEXER_RATE_LIMIT_MAX` | `120` | no | Read requests per client IP per window; `0` disables |
| `INDEXER_RATE_LIMIT_WINDOW_MS` | `60000` | no | Rate-limit window |
| `INDEXER_REQUEST_TIMEOUT_MS` | `10000` | no | Whole-request timeout |
| `INDEXER_TRUST_PROXY` | off | no | `1` keys clients by the last `X-Forwarded-For` entry (one trusted proxy) |

### Social backend (`client/src/social/main.ts`)

Sign-in with a Solana wallet (SIWS), profiles, follows, per-leader copy settings and notifications (including a stream). It mints the per-service session tokens and implements the copy engine's `SocialPort`.

Run: `SESSION_SECRET=... SOCIAL_DOMAIN=... node dist/social/main.js`. Binds to `127.0.0.1`; `GET /health` is unauthenticated.

| Variable | Default | Required | Purpose |
| --- | --- | --- | --- |
| `SESSION_SECRET` | none | yes (32+ bytes) | HMAC key for all session tokens; shared with the sponsor and copy services |
| `SOCIAL_DOMAIN` | none | yes | Domain named in the sign-in message |
| `SOCIAL_PORT` | `8791` | no | HTTP port |
| `SOCIAL_HOST` | `127.0.0.1` | no | Bind address |
| `SOCIAL_DB` | `./social.db` | no | SQLite file |
| `SOCIAL_CORS_ORIGIN` | empty | no | Comma-separated exact origins |
| `SOCIAL_MAX_FOLLOWS` | `500` | no | Follows per user |
| `SOCIAL_MAX_TRADE_SOL` | `5` | no | Server cap on a copy's per-trade size, in SOL |
| `SOCIAL_MAX_BODY_BYTES` | `16384` | no | JSON body limit |
| `SOCIAL_RATE_LIMIT_IP` / `_USER` / `_AUTH` | `300` / `120` / `20` | no | Requests per minute; `0` disables |
| `SOCIAL_SESSION_TTL_SECONDS` | `43200` | no | Token lifetime (12 h) |
| `SOCIAL_NONCE_BIND_IP` | on | no | `0` stops binding sign-in nonces to the requesting IP |
| `SOCIAL_MAX_STREAMS` / `SOCIAL_MAX_STREAMS_PER_IP` | `2000` / `20` | no | Open notification streams, total and per IP |
| `SOCIAL_TRUST_PROXY` | off | no | `1` keys clients by the last `X-Forwarded-For` entry |
| `PAPER_ENABLED` | on | no | `0` turns the paper-perps simulation off (see "Paper perps" below) |
| `SOCIAL_INTERNAL_SECRET` | unset (routes answer 404) | for the copy service (32+ bytes) | Enables `/internal/copy/*` for the separate copy process: loopback peers only, bearer secret, no CORS, refused with `Origin` or `X-Forwarded-For` |

### Paper perps (`client/src/paper/`, inside the social service)

A **simulation**: perps and an LP vault on every real launchpad token, traded with paper USDC, so we can measure real demand and the house edge with nothing at risk. There are no deposits, no withdrawals of anything real, no wallet signatures, no transactions and no prizes; "USDC" here is a number in the social SQLite database. It exists because the launchpad may ship on mainnet alone (see "Launchpad-only release") while `ringside_perps` stays unaudited. Every response and record carries `paper: true`.

- **Engine** (`engine.ts`): a pure, deterministic TypeScript port of `programs/ringside_perps/src/lib.rs` (tiers, 5-minute TWAP mark clamped to the +-15% band, worst-of fills with an acceptable price, fees split 60% LPs / 10% creator / 10% insurance / 10% protocol / 10% keeper, funding, liquidation, OI/skew/account caps, per-market loss budget with reduce-only and ADL, insurance spend, LP shares with virtual offsets, 24 h withdrawal delay and window, lower-of pricing and the re-request cooldown). The header lists what is exact and what is simplified (no two-step orders or keeper timing; partial reduce is a paper extension).
- **Prices** (`prices.ts`): the real curve accounts (TWAP accumulator) and, after graduation, the Raydium pool observations, read from `PAPER_RPC_URL` and cached and rate limited; SOL/USD from the sponsored Pyth feed, then Hermes (`PYTH_API_KEY`), then `PAPER_SOL_USD`. It only ever reads.
- **API** (`routes.ts`, mounted by the social server, same sign-in, CORS, IP and per-user limits plus a write limit): `GET /paper/status`, `/paper/account`, `/paper/positions`, `/paper/markets[/:mint]`, `/paper/trades`, `/paper/vault`, `/paper/lp`, `/paper/leaderboard?metric=pnl|roi|winrate&season=current|<index>|all` (the legacy `window=24h|7d|all` still works when no `season` is given), `/paper/seasons`, `/paper/stats` (per-market and overall long/short OI, net trader PnL, fees by recipient, vault PnL split into fees and trader losses, budget use, and a reconciliation of LP assets); `POST /paper/orders` (`open`, `increase`, `reduce`, `close`, filled at once at the engine's price; every order needs `acceptablePriceQ64`, or `referencePriceQ64` with `slippageBps`, default 100, at most 500; or a resting limit order, see "Stop-loss, take-profit and limit orders" below), `PATCH /paper/positions/:mint/:side`, `GET /paper/orders`, `DELETE /paper/orders/:id`, `/paper/topup`, `/paper/lp/deposit`, `/paper/lp/withdraw/request|cancel|complete`.
- **Public preview (no sign-in)**: four read-only routes answer anonymously, so the app can show markets before a wallet connects: `GET /paper/markets`, `GET /paper/markets/:mint`, `GET /paper/seasons` and `GET /paper/leaderboard`. Everything else (`/paper/status`, `account`, `positions`, `orders`, `trades`, `vault`, `lp`, `stats`, every `POST` / `PATCH` / `DELETE`) still answers 401 without a valid session, and a bad or expired token on a public route simply counts as anonymous. The social server's per-IP limit applies to them as to any route. An anonymous answer is the public view of a market: no `room`, no creator wallet, no vault loss budget or other engine internals, and no `me` on the leaderboard. Anonymous answers are built from a shared snapshot cached for `PAPER_PUBLIC_CACHE_MS` (default 4000; 0 turns it off): the list for any `q` / `limit` / `offset`, each market per `range`, and the top 100 of each board, so any amount of anonymous traffic is one build per interval (no RPC or database work per request); a market address the service never listed is a 404 without an RPC read, a failed build is not cached, and the cache holds at most 512 answers. Signed-in callers get the per-user extras (`room`, `me`) and are not served from the cache.
- **Price history** (`history.ts`): the crank records every market's mark once per fresh quote into per-market ring buffers of candles (open, high, low, close in the market's own Q64 unit): **1-minute candles for 24 h** (1,440) and **15-minute candles for 7 d** (672). Memory is bounded: two preallocated typed-array rings per market (about 150 KB), at most 200 markets (the one updated longest ago is evicted), at most ~30 MB in all. They are persisted in the `paper_candles` table (`mint, res, t, ohlc` blob; schema version 4, created with `IF NOT EXISTS`, so an existing database upgrades in place): changed candles are written at most every 60 s (and on a clean stop), rows past their span are pruned and evicted markets deleted, and the last 24 h / 7 d are read back on start, so a restart keeps the history (about 288k + 134k rows at the very most). **Changes**: market rows and the detail carry `change1h` and `change24h` as fraction strings (`"0.012345"` is +1.23%), `null` until the history reaches back that far (the UI shows a dash, never a made-up 0%). A **Hyperliquid** market's `change24h` is its mark against Hyperliquid's own `prevDayPx`, and at start each Hyperliquid market's history is backfilled once from `candleSnapshot` (15-minute candles for 7 d and 1-minute for 24 h, one request at a time about 1.2 s apart, only when the recorded history does not already reach back; `PAPER_HL_BACKFILL=0` turns it off) so majors have a full chart at once; Solana markets build their history from the service's own samples and the UI says "History since ..." when it is shorter than the range. `GET /paper/markets/:mint?range=5m|1h|6h|24h|7d` (default `1h`; anything else is a 400) adds `candles: [[tMs, open, high, low, close], ...]` (prices Q64 strings in the market's own unit, so a `quote: "usd"` market's are USD per coin; at most 1,440; ranges up to 24 h read the 1-minute candles, `7d` the 15-minute ones, and `candleMinutes` says which). Tests: `test/paper-history.test.mjs`, `test/paper-public.test.mjs`.
- **Token info** (`tokeninfo.ts`, mainnet, `PAPER_TOKEN_INFO=0` turns it off): display data only, never a price or a cap. For Solana tokens (external pools and Ringside launches) it reads GeckoTerminal's free `tokens/{mint}/info` (logo, description, website, X / Telegram / Discord, score) and `tokens/{mint}` (FDV, market cap when it has one, 24 h volume). One shared queue makes the requests one at a time 2.5 s apart (24 a minute, under the 30 a minute free limit; a 429 pauses it for a minute), info is cached 24 h and market data 10 min (a miss is remembered 2 h / 10 min), the cache is persisted in `paper_tokeninfo` and refreshed lazily when a market is listed or opened, so nothing is fetched on start and a restart cannot cause a burst; a market never waits for it. Everything is treated as hostile: descriptions lose HTML, control and bidi characters and are capped at 600 characters, image and website URLs must be https with a host, handles must match `[A-Za-z0-9_]{1,32}`, the Discord link must be on discord.gg / discord.com. The image URL is only ever put in an `<img src>` by the browser (`referrerpolicy="no-referrer"`, `loading="lazy"`, `decoding="async"`, the letter avatar when it fails); the server never fetches it. Rows gain `imageUrl`, `name`, `marketCapUsd` with `marketCapKind` (`"mcap"`, or `"fdv"` when GeckoTerminal has no market cap), `volume24hUsd` and `liquidityUsd` (the pool's SOL side in USD); the detail gains `info: {description, websites, twitter, telegram, discord}`. Hyperliquid markets use a static name map (BTC is Bitcoin, ...), their own 24 h volume, and a logo only for the Solana-native ones (SOL, JUP, BONK, WIF, JTO) through the same GeckoTerminal info. Test: `test/paper-tokeninfo.test.mjs`.
- **Volatility risk overlay** (`volrisk.ts`, `docs/vol-risk.md`, `PAPER_VOL_RISK=0` turns it off): a backtest of 28 real memecoins showed the LP vault losing on parabolic pumps (bad debt from shorts whose liquidation price was jumped within a minute). From the last hour of 1-minute marks (history.ts) and the pool's age each market gets a risk level 0-3 (rises at once, falls after 30 calm minutes). It tightens OPENS and INCREASES only: caps x 1 / 0.6 / 0.35 / 0.15, max leverage tier / 5x / 3x / 2x, open-fee surcharge +0 / 10 / 30 / 75 bps (through the usual fee split), a maintenance floor for new and increased positions (+0 / 1 / 2.5 / 5%) and, at level 3, ADL clearing at 60% of the budget instead of 80%. Closes, reduces, liquidations and ADL are never blocked or charged. Hyperliquid majors only react to extreme moves (+15% / +30% an hour) with milder limits. Market rows and the detail carry a public `risk: {level, label, reasons[], ...}`, `limits` already reflect the overlay, and the ticket shows a badge ("Volatile · max 3x · fees +0.30%") that expands to the reasons. Engine hook: `PriceView.risk` (absent = unchanged rules, digest-tested). The backtest runs it with `--vol-risk on|off` (default on) and reports minutes by level, surcharge income and entries cut; `parabolicDataset` (x10 / x20 pumps, then a crash) shows the effect. The on-chain program is not changed; `docs/vol-risk.md` is the spec for porting. Tests: `test/paper-volrisk.test.mjs` and the e2e overlay tests.
- **Crank**: every `PAPER_CRANK_MS` it refreshes prices, accrues funding, rolls the band, liquidates, deleverages markets over budget (highest profit ratio first). It is idempotent and keeps no state outside SQLite, so a restart just carries on.
- **Several RPC providers**: set `PAPER_RPC_URLS` to a comma list (one account per provider, e.g. Helius + Alchemy + QuickNode free tiers; `PAPER_RPC_URL` is merged in, duplicates dropped, https only) to spread the load and survive one provider's outage (`client/src/paper/multirpc.ts`). Each provider has its own `PAPER_RPC_MAX_RPS` (one number, or a list in URL order). Reads go round-robin; an error, timeout or HTTP 429 retries once on the next provider and rests the failing one for 10 s, 30 s, 60 s ... up to 5 min; `getProgramAccounts` is never sent again to a provider that refused it. At start every provider's genesis hash must match `NETWORK` (others are dropped with a log line; none left means the paper service does not start). `GET /paper/status` lists `rpc` (host name, health, cooldown, calls, errors, getProgramAccounts support; never the key) and the log gets a per-provider call count every 10 minutes. On mainnet, while the Ringside launch program does not exist on chain, curve discovery is skipped and re-checked hourly. Respect each provider's terms: do not open several free accounts at one provider.
- **Fee accounting**: the engine's `distributeFee` books the 10% creator share into the vault's `reserved` and paper never pays it out (there is no creator claim). For a **Ringside** market that stays, and `creatorFeesAccrued` (per market in `GET /paper/markets[/:mint]` and `/paper/stats`, and overall in the stats) says how much sits there, with `creatorFeesNote` explaining it. An **external** market has no creator, so its creator share goes to the LP vault: the engine takes an explicit `creatorFeesToLp` option (`OrderCtx` / `distributeFee`; the default path is unchanged), the service sets it for external markets, their `fees.creator` and `creatorFeesAccrued` stay 0, `fees.lps` carries 70% and `creatorFeesToLp: true` is reported. The vault reconciliation still closes to the cent. Creator amounts already reserved by earlier external trades stay reserved (nothing is migrated).
- **Account value**: `GET /paper/account` returns `equity` = cash + open positions' equity + LP value + `openOrdersCash`, the collateral reserved by open limit orders (it left `cash` when the order was placed and comes back on cancel or expiry, or becomes the position's collateral on a fill). Placing or cancelling an order therefore never moves equity, `pnl` or top-up eligibility, and the screens say "incl. $X in open orders" next to the Equity figure (`accountValueView` in `view.ts`). The leaderboards rank realised PnL of closed trades and never use equity. Tests: `test/paper-orders.test.mjs`, `test/paper-view.test.mjs`.
- **Fonts**: self-hosted. The latin subsets of Inter 400/500/600 and Archivo 600/800 (SIL OFL 1.1, licences beside them) are vendored in `client/app/fonts/` and declared with `@font-face` + `font-display: swap` in `app/index.html`; Vite hashes them into `/assets` (same origin, immutable cache), so the page contacts no font host and `deploy/Caddyfile`'s CSP allows `font-src 'self'` only.
- **Top-ups**: `PAPER_TOPUP_USDC` once per 24 h, only while the account is worth under `PAPER_TOPUP_BELOW_USDC`, at most `PAPER_TOPUP_MAX_TOTAL_USDC` per wallet. Leaderboards rank realised PnL of closed trades (return on the capital traded), which top-ups do not change. They are not Sybil-proof; with no prizes there is nothing to win.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PAPER_ENABLED` | on | `0` disables everything: every `/paper/*` answers 404, no crank, no paper code loaded |
| `PAPER_START_USDC` | `10000` | Paper USDC a new account starts with. Real caps (1% of a coin's curve SOL per side, 20% of that per account) allow about $9 per position on a fresh mainnet coin at $150 SOL, which fits a $500 account, so paper caps are multiplied by start / 500 (×20 at $10,000, never below ×1). Every size scales together, so the proportions match real trading. Shown on the ticket and as `capScale` in market responses. |
| `PAPER_TOPUP_USDC` / `PAPER_TOPUP_BELOW_USDC` / `PAPER_TOPUP_MAX_TOTAL_USDC` | `1000` / `1000` / `20000` | One top-up per 24 h; only below this total worth; lifetime cap per wallet |
| `PAPER_VAULT_SEED_USDC` | `100000` | Paper USDC the treasury sentinel puts in the LP vault at first start |
| `PAPER_MAX_POSITIONS` / `PAPER_MIN_SIZE_USDC` | `20` / `1` | Open positions per wallet; smallest order |
| `PAPER_SEASON_START` / `PAPER_SEASON_DAYS` | `2026-01-05` / `14` | ISO date (UTC; a date-time with or without a zone also works) of season 0 and the season length in days (1 to 365). Seasons are computed from these two values and never stored |
| `PAPER_CHALLENGE_TZ` | `Australia/Perth` | IANA time zone whose calendar days are the daily-challenge windows (local midnight to midnight). A bad name stops the service at start |
| `PAPER_ADMIN_WALLETS` | none | Comma-separated wallets allowed to call `GET /paper/challenge/post` and `GET /paper/admin/stats`. Unset: nobody can |
| `PAPER_VOL_RISK` | on | `0` turns the volatility risk overlay off (see "Volatility risk overlay" above) |
| `PAPER_CRANK_MS` | `5000` | Crank interval |
| `PAPER_PUBLIC_CACHE_MS` | `4000` | How long anonymous answers of the public preview routes are reused (0 = no cache) |
| `PAPER_TOKEN_INFO` / `PAPER_HL_BACKFILL` | on / on | `0` turns off the GeckoTerminal token info (mainnet only) / the Hyperliquid candle backfill |
| `PAPER_TRIGGER_SLIPPAGE_BPS` | `300` | Integer 0 to 5000. Slippage allowed around a stop-loss / take-profit level when it closes the position |
| `PAPER_ORDER_EXPIRY_SEC` | `604800` | Default life of a resting limit order (7 days); an order may ask for 60 s to 30 days with `expiresInSec` |
| `PAPER_RPC_URL` | public RPC of `NETWORK` | Where curves and pools are read; use a provider that allows `getProgramAccounts` |
| `PAPER_CAP_MULT` | `1` | Integer. Multiplies every market's open-interest cap in PAPER only, so devnet's tiny curves (0.5 virtual SOL, caps of a few dollars) accept realistic sizes. The social service refuses to start with a value above 1 unless `PAPER_RPC_URL` is proven to be devnet by its genesis hash, and refuses any `NETWORK` that disagrees with the RPC. Applied on top of the balance scale. Shown in `/paper/status` and as a "×N devnet test" note on the ticket. `GET /paper/markets/:mint` returns `room` (the largest size you can open per side and which limit binds: market cap, your share, skew). |
| `PAPER_RPC_MAX_RPS` / `PAPER_FULL_REFRESH_MS` / `PAPER_DISCOVERY_MS` | `8` / `60000` / `60000` | RPC call rate; how often every token is re-read (markets with positions are read every crank); how long the token list is reused |
| `PAPER_SOL_USD` | unset | Fallback SOL/USD when Pyth and Hermes are unavailable (unset: opens pause until Pyth is fresh) |

#### Seasons and PnL cards

- **Seasons** (`seasons.ts`, pure): season `i` is the window `[start + i x days, start + (i + 1) x days)` in unix seconds; the start second is included, the end second belongs to the next season, and before `PAPER_SEASON_START` there is no current season (`GET /paper/seasons` then reports `upcoming`). `GET /paper/seasons` returns the current season with `secondsLeft` for a countdown, and the finished ones most recent first. `GET /paper/leaderboard?season=current|<index>|all` ranks realised PnL, ROI and win rate of the trades **closed inside that window**, with the usual minimum-trades rule (`me` is scoped the same way); `current` is the default when neither `season` nor `window` is given, a season that has not started is a 400. Accounts, cash and positions are never reset; seasons only scope the board. The Paper tab has a season switcher (current, the last three, all time) with a countdown to the season's end.
- **PnL card** (`pnlcard.ts` draws, `ui.ts` hosts it): client-side only, a 1200x630 `<canvas>` with the token symbol, side, leverage, ROI %, PnL in paper USDC, entry and exit (or mark for an open position), the display name or short wallet, "Ringside" and a label that is always drawn: "PAPER TRADE · simulated". It uses the system font stack only (no third-party fonts or images) and `fillText` only, from strings sanitised in the module (control, zero-width and bidi characters stripped, whitespace collapsed, lengths capped, text fitted to its box with an ellipsis). Offered from a closed trade (Recent closed trades) or an open position (Share). Buttons: Download PNG (`canvas.toBlob`), Copy image (only where `navigator.clipboard.write` and `ClipboardItem` exist) and a Share on X link, `https://x.com/intent/post?text=<URL-encoded text we generate>`; no user HTML ever reaches the page. The drawing takes a minimal canvas-like interface, so `test/paper-pnlcard.test.mjs` runs it against a fake context. Closed trades now carry `entryQ64`, `symbol` and `decimals` for this (`entry_px` column, schema version 3, guarded `ALTER TABLE`; trades from before it show no entry).
- Tests: `test/paper-seasons.test.mjs`, `test/paper-pnlcard.test.mjs`.

#### Invite links and the daily challenge

Code in `client/src/growth/` (`referrals.ts`, `challenge.ts`, `routes.ts`), mounted by the social server through one optional hook (`SocialOptions.growth`). All of it is paper: no prizes, so the anti-abuse rules are best-effort friction, not a security boundary.

- `GET /social/invite` (sign-in) returns `{code, url: "https://<SOCIAL_DOMAIN>/?ref=<code>", invited, active, minTrades}`. The code is 8 characters of Crockford base32, random and stored on first request (not derived from `SESSION_SECRET`, so rotating the secret does not break shared links).
- **Attribution**: pass `ref` in the `POST /auth/verify` body, or call `POST /social/invite/claim {code}` (sign-in) afterwards. Either way the same rules apply: within 10 minutes of the wallet's first-ever sign-in, once only (never changed), not your own code, not a wallet you were referred by, and unknown codes are ignored. `claim` always answers `{ok: true}` and verify never fails because of `ref`, so neither is an oracle for valid codes. Both are covered by the existing IP, per-user and write rate limits.
- **Counted referrals**: the referred wallet's first sign-in must come from a different IPv4 /24 (IPv6 /48) than the referrer's last sign-in, and a referrer has at most 50 counted referrals per UTC day; others are linked but not counted. Only a salted HMAC of the prefix is stored (never an IP) and it is wiped after 30 days. Best-effort: it also costs credit to friends on one network and can be bypassed with a VPN.
- **Active**: the referred wallet has at least 3 closed paper trades (the leaderboard's minimum-trades setting; opens do not count).
- `GET /paper/leaderboard?metric=invites&season=current|<index>|all&limit` (sign-in, like the other leaderboards on this branch): wallets ranked by active referrals whose referred wallet signed up in that season; same shape as the other metrics plus `activeInvites` and `invited`, private profiles left out, `me` always present.
- **Daily challenge**: one per local day (`PAPER_CHALLENGE_TZ`), rotating by calendar date through: best ROI on a single BTC/ETH/SOL trade; biggest memecoin win (USD PnL, single trade; Solana tokens and listed Hyperliquid memecoins); best ROI on any short; most profitable trader (total realised PnL, at least 3 closed trades); best ROI under 5x leverage (size / collateral below 5). A trade is a closing event (close, reduce, liquidation, ADL) that closed inside the day window, so a position opened before the window and closed in it counts; PnL is net of fees and funding, a liquidation is a total loss, only profitable results win, ties go to the earliest close, ROI rankings need at least $5 of collateral, each wallet appears once with its best trade, and private profiles are not listed. Leaders are cached 30 s.
  - `GET /paper/challenge` (public; sign-in adds `me`): `{id, date, title, rule, metric, startsAt, endsAt, secondsLeft, leaders: [{rank, displayName, shortWallet, value, valueText, tradeId?}] (top 10), me?: {rank|null, ...}}`.
  - `GET /paper/challenge/history?days=7` (public, 1 to 30): winners of the previous days, most recent first.
  - `GET /paper/challenge/post?date=YYYY-MM-DD` (sign-in and a wallet in `PAPER_ADMIN_WALLETS`; 403 otherwise; 409 until the day has ended; 404 when nobody won): `{text, length, winner}`, a post under 280 characters, always marked "(paper)", whose only user-controlled part is the winner's display name with `@` mentions, `#` tags, links and control characters removed and cut to 20 characters (the short wallet if nothing is left).
- **Admin statistics** (`adminstats.ts`, privacy first: our own SQLite only, no third-party script, cookie or per-visitor tracking): `GET /paper/admin/stats` (sign-in and a wallet in `PAPER_ADMIN_WALLETS`; 401 / 403 otherwise), cached 60 s. Aggregates only, no wallet address except a top-5 traders list shown the way the leaderboards show them (display name and short wallet; private profiles left out). Fields: `totals` (`signedInUsers`, `accounts`, `withTrade`, `withClosedTrades` at the leaderboard minimum); `daily` (the last 30 days in `PAPER_CHALLENGE_TZ`, oldest first: `signIns` by `users.first_seen`, `activeTraders` = wallets with an order or fill, `tradesOpened` (kind `open`), `tradesClosed` (close, reduce, liquidation, ADL), `volumeUsd`, `liquidations`, `challengeEntrants` = wallets with a closing fill); `topMarkets` (10 by paper volume over 7 days, with `type` ringside / external / hyperliquid); `topTraders` (5 by realised PnL over 7 days); `invites` (`linksCreated`, `claims`, `counted`, `active`); `vault` (`tvlUsd`, `lpPnlUsd` = LP assets minus net deposits, `lpHolders`); `openInterest` per market type. All range queries use an index (`paper_trades.ts`, `paper_orders.created_ts`, `users.first_seen`). The app's account menu shows an "Admin statistics" entry only when a quiet probe of this route answers 200 (once per session); the page has KPI tiles (today vs yesterday), canvas charts and cards.
- Tests: `test/growth-invites.test.mjs`, `test/growth-challenge.test.mjs`, `test/growth-admin.test.mjs`.

#### Stop-loss, take-profit and limit orders

All paper; nothing is sent anywhere. Prices are Q64 lamports per base unit, the same units as the market's `markQ64`.

- **Stop-loss / take-profit** per position, set with an open or increase order (`stopLossQ64`, `takeProfitQ64`) or later with `PATCH /paper/positions/:mint/:side {stopLossQ64?, takeProfitQ64?}` (`null` clears one, an omitted one is left alone). A long's stop-loss must be below the current mark and its take-profit above it; a short is the reverse (400 `invalid_trigger`). They live in the `paper_triggers` table and die with the position. Positions show `stopLossQ64`, `takeProfitQ64` and `triggerRefusal` (`{reason, ts}` of the last refused attempt).
- **Limit orders**: `POST /paper/orders {type: "limit", action: "open"|"increase", side, collateral, size, limitPriceQ64, expiresInSec?, stopLossQ64?, takeProfitQ64?}`. The order rests until the engine mark crosses the limit (a long at or below it, a short at or above it) and then fills through `increasePosition` with the limit as the acceptable price, so the fill is never worse than the limit. A limit order only opens or increases a position (a close or reduce is a market order) and, like any open, is refused by the engine while the market is reduce-only, clamped, warming or over a cap. The collateral leaves cash when the order is placed and returns on `DELETE /paper/orders/:id` or at expiry (default 7 days). At most 10 open orders per wallet. `GET /paper/orders` lists the open ones (`?status=all`: the last 50 of every status), each with `reason`, the last refusal. A stop-loss or take-profit on a limit order must clear both the mark and the limit price, and is skipped (with a note on the order) if the mark is already beyond it when the order fills.
- **Crank**: after liquidations and ADL, on every tick and per market, it closes positions whose mark reached a level (oldest position first, ties by wallet then side), then tries the resting limit orders (oldest first). Liquidation always wins: a position that is liquidatable in the same tick is liquidated and its levels are dropped. A level closes through `closePosition` with an acceptable price of the level minus (long) or plus (short) `PAPER_TRIGGER_SLIPPAGE_BPS` (default 300), so a gap beyond that is refused, the level stays armed and the crank retries next tick, recording the last reason. Expired limit orders are refunded at the start of each crank (and whenever orders are listed or placed). Markets with open orders are kept priced even with no positions.
- **Trade log**: every fill from these carries `trigger: "sl" | "tp" | "limit"` (null for a normal order, a liquidation or ADL). The column is `fill_trigger` on `paper_trades`, added by a guarded `ALTER TABLE` (schema version 2), so an existing database upgrades in place and old rows read as null.
- **UI**: the ticket has a Market / Limit toggle, a limit price, and stop-loss / take-profit inputs (SOL per token, with the % from entry shown); each open position shows its levels with an SL/TP editor; open limit orders are listed with a Cancel button.
- Tests: `test/paper-orders.test.mjs` (validation, trigger on cross, retry on refusal, liquidation precedence, limit reservation, cancel, expiry, restart on a file database, migration, routes), `test/paper-creatorfees.test.mjs`.

#### External markets (real memecoins)

Paper traders can also trade **real, existing Solana memecoins**, not only Ringside launches. An external market is priced from a SOL-quoted pool on **PumpSwap, Raydium CP-Swap, Raydium AMM v4, Meteora DAMM v2 or Meteora DLMM**, read over RPC (`external.ts`, decoders in `venues.ts`). It is a simulation like everything here: nothing is traded on those pools, no wallet signs anything, and the Ringside launchpad is not involved. API responses mark them `external: true` with the `venue`.

- **Prices come from the chain, never from an API.** The pool account gives the vaults and mints; a pool is only believed when its account is owned by the venue's program, either side is wrapped SOL (the pool is normalised so SOL is the quote), the vaults hold the right mints and the token's decimals can be read; otherwise it is marked unavailable with a reason. Per venue:
  - PumpSwap / CP-Swap: spot = SOL vault / token vault (net of accrued fees; PumpSwap prices on vault + `virtual_quote_reserves`).
  - **Raydium AMM v4** (`675kPX9M...`): reserves = vault balance minus `baseNeedTakePnl` / `quoteNeedTakePnl`, as `@raydium-io/raydium-sdk-v2` computes them; coin / pc order either way; only statuses that allow swaps (1, 6, 7) are listed.
  - **Meteora DAMM v2** (`cpamdpZC...`): price = `sqrt_price^2 / 2^128` (token B per token A), or tokenB / tokenA of the tracked amounts for a compounding pool (`collect_fee_mode` 2); liquidity = the SOL vault less protocol fees.
  - **Meteora DLMM** (`LBUZKhRx...`): price = `(1 + binStep / 10000) ^ activeId` of the active bin (the SDK's `getPriceOfBinByBinId`); liquidity = the SOL reserve vault less protocol fees.
  - Layouts and program ids come from `@raydium-io/raydium-sdk-v2` 0.2.87-alpha, `@meteora-ag/cp-amm-sdk` 1.5.1 and `@meteora-ag/dlmm` 1.9.14 (cited in `venues.ts`; none is a runtime dependency). Fixtures: `test/fixtures/venue-accounts.json`.
- **TWAP**: these pools have no oracle, so the service keeps its own 300 s time-weighted average of its samples (one per crank). A market is `warming` (no new opens; the API gives `warmEtaSec`) until 300 s of samples exist, and warms up again after a failed read or a gap of more than 2 crank intervals. The engine's +-15% band around the TWAP is unchanged.
- **Caps and tier**: tier 1 (as a graduated Ringside coin). The open-interest cap is 1% of the **real pool's SOL reserve** (at the current SOL/USD) per side, times `capScale`. Thin pools therefore get small caps. No creator fees or forfeits exist for these markets: their 10% creator share goes to the LP vault (see "Fee accounting" above).
- **Discovery** (`PAPER_EXTERNAL_DISCOVERY=1`, every 6 h): GeckoTerminal's volume-sorted pool lists of `pumpswap`, `raydium` (AMM v4 and CP-Swap both), `meteora` (DLMM) and `meteora-damm-v2` (2 pages each) merged with `trending_pools` (2 pages); at most **12 requests** per discovery, 2.1 s apart. Ranked by 24 h volume (volumes within 10% count as equal and a trending pool comes first among equals), one market per ticker, filtered by volume and the on-chain SOL floor. The Meteora dex ids are not certain: a candidate that answers 404 is logged once and the next is tried; the one that answers is remembered.
- **Search any coin**: `POST /paper/markets/resolve {mint}` (`resolve.ts`) looks up the token's pools on GeckoTerminal, reads up to 4 SOL-paired candidates on supported venues on chain, picks the one with the most real SOL (at least `PAPER_EXTERNAL_MIN_LIQ_SOL`, default 300) and adds it as an **on-demand** market, or answers why not (`no_sol_pool`, `unsupported_venue`, `low_liquidity`, `pool_unusable`). Signed in: at most `PAPER_EXTERNAL_ONDEMAND_PER_WALLET_HOUR` (5) new coins per wallet per hour and `PAPER_EXTERNAL_ONDEMAND_MAX` (100) at once; anonymous callers get a read-only **preview** under a stricter per-IP limit. An on-demand market is pinned while anyone has a position, order or trigger there, and is evicted after 24 h without trades (they survive a restart). The market search in the app turns a pasted address, or a pump.fun / DexScreener / GMGN / Birdeye / Solscan / GeckoTerminal link (parsed locally, never fetched), into an "Add this coin" button that opens the market with its warm-up countdown.
- **Delisting** (`docs/delisting.md`): a listed pool that stays under the liquidity floor for 10 minutes, cannot be read for 15 minutes, or has no swap at all for 12 hours is delisted: it leaves the market list, new orders on it are refused (`409 market_delisted`), resting orders are refunded and every open position is VOIDED (closed with exactly zero PnL, margin and fees returned, no price used) with a `void` row in the trade log ("voided: pool drained"). One good read restarts the clock, RPC errors never count, and a delisted pool is blocked for 24 h. A pool is only admitted after its liquidity held at the floor for 5 minutes, and pools that are too new, wash-traded, crashed or whose liquidity fell over 80% within 6 h are refused or delisted (docs/delisting.md). Scam tokens are kept out too (`docs/token-safety.md`): a freeze or mint authority, dangerous Token-2022 extensions, concentrated holders, a honeypot signature in the trade stats (many buyers, almost no sellers: the Jellykit pattern), wash trading and impersonators are refused, and a listed token that turns unsafe is delisted. "Search any coin" also refuses coins with almost no 24 h volume.
- **Mainnet only**: external markets start only when the RPC is proven to be mainnet by its genesis hash; otherwise one line is logged and they stay off. A Ringside launch always wins over an external pool of the same mint.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PAPER_EXTERNAL_POOLS` | unset | Comma list of pool addresses (any supported venue) to offer (invalid entries are skipped with a log line) |
| `PAPER_EXTERNAL_DISCOVERY` | off | `1`: also list the top SOL-quoted pools of every venue, plus GeckoTerminal's trending pools. It only chooses WHICH pools; prices still come from the RPC |
| `PAPER_EXTERNAL_MIN_LIQ_USD` | `50000` | Smallest pool liquidity discovery accepts when GeckoTerminal reports one |
| `PAPER_EXTERNAL_MIN_LIQ_SOL` | `300` | Smallest real SOL balance (read on chain) a discovered or on-demand pool needs |
| `PAPER_EXTERNAL_ONDEMAND_MIN_VOLUME_USD` | `1000` | Smallest 24 h volume (GeckoTerminal) a searched coin needs to be added (0 = off) |
| `PAPER_DELIST_LOW_LIQ_MIN` / `PAPER_DELIST_BROKEN_MIN` / `PAPER_DELIST_INACTIVE_HOURS` / `PAPER_DELIST_BLOCK_HOURS` | `10` / `15` / `12` / `24` | How long an external pool must stay under the floor / unreadable / without a swap before it is delisted, and how long it then stays off the list |
| `PAPER_EXTERNAL_BLOCK_FREEZE` / `_BLOCK_MINT_AUTH` / `_BLOCK_TOKEN2022_RISK` | `1` / `1` / `1` | Refuse (and delist, re-checked every `PAPER_EXTERNAL_SAFETY_RECHECK_MIN`=10 min, two unsafe reads in a row) a token whose mint has a freeze authority, a mint authority, or a Token-2022 permanent delegate / transfer hook / non-transferable / default-frozen / pausable extension (docs/token-safety.md) |
| `PAPER_EXTERNAL_MAX_TRANSFER_FEE_BPS` / `_MAX_TOP_HOLDER_PCT` / `_MAX_TOP10_PCT` | `100` / `30` / `80` | Refuse a Token-2022 transfer fee above this, a token where one real wallet / the ten largest hold more than this percent of the supply (pool vaults and programs excluded; fail-open if the RPC cannot say) |
| `PAPER_EXTERNAL_MIN_SELLER_PCT` / `_MAX_BUY_SELL_RATIO` / `_MIN_TRADERS` / `_MAX_TRADES_PER_TRADER` / `_ACTIVITY_MIN_TRADES` | `5` / `10` / `25` / `50` / `100` | Honeypot and wash-trading signatures in GeckoTerminal's 24 h trade stats (sellers under 5% of buyers, buys over 10x sells, under 25 wallets, over 50 trades per wallet), judged only for pools with 100+ trades; `0` turns each off |
| `PAPER_EXTERNAL_BLOCK_IMPERSONATORS` | `1` | Refuse a token that reuses the name or ticker of a well-known one (BONK, WIF, USDC ...) under another mint |
| `PAPER_LIST_SUSTAIN_MIN` | `5` | A discovered pool is listed (any pool tradable) only after its real SOL stayed at or over the floor on every read for this long |
| `PAPER_EXTERNAL_MAX_DROP_PCT` / `PAPER_EXTERNAL_DROP_WINDOW_HOURS` | `80` / `6` | Real SOL down this much from its peak within the window = a rug (delisted as drained); also refuses coins whose 24 h price fell this much |
| `PAPER_EXTERNAL_MIN_POOL_AGE_HOURS` / `PAPER_EXTERNAL_MAX_TURNOVER` | `3` / `100` | Pools younger than this, or with 24 h volume over this many times their liquidity (GeckoTerminal figures, when known), are not admitted; `0` turns a check off |
| `PAPER_EXTERNAL_MAX` | `60` | Most discovered pools tracked (at most 200); pools named in `PAPER_EXTERNAL_POOLS` always count |
| `PAPER_EXTERNAL_ONDEMAND_MAX` | `100` | Coins added by search at once (0 turns "search any coin" off) |
| `PAPER_EXTERNAL_ONDEMAND_PER_WALLET_HOUR` | `5` | New coins one wallet may add per hour |

**RPC credit impact.** Each crank reads 3 accounts per pool (the pool account and its two vaults) in batched `getMultipleAccounts` calls of 30 pools (90 accounts, under the 99-key limit). At the new default of 60 pools that is 180 accounts and **2 calls per crank**: with a 15 s crank (`PAPER_CRANK_MS=15000`) 4 cranks a minute = **8 calls/min** (720 accounts/min, about 345,600 calls a month); with the default 5 s crank 24 calls/min (about 1.04 M a month). Every 30 pools cost one more call per crank, so 60 discovered + 100 on-demand pools is 6 calls per crank (24 calls/min at 15 s). A newly added pool costs 2 extra calls once (its static facts), and a resolve costs about 2 calls per candidate pool. The previous default of 50 pools was also 2 calls per crank, so the raise is free at the call level (more accounts per call, so check your provider's per-call payload pricing). To save credits keep `PAPER_CRANK_MS` at 15000 or more, lower `PAPER_EXTERNAL_MAX`, or set `PAPER_EXTERNAL_ONDEMAND_MAX=0`.

Warnings: this is a **simulation** and says so everywhere; real memecoin pools are thin and can be manipulated, so the paper results are a demand signal, not a prediction of live performance. Discovery adds pools but never removes one that has been added (a pool with open paper positions must not vanish); on-demand pools are the only ones evicted, and never while anyone is exposed. Tests: `test/paper-external.test.mjs`, `test/paper-venues.test.mjs` (decoders against SDK-made fixtures, price maths, trending, dex ids), `test/paper-resolve.test.mjs` (parser, resolve endpoint, caps, eviction) and the e2e "add any coin" tests (hand-built account buffers, no network).

#### Hyperliquid markets (BTC, ETH, SOL and liquid memecoins)

Paper traders can also trade **Hyperliquid's main perp markets**: BTC, ETH, SOL and the liquid memecoins listed there, next to the Ringside and external Solana markets (`hyperliquid.ts`). Simulation only: nothing is traded on Hyperliquid, no wallet signs anything, no account or key is involved. Market ids are `hl:<NAME>` (NAME is validated as `[A-Za-z0-9]{1,20}` at the parser and in the routes); the API marks them `hyperliquid: true` and `quote: "usd"`, and the ticket tags them "Hyperliquid" and says "Simulated on Hyperliquid's price; not a Ringside launch." They work on any `NETWORK` (they do not touch Solana) and need no SOL/USD price.

- **Data**: the prices come from Hyperliquid's public API (`POST https://api.hyperliquid.xyz/info {"type":"metaAndAssetCtxs"}`), **off-chain and trusted for paper only**: there is no on-chain proof as for the pool markets. One request per `PAPER_HL_POLL_MS` (default 5 s, made server-side with a 5 s timeout and a size cap) covers every market. The parser is written to the documented shape (a 2-element array: the meta `universe` and the asset contexts aligned with it by index, numbers as strings) and refuses anything else with a clear error; one malformed entry is skipped, not believed. Fixtures of that shape are in `test/paper-hyperliquid.test.mjs`; the real API was not reachable while this was built, so re-check the shape against a live answer before relying on it.
- **Listing**: BTC, ETH and SOL always, then the coins with the highest 24 h volume (`dayNtlVlm`) above `PAPER_HL_MIN_VOLUME_USD`, up to `PAPER_HL_MAX` in total; delisted coins are skipped. As with external markets, listings are added and never dropped. A coin Hyperliquid later marks `isDelisted` becomes reduce-only (closes work, opens are refused).
- **Units** (why the USD PnL is exact): the engine's PnL is `notional x (mark / entry - 1)`, with funding, caps and fees in USDC and leverage and liquidation as ratios, so it does not care what the price is quoted in. A Hyperliquid mark is therefore stored as **USD per coin in Q64** (`markPx << 64`, exact for the decimal string) and the market carries `quote: "usd"`. Nothing is converted through SOL/USD, so there is no SOL-price noise in a trade: a 10% move is exactly 10% of the size. Everything that shows a price reads the quote: API fields are `*Usd` (`priceUsd`, `entryUsd`, `markUsd`, `liquidationUsd`, `stopLossUsd`, `takeProfitUsd`, `fillUsd`, `limitUsd`; their `*Sol` twins are `null`), stop-loss, take-profit and limit prices are entered in USD, and PnL cards show USD prices ("USD per coin").
- **Price and TWAP**: spot is `markPx`. The mark is the service's own 300 s TWAP of its samples (the sampler shared with external markets, `twap.ts`). A market is `warming` (no new opens) until 300 s of samples exist, and warms up again after a failed request, an unparseable answer or a gap of more than 2 poll intervals; a quote older than 30 s is not served. A failing API never breaks the crank. The engine's +-15% band around the TWAP is unchanged.
- **Caps and leverage**: per-side OI cap = Hyperliquid's `openInterest` x `markPx` x `PAPER_HL_CAP_BPS_OF_OI` / 10,000 (default 10 bps = 0.1%), then times the balance scale (`capScale`) and `PAPER_CAP_MULT`, as for every market. It reaches the engine as `PriceView.capUsd` (the engine's other rules are unchanged: the gross side cap is still 2x this cap, an account may hold 20% of it, skew 25%). A paper-only majors tier 3 (`client/src/paper/tiers.ts`; the on-chain program has no such tier): up to 20x, 2.5% maintenance (half the 5% initial margin at 20x), 5 bps fee, 3% loss budget. Max leverage = min(20x, Hyperliquid's `maxLeverage`) (`PriceView.maxLeverage`), so BTC is 20x and a coin Hyperliquid caps at 3x is 3x.
- **Fees**: no creator, so the creator share goes to the LP vault (the `creatorFeesToLp` option of external markets).

| Variable | Default | Purpose |
| --- | --- | --- |
| `PAPER_HYPERLIQUID` | on | `0` turns Hyperliquid markets off (nothing is fetched, no `hl:` market exists) |
| `HL_API_URL` | `https://api.hyperliquid.xyz/info` | API endpoint (https; http only for localhost) |
| `PAPER_HL_POLL_MS` | `5000` | One request per interval (1000 to 600000); also the interval the warming and staleness rules count in |
| `PAPER_HL_MIN_VOLUME_USD` | `1000000` | 24 h notional volume a coin needs to be listed (BTC, ETH, SOL are always listed) |
| `PAPER_HL_MAX` | `30` | Most markets in total (3 to 200) |
| `PAPER_HL_CAP_BPS_OF_OI` | `10` | Per-side OI cap as basis points of Hyperliquid's open interest in USD (1 to 10000) |

`GET /paper/status` reports `hyperliquid` (poll health and per-market state). Tests: `test/paper-hyperliquid.test.mjs` (fixtures only, no network).

Tests: `test/paper-engine.test.mjs` (parity with the program), `test/paper-prices.test.mjs`, `test/paper-api.test.mjs` (temp DB, fake price source, no network).

### Gas sponsor (`client/src/sponsor.ts`)

Pays the network fee for app users who hold no SOL. The app builds a transaction with the sponsor as fee payer, the user signs, and the sponsor co-signs only if it passes the checks (program allowlist, no sponsor key in any instruction, compute and fee caps, per-user, per-wallet and global daily budgets, simulation) and then sends it. It never pays rent. Per-user budget is 0.005 SOL a day and the global default is 2 SOL a day. The account must be at least `SPONSOR_MIN_ACCOUNT_AGE_SEC` old.

Run: `RPC_URL=... SPONSOR_KEYPAIR_PATH=... SPONSOR_SESSION_SECRET=... node dist/sponsor.js`. `GET /health` is unauthenticated.

| Variable | Default | Required | Purpose |
| --- | --- | --- | --- |
| `RPC_URL` | none | yes | Solana RPC |
| `SPONSOR_KEYPAIR_PATH` | none | yes | Fee payer, a Solana CLI keypair file (`chmod 600`); contents are never logged |
| `SPONSOR_SESSION_SECRET` | falls back to `SESSION_SECRET` | yes, unless `SESSION_SECRET` is set (32+ bytes) | Verifies `sponsor`-audience tokens |
| `SESSION_SECRET` | none | no | Fallback for the above |
| `SPONSOR_ALLOW_ANON` | off | no | `1` runs with no authentication: devnet only, see above |
| `SPONSOR_PORT` | `8788` (`services.sh`: `8792`) | no | HTTP port |
| `SPONSOR_CORS_ORIGIN` | unset (warns) | no | The app's origin; `*` is allowed but warns |
| `TRUST_PROXY`, `TRUST_PROXY_HOPS` | off, `1` | no | Trust `X-Forwarded-For` through that many proxies |
| `SPONSOR_REDIS_URL` | unset | no | Shared limits across instances |
| `SPONSOR_STATE_FILE` | `sponsor-state.json` | no | Single-instance limits file, used when no Redis URL is set |
| `SPONSOR_DAILY_LAMPORTS` | `2000000000` | no | Global daily budget |
| `SPONSOR_MAX_FAILURES` | `3` | no | On-chain failures per hour before a block |
| `SPONSOR_FEE_WALLET`, `SPONSOR_FEE_LAMPORTS` | unset, `10000` | no | Require a fee-recovery transfer to this wallet of at least this many lamports; the amount applies only with a wallet |
| `SPONSOR_LOOKUP_TABLES` | off | no | `1` resolves address lookup tables |
| `SPONSOR_MIN_ACCOUNT_AGE_SEC` | `3600` | no | Minimum account age, from the token's `firstSeen` claim |
| `SPONSOR_DISABLED` | off | no | `1` kill switch, read on every request |

### Session tokens (`client/src/session.ts`)

A library, not a process. `createSessionToken` mints `v1.<payload>.<mac>`, an HMAC-SHA256 over `{sub, iat, exp, aud, firstSeen}`; `verifySessionToken` and `hmacSessionAuth` check the MAC in constant time, the expiry and the exact audience. Tokens are sent as `Authorization: Bearer`. The social backend mints them; the sponsor and copy service verify them. It reads no environment itself: the secret is passed in by each service.

| Variable | Default | Required | Purpose |
| --- | --- | --- | --- |
| `SESSION_SECRET` | none | yes, for social and copy (32+ bytes) | Read by `social/main.ts`, `copy/main.ts` and, as a fallback, `sponsor.ts` |
| `SPONSOR_SESSION_SECRET` | none | no | Sponsor-only override of `SESSION_SECRET` |

### Copy engine (`client/src/copy/main.ts`)

Turns a leader's indexed trade into one-tap copy intents for followers: it checks their settings and risk flags, then builds the unsigned transaction on the right venue (Pump.fun, Meteora, Jupiter, or Ringside perps) for the follower to sign. The indexer reports trades to `POST /ingest/trade`. Follower routes need a `copy` token; `GET /health` is unauthenticated.

Run (its own process, `127.0.0.1:8793`): `bash scripts/services.sh start indexer social copy`, or by hand `SESSION_SECRET=... COPY_INGEST_SECRET=... SOCIAL_INTERNAL_SECRET=... COPY_RPC_URL=... COPY_FEE_WALLET=... node dist/copy/main.js`. Start the indexer first (the copy process opens its database) and give the social service the same `SOCIAL_INTERNAL_SECRET`.

How it reaches the other two: the **social port** is HTTP to the social backend's loopback-only `/internal/copy/settings` and `/internal/copy/notify` routes (`copy/socialport.ts`), authenticated with `SOCIAL_INTERNAL_SECRET` (32+ bytes, different from `SESSION_SECRET`, never sent with CORS headers, a session token is not accepted). The copy process never opens the social database, so it cannot see nonces or revocations, and notifications still reach the live streams because the social process does the write. The **indexer** is its SQLite file (`INDEXER_DB`), opened read-only; the indexer runs in WAL mode, so the two processes do not block each other.

| Variable | Default | Required | Purpose |
| --- | --- | --- | --- |
| `SESSION_SECRET` | none | yes (32+ bytes) | Verifies `copy`-audience tokens |
| `COPY_INGEST_SECRET` | none | yes | Secret for `POST /ingest/trade` |
| `COPY_RPC_URL` | none | yes | Solana RPC for building and confirming |
| `COPY_FEE_WALLET` | none | yes | Receives the Pump.fun and Meteora trade fee |
| `SOCIAL_INTERNAL_SECRET` | none | yes (32+ bytes) | Shared with the social service; authenticates the copy process to its internal routes |
| `SOCIAL_INTERNAL_URL` | `http://127.0.0.1:$SOCIAL_PORT` (8791) | no | Social backend base URL; must be http on a loopback host |
| `INDEXER_DB` | `./indexer.db` | no | Indexer SQLite file, opened read-only; must already exist |
| `COPY_PORT` | `8793` | no | HTTP port |
| `COPY_HOST` | `127.0.0.1` | no | Bind address |
| `COPY_DB` | `copy.sqlite` | no | SQLite file |
| `COPY_CORS_ORIGIN` | unset | no | One exact origin; `*` is refused |
| `COPY_TRUST_PROXY` | off | no | `1` keys clients by the last `X-Forwarded-For` entry |
| `SPONSOR_ADDRESS` | unset | no | Gas sponsor address, used as fee payer when set |
| `JUPITER_API_KEY` | none | needed for Jupiter routes | See the Jupiter layer |
| `JUPITER_FEE_ACCOUNTS` | none | no (no fee without it) | Our fee token accounts by mint, JSON `{"<mint>":"<account>"}` or `mint:account,...`; at least wSOL and USDC. A swap whose pair has none is built with no platform fee |
| `RINGSIDE_COPY_PERPS` | off | no | `1` turns on perp copying (devnet only, see above) |
| `RINGSIDE_PERPS_IDL` | none | with perps | Path to `target/idl/ringside_perps.json` |
| `COPY_MIN_LEADER_LAMPORTS` | `50000000` | no | Smallest leader buy that is copied (0.05 SOL) |
| `COPY_MIN_LEADER_RATIO` | `0.5` | no | In fixed mode, the leader's trade must also be at least this fraction of the follower's copy size |
| `COPY_MAX_PRICE_DRIFT_BPS` | `1000` | no | Largest price move from the leader's fill before a build is refused |

### Trade layers (`client/src/trade/`)

Libraries, not processes: each builds quotes and unsigned instructions for the user to sign and hands them to the gas sponsor or the user's wallet. None signs with a server key. Run their tests with `cd client && npm test` (`jupiter.test.mjs`, `pumpfun.test.mjs`, `meteora.test.mjs`).

- **Jupiter** (`jupiter.ts`): Swap V2 `/build` (copy trading) and `/order` plus execute, Trigger V2 (price and DCA orders), Tokens V2 and Price V3 against `https://api.jup.ag`. Every returned transaction is decoded and refused unless the fee payer, programs, transfers and fees are expected (`checkTransaction`). Copy trading uses `buildSwap` (`GET /swap/v2/build`): Jupiter takes no fee there, ours is `platformFeeBps` (default 50, allowed 0 to 255) paid to a token account we own for a mint of the pair, chosen from `feeAccounts` (output mint first); no Referral Program account is needed. `buildSwap` compiles the returned instructions into an unsigned v0 transaction with our fee payer and blockhash, resolves lookup tables through our own RPC, and refuses it unless it passes `checkTransaction` and the platform fee goes only to our configured account (`checkPlatformFee`). `/order` with a referral fee (50 to 255 bps, Jupiter keeps 20%, no RFQ) is still supported but unused for copy trading.
- **Pump.fun** (`pumpfun.ts`): buys and sells on a live bonding curve, or on the coin's PumpSwap pool once it has graduated, with a 50 bps SOL fee to Ringside by default and 100 bps default slippage. SOL-quoted coins only.
- **Meteora** (`meteora.ts`): buys and sells on a Dynamic Bonding Curve (Bags, Believe, Jupiter Studio launches) using the SDK's offline quote, with the same fee model. Graduated pools, non-SOL quotes and transfer-hook mints are refused.

| Variable | Default | Required | Purpose |
| --- | --- | --- | --- |
| `JUPITER_API_KEY` | none | yes, for any Jupiter call (or pass `apiKey`) | Sent as `x-api-key`; without one calls fail with `no_api_key` |
| `JUPITER_FEE_ACCOUNTS` | none | no | `buildSwap` fee accounts by mint, JSON or `mint:account,...` (or pass `feeAccounts`); none for the pair means no fee |
| `JUPITER_REFERRAL_ACCOUNT` | none | no | `/order` only (`getOrder`), not used for copy trading: referral account (or pass `referralAccount`; `null` turns fees off) |

Pump.fun and Meteora read no environment variables: the RPC, fee wallet, `feeBps` and slippage are passed in by the caller (the copy service passes `COPY_RPC_URL` and `COPY_FEE_WALLET`).

### Perps module (`client/src/perps/`)

The shared Ringside perps client, used by the copy engine and the app: PDA derivation, tier and cap maths, account decoding from the IDL, the `request_order` builder for open, increase and close, and decoding of `PositionChanged` and `PositionClosed` events from logs. A library with no process of its own; it needs `target/idl/ringside_perps.json` and reads no environment variables (the copy service passes the IDL path from `RINGSIDE_PERPS_IDL`). Test: `node --test test/perps.test.mjs` after a build.

## Key design choices

- **Quanto contracts.** PnL = notional × (mark / entry − 1). The mark is the token's SOL price; PnL is paid in USDC. No external oracle is needed for a token that exists nowhere else.
- **Mark = 5-minute TWAP, clamped to ±15% per window** — the curve's TWAP before graduation, Raydium's observation TWAP after. Graduation restarts the band at the curve's final price, which the pool opens at exactly. The mark never uses the pool's live price: until the pool has a full TWAP window of observations the market stays priced at the curve's final price and refuses new opens (closes work), and vault balances are read net of the pool's accrued fees.
- **Worst-of fills.** Opening pays the worse of mark and spot; closing gets the worse too. Liquidation uses the mark alone. Every order carries a non-zero acceptable price (the app offers 1% slippage by default, 5% at most) and is never filled after its 150-slot expiry: the keeper's fill instead refunds it.
- **OI cap = 1.5% of the SOL behind the price** (the on-chain default is 1%; `init-mainnet.ts` sets 1.5%) (virtual curve SOL, or pool SOL after graduation), the vault's net exposure capped at 25% of that. Set from the real-data replay: at 2% a patient attacker pumping a quiet curve roughly breaks even. Each side may hold up to **2x the cap** (`GROSS_CAP_MULT`), because the vault only carries the imbalance: in the replay (`sim/gross_check.py`, `sim/results-gross.json`) that doubled fees with unchanged tail losses, while 3x worsened the worst case under heavy one-sided demand.
- **Risk budget per market** (0.25% of LP value at Tier 0, 1% at Tier 1). Past it the market goes reduce-only and keepers ADL profitable positions; ADL mode ends once net trader profit is back under 80% of the budget (reduce-only stays until the admin lifts it). The market's insurance (10% of fees, liquidation leftovers) is applied to net trader profit after every settlement, so LPs bear a payout only after it is used up.
- **LP exits.** Withdrawals wait 24 h, then can be completed for 24 h, and pay the lower of the share price at request and at completion. Share conversions carry a virtual offset (1e3 shares, 1 USDC unit), and deposits are refused while shares exist with no assets behind them.
- **Pause.** The vault admin's `set_paused` stops new or larger positions and LP deposits; closes, liquidations, ADL, withdrawals and cranks keep working.
- **SOL/USD only sizes caps.** It comes from Pyth: fully verified, at most 120 s old (`SOL_PRICE_MAX_AGE`, the vault's limit; the keeper refreshes well inside it), confidence within 2%.
- **Graduation is permissionless and cannot be pre-empted.** Anyone can call `migrate` and `graduate_market`. The pool is created at a PDA of the launch program (`[raydium_pool, mint]`) that signs Raydium's `initialize`, so creating Raydium's canonical pool first does not block it; perps stores the pool in the market at `graduate_market` and checks every Raydium account against it. Markets that graduated earlier keep the canonical pool.
- **Fee caps, fixed recipients (launch program).** `set_fees` and `initialize_global` refuse a launch fee above 0.5 SOL or a graduation fee above 2 SOL (0.1 SOL with the `devnet` feature), and never above 10% of what a curve raises, so the pool is always funded; `migrate` clamps a stored fee to the same bound. Mainnet uses 0.02 SOL and 1.5 SOL, devnet 0.05 SOL. The trade fee rates (0.5% protocol, 0.3% creator, 0.2% insurance) and both recipients are set once at `initialize_global` (total capped at 5%) and have no setter: the recipients must be the treasury / multisig from the start (`init-mainnet.ts` refuses the deployer key and the system address). `migration_authority` is stored but unused; it grants no power. Changing any of these needs a program upgrade, which the multisig controls.
- **Graduation reserve.** `migrate` keeps 0.2 SOL (`POOL_CREATION_RESERVE`) out of the raised SOL for Raydium's create-pool fee (0.15 SOL today, read from Raydium's AmmConfig) plus about 0.045 SOL of rent; whatever is left is swept to the fee recipient. If Raydium raises the fee so that fee + 0.05 SOL (`RAYDIUM_RENT_ALLOWANCE`) no longer fits, `migrate` fails up front with `PoolReserveTooSmall` and moves nothing. The fix is a program upgrade that raises `POOL_CREATION_RESERVE`; curves that already sold out stay migratable afterwards.
- **Positions are public, and Rings funding is not unlinkable yet.** The intent was for Rings to break the link between a trader's identity wallet and their trading account. With the current SDK the link is in the deposit itself, so that is disabled until a ring-program redesign.

## Lessons from devnet (kept here so they aren't relearned)

- The SBF runtime checks lamport sums across the accounts of each CPI: an account whose lamports a program changes by hand must ride along on the next CPI. The system program accepts extra accounts; the token program does not.
- SBF gives each function a 4 KB stack frame and only warns at build time when one overflows. An 8-byte overflow in Anchor's account loading corrupted an account pointer at runtime. Keep big accounts boxed or out of `try_accounts`, and keep `upgrade.sh`'s stack check.
- Pyth's Hermes needs an API key since Aug 2026; devnet's sponsored SOL/USD feed updates in bursts.
