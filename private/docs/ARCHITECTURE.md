# Ringside private market: architecture

## Choice: Arcium MPC (C1), not ZK commitments or a TEE
- **Why Arcium.** The feasibility spike (`/workspace/ringside-arcium`, RESULTS.md) showed a
  division-free liquidation check fits Arcium's per-computation limit (500M weight vs the
  ~5.7B that was rejected), runs on a local Arcium cluster, and lets the *chain* hold
  encrypted state that no single party can read. Liquidation needs someone to evaluate
  every position at every mark *without the trader online*; MPC does that, ZK proofs of
  health do not (the trader or a watchtower would have to prove health on every mark,
  and a missing proof cannot distinguish "offline" from "underwater").
- **Why not a TEE (MagicBlock PER).** Faster and simpler, but the trust root is one Intel
  TDX enclave plus its operator, and TDX attestation was forged in 2025 (TEE.fail).
  It remains the fallback behind the same interface if Arcium latency is unacceptable.
- **Why not commitments + ZK only.** Kept as the *escape hatch* instead: every account carries a
  SHA3 commitment whose opening the owner holds, so exits never depend on MPC.

## Data model (see `private/math` for exact formulas)
- Position = signed lots `pos` + locked `collateral` + public `basis = mark - index` at open.
  PnL incl. funding is `pos * ((mark - index) - basis)`: multiplication by public values only.
  No secret division anywhere, which is what made the spike's v1 circuit too big.
- All balances are exact integers in scaled units (1e9 per micro-USDC). Nothing rounds except
  withdrawals (whole micro-USDC, dust stays with the trader).
- The vault is the counterparty (as in `ringside_perps`). The MPC keeps an encrypted market
  `Book` (total liabilities, OI per side, Σ pos·basis); the pool's PnL is
  `vault - liabilities - lp_capital + fees` and is never stored.

## Flow of one op
1. Owner (or anyone, for `liquidate`) calls the queue instruction. The program checks public
   rules (`ringside_private_math::rules`: bucketed amounts, fresh mark, position-count cap,
   one liquidation check per mark update, LP cooldown), bumps `seq`, captures the mark, index
   and `vault_free`, marks the market `busy` and queues the Arcium computation.
2. The MPC cluster decrypts the account + book (+ order), evaluates the circuit, and returns:
   new `Enc<Mxe>` account and book, the account re-encrypted to the owner's view key with a
   fresh 128-bit salt, the SHA3 commitment, and 1-3 public flags.
3. The callback checks it is the market's pending computation (else it is ignored), verifies the
   cluster signature, and stores everything. An aborted computation leaves state unchanged and
   refunds a pending deposit. The callback never recomputes anything at the current mark.
4. Token movements: deposits move at queue time; withdrawals, liquidator fees and LP payouts are
   credited to `owed` in the callback and transferred by `claim*` (no CPI inside callbacks).

## Liveness
- `cancel_stale`: anyone, after `stall_slots`. Drops the pending op (its late callback is ignored),
  refunds a pending deposit, sets reduce-only.
- `enter_escape`: after a stall plus `escape_after_slots` with no callback. Mark frozen; owners
  `escape_claim` with their opening (checked against the commitment, plaintext settlement at the
  frozen mark), then `escape_withdraw` pro-rata after the window; the LP gets the rest.

## Solvency and conservation (proved by the tests in `private/math/tests/invariants.rs`)
- Every trader credit is clamped so total liabilities never exceed `vault_free`.
- Each op moves value only between one trader and the pool; the encrypted book equals the sum
  of accounts; Σ realised trader PnL + pool PnL (from public token flows) = 0.
- LP withdrawals must leave liabilities + traders' net open profit covered.
