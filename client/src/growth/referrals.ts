/**
 * Invite links (referrals), kept in the social SQLite database next to the paper tables. Everything here is PAPER trading: there are no
 * prizes, so the anti-abuse rules below are best-effort friction, not a security boundary.
 *
 * Codes: 8 characters of Crockford base32 (40 bits) drawn from crypto.randomBytes and STORED (growth_codes), created lazily the first time a
 * wallet asks. Random-and-stored beats an HMAC of the wallet: the code -> wallet lookup needs a table either way (an HMAC cannot be inverted),
 * and rotating SESSION_SECRET (which revokes sessions) would otherwise silently break every link already shared.
 *
 * Attribution: a wallet can be referred once, only within CLAIM_WINDOW_SEC of its first-ever sign-in, never by itself, never reciprocally,
 * and an unknown or ignored code looks exactly like a good one to the caller (claim always answers {ok: true}).
 *
 * Anti-abuse: a referral is COUNTED only if the referred wallet's first sign-in came from a different IPv4 /24 (IPv6 /48) than the referrer's
 * last sign-in, and at most DAILY_CAP referrals per referrer per UTC day are counted. Only a salted HMAC of the prefix is stored (never an IP)
 * and it is wiped after RETENTION_SEC. Shared networks (home wifi, mobile carrier NAT) therefore also lose credit: best-effort.
 */
import { createHmac, randomBytes } from "node:crypto";
import type { SocialStore } from "../social/store.js";
import { isWallet } from "../social/siws.js";

export const CLAIM_WINDOW_SEC = 600;
export const DAILY_CAP = 50;
export const RETENTION_SEC = 30 * 86_400;
export const CODE_LEN = 8;
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // Crockford base32: no I, L, O, U
const CLOSING_KINDS = "'reduce', 'close', 'liquidation', 'adl'";

/** Upper-cases and maps the look-alikes (I, L -> 1; O -> 0). Null when it cannot be a code. */
export function normalizeCode(v: unknown): string | null {
  if (typeof v !== "string" || v.length > 32) return null;
  const c = v.trim().toUpperCase().replace(/[IL]/g, "1").replace(/O/g, "0");
  return new RegExp(`^[${ALPHABET}]{${CODE_LEN}}$`).test(c) ? c : null;
}

/** "a.b.c" for an IPv4 address, "x:y:z" (first 48 bits) for IPv6; null for anything else. Accepts the social server's /64 client keys too. */
export function ipPrefix(ip: string): string | null {
  const s = ip.trim().toLowerCase().replace(/\/\d+$/, "");
  const v4 = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/.exec(s);
  if (v4) return [v4[1], v4[2], v4[3]].map(Number).some((x) => x > 255) ? null : `${Number(v4[1])}.${Number(v4[2])}.${Number(v4[3])}`;
  if (!/^[0-9a-f:]+$/.test(s) || !s.includes(":")) return null;
  let groups: string[];
  if (s.includes("::")) {
    const [h, t = ""] = s.split("::");
    const hs = h ? h.split(":") : [], ts = t ? t.split(":") : [];
    if (hs.length + ts.length > 7) return null;
    groups = [...hs, ...Array(8 - hs.length - ts.length).fill("0"), ...ts];
  } else groups = s.split(":");
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.slice(0, 3).map((g) => g.replace(/^0+(?=.)/, "")).join(":");
}

export interface ReferralOptions { secret: string; now?: () => number; claimWindowSec?: number; dailyCap?: number; minTrades?: number }
export interface InviteInfo { code: string; invited: number; active: number }

export class Referrals {
  private db;
  private now: () => number;
  private lastPurge = 0;
  readonly minTrades: number;
  private tradesTable = false;
  constructor(private social: SocialStore, private o: ReferralOptions) {
    this.db = social.database;
    this.now = o.now ?? Date.now;
    this.minTrades = o.minTrades ?? 3;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS growth_codes (wallet TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS growth_signins (wallet TEXT PRIMARY KEY, first_ts INTEGER NOT NULL, first_prefix TEXT NOT NULL DEFAULT '', last_ts INTEGER NOT NULL, last_prefix TEXT NOT NULL DEFAULT '');
      CREATE TABLE IF NOT EXISTS growth_referrals (
        referred TEXT PRIMARY KEY, referrer TEXT NOT NULL, created_at INTEGER NOT NULL, referred_first_seen INTEGER NOT NULL, counted INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS growth_referrals_referrer ON growth_referrals (referrer, referred_first_seen);
    `);
  }

  private prefixHash(ip: string): string {
    const p = ipPrefix(ip);
    return p ? createHmac("sha256", this.o.secret).update(`growth-ip|${p}`).digest("hex").slice(0, 24) : "";
  }

  // ---- codes ----
  codeFor(wallet: string): string {
    const get = this.db.prepare("SELECT code FROM growth_codes WHERE wallet = ?");
    const have = get.get(wallet) as { code: string } | undefined;
    if (have) return have.code;
    for (let i = 0; i < 8; i++) {
      const b = randomBytes(CODE_LEN);
      const code = Array.from(b, (x) => ALPHABET[x & 31]).join("");
      const r = this.db.prepare("INSERT OR IGNORE INTO growth_codes (wallet, code, created_at) VALUES (?, ?, ?)").run(wallet, code, Math.floor(this.now() / 1000));
      if (r.changes === 1) return code;
      const again = get.get(wallet) as { code: string } | undefined; // lost a race for the wallet, or the code collided
      if (again) return again.code;
    }
    throw new Error("could not allocate an invite code");
  }
  walletOf(code: string): string | null {
    return (this.db.prepare("SELECT wallet FROM growth_codes WHERE code = ?").get(code) as { wallet: string } | undefined)?.wallet ?? null;
  }

  // ---- sign-ins (IP prefix hashes, 30-day retention) ----
  recordSignIn(wallet: string, ip: string, nowMs: number) {
    const t = Math.floor(nowMs / 1000), h = this.prefixHash(ip);
    this.db.prepare(`INSERT INTO growth_signins (wallet, first_ts, first_prefix, last_ts, last_prefix) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (wallet) DO UPDATE SET last_ts = excluded.last_ts, last_prefix = excluded.last_prefix`).run(wallet, t, h, t, h);
    if (t - this.lastPurge > 3600) { this.lastPurge = t; this.purge(nowMs); }
  }
  /** Wipes prefix hashes older than the retention. Safe to call any time. */
  purge(nowMs: number) {
    const cutoff = Math.floor(nowMs / 1000) - RETENTION_SEC;
    this.db.prepare("UPDATE growth_signins SET first_prefix = '' WHERE first_ts < ? AND first_prefix != ''").run(cutoff);
    this.db.prepare("UPDATE growth_signins SET last_prefix = '' WHERE last_ts < ? AND last_prefix != ''").run(cutoff);
  }

  // ---- claim ----
  /** Links `me` to the owner of `rawCode` when every rule holds; otherwise does nothing. Never reveals which rule failed. */
  /** `atMs`: the sign-in's own time when claimed during sign-in (so the window check uses the same clock reading that recorded first_seen). */
  claim(me: string, rawCode: unknown, atMs?: number): boolean {
    const code = normalizeCode(rawCode);
    if (!code || !isWallet(me)) return false;
    const nowSec = Math.floor((atMs ?? this.now()) / 1000);
    return this.social.transaction(() => {
      const referrer = this.walletOf(code);
      if (!referrer || referrer === me) return false;
      const u = this.db.prepare("SELECT first_seen FROM users WHERE wallet = ?").get(me) as { first_seen: number } | undefined;
      const window = this.o.claimWindowSec ?? CLAIM_WINDOW_SEC;
      if (!u || nowSec - u.first_seen > window || nowSec < u.first_seen) return false;
      if (this.db.prepare("SELECT 1 FROM growth_referrals WHERE referred = ?").get(me)) return false; // once, never changed
      if (this.db.prepare("SELECT 1 FROM growth_referrals WHERE referred = ? AND referrer = ?").get(referrer, me)) return false; // no A <-> B loops
      const fp = (this.db.prepare("SELECT first_prefix AS p FROM growth_signins WHERE wallet = ?").get(me) as { p: string } | undefined)?.p ?? "";
      const lp = (this.db.prepare("SELECT last_prefix AS p FROM growth_signins WHERE wallet = ?").get(referrer) as { p: string } | undefined)?.p ?? "";
      const ipOk = !(fp && lp && fp === lp); // an unknown side (no record, or wiped after retention) is given the benefit of the doubt
      const dayStart = nowSec - (nowSec % 86_400);
      const today = (this.db.prepare("SELECT COUNT(*) AS c FROM growth_referrals WHERE referrer = ? AND counted = 1 AND created_at >= ?").get(referrer, dayStart) as { c: number }).c;
      const counted = ipOk && today < (this.o.dailyCap ?? DAILY_CAP) ? 1 : 0;
      this.db.prepare("INSERT INTO growth_referrals (referred, referrer, created_at, referred_first_seen, counted) VALUES (?, ?, ?, ?, ?)").run(me, referrer, nowSec, u.first_seen, counted);
      return true;
    });
  }

  referrerOf(wallet: string): string | null {
    return (this.db.prepare("SELECT referrer FROM growth_referrals WHERE referred = ?").get(wallet) as { referrer: string } | undefined)?.referrer ?? null;
  }

  // ---- counts ----
  private hasTrades(): boolean {
    if (!this.tradesTable) this.tradesTable = !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'paper_trades'").get();
    return this.tradesTable;
  }
  /** SQL for "the referred wallet has at least minTrades closed paper trades" (bounded by LIMIT, uses the (wallet, id) index). */
  private activeSql(): string {
    return this.hasTrades()
      ? `(SELECT COUNT(*) FROM (SELECT 1 FROM paper_trades t WHERE t.wallet = r.referred AND t.kind IN (${CLOSING_KINDS}) LIMIT ${Math.max(1, Math.floor(this.minTrades))})) >= ${Math.max(1, Math.floor(this.minTrades))}`
      : "0";
  }
  /** Every wallet that signed up through the caller's code (all time), and how many of those count and are active. */
  info(wallet: string): InviteInfo {
    const code = this.codeFor(wallet);
    const invited = (this.db.prepare("SELECT COUNT(*) AS c FROM growth_referrals WHERE referrer = ?").get(wallet) as { c: number }).c;
    const active = (this.db.prepare(`SELECT COUNT(*) AS c FROM growth_referrals r WHERE r.referrer = ? AND r.counted = 1 AND ${this.activeSql()}`).get(wallet) as { c: number }).c;
    return { code, invited, active };
  }
  /** Counted-and-active referrals per referrer for referred wallets that first signed in in [since, until). Private profiles are left out. */
  leaderboard(since: number, until: number, limit: number): { wallet: string; displayName: string; active: number; invited: number }[] {
    const rows = this.db.prepare(`SELECT r.referrer AS wallet, COALESCE(p.display_name, '') AS dn, COUNT(*) AS active,
        (SELECT COUNT(*) FROM growth_referrals x WHERE x.referrer = r.referrer AND x.referred_first_seen >= ? AND x.referred_first_seen < ?) AS invited
      FROM growth_referrals r LEFT JOIN profiles p ON p.wallet = r.referrer
      WHERE r.counted = 1 AND r.referred_first_seen >= ? AND r.referred_first_seen < ? AND COALESCE(p.public, 0) = 1 AND ${this.activeSql()}
      GROUP BY r.referrer ORDER BY active DESC, MAX(r.created_at) ASC, r.referrer LIMIT ?`).all(since, until, since, until, limit) as Record<string, unknown>[];
    return rows.map((r) => ({ wallet: String(r.wallet), displayName: String(r.dn), active: Number(r.active), invited: Number(r.invited) }));
  }
  /** One wallet's counts for the same window, even when private. */
  walletCounts(wallet: string, since: number, until: number): { active: number; invited: number } {
    const r = this.db.prepare(`SELECT COUNT(*) AS invited, COALESCE(SUM(CASE WHEN r.counted = 1 AND ${this.activeSql()} THEN 1 ELSE 0 END), 0) AS active
      FROM growth_referrals r WHERE r.referrer = ? AND r.referred_first_seen >= ? AND r.referred_first_seen < ?`).get(wallet, since, until) as { invited: number; active: number };
    return { active: Number(r.active), invited: Number(r.invited) };
  }
  /** Realised trade stats of a wallet in a window (same definition as the other leaderboards), for the invites board's shared fields. */
  tradeStats(wallet: string, since: number, until: number): { pnl: number; basis: number; trades: number; wins: number } {
    if (!this.hasTrades()) return { pnl: 0, basis: 0, trades: 0, wins: 0 };
    const r = this.db.prepare(`SELECT COALESCE(SUM(pnl), 0) AS pnl, COALESCE(SUM(basis), 0) AS basis, COUNT(*) AS trades, COALESCE(SUM(CASE WHEN pnl > 0 THEN 1 ELSE 0 END), 0) AS wins
      FROM paper_trades WHERE wallet = ? AND kind IN (${CLOSING_KINDS}) AND ts >= ? AND ts < ?`).get(wallet, since, until) as Record<string, number>;
    return { pnl: Number(r.pnl), basis: Number(r.basis), trades: Number(r.trades), wins: Number(r.wins) };
  }
}
