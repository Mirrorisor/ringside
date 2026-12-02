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

## 4. Check that it works

```bash
docker compose ps
```

Both `social` and `caddy` should be `running`, and `social` should become `healthy` within about a minute.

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

Run one now and list them:

```bash
bash backup.sh
ls -lh /opt/ringside/backups
```

Restore (stops the app briefly; replace the file name):

```bash
docker compose stop social
gunzip -c /opt/ringside/backups/social-YYYYMMDD-HHMMSS.db.gz > /tmp/restore.db
docker compose run --rm --no-deps -v /tmp/restore.db:/restore.db:ro social cp /restore.db /data/social.db
docker compose up -d
rm /tmp/restore.db
```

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

## Notes

- The browser never talks to Solana RPC in this mode: all RPC and Pyth calls happen on the server, so your Helius key never reaches visitors.
- Only ports 22, 80 and 443 are open. The backend is not reachable from the internet except through Caddy at `/social/*`.
- To go back to a full app later, build without `VITE_PAPER_ONLY=1` (see `Dockerfile`); this kit is paper-only on purpose.

### Switching an existing droplet from `p26/deploy` to `main`
Droplets set up before 2 Dec 2026 track `p26/deploy`. `main` is now the deployed branch (identical content):
```
cd /opt/ringside/ringside && git fetch -q origin && git checkout main && git pull -q && cd deploy && bash update.sh
```
