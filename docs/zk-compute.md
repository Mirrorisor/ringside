# What private positions cost in compute (cheaper positions plan, PR 0)

Measured on 14 Dec 2026 on a **local** `solana-test-validator` (Agave 4.3.0), not on devnet. The program was the
SBPFv3 build from PR #62 (`e_flags 0x3`, devnet feature), so the loader and VM are the ones devnet now requires.
Every number below is a whole transaction's `computeUnitsConsumed` as the validator reported it after the
transaction landed, not an estimate. Raw results: `docs/measurements/zk-compute-local-2026-12-14-a.json` (24 positions)
and `-b.json` (32 positions).

## What it means for the plan

- **Proof actions use 150,000 to 174,000 compute units, not 200,000.** The page asks for a flat 400,000, which is
  2.3 to 2.7 times what is used. Measured limits (largest seen plus 15%, decision 7): `request_open` 200,000,
  `refresh` 174,000, `refresh_delegated` 176,000, `settle` 183,000. Any priority fee paid per unit would fall by
  half or a little more. `request_open` varies with its inputs (164,531 to 173,531 over 56 opens); the others did not vary.
- **Batching saves signatures, not compute.** Per action, a batch costs the same as one action alone (within 1%), in
  legacy and v1 alike. The saving is the 5,000-lamport signature shared by the batch.
- **More keeper actions fit than the plan assumed.** `fill_open` fits 11 per legacy and 29 per v1 transaction, as
  planned. `fill_close` and `mark_out_of_range` fit 22 and 61, and `forfeit` 18 and 58, because they bring fewer
  accounts. So the keeper's fees for one position (open fill plus close fill) come to about 680 lamports in legacy
  batches and about 250 in v1 batches, against 10,000 today (the plan estimated 900 and 350).
- **Delegated refreshes: 7 per v1 transaction holds.** Each costs about 152,500 units, so 9 fit by raw compute and 7
  with the 15% margin. Legacy carries 2. Three refreshes in v1 batches of 7 cost about 2,150 lamports, as planned.
- **Settle and reclaim in one transaction works** (PR 1): 661 bytes and 161,941 units, one signature fewer, and the
  account is gone afterwards. It fits a legacy transaction with room to spare.
- **v1 changes no compute.** The same action costs the same in v1 and legacy (the small differences come from
  funding accrual timing, not the format). v1's gains are room (4,096 bytes, 64 accounts) and no compute-budget
  instruction. These runs set the v1 loaded-accounts limit to 64 MiB so it never limited anything; PR 4 should
  measure a tighter value, since a v1 transaction that leaves it unset fails.
- **Rent could not be confirmed.** This validator charges 3,918,480 lamports for the 435-byte account, the rate
  before Solana's rent cut. The plan's 1,449,725 (SIMD-0437 step 3) needs a devnet check: `solana rent 435 -u devnet`.

## What a devnet run would add

- **Devnet's own feature set.** Locally every 4.3.0 feature was active except Alpenglow (286 of 287). Devnet may
  differ on some, and compute pricing follows the active features.
- **Pyth prices.** The local market is Authority-priced (`set_mark`). Devnet's SOL, BTC and ETH markets are Pyth-priced,
  so `fill_open`, `fill_close`, `mark_out_of_range` and `forfeit` also read a price account. That adds compute per
  action and one shared account per batch (which keeps `fill_open` at about 29 per v1 transaction).
- **The deployed verifying keys.** These runs used fresh dev keys from `npm run setup:dev` and a scratch program id.
  The circuits and public inputs are the same, so proof costs should match closely, but that is inferred.
- **Real fees and RPC handling** of v1 transactions (sent as base64) and of priority fees.

## Results

Runs: 2 (2026-12-14 04:03 UTC, 2026-12-14 04:07 UTC), validator 4.3.0, program e_flags 0x3.

### One action per transaction, as sent today

| Action | Signer | Samples | Compute units (min / median / max) | Bytes | Accounts | Limit (max + 15%) | Today |
|---|---|---|---|---|---|---|---|
| set_mark | authority | 4 | 5,346 / 5,346 / 5,346 | 227 | 3 | 7,000 | none (200,000 default) |
| request_open | owner | 56 | 164,531 / 166,031 / 173,531 | 842 | 9 | 200,000 | 400,000 |
| fill_open | keeper | 2 | 12,804 / 12,804 / 12,804 | 342 | 7 | 15,000 | none (200,000 default) |
| refresh | owner | 2 | 150,527 / 150,527 / 150,527 | 589 | 5 | 174,000 | 400,000 |
| set_refresher | owner | 20 | 8,986 / 8,986 / 14,986 | 309 | 5 | 18,000 | none (200,000 default) |
| refresh_delegated | watchtower | 2 | 152,765 / 152,765 / 152,765 | 622 | 6 | 176,000 | 400,000 |
| request_close | owner | 24 | 7,468 / 7,468 / 7,468 | 244 | 4 | 9,000 | none (200,000 default) |
| fill_close | keeper | 2 | 9,908 / 9,908 / 9,908 | 243 | 4 | 12,000 | none (200,000 default) |
| settle | owner | 2 | 158,677 / 158,677 / 158,677 | 648 | 8 | 183,000 | 400,000 |
| close_account | owner | 2 | 3,264 / 3,264 / 3,264 | 211 | 3 | 4,000 | none (200,000 default) |
| settle + close_account (one transaction) | owner | 2 | 161,941 / 161,941 / 161,941 | 661 | 8 | 187,000 | 400,000 |
| mark_out_of_range | keeper | 2 | 7,272 / 7,272 / 7,272 | 243 | 4 | 9,000 | none (200,000 default) |
| forfeit | keeper | 2 | 15,103 / 15,103 / 15,103 | 342 | 7 | 18,000 | none (200,000 default) |
| crank_funding | anyone | 2 | 5,023 / 5,164 / 5,304 | 210 | 3 | 7,000 | none (200,000 default) |

### Batches

| Action | Transaction | Actions | Compute units | Per action | Bytes | Accounts |
|---|---|---|---|---|---|---|
| fill_open | single, v1 | 1 | 12,523 | 12,523 | 355 | 7 |
| fill_open | batch, legacy | 11 | 138,175 | 12,561 | 1,182 | 28 |
| fill_open | batch, v1 | 11 | 137,742 | 12,522 | 1,165 | 27 |
| fill_open | batch, v1 | 15 | 188,111 | 12,541 | 1,489 | 35 |
| refresh_delegated | batch, legacy | 2 | 305,099 | 152,550 | 1,006 | 8 |
| refresh_delegated | batch, v1 | 7 | 1,066,619 | 152,374 | 2,898 | 17 |
| fill_close | single, v1 | 1 | 9,627 | 9,627 | 256 | 4 |
| fill_close | batch, legacy | 5 | 48,285 | 9,657 | 463 | 9 |
| fill_close | batch, v1 | 5 | 48,416 | 9,683 | 440 | 8 |
| mark_out_of_range | single, v1 | 1 | 7,272 | 7,272 | 256 | 4 |
| mark_out_of_range | batch, legacy | 9 | 65,598 | 7,289 | 643 | 13 |
| mark_out_of_range | batch, v1 | 9 | 65,448 | 7,272 | 624 | 12 |
| forfeit | single, v1 | 1 | 14,822 | 14,822 | 355 | 7 |
| forfeit | batch, legacy | 9 | 133,548 | 14,839 | 766 | 16 |
| forfeit | batch, v1 | 9 | 133,403 | 14,823 | 747 | 15 |

(Both runs are in the JSON files; the second run repeated the first's numbers to the unit where the inputs were the same.)

### How many fit in one transaction

Counted with a different owner for every position, as on devnet. Legacy is capped at 1,232 bytes; v1 at 4,096
bytes, 64 accounts and 1.4 million compute units.

| Action | Compute per action (largest batch) | Legacy | v1 | v1 with the 15% margin | Signature fee per action, legacy / v1 |
|---|---|---|---|---|---|
| fill_open | 12,561 | 11 (1,232 bytes) | 29 (64 accounts) | 29 | 455 / 172 lamports |
| fill_close | 9,683 | 22 (1,232 bytes) | 61 (64 accounts) | 61 | 227 / 82 lamports |
| mark_out_of_range | 7,302 | 22 (1,232 bytes) | 61 (64 accounts) | 61 | 227 / 82 lamports |
| forfeit | 14,908 | 18 (1,232 bytes) | 58 (64 accounts) | 58 | 278 / 86 lamports |
| refresh_delegated | 152,550 | 2 (1,232 bytes) | 9 (1.4M compute units) | 7 | 2,500 / 714 lamports |

Position account: 435 bytes, 3,918,480 lamports of rent on this validator.

## How to run it again

```
# toolchain as in HARDENING.md (Agave 4.3.0, platform-tools v1.57)
(cd zk && npm ci && npm run setup:dev)            # dev zkeys; rewrites programs/ringside_zk_perps/src/vk.rs to match them
# use a scratch copy or a scratch program id: never commit the regenerated vk.rs or a new program keypair
cargo build-sbf --manifest-path programs/ringside_zk_perps/Cargo.toml --arch v3 --tools-version v1.57 \
  --sbf-out-dir target/deploy --features devnet
cd client && npm ci && npm run build
node scripts/measure-compute.mjs --out ../docs/measurements/zk-compute-local-<date>.json   # about 5 minutes, proves every step
node scripts/measure-compute-report.mjs ../docs/measurements/zk-compute-local-*.json      # the tables above
```

The script starts its own validator (`scripts/zk-localnet.mjs`), opens one position per owner, and sends every
action once as the page and the keeper send it today, then again as legacy and v1 batches. It stops the validator
and removes its ledger when done.

## Where these numbers are used

- **PR 1 (#82):** the page settles and closes the account in one transaction (the `settle + close_account` row).
- **PR 2:** `client/src/zk/program.ts` `ZK_CU_LIMITS` replaces the flat 400,000 with the "Limit (max + 15%)" column for
  `request_open`, `refresh`, `refresh_delegated`, `settle` and `settle + close_account`. A transaction that also reads a price
  account (Pyth-priced markets) gets `PRICE_READ_CU` (25,000) more, until a devnet run measures the real cost. A priority fee is off
  unless the page is built with `VITE_ZK_PRIORITY_FEE` (micro-lamports per compute unit, at most 10,000,000); leave it unset on devnet.
- **Keeper batches (PRs 3 and 6):** the keeper packs proofless actions into legacy transactions (about 11 fills each), or with `--v1`
  (or `ZK_KEEPER_V1=1`) into v1 transactions (about 29 fills each) within 4,096 bytes, 64 accounts and 1,400,000 compute units. Each
  action counts at its measured cost above plus a fifth; sweep was not measured and counts as 18,000 (inferred). On a Pyth market every
  instruction also counts `PRICE_READ_CU`. `ZK_KEEPER_PRIORITY_LAMPORTS` sets a flat v1 priority fee (default none). A cluster that refuses
  v1 gets legacy for the rest of the pass.
