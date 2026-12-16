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
import { closeSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";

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
 * does not reset the day's spend. Takes an exclusive lock file
 * (`<path>.lock`, holding the PID) so a second instance on the same state
 * refuses to start; a lock left by a dead process is taken over. Writes are
 * atomic (temp file + rename). Single instance only: use RedisBudget to share.
 */
export class FileBudget extends MemoryBudget {
  private lock: string;
  private locked = false;

  constructor(private path: string) {
    super();
    this.lock = `${path}.lock`;
    this.acquire();
    this.load();
    process.once("exit", () => this.close());
  }

  private acquire() {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(this.lock, "wx", 0o600);
        writeFileSync(fd, String(process.pid));
        closeSync(fd);
        this.locked = true;
        return;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        const pid = Number(readFileSync(this.lock, "utf8").trim());
        if (Number.isInteger(pid) && pid > 0 && alive(pid)) {
          throw new Error(`Another instance (pid ${pid}) holds ${this.lock}. Run one instance, or share limits through Redis.`);
        }
        unlinkSync(this.lock); // stale: its process is gone
      }
    }
    throw new Error(`Could not take the lock ${this.lock}.`);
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

  /** Releases the lock (also done on process exit). */
  close() {
    if (!this.locked) return;
    this.locked = false;
    try {
      unlinkSync(this.lock);
    } catch {
      /* already gone */
    }
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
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
