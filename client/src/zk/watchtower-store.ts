/**
 * Where the watchtower keeps ladders (docs/watchtower.md section 8): one file per position, named by the account address, holding the
 * encoded ladder exactly as the owner signed it, beside a small file with the upload's signed time (so a delete signed before it cannot
 * remove it). Writes are atomic (temp file, fsync, rename), so a crash leaves the old ladder or the new one, never half of one. No IP
 * address, wallet signature or other request metadata is kept: only the ladder, which names its owner, and that time.
 *
 * The index (account -> header, hash) is rebuilt from the files at start-up; a file that no longer decodes is renamed, not served. Proofs
 * stay on disk and are read when one is needed. A ladder the pass drops is set aside, not deleted (docs/watchtower.md section 10).
 */
import { closeSync, constants, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { PublicKey } from "@solana/web3.js";
import { HEADER_BYTES, PROOF_BYTES, decodeLadder, ladderHash, proofFor, type LadderHeader } from "./ladder.js";
import type { ProofBytes } from "./program.js";

export interface StoredLadder {
  /** The header only: proofs are read from disk when one is needed (`proof`). */
  ladder: LadderHeader;
  hash: string;
  /** Bytes of the encoded ladder. */
  size: number;
  /** The latest upload's signed time (unix s); a delete signed before it leaves the ladder alone. 0 when unknown. */
  issued: number;
  /** The context slot of the upload's chain read: an older read says nothing against this ladder. 0 when unknown. */
  slot: number;
  /** The creation slot of the account the upload was checked against; undefined when it was not recorded. */
  life?: bigint;
  /** Set by the pass while no row of the ladder can be used (memory only). */
  spent?: boolean;
  /** Set by the pass while the chain says the ladder is dead (memory only): it then counts against no position cap. */
  dead?: boolean;
}

/** A ladder the pass set aside: kept for a while, never sent from, and put back if the position reads healthy again. */
export interface AsideLadder extends StoredLadder {
  /** Unix seconds it was set aside. */
  at: number;
  reason: string;
}

export interface StoreLimits {
  asidePerOwner?: number;
  asideMax?: number;
  asideMaxBytes?: number;
  asideKeepSecs?: number;
}
export const DEFAULT_ASIDE_PER_OWNER = 20;
export const DEFAULT_ASIDE_MAX = 200;
export const DEFAULT_ASIDE_MAX_BYTES = 32 * 1024 * 1024;
export const DEFAULT_ASIDE_KEEP_SECS = 7 * 86_400;

/**
 * What is kept of an owner's delete once the ladder is gone, so an upload signed before the delete cannot put the ladder back.
 * `issued` is the delete's signed time and `owner` signed it. An upload signed at or before `issued` does not store the ladder again.
 */
export interface Tombstone {
  issued: number;
  owner: PublicKey;
}

/**
 * True when an upload signed at `issued` is later than the owner's delete `t`, so it may store the ladder again. With `owner` (the
 * upload's signer) given, a delete that someone else signed does not count: it is not that owner's delete to be bound by (W-L1).
 */
export function uploadAfterDelete(issued: number, t: Tombstone | undefined, owner?: PublicKey): boolean {
  if (t && owner && !t.owner.equals(owner)) return true;
  return !t || issued > t.issued;
}

/** What the upload checks and the planner need from a store; `LadderDir` is the real one, tests use `MemoryLadderStore`. */
export interface LadderStore {
  get(account: PublicKey): StoredLadder | undefined;
  /** The proof for `seq` and range index of the account's ladder, read now and checked against the ladder's hash. */
  proof(account: PublicKey, seq: bigint, range: number): ProofBytes | undefined;
  /** Stores (or replaces) the account's ladder, with the upload's signed time, read slot and the account's creation slot. A set-aside copy goes. */
  put(bytes: Uint8Array, issued?: number, slot?: number, life?: bigint): StoredLadder;
  /** Removes the account's ladder and any set-aside copy, for the owner's delete; true when there was one. */
  delete(account: PublicKey): boolean;
  /**
   * Moves the account's ladder aside (the pass's drop): reversible with `restore` until it expires, or until newer copies need its
   * place (per owner and in total, the oldest goes first). False when there is no ladder.
   */
  setAside(account: PublicKey, reason: string, now: number): boolean;
  aside(account: PublicKey): AsideLadder | undefined;
  asideAll(): AsideLadder[];
  /** Puts a set-aside ladder back, unless the account has a ladder again. */
  restore(account: PublicKey): StoredLadder | undefined;
  pruneAside(now: number): void;
  /** Bytes of the stored ladders (set-aside copies are bounded on their own). */
  storedBytes(): number;
  /** The owner's delete of the account's ladder, kept after the ladder is gone (see `Tombstone`). */
  tombstone(account: PublicKey): Tombstone | undefined;
  /**
   * Records the owner's delete of the account's ladder, signed at `issued`, by `owner`. Durable when it returns. It moves forward only for
   * the same owner; a delete by another owner replaces the one kept.
   */
  markDeleted(account: PublicKey, issued: number, owner: PublicKey): void;
  /** Forgets deletes signed more than `olderThanSecs` before `now`; returns how many went. */
  pruneDeleted(now: number, olderThanSecs: number): number;
  /** Positions with a live ladder for this owner (this and the next two leave out ladders marked dead: they are what caps count). */
  countByOwner(owner: PublicKey): number;
  /** Positions whose ladder names watchtower key `key`. */
  countByKey(key: PublicKey): number;
  countLive(): number;
  /** Every held ladder. */
  size(): number;
  all(): StoredLadder[];
}

const EXT = ".rswl";
/** The upload time sits beside the ladder in `<account>.rswl.issued`, as decimal unix seconds, then the read slot and the account's creation slot. */
const ISSUED = ".issued";
/** A delete is kept in `<account>.deleted`, as "<delete issued> <owner>", until no signed message from before it is fresh. */
const DELETED = ".deleted";
/** A set-aside ladder is `<account>.aside`, with when, why, its upload time and slots in `<account>.aside.meta`. */
const ASIDE = ".aside";
const ASIDE_META = ".aside.meta";

function tombstoneText(t: Tombstone): string {
  return `${t.issued} ${t.owner.toBase58()}`;
}

function parseTombstone(text: string): Tombstone | undefined {
  const m = /^([0-9]{1,12}) ([1-9A-HJ-NP-Za-km-z]{32,44})\n?$/.exec(text);
  if (!m) return undefined;
  try {
    return { issued: Number(m[1]), owner: new PublicKey(m[2]) };
  } catch {
    return undefined;
  }
}

function entry(bytes: Uint8Array, issued = 0, slot = 0, life?: bigint): StoredLadder {
  const { proofs: _, ...ladder } = decodeLadder(bytes);
  return { ladder, hash: ladderHash(bytes), size: bytes.length, issued, slot, ...(life === undefined ? {} : { life }) };
}

/** The text of the `.issued` file beside a ladder. */
const issuedText = (e: StoredLadder): string => (e.life === undefined ? (e.slot ? `${e.issued} ${e.slot}` : String(e.issued)) : `${e.issued} ${e.slot} ${e.life}`);

/** The delete covers a ladder uploaded at `issued` by that owner: it was signed at or after the upload. */
const covers = (t: Tombstone | undefined, e: StoredLadder): boolean => !!t && t.owner.equals(e.ladder.owner) && t.issued >= e.issued && e.issued > 0;

/** Makes the directory entries made by a rename durable. Best effort: a platform that cannot open a directory keeps the old behaviour. */
export function fsyncDir(dir: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dir, constants.O_RDONLY);
    fsyncSync(fd);
  } catch {
    // not supported here
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function writeAtomic(dir: string, name: string, data: Uint8Array): void {
  const tmp = join(dir, `.${name}.${process.pid}.tmp`);
  const fd = openSync(tmp, "w", 0o600);
  try {
    try {
      writeSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, join(dir, name));
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* gone */ }
    throw e;
  }
  fsyncDir(dir);
}

const absent = (e: unknown): boolean => (e as NodeJS.ErrnoException)?.code === "ENOENT";

export class MemoryLadderStore implements LadderStore {
  protected readonly rows = new Map<string, StoredLadder>();
  protected readonly asides = new Map<string, AsideLadder>();
  protected readonly gone = new Map<string, Tombstone>();
  private readonly blobs = new Map<string, Uint8Array>();
  private readonly asideBlobs = new Map<string, Uint8Array>();

  constructor(protected readonly limits: StoreLimits = {}) {}

  tombstone(account: PublicKey): Tombstone | undefined {
    return this.gone.get(account.toBase58());
  }
  markDeleted(account: PublicKey, issued: number, owner: PublicKey): void {
    const prev = this.gone.get(account.toBase58());
    // Only moves forward for one owner, like the upload time kept with a ladder. Another owner's delete is replaced.
    if (prev && prev.owner.equals(owner) && prev.issued >= issued) return;
    this.gone.set(account.toBase58(), { issued, owner });
  }
  pruneDeleted(now: number, olderThanSecs: number): number {
    let n = 0;
    for (const [k, t] of this.gone) {
      if (now - t.issued > olderThanSecs) {
        this.gone.delete(k);
        n++;
      }
    }
    return n;
  }

  get(account: PublicKey): StoredLadder | undefined {
    return this.rows.get(account.toBase58());
  }
  protected readBytes(account: string): Uint8Array | undefined {
    return this.blobs.get(account);
  }
  proof(account: PublicKey, seq: bigint, range: number): ProofBytes | undefined {
    const k = account.toBase58(), e = this.rows.get(k);
    if (!e) return undefined;
    const row = seq - e.ladder.firstSeq;
    const ranges = (e.size - HEADER_BYTES) / PROOF_BYTES / e.ladder.depth;
    if (row < 0n || row >= BigInt(e.ladder.depth) || !Number.isInteger(range) || range < 0 || range >= ranges) return undefined;
    const bytes = this.readBytes(k);
    if (!bytes || bytes.length !== e.size || ladderHash(bytes) !== e.hash) return undefined;
    return proofFor(decodeLadder(bytes), seq, range);
  }
  protected add(account: string, e: StoredLadder, bytes: Uint8Array): void {
    this.rows.set(account, e);
    this.blobs.set(account, bytes);
  }
  put(bytes: Uint8Array, issued = 0, slot = 0, life?: bigint): StoredLadder {
    const e = entry(bytes, issued, slot, life);
    const k = e.ladder.account.toBase58();
    this.add(k, e, Uint8Array.from(bytes));
    this.dropAside(k);
    this.dropDeleteIfNewer(k, e.issued);
    return e;
  }
  /** A stored ladder clears the kept delete only when it was signed after that delete; an older one leaves it in force. */
  protected dropDeleteIfNewer(account: string, issued: number): boolean {
    const t = this.gone.get(account);
    if (!t || issued <= t.issued) return false;
    return this.gone.delete(account);
  }
  delete(account: PublicKey): boolean {
    const k = account.toBase58();
    const aside = this.dropAside(k);
    this.blobs.delete(k);
    return this.rows.delete(k) || aside;
  }
  protected dropAside(account: string): boolean {
    this.asideBlobs.delete(account);
    return this.asides.delete(account);
  }
  setAside(account: PublicKey, reason: string, now: number): boolean {
    const k = account.toBase58(), e = this.rows.get(k);
    if (!e) return false;
    const { spent: _spent, dead: _dead, ...kept } = e;
    const copy: AsideLadder = { ...kept, at: now, reason };
    const there = this.moveAside(k, copy);
    this.rows.delete(k);
    if (there) {
      this.asides.set(k, copy);
      this.makeRoom(k, e.ladder.owner);
    }
    return true;
  }
  /** False when the ladder's bytes are gone already, so there is nothing to keep. */
  protected moveAside(account: string, _e: AsideLadder): boolean {
    this.asideBlobs.set(account, this.blobs.get(account)!);
    this.blobs.delete(account);
    return true;
  }
  /** Drops the oldest copies over the owner's limit, then over the total's. `newest`, just made, stays. */
  private makeRoom(newest: string, owner: PublicKey): void {
    const oldest = () => [...this.asides].filter(([k]) => k !== newest).sort((x, y) => x[1].at - y[1].at);
    const own = oldest().filter(([, a]) => a.ladder.owner.equals(owner));
    for (let n = own.length + 1 - (this.limits.asidePerOwner ?? DEFAULT_ASIDE_PER_OWNER); n > 0 && own.length; n--) this.dropAside(own.shift()![0]);
    const all = oldest();
    let bytes = 0;
    for (const a of this.asides.values()) bytes += a.size;
    while (all.length && (this.asides.size > (this.limits.asideMax ?? DEFAULT_ASIDE_MAX) || bytes > (this.limits.asideMaxBytes ?? DEFAULT_ASIDE_MAX_BYTES))) {
      const [k, a] = all.shift()!;
      bytes -= a.size;
      this.dropAside(k);
    }
  }
  aside(account: PublicKey): AsideLadder | undefined {
    return this.asides.get(account.toBase58());
  }
  asideAll(): AsideLadder[] {
    return [...this.asides.values()];
  }
  restore(account: PublicKey): StoredLadder | undefined {
    const k = account.toBase58(), a = this.asides.get(k);
    if (!a || this.rows.has(k)) return undefined;
    const { at: _at, reason: _reason, ...e } = a;
    const there = this.moveBack(k, e);
    this.asides.delete(k);
    if (!there) return undefined;
    this.rows.set(k, e);
    return e;
  }
  /** False when the copy's bytes are gone. */
  protected moveBack(account: string, _e: StoredLadder): boolean {
    this.blobs.set(account, this.asideBlobs.get(account)!);
    this.asideBlobs.delete(account);
    return true;
  }
  pruneAside(now: number): void {
    const keep = this.limits.asideKeepSecs ?? DEFAULT_ASIDE_KEEP_SECS;
    for (const [k, a] of this.asides) if (now - a.at >= keep) this.dropAside(k);
  }
  storedBytes(): number {
    let n = 0;
    for (const r of this.rows.values()) n += r.size;
    return n;
  }
  countByOwner(owner: PublicKey): number {
    let n = 0;
    for (const r of this.rows.values()) if (!r.dead && r.ladder.owner.equals(owner)) n++;
    return n;
  }
  countByKey(key: PublicKey): number {
    let n = 0;
    for (const r of this.rows.values()) if (!r.dead && r.ladder.watchtower.equals(key)) n++;
    return n;
  }
  countLive(): number {
    let n = 0;
    for (const r of this.rows.values()) if (!r.dead) n++;
    return n;
  }
  size(): number {
    return this.rows.size;
  }
  all(): StoredLadder[] {
    return [...this.rows.values()];
  }
}

/** Ladders kept as files under `dir` (the service's data volume). Only their headers are held in memory. */
export class LadderDir extends MemoryLadderStore {
  /** Files that did not decode at start-up and were renamed to `*.bad`. */
  readonly quarantined: string[] = [];

  constructor(private readonly dir: string, limits: StoreLimits = {}) {
    super(limits);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const names = readdirSync(dir);
    // Deletes first: a ladder file a crash left behind a delete must not come back.
    for (const name of names) {
      if (!name.endsWith(DELETED)) continue;
      const t = (() => { try { return parseTombstone(readFileSync(join(dir, name), "utf8")); } catch { return undefined; } })();
      const account = name.slice(0, -DELETED.length);
      // A delete file that does not read is kept as it is; it names no account we could trust.
      if (t && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(account)) this.gone.set(account, t);
    }
    for (const name of names) {
      if (!name.endsWith(EXT)) continue;
      const path = join(dir, name);
      try {
        const e = entry(new Uint8Array(readFileSync(path)));
        const k = e.ladder.account.toBase58();
        if (`${k}${EXT}` !== name) throw new Error("file name does not match its account");
        try {
          const t = /^([0-9]{1,12})(?: ([0-9]{1,15})(?: ([0-9]{1,20}))?)?$/.exec(readFileSync(`${path}${ISSUED}`, "utf8"));
          if (t) { e.issued = Number(t[1]); e.slot = Number(t[2] ?? 0); if (t[3]) e.life = BigInt(t[3]); }
        } catch {
          // no time recorded: 0, so any fresh delete applies
        }
        if (covers(this.gone.get(k), e)) { this.unlink(k, EXT, `${EXT}${ISSUED}`); continue; }
        this.rows.set(k, e);
        // A ladder stored again after its delete: the delete no longer applies.
        if (this.gone.delete(k)) this.unlink(k, DELETED);
      } catch {
        renameSync(path, `${path}.bad`);
        this.quarantined.push(name);
      }
    }
    for (const name of names) {
      if (!name.endsWith(ASIDE)) continue;
      const k = name.slice(0, -ASIDE.length);
      try {
        const m = JSON.parse(readFileSync(join(dir, k + ASIDE_META), "utf8")) as { at: number; reason: string; issued: number; slot: number; life?: string };
        const life = typeof m.life === "string" && /^[0-9]{1,20}$/.test(m.life) ? BigInt(m.life) : undefined;
        const e = entry(new Uint8Array(readFileSync(join(dir, name))), Number(m.issued) || 0, Number(m.slot) || 0, life);
        if (e.ladder.account.toBase58() !== k || this.rows.has(k) || covers(this.gone.get(k), e)) this.unlink(k, ASIDE, ASIDE_META);
        else this.asides.set(k, { ...e, at: Number(m.at) || 0, reason: String(m.reason) });
      } catch {
        renameSync(join(dir, name), join(dir, `${name}.bad`));
        this.quarantined.push(name);
      }
    }
  }

  private unlink(account: string, ...exts: string[]): void {
    for (const ext of exts) { try { unlinkSync(join(this.dir, account + ext)); } catch { /* already gone */ } }
  }

  protected override readBytes(account: string): Uint8Array | undefined {
    try {
      return new Uint8Array(readFileSync(join(this.dir, account + EXT)));
    } catch {
      return undefined;
    }
  }

  override put(bytes: Uint8Array, issued = 0, slot = 0, life?: bigint): StoredLadder {
    const e = entry(bytes, issued, slot, life);
    const k = e.ladder.account.toBase58();
    // The time and creation slot first: a crash between the two writes leaves the old ladder with the newer ones. The newer time only makes
    // old deletes stricter, and the pass still checks the ladder's commitment and the delegate entry against the account.
    writeAtomic(this.dir, `${k}${EXT}${ISSUED}`, Buffer.from(issuedText(e)));
    writeAtomic(this.dir, `${k}${EXT}`, bytes);
    this.rows.set(k, e);
    this.dropAside(k);
    if (this.dropDeleteIfNewer(k, e.issued)) this.unlink(k, DELETED);
    return e;
  }

  override markDeleted(account: PublicKey, issued: number, owner: PublicKey): void {
    const prev = this.gone.get(account.toBase58());
    if (prev && prev.owner.equals(owner) && prev.issued >= issued) return;
    // Disk first: a write that fails leaves nothing that says the delete was kept.
    writeAtomic(this.dir, account.toBase58() + DELETED, Buffer.from(tombstoneText({ issued, owner })));
    super.markDeleted(account, issued, owner);
  }

  override pruneDeleted(now: number, olderThanSecs: number): number {
    const before = [...this.gone.keys()];
    const n = super.pruneDeleted(now, olderThanSecs);
    for (const k of before) if (!this.gone.has(k)) this.unlink(k, DELETED);
    return n;
  }

  override delete(account: PublicKey): boolean {
    const k = account.toBase58();
    const aside = this.dropAside(k);
    this.unlink(k, EXT, `${EXT}${ISSUED}`);
    fsyncDir(this.dir);
    return this.rows.delete(k) || aside;
  }

  protected override dropAside(account: string): boolean {
    const had = this.asides.delete(account);
    if (had) this.unlink(account, ASIDE, ASIDE_META);
    return had;
  }

  protected override moveAside(account: string, e: AsideLadder): boolean {
    writeAtomic(this.dir, account + ASIDE_META, Buffer.from(JSON.stringify({ at: e.at, reason: e.reason, issued: e.issued, slot: e.slot, life: e.life?.toString() })));
    try {
      renameSync(join(this.dir, account + EXT), join(this.dir, account + ASIDE));
    } catch (err) {
      if (!absent(err)) throw err;
      this.unlink(account, ASIDE_META, `${EXT}${ISSUED}`);
      return false;
    }
    this.unlink(account, `${EXT}${ISSUED}`);
    fsyncDir(this.dir);
    return true;
  }

  protected override moveBack(account: string, e: StoredLadder): boolean {
    writeAtomic(this.dir, `${account}${EXT}${ISSUED}`, Buffer.from(issuedText(e)));
    try {
      renameSync(join(this.dir, account + ASIDE), join(this.dir, account + EXT));
    } catch (err) {
      if (!absent(err)) throw err;
      this.unlink(account, ASIDE_META, `${EXT}${ISSUED}`);
      return false;
    }
    this.unlink(account, ASIDE_META);
    fsyncDir(this.dir);
    return true;
  }
}
