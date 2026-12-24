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
`zk/build` keys, and passes. (An account may carry the 40-byte session opener tail only if the new IDL has sessions.) If a key is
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
  devnet now (435 bytes; this build reads 451). Only the old build can end those, so for them use path B.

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
anchor idl build -p ringside_zk_perps -o target/idl/ringside_zk_perps.json -- --features devnet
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
rm -rf /opt/ringside/zk-pilot/*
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
   docker image inspect ringside-zk-keeper:old >/dev/null 2>&1 || docker tag ringside-zk-keeper:local ringside-zk-keeper:old
   docker compose --profile zk stop zk-keeper
   docker run -d --name zk-keeper-old --restart unless-stopped --network ringside_default \
     --read-only --cap-drop ALL --security-opt no-new-privileges:true --memory 256m --pids-limit 128 \
     --log-opt max-size=10m --log-opt max-file=3 --env-file zk.env --env-file zk-keeper.env \
     -v /opt/ringside/zk-keeper.json:/run/zk/keeper.json:ro ringside-zk-keeper:old \
     node dist/zk/keeper-cli.js --rpc "<OLD_ZK_RPC_URL>" --program <OLD_ID> --keypair /run/zk/keeper.json \
     --sources "<OLD_ZK_MARKET_SOURCES>" --interval 10
   docker logs --tail 20 zk-keeper-old
   ```

3. **[droplet]** keep the old page. Copy the build that is being served, with its own proving files, **before** anything new is copied
   into `zk-pilot`. Then get the release commit onto the deploy branch and rebuild only the web server, which adds the `/private-old/`
   route (`deploy/Caddyfile`) and its volume (`deploy/docker-compose.yml`). It reads `ZK_CONNECT_SRC` from `zk.env` as `/private` does.

   ```bash
   mkdir -p /opt/ringside/zk-pilot-old
   [ -e /opt/ringside/zk-pilot-old/private.html ] || cp -a /opt/ringside/zk-pilot/. /opt/ringside/zk-pilot-old/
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
   `solana-keygen new --no-bip39-passphrase --silent -o ~/zk-devnet/new-program.json`, then `ID=$(solana address -k ~/zk-devnet/new-program.json)`.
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

   The deploy writes the program into a buffer account first. Name that account's key file, so that a deploy that stops halfway
   can be run again as it is, and so that the CLI does not print a seed phrase for a buffer key of its own:

   ```bash
   [ -f ~/zk-devnet/buffer.json ] || solana-keygen new --no-bip39-passphrase --silent -o ~/zk-devnet/buffer.json
   cd client && node scripts/zk-cutover-check.mjs --rpc "$RPC" --program "$ID" --so ../target/deploy/ringside_zk_perps.so --allow-new && cd .. && \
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

   **[droplet]** once every old account is `Done`: `docker rm -f zk-keeper-old` and `rm -rf /opt/ringside/zk-pilot-old/*`.

### If a step fails

The old program and its accounts are never written by steps 2 to 8, so going back means running the old services again.

- **Step 1.** Run it again for the markets that did not print `set_params: ... ok`. To give up on the move, `restore-tiers` each market
  with the tiers step 1 printed (`--idl ~/zk-devnet/live-idl.json`).
- **Steps 2 and 3** (droplet). Both can be run again: the kept image and the kept page are not overwritten. To go back:
  `docker rm -f zk-keeper-old`, then `docker tag ringside-zk-keeper:old ringside-zk-keeper:local` and
  `docker compose --profile zk up -d --no-build zk-keeper` (not tried: no Docker where this was rehearsed).
- **Step 6, the deploy stops halfway.** The rent sits in the buffer account. Run the same command again and it carries on. Or give up and
  take the SOL back: `solana program close --buffers --keypair ~/zk-devnet/deploy-wallet.json --url devnet` (it closes every buffer of that wallet).
- **After the deploy, before anyone opens.** Nothing has to be undone on chain: leave the old page and keeper running. To recover the
  rent, `solana program close <ID> --bypass-warning --keypair ~/zk-devnet/deploy-wallet.json --url devnet`. That is permanent: the address can never
  be used again ("use a new Program Id"), so a retry needs a new program key and a new build.
- **After a position is open on the new program,** do not close it. Fix forward with `scripts/zk-upgrade.sh`, under its drain check.

## Mainnet

Not covered here. Mainnet needs the multi-party ceremony (which must now be run on BLS12-381), SIMD-0388 active on mainnet-beta, and
the audit's sign-off. The same rule applies to any later change of proof system or keys, the ceremony's keys included: it cannot go
over a program with accounts that are not `Done`.
