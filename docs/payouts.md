# Unlinkable payouts spec (U PR0)

> **Proposal. Nothing implements this.** No program, circuit, relayer or page does any of what is described below, and none of it is scheduled by this document. The only code is the transaction size counter (section 9), which nothing else imports.

Status: draft, for review. Written 14 Dec 2026 against main `6b7ec33`; facts re-checked 24 Dec 2026 against main `ddca687`. Section 14 lists what has to be settled before any of it is built. Phase 1 needs one small program change (the rent payer); phase 2 adds the private balance to `ringside_zk_perps`. Nothing here is on mainnet before its own ceremony, a second outside audit and a legal view (decision 7).

Today every private position is owned by, funded from and paid to the trader's connected wallet, so anyone can list a wallet's
positions and read each settled payout. This spec fixes the formats for the two pieces that cut that link: a **fresh owner key per
position** (phase 1) and a **closed private balance** (the note pool, phase 2) that funds those keys and receives their payouts, and
that money can only enter from your own wallet and only leave back to it.

It fixes the note format, the home tag, the tickets, the instruction layouts and the relayer rules, so the transact circuit (U PR6), the
pool program (U PR7 to PR9) and the note wallet (U PR10) can be written side by side. The transaction size check is code already:
`client/src/zk/txsize.ts`, tested in `client/test/zk-txsize.test.mjs`. The compute bench in the plan's PR 0 waits for the circuit.

Sources: the unlinkable payouts and clean-funds proofs build plans (13 Dec 2026) and the code at main. Where this spec differs from the plan, the difference is called out in section 13.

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

Checked in `programs/ringside_zk_perps/src` and `client/src` at `ddca687`.

- `request_open` creates the account with `init, payer = owner`, so the owner signs and pays rent, and moves the tier from `owner_usdc` (`token::authority = owner`). The account PDA is `["zkacct", market, owner, account_id u64 le]`.
- `settle` pays `p` less the close fee (and a late-claim penalty on a forfeited position) to `dest`, which must be a USDC account whose authority is `account.owner`, and `dest` is bound into the settle proof. **The payout always lands with the owner key**, so the owner key itself has to be the fresh one.
- `fill_open` and the other refunds pay the owner's token account, or the owner's claim account (`["zkclaim", market, owner]`).
- `close_account` is `close = owner`: the rent goes back to the owner. A fresh key with no SOL cannot pay rent, so phase 1 needs a separate rent payer (U PR3).
- `ZkProof` is BLS12-381, compressed: `a (48) ‖ b (96) ‖ c (48)`, 192 bytes.
- The program takes one proof version (1) and one key fingerprint (`vk.rs`), and each position records both. New circuits for the pool would need their own verifying keys, and any change to the three existing keys makes open positions outdated (refund only).
- `request_open` takes `account_id u64, commitment [32], tier_index u8, band_lo, band_hi, lo, hi (u128 each), proof, memo [64]`: 369 bytes of instruction data with the discriminator. The commitment includes a salt derived from the memo key and the memo's nonce (`opening.ts`).
- The client sets a compute limit per instruction from measured figures, up to 400,000, and adds a priority fee only when asked (`program.ts`). The keeper batches against `MAX_TX_BYTES = 1232`.
- Poseidon domain tags are names registered in `zk/spec/domains.json`, one arity per name, for ever. The hash takes at most 4 inputs.
- Trading sessions (devnet only) let a session key open and settle for an owner from a float. The position still belongs to the owner's wallet and pays into its associated token account, so a session does not unlink anything. A pool-funded position would have to say whether sessions apply to it.
- The relayer's program allowlist (`client/src/relayer.ts`) covers Rings and `ringside_perps`, not `ringside_zk_perps`.
- The relayer already has a screening hook (`httpScreen`: POST `{ addresses }` → `{ allowed }`).

## 3. What is public after phase 2

| Thing | Before | After phase 2 |
| --- | --- | --- |
| Position owner | Your wallet | A fresh key per position |
| Funding of a position | Your wallet's USDC | The pool (tier public, fixed tier sizes) |
| Payout amount `p` | Public, tied to your wallet | Public, with no wallet named on chain (amounts and timing can still link: section 14) |
| Where the payout goes | Your wallet | A note in the pool |
| Your deposits and withdrawals | None | Public amounts, your wallet |
| Network fees and rent | Your wallet | The relayer |
| Side, size, entry | Hidden | Hidden |

Timing still links if you deposit and open within a minute. The page says so and suggests keeping a balance (section 10).

## 4. Trading identities (phase 1)

Each position gets its own ed25519 owner key, derived on the device from the private-trading root: the keyring root in `client/src/zk/keyring.ts`. A wallet with no keyring still derives its keys from a wallet signature (`keys.ts`); whether phase 1 supports such wallets is open question 6.

```
tradeKey(i) = ed25519 seed HKDF-SHA256(ikm = root, salt = "ringside/trade-key/v1", info = cluster ‖ programId ‖ u32 le i, L = 32)
```

- `i` starts at 0 and only grows. The device keeps the next unused index; a new device scans forward until **20 consecutive** indexes
  have no `ZkAccount` (the gap limit), so it finds every position from the root alone.
- The page signs open, refresh, request close and settle with `tradeKey(i)` and sends them through the relayer, which pays the fee and,
  after U PR3, the rent.
- The page scans by derived key, not by wallet. The wallet pops up only for deposits and withdrawals.
- **Phase 1 stays behind a flag until phase 2 ships** (decision 3): a fresh key funded straight from your wallet is easy to link.

**Rent payer (U PR3, a program upgrade).** `request_open` takes a `rent_payer: Signer` (the relayer) as the `init` payer and stores it on
the account; `close_account` refunds the rent to the stored `rent_payer`, not the owner. The field is appended to `ZkAccount`, so existing accounts have to migrate or be closed; do it once, together with any other account change pending then.

## 5. Note format

All hashes are Poseidon over the BLS12-381 scalar field, with a domain tag per use. A 32-byte key or wallet goes into the circuit as two 128-bit limbs. The names below are proposed and are **not** in `zk/spec/domains.json`; they would be registered when the circuit lands.

| Name | Definition | Notes |
| --- | --- | --- |
| Spending key `sk` | HKDF-SHA256(root, "ringside/note-sk/v1", cluster ‖ programId), reduced mod r | Never leaves the device |
| Owner key `pk` | `H[ringside/zk/notepk/v1](sk)` | Same for every note of one root |
| Home tag `h` | `H[ringside/zk/notehome/v1](wallet_lo, wallet_hi)` | Set by the program from the depositing wallet; never chosen by the device |
| Label `l` | `H[ringside/zk/notelabel/v1](pool_lo, pool_hi, deposit_index)` | Clean-funds (docs/clean-funds.md, `DOM_LABEL`); per deposit |
| Note owner `o` | `H[ringside/zk/noteowner/v1](pk, h, l)` | Splits the commitment so that no hash takes more than 4 inputs |
| Commitment | `H[ringside/zk/note/v1](amount, o, blinding)` | `amount` in micro-USDC, below 2^64 |
| Nullifier | `H[ringside/zk/notenull/v1](commitment, leaf_index, sk)` | One per spent note |

`domains.json` already reserves `ringside/zk/nullifier/v1` with 2 inputs. The nullifier here has 3, and a name's arity never changes, so it takes a name of its own; whether the reserved name is then dropped is open.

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
| Funding | `["zkfund", pool, nullifier0]` | `amount` (a tier), `tag_commit`, `owner` (the fresh key it is for) | `transact` in ticket mode | `request_open_from_ticket` |
| Payout | `["zkpay", account]` | `amount` (the payout), `tag_commit` | `settle` on a pool-funded account | `transact` in mint mode |

A funding ticket names the one key that may spend it. The ticket-mode proof takes that fresh owner key as a public input, the program
stores it in the ticket, and `request_open_from_ticket` requires the signing owner to be that key.

`tag_commit = H[ringside/zk/tickettag/v1](h, l, r)` with a fresh `r`. The position account stores the funding ticket's `tag_commit` at open, and
the payout ticket copies it at settle. The mint proof opens it to the `h` and `l` of the new note without showing either.
A failed fill would refund the full tier to the pool as a payout ticket, never to the fresh key. Today `fill_open`, `resolve_stuck_open` and `refund_outdated` pay the owner's token or claim account, so each would have to change for a pool-funded position.

## 8. Instructions

| Instruction | Signers | Data after the discriminator |
| --- | --- | --- |
| `deposit` (transact, deposit mode) | depositing wallet | proof, note root, new root, 2 nullifiers, 2 output commitments, amount i64, mode u8, approved root, sealed outputs |
| `transact` (split or merge) | relayer | the same fields, amount 0 |
| `withdraw` (transact, home mode) | relayer | the same fields, amount negative; the recipient is the home wallet's USDC account |
| `transact` ticket mode | relayer | the same fields plus the fresh owner key; the second output is a funding ticket |
| `request_open_from_ticket` | relayer (rent), fresh key (owner) | today's `request_open` fields plus `tag_commit` and the hidden label copy; the owner signer must be the ticket's `owner` |
| `settle` to pool | relayer (rent), fresh key (owner) | unchanged (`p`, proof); `dest` is the pool vault and a payout ticket is created |
| `transact` mint mode | relayer | the same fields as `transact`; spends a payout ticket instead of two notes |

Every field is 32 bytes except `amount` (8) and `mode` (1). A sealed output is one note opening for its owner: 24-byte nonce ‖
XChaCha20-Poly1305 of `amount (8) ‖ blinding (32) ‖ label (32)` ‖ 16-byte tag, 112 bytes, under the memo key, as `memo.ts` seals position
memos today. The pool has its own token account (`["zkpoolvault", pool]`) and its own books, never the market vault.

## 9. Transaction size check

`client/src/zk/txsize.ts` counts the exact bytes of each transaction above, legacy and v0, from the account lists and data sizes in section 8, with a compute limit and a priority fee instruction and one Pyth feed on opens. The test checks the counter against `@solana/web3.js` serialisation for every shape, checks its `request_open` and `settle` against the instructions the client builds today, and checks this table against the counter. Packet limit: **1,232 bytes**. The v0 column loads the shared accounts (pool, note tree, approved set, pool vault, market, market extension, vault, token and system programs, Pyth feed) from one address lookup table; nullifier and ticket PDAs are new per transaction and stay in the static list.

| Transaction | legacy, sealed outputs in it | v0, sealed outputs in it | legacy, posted elsewhere |
| --- | --- | --- | --- |
| `deposit` | 1177 | 1027 | 953 |
| `transact` | 1078 | 990 | 854 |
| `withdraw` | 1177 | 1027 | 953 |
| `fund-ticket` | 1031 | 943 | 919 |
| `open-from-ticket` | 1050 | 869 | 1050 |
| `settle-to-pool` | 759 | 640 | 759 |
| `mint-payout` | 999 | 911 | 887 |
| `request-open-today` | 856 | 706 | 856 |

What this means:

1. **Every pool transaction fits as a legacy transaction**, sealed outputs included, with the compressed proofs the program now takes. The tightest are `deposit` and `withdraw`, with 55 bytes to spare.
2. That margin holds one more 32-byte field, not two. Anything larger means a v0 transaction with a lookup table, or posting sealed outputs elsewhere.
3. Compute is not measured here. A proof check with two decompressions, two nullifier `init`s and a token transfer must fit the transaction's limit; measuring it needs a circuit.

**Rent.** A nullifier PDA holds only its 8-byte discriminator: rent-exempt minimum `(128 + 8) × 6,960 = 946,560` lamports, so a transact costs the relayer about 0.0019 SOL in nullifier rent that never comes back. A funding or payout ticket is closed when spent and its rent returns to the relayer.

## 10. Relayer rules

These are requirements of U PR4, not later work:

- The relayer keeps no IP address or request logs for pool and fresh-key calls, and none of its logs carry a position or note field.
- It adds a random delay (0 to 30 s on devnet) before sending, and sends in mixed batches, never two calls from one connection in a row.
- Allowlist for `ringside_zk_perps`: `request_open` and `request_open_from_ticket` (relayer only in the rent payer slot), `refresh`,
  `request_close`, `settle`, `close_account` (refund slot), `set_refresher`, `clear_refresher`, `deposit` is never relayed (the wallet
  pays), `transact`, `withdraw`. Per-account and per-hour limits as for public perps.
- It screens the depositing wallet only. Fresh trading keys are not screened, since they always pass (clean-funds spec).

## 11. Limits and safety

- **Fixed tier sizes.** Positions use the market's fixed tiers only, so size does not link them.
- **Limits follow the home tag.** Self-set owner limits are keyed to `h` or to the passkey keyring, and the program refuses a fresh-key
  open for a home tag whose limits it would step around.
- **The pool is kept apart.** Its own token account and books; a per-note and a per-day withdrawal cap set by the admin; and a
  `paused` flag, **true by default**, that stops everything but `withdraw` until the outside audit has passed the pool.
- **Vaults** own their positions through the vault account and never use fresh keys or the pool in v1.
- **Invariant** (U PR12): pool vault balance = sum of unspent notes + open tickets, at every step of a fuzzed run.

## 12. Decisions built in, and what stays open

Decided 13 Dec 2026, built in: own private balance, with Helius asked for a later on-ramp (1); money leaves only to the wallet that put it
in (2); phase 1 behind a flag (3); any note amount, two in two out (4); the relayer pays fees and rent, free on devnet, a flat USDC fee
per open from the balance before mainnet (5); the pool inside `ringside_zk_perps` (6); its own ceremony, second audit, legal view and
the clean-funds admission check before mainnet (7). Plus the rules in sections 10 and 11.

Open, not decided here:

1. **Compute.** Whether a pool transaction with its proof fits the compute limit, which needs a circuit.
2. **Where sealed outputs live.** In the transaction they fit (section 9); posting them elsewhere frees bytes but costs a second send and a window where a device has no opening.
3. **Insert contention.** In-circuit inserts need the current root, so concurrent transacts fail and re-prove. A queue with a batch
   inserter that proves many inserts at once, or the relayer ordering submissions against the root, are the two candidates.
4. **Tree depth.** 24 is proposed; 20 halves insert cost if the pool stays small.
5. From the plan: whether Helius offers anonymous Rings and at what price (asked in U PR0's outreach); whether a flat USDC fee per open
   covers about 0.0019 SOL of nullifier rent per transact at expected volume; and whether the watchtower learning which positions share a
   device is acceptable, or uploads should go one position per connection.
6. **Wallets with no keyring** in phase 1 (section 4).

## 13. Corrections to the plan

- The plan's PR 0 asked whether a transact fits 1,232 bytes. With the compressed BLS12-381 proofs the program now takes, every transaction here does (section 9), so no size fallback is needed for them.
- The plan's "tree updates proven in the circuit" brings an insert race the plan does not mention (section 6, open question 3).

## 14. To settle before this is built

Requirements this spec does not yet state or meet. Each needs a written answer before the circuit (U PR6) or the pool program (U PR7) is written.

1. **Spend rules.** Section 5's rules must say that the circuit proves `pk = H(sk)` for each input, and that the nullifier is computed from the same `sk`, commitment and leaf index as the Merkle path, so that a note has exactly one nullifier.
2. **Nullifier encoding.** The program accepts nullifier bytes only below the field order, so that one field value has one nullifier account.
3. **Insert position.** The next leaf index and the frontier are bound to program state, so that inserts only append. The spend root (any of the last 64) and the insert's old root (the current one) are named as separate public inputs; a separate old root adds 32 bytes to each transact (section 9).
4. **Public inputs.** One list per mode of everything the proof binds: pool, mode, amount and sign, recipient, ticket, roots, commitments and a hash of the sealed outputs, so that the sealed outputs delivered are the ones the sender made.
5. **Pause.** While `paused`, open positions and payout tickets still need a way out: today's rule stops settle-to-pool and mint along with everything except `withdraw`.
6. **Mint mode.** It spends a payout ticket instead of two notes, yet lists two nullifiers. Say whether they are dummies, and that the ticket closes in the same transaction.
7. **Owner limits and privacy.** Section 11 has the program refuse an open by home tag, but the home tag is hidden at open. This needs a proof or a different rule.
8. **Amounts.** Besides timing (section 3), amounts can link: an unusual payout followed by a withdrawal of the same amount, or few users in one tier. The page's wording must not promise more than that.
9. **Key scan.** Looking up 20 or more derived keys over one connection shows the RPC provider that they belong together, and the relayer can see the same through connections. Decide how the scan and the relayed calls avoid this.
10. **Deriving `sk`.** Reduce 64 bytes of HKDF output mod r, not 32, as `keyring.ts` does for the master secret.
11. **Recovery.** Withdrawals go to the home wallet but need `sk`, so losing the root loses the balance. Decide on recovery before launch.
