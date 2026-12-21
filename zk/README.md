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

The commitment is `Poseidon(posSecret, side, N, salt)` (`circuits/lib/common.circom`). The client derives
`posSecret = Poseidon(masterSecret, accountHi, accountLo)` and `salt = Poseidon(posSecret, 1)`
(`positionSecrets` in `client/src/zk/keys.ts`), so the salt adds no randomness beyond `posSecret`, and the commitment's
hiding rests on `posSecret` alone. `N` comes from a small set (the collateral is public and leverage is in tenths), so
anyone who learns one account's `posSecret` can recover that account's side and size from its on-chain commitment by
trying the possible values. The commitment itself does not include the collateral, the account key or `seq`; proofs are
still bound to one account, owner and market because the program puts the account PDA and the owner key into every
proof's public inputs.

Making a position public sends its opening, `posSecret` included, to the social server (`POST /zk/reveal`), and so does
proving a thesis side after close (`POST /zk/thesis/prove`). The server checks the opening against the commitment and
stores only the public side, size and entry. After a reveal, side and size are public anyway, but `posSecret` is the
value the commitment's hiding depends on, so it should be treated as exposed to the server from then on.

### The client's open check and the circuit's domain (CIR-3)

`openOk` and `openLeverageCap` in `client/src/zk/math.ts`, and `openOk` in `spec/math.mjs`, apply the open circuit's size
and health inequalities, but not its domain checks: `side` in {0, 1}; `1 <= N < 2^48`; `C < 2^48`;
`maxNotional < 2^48`; `maxLev < 2^7` and at most 100; `1 <= E, m < 2^96`; `Fmax < 2^80`; `maintBps < 2^14`
(`circuits/open.circom`, `HealthAt` in `circuits/lib/common.circom`). They also treat any side other than 0 as short.
Inside the domain the client and the circuit agree. Outside it the client can accept an open that the circuit cannot
prove, never the reverse, so the effect is a failed or misleading open in the page, not an accepted invalid proof. A
fractional `maxLev` makes `openOk` throw. Market parameters are validated on chain (`validate_params`) and prices are
bounded below `2^96`, which keeps real opens inside the domain, except that the band check (`band_near`) does not refuse
a band edge of 0 for a very small mark.

### Post-quantum limits (CIR-6)

Groth16 proofs on BN254 (this branch) rest on elliptic-curve pairings. A large quantum computer running Shor's
algorithm could recover the setup secrets from the public proving and verifying keys and forge proofs, so the proofs
are not post-quantum sound. Groth16 is zero-knowledge, so recorded proofs do not reveal the hidden side and size, even
later. Commitment hiding rests on Poseidon and `posSecret`, which Shor's algorithm does not affect.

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
multi-party ceremony (a public phase 1 plus independent phase-2 contributors per circuit) and regenerate
`vk.rs` and the fixtures. The program's `set_mark` only works in `devnet` builds (an Authority-priced test market).

## Tests

```
cd zk && npm ci && npm test
```

`npm test` compiles the circuits itself (circom2 wasm via a shim) and checks the spec, the committed fixtures
and verifying keys. It does not need the dev zkeys, so a fresh checkout is enough.

## Regenerating keys and fixtures

Needed only when a circuit, the public-input layout, the test parameters or the dev keys change.

```
cd zk
npm run setup:dev      # (dev keys: vk.rs gets VK_IS_DEV = true; `node scripts/export-vk.mjs --ceremony` writes false) compile circuits, local setup into zk/build/, write spec/vkeys/*, then
                       # scripts/export-vk.mjs rewrites programs/ringside_zk_perps/src/vk.rs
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

- `create_session(session_key, markets, max_tier_index, max_opens, expiry_slot, float, manage_all)` (owner signs) creates
  `["zksess", owner, session_key]` and moves `float` into `["zksessfloat", session]`, a token account the session PDA owns.
  1 to 4 distinct markets, at least one open, a float above zero, and an expiry within about 7 days (1,512,000 slots).
- `request_open_session` (session key signs, pays the account's rent) runs exactly what `request_open` runs, for the
  owner, but only on a listed market of the float's mint, at a tier index up to the cap, while opens are left and the
  float can pay the tier. The tier moves from the float to the vault. It takes the market's extension account (`ext`) like
  `request_open`, and both call one shared body, so the pause, the funding-limit check and the reserve top-up apply to it.
- `refresh_session`, `request_close_session` and `settle_session` (session key signs) run exactly what `refresh`,
  `request_close` and `settle` run, on the owner's positions that this session opened, inside its listed markets and
  tier cap. Only an owner who set `manage_all` lets the key act on positions it did not open (same market and tier
  limits). A settlement pays only into the owner's associated token account, and the proof binds that account.
  `request_close_session` takes the market's price account as a remaining account, as `request_close` does: the request
  updates the out-of-range clock, and on a launch market a stale anchor is refused.
- Every session instruction also names `session_created_slot`, the slot its session was created in, so a request signed
  before a session was revoked and re-created at the same address cannot land on the new one.
- Which session opened a position is kept in a 40-byte tail after the `ZkAccount` fields (session PDA, then its
  `created_slot`), only on accounts a session opens; the `ZkAccount` layout is unchanged, so accounts from before an
  upgrade stay readable. Sessions created by an older build with up to 3 markets still load (`manage_all` off, `created_slot` 0);
  one with 4 markets does not, so revoke those before upgrading a cluster. Devnet runs main, which has no sessions.
- `revoke_session(session_created_slot)` (owner or session key signs, expired or not, not in the creation slot) returns the rest of the float to a token account the
  owner owns, and all rent to the owner.

Every position a session opens belongs to the owner, so fills, refunds, forfeits and claims work as for any other
position, and refunds go to the owner, not the float. The session key never signs as the owner, so `lp_withdraw`,
`close_account`, `set_refresher`, `clear_refresher` and the keyring instructions all refuse it. A leaked session key
can lose the float (open and forfeit by the key itself) and can ask to close the positions it may manage: only those
it opened, or, with `manage_all`, the owner's positions inside its markets and tier cap. A position asked to close can
no longer be refreshed, and one not settled in time is swept to the LP (tests in `tests/tests/zk_session.rs`). The
tier cap is an index: `set_params` can change what a tier costs, but never past what is left in the float.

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
