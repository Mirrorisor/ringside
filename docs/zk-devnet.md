# ZK private perps: devnet pilot runbook

A devnet-only pilot of private positions (`programs/ringside_zk_perps`, client in `client/src/zk` and `client/app/private`). Eight markets (Part 3): SOL, BTC and ETH, whose marks are Hyperliquid mid prices, and five memecoins, whose marks are the paper app's TWAP of mainnet pools; every mark is posted by Ringside's bot (authority-set). Nothing here touches mainnet, the paper app's defaults, or real money.

Proofs are BLS12-381 from the BLS12-381 switch on. **To upgrade an already deployed pilot, drain it first: follow `docs/zk-bls12381-cutover.md`.** Accounts that are not `Done` cannot be settled after the switch.

**Hard rules**

- Never put a seed phrase or private key in a doc, a command line, a chat, git, or a Docker image. Keypairs are files outside the repo; commands only ever name their paths.
- The pilot program id is a fresh keypair used for devnet only. Never reuse a mainnet program key, and never deploy with a mainnet wallet.
- The proving keys are DEV keys (rule in step 3).

## Roles and keys

| Key | Where it lives | What it is for |
|-----|----------------|----------------|
| Program keypair | founder's laptop, `~/zk-devnet/program-keypair.json` | its public key is the program id; used once at first deploy |
| Deploy wallet | founder's laptop, devnet only (`~/zk-devnet/deploy-wallet.json`) | pays for deploy, is the upgrade authority, and co-signs every new market (`init_market` refuses any other key) |
| Pilot authority | laptop (init), copied to the droplet as `/opt/ringside/zk-keeper.json` | market authority, mint authority, keeper and mark-bot signer. Devnet only, holds only free devnet tokens |

Create the keys with `solana-keygen new --no-bip39-passphrase -o <path>` (it prints a seed phrase to your terminal only: do not copy it anywhere; these keys are disposable and have no value).

## Pilot parameters (market 1)

Defined in `client/src/zk/pilot-params.ts` (one source for the init script and this table), equal to `zk/spec/test-params.json`, which the Rust tests check against `validate_params`. Slots are about 400 ms.

| Parameter | Value | Why |
|-----------|-------|-----|
| price source | Authority | the only source a devnet build allows; mark-bot posts Hyperliquid SOL mid |
| max_mark_age_slots | 150 (~60 s) | three mark-bot periods; the bot also re-sends an unchanged price every 40 s so a flat market never goes stale |
| rate_per_hour / max_rate_per_hour | 0 / 100,000,000 | funding off for the pilot; the ceiling fixes the proofs' headroom (Fmax 2.4e9 for 24 h) |
| range_lifetime_secs | 86,400 (24 h) | the page refreshes a range before it has 2 h left |
| range_widths_bps | 1500 / 2500 / 4000 | 15/25/40% half-widths. The page offers only the leverage the open circuit accepts (entry anywhere in the 1% band, both range edges, funding headroom), with a 10% maintenance margin: long 4.0x / 2.9x / 2.1x and short 3.5x / 2.5x / 1.7x at 15% / 25% / 40% (max_lev 5 is not reached at any width) |
| grace_slots | 300 (~2 min) | rides out a mark-bot hiccup before a keeper may forfeit |
| fill_delay_slots | 10 (~4 s) | request and fill cannot be the same instant, so the public band cannot be picked with hindsight. In practice a fill also waits for the next mark after the request: up to ~20 s |
| open_window_slots | 300 (~2 min) | a pending open not filled by then is refunded |
| claim_window_secs / settle_window_secs | 7 d / 30 d | time to claim after close / to settle before the LP sweep |
| band_bps | 100 | public price band at request: mark -/+ 1% |
| maint_bps / max_lev | 1000 / 5 | 10% maintenance, 5x market limit (the page's per-width cap above is lower). Memecoin markets (max_lev 3, band 2%): long 3.0x / 2.9x / 2.1x and short 3.0x / 2.4x / 1.7x |
| tiers | 100 / 1,000 / 10,000 USDC | collateral tiers (public) |
| max_notional | 50,000 USDC | top tier x 5x |
| max_payout_mult | 10 | a position is paid at most 10x its tier |
| open / close fee, keeper reward | 1 / 0.5 / 1 USDC | fees below the smallest tier; keeper reward at most the open fee, and a forfeit pays at most the fee the position paid |
| forfeit_penalty_bps | 1000 | 10% |
| min_private_positions | 5 | threshold for the program's "private enough" event |
| oi_insurance_mult_bps | 50,000 | OI cap: sum(tiers) x 5 <= LP x 5. The payout reserve (sum(tiers) x 10 <= LP) binds first, so LP capital L supports L/10 of aggregate collateral |
| refresh_slack_secs | 120 | a refresh proof may lag the funding index by 2 min of the max rate |
| LP seed (script default) | 1,000,000 USDC | supports 100,000 USDC of aggregate collateral at max payout (ten 10,000 tiers) |

Change them later with `set_params` (the price source cannot change; the program re-checks the LP reserve).

## Steps

### 1. Fresh devnet program key; set the id

On the founder's laptop, on a local deploy branch (do not merge it into `zk-design`: tests and the local validator use the dev key in `target/deploy`):

```bash
mkdir -p ~/zk-devnet && cd ~/zk-devnet
solana-keygen new --no-bip39-passphrase -o program-keypair.json
solana-keygen new --no-bip39-passphrase -o deploy-wallet.json
solana-keygen new --no-bip39-passphrase -o authority.json
ID=$(solana address -k program-keypair.json); echo "$ID"
```

Put `$ID` in these places in the repo (`git checkout -b zk-devnet-deploy` first):

- `programs/ringside_zk_perps/src/lib.rs`: `declare_id!("<ID>")`
- `Anchor.toml`: `ringside_zk_perps` under `[programs.devnet]`
- `client/src/programids.ts` does not list the zk program: the page and tools take the id from `VITE_ZK_PROGRAM_ID` / `--program`, so there is nothing to edit there.

### 2. Build with the devnet feature

```bash
cd <repo>
( . scripts/sbf-common.sh && require_sbf_toolchain && sbf_build -p ringside_zk_perps -- --features devnet && require_sbpfv3 target/deploy/ringside_zk_perps.so )
```

Do not use a plain `anchor build` here: it produces an SBPFv0 binary, which devnet refuses to deploy or upgrade (SIMD-0500). `sbf_build` (from `scripts/sbf-common.sh`) is `anchor build --no-idl` with `--arch v3 --tools-version v1.57` passed to `cargo build-sbf`, and `require_sbpfv3` stops unless the ELF reports SBPFv3 (`e_flags` 3). Run it in the parentheses (a subshell) so a failed check does not close your terminal. It needs Solana CLI 4.3.0 or later; `require_sbf_toolchain` stops if it is older, and prints how to install it. With `avm`, do not run `anchor` yourself: avm's `anchor` also switches the Solana version on every call. `sbf_build` runs the version `Anchor.toml` pins straight from `~/.avm/bin`, and fails if the Solana version changed during the build.

Only a `--features devnet` build can use the Authority price source (`set_mark`); a mainnet build refuses it in `validate_params`.

### 3. DEV proving keys (rule, Ruling R1)

The `zk/build/*_final.zkey` files must be the ones that produced `programs/ringside_zk_perps/src/vk.rs`. They are not in git: copy the kept files (the folder `circuit-freeze-v1`, proof version 1) into `zk/build/` after `sha256sum -c SHA256SUMS` in that folder. **Do not run `npm run setup:dev` to get them**: it makes new random keys, and every proof made with those fails on chain. Check before deploying (uses the same zkeys and the `.so` you just built, at the id it declares; needs the local validator tooling):

```bash
cd client && ZK_LOCALNET_PROGRAM_ID=$ID npm run test:zk-int
cd .. && sha256sum zk/build/open_final.zkey zk/build/refresh_final.zkey zk/build/settle_final.zkey > ~/zk-devnet/zkeys.sha256
```

Keep `zkeys.sha256`; after copying to the droplet (step 8) compare with `sha256sum /opt/ringside/zk-pilot/zk/*_final.zkey`.

### 4. Deploy to devnet

```bash
# Every command names the cluster itself (--url devnet): do NOT run `solana config set --url devnet`, which would change the global CLI config that
# your other (mainnet) scripts also read.
solana airdrop 5 ~/zk-devnet/deploy-wallet.json --url devnet   # or use a devnet faucet; repeat if rate limited
# A named buffer: a deploy that stops halfway can be run again as it is, and no seed phrase is printed.
[ -f ~/zk-devnet/buffer.json ] || solana-keygen new --no-bip39-passphrase --silent -o ~/zk-devnet/buffer.json
# Checks that this build, vk.rs and the local keys match. Deploy only on READY.
(cd client && npm run build && node scripts/zk-cutover-check.mjs --rpc https://api.devnet.solana.com --program "$ID" --so ../target/deploy/ringside_zk_perps.so --allow-new) && \
solana program deploy target/deploy/ringside_zk_perps.so \
  --program-id ~/zk-devnet/program-keypair.json \
  --buffer ~/zk-devnet/buffer.json \
  --keypair ~/zk-devnet/deploy-wallet.json --url devnet
solana program show "$ID" --url devnet
```

`--keypair` is the devnet deploy wallet created above, never a mainnet key. **The command above is for the first deploy only.** To upgrade a deployed program (the deploy wallet is the upgrade authority), use the script. When the verifying keys change (or it cannot tell), it refuses while any account is not `Done` or the chain cannot be read; when they do not, it says so and goes ahead (`docs/zk-bls12381-cutover.md`):

```bash
bash scripts/zk-upgrade.sh --program "$ID" --keypair ~/zk-devnet/deploy-wallet.json
```

**Launch curves.** A zk build from this tree reads a launch curve at its current size only, and only for a market priced from a perps market (`PerpsMarket`), which it cannot create. So a first deploy needs no resized curves. An upgrade does, unless every `ZkMarket` of the deployed program was read and none uses that source (`client/scripts/zk-curve-size-check.mjs --zk-program <id>`, which `zk-upgrade.sh` runs; a program with no market, or one it cannot read, is refused). `devnet.sh` always asks for current curves, because its `anchor deploy` upgrades the launch program too. `bash scripts/upgrade.sh` upgrades the launch program and resizes them.

### 5. Devnet USDC-like mint

The pilot authority is the mint authority, so it can top up testers.

```bash
AUTH=~/zk-devnet/authority.json
solana airdrop 5 $AUTH --url devnet
spl-token create-token --decimals 6 --fee-payer $AUTH --mint-authority $AUTH --url devnet   # prints the mint address
MINT=<the printed mint address>
spl-token create-account $MINT --owner $AUTH --fee-payer $AUTH --url devnet
AUTH_USDC=<the token account address printed by create-account>
spl-token mint $MINT 2000000 $AUTH_USDC --mint-authority $AUTH --fee-payer $AUTH --url devnet   # 2,000,000 to the authority: LP seed + tester top-ups
```

If you lose that address: `spl-token address --token $MINT --owner <AUTHORITY_PUBKEY> --verbose --url devnet` prints it (as "Associated token address").

### 6. Initialise the market

```bash
cd client && npm ci && npm run build   # tsc -> dist
node scripts/zk-devnet-init.mjs --rpc https://api.devnet.solana.com --program $ID \
  --keypair ~/zk-devnet/authority.json --admin-keypair ~/zk-devnet/deploy-wallet.json --mint $MINT --lp-amount 1000000
```

Flags: `--rpc`, `--program`, `--keypair` (authority; refused if inside the repo), `--admin-keypair` (the program's upgrade authority, here the deploy wallet; it only co-signs `init_market`; default `--keypair`; refused if inside the repo), `--mint`, `--lp-amount` (whole USDC, default 1,000,000), optional `--idl`. It creates market 1 with the parameters above, deposits the LP seed, and prints the market address, vault and the parameters read back from chain. It is idempotent: an existing market is not re-initialised (a market with no LP yet only gets the deposit). It prints no secrets.

Only the program's upgrade authority can create a market: `init_market` must be co-signed by the key the program's ProgramData names, so nobody else can take a market id between your deploy and this step. The script checks this before sending and stops with "only the program's upgrade authority ... may create a market" if `--admin-keypair` is not that key. Programs deployed before this check existed must be upgraded first (the "Upgrade" section below) before any new market is created.

**If market 1 already exists and is not yours** (possible only on a program deployed before that check), the script refuses with "exists with another authority" or "another mint". Do not use it. Pick another id and use it everywhere: add `--market-id 2` here, set `ZK_MARKET=2` in `zk.env` (step 7) and `VITE_ZK_MARKET=2` in step 8. The script prints the market address and the matching `ZK_MARKETS` line; keep them for "Turning on the social ZK routes".

### 7. Keeper and mark-bot on the droplet (separate compose service)

The service `zk-keeper` is in the compose profile `zk`: nothing starts it unless you ask, and the paper app is unaffected. On the droplet:

```bash
# the authority keypair, from the laptop, to a path OUTSIDE the repo
scp ~/zk-devnet/authority.json root@<droplet>:/opt/ringside/zk-keeper.json
ssh root@<droplet> 'chown 1000:1000 /opt/ringside/zk-keeper.json && chmod 400 /opt/ringside/zk-keeper.json'
```

(The file must exist before the service starts, or Docker creates a directory in its place. The faucet key is the same: the compose file mounts `/opt/ringside/zk-faucet.json` into the separate `zk-faucet` service on every start of it, whether or not `ZK_FAUCET=1`, so that file must exist before `zk-faucet` is ever started (see "Tester faucet" below, and P3.5). The keeper alone never mounts it, so this step does not need it. The faucet is optional; its key file is not, once you start `zk-faucet`.) Put the ZK settings in their own file, `/opt/ringside/ringside/deploy/zk.env` (start from `zk.env.example`; it is git-ignored). **Never add ZK settings to `deploy/.env`**: that file is read by the paper app's services, and a ZK setting that goes wrong there must not be able to touch them. Only the `zk` profile service (and caddy, for `ZK_CONNECT_SRC`) reads `zk.env`; the compose file needs Docker Compose 2.24 or newer for the optional `env_file` it uses (the droplet's `setup.sh` installs a current one).

```
ZK_RPC_URL=https://api.devnet.solana.com      # treat as a secret if it carries an API key (the page's copy of it is public: step 8)
ZK_PROGRAM_ID=<ID>
ZK_MARKET_SOURCES=1:hl:SOL    # id:hl:COIN (SOL, BTC, ETH) or id:paper:<mint>, comma separated; e.g. 1:hl:SOL,2:hl:BTC,3:hl:ETH,4:paper:<mint>. A check source goes after a `|`: 1:hl:SOL|pyth:<feedId> (see "Two-source agreement" below)
#ZK_PAPER_URL=http://social:8791   # default; the paper service on the compose network (needed only for paper: sources)
#ZK_INTERVAL_SECS=10               # default
```

The keeper serves every market id in `ZK_MARKET_SOURCES` with **one `getProgramAccounts` scan per pass** (grouped by market) and posts all due marks in **one batched `set_mark` transaction** (split if it would exceed the transaction size). Marks are `round(usd x 2^64)` for every market; a paper (memecoin) market's USD price comes from the paper service's `markQ64` and the Hyperliquid SOL mid, and is posted only while the paper quote is under 30 s old. If the paper service is down or a mint is missing, only that market's mark is skipped. A market whose authority is not the keeper key, or whose price source is not Authority, is excluded and logged once. An older `zk.env` with only `ZK_MARKET=1` still works (it runs `--market 1 --mark-bot`, the same as `ZK_MARKET_SOURCES=1:hl:SOL`). Flags for running by hand: `--sources <list>` (or env `ZK_MARKET_SOURCES`), `--interval 10`.

#### Two-source agreement (audit OC-04)

On the pilot the keeper key is the mark authority, so one bad or manipulated price source must not be able to move a market's mark. Each `hl` or `paper` entry may therefore name a **check source**, and the mark-bot posts that market only while the two prices agree.

Syntax: `id:kind:value|kind:value[~bps]`.

- Primary kinds are the existing ones (`hl`, `paper`). Check kinds are `pyth` (a Pyth feed id, `0x` and 64 hex digits, read from Hermes) and `jup` (a mint, read from Jupiter Price V3).
- `pyth` checks need `PYTH_API_KEY` (and optionally `HERMES_URL`), `jup` checks need `JUPITER_API_KEY`. Put both in **`deploy/zk-keeper.env`**, which only the zk-keeper service reads (zk-faucet and caddy also load `zk.env`, so keys left there reach those containers too, the public faucet's and the proxy's). The file is optional; to migrate a droplet that has the key in `zk.env`: `cd /opt/ringside/ringside/deploy && grep -E '^(PYTH_API_KEY|JUPITER_API_KEY|HERMES_URL)=' zk.env >> zk-keeper.env && sed -i -E '/^(PYTH_API_KEY|JUPITER_API_KEY|HERMES_URL)=/d' zk.env && chmod 600 zk-keeper.env`, then `docker compose --profile zk up -d zk-keeper zk-faucet`. The keeper refuses to start if a configured check kind has no key.
- `fixed:` entries (wind-downs) and `pyth:` primaries take no check source: they are operator-set or read on chain.
- The two agree when `|primary / check - 1|` is at most the market's maximum deviation: **2%** for an `hl` primary, **5%** for a `paper` primary. Override it per entry with a `~bps` suffix of whole basis points, 1 to 1000 (hl/pyth) / 2000 (paper), for example `1:hl:SOL|pyth:<feedId>~300` (3%). `~bps` without a check source is an error. There is no env var for it.
- A check is `pyth` or `jup` only. `hl` is not a check kind (it is the same venue as an `hl` primary, and a memecoin compared with a major is never meaningful), and neither is `paper` (a paper USD price is the paper quote times the Hyperliquid SOL mid). So `1:hl:SOL|hl:BTC` and `4:paper:<mint>|hl:SOL` are rejected. A `jup` check on a `paper` primary must be a different source from the paper quote only where Jupiter routes through other pools.
- Examples: `1:hl:SOL|pyth:0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d`, `4:paper:<mint>|jup:<mint>`.

Recommended pairs for the 8 pilot markets:

| Market | Primary | Check |
|--------|---------|-------|
| 1 SOL | `hl:SOL` | `pyth:0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d` (SOL/USD, the feed the repo already uses) |
| 2 BTC | `hl:BTC` | `pyth:0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43` (BTC/USD) |
| 3 ETH | `hl:ETH` | `pyth:0xff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace` (ETH/USD) |
| 4 to 8 memecoins | `paper:<mint>` | `jup:<mint>` (Jupiter's price for the same mint; independent of the paper engine's quote only where Jupiter routes through other pools than the paper engine reads) |

```
ZK_MARKET_SOURCES=1:hl:SOL|pyth:0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d,2:hl:BTC|pyth:0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43,3:hl:ETH|pyth:0xff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace,4:paper:<M1>|jup:<M1>,5:paper:<M2>|jup:<M2>,...
```

and in `deploy/zk-keeper.env` (keeper only):

```
PYTH_API_KEY=<key>
JUPITER_API_KEY=<key>
```

On a thin coin whose only liquidity is the pool the paper engine already reads, `jup` is not independent of it and is a weaker check than SOL, BTC or ETH have. The on-chain move bound (1% per slot, 20% per update) still limits what any single post can do.

**On disagreement the keeper fails closed.** If the check source is missing, errors, is stale (a Pyth publish older than 30 s or one whose confidence interval is over 2% of its price, the program's own rule; a paper quote 30 s or older), or its price differs from the primary by more than the maximum deviation, that market is not posted this tick. Other markets are unaffected. The heartbeat does not re-post the old value while the sources disagree, so the market's mark on chain simply stops moving. Once it is older than the market's `max_mark_age_slots`, the program refuses to use it: `fill_open` and `fill_close` error (a pending open is refunded in full after its stale deadline, four mark-ages past the earliest fill slot) and `forfeit` errors, because each reads the mark through the freshness check. A frozen mark therefore pauses fills and forfeits for that market, which is the safe direction: nobody can be filled or forfeited at a price the second source does not back. Posting resumes by itself when the sources agree again. After a freeze the on-chain move bound still applies: the bot posts intermediate values, stepping from the old mark toward the agreed target (up to 20% per update), until it reaches it.

The keeper logs one line per market when its state changes (disagree, check source unavailable, agree again), carrying only the two prices and the deviation, not every tick. The mark-bot's `agreement()` (and the `agreement` field of each tick's result) holds each checked market's current state; the keeper has no HTTP status endpoint, so the log lines are what an operator sees.

Then:

```bash
cd /opt/ringside/ringside/deploy
docker compose --profile zk up -d --build zk-keeper
docker compose logs -f zk-keeper      # expect: "keeper up: N markets [...] + mark-bot (devnet, N sources)", "mark-bot: set_mark ok (N markets, 1 tx)" every ~20 s
```

The keypair is mounted read-only at `/run/zk/keeper.json`; it is never in git or in the image. The container has no ports, a read-only root, and logs only short account ids. The mark-bot reads Hyperliquid mids in one request (`ZK_HL_API_URL` overrides the endpoint; https only). `deploy/update.sh` does not touch the keeper (add `--profile zk` yourself when you want it rebuilt).

**Tester faucet (off unless `ZK_FAUCET=1`, but its key file must exist on every Part 3 start: see P3.5).** Set `ZK_FAUCET=1` in `zk.env` to serve `/zk-faucet/claim` and `/zk-faucet/status` from the `zk-faucet` container, its own service next to the keeper, so the public faucet never shares a process with the authority key (port 8792 on the compose network only; Caddy proxies `/zk-faucet/*`, and answers 502 there while the `zk` profile is off; the faucet reads the client address from `X-Forwarded-For` only when the TCP peer is Caddy, set by `FAUCET_TRUSTED_PROXY: caddy` in the compose file, and ignores the header from any other container; it stores only an HMAC of the address under a random salt that is replaced every UTC day, never the address itself; accepted residual risk: anyone who can read the claims file during the current UTC day can reverse that day's hashes by trying addresses, since the day's salt sits in the same file). It pays 1,000 test USDC + 0.05 SOL per wallet per UTC day (2 per IP, 50 per day overall) after a wallet-signed claim: the signature is base64 of the ed25519 signature over `Ringside devnet faucet v1\nwallet: <base58>\nday: <YYYY-MM-DD UTC>`. It needs its own funded keypair, a different key from the authority, copied the same way and **before** the first start (otherwise Docker creates a directory there, and the faucet logs why it cannot start and waits; the keeper is not affected). The faucet refuses a key that is any listed market's authority:

```bash
scp ~/zk-devnet/faucet.json root@<droplet>:/opt/ringside/zk-faucet.json
ssh root@<droplet> 'chown 1000:1000 /opt/ringside/zk-faucet.json && chmod 400 /opt/ringside/zk-faucet.json'
```

Fund its wallet with devnet SOL and test USDC in the markets' mint (its own token account, `spl-token create-account` / transfer from the authority). Claims are kept in the `zk-faucet-data` volume; a payout is recorded as pending before it is sent, and after a crash the faucet checks the chain for that exact transaction before anything is sent again. Start it with `docker compose --profile zk up -d --build zk-keeper zk-faucet`; `docker compose logs zk-faucet` shows `faucet up on :8792`, `faucet off` when `ZK_FAUCET` is not `1`, or one line saying why it did not start (it tries again every minute). The key is mounted read-only into `zk-faucet` only, never into `zk-keeper`, and neither its path nor its bytes are logged.

### 8. Build and serve the page at `/private`

Run `zk:artifacts` before `vite build`, and copy both outputs together: the page records a hash of each proving file when it is built, and asks the user to reload rather than use any other file. The page is built only with `VITE_ZK_PILOT=1`, and that build fails if the six proving files are not there (`VITE_ZK_ALLOW_NO_PROVING=1` builds a page that cannot prove, for tests); without `VITE_ZK_PILOT` `private.html` is not an entry and no zk or proving files are in the output (the default and the paper-only production build are unchanged). Build on the laptop, where `zk/build` exists:

```bash
cd client
npm run zk:artifacts       # copies wasm + zkeys from zk/build to app/public/zk (the DEV keys of step 3)
VITE_PAPER_ONLY=1 VITE_ZK_PILOT=1 VITE_NETWORK=mainnet VITE_RINGSIDE_DOMAIN=app.ringsideperps.com \
VITE_ZK_PROGRAM_ID=$ID VITE_ZK_RPC=https://api.devnet.solana.com VITE_ZK_MARKET=1 VITE_ZK_AUTHORITY=<AUTHORITY_PUBKEY> npx vite build
rsync -a dist-app/private.html dist-app/zk dist-app/assets root@<droplet>:/opt/ringside/zk-pilot/
```

The `VITE_*` values are inlined into the built files under `assets/` at build time, so the copy on the droplet carries whatever the laptop's shell and `client/.env` had when you built: check them first (`VITE_ZK_PROGRAM_ID`, `VITE_ZK_RPC`, `VITE_ZK_MARKET`, `VITE_ZK_AUTHORITY`, and that `VITE_ZK_SOCIAL` is what you want), and rebuild if you change one. `VITE_ZK_AUTHORITY` is the pilot authority's public key (`solana-keygen pubkey ~/zk-devnet/authority.json`): with it set, the page opens new positions only on markets that key runs, and shows "not run by Ringside's key" on any other (existing positions there can still be refreshed, closed and settled). It is optional, but leave it out only for a local test. `VITE_ZK_RPC` is public (it is in the browser bundle): use the public devnet RPC or a key restricted to your domain. If it is not `api.devnet.solana.com`, set `ZK_CONNECT_SRC` in `zk.env` to its https and wss origins and `docker compose up -d caddy`. Then compare the zkeys: `sha256sum /opt/ringside/zk-pilot/zk/*_final.zkey` against `zkeys.sha256`.

The page offers new positions only on markets the social service lists (`/social/zk/markets`): an emptied `ZK_MARKETS`, or a service that is down, leaves existing positions manageable and shows no open form. **If the social ZK routes are not turned on, build with `VITE_ZK_SOCIAL=off`**, or no open form shows.

`VITE_RINGSIDE_DOMAIN` pins the website name that the unlock message and the view-key message carry (wallets show it and warn when it does not match the page). **It must never change while any position is open:** the position keys come from a signature over that text, so a different domain gives different keys and locks you out of those positions. Set it to the production host, and make sure it equals the social service's `SOCIAL_DOMAIN`, and that `ZK_CLUSTER` there (default `devnet`; only `devnet` or `mainnet` are accepted) matches the page's cluster. Without it the page falls back to its own host, for local development only. If the page is served from a host other than the pinned one, it shows a warning and signs nothing.

Caddy serves `/private` from `/opt/ringside/zk-pilot` (mounted at `/srv/zk-pilot`) only when `private.html` exists there; nothing needs a restart, and until then every path answers exactly as before. The page gets its own CSP (WebAssembly, workers, the RPC origin).

**Before the site is reloaded with a changed `deploy/Caddyfile`, `caddy validate` must pass on the server** (the commands are in `deploy/README.md`, above "Check that it works"). Then check that a proving key is sent compressed: `curl -sI -H 'Accept-Encoding: gzip' https://<app domain>/zk/open_final.zkey` shows `Content-Encoding: gzip`.

### 9. Verify

- The page and the program are the same build. The market extension on chain must have the size the page's IDL gives it, 1744 bytes: `solana account <ext address> -u devnet` shows `Length: 1744 (0x6d0) bytes` (the address is `["zkmktext", market]` of the program in `VITE_ZK_PROGRAM_ID`). The page reads this for the listed markets before it reads anything else. If an extension has another size, it says that the page and the program don't match and nothing new can be opened or set up; positions it can read can still be closed, settled or reclaimed. If there is no such account, or it can't be read, only opens on that market are held back, and it is read again on the next poll.
- `https://<app domain>/private` shows the banner "This is a devnet pilot...". Open the browser console and check for Content-Security-Policy violations (the CSP is untested against a real build until this step; if wasm or the RPC is blocked, fix `deploy/Caddyfile` or `ZK_CONNECT_SRC`).
- Connect a devnet wallet and give it test USDC: `spl-token create-account $MINT --owner <wallet address> --fee-payer $AUTH --url devnet`, then `spl-token mint $MINT 1000 <the token account it printed> --mint-authority $AUTH --fee-payer $AUTH --url devnet`. Sign in and open the smallest tier. A fill takes up to ~20 s (it needs a mark newer than the request).
- `docker compose logs zk-keeper` shows `fillOpen`.

### Turning on the social ZK routes (optional)

The public feed, the "Show PnL" toggle and theses are served by the main `social` service, which has the `/zk` routes **off** unless you ask for them. It never fails to start because of them: with any ZK problem (a typo, a missing IDL, an unreachable RPC) it logs one line, `zk disabled: could not start the ZK routes (<step>)`, leaves only `/zk` off, and every paper and social route works as before.

1. Copy `deploy/zk-social.env.example` to `deploy/zk-social.env` (git-ignored; not `.env`) and fill in `ZK_PROGRAM_ID`, `ZK_RPC_URL` and `ZK_MARKETS=<market address>:SOL` (the init script prints the market address; for another market id use the address it prints). `ZK_MARKETS` is the only list of markets the server accepts: an account of any other market (anyone can create markets on the program) is refused and never listed, and the coin label comes from this list.
2. `docker compose up -d social`, then `docker compose logs social | grep -i zk`: no `zk disabled` line means the routes are on. `curl -s https://<app domain>/social/zk/public` answers `{"positions":[],"theses":[]}` (when off it answers 404).
3. To turn them off again: delete `deploy/zk-social.env` and `docker compose up -d social`. Public reveals already stored stay in the database (they are permanent by design).

`SOCIAL_DOMAIN` (in `deploy/.env`, default `APP_DOMAIN`) must equal the host that serves `/private`: the page signs the social sign-in only if the text names its own `location.host`, so a different `SOCIAL_DOMAIN` makes social sign-in fail on the page. The server lower-cases it and drops a default `:443`, as browsers do.

The social image carries the program IDL (`/target/idl/ringside_zk_perps.json`), so no extra file is needed.

### Hermes proxy (traders post Pyth fills)

On a Pyth-priced market a request is filled by posting the one historical Pyth update that follows it. Hermes, which keeps that history, needs `PYTH_API_KEY`, so the page asks this site's `/hermes/*` and the `zk-hermes-proxy` service adds the key. The key never reaches the browser. It is all off unless the page is built with `VITE_ZK_HERMES_PROXY=1`. The page then offers "Fill it now" on a pending open or close that nobody has filled: the trader's wallet posts the update (Wormhole proof, Pyth receiver), fills, and closes the two temporary accounts. The keeper still posts and fills as before; if the proxy is down, the page says the keeper will fill. Defending running grace clocks, and forfeiting, remain the keeper's job. If the page and the program do not match, this fill is offered only as a way out: for a pending close, or for an open past its window (which is refunded, or closes at once). If the clean-up does not happen (tab closed, prompt declined, a late transaction), the page notes the two public addresses in that browser's storage and offers "Recover temporary rent" on the next visit.

The proxy serves one Hermes endpoint (the price update at a time, no older than 30 days) for the configured feeds only, passes on only the signed update, and bounds reply size and time (3 s upstream). Limits per minute: 12 requests per client (an IPv6 /64 is one client), 60 upstream requests per IPv6 /48 or IPv4 /24, and 600 upstream requests in all; past half of the 600, an IPv6 /32 or IPv4 /24 that already had 3 is held back. Refused and cached requests use none of the upstream counts. At most 16 requests wait on Hermes at once: 2 per client, 4 per /48 or /24, and the last 4 only for a /32 or /24 with none. These keep a few networks from taking everything, not many. Past updates are kept for 30 seconds. It serves only requests that come through Caddy.

It is not part of the `zk` profile: it starts only when named with its own profile, `zk-hermes`.

It reads `zk-hermes.env` only. Without `ZK_HERMES_FEEDS` there it serves the pilot's SOL, BTC and ETH feeds; for a Pyth-priced market on another feed, set `ZK_HERMES_FEEDS` (every feed to serve) and restart the proxy.

**[droplet]** create its env file. **The key must be one of its own, not the keeper's:** the page's quota is shared by its visitors, and the keeper needs its own to keep filling and defending. (The command prompts for the key, so it stays out of the shell history.)

```bash
cd /opt/ringside/ringside/deploy && read -rsp 'Hermes API key: ' K && echo && (umask 077 && printf 'PYTH_API_KEY=%s\n' "$K" > zk-hermes.env); unset K
```

Then build and start it. `caddy` is rebuilt too, because the `/hermes/*` route is baked into its image:

```bash
cd /opt/ringside/ringside/deploy && docker compose --profile zk-hermes up -d --build zk-hermes-proxy caddy
docker compose logs zk-hermes-proxy      # expect: "hermes proxy up on :8794: 3 feed(s)"
```

The page calls `/hermes` on its own origin, so the pilot CSP and `ZK_CONNECT_SRC` stay as they are. **[laptop]** add `VITE_ZK_HERMES_PROXY=1` to the page build, then build and copy it as in step 8. To turn the feature off, run `docker compose stop zk-hermes-proxy`, build the page without the setting and copy it again; a browser that still has temporary rent to recover gets the button back only in a build that has the setting.

Each fill transaction carries its own compute limit: for the signature check 25,000 units per signature in the update plus 40,000, 60,000 for the receiver's post, and for the fill the largest measured use plus 15%.

## Part 3: more coins and the faucet

Part 3 adds markets 2 to 8 (BTC and ETH from Hyperliquid, five memecoins from the paper service) and a tester faucet. Markets 2-3 use the `major` tier (the SOL pilot's parameters) and markets 4-8 the `memecoin` tier (max_lev 3, band 2%, 10% maintenance, widths 15/25/40% with the page's caps long 3.0x / 2.9x / 2.1x and short 3.0x / 2.4x / 1.7x, tiers 50 / 100 / 1,000 USDC, close fee 0.25, max notional 3,000 USDC). Everything is devnet. Each command below is ONE line (paste it whole) and says which machine it runs on: **[laptop]** is WSL on the founder's Windows laptop (user `glyde`, repo `~/ringside-zk`, devnet keys only in `~/zk-devnet/`); **[droplet]** is the server (`/opt/ringside`). Placeholders in `<ANGLE BRACKETS>` are yours to fill; nothing here contains a key. `<ID>` is the pilot program id (the one printed by `solana address -k ~/zk-devnet/program-keypair.json`) and `<MINT>` is the test-USDC mint of step 5; use the same two values as for market 1.

### P3.1 Pick 5 coins (and get the founder's confirmation)

**[droplet]** list the top candidates by 24 h volume x liquidity from the paper service (public fields only):

```bash
cd /opt/ringside/ringside/deploy && docker compose exec -T social node dist/paper/cli/zk-pick-coins-cli.js --top 10
```

It prints rank, symbol, liquidity, 24 h volume, pool age (`n/a` when the paper view has none) and the mint. **Stop here and send the table to the founder.** Nothing is created until they confirm exactly 5 coins. Note the 5 mints and a short label for each (letters, digits, `.`, `_`, `-`, at most 16 characters).

### P3.2 Fetch history and calibrate

**[droplet]** fetch 72 h of 1-minute candles for the confirmed mints (about 6 minutes; the free GeckoTerminal tier is rate limited):

```bash
cd /opt/ringside/ringside/deploy && docker compose exec -T social node dist/paper/cli/memecoin-fetch-cli.js --mint <M1>,<M2>,<M3>,<M4>,<M5> --hours 72 --out /data/backtest/memecoins.json
```

**[droplet]** calibrate (maintenance margin, range widths and grace per coin, tested against the backtest at the maximum leverage the circuit allows):

```bash
cd /opt/ringside/ringside/deploy && docker compose exec -T social node dist/paper/cli/zk-calibrate-cli.js --in /data/backtest/memecoins.json --mints <M1>,<M2>,<M3>,<M4>,<M5> > /tmp/calib.txt
```

**[laptop]** copy it over and read it (the table per coin, then one JSON line per coin at the end):

```bash
scp root@<droplet>:/tmp/calib.txt ~/zk-devnet/calib.txt && cat ~/zk-devnet/calib.txt
```

- **A coin whose line says `"params":null` (with a `reason`; or "no candidate within 0.50%") is too volatile for the pilot's safety target. Do not create a market for it: pick another coin (back to P3.1, and fetch/calibrate again).**
- "no history, default tier" means the mint was not in the fetched data: fetch it again or choose another coin.

**[laptop]** keep each coin's own line as its params file (one command per coin; the line is `{"mint": ..., "params": {...}}`, and `--params-file` takes it as is: `maxLev` in it is already a whole number, the circuit's fractional cap floored, which is only more conservative):

```bash
grep '^{"mint":"<M1>"' ~/zk-devnet/calib.txt > ~/zk-devnet/params-<LABEL1>.json
```

### P3.3 Create markets 2-8

**[laptop]** make sure the authority holds enough test USDC first. The LP seeds are 1,000,000 per major and 300,000 per memecoin, so markets 2-8 need 3,500,000, and the faucet (P3.5) needs more. Mint 5,000,000 to the authority's token account (it already exists from step 5):

```bash
spl-token mint <MINT> 5000000 <AUTHORITY_USDC_ACCOUNT> --mint-authority ~/zk-devnet/authority.json --fee-payer ~/zk-devnet/authority.json --url devnet
```

`<AUTHORITY_USDC_ACCOUNT>` is the authority's token account for `<MINT>`: `spl-token address --token <MINT> --owner <AUTHORITY_PUBKEY> --verbose --url devnet` prints it as "Associated token address" (without the recipient argument, `spl-token mint` pays the default keypair's account, not necessarily the authority's).

**[laptop]** if the program was deployed before `init_market` checked for the upgrade authority, upgrade it first (the "Upgrade" section below). Then build once and create BTC and ETH (major tier, defaults: LP 1,000,000 each); every run needs `--admin-keypair ~/zk-devnet/deploy-wallet.json`:

```bash
cd ~/ringside-zk/client && npm ci && npm run build
```

```bash
cd ~/ringside-zk/client && node scripts/zk-devnet-init.mjs --rpc https://api.devnet.solana.com --program <ID> --keypair ~/zk-devnet/authority.json --admin-keypair ~/zk-devnet/deploy-wallet.json --mint <MINT> --market-id 2 --tier major --coin BTC
```

```bash
cd ~/ringside-zk/client && node scripts/zk-devnet-init.mjs --rpc https://api.devnet.solana.com --program <ID> --keypair ~/zk-devnet/authority.json --admin-keypair ~/zk-devnet/deploy-wallet.json --mint <MINT> --market-id 3 --tier major --coin ETH
```

**[laptop]** then one command per memecoin, market ids 4 to 8 (memecoin tier, LP default 300,000):

```bash
cd ~/ringside-zk/client && node scripts/zk-devnet-init.mjs --rpc https://api.devnet.solana.com --program <ID> --keypair ~/zk-devnet/authority.json --admin-keypair ~/zk-devnet/deploy-wallet.json --mint <MINT> --market-id 4 --tier memecoin --params-file ~/zk-devnet/params-<LABEL4>.json --coin <LABEL4>
```

Flags added in Part 3: `--market-id` (default 1), `--tier major|memecoin` (default major only for SOL, BTC and ETH; required for any other `--coin`), `--params-file <json>` (a bare params object or a calibrator line; overrides the tier's fields; checked against the program's rules before anything is sent), `--lp-amount` (default 1,000,000 major / 300,000 memecoin), `--coin <LABEL>` (the label in the printed `ZK_MARKETS` line, default `SOL`; 1-16 of letters, digits, `.`, `_`, `-`). Each run is idempotent, and prints the market address and a `social env` line like `ZK_MARKETS=<market address>:<LABEL>`. **Write down all of them (ids 1 to 8):** they go in P3.6. The script also refuses an id that someone else already created ("exists with another authority"); use another id and keep the mapping consistent everywhere.

(P3.4, the LP seed, is part of each init run above: it deposits the tier's LP once, when the market has none. If it stops with "holds ... need ...", mint more USDC as shown above and run the same command again.)

### P3.5 The faucet wallet

The faucet pays from its **own** key, never the authority's. The compose file mounts `/opt/ringside/zk-faucet.json` into `zk-faucet` **unconditionally**, whether or not `ZK_FAUCET=1` is set. So the file must exist before ANY start or rebuild of `zk-faucet` (P3.7 included), not just before enabling the faucet; if it is missing Docker creates a directory in its place, and the faucet cannot start. Do all of this first, and only then set `ZK_FAUCET=1`.

**[droplet]** recovery, if a faucet start already happened without the file (Docker made a directory there); run it before copying the key (it refuses to delete anything that is not an empty directory):

```bash
[ -d /opt/ringside/zk-faucet.json ] && rmdir /opt/ringside/zk-faucet.json; ls -l /opt/ringside/zk-faucet.json
```

**[laptop]** create the key (it prints a seed phrase to your terminal only; do not copy it anywhere, the key has no value) and note its address:

```bash
solana-keygen new --no-bip39-passphrase -o ~/zk-devnet/faucet.json && solana address -k ~/zk-devnet/faucet.json
```

**[laptop]** fund it with devnet SOL (0.05 SOL per claim, up to 2.5 SOL a day, plus a little rent for each new recipient's token account; 5 SOL lasts about two days at full use):

```bash
solana transfer <FAUCET_ADDRESS> 5 --from ~/zk-devnet/authority.json --fee-payer ~/zk-devnet/authority.json --url devnet --allow-unfunded-recipient
```

**[laptop]** create the faucet's test-USDC token account, and fund it (1,000 USDC per claim, up to 50,000 a day; 200,000 is four days at full use). The create command prints the token account address; use it as `<FAUCET_USDC_ACCOUNT>`:

```bash
spl-token create-account <MINT> --owner <FAUCET_ADDRESS> --fee-payer ~/zk-devnet/authority.json --url devnet
```

```bash
spl-token mint <MINT> 200000 <FAUCET_USDC_ACCOUNT> --mint-authority ~/zk-devnet/authority.json --fee-payer ~/zk-devnet/authority.json --url devnet
```

**[laptop]** copy the key to the droplet at a path outside the repo:

```bash
scp ~/zk-devnet/faucet.json root@<droplet>:/opt/ringside/zk-faucet.json
```

**[droplet]** lock it down exactly like `zk-keeper.json`:

```bash
chown 1000:1000 /opt/ringside/zk-faucet.json && chmod 400 /opt/ringside/zk-faucet.json
```

**Refill** later, whenever `/zk-faucet/status` shows `faucetUsdc` or `faucetSol` running low. **[laptop]** USDC (the first of the two) and SOL:

```bash
spl-token mint <MINT> 200000 <FAUCET_USDC_ACCOUNT> --mint-authority ~/zk-devnet/authority.json --fee-payer ~/zk-devnet/authority.json --url devnet
```

```bash
solana transfer <FAUCET_ADDRESS> 5 --from ~/zk-devnet/authority.json --fee-payer ~/zk-devnet/authority.json --url devnet
```

If the authority is low on devnet SOL: `solana airdrop 2 ~/zk-devnet/authority.json --url devnet` (rate limited; repeat later). An empty faucet answers testers with a clear error and does not send anything.

### P3.6 Set the environment variables

**[droplet]** edit `/opt/ringside/ringside/deploy/zk.env` (the keeper; never `deploy/.env`):

```
ZK_MARKET_SOURCES=1:hl:SOL|pyth:0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d,2:hl:BTC|pyth:0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43,3:hl:ETH|pyth:0xff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace,4:paper:<M1>|jup:<M1>,5:paper:<M2>|jup:<M2>,6:paper:<M3>|jup:<M3>,7:paper:<M4>|jup:<M4>,8:paper:<M5>|jup:<M5>
ZK_FAUCET=1
```

**[droplet]** edit `/opt/ringside/ringside/deploy/zk-social.env` (the social routes; this is the only list of markets the server accepts, and the label comes from it; use the exact addresses the init runs printed):

```
ZK_MARKETS=<ADDR1>:SOL,<ADDR2>:BTC,<ADDR3>:ETH,<ADDR4>:<LABEL4>,<ADDR5>:<LABEL5>,<ADDR6>:<LABEL6>,<ADDR7>:<LABEL7>,<ADDR8>:<LABEL8>
```

Every variable Part 3 added or changed:

| Variable | File | Meaning |
|----------|------|---------|
| `ZK_MARKET_SOURCES` | `zk.env` | `id:hl:COIN` (Hyperliquid SOL, BTC or ETH), `id:paper:<mint>`, or `id:fixed:<usd>` (a held price, for winding a market down; e.g. `4:fixed:0.0031`), comma separated; an `hl` or `paper` entry may add a check source, `id:hl:BTC|pyth:<feedId>` or `id:paper:<mint>|jup:<mint>[~bps]` (the keeper posts only while they agree; see Two-source agreement); the keeper serves exactly these ids. If unset, the old `ZK_MARKET=1` form still runs market 1 with the SOL mark |
| `PYTH_API_KEY`, `JUPITER_API_KEY` | `zk-keeper.env` | needed by `pyth:` and `jup:` check sources respectively; the keeper refuses to start without the key a configured check kind needs |
| `ZK_INTERVAL_SECS` | `zk.env` | seconds between keeper passes (one program scan each); the default changed from 5 to 10 (compose file and `keeper-cli --interval`). An older `zk.env` that sets it keeps its own value |
| `ZK_PAPER_URL` | `zk.env` | the paper service as the keeper reaches it; default `http://social:8791` (leave unset). Also the default for `zk-pick-coins-cli` |
| `ZK_MARKETS` | `zk-social.env` | `<market address>:<COIN>` list for the social `/zk/markets` route and the page's market list |
| `ZK_FAUCET` | `zk.env` | `1` turns the faucet on (in its own service, `zk-faucet`; off otherwise). The keeper ignores it |
| `ZK_FAUCET_MINT` | `zk.env` | optional; the faucet's test-USDC mint, default the markets' mint |
| `ZK_FAUCET_KEYPAIR`, `ZK_FAUCET_CLAIMS`, `ZK_FAUCET_PORT` | `zk.env` | optional; defaults `/run/zk/faucet.json`, `/data/zk-faucet/claims.json`, `8792`. The compose file mounts the key and the claims volume at those paths: leave them alone |
| `VITE_ZK_FAUCET` | laptop, at page build time | where the page's faucet card talks to; default `<origin>/zk-faucet` (what Caddy proxies); `off` hides the card |
| `VITE_ZK_OLD_PAGE` | laptop, at page build time | `1` adds a link to `/private-old/`, the page of the program used before a restart (docs/zk-bls12381-cutover.md, path B); unset (default), no link |
| `VITE_ZK_WATCHTOWER` | laptop, at page build time | `1` makes the page warn before an open the watchtower could not cover (docs/watchtower.md); unset (default), the page says nothing about it |
| `VITE_ZK_HERMES_PROXY` | laptop, at page build time (shell or `client/.env`) | `1` offers "Fill it now" on Pyth markets through this site's `/hermes` proxy (see "Hermes proxy"); unset (default) or any other value, the page offers no Pyth fill and asks the proxy nothing |
| `VITE_ZK_PASSKEY_RP_ID` | laptop, at page build time | `app.ringsideperps.com` (the one passkey domain, a constant in `client/src/zk/setup.ts`; it can never change once anyone has enrolled) or `localhost` for a local test. Unset, `off` (default) or any other value: passkeys are off. They are also off on a host outside that domain, on another host than `VITE_RINGSIDE_DOMAIN`, and on mainnet. With passkeys off a wallet that has a keyring still sees it, can unlock with its recovery code or wallet signature, and opens nothing |
| `VITE_ZK_PASSKEY_SETUP` | laptop, at page build time | `off` stops new set-ups and moves; unlocking and managing keyrings keep working. Use this, not switching passkeys off, to hold back passkeys once anyone has a keyring: a build with passkeys off cannot settle a position that only a passkey opens. An agent kit key (`client/src/agent`) has its own keys and no recovery code: give an agent its own wallet |
| `VITE_ZK_AUTHORITY` | laptop, at page build time | the pilot authority's public key; the page opens new positions only on markets it runs (unset: no check) |

### P3.7 Rebuild the keeper and the page

The keeper sets up its reward token account for a market created after it started on its next pass, so it needs no restart for new markets. The faucet key file of P3.5 must already be on the droplet (the compose file mounts it on every `zk-faucet` start). **[droplet]** (first get the Part 3 commits onto the droplet's deploy branch the same way as Parts 1 and 2):

```bash
cd /opt/ringside/ringside/deploy && docker compose --profile zk up -d --build zk-keeper zk-faucet
```

**[droplet]** the social service (the `/zk/markets` route and `ZK_MARKETS`):

```bash
cd /opt/ringside/ringside/deploy && docker compose up -d --build social
```

**[laptop]** build the page, as in step 8 (the `VITE_*` values are baked in; add `VITE_ZK_FAUCET=off` only if you want no faucet card; the page reads its market list from `/social/zk/markets`, and `VITE_ZK_MARKET=1` is only the fallback):

```bash
cd ~/ringside-zk/client && npm run zk:artifacts && VITE_PAPER_ONLY=1 VITE_ZK_PILOT=1 VITE_NETWORK=mainnet VITE_RINGSIDE_DOMAIN=app.ringsideperps.com VITE_ZK_PROGRAM_ID=<ID> VITE_ZK_RPC=https://api.devnet.solana.com VITE_ZK_MARKET=1 VITE_ZK_AUTHORITY=<AUTHORITY_PUBKEY> npx vite build
```

**[laptop]** copy it to the droplet:

```bash
cd ~/ringside-zk/client && rsync -a dist-app/private.html dist-app/zk dist-app/assets root@<droplet>:/opt/ringside/zk-pilot/
```

### P3.8 Verify

**[droplet]** the market list has all 8 markets with the right labels:

```bash
curl -s https://<app domain>/social/zk/markets
```

**[droplet]** the faucet is up and funded (`remainingToday` 50, and `faucetUsdc` / `faucetSol` non-null):

```bash
curl -s https://<app domain>/zk-faucet/status
```

**[droplet]** the keeper serves 8 markets and posts marks, and the faucet started (`faucet up on :8792`, no "why it did not start" line):

```bash
cd /opt/ringside/ringside/deploy && docker compose logs --tail 60 zk-keeper zk-faucet
```

Expect `keeper up: 8 markets`, and `mark-bot: set_mark ok (8 markets, 1 tx)` about every 10-20 s. A market whose price is skipped (paper service down, mint missing, quote older than 30 s) is logged and the others keep posting. A market whose authority is not the keeper key, or whose price source is not Authority, is logged once and excluded.

Then open `https://<app domain>/private`, pick a coin in the market list, claim from the faucet with a fresh wallet, and open the smallest tier.

### Dead-market policy

If a memecoin's price source dies (no fresh price for about 24 h, delisted pool, paper market gone), the market cannot simply be abandoned. The program needs a **fresh** mark for every exit: `fill_close` requires a fresh mark that is newer than the close request, `forfeit` requires a fresh mark and a grace period observed continuously, and `sweep_unclaimed` only handles positions that are already Closed or Forfeited. A position nobody closes stays locked in the market. One `set_mark` is therefore not enough (it goes stale after `max_mark_age_slots`, about 60 s). The wind-down holds a price instead, with the keeper source `fixed:<usd>`, which the keeper re-posts like any other source (on change or at the heartbeat), so the mark never goes stale:

1. **Announce a close deadline** to the testers (for example 48 h out). Nothing on chain is needed for this.
2. **Delist and hold the price.** **[droplet]** in `zk-social.env`, remove the coin's `<ADDR>:<LABEL>` from `ZK_MARKETS` (the page stops offering the market, so no new opens from the page), then `docker compose up -d social`. In `zk.env`, change its entry in `ZK_MARKET_SOURCES` to the last good price, for example `4:paper:<mint>` becomes `4:fixed:<last good usd>`, then `docker compose --profile zk up -d zk-keeper`. Delisting only hides the market in the page: `request_open` has no window check, so someone calling the program directly could still open while a fresh mark exists. Such an open is filled at the held price, and its range then lives for `range_lifetime` (24 h) from that fill.
3. **Keep it held, and keep the keeper serving it, until `liable_accounts` on the market account is 0.** Hold, do not time it. While the held mark is fresh, an open that reaches the program directly is still filled (delisting and `close-opens` only narrow that), and a position whose owner keeps refreshing it never expires, so the hold, and with it the fresh mark that still allows opens, can last 30 days or more: a Closed position can be settled for `settle_window_secs` (30 days) and only then does `sweep_unclaimed` move it to the LP; a Forfeited one can be claimed for 7 days. A position nobody refreshes needs at least `range_lifetime` (24 h) plus the grace (150 or 300 slots as calibrated, 1 to 2 min) after the last possible open before its range expires, so "25 h after step 2" is only the earliest that unrefreshed ranges can start to be forfeited, not a time to stop. With a fresh held mark: owners' close requests are filled (`fill_close`); ranges that were not refreshed expire, count as out of range, and the keeper starts their grace clock and then forfeits them (`mark_out_of_range`, `forfeit`); owners settle or claim. The held price is a made-up exit price, which is acceptable on devnet and is why the announcement matters.
4. **Remove it from `ZK_MARKET_SOURCES` only when `liable_accounts` is 0** (every account Done). `open_accounts` is not enough: it counts only Open and PendingClose accounts, while Closed, Forfeited and pending accounts still hold escrow. Closed positions can be settled for 30 days and forfeited ones claimed for 7 days; after those windows the keeper's `sweep_unclaimed` moves the rest to the LP, and the keeper only does that for markets it serves. Read `liable_accounts` on the market account before removing the source.

Two optional tools, **[laptop]**, both through `client/scripts/zk-market-admin.mjs` with the authority key. Each needs `--market-id` AND `--address <market address>` (it must equal the market of that id: every market shares one authority, so a mistyped id would otherwise hit a live market), prints the id, address and current mark, and sends nothing if the read fails.

- `final-mark` posts `set_mark` at `<USD>`. The program bounds every `set_mark` (at most 1% of the stored mark per slot since the previous one, and at most 20% per update; no change at all in the slot of the previous one), so a price within 20% of the current mark is one post, and `--force` toward a farther price walks there in several bounded posts, waiting 20 slots (about 8 s) between them. It is only a one-off correction: use it when the keeper is stopped (or its feed is dead and you are not holding a price) and you need to push one mark, for example to let a single `fill_close` through or to fix a bad mark. It does not replace the held price of step 2. It refuses a price more than 20% away from the current mark (more than one `set_mark` may move), and refuses while the current mark is still fresh (something is posting it), unless you add `--force`. The keeper's mark-bot steps toward a far price the same way, so after a long outage the on-chain mark catches up over several ticks.

```bash
cd ~/ringside-zk/client && node scripts/zk-market-admin.mjs final-mark --rpc https://api.devnet.solana.com --program <ID> --keypair ~/zk-devnet/authority.json --market-id <MARKET_ID> --address <MARKET_ADDRESS> --usd <USD>
```

- `close-opens` sets `open_window_slots` to 1 (the smallest the program accepts); every other parameter is re-sent exactly as read from chain. **It does not block `request_open`**, and it does not freeze anything: it only shortens the fill window. It also bumps `params_version` (every `set_params` does), so a pending open request, whose proof was made under the old version, is never opened: `fill_open` refunds it. The refund depends on timing. If the fill lands inside the shortened window (or no fresh mark arrives before the stale deadline) the opener gets everything back, collateral and open fee. If the fill lands after `window_end` (`earliest + open_window_slots`, so one slot after the fill delay), which is the usual case because the keeper fills tens of slots after the request, only the collateral is refunded and the open fee goes to insurance (`programs/ringside_zk_perps/src/lib.rs`, `fill_open`). Use it only after delisting (step 2), to clear out pending opens, and tell testers that a pending open may lose its open fee.

```bash
cd ~/ringside-zk/client && node scripts/zk-market-admin.mjs close-opens --rpc https://api.devnet.solana.com --program <ID> --keypair ~/zk-devnet/authority.json --market-id <MARKET_ID> --address <MARKET_ADDRESS>
```

Both are covered by the local end-to-end test below.

### Local end-to-end test (Part 3)

**[laptop]** the multi-market, faucet and market-admin end-to-end test runs on a local validator. It needs a `solana-test-validator` 4.3.0 or later on `PATH` (older runtimes lack the BLS12-381 syscalls, so no proof can verify) and the devnet-feature SBPFv3 build of step 2:

```bash
cd ~/ringside-zk/client && npm run test:zk-int-multi
```

## Upgrade: deterministic fills, claims and insurance (market extension)

**Drain first: follow `docs/zk-bls12381-cutover.md`.** The build that adds the per-market extension account (`ZkMarketExt`: the mark ring, insurance and sweep state) is also the build that switches to BLS12-381 proofs. Accounts that are not `Done` cannot be settled after the switch. There is one order, given in full with its commands in that runbook:

1. Block new opens on chain, before announcing anything: `zk-market-admin.mjs block-opens` for every market, with the deployed build's IDL.
2. Announce a deadline and delist the markets; keep the old page and keeper up.
3. Wait until every account is `Done`.
4. Copy the kept proving files and build the SBPFv3 program, page, keeper and social images from one commit (`require_sbpfv3` must pass).
5. Take the page down, stop the keeper, run `zk-cutover-check.mjs`.
6. Upgrade with `scripts/zk-upgrade.sh`.
7. Straight away, `zk-market-admin.mjs init-ext --all`.
8. Start the new keeper, social service and page together, then `zk-market-admin.mjs restore-tiers`.
9. Open, refresh, close and settle the smallest tier.

If waiting for the drain is not acceptable, deploy to a fresh program id instead (path B there).

**The new keeper's settings.** In `deploy/zk-keeper.env`:
- `PYTH_API_KEY` is required when any market is Pyth-priced: the keeper refuses to start without it, because Pyth fills, the in-range defence and forfeits all need Hermes' history. Without Hermes the keeper fills, defends and forfeits nothing on a Pyth market.
- `ZK_RESOLVE_STUCK=1` is recommended for the pilot (the keeper holds the authority key). It lets the keeper end a request whose fill price can no longer be shown on chain, about a day after its window. On Authority markets `resolve_stuck_open` works only once the mark ring wrapped past the request (or the request predates the extension) and returns the collateral, with the open fee going to insurance; before that, `fill_open` ends the request. On Pyth markets it returns the whole tier. Requests that `fill_open` refunds still get the whole tier back.
- Watch the log for `alert` lines: a pending open still unfilled a minute past its window (repeated hourly), or a Pyth forfeit the keeper held back because Hermes could not be checked.

**Posted Pyth accounts.** The keeper closes every Pyth update account it posts, also when the transaction that used it fails, and with `PYTH_API_KEY` set it closes any left over (for example after a crash) at startup and every hour. To do it by hand, without running a pass:
```bash
cd /opt/ringside/ringside/deploy && docker compose --profile zk run --rm zk-keeper sh -c 'exec node dist/zk/keeper-cli.js --rpc "$ZK_RPC_URL" --program "$ZK_PROGRAM_ID" --keypair /run/zk/keeper.json --pyth-cleanup'
```
It closes only receiver accounts whose write authority is the keeper key, logs each, and exits.

After the upgrade:
- An old page fails closed on `request_open` rather than misbehaving.
- Running grace clocks get `NotInRange` from `observe_in_range` until they restart, and the forfeit ring check starts with an empty ring, so a clock started before the extension resets rather than forfeits.
- Existing insurance stays where it is; it can be swept only through `propose-sweep` and `execute-sweep` after the delay (1 hour on the devnet build), within the window that follows. `repay` is a permissionless crank that the keeper also runs.
- Claim accounts appear only when a refund cannot go to the owner's USDC account.
- **Rollback:** only before anyone opens a position on the new build (`docs/zk-bls12381-cutover.md`, "Rollback"). The old binary reads the same layouts and ignores extension and claim accounts, but claim balances can only be withdrawn by a build that has `withdraw_claim`, so keep one.
- `scripts/zk-devnet-init.mjs` now creates the extension of a market it initialises (or finds without one), and the local end-to-end test creates it too.

## Known limitations of the pilot

- **The pilot shares the app's origin.** The page (snarkjs, circomlibjs and Anchor in its bundle) runs on the paper app's origin (`https://<app domain>/private`), so a compromised pilot dependency could read the paper app's browser storage and session on that origin. Acceptable for a short devnet pilot; a separate subdomain would remove the exposure and is the better setup before anything bigger. Caddy sends the pilot its own stricter CSP on its paths only.
- **The sign-in message is static.** Your private keys come from your wallet's signature over one fixed message (it names the site, but has no rotation counter), so anyone who tricks you into signing that exact text on another site gets the keys for every position of that wallet on this program, past and future, and there is no way to rotate them. The wallet shows the requesting site, so check it. **Use a fresh wallet for the pilot**, never a wallet that holds anything else. This is the wallet sign-in; where the passkey card is on (it is off unless the build sets `VITE_ZK_PASSKEY_RP_ID`, the passkey domain, and the page is served from that domain or a subdomain of it, for example `VITE_ZK_PASSKEY_RP_ID=app.ringsideperps.com` on app.ringsideperps.com; devnet only), a new wallet can use a passkey and a recovery code instead, and the optional wallet way in on the keyring signs a Sign In With Solana text that names the site, which Phantom refuses to sign for another site (Backpack and Solflare are not checked yet).
- **Replacing a keyring's keys protects only what comes after.** "Replace my keys" (passkey card) makes a new key, recovery code and sealing; positions opened before stay on the previous key until they close, and whoever had the old keys can still read them. It doesn't help if the wallet itself is compromised. A kept wallet-signature way in is signed anew, so an earlier signature does not open it, but a wallet that does not check the site could sign the new text for a look-alike. It is refused while the keyring still holds a previous key or a trading session is live.
- **Only Ringside's own code may be served on app.ringsideperps.com or any host under it.** Passkeys belong to that host (the RP ID), so any page there can ask a user's passkey for the secret that opens their keyring: the pilot, and also the paper app and everything else on that origin, third-party scripts included. The root site (ringsideperps.com) and its other subdomains cannot use these passkeys, so they are outside that trust. Whoever controls the domain's DNS is inside it, since they can repoint the app's host or add one under it.
- **Wallets that sign differently each time cannot be used.** The page asks the wallet to sign twice at sign-in and refuses to enable private trading if the two signatures differ (some threshold and embedded wallets do this), because the keys would change at every sign-in. Use Phantom, Backpack or Solflare. With the passkey card on, such a wallet with no positions yet is pointed to passkey set-up instead, which doesn't need the wallet to sign the same way twice; it still can't add the wallet signature as a way in.
- **An upgrade that changes the proof system ends open positions at their collateral.** After it, the program accepts no proof for a position opened before it. Such a position can only be refunded: its owner gets the collateral back, with no profit and no loss (a request that was never filled gets its open fee back too, and a forfeited position still pays its recorded penalty). A profit that was not settled before the upgrade is not paid. The operator, who is also the LP in this pilot, chooses the date. The rule is that new opens are blocked and the date is announced first, and that the upgrade waits until every position is closed. **Close and settle before the announced date.** If you have a position that can only be refunded, take the refund at once: waiting gains nothing.
- Public positions are permanent, and once public anyone can compute the PnL, including after close. The "Show PnL" toggle only controls whether Ringside displays it.
- **Memecoin marks are movable and admin-controlled (Part 3).** A memecoin market's mark is the paper app's TWAP of mainnet pool prices, posted on chain by Ringside's bot with the authority key, so the admin controls it and it is not an oracle. Anyone willing to spend real money in a thin mainnet pool can move the underlying price, and with it the mark (up to 15% per TWAP window, more if sustained). Paper-app trades do not move it. On devnet only test USDC is at stake; this is not acceptable for real money.
- **The faucet makes Sybil wallets cheap (Part 3).** Any number of fresh wallets can claim, one claim each per day. The caps (2 per IP per day, with an IPv6 address counted by its /64, and 50 claims per day overall) bound the damage, not prevent it.
- **The faucet stores who claimed (Part 3).** For 7 days it keeps each claimant's wallet address, IP key (the IPv4 address or IPv6 /64) and day in the `zk-faucet-data` volume. Positions on chain were already linked to the wallet that opened them; side and size stay private.
- **The page is whatever the operator uploaded (OC-16).** Caddy serves `/private` and the pilot files from `/opt/ringside/zk-pilot`, which the operator fills by hand (step 8). Nothing lets a visitor check that the served JavaScript is the reviewed build: the scripts carry no integrity attribute, no reproducible-build hash of the page is published, and there is no signed release. The pilot's CSP allows `connect-src 'self'`, so code served from this origin can send data back to it, including keys held in the page. Pilot users trust the operator to serve the reviewed build. The zkey comparison in step 8 checks the proving keys, not the page code. Publishing build hashes, or offering a pinned or locally built copy, would let users check.

## Before mainnet

- **The upgrade authority must be a multisig with a delay longer than the settle window.** An upgrade can cancel unsettled profit (see the limitations above), so traders need time to close and settle after an upgrade is proposed and before it can land.
- **Partly addressed: traders must be able to post the Pyth fill themselves, or the keeper and the LP must be separate parties.** The page can now post the update that fills a trader's own pending open or close, so a fill does not need the keeper. Every such fill still goes through the operator's Hermes proxy, which uses the operator's key, serves the feeds the operator lists and applies the operator's limits, and the page can reach no other source, so the operator can still delay or withhold a fill. Before mainnet, give traders a source the operator does not control (for example their own Hermes endpoint or key, or a command-line path), or keep the keeper, the proxy and the LP capital with different parties. After the stuck period (`STUCK_OPEN_SLOTS`) the authority can still choose between a late fill at the original price and the full-tier refund of `resolve_stuck_open`; the refund removes only the fee bonus of holding a request back, not that choice. The keeper reports pending opens left unfilled past their window.
- On Authority markets (devnet only) the authority also controls when the mark ring wraps, so the backstop there trusts the authority as the mark setter is trusted.

## Stop and rollback

- Stop the faucet: `docker compose --profile zk stop zk-faucet` (`/zk-faucet/*` answers 502 until it is started again; the keeper is not affected).
- Stop the keeper and mark-bot: `docker compose --profile zk stop zk-keeper` (marks go stale after ~60 s; opens and closes stop being filled; nothing is lost, positions stay on chain).
- Remove the page by moving it aside, so that its proving files are kept: `d=$(mktemp -d /opt/ringside/zk-pilot-retired-$(date +%Y%m%d-%H%M%S)-XXXX) && find /opt/ringside/zk-pilot -mindepth 1 -maxdepth 1 -exec mv -t "$d" {} +`. `/private` goes back to the paper app's fallback immediately.
- Remove the services entirely: `docker compose --profile zk down zk-keeper zk-faucet`, delete `/opt/ringside/zk-keeper.json`, `/opt/ringside/zk-faucet.json`, `deploy/zk.env` and `deploy/zk-social.env`.
- On chain: stop the keeper first, then let owners close/settle (or `set_params` to adjust), or abandon the market and make a new one with another id. when the pilot is over, `solana program close "$ID" --recipient ~/zk-devnet/deploy-wallet.json --keypair ~/zk-devnet/deploy-wallet.json --url devnet` closes the program and returns the deploy rent to the deploy wallet (the keypair is the upgrade authority; closing is permanent for that program id).
- The default production site is untouched throughout: if anything misbehaves, stopping the two items above returns the droplet to its previous state.

## What the pilot tells users (copy of the page's statements)

These lines are the page's own text (`client/src/zk/page/copy.ts`), word for word; `test/zk-deploy.test.mjs` fails if they drift apart.

- This is a devnet pilot. Nothing here is real money, and it may be reset at any time.
- The proving keys are DEV keys from a single-contributor setup. Do not trust them with anything of value.
- What is public: your collateral tier, the entry and exit times, your price range, and your settled PnL on chain.
- What stays private: your side and size, while the position is open and you do not make it public. Settling it reveals them too, unless the payout is 0 or reaches its cap. Proofs are made on this device only.
- If you make a position public, its side, size and entry become public permanently, and anyone can then work out its PnL, including after it closes.
- Ringside's capital is the LP: you trade against it, not against other traders.
- The admin controls the devnet price. It is set by a bot (Hyperliquid mid prices for SOL, BTC and ETH; see the memecoin note for memecoins) and is not an oracle.
- This is a memecoin market. Compared with SOL it has lower leverage, a wider price band and a shorter grace period before an out-of-range position is forfeited, because memecoin prices move fast. The mark is the paper app's TWAP of mainnet pools, posted by Ringside's bot, so it is admin-controlled and not an oracle. Anyone willing to spend real money in a thin mainnet pool can move it (up to 15% per TWAP window, more if sustained). Paper-app trades do not move it. Only test USDC is at stake here.
- Need devnet USDC to try this? The faucet gives 1,000 test USDC and 0.05 SOL, once per wallet per day. Your wallet signs a free message; no transaction is sent from your wallet. The faucet keeps your wallet and IP address for 7 days to enforce its limits, and a faucet is cheap to farm with fresh wallets; the daily caps bound that. Your positions on chain were already linked to your wallet; side and size stay private.
- Optional: make a position public and post a thesis. Making a position public is permanent.
- Off by default. This only controls whether Ringside displays the PnL of your closed public positions. It does not hide it: a public position's side, size and entry are public, so anyone can compute its PnL, including after it closes. Open public positions always show a live PnL computed from the public mark.

## Dry run record

The whole path from step 6 was rehearsed on the local validator (`client/scripts/zk-localnet.mjs`); see `.superpowers/sdd/2026-12-10-zk-private-perps-client/task-8-report.md`.
