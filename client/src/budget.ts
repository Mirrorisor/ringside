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
import { closeSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";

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
