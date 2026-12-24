# Ringside ZK private perps: circuits, spec and fixtures

Circom circuits (`circuits/`), the plaintext JS spec they are tested against (`spec/`), and the scripts that
produce the verifying keys and the proof fixtures used by the Solana program
(`programs/ringside_zk_perps`) and its tests (`tests/tests/zk*.rs`).

Product promise: **hidden while open, settled in public.** Nobody can hunt your liquidation price, copy
your entry, or see your size while the trade is live.

## What is hidden and what is public

| What | Who can see |
|---|---|
| That an account exists, its wallet, collateral tier, open/close times, `basis` | everyone |
| Range `[lo, hi]` (says the liquidation price is outside it) | everyone |
| Range width over time vs public entry can indicate side after large moves; band and range are fixed functions of a price near the mark (the band's anchor may differ from the mark by up to half its half-width, the range's centre by up to 5% of its half-width, so an open proved over about a minute still lands) to avoid leaking leverage; a client that offsets them on purpose can reveal side | everyone |
| Settle within the settle window (30 days after close) or an unsettled loser's escrow is swept to the LP | everyone |
| **At close: realised PnL and payout** — with public entry/exit marks this reveals size and side **after** the position closes | everyone |
| Forfeits | everyone (no position details) |
| A thesis backed by a private position: that its author holds that live position (not its side); the side only once the author proves it after the position closed (`client/src/zk/thesisseal.ts`) | everyone |
| Side, size, leverage while open | owner only, plus the one wallet the owner chose to share it with, if any (off chain; see `client/src/zk/share.ts`) |
| A refresh delegate's wallet (`ZkRefresher` entry), if the owner set one | everyone |
| Side, size, leverage while open, if the owner hands the opening to a refresh delegate | owner and that delegate |
| That a wallet has a keyring, and how many ways in of each kind (passkey, recovery code, wallet signature); a passkey envelope shows only a hash of its credential id | everyone |
| Side, size, leverage while open, for anyone who gets one way in: a synced passkey, the recovery code, or the wallet's signature over the site's sign-in text. Moving funds still needs the owner wallet | owner and that person |
| That an owner has a session key, its terms (markets, tier cap, amount per open, opens, expiry, `manage_all`) and the float left (`ZkSession` and its float account) | everyone |
| Side, size, leverage of positions a session key opens or settles: the key holder makes their proofs | owner and the session key's holder |

Not post-quantum: Groth16 rests on elliptic-curve pairings.

### Privacy at settle (CIR-2)

"Hidden while open" holds up to the close. At settle, the public inputs are the commitment, the collateral `C`, the
entry mark `E`, the close mark `M`, the funding indices and the payout `P` (`circuits/settle.circom`). Side and size are
not among them, but `P` is a fixed function of the size for each side, and the client picks the size from the collateral
and a leverage in tenths (`openSize` in `client/src/zk/math.ts`). So unless the payout is 0 or hits the cap
`C * max_payout_mult`, `P` together with the public marks determines the side, size and leverage of the settled position.
The entry mark is also stored on chain from the fill on (`ZkAccount.entry_q64`, written by `fill_open`), so anyone can
read it from the fill onward. In short, side, size and leverage are private while a position is open and become public
once it settles; keeping them private after close would need a different settle, for example one that pays into a
shielded note.

### The position commitment (CIR-4)

The commitment is `Poseidon(posSecret, side, N, salt)` in the domain `ringside/zk/commit/v1`
(`circuits/lib/common.circom`; see Poseidon domains below). The client (`client/src/zk/keys.ts`, `opening.ts`) derives:

- `posSecret = Poseidon(masterSecret, accountHi, accountLo)` in the domain `ringside/zk/possecret/v1`;
- `salt = HKDF-SHA256(ikm = memoKey, salt = "ringside-zk-salt v1", info = account || nonce, 31 bytes)`, where `nonce` is
  the first 24 bytes of the position memo: random at every open and stored on chain in the clear. The salt is stored
  nowhere, and nothing in it comes from `posSecret`.

`N` comes from a small set (the collateral is public and leverage is in tenths), so the salt is what keeps someone who
has a position secret from trying every side and size against the commitment. What it does and does not do:

- Hidden while open, from someone holding only the position secret or only the master secret.
- Not hidden from anyone given the full opening: a delegate that proves for you, a self-hosted watchtower file, or the
  server that checks a reveal.
- Not hidden after settle. The payout is public and pins side and leverage in almost every case (CIR-2).
- Entry, range, collateral tier and timing are public throughout.

It does not help if the memo key, the unlock signature or a keyring root leaks: each of those opens the memo itself,
which holds the side and size.

The commitment itself does not include the collateral, the account key or `seq`; proofs are still bound to one account,
owner and market because the program puts the account PDA and the owner key into every proof's public inputs.

Making a position public sends its opening, `posSecret` and `salt` included, to the social server
(`POST /zk/reveal`), and so does proving a thesis side after close (`POST /zk/thesis/prove`). The server checks the
opening against the commitment and stores only the public side, size and entry.

Commitments made by clients from before the domain tags and this salt are not the ones this client computes, so it
cannot make proofs for those positions.

#### A lost or unreadable memo

The program writes the memo in the same instruction as the commitment and never changes it, so a bad memo can only come
from the client that sent it. Before a wallet is asked to sign, `newOpening` seals the memo, reads it back and builds the
commitment from what it read. It throws if the memo does not read back as written, or if the master secret and memo key
come from two different `deriveKeys` results. It cannot see keys mixed after being copied or loaded from elsewhere, a
memo changed after it returns, or an account address that does not belong to the program and market. A client that opens
positions should use it.

- The memo does not decrypt but its nonce is intact: `recoverOpening` (`client/src/zk/opening.ts`, a library function;
  the page has no button for it) rebuilds `posSecret` and `salt` from the sign-in and tries a list of sides and sizes
  against the commitment. The page's sizes are the collateral times a leverage in tenths, capped at the market's maximum
  notional. A size chosen off that grid needs that client's own list; searching all sizes is not practical.
- The nonce bytes are wrong too: the salt cannot be rebuilt. The owner can close the position (the page offers this for
  an open position of the wallet whose memo it cannot open) but cannot settle it, and the escrow is swept to the LP
  after the settle window.

### The client's open check and the circuit's domain (CIR-3)

`openOk` in `spec/math.mjs` and in `client/src/zk/math.ts` apply the open circuit's domain checks as well as its size and
health inequalities, and return false outside them: `side` in {0, 1}; `1 <= N < 2^48`; `C < 2^48`; `maxNotional < 2^48`;
an integer `maxLev` at most 100; `1 <= E, m < 2^96`; `Fmax < 2^80`; `maintBps < 2^14` (`circuits/open.circom`, `HealthAt`
in `circuits/lib/common.circom`). `test/spec.test.mjs` compares the spec with the circuit on both sides of each limit, and
`client/test/zk-math.test.mjs` compares the client with the spec. So `openLeverageCap` offers no leverage where the circuit
could not prove it, for example when a very small mark gives a band edge of 0, which the program's `band_near` does not
refuse.

### Post-quantum limits (CIR-6)

Groth16 proofs on BLS12-381 rest on elliptic-curve pairings. A large quantum computer running Shor's
algorithm could recover the setup secrets from the public proving and verifying keys and forge proofs, so the proofs
are not post-quantum sound. Groth16 is zero-knowledge, so recorded proofs do not reveal the hidden side and size, even
later. Commitment hiding rests on Poseidon and
the salt, which comes from the memo key through HKDF-SHA256; Shor's algorithm affects neither.

Shared positions are sealed to the viewer's X25519 view key (`client/src/zk/share.ts`). A share box that is recorded
today could be opened later, once such a computer exists (harvest now, decrypt later). The planned direction is a
hybrid X25519 + ML-KEM-768 key exchange for shares, and a hash-based or FRI-based proof system if post-quantum
soundness becomes a requirement. Transport, backups and server secrets are covered in [`docs/security.md`](../docs/security.md).

## DEV keys: not for mainnet

The proving and verifying keys in this repository come from a **single-contributor, local** setup
(`scripts/setup-dev.mjs`: a local powers of tau, 2^14, plus one phase-2 contribution per circuit, labelled
"DEV single contributor"). Whoever ran it could have kept the toxic waste and forge proofs. The verifying keys
(`spec/vkeys/`, `programs/ringside_zk_perps/src/vk.rs`) and fixture proofs (`tests/fixtures/zk/`) are committed;
the `.zkey` and `.ptau` files are generated and gitignored. Before any mainnet deployment, run a public
multi-party ceremony as specified in [`docs/zk-ceremony.md`](../docs/zk-ceremony.md) and regenerate `vk.rs` and
the fixtures. The program's `set_mark` only works in `devnet` builds (an Authority-priced test market).

## Tests

```
cd zk && npm ci && npm test
```

`npm test` compiles the circuits itself (circom2 wasm via a shim) and checks the spec, the committed fixtures
and verifying keys. It does not need the dev zkeys, so a fresh checkout is enough. It also rebuilds the circuits and
compares them with `spec/build-hashes.json`, and runs `scripts/check-vk.mjs`, which ties each committed vkey to its
circuit's hash. After an intended circuit change, follow [Regenerating keys and fixtures](#regenerating-keys-and-fixtures).

## The proof curve

`spec/curve.json` names the curve every circuit, key and proof here is built for (`bn254` or `bls12381`).
`spec/curve.mjs` reads it and gives the circom prime, the snarkjs curve and both fields; `setup-dev.mjs`, the
circuit tests and the fixture checks all take the curve from there, and `client/src/zk/curve.ts` must name the
same curve (a client test checks). `test/curve.test.mjs` checks every comparison and range-check width in the
circuits on both curves (the health inequality stays below 2^240; BN254's field is about 2^254, BLS12-381's about
2^255). Changing the curve changes every commitment, position secret and key: settle or close live positions
first, then regenerate everything below.

The curve is **BLS12-381** (it was BN254 until the switch). The program verifies proofs with Solana's BLS12-381
syscalls (SIMD-0388) in `programs/ringside_zk_perps/src/verify_bls.rs`; `verify.rs` re-exports it as `verify` and
`ZkProof`. A proof on the wire is compressed (Zcash / IETF encoding): `a` = -A (48 bytes), `b` = B (96), `c` = C (48),
192 bytes in all, the same size the payouts spec assumes. `spec/bls12381.mjs` (`proofToWire`, `vkToProgram`) and
`client/src/zk/prove.ts` (`encodeProof`) write that encoding, and `scripts/export-vk.mjs` writes the keys as
`BlsVerifyingKey` constants with uncompressed points. SIMD-0388 must be active on the cluster before this program
is deployed there: `solana feature status b1sgUiJ3qu7hYm3tNDyyqZNQd6gLGJmJppnLNa93PCQ -u devnet`.

### Poseidon domains

Every production hash is tagged by purpose, so that a value made for one use is never a valid value for another. The
tag fills the capacity element: the state is `[domain, inputs...]` and the output is `state[0]`. The tag is the purpose's
ASCII name read as a big-endian integer. The parameters and the constraint counts are the same as without a tag.

`spec/domains.json` is the registry:

| Name | Inputs | Status |
|---|---|---|
| `ringside/zk/possecret/v1` | 3 | used |
| `ringside/zk/commit/v1` | 4 | used |
| `ringside/zk/nullifier/v1` | 2 | reserved |

A name stands for one purpose and one number of inputs, for ever; a changed meaning gets a new name (`/v2`). Names are
unique, printable ASCII, 1 to 31 bytes, and start with `ringside/zk/`. Tag 0 is only for the published reference vectors
and the verifier test sample. Adding a name changes no existing hash. `node scripts/make-poseidon.mjs` writes the tags to
`circuits/lib/domains.circom` and `client/src/zk/domains.ts`; `test/domains.test.mjs` checks these rules and that every
hash in the circuits takes a registry constant.

### Poseidon on BLS12-381

circomlib's Poseidon only has BN254 constants, so on BLS12-381 the circuits use `circuits/lib/poseidon_ref.circom`
(Poseidon as its authors' reference writes it, 3 constraints per S-box: 300 constraints for 4 inputs, against
circomlib's optimised ~240 on BN254) with `circuits/lib/poseidon_constants_bls12381.circom`. The JS spec is
`spec/poseidon-ref.mjs` with `spec/poseidon-bls12381.json`, and the client has the same numbers in
`client/src/zk/poseidon-bls12381.ts`. All three are written by `node scripts/make-poseidon.mjs` from
`spec/poseidon-grain.mjs`, a port of the reference parameter scripts (Grain LFSR constants, Cauchy MDS matrix,
round numbers): x^5, R_F = 8, R_P = 56, 57, 56, 60 for 1 to 4 inputs. `test/poseidon.test.mjs` checks that the
port reproduces circomlib's BN254 constants exactly, that the BLS12-381 parameters give the authors' published
test vectors (poseidonperm_x5_255_3 and _5), that the circom template equals the JS spec on both curves (tagged and
untagged), and that the generated files and `spec/poseidon-bls12381-vectors.json` (shared with the client tests) are
current.

For the auditor: the reference script's quick MDS check (the minimal polynomial of M^i is irreducible for
i = 1..2t) holds for the 3-input width only; for 1, 2 and 4 inputs the reference falls back to its algorithms 1-3
(invariant subspace trails), which are not ported here. `test/poseidon.test.mjs` instead checks a sufficient condition
for all four widths: e0 generates the whole space under M^r and under its transpose for r = 1..4t, so no proper
subspace passes the single S-box and returns to itself within that many rounds. A new width must pass it too. The
matrices are the reference script's own (they give its test vectors), but an outside review of these parameters is
still wanted before mainnet.

## Proof versions

Every set of verifying keys has a number in `spec/proof-versions.json` (append-only, with a sha256 of the three keys).
`vk.rs` carries the last one as `PROOF_VERSION` and the first 8 bytes of its sha256 as `KEYS_FINGERPRINT`. Each position
records both when it is opened, and `export-vk.mjs` and `check-vk.mjs` refuse keys that the last entry does not name.
Whenever keys change (a circuit change, new development keys or the ceremony's), run
`node scripts/new-proof-version.mjs "<what changed>"` before `node scripts/export-vk.mjs`. When the public-input encoding
changes under the same keys, add `--same-keys`; without it, keys that already have a version are refused. Number keys on
`main` only. After the program is upgraded, positions whose version or fingerprint differs cannot be refreshed or settled: `refund_outdated` returns their collateral,
with no profit or loss (a profit fixed but not settled is not paid). The open fee comes back only for a request that was
never filled, and a forfeited position loses its recorded late-claim penalty. Drain before upgrading. The page and keeper
compare each position with the constants in the IDL, so regenerate and commit it with every new version.

## Regenerating keys and fixtures

Needed only when a circuit, the public-input layout, the test parameters or the dev keys change.

```
cd zk
npm run setup:dev      # DEV keys only (VK_IS_DEV = true): records the circuit hashes, local setup into zk/build/,
                       # writes spec/vkeys/*, spec/dev-vkeys.json and spec/vkey-provenance.json, then prints the next two
                       # commands. It replaces the zkeys in zk/build: keep the old ones if anything deployed uses them
node scripts/new-proof-version.mjs "what changed"   # appends the new keys to spec/proof-versions.json
node scripts/export-vk.mjs                          # rewrites programs/ringside_zk_perps/src/vk.rs
npm run params         # only if the test parameters change: rewrites spec/test-params.json
                       # (needs the gitignored dev keypair target/deploy/ringside_zk_perps-keypair.json)
npm run fixtures       # rewrites tests/fixtures/zk/*.json (open, refresh, settle proofs)
```

Then update `testing::test_params()` in the program if the parameters changed (a unit test asserts it equals
`spec/test-params.json`), and rerun `cargo test -p ringside_zk_perps --features devnet` and `cd tests && cargo test --test zk --test zk_attacks`.
Fixtures are bound to the program id, market, account PDA, owner, payout wallet, `seq` and `params_version`,
so any change to those requires regenerating them.

## Notes for the audit

- **Forfeit needs continuous observation.** `mark_out_of_range` records the price-source slot of each out-of-range
  observation (`oor_price_slot`); a gap longer than `max_mark_age_slots` restarts the clock, and `forfeit` over a
  gap resets it instead of forfeiting. A keeper must therefore call `mark_out_of_range` at least once per freshness
  window while a position waits out its grace (the liveness burden is on the keeper, not the trader).
- `check_proof` (feature `test-hooks`) is a test-only instruction; it is not in the committed IDL or in the
  mainnet/devnet builds.

## Known limitations (accepted, from the 10 Dec 2026 audit)

- **Brief returns to range can be missed (audit L-1).** The grace clock only sees what keepers observe. A position
  that is back inside its range for less than `max_mark_age_slots` between two observations keeps its original
  `out_of_range_since`, so it can be forfeited although it was in range part of the grace. With an Authority price the
  owner's app should call `mark_out_of_range` itself after returning; with a perps price keep
  `max_mark_age_slots` below two TWAP windows. Pinned by `doc_l1_known_limitation_*` in `tests/tests/zk_audit.rs`.
- **A dead price source freezes closing positions (audit L-3).** `fill_close` and `forfeit` need a fresh price, so a
  `PendingClose` waits until one returns (`fill_open` has a refund deadline; the close does not). `price_source` is
  immutable, so this depends on the source staying alive. Pinned by `doc_l3_known_limitation_*`.

## Parameters added by the audit fixes

- `refresh_slack_secs` (> 0): a refresh proof may lag the on-chain funding index by `max_rate_per_hour x
  refresh_slack_secs / 3600`; the proof's `Fmax` is the position's own headroom plus that slack, and `refresh` takes the
  proved index as `i_proof`.
- `open_window_slots` (> 0): a pending open can be filled only up to `request + fill_delay + open_window_slots`;
  after that the collateral is refunded and the open fee goes to insurance (a stale price still refunds the full tier).
- Live positions snapshot `maint_bps`, `range_widths_bps`, `range_lifetime_secs` and `refresh_slack_secs` (and the exit terms) at the
  fill, so `set_params` never affects an open position; new terms apply to new positions.

## Refresh delegation

An owner can let one other wallet, for example a keeper, keep a position's range fresh while the owner is offline:

- `set_refresher(refresher, account_created_slot)` (owner signs) creates `["zkrefresher", account]` holding the delegate, the
  position's commitment and the account's `created_slot`, then 32 reserved bytes (177 bytes in all).
- `refresh_delegated(lo, hi, i_proof, proof)` (delegate signs) runs exactly what `refresh` runs. The proof still binds the
  owner, account, `seq` and terms, so it is the same proof the owner would send.
- `clear_refresher(account_created_slot)` (owner signs) closes the entry and returns its rent, also after the position is
  closed. The value is checked against the entry's own.

The delegate can only move the range: it cannot request a close, settle, or move money. To make refresh proofs it
needs the position's opening (`posSecret`, side, size, salt), which the owner hands over off chain; that tells the
delegate the side and size. An entry applies to the position it was set for: `refresh_delegated` requires its
commitment and its `created_slot` to be the account's.

## Instructions that name the account

`request_close`, `request_close_session`, `close_account`, `set_refresher` and `clear_refresher` carry no proof. Each takes
`account_created_slot`, the `created_slot` of the account the signer read, and applies to that account only
(`AccountStale` otherwise). `request_close_session` takes it beside `session_created_slot`.

## Session keys

An owner can hand a short-lived key (an app tab, a bot) a float of USDC and caps, so it can trade without the owner
wallet signing each step (`programs/ringside_zk_perps/src/session.rs`).

Devnet only: `create_session` and `request_open_session` are refused (`SessionsDisabled`) unless the program is built with
the `devnet` feature. Refresh, close, settle, disable and revoke are not gated, so nothing a session holds or opened can
be left behind. No client or page builds these instructions yet; `client/src/zk/sessionkeys.ts` holds the keys and checks
such a client needs.

- `create_session(session_key, markets, max_tier_index, max_opens, max_per_open, expiry_slot, float, manage_all)` (owner
  signs) creates `["zksess", owner, session_key]` and moves `float` into `["zksessfloat", session]`, a token account the
  session PDA owns. 1 to 4 distinct markets, at least one open, a float and a `max_per_open` above zero, and an expiry
  within about 7 days (1,512,000 slots).
- `request_open_session` (session key signs, pays the account's rent) runs exactly what `request_open` runs, for the
  owner, but only on a listed market of the float's mint, at a tier index up to the cap, for a tier of at most
  `max_per_open` (the whole amount taken from the float, fee included; `SessionAmountTooHigh`), while opens are left and
  the float can pay the tier. The tier moves from the float to the vault. It takes the market's extension account (`ext`)
  like `request_open`, and both call one shared body, so the pause, the funding-limit check and the reserve top-up apply.
- `refresh_session`, `request_close_session` and `settle_session` (session key signs) run exactly what `refresh`,
  `request_close` and `settle` run, on the owner's positions that this session opened, inside its listed markets and
  tier cap, on a market of the float's mint (`SessionWrongMint`). `manage_all` (off unless the owner sets it) extends refresh and settle to the owner's other positions in the
  same markets and tiers; both need a proof that only someone holding the position's opening can make. It never extends
  `request_close_session`, which needs no proof. A settlement pays only into the owner's associated token account, and the
  proof binds that account. `request_close_session` takes the market's price account as a remaining account, as
  `request_close` does: the request updates the out-of-range clock, and on a launch market a stale anchor is refused.
- `disable_session` (owner signs) ends the session at once by setting its expiry to 0. It moves no money, so it works
  even when the float account cannot be transferred from. Revoke can follow at any later time.
- `revoke_session(session_created_slot)` (owner or session key signs, expired, disabled or not, not in the creation slot)
  returns the rest of the float to a token account the owner owns, and all rent to the owner. When the session key signs,
  that account must be the owner's associated token account.
- Every session instruction except `create_session` also names `session_created_slot`, the slot its
  session was created in, and applies to that session only.
- Which session opened a position is kept in the account: `opener_session` (the session PDA, bytes 444 to 476) and
  `opener_created_slot` (that session's `created_slot`, 476 to 484). Both are zero on a position the owner opened.
- Every `ZkAccount` is 563 bytes. `created_slot` (bytes 484 to 492) is the slot the account was created in: the open
  request sets it and nothing changes it. An `account_id` used again after `close_account` gets a later one, so it tells
  the uses of one address apart. 71 reserved bytes follow.

### Session account layout

A `ZkSession` starts with a version byte (1) and ends with 64 reserved bytes; a test in `programs/ringside_zk_perps`
pins its size and offsets. Revoke and disable read only the leading fields (version, bumps, owner, session key, mint,
creation slot), at fixed offsets, and accept every version the program knows, so a later layout cannot strand a float.
Open, refresh, close and settle accept the current version only. A build does not revoke or disable a session of a
version newer than its own (SE2-I2).

### Session keys for openings

A session never gets the owner's general keys. Each grant has a key set of its own, derived from the owner's master secret,
the session's address and the slot the session was created in:

- `sessionMaster = HKDF-SHA256(ikm = masterSecret (32 bytes, big-endian), salt = "ringside-zk-session v1", info = session PDA || created_slot (8 bytes, little endian), 32 bytes)`;
- the session's master secret, memo key and view secret are `HKDF-SHA256(ikm = sessionMaster, salt =
  "ringside-zk-session v1", info = "master" | "memo" | "view")` (64 bytes reduced into the field, 32 and 32).

`ringside-zk-session v1` is an HKDF label reserved for this use. The session's holder gets that set only: it opens and
reads nothing else of the owner's. The session key itself is random and new for every grant. A session re-created at the
same address has another slot and so another set (finding SE2-L2). A position a session opened carries the session's PDA
and `created_slot` (`opener_session`, `opener_created_slot`), so the owner can derive the set again from the position alone, also after a revoke, and
refresh, close and settle it. The keys exist once `create_session` has landed: reading `created_slot` at "confirmed" is
enough, because an open must name the slot the program holds, and that is the slot the position stores. This holds only for openings made with these keys; the program cannot check that they were.
While a session is live, the page does not drop a previous key or finish a key set-up that could leave those positions
unreadable.

Every position a session opens belongs to the owner, so fills, refunds, forfeits and claims work as for any other
position, and refunds go to the owner, not the float. A position opened under an earlier proof version refuses the
session's refresh, close and settle (`ProofOutdated`), and `refund_outdated` pays the owner as for any other position.
The session key never signs as the owner, so `lp_withdraw`, `close_account`, `set_refresher`, `clear_refresher` and the
keyring instructions all refuse it.

### What a leaked session key can cost

Assume that whoever takes the session key also has its key set.

- **The whole float, including anything added to it later.** The holder can open positions until the float or the opens
  run out, then let them be forfeited. In a test run, a float of 800 USDC and eight opens of 100 ended with the owner
  800 down, 792 of it in the LP and 8 with the key's holder.
- **What the holder gains** is the keeper reward for forfeiting positions they opened themselves: with test parameters 1
  USDC per 100 USDC tier, so about 1% of the float at most, less about 0.0048 SOL of account rent each, which goes to the
  owner. The owner's float pays the open fee. The holder also gets any SOL the session key holds.
- **The owner may be unable to settle a position the holder opened:** the holder can use a commitment that only they can
  open.
- **Positions the session already opened** can be closed at a bad moment. One that is not settled within the settle
  window (30 days with test parameters) loses its whole value, up to 10 times its collateral.
- **The owner's other positions** cannot be closed with the key, `manage_all` or not.
- With `manage_all`, a key holder who also has another position's opening can refresh it, choosing its range (SE2-I1).

To stop a key: `disable_session` or `revoke_session`, then refresh, close or settle the session's positions with the
owner wallet. After a session ends, nothing refreshes those positions unless the owner does.
The tier cap is an index: `set_params` can change what a tier costs, but never past `max_per_open` or what is left in the float.

## Keyring

An owner can keep their private trading secret on chain, sealed, so a passkey, a recovery code or the wallet opens it
on any device (`["zkkeyring", owner]`, see `programs/ringside_zk_perps/src/keyring.rs`; the formats are written and
read by `client/src/zk/keyring.ts`). The program stores ciphertext only and never reads it. The owner signs every call:

- `init_keyring(salt, secrets, envelopes)` creates it with a 32-byte salt, the 106-byte sealed secrets and 1 to 6
  envelopes of 105 bytes; the owner pays rent for all six up front.
- `put_keyring_envelope(expected_version, envelope)` replaces the envelope with the same kind and id, or adds one (six at most).
- `remove_keyring_envelope(expected_version, kind, id)` removes one; the last envelope cannot be removed.
- `set_keyring_secrets(expected_version, secrets)` replaces the sealed secrets under the same keyring key (a new root
  secret, or dropping the previous one).
- `rekey_keyring(expected_version, salt, secrets, envelopes)` replaces everything at once, for a new keyring key after
  a device is lost or exposed.
- `close_keyring(expected_version)` deletes it and returns the rent.

An envelope's first byte is its kind (1 passkey, 2 recovery code, 3 wallet signature) and the next 32 its id: the hash
of the passkey's credential id, or zero for the other two kinds, so there is at most one recovery and one wallet
envelope. `version` counts changes. It starts at the creating slot times 2^20, not 0, so a keyring closed and created again
starts past any version an old tab read. Every call except `init_keyring` (put, remove, set, rekey and close) takes the
`version` the client read and fails with `KeyringStale` otherwise, so a tab working from an old copy cannot overwrite
newer state.

"Replace my keys" on the pilot page (`client/src/zk/rekey.ts`) is what uses `rekey_keyring`: a new root, keyring key,
salt and recovery code, with the old root carried as the previous secret so that positions opened before (a session's
too) keep refreshing, closing and settling. The new salt changes every key-encryption key, so each passkey to keep is
tapped and a kept wallet signature asked for again; a way in that isn't kept is left out. It is refused while a
previous secret is still held, while a trading session is live, and while an earlier change sent from the tab is
unresolved. A wallet with a previous secret removes it first ("Remove the old key", once no position uses it).

Each passkey is asked twice and must answer the same, as when one is added.

"It did not land" is said, and a new code discarded, only for a transaction that was never broadcast, or once its
blockhash has expired at finalized and a keyring read at a finalized slot past that doesn't show it
(`client/src/zk/page/outcome.ts`); an error from the RPC is not enough. The previous secret can't be removed until 150
blocks after this device first saw the keyring's current version at finalized, so that an open signed before that change
has landed or expired (`client/src/zk/page/seen.ts`; no RPC history is needed).

It does not take anything back: whoever had the old keys can still read positions opened under them, and the old
keyring stays in chain history. The wallet way in is left out unless asked for; kept, the wallet signs the new text.
It doesn't help if the owner wallet itself is compromised. With six envelopes the transaction is 992 bytes of 1232
(1044 with a priority fee added by the wallet) and uses about 5,000 compute units.

Passkeys belong to the RP ID `app.ringsideperps.com` (`RINGSIDE_PASSKEY_RP_ID` in `client/src/zk/setup.ts`), which can
never change once anyone has enrolled. Only app.ringsideperps.com and hosts under it can use them; the root site and its
other subdomains can't. Any page on those hosts can ask a passkey for the secret that opens its envelope, so only
Ringside's own code may be served there.

The wallet-signature envelope is optional. Its key comes from the wallet's signature over a fixed Sign In With Solana
text that names the site's host, the wallet, the program and the cluster, with no time and with a `Nonce:` line derived
from the keyring's salt: the first 16 bytes, in hex, of SHA-256("ringside-zk-v2/siws-nonce" || salt)
(`client/src/zk/siws.ts`). The same signature opens it at every unlock of one keyring; a rekey changes the salt, so a
signature made before opens nothing made after. The nonce is public: it is no defence against a site that gets the
wallet to sign the current text. Adding it needs two identical signatures that
verify for the owner, so a wallet that signs differently each time is refused; unlocking needs one. It is the weaker
way in: a wallet that checks SIWS domains (Phantom does) won't sign the text for another site, but on one that doesn't,
a look-alike site can ask for the same signature. Moving the site to another host also stops it opening (the passkey and
the recovery code still do). The page marks it as weaker and offers to remove it once a passkey works, which makes the
wallet passkey-only.

Replacing the recovery code or removing a way in does not lock out anyone who already has the old one: every envelope
wraps the same keyring key, and old envelopes stay in chain history. They can still read the wallet's positions,
including ones opened later. The page has no flow that replaces the keys, so a user who thinks they leaked should close
their open positions and set up new keys with a new wallet.

## v1 simplifications (to revisit in Plan 3)

1. **Fills use the stored TWAP mark only** (the perps `band_anchor_q64`). The spec's "worst of mark and spot"
   needs a spot read from the pool or curve, so until then the fill delay, the band and the open fee are the
   only defence against TWAP-lag arbitrage, and `max_notional` stays small.
2. **Funding is a capped borrow fee both sides pay** (the index is non-decreasing), not premium-based.
