/**
 * Sponsorship budgets: request counts per hour and lamports spent per day,
 * keyed by trading account, client and "global".
 *
 * MemoryBudget keeps them in this process (one relayer). RedisBudget keeps
 * them in Redis so several relayer instances share the same limits; it speaks
 * the Redis protocol directly over TCP (no client library), using only
 * ZADD / ZREMRANGEBYSCORE / ZCARD / PEXPIRE for hourly counts and INCRBY /
 * GET / PEXPIRE for daily spend. Limits are soft across instances: two
 * relayers can both pass a check in the same instant, by at most one request.
 */
import { connect, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { randomBytes } from "node:crypto";
import { appendFileSync, closeSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { resolve as resolvePath } from "node:path";

export interface BudgetStore {
  countLastHour(key: string): Promise<number>;
  spentToday(key: string): Promise<bigint>;
  record(keys: string[], lamports: bigint): Promise<void>;
}

const HOUR = 3_600_000;
const DAY = 86_400_000;
const today = () => Math.floor(Date.now() / DAY);

export class MemoryBudget implements BudgetStore {
  protected hourly = new Map<string, number[]>();
  protected daily = new Map<string, bigint>();
  protected day = today();

  protected roll() {
    if (today() !== this.day) {
      this.day = today();
      this.daily.clear();
    }
  }
  async countLastHour(key: string) {
    const cut = Date.now() - HOUR;
    const xs = (this.hourly.get(key) ?? []).filter((t) => t > cut);
    this.hourly.set(key, xs);
    return xs.length;
  }
  async spentToday(key: string) {
    this.roll();
    return this.daily.get(key) ?? 0n;
  }
  async record(keys: string[], lamports: bigint) {
    this.roll();
    for (const k of keys) {
      this.hourly.set(k, [...(this.hourly.get(k) ?? []), Date.now()]);
      this.daily.set(k, (this.daily.get(k) ?? 0n) + lamports);
    }
  }
}

type Reply = string | number | null | Reply[] | Error;

/** Minimal Redis (RESP2) client: one connection, commands answered in order. */
export class RespClient {
  private sock!: Socket;
  private buf = Buffer.alloc(0);
  private waiting: ((r: Reply) => void)[] = [];
  private ready!: Promise<void>;
  private dead = false;
  private closed = false;

  constructor(private url: string) {
    this.open();
  }

  /** (Re)connects; a dropped connection is reopened on the next command. */
  private open() {
    this.dead = false;
    this.buf = Buffer.alloc(0);
    const u = new URL(this.url);
    const tls = u.protocol === "rediss:";
    const port = Number(u.port || 6379);
    this.sock = tls ? tlsConnect({ host: u.hostname, port, servername: u.hostname }) : connect({ host: u.hostname, port });
    this.sock.on("data", (d) => this.onData(d));
    this.sock.on("error", (e) => this.failAll(e));
    this.sock.on("close", () => {
      this.dead = true;
      this.failAll(new Error("redis connection closed"));
    });
    this.ready = new Promise<void>((ok, fail) => {
      this.sock.once(tls ? "secureConnect" : "connect", () => ok());
      this.sock.once("error", fail);
    }).then(async () => {
      if (u.password) {
        const r = await this.cmd(u.username ? ["AUTH", decodeURIComponent(u.username), decodeURIComponent(u.password)] : ["AUTH", decodeURIComponent(u.password)]);
        if (r instanceof Error) throw r;
      }
    });
  }

  private failAll(e: Error) {
    for (const w of this.waiting.splice(0)) w(e);
  }

  private onData(d: Buffer) {
    this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      const parsed = RespClient.parse(this.buf, 0);
      if (!parsed) return;
      this.buf = this.buf.subarray(parsed[1]);
      this.waiting.shift()?.(parsed[0]);
    }
  }

  /** Parses one reply at `o`; null if incomplete. Returns [reply, nextOffset]. */
  static parse(b: Buffer, o: number): [Reply, number] | null {
    const eol = b.indexOf("\r\n", o);
    if (eol < 0) return null;
    const t = String.fromCharCode(b[o]);
    const line = b.toString("utf8", o + 1, eol);
    if (t === "+") return [line, eol + 2];
    if (t === "-") return [new Error(line), eol + 2];
    if (t === ":") return [Number(line), eol + 2];
    if (t === "$") {
      const n = Number(line);
      if (n < 0) return [null, eol + 2];
      if (b.length < eol + 2 + n + 2) return null;
      return [b.toString("utf8", eol + 2, eol + 2 + n), eol + 2 + n + 2];
    }
    if (t === "*") {
      const n = Number(line);
      if (n < 0) return [null, eol + 2];
      const out: Reply[] = [];
      let at = eol + 2;
      for (let i = 0; i < n; i++) {
        const p = RespClient.parse(b, at);
        if (!p) return null;
        out.push(p[0]);
        at = p[1];
      }
      return [out, at];
    }
    throw new Error(`unexpected redis reply type ${t}`);
  }

  private cmd(args: string[]): Promise<Reply> {
    let wire = `*${args.length}\r\n`;
    for (const a of args) wire += `$${Buffer.byteLength(a)}\r\n${a}\r\n`;
    return new Promise((ok) => {
      this.waiting.push(ok);
      this.sock.write(wire);
    });
  }

  async call(...args: (string | number | bigint)[]): Promise<Reply> {
    if (this.dead && !this.closed) this.open();
    await this.ready;
    const r = await this.cmd(args.map(String));
    if (r instanceof Error) throw r;
    return r;
  }

  close() {
    this.closed = true;
    this.sock.end();
  }
}

/**
 * MemoryBudget persisted to a small JSON file after every record, so a restart
 * does not reset the day's spend. Takes the single-instance lock `<path>.lock`
 * (see lockStateFile) so a second instance on the same state refuses to start.
 * Writes are atomic (temp file + rename). Single instance only: use RedisBudget to share.
 */
export class FileBudget extends MemoryBudget {
  private lock: StateLock;

  constructor(private path: string, lockOptions?: LockOptions) {
    super();
    this.lock = lockStateFile(path, lockOptions);
    this.load();
  }

  private load() {
    let raw: string;
    try {
      raw = readFileSync(this.path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw e;
    }
    const s = JSON.parse(raw) as { day?: number; daily?: Record<string, string>; hourly?: Record<string, number[]> };
    const cut = Date.now() - HOUR;
    for (const [k, ts] of Object.entries(s.hourly ?? {})) {
      const xs = (Array.isArray(ts) ? ts : []).filter((t) => typeof t === "number" && t > cut);
      if (xs.length) this.hourly.set(k, xs);
    }
    if (s.day === today()) for (const [k, v] of Object.entries(s.daily ?? {})) this.daily.set(k, BigInt(v));
  }

  private save() {
    const cut = Date.now() - HOUR;
    const hourly: Record<string, number[]> = {};
    for (const [k, ts] of this.hourly) {
      const xs = ts.filter((t) => t > cut);
      if (xs.length) hourly[k] = xs;
      else this.hourly.delete(k);
    }
    const daily: Record<string, string> = {};
    for (const [k, v] of this.daily) daily[k] = v.toString();
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ day: this.day, daily, hourly }), { mode: 0o600 });
    renameSync(tmp, this.path);
  }

  async record(keys: string[], lamports: bigint) {
    await super.record(keys, lamports);
    this.save();
  }

  /** Releases the lock (also done on process exit and on SIGTERM or SIGINT). */
  close() {
    this.lock.release();
  }
}

/** The one Redis call RedisBudget needs, so another client library can be injected. */
export interface RedisLike {
  call(...args: (string | number | bigint)[]): Promise<unknown>;
}

export class RedisBudget implements BudgetStore {
  constructor(private redis: RedisLike, private prefix = "ringside:relayer:") {}

  async countLastHour(key: string) {
    const k = `${this.prefix}h:${key}`;
    await this.redis.call("ZREMRANGEBYSCORE", k, "-inf", Date.now() - HOUR);
    return Number(await this.redis.call("ZCARD", k));
  }
  async spentToday(key: string) {
    const v = await this.redis.call("GET", `${this.prefix}d:${today()}:${key}`);
    return v === null ? 0n : BigInt(v as string);
  }
  async record(keys: string[], lamports: bigint) {
    const now = Date.now();
    for (const key of keys) {
      const h = `${this.prefix}h:${key}`;
      await this.redis.call("ZADD", h, now, `${now}:${randomBytes(4).toString("hex")}`);
      await this.redis.call("PEXPIRE", h, HOUR);
      const d = `${this.prefix}d:${today()}:${key}`;
      await this.redis.call("INCRBY", d, lamports);
      await this.redis.call("PEXPIRE", d, 2 * DAY);
    }
  }
}

/**
 * One-time keys (x402 payment nonces, spent credits). `burn` answers true for
 * the first caller only, so two instances can't both accept the same key.
 * `isSpent` is a read-only look for checks that must not consume the key.
 */
export interface SpentStore {
  burn(key: string, ttlSeconds: number): Promise<boolean>;
  isSpent(key: string): Promise<boolean>;
  /** Frees a burned key, for a payment proven not to have landed. Optional: without it the key stays burned. */
  release?(key: string): Promise<void>;
}

/** Small keyed records that outlive a request (an unconfirmed settle's signature, for re-polling). */
export interface PendingStore {
  put(key: string, value: string, ttlSeconds: number): Promise<void>;
  /** Stores only if the key is absent (atomic: SET NX). True if this call stored it. */
  add(key: string, value: string, ttlSeconds: number): Promise<boolean>;
  get(key: string): Promise<string | null>;
  /** Live keys starting with `prefix` (for a sweep; may be slow on a big store). */
  keys(prefix: string): Promise<string[]>;
  /** Live entries starting with `prefix`, read in one pass where the store can (a sweep). */
  entries(prefix: string): Promise<Array<[string, string]>>;
  del(key: string): Promise<void>;
}

export class MemoryPending implements PendingStore {
  private m = new Map<string, { v: string; until: number }>();
  private lastSweep = Date.now();
  /** `maxEntries` bounds memory: past it the oldest entry goes. Expired entries are swept about once a minute. */
  constructor(private maxEntries = 100_000) {}
  private sweep(now: number) {
    if (now - this.lastSweep >= 60_000) {
      this.lastSweep = now;
      for (const [k, e] of this.m) if (e.until <= now) this.m.delete(k);
    }
    while (this.m.size >= this.maxEntries) this.m.delete(this.m.keys().next().value as string);
  }
  async put(key: string, value: string, ttlSeconds: number) {
    this.sweep(Date.now());
    this.m.delete(key);
    this.m.set(key, { v: value, until: Date.now() + Math.max(1, ttlSeconds) * 1000 });
  }
  async add(key: string, value: string, ttlSeconds: number) {
    // Check and set in one synchronous step: two adds in the same tick cannot both win.
    const e = this.m.get(key);
    if (e && e.until > Date.now()) return false;
    this.sweep(Date.now());
    this.m.delete(key);
    this.m.set(key, { v: value, until: Date.now() + Math.max(1, ttlSeconds) * 1000 });
    return true;
  }
  async get(key: string) {
    const e = this.m.get(key);
    if (!e) return null;
    if (e.until <= Date.now()) {
      this.m.delete(key);
      return null;
    }
    return e.v;
  }
  async keys(prefix: string) {
    const now = Date.now();
    return [...this.m].filter(([k, e]) => k.startsWith(prefix) && e.until > now).map(([k]) => k);
  }
  async entries(prefix: string): Promise<Array<[string, string]>> {
    const now = Date.now();
    return [...this.m].filter(([k, e]) => k.startsWith(prefix) && e.until > now).map(([k, e]) => [k, e.v]);
  }
  async del(key: string) {
    this.m.delete(key);
  }
}

/** One JSON file (mode 600), rewritten atomically: survives a restart of a single instance. */
export class FilePending implements PendingStore {
  constructor(private path: string) {}
  private load(): Record<string, { v: string; until: number }> {
    try {
      return JSON.parse(readFileSync(this.path, "utf8"));
    } catch {
      return {};
    }
  }
  private save(d: Record<string, { v: string; until: number }>) {
    const now = Date.now();
    for (const k of Object.keys(d)) if (d[k].until <= now) delete d[k];
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(d), { mode: 0o600 });
    renameSync(tmp, this.path);
  }
  async put(key: string, value: string, ttlSeconds: number) {
    const d = this.load();
    d[key] = { v: value, until: Date.now() + Math.max(1, ttlSeconds) * 1000 };
    this.save(d);
  }
  async add(key: string, value: string, ttlSeconds: number) {
    const d = this.load();
    if (d[key] && d[key].until > Date.now()) return false;
    d[key] = { v: value, until: Date.now() + Math.max(1, ttlSeconds) * 1000 };
    this.save(d);
    return true;
  }
  async get(key: string) {
    const e = this.load()[key];
    return e && e.until > Date.now() ? e.v : null;
  }
  async keys(prefix: string) {
    const now = Date.now();
    return Object.entries(this.load()).filter(([k, e]) => k.startsWith(prefix) && e.until > now).map(([k]) => k);
  }
  async entries(prefix: string): Promise<Array<[string, string]>> {
    const now = Date.now();
    return Object.entries(this.load()).filter(([k, e]) => k.startsWith(prefix) && e.until > now).map(([k, e]) => [k, e.v]);
  }
  async del(key: string) {
    const d = this.load();
    delete d[key];
    this.save(d);
  }
}

export class RedisPending implements PendingStore {
  constructor(private redis: RedisLike, private prefix = "ringside:pending:") {}
  async put(key: string, value: string, ttlSeconds: number) {
    await this.redis.call("SET", this.prefix + key, value, "EX", Math.max(1, Math.ceil(ttlSeconds)));
  }
  async add(key: string, value: string, ttlSeconds: number) {
    return (await this.redis.call("SET", this.prefix + key, value, "NX", "EX", Math.max(1, Math.ceil(ttlSeconds)))) === "OK";
  }
  async get(key: string) {
    const r = await this.redis.call("GET", this.prefix + key);
    return typeof r === "string" ? r : null;
  }
  async keys(prefix: string) {
    const out: string[] = [];
    let cursor = "0";
    do {
      const r = (await this.redis.call("SCAN", cursor, "MATCH", this.prefix + prefix + "*", "COUNT", 500)) as [string, string[]];
      cursor = String(r[0]);
      for (const k of r[1] ?? []) out.push(k.slice(this.prefix.length));
    } while (cursor !== "0");
    return out;
  }
  async entries(prefix: string): Promise<Array<[string, string]>> {
    const out: Array<[string, string]> = [];
    for (const k of await this.keys(prefix)) {
      const v = await this.get(k);
      if (v !== null) out.push([k, v]);
    }
    return out;
  }
  async del(key: string) {
    await this.redis.call("DEL", this.prefix + key);
  }
}

/** Single-process spent store (tests, one instance). */
export class MemorySpent implements SpentStore {
  private until = new Map<string, number>();
  private lastSweep = Date.now();

  private sweep(now: number) {
    if (now - this.lastSweep < 60_000) return;
    this.lastSweep = now;
    for (const [k, t] of this.until) if (t <= now) this.until.delete(k);
  }
  async isSpent(key: string) {
    const t = this.until.get(key);
    return t !== undefined && t > Date.now();
  }
  async release(key: string) {
    this.until.delete(key);
  }
  async burn(key: string, ttlSeconds: number) {
    const now = Date.now();
    this.sweep(now);
    // No await between the check and the set: two burns of one key in the same tick must not both win.
    const t = this.until.get(key);
    if (t !== undefined && t > now) return false;
    this.until.set(key, now + Math.max(1, Math.ceil(ttlSeconds)) * 1000);
    return true;
  }
}

/**
 * Shared spent store: a burn is `SET key 1 NX EX <ttl>`, atomic across
 * instances. A Redis error propagates, and callers treat it as spent (refuse).
 */
export class RedisSpent implements SpentStore {
  constructor(private redis: RedisLike, private prefix = "ringside:spent:") {}

  async isSpent(key: string) {
    return Number(await this.redis.call("EXISTS", this.prefix + key)) > 0;
  }
  async release(key: string) {
    await this.redis.call("DEL", this.prefix + key);
  }
  async burn(key: string, ttlSeconds: number) {
    const r = await this.redis.call("SET", this.prefix + key, "1", "NX", "EX", Math.max(1, Math.ceil(ttlSeconds)));
    return r === "OK";
  }
}

// ---------------------------------------------------------------------------
// Attempt counters (the credit issuer's unpaid-attempt cap)
// ---------------------------------------------------------------------------

/** One reserved attempt: "id" names it so it can be given back, "t" is when it was reserved (ms). */
export type AttemptSlot = { id: string; t: number; /** The bucket the attempt was counted under. */ under?: string; /** True if that is an overflow (prefix) bucket. */ ov?: boolean };

/**
 * Sliding-window attempt counters per key, for limits that must hold across instances and restarts.
 * reserve counts the live attempts of key; if fewer than max are live it records one more and returns its
 * slot, else null. release gives a slot back (an attempt that turned out not to count).
 * overflow, when set, takes the attempts of a key that is not tracked yet once maxKeys keys are tracked:
 * they are counted under overflow.key, which the caller derives from the key's address prefix (a /48 for IPv6, a /24
 * for IPv4), so a flood from one prefix fills only that prefix's bucket (cap overflow.max, default max). Never one bucket
 * for everybody. Overflow buckets are bounded too (maxOverflowKeys, default 4 x maxKeys): past that a new prefix is refused.
 * A full table never forgets a tracked key's attempts: only buckets with no live attempt are evicted, oldest first.
 */
export interface AttemptStore {
  reserve(key: string, max: number, windowMs: number, now: number, overflow?: { key: string; maxKeys: number; max?: number; maxOverflowKeys?: number }): Promise<AttemptSlot | null>;
  release(key: string, slot: AttemptSlot): Promise<void>;
}

type Windows = Map<string, AttemptSlot[]>;

function liveOf(xs: AttemptSlot[] | undefined, windowMs: number, now: number) {
  return (xs ?? []).filter((x) => x.t > now - windowMs);
}

/** Work counters, so tests can show that the cost of a request does not grow with the table. */
export interface AttemptStats {
  /** Entries looked at while evicting idle ones. */
  visited: number;
  bytesWritten: number;
  appends: number;
  compactions: number;
}

/**
 * Single-process attempt counters, in memory.
 * Address buckets (m) and overflow buckets (o, one per address prefix) are each kept in the order they were last used,
 * oldest first, so idle ones (no live attempt) are evicted from the front in O(1) each, and the table size is the count.
 */
export class MemoryAttempts implements AttemptStore {
  protected m: Windows = new Map();
  protected o: Windows = new Map();
  readonly stats: AttemptStats = { visited: 0, bytesWritten: 0, appends: 0, compactions: 0 };

  /** Drops idle buckets (no live attempt) from the old end. A bucket with a live attempt is never dropped, so no limit is reset. */
  protected evictIdle(windowMs: number, now: number) {
    for (const w of [this.m, this.o]) {
      for (const [k, xs] of w) {
        this.stats.visited++;
        if (liveOf(xs, windowMs, now).length) break;
        w.delete(k);
      }
    }
  }

  protected take(key: string, max: number, windowMs: number, now: number, overflow?: { key: string; maxKeys: number; max?: number; maxOverflowKeys?: number }): AttemptSlot | null {
    let w = this.m, k = key, cap = max, ov = false;
    let xs = liveOf(w.get(k), windowMs, now);
    // A key with live attempts of its own is always counted under its own key. A new key goes to its prefix's
    // bucket once the table is full, and that bucket is shared only by the addresses of that prefix.
    if (overflow && !xs.length && this.m.size >= overflow.maxKeys) {
      w = this.o;
      k = overflow.key;
      cap = overflow.max ?? max;
      ov = true;
      xs = liveOf(w.get(k), windowMs, now);
      // Both tables full of live prefixes: refuse the new one (fail closed) rather than share one global bucket.
      if (!xs.length && w.size >= (overflow.maxOverflowKeys ?? overflow.maxKeys * 4)) return null;
    }
    if (xs.length >= cap) {
      if (xs.length) w.set(k, xs);
      else w.delete(k);
      return null;
    }
    const slot: AttemptSlot = { id: randomBytes(8).toString("hex"), t: now, under: k, ...(ov ? { ov: true } : {}) };
    xs.push(slot);
    w.delete(k); // move to the young end
    w.set(k, xs);
    return slot;
  }

  protected drop(slot: AttemptSlot) {
    const find = (w: Windows, k: string | undefined) => {
      if (k === undefined) return false;
      const xs = w.get(k);
      if (!xs || !xs.some((x) => x.id === slot.id)) return false;
      const rest = xs.filter((x) => x.id !== slot.id);
      if (rest.length) w.set(k, rest);
      else w.delete(k);
      return true;
    };
    if (find(slot.ov ? this.o : this.m, slot.under)) return;
    // A slot from before a restart carries no bucket: look for its id.
    for (const w of [this.m, this.o]) for (const k of [...w.keys()]) if (find(w, k)) return;
  }

  async reserve(key: string, max: number, windowMs: number, now: number, overflow?: { key: string; maxKeys: number; max?: number; maxOverflowKeys?: number }) {
    this.evictIdle(windowMs, now);
    // No await before the slot is taken: concurrent callers in one process are counted one after another.
    return this.take(key, max, windowMs, now, overflow);
  }
  async release(key: string, slot: AttemptSlot) {
    this.drop(slot);
  }
  get size() {
    return this.m.size + this.o.size;
  }
}

/**
 * Attempt counters kept in an append-only log (mode 600): one line per reserve or release, so an attempt costs one small
 * append however big the table is. The log is replayed at start, so a restart of a single process keeps the limits, and
 * it is rewritten from the live attempts (temp file + rename) when as many lines again as it held at the last rewrite
 * have been appended, which keeps its size bounded by the live table. A torn last line (a crash mid-append) is skipped.
 */
export class FileAttempts extends MemoryAttempts {
  private windowMs = 0;
  private lastNow = 0;
  private linesSince = 0;
  private baseLines = 0;
  private compactEvery: number;
  constructor(private path: string, opts: { compactEvery?: number } = {}) {
    super();
    this.compactEvery = Math.max(1, opts.compactEvery ?? 1_000);
    if (this.load()) this.rewrite(); // a torn line or an old snapshot: leave a clean log to append to
  }
  /** Replays the log. True if the file needs rewriting (anything but clean log lines). */
  private load(): boolean {
    let raw: string;
    try {
      raw = readFileSync(this.path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
      // An unreadable file starts empty rather than stopping the service; the windows are short.
      console.warn("[attempts] cannot read " + this.path + ": starting with empty counters");
      return false;
    }
    let dirty = raw.length > 0 && !raw.endsWith("\n");
    const put = (w: Windows, k: string, slot: AttemptSlot) => {
      const xs = w.get(k) ?? [];
      xs.push(slot);
      w.delete(k);
      w.set(k, xs);
    };
    for (const line of raw.split("\n")) {
      if (!line) continue;
      let r: unknown;
      try {
        r = JSON.parse(line);
      } catch {
        dirty = true;
        continue;
      }
      const o = r as { op?: string; k?: string; id?: string; t?: number; ov?: number };
      if (o && o.op === "r" && typeof o.k === "string" && typeof o.id === "string" && typeof o.t === "number") {
        put(o.ov ? this.o : this.m, o.k, { id: o.id, t: o.t, under: o.k, ...(o.ov ? { ov: true } : {}) });
        this.baseLines++;
      } else if (o && o.op === "x" && typeof o.id === "string") {
        this.drop({ id: o.id, t: 0 });
        this.baseLines++;
      } else if (o && typeof o === "object" && !o.op) {
        // The old format: one snapshot object of key -> slots.
        dirty = true;
        for (const [k, xs] of Object.entries(o as Record<string, unknown>)) {
          const ok = (Array.isArray(xs) ? xs : []).filter((x) => x && typeof x.id === "string" && typeof x.t === "number") as AttemptSlot[];
          if (ok.length) this.m.set(k, ok.map((x) => ({ ...x, under: k })));
        }
      } else dirty = true;
    }
    return dirty;
  }
  private append(rec: object) {
    const line = JSON.stringify(rec) + "\n";
    appendFileSync(this.path, line, { mode: 0o600 });
    this.stats.appends++;
    this.stats.bytesWritten += Buffer.byteLength(line);
    this.linesSince++;
  }
  /** Rewrites the log from the live attempts. Costs one pass over the table, once per as many appends as the table holds. */
  private rewrite() {
    if (this.windowMs) {
      for (const w of [this.m, this.o]) {
        for (const [k, xs] of w) {
          const live = liveOf(xs, this.windowMs, this.lastNow);
          if (live.length) w.set(k, live);
          else w.delete(k);
        }
      }
    }
    const lines: string[] = [];
    for (const [w, ov] of [[this.m, 0], [this.o, 1]] as const) for (const [k, xs] of w) for (const x of xs) lines.push(JSON.stringify({ op: "r", k, id: x.id, t: x.t, ...(ov ? { ov } : {}) }));
    const body = lines.length ? lines.join("\n") + "\n" : "";
    const tmp = this.path + "." + process.pid + ".tmp";
    writeFileSync(tmp, body, { mode: 0o600 });
    renameSync(tmp, this.path);
    this.stats.compactions++;
    this.stats.bytesWritten += Buffer.byteLength(body);
    this.baseLines = lines.length;
    this.linesSince = 0;
  }
  private maybeRewrite() {
    if (this.windowMs && this.linesSince >= Math.max(this.compactEvery, this.baseLines)) this.rewrite();
  }
  async reserve(key: string, max: number, windowMs: number, now: number, overflow?: { key: string; maxKeys: number; max?: number; maxOverflowKeys?: number }) {
    this.windowMs = Math.max(this.windowMs, windowMs);
    this.lastNow = Math.max(this.lastNow, now);
    const slot = await super.reserve(key, max, windowMs, now, overflow);
    if (!slot) return null;
    try {
      this.append({ op: "r", k: slot.under, id: slot.id, t: slot.t, ...(slot.ov ? { ov: 1 } : {}) });
    } catch (e) {
      this.drop(slot); // never report an attempt that was not saved
      throw e;
    }
    this.maybeRewrite();
    return slot;
  }
  async release(key: string, slot: AttemptSlot) {
    await super.release(key, slot);
    this.append({ op: "x", id: slot.id });
    this.maybeRewrite();
  }
}

/**
 * Reserve script, O(log n) in the table size: no SCAN. Each address bucket is a sorted set of attempt times, and an index
 * sorted set (bucket -> time last used) says which buckets are live: idle ones are dropped from it by score, and its size is the
 * table size. A new address goes to its prefix's overflow bucket once the table is full; a bucket with live attempts is never dropped.
 * KEYS: 1 the address bucket, 2 the address index, 3 the overflow bucket (the address bucket itself for none), 4 the overflow index.
 * ARGV: now, window, max, maxKeys, slot id, overflow cap, maxOverflowKeys.
 * Returns {bucket, 0 or 1 for overflow}, or false when a cap is reached.
 */
const RESERVE_LUA = [
  "local now, win, max, maxk = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4])",
  "local omax, maxo = tonumber(ARGV[6]), tonumber(ARGV[7])",
  "local cut = now - win",
  "redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', cut)",
  "redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', cut)",
  "if KEYS[3] ~= KEYS[1] and redis.call('ZCARD', KEYS[1]) == 0 and redis.call('ZCARD', KEYS[2]) >= maxk then",
  "  redis.call('ZREMRANGEBYSCORE', KEYS[4], '-inf', cut)",
  "  redis.call('ZREMRANGEBYSCORE', KEYS[3], '-inf', cut)",
  "  local n = redis.call('ZCARD', KEYS[3])",
  "  if n == 0 and redis.call('ZCARD', KEYS[4]) >= maxo then return false end",
  "  if n >= omax then return false end",
  "  redis.call('ZADD', KEYS[3], now, ARGV[5])",
  "  redis.call('PEXPIRE', KEYS[3], win)",
  "  redis.call('ZADD', KEYS[4], now, KEYS[3])",
  "  redis.call('PEXPIRE', KEYS[4], win)",
  "  return {KEYS[3], 1}",
  "end",
  "if redis.call('ZCARD', KEYS[1]) >= max then return false end",
  "redis.call('ZADD', KEYS[1], now, ARGV[5])",
  "redis.call('PEXPIRE', KEYS[1], win)",
  "redis.call('ZADD', KEYS[2], now, KEYS[1])",
  "redis.call('PEXPIRE', KEYS[2], win)",
  "return {KEYS[1], 0}",
].join("\n");

/** Give a slot back; when its bucket is then empty, take it out of the index. KEYS: bucket, index. ARGV: slot id. */
const RELEASE_LUA = [
  "redis.call('ZREM', KEYS[1], ARGV[1])",
  "if redis.call('ZCARD', KEYS[1]) == 0 then redis.call('ZREM', KEYS[2], KEYS[1]) end",
  "return 1",
].join("\n");

/** Shared attempt counters in Redis: each bucket is a sorted set of attempt times, and one script reserves atomically. */
export class RedisAttempts implements AttemptStore {
  constructor(private redis: RedisLike, private prefix = "ringside:attempts:") {}
  private get idxA() { return this.prefix + "~idx:a"; }
  private get idxO() { return this.prefix + "~idx:o"; }
  async reserve(key: string, max: number, windowMs: number, now: number, overflow?: { key: string; maxKeys: number; max?: number; maxOverflowKeys?: number }) {
    const slot: AttemptSlot = { id: randomBytes(8).toString("hex"), t: now };
    const k1 = this.prefix + key;
    const r = await this.redis.call("EVAL", RESERVE_LUA, 4, k1, this.idxA, overflow ? this.prefix + overflow.key : k1, this.idxO, now, windowMs, max, overflow?.maxKeys ?? 0, slot.id, overflow?.max ?? max, overflow ? (overflow.maxOverflowKeys ?? overflow.maxKeys * 4) : 0);
    if (!Array.isArray(r) || r.length < 2) return null;
    slot.under = String(r[0]).slice(this.prefix.length);
    if (Number(r[1])) slot.ov = true;
    return slot;
  }
  async release(key: string, slot: AttemptSlot) {
    const under = slot.under ?? key;
    await this.redis.call("EVAL", RELEASE_LUA, 2, this.prefix + under, slot.ov ? this.idxO : this.idxA, slot.id);
  }
}

// ---------------------------------------------------------------------------
// Spent keys that survive a restart of one process
// ---------------------------------------------------------------------------

/** Single-process spent store kept in one JSON file (mode 600), so a restart does not forget burned keys. */
export class FileSpent implements SpentStore {
  private until = new Map<string, number>();
  constructor(private path: string) {
    try {
      const s = JSON.parse(readFileSync(path, "utf8")) as Record<string, number>;
      const now = Date.now();
      for (const [k, t] of Object.entries(s)) if (typeof t === "number" && t > now) this.until.set(k, t);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Cannot read the spent-key file " + path + ": " + (e as Error).message);
    }
  }
  private save() {
    const now = Date.now();
    const out: Record<string, number> = {};
    for (const [k, t] of this.until) {
      if (t > now) out[k] = t;
      else this.until.delete(k);
    }
    const tmp = this.path + "." + process.pid + ".tmp";
    writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 });
    renameSync(tmp, this.path);
  }
  async isSpent(key: string) {
    const t = this.until.get(key);
    return t !== undefined && t > Date.now();
  }
  async release(key: string) {
    if (!this.until.delete(key)) return;
    this.save();
  }
  async burn(key: string, ttlSeconds: number) {
    const now = Date.now();
    const t = this.until.get(key);
    if (t !== undefined && t > now) return false;
    this.until.set(key, now + Math.max(1, Math.ceil(ttlSeconds)) * 1000);
    try {
      this.save();
    } catch (e) {
      this.until.delete(key);
      throw e;
    }
    return true;
  }
}

// ---------------------------------------------------------------------------
// One process per state file
// ---------------------------------------------------------------------------

export interface LockOptions {
  /** A lock whose heartbeat is older than this is stale and may be taken over (default 15 s, RINGSIDE_LOCK_STALE_SECONDS). */
  staleMs?: number;
  /** How often the holder refreshes its heartbeat (default a third of staleMs). */
  heartbeatMs?: number;
  /** Names this machine (default: hostname plus the machine id when there is one; RINGSIDE_HOST_ID overrides). */
  hostId?: string;
  /** Names this boot (default: the kernel's boot id). */
  bootId?: string;
  pid?: number;
  now?: () => number;
  /** Called when the lock was lost (another process took it: this one stalled for longer than staleMs). Default: log and exit. */
  onLost?: (why: string) => void;
}

export interface StateLock {
  readonly path: string;
  /** Gives the lock up (only if it is still ours). Safe to call twice. */
  release(): void;
}

type LockRecord = { hostId: string; bootId: string; pid: number; instanceId: string; startedAt: number; heartbeat: number };

function defaultHostId(): string {
  if (process.env.RINGSIDE_HOST_ID) return process.env.RINGSIDE_HOST_ID;
  let machine = "";
  try {
    machine = readFileSync("/etc/machine-id", "utf8").trim().slice(0, 12);
  } catch {
    /* none (a container, or not Linux) */
  }
  return machine ? `${hostname()}:${machine}` : hostname();
}

function defaultBootId(): string {
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    return "unknown";
  }
}

const heldLocks = new Set<HeldLock>();
let lockHooksInstalled = false;

/**
 * Releases every held lock when the process exits, and on SIGTERM or SIGINT. Node's default for those signals does not
 * run exit handlers, so a stopped container used to leave its lock behind. With no other handler for the signal this one
 * releases and then re-raises it (the process still ends by the signal). Where a service installs its own handler (it
 * drains, then exits), that handler owns shutdown and the exit event releases the lock.
 */
function installLockHooks() {
  if (lockHooksInstalled) return;
  lockHooksInstalled = true;
  process.on("exit", () => {
    for (const l of [...heldLocks]) l.release();
  });
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    const h = () => {
      if (process.listenerCount(sig) > 1) return;
      for (const l of [...heldLocks]) l.release();
      process.removeListener(sig, h);
      process.kill(process.pid, sig);
    };
    process.on(sig, h);
  }
}

class HeldLock implements StateLock {
  private timer: NodeJS.Timeout | undefined;
  private done = false;
  constructor(readonly path: string, private rec: LockRecord, private o: { staleMs: number; heartbeatMs: number; now: () => number; onLost: (why: string) => void }) {
    heldLocks.add(this);
    installLockHooks();
    this.timer = setInterval(() => this.beat(), o.heartbeatMs);
    this.timer.unref();
  }
  private ours(): boolean {
    try {
      return (JSON.parse(readFileSync(this.path, "utf8")) as LockRecord).instanceId === this.rec.instanceId;
    } catch {
      return false;
    }
  }
  private beat() {
    if (this.done) return;
    try {
      if (!this.ours()) {
        // Gone or replaced. Replaced means another process took over while this one stalled: it must stop.
        let present = true;
        try {
          statSync(this.path);
        } catch {
          present = false;
        }
        if (present) return this.lost("the lock now belongs to another process");
        // Deleted by hand: take it back if nobody else did.
        const fd = openSync(this.path, "wx", 0o600);
        writeFileSync(fd, JSON.stringify(this.rec));
        closeSync(fd);
        console.warn("[lock] " + this.path + " was removed; taken again");
      }
      this.rec = { ...this.rec, heartbeat: this.o.now() };
      const tmp = this.path + "." + this.rec.instanceId + ".tmp";
      writeFileSync(tmp, JSON.stringify(this.rec), { mode: 0o600 });
      renameSync(tmp, this.path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return this.lost("the lock was taken by another process");
      console.error("[lock] cannot refresh the heartbeat of " + this.path + ": " + (e as Error).message);
    }
  }
  private lost(why: string) {
    this.done = true;
    clearInterval(this.timer);
    heldLocks.delete(this);
    this.o.onLost("lost the single-instance lock " + this.path + ": " + why);
  }
  release() {
    if (this.done) return;
    this.done = true;
    clearInterval(this.timer);
    heldLocks.delete(this);
    try {
      if (this.ours()) unlinkSync(this.path);
    } catch {
      /* already gone */
    }
  }
  get pid() {
    return this.rec.pid;
  }
}

/** What a lock file says: a record, a bare PID from an older version, or unreadable; plus when it was last touched. */
function readLockFile(lock: string): { rec: Partial<LockRecord> | null; last: number } | null {
  let raw: string, mtime: number;
  try {
    raw = readFileSync(lock, "utf8");
    mtime = statSync(lock).mtimeMs;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  let rec: Partial<LockRecord> | null = null;
  try {
    const j = JSON.parse(raw);
    if (j && typeof j === "object") rec = j as Partial<LockRecord>;
    else if (Number.isInteger(j) && j > 0) rec = { pid: j };
  } catch {
    /* half-written or garbage: only its mtime tells */
  }
  // The newer of the heartbeat the holder wrote and the file's mtime (set by the file system's clock): a clock that
  // differs between hosts cannot make a live holder look dead.
  const beat = typeof rec?.heartbeat === "number" ? rec.heartbeat : 0;
  return { rec, last: Math.max(beat, mtime) };
}

/**
 * Takes the single-instance lock for a state file: `<path>.lock`, created exclusively (O_EXCL), holding
 * {hostId, bootId, pid, instanceId, startedAt, heartbeat}. The holder refreshes the heartbeat every few seconds.
 * - A lock whose heartbeat is older than staleMs is stale and is taken over, whatever its PID is: a PID means nothing
 *   after a container restart (the new process can have the old one's PID) or across hosts.
 * - A lock with a fresh heartbeat refuses the start. If it names another host, the state directory is shared between hosts: refused.
 * - A stale takeover is serialized by a second exclusive file, and re-checked inside it, so two starters cannot both win.
 * - Released on process exit, SIGTERM and SIGINT. After a kill -9 the lock is stale staleMs after the last heartbeat.
 * File stores need local, non-shared storage.
 */
export function lockStateFile(path: string, opts: LockOptions = {}): StateLock {
  const lock = path + ".lock";
  const staleMs = opts.staleMs ?? (Number(process.env.RINGSIDE_LOCK_STALE_SECONDS) > 0 ? Number(process.env.RINGSIDE_LOCK_STALE_SECONDS) * 1000 : 15_000);
  const now = opts.now ?? Date.now;
  const heartbeatMs = opts.heartbeatMs ?? Math.max(50, Math.floor(staleMs / 3));
  const rec: LockRecord = { hostId: opts.hostId ?? defaultHostId(), bootId: opts.bootId ?? defaultBootId(), pid: opts.pid ?? process.pid, instanceId: randomBytes(8).toString("hex"), startedAt: now(), heartbeat: now() };
  const refuse = (held: Partial<LockRecord> | null, last: number) => {
    const ago = Math.max(0, Math.round((now() - last) / 1000));
    const who = held?.pid !== undefined ? `pid ${held.pid}` : "an unknown process";
    if (held?.hostId && held.hostId !== rec.hostId) {
      return new Error(`Another instance on another host (${held.hostId}, ${who}) holds ${lock}, last heartbeat ${ago} s ago. Two hosts must not share one state directory: run one instance, or share state through Redis.`);
    }
    return new Error(`Another instance (${who}) holds ${lock}, last heartbeat ${ago} s ago. Run one instance, or share state through Redis. A killed instance's lock goes stale ${Math.round(staleMs / 1000)} s after its last heartbeat.`);
  };
  if ([...heldLocks].some((l) => resolvePath(l.path) === resolvePath(lock))) throw new Error(`Another instance (pid ${process.pid}, this process) holds ${lock}.`);
  const create = () => {
    const fd = openSync(lock, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify(rec));
    } finally {
      closeSync(fd);
    }
  };
  const done = () => new HeldLock(lock, rec, { staleMs, heartbeatMs, now, onLost: opts.onLost ?? ((why) => { console.error("[lock] " + why + ": stopping."); process.exit(1); }) });
  try {
    create();
    return done();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  const seen = readLockFile(lock);
  if (seen && now() - seen.last < staleMs) throw refuse(seen.rec, seen.last);
  // Stale (or just removed): take over under a second exclusive file, and look again inside it.
  const mutex = lock + ".takeover";
  let have = false;
  for (let i = 0; i < 2 && !have; i++) {
    try {
      closeSync(openSync(mutex, "wx", 0o600));
      have = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let age = 0;
      try {
        age = now() - statSync(mutex).mtimeMs;
      } catch {
        continue; // it just went away: try again
      }
      if (age >= staleMs) {
        try {
          unlinkSync(mutex); // a starter died inside the takeover
        } catch {
          /* someone else did */
        }
      } else break;
    }
  }
  if (!have) throw new Error(`Another instance is starting on ${lock}. Run one instance, or share state through Redis.`);
  try {
    const again = readLockFile(lock);
    if (again && now() - again.last < staleMs) throw refuse(again.rec, again.last);
    try {
      unlinkSync(lock);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    try {
      create();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`Another instance took ${lock} first.`);
      throw e;
    }
    return done();
  } finally {
    try {
      unlinkSync(mutex);
    } catch {
      /* gone */
    }
  }
}
