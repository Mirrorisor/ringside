/**
 * Where the watchtower keeps ladders (docs/watchtower.md section 8): one file per position, named by the account address, holding the
 * encoded ladder exactly as the owner signed it. Writes are atomic (temp file, fsync, rename), so a crash leaves the old ladder or the
 * new one, never half of one. No IP address, wallet signature or request metadata is kept: only the ladder, which names its owner.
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
}

/** What the upload checks and the planner need from a store; `LadderDir` is the real one, tests use `MemoryLadderStore`. */
export interface LadderStore {
  get(account: PublicKey): StoredLadder | undefined;
  /** Stores (or replaces) the account's ladder. */
  put(bytes: Uint8Array): StoredLadder;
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

function entry(bytes: Uint8Array): StoredLadder {
  return { ladder: decodeLadder(bytes), hash: ladderHash(bytes), bytes };
}

export class MemoryLadderStore implements LadderStore {
  protected readonly rows = new Map<string, StoredLadder>();

  get(account: PublicKey): StoredLadder | undefined {
    return this.rows.get(account.toBase58());
  }
  put(bytes: Uint8Array): StoredLadder {
    const e = entry(Uint8Array.from(bytes));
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
        this.rows.set(e.ladder.account.toBase58(), e);
      } catch {
        renameSync(path, `${path}.bad`);
        this.quarantined.push(name);
      }
    }
  }

  override put(bytes: Uint8Array): StoredLadder {
    const e = entry(Uint8Array.from(bytes));
    const name = `${e.ladder.account.toBase58()}${EXT}`;
    const tmp = join(this.dir, `.${name}.${process.pid}.tmp`);
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeSync(fd, e.bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, join(this.dir, name));
    this.rows.set(e.ladder.account.toBase58(), e);
    return e;
  }

  override delete(account: PublicKey): boolean {
    const had = super.delete(account);
    try {
      unlinkSync(join(this.dir, `${account.toBase58()}${EXT}`));
    } catch {
      // already gone
    }
    return had;
  }
}
