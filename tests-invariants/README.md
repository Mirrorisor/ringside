# tests-invariants: property, invariant and stateful fuzz tests for Ringside perps

Off-chain, local only. No RPC, no keys, no network. The harness targets the **plaintext perps
program on `main`** (`programs/ringside_perps`). The private market reuses the same formulas, and the
harness is built so its encrypted engine can be plugged in later (see the last section).

```
cargo test --release                                     # all properties at default case counts
PROPTEST_CASES=200000 cargo test --release --test engine_invariants
PROPTEST_CASES=1000000 cargo test --release --test maths_props
cargo test --release --test regressions -- --ignored     # known breaks (they fail until fixed)
cargo test --release --test engine_invariants -- --ignored  # INV-1s mark-to-market probe
cargo run --release --example stats -- 50000 150          # what the sequences exercised
cargo run --release --example shrink_mtm -- 5000          # find + shrink an INV-1s break
RINGSIDE_FUZZ_KNOWN_PANICS=1 cargo test --release         # also feed the known-panic inputs (F2/F3)
# long multi-threaded campaign over every profile; new breaks are shrunk into <out>/new-break-*.txt
# (anchor's emit! prints "data: ..." lines off-chain: filter them)
cargo run --release --example campaign -- <scenarios> <threads> <max_blocks> <seed> <out> | grep -v '^data: '
```

### Campaign profiles (`strategies::Profile`, `profile_strategy`)

Scenarios are sequences of *blocks* (a single op or a composite), flattened into ops:

* `Mixed`: the original single-op mix.
* `LpChurn`: LP deposits, withdrawal requests and completions interleaved with trading, plus full
  cycles (deposit, request, > 24 h of hourly funding cranks, withdraw).
* `Funding`: skewed books held for 1-60 h with hourly cranks, then increases that realise funding
  into collateral, a liquidation sweep and optional closes.
* `Cascade`: 3-11 leveraged positions on one side plus counterparties, then 1-7 sharp adverse
  windows inside the 15% band (3-14.5% each), each followed by a keeper liquidation sweep and an ADL
  sweep. Optional rebound, then the counterparty closes and ADL runs again. Liquidations feed
  insurance, and profitable closes feed the budget/ADL.
* `Everything`: all of the above mixed.

Known breaks don't hide new ones. F2/F3 inputs are kept out of the generators (`known_panic`). An
INV-1 break in an op whose settlements paid out more realised profit than the LP equity before
the op is classified as the known **F1** (`classify_known`): it is counted, INV-1 is no longer
checked for that run, and every other invariant keeps being checked. Anything else fails and is
shrunk.

Use `--release`. The crate keeps `overflow-checks = true` in both profiles, as the deployed program
does, so arithmetic overflow shows up as a panic the same way it aborts on-chain.

## Layout

| file | what |
|---|---|
| `src/engine.rs` | `PerpsEngine` trait plus engine-neutral types (`Snapshot`, `Settlement`, `Event`, `Capabilities`) |
| `src/plaintext.rs` | `PlaintextEngine`: the adapter for `programs/ringside_perps` on main |
| `src/exact.rs` | arbitrary-precision rational references for pnl, funding and equity |
| `src/invariants.rs` | the invariant suite (state checks, per-step LP-equity identity, per-settlement checks) |
| `src/strategies.rs` | proptest `Op`/scenario strategies, `init`/`apply`/`run` (generic over the engine) |
| `tests/maths_props.rs` | pure-function properties: pnl, funding, settle_close, worst-of execution, band, fee split, LP shares, entry averaging, overflow domain |
| `tests/engine_invariants.rs` | stateful sequences plus targeted properties, instantiated per engine by `engines!{}` |
| `tests/regressions.rs` | minimal deterministic repros of every break found (`#[ignore]` while they fail) |

The program gained one feature-gated module, `ringside_perps::fuzz_hooks` (`--features fuzz-hooks`,
off by default and never in the SBF build). It holds public wrappers over the private pure helpers,
so the harness runs the real `settle_close`, `accrue_funding`, `cover_with_insurance`,
`check_budget`, `shares_for` and the others instead of copies. The handler bodies (`execute_order`,
`liquidate`, `auto_deleverage`, LP flows) need Anchor contexts and SPL CPIs, so the adapter re-types
them statement for statement, with line references. **If a handler changes, update
`plaintext.rs`.** A mutation of the program's own `liquidate` is not seen, because only the port
runs. Mutations of the helpers and of the port are caught (checked: `settle_close` +2, maintenance
x1.5, insurance +1).

## Invariants (as defined from the code)

* **INV-1 cash solvency:** after every instruction, `vault_usdc >= trader_collateral + reserved`.
  `trader_collateral` is the collateral of every position plus the escrow of pending orders.
  `reserved` is protocol fees + creator fees (early + locked) + market insurance.
  **INV-1s mark-to-market:** `vault_usdc >= reserved + escrow + Σ max(0, exact equity at the mark)`.
  It is counted on every run and enforced only by the ignored probe, because it depends on caps
  versus LP capital (see F1).
* **INV-2 conservation, zero tolerance:**
  * Token supply is constant: vault + all wallets == minted.
  * For every instruction, `Δ(vault_usdc − trader_collateral − reserved)` (the LP equity) equals,
    exactly, `−Σ realised trader PnL + Σ funding realised on increases + Σ LP fee share +
    Σ insurance spent + LP deposits − LP withdrawals`.
  * Every fee split satisfies `protocol + keeper + creator + insurance ≤ fee`.
  * Every close/ADL satisfies `payout + fee_taken == collateral + realised`.
  * Rounding dust: the booked realised PnL is within 2 micro-USDC of the exact rational value (one
    truncation each in `pnl` and `funding_owed`). The direction is recorded: it favours the trader
    on the loss side (F5).
* **INV-3:** every liquidation, and every reveal, is of a position whose *exact* equity at the
  mark is below maintenance. A liquidation succeeds iff the engine's equity is below maintenance,
  and the engine never refuses a position that is more than 2 units underwater.
  On main every liquidation counts as a reveal: `PositionClosed` publishes the position.
* **INV-4:** no panic. Aggregates (`oi_*`, `units_*`, `open_positions`, `net_oi_total`,
  `unrealised_profit`, LP shares) equal the sums over positions after every instruction. Flat
  round trips never return more than was posted (beyond the F4 dust bound).
* **INV-5:** a liquidation leaves no bad debt on the books: realised ≥ −collateral, keeper +
  insurance == max(equity, 0), the trader keeps nothing and the position is fully closed. Main has
  **no partial liquidation**: `Capabilities::partial_liquidation == false`, so the partial op is a
  no-op (`Unsupported`). The suite already checks partial settlements generically (equity after ≥ 0,
  healthier or closed) for an engine that has them.

## Findings on main @ 9712bd8 (repros in `tests/regressions.rs`)

* **F1, INV-1, economic:** a winning close can be paid out of other traders' escrow and
  `reserved`. Nothing bounds *unrealised* profit by LP capital after the open:
  * `check_budget` uses realised PnL only.
  * `withdraw_liquidity` requires only `net_oi_total ≤ 50%` of the remaining LP assets, much looser
    than the per-market open caps.
  * `pay_from_vault` pays from the one token account that also holds collateral, escrow and
    reserved funds.

  Shrunk repro (`f1_*`): LP2 leaves with 93%, then a 2x long rides a ~17x trend (every TWAP window
  stays inside the 15% band) and closes, ending $0.63 short. With bigger gains the close reverts as
  unpayable instead. Either way, the last party out is not paid in full.
* **F2, INV-4 panic:** `execute_order` computes `pos.collateral + order.collateral - fee`
  (lib.rs:554) and underflows when collateral < fee, for example collateral 1 with size 667 on
  Tier 0. The keeper's execute aborts until the order expires. This is grief only.
* **F3, INV-4 panic:** entry averaging divides by zero on dust sizes, when both
  `(size << 64) / price` terms are 0 (lib.rs:574-575). Grief only.
* **F4, dust:** merged entries floor `units`, which rounds a short's entry up, by about
  `price_q64 / 2^64` micro-USDC per term. A flat round trip at 2^65 mints 1 micro-USDC. Far below
  transaction fees.
* **F5, dust:** `pnl()` and `funding_owed()` truncate toward zero, so a losing trader is under-charged
  by less than 1 unit per term. Informational.
* Edge notes, pinned by tests: `pnl` is only defined while |mark − entry| × size < 2^127, and
  `settle_close` truncates (`as u64`) equity above u64::MAX. Both are far outside real prices
  (~2^45..2^70 Q64 for 6-dp tokens) and sizes.

## Adding the encrypted (private-market) adapter

1. Create `src/encrypted.rs` with `pub struct EncryptedEngine` implementing `PerpsEngine`:
   * Drive the private-market instructions (direct calls into its maths modules, or a
     LiteSVM/`solana-program-test` bank for the compiled program) for `request_order`,
     `execute_order`, `liquidate`, `liquidate_partial` (if supported), `auto_deleverage`, `crank`
     and the LP flows. Return `EngineError::Reverted` for failed instructions and roll back state,
     as a transaction would.
   * `reveal()` must go through the protocol's real reveal path. Emit `Event::Revealed` with the
     equity and maintenance the protocol used, so INV-3 can check that only underwater positions
     are ever revealed. Emit `Event::Settled` for every close, liquidation and partial liquidation,
     filling the `*_before` inputs (size, collateral, entry, funding snapshot, index, mark, px).
   * `snapshot()` is a **test-only decryption oracle**: decrypt the positions and aggregates with
     the test keys so the suite can check plaintext invariants. Never expose it on-chain.
   * Set `capabilities()` to match (`partial_liquidation`, `reveal`).
2. Add `pub mod encrypted;` in `src/lib.rs`, and one line in `tests/engine_invariants.rs`:
   `encrypted => EncryptedEngine::new(),` inside `engines! { ... }`.
   Every property and the same strategies then run against both engines. To compare them
   differentially, run the same `(Setup, Vec<Op>)` through both and diff the snapshots.
3. If the private market changes rounding (for example fixed-point ciphertext maths), change the
   dust bounds in `invariants::check_settlement` only after the protocol documents the policy, and
   keep the check that the dust always favours the protocol.
