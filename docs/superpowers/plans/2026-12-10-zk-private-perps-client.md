# ZK Private Perps — Part 2 (client, keeper, pilot page, social) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a trader open, refresh, close and settle hidden positions on the `ringside_zk_perps` devnet pilot from a browser page, with proofs made on their own device, a keeper that keeps markets moving without seeing positions, and opt-in public positions, thesis posts and a PnL toggle.

**Architecture:** A TypeScript library `client/src/zk/` (keys, commitments, public-input builders that mirror `inputs.rs`, in-browser Groth16 proving with snarkjs, Anchor instruction builders, encrypted on-chain memo) is shared by a standalone devnet pilot page (`client/app/private.html`, its own Vite entry, never in the paper-only bundle), a keeper (`client/src/zk/keeper.ts`) and the social server (new `/zk/*` routes). The program gains one field: an encrypted memo so a trader can recover positions on another device.

**Tech Stack:** TypeScript (ESM, `tsc` + `node:test`), `@coral-xyz/anchor` 0.31.1, `@solana/web3.js` 1.x, `snarkjs` 0.7.6 (browser + node), `circomlibjs` (Poseidon), `@noble/ciphers` (XChaCha20-Poly1305), `@noble/hashes`, Vite 6 multi-page, `solana-test-validator` for the integration test.

**Spec:** `docs/superpowers/specs/2026-12-09-zk-private-perps-design.md` (incl. "Requirements for Part 2 (client)"); Part 1 code on branch `zk-design` (PR #16).

**Measured:** proofs on the founder's Android phone: open 0.4 s, refresh 0.3 s, settle 0.2 s. So: prove on tap, no background pre-proving, no progress UI beyond a button state.

## Global Constraints
- Branch `zk-design`. Commits authored/committed `Mirrorisor <glydecooper1@gmail.com>`, no Co-Authored-By / Claude / AI lines. Never push `main`.
- Proofs are made only on the trader's device. No server, keeper or log ever receives `masterSecret`, a position secret, `side`, `N` or `salt` — except a trader's explicit public reveal (Task 7), which sends one position's secret, side, N and salt.
- Key derivation (exact):
  - Sign-in message (UTF-8, exact): `Ringside private positions v1\nprogram: <programId base58>\ncluster: <devnet|mainnet>\nThis signature unlocks your private positions. Only sign it on a Ringside page.`
  - `seed = sha256(signature bytes)`; `masterSecret = BigInt('0x'+hex(sha256("ringside-zk-master" || seed))) mod p` (BN254 scalar field `p`); `memoKey = sha256("ringside-zk-memo" || seed)` (32 bytes).
  - Per position: `posSecret = Poseidon3(masterSecret, accountHi, accountLo)`; `salt = Poseidon2(posSecret, 1)`. The circuit input `ownerSecret` is `posSecret`.
- Memo: 64 bytes on `ZkAccount` = 24-byte nonce ‖ XChaCha20-Poly1305 ciphertext of 24-byte plaintext `side u8 ‖ N u64 LE ‖ tierIndex u8 ‖ widthBps u16 LE ‖ 12 zero bytes` ‖ 16-byte tag. AAD = account pubkey bytes. Random nonce per memo.
- Range policy (closes audit I5): width is chosen at open from the market's grid and **reused on every refresh**; `lo/hi` are the program's grid formula around the current mark (`floor(mark·(10000∓w)/10000)`); band `= floor(mark·(10000∓band_bps)/10000)`. No user-chosen skew.
- Refresh triggers while the page is open: mark within 25% of the half-width from either edge, or `range_expiry − now < 2 h`, or out-of-range clock started. Uses `i_proof` = the market's current `funding_index` read just before proving.
- Devnet pilot price source: `Authority`, set by the keeper's mark-bot from Hyperliquid mid prices (existing `client/src/paper/hyperliquid.ts`). One market in the pilot: SOL. Memecoin and Pyth sources are Part 3.
- The pilot page is excluded from the paper-only build and never loaded by `paperonly.ts`; `VITE_PAPER_ONLY` builds must not contain `zk` code (add a check to `client/test/paperonly.test.mjs`).
- UI copy states plainly: devnet pilot, DEV keys; what is public (collateral tier, entry/exit times, range, settled PnL on chain); Ringside's capital is the LP; the admin controls the devnet price.

## Review Focus
1. **A secret leaving the device** (logs, errors, fetch bodies, localStorage beyond the memo key cache) → never; tests grep request bodies and console output in the integration test.
2. **Memo round-trip across devices** (new browser, same wallet) → positions recovered from chain memos alone; wrong wallet → memo fails to decrypt, page shows "not yours", no crash. Test in Task 2 and Task 6.
3. **Public inputs differ from the program's by one field or order** → every builder is checked against the Part 1 fixtures' `public` arrays and against the program on a local validator (Task 5).
4. **Keeper restarts or races another keeper** → every keeper action is idempotent (re-reads status; tolerates `WrongStatus`); forfeit only after continuous observation (it must call `mark_out_of_range` at least every `max_mark_age_slots/2`). Test in Task 4.
5. **Reveal forgery** (someone else's account, a mismatched opening, replayed reveal) → the server rejects unless the wallet signature names the account and its owner, and `Poseidon4(posSecret, side, N, salt)` equals the on-chain commitment. Test in Task 7.

---

### Task 1: Program — encrypted memo field

**Files:** Modify `programs/ringside_zk_perps/src/{lib.rs,state.rs}`, `tests/tests/zk.rs` (or `zk_common`), `target/idl/ringside_zk_perps.json`.

**Interfaces:** Produces `ZkAccount.memo: [u8; 64]`; `request_open(..., memo: [u8; 64])` stores it unverified; no other instruction changes it.

- [ ] **Step 1: Failing test** `request_open stores the memo bytes verbatim` (and existing tests pass a zero memo).
- [ ] **Step 2: Run** `cd tests && cargo test --test zk` → FAIL.
- [ ] **Step 3: Implement**; regenerate mainnet IDL (no trailing newline).
- [ ] **Step 4: Run** all program suites + SBF builds (mainnet, devnet) → PASS, no stack-offset warnings.
- [ ] **Step 5: Commit** `zk-perps: encrypted memo on the account for device recovery`.

### Task 2: `client/src/zk/` keys, commitment, memo

**Files:** Create `client/src/zk/{field.ts,keys.ts,commit.ts,memo.ts,index.ts}`; Test `client/test/zk-keys.test.mjs` (add to `npm test` list).

**Interfaces:** `signInMessage(programId: PublicKey, cluster: "devnet"|"mainnet"): Uint8Array`; `deriveKeys(signature: Uint8Array): Promise<{ masterSecret: bigint; memoKey: Uint8Array }>`; `positionSecrets(masterSecret: bigint, account: PublicKey): Promise<{ posSecret: bigint; salt: bigint }>`; `commitment(posSecret, side, N, salt): Promise<bigint>` (Poseidon4, circomlibjs); `splitKey(PublicKey): [bigint, bigint]` (same as `zk/spec/encode.mjs`); `sealMemo(memoKey, account, plain: {side, N, tierIndex, widthBps}): Uint8Array /*64*/`; `openMemo(memoKey, account, memo): plain | null`.

- [ ] **Step 1: Failing tests:** `deriveKeys is deterministic and domain-separated (master ≠ memo key)`; `positionSecrets differ per account`; `commitment matches zk/spec/math.mjs for the fixture opening` (use fixture `meta.inputs` with `ownerSecret` as `posSecret`); `memo round-trips; wrong key or wrong account returns null; tampered byte returns null`; `memo is exactly 64 bytes`.
- [ ] **Step 2: Run** `cd client && npm test` → FAIL.
- [ ] **Step 3: Implement** per Global Constraints (exact message, hashes, layout).
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `zk client: keys, commitments, encrypted memo`.

### Task 3: Public inputs, proving, instruction builders

**Files:** Create `client/src/zk/{inputs.ts,prove.ts,program.ts}`; copy circuit artifacts at build time: `client/scripts/zk-artifacts.mjs` copies `zk/build/*_js/*.wasm` and `*_final.zkey` into `client/app/public/zk/` (gitignored) and fails clearly if missing; Test `client/test/zk-inputs.test.mjs`.

**Interfaces:**
- `openWitness(p: {posSecret, salt, side, N, C, bandLo, bandHi, lo, hi, Fmax, maintBps, maxLev, maxNotional, account, owner, seq, paramsVersion})`, `refreshWitness(...)`, `settleWitness(...)` → circuit input objects with the exact signal names of `zk/circuits/*.circom`.
- `prove(circuit: "open"|"refresh"|"settle", witness, files: {wasm: Uint8Array|string, zkey: Uint8Array|string}) → Promise<{ a: Uint8Array /*64, negated*/, b: Uint8Array /*128*/, c: Uint8Array /*64*/, publicSignals: string[] }>` — same byte encoding as `zk/scripts/make-fixtures.mjs`.
- `zkProgram(provider, programId)` (Anchor `Program` from the committed IDL with the address overridden) and builders `requestOpenIx`, `fillOpenIx`, `refreshIx`, `requestCloseIx`, `fillCloseIx`, `settleIx`, `markOutOfRangeIx`, `forfeitIx`, `sweepIx`, `closeAccountIx`, `crankFundingIx`, `setMarkIx`; each adds a 400k compute-unit budget ix when it carries a proof; PDA helpers `marketPda(id)`, `accountPda(market, owner, accountId)`, `vaultPda(market)`.

- [ ] **Step 1: Failing tests:** `open/refresh/settle witnesses rebuilt from fixture meta give public signals equal to the fixture's public array`; `prove() output verifies with snarkjs against zk/spec/vkeys and matches the fixture byte layout`; `requestOpenIx account metas match the program's RequestOpen order` (decode with the IDL coder).
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `zk client: witnesses, browser/node proving, instruction builders`.

### Task 4: Keeper and devnet mark-bot

**Files:** Create `client/src/zk/keeper.ts`, `client/src/zk/keeper-cli.ts` (`node dist/zk/keeper-cli.js --market 1`); Test `client/test/zk-keeper.test.mjs` (pure decision logic with a fake chain).

**Interfaces:** `planActions(state: {slot, now, mark, markSlot, market: ZkMarketView, accounts: ZkAccountView[]}) → Action[]` where `Action = {kind: "fillOpen"|"fillClose"|"observe"|"forfeit"|"sweep"|"crank", account?: PublicKey}`; `runOnce(conn, program, market, signer, opts)` executes the plan, treating `WrongStatus`/`NotOutOfRange`/`GraceNotElapsed`/`FillTooEarly` as no-ops. Mark-bot (devnet only): `setMarkIx` every 20 s from Hyperliquid SOL mid converted to the market's Q64 units (documented conversion; one place).

- [ ] **Step 1: Failing tests:** `pending open past delay → fillOpen`; `out-of-range account → observe each pass, at least every max_mark_age_slots/2`; `in-range account with a running clock → observe (resets)`; `grace elapsed with continuous observation → forfeit`; `closed past settle window / forfeited past claim window → sweep`; `idempotent: re-running a plan after partial success issues no duplicate forfeit`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `zk keeper: fills, continuous observation, forfeits, sweeps, devnet mark-bot`.

### Task 5: Local-validator integration test

**Files:** Create `client/test/zk-integration.mjs` (not in the default `npm test`; script `npm run test:zk-int`), `client/scripts/zk-localnet.mjs` (starts `solana-test-validator` with the devnet-feature `.so` at the dev program id, a USDC-like mint, funds wallets).

- [ ] **Step 1: Write the test:** derive keys from a test keypair's signature → open (prove in node) → keeper fills → page logic refresh at a moved mark → request close → keeper fills → settle → close_account. Also: a second "device" recovers the position from the memo alone; a different wallet cannot open the memo; the request bodies and console output captured during the run contain none of `masterSecret`, `posSecret`, `salt`, `N` (Review Focus 1).
- [ ] **Step 2: Run** `npm run test:zk-int` → FAIL until wiring is right; **Step 3:** fix wiring only (no protocol changes); **Step 4:** PASS.
- [ ] **Step 5: Commit** `zk: local-validator end-to-end test`.

### Task 6: Pilot page `app/private.html`

**Files:** Create `client/app/private.html`, `client/app/private/{main.ts,state.ts,view.ts,copy.ts}`; Modify `client/vite.config.ts` (second entry, excluded when `VITE_PAPER_ONLY`), `client/test/paperonly.test.mjs` (assert no `zk` code in the paper-only bundle); Test `client/test/zk-page.test.mjs` (state reducer and copy).

**Interfaces:** Wallet via Wallet Standard (`standard:connect`, `solana:signMessage`, `solana:signTransaction`, as in `app/paperonly.ts`/`app/main.ts`). State reducer `reduce(state, event)` covering: connect → sign-in (keys derived, `memoKey` cached in sessionStorage only), scan owner's accounts (`getProgramAccounts` memcmp on owner) → decrypt memos → positions; open form (side, tier, leverage 1–max_lev, width from grid) → prove → send; position cards (status, entry, live mark, range bar, grace warning with countdown, expiry); auto-refresh per Global rule; close → wait fill → settle; forfeited → late claim with penalty shown; Done → reclaim rent.

- [ ] **Step 1: Failing tests:** reducer cases (recovered position from memo; wrong-wallet memo → "not yours"; refresh trigger conditions; leverage → N = C × lev never above max_notional; grace countdown); copy contains the required plain statements (Global Constraints).
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement** the page (mobile-first, uses the app's existing fonts and tokens). **Step 4: Run** → PASS; `npm run build` with and without `VITE_PAPER_ONLY` succeeds; paperonly test passes.
- [ ] **Step 5: Commit** `zk pilot page: open, refresh, close, settle, recover`.

### Task 7: Social — PnL toggle, verified public positions, thesis posts

**Files:** Modify `client/src/social/{server.ts,store.ts}`; Create `client/src/social/zk.ts`; Modify `client/app/private/*` (toggle, reveal button, thesis form, public feed); Test `client/test/social-zk.test.mjs`.

**Interfaces (server):**
- `POST /zk/prefs {showPnl: boolean}` (session-authenticated, existing SIWS session) → stored per wallet; default false.
- `POST /zk/reveal {account, posSecret, side, N, salt, signature}`: `signature` = wallet signature over `Ringside reveal v1\naccount: <account>\nowner: <owner>\nposition: public`. Server checks the signer equals the on-chain `ZkAccount.owner`, recomputes `Poseidon4(posSecret, side, N, salt)` against the on-chain commitment (RPC read), then stores `{account, owner, side, N, entry, tier}` as public. Rejects mismatches, unknown accounts, and reveals for a different owner. Reveal is permanent (no delete endpoint); the UI warns first.
- `POST /zk/thesis {coin, text (≤500 chars), target?, invalidation?, account?}` (session-authenticated; if `account` is given it must be a revealed position of that wallet) and `GET /zk/public?market=…` → revealed positions with live PnL from public marks plus theses, newest first; closed-trade PnL appears only for wallets with `showPnl = true`.

- [ ] **Step 1: Failing tests:** `reveal with a matching opening is accepted and listed`; `reveal signed by another wallet is rejected`; `reveal with side flipped is rejected`; `thesis over 500 chars rejected`; `thesis naming an unrevealed account rejected`; `showPnl false hides closed PnL`; `nothing secret is logged` (server log capture).
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement** (server + page UI). **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `zk social: PnL toggle, verified public positions, thesis posts`.

### Task 8: Devnet runbook

**Files:** Create `docs/zk-devnet.md`; Create `client/scripts/zk-devnet-init.mjs` (init market 1 with the documented pilot params and Authority source, seeds LP capital from the authority's devnet USDC-like mint).

- [ ] **Step 1:** Write the runbook: generate a fresh devnet-only program keypair on the founder's laptop and update `declare_id!`/`Anchor.toml`/`programids` (never reuse a mainnet key), `anchor build -- --features devnet`, deploy, run init, run the keeper + mark-bot on the droplet as a separate compose service (env: `ZK_RPC_URL`, keeper keypair path outside the repo), build the page, where it is served (`/private` on the app host behind a feature flag `VITE_ZK_PILOT=1`), and how to stop it. List the pilot's public-facing caveats.
- [ ] **Step 2:** Dry-run `zk-devnet-init.mjs` against the local validator from Task 5 → market initialised with the documented params.
- [ ] **Step 3: Commit** `docs: ZK devnet pilot runbook and init script`.
