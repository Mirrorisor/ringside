/**
 * REAL Arcium encryption: @arcium-hq/client 0.16.0 (same version as the liqcheck spike), RescueCipher over the
 * Curve25519 base field with an x25519 shared secret. No scheme of our own: we call Arcium's primitives exactly
 * as the spike's bench client does.
 *
 * License note: @arcium-hq/client is GPL-3.0-only. Bundling it into the served app has licensing consequences;
 * flagged for the lead before this ships beyond devnet.
 */
import { RescueCipher, x25519 } from "@arcium-hq/client";
import { encodePosition, decodePosition, type PositionPlaintext } from "./fields.js";
import { randomBytes, leToBigInt, type EncryptedOrder, type OrderCipher, type X25519Keypair } from "./cipher.js";

export class ArciumOrderCipher implements OrderCipher {
  readonly scheme = "arcium-rescue-x25519" as const;
  readonly real = true;
  randomKeypair(): X25519Keypair {
    const secretKey = x25519.utils.randomSecretKey();
    return { secretKey, publicKey: x25519.getPublicKey(secretKey) };
  }
  publicKeyFor(secretKey: Uint8Array): Uint8Array { return x25519.getPublicKey(secretKey); }
  private cipher(mxePublicKey: Uint8Array, client: X25519Keypair) {
    if (mxePublicKey.length !== 32) throw new Error("MXE x25519 public key must be 32 bytes");
    return new RescueCipher(x25519.getSharedSecret(client.secretKey, mxePublicKey));
  }
  encryptPosition(p: PositionPlaintext, mxePublicKey: Uint8Array, client: X25519Keypair, nonce = randomBytes(16)): EncryptedOrder {
    const ciphertexts = this.cipher(mxePublicKey, client).encrypt(encodePosition(p), nonce);
    return { scheme: this.scheme, ciphertexts, clientPubkey: client.publicKey, nonce, nonceU128: leToBigInt(nonce) };
  }
  decryptPosition(ct: { ciphertexts: number[][]; nonce: Uint8Array }, mxePublicKey: Uint8Array, client: X25519Keypair): PositionPlaintext {
    return decodePosition(this.cipher(mxePublicKey, client).decrypt(ct.ciphertexts, ct.nonce));
  }
}

/** The MXE side of the same exchange, for the in-memory stub cluster and tests (mxeSecret never leaves the stub). */
export function arciumMxeDecrypt(ct: { ciphertexts: number[][]; nonce: Uint8Array; clientPubkey: Uint8Array }, mxeSecret: Uint8Array): PositionPlaintext {
  return decodePosition(new RescueCipher(x25519.getSharedSecret(mxeSecret, ct.clientPubkey)).decrypt(ct.ciphertexts, ct.nonce));
}
