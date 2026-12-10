# ZK Pilot Part 3 (richer devnet pilot) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add BTC, ETH and five memecoin markets to the live devnet pilot, priced by one multi-market keeper, with a market picker, honest per-width leverage limits, a tester faucet, and a calibration tool — without touching the paper app or the program.

**Architecture:** Pure TypeScript changes in `client/` (sources, keeper, faucet, page, social `/zk/markets`, CLIs) plus deploy config (compose, Caddy, env examples) and the runbook. Memecoin prices come from the paper service on the droplet's internal Docker network, converted to USD with the Hyperliquid SOL mid. The faucet is an HTTP endpoint inside the `zk-keeper` container (profile `zk`).

**Tech Stack:** TypeScript/Node 22 (`tsc`, `node:test`), `@coral-xyz/anchor` 0.31.1, `@solana/web3.js` 1.x, `@solana/spl-token`, `@noble/curves` (ed25519), Vite, Docker Compose, Caddy 2.11.9.

**Spec:** `docs/superpowers/specs/2026-12-10-zk-pilot-part3-design.md` (approved 10 Dec 2026), including "Decisions after the builder review".

## Global Constraints
- Branch `zk-design`; the founder's droplet runs `zk-devnet-deploy` (cherry-pick there after review). Commits authored/committed `Mirrorisor <glydecooper1@gmail.com>`, no Co-Authored-By / Claude / AI lines. No program changes.
- Paper app and social behaviour unchanged unless `ZK_ENABLED=1`; the faucet and keeper only run in compose profile `zk`; no key is ever mounted into `social`.
- Mark units: `mark_q64 = round(usd × 2^64)` for every market. Memecoin USD = `markQ64 / 2^64 × 10^(decimals − 9) × solUsd` (paper `markQ64` is Q64 lamports per base unit; `spotQ64` never used). Post when paper `quoteAgeMs < 30000`, regardless of `tradable`; else skip.
- Market sources env (exact): `ZK_MARKET_SOURCES=1:hl:SOL,2:hl:BTC,3:hl:ETH,4:paper:<mint>,…`; markets list for the keeper: the ids in that variable.
- Memecoin tier params: max_lev 3, maint 1000, range widths 1500/2500/4000, band 200, grace 150 slots, tiers 50/100/1,000 USDC, open fee 0.5, close fee 0.25, keeper reward 0.5, max_notional 3,000 USDC, max_payout_mult 10; all others = the SOL pilot's (`client/src/zk/pilot-params.ts`). LP seed: majors 1,000,000; memecoins 300,000.
- Max leverage at (width w, side, maint m): the largest integer-tenth L ≤ max_lev with `1 − L·w ≥ L·(1 − w)·m` (long) / `1 − L·w ≥ L·(1 + w)·m` (short), using the circuit's own health formula from `client/src/zk/math.ts` at the range edge with entry = mark and zero funding.
- Faucet claim message (exact): `Ringside devnet faucet v1\nwallet: <base58>\nday: <YYYY-MM-DD UTC>`; payout 1,000 test USDC + 0.05 SOL (creating the recipient ATA if needed); limits 1/wallet/day, 2/IP/day (from `X-Forwarded-For` first hop set by Caddy), 50/day global; claims persisted pending→sent in a JSON file on a named volume before sending; faucet keypair at `/run/zk/faucet.json` (read-only, keeper container only). Never logs the keypair.
- One `getProgramAccounts` scan per keeper pass for all markets; default interval 10 s; all `set_mark` ixs for a pass in one transaction (split if > tx size).

## Review Focus
1. **Tiny memecoin prices** (1e-8 USD, 18-decimal or 0-decimal mints) → correct Q64 marks, never 0/NaN/negative; refuse to post on non-finite results.
2. **Paper service down or a mint missing** → that market skips; others keep posting.
3. **Faucet abuse/races** (same wallet twice concurrently, crash between record and send, empty faucet, wrong-day or other-wallet signature) → at most one payout per wallet/day; clear errors.
4. **Leverage offered > what the circuit accepts** → never: page's max leverage equals the health check's boundary (test both sides, all widths, both tiers of maint).
5. **Batching set_mark across markets** when one market's authority differs → that market is excluded and logged, not the whole batch.

---

### Task 1: Price sources

**Files:** Create `client/src/zk/sources.ts`; Test `client/test/zk-sources.test.mjs` (add to `npm test`).
**Interfaces:** `parseSources(env: string): Map<number, {kind: "hl", coin: string} | {kind: "paper", mint: string}>` (throws on malformed); `usdToMarkQ64(usd: number): bigint` (moved/re-exported from keeper; throws on non-finite/≤0); `paperUsd(row: {markQ64: string, decimals: number, quoteAgeMs: number}, solUsd: number): number | null` (null when stale ≥ 30000 ms or non-finite); `fetchPaperMarkets(baseUrl): Promise<Map<mint, row>>` (uses the paper public markets route — read `client/src/paper/routes.ts` for the path and fields); `hlMids(fetchUsd)` for SOL/BTC/ETH.
- [ ] Failing tests: parse the exact env example; malformed entries throw; BONK-like price (markQ64 for 1.2e-5 USD at SOL 150, 5 decimals) converts within 1e-9 relative; stale → null; 0/NaN refused.
- [ ] Run → FAIL. Implement. Run → PASS. Commit `zk: price sources for hl and paper markets`.

### Task 2: Multi-market keeper

**Files:** Modify `client/src/zk/keeper.ts`, `client/src/zk/keeper-cli.ts`; Modify `deploy/zk.env.example`, `deploy/docker-compose.yml` (keeper env), `docs/zk-devnet.md` keeper section; Test `client/test/zk-keeper.test.mjs`.
**Interfaces:** `keeper-cli --sources <ZK_MARKET_SOURCES> [--interval 10]` (env fallback `ZK_MARKET_SOURCES`; the old `--market` + `--mark-bot` still works as `1:hl:SOL`); one program-account scan per pass grouped by `market`; one batched set_mark tx per pass.
- [ ] Failing tests: planActions per market from one scan; batch builder puts N set_mark ixs in ≤ ceil(N/k) txs; a market whose authority ≠ signer is excluded with a log line; paper source missing → that market skipped only.
- [ ] Run → FAIL. Implement. Run → PASS. Commit `zk keeper: many markets, one scan, batched marks`.

### Task 3: Memecoin tier, leverage limits, init

**Files:** Modify `client/src/zk/pilot-params.ts` (export `MAJOR_PARAMS`, `MEMECOIN_PARAMS`), `client/src/zk/math.ts` (`maxLeverage(widthBps, side, maintBps, maxLev): number`), `client/scripts/zk-devnet-init.mjs` (`--market-id`, `--tier major|memecoin`, `--params-file`, `--lp-amount` default by tier); Test `client/test/zk-math.test.mjs`, `zk/spec`-backed check.
- [ ] Failing tests: `maxLeverage` equals the largest tenth passing `healthyOverRange` from `zk/spec/math.mjs` (with entry = mark, I = 0) for every width in both tiers, both sides; MEMECOIN_PARAMS pass the same checks as `validate_params` (mirror the Rust checks listed in `programs/ringside_zk_perps/src/state.rs`); init dry-run on the local validator creates market 2 (major) and 4 (memecoin) with the right params.
- [ ] Run → FAIL. Implement. Run → PASS. Commit `zk: memecoin tier, leverage limits per range width, multi-market init`.

### Task 4: Coin picker and calibration CLIs

**Files:** Create `client/src/paper/cli/zk-pick-coins-cli.ts`, `client/src/paper/cli/zk-calibrate-cli.ts`; Test `client/test/zk-calibrate.test.mjs` with a small fixture in `client/test/fixtures/zk-calibrate.json`.
**Interfaces:** pick: reads paper markets (same API as Task 1), excludes Hyperliquid and non-memecoins, ranks by 24h volume × liquidity, prints top N with mint, symbol, liquidity, volume, pool age. calibrate: reads `/data/backtest/memecoins.json` (read `memecoin-backtest-cli.ts` for the format), for each mint and each candidate (maint ∈ {1000,1500}, widths ∈ grid, grace slots ∈ {150,300}, lag 300 s TWAP) computes the share of windows where a position at the max allowed leverage, healthy over its range at entry, reaches equity < 0 before forfeit would fire; prints a table and a suggested params JSON per coin (target ≤ 0.5%); coins missing from the data → "no history, default tier".
- [ ] Failing tests on the fixture (a calm path → 0%; a 60% gap inside grace → counted; missing coin → default).
- [ ] Run → FAIL. Implement. Run → PASS. Commit `zk: coin picker and calibration CLIs`.

### Task 5: Faucet (keeper container)

**Files:** Create `client/src/zk/faucet.ts`, `client/src/zk/faucet-server.ts` (started by keeper-cli when `--faucet` / `ZK_FAUCET=1`); Modify `deploy/docker-compose.yml` (keeper: internal port 8792, named volume for the claims file, read-only mount `/opt/ringside/zk-faucet.json:/run/zk/faucet.json` — only in the keeper service, guarded the same way as the keeper key), `deploy/Caddyfile` (`handle /zk-faucet/* { reverse_proxy zk-keeper:8792 }` placed so it never shadows other routes; answers 502 harmlessly when the profile is off), `deploy/zk.env.example`; Test `client/test/zk-faucet.test.mjs`.
**Interfaces:** `POST /zk-faucet/claim {wallet, day, signature}` → `{ok, usdc, sol, signature}` or `{error}`; `GET /zk-faucet/status` → `{remainingToday, faucetUsdc, faucetSol}`.
- [ ] Failing tests: valid claim pays once; second same day refused; concurrent double claim pays once; other-wallet or other-day signature refused; IP and global caps; crash after "pending" recorded → restart reconciles by checking the chain for the transfer signature before retrying; empty faucet → `faucet_empty`; keypair never logged.
- [ ] Run → FAIL. Implement. Run → PASS. Validate the Caddyfile with the real Caddy 2.11.9 binary (see the CSP fix commit `76a674f` for how it was tested locally). Commit `zk faucet: signed daily claims with limits, in the keeper service`.

### Task 6: Markets endpoint and page

**Files:** Modify `client/src/social/zk.ts` (`GET /zk/markets`: for each `ZK_MARKETS` entry → id, coin, address, tier params summary, mark freshness from chain; cached 10 s), `client/src/zk/page/*`, `client/app/private/*` (market picker; per-market params; leverage slider capped by `maxLeverage` per width/side; faucet button calling `/zk-faucet/claim` with a wallet-signed claim; memecoin copy); Test `client/test/social-zk.test.mjs`, `client/test/zk-page.test.mjs`.
- [ ] Failing tests: `/zk/markets` lists exactly `ZK_MARKETS`; picker state switches markets and recovers positions across markets; leverage options never exceed `maxLeverage`; faucet button builds the exact claim message.
- [ ] Run → FAIL. Implement. Run → PASS; both vite builds; paper-only bundle still has no zk code. Commit `zk pilot page: market picker, leverage limits, faucet`.

### Task 7: Local-validator end-to-end

**Files:** Modify `client/test/zk-integration.mjs` (or add `zk-integration-multi.mjs`, script `test:zk-int-multi`).
- [ ] Two markets (SOL via stub HL, one memecoin via a stub paper API) and the faucet: a fresh wallet claims from the faucet, opens on the memecoin market at the max allowed leverage, one keeper fills both markets with one scan and batched marks, close, settle. Secrets scan as before.
- [ ] Run → PASS. Commit `zk: multi-market and faucet end-to-end test`.

### Task 8: Runbook

**Files:** Modify `docs/zk-devnet.md`.
- [ ] Part 3 steps: pick coins → fetch history → calibrate → init markets 2–8 (commands with `--tier`/`--params-file`) → mint LP → faucet wallet creation, funding and mount → `ZK_MARKET_SOURCES`/`ZK_MARKETS`/`ZK_FAUCET` → rebuild keeper and page → verify. Dead-market policy (final `set_mark`, shrink `open_window_slots`). Faucet refill commands. Commit `docs: ZK pilot part 3 runbook`.
