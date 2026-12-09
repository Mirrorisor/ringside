# Black-box test vectors

`arcium-client-0.16.0.json` holds 121 input/output vectors:
- 88 `encrypt` cases: X25519 keys, the shared secret, nonce, plaintext field elements and ciphertexts.
- 15 `sharedSecretEdges` cases: the cipher built directly from edge-case 32-byte secrets.
- 8 `decrypt` cases: chosen ciphertext bytes, including non-canonical values >= p.
- 10 `rescuePrimeHash` digests.

## How they were produced

1. In an isolated scratch directory outside this repository, `@arcium-hq/client@0.16.0` (GPL-3.0-only)
   was installed with npm. That directory and its `node_modules` are not committed. The library
   is not a dependency of this package.
2. A small driver script was written **from the public API reference only**
   (https://ts.arcium.com/api/client and the docs.arcium.com JS client pages). It called only
   documented entry points: `x25519.getPublicKey`, `x25519.getSharedSecret`,
   `new RescueCipher(sharedSecret).encrypt(...)` / `.decrypt(...)`, and
   `new RescuePrimeHash(CURVE25519_BASE_FIELD).digest(...)`.
3. All inputs were chosen by us: secret keys and nonces are SHA-256 of fixed labels
   (`ringside-vectors/<label>`), plus edge values: 0, 1, p-1, p-2, 2^64-1, 2^64, 2^128-1, 2^128,
   2^254, signed wrap values, arrays of length 0, 2, 4, 5, 6, 9, 10, 11, 16 and 25, and nonces of
   all-zero, all-0xff, 1, 2^127 and a0..af.
4. The driver wrote the outputs as JSON. Only that JSON file is committed. The driver and the
   library are not.

The secret keys in this file are **test-only values derived from public labels**, not real keys.
