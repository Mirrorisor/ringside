# Clean-room record for @ringside/crypto

**Purpose.** Replace `@arcium-hq/client` (GPL-3.0-only) for client-side encryption with an Apache-2.0
implementation that produces byte-identical output, without deriving any code from the GPL library.

**Who and when.** Written by Grok Bot (an AI agent working for the Ringside owner) on Wednesday 9 Dec 2026,
about 07:42–08:15 AWST (UTC+8). Commits are authored as Mirrorisor at the owner's request.

**Not legal advice.** This file records the process so counsel can judge it. It is not a legal opinion.

## Rules followed

1. No source of `@arcium-hq/client` was opened, read, grepped, diffed or copied in any form: npm tarball,
   `node_modules/@arcium-hq/client` (on this machine that includes `/workspace/ringside-arcium`), GitHub,
   source maps, bundled `dist` JS, or `.d.ts` files. Its type information came only from the public
   API reference website.
2. The GPL library ran only as a separate black-box tool, in a scratch directory outside the repository,
   to produce input/output data (see `test/vectors/README.md`). That directory, the driver script and the
   library's `node_modules` are not committed. The package does not depend on the library in any way
   (`npm run license-scan`).
3. Wherever the public material was silent, the gap was filled by trying candidate constructions from
   the papers until black-box outputs matched. Those choices are listed under "Inferred decisions" below.

## Sources

| # | Source | URL | Accessed (AWST) | What was taken |
|---|---|---|---|---|
| 1 | Arcium docs, Encryption overview | https://docs.arcium.com/developers/encryption (read from a local copy of https://docs.arcium.com/llms-full.txt saved 9 Dec 2026 06:09, plus a web search on 9 Dec 2026) | 9 Dec 2026 ~07:45 | p = 2^255-19; Rescue cipher in CTR mode with m = 5 at 128-bit security and 10 rounds; counters `[nonce, i, 0, 0, 0]` with a 16-byte nonce; key = Rescue-Prime hash of the X25519 shared secret "as in NIST SP 800-56C Section 4 Option 1"; hash rate 7, capacity 5, 5 output elements at 256-bit security; MXE outputs use nonce + 1. |
| 2 | Arcium docs, JS client encryption and Hello World pages | https://docs.arcium.com/developers/js-client-library/encryption , https://docs.arcium.com/developers/hello-world | 9 Dec 2026 ~07:47 | Public usage pattern: `new RescueCipher(sharedSecret)`, `encrypt(bigint[], nonce) -> [u8;32][]`, on-chain argument order (ciphertexts, pubkey, nonce as u128 via `deserializeLE`). |
| 3 | Arcium docs, Arcis types / primitives / input-output | https://docs.arcium.com/developers/arcis/types , /primitives , /input-output | 9 Dec 2026 ~07:50 | One field element per scalar; signed values wrap mod p (`from_i8(-1)` = p-1); floats are fixed-point (not implemented here). |
| 4 | Arcium TS SDK API reference | https://ts.arcium.com/api/client and the pages for `RescueCipher`, `RescueDesc`, `RescuePrimeHash`, `CSplRescueCipher`, `serializeLE`, `deserializeLE`, `CURVE25519_BASE_FIELD`, `FpField`, `FieldInfo`, `createPacker` | 9 Dec 2026 ~07:48–07:52 | Public signatures and doc strings: the constructor derives the key with RescuePrimeHash; round constants are "sampled using SHAKE256"; the hash pads per Algorithm 2 of 2020/1143; names of the public properties (`alpha`, `alphaInverse`, `m`, `nRounds`, `mdsMat`, `roundKeys`, `mode`); length errors. |
| 5 | Aly, Ashur, Ben-Sasson, Dhooghe, Szepieniec, "Design of Symmetric-Key Primitives for Advanced Cryptographic Protocols" (Rescue) | https://eprint.iacr.org/2019/426 ; ToSC https://tosc.iacr.org/index.php/ToSC/article/view/8695 | Download attempt 9 Dec 2026 ~07:55 got a Cloudflare challenge / HTTP 403; the published algorithm was applied from the author's prior knowledge of the paper | Rescue round structure (an x^(1/α) half-round, then an x^α half-round, each followed by MDS and key addition), key schedule K_0 = key + c_0, K_r = M·σ(K_{r-1}) + c_r, constants from an affine recurrence c_r = A·c_{r-1} + b. |
| 6 | Szepieniec, Ashur, Dhooghe, "Rescue-Prime: a Standard Specification (SoK)" | https://eprint.iacr.org/2020/1143 | Same as 5 (download blocked; applied from prior knowledge) | Rescue-Prime permutation (α half-round first), seed string `Rescue-XLIX(p,m,capacity,security_level)`, round-count formula, sponge with padding (append 1, then zeros). |
| 7 | RFC 7748 (X25519) | https://www.rfc-editor.org/rfc/rfc7748 | general reference | X25519 and rejecting an all-zero shared secret (Section 6.1). Implemented by `@noble/curves`. |
| 8 | NIST SP 800-38A §6.5 (CTR); SP 800-56C Rev. 2 §4 Option 1; FIPS 203 (ML-KEM) | https://nvlpubs.nist.gov/nistpubs/Legacy/SP/nistspecialpublication800-38a.pdf ; https://nvlpubs.nist.gov/nistpubs/SpecialPublications/NIST.SP.800-56Cr2.pdf ; https://csrc.nist.gov/pubs/fips/203/final | general reference | CTR mode; the KDF shape H(counter ‖ Z ‖ FixedInfo); the ML-KEM-768 name and the role of the reserved v2 hook (nothing implemented). |
| 9 | `@noble/curves` 2.4.0, `@noble/hashes` 2.4.0 (MIT) | https://github.com/paulmillr/noble-curves , https://github.com/paulmillr/noble-hashes | 9 Dec 2026 | Used as dependencies: X25519 and SHAKE256. |

## Black-box experiments (process)

Every observation came from running `@arcium-hq/client@0.16.0` on inputs we chose and reading what it
returned. Calls used:

- `x25519.getPublicKey`, `x25519.getSharedSecret`, `new RescueCipher(ss).encrypt/decrypt`, and
  `new RescuePrimeHash(CURVE25519_BASE_FIELD).digest`. All of these are documented.
- The documented properties of `RescuePrimeHash.desc` (`alpha`, `alphaInverse`, `m`, `nRounds`,
  `roundKeys`, `mdsMat`, `mode`), read at runtime as data.
- `new RescueDesc(CURVE25519_BASE_FIELD, mode)` with a cipher mode, then reading `nRounds`, `roundKeys`
  and `mdsMat`, and calling the documented `permute()` once.

**Disclosure on API scope.** The `RescueMode` type and the internals of the `Matrix` type are not on
the API site. Two things went beyond the documented surface:
- The cipher-mode object `{ kind: 'cipher', key: [...] }` was guessed by analogy with the hash
  desc's observed `mode` value, `{ kind: 'hash', m: 12, capacity: 5 }`.
- Matrix values were read through their runtime `.data` field. One chosen input to `permute()` was
  made by overwriting `.data` on a throwaway matrix.

No library source was viewed to do any of this. Error messages from invalid inputs (length and range
checks) were observed and mirrored only as behaviour.

## Inferred decisions (from black-box behaviour, not from any source code)

| Decision | How it was established |
|---|---|
| Field elements are sampled from SHAKE256 as **48-byte little-endian chunks reduced mod p** | Tried 30–49-byte chunks in both byte orders against the observed hash round constants. Only 48-byte little-endian matched. |
| **MDS matrix M[i][j] = 1/(i+j+2)** (a Cauchy matrix), for both m = 5 and m = 12 | Inverted the observed `mdsMat` entries and got the integers i+j+2. A Vandermonde-echelon construction (the Rescue-Prime reference) did **not** match. |
| Hash permutation: Rescue-Prime with 8 rounds (formula from source 6), seed `Rescue-XLIX(p,12,5,256)`, 2·12·8 constants, a zero initial round constant, α half-round first | Observed `roundKeys[0]` = 0, and `roundKeys[1..16]` equal to the SHAKE stream. Digests of 0-, 1-, 2-, 7-, 8-, 14- and 32-element messages matched. |
| Cipher: Rescue with 10 rounds, **x^(1/α) half-round first** in both the key schedule and encryption | Key schedule checked against `roundKeys` for keys 0 and [1..5]. The other order did not match. Block encryption checked with `permute()`. |
| Cipher round constants: SHAKE256 seed **"encrypt everything, compute anything"**, sampled as a 5×5 matrix A (row-major), then c_0, then b; c_r = A·c_{r-1} + b for r = 1..20 | Showed the recurrence was affine by solving a linear system on the 21 derived constants. Then searched candidate seed strings for A, b and c_0. The seed is the one the Rescue authors' public reference implementation uses, recalled from general knowledge. It was confirmed only by matching. |
| **KDF message = [1, Z, 5]**, where Z = little-endian(shared secret) mod p, hashed with the Rescue-Prime sponge; key = the 5 output elements | The shared secrets p and 0 gave identical output, so Z is reduced mod p. 2^255 differed, so there is no top-bit masking. A search over SP 800-56C "counter ‖ Z ‖ FixedInfo" framings found counter = 1 and FixedInfo = [5] (plausibly the output length L). |
| CTR: block i = E_K([nonce_LE_u128, i, 0, 0, 0]); element j uses block ⌊j/5⌋, lane j mod 5; c = m + KS mod p; ciphertext = 32-byte little-endian | Matched 10-element outputs (two blocks) and multiple nonces, and checked that the scheme is additive (encrypt(1) = encrypt(0) + 1). |
| Decryption of non-canonical ciphertext (>= p): the reference returns c − KS (+p if negative) without reducing further | Observed with all-0xff and random 32-byte inputs. This is mirrored only in the `'arcium-compat'` mode and the `RescueCipher` compat class. The default rejects such input. |
| Plaintexts outside [0, p), nonces that are not 16 bytes, and secrets that are not 32 bytes are rejected | Observed as thrown errors. Our implementation throws too, with its own messages. |
| Signed-integer encoding wraps mod p | From docs source 3 (not black-box tested; the client has no documented scalar encoder). |
| Not resolved / not implemented | Float (fixed-point) and `Pack<T>` encodings; the `{lo, hi}` Solana-pubkey layout; `CSplRescueCipher` and the AES ciphers; behaviour of the MXE's nonce + 1 at 2^128 − 1 (we throw on overflow). |

## Contamination disclosure

Earlier the same day, another run of this same bot (Grok Bot) wrote a cryptography review,
`/workspace/ringside-team/crypto/REVIEW.md`. It records that it **read Arcium 0.16.0 Rust crate source**
under `~/.cargo/registry`: `arcis-0.16.0`, `arcis-compiler-0.16.0` and `arcium-anchor-0.16.0`. Its
citations include `arcis-compiler-0.16.0/src/utils/crypto/key.rs`, `traits.rs`,
`core/actually_used_field.rs`, `key_recovery/*.rs`, `arcis-0.16.0/src/enc.rs` and
`standard_library/crypto.rs`. Those compiler crates may contain Rescue/MPC implementation details.
The review also states that it did **not** review the `@arcium-hq/client` JS implementation of RescueCipher.

For this package, REVIEW.md was opened only to list which Arcium sources it cites. None of those Rust
crates was opened, and no implementation detail was taken from the review. Even so, the authoring
"team" (the same bot identity) had earlier exposure to Arcium **compiler** (not client) source, and
that is disclosed here. For a stricter clean room, a separate reviewer who never saw the Arcium code
can re-derive the inferred decisions above from sources 1–6 plus the committed vectors. Every inferred
item can be checked with only the vectors.
