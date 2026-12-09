# Ringside private market: trust model, leaks and post-quantum status

Honest summary: positions are hidden from everyone except the Arcium MPC cluster acting
jointly (and, today, its trusted dealer). This is **not** keyless, and the client encryption
is **not** post-quantum.

## Who can decrypt what
| Party | Can read | Can break |
|---|---|---|
| Chain observer | owners, op types and timing, deposit/withdraw bucket counts, `ok`/liquidation flags, public `basis` (= mark-index at open), `n_open`, `private_ok` | nothing |
| Other traders, keepers | same; may call `liquidate` once per account per mark update | nothing (binding tags + nonce guards stop replay oracles) |
| Market authority | same; sets mark/funding (oracle stand-in) | can move the mark (as in `ringside_perps` before PR #8's crank); cannot read positions |
| One Arx node | nothing (holds shares) | liveness: MPC needs **all n nodes** online; one offline node stalls the market → `cancel_stale` → escape |
| All cluster nodes colluding | everything (accounts, book, orders) | can sign arbitrary outputs (see below) |
| Trusted dealer (Cerberus preprocessing, used by devnet offset 456 and mainnet 2026 as of Dec 2026) | its master seed compromises keyshares, so **the dealer plus node data** reveals state | correlated-randomness manipulation |
| MXE recovery peers | about ⌊(n−1)/3⌋+1 of them can rebuild the MXE key | everything, if they collude |
| Cluster / MXE authority | membership is invite-only; can migrate the MXE | indirect |
| Owner | their own account via `view_ct` (fresh view key per account) | – |

The mainnet Arcium cluster has 3 nodes and is permissioned. Arcium 0.15 added distributed
(dealerless) preprocessing as opt-in; a Ringside mainnet market should require it plus a
Ringside-run node. Until then: "no single operator key, under Arcium's cluster + dealer trust".

## What the chain verifies vs trusts (crypto review M-2)
- Verified: cluster BLS signature on every output (`verify_output`); that the callback is for the
  pending computation; public rules; the commitment opening at escape.
- **Trusted, not checked:** that a "healthy" verdict is correct, that `ok` is correct, that the
  stored ciphertexts are what the circuit produced. A colluding cluster could hide a bad
  position or wrongly liquidate a good one. Partial mitigations: owners can check their own
  commitment against their opening at any time (off-chain); escape settlement is checked on-chain.
  Not mitigated: a wrong "healthy" for someone else's account. This is the main residual
  correctness assumption.

## What leaks (and what was done about it)
| Leak | Status |
|---|---|
| Deposit/withdraw amounts | **public** (SPL transfers); only restricted to multiples of `deposit_unit` so they say less about position size (red-team RT-05 / UI d). Owner wallet and account PDA are public too: use a fresh funded wallet per position. |
| Owner wallet + account timing links positions | account PDA needs a random `account_id`; use a fresh Rings-funded owner and view key per position (UI e, crypto M-3). Not enforced on-chain. |
| Op type and timing (open/close/liquidate are different instructions) | leaks *that* something happened, not side/size/price |
| `ok` bits | open: only binding, own balance and own margin; no OI check inside MPC (red-team P-1). withdraw: own balance. Replays are rejected by the binding tag, so `ok` is never an oracle on someone else's order (crypto H-1) |
| Liquidation "healthy" answers narrow the liquidation price | one check per account per mark update (red-team RT-05); each answer is at a market-wide mark. Residual: over many mark updates the liquidation price is bracketed, exactly as an honest keeper scan would reveal. Program-scheduled full scans are the next step. |
| Liquidation event | reveals only `{full, fee_paid}`, not size/side/price. The flat fee does not scale with size. |
| LP withdrawal `ok` is an oracle on liabilities + open profit | one attempt per `lp_cooldown_slots` (red-team P-1); LP = authority in v1 |
| Small markets | `private_ok = n_open >= min_private_positions`, shown as a warning (UI f) |
| `basis` (entry − funding at open) | public by design: it is derivable from the public open slot anyway |
| Funding rate | public index; in production derived from public premium, not from hidden OI skew |
| Escape | reveals each claimant's state (emergency only) |

## Liveness
MPC liveness needs every node. Stalled ops are cancellable after `stall_slots`; a sustained stall
opens escape mode, where owners exit with their commitment openings (no MPC). Escape pays pro-rata
if claims exceed the vault. Owners must keep (or be able to re-read from `view_ct`) their latest opening.

### Spike verdict (ringside-arcium RESULTS.md / THREAT-MODEL.md): devnet pilot only
- Measured: with 1 of 2 nodes stopped, a queued computation stayed queued forever and the
  180-slot expiry reclaim was refused (`ComputationNotExpired`). After restarting both nodes every
  computation aborted: the nodes had lost the MXE key material. Liveness needs **every** node plus an
  operator recovery procedure, so this design is a **devnet pilot, not mainnet**.
- What this program does about it (all public rules, tested in `math/tests/invariants.rs`):
  - `cancel_stale`: anyone can clear a pending op after `stall_slots`; the market goes reduce-only
    and deposits in flight are refunded to `owed` (RT-04 / stuck pending positions).
  - `enter_escape` + `escape_claim`: an MPC-free reveal-and-close. The owner reveals the opening of
    their commitment (fields + salt, which they hold from the `Shared` owner view), the program checks
    SHA3 against the on-chain commitment and pays `free + max(0, equity)` at the frozen mark,
    pro-rata if the vault is short (`escape_payout`). Owners who never refreshed their view after
    the last op can only claim the state their latest commitment opens.
  - OI caps sized to the insurance fund: `(n_open+1)*max_qty*mark <= lp_capital*S*oi_insurance_mult_bps/1e4`,
    a public worst-case bound that needs no secret (no probing oracle).
  - `private_ok` / `min_private_positions`: below the minimum count of open positions the market
    publishes `private_ok = false` so the UI can warn that totals and deltas identify traders.
- Cost of a failed computation (spike): half the execution fee plus callback reserve go to node
  rewards, not back to the payer.

## Post-quantum status
- **Client inputs are harvest-now-decrypt-later exposed.** Orders are `Enc<Shared>`: x25519 key
  agreement with the MXE's static key, then Rescue-CTR. They sit on Solana forever. A future
  quantum computer that recovers the MXE x25519 key (from its public key) decrypts every order
  ever sent to that MXE, i.e. every position's side, size and collateral at open.
  `view_ct` outputs are exposed the same way (x25519 view keys).
- `Enc<Mxe>` state uses a symmetric Rescue key (fine against Shor by itself), but Arcium's key
  recovery wraps its shares under x25519.
- Commitments are SHA3-256 (hash-based, PQ-fine). The cluster's BLS callback signatures and
  Ed25519 wallets fall to Shor (forgery, not HNDL) — same as all of Solana until its PQ upgrade
  (targeted 31 Mar 2027).
- Mitigations in this design: minimal secret payload (side, size, collateral), fresh key per
  account, `ct_version` on every ciphertext so a hybrid x25519+ML-KEM-768 scheme can be added
  when Arcium supports it (needs an ML-KEM MXE key and decapsulation in MPC; not available in 0.16).
- Honest claim: **"private against today's adversaries; not post-quantum private"**.

## Review items folded in
Crypto review (`/workspace/ringside-team/crypto/REVIEW.md`): C-1 (collateral from deposited free
balance, entry/funding set from the public mark), H-1 (binding tag in the order, ANDed into `ok`;
`NonceGuard` per (pubkey, nonce)), H-4 (commitments + escape), M-1 (cancel_stale; callbacks ignore
stale computations; no callback-time re-check), M-3/L-4 (fresh view key; owner can always read
`view_ct`), L-1 (view nonces derived per (account, seq)). Open: H-2/H-3 (PQ, dealer) are
documented above; M-2 is the residual "healthy" trust; L-2/L-3 are Arcium-side.

Red team (`/workspace/ringside-team/red-team/FINDINGS.md`): RT-03, RT-04, RT-05, RT-06
(owner in the account seeds), P-1, P-2 (`vault_free` is program state, never caller input),
P-3 (bounds in `rules::mark_ok`/`params_ok`, products < 2^123). Regression tests: `reg_*` in
`private/math/tests/invariants.rs` and the circuit tests in `private/encrypted-ixs`.
