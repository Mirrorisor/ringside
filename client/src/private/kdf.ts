/**
 * Key derivation: HKDF-SHA256 (RFC 5869) through WebCrypto. Standard primitive, no cipher code, shared by every adapter so the
 * derived secret is identical whichever cipher is plugged in. No DOM.
 */
export async function hkdfSha256(ikm: Uint8Array, salt: Uint8Array, info: string, bytes = 32): Promise<Uint8Array> {
  const k = await globalThis.crypto.subtle.importKey("raw", Uint8Array.from(ikm), "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await globalThis.crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: Uint8Array.from(salt), info: Uint8Array.from(new TextEncoder().encode(info)) }, k, bytes * 8));
}
