# Moving the devnet pilot to BLS12-381 proofs (and the market extension)

The runbook for the founder's laptop and the droplet. It has not been run against devnet: these are the steps and the checks, not a
record. It builds on `docs/zk-devnet.md`. Each command says where it runs: **[laptop]** (the repo checkout) or **[droplet]**.

**What changes for a running pilot.** The deployed build takes BN254 proofs and has no market extension account. This build takes
BLS12-381 proofs and needs the extension. Every commitment, position secret, proving key and verifying key changes with the curve.

**Accounts that are not `Done` cannot be settled after the switch.** That is every `PendingOpen`, `Open`, `PendingClose`, `Closed` and
`Forfeited` account: none of them can be refreshed or settled with a BLS12-381 proof. So either drain every account first (path A) or
leave the old program as it is and deploy to a fresh program id (path B).

**Every upgrade of a deployed ZK program goes through a gate.** `scripts/zk-upgrade.sh` (and `scripts/devnet.sh`, whose `anchor deploy`
upgrades it too) runs `client/scripts/zk-cutover-check.mjs` against that program and stops if it fails or cannot read the chain. Do
not run `solana program deploy` on a deployed program id by hand.

The gate asks for a drain only when the proofs change. It reads the deployed program's data account and looks for the verifying keys of
all three circuits, byte for byte as this checkout's `vk.rs` holds them, there and in the build about to be deployed. If all are in both,
it prints `KEYS UNCHANGED`, needs no drain and no local `zk/build` keys, and passes. If any is missing, or anything cannot be read, it
requires the drain. **Unchanged keys do not show that the rest of an upgrade is compatible:** a change to the account layout or to how
the program builds a proof's public inputs can strand accounts too, and the gate does not see it. This switch changes the keys, so the
drain applies.

`--strand-accounts` goes ahead although a drain is required and accounts are not `Done`, after printing how many would be stranded. It
overrides nothing else.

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

- there is a program at the id;
- **SIMD-0388 is active on the cluster.** The verifier calls Solana's BLS12-381 syscalls. The same fact by hand:
  `solana feature status b1sgUiJ3qu7hYm3tNDyyqZNQd6gLGJmJppnLNa93PCQ -u devnet`. If it is not active, stop: `solana program deploy`
  refuses the program (do not pass `--skip-feature-verify`);
- **every account is `Done`**;
- **the laptop's keys agree with the repository** (left out with `--skip-local`): `zk/build/*_final.zkey` must give
  `zk/spec/vkeys/*.json`, and `vk.rs` must be what `zk/scripts/export-vk.mjs` writes from them. The `.zkey` files are not in git, so
  this part fails until step 4.

## Path A: drain, then upgrade in place (same program id, markets and LP kept)

Do the steps in this order. Until step 8, the droplet keeps running the OLD page, keeper and social service: owners can only close and
settle with those. Do not run `deploy/update.sh` or rebuild an image there during the drain.

### 1. Announce a deadline and delist

Tell testers the date, and that they must close and settle before it. **[droplet]** remove the markets from `ZK_MARKETS` in
`deploy/zk-social.env`, then `docker compose up -d social`. Keep the page and keeper up, and leave `ZK_MARKET_SOURCES` as it is.
Delisting only hides the markets: step 2 is what stops new opens.

### 2. Block new opens on chain

The deployed build has no pause instruction. Withdraw each market's LP capital down to what its liable accounts need: every further
`request_open` then fails the payout reserve or the open-interest check, and what is owed stays covered. (This is from reading the
deployed build's code; it has not been run.)

The deployed program's `lp_withdraw` has no market extension account, so the tool needs the **deployed** build's IDL, taken from the
branch the program was built from (`zk-devnet-deploy-v6` at the time of writing). **[laptop]**

```bash
git fetch origin && git show origin/zk-devnet-deploy-v6:target/idl/ringside_zk_perps.json > ~/zk-devnet/live-idl.json
cd client && node scripts/zk-market-admin.mjs lp-withdraw --rpc "$RPC" --program "$ID" --keypair ~/zk-devnet/authority.json \
  --market-id <MARKET_ID> --address <MARKET_ADDRESS> --idl ~/zk-devnet/live-idl.json
```

Run it once per market, and write down each amount (step 8 puts it back). Run it again every day or so: capital that accrues or is no
longer needed makes room for new opens until it is withdrawn too.

### 3. Wait until every account is `Done`

Run the check (above) to watch the counts. Owners close and settle on the page. The keeper fills, forfeits and sweeps. An account
nobody touches is swept to the LP once its window ends: 30 days for `Closed`, 7 days for `Forfeited`. An `Open` position whose owner
keeps refreshing it has no such limit, so chase those owners. If waiting is not acceptable, take path B.

### 4. Build everything from one commit

**[laptop]** on a new deploy branch from the commit being released:

```bash
cd zk && npm ci && npm run setup:dev     # BLS12-381 DEV keys into zk/build, writes zk/spec/vkeys and vk.rs
npm run fixtures                          # tests/fixtures/zk, bound to the dev program id
cd .. && ( . scripts/sbf-common.sh && require_sbf_toolchain && sbf_build -p ringside_zk_perps -- --features devnet && require_sbpfv3 target/deploy/ringside_zk_perps.so )
cd client && npm run test:zk-int          # proves on a local validator (4.3.0 or later) with these keys
```

The DEV-key rule of `docs/zk-devnet.md` step 3 applies: single-contributor keys, devnet only. Then set `declare_id!` to `$ID` and
`Anchor.toml` as in `docs/zk-devnet.md` step 1, commit, and build the program again (the same `sbf_build` line). That ELF check must
pass: devnet refuses anything but SBPFv3.

Build the page and keep the zkey hashes. The page only accepts the proving files it was built with, so run `zk:artifacts` first:

```bash
cd client && npm run zk:artifacts
VITE_PAPER_ONLY=1 VITE_ZK_PILOT=1 VITE_NETWORK=mainnet VITE_RINGSIDE_DOMAIN=app.ringsideperps.com \
VITE_ZK_PROGRAM_ID=$ID VITE_ZK_RPC=$RPC VITE_ZK_MARKET=1 VITE_ZK_AUTHORITY=<AUTHORITY_PUBKEY> npx vite build
cd .. && sha256sum zk/build/open_final.zkey zk/build/refresh_final.zkey zk/build/settle_final.zkey > ~/zk-devnet/zkeys.sha256
```

**[droplet]** get the same commit onto the droplet's deploy branch and build the images, without starting them:

```bash
cd /opt/ringside/ringside/deploy && docker compose --profile zk build social zk-keeper zk-faucet
```

### 5. Take the page down, stop the keeper, check

**[droplet]**

```bash
rm -rf /opt/ringside/zk-pilot/*
cd /opt/ringside/ringside/deploy && docker compose --profile zk stop zk-keeper zk-faucet
```

Wait at least two minutes (more than 150 slots), so that every mark is stale and nobody can open by calling the program directly.
**[laptop]** run the check without `--skip-local`. Go on only on READY:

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

### 8. Restore LP capital, then start keeper, social service and page together

**[laptop]** per market, with the amount written down in step 2 (this build's IDL, so no `--idl`):

```bash
cd client && node scripts/zk-market-admin.mjs lp-deposit --rpc "$RPC" --program "$ID" --keypair ~/zk-devnet/authority.json \
  --market-id <MARKET_ID> --address <MARKET_ADDRESS> --amount <USDC_BASE_UNITS>
```

**[droplet]** put the markets back in `ZK_MARKETS`, then:

```bash
cd /opt/ringside/ringside/deploy && docker compose --profile zk up -d social zk-keeper zk-faucet
```

**[laptop]** and at the same time:

```bash
cd client && rsync -a dist-app/private.html dist-app/zk dist-app/assets root@<droplet>:/opt/ringside/zk-pilot/
```

The keeper, the social service and the page must all be the new build: each recomputes commitments or reads the new accounts. See the
keeper's settings in `docs/zk-devnet.md`, "Upgrade". Compare `sha256sum /opt/ringside/zk-pilot/zk/*_final.zkey` with `zkeys.sha256`.

### 9. Verify

`docs/zk-devnet.md` step 9 and P3.8: open the smallest tier, wait for the fill, refresh, close, settle. The proof is now 192 bytes; a
`request_open` transaction is about 811 bytes (`docs/zk-bls12381.md`, 20 Dec). Ask testers with an open tab to reload.

### Rollback

Only before anyone opens a position on the new build: put `live-before-upgrade.so` back with the same script (copy it to
`target/deploy/ringside_zk_perps.so` first), and restore the previous page, keeper and social images. The check refuses once there are
accounts that are not `Done`. If an upgrade ever went ahead with old accounts still waiting, redeploying the previous build before their
windows end should let them settle again (not tested); that needs `--strand-accounts`, and it strands whatever was opened in between.
A rollback between two builds with the same keys is not held back by the gate.

## Path B: a fresh program id

Use it when positions are still open and waiting is not acceptable. The old program is not touched; the new one starts empty.

**What it costs.** Ringside's page, social service and keeper image move to the new id. From then on, owners of positions on the old
program that are not `Done` cannot close or settle them from Ringside's page. Tell them to settle first.

1. **[droplet]** before building anything new, keep the old keeper image and run it for the old id, so that the old program's fills,
   forfeits and sweeps continue (not tested; use the old `ZK_MARKET_SOURCES` value, and pass `--env-file zk-keeper.env` if you have one):

   ```bash
   cd /opt/ringside/ringside/deploy
   docker tag ringside-zk-keeper:local ringside-zk-keeper:old
   docker compose --profile zk stop zk-keeper
   docker run -d --name zk-keeper-old --restart unless-stopped --network ringside_default \
     -v /opt/ringside/zk-keeper.json:/run/zk/keeper.json:ro ringside-zk-keeper:old \
     node dist/zk/keeper-cli.js --rpc https://api.devnet.solana.com --program <OLD_ID> --keypair /run/zk/keeper.json \
     --sources "<OLD_ZK_MARKET_SOURCES>" --interval 10
   docker logs --tail 20 zk-keeper-old
   ```

2. **[laptop]** create a new program keypair and use its address as the new `$ID`:
   `solana-keygen new --no-bip39-passphrase -o ~/zk-devnet/new-program.json`, then `ID=$(solana address -k ~/zk-devnet/new-program.json)`.
3. Change the program id in **every** one of these places:

   | Where | What |
   |---|---|
   | `programs/ringside_zk_perps/src/lib.rs` | `declare_id!` |
   | `Anchor.toml` | `ringside_zk_perps` under `[programs.devnet]` |
   | **[droplet]** `deploy/zk.env` | `ZK_PROGRAM_ID` (keeper and faucet) |
   | **[droplet]** `deploy/zk-social.env` | `ZK_PROGRAM_ID`, and every address in `ZK_MARKETS` (market addresses derive from the program id) |
   | **[laptop]** page build | `VITE_ZK_PROGRAM_ID` |
   | every command in this runbook and `docs/zk-devnet.md` | `--program` |

   `client/src/programids.ts` does not list the ZK program, and the client replaces the address inside the IDL with the one it is
   given. `zk/spec/test-params.json`, `tests/fixtures/zk` and `[programs.localnet]` are for tests only: leave them.
4. Build as in path A step 4. Then deploy for the first time (`docs/zk-devnet.md` step 4, with `--program-id ~/zk-devnet/new-program.json`):

   ```bash
   solana program deploy target/deploy/ringside_zk_perps.so --program-id ~/zk-devnet/new-program.json \
     --keypair ~/zk-devnet/deploy-wallet.json --url devnet
   ```

5. **[laptop]** set up the markets and LP again (`docs/zk-devnet.md` step 6 and P3.3; the mint can be reused). This also creates each
   market's extension. Keep the same market ids, or update `ZK_MARKET_SOURCES` and `VITE_ZK_MARKET` to match.
6. Start the new keeper, faucet, social service and page together (path A step 8, without `lp-deposit`), then verify (step 9).
7. **[droplet]** once every old account is `Done`: `docker rm -f zk-keeper-old`.

## Mainnet

Not covered here. Mainnet needs the multi-party ceremony (which must now be run on BLS12-381), SIMD-0388 active on mainnet-beta, and
the audit's sign-off. The same rule applies to any later change of proof system or keys, the ceremony's keys included: it cannot go
over a program with accounts that are not `Done`.
