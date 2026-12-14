# Unlinkable payouts spec (U PR0)

Status: draft, for review. Written 14 Dec 2026 against main `6b7ec33`. Phase 1 needs one small program change (the rent payer); phase 2
adds the private balance to `ringside_zk_perps`. Nothing here is on mainnet before its own ceremony, a second outside audit and a
legal view (decision 7).

Today every private position is owned by, funded from and paid to the trader's connected wallet, so anyone can list a wallet's
positions and read each settled payout. This spec fixes the formats for the two pieces that cut that link: a **fresh owner key per
position** (phase 1) and a **closed private balance** (the note pool, phase 2) that funds those keys and receives their payouts, and
that money can only enter from your own wallet and only leave back to it.

It fixes the note format, the home tag, the tickets, the instruction layouts and the relayer rules, so the transact circuit (U PR6), the
pool program (U PR7 to PR9) and the note wallet (U PR10) can be written side by side. The transaction size check is code already:
`client/src/zk/txsize.ts`, tested in `client/test/zk-txsize.test.mjs`. The compute bench in the plan's PR 0 waits for the circuit.

Sources: the unlinkable payouts build plan, the clean-funds proofs build plan and the attack review (Claude Docs, 13 Dec 2026), and the
code at main. Where this spec differs from the plan, the difference is called out in section 13.

## 1. What it protects against

| On chain today | Who sees it |
| --- | --- |
| Position owner = the connected wallet (the page scans accounts by owner) | Anyone |
| Tier (100, 1,000 or 10,000 USDC on majors) paid from the wallet's USDC account | Anyone |
| Payout `p`, from settle's public input and the LP capital change | Anyone |
| Payout lands in the wallet's own USDC account | Anyone |
| Side, size, entry | Hidden (the commitment) |

The design spec already says this: v1 tells traders that settled PnL is readable from chain data, and its phase 2 is "a shielded USDC
pool so closes pay out unlinkably" (`docs/superpowers/specs/2026-12-09-zk-private-perps-design.md`, decision 16).

The default Helius Privacy Ring does not fix it: a withdrawal there shows sender, recipient and amount, and only custom enterprise Rings
hide the sender. So Ringside builds its own pool (decision 1).

## 2. Code facts the design rests on

All checked in `programs/ringside_zk_perps/src/lib.rs`, `state.rs` and `verify.rs` at `6b7ec33`.

- `request_open` creates the account with `init, payer = owner`, so the owner signs and pays rent, and moves the tier from
  `owner_usdc` (`token::authority = owner`). The account PDA is `["zkacct", market, owner, account_id u64 le]`.
- `settle` pays `p - close_fee` to `dest`, which must be a USDC account whose authority is `account.owner`, and `dest` is bound into the
  settle proof. **The payout always lands with the owner key**, so the owner key itself has to be the fresh one.
- `close_account` is `close = owner`: the rent goes back to the owner. A fresh key with no SOL cannot pay rent, so phase 1 needs a
  separate rent payer (U PR3).
- `ZkProof` is `a (64) ‖ b (128) ‖ c (64)`, 256 bytes, BN254, verified with `groth16-solana`. The move to BLS12-381 (decided
  13 Dec 2026) changes this size; see section 9.
- `request_open` takes `account_id u64, commitment [32], tier_index u8, band_lo, band_hi, lo, hi (u128 each), proof, memo [64]`: 433
  bytes of instruction data with the discriminator.
- `client/src/zk/program.ts` sends every zk instruction with `setComputeUnitLimit(400_000)`; the keeper batches against
  `MAX_TX_BYTES = 1232`.
- The relayer's program allowlist (`client/src/relayer.ts`) covers Rings and `ringside_perps`, not `ringside_zk_perps`.
- The relayer already has a screening hook (`httpScreen`: POST `{ addresses }` → `{ allowed }`).

## 3. What is public after phase 2

| Thing | Before | After phase 2 |
| --- | --- | --- |
| Position owner | Your wallet | A fresh key per position |
| Funding of a position | Your wallet's USDC | The pool (tier public, fixed tier sizes) |
| Payout amount `p` | Public, tied to your wallet | Public, tied to no wallet |
| Where the payout goes | Your wallet | A note in the pool |
| Your deposits and withdrawals | None | Public amounts, your wallet |
| Network fees and rent | Your wallet | The relayer |
| Side, size, entry | Hidden | Hidden |

Timing still links if you deposit and open within a minute. The page says so and suggests keeping a balance (section 10).

## 4. Trading identities (phase 1)

Each position gets its own ed25519 owner key, derived on the device from the private-trading root: today the signature seed in
`client/src/zk/keys.ts`, after passkey P PR1 the keyring root in `keyring.ts`, so there is no second migration.

```
tradeKey(i) = ed25519 seed HKDF-SHA256(ikm = root, salt = "ringside/trade-key/v1", info = cluster ‖ programId ‖ u32 le i, L = 32)
```

- `i` starts at 0 and only grows. The device keeps the next unused index; a new device scans forward until **20 consecutive** indexes
  have no `ZkAccount` (the gap limit), so it finds every position from the root alone.
- The page signs open, refresh, request close and settle with `tradeKey(i)` and sends them through the relayer, which pays the fee and,
  after U PR3, the rent.
- The page scans by derived key, not by wallet. The wallet pops up only for deposits and withdrawals.
- **Phase 1 stays behind a flag until phase 2 ships** (decision 3): a fresh key funded straight from your wallet is easy to link.

**Rent payer (U PR3, devnet upgrade 2).** `request_open` takes a `rent_payer: Signer` (the relayer) as the `init` payer and stores it on
the account; `close_account` refunds the rent to the stored `rent_payer`, not the owner. The field is appended to `ZkAccount`; pilot
accounts migrate or reset in the one combined account migration the attack review asks for (risk 12).

## 5. Note format

All hashes are Poseidon over the BLS12-381 scalar field (decided 13 Dec 2026). A 32-byte key or wallet goes into the circuit as two
128-bit limbs, `lo ‖ hi`, little-endian, because it does not fit one field element.

| Name | Definition | Notes |
| --- | --- | --- |
| Spending key `sk` | HKDF-SHA256(root, "ringside/note-sk/v1", cluster ‖ programId), reduced mod r | Never leaves the device |
| Owner key `pk` | `Poseidon(DOM_PK, sk)` | Same for every note of one root |
| Home tag `h` | `Poseidon(DOM_HOME, wallet_lo, wallet_hi)` | Set by the program from the depositing wallet; never chosen by the device |
| Label `l` | `Poseidon(DOM_LABEL, pool_lo, pool_hi, deposit_index)` | Clean-funds (docs/clean-funds.md); per deposit |
| Commitment | `Poseidon(DOM_NOTE, amount, pk, h, l, blinding)` | `amount` in micro-USDC, below 2^64 |
| Nullifier | `Poseidon(DOM_NULL, commitment, leaf_index, sk)` | One per spent note |

`DOM_*` are fixed small constants listed in `zk/spec` with U PR6, so a hash of one kind can never be read as another.

**Rules the transact circuit enforces** (2 notes in, 2 out):

1. `sum(in) + public_in = sum(out) + public_out`, all below 2^64.
2. Every input and output carries the same `h` (no money between people, decision 2) and the same `l` (one label per note, clean-funds
   decision 6).
3. A deposit's outputs take `h` and `l` from public inputs the program sets from the depositing wallet and the deposit counter.
4. A withdrawal's recipient is public, and `h` must equal the hash of that recipient's wallet (the home mode).
5. A zero-amount input may use any leaf (a dummy), but its nullifier is still recorded, so dummies never repeat.
6. Inputs are leaves of a recent note root; outputs are inserted into the tree and the circuit proves the new root (section 6).

## 6. Note tree

- Depth **24** (about 16.7 million notes, 8.4 million transacts). The plan left the depth to this spec; 24 is the proposal, open
  question 4.
- The program keeps the current root and the last **64** roots. A spend may prove against any of them.
- Inserts are proven in the circuit (decided 13 Dec 2026: Solana's Poseidon syscall is BN254 only, so a BLS12-381 tree cannot be
  hashed on chain). The circuit takes the current frontier and proves `old_root → new_root` for the two new leaves; the program
  accepts a transact only if `old_root` is the **current** root.

That last rule means two transacts made against the same root race, and the loser must re-prove. Section 12 lists it as an open
question, because the fix (a queue plus a batch inserter, or relayer-ordered submission) is a design choice the plan did not make.

## 7. Tickets

A ticket moves a hidden tag between the pool and one position without a note.

| Ticket | PDA | Holds | Made by | Spent by |
| --- | --- | --- | --- | --- |
| Funding | `["zkfund", pool, nullifier0]` | `amount` (a tier), `tag_commit` | `transact` in ticket mode | `request_open_from_ticket` |
| Payout | `["zkpay", account]` | `amount` (the payout), `tag_commit` | `settle` on a pool-funded account | `transact` in mint mode |

`tag_commit = Poseidon(DOM_TAG, h, l, r)` with a fresh `r`. The position account stores the funding ticket's `tag_commit` at open, and
the payout ticket copies it at settle. The mint proof opens it to the `h` and `l` of the new note without showing either.
A failed fill refunds the full tier to the pool as a payout ticket, never to the fresh key.

## 8. Instructions

| Instruction | Signers | Data after the discriminator |
| --- | --- | --- |
| `deposit` (transact, deposit mode) | depositing wallet | proof, note root, new root, 2 nullifiers, 2 output commitments, amount i64, mode u8, approved root, sealed outputs |
| `transact` (split or merge) | relayer | the same fields, amount 0 |
| `withdraw` (transact, home mode) | relayer | the same fields, amount negative; the recipient is the home wallet's USDC account |
| `transact` ticket mode | relayer | the same fields; the second output is a funding ticket |
| `request_open_from_ticket` | relayer (rent), fresh key (owner) | today's `request_open` fields plus `tag_commit` and the hidden label copy |
| `settle` to pool | relayer (rent), fresh key (owner) | unchanged (`p`, proof); `dest` is the pool vault and a payout ticket is created |
| `transact` mint mode | relayer | the same fields as `transact`; spends a payout ticket instead of two notes |

Every field is 32 bytes except `amount` (8) and `mode` (1). A sealed output is one note opening for its owner: 24-byte nonce ‖
XChaCha20-Poly1305 of `amount (8) ‖ blinding (32) ‖ label (32)` ‖ 16-byte tag, 112 bytes, under the memo key, as `memo.ts` seals position
memos today. The pool has its own token account (`["zkpoolvault", pool]`) and its own books, never the market vault (attack review risk 10).

## 9. Transaction size check

`client/src/zk/txsize.ts` counts the exact bytes of each transaction above, legacy and v0, from the account lists and data sizes in
section 8, with both compute-budget instructions and one Pyth feed on opens. The test checks the counter against `@solana/web3.js`
serialisation for every shape. Packet limit: **1,232 bytes**. The v0 column loads the shared accounts (pool, note tree, approved set,
pool vault, market, vault, token and system programs, Pyth feed) from one address lookup table; nullifier and ticket PDAs are new per
transaction and stay in the static list.

With both sealed outputs in the transaction:

| Transaction | BN254 (256 B proof) legacy / v0 | BLS12-381 uncompressed (384 B) legacy / v0 | BLS12-381 compressed (192 B) legacy / v0 |
| --- | --- | --- | --- |
| `deposit` | **1,241** / 1,091 | **1,369** / 1,219 | 1,177 / 1,027 |
| `transact` | 1,142 / 1,054 | **1,270** / 1,182 | 1,078 / 990 |
| `withdraw` | **1,241** / 1,091 | **1,369** / 1,219 | 1,177 / 1,027 |
| ticket mode | 1,063 / 975 | 1,191 / 1,103 | 999 / 911 |
| `request_open_from_ticket` | 1,081 / 931 | 1,209 / 1,059 | 1,017 / 867 |
| `settle` to pool | 823 / 704 | 951 / 832 | 759 / 640 |
| mint mode | 1,063 / 975 | 1,191 / 1,103 | 999 / 911 |
| today's `request_open` | 887 / 768 | 1,015 / 896 | 823 / 704 |

Bold is over the limit. With the sealed outputs posted elsewhere, every transaction fits as legacy at every proof size (largest:
`request_open_from_ticket`, 1,209 bytes, uncompressed BLS12-381).

What this means:

1. **Uncompressed BLS12-381 proofs need v0 transactions** for deposit, transact and withdraw, and deposit and withdraw then have only
   **13 bytes** to spare. One more 32-byte field, or a second signer, breaks them.
2. **Compressed BLS12-381 proofs fit every pool transaction as legacy**, sealed outputs included. Solana's BLS12-381 syscalls include
   G1 and G2 decompression, at a compute cost the bench must measure.
3. Even today's BN254 proof size would not fit deposit or withdraw as legacy with both sealed outputs. The plan's "may not fit" is
   confirmed: some fallback is needed whatever the curve.
4. Compute is not measured here. A BLS12-381 Groth16 check, two decompressions if chosen, two nullifier `init`s and a token transfer
   must fit 1.4 million units; the bench runs once U PR6 has a circuit.

Which fallback to use is open question 1.

**Rent.** A nullifier PDA holds only its 8-byte discriminator: rent-exempt minimum `(128 + 8) × 6,960 = 946,560` lamports, so a
transact costs the relayer about 0.0019 SOL in nullifier rent that never comes back. A funding or payout ticket is closed when spent and
its rent returns to the relayer.

## 10. Relayer rules

From the attack review (risk 5), these are requirements of U PR4, not later work:

- The relayer keeps no IP address or request logs for pool and fresh-key calls, and none of its logs carry a position or note field.
- It adds a random delay (0 to 30 s on devnet) before sending, and sends in mixed batches, never two calls from one connection in a row.
- Allowlist for `ringside_zk_perps`: `request_open` and `request_open_from_ticket` (relayer only in the rent payer slot), `refresh`,
  `request_close`, `settle`, `close_account` (refund slot), `set_refresher`, `clear_refresher`, `deposit` is never relayed (the wallet
  pays), `transact`, `withdraw`. Per-account and per-hour limits as for public perps.
- It screens the depositing wallet only. Fresh trading keys are not screened, since they always pass (clean-funds spec).

## 11. Limits and safety

- **Fixed tier sizes.** Positions use the market's fixed tiers only, so size does not link them.
- **Limits follow the home tag.** Self-set owner limits are keyed to `h` or to the passkey keyring, and the program refuses a fresh-key
  open for a home tag whose limits it would step around (attack review risk 7).
- **The pool is kept apart.** Its own token account and books; a per-note and a per-day withdrawal cap set by the admin; and a
  `paused` flag, **true by default**, that stops everything but `withdraw` until the outside audit has passed the pool.
- **Vaults** own their positions through the vault account and never use fresh keys or the pool in v1.
- **Invariant** (U PR12): pool vault balance = sum of unspent notes + open tickets, at every step of a fuzzed run.

## 12. Decisions built in, and what stays open

Decided 13 Dec 2026, built in: own private balance, with Helius asked for a later on-ramp (1); money leaves only to the wallet that put it
in (2); phase 1 behind a flag (3); any note amount, two in two out (4); the relayer pays fees and rent, free on devnet, a flat USDC fee
per open from the balance before mainnet (5); the pool inside `ringside_zk_perps` (6); its own ceremony, second audit, legal view and
the clean-funds admission check before mainnet (7). Plus the attack review fixes in sections 10 and 11.

Open, not decided here:

1. **Which size fallback.** Compressed BLS12-381 proofs (smallest, costs decompression compute), v0 transactions with a lookup table
   (needs the opening batch's versioned sender and leaves 13 bytes), or sealed outputs posted in a second transaction or event (costs a
   second send and a window where a device has no opening). The bench should weigh compute before this is picked.
2. **Where sealed outputs live**, which follows from 1.
3. **Insert contention.** In-circuit inserts need the current root, so concurrent transacts fail and re-prove. A queue with a batch
   inserter that proves many inserts at once, or the relayer ordering submissions against the root, are the two candidates.
4. **Tree depth.** 24 is proposed; 20 halves insert cost if the pool stays small.
5. From the plan: whether Helius offers anonymous Rings and at what price (asked in U PR0's outreach); whether a flat USDC fee per open
   covers about 0.0019 SOL of nullifier rent per transact at expected volume; and whether the watchtower learning which positions share a
   device is acceptable, or uploads should go one position per connection.

## 13. Corrections to the plan

- The plan's PR 0 asked whether a transact fits 1,232 bytes. The answer depends on the proof encoding: uncompressed BLS12-381 does not
  fit as legacy for deposit, transact or withdraw, and even BN254 does not fit deposit or withdraw with sealed outputs (section 9).
- The plan names opening batch PR 8 as "the v1 transaction sender". The fallback here is a v0 transaction with an address lookup table;
  the opening batch PR's sender must support lookup tables for it to help.
- The plan's "tree updates proven in the circuit" brings an insert race the plan does not mention (section 6, open question 3).
