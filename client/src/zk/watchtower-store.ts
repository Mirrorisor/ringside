/**
 * Where the watchtower keeps ladders (docs/watchtower.md section 8): one file per position, named by the account address, holding the
 * encoded ladder exactly as the owner signed it, beside a small file with the upload's signed time (so a delete signed before it cannot
 * remove it). Writes are atomic (temp file, fsync, rename), so a crash leaves the old ladder or the new one, never half of one. No IP
 * address, wallet signature or other request metadata is kept: only the ladder, which names its owner, and that time.
 *
 * The index (account -> owner, hash) is rebuilt from the files at start-up; a file that no longer decodes is moved aside, not served.
 */
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeSync } from "node:fs";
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

/** What the upload checks and the planner need from a store; `LadderDir` is the real one, tests use `MemoryLadderStore`. */
export interface LadderStore {
  get(account: PublicKey): StoredLadder | undefined;
  /** Stores (or replaces) the account's ladder, with the upload's signed time. */
  put(bytes: Uint8Array, issued?: number): StoredLadder;
  /** Removes the account's ladder; true when there was one. */
  delete(account: PublicKey): boolean;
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

function entry(bytes: Uint8Array, issued = 0): StoredLadder {
  return { ladder: decodeLadder(bytes), hash: ladderHash(bytes), bytes, issued };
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
}

export class MemoryLadderStore implements LadderStore {
  protected readonly rows = new Map<string, StoredLadder>();

  get(account: PublicKey): StoredLadder | undefined {
    return this.rows.get(account.toBase58());
  }
  put(bytes: Uint8Array, issued = 0): StoredLadder {
    const e = entry(Uint8Array.from(bytes), issued);
    this.rows.set(e.ladder.account.toBase58(), e);
    return e;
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
    return e;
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
