# Final whole-branch security review: ZK private perps Part 2 (038a921..ebfb6f7)

Reviewer: adversarial final review (read-only, one pass per area: keys/memo, page, social, keeper, deploy/runbook). No builds were run; implementer results (npm test 897 pass, local-validator e2e, both vite builds) were taken as given.

## Strengths

- Key derivation matches Global Constraints byte for byte (`client/src/zk/keys.ts:7-41`): exact sign-in text, `seed = sha256(sig)`, tagged SHA-256 for master and memo key (domain separated), `masterSecret mod p`, `posSecret = Poseidon3(master, hi, lo)`, `salt = Poseidon2(posSecret, 1)`. The sign-in text cannot collide with SIWS (`<domain> wants you to sign in…`, `siws.ts:52`) or with `Ringside reveal v1…`, so one signature cannot serve another purpose.
- Memo (`memo.ts`): XChaCha20-Poly1305 with a random 24-byte nonce for each memo, AAD = account pubkey, a dedicated key, and the zero padding checked on open. The page also re-checks every decrypted memo against the on-chain commitment (`app/private/main.ts:146-155`). Keys stay in memory only, which is stricter than the plan's sessionStorage cache.
- Reveal verification (`social/zk.ts:261-290`): the server builds the message from the account and the session wallet. It checks the signature before any RPC call, checks the on-chain owner, and recomputes the commitment. The secret and salt are never stored or echoed, every error has a fixed message, and unexpected errors log only `e.name`. `readJson` hides JSON parse errors (`server.ts:182`).
- The page renders through text nodes only (`view.ts:7-18`; thesis text at `:273`), so there is no HTML sink for on-chain or server data. Make-public is a two-step in-page confirm.
- Keeper: `planActions` is pure, uses public data only, and forfeits only with fresh observation. `checkKeeperUsdc` together with the program's `KeeperIsVault` constraint stops self-pay from the vault. Keypair paths inside the repo are refused. Compose runs the keeper read-only with `cap_drop ALL`.
- The paper-only and pilot gates are enforced by real build tests (`paperonly.test.mjs`). The pilot CSP is scoped to the pilot paths.

## Issues

### Critical

**C1. Following the runbook crashes the production social server (paper app's whole /social API down).**
- `docs/zk-devnet.md:136-142` tells the operator to put `ZK_RPC_URL` and `ZK_PROGRAM_ID` in `deploy/.env`. The `social` service loads that same file (`deploy/docker-compose.yml`, `env_file: .env`).
- When both are set, `client/src/social/main.ts:56` calls `zkChainFromEnv`, which does `readFileSync(env.ZK_IDL_PATH || "../target/idl/ringside_zk_perps.json")` (`client/src/social/zkchain.ts:429`). In the social image the working directory is `/app`, so that path is `/target/idl/...`. Only the `zk-keeper` stage copies the IDL (`deploy/Dockerfile:52`); the `social` stage (`:33-36`) does not.
- The top-level await is not wrapped in try, so social exits with ENOENT and restart-loops on its next recreate (`update.sh`, any `docker compose up`). Sign-in, paper trading, the leaderboard and social all go down. The runbook claims "the paper app is unaffected".
- Smallest fix:
  - copy the IDL into the `social` stage (or bundle it into `dist`), and set `ZK_IDL_PATH` explicitly in compose;
  - in `main.ts`, catch a failure of `zkChainFromEnv`, log it, and run without `/zk` instead of exiting;
  - add a test that starts `social/main.js` with the ZK env set and no IDL path.

**C2. Account ids are reused, so position secrets and commitments repeat. A later "private" position is exposed to chain observers and to the server.**
- `client/src/zk/page/state.ts:117-124` sets `nextAccountId = max(existing) + 1`. After "Done: reclaim rent" (`close_account` closes the PDA, `lib.rs:743`), the next open reuses the same id, so the same PDA. With one position at a time this happens every time: id 1, close, reclaim, id 1 again.
- `posSecret` and `salt` are derived only from `(masterSecret, account PDA)` (`keys.ts:37-41`), so they repeat. Consequences:
  - **(a)** If the trader reopens with the same side and size (the common habit), the new on-chain commitment is byte-identical to the old one. The old position's side and size can be read from its public settle PnL plus entry and exit marks (spec Leaks table). Any chain observer therefore learns the new position's side and size while it is open, which breaks "hidden while open".
  - **(b)** If the old position was revealed, Ringside's server received its `posSecret` and `salt`. Those equal the new position's, so the server operator can brute-force about `2 × max_lev` candidate `(side, N)` pairs against the new commitment. That violates the anti-goal "no server sees a position's contents".
  - **(c)** `zk_positions` is keyed by account with `INSERT OR IGNORE` (`client/src/social/store.ts:251`), and `publicFeed` joins it with the new account's live status and mark. The never-revealed new position then appears in the public feed as "Public" and verified, showing the old side, size and entry (and `isPublic` hides its make-public button, `view.ts:183`).
- The spec says account seeds "include a random account id"; the implementation deviates.
- Smallest fix:
  - choose `accountId` as a random u64 (`crypto.getRandomValues`) and retry if the PDA exists;
  - on the server, store the commitment hex with the reveal, key the row by (account, commitment), and drop or mark "stale" in `publicFeed` any row whose on-chain commitment no longer matches.

### Important

**I1. The public feed accepts reveals from any market of the program, so "verified" positions and PnL can be fabricated.**
- `init_market` is permissionless (`lib.rs:23`, `InitMarket` takes any signer as authority).
- `zkChainReader` accepts any program-owned `ZkAccount` and labels every market's coin with the env constant `SOL` (`client/src/social/zkchain.ts:404-419`). `reveal` never checks `v.market` against the pilot market (`zk.ts:278-288`).
- An attacker can create market 2 with their own mint and authority, open a position, `set_mark` to any price, and reveal it. It is then listed in the SOL feed with a "Public" badge and arbitrary live or settled PnL, next to an attacker thesis citing it. That is the cross-market copying that spec L-2 warns about.
- Fix: pass the pilot market PDA (ZK_MARKET) to the reader, and return null (or 404 `unknown_account`) when `market` differs.

**I2. Keys come from a signature that is assumed to be deterministic. A wallet with randomised signing locks the user out of their own collateral.**
- `deriveKeys(signature)` (`keys.ts:23-29`, `main.ts:372-373`) assumes the wallet's ed25519 signature over the sign-in message is identical every time. Threshold/MPC wallets and some embedded or social-login wallets use randomised nonces.
- On such a wallet each sign-in yields a new `masterSecret`. Positions become "not yours", refresh is impossible (grace, then forfeit), and settle/claim cannot be proven. The collateral is swept to the LP after the settle or claim window. Nothing detects this before money is committed.
- Fix: before the first open in a session, ask for the sign-in signature twice and refuse (with plain copy) if the two differ. Or, after open, require that a fresh sign-in decrypts the new memo before the next action.

### Minor

- **M1. Make-public copy and the "Show PnL" toggle overstate privacy.** `/zk/public` returns side, N and entry for every revealed position, and `closeMarkQ64` is on chain, so a hidden `closedPnl` can be recomputed by anyone (`zk.ts:341-346`). `COPY.publicList` (`src/zk/page/copy.ts`) says "What stays private: your side and size" without saying that after close they can be worked out from the public PnL and the entry/exit marks. Add both sentences, since the anti-goal is "claiming more privacy than we have".
- **M2. Thesis spam and unbounded storage.**
  - `zk_theses` has no per-wallet cap, and posting needs only a free SIWS session, not a revealed position (`zk.ts:292-316`). About 20 sessions/min per IP × 30 posts/min can bury the 50-item feed and grow the DB without limit.
  - The UI copy says "a public trader can attach".
  - Fix: require at least one revealed position, or cap theses per wallet per day.
- **M3. Keeper per-pass cap with permanently failing actions.**
  - `runOnce` takes the first 20 planned actions in `getProgramAccounts` order (`keeper.ts:274`).
  - A `fillOpen` whose owner closed the ATA fails every pass, non-benign and forever (`ownerUsdc` is fixed to the ATA, `keeper.ts:254-258`).
  - Twenty such accounts starve observe and forfeit for everyone else. Devnet USDC is admin-minted, so this is costly in practice.
  - Fix: plan forfeit and observe before fills, and back off accounts that fail non-benignly N times.
- **M4. One-tap irreversible actions.** "Close" (`view.ts:176`) and "Claim late" (`:178`) have no in-page confirm. Only the wallet prompt stands in for one. Add the same confirm pattern as make-public, at least for Close.
- **M5. Open race with the 20 s mark-bot.** `doOpen` fixes the band and range from the mark read before the wallet prompt (`main.ts:188-212`). If the user takes longer than about 20 s in the wallet, `request_open` fails with `BadBand`/`BadRange` and the raw error is shown. Re-read the mark after signing, or show a plain retry message for these two errors.
- **M6. Pilot CSP keeps localhost origins.** It allows `ws://localhost:* http://localhost` in production (`deploy/Caddyfile:61`). Drop them on the pilot path.
- **M7. Pilot copy is reachable outside its handler.** `/zk-pilot/private.html` is reachable through the main handler's root `/srv` and is served with the site CSP (`Caddyfile:73`), which renders a broken page. Add `respond /zk-pilot/* 404`.
- **M8. Pilot shares the production app origin.** The pilot (snarkjs, circomlibjs and Anchor in the bundle) runs on the paper app's origin, so a compromised pilot dependency can read the paper app's storage and session. Acceptable for a pilot; a subdomain is better.
- **M9. Runbook details.**
  - `solana program close … --bootstrap-recipient` is not a real flag (`docs/zk-devnet.md:181`); use `--recipient` with `--keypair ~/zk-devnet/deploy-wallet.json`.
  - `solana config set --url devnet` (`:93`) silently changes the founder's global CLI config, which the mainnet scripts also use. Prefer `--url devnet` on each command, or tell the founder to set it back.
  - Note that the laptop's `client/.env` VITE_* values are inlined into the copied `assets/`.
- **M10. Static sign-in message, no rotation.** Phishing for the sign-in signature (static message, no domain) costs a wallet the privacy of all its past and future positions on this program, with no rotation. This is accepted by spec decision 12. Consider a version or rotation counter in the message (v2) and say in copy that the wallet shows the requesting site.
- **M11. Front-running of market 1 creation.** `init_market` being permissionless also lets anyone create market 1 between deploy and init. The init script detects this and refuses (`zk-devnet-init.mjs:64`), but the runbook should say "use another id" for that case.

## Declined to judge

- That the circuits and program verifiers are sound: these are Part 1 and were audited separately. The e2e proves only that client proofs are accepted.
- That `wasm-unsafe-eval` plus blob workers suffice for snarkjs in browsers: the runbook flags this as untested until step 9.
- Single-contributor DEV proving keys: labelled and accepted for devnet by spec decision 13.
- Keeper and mark-bot sharing the market authority key (so it can move the mark and collect forfeit rewards): disclosed in copy ("the admin controls the devnet price"), devnet only.
- Auto-refresh raising wallet prompts unprompted, at most once a minute per position: a UX matter, per the plan.

## Assessment

**Ready to merge?** With fixes. C1 must be fixed before anyone follows the runbook on the production droplet. C2 must be fixed before testers are invited, since it breaks the core "hidden while open" promise in the normal close → reclaim → reopen flow. I1 and I2 should be fixed for the pilot.
