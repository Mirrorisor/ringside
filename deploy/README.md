# Deploying Ringside (paper-only) on a DigitalOcean droplet

This runs the web app at **https://app.ringsideperps.com** in paper-only mode: paper perps on real memecoin pools, wallet-signature sign-in, no launching and no real trading. Everything runs on one droplet (Ubuntu 24.04, 1 to 2 GB RAM) with Docker: a Caddy web server (automatic HTTPS) and the backend (SQLite database in a Docker volume).

You can do all of it from a phone with the DigitalOcean web console.

## 1. The droplet

1. In DigitalOcean: **Create > Droplets**. Image **Ubuntu 24.04 (LTS) x64**. Size: the Basic 1 GB or 2 GB plan is enough (the first build is slow on 1 GB; the setup script adds swap). Pick a region near your users. Authentication: a password or an SSH key. Create it.
2. Write down the droplet's **IPv4 address** (shown on the droplet page).

## 2. DNS

The domain `ringsideperps.com` is registered on Lovable. Add the record **where the domain's DNS is managed** (in Lovable's domain/DNS settings, or at the registrar or DNS host the domain's nameservers point to):

| Type | Name / Host | Value | TTL |
|------|-------------|-------|-----|
| A | `app` | the droplet's IPv4 address | automatic or 300 |

Do not change the existing records for the main site. Wait a few minutes. HTTPS will not work until this record resolves to the droplet.

## 3. Install

Open the console: **Droplet > Access > Launch Droplet Console** (you are root). Run these one block at a time.

Get the code (public repo) and pick the deploy branch:

```bash
mkdir -p /opt/ringside && cd /opt/ringside
git clone https://github.com/Mirrorisor/ringside.git   # main is the deployed branch
cd ringside/deploy
```

First-time server setup (installs Docker, firewall, automatic security updates, swap, nightly backup). It takes a few minutes:

```bash
bash setup.sh
```

Create your settings file and generate the session secret (it is written straight into the file, nothing is shown or copied):

```bash
cp .env.example .env
chmod 600 .env
sed -i "s/^SESSION_SECRET=.*/SESSION_SECRET=$(openssl rand -hex 32)/" .env
nano .env
```

In nano, set:

- `PAPER_RPC_URL=` your Helius **mainnet** URL, `https://mainnet.helius-rpc.com/?api-key=YOUR_KEY`. It is a secret and it stays in this file. It must come from a provider that allows `getProgramAccounts`.
- check `APP_DOMAIN` and `SOCIAL_DOMAIN` are both `app.ringsideperps.com`.
- optional: `PYTH_API_KEY`, `PAPER_SEASON_START`.

Save with **Ctrl+O, Enter**, exit with **Ctrl+X**. (On a phone keyboard, use the on-screen Ctrl key of the console, or edit with `nano` in a terminal app over SSH.) Never paste these values anywhere else.

Start it (the first build takes several minutes):

```bash
docker compose up -d --build
```

**Before the site is reloaded with a changed `deploy/Caddyfile`, `caddy validate` must pass on the server** (a file Caddy rejects takes the whole site down). The file is inside the image, so build first, validate, and only then start:

```bash
cd /opt/ringside/ringside/deploy
docker compose build caddy && docker compose run --rm --no-deps caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
docker compose up -d caddy
```

## 4. Check that it works

```bash
docker compose ps
```

Both `social` and `caddy` should be `running`, and both should become `healthy` within about a minute (with `--profile zk`, `zk-keeper` and `zk-faucet` too, and `zk-hermes-proxy` if it was started).

### Container limits and hardening

Every service runs with a read-only root filesystem, with all Linux capabilities dropped (Caddy keeps only `NET_BIND_SERVICE`, which it needs to bind ports 80 and 443) and with `no-new-privileges`. `social` and `caddy` get a writable `/tmp` (`social` uses a small `social-tmp` volume, because the nightly backup copies its file out of `/tmp` and `docker compose cp` does not see files on a tmpfs). Each service also has a memory and process limit sized for the 1 GB droplet: `social` 512 MB / 256 processes, `caddy` 128 MB / 128, `zk-keeper` 256 MB / 128, `zk-faucet` 192 MB / 128, `zk-hermes-proxy` 128 MB / 64. These are ceilings, not reservations. If a container is killed for exceeding its memory limit (`docker inspect <container>` shows `OOMKilled: true`), raise its `mem_limit` in `docker-compose.yml`.

Healthchecks: `social` calls its `/health` endpoint, `caddy` calls its local admin endpoint, `zk-hermes-proxy` calls its `/health` endpoint, and `zk-keeper` and `zk-faucet` are healthy while their node process is running (the faucet idles on purpose, without listening, when `ZK_FAUCET` is not `1`). `docker compose ps` shows the health of each container.

The Node base image in `Dockerfile` is pinned by digest, like Caddy. CI also runs `npm audit` for `client/` and `zk/` and fails only on a critical advisory.

```bash
curl -s https://app.ringsideperps.com/social/health
```

It should print `{"ok":true}`. Then open https://app.ringsideperps.com on your phone: you should see the "Paper trading only" banner, connect a Solana wallet, sign the free message, and search for a market.

Logs:

```bash
docker compose logs --tail 100 social
docker compose logs --tail 100 caddy
docker compose logs -f social          # live; Ctrl+C to stop
```

In the `social` log look for `[paper] PAPER perps on` and `EXTERNAL markets on`. If you see `[paper] not started`, the message says why (usually a bad `PAPER_RPC_URL`). If the site does not load over HTTPS, the DNS record is usually not there yet: check the caddy log.

After editing `.env`, apply it with `docker compose up -d`.

## 5. Update

```bash
cd /opt/ringside/ringside/deploy
bash update.sh
```

It pulls the latest code, rebuilds, restarts and removes old images. The database is not touched.

## 6. Backups

`setup.sh` installed a nightly backup (03:17) that keeps 14 days in `/opt/ringside/backups`. The cron line, if you ever need to re-create it, is:

```
17 3 * * * root bash /opt/ringside/ringside/deploy/backup.sh >> /var/log/ringside-backup.log 2>&1
```

**Encrypt them** (docs/security.md, "Backups"). On YOUR machine, not the server, install age 1.3 or later and make a post-quantum key:
`age-keygen -pq -o backup-age.key`. Keep that file safe; without it the backups can't be restored. Then put only the public line on the server:

```bash
age-keygen -y backup-age.key | ssh root@<droplet> 'cat > /opt/ringside/backup-age.pub'
```

The server needs `age` 1.3 or later in its PATH (Ubuntu 24.04's package is 1.1, which is too old for `age1pq1` recipients: use the release binary from
github.com/FiloSottile/age, checking its sha256). From then on every backup is `social-*.db.gz.age`, and no plaintext copy stays on disk.

**Encryption is required.** With no recipients file `backup.sh` refuses to write anything and exits non-zero (the nightly cron then logs the reason in `/var/log/ringside-backup.log`), so set the recipient up before the first backup runs. Plaintext backups are possible only with an explicit `BACKUP_REQUIRE_ENCRYPTION=0` (for example `BACKUP_REQUIRE_ENCRYPTION=0 bash backup.sh`, or in the cron line).

Run one now and list them:

```bash
bash backup.sh
ls -lh /opt/ringside/backups
```

Copy them off the server regularly (on your machine): `rsync -a root@<droplet>:/opt/ringside/backups/ ./ringside-backups/`

Restore (stops the app briefly; replace the file name). Decrypt on your machine, copy the plain file up, and delete it afterwards:

```bash
# on your machine
age -d -i backup-age.key social-YYYYMMDD-HHMMSS.db.gz.age | gunzip > restore.db
scp restore.db root@<droplet>:/tmp/restore.db && rm restore.db
# on the server, in /opt/ringside/ringside/deploy
docker compose stop social
docker compose run --rm --no-deps -v /tmp/restore.db:/restore.db:ro social cp /restore.db /data/social.db
docker compose up -d
rm /tmp/restore.db
```

(An old unencrypted `social-*.db.gz` restores the same way with `gunzip -c file > /tmp/restore.db` on the server.)

Also enable DigitalOcean **Backups** on the droplet if you want whole-machine snapshots; the files above only cover the database.

## 7. Memecoin backtest (on the droplet)

The backtest replays real memecoin minute candles through the paper perps engine to show what the open-interest caps allow and how the LP vault fares. It runs inside the running `social` container: the image already holds the compiled code (`dist/paper/cli/`, built by the normal `tsc` step) and the container has internet. Results go to `/data/backtest/`, which is in the `ringside-data` volume, so they survive restarts and updates (and `docker compose exec` runs as the same non-root `node` user that owns `/data`). Run these from `/opt/ringside/ringside/deploy`.

Fetch the data once. It picks pools the way production does (each dex's list sorted by 24 h volume, SOL-quoted, one pool per symbol so copycat tokens are dropped) and respects GeckoTerminal's free limit (one request every 2.1 s, about 28 a minute). 30 pools x 72 h is about 150 requests, so allow around 6 minutes:

```bash
docker compose exec social node dist/paper/cli/memecoin-fetch-cli.js --pools 30 --hours 72 --out /data/backtest/memecoins.json
```

If your console may disconnect, run it detached and follow the log instead:

```bash
docker compose exec -d social sh -c 'node dist/paper/cli/memecoin-fetch-cli.js --pools 30 --hours 72 --out /data/backtest/memecoins.json > /data/backtest/fetch.log 2>&1'
docker compose exec social tail -n 5 /data/backtest/fetch.log      # "wrote N coins to ..." when it is done
```

Then run the backtest offline (a few seconds to a minute). `--cap-mult 1` is the real on-chain caps; `--cap-mult 20` is what paper production allows (caps are scaled by the start balance / 500, which is 20 at the default $10,000):

```bash
docker compose exec social node dist/paper/cli/memecoin-backtest-cli.js --in /data/backtest/memecoins.json --cap-mult 1 --report /data/backtest/bt-1x.md
docker compose exec social node dist/paper/cli/memecoin-backtest-cli.js --in /data/backtest/memecoins.json --cap-mult 20 --report /data/backtest/bt-20x.md
```

Each run prints the per-coin table and totals, and writes the markdown report. Print a report again later with:

```bash
docker compose exec social cat /data/backtest/bt-20x.md
```

Notes: SOL/USD for the caps is the price the data was fetched at (override with `--sol-usd`). `--tier 3` runs the paper majors tier (20x). `--help` on either command lists every flag. Re-run the fetch for fresh data; delete old files with `docker compose exec social rm /data/backtest/memecoins.json`. The files hold only public market data.

## 8. TradingView Advanced Charts (optional)

The market screen always has a chart: **TradingView Lightweight Charts** (Apache-2.0, bundled, see `NOTICE`). If you are licensed for TradingView's **Advanced Charts** (the full-featured library: drawing tools, indicators), the app uses it too, on the same screen, behind a "Pro chart" button. It is on by default on desktop and off on phones (Lightweight is lighter there); the choice is kept in the browser (`localStorage`, key `ringside.pro-chart`).

**The library is proprietary and not redistributable. Never commit any of its files to this (public) repository.** `.gitignore` lists `charting_library/`, `client/app/public/charting_library/` and `datafeeds/`, and a unit test fails if any tracked file is named `charting_library.*` or sits in such a folder. The app never bundles it: the files only ever exist on the droplet.

How it is wired:
- `docker-compose.yml` mounts the host directory `/opt/ringside/charting_library` read-only at `/srv/charting_library` in the caddy container, and the Caddyfile serves `/charting_library/*` from there with no single-page-app fallback. If the directory is empty or missing, Caddy answers 404 and the app uses Lightweight Charts, so nothing breaks (Docker creates a missing host directory empty).
- In the browser, `app/paper/chartpro.ts` sends `HEAD /charting_library/charting_library.standalone.js`; only a JavaScript answer counts. Then it adds the script tag, and creates the widget with our datafeed (`app/paper/tvdatafeed.ts`, over `GET /paper/markets/:id` candles and the price polling; resolutions 1, 5, 15, 60, 240, 1D built from the server's 1-minute and 15-minute candles).

### Install, after TradingView approves access
On the droplet, either:
```
# A. clone the private repository TradingView gives you access to, with a GitHub deploy key (read-only) for it
GIT_SSH_COMMAND='ssh -i /root/.ssh/tv_deploy_key -o IdentitiesOnly=yes' git clone --depth 1 git@github.com:tradingview/charting_library.git /opt/ringside/tv-src
# B. or download the release ZIP they send, and unzip it into /opt/ringside/tv-src
```
then copy the library folder (the one that holds `charting_library.standalone.js`, `bundles/`, ...) and restart Caddy:
```
mkdir -p /opt/ringside/charting_library
cp -a /opt/ringside/tv-src/charting_library/. /opt/ringside/charting_library/
cd /opt/ringside/ringside/deploy && docker compose up -d caddy
```
(Keep `/opt/ringside/tv-src` outside `/opt/ringside/ringside`, the repository checkout, so it can never be added by accident.)

### Verify
```
curl -sI https://app.ringsideperps.com/charting_library/charting_library.standalone.js   # 200, content-type: text/javascript
curl -sI https://app.ringsideperps.com/charting_library/nope.js                          # 404 (not the app's HTML)
```
Open a market in the app: a "Pro chart" button appears under the chart; with it on, the chart has TradingView's toolbar. Open the browser console and look for Content-Security-Policy violations. Turning the button off, or removing the directory, goes back to Lightweight Charts.

### Content-Security-Policy
The app's policy (`deploy/Caddyfile`) is unchanged: scripts from `'self'` only, no `'unsafe-eval'`, inline styles allowed (they already were; Lightweight Charts sets styles from script and needs nothing more). The library is served from our own origin, so `script-src 'self'` loads it.

What Advanced Charts itself needs under this policy has not been tested, because the files are not here yet; its documentation is the reference. From what it is, it may need: `frame-src 'self'` / `child-src 'self'` (the widget renders in an iframe of files under `/charting_library/`), `worker-src 'self' blob:` (web workers), `'unsafe-eval'` in `script-src` (some builds evaluate generated code), `font-src data:` and `img-src data: blob:` (already allowed). Rather than loosen the policy now for something unverified, the Caddyfile has the wider policy as a **commented line** right above the active one. After the library is installed: if the Pro chart does not start and the console shows CSP violations, swap which of the two lines is commented, `docker compose up -d caddy`, test, and trim the line to only the directives the console showed were needed. Do this only if the violations name them; `'unsafe-eval'` in particular weakens the XSS protection of the whole app, so prefer to leave it out if the library works without it.

### Attribution
TradingView's license requires its logo / attribution to stay visible. Lightweight Charts shows it in the chart's corner (`attributionLogo` is on; do not turn it off), and the Advanced Charts widget is created without disabling any logo feature. Do not hide either with CSS.

## 9. Agent payment services (devnet only)

The x402 facilitator, the credit issuer and the indexer's read API, hosted MCP and paid reads are not part of this droplet's compose
file, so nothing here starts them. They run on devnet only until the outside audit: each one asks its RPC for the genesis hash and does
not start on mainnet (the indexer checks only when its agent read API is configured). They ask again every minute and stop serving if
the answer changes; an RPC that cannot be read at start keeps only the indexer's agent features off. `docs/agents.md`, section 8, lists
what turns each one on, and section 12 what is still to do before switching one on. If one is ever added to the compose file, give it the same limits and hardening as the other services. When you run them:

- **Facilitator RPC:** `RPC_URL` must be one pinned devnet node that you control, **never a load-balanced URL** such as
  `api.devnet.solana.com` or a provider pool, run with `--enable-rpc-transaction-history` and keeping ledger for at least the
  facilitator's history window (1 day by default). At startup the facilitator checks this: it refuses a known pool host, a URL that
  answers with more than one node identity, a node without transaction history, and a node whose ledger is shorter than the history
  window. Every drop proof re-checks the node's identity and ledger too. Mainnet needs an operator-run node. See `docs/agents.md`, section 5.
- **Stores:** set `FACILITATOR_REDIS_URL`, `ISSUER_REDIS_URL` and `INDEXER_REDIS_URL` so several instances of a service share one store.
  Without Redis, a service starts only with `FACILITATOR_SINGLE_INSTANCE=1`, `ISSUER_SINGLE_INSTANCE=1` or `INDEXER_SINGLE_INSTANCE=1`,
  which keeps state in files for exactly one process; a lock file with a heartbeat refuses a second process on the same state (and a fresh lock from another host), and goes stale 15 s after its holder dies. File stores need local, non-shared storage. The issuer keeps its
  unpaid-attempt counts in the same store.
- **Ports:** facilitator 8790, credit issuer 8794 (`FACILITATOR_PORT`, `ISSUER_PORT`). Both listen on all interfaces: keep them off
  the public network and reach the issuer through your proxy.

## Notes

- The browser never talks to Solana RPC in this mode: all RPC and Pyth calls happen on the server, so your Helius key never reaches visitors.
- Only ports 22, 80 and 443 are open. The backend is not reachable from the internet except through Caddy at `/social/*`.
- To go back to a full app later, build without `VITE_PAPER_ONLY=1` (see `Dockerfile`); this kit is paper-only on purpose.

### Switching an existing droplet from `p26/deploy` to `main`
Droplets set up before 2 Dec 2026 track `p26/deploy`. `main` is now the deployed branch (identical content):
```
cd /opt/ringside/ringside && git fetch -q origin && git checkout main && git pull -q && cd deploy && bash update.sh
```
