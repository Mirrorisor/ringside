/**
 * RSA blind signatures, RFC 9474, variant RSABSSA-SHA384-PSS-Deterministic:
 * EMSA-PSS with SHA-384, MGF1-SHA-384 and a 48-byte random salt, and no
 * message randomizer ("Deterministic" means the message is signed as is).
 * The same construction as Privacy Pass token type 2 (RFC 9578).
 *
 * The signer's private operation is Node's raw RSA (privateDecrypt with no
 * padding), so the private key stays a KeyObject and never becomes a bigint
 * here. Finished signatures are ordinary RSASSA-PSS signatures, checked with
 * Node's own verifier.
 */
import {
  constants,
  createHash,
  createPublicKey,
  privateDecrypt,
  publicEncrypt,
  randomBytes,
  verify as rsaVerify,
  type KeyObject,
} from "node:crypto";

const HASH = "sha384";
const H_LEN = 48;
const S_LEN = 48;

export class BlindRsaError extends Error {}

const os2ip = (b: Uint8Array) => BigInt("0x" + (Buffer.from(b).toString("hex") || "0"));
function i2osp(x: bigint, len: number): Buffer {
  const hex = x.toString(16).padStart(len * 2, "0");
  if (hex.length > len * 2) throw new BlindRsaError("integer too large");
  return Buffer.from(hex, "hex");
}
function modPow(b: bigint, e: bigint, m: bigint): bigint {
  let r = 1n;
  b %= m;
  while (e > 0n) {
    if (e & 1n) r = (r * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return r;
}
function modInv(a: bigint, m: bigint): bigint | null {
  let [r0, r1] = [((a % m) + m) % m, m];
  let [s0, s1] = [1n, 0n];
  while (r1 !== 0n) {
    const q = r0 / r1;
    [r0, r1] = [r1, r0 - q * r1];
    [s0, s1] = [s1, s0 - q * s1];
  }
  return r0 === 1n ? ((s0 % m) + m) % m : null;
}

/** The public numbers of an RSA public key. */
export function publicNumbers(pub: KeyObject): { n: bigint; e: bigint; bits: number; k: number } {
  const jwk = pub.export({ format: "jwk" }) as { n?: string; e?: string; kty?: string };
  if (jwk.kty !== "RSA" || !jwk.n || !jwk.e) throw new BlindRsaError("not an RSA public key");
  const n = os2ip(Buffer.from(jwk.n, "base64url"));
  const e = os2ip(Buffer.from(jwk.e, "base64url"));
  const bits = n.toString(2).length;
  return { n, e, bits, k: Math.ceil(bits / 8) };
}

function mgf1(seed: Buffer, len: number): Buffer {
  const out: Buffer[] = [];
  for (let c = 0; out.length * H_LEN < len; c++) {
    const ctr = Buffer.alloc(4);
    ctr.writeUInt32BE(c);
    out.push(createHash(HASH).update(seed).update(ctr).digest());
  }
  return Buffer.concat(out).subarray(0, len);
}

/** EMSA-PSS-ENCODE (RFC 8017 section 9.1.1) with SHA-384 and a 48-byte salt. */
export function emsaPssEncode(msg: Uint8Array, emBits: number, salt: Uint8Array = randomBytes(S_LEN)): Buffer {
  const emLen = Math.ceil(emBits / 8);
  if (salt.length !== S_LEN) throw new BlindRsaError("salt must be 48 bytes");
  if (emLen < H_LEN + S_LEN + 2) throw new BlindRsaError("encoding error");
  const mHash = createHash(HASH).update(msg).digest();
  const h = createHash(HASH).update(Buffer.alloc(8)).update(mHash).update(salt).digest();
  const db = Buffer.concat([Buffer.alloc(emLen - S_LEN - H_LEN - 2), Buffer.from([1]), Buffer.from(salt)]);
  const mask = mgf1(h, emLen - H_LEN - 1);
  for (let i = 0; i < db.length; i++) db[i] ^= mask[i];
  db[0] &= 0xff >> (8 * emLen - emBits);
  return Buffer.concat([db, h, Buffer.from([0xbc])]);
}

/** Checks a finished signature: an ordinary RSASSA-PSS-SHA384 signature with a 48-byte salt. */
export function verifySignature(pub: KeyObject, msg: Uint8Array, sig: Uint8Array): boolean {
  try {
    return rsaVerify(HASH, msg, { key: pub, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: S_LEN }, sig);
  } catch {
    return false;
  }
}

/** Client side, RFC 9474 Blind: the blinded message to send and the inverse to keep. */
export function blind(pub: KeyObject, msg: Uint8Array, opts: { salt?: Uint8Array; r?: bigint } = {}): { blinded: Buffer; inv: bigint } {
  const { n, e, bits, k } = publicNumbers(pub);
  const encoded = emsaPssEncode(msg, bits - 1, opts.salt);
  const m = os2ip(encoded);
  if (modInv(m, n) === null) throw new BlindRsaError("invalid input");
  for (let tries = 0; tries < 16; tries++) {
    const r = opts.r ?? os2ip(randomBytes(k + 16)) % n;
    const inv = r > 1n ? modInv(r, n) : null;
    if (inv === null) {
      if (opts.r !== undefined) throw new BlindRsaError("invalid blind");
      continue;
    }
    const x = modPow(r, e, n);
    return { blinded: i2osp((m * x) % n, k), inv };
  }
  throw new BlindRsaError("could not pick a blind");
}

/** Server side, RFC 9474 BlindSign: raw RSA on the blinded message, checked before it is returned. */
export function blindSign(priv: KeyObject, blinded: Uint8Array): Buffer {
  const pub = createPublicKey(priv);
  const { n, k } = publicNumbers(pub);
  if (blinded.length !== k) throw new BlindRsaError("unexpected input size");
  const m = os2ip(blinded);
  if (m === 0n || m >= n) throw new BlindRsaError("invalid message length");
  const s = privateDecrypt({ key: priv, padding: constants.RSA_NO_PADDING }, Buffer.from(blinded));
  // RFC 9474: check s^e = m, so a fault in the private operation can't leak the key.
  const back = publicEncrypt({ key: pub, padding: constants.RSA_NO_PADDING }, s);
  if (!back.equals(Buffer.from(blinded))) throw new BlindRsaError("signing failure");
  return s;
}

/** Client side, RFC 9474 Finalize: unblind and check the signature. */
export function finalize(pub: KeyObject, msg: Uint8Array, blindSig: Uint8Array, inv: bigint): Buffer {
  const { n, k } = publicNumbers(pub);
  if (blindSig.length !== k) throw new BlindRsaError("unexpected input size");
  const z = os2ip(blindSig);
  if (z >= n) throw new BlindRsaError("invalid signature");
  const sig = i2osp((z * inv) % n, k);
  if (!verifySignature(pub, msg, sig)) throw new BlindRsaError("invalid signature");
  return sig;
}
