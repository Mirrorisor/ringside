/**
 * Sponsorship budgets: request counts per hour and lamports spent per day,
 * keyed by trading account, client and "global".
 *
 * MemoryBudget keeps them in this process (one relayer). RedisBudget keeps
 * them in Redis so several relayer instances share the same limits; it speaks
 * the Redis protocol directly over TCP (no client library), using only
 * ZADD / ZREMRANGEBYSCORE / ZCARD / PEXPIREAT for hourly counts and INCRBY /
 * GET / PEXPIREAT for daily spend, plus SET NX PX for the day's client-key salt. Limits are soft across instances: two
 * relayers can both pass a check in the same instant, by at most one request.
 */
import { connect, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { randomBytes, randomInt } from "node:crypto";
import { appendFileSync, closeSync, openSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { resolve as resolvePath } from "node:path";

export interface BudgetStore {
  countLastHour(key: string): Promise<number>;
  spentToday(key: string): Promise<bigint>;
  record(keys: string[], lamports: bigint): Promise<void>;
  /**
   * The random salt for the client-key (IP) hashes of UTC day `day`. Shared by everything that uses
   * this store that day, gone after SALT_TTL_MS, never derivable from a secret.
   */
  daySalt(day: number): Promise<Uint8Array>;
}

/** The day's salt lives 26 h in Redis: the day plus two hours of overlap for clock skew, then it is unrecoverable. */
export const SALT_TTL_MS = 26 * 3_600_000;
/** A client (IP-hash) entry's hourly score is set FORWARD by a random 1 s to 5 min, so it cannot be joined to an account entry by time and only ever counts longer (a stricter limit). */
export const CLIENT_SCORE_JITTER_MS = 300_000;

const HOUR = 3_600_000;
const DAY = 86_400_000;
const today = () => Math.floor(Date.now() / DAY);

export class MemoryBudget implements BudgetStore {
  protected hourly = new Map<string, number[]>();
  protected daily = new Map<string, bigint>();
  protected day = today();
  private salts = new Map<number, Uint8Array>();

  /** A random in-process salt per day. Forgotten with the process. */
  async daySalt(day: number) {
    for (const d of this.salts.keys()) if (d < day - 1) this.salts.delete(d);
    let salt = this.salts.get(day);
    if (!salt) this.salts.set(day, (salt = randomBytes(32)));
    return salt;
  }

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

  /** `timeoutMs` bounds connecting and every command; on expiry the call rejects and the socket is dropped (it reconnects on the next command), so a hung Redis fails requests closed instead of hanging them. */
  constructor(private url: string, private timeoutMs = 2000) {
    this.open();
  }

  private withTimeout<T>(p: Promise<T>, what: string): Promise<T> {
    const sock = this.sock; // the connection this call belongs to
    return new Promise<T>((ok, fail) => {
      const t = setTimeout(() => {
        // Only the connection this call used may be dropped. If it was already replaced, a healthy
        // newer socket must not be destroyed by a stale timer.
        if (sock === this.sock) {
          this.dead = true; // reconnect on the next command
          sock.destroy();
          this.failAll(new Error(`redis ${what} timed out`)); // drop stale waiters so replies stay aligned on the new connection
        }
        fail(new Error(`redis ${what} timed out after ${this.timeoutMs} ms`));
      }, this.timeoutMs);
      p.then(
        (v) => { clearTimeout(t); ok(v); },
        (e) => { clearTimeout(t); fail(e); },
      );
    });
  }

  /** (Re)connects; a dropped connection is reopened on the next command. */
  private open() {
    this.dead = false;
    this.buf = Buffer.alloc(0);
    const u = new URL(this.url);
    const tls = u.protocol === "rediss:";
    const port = Number(u.port || 6379);
    const sock = tls ? tlsConnect({ host: u.hostname, port, servername: u.hostname }) : connect({ host: u.hostname, port });
    this.sock = sock;
    // A replaced socket's late events must not touch the new connection's pending commands.
    sock.on("data", (d) => { if (sock === this.sock) this.onData(d); });
    sock.on("error", (e) => { if (sock === this.sock) this.failAll(e); });
    sock.on("close", () => {
      if (sock !== this.sock) return;
      this.dead = true;
      this.failAll(new Error("redis connection closed"));
    });
    this.ready = new Promise<void>((ok, fail) => {
      sock.once(tls ? "secureConnect" : "connect", () => ok());
      sock.once("error", fail);
      // A socket destroyed while still connecting emits no "error": settle on close so no waiter hangs.
      sock.once("close", () => fail(new Error("redis connection closed")));
    }).then(async () => {
      if (u.password) {
        const r = await this.cmd(u.username ? ["AUTH", decodeURIComponent(u.username), decodeURIComponent(u.password)] : ["AUTH", decodeURIComponent(u.password)]);
        if (r instanceof Error) throw r;
      }
    });
    // Nobody may be awaiting `ready` yet (Redis down at construction): the first command surfaces the
    // error instead of an unhandled rejection killing the process.
    this.ready.catch(() => {});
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
    await this.withTimeout(this.ready, "connect");
    const r = await this.withTimeout(this.cmd(args.map(String)), "command");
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

  /** Takes the lock itself, or uses one the caller already holds (the facilitator takes it before it loads any state). */
  constructor(private path: string, lock?: StateLock | LockOptions) {
    super();
    this.lock = lock && "release" in lock ? lock : lockStateFile(path, lock);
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
    this.lock.assertHeld();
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
    this.lock.assertHeld(); // a holder that stalled inside the write notices at once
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
  /**
   * SET NX then GET: every instance and every restart that day reads the same random salt; once the
   * key expires nothing can recreate it. Rotation is not derived from any secret.
   */
  async daySalt(day: number) {
    const k = `${this.prefix}salt:${day}`;
    await this.redis.call("SET", k, randomBytes(32).toString("base64"), "NX", "PX", SALT_TTL_MS);
    const v = await this.redis.call("GET", k);
    if (typeof v !== "string") throw new Error("Redis returned no salt");
    return new Uint8Array(Buffer.from(v, "base64"));
  }
  /**
   * Each key is written in its own step with its own clock reading and a random member (no timestamp
   * in it), and the client (IP-hash, "c:") entry's score is set forward by a random 1 s to 5 min. A Redis
   * snapshot therefore cannot match a client entry to an account entry by score or member. Forward
   * dating makes a client entry count for up to 5 min longer than an hour, so the limit is only ever
   * stricter, never leakier. Each write also trims that key's entries older than an hour, so no set
   * (including "global") grows without bound. Hourly keys expire at an hour boundary 2 to 3 hours out
   * (outliving the longest-counting entry), daily keys at a day boundary, rather than "record time +
   * ttl", so the remaining TTL leaks nothing.
   */
  async record(keys: string[], lamports: bigint) {
    for (const key of keys) {
      const now = Date.now();
      const ahead = key.startsWith("c:") ? 1000 + randomInt(CLIENT_SCORE_JITTER_MS - 1000) : 0;
      const h = `${this.prefix}h:${key}`;
      await this.redis.call("ZREMRANGEBYSCORE", h, "-inf", now - HOUR);
      await this.redis.call("ZADD", h, now + ahead, randomBytes(8).toString("hex"));
      await this.redis.call("PEXPIREAT", h, (Math.floor(now / HOUR) + 3) * HOUR);
      const d = `${this.prefix}d:${today()}:${key}`;
      await this.redis.call("INCRBY", d, lamports);
      await this.redis.call("PEXPIREAT", d, (today() + 2) * DAY);
    }
  }
}

/**
 * Record spend after a transaction was already sent. A failed write (for example a Redis timeout) is
 * retried once after a short delay; if it still fails, one log line without any client identifier is
 * written and the caller carries on, because the transaction cannot be unsent.
 */
export async function recordWithRetry(store: BudgetStore, keys: string[], lamports: bigint, delayMs = 250): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await store.record(keys, lamports);
      return;
    } catch (e) {
      if (attempt === 0) await new Promise((r) => setTimeout(r, delayMs));
      else console.error(`[budget] spend record lost after one retry (${keys.length} keys, ${lamports} lamports): ${(e as Error).message}`);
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
  /** With a lock, every write first checks that the lock is still this process's. */
  constructor(private path: string, private lock?: StateLock) {}
  private load(): Record<string, { v: string; until: number }> {
    let raw: string;
    try {
      raw = readFileSync(this.path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw new Error("Cannot read the pending file " + this.path + ": " + (e as Error).message);
    }
    try {
      const d = JSON.parse(raw);
      if (d && typeof d === "object" && !Array.isArray(d)) return d;
    } catch {
      /* fall through */
    }
    // Never treat a damaged file as empty: the next write would overwrite every stored payment with one record.
    throw new Error("Cannot read the pending file " + this.path + ": it is damaged. Restore it, or move it aside to start empty.");
  }
  private save(d: Record<string, { v: string; until: number }>) {
    this.lock?.assertHeld();
    const now = Date.now();
    for (const k of Object.keys(d)) if (d[k].until <= now) delete d[k];
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(d), { mode: 0o600 });
    renameSync(tmp, this.path);
    this.lock?.assertHeld(); // a holder that stalled inside the write notices at once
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
  private backfilled = false;
  constructor(private redis: RedisLike, private prefix = "ringside:pending:") {}
  /** Index of live keys, scored by expiry time: a sweep reads this instead of walking the keyspace. */
  private get index() {
    return this.prefix + "~index";
  }
  private async track(key: string, ttlSeconds: number) {
    await this.backfill();
    await this.redis.call("ZADD", this.index, Date.now() + Math.max(1, Math.ceil(ttlSeconds)) * 1000, key);
  }
  async put(key: string, value: string, ttlSeconds: number) {
    await this.track(key, ttlSeconds); // indexed first: an index entry with no record is dropped when it is read
    await this.redis.call("SET", this.prefix + key, value, "EX", Math.max(1, Math.ceil(ttlSeconds)));
  }
  async add(key: string, value: string, ttlSeconds: number) {
    const ok = (await this.redis.call("SET", this.prefix + key, value, "NX", "EX", Math.max(1, Math.ceil(ttlSeconds)))) === "OK";
    if (ok) await this.track(key, ttlSeconds);
    return ok;
  }
  async get(key: string) {
    const r = await this.redis.call("GET", this.prefix + key);
    return typeof r === "string" ? r : null;
  }
  /** Records written before the index existed are found once by a SCAN and indexed. */
  private async backfill() {
    if (this.backfilled) return;
    if (Number(await this.redis.call("EXISTS", this.index)) === 0) {
      let cursor = "0";
      do {
        const r = (await this.redis.call("SCAN", cursor, "MATCH", this.prefix + "*", "COUNT", 500)) as [string, string[]];
        cursor = String(r[0]);
        for (const k of r[1] ?? []) {
          if (k === this.index) continue;
          const ttl = Number(await this.redis.call("PTTL", k));
          if (ttl > 0) await this.redis.call("ZADD", this.index, Date.now() + ttl, k.slice(this.prefix.length));
        }
      } while (cursor !== "0");
      // Mark the index as made even when nothing was found, so this runs once.
      await this.redis.call("ZADD", this.index, Date.now() + 365 * 86_400_000, "~backfilled");
    }
    this.backfilled = true;
  }
  async keys(prefix: string) {
    await this.backfill();
    await this.redis.call("ZREMRANGEBYSCORE", this.index, "-inf", Date.now());
    const all = (await this.redis.call("ZRANGEBYSCORE", this.index, "(" + Date.now(), "+inf")) as string[];
    return (all ?? []).filter((k) => k !== "~backfilled" && k.startsWith(prefix));
  }
  async entries(prefix: string): Promise<Array<[string, string]>> {
    const keys = await this.keys(prefix);
    const out: Array<[string, string]> = [];
    for (let i = 0; i < keys.length; i += 200) {
      const batch = keys.slice(i, i + 200);
      const vals = (await this.redis.call("MGET", ...batch.map((k) => this.prefix + k))) as Array<string | null>;
      const gone: string[] = [];
      batch.forEach((k, j) => {
        const v = vals?.[j];
        if (typeof v === "string") out.push([k, v]);
        else gone.push(k);
      });
      if (gone.length) await this.redis.call("ZREM", this.index, ...gone); // expired or deleted by another process
    }
    return out;
  }
  async del(key: string) {
    await this.redis.call("DEL", this.prefix + key);
    await this.redis.call("ZREM", this.index, key);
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
export type AttemptSlot = { id: string; t: number; /** The buckets that counted the attempt, as [table, key]: table 0 is the address, 1 and up are overflow tiers. */ b?: Array<[number, string]> };

/** One overflow tier: a bucket for an address prefix (the key is derived from the prefix by the caller). */
export interface AttemptTier {
  key: string;
  /** Cap of this bucket (default: the address cap). */
  max?: number;
  /** How many buckets of this tier may be live at once; past that, a prefix not yet live here is not admitted by this tier. Omit for a single, unbounded bucket. */
  maxKeys?: number;
  /** A last-resort bucket counts only when no other tier admitted the attempt. */
  lastResort?: boolean;
}
export interface AttemptOverflow {
  /** The address table is "full" at this many live addresses. */
  maxKeys: number;
  /** Shadow entries (the address's own bucket, kept for attempts counted under overflow) stop being added at this many addresses (default 2 x maxKeys). */
  maxOwnKeys?: number;
  tiers?: AttemptTier[];
  /** One tier, the first form: key, cap max (default the address cap) and table size maxOverflowKeys (default 4 x maxKeys). */
  key?: string;
  max?: number;
  maxOverflowKeys?: number;
}

/**
 * Sliding-window attempt counters per key, for limits that must hold across instances and restarts.
 * reserve counts the live attempts of key; if fewer than max are live it records one more and returns its
 * slot, else null. release gives a slot back (an attempt that turned out not to count).
 * overflow, when set, says what a full table does with a key that is not tracked: once maxKeys addresses are live, the attempt
 * is counted under buckets for the key's address prefixes (tiers: a /48 and a /32 for IPv6, a /24 and a /16 for IPv4, then a large
 * last-resort bucket), each with its own cap and its own bounded table, and it also counts against the address's own cap.
 * A flood from one prefix therefore fills only its own buckets. A full table never forgets a live count: only buckets
 * with no live attempt are evicted, oldest first.
 */
export interface AttemptStore {
  reserve(key: string, max: number, windowMs: number, now: number, overflow?: AttemptOverflow): Promise<AttemptSlot | null>;
  release(key: string, slot: AttemptSlot): Promise<void>;
  /** The random salt of UTC day `day` for the keys counted here, shared by everything that shares the store and gone soon after. */
  daySalt?(day: number): Promise<Uint8Array>;
}

type Windows = Map<string, AttemptSlot[]>;

function liveOf(xs: AttemptSlot[] | undefined, windowMs: number, now: number) {
  return (xs ?? []).filter((x) => x.t > now - windowMs);
}

/** Work counters, so tests can show that the cost of a request does not grow with the table. */
export interface AttemptStats {
  /** Entries looked at while evicting idle ones. */
  visited: number;
  /** Releases that had to search the whole table for their bucket (none, when the slot names its buckets). */
  scans: number;
  bytesWritten: number;
  appends: number;
  compactions: number;
}

/** The tiers a full table counts a new address under (see AttemptStore). */
function tiersOf(o: AttemptOverflow, max: number): AttemptTier[] {
  if (o.tiers) return o.tiers;
  return o.key === undefined ? [] : [{ key: o.key, max: o.max ?? max, maxKeys: o.maxOverflowKeys ?? o.maxKeys * 4 }];
}

/**
 * Single-process attempt counters, in memory.
 * Table 0 holds address buckets and table i the buckets of overflow tier i. Each is kept in the order its buckets were last
 * used, oldest first, so idle buckets (no live attempt) are evicted from the front in O(1) each, and a table's size is its count.
 */
export class MemoryAttempts implements AttemptStore {
  protected tabs: Windows[] = [new Map()];
  readonly stats: AttemptStats = { visited: 0, scans: 0, bytesWritten: 0, appends: 0, compactions: 0 };

  protected salt?: { day: number; value: Uint8Array };
  async daySalt(day: number): Promise<Uint8Array> {
    if (this.salt?.day !== day) this.salt = { day, value: randomBytes(32) };
    return this.salt.value;
  }

  protected get m(): Windows {
    return this.tabs[0];
  }
  protected tab(i: number): Windows {
    while (this.tabs.length <= i) this.tabs.push(new Map());
    return this.tabs[i];
  }

  /** Drops idle buckets (no live attempt) from the old end. A bucket with a live attempt is never dropped, so no limit is reset. */
  protected evictIdle(windowMs: number, now: number) {
    for (const w of this.tabs) {
      for (const [k, xs] of w) {
        this.stats.visited++;
        if (liveOf(xs, windowMs, now).length) break;
        w.delete(k);
      }
    }
  }

  protected take(key: string, max: number, windowMs: number, now: number, overflow?: AttemptOverflow): AttemptSlot | null {
    const tiers = overflow ? tiersOf(overflow, max) : [];
    const own = liveOf(this.m.get(key), windowMs, now);
    // An address is always held to its own cap, whichever bucket also counts the attempt.
    if (own.length >= max) {
      if (own.length) this.m.set(key, own);
      return null;
    }
    // An address that already has live attempts of its own is tracked: it counts only against its own entry, never in a prefix bucket.
    const full = overflow !== undefined && tiers.length > 0 && own.length === 0 && this.m.size >= overflow.maxKeys;
    const slot: AttemptSlot = { id: randomBytes(8).toString("hex"), t: now };
    const put = (w: Windows, k: string, xs: AttemptSlot[]) => {
      xs.push({ ...slot, b: slot.b });
      w.delete(k); // move to the young end
      w.set(k, xs);
    };
    if (!full) {
      slot.b = [[0, key]];
      put(this.m, key, own);
      return slot;
    }
    // The table is full. A bucket per prefix counts the attempt, each with its own cap: a tier admits a prefix that is
    // already live there or has room in its (bounded) table. The last-resort tier counts only when no other tier could.
    const picks: Array<[number, AttemptTier, AttemptSlot[]]> = [];
    let any = false;
    for (let i = 0; i < tiers.length; i++) {
      const t = tiers[i], w = this.tab(i + 1);
      const xs = liveOf(w.get(t.key), windowMs, now);
      let admit = xs.length > 0 || t.maxKeys === undefined || w.size < t.maxKeys;
      if (t.lastResort && any) admit = false;
      if (!admit) continue;
      if (xs.length >= (t.max ?? max)) return null;
      picks.push([i + 1, t, xs]);
      if (!t.lastResort) any = true;
    }
    // Both tables full and no last resort: fail closed rather than share one bucket by accident.
    if (!picks.length) return null;
    slot.b = picks.map(([i, t]) => [i, t.key] as [number, string]);
    // Counted against the address's own bucket too, while there is room for such shadow entries (twice the table).
    if (this.m.size < (overflow!.maxOwnKeys ?? overflow!.maxKeys * 2)) slot.b.push([0, key]);
    for (const [i, t, xs] of picks) put(this.tab(i), t.key, xs);
    if (slot.b.some(([i]) => i === 0)) put(this.m, key, own);
    return slot;
  }

  protected drop(slot: AttemptSlot) {
    const find = (w: Windows, k: string) => {
      const xs = w.get(k);
      if (!xs || !xs.some((x) => x.id === slot.id)) return false;
      const rest = xs.filter((x) => x.id !== slot.id);
      if (rest.length) w.set(k, rest);
      else w.delete(k);
      return true;
    };
    if (slot.b) {
      for (const [i, k] of slot.b) find(this.tab(i), k);
      return;
    }
    // A slot that names no buckets (an old log line): look for its id everywhere.
    this.stats.scans++;
    for (const w of this.tabs) for (const k of [...w.keys()]) find(w, k);
  }

  async reserve(key: string, max: number, windowMs: number, now: number, overflow?: AttemptOverflow) {
    this.evictIdle(windowMs, now);
    // No await before the slot is taken: concurrent callers in one process are counted one after another.
    return this.take(key, max, windowMs, now, overflow);
  }
  async release(key: string, slot: AttemptSlot) {
    this.drop(slot);
  }
  get size() {
    return this.tabs.reduce((n, w) => n + w.size, 0);
  }
}

/**
 * Attempt counters kept in an append-only log (mode 600): one line per reserve or release, so an attempt costs one small
 * append however big the table is. The log is replayed at start, so a restart of a single process keeps the limits, and
 * it is rewritten from the live attempts (temp file + rename) when as many lines again as it held at the last rewrite
 * have been appended, which keeps its size bounded by the live table. A torn last line (a crash mid-append) is skipped.
 * With a lock, every write first checks that the lock is still this process's.
 */
export class FileAttempts extends MemoryAttempts {
  private windowMs = 0;
  private lastNow = 0;
  private linesSince = 0;
  private baseLines = 0;
  private compactEvery: number;
  private lock?: StateLock;
  /** The oldest attempt that may still have a line in the file. */
  private oldest = Infinity;
  constructor(private path: string, opts: { compactEvery?: number; lock?: StateLock } = {}) {
    super();
    this.lock = opts.lock;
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
    const buckets = (o: { b?: unknown; k?: unknown; ov?: unknown }): Array<[number, string]> | undefined => {
      if (Array.isArray(o.b)) return (o.b as unknown[]).filter((x): x is [number, string] => Array.isArray(x) && typeof x[0] === "number" && typeof x[1] === "string");
      if (typeof o.k === "string") return [[o.ov ? 1 : 0, o.k]]; // the first log format
      return undefined;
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
      const o = r as { op?: string; id?: string; t?: number; b?: unknown; k?: unknown; ov?: unknown; d?: unknown; v?: unknown };
      if (o && o.op === "s" && typeof o.d === "number" && typeof o.v === "string") {
        this.salt = { day: o.d, value: new Uint8Array(Buffer.from(o.v, "base64")) };
      } else if (o && o.op === "r" && typeof o.id === "string" && typeof o.t === "number" && buckets(o)) {
        const b = buckets(o)!;
        this.oldest = Math.min(this.oldest, o.t);
        for (const [i, k] of b) {
          const w = this.tab(i);
          const xs = w.get(k) ?? [];
          xs.push({ id: o.id, t: o.t, b });
          w.delete(k);
          w.set(k, xs);
        }
        this.baseLines++;
      } else if (o && o.op === "x" && typeof o.id === "string") {
        this.drop({ id: o.id, t: 0, b: buckets(o) });
        this.baseLines++;
      } else if (o && typeof o === "object" && !o.op) {
        // The very first format: one snapshot object of key -> slots.
        dirty = true;
        for (const [k, xs] of Object.entries(o as Record<string, unknown>)) {
          const ok = (Array.isArray(xs) ? xs : []).filter((x) => x && typeof x.id === "string" && typeof x.t === "number") as AttemptSlot[];
          if (ok.length) this.m.set(k, ok.map((x) => ({ id: x.id, t: x.t, b: [[0, k]] as Array<[number, string]> })));
        }
      } else dirty = true;
    }
    return dirty;
  }
  private append(rec: object) {
    this.lock?.assertHeld();
    const line = JSON.stringify(rec) + "\n";
    appendFileSync(this.path, line, { mode: 0o600 });
    this.stats.appends++;
    this.stats.bytesWritten += Buffer.byteLength(line);
    this.linesSince++;
  }
  /** Rewrites the log from the live attempts. Costs one pass over the table, once per as many appends as the table holds. */
  private rewrite() {
    this.lock?.assertHeld();
    if (this.windowMs) {
      for (const w of this.tabs) {
        for (const [k, xs] of w) {
          const live = liveOf(xs, this.windowMs, this.lastNow);
          if (live.length) w.set(k, live);
          else w.delete(k);
        }
      }
    }
    const seen = new Map<string, AttemptSlot>();
    for (const w of this.tabs) for (const xs of w.values()) for (const x of xs) if (!seen.has(x.id)) seen.set(x.id, x);
    const lines = [...seen.values()].map((x) => JSON.stringify({ op: "r", id: x.id, t: x.t, b: x.b }));
    // A loop, not Math.min(...all): a large log has more entries than a call can take as arguments.
    this.oldest = Infinity;
    for (const x of seen.values()) if (x.t < this.oldest) this.oldest = x.t;
    if (this.salt) lines.unshift(this.saltLine());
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
    if (!this.windowMs) return;
    // By size, or once a line is two windows old, so a quiet service does not keep expired attempts and their times.
    if (this.linesSince >= Math.max(this.compactEvery, this.baseLines) || this.oldest < this.lastNow - 2 * this.windowMs) this.rewrite();
  }
  private saltLine() {
    return JSON.stringify({ op: "s", d: this.salt!.day, v: Buffer.from(this.salt!.value).toString("base64") });
  }
  async daySalt(day: number): Promise<Uint8Array> {
    if (this.salt?.day !== day) {
      this.salt = { day, value: randomBytes(32) };
      this.rewrite(); // the old salt leaves the file, and the new one is kept across a restart
    }
    return this.salt.value;
  }
  async reserve(key: string, max: number, windowMs: number, now: number, overflow?: AttemptOverflow) {
    this.windowMs = Math.max(this.windowMs, windowMs);
    this.lastNow = Math.max(this.lastNow, now);
    this.lock?.assertHeld(); // before anything is counted
    const slot = await super.reserve(key, max, windowMs, now, overflow);
    if (!slot) return null;
    try {
      this.append({ op: "r", id: slot.id, t: slot.t, b: slot.b });
      this.oldest = Math.min(this.oldest, slot.t);
    } catch (e) {
      this.drop(slot); // never report an attempt that was not saved
      throw e;
    }
    this.maybeRewrite();
    return slot;
  }
  async release(key: string, slot: AttemptSlot) {
    this.lock?.assertHeld();
    await super.release(key, slot);
    this.append({ op: "x", id: slot.id, b: slot.b });
    this.maybeRewrite();
  }
}

/**
 * Reserve script, O(log n) in the table sizes (no SCAN). Each bucket is a sorted set of attempt times, and each table has an
 * index sorted set (bucket -> time last used): idle buckets are dropped from it by score and its size is the table size.
 * A tracked address (live attempts of its own) counts only in its own bucket. When the address table is full, a new address goes to the tiers: a tier admits a prefix that is live there or has room in its table, and every admitting tier
 * counts the attempt under its own cap (a last-resort tier only when no other tier admitted); the address's own bucket also
 * counts it. Nothing is evicted but idle buckets, so no live count is reset.
 * KEYS: 1 the address bucket, 2 the address index, then (bucket, index) for each tier.
 * ARGV: now, window, max, maxKeys (0: no overflow), slot id, address hard cap, tier count, then (cap, maxKeys or 0, last resort 0/1) for each tier.
 * Returns {table, bucket, table, bucket, ...} for every bucket that counted the attempt, or false when a cap is reached.
 */
const RESERVE_LUA = [
  "local now, win, max, maxk, hard, n = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4]), tonumber(ARGV[6]), tonumber(ARGV[7])",
  "local cut = now - win",
  "redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', cut)",
  "redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', cut)",
  "local own = redis.call('ZCARD', KEYS[1])",
  "if own >= max then return false end",
  "local full = own == 0 and maxk > 0 and n > 0 and redis.call('ZCARD', KEYS[2]) >= maxk",
  "if not full then",
  "  redis.call('ZADD', KEYS[1], now, ARGV[5])",
  "  redis.call('PEXPIRE', KEYS[1], win)",
  "  redis.call('ZADD', KEYS[2], now, KEYS[1])",
  "  redis.call('PEXPIRE', KEYS[2], win)",
  "  return {0, KEYS[1]}",
  "end",
  "local picks, any = {}, false",
  "for i = 1, n do",
  "  local b, ix = KEYS[1 + 2 * i], KEYS[2 + 2 * i]",
  "  local cap, mk, lr = tonumber(ARGV[7 + 3 * (i - 1) + 1]), tonumber(ARGV[7 + 3 * (i - 1) + 2]), tonumber(ARGV[7 + 3 * (i - 1) + 3])",
  "  redis.call('ZREMRANGEBYSCORE', ix, '-inf', cut)",
  "  redis.call('ZREMRANGEBYSCORE', b, '-inf', cut)",
  "  local c = redis.call('ZCARD', b)",
  "  local admit = c > 0 or mk == 0 or redis.call('ZCARD', ix) < mk",
  "  if lr == 1 and any then admit = false end",
  "  if admit then",
  "    if c >= cap then return false end",
  "    picks[#picks + 1] = i",
  "    if lr == 0 then any = true end",
  "  end",
  "end",
  "if #picks == 0 then return false end",
  "local out = {}",
  "for _, i in ipairs(picks) do",
  "  local b, ix = KEYS[1 + 2 * i], KEYS[2 + 2 * i]",
  "  redis.call('ZADD', b, now, ARGV[5])",
  "  redis.call('PEXPIRE', b, win)",
  "  redis.call('ZADD', ix, now, b)",
  "  redis.call('PEXPIRE', ix, win)",
  "  out[#out + 1] = i",
  "  out[#out + 1] = b",
  "end",
  "if redis.call('ZCARD', KEYS[2]) < hard then",
  "  redis.call('ZADD', KEYS[1], now, ARGV[5])",
  "  redis.call('PEXPIRE', KEYS[1], win)",
  "  redis.call('ZADD', KEYS[2], now, KEYS[1])",
  "  redis.call('PEXPIRE', KEYS[2], win)",
  "  out[#out + 1] = 0",
  "  out[#out + 1] = KEYS[1]",
  "end",
  "return out",
].join("\n");

/** Give a slot back from every bucket that counted it; an emptied bucket leaves its index. KEYS: (bucket, index) pairs. ARGV: slot id. */
const RELEASE_LUA = [
  "for i = 1, #KEYS, 2 do",
  "  redis.call('ZREM', KEYS[i], ARGV[1])",
  "  if redis.call('ZCARD', KEYS[i]) == 0 then redis.call('ZREM', KEYS[i + 1], KEYS[i]) end",
  "end",
  "return 1",
].join("\n");

/** Shared attempt counters in Redis. Not for Redis Cluster: the script's keys are in different hash slots. */
export class RedisAttempts implements AttemptStore {
  constructor(private redis: RedisLike, private prefix = "ringside:attempts:") {}
  async daySalt(day: number) {
    const k = `${this.prefix}salt:${day}`;
    await this.redis.call("SET", k, randomBytes(32).toString("base64"), "NX", "PX", SALT_TTL_MS);
    const v = await this.redis.call("GET", k);
    if (typeof v !== "string") throw new Error("Redis returned no salt");
    return new Uint8Array(Buffer.from(v, "base64"));
  }
  private idx(i: number) {
    return this.prefix + "~idx:" + i;
  }
  async reserve(key: string, max: number, windowMs: number, now: number, overflow?: AttemptOverflow) {
    const slot: AttemptSlot = { id: randomBytes(8).toString("hex"), t: now };
    const tiers = overflow ? tiersOf(overflow, max) : [];
    const keys = [this.prefix + key, this.idx(0)];
    const args: Array<string | number> = [now, windowMs, max, overflow && tiers.length ? overflow.maxKeys : 0, slot.id, overflow ? (overflow.maxOwnKeys ?? overflow.maxKeys * 2) : 0, tiers.length];
    tiers.forEach((t, i) => {
      keys.push(this.prefix + t.key, this.idx(i + 1));
      args.push(t.max ?? max, t.maxKeys ?? 0, t.lastResort ? 1 : 0);
    });
    const r = await this.redis.call("EVAL", RESERVE_LUA, keys.length, ...keys, ...args);
    if (!Array.isArray(r) || r.length < 2) return null;
    slot.b = [];
    for (let i = 0; i + 1 < r.length; i += 2) slot.b.push([Number(r[i]), String(r[i + 1]).slice(this.prefix.length)]);
    return slot;
  }
  async release(key: string, slot: AttemptSlot) {
    const b = slot.b ?? [[0, key]];
    const keys: string[] = [];
    for (const [i, k] of b) keys.push(this.prefix + k, this.idx(i));
    await this.redis.call("EVAL", RELEASE_LUA, keys.length, ...keys, slot.id);
  }
}

// ---------------------------------------------------------------------------
// Spent keys that survive a restart of one process
// ---------------------------------------------------------------------------

/** Single-process spent store kept in one JSON file (mode 600), so a restart does not forget burned keys. */
export class FileSpent implements SpentStore {
  private until = new Map<string, number>();
  /** Take the lock before constructing this: the spent set is read here, and with a lock every write first checks that the lock is still this process's. */
  constructor(private path: string, private lock?: StateLock) {
    lock?.assertHeld();
    try {
      const s = JSON.parse(readFileSync(path, "utf8")) as Record<string, number>;
      const now = Date.now();
      for (const [k, t] of Object.entries(s)) if (typeof t === "number" && t > now) this.until.set(k, t);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Cannot read the spent-key file " + path + ": " + (e as Error).message);
    }
  }
  private save() {
    this.lock?.assertHeld();
    const now = Date.now();
    const out: Record<string, number> = {};
    for (const [k, t] of this.until) {
      if (t > now) out[k] = t;
      else this.until.delete(k);
    }
    const tmp = this.path + "." + process.pid + ".tmp";
    writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 });
    renameSync(tmp, this.path);
    this.lock?.assertHeld(); // a holder that stalled inside the write notices at once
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
  /**
   * Throws unless this process still holds the lock: re-reads the lock file and compares host id, boot id, pid and the
   * instance nonce. Every write to the state the lock guards calls it first, so a process that was paused past the stale
   * time (SIGSTOP, a VM pause, a long stall) and resumed writes nothing of its own over its successor's state. On a loss it
   * also calls onLost (the default stops the process). A pause between this check and the write that follows is not covered.
   */
  assertHeld(): void;
}

type LockRecord = { hostId: string; bootId: string; pid: number; instanceId: string; startedAt: number };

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
  private lostWhy: string | undefined;
  constructor(readonly path: string, private rec: LockRecord, private o: { staleMs: number; heartbeatMs: number; now: () => number; onLost: (why: string) => void }) {
    heldLocks.add(this);
    installLockHooks();
    this.timer = setInterval(() => this.beat(), o.heartbeatMs);
    this.timer.unref();
  }
  private ours(): boolean {
    try {
      const cur = JSON.parse(readFileSync(this.path, "utf8")) as Partial<LockRecord>;
      return cur.instanceId === this.rec.instanceId && cur.hostId === this.rec.hostId && cur.bootId === this.rec.bootId && cur.pid === this.rec.pid;
    } catch {
      return false;
    }
  }
  /** The heartbeat only touches the lock file's mtime. It never rewrites the file, so a holder that was paused can never overwrite its successor's lock. */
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
      const t = new Date(this.o.now());
      utimesSync(this.path, t, t);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return this.lost("the lock was taken by another process");
      console.error("[lock] cannot refresh the heartbeat of " + this.path + ": " + (e as Error).message);
    }
  }
  assertHeld() {
    if (this.lostWhy) throw new Error("lost the single-instance lock " + this.path + ": " + this.lostWhy);
    if (this.done) throw new Error("the single-instance lock " + this.path + " was released");
    if (!this.ours()) {
      this.lost("the lock file no longer names this process");
      throw new Error("lost the single-instance lock " + this.path + ": " + this.lostWhy);
    }
  }
  private lost(why: string) {
    if (this.lostWhy) return;
    this.lostWhy = why;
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
  // The heartbeat is the file's mtime, which the holder keeps touching.
  return { rec, last: mtime };
}

/**
 * Takes the single-instance lock for a state file: `<path>.lock`, created exclusively (O_EXCL), holding
 * {hostId, bootId, pid, instanceId, startedAt}. The holder keeps its heartbeat by touching the file's mtime every few seconds.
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
  const rec: LockRecord = { hostId: opts.hostId ?? defaultHostId(), bootId: opts.bootId ?? defaultBootId(), pid: opts.pid ?? process.pid, instanceId: randomBytes(8).toString("hex"), startedAt: now() };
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
  for (let i = 0; i < 3 && !have; i++) {
    try {
      closeSync(openSync(mutex, "wx", 0o600));
      have = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      if (!reapStale(mutex, staleMs, now)) break;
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

/**
 * Removes a takeover mutex that its starter died holding. Several starters can find the same stale mutex at once, and a plain
 * unlink by a slow one could remove a fresh mutex another starter just created. So the reaper first takes an exclusive marker
 * named after the very stale file it saw (inode and mtime), then checks that file is still the one it saw, and only then unlinks it.
 * Returns true if the mutex is gone (so the caller may try to create it), false if it is fresh or another starter is reaping it.
 */
function reapStale(mutex: string, staleMs: number, now: () => number): boolean {
  let st;
  try {
    st = statSync(mutex);
  } catch {
    return true; // it just went away
  }
  if (now() - st.mtimeMs < staleMs) return false;
  const marker = `${mutex}.reap.${st.ino}-${st.mtimeMs}`;
  try {
    closeSync(openSync(marker, "wx", 0o600));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    // Another starter is reaping this very file. A marker its owner died holding goes stale itself.
    try {
      if (now() - statSync(marker).mtimeMs >= staleMs) unlinkSync(marker);
    } catch {
      /* gone */
    }
    return false;
  }
  try {
    try {
      const again = statSync(mutex);
      if (again.ino === st.ino && again.mtimeMs === st.mtimeMs) unlinkSync(mutex); // still the stale one
    } catch {
      /* gone already */
    }
  } finally {
    try {
      unlinkSync(marker);
    } catch {
      /* gone */
    }
  }
  return true;
}
