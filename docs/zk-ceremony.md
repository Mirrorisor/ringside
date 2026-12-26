# ZK setup ceremony: spec

Status: no ceremony has run. The keys in `programs/ringside_zk_perps/src/vk.rs` are still the DEV
single-contributor keys from `zk/scripts/setup-dev.mjs` and must not reach mainnet. In the repository so far: the
pinned build with committed hashes, and the checks that guard the switch to ceremony keys (below). The coordinator,
the contribution page, the public verifier and the phase 1 file do not exist yet.

This spec fixes the rules before the ceremony tooling is written, so that contributors, reviewers and the outside audit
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

`zk/spec/vkey-provenance.json` records, for each committed verifying key, the r1cs it was made for.
`zk/scripts/check-vk.mjs` (run by `npm test`) fails when that r1cs is no longer the one in `build-hashes.json`, so a
circuit cannot change while its old key stays. The record is written by `setup-dev.mjs` and by the ceremony export;
it is a statement, not a proof. Only `zkey verify` on the ceremony files proves it.

The circuits today, including the Poseidon domain tags (`zk/spec/domains.json`). These are the r1cs contributors
would be asked to sign for; `build-hashes.json` is what CI checks, so update this table with it.

| Circuit | Constraints | r1cs sha256 |
|---|---|---|
| `open` | 5,635 | `028cc5b9bce81d3b3cf5135b8b97394b34441299adc100956c65d9bcdd2e274c` |
| `refresh` | 3,365 | `d27750e745ee1cda8b1ddfabae096ac4122a679116358ad0cd7d4240a0b95c4c` |
| `settle` | 2,216 | `18fbfc8f76c5463f654bbd56e60a6127bf6b6011a27c667514254b49b6e74a79` |

## Phase 1

- Curve BLS12-381, 2^16 powers (65,536; the largest round 1 circuit has 5,635 constraints, which leaves headroom
  for `transact`).
- Contributions are chained with `snarkjs powersoftau contribute`, each verified with `powersoftau verify`
  before the next turn starts.
- Closed by a beacon (below), then `prepare phase2`.
- Published: every intermediate `.ptau`, its blake2b hash, the final file and its hash, and the transcript.
- `setup-dev.mjs` is not part of the ceremony. It keeps its own local 2^14 powers of tau, makes development keys
  only, and refuses to run once ceremony keys or a manifest are in the repository.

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

## The manifest and the switch to ceremony keys

`zk/spec/ceremony-manifest.json` is the part of the transcript that the export reads. It is committed, together
with the round's verifying keys in `zk/spec/vkeys/`, before the export runs.

```json
{
  "round": 1,
  "phase1": { "file": "ringside_bls12381_16.ptau", "blake2b": "<128 hex>" },
  "circuits": {
    "open": {
      "r1cs": "<sha256, as in build-hashes.json>",
      "beacon": { "drandRound": 1, "randomness": "<64 hex>", "iterationsExp": 10 },
      "final": { "zkey": "open_final.zkey", "blake2b": "<128 hex>", "vkeySha256": "<key hash>" }
    }
  }
}
```

`refresh` and `settle` have entries of the same shape. The key hash is the sha256 of the key bytes as the program
carries them (`vkeyHash` in `zk/scripts/vk-common.mjs`), not of the JSON file.

```
cd zk && node scripts/new-proof-version.mjs "ceremony round <N> keys"
git add spec/proof-versions.json && git commit      # with the manifest and vkeys, if they are not committed yet
node scripts/export-vk.mjs --ceremony <folder with the phase 1 file and the final zkeys>
cd .. && ( . scripts/sbf-common.sh && sbf_anchor idl build -p ringside_zk_perps -o target/idl/ringside_zk_perps.json -- --features devnet )   # regenerate the IDL
git add target/idl/ringside_zk_perps.json && git commit                # with vk.rs
```

Regenerate and commit the IDL after every export: it names the proof version and key fingerprint that the page and keeper
compare positions with, `sbf_build` does not write it, and the pilot page build fails while it differs from `vk.rs`.

The first command comes before every export of changed keys: it appends an entry to `zk/spec/proof-versions.json` for
the keys now in `zk/spec/vkeys`, and `export-vk.mjs` refuses keys that the last entry does not name. The entry's number
is `PROOF_VERSION` in `vk.rs`, which every position records when it is opened. After an upgrade to the new keys, a
position with another number or other keys cannot be refreshed or settled: its owner gets the collateral back
(`refund_outdated`), so drain first. The export needs `proof-versions.json` committed. The list
is append-only.

The export writes `VK_IS_DEV = false` only if all of this holds:

- the manifest, `build-hashes.json`, `dev-vkeys.json` and `proof-versions.json` are committed as they stand;
- the phase 1 file has the manifest's hash, passes `powersoftau verify` and carries no development contribution;
- each circuit, compiled from the checkout, has the r1cs hash in both the manifest and `build-hashes.json`;
- each final zkey has the manifest's hash and passes `zkey verify` against that r1cs and the phase 1 file;
- the last contribution to each zkey is the beacon the manifest names, at least one contribution comes before it,
  and none carries the development setup's label;
- each committed vkey is the one exported from its final zkey, has the manifest's key hash and is not listed in
  `zk/spec/dev-vkeys.json`.

It then rewrites `vk.rs` and `vkey-provenance.json`. CI cannot hold the large files, so `check-vk.mjs` repeats what
it can from the repository: with `VK_IS_DEV = false` the manifest must exist, name the keys in `vk.rs` and the
committed circuit hashes, and name no development key.

These checks do not count contributors, check drand, or check signatures and attestations. Those belong to the
public verifier and to review of the manifest and transcript.

## What gets published

- The transcript, every `.ptau` and `.zkey`, and their hashes, in a public bucket for at least the life of the
  program.
- Each contributor's note and hash.
- A verifier script anyone can run that rebuilds the r1cs, checks phase 1, every contribution and the beacon,
  exports the keys and compares them byte for byte with `vk.rs`.

## Landing the keys

- The export above writes `vk.rs` with the new proof version; the final zkey hashes are in the committed manifest. A non-devnet build of the
  program refuses DEV keys.
- To build: the page loads prover files named by their hash and checks the hash before proving, so a browser cannot
  keep a stale file after keys change.
- Proofs made with old keys stop verifying after a key change, including the watchtower's pre-made ladder
  proofs; ladders are rebuilt with each key landing.

## Order

1. This spec. 2. Pinned build and committed hashes. 3. Key hygiene. 4. Public phase 1. 5. Coordinator,
contribution page and Docker command, public verifier. 6. Dress rehearsal on devnet (5 to 8 friendly
contributors). 7. Round 1 after the outside circuit review. 8. Land round 1 keys. 9. Round 2 after `transact`
is reviewed.
