# Moving the devnet pilot to BLS12-381 proofs (and the market extension)

The runbook for the founder's laptop and the droplet. It has not been run against devnet: these are the steps and the checks, not a
record. It builds on `docs/zk-devnet.md`. Each command says where it runs: **[laptop]** (the repo checkout) or **[droplet]**.

**We are taking path B: a fresh program id.** The old program is left as it is. Path A stays here for a later change that keeps the id.
Path B uses path A's step 1 (block opens) and step 4 (build and test).

**What changes for a running pilot.** The deployed build takes BN254 proofs and has no market extension account. This build takes
BLS12-381 proofs and needs the extension. Every commitment, position secret, proving key and verifying key changes with the curve.

**Accounts that are not `Done` cannot be settled after the switch.** That is every `PendingOpen`, `Open`, `PendingClose`, `Closed` and
`Forfeited` account: none of them can be refreshed or settled with a BLS12-381 proof. So either drain every account first (path A) or
leave the old program as it is and deploy to a fresh program id (path B).

**Every upgrade of a deployed ZK program goes through a gate.** `scripts/zk-upgrade.sh` (and `scripts/devnet.sh`, whose `anchor deploy`
upgrades it too) runs `client/scripts/zk-cutover-check.mjs` against that program and stops if it fails or cannot read the chain. Do
not run `solana program deploy` on a deployed program id by hand.

Before anything else the gate confirms that it is looking at the program and at all of its accounts: the id is an upgradeable program
holding a ZK perps build, it has at least one `ZkMarket`, and each market's `liable_accounts` equals the number of its accounts that are
not `Done`. It reads the markets at the addresses of ids 1 to 64 itself, as well as those the listing gives. Every `ZkMarket` and
`ZkMarketExt` must also have the length and address the new build expects: markets outlive a drain, so no drain and no flag excuses one
that does not. Any mismatch stops it, and no flag overrides that. A program that is deployed but not yet set up (no market, no account)
needs `--no-markets-yet`, which is refused if a market exists. If accounts are moving while it reads, the counts can differ for a
moment: run it again. It also says which markets still take new opens.

A first deploy (`--allow-new`) has nothing to drain, but the gate still requires `--so`, a ZK perps build holding every verifying key of
`vk.rs`, and the local key check.

The gate asks for a drain only when the proofs change. It reads the deployed program's data account and looks for the verifying keys of
all three circuits, byte for byte as this checkout's `vk.rs` holds them, there and in the build about to be deployed. It also reads each
build's **proof marker**: the proof version and the fingerprint of the keys, in one marked block of the binary
(`programs/ringside_zk_perps/src/proof.rs`), which new positions are stamped with. If all keys are in both, both markers and those of
`vk.rs` and the IDL say the same, and every account has the length and the address the new build's IDL expects, it prints `KEYS UNCHANGED`, needs no drain and no local
`zk/build` keys, and passes. If a key is
missing from either, the version or the fingerprint differs, a marker is missing or contradicted, an account does not fit, or anything
cannot be read, it requires the drain. So a new version for the same keys is seen too. **Unchanged keys and a fitting layout do
not show that the rest of an upgrade is compatible:** two fields of equal size swapped, or a change to how the program builds a proof's
public inputs, can strand accounts too. The gate sees the second only if it was given its own proof version, as it must be
(`node scripts/new-proof-version.mjs --same-keys "<what changed>"` in `zk/`). This switch changes the keys, so the drain applies.

`--strand-accounts` goes ahead although a drain is required and accounts are not `Done`, after printing how many would be stranded. It
overrides nothing else. Know what it costs before using it:

- **Owners who are winning and have not settled lose their profit.** After the upgrade a position that is not `Done` can only be refunded:
  its collateral goes back, with no profit or loss.
- **The LP can lose capital, not only the gains it was owed.** A losing owner gets the full collateral back. A trader who holds two
  opposite positions of the same size can settle the one that won before the upgrade and have the one that lost refunded after it; the LP
  pays the first and collects nothing on the second. With every account `Done` before the upgrade this is worth nothing, which is why
  the drain is the rule and new opens are blocked first.
- **Accounts whose size the new build does not read cannot be refunded either.** That includes every account of the program that is on
  devnet now (435 bytes; this build reads 563). Only the old build can end those, so for them use path B.

## Values used below

**[laptop]**

```bash
RPC=https://api.devnet.solana.com
ID=<program id>                 # solana address -k ~/zk-devnet/program-keypair.json
```

## The check (read-only, any time)

**[laptop]**

```bash
cd client && npm ci && npm run build
node scripts/zk-cutover-check.mjs --rpc "$RPC" --program "$ID" --skip-local
```

It signs nothing and takes no keypair. Run like this, without `--so`, it cannot know what will be deployed and always requires the
drain (the deploy scripts pass `--so`). It prints the program's accounts by status and says READY only when:

- the id is an upgradeable program, it has a market, and the markets' counts match the accounts listed;
- **SIMD-0388 is active on the cluster.** The verifier calls Solana's BLS12-381 syscalls. The same fact by hand:
  `solana feature status b1sgUiJ3qu7hYm3tNDyyqZNQd6gLGJmJppnLNa93PCQ -u devnet`. If it is not active, stop: `solana program deploy`
  refuses the program (do not pass `--skip-feature-verify`);
- **every account is `Done`**;
- **the laptop's keys agree with the repository** (left out with `--skip-local`): `zk/build/*_final.zkey` must give
  `zk/spec/vkeys/*.json`, so must any proving file already in `client/app/public/zk` or `client/dist-app/zk`, and `vk.rs` must be what
  `zk/scripts/export-vk.mjs` writes from the vkeys. The `.zkey` files are not in git, so this part fails until step 4 copies them.

## Path A: drain, then upgrade in place (same program id, markets and LP kept)

Do the steps in this order. Until step 8, the droplet keeps running the OLD page, keeper and social service: owners can only close and
settle with those. Do not run `deploy/update.sh` or rebuild an image there during the drain.

### 1. Block new opens on chain

**Do this before announcing anything, and before the new verifying keys reach the public repository.** Landing new keys announces the
upgrade as surely as a message does, and a position opened after that can be opened with the refund in mind (see `--strand-accounts` above).

The deployed build has no pause instruction. `block-opens` sends one `set_params` with every parameter as it is and every tier at the
largest amount the program accepts (2^48 - 1). Every open then fails the open-interest cap, and stays failing after closes, settles and
sweeps free capital. Positions keep the terms they opened under: refresh, close, forfeit, settle, claim and sweep work as before. A
pending open is refunded at its fill, in full if the keeper fills it inside its window. This was run with the program of
`zk-devnet-deploy-v6` in a local Rust bank (`solana-program-test`, under the test program id), not on devnet or with the deployed binary.

The deployed program's accounts differ from this checkout's, so the tool needs the **deployed** build's IDL, taken from the branch the
program was built from. **[laptop]**

```bash
git fetch origin && git show origin/zk-devnet-deploy-v6:target/idl/ringside_zk_perps.json > ~/zk-devnet/live-idl.json
cd client && node scripts/zk-market-admin.mjs block-opens --rpc "$RPC" --program "$ID" --keypair ~/zk-devnet/authority.json \
  --market-id <MARKET_ID> --address <MARKET_ADDRESS> --idl ~/zk-devnet/live-idl.json --yes
```

Without `--yes` it only prints the change. Run it once for **every** market of the program, listed or not, and write down the tiers it
prints for each (step 8 puts them back). The check (above) says which markets still take new opens: go on when it says they are all
blocked.
It moves no money. While it stands, the deployed page shows the tiers as 281,474,976.71 USDC, and an open attempt fails with
"Simulation failed." (seen with the page of `zk-devnet-deploy-v6` on a local validator).

### 2. Announce a deadline and delist

Tell testers the date, and that they must close and settle before it. **[droplet]** remove the markets from `ZK_MARKETS` in
`deploy/zk-social.env`, then `docker compose up -d social`. Keep the page and keeper up, and leave `ZK_MARKET_SOURCES` as it is.
Delisting is not a block: the deployed page falls back to its build's market and keeps that open form up. Step 1 is what stops new opens.

### 3. Wait until every account is `Done`

Run the check (above) to watch the counts. Owners close and settle on the page. The keeper fills, forfeits and sweeps. An account
nobody touches is swept to the LP once its window ends: 30 days for `Closed`, 7 days for `Forfeited`. An `Open` position whose owner
keeps refreshing it has no such limit, so chase those owners. If waiting is not acceptable, take path B.

### 4. Build and test everything from one commit

**[laptop]** on a new deploy branch from the commit being released. First set `declare_id!` to `$ID` and `Anchor.toml` as in
`docs/zk-devnet.md` step 1 (path B: `$ID` is the new one), so that the program tested here is the program deployed:

```bash
KEYS=<folder of the kept proving files>    # circuit-freeze-v1: the files behind the committed vk.rs, proof version 1
(cd "$KEYS" && sha256sum -c SHA256SUMS)   # stop if any line is not OK
cd zk && npm ci && mkdir -p build && cp -R "$KEYS"/. build/
npm run check-vk                          # vk.rs, the vkeys and proof-versions.json agree
cd .. && ( . scripts/sbf-common.sh && require_sbf_toolchain && sbf_build -p ringside_zk_perps -- --features devnet && require_sbpfv3 target/deploy/ringside_zk_perps.so )
cd client && ZK_LOCALNET_PROGRAM_ID=$ID npm run test:zk-int   # proves on a local validator (4.3.0 or later), at $ID, with these keys
```

**Deploy this release with the kept proving files, at proof version 1. Do not run `setup:dev`:** it replaces `zk/build` and
`zk/spec/vkeys` with new random keys, which the committed `vk.rs` does not accept. The `.zkey` files are not in git and cannot be made again.

A later release that changes the keys makes them, gives them their version (`node scripts/new-proof-version.mjs "<what changed>"`, then
`node scripts/export-vk.mjs` and `npm run fixtures`), then regenerates and commits the IDL, which names both:

```bash
( . scripts/sbf-common.sh && sbf_anchor idl build -p ringside_zk_perps -o target/idl/ringside_zk_perps.json -- --features devnet )
git add target/idl/ringside_zk_perps.json && git commit
```

`sbf_build` does not write the IDL, and the pilot page build fails while it is stale. Land it all on `main` first, with the
proving files kept. Never number keys on a
deploy branch: two branches would use the same number. (The fingerprint still tells such keys apart, but the record would not.)

The DEV-key rule of `docs/zk-devnet.md` step 3 applies: single-contributor keys, devnet only. The ELF check must pass: devnet refuses
anything but SBPFv3. Go on only if `test:zk-int` passes, then commit. Do not change the keys or the program after this.

Build the page and keep the zkey hashes. The page only accepts the proving files it was built with, so run `zk:artifacts` first. The build
stops if a proving file is missing or does not belong to `zk/spec/vkeys`:

```bash
cd client && npm run zk:artifacts
VITE_PAPER_ONLY=1 VITE_ZK_PILOT=1 VITE_NETWORK=mainnet VITE_RINGSIDE_DOMAIN=app.ringsideperps.com \
VITE_ZK_PROGRAM_ID=$ID VITE_ZK_RPC=$RPC VITE_ZK_MARKET=1 VITE_ZK_AUTHORITY=<AUTHORITY_PUBKEY> npx vite build
cd .. && sha256sum zk/build/open_final.zkey zk/build/refresh_final.zkey zk/build/settle_final.zkey > ~/zk-devnet/zkeys.sha256
```

**[droplet]** get the same commit onto the droplet's deploy branch and build the images, without starting them:

```bash
cd /opt/ringside/ringside/deploy && docker compose --profile zk build social zk-keeper zk-faucet caddy
```

### 5. Take the page down, stop the keeper, check

**[droplet]**

```bash
d=$(mktemp -d /opt/ringside/zk-pilot-retired-$(date +%Y%m%d-%H%M%S)-XXXX) && find /opt/ringside/zk-pilot -mindepth 1 -maxdepth 1 -exec mv -t "$d" {} +   # the page is moved aside, not deleted
cd /opt/ringside/ringside/deploy && docker compose --profile zk stop zk-keeper zk-faucet
```

Nobody can have opened since step 1. **[laptop]** run the check without `--skip-local`. Go on only on READY:

```bash
cd client && node scripts/zk-cutover-check.mjs --rpc "$RPC" --program "$ID"
```

### 6. Upgrade

**[laptop]** keep a copy of the deployed build for a rollback, then upgrade. The script checks the ELF is SBPFv3, runs the check again
and only then deploys:

```bash
solana program dump "$ID" ~/zk-devnet/live-before-upgrade.so --url "$RPC"
bash scripts/zk-upgrade.sh --program "$ID" --keypair ~/zk-devnet/deploy-wallet.json --url "$RPC"
solana program show "$ID" --url "$RPC"
```

If the deploy says the program account is too small, `solana program extend "$ID" <BYTES> --url "$RPC" --keypair ~/zk-devnet/deploy-wallet.json`,
then run the script again.

### 7. Create the market extensions, straight away

**[laptop]**

```bash
cd client && node scripts/zk-market-admin.mjs init-ext --rpc "$RPC" --program "$ID" --keypair ~/zk-devnet/authority.json --all
```

Until it has run, `set_mark`, `request_open`, `fill_open`, `forfeit`, `lp_withdraw` and `set_params` fail with
`AccountNotInitialized`; nothing is lost. Running it again is harmless.

### 8. Start keeper, social service and page together, then restore the tiers

**[droplet]** put the markets back in `ZK_MARKETS`, then:

```bash
cd /opt/ringside/ringside/deploy && docker compose --profile zk up -d social zk-keeper zk-faucet caddy
```

**[laptop]** and at the same time:

```bash
cd client && rsync -a dist-app/private.html dist-app/zk dist-app/assets root@<droplet>:/opt/ringside/zk-pilot/
```

The keeper, the social service and the page must all be the new build: each recomputes commitments or reads the new accounts. See the
keeper's settings in `docs/zk-devnet.md`, "Upgrade". Compare `sha256sum /opt/ringside/zk-pilot/zk/*_final.zkey` with `zkeys.sha256`.

**[laptop]** once they are up, open the markets again: per market, the tiers written down in step 1 (this build's IDL, so no `--idl`):

```bash
cd client && node scripts/zk-market-admin.mjs restore-tiers --rpc "$RPC" --program "$ID" --keypair ~/zk-devnet/authority.json \
  --market-id <MARKET_ID> --address <MARKET_ADDRESS> --tiers <TIER_0>,<TIER_1>,<TIER_2> --yes
```

It refuses a market that is not blocked.

### 9. Verify

`docs/zk-devnet.md` step 9 and P3.8: open the smallest tier, wait for the fill, refresh, close, settle. The proof is now 192 bytes; a
`request_open` transaction is about 811 bytes (`docs/zk-bls12381.md`, 20 Dec). Ask testers with an open tab to reload.

### Rollback

Only before anyone opens a position on the new build: put `live-before-upgrade.so` back with the same script (copy it to
`target/deploy/ringside_zk_perps.so` first), and restore the previous page, keeper and social images. The check refuses once there are
accounts that are not `Done`. If an upgrade ever went ahead with old accounts still waiting, redeploying the previous build before their
windows end should let them settle again (not tested); that needs `--strand-accounts`, and it strands whatever was opened in between.
A rollback between two builds with the same proof marker is not held back by the gate.

**Do not restore an old build while refundable positions are left, once any of their deadlines has passed.** Ranges, claim windows and
settle windows keep running while a position can only be refunded. If the old build comes back after one of them has ended, the refund is
gone (`ProofNotOutdated`), the owner is too late to settle or claim, and anyone can forfeit the position or sweep its collateral to the LP.
So either restore the old build before the first range expiry or window end among those positions (a range lasts 24 hours and the claim
window 7 days on the pilot), or leave the new build in place until every one of them has been refunded and is `Done`. The keeper refunds
them itself as their windows end.

## Path B: a fresh program id (the path we are using)

Positions can stay open: the old program is not touched, and the new one starts empty.

**What it costs.** Ringside's social service and keeper move to the new id, and so does the page at `/private`. Owners on the old program
use the old page build, kept at `/private-old/`, until every old account is `Done`. The social service follows the new program, so a
position of the old one cannot be made public or shared, and the public feed leaves out those made public before. Not tried on the droplet.

1. **[laptop]** block new opens on the **old** program, before announcing the move: path A step 1, `block-opens` for every market with `--idl ~/zk-devnet/live-idl.json`
   and `--program <OLD_ID>`. It stays for good.
2. **[droplet]** before building anything new, keep the old keeper image and run it for the old id, so that the old program's fills,
   forfeits and sweeps continue (not tested; use the old `ZK_MARKET_SOURCES` and `ZK_RPC_URL` values from `zk.env`, and leave out
   `--env-file zk-keeper.env` if there is no such file):

   ```bash
   cd /opt/ringside/ringside/deploy
   docker image inspect ringside-zk-keeper:pre-restart >/dev/null 2>&1 || docker tag ringside-zk-keeper:local ringside-zk-keeper:pre-restart
   docker compose --profile zk stop zk-keeper
   docker run -d --name zk-keeper-old --restart unless-stopped --network ringside_default \
     --read-only --cap-drop ALL --security-opt no-new-privileges:true --memory 256m --pids-limit 128 \
     --log-opt max-size=10m --log-opt max-file=3 --env-file zk.env --env-file zk-keeper.env \
     -v /opt/ringside/zk-keeper.json:/run/zk/keeper.json:ro ringside-zk-keeper:pre-restart \
     node dist/zk/keeper-cli.js --rpc "<OLD_ZK_RPC_URL>" --program <OLD_ID> --keypair /run/zk/keeper.json \
     --sources "<OLD_ZK_MARKET_SOURCES>" --interval 10
   docker logs --tail 20 zk-keeper-old
   ```

3. **[droplet]** keep the old page. Copy the build that is being served, with its own proving files, **before** anything new is copied
   into `zk-pilot`. Then get the release commit onto the deploy branch and rebuild only the web server, which adds the `/private-old/`
   route (`deploy/Caddyfile`) and its volume (`deploy/docker-compose.yml`). It reads `ZK_CONNECT_SRC` from `zk.env` as `/private` does.

   ```bash
   mkdir -p /opt/ringside/zk-pilot-old
   cp -a /opt/ringside/zk-pilot/. /opt/ringside/zk-pilot-old/ && diff -r /opt/ringside/zk-pilot /opt/ringside/zk-pilot-old   # founder step 11 also records checksums
   # get the release commit here, then:
   cd /opt/ringside/ringside/deploy && docker compose up -d --build --no-deps caddy
   sha256sum /opt/ringside/zk-pilot/zk/*_final.zkey /opt/ringside/zk-pilot-old/zk/*_final.zkey   # the two sets must be equal now
   curl -sI https://app.ringsideperps.com/private-old/ | head -1
   curl -sI https://app.ringsideperps.com/private-old/zk/open_final.zkey | head -1
   ```

   Open `https://app.ringsideperps.com/private-old/` with a wallet that has a position and check that it is listed. Then tell users:
   **positions opened before the switch are at `https://app.ringsideperps.com/private-old/`** (same wallet, same sign-in). Its open form
   still shows, and every open there is refused.
4. **[laptop]** create a new program keypair and use its address as the new `$ID`:
   `[ -f ~/zk-devnet/new-program.json ] || solana-keygen new --no-bip39-passphrase --silent -o ~/zk-devnet/new-program.json`, then `ID=$(solana address -k ~/zk-devnet/new-program.json)`.
5. Change the program id in **every** one of these places:

   | Where | What |
   |---|---|
   | `programs/ringside_zk_perps/src/lib.rs` | `declare_id!` |
   | `Anchor.toml` | `ringside_zk_perps` under `[programs.devnet]` |
   | **[droplet]** `deploy/zk.env` | `ZK_PROGRAM_ID` (keeper and faucet) |
   | **[droplet]** `deploy/zk-social.env` | `ZK_PROGRAM_ID`, and every address in `ZK_MARKETS` (market addresses derive from the program id) |
   | **[laptop]** page build | `VITE_ZK_PROGRAM_ID` |
   | every later command in this runbook and `docs/zk-devnet.md` | `--program` |

   `client/src/programids.ts` does not list the ZK program, and the client replaces the address inside the IDL with the one it is
   given. `zk/spec/test-params.json`, `tests/fixtures/zk` and `[programs.localnet]` are for tests only: leave them.
6. Build and test as in path A step 4 (`test:zk-int` runs at the new `$ID`, before anything is deployed). Then check the build and the
   keys, and deploy for the first time only on READY (the `&&` stops the deploy otherwise).
   Launch curves of the old size do not hold up a first deploy: `zk-curve-size-check.mjs --zk-program "$ID"` confirms that nothing
   is deployed there and says why no curve can be read.

   The deploy writes the program into a buffer account first. Name that account's key file, so that a deploy that stops halfway
   can be run again as it is, and so that the CLI does not print a seed phrase for a buffer key of its own:

   ```bash
   [ -f ~/zk-devnet/buffer.json ] || solana-keygen new --no-bip39-passphrase --silent -o ~/zk-devnet/buffer.json
   cd client && node scripts/zk-cutover-check.mjs --rpc "$RPC" --program "$ID" --so ../target/deploy/ringside_zk_perps.so --first-deploy && cd .. && \
   solana program deploy target/deploy/ringside_zk_perps.so --program-id ~/zk-devnet/new-program.json \
     --buffer ~/zk-devnet/buffer.json --keypair ~/zk-devnet/deploy-wallet.json --url devnet
   ```

7. **[laptop]** set up the markets and LP again (`docs/zk-devnet.md` step 6 and P3.3; the mint can be reused). This also creates each
   market's extension. Keep the same market ids, or update `ZK_MARKET_SOURCES` and `VITE_ZK_MARKET` to match.
8. Start the new keeper, faucet, social service and page together (path A step 8, without `restore-tiers`), then verify (step 9).
9. **[laptop]** watch the old program's counts. The new checkout cannot read the old accounts by itself, so pass the old build's IDL
   (the file of path A step 1):

   ```bash
   cd client && npm run build && node scripts/zk-cutover-check.mjs --rpc "$RPC" --program <OLD_ID> --skip-local --idl ~/zk-devnet/live-idl.json
   ```

   **[droplet]** once every old account is `Done`, retire the old keeper and page (founder step 21 moves the page away; do not delete it).

### If a step fails

The old program and its accounts are never written by steps 2 to 8, so going back means running the old services again.

- **Step 1.** Run it again for the markets that did not print `set_params: ... ok`. To give up on the move, `restore-tiers` each market
  with the tiers step 1 printed (`--idl ~/zk-devnet/live-idl.json`).
- **Steps 2 and 3** (droplet). The kept image is not overwritten. Copy the kept page again only while `/opt/ringside/zk-pilot` still holds the old page. To go back:
  `docker rm -f zk-keeper-old`, then `docker tag ringside-zk-keeper:pre-restart ringside-zk-keeper:local` and
  `docker compose --profile zk up -d --no-build zk-keeper` (not tried: no Docker where this was rehearsed).
- **Step 6, the deploy stops halfway.** The rent sits in the buffer account. Run the same command again and it carries on. Or give up and
  take the SOL back: `solana program close --buffers --keypair ~/zk-devnet/deploy-wallet.json --url devnet` (it closes every buffer of that wallet).
- **After the deploy, before anyone opens.** Nothing has to be undone on chain: leave the old page and keeper running. To recover the
  rent, `solana program close <ID> --bypass-warning --keypair ~/zk-devnet/deploy-wallet.json --url devnet`. That is permanent: the address can never
  be used again ("use a new Program Id"), so a retry needs a new program key and a new build. Move the closed key aside
  first (`mv ~/zk-devnet/new-program.json ~/zk-devnet/new-program-closed.json`), then start again at founder step 0.
- **After a position is open on the new program,** do not close it. Fix forward with `scripts/zk-upgrade.sh`, under its drain check.

### Founder steps, one line each

Path B above, as single lines to paste, in order. Where they differ from the text above, follow these. There is **nothing to fill in**.
Every line works in a new shell and can be pasted again if it stopped halfway. No line holds a key or a seed phrase: keys are files,
named by path. A line that refuses or fails ends with a `STOP:` message saying what to do next. ⚠ marks a step that changes what is live or spends SOL: get the founder's go-ahead first. Laptop lines are for
**WSL/Ubuntu only** (they use GNU `sed`, `stat` and `sha256sum`). Rehearsed on a local validator and against stand-ins for `ssh`,
Docker and the Solana tools; the **[droplet]** Docker and Caddy lines have never been run on the real thing.

**Before you start.** Laptop: the release on `main` must hold these steps and `client/scripts/zk-restart-markets.mjs`; Agave 4.3.0 or
later (`solana`, `solana-test-validator`, `spl-token`), `cargo-build-sbf` with `--arch`, `anchor` 0.31.1, node 22, `ssh` to the droplet.
With `avm`, do not type `anchor` yourself: avm's `anchor` also switches the Solana version (0.31.1 to 2.1.0). These steps run
`~/.avm/bin/anchor-0.31.1` directly. If a line stops because the Solana version is wrong, it prints the command that puts 4.4.1 back.
Laptop files:
in `~/zk-devnet/` the files `deploy-wallet.json`, `authority.json` and the folder `circuit-freeze-v1` (the kept proving files). Droplet:
`/opt/ringside/backup-age.pub` exists (the backup in step 8 refuses without it) and `age` is installed.

**SOL.** Deploy wallet: the first deploy costs **6.468847 SOL** (program data 6.46303512, program account 0.00114144, the rest fees;
928,424 bytes, measured on a local validator). Hold **7 SOL**. Authority: **0.01916 SOL per market** to create (0.154 SOL for eight),
plus about 0.02 SOL a day for each running keeper's marks. Hold **1 SOL**. A later upgrade needs about 6.47 SOL again for its buffer,
which comes back.

**0. [laptop]** make the new program's key if there is none yet, and write the settings file. Prints the new program's address.
It never overwrites a key. Keep `new-program.json` with the other key files. It asks devnet whether the
address is free, and stops if a program there is closed or is not this restart's. A few seconds.

```bash
mkdir -p ~/zk-devnet && { [ -f ~/zk-devnet/new-program.json ] || solana-keygen new --no-bip39-passphrase --silent -o ~/zk-devnet/new-program.json; } && ID=$(solana address -k ~/zk-devnet/new-program.json) && { if seen=$(solana account $ID --url devnet 2>&1); then { solana program show $ID --keypair ~/zk-devnet/deploy-wallet.json --url devnet >/dev/null || { echo "STOP: the program at this address is closed, or devnet did not answer. If the line above says closed, run  mv ~/zk-devnet/new-program.json ~/zk-devnet/new-program-closed-\$(date +%s).json  and paste step 0 again."; false; }; } && { grep -qx "export ID=$ID" ~/zk-devnet/cutover.env 2>/dev/null || { echo "STOP: a program was deployed at this address before this restart. Run  mv ~/zk-devnet/new-program.json ~/zk-devnet/new-program-used-\$(date +%s).json  and paste step 0 again. If step 15 of THIS restart deployed it and cutover.env is lost, ask first."; false; }; }; else [[ $seen == *AccountNotFound* && $seen != *"error sending"* ]] || { echo "$seen"; echo "STOP: devnet did not answer, so it is not known whether the address is free. Paste the line again."; false; }; fi; } && printf '%s\n' "export ID=$ID" 'export OLD=5W81v1LjznaK8m4cbxLVeFUgzF1w8hjRwze2fzPpPbUM' 'export RPC=https://api.devnet.solana.com' 'export HOST=root@app.ringsideperps.com' 'export REPO=$HOME/ringside-zk' 'export KEYS=$HOME/zk-devnet/circuit-freeze-v1' > ~/zk-devnet/cutover.env && . ~/zk-devnet/cutover.env && echo $ID || { echo "STOP: step 0 did not finish. Do what the message above says; if there is none, paste the line again, and if it stops again, ask."; false; }
```

#### Read-only and local (safe to stop after any of these)

**1. [laptop]** get the release, check the launch curves and then the real old program on devnet (read only). About 3 minutes. A
`READY:` line for the curves (**if it says `NOT READY` there, stop and ask**). While nothing is deployed at the new address, curves
of the old size pass, and the line says why: the program reads a curve only for a market priced from a perps market, and it cannot
create one. Then `N market(s). ZkAccounts by status: ...` and which markets take new opens. While any account is not `Done` it ends
with `NOT READY: ... still need a proof` and a failing exit, which is expected here; with every account `Done` it ends `READY:`.
Stop if it prints `cannot be decoded`,
`no program`, or a count error. After step 3, use step 20 to look at the old program. If you do run step 1 again and `main` has moved,
run steps 3 to 7 again.

```bash
. ~/zk-devnet/cutover.env && { cd $REPO && git fetch origin && { { [ "$(git log -1 --format=%s)" = "devnet: new private program id" ] && [ "$(git rev-parse HEAD~1)" = "$(git rev-parse origin/main)" ]; } || git checkout -B zk-restart origin/main; } && echo "export REL=$(git rev-parse origin/main)" >> ~/zk-devnet/cutover.env && git show origin/zk-devnet-deploy-v6:target/idl/ringside_zk_perps.json > ~/zk-devnet/live-idl.json && cd client && npm ci && npm run build && node scripts/zk-curve-size-check.mjs --rpc $RPC --zk-program $ID || { echo "STOP: step 1 did not finish. Do what the message above says; if there is none, paste the line again, and if it stops again, ask."; false; }; } && { node scripts/zk-cutover-check.mjs --rpc $RPC --program $OLD --skip-local --idl ~/zk-devnet/live-idl.json || { echo "Read the lines above: still need a proof is expected, go on to step 2. STOP and ask if they say cannot be decoded, no program, or a count is wrong."; false; }; }
```

**2. [laptop]** save the old markets and their parameters (read only; it must be done before step 9). 1 minute. One `market ...` line
each, the mint, and the LP seed the new markets need. If it says a market has no label (one delisted earlier), add it by hand: paste the
line again, and just before the closing quote of `--labels` type a comma, the address from the message, a colon and its coin. If it says
`invalid params`, stop. After step 9 it refuses, and the file saved before stays.

```bash
. ~/zk-devnet/cutover.env && cd $REPO/client && node scripts/zk-restart-markets.mjs save --rpc $RPC --program $OLD --idl ~/zk-devnet/live-idl.json --labels "$(ssh $HOST "sed -n 's/^ZK_MARKETS=//p' /opt/ringside/ringside/deploy/zk-social.env")" --out ~/zk-devnet/old-markets.json || { echo "STOP: step 2 did not finish. Do what the message above says; if there is none, paste the line again, and if it stops again, ask."; false; }
```

**3. [laptop]** keep any old proving files, set the new id, build, and check the proving files. About 5 minutes. Ends with `928424` and
a hash (the hash depends on the id, so there is none to compare with). Stop on any other size unless the release has changed the
program. Old proving files found in the checkout are copied to `~/zk-devnet/old-proving-files` first.

```bash
. ~/zk-devnet/cutover.env && cd $REPO && ( [ -e ~/zk-devnet/old-proving-files.ok ] && exit 0; for d in zk/build client/app/public/zk; do [ -d $d ] && ! cmp -s $d/open_final.zkey $KEYS/open_final.zkey || continue; n=~/zk-devnet/old-proving-files/${d//\//-}; mkdir -p $n && cp -a $d/. $n/ && diff -r $d $n || exit 1; done; touch ~/zk-devnet/old-proving-files.ok ) && sed -i 's/^declare_id!("[A-Za-z0-9]*");/declare_id!("'"$ID"'");/' programs/ringside_zk_perps/src/lib.rs && sed -i "/^\[programs.devnet\]/,/^\[programs.mainnet\]/ s/^ringside_zk_perps = \".*\"/ringside_zk_perps = \"$ID\"/" Anchor.toml && grep -q 'declare_id!("'"$ID"'")' programs/ringside_zk_perps/src/lib.rs && (cd $KEYS && sha256sum --quiet -c SHA256SUMS) && mkdir -p zk/build && cp -R $KEYS/. zk/build/ && (cd zk && npm ci && npm run check-vk) && (. scripts/sbf-common.sh && require_sbf_toolchain && sbf_build -p ringside_zk_perps -- --features devnet && require_sbpfv3 target/deploy/ringside_zk_perps.so) && { git diff --quiet HEAD || git commit -qam "devnet: new private program id"; } && stat -c %s target/deploy/ringside_zk_perps.so && sha256sum target/deploy/ringside_zk_perps.so || { echo "STOP: step 3 did not finish. Do what the message above says; if there is none, paste the line again, and if it stops again, ask."; false; }
```

**4. [laptop]** real proofs against this build on a local validator. 1 minute. Prints `[zk-int] PASS`.

```bash
. ~/zk-devnet/cutover.env && cd $REPO/client && ZK_LOCALNET_PROGRAM_ID=$ID npm run test:zk-int || { echo "STOP: step 4 did not finish. Do what the message above says; if there is none, paste the line again, and if it stops again, ask."; false; }
```

**5. [laptop]** build the new page: passkeys and the price proxy off, and the link to the old page on. 1 minute. Prints `✓ built`. Check
`client/.env` holds no other `VITE_ZK_*` value. If the droplet's `zk.env` sets `ZK_CONNECT_SRC`, put that RPC in place of the devnet one
in step 0's line, then run steps 0 to 5 again.

```bash
. ~/zk-devnet/cutover.env && cd $REPO/client && AUTH=$(solana-keygen pubkey ~/zk-devnet/authority.json) && npm run zk:artifacts && VITE_ZK_OLD_PAGE=1 VITE_ZK_PASSKEY_RP_ID= VITE_ZK_HERMES_PROXY= VITE_PAPER_ONLY=1 VITE_ZK_PILOT=1 VITE_NETWORK=mainnet VITE_RINGSIDE_DOMAIN=app.ringsideperps.com VITE_ZK_PROGRAM_ID=$ID VITE_ZK_RPC=$RPC VITE_ZK_MARKET=1 VITE_ZK_AUTHORITY=$AUTH npx vite build || { echo "STOP: step 5 did not finish. Do what the message above says; if there is none, paste the line again, and if it stops again, ask."; false; }
```

**6. [laptop]** the gates for a first deploy, and the price of it (read only). 1 minute. Two `READY:` lines, the rent for 928469 bytes
(6.46303512 SOL; if devnet says otherwise, fund for what it says), and both balances. To add devnet SOL:
`solana airdrop 2 ~/zk-devnet/deploy-wallet.json --url devnet` (rate limited) or a devnet faucet.

```bash
. ~/zk-devnet/cutover.env && cd $REPO && node client/scripts/zk-cutover-check.mjs --rpc $RPC --program $ID --so target/deploy/ringside_zk_perps.so --first-deploy && node client/scripts/zk-curve-size-check.mjs --rpc $RPC --zk-program $ID && solana rent 928469 --url devnet && solana balance -k ~/zk-devnet/deploy-wallet.json --url devnet && solana balance -k ~/zk-devnet/authority.json --url devnet || { echo "STOP: step 6 did not finish. Do what the message above says; if there is none, paste the line again, and if it stops again, ask."; false; }
```

**7. [laptop]** copy the settings to the droplet (no key in them). Instant.

```bash
. ~/zk-devnet/cutover.env && { grep -q '^export REL=' ~/zk-devnet/cutover.env || { echo "STOP: cutover.env has no release commit. Run step 1, then this step."; false; }; } && scp ~/zk-devnet/cutover.env $HOST:/opt/ringside/cutover.env || { echo "STOP: step 7 did not finish. Do what the message above says; if there is none, paste the line again, and if it stops again, ask."; false; }
```

**8. [droplet]** note what is running, check the disk and back up the database. 1 minute. The checked out commit, the running
containers, the disk, and a last line `backup ok:`. **Stop if less than 5 GB is free or there is no `backup ok` line.** Do not run
`deploy/update.sh` from here until step 21.

```bash
cd /opt/ringside/ringside && git status -sb | head -5 && git log --oneline -1 && cd deploy && docker compose --profile zk ps && df -h / && docker system df && bash backup.sh || { echo "STOP: step 8 did not finish. Do what the message above says; if there is none, paste the line again, and if it stops again, ask."; false; }
```

#### The switch (go-ahead needed)

**9. ⚠ [laptop]** block new opens on the old program. 1 minute. `set_params: market N ok` for each. Testers now see
"Simulation failed." on an open. Safe to stop after it.

```bash
. ~/zk-devnet/cutover.env && cd $REPO/client && node scripts/zk-restart-markets.mjs block --rpc $RPC --program $OLD --idl ~/zk-devnet/live-idl.json --keypair ~/zk-devnet/authority.json --from ~/zk-devnet/old-markets.json || { echo "STOP: step 9 did not finish. Do what the message above says; if there is none, paste the line again, and if it stops again, ask."; false; }
```

To open the old markets again (rollback of step 9):

```bash
. ~/zk-devnet/cutover.env && cd $REPO/client && node scripts/zk-restart-markets.mjs restore --rpc $RPC --program $OLD --idl ~/zk-devnet/live-idl.json --keypair ~/zk-devnet/authority.json --from ~/zk-devnet/old-markets.json && ssh $HOST rm -f /opt/ringside/old-program-done || { echo "STOP: the rollback of step 9 did not finish. Do what the message above says; if there is none, paste the line again, and if it stops again, ask."; false; }
```

**10. ⚠ [droplet]** keep the running images, and move the old keeper into its own container with today's image and settings. 2 minutes.
The last lines are its log: `keeper up: ...`. Safe to stop after it.

```bash
. /opt/ringside/cutover.env && cd /opt/ringside/ringside/deploy && { grep -qx "ZK_PROGRAM_ID=$OLD" zk.env || { echo "STOP: zk.env does not name the old program. Do not run step 10 now."; false; }; } && for i in zk-keeper social web; do docker image inspect ringside-$i:pre-restart >/dev/null 2>&1 || docker tag ringside-$i:local ringside-$i:pre-restart || break; done && docker image inspect ringside-zk-keeper:pre-restart ringside-social:pre-restart ringside-web:pre-restart >/dev/null && { docker inspect zk-keeper-old >/dev/null 2>&1 || { docker tag ringside-zk-keeper:pre-restart ringside-zk-keeper:local && docker compose --profile zk run -d --no-deps --name zk-keeper-old zk-keeper; }; } && docker start zk-keeper-old && docker update --restart unless-stopped zk-keeper-old && docker compose --profile zk stop zk-keeper && sleep 30 && docker logs --tail 20 zk-keeper-old || { echo "STOP: step 10 did not finish. Do what the message above says; if there is none, paste the line again, and if it stops again, ask."; false; }
```

Rollback of step 10 (refused after step 17; to go forward again, run step 10):

```bash
. /opt/ringside/cutover.env && cd /opt/ringside/ringside/deploy && { grep -qx "ZK_PROGRAM_ID=$OLD" zk.env || { echo "STOP: the switch has been made. Use the rollback of steps 17 and 18."; false; }; } && docker tag ringside-zk-keeper:pre-restart ringside-zk-keeper:local && docker compose --profile zk up -d --no-build --no-deps zk-keeper && { ! docker inspect zk-keeper-old >/dev/null 2>&1 || docker rm -f zk-keeper-old; } || { echo "STOP: the rollback of step 10 did not finish. Do what the message above says; if there is none, paste the line again, and if it stops again, ask."; false; }
```

**11. [droplet]** keep the old page with its proving files, **before** anything new is copied. Instant. Prints `kept copy complete` and
lists `assets private.html zk`. Changes nothing live. If it does not print that, stop.

```bash
. /opt/ringside/cutover.env && { [ -s /opt/ringside/zk-pilot-old.sha256 ] || { { grep -qx "ZK_PROGRAM_ID=$OLD" /opt/ringside/ringside/deploy/zk.env || { echo "STOP: the switch has been made and there is no complete kept copy. Ask."; false; }; } && { [ -s /opt/ringside/zk-pilot/private.html ] || { echo "STOP: there is no page in /opt/ringside/zk-pilot. Ask."; false; }; } && mkdir -p /opt/ringside/zk-pilot-old && cp -a /opt/ringside/zk-pilot/. /opt/ringside/zk-pilot-old/ && diff -r /opt/ringside/zk-pilot /opt/ringside/zk-pilot-old && (cd /opt/ringside/zk-pilot-old && find . -type f -exec sha256sum {} + > ../zk-pilot-old.tmp) && mv /opt/ringside/zk-pilot-old.tmp /opt/ringside/zk-pilot-old.sha256; }; } && (cd /opt/ringside/zk-pilot-old && sha256sum --quiet -c ../zk-pilot-old.sha256) && echo "kept copy complete" && ls /opt/ringside/zk-pilot-old || { echo "STOP: step 11 did not finish. Do what the message above says; if there is none, paste the line again, and if it stops again, ask."; false; }
```

**12. [droplet]** get the release code and build the images, without starting any. Several minutes. Nothing live changes. If it stops at
the merge, stop.

```bash
. /opt/ringside/cutover.env && cd /opt/ringside/ringside && { docker image inspect ringside-zk-keeper:pre-restart ringside-social:pre-restart ringside-web:pre-restart >/dev/null || { echo "STOP: the running images are not kept yet. Run step 10, then this step."; false; }; } && { [ -n "$REL" ] || { echo "STOP: there is no release commit here. Run steps 1 and 7 again."; false; }; } && { [ -s /opt/ringside/pre-cutover.commit ] || { git rev-parse HEAD > /opt/ringside/pre-cutover.tmp && mv /opt/ringside/pre-cutover.tmp /opt/ringside/pre-cutover.commit; }; } && git fetch origin && git checkout main && git merge --ff-only "$REL" && { [ "$(git rev-parse HEAD)" = "$REL" ] || { echo "STOP: this checkout is past the release"; false; }; } && cd deploy && docker compose --profile zk build social zk-keeper zk-faucet caddy || { echo "STOP: step 12 did not finish. Do what the message above says; if there is none, paste the line again, and if it stops again, ask."; false; }
```

Rollback of step 12 (only before step 14, refused after step 17; to go forward again, run step 12):

```bash
. /opt/ringside/cutover.env && cd /opt/ringside/ringside/deploy && { grep -qx "ZK_PROGRAM_ID=$OLD" zk.env || { echo "STOP: the switch has been made. Use the rollback of steps 17 and 18."; false; }; } && cd .. && git checkout --detach "$(cat /opt/ringside/pre-cutover.commit)" && docker tag ringside-zk-keeper:pre-restart ringside-zk-keeper:local && docker tag ringside-social:pre-restart ringside-social:local && docker tag ringside-web:pre-restart ringside-web:local || { echo "STOP: the rollback of step 12 did not finish. Do what the message above says; if there is none, paste the line again, and if it stops again, ask."; false; }
```

**13. [droplet]** validate the web server's config. Under a minute. Must print `Valid configuration`. **If it does not, stop: do not
start or reload the web server.** A file Caddy rejects takes the whole site down.

```bash
cd /opt/ringside/ringside/deploy && docker compose run --rm --no-deps caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile || { echo "STOP: step 13 did not finish. Do what the message above says; if there is none, paste the line again, and if it stops again, ask."; false; }
```

**14. ⚠ [droplet]** start the new web server: it adds `/private-old/`, and it serves the release's build of the main app too. 1 minute,
with a few seconds of downtime. Ends with `6 of 6 proving files served as kept`. Then open `https://app.ringsideperps.com/private-old/`
with a wallet that has a position and see it listed.

```bash
cd /opt/ringside/ringside/deploy && docker compose up -d --no-deps caddy && sleep 10 && curl -sfI https://app.ringsideperps.com/private-old/ >/dev/null && n=0 && for f in open.wasm refresh.wasm settle.wasm open_final.zkey refresh_final.zkey settle_final.zkey; do if [ "$(curl -sf https://app.ringsideperps.com/private-old/zk/$f | sha256sum)" = "$(sha256sum < /opt/ringside/zk-pilot-old/zk/$f)" ]; then n=$((n+1)); else echo "BAD $f"; fi; done && echo "$n of 6 proving files served as kept" && [ $n = 6 ] || { echo "STOP: step 14 did not finish. Do what the message above says; if there is none, paste the line again, and if it stops again, ask."; false; }
```

Rollback of step 14 (refused after step 17; to go forward again, run steps 12 and 14):

```bash
. /opt/ringside/cutover.env && cd /opt/ringside/ringside/deploy && { grep -qx "ZK_PROGRAM_ID=$OLD" zk.env || { echo "STOP: the switch has been made. Use the rollback of steps 17 and 18."; false; }; } && docker tag ringside-web:pre-restart ringside-web:local && docker compose up -d --no-build --no-deps caddy || { echo "STOP: the rollback of step 14 did not finish. Do what the message above says; if there is none, paste the line again, and if it stops again, ask."; false; }
```

**14b. [laptop]** tell testers, **and wait at least a day before step 17** (steps 15 and 16 can be done while you wait): *positions
opened before the restart will be at `https://app.ringsideperps.com/private-old/` (same wallet, same sign-in). Use that page from now on,
and reload any tab that still has the old `/private` open: after the switch such a tab would fetch the new proving files and its proofs
would fail. A finished position can still hold its small SOL rent deposit: where that page shows "Done: reclaim rent", that takes it back.*

The day's wait is for owners of live positions. The line below reads the old program (read only, and it leaves no mark on the droplet:
step 21 still needs step 20). If it ends `NOBODY HAS A POSITION TO MOVE`, which it does only after step 9 has blocked new opens and with
every account `Done`, the wait can be skipped; still send the message. A `Done` account is owed no test USDC by the old program. Only the
rent deposit can be left in it, and after step 21 has moved the old page away there is no button for it.

```bash
. ~/zk-devnet/cutover.env && cd $REPO/client && { seen=$(node scripts/zk-cutover-check.mjs --rpc $RPC --program $OLD --skip-local --idl ~/zk-devnet/live-idl.json); rc=$?; echo "$seen"; [ $rc = 0 ] && [[ $seen == *"New opens are blocked on every market."* ]]; } && echo "NOBODY HAS A POSITION TO MOVE: the wait can be skipped. Still send the message." || { echo "STOP: the check did not finish with every account Done and new opens blocked, so do not skip the wait: send the message and wait at least a day before step 17."; false; }
```

**15. ⚠ [laptop]** deploy the new program. It runs the first-deploy gate first. Spends the SOL above. Time on devnet not measured; allow
10 minutes. Ends with `Program Id:` and your address, and `Data Length: 928424`. If it stops halfway, run the same line again. Once the
deploy has finished, the line stops with `is already on this cluster`: go on to step 16. To give up: see "If a step fails". Safe to stop
after it: nothing uses the program yet.

```bash
. ~/zk-devnet/cutover.env && cd $REPO && { [ "$(solana address -k ~/zk-devnet/new-program.json)" = "$ID" ] || { echo "STOP: new-program.json is not the key of the address in cutover.env. Run steps 0 to 5 again."; false; }; } && node client/scripts/zk-cutover-check.mjs --rpc $RPC --program $ID --so target/deploy/ringside_zk_perps.so --first-deploy && node client/scripts/zk-curve-size-check.mjs --rpc $RPC --zk-program $ID && { [ -f ~/zk-devnet/buffer.json ] || solana-keygen new --no-bip39-passphrase --silent -o ~/zk-devnet/buffer.json; } && solana program deploy target/deploy/ringside_zk_perps.so --program-id ~/zk-devnet/new-program.json --buffer ~/zk-devnet/buffer.json --keypair ~/zk-devnet/deploy-wallet.json --url devnet && solana program show $ID --keypair ~/zk-devnet/deploy-wallet.json --url devnet || { echo "STOP: step 15 did not finish. Do what the message above says; if there is none, paste the line again, and if it stops again, ask."; false; }
```

**16. ⚠ [laptop]** mint the LP seed (test USDC, once), then create the same markets with the same parameters and put their list on the
droplet. 3 minutes. The first line prints `LP seed minted`, the second ends with a `ZK_MARKETS=...` line.

```bash
. ~/zk-devnet/cutover.env && { [ -e ~/zk-devnet/lp-minted-$ID ] || { MINT=$(node -p "require('$HOME/zk-devnet/old-markets.json').markets[0].mint") && LP=$(node -p "require('$HOME/zk-devnet/old-markets.json').markets.reduce((n,m)=>n+(m.tier==='major'?1000000:300000),0)") && ATA=$(spl-token address --token $MINT --owner $(solana-keygen pubkey ~/zk-devnet/authority.json) --verbose --url devnet | awk '/[Aa]ssociated/{print $NF}') && [ -n "$ATA" ] && spl-token mint $MINT $LP $ATA --mint-authority ~/zk-devnet/authority.json --fee-payer ~/zk-devnet/authority.json --url devnet && touch ~/zk-devnet/lp-minted-$ID; }; } && echo "LP seed minted" || { echo "STOP: the first line of step 16 did not finish. Do what the message above says; if there is none, paste the line again, and if it stops again, ask."; false; }
```

```bash
. ~/zk-devnet/cutover.env && cd $REPO/client && node scripts/zk-restart-markets.mjs create --rpc $RPC --program $ID --keypair ~/zk-devnet/authority.json --admin-keypair ~/zk-devnet/deploy-wallet.json --from ~/zk-devnet/old-markets.json --out ~/zk-devnet/new-markets.env && scp ~/zk-devnet/new-markets.env $HOST:/opt/ringside/new-markets.env.tmp && ssh $HOST mv /opt/ringside/new-markets.env.tmp /opt/ringside/new-markets.env || { echo "STOP: the second line of step 16 did not finish. Do what the message above says; if there is none, paste the line again, and if it stops again, ask."; false; }
```

**17. ⚠ [droplet]** point the services at the new program, move the old page out of `/private`, and start them. 2 minutes. It changes
nothing unless the kept copy, the market list, the settings and the release are all in order. Prints the new id and markets, then the
logs: `keeper up: ...`. `/private` is down until step 18, so have step 18 ready. The web server is not restarted. Pasted again after the switch it changes only the program id and the market list, so settings added
since are kept.

```bash
. /opt/ringside/cutover.env && cd /opt/ringside/ringside/deploy && { [ -n "$ID" ] || { echo "STOP: cutover.env has no program id. Run steps 0, 1 and 7 again."; false; }; } && { [ "$(git rev-parse HEAD)" = "$REL" ] || { echo "STOP: this checkout is not the release. Run step 12, then this step."; false; }; } && { [ "$(docker inspect -f '{{.State.Running}}' zk-keeper-old)" = true ] || { echo "STOP: the old keeper, zk-keeper-old, is not running. Before the switch: run step 10, then step 12, then this step. After it: docker start zk-keeper-old."; false; }; } && { { [ "$(docker image inspect -f '{{.Id}}' ringside-zk-keeper:local)" != "$(docker image inspect -f '{{.Id}}' ringside-zk-keeper:pre-restart)" ] && [ "$(docker image inspect -f '{{.Id}}' ringside-social:local)" != "$(docker image inspect -f '{{.Id}}' ringside-social:pre-restart)" ]; } || { echo "STOP: the release images are not built. Run step 12, then this step."; false; }; } && { (cd /opt/ringside/zk-pilot-old && sha256sum --quiet -c ../zk-pilot-old.sha256) || { echo "STOP: the kept copy of the old page does not match its checksums. Do not go on; ask."; false; }; } && { grep -q '^ZK_MARKETS=.' /opt/ringside/new-markets.env || { echo "STOP: there is no market list here. Run step 16 again."; false; }; } && { ! grep -qx "ZK_PROGRAM_ID=$OLD" zk.env || { cp zk.env /opt/ringside/zk.env.pre-cutover.tmp && mv /opt/ringside/zk.env.pre-cutover.tmp /opt/ringside/zk.env.pre-cutover; }; } && { ! grep -qx "ZK_PROGRAM_ID=$OLD" zk-social.env || { cp zk-social.env /opt/ringside/zk-social.env.pre-cutover.tmp && mv /opt/ringside/zk-social.env.pre-cutover.tmp /opt/ringside/zk-social.env.pre-cutover; }; } && { [ -s /opt/ringside/zk.env.pre-cutover ] && [ -s /opt/ringside/zk-social.env.pre-cutover ] || { echo "STOP: there is no copy of the settings from before the switch. Ask."; false; }; } && sed -i "s/^ZK_PROGRAM_ID=.*/ZK_PROGRAM_ID=$ID/" zk.env zk-social.env && sed -i "s/^ZK_MARKETS=.*/$(cat /opt/ringside/new-markets.env)/" zk-social.env && grep -qx "ZK_PROGRAM_ID=$ID" zk.env && grep -qx "ZK_PROGRAM_ID=$ID" zk-social.env && grep -qxF "$(cat /opt/ringside/new-markets.env)" zk-social.env && grep -E "^ZK_(PROGRAM_ID|MARKETS)=" zk.env zk-social.env && { { [ -e /opt/ringside/zk-pilot/private.html ] && ! cmp -s /opt/ringside/zk-pilot/private.html /opt/ringside/zk-pilot-old/private.html; } || { d=$(mktemp -d /opt/ringside/zk-pilot-retired-$(date +%Y%m%d-%H%M%S)-XXXX) && find /opt/ringside/zk-pilot -mindepth 1 -maxdepth 1 -exec mv -t "$d" {} +; }; } && docker compose --profile zk up -d --no-deps social zk-keeper zk-faucet && sleep 30 && docker compose --profile zk logs --tail 10 zk-keeper social || { echo "STOP: step 17 did not finish. Do what the message above says; if there is none, paste the line again, and if it stops again, ask."; false; }
```

**18. ⚠ [laptop]** put the new page at `/private`. 2 minutes. Then open it, check there is no "don't match" notice, and open, refresh,
close and settle the smallest position.

```bash
. ~/zk-devnet/cutover.env && cd $REPO/client && { ssh $HOST "grep -qx ZK_PROGRAM_ID=$ID /opt/ringside/ringside/deploy/zk.env && { test -s /opt/ringside/zk-pilot-old.sha256 || test -e /opt/ringside/old-program-done; }" || { echo "STOP: the droplet has not been switched to this program. Run step 17 first."; false; }; } && { grep -rqF "$ID" dist-app/assets || { echo "STOP: dist-app is not built for this program. Run step 5, then this step."; false; }; } && rsync -a dist-app/zk dist-app/assets $HOST:/opt/ringside/zk-pilot/ && rsync -a dist-app/private.html $HOST:/opt/ringside/zk-pilot/ || { echo "STOP: step 18 did not finish. Do what the message above says; if there is none, paste the line again, and if it stops again, ask."; false; }
```

Rollback of steps 17 and 18, while nobody has a position on the new program. It puts the two settings files back as they were just
before the switch: a setting added since has to be added again. The old markets stay blocked: to open them again, also run the
rollback of step 9. **To try the switch again**, if you opened the old markets run step 9 first; then run steps 10, 12, 17 and 18, in
that order.

```bash
cd /opt/ringside/ringside/deploy && { (cd /opt/ringside/zk-pilot-old && sha256sum --quiet -c ../zk-pilot-old.sha256) || { echo "STOP: the kept copy of the old page does not match its checksums. Do not go on; ask."; false; }; } && [ -s /opt/ringside/zk.env.pre-cutover ] && [ -s /opt/ringside/zk-social.env.pre-cutover ] && docker image inspect ringside-zk-keeper:pre-restart ringside-social:pre-restart >/dev/null && cp /opt/ringside/zk.env.pre-cutover zk.env && cp /opt/ringside/zk-social.env.pre-cutover zk-social.env && d=$(mktemp -d /opt/ringside/zk-pilot-retired-$(date +%Y%m%d-%H%M%S)-XXXX) && find /opt/ringside/zk-pilot -mindepth 1 -maxdepth 1 -exec mv -t "$d" {} + && cp -a /opt/ringside/zk-pilot-old/. /opt/ringside/zk-pilot/ && docker tag ringside-zk-keeper:pre-restart ringside-zk-keeper:local && docker tag ringside-social:pre-restart ringside-social:local && docker compose --profile zk up -d --no-build --no-deps social zk-keeper zk-faucet && { ! docker inspect zk-keeper-old >/dev/null 2>&1 || docker rm -f zk-keeper-old; } || { echo "STOP: the rollback of steps 17 and 18 did not finish. Do what the message above says; if there is none, paste the line again, and if it stops again, ask."; false; }
```

**19.** Tell testers again: *positions opened before the restart are at `https://app.ringsideperps.com/private-old/` (same wallet, same
sign-in); the new page has a link to it. After "Settle and collect" there, reload the page: the card can keep showing its old state
although it went through.*

**20. [laptop]** watch the old program until every account is `Done` (read only; any time). Only when it says `READY` does it leave a mark
on the droplet, which step 21 needs.

```bash
. ~/zk-devnet/cutover.env && cd $REPO/client && { node scripts/zk-cutover-check.mjs --rpc $RPC --program $OLD --skip-local --idl ~/zk-devnet/live-idl.json || { ssh $HOST rm -f /opt/ringside/old-program-done; echo "STOP: the old program still has accounts to finish, or could not be read. Do not run step 21; run this again later."; false; }; } && { ssh $HOST touch /opt/ringside/old-program-done || { echo "STOP: the droplet could not be told. Paste the line again."; false; }; }
```

**21. ⚠ [droplet]** only then, retire the old keeper and page. Instant. The page and its proving files are moved to a dated folder, not
deleted.

```bash
{ [ -e /opt/ringside/old-program-done ] || { echo "STOP: step 20 has not said READY yet."; false; }; } && { ! docker inspect zk-keeper-old >/dev/null 2>&1 || docker rm -f zk-keeper-old; } && d=$(mktemp -d /opt/ringside/zk-pilot-old-retired-$(date +%Y%m%d-%H%M%S)-XXXX) && find /opt/ringside/zk-pilot-old -mindepth 1 -maxdepth 1 -exec mv -t "$d" {} + && { [ ! -e /opt/ringside/zk-pilot-old.sha256 ] || mv /opt/ringside/zk-pilot-old.sha256 "$d.sha256"; } && echo "old page moved to $d" || { echo "STOP: step 21 did not finish. Do what the message above says; if there is none, paste the line again, and if it stops again, ask."; false; }
```

**[laptop]** then take the link to the old page off the new one, which would lead nowhere now: build the page without it with this line,
and run step 18.

```bash
. ~/zk-devnet/cutover.env && cd $REPO/client && AUTH=$(solana-keygen pubkey ~/zk-devnet/authority.json) && npm run zk:artifacts && VITE_ZK_OLD_PAGE= VITE_ZK_PASSKEY_RP_ID= VITE_ZK_HERMES_PROXY= VITE_PAPER_ONLY=1 VITE_ZK_PILOT=1 VITE_NETWORK=mainnet VITE_RINGSIDE_DOMAIN=app.ringsideperps.com VITE_ZK_PROGRAM_ID=$ID VITE_ZK_RPC=$RPC VITE_ZK_MARKET=1 VITE_ZK_AUTHORITY=$AUTH npx vite build || { echo "STOP: the line after step 21 did not finish. Do what the message above says; if there is none, paste the line again, and if it stops again, ask."; false; }
```

No step starts the price proxy (`zk-hermes`, compose profile `zk-hermes`): every command here names its services, and none uses that
profile.

**A later page-only change** (the program unchanged): on the laptop bring the release into the `zk-restart` branch
(`cd ~/ringside-zk && git fetch origin && git merge origin/main`), then run steps 5 and 18 again (after step 21, the line under step
21 in place of step 5).

## Mainnet

Not covered here. Mainnet needs the multi-party ceremony (which must now be run on BLS12-381), SIMD-0388 active on mainnet-beta, and
the audit's sign-off. The same rule applies to any later change of proof system or keys, the ceremony's keys included: it cannot go
over a program with accounts that are not `Done`.
