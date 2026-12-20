/**
 * Where the watchtower keeps ladders (docs/watchtower.md section 8): one file per position, named by the account address, holding the
 * encoded ladder exactly as the owner signed it, beside a small file with the upload's signed time (so a delete signed before it cannot
 * remove it). Writes are atomic (temp file, fsync, rename), so a crash leaves the old ladder or the new one, never half of one. No IP
 * address, wallet signature or other request metadata is kept: only the ladder, which names its owner, and that time.
 *
 * The index (account -> owner, hash) is rebuilt from the files at start-up; a file that no longer decodes is moved aside, not served.
 */
import { closeSync, constants, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { PublicKey } from "@solana/web3.js";
import { decodeLadder, ladderHash, type Ladder } from "./ladder.js";

export interface StoredLadder {
  ladder: Ladder;
  hash: string;
  bytes: Uint8Array;
  /** The latest upload's signed time (unix s); a delete signed before it leaves the ladder alone. 0 when unknown. */
  issued: number;
}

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
  /** Stores (or replaces) the account's ladder, with the upload's signed time. */
  put(bytes: Uint8Array, issued?: number): StoredLadder;
  /** Removes the account's ladder; true when there was one. */
  delete(account: PublicKey): boolean;
  /** The owner's delete of the account's ladder, kept after the ladder is gone (see `Tombstone`). */
  tombstone(account: PublicKey): Tombstone | undefined;
  /**
   * Records the owner's delete of the account's ladder, signed at `issued`, by `owner`. Durable when it returns. It moves forward only for
   * the same owner; a delete by another owner replaces the one kept.
   */
  markDeleted(account: PublicKey, issued: number, owner: PublicKey): void;
  /** Forgets deletes signed more than `olderThanSecs` before `now`; returns how many went. */
  pruneDeleted(now: number, olderThanSecs: number): number;
  /** Positions with a ladder for this owner. */
  countByOwner(owner: PublicKey): number;
  /** Positions whose ladder names watchtower key `key`. */
  countByKey(key: PublicKey): number;
  size(): number;
  all(): StoredLadder[];
}

const EXT = ".rswl";
/** The upload time sits beside the ladder in `<account>.rswl.issued`, as decimal unix seconds. */
const ISSUED = ".issued";
/** A delete is kept in `<account>.deleted`, as "<delete issued> <owner>", until no signed message from before it is fresh. */
const DELETED = ".deleted";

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

function entry(bytes: Uint8Array, issued = 0): StoredLadder {
  return { ladder: decodeLadder(bytes), hash: ladderHash(bytes), bytes, issued };
}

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
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, join(dir, name));
  fsyncDir(dir);
}

export class MemoryLadderStore implements LadderStore {
  protected readonly rows = new Map<string, StoredLadder>();
  protected readonly gone = new Map<string, Tombstone>();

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
  put(bytes: Uint8Array, issued = 0): StoredLadder {
    const e = entry(Uint8Array.from(bytes), issued);
    this.rows.set(e.ladder.account.toBase58(), e);
    this.dropDeleteIfNewer(e.ladder.account.toBase58(), e.issued);
    return e;
  }
  /** A stored ladder clears the kept delete only when it was signed after that delete; an older one leaves it in force. */
  protected dropDeleteIfNewer(account: string, issued: number): boolean {
    const t = this.gone.get(account);
    if (!t || issued <= t.issued) return false;
    return this.gone.delete(account);
  }
  delete(account: PublicKey): boolean {
    return this.rows.delete(account.toBase58());
  }
  countByOwner(owner: PublicKey): number {
    let n = 0;
    for (const r of this.rows.values()) if (r.ladder.owner.equals(owner)) n++;
    return n;
  }
  countByKey(key: PublicKey): number {
    let n = 0;
    for (const r of this.rows.values()) if (r.ladder.watchtower.equals(key)) n++;
    return n;
  }
  size(): number {
    return this.rows.size;
  }
  all(): StoredLadder[] {
    return [...this.rows.values()];
  }
}

/** Ladders kept as files under `dir` (the service's data volume). */
export class LadderDir extends MemoryLadderStore {
  /** Files that did not decode at start-up and were renamed to `*.bad`. */
  readonly quarantined: string[] = [];

  constructor(private readonly dir: string) {
    super();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(dir)) {
      if (name.endsWith(DELETED)) {
        const t = (() => { try { return parseTombstone(readFileSync(join(dir, name), "utf8")); } catch { return undefined; } })();
        const account = name.slice(0, -DELETED.length);
        // A delete file that does not read is kept as it is; it names no account we could trust.
        if (t && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(account) && !this.rows.has(account)) this.gone.set(account, t);
        // The ladder was stored again and a crash came before the delete file was removed (W-I1): it no longer applies.
        else if (t && this.rows.has(account)) { try { unlinkSync(join(dir, name)); } catch { /* gone */ } }
        continue;
      }
      if (!name.endsWith(EXT)) continue;
      const path = join(dir, name);
      try {
        const e = entry(new Uint8Array(readFileSync(path)));
        if (`${e.ladder.account.toBase58()}${EXT}` !== name) throw new Error("file name does not match its account");
        try {
          const t = readFileSync(`${path}${ISSUED}`, "utf8");
          if (/^[0-9]{1,12}$/.test(t)) e.issued = Number(t);
        } catch {
          // no time recorded: 0, so any fresh delete applies
        }
        this.rows.set(e.ladder.account.toBase58(), e);
        // A ladder stored again after its delete: the delete no longer applies, whatever order the files were read in.
        if (this.gone.delete(e.ladder.account.toBase58())) { try { unlinkSync(join(dir, e.ladder.account.toBase58() + DELETED)); } catch { /* gone */ } }
      } catch {
        renameSync(path, `${path}.bad`);
        this.quarantined.push(name);
      }
    }
  }

  override put(bytes: Uint8Array, issued = 0): StoredLadder {
    const e = entry(Uint8Array.from(bytes), issued);
    const name = `${e.ladder.account.toBase58()}${EXT}`;
    // The time first: a crash between the two writes leaves the old ladder with the newer time, which only makes old deletes stricter.
    writeAtomic(this.dir, `${name}${ISSUED}`, Buffer.from(String(e.issued)));
    writeAtomic(this.dir, name, e.bytes);
    this.rows.set(e.ladder.account.toBase58(), e);
    const k = e.ladder.account.toBase58();
    if (this.dropDeleteIfNewer(k, e.issued)) {
      try { unlinkSync(join(this.dir, k + DELETED)); } catch { /* already gone */ }
    }
    return e;
  }

  override markDeleted(account: PublicKey, issued: number, owner: PublicKey): void {
    const before = this.gone.get(account.toBase58());
    super.markDeleted(account, issued, owner);
    const t = this.gone.get(account.toBase58())!;
    if (t !== before) writeAtomic(this.dir, account.toBase58() + DELETED, Buffer.from(tombstoneText(t)));
  }

  override pruneDeleted(now: number, olderThanSecs: number): number {
    const before = [...this.gone.keys()];
    const n = super.pruneDeleted(now, olderThanSecs);
    for (const k of before) if (!this.gone.has(k)) { try { unlinkSync(join(this.dir, k + DELETED)); } catch { /* already gone */ } }
    return n;
  }

  override delete(account: PublicKey): boolean {
    const had = super.delete(account);
    for (const f of [`${account.toBase58()}${EXT}`, `${account.toBase58()}${EXT}${ISSUED}`]) {
      try {
        unlinkSync(join(this.dir, f));
      } catch {
        // already gone
      }
    }
    return had;
  }
}
