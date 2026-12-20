/**
 * What the watchtower's upload API keeps across restarts, in its data folder next to the ladders:
 *
 *   api-state.json   the last accepted read time per account (read marks), the rate-limit windows per address and per owner, the wrong
 *                    operator-token counts per address, and the ladder hashes whose proofs failed.
 *
 * Without it a restart forgot all of these, so a read signature accepted before the restart could be used again while still fresh, and
 * every rate limit started over. Address keys are stored as keyed hashes (a random salt kept in the same file), never as addresses.
 * Writes are atomic (temp file, fsync, rename) and owner-only, like the ladder files.
 */
import { createHmac, randomBytes } from "node:crypto";
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { join } from "node:path";

export interface Window {
  start: number;
  n: number;
}

export interface SavedLimiters {
  ip?: [string, Window][];
  owner?: [string, Window][];
  tokenFails?: [string, Window][];
  failed?: [string, number][];
}

export type LoadedMarks =
  | { status: "none" }
  | { status: "ok"; marks: [string, number][]; floor?: number }
  | { status: "bad"; reason: string };

export interface SavedState {
  marks: [string, number][];
  /** Owner reads signed at or before this time are refused (set when the saved marks could not be read at start-up). */
  floor?: number;
  limiters: SavedLimiters;
}

export interface ApiStateStore {
  loadMarks(): LoadedMarks;
  loadLimiters(): SavedLimiters | undefined;
  /** The key an address (or other limiter key) is stored under. */
  keyFor(kind: "ip" | "token", key: string): string;
  save(s: SavedState): void;
}

const FILE = "api-state.json";
const isTime = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function windows(v: unknown): [string, Window][] | undefined {
  if (v === undefined) return [];
  if (!Array.isArray(v)) return undefined;
  const out: [string, Window][] = [];
  for (const e of v) {
    if (!Array.isArray(e) || typeof e[0] !== "string" || !e[1] || !isTime(e[1].start) || !isTime(e[1].n)) return undefined;
    out.push([e[0], { start: e[1].start, n: e[1].n }]);
  }
  return out;
}

/** The API state file in `dir` (the watchtower's data folder). */
export class ApiStateFile implements ApiStateStore {
  private salt: string;
  private cache: { marks?: unknown; floor?: unknown; limiters?: unknown } | undefined;
  private bad: string | undefined;

  constructor(private readonly dir: string) {
    let text: string | undefined;
    try {
      text = readFileSync(join(dir, FILE), "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.bad = "unreadable";
    }
    if (text !== undefined) {
      try {
        const j = JSON.parse(text) as Record<string, unknown>;
        if (!j || typeof j !== "object" || j.v !== 1) this.bad = "format";
        else this.cache = j;
      } catch {
        this.bad = "not JSON";
      }
    }
    this.salt = typeof (this.cache as { salt?: unknown } | undefined)?.salt === "string" && /^[0-9a-f]{64}$/.test((this.cache as { salt: string }).salt)
      ? (this.cache as { salt: string }).salt
      : randomBytes(32).toString("hex");
  }

  loadMarks(): LoadedMarks {
    if (this.bad) return { status: "bad", reason: this.bad };
    if (!this.cache) return { status: "none" };
    const m = this.cache.marks;
    if (!Array.isArray(m)) return { status: "bad", reason: "marks missing" };
    const marks: [string, number][] = [];
    for (const e of m) {
      if (!Array.isArray(e) || typeof e[0] !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(e[0]) || !isTime(e[1])) return { status: "bad", reason: "marks malformed" };
      marks.push([e[0], e[1]]);
    }
    const floor = this.cache.floor;
    if (floor !== undefined && !isTime(floor)) return { status: "bad", reason: "floor malformed" };
    return { status: "ok", marks, ...(floor !== undefined ? { floor: floor as number } : {}) };
  }

  loadLimiters(): SavedLimiters | undefined {
    const l = this.cache?.limiters;
    if (!l || typeof l !== "object") return undefined;
    const o = l as Record<string, unknown>;
    const ip = windows(o.ip), owner = windows(o.owner), tokenFails = windows(o.tokenFails);
    const failed: [string, number][] = [];
    if (o.failed !== undefined) {
      if (!Array.isArray(o.failed)) return undefined;
      for (const e of o.failed) {
        if (!Array.isArray(e) || typeof e[0] !== "string" || !isTime(e[1])) return undefined;
        failed.push([e[0], e[1]]);
      }
    }
    if (!ip || !owner || !tokenFails) return undefined;
    return { ip, owner, tokenFails, failed };
  }

  keyFor(kind: "ip" | "token", key: string): string {
    return createHmac("sha256", Buffer.from(this.salt, "hex")).update(`${kind}:${key}`).digest("hex").slice(0, 32);
  }

  save(s: SavedState): void {
    const body = JSON.stringify({ v: 1, salt: this.salt, marks: s.marks, ...(s.floor !== undefined ? { floor: s.floor } : {}), limiters: s.limiters });
    const tmp = join(this.dir, `.${FILE}.${process.pid}.tmp`);
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeSync(fd, body);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, join(this.dir, FILE));
    this.bad = undefined;
  }
}
