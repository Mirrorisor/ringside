// Sealed stops plan PR 2: the client half of sealed exits (spec in docs/exits.md).
// A position has a down exit D (fires when the mark is at or below D) and an up exit U (at or above U).
// leaf = sha256(leaf tag || account || dir || price_q64 || salt); exit_commit = sha256(commit tag || leaf_down || leaf_up).
// The program side (ZkExits, set_exits, fire_exit) is sealed stops PR 1, held until after the outside audit,
// so the instruction builders come with it; this file is the hashing, the opening, local storage and backup.
// Nothing on the page uses it yet. Exit prices and salts are secrets: they are stored only encrypted.
import { PublicKey } from "@solana/web3.js";
import type { Sha256DomainName } from "./domains.js";
import { exitsBackupKey } from "./keys.js";

/** The SHA-256 tags, registered in zk/spec/domains.json. */
export const EXIT_LEAF_DOMAIN = "ringside/zk/exitleaf/v1" satisfies Sha256DomainName;
export const EXIT_COMMIT_DOMAIN = "ringside/zk/exitcommit/v1" satisfies Sha256DomainName;
const LEAF_TAG = new TextEncoder().encode(EXIT_LEAF_DOMAIN);
const COMMIT_TAG = new TextEncoder().encode(EXIT_COMMIT_DOMAIN);
export const EXIT_DOWN = 0;
export const EXIT_UP = 1;
export type ExitDir = typeof EXIT_DOWN | typeof EXIT_UP;

const U128_MAX = (1n << 128n) - 1n;

export interface Exits {
  /** Position account, 32 bytes. */
  account: Uint8Array;
  /** Down exit price as the program's Q64.64 mark (u128). */
  downQ64: bigint;
  /** Up exit price, Q64.64. */
  upQ64: bigint;
  saltDown: Uint8Array;
  saltUp: Uint8Array;
}

/** What a watchtower holds to fire one exit: everything fire_exit takes. */
export interface ExitOpening { dir: ExitDir; priceQ64: bigint; salt: Uint8Array; otherLeaf: Uint8Array; }

function u128le(v: bigint): Uint8Array {
  if (v < 0n || v > U128_MAX) throw new Error("Exit price is out of range.");
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) { out[i] = Number(v & 0xffn); v >>= 8n; }
  return out;
}
function need32(b: Uint8Array, what: string) { if (b.length !== 32) throw new Error(`${what} must be 32 bytes.`); }
function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
async function sha256(b: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", b as BufferSource));
}

/** The exact bytes hashed for one leaf (23 + 81 = 104 bytes). Exported for the shared test vectors. */
export function leafPreimage(account: Uint8Array, dir: ExitDir, priceQ64: bigint, salt: Uint8Array): Uint8Array {
  need32(account, "The account"); need32(salt, "The salt");
  if (dir !== EXIT_DOWN && dir !== EXIT_UP) throw new Error("The exit direction must be 0 or 1.");
  return concat(LEAF_TAG, account, Uint8Array.of(dir), u128le(priceQ64), salt);
}

export async function exitLeaf(account: Uint8Array, dir: ExitDir, priceQ64: bigint, salt: Uint8Array): Promise<Uint8Array> {
  return sha256(leafPreimage(account, dir, priceQ64, salt));
}

export async function exitCommit(e: Exits): Promise<Uint8Array> {
  if (e.downQ64 >= e.upQ64) throw new Error("The down exit must be below the up exit.");
  const d = await exitLeaf(e.account, EXIT_DOWN, e.downQ64, e.saltDown);
  const u = await exitLeaf(e.account, EXIT_UP, e.upQ64, e.saltUp);
  return sha256(concat(COMMIT_TAG, d, u));
}

/** Fresh exits with new random salts. Changing exits always means new salts, so old openings stop working. */
export function newExits(account: Uint8Array, downQ64: bigint, upQ64: bigint): Exits {
  const salt = () => globalThis.crypto.getRandomValues(new Uint8Array(32));
  return { account: Uint8Array.from(account), downQ64, upQ64, saltDown: salt(), saltUp: salt() };
}

/** The two openings a watchtower holds. Never send these anywhere but the chosen watchtower. */
export async function exitOpenings(e: Exits): Promise<{ down: ExitOpening; up: ExitOpening }> {
  const d = await exitLeaf(e.account, EXIT_DOWN, e.downQ64, e.saltDown);
  const u = await exitLeaf(e.account, EXIT_UP, e.upQ64, e.saltUp);
  return {
    down: { dir: EXIT_DOWN, priceQ64: e.downQ64, salt: e.saltDown, otherLeaf: u },
    up: { dir: EXIT_UP, priceQ64: e.upQ64, salt: e.saltUp, otherLeaf: d },
  };
}

/** Rebuilds exit_commit from one opening, as fire_exit does. */
export async function commitFromOpening(account: Uint8Array, o: ExitOpening): Promise<Uint8Array> {
  const leaf = await exitLeaf(account, o.dir, o.priceQ64, o.salt);
  need32(o.otherLeaf, "The other leaf");
  return sha256(o.dir === EXIT_DOWN ? concat(COMMIT_TAG, leaf, o.otherLeaf) : concat(COMMIT_TAG, o.otherLeaf, leaf));
}

/** fire_exit's crossing rule: down fires at or below its price, up at or above. */
export function exitCrossed(dir: ExitDir, priceQ64: bigint, markQ64: bigint): boolean {
  return dir === EXIT_DOWN ? markQ64 <= priceQ64 : markQ64 >= priceQ64;
}

/** Keeps exits inside the watchtower band [lo, hi]; beyond it the refresh ladder runs out before an exit fires. */
export function clampExits(downQ64: bigint, upQ64: bigint, loQ64: bigint, hiQ64: bigint): { downQ64: bigint; upQ64: bigint } {
  const c = (v: bigint) => (v < loQ64 ? loQ64 : v > hiQ64 ? hiQ64 : v);
  return { downQ64: c(downQ64), upQ64: c(upQ64) };
}

// ---- storage and backup ----

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const unhex = (s: string) => {
  if (!/^([0-9a-f]{2})*$/i.test(s)) throw new Error("Bad hex.");
  return Uint8Array.from(s.match(/../g) ?? [], (h) => parseInt(h, 16));
};

interface ExitsJson { v: 1; account: string; down: string; up: string; saltDown: string; saltUp: string; }
export function exitsToJson(e: Exits): string {
  const j: ExitsJson = { v: 1, account: hex(e.account), down: e.downQ64.toString(), up: e.upQ64.toString(), saltDown: hex(e.saltDown), saltUp: hex(e.saltUp) };
  return JSON.stringify(j);
}
export function exitsFromJson(s: string): Exits {
  const j = JSON.parse(s) as ExitsJson;
  if (j.v !== 1) throw new Error("Unknown exits format.");
  const e = { account: unhex(j.account), downQ64: BigInt(j.down), upQ64: BigInt(j.up), saltDown: unhex(j.saltDown), saltUp: unhex(j.saltUp) };
  need32(e.account, "The account"); need32(e.saltDown, "The salt"); need32(e.saltUp, "The salt");
  return e;
}

export interface KeyValue { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void; }
const storeKey = (account: Uint8Array) => `ringside-exits-v1:${hex(account)}`;
/** Keeps a position's exits on this device, in the backup's encrypted form. */
export async function saveExits(kv: KeyValue, e: Exits, memoKey: Uint8Array): Promise<void> {
  kv.setItem(storeKey(e.account), await encryptExitsBackup(e, memoKey));
}
export async function loadExits(kv: KeyValue, account: Uint8Array, memoKey: Uint8Array): Promise<Exits | null> {
  const s = kv.getItem(storeKey(account));
  if (!s) return null;
  try { return await decryptExitsBackup(s, memoKey, account); } catch { return null; }
}
export function forgetExits(kv: KeyValue, account: Uint8Array): void { kv.removeItem(storeKey(account)); }

/** The position is bound into the ciphertext as well as into the key. */
const backupAad = (account: Uint8Array) => concat(new TextEncoder().encode("ringside-exits-backup-v1"), account);
const backupKey = async (memoKey: Uint8Array, account: Uint8Array, use: "encrypt" | "decrypt") => {
  need32(memoKey, "The memo key"); need32(account, "The account");
  return globalThis.crypto.subtle.importKey("raw", exitsBackupKey(memoKey, new PublicKey(account)) as BufferSource, "AES-GCM", false, [use]);
};

/** Encrypts exits (AES-256-GCM) under `exitsBackupKey` of the memo key and the position (keys.ts). */
export async function encryptExitsBackup(e: Exits, memoKey: Uint8Array): Promise<string> {
  const key = await backupKey(memoKey, e.account, "encrypt");
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await globalThis.crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: backupAad(e.account) as BufferSource }, key, new TextEncoder().encode(exitsToJson(e))));
  return JSON.stringify({ v: 1, iv: hex(iv), ct: hex(ct) });
}

export async function decryptExitsBackup(blob: string, memoKey: Uint8Array, account: Uint8Array): Promise<Exits> {
  const key = await backupKey(memoKey, account, "decrypt");
  const j = JSON.parse(blob) as { v: number; iv: string; ct: string };
  if (j.v !== 1) throw new Error("Unknown backup format.");
  let pt: ArrayBuffer;
  try {
    pt = await globalThis.crypto.subtle.decrypt({ name: "AES-GCM", iv: unhex(j.iv) as BufferSource, additionalData: backupAad(account) as BufferSource }, key, unhex(j.ct) as BufferSource);
  } catch { throw new Error("The exits backup could not be opened with this key."); }
  return exitsFromJson(new TextDecoder().decode(pt));
}
