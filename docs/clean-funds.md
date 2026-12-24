# Clean-funds proofs spec (C PR0)

Status: draft, for review. Written 14 Dec 2026 against main `6b7ec33`. Written with the unlinkable payouts spec (`docs/payouts.md`,
draft PR #66), because the note format is shared. Nothing here goes to mainnet before the pool's own gates, a screening vendor
contract and someone on call for the operator (decision 8).

Every deposit into the private balance gets a public label. Ringside publishes an approved list of labels and posts its Merkle root on
chain, and every private spend proves its note carries an approved label without saying which. A deposit that is never approved, or is
removed later, can always go back to the wallet that made it: **the list can deny privacy, never take funds.**

This spec fixes the label, the approved-set tree, the `ApprovedSet` account and its instructions, the root rule, the circuit rules, the
operator service, the list file and its reason codes, and the questions for the legal view.

Sources: the clean-funds proofs build plan and the unlinkable payouts build plan (Claude Docs, 13 Dec 2026), and the code at main.

## 1. What it protects against

The closed loop (money only goes back to the wallet that put it in) already stops the pool moving money between people. Screening the
depositing wallet at the door catches money that is flagged when it arrives. It does not catch money flagged an hour or a day later:
inside the pool a note is unlinkable, so without labels nobody can stop its later private spends. Labels give that reach, give the
waiting window something to enforce, and let anyone check that every private open was funded by an approved deposit.

It does **not** protect against a forged proof: that would skip this check and the pool's own. That is why the move to BLS12-381
before the ceremony (decided 13 Dec 2026) comes first.

## 2. Code facts the design rests on

At `6b7ec33`:

- `client/src/relayer.ts` has a screening hook, `httpScreen`: POST `{ addresses }`, answer `{ allowed }`. The operator calls the
  vendor through the same interface (section 7).
- The relayer allowlist does not cover `ringside_zk_perps` yet; the payouts spec adds it.
- The zk program's admin instructions check `market.authority`, a single key today. `docs/ADMIN-MULTISIG-RUNBOOK.md` moves the
  other two programs to a 2-of-3 Squads multisig; the admin of the approved set follows before mainnet.
- The circuits are built against a powers-of-tau file of 2^14 (`zk/README.md`). The transact circuit needs 2^16 with or without this
  spec.

## 3. Labels

As in `docs/payouts.md` section 5:

```
label = Poseidon(DOM_LABEL, pool_lo, pool_hi, deposit_index)
```

`DOM_LABEL` is a domain of its own in `zk/spec/domains.json`, registered when the circuit lands.

`deposit_index` is a u64 counter on the pool, starting at 0 and only growing. The program sets it, passes the label to the deposit
proof as a public input, and emits:

```
Deposited { pool, wallet, amount, deposit_index, label }
```

Rules the transact circuit enforces (with the payouts rules):

1. Every input and output note of one transact carries the same label. Change keeps the label. Notes of different labels never merge
   in v1 (decision 6).
2. A deposit's outputs take the program's label.
3. A label is never 0 (the empty leaf value below).

## 4. Approved-set tree

- Binary Poseidon tree over the BLS12-381 scalar field, depth **20** (about a million approvals).
- Leaf `i` is for the `i`-th approval, in approval order. It holds `Poseidon_leaf(label)`; an empty leaf is 0.
- An inner node is `Poseidon_node(left, right)`. Leaves and nodes have domains of their own in `zk/spec/domains.json`
  (`ringside/zk/approvedleaf/v1`, `ringside/zk/approvednode/v1`; reserved until a circuit uses them).
- **A removal sets that label's leaf to 0.** Leaf indexes never move, so a device updates its path from the list without rebuilding
  the tree. Re-approving a removed label appends a new leaf.
- The root is computed by the operator off chain and posted with the hash of the list file it came from. The program cannot check the
  root against the list (no BLS12-381 Poseidon on chain), so anyone can rebuild it from the published list, and a mismatch is public.

## 5. On chain

### ApprovedSet account

PDA `["zkapproved", pool, set_id u8]`. `set_id` is 0 in v1; the seed leaves room for more lists later (decision 2).

| Field | Type | Meaning |
| --- | --- | --- |
| `version` | u8 | Layout version, 1 |
| `set_id` | u8 | 0 in v1 |
| `postman` | Pubkey | The only key that may post a root |
| `root` | [u8; 32] | Current root. Never expires |
| `history` | [(root [u8; 32], replaced_at i64); 32] | The last 32 replaced roots, a ring |
| `history_head` | u8 | Next ring slot |
| `list_hash` | [u8; 32] | SHA-256 of the list file for `root` |
| `approved_count` | u32 | Live approvals in the list, as posted (shown in the privacy meter; checkable against the list) |
| `root_lifetime_secs` | i64 | How long a replaced root stays valid; 3,600 |
| `posted_at` | i64 | When `root` was posted |
| `bump` | u8 | |

Size: 8 (discriminator) + 1 + 1 + 32 + 32 + 32 × 40 + 1 + 32 + 4 + 8 + 8 + 1 = **1,438 bytes**.

### Instructions

| Instruction | Signer | Effect |
| --- | --- | --- |
| `init_approved_set(set_id, postman)` | admin | Creates the account with root = the empty tree's root |
| `set_postman(postman)` | admin | Replaces the postman key |
| `post_root(root, list_hash, approved_count, previous_list_hash)` | postman | Refuses unless `previous_list_hash` equals the account's `list_hash`; pushes the old root into `history` with `replaced_at = now`, sets the new one, emits `RootPosted` |
| `set_root_lifetime(secs)` | admin | Only within **5 minutes to 24 hours**, so it can be neither zero nor forever |

**`post_root` must name what it replaces.** A transaction that was sent and seemed to fail can still land later, after a newer list
was posted, and would then bring back a label removed in between. The program therefore has to compare `previous_list_hash` with the
stored `list_hash` (all zeros before the first post) and refuse a mismatch; a sequence number stored in the account and required to
grow would serve as well, at the cost of a new field. This has to be in the program's design before it is written: the operator
cannot enforce it from outside. It already passes the previous hash to its `postRoot`.

Neither the admin nor the postman can move funds, pause the way home or see which label a spend used.

### Root rule

A transact in **transact** (split, merge) or **ticket** mode names an approved root as a public input. The program accepts it if

```
root == approved.root
  or  some history entry has root and now − replaced_at < root_lifetime_secs
```

**Deposit**, **withdraw-home** and **mint** modes skip the check:

- deposit: the label is new and cannot be approved yet;
- withdraw-home: the way home never needs approval, and no instruction or setting can turn that off;
- mint: turning a payout ticket into a note spends nothing outward; the new note's label is checked when it is next spent.

The extra 32-byte root is already counted in the payouts size check (`client/src/zk/txsize.ts`, `approvedRoot`), which answers the
plan's open question 3: transact fits with the root whichever size fallback payouts picks.

## 6. Circuit changes (transact circuit, payouts U PR6)

| Change | Cost (inferred) |
| --- | --- |
| Label in the note commitment (payouts section 5) | A few hundred constraints |
| Same-label rule across inputs and outputs; deposit outputs take the public label | Under a hundred |
| One Merkle inclusion of the shared label against the public approved root, depth 20 (one check covers both inputs, since they share a label) | 21 Poseidon hashes (the leaf and 20 nodes) |
| The mode decides whether the inclusion is enforced (`mode ∈ {transact, ticket}`) | A few |
| Funding and payout tickets carry the label inside `tag_commit`, so a payout note inherits the funding note's label | A few hundred |

This must land in the transact circuit **before its ceremony**, or the circuit needs a second one. C PR1 and PR2 sit inside payouts
U PR6, PR8 and PR9.

## 7. Operator service

One Ringside-run operator for v1, backed by a screening vendor on mainnet (decision 2).

**States of a deposit:**

```
seen → waiting (window) → screening → approved → (removed)
                                  └→ refused
```

| Setting | Mainnet | Devnet |
| --- | --- | --- |
| Check interval | about 15 minutes | 1 minute |
| Waiting window | 1 hour (decision 3) | 5 minutes |
| Vendor | Under contract (open question 1) | None; every deposit is approved after the window |
| Minimum batch | Open question 3 | 1 |

**Batches.** A deposit joins the next batch once its window has passed and the vendor answered clean. A batch below the minimum waits
for the next interval, so one label is never approved alone.

**Blocking and screening again.** The operator can block a deposit at any time before its approval is published (`remove` with a
reason code): a waiting or ready deposit is refused and never gets a leaf. A deposit screened in an earlier step is screened again
before it is approved, and an approval whose publication failed is screened again before the next try. If the vendor cannot answer,
the deposit waits; for an approval not yet published the whole publication waits, and blocking that deposit lets it go on.

**Vendor interface.** The relayer's `httpScreen` shape, with one optional field:

```
POST { addresses: [wallet] }  →  { allowed: boolean, reason?: ReasonCode }
```

The vendor's address is https (plain http only on the same machine, for tests).

The vendor sees only the depositing wallet, which is public anyway. The contract should bar it from keeping more than the answer.

**Removals** come from a vendor update, a report of stolen funds checked by the operator, a court order, or the operator's own error.
Each is a new list and root. Once the old roots expire (1 hour), that label's notes can only go home. Positions already open run on, and
their payouts land as notes that can only go home (decision 4).

**If the operator stops**, the newest root stays valid (decision 5): approved notes keep working, and only new deposits wait.

**Keys and records.** The postman key lives in a cloud key store, never on disk. Every decision is logged with the vendor's answer,
off chain, kept as the legal view says.

## 8. The list file

Published for every root, pinned to IPFS and Arweave. Its SHA-256 is `list_hash`.

```json
{
  "version": 1,
  "cluster": "devnet",
  "pool": "<pool address>",
  "setId": 0,
  "root": "<hex>",
  "generatedAt": "2026-12-14T00:00:00Z",
  "entries": [
    { "leaf": 0, "depositIndex": "0", "label": "<hex>", "approvedAt": "…", "removedAt": null, "reason": null }
  ]
}
```

Canonical form for the hash: UTF-8, keys in the order shown, no spaces, entries sorted by `leaf`. A removed entry keeps its line with
`removedAt` and a `reason`; its leaf is 0 in the tree. There is one encoding per list and a reader refuses any other: unknown or
repeated keys, gaps in the leaves, a label on two lines that are not a removal marked `REAPPROVED` and its new leaf, one deposit
with two labels, a label of 0 or outside the field, a field of another type, a time that does not exist.

**Reason codes** (decision 7: short codes only, never a story):

| Code | Meaning |
| --- | --- |
| `SANCTIONS` | The vendor matched the wallet to a sanctions list |
| `STOLEN_FUNDS` | Funds reported stolen and checked by the operator |
| `HIGH_RISK` | The vendor rated the source of funds high risk |
| `LEGAL_ORDER` | A court or regulator ordered it |
| `OPERATOR_ERROR` | Approved by mistake |
| `REAPPROVED` | On the line of a removal that was reversed (the label has a new leaf) |

The page warns before a first deposit that a removal is public.

## 9. Client

- The note wallet (payouts U PR10) stores each note's label and leaf.
- It downloads the whole list, checks its hash against the account, and builds paths on the device. It never asks the operator for one
  label's path, so the operator never learns which label a device holds.
- It proves against the newest root it has, and if that root expires while proving, rebuilds once.
- The Private balance card shows per deposit: waiting for approval, approved, or can only go home. The privacy meter shows
  `approved_count` beside the notes of your tier.
- The relayer stops screening fresh trading keys and keeps screening depositing wallets.

## 10. What it leaks

A private spend shows only that its money came from some approved deposit. What is public: each deposit's wallet, amount and label (as
in the payouts spec); when each label was approved (batches blur it, and the page suggests waiting for a later batch before a first
open); which root a spend used; that a deposit was removed, with its reason code; and how many labels are approved, which is your
crowd. The operator can make the crowd smaller, by approving few labels or removing many, and both show on the public list.

## 11. Questions for the legal view

1. Where Ringside is based, and whether running the list makes it a screening party with its own duties there.
2. What records of screening decisions it must keep, for how long, and where.
3. Whether a removal with a public reason code is acceptable, or the list should show codes for some reasons only.
4. What a court or regulator can order the operator to do, given it cannot move funds or block the way home.
5. What the vendor contract must say about data kept.

## 12. Decisions built in, and what stays open

Decided 13 Dec 2026, built in: an approved list, not a blocked list (1); Ringside runs it with a vendor in v1, with room for more lists
(2); a 1-hour window on mainnet, 5 minutes on devnet (3); a removed deposit can only go home, open positions run on (4); a replaced root
stays valid 1 hour and the newest never expires (5); one label per note in v1 (6); the full list is public with reason codes (7);
mainnet only with this in place (8). BLS12-381 throughout.

Open, not decided here:

1. Which screening vendor, at what price per check, and whether its contract allows keeping only the answer.
2. Where Ringside is based and what records a list operator must keep (section 11).
3. The minimum batch size on mainnet. The plan asks for one but gives no number.
4. Whether `approved_count` should be checked on chain. Today it is the postman's word, checkable only against the list.
5. Whether the list file's address (an IPFS or Arweave id) goes on chain beside its hash, so a device can find the list without
   Ringside's server.
6. The appeal path for a wrong removal and how fast a reversal must be posted (runbook, C PR6).

## 13. Corrections to the plan

- The plan says a removal is "a new root without the label". This spec zeroes the leaf instead of rebuilding, so indexes never move
  and devices update paths cheaply. The effect on proofs is the same.
- The plan lists the mint step without saying whether it is checked. It is not: a payout note's label is checked when the note is next
  spent, and mint spends nothing outward.
- The plan's open question on whether the extra root fits a transaction is answered by the payouts size check: it is included there.
- The plan does not say who checks a posted root. The program cannot: only the list file's hash is on chain, and the root is the
  operator's word until someone rebuilds it from the list. C PR6 should add a public checker that does this for every root.

## 14. Operator code (C PR5)

`client/src/operator/`: `tree.ts` (the depth-20 approved-set tree, hash injected so it matches the transact circuit's Poseidon once
payouts U PR6 fixes it), `listfile.ts` (canonical list bytes, `list_hash`, strict parsing, rebuilding and checking a posted root) and
`statement.ts` (the signed statement), `store.ts` (the state file) and `service.ts` (`ListOperator`: deposits, waiting window, vendor screen, batches, removals, re-approvals, list, root posting, audit log,
snapshot and restore; `httpVendorScreen` for the vendor). A vendor error leaves a deposit waiting; it is never approved or refused on a
fault. The list is published before its root is posted, and a failed post is retried on the next interval. Feeding `Deposited` events
from the indexer and the real `post_root` call come with the pool (payouts plan) and C PRs 1 to 4, after the outside audit.

## 15. Publishing the list and the postman key (C PR6)

Code: `client/src/operator/publish.ts`, `client/src/operator/keystore.ts`. Tests: `client/test/operator-publish.test.mjs`.

**Switching it on.** The operator is off unless `CLEAN_FUNDS_OPERATOR=1`, and it is devnet only: the declared cluster and the RPC's
genesis hash must both say devnet, checked at start and before every publication. No service entry point starts it yet.

**Signed statement.** With each list the operator publishes a statement signed with the postman key: format version, cluster, pool,
set, a sequence number that only grows, `list_hash`, root and `expiresAt` (a day by default, renewed at half that without posting a
new root). The signed bytes start with `0xff ringside/clean-funds/list/v1`, which no transaction message starts with. A reader takes
the signer from the chain's `postman`, refuses another network, pool or set, a sequence lower than one it has acted on, and a list
hash other than the one the chain holds, which the reader has to pass (`verifyStatement`). A sequence is never behind the clock.

**An expired statement.** The expiry is the statement's: the root on chain does not expire (decision 5). When a statement has expired
and everything else holds, its list hash matching the chain's, a device accepts the list, warns that it may be out of date, and never
blocks the way home. `verifyStatement` reports `expired` last, with the statement, so that case can be told apart.

**State and going back.** `fileStore` writes the operator's state whole, readable by its owner only, and never over a state with a
higher revision (raised on every save) or sequence. The state is saved before anything is published, and nothing is published when
the chain's `list_hash` is one the state does not know, so an old copy of the state cannot undo a removal that has been posted. A
removal not yet posted exists only in the state: an old file copied back by hand loses it. A state names its network, pool and set
and is not restored into another. Run one operator per set; nothing enforces that yet.

**Publishing.** Before a new approved-set root is posted, the canonical list file is put on every configured publisher and each copy is read back and checked against `list_hash` (`publishList`). If a publisher named as required fails, nothing is posted and the operator retries on its next step, so the chain never points at a root whose list nobody can fetch.

- `kuboPublisher(apiUrl)` adds the file to a local IPFS (Kubo) node with pinning and CID v1, and reads it back with `cat`.
- Arweave is only an interface for now. An Arweave upload needs a funded wallet, which costs money and is the owner's decision, so no Arweave publisher ships in this PR.

**Postman key.** The postman key is held behind the `PostmanKey` interface, so a hardware or cloud key can replace it later without touching the service. It signs list statements only. Signing `post_root` comes with that instruction, as one transaction the operator builds itself (one instruction, fixed program, pool and set, the postman paying); no caller's object is ever handed the key. `fileKey(path, cluster)` is the only implementation here, and it refuses to load when:

- the cluster is not devnet (mainnet needs a non-file key, chosen at the key ceremony after the outside audit);
- the file sits inside a git repository (symlinks are followed);
- the file can be read by group or others (use `chmod 600`).

**Runbook (devnet).**

1. `solana-keygen new -o ~/.ringside/postman.json && chmod 600 ~/.ringside/postman.json`
2. Run a Kubo node and set the operator's IPFS API address. Keep the API off the public network.
3. Start the operator with `CLEAN_FUNDS_OPERATOR=1` and the devnet cluster. Each step publishes the list, checks every copy, then posts the root.
4. If a step logs a publish failure, the root is not posted; fix the node and the next step retries.

Real `post_root` wiring waits for the ApprovedSet program change (C PRs 1 to 4), which is held until after the outside audit.
