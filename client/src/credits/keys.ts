/**
 * Credit format and monthly issuer keys (agents spec, section 6).
 *
 *   key_id  = SHA-256(issuer public key, SubjectPublicKeyInfo DER)          32 bytes
 *   nonce   = random                                                        32 bytes
 *   message = "ringside-credit-v1" ‖ cluster ‖ key_id ‖ nonce
 *   credit  = key_id ‖ nonce ‖ signature(message)                            32 + 32 + 256 = 320 bytes
 *
 * One key per calendar month (UTC). A credit sold in month M is valid until
 * the end of month M+1. The issuer publishes every live key with its month.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { publicNumbers } from "./blindrsa.js";

export const CREDIT_DOMAIN = "ringside-credit-v1";
export const CREDIT_LEN = 320;
export const KEY_BITS = 2048;
export type CreditCluster = "devnet" | "mainnet";

/** "2026-12" for a UTC time. */
export const monthOf = (t: number) => new Date(t).toISOString().slice(0, 7);
/** The month after "YYYY-MM". */
export function nextMonth(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
}
export function prevMonth(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}
/** Start of a month, ms since epoch (UTC). */
export const monthStart = (month: string) => Date.parse(`${month}-01T00:00:00Z`);
/** End of a credit's life: the start of month M+2. */
export const validUntil = (month: string) => monthStart(nextMonth(nextMonth(month)));
const MONTH_RE = /^[0-9]{4}-(0[1-9]|1[0-2])$/;

export const spkiDer = (pub: KeyObject) => pub.export({ format: "der", type: "spki" }) as Buffer;
export const keyIdOf = (pub: KeyObject) => createHash("sha256").update(spkiDer(pub)).digest();

export function creditMessage(cluster: CreditCluster, keyId: Uint8Array, nonce: Uint8Array): Buffer {
  if (keyId.length !== 32 || nonce.length !== 32) throw new Error("key_id and nonce are 32 bytes each");
  return Buffer.concat([Buffer.from(CREDIT_DOMAIN), Buffer.from(cluster), keyId, nonce]);
}

export function encodeCredit(keyId: Uint8Array, nonce: Uint8Array, sig: Uint8Array): Buffer {
  const out = Buffer.concat([keyId, nonce, sig]);
  if (out.length !== CREDIT_LEN) throw new Error("a credit is 320 bytes");
  return out;
}

export function decodeCredit(credit: Uint8Array): { keyId: Buffer; nonce: Buffer; sig: Buffer } | null {
  if (credit.length !== CREDIT_LEN) return null;
  const b = Buffer.from(credit);
  return { keyId: b.subarray(0, 32), nonce: b.subarray(32, 64), sig: b.subarray(64) };
}

/** The spent-store key for a credit: SHA-256(key_id ‖ nonce). */
export const burnKey = (keyId: Uint8Array, nonce: Uint8Array) => "credit:" + createHash("sha256").update(keyId).update(nonce).digest("hex");

/** One month's public key, as published. */
export interface PublishedKey {
  month: string;
  /** base64url key_id. */
  keyId: string;
  /** base64 SubjectPublicKeyInfo DER. */
  spki: string;
  /** Sold during this month; valid until the end of the next (ISO times). */
  soldFrom: string;
  soldUntil: string;
  validUntil: string;
}

export interface PublishedKeyList {
  version: 1;
  cluster: CreditCluster;
  keys: PublishedKey[];
}

export function publishKey(month: string, pub: KeyObject): PublishedKey {
  return {
    month,
    keyId: keyIdOf(pub).toString("base64url"),
    spki: spkiDer(pub).toString("base64"),
    soldFrom: new Date(monthStart(month)).toISOString(),
    soldUntil: new Date(monthStart(nextMonth(month))).toISOString(),
    validUntil: new Date(validUntil(month)).toISOString(),
  };
}

/** A published key, checked: the key_id matches the key, the month and times are consistent, 2,048-bit RSA. */
export function readPublishedKey(k: PublishedKey): { month: string; keyId: Buffer; pub: KeyObject } {
  if (!MONTH_RE.test(k?.month ?? "")) throw new Error("bad month in key list");
  const pub = createPublicKey({ key: Buffer.from(k.spki, "base64"), format: "der", type: "spki" });
  if (publicNumbers(pub).bits !== KEY_BITS) throw new Error("credit keys are 2,048-bit RSA");
  const keyId = keyIdOf(pub);
  if (keyId.toString("base64url") !== k.keyId) throw new Error("key_id does not match the key");
  if (Date.parse(k.validUntil) !== validUntil(k.month)) throw new Error("validity does not match the month");
  return { month: k.month, keyId, pub };
}

/** Months a key is live at time t: sold in the current month, still valid from the previous one. */
export const liveMonths = (t: number) => [prevMonth(monthOf(t)), monthOf(t)];

/**
 * Issuer keys, one PEM file per month in a directory only the issuer reads
 * (`<dir>/<YYYY-MM>.pem`, mode 600). A month's key is made the first time
 * that month sells. Old files can be deleted once their credits expire.
 */
export class KeyStore {
  private cache = new Map<string, KeyObject>();

  constructor(private dir: string) {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  private path(month: string) {
    if (!MONTH_RE.test(month)) throw new Error("bad month");
    return join(this.dir, `${month}.pem`);
  }

  /** The private key for a month, if it exists. */
  get(month: string): KeyObject | undefined {
    const hit = this.cache.get(month);
    if (hit) return hit;
    const p = this.path(month);
    if (!existsSync(p)) return undefined;
    const key = createPrivateKey(readFileSync(p));
    this.cache.set(month, key);
    return key;
  }

  /** The month's private key, made now if it doesn't exist yet. */
  getOrCreate(month: string): KeyObject {
    const have = this.get(month);
    if (have) return have;
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: KEY_BITS, publicExponent: 65537 });
    const p = this.path(month);
    // "wx": if another process made it first, use theirs.
    try {
      writeFileSync(p, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600, flag: "wx" });
      chmodSync(p, 0o600);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    this.cache.delete(month);
    return this.get(month)!;
  }

  months(): string[] {
    return readdirSync(this.dir)
      .filter((f) => /^[0-9]{4}-[0-9]{2}\.pem$/.test(f))
      .map((f) => f.slice(0, 7))
      .sort();
  }

  /** The key list to publish at time t: every live month that has a key. */
  published(cluster: CreditCluster, t = Date.now()): PublishedKeyList {
    const keys = liveMonths(t)
      .map((m) => [m, this.get(m)] as const)
      .filter(([, k]) => k)
      .map(([m, k]) => publishKey(m, createPublicKey(k!)));
    return { version: 1, cluster, keys };
  }
}
