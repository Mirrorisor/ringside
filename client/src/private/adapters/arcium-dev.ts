/**
 * DEV/DEVNET adapter over Arcium's client: @arcium-hq/client 0.16.0 (same version as the liqcheck spike), called exactly as its own
 * client code does. We add no scheme of our own here.
 *
 * LICENSE / LOADING: @arcium-hq/client is GPL-3.0-only, so it is a devDependency and this file is the ONLY importer of it. It is reached
 * only through the dynamic import in ../loader.ts, from the private page (app/private.html), which is built only with
 * VITE_PRIVATE_MARKET=1 (a devnet/localnet dev build, never deployed). It must never reach a shipped bundle: client/scripts/check-no-gpl.mjs
 * (CI step "no GPL in shipped bundles") builds the shipped bundles and fails if the package, or any GPL package, is in them or in the
 * production dependency tree. It will be replaced by the permissively licensed client (see ../cipher.ts).
 */
import { RescueCipher, x25519 } from "@arcium-hq/client";
import { CIPHER_INTERFACE_VERSION, deriveKeypair, randomBytes, sealed, type PrivateCipher, type Sealed, type X25519Keypair } from "../cipher.js";

export class ArciumDevCipher implements PrivateCipher {
  readonly version = CIPHER_INTERFACE_VERSION;
  readonly adapter = "arcium-dev";
  readonly scheme = "arcium-rescue-x25519" as const;
  readonly real = true;
  randomKeypair(): X25519Keypair { const secretKey = x25519.utils.randomSecretKey(); return { secretKey, publicKey: x25519.getPublicKey(secretKey) }; }
  publicKeyFor(secretKey: Uint8Array): Uint8Array { return x25519.getPublicKey(secretKey); }
  deriveKey(root: Uint8Array, salt: Uint8Array, info: string) { return deriveKeypair(this, root, salt, info); }
  private rescue(mySecret: Uint8Array, peerPublic: Uint8Array) {
    if (peerPublic.length !== 32) throw new Error("x25519 public key must be 32 bytes");
    return new RescueCipher(x25519.getSharedSecret(mySecret, peerPublic));
  }
  encrypt(fields: readonly bigint[], mySecret: Uint8Array, peerPublic: Uint8Array, nonce = randomBytes(16)): Sealed {
    return sealed(this.scheme, this.rescue(mySecret, peerPublic).encrypt([...fields], nonce), nonce);
  }
  decrypt(ct: { ciphertexts: number[][]; nonce: Uint8Array }, mySecret: Uint8Array, peerPublic: Uint8Array): bigint[] {
    return this.rescue(mySecret, peerPublic).decrypt(ct.ciphertexts, ct.nonce);
  }
}
