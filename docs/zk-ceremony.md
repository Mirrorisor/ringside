# ZK setup ceremony: spec

Status: spec only. Nothing here has run yet. The keys in `programs/ringside_zk_perps/src/vk.rs` are still the
DEV single-contributor keys from `zk/scripts/setup-dev.mjs` and must not reach mainnet.

This spec fixes the rules before any tooling is written, so that contributors, reviewers and the outside audit
can check the ceremony against a document that did not change while it ran.

## Decisions (13 Dec 2026)

1. **Proving system:** Groth16 with one phase 2 per circuit, on BLS12-381 (see `docs/zk-bls12381.md`).
2. **Phase 1:** Ringside runs its own public phase 1 on BLS12-381 at 2^16 powers. The Hermez file is BN254 only.
3. **Tooling:** our own small coordinator on snarkjs, with a browser page and a Docker command for offline use.
4. **Contributors:** at least 25 per round, at least 10 of them named people outside Ringside.
5. **Rounds:** round 1 for `open`, `refresh` and `settle`; round 2 for the `transact` circuit from the payouts plan.
6. **When round 1 runs:** after an outside review of the three round 1 circuits.
7. **Devnet:** devnet moves to the rehearsal keys, then to round 1 keys, so the pilot tests the real flow.

## Circuits per round

| Round | Circuits | Verified in |
|---|---|---|
| 1 | `open`, `refresh`, `settle` | `request_open`; `refresh`, `refresh_delegated`; `settle` |
| 2 | `transact` (and the mandate side check if it exists by then) | payouts plan |

A circuit is frozen for a round by a git tag `ceremony-r<N>-freeze` on the commit whose r1cs hashes match
`zk/spec/build-hashes.json`. Any change to a frozen circuit means its phase 2 is redone.

## Reproducible build

The compiler, circomlib and snarkjs versions are pinned exactly in `zk/package.json` and the lockfile.
`zk/scripts/build-hashes.mjs` compiles every circuit for BLS12-381 and records the sha256 of each `.r1cs` and
`.wasm` in `zk/spec/build-hashes.json`. CI (`zk/test/build-hashes.test.mjs`) rebuilds and fails if any hash
differs. Contributors and the public verifier check that the r1cs they are given matches the committed hash.

## Phase 1

- Curve BLS12-381, 2^16 powers (enough for the largest round 1 circuit with headroom for `transact`).
- Contributions are chained with `snarkjs powersoftau contribute`, each verified with `powersoftau verify`
  before the next turn starts.
- Closed by a beacon (below), then `prepare phase2`.
- Published: every intermediate `.ptau`, its blake2b hash, the final file and its hash, and the transcript.
- `setup-dev.mjs` switches from its local 2^14 powers of tau to this file once it exists.

## Phase 2

- One chain per circuit, starting from `groth16 setup` on the committed r1cs and the phase 1 file.
- Each contributor contributes to every circuit in the round in one sitting.
- The coordinator runs `zkey verify` on each turn before accepting it, and publishes every `.zkey`.
- Closed by a beacon, then `zkey export verificationkey`.

## Beacon rule

The beacon is a drand mainnet round fixed in the round's announcement, at least 48 hours after the contribution
window closes. The coordinator cannot pick it late. The beacon input is the round's randomness, hashed with
2^10 iterations (`snarkjs zkey beacon <in> <out> <hex> 10`).

## Contributor rules

- Anyone may contribute during the window; the named outside contributors are invited ahead of time.
- Each contributor generates their own entropy, keeps nothing, and publishes the contribution hash that the
  page or Docker command prints, signed with a key or account they are known by.
- A contributor's turn is held for a fixed time; an expired turn goes to the next in the queue.
- Safety needs one honest contributor per circuit. The named outside contributors are how users can believe
  there was one.

## Transcript format

One JSON file per round, `ceremony/round-<N>/transcript.json`:

```json
{
  "round": 1,
  "freezeTag": "ceremony-r1-freeze",
  "buildHashes": "<sha256 of zk/spec/build-hashes.json>",
  "phase1": { "file": "ringside_bls12381_16.ptau", "blake2b": "..." },
  "circuits": {
    "open": {
      "contributions": [
        { "index": 1, "name": "...", "zkey": "open_0001.zkey", "blake2b": "...", "contributionHash": "...", "attestation": "<url>" }
      ],
      "beacon": { "drandRound": 0, "randomness": "...", "iterationsExp": 10 },
      "final": { "zkey": "open_final.zkey", "blake2b": "...", "vkeySha256": "..." }
    }
  }
}
```

## What gets published

- The transcript, every `.ptau` and `.zkey`, and their hashes, in a public bucket for at least the life of the
  program.
- Each contributor's note and hash.
- A verifier script anyone can run that rebuilds the r1cs, checks phase 1, every contribution and the beacon,
  exports the keys and compares them byte for byte with `vk.rs`.

## Landing the keys

- `vk.rs` records the ceremony name and the final zkey hashes; the mainnet build refuses DEV keys.
- The page loads prover files named by their hash and checks the hash before proving, so a browser cannot
  keep a stale file after keys change.
- Proofs made with old keys stop verifying after a key change, including the watchtower's pre-made ladder
  proofs; ladders are rebuilt with each key landing.

## Order

1. This spec. 2. Pinned build and committed hashes. 3. Key hygiene. 4. Public phase 1. 5. Coordinator,
contribution page and Docker command, public verifier. 6. Dress rehearsal on devnet (5 to 8 friendly
contributors). 7. Round 1 after the outside circuit review. 8. Land round 1 keys. 9. Round 2 after `transact`
is reviewed.
