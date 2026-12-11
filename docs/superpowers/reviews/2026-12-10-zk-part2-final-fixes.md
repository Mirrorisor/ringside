# Final fix wave: report

Commits (author and committer Mirrorisor <glydecooper1@gmail.com>, no AI or Co-Authored-By lines), on `zk-design`, not pushed:
1. zk social: ZK routes never stop startup; reveals keyed by commitment; market allow-list; thesis limits  (C1 code, C2 server, I1, M2)
2. zk pilot page: random account ids, refuse randomised wallets, confirm close and late claim, plain stale-price error, honest PnL copy  (C2 page, I2, M1, M4, M5)
3. zk keeper: forfeit and observe before fills, back off accounts that keep failing  (M3)
4. zk deploy and runbook: ZK settings in separate env files, IDL in social image, pilot CSP and path, runbook fixes and known limits  (C1 deploy, M6, M7, M8, M9, M10, M11)

## Per finding

- C1. `client/src/social/zkchain.ts` `startZk(env)` never throws: off unless `ZK_ENABLED=1`; needs `ZK_RPC_URL`, `ZK_PROGRAM_ID`, `ZK_MARKETS`, the IDL, and an RPC answer for the executable program (8 s timeout). Any failure logs one fixed warning naming only the step (never an env value) and returns null; `main.ts` also wraps the call. Social Dockerfile stage copies the IDL to `/target/idl/`. `deploy/zk.env` (keeper, caddy CSP origin) and `deploy/zk-social.env` (explicit social switch, optional `env_file`) replace anything in `.env`; both git-ignored, `.example` files added; compose no longer interpolates ZK vars from `.env`; runbook has "Turning on the social ZK routes". Tests: `startZk` unit (off, each failure, no secret in the warning); spawn of `dist/social/main.js` with ZK vars set and a missing IDL serves `/health` and `/auth/nonce`, `/zk/public` is 404, exactly one "zk disabled" line, no key in output; `zk-deploy.test.mjs` pins the file layout. `docker compose --profile zk config` checked with and without the env files.
- C2. Page: `randomAccountId()` (`crypto.getRandomValues`, u64, never 0), `doOpen` retries while the PDA exists; `nextAccountId` removed from state. Server: `zk_positions` unique on (account, commitment), reveal stores the verified commitment, feed drops rows whose on-chain commitment differs (or whose market is unlisted), thesis citation requires the current commitment and the feed hides a stale citation; old-schema tables are renamed aside on open. Tests: random ids (range, little endian, zero redraw), reopened account at same address with new commitment is not shown, cannot be cited, a new reveal makes a second row.
- I1. `ZK_MARKETS` (`<marketPubkey>:<COIN>`, validated); reveal rejects with 400 `unknown_market`; coin comes from the list only; feed ignores unlisted markets. Tests: unlisted market rejected, label from list not from reader.
- I2. Sign-in asks for the signature twice; `sameSignature` mismatch dispatches `unstable-wallet` (terminal step, only disconnect leaves it), plain copy as specified, no keys derived. Reducer tests.
- M1. Copy (`publicList`, `pnlToggleHelp`, `revealWarning`, runbook) now says the above; copy test.
- M2. A thesis needs a revealed position (403 `no_public_position`) and at most 10 per wallet per 24 h (429 `thesis_limit`). Tests incl. day rollover.
- M3. `planActions` returns crank, then forfeit/observe, then fills, then sweeps; `KeeperBackoff` (3 non-benign failures in a row, then 10 passes skipped; success or benign resets), used by `runOnce`/keeper-cli. Tests in `zk-keeper.test.mjs`.
- M4. In-page confirm (state `confirm`, same pattern as make-public) for Close and Claim late (forfeited). Plain "Settle and collect" is unchanged. Reducer tests.
- M5. Mark read after the USDC and address checks, immediately before the witness is built; after proving it is re-read and if it moved the page says "The price moved while you were confirming. Try again." without opening the wallet; BadBand/BadRange on chain (by name, hex or `Custom` code from the IDL) map to the same copy for every action. Tests for the error mapping.
- M6, M7. Pilot CSP has no localhost origins; `handle /zk-pilot/* { respond 404 }` before the catch-all (inside a handle because top-level `respond` sorts after `handle` in Caddy). The try_files fallback to `/zk-pilot{path}` is internal and unaffected. Static test only; Caddy and a browser were not available here.
- M8, M10: known limitations section in `docs/zk-devnet.md` (shared origin; static sign-in message, use a fresh wallet), plus the randomised-wallet and public-PnL notes.
- M9, M11. `solana program close "$ID" --recipient ... --keypair ... --url devnet`; no `solana config set`, `--url devnet` per command; note on inlined `VITE_*`; "if market 1 already exists and isn't yours, use another id". Needed a small addition: `--market-id` flag on `scripts/zk-devnet-init.mjs` (default 1, so nothing else changes) and it prints the `ZK_MARKETS` line.

## Commands
- `cd client && npm test`: 914 tests, 914 pass, 0 fail (includes tsc).
- `npm run test:zk-int`: PASS (local validator: open, fill, refresh, close, settle, close_account; secret scan clean).
- `VITE_PAPER_ONLY=1 VITE_NETWORK=mainnet npx vite build`: built; no `private.html`; no zk/snarkjs/circomlib strings in dist-app.
- `VITE_PAPER_ONLY=1 VITE_ZK_PILOT=1 ... npx vite build`: built; `dist-app/private.html` present.
- `cargo test`: not run (no program change).

## Notes
- Existing local `social.db` files with the old `zk_positions` schema are migrated by renaming the old table to `zk_positions_v1` (unused); nothing was deployed with the ZK routes on.
- Compose `env_file` with `required: false` needs Docker Compose 2.24 or newer.
