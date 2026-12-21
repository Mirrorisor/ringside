# Moving the devnet pilot to BLS12-381 proofs (BLS12-381 switch, part 6)

A runbook for the founder's laptop, to follow after the BLS12-381 PRs (#72, #74, #78, #79, #80 and this one) have
passed the outside audit and been merged. Nothing here has been run against devnet: these are the steps and the
checks, not a record. It builds on `docs/zk-devnet.md` (steps 1 to 9 there) and changes only what the curve changes.

**What changes for a running pilot.** Every commitment, position secret, proving key and verifying key changes with
the curve. A position opened under BN254 can never be refreshed, closed or settled with a BLS12-381 proof. So the
program on devnet must not switch while any position still needs a proof, which is every `ZkAccount` whose status is
not `Done` (a `Closed` or `Forfeited` one still needs a settle proof to pay out).

## 0. Preflight (read-only)

```bash
cd client && npm ci && npm run build
node scripts/zk-cutover-check.mjs --rpc https://api.devnet.solana.com --program $ID
```

It signs nothing and takes no keypair. It prints the program's accounts by status and says READY only when:

- **SIMD-0388 is active on devnet.** The verifier calls Solana's BLS12-381 syscalls. The same fact by hand:
  `solana feature status b1sgUiJ3qu7hYm3tNDyyqZNQd6gLGJmJppnLNa93PCQ -u devnet`. If it is not active, stop: `solana
  program deploy` checks programs against the cluster's active features and refuses this one (do not pass
  `--skip-feature-verify`).
- **Every account is Done.** Otherwise choose path A or B below.
- **The laptop's keys agree with the repository.** `zk/build/*_final.zkey` must give `zk/spec/vkeys/*.json`, and
  `vk.rs` must be what `scripts/export-vk.mjs` writes from them. Add `--skip-local` to check only the chain.

The keys committed in the BLS12-381 PRs were made on a build machine and their `.zkey` files are not in git, so on the
laptop the local check fails until step 1 below is done. That is expected.

## Path A: upgrade in place (same program id, markets and LP kept)

Use it when the preflight shows no account that still needs a proof, or once the remaining ones have settled or been
swept. There is no pause instruction, so keep new opens from arriving while you work: take the page down first.

1. **Keys on the laptop.** On the deploy branch (as in `docs/zk-devnet.md` step 1, `declare_id!` set to `$ID`):
   ```bash
   cd zk && npm ci && npm run setup:dev        # BLS12-381 DEV keys into zk/build, writes spec/vkeys and vk.rs
   npm run fixtures                            # tests/fixtures/zk, bound to the dev program id
   ```
   The DEV-key rule of `docs/zk-devnet.md` step 3 applies unchanged: these are single-contributor keys, devnet only.
2. **Check before deploying.** `cd client && npm run test:zk-int` (proves on a local validator with these keys), then
   `node scripts/zk-cutover-check.mjs --rpc https://api.devnet.solana.com --program $ID` must say READY.
   Keep `sha256sum zk/build/*_final.zkey > ~/zk-devnet/zkeys.sha256` as before.
3. **Take the page down and stop the keeper.** `rm -rf /opt/ringside/zk-pilot/*` and
   `docker compose --profile zk stop zk-keeper` on the droplet. Run the preflight once more: still READY.
4. **Build and upgrade.** `docs/zk-devnet.md` steps 2 and 4: the same `anchor build ... --features devnet` and the
   same `solana program deploy` command with the deploy wallet. The CLI extends the program account if the new build
   is larger (a little more rent from the deploy wallet). `solana program show $ID --url devnet` shows the new slot.
5. **Rebuild the keeper and the page.** `docs/zk-devnet.md` P3.7: `npm run zk:artifacts` copies the new wasm and
   zkeys, then the same `vite build` and `rsync`, then `docker compose --profile zk up -d --build zk-keeper`. Compare
   the zkeys on the droplet with `zkeys.sha256`.
6. **Verify.** `docs/zk-devnet.md` step 9 and P3.8: open the smallest tier, wait for the fill, refresh, close, settle.
   The page's proof is now 192 bytes; a `request_open` transaction is about 811 bytes (`docs/zk-bls12381.md`, 20 Dec).

Rollback: before anyone opens a BLS12-381 position, redeploy the previous BN254 build with the same command and
restore the previous page and keeper. After that, rolling back strands those positions the same way, so don't.

## Path B: a fresh program id

Use it when positions are still open and you don't want to wait for them. The old program keeps running BN254 for
its positions; the new one starts empty.

1. `docs/zk-devnet.md` steps 1 to 6 with a new program keypair (new `$ID`), after step 1 of path A for the keys.
   Markets, LP seed and the faucet's mint are set up again on the new id (the mint can be reused).
2. Point the keeper and the page at the new id (`ZK_PROGRAM_ID`, `VITE_ZK_PROGRAM_ID`).
3. The old positions: once the new page replaces the old one, owners cannot refresh or settle them from Ringside's
   page. Open ones stay as they are unless a keeper still running for the old id forfeits them; Closed and Forfeited
   ones can be swept to the old LP with `sweep_unclaimed` once their window ends. It is all free devnet money, but tell
   testers before you switch so they can settle first.

## Mainnet

Not covered here. Mainnet needs the multi-party ceremony (which must now be run on BLS12-381), SIMD-0388 active on
mainnet-beta, and the audit's sign-off. The preflight works there too: `--rpc` a mainnet RPC.
