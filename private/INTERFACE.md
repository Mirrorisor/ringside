# Ringside private market: program interface (v1)

Stable surface for the UI, fuzz and red-team workstreams. Changes are announced
in commit messages starting `INTERFACE:`. The source of truth is
`programs/ringside_private_perps/src/lib.rs`; the IDL is committed at
`private/idl/ringside_private_perps.json` once the program builds.

- **Program:** `ringside_private_perps`, ID **`FcX9EeStutiQa63KGzp2VVUFv9L6CVa3CjxMqboebsMF`**
  (new program; never touches `ringside_perps` or its devnet markets; keypair not in git).
- **Toolchain:** Arcium 0.16.0, Anchor 1.0.2, Solana 3.1.10 (separate `private/` workspace;
  the repo's Anchor 0.31 workspace is unchanged).
- **Maths spec:** `private/math` (`ringside_private_math`). Circuits: `private/encrypted-ixs`.

## Units and bounds
| Thing | Unit |
|---|---|
| token amounts | micro-USDC `u64` (6-decimals mint) |
| `S` | 1e9 scaled units = 1 micro-USDC; private balances are scaled `i128` |
| `mark` | scaled units per lot `u128`, `1..=2^56` |
| `index` (funding) | scaled units per lot, cumulative `i128`, `|index| <= 2^61`; rising = longs pay |
| `pos` | signed lots `i128`: `> 0` long, `< 0` short, `|pos| <= 2^44` |
| `basis` | `mark - index` at open, `i128` (public) |
| equity | `collateral + pos * ((mark - index) - basis)` (scaled) |
| liquidatable | `pos != 0 && equity * 10_000 < |pos| * mark * maintenance_bps` |
| deposits / withdrawals | positive multiples of `market.deposit_unit` (fixed-size buckets) |

## Encrypted layouts (Arcium 0.16 Rescue-CTR, 32-byte field-element ciphertexts, ct_version = 1)
Negative values: each ciphertext decrypts to a field element of `F_p`, `p = 2^255 - 19`;
an `i128` value `v < 0` is the element `p + v` (decode: if `x > p/2` then `v = x - p`).
Covered by the circuit test `negative_values_and_refresh_view`.

| Name | Fields, in ciphertext order | Encrypted to |
|---|---|---|
| `PrivAccount.ct` (3) | `free: i128, pos: i128, collateral: i128` | MXE (cluster only) |
| `PrivAccount.view_ct` (4) | `free: i128, pos: i128, collateral: i128, salt: u128` | owner's `view_pubkey` (x25519), nonce `view_nonce` |
| `PrivMarket.book_ct` (4) | `liabilities, long_qty, short_qty, sum_pos_basis` (all `i128`) | MXE |
| order (4), ix data | `side: u8 (0 long, 1 short), qty: u64, collateral: u64 (micro-USDC), binding: u128` | MXE via `x25519(fresh client secret, MXE pubkey)` |

The owner reads their live state by decrypting `view_ct` with the view secret
(Rescue cipher, shared secret `x25519(view_secret, MXE pubkey)`, nonce `view_nonce`).
It is rewritten by every op on the account (deposit, withdraw, open, close,
liquidate incl. partial). Funding does not change stored fields: live equity
is computed client-side from `pos`, `collateral`, public `basis` and the
public `mark`/`index`. `refresh_view(new_view_pubkey)` re-encrypts to a new key.

Commitment: `PrivAccount.commitment = SHA3-256(free ‖ pos ‖ collateral ‖ salt ‖ commit_tag)`,
each field 16-byte little-endian two's complement (80 bytes). Used by `escape_claim`.

## Addressing
| Account | Seeds |
|---|---|
| `PrivMarket` | `["pmarket", id: u32 le]` |
| vault (SPL token, authority = market) | `["pvault", market]` |
| `PrivAccount` | `["pacct", market, owner, account_id: u64 le]`; **use a random `account_id`** and ideally a fresh (Rings-funded) owner wallet per position, plus a fresh view key per account |
| `NonceGuard` | `["pnonce", client_pubkey, client_nonce: u128 le]` (each order key/nonce pair usable once) |
| `LiqReward` | `["preward", market, liquidator]` |

Byte layout read by MPC nodes: `PrivAccount` and `PrivMarket` both start
`[8 discriminator][16 nonce][ciphertexts]` (`CT_OFFSET = 24`; 96 / 128 bytes).

## Tags (SHA3-256, first 16 bytes as little-endian u128)
- `binding_tag = H("ringside/open/v1" ‖ program_id ‖ market ‖ account ‖ owner ‖ seq_le8)`
- `commit_tag = H("ringside/commit/v1" ‖ program_id ‖ account ‖ seq_le8)`
- `view_nonce = H("ringside/view/v1" ‖ program_id ‖ account ‖ seq_le8)`

`seq` = `PrivAccount.seq` **before** the op (it increments when an op is queued).
An order whose `binding` differs is rejected (`ok = false`) without changing anything.

## Instructions
All MPC ops take `computation_offset: u64` first and the usual Arcium accounts
(see the IDL). **One MPC op in flight per market** (`market.busy`).
Circuits use the mark, index and `vault_free` captured when the op is queued; callbacks never re-check at a later mark.

| ix | signer | args | reveals | notes |
|---|---|---|---|---|
| `init_<circuit>_comp_def` ×9 | anyone | – | – | `init_book, init_account, deposit, withdraw, open_position, close_position, liquidate, refresh_view, lp_withdraw_check` |
| `create_market` | authority | `id, max_leverage, max_qty, max_positions, maintenance_bps, liq_fee, partial_liq, deposit_unit, min_private_positions, oi_insurance_mult_bps, timing{stall_slots, escape_after_slots, escape_window_slots, max_mark_age_slots, lp_cooldown_slots}` | – | `maintenance_bps * max_leverage < 10000` |
| `init_book` | authority | – | – | |
| `set_mark` | authority (oracle stand-in) | `mark, index` | – | bounds-checked |
| `set_mode` | authority | `0 \| 1` | – | clear reduce-only |
| `lp_deposit` | authority | `amount` | – | |
| `lp_withdraw` | authority | `amount` | ok | one attempt per `lp_cooldown_slots`; then `claim_lp` |
| `open_account` | trader | `account_id, view_pubkey, amount` | – | first deposit |
| `deposit` | owner | `amount` | – | |
| `withdraw` | owner | `amount` | ok | then `claim` |
| `open_position` | owner | `client_pubkey, client_nonce, order_ct: [[u8;32];4]` | ok | needs fresh mark, `n_open < max_positions`, `(n_open+1)*max_qty*mark <= lp_capital*S*oi_insurance_mult_bps/10000` (else `InsuranceCap`) |
| `close_position` | owner | – | ok | |
| `liquidate` | anyone | – | liquidated, full, fee_paid | one check per account per mark update; fee → `claim_reward` |
| `refresh_view` | owner | `new_view_pubkey` | – | reveal-to-owner |
| `claim` / `claim_reward` / `claim_lp` | owner / liquidator / authority | – | – | token transfer of what is owed |
| `cancel_stale` | anyone | (pending account, optional) | – | pending op older than `stall_slots`: dropped, deposit refunded to `owed`, market reduce-only |
| `enter_escape` | anyone | – | – | after a stall plus `escape_after_slots` without callbacks |
| `escape_claim` | owner | `free, pos, collateral, salt` | the opening | checks commitment; claim = `free + max(0, equity)` at the frozen mark |
| `escape_withdraw` | owner | – | – | after the window: pro-rata if claims exceed the vault |
| `lp_escape_withdraw` | authority | – | – | after the window: vault minus payable claims |

`ok` and the liquidation flags depend only on the caller's own account, the order and public inputs
(no open-interest check inside MPC: the OI caps are public: `n_open < max_positions` and the
worst-case notional `(n_open+1)*max_qty*mark` sized to the LP insurance capital, see `rules::oi_within_insurance`).

**Devnet pilot only.** The spike found that one MPC node down stalls every op; this program is not for mainnet.

## Market flags for the UI
- `mode`: 0 normal, 1 reduce-only (after a stall), 2 escape.
- `private_ok`: false while `n_open < min_private_positions`: show a warning that
  aggregates and timing reveal a lot about individual positions in this market.
- `busy`, `pending_kind`, `pending_since_slot`: an op is in flight.

## Events
`OpQueued{market, account, kind, slot}`, `OpDone{market, account, kind, ok, slot, latency_slots, private_ok}`,
`OpAborted{..}`, `StaleCallback{..}`, `Liquidated{market, account, full, fee_paid, slot}` (no side, size or price),
`Stalled{..}`, `EscapeStarted{..}`, `EscapeClaimed{market, account, claim}`.
`kind`: 0 init_book, 1 open_account, 2 deposit, 3 withdraw, 4 open, 5 close, 6 liquidate, 7 lp_withdraw, 8 refresh_view.
