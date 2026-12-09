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

## Owner reveal (reveal-to-owner) — read this first
- **There is no separate reveal instruction needed for normal use.** Every successful callback on an account
  (open_account, deposit, withdraw, open_position, close_position, liquidate incl. partial, refresh_view),
  **whether `ok` is true or false**, rewrites `view_nonce`, `view_ct` and `commitment` together.
  Aborted computations, stale callbacks and `cancel_stale` change none of them (the previous view stays valid).
- To read: `shared = x25519(view_secret, MXE x25519 pubkey)`; `RescueCipher(shared).decrypt(view_ct, le16(view_nonce))`
  gives `[free, pos, collateral, salt]` (decode signed values as below). Funding and price PnL are computed client-side
  from `pos`, `collateral`, public `basis`, `mark`, `index`.
- `refresh_view(computation_offset, new_view_pubkey)` is the explicit reveal-to-owner / key-rotation instruction:
  it re-encrypts the same state to `new_view_pubkey` with a fresh salt (new commitment), no balance change. Use it
  after losing a view key or to move to a fresh key.
- `view_nonce` is `H("ringside/view/v1" ‖ program_id ‖ account ‖ seq_le8)`, so each (view key, nonce) pair is used once.

## Minimum-anonymity threshold
`PrivMarket.min_private_positions: u64` (set in `create_market`) and `PrivMarket.private_ok: bool`, recomputed after
every callback as `n_open >= min_private_positions` and emitted in `OpDone.private_ok`. UI: show a warning banner
while `private_ok == false`. `n_open: u64` and `n_accounts: u64` are public counters on `PrivMarket`.

## Signed i128 encoding (confirmed by Arcis test)
Inside ciphertexts each value is one element of `F_p`, `p = 2^255 - 19`. A negative `i128` `v` is stored as `p + v`;
decode `x > (p-1)/2 ? x - p : x`. Confirmed by the circuit test `negative_values_and_refresh_view`
(`private/encrypted-ixs/src/lib.rs`, run with `cargo test --release -p encrypted-ixs` in `private/`), which opens a
short (`pos < 0`) and decrypts a negative value from the owner view, and by the localnet e2e (`B short opened (pos -1e6)`).
Plaintext instruction args and account fields (`basis`, `index`, escape_claim args) are ordinary Borsh `i128`
(16-byte little-endian two's complement).

## Commitment: exact bytes
`commitment: [u8; 32]` on `PrivAccount` is the raw SHA3-256 digest of 80 bytes:
`free_i128_le16 ‖ pos_i128_le16 ‖ collateral_i128_le16 ‖ salt_u128_le16 ‖ commit_tag_u128_le16`,
where the i128s are two's complement LE (not the field encoding), `salt` is the 4th value of the owner view, and
`commit_tag = first16_le(SHA3-256("ringside/commit/v1" ‖ program_id ‖ account ‖ commit_seq_le8))` using
`PrivAccount.commit_seq` (the `seq` of the op that produced it). The MPC reveals it as two u128 (`lo` = digest bytes
0..16 LE, `hi` = 16..32 LE) and the program stores `lo_le ‖ hi_le`, i.e. the digest bytes in order. Test vector:
SHA3-256 of 80 zero bytes = `c5fa98ac…f5fe` (math test `commitment_binds_fields`). `escape_claim(free, pos, collateral, salt)`
recomputes it on-chain.

## Program id and files
- Program id (localnet + devnet pilot, new id, never an existing Ringside program): `FcX9EeStutiQa63KGzp2VVUFv9L6CVa3CjxMqboebsMF`
- IDL: `private/idl/ringside_private_perps.json`, TS types `private/idl/ringside_private_perps.ts`, circuit client types `private/idl/circuits.ts`.

## Discriminators and byte layouts (generated from `private/idl/ringside_private_perps.json`)

All accounts are Anchor (Borsh, packed, little-endian) with an 8-byte discriminator; offsets below include it.

### `ArciumSignerAccount`  discriminator `d69d7a72752cd64a`

| offset | field | type | bytes |
|---|---|---|---|
| 8 | `bump` | `u8` | 1 |

Total 9 bytes.

### `LiqReward`  discriminator `da623d8a4f94fe5a`

| offset | field | type | bytes |
|---|---|---|---|
| 8 | `market` | `pubkey` | 32 |
| 40 | `liquidator` | `pubkey` | 32 |
| 72 | `owed` | `u64` | 8 |
| 80 | `bump` | `u8` | 1 |

Total 81 bytes.

### `NonceGuard`  discriminator `675ae5745daf1faa`

| offset | field | type | bytes |
|---|---|---|---|
| 8 | `bump` | `u8` | 1 |

Total 9 bytes.

### `PrivAccount`  discriminator `d557833cc73fb5af`

| offset | field | type | bytes |
|---|---|---|---|
| 8 | `nonce` | `u128` | 16 |
| 24 | `ct` | `[[u8; 32]; 3]` | 96 |
| 120 | `ct_version` | `u8` | 1 |
| 121 | `owner` | `pubkey` | 32 |
| 153 | `market` | `pubkey` | 32 |
| 185 | `account_id` | `u64` | 8 |
| 193 | `view_pubkey` | `[u8; 32]` | 32 |
| 225 | `view_nonce` | `u128` | 16 |
| 241 | `view_ct` | `[[u8; 32]; 4]` | 128 |
| 369 | `commitment` | `[u8; 32]` | 32 |
| 401 | `commit_seq` | `u64` | 8 |
| 409 | `basis` | `i128` | 16 |
| 425 | `has_position` | `bool` | 1 |
| 426 | `initialized` | `bool` | 1 |
| 427 | `seq` | `u64` | 8 |
| 435 | `pending_seq` | `u64` | 8 |
| 443 | `pending_deposit` | `u64` | 8 |
| 451 | `pending_amount` | `u64` | 8 |
| 459 | `last_liq_mark_slot` | `u64` | 8 |
| 467 | `owed` | `u64` | 8 |
| 475 | `claim` | `u64` | 8 |
| 483 | `claimed` | `bool` | 1 |
| 484 | `escape_paid` | `bool` | 1 |
| 485 | `bump` | `u8` | 1 |

Total 486 bytes.

### `PrivMarket`  discriminator `ef28fa80d30c6843`

| offset | field | type | bytes |
|---|---|---|---|
| 8 | `book_nonce` | `u128` | 16 |
| 24 | `book_ct` | `[[u8; 32]; 4]` | 128 |
| 152 | `ct_version` | `u8` | 1 |
| 153 | `authority` | `pubkey` | 32 |
| 185 | `id` | `u32` | 4 |
| 189 | `mint` | `pubkey` | 32 |
| 221 | `vault` | `pubkey` | 32 |
| 253 | `max_leverage` | `u64` | 8 |
| 261 | `max_qty` | `u64` | 8 |
| 269 | `max_positions` | `u64` | 8 |
| 277 | `maintenance_bps` | `u64` | 8 |
| 285 | `liq_fee` | `u64` | 8 |
| 293 | `partial_liq` | `bool` | 1 |
| 294 | `deposit_unit` | `u64` | 8 |
| 302 | `min_private_positions` | `u64` | 8 |
| 310 | `oi_insurance_mult_bps` | `u64` | 8 |
| 318 | `private_ok` | `bool` | 1 |
| 319 | `timing` | `MarketTiming` | 40 |
| 359 | `mark` | `u128` | 16 |
| 375 | `index` | `i128` | 16 |
| 391 | `mark_slot` | `u64` | 8 |
| 399 | `vault_free` | `u64` | 8 |
| 407 | `owed_total` | `u64` | 8 |
| 415 | `lp_owed` | `u64` | 8 |
| 423 | `lp_capital` | `i128` | 16 |
| 439 | `fees_paid` | `u64` | 8 |
| 447 | `mode` | `u8` | 1 |
| 448 | `book_ready` | `bool` | 1 |
| 449 | `busy` | `bool` | 1 |
| 450 | `pending_kind` | `u8` | 1 |
| 451 | `pending_comp` | `pubkey` | 32 |
| 483 | `pending_account` | `pubkey` | 32 |
| 515 | `pending_since_slot` | `u64` | 8 |
| 523 | `pending_mark` | `u128` | 16 |
| 539 | `pending_index` | `i128` | 16 |
| 555 | `pending_amount` | `u64` | 8 |
| 563 | `last_callback_slot` | `u64` | 8 |
| 571 | `last_lp_attempt_slot` | `u64` | 8 |
| 579 | `stalled_since` | `u64` | 8 |
| 587 | `escape_start_slot` | `u64` | 8 |
| 595 | `escape_vault` | `u64` | 8 |
| 603 | `total_claims` | `u128` | 16 |
| 619 | `lp_escape_paid` | `bool` | 1 |
| 620 | `n_accounts` | `u64` | 8 |
| 628 | `n_open` | `u64` | 8 |
| 636 | `ops_done` | `u64` | 8 |
| 644 | `liquidations` | `u64` | 8 |
| 652 | `stalls` | `u64` | 8 |
| 660 | `aborts` | `u64` | 8 |
| 668 | `bump` | `u8` | 1 |
| 669 | `vault_bump` | `u8` | 1 |

Total 670 bytes.

`MarketTiming` = `stall_slots: u64`, `escape_after_slots: u64`, `escape_window_slots: u64`, `max_mark_age_slots: u64`, `lp_cooldown_slots: u64`

### Instruction discriminators

| ix | discriminator |
|---|---|
| `cancel_stale` | `a10349cc42c56778` |
| `claim` | `3ec6d6c1d59f6cd2` |
| `claim_lp` | `04c48e0a2bc8a403` |
| `claim_reward` | `955fb5f25e5a9ea2` |
| `close_position` | `7b86510031446262` |
| `close_position_callback` | `b4f61a061075480c` |
| `create_market` | `67e261ebc8bcfbfe` |
| `deposit` | `f223c68952e1f2b6` |
| `deposit_callback` | `cb54d7b10e271ecb` |
| `enter_escape` | `b59bf47d04758b03` |
| `escape_claim` | `4dfb9a5eb4493af1` |
| `escape_withdraw` | `387f1fcd723094e4` |
| `init_account_callback` | `13460f0e7aa4e44b` |
| `init_book` | `607a312b3f3d7698` |
| `init_book_callback` | `bb7018adb1cc1a41` |
| `init_close_position_comp_def` | `68c6f4d2a6e3a0bb` |
| `init_deposit_comp_def` | `73326174de4b7906` |
| `init_init_account_comp_def` | `656d962661db7ef9` |
| `init_init_book_comp_def` | `685a343d1685fdff` |
| `init_liquidate_comp_def` | `adc2b2fc806f4b05` |
| `init_lp_withdraw_check_comp_def` | `a6c8eb0330a2fd4b` |
| `init_open_position_comp_def` | `81d6cae84e879639` |
| `init_refresh_view_comp_def` | `7563c99fffdabc32` |
| `init_withdraw_comp_def` | `7ba581c35cb6e2e8` |
| `liquidate` | `dfb3e27d302e274a` |
| `liquidate_callback` | `9c52bc3d15569450` |
| `lp_deposit` | `1b4dd2450c2b9410` |
| `lp_escape_withdraw` | `68e67e2ff8568d9d` |
| `lp_withdraw` | `cdce82aaad330ba9` |
| `lp_withdraw_check_callback` | `4be5285c0434f3e7` |
| `open_account` | `65985bf3b024bd65` |
| `open_position` | `87802f4d0f98f031` |
| `open_position_callback` | `8953aec4c25a59fa` |
| `refresh_view` | `95a972706331cc8b` |
| `refresh_view_callback` | `ef1216c4f3fdfb32` |
| `set_mark` | `d78d398637a47f37` |
| `set_mode` | `9f2f93f7553554e6` |
| `withdraw` | `b712469c946da122` |
| `withdraw_callback` | `4b7c739badb32810` |

### Event discriminators

| event | discriminator | fields |
|---|---|---|
| `EscapeClaimed` | `b777d7416b223b79` | market: pubkey, account: pubkey, claim: u64 |
| `EscapeStarted` | `81314cc2606e8e2d` | market: pubkey, slot: u64, mark: u128, index: i128 |
| `Liquidated` | `e739374b00aaf644` | market: pubkey, account: pubkey, full: bool, fee_paid: bool, slot: u64 |
| `OpAborted` | `d4f335103ace9aa4` | market: pubkey, account: pubkey, kind: u8, slot: u64 |
| `OpDone` | `330dee3d24876d7e` | market: pubkey, account: pubkey, kind: u8, ok: bool, slot: u64, latency_slots: u64, private_ok: bool |
| `OpQueued` | `e5114afb8eaa6a27` | market: pubkey, account: pubkey, kind: u8, slot: u64 |
| `StaleCallback` | `1509544b0547c7de` | market: pubkey, computation: pubkey |
| `Stalled` | `3a3203c261a6ea54` | market: pubkey, kind: u8, pending_since_slot: u64, slot: u64 |
