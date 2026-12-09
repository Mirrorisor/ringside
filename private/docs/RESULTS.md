# Ringside private market: results (devnet pilot only)

All numbers are from **Arcium localnet** on this box (solana-test-validator 3.1.10, Arcium 0.16.0,
2 Arx nodes + trusted dealer in Docker; the box was shared with other jobs). Devnet was not used:
devnet airdrops were rate-limited throughout the spike and this run. Raw per-op records:
`docs/e2e-localnet-run1.jsonl` (run 1, 9 Dec 2026 ~08:07–08:09 AWST, `@arcium-hq/client` cipher) and
`docs/e2e-localnet-run2-cleanroom.jsonl` (run 2, ~08:15–08:18 AWST, fresh localnet, orders sealed and views opened with the
clean-room Apache-2.0 `@ringside/crypto` from origin/grok/crypto-client: byte-compatible with the MPC cluster in practice).
Both runs: 25/25 checks.

## End to end (scripts/e2e.ts): 25/25 checks pass, 0 failures
Market: max leverage 10x, maintenance 500 bps, liq fee 0.5 USDC, partial liquidation on,
deposit unit 1 USDC, min_private_positions 3, OI sized to 1x insurance, LP 1000 USDC.

1. 9 computation definitions registered (all weights accepted, largest `liquidate` 1.75B CU).
2. init_book; 3 accounts opened (random account_id, fresh wallet and view key each); owner view decrypts to the deposit.
3. deposit, withdraw → `owed` → `claim` pays exactly; over-withdraw → `ok=false`, state unchanged.
4. Order with a wrong binding tag → `ok=false`, nothing changes. A long 1e6 lots @ $100 on 20 USDC (5x) → opened.
   B short 1e6 lots (negative `pos` decoded from `p+v`). C at >100x → rejected.
5. Liquidation check on healthy A: no-op, only `liquidated=false` revealed (no Liquidated event). A second check at the same mark is refused (`CheckedAtThisMark`).
6. Mark → $84 (+ funding): **partial liquidation** (1e6 → 5e5 lots). Mark → $70: **full liquidation**, bad debt absorbed by the pool.
7. B closes: credited PnL incl. funding **exactly** equal to the spec (`free = 80.000002 USDC`), withdraws 79 USDC.
8. `refresh_view` re-encrypts to a new owner key; vault balance == `vault_free + owed_total + lp_owed`.
9. Stall: one Arx node stopped (`docker stop`), a deposit queued and stuck; a second op refused (`Busy`).
   After `stall_slots` `cancel_stale` clears it, market goes reduce-only and the deposit is refunded to `owed`.
   After `escape_after_slots` `enter_escape`; each owner reveals the opening of their commitment
   (`escape_claim`, SHA3 verified on-chain): A 30 USDC, B 1.000002, C 15 (10 free + 5 equity of an open short).
   Forged/repeated claims refused. After the window `escape_withdraw` pays each claim, C claims its refunded deposit,
   LP takes the remainder: **vault ends at exactly 0**. Stall → all exits took 27.8 s of wall time with these short test windows.

## Latency and cost per op (run 1, localnet)

Across both runs (17 MPC ops each, excl. init_book): run 1 p50 2.95 s / p90 3.46 s / max 4.99 s; run 2 p50 3.43 s / p90 4.47 s / max 7.48 s.
Run 2: open 2.84–3.45 s (6–7 slots), close 3.46 s (6), liquidate 3.43–4.47 s (7–9).

Wall time is from sending the queue tx to the confirmed callback. "Net payer" is the queueing wallet's
lamport change after `claimComputationRent` refunds the computation account (rent column).
Localnet cluster `cuPrice` is 0, so the MPC execution fee is 0 here (see devnet estimate below).

| op | n | ms to callback | slots | queue CU | callback CU | net payer lamports | comp-acct rent refunded |
|---|---|---|---|---|---|---|---|
| open_account (init_account) | 3 | 2946 / 2895 / 3350 | 6 | 161–174k | 140–144k | 4,288,440 (PrivAccount rent) | 4,999,240 |
| deposit | 1 | 3400 | 6 | 176k | 146k | 15,000 | 5,416,840 |
| withdraw | 3 | 2838–2945 | 6 | 145–150k | 140–144k | 15,000 | 5,486,440 |
| **open_position** | 5 | 2851 / 3448 / 2883 / 2905 / 3417 | 5–6 | 180–214k | 142–143k | 968,520 (953,520 NonceGuard rent + 15,000) | 7,170,760 |
| **close_position** | 1 | 3462 | 7 | 143k | 139k | 15,000 | 5,792,680 |
| **liquidate** (healthy check) | 1 | 4988 | 10 | 156k | 142k | 1,469,640 (first check: LiqReward PDA rent) | 6,175,480 |
| **liquidate** (partial) | 1 | 2948 | 6 | 149k | 142k | 15,000 | 6,175,480 |
| **liquidate** (full) | 1 | 3455 | 7 | 149k | 150k | 15,000 | 6,175,480 |
| refresh_view | 1 | 2955 | 6 | 139k | 137k | 15,000 | 4,929,640 |

- Base cost of any op: 15,000 lamports (10,000 tx fee for two signatures + 5,000 to the Arcium fee pool), plus
  ~4.9–7.2M lamports of computation-account rent that is refunded by `claimComputationRent`.
- The queue tx needs more than the default 200k CU for `open_position` (set a 400k+ compute-unit limit).
- Callbacks: two nodes race to submit; one fails with `AlreadyCallbackedComputation` (harmless, paid by the node).
- **Devnet/mainnet MPC fee estimate** (cuPrice 1 µlamport/CU on both public clusters, from the spike's account reads):
  open 1.07B CU ≈ 1,067 lamports; close 1.18B ≈ 1,184; liquidate 1.75B ≈ 1,751. Negligible next to the base fee.
- Comparison with the spike: its check took p50 2.97 s / 4–6 slots; this design's ops are in the same range (2.8–3.5 s, 5–7 slots), the healthy check outlier was 5.0 s / 10 slots.

## Tests
- `private/math` (plaintext spec, proptest): 17 tests incl. market-world invariants (book = Σ accounts, solvency,
  conservation from public flows, escape payouts ≤ vault), rounding farm, dust, extreme bounds, partial→full,
  commitment binding, and one regression test per red-team / crypto finding. Long soak (`PROPTEST_CASES=20000 SOAK_ITERS=20000`, 20.8 s): 20,000 random markets, 133,709 opens, 92,384 closes,
  11,085 full + 6,812 partial liquidations, 2,449 clamped (bad-debt) settlements, 78 liquidations with the fee unpaid
  (vault too small), 1,020,452 healthy checks, 0 invariant violations; `market_invariants_hold` at 20,000 proptest cases.
- `private/encrypted-ixs` (Arcis interpreter vs the spec): 7 differential tests pass (liquidate 60 cases, partial long/short,
  open/close/withdraw/deposit, lp_withdraw_check, constant healthy reveal, negative values + refresh_view).
- CI: `.github/workflows/private.yml` runs both on PRs touching `private/**`.

## What is not done / not measured
- Devnet deploy (no SOL). Throughput under concurrency (one op per market at a time by design: ~0.3 ops/s/market).
- Recovery after the node restart (spike: key material lost; the market stays in escape mode, which is the intended outcome).
