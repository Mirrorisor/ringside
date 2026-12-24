# Restart rehearsal (path B, this machine only)

Rehearses the devnet restart of the private program at a new address
(`docs/zk-bls12381-cutover.md`, path B): the old program and the new one side by side on a local
validator, with throwaway keys. Nothing is sent to devnet or mainnet.

```bash
(cd client && npm ci)                        # once; the browser harness uses it
bash local-e2e/restart-rehearsal/run.sh      # from the repo root
```

It builds `OLD_REF` (the deployed build) and `NEW_REF` (default `HEAD`: commit first) from `git archive`
copies, so the worktree is not built in. It stops every process it started and removes the ledger on exit.

## What a run covers

1. The old program with positions open, closed, pending close and pending open, using its own page and keeper.
2. The block on new opens, with the new tool and the old IDL.
3. The gates before a first deploy, the deploy (with its cost), markets and LP on the new program.
4. The switch: old page kept at `/private-old/`, new page at `/private`, new services.
5. In headless Chrome: faucet, open, refresh, close, settle and reclaim on the new page; an open that is
   not filled in time, refunded; the old positions closed and settled at `/private-old/`.

## Settings (environment)

| Name | Default | Meaning |
|---|---|---|
| `WORK` | `/tmp/ringside-restart-rehearsal` | Scratch directory: keys, copies, logs, site |
| `KEYS` | `/home/claude/zk-keys/circuit-freeze-v1` | Kept BLS12-381 proving files (read only) |
| `OLD_KEYS` | `/home/claude/zk/zk/build` | The deployed build's BN254 proving files |
| `OLD_REF`, `NEW_REF` | `f66a7f3`, `HEAD` | Commits to rehearse |
| `CARGO_TARGET_DIR` | `$WORK/target` | Cargo output |
| `CARGO_LOCK` | `/tmp/ringside-cargo.lock` | Lock held for each cargo build |
| `OLD_SO`, `NEW_SO` | unset | Reuse built programs instead of building. `NEW_SO` needs the `NEW_PROGRAM_KEYPAIR` it was built for |
| `SKIP_IDL`, `SKIP_TESTS` | unset | Set to skip the IDL comparison, or the integration tests and compute measurement |
| `IDL_TOOLCHAIN` | `stable` | Toolchain for the IDL build (with `RUSTC_BOOTSTRAP=1`) |
| `GOSSIP_PORT` | `18650` | Validator gossip port |
| `KEEP_ON_FAIL` | unset | Seconds to leave services up after a failed browser step |

Ports used: 8899, 8900, 8901, 8443, 8898, 8791, 8792. `OLD_SO`, `NEW_SO` and both `SKIP_` settings make a
quick check of the script and pages only; after a program change, run it with none of them.

## What it does not show

- **The web server.** `static.mjs` is **not Caddy**: it copies the routes and the content security policy
  from `deploy/Caddyfile`. Validate the real file on the server.
- Docker commands, the old keeper run from its Docker image, and anything on the droplet.
- Devnet itself: its rent, feature set, rate limits and price feeds.
- A real wallet or phone: the wallet is a stub.
- The `refund_outdated` button (below).

## Old page: a card can look stale

The deployed page does not redraw the positions list while one of its buttons has focus, so after
"Settle and collect" at `/private-old/` the card can stay on "Closed: settle to collect" although the
transaction landed. Reload the page. The script does this.

## By hand, not yet tried: the refund button for outdated positions

`refund_outdated` needs a second build of the new program at a later proof version. Do it in a scratch copy
of the new tree (`$WORK/new` after a run), never in the repo, against a validator that still holds an open
position of the new program:

1. In `zk/`: `node scripts/new-proof-version.mjs --same-keys "rehearsal"`, then `node scripts/export-vk.mjs`.
2. Build the program (under the cargo lock) and its IDL, with the same throwaway program id.
3. On the local validator only, upgrade with `solana program deploy --url http://127.0.0.1:8899 --program-id <throwaway keypair> --buffer <throwaway buffer keypair> <the .so>`.
4. Rebuild the page from the new IDL, open `/private`, and take the refund on the outdated position.
