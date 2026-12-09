# @ringside/crypto

Client-side encryption for Arcium `Enc<Shared, T>` inputs: X25519 key agreement, a Rescue-Prime
key derivation, and the Rescue block cipher in counter mode over F_p with p = 2^255 - 19.
Its output is byte-identical to `@arcium-hq/client@0.16.0` on 121 black-box test vectors.

- License: **Apache-2.0** (see `LICENSE`). Runtime dependencies: `@noble/curves` and `@noble/hashes` (MIT).
  It has no GPL dependency of any kind, dev or optional (`npm run license-scan`).
- Clean-room: written from Arcium's public docs, the Rescue/Rescue-Prime papers and black-box vectors.
  It was never derived from the GPL library's source. See `CLEANROOM.md`.

## Scope

This package replaces **only the encryption part** of `@arcium-hq/client`: `RescueCipher`, `x25519`,
`serializeLE` and `deserializeLE`. It does not provide the account/PDA helpers (`getMXEPublicKey`,
`getMXEAccAddress`, `getCompDefAccOffset`, `awaitComputationFinalization`, ...), `createPacker`,
the AES ciphers, or `CSplRescueCipher`. Removing the GPL library completely still means replacing
those helpers too.

## API

```ts
// Keys (X25519, RFC 7748, via @noble/curves)
generateKeyPair(): { secretKey: Uint8Array; publicKey: Uint8Array }
getPublicKey(secretKey: Uint8Array): Uint8Array
getSharedSecret(secretKey: Uint8Array, peerPublicKey: Uint8Array): Uint8Array   // rejects all-zero (low-order) results
randomNonce(): Uint8Array                                                       // 16 bytes, CSPRNG

// High level (recommended)
sealV1(opts: {
  mxePublicKey: Uint8Array;
  plaintext: readonly bigint[];     // field elements, see toField
  nonce?: Uint8Array;               // default: random 16 bytes
  clientSecretKey?: Uint8Array;     // default: a fresh ephemeral key per call
  keepSecretKey?: boolean;          // default false: the ephemeral key is wiped
}): SealedV1                        // { version: 1, clientPublicKey, nonce, ciphertexts: Uint8Array[], clientSecretKey? }
toArciumArgs(sealed): { ciphertexts: number[][]; publicKey: number[]; nonce: bigint }  // raw mode: exactly what the program takes
openV1(opts: { mxePublicKey; clientSecretKey; nonce; ciphertexts: Uint8Array[] }): bigint[]
nextNonce(nonce: Uint8Array): Uint8Array      // nonce + 1 (LE); MXE outputs to the client use it
nonceToU128(nonce: Uint8Array): bigint
encodeEnvelope(sealed): Uint8Array            // versioned v1 envelope for off-chain storage and transport
decodeEnvelope(bytes: Uint8Array): SealedV1   // rejects v2 (reserved) and unknown versions

// Field encoding (one element per scalar; signed values wrap mod p, as the Arcis docs describe)
toField.u8 | u16 | u32 | u64 | u128 | i8 | i16 | i32 | i64 | i128 (v: number | bigint): bigint
toField.bool(b: boolean): bigint;  toField.field(v): bigint
fromField.<same>(f: bigint)        // range-checked; throws instead of truncating silently

// Low level
new RescueCtr(sharedSecret: Uint8Array)
  .encrypt(plaintext: bigint[], nonce: Uint8Array): Uint8Array[]      // 32-byte LE per element
  .decrypt(ct: Uint8Array[], nonce, { nonCanonical?: 'reject' | 'reduce' | 'arcium-compat' }): bigint[]
  .dispose(): void                                                    // best-effort key erasure
deriveRescueKey(sharedSecret): bigint[]       // 5 field elements
rescuePrimeHash(message: bigint[]): bigint[]  // rate 7, capacity 5, 5 output elements

// Drop-in shapes matching the documented @arcium-hq/client API
new RescueCipher(sharedSecret).encrypt(bigint[], nonce): number[][]
new RescueCipher(sharedSecret).decrypt(number[][], nonce): bigint[]
serializeLE(val: bigint, len: number): Uint8Array;  deserializeLE(bytes: Uint8Array): bigint

// Reserved v2 hook (interface only, NOT implemented, no PQ security claimed)
interface HybridKemV2 { suite: 0x02; encapsulate(pk); decapsulate(sk, ct) }
sealV2(...): never   // always throws UnsupportedEnvelopeError
```

### Switching over

Before (GPL):

```ts
import { RescueCipher, x25519, deserializeLE } from '@arcium-hq/client';
const privateKey = x25519.utils.randomSecretKey();
const publicKey = x25519.getPublicKey(privateKey);
const cipher = new RescueCipher(x25519.getSharedSecret(privateKey, mxePublicKey));
const nonce = randomBytes(16);
const ciphertext = cipher.encrypt([collateral, size], nonce);
await program.methods.openPosition(offset, Array.from(ciphertext[0]), Array.from(ciphertext[1]),
  Array.from(publicKey), new anchor.BN(deserializeLE(nonce).toString())) ...
```

After:

```ts
import { sealV1, toArciumArgs, toField, openV1, nextNonce } from '@ringside/crypto';

const sealed = sealV1({
  mxePublicKey,                                        // still fetched from the MXE account
  plaintext: [toField.u64(collateral), toField.u64(size), toField.bool(isLong)],
  keepSecretKey: true,                                 // only if you need to read MXE outputs back
});
const { ciphertexts, publicKey, nonce } = toArciumArgs(sealed);
await program.methods
  .openPosition(offset, ciphertexts[0], ciphertexts[1], ciphertexts[2], publicKey, new anchor.BN(nonce.toString()))
  ...;

// Reading an Enc<Shared, T> output (encrypted by the MXE under nonce + 1):
const [result] = openV1({ mxePublicKey, clientSecretKey: sealed.clientSecretKey!, nonce: nextNonce(sealed.nonce),
  ciphertexts: [Uint8Array.from(event.result)] });
```

If you want minimal changes, `import { RescueCipher, deserializeLE } from '@ringside/crypto'` keeps
the same call shapes. Create the X25519 keys with `generateKeyPair()` / `getSharedSecret()`.

## Security notes (read before use)

- **No authentication.** Rescue-CTR as Arcium uses it has no MAC. A wrong key or nonce decrypts to
  garbage without an error, and ciphertexts are additively malleable (c + d decrypts to m + d).
  Bind inputs to their owner and use each one once in the on-chain program (see the crypto review, H-1).
- **Never reuse a (key, nonce) pair.** `sealV1` uses a fresh ephemeral key and a random nonce by default.
  The MXE answers under `nonce + 1`, so don't pick sequential nonces under one key.
- **Not post-quantum.** X25519 falls to a large quantum computer. Ciphertexts posted on chain can be
  recorded now and decrypted later if the MXE's X25519 key is ever recovered. The v2 envelope is
  a reserved slot for a hybrid X25519 + ML-KEM-768 scheme. Nothing implements it, and Arcium does
  not accept it today. This package is **not** quantum-resistant.
- **Rescue is young.** It is an arithmetization-oriented cipher with less public cryptanalysis than AES.
  The cipher targets 128-bit security.
- **Field range.** Plaintexts must lie in [0, p). Use the `toField` helpers. Strict decryption rejects
  non-canonical ciphertexts (>= p). The `RescueCipher` compat class mirrors the reference client
  (`nonCanonical: 'arcium-compat'`).

### Constant-time caveats (honest version)

- JavaScript **BigInt arithmetic is not constant time**. Multiplication, `%` and comparisons take time that
  depends on operand values. The Rescue rounds, key schedule and field reductions here run on
  secret values with BigInt, so a local attacker who can time them precisely may learn something.
  Don't use this package where an adversary can take fine-grained timings of the process (shared
  hosts, untrusted co-tenants). In a browser handling one user's own inputs, the risk is low but
  not zero.
- What we do: no branches or early exits that depend on secret data in our code (loop shapes depend
  only on public lengths and exponents; S-box exponentiation uses public exponents). Validation
  collects all errors before throwing. Byte comparisons accumulate with OR and have no early exit.
  X25519 runs through `@noble/curves`, whose Montgomery ladder is written to be constant-time-minded
  (it has the same BigInt caveat).
- Zeroization is **best effort**. We overwrite shared-secret buffers, ephemeral secret keys and
  expanded round-key arrays (`dispose()`), but BigInts are immutable and the JS engine may keep copies.
  Treat process memory as sensitive.

## Development

```sh
npm ci
npm test              # tsc + node --test (vectors, roundtrip, negative and parameter tests)
npm run license-scan  # fails on anything not MIT/Apache-2.0/ISC/BSD or on any @arcium-hq package
```
