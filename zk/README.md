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
| That an owner has a session key, its terms (markets, tier cap, opens, expiry) and the float left (`ZkSession` and its float account) | everyone |
| Side, size, leverage of positions a session key opens or settles: the key holder makes their proofs | owner and the session key's holder |

Not post-quantum: Groth16 rests on elliptic-curve pairings.

## DEV keys: not for mainnet

The proving and verifying keys in this repository come from a **single-contributor, local** setup
(`scripts/setup-dev.mjs`: a local powers of tau, 2^14, plus one phase-2 contribution per circuit, labelled
"DEV single contributor"). Whoever ran it could have kept the toxic waste and forge proofs. The verifying keys
(`spec/vkeys/`, `programs/ringside_zk_perps/src/vk.rs`) and fixture proofs (`tests/fixtures/zk/`) are committed;
the `.zkey` and `.ptau` files are generated and gitignored. Before any mainnet deployment, run a public
multi-party ceremony (a public phase 1 plus independent phase-2 contributors per circuit) and regenerate
`vk.rs` and the fixtures. The program's `set_mark` only works in `devnet` builds (an Authority-priced test market).

The ceremony rules are in `docs/zk-ceremony.md`.

## Tests

```
cd zk && npm ci && npm test
```

`npm test` compiles the circuits itself (circom2 wasm via a shim) and checks the spec, the committed fixtures
and verifying keys. It does not need the dev zkeys, so a fresh checkout is enough.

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

### Poseidon on BLS12-381

circomlib's Poseidon only has BN254 constants, so on BLS12-381 the circuits use `circuits/lib/poseidon_ref.circom`
(Poseidon as its authors' reference writes it, 3 constraints per S-box: 300 constraints for 4 inputs, against
circomlib's optimised ~240 on BN254) with `circuits/lib/poseidon_constants_bls12381.circom`. The JS spec is
`spec/poseidon-ref.mjs` with `spec/poseidon-bls12381.json`, and the client has the same numbers in
`client/src/zk/poseidon-bls12381.ts`. All three are written by `node scripts/make-poseidon.mjs` from
`spec/poseidon-grain.mjs`, a port of the reference parameter scripts (Grain LFSR constants, Cauchy MDS matrix,
round numbers): x^5, R_F = 8, R_P = 56, 57, 56, 60 for 1 to 4 inputs. `test/poseidon.test.mjs` checks that the
port reproduces circomlib's BN254 constants exactly, that the BLS12-381 parameters give the authors' published
test vectors (poseidonperm_x5_255_3 and _5), that the circom template equals the JS spec on both curves, and that
the generated files and `spec/poseidon-bls12381-vectors.json` (shared with the client tests) are current.

For the auditor: the reference script's quick MDS check (the minimal polynomial of M^i is irreducible for
i = 1..2t) holds for the 3-input width only; for 1, 2 and 4 inputs the reference falls back to its algorithms 1-3
(invariant subspace trails), which are not ported here. The matrices are the reference script's own (they give
its test vectors), but an outside review of these parameters is still wanted before mainnet.

## Regenerating keys and fixtures

Needed only when a circuit, the public-input layout, the test parameters or the dev keys change.

```
cd zk
npm run setup:dev      # compile circuits, local setup into zk/build/, write spec/vkeys/*, then
                       # scripts/export-vk.mjs rewrites programs/ringside_zk_perps/src/vk.rs
npm run params         # only if the test parameters change: rewrites spec/test-params.json
                       # (needs the gitignored dev keypair target/deploy/ringside_zk_perps-keypair.json)
npm run fixtures       # rewrites tests/fixtures/zk/*.json (open, refresh, settle proofs)
```

Then update `testing::test_params()` in the program if the parameters changed (a unit test asserts it equals
`spec/test-params.json`), and rerun `cargo test -p ringside_zk_perps` and `cd tests && cargo test --test zk --test zk_attacks`.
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

- `set_refresher(refresher)` (owner signs) creates `["zkrefresher", account]` holding the delegate and the position's commitment.
- `refresh_delegated(lo, hi, i_proof, proof)` (delegate signs) runs exactly what `refresh` runs. The proof still binds the
  owner, account, `seq` and terms, so it is the same proof the owner would send.
- `clear_refresher()` (owner signs) closes the entry and returns its rent, also after the position is closed.

The delegate can only move the range: it cannot request a close, settle, or move money. To make refresh proofs it
needs the position's opening (`posSecret`, side, size, salt), which the owner hands over off chain; that tells the
delegate the side and size. A new position later opened at the same address does not inherit an old delegate,
because the entry is pinned to the commitment it was set for.

## Session keys

An owner can hand a short-lived key (an app tab, a bot) a float of USDC and caps, so it can trade without the owner
wallet signing each step (`programs/ringside_zk_perps/src/session.rs`):

- `create_session(session_key, markets, max_tier_index, max_opens, expiry_slot, float)` (owner signs) creates
  `["zksess", owner, session_key]` and moves `float` into `["zksessfloat", session]`, a token account the session PDA owns.
  1 to 4 distinct markets, at least one open, a float above zero, and an expiry within about 7 days (1,512,000 slots).
- `request_open_session` (session key signs, pays the account's rent) runs exactly what `request_open` runs, for the
  owner, but only on a listed market of the float's mint, at a tier index up to the cap, while opens are left and the
  float can pay the tier. The tier moves from the float to the vault.
- `refresh_session`, `request_close_session` and `settle_session` (session key signs) run exactly what `refresh`,
  `request_close` and `settle` run, on any position whose owner is the session's owner. A settlement pays only into a
  token account the owner owns, and the proof binds that account.
- `revoke_session` (owner or session key signs, expired or not) returns the rest of the float to a token account the
  owner owns, and all rent to the owner.

Every position a session opens belongs to the owner, so fills, refunds, forfeits and claims work as for any other
position, and refunds go to the owner, not the float. The session key never signs as the owner, so `lp_withdraw`,
`close_account`, `set_refresher`, `clear_refresher` and the keyring instructions all refuse it. A leaked session key
can lose at most the float (tests in `tests/tests/zk_session.rs`, including open and forfeit by the key itself). The
tier cap is an index: `set_params` can change what a tier costs, but never past what is left in the float.

## Keyring

An owner can keep their private trading secret on chain, sealed, so a passkey, a recovery code or the wallet opens it
on any device (`["zkkeyring", owner]`, see `programs/ringside_zk_perps/src/keyring.rs`; the formats are written and
read by `client/src/zk/keyring.ts`). The program stores ciphertext only and never reads it. The owner signs every call:

- `init_keyring(salt, secrets, envelopes)` creates it with a 32-byte salt, the 106-byte sealed secrets and 1 to 6
  envelopes of 105 bytes; the owner pays rent for all six up front.
- `put_keyring_envelope(envelope)` replaces the envelope with the same kind and id, or adds one (six at most).
- `remove_keyring_envelope(kind, id)` removes one; the last envelope cannot be removed.
- `set_keyring_secrets(expected_version, secrets)` replaces the sealed secrets under the same keyring key (a new root
  secret, or dropping the previous one).
- `rekey_keyring(expected_version, salt, secrets, envelopes)` replaces everything at once, for a new keyring key after
  a device is lost or exposed.
- `close_keyring()` deletes it and returns the rent.

An envelope's first byte is its kind (1 passkey, 2 recovery code, 3 wallet signature) and the next 32 its id: the hash
of the passkey's credential id, or zero for the other two kinds, so there is at most one recovery and one wallet
envelope. `version` counts changes; the two calls that replace the secrets take the version the client read, so a tab
working from an old copy cannot overwrite a newer root secret.

The wallet-signature envelope is optional. Its key comes from the wallet's signature over a fixed Sign In With Solana
text that names the site's host, the wallet, the program and the cluster, with no nonce or time
(`client/src/zk/siws.ts`), so the same signature opens it at every unlock. Adding it needs two identical signatures that
verify for the owner, so a wallet that signs differently each time is refused; unlocking needs one. It is the weaker
way in: a wallet that checks SIWS domains (Phantom does) won't sign the text for another site, but on one that doesn't,
a look-alike site can ask for the same signature. Moving the site to another host also stops it opening (the passkey and
the recovery code still do). The page marks it as weaker and offers to remove it once a passkey works, which makes the
wallet passkey-only.

## v1 simplifications (to revisit in Plan 3)

1. **Fills use the stored TWAP mark only** (the perps `band_anchor_q64`). The spec's "worst of mark and spot"
   needs a spot read from the pool or curve, so until then the fill delay, the band and the open fee are the
   only defence against TWAP-lag arbitrage, and `max_notional` stays small.
2. **Funding is a capped borrow fee both sides pay** (the index is non-decreasing), not premium-based.
