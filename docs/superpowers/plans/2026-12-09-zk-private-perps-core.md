# ZK Private Perps — Core (circuits + program) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the three Groth16 circuits (open, refresh, settle) and the `ringside_zk_perps` Solana program that enforces the approved ZK design on chain, with dev keys and attack tests, ready for a devnet pilot.

**Architecture:** Each position is a Poseidon commitment to `(owner_secret, side, notional, salt)` held in a `ZkAccount`; everything else (collateral tier, entry, funding snapshot, range, seq) is public on the account. The trader's device proves margin and health with Groth16 circuits (Circom + snarkjs); the program rebuilds every public input itself from account/market state and verifies with `groth16-solana` (alt_bn128 syscalls). Opens and closes are two-step (request, keeper fill after a delay); forfeits are force-closes the owner settles later with a proof.

**Tech Stack:** Circom 2 (`circom2` npm, wasm), `circomlib` (Poseidon, comparators), `snarkjs` (setup, proving, `circom_tester`-style witness checks), Node `node:test`; Anchor 0.31.1, `groth16-solana` 0.3.x, `solana-program-test` 2.3 (native processor tests).

**Spec:** `docs/superpowers/specs/2026-12-09-zk-private-perps-design.md` (approved 9 Dec 2026).

**Not in this plan (separate plans):** Plan 2 — browser/phone prover, trading screen, PnL toggle, public positions + thesis posts, memo/key derivation. Plan 3 — memecoin risk calibration on `/data/backtest`, Pyth price source for majors, public LP pricing, the multi-contributor ceremony.

## Global Constraints
- Commits authored `Mirrorisor <glydecooper1@gmail.com>`, no Co-Authored-By / Claude / AI lines. Never push to `main`; work on branch `zk-design`. No keys, `.env` or ceremony toxic waste in git (dev `.zkey` files are generated, not committed; only verifying keys and fixture proofs are committed).
- New program only: `programs/ringside_zk_perps`, never imports or modifies `ringside_perps` state except **reading** a perps `Market` account as a price source.
- Field: BN254 scalar field. Every hidden or public integer entering arithmetic is range-checked with `Num2Bits` to its bound below, so no product or sum can wrap.
- Units and bounds (circuits, JS spec and program must agree exactly):
  - side `s`: 0 long, 1 short (hidden). notional `N`: micro-USDC, `1 ≤ N < 2^48` (hidden).
  - collateral `C`: micro-USDC after the open fee, `< 2^48` (public). Tiers in v1: 100, 1,000, 10,000 USDC.
  - prices (`E` entry, `M` mark, `lo`/`hi` range, `band_lo`/`band_hi`): Q64 SOL-per-token like `ringside_perps` (`band_anchor_q64`), `1 ≤ p < 2^96`.
  - funding index `I`: same scale as `ringside_perps` (`FUNDING_SCALE = 1e12`), **non-decreasing**, `< 2^80`; both sides pay (v1 borrow fee). Owed = `N·(I_now − I_snap)/1e12`.
  - `Fmax`: index headroom the proof must budget = `max_rate_per_hour × range_lifetime_hours`, public param.
  - bps values `< 2^14`; `maxLev` integer `≤ 100`.
- PnL (quanto, as `ringside_perps::pnl`): `pnl(M) = ±N·(M − E)/E` (+ long, − short).
- Health at mark `m` (multiply through by `E·1e4·1e12`, both sides non-negative before comparing):
  `(C·1e12 − N·(I_now − I_snap + Fmax))·E·1e4 ± N·(m − E)·1e4·1e12 ≥ N·m·maint_bps·1e12`.
  It is linear in `m` and in `E`, so checking the corners suffices.
- Payout: `P = floor(max(0, (C·1e12 − N·(I_close − I_snap))·E ± N·(M − E)·1e12) / (E·1e12))`, and `P ≤ C·max_payout_mult`.
- Range grid: `hi/lo` must equal one of the market's `range_widths_bps` ratios within 1 bps, and the current mark must be inside `[lo, hi]` with the centre within 25% of the half-width of it.
- **Two v1 simplifications of the spec, to revisit in Plan 3:** (a) fills use the stored TWAP mark only (the perps `band_anchor_q64`); the spec's "worst of mark and spot" needs a spot read from the pool/curve, so until then the fill delay, band and open fee are the only defence against TWAP-lag arbitrage, and `max_notional` stays small; (b) funding is a capped borrow fee both sides pay (index non-decreasing), not premium-based.
- Public inputs are rebuilt by the program, never taken from the caller. 32-byte keys are split into `hi`/`lo` 128-bit field elements (big-endian halves).

## Review Focus
1. **Proof replayed onto another account, an older `seq`, or another payout wallet** → rejected (public inputs bind account, owner, `seq`, `params_version`, destination). Tests in Tasks 7, 9, 10.
2. **Mark moves between proving and the keeper's fill** → fill outside the proven band or range refunds the tier, never opens an unproven position. Test in Task 8.
3. **Huge or crafted witness values that would wrap the field** (`N = 2^48`, `E = 1`, `M = 2^96−1`) → circuit unsatisfiable, never a bogus pass. Tests in Tasks 3–5.
4. **Settling twice, or settling a forfeited account after the claim window** → second settle fails; swept tier goes to LP once. Tests in Tasks 10–11.
5. **Forfeit at the boundary** (mark exactly at `lo`/`hi`, grace exactly elapsed, range expiry with mark inside) → inside-range mark at the edge is healthy (no forfeit); grace boundary uses `≥`; expiry forfeits. Tests in Task 11.

---

### Task 1: Workspace and reference maths (JS spec)

**Files:**
- Create: `zk/package.json` (deps: `circom2`, `circomlib`, `snarkjs`, `circom_tester`; scripts `test`, `build:circuits`, `setup:dev`, `fixtures`)
- Create: `zk/spec/math.mjs`, `zk/spec/encode.mjs`
- Test: `zk/test/spec.test.mjs`
- Modify: `.gitignore` (add `zk/build/`, `zk/**/*.zkey`, `zk/**/*.ptau`, `zk/node_modules/`)

**Interfaces:**
- Produces (`zk/spec/math.mjs`, all `bigint`): `pnlScaled({side,N,E,M})` = `±N·(M−E)` (times `E` relative to PnL); `healthyAt({side,N,C,E,m,Inow,Isnap,Fmax,maintBps}) → boolean` (the Global inequality); `healthyOverRange({...,lo,hi}) → boolean` (both ends); `openOk({side,N,C,bandLo,bandHi,lo,hi,Fmax,maintBps,maxLev,maxNotional}) → boolean` (`N ≤ C·maxLev`, `N ≤ maxNotional`, healthy at the 4 corners `E∈{bandLo,bandHi} × m∈{lo,hi}` with `Inow = Isnap`); `payout({side,N,C,E,M,Iclose,Isnap,maxPayoutMult}) → bigint`; `commitment({ownerSecret,side,N,salt}) → bigint` (circomlib-compatible Poseidon(4), via `circomlibjs`).
- Produces (`zk/spec/encode.mjs`): `splitKey(bytes32) → [hi, lo]`; `toBytes32BE(bigint) → Uint8Array` — the program's encoding.

- [ ] **Step 1: Write failing tests** in `zk/test/spec.test.mjs`: `long gains when mark rises` (`pnlScaled({side:0n,N:1_000_000n,E:100n,M:110n}) === 10_000_000n`); `short mirrors long`; `healthy exactly at maintenance boundary` (construct values so both sides are equal → `true`, one unit less collateral → `false`); `open rejects leverage above max` (`N = C·maxLev + 1n → false`); `payout floors at zero` (deep loss → `0n`); `payout capped` (`≤ C·maxPayoutMult`); `funding reduces payout` (`Iclose − Isnap = 1e12` with `N = 1e6` → payout drops by 1e6 micro-USDC); `splitKey round-trips` 32 bytes.
- [ ] **Step 2: Run** `cd zk && npm test` → FAIL (modules missing).
- [ ] **Step 3: Implement** `math.mjs` and `encode.mjs` exactly per Global Constraints formulas (bigint only, no floats).
- [ ] **Step 4: Run** `npm test` → all PASS.
- [ ] **Step 5: Commit** `zk: workspace and reference maths for the private perps circuits`.

### Task 2: Shared circuit templates

**Files:**
- Create: `zk/circuits/lib/common.circom`
- Test: `zk/test/common.test.mjs` (compiles small wrapper mains under `zk/test/circuits/`)

**Interfaces:**
- Produces templates: `Commit()` (in: `ownerSecret, side, N, salt`; out: `c` = Poseidon(4)); `Bits(n)` (in: `x`; asserts `x < 2^n`); `Bool()` (asserts `x·(x−1) = 0`); `GeqBig(n)` (in: `a, b`; asserts `a ≥ b` for `a, b < 2^n`, `n ≤ 252`); `HealthAt()` (in: `side, N, C, E, m, dI, Fmax, maintBps`; asserts the Global health inequality, implemented as `GeqBig` on the two non-negative sides, with `side` selecting which side `N·(m−E)` or `N·(E−m)` is added to); `Bind(k)` (in: `k` public signals; adds `x·x` constraints so unused public inputs are bound into the proof).

- [ ] **Step 1: Write failing tests:** `Commit matches spec.commitment` (3 random tuples); `HealthAt accepts the boundary case from Task 1 and rejects one-less`; `HealthAt rejects N = 2^48 (Bits)`; `GeqBig(200) rejects a < b`; `Bool rejects 2`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** templates (circomlib `Poseidon`, `Num2Bits`, `LessThan`). Choose `GeqBig` bit-width from the max product: `2^48·2^80·2^96·2^14·2^40 < 2^252`; compute both sides as sums of non-negative terms, never subtract hidden values.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `zk: shared circuit templates (commitment, range checks, health)`.

### Task 3: `open.circom`

**Files:**
- Create: `zk/circuits/open.circom`
- Test: `zk/test/open.test.mjs`

**Interfaces:**
- Consumes: Task 2 templates; Task 1 `openOk`, `commitment`.
- Produces: public signals **in this order** (the program encodes them identically): `commitment, C, bandLo, bandHi, lo, hi, Fmax, maintBps, maxLev, maxNotional, accountHi, accountLo, ownerHi, ownerLo, seq, paramsVersion`. Private: `ownerSecret, side, N, salt`.

- [ ] **Step 1: Write failing tests:** `accepts a 3x long that openOk accepts`; `accepts a short`; `rejects leverage above maxLev`; `rejects N > maxNotional`; `rejects when unhealthy at range low for a long (corner E=bandHi, m=lo)`; `rejects wrong commitment`; `rejects N = 0`; `rejects field-wrapping inputs (N = 2^48, bandHi = 2^96)`; `property: 200 random cases agree with spec.openOk` (seeded RNG).
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** `Open()`: `Commit` equals public `commitment`; `Bool(side)`; `Bits` on every input per Global bounds; `N ≥ 1`; `N ≤ C·maxLev`; `N ≤ maxNotional`; `HealthAt` at the four corners with `dI = 0`; `Bind` the six binding inputs.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `zk: open circuit`.

### Task 4: `refresh.circom`

**Files:**
- Create: `zk/circuits/refresh.circom`
- Test: `zk/test/refresh.test.mjs`

**Interfaces:**
- Public signals in order: `commitment, C, E, Isnap, Inow, Fmax, lo, hi, maintBps, accountHi, accountLo, ownerHi, ownerLo, seq, paramsVersion`. Private: `ownerSecret, side, N, salt`.

- [ ] **Step 1: Write failing tests:** `accepts a healthy position over a ±15% range`; `rejects when funding since open makes it unhealthy` (same position, `Inow − Isnap` large); `rejects Inow < Isnap`; `rejects a range that is healthy at lo but not hi for a short`; `property: 200 random cases agree with spec.healthyOverRange`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** `Refresh()`: commitment; `Inow ≥ Isnap`; `HealthAt` at `lo` and `hi` with `dI = Inow − Isnap`; bounds; `Bind`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `zk: refresh circuit`.

### Task 5: `settle.circom`

**Files:**
- Create: `zk/circuits/settle.circom`
- Test: `zk/test/settle.test.mjs`

**Interfaces:**
- Public signals in order: `commitment, C, E, M, Isnap, Iclose, P, maxPayoutMult, accountHi, accountLo, ownerHi, ownerLo, destHi, destLo, seq, paramsVersion`. Private: `ownerSecret, side, N, salt`.

- [ ] **Step 1: Write failing tests:** `accepts the exact spec.payout for a winning long`; `rejects P + 1` and `P − 1` (floor is exact); `accepts P = 0 for a deep loss and rejects P = 1 there`; `rejects P above C·maxPayoutMult`; `rejects Iclose < Isnap`; `property: 200 random cases, only spec.payout passes`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** `Settle()`: commitment; `V = (C·1e12 − N·dI)·E ± N·(M−E)·1e12` computed as `Vpos − Vneg` with both non-negative; witness bit `neg` with `neg ⇒ P = 0 ∧ Vneg ≥ Vpos`, `¬neg ⇒ P·E·1e12 ≤ Vpos − Vneg < (P+1)·E·1e12`; `P ≤ C·maxPayoutMult`; bounds; `Bind` (includes `destHi/destLo`).
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `zk: settle circuit`.

### Task 6: Dev setup, verifying keys and fixture proofs

**Files:**
- Create: `zk/scripts/setup-dev.mjs` (local powers-of-tau `bn128` power 17 + one phase-2 contribution per circuit, all under `zk/build/`, labelled `DEV — single contributor, not for mainnet`)
- Create: `zk/scripts/export-vk.mjs` → writes `programs/ringside_zk_perps/src/vk.rs`
- Create: `zk/scripts/make-fixtures.mjs` → writes `tests/fixtures/zk/*.json`
- Test: `zk/test/fixtures.test.mjs`

**Interfaces:**
- Produces `vk.rs`: `pub const OPEN_VK: Groth16Verifyingkey`, `REFRESH_VK`, `SETTLE_VK` in `groth16-solana` format (alpha G1, beta/gamma/delta G2, IC array; G2 coordinates in the byte order `groth16-solana` expects — follow its README conversion), plus `pub const VK_LABEL: &str = "DEV single-contributor"`.
- Produces fixtures: JSON `{ "proof_a": [64 bytes, A negated as groth16-solana requires], "proof_b": [128], "proof_c": [64], "public": [[32 bytes BE] ...], "meta": {...inputs used} }` for: `open_long_ok`, `open_short_ok`, `refresh_ok`, `settle_win`, `settle_loss_zero`, and replay variants built by the Rust tests themselves (no extra fixtures needed). Fixture inputs use fixed keys `account = [7u8;32]`, `owner = [9u8;32]`, `dest = [11u8;32]`, the market params of Task 7's `test_params()`.

- [ ] **Step 1: Write failing test** `every fixture verifies with snarkjs against its vkey and its public signals equal encode() of meta`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** the three scripts; `npm run setup:dev && npm run fixtures`.
- [ ] **Step 4: Run** `npm test` → PASS.
- [ ] **Step 5: Commit** `zk: dev setup, verifying keys and fixture proofs` (commit `vk.rs` and fixtures, not `.zkey`/`.ptau`).

### Task 7: Program skeleton, market, public-input encoding

**Files:**
- Create: `programs/ringside_zk_perps/{Cargo.toml,Xargo.toml,src/lib.rs,src/state.rs,src/inputs.rs,src/verify.rs,src/vk.rs(from Task 6)}`
- Modify: `Anchor.toml` (program id, localnet/devnet), `tests/Cargo.toml` (dev-dep `ringside_zk_perps` with `no-entrypoint`)
- Test: `programs/ringside_zk_perps/src/inputs.rs` (unit), `tests/tests/zk.rs`

**Interfaces:**
- Produces `ZkMarket` (seeds `["zkmarket", id u32 le]`): `authority, usdc_mint, price_source: PriceSource { PerpsMarket(Pubkey), Authority }, mark_q64 u128 (Authority source only), mark_slot u64, max_mark_age_slots u64, funding_index u128, last_funding_ts i64, rate_per_hour u128, max_rate_per_hour u128, range_lifetime_secs i64, range_widths_bps [u16; 3], grace_slots u64, fill_delay_slots u64, claim_window_secs i64, maint_bps u16, max_lev u16, max_notional u64, max_payout_mult u16, tiers [u64; 3], open_fee u64, close_fee u64, keeper_reward u64, forfeit_penalty_bps u16, lp_capital u64, insurance u64, open_accounts u32, min_private_positions u32, oi_insurance_mult_bps u16, params_version u32, public_lp bool (false), bump`.
- Produces `fn current_mark(market, rem: &[AccountInfo], slot) -> Result<u128>` (PerpsMarket: deserialize the given `ringside_perps::Market` account (owner check = perps program id), use `band_anchor_q64`, require `slot − band_anchor_slot ≤ max_mark_age_slots`; Authority: stored mark, same freshness) and `fn fmax(market) -> u128 = max_rate_per_hour × range_lifetime_secs / 3600`.
- Produces `inputs.rs`: `split_key(&Pubkey) -> [[u8;32];2]`, `u(v: u128) -> [u8;32]` (BE), and `open_inputs(..) -> [[u8;32]; 16]`, `refresh_inputs(..) -> [[u8;32]; 15]`, `settle_inputs(..) -> [[u8;32]; 16]` in exactly the circuit orders of Tasks 3–5.
- Produces `verify.rs`: `fn verify<const N: usize>(vk, proof: &ZkProof, inputs: &[[u8;32]; N]) -> Result<()>` (`ZkProof { a: [u8;64], b: [u8;128], c: [u8;64] }`), error `ZkError::BadProof`.
- Instructions: `init_market(id, params)` (authority), `set_mark(mark_q64)` (Authority source only, `devnet` feature), `set_params(params)` (authority; bumps `params_version`), `crank_funding()` (permissionless; `funding_index += rate_per_hour·dt/3600`, rate ≤ max), `lp_deposit(amount)` / `lp_withdraw(amount)` (authority only while `public_lp == false`; withdraw keeps `lp_capital ≥ reserve(market)` where `reserve = open_accounts·max over tiers(tier·max_payout_mult)` — conservative).

- [ ] **Step 1: Write failing tests:** unit `split_key matches zk/spec/encode.mjs vector` (hard-code the JS output for `[7u8;32]`); unit `open_inputs encodes fixture meta to fixture.public` (load `tests/fixtures/zk/open_long_ok.json`); flow `init_market + set_mark + crank_funding raises the index by rate·dt`; flow `verify accepts open_long_ok and rejects it with one public input changed`; flow `lp_withdraw below reserve fails`.
- [ ] **Step 2: Run** `cargo test -p ringside_zk_perps && (cd tests && cargo test zk)` → FAIL.
- [ ] **Step 3: Implement** the above.
- [ ] **Step 4: Run** → PASS. Also `anchor build -p ringside_zk_perps` with no stack-offset warnings; note CU of one `verify` in the test log (`ComputeBudget` 400k requested per proof ix).
- [ ] **Step 5: Commit** `zk-perps: program skeleton, market, funding, proof verification`.

### Task 8: Open (request + fill + refund)

**Files:**
- Modify: `programs/ringside_zk_perps/src/lib.rs`, `src/state.rs`
- Test: `tests/tests/zk.rs`

**Interfaces:**
- `ZkAccount` (seeds `["zkacct", market, owner, account_id u64 le]`): `market, owner, commitment [u8;32], tier_index u8, collateral u64, entry_q64 u128, funding_snapshot u128, lo u128, hi u128, range_expiry i64, out_of_range_since u64 (0 = in range), seq u64, status: Status { PendingOpen, Open, PendingClose, Closed, Forfeited, Done }, band_lo u128, band_hi u128, request_slot u64, close_mark_q64 u128, close_index u128, closed_ts i64, bump`.
- `request_open(account_id, commitment, tier_index, band_lo, band_hi, lo, hi, proof)`: market not reduce-only; mark fresh; range on grid (Global rule) around the current mark; band contains current mark; OI cap `(open_accounts+1)·tier·max_lev·1e4 ≤ lp_capital·oi_insurance_mult_bps` (tier notional bound, decision 7); transfers `tiers[i]` from owner; `collateral = tier − open_fee` (fee to insurance); verify `OPEN_VK` with `open_inputs(... seq = 0 ...)`; `seq = 1`; status `PendingOpen`.
- `fill_open()` (permissionless, `slot ≥ request_slot + fill_delay_slots`): `M = current_mark`; if `M ∉ [band_lo, band_hi]` or `M ∉ [lo, hi]` → refund `tier` (fee included) to owner's USDC account, status `Done`; else `entry = M`, `funding_snapshot = funding_index`, `range_expiry = now + range_lifetime_secs`, status `Open`, `open_accounts += 1`.
- Event `PrivateOk { market, open_accounts, private_ok: open_accounts ≥ min_private_positions }` on every count change.

- [ ] **Step 1: Write failing tests:** `open_long_ok fills to Open with entry = mark`; `fill before delay fails`; `mark moved outside band → refund full tier, status Done` (Review Focus 2); `range not on grid → request fails`; `OI cap full → request fails`; `fixture proof submitted for a different account_id fails BadProof` (Review Focus 1); `same proof submitted twice for the same account fails (account already exists)`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `zk-perps: two-step private open with refund on a moved mark`.

### Task 9: Refresh

**Files:** Modify `programs/ringside_zk_perps/src/lib.rs`; Test `tests/tests/zk.rs`; Modify `zk/scripts/make-fixtures.mjs` (fixture `refresh_ok` must use `seq = 1` and the entry/snapshot Task 8's test produces)

**Interfaces:**
- `refresh(lo, hi, proof)` (owner signs): status `Open`; mark fresh; range on grid around current mark; verify `REFRESH_VK` with `refresh_inputs(commitment, collateral, entry, funding_snapshot, funding_index_now, fmax, lo, hi, maint_bps, account, owner, seq, params_version)`; then `seq += 1`, set range, `range_expiry = now + lifetime`, `out_of_range_since = 0`.

- [ ] **Step 1: Write failing tests:** `refresh_ok moves the range and resets expiry`; `replaying refresh_ok after it landed fails (seq moved)` (Review Focus 1); `refresh after set_params fails until re-proved with the new params_version`; `refresh signed by another wallet fails`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `zk-perps: refresh safe range`.

### Task 10: Close and settle

**Files:** Modify `programs/ringside_zk_perps/src/lib.rs`; Test `tests/tests/zk.rs`; Modify `zk/scripts/make-fixtures.mjs` (settle fixtures matching Task 10's test state)

**Interfaces:**
- `request_close()` (owner): status `Open` → `PendingClose`, `request_slot`.
- `fill_close()` (permissionless, after delay): `close_mark_q64 = current_mark`, `close_index = funding_index`, `closed_ts = now`, status `Closed`, `open_accounts −= 1`. Position no longer counts toward OI; its tier stays escrowed.
- `settle(p: u64, proof)` (owner signs; `dest` = owner's USDC token account, also in public inputs): status `Closed` (or `Forfeited` within `claim_window_secs`, Task 11); verify `SETTLE_VK` with `settle_inputs(commitment, collateral, entry, close_mark, funding_snapshot, close_index, p, max_payout_mult, account, owner, dest, seq, params_version)`; payout `= p − close_fee` floored at 0 (Forfeited: also `− tier·forfeit_penalty_bps/1e4`, split keeper-insurance per spec); LP ledger `lp_capital = lp_capital + collateral − p` (signed, checked); status `Done`.

- [ ] **Step 1: Write failing tests:** `settle_win pays p − close_fee and LP drops by p − collateral`; `settle_loss_zero pays 0 and LP gains collateral`; `settle twice fails` (Review Focus 4); `settle with a proof bound to another dest fails` (Review Focus 1); `settle before fill_close fails`; `vault USDC balance always equals lp_capital + insurance + escrowed tiers` (checked after every step in this file via a helper `assert_conserved(env)`).
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `zk-perps: two-step close and proof-checked settlement`.

### Task 11: Forfeit, late claim, sweep

**Files:** Modify `programs/ringside_zk_perps/src/lib.rs`; Test `tests/tests/zk.rs`

**Interfaces:**
- `mark_out_of_range()` (permissionless): status `Open`, mark fresh, and (`mark < lo || mark > hi || now > range_expiry`) and `out_of_range_since == 0` → set to current slot. If back in range and not expired → reset to 0.
- `forfeit()` (permissionless): status `Open`, still out of range/expired, `slot − out_of_range_since ≥ grace_slots` → same bookkeeping as `fill_close` at the current mark, status `Forfeited`, pay `keeper_reward` from insurance.
- `settle` in `Forfeited` mode: Task 10 (penalty applied); only while `now ≤ closed_ts + claim_window_secs`.
- `sweep_unclaimed()` (permissionless): status `Forfeited` and `now > closed_ts + claim_window_secs` → `lp_capital += collateral`, status `Done`.

- [ ] **Step 1: Write failing tests:** `mark exactly at lo is in range (no out-of-range mark)` (Review Focus 5); `forfeit one slot before grace fails, at grace succeeds`; `expiry with mark inside the range still forfeits after grace`; `mark returning into range before grace resets the clock`; `late claim pays p − close_fee − penalty`; `claim after window fails and sweep credits LP once; second sweep fails` (Review Focus 4); `assert_conserved` after each.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `zk-perps: forfeit as a forced close, late claim and sweep`.

### Task 12: Attack suite, IDL and CI

**Files:**
- Create: `tests/tests/zk_attacks.rs`
- Create: `.github/workflows/zk.yml` (job `circuits`: `cd zk && npm ci && npm run build:circuits && npm test`; job uses no network beyond npm)
- Modify: `.github/workflows/programs.yml` only if the new program needs adding to the IDL check list; `target/idl/ringside_zk_perps.json` committed (mainnet build, no trailing newline, same rule as perps)
- Create: `zk/README.md` (what is hidden/public — copy the spec's Leaks table; "DEV keys" warning; how to regenerate fixtures)

- [ ] **Step 1: Write the attack tests (each must FAIL to attack, i.e. the test asserts the instruction errors):** `open proof replayed on a second market`; `refresh proof from account A on account B of the same owner`; `settle proof with p inflated by 1`; `settle proof from before a params change`; `forfeit inside range before expiry`; `request_open with lo/hi not containing the mark`; `set_mark from a non-authority`; `lp_withdraw by non-authority while public_lp = false`; `crank_funding twice in one second adds nothing`.
- [ ] **Step 2: Run** `cd tests && cargo test zk` → all PASS (attacks rejected). Any attack that succeeds is a bug: fix in the owning task's code, rerun.
- [ ] **Step 3:** `anchor build` (mainnet), commit regenerated IDL; confirm no stack-offset warnings.
- [ ] **Step 4: Run** full suites: `cargo test -p ringside_zk_perps`, `cd tests && cargo test`, `cd zk && npm test`, `cd client && npm test` (unchanged code, must stay green).
- [ ] **Step 5: Commit** `zk-perps: attack suite, IDL, CI`; push `zk-design`; open a draft PR `ZK private perps: circuits and program (devnet pilot, DEV keys)`.
