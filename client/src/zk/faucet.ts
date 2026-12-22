/**
 * ZK devnet tester faucet: the claim rules and the persisted claim log. No network or HTTP in here (faucet-server.ts has those).
 *
 * A claim is a wallet signature (ed25519, base64) over the exact message
 *   "Ringside devnet faucet v1\nwallet: <base58>\nday: <YYYY-MM-DD UTC>"
 * Limits per UTC day: 1 per wallet, 2 per IP, 50 globally. Payout: 1,000 test USDC + 0.05 SOL in ONE transaction.
 *
 * IP privacy: a record keeps HMAC-SHA256(daySalt, ipKey(ip)), never the address. The day salt is 32 random bytes per UTC day, held in memory and in the
 * claims file for that day only (so a restart the same day keeps the per-IP limits); at the day rollover it is replaced and the old one is gone, so an
 * old hash cannot be recomputed from an address afterwards.
 *
 * Crash safety: the payout transaction is built and SIGNED first (so its signature is known), the record is written as "pending"
 * (atomic temp + rename) and only then broadcast. A record still pending after a crash is settled by asking the chain about that exact
 * signature: landed -> sent; blockhash expired without landing -> failed (the wallet may claim again, nothing was paid);
 * otherwise the same signed transaction is rebroadcast. A new transaction is never built for a record that might still land.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isIPv6 } from "node:net";
import { createHmac, randomBytes } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { claimMessage, utcDay } from "./faucet-claim.js";
import { ed25519 } from "@noble/curves/ed25519.js";

export const CLAIM_USDC = 1000;
export const CLAIM_SOL = 0.05;
/** SOL the faucet must hold beyond the payout: fees and the recipient's ATA rent (paid by the faucet). */
export const SOL_RESERVE = 0.01;
export const LIMITS = { perWallet: 1, perIp: 2, global: 50 } as const;
const GRACE_MS = 5 * 60_000;
const KEEP_DAYS = 7;
/** `status()` serves balances from this long ago at most: the endpoint is unauthenticated and each fetch costs the keeper's connection two RPC calls. */
const STATUS_TTL_MS = 15_000;
const STATUS_FAIL_TTL_MS = 3_000;
/** A `balances()` that has not answered by then counts as failed (so a hung RPC cannot wedge every later `status()`). */
const BALANCES_TIMEOUT_MS = 10_000;

export type ClaimStatus = "pending" | "sent" | "failed";
export interface ClaimRecord {
  wallet: string; day: string;
  /** HMAC-SHA256(that day's salt, ipKey(ip)), hex. The raw IP is never stored. Absent on records from before the hash (their raw IP is dropped on load). */
  ipHash?: string; status: ClaimStatus;
  usdcSig?: string; solSig?: string; raw?: string; lastValidBlockHeight?: number;
}
export type ChainStatus = "confirmed" | "failed" | "pending" | "expired";
export interface PreparedPayout { signature: string; raw: string; lastValidBlockHeight: number }
export interface FaucetChain {
  balances(): Promise<{ usdc: number; sol: number }>;
  /** Builds and signs the one payout transaction (nothing is sent). */
  prepare(wallet: string): Promise<PreparedPayout>;
  broadcast(raw: string): Promise<void>;
  /** Where the transaction with this signature stands. "expired" = never landed and its blockhash can no longer be used. */
  status(signature: string, lastValidBlockHeight: number): Promise<ChainStatus>;
}

const HTTP: Record<string, number> = {
  bad_request: 400, wrong_day: 400, bad_signature: 401, already_claimed: 429, ip_limit: 429, global_limit: 429,
  pending: 409, faucet_empty: 503, send_failed: 502,
};
export class FaucetError extends Error {
  readonly http: number;
  constructor(readonly code: string) { super(code); this.http = HTTP[code] ?? 500; }
}

// The message and the day live in faucet-claim.ts (no node imports) so the browser page builds the very same message; re-exported here unchanged.
export { claimMessage, utcDay };
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** The signed day is acceptable if it is today (UTC), or yesterday during the first 5 minutes after midnight. */
export function dayAcceptable(day: string, nowMs: number): boolean {
  if (day === utcDay(nowMs)) return true;
  const sinceMidnight = nowMs % 86_400_000;
  return sinceMidnight < GRACE_MS && day === utcDay(nowMs - 86_400_000);
}

/** True when `signatureB64` is the wallet's ed25519 signature over the claim message for `day`. Never throws. */
export function verifyClaim(wallet: string, day: string, signatureB64: string): boolean {
  try {
    const sig = Buffer.from(signatureB64, "base64");
    if (sig.length !== 64) return false;
    return ed25519.verify(sig, new TextEncoder().encode(claimMessage(wallet, day)), new PublicKey(wallet).toBytes());
  } catch { return false; }
}

export interface FaucetOpts {
  chain: FaucetChain; storePath: string; now?: () => number; log?: (m: string) => void;
  limits?: { perWallet: number; perIp: number; global: number }; pollMs?: number; pollTries?: number;
  /** How long `status()` waits for `chain.balances()` (default 10 s). */
  balancesTimeoutMs?: number;
}
export type ClaimRequest = { wallet: unknown; day: unknown; signature: unknown; ip: string };
/**
 * The key a client's IP is limited by: an IPv6 address counts as its /64 (one subscriber holds the whole /64, so per-address limits would be no limit);
 * every IPv6 spelling of an IPv4 address (::ffff:a.b.c.d, ::ffff:0102:0304, 0:0:0:0:0:ffff:a.b.c.d, and the deprecated ::a.b.c.d) is that IPv4 address;
 * ::1 (loopback) is its own key; anything else is kept as is. The key, not the full address, is what is stored.
 */
export function ipKey(ip: string): string {
  let s = ip.trim().toLowerCase().split("%")[0];
  if (!s.includes(":") || !isIPv6(s)) return ip;
  // A dotted tail is two groups: ::ffff:1.2.3.4 is ::ffff:102:304.
  let dotted = false;
  const dot = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (dot) { dotted = true; const [a, b, c, d] = dot.slice(2).map(Number); s = `${dot[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`; }
  const [head, tail] = s.split("::");
  const h = head ? head.split(":") : [], t = tail !== undefined && tail ? tail.split(":") : [];
  const groups = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return ip;
  const n = groups.map((g) => parseInt(g, 16));
  const zero5 = n.slice(0, 5).every((x) => x === 0);
  const low = n[6] * 0x10000 + n[7];
  if (zero5 && n[5] === 0 && low <= 1) return low === 1 ? "::1" : "::"; // loopback / unspecified: their own keys
  if (zero5 && (n[5] === 0xffff || (n[5] === 0 && dotted))) return `${n[6] >> 8}.${n[6] & 255}.${n[7] >> 8}.${n[7] & 255}`; // IPv4-mapped (::ffff:x, either spelling) or the dotted ::a.b.c.d form; other ::/96 hex is an ordinary /64
  return `${groups.slice(0, 4).map((g) => g.padStart(4, "0")).join(":")}::/64`;
}
const short = (w: string) => `${w.slice(0, 4)}..${w.slice(-4)}`;

export class Faucet {
  private records: ClaimRecord[];
  private salt: { day: string; key: string } | null = null;
  private locks = new Map<string, Promise<unknown>>();
  private readonly chain: FaucetChain; private readonly path: string; private readonly now: () => number;
  private readonly log: (m: string) => void; private readonly limits: { perWallet: number; perIp: number; global: number };
  private readonly pollMs: number; private readonly pollTries: number; private readonly balancesTimeoutMs: number;
  private balCache: { at: number; ttl: number; value: { usdc: number; sol: number } | null } | null = null;
  private balFlight: Promise<{ usdc: number; sol: number } | null> | null = null;
  private emptyLogged = false;

  constructor(o: FaucetOpts) {
    this.chain = o.chain; this.path = o.storePath; this.now = o.now ?? Date.now; this.log = o.log ?? (() => {});
    this.limits = o.limits ?? LIMITS; this.pollMs = o.pollMs ?? 1500; this.pollTries = o.pollTries ?? 20; this.balancesTimeoutMs = o.balancesTimeoutMs ?? BALANCES_TIMEOUT_MS;
    this.records = this.load();
  }

  private load(): ClaimRecord[] {
    // Temp files left by a crash before this version may hold raw IPs: remove them (never the live file; one failing entry does not stop the rest).
    let names: string[] = [];
    try { names = readdirSync(dirname(this.path)); } catch { /* no directory yet */ }
    for (const n of names) {
      if (!/^\.claims\..*\.tmp$/.test(n) || n === basename(this.path)) continue;
      try { rmSync(join(dirname(this.path), n), { force: true }); } catch { this.log(`faucet: could not remove leftover temp file ${n}`); }
    }
    if (!existsSync(this.path)) return [];
    // A file we cannot parse stops the faucet: overwriting it would forget who has been paid.
    let j: any;
    try { j = JSON.parse(readFileSync(this.path, "utf8")); } catch { throw new Error("faucet claims file is unreadable; refusing to start (fix or remove it by hand)"); }
    if (!j || !Array.isArray(j.claims)) throw new Error("faucet claims file has an unexpected shape; refusing to start");
    const today = utcDay(this.now());
    const s = j.salt;
    if (s && typeof s.day === "string" && s.day === today && typeof s.key === "string" && /^[0-9a-f]{64}$/.test(s.key)) this.salt = { day: s.day, key: s.key };
    // A salt from an earlier day (or a malformed one) is never kept: rewrite the file without it.
    let migrated = j.salt !== undefined && j.salt !== null && !this.salt;
    const out: ClaimRecord[] = [];
    for (const r of j.claims as any[]) {
      if (r && typeof r === "object" && "ip" in r) {
        // Pre-hash record holding a raw IP. Today's: rehash with today's salt so the limits hold. Older: the IP only mattered for its own day, so drop the
        // record, except a still-pending payout, which is kept (crash safety) without the address.
        migrated = true;
        const { ip, ...rest } = r;
        if (rest.day === today && typeof ip === "string") out.push({ ...rest, ipHash: this.hashIp(ip, today) });
        else if (rest.status === "pending") out.push(rest);
        continue;
      }
      out.push(r);
    }
    this.records = out;
    if (migrated) this.save();
    return this.records;
  }

  /** The salt for `day`, made on first use (a new UTC day replaces yesterday's, which is then never written again). */
  private saltFor(day: string): string {
    if (!this.salt || this.salt.day !== day) this.salt = { day, key: randomBytes(32).toString("hex") };
    return this.salt.key;
  }
  private hashIp(ip: string, day: string): string {
    return createHmac("sha256", Buffer.from(this.saltFor(day), "hex")).update(ipKey(ip)).digest("hex");
  }

  /** Atomic: write a temp file in the same directory, fsync, rename over the real one. */
  private save(): void {
    const cutoff = utcDay(this.now() - KEEP_DAYS * 86_400_000);
    this.records = this.records.filter((r) => r.day >= cutoff || r.status === "pending");
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = join(dirname(this.path), `.claims.${process.pid}.tmp`);
    const today = utcDay(this.now());
    if (this.salt && this.salt.day !== today) this.salt = null; // yesterday's salt is dropped, not carried
    writeFileSync(tmp, JSON.stringify({ salt: this.salt, claims: this.records }));
    const fd = openSync(tmp, "r"); try { fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, this.path);
  }

  private async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    const tail = run.catch(() => {});
    this.locks.set(key, tail);
    try { return await run; } finally { if (this.locks.get(key) === tail) this.locks.delete(key); }
  }

  private live(day: string) { return this.records.filter((r) => r.day === day && r.status !== "failed"); }
  private checkLimits(wallet: string, ipHash: string, day: string): void {
    const l = this.live(day);
    if (l.filter((r) => r.wallet === wallet).length >= this.limits.perWallet) throw new FaucetError("already_claimed");
    if (l.filter((r) => r.ipHash === ipHash).length >= this.limits.perIp) throw new FaucetError("ip_limit");
    if (l.length >= this.limits.global) throw new FaucetError("global_limit");
  }

  async claim(req: ClaimRequest): Promise<{ ok: true; usdc: number; sol: number; signature: string }> {
    const { wallet, day, signature } = req;
    if (typeof wallet !== "string" || wallet.length > 44 || typeof day !== "string" || !DAY_RE.test(day) || typeof signature !== "string" || signature.length > 100
      || Buffer.from(signature, "base64").length !== 64) throw new FaucetError("bad_request");
    try { if (new PublicKey(wallet).toBase58() !== wallet) throw 0; } catch { throw new FaucetError("bad_request"); }
    if (!dayAcceptable(day, this.now())) throw new FaucetError("wrong_day");
    if (!verifyClaim(wallet, day, signature)) throw new FaucetError("bad_signature");

    return this.withLock(wallet, async () => {
      let today = utcDay(this.now()); // quota day: the server's UTC date, whichever acceptable day was signed
      for (const r of this.live(today).filter((x) => x.wallet === wallet && x.status === "pending")) await this.settle(r);
      today = utcDay(this.now()); // settle awaits the chain: re-read, so a claim crossing midnight uses the new day's quota and salt
      if (this.live(today).some((x) => x.wallet === wallet && x.status === "pending")) throw new FaucetError("pending");
      const ip = this.hashIp(typeof req.ip === "string" ? req.ip : String(req.ip), today);
      this.checkLimits(wallet, ip, today);
      const bal = await this.chain.balances();
      if (!(bal.usdc >= CLAIM_USDC) || !(bal.sol >= CLAIM_SOL + SOL_RESERVE)) {
        if (!this.emptyLogged) { this.emptyLogged = true; this.log("faucet: empty (not enough test USDC or SOL for a claim); claims are refused until it is refilled"); }
        throw new FaucetError("faucet_empty");
      }
      this.emptyLogged = false;
      let p: PreparedPayout;
      try { p = await this.chain.prepare(wallet); } catch { this.log("faucet: could not build the payout"); throw new FaucetError("send_failed"); }
      // No await between this re-check and the pending record, so concurrent claims for other wallets cannot overshoot the IP/global caps.
      this.checkLimits(wallet, ip, today);
      const rec: ClaimRecord = { wallet, day: today, ipHash: ip, status: "pending", usdcSig: p.signature, solSig: p.signature, raw: p.raw, lastValidBlockHeight: p.lastValidBlockHeight };
      this.records.push(rec);
      this.save();
      try { await this.chain.broadcast(p.raw); } catch { this.log(`faucet: broadcast failed for ${short(wallet)}, checking the chain`); }
      for (let i = 0; i < this.pollTries; i++) {
        const s = await this.chain.status(p.signature, p.lastValidBlockHeight).catch((): ChainStatus => "pending");
        if (s === "confirmed") { this.finish(rec, "sent"); this.log(`faucet: paid ${short(wallet)}`); return { ok: true as const, usdc: CLAIM_USDC, sol: CLAIM_SOL, signature: p.signature }; }
        if (s === "failed" || s === "expired") { this.finish(rec, "failed"); throw new FaucetError("send_failed"); }
        await new Promise((r) => setTimeout(r, this.pollMs));
      }
      throw new FaucetError("pending"); // stays pending on disk; settled by the next claim, reconcile() or a restart
    });
  }

  private finish(rec: ClaimRecord, status: "sent" | "failed"): void {
    rec.status = status;
    delete rec.raw; delete rec.lastValidBlockHeight;
    if (status === "failed") { delete rec.usdcSig; delete rec.solSig; }
    this.save();
  }

  /** Settles one pending record from what the chain says about its signature. */
  private async settle(rec: ClaimRecord): Promise<void> {
    if (rec.status !== "pending") return;
    const sig = rec.usdcSig;
    if (!sig) { this.finish(rec, "failed"); return; }
    const s = await this.chain.status(sig, rec.lastValidBlockHeight ?? 0).catch((): ChainStatus => "pending");
    if (s === "confirmed") { this.finish(rec, "sent"); this.log(`faucet: reconciled ${short(rec.wallet)} as sent`); }
    else if (s === "failed" || s === "expired") { this.finish(rec, "failed"); this.log(`faucet: reconciled ${short(rec.wallet)} as not paid`); }
    else if (rec.raw) {
      await this.chain.broadcast(rec.raw).catch(() => {}); // same signed transaction, never a new one
      const s2 = await this.chain.status(sig, rec.lastValidBlockHeight ?? 0).catch((): ChainStatus => "pending");
      if (s2 === "confirmed") { this.finish(rec, "sent"); this.log(`faucet: reconciled ${short(rec.wallet)} as sent`); }
    }
  }

  /** Settle every pending record (startup and periodic). */
  async reconcile(): Promise<void> {
    // Rollover scrub: once the UTC day changes, yesterday's salt is dropped even if nobody claims (it would otherwise keep the IP hashes reversible).
    if (this.salt && this.salt.day !== utcDay(this.now())) { this.salt = null; this.save(); }
    for (const r of this.records.filter((x) => x.status === "pending")) await this.withLock(r.wallet, () => this.settle(r));
  }

  /** Balances for `status()`: one shared in-flight fetch, then served from memory for STATUS_TTL_MS (STATUS_FAIL_TTL_MS after a failed or timed-out fetch). */
  private cachedBalances(): Promise<{ usdc: number; sol: number } | null> {
    const c = this.balCache;
    if (c && this.now() - c.at < c.ttl) return Promise.resolve(c.value);
    if (this.balFlight) return this.balFlight;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("balances timed out")), this.balancesTimeoutMs); });
    const p = Promise.race([Promise.resolve().then(() => this.chain.balances()), limit]).then((v): { usdc: number; sol: number } | null => v, () => null).then((value) => {
      clearTimeout(timer);
      this.balCache = { at: this.now(), ttl: value ? STATUS_TTL_MS : STATUS_FAIL_TTL_MS, value };
      return value;
    }).finally(() => { this.balFlight = null; });
    this.balFlight = p;
    return p;
  }

  async status(): Promise<{ remainingToday: number; faucetUsdc: number | null; faucetSol: number | null }> {
    const used = this.live(utcDay(this.now())).length;
    const b = await this.cachedBalances();
    return { remainingToday: Math.max(0, this.limits.global - used), faucetUsdc: b ? b.usdc : null, faucetSol: b ? b.sol : null };
  }
}
