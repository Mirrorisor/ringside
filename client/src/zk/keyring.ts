/**
 * Passkey-bound keys (v2): the keys library behind the keyring.
 *
 * Today every private key comes from one wallet signature over a fixed text (keys.ts, v1). In v2 the browser makes a random 32-byte root
 * secret R once per wallet, program and cluster. The circuits, positionSecret(), the salt (opening.ts) and the commitment do not change.
 *
 * v2 keys from R (HKDF-SHA256, salt = "ringside-zk-v2"):
 *   masterSecret = OS2IP(HKDF(R, "ringside-zk-v2/master", 64 bytes)) mod p   (64 bytes, so the reduction has no useful bias)
 *   memoKey      = HKDF(R, "ringside-zk-v2/memo", 32)
 *   viewSecret   = HKDF(R, "ringside-zk-v2/view", 32)
 *
 * The keyring (one per wallet, on chain) has two layers, the usual way to share one secret among several authenticators:
 *   a random 32-byte keyring key K, wrapped once per way in (a passkey, a recovery code or, optionally, a wallet signature), and
 *   one secret box holding R (and, while needed, the previous secret) under K.
 * So rotating R, or dropping the v1 seed once no old positions remain, rewrites only the secret box and needs just one way in. With R
 * sealed directly into every envelope it would need every way in at once (each device-bound passkey and the typed recovery code).
 *
 * Envelope (ENVELOPE_LEN = 105 bytes):
 *   kind (1) || id (32) || nonce (24) || XChaCha20-Poly1305(KEK, nonce, AAD_env, K) (32 + 16)
 *   kind: 1 passkey, 2 recovery code, 3 wallet signature (0 is never an envelope, so an empty slot cannot parse as one)
 *   id:   passkey = SHA-256(credential rawId), so unlock needs no credential list; recovery code and wallet = 32 zero bytes
 *   AAD_env = "ringside-zk-keyring v1/envelope" || program (32) || cluster (1: 0 devnet, 1 mainnet) || owner (32) || kind (1) || id (32)
 *             so an envelope cannot be moved to another wallet, program, cluster, kind or passkey slot.
 *
 * Secret box (SECRET_BOX_LEN = 106 bytes):
 *   nonce (24) || XChaCha20-Poly1305(K, nonce, AAD_box, payload) (66 + 16)
 *   AAD_box = "ringside-zk-keyring v1/secrets" || program (32) || cluster (1) || owner (32)
 *   payload (66) = version 1 (1) || prevKind (1) || R (32) || prev (32)
 *         prevKind 0 = none (prev is zero), 1 = the v1 seed (migration: positions opened with today's keys),
 *         2 = the previous v2 root (rotation: positions opened before the rotation)
 *
 * KEK = HKDF-SHA256(ikm, salt = keyringSalt, info = "ringside-zk-v2/kek/<kind>", 32), keyringSalt being 32 random bytes in the keyring header:
 *   passkey:  ikm = the WebAuthn PRF output (32 bytes) for prf.eval.first = passkeyPrfInput(keyringSalt), user verification required
 *   recovery: ikm = the recovery code's 16 random bytes (128 bits; a public envelope can be attacked offline, so no shorter code)
 *   wallet:   ikm = a 64-byte signature over a domain-bound sign-in text (the text itself comes with the wallet envelope work)
 *
 * Recovery code: 16 random bytes and a 12-bit checksum, 140 bits, written as 28 Crockford base32 characters in 7 groups of 4.
 * Parsing ignores case, spaces and hyphens and reads O as 0 and I or L as 1; the checksum catches a typo before any envelope is tried.
 *
 * Nothing here talks to the chain or the browser's WebAuthn API. Never log or transmit R, K, a KEK, a payload or a recovery code. After
 * unlocking, the page keeps R and lets K go unless it is about to add a way in or rewrite the secret box.
 */
import { PublicKey } from "@solana/web3.js";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { randomBytes } from "@noble/hashes/utils.js";
import { FIELD_P, bytesToBigBE } from "./field.js";
import { bindKeys, deriveKeysFromSeed, type ZkKeys } from "./keys.js";
import { MEMO_KEY_V2 } from "./memo.js";

export type EnvelopeKind = "passkey" | "recovery" | "wallet";
export type Cluster = "devnet" | "mainnet";

/** What envelopes and the secret box are bound to (envelopes also bind their own kind and id). */
export interface KeyringContext { program: PublicKey; cluster: Cluster; owner: PublicKey }

/** What the secret box holds. `prev` is the secret that opens positions made before the current root (see the header). */
export interface KeyringPayload {
  root: Uint8Array;
  prev: { kind: "v1-seed" | "v2-root"; secret: Uint8Array } | null;
}

export interface ParsedEnvelope { kind: EnvelopeKind; id: Uint8Array; nonce: Uint8Array; ciphertext: Uint8Array }

export const ROOT_LEN = 32;
export const KEYRING_SALT_LEN = 32;
export const ENVELOPE_ID_LEN = 32;
export const KEYRING_KEY_LEN = 32;
export const PAYLOAD_LEN = 66;
export const ENVELOPE_LEN = 1 + ENVELOPE_ID_LEN + 24 + KEYRING_KEY_LEN + 16;
export const SECRET_BOX_LEN = 24 + PAYLOAD_LEN + 16;
/** The on-chain keyring holds at most this many envelopes. */
export const MAX_ENVELOPES = 6;
export const RECOVERY_SECRET_LEN = 16;
export const RECOVERY_CODE_CHARS = 28;

const NONCE = 24;
const PAYLOAD_VERSION = 1;
const enc = new TextEncoder();
const V2_SALT = enc.encode("ringside-zk-v2");
const ENV_TAG = enc.encode("ringside-zk-keyring v1/envelope");
const BOX_TAG = enc.encode("ringside-zk-keyring v1/secrets");
const PRF_TAG = enc.encode("ringside-zk-v2/prf");
const CHECK_TAG = enc.encode("ringside-zk-v2/recovery-check");
const ZERO_ID = new Uint8Array(ENVELOPE_ID_LEN);

const KIND_BYTE: Record<EnvelopeKind, number> = { passkey: 1, recovery: 2, wallet: 3 };
const KIND_OF: Record<number, EnvelopeKind> = { 1: "passkey", 2: "recovery", 3: "wallet" };
const IKM_LEN: Record<EnvelopeKind, number> = { passkey: 32, recovery: RECOVERY_SECRET_LEN, wallet: 64 };
const PREV_BYTE = { "v1-seed": 1, "v2-root": 2 } as const;

const cat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const known = (o: object, k: unknown): boolean => typeof k === "string" && Object.prototype.hasOwnProperty.call(o, k);
const isZero = (b: Uint8Array): boolean => b.every((x) => x === 0);
const expectLen = (b: Uint8Array, n: number, what: string): void => {
  if (!(b instanceof Uint8Array) || b.length !== n) throw new Error(`${what} must be ${n} bytes`);
};
const v2 = (root: Uint8Array, label: string, len: number) => hkdf(sha256, root, V2_SALT, enc.encode(`ringside-zk-v2/${label}`), len);

/** A fresh root secret R. */
export function newRoot(): Uint8Array {
  return randomBytes(ROOT_LEN);
}

/** A fresh keyring key K: made once with the keyring, wrapped by every envelope. */
export function newKeyringKey(): Uint8Array {
  return randomBytes(KEYRING_KEY_LEN);
}

/** A fresh keyring salt for the keyring header. Made once: a new salt changes every KEK, so every way in would have to be enrolled again. */
export function newKeyringSalt(): Uint8Array {
  return randomBytes(KEYRING_SALT_LEN);
}

/** v2 keys from a root secret: same shape and use as deriveKeys() in keys.ts. */
export function deriveKeysV2(root: Uint8Array): ZkKeys {
  expectLen(root, ROOT_LEN, "root secret");
  if (isZero(root)) throw new Error("root secret is all zero");
  return bindKeys({
    masterSecret: bytesToBigBE(v2(root, "master", 64)) % FIELD_P,
    memoKey: v2(root, "memo", 32),
    viewSecret: v2(root, "view", 32),
  }, MEMO_KEY_V2);
}

/** The value to pass as WebAuthn `prf.eval.first`, for creating and for using a passkey. */
export function passkeyPrfInput(keyringSalt: Uint8Array): Uint8Array {
  expectLen(keyringSalt, KEYRING_SALT_LEN, "keyring salt");
  return sha256(cat(PRF_TAG, keyringSalt));
}

/** The envelope id of a passkey: SHA-256 of its credential rawId. */
export function passkeyEnvelopeId(rawId: Uint8Array): Uint8Array {
  if (!(rawId instanceof Uint8Array) || rawId.length === 0) throw new Error("credential id is empty");
  return sha256(rawId);
}

/** The key-encryption key for one way in. `ikm` is the PRF output, the recovery code's secret or the wallet signature. */
export function deriveKek(kind: EnvelopeKind, ikm: Uint8Array, keyringSalt: Uint8Array): Uint8Array {
  if (!known(KIND_BYTE, kind)) throw new Error("unknown envelope kind");
  expectLen(ikm, IKM_LEN[kind], `${kind} key material`);
  if (isZero(ikm)) throw new Error(`${kind} key material is all zero`);
  expectLen(keyringSalt, KEYRING_SALT_LEN, "keyring salt");
  return hkdf(sha256, ikm, keyringSalt, enc.encode(`ringside-zk-v2/kek/${kind}`), 32);
}

function clusterByte(c: Cluster): number {
  if (c === "devnet") return 0;
  if (c === "mainnet") return 1;
  throw new Error("unknown cluster");
}

const ctxBytes = (ctx: KeyringContext) => cat(ctx.program.toBytes(), Uint8Array.of(clusterByte(ctx.cluster)), ctx.owner.toBytes());
const envAad = (ctx: KeyringContext, kind: EnvelopeKind, id: Uint8Array) => cat(ENV_TAG, ctxBytes(ctx), Uint8Array.of(KIND_BYTE[kind]), id);
const boxAad = (ctx: KeyringContext) => cat(BOX_TAG, ctxBytes(ctx));

function checkId(kind: EnvelopeKind, id: Uint8Array): void {
  expectLen(id, ENVELOPE_ID_LEN, "envelope id");
  if (kind === "passkey" ? isZero(id) : !isZero(id)) throw new Error(kind === "passkey" ? "a passkey envelope needs its credential id hash" : `a ${kind} envelope has a zero id`);
}

function encodePayload(p: KeyringPayload): Uint8Array {
  expectLen(p.root, ROOT_LEN, "root secret");
  if (isZero(p.root)) throw new Error("root secret is all zero");
  const out = new Uint8Array(PAYLOAD_LEN);
  out[0] = PAYLOAD_VERSION;
  out.set(p.root, 2);
  if (p.prev) {
    if (!known(PREV_BYTE, p.prev.kind)) throw new Error("unknown previous secret kind");
    expectLen(p.prev.secret, 32, "previous secret");
    if (isZero(p.prev.secret)) throw new Error("previous secret is all zero");
    out[1] = PREV_BYTE[p.prev.kind];
    out.set(p.prev.secret, 34);
  }
  return out;
}

function decodePayload(pt: Uint8Array): KeyringPayload | null {
  if (pt.length !== PAYLOAD_LEN || pt[0] !== PAYLOAD_VERSION) return null;
  const root = pt.slice(2, 34), prev = pt.slice(34, 66);
  if (isZero(root)) return null;
  if (pt[1] === 0) return isZero(prev) ? { root, prev: null } : null;
  const kind = pt[1] === 1 ? "v1-seed" : pt[1] === 2 ? "v2-root" : null;
  if (!kind || isZero(prev)) return null;
  return { root, prev: { kind, secret: prev } };
}

/**
 * Wraps the keyring key K for one way in. `id` is passkeyEnvelopeId(rawId) for a passkey and omitted otherwise.
 * `nonce` is for test vectors only: leave it out so a fresh random nonce is used.
 */
export function sealEnvelope(
  ctx: KeyringContext, kind: EnvelopeKind, kek: Uint8Array, keyringKey: Uint8Array,
  opts: { id?: Uint8Array; nonce?: Uint8Array } = {},
): Uint8Array {
  if (!known(KIND_BYTE, kind)) throw new Error("unknown envelope kind");
  const id = opts.id ?? ZERO_ID;
  checkId(kind, id);
  expectLen(kek, 32, "key-encryption key");
  expectLen(keyringKey, KEYRING_KEY_LEN, "keyring key");
  if (isZero(keyringKey)) throw new Error("keyring key is all zero");
  const nonce = opts.nonce ?? randomBytes(NONCE);
  expectLen(nonce, NONCE, "nonce");
  const ct = xchacha20poly1305(kek, nonce, envAad(ctx, kind, id)).encrypt(keyringKey);
  return cat(Uint8Array.of(KIND_BYTE[kind]), id, nonce, ct);
}

/** Splits an envelope into its public parts. Returns null if it is not a well-formed envelope. */
export function parseEnvelope(envelope: Uint8Array): ParsedEnvelope | null {
  if (!(envelope instanceof Uint8Array) || envelope.length !== ENVELOPE_LEN) return null;
  const kind = KIND_OF[envelope[0]];
  if (!kind) return null;
  const id = envelope.slice(1, 1 + ENVELOPE_ID_LEN);
  if (kind === "passkey" ? isZero(id) : !isZero(id)) return null;
  return { kind, id, nonce: envelope.slice(33, 33 + NONCE), ciphertext: envelope.slice(33 + NONCE) };
}

/** Opens one envelope and returns K. Returns null on a wrong key, wrong wallet, program, cluster, kind or id, tampering or malformed input. */
export function openEnvelope(ctx: KeyringContext, envelope: Uint8Array, kek: Uint8Array): Uint8Array | null {
  const e = parseEnvelope(envelope);
  if (!e || !(kek instanceof Uint8Array) || kek.length !== 32) return null;
  try {
    const k = xchacha20poly1305(kek, e.nonce, envAad(ctx, e.kind, e.id)).decrypt(e.ciphertext);
    return k.length === KEYRING_KEY_LEN && !isZero(k) ? k : null;
  } catch {
    return null;
  }
}

/** Seals the payload (R and any previous secret) under K. `nonce` is for test vectors only. */
export function sealSecrets(ctx: KeyringContext, keyringKey: Uint8Array, payload: KeyringPayload, opts: { nonce?: Uint8Array } = {}): Uint8Array {
  expectLen(keyringKey, KEYRING_KEY_LEN, "keyring key");
  if (isZero(keyringKey)) throw new Error("keyring key is all zero");
  const pt = encodePayload(payload);
  const nonce = opts.nonce ?? randomBytes(NONCE);
  expectLen(nonce, NONCE, "nonce");
  return cat(nonce, xchacha20poly1305(keyringKey, nonce, boxAad(ctx)).encrypt(pt));
}

/** Opens the secret box. Returns null on a wrong K, wrong wallet, program or cluster, tampering or malformed input. */
export function openSecrets(ctx: KeyringContext, box: Uint8Array, keyringKey: Uint8Array): KeyringPayload | null {
  if (!(box instanceof Uint8Array) || box.length !== SECRET_BOX_LEN) return null;
  if (!(keyringKey instanceof Uint8Array) || keyringKey.length !== KEYRING_KEY_LEN) return null;
  try {
    return decodePayload(xchacha20poly1305(keyringKey, box.slice(0, NONCE), boxAad(ctx)).decrypt(box.slice(NONCE)));
  } catch {
    return null;
  }
}

/**
 * Tries each envelope of `kind` (for a passkey, only those whose id matches `rawId`); the first that opens gives K, which then opens
 * the secret box. Returns the payload, K and the envelope's index, or null if no envelope opens or the box does not open with K.
 */
export function unlock(
  ctx: KeyringContext, keyring: { envelopes: Uint8Array[]; secrets: Uint8Array }, kind: EnvelopeKind, kek: Uint8Array, rawId?: Uint8Array,
): { payload: KeyringPayload; keyringKey: Uint8Array; index: number } | null {
  const want = kind === "passkey" ? (rawId ? passkeyEnvelopeId(rawId) : null) : ZERO_ID;
  if (!want) throw new Error("unlocking with a passkey needs its credential id");
  for (let i = 0; i < keyring.envelopes.length; i++) {
    const e = parseEnvelope(keyring.envelopes[i]);
    if (!e || e.kind !== kind || !e.id.every((b, j) => b === want[j])) continue;
    const keyringKey = openEnvelope(ctx, keyring.envelopes[i], kek);
    if (!keyringKey) continue;
    const payload = openSecrets(ctx, keyring.secrets, keyringKey);
    return payload ? { payload, keyringKey, index: i } : null;
  }
  return null;
}

/** The keys a payload opens: `current` for new positions, `previous` for positions made before (v1 keys after migration, the old root after rotation). */
export function keysFromPayload(p: KeyringPayload): { current: ZkKeys; previous: ZkKeys | null } {
  const current = deriveKeysV2(p.root);
  if (!p.prev) return { current, previous: null };
  return { current, previous: p.prev.kind === "v1-seed" ? deriveKeysFromSeed(p.prev.secret) : deriveKeysV2(p.prev.secret) };
}

/** The payload for a wallet that has positions opened with v1 keys: `seed` is legacySeed(signature) from keys.ts. */
export function migrationPayload(root: Uint8Array, seed: Uint8Array): KeyringPayload {
  return { root, prev: { kind: "v1-seed", secret: seed } };
}

/**
 * The payload after a rotation to `newRoot`. Refused while the payload still carries a previous secret, because that would drop the
 * key of positions that are still open: close those first (or drop the previous secret once none remain).
 */
export function rotatePayload(p: KeyringPayload, newRoot: Uint8Array): KeyringPayload {
  if (p.prev) throw new Error("close the positions opened with the previous key before rotating again");
  if (p.root.length === newRoot.length && p.root.every((b, i) => b === newRoot[i])) throw new Error("the new root is the current root");
  return { root: newRoot, prev: { kind: "v2-root", secret: p.root } };
}

/** Ways in held by a list of envelopes (unparseable entries are ignored). */
export function waysIn(envelopes: Uint8Array[]): Record<EnvelopeKind, number> {
  const n: Record<EnvelopeKind, number> = { passkey: 0, recovery: 0, wallet: 0 };
  for (const env of envelopes) {
    const e = parseEnvelope(env);
    if (e) n[e.kind]++;
  }
  return n;
}

/**
 * The rule before a wallet's first v2 open and before removing any envelope: at least one recovery code and at least one other way in
 * (a passkey or a wallet signature). Losing every way in forfeits the collateral, so the page should not let a keyring drop below this.
 */
export function hasEnoughWaysIn(envelopes: Uint8Array[]): boolean {
  const n = waysIn(envelopes);
  return n.recovery >= 1 && n.passkey + n.wallet >= 1;
}

// ---- recovery code ----

const B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function checksum12(secret: Uint8Array): number {
  const h = sha256(cat(CHECK_TAG, secret));
  return (h[0] << 4) | (h[1] >> 4);
}

/** Writes a recovery secret as its 28-character code, grouped as XXXX-XXXX-…. */
export function encodeRecoveryCode(secret: Uint8Array): string {
  expectLen(secret, RECOVERY_SECRET_LEN, "recovery secret");
  let v = (bytesToBigBE(secret) << 12n) | BigInt(checksum12(secret));
  const chars: string[] = [];
  for (let i = 0; i < RECOVERY_CODE_CHARS; i++) { chars.push(B32[Number(v & 31n)]); v >>= 5n; }
  const s = chars.reverse().join("");
  return s.match(/.{4}/g)!.join("-");
}

/** A fresh recovery code. Show `code` once; seal with deriveKek("recovery", secret, salt). */
export function newRecoveryCode(): { code: string; secret: Uint8Array } {
  const secret = randomBytes(RECOVERY_SECRET_LEN);
  return { code: encodeRecoveryCode(secret), secret };
}

export type RecoveryParse = { ok: true; secret: Uint8Array } | { ok: false; reason: "length" | "character" | "checksum" };

/** Reads a typed recovery code. `checksum` means a character is wrong somewhere; `length` and `character` say what is wrong with the text. */
export function parseRecoveryCode(text: string): RecoveryParse {
  const clean = text.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  let v = 0n;
  for (const ch of clean) {
    const d = B32.indexOf(ch);
    if (d < 0) return { ok: false, reason: "character" };
    v = (v << 5n) | BigInt(d);
  }
  if (clean.length !== RECOVERY_CODE_CHARS) return { ok: false, reason: "length" };
  const secret = new Uint8Array(RECOVERY_SECRET_LEN);
  let s = v >> 12n;
  for (let i = RECOVERY_SECRET_LEN - 1; i >= 0; i--) { secret[i] = Number(s & 255n); s >>= 8n; }
  if (Number(v & 0xfffn) !== checksum12(secret)) return { ok: false, reason: "checksum" };
  return { ok: true, secret };
}
